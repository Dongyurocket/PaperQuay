// Shared headless Cytoscape builder and runner used by both the layout worker
// and the main-thread fallback. Deliberately imports cytoscape only as a type
// so the fallback path keeps cytoscape/fcose behind dynamic imports.

import type cytoscape from 'cytoscape';

import {
  normalizeGraphForces,
  packDisconnectedComponents,
  resolveEdgeElasticity,
  resolveIdealEdgeLength,
  resolveNodeRepulsion,
  type GraphLayoutPosition,
  type GraphLayoutRequestPayload,
} from './graphLayoutMessages.ts';

export function buildHeadlessGraphElements(
  request: Pick<GraphLayoutRequestPayload, 'nodes' | 'edges'>,
): cytoscape.ElementDefinition[] {
  return [
    ...request.nodes.map((node, index) => {
      const size = Number.isFinite(Number(node.size)) ? Math.max(8, Number(node.size)) : 28;
      // 没有历史坐标时按黄金角螺旋给出确定性初始位置：全量布局由 fcose 的谱
      // 初始化覆盖，增量布局（randomize:false）则拿它当松弛起点，避免共线退化。
      const hasPosition = Number.isFinite(Number(node.x))
        && Number.isFinite(Number(node.y))
        && (Number(node.x) !== 0 || Number(node.y) !== 0);
      const angle = index * 2.399963229728653;
      const radius = 36 * Math.sqrt(index + 1);
      return {
        data: {
          id: node.id,
          type: node.type ?? '',
          size,
          degree: Number(node.degree) || 0,
        },
        position: hasPosition
          ? { x: Number(node.x), y: Number(node.y) }
          : { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius },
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

export function runHeadlessGraphLayout(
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

    const positions = cy.nodes().map((node) => ({
      id: node.id(),
      x: node.position('x'),
      y: node.position('y'),
    }));

    const hasInstitutionNodes = request.nodes.some((node) => node.type === 'institution');
    return request.options.packComponents === false
      ? positions
      : packDisconnectedComponents(
          request.nodes,
          request.edges,
          positions,
          hasInstitutionNodes ? { gap: 110 } : undefined,
        );
  } finally {
    cy.destroy();
  }
}
