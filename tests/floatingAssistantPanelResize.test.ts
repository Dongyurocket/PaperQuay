import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

class TestPointerEvent extends dom.window.MouseEvent {
  pointerId: number;

  constructor(type: string, init: PointerEventInit & { pointerId?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

const globals: Record<string, unknown> = {
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  PointerEvent: TestPointerEvent,
  localStorage: dom.window.localStorage,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
(dom.window as unknown as Record<string, unknown>).PointerEvent = TestPointerEvent;
const resizeObserverCallbacks: Array<() => void> = [];
(globalThis as Record<string, unknown>).ResizeObserver = class FakeResizeObserver {
  constructor(callback: () => void) {
    resizeObserverCallbacks.push(callback);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
};

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
(globalThis as Record<string, unknown>).__testReact = React;

async function loadFloatingPanel() {
  const result = await build({
    entryPoints: ['src/features/reader/readerFloatingAssistantPanel.tsx'],
    absWorkingDir: process.cwd(),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'floating-panel-fixtures',
      setup(builder) {
        const fixtures: Record<string, string> = {
          assistantSidebarChat: `
            export function ChatWorkspacePanel() {
              globalThis.__floatingChatRenders = (globalThis.__floatingChatRenders || 0) + 1;
              return globalThis.__testReact.createElement('div', { 'data-chat-stub': 'true' });
            }
          `,
          uiLanguage: 'export const useLocaleText = () => (zh) => zh;',
        };
        builder.onResolve({ filter: /.*/ }, (args) => {
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          return fixtures[name]
            ? { path: name, namespace: 'floating-panel-fixture' }
            : undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'floating-panel-fixture' }, (args) => ({
          contents: fixtures[args.path],
          loader: 'js',
        }));
      },
    }],
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    compiled,
    compiled.exports,
  );
  return compiled.exports.FloatingAssistantPanel as (props: Record<string, unknown>) => unknown;
}

test('floating assistant drags with CSS transform, commits once, and Escape cancels without writing', async () => {
  const key = 'paperquay:floating-assistant-rect:v1';
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem(key, JSON.stringify({ x: 100, y: 80, width: 500, height: 400 }));

  let storageWrites = 0;
  const originalSetItem = dom.window.Storage.prototype.setItem;
  dom.window.Storage.prototype.setItem = function setItem(name: string, value: string) {
    storageWrites += 1;
    return originalSetItem.call(this, name, value);
  };
  let unmount = () => {};

  try {
    const FloatingAssistantPanel = await loadFloatingPanel();
    (globalThis as Record<string, unknown>).__floatingChatRenders = 0;
    const container = dom.window.document.createElement('div');
    dom.window.document.body.append(container);
    const root = createRoot(container);
    unmount = () => root.unmount();

    await act(async () => {
      root.render(React.createElement(FloatingAssistantPanel, {
        title: 'Fixture',
        onAttachAssistant: () => {},
        chatProps: {},
      }));
    });

    const panel = container.querySelector<HTMLElement>('[data-pane-resize-root="floating"]');
    const handle = container.querySelector<HTMLElement>('[data-floating-assistant-drag-handle]');
    assert.ok(panel && handle);
    assert.equal(panel.style.left, '100px');
    assert.equal(panel.style.top, '80px');
    assert.equal(storageWrites, 0);
    const initialChatRenders = (globalThis as any).__floatingChatRenders as number;

    await act(async () => {
      handle.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 7, clientX: 200, clientY: 120,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, buttons: 1, pointerId: 7, clientX: 250, clientY: 150,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, buttons: 1, pointerId: 7, clientX: 280, clientY: 170,
      }));
    });
    await act(async () => {
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
    });

    assert.equal(panel.getAttribute('data-pane-resizing'), 'floating');
    assert.equal(panel.style.getPropertyValue('--floating-preview-x'), '80px');
    assert.equal(panel.style.getPropertyValue('--floating-preview-y'), '50px');
    assert.equal(storageWrites, 0, 'preview must not persist');
    assert.equal((globalThis as any).__floatingChatRenders, initialChatRenders, 'preview must not re-render chat');

    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointerup', {
        bubbles: true, pointerId: 7, clientX: 280, clientY: 170,
      }));
    });

    assert.equal(panel.getAttribute('data-pane-resizing'), null);
    assert.equal(panel.style.getPropertyValue('--floating-preview-x'), '');
    assert.equal(storageWrites, 1, 'release writes exactly once');
    assert.deepEqual(
      JSON.parse(dom.window.localStorage.getItem(key) ?? 'null'),
      { x: 180, y: 130, width: 500, height: 400 },
    );
    assert.equal(panel.style.left, '180px');
    assert.equal(panel.style.top, '130px');
    assert.equal((globalThis as any).__floatingChatRenders, initialChatRenders + 1);

    await act(async () => {
      handle.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 8, clientX: 260, clientY: 160,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, buttons: 1, pointerId: 8, clientX: 320, clientY: 190,
      }));
    });
    await act(async () => {
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
    });
    assert.equal(panel.style.getPropertyValue('--floating-preview-x'), '60px');

    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true,
      }));
    });

    assert.equal(panel.getAttribute('data-pane-resizing'), null);
    assert.equal(panel.style.getPropertyValue('--floating-preview-x'), '');
    assert.equal(panel.style.left, '180px');
    assert.equal(storageWrites, 1, 'Escape cancel must not persist');
    assert.equal((globalThis as any).__floatingChatRenders, initialChatRenders + 1);
  } finally {
    dom.window.Storage.prototype.setItem = originalSetItem;
    await act(async () => unmount());
    dom.window.document.body.replaceChildren();
  }
});

