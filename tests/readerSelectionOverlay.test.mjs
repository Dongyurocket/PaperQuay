import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { build, stop } from 'esbuild';

const require = createRequire(import.meta.url);
test.after(stop);

test('a PDF selection keeps highlights, sticky notes and excerpt actions in one dismissible panel', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  Object.assign(globalThis, {
    window, document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement,
    ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
  });

  const bundle = await build({
    stdin: { contents: `
      export { SelectionQuickActions } from './src/features/reader/readerSelectionQuickActions';
      export { PdfSelectionActions } from './src/features/pdf/PdfAnnotationLayer';
      export { AppLocaleProvider } from './src/i18n/uiLanguage';
    `, resolveDir: process.cwd() },
    platform: 'node', format: 'cjs', bundle: true, write: false, jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'pdf-lib', 'pdfjs-dist'],
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'selection-fixture',
      setup(builder) {
        builder.onLoad({ filter: /assistantSidebarPrimitives\.tsx$/ }, () => ({
          contents: 'export const MarkdownPreview = ({ content }) => content;',
        }));
      },
    }],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const { SelectionQuickActions, PdfSelectionActions, AppLocaleProvider } = mod.exports;
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const el = React.createElement;
  const root = createRoot(document.querySelector('#root'));
  const selection = { source: 'pdf', text: 'Selected text', createdAt: Date.now(), placement: 'top',
    anchorClientX: 120, anchorClientY: 120, pdfLocation: { pageNumber: 1, bbox: [1, 1, 20, 20] } };
  const noop = () => {};

  function Harness() {
    const [excerpt, setExcerpt] = React.useState(selection);
    const [host, setHost] = React.useState(null);
    const highlightRef = React.useRef(null);
    const container = React.useRef(null);
    const dismiss = () => setExcerpt(null);
    return el(AppLocaleProvider, { value: 'en-US' },
      el(SelectionQuickActions, {
        selectedExcerpt: excerpt, selectedExcerptTranslation: '', selectedExcerptError: '',
        aiConfigured: true, annotationHostRef: setHost, onClearSelectedExcerpt: dismiss,
        onTranslateSelectedExcerpt: noop, onAppendSelectedExcerptToQa: noop,
        onAddSelectionToNote: noop, onDistillSelectionToNote: noop,
      }),
      excerpt && host && el(PdfSelectionActions, {
        paperId: 'test-paper', selection, name: 'fixture.pdf', container, host, highlightRef, dismiss,
      }),
    );
  }

  const escape = target => target.dispatchEvent(new window.KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true,
  }));
  try {
    await React.act(() => root.render(el(Harness)));
    const panel = document.querySelector('[data-reader-selection]');
    const annotation = document.querySelector('[data-annotation-popover]');
    assert.ok(panel && annotation && panel.contains(annotation));
    assert.equal(document.querySelectorAll('[data-annotation-popover]').length, 1);
    assert.equal(annotation.querySelectorAll('button[aria-label^="Highlight"]').length, 6);
    const note = [...annotation.querySelectorAll('button')].find(button => button.textContent === 'Sticky note');
    await React.act(() => note.click());
    const input = panel.querySelector('input[aria-label="Note text"]');
    assert.equal(document.activeElement, input);
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 0);
    await React.act(() => { escape(input); });
    assert.equal(document.activeElement, note);
    assert.ok(panel.isConnected);
    await React.act(() => { escape(document); });
    assert.equal(document.querySelector('[data-reader-selection]'), null);
    assert.equal(document.querySelector('[data-annotation-popover]'), null);
  } finally {
    await React.act(() => root.unmount());
    dom.window.close();
  }
});
