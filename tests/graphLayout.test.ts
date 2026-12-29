import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  GRAPH_LAYOUT_WORKER_PROTOCOL,
  buildDeterministic2DFallbackPositions,
  buildFcoseLayoutOptions,
  isDegenerateGraphLayout,
  isDegenerateGraphTopologyLayout,
  normalizeLayoutPositions,
  packDisconnectedComponents,
  parseLayoutWorkerResponse,
  positionsToMap,
  resolveGraphUpdateLayoutStrategy,
  resolveLayoutBudget,
} from '../src/features/graph/graphLayoutMessages.ts';
import {
  createGraphLayoutClient,
  type LayoutWorkerLike,
} from '../src/features/graph/graphLayoutRunner.ts';
import {
  formatGraphSamplingSummary,
  readSnapshotMetadata,
} from '../src/features/graph/knowledgeGraphMeta.ts';
import type { GraphLayoutRequestPayload } from '../src/features/graph/graphLayoutMessages.ts';

function createFakeWorker() {
  const messages: unknown[] = [];
  const worker = {
    messages,
    terminated: false,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as ((event: unknown) => void) | null,
    postMessage(message: unknown) {
      messages.push(message);
    },
    terminate() {
      worker.terminated = true;
    },
    respond(data: unknown) {
      worker.onmessage?.({ data });
    },
    fail(error: unknown) {
      worker.onerror?.(error);
    },
  };
  return worker;
}

test('layout budget keeps proof/2500 for small graphs and scales down iterations', () => {
  assert.deepEqual(resolveLayoutBudget(0), { quality: 'proof', numIter: 2500 });
  assert.deepEqual(resolveLayoutBudget(45), { quality: 'proof', numIter: 2500 });
  assert.deepEqual(resolveLayoutBudget(500), { quality: 'proof', numIter: 2500 });
  assert.deepEqual(resolveLayoutBudget(501), { quality: 'default', numIter: 1200 });
  assert.deepEqual(resolveLayoutBudget(1500), { quality: 'default', numIter: 1200 });
  assert.deepEqual(resolveLayoutBudget(1501), { quality: 'default', numIter: 600 });
  assert.deepEqual(resolveLayoutBudget(3000), { quality: 'default', numIter: 600 });
  assert.deepEqual(resolveLayoutBudget(3001), { quality: 'default', numIter: 300 });
  assert.deepEqual(resolveLayoutBudget(7000), { quality: 'default', numIter: 300 });
  assert.deepEqual(resolveLayoutBudget(7001), { quality: 'default', numIter: 120 });
  assert.deepEqual(resolveLayoutBudget(10000), { quality: 'default', numIter: 120 });

  // Deterministic and monotonically cheaper as the graph grows.
  let previous = Number.POSITIVE_INFINITY;
  for (const count of [10, 500, 501, 1500, 1501, 3000, 3001, 7000, 7001, 10000, 100000]) {
    const first = resolveLayoutBudget(count);
    assert.deepEqual(resolveLayoutBudget(count), first);
    assert.ok(first.numIter <= previous, `numIter must not grow at ${count}`);
    previous = first.numIter;
  }
});

test('fcose options are headless-safe and keep the historical layout parameters', () => {
  const small = buildFcoseLayoutOptions(45);
  assert.equal(small.name, 'fcose');
  assert.equal(small.quality, 'proof');
  assert.equal(small.numIter, 2500);
  // 0.4.43：全量布局必须让 fcose 做谱初始化，否则 pure-incremental 会退化成一条直线。
  assert.equal(small.randomize, true);
  assert.equal(small.animate, false);
  assert.equal(small.fit, false);
  assert.equal(small.padding, 36);
  assert.equal(small.nodeRepulsion, 40000);
  assert.equal(small.idealEdgeLength, 180);
  assert.equal(small.edgeElasticity, 0.2);
  assert.equal(small.gravity, 0.3);
  assert.equal(small.packComponents, true);
  assert.equal(small.tile, true);
  assert.equal(small.nodeDimensionsIncludeLabels, true);
  assert.equal(small.uniformNodeDimensions, false);

  const large = buildFcoseLayoutOptions(10000);
  assert.equal(large.quality, 'default');
  assert.equal(large.numIter, 120);
});

test('layout positions are validated, deduplicated and mapped deterministically', () => {
  assert.equal(normalizeLayoutPositions(null), null);
  assert.equal(normalizeLayoutPositions({}), null);

  const positions = normalizeLayoutPositions([
    { id: 'a', x: 1, y: 2 },
    { id: '', x: 9, y: 9 },
    { id: 'b', x: Number.NaN, y: 3 },
    { id: 'c', x: 4, y: Number.POSITIVE_INFINITY },
    null,
    { id: 'd', x: '5', y: '6' },
    { id: 'a', x: 7, y: 8 },
  ]);
  assert.deepEqual(positions, [
    { id: 'a', x: 7, y: 8 },
    { id: 'd', x: 5, y: 6 },
  ]);

  const map = positionsToMap(positions ?? []);
  assert.deepEqual(map.get('a'), { x: 7, y: 8 });
  assert.equal(map.get('missing'), undefined);
});

test('worker responses are parsed strictly', () => {
  assert.equal(parseLayoutWorkerResponse(null), null);
  assert.equal(parseLayoutWorkerResponse({ id: 1, protocol: 999, ok: true, positions: [] }), null);
  assert.equal(parseLayoutWorkerResponse({ id: 0, protocol: GRAPH_LAYOUT_WORKER_PROTOCOL, ok: true, positions: [] }), null);
  assert.deepEqual(
    parseLayoutWorkerResponse({
      id: 3,
      protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
      ok: true,
      positions: [{ id: 'a', x: 1, y: 2 }],
    }),
    { id: 3, ok: true, positions: [{ id: 'a', x: 1, y: 2 }] },
  );
  assert.equal(
    parseLayoutWorkerResponse({
      id: 4,
      protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
      ok: true,
      positions: 'nope',
    }),
    null,
  );
  assert.deepEqual(
    parseLayoutWorkerResponse({
      id: 5,
      protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
      ok: false,
      error: '',
    }),
    { id: 5, ok: false, error: 'Graph layout worker failed' },
  );
});

