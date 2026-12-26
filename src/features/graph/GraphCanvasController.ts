import type { Core, ElementDefinition } from 'cytoscape';
import type { GraphNoteHealthIssue, KnowledgeGraphSnapshot, KnowledgeGraphEdgeType, KnowledgeGraphNodeType } from '../../types/knowledgeGraph.ts';
import type { RunGraphLayoutOptions, runGraphLayout } from './graphLayout.ts';
import { isDegenerateGraphTopologyLayout, resolveGraphUpdateLayoutStrategy } from './graphLayoutMessages.ts';
import {
  aggregateGraphByCategory,
  buildGraphElements,
  clampGraphLabel,
  resolveLodRatio,
  resolveZoomLabelBudget,
  selectLodVisibleEdgeIds,
  selectNonOverlappingLabelIds,
  shouldHideEdgesOnViewport,
  type GraphElementOptions,
  type ScreenSpaceLabelCandidate,
} from './graphPresentation.ts';

interface CanvasPorts {
  hasSize: () => boolean;
  restore: (cy: Core, signature: string) => number;
  layout: typeof runGraphLayout;
  cancelLayout: () => void;
  onLayout: (result: NonNullable<Awaited<ReturnType<typeof runGraphLayout>>>) => void;
}

function setsEqual(left: Set<string>, right: Set<string>) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

export class GraphCanvasController {
  readonly cy: Core;
  private readonly ports: CanvasPorts;
  private nodeIds = new Set<string>();
  private edgeIds = new Set<string>();
  private scope = '';
  private layoutOptions: RunGraphLayoutOptions = { mode: 'global' };
  private pending?: RunGraphLayoutOptions;
  private running = false;
  private adjusted = false;
  private preserveScope = false;
  private lodActive = false;
  private lodApplied = { ratio: -1, edgeCount: -1 };
  private layoutTimer?: ReturnType<typeof setTimeout>;
  private labelTimer?: ReturnType<typeof setTimeout>;
  private generation = 0;

  constructor(cy: Core, ports: CanvasPorts) {
    this.cy = cy;
    this.ports = ports;
  }

  static filterSnapshot(
    facetedSnapshot: KnowledgeGraphSnapshot,
    enabledNodeTypes: Partial<Record<KnowledgeGraphNodeType, boolean>>,
    enabledEdgeTypes: Partial<Record<KnowledgeGraphEdgeType, boolean>>,
    preferences: { aggregateEnabled: boolean; aggregateThreshold: number },
    expandedCategoryIds: ReadonlySet<string>,
    uncategorizedLabel: string,
  ) {
    const visiblePaperCount = facetedSnapshot.nodes.filter(
      (node) => node.type === 'paper' && enabledNodeTypes.paper,
    ).length;
    const shouldAggregate = preferences.aggregateEnabled
      && visiblePaperCount > preferences.aggregateThreshold;

    // 聚合需要分类节点作为簇标签/成员边；即使“分类”未勾选也临时纳入，
    // 聚合结果只输出超节点 + 展开后的论文节点。
    const allowedNodeIds = new Set(
      facetedSnapshot.nodes
        .filter((node) => enabledNodeTypes[node.type] || (shouldAggregate && node.type === 'category'))
        .map((node) => node.id),
    );
    const filtered: KnowledgeGraphSnapshot = {
      ...facetedSnapshot,
      nodes: facetedSnapshot.nodes.filter((node) => allowedNodeIds.has(node.id)),
      edges: facetedSnapshot.edges.filter((edge) =>
        enabledEdgeTypes[edge.type]
        && allowedNodeIds.has(edge.source)
        && allowedNodeIds.has(edge.target)),
    };

    if (!shouldAggregate) return filtered;
    return aggregateGraphByCategory(filtered, {
      expandedCategoryIds,
      uncategorizedLabel,
    });
  }

  preserveNextRelationView() {
    this.preserveScope = true;
  }

