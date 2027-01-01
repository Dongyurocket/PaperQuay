import { Button } from '../../ui/button';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import cytoscape from 'cytoscape';
import { GraphCanvasController } from './GraphCanvasController.ts';
import {
  CircleAlert,
  Crosshair,
  FileText,
  GitBranch,
  Link2,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import { Menu, type MenuEntry } from '../../ui/menu';
import {
  consumePendingGraphFocus,
  emitOpenGlobalQaSession,
  emitOpenLibraryPaper,
  NOTE_CHANGED_EVENT,
  OPEN_GRAPH_FOCUS_EVENT,
  type OpenGraphFocusEventDetail,
} from '../../app/appEvents';
import { useAppLocale, useLocaleText } from '../../i18n/uiLanguage';
import { noteDisplayTitle } from '../notes/notesDisplay';
import { createNote } from '../../services/notes';
import { upsertQaSession } from '../../services/qaSessions';
import { parseMarkdownToTiptap } from '../../shared/markdownToTiptap.cjs';
import {
  createKnowledgeGraphRelation,
  updateKnowledgeGraphRelation,
  deleteKnowledgeGraphRelation,
  getKnowledgeGraph,
  invalidateKnowledgeGraphCache,
} from '../../services/knowledgeGraph';
import {
  backfillLibraryAuthorAffiliations,
  fetchAllLibraryReferences,
  listenLibraryAffiliationProgress,
  listenLibraryReferenceProgress,
} from '../../services/library';
import { RAG_INDEX_STATUS_UPDATED_EVENT } from '../../services/ragIndexStatus.ts';
import {
  EXTERNAL_GRAPH_WRITE_EVENT,
  EXTERNAL_LIBRARY_WRITE_EVENT,
  EXTERNAL_NOTES_WRITE_EVENT,
} from '../../services/externalWrite';
import {
  LIBRARY_CATEGORIES_UPDATED_EVENT,
  LIBRARY_PAPERS_DELETED_EVENT,
  LIBRARY_PAPERS_IMPORTED_EVENT,
  LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
  LIBRARY_READING_UPDATED_EVENT,
  NATIVE_PAPER_UPDATED_EVENT,
} from '../literature/libraryEvents.ts';
import { useTabsStore } from '../../stores/useTabsStore';
import type {
  GraphNoteHealthIssue,
  KnowledgeGraphEdge,
  KnowledgeGraphEdgeType,
  KnowledgeGraphNode,
  KnowledgeGraphNodeType,
  KnowledgeGraphSnapshot,
} from '../../types/knowledgeGraph';
import type { LibraryAffiliationProgress, LibraryReferenceProgress } from '../../types/library';
import { perfMark, perfMeasure } from '../../utils/perfTrace.ts';
import {
  collapseIsolatedPaperNodes,
  computeDegreeByNode,
  computeGraphSignature,
  countIsolatedPaperNodes,
  DEFAULT_GRAPH_FACETS,
  filterGraphSnapshotByFacets,
  hasActivePaperFacets,
  isLocalNodeCompatibleWithNodeTypes,
  matchGraphNodeIds,
  resolveAggregatedClusterKey,
  shouldRefreshOnWorkspaceActivate,
  UNLINKED_PAPERS_CLUSTER_KEY,
  type GraphColorMode,
  type GraphFacetFilters,
} from './graphPresentation.ts';
import { ragStatusLabel } from './graphPresentation.ts';
import { buildGraphStyles, degradeStylesForWebgl, resolveGraphTheme } from './graphStyles.ts';
import {
  applyStoredPositions,
  cleanupLegacyGraphPositions,
  disposeGraphLayoutClient,
  graphContainerHasSize,
  persistGraphPositions,
  runGraphLayout,
  type LayoutMode,
} from './graphLayout.ts';
import {
  buildGraphGlobalQaSession,
  buildTopicReadingListNote,
  collectClusterPaperNodes,
  collectNeighborhoodPaperNodes,
} from './graphResearchActions.ts';
import {
  attachGraphEvents,
  syncGraphHoverHighlight,
  type GraphEventHandlers,
} from './graphEvents.ts';
import {
  DEFAULT_GRAPH_PREFERENCES,
  loadGraphPreferences,
  saveGraphPreferences,
  type GraphPreferences,
} from './graphPreferences.ts';
import { createGraphPreferencePersister } from './graphPreferencePersistence.ts';
import { DEFAULT_GRAPH_FORCES } from './graphLayoutMessages.ts';
import { formatGraphSamplingSummary, readSnapshotMetadata } from './knowledgeGraphMeta.ts';
import {
  GRAPH_EDGE_TYPE_OPTIONS,
  GRAPH_NODE_TYPE_OPTIONS,
  GraphSidebar,
  type GraphEdgeTypeOption,
  type GraphNodeTypeOption,
  type GraphPerfStats,
  type GraphPerspective,
  type GraphViewMode,
} from './GraphSidebar.tsx';
import { GraphInspector, type GraphEdgeEditState } from './GraphInspector.tsx';
import { GraphToolbar } from './GraphToolbar.tsx';
import { createGraphHoverChannel, GraphHoverTooltip } from './GraphHoverTooltip.tsx';
import { AuthorAliasWorkbenchModal } from './AuthorAliasWorkbenchModal.tsx';

type GraphContextMenuState = {
  x: number;
  y: number;
  node: KnowledgeGraphNode;
} | null;

const GRAPH_PERSPECTIVES = [
  {
    id: 'mixed' as GraphPerspective,
    zh: '混合图谱',
    en: 'Mixed',
    descriptionZh: '文献、笔记、标签、分类和引用一起探索。',
    descriptionEn: 'Explore papers, notes, tags, collections, and references together.',
  },
  {
    id: 'paper' as GraphPerspective,
    zh: '论文总览',
    en: 'Paper overview',
    descriptionZh: '突出论文之间的引用和语义关系；标签/分类只用于着色。',
    descriptionEn: 'Emphasize citation and semantic relations; tags/collections only color the graph.',
  },
  {
    id: 'note' as GraphPerspective,
    zh: '笔记网络',
    en: 'Notes',
    descriptionZh: '突出笔记双链、笔记引用文献和笔记标签。',
    descriptionEn: 'Emphasize note links, note-paper anchors, and note tags.',
  },
  {
    id: 'reference' as GraphPerspective,
    zh: '参考文献',
    en: 'Citations',
    descriptionZh: '查看文献互引和未入库参考文献。',
    descriptionEn: 'Explore citations between library papers and references outside the library.',
  },
  {
    id: 'semantic' as GraphPerspective,
    zh: '语义相似',
    en: 'Semantic',
    descriptionZh: '突出 sqlite-vec/RAG 自动生成的相似文献边。',
    descriptionEn: 'Focus on sqlite-vec/RAG embedding similarity edges.',
  },
  {
    id: 'institution' as GraphPerspective,
    zh: '机构 / 课题组',
    en: 'Institutions',
    descriptionZh: '按作者机构（ROR/单位名）与「组:」标签聚合，查看跨机构合著与机构互引。',
    descriptionEn: 'Aggregate papers by institution (ROR/affiliation) and group tags to inspect collaboration and citations.',
  },
  {
    id: 'custom' as GraphPerspective,
    zh: '自定义关系',
    en: 'Custom',
    descriptionZh: '查看用户手动添加的跨节点关系。',
    descriptionEn: 'Inspect manually added relations across papers and notes.',
  },
];

const VISIBLE_NODE_TYPES = GRAPH_NODE_TYPE_OPTIONS.filter(
  (item) => item.type !== 'reference' && item.type !== 'institution',
);
const VISIBLE_EDGE_TYPES = GRAPH_EDGE_TYPE_OPTIONS.filter(
  (item) => item.type !== 'paper_reference' && item.type !== 'co_author_institution' && item.type !== 'cites_institution',
);
const INSTITUTION_NODE_TYPES = GRAPH_NODE_TYPE_OPTIONS.filter((item) => item.type === 'institution');
const INSTITUTION_EDGE_TYPES = GRAPH_EDGE_TYPE_OPTIONS.filter(
  (item) => item.type === 'co_author_institution' || item.type === 'cites_institution',
);

const MAX_BACKEND_NODES = 3000;
const MAX_BACKEND_EDGES_PER_NODE = 60;
const AUTO_REFRESH_DEBOUNCE_MS = 800;

function perspectiveNodeTypes(perspective: GraphPerspective): Record<KnowledgeGraphNodeType, boolean> {
  const all: Record<KnowledgeGraphNodeType, boolean> = {
    paper: true,
    note: true,
    tag: true,
    category: true,
    reference: true,
    institution: false,
  };
  if (perspective === 'paper') return { ...all, note: false, reference: false, tag: false, category: false };
  if (perspective === 'note') return { ...all, category: false, reference: false };
  if (perspective === 'reference') return { ...all, note: false, tag: false, category: false };
  if (perspective === 'semantic') return { paper: true, note: false, tag: false, category: false, reference: false, institution: false };
  if (perspective === 'institution') return { paper: false, note: false, tag: false, category: false, reference: false, institution: true };
  if (perspective === 'custom') return { paper: true, note: true, tag: false, category: false, reference: false, institution: false };
  return all;
}

function perspectiveEdgeTypes(perspective: GraphPerspective): Record<KnowledgeGraphEdgeType, boolean> {
  const all: Record<KnowledgeGraphEdgeType, boolean> = {
    related_by_embedding: true,
    note_paper: true,
    note_link: true,
    paper_tag: true,
    note_tag: true,
    paper_category: true,
    paper_cites_paper: true,
    paper_reference: true,
    co_author: false,
    co_author_institution: false,
    cites_institution: false,
    custom_relation: true,
  };
  if (perspective === 'paper') {
    return { ...all, note_paper: false, note_link: false, note_tag: false, paper_reference: false, paper_tag: false, paper_category: false, co_author: false, custom_relation: true };
  }
  if (perspective === 'note') {
    return { ...all, related_by_embedding: false, paper_tag: false, paper_category: false, paper_cites_paper: false, paper_reference: false, co_author: false, custom_relation: true };
  }
  if (perspective === 'reference') {
    return { ...all, related_by_embedding: false, note_paper: false, note_link: false, paper_tag: false, note_tag: false, paper_category: false, co_author: false, custom_relation: false };
  }
  if (perspective === 'semantic') {
    return { ...all, related_by_embedding: true, note_paper: false, note_link: false, paper_tag: false, note_tag: false, paper_category: false, paper_cites_paper: false, paper_reference: false, co_author: false, custom_relation: false };
  }
  if (perspective === 'institution') {
    return {
      related_by_embedding: false,
      note_paper: false,
      note_link: false,
      paper_tag: false,
      note_tag: false,
      paper_category: false,
      paper_cites_paper: false,
      paper_reference: false,
      co_author: false,
      co_author_institution: true,
      cites_institution: true,
      custom_relation: false,
    };
  }
  if (perspective === 'custom') {
    return { ...all, related_by_embedding: false, note_paper: false, note_link: false, paper_tag: false, note_tag: false, paper_category: false, paper_cites_paper: false, paper_reference: false, co_author: false, custom_relation: true };
  }
  return all;
}

function edgeTypeLabel(type: KnowledgeGraphEdgeType, isEnglish: boolean): string {
  const item = GRAPH_EDGE_TYPE_OPTIONS.find((entry) => entry.type === type);
  return item ? (isEnglish ? item.en : item.zh) : type;
}

function defaultColorByForPerspective(perspective: GraphPerspective): GraphColorMode {
  if (perspective === 'paper' || perspective === 'semantic' || perspective === 'custom' || perspective === 'institution') return 'category';
  if (perspective === 'reference') return 'year';
  return 'type';
}

function detectWebglSupport(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return false;
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = debugInfo ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '') : '';
    // SwiftShader / llvmpipe 是软件渲染，启用 WebGL 反而更慢。
    return !/swiftshader|llvmpipe|software/i.test(renderer);
  } catch {
    return false;
  }
}