test('layout client posts requests to the worker and resolves correlated positions', async () => {
  const worker = createFakeWorker();
  const fallbackCalls: GraphLayoutRequestPayload[] = [];
  const client = createGraphLayoutClient({
    createWorker: () => worker as unknown as LayoutWorkerLike,
    runFallback: (request) => {
      fallbackCalls.push(request);
      return [{ id: 'fallback', x: 0, y: 0 }];
    },
  });

  const first = client.requestLayout([{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }]);
  const second = client.requestLayout([{ id: 'c' }], []);

  assert.equal(worker.messages.length, 2);
  const [firstMessage, secondMessage] = worker.messages as Array<{
    id: number;
    protocol: number;
    request: GraphLayoutRequestPayload;
  }>;
  assert.equal(firstMessage.protocol, GRAPH_LAYOUT_WORKER_PROTOCOL);
  assert.equal(firstMessage.request.options.name, 'fcose');
  assert.equal(firstMessage.request.nodes.length, 2);
  assert.equal(firstMessage.request.edges.length, 1);
  assert.notEqual(firstMessage.id, secondMessage.id);

  // Answer out of order to prove id correlation.
  worker.respond({
    id: secondMessage.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: true,
    positions: [{ id: 'c', x: 30, y: 40 }],
  });
  worker.respond({
    id: firstMessage.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: true,
    positions: [{ id: 'a', x: 1, y: 2 }, { id: 'b', x: 3, y: 4 }],
  });

  assert.deepEqual(await first, [{ id: 'a', x: 1, y: 2 }, { id: 'b', x: 3, y: 4 }]);
  assert.deepEqual(await second, [{ id: 'c', x: 30, y: 40 }]);
  assert.equal(fallbackCalls.length, 0);
  client.dispose();
});

test('layout client falls back when no worker exists, on worker errors, and on failure payloads', async () => {
  const noWorkerCalls: GraphLayoutRequestPayload[] = [];
  const noWorkerClient = createGraphLayoutClient({
    createWorker: () => null,
    runFallback: (request) => {
      noWorkerCalls.push(request);
      return [{ id: 'a', x: 1, y: 1 }];
    },
  });
  assert.deepEqual(await noWorkerClient.requestLayout([{ id: 'a' }], []), [{ id: 'a', x: 1, y: 1 }]);
  assert.equal(noWorkerCalls.length, 1);
  noWorkerClient.dispose();

  const failingWorker = createFakeWorker();
  let fallbackCount = 0;
  const errorClient = createGraphLayoutClient({
    createWorker: () => failingWorker as unknown as LayoutWorkerLike,
    runFallback: () => {
      fallbackCount += 1;
      return [{ id: 'a', x: 2, y: 2 }];
    },
  });

  const pending = errorClient.requestLayout([{ id: 'a' }], []);
  const message = failingWorker.messages[0] as { id: number };
  failingWorker.respond({
    id: message.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: false,
    error: 'boom',
  });
  assert.deepEqual(await pending, [{ id: 'a', x: 2, y: 2 }]);
  assert.equal(fallbackCount, 1);

  const pendingError = errorClient.requestLayout([{ id: 'a' }], []);
  failingWorker.fail(new Error('worker crashed'));
  assert.deepEqual(await pendingError, [{ id: 'a', x: 2, y: 2 }]);
  assert.equal(fallbackCount, 2);
  assert.equal(failingWorker.terminated, true);
  errorClient.dispose();
});

test('layout client rejects when the fallback itself fails and dispose cancels pending work', async () => {
  const worker = createFakeWorker();
  const client = createGraphLayoutClient({
    createWorker: () => worker as unknown as LayoutWorkerLike,
    runFallback: () => {
      throw new Error('fallback failed');
    },
  });

  const pending = client.requestLayout([{ id: 'a' }], []);
  const message = worker.messages[0] as { id: number };
  worker.respond({
    id: message.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: false,
    error: 'worker said no',
  });
  await assert.rejects(pending, /fallback failed/);

  const pendingDispose = client.requestLayout([{ id: 'b' }], []);
  client.dispose();
  await assert.rejects(pendingDispose, /disposed/);
  assert.equal(worker.terminated, true);
  await assert.rejects(client.requestLayout([{ id: 'c' }], []), /disposed/);
});

test('layout worker timeout terminates worker and recovers through fallback', async () => {
  const workers = [createFakeWorker(), createFakeWorker()];
  let created = 0;
  const client = createGraphLayoutClient({
    timeoutMs: 5,
    createWorker: () => workers[created++] as unknown as LayoutWorkerLike,
    runFallback: () => [{ id: 'recovered', x: 7, y: 9 }],
  });
  assert.deepEqual(await client.requestLayout([{ id: 'a' }], []), [{ id: 'recovered', x: 7, y: 9 }]);
  assert.equal(workers[0].terminated, true);
  assert.deepEqual(await client.requestLayout([{ id: 'b' }], []), [{ id: 'recovered', x: 7, y: 9 }]);
  assert.equal(created, 2);
  client.dispose();
});

test('a null worker creation is retried on the next request', async () => {
  const worker = createFakeWorker();
  let created = 0;
  let fallbacks = 0;
  const client = createGraphLayoutClient({
    createWorker: () => {
      created += 1;
      return created === 1 ? null : worker as unknown as LayoutWorkerLike;
    },
    runFallback: () => {
      fallbacks += 1;
      return [{ id: 'fallback', x: 1, y: 2 }];
    },
  });

  assert.deepEqual(await client.requestLayout([{ id: 'a' }], []), [{ id: 'fallback', x: 1, y: 2 }]);
  assert.equal(created, 1);
  assert.equal(fallbacks, 1);

  const pending = client.requestLayout([{ id: 'b' }], []);
  assert.equal(created, 2, 'the next request must retry worker creation after null');
  const message = worker.messages[0] as { id: number };
  worker.respond({
    id: message.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: true,
    positions: [{ id: 'b', x: 3, y: 4 }],
  });
  assert.deepEqual(await pending, [{ id: 'b', x: 3, y: 4 }]);
  client.dispose();
});

