// S5-GRAPH-1: pure helpers for the off-thread fcose layout.
//
// This module deliberately imports no cytoscape code so Node tests can exercise
// the worker protocol, the adaptive iteration budget and the position mapping.

export const GRAPH_LAYOUT_WORKER_PROTOCOL = 1;

export type FcoseQuality = 'draft' | 'default' | 'proof';

export interface FcoseLayoutOptions {
  name: 'fcose';
  quality: FcoseQuality;
  randomize: boolean;
  animate: boolean;
  fit: boolean;
  padding: number;
  nodeRepulsion: number;
  idealEdgeLength: number;
  edgeElasticity: number;
  gravity: number;
  numIter: number;
  packComponents: boolean;
  tile: boolean;
  nodeDimensionsIncludeLabels: boolean;
  uniformNodeDimensions?: boolean;
  /** 力参数（B6.5）；worker 会按节点/边类型换算成 fcose 函数。 */
  forces?: GraphForceSettings;
}

export interface GraphForceSettings {
  /** 聚集力 0–1。 */
  gravity: number;
  /** 斥力 0–20；10 对应论文节点 40k。 */
  repulsion: number;
  /** 连线长度 30–500；默认 180。 */
  edgeLength: number;
}

export const DEFAULT_GRAPH_FORCES: GraphForceSettings = {
  gravity: 0.3,
  repulsion: 10,
  edgeLength: 180,
};

export function normalizeGraphForces(input?: Partial<GraphForceSettings> | null): GraphForceSettings {
  const number = (value: unknown, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    gravity: Math.max(0, Math.min(1, number(input?.gravity, DEFAULT_GRAPH_FORCES.gravity))),
    repulsion: Math.max(0, Math.min(20, number(input?.repulsion, DEFAULT_GRAPH_FORCES.repulsion))),
    edgeLength: Math.max(30, Math.min(500, number(input?.edgeLength, DEFAULT_GRAPH_FORCES.edgeLength))),
  };
}

/** 论文节点斥力基准 40k（repulsion=10）；标签/分类锚点 3×，机构 1.5×，笔记 0.75×。 */
export function resolveNodeRepulsion(forces: GraphForceSettings, type?: string): number {
  const base = Math.max(1000, 400 * forces.repulsion * forces.repulsion);
  if (type === 'tag' || type === 'category') return base * 3;
  if (type === 'institution') return base * 1.5;
  if (type === 'note') return base * 0.75;
  return base;
}

/** 语义 110 / 引用 140 / 跨机构合著 160 / 标签分类 220 的基准比值，随 UI 连线长度缩放。 */
export function resolveIdealEdgeLength(forces: GraphForceSettings, type?: string): number {
  const factor = type === 'related_by_embedding'
    ? 110 / 180
    : type === 'paper_cites_paper' || type === 'paper_reference' || type === 'cites_institution'
      ? 140 / 180
      : type === 'co_author_institution'
        ? 160 / 180
        : type === 'paper_tag' || type === 'note_tag' || type === 'paper_category'
          ? 220 / 180
          : 1;
  return forces.edgeLength * factor;
}

export function resolveEdgeElasticity(type?: string): number {
  if (type === 'paper_tag' || type === 'note_tag' || type === 'paper_category') return 0.08;
  if (type === 'related_by_embedding') return 0.16;
  if (type === 'co_author_institution' || type === 'cites_institution') return 0.22;
  return 0.2;
}

export interface GraphLayoutNodeInput {
  id: string;
  type?: string;
  size?: number;
  degree?: number;
  x?: number;
  y?: number;
}

export interface GraphLayoutEdgeInput {
  source: string;
  target: string;
  type?: string;
  weight?: number;
}

export interface GraphLayoutRequestPayload {
  nodes: GraphLayoutNodeInput[];
  edges: GraphLayoutEdgeInput[];
  options: FcoseLayoutOptions;
}

export interface GraphLayoutPosition {
  id: string;
  x: number;
  y: number;
}

export interface GraphLayoutWorkerMessage {
  id: number;
  protocol: number;
  request: GraphLayoutRequestPayload;
}

export interface GraphLayoutWorkerSuccess {
  id: number;
  protocol: number;
  ok: true;
  positions: GraphLayoutPosition[];
  durationMs: number;
}

export interface GraphLayoutWorkerFailure {
  id: number;
  protocol: number;
  ok: false;
  error: string;
  durationMs?: number;
}

export type GraphLayoutWorkerResponse = GraphLayoutWorkerSuccess | GraphLayoutWorkerFailure;

export interface LayoutBudget {
  quality: FcoseQuality;
  numIter: number;
}

