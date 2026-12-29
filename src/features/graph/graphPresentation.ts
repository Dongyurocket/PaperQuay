// B7.3: pure snapshot → Cytoscape presentation helpers.
//
// Everything here is deterministic and free of cytoscape/DOM imports so Node
// tests can lock the visual contract: node shape/color, progress rings, edge
// curves, LOD budgets, search matching and scale aggregation.

import type {
  GraphNoteHealthIssue,
  KnowledgeGraphEdge,
  KnowledgeGraphEdgeType,
  KnowledgeGraphNode,
  KnowledgeGraphNodeType,
  KnowledgeGraphSnapshot,
} from '../../types/knowledgeGraph.ts';

export type GraphColorMode = 'type' | 'category' | 'year' | 'cluster';

export type GraphNodeShape =
  | 'ellipse'
  | 'round-rectangle'
  | 'diamond'
  | 'hexagon'
  | 'rectangle'
  | 'octagon';

export const GRAPH_NODE_COLORS: Record<KnowledgeGraphNodeType, string> = {
  paper: '#2563eb',
  note: '#16a34a',
  tag: '#d97706',
  category: '#7c3aed',
  reference: '#64748b',
  institution: '#0d9488',
};

export const GRAPH_EDGE_COLORS: Record<KnowledgeGraphEdgeType, string> = {
  related_by_embedding: '#0ea5e9',
  note_paper: '#22c55e',
  note_link: '#84cc16',
  paper_tag: '#f59e0b',
  note_tag: '#eab308',
  paper_category: '#8b5cf6',
  paper_cites_paper: '#ef4444',
  paper_reference: '#64748b',
  co_author: '#06b6d4',
  co_author_institution: '#0891b2',
  cites_institution: '#f97316',
  custom_relation: '#14b8a6',
};

export const DARK_GRAPH_NODE_COLORS: typeof GRAPH_NODE_COLORS = {
  paper: '#80adff', note: '#65da93', tag: '#ffd079', category: '#b9a2ff',
  reference: '#b2c1d4', institution: '#69dfcc',
};

export const DARK_GRAPH_EDGE_COLORS: typeof GRAPH_EDGE_COLORS = {
  related_by_embedding: '#76cfff', note_paper: '#73e4a0', note_link: '#bfeb72',
  paper_tag: '#ffcd70', note_tag: '#f6df78', paper_category: '#c1a7ff',
  paper_cites_paper: '#ff9798', paper_reference: '#afbed0', co_author: '#7be7ef',
  co_author_institution: '#6ce0fa', cites_institution: '#ffac80', custom_relation: '#78e2ce',
};

export function graphEdgeSwatch(type: KnowledgeGraphEdgeType) {
  return `light-dark(${GRAPH_EDGE_COLORS[type]}, ${DARK_GRAPH_EDGE_COLORS[type]})`;
}

export function graphNodeSwatch(type: KnowledgeGraphNodeType) {
  return `light-dark(${GRAPH_NODE_COLORS[type]}, ${DARK_GRAPH_NODE_COLORS[type]})`;
}

export const ANNOTATION_EDGE_TYPES: ReadonlySet<KnowledgeGraphEdgeType> = new Set([
  'paper_tag',
  'note_tag',
  'paper_category',
]);

export const DIRECTIONAL_EDGE_TYPES: ReadonlySet<KnowledgeGraphEdgeType> = new Set([
  'paper_cites_paper',
  'paper_reference',
  'note_paper',
  'note_link',
  'cites_institution',
  'custom_relation',
]);

export const YEAR_BANDS: Array<{ min: number; max: number; color: string }> = [
  { min: Number.NEGATIVE_INFINITY, max: 2015, color: '#94a3b8' },
  { min: 2016, max: 2019, color: '#38bdf8' },
  { min: 2020, max: 2022, color: '#22c55e' },
  { min: 2023, max: 2024, color: '#f59e0b' },
  { min: 2025, max: Number.POSITIVE_INFINITY, color: '#ef4444' },
];

export const UNKNOWN_YEAR_COLOR = '#64748b';
export const UNCATEGORIZED_COLOR = '#64748b';

export function resolveNodeShape(type: KnowledgeGraphNodeType): GraphNodeShape {
  switch (type) {
    case 'note':
      return 'round-rectangle';
    case 'tag':
      return 'diamond';
    case 'category':
      return 'hexagon';
    case 'reference':
      return 'rectangle';
    case 'institution':
      return 'octagon';
    case 'paper':
    default:
      return 'ellipse';
  }
}

function parseYear(value: string | null | undefined): number | null {
  const match = String(value ?? '').match(/\b(1[89]\d{2}|20\d{2})\b/);
  return match ? Number(match[1]) : null;
}

export function resolveYearColor(year: string | null | undefined): string {
  const parsed = parseYear(year);
  if (parsed === null) return UNKNOWN_YEAR_COLOR;
  return YEAR_BANDS.find((band) => parsed >= band.min && parsed <= band.max)?.color ?? UNKNOWN_YEAR_COLOR;
}

