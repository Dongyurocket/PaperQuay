import test from 'node:test';
import assert from 'node:assert/strict';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';

import {
  buildFcoseLayoutOptions,
  computeGraphLayoutSpread,
  isDegenerateGraphLayout,
  isDegenerateGraphTopologyLayout,
  type GraphLayoutEdgeInput,
  type GraphLayoutNodeInput,
} from '../src/features/graph/graphLayoutMessages.ts';
import { runMainThreadGraphLayout } from '../src/features/graph/graphLayoutFallback.ts';
import { runHeadlessGraphLayout } from '../src/features/graph/graphLayoutHeadless.ts';

cytoscape.use(fcose);

/**
 * 0.4.42 实机验收：196 节点全部落在 y = x 上，整张图退化成一条斜线。
 * 根因是 fcose 在 `randomize:false` 时走 pure-incremental，只沿既有弹簧松弛，
 * 不给谱初始化；起始点共线时结果保持一维。这条回归测试用真实 fcose 跑一次
 * 全量布局，断言二维铺开，避免默认参数再次退回 randomize:false。
 */
function buildGraph(nodeCount: number, edgeCount: number) {
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const nodes = Array.from({ length: nodeCount }, (_, index) => ({
    data: { id: `n${index}`, type: 'paper', size: 28, degree: 0 },
    style: { width: 28, height: 28 },
  }));
  const edges: Array<{ data: { id: string; source: string; target: string; type: string; weight: number } }> = [];
  for (let index = 0; index < edgeCount; index += 1) {
    const source = Math.floor(next() * nodeCount);
    const target = Math.floor(next() * nodeCount);
    if (source === target) continue;
    edges.push({ data: { id: `e${index}`, source: `n${source}`, target: `n${target}`, type: 'semantic', weight: 0.5 } });
  }
  return { nodes, edges };
}