  syncSnapshot(
    displaySnapshot: KnowledgeGraphSnapshot,
    graphScopeKey: string,
    layout: RunGraphLayoutOptions,
    style: GraphElementOptions,
  ) {
    const { cy } = this;
    const { mode: layoutMode, signature: graphSignature } = layout;
    const renderer = (cy as unknown as { renderer?: () => { hideEdgesOnViewport?: boolean } }).renderer?.();
    if (renderer) {
      renderer.hideEdgesOnViewport = shouldHideEdgesOnViewport(displaySnapshot.nodes.length);
    }

    this.lodApplied = { ratio: -1, edgeCount: -1 };
    const elements = buildGraphElements(displaySnapshot, style);
    const nextNodeIds = new Set(displaySnapshot.nodes.map((node) => node.id));
    const nextEdgeIds = new Set(displaySnapshot.edges.map((edge) => edge.id));
    const nodesChanged = !setsEqual(this.nodeIds, nextNodeIds);
    const layoutModeChanged = this.layoutOptions.mode !== layoutMode;
    const scopeChanged = this.scope !== graphScopeKey && !this.preserveScope;
    this.preserveScope = false;
    this.layoutOptions = layout;

    cy.batch(() => {
      if (nodesChanged || layoutModeChanged || scopeChanged) {
        this.cancelLayout();
        const previousPositions = new Map(
          cy.nodes().map((node) => [node.id(), { ...node.position() }]),
        );
        const previousNodeIds = new Set(previousPositions.keys());
        const previousEdges = cy.edges().map((edge) => ({
          source: edge.source().id(),
          target: edge.target().id(),
        }));
        const previousPositionList = Array.from(previousPositions.entries(), ([id, position]) => ({
          id,
          x: position.x,
          y: position.y,
        }));
        const previousPositionsDegenerate = previousPositionList.length > 0 && (
          previousPositionList.every((point) => point.x === 0 && point.y === 0)
          || isDegenerateGraphTopologyLayout(previousPositionList, previousEdges)
        );
        const layoutDecision = resolveGraphUpdateLayoutStrategy({
          previousNodeIds,
          nextNodeIds,
          scopeChanged,
          layoutModeChanged,
          previousPositionsDegenerate,
        });
        cy.elements().remove();
        cy.add(elements as ElementDefinition[]);
        this.nodeIds = nextNodeIds;
        this.edgeIds = nextEdgeIds;
        this.scope = graphScopeKey;

        if (nextNodeIds.size === 0) {
          this.pending = undefined;
          return;
        }

        for (const node of cy.nodes()) {
          const previous = previousPositions.get(node.id());
          if (previous) node.position(previous);
        }

        if (layoutDecision.strategy === 'full') {
          const radial = layoutMode === 'local' && layout.localLayout === 'radial';
          this.adjusted = false;
          if (layoutDecision.useCache && graphSignature && !radial
            && this.ports.restore(cy, graphSignature) === nextNodeIds.size) {
            this.pending = undefined;
            if (this.ports.hasSize()) this.fit();
            return;
          }
          this.rerunLayout(layout);
          return;
        }

        this.placeNewNodes(displaySnapshot, previousPositions);
        this.layoutTimer = setTimeout(() => {
          this.layoutTimer = undefined;
          this.rerunLayout({ ...this.layoutOptions, incremental: true, fit: false });
        }, 0);
        return;
      }

      const dataById = new Map(elements.map(({ data }) => [String(data.id), data]));
      for (const edgeId of this.edgeIds) {
        if (!nextEdgeIds.has(edgeId)) cy.$id(edgeId).remove();
      }
      for (const edge of displaySnapshot.edges) {
        const edgeData = dataById.get(edge.id) ?? edge;
        const existing = cy.$id(edge.id);
        if (existing.empty()) {
          cy.add({ data: edgeData } as ElementDefinition);
        } else {
          if (existing.data('source') !== edge.source || existing.data('target') !== edge.target) {
            existing.move({ source: edge.source, target: edge.target });
          }
          existing.data(edgeData);
        }
      }
      for (const node of displaySnapshot.nodes) {
        const element = cy.$id(node.id);
        const data = dataById.get(node.id);
        if (element.nonempty() && data) element.data(data);
      }
      this.edgeIds = nextEdgeIds;
      this.scope = graphScopeKey;
    });

    this.scheduleLabels();
  }