export function resolveNodeColor(
  node: Pick<KnowledgeGraphNode, 'type' | 'color' | 'clusterColor' | 'year'>,
  mode: GraphColorMode,
): string {
  if (mode === 'cluster') {
    if (node.type === 'paper') return node.clusterColor || node.color || UNCATEGORIZED_COLOR;
    if (node.type === 'institution') return node.color || GRAPH_NODE_COLORS.institution;
    return GRAPH_NODE_COLORS[node.type];
  }

  if (mode === 'category') {
    if (node.type === 'paper') return node.color || UNCATEGORIZED_COLOR;
    if (node.type === 'institution') return node.color || GRAPH_NODE_COLORS.institution;
    return GRAPH_NODE_COLORS[node.type];
  }

  if (mode === 'year' && (node.type === 'paper' || node.type === 'reference')) {
    return resolveYearColor(node.year);
  }

  return GRAPH_NODE_COLORS[node.type];
}

export function edgePairKey(source: string, target: string): string {
  return source < target ? `${source}\u0000${target}` : `${target}\u0000${source}`;
}

export function computeEdgePairCounts(
  edges: readonly Pick<KnowledgeGraphEdge, 'source' | 'target'>[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const edge of edges) {
    const key = edgePairKey(edge.source, edge.target);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function resolveEdgeCurve(
  edge: Pick<KnowledgeGraphEdge, 'type' | 'source' | 'target'>,
  options: { multiEdge: boolean; nodeCount: number },
): 'bezier' | 'straight' | 'haystack' {
  if (options.multiEdge || DIRECTIONAL_EDGE_TYPES.has(edge.type)) {
    return 'bezier';
  }
  // 语义边要保留虚线，haystack 不支持虚线；规模大时仍用 straight 保证可读。
  if (edge.type === 'related_by_embedding') {
    return 'straight';
  }
  return options.nodeCount > 700 ? 'haystack' : 'bezier';
}

const PROGRESS_RING_CACHE = new Map<number, string>();
const PROGRESS_RING_BUCKETS = 20;
const PROGRESS_RING_COLOR = '#10b981';
const PROGRESS_RING_TRACK = 'rgba(100, 116, 139, 0.28)';

/**
 * 阅读进度外环：按 5% 分桶生成透明中心的 SVG data URI，最多 20 个缓存项。
 * Cytoscape 的 background-image 支持 data URI；比逐节点生成 SVG 便宜得多。
 */
export function buildProgressRingImage(progress: number | null | undefined): string {
  if (progress === null || progress === undefined || !Number.isFinite(Number(progress))) {
    return '';
  }

  const clamped = Math.max(0, Math.min(1, Number(progress)));
  const bucket = Math.round(clamped * PROGRESS_RING_BUCKETS);
  if (bucket <= 0) return '';

  const cached = PROGRESS_RING_CACHE.get(bucket);
  if (cached) return cached;

  const ratio = bucket / PROGRESS_RING_BUCKETS;
  const radius = 45;
  const circumference = 2 * Math.PI * radius;
  const dash = circumference * ratio;
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
    `<circle cx="50" cy="50" r="${radius}" fill="none" stroke="${PROGRESS_RING_TRACK}" stroke-width="7"/>`,
    `<circle cx="50" cy="50" r="${radius}" fill="none" stroke="${PROGRESS_RING_COLOR}" stroke-width="7"`,
    ` stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${circumference.toFixed(2)}"`,
    ' transform="rotate(-90 50 50)"/>',
    '</svg>',
  ].join('');
  const dataUri = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  PROGRESS_RING_CACHE.set(bucket, dataUri);
  return dataUri;
}

export function computeDegreeByNode(
  nodes: readonly Pick<KnowledgeGraphNode, 'id' | 'type'>[],
  edges: readonly Pick<KnowledgeGraphEdge, 'type' | 'source' | 'target'>[],
  options: { excludeAnnotations?: boolean } = {},
): Map<string, number> {
  const degree = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) {
    if (options.excludeAnnotations && ANNOTATION_EDGE_TYPES.has(edge.type)) continue;
    if (degree.has(edge.source)) degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    if (degree.has(edge.target)) degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  return degree;
}

// 标签抽稀：节点较少时全部标注；节点多时仅标 Top-K 高中心度枢纽并截断至 28 字，
// 悬浮/选中时自动展开完整标题，配合 2D 屏幕空间碰撞避让避免总览文字糊成一团。
export const LABEL_ALL_BELOW = 40;
export const HUB_LABEL_RATIO = 0.12;
export const MAX_OVERVIEW_HUB_LABELS = 24;
export const MAX_OVERVIEW_LABEL_CHARS = 28;
export const UNLINKED_PAPERS_CLUSTER_KEY = '__unlinked_papers__';
export const UNLINKED_PAPERS_CLUSTER_ID = `cluster:${UNLINKED_PAPERS_CLUSTER_KEY}`;

export function clampGraphLabel(
  rawLabel: string,
  maxChars = MAX_OVERVIEW_LABEL_CHARS,
): string {
  const normalized = String(rawLabel ?? '').replace(/\s+/g, ' ').trim();
  const limit = Math.max(4, Math.trunc(Number(maxChars) || MAX_OVERVIEW_LABEL_CHARS));
  if (normalized.length <= limit) return normalized;
  const slice = normalized.slice(0, limit - 1);
  // 英文长标题尽量在词边界截断，避免把最后一个单词切半。
  const lastSpace = slice.lastIndexOf(' ');
  const clipped = lastSpace >= Math.floor(limit * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${clipped.trimEnd()}…`;
}

export interface ScreenSpaceLabelCandidate {
  id: string;
  x: number;
  y: number;
  priority: number;
  label: string;
  nodeRadiusPx?: number;
  pinned?: boolean;
}

export interface ScreenSpaceLabelCollisionOptions {
  maxLabels?: number;
  paddingX?: number;
  paddingY?: number;
  maxWidthPx?: number;
  lineHeightPx?: number;
}

function estimateLabelBox(
  candidate: ScreenSpaceLabelCandidate,
  options: Required<Omit<ScreenSpaceLabelCollisionOptions, 'maxLabels'>>,
): { left: number; right: number; top: number; bottom: number } {
  const text = String(candidate.label ?? '');
  let rawWidth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    rawWidth += code > 0x2e7f ? 11.5 : 6.6;
  }
  const width = Math.max(28, Math.min(options.maxWidthPx, rawWidth));
  const lines = rawWidth > options.maxWidthPx ? 2 : 1;
  const height = lines * options.lineHeightPx;
  const radius = Math.max(4, Number(candidate.nodeRadiusPx) || 12);
  const top = candidate.y + radius + 4;
  return {
    left: candidate.x - width / 2 - options.paddingX,
    right: candidate.x + width / 2 + options.paddingX,
    top: top - options.paddingY,
    bottom: top + height + options.paddingY,
  };
}

function boxesOverlap(
  a: { left: number; right: number; top: number; bottom: number },
  b: { left: number; right: number; top: number; bottom: number },
): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * 2D 屏幕空间标签碰撞避让：优先保留 pinned（选中/悬浮/搜索命中）和高中心度枢纽节点，
 * 丢弃与已接受标签矩形相交的候选，确保 258+ 篇密集图谱总览零重叠文字团。
 */
export function selectNonOverlappingLabelIds(
  candidates: readonly ScreenSpaceLabelCandidate[],
  options: ScreenSpaceLabelCollisionOptions = {},
): Set<string> {
  const maxLabels = Math.max(1, Math.trunc(Number(options.maxLabels) || MAX_OVERVIEW_HUB_LABELS));
  const boxOptions = {
    paddingX: Number.isFinite(Number(options.paddingX)) ? Number(options.paddingX) : 8,
    paddingY: Number.isFinite(Number(options.paddingY)) ? Number(options.paddingY) : 5,
    maxWidthPx: Number.isFinite(Number(options.maxWidthPx)) ? Number(options.maxWidthPx) : 124,
    lineHeightPx: Number.isFinite(Number(options.lineHeightPx)) ? Number(options.lineHeightPx) : 15,
  };

  const ordered = candidates.slice().sort((left, right) => {
    const pinnedDiff = (right.pinned ? 1 : 0) - (left.pinned ? 1 : 0);
    if (pinnedDiff !== 0) return pinnedDiff;
    const priorityDiff = (Number(right.priority) || 0) - (Number(left.priority) || 0);
    if (priorityDiff !== 0) return priorityDiff;
    return left.id.localeCompare(right.id);
  });

  const acceptedIds = new Set<string>();
  const acceptedBoxes: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  let unpinnedCount = 0;

  for (const candidate of ordered) {
    if (!candidate.id || !candidate.label || !Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) {
      continue;
    }
    const box = estimateLabelBox(candidate, boxOptions);
    if (candidate.pinned) {
      acceptedIds.add(candidate.id);
      acceptedBoxes.push(box);
      continue;
    }
    if (unpinnedCount >= maxLabels) continue;
    let collides = false;
    for (const existing of acceptedBoxes) {
      if (boxesOverlap(box, existing)) {
        collides = true;
        break;
      }
    }
    if (!collides) {
      acceptedIds.add(candidate.id);
      acceptedBoxes.push(box);
      unpinnedCount += 1;
    }
  }

  return acceptedIds;
}

export function resolveZoomLabelBudget(
  zoom: number,
  nodeCount: number,
): { maxLabels: number; maxChars: number } {
  const level = Number.isFinite(zoom) ? zoom : 0.6;
  if (nodeCount <= LABEL_ALL_BELOW) {
    return { maxLabels: nodeCount, maxChars: level >= 1.25 ? 48 : MAX_OVERVIEW_LABEL_CHARS };
  }
  if (level < 0.75) {
    return { maxLabels: Math.min(18, MAX_OVERVIEW_HUB_LABELS), maxChars: MAX_OVERVIEW_LABEL_CHARS };
  }
  if (level < 1.25) {
    return { maxLabels: 36, maxChars: MAX_OVERVIEW_LABEL_CHARS };
  }
  return { maxLabels: 90, maxChars: 42 };
}

export interface GraphElementOptions {
  localizeNodeLabel: (node: KnowledgeGraphNode) => string;
  colorMode?: GraphColorMode;
  /** 图内内容边度数；缺省时用 node.degree。 */
  degreeByNode?: ReadonlyMap<string, number>;
}

export function buildGraphElements(
  snapshot: KnowledgeGraphSnapshot,
  options: GraphElementOptions,
): Array<{ data: Record<string, unknown> }> {
  const colorMode = options.colorMode ?? 'category';
  const degreeByNode = options.degreeByNode
    ?? computeDegreeByNode(snapshot.nodes, snapshot.edges, { excludeAnnotations: true });
  const labelAll = snapshot.nodes.length <= LABEL_ALL_BELOW;
  const hubBudget = Math.min(
    MAX_OVERVIEW_HUB_LABELS,
    Math.max(8, Math.round(snapshot.nodes.length * HUB_LABEL_RATIO)),
  );
  const initialHubIds = new Set<string>();
  if (labelAll) {
    for (const node of snapshot.nodes) initialHubIds.add(node.id);
  } else {
    const ranked = snapshot.nodes
      .map((node) => ({
        id: node.id,
        degree: degreeByNode.get(node.id) ?? node.degree ?? 0,
        size: node.size ?? 28,
        isCluster: Boolean(node.isAggregatedCluster),
      }))
      .sort((left, right) => {
        if (left.isCluster !== right.isCluster) return left.isCluster ? -1 : 1;
        if (right.degree !== left.degree) return right.degree - left.degree;
        if (right.size !== left.size) return right.size - left.size;
        return left.id.localeCompare(right.id);
      });
    for (const item of ranked.slice(0, hubBudget)) {
      initialHubIds.add(item.id);
    }
  }
  const pairCounts = computeEdgePairCounts(snapshot.edges);

  return [
    ...snapshot.nodes.map((node) => {
      const label = options.localizeNodeLabel(node);
      const compactLabel = clampGraphLabel(label, MAX_OVERVIEW_LABEL_CHARS);
      const size = node.size ?? 28;
      const degree = degreeByNode.get(node.id) ?? node.degree ?? 0;
      const progress = node.type === 'paper' ? Number(node.readingProgress) || 0 : 0;
      // 0.4.42：hasProgress 必须跟着「真的画得出外环」走。进度 < 2.5% 时外环落在
      // 0 桶、图片为空串；若此时仍把节点标记为 hasProgress=1，样式 `data(progressImage)`
      // 会把空串送进 cytoscape 的 multiple 解析，抛出 null.value 并让整张图画不出来。
      const progressImage = buildProgressRingImage(progress);

      return {
        data: {
          ...node,
          // 画布使用本地化标题；rawLabel 保留数据原文，供 locale 切换时就地更新。
          label,
          compactLabel,
          rawLabel: node.label,
          size,
          degree,
          shape: resolveNodeShape(node.type),
          color: resolveNodeColor(node, colorMode),
          // displayLabel 为画布默认绘制的精简文本；data(label) 保留给选中/悬浮态展开完整标题。
          displayLabel: initialHubIds.has(node.id) ? compactLabel : '',
          progressImage,
          hasProgress: progressImage ? 1 : 0,
        },
      };
    }),
    ...snapshot.edges.map((edge) => {
      const multiEdge = (pairCounts.get(edgePairKey(edge.source, edge.target)) ?? 0) > 1;
      return {
        data: {
          ...edge,
          curve: resolveEdgeCurve(edge, { multiEdge, nodeCount: snapshot.nodes.length }),
          multiEdge,
          directional: DIRECTIONAL_EDGE_TYPES.has(edge.type),
          annotation: ANNOTATION_EDGE_TYPES.has(edge.type),
          isBridge: Boolean(edge.isBridge),
        },
      };
    }),
  ];
}

/** 低缩放 LOD：只显示权重最高的 ratio 部分边；有向边与跨分量桥接边始终保留。 */
export function selectLodVisibleEdgeIds(
  edges: readonly Pick<KnowledgeGraphEdge, 'id' | 'type' | 'weight' | 'isBridge'>[],
  ratio = 0.2,
): Set<string> {
  const clamped = Math.max(0, Math.min(1, Number(ratio)));
  if (clamped >= 1) return new Set(edges.map((edge) => edge.id));

  const weights = edges
    .map((edge) => Number(edge.weight) || 0)
    .sort((left, right) => right - left);
  const keepCount = Math.max(1, Math.ceil(weights.length * clamped));
  const cutoff = weights[Math.min(weights.length - 1, keepCount - 1)] ?? 0;
  const visible = new Set<string>();

  for (const edge of edges) {
    if (DIRECTIONAL_EDGE_TYPES.has(edge.type) || edge.isBridge === true || (Number(edge.weight) || 0) >= cutoff) {
      visible.add(edge.id);
    }
  }
  return visible;
}

/** B8 三档 LOD：远看只留 base，中距离约 60%，近看恢复全部。 */
export function resolveLodRatio(zoom: number, baseRatio = 0.2): number {
  const ratio = Math.max(0.05, Math.min(1, Number(baseRatio) || 0.2));
  const level = Number(zoom);
  if (!Number.isFinite(level) || level < 0.5) return ratio;
  if (level < 0.9) return Math.min(0.6, ratio * 2.5);
  return 1;
}

/** B8 命名别名：LOD 可见边集合。 */
export const computeLodVisibleEdgeIds = selectLodVisibleEdgeIds;

export function nodeMatchesQuery(
  node: Pick<KnowledgeGraphNode, 'label' | 'subtitle' | 'tag' | 'categoryIds' | 'doi' | 'rorId'>,
  query: string,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return false;
  return [
    node.label,
    node.subtitle,
    node.tag,
    node.doi,
    node.rorId,
    ...(node.categoryIds ?? []),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase()
    .includes(normalized);
}

export function matchGraphNodeIds(
  nodes: readonly Pick<KnowledgeGraphNode, 'id' | 'label' | 'subtitle' | 'tag' | 'categoryIds' | 'doi' | 'rorId'>[],
  query: string,
): Set<string> {
  const matched = new Set<string>();
  for (const node of nodes) {
    if (nodeMatchesQuery(node, query)) matched.add(node.id);
  }
  return matched;
}

export interface AggregatedGraphOptions {
  /** 已展开的分类 id；展开后显示该分类下的论文节点。 */
  expandedCategoryIds?: ReadonlySet<string>;
  /** 无分类分组的显示名；由调用方按当前语言传入。 */
  uncategorizedLabel?: string;
}

const UNCATEGORIZED_KEY = '__uncategorized__';

function paperCountLabel(count: number): string {
  return `${count} paper${count === 1 ? '' : 's'}`;
}

function categoryKeyForPaper(paper: Pick<KnowledgeGraphNode, 'primaryCategoryId' | 'categoryIds'>): string {
  return paper.primaryCategoryId
    || (Array.isArray(paper.categoryIds) ? paper.categoryIds[0] : '')
    || UNCATEGORIZED_KEY;
}

/**
 * 规模模式（B8）：把论文按主分类折叠为超节点，保留分类节点与超节点之间的
 * 成员数边；展开某分类后，该分类的论文节点恢复，并保留论文之间的引用/语义边。
 * 纯函数，便于测试“成员数守恒”和“展开后节点恢复”。
 */
export function aggregateGraphByCategory(
  snapshot: KnowledgeGraphSnapshot,
  options: AggregatedGraphOptions = {},
): KnowledgeGraphSnapshot {
  const expanded = options.expandedCategoryIds ?? new Set<string>();
  const uncategorizedLabel = options.uncategorizedLabel ?? UNCATEGORIZED_KEY;
  const categoryNodes = snapshot.nodes.filter((node) => node.type === 'category' && node.categoryId);
  const categoryNodeById = new Map(categoryNodes.map((node) => [node.categoryId as string, node]));
  const categoryLabelById = new Map(categoryNodes.map((node) => [node.categoryId as string, node.label]));
  const papers = snapshot.nodes.filter((node) => node.type === 'paper');
  const paperIds = new Set(papers.map((node) => node.id));
  const paperById = new Map(papers.map((node) => [node.id, node]));
  const groups = new Map<string, KnowledgeGraphNode[]>();

  for (const paper of papers) {
    const key = categoryKeyForPaper(paper);
    const group = groups.get(key) ?? [];
    group.push(paper);
    groups.set(key, group);
  }

  const nodes: KnowledgeGraphNode[] = [];
  const includedPaperIds = new Set<string>();
  const supernodeIdByCategory = new Map<string, string>();

  // 有分类节点的组直接复用该分类节点作为超节点，避免“分类 + cluster”重复；
  // 无分类节点的组（含未分类）才创建 cluster 节点。
  for (const [key, members] of groups) {
    if (expanded.has(key)) {
      const categoryNode = categoryNodeById.get(key);
      if (categoryNode) nodes.push(categoryNode);
      nodes.push(...members);
      for (const member of members) includedPaperIds.add(member.id);
      continue;
    }

    const categoryNode = categoryNodeById.get(key);
    const supernode: KnowledgeGraphNode = categoryNode
      ? {
          ...categoryNode,
          subtitle: paperCountLabel(members.length),
          size: Math.min(64, 24 + Math.sqrt(members.length) * 6),
          degree: members.length,
          isAggregatedCluster: true,
          clusterKey: key,
        }
      : {
          id: `cluster:${key}`,
          type: 'category' as const,
          label: key === UNCATEGORIZED_KEY
            ? uncategorizedLabel
            : categoryLabelById.get(key) || key,
          subtitle: paperCountLabel(members.length),
          categoryId: key === UNCATEGORIZED_KEY ? undefined : key,
          size: Math.min(64, 24 + Math.sqrt(members.length) * 6),
          degree: members.length,
          isAggregatedCluster: true,
          clusterKey: key,
        };
    supernodeIdByCategory.set(key, supernode.id);
    nodes.push(supernode);
  }

  // 没有论文的分类节点仍然保留（作为独立的分类/空簇）。
  for (const categoryNode of categoryNodes) {
    if (supernodeIdByCategory.has(categoryNode.categoryId as string)) continue;
    if (nodes.some((node) => node.id === categoryNode.id)) continue;
    nodes.push(categoryNode);
  }

  // 其他非论文、非分类节点（笔记/标签/引用）在规模模式中不参与，避免重新引入蜘蛛网。
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges: KnowledgeGraphEdge[] = [];
  const supernodePairGroups = new Map<string, {
    source: string;
    target: string;
    type: KnowledgeGraphEdgeType;
    count: number;
    weight: number;
    maxSimilarity: number | null;
  }>();

  const supernodeForPaper = (paperId: string): string | null => {
    const paper = paperById.get(paperId);
    if (!paper) return null;
    const key = categoryKeyForPaper(paper);
    return supernodeIdByCategory.get(key) ?? null;
  };

  for (const edge of snapshot.edges) {
    if (ANNOTATION_EDGE_TYPES.has(edge.type)) continue;

    if (paperIds.has(edge.source) && paperIds.has(edge.target)) {
      const sourceIncluded = includedPaperIds.has(edge.source);
      const targetIncluded = includedPaperIds.has(edge.target);
      if (sourceIncluded && targetIncluded) {
        edges.push(edge);
        continue;
      }
      const sourceSuper = supernodeForPaper(edge.source);
      const targetSuper = supernodeForPaper(edge.target);
      if (!sourceSuper || !targetSuper) continue;
      if (sourceSuper === targetSuper) {
        const node = nodeById.get(sourceSuper);
        if (node) {
          node.degree = (node.degree ?? 0) + 1;
          node.size = Math.min(64, 24 + Math.sqrt(node.degree) * 6);
        }
        continue;
      }
      const directional = DIRECTIONAL_EDGE_TYPES.has(edge.type);
      const canonicalSource = directional ? sourceSuper : (sourceSuper < targetSuper ? sourceSuper : targetSuper);
      const canonicalTarget = directional ? targetSuper : (sourceSuper < targetSuper ? targetSuper : sourceSuper);
      const key = `${edge.type}:${canonicalSource}->${canonicalTarget}`;
      const current = supernodePairGroups.get(key);
      const edgeSim = edge.type === 'related_by_embedding' && Number.isFinite(Number(edge.similarity))
        ? Number(edge.similarity)
        : null;
      supernodePairGroups.set(key, {
        source: canonicalSource,
        target: canonicalTarget,
        type: edge.type,
        count: (current?.count ?? 0) + 1,
        weight: Math.max(current?.weight ?? 0, Number(edge.weight) || 0),
        maxSimilarity: edgeSim !== null
          ? (current?.maxSimilarity !== null && current?.maxSimilarity !== undefined ? Math.max(current.maxSimilarity, edgeSim) : edgeSim)
          : (current?.maxSimilarity ?? null),
      });
      continue;
    }

    // 论文与笔记/标签之间的边在规模模式中不需要；展开后的论文与分类之间的
    // 注释边也不画，分类信息已由分组表达。
    if (includedPaperIds.has(edge.source) || includedPaperIds.has(edge.target)) continue;
  }

  for (const [key, group] of supernodePairGroups) {
    edges.push({
      id: `cluster-edge:${key}`,
      source: group.source,
      target: group.target,
      type: group.type,
      label: `${group.count} links`,
      weight: group.weight,
      ...(group.type === 'related_by_embedding' && group.maxSimilarity !== null
        ? { similarity: group.maxSimilarity }
        : {}),
    });
  }

  // 展开后保留分类节点与论文之间的成员边，帮助阅读。
  for (const edge of snapshot.edges) {
    if (edge.type !== 'paper_category') continue;
    if (!includedPaperIds.has(edge.source)) continue;
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    edges.push(edge);
  }

  return {
    ...snapshot,
    nodes,
    edges: edges.filter((edge) => nodeById.has(edge.source) && nodeById.has(edge.target)),
  };
}

export interface GraphSignatureContext {
  layoutMode?: 'global' | 'local';
  localLayout?: 'force' | 'radial';
  localNodeId?: string;
}

/** 位置持久化签名：节点/边 id、布局版本以及局部模式/径向/中心共同决定一份坐标是否可复用。 */
export function computeGraphSignature(
  snapshot: KnowledgeGraphSnapshot,
  layoutVersion = 1,
  context?: GraphSignatureContext,
): string {
  const nodeIds = snapshot.nodes.map((node) => node.id).sort();
  const edgeIds = snapshot.edges.map((edge) => edge.id).sort();
  let hash = 2166136261;
  const feed = (value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
  };
  feed(`v${layoutVersion}|${snapshot.metadata?.graphQuality?.geometryVersion ?? ''}|`);
  if (context) {
    feed(`mode:${context.layoutMode ?? ''}|local:${context.localLayout ?? ''}|center:${context.localNodeId ?? ''}|`);
  }
  for (const id of nodeIds) feed(`${id}\u0001`);
  feed('\u0002');
  for (const id of edgeIds) feed(`${id}\u0001`);
  return `${nodeIds.length}-${edgeIds.length}-${(hash >>> 0).toString(36)}`;
}

export function countIsolatedPaperNodes(snapshot: KnowledgeGraphSnapshot | null | undefined): number {
  if (!snapshot) return 0;
  const connected = new Set<string>();
  for (const edge of snapshot.edges) {
    connected.add(edge.source);
    connected.add(edge.target);
  }
  let count = 0;
  for (const node of snapshot.nodes) {
    if (node.type === 'paper' && !node.isAggregatedCluster && !connected.has(node.id)) {
      count += 1;
    }
  }
  return count;
}

export function collapseIsolatedPaperNodes(
  snapshot: KnowledgeGraphSnapshot,
  options: { label: string; subtitle?: string },
): { snapshot: KnowledgeGraphSnapshot; isolatedCount: number; isolatedPaperIds: string[] } {
  const connected = new Set<string>();
  for (const edge of snapshot.edges) {
    connected.add(edge.source);
    connected.add(edge.target);
  }
  const isolatedNodes: KnowledgeGraphNode[] = [];
  const keptNodes: KnowledgeGraphNode[] = [];
  for (const node of snapshot.nodes) {
    if (node.type === 'paper' && !node.isAggregatedCluster && !connected.has(node.id)) {
      isolatedNodes.push(node);
    } else {
      keptNodes.push(node);
    }
  }
  if (isolatedNodes.length === 0) {
    return { snapshot, isolatedCount: 0, isolatedPaperIds: [] };
  }
  const isolatedPaperIds = isolatedNodes
    .map((node) => node.paperId || (node.id.startsWith('paper:') ? node.id.slice('paper:'.length) : node.id))
    .filter(Boolean);
  const clusterNode: KnowledgeGraphNode = {
    id: UNLINKED_PAPERS_CLUSTER_ID,
    type: 'category',
    label: options.label,
    subtitle: options.subtitle,
    size: Math.min(54, 26 + Math.sqrt(isolatedNodes.length) * 4),
    degree: 0,
    paperCount: isolatedNodes.length,
    paperIds: isolatedPaperIds,
    isAggregatedCluster: true,
    clusterKey: UNLINKED_PAPERS_CLUSTER_KEY,
    color: UNCATEGORIZED_COLOR,
  };
  return {
    snapshot: {
      ...snapshot,
      nodes: [...keptNodes, clusterNode],
    },
    isolatedCount: isolatedNodes.length,
    isolatedPaperIds,
  };
}

export function isLocalNodeCompatibleWithNodeTypes(
  localNodeId: string,
  enabledNodeTypes: Readonly<Record<KnowledgeGraphNodeType, boolean>>,
): boolean {
  const normalized = String(localNodeId || '').trim();
  if (!normalized) return true;
  if (normalized.startsWith('paper:')) return Boolean(enabledNodeTypes.paper);
  if (normalized.startsWith('note:')) return Boolean(enabledNodeTypes.note);
  if (normalized.startsWith('tag:')) return Boolean(enabledNodeTypes.tag);
  if (normalized.startsWith('category:')) return Boolean(enabledNodeTypes.category);
  if (normalized.startsWith('reference:')) return Boolean(enabledNodeTypes.reference);
  if (normalized.startsWith('institution:')) return Boolean(enabledNodeTypes.institution);
  return true;
}

export function resolveAggregatedClusterKey(
  node: Pick<KnowledgeGraphNode, 'id' | 'categoryId' | 'isAggregatedCluster' | 'clusterKey'> | null | undefined,
): string | null {
  if (!node) return null;
  if (node.clusterKey) return node.clusterKey;
  if (node.id.startsWith('cluster:')) return node.id.slice('cluster:'.length);
  if (node.isAggregatedCluster && node.id.startsWith('category:')) {
    return node.categoryId || node.id.slice('category:'.length);
  }
  return null;
}

export function isLegendTypeButtonDisabled(enabled: boolean, baseCount: number): boolean {
  return enabled && baseCount === 0;
}

export function shouldRefreshOnWorkspaceActivate(
  wasActive: boolean,
  isActive: boolean,
  dirtyWhileHidden = true,
): boolean {
  return !wasActive && isActive && dirtyWhileHidden;
}

export function shouldHideEdgesOnViewport(nodeCount: number): boolean {
  return nodeCount >= 200;
}

export interface GraphFacetFilters {
  yearMin?: number | null;
  yearMax?: number | null;
  categoryId?: string;
  tag?: string;
  readingProgress?: 'all' | 'unread' | 'reading' | 'finished';
  ragStatus?: string;
  minSimilarity?: number;
  communityId?: string;
}

export const DEFAULT_GRAPH_FACETS: GraphFacetFilters = {
  yearMin: null,
  yearMax: null,
  categoryId: '',
  tag: '',
  readingProgress: 'all',
  ragStatus: '',
  minSimilarity: 0,
  communityId: '',
};

export function hasActivePaperFacets(facets: GraphFacetFilters): boolean {
  return Boolean(
    facets.yearMin != null
    || facets.yearMax != null
    || facets.categoryId
    || facets.tag
    || (facets.readingProgress && facets.readingProgress !== 'all')
    || facets.ragStatus
    || facets.communityId,
  );
}

export function filterGraphSnapshotByFacets(
  snapshot: KnowledgeGraphSnapshot,
  facets: GraphFacetFilters,
): KnowledgeGraphSnapshot {
  const paperFacetActive = hasActivePaperFacets(facets);
  const minSimilarity = Number.isFinite(Number(facets.minSimilarity)) ? Number(facets.minSimilarity) : 0;
  if (!paperFacetActive && minSimilarity <= 0) {
    return snapshot;
  }

  const normalizedTag = (facets.tag ?? '').trim().toLowerCase();
  const keptPaperIds = new Set<string>();

  for (const node of snapshot.nodes) {
    if (node.type !== 'paper') continue;

    if (facets.yearMin != null || facets.yearMax != null) {
      const year = parseYear(node.year);
      if (year === null) continue;
      if (facets.yearMin != null && year < facets.yearMin) continue;
      if (facets.yearMax != null && year > facets.yearMax) continue;
    }
    if (facets.categoryId && !(node.categoryIds ?? []).includes(facets.categoryId)) {
      continue;
    }
    if (normalizedTag && !(node.tags ?? []).some((tag) => tag.toLowerCase() === normalizedTag)) {
      continue;
    }
    if (facets.readingProgress && facets.readingProgress !== 'all') {
      const progress = Number(node.readingProgress) || 0;
      if (facets.readingProgress === 'unread' && progress > 0) continue;
      if (facets.readingProgress === 'reading' && (progress <= 0 || progress >= 0.99)) continue;
      if (facets.readingProgress === 'finished' && progress < 0.99) continue;
    }
    if (facets.ragStatus) {
      const normalizedRagStatus = facets.ragStatus === 'indexing' ? 'pending' : facets.ragStatus;
      if ((node.ragStatus ?? 'none') !== normalizedRagStatus) {
        continue;
      }
    }
    if (facets.communityId && node.clusterId !== facets.communityId) {
      continue;
    }
    keptPaperIds.add(node.id);
  }

  const candidateEdges = snapshot.edges.filter((edge) => {
    if (minSimilarity > 0 && edge.type === 'related_by_embedding') {
      if ((Number(edge.similarity) || 0) < minSimilarity) return false;
    }
    if (!paperFacetActive) return true;
    const sourceIsPaper = edge.source.startsWith('paper:');
    const targetIsPaper = edge.target.startsWith('paper:');
    if (sourceIsPaper && !keptPaperIds.has(edge.source)) return false;
    if (targetIsPaper && !keptPaperIds.has(edge.target)) return false;
    return true;
  });

  if (!paperFacetActive) {
    return {
      ...snapshot,
      edges: candidateEdges,
    };
  }

  const connectedNonPaperIds = new Set<string>();
  for (const edge of candidateEdges) {
    if (keptPaperIds.has(edge.source) && !edge.target.startsWith('paper:')) {
      connectedNonPaperIds.add(edge.target);
    }
    if (keptPaperIds.has(edge.target) && !edge.source.startsWith('paper:')) {
      connectedNonPaperIds.add(edge.source);
    }
  }

  const keptNodes = snapshot.nodes.filter((node) => (
    node.type === 'paper'
      ? keptPaperIds.has(node.id)
      : connectedNonPaperIds.has(node.id)
  ));
  const keptNodeIds = new Set(keptNodes.map((node) => node.id));
  const keptEdges = candidateEdges.filter((edge) => (
    keptNodeIds.has(edge.source) && keptNodeIds.has(edge.target)
  ));

  return {
    ...snapshot,
    nodes: keptNodes,
    edges: keptEdges,
  };
}

export function localizeGraphNodeType(
  type: KnowledgeGraphNodeType,
  l: (zh: string, en: string) => string,
): string {
  switch (type) {
    case 'paper':
      return l('文献', 'Paper');
    case 'note':
      return l('笔记', 'Note');
    case 'tag':
      return l('标签', 'Tag');
    case 'category':
      return l('分类', 'Collection');
    case 'reference':
      return l('引用', 'Reference');
    case 'institution':
      return l('机构 / 课题组', 'Institution');
    default:
      return String(type);
  }
}

export function localizeInstitutionKind(
  kind: KnowledgeGraphNode['institutionKind'],
  l: (zh: string, en: string) => string,
): string {
  switch (kind) {
    case 'ror':
      return l('ROR 机构', 'ROR Institution');
    case 'affiliation':
      return l('机构名', 'Affiliation');
    case 'group':
      return l('自定义课题组', 'Research Group');
    default:
      return l('机构 / 课题组', 'Institution');
  }
}

export function localizeNoteHealthIssue(
  issue: GraphNoteHealthIssue,
  l: (zh: string, en: string) => string,
): string {
  switch (issue) {
    case 'orphan':
      return l('孤立', 'Orphaned');
    case 'broken-link':
      return l('断链', 'Broken link');
    case 'untitled':
      return l('无标题', 'Untitled');
    case 'untagged':
      return l('无标签', 'Untagged');
    case 'stale':
      return l('陈旧', 'Stale');
    default:
      return String(issue);
  }
}

export function ragStatusLabel(status: KnowledgeGraphNode['ragStatus'], isEnglish: boolean): string {
  switch (status) {
    case 'ready': return isEnglish ? 'Indexed' : '已索引';
    case 'stale': return isEnglish ? 'Outdated' : '待更新';
    case 'pending': return isEnglish ? 'Pending' : '待索引';
    case 'failed': return isEnglish ? 'Failed' : '失败';
    case 'none': return isEnglish ? 'Not indexed' : '未建立';
    case 'excluded': return isEnglish ? 'Excluded' : '已排除';
    default: return isEnglish ? 'Unknown' : '未知';
  }
}
