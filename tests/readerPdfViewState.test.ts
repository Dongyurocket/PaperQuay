import test from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { attachmentZoomKey, restoreZoom, isAnnotationEdit, canLeavePdf } from '../src/features/reader/readerPdfViewState.ts';

test('zoom follows individual attachments across role and path changes', () => {
  assert.notEqual(attachmentZoomKey('p', 'a'), attachmentZoomKey('p', 'b'));
  assert.notEqual(attachmentZoomKey('p', 'a'), attachmentZoomKey('q', 'a'));
  assert.equal(attachmentZoomKey('p', undefined), null);
  let scale = 1;
  let preset = '';
  const viewer = {
    setZoomPreset(value: string) { preset = value; scale = 1; },
    zoomIn() { scale = Math.min(10, Math.ceil(Number((scale * 1.1).toFixed(2)) * 10) / 10); },
    zoomOut() { scale = Math.floor(Number((scale / 1.1).toFixed(2)) * 10) / 10; },
  };
  for (const percent of [10, 70, 100, 110, 120, 150, 200, 340, 1000]) {
    // The initial page-width scale depends on the viewport and the PDF.
    const fitted = [120, 200, 340].includes(percent) ? Math.floor(percent / 1.1) : 100;
    scale = fitted / 100;
    restoreZoom(viewer, percent + '%', fitted);
    assert.equal(Math.round(scale * 100), percent);
  }
  restoreZoom(viewer, 'page-fit');
  assert.equal(preset, 'page-fit');
  restoreZoom(viewer, 'invalid');
  assert.equal(preset, 'page-fit');
});

test('text, ink, move and delete edits block a switch until the user confirms saving', async () => {
  assert.equal(isAnnotationEdit('input', true, false, ''), true);
  assert.equal(isAnnotationEdit('pointerdown', false, true, ''), true);
  assert.equal(isAnnotationEdit('pointermove', true, true, ''), true);
  assert.equal(isAnnotationEdit('keydown', true, false, 'Delete'), true);
  assert.equal(isAnnotationEdit('pointerdown', false, false, ''), false);
  assert.equal(isAnnotationEdit('keydown', false, false, 'ArrowDown'), false);
  let changes = 1;
  assert.equal(await canLeavePdf(() => changes, async () => false), false);
  assert.equal(await canLeavePdf(() => changes, async () => { changes++; return true; }), false);
  assert.equal(await canLeavePdf(() => changes, async () => true), true);
  changes = 0;
  assert.equal(await canLeavePdf(() => changes, async () => false), true);
});

test('reader pins a dirty PDF on real editing events and restores each pane independently', async t => {
  const require = createRequire(import.meta.url);
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://reader.invalid/' });
  const globals = { window: dom.window, document: dom.window.document,
    Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.assign(globalThis, globals);
  t.after(() => {
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { useAttachmentZoom } from './src/features/reader/hooks/useAttachmentZoom';
      export { useReaderAnnotationGuard } from './src/features/reader/hooks/useReaderAnnotationGuard';
    ` },
    platform: 'node', format: 'cjs', bundle: true, write: false, external: ['react'],
    plugins: [{ name: 'dialog', setup(builder) {
      builder.onResolve({ filter: /\/(confirmHost|uiLanguage)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: 'export const useLocaleText = () => zh => zh; export const confirmAction = () => window.confirm();',
      }));
    } }],
  });
  const api = { exports: {} as {
    useReaderAnnotationGuard: (tab: string, view: { activeAttachmentId: string },
      pin: (tab: string, view?: { activeAttachmentId: string }) => void) => { root: object; release: () => Promise<boolean> };
    useAttachmentZoom: (workspaceId: string, id: string) => {
      controller: { current: { zoomIn(): void; zoomOut(): void; setZoomPreset(value: string): void } };
      onZoomLabelChange(label: string): void;
    };
  } };
  new Function('module', 'require', bundle.outputFiles[0].text)(api, require);
  const React = require('react');
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  const pins: string[] = [];
  const zooms: string[] = [];
  let leave: () => Promise<boolean>;
  let label: (value: string) => void;
  function Pane({ id }: { id: string }) {
    const { root: ref, release } = api.exports.useReaderAnnotationGuard('tab', { activeAttachmentId: id },
      (_tab: string, view?: { activeAttachmentId: string }) => pins.push(view?.activeAttachmentId ?? 'released'));
    const zoom = api.exports.useAttachmentZoom('p', id);
    zoom.controller.current = { zoomIn: () => zooms.push('+'), zoomOut: () => zooms.push('-'),
      setZoomPreset: (value: string) => zooms.push(value) };
    leave = release;
    label = zoom.onZoomLabelChange;
    return React.createElement('div', { ref }, React.createElement('div', { className: 'reader-left-pane' },
      React.createElement('div', { className: 'freeTextEditor' })));
  }
  const mount = (id: string) => React.act(() => root.render(React.createElement(Pane, { key: id, id })));
  try {
    mount('a');
    label('100%');
    label('Fit width');
    label('110%');
    document.querySelector('.freeTextEditor')!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    dom.window.confirm = () => false;
    assert.equal(await leave(), false);
    assert.deepEqual(pins, ['a']);
    dom.window.confirm = () => true;
    assert.equal(await leave(), true);
    assert.deepEqual(pins, ['a', 'released']);
    mount('b');
    label('Fit width');
    label('Fit page');
    mount('a');
    label('100%');
    label('适合宽度');
    assert.deepEqual(zooms, ['100%', '+']);
    mount('b');
    label('适合宽度');
    assert.equal(zooms.at(-1), 'page-fit');
  } finally {
    React.act(() => root.unmount());
  }
});
