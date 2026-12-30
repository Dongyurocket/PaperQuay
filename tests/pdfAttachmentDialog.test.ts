import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);

test('dialog invalidates reviewed options, blocks conflicts and submits the same IPC payload on retry', async t => {
  const dom = new JSDOM('<html><body><main></main></body></html>', {
    url: 'http://localhost/', pretendToBeVisual: true,
  });
  for (const name of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'CustomEvent', 'requestAnimationFrame', 'localStorage']) {
    Object.defineProperty(globalThis, name, { configurable: true, value: Reflect.get(dom.window, name) });
  }
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const { createRoot } = require('react-dom/client');
  const { act, createElement } = require('react');
  const root = createRoot(document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    stop();
  });
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { default } from './src/features/literature/components/AttachmentChangeDialog';
        export { PdfBatchQualityDialog } from './src/features/literature/components/PdfQualityPanel';
        export { default as LanguageBatch } from './src/features/literature/components/TranslatedPdfLanguageBatchDialog';
        export { default as PaperAttachments } from './src/features/literature/components/PaperAttachments';
      `,
    },
    bundle: true, format: 'cjs', write: false, platform: 'node', packages: 'external', jsx: 'automatic',
    plugins: [{
      name: 'isolated-pdf',
      setup(builder) {
        builder.onResolve({ filter: /\/ui\/(toast|menu)$/ }, args => ({ path: args.path, namespace: 'controls' }));
        builder.onLoad({ filter: /.*/, namespace: 'controls' }, () => ({
          resolveDir: process.cwd(),
          contents: `
            import React from 'react';
            export const toast = {
              error: message => globalThis.attachmentToasts.push(message),
              success: () => globalThis.attachmentToasts.push('success'),
            };
            export const Menu = ({entries, onClose}) => entries.map(entry =>
              React.createElement('button', {
                key: entry.id, disabled: entry.disabled, onClick: () => { onClose(); return entry.onSelect(); },
              }, entry.label));
          `,
        }));
        builder.onResolve({ filter: /\/(AttachmentPreview|appSettingsCache)$/ }, args => ({
          path: args.path, namespace: 'fake',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({
          contents: 'export default () => null; export const getAppSettingsSnapshot = () => null;',
        }));
      },
    }],
  });
  const mod = { exports: { default: undefined, LanguageBatch: undefined, PaperAttachments: undefined, PdfBatchQualityDialog: undefined } };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
  const calls: Array<{ command: string; request: Record<string, unknown> }> = [];
  let saved = 0;
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: { request: Record<string, unknown> }) {
      assert.deepEqual(Object.keys(args), ['request']);
      calls.push({ command, request: args.request });
      if (command === 'library_preview_attachment_change') {
        return {
          paperId: 'p', action: 'replace', previewVersion: 'token' + calls.length, expectedUpdatedAt: 8,
          blockedReasons: calls.length === 1 ? ['TRANSLATION_CONFLICT'] : [],
          affectedFiles: [], affectedJobs: [], affectedLocators: [], warnings: [], before: {}, after: {},
        };
      }
      if (calls.filter(call => call.command === 'library_commit_attachment_change').length === 1) throw Error('offline');
      return { paperId: 'p' };
    },
  });
  await act(async () => root.render(createElement(mod.exports.default, {
    paper: { id: 'p', title: 'PDF', updatedAt: 8, attachments: [{ id: 'a', fileName: 'old.pdf', kind: 'pdf' }] },
    initial: { paperId: 'p', action: 'replace', attachmentId: 'a', sourcePath: 'new.pdf', importMode: 'copy', oldDisposition: 'detach' },
    title: '更换', canRebuild: true, onClose() {}, onSaved() { saved++; },
  })));
  const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
  const click = async (label: string) => {
    const target = button(label);
    assert.ok(target, label);
    await act(async () => target.click());
  };
  const rebuild = document.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  assert.equal(rebuild.checked, false);
  await click('预览影响');
  assert.equal(button('确认更改'), undefined);
  assert.equal(calls[0].request.rebuild, undefined);
  await click('重新预览');
  assert.ok(button('确认更改'));
  await act(async () => rebuild.click());
  assert.equal(button('确认更改'), undefined);
  await click('预览影响');
  const confirm = button('确认更改')!;
  await act(async () => { confirm.click(); confirm.click(); });
  assert.equal(saved, 0);
  assert.equal(calls.length, 4);
  await click('确认更改');
  assert.equal(saved, 1);
  assert.equal(calls[3].command, 'library_commit_attachment_change');
  assert.equal(calls[3].request.rebuild, true);
  assert.ok(calls[3].request.requestId);
  assert.deepEqual(calls[3].request, { ...calls[2].request, expectedUpdatedAt: 8, previewVersion: 'token3', requestId: calls[3].request.requestId });
  assert.deepEqual(calls[4], calls[3]);

  const exported: unknown[] = [];
  const messages: string[] = [];
  const destinations = [null, '/existing.pdf', '/failed.pdf', '/copy.pdf'];
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: unknown) {
      if (command === 'library_attachment_tool_summary') return { detachedCount: 0, pendingReviewCount: 0 };
      if (command === 'select_save_pdf_path') return destinations.shift();
      exported.push({ command, args });
      if (exported.length === 1) throw new Error('EEXIST');
      return exported.length === 3;
    },
  });
  Reflect.set(globalThis, 'attachmentToasts', messages);
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    paper: { id: 'p', attachments: [{
      id: 'large', paperId: 'p', kind: 'pdf', fileName: 'large.pdf',
      storedPath: '/large.pdf', fileSize: 80 * 1024 * 1024,
    }] },
    disabled: false, rebuild: { states: {} },
  })));
  const exportCopy = async () => {
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label^="更多操作"]')!.click());
    await click('导出副本');
  };
  await exportCopy();
  assert.deepEqual(exported, []);
  await exportCopy();
  assert.match(messages[0], /目标已存在/);
  await exportCopy();
  assert.match(messages[1], /导出失败/);
  await exportCopy();
  assert.equal(messages[2], 'success');
  assert.deepEqual(exported, ['/existing.pdf', '/failed.pdf', '/copy.pdf'].map(destination => ({
    command: 'library_export_pdf_copy', args: { request: { paperId: 'p', attachmentId: 'large', destination } },
  })));
  Reflect.deleteProperty(globalThis, 'attachmentToasts');

  // B7: preset version tag selector + replace-demote metadata editing when oldDisposition === 'version'
  const demoteCalls: Array<{ command: string; request: Record<string, unknown> }> = [];
  let demoteSaved = 0;
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: { request: Record<string, unknown> }) {
      demoteCalls.push({ command, request: args.request });
      if (command === 'library_preview_attachment_change') {
        return {
          paperId: 'p', action: 'replace', previewVersion: 'ver-tok', expectedUpdatedAt: 10,
          blockedReasons: [], affectedFiles: [], affectedJobs: [], affectedLocators: [], warnings: [], before: {}, after: {},
        };
      }
      return { paperId: 'p', operationId: 'op-ver', updatedAt: 11, primaryAttachmentId: 'new', sourceRevision: 2, attachments: [], deletedFile: false, warnings: [], indexStatus: 'paused', reviewCount: 0 };
    },
  });
  await act(async () => root.render(createElement(mod.exports.default, {
    key: 'replace-demote-version',
    paper: { id: 'p', title: 'PDF', updatedAt: 10, attachments: [{ id: 'a', fileName: 'old.pdf', kind: 'pdf' }] },
    initial: { paperId: 'p', action: 'replace', attachmentId: 'a', sourcePath: 'new.pdf', importMode: 'copy', oldDisposition: 'detach' },
    title: '更换', canRebuild: true, onRefresh: async () => {}, onClose() {}, onSaved() { demoteSaved++; },
  })));
  const setSelectValue = async (select: HTMLSelectElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, value);
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };
  const setInputValue = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };
  const dispositionSelect = [...document.querySelectorAll('select')].find(s =>
    [...s.options].some(o => o.value === 'version'),
  )!;
  assert.ok(dispositionSelect);
  await setSelectValue(dispositionSelect, 'version');
  const presetSelect = document.querySelector<HTMLSelectElement>('select[aria-label="版本预置标签"]')!;
  assert.ok(presetSelect, 'version preset selector must appear when replace oldDisposition === version');
  assert.deepEqual([...presetSelect.options].map(o => o.value), ['', 'preprint', 'accepted', 'published', 'revised', 'unknown']);
  await setSelectValue(presetSelect, 'preprint');
  const dateInput = document.querySelector<HTMLInputElement>('input[type="date"]')!;
  await setInputValue(dateInput, '2026-01-15');
  await click('预览影响');
  await click('确认更改');
  assert.equal(demoteSaved, 1);
  assert.equal(demoteCalls[0].request.oldDisposition, 'version');
  assert.equal(demoteCalls[0].request.label, 'preprint');
  assert.equal(demoteCalls[0].request.versionDate, '2026-01-15');
  assert.equal(demoteCalls[1].request.label, 'preprint');

  // B7: inline promote replacement version on removing primary PDF + Cancel default focus
  const removeCalls: Array<{ command: string; request: Record<string, unknown> }> = [];
  let previewFails = true;
  let commitFails = true;
  let refreshes = 0;
  const removals: string[] = [];
  let promotedResult: Record<string, unknown> | null = null;
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: { request: Record<string, unknown> }) {
      removeCalls.push({ command, request: args.request });
      if (command === 'library_preview_attachment_change') {
        const isPromote = args.request.action === 'set-primary';
        if (isPromote && previewFails) { previewFails = false; throw Error('unavailable'); }
        return {
          paperId: 'p', action: args.request.action, previewVersion: isPromote ? 'tok-promote' : 'tok-remove',
          expectedUpdatedAt: isPromote ? 21 : 20,
          blockedReasons: [], affectedFiles: [], affectedJobs: [], affectedLocators: [], warnings: [], before: {}, after: {},
        };
      }
      if (args.request.action === 'remove') {
        return {
          paperId: 'p', operationId: 'op-rem', updatedAt: 21, primaryAttachmentId: null, sourceRevision: 1,
          attachments: [{ id: 'v2', paperId: 'p', kind: 'version-pdf', fileName: 'v2.pdf', storedPath: '/v2.pdf' }],
          deletedFile: false, warnings: [], indexStatus: 'waiting-attachment', reviewCount: 0,
        };
      }
      if (commitFails) { commitFails = false; throw Error('response lost'); }
      return {
        paperId: 'p', operationId: 'op-prom', updatedAt: 22, primaryAttachmentId: 'v2', sourceRevision: 2,
        attachments: [{ id: 'v2', paperId: 'p', kind: 'pdf', fileName: 'v2.pdf', storedPath: '/v2.pdf' }],
        deletedFile: false, warnings: [], indexStatus: 'paused', reviewCount: 0,
      };
    },
  });
  await act(async () => root.render(createElement(mod.exports.default, {
    key: 'remove-primary-promote',
    paper: {
      id: 'p', title: 'Primary Remove', updatedAt: 20, primaryAttachmentId: 'o1',
      attachments: [
        { id: 'o1', paperId: 'p', kind: 'pdf', fileName: 'o1.pdf', storedPath: '/o1.pdf', ownership: 'managed' },
        { id: 'v2', paperId: 'p', kind: 'version-pdf', label: 'published', fileName: 'v2.pdf', storedPath: '/v2.pdf' },
      ],
    },
    initial: { paperId: 'p', action: 'remove', attachmentId: 'o1', deleteFile: false },
    title: '移除附件', canRebuild: true, onRefresh: async () => { refreshes++; }, onClose() {},
    onRemovalSaved(res: { operationId: string }) { removals.push(res.operationId); },
    onSaved(res: Record<string, unknown>) { promotedResult = res; },
  })));
  const promoteSelect = document.querySelector<HTMLSelectElement>('select[aria-label="移除后主原文安排"]')!;
  assert.ok(promoteSelect, 'inline promote-or-leave-empty selector must appear when removing primary PDF');
  assert.equal(promoteSelect.value, '');
  await setSelectValue(promoteSelect, 'v2');
  await click('预览影响');
  await click('移除并提升所选版本');
  assert.match(document.body.textContent ?? '', /已移除，提升所选版本失败/);
  assert.equal(button('移除并提升所选版本'), undefined);
  assert.deepEqual(removals, ['op-rem']);
  assert.equal(refreshes, 1);
  await click('仅重试提升');
  await click('仅重试提升');
  assert.equal(removeCalls.filter(call => call.request.action === 'remove').length, 2);
  assert.equal(removeCalls.length, 6);
  assert.deepEqual(removeCalls[4], removeCalls[5]);
  assert.equal(removeCalls[0].request.action, 'remove');
  assert.equal(removeCalls[1].request.action, 'remove');
  assert.equal(removeCalls[2].request.action, 'set-primary');
  assert.equal(removeCalls[2].request.attachmentId, 'v2');
  assert.equal(removeCalls[2].request.originalAttachmentId, null);
  assert.equal(removeCalls[3].request.action, 'set-primary');
  assert.equal(promotedResult?.primaryAttachmentId, 'v2');

  // B7: PaperAttachments empty state, long Chinese path truncation + copy, detached history UI, and Contract 5 rebuild status
  const reopenedEvents: Array<Record<string, unknown>> = [];
  const onOpen = (event: Event) => reopenedEvents.push((event as CustomEvent).detail);
  window.addEventListener('paperquay:open-library-paper', onOpen);
  const historyCalls: Array<{ command: string; args: unknown }> = [];
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: unknown) {
      if (command === 'library_attachment_tool_summary') return { detachedCount: 2, pendingReviewCount: 2 };
      historyCalls.push({ command, args });
      if (command === 'library_list_attachment_history') {
        return [
          {
            paperId: 'p-hist', attachmentId: 'hist-ok', operationId: 'op-1', sourceRevision: 0,
            kind: 'pdf', fileName: 'adkins-old.pdf', pageCount: 29, contentHash: 'a'.repeat(64),
            assetId: 'pdf_asset_hist_ok', createdAt: 100, detached: true, status: 'available',
            reason: null, storedPath: '/lib/adkins-old.pdf', ownership: 'managed',
            pendingReviewCount: 0, excerpts: [],
          },
          {
            paperId: 'p-hist', attachmentId: 'hist-gone', operationId: 'op-2', sourceRevision: 1,
            kind: 'pdf', fileName: 'missing-old.pdf', pageCount: 7, contentHash: 'b'.repeat(64),
            assetId: 'pdf_asset_hist_gone', createdAt: 200, detached: true, status: 'unlocatable',
            reason: 'FILE_NOT_FOUND', storedPath: null, ownership: null,
            pendingReviewCount: 2, excerpts: ['Optimum propeller circulation excerpt'],
          },
        ];
      }
      if (command === 'library_reopen_historical_attachment') {
        return {
          status: 'available', reason: null, paperId: 'p-hist', attachmentId: 'hist-ok',
          operationId: 'op-1', fileName: 'adkins-old.pdf', pageCount: 29, contentHash: 'a'.repeat(64),
          actualHash: 'a'.repeat(64), assetId: 'pdf_asset_hist_ok', storedPath: '/lib/adkins-old.pdf',
          ownership: 'managed', detached: true, pendingReviewCount: 0, excerpts: [], suggestedActions: [],
        };
      }
      return null;
    },
  });
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    paper: { id: 'p-empty', title: 'Empty', updatedAt: 1, attachments: [] },
    disabled: false, canRebuild: true, rebuild: { states: {}, run() {}, retry() {} },
    onHandled() {}, onRefresh: async () => {},
  })));
  assert.match(document.body.textContent ?? '', /未附加全文/);

  const longChinesePath = 'C:\\文献资料库\\空气动力学与螺旋桨优化设计研究\\1994年经典论文合集\\最佳螺旋桨设计方法原刊.pdf';
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    paper: {
      id: 'p-hist', title: 'Adkins 1994', updatedAt: 3, primaryAttachmentId: 'cur',
      attachments: [{
        id: 'cur', paperId: 'p-hist', kind: 'pdf', fileName: '最佳螺旋桨设计方法原刊.pdf',
        storedPath: longChinesePath, fileSize: 1024, pageCount: 7,
      }],
    },
    disabled: false, canRebuild: true, rebuild: { states: {}, run() {}, retry() {} },
    onHandled() {}, onRefresh: async () => {},
  })));
  const fileButton = document.querySelector<HTMLButtonElement>('button[title]');
  assert.equal(fileButton?.title, longChinesePath);
  assert.equal(document.body.textContent?.includes(longChinesePath), false);
  assert.equal(document.body.textContent?.includes('? 页'), false);
  assert.equal(document.querySelector('button[aria-label^="复制完整路径"]'), null);
  await act(async () => fileButton!.click());
  assert.equal(reopenedEvents.pop()?.attachmentId, 'cur');
  assert.match(document.body.textContent ?? '', /有 2 处摘录待复核/);
  assert.equal(button('复核摘录定位'), undefined);
  await click('工具');
  await click('检查与补齐 PDF…');
  assert.ok(button('检查 PDF 与题录'));
  assert.equal(button('选择多篇'), undefined);
  await click('关闭');
  await click('工具');
  await click('复核摘录定位');
  assert.ok(button('预览匹配'));
  await click('关闭');
  await click('工具');
  await click('解绑历史 (2)');
  assert.equal(historyCalls[0].command, 'library_list_attachment_history');
  assert.match(document.body.textContent ?? '', /adkins-old\.pdf/);
  assert.match(document.body.textContent ?? '', /Optimum propeller circulation excerpt/);
  assert.match(document.body.textContent ?? '', /待复核定位 2/);
  assert.ok(button('重新定位'));
  assert.ok(button('重新附加'));
  await click('打开历史文件');
  assert.equal(historyCalls[1].command, 'library_reopen_historical_attachment');
  assert.equal(reopenedEvents.length, 1);
  assert.equal(reopenedEvents[0].historicalPath, '/lib/adkins-old.pdf');
  const bulkRequests: string[] = [];
  const papers = ['p1', 'p2'].map(id => ({ id, title: id, updatedAt: 1, attachments: [] }));
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: { paperId?: string; request?: { paperIds: string[] } }) {
      if (command === 'library_query_papers') return { total: 2, papers };
      if (command === 'library_get_paper') return papers.find(item => item.id === args.paperId);
      if (command === 'library_inspect_pdf_identity') {
        const id = args.request!.paperIds[0];
        bulkRequests.push(id);
        return { items: [{ paperId: id, status: 'insufficient', reason: 'missing', pageCount: null, evidence: [] }] };
      }
      throw Error(command);
    },
  });
  await act(async () => root.render(createElement(mod.exports.PdfBatchQualityDialog, {
    selectedPaperIds: ['p2'], onClose() {},
  })));
  assert.ok(document.getElementById('batch-pdf-quality'));
  assert.equal(button('检查 PDF 与题录'), undefined);
  await click('检查所选 (1)');
  assert.deepEqual(bulkRequests, ['p2']);
  const translation = { id: 'chosen', kind: 'translated-pdf', fileName: 'sample_und.pdf',
    storedPath: '/lib/sample_und.pdf', language: 'pt-BR', variant: 'sbs' };
  const languagePaper = { id: 'language-paper', title: 'Languages', updatedAt: 100, attachments: [
    { ...translation, id: 'other', language: ' UNKNOWN ', variant: 'standard' }, translation,
  ] };
  const syncCalls: string[] = [];
  const requests: Record<string, unknown>[] = [];
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: { request: Record<string, unknown> }) {
      if (command === 'library_attachment_tool_summary') return { detachedCount: 0, pendingReviewCount: 0 };
      if (command === 'library_get_paper') return languagePaper;
      requests.push(args.request);
      if (command === 'library_preview_attachment_change') return {
        ...args.request, expectedUpdatedAt: 100, previewVersion: 'v', affectedFiles: [], affectedJobs: [],
        affectedLocators: [], warnings: [], blockedReasons: [], before: {}, after: {},
        affectedAttachments: [{
          attachmentId: translation.id, fileName: translation.fileName, disposition: 'updated',
          beforeTranslation: { language: translation.language, variant: translation.variant },
          afterTranslation: { language: 'language' in args.request ? args.request.language : translation.language, variant: translation.variant },
        }],
      };
      assert.equal(command, 'library_commit_attachment_change');
      return { paperId: languagePaper.id, attachments: [{ ...translation, language: null }], warnings: [], indexStatus: 'idle' };
    },
  });
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    paper: languagePaper, intent: { paperId: languagePaper.id, attachmentId: 'chosen', action: 'update-translation' },
    onLanguageChanged: (id: string) => syncCalls.push(id), onHandled() {}, onRefresh: async () => {},
    disabled: false, canRebuild: false, rebuild: { states: {} },
  })));
  await click('预览影响');
  assert.equal(requests[0].attachmentId, 'chosen');
  assert.equal(Object.hasOwn(requests[0], 'language'), false);
  await setInputValue(document.querySelector<HTMLInputElement>('input[placeholder="zh-CN"]')!, '');
  await click('预览影响');
  assert.equal(requests[1].language, null);
  assert.match(document.body.textContent ?? '', /sample_und.pdf · pt-BR → 语言待确认/);
  await click('确认更改');
  assert.equal(requests[2].language, null);
  assert.deepEqual(syncCalls, ['language-paper']);

  const batches: unknown[] = [];
  await act(async () => root.render(createElement(mod.exports.LanguageBatch, {
    entries: languagePaper.attachments.map(item => ({ ...item, paper: languagePaper, attachmentId: item.id })),
    saving: false, skippedCount: 0, onClose() {}, onSave: async (changes: unknown[]) => batches.push(changes),
  })));
  const rows = document.querySelectorAll('tbody tr');
  assert.equal(rows[0].querySelector('input')?.checked, true);
  assert.equal(rows[1].querySelector('input')?.checked, false);
  assert.match(rows[1].lastElementChild?.textContent ?? '', /pt-BR/);
  await click('保存 1 项变更');
  assert.deepEqual(batches, [[{ paperId: 'language-paper', attachmentId: 'other', expectedLanguage: ' UNKNOWN ', language: 'zh-CN' }]]);
  window.removeEventListener('paperquay:open-library-paper', onOpen);
});

test('deleting selected paper never fires stale library_attachment_tool_summary during teardown', async t => {
  const dom = new JSDOM('<html><body><main></main></body></html>', {
    url: 'http://localhost/', pretendToBeVisual: true,
  });
  for (const name of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'CustomEvent', 'requestAnimationFrame', 'localStorage']) {
    Object.defineProperty(globalThis, name, { configurable: true, value: Reflect.get(dom.window, name) });
  }
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const { createRoot } = require('react-dom/client');
  const { act, createElement } = require('react');
  const root = createRoot(document.querySelector('main'));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    stop();
  });

  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { default as LiteraturePaperDetails } from './src/features/literature/components/LiteraturePaperDetails';
        export { default as PaperAttachments } from './src/features/literature/components/PaperAttachments';
        export { emitLibraryPapersDeleted } from './src/features/literature/libraryEvents';
      `,
    },
    bundle: true, format: 'cjs', write: false, platform: 'node', packages: 'external', jsx: 'automatic',
    plugins: [{
      name: 'isolated-delete-race',
      setup(builder) {
        const stubs: Record<string, string> = {
          '/ui/toast': 'export const toast = Object.assign(() => {}, { error() {}, success() {} });',
          '/ui/menu': 'export const Menu = () => null;',
          '/ui/dialog': 'export const Dialog = ({ open, children }) => (open ? children : null);',
          '/AttachmentPreview': 'export default () => null;',
          '/appSettingsCache': 'export const getAppSettingsSnapshot = () => null;',
          '/useWheelScrollDelegate': 'export const useWheelScrollDelegate = () => () => {};',
          '/paperHistory': 'export const loadPaperHistory = () => null; export const PAPER_READING_HEATMAP_UPDATED_EVENT = "pq-test:hm";',
          '/PaperEditForm': 'export default () => null;',
          '/PaperDetailsStatusBar': 'export default () => null;',
          '/PaperRagPanel': 'export default () => null;',
          '/MetadataRecognitionDialog': 'export default () => null;',
          '/usePaperFileLocationMenu': 'export const usePaperFileLocationMenu = () => [];',
          '/LiteratureReadingTimeChart': 'export default () => null;',
          '/RetainPdfTranslationPanel': 'export default () => null;',
          '/CitationExportModal': 'export default () => null;',
          '/PdfQualityPanel': 'export const PdfQualityPanel = () => null;',
          '/PdfLocatorPanel': 'export const LocatorDialog = () => null;',
        };
        builder.onResolve({ filter: new RegExp(`(${Object.keys(stubs).map(k => k.replace(/\//g, '\\/')).join('|')})$`) }, args => {
          const hit = Object.keys(stubs).find(k => args.path.endsWith(k));
          return hit ? { path: hit, namespace: 'stub' } : null;
        });
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path] }));
      },
    }],
  });
  const mod = { exports: { LiteraturePaperDetails: undefined, PaperAttachments: undefined, emitLibraryPapersDeleted: undefined } } as {
    exports: {
      LiteraturePaperDetails: unknown;
      PaperAttachments: unknown;
      emitLibraryPapersDeleted: (ids: readonly string[]) => void;
    };
  };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);

  const summaryCalls: string[] = [];
  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: { paperId?: string }) {
      if (command === 'library_attachment_tool_summary') {
        summaryCalls.push(String(args?.paperId ?? ''));
        return { detachedCount: 0, pendingReviewCount: 0 };
      }
      return null;
    },
  });

  const makePaper = (id: string, updatedAt: number) => ({
    id,
    title: `Paper ${id}`,
    authors: [],
    keywords: [],
    tags: [],
    categoryIds: [],
    attachments: [{ id: `${id}-pdf`, paperId: id, kind: 'pdf', fileName: `${id}.pdf`, storedPath: `/lib/${id}.pdf` }],
    primaryAttachmentId: `${id}-pdf`,
    updatedAt,
    importedAt: updatedAt,
  });

  const baseDetailsProps = {
    active: true,
    titleDisplayMode: 'both',
    categories: [],
    libraryTags: [],
    citationKeys: [],
    attachmentRebuild: { states: {}, run() {}, retry() {} },
    onOpenPaper() {},
    onSavePaper: async () => undefined,
    onRestorePaperSelection() {},
    onAttachmentIntent() {},
    onAttachmentRefresh: async () => {},
  };

  const paperA = makePaper('paper-a', 100);
  const paperB = makePaper('paper-b', 200);

  // 1. Delete Race in LiteraturePaperDetails: saving=true -> batched selectedPaper=null & saving=false
  await act(async () => root.render(createElement(mod.exports.LiteraturePaperDetails, {
    ...baseDetailsProps, selectedPaper: paperA, saving: false,
  })));
  assert.deepEqual(summaryCalls, ['paper-a']);

  await act(async () => root.render(createElement(mod.exports.LiteraturePaperDetails, {
    ...baseDetailsProps, selectedPaper: paperA, saving: true,
  })));
  // Batched transition (refreshAll clears selectedPaper + finally sets saving=false):
  // PaperAttachments must NOT fire a stale summary request for paper-a on the transitional render.
  await act(async () => root.render(createElement(mod.exports.LiteraturePaperDetails, {
    ...baseDetailsProps, selectedPaper: null, saving: false,
  })));
  assert.deepEqual(summaryCalls, ['paper-a']);

  // 2. Delete Race transitioning to another paper (paperA -> paperB in same commit as saving=false)
  summaryCalls.length = 0;
  await act(async () => root.render(createElement(mod.exports.LiteraturePaperDetails, {
    ...baseDetailsProps, selectedPaper: paperA, saving: false,
  })));
  await act(async () => root.render(createElement(mod.exports.LiteraturePaperDetails, {
    ...baseDetailsProps, selectedPaper: paperA, saving: true,
  })));
  await act(async () => root.render(createElement(mod.exports.LiteraturePaperDetails, {
    ...baseDetailsProps, selectedPaper: paperB, saving: false,
  })));
  assert.deepEqual(summaryCalls, ['paper-a', 'paper-b']);

  // 3. Standalone PaperAttachments: LIBRARY_PAPERS_DELETED_EVENT blocks future fetches even if updatedAt/disabled change
  summaryCalls.length = 0;
  const paperC = makePaper('paper-c', 300);
  const baseAttachmentProps = {
    rebuild: { states: {}, run() {}, retry() {} },
    canRebuild: false,
    onHandled() {},
    onRefresh: async () => {},
  };
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    ...baseAttachmentProps, paper: paperC, disabled: false,
  })));
  assert.deepEqual(summaryCalls, ['paper-c']);

  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    ...baseAttachmentProps, paper: paperC, disabled: true,
  })));
  mod.exports.emitLibraryPapersDeleted(['paper-c']);
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    ...baseAttachmentProps, paper: { ...paperC, updatedAt: 301 }, disabled: false,
  })));
  assert.deepEqual(summaryCalls, ['paper-c']);

  // 4. Standalone PaperAttachments: toggling disabled without updatedAt change does not re-fetch; updatedAt change does
  summaryCalls.length = 0;
  const paperD = makePaper('paper-d', 400);
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    ...baseAttachmentProps, paper: paperD, disabled: false,
  })));
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    ...baseAttachmentProps, paper: paperD, disabled: true,
  })));
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    ...baseAttachmentProps, paper: paperD, disabled: false,
  })));
  assert.deepEqual(summaryCalls, ['paper-d']);
  await act(async () => root.render(createElement(mod.exports.PaperAttachments, {
    ...baseAttachmentProps, paper: { ...paperD, updatedAt: 401 }, disabled: false,
  })));
  assert.deepEqual(summaryCalls, ['paper-d', 'paper-d']);
});
