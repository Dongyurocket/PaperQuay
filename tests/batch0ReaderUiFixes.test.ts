import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});

// Provide PointerEvent polyfill for JSDOM if absent.
if (typeof dom.window.PointerEvent === 'undefined') {
  class PolyfillPointerEvent extends dom.window.MouseEvent {}
  dom.window.PointerEvent = PolyfillPointerEvent;
}

type ResizeObserverCallbackEntry = {
  target: Element;
  callback: (entries: Array<{ target: Element; contentRect: { width: number; height: number } }>) => void;
};
const resizeObserverEntries: ResizeObserverCallbackEntry[] = [];
class MockResizeObserver {
  private callback: ResizeObserverCallbackEntry['callback'];
  constructor(callback: ResizeObserverCallbackEntry['callback']) {
    this.callback = callback;
  }
  observe(target: Element) {
    resizeObserverEntries.push({ target, callback: this.callback });
  }
  unobserve(target: Element) {
    const idx = resizeObserverEntries.findIndex((entry) => entry.target === target && entry.callback === this.callback);
    if (idx >= 0) resizeObserverEntries.splice(idx, 1);
  }
  disconnect() {
    for (let i = resizeObserverEntries.length - 1; i >= 0; i -= 1) {
      if (resizeObserverEntries[i].callback === this.callback) {
        resizeObserverEntries.splice(i, 1);
      }
    }
  }
}