test('a late onerror from a replaced worker does not terminate the new worker', async () => {
  const workers = [createFakeWorker(), createFakeWorker()];
  let created = 0;
  const client = createGraphLayoutClient({
    timeoutMs: 5,
    createWorker: () => workers[created++] as unknown as LayoutWorkerLike,
    runFallback: () => [{ id: 'recovered', x: 7, y: 9 }],
  });

  // 第一个 worker 超时被替换。
  assert.deepEqual(await client.requestLayout([{ id: 'a' }], []), [{ id: 'recovered', x: 7, y: 9 }]);
  assert.equal(workers[0].terminated, true);

  // 第二个 worker 上的在途请求不能被旧 worker 的迟到 onerror 打断。
  const pending = client.requestLayout([{ id: 'b' }], []);
  assert.equal(created, 2);
  workers[0].fail(new Error('late error from the replaced worker'));
  assert.equal(workers[1].terminated, false, 'the new worker must survive a stale onerror');

  const message = workers[1].messages[0] as { id: number };
  workers[1].respond({
    id: message.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: true,
    positions: [{ id: 'b', x: 5, y: 6 }],
  });
  assert.deepEqual(await pending, [{ id: 'b', x: 5, y: 6 }]);
  client.dispose();
});

test('snapshot metadata is read defensively and formatted for both locales', () => {
  assert.equal(readSnapshotMetadata({ nodes: [], edges: [], generatedAt: 0 }), null);

  const metadata = readSnapshotMetadata({
    nodes: [],
    edges: [],
    generatedAt: 0,
    metadata: {
      sampled: true,
      truncated: true,
      nodeLimit: 10000,
      edgeLimitPerNode: 250,
      totalNodes: 12000,
      returnedNodes: 10000,
      totalEdges: 30000,
      returnedEdges: 25000,
    },
  });
  assert.deepEqual(metadata, {
    sampled: true,
    truncated: true,
    nodeLimit: 10000,
    edgeLimitPerNode: 250,
    totalNodes: 12000,
    returnedNodes: 10000,
    totalEdges: 30000,
    returnedEdges: 25000,
  });
  assert.equal(formatGraphSamplingSummary(metadata, 'en'), 'Sampled 10000/12000 nodes');
  assert.equal(formatGraphSamplingSummary(metadata, 'zh'), '已抽样 10000/12000 个节点');
  assert.equal(formatGraphSamplingSummary(null), '');

  const edgeOnly = { ...metadata!, sampled: false, returnedNodes: 12000, returnedEdges: 25000, totalEdges: 30000 };
  assert.equal(formatGraphSamplingSummary(edgeOnly, 'en'), 'Trimmed 25000/30000 edges');
  assert.equal(formatGraphSamplingSummary(edgeOnly, 'zh'), '已裁剪 25000/30000 条关系');
});

