import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { Editor, JSONContent } from '@tiptap/core';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  applyDraftContentToEditor,
  computeDraftFastSignature,
  createPendingDraftSyncToken,
  normalizeEditableNoteTitle,
  resolvePendingDraftBackfill,
  shouldKeepPendingDraftSync,
} from '../src/features/notes/editor/draftRestore.ts';
import {
  NOTE_EDITOR_DRAFT_STORAGE_PREFIX,
  fastSignature,
  type NoteEditorDraft,
  type NoteEditorSnapshotTracker,
} from '../src/features/notes/noteEditorUtils.ts';
import { extractNoteAnchorIds } from '../src/features/notes/notesTiptap.ts';
import type { Note, NoteAnchor, UpdateNoteRequest } from '../src/types/notes.ts';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());
for (const name of [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTableCellElement',
  'ShadowRoot',
  'MutationObserver',
  'DOMParser',
  'CustomEvent',
  'Event',
  'MouseEvent',
  'getComputedStyle',
  'localStorage',
] as const) {
  Object.defineProperty(globalThis, name, {
    value: dom.window[name],
    configurable: true,
    writable: true,
  });
}
globalThis.requestAnimationFrame = (callback: FrameRequestCallback) =>
  setTimeout(() => callback(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame = (handle: number) => clearTimeout(handle);
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface EditorGate {
  isHeld(): boolean;
  subscribe(listener: () => void): () => void;
  hold(): void;
  release(): void;
}

function createEditorGate(): EditorGate {
  let held = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    isHeld: () => held,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hold() {
      if (held) return;
      held = true;
      notify();
    },
    release() {
      if (!held) return;
      held = false;
      notify();
    },
  };
}

const editorGate = createEditorGate();
(globalThis as Record<string, unknown>).__draftRestoreEditorGate = editorGate;

const require = createRequire(import.meta.url);
const React = require('react') as typeof import('react');
const { act } = React;
const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

interface BundledNoteEditorExports {
  NoteEditor: React.ComponentType<Record<string, unknown>>;
  readNoteEditorDraft: (sourceId: string, noteId: string) => NoteEditorDraft | null;
  writeNoteEditorDraft: (sourceId: string, draft: NoteEditorDraft) => void;
  clearNoteEditorDraft: (sourceId: string, noteId: string) => void;
}

const bundle = await build({
  stdin: {
    contents: `
      export { NoteEditor } from './src/features/notes/NoteEditor.tsx';
      export {
        readNoteEditorDraft,
        writeNoteEditorDraft,
        clearNoteEditorDraft,
      } from './src/features/notes/noteEditorUtils.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
    sourcefile: 'noteEditorDraftRestoreEntry.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  define: { 'import.meta.url': '"http://localhost/test.js"' },
  external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  loader: { '.css': 'empty' },
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'confirm-action-stub',
      setup(builder) {
        builder.onResolve({ filter: /(^|\/)ui\/confirmHost(\.tsx)?$/ }, () => ({
          path: 'confirmHost',
          namespace: 'stub',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export const confirmAction = () => Promise.resolve(true);
            export const ConfirmHost = () => null;
          `,
        }));
      },
    },
    {
      name: 'tiptap-delayed-editor-gate',
      setup(builder) {
        builder.onResolve({ filter: /^@tiptap\/react$/ }, (args) => {
          if (args.namespace === 'tiptap-gate') return null;
          return { path: '@tiptap/react', namespace: 'tiptap-gate' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'tiptap-gate' }, () => ({
          loader: 'js',
          resolveDir: process.cwd(),
          contents: `
            import * as TiptapReact from '@tiptap/react';
            import { useSyncExternalStore } from 'react';
            export * from '@tiptap/react';
            export function useEditor(options, deps) {
              const realEditor = TiptapReact.useEditor(options, deps);
              const gate = globalThis.__draftRestoreEditorGate;
              const held = useSyncExternalStore(
                gate ? gate.subscribe : () => () => {},
                gate ? gate.isHeld : () => false,
                () => false,
              );
              return held ? null : realEditor;
            }
          `,
        }));
      },
    },
  ],
});

const bundledModule = { exports: {} as BundledNoteEditorExports };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
  require,
  bundledModule,
  bundledModule.exports,
);
const { NoteEditor, readNoteEditorDraft, clearNoteEditorDraft } = bundledModule.exports;

