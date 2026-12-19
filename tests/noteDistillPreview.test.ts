import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  buildDistillPreviewCommit,
  buildDistillPreviewGenerationInput,
  cancelDistillPreview,
  confirmDistillPreview,
  createDistillPreviewState,
  getDistillPreviewBlocks,
  getDistillPreviewSource,
  markDistillPreviewProcessing,
  markDistillPreviewReady,
  updateDistillPreviewBlocks,
} from '../src/features/notes/noteDistillPreview.ts';
import { isAiEnhancedAnchor, noteAnchorBlockFromAnchor, noteAnchorProvenanceLabel } from '../src/features/notes/noteUtils.ts';
import type { Note } from '../src/types/notes.ts';
import type { SelectedExcerpt } from '../src/types/reader.ts';
import type { NoteDistillMode } from '../src/services/noteDistill.ts';
import type { DistillPreviewState } from '../src/features/notes/noteDistillPreview.ts';
import type { ReaderNotesApi } from '../src/features/reader/hooks/useReaderNotes.ts';

test.after(stopEsbuild);

function excerpt(text = 'The gate improves retrieval.') {
  return {
    text,
    source: 'pdf',
    createdAt: 1_700_000_000_000,
    pdfLocation: { pageNumber: 3 },
  } as SelectedExcerpt;
}

function readyState(options: {
  text?: string;
  sourceText?: string;
  aiEnhanced?: boolean;
} = {}) {
  const editing = createDistillPreviewState({ selectedExcerpt: excerpt(options.text) });
  return markDistillPreviewReady(editing, {
    title: '门控机制',
    text: '提炼正文',
    sourceText: options.sourceText,
    aiEnhanced: options.aiEnhanced,
  });
}

function noteFromCommit(commit: ReturnType<typeof buildDistillPreviewCommit>) {
  assert.ok(commit && commit.kind === 'create');
  return {
    id: 'note-1',
    paperId: 'paper-1',
    type: 'highlight',
    pageKind: 'excerpt',
    title: commit.request.title,
    content: commit.request.content ?? '',
    contentJson: commit.request.contentJson,
    contentText: commit.request.contentText,
    anchors: commit.request.anchors ?? [],
    tags: commit.request.tags ?? [],
    color: '#dbeafe',
    createdAt: 1,
    updatedAt: 1,
    aiChatMessageIds: [],
    linkedNoteIds: [],
    linkedPaperIds: [],
  } satisfies Note;
}

test('preview does not produce a write request before confirmation-ready state', () => {
  const state = createDistillPreviewState({ selectedExcerpt: excerpt() });
  assert.equal(buildDistillPreviewCommit({ state, paperId: 'paper-1' }), null);

  const cancelled = cancelDistillPreview(readyState());
  assert.equal(cancelled.phase, 'cancelled');
  assert.equal(buildDistillPreviewCommit({ state: cancelled, paperId: 'paper-1' }), null);
});

test('confirm path produces the create request and preserves the editable draft', () => {
  const ready = readyState();
  const confirmed = confirmDistillPreview(ready);
  const commit = buildDistillPreviewCommit({
    state: confirmed,
    paperId: 'paper-1',
    sourceTitle: 'Paper',
  });

  assert.equal(confirmed.phase, 'confirmed');
  assert.ok(commit && commit.kind === 'create');
  assert.equal(commit.request.title, '门控机制');
  assert.match(commit.request.contentText ?? '', /提炼正文/);
  assert.equal(commit.request.anchors?.[0]?.excerpt, 'The gate improves retrieval.');
});