test('fcose stays behind a dynamic import in the main-thread fallback', () => {
  const source = readFileSync(path.resolve('src/features/graph/graphLayoutFallback.ts'), 'utf8');

  // 主线程回退是 fcose 唯一的非 Worker 入口；改成静态 import 会把 fcose
  // 并进 KnowledgeGraphWorkspace chunk，打开图谱就多下载约 500KB。
  // 产物级守卫见 tests/initialChunks.test.mjs。
  assert.match(source, /import\(\s*['"]cytoscape-fcose['"]\s*\)/);
  assert.match(source, /import\(\s*['"]cytoscape['"]\s*\)/);
  assert.doesNotMatch(source, /from\s+['"](?:cytoscape-fcose|cose-base|layout-base)['"]/);
  assert.doesNotMatch(source, /^\s*import\s+[\w$]+\s+from\s+['"]cytoscape['"]/m);
});

test('disconnected layout components are shelf-packed without overlap', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const edges = [{ source: 'a', target: 'b' }, { source: 'c', target: 'd' }];
  const positions = [
    { id: 'a', x: 0, y: 0 },
    { id: 'b', x: 100, y: 0 },
    { id: 'c', x: 0, y: 0 },
    { id: 'd', x: 100, y: 0 },
  ];

  const packed = packDisconnectedComponents(nodes, edges, positions, { gap: 60 });
  assert.equal(packed.length, 4);
  const byId = new Map(packed.map((position) => [position.id, position]));
  const left = [byId.get('a')!, byId.get('b')!];
  const right = [byId.get('c')!, byId.get('d')!];
  const leftBox = {
    minX: Math.min(...left.map((item) => item.x)),
    maxX: Math.max(...left.map((item) => item.x)),
  };
  const rightBox = {
    minX: Math.min(...right.map((item) => item.x)),
    maxX: Math.max(...right.map((item) => item.x)),
  };

  assert.ok(
    leftBox.maxX + 60 <= rightBox.minX || rightBox.maxX + 60 <= leftBox.minX,
    'packed components must keep at least the configured gap',
  );

  const single = packDisconnectedComponents([{ id: 'a' }], [], [{ id: 'a', x: 4, y: 5 }]);
  assert.deepEqual(single, [{ id: 'a', x: 4, y: 5 }]);
});

test('force settings clamp and map to per-type fcose inputs', async () => {
  const {
    DEFAULT_GRAPH_FORCES,
    normalizeGraphForces,
    resolveIdealEdgeLength,
    resolveNodeRepulsion,
    resolveEdgeElasticity,
  } = await import('../src/features/graph/graphLayoutMessages.ts');

  assert.deepEqual(normalizeGraphForces({ gravity: 9, repulsion: -1, edgeLength: 1000 }), {
    gravity: 1,
    repulsion: 0,
    edgeLength: 500,
  });
  assert.deepEqual(normalizeGraphForces(null), DEFAULT_GRAPH_FORCES);

  assert.equal(resolveNodeRepulsion(DEFAULT_GRAPH_FORCES, 'paper'), 40000);
  assert.equal(resolveNodeRepulsion(DEFAULT_GRAPH_FORCES, 'tag'), 120000);
  assert.equal(resolveNodeRepulsion(DEFAULT_GRAPH_FORCES, 'category'), 120000);
  assert.equal(resolveNodeRepulsion(DEFAULT_GRAPH_FORCES, 'note'), 30000);
  assert.ok(Math.abs(resolveIdealEdgeLength(DEFAULT_GRAPH_FORCES, 'related_by_embedding') - 110) < 1e-9);
  assert.ok(Math.abs(resolveIdealEdgeLength(DEFAULT_GRAPH_FORCES, 'paper_cites_paper') - 140) < 1e-9);
  assert.ok(Math.abs(resolveIdealEdgeLength(DEFAULT_GRAPH_FORCES, 'paper_category') - 220) < 1e-9);
  assert.ok(Math.abs(resolveIdealEdgeLength(DEFAULT_GRAPH_FORCES, 'note_paper') - 180) < 1e-9);
  assert.equal(resolveEdgeElasticity('paper_category'), 0.08);
  assert.equal(resolveEdgeElasticity('related_by_embedding'), 0.16);
});

test('incremental layouts cap iterations and can skip component packing', () => {
  const incremental = buildFcoseLayoutOptions(10000, null, { incremental: true, packComponents: false });
  assert.equal(incremental.numIter, 120);
  // 增量刷新保留 randomize:false，已有节点不被整体重排。
  assert.equal(incremental.randomize, false);
  assert.equal(incremental.packComponents, false);
  assert.equal(incremental.tile, false);

  const normal = buildFcoseLayoutOptions(10000);
  assert.equal(normal.numIter, 120);
  const medium = buildFcoseLayoutOptions(2000, null, { incremental: true });
  assert.equal(medium.numIter, 600);
});

test('layout requests preserve node type/size/degree and edge type/weight', async () => {
  const worker = createFakeWorker();
  const client = createGraphLayoutClient({
    createWorker: () => worker as unknown as LayoutWorkerLike,
    runFallback: () => [],
  });

  const pending = client.requestLayout(
    [{ id: 'paper:a', type: 'paper', size: 42, degree: 7, x: 1, y: 2 }],
    [{ source: 'paper:a', target: 'paper:b', type: 'related_by_embedding', weight: 0.8 }],
    { forces: { gravity: 0.4, repulsion: 12, edgeLength: 200 }, packComponents: false, incremental: true },
  );

  const [message] = worker.messages as Array<{ id: number; request: GraphLayoutRequestPayload }>;
  worker.respond({ id: message.id, protocol: GRAPH_LAYOUT_WORKER_PROTOCOL, ok: true, positions: [] });
  await pending;
  client.dispose();
  assert.deepEqual(message.request.nodes[0], {
    id: 'paper:a', type: 'paper', size: 42, degree: 7, x: 1, y: 2,
  });
  assert.deepEqual(message.request.edges[0], {
    source: 'paper:a', target: 'paper:b', type: 'related_by_embedding', weight: 0.8,
  });
  assert.equal(message.request.options.forces?.repulsion, 12);
  assert.equal(message.request.options.packComponents, false);
  assert.equal(message.request.options.numIter, 600);
});

test('BFS radial levels place focus node at center and cleanupLegacyGraphPositions clears v1 and v2 caches', async () => {
  const {
    GRAPH_POSITIONS_STORAGE_KEY,
    computeBfsRadialLevels,
    cleanupLegacyGraphPositions,
    LEGACY_GRAPH_POSITIONS_STORAGE_KEY,
    LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY,
  } = await import('../src/features/graph/graphLayout.ts');

  assert.equal(GRAPH_POSITIONS_STORAGE_KEY, 'paperquay-graph-positions-v3');

  const levels = computeBfsRadialLevels(
    ['center', 'hop1', 'hop2', 'isolated'],
    [
      { source: 'center', target: 'hop1' },
      { source: 'hop1', target: 'hop2' },
    ],
    'center',
  );
  // Concentric layout places higher level numbers at inner rings: center > hop1 > hop2 >= isolated
  assert.ok((levels.get('center') ?? -1) > (levels.get('hop1') ?? -1));
  assert.ok((levels.get('hop1') ?? -1) > (levels.get('hop2') ?? -1));
  assert.equal(levels.get('isolated'), 0);

  const storageMap = new Map<string, string>([
    [LEGACY_GRAPH_POSITIONS_STORAGE_KEY, '{"paper:a":{"x":1,"y":2}}'],
    [LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY, '{"sig-v2":{"paper:a":{"x":1,"y":1}}}'],
    [GRAPH_POSITIONS_STORAGE_KEY, '{"sig-v3":{"paper:a":{"x":1,"y":2}}}'],
  ]);
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = {
    removeItem(key: string) { storageMap.delete(key); },
    getItem(key: string) { return storageMap.get(key) ?? null; },
    setItem(key: string, val: string) { storageMap.set(key, val); },
  };
  try {
    cleanupLegacyGraphPositions();
    assert.equal(storageMap.has(LEGACY_GRAPH_POSITIONS_STORAGE_KEY), false);
    assert.equal(storageMap.has(LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY), false);
    assert.equal(storageMap.has(GRAPH_POSITIONS_STORAGE_KEY), true);
  } finally {
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  }
});

function withMockLocalStorage(
  initialEntries: Array<[string, string]>,
  run: (storageMap: Map<string, string>) => Promise<void> | void,
) {
  const storageMap = new Map<string, string>(initialEntries);
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = {
    removeItem(key: string) { storageMap.delete(key); },
    getItem(key: string) { return storageMap.get(key) ?? null; },
    setItem(key: string, val: string) { storageMap.set(key, val); },
  };
  const restore = () => {
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  };
  try {
    const maybePromise = run(storageMap);
    if (maybePromise && typeof (maybePromise as Promise<void>).finally === 'function') {
      return (maybePromise as Promise<void>).finally(restore);
    }
    restore();
    return undefined;
  } catch (error) {
    restore();
    throw error;
  }
}

test('isDegenerateGraphLayout detects collinear/collapsed layouts and exempts graphs with fewer than 4 nodes', () => {
  // < 4 nodes are exempt even if collinear.
  assert.equal(isDegenerateGraphLayout([]), false);
  assert.equal(isDegenerateGraphLayout([{ x: 0, y: 0 }]), false);
  assert.equal(isDegenerateGraphLayout([{ x: 0, y: 0 }, { x: 10, y: 10 }]), false);
  assert.equal(isDegenerateGraphLayout([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 20 }]), false);

  // 45-degree diagonal (y === x)
  const diagonal = Array.from({ length: 26 }, (_, i) => ({ x: i * 18, y: i * 18 }));
  assert.equal(isDegenerateGraphLayout(diagonal), true);

  // Horizontal & vertical lines
  const horizontal = Array.from({ length: 8 }, (_, i) => ({ x: i * 30, y: 42 }));
  const vertical = Array.from({ length: 8 }, (_, i) => ({ x: -15, y: i * 25 }));
  assert.equal(isDegenerateGraphLayout(horizontal), true);
  assert.equal(isDegenerateGraphLayout(vertical), true);

  // Collapsed point (major < 1e-3)
  const collapsed = Array.from({ length: 6 }, () => ({ x: 50, y: 50 }));
  assert.equal(isDegenerateGraphLayout(collapsed), true);

  // Nearly collinear (minor / major < 0.05)
  const nearLine = Array.from({ length: 10 }, (_, i) => ({ x: i * 100, y: i * 100 + (i % 2 === 0 ? 1 : -1) }));
  assert.equal(isDegenerateGraphLayout(nearLine), true);

  // Non-finite coordinates
  assert.equal(
    isDegenerateGraphLayout([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
      { x: Number.NaN, y: 100 },
    ]),
    true,
  );

  // Healthy 2D layouts
  const square = [
    { x: 0, y: 0 },
    { x: 120, y: 0 },
    { x: 0, y: 120 },
    { x: 120, y: 120 },
  ];
  assert.equal(isDegenerateGraphLayout(square), false);

  const circle = Array.from({ length: 16 }, (_, i) => ({
    x: Math.cos((i / 16) * Math.PI * 2) * 200,
    y: Math.sin((i / 16) * Math.PI * 2) * 140,
  }));
  assert.equal(isDegenerateGraphLayout(circle), false);
});

test('persistGraphPositions refuses degenerate coordinates and accepts healthy 2D coordinates', async () => {
  const { default: cytoscape } = await import('cytoscape');
  const {
    GRAPH_POSITIONS_STORAGE_KEY,
    persistGraphPositions,
    readStoredGraphPositions,
  } = await import('../src/features/graph/graphLayout.ts');

  const degenerateCy = cytoscape({
    headless: true,
    layout: { name: 'preset' },
    elements: Array.from({ length: 6 }, (_, i) => ({
      data: { id: `d${i}` },
      position: { x: i * 40, y: i * 40 },
    })),
  });
  const healthyCy = cytoscape({
    headless: true,
    layout: { name: 'preset' },
    elements: [
      { data: { id: 'h0' }, position: { x: 0, y: 0 } },
      { data: { id: 'h1' }, position: { x: 150, y: 10 } },
      { data: { id: 'h2' }, position: { x: 20, y: 160 } },
      { data: { id: 'h3' }, position: { x: 170, y: 150 } },
    ],
  });

  try {
    withMockLocalStorage([], (storageMap) => {
      persistGraphPositions(degenerateCy, 'sig-degenerate');
      assert.equal(storageMap.has(GRAPH_POSITIONS_STORAGE_KEY), false, 'degenerate layout must not be written');

      persistGraphPositions(healthyCy, 'sig-healthy');
      assert.equal(storageMap.has(GRAPH_POSITIONS_STORAGE_KEY), true);
      const loaded = readStoredGraphPositions('sig-healthy');
      assert.equal(loaded.size, 4);
      assert.deepEqual(loaded.get('h3'), { x: 170, y: 150 });

      // Attempting to persist degenerate layout under a new signature must not overwrite or add to storage.
      persistGraphPositions(degenerateCy, 'sig-degenerate-2');
      const storedObj = JSON.parse(storageMap.get(GRAPH_POSITIONS_STORAGE_KEY) || '{}') as Record<string, unknown>;
      assert.deepEqual(Object.keys(storedObj), ['sig-healthy']);
    });
  } finally {
    degenerateCy.destroy();
    healthyCy.destroy();
  }
});

test('readStoredGraphPositions self-heals poisoned entries while preserving valid signatures', async () => {
  const {
    GRAPH_POSITIONS_STORAGE_KEY,
    readStoredGraphPositions,
  } = await import('../src/features/graph/graphLayout.ts');

  const initialCache = {
    'sig-poisoned': {
      p0: { x: 10, y: 10 },
      p1: { x: 25, y: 25 },
      p2: { x: 40, y: 40 },
      p3: { x: 55, y: 55 },
      p4: { x: 70, y: 70 },
    },
    'sig-valid': {
      v0: { x: 0, y: 0 },
      v1: { x: 200, y: 0 },
      v2: { x: 0, y: 180 },
      v3: { x: 210, y: 190 },
    },
  };

  withMockLocalStorage(
    [[GRAPH_POSITIONS_STORAGE_KEY, JSON.stringify(initialCache)]],
    (storageMap) => {
      const poisoned = readStoredGraphPositions('sig-poisoned');
      assert.equal(poisoned.size, 0, 'poisoned signature must return empty Map');

      const afterHeal = JSON.parse(storageMap.get(GRAPH_POSITIONS_STORAGE_KEY) || '{}') as Record<string, unknown>;
      assert.equal('sig-poisoned' in afterHeal, false, 'poisoned entry must be deleted from localStorage');
      assert.equal('sig-valid' in afterHeal, true, 'other valid entries must remain intact');

      const valid = readStoredGraphPositions('sig-valid');
      assert.equal(valid.size, 4);
      assert.deepEqual(valid.get('v2'), { x: 0, y: 180 });
    },
  );
});

test('runGraphLayout automatically retries with incremental:false when incremental output is degenerate', async () => {
  const { default: cytoscape } = await import('cytoscape');
  const {
    GRAPH_POSITIONS_STORAGE_KEY,
    runGraphLayout,
    readStoredGraphPositions,
  } = await import('../src/features/graph/graphLayout.ts');

  const cy = cytoscape({
    headless: true,
    layout: { name: 'preset' },
    elements: [
      { data: { id: 'n0', type: 'paper', size: 28, degree: 2 }, position: { x: 10, y: 10 } },
      { data: { id: 'n1', type: 'paper', size: 28, degree: 2 }, position: { x: 20, y: 20 } },
      { data: { id: 'n2', type: 'paper', size: 28, degree: 2 }, position: { x: 30, y: 30 } },
      { data: { id: 'n3', type: 'paper', size: 28, degree: 2 }, position: { x: 40, y: 40 } },
      { data: { id: 'e0', source: 'n0', target: 'n1', type: 'related_by_embedding', weight: 0.8 } },
    ],
  });

  const calls: Array<{ incremental?: boolean; hasInputCoords: boolean }> = [];
  const fakeClient = {
    async requestLayout(nodes: Array<{ id: string; x?: number; y?: number }>, _edges: unknown[], opts?: { incremental?: boolean }) {
      calls.push({
        incremental: opts?.incremental,
        hasInputCoords: nodes.some((node) => node.x !== undefined || node.y !== undefined),
      });
      if (calls.length === 1) {
        // First incremental call returns a collapsed 45° diagonal.
        return nodes.map((node, index) => ({ id: node.id, x: index * 30, y: index * 30 }));
      }
      // Retry with incremental:false returns a valid 2D layout.
      return [
        { id: 'n0', x: 0, y: 0 },
        { id: 'n1', x: 180, y: 10 },
        { id: 'n2', x: 15, y: 170 },
        { id: 'n3', x: 190, y: 165 },
      ];
    },
    dispose() {},
  };

  try {
    await withMockLocalStorage([], async (storageMap) => {
      const outcome = await runGraphLayout(cy, {
        mode: 'global',
        incremental: true,
        fit: false,
        signature: 'sig-retry',
        client: fakeClient,
      });
      assert.equal(outcome?.strategy, 'fcose');
      assert.equal(calls.length, 2, 'must retry once when incremental returns degenerate coordinates');
      assert.equal(calls[0].incremental, true);
      assert.equal(calls[1].incremental, false);
      assert.equal(calls[1].hasInputCoords, false, 'full-layout retry should strip stale coordinates');

      const applied = cy.nodes().map((node) => node.position());
      assert.equal(isDegenerateGraphLayout(applied), false);
      assert.equal(storageMap.has(GRAPH_POSITIONS_STORAGE_KEY), true);
      assert.equal(readStoredGraphPositions('sig-retry').size, 4);
    });
  } finally {
    cy.destroy();
  }
});

test('resolveGraphUpdateLayoutStrategy separates full/cached scope switches from same-scope high-overlap updates', () => {
  // 1. First render (no previous nodes) -> full + fit
  const initial = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(),
    nextNodeIds: new Set(['p1', 'p2', 'p3', 'p4']),
    scopeChanged: false,
    layoutModeChanged: false,
  });
  assert.equal(initial.strategy, 'full');
  assert.equal(initial.useCache, true);
  assert.equal(initial.incremental, false);
  assert.equal(initial.fit, true);

  // 2. Layout mode switch (global <-> local) -> full + fit
  const modeSwitch = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(['p1', 'p2', 'p3', 'p4']),
    nextNodeIds: new Set(['p1', 'p2', 'p3', 'p4']),
    scopeChanged: false,
    layoutModeChanged: true,
  });
  assert.equal(modeSwitch.strategy, 'full');
  assert.equal(modeSwitch.incremental, false);
  assert.equal(modeSwitch.fit, true);

  // 3. Community / facet / viewMode / perspective switch (scopeChanged: true, even with high overlap) -> full + fit
  const scopeSwitch = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(['p1', 'p2', 'p3', 'p4', 'p5']),
    nextNodeIds: new Set(['p1', 'p2', 'p3', 'p4']),
    scopeChanged: true,
    layoutModeChanged: false,
  });
  assert.equal(scopeSwitch.strategy, 'full');
  assert.equal(scopeSwitch.useCache, true);
  assert.equal(scopeSwitch.incremental, false);
  assert.equal(scopeSwitch.fit, true);

  // 4. Disjoint node sets (overlapCount === 0) -> full + fit
  const disjoint = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(['a1', 'a2', 'a3']),
    nextNodeIds: new Set(['b1', 'b2', 'b3']),
    scopeChanged: false,
    layoutModeChanged: false,
  });
  assert.equal(disjoint.strategy, 'full');
  assert.equal(disjoint.overlapRatio, 0);
  assert.equal(disjoint.fit, true);

  // 5. Low overlap (< 50%) -> full + fit
  const lowOverlap = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(['p1', 'p2', 'p3', 'p4', 'p5']),
    nextNodeIds: new Set(['p1', 'p2', 'n3', 'n4', 'n5']),
    scopeChanged: false,
    layoutModeChanged: false,
  });
  assert.equal(lowOverlap.strategy, 'full');
  assert.equal(lowOverlap.overlapRatio, 0.4);
  assert.equal(lowOverlap.fit, true);

  // 6. Same scope + high overlap (>= 50%) -> incremental + fit: false
  const boundaryOverlap = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(['p1', 'p2', 'p3', 'p4']),
    nextNodeIds: new Set(['p1', 'p2', 'n3', 'n4']),
    scopeChanged: false,
    layoutModeChanged: false,
  });
  assert.equal(boundaryOverlap.strategy, 'incremental');
  assert.equal(boundaryOverlap.useCache, false);
  assert.equal(boundaryOverlap.incremental, true);
  assert.equal(boundaryOverlap.fit, false);
  assert.equal(boundaryOverlap.overlapRatio, 0.5);

  const minorRefresh = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(['p1', 'p2', 'p3', 'p4', 'p5']),
    nextNodeIds: new Set(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']),
    scopeChanged: false,
    layoutModeChanged: false,
  });
  assert.equal(minorRefresh.strategy, 'incremental');
  assert.equal(minorRefresh.incremental, true);
  assert.equal(minorRefresh.fit, false);

  // 7. Degenerate previous positions -> force full + fit even with identical nodes & scope
  const degeneratePrev = resolveGraphUpdateLayoutStrategy({
    previousNodeIds: new Set(['p1', 'p2', 'p3', 'p4', 'p5']),
    nextNodeIds: new Set(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']),
    scopeChanged: false,
    layoutModeChanged: false,
    previousPositionsDegenerate: true,
  });
  assert.equal(degeneratePrev.strategy, 'full');
  assert.equal(degeneratePrev.useCache, true);
  assert.equal(degeneratePrev.incremental, false);
  assert.equal(degeneratePrev.fit, true);
});

