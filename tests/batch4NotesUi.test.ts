import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';
import { excerptDisplayText, noteContentToTiptap, safeNoteUrl } from '../src/features/notes/notesTiptap.ts';
import { createNoteEditorDraftStore, fastSignature, type NoteEditorDraft } from '../src/features/notes/noteEditorUtils.ts';
import { resolveNoteAnchorLocation } from '../src/features/notes/noteAnchorLocation.ts';
import type { Note, UpdateNoteRequest } from '../src/types/notes.ts';

const note: Note = {
  id: 'local', paperId: 'paper', type: 'highlight', pageKind: 'excerpt',
  title: 'Original', content: 'Body', contentText: 'Body', tags: [], color: 'yellow',
  anchors: [{ id: 'a', label: 'P3', excerpt: '"## Original', createdAt: 1, pageIndex: 2 }],
  pdfLocation: { pageNumber: 3 }, aiChatMessageIds: [], linkedNoteIds: [], linkedPaperIds: [],
  createdAt: 1, updatedAt: 1,
};

test('legacy prices remain prose, structured documents retain text and marks', () => {
  const parsed = noteContentToTiptap({ ...note, contentText: '$50 to $100 and $x$' });
  assert.equal(parsed.content?.[0].content?.[0].text, '$50 to $100 and ');
  assert.equal(parsed.content?.[0].content?.[1].attrs?.latex, 'x');
  const numeric = noteContentToTiptap({ ...note, contentText: '$2 + 2$' });
  assert.equal(numeric.content?.[0].content?.[0].attrs?.latex, '2 + 2');
  const contentJson = { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: '$50 to $100 and $x$', marks: [{ type: 'bold' }] },
  ] }] };
  assert.deepEqual(noteContentToTiptap({ ...note, contentJson }), contentJson);
});

test('cards use canonical snapshots, clean headings only for display and allow page jumps', () => {
  const contentJson = { type: 'doc', content: [{ type: 'noteAnchorBlock', attrs: { anchorId: 'a', excerpt: 'forged' } }] };
  const card = noteContentToTiptap({ ...note, contentJson }).content?.[0];
  assert.equal(card?.attrs?.excerpt, '"## Original');
  assert.equal(excerptDisplayText(card?.attrs?.excerpt), 'Original');
  assert.equal(contentJson.content[0].attrs.excerpt, 'forged');
  assert.equal(resolveNoteAnchorLocation({ id: 'page', label: '', pdfLocation: note.pdfLocation }).pageIndex, 2);
});

test('toolbar URI policy excludes executable schemes and SVG data', () => {
  for (const url of ['JaVaScRiPt:alert(1)', 'file:///x', 'data:image/svg+xml;base64,AAA=', 'data:text/html,abc']) {
    assert.equal(safeNoteUrl(url, false), false);
    assert.equal(safeNoteUrl(url, true), false);
  }
  assert.ok(safeNoteUrl('https://example.org', false));
  assert.ok(safeNoteUrl('data:image/png;base64,AAAA', true));
});

test('page type changes the signature and oversized UTF-8 drafts report memory-only storage', () => {
  const meta = { title: '', tagText: '', color: '', contentJson: {}, contentText: '' };
  assert.notEqual(fastSignature({ ...meta, pageKind: 'log' }), fastSignature({ ...meta, pageKind: null }));
  const storage = new JSDOM('', { url: 'https://example.org' });
  const store = createNoteEditorDraftStore({ storage: storage.window.localStorage });
  const draft: NoteEditorDraft = {
    ...meta, noteId: 'n', title: '字'.repeat(1_500_000), baseUpdatedAt: 1, updatedAt: 2,
    savedSignature: '', draftSignature: '', pendingAnchors: [],
    snapshot: { contentJson: {}, contentText: '', contentHtml: '', wordCount: 0 },
  };
  assert.equal(store.write('editor', draft), true);
  assert.equal(storage.window.localStorage.length, 0);
  assert.equal(store.read('editor', 'n')?.title.length, draft.title.length);
  storage.window.close();
});

const require = createRequire(import.meta.url);
test.after(stop);

