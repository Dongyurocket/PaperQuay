import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { splitStreamingMarkdownBlocks } from '../src/features/reader/chat/streamingMarkdownSplit.ts';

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
  'HTMLIFrameElement',
  'Event',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'MutationObserver',
  'getComputedStyle',
  'localStorage',
]) {
  Object.defineProperty(globalThis, name, {
    value: dom.window[name],
    configurable: true,
    writable: true,
  });
}
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const bundle = await build({
  stdin: {
    contents: [
      "import React from 'react';",
      "import { ChatMessageRow } from './src/features/reader/chat/ChatMessageRow.tsx';",
      "import { HtmlAnswerFrame } from './src/features/reader/chat/HtmlAnswerFrame.tsx';",
      "import { MarkdownPreview } from './src/features/reader/assistantSidebarPrimitives.tsx';",
      "import { readerMarkdownNormalizationCache, readerQaStreamStore } from './src/features/reader/readerAssistantSidebarProps.ts';",
      'export { React, ChatMessageRow, HtmlAnswerFrame, MarkdownPreview, readerMarkdownNormalizationCache, readerQaStreamStore };',
    ].join('\n'),
    resolveDir: process.cwd(),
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
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
  require,
  compiled,
  compiled.exports,
);
const {
  ChatMessageRow,
  HtmlAnswerFrame,
  MarkdownPreview,
  readerMarkdownNormalizationCache,
  readerQaStreamStore,
} = compiled.exports;

function waitFrame() {
  return new Promise((resolve) => dom.window.requestAnimationFrame(() => resolve()));
}

async function waitFrames(count = 2) {
  for (let index = 0; index < count; index += 1) await waitFrame();
}

async function mount(element) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    root,
    async render(next) {
      await act(async () => {
        root.render(next);
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function reactText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(reactText).join('');
  return node?.props?.children ? reactText(node.props.children) : '';
}

test('splitter preserves block semantics across fences, math, tables, lists and HTML', () => {
  assert.deepEqual(splitStreamingMarkdownBlocks('first\n\nsecond'), {
    stable: ['first'],
    tail: 'second',
  });

  const fenced = splitStreamingMarkdownBlocks('intro\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\nnext');
  assert.deepEqual(fenced.stable, ['intro', '```js\nconst a = 1;\n\nconst b = 2;\n```']);
  assert.equal(fenced.tail, 'next');
  assert.deepEqual(splitStreamingMarkdownBlocks('intro\n\n```js\nunclosed\n\nstill code'), {
    stable: ['intro'],
    tail: '```js\nunclosed\n\nstill code',
  });

  assert.deepEqual(splitStreamingMarkdownBlocks('intro\n\n$$\na=1\n\nb=2\n$$\n\nnext'), {
    stable: ['intro', '$$\na=1\n\nb=2\n$$'],
    tail: 'next',
  });
  assert.deepEqual(splitStreamingMarkdownBlocks('intro\n\n\\begin{aligned}\na&=1\n\nb&=2\n\\end{aligned}\n\nnext'), {
    stable: ['intro', '\\begin{aligned}\na&=1\n\nb&=2\n\\end{aligned}'],
    tail: 'next',
  });
  assert.deepEqual(splitStreamingMarkdownBlocks('| a | b |\n| - | - |\n| 1 | 2 |\n\nnext'), {
    stable: ['| a | b |\n| - | - |\n| 1 | 2 |'],
    tail: 'next',
  });
  assert.deepEqual(splitStreamingMarkdownBlocks('1. one\n\n2. two\n\nnext'), {
    stable: ['1. one\n\n2. two'],
    tail: 'next',
  });
  assert.deepEqual(splitStreamingMarkdownBlocks('<details>\n\nbody\n\n</details>\n\nnext'), {
    stable: ['<details>\n\nbody\n\n</details>'],
    tail: 'next',
  });
});

test('splitter keeps document-scoped reference definitions in one render context', () => {
  for (const definition of [
    '[source]: https://example.org/paper',
    '> [source]: https://example.org/paper',
    '- [source]: https://example.org/paper',
    '  10. [source]: https://example.org/paper',
    '> - [source]: https://example.org/paper',
    '[source\\]label]: https://example.org/paper',
    '[source\nlabel]: https://example.org/paper',
    '> [source\n> label]: https://example.org/paper',
    '[source]:\nhttps://example.org/paper',
    '> [source]:\n> https://example.org/paper',
  ]) {
    const content = `${definition}\n\nSee [source].`;
    assert.deepEqual(splitStreamingMarkdownBlocks(content), {
      stable: [],
      tail: content,
    });
  }
  assert.deepEqual(splitStreamingMarkdownBlocks('[note\ncontinued] is text\n\nnext'), {
    stable: ['[note\ncontinued] is text'],
    tail: 'next',
  });
});

test('streaming multiline reference definitions keep links resolved', async () => {
  const content = [
    '[first]:',
    '/first',
    '',
    '[second',
    'label]: /second',
    '',
    '[escaped\\]label]: /third',
    '',
    'See [first], [second label], and [escaped\\]label].',
  ].join('\n');
  const full = await mount(
    React.createElement(MarkdownPreview, {
      content,
      streaming: false,
    }),
  );
  const streamed = await mount(
    React.createElement(MarkdownPreview, {
      content,
      streaming: true,
    }),
  );
  try {
    const hrefs = (view) =>
      [...view.container.querySelectorAll('a')].map((node) => node.getAttribute('href'));
    assert.deepEqual(hrefs(streamed), ['/first', '/second', '/third']);
    assert.deepEqual(hrefs(streamed), hrefs(full));
  } finally {
    await full.unmount();
    await streamed.unmount();
  }
});

test('splitter ignores HTML markers inside inline code and avoids reference-prefix backtracking', () => {
  assert.deepEqual(splitStreamingMarkdownBlocks('`use <div> here`\n\nnext'), {
    stable: ['`use <div> here`'],
    tail: 'next',
  });
  assert.deepEqual(splitStreamingMarkdownBlocks('`<!-- comment marker`\n\nnext'), {
    stable: ['`<!-- comment marker`'],
    tail: 'next',
  });
  assert.deepEqual(
    splitStreamingMarkdownBlocks('`<details>\ncontinued </details>`\n\nnext'),
    {
      stable: ['`<details>\ncontinued </details>`'],
      tail: 'next',
    },
  );

  const deeplyIndented = `${' '.repeat(42)}ordinary text\n\nnext`;
  const started = performance.now();
  const segments = splitStreamingMarkdownBlocks(deeplyIndented);
  const elapsed = performance.now() - started;
  assert.deepEqual(segments, {
    stable: [' '.repeat(42) + 'ordinary text'],
    tail: 'next',
  });
  assert.ok(elapsed < 250, `deeply indented non-definition took ${elapsed.toFixed(1)}ms`);
});

test('streaming TeX macro definitions keep the document-level parse context', async () => {
  const content = '$$\\gdef\\pqmacro{\\mathbf{v}}\\pqmacro$$\n\nSecond $\\pqmacro + 1$.';
  assert.deepEqual(splitStreamingMarkdownBlocks(content), {
    stable: [],
    tail: content,
  });

  const full = await mount(
    React.createElement(MarkdownPreview, {
      content,
      streaming: false,
    }),
  );
  const streamed = await mount(
    React.createElement(MarkdownPreview, {
      content,
      streaming: true,
    }),
  );
  try {
    const fullHtml = [...full.container.querySelectorAll('.katex-html')].map(
      (node) => node.innerHTML,
    );
    const streamedHtml = [...streamed.container.querySelectorAll('.katex-html')].map(
      (node) => node.innerHTML,
    );
    assert.equal(fullHtml.length, 2);
    assert.deepEqual(streamedHtml, fullHtml);
    assert.doesNotMatch(streamed.container.textContent ?? '', /Undefined control sequence/);
  } finally {
    await full.unmount();
    await streamed.unmount();
  }
});

test('splitter preserves indented code blanks, raw HTML text and tags after closing comments', () => {
  assert.deepEqual(
    splitStreamingMarkdownBlocks('intro\n\n    const a = 1;\n\n    const b = 2;\n\nnext'),
    {
      stable: ['intro', '    const a = 1;\n\n    const b = 2;'],
      tail: 'next',
    },
  );
  assert.deepEqual(
    splitStreamingMarkdownBlocks('intro\n\n<style>\n.a { color: red; }\n\n.b { color: blue; }\n</style>\n\nnext'),
    {
      stable: ['intro', '<style>\n.a { color: red; }\n\n.b { color: blue; }\n</style>'],
      tail: 'next',
    },
  );
  assert.deepEqual(
    splitStreamingMarkdownBlocks('intro\n\n<script>\nconst blank = "\\n\\n";\n\nconst next = 1;\n</script>\n\nnext'),
    {
      stable: ['intro', '<script>\nconst blank = "\\n\\n";\n\nconst next = 1;\n</script>'],
      tail: 'next',
    },
  );
  assert.deepEqual(
    splitStreamingMarkdownBlocks('intro\n\n<!--\ncomment\n--> <details>\n\nbody\n\n</details>\n\nnext'),
    {
      stable: ['intro', '<!--\ncomment\n--> <details>\n\nbody\n\n</details>'],
      tail: 'next',
    },
  );
});

test('literal backticks inside display math do not open inline code state', () => {
  for (const math of ['$$\n\\text{``quote\'\'}\n$$', '$$\\text{``quote\'\'}$$']) {
    assert.deepEqual(
      splitStreamingMarkdownBlocks(`intro\n\n${math}\n\nnext`),
      {
        stable: ['intro', math],
        tail: 'next',
      },
    );
  }
  assert.deepEqual(
    splitStreamingMarkdownBlocks('intro\n\n`$$` literal\n\n$$\n\\text{``quote\'\'}\n$$\n\nnext'),
    {
      stable: ['intro', '`$$` literal', '$$\n\\text{``quote\'\'}\n$$'],
      tail: 'next',
    },
  );
});

test('streaming Markdown never reparses completed blocks while only the tail grows', async () => {
  readerMarkdownNormalizationCache.clear();
  const counts = new Map();
  const components = {
    p: ({ children }) => {
      const text = reactText(children);
      counts.set(text, (counts.get(text) ?? 0) + 1);
      return React.createElement('p', null, children);
    },
  };
  const stableText = 'Completed paragraph stays cached.';
  const initial = `${stableText}\n\nGrowing paragraph`;
  const view = await mount(
    React.createElement(MarkdownPreview, {
      content: initial,
      streaming: true,
      cacheNormalization: false,
      components,
    }),
  );
  try {
    assert.equal(counts.get(stableText), 1);
    assert.equal(readerMarkdownNormalizationCache.size, 0, 'streaming prefixes must not pollute the cache');
    assert.equal(
      view.container.querySelector('[data-streaming-markdown="true"]')?.getAttribute('data-stable-block-count'),
      '1',
    );

    for (let step = 1; step <= 5; step += 1) {
      await view.render(
        React.createElement(MarkdownPreview, {
          content: `${stableText}\n\nGrowing paragraph ${'x'.repeat(step * 20)}`,
          streaming: true,
          cacheNormalization: false,
          components,
        }),
      );
      assert.equal(counts.get(stableText), 1, `stable block reparsed at step ${step}`);
    }

    const finalContent = `${stableText}\n\nGrowing paragraph complete.`;
    await view.render(
      React.createElement(MarkdownPreview, {
        content: finalContent,
        streaming: false,
        cacheNormalization: true,
        components,
      }),
    );
    assert.equal(view.container.querySelector('[data-streaming-markdown="true"]'), null);
    assert.match(view.container.textContent, /Growing paragraph complete/);
    assert.equal(readerMarkdownNormalizationCache.size, 1, 'completed content may reuse the cache');
  } finally {
    readerMarkdownNormalizationCache.clear();
    await view.unmount();
  }
});

test('streaming updates leave historical ChatMessageRow siblings unrendered', async () => {
  const renders = { history: 0, live: 0 };
  let tracking = false;
  const onRender = (id, phase) => {
    if (!tracking || phase === 'mount') return;
    renders[id] += 1;
  };
  const baseProps = {
    sessionId: 'session-isolation',
    l: (zh) => zh,
    locale: 'zh-CN',
    copyFeedback: null,
    onCopy: () => {},
    onCitationClick: () => {},
    retrievalMode: 'single',
  };
  const historyMessage = {
    id: 'history-message',
    role: 'assistant',
    content: 'Completed **history answer**.',
    createdAt: 1,
  };
  const liveMessage = {
    id: 'live-message',
    role: 'assistant',
    content: '',
    createdAt: 2,
  };
  const view = await mount(
    React.createElement(
      'div',
      null,
      React.createElement(
        React.Profiler,
        { id: 'history', onRender },
        React.createElement(ChatMessageRow, {
          ...baseProps,
          message: historyMessage,
          loading: false,
        }),
      ),
      React.createElement(
        React.Profiler,
        { id: 'live', onRender },
        React.createElement(ChatMessageRow, {
          ...baseProps,
          message: liveMessage,
          loading: true,
        }),
      ),
    ),
  );
  tracking = true;
  try {
    await act(async () => {
      readerQaStreamStore.start('session-isolation', 'live-message', {
        renderMode: 'markdown',
        citations: [],
      });
      readerQaStreamStore.update('session-isolation', 'live-message', 'Growing answer');
      readerQaStreamStore.flushNow();
    });
    await act(async () => {
      readerQaStreamStore.update('session-isolation', 'live-message', ' Growing answer continues');
      readerQaStreamStore.flushNow();
    });
    assert.equal(renders.history, 0, 'historical rows must stay memoized during streaming');
    assert.ok(renders.live > 0, 'the active streaming row should update independently');
    await act(async () => {
      readerQaStreamStore.finish('session-isolation', 'live-message');
      readerQaStreamStore.flushNow();
    });
    assert.equal(renders.history, 0, 'stream completion must not rerender historical rows');
  } finally {
    tracking = false;
    await view.unmount();
  }
});

test('streaming HTML shows a bounded text preview and mounts one iframe only after completion', async () => {
  const noop = () => {};
  const l = (zh) => zh;
  const baseProps = {
    sessionId: 'session-html',
    l,
    locale: 'zh-CN',
    copyFeedback: null,
    onCopy: noop,
    onCitationClick: noop,
    retrievalMode: 'single',
  };
  const placeholder = {
    id: 'message-html',
    role: 'assistant',
    content: '',
    createdAt: 1,
    renderMode: 'html',
  };
  const view = await mount(
    React.createElement(ChatMessageRow, {
      ...baseProps,
      message: placeholder,
      loading: true,
    }),
  );
  try {
    await act(async () => {
      readerQaStreamStore.start('session-html', 'message-html', { renderMode: 'html', citations: [] });
      readerQaStreamStore.flushNow();
    });
    assert.equal(view.container.querySelector('.pq-chat-message-row')?.getAttribute('data-chat-streaming'), 'true');

    const chunks = [
      '<div class="chart">',
      '<div class="chart"><h2>Results</h2>',
      '<div class="chart"><h2>Results</h2><table><tr><td>42</td></tr></table>',
    ];
    for (const chunk of chunks) {
      await act(async () => {
        readerQaStreamStore.update('session-html', 'message-html', chunk);
        readerQaStreamStore.flushNow();
      });
      assert.equal(view.container.querySelectorAll('iframe').length, 0, 'streaming must not mount iframe');
      const preview = view.container.querySelector('[data-html-answer-streaming="true"]');
      assert.ok(preview, 'streaming should use the lightweight text preview');
      assert.equal(preview.getAttribute('data-html-answer-source-length'), String(chunk.length));
    }

    const finalContent = '<div class="chart"><h2>Results</h2><table><tr><td>42</td></tr></table></div>';
    await act(async () => {
      readerQaStreamStore.finish('session-html', 'message-html');
      readerQaStreamStore.flushNow();
      view.root.render(
        React.createElement(ChatMessageRow, {
          ...baseProps,
          message: { ...placeholder, content: finalContent },
          loading: false,
        }),
      );
    });
    assert.equal(view.container.querySelector('[data-html-answer-streaming="true"]'), null);
    assert.equal(view.container.querySelectorAll('iframe').length, 1, 'completed answer renders one iframe');
    assert.match(view.container.querySelector('iframe')?.getAttribute('srcdoc') ?? '', /Results/);
    assert.equal(view.container.querySelector('.pq-chat-message-row')?.getAttribute('data-chat-streaming'), null);
  } finally {
    await view.unmount();
  }
});

test('iframe height is deferred during pane resize and finalized once after release', async () => {
  let heightChanges = 0;
  const fakeDocument = new dom.window.EventTarget();
  fakeDocument.documentElement = { scrollHeight: 0, offsetHeight: 0 };
  fakeDocument.body = { scrollHeight: 0, offsetHeight: 0 };
  const descriptor = Object.getOwnPropertyDescriptor(dom.window.HTMLIFrameElement.prototype, 'contentDocument');
  Object.defineProperty(dom.window.HTMLIFrameElement.prototype, 'contentDocument', {
    configurable: true,
    get: () => fakeDocument,
  });

  dom.window.document.body.classList.add('pq-resizing');
  const rootElement = dom.window.document.createElement('div');
  rootElement.setAttribute('data-pane-resizing', 'assistant');
  dom.window.document.body.append(rootElement);
  const view = await mount(
    React.createElement(HtmlAnswerFrame, {
      content: '<div>Resize result</div>',
      onHeightChange: () => {
        heightChanges += 1;
      },
    }),
  );
  try {
    const iframe = view.container.querySelector('iframe');
    assert.ok(iframe);
    Object.assign(fakeDocument.documentElement, { scrollHeight: 420, offsetHeight: 420 });
    Object.assign(fakeDocument.body, { scrollHeight: 420, offsetHeight: 420 });
    await act(async () => {
      iframe.dispatchEvent(new dom.window.Event('load'));
      await waitFrames(2);
    });
    assert.equal(iframe.style.height, '180px', 'height measurement must wait for release');
    assert.equal(heightChanges, 0);

    await act(async () => {
      dom.window.document.body.classList.remove('pq-resizing');
      rootElement.removeAttribute('data-pane-resizing');
      dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));
      await waitFrames(2);
    });
    assert.equal(iframe.style.height, '424px');
    assert.equal(heightChanges, 1);
  } finally {
    await view.unmount();
    rootElement.remove();
    dom.window.document.body.classList.remove('pq-resizing');
    if (descriptor) {
      Object.defineProperty(dom.window.HTMLIFrameElement.prototype, 'contentDocument', descriptor);
    } else {
      delete dom.window.HTMLIFrameElement.prototype.contentDocument;
    }
  }
});

test('HTML citation bridge forwards sandbox clicks to document citations', async () => {
  const citations = [
    {
      id: 'cite:S1',
      label: 'S1',
      sourceType: 'pdf',
      pageIndex: 0,
      paperTitle: 'Fixture paper',
    },
  ];
  const clicked = [];
  const view = await mount(
    React.createElement(HtmlAnswerFrame, {
      content: '<div>See [S1]</div>',
      citations,
      onCitationClick: (citation) => clicked.push(citation),
    }),
  );
  const originalPostMessage = dom.window.postMessage;
  /** @type {any} */
  let posted = null;
  dom.window.postMessage = (data) => {
    posted = data;
  };
  try {
    const iframe = view.container.querySelector('iframe');
    assert.ok(iframe);
    const frameDocument = iframe.contentDocument;
    assert.ok(frameDocument?.body);
    frameDocument.body.innerHTML = '<button type="button" data-pq-cite="S1">[S1]</button>';
    await act(async () => {
      iframe.dispatchEvent(new dom.window.Event('load'));
    });
    frameDocument.querySelector('[data-pq-cite="S1"]').dispatchEvent(
      new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
    );
    assert.ok(posted);
    assert.equal(posted?.type, 'paperquay-html-cite-click');
    assert.equal(posted?.label, 'S1');
    assert.equal(typeof posted?.frameId, 'string');

    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', { data: posted }),
    );
    assert.equal(clicked.length, 1);
    assert.equal(clicked[0], citations[0]);
  } finally {
    dom.window.postMessage = originalPostMessage;
    await view.unmount();
  }
});

test('completed chat rows opt into content-visibility with interactive exclusions', () => {
  const css = readFileSync(path.resolve('src/app/index.css'), 'utf8');
  assert.match(
    css,
    /\.pq-chat-workspace\s+\.pq-chat-message-row:not\(\[data-chat-streaming="true"\]\):not\(:hover\):not\(:focus-within\):not\(\[data-pq-tooltip-open="true"\]\):not\(:has\(details\[open\]\)\):not\(:has\(\[aria-expanded="true"\]\)\)\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-size:\s*auto\s+220px;/,
  );
  assert.doesNotMatch(css, /\[data-pane-resizing\]\s+\.pq-chat-message-row/);
  assert.match(css, /\[data-pane-resizing="assistant"\]\s+\.pq-chat-workspace iframe\s*\{[^}]*pointer-events:\s*none;/);
  assert.match(css, /\[data-pane-resizing="assistant"\]\s+\[data-assistant-resize-separator\]\s*\{[^}]*transition:\s*none/);
  assert.doesNotMatch(
    css,
    /\[data-pane-resizing="assistant"\]\s+\.pq-chat-workspace\s+\.pq-msg-in/,
    'drag start must not restyle every chat animation in the subtree',
  );
  assert.doesNotMatch(
    css,
    /\[data-pane-resizing="assistant"\]\s+\.pq-chat-workspace\s+\[class\*="transition"\]/,
    'drag start must not restyle every chat transition in the subtree',
  );
});
