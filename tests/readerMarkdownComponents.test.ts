import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, isAbsolute } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { rolldown } from 'rolldown';
import { serializeBlockSelectionRange } from '../src/features/blocks/blockSelectionSerializer.ts';

const require = createRequire(import.meta.url);
const React = require('react');
const dispatcher = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
const markdown = '复查 15~30 天。速度 50~200 cm/s。对照区间 0~25，变化 -0.5~2.25。~~删除~~。';
const block = { blockId: 'page-4-block-6', pageIndex: 3, blockIndex: 5, type: 'paragraph', content: markdown };

const components = (async () => {
  const entry = `import React from 'react'; import {renderToStaticMarkup} from 'react-dom/server';
    import BlockViewer from './src/features/blocks/BlockViewer.tsx';
    import {BlockItem} from './src/features/blocks/blockViewerContent.tsx';
    import {BlockReparseModal} from './src/features/blocks/BlockReparseModal.tsx';
    import {MarkdownPreview} from './src/features/reader/assistantSidebarPrimitives.tsx';
    import {NoteMathText} from './src/features/notes/NoteMathText.tsx';
    export {BlockReparseModal};
    export {Button} from './src/ui/button.tsx';
    export const renderViewer = props => renderToStaticMarkup(React.createElement(BlockViewer, props));
    export const renderNote = value => renderToStaticMarkup(React.createElement(NoteMathText, {value}));
    export const renderTree = (tree) => renderToStaticMarkup(tree);
    export const renderBlock = (props) => renderToStaticMarkup(React.createElement(BlockItem, props));
    export const renderSidebar = (props) => renderToStaticMarkup(React.createElement(MarkdownPreview, props));`;
  const fixtures: Record<string, string> = {
    uiLanguage: `export const useLocaleText = () => (zh) => zh;`,
    pdfBlockCrop: `export const DEFAULT_AI_CROP_QUALITY = 0.9;
      export const usePdfBlockCrop = () => ({dataUrl: '', loading: false, error: ''});
      export const getPdfBlockCropDataUrl = async () => null;
      export const getPdfPageBlockCropDataUrls = async () => new Map();`,
    blockReparse: `export const getAvailableReparseModelPresets = async () => [{id: 'text-test', label: 'Text test', supportsVision: false}];
      export const reparseBlockWithAi = async () => ({reparsedText: __reparsedText});`,
  };
  const bundle = await rolldown({
    input: 'reader-markdown-entry', platform: 'node',
    external: (id) => !id.startsWith('.') && !isAbsolute(id) && !id.startsWith('\0') &&
      id !== 'reader-markdown-entry' && !id.endsWith('.css'),
    plugins: [{
      name: 'reader-markdown-fixtures',
      resolveId(id, importer) {
        if (id === 'reader-markdown-entry') return '\0entry';
        if (id.endsWith('.css')) return '\0empty-style';
        const name = id.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1)!;
        if (Object.hasOwn(fixtures, name)) return '\0fixture-' + name;
        if (importer === '\0entry' && id.startsWith('./')) return resolve(id);
      },
      load(id) {
        if (id === '\0entry') return entry;
        if (id === '\0empty-style') return 'export {}';
        if (id.startsWith('\0fixture-')) return fixtures[id.slice(9)];
      },
    }],
  });
  const { output } = await bundle.generate({ format: 'cjs' });
  await bundle.close();
  const module = { exports: {} as any };
  new Function('require', 'module', 'exports', '__reparsedText', output[0].code)(require, module, module.exports, markdown + ' V<sub>mean value</sub>');
  return module.exports;
})();

function assertRanges(html: string, deletionCount = 1) {
  for (const range of ['15~30', '50~200', '0~25', '-0.5~2.25']) assert.ok(html.includes(range), `${range} must remain literal`);
  assert.equal((html.match(/<del>删除<\/del>/g) ?? []).length, deletionCount);
  assert.equal((html.match(/<del>/g) ?? []).length, deletionCount, 'Only explicit double-tilde text may be deleted');
}

