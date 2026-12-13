import test from 'node:test';
import assert from 'node:assert/strict';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';

import {
  buildFcoseLayoutOptions,
  computeGraphLayoutSpread,
  isDegenerateGraphLayout,
  type GraphLayoutEdgeInput,
  type GraphLayoutNodeInput,
} from '../src/features/graph/graphLayoutMessages.ts';
import { runMainThreadGraphLayout } from '../src/features/graph/graphLayoutFallback.ts';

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
