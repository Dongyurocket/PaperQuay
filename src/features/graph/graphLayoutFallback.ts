// S5-GRAPH-1: deterministic fallback used when the layout worker cannot be
// created or fails. cytoscape/fcose are imported lazily so the renderer only
// pays for them when the worker path is unavailable.

import {
  normalizeGraphForces,
  packDisconnectedComponents,
  resolveEdgeElasticity,
  resolveIdealEdgeLength,
  resolveNodeRepulsion,
  type GraphLayoutPosition,
  type GraphLayoutRequestPayload,
} from './graphLayoutMessages.ts';

export async function runMainThreadGraphLayout(
  request: GraphLayoutRequestPayload,
): Promise<GraphLayoutPosition[]> {
  const cytoscapeModule = await import('cytoscape');
  const fcoseModule = await import('cytoscape-fcose');
  const cytoscape = cytoscapeModule.default;
  const fcose = fcoseModule.default;

  cytoscape.use(fcose);

  const elements = [
    ...request.nodes.map((node, index) => {
      const size = Number.isFinite(Number(node.size)) ? Math.max(8, Number(node.size)) : 28;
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
  const cy = cytoscape({ headless: true, elements, styleEnabled: true });

  try {
    const forces = normalizeGraphForces(request.options.forces);
    const layoutOptions = {
      ...request.options,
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
    return request.options.packComponents === false
      ? positions
      : packDisconnectedComponents(request.nodes, request.edges, positions);
  } finally {
    cy.destroy();
  }
}