function blockProps() {
  return {
    renderable: { block, markdown, plainText: markdown, isInteractive: true },
    active: false, hovered: false, flashing: false, scale: 1, showBlockMeta: false, compactMode: false,
    translationDisplayMode: 'original', onClick() {}, registerRef() {},
  };
}

test('actual structured block preserves original numeric ranges, translations and repaired text', async () => {
  const { renderBlock } = await components;
  assertRanges(renderBlock(blockProps()));
  assertRanges(renderBlock({ ...blockProps(), customOverrideMarkdown: markdown }));
  assertRanges(renderBlock({ ...blockProps(), translatedText: markdown, translationDisplayMode: 'translated' }));
  assertRanges(renderBlock({ ...blockProps(), translatedText: markdown, translationDisplayMode: 'bilingual' }), 2);
});

test('actual reader assistant preview preserves ranges with and without math normalization', async () => {
  const { renderSidebar } = await components;
  for (const normalizeMath of [true, false]) assertRanges(renderSidebar({ content: markdown, normalizeMath }));
});

type Hook = { value?: any; setter?: (next: any) => void; deps?: unknown[]; effect?: () => any; pending?: boolean; cleanup?: () => void };

// Drive the modal's real state/effects and its repair button; child Markdown is
// rendered by React, while PDF cropping and the external model stay isolated.
class ModalLifecycle {
  hooks: Hook[] = [];
  cursor = 0;
  tree: any;
  component: (props: any) => any;
  props: any;

  constructor(component: (props: any) => any, props: any) { this.component = component; this.props = props; }
  slot() { return this.hooks[this.cursor++] ?? (this.hooks[this.cursor - 1] = {}); }
  useState = (initial: any) => {
    const hook = this.slot();
    if (!hook.setter) {
      hook.value = typeof initial === 'function' ? initial() : initial;
      hook.setter = (next) => { hook.value = typeof next === 'function' ? next(hook.value) : next; };
    }
    return [hook.value, hook.setter];
  };
  useRef = (initial: any) => { const hook = this.slot(); return hook.value ?? (hook.value = { current: initial }); };
  useMemo = (factory: () => any) => { this.slot(); return factory(); };
  useEffect = (effect: () => any, deps: unknown[]) => {
    const hook = this.slot();
    if (!hook.deps || hook.deps.length !== deps.length || hook.deps.some((value, index) => !Object.is(value, deps[index]))) {
      hook.effect = effect; hook.deps = deps; hook.pending = true;
    }
  };
  render() {
    this.cursor = 0;
    const previous = dispatcher.current;
    dispatcher.current = this;
    try { this.tree = this.component(this.props); }
    finally { dispatcher.current = previous; }
    for (const hook of this.hooks.filter((item) => item.pending)) {
      hook.cleanup?.(); hook.pending = false; hook.cleanup = hook.effect?.();
    }
    return this.tree;
  }
  unmount() { for (const hook of this.hooks) hook.cleanup?.(); }
}

function findButton(tree: any, label: string, Button: unknown): any {
  if (Array.isArray(tree)) return tree.map((item) => findButton(item, label, Button)).find(Boolean);
  if (!tree || typeof tree !== 'object') return undefined;
  const children = tree.props?.children;
  if ((tree.type === 'button' || tree.type === Button) && (children === label || (Array.isArray(children) && children.includes(label)))) return tree;
  return findButton(tree.props?.children, label, Button);
}

test('actual block reparse modal keeps numerical ranges in the completed repair preview', async () => {
  const { BlockReparseModal, Button, renderTree } = await components;
  const modal = new ModalLifecycle(BlockReparseModal, { block, initialText: markdown, currentText: markdown, initialTab: 'ai', storageReady: true, onApply() {}, onClose() {} });
  try {
    modal.render();
    await Promise.resolve();
    const button = findButton(modal.render(), '开始文本修复', Button);
    assert.ok(button, 'The actual text-repair action should be rendered');
    assert.equal(button.props.disabled, false);
    await button.props.onClick();
    const editor = modal.render();
    assert.ok(renderTree(editor).includes('<textarea'), 'successful repair opens the editable draft');
    findButton(editor, '预览', Button).props.onClick();
    const html = renderTree(modal.render());
    assert.match(html, /V<sub\b[^>]*>mean value<\/sub>/);
    assertRanges(html);
  } finally { modal.unmount(); }
});