function makeAnchor(id: string, excerpt: string, pageNumber = 3): NoteAnchor {
  return {
    id,
    paperId: 'paper-1',
    label: `P${pageNumber}`,
    sourceTitle: 'Tiltrotor Study',
    excerpt,
    source: 'pdf',
    pageIndex: pageNumber - 1,
    pdfLocation: { pageNumber },
    createdAt: 1,
  };
}

function docWithTextAndAnchors(text: string, anchors: NoteAnchor[] = []): JSONContent {
  const content: JSONContent[] = [
    {
      type: 'paragraph',
      content: text ? [{ type: 'text', text }] : undefined,
    },
  ];
  for (const anchor of anchors) {
    content.push({
      type: 'noteAnchorBlock',
      attrs: {
        anchorId: anchor.id,
        label: anchor.label,
        sourceLabel: '摘录',
        sourceTitle: anchor.sourceTitle ?? 'Tiltrotor Study',
        excerpt: anchor.excerpt,
        aiEnhanced: false,
      },
    });
  }
  return { type: 'doc', content };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  const contentText = overrides.contentText ?? overrides.content ?? 'Saved body';
  const contentJson = overrides.contentJson ?? docWithTextAndAnchors(contentText, overrides.anchors ?? []);
  return {
    id: overrides.id ?? 'note-1',
    paperId: overrides.paperId ?? 'global-notes',
    type: overrides.type ?? 'standalone',
    pageKind: overrides.pageKind ?? null,
    title: overrides.title ?? 'Saved title',
    content: overrides.content ?? contentText,
    contentText,
    contentJson,
    contentHtml: overrides.contentHtml ?? `<p>${contentText}</p>`,
    aiChatMessageIds: overrides.aiChatMessageIds ?? [],
    anchors: overrides.anchors ?? [],
    tags: overrides.tags ?? [],
    color: overrides.color ?? '#fef3c7',
    createdAt: overrides.createdAt ?? 1,
    updatedAt: overrides.updatedAt ?? 10,
    linkedPaperIds: overrides.linkedPaperIds ?? [],
    linkedNoteIds: overrides.linkedNoteIds ?? [],
    wordCount: overrides.wordCount ?? 2,
  };
}

