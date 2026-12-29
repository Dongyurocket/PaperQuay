import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { isCloudQaEndpoint } from '../src/features/reader/readerQaResearchUi.ts';
import { getReaderQaTabSnapshot, useReaderQaStore } from '../src/stores/useReaderQaStore.ts';
import type { DocumentChatMessage } from '../src/types/reader.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
let measuredWidth = 360;
Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
  value() { return { width: measuredWidth, height: 100, top: 0, left: 0, right: measuredWidth, bottom: 100 }; },
});
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const bundled = await build({
  entryPoints: ['tests/support/qaResearchUiFixture.tsx'], bundle: true, platform: 'node', format: 'cjs',
  jsx: 'automatic', write: false, logLevel: 'silent', external: ['react', 'react-dom', 'react-dom/*'],
  loader: { '.css': 'empty' },
});
const compiled = { exports: {} as { QaResearchUiFixture: unknown; researchMessage: DocumentChatMessage } };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, compiled, compiled.exports);
const { QaResearchUiFixture, researchMessage } = compiled.exports;
const container = document.getElementById('root')!;
let root = createRoot(container);
const text = () => container.textContent ?? '';
const render = async (props: Record<string, unknown> = {}) => {
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(React.createElement(QaResearchUiFixture, props)));
};
const click = async (element: Element | null) => {
  assert.ok(element, 'expected clickable element');
  await act(async () => (element as HTMLElement).click());
};
const button = (label: string) => [...container.querySelectorAll('button')].find((element) =>
  element.getAttribute('aria-label') === label || element.textContent?.includes(label)) ?? null;
const key = async (key: string) => {
  await act(async () => container.querySelector('textarea')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })));
};

test('360 / 408 / 540px keep the same main-row controls; research bar is hidden until activated', async () => {
  for (const width of [360, 408, 540]) {
    measuredWidth = width;
    await render({ width, showMessage: false });
    assert.equal(container.querySelector('[data-testid="qa-research-status"]'), null);
    const send = () => container.querySelector<HTMLButtonElement>('[data-testid="qa-send"]');
    const before = [...container.querySelectorAll('.flex-nowrap button')].map((element) => element === send() ? 'send' : element.getAttribute('aria-label'));
    await render({ width, showMessage: false, initialSkillId: 'xray' });
    assert.equal(container.querySelector('[data-testid="qa-research-status"]')?.classList.contains('flex-wrap'), true);
    const after = [...container.querySelectorAll('.flex-nowrap button')].map((element) => element === send() ? 'send' : element.getAttribute('aria-label'));
    assert.deepEqual(after, before, `main row at ${width}px`);
    assert.equal(container.querySelector('.flex-nowrap select'), null);
    await click(button('退出科研模式'));
    assert.equal(container.querySelector('[data-testid="qa-research-status"]'), null);
  }
});

test('slash menu lists six research modes before five templates and supports arrows / Enter', async () => {
  await render({ initialInput: '/', showMessage: false });
  assert.equal(container.querySelectorAll('[role="option"]').length, 11);
  assert.ok(text().indexOf('科研模式') < text().indexOf('快捷模板'));
  assert.match(container.querySelector('[role="option"]')?.textContent ?? '', /\/xray/);
  await key('ArrowDown');
  assert.match(container.querySelector('[aria-selected="true"]')?.textContent ?? '', /\/card/);
  await key('Enter');
  assert.equal(container.querySelector('textarea')?.value, '');
  assert.match(container.querySelector('[data-testid="qa-research-status"]')?.textContent ?? '', /结构化论文卡/);
  await render({ initialInput: '/', showMessage: false });
  for (let i = 0; i < 6; i++) await key('ArrowDown');
  await key('Enter');
  assert.equal(container.querySelector('textarea')?.value, '/methods ');
});

