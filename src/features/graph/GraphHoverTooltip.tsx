import { memo, useSyncExternalStore, type RefObject } from 'react';
import type { KnowledgeGraphEdge, KnowledgeGraphNode } from '../../types/knowledgeGraph.ts';
import type { GraphHoverPayload } from './graphEvents.ts';
import { GraphTooltip } from './GraphTooltip.tsx';

export interface GraphHoverChannel {
  publish: (payload: GraphHoverPayload | null) => void;
  getSnapshot: () => GraphHoverPayload | null;
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
}

function areHoverPayloadsEqual(
  left: GraphHoverPayload | null,
  right: GraphHoverPayload | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.kind !== right.kind || left.x !== right.x || left.y !== right.y) return false;
  if (left.kind === 'node') return left.node?.id === right.node?.id;
  return left.edge?.id === right.edge?.id;
}

/**
 * Out-of-band hover state channel for the knowledge graph tooltip.
 * Throttles pointer-move updates to one notification per animation frame so
 * 60-120 Hz mousemove events only re-render this lightweight tooltip leaf,
 * never KnowledgeGraphWorkspace or GraphSidebar.
 */
export function createGraphHoverChannel(): GraphHoverChannel {
  let current: GraphHoverPayload | null = null;
  let pending: GraphHoverPayload | null = null;
  let hasPending = false;
  let rafId: number | null = null;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const cancelFrame = () => {
    if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
    }
    rafId = null;
  };

  const commit = (next: GraphHoverPayload | null) => {
    if (areHoverPayloadsEqual(current, next)) return;
    current = next;
    notify();
  };

  const flush = () => {
    rafId = null;
    if (!hasPending) return;
    const next = pending;
    pending = null;
    hasPending = false;
    commit(next);
  };

  const publish = (payload: GraphHoverPayload | null) => {
    if (payload === null) {
      cancelFrame();
      pending = null;
      hasPending = false;
      commit(null);
      return;
    }

    pending = payload;
    hasPending = true;

    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      flush();
      return;
    }

    if (rafId !== null) {
      return;
    }

    rafId = window.requestAnimationFrame(flush);
  };

  return {
    publish,
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      cancelFrame();
      pending = null;
      hasPending = false;
      current = null;
      listeners.clear();
    },
  };
}

export interface GraphHoverTooltipProps {
  channel: GraphHoverChannel;
  containerRef: RefObject<HTMLDivElement | null>;
  nodeById: ReadonlyMap<string, KnowledgeGraphNode>;
  displayNodeLabel: (node: Pick<KnowledgeGraphNode, 'type' | 'label'>) => string;
  edgeTypeLabel: (type: KnowledgeGraphEdge['type']) => string;
  ragStatusLabel: (status: KnowledgeGraphNode['ragStatus']) => string;
  l: (zh: string, en: string) => string;
}

export const GraphHoverTooltip = memo(function GraphHoverTooltip({
  channel,
  containerRef,
  nodeById,
  displayNodeLabel,
  edgeTypeLabel,
  ragStatusLabel,
  l,
}: GraphHoverTooltipProps) {
  const hover = useSyncExternalStore(
    channel.subscribe,
    channel.getSnapshot,
    channel.getSnapshot,
  );

  return (
    <GraphTooltip
      hover={hover}
      nodeById={nodeById}
      displayNodeLabel={displayNodeLabel}
      edgeTypeLabel={edgeTypeLabel}
      ragStatusLabel={ragStatusLabel}
      l={l}
      containerWidth={containerRef.current?.clientWidth ?? 800}
    />
  );
});