function seedLocalStorageDraft(sourceId: string, draft: NoteEditorDraft): void {
  const key = `${NOTE_EDITOR_DRAFT_STORAGE_PREFIX}${sourceId}::${draft.noteId}`;
  window.localStorage.setItem(
    key,
    JSON.stringify({
      ...draft,
      snapshot: { ...draft.snapshot, contentHtml: '' },
    }),
  );
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

async function editEditorParagraph(container: HTMLElement, nextText: string): Promise<void> {
  const textbox = container.querySelector('[role="textbox"]') as HTMLElement | null;
  assert.ok(textbox, 'Tiptap textbox must be mounted');
  const paragraph = textbox.querySelector('p');
  assert.ok(paragraph, 'editor must contain an editable paragraph');
  await act(async () => {
    paragraph.textContent = nextText;
    // 等待 MutationObserver -> ProseMirror DOMObserver -> Tiptap onUpdate + 120ms 节流提交完成
    await new Promise((resolve) => setTimeout(resolve, 180));
  });
}

async function clickButton(container: HTMLElement, label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find((item) =>
    item.textContent?.includes(label),
  ) as HTMLButtonElement | undefined;
  assert.ok(button, `Missing button containing "${label}"`);
  assert.equal(button.disabled, false, `Button "${label}" must be enabled`);
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

test('draftRestore helpers normalize sentinel titles and validate delayed backfill by content identity only', () => {
  assert.equal(normalizeEditableNoteTitle('未命名笔记'), '');
  assert.equal(normalizeEditableNoteTitle('Untitled Note'), '');
  assert.equal(normalizeEditableNoteTitle('  Untitled Note  '), '');
  assert.equal(normalizeEditableNoteTitle('Custom Title'), 'Custom Title');

  const draftDoc = docWithTextAndAnchors('Restored draft body');
  const dbDoc = docWithTextAndAnchors('DB body');
  const baseDraft: NoteEditorDraft = {
    noteId: 'note-1',
    baseUpdatedAt: 10,
    savedSignature: 'saved',
    draftSignature: 'draft',
    title: '未命名笔记',
    tagText: '',
    color: '#fef3c7',
    snapshot: { contentJson: draftDoc, contentHtml: '', contentText: 'Restored draft body', wordCount: 3 },
    pendingAnchors: [],
    updatedAt: 100,
  };

  assert.equal(
    computeDraftFastSignature(baseDraft),
    computeDraftFastSignature({ ...baseDraft, title: '' }),
    'sentinel zh title must match empty normalized title signature',
  );
  assert.equal(
    computeDraftFastSignature({ ...baseDraft, title: 'Untitled Note' }),
    computeDraftFastSignature({ ...baseDraft, title: '' }),
    'sentinel en title must match empty normalized title signature',
  );

  const token = createPendingDraftSyncToken('note-1', baseDraft);

  // 元数据（title / tagText / color / updatedAt）在编辑器挂载前修改后，只要正文哈希一致仍必须回填
  const metadataMutatedDraft: NoteEditorDraft = {
    ...baseDraft,
    title: 'Renamed Before Mount',
    tagText: 'aero, rotor',
    color: '#dbeafe',
    updatedAt: 500,
  };
  assert.deepEqual(
    resolvePendingDraftBackfill({
      token,
      activeNoteId: 'note-1',
      loadedNoteId: 'note-1',
      currentContentJson: draftDoc,
      storedDraft: metadataMutatedDraft,
      editorContentJson: dbDoc,
    }),
    { action: 'apply', contentJson: draftDoc },
  );

  // 编辑器已含草稿正文时直接 clear，绝不卡死
  assert.deepEqual(
    resolvePendingDraftBackfill({
      token,
      activeNoteId: 'note-1',
      loadedNoteId: 'note-1',
      currentContentJson: draftDoc,
      storedDraft: metadataMutatedDraft,
      editorContentJson: draftDoc,
    }),
    { action: 'clear' },
  );

  // 切笔记、缺失草稿或正文已变化时一律 clear
  assert.deepEqual(
    resolvePendingDraftBackfill({
      token,
      activeNoteId: 'note-2',
      loadedNoteId: 'note-2',
      currentContentJson: draftDoc,
      storedDraft: metadataMutatedDraft,
      editorContentJson: dbDoc,
    }),
    { action: 'clear' },
  );
  assert.deepEqual(
    resolvePendingDraftBackfill({
      token,
      activeNoteId: 'note-1',
      loadedNoteId: 'note-1',
      currentContentJson: draftDoc,
      storedDraft: null,
      editorContentJson: dbDoc,
    }),
    { action: 'clear' },
  );

  assert.equal(
    shouldKeepPendingDraftSync({
      token,
      noteId: 'note-1',
      sameNote: true,
      forceApplyIncoming: false,
      hasStoredDraft: true,
      draftMatchesIncoming: false,
    }),
    true,
  );
  assert.equal(
    shouldKeepPendingDraftSync({
      token,
      noteId: 'note-2',
      sameNote: false,
      forceApplyIncoming: false,
      hasStoredDraft: true,
      draftMatchesIncoming: false,
    }),
    false,
  );
  assert.equal(
    shouldKeepPendingDraftSync({
      token,
      noteId: 'note-1',
      sameNote: true,
      forceApplyIncoming: true,
      hasStoredDraft: true,
      draftMatchesIncoming: false,
    }),
    false,
  );

  // applyDraftContentToEditor 即使 setContent 抛错也必须在 finally 复位挂起标志
  let cleared = 0;
  let flushed = 0;
  const okEditor = {
    commands: {
      setContent: (_doc: JSONContent, _opts?: { emitUpdate?: boolean }) => true,
    },
  } as unknown as Editor;
  const tracker = {
    flush: () => {
      flushed += 1;
      return baseDraft.snapshot;
    },
  } as unknown as NoteEditorSnapshotTracker;
  applyDraftContentToEditor(okEditor, draftDoc, () => { cleared += 1; }, tracker);
  assert.equal(cleared, 1);
  assert.equal(flushed, 1);

  const failingEditor = {
    commands: {
      setContent: () => {
        throw new Error('corrupt doc');
      },
    },
  } as unknown as Editor;
  assert.throws(() => {
    applyDraftContentToEditor(failingEditor, draftDoc, () => { cleared += 1; }, tracker);
  }, /corrupt doc/);
  assert.equal(cleared, 2);
});

test('restoring drafts with sentinel titles ("未命名笔记" / "Untitled Note") preserves subsequent body edits, excerpt anchors, and tab-switch flushes', async () => {
  for (const sentinelTitle of ['未命名笔记', 'Untitled Note'] as const) {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const sourceId = `sentinel-restore-${sentinelTitle === '未命名笔记' ? 'zh' : 'en'}`;
    const noteId = `note-${sentinelTitle === '未命名笔记' ? 'zh' : 'en'}`;
    const existingAnchor = makeAnchor(`anchor-draft-${noteId}`, 'Original draft excerpt', 3);
    const insertedAnchor = makeAnchor(`anchor-added-${noteId}`, 'Post-restore excerpt', 7);
    const dbNote = makeNote({
      id: noteId,
      title: sentinelTitle,
      contentText: 'Saved DB body',
      anchors: [],
      updatedAt: 10,
    });
    const draftJson = docWithTextAndAnchors('Restored draft body', [existingAnchor]);
    const savedSig = fastSignature({
      title: '',
      tagText: '',
      color: dbNote.color,
      contentJson: dbNote.contentJson!,
      contentText: dbNote.contentText!,
    });
    const rawDraftSig = fastSignature({
      title: sentinelTitle,
      tagText: '',
      color: dbNote.color,
      contentJson: draftJson,
      contentText: 'Restored draft body',
    });

    seedLocalStorageDraft(sourceId, {
      noteId,
      baseUpdatedAt: dbNote.updatedAt,
      savedSignature: savedSig,
      draftSignature: rawDraftSig,
      title: sentinelTitle,
      tagText: '',
      color: dbNote.color,
      snapshot: {
        contentJson: draftJson,
        contentHtml: '',
        contentText: 'Restored draft body',
        wordCount: 3,
      },
      pendingAnchors: [existingAnchor],
      updatedAt: 20,
    });

    const patches: Array<{ id: string; patch: UpdateNoteRequest }> = [];
    const onUpdate = async (id: string, patch: UpdateNoteRequest) => {
      patches.push({ id, patch });
      return makeNote({
        ...dbNote,
        title: patch.title ?? dbNote.title,
        content: patch.content ?? dbNote.content,
        contentText: patch.contentText ?? dbNote.contentText,
        contentJson: patch.contentJson ?? dbNote.contentJson,
        contentHtml: patch.contentHtml ?? dbNote.contentHtml,
        anchors: patch.anchors ?? dbNote.anchors,
        updatedAt: 30,
      });
    };

    try {
      await act(async () => {
        root.render(
          React.createElement(NoteEditor, {
            note: dbNote,
            saving: false,
            onUpdate,
            editorSourceId: sourceId,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
      });

      const titleInput = container.querySelector('input') as HTMLInputElement | null;
      assert.ok(titleInput);
      assert.equal(titleInput.value, '', `sentinel title "${sentinelTitle}" must normalize to empty input`);

      const textbox = container.querySelector('[role="textbox"]') as HTMLElement | null;
      assert.ok(textbox);
      assert.match(textbox.textContent ?? '', /Restored draft body/);

      // 在恢复的草稿正文上继续编辑，并追加新的摘录锚点
      await editEditorParagraph(container, `Edited body after ${sentinelTitle} restore`);
      await act(async () => {
        root.render(
          React.createElement(NoteEditor, {
            note: dbNote,
            saving: false,
            onUpdate,
            editorSourceId: sourceId,
            pendingAnchorInsert: {
              requestId: `req-${noteId}`,
              noteId,
              anchor: insertedAnchor,
            },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 40));
      });

      await clickButton(container, '保存');

      assert.equal(patches.length, 1, `save must fire after restoring "${sentinelTitle}" draft`);
      const saved = patches[0].patch;
      assert.match(
        saved.contentText ?? '',
        new RegExp(`Edited body after ${sentinelTitle} restore`),
        'new body edit after draft restore must not be discarded',
      );
      const anchorIdsInDoc = extractNoteAnchorIds(saved.contentJson);
      assert.equal(anchorIdsInDoc.has(existingAnchor.id), true, 'restored draft excerpt anchor must survive');
      assert.equal(anchorIdsInDoc.has(insertedAnchor.id), true, 'newly inserted excerpt anchor must survive');
      assert.deepEqual(
        (saved.anchors ?? []).map((item) => item.id).sort(),
        [existingAnchor.id, insertedAnchor.id].sort(),
        'saved anchors list must include both restored and newly inserted excerpt anchors',
      );

      // 再次编辑并切到另一篇笔记：验证 flushLiveEditor 不会丢弃刚输入的正文
      const savedNote = makeNote({
        ...dbNote,
        title: saved.title ?? '',
        content: saved.content ?? '',
        contentText: saved.contentText ?? '',
        contentJson: saved.contentJson ?? draftJson,
        anchors: saved.anchors ?? [],
        updatedAt: 30,
      });
      await act(async () => {
        root.render(
          React.createElement(NoteEditor, {
            note: savedNote,
            saving: false,
            onUpdate,
            editorSourceId: sourceId,
          }),
        );
      });
      await editEditorParagraph(container, `Post-save edit before tab switch (${sentinelTitle})`);
      await act(async () => {
        root.render(
          React.createElement(NoteEditor, {
            note: makeNote({ id: `other-${noteId}`, title: 'Other Note' }),
            saving: false,
            onUpdate,
            editorSourceId: sourceId,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
      });

      const flushed = readNoteEditorDraft(sourceId, noteId);
      assert.ok(flushed, 'switching away must flush the newly edited body to draft storage');
      assert.match(
        flushed.snapshot.contentText,
        new RegExp(`Post-save edit before tab switch \\(${sentinelTitle}\\)`),
      );
    } finally {
      await act(async () => root.unmount());
      clearNoteEditorDraft(sourceId, noteId);
      window.localStorage.clear();
      container.remove();
    }
  }
});

test('delayed editor mount (immediatelyRender: false) backfills draft even after pre-mount title/tag edits, then preserves body edits and anchors on save', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const sourceId = 'delayed-mount-restore';
  const noteId = 'note-delayed';
  const draftAnchor = makeAnchor('anchor-delayed-1', 'Delayed mount excerpt evidence', 5);
  const dbNote = makeNote({
    id: noteId,
    title: '未命名笔记',
    contentText: 'Old DB content',
    tags: [],
    anchors: [],
    updatedAt: 10,
  });
  const draftJson = docWithTextAndAnchors('Delayed draft body', [draftAnchor]);
  const savedSig = fastSignature({
    title: '',
    tagText: '',
    color: dbNote.color,
    contentJson: dbNote.contentJson!,
    contentText: dbNote.contentText!,
  });

  seedLocalStorageDraft(sourceId, {
    noteId,
    baseUpdatedAt: dbNote.updatedAt,
    savedSignature: savedSig,
    draftSignature: fastSignature({
      title: '未命名笔记',
      tagText: '',
      color: dbNote.color,
      contentJson: draftJson,
      contentText: 'Delayed draft body',
    }),
    title: '未命名笔记',
    tagText: '',
    color: dbNote.color,
    snapshot: {
      contentJson: draftJson,
      contentHtml: '',
      contentText: 'Delayed draft body',
      wordCount: 3,
    },
    pendingAnchors: [draftAnchor],
    updatedAt: 20,
  });

  const patches: UpdateNoteRequest[] = [];
  const onUpdate = async (_id: string, patch: UpdateNoteRequest) => {
    patches.push(patch);
    return makeNote({ ...dbNote, ...patch, updatedAt: 40 });
  };

  try {
    // 1. 冻结编辑器挂载，模拟 immediatelyRender: false 期间 editor 尚未就绪
    editorGate.hold();
    await act(async () => {
      root.render(
        React.createElement(NoteEditor, {
          note: dbNote,
          saving: false,
          onUpdate,
          editorSourceId: sourceId,
        }),
      );
    });
    assert.equal(
      container.querySelector('[role="textbox"]'),
      null,
      'editor must still be unmounted while held',
    );

    // 2. 在 editor 挂载前修改标题和标签，并等待超过 300ms 触发草稿防抖重写（推进 updatedAt）
    const titleInput = container.querySelector('input') as HTMLInputElement | null;
    assert.ok(titleInput);
    assert.equal(titleInput.value, '');
    await setInputValue(titleInput, 'Renamed Before Mount');

    const tagToggleButton = container.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    assert.ok(tagToggleButton, 'tag toggle button must exist');
    await act(async () => {
      tagToggleButton.click();
    });
    const tagInput = container.querySelector('input[placeholder="tag1, tag2"]') as HTMLInputElement | null;
    assert.ok(tagInput, 'tag input must open before editor mounts');
    await setInputValue(tagInput, 'aero, rotor');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    // 3. 释放 editor 挂载：延迟回填必须把草稿正文和锚点写入 Tiptap 并清零挂起标志
    await act(async () => {
      editorGate.release();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    const textbox = container.querySelector('[role="textbox"]') as HTMLElement | null;
    assert.ok(textbox, 'Tiptap editor must mount after release');
    assert.match(textbox.textContent ?? '', /Delayed draft body/, 'draft body must backfill into newly mounted editor');
    assert.equal(titleInput.value, 'Renamed Before Mount', 'pre-mount title edit must be preserved');

    // 4. 在完成回填的编辑器里继续修改正文并保存：验证挂起标志已复位，新正文与锚点全部落盘
    await editEditorParagraph(container, 'Delayed draft body + post-mount body edit');
    await clickButton(container, '保存');

    assert.equal(patches.length, 1);
    assert.equal(patches[0].title, 'Renamed Before Mount');
    assert.deepEqual(patches[0].tags, ['aero', 'rotor']);
    assert.match(patches[0].contentText ?? '', /Delayed draft body \+ post-mount body edit/);
    assert.equal(extractNoteAnchorIds(patches[0].contentJson).has(draftAnchor.id), true);
    assert.deepEqual(
      (patches[0].anchors ?? []).map((item) => item.id),
      [draftAnchor.id],
    );
  } finally {
    editorGate.release();
    await act(async () => root.unmount());
    clearNoteEditorDraft(sourceId, noteId);
    window.localStorage.clear();
    container.remove();
  }
});

test('synchronous draft restore on a mounted editor immediately clears pending sync so subsequent edits save', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const sourceId = 'sync-restore-mounted';
  const noteId = 'note-sync';
  const syncAnchor = makeAnchor('anchor-sync-1', 'Sync draft excerpt', 4);
  const dbNote = makeNote({
    id: noteId,
    title: 'Untitled Note',
    contentText: 'Initial clean body',
    updatedAt: 10,
  });

  const patches: UpdateNoteRequest[] = [];
  const onUpdate = async (_id: string, patch: UpdateNoteRequest) => {
    patches.push(patch);
    return makeNote({ ...dbNote, ...patch, updatedAt: 20 });
  };

  try {
    // 1. 先干净挂载，使 editor 已创建且未销毁
    await act(async () => {
      root.render(
        React.createElement(NoteEditor, {
          note: dbNote,
          saving: false,
          onUpdate,
          editorSourceId: sourceId,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    // 2. 写入带哨兵标题的草稿，再以新的 note 对象引用重跑 hydration，触发同步 setContent 分支
    const draftJson = docWithTextAndAnchors('Sync restored draft', [syncAnchor]);
    seedLocalStorageDraft(sourceId, {
      noteId,
      baseUpdatedAt: dbNote.updatedAt,
      savedSignature: fastSignature({
        title: '',
        tagText: '',
        color: dbNote.color,
        contentJson: dbNote.contentJson!,
        contentText: dbNote.contentText!,
      }),
      draftSignature: fastSignature({
        title: 'Untitled Note',
        tagText: '',
        color: dbNote.color,
        contentJson: draftJson,
        contentText: 'Sync restored draft',
      }),
      title: 'Untitled Note',
      tagText: '',
      color: dbNote.color,
      snapshot: {
        contentJson: draftJson,
        contentHtml: '',
        contentText: 'Sync restored draft',
        wordCount: 3,
      },
      pendingAnchors: [syncAnchor],
      updatedAt: 15,
    });

    await act(async () => {
      root.render(
        React.createElement(NoteEditor, {
          note: { ...dbNote },
          saving: false,
          onUpdate,
          editorSourceId: sourceId,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const textbox = container.querySelector('[role="textbox"]') as HTMLElement | null;
    assert.ok(textbox);
    assert.match(textbox.textContent ?? '', /Sync restored draft/);

    await editEditorParagraph(container, 'Sync restored draft + follow-up edit');
    await clickButton(container, '保存');

    assert.equal(patches.length, 1);
    assert.match(patches[0].contentText ?? '', /Sync restored draft \+ follow-up edit/);
    assert.equal(extractNoteAnchorIds(patches[0].contentJson).has(syncAnchor.id), true);
    assert.deepEqual(
      (patches[0].anchors ?? []).map((item) => item.id),
      [syncAnchor.id],
    );
  } finally {
    await act(async () => root.unmount());
    clearNoteEditorDraft(sourceId, noteId);
    window.localStorage.clear();
    container.remove();
  }
});

test('switching noteId while a draft backfill is pending clears pending state cleanly without corrupting either note', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const sourceId = 'switch-note-clears-pending';
  const noteA = makeNote({ id: 'note-a', title: 'Note A', contentText: 'DB A', updatedAt: 10 });
  const noteB = makeNote({ id: 'note-b', title: 'Note B', contentText: 'DB B', updatedAt: 10 });
  const anchorA = makeAnchor('anchor-a', 'Excerpt A', 2);
  const draftJsonA = docWithTextAndAnchors('Unsaved draft A', [anchorA]);

  seedLocalStorageDraft(sourceId, {
    noteId: 'note-a',
    baseUpdatedAt: noteA.updatedAt,
    savedSignature: fastSignature({
      title: noteA.title,
      tagText: '',
      color: noteA.color,
      contentJson: noteA.contentJson!,
      contentText: noteA.contentText!,
    }),
    draftSignature: fastSignature({
      title: noteA.title,
      tagText: '',
      color: noteA.color,
      contentJson: draftJsonA,
      contentText: 'Unsaved draft A',
    }),
    title: noteA.title,
    tagText: '',
    color: noteA.color,
    snapshot: {
      contentJson: draftJsonA,
      contentHtml: '',
      contentText: 'Unsaved draft A',
      wordCount: 3,
    },
    pendingAnchors: [anchorA],
    updatedAt: 20,
  });

  const savedCalls: Array<{ id: string; patch: UpdateNoteRequest }> = [];
  const onUpdate = async (id: string, patch: UpdateNoteRequest) => {
    savedCalls.push({ id, patch });
    return makeNote({ id, ...patch, updatedAt: 30 });
  };

  try {
    // 1. 在 editor 未挂载状态下打开 Note A，建立挂起回填令牌
    editorGate.hold();
    await act(async () => {
      root.render(
        React.createElement(NoteEditor, {
          note: noteA,
          saving: false,
          onUpdate,
          editorSourceId: sourceId,
        }),
      );
    });

    // 2. 尚未回填即切换到 Note B，然后挂载 Note B 的编辑器
    await act(async () => {
      root.render(
        React.createElement(NoteEditor, {
          note: noteB,
          saving: false,
          onUpdate,
          editorSourceId: sourceId,
        }),
      );
    });
    await act(async () => {
      editorGate.release();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    // Note A 的草稿未被陈旧编辑器覆盖
    const preservedDraftA = readNoteEditorDraft(sourceId, 'note-a');
    assert.ok(preservedDraftA);
    assert.match(preservedDraftA.snapshot.contentText, /Unsaved draft A/);

    // Note B 的挂起标志已清空：正文编辑可以正常保存
    const textbox = container.querySelector('[role="textbox"]') as HTMLElement | null;
    assert.ok(textbox);
    assert.match(textbox.textContent ?? '', /DB B/);

    await editEditorParagraph(container, 'Fresh edit on Note B');
    await clickButton(container, '保存');

    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].id, 'note-b');
    assert.match(savedCalls[0].patch.contentText ?? '', /Fresh edit on Note B/);
  } finally {
    editorGate.release();
    await act(async () => root.unmount());
    clearNoteEditorDraft(sourceId, 'note-a');
    clearNoteEditorDraft(sourceId, 'note-b');
    window.localStorage.clear();
    container.remove();
  }
});
