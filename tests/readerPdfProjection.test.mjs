import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';
import React from 'react';

test.after(stop);
const require = createRequire(import.meta.url);

test('header selection, document information and overview use the same attachment metadata', async t => {
  const bundle = await build({
    stdin: { contents: `
      export { buildAvailablePdfOptions, resolveCurrentPdfVariantLabel } from './src/features/reader/documentReaderPdfOptions';
      export { ReaderWorkspaceHeader } from './src/features/reader/readerWorkspaceHeader';
      export { OverviewFilesCard } from './src/features/reader/overview/OverviewFilesCard';
      export { useReaderAttachment } from './src/features/reader/hooks/useReaderAttachment';
    `, resolveDir: process.cwd() },
    platform: 'node', format: 'cjs', bundle: true, write: false, external: ['react', 'react/*'],
    plugins: [{ name: 'reader-fixtures', setup(builder) {
      builder.onLoad({ filter: /uiLanguage\.tsx?$/ }, () => ({
        contents: 'export const useLocaleText = () => zh => zh;',
      }));
    } }],
  });
  const mod = { exports: {} };
  new Function('module', 'require', bundle.outputFiles[0].text)(mod, require);
  const { ReaderWorkspaceHeader, OverviewFilesCard, useReaderAttachment, buildAvailablePdfOptions, resolveCurrentPdfVariantLabel } = mod.exports;
  const dom = new JSDOM('<div id="root"></div>');
  const revealed = [];
  Object.defineProperty(dom.window, 'paperquay', { value: { async invoke(command, args) {
    if (command === 'paths_exist') return args.paths.map(() => true);
    assert.equal(command, 'reveal_path');
    revealed.push(args.path);
    return { ok: true };
  } } });
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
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

  const path = 'C:/library/shared.pdf';
  const first = { attachmentId: 'one', path, name: 'first.pdf', role: 'Translated', language: ' und ', variant: 'standard' };
  const second = { ...first, attachmentId: 'two', name: 'Sample_und.pdf', variant: 'sbs' };
  function View({ language }) {
    const item = { workspaceId: 'p', itemKey: 'p', source: 'native-library', activeAttachmentId: 'one',
      localPdfPath: path, primaryAttachmentId: null, pdfVariants: [first, { ...second, language }] };
    const { view, selectPath } = useReaderAttachment(item);
    const fields = { originalPdfPath: '', currentLocalPdfPath: path, projectPdfFiles: view.pdfVariants, localize: zh => zh };
    const currentPdfVariantLabel = resolveCurrentPdfVariantLabel({ ...fields, activeAttachmentId: view.activeAttachmentId, pdfSource: null });
    return React.createElement(React.Fragment, null,
      React.createElement(ReaderWorkspaceHeader, { workspaceStage: 'reading', readingViewMode: 'pdf-only',
        currentPdfPath: path, currentPdfVariantLabel, activeAttachmentId: view.activeAttachmentId,
        availablePdfOptions: buildAvailablePdfOptions({ ...fields, currentPdfVariantLabel }), onCurrentPdfPathChange: selectPath }),
      React.createElement(OverviewFilesCard, { document: view, originalPdfPath: '', currentPdfName: 'sample.pdf',
        mineruCacheDir: '', mineruPath: '', blockCount: 0 }));
  }
  const render = language => React.act(async () => root.render(React.createElement(View, { language })));
  await render('unknown');
  const selector = /** @type {HTMLSelectElement} */ (document.querySelector('header select'));
  assert.ok(selector instanceof dom.window.HTMLSelectElement);
  await React.act(async () => {
    selector.value = 'attachment:two';
    selector.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  for (const [language, label] of [['zh-CN', 'zh-CN'], ['pt-BR', 'pt-BR'], [null, '语言待确认']]) {
    await render(language);
    const expected = `译版 · ${label} · 双栏对照`;
    assert.equal(selector.value, 'attachment:two');
    assert.equal(selector.selectedOptions[0].textContent, `${expected} · Sample_und.pdf`);
    assert.ok(document.querySelector('[aria-label="文档信息"]').getAttribute('title').includes(`PDF 版本: ${expected}`));
    const overview = [...document.querySelectorAll('aside dt')].find(el => el.textContent === expected);
    assert.equal(overview?.nextElementSibling.getAttribute('title'), 'Sample_und.pdf');
  }

  // Older reader history can contain just a translated path, without a variant row.
  const legacy = { workspaceId: 'legacy', itemKey: 'legacy', source: 'native-library', translatedPdfPath: path };
  await React.act(async () => root.render(React.createElement(OverviewFilesCard, { document: legacy, originalPdfPath: '',
    currentPdfName: '', mineruCacheDir: '', mineruPath: '', blockCount: 0 })));
  const legacyRow = [...document.querySelectorAll('aside dt')].find(el => el.textContent.startsWith('译版'));
  assert.equal(legacyRow?.textContent, '译版 · 语言待确认');
  assert.equal(legacyRow?.nextElementSibling.getAttribute('title'), 'shared.pdf');

  const variants = ['de', 'en', 'fr', 'pt-BR'].map(language => ({
    attachmentId: language, path: 'C:/library/' + language + '.pdf', name: language + '.pdf',
    role: 'Translated', language, variant: 'standard',
  }));
  await React.act(async () => root.render(React.createElement(OverviewFilesCard, {
    document: { ...legacy, translatedPdfPath: '', pdfVariants: variants }, originalPdfPath: '',
    currentPdfName: '', mineruCacheDir: '', mineruPath: '', blockCount: 0,
  })));
  const files = document.querySelector('aside[aria-label="文件"]');
  assert.ok(files);
  for (const variant of variants) {
    const reveal = [...files.querySelectorAll('button')].find(button => button.getAttribute('aria-label')?.includes(variant.name));
    assert.ok(reveal && !reveal.disabled, 'Can reveal ' + variant.name);
    reveal.click();
  }
  assert.deepEqual(revealed, variants.map(variant => variant.path));
});