/**
 * Graph-size driven budget. Up to 500 nodes keeps the historical proof/2500
 * settings; larger graphs trade solver quality for a bounded wall clock so a
 * 10k-node graph still finishes inside the UI budget. Thresholds are measured
 * with the headless fcose build on Node 24 (see tests/graphSnapshotScale).
 */
export const LAYOUT_BUDGET_TIERS: ReadonlyArray<LayoutBudget & { maxNodes: number }> = [
  { maxNodes: 500, quality: 'proof', numIter: 2500 },
  { maxNodes: 1500, quality: 'default', numIter: 1200 },
  // 不用 fcose 的 draft：draft + randomize:false 会读取未生成的 spectralResult 并崩溃。
  { maxNodes: 3000, quality: 'default', numIter: 600 },
  { maxNodes: 7000, quality: 'default', numIter: 300 },
  { maxNodes: Number.POSITIVE_INFINITY, quality: 'default', numIter: 120 },
];

export function resolveLayoutBudget(nodeCount: number): LayoutBudget {
  const count = Number.isFinite(nodeCount) ? Math.max(0, Math.floor(nodeCount)) : 0;

  for (const tier of LAYOUT_BUDGET_TIERS) {
    if (count <= tier.maxNodes) {
      return { quality: tier.quality, numIter: tier.numIter };
    }
  }

  // LAYOUT_BUDGET_TIERS ends with Infinity, so this is unreachable; keep a
  // deterministic fallback so a future edit cannot return undefined.
  return { quality: 'default', numIter: 120 };
}

export function buildFcoseLayoutOptions(
  nodeCount: number,
  forcesInput?: Partial<GraphForceSettings> | null,
  extra: { packComponents?: boolean; incremental?: boolean } = {},
): FcoseLayoutOptions {
  const budget = resolveLayoutBudget(nodeCount);
  // 增量刷新只做一次 bounded 的随机化关闭布局，避免每次新增节点都全量重排。
  const numIter = extra.incremental ? Math.min(budget.numIter, 600) : budget.numIter;
  const forces = normalizeGraphForces(forcesInput);

  // 0.4.43：`randomize:false` 会让 fcose 走 pure-incremental 分支，它只沿既有
  // 弹簧松弛、不做谱初始化；起始点共线（全 0 或黄金角螺旋退化）时会保持一维，
  // 196 节点全部落在 y=x 上变成一条斜线。全量布局必须让 fcose 自己做谱初始化；
  // 增量刷新仍保持 randomize:false，才能让已有节点不被整体重排。
  const randomize = extra.incremental !== true;

  return {
    name: 'fcose',
    quality: budget.quality,
    numIter,
    randomize,
    // The worker never animates; the main thread applies a preset layout.
    animate: false,
    fit: false,
    padding: 36,
    nodeRepulsion: resolveNodeRepulsion(forces, 'paper'),
    idealEdgeLength: forces.edgeLength,
    edgeElasticity: 0.2,
    gravity: forces.gravity,
    packComponents: extra.packComponents !== false,
    tile: extra.packComponents !== false,
    nodeDimensionsIncludeLabels: true,
    uniformNodeDimensions: false,
    forces,
  };
}

/**
 * Worker positions become the input of a preset layout, so coordinates must be
 * finite and ids must be non-empty. Invalid entries are dropped rather than
 * failing the whole layout; a non-array payload returns null so the caller can
 * fall back to the main thread.
 */
export function normalizeLayoutPositions(raw: unknown): GraphLayoutPosition[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }

  const byId = new Map<string, GraphLayoutPosition>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }

    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : '';
    const x = Number(record.x);
    const y = Number(record.y);
    if (!id || !Number.isFinite(x) || !Number.isFinite(y)) {
      continue;
    }

    byId.set(id, { id, x, y });
  }

  return Array.from(byId.values());
}

export function positionsToMap(
  positions: readonly GraphLayoutPosition[],
): Map<string, { x: number; y: number }> {
  const map = new Map<string, { x: number; y: number }>();
  for (const position of positions) {
    map.set(position.id, { x: position.x, y: position.y });
  }
  return map;
}