function buildCommunityGraphInput(
  nodeCount: number,
  edgeCount: number,
  mode: 'zero' | '2d',
): { nodes: GraphLayoutNodeInput[]; edges: GraphLayoutEdgeInput[] } {
  let seed = 42;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  const nodes: GraphLayoutNodeInput[] = Array.from({ length: nodeCount }, (_, index) => {
    const angle = index * 2.399963229728653;
    const radius = 60 * Math.sqrt(index + 1);
    return {
      id: `paper:c-${index}`,
      type: 'paper',
      size: 28 + (index % 4) * 4,
      degree: 4,
      x: mode === 'zero' ? 0 : Math.cos(angle) * radius,
      y: mode === 'zero' ? 0 : Math.sin(angle) * radius,
    };
  });

  const seenPairs = new Set<string>();
  const edges: GraphLayoutEdgeInput[] = [];
  // 先连成一个连通骨干，再补足到指定边数（模拟真实主题社区拓扑）。
  for (let index = 1; index < nodeCount && edges.length < edgeCount; index += 1) {
    const source = `paper:c-${index - 1}`;
    const target = `paper:c-${index}`;
    seenPairs.add(`${source}|${target}`);
    edges.push({ source, target, type: 'related_by_embedding', weight: 0.72 });
  }
  let guard = 0;
  while (edges.length < edgeCount && guard < edgeCount * 20) {
    guard += 1;
    const a = Math.floor(next() * nodeCount);
    const b = Math.floor(next() * nodeCount);
    if (a === b) continue;
    const low = Math.min(a, b);
    const high = Math.max(a, b);
    const key = `paper:c-${low}|paper:c-${high}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    edges.push({
      source: `paper:c-${low}`,
      target: `paper:c-${high}`,
      type: edges.length % 3 === 0 ? 'paper_cites_paper' : 'related_by_embedding',
      weight: 0.55 + (edges.length % 5) * 0.08,
    });
  }

  return { nodes, edges };
}

test('global fcose layout spreads the graph over two dimensions', () => {
  const { nodes, edges } = buildGraph(60, 150);
  const cy = cytoscape({
    headless: true,
    elements: [...nodes, ...edges],
    styleEnabled: true,
    layout: { name: 'preset' },
  });
  try {
    cy.layout(buildFcoseLayoutOptions(60) as unknown as cytoscape.LayoutOptions).run();
    const points = cy.nodes().map((node) => ({ x: node.position('x'), y: node.position('y') }));
    const { major, minor } = computeGraphLayoutSpread(points);
    assert.ok(major > 10, `expected a spread-out layout, got major=${major}`);
    assert.ok(minor > 1, `layout collapsed onto a line (minor=${minor})`);
    assert.ok(minor / major > 0.05, `layout is nearly one-dimensional (ratio=${minor / major})`);
  } finally {
    cy.destroy();
  }
});

test('incremental main-thread layout stays 2D for all-zero initial coordinates', async () => {
  const { nodes, edges } = buildCommunityGraphInput(20, 36, 'zero');
  const options = buildFcoseLayoutOptions(nodes.length, null, { incremental: true });
  assert.equal(options.randomize, false);

  const positions = await runMainThreadGraphLayout({ nodes, edges, options });
  assert.equal(positions.length, nodes.length);
  const { major, minor } = computeGraphLayoutSpread(positions);
  assert.ok(major > 10, `expected spread-out layout, got major=${major}`);
  assert.ok(minor / major > 0.15, `expected non-degenerate 2D aspect ratio > 0.15, got ${minor / major}`);
  assert.equal(isDegenerateGraphLayout(positions), false);
});

test('incremental main-thread layout preserves 2D spread for valid 2D input coordinates', async () => {
  const { nodes, edges } = buildCommunityGraphInput(20, 36, '2d');
  const options = buildFcoseLayoutOptions(nodes.length, null, { incremental: true });
  assert.equal(options.randomize, false);

  const positions = await runMainThreadGraphLayout({ nodes, edges, options });
  assert.equal(positions.length, nodes.length);
  const { major, minor } = computeGraphLayoutSpread(positions);
  assert.ok(major > 10, `expected spread-out layout, got major=${major}`);
  assert.ok(minor / major > 0.15, `expected non-degenerate 2D aspect ratio > 0.15, got ${minor / major}`);
  assert.equal(isDegenerateGraphLayout(positions), false);
});

test('incremental main-thread layout does not collapse a 26-node 55-edge community graph into a 45-degree line', async () => {
  for (const mode of ['zero', '2d'] as const) {
    const { nodes, edges } = buildCommunityGraphInput(26, 55, mode);
    assert.equal(nodes.length, 26);
    assert.equal(edges.length, 55);
    const options = buildFcoseLayoutOptions(nodes.length, null, { incremental: true });

    const positions = await runMainThreadGraphLayout({ nodes, edges, options });
    assert.equal(positions.length, 26);
    const { major, minor } = computeGraphLayoutSpread(positions);
    assert.ok(major > 10, `[${mode}] expected spread-out layout, got major=${major}`);
    assert.ok(
      minor / major > 0.15,
      `[${mode}] 26-node 55-edge community layout collapsed (minor=${minor}, major=${major}, ratio=${minor / major})`,
    );
    assert.equal(isDegenerateGraphLayout(positions), false);
  }
});

test('incremental main-thread layout stays 2D for coincident non-zero, collinear non-zero, and hub-coincident new nodes', async () => {
  // 1. All-same non-zero coordinates (50, 50)
  const sameNonZero = buildCommunityGraphInput(20, 36, 'zero');
  const sameNonZeroNodes = sameNonZero.nodes.map((node) => ({ ...node, x: 50, y: 50 }));
  const sameNonZeroOptions = buildFcoseLayoutOptions(sameNonZeroNodes.length, null, { incremental: true });
  const sameNonZeroPositions = await runMainThreadGraphLayout({
    nodes: sameNonZeroNodes,
    edges: sameNonZero.edges,
    options: sameNonZeroOptions,
  });
  assert.equal(sameNonZeroPositions.length, 20);
  assert.equal(isDegenerateGraphTopologyLayout(sameNonZeroPositions, sameNonZero.edges), false);
  const sameSpread = computeGraphLayoutSpread(sameNonZeroPositions);
  assert.ok(sameSpread.major > 10 && sameSpread.minor / sameSpread.major > 0.15);

  // 2. Collinear non-zero coordinates on y === x
  const collinear = buildCommunityGraphInput(20, 36, 'zero');
  const collinearNodes = collinear.nodes.map((node, index) => ({
    ...node,
    x: 40 + index * 20,
    y: 40 + index * 20,
  }));
  const collinearOptions = buildFcoseLayoutOptions(collinearNodes.length, null, { incremental: true });
  const collinearPositions = await runMainThreadGraphLayout({
    nodes: collinearNodes,
    edges: collinear.edges,
    options: collinearOptions,
  });
  assert.equal(collinearPositions.length, 20);
  assert.equal(isDegenerateGraphTopologyLayout(collinearPositions, collinear.edges), false);
  const collinearSpread = computeGraphLayoutSpread(collinearPositions);
  assert.ok(collinearSpread.major > 10 && collinearSpread.minor / collinearSpread.major > 0.15);

  // 3. Healthy 2D base + 8 new leaf nodes all initialized at the exact same hub coordinate
  const base = buildCommunityGraphInput(16, 28, '2d');
  const hub = base.nodes[0];
  const hubNodes: GraphLayoutNodeInput[] = [
    ...base.nodes,
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: `note:hub-leaf-${idx}`,
      type: 'note',
      size: 24,
      degree: 1,
      x: hub.x,
      y: hub.y,
    })),
  ];
  const hubEdges: GraphLayoutEdgeInput[] = [
    ...base.edges,
    ...Array.from({ length: 8 }, (_, idx) => ({
      source: `note:hub-leaf-${idx}`,
      target: hub.id,
      type: 'note_paper',
      weight: 0.7,
    })),
  ];
  const hubOptions = buildFcoseLayoutOptions(hubNodes.length, null, { incremental: true });
  const hubPositions = await runMainThreadGraphLayout({
    nodes: hubNodes,
    edges: hubEdges,
    options: hubOptions,
  });
  assert.equal(hubPositions.length, hubNodes.length);
  assert.equal(isDegenerateGraphTopologyLayout(hubPositions, hubEdges), false);
  const hubSpread = computeGraphLayoutSpread(hubPositions);
  assert.ok(hubSpread.major > 10 && hubSpread.minor / hubSpread.major > 0.15);
});

test('runHeadlessGraphLayout retries before packing when a component collapses and falls back to 2D if retry stays degenerate', () => {
  const nodes: GraphLayoutNodeInput[] = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, type: 'paper', size: 28, degree: 2 })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `iso${i}`, type: 'paper', size: 28, degree: 0 })),
  ];
  const edges: GraphLayoutEdgeInput[] = Array.from({ length: 5 }, (_, i) => ({
    source: `c${i}`,
    target: `c${i + 1}`,
    type: 'related_by_embedding',
    weight: 0.8,
  }));

  const seenOptions: Array<{ randomize?: boolean; numIter?: number }> = [];
  const fakeCytoscape = ((config: { elements: cytoscape.ElementDefinition[] }) => {
    const core = cytoscape({
      headless: true,
      elements: config.elements,
      styleEnabled: true,
      layout: { name: 'preset' },
    });
    const fakeCore = {
      layout(opts: { randomize?: boolean; numIter?: number }) {
        seenOptions.push({ randomize: opts.randomize, numIter: opts.numIter });
        return {
          run() {
            // Always collapse the connected component onto y === x while placing isolated nodes in a row.
            core.nodes().forEach((node) => {
              const id = node.id();
              if (id.startsWith('c')) {
                const idx = Number(id.slice(1));
                node.position({ x: idx * 30, y: idx * 30 });
              } else {
                const idx = Number(id.slice(3));
                node.position({ x: 400 + idx * 40, y: -120 });
              }
            });
          },
        };
      },
      nodes: () => core.nodes(),
      destroy: () => core.destroy(),
    };
    return fakeCore as unknown as cytoscape.Core;
  }) as unknown as typeof cytoscape;

  const positions = runHeadlessGraphLayout(fakeCytoscape, {
    nodes,
    edges,
    options: buildFcoseLayoutOptions(nodes.length, null, { incremental: true, packComponents: true }),
  });

  assert.equal(seenOptions.length, 2, 'must retry once with randomize:true before falling back');
  assert.equal(seenOptions[0].randomize, false);
  assert.equal(seenOptions[1].randomize, true);
  assert.equal(seenOptions[1].numIter, 2500);
  assert.equal(positions.length, nodes.length);
  assert.equal(isDegenerateGraphTopologyLayout(positions, edges), false);
});
