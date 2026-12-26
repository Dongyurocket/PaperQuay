import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { runAiRepairBatch } from '../src/features/blocks/aiRepairBatchRunner.ts';
import type { BlockReparseOverrideApi } from '../src/services/blockReparseOverrides.ts';
import type { PositionedMineruBlock } from '../src/types/reader.ts';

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
const React = require('react') as typeof import('react');
const { act } = React;
const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

interface MockEditRecord {
  hash: string;
  text?: string;
  deleted?: boolean;
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockStore = {
  diskByPath: new Map<string, Record<string, MockEditRecord>>(),
  readCalls: [] as string[],
  writeCalls: [] as Array<{ parsePath: string; blocks: Record<string, MockEditRecord> }>,
  eventLog: [] as string[],
  inFlightOps: 0,
  maxConcurrentOps: 0,
  writeDelayMs: 5,
  readDelayMs: 5,
  nextWriteGate: null as Deferred<void> | null,
  onWriteStart: null as ((parsePath: string) => void) | null,
};

(globalThis as unknown as { __useBlockReparseTestStore: typeof mockStore }).__useBlockReparseTestStore = mockStore;

const harnessBundle = build({
  stdin: {
    contents: `
      import React from 'react';
      import { useBlockReparseOverrides } from './src/features/blocks/useBlockReparseOverrides.ts';
      export { computeMineruBlockFingerprint } from './src/services/parseEdits.ts';
      export {
        applyPdfjsRepairPatchToBlocks,
        computeRepairBlockOrigHash,
        PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
      } from './src/shared/pdfjsBlockRepairCore.cjs';

      export function Harness({ blocks, mineruPath, parsePath }) {
        const api = useBlockReparseOverrides({ blocks, mineruPath, parsePath });
        globalThis.__useBlockReparseTestApi = api;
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
            const store = () => globalThis.__useBlockReparseTestStore;
            export async function readMineruParseEdits(parsePath) {
              const s = store();
              s.readCalls.push(parsePath);
              s.eventLog.push('read:start:' + parsePath);
              s.inFlightOps += 1;
              s.maxConcurrentOps = Math.max(s.maxConcurrentOps, s.inFlightOps);
              try {
                if (s.readDelayMs > 0) {
                  await new Promise((resolve) => setTimeout(resolve, s.readDelayMs));
                }
                const blocks = s.diskByPath.get(parsePath) ?? {};
                return { version: 1, updatedAt: '', blocks: structuredClone(blocks) };
              } finally {
                s.inFlightOps -= 1;
                s.eventLog.push('read:end:' + parsePath);
              }
            }
            export async function writeMineruParseEdits(parsePath, blocks) {
              const s = store();
              s.eventLog.push('write:start:' + parsePath);
              s.inFlightOps += 1;
              s.maxConcurrentOps = Math.max(s.maxConcurrentOps, s.inFlightOps);
              try {
                if (typeof s.onWriteStart === 'function') {
                  s.onWriteStart(parsePath);
                }
                if (s.nextWriteGate) {
                  const gate = s.nextWriteGate;
                  s.nextWriteGate = null;
                  await gate.promise;
                } else if (s.writeDelayMs > 0) {
                  await new Promise((resolve) => setTimeout(resolve, s.writeDelayMs));
                }
                const snapshot = structuredClone(blocks);
                s.diskByPath.set(parsePath, snapshot);
                s.writeCalls.push({ parsePath, blocks: snapshot });
                return { saved: true, count: Object.keys(snapshot).length, filePath: parsePath };
              } finally {
                s.inFlightOps -= 1;
                s.eventLog.push('write:end:' + parsePath);
              }
            }
          `,
        }));
      },
    },
  ],
});

interface HarnessModule {
  Harness: React.ComponentType<Record<string, unknown>>;
  computeMineruBlockFingerprint: (block: PositionedMineruBlock) => string;
  applyPdfjsRepairPatchToBlocks: (
    blocks: PositionedMineruBlock[],
    patch: { schemaVersion: number; blocks: Record<string, { origHash: string; spans: Record<string, string> }> },
  ) => PositionedMineruBlock[];
  computeRepairBlockOrigHash: (block: PositionedMineruBlock) => string;
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION: number;
}