test('append preview adds one anchor and inserts the new distill before my thoughts', () => {
  const first = buildDistillPreviewCommit({
    state: readyState(),
    paperId: 'paper-1',
    sourceTitle: 'Paper',
  });
  const base = noteFromCommit(first);
  const secondExcerpt = excerpt('Ablation confirms the gate is essential.');
  const secondState = markDistillPreviewReady(
    createDistillPreviewState({ selectedExcerpt: secondExcerpt, appendTarget: base }),
    { title: '消融结果', text: '新增提炼段', sourceText: secondExcerpt.text },
  );
  const commit = buildDistillPreviewCommit({
    state: secondState,
    paperId: 'paper-1',
    sourceTitle: 'Paper',
    appendTarget: base,
  });

  assert.ok(commit && commit.kind === 'append');
  assert.equal(commit.patch.anchors?.length, 2);
  assert.equal(commit.patch.anchors?.[0], base.anchors[0]);
  assert.equal(commit.patch.anchors?.[1]?.excerpt, secondExcerpt.text);
  const blocks = commit.patch.contentJson?.content ?? [];
  const thoughtsIndex = blocks.findIndex((node) => String(node?.content?.[0]?.text ?? '').startsWith('💭 我的想法：'));
  const newAnchorIndex = blocks.findIndex((node) => node?.attrs?.anchorId === commit.anchor.id);
  assert.ok(thoughtsIndex >= 0);
  assert.ok(newAnchorIndex >= 0 && newAnchorIndex < thoughtsIndex);
  assert.match(commit.patch.contentText ?? '', /新增提炼段/);
});

test('re-identification failure fallback keeps the original snapshot and does not mark it enhanced', () => {
  const editing = createDistillPreviewState({ selectedExcerpt: excerpt() });
  const failed = markDistillPreviewReady(editing, {
    title: '纯文本结果',
    text: '回退后的提炼',
    sourceText: editing.originalText,
    aiEnhanced: false,
    fallbackNotice: '重识别失败，已回退纯文本提炼',
  });
  const commit = buildDistillPreviewCommit({ state: failed, paperId: 'paper-1' });

  assert.equal(failed.sourceText, failed.originalText);
  assert.equal(failed.aiEnhanced, false);
  assert.equal(failed.fallbackNotice, '重识别失败，已回退纯文本提炼');
  assert.ok(commit && commit.kind === 'create');
  assert.equal(commit.request.anchors?.[0]?.excerpt, failed.originalText);
  assert.equal(commit.request.anchors?.[0]?.aiEnhanced, undefined);
});

test('confirmed re-identification writes and displays the aiEnhanced marker', () => {
  const state = readyState({
    sourceText: '\\\\frac{a}{b}',
    aiEnhanced: true,
  });
  const commit = buildDistillPreviewCommit({ state, paperId: 'paper-1' });

  assert.ok(commit && commit.kind === 'create');
  const anchor = commit.request.anchors?.[0];
  assert.equal(anchor?.excerpt, '\\\\frac{a}{b}');
  assert.equal(anchor?.aiEnhanced, true);
  assert.equal(isAiEnhancedAnchor(anchor), true);
  assert.equal(noteAnchorProvenanceLabel(anchor), 'AI 重识别');
  assert.equal(noteAnchorBlockFromAnchor(anchor!).attrs?.aiEnhanced, true);
});

function multiBlockState() {
  const blocks: NonNullable<SelectedExcerpt['structuredBlocks']> = [
    { blockId: 'intro', blockType: 'paragraph', pageIndex: 3, text: 'A method.', hasBBox: true },
    { blockId: 'eq', blockType: 'equation', pageIndex: 4, text: '$$\nx=1\n$$', hasBBox: true },
    { blockId: 'table', blockType: 'table', pageIndex: 5, text: '| x |\n| --- |\n| 1 |', hasBBox: true },
  ];
  return createDistillPreviewState({
    selectedExcerpt: {
      ...excerpt(blocks.map((block) => block.text).join('\n\n')),
      source: 'blocks', blockId: 'intro', blockIds: blocks.map((block) => block.blockId),
      structuredBlocks: blocks, sectionPath: ['Methods', 'Model'],
      pageRange: { startPage: 4, endPage: 6 },
      pdfLocation: { pageNumber: 4, bbox: [0, 0, 100, 100] },
    },
  });
}