test('floating assistant drag re-clamps a mid-drag window shrink on release without resize-time writes', async () => {
  const key = 'paperquay:floating-assistant-rect:v1';
  const originalWidth = dom.window.innerWidth;
  const originalHeight = dom.window.innerHeight;
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem(key, JSON.stringify({ x: 100, y: 80, width: 500, height: 400 }));

  let storageWrites = 0;
  const originalSetItem = dom.window.Storage.prototype.setItem;
  dom.window.Storage.prototype.setItem = function setItem(name: string, value: string) {
    storageWrites += 1;
    return originalSetItem.call(this, name, value);
  };
  let unmount = () => {};

  try {
    const FloatingAssistantPanel = await loadFloatingPanel();
    (globalThis as Record<string, unknown>).__floatingChatRenders = 0;
    const container = dom.window.document.createElement('div');
    dom.window.document.body.append(container);
    const root = createRoot(container);
    unmount = () => root.unmount();

    await act(async () => {
      root.render(React.createElement(FloatingAssistantPanel, {
        title: 'Fixture',
        onAttachAssistant: () => {},
        chatProps: {},
      }));
    });

    const panel = container.querySelector<HTMLElement>('[data-pane-resize-root="floating"]');
    const handle = container.querySelector<HTMLElement>('[data-floating-assistant-drag-handle]');
    assert.ok(panel && handle);
    const initialChatRenders = (globalThis as any).__floatingChatRenders as number;

    await act(async () => {
      handle.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 23,
        clientX: 200, clientY: 120,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, buttons: 1, pointerId: 23, clientX: 300, clientY: 200,
      }));
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
    });
    assert.equal(panel.style.getPropertyValue('--floating-preview-x'), '100px');
    assert.equal(panel.style.getPropertyValue('--floating-preview-y'), '80px');

    await act(async () => {
      dom.window.innerWidth = 520;
      dom.window.innerHeight = 380;
      dom.window.dispatchEvent(new Event('resize'));
    });
    assert.equal(storageWrites, 0, 'mid-drag viewport changes must not persist');
    assert.equal(
      (globalThis as any).__floatingChatRenders,
      initialChatRenders,
      'mid-drag viewport changes must not re-render the chat',
    );

    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointerup', {
        bubbles: true, pointerId: 23, clientX: 300, clientY: 200,
      }));
    });

    assert.equal(panel.getAttribute('data-pane-resizing'), null);
    assert.equal(panel.style.left, '12px');
    assert.equal(panel.style.top, '12px');
    assert.equal(panel.style.width, '496px');
    assert.equal(panel.style.height, '356px');
    assert.equal(storageWrites, 1, 'release persists the re-clamped rect exactly once');
    assert.deepEqual(
      JSON.parse(dom.window.localStorage.getItem(key) ?? 'null'),
      { x: 12, y: 12, width: 496, height: 356 },
    );
    assert.equal((globalThis as any).__floatingChatRenders, initialChatRenders + 1);
  } finally {
    dom.window.innerWidth = originalWidth;
    dom.window.innerHeight = originalHeight;
    dom.window.Storage.prototype.setItem = originalSetItem;
    await act(async () => unmount());
    dom.window.document.body.replaceChildren();
  }
});