export default function KnowledgeGraphWorkspace({ workspaceActive = true }: { workspaceActive?: boolean }) {
  const locale = useAppLocale();
  const l = useLocaleText();
  const isEnglish = locale === 'en-US';
  const displayNodeLabel = useCallback(
    (node: Pick<KnowledgeGraphNode, 'type' | 'label'>) =>
      node.type === 'note' ? noteDisplayTitle(node.label, l) : node.label,
    [l],
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<GraphCanvasController | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const quickRelationSourceRef = useRef<KnowledgeGraphNode | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const dirtyWhileHiddenRef = useRef(false);
  const lastFetchedSignatureRef = useRef<string | null>(null);
  const pendingFocusNodeIdRef = useRef<string | null>(null);
  const [focusRequestToken, setFocusRequestToken] = useState(0);
  const openNoteTab = useTabsStore((state) => state.openNoteTab);

  const [snapshotState, setSnapshotState] = useState<{
    requestKey: string;
    snapshot: KnowledgeGraphSnapshot;
  } | null>(null);
  const snapshot = snapshotState?.snapshot ?? null;
  const [selectedNode, setSelectedNode] = useState<KnowledgeGraphNode | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<KnowledgeGraphEdge | null>(null);
  const [edgeEdit, setEdgeEdit] = useState<GraphEdgeEditState | null>(null);
  const [relationSourceNode, setRelationSourceNode] = useState<KnowledgeGraphNode | null>(null);
  const [relationTargetNode, setRelationTargetNode] = useState<KnowledgeGraphNode | null>(null);
  const [quickRelationSourceNode, setQuickRelationSourceNode] = useState<KnowledgeGraphNode | null>(null);
  const [contextMenu, setContextMenu] = useState<GraphContextMenuState>(null);
  const [hoverChannel] = useState(() => createGraphHoverChannel());
  const workspaceActiveRef = useRef(workspaceActive);
  workspaceActiveRef.current = workspaceActive;
  const hoveredElementIdRef = useRef<string | null>(null);

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [searchIndex, setSearchIndex] = useState(0);

  const [customView, setCustomView] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window === 'undefined' || window.innerWidth > 1100);
  const [compactCanvas, setCompactCanvas] = useState(false);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 1100px)');
    if (!media) return;
    const resize = () => setSidebarOpen(!media.matches);
    media.addEventListener('change', resize);
    return () => media.removeEventListener('change', resize);
  }, []);
  const [perspective, setPerspective] = useState<GraphPerspective>('paper');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('global');
  const [localNodeId, setLocalNodeId] = useState('');
  const [localDepth, setLocalDepth] = useState(1);
  const [enabledNodeTypes, setEnabledNodeTypes] = useState<Record<KnowledgeGraphNodeType, boolean>>(
    perspectiveNodeTypes('paper'),
  );
  const [enabledEdgeTypes, setEnabledEdgeTypes] = useState<Record<KnowledgeGraphEdgeType, boolean>>(
    perspectiveEdgeTypes('paper'),
  );
  const [embeddingNeighbors, setEmbeddingNeighbors] = useState(10);
  const [debouncedEmbeddingNeighbors, setDebouncedEmbeddingNeighbors] = useState(10);

  const [preferences, setPreferences] = useState<GraphPreferences>(() => loadGraphPreferences());
  const latestPreferencesRef = useRef(preferences);
  const preferencePersisterRef = useRef<ReturnType<typeof createGraphPreferencePersister> | null>(null);
  const [expandedCategoryIds, setExpandedCategoryIds] = useState<Set<string>>(() => new Set());
  const [collapseIsolatedPapers, setCollapseIsolatedPapers] = useState(false);
  const [authorAliasesOpen, setAuthorAliasesOpen] = useState(false);
  const [facets, setFacets] = useState<GraphFacetFilters>(() => ({ ...DEFAULT_GRAPH_FACETS }));
  const [activeNoteHealthCategory, setActiveNoteHealthCategory] = useState<GraphNoteHealthIssue | null>(null);
  const [actionNotice, setActionNotice] = useState('');
  const [webglSupported, setWebglSupported] = useState(false);
  // renderer 变化会重建 cytoscape 实例；epoch 让元素 effect 在新实例上重放。
  const [cyEpoch, setCyEpoch] = useState(0);

  const [relationLabel, setRelationLabel] = useState('related');
  const [relationDescription, setRelationDescription] = useState('');
  const [relationWorking, setRelationWorking] = useState(false);
  const [referenceSyncProgress, setReferenceSyncProgress] = useState<LibraryReferenceProgress | null>(null);
  const [referenceSyncWorking, setReferenceSyncWorking] = useState(false);
  const [affiliationBackfillProgress, setAffiliationBackfillProgress] = useState<LibraryAffiliationProgress | null>(null);
  const [affiliationBackfillWorking, setAffiliationBackfillWorking] = useState(false);
  const [relationTargetSearch, setRelationTargetSearch] = useState('');
  const [refreshToken, setRefreshToken] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [perf, setPerf] = useState<GraphPerfStats>({
    snapshotMs: null,
    elementsMs: null,
    layoutMs: null,
    firstFrameMs: null,
    interactionP50: null,
    interactionP95: null,
    layoutStrategy: null,
  });
  const [collapsedPanels, setCollapsedPanels] = useState<Record<string, boolean>>({
    localDepth: false,
    communities: false,
    facets: true,
    noteHealth: false,
    nodeTypes: false,
    edgeTypes: false,
    embedding: true,
    forces: true,
    performance: true,
    customRelations: true,
    graphStats: true,
  });

  useEffect(() => {
    cleanupLegacyGraphPositions();
  }, []);

  const updatePreferences = useCallback((patch: Partial<GraphPreferences>) => {
    const next = { ...latestPreferencesRef.current, ...patch };
    latestPreferencesRef.current = next;
    setPreferences((current) => ({ ...current, ...patch }));
    preferencePersisterRef.current?.schedule(next);
  }, []);

  useEffect(() => {
    const persister = createGraphPreferencePersister(saveGraphPreferences);
    preferencePersisterRef.current = persister;
    const flush = () => persister.flush();
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      persister.flush();
      queueMicrotask(() => {
        persister.dispose();
        if (preferencePersisterRef.current === persister) {
          preferencePersisterRef.current = null;
        }
      });
    };
  }, []);

  useEffect(() => {
    const supported = detectWebglSupport();
    setWebglSupported(supported);
    if (!supported && preferences.renderer === 'webgl') {
      updatePreferences({ renderer: 'canvas' });
    }
  }, [preferences.renderer, updatePreferences]);

  const openGraphNode = useCallback(async (node: KnowledgeGraphNode) => {
    if (node.type === 'paper' && node.paperId) {
      emitOpenLibraryPaper(node.paperId);
      return;
    }
    if (node.type === 'note' && node.noteId) {
      openNoteTab(node.noteId, node.label);
    }
  }, [openNoteTab]);

  const isInstitutionPerspective = perspective === 'institution';

  const facetedSnapshot = useMemo<KnowledgeGraphSnapshot | null>(
    () => (snapshot ? (isInstitutionPerspective ? snapshot : filterGraphSnapshotByFacets(snapshot, facets)) : null),
    [facets, isInstitutionPerspective, snapshot],
  );

  const hasActiveFacets = useMemo(
    () => hasActivePaperFacets(facets) || (Number(facets.minSimilarity) || 0) > 0,
    [facets],
  );

  const availableCategories = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of snapshot?.nodes ?? []) {
      if (node.type === 'category' && node.categoryId) {
        map.set(node.categoryId, node.label);
      } else if (node.categoryIds?.length && node.categoryNames?.length) {
        node.categoryIds.forEach((id, idx) => {
          const name = node.categoryNames?.[idx];
          if (id && name && !map.has(id)) map.set(id, name);
        });
      }
    }
    return [...map.entries()]
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [snapshot]);

  const availableTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of snapshot?.nodes ?? []) {
      if (node.type === 'paper') {
        for (const tag of node.tags ?? []) {
          const clean = tag.trim();
          if (clean) counts.set(clean, (counts.get(clean) ?? 0) + 1);
        }
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 60)
      .map(([tag]) => tag);
  }, [snapshot]);

  const typeFilteredSnapshot = useMemo<KnowledgeGraphSnapshot | null>(() => {
    if (!facetedSnapshot) return null;
    return GraphCanvasController.filterSnapshot(
      facetedSnapshot, enabledNodeTypes, enabledEdgeTypes,
      { aggregateEnabled: preferences.aggregateEnabled, aggregateThreshold: preferences.aggregateThreshold },
      expandedCategoryIds, l('未分类', 'Uncategorized'),
    );
  }, [enabledEdgeTypes, enabledNodeTypes, facetedSnapshot, preferences.aggregateEnabled,
    preferences.aggregateThreshold, expandedCategoryIds, l]);

  const isolatedPaperCount = useMemo(
    () => (isInstitutionPerspective ? 0 : countIsolatedPaperNodes(typeFilteredSnapshot)),
    [isInstitutionPerspective, typeFilteredSnapshot],
  );

  const isolatedHandledSnapshot = useMemo<KnowledgeGraphSnapshot | null>(() => {
    if (!typeFilteredSnapshot) return null;
    if (!collapseIsolatedPapers || isInstitutionPerspective || isolatedPaperCount === 0) {
      return typeFilteredSnapshot;
    }
    return collapseIsolatedPaperNodes(typeFilteredSnapshot, {
      label: l(`未关联文献 (${isolatedPaperCount})`, `Unlinked papers (${isolatedPaperCount})`),
      subtitle: l('双击展开孤立文献节点', 'Double-click to expand unlinked papers'),
    }).snapshot;
  }, [collapseIsolatedPapers, isInstitutionPerspective, isolatedPaperCount, l, typeFilteredSnapshot]);

  const displaySnapshot = useMemo<KnowledgeGraphSnapshot | null>(() => {
    if (!isolatedHandledSnapshot) return null;
    if (!preferences.edgeBudget || isolatedHandledSnapshot.edges.length <= preferences.edgeBudget) {
      return isolatedHandledSnapshot;
    }
    // 边预算：优先保留桥接边，再保留权重最高的边，避免 5 万条以外把渲染拖死。
    const sorted = isolatedHandledSnapshot.edges
      .slice()
      .sort((left, right) => {
        const bridgeDiff = (right.isBridge ? 1 : 0) - (left.isBridge ? 1 : 0);
        if (bridgeDiff !== 0) return bridgeDiff;
        return (Number(right.weight) || 0) - (Number(left.weight) || 0);
      });
    const kept = new Set(sorted.slice(0, preferences.edgeBudget).map((edge) => edge.id));
    return { ...isolatedHandledSnapshot, edges: isolatedHandledSnapshot.edges.filter((edge) => kept.has(edge.id)) };
  }, [isolatedHandledSnapshot, preferences.edgeBudget]);

  const nodeById = useMemo(() => {
    const nodes = snapshot?.nodes ?? [];
    return new Map(nodes.map((node) => [node.id, node]));
  }, [snapshot]);

  const degreeByNode = useMemo(() => (
    displaySnapshot
      ? computeDegreeByNode(displaySnapshot.nodes, displaySnapshot.edges, { excludeAnnotations: true })
      : new Map<string, number>()
  ), [displaySnapshot]);

  const graphStats = useMemo(() => {
    if (!displaySnapshot) return { topNodes: [] as Array<{ node: KnowledgeGraphNode; degree: number }> };
    return {
      topNodes: displaySnapshot.nodes
        .map((node) => ({ node, degree: degreeByNode.get(node.id) ?? 0 }))
        .filter((item) => item.degree > 0)
        .sort((left, right) => right.degree - left.degree)
        .slice(0, 10),
    };
  }, [degreeByNode, displaySnapshot]);

  const baseNodeTypeCounts = useMemo(() => {
    const counts = Object.fromEntries(GRAPH_NODE_TYPE_OPTIONS.map((item) => [item.type, 0])) as Record<KnowledgeGraphNodeType, number>;
    for (const node of snapshot?.nodes ?? []) counts[node.type] = (counts[node.type] ?? 0) + 1;
    return counts;
  }, [snapshot]);

  const baseEdgeTypeCounts = useMemo(() => {
    const counts = Object.fromEntries(GRAPH_EDGE_TYPE_OPTIONS.map((item) => [item.type, 0])) as Record<KnowledgeGraphEdgeType, number>;
    for (const edge of snapshot?.edges ?? []) counts[edge.type] = (counts[edge.type] ?? 0) + 1;
    return counts;
  }, [snapshot]);

  const nodeTypeCounts = useMemo(() => {
    const counts = Object.fromEntries(GRAPH_NODE_TYPE_OPTIONS.map((item) => [item.type, 0])) as Record<KnowledgeGraphNodeType, number>;
    for (const node of displaySnapshot?.nodes ?? []) counts[node.type] = (counts[node.type] ?? 0) + 1;
    return counts;
  }, [displaySnapshot]);

  const edgeTypeCounts = useMemo(() => {
    const counts = Object.fromEntries(GRAPH_EDGE_TYPE_OPTIONS.map((item) => [item.type, 0])) as Record<KnowledgeGraphEdgeType, number>;
    for (const edge of displaySnapshot?.edges ?? []) counts[edge.type] = (counts[edge.type] ?? 0) + 1;
    return counts;
  }, [displaySnapshot]);

  const searchMatchIds = useMemo(() => (
    displaySnapshot && debouncedSearch
      ? matchGraphNodeIds(displaySnapshot.nodes, debouncedSearch)
      : new Set<string>()
  ), [debouncedSearch, displaySnapshot]);

  const searchMatchList = useMemo(() => (
    displaySnapshot ? displaySnapshot.nodes.filter((node) => searchMatchIds.has(node.id)) : []
  ), [displaySnapshot, searchMatchIds]);

  const selectedCustomEdges = useMemo(() => {
    if (!snapshot || !selectedNode) return [];
    return snapshot.edges.filter((edge) =>
      edge.type === 'custom_relation'
      && (edge.source === selectedNode.id || edge.target === selectedNode.id));
  }, [selectedNode, snapshot]);

  const allSelectedNodeConnections = useMemo(() => {
    if (!selectedNode || !displaySnapshot) return [];
    return displaySnapshot.edges
      .filter((edge) => edge.source === selectedNode.id || edge.target === selectedNode.id)
      .map((edge) => {
        const other = nodeById.get(edge.source === selectedNode.id ? edge.target : edge.source) ?? null;
        const sharedTags = other?.tags?.length && selectedNode.tags?.length
          ? other.tags.filter((tag) => selectedNode.tags?.includes(tag))
          : [];
        return { edge, other, sharedTags };
      })
      .sort((left, right) => (Number(right.edge.weight) || 0) - (Number(left.edge.weight) || 0));
  }, [displaySnapshot, nodeById, selectedNode]);

  const activePerspective = GRAPH_PERSPECTIVES.find((item) => item.id === perspective) ?? GRAPH_PERSPECTIVES[0];
  const viewMode: GraphViewMode = layoutMode === 'local'
    ? 'focus'
    : customView ? 'custom' : perspective === 'paper'
      ? 'overview'
      : perspective === 'mixed'
        ? 'mixed'
        : 'custom';

  useEffect(() => {
    quickRelationSourceRef.current = quickRelationSourceNode;
  }, [quickRelationSourceNode]);

  useEffect(() => {
    const handle = window.setTimeout(() => setDebouncedSearch(search.trim()), 220);
    return () => window.clearTimeout(handle);
  }, [search]);

  useEffect(() => {
    const handle = window.setTimeout(() => setDebouncedEmbeddingNeighbors(embeddingNeighbors), 260);
    return () => window.clearTimeout(handle);
  }, [embeddingNeighbors]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    void listenLibraryReferenceProgress((progress) => {
      if (!cancelled) setReferenceSyncProgress(progress);
    }).then((nextUnsubscribe) => {
      if (cancelled) {
        nextUnsubscribe();
        return;
      }
      unsubscribe = nextUnsubscribe;
    }).catch(console.error);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    void listenLibraryAffiliationProgress((progress) => {
      if (!cancelled) setAffiliationBackfillProgress(progress);
    }).then((nextUnsubscribe) => {
      if (cancelled) {
        nextUnsubscribe();
        return;
      }
      unsubscribe = nextUnsubscribe;
    }).catch(console.error);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  const serverSearchQuery = preferences.searchMode === 'filter' ? debouncedSearch : '';

  const loadRequestKey = useMemo(() => JSON.stringify([
    isInstitutionPerspective,
    serverSearchQuery,
    layoutMode,
    localNodeId,
    localDepth,
    enabledEdgeTypes.related_by_embedding,
    enabledEdgeTypes.paper_cites_paper,
    enabledEdgeTypes.co_author,
    enabledEdgeTypes.custom_relation,
    enabledNodeTypes.note,
    enabledNodeTypes.tag,
    enabledNodeTypes.category,
    enabledNodeTypes.reference,
    preferences.aggregateEnabled,
    debouncedEmbeddingNeighbors,
    preferences.embeddingBridge,
  ]), [
    isInstitutionPerspective,
    serverSearchQuery,
    layoutMode,
    localNodeId,
    localDepth,
    enabledEdgeTypes.related_by_embedding,
    enabledEdgeTypes.paper_cites_paper,
    enabledEdgeTypes.co_author,
    enabledEdgeTypes.custom_relation,
    enabledNodeTypes.note,
    enabledNodeTypes.tag,
    enabledNodeTypes.category,
    enabledNodeTypes.reference,
    preferences.aggregateEnabled,
    debouncedEmbeddingNeighbors,
    preferences.embeddingBridge,
  ]);

  // 载入快照。聚光搜索不请求后端过滤，保留全图；仅“显示匹配”走服务端过滤。
  // 切换标签页回图谱时若隐藏期间无变更且请求签名一致，直接复用已有快照避免双倍请求和缓存穿透。
  useEffect(() => {
    if (!workspaceActive) return undefined;
    const fetchSignature = `${loadRequestKey}::${refreshToken}`;
    if (lastFetchedSignatureRef.current === fetchSignature && !dirtyWhileHiddenRef.current) {
      return undefined;
    }
    dirtyWhileHiddenRef.current = false;
    let cancelled = false;
    let finished = false;

    async function loadGraph() {
      setLoading(true);
      setError('');
      const startedAt = performance.now();
      perfMark('graph:snapshot');
      try {
        const graph = await getKnowledgeGraph(
          isInstitutionPerspective
            ? {
                perspective: 'institution',
                search: serverSearchQuery,
                localNodeId: layoutMode === 'local' ? localNodeId : '',
                localDepth: layoutMode === 'local' ? localDepth : 0,
                graphNodeLimit: MAX_BACKEND_NODES,
                graphEdgeLimitPerNode: MAX_BACKEND_EDGES_PER_NODE,
              }
            : {
                search: serverSearchQuery,
                localNodeId: layoutMode === 'local' ? localNodeId : '',
                localDepth: layoutMode === 'local' ? localDepth : 0,
                includeEmbeddingEdges: enabledEdgeTypes.related_by_embedding,
                includeReferences: enabledEdgeTypes.paper_cites_paper || enabledNodeTypes.reference,
                includeCoAuthors: enabledEdgeTypes.co_author,
                includeCustomRelations: enabledEdgeTypes.custom_relation,
                includeNotes: enabledNodeTypes.note,
                includeTags: enabledNodeTypes.tag,
                includeCategories: enabledNodeTypes.category || preferences.aggregateEnabled,
                embeddingStrategy: 'mutual-knn',
                embeddingK: debouncedEmbeddingNeighbors,
                embeddingBridge: preferences.embeddingBridge,
                graphNodeLimit: MAX_BACKEND_NODES,
                graphEdgeLimitPerNode: MAX_BACKEND_EDGES_PER_NODE,
              },
        );
        if (cancelled) return;
        lastFetchedSignatureRef.current = fetchSignature;
        setSnapshotState({ requestKey: loadRequestKey, snapshot: graph });
        setSelectedNode((current) =>
          current && graph.nodes.some((node) => node.id === current.id)
            ? graph.nodes.find((node) => node.id === current.id) ?? null
            : null);
        setSelectedEdge((current) =>
          current && graph.edges.some((edge) => edge.id === current.id)
            ? graph.edges.find((edge) => edge.id === current.id) ?? null
            : null);
        setPerf((current) => ({ ...current, snapshotMs: Math.round(performance.now() - startedAt) }));
      } catch (loadError) {
        if (!cancelled) {
          lastFetchedSignatureRef.current = null;
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      } finally {
        finished = true;
        if (!cancelled) setLoading(false);
        perfMeasure('graph snapshot', 'graph:snapshot');
      }
    }

    void loadGraph();
    return () => {
      cancelled = true;
      if (!finished) {
        lastFetchedSignatureRef.current = null;
        setLoading(false);
      }
    };
  }, [
    workspaceActive,
    loadRequestKey,
    isInstitutionPerspective,
    serverSearchQuery,
    preferences.aggregateEnabled,
    debouncedEmbeddingNeighbors,
    preferences.embeddingBridge,
    enabledEdgeTypes.custom_relation,
    enabledEdgeTypes.co_author,
    enabledEdgeTypes.paper_cites_paper,
    enabledEdgeTypes.related_by_embedding,
    enabledNodeTypes.note,
    enabledNodeTypes.tag,
    enabledNodeTypes.category,
    enabledNodeTypes.reference,
    layoutMode,
    localDepth,
    localNodeId,
    refreshToken,
  ]);

  const graphSignature = useMemo(
    () => (displaySnapshot
      ? computeGraphSignature(displaySnapshot, 1, {
          layoutMode,
          localLayout: preferences.localLayout,
          localNodeId: layoutMode === 'local' ? localNodeId : '',
        })
      : ''),
    [displaySnapshot, layoutMode, localNodeId, preferences.localLayout],
  );

  const graphScopeKey = useMemo(() => {
    const activeNodeTypes = (Object.keys(enabledNodeTypes) as KnowledgeGraphNodeType[])
      .filter((type) => enabledNodeTypes[type])
      .sort()
      .join(',');
    const activeEdgeTypes = (Object.keys(enabledEdgeTypes) as KnowledgeGraphEdgeType[])
      .filter((type) => enabledEdgeTypes[type])
      .sort()
      .join(',');
    const expandedCategories = Array.from(expandedCategoryIds).sort().join(',');
    return JSON.stringify([
      layoutMode,
      preferences.localLayout,
      localNodeId,
      localDepth,
      viewMode,
      perspective,
      collapseIsolatedPapers,
      facets.communityId ?? '',
      facets.categoryId ?? '',
      facets.yearMin ?? null,
      facets.yearMax ?? null,
      facets.tag ?? '',
      facets.readingProgress ?? 'all',
      facets.ragStatus ?? '',
      Number(facets.minSimilarity) || 0,
      debouncedEmbeddingNeighbors,
      preferences.embeddingBridge,
      serverSearchQuery,
      activeNodeTypes,
      activeEdgeTypes,
      expandedCategories,
    ]);
  }, [
    collapseIsolatedPapers,
    debouncedEmbeddingNeighbors,
    enabledEdgeTypes,
    enabledNodeTypes,
    expandedCategoryIds,
    facets.categoryId,
    facets.communityId,
    facets.minSimilarity,
    facets.ragStatus,
    facets.readingProgress,
    facets.tag,
    facets.yearMax,
    facets.yearMin,
    layoutMode,
    localDepth,
    localNodeId,
    perspective,
    preferences.embeddingBridge,
    preferences.localLayout,
    serverSearchQuery,
    viewMode,
  ]);

  const layoutSignatureRef = useRef('');
  layoutSignatureRef.current = graphSignature;
  // 元素 effect 只负责画布增量；布局参数走 ref，避免拖动滑杆时重建元素。
  const layoutPrefsRef = useRef({ localLayout: preferences.localLayout, forces: preferences.forces });
  layoutPrefsRef.current = { localLayout: preferences.localLayout, forces: preferences.forces };

  // 元素构建/增量更新。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !displaySnapshot || !snapshotState || snapshotState.requestKey !== loadRequestKey) return;
    const elementsStartedAt = performance.now();
    canvas.syncSnapshot(displaySnapshot, graphScopeKey, {
      mode: layoutMode, localNodeId, signature: graphSignature, ...layoutPrefsRef.current,
    }, { localizeNodeLabel: displayNodeLabel, colorMode: preferences.colorBy, degreeByNode });
    setPerf((current) => ({
      ...current,
      elementsMs: Math.round(performance.now() - elementsStartedAt),
    }));
    const frameHandle = window.requestAnimationFrame(() => {
      setPerf((current) => ({
        ...current,
        firstFrameMs: Math.round(performance.now() - elementsStartedAt),
      }));
    });
    return () => window.cancelAnimationFrame(frameHandle);
  }, [
    cyEpoch,
    degreeByNode,
    displayNodeLabel,
    displaySnapshot,
    graphScopeKey,
    graphSignature,
    layoutMode,
    loadRequestKey,
    localNodeId,
    preferences.colorBy,
    snapshotState,
  ]);

  // 力参数/局部布局变化后防抖重排；不影响元素增量更新。
  const forceSignature = [
    preferences.forces.gravity,
    preferences.forces.repulsion,
    preferences.forces.edgeLength,
    preferences.localLayout,
  ].join('|');
  const previousForceSignatureRef = useRef(forceSignature);
  useEffect(() => {
    if (previousForceSignatureRef.current === forceSignature) return undefined;
    previousForceSignatureRef.current = forceSignature;
    const handle = window.setTimeout(() => {
      const radial = layoutMode === 'local' && preferences.localLayout === 'radial';
      canvasRef.current?.rerunLayout({
        mode: layoutMode,
        localLayout: preferences.localLayout,
        localNodeId,
        forces: preferences.forces,
        signature: layoutSignatureRef.current,
        fit: radial,
      });
    }, 250);
    return () => window.clearTimeout(handle);
  }, [
    forceSignature,
    layoutMode,
    localNodeId,
    preferences.forces,
    preferences.localLayout,
  ]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !displaySnapshot) return;
    canvas.setHighlight(debouncedSearch ? searchMatchIds : new Set(), preferences.searchMode === 'spotlight');
    canvas.setHealthHighlight(activeNoteHealthCategory);
    canvas.syncLod(displaySnapshot, { lodEnabled: preferences.lodEnabled, lodRatio: preferences.lodRatio });
  }, [cyEpoch, displaySnapshot, graphScopeKey, layoutMode, debouncedSearch, searchMatchIds,
    preferences.searchMode, preferences.lodEnabled, preferences.lodRatio, activeNoteHealthCategory]);

  useEffect(() => {
    if (workspaceActive) canvasRef.current?.resize();
  }, [workspaceActive]);

  useEffect(() => {
    const selected = selectedEdge ?? selectedNode;
    if (selected) canvasRef.current?.select(selected.id);
    else canvasRef.current?.clearSelection();
  }, [selectedEdge, selectedNode, cyEpoch, displaySnapshot, graphScopeKey, layoutMode]);

  const selectGraphNode = useCallback((node: KnowledgeGraphNode) => {
    pendingFocusNodeIdRef.current = null;
    setSelectedNode(node);
    setSelectedEdge(null);
    setContextMenu(null);
  }, []);

  const selectGraphEdge = useCallback((edge: KnowledgeGraphEdge) => {
    pendingFocusNodeIdRef.current = null;
    setSelectedEdge(edge);
    setSelectedNode(null);
    setContextMenu(null);
  }, []);

  const fitGraph = useCallback(() => canvasRef.current?.fit(), []);
  const zoomGraphBy = useCallback((factor: number) => canvasRef.current?.zoomBy(factor), []);
  const rerunLayout = useCallback(() => {
    canvasRef.current?.rerunLayout({
      mode: layoutMode, localLayout: preferences.localLayout, localNodeId,
      forces: preferences.forces, signature: graphSignature,
    });
  }, [graphSignature, layoutMode, localNodeId, preferences.forces, preferences.localLayout]);

  const focusSelectedAsLocal = useCallback(() => {
    if (!selectedNode) return;
    setLocalNodeId(selectedNode.id);
    setLayoutMode('local');
  }, [selectedNode]);

  const focusGraphNode = useCallback((node: KnowledgeGraphNode) => {
    if (!canvasRef.current?.focusNode(node.id)) return;
    setSelectedEdge(null);
    setSelectedNode(node);
  }, []);

  const focusLocalNode = useCallback((node: KnowledgeGraphNode) => {
    setLocalNodeId(node.id);
    setLayoutMode('local');
  }, []);

  const exportGraphPng = useCallback(() => {
    const blob = canvasRef.current?.exportPng();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `paperquay-knowledge-graph-${Date.now()}.png`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, []);

  const exportGraphJson = useCallback(() => {
    const graph = displaySnapshot ?? snapshot;
    if (!graph) return;
    const blob = new Blob([JSON.stringify(graph, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `paperquay-knowledge-graph-${Date.now()}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, [displaySnapshot, snapshot]);

  const refreshGraph = useCallback(() => {
    void invalidateKnowledgeGraphCache().finally(() => {
      setRefreshToken((value) => value + 1);
    });
  }, []);

  const syncReferences = useCallback(async () => {
    setReferenceSyncWorking(true);
    setError('');
    try {
      await fetchAllLibraryReferences(false);
      refreshGraph();
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : String(syncError));
    } finally {
      setReferenceSyncWorking(false);
    }
  }, [refreshGraph]);

  const backfillAffiliations = useCallback(async () => {
    setAffiliationBackfillWorking(true);
    setError('');
    setActionNotice('');
    try {
      const result = await backfillLibraryAuthorAffiliations();
      setActionNotice(l(
        `已完成作者机构回填：更新 ${result.updated} 篇，跳过 ${result.skipped} 篇${result.failed > 0 ? `，失败 ${result.failed} 篇` : ''}。`,
        `Author affiliations backfilled: updated ${result.updated}, skipped ${result.skipped}${result.failed > 0 ? `, failed ${result.failed}` : ''}.`,
      ));
      refreshGraph();
    } catch (backfillError) {
      setError(backfillError instanceof Error ? backfillError.message : String(backfillError));
    } finally {
      setAffiliationBackfillWorking(false);
    }
  }, [l, refreshGraph]);

  const applyPerspective = useCallback((nextPerspective: GraphPerspective) => {
    const nextNodes = perspectiveNodeTypes(nextPerspective);
    setCustomView(false);
    setPerspective(nextPerspective);
    setEnabledNodeTypes(nextNodes);
    setEnabledEdgeTypes(perspectiveEdgeTypes(nextPerspective));
    if (nextPerspective === 'semantic' || nextPerspective === 'institution') {
      setLayoutMode('global');
    }
    if (localNodeId && !isLocalNodeCompatibleWithNodeTypes(localNodeId, nextNodes)) {
      setLocalNodeId('');
      setLayoutMode('global');
    }
    setSelectedNode((current) => (
      current && !nextNodes[current.type] ? null : current
    ));
    if (nextPerspective !== 'paper') setExpandedCategoryIds(new Set());
    if (nextPerspective === 'institution') setCollapseIsolatedPapers(false);
    const latestPreferences = latestPreferencesRef.current;
    if (!latestPreferences.colorByOverridden) {
      const colorBy = defaultColorByForPerspective(nextPerspective);
      if (colorBy !== latestPreferences.colorBy) {
        updatePreferences({ colorBy });
      }
    }
  }, [localNodeId, updatePreferences]);

  const handleViewModeChange = useCallback((mode: GraphViewMode) => {
    if (mode === 'overview') {
      applyPerspective('paper');
      setLayoutMode('global');
      return;
    }
    if (mode === 'mixed') {
      applyPerspective('mixed');
      setLayoutMode('global');
      return;
    }
    if (mode === 'focus') {
      const centerId = localNodeId || selectedNode?.id;
      if (!centerId) {
        setError(l('请先在图中选择一个节点作为聚焦中心。', 'Select a node in the graph as the focus center first.'));
        return;
      }
      setLocalNodeId(centerId);
      setLayoutMode('local');
      return;
    }
    // 切回自定义视图模式时必须退出局部聚焦模式，否则 viewMode 会锁死在 Focus。
    setLayoutMode('global');
    setCustomView(true);
  }, [applyPerspective, l, localNodeId, selectedNode]);

  // 图例/侧栏中的临时节点与边显隐切换与 perspective 解耦，避免视角下拉框意外跳到「自定义关系」。
  const toggleNodeType = useCallback((type: KnowledgeGraphNodeType) => {
    setCustomView(true);
    setEnabledNodeTypes((current) => ({ ...current, [type]: !current[type] }));
  }, []);

  const toggleEdgeType = useCallback((type: KnowledgeGraphEdgeType) => {
    setCustomView(true);
    setEnabledEdgeTypes((current) => ({ ...current, [type]: !current[type] }));
  }, []);

  const togglePanel = useCallback((panel: string) => {
    setCollapsedPanels((current) => ({ ...current, [panel]: !current[panel] }));
  }, []);

  const createRelation = useCallback(async (
    source: KnowledgeGraphNode | null,
    target: KnowledgeGraphNode | null,
    label = relationLabel,
    description = relationDescription,
  ) => {
    if (!source || !target || source.id === target.id) {
      setError(l('请选择两个不同节点。', 'Select two different nodes.'));
      return;
    }
    setRelationWorking(true);
    setError('');
    try {
      const relation = await createKnowledgeGraphRelation({ source: source.id, target: target.id, label, description });
      const edge: KnowledgeGraphEdge = {
        id: relation.id,
        source: relation.source,
        target: relation.target,
        type: relation.type,
        label: relation.label,
        description: relation.description,
        confidence: relation.confidence,
        weight: relation.weight ?? 0.58,
        createdAt: relation.createdAt,
        updatedAt: relation.updatedAt,
      };
      setSnapshotState((current) => current
        ? {
            ...current,
            snapshot: {
              ...current.snapshot,
              edges: current.snapshot.edges.some((item) => item.id === edge.id)
                ? current.snapshot.edges.map((item) => (item.id === edge.id ? edge : item))
                : [...current.snapshot.edges, edge],
            },
          }
        : current);
      setEnabledEdgeTypes((current) => {
        if (current.custom_relation) return current;
        // 增量添加自定义边：开启边可见性但不触发全量布局重排或缩放重置。
        canvasRef.current?.preserveNextRelationView();
        return { ...current, custom_relation: true };
      });
      setSelectedEdge(edge);
      setSelectedNode(null);
      setRelationDescription('');
      setRelationLabel('related');
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    } finally {
      setRelationWorking(false);
    }
  }, [l, relationDescription, relationLabel]);

  const startCrossPaperQaForNodes = useCallback(async (
    topicTitle: string,
    paperNodes: KnowledgeGraphNode[],
  ) => {
    setError('');
    setActionNotice('');
    const built = buildGraphGlobalQaSession({
      topicTitle,
      paperNodes,
      isEnglish,
    });
    if (!built) {
      setActionNotice(l('当前范围没有可用于跨文献问答的论文节点。', 'No paper nodes available for cross-paper QA in this scope.'));
      return;
    }
    try {
      await upsertQaSession(built.session);
      emitOpenGlobalQaSession({
        sessionId: built.session.id,
        paperIds: built.paperIds,
        title: built.session.title,
        initialPrompt: built.initialPrompt,
        anchorPaperId: built.paperIds[0],
      });
      if (built.truncatedCount > 0) {
        setActionNotice(l(
          `已创建跨文献问答会话（纳入前 ${built.paperIds.length} 篇文献，已跳过 ${built.truncatedCount} 篇）。`,
          `Created cross-paper QA session with first ${built.paperIds.length} papers (${built.truncatedCount} omitted).`,
        ));
      }
    } catch (qaError) {
      setError(qaError instanceof Error ? qaError.message : String(qaError));
    }
  }, [isEnglish, l]);

  const createReadingListForNodes = useCallback(async (
    topicTitle: string,
    paperNodes: KnowledgeGraphNode[],
    summaryText?: string,
  ) => {
    setError('');
    setActionNotice('');
    const built = buildTopicReadingListNote({
      topicTitle,
      paperNodes,
      isEnglish,
      summaryText,
    });
    if (!built) {
      setActionNotice(l('当前范围没有可生成阅读清单的论文节点。', 'No paper nodes available to build a reading list.'));
      return;
    }
    try {
      const contentJson = parseMarkdownToTiptap(built.content) as Record<string, unknown>;
      const created = await createNote({
        paperId: 'global-notes',
        type: 'standalone',
        pageKind: 'index',
        title: built.title,
        content: built.content,
        contentJson,
        contentText: built.content,
        tags: built.tags,
        linkedPaperIds: built.linkedPaperIds,
      });
      openNoteTab(created.id, created.title);
      setActionNotice(l(
        `已生成主题阅读清单笔记《${created.title}》。`,
        `Created reading list note "${created.title}".`,
      ));
    } catch (noteError) {
      setError(noteError instanceof Error ? noteError.message : String(noteError));
    }
  }, [isEnglish, l, openNoteTab]);

  const handleStartClusterQa = useCallback((clusterId: string) => {
    const community = snapshot?.metadata?.communities?.find((item) => item.id === clusterId);
    const paperNodes = collectClusterPaperNodes(snapshot, clusterId);
    void startCrossPaperQaForNodes(community?.label || clusterId, paperNodes);
  }, [snapshot, startCrossPaperQaForNodes]);

  const handleCreateClusterReadingList = useCallback((clusterId: string) => {
    const community = snapshot?.metadata?.communities?.find((item) => item.id === clusterId);
    const paperNodes = collectClusterPaperNodes(snapshot, clusterId);
    const summaryText = community?.keywords?.length
      ? l(`核心关键词：${community.keywords.join('、')}`, `Keywords: ${community.keywords.join(', ')}`)
      : undefined;
    void createReadingListForNodes(community?.label || clusterId, paperNodes, summaryText);
  }, [createReadingListForNodes, l, snapshot]);

  const handleStartLocalQa = useCallback(() => {
    const centerNode = localNodeId ? nodeById.get(localNodeId) : null;
    const topicTitle = centerNode ? displayNodeLabel(centerNode) : l('局部邻域', 'Local neighborhood');
    const paperNodes = collectNeighborhoodPaperNodes(displaySnapshot ?? snapshot, localNodeId, undefined, localDepth);
    void startCrossPaperQaForNodes(topicTitle, paperNodes);
  }, [displayNodeLabel, displaySnapshot, l, localDepth, localNodeId, nodeById, snapshot, startCrossPaperQaForNodes]);

  const handleCreateLocalReadingList = useCallback(() => {
    const centerNode = localNodeId ? nodeById.get(localNodeId) : null;
    const topicTitle = centerNode ? displayNodeLabel(centerNode) : l('局部邻域', 'Local neighborhood');
    const paperNodes = collectNeighborhoodPaperNodes(displaySnapshot ?? snapshot, localNodeId, undefined, localDepth);
    void createReadingListForNodes(topicTitle, paperNodes);
  }, [createReadingListForNodes, displayNodeLabel, displaySnapshot, l, localDepth, localNodeId, nodeById, snapshot]);

  const deleteRelation = useCallback(async (relationId: string, expectedUpdatedAt?: number) => {
    setRelationWorking(true);
    setError('');
    try {
      const resolvedExpectedUpdatedAt = expectedUpdatedAt
        ?? snapshot?.edges.find((edge) => edge.id === relationId)?.updatedAt;
      await deleteKnowledgeGraphRelation(relationId, resolvedExpectedUpdatedAt);
      setSnapshotState((current) => current
        ? {
            ...current,
            snapshot: {
              ...current.snapshot,
              edges: current.snapshot.edges.filter((edge) => edge.id !== relationId),
            },
          }
        : current);
      setSelectedEdge((current) => (current?.id === relationId ? null : current));
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    } finally {
      setRelationWorking(false);
    }
  }, [snapshot?.edges]);

  useEffect(() => {
    if (selectedEdge?.type !== 'custom_relation') {
      setEdgeEdit(null);
      return;
    }
    setEdgeEdit({
      label: selectedEdge.label ?? '',
      description: selectedEdge.description ?? '',
      weight: Number(selectedEdge.weight) || 0.58,
      working: false,
    });
  }, [selectedEdge?.description, selectedEdge?.id, selectedEdge?.label, selectedEdge?.type, selectedEdge?.weight]);

  const saveEdgeEdit = useCallback(async () => {
    if (!selectedEdge || !edgeEdit || selectedEdge.type !== 'custom_relation') return;
    const nextLabel = edgeEdit.label.trim();
    const nextDescription = edgeEdit.description.trim();
    const nextWeight = Number(edgeEdit.weight);
    const prevLabel = (selectedEdge.label ?? '').trim();
    const prevDescription = (selectedEdge.description ?? '').trim();
    const prevWeight = Number(selectedEdge.weight) || 0.58;
    if (!nextLabel) return;
    setEdgeEdit((current) => (current ? { ...current, working: true } : current));
    setError('');
    try {
      if (
        nextLabel === prevLabel
        && nextDescription === prevDescription
        && Math.abs(nextWeight - prevWeight) < 1e-6
      ) {
        return;
      }
      const updated = await updateKnowledgeGraphRelation(selectedEdge.id, {
        label: edgeEdit.label,
        description: edgeEdit.description,
        weight: edgeEdit.weight,
        expectedUpdatedAt: selectedEdge.updatedAt,
      });
      const nextEdge: KnowledgeGraphEdge = { ...selectedEdge, ...updated };
      setSnapshotState((current) => current
        ? {
            ...current,
            snapshot: {
              ...current.snapshot,
              edges: current.snapshot.edges.map((edge) => (edge.id === nextEdge.id ? nextEdge : edge)),
            },
          }
        : current);
      setSelectedEdge(nextEdge);
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    } finally {
      setEdgeEdit((current) => (current ? { ...current, working: false } : current));
    }
  }, [edgeEdit, selectedEdge]);

  const startQuickRelation = useCallback((node: KnowledgeGraphNode) => {
    if ((node.type !== 'paper' && node.type !== 'note') || node.isAggregatedCluster) return;
    setQuickRelationSourceNode(node);
    setRelationSourceNode(node);
    setSelectedNode(node);
    setSelectedEdge(null);
    setContextMenu(null);
  }, []);

  const cancelQuickRelation = useCallback(() => {
    setQuickRelationSourceNode(null);
  }, []);

  const interactionSampleRef = useRef(false);
  const interactionFrameRef = useRef<number | null>(null);
  const startInteractionSampling = useCallback(() => {
    if (interactionSampleRef.current) return;
    interactionSampleRef.current = true;
    const startedAt = performance.now();
    const deltas: number[] = [];
    let last = startedAt;
    const tick = (now: number) => {
      deltas.push(now - last);
      last = now;
      if (now - startedAt < 700) {
        interactionFrameRef.current = window.requestAnimationFrame(tick);
        return;
      }
      interactionSampleRef.current = false;
      interactionFrameRef.current = null;
      if (deltas.length === 0) return;
      deltas.sort((left, right) => left - right);
      const percentile = (ratio: number) => deltas[Math.min(deltas.length - 1, Math.floor(deltas.length * ratio))];
      setPerf((current) => ({
        ...current,
        interactionP50: Math.round(percentile(0.5) * 10) / 10,
        interactionP95: Math.round(percentile(0.95) * 10) / 10,
      }));
    };
    interactionFrameRef.current = window.requestAnimationFrame(tick);
  }, []);

  useEffect(() => () => {
    if (interactionFrameRef.current !== null) window.cancelAnimationFrame(interactionFrameRef.current);
    hoverChannel.dispose();
  }, [hoverChannel]);

  // 事件处理器走 ref，输入文字/切换面板不会重建 cytoscape。
  const handlersRef = useRef<GraphEventHandlers>({
    onNodeTap: () => {},
    onEdgeTap: () => {},
    onBackgroundTap: () => {},
    onNodeDoubleTap: () => {},
    onNodeContextMenu: () => {},
    onHover: () => {},
    onViewAdjusted: () => {},
    onZoom: () => {},
    onDragFree: () => {},
    onQuickRelationTarget: () => false,
    onEscape: () => {},
  });
  handlersRef.current = {
    onNodeTap: selectGraphNode,
    onEdgeTap: selectGraphEdge,
    onBackgroundTap: () => {
      pendingFocusNodeIdRef.current = null;
      hoveredElementIdRef.current = null;
      setSelectedNode(null);
      setSelectedEdge(null);
      setContextMenu(null);
      canvasRef.current?.clearSelection();
    },
    onNodeDoubleTap: (node) => {
      const clusterKey = resolveAggregatedClusterKey(node);
      if (clusterKey === UNLINKED_PAPERS_CLUSTER_KEY) {
        setCollapseIsolatedPapers(false);
        return;
      }
      if (clusterKey) {
        setExpandedCategoryIds((current) => new Set(current).add(clusterKey));
        return;
      }
      focusLocalNode(node);
    },
    onNodeContextMenu: (node, position) => {
      selectGraphNode(node);
      const rect = containerRef.current?.getBoundingClientRect();
      setContextMenu({
        x: (rect?.left ?? 0) + position.x,
        y: (rect?.top ?? 0) + position.y,
        node,
      });
    },
    onHover: (payload) => {
      hoverChannel.publish(payload);
      syncGraphHoverHighlight(canvasRef.current?.cy ?? null, payload, hoveredElementIdRef);
    },
    onViewAdjusted: () => {
      canvasRef.current?.markAdjusted();
      startInteractionSampling();
      canvasRef.current?.scheduleLabels(120);
    },
    onZoom: () => {
      if (displaySnapshot) canvasRef.current?.syncLod(displaySnapshot, preferences);
      canvasRef.current?.scheduleLabels(80);
      startInteractionSampling();
    },
    onDragFree: () => {
      canvasRef.current?.markAdjusted();
      const cy = canvasRef.current?.cy ?? null;
      if (cy && layoutSignatureRef.current) persistGraphPositions(cy, layoutSignatureRef.current);
    },
    onQuickRelationTarget: (node) => {
      const source = quickRelationSourceRef.current;
      if (!source || source.id === node.id) return false;
      if ((node.type !== 'paper' && node.type !== 'note') || node.isAggregatedCluster) return false;
      void createRelation(source, node).then(() => setQuickRelationSourceNode(null));
      return true;
    },
    onEscape: () => {
      if (!workspaceActiveRef.current) return;
      pendingFocusNodeIdRef.current = null;
      hoveredElementIdRef.current = null;
      hoverChannel.publish(null);
      setSelectedNode(null);
      setSelectedEdge(null);
      setContextMenu(null);
      setQuickRelationSourceNode(null);
      canvasRef.current?.clearSelection();
    },
  };

  // cytoscape 实例：渲染器变化时重建（WebGL 只能在初始化时选择）。
  const rendererMode = preferences.renderer === 'webgl' && webglSupported ? 'webgl' : 'canvas';
  useEffect(() => {
    if (!containerRef.current) return undefined;
    let disconnectResizeObserver: (() => void) | null = null;
    const theme = resolveGraphTheme(
      (name) => window.getComputedStyle(document.documentElement).getPropertyValue(name),
      document.documentElement.classList.contains('dark'),
    );
    const styles = rendererMode === 'webgl'
      ? degradeStylesForWebgl(buildGraphStyles(theme))
      : buildGraphStyles(theme);

    const cy = cytoscape({
      container: containerRef.current,
      elements: [],
      style: styles,
      minZoom: 0.08,
      maxZoom: 2.8,
      hideEdgesOnViewport: false,
      hideLabelsOnViewport: false,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      ...(rendererMode === 'webgl' ? { webgl: true } : {}),
    });
    const canvas = new GraphCanvasController(cy, {
      hasSize: () => workspaceActiveRef.current && graphContainerHasSize(containerRef.current),
      cancelLayout: disposeGraphLayoutClient,
      restore: applyStoredPositions,
      layout: runGraphLayout,
      onLayout: (result) => setPerf((current) => ({
        ...current, layoutMs: Math.round(result.durationMs), layoutStrategy: result.strategy,
      })),
    });
    canvasRef.current = canvas;
    setCyEpoch((value) => value + 1);

    const themeObserver = new MutationObserver(() => {
      const nextTheme = resolveGraphTheme(
        (name) => window.getComputedStyle(document.documentElement).getPropertyValue(name),
        document.documentElement.classList.contains('dark'),
      );
      const nextStyles = rendererMode === 'webgl'
        ? degradeStylesForWebgl(buildGraphStyles(nextTheme))
        : buildGraphStyles(nextTheme);
      cy.style(nextStyles);
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });

    if (containerRef.current) {
      const resizeObserver = new ResizeObserver(([entry]) => {
          if (entry) setCompactCanvas(entry.contentRect.width < 760);
        if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = window.setTimeout(() => {
          resizeTimerRef.current = null;
          canvas.resize();
        }, 180);
      });
      resizeObserver.observe(containerRef.current);
      disconnectResizeObserver = () => resizeObserver.disconnect();
    }

    const detachEvents = attachGraphEvents(cy, {
      container: containerRef.current,
      handlersRef,
      workspaceActiveRef,
    });

    return () => {
      detachEvents();
      hoveredElementIdRef.current = null;
      hoverChannel.publish(null);
      disconnectResizeObserver?.();
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      themeObserver.disconnect();
      canvas.dispose();
      canvasRef.current = null;
    };
  }, [hoverChannel, rendererMode]);

  // 隐藏期间仅记录变更脏标记；重新激活时仅当脏才刷新，且不无条件清空后端快照缓存。
  const wasWorkspaceActiveRef = useRef(workspaceActive);
  useEffect(() => {
    if (!workspaceActive) {
      hoveredElementIdRef.current = null;
      hoverChannel.publish(null);
    }
    if (shouldRefreshOnWorkspaceActivate(wasWorkspaceActiveRef.current, workspaceActive, dirtyWhileHiddenRef.current)) {
      dirtyWhileHiddenRef.current = false;
      setRefreshToken((value) => value + 1);
    }
    wasWorkspaceActiveRef.current = workspaceActive;
  }, [hoverChannel, workspaceActive]);

  // 文献/笔记/RAG 及外部 MCP 变更：隐藏时仅记脏标记，活跃时防抖刷新且保留位置。
  useEffect(() => {
    const events = [
      NOTE_CHANGED_EVENT,
      NATIVE_PAPER_UPDATED_EVENT,
      LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
      LIBRARY_PAPERS_IMPORTED_EVENT,
      LIBRARY_PAPERS_DELETED_EVENT,
      LIBRARY_CATEGORIES_UPDATED_EVENT,
      LIBRARY_READING_UPDATED_EVENT,
      RAG_INDEX_STATUS_UPDATED_EVENT,
      EXTERNAL_LIBRARY_WRITE_EVENT,
      EXTERNAL_NOTES_WRITE_EVENT,
      EXTERNAL_GRAPH_WRITE_EVENT,
      'paperquay:native-summary-updated',
      'paperquay:native-mineru-status-updated',
    ];
    const schedule = () => {
      if (!workspaceActiveRef.current) {
        dirtyWhileHiddenRef.current = true;
        return;
      }
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        setRefreshToken((value) => value + 1);
      }, AUTO_REFRESH_DEBOUNCE_MS);
    };
    for (const event of events) window.addEventListener(event, schedule);
    return () => {
      for (const event of events) window.removeEventListener(event, schedule);
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  // 文献库/阅读器/笔记“在图中查看”：切换视角并聚焦到指定节点，同时清除可能遮挡目标节点的筛选与搜索。
  useEffect(() => {
    const applyFocus = (detail: OpenGraphFocusEventDetail | null) => {
      if (!detail) return;
      const nodeId = detail.nodeId
        || (detail.paperId ? `paper:${detail.paperId}` : '')
        || (detail.noteId ? `note:${detail.noteId}` : '');
      if (!nodeId) return;
      const isNote = nodeId.startsWith('note:');
      pendingFocusNodeIdRef.current = nodeId;
      setFocusRequestToken((value) => value + 1);
      setCollapseIsolatedPapers(false);
      setSearch('');
      setDebouncedSearch('');
      setFacets({ ...DEFAULT_GRAPH_FACETS });
      setActiveNoteHealthCategory(null);
      setCustomView(false);
      setPerspective(isNote ? 'note' : 'paper');
      setEnabledNodeTypes(perspectiveNodeTypes(isNote ? 'note' : 'paper'));
      setEnabledEdgeTypes(perspectiveEdgeTypes(isNote ? 'note' : 'paper'));
      setLocalNodeId(nodeId);
      setLayoutMode('local');
      setSelectedNode(null);
      setSelectedEdge(null);
    };
    // 首次打开时工作区尚未挂载，消费 App 暂存的请求。
    applyFocus(consumePendingGraphFocus());
    const handle = (event: Event) => {
      applyFocus((event as CustomEvent<OpenGraphFocusEventDetail>).detail ?? null);
      consumePendingGraphFocus();
    };
    window.addEventListener(OPEN_GRAPH_FOCUS_EVENT, handle);
    return () => window.removeEventListener(OPEN_GRAPH_FOCUS_EVENT, handle);
  }, []);

  // 聚焦请求的目标快照到达并展开孤立节点后，自动在右侧检查器选中目标节点。
  useEffect(() => {
    const pendingId = pendingFocusNodeIdRef.current;
    if (!pendingId || !displaySnapshot || !snapshotState || snapshotState.requestKey !== loadRequestKey) return;
    if (layoutMode === 'local' && localNodeId !== pendingId) return;
    const target = displaySnapshot.nodes.find((node) => node.id === pendingId) ?? null;
    pendingFocusNodeIdRef.current = null;
    if (target) {
      setSelectedNode(target);
      setSelectedEdge(null);
    }
  }, [displaySnapshot, focusRequestToken, layoutMode, loadRequestKey, localNodeId, snapshotState]);

  const searchMatchCount = searchMatchIds.size;
  useEffect(() => {
    setSearchIndex((current) => (searchMatchList.length === 0 ? 0 : Math.min(current, searchMatchList.length - 1)));
  }, [searchMatchList.length]);

  const stepSearch = useCallback((delta: number) => {
    if (searchMatchList.length === 0) return;
    const nextIndex = (searchIndex + delta + searchMatchList.length) % searchMatchList.length;
    setSearchIndex(nextIndex);
    focusGraphNode(searchMatchList[nextIndex]);
  }, [focusGraphNode, searchIndex, searchMatchList]);

  const snapshotMetadata = useMemo(
    () => (snapshot ? readSnapshotMetadata(snapshot) : null),
    [snapshot],
  );
  const samplingSummary = useMemo(() => {
    const parts = [formatGraphSamplingSummary(snapshotMetadata, isEnglish ? 'en' : 'zh')].filter(Boolean);
    if (displaySnapshot && typeFilteredSnapshot && displaySnapshot.edges.length < typeFilteredSnapshot.edges.length) {
      parts.push(isEnglish
        ? `Edge budget kept ${displaySnapshot.edges.length}/${typeFilteredSnapshot.edges.length}`
        : `边预算保留 ${displaySnapshot.edges.length}/${typeFilteredSnapshot.edges.length}`);
    }
    return parts.join(' · ');
  }, [displaySnapshot, isEnglish, snapshotMetadata, typeFilteredSnapshot]);

  const resolveEdgeTypeLabel = useCallback(
    (type: KnowledgeGraphEdgeType) => edgeTypeLabel(type, isEnglish),
    [isEnglish],
  );
  const resolveRagStatusLabel = useCallback(
    (status: KnowledgeGraphNode['ragStatus']) => ragStatusLabel(status, isEnglish),
    [isEnglish],
  );

  const relationTargetOptions = useMemo(() => {
    const normalizedRelationTargetSearch = relationTargetSearch.trim().toLowerCase();
    return (displaySnapshot?.nodes ?? [])
      .filter((node) => node.id !== relationSourceNode?.id && (node.type === 'paper' || node.type === 'note'))
      .filter((node) => {
        if (!normalizedRelationTargetSearch) return true;
        return [displayNodeLabel(node), node.subtitle, node.id]
          .filter(Boolean)
          .join('\n')
          .toLowerCase()
          .includes(normalizedRelationTargetSearch);
      })
      .slice(0, 50);
  }, [displayNodeLabel, displaySnapshot?.nodes, relationSourceNode?.id, relationTargetSearch]);

  const contextMenuEntries = useMemo<MenuEntry[]>(() => {
    if (!contextMenu) return [];
    const node = contextMenu.node;
    const canOpen = node.type === 'paper' || node.type === 'note';
    const isVirtualCluster = Boolean(node.isAggregatedCluster || node.id.startsWith('cluster:'));
    const canCreateCustomRelation = (node.type === 'paper' || node.type === 'note') && !isVirtualCluster;
    return [
      {
        id: 'graph-node-open',
        label: l('打开', 'Open'),
        icon: <FileText className="h-3.5 w-3.5" strokeWidth={1.8} />,
        disabled: !canOpen,
        hint: !canOpen ? l('仅文献/笔记可打开', 'Papers & notes only') : undefined,
        onSelect: () => {
          void openGraphNode(node).catch(console.error);
        },
      },
      {
        id: 'graph-node-local',
        label: l('设为局部中心', 'Use as local center'),
        icon: <Crosshair className="h-3.5 w-3.5" strokeWidth={1.8} />,
        disabled: isVirtualCluster,
        onSelect: () => {
          focusLocalNode(node);
        },
      },
      { type: 'separator', id: 'graph-node-relation-separator' },
      {
        id: 'graph-node-quick-relation',
        label: l('从此节点添加连接', 'Add relation from here'),
        icon: <Link2 className="h-3.5 w-3.5" strokeWidth={1.8} />,
        disabled: !canCreateCustomRelation,
        hint: !canCreateCustomRelation ? l('仅文献/笔记支持自定义关系', 'Papers & notes only') : undefined,
        onSelect: () => {
          startQuickRelation(node);
        },
      },
      {
        id: 'graph-node-relation-source',
        label: l('设为关系起点', 'Set relation source'),
        icon: <GitBranch className="h-3.5 w-3.5" strokeWidth={1.8} />,
        disabled: !canCreateCustomRelation,
        hint: !canCreateCustomRelation ? l('仅文献/笔记支持自定义关系', 'Papers & notes only') : undefined,
        onSelect: () => {
          setRelationSourceNode(node);
          setSidebarOpen(true);
          setCollapsedPanels((current) => ({ ...current, customRelations: false }));
        },
      },
    ];
  }, [contextMenu, focusLocalNode, l, openGraphNode, startQuickRelation]);

  const nodeCount = displaySnapshot?.nodes.length ?? 0;
  const edgeCount = displaySnapshot?.edges.length ?? 0;
  const institutionCoverage = snapshot?.metadata?.institutionCoverage ?? null;
  const visibleNodeTypes: GraphNodeTypeOption[] = isInstitutionPerspective
    ? INSTITUTION_NODE_TYPES
    : VISIBLE_NODE_TYPES;
  const visibleEdgeTypes: GraphEdgeTypeOption[] = isInstitutionPerspective
    ? INSTITUTION_EDGE_TYPES
    : VISIBLE_EDGE_TYPES;

  return (
    <div className="flex h-full min-h-0 overflow-hidden rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface)]">
      {sidebarOpen && <GraphSidebar
        customView={customView}
        onCollapse={() => setSidebarOpen(false)}
        l={l}
        isEnglish={isEnglish}
        workspaceActive={workspaceActive}
        search={search}
        onSearchChange={setSearch}
        searchMode={preferences.searchMode}
        onSearchModeChange={(mode) => updatePreferences({ searchMode: mode })}
        searchMatchCount={searchMatchCount}
        onSearchStep={stepSearch}
        viewMode={viewMode}
        onViewModeChange={handleViewModeChange}
        perspective={perspective}
        perspectives={GRAPH_PERSPECTIVES}
        activePerspective={activePerspective}
        onPerspectiveChange={applyPerspective}
        colorBy={preferences.colorBy}
        onColorByChange={(mode: GraphColorMode) => updatePreferences({ colorBy: mode, colorByOverridden: true })}
        layoutMode={layoutMode}
        onLayoutModeChange={(mode) => {
          if (mode === 'local') handleViewModeChange('focus');
          else setLayoutMode('global');
        }}
        localLayout={preferences.localLayout}
        onLocalLayoutChange={(mode) => updatePreferences({ localLayout: mode })}
        localDepth={localDepth}
        onLocalDepthChange={setLocalDepth}
        localNodeId={localNodeId}
        nodeTypes={visibleNodeTypes}
        edgeTypes={visibleEdgeTypes}
        nodeTypeCounts={nodeTypeCounts}
        edgeTypeCounts={edgeTypeCounts}
        enabledNodeTypes={enabledNodeTypes}
        enabledEdgeTypes={enabledEdgeTypes}
        onToggleNodeType={toggleNodeType}
        onToggleEdgeType={toggleEdgeType}
        embeddingNeighbors={embeddingNeighbors}
        onEmbeddingNeighborsChange={setEmbeddingNeighbors}
        embeddingBridge={preferences.embeddingBridge}
        onEmbeddingBridgeChange={(value) => updatePreferences({ embeddingBridge: value })}
        forces={preferences.forces}
        onForceChange={(key, value) => {
          updatePreferences({
            forces: { ...latestPreferencesRef.current.forces, [key]: value },
          });
        }}
        onResetForces={() => updatePreferences({ forces: { ...DEFAULT_GRAPH_FORCES } })}
        renderer={preferences.renderer}
        onRendererChange={(renderer) => updatePreferences({ renderer })}
        webglSupported={webglSupported}
        edgeBudget={preferences.edgeBudget}
        onEdgeBudgetChange={(value) => updatePreferences({ edgeBudget: value })}
        lodEnabled={preferences.lodEnabled}
        onLodEnabledChange={(value) => updatePreferences({ lodEnabled: value })}
        lodRatio={preferences.lodRatio}
        onLodRatioChange={(value) => updatePreferences({ lodRatio: value })}
        aggregateThreshold={preferences.aggregateThreshold}
        onAggregateThresholdChange={(value) => updatePreferences({
          aggregateThreshold: Math.max(200, Math.min(10_000, Number(value) || DEFAULT_GRAPH_PREFERENCES.aggregateThreshold)),
        })}
        aggregateEnabled={preferences.aggregateEnabled}
        onAggregateEnabledChange={(value) => updatePreferences({ aggregateEnabled: value })}
        relationSourceNode={relationSourceNode}
        relationTargetNode={relationTargetNode}
        relationTargetSearch={relationTargetSearch}
        onRelationTargetSearchChange={setRelationTargetSearch}
        relationTargetOptions={relationTargetOptions}
        relationLabel={relationLabel}
        onRelationLabelChange={setRelationLabel}
        relationDescription={relationDescription}
        onRelationDescriptionChange={setRelationDescription}
        relationWorking={relationWorking}
        selectedNode={selectedNode}
        onUseSelectedAsSource={() => {
          if (selectedNode && (selectedNode.type === 'paper' || selectedNode.type === 'note') && !selectedNode.isAggregatedCluster) {
            setRelationSourceNode(selectedNode);
          }
        }}
        onChooseRelationTarget={(node) => {
          selectGraphNode(node);
          if (relationSourceNode && relationSourceNode.id !== node.id) setRelationTargetNode(node);
        }}
        onCreateRelation={() => {
          void createRelation(relationSourceNode, relationTargetNode).then(() => {
            setRelationTargetNode(null);
            setRelationSourceNode(null);
          });
        }}
        collapsedPanels={collapsedPanels}
        onTogglePanel={togglePanel}
        nodeCount={nodeCount}
        edgeCount={edgeCount}
        samplingSummary={samplingSummary}
        graphQuality={snapshot?.metadata?.graphQuality ?? null}
        topNodes={graphStats.topNodes}
        onFocusNode={focusGraphNode}
        displayNodeLabel={displayNodeLabel}
        perf={perf}
        referenceSyncProgress={referenceSyncProgress}
        referenceSyncWorking={referenceSyncWorking}
        onSyncReferences={() => void syncReferences()}
        institutionCoverage={institutionCoverage}
        affiliationBackfillProgress={affiliationBackfillProgress}
        affiliationBackfillWorking={affiliationBackfillWorking}
        onBackfillAffiliations={() => void backfillAffiliations()}
        onRefresh={refreshGraph}
        onRerunLayout={rerunLayout}
        onFit={fitGraph}
        onFocusSelectedAsLocal={focusSelectedAsLocal}
        onExportPng={exportGraphPng}
        onExportJson={exportGraphJson}
        canFocusSelected={Boolean(selectedNode)}
        communities={snapshot?.metadata?.communities ?? []}
        facets={facets}
        hasActiveFacets={hasActiveFacets}
        onFacetsChange={setFacets}
        onResetFacets={() => setFacets({ ...DEFAULT_GRAPH_FACETS })}
        availableCategories={availableCategories}
        availableTags={availableTags}
        onStartClusterQa={handleStartClusterQa}
        onCreateClusterReadingList={handleCreateClusterReadingList}
        onStartLocalQa={handleStartLocalQa}
        onCreateLocalReadingList={handleCreateLocalReadingList}
        noteHealth={snapshot?.metadata?.noteHealth ?? null}
        showNoteHealthStrip={Boolean(enabledNodeTypes.note || perspective === 'note')}
        activeNoteHealthCategory={enabledNodeTypes.note ? activeNoteHealthCategory : null}
        onToggleNoteHealthCategory={(issue) => {
          if (!enabledNodeTypes.note) {
            setEnabledNodeTypes((current) => ({ ...current, note: true }));
          }
          setActiveNoteHealthCategory((current) => (current === issue ? null : issue));
        }}
        isolatedPaperCount={isolatedPaperCount}
        collapseIsolatedPapers={collapseIsolatedPapers}
        onToggleCollapseIsolatedPapers={() => setCollapseIsolatedPapers((current) => !current)}
        onOpenAuthorAliases={() => setAuthorAliasesOpen(true)}
      />}

      <section className="pq-graph-canvas relative min-w-0 flex-1 bg-[radial-gradient(circle_at_1px_1px,var(--pq-border)_1px,transparent_0)] [background-size:22px_22px]">
        <div ref={containerRef} className="h-full w-full" />

        {!sidebarOpen && <Button size="sm" className="absolute left-3 top-3 z-10"
          aria-expanded={false} onClick={() => setSidebarOpen(true)}>{l('图谱设置', 'Graph controls')}</Button>}
        <GraphToolbar
          compactLegend={compactCanvas && Boolean(selectedEdge || selectedNode)}
          l={l}
          isEnglish={isEnglish}
          onZoomIn={() => zoomGraphBy(1.25)}
          onZoomOut={() => zoomGraphBy(1 / 1.25)}
          onFit={fitGraph}
          nodeTypes={visibleNodeTypes}
          edgeTypes={visibleEdgeTypes}
          nodeTypeCounts={nodeTypeCounts}
          edgeTypeCounts={edgeTypeCounts}
          baseNodeTypeCounts={baseNodeTypeCounts}
          baseEdgeTypeCounts={baseEdgeTypeCounts}
          enabledNodeTypes={enabledNodeTypes}
          enabledEdgeTypes={enabledEdgeTypes}
          onToggleNodeType={toggleNodeType}
          onToggleEdgeType={toggleEdgeType}
        />

        {(error || actionNotice || quickRelationSourceNode) ? (
          <div
            data-graph-banner-stack
            className="pointer-events-none absolute left-4 top-4 z-20 flex max-w-md flex-col gap-2"
          >
            {error ? (
              <div
                role="alert"
                className="pointer-events-auto flex items-start gap-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-danger)] shadow-[var(--pq-shadow-float)]"
              >
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1">{error}</span>
                <button
                  type="button"
                  onClick={() => setError('')}
                  aria-label={l('关闭错误提示', 'Dismiss error')}
                  title={l('关闭', 'Dismiss')}
                  className="rounded p-0.5 text-[var(--pq-danger)] hover:bg-[color-mix(in_srgb,var(--pq-danger)_14%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            ) : null}

            {actionNotice && !error ? (
              <div
                role="status"
                className="pointer-events-auto flex items-center gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface)] px-3 py-2 text-xs text-[var(--pq-text)] shadow-[var(--pq-shadow-float)]"
              >
                <span className="min-w-0 flex-1">{actionNotice}</span>
                <button
                  type="button"
                  onClick={() => setActionNotice('')}
                  aria-label={l('关闭提示', 'Dismiss notice')}
                  className="rounded px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)] hover:bg-[var(--pq-bg-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
                >
                  {l('关闭', 'Dismiss')}
                </button>
              </div>
            ) : null}

            {quickRelationSourceNode ? (
              <div className="pointer-events-auto flex items-center gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border)] bg-[var(--pq-surface)] px-3 py-2 text-xs text-[var(--pq-text)] shadow-[var(--pq-shadow-float)]">
                <Link2 className="h-4 w-4 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
                <span className="min-w-0 flex-1 truncate">
                  {l(`已选择起点：${displayNodeLabel(quickRelationSourceNode)}。点击另一个节点添加连接。`, `Source: ${displayNodeLabel(quickRelationSourceNode)}. Click another node to add a relation.`)}
                </span>
                <button
                  type="button"
                  onClick={cancelQuickRelation}
                  className="ml-1 shrink-0 rounded px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)] hover:bg-[var(--pq-bg-secondary)] hover:text-[var(--pq-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
                >
                  {l('取消', 'Cancel')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {contextMenu ? (
          <Menu
            x={contextMenu.x}
            y={contextMenu.y}
            title={displayNodeLabel(contextMenu.node)}
            entries={contextMenuEntries}
            onClose={() => setContextMenu(null)}
            width={236}
          />
        ) : null}

        {loading ? (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--pq-surface)_72%,transparent)] backdrop-blur-sm">
            <div className="flex items-center gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface)] px-3 py-2 text-xs text-[var(--pq-text-muted)] shadow-[var(--pq-shadow-float)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              {l('正在构建图谱...', 'Building graph...')}
            </div>
          </div>
        ) : null}

        {!loading && !error && nodeCount === 0 ? (
          <div className="absolute inset-0 flex items-center justify-center p-4">
            {isInstitutionPerspective ? (
              <div className="flex max-w-md flex-col items-center rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border)] bg-[var(--pq-surface)] px-5 py-6 text-center text-xs leading-5 text-[var(--pq-text-muted)] shadow-[var(--pq-shadow-soft)]">
                <p className="text-[var(--pq-text)] font-medium">
                  {l('暂无机构或课题组节点', 'No institution or research group nodes yet')}
                </p>
                <p className="mt-1.5">
                  {institutionCoverage && institutionCoverage.totalPapers > 0
                    ? l(
                        `当前文库共 ${institutionCoverage.totalPapers} 篇文献，已提取机构/课题组覆盖 ${institutionCoverage.papersCovered} 篇。可通过 OpenAlex 批量回填作者机构信息，或为文献添加「组:课题组名」标签。`,
                        `${institutionCoverage.papersCovered}/${institutionCoverage.totalPapers} library papers have institution or group metadata. Backfill author affiliations via OpenAlex or tag papers with "group:<name>".`,
                      )
                    : l(
                        '导入文献后可通过 OpenAlex 回填作者机构信息，或为文献添加「组:课题组名」标签构建机构与课题组网络。',
                        'Import papers, backfill author affiliations via OpenAlex, or add "group:<name>" tags to build the institution network.',
                      )}
                </p>
                <button
                  type="button"
                  disabled={affiliationBackfillWorking}
                  onClick={() => void backfillAffiliations()}
                  className="mt-3 inline-flex h-8 items-center justify-center gap-1.5 rounded-[var(--pq-radius-sm)] bg-[var(--pq-accent-button-bg)] px-3 text-xs font-medium text-[var(--pq-accent-button-text)] transition hover:bg-[var(--pq-accent-button-bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)] disabled:opacity-50"
                >
                  {affiliationBackfillWorking ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>
                    {affiliationBackfillWorking
                      ? l('正在回填作者机构...', 'Backfilling affiliations...')
                      : l('通过 OpenAlex 回填作者机构', 'Backfill author affiliations via OpenAlex')}
                  </span>
                </button>
                {affiliationBackfillProgress ? (
                  <div className="mt-2 text-[11px] text-[var(--pq-text-faint)]">
                    {l(
                      `进度 ${affiliationBackfillProgress.current}/${affiliationBackfillProgress.total} · 更新 ${affiliationBackfillProgress.updated} · 跳过 ${affiliationBackfillProgress.skipped}${affiliationBackfillProgress.failed > 0 ? ` · 失败 ${affiliationBackfillProgress.failed}` : ''}`,
                      `Progress ${affiliationBackfillProgress.current}/${affiliationBackfillProgress.total} · updated ${affiliationBackfillProgress.updated} · skipped ${affiliationBackfillProgress.skipped}${affiliationBackfillProgress.failed > 0 ? ` · failed ${affiliationBackfillProgress.failed}` : ''}`,
                    )}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border)] bg-[var(--pq-surface)] px-4 py-8 text-center text-xs leading-5 text-[var(--pq-text-muted)]">
                {l('暂无可显示的图谱节点。导入文献、创建笔记或完成 RAG 索引后再试。', 'No graph nodes yet. Import papers, create notes, or build RAG indexes first.')}
              </div>
            )}
          </div>
        ) : null}

        <GraphHoverTooltip
          channel={hoverChannel}
          containerRef={containerRef}
          nodeById={nodeById}
          displayNodeLabel={displayNodeLabel}
          edgeTypeLabel={resolveEdgeTypeLabel}
          ragStatusLabel={resolveRagStatusLabel}
          l={l}
        />

        <GraphInspector
          node={selectedNode}
          edge={selectedEdge}
          nodeById={nodeById}
          connections={allSelectedNodeConnections}
          totalConnectionsCount={allSelectedNodeConnections.length}
          customEdges={selectedCustomEdges}
          edgeEdit={edgeEdit}
          graphQuality={snapshot?.metadata?.graphQuality ?? null}
          displayNodeLabel={displayNodeLabel}
          edgeTypeLabel={resolveEdgeTypeLabel}
          ragStatusLabel={resolveRagStatusLabel}
          l={l}
          onClose={() => {
            hoveredElementIdRef.current = null;
            setSelectedNode(null);
            setSelectedEdge(null);
            canvasRef.current?.clearSelection();
          }}
          onOpenNode={(node) => void openGraphNode(node).catch(console.error)}
          onFocusLocal={focusLocalNode}
          onStartQuickRelation={startQuickRelation}
          onSelectEdge={selectGraphEdge}
          onSelectNode={selectGraphNode}
          onDeleteRelation={(relationId) => {
            const expectedUpdatedAt = selectedEdge?.id === relationId
              ? selectedEdge.updatedAt
              : selectedCustomEdges.find((item) => item.id === relationId)?.updatedAt;
            void deleteRelation(relationId, expectedUpdatedAt);
          }}
          onEdgeEditChange={setEdgeEdit}
          onSaveEdgeEdit={() => void saveEdgeEdit()}
          onFocusEdgeNode={focusGraphNode}
          onStartClusterQa={handleStartClusterQa}
          onCreateClusterReadingList={handleCreateClusterReadingList}
        />
      </section>

      <AuthorAliasWorkbenchModal
        open={authorAliasesOpen}
        onClose={() => setAuthorAliasesOpen(false)}
        onChanged={refreshGraph}
      />
    </div>
  );
}