test('preview initializes controls, tags and block overrides with independent defaults', () => {
  const first = multiBlockState();
  const second = multiBlockState();
  assert.equal(first.distillMode, 'auto');
  assert.equal(first.userFocus, '');
  assert.deepEqual(first.suggestedTags, []);
  assert.deepEqual(first.selectedTags, []);
  assert.equal(first.kind, undefined);
  assert.equal(first.blockReidentifyingId, null);
  assert.deepEqual(first.blockSourceOverrides, {});
  assert.deepEqual(first.activeBlockIds, ['intro', 'eq', 'table']);
  first.selectedTags.push('Changed');
  first.blockSourceOverrides.eq = 'Changed';
  assert.deepEqual(second.selectedTags, []);
  assert.deepEqual(second.blockSourceOverrides, {});
});

test('all five modes and append context survive processing and generation input construction', () => {
  const base = multiBlockState();
  const target = { title: 'Existing card', contentText: 'Already summarized.' } as Note;
  for (const mode of ['auto', 'concise', 'equation', 'method', 'result'] satisfies NoteDistillMode[]) {
    const state = markDistillPreviewProcessing({ ...base, distillMode: mode, userFocus: 'Symbols and assumptions' });
    const input = buildDistillPreviewGenerationInput(state, target);
    assert.equal(input.distillMode, mode);
    assert.equal(input.userFocus, 'Symbols and assumptions');
    assert.deepEqual(input.sectionPath, ['Methods', 'Model']);
    assert.deepEqual(input.appendContext, { cardTitle: 'Existing card', existingSummary: 'Already summarized.' });
    assert.deepEqual(input.blocks?.map((block) => [block.index, block.type, block.page]), [
      [1, 'paragraph', 4], [2, 'equation', 5], [3, 'table', 6],
    ]);
  }
});

test('plain and single-block generation use edited source text', () => {
  const plain = { ...createDistillPreviewState({ selectedExcerpt: excerpt() }), sourceText: 'Trimmed source.' };
  assert.equal(buildDistillPreviewGenerationInput(plain).text, 'Trimmed source.');
  assert.equal(buildDistillPreviewGenerationInput(plain).blocks, undefined);
  assert.equal(markDistillPreviewReady(plain, { title: 'T', text: 'D' }).sourceText, 'Trimmed source.');
  const single = createDistillPreviewState({
    selectedExcerpt: {
      ...excerpt(), structuredBlocks: [{ blockId: 'one', blockType: 'paragraph', pageIndex: 2, text: 'Original' }],
    },
  });
  single.sourceText = 'Trimmed source.';
  assert.equal(buildDistillPreviewGenerationInput(single).blocks?.[0].text, 'Trimmed source.');
  assert.equal(getDistillPreviewSource(single).structuredBlocks?.[0].text, 'Trimmed source.');
});

test('excluding and rechecking blocks preserves order, overrides and immutable original provenance', () => {
  const original = multiBlockState();
  const snapshot = JSON.stringify(original);
  const enhanced = updateDistillPreviewBlocks(original, { blockSourceOverrides: { eq: '$$\nx=2\n$$' } });
  const filtered = updateDistillPreviewBlocks(enhanced, { activeBlockIds: ['eq', 'table'] });
  assert.equal(JSON.stringify(original), snapshot);
  assert.equal(filtered.phase, 'editing');
  assert.equal(filtered.aiEnhanced, true);
  assert.equal(filtered.sourceText, '$$\nx=2\n$$\n\n| x |\n| --- |\n| 1 |');
  assert.deepEqual(getDistillPreviewSource(filtered).blockIds, ['eq', 'table']);
  assert.deepEqual(getDistillPreviewSource(filtered).pageRange, { startPage: 5, endPage: 6 });
  assert.deepEqual(getDistillPreviewSource(filtered).pdfLocation, { pageNumber: 5 });
  const ready = markDistillPreviewReady(filtered, { title: 'T', text: 'D', aiEnhanced: true });
  const commit = buildDistillPreviewCommit({ state: ready, paperId: 'paper' });
  assert.ok(commit?.kind === 'create');
  assert.deepEqual(commit.request.anchors?.[0].blockIds, ['eq', 'table']);
  assert.equal(commit.request.anchors?.[0].excerpt, filtered.sourceText);

  const noEquation = updateDistillPreviewBlocks(filtered, { activeBlockIds: ['table'] });
  assert.equal(noEquation.aiEnhanced, false);
  const restored = updateDistillPreviewBlocks(noEquation, { activeBlockIds: ['table', 'eq', 'intro'] });
  assert.deepEqual(getDistillPreviewBlocks(restored).map((block) => block.blockId), ['intro', 'eq', 'table']);
  assert.match(restored.sourceText, /x=2/);
  const empty = updateDistillPreviewBlocks(restored, { activeBlockIds: [] });
  assert.equal(empty.sourceText, '');
  assert.equal(buildDistillPreviewCommit({ state: { ...empty, phase: 'ready', distilledText: 'Old' }, paperId: 'p' }), null);
});

