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

for (const name of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'localStorage']) {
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

interface WriteRecord {
  parsePath: string;
  blocks: Record<string, { hash: string; text?: string; deleted?: boolean }>;
}

const mockStore = {
  diskBlocks: {} as Record<string, { hash: string; text?: string; deleted?: boolean }>,
  writes: [] as WriteRecord[],
  inFlightWrites: 0,
  maxConcurrentWrites: 0,
  failNextWrite: false,
  writeDelayMs: 15,
};
(globalThis as unknown as { __parseEditMockStore: typeof mockStore }).__parseEditMockStore = mockStore;

const harnessBundle = build({
  stdin: {
    contents: `
      import React from 'react';
      import { useBlockReparseOverrides } from './src/features/blocks/useBlockReparseOverrides.ts';

      export function Harness({ blocks, mineruPath, parsePath }) {
        const api = useBlockReparseOverrides({ blocks, mineruPath, parsePath });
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
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'desktop-parse-edit-stub',
      setup(builder) {
        builder.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({
          path: 'desktop-stub',
          namespace: 'stub',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            const store = () => globalThis.__parseEditMockStore;
            export async function readMineruParseEdits() {
              return { version: 1, updatedAt: '', blocks: structuredClone(store().diskBlocks) };
            }
            export async function writeMineruParseEdits(parsePath, blocks) {
              const s = store();
              s.inFlightWrites += 1;
              s.maxConcurrentWrites = Math.max(s.maxConcurrentWrites, s.inFlightWrites);
              try {
                await new Promise((resolve) => setTimeout(resolve, s.writeDelayMs));
                if (s.failNextWrite) {
                  s.failNextWrite = false;
                  throw new Error('simulated disk write failure');
                }
                const snapshot = structuredClone(blocks);
                s.diskBlocks = snapshot;
                s.writes.push({ parsePath, blocks: snapshot });
                return { saved: true, count: Object.keys(snapshot).length, filePath: parsePath };
              } finally {
                s.inFlightWrites -= 1;
              }
            }
          `,
        }));
      },
    },
  ],
});

async function loadHarness() {
  const bundle = await harnessBundle;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports as { Harness: (props: Record<string, unknown>) => unknown };
}

interface ReparseApi {
  storageReady: boolean;
  overrides: Record<string, string>;
  saveOverride: (blockId: string, markdown: string) => Promise<void>;
  saveOverridesBatch: (entries: ReadonlyArray<{ blockId: string; markdown: string }>) => Promise<void>;
}

function currentApi(): ReparseApi {
  const api = (globalThis as unknown as { __reparseApi?: ReparseApi }).__reparseApi;
  assert.ok(api, 'reparse harness did not mount');
  return api;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('timed out waiting for useBlockReparseOverrides state');
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

const sampleBlocks = [
  { blockId: 'page-1-block-1', pageIndex: 0, blockIndex: 0, type: 'paragraph', content: { text: 'Block 1' } },
  { blockId: 'page-1-block-2', pageIndex: 0, blockIndex: 1, type: 'paragraph', content: { text: 'Block 2' } },
  { blockId: 'page-2-block-1', pageIndex: 1, blockIndex: 0, type: 'paragraph', content: { text: 'Block 3' } },
  { blockId: 'page-2-block-2', pageIndex: 1, blockIndex: 1, type: 'paragraph', content: { text: 'Block 4' } },
];

test('saveOverridesBatch writes atomically once and serializes concurrent writes without losing edits', async (t) => {
  mockStore.diskBlocks = {};
  mockStore.writes = [];
  mockStore.inFlightWrites = 0;
  mockStore.maxConcurrentWrites = 0;
  mockStore.failNextWrite = false;

  const { Harness } = await loadHarness();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  await act(async () => {
    root.render(React.createElement(Harness, {
      blocks: sampleBlocks,
      mineruPath: 'C:/cache/paper/content_list.json',
      parsePath: 'C:/cache/paper',
    }));
  });
  await waitFor(() => currentApi().storageReady);

  // 1) 单次批量保存 2 块，只触发 1 次落盘。
  await act(async () => {
    await currentApi().saveOverridesBatch([
      { blockId: 'page-1-block-1', markdown: 'Repaired 1' },
      { blockId: 'page-1-block-2', markdown: 'Repaired 2' },
    ]);
  });
  assert.equal(mockStore.writes.length, 1);
  assert.equal(currentApi().overrides['page-1-block-1'], 'Repaired 1');
  assert.equal(currentApi().overrides['page-1-block-2'], 'Repaired 2');

  // 2) 并发调用 saveOverride 与 saveOverridesBatch，必须严格串行且不丢失任何块。
  await act(async () => {
    await Promise.all([
      currentApi().saveOverride('page-2-block-1', 'Repaired 3'),
      currentApi().saveOverridesBatch([{ blockId: 'page-2-block-2', markdown: 'Repaired 4' }]),
    ]);
  });

  assert.equal(mockStore.maxConcurrentWrites, 1);
  assert.equal(Object.keys(mockStore.diskBlocks).length, 4);
  assert.equal(currentApi().overrides['page-1-block-1'], 'Repaired 1');
  assert.equal(currentApi().overrides['page-1-block-2'], 'Repaired 2');
  assert.equal(currentApi().overrides['page-2-block-1'], 'Repaired 3');
  assert.equal(currentApi().overrides['page-2-block-2'], 'Repaired 4');

  // 3) 写盘失败不得污染内存态，且写队列在失败后应能继续恢复后续保存。
  mockStore.failNextWrite = true;
  await assert.rejects(
    async () => {
      await act(async () => {
        await currentApi().saveOverride('page-1-block-1', 'Should not stick');
      });
    },
    /simulated disk write failure/,
  );
  assert.equal(currentApi().overrides['page-1-block-1'], 'Repaired 1');

  await act(async () => {
    await currentApi().saveOverride('page-1-block-1', 'Recovered 1');
  });
  assert.equal(currentApi().overrides['page-1-block-1'], 'Recovered 1');

});