test('isDegenerateGraphTopologyLayout catches a collapsed connected component masked by isolated nodes', () => {
  // 20 connected nodes collapsed on y === x, plus 20 isolated nodes in a horizontal row.
  // Global point-cloud spread looks 2D, but topology check must flag the collapsed component.
  const connectedPositions = Array.from({ length: 20 }, (_, i) => ({
    id: `c${i}`,
    x: i * 25,
    y: i * 25,
  }));
  const isolatedPositions = Array.from({ length: 20 }, (_, i) => ({
    id: `iso${i}`,
    x: 600 + i * 35,
    y: -120,
  }));
  const positions = [...connectedPositions, ...isolatedPositions];
  const edges = [
    ...Array.from({ length: 19 }, (_, i) => ({ source: `c${i}`, target: `c${i + 1}` })),
    // Self-loops and missing endpoints must be ignored safely.
    { source: 'c0', target: 'c0' },
    { source: 'c0', target: 'missing-node' },
  ];

  assert.equal(isDegenerateGraphLayout(positions), false, 'global point cloud should appear 2D');
  assert.equal(
    isDegenerateGraphTopologyLayout(positions, edges),
    true,
    'topology detector must catch the collapsed 20-node connected component',
  );

  // Healthy 2D connected component + small 3-node collinear component (< 4 exempt) + isolated nodes -> healthy.
  const healthyConnected = Array.from({ length: 12 }, (_, i) => ({
    id: `h${i}`,
    x: Math.cos((i / 12) * Math.PI * 2) * 180,
    y: Math.sin((i / 12) * Math.PI * 2) * 140,
  }));
  const smallChain = [
    { id: 's0', x: 400, y: 0 },
    { id: 's1', x: 450, y: 50 },
    { id: 's2', x: 500, y: 100 },
  ];
  const healthyEdges = [
    ...Array.from({ length: 11 }, (_, i) => ({ source: `h${i}`, target: `h${i + 1}` })),
    { source: 's0', target: 's1' },
    { source: 's1', target: 's2' },
  ];
  assert.equal(
    isDegenerateGraphTopologyLayout([...healthyConnected, ...smallChain, ...isolatedPositions], healthyEdges),
    false,
  );
});

