import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

// 验证重解析覆盖层：BlockViewer 与翻译共享同一份状态，且保存后即使组件尚未
// 重渲染，同步读取也能拿到新文本（自动重译依赖这一点）。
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
  'Event',
  'CustomEvent',
  'getComputedStyle',
  'localStorage',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const harnessBundle = build({
  stdin: {
    contents: `
      import React from 'react';
      import { useBlockReparseOverrides } from './src/features/blocks/useBlockReparseOverrides.ts';
      export function Harness({ blocks, mineruPath, parsePath, pdfSource }) {
        const api = useBlockReparseOverrides({ blocks, mineruPath, parsePath, pdfSource });
        globalThis.__reparseApi = api;
        return null;
      }
    `,
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
  loader: { '.css': 'empty' },
  write: false,
  logLevel: 'silent',
});

async function loadHarness() {
  const bundle = await harnessBundle;
  const source = bundle.outputFiles[0].text;
  const module = { exports: {} as Record<string, unknown> };
  const evaluator = new Function('module', 'exports', 'require', source);
  evaluator(module, module.exports, require);
  return module.exports as { Harness: (props: Record<string, unknown>) => unknown };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const startedAt = Date.now();

  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('timed out waiting for reparse override state');
    }

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

const blocks = [
  {
    blockId: 'page-1-block-1',
    pageIndex: 0,
    blockIndex: 0,
    type: 'text' as const,
    content: 'Original OCR text',
  },
];
const pdfSource = { kind: 'local-path' as const, path: 'C:/papers/paper.pdf' };

interface ReparseApi {
  overrides: Record<string, string>;
  hiddenBlockIds: Set<string>;
  storageReady: boolean;
  storageError: string;
  getOverrideMarkdown: (blockId: string) => string | undefined;
  saveOverride: (blockId: string, markdown: string) => Promise<void>;
  deleteBlock: (blockId: string) => Promise<void>;
  restoreBlock: (blockId: string) => Promise<void>;
  restoreAll: () => Promise<void>;
}

// 桌面桥的内存替身：与后端 parseEditCommands 相同的读写契约。
const parseEditFiles = new Map<string, { version: number; updatedAt: string; blocks: Record<string, unknown> }>();
(dom.window as unknown as Record<string, unknown>).paperquay = {
  invoke: async (command: string, args: Record<string, unknown>) => {
    const parsePath = String(args.parsePath ?? '');
    if (command === 'read_parse_edits') {
      return parseEditFiles.get(parsePath) ?? { version: 1, updatedAt: '', blocks: {} };
    }
    if (command === 'write_parse_edits') {
      const blocks = args.blocks as Record<string, unknown>;
      const count = Object.keys(blocks).length;
      if (count === 0) parseEditFiles.delete(parsePath);
      else parseEditFiles.set(parsePath, { version: 1, updatedAt: new Date().toISOString(), blocks });
      return { saved: true, count };
    }
    throw new Error(`unexpected command: ${command}`);
  },
};

function currentApi(): ReparseApi {
  const api = (globalThis as unknown as { __reparseApi?: ReparseApi }).__reparseApi;
  assert.ok(api, 'harness did not publish the reparse API');
  return api;
}

test('parse edits persist per parse path and read synchronously right after save', async (t) => {
  window.localStorage.clear();
  parseEditFiles.clear();
  const { Harness } = await loadHarness();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let mounted = true;
  t.after(async () => {
    try {
      if (mounted) await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  await act(async () => {
    root.render(React.createElement(Harness, { blocks, mineruPath: 'C:/papers/paper.json', parsePath: 'C:/papers', pdfSource }));
  });
  await waitFor(() => currentApi().storageReady);

  assert.deepEqual(currentApi().overrides, {});
  assert.equal(currentApi().getOverrideMarkdown('page-1-block-1'), undefined);

  await act(async () => {
    await currentApi().saveOverride('page-1-block-1', '**Repaired** text');
  });

  // 同一事件内的同步读取必须拿到新值，自动重译才不会用回旧文本。
  assert.equal(currentApi().getOverrideMarkdown('page-1-block-1'), '**Repaired** text');
  assert.deepEqual(currentApi().overrides, { 'page-1-block-1': '**Repaired** text' });
  assert.deepEqual(Object.keys(parseEditFiles.get('C:/papers')?.blocks ?? {}), ['page-1-block-1']);

  await act(async () => {
    root.unmount();
    mounted = false;
  });

  // 重新挂载（等价于重新打开阅读页）时从持久化文件恢复同一份编辑。
  const secondContainer = document.createElement('div');
  document.body.appendChild(secondContainer);
  const secondRoot = createRoot(secondContainer);
  t.after(async () => {
    try {
      await act(async () => secondRoot.unmount());
    } finally {
      secondContainer.remove();
    }
  });

  await act(async () => {
    secondRoot.render(React.createElement(Harness, { blocks, mineruPath: 'C:/papers/paper.json', parsePath: 'C:/papers', pdfSource }));
  });
  await waitFor(() => currentApi().storageReady);

  assert.deepEqual(currentApi().overrides, { 'page-1-block-1': '**Repaired** text' });

  await act(async () => {
    await currentApi().deleteBlock('page-1-block-1');
  });

  assert.equal(currentApi().getOverrideMarkdown('page-1-block-1'), undefined);
  assert.deepEqual(currentApi().overrides, {});
  assert.deepEqual([...currentApi().hiddenBlockIds], ['page-1-block-1']);

  await act(async () => {
    await currentApi().restoreAll();
  });

  assert.deepEqual([...currentApi().hiddenBlockIds], []);
  assert.equal(parseEditFiles.has('C:/papers'), false);

});
