import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PANE_RESIZING_ATTRIBUTE,
  RESIZE_END_EVENT,
  RESIZING_BODY_CLASS,
  createPaneResizeSession,
  waitForPaneResizeEnd,
} from '../src/ui/paneResizeSession.ts';

class FakeClassList {
  private readonly values = new Set<string>();

  add(value: string) {
    this.values.add(value);
  }

  remove(value: string) {
    this.values.delete(value);
  }

  contains(value: string) {
    return this.values.has(value);
  }
}

class FakeStyle {
  private readonly properties = new Map<string, string>();
  userSelect = 'text';
  cursor = 'auto';

  setProperty(name: string, value: string) {
    this.properties.set(name, value);
  }

  getPropertyValue(name: string) {
    return this.properties.get(name) ?? '';
  }

  removeProperty(name: string) {
    this.properties.delete(name);
  }
}

class FakeRoot extends EventTarget {
  readonly style = new FakeStyle();
  private readonly attributes = new Map<string, string>();

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
}

class FakeSeparator extends EventTarget {
  private readonly captured = new Set<number>();

  setPointerCapture(pointerId: number) {
    this.captured.add(pointerId);
  }

  hasPointerCapture(pointerId: number) {
    return this.captured.has(pointerId);
  }

  releasePointerCapture(pointerId: number) {
    this.captured.delete(pointerId);
  }
}

class FakePointerEvent extends Event {
  pointerId: number;
  buttons: number;
  clientX: number;
  clientY: number;

  constructor(
    type: string,
    init: { pointerId?: number; buttons?: number; clientX?: number; clientY?: number } = {},
  ) {
    super(type);
    this.pointerId = init.pointerId ?? 1;
    this.buttons = init.buttons ?? 1;
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
  }
}

class FakeKeyEvent extends Event {
  key: string;
  prevented = false;
  stopped = false;

  constructor(key: string) {
    super('keydown');
    this.key = key;
  }

  preventDefault() {
    this.prevented = true;
  }

  stopPropagation() {
    this.stopped = true;
  }
}

function createHarness() {
  const root = new FakeRoot();
  const separator = new FakeSeparator();
  const body = {
    style: new FakeStyle(),
    classList: new FakeClassList(),
  };
  const fakeWindow = new EventTarget();
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  const previousDocument = (globalThis as any).document;
  const previousWindow = (globalThis as any).window;
  const previousRaf = (globalThis as any).requestAnimationFrame;
  const previousCancelRaf = (globalThis as any).cancelAnimationFrame;

  (globalThis as any).document = {
    body,
    querySelector(selector: string) {
      return selector === `[${PANE_RESIZING_ATTRIBUTE}]` &&
        root.getAttribute(PANE_RESIZING_ATTRIBUTE) !== null
        ? root
        : null;
    },
  };
  (globalThis as any).window = fakeWindow;
  (globalThis as any).requestAnimationFrame = (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  };
  (globalThis as any).cancelAnimationFrame = (id: number) => {
    frames.delete(id);
  };

  return {
    root,
    separator,
    body,
    frames,
    window: fakeWindow,
    startEvent(clientX = 100, clientY = 40, pointerId = 1) {
      let prevented = false;
      return {
        button: 0,
        pointerId,
        currentTarget: separator,
        clientX,
        clientY,
        preventDefault() {
          prevented = true;
        },
        get prevented() {
          return prevented;
        },
      };
    },
    dispatch(type: string, init: { pointerId?: number; buttons?: number; clientX?: number; clientY?: number } = {}) {
      fakeWindow.dispatchEvent(new FakePointerEvent(type, init));
    },
    key(key: string) {
      const event = new FakeKeyEvent(key);
      fakeWindow.dispatchEvent(event);
      return event;
    },
    flushFrames() {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, callback] of pending) {
        callback(performance.now());
      }
    },
    restore() {
      (globalThis as any).document = previousDocument;
      (globalThis as any).window = previousWindow;
      (globalThis as any).requestAnimationFrame = previousRaf;
      (globalThis as any).cancelAnimationFrame = previousCancelRaf;
    },
  };
}