test('multi-component poisoned caches are rejected by persist/read/apply while preserving healthy entries', async () => {
  const { default: cytoscape } = await import('cytoscape');
  const {
    GRAPH_POSITIONS_STORAGE_KEY,
    applyStoredPositions,
    persistGraphPositions,
    readStoredGraphPositions,
  } = await import('../src/features/graph/graphLayout.ts');

  const connectedNodes = Array.from({ length: 20 }, (_, i) => ({
    data: { id: `c${i}` },
    position: { x: i * 24, y: i * 24 },
  }));
  const isolatedNodes = Array.from({ length: 20 }, (_, i) => ({
    data: { id: `iso${i}` },
    position: { x: 650 + i * 32, y: -160 },
  }));
  const edges = Array.from({ length: 19 }, (_, i) => ({
    data: { id: `e${i}`, source: `c${i}`, target: `c${i + 1}` },
  }));
  const edgeInputs = edges.map((edge) => ({ source: edge.data.source, target: edge.data.target }));

  const poisonedPositionsObj: Record<string, { x: number; y: number }> = {};
  for (const node of [...connectedNodes, ...isolatedNodes]) {
    poisonedPositionsObj[node.data.id] = node.position;
  }
  const healthyPositionsObj = {
    v0: { x: 0, y: 0 },
    v1: { x: 200, y: 0 },
    v2: { x: 0, y: 180 },
    v3: { x: 210, y: 190 },
  };

  // Sanity check: global spread is non-degenerate, only component-level check detects it.
  assert.equal(isDegenerateGraphLayout(Object.values(poisonedPositionsObj)), false);

  const poisonedCy = cytoscape({
    headless: true,
    layout: { name: 'preset' },
    elements: [...connectedNodes, ...isolatedNodes, ...edges],
  });
  const restoreTargetCy = cytoscape({
    headless: true,
    layout: { name: 'preset' },
    elements: [
      ...connectedNodes.map((n) => ({ data: n.data, position: { x: 0, y: 0 } })),
      ...isolatedNodes.map((n) => ({ data: n.data, position: { x: 0, y: 0 } })),
      ...edges,
    ],
  });

  try {
    withMockLocalStorage([], (storageMap) => {
      persistGraphPositions(poisonedCy, 'sig-multi-poisoned');
      assert.equal(
        storageMap.has(GRAPH_POSITIONS_STORAGE_KEY),
        false,
        'persistGraphPositions must refuse a multi-component collapsed layout',
      );
    });

    withMockLocalStorage(
      [[
        GRAPH_POSITIONS_STORAGE_KEY,
        JSON.stringify({
          'sig-multi-poisoned': poisonedPositionsObj,
          'sig-healthy': healthyPositionsObj,
        }),
      ]],
      (storageMap) => {
        // readStoredGraphPositions with edges self-heals the poisoned entry while keeping healthy entries.
        const loaded = readStoredGraphPositions('sig-multi-poisoned', edgeInputs);
        assert.equal(loaded.size, 0);
        const afterRead = JSON.parse(storageMap.get(GRAPH_POSITIONS_STORAGE_KEY) || '{}') as Record<string, unknown>;
        assert.equal('sig-multi-poisoned' in afterRead, false);
        assert.equal('sig-healthy' in afterRead, true);

        // Re-seed and verify applyStoredPositions passes cy.edges() and restores 0 nodes while self-healing.
        storageMap.set(
          GRAPH_POSITIONS_STORAGE_KEY,
          JSON.stringify({
            'sig-multi-poisoned': poisonedPositionsObj,
            'sig-healthy': healthyPositionsObj,
          }),
        );
        const restoredCount = applyStoredPositions(restoreTargetCy, 'sig-multi-poisoned');
        assert.equal(restoredCount, 0);
        const afterApply = JSON.parse(storageMap.get(GRAPH_POSITIONS_STORAGE_KEY) || '{}') as Record<string, unknown>;
        assert.equal('sig-multi-poisoned' in afterApply, false);
        assert.equal('sig-healthy' in afterApply, true);
      },
    );
  } finally {
    poisonedCy.destroy();
    restoreTargetCy.destroy();
  }
});