test('hybrid search preserves ranked IPC rows and lifecycle commands send versioned payloads', async () => {
  const dom = new JSDOM('');
  const calls: Array<[string, Record<string, unknown>]> = [];
  const rows = [{ ...note, id: 'first', channels: ['vector', 'fts'] },
    { ...note, id: 'second', updatedAt: 9, channels: ['fts'] }];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: dom.window.CustomEvent });
  Object.assign(dom.window, { paperquay: {
    invoke: async (command: string, args: Record<string, unknown>) => {
      calls.push([command, args]);
      if (command === 'notes_search') return { notes: rows };
      if (command === 'notes_list_revisions' || command === 'notes_list_trash') return [];
      return note;
    },
  } });
  const bundle = await build({
    stdin: { contents: "export * from './src/services/notes.ts'; export * from './src/stores/useNotesStore.ts';",
      resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  type Api = typeof import('../src/services/notes.ts') & typeof import('../src/stores/useNotesStore.ts');
  const mod = { exports: {} as Api };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const api = mod.exports;
  const store = api.useNotesStore;
  store.setState({ search: '  wing ', pageKind: 'excerpt', tag: 'air' });
  await store.getState().loadNotes();
  assert.deepEqual(store.getState().notes.map((row) => row.id), ['first', 'second']);
  assert.deepEqual(store.getState().channels.first, ['vector', 'fts']);
  await api.listNoteTrash();
  await api.restoreNote('local');
  await api.purgeNote('local');
  await api.emptyNoteTrash();
  await api.emptyNoteTrash(30);
  await api.listNoteRevisions('local');
  await api.restoreNoteRevision('local', 'revision', 123);
  assert.deepEqual(calls, [
    ['notes_search', { request: { query: 'wing', mode: 'hybrid', limit: 100, tag: 'air', pageKind: 'excerpt' } }],
    ['notes_list_trash', {}],
    ['notes_restore', { id: 'local' }],
    ['notes_purge', { id: 'local' }],
    ['notes_empty_trash', {}],
    ['notes_empty_trash', { olderThanDays: 30 }],
    ['notes_list_revisions', { noteId: 'local', limit: 20 }],
    ['notes_restore_revision', { noteId: 'local', revisionId: 'revision', expectedUpdatedAt: 123 }],
  ]);
  dom.window.close();
});

test('mounted editor defers IME writes, autosaves metadata with legacy evidence, and respects external conflicts', async () => {
  const dom = new JSDOM('<!doctype html><html lang="zh-CN"><head><title>Test</title></head><body><main></main></body></html>', {
    url: 'http://localhost/', pretendToBeVisual: true,
  });
  for (const key of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'HTMLInputElement',
    'ShadowRoot', 'MutationObserver', 'DOMParser', 'CustomEvent', 'Event', 'MouseEvent', 'KeyboardEvent',
    'getComputedStyle', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(globalThis, key, { value: Reflect.get(dom.window, key), configurable: true });
  }
  const React = require('react') as typeof import('react');
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  const bundle = await build({
    stdin: { contents: "export * from './src/features/notes/NoteEditor.tsx'; export * from './src/features/notes/NoteDrawers.tsx';",
      resolveDir: process.cwd() },
    bundle: true, write: false,
    plugins: [{
      name: 'confirmation',
      setup(builder) {
        builder.onResolve({ filter: /\/ui\/confirmHost$/ }, () => ({ path: 'confirm', namespace: 'test' }));
        builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
          contents: 'export const confirmAction = () => globalThis.confirmTestAction();',
        }));
      },
    }],
    platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react-dom'],
    loader: { '.css': 'empty' }, define: { 'import.meta.url': JSON.stringify(import.meta.url) },
  });
  let confirmed = false;
  let prompts = 0;
  Object.assign(globalThis, { confirmTestAction: async () => { prompts++; return confirmed; } });
  type Components = typeof import('../src/features/notes/NoteEditor.tsx') & typeof import('../src/features/notes/NoteDrawers.tsx');
  const mod = { exports: {} as Components };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const main = document.querySelector('main')!;
  const root = createRoot(main);
  const writes: UpdateNoteRequest[] = [];
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitForText = async (selector: string, expected: string) => {
    const deadline = Date.now() + 3000;
    let actual: string | undefined;
    while (Date.now() < deadline) {
      actual = main.querySelector(selector)?.textContent ?? undefined;
      if (actual === expected) return;
      await wait(25);
    }
    assert.equal(actual, expected);
  };
  const render = (externalUpdateNote?: Note) => root.render(React.createElement(mod.exports.NoteEditor, {
    note, externalUpdateNote, saving: false, notes: [note], papers: [], tags: [],
    onUpdate: async (_id, patch) => {
      writes.push(patch);
      return { ...note, ...patch, updatedAt: 2 } as Note;
    },
  }));
  try {
    render();
    await wait(250);
    const selector = main.querySelector('select')!;
    assert.ok(selector);
    selector.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    selector.value = 'concept';
    selector.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(1650);
    assert.equal(writes.length, 0);
    selector.dispatchEvent(new Event('compositionend', { bubbles: true }));
    await wait(1650);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].pageKind, 'concept');
    assert.deepEqual(writes[0].anchors, note.anchors);
    assert.deepEqual(writes[0].pdfLocation, note.pdfLocation);
    selector.value = 'qa';
    selector.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(25);
    selector.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, key: 's', bubbles: true }));
    await wait(50);
    assert.equal(writes.length, 2);
    render({ ...note, title: 'Vault', updatedAt: 3 });
    await wait(50);
    selector.value = 'log';
    selector.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(1650);
    assert.equal(writes.length, 2);
    const axe = require('axe-core') as typeof import('axe-core');
    const report = await axe.run(main, { rules: { 'color-contrast': { enabled: false } } });
    assert.deepEqual(report.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);

    const linkedNote: Note = { ...note, id: 'linked', contentJson: { type: 'doc', content: [
      { type: 'noteAnchorBlock', attrs: { anchorId: 'a', excerpt: 'forged' } },
      { type: 'paragraph', content: [{ type: 'wikiLink', attrs: { noteId: 'n15', label: 'Stale' } },
        { type: 'inlineMath', attrs: { latex: 'x^2' } }] },
    ] } };
    const locations = { current: null as ((id: string) => void) | null };
    const renderLinks = (title: string) => root.render(React.createElement(mod.exports.NoteEditor, {
      key: 'linked', note: linkedNote, saving: false, removeLocationRef: locations,
      notes: Array.from({ length: 16 }, (_, index) => ({ ...note, id: 'n' + index, title })),
      onUpdate: (_id, patch) => { writes.push(patch); },
    }));
    renderLinks('Current');
    await waitForText('[data-note-id="n15"]', '[[Current]]');
    renderLinks('Renamed');
    await waitForText('[data-note-id="n15"]', '[[Renamed]]');
    assert.equal(main.querySelector('.pq-note-anchor-card-quote')?.textContent, '“Original”');
    const math = main.querySelector<HTMLElement>('.ProseMirror .katex');
    assert.ok(math);
    math.click();
    await wait(80);
    const input = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
    assert.equal(input?.value, 'x^2');
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'y^3');
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(60);
    assert.equal(document.querySelector('[role="dialog"] annotation')?.textContent, 'y^3');
    document.querySelector<HTMLButtonElement>('[role="dialog"] .pq-button-primary')!.click();
    await wait(80);
    assert.equal(main.querySelector('.ProseMirror annotation')?.textContent, 'y^3',
      main.querySelector('.ProseMirror .katex')?.parentElement?.outerHTML.slice(0, 200));
    const editor = (main.querySelector('.ProseMirror') as HTMLElement & { editor: import('@tiptap/core').Editor }).editor;
    editor.commands.deleteRange({ from: 0, to: 1 });
    await wait(50);
    assert.equal(prompts, 1);
    assert.ok(main.querySelector('.pq-note-anchor-card'));
    assert.ok(locations.current);
    locations.current('a');
    await wait(80);
    assert.deepEqual(writes.at(-1)?.anchors, []);
    assert.equal(writes.at(-1)?.pdfLocation, null);
    assert.equal(main.querySelector('.pq-note-anchor-card'), null);
    assert.doesNotMatch(JSON.stringify(writes.at(-1)?.contentJson), /noteAnchorBlock/);

    const calls: string[] = [];
    let restoredId = '';
    Object.assign(dom.window, { paperquay: {
      invoke: async (name: string) => {
        calls.push(name);
        if (name === 'notes_list_trash') return [note];
        if (name === 'notes_list_revisions') return [{ ...note, reason: 'mcp', contentText: 'Before MCP' }];
        return note;
      },
    } });
    const click = (label: string) => {
      const button = Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.trim() === label);
      assert.ok(button, label);
      button.click();
    };
    const checkDialog = async () => {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      assert.ok(dialog);
      const audit = await axe.run(dialog, { rules: { 'color-contrast': { enabled: false } } });
      assert.deepEqual(audit.violations.map((v) => v.id), []);
    };
    root.render(React.createElement(mod.exports.TrashDrawer, {
      generation: 1, restored: (item) => { restoredId = item.id; },
    }));
    await wait(100);
    click('回收站 (1)');
    await wait(100);
    await checkDialog();
    click('永久删除');
    await wait(40);
    assert.ok(!calls.includes('notes_purge'));
    confirmed = true;
    click('永久删除');
    await wait(50);
    assert.ok(calls.includes('notes_purge'));
    click('清空回收站');
    await wait(50);
    assert.ok(calls.includes('notes_empty_trash'));
    click('恢复');
    await wait(50);
    assert.equal(restoredId, note.id);
    root.render(React.createElement(mod.exports.RevisionDrawer, {
      note, sourceId: 'test', disabled: false, close: () => {}, restored: () => {},
    }));
    await wait(100);
    await checkDialog();
    assert.match(document.body.textContent ?? '', /Before MCP/);
    click('恢复此版本');
    await wait(80);
    assert.ok(calls.includes('notes_restore_revision'));
  } finally {
    root.unmount();
    dom.window.close();
  }
});