test('同一帧多次 move 只预览一次，释放时只提交一次并恢复全局状态', () => {
  const harness = createHarness();
  const previews: number[] = [];
  const commits: number[] = [];
  const session = createPaneResizeSession();

  try {
    const end = session.begin(harness.startEvent(), {
      kind: 'reading',
      root: harness.root,
      initial: 0.5,
      resolve: (event) => event.clientX / 1000,
      clamp: (value) => Math.min(0.72, Math.max(0.28, value)),
      preview: (value) => {
        previews.push(value);
        harness.root.style.setProperty('--reader-preview', String(value));
      },
      commit: (value) => {
        commits.push(value);
        harness.root.style.setProperty('--reader-ratio', String(value));
      },
    });

    assert.ok(end);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), 'reading');
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), true);
    assert.equal(harness.frames.size, 0);

    for (const clientX of [320, 380, 450, 520, 600]) {
      harness.dispatch('pointermove', { clientX });
    }

    assert.deepEqual(previews, [], 'move 事件本身不应触发预览');
    assert.equal(harness.frames.size, 1, '同一帧只调度一个 rAF');
    harness.flushFrames();
    assert.deepEqual(previews, [0.6]);

    harness.dispatch('pointerup', { clientX: 600 });
    assert.deepEqual(commits, [0.6]);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
    assert.equal(harness.body.style.cursor, 'auto');
    assert.equal(harness.body.style.userSelect, 'text');
    assert.equal(harness.separator.hasPointerCapture(1), false);
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('提交与取消先于清理执行，onEnd 和结束事件看到已恢复的全局状态', () => {
  const harness = createHarness();
  const order: string[] = [];
  const session = createPaneResizeSession();
  harness.window.addEventListener(RESIZE_END_EVENT, () => {
    order.push('event');
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
    assert.equal(session.isActive(), false);
  });

  try {
    session.begin(harness.startEvent(100, 40, 31), {
      kind: 'reading',
      root: harness.root,
      initial: 100,
      resolve: (event) => event.clientX,
      onStart: () => order.push('start'),
      preview: (value) => {
        order.push(`preview:${value}`);
        assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), 'reading');
      },
      commit: () => {
        order.push('commit');
        assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), 'reading');
        assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), true);
      },
      onEnd: () => {
        order.push('end');
        assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);
        assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
      },
    });
    harness.dispatch('pointermove', { pointerId: 31, buttons: 1, clientX: 160 });
    harness.dispatch('pointerup', { pointerId: 31, buttons: 0, clientX: 160 });
    assert.deepEqual(order, ['start', 'preview:160', 'commit', 'end', 'event']);

    order.length = 0;
    session.begin(harness.startEvent(100, 40, 32), {
      kind: 'assistant',
      root: harness.root,
      initial: 420,
      resolve: (event) => event.clientX,
      onStart: () => order.push('start'),
      preview: (value) => order.push(`preview:${value}`),
      cancel: () => {
        order.push('cancel');
        assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), 'assistant');
      },
      onEnd: () => order.push('end'),
    });
    harness.dispatch('pointermove', { pointerId: 32, buttons: 1, clientX: 180 });
    harness.key('Escape');
    assert.deepEqual(order, ['start', 'cancel', 'end', 'event']);
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('Escape 取消拖动并恢复初始值，不调用 commit', () => {
  const harness = createHarness();
  const previews: number[] = [];
  const commits: number[] = [];
  const cancels: number[] = [];
  const session = createPaneResizeSession();

  try {
    session.begin(harness.startEvent(), {
      kind: 'assistant',
      root: harness.root,
      initial: 420,
      resolve: (event) => 420 + event.clientX - 100,
      preview: (value) => previews.push(value),
      commit: (value) => commits.push(value),
      cancel: (value) => cancels.push(value),
    });
    harness.dispatch('pointermove', { clientX: 180 });
    harness.flushFrames();
    assert.deepEqual(previews, [500]);

    const event = harness.key('Escape');
    assert.equal(event.prevented, true);
    assert.equal(event.stopped, true);
    assert.deepEqual(cancels, [420]);
    assert.deepEqual(commits, []);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);

    harness.dispatch('pointerup', { clientX: 180 });
    assert.deepEqual(commits, []);
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('不足 1 CSS px 的抖动不写预览也不提交；系统取消提交最后的候选值', () => {
  const harness = createHarness();
  const previews: number[] = [];
  const commits: number[] = [];
  const session = createPaneResizeSession();

  try {
    session.begin(harness.startEvent(100.2, 40), {
      kind: 'reading',
      root: harness.root,
      initial: 0.5,
      resolve: (event) => event.clientX / 1000,
      preview: (value) => previews.push(value),
      commit: (value) => commits.push(value),
    });
    harness.dispatch('pointermove', { clientX: 100.8, clientY: 40.1 });
    harness.dispatch('pointerup', { clientX: 100.8 });
    assert.deepEqual(previews, []);
    assert.deepEqual(commits, []);

    session.begin(harness.startEvent(), {
      kind: 'library',
      root: harness.root,
      initial: 280,
      resolve: (event) => 280 + event.clientX - 100,
      preview: (value) => previews.push(value),
      commit: (value) => commits.push(value),
    });
    harness.dispatch('pointermove', { clientX: 160 });
    harness.dispatch('pointercancel', { clientX: 160 });
    assert.deepEqual(previews, [340]);
    assert.deepEqual(commits, [340]);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('重复 begin 先结束旧会话，并释放旧指针捕获与根属性', () => {
  const harness = createHarness();
  const firstPreviews: number[] = [];
  const firstCommits: number[] = [];
  const secondPreviews: number[] = [];
  const session = createPaneResizeSession();

  try {
    session.begin(harness.startEvent(100, 40, 3), {
      kind: 'library',
      root: harness.root,
      initial: 100,
      resolve: (event) => event.clientX,
      preview: (value) => firstPreviews.push(value),
      commit: (value) => firstCommits.push(value),
    });
    harness.dispatch('pointermove', { pointerId: 3, clientX: 140 });
    harness.flushFrames();

    session.begin(harness.startEvent(300, 40, 4), {
      kind: 'floating',
      root: harness.root,
      initial: 300,
      resolve: (event) => event.clientX,
      preview: (value) => secondPreviews.push(value),
    });

    assert.deepEqual(firstPreviews, [140]);
    assert.deepEqual(firstCommits, [140]);
    assert.equal(harness.separator.hasPointerCapture(3), false);
    assert.equal(harness.separator.hasPointerCapture(4), true);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), 'floating');

    harness.dispatch('pointermove', { pointerId: 4, clientX: 320 });
    harness.flushFrames();
    assert.deepEqual(secondPreviews, [320]);
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('其他指针的释放不会结束当前拖动会话', () => {
  const harness = createHarness();
  const commits: number[] = [];
  const session = createPaneResizeSession();

  try {
    session.begin(harness.startEvent(100, 40, 7), {
      kind: 'reading',
      root: harness.root,
      initial: 100,
      resolve: (event) => event.clientX,
      preview: () => {},
      commit: (value) => commits.push(value),
    });
    harness.dispatch('pointerup', { pointerId: 8, buttons: 0, clientX: 500 });
    assert.equal(session.isActive(), true, '其他指针 pointerup 不应提交或释放捕获');
    assert.equal(harness.separator.hasPointerCapture(7), true);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), true);

    harness.dispatch('pointermove', { pointerId: 7, buttons: 1, clientX: 180 });
    harness.dispatch('pointerup', { pointerId: 7, buttons: 0, clientX: 180 });
    assert.deepEqual(commits, [180]);
    assert.equal(session.isActive(), false);
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('同一帧内往返到初始值时取消旧候选并提交最终值', () => {
  const harness = createHarness();
  const previews: number[] = [];
  const commits: number[] = [];
  const session = createPaneResizeSession();

  try {
    session.begin(harness.startEvent(100, 40, 9), {
      kind: 'reading',
      root: harness.root,
      initial: 100,
      resolve: (event) => event.clientX,
      preview: (value) => previews.push(value),
      commit: (value) => commits.push(value),
    });
    harness.dispatch('pointermove', { pointerId: 9, buttons: 1, clientX: 110 });
    assert.equal(harness.frames.size, 1);
    harness.dispatch('pointermove', { pointerId: 9, buttons: 1, clientX: 100 });
    assert.equal(harness.frames.size, 0, '回到已预览值时旧 rAF 应取消');
    harness.flushFrames();
    harness.dispatch('pointerup', { pointerId: 9, buttons: 0, clientX: 100 });
    assert.deepEqual(previews, []);
    assert.deepEqual(commits, [100]);
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('异步收口可以等待当前拖动结束事件', async () => {
  const harness = createHarness();
  const finished: string[] = [];
  const session = createPaneResizeSession();

  try {
    session.begin(harness.startEvent(100, 40, 11), {
      kind: 'assistant',
      root: harness.root,
      initial: 520,
      resolve: (event) => event.clientX,
      preview: () => {},
    });

    const pending = waitForPaneResizeEnd().then(() => finished.push('resolved'));
    await Promise.resolve();
    assert.deepEqual(finished, [], '拖动未结束时异步收口不能执行');

    harness.dispatch('pointerup', { pointerId: 11, buttons: 0, clientX: 510 });
    await pending;
    assert.deepEqual(finished, ['resolved']);
    await waitForPaneResizeEnd();
  } finally {
    session.cancel();
    harness.restore();
  }
});

test('预览或提交抛错时仍清理全局状态并派发拖动结束事件', () => {
  const harness = createHarness();
  const endEvents: string[] = [];
  let onEndCalls = 0;
  harness.window.addEventListener(RESIZE_END_EVENT, () => endEvents.push(RESIZE_END_EVENT));
  const session = createPaneResizeSession();

  try {
    const endWithPreviewError = session.begin(harness.startEvent(100, 40, 21), {
      kind: 'reading',
      root: harness.root,
      initial: 100,
      resolve: (event) => event.clientX,
      preview: () => {
        throw new Error('preview failed');
      },
      commit: () => {},
    });
    assert.ok(endWithPreviewError);
    harness.dispatch('pointermove', { pointerId: 21, buttons: 1, clientX: 160 });
    assert.throws(() => endWithPreviewError(), /preview failed/);
    assert.equal(session.isActive(), false);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);
    assert.equal(harness.separator.hasPointerCapture(21), false);
    assert.deepEqual(endEvents, [RESIZE_END_EVENT]);

    const endWithCommitError = session.begin(harness.startEvent(100, 40, 22), {
      kind: 'assistant',
      root: harness.root,
      initial: 400,
      resolve: (event) => event.clientX,
      preview: () => {},
      commit: () => {
        throw new Error('commit failed');
      },
      onEnd: () => {
        onEndCalls += 1;
      },
    });
    assert.ok(endWithCommitError);
    harness.dispatch('pointermove', { pointerId: 22, buttons: 1, clientX: 180 });
    harness.flushFrames();
    assert.throws(() => endWithCommitError(), /commit failed/);
    assert.equal(session.isActive(), false);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);
    assert.equal(harness.separator.hasPointerCapture(22), false);
    assert.equal(onEndCalls, 1, 'session onEnd should still run after commit failure');
    assert.deepEqual(endEvents, [RESIZE_END_EVENT, RESIZE_END_EVENT]);

    let brokenCommitCalls = 0;
    const endEventsBeforeStartFailure = endEvents.length;
    assert.throws(
      () => session.begin(harness.startEvent(100, 40, 23), {
        kind: 'library',
        root: harness.root,
        initial: 280,
        resolve: (event) => event.clientX,
        onStart: () => {
          throw new Error('start failed');
        },
        preview: () => {},
        commit: () => {
          brokenCommitCalls += 1;
        },
      }),
      /start failed/,
    );
    assert.equal(session.isActive(), false);
    assert.equal(harness.body.classList.contains(RESIZING_BODY_CLASS), false);
    assert.equal(harness.root.getAttribute(PANE_RESIZING_ATTRIBUTE), null);
    assert.equal(harness.separator.hasPointerCapture(23), false);
    assert.equal(brokenCommitCalls, 0);
    assert.equal(endEvents.length, endEventsBeforeStartFailure);
  } finally {
    session.cancel();
    harness.restore();
  }
});