test('note excerpts retain punctuation and prose after an unfinished formula', async () => {
  const { renderNote } = await components;
  const html = renderNote('值为 $\\alpha，后续说明');
  assert.match(html, /class="katex"/);
  assert.match(html, /，后续说明<\/span>$/);
  for (const literal of ['\\$x$', '\\$\\alpha，后续', '$5-$10', '$9.5 billion and $10.2']) {
    assert.equal(renderNote(literal), '<span>' + literal + '</span>');
  }
  assert.match(renderNote('\\\\$x$'), /^<span>\\\\<\/span>.*class="katex"/);
});

test('confirmed block overrides retain handwritten subscript and transpose markup', async () => {
  const { renderBlock } = await components;
  const props = blockProps();
  const edited = 'V<sub>mean value</sub> and A<sup>T</sup>B';
  for (const html of [
    renderBlock({ ...props, customOverrideMarkdown: edited }),
    renderBlock({ ...props, renderable: { ...props.renderable, block: { ...block, textOverride: edited } } }),
  ]) {
    assert.match(html, /V<sub\b[^>]*>mean value<\/sub>/);
    assert.match(html, /A<sup\b[^>]*>T<\/sup>B/);
  }
});

test('manual preview retains handwritten subscript markup', async () => {
  const { BlockReparseModal, Button, renderTree } = await components;
  const modal = new ModalLifecycle(BlockReparseModal, {
    block, initialText: markdown, currentText: 'V<sub>mean value</sub>', hasCustomOverride: true,
    storageReady: true, onApply() {}, onClose() {},
  });
  try {
    modal.render();
    findButton(modal.render(), '预览', Button).props.onClick();
    assert.match(renderTree(modal.render()), /V<sub\b[^>]*>mean value<\/sub>/);
  } finally { modal.unmount(); }
});

test('the viewer hides page_aside_text only when page decorations are hidden', async () => {
  const { renderViewer } = await components;
  const aside = { ...block, type: 'page_aside_text', blockId: 'watermark', content: 'Downloaded by reader' };
  const props = {
    blocks: [block, aside], translations: {}, translationDisplayMode: 'original', hideToolbar: true,
    blockReparse: { edits: [], overrides: {}, hiddenBlockIds: new Set() },
  };
  assert.match(renderViewer({ ...props, hidePageDecorations: false }), /data-block-id="watermark"/);
  const filtered = renderViewer({ ...props, hidePageDecorations: true });
  assert.doesNotMatch(filtered, /data-block-id="watermark"/);
  assert.match(filtered, /data-block-id="page-4-block-6"/);
});