  private placeNewNodes(displaySnapshot: KnowledgeGraphSnapshot, previousPositions: Map<string, { x: number; y: number }>) {
    const { cy } = this;
    const occupiedBuckets = new Map<string, number>();
    const toBucketKey = (x: number, y: number) => `${Math.round(x * 1000)}:${Math.round(y * 1000)}`;
    for (const position of previousPositions.values()) {
      const key = toBucketKey(position.x, position.y);
      occupiedBuckets.set(key, (occupiedBuckets.get(key) ?? 0) + 1);
    }
    const reserveDistinctPosition = (x: number, y: number) => {
      const baseKey = toBucketKey(x, y);
      const count = occupiedBuckets.get(baseKey) ?? 0;
      occupiedBuckets.set(baseKey, count + 1);
      if (count === 0) return { x, y };
      const angle = count * 2.399963229728653;
      const radius = 14 * Math.sqrt(count);
      const nextX = x + Math.cos(angle) * radius;
      const nextY = y + Math.sin(angle) * radius;
      const nextKey = toBucketKey(nextX, nextY);
      occupiedBuckets.set(nextKey, (occupiedBuckets.get(nextKey) ?? 0) + 1);
      return { x: nextX, y: nextY };
    };

    const neighbors = new Map<string, Array<{ x: number; y: number }>>();
    for (const edge of displaySnapshot.edges) {
      const sourcePosition = previousPositions.get(edge.source);
      const targetPosition = previousPositions.get(edge.target);
      if (sourcePosition) {
        const list = neighbors.get(edge.target) ?? [];
        list.push(sourcePosition);
        neighbors.set(edge.target, list);
      }
      if (targetPosition) {
        const list = neighbors.get(edge.source) ?? [];
        list.push(targetPosition);
        neighbors.set(edge.source, list);
      }
    }
    for (const node of cy.nodes()) {
      if (previousPositions.has(node.id())) continue;
      const list = neighbors.get(node.id());
      if (list?.length) {
        const avgX = list.reduce((sum, item) => sum + item.x, 0) / list.length;
        const avgY = list.reduce((sum, item) => sum + item.y, 0) / list.length;
        node.position(reserveDistinctPosition(avgX, avgY));
      }
    }
    let orphanIndex = 0;
    for (const node of cy.nodes()) {
      if (previousPositions.has(node.id()) || neighbors.get(node.id())?.length) continue;
      const angle = orphanIndex * 2.399963229728653;
      const radius = 120 + 24 * Math.sqrt(orphanIndex + 1);
      node.position(reserveDistinctPosition(Math.cos(angle) * radius, Math.sin(angle) * radius));
      orphanIndex += 1;
    }
  }

  private cancelLayout(dispose = false) {
    this.generation++;
    if (dispose || this.running) this.ports.cancelLayout();
    this.running = false;
    this.pending = undefined;
    clearTimeout(this.layoutTimer);
    this.layoutTimer = undefined;
  }

  rerunLayout(options = this.layoutOptions) {
    const { incremental = false, fit = !incremental } = options;
    this.cancelLayout();
    this.layoutOptions = options;
    if (!incremental) this.adjusted = false;
    if (!this.cy.nodes().length) return;
    if (!this.ports.hasSize()) {
      this.pending = options;
      return;
    }
    this.running = true;
    const generation = this.generation;
    const radial = options.mode === 'local' && options.localLayout === 'radial';
    void this.ports.layout(this.cy, {
      ...options,
      signature: radial ? undefined : options.signature,
      incremental,
      fit,
    }).then((result) => {
      if (generation !== this.generation || this.cy.destroyed()) return;
      this.running = false;
      if (result) this.ports.onLayout(result);
      this.scheduleLabels();
    });
  }

  resize() {
    this.cy.resize();
    if (!this.ports.hasSize() || !this.cy.nodes().length) return;
    if (this.pending) this.rerunLayout(this.pending);
    else if (!this.adjusted) this.fit();
    this.scheduleLabels();
  }

  markAdjusted() {
    this.adjusted = true;
  }

  fit() {
    this.adjusted = false;
    this.cy.fit(undefined, 36);
  }

