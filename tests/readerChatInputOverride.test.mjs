import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
test.after(() => dom.window.close());
for (const name of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'MutationObserver', 'DOMParser', 'Event', 'KeyboardEvent', 'getComputedStyle']) {
  Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true, writable: true });
}
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const bundle = await build({
  entryPoints: ['src/features/reader/assistantSidebarChat.tsx'],
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
  define: { 'import.meta.url': '"http://localhost/test.js"' },
  external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  loader: { '.css': 'empty' }, write: false, logLevel: 'silent',
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
const { ChatWorkspacePanel } = module.exports;

test('Enter submits the textarea value when the parent draft is stale', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const submitted = [];
  const noop = () => {};
  try {
    await act(async () => root.render(React.createElement(ChatWorkspacePanel, {
      sessions: [], selectedSessionId: '', messages: [], input: 'old draft', loading: false,
      error: '', hasBlocks: true, selectedExcerpt: null, attachments: [], qaModelPresets: [],
      selectedQaPresetId: '', qaRagEnabled: true, qaAnswerRenderMode: 'markdown',
      qaReasoningEffort: 'auto', screenshotLoading: false, onInputChange: noop,
      onSubmit: (value, onAccepted) => { submitted.push(value); onAccepted?.(); }, onQaPresetChange: noop,
      onQaRagEnabledChange: noop, onQaAnswerRenderModeChange: noop,
      onQaReasoningEffortChange: noop, onSessionCreate: noop, onSessionSelect: noop,
      onSessionDelete: noop, onAppendSelectedExcerpt: noop, onSelectImageAttachments: noop,
      onSelectFileAttachments: noop, onCaptureScreenshot: noop, onRemoveAttachment: noop,
    })));
    const textarea = container.querySelector('textarea');
    assert.ok(textarea);
    assert.equal(textarea.value, 'old draft');
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'new question');
      textarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    assert.deepEqual(submitted, ['new question']);
    assert.equal(textarea.value, '');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('chat renders an explicit retrieval warning alongside the answer', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const noop = () => {};
  try {
    await act(async () => root.render(React.createElement(ChatWorkspacePanel, {
      sessions: [], selectedSessionId: '', messages: [{
        id: 'answer', role: 'assistant', content: 'Synthetic answer', createdAt: 1,
        qaContext: { origin: 'local-rag', retrievalState: 'retrieved', retrievedChunkCount: 1,
          ftsStatuses: ['failed'], ftsHitCount: 0, partialSources: true },
      }], input: '', loading: false, error: '', hasBlocks: true, selectedExcerpt: null,
      attachments: [], qaModelPresets: [], selectedQaPresetId: '', qaRagEnabled: true,
      qaAnswerRenderMode: 'markdown', qaReasoningEffort: 'auto', screenshotLoading: false,
      onInputChange: noop, onSubmit: noop, onQaPresetChange: noop, onQaRagEnabledChange: noop,
      onQaAnswerRenderModeChange: noop, onQaReasoningEffortChange: noop,
      onSessionCreate: noop, onSessionSelect: noop, onSessionDelete: noop,
      onAppendSelectedExcerpt: noop, onSelectImageAttachments: noop, onSelectFileAttachments: noop,
      onCaptureScreenshot: noop, onRemoveAttachment: noop,
    })));
    assert.match(container.textContent, /Synthetic answer/);
    assert.match(container.textContent, /关键词检索失败|Keyword retrieval failed/);
    assert.match(container.textContent, /部分来源索引尚未就绪|Some source indexes were not ready/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('auto-scroll defers layout reads during pane resize and catches up once on release', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const noop = () => {};
  const message = (id, content) => ({
    id,
    role: 'assistant',
    content,
    createdAt: 1,
  });
  const renderChat = (messages) => React.createElement(ChatWorkspacePanel, {
    sessions: [], selectedSessionId: '', messages, input: '', loading: false, error: '',
    hasBlocks: true, selectedExcerpt: null, attachments: [], qaModelPresets: [],
    selectedQaPresetId: '', qaRagEnabled: true, qaAnswerRenderMode: 'markdown',
    qaReasoningEffort: 'auto', screenshotLoading: false, onInputChange: noop, onSubmit: noop,
    onQaPresetChange: noop, onQaRagEnabledChange: noop, onQaAnswerRenderModeChange: noop,
    onQaReasoningEffortChange: noop, onSessionCreate: noop, onSessionSelect: noop,
    onSessionDelete: noop, onAppendSelectedExcerpt: noop, onSelectImageAttachments: noop,
    onSelectFileAttachments: noop, onCaptureScreenshot: noop, onRemoveAttachment: noop,
  });
  try {
    await act(async () => root.render(renderChat([message('first', 'Initial answer')])));
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const scroller = container.querySelector('.pq-chat-workspace .overflow-y-auto');
    assert.ok(scroller, 'chat scroll container should be mounted');

    let scrollHeightReads = 0;
    let scrollTop = 600;
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get() {
        scrollHeightReads += 1;
        return 1000;
      },
    });
    Object.defineProperty(scroller, 'clientHeight', {
      configurable: true,
      get() { return 400; },
    });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get() { return scrollTop; },
      set(value) { scrollTop = Number(value); },
    });

    document.body.classList.add('pq-resizing');
    await act(async () => {
      root.render(renderChat([
        message('first', 'Initial answer'),
        message('second', 'Growing answer during resize'),
      ]));
    });
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    assert.equal(scrollHeightReads, 0, 'resize-time message growth must not read scroll geometry');
    assert.equal(scrollTop, 600);

    document.body.classList.remove('pq-resizing');
    await act(async () => {
      window.dispatchEvent(new Event('pq-resize-end'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.ok(scrollHeightReads > 0, 'release should measure scroll height once');
    assert.equal(scrollTop, 1000, 'release should catch up the bottom scroll position');
  } finally {
    document.body.classList.remove('pq-resizing');
    await act(async () => root.unmount());
    container.remove();
  }
});