interface ComponentBounds {
  ids: string[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * fcose 的 packComponents 只有在注册 layout-utilities 时才生效；这里自己按
 * 连通分量做 shelf packing，避免 8 个分量散落在画布各处。
 */
export function packDisconnectedComponents(
  nodes: readonly GraphLayoutNodeInput[],
  edges: readonly GraphLayoutEdgeInput[],
  positions: readonly GraphLayoutPosition[],
  options: { gap?: number; maxRowWidth?: number } = {},
): GraphLayoutPosition[] {
  if (positions.length < 2) return [...positions];

  const parent = new Map<string, string>();
  for (const node of nodes) parent.set(node.id, node.id);
  const find = (value: string): string => {
    let current = value;
    while (parent.get(current) !== current) {
      parent.set(current, parent.get(parent.get(current) as string) as string);
      current = parent.get(current) as string;
    }
    return current;
  };
  const union = (left: string, right: string) => {
    if (!parent.has(left) || !parent.has(right)) return;
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };
  for (const edge of edges) union(edge.source, edge.target);

  const groups = new Map<string, GraphLayoutPosition[]>();
  for (const position of positions) {
    if (!parent.has(position.id)) parent.set(position.id, position.id);
    const root = find(position.id);
    const group = groups.get(root) ?? [];
    group.push(position);
    groups.set(root, group);
  }

  const bounds: ComponentBounds[] = [...groups.values()].map((group) => ({
    ids: group.map((position) => position.id),
    minX: Math.min(...group.map((position) => position.x)),
    minY: Math.min(...group.map((position) => position.y)),
    maxX: Math.max(...group.map((position) => position.x)),
    maxY: Math.max(...group.map((position) => position.y)),
  }));
  if (bounds.length <= 1) return [...positions];

  const gap = Math.max(0, Number(options.gap) || 60);
  const byId = new Map(positions.map((position) => [position.id, position]));

  const connectedBounds = bounds.filter((item) => item.ids.length > 1);
  const singletonBounds = bounds
    .filter((item) => item.ids.length === 1)
    .sort((left, right) => left.ids[0].localeCompare(right.ids[0]));

  // 将大量孤立单节点排成紧凑二维网格簇，避免在主图上下拉成一条横贯画布的生硬直线。
  const placeSingletonGrid = (
    items: readonly ComponentBounds[],
    originX: number,
    originY: number,
    spacing: number,
  ): GraphLayoutPosition[] => {
    if (items.length === 0) return [];
    const cols = items.length <= 2
      ? items.length
      : Math.max(2, Math.ceil(Math.sqrt(items.length * 1.35)));
    return items.map((item, index) => ({
      id: item.ids[0],
      x: originX + (index % cols) * spacing,
      y: originY + Math.floor(index / cols) * spacing,
    }));
  };

  if (connectedBounds.length === 0) {
    const singletonSpacing = Math.max(gap, 80);
    return placeSingletonGrid(singletonBounds, 0, 0, singletonSpacing);
  }

  const totalConnectedArea = connectedBounds.reduce(
    (sum, item) => sum + (item.maxX - item.minX + gap) * (item.maxY - item.minY + gap),
    0,
  );
  const maxRowWidth = Math.max(
    Number(options.maxRowWidth) || 0,
    1600,
    Math.sqrt(Math.max(1, totalConnectedArea)) * 1.5,
  );
  const ordered = connectedBounds
    .slice()
    .sort((left, right) => (
      (right.maxX - right.minX) * (right.maxY - right.minY)
      - (left.maxX - left.minX) * (left.maxY - left.minY)
      || left.ids[0].localeCompare(right.ids[0])
    ));

  const packWithRowWidth = (rowWidth: number): GraphLayoutPosition[] => {
    let cursorX = 0;
    let cursorY = 0;
    let rowHeight = 0;
    const result: GraphLayoutPosition[] = [];

    for (const item of ordered) {
      const width = item.maxX - item.minX;
      const height = item.maxY - item.minY;
      if (cursorX > 0 && cursorX + width > rowWidth) {
        cursorX = 0;
        cursorY += rowHeight + gap;
        rowHeight = 0;
      }
      const offsetX = cursorX - item.minX;
      const offsetY = cursorY - item.minY;
      for (const id of item.ids) {
        const position = byId.get(id);
        if (!position) continue;
        result.push({ id, x: position.x + offsetX, y: position.y + offsetY });
      }
      cursorX += width + gap;
      rowHeight = Math.max(rowHeight, height);
    }

    return result;
  };

  let packedConnected = packWithRowWidth(maxRowWidth);
  if (
    !options.maxRowWidth
    && connectedBounds.length >= 3
    && isDegenerateGraphLayout(packedConnected)
  ) {
    const maxComponentWidth = connectedBounds.reduce(
      (max, item) => Math.max(max, item.maxX - item.minX),
      0,
    );
    const compactRowWidth = Math.max(
      maxComponentWidth,
      Math.sqrt(Math.max(1, totalConnectedArea)) - gap * 0.5,
    );
    const repacked = packWithRowWidth(compactRowWidth);
    if (!isDegenerateGraphLayout(repacked)) {
      packedConnected = repacked;
    }
  }

  if (singletonBounds.length === 0) {
    return packedConnected;
  }

  const connectedMinX = Math.min(...packedConnected.map((position) => position.x));
  const connectedMaxX = Math.max(...packedConnected.map((position) => position.x));
  const connectedMinY = Math.min(...packedConnected.map((position) => position.y));
  const connectedMaxY = Math.max(...packedConnected.map((position) => position.y));
  const connectedWidth = connectedMaxX - connectedMinX;
  const connectedHeight = connectedMaxY - connectedMinY;
  const singletonSpacing = Math.max(gap, 72);
  const blockGap = Math.max(gap, 72);

  // 主图较宽时将孤立节点网格放在下方，较窄时放在右侧，保持外围聚类紧凑且与主图至少相隔 gap。
  const placeBelow = connectedWidth >= connectedHeight;
  const originX = placeBelow ? connectedMinX : connectedMaxX + blockGap;
  const originY = placeBelow ? connectedMaxY + blockGap : connectedMinY;
  const packedSingletons = placeSingletonGrid(singletonBounds, originX, originY, singletonSpacing);

  return [...packedConnected, ...packedSingletons];
}

export type ParsedLayoutWorkerResponse =
  | { id: number; ok: true; positions: GraphLayoutPosition[] }
  | { id: number; ok: false; error: string };

/** Validate a raw worker message; used by the main-thread layout client. */
export function parseLayoutWorkerResponse(raw: unknown): ParsedLayoutWorkerResponse | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const record = raw as Record<string, unknown>;
  if (record.protocol !== GRAPH_LAYOUT_WORKER_PROTOCOL) {
    return null;
  }

  const id = Number(record.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return null;
  }

  if (record.ok === true) {
    const positions = normalizeLayoutPositions(record.positions);
    return positions ? { id, ok: true, positions } : null;
  }

  if (record.ok === false) {
    const error = typeof record.error === 'string' && record.error.trim()
      ? record.error
      : 'Graph layout worker failed';
    return { id, ok: false, error };
  }

  return null;
}

export interface GraphPoint2D {
  x: number;
  y: number;
}

export const DEGENERATE_LAYOUT_MIN_NODES = 4;
export const DEGENERATE_LAYOUT_MIN_MAJOR = 1e-3;
export const DEGENERATE_LAYOUT_MIN_ASPECT_RATIO = 0.05;

export function computeGraphLayoutSpread(
  positions: readonly GraphPoint2D[],
): { major: number; minor: number } {
  const count = positions.length;
  if (count === 0) {
    return { major: 0, minor: 0 };
  }

  let sumX = 0;
  let sumY = 0;
  for (const point of positions) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return { major: Number.NaN, minor: Number.NaN };
    }
    sumX += point.x;
    sumY += point.y;
  }
  const meanX = sumX / count;
  const meanY = sumY / count;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const point of positions) {
    const dx = point.x - meanX;
    const dy = point.y - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  sxx /= count;
  syy /= count;
  sxy /= count;

  const trace = sxx + syy;
  const halfDiff = (sxx - syy) / 2;
  const disc = Math.hypot(halfDiff, sxy);
  const lambdaMax = trace / 2 + disc;
  const lambdaMin = trace / 2 - disc;

  return {
    major: Math.sqrt(Math.max(0, lambdaMax)),
    minor: Math.sqrt(Math.max(0, lambdaMin)),
  };
}