test('overflow menu selects a research mode and incompatible scopes can be switched with one click', async () => {
  measuredWidth = 360;
  await render({ showMessage: false });
  await click(button('更多操作'));
  await click(container.querySelector('summary'));
  // Defer the next paint until after both clicks, as can happen on a busy renderer.
  const frame = window.requestAnimationFrame;
  const queued: FrameRequestCallback[] = [];
  window.requestAnimationFrame = (callback) => queued.push(callback);
  try {
    await click(button('/synthesize'));
    assert.match(text(), /当前范围不适用/);
    await click(button('选择文献'));
    await act(async () => queued.splice(0).forEach((callback) => callback(0)));
  } finally {
    window.requestAnimationFrame = frame;
  }
  const dialog = document.body.querySelector('[role=dialog]');
  assert.ok(dialog);
  assert.equal(container.contains(dialog), false);
  assert.equal(document.activeElement?.tagName, 'INPUT');
  await act(async () => document.activeElement!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(document.body.querySelector('[role=dialog]'), null);
  await click(button('切至全库'));
  assert.equal(container.querySelector<HTMLButtonElement>('[data-testid=qa-send]')?.disabled, false);
  assert.doesNotMatch(text(), /当前范围不适用/);
  assert.equal(container.querySelector('[aria-label="更多操作"]')?.getAttribute('aria-expanded'), 'false');
});

test('privacy notice appears for cloud audit/polish, is dismissible, and excludes loopback endpoints', async () => {
  for (const modelBaseUrl of ['http://127.0.0.1:8000/v1', 'http://localhost:11434/v1', 'http://[::1]:8000/v1']) {
    assert.equal(isCloudQaEndpoint(modelBaseUrl), false);
    await render({ initialSkillId: 'forensic-audit', modelBaseUrl, showMessage: false });
    assert.doesNotMatch(text(), /未发表手稿/);
  }
  await render({ initialSkillId: 'forensic-audit', showMessage: false });
  assert.match(text(), /未发表手稿/);
  await click(button('关闭隐私提醒'));
  assert.doesNotMatch(text(), /未发表手稿/);
  await render({ initialSkillId: 'forensic-audit', showMessage: false, detached: true });
  assert.doesNotMatch(text(), /未发表手稿/);
  assert.equal(isCloudQaEndpoint('https://localhost.example.test/v1'), true);
});

test('message metadata distinguishes locator verification, semantic review, fallback and audit warnings', async () => {
  await render({ message: researchMessage });
  assert.match(text(), /定位已验证（可跳原文）/);
  assert.match(text(), /语义支持需人工核对/);
  assert.match(text(), /单轮受限检索/);
  assert.match(text(), /悬空引用/);
  assert.match(text(), /未锚定数值/);
  await render({ initialSkillId: 'idea-stress', message: { ...researchMessage, locatorState: 'structure-grounded' } });
  assert.match(text(), /法医级批判体检/); // History reads its own snapshot.
  assert.match(text(), /结构定位/);
  await render({ message: { ...researchMessage, locatorState: 'source-limited' } });
  assert.match(text(), /证据受限/);
  await render({ message: { id: 'old', role: 'assistant', content: 'Legacy Markdown', createdAt: 1 } });
  assert.equal(container.querySelector('[data-testid="qa-research-meta"]'), null);
});

test('optional modes allow empty quick-run with dynamic guidance; required modes keep empty send blocked until starter placeholders are filled', async () => {
  const submitted: Array<string | undefined> = [];
  measuredWidth = 408;
  await render({ width: 408, showMessage: false, initialSkillId: 'paper-card', onSubmit: (value?: string) => submitted.push(value) });
  const sendButton = container.querySelector<HTMLButtonElement>('[data-testid=qa-send]');
  assert.ok(sendButton);
  assert.equal(sendButton.disabled, false, 'optional mode should allow empty quick-run');
  assert.match(container.querySelector('textarea')?.getAttribute('placeholder') ?? '', /可直接按 Enter 生成整篇 8 节论文卡/);
  assert.equal(container.querySelectorAll('[data-testid="qa-research-starter"]').length, 2);
  const preview = container.querySelector('details p');
  assert.match(preview?.textContent ?? '', /生成 8 节结构化论文卡/);
  await click(button('直接运行'));
  await key('Enter');
  assert.deepEqual(submitted, ['', '']);

  // Clicking a recommended-adaptive hint switches single -> adaptive.
  assert.match(text(), /当前为单轮 · 切至多轮/);
  await click(button('当前为单轮 · 切至多轮'));
  assert.doesNotMatch(text(), /当前为单轮 · 切至多轮/);

  // Required mode blocks empty submit, shows skeleton starter, and blocks submission of unfilled starter markers.
  await render({ width: 408, showMessage: false, initialSkillId: 'idea-stress' });
  const ideaSend = container.querySelector<HTMLButtonElement>('[data-testid=qa-send]');
  assert.equal(ideaSend?.disabled, true, 'required mode should disable send while input is empty');
  assert.match(container.querySelector('textarea')?.getAttribute('placeholder') ?? '', /写下你的研究想法/);
  await click(container.querySelector('[data-testid="qa-research-starter"]'));
  assert.match(container.querySelector('textarea')?.value ?? '', /我的研究想法\/假设是/);
  assert.equal(container.querySelector('[data-testid="qa-research-starters"]'), null, 'starters hide once text is populated');
  assert.equal(ideaSend?.disabled, true);
  assert.match(ideaSend?.title ?? '', /替换/);
  await render({ initialSkillId: 'idea-stress', initialInput: '用局部热流变化预测损伤。' });
  assert.equal(container.querySelector<HTMLButtonElement>('[data-testid=qa-send]')?.disabled, false);

  // /synthesize with selected scope and 0 papers blocks empty submit and displays selection prompt.
  await render({ width: 408, showMessage: false, initialSkillId: 'mece-synthesis', initialScope: 'selected', initialPaperIds: [] });
  assert.equal((container.querySelector<HTMLButtonElement>('[data-testid=qa-send]'))?.disabled, true);
  assert.match(text(), /请先选择至少 1 篇文献/);
  await render({ width: 408, showMessage: false, initialSkillId: 'mece-synthesis', initialScope: 'selected', initialPaperIds: ['p1'] });
  assert.equal((container.querySelector<HTMLButtonElement>('[data-testid=qa-send]'))?.disabled, false);
});

test('wide composer exposes a visible research-mode selector button without typing slash', async () => {
  measuredWidth = 720;
  await render({ width: 720, showMessage: false });
  const modeTrigger = button('科研模式');
  assert.ok(modeTrigger, 'wide composer should expose a research mode button');
  await click(modeTrigger);
  const menu = container.querySelector('[role="menu"]');
  assert.ok(menu);
  assert.match(menu.textContent ?? '', /白板深度精读/);
  assert.match(menu.textContent ?? '', /拆核心押注/);
  await click(button('/audit'));
  assert.equal(container.querySelector('[role="menu"]'), null);
  assert.match(container.querySelector('[data-testid="qa-research-status"]')?.textContent ?? '', /法医级批判体检/);
});

test('@ keyboard selection inserts a directive without sending, and Escape keeps the draft', async () => {
  const submitted: string[] = [];
  await render({ initialInput: '比较 @', onSubmit: (value: string) => submitted.push(value) });
  await key('ArrowUp');
  await key('ArrowDown');
  await key('ArrowDown');
  assert.match(container.querySelector('[aria-selected="true"]')?.textContent ?? '', /@page/);
  await key('Enter');
  assert.equal(container.querySelector('textarea')?.value, '比较 @page 1 ');
  assert.deepEqual(submitted, []);
  await render({ initialInput: '@ref' });
  await key('Escape');
  assert.equal(container.querySelector('[role=listbox]'), null);
  assert.equal(container.querySelector('textarea')?.value, '@ref');
});

test('English menus label scope and input separately and preserve edited material and citations', async () => {
  await render({ language: 'en-US', initialInput: '/' });
  const list = container.querySelector('[role=listbox]')!;
  assert.match(list.textContent ?? '', /Research modes \(6\)/);
  const synthesis = [...list.querySelectorAll('button')].find((item) => item.textContent?.includes('/synthesize'));
  assert.match(synthesis?.textContent ?? '', /One-click/);
  assert.match(synthesis?.textContent ?? '', /Multi-paper/);
  for (const initialSkillId of ['idea-stress', 'evidence-polish']) {
    await render({ language: 'en-US', initialSkillId });
    await click(container.querySelector('[data-testid=qa-research-starter]'));
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid=qa-send]')?.disabled, true);
    await render({ language: 'en-US', initialSkillId, initialInput: 'Discuss the method [S1] and its limits.' });
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid=qa-send]')?.disabled, false);
  }
});