test('rendered BlockItem floating headers enforce select-none and are stripped from cross-block selections', async () => {
  const { renderBlock } = await components;
  const pdfSource = { kind: 'local-path', path: '/fixtures/paper.pdf' };
  const firstBlock = {
    blockId: 'page-17-block-3',
    pageIndex: 16,
    blockIndex: 2,
    type: 'paragraph',
    content: 'First body sentence on page seventeen.',
    bbox: [10, 20, 200, 80],
  };
  const secondBlock = {
    blockId: 'page-17-block-4',
    pageIndex: 16,
    blockIndex: 3,
    type: 'paragraph',
    content: 'Second body sentence after header controls.',
    bbox: [10, 90, 200, 150],
  };

  const firstHtml = renderBlock({
    ...blockProps(),
    renderable: {
      block: firstBlock,
      markdown: firstBlock.content,
      plainText: firstBlock.content,
      isInteractive: true,
    },
    multiSelectMode: false,
    selectedOrder: null,
    onMultiSelectBlock: () => false,
    pdfSource,
    onOpenReparse() {},
    onTogglePdfCrop() {},
  });
  const secondHtml = renderBlock({
    ...blockProps(),
    renderable: {
      block: secondBlock,
      markdown: secondBlock.content,
      plainText: secondBlock.content,
      isInteractive: true,
    },
    active: true,
    showBlockMeta: true,
    multiSelectMode: false,
    selectedOrder: null,
    onMultiSelectBlock: () => false,
    pdfSource,
    onOpenReparse() {},
    onTogglePdfCrop() {},
  });

  const dom = new JSDOM(`<!doctype html><article data-block-viewer-content>${firstHtml}${secondHtml}</article>`);
  test.after(() => dom.window.close());
  const document = dom.window.document;
  const container = document.querySelector<HTMLElement>('article')!;
  const firstEl = container.querySelector<HTMLElement>('[data-block-id="page-17-block-3"]')!;
  const secondEl = container.querySelector<HTMLElement>('[data-block-id="page-17-block-4"]')!;

  const metaBadge = secondEl.querySelector<HTMLElement>('[data-block-meta-badge]');
  assert.ok(metaBadge, 'active block with showBlockMeta should render [data-block-meta-badge]');
  assert.equal(metaBadge.getAttribute('data-pq-selection-ignore'), 'true');
  assert.ok(metaBadge.classList.contains('select-none'));
  assert.match(metaBadge.textContent ?? '', /段落/);
  assert.ok((metaBadge.textContent ?? '').includes('P17 · #4'));

  const actionBar = secondEl.querySelector<HTMLElement>('[data-block-action-bar]');
  assert.ok(actionBar, 'active block with reparse and crop actions should render [data-block-action-bar]');
  assert.equal(actionBar.getAttribute('data-pq-selection-ignore'), 'true');
  assert.ok(actionBar.classList.contains('select-none'));

  const actionButtons = [...actionBar.querySelectorAll<HTMLButtonElement>('button')];
  assert.equal(actionButtons.length, 3);
  for (const button of actionButtons) {
    assert.ok(button.classList.contains('select-none'));
    assert.equal(button.getAttribute('type'), 'button');
    assert.ok(button.getAttribute('aria-label')?.trim());
  }
  assert.deepEqual(
    actionButtons.map((button) => button.textContent?.trim()),
    ['编辑', 'AI 重析', '原 PDF 切片'],
  );

  const indexCss = readFileSync(new URL('../src/app/index.css', import.meta.url), 'utf8');
  assert.match(
    indexCss,
    /\[data-pq-selection-ignore="true"\],\s*\[data-pq-selection-ignore="true"\]\s*\*\s*\{[^}]*user-select:\s*none;[^}]*-webkit-user-select:\s*none;/,
  );

  const firstParagraph = firstEl.querySelector('p')!;
  const secondParagraph = secondEl.querySelector('p')!;
  const range = document.createRange();
  range.setStart(firstParagraph.firstChild!, 0);
  range.setEnd(secondParagraph.firstChild!, secondParagraph.firstChild!.textContent!.length);

  const rawSelection = range.toString();
  for (const headerToken of ['P17', '#4', '编辑', 'AI 重析', '原 PDF 切片']) {
    assert.ok(rawSelection.includes(headerToken), `raw cross-block range should cross rendered ${headerToken}`);
  }

  const serialized = serializeBlockSelectionRange(range, container);
  assert.equal(
    serialized.text,
    'First body sentence on page seventeen.\n\nSecond body sentence after header controls.',
  );
  assert.doesNotMatch(serialized.text, /段落|PARAGRAPH|paragraph|P17|#4|编辑|AI 重析|原 PDF 切片/);
  assert.deepEqual(serialized.blockIds, ['page-17-block-3', 'page-17-block-4']);
  assert.equal(serialized.containsIgnoredControls, true);

  range.setEnd(metaBadge.firstChild!.firstChild!, 1);
  const brushedMeta = serializeBlockSelectionRange(range, container);
  assert.equal(brushedMeta.text, 'First body sentence on page seventeen.');
  assert.deepEqual(brushedMeta.blockIds, ['page-17-block-3']);

  range.setEnd(actionButtons[0].querySelector('span')!.firstChild!, 1);
  const brushedAction = serializeBlockSelectionRange(range, container);
  assert.equal(brushedAction.text, 'First body sentence on page seventeen.');
  assert.deepEqual(brushedAction.blockIds, ['page-17-block-3']);
});