  zoomBy(factor: number) {
    const { cy } = this;
    this.adjusted = true;
    cy.zoom({
      level: cy.zoom() * factor,
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
  }

  clearSelection() {
    this.cy.elements().removeClass('faded focused').unselect();
  }

  select(id: string) {
    const { cy } = this;
    const target = cy.$id(id);
    if (target.empty()) return false;
    this.clearSelection();
    target.select();
    cy.elements().addClass('faded');
    target.removeClass('faded').addClass('focused');
    const related = target.group() === 'nodes' ? target.neighborhood() : target.connectedNodes();
    related.removeClass('faded').addClass('focused');
    this.scheduleLabels();
    return true;
  }

  focusNode(id: string) {
    const { cy } = this;
    const target = cy.$id(id);
    if (target.empty() || !target.isNode() || !this.select(id)) return false;
    this.adjusted = true;
    cy.animate({ center: { eles: target }, zoom: Math.max(cy.zoom(), 1.05), duration: 260 });
    return true;
  }

  exportPng() {
    return this.cy.png({ output: 'blob', full: true, scale: 2 });
  }

  syncLod(displaySnapshot: KnowledgeGraphSnapshot, preferences: { lodEnabled: boolean; lodRatio: number }) {
    const { cy } = this;
    if (!preferences.lodEnabled) {
      this.lodActive = false;
      this.lodApplied = { ratio: -1, edgeCount: -1 };
      cy.edges().removeClass('lod-hidden');
      return;
    }
    const zoom = cy.zoom();
    // 迟滞区间 0.9 / 1.05，避免阈值附近抖动。
    if (!this.lodActive && zoom < 0.9) this.lodActive = true;
    else if (this.lodActive && zoom > 1.05) this.lodActive = false;

    if (!this.lodActive) {
      this.lodApplied = { ratio: -1, edgeCount: -1 };
      cy.edges().removeClass('lod-hidden');
      return;
    }
    // 三档 LOD：远看只留 10–20%，中距离约一半，近看恢复全部。
    const ratio = resolveLodRatio(zoom, preferences.lodRatio);
    if (
      this.lodApplied.ratio === ratio
      && this.lodApplied.edgeCount === displaySnapshot.edges.length
    ) {
      return;
    }
    this.lodApplied = { ratio, edgeCount: displaySnapshot.edges.length };
    const visible = selectLodVisibleEdgeIds(displaySnapshot.edges, ratio);
    cy.edges().forEach((edge) => {
      edge.toggleClass('lod-hidden', !visible.has(edge.id()));
    });
  }

  setHighlight(searchMatchIds: ReadonlySet<string>, spotlight: boolean) {
    const { cy } = this;
    this.scheduleLabels();
    if (searchMatchIds.size === 0) {
      cy.nodes().removeClass('search-match search-dim');
      return;
    }
    cy.nodes().forEach((element) => {
      const matched = searchMatchIds.has(element.id());
      element.toggleClass('search-match', matched);
      element.toggleClass('search-dim', !matched && spotlight);
    });
  }

  setHealthHighlight(activeNoteHealthCategory: GraphNoteHealthIssue | null) {
    const { cy } = this;
    this.scheduleLabels();
    if (!activeNoteHealthCategory) {
      cy.nodes().removeClass('health-alert health-dim');
      return;
    }
    cy.nodes().forEach((element) => {
      const nodeType = String(element.data('type') ?? '');
      const issues = element.data('healthIssues') as GraphNoteHealthIssue[] | undefined;
      const isAlert = nodeType === 'note' && Array.isArray(issues) && issues.includes(activeNoteHealthCategory);
      element.toggleClass('health-alert', isAlert);
      element.toggleClass('health-dim', !isAlert);
    });
  }

  scheduleLabels(delayMs = 20) {
    clearTimeout(this.labelTimer);
    this.labelTimer = setTimeout(() => this.syncLabels(), delayMs);
  }

  private syncLabels() {
    const { cy } = this;
    if (cy.destroyed()) return;
    const nodes = cy.nodes();
    const total = nodes.length;
    if (total === 0) return;
    const zoom = cy.zoom();
    const width = cy.width();
    const height = cy.height();
    const { maxLabels, maxChars } = resolveZoomLabelBudget(zoom, total);

    const candidates: ScreenSpaceLabelCandidate[] = [];
    const labelById = new Map<string, string>();
    nodes.forEach((element) => {
      const rendered = element.renderedPosition();
      const rawLabel = String(element.data('label') ?? '');
      const compact = clampGraphLabel(rawLabel, maxChars);
      labelById.set(element.id(), compact);
      // 仅对视口附近（带外扩缓冲）的节点做屏幕空间碰撞判定，提高缩放/平移响应速度。
      if (
        width > 0
        && height > 0
        && (rendered.x < -160 || rendered.x > width + 160 || rendered.y < -100 || rendered.y > height + 100)
      ) {
        return;
      }
      const degree = Number(element.data('degree')) || 0;
      const size = Number(element.data('size')) || 28;
      const isCluster = Boolean(element.data('isAggregatedCluster'));
      const pinned = element.selected()
        || element.hasClass('focused')
        || element.hasClass('search-match')
        || element.hasClass('health-alert');
      candidates.push({
        id: element.id(),
        x: rendered.x,
        y: rendered.y,
        priority: (isCluster ? 1000 : 0) + degree * 10 + size / 10,
        label: compact,
        nodeRadiusPx: (size * zoom) / 2,
        pinned,
      });
    });

    const visibleIds = selectNonOverlappingLabelIds(candidates, { maxLabels });
    cy.batch(() => {
      nodes.forEach((element) => {
        const nextText = visibleIds.has(element.id()) ? (labelById.get(element.id()) ?? '') : '';
        if (element.data('displayLabel') !== nextText) {
          element.data('displayLabel', nextText);
        }
      });
    });
  }

  dispose() {
    this.cancelLayout(true);
    clearTimeout(this.labelTimer);
    this.cy.destroy();
  }
}