test('citation dialog opens by keyboard focus, restores focus and expands the remaining evidence', async () => {
  const citations = Array.from({ length: 16 }, (_, index) => ({
    id: `c${index + 1}`, label: String(index + 1), sourceType: 'pdf-text', pageIndex: index,
  }));
  await render({ message: { ...researchMessage, content: '实验依据 [S1]。', citations } });
  const badge = container.querySelector<HTMLButtonElement>('[aria-label="引用 S1"]');
  assert.ok(badge);
  await act(async () => badge.focus());
  const popover = document.body.querySelector('[role=dialog]');
  assert.ok(popover && !container.contains(popover));
  assert.equal(document.activeElement?.textContent, '定位来源');
  await act(async () => document.activeElement!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(document.activeElement, badge);
  assert.equal(document.body.querySelector('[role=dialog]'), null);
  const expand = button('条已检索');
  await click(expand);
  assert.equal(expand?.getAttribute('aria-expanded'), 'true');
  assert.match(text(), /\[S16\]/);
  await click(expand);
  assert.doesNotMatch(text(), /\[S16\]/);
});

test('stored structured paper cards render eight sections and keep source links', async () => {
  const sections = Array.from({ length: 8 }, (_, index) => ({ title: `Section ${index + 1}`, content: 'Evidence [S1]' }));
  await render({ message: { ...researchMessage, researchSkill: { ...researchMessage.researchSkill, id: 'paper-card' }, content: JSON.stringify({ sections }) } });
  assert.equal(container.querySelectorAll('h2').length, 8);
  assert.equal(container.querySelectorAll('[aria-label="引用 S1"]').length, 8);
});

test('deleting a turn requires confirmation and cancel leaves the turn intact', async () => {
  const deleted: string[] = [];
  await render({ onDeleteMessage: (id: string) => deleted.push(id) });
  const remove = container.querySelector<HTMLButtonElement>('[title="删除此轮对话"]');
  await click(remove);
  const confirmationButton = (label: string) => [...document.querySelectorAll('[role=dialog] button')]
    .find((element) => element.textContent === label) ?? null;
  await click(confirmationButton('取消'));
  assert.deepEqual(deleted, []);
  await click(remove);
  assert.deepEqual(deleted, []);
  await click(confirmationButton('删除'));
  assert.deepEqual(deleted, [researchMessage.id]);
});

test('retrieval history explains saved tool calls, including truncated previews', async () => {
  const step = { id: 's', round: 1, status: 'done', tool: 'search_evidence', hitCount: 2, durationMs: 15, newCitationIds: ['S1'] };
  await render({ message: { ...researchMessage, retrievalTrace: {
    mode: 'adaptive', roundsUsed: 1, maxRounds: 3, toolCallCount: 2, totalEvidenceCount: 2, totalDurationMs: 15, roundNotes: [],
    steps: [{ ...step, argsPreview: { text: JSON.stringify({ query: '气动力', pageStart: 3, pageEnd: 4 }) } },
      { ...step, id: 't', tool: 'read_section', argsPreview: { text: '{"nodeId":"truncated' } }],
  } } });
  await click(button('智能多轮检索'));
  assert.match(text(), /搜索论文证据/);
  assert.match(text(), /关键词「气动力」 · 第 3–4 页/);
  assert.match(text(), /阅读章节/);
  assert.doesNotMatch(text(), /search_evidence|read_section|nodeId/);
});

test('research mode state remains independent across reader tabs', () => {
  useReaderQaStore.setState({ tabs: {} });
  useReaderQaStore.getState().setTabField('a', 'activeResearchSkillId', 'xray');
  useReaderQaStore.getState().setTabField('b', 'activeResearchSkillId', 'paper-card');
  useReaderQaStore.getState().setTabField('a', 'activeResearchSkillId', null);
  assert.equal(getReaderQaTabSnapshot('a')?.activeResearchSkillId, null);
  assert.equal(getReaderQaTabSnapshot('b')?.activeResearchSkillId, 'paper-card');
});

test.after(async () => {
  try {
    await act(async () => root.unmount());
  } finally {
    dom.window.close();
  }
});