test('model tags default to selected and only toggled tags are committed for create and append', () => {
  const result = { title: 'Gate', text: 'Summary', kind: 'method', suggestedTags: ['Gate', 'Retrieval'] };
  const ready = markDistillPreviewReady(multiBlockState(), result);
  assert.equal(ready.kind, 'method');
  assert.deepEqual(ready.suggestedTags, result.suggestedTags);
  assert.deepEqual(ready.selectedTags, result.suggestedTags);
  ready.selectedTags = ['Retrieval', '摘录卡', 'Retrieval'];
  assert.deepEqual(ready.suggestedTags, ['Gate', 'Retrieval']);
  const commit = buildDistillPreviewCommit({ state: ready, paperId: 'p' });
  assert.ok(commit?.kind === 'create');
  assert.deepEqual(commit.request.tags, ['摘录卡', 'Retrieval']);
  const target = noteFromCommit(commit);
  target.tags.push('Existing');
  const append = buildDistillPreviewCommit({ state: ready, paperId: 'p', appendTarget: target });
  assert.ok(append?.kind === 'append');
  assert.deepEqual(append.patch.tags, ['摘录卡', 'Retrieval', 'Existing']);
  const regenerated = markDistillPreviewReady(ready, { title: 'T', text: 'D' });
  assert.deepEqual(regenerated.suggestedTags, []);
  assert.deepEqual(regenerated.selectedTags, []);
  assert.equal(regenerated.kind, undefined);
});