function emitResizeWidth(target: Element, width: number) {
  for (const entry of [...resizeObserverEntries]) {
    if (entry.target === target) {
      entry.callback([{ target, contentRect: { width, height: 36 } }]);
    }
  }
}

Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  DOMRect: dom.window.DOMRect ?? class DOMRectPolyfill {
    left: number;
    top: number;
    width: number;
    height: number;
    right: number;
    bottom: number;
    constructor(x = 0, y = 0, w = 0, h = 0) {
      this.left = x;
      this.top = y;
      this.width = w;
      this.height = h;
      this.right = x + w;
      this.bottom = y + h;
    }
  },
  CustomEvent: dom.window.CustomEvent,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.PointerEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  FocusEvent: dom.window.FocusEvent,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: MockResizeObserver,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.ResizeObserver = MockResizeObserver;

Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
  configurable: true,
  value() {
    return { width: 420, height: 36, top: 20, left: 20, right: 440, bottom: 56 };
  },
});

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const bundled = await build({
  stdin: {
    contents: `
      export { default as BlockViewer, allocateBlockToolbarOverflow, BLOCK_TOOLBAR_COMPACT_MAX_WIDTH } from './src/features/blocks/BlockViewer.tsx';
      export { ChatWorkspacePanel } from './src/features/reader/assistantSidebarChat.tsx';
      export { useImeSafeTextareaValue } from './src/hooks/useImeSafeTextareaValue.ts';
      export { formatQuickTemplateInsertion } from './src/features/reader/chat/QaResearchModeBar.tsx';
      export { createSuggestionMenu, SUGGESTION_MENU_Z_INDEX } from './src/features/notes/extensions/suggestionMenu.ts';
      export { Dialog, DIALOG_OPEN_EVENT } from './src/ui/dialog.tsx';
      export { AppLocaleProvider } from './src/i18n/uiLanguage.tsx';
    `,
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', 'react-dom/*'],
  loader: { '.css': 'empty' },
  plugins: [
    {
      name: 'mock-heavy-block-deps',
      setup(builder) {
        builder.onLoad({ filter: /[\\/]pdfBlockCrop\.tsx?$/ }, () => ({
          contents:
            'export const usePdfBlockCrop = () => ({ dataUrl: "", loading: false });' +
            'export const DEFAULT_AI_CROP_QUALITY = 0.85, getPdfBlockCropDataUrl = async () => null, getPdfPageBlockCropDataUrls = async () => new Map();',
        }));
        builder.onLoad({ filter: /[\\/]blockReparse\.ts$/ }, () => ({
          contents:
            'export const getAvailableReparseModelPresets = async () => [], reparseBlockWithAi = async () => null;',
        }));
      },
    },
  ],
});

const mod = { exports: {} as Record<string, any> };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, mod, mod.exports);
const {
  BlockViewer,
  allocateBlockToolbarOverflow,
  BLOCK_TOOLBAR_COMPACT_MAX_WIDTH,
  ChatWorkspacePanel,
  useImeSafeTextareaValue,
  formatQuickTemplateInsertion,
  createSuggestionMenu,
  SUGGESTION_MENU_Z_INDEX,
  Dialog,
  DIALOG_OPEN_EVENT,
  AppLocaleProvider,
} = mod.exports;

const container = document.getElementById('root')!;
let root = createRoot(container);

async function mount(element: unknown) {
  await act(async () => root.unmount());
  resizeObserverEntries.length = 0;
  root = createRoot(container);
  await act(async () => root.render(element));
}

function waitMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

// ============================================================================
// RDR-01: MinerU BlockViewer toolbar wrap/overflow & @container compact labels
// ============================================================================

test('RDR-01: allocateBlockToolbarOverflow switches to compact labels and overflows secondary controls by priority', () => {
  const baseInput = {
    displayModeLabels: ['原文 MinerU', '译文 · 中文', '原文 + 译文'],
    displayModeCompactLabels: ['原文', '译文', '双语'],
    hasEdits: true,
    hasFontToggle: true,
    multiSelectLabel: '多选块',
    editsLabel: '识别结果 3 · 1 失效',
    fontLabel: '无衬线',
  };

  // Wide container keeps full labels and all items inline.
  const wide = allocateBlockToolbarOverflow({ ...baseInput, containerWidth: 920 });
  assert.equal(wide.compactLabels, false);
  assert.deepEqual(wide.overflow, []);
  assert.ok(wide.visible.includes('displayMode'));
  assert.ok(wide.visible.includes('zoom'));

  // Medium-narrow container enables compact labels and moves low-priority controls to overflow.
  const narrow = allocateBlockToolbarOverflow({ ...baseInput, containerWidth: 380 });
  assert.equal(narrow.compactLabels, true);
  assert.ok(narrow.visible.includes('displayMode'));
  assert.ok(narrow.overflow.includes('info'));
  assert.ok(narrow.overflow.includes('font'));

  // Very narrow English container still keeps displayMode visible and overflows everything else cleanly.
  const enUltraNarrow = allocateBlockToolbarOverflow({
    containerWidth: 300,
    displayModeLabels: ['Original MinerU', 'Translation · Chinese', 'Original + Translation'],
    displayModeCompactLabels: ['Original', 'Translated', 'Bilingual'],
    hasEdits: true,
    hasFontToggle: true,
    multiSelectLabel: 'Select blocks',
    editsLabel: 'Edits 2 · 1 stale',
    fontLabel: 'Sans',
  });
  assert.equal(enUltraNarrow.compactLabels, true);
  assert.deepEqual(enUltraNarrow.visible, ['displayMode']);
  assert.deepEqual(enUltraNarrow.overflow, ['info', 'multiSelect', 'edits', 'font', 'zoom']);
  assert.equal(BLOCK_TOOLBAR_COMPACT_MAX_WIDTH, 680);
});

test('RDR-01: BlockViewer toolbar renders nowrap/overflow-hidden, compact labels, and functional overflow menu', async () => {
  const css = readFileSync(path.resolve('src/app/index.css'), 'utf8');
  assert.match(css, /\.pq-nav-item\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.pq-block-toolbar-host\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*blocktoolbar;/s);
  assert.match(css, /@container blocktoolbar \(max-width:\s*680px\)/);

  let fontFamily: 'sans' | 'serif' = 'sans';
  let displayMode: 'original' | 'translated' | 'bilingual' = 'original';
  const blocks = [
    { blockId: 'b0', pageIndex: 0, blockIndex: 0, type: 'paragraph', content: 'Hello world', bbox: [0, 0, 100, 40] },
  ];

  const renderViewer = (locale: 'zh-CN' | 'en-US' = 'zh-CN') =>
    React.createElement(
      AppLocaleProvider,
      { value: locale },
      React.createElement(BlockViewer, {
        blocks,
        mineruPath: 'cloud:test',
        translations: { b0: '你好世界' },
        translationDisplayMode: displayMode,
        translationLanguageLabel: locale === 'zh-CN' ? '中文' : 'Chinese',
        activeBlockId: null,
        hoveredBlockId: null,
        scrollSignal: 0,
        compactMode: false,
        showBlockMeta: false,
        readerFontFamily: fontFamily,
        onReaderFontFamilyChange: (next: 'sans' | 'serif') => {
          fontFamily = next;
        },
        onTranslationDisplayModeChange: (next: 'original' | 'translated' | 'bilingual') => {
          displayMode = next;
        },
        smoothScroll: false,
        onBlockClick: () => {},
        blockReparse: {
          edits: [],
          editCount: 0,
          staleCount: 0,
          overrides: {},
          hiddenBlockIds: new Set(),
          storageReady: true,
          storageError: '',
        },
      }),
    );

  await mount(renderViewer('zh-CN'));

  const toolbarHost = container.querySelector('.pq-block-toolbar-host') as HTMLElement | null;
  assert.ok(toolbarHost, 'sticky toolbar host must carry pq-block-toolbar-host class');
  const toolbar = toolbarHost.querySelector('.pq-toolbar') as HTMLElement | null;
  assert.ok(toolbar);
  assert.ok(toolbar.className.includes('h-9'));
  assert.ok(toolbar.className.includes('overflow-hidden'));
  assert.ok(toolbar.className.includes('flex-nowrap'));

  const segmentedButtons = [...toolbar.querySelectorAll('button.pq-nav-item')];
  assert.equal(segmentedButtons.length, 3);
  for (const btn of segmentedButtons) {
    assert.ok(btn.className.includes('whitespace-nowrap'));
    assert.ok(btn.className.includes('shrink-0'));
  }
  assert.deepEqual(
    segmentedButtons.map((b) => b.querySelector('.pq-block-toolbar-label-compact')?.textContent),
    ['原文', '译文', '双语'],
  );

  // Trigger narrow container width -> secondary controls move into `⋯` overflow menu.
  await act(async () => {
    emitResizeWidth(toolbarHost, 320);
  });

  const moreButton = toolbar.querySelector('button[aria-label="更多工具"]') as HTMLButtonElement | null;
  assert.ok(moreButton, 'overflow button must appear at narrow width');
  assert.equal(toolbar.querySelector('button[aria-label="切换阅读字体"]'), null, 'font toggle should move into overflow menu');

  await act(async () => {
    moreButton.click();
  });

  const menu = document.body.querySelector('[role="menu"]');
  assert.ok(menu, 'clicking overflow button opens portaled Menu');
  const fontMenuItem = [...menu.querySelectorAll('button')].find((btn) =>
    btn.textContent?.includes('阅读字体'),
  ) as HTMLButtonElement | undefined;
  assert.ok(fontMenuItem, 'overflow menu exposes font toggle');
  await act(async () => {
    fontMenuItem.click();
  });
  assert.equal(fontFamily, 'serif');

  // Verify English compact labels via l().
  await mount(renderViewer('en-US'));
  const enSegmented = [...container.querySelectorAll('.pq-toolbar button.pq-nav-item')];
  assert.deepEqual(
    enSegmented.map((b) => b.querySelector('.pq-block-toolbar-label-compact')?.textContent),
    ['Original', 'Translated', 'Bilingual'],
  );
});

// ============================================================================
// RDR-02 + CORE-05: IME textarea blur guard, slash menu dismiss, history z-50 & cancel screenshot
// ============================================================================

test('RDR-02: useImeSafeTextareaValue never reads back stale "/" on blur after programmatic setValue("")', async () => {
  const observed: string[] = [];
  let latestHook: any = null;

  function Harness({ initial = '/' }: { initial?: string }) {
    const [val, setVal] = React.useState(initial);
    const hook = useImeSafeTextareaValue(val, (next: string) => {
      observed.push(next);
      setVal(next);
    });
    latestHook = hook;
    return React.createElement('textarea', {
      value: hook.value,
      onChange: hook.onChange,
      onCompositionStart: hook.onCompositionStart,
      onCompositionEnd: hook.onCompositionEnd,
      onBlur: hook.onBlur,
    });
  }

  await mount(React.createElement(Harness, { initial: '/' }));
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
  assert.equal(textarea.value, '/');

  // Simulate programmatic setValue('') immediately followed by a blur carrying stale DOM '/'.
  await act(async () => {
    latestHook.setValue('');
    latestHook.onBlur({ currentTarget: { value: '/' } });
  });

  assert.equal(latestHook.value, '');
  assert.equal(textarea.value, '');
  assert.deepEqual(observed, [''], 'blur must NOT emit stale "/" back into onValueChange');

  // Legitimate IME composition interrupted by blur MUST still flush composed text.
  await act(async () => {
    latestHook.onCompositionStart();
    latestHook.onBlur({ currentTarget: { value: '量子力学' } });
  });
  assert.equal(latestHook.value, '量子力学');
  assert.equal(observed[observed.length - 1], '量子力学');
});

test('RDR-02 & CORE-05: slash menu dismisses on selection/Escape/outside-click/History, History is z-50, quick pill appends space, and screenshot cancel works', async () => {
  assert.equal(formatQuickTemplateInsertion('/methods'), '/methods ');
  assert.equal(formatQuickTemplateInsertion('  /compare  '), '/compare ');

  let cancelCalls = 0;

  function ChatHarness({
    initialInput = '',
    screenshotLoading = false,
  }: {
    initialInput?: string;
    screenshotLoading?: boolean;
  }) {
    const [input, setInput] = React.useState(initialInput);
    const [skillId, setSkillId] = React.useState(null as string | null);
    return React.createElement(
      AppLocaleProvider,
      { value: 'zh-CN' },
      React.createElement(ChatWorkspacePanel, {
        sessions: [
          { id: 's1', title: 'Session 1', createdAt: 1, updatedAt: 10, messages: [] },
        ],
        selectedSessionId: 's1',
        messages: [],
        input,
        loading: false,
        error: '',
        hasBlocks: true,
        selectedExcerpt: null,
        attachments: [],
        qaModelPresets: [],
        selectedQaPresetId: '',
        qaRagEnabled: true,
        qaRetrievalMode: 'single',
        retrievalRound: 0,
        retrievalMaxRounds: 3,
        retrievalSteps: [],
        retrievalCitations: [],
        retrievalTrace: null,
        qaScopeMode: 'current',
        qaScopePaperIds: [],
        qaScopePaperOptions: [],
        qaQuickTemplates: [
          { id: 't1', command: '/methods', label: '方法总结', prompt: 'Summarize methods' },
        ],
        activeResearchSkillId: skillId,
        onSelectResearchSkill: setSkillId,
        qaAnswerRenderMode: 'markdown',
        qaReasoningEffort: 'auto',
        screenshotLoading,
        onInputChange: setInput,
        onSubmit: () => {},
        onQaPresetChange: () => {},
        onQaRagEnabledChange: () => {},
        onQaRetrievalModeChange: () => {},
        onQaScopeChange: () => {},
        onQaAnswerRenderModeChange: () => {},
        onQaReasoningEffortChange: () => {},
        onSessionCreate: () => {},
        onSessionSelect: () => {},
        onSessionDelete: () => {},
        onAppendSelectedExcerpt: () => {},
        onSelectImageAttachments: () => {},
        onSelectFileAttachments: () => {},
        onCaptureScreenshot: () => {},
        onCancelCaptureScreenshot: () => {
          cancelCalls += 1;
        },
        onRemoveAttachment: () => {},
      }),
    );
  }

  // 1. Selecting /xray closes slash menu and blur never rebounds it.
  await mount(React.createElement(ChatHarness, { initialInput: '/' }));
  assert.ok(container.querySelector('#qa-slash-menu'), 'slash menu opens for "/"');
  const xrayOption = [...container.querySelectorAll('#qa-slash-menu [role="option"]')].find((el) =>
    el.textContent?.includes('/xray'),
  ) as HTMLButtonElement | undefined;
  assert.ok(xrayOption);
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => {
    xrayOption.click();
    textarea.dispatchEvent(new dom.window.FocusEvent('blur', { bubbles: true }));
  });
  assert.equal(container.querySelector('#qa-slash-menu'), null, 'slash menu must stay closed after selecting /xray');
  assert.equal(textarea.value, '');

  // 2. Escape dismisses slash menu.
  await mount(React.createElement(ChatHarness, { initialInput: '/' }));
  assert.ok(container.querySelector('#qa-slash-menu'));
  await act(async () => {
    container.querySelector('textarea')!.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  assert.equal(container.querySelector('#qa-slash-menu'), null, 'Escape must dismiss #qa-slash-menu');

  // 3. Outside pointerdown dismisses slash menu.
  await mount(React.createElement(ChatHarness, { initialInput: '/' }));
  assert.ok(container.querySelector('#qa-slash-menu'));
  await act(async () => {
    document.body.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true }));
  });
  assert.equal(container.querySelector('#qa-slash-menu'), null, 'outside click must dismiss #qa-slash-menu');

  // 4. Mutual exclusion with ChatHistoryPopover + History z-50 above slash menu z-40.
  await mount(React.createElement(ChatHarness, { initialInput: '/' }));
  assert.ok(container.querySelector('#qa-slash-menu'));
  const historyBtn = container.querySelector('button[aria-label="历史记录"]') as HTMLButtonElement;
  assert.ok(historyBtn);
  await act(async () => {
    historyBtn.click();
  });
  assert.equal(container.querySelector('#qa-slash-menu'), null, 'opening History closes slash menu');
  const historyPopover = container.querySelector('.pq-model-menu') as HTMLElement | null;
  assert.ok(historyPopover, 'ChatHistoryPopover should be open');
  assert.ok(historyPopover.className.includes('z-50'), 'ChatHistoryPopover must use z-50');
  assert.equal(historyPopover.className.includes('z-40'), false);

  // Closing History must not resurrect the dismissed slash menu.
  await act(async () => {
    historyBtn.click();
  });
  assert.equal(container.querySelector('.pq-model-menu'), null);
  assert.equal(container.querySelector('#qa-slash-menu'), null);

  // 5. Clicking quick template pill appends trailing space so slash menu does NOT falsely reopen.
  await mount(React.createElement(ChatHarness, { initialInput: '' }));
  const quickPill = [...container.querySelectorAll('button')].find((btn) =>
    btn.textContent?.includes('/methods'),
  ) as HTMLButtonElement | undefined;
  assert.ok(quickPill, 'quick template pill should render in empty chat state');
  await act(async () => {
    quickPill.click();
  });
  assert.equal(container.querySelector('textarea')?.value, '/methods ');
  assert.equal(container.querySelector('#qa-slash-menu'), null, 'trailing space prevents slash menu from falsely opening');

  // 6. CORE-05: screenshotLoading renders bilingual Cancel button wired to onCancelCaptureScreenshot.
  await mount(React.createElement(ChatHarness, { screenshotLoading: true }));
  const captureStatus = container.querySelector('[data-testid="qa-screenshot-capturing"]');
  assert.ok(captureStatus, 'capturing status banner renders while screenshotLoading is true');
  const cancelBtn = captureStatus.querySelector('button[aria-label="取消截图"]') as HTMLButtonElement | null;
  assert.ok(cancelBtn);
  await act(async () => {
    cancelBtn.click();
  });
  assert.equal(cancelCalls, 1);
});

// ============================================================================
// NOTE-01: TipTap suggestionMenu zIndex=90 & dismiss on blur / tab switch / Dialog open
// ============================================================================

test('NOTE-01: suggestionMenu uses zIndex=90 (< Dialog z-[120]) and dismisses on blur, workspace/tab switch, and modal Dialog open', async () => {
  assert.equal(SUGGESTION_MENU_Z_INDEX, 90);
  const css = readFileSync(path.resolve('src/app/index.css'), 'utf8');
  assert.match(css, /\.pq-tiptap-suggestion-menu\s*\{[^}]*z-index:\s*90;/s);

  const panel = document.createElement('div');
  panel.id = 'pq-workspace-panel-notes';
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', 'pq-tab-note-1');
  const editorDom = document.createElement('div');
  editorDom.setAttribute('contenteditable', 'true');
  editorDom.tabIndex = 0;
  panel.appendChild(editorDom);
  document.body.appendChild(panel);

  let exitDispatched = 0;
  const mockPluginKey = { key: 'wikiLinkSuggestion$' };
  const mockEditor = {
    isDestroyed: false,
    on: () => {},
    off: () => {},
    view: {
      dom: editorDom,
      coordsAtPos: () => ({ left: 40, top: 40, right: 42, bottom: 56 }),
      state: {
        plugins: [
          {
            spec: { key: mockPluginKey },
            getState: () => ({ active: true, range: { from: 1, to: 3 }, decorationId: 'd1' }),
          },
        ],
        tr: {
          setMeta: () => ({ isMockTr: true }),
        },
      },
      dispatch: () => {
        exitDispatched += 1;
      },
    },
  };

  const makeProps = () => ({
    editor: mockEditor,
    range: { from: 1, to: 3 },
    items: [{ id: 'n1', label: 'Note Alpha' }],
    command: () => {},
    clientRect: () => ({ left: 40, top: 40, right: 42, bottom: 56, width: 2, height: 16 }),
  });

  try {
    // 1. zIndex check & editor blur dismissal.
    const menu = createSuggestionMenu();
    menu.onStart(makeProps() as any);
    const popup1 = document.body.querySelector('.pq-tiptap-suggestion-menu') as HTMLElement | null;
    assert.ok(popup1, 'suggestion popup mounts');
    assert.equal(popup1.style.zIndex, '90', 'zIndex must be 90 (below Dialog z-[120])');

    editorDom.dispatchEvent(new dom.window.FocusEvent('blur', { bubbles: false }));
    assert.equal(document.body.querySelector('.pq-tiptap-suggestion-menu'), null, 'editor blur destroys suggestion popup');
    assert.ok(exitDispatched >= 1, 'blur should also exit active suggestion plugin state');

    // 2. Workspace switch (`hidden` toggled on ancestor tabpanel) destroys popup.
    menu.onStart(makeProps() as any);
    assert.ok(document.body.querySelector('.pq-tiptap-suggestion-menu'));
    panel.hidden = true;
    await waitMicrotasks();
    assert.equal(document.body.querySelector('.pq-tiptap-suggestion-menu'), null, 'workspace hide destroys suggestion popup');
    panel.hidden = false;

    // 3. Tab switch (`aria-labelledby` changed on tabpanel) destroys popup.
    menu.onStart(makeProps() as any);
    assert.ok(document.body.querySelector('.pq-tiptap-suggestion-menu'));
    panel.setAttribute('aria-labelledby', 'pq-tab-note-2');
    await waitMicrotasks();
    assert.equal(document.body.querySelector('.pq-tiptap-suggestion-menu'), null, 'tab switch destroys suggestion popup');

    // 4. Opening a modal Dialog dispatches DIALOG_OPEN_EVENT and destroys popup immediately.
    let dialogEvents = 0;
    const onDialogOpen = () => {
      dialogEvents += 1;
    };
    window.addEventListener(DIALOG_OPEN_EVENT, onDialogOpen);
    menu.onStart(makeProps() as any);
    assert.ok(document.body.querySelector('.pq-tiptap-suggestion-menu'));
    await mount(
      React.createElement(
        Dialog,
        { open: true, onClose: () => {} },
        React.createElement('div', null, 'Settings Dialog'),
      ),
    );
    window.removeEventListener(DIALOG_OPEN_EVENT, onDialogOpen);
    assert.equal(dialogEvents, 1, 'Dialog open dispatches DIALOG_OPEN_EVENT');
    assert.equal(document.body.querySelector('.pq-tiptap-suggestion-menu'), null, 'opening modal Dialog destroys suggestion popup');

    // While modal Dialog is open, calling onStart must not render popup above the modal.
    menu.onStart(makeProps() as any);
    assert.equal(document.body.querySelector('.pq-tiptap-suggestion-menu'), null);

    // Close Dialog so DOM is clean.
    await mount(React.createElement('div'));

    // 5. Escape key closes popup.
    menu.onStart(makeProps() as any);
    assert.ok(document.body.querySelector('.pq-tiptap-suggestion-menu'));
    const handled = menu.onKeyDown({
      event: new dom.window.KeyboardEvent('keydown', { key: 'Escape' }),
    } as any);
    assert.equal(handled, true);
    assert.equal(document.body.querySelector('.pq-tiptap-suggestion-menu'), null);
  } finally {
    panel.remove();
  }
});

test.after(async () => {
  try {
    await act(async () => root.unmount());
  } finally {
    dom.window.close();
  }
});
