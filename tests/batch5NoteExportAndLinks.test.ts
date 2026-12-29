import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const { serializeNoteMarkdown } = require('../electron/backend/noteVault.cjs');
const { parseMarkdownToTiptap } = require('../src/shared/markdownToTiptap.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createNoteCommands } = require('../electron/backend/noteCommands.cjs');
const { createNoteExportCommands } = require('../electron/backend/noteExportCommands.cjs');
const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
const { validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-note-export-'));
  const targetDir = path.join(dir, 'out');
  mkdirSync(targetDir);
  const appPaths = { dataDir: path.join(dir, 'data'), notesDatabasePath: path.join(dir, 'notes.sqlite') };
  const noteStore = createNoteStore(appPaths);
  t.after(() => {
    noteStore.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const store = {
    load: () => ({ settings: {} }),
    getPaper: (id: string) => ({ id, title: 'Research ' + id, year: '2025', authors: [{ name: 'Jane Doe' }] }),
  };
  const pathPolicy = createPathPolicy({ appPaths, store });
  pathPolicy.approveWritePath(targetDir);
  let printed = '';
  const context = { noteStore, pathPolicy, store, renderPdf: async (html: string) => {
    printed = html;
    return Buffer.from('%PDF-stub');
  } };
  const commands = { ...createNoteCommands(context), ...createNoteExportCommands(context) };
  return { dir, targetDir, noteStore, commands, pathPolicy, printed: () => printed };
}

test('typed export and mention IPC reject invalid scope, format, style and image flags', () => {
  const args = { noteId: 'n', format: 'html', targetDir: 'out' };
  validateIpcArgs('notes_export_note', args);
  for (const patch of [{ format: 'exe' }, { citationStyle: 'bad' }, { extractImages: 1 }, { noteId: undefined }]) {
    assert.throws(() => validateIpcArgs('notes_export_note', { ...args, ...patch }), /IPC_INVALID_ARGS/);
  }
  assert.throws(() => validateIpcArgs('notes_export_folder', args), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcArgs('notes_list_unlinked_mentions', {}), /IPC_INVALID_ARGS/);
});

test('standalone references, relative image bytes, escaped HTML and injected PDF', async (t) => {
  const { commands, noteStore, targetDir, dir, pathPolicy, printed } = fixture(t);
  const local = path.join(dir, 'local.jpg');
  writeFileSync(local, 'local');
  const target = noteStore.createNote({ title: 'Origin' });
  const note = noteStore.createNote({
    title: 'Report', linkedPaperIds: ['p3'], contentJson: { type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: '<script>bad()</script> @p2 ' },
        { type: 'paperReference', attrs: { paperId: 'p1', label: 'One' } },
        { type: 'wikiLink', attrs: { noteId: target.id, label: 'Old', heading: 'H', alias: 'A' } },
      ] },
      { type: 'image', attrs: { src: 'data:image/png;base64,YWJj' } },
      { type: 'image', attrs: { src: local } },
    ] },
  });
  const args = { noteId: note.id, targetDir, format: 'markdown', extractImages: true };
  await assert.rejects(commands.notes_export_note(args), /denied/);
  assert.deepEqual(readdirSync(targetDir), []);
  pathPolicy.approveReadFilesOnly([local]);
  for (const citationStyle of ['gbt7714', 'apa7', 'ieee']) {
    const { files } = await commands.notes_export_note({ ...args, citationStyle });
    const markdown = readFileSync(files[0], 'utf8');
    assert.match(markdown, /\[\[Origin#H\|A\]\]/);
    assert.match(markdown, /## References/);
    for (const id of ['p1', 'p2', 'p3']) assert.equal(markdown.split('Research ' + id).length, 2);
    if (citationStyle === 'apa7') assert.match(markdown, /\(2025\)/);
    if (citationStyle === 'ieee') assert.match(markdown, /J\. Doe/);
  }
  const md = readFileSync(path.join(targetDir, 'Report.md'), 'utf8');
  assert.match(md, /Report_assets\/image-1.png/);
  assert.equal(readFileSync(path.join(targetDir, 'Report_assets/image-1.png'), 'utf8'), 'abc');
  assert.equal(readFileSync(path.join(targetDir, 'Report_assets/image-2.jpg'), 'utf8'), 'local');
  const html = await commands.notes_export_note({ ...args, format: 'html' });
  const output = readFileSync(html.files[0], 'utf8');
  assert.match(output, /_assets\/image-2.jpg/);
  assert.doesNotMatch(output, /<script>|<h2>References/);
  const pdf = await commands.notes_export_note({ ...args, format: 'pdf', citationStyle: 'apa7' });
  assert.equal(readFileSync(pdf.files[0], 'utf8'), '%PDF-stub');
  assert.match(printed(), /data:image\/jpeg;base64,/);
  assert.match(printed(), /Research p3/);
  await assert.rejects(commands.notes_export_note({ ...args, targetDir: dir }), /denied/);
});

test('folder export handles descendants, duplicate paths, trash and failed writes', async (t) => {
  const { targetDir, noteStore, commands } = fixture(t);
  const folder = noteStore.createFolder({ name: 'Folder' });
  const child = noteStore.createFolder({ parentId: folder.id, name: 'Child' });
  for (const folderId of [folder.id, folder.id, child.id, null]) {
    noteStore.createNote({ folderId, title: '../Report', content: 'Body' });
  }
  const removed = noteStore.createNote({ folderId: child.id, title: 'Deleted' });
  noteStore.deleteNote({ id: removed.id });
  const args = { targetDir, folderId: folder.id, format: 'markdown' };
  const bad = noteStore.createNote({ title: 'Denied', folderId: child.id,
    contentJson: { type: 'doc', content: [{ type: 'image', attrs: { src: '../outside.png' } }] } });
  await assert.rejects(commands.notes_export_folder(args), /Invalid image/);
  assert.deepEqual(readdirSync(targetDir), []);
  noteStore.deleteNote({ id: bad.id });
  const { files } = await commands.notes_export_folder(args);
  assert.equal(new Set(files).size, 3);
  assert.equal(readdirSync(path.join(targetDir, 'Child')).length, 1);
  const realTargetDir = realpathSync.native ? realpathSync.native(targetDir) : path.resolve(targetDir);
  for (const file of files) {
    const realFile = realpathSync.native ? realpathSync.native(file) : path.resolve(file);
    assert.ok(realFile.toLowerCase().startsWith(`${realTargetDir.toLowerCase()}${path.sep}`));
  }
});

test('wiki titles resolve through text and imported nodes, preserving aliases and headings', (t) => {
  const { noteStore } = fixture(t);
  const target = noteStore.createNote({ title: 'Origin' });
  for (const label of ['Origin|A', 'Origin#H', 'Origin#H|A']) {
    const text = noteStore.createNote({ title: 'Plain', content: `[[${label}]]` });
    assert.deepEqual(text.linkedNoteIds, [target.id]);
    const markdown = `[[${label}]]`;
    const rich = noteStore.createNote({
      title: 'Imported', contentJson: parseMarkdownToTiptap(markdown, { notes: [target] }),
    });
    const index = new Map([[target.id, target]]);
    assert.equal(serializeNoteMarkdown(rich, new Map(), index), markdown);
    index.set(target.id, { ...target, title: 'Renamed' });
    assert.equal(serializeNoteMarkdown(rich, new Map(), index), markdown.replace('Origin', 'Renamed'));
    assert.deepEqual(rich.linkedNoteIds, [target.id]);
    const attrs = rich.contentJson.content[0].content[0].attrs;
    assert.equal(attrs.noteId, target.id);
    assert.equal(attrs.heading, label.includes('#') ? 'H' : undefined);
    assert.equal(attrs.alias, label.includes('|') ? 'A' : undefined);
  }
});

test('mention matching excludes existing edges, code, other words, trash, self and short titles', (t) => {
  const { commands, noteStore } = fixture(t);
  const target = noteStore.createNote({ title: 'Rotor', content: 'Rotor' });
  const chinese = noteStore.createNote({ title: '旋翼' });
  const short = noteStore.createNote({ title: '旋' });
  const source = noteStore.createNote({ title: 'Body', content: 'A rOtOr 与旋翼噪声' });
  noteStore.createNote({ title: 'Other', content: 'rotors, preRotor and `Rotor`' });
  noteStore.createNote({ title: 'Linked', content: 'Rotor [[Rotor|R]]' });
  const removed = noteStore.createNote({ title: 'Deleted', content: 'Rotor' });
  noteStore.deleteNote({ id: removed.id });
  const list = (noteId: string) => commands.notes_list_unlinked_mentions({ noteId });
  assert.deepEqual(list(short.id), []);
  for (const current of [target, chinese]) {
    const hits = list(current.id);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, source.id);
    assert.match(hits[0].snippet, /rOtOr/);
  }
});

test('mounted export and mention controls pass axe, convert one marked occurrence and preserve anchors', async (t) => {
  const { commands, noteStore, targetDir } = fixture(t);
  const target = noteStore.createNote({ title: 'Rotor' });
  const folder = noteStore.createFolder({ name: 'Folder' });
  const source = noteStore.createNote({ title: 'Source', contentJson: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'The ro' },
      { type: 'text', text: 'tor design', marks: [{ type: 'bold' }] }] },
    { type: 'noteAnchorBlock', attrs: { anchorId: 'a', excerpt: 'Original' } },
  ] }, anchors: [{ id: 'a', label: 'P3', excerpt: 'Original', createdAt: 1 }] });
  const dom = new JSDOM('<!doctype html><html lang="en"><head><title>Notes</title></head><body><main></main></body></html>',
    { url: 'http://localhost/', pretendToBeVisual: true });
  for (const key of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'HTMLInputElement', 'HTMLAnchorElement',
    'ShadowRoot', 'MutationObserver', 'DOMParser', 'CustomEvent', 'Event', 'MouseEvent', 'KeyboardEvent',
    'getComputedStyle', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(globalThis, key, { value: Reflect.get(dom.window, key), configurable: true });
  }
  Object.assign(window, { paperquay: { invoke: async (name: string, args: unknown) => {
    if (name === 'select_directory') return targetDir;
    validateIpcArgs(name, args);
    const result = await commands[name](args);
    validateIpcResult(name, result);
    return result;
  } } });
  const React = require('react') as typeof import('react');
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  const axe = require('axe-core') as typeof import('axe-core');
  const bundle = await build({
    stdin: { contents: `export * from './src/features/notes/NoteExportDialog.tsx';
      export * from './src/features/notes/UnlinkedMentionsPanel.tsx';
      export * from './src/features/notes/editor/editorBindings.ts';
      export * from './src/features/notes/extensions/WikiLink.ts';`, resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
    external: ['react', 'react-dom', '@tiptap/*'], define: { 'import.meta.url': JSON.stringify(import.meta.url) },
  });
  type Components = typeof import('../src/features/notes/NoteExportDialog.tsx') &
    typeof import('../src/features/notes/UnlinkedMentionsPanel.tsx') &
    typeof import('../src/features/notes/editor/editorBindings.ts') &
    typeof import('../src/features/notes/extensions/WikiLink.ts');
  const mod = { exports: {} as Components };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const main = document.querySelector('main')!;
  const root = createRoot(main);
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(ready: () => boolean) {
    const deadline = Date.now() + 3000;
    while (!ready() && Date.now() < deadline) await wait(20);
    assert.ok(ready(), String(ready));
  }
  t.after(() => {
    root.unmount();
    dom.window.close();
    stop();
  });
  let opened = '';
  root.render(React.createElement(React.Fragment, null,
    React.createElement(mod.exports.NoteExportDialog, { note: target, folders: [folder], folderId: folder.id, paths: new Map() }),
    React.createElement(mod.exports.UnlinkedMentionsPanel, { note: target, onOpenNote: (id) => { opened = id; } }),
  ));
  await until(() => Boolean(main.querySelector('details button')));
  main.querySelector('summary')!.click();
  assert.match(main.querySelector('summary')!.textContent!, /\(1\)/);
  const audit = async (element: Element) => {
    const report = await axe.run(element, { rules: { 'color-contrast': { enabled: false } } });
    assert.deepEqual(report.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);
  };
  await audit(main);
  const buttons = main.querySelectorAll<HTMLButtonElement>('details button');
  buttons[0].click();
  assert.equal(opened, source.id);
  buttons[1].click();
  await until(() => Boolean(main.querySelector('details [role="status"]')));
  assert.equal(main.querySelector('details button'), null);
  const saved = noteStore.getNote({ id: source.id });
  assert.deepEqual(saved.linkedNoteIds, [target.id]);
  assert.deepEqual(saved.anchors, source.anchors);
  const nodes = saved.contentJson.content[0].content;
  assert.deepEqual(nodes.map((item: { type: string }) => item.type), ['text', 'wikiLink', 'text']);
  assert.equal(nodes[1].attrs.noteId, target.id);
  assert.equal(nodes[2].marks[0].type, 'bold');
  assert.match(main.querySelector('summary')!.textContent!, /\(0\)/);
  main.querySelector('button')!.click();
  await until(() => Boolean(document.querySelector('[role="dialog"]')));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  assert.equal(dialog.querySelectorAll('select').length, 3);
  await audit(dialog);
  dialog.querySelectorAll('button')[dialog.querySelectorAll('button').length - 1].click();
  await until(() => !dialog.isConnected);
  assert.ok(readdirSync(targetDir).includes('Rotor.md'));

  const { Editor } = require('@tiptap/core') as typeof import('@tiptap/core');
  const { StarterKit } = require('@tiptap/starter-kit') as typeof import('@tiptap/starter-kit');
  const clicks: string[] = [];
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    editorProps: { handleScrollToSelection: () => true },
    extensions: [StarterKit, mod.exports.WikiLink.configure({
      items: () => [{ id: target.id, label: 'Rotor' }],
      onClick: (id, _label, heading) => clicks.push(id, heading || ''),
    })],
    content: '<p>[[Rotor#Start|Here]</p>',
  });
  t.after(() => editor.destroy());
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  const view = editor.view;
  const pos = view.state.selection.from;
  view.someProp('handleTextInput', (handler) => handler(view, pos, pos, ']', () => view.state.tr));
  assert.equal(view.dom.querySelector('[data-note-id]')?.textContent, 'Here');
  const token = view.dom.querySelector('[data-note-id]')!;
  token.addEventListener('click', (event) => {
    view.someProp('handleClick', (handler) => handler(view, 1, event as MouseEvent));
  });
  token.dispatchEvent(new MouseEvent('click'));
  assert.deepEqual(clicks, [target.id, 'Start']);
  editor.commands.setContent('<p></p>');
  Object.assign(globalThis, { ClipboardEvent: Event });
  view.pasteText('[[Rotor#H]] and [[Rotor|Alias]]');
  await wait(40);
  assert.deepEqual(Array.from(view.dom.querySelectorAll('[data-note-id]'), (el) => el.textContent), ['Rotor#H', 'Alias']);

  editor.commands.setContent('<h2>Other</h2><h2>Start</h2>');
  let scrolled = false;
  const heading = view.dom.querySelectorAll('h2')[1];
  heading.scrollIntoView = (options) => {
    scrolled = typeof options === 'object' && options.behavior === 'smooth';
  };
  function Jump() {
    mod.exports.useHeadingJump(editor, { requestId: 'click', index: -1, text: clicks[1] });
    return null;
  }
  root.render(React.createElement(Jump));
  await until(() => scrolled);
});