let cachedHarness: Promise<HarnessModule> | null = null;

async function loadHarness(): Promise<HarnessModule> {
  if (!cachedHarness) {
    cachedHarness = harnessBundle.then((bundle) => {
      const mod = { exports: {} as Record<string, unknown> };
      new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
      return mod.exports as unknown as HarnessModule;
    });
  }
  return cachedHarness;
}

let actChain: Promise<void> = Promise.resolve();

function runAct(callback: () => void | Promise<void>): Promise<void> {
  const next = actChain.then(async () => {
    await act(async () => {
      await callback();
    });
  });
  actChain = next.catch(() => undefined);
  return next;
}

function currentApi(): BlockReparseOverrideApi {
  const api = (globalThis as unknown as { __useBlockReparseTestApi?: BlockReparseOverrideApi }).__useBlockReparseTestApi;
  assert.ok(api, 'useBlockReparseOverrides harness did not mount');
  return api;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('timed out waiting for useBlockReparseOverrides state');
    }
    await runAct(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function resetMockStore() {
  delete (globalThis as unknown as { __useBlockReparseTestApi?: BlockReparseOverrideApi }).__useBlockReparseTestApi;
  mockStore.diskByPath.clear();
  mockStore.readCalls = [];
  mockStore.writeCalls = [];
  mockStore.eventLog = [];
  mockStore.inFlightOps = 0;
  mockStore.maxConcurrentOps = 0;
  mockStore.writeDelayMs = 5;
  mockStore.readDelayMs = 5;
  mockStore.nextWriteGate = null;
  mockStore.onWriteStart = null;
  window.localStorage.clear();
}

function makeBlocks(count: number): PositionedMineruBlock[] {
  return Array.from({ length: count }, (_, idx) => ({
    blockId: `page-${Math.floor(idx / 2) + 1}-block-${(idx % 2) + 1}`,
    pageIndex: Math.floor(idx / 2),
    blockIndex: idx % 2,
    type: 'paragraph',
    content: { text: `Broken OCR \uFFFD block ${idx + 1}` },
    bbox: [50, 100 + idx * 40, 450, 130 + idx * 40],
    bboxCoordinateSystem: 'normalized-1000',
  }));
}

function cloneWithPdfjsPatch(
  harness: HarnessModule,
  blocks: PositionedMineruBlock[],
  patchRound: number,
): PositionedMineruBlock[] {
  const target = blocks[patchRound % blocks.length];
  return harness.applyPdfjsRepairPatchToBlocks(
    blocks.map((block) => ({ ...block })),
    {
      schemaVersion: harness.PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
      blocks: {
        [target.blockId]: {
          origHash: harness.computeRepairBlockOrigHash(target),
          spans: {
            'content.text': `PDF.js patched round ${patchRound} (${target.blockId})`,
          },
        },
      },
    },
  );
}

test('blocks array reference changing 4 times mid-batch-repair persists every batch with zero circuit-breaker errors and zero lost edits', async () => {
  resetMockStore();
  const harness = await loadHarness();
  const { Harness } = harness;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const initialBlocks = makeBlocks(6);
  const mineruPath = 'C:/cache/paper-a/content_list.json';
  const parsePath = 'C:/cache/paper-a';

  try {
    await runAct(() => {
      root.render(React.createElement(Harness, { blocks: initialBlocks, mineruPath, parsePath }));
    });
    await waitFor(() => currentApi().storageReady);
    assert.equal(mockStore.readCalls.length, 1);

    // 刻意保留初始 saveOverridesBatch 闭包并同步验证最新 API，确认两者都不受 blocks 引用刷新影响。
    const initialSaveBatch = currentApi().saveOverridesBatch;
    assert.ok(initialSaveBatch);

    let refreshCount = 0;
    let latestBlocks = initialBlocks;
    const refreshBlocks = async () => {
      refreshCount += 1;
      latestBlocks = cloneWithPdfjsPatch(harness, initialBlocks, refreshCount);
      await runAct(() => {
        root.render(React.createElement(Harness, { blocks: latestBlocks, mineruPath, parsePath }));
      });
      assert.equal(currentApi().storageReady, true, 'storageReady must remain true across blocks refreshes');
    };

    const result = await runAiRepairBatch({
      targets: initialBlocks,
      concurrency: 2,
      flushBatchSize: 2,
      flushIntervalMs: 60_000,
      repairBlock: async (block) => {
        // 模拟后台 triggerBackgroundPdfjsRepair 每隔若干块就替换一次 flatBlocks 数组引用。
        if (refreshCount < 4) {
          await refreshBlocks();
        }
        return `AI repaired ${block.blockId}`;
      },
      flushOverrides: async (entries) => {
        const payload = entries.map((entry) => ({
          blockId: entry.block.blockId,
          markdown: entry.reparsedText,
        }));
        const saveBatch = currentApi().saveOverridesBatch ?? initialSaveBatch;
        await runAct(async () => {
          await saveBatch(payload);
        });
      },
    });

    assert.equal(refreshCount, 4);
    assert.equal(result.abortedFatalReason, '');
    assert.equal(result.cancelled, false);
    assert.equal(result.failed.length, 0);
    assert.equal(result.succeeded.length, 6);
    assert.equal(mockStore.readCalls.length, 1, 'blocks refresh must not trigger disk re-reads');
    assert.equal(mockStore.writeCalls.length, 3, '6 blocks with flushBatchSize=2 should flush 3 times');

    const persisted = mockStore.diskByPath.get(parsePath) ?? {};
    assert.equal(Object.keys(persisted).length, 6);
    for (const block of initialBlocks) {
      const expectedText = `AI repaired ${block.blockId}`;
      assert.equal(persisted[block.blockId]?.text, expectedText);
      assert.equal(currentApi().overrides[block.blockId], expectedText);
      assert.equal(currentApi().getOverrideMarkdown(block.blockId), expectedText);
      const effective = currentApi().effectiveBlocks.find((item) => item.blockId === block.blockId);
      assert.equal(effective?.textOverride, expectedText);
    }
  } finally {
    await runAct(() => {
      root.unmount();
    });
    container.remove();
  }
});

test('progressive blocks arrival and content changes recompute resolveMineruBlockEdits without re-reading disk', async () => {
  resetMockStore();
  const harness = await loadHarness();
  const { Harness } = harness;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const blocks = makeBlocks(2);
  const parsePath = 'C:/cache/paper-progressive';
  const mineruPath = 'C:/cache/paper-progressive/content_list.json';

  mockStore.diskByPath.set(parsePath, {
    [blocks[0].blockId]: { hash: harness.computeMineruBlockFingerprint(blocks[0]), text: 'Saved edit 1' },
    [blocks[1].blockId]: { hash: harness.computeMineruBlockFingerprint(blocks[1]), text: 'Saved edit 2' },
  });

  try {
    // 先以空 blocks 挂载（模拟流式加载初期），验证加载完成后暂不标 stale 也不丢原始磁盘编辑。
    await runAct(() => {
      root.render(React.createElement(Harness, { blocks: [], mineruPath, parsePath }));
    });
    await waitFor(() => mockStore.eventLog.includes(`read:end:${parsePath}`));
    assert.equal(currentApi().storageReady, false);
    assert.equal(currentApi().staleCount, 0);
    assert.equal(currentApi().editCount, 0);

    // blocks 到达后立即可用，且不会二次读盘。
    await runAct(() => {
      root.render(React.createElement(Harness, { blocks, mineruPath, parsePath }));
    });
    assert.equal(currentApi().storageReady, true);
    assert.equal(currentApi().editCount, 2);
    assert.equal(currentApi().staleCount, 0);
    assert.equal(currentApi().overrides[blocks[0].blockId], 'Saved edit 1');
    assert.equal(currentApi().overrides[blocks[1].blockId], 'Saved edit 2');
    assert.equal(mockStore.readCalls.length, 1);

    // 若其中一块原始内容变化（指纹不匹配），仅该块变为 stale，其余编辑保留且不重读磁盘。
    const modifiedBlocks: PositionedMineruBlock[] = [
      { ...blocks[0], content: { text: 'Completely re-parsed OCR text' } },
      { ...blocks[1] },
    ];
    await runAct(() => {
      root.render(React.createElement(Harness, { blocks: modifiedBlocks, mineruPath, parsePath }));
    });
    assert.equal(currentApi().editCount, 1);
    assert.equal(currentApi().staleCount, 1);
    assert.equal(currentApi().overrides[blocks[0].blockId], undefined);
    assert.equal(currentApi().getOverrideMarkdown(blocks[0].blockId), undefined);
    assert.equal(currentApi().overrides[blocks[1].blockId], 'Saved edit 2');
    assert.equal(currentApi().getOverrideMarkdown(blocks[1].blockId), 'Saved edit 2');
    assert.equal(mockStore.readCalls.length, 1);
  } finally {
    await runAct(() => {
      root.unmount();
    });
    container.remove();
  }
});

test('scope-switch readMineruParseEdits serializes behind in-flight writes so saved overrides are never clobbered', async () => {
  resetMockStore();
  const { Harness } = await loadHarness();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const blocks = makeBlocks(2);
  const parsePath = 'C:/cache/paper-race';
  const mineruPathV1 = 'C:/cache/paper-race/v1/content_list.json';
  const mineruPathV2 = 'C:/cache/paper-race/v2/content_list.json';

  try {
    await runAct(() => {
      root.render(React.createElement(Harness, { blocks, mineruPath: mineruPathV1, parsePath }));
    });
    await waitFor(() => currentApi().storageReady);
    mockStore.eventLog = [];

    // 挂起一次正在进行中的写入，并在写入尚未落盘前切换 storageScope（同一 parsePath、不同 mineruPath）。
    const writeStarted = createDeferred<void>();
    const writeGate = createDeferred<void>();
    mockStore.nextWriteGate = writeGate;
    mockStore.onWriteStart = () => {
      writeStarted.resolve();
    };

    let pendingWrite: Promise<void>;
    await runAct(async () => {
      pendingWrite = currentApi().saveOverridesBatch!([
        { blockId: blocks[0].blockId, markdown: 'Saved before scope switch' },
      ]);
      await writeStarted.promise;
    });

    await runAct(() => {
      root.render(React.createElement(Harness, { blocks, mineruPath: mineruPathV2, parsePath }));
    });

    // 在写盘释放前，新 scope 触发的 readMineruParseEdits 必须排队等待，不能并发读旧盘。
    await runAct(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    assert.equal(
      mockStore.eventLog.some((entry) => entry.startsWith('read:start:')),
      false,
      'readMineruParseEdits must wait behind in-flight writeMineruParseEdits',
    );

    // 释放写盘门闸后，先完成写入，再执行读取，新 scope 必须完整读回刚刚保存的编辑。
    await runAct(async () => {
      writeGate.resolve();
      await pendingWrite;
    });
    await waitFor(() => currentApi().storageReady);

    assert.equal(mockStore.maxConcurrentOps, 1, 'disk reads and writes must never overlap');
    assert.deepEqual(mockStore.eventLog, [
      `write:start:${parsePath}`,
      `write:end:${parsePath}`,
      `read:start:${parsePath}`,
      `read:end:${parsePath}`,
    ]);
    assert.equal(currentApi().overrides[blocks[0].blockId], 'Saved before scope switch');
    assert.equal(currentApi().getOverrideMarkdown(blocks[0].blockId), 'Saved before scope switch');

    // 切换到另一份文档 parsePath 时，旧 scope 捕获且尚未开始的写入必须被安全拒绝。
    const staleScopeSave = currentApi().saveOverridesBatch!;
    await runAct(() => {
      root.render(React.createElement(Harness, {
        blocks,
        mineruPath: 'C:/cache/paper-other/content_list.json',
        parsePath: 'C:/cache/paper-other',
      }));
    });
    await runAct(async () => {
      await assert.rejects(
        () => staleScopeSave([{ blockId: blocks[1].blockId, markdown: 'Should be rejected' }]),
        /解析版本已变化或存储尚未就绪/,
      );
    });
    await waitFor(() => currentApi().storageReady);
    assert.equal(currentApi().overrides[blocks[1].blockId], undefined);
  } finally {
    await runAct(() => {
      root.unmount();
    });
    container.remove();
  }
});