test('floating CSS resize debounce waits when a panel drag is active', async () => {
  const key = 'paperquay:floating-assistant-rect:v1';
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem(key, JSON.stringify({ x: 100, y: 80, width: 500, height: 400 }));

  let storageWrites = 0;
  const originalSetItem = dom.window.Storage.prototype.setItem;
  dom.window.Storage.prototype.setItem = function setItem(name: string, value: string) {
    storageWrites += 1;
    return originalSetItem.call(this, name, value);
  };
  let unmount = () => {};

  try {
    const FloatingAssistantPanel = await loadFloatingPanel();
    (globalThis as Record<string, unknown>).__floatingChatRenders = 0;
    const container = dom.window.document.createElement('div');
    dom.window.document.body.append(container);
    const root = createRoot(container);
    unmount = () => root.unmount();

    await act(async () => {
      root.render(React.createElement(FloatingAssistantPanel, {
        title: 'Fixture',
        onAttachAssistant: () => {},
        chatProps: {},
      }));
    });

    const panel = container.querySelector<HTMLElement>('[data-pane-resize-root="floating"]');
    const handle = container.querySelector<HTMLElement>('[data-floating-assistant-drag-handle]');
    assert.ok(panel && handle && resizeObserverCallbacks.length > 0);
    panel.getBoundingClientRect = () => ({
      x: 100,
      y: 80,
      left: 100,
      top: 80,
      right: 740,
      bottom: 530,
      width: 640,
      height: 450,
      toJSON: () => ({}),
    });
    const initialChatRenders = (globalThis as any).__floatingChatRenders as number;

    await act(async () => {
      resizeObserverCallbacks.at(-1)?.();
      handle.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 19,
        clientX: 200,
        clientY: 120,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 19,
        clientX: 230,
        clientY: 140,
      }));
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });

    assert.equal(panel.getAttribute('data-pane-resizing'), 'floating');
    assert.equal(panel.style.getPropertyValue('--floating-preview-x'), '30px');
    assert.equal(panel.style.getPropertyValue('--floating-preview-y'), '20px');
    assert.equal(panel.style.left, '100px');
    assert.equal(panel.style.width, '500px');
    assert.equal(storageWrites, 0, 'deferred CSS resize must not persist during a drag');
    assert.equal(
      (globalThis as any).__floatingChatRenders,
      initialChatRenders,
      'deferred CSS resize must not re-render the chat during a drag',
    );

    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointerup', {
        bubbles: true,
        pointerId: 19,
        clientX: 230,
        clientY: 140,
      }));
    });
    assert.equal(panel.getAttribute('data-pane-resizing'), null);
    assert.equal(panel.style.width, '640px');
    assert.equal(panel.style.height, '450px');
    assert.equal(storageWrites, 1);
    assert.equal(
      (globalThis as any).__floatingChatRenders,
      initialChatRenders + 1,
      'overlapping header commit and deferred CSS size must render once',
    );
    assert.deepEqual(
      JSON.parse(dom.window.localStorage.getItem(key) ?? 'null'),
      { x: 130, y: 100, width: 640, height: 450 },
    );
  } finally {
    dom.window.Storage.prototype.setItem = originalSetItem;
    await act(async () => unmount());
    dom.window.document.body.replaceChildren();
  }
});

test('canceling an overlapping drag still persists a pending CSS resize once', async () => {
  const key = 'paperquay:floating-assistant-rect:v1';
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem(key, JSON.stringify({ x: 100, y: 80, width: 500, height: 400 }));

  let storageWrites = 0;
  const originalSetItem = dom.window.Storage.prototype.setItem;
  dom.window.Storage.prototype.setItem = function setItem(name: string, value: string) {
    storageWrites += 1;
    return originalSetItem.call(this, name, value);
  };
  let unmount = () => {};

  try {
    const FloatingAssistantPanel = await loadFloatingPanel();
    (globalThis as Record<string, unknown>).__floatingChatRenders = 0;
    const container = dom.window.document.createElement('div');
    dom.window.document.body.append(container);
    const root = createRoot(container);
    unmount = () => root.unmount();

    await act(async () => {
      root.render(React.createElement(FloatingAssistantPanel, {
        title: 'Fixture',
        onAttachAssistant: () => {},
        chatProps: {},
      }));
    });

    const panel = container.querySelector<HTMLElement>('[data-pane-resize-root="floating"]');
    const handle = container.querySelector<HTMLElement>('[data-floating-assistant-drag-handle]');
    assert.ok(panel && handle && resizeObserverCallbacks.length > 0);
    panel.getBoundingClientRect = () => ({
      x: 100,
      y: 80,
      left: 100,
      top: 80,
      right: 740,
      bottom: 530,
      width: 640,
      height: 450,
      toJSON: () => ({}),
    });
    const initialChatRenders = (globalThis as any).__floatingChatRenders as number;

    await act(async () => {
      resizeObserverCallbacks.at(-1)?.();
      handle.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 21,
        clientX: 200,
        clientY: 120,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 21,
        clientX: 230,
        clientY: 140,
      }));
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });

    assert.equal(panel.getAttribute('data-pane-resizing'), 'floating');
    assert.equal(storageWrites, 0);

    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true,
      }));
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });

    assert.equal(panel.getAttribute('data-pane-resizing'), null);
    assert.equal(panel.style.getPropertyValue('--floating-preview-x'), '');
    assert.equal(panel.style.getPropertyValue('--floating-preview-y'), '');
    assert.equal(panel.style.left, '100px');
    assert.equal(panel.style.top, '80px');
    assert.equal(panel.style.width, '640px');
    assert.equal(panel.style.height, '450px');
    assert.equal(storageWrites, 1, 'canceled title drag must persist the pending CSS size exactly once');
    assert.deepEqual(
      JSON.parse(dom.window.localStorage.getItem(key) ?? 'null'),
      { x: 100, y: 80, width: 640, height: 450 },
    );
    assert.equal((globalThis as any).__floatingChatRenders, initialChatRenders + 1);
  } finally {
    dom.window.Storage.prototype.setItem = originalSetItem;
    await act(async () => unmount());
    dom.window.document.body.replaceChildren();
  }
});