test('runGraphLayout retries full layout when incremental:false produces a multi-component degenerate layout and falls back to 2D if retry still degenerates', async () => {
  const { default: cytoscape } = await import('cytoscape');
  const {
    GRAPH_POSITIONS_STORAGE_KEY,
    runGraphLayout,
    readStoredGraphPositions,
  } = await import('../src/features/graph/graphLayout.ts');

  const connectedElements = Array.from({ length: 8 }, (_, i) => ({
    data: { id: `c${i}`, type: 'paper', size: 28, degree: 2 },
    position: { x: 0, y: 0 },
  }));
  const isolatedElements = Array.from({ length: 8 }, (_, i) => ({
    data: { id: `iso${i}`, type: 'paper', size: 28, degree: 0 },
    position: { x: 0, y: 0 },
  }));
  const edgeElements = Array.from({ length: 7 }, (_, i) => ({
    data: { id: `e${i}`, source: `c${i}`, target: `c${i + 1}`, type: 'related_by_embedding', weight: 0.7 },
  }));
  const edgeInputs = edgeElements.map((edge) => ({ source: edge.data.source, target: edge.data.target }));

  const makeDegenerateMultiComponentResult = () => [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, x: i * 30, y: i * 30 })),
    ...Array.from({ length: 8 }, (_, i) => ({ id: `iso${i}`, x: 500 + i * 40, y: -150 })),
  ];

  // Case A: incremental:false returns multi-component degenerate first, then healthy 2D on retry.
  const cyRecover = cytoscape({
    headless: true,
    layout: { name: 'preset' },
    elements: [...connectedElements, ...isolatedElements, ...edgeElements],
  });
  const recoverCalls: Array<{ incremental?: boolean; hasInputCoords: boolean }> = [];
  const recoverClient = {
    async requestLayout(nodes: Array<{ id: string; x?: number; y?: number }>, _edges: unknown[], opts?: { incremental?: boolean }) {
      recoverCalls.push({
        incremental: opts?.incremental,
        hasInputCoords: nodes.some((node) => node.x !== undefined || node.y !== undefined),
      });
      if (recoverCalls.length === 1) {
        return makeDegenerateMultiComponentResult();
      }
      return buildDeterministic2DFallbackPositions(nodes, edgeInputs, { packComponents: true });
    },
    dispose() {},
  };

  // Case B: incremental:false returns degenerate on BOTH initial call and retry -> deterministic 2D fallback.
  const cyFallback = cytoscape({
    headless: true,
    layout: { name: 'preset' },
    elements: [...connectedElements, ...isolatedElements, ...edgeElements],
  });
  let fallbackCalls = 0;
  const alwaysDegenerateClient = {
    async requestLayout() {
      fallbackCalls += 1;
      return makeDegenerateMultiComponentResult();
    },
    dispose() {},
  };

  try {
    await withMockLocalStorage([], async (storageMap) => {
      const outcomeA = await runGraphLayout(cyRecover, {
        mode: 'global',
        incremental: false,
        fit: true,
        signature: 'sig-full-retry',
        client: recoverClient,
      });
      assert.equal(outcomeA?.strategy, 'fcose');
      assert.equal(recoverCalls.length, 2, 'must retry even when initial layout had incremental:false');
      assert.equal(recoverCalls[0].incremental, false);
      assert.equal(recoverCalls[1].incremental, false);
      assert.equal(recoverCalls[1].hasInputCoords, false);
      const appliedA = cyRecover.nodes().map((node) => ({ id: node.id(), ...node.position() }));
      assert.equal(isDegenerateGraphTopologyLayout(appliedA, edgeInputs), false);
      assert.equal(storageMap.has(GRAPH_POSITIONS_STORAGE_KEY), true);
      assert.equal(readStoredGraphPositions('sig-full-retry', edgeInputs).size, 16);
    });

    await withMockLocalStorage([], async (storageMap) => {
      const outcomeB = await runGraphLayout(cyFallback, {
        mode: 'global',
        incremental: false,
        fit: true,
        signature: 'sig-full-fallback',
        client: alwaysDegenerateClient,
      });
      assert.equal(outcomeB?.strategy, 'fcose');
      assert.equal(fallbackCalls, 2, 'must attempt exactly one retry before deterministic 2D fallback');
      const appliedB = cyFallback.nodes().map((node) => ({ id: node.id(), ...node.position() }));
      assert.equal(isDegenerateGraphTopologyLayout(appliedB, edgeInputs), false);
      assert.equal(storageMap.has(GRAPH_POSITIONS_STORAGE_KEY), true);
      assert.equal(readStoredGraphPositions('sig-full-fallback', edgeInputs).size, 16);
    });
  } finally {
    cyRecover.destroy();
    cyFallback.destroy();
  }
});
