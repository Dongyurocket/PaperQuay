import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React from 'react';

// Keep the tab, attachment selection and edit guard mounted. Substitute the
// heavyweight viewer and unrelated session services at their component boundary.
const stubs = {
  ReaderWorkspace: `import React from 'react';
    export default function Viewer({ currentDocument, onCurrentPdfPathChange, onOpenOriginalPdf }) {
      return React.createElement('div', { className: 'reader-left-pane' },
        React.createElement('div', { className: 'annotationLayer' }, React.createElement('input')),
        React.createElement('button', { id: 'choose', onClick: () => onCurrentPdfPathChange('a.pdf', 'b') }, 'Choose'),
        React.createElement('button', { id: 'original', onClick: onOpenOriginalPdf }, 'Original'),
        React.createElement('output', { 'data-active': currentDocument.activeAttachmentId, 'data-translated': currentDocument.translatedAttachmentId },
          JSON.stringify(currentDocument.pdfVariants)));
    }`,
  readerTabContext: `export const useReaderTabState = props => ({
    ...props, currentDocument: props.document, flatBlocks: [], l: text => text,
    lRef: {}, localeRef: {}, pdfScrollPositionsRef: {}
  });`,
  useReaderDocument: 'export const useReaderDocument = () => ({ availablePdfOptions: [], originalPdfPath: "a.pdf" });',
  uiLanguage: 'export const useLocaleText = () => text => text;',
  confirmHost: 'export const confirmAction = () => window.confirm();',
  button: "export const Button = 'button';",
  appSettingsCache: 'export const savePdfReadingAppearancePreference = () => {};',
  readerRag: 'export const buildReaderRagDocumentKey = () => "";',
};
for (const hook of ['useReaderSummary', 'useReaderNotes', 'useReaderAnnotations', 'useReaderQa']) {
  stubs[hook] = `export const ${hook} = () => ({});`;
}
for (const panel of ['NoteDistillPreviewPanel', 'RagChunkContextPreview']) {
  stubs[panel] = `export const ${panel} = () => null;`;
}

test('editing an original form allows translated metadata to refresh in the same tab', async t => {
  const bundle = await build({
    entryPoints: ['src/features/reader/DocumentReaderTab.tsx'],
    platform: 'node', format: 'cjs', bundle: true, write: false, external: ['react', 'react/*'],
    plugins: [{ name: 'viewer-fixture', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        const name = args.path.split('/').at(-1);
        if (Object.hasOwn(stubs, name)) return { path: name, namespace: 'fixture' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] }));
    } }],
  });
  const api = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('module', 'require', bundle.outputFiles[0].text)(api, require);
  const dom = new JSDOM('<div id="root"></div>');
  const globals = { window: dom.window, document: dom.window.document,
    Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root = require('react-dom/client').createRoot(document.querySelector('#root'));
  t.after(() => {
    React.act(() => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const original = { attachmentId: 'a', path: 'a.pdf', name: 'a.pdf', role: 'Original', contentHash: 'hash-a' };
  const translated = { attachmentId: 'b', path: 'a.pdf', name: 'b.pdf', role: 'Translated · und', language: 'und' };
  const initial = { workspaceId: 'paper', source: 'native-library', sourceRevision: 0,
    primaryAttachmentId: 'a', activeAttachmentId: 'a', localPdfPath: original.path,
    pdfVariants: [original, translated] };
  function Tab({ item, removed }) {
    const [pin, setPin] = React.useState();
    const onPinEditor = React.useCallback((_tabId, view) => setPin(view), []);
    return React.createElement(api.exports.default, {
      tabId: 'tab', document: item, isActive: true, removed, pinnedEditor: pin, onPinEditor, settings: {},
    });
  }
  const render = (item, removed = false) => React.act(() => root.render(React.createElement(Tab, { item, removed })));
  render(initial);
  const input = document.querySelector('input');
  input.value = 'draft';
  input.setSelectionRange(1, 4);
  React.act(() => input.dispatchEvent(new dom.window.Event('input', { bubbles: true })));
  const updated = { ...translated, role: 'Translated · zh-CN', language: 'zh-CN', variant: 'sbs' };
  const latest = { ...initial, translatedAttachmentId: 'b', pdfVariants: [updated, original] };
  render(latest);
  const variants = JSON.parse(document.querySelector('output').textContent);
  assert.deepEqual(variants.find(v => v.attachmentId === 'b'), updated);
  assert.equal(document.querySelector('output').dataset.translated, 'b');
  assert.equal(document.querySelector('[role="status"]'), null);
  const clickButton = async id => {
    const button = document.getElementById(id);
    assert.ok(button instanceof dom.window.HTMLButtonElement);
    await React.act(async () => button.click());
  };
  let prompts = 0;
  dom.window.confirm = () => { prompts++; return false; };
  await clickButton('choose');
  assert.equal(prompts, 1);
  for (const { item, removed } of [
    { item: { ...initial, sourceRevision: 1 }, removed: false },
    { item: { ...initial, pdfVariants: [translated] }, removed: false },
    { item: { ...initial, pdfVariants: [{ ...original, contentHash: 'replacement' }, translated] }, removed: false },
    { item: initial, removed: true },
  ]) {
    render(item, removed);
    assert.ok(document.querySelector('[role="status"]'));
    assert.equal(document.querySelector('input'), input);
    assert.equal(input.value, 'draft');
    assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 4]);
  }
  render(latest);
  dom.window.confirm = () => true;
  await clickButton('choose');
  assert.equal(document.querySelector('output').dataset.active, 'b');
  assert.notEqual(document.querySelector('input'), input);
  await clickButton('original');
  assert.equal(document.querySelector('output').dataset.active, 'a');

  const editing = document.querySelector('input');
  editing.value = 'second draft';
  React.act(() => editing.dispatchEvent(new dom.window.Event('input', { bubbles: true })));
  const replacement = { ...original, contentHash: 'replacement' };
  render({ ...latest, pdfVariants: [replacement, updated] });
  const proceed = document.querySelector('[role="status"]')?.querySelector('button');
  assert.ok(proceed instanceof dom.window.HTMLButtonElement);
  dom.window.confirm = () => { prompts++; return false; };
  await React.act(async () => proceed.click());
  assert.equal(prompts, 2);
  assert.equal(document.querySelector('input'), editing);
  assert.equal(editing.value, 'second draft');
  dom.window.confirm = () => { prompts++; return true; };
  await React.act(async () => proceed.click());
  assert.equal(prompts, 3);
  assert.equal(document.querySelector('[role="status"]'), null);
  assert.notEqual(document.querySelector('input'), editing);
  assert.equal(JSON.parse(document.querySelector('output').textContent).find(v => v.attachmentId === 'a').contentHash, 'replacement');
});
