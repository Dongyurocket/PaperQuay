import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

// D6-9：文献库面板在 Notes/Graph 下仍以 hidden 挂载，详情表单的
// Ctrl/Cmd+S 与 Esc 只应作用于「可见且焦点在面板内」的草稿。
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
test.after(() => dom.window.close());
for (const name of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'Event', 'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'localStorage']) {
  Object.defineProperty(globalThis, name, { value: (dom.window as any)[name], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom 不执行布局，getClientRects 恒为空；这里按 hidden/display 语义返回矩形，
// 让可见性判断在测试中只取决于面板与工作区的隐藏状态。
function visibleClientRects(start: any) {
  let node: any = start;
  while (node) {
    if (node.hidden === true || node.style?.display === 'none') return { length: 0 };
    node = node.parentElement;
  }
  return { length: 1 };
}

Object.defineProperty(dom.window.Element.prototype, 'getClientRects', {
  configurable: true,
  value(this: any) {
    return visibleClientRects(this);
  },
});

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

// 组件本身与草稿校验（paperDetailsDraft/metadataValidation）走真实实现；
// 仅替换与快捷键无关的展示层与工作台依赖，避免测试绑定 UI 细节。
const fixtures: Record<string, string> = {
  uiLanguage: `export const useLocaleText = () => (zh, en) => zh;
    export const useAppLocale = () => 'zh-CN';`,
  useWheelScrollDelegate: `export const useWheelScrollDelegate = () => () => {};`,
  paperHistory: `export const loadPaperHistory = () => ({ pdfReadingHeatmaps: {
      sample: { totalMs: 59769000, updatedAt: 1, bins: [59769000, ...Array(119).fill(0)] }
    } });
    export const PAPER_READING_HEATMAP_UPDATED_EVENT = 'pq-test:heatmap';
    export const remapPaperHistoryPaths = () => {};`,
  clipboard: `export const copyTextToClipboard = async () => true;`,
  bibtex: `export const paperToBibtexEntry = () => ''; export const buildCitationKey = () => 'test';`,
  bibliography: `export const formatBibliographyEntry = () => '';`,
  literatureUi: `export const paperPdfPath = () => 'C:/fixture/paper.pdf';
    export const paperTranslatedPdfAttachment = () => null;`,
  paperTaskProgress: `export const getPaperTaskProgress = () => null;`,
  paperDetailsSections: `export const loadPaperDetailsSections = () => ({ information: false, abstract: false,
      overview: false, keywords: false, notes: false, readingTime: true });
    export const persistPaperDetailsSections = () => {};`,
  paperOverviewPresentation: `export const parsePaperOverviewForDisplay = () => [];`,
  PaperAttachments: 'export default function PaperAttachments() { return null; }',
  PdfQualityPanel: 'export function PdfQualityPanel() { return null; }',
  PdfLocatorPanel: 'export function PdfLocatorPanel() { return null; }',
  PaperDetailsStatusBar: `export default function PaperDetailsStatusBar() { return null; }`,
  MetadataRecognitionDialog: `export default function MetadataRecognitionDialog() { return null; }`,
  usePaperFileLocationMenu: `export const usePaperFileLocationMenu = () => [];`,
  TranslatedPdfLanguageDialog: `export default function TranslatedPdfLanguageDialog() { return null; }`,
  dialog: `export const Dialog = ({ open, children }) => (open ? children : null);
    export const ConfirmDialog = () => null;`,
  menu: `export const Menu = () => null;`,
  toast: `export const toast = (input) => {
      globalThis.__detailsToasts = [...(globalThis.__detailsToasts ?? []), input];
    };`,
  'lucide-react': ['AlertTriangle', 'BookOpenText', 'Check', 'CheckCircle2', 'ChevronDown', 'Copy', 'Database', 'ExternalLink', 'FileText', 'FolderOpen', 'Languages', 'RefreshCw',
    'GripVertical', 'Plus', 'Sparkles', 'Loader2', 'MoreHorizontal', 'Pencil', 'Save', 'Star', 'Trash2', 'X']
    .map((name) => `export const ${name} = () => null;`).join('\n'),
};

const detailsBundle = build({
  entryPoints: ['src/features/literature/components/LiteraturePaperDetails.tsx'],
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
  define: { 'import.meta.url': JSON.stringify(import.meta.url) },
  loader: { '.css': 'empty' }, write: false, logLevel: 'silent',
  plugins: [{ name: 'literature-details-fixtures', setup(builder) {
    builder.onResolve({ filter: /.*/ }, (args) => {
      const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1)!;
      return fixtures[name] ? { path: name, namespace: 'details-fixture' } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: 'details-fixture' }, (args) => ({
      contents: fixtures[args.path], loader: 'js',
    }));
  } }],
});

const components = (async () => {
  const bundle = await detailsBundle;
  const module = { exports: {} as any };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
  return module.exports as {
    default: (props: any) => any;
    isDetailsPanelVisible: (root: any) => boolean;
    isEventInsideDetails: (root: any, event: any) => boolean;
  };
})();

function paperFixture() {
  return {
    id: 'paper-1', title: 'Original Title', titleZh: null, year: '2020', publication: 'Journal',
    doi: null, url: null, abstractText: null, itemType: 'journalArticle', keywords: [], importedAt: 1,
    updatedAt: 2, lastReadAt: null, readingProgress: 0, isFavorite: false, userNote: null, aiSummary: null,
    citation: null, source: 'local', sortOrder: 0, authors: [], tags: [], categoryIds: [], attachments: [],
    ragEnabled: true,
  };
}

async function mountDetails(overrides: Record<string, unknown> = {}) {
  const { default: LiteraturePaperDetails } = await components;
  const saves: any[] = [];
  const paper = paperFixture();
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const categorySaves: unknown[] = [];
  let props = {
    selectedPaper: paper,
    titleDisplayMode: 'both',
    saving: false,
    categories: [],
    libraryTags: [],
    citationKeys: [],
    onOpenPaper() {},
    onSavePaper: async (request: any, categories?: string[]) => { saves.push(request); categorySaves.push(categories); },
    onRestorePaperSelection() {},
    ...overrides,
  };
  await act(async () => { root.render(React.createElement(LiteraturePaperDetails, props)); });
  return {
    container, saves, paper, categorySaves,
    draftLabel: () => container.querySelector<HTMLInputElement>('[data-paper-edit-form] input'),
    async render(changes: Record<string, unknown>) {
      props = { ...props, ...changes };
      await act(async () => { root.render(React.createElement(LiteraturePaperDetails, props)); });
    },
    async input(field: HTMLInputElement, value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
    },
    async click(element: Element) {
      await act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
      });
    },
    async press(target: EventTarget, key: string, ctrlKey = false) {
      await act(async () => {
        target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
    },
    async unmount() {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

const editButton = (container: Element) =>
  [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '编辑');

async function startEditing(view: Awaited<ReturnType<typeof mountDetails>>) {
  const button = editButton(view.container);
  assert.ok(button, '详情面板应提供编辑按钮');
  await view.click(button);
  assert.ok(view.draftLabel(), '编辑按钮应打开草稿表单');
}

test('visible and focused details panel handles Ctrl+S and Escape', async (t) => {
  const view = await mountDetails();
  t.after(() => view.unmount());
  await startEditing(view);

  await view.input(view.draftLabel()!, '草稿标题');
  assert.equal(view.draftLabel()!.value, '草稿标题');
  await view.press(view.draftLabel()!, 's', true);
  assert.equal(view.saves.length, 1, '面板内的 Ctrl+S 应保存草稿');
  assert.equal(view.saves[0].paperId, view.paper.id);
  assert.equal(view.saves[0].title, '草稿标题');
  assert.equal(view.draftLabel(), null, '保存成功后应退出编辑态');

  await startEditing(view);
  await view.input(view.draftLabel()!, '草稿标题');
  assert.equal(view.draftLabel()!.value, '草稿标题');
  await view.press(view.draftLabel()!, 'Escape');
  assert.equal(view.draftLabel(), null, '面板内的 Esc 应关闭编辑态');
  await startEditing(view);
  assert.equal(view.draftLabel()!.value, 'Original Title', 'Esc 应丢弃未保存的草稿');
});

test('hidden library workspace ignores Ctrl+S and Escape without touching the draft', async (t) => {
  const view = await mountDetails();
  t.after(() => view.unmount());
  await startEditing(view);
  await view.input(view.draftLabel()!, '草稿标题');
  assert.equal(view.draftLabel()!.value, '草稿标题');

  // 模拟 App.tsx：切到 Notes/Graph 时文献库工作区以 hidden 保持挂载。
  view.container.hidden = true;
  await view.press(view.draftLabel()!, 's', true);
  await view.press(view.draftLabel()!, 'Escape');
  assert.deepEqual(view.saves, [], '隐藏的面板不得保存草稿');
  assert.equal(view.draftLabel()?.value, '草稿标题', '隐藏的面板不得丢弃或改写草稿');

  view.container.hidden = false;
  await view.press(view.draftLabel()!, 's', true);
  assert.equal(view.saves.length, 1, '面板重新可见后快捷键应恢复');
});

test('visible details panel ignores shortcuts whose focus is outside it', async (t) => {
  const view = await mountDetails();
  t.after(() => view.unmount());
  await startEditing(view);
  await view.input(view.draftLabel()!, '草稿标题');

  const outside = document.createElement('button');
  document.body.append(outside);
  t.after(() => outside.remove());
  await view.press(outside, 's', true);
  await view.press(outside, 'Escape');
  assert.deepEqual(view.saves, [], '焦点在面板外时不得保存草稿');
  assert.equal(view.draftLabel()?.value, '草稿标题', '焦点在面板外时不得丢弃草稿');

  await view.press(document.body, 's', true);
  await view.press(document.body, 'Escape');
  assert.deepEqual(view.saves, []);
  assert.equal(view.draftLabel()?.value, '草稿标题');

  await view.press(view.draftLabel()!, 'Escape');
  assert.equal(view.draftLabel(), null, '面板内焦点恢复后 Esc 应关闭编辑态');
});

test('details panel helpers treat hidden ancestors and outside targets as inactive', async () => {
  const { isDetailsPanelVisible, isEventInsideDetails } = await components;
  const visible = { getClientRects: () => ({ length: 1 }), offsetParent: {} };
  assert.equal(isDetailsPanelVisible(visible), true);
  assert.equal(isDetailsPanelVisible({ ...visible, hidden: true }), false);
  assert.equal(isDetailsPanelVisible({ ...visible, parentElement: { hidden: true } }), false);
  assert.equal(isDetailsPanelVisible({ ...visible, parentElement: { style: { display: 'none' } } }), false);
  assert.equal(isDetailsPanelVisible({ getClientRects: () => ({ length: 0 }), offsetParent: {} }), false);
  assert.equal(isDetailsPanelVisible({ offsetParent: {} }), true);
  assert.equal(isDetailsPanelVisible({ offsetParent: null }), false);
  assert.equal(isDetailsPanelVisible(null), false);

  const inside = { name: 'inside' };
  const outside = { name: 'outside' };
  const root = { contains: (node: unknown) => node === inside };
  assert.equal(isEventInsideDetails(root, { target: inside }), true);
  assert.equal(isEventInsideDetails(root, { target: outside }), false);
  assert.equal(isEventInsideDetails(root, { target: root }), true);
  assert.equal(isEventInsideDetails(root, {}), false);
  assert.equal(isEventInsideDetails(root, { target: outside, composedPath: () => [outside, root] }), true);
  assert.equal(isEventInsideDetails(root, { target: inside, composedPath: () => [] }), true);
  assert.equal(isEventInsideDetails(null, { target: inside }), false);
});

test('empty DOI validates in place and saves only DOI against the edit-start revision', async (t) => {
  const view = await mountDetails();
  t.after(() => view.unmount());
  const add = [...view.container.querySelectorAll('button')].find(button => button.textContent === '添加 DOI')!;
  await view.click(add);
  const input = view.container.querySelector<HTMLInputElement>('input[aria-label="DOI"]')!;
  assert.ok(input);
  await view.input(input, 'invalid');
  await view.press(input, 'Enter');
  assert.match(view.container.querySelector('[role="alert"]')!.textContent!, /DOI 格式无效/);
  assert.equal(view.saves.length, 0);
  await view.input(input, 'https://doi.org/10.1000/example');
  await view.render({ selectedPaper: { ...view.paper, updatedAt: 3, categoryIds: ['external'] } });
  await view.click(view.container.querySelector('button[aria-label="保存"]')!);
  assert.deepEqual(view.saves, [{ paperId: view.paper.id, expectedUpdatedAt: 2, doi: '10.1000/example' }]);
  assert.deepEqual(view.categorySaves, [undefined]);
});

test('inline translated title follows display mode and preserves the original title', async (t) => {
  const view = await mountDetails({ selectedPaper: { ...paperFixture(), titleZh: '译名' } });
  t.after(() => view.unmount());
  await view.click(view.container.querySelector('button[title="编辑标题"]')!);
  const input = view.container.querySelector<HTMLInputElement>('input[aria-label="标题"]')!;
  assert.equal(input.value, '译名');
  await view.input(input, '新译名');
  await view.press(input, 'Enter');
  assert.deepEqual(view.saves, [{ paperId: view.paper.id, expectedUpdatedAt: 2, titleZh: '新译名' }]);
});

test('title translation merges into the current draft, preserves manual translations, and saving locks inputs', async (t) => {
  let resolveTitle!: (title: string) => void;
  const view = await mountDetails({ onTranslatePaperTitle: () => new Promise<string>(resolve => { resolveTitle = resolve; }) });
  t.after(() => view.unmount());
  await startEditing(view);
  const translate = [...view.container.querySelectorAll('button')].find(button => button.textContent === 'AI 翻译')!;
  const field = (label: string) => {
    const element = [...view.container.querySelectorAll('label')].find(node =>
      (node.firstElementChild?.textContent ?? node.textContent)?.trim() === label);
    assert.ok(element?.control instanceof dom.window.HTMLInputElement);
    return element.control as HTMLInputElement;
  };
  await view.click(translate);
  await view.input(field('年份'), '2024');
  await act(async () => resolveTitle('译名'));
  assert.equal(field('年份').value, '2024');
  assert.equal(field('中文标题').value, '译名');
  await view.click(translate);
  await view.input(field('中文标题'), '手动译名');
  await act(async () => resolveTitle('迟到的结果'));
  assert.equal(field('中文标题').value, '手动译名');
  await view.render({ saving: true });
  assert.ok(field('年份').matches(':disabled'));
  await view.press(field('年份'), 'Escape');
  assert.ok(view.draftLabel());
  await view.render({ saving: false, selectedPaper: { ...view.paper, updatedAt: 3 } });
  await view.press(field('年份'), 's', true);
  assert.equal(view.saves[0].expectedUpdatedAt, 2);
  assert.equal(view.saves[0].titleZh, '手动译名');
});

test('conflict retry uses the refreshed version and excludes unrelated categories', async (t) => {
  const writes: any[][] = [];
  const view = await mountDetails({ onSavePaper: async (...args: any[]) => {
    writes.push(args);
    if (writes.length === 1) throw new Error('PAPER_CONFLICT');
  } });
  t.after(() => view.unmount());
  await view.click(view.container.querySelector('button[title="编辑年份"]')!);
  const input = view.container.querySelector<HTMLInputElement>('input[aria-label="年份"]')!;
  await view.input(input, '2024');
  await view.press(input, 'Enter');
  assert.equal(input.value, '2024');
  const overwrite = [...view.container.querySelectorAll('button')].find(button => button.textContent === '覆盖保存')!;
  assert.ok(overwrite.disabled);
  await view.render({selectedPaper: {...view.paper, updatedAt: 5, categoryIds: ['new']}});
  await view.click(overwrite);
  assert.deepEqual(writes, [
    [{paperId: view.paper.id, expectedUpdatedAt: 2, year: '2024'}, undefined],
    [{paperId: view.paper.id, expectedUpdatedAt: 5, year: '2024'}, undefined],
  ]);
});

test('reading statistics show hours and leave unread bars at zero', async (t) => {
  const view = await mountDetails();
  t.after(() => view.unmount());
  const disclosure = [...view.container.querySelectorAll('button')].find(button => button.textContent?.startsWith('阅读统计'))!;
  await view.click(disclosure);
  const bars = [...view.container.querySelectorAll<HTMLElement>('span[title^="文档位置"]')];
  assert.equal(bars.length, 24);
  assert.equal(bars.filter(bar => bar.style.height === '0%').length, 23);
  assert.equal(bars[0].style.height, '100%');
  assert.match(bars[0].title, /16h 36m/);
});

test('IME selection Enter leaves the keyword draft intact until the next Enter', async (t) => {
  const view = await mountDetails();
  t.after(() => view.unmount());
  await startEditing(view);
  const label = [...view.container.querySelectorAll('label')].find(item => item.textContent === '关键词')!;
  const input = label.control as HTMLInputElement;
  await view.input(input, '气动');
  await act(async () => input.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
  })));
  assert.equal(input.value, '气动');
  await view.press(input, 'Enter');
  assert.equal(input.value, '');
  await view.press(input, 's', true);
  assert.deepEqual(view.saves[0].keywords, ['气动']);
});

test('inline edit accessible names include visible text for populated and empty fields', async (t) => {
  const view = await mountDetails({ selectedPaper: { ...paperFixture(), year: null, doi: '10.1000/test' } });
  t.after(() => view.unmount());
  for (const title of ['编辑标题', '编辑年份', '编辑DOI']) {
    const button = view.container.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
    const visible = button.textContent!.trim();
    assert.ok(visible);
    assert.ok(button.getAttribute('aria-label')!.includes(visible));
    if (title === '编辑年份') assert.equal(visible, '未设置');
  }
});

test('discarding a form ignores a delayed title translation after reopening', async (t) => {
  let resolve!: (title: string) => void;
  const view = await mountDetails({onTranslatePaperTitle: () => new Promise<string>(done => { resolve = done; })});
  t.after(() => view.unmount());
  await startEditing(view);
  const translate = [...view.container.querySelectorAll('button')].find(button => button.textContent === 'AI 翻译')!;
  await view.click(translate);
  await view.press(view.draftLabel()!, 'Escape');
  await startEditing(view);
  await view.input(view.draftLabel()!, 'Second session');
  await act(async () => resolve('Discarded result'));
  await view.press(view.draftLabel()!, 's', true);
  assert.equal(view.saves[0].title, 'Second session');
  assert.equal(view.saves[0].titleZh, null);
});

test('form category edits keep their initial snapshot and rebase only local changes on explicit retry', async (t) => {
  const paper = { ...paperFixture(), categoryIds: ['drop', 'keep'] };
  const writes: any[] = [];
  const view = await mountDetails({
    selectedPaper: paper,
    categories: ['drop', 'keep', 'add', 'outside'].map(id => ({id, name: id, isSystem: false})),
    onSavePaper: async (request: any) => {
      writes.push(request);
      if (writes.length === 1) throw new Error('PAPER_CONFLICT');
    },
  });
  t.after(() => view.unmount());
  await startEditing(view);
  await view.input(view.draftLabel()!, 'New title');
  for (const id of ['drop', 'add']) {
    const label = [...view.container.querySelectorAll('label')].find(item => item.textContent === id)!;
    await view.click(label.querySelector('input')!);
  }
  await view.press(view.draftLabel()!, 's', true);
  assert.equal(writes[0].title, 'New title');
  assert.equal(writes[0].expectedUpdatedAt, paper.updatedAt);
  assert.deepEqual(writes[0].expectedCategoryIds, ['drop', 'keep']);
  assert.deepEqual(writes[0].categoryIds, ['keep', 'add']);
  assert.equal(view.draftLabel()!.value, 'New title');

  await view.render({selectedPaper: {...paper, categoryIds: ['drop', 'outside']}});
  const retry = [...view.container.querySelectorAll('button')].find(item => item.textContent === '覆盖保存')!;
  assert.equal(retry.disabled, false);
  await view.click(retry);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].expectedCategoryIds, ['drop', 'outside']);
  assert.deepEqual(writes[1].categoryIds, ['outside', 'add']);
  assert.equal(view.draftLabel(), null);
});
