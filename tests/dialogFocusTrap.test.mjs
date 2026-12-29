import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

/**
 * D7-6：Dialog 的焦点陷阱必须跳过 `tabindex="-1"` 元素（命令面板 option），
 * 否则 Tab 会停在不可达的边界上。用 jsdom + 真实 Dialog 渲染验证。
 */

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());
for (const name of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLButtonElement', 'Event', 'KeyboardEvent', 'MouseEvent']) {
  Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true, writable: true });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom 不执行布局，offsetParent 恒为 null；Dialog 用它过滤不可见元素。
Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetParent', {
  configurable: true,
  get() {
    return this.parentElement ?? dom.window.document.body;
  },
});

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const bundle = await build({
  entryPoints: ['src/ui/dialog.tsx'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  write: false,
  logLevel: 'silent',
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, compiled, compiled.exports);
const { Dialog } = compiled.exports;

async function waitFor(condition, label, timeoutMs = 2000) {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) assert.fail(`Timed out waiting for ${label}`);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
}

function pressTab(shiftKey = false) {
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
  }));
}

test('the dialog focus trap skips tabindex=-1 elements and wraps in both directions', async () => {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);
  let closed = 0;

  try {
    await act(async () => root.render(React.createElement(
      Dialog,
      { open: true, onClose: () => { closed += 1; }, labelledBy: 'title' },
      React.createElement('div', null,
        React.createElement('h2', { id: 'title' }, 'Focus trap'),
        React.createElement('button', { id: 'first', type: 'button' }, 'First'),
        React.createElement('button', { id: 'last', type: 'button' }, 'Last'),
        // 放在最后：若选择器未排除 tabindex=-1，Last/First 的循环边界会变成它。
        React.createElement('div', { id: 'option', tabIndex: -1, role: 'option' }, 'Command option'),
      ),
    )));
    await waitFor(
      () => dom.window.document.activeElement?.id === 'first',
      'the dialog to focus its first focusable element',
    );

    const byId = (id) => dom.window.document.getElementById(id);
    assert.equal(dom.window.document.activeElement, byId('first'), 'opening focuses the first focusable element');

    byId('last').focus();
    pressTab(false);
    assert.equal(dom.window.document.activeElement, byId('first'), 'Tab from the last item wraps to the first');

    byId('first').focus();
    pressTab(true);
    assert.equal(dom.window.document.activeElement, byId('last'), 'Shift+Tab from the first item wraps to the last');

    // 选择器本身必须排除 tabindex=-1（jsdom 不执行默认 Tab 导航，无法断言浏览器后续焦点）。
    const dialogSource = readFileSync('src/ui/dialog.tsx', 'utf8');
    assert.match(dialogSource, /button:not\(\[disabled\]\):not\(\[tabindex="-1"\]\)/);
    assert.match(dialogSource, /\[tabindex\]:not\(\[tabindex="-1"\]\)/);
    assert.equal(byId('option').tabIndex, -1);

    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(closed, 1, 'Escape still closes the dialog');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('E8: Dialog skips non-button tabindex=-1 and visually hidden controls for initial focus and Tab wrap', async () => {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => root.render(React.createElement(
      Dialog,
      { open: true, onClose: () => {}, labelledBy: 'hidden-title' },
      React.createElement('div', null,
        React.createElement('h2', { id: 'hidden-title' }, 'Hidden focus filtering'),
        React.createElement('a', { id: 'skip-link', href: '#x', tabIndex: -1 }, 'Skipped link'),
        React.createElement('input', { id: 'skip-input', tabIndex: -1, defaultValue: 'skip' }),
        React.createElement('button', { id: 'hidden-attr', type: 'button', hidden: true }, 'Hidden attr'),
        React.createElement('button', { id: 'display-none', type: 'button', style: { display: 'none' } }, 'Display none'),
        React.createElement('button', { id: 'visibility-hidden', type: 'button', style: { visibility: 'hidden' } }, 'Visibility hidden'),
        React.createElement('div', { 'aria-hidden': 'true' },
          React.createElement('button', { id: 'aria-hidden-child', type: 'button' }, 'Aria hidden child'),
        ),
        React.createElement('button', { id: 'visible-first', type: 'button' }, 'Visible first'),
        React.createElement('select', { id: 'skip-select', tabIndex: -1 }, React.createElement('option', null, 'A')),
        React.createElement('textarea', { id: 'skip-textarea', tabIndex: -1 }),
        React.createElement('button', { id: 'visible-last', type: 'button' }, 'Visible last'),
      ),
    )));

    await waitFor(
      () => dom.window.document.activeElement?.id === 'visible-first',
      'initial focus to skip hidden and tabindex=-1 controls',
    );

    const byId = (id) => dom.window.document.getElementById(id);
    assert.equal(dom.window.document.activeElement, byId('visible-first'));

    byId('visible-last').focus();
    pressTab(false);
    assert.equal(dom.window.document.activeElement, byId('visible-first'), 'Tab wraps directly to visible-first');

    pressTab(true);
    assert.equal(dom.window.document.activeElement, byId('visible-last'), 'Shift+Tab wraps directly to visible-last');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});


test('danger confirmation initially focuses Cancel and activating it leaves the record intact', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let confirmed = false;
  try {
    await act(async () => root.render(React.createElement(compiled.exports.ConfirmDialog, {
      open: true, danger: true, title: 'Delete', description: 'Delete selected items?',
      confirmLabel: 'Delete', cancelLabel: 'Cancel', onClose() {}, onConfirm() { confirmed = true; },
    })));
    await waitFor(() => document.activeElement?.textContent === 'Cancel', 'focus on Cancel');
    assert.ok(document.activeElement instanceof HTMLButtonElement);
    document.activeElement.click();
    assert.equal(confirmed, false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