/**
 * 检测节点坐标是否退化为单点或准一维共线（如 45° 对角斜线）。
 * 1–3 个节点天然可能共线，直接豁免返回 false。
 */
export function isDegenerateGraphLayout(
  positions: readonly GraphPoint2D[],
): boolean {
  if (positions.length < DEGENERATE_LAYOUT_MIN_NODES) {
    return false;
  }

  const { major, minor } = computeGraphLayoutSpread(positions);
  return !Number.isFinite(major)
    || !Number.isFinite(minor)
    || major < DEGENERATE_LAYOUT_MIN_MAJOR
    || minor / major < DEGENERATE_LAYOUT_MIN_ASPECT_RATIO;
}

/**
 * 拓扑感知退化检测：先判定整体坐标是否退化，再按连通分量逐一检测。
 * 防止「主连通分量塌缩成 45° 斜线，但大量孤立节点平铺拉高全局短轴比」导致的漏检。
 */
export function isDegenerateGraphTopologyLayout(
  positions: readonly GraphLayoutPosition[],
  edges?: readonly Pick<GraphLayoutEdgeInput, 'source' | 'target'>[],
): boolean {
  if (isDegenerateGraphLayout(positions)) {
    return true;
  }
  if (!edges || edges.length === 0 || positions.length < DEGENERATE_LAYOUT_MIN_NODES) {
    return false;
  }

  const parent = new Map<string, string>();
  for (const position of positions) {
    parent.set(position.id, position.id);
  }
  const find = (value: string): string => {
    let current = value;
    while (parent.get(current) !== current) {
      const next = parent.get(current) as string;
      parent.set(current, parent.get(next) as string);
      current = next;
    }
    return current;
  };
  const union = (left: string, right: string) => {
    if (left === right || !parent.has(left) || !parent.has(right)) return;
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };

  for (const edge of edges) {
    union(edge.source, edge.target);
  }

  const groups = new Map<string, GraphLayoutPosition[]>();
  for (const position of positions) {
    const root = find(position.id);
    const group = groups.get(root) ?? [];
    group.push(position);
    groups.set(root, group);
  }

  for (const group of groups.values()) {
    if (group.length >= DEGENERATE_LAYOUT_MIN_NODES && isDegenerateGraphLayout(group)) {
      return true;
    }
  }

  return false;
}

