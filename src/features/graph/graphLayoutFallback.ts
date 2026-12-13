// S5-GRAPH-1: deterministic fallback used when the layout worker cannot be
// created or fails. cytoscape/fcose are imported lazily so the renderer only
// pays for them when the worker path is unavailable.

import type {
  GraphLayoutPosition,
  GraphLayoutRequestPayload,
} from './graphLayoutMessages.ts';
import { runHeadlessGraphLayout } from './graphLayoutHeadless.ts';

export async function runMainThreadGraphLayout(
  request: GraphLayoutRequestPayload,
): Promise<GraphLayoutPosition[]> {
  const cytoscapeModule = await import('cytoscape');
  const fcoseModule = await import('cytoscape-fcose');
  const cytoscape = cytoscapeModule.default;
  const fcose = fcoseModule.default;

  cytoscape.use(fcose);

  return runHeadlessGraphLayout(cytoscape, request);
}
