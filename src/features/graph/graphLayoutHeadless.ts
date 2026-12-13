// Shared headless Cytoscape builder and runner used by both the layout worker
// and the main-thread fallback. Deliberately imports cytoscape only as a type
// so the fallback path keeps cytoscape/fcose behind dynamic imports.

import type cytoscape from 'cytoscape';

import {
  buildDeterministic2DFallbackPositions,
  DEGENERATE_LAYOUT_MIN_NODES,
  isDegenerateGraphTopologyLayout,
  normalizeGraphForces,
  packDisconnectedComponents,
  resolveEdgeElasticity,
  resolveIdealEdgeLength,
  resolveLayoutBudget,
  resolveNodeRepulsion,
  type GraphLayoutNodeInput,
  type GraphLayoutPosition,
  type GraphLayoutRequestPayload,
} from './graphLayoutMessages.ts';

const GOLDEN_ANGLE = 2.399963229728653;

function toPositionBucketKey(x: number, y: number): string {
  return `${Math.round(x * 1000)}:${Math.round(y * 1000)}`;
}

function hasFiniteNonZeroPosition(
  node: GraphLayoutNodeInput,
): node is GraphLayoutNodeInput & { x: number; y: number } {
  const x = Number(node.x);
  const y = Number(node.y);
  return node.x !== undefined
    && node.y !== undefined
    && Number.isFinite(x)
    && Number.isFinite(y)
    && (x !== 0 || y !== 0);
}

export function buildHeadlessGraphElements(
  request: Pick<GraphLayoutRequestPayload, 'nodes' | 'edges'>,
): cytoscape.ElementDefinition[] {
  const provided: GraphLayoutPosition[] = [];
  for (const node of request.nodes) {
    if (hasFiniteNonZeroPosition(node)) {
      provided.push({ id: node.id, x: Number(node.x), y: Number(node.y) });
    }
  }
  const discardProvided = provided.length >= DEGENERATE_LAYOUT_MIN_NODES
    && isDegenerateGraphTopologyLayout(provided, request.edges);

  const occupiedBuckets = new Map<string, number>();

  return [
    ...request.nodes.map((node, index) => {
      const size = Number.isFinite(Number(node.size)) ? Math.max(8, Number(node.size)) : 28;
      // 没有历史坐标或输入坐标已退化（重合非零/共线/局部组件退化）时，统一丢弃并按黄金角螺旋给出二维起点：
      // 全量布局由 fcose 谱初始化覆盖，增量布局（randomize:false）则拿它当松弛起点，避免共线退化。
      const angle = index * GOLDEN_ANGLE;
      const radius = 36 * Math.sqrt(index + 1);
      let x = !discardProvided && hasFiniteNonZeroPosition(node)
        ? Number(node.x)
        : Math.cos(angle) * radius;
      let y = !discardProvided && hasFiniteNonZeroPosition(node)
        ? Number(node.y)
        : Math.sin(angle) * radius;

      // 即使输入坐标整体健康，也把重合坐标按黄金角错开，防止 IGeometry.calcSeparationAmount 的
      // slope=1.0 把重合正方形节点推到 45° 斜线上。
      const bucketKey = toPositionBucketKey(x, y);
      const count = occupiedBuckets.get(bucketKey) ?? 0;
      occupiedBuckets.set(bucketKey, count + 1);
      if (count > 0) {
        const offsetAngle = count * GOLDEN_ANGLE;
        const offsetRadius = 14 * Math.sqrt(count);
        x += Math.cos(offsetAngle) * offsetRadius;
        y += Math.sin(offsetAngle) * offsetRadius;
        const shiftedKey = toPositionBucketKey(x, y);
        occupiedBuckets.set(shiftedKey, (occupiedBuckets.get(shiftedKey) ?? 0) + 1);
      }

      return {
        data: {
          id: node.id,
          type: node.type ?? '',
          size,
          degree: Number(node.degree) || 0,
        },
        position: { x, y },
        style: { width: size, height: size },
      };
    }),
    ...request.edges.map((edge, index) => ({
      data: {
        id: `layout-edge-${index}`,
        source: edge.source,
        target: edge.target,
        type: edge.type ?? '',
        weight: Number(edge.weight) || 0,
      },
    })),
  ];
}

export function createHeadlessLayoutCore(
  cytoscapeFactory: typeof cytoscape,
  request: Pick<GraphLayoutRequestPayload, 'nodes' | 'edges'>,
): cytoscape.Core {
  const elements = buildHeadlessGraphElements(request);
  // 需要 styleEnabled 才能让 fcose 读到每个节点的 width/height 与标签尺寸；
  // 必须显式传入 layout: { name: 'preset' }，否则 Cytoscape 无头模式默认运行
  // NullLayout 将全部节点初始坐标清零为 (0, 0)，导致 incremental 锁死在 y = x 斜线。
  return cytoscapeFactory({
    headless: true,
    elements,
    styleEnabled: true,
    layout: { name: 'preset' },
  });
}

function executeHeadlessFcose(
  cytoscapeFactory: typeof cytoscape,
  request: GraphLayoutRequestPayload,
): GraphLayoutPosition[] {
  const cy = createHeadlessLayoutCore(cytoscapeFactory, request);

  try {
    const forces = normalizeGraphForces(request.options.forces);
    const layoutOptions = {
      ...request.options,
      // 函数不能通过 postMessage 传递；在这里按节点/边类型注入。
      nodeRepulsion: (node: cytoscape.NodeSingular) =>
        resolveNodeRepulsion(forces, String(node.data('type') ?? '')),
      idealEdgeLength: (edge: cytoscape.EdgeSingular) =>
        resolveIdealEdgeLength(forces, String(edge.data('type') ?? '')),
      edgeElasticity: (edge: cytoscape.EdgeSingular) =>
        resolveEdgeElasticity(String(edge.data('type') ?? '')),
    };
    const layout = cy.layout(layoutOptions as unknown as cytoscape.LayoutOptions);
    layout.run();

    return cy.nodes().map((node) => ({
      id: node.id(),
      x: node.position('x'),
      y: node.position('y'),
    }));
  } finally {
    cy.destroy();
  }
}

export function runHeadlessGraphLayout(
  cytoscapeFactory: typeof cytoscape,
  request: GraphLayoutRequestPayload,
): GraphLayoutPosition[] {
  let positions = executeHeadlessFcose(cytoscapeFactory, request);

  // 在 packDisconnectedComponents 之前做拓扑感知退化检测，防止大量孤立节点掩盖连通分量塌缩。
  if (isDegenerateGraphTopologyLayout(positions, request.edges)) {
    const freshNodes = request.nodes.map(({ x: _x, y: _y, ...rest }) => rest);
    positions = executeHeadlessFcose(cytoscapeFactory, {
      nodes: freshNodes,
      edges: request.edges,
      options: {
        ...request.options,
        randomize: true,
        numIter: resolveLayoutBudget(request.nodes.length).numIter,
      },
    });

    if (isDegenerateGraphTopologyLayout(positions, request.edges)) {
      positions = buildDeterministic2DFallbackPositions(request.nodes, undefined, {
        packComponents: false,
      });
    }
  }

  const hasInstitutionNodes = request.nodes.some((node) => node.type === 'institution');
  return request.options.packComponents === false
    ? positions
    : packDisconnectedComponents(
        request.nodes,
        request.edges,
        positions,
        hasInstitutionNodes ? { gap: 110 } : undefined,
      );
}