/**
 * 确定性二维黄金角螺旋兜底坐标：当 fcose 重试后仍产出退化布局时使用，
 * 确保任意节点集合都稳定铺开在二维平面中。
 */
export function buildDeterministic2DFallbackPositions(
  nodes: readonly GraphLayoutNodeInput[],
  edges?: readonly GraphLayoutEdgeInput[],
  options?: { packComponents?: boolean; gap?: number },
): GraphLayoutPosition[] {
  const spiral: GraphLayoutPosition[] = nodes.map((node, index) => {
    const angle = index * 2.399963229728653;
    const radius = 56 * Math.sqrt(index + 1);
    return {
      id: node.id,
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
    };
  });

  if (options?.packComponents !== false && edges && edges.length > 0) {
    return packDisconnectedComponents(
      nodes,
      edges,
      spiral,
      options?.gap ? { gap: options.gap } : undefined,
    );
  }

  return spiral;
}

export interface GraphUpdateLayoutStrategyInput {
  previousNodeIds: ReadonlySet<string>;
  nextNodeIds: ReadonlySet<string>;
  scopeChanged: boolean;
  layoutModeChanged: boolean;
  previousPositionsDegenerate?: boolean;
}

export type GraphUpdateLayoutMode = 'full' | 'incremental';

export interface GraphUpdateLayoutDecision {
  strategy: GraphUpdateLayoutMode;
  useCache: boolean;
  incremental: boolean;
  fit: boolean;
  overlapRatio: number;
}

export const GRAPH_INCREMENTAL_MIN_OVERLAP_RATIO = 0.5;

/**
 * 判定图谱节点集合更新应走「缓存恢复/全量重排 + fit」还是「原地增量松弛」。
 * 首次渲染、布局模式变化、筛选/社区/视图作用域变化、既有坐标退化、或新旧节点重合度低于 50% 时，
 * 均走全量策略（先尝试合法缓存，未命中则全量谱布局并自动 fit）。
 */
export function resolveGraphUpdateLayoutStrategy(
  input: GraphUpdateLayoutStrategyInput,
): GraphUpdateLayoutDecision {
  const {
    previousNodeIds,
    nextNodeIds,
    scopeChanged,
    layoutModeChanged,
    previousPositionsDegenerate,
  } = input;
  const denominator = Math.max(previousNodeIds.size, nextNodeIds.size);
  let overlapCount = 0;
  if (previousNodeIds.size > 0 && nextNodeIds.size > 0) {
    const [smaller, larger] = previousNodeIds.size <= nextNodeIds.size
      ? [previousNodeIds, nextNodeIds]
      : [nextNodeIds, previousNodeIds];
    for (const id of smaller) {
      if (larger.has(id)) overlapCount += 1;
    }
  }
  const overlapRatio = denominator > 0 ? overlapCount / denominator : 0;

  const requireFullLayout = previousNodeIds.size === 0
    || layoutModeChanged
    || scopeChanged
    || previousPositionsDegenerate === true
    || overlapCount === 0
    || overlapRatio < GRAPH_INCREMENTAL_MIN_OVERLAP_RATIO;

  if (requireFullLayout) {
    return {
      strategy: 'full',
      useCache: true,
      incremental: false,
      fit: true,
      overlapRatio,
    };
  }

  return {
    strategy: 'incremental',
    useCache: false,
    incremental: true,
    fit: false,
    overlapRatio,
  };
}