// Run the real panel and hook together; only IPC, PDF crops and the dialog shell are fixtures.
const require = createRequire(import.meta.url);
const React = require('react') as typeof import('react');
type GenerationInput = ReturnType<typeof buildDistillPreviewGenerationInput>;
type Fixtures = {
  preview: DistillPreviewState | null;
  api: ReaderNotesApi;
  calls: GenerationInput[];
  crops: string[];
  saved: unknown[];
  generate: (input: GenerationInput) => Promise<{ title: string; text: string; suggestedTags?: string[]; kind?: string }>;
  reidentify: () => Promise<{ reparsedText: string }>;
  patch: (patch: Partial<DistillPreviewState>) => void;
};
const runtime = globalThis as typeof globalThis & { __distillPreviewFixtures: Fixtures; IS_REACT_ACT_ENVIRONMENT: boolean };
const harnessBundle = build({
  stdin: {
    contents: `
      import React from 'react';
      import { NoteDistillPreviewPanel } from './src/features/notes/NoteDistillPreviewPanel';
      import { useReaderNotes } from './src/features/reader/hooks/useReaderNotes';
      const noop = () => {};
      const currentDocument = { workspaceId: 'paper-1', title: 'Paper' };
      const settings = { noteDistillOutputLanguage: 'follow-ui', uiLanguage: 'en-US' };
      export function Harness({ initial, appendTarget, panel }) {
        const [preview, setPreview] = React.useState(initial);
        const [busy, setBusy] = React.useState(false);
        const [visionBusy, setVisionBusy] = React.useState(false);
        const [notes, setNotes] = React.useState(appendTarget ? [appendTarget] : []);
        const [target, setTarget] = React.useState(appendTarget);
        const [status, setStatus] = React.useState('');
        const lRef = React.useRef((_zh, en) => en);
        const blockById = React.useMemo(() => new Map(
          (initial.selectedExcerpt.structuredBlocks ?? []).map((block) => [block.blockId, {
            ...block, type: block.blockType, blockIndex: 0, content: block.text,
            bbox: block.hasBBox ? [0, 0, 100, 100] : undefined,
          }])
        ), [initial]);
        const api = useReaderNotes({
          distillPreview: preview, setDistillPreview: setPreview,
          distillPreviewAppendTarget: target, setDistillPreviewAppendTarget: setTarget,
          selectionDistilling: busy, setSelectionDistilling: setBusy,
          setDistillVisionBusy: setVisionBusy, distillVisionAvailable: true,
          currentDocument, settings, lRef, notes, setNotes, locale: 'en-US',
          flatBlocks: [],
          pdfSource: { kind: 'url', url: 'test.pdf' }, setStatusMessage: setStatus,
          setNotesSaving: noop, setNotesError: noop, setActiveNoteId: noop,
          setReaderNoteExternalUpdate: noop, setAssistantActivePanel: noop,
        }, { blockById });
        const f = globalThis.__distillPreviewFixtures;
        f.api = api;
        f.preview = preview;
        f.patch = (patch) => setPreview((current) => ({ ...current, ...patch }));
        return React.createElement(React.Fragment, null,
          React.createElement('output', { 'data-status': true }, status),
          preview && panel ? React.createElement(NoteDistillPreviewPanel, {
            state: preview, supportsVision: true, canReidentify: api.canReidentifyDistillPreview,
            reidentifiableBlockIds: api.reidentifiableDistillBlockIds, reidentifying: visionBusy,
            onStateChange: f.patch, onGenerate: () => api.handleGenerateDistillPreview(),
            onReidentify: (id) => api.handleReidentifyDistillPreview(id),
            onConfirm: () => api.commitDistillPreview(), onCancel: api.handleCancelDistillPreview,
          }) : null
        );
      }
    `,
    loader: 'tsx', resolveDir: process.cwd(),
  },
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  loader: { '.css': 'empty' }, write: false, logLevel: 'silent',
  plugins: [{
    name: 'distill-preview-fixtures',
    setup(builder) {
      const mocks = [
        {
          filter: /services\/noteDistill(?:\.ts)?$/,
          contents: `
            export async function distillExcerpt(input) {
              const f = globalThis.__distillPreviewFixtures; f.calls.push(input); return f.generate(input);
            }
            export async function reidentifyExcerptImage() { return globalThis.__distillPreviewFixtures.reidentify(); }
          `,
        },
        {
          filter: /pdf\/pdfBlockCrop$/,
          contents: `export async function getPdfBlockCropDataUrl(_source, block) {
            globalThis.__distillPreviewFixtures.crops.push(block.blockId); return 'data:image/png;base64,crop';
          }`,
        },
        {
          filter: /services\/notes(?:\.ts)?$/,
          contents: `
            export async function createNote(request) {
              globalThis.__distillPreviewFixtures.saved.push(request); return { ...request, id: 'saved' };
            }
            export async function updateNote(id, patch) {
              globalThis.__distillPreviewFixtures.saved.push(patch); return { ...patch, id };
            }
            export const listAllNotes = async () => [];
            export const deleteNote = async () => {};
          `,
        },
        {
          filter: /services\/modelPresets(?:\.ts)?$/,
          contents: `export const loadQaModelPreset = async () => ({ supportsVision: true });`,
        },
        {
          filter: /i18n\/uiLanguage(?:\.ts)?$/,
          contents: `export const useLocaleText = () => (_zh, en) => en;`,
        },
        {
          filter: /ui\/dialog$/,
          contents: `import React from 'react'; export const Dialog = ({ children }) => React.createElement('div', { role: 'dialog' }, children);`,
        },
      ];
      for (const mock of mocks) {
        builder.onResolve({ filter: mock.filter }, () => ({ path: mock.filter.source, namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => (
          args.path === mock.filter.source ? { contents: mock.contents, loader: 'js' } : undefined
        ));
      }
    },
  }],
});

async function mountPreview(t: TestContext, initial: DistillPreviewState, options: {
  panel?: boolean;
  appendTarget?: Note;
  generate?: Fixtures['generate'];
} = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', { url: 'http://localhost/' });
  for (const name of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'Event', 'CustomEvent']) {
    Object.defineProperty(globalThis, name, {
      value: (dom.window as unknown as Record<string, unknown>)[name], configurable: true, writable: true,
    });
  }
  runtime.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  const fixtures: Fixtures = {
    preview: initial, api: undefined!, patch: undefined!,
    calls: [], crops: [], saved: [],
    generate: options.generate ?? (async () => ({ title: 'Model', text: 'Summary with $x$.\n\n$$\nx=2\n$$\n\n| x |\n| --- |\n| 2 |', suggestedTags: ['Model', 'Math'], kind: 'equation' })),
    reidentify: async () => ({ reparsedText: '$$\nx=2\n$$' }),
  };
  runtime.__distillPreviewFixtures = fixtures;
  const bundle = await harnessBundle;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
  const { Harness } = module.exports as { Harness: import('react').ComponentType<Record<string, unknown>> };
  const container = dom.window.document.querySelector('main')!;
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    dom.window.close();
  });
  await React.act(async () => root.render(React.createElement(React.StrictMode, null,
    React.createElement(Harness, { initial, appendTarget: options.appendTarget, panel: options.panel ?? true }),
  )));
  const button = (label: string) => {
    const match = [...container.querySelectorAll('button')].find((element) => (
      element.getAttribute('aria-label') === label || element.textContent?.trim() === label
    ));
    assert.ok(match, `missing button: ${label}`);
    return match;
  };
  const click = async (element: HTMLElement) => React.act(async () => element.click());
  const input = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => React.act(async () => {
    const prototype = element.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  return { fixtures, container, button, click, input };
}

test('opening under StrictMode auto-generates once, mode/focus edits regenerate manually, and previews render math and tables', async (t) => {
  const { fixtures, container, button, click, input } = await mountPreview(t, multiBlockState());
  assert.equal(fixtures.calls.length, 1);
  assert.equal(fixtures.preview?.phase, 'ready');
  assert.equal(fixtures.preview?.kind, 'equation');
  assert.deepEqual(fixtures.preview?.selectedTags, ['Model', 'Math']);
  assert.deepEqual([...container.querySelectorAll('footer button')].map((node) => node.textContent?.trim()), [
    'Cancel', 'Regenerate', 'Confirm and save',
  ]);
  await click(button('Equation analysis'));
  await input(container.querySelector<HTMLInputElement>('[aria-label="Optional focus"]')!, 'Explain assumptions');
  assert.equal(fixtures.preview?.distillMode, 'equation');
  assert.equal(fixtures.preview?.userFocus, 'Explain assumptions');
  assert.equal(fixtures.calls.length, 1);
  await click(button('Regenerate'));
  assert.equal(fixtures.calls.length, 2);
  assert.equal(fixtures.calls[1].distillMode, 'equation');
  assert.equal(fixtures.calls[1].userFocus, 'Explain assumptions');
  await click(button('Rendered preview'));
  const rendered = container.querySelector('[aria-label="Rendered draft"]')!;
  assert.ok(rendered.querySelector('.katex'), 'real MarkdownPreview must render math');
  assert.ok(rendered.querySelector('table'), 'real MarkdownPreview must render GFM tables');
  await click(button('Math'));
  assert.deepEqual(fixtures.preview?.selectedTags, ['Model']);
  await click(button('Edit Markdown'));
  assert.equal(container.querySelector<HTMLTextAreaElement>('[aria-label="Draft Markdown"]')?.value, fixtures.preview?.distilledText);
  await click(button('Confirm and save'));
  assert.equal(fixtures.preview, null);
  assert.deepEqual((fixtures.saved[0] as { tags: string[] }).tags, ['Excerpt card', 'Model']);
});

test('block controls exclude sources, target vision per block, preserve overrides and regenerate with append context', async (t) => {
  const target = noteFromCommit(buildDistillPreviewCommit({ state: readyState(), paperId: 'paper-1' }));
  const initial = markDistillPreviewReady(multiBlockState(), { title: 'T', text: 'D' });
  const { fixtures, container, button, click } = await mountPreview(t, initial, { appendTarget: target });
  assert.equal(fixtures.calls.length, 0, 'an existing draft must not auto-generate');
  const checkboxes = container.querySelectorAll<HTMLInputElement>('ol input[type="checkbox"]');
  await click(checkboxes[0]);
  assert.deepEqual(fixtures.preview?.activeBlockIds, ['eq', 'table']);
  assert.equal(button('Confirm and save').disabled, true);
  await click(button('Re-recognize block 2'));
  assert.deepEqual(fixtures.crops, ['eq']);
  assert.equal(fixtures.preview?.blockReidentifyingId, null);
  assert.equal(fixtures.preview?.blockSourceOverrides.eq, '$$\nx=2\n$$');
  assert.equal(fixtures.preview?.selectedExcerpt.structuredBlocks?.[1].text, '$$\nx=1\n$$');
  await click(button('Regenerate'));
  assert.deepEqual(fixtures.calls[0].blocks?.map((block) => block.type), ['equation', 'table']);
  assert.match(fixtures.calls[0].text ?? '', /x=2/);
  assert.doesNotMatch(fixtures.calls[0].text ?? '', /A method/);
  assert.equal(fixtures.calls[0].appendContext?.cardTitle, target.title);
  assert.equal(fixtures.calls[0].appendContext?.existingSummary, target.contentText);
});

test('single-source editing is sent to the model and duplicate calls are locked until completion', async (t) => {
  const initial = readyState();
  const { fixtures, container, button, click, input } = await mountPreview(t, initial);
  await click(button('Edit source text'));
  await input(container.querySelector<HTMLTextAreaElement>('[aria-label="Source text"]')!, 'Only this source.');
  assert.equal(fixtures.preview?.sourceText, 'Only this source.');
  assert.equal(fixtures.calls.length, 0);
  let complete!: (result: { title: string; text: string }) => void;
  fixtures.generate = () => new Promise((resolve) => { complete = resolve; });
  let pending!: Promise<void>;
  await React.act(async () => {
    pending = fixtures.api.handleGenerateDistillPreview();
    await fixtures.api.handleGenerateDistillPreview();
  });
  assert.equal(fixtures.calls.length, 1);
  assert.equal(fixtures.calls[0].text, 'Only this source.');
  assert.equal(button('Regenerate').disabled, true);
  await React.act(async () => {
    complete({ title: 'T', text: 'D' });
    await pending;
  });
  assert.equal(fixtures.preview?.sourceText, 'Only this source.');
});

test('automatic generation failure stays editable without looping and regeneration remains available', async (t) => {
  const { fixtures, container, button, click } = await mountPreview(t, multiBlockState(), {
    generate: async () => { throw new Error('NOTE_DISTILL_FAILED: private details'); },
  });
  assert.equal(fixtures.calls.length, 1);
  assert.equal(fixtures.preview?.phase, 'editing');
  assert.equal(button('Confirm and save').disabled, true);
  assert.equal(button('Regenerate').disabled, false);
  assert.match(container.querySelector('output')?.textContent ?? '', /Failed to distill the excerpt/);
  await click(button('Method steps'));
  assert.equal(fixtures.calls.length, 1);
  fixtures.generate = async () => ({ title: 'Retry', text: 'Recovered.' });
  await click(button('Regenerate'));
  assert.equal(fixtures.calls.length, 2);
  assert.equal(fixtures.calls[1].distillMode, 'method');
  assert.equal(fixtures.preview?.phase, 'ready');
});

test('opening an existing draft does not start generation when source or Markdown is later cleared', async (t) => {
  const { fixtures, container, button, click, input } = await mountPreview(t, readyState());
  await click(button('Edit source text'));
  await input(container.querySelector<HTMLTextAreaElement>('[aria-label="Source text"]')!, '');
  await input(container.querySelector<HTMLTextAreaElement>('[aria-label="Draft Markdown"]')!, '');
  assert.equal(fixtures.calls.length, 0);
  assert.equal(button('Regenerate').disabled, true);
  assert.equal(button('Confirm and save').disabled, true);
});

test('vision failure falls back with the same mode, focus, selected blocks and prior overrides', async (t) => {
  const initial = updateDistillPreviewBlocks(multiBlockState(), {
    activeBlockIds: ['eq', 'table'], blockSourceOverrides: { eq: '$$\nx=3\n$$' },
  });
  initial.distillMode = 'result';
  initial.userFocus = 'Keep exact numbers';
  const { fixtures, container } = await mountPreview(t, initial, { panel: false });
  fixtures.reidentify = async () => { throw new Error('private backend detail'); };
  await React.act(async () => fixtures.api.handleReidentifyDistillPreview('table'));
  assert.deepEqual(fixtures.crops, ['table']);
  assert.equal(fixtures.calls.length, 1);
  assert.equal(fixtures.calls[0].distillMode, 'result');
  assert.equal(fixtures.calls[0].userFocus, 'Keep exact numbers');
  assert.equal(fixtures.calls[0].blocks?.[0].text, '$$\nx=3\n$$');
  assert.equal(fixtures.preview?.aiEnhanced, true);
  assert.match(fixtures.preview?.fallbackNotice ?? '', /fell back to text-only distillation/);
  assert.doesNotMatch(container.textContent ?? '', /private backend detail/);
  fixtures.generate = async () => { throw new Error('NOTE_DISTILL_FAILED: private'); };
  await React.act(async () => fixtures.api.handleReidentifyDistillPreview('table'));
  assert.equal(fixtures.preview?.phase, 'editing');
  assert.equal(fixtures.preview?.blockReidentifyingId, null);
  assert.match(container.querySelector('output')?.textContent ?? '', /Failed to distill the excerpt/);
});

test('a single PDF selection with a bbox retains checkbox re-identification and source provenance', async (t) => {
  const initial = readyState();
  initial.selectedExcerpt.pdfLocation = { pageNumber: 3, bbox: [0, 0, 100, 100] };
  const { fixtures, container, click } = await mountPreview(t, initial);
  assert.equal(fixtures.api.canReidentifyDistillPreview, true);
  const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  assert.equal(checkbox.disabled, false);
  await click(checkbox);
  assert.deepEqual(fixtures.crops, ['distill-selection']);
  assert.equal(fixtures.preview?.sourceText, '$$\nx=2\n$$');
  assert.equal(fixtures.preview?.originalText, initial.originalText);
  assert.equal(fixtures.preview?.aiEnhanced, true);
  assert.equal(fixtures.preview?.phase, 'editing');
});

test('cancel discards late results and disabled or unselected blocks never invoke vision', async (t) => {
  const initial = updateDistillPreviewBlocks(multiBlockState(), { activeBlockIds: ['intro', 'eq'] });
  initial.selectedExcerpt.structuredBlocks![1].hasBBox = false;
  const { fixtures } = await mountPreview(t, initial, { panel: false });
  await React.act(async () => {
    await fixtures.api.handleReidentifyDistillPreview('intro');
    await fixtures.api.handleReidentifyDistillPreview('eq');
    await fixtures.api.handleReidentifyDistillPreview('table');
  });
  assert.deepEqual(fixtures.crops, []);
  let complete!: (result: { title: string; text: string }) => void;
  fixtures.generate = () => new Promise((resolve) => { complete = resolve; });
  let pending!: Promise<void>;
  await React.act(async () => { pending = fixtures.api.handleGenerateDistillPreview(); });
  await React.act(async () => fixtures.api.handleCancelDistillPreview());
  await React.act(async () => {
    complete({ title: 'Late', text: 'Discard me' });
    await pending;
  });
  assert.equal(fixtures.preview, null);
  assert.deepEqual(fixtures.saved, []);
});
