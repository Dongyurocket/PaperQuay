import { Button } from '../../ui/button';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpenText,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  Loader2,
  MoreHorizontal,
  Pause,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { useLocaleText } from '../../i18n/uiLanguage';
import {
  estimateRagDocumentOverview,
  exportRagOverviewToNote,
  generateRagDocumentOverview,
  getRagDocumentOverview,
  isDesktopBridgeAvailable,
  listenRagOverviewProgress,
  pauseRagDocumentOverview,
  refreshRagDocumentStructure,
  setRagLongDocOverride,
  type PauseRagDocumentOverviewOptions,
  type RagDocumentOverviewPayloadV2,
  type RagOverviewChapterCardV2,
  type RagOverviewEstimateV2,
  type RagOverviewExportNoteResultV2,
  type RagOverviewSynthesisMode,
  type RagRefreshDocumentStructureResultV2,
} from '../../services/desktop';
import {
  getOverviewConcurrencyPreference,
  getOverviewLowReasoningPreference,
  subscribeAppSettings,
} from '../../app/settings/appSettingsCache';
import {
  OVERVIEW_CONCURRENCY_MAX,
  OVERVIEW_CONCURRENCY_MIN,
} from '../../shared/appSettingsContract.cjs';
import type {
  RagLongDocType,
  RagOverviewChapterCard,
  RagOverviewGranularity,
  RagOverviewPlannedChapter,
  RagSetLongDocOverrideResult,
} from '../../types/reader';
import { cn } from '../../utils/cn';
import {
  EMPTY_LONG_DOC_OVERVIEW_STATE,
  useLongDocOverviewStore,
} from '../../stores/useLongDocOverviewStore';
import {
  formatOverviewErrorMessage,
  getOverviewUnavailableMessage,
  getOverviewUnavailableReason,
  isOverviewEstimateUnavailable,
} from './overviewErrorHelpers';
import {
  formatGranularityLabel,
  formatStructureSourceLabel,
  inspectOverviewCorruption,
  isFrontOrBackMatterChapter,
  sanitizeOverviewSummaryText,
} from './overview/summarySanitizer';
import { LongDocChapterCard } from './overview/LongDocChapterCard';
import { LongDocConfirmCard } from './overview/LongDocConfirmCard';

export interface LongDocOverviewPanelApi {
  estimateOverview?: typeof estimateRagDocumentOverview;
  generateOverview?: typeof generateRagDocumentOverview;
  pauseOverview?:
    | ((request: PauseRagDocumentOverviewOptions) => Promise<{ paused: boolean; requestId?: string }>)
    | ((requestId: string) => Promise<{ paused: boolean; requestId?: string }>);
  getOverview?: typeof getRagDocumentOverview;
  exportOverviewToNote?: typeof exportRagOverviewToNote;
  setLongDocOverride?: typeof setRagLongDocOverride;
  listenProgress?: typeof listenRagOverviewProgress;
  refreshStructure?: typeof refreshRagDocumentStructure;
}

export interface LongDocOverviewPanelProps {
  documentKey: string;
  sourceRevision?: number;
  expectedSourceSignature?: string;
  paperId?: string;
  paperTitle?: string;
  sourceType?: string;
  locale?: 'zh-CN' | 'en-US';
  defaultDocType?: RagLongDocType;
  initialLongDocOverride?: boolean | null;
  initialOverview?: RagDocumentOverviewPayloadV2 | null;
  /** Zero-LLM persisted state lookup on mount; defaults to false (zero automatic IPC fetches until user interacts). */
  loadPersistedOnMount?: boolean;
  llmConfig?: Record<string, unknown> | null;
  modelKey?: string;
  aiConfigured?: boolean;
  onJumpToPage?: (pageNumber: number, nodeId?: string) => void;
  onAskAboutChapter?: (chapter: RagOverviewChapterCard) => void;
  onNoteExported?: (result: RagOverviewExportNoteResultV2) => void;
  onLongDocOverrideChanged?: (
    override: boolean | null,
    result: RagSetLongDocOverrideResult,
  ) => void;
  l?: (zh: string, en: string) => string;
  api?: LongDocOverviewPanelApi;
}

const DOC_TYPE_OPTIONS: ReadonlyArray<{ value: RagLongDocType; zh: string; en: string }> = [
  { value: 'thesis', zh: '学位论文 (Thesis)', en: 'Thesis / Dissertation' },
  { value: 'textbook', zh: '教材 / 专著 (Textbook)', en: 'Textbook / Monograph' },
  { value: 'report', zh: '技术报告 (Report)', en: 'Technical Report' },
  { value: 'manual', zh: '手册 / 规范 (Manual)', en: 'Manual / Specification' },
  { value: 'paper', zh: '学术论文 (Paper)', en: 'Research Paper' },
];

const OVERVIEW_CONCURRENCY_TIER_OPTIONS = [
  1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32,
] as const;

type LongDocModeOption = 'auto' | 'on' | 'off';
type ChapterStatusFilter = 'all' | 'done' | 'pending' | 'corrupted';
type ExportScopeOption = 'executive_and_body' | 'all';

function buildOverviewConcurrencyOptions(currentValue: number): number[] {
  const options = new Set<number>(OVERVIEW_CONCURRENCY_TIER_OPTIONS);
  if (
    Number.isInteger(currentValue) &&
    currentValue >= OVERVIEW_CONCURRENCY_MIN &&
    currentValue <= OVERVIEW_CONCURRENCY_MAX
  ) {
    options.add(currentValue);
  }
  return Array.from(options).sort((left, right) => left - right);
}

function formatStructureRefreshNotice(
  result: RagRefreshDocumentStructureResultV2 | null | undefined,
  l: (zh: string, en: string) => string,
  usedAiArbitration = false,
): string {
  const status = typeof result?.status === 'string' ? result.status.trim() : '';
  const nodeCount = Math.max(0, Math.round(Number(result?.nodeCount) || 0));
  const preservedCount = Math.max(0, Math.round(Number(result?.preservedSummaryCount) || 0));
  const hasChapterDelta =
    typeof result?.previousChapterCount === 'number' &&
    typeof result?.nextChapterCount === 'number';
  const chapterDeltaZh = hasChapterDelta
    ? `，顶层章 ${result!.previousChapterCount} → ${result!.nextChapterCount}`
    : '';
  const chapterDeltaEn = hasChapterDelta
    ? `, top chapters ${result!.previousChapterCount} -> ${result!.nextChapterCount}`
    : '';
  const hasSourceDelta =
    Boolean(result?.previousStructureSource) &&
    Boolean(result?.nextStructureSource) &&
    result?.previousStructureSource !== result?.nextStructureSource;
  const sourceDeltaZh = hasSourceDelta
    ? `，来源 ${formatStructureSourceLabel(result?.previousStructureSource, l)} → ${formatStructureSourceLabel(result?.nextStructureSource, l)}`
    : result?.nextStructureSource
      ? `，来源：${formatStructureSourceLabel(result.nextStructureSource, l)}`
      : '';
  const sourceDeltaEn = hasSourceDelta
    ? `, source ${formatStructureSourceLabel(result?.previousStructureSource, l)} -> ${formatStructureSourceLabel(result?.nextStructureSource, l)}`
    : result?.nextStructureSource
      ? `, source: ${formatStructureSourceLabel(result.nextStructureSource, l)}`
      : '';

  if (status === 'refreshed' || status === 'written') {
    const preservedZh = preservedCount > 0 ? `，保留 ${preservedCount} 条未变摘要` : '';
    const preservedEn =
      preservedCount > 0 ? `, preserved ${preservedCount} unchanged summaries` : '';
    const modeTagZh = usedAiArbitration ? '（AI 目录校准）' : '（零 Embedding）';
    const modeTagEn = usedAiArbitration ? ' (AI calibrated)' : ' (zero embedding)';
    return l(
      `已刷新章节划分：共 ${nodeCount} 个节点${chapterDeltaZh}${sourceDeltaZh}${preservedZh}${modeTagZh}。`,
      `Chapter structure refreshed: ${nodeCount} nodes${chapterDeltaEn}${sourceDeltaEn}${preservedEn}${modeTagEn}.`,
    );
  }
  if (status === 'preserved_native_outline' || result?.reason === 'pdf_outline_protected') {
    return l(
      `已保留原生 PDF 目录（${nodeCount} 个节点${chapterDeltaZh}），未用分块降级；可通过粒度切换调整章节卡片划分。`,
      `Preserved native PDF outline (${nodeCount} nodes${chapterDeltaEn}) without downgrading; adjust granularity to tune card grouping.`,
    );
  }
  if (status === 'unchanged') {
    return l(
      `章节结构已为最新（${nodeCount} 个节点${chapterDeltaZh}${sourceDeltaZh}），已有摘要已完整保留。`,
      `Chapter structure is already up to date (${nodeCount} nodes${chapterDeltaEn}${sourceDeltaEn}); existing summaries preserved.`,
    );
  }
  if (status === 'stale') {
    return l(
      '文献来源或章节结构已更新，正在按最新状态重新估算。',
      'Document source or structure changed; re-estimating with latest state.',
    );
  }
  if (status === 'no_chunks') {
    return l(
      '当前本地索引暂无可用正文分块，无法刷新章节划分。',
      'No usable text chunks were found in the local index to refresh chapter structure.',
    );
  }
  if (status === 'blocked') {
    return getOverviewUnavailableMessage(result?.reason ?? 'no_eligible_nodes', 0, l);
  }
  return l(
    `章节结构检查已完成${chapterDeltaZh}${sourceDeltaZh}，正在重新估算。`,
    `Chapter structure check completed${chapterDeltaEn}${sourceDeltaEn}; re-estimating.`,
  );
}

function overrideToModeOption(value: boolean | null | undefined): LongDocModeOption {
  if (value === true) return 'on';
  if (value === false) return 'off';
  return 'auto';
}

function modeOptionToOverride(mode: LongDocModeOption): boolean | null {
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return null;
}

function createOverviewRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `overview-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function formatTokenCount(count: number | undefined): string {
  const n = Math.max(0, Math.round(Number(count) || 0));
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}k`;
  }
  return String(n);
}

export function LongDocOverviewPanel({
  documentKey,
  sourceRevision,
  expectedSourceSignature,
  paperId,
  paperTitle,
  sourceType,
  locale,
  defaultDocType = 'paper',
  initialLongDocOverride = null,
  initialOverview,
  loadPersistedOnMount = false,
  llmConfig,
  modelKey,
  aiConfigured = true,
  onJumpToPage,
  onAskAboutChapter,
  onNoteExported,
  onLongDocOverrideChanged,
  l: localeProp,
  api,
}: LongDocOverviewPanelProps) {
  const hookLocaleText = useLocaleText();
  const l = localeProp ?? hookLocaleText;
  const resolvedLocale: 'zh-CN' | 'en-US' =
    locale ?? (l('zh-CN', 'en-US') === 'en-US' ? 'en-US' : 'zh-CN');

  const estimateFn = api?.estimateOverview ?? estimateRagDocumentOverview;
  const generateFn = api?.generateOverview ?? generateRagDocumentOverview;
  const pauseFn = api?.pauseOverview ?? pauseRagDocumentOverview;
  const getOverviewFn = api?.getOverview ?? getRagDocumentOverview;
  const exportNoteFn = api?.exportOverviewToNote ?? exportRagOverviewToNote;
  const setOverrideFn = api?.setLongDocOverride ?? setRagLongDocOverride;
  const listenProgressFn = api?.listenProgress ?? listenRagOverviewProgress;
  const refreshStructureFn = api?.refreshStructure ?? refreshRagDocumentStructure;

  // Store-lifted per-document runtime state (survives tab switching AND Paper A -> Paper B switching).
  const storeEntry = useLongDocOverviewStore(
    (state) => (documentKey ? state.docs[documentKey] : undefined) ?? EMPTY_LONG_DOC_OVERVIEW_STATE,
  );
  const reconcilePersistedOverview = useLongDocOverviewStore(
    (state) => state.reconcilePersistedOverview,
  );
  const setStoreError = useLongDocOverviewStore((state) => state.setDocError);
  const startStoreGeneration = useLongDocOverviewStore((state) => state.startGeneration);
  const pauseStoreGeneration = useLongDocOverviewStore((state) => state.pauseGeneration);

  const overviewData = storeEntry.overviewData ?? initialOverview ?? null;
  const generating = storeEntry.running;
  const pausing = storeEntry.pausing;
  const progress = storeEntry.progress;

  const [docType, setDocType] = useState<RagLongDocType>(
    overviewData?.docType ?? defaultDocType,
  );
  const [granularity, setGranularity] = useState<RagOverviewGranularity>(
    overviewData?.granularity ?? 'standard',
  );
  const [selectedConcurrency, setSelectedConcurrency] = useState<number>(() =>
    getOverviewConcurrencyPreference(),
  );
  const [selectedLowReasoning, setSelectedLowReasoning] = useState<boolean>(() =>
    getOverviewLowReasoningPreference(),
  );
  const [longDocMode, setLongDocMode] = useState<LongDocModeOption>(
    overrideToModeOption(overviewData?.longDocOverride ?? initialLongDocOverride),
  );
  const [overrideSaving, setOverrideSaving] = useState(false);

  const [loadingPersisted, setLoadingPersisted] = useState(false);
  const [estimate, setEstimate] = useState<RagOverviewEstimateV2 | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [refreshingStructure, setRefreshingStructure] = useState(false);
  const [structureRefreshNotice, setStructureRefreshNotice] = useState('');
  const [aiCalibrateConfirmOpen, setAiCalibrateConfirmOpen] = useState(false);
  const [manageMenuOpen, setManageMenuOpen] = useState(false);
  const [plannedChaptersExpanded, setPlannedChaptersExpanded] = useState(false);
  const [exportingNote, setExportingNote] = useState(false);
  const [exportScope, setExportScope] = useState<ExportScopeOption>('executive_and_body');
  const [exportScopeTouched, setExportScopeTouched] = useState(false);
  const [exportedNoteResult, setExportedNoteResult] =
    useState<RagOverviewExportNoteResultV2 | null>(null);
  const [localErrorMessage, setLocalErrorMessage] = useState('');
  const [expandedChapterIds, setExpandedChapterIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedChapterIds, setSelectedChapterIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<ChapterStatusFilter>('all');
  const [hideAuxiliary, setHideAuxiliary] = useState(true);
  const [auxiliaryExpanded, setAuxiliaryExpanded] = useState(false);

  const estimateRequestSeqRef = useRef(0);
  const docTypeTouchedRef = useRef(false);
  const concurrencyTouchedRef = useRef(false);
  const lowReasoningTouchedRef = useRef(false);
  const mountedRef = useRef(true);
  const getOverviewFnRef = useRef(getOverviewFn);
  getOverviewFnRef.current = getOverviewFn;
  const loadedPersistedKeyRef = useRef<string | null>(null);
  const docIdentity = `${documentKey}::${sourceRevision === undefined ? 'none' : String(sourceRevision)}`;
  const docIdentityRef = useRef(docIdentity);
  const prevDocKeyRef = useRef(documentKey);
  const prevSourceRevisionRef = useRef(sourceRevision);
  const estimateScopeKey = `${docIdentity}::${sourceType ?? ''}::${modelKey ?? ''}`;
  const estimateScopeKeyRef = useRef(estimateScopeKey);

  const errorMessage = localErrorMessage || storeEntry.error;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    return subscribeAppSettings(() => {
      if (!concurrencyTouchedRef.current) {
        setSelectedConcurrency(getOverviewConcurrencyPreference());
      }
      if (!lowReasoningTouchedRef.current) {
        setSelectedLowReasoning(getOverviewLowReasoningPreference());
      }
    });
  }, []);

  // Sync displayed docType / granularity / longDocMode when store or initialOverview hydrates,
  // WITHOUT marking docTypeTouchedRef (so backend docType is never overwritten unintentionally).
  useEffect(() => {
    if (!overviewData) return;
    if (!docTypeTouchedRef.current && overviewData.docType) {
      setDocType(overviewData.docType);
    }
    if (overviewData.granularity) {
      setGranularity(overviewData.granularity);
    }
    if (overviewData.longDocOverride !== undefined) {
      setLongDocMode(overrideToModeOption(overviewData.longDocOverride));
    }
  }, [overviewData]);

  // Seed store if initialOverview includes an activeRequestId so pause is immediately enabled.
  useEffect(() => {
    if (!documentKey || !initialOverview?.activeRequestId) return;
    if (!storeEntry.overviewData) {
      reconcilePersistedOverview(documentKey, initialOverview, sourceType);
    }
  }, [documentKey, initialOverview, reconcilePersistedOverview, sourceType, storeEntry.overviewData]);

  // Defense-in-depth reset of local transient UI state when documentKey or sourceRevision changes without unmounting.
  useEffect(() => {
    if (docIdentityRef.current === docIdentity) {
      return;
    }
    const sameDocRevisionChanged =
      Boolean(documentKey) &&
      prevDocKeyRef.current === documentKey &&
      prevSourceRevisionRef.current !== sourceRevision;
    docIdentityRef.current = docIdentity;
    prevDocKeyRef.current = documentKey;
    prevSourceRevisionRef.current = sourceRevision;
    estimateScopeKeyRef.current = estimateScopeKey;
    loadedPersistedKeyRef.current = null;
    estimateRequestSeqRef.current += 1;
    docTypeTouchedRef.current = false;
    concurrencyTouchedRef.current = false;
    lowReasoningTouchedRef.current = false;
    if (sameDocRevisionChanged) {
      useLongDocOverviewStore.getState().clearDocumentOverview(documentKey);
    }
    const nextEntry = documentKey ? useLongDocOverviewStore.getState().docs[documentKey] : undefined;
    const nextOverview = nextEntry?.overviewData ?? initialOverview ?? null;
    setDocType(nextOverview?.docType ?? defaultDocType);
    setGranularity(nextOverview?.granularity ?? 'standard');
    setSelectedConcurrency(getOverviewConcurrencyPreference());
    setSelectedLowReasoning(getOverviewLowReasoningPreference());
    setLongDocMode(overrideToModeOption(nextOverview?.longDocOverride ?? initialLongDocOverride));
    setOverrideSaving(false);
    setLoadingPersisted(false);
    setEstimate(null);
    setEstimating(false);
    setRefreshingStructure(false);
    setStructureRefreshNotice('');
    setAiCalibrateConfirmOpen(false);
    setManageMenuOpen(false);
    setPlannedChaptersExpanded(false);
    setExportingNote(false);
    setExportScope('executive_and_body');
    setExportScopeTouched(false);
    setExportedNoteResult(null);
    setLocalErrorMessage('');
    setExpandedChapterIds(new Set());
    setSelectedChapterIds(new Set());
    setSearchQuery('');
    setStatusFilter('all');
    setHideAuxiliary(true);
    setAuxiliaryExpanded(false);
  }, [
    defaultDocType,
    docIdentity,
    documentKey,
    estimateScopeKey,
    initialLongDocOverride,
    initialOverview,
    sourceRevision,
  ]);

  // Clear stale estimate whenever sourceType, modelKey, sourceRevision, or documentKey changes (never auto-triggers estimate/LLM).
  useEffect(() => {
    if (estimateScopeKeyRef.current === estimateScopeKey) {
      return;
    }
    estimateScopeKeyRef.current = estimateScopeKey;
    estimateRequestSeqRef.current += 1;
    setEstimate(null);
    setEstimating(false);
    setPlannedChaptersExpanded(false);
    setStructureRefreshNotice('');
  }, [estimateScopeKey]);

  const hasCustomGetOverview = Boolean(api?.getOverview);

  // One-shot zero-LLM persisted lookup on mount (enabled by AssistantSidebar via loadPersistedOnMount={true}).
  useEffect(() => {
    if (!documentKey || !loadPersistedOnMount || initialOverview !== undefined) {
      return;
    }
    if (!hasCustomGetOverview && !isDesktopBridgeAvailable()) {
      return;
    }
    const fetchKey = `${docIdentity}::${sourceType ?? ''}`;
    if (loadedPersistedKeyRef.current === fetchKey) {
      return;
    }
    loadedPersistedKeyRef.current = fetchKey;
    const expectedIdentity = docIdentity;
    let cancelled = false;
    void getOverviewFnRef
      .current({ documentKey, sourceType })
      .then((persisted) => {
        if (
          cancelled ||
          !mountedRef.current ||
          docIdentityRef.current !== expectedIdentity ||
          !persisted
        ) {
          return;
        }
        reconcilePersistedOverview(documentKey, persisted, sourceType);
      })
      .catch(() => {
        // Silent fallback when document has not been indexed yet.
      });
    return () => {
      cancelled = true;
    };
  }, [
    docIdentity,
    documentKey,
    hasCustomGetOverview,
    initialOverview,
    loadPersistedOnMount,
    reconcilePersistedOverview,
    sourceType,
  ]);

  const handleLoadPersistedOverview = useCallback(async () => {
    if (!documentKey || loadingPersisted || refreshingStructure) return;
    const expectedIdentity = docIdentity;
    setLoadingPersisted(true);
    setLocalErrorMessage('');
    setStoreError(documentKey, '');
    try {
      const persisted = await getOverviewFnRef.current({ documentKey, sourceType });
      if (!mountedRef.current || docIdentityRef.current !== expectedIdentity || !persisted) return;
      reconcilePersistedOverview(documentKey, persisted, sourceType);
    } catch (err) {
      if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
      setLocalErrorMessage(
        formatOverviewErrorMessage(
          err,
          l,
          l('读取已保存导览失败', 'Failed to load saved guide'),
        ),
      );
    } finally {
      if (mountedRef.current && docIdentityRef.current === expectedIdentity) {
        setLoadingPersisted(false);
      }
    }
  }, [
    docIdentity,
    documentKey,
    l,
    loadingPersisted,
    reconcilePersistedOverview,
    refreshingStructure,
    setStoreError,
    sourceType,
  ]);

  const handleRequestEstimate = useCallback(
    async (
      nextGranularity: RagOverviewGranularity = granularity,
      options: { preserveRefreshNotice?: boolean; explicitDocType?: RagLongDocType } = {},
    ) => {
      if (!documentKey) return;
      const expectedIdentity = docIdentity;
      const expectedScopeKey = estimateScopeKey;
      const seq = ++estimateRequestSeqRef.current;
      const resolvedDocTypeParam =
        options.explicitDocType !== undefined
          ? options.explicitDocType
          : docTypeTouchedRef.current
            ? docType
            : undefined;
      setEstimating(true);
      setLocalErrorMessage('');
      setStoreError(documentKey, '');
      if (!options.preserveRefreshNotice) {
        setStructureRefreshNotice('');
      }
      try {
        const result = await estimateFn({
          documentKey,
          sourceType,
          ...(resolvedDocTypeParam !== undefined ? { docType: resolvedDocTypeParam } : {}),
          modelKey,
          granularity: nextGranularity,
          ...(typeof sourceRevision === 'number' && Number.isFinite(sourceRevision)
            ? { sourceRevision }
            : {}),
          ...(expectedSourceSignature ? { expectedSourceSignature } : {}),
        });
        if (
          !mountedRef.current ||
          docIdentityRef.current !== expectedIdentity ||
          estimateScopeKeyRef.current !== expectedScopeKey ||
          estimateRequestSeqRef.current !== seq
        ) {
          return;
        }
        setEstimate(result);
        if (!docTypeTouchedRef.current && result.docType) {
          setDocType(result.docType);
        }
        if (result.granularity) {
          setGranularity(result.granularity);
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          docIdentityRef.current !== expectedIdentity ||
          estimateScopeKeyRef.current !== expectedScopeKey ||
          estimateRequestSeqRef.current !== seq
        ) {
          return;
        }
        setEstimate(null);
        setPlannedChaptersExpanded(false);
        setLocalErrorMessage(
          formatOverviewErrorMessage(
            err,
            l,
            l('估算长文档导览开销失败', 'Failed to estimate overview cost'),
          ),
        );
      } finally {
        if (
          mountedRef.current &&
          docIdentityRef.current === expectedIdentity &&
          estimateScopeKeyRef.current === expectedScopeKey &&
          estimateRequestSeqRef.current === seq
        ) {
          setEstimating(false);
        }
      }
    },
    [
      docIdentity,
      docType,
      documentKey,
      estimateFn,
      estimateScopeKey,
      expectedSourceSignature,
      granularity,
      l,
      modelKey,
      setStoreError,
      sourceRevision,
      sourceType,
    ],
  );

  const handleDocTypeChange = useCallback(
    (nextDocType: RagLongDocType) => {
      docTypeTouchedRef.current = true;
      setDocType(nextDocType);
      if (estimate) {
        void handleRequestEstimate(granularity, { explicitDocType: nextDocType });
      }
    },
    [estimate, granularity, handleRequestEstimate],
  );

  const handleGranularityChange = useCallback(
    (nextGranularity: RagOverviewGranularity) => {
      if (nextGranularity === granularity) return;
      setGranularity(nextGranularity);
      setPlannedChaptersExpanded(false);
      void handleRequestEstimate(nextGranularity);
    },
    [granularity, handleRequestEstimate],
  );

  const handleCancelEstimate = useCallback(() => {
    estimateRequestSeqRef.current += 1;
    setEstimate(null);
    setEstimating(false);
    setPlannedChaptersExpanded(false);
    setStructureRefreshNotice('');
  }, []);

  const handleRefreshStructure = useCallback(
    async (options: { useAiArbitration?: boolean } = {}) => {
      if (!documentKey || generating || estimating || refreshingStructure) return;
      const useAiArbitration = options.useAiArbitration === true;
      const expectedIdentity = docIdentity;
      const expectedScopeKey = estimateScopeKey;
      const refreshSeq = ++estimateRequestSeqRef.current;
      const activeEstimate = estimate;
      const resolvedSourceRevision =
        typeof activeEstimate?.sourceRevision === 'number' &&
        Number.isFinite(activeEstimate.sourceRevision)
          ? activeEstimate.sourceRevision
          : typeof sourceRevision === 'number' && Number.isFinite(sourceRevision)
            ? sourceRevision
            : undefined;
      const resolvedSourceSignature =
        typeof activeEstimate?.sourceSignature === 'string' && activeEstimate.sourceSignature.trim()
          ? activeEstimate.sourceSignature.trim()
          : typeof expectedSourceSignature === 'string' && expectedSourceSignature.trim()
            ? expectedSourceSignature.trim()
            : undefined;
      const resolvedStructureFingerprint =
        typeof activeEstimate?.structureFingerprint === 'string' &&
        activeEstimate.structureFingerprint.trim()
          ? activeEstimate.structureFingerprint.trim()
          : undefined;
      const resolvedDocTypeParam = docTypeTouchedRef.current ? docType : undefined;

      setRefreshingStructure(true);
      setAiCalibrateConfirmOpen(false);
      setManageMenuOpen(false);
      setLocalErrorMessage('');
      setStoreError(documentKey, '');
      setStructureRefreshNotice('');
      let shouldReestimate = false;
      try {
        const result = await refreshStructureFn({
          documentKey,
          sourceType,
          ...(resolvedDocTypeParam !== undefined ? { docType: resolvedDocTypeParam } : {}),
          ...(resolvedSourceRevision !== undefined
            ? { sourceRevision: resolvedSourceRevision }
            : {}),
          ...(resolvedSourceSignature
            ? { expectedSourceSignature: resolvedSourceSignature }
            : {}),
          ...(resolvedStructureFingerprint
            ? { expectedStructureFingerprint: resolvedStructureFingerprint }
            : {}),
          ...(useAiArbitration ? { useAiArbitration: true, llmConfig } : {}),
        });
        if (
          !mountedRef.current ||
          docIdentityRef.current !== expectedIdentity ||
          estimateScopeKeyRef.current !== expectedScopeKey
        ) {
          return;
        }
        setEstimate(null);
        setPlannedChaptersExpanded(false);
        setStructureRefreshNotice(formatStructureRefreshNotice(result, l, useAiArbitration));
        shouldReestimate = estimateRequestSeqRef.current === refreshSeq;
      } catch (err) {
        if (
          !mountedRef.current ||
          docIdentityRef.current !== expectedIdentity ||
          estimateScopeKeyRef.current !== expectedScopeKey
        ) {
          return;
        }
        setLocalErrorMessage(
          formatOverviewErrorMessage(
            err,
            l,
            l('刷新章节划分失败', 'Failed to refresh chapter structure'),
          ),
        );
      } finally {
        if (mountedRef.current && docIdentityRef.current === expectedIdentity) {
          setRefreshingStructure(false);
        }
      }

      if (
        shouldReestimate &&
        mountedRef.current &&
        docIdentityRef.current === expectedIdentity &&
        estimateScopeKeyRef.current === expectedScopeKey
      ) {
        await handleRequestEstimate(granularity, { preserveRefreshNotice: true });
      }
    },
    [
      docIdentity,
      docType,
      documentKey,
      estimate,
      estimateScopeKey,
      estimating,
      expectedSourceSignature,
      generating,
      granularity,
      handleRequestEstimate,
      l,
      llmConfig,
      refreshStructureFn,
      refreshingStructure,
      setStoreError,
      sourceRevision,
      sourceType,
    ],
  );

  const runGeneration = useCallback(
    async (
      options: {
        forceRegenerate?: boolean;
        resumePaused?: boolean;
        synthesisMode?: RagOverviewSynthesisMode;
        targetChapterIds?: string[];
      } = {},
    ) => {
      if (!documentKey || generating || refreshingStructure) return;
      const synthesisMode: RagOverviewSynthesisMode = options.synthesisMode ?? 'full';
      if (
        synthesisMode === 'full' &&
        !options.resumePaused &&
        (estimating || (estimate && isOverviewEstimateUnavailable(estimate)))
      ) {
        return;
      }
      const expectedIdentity = docIdentity;
      const requestId = createOverviewRequestId();
      const resolvedSourceRevision =
        typeof estimate?.sourceRevision === 'number' && Number.isFinite(estimate.sourceRevision)
          ? estimate.sourceRevision
          : typeof sourceRevision === 'number' && Number.isFinite(sourceRevision)
            ? sourceRevision
            : undefined;
      const resolvedExpectedSourceSignature =
        typeof estimate?.sourceSignature === 'string' && estimate.sourceSignature.trim()
          ? estimate.sourceSignature.trim()
          : typeof expectedSourceSignature === 'string' && expectedSourceSignature.trim()
            ? expectedSourceSignature.trim()
            : undefined;
      const resolvedExpectedStructureFingerprint =
        typeof estimate?.structureFingerprint === 'string' &&
        estimate.structureFingerprint.trim()
          ? estimate.structureFingerprint.trim()
          : undefined;
      const resolvedDocTypeParam = docTypeTouchedRef.current ? docType : undefined;

      setLocalErrorMessage('');
      setStructureRefreshNotice('');

      const result = await startStoreGeneration({
        documentKey,
        requestId,
        sourceType,
        synthesisMode,
        targetChapterIds: options.targetChapterIds,
        generateFn,
        listenProgressFn,
        formatError: (err) =>
          formatOverviewErrorMessage(
            err,
            l,
            l('生成长文档导览失败', 'Failed to generate long-document guide'),
          ),
        request: {
          requestId,
          documentKey,
          sourceType,
          ...(resolvedDocTypeParam !== undefined ? { docType: resolvedDocTypeParam } : {}),
          paperTitle,
          llmConfig,
          modelKey,
          responseLanguage: resolvedLocale === 'en-US' ? 'English' : 'Simplified Chinese',
          forceRegenerate: options.forceRegenerate === true,
          ...(synthesisMode !== 'full' ? { synthesisMode } : {}),
          ...(options.targetChapterIds && options.targetChapterIds.length > 0
            ? { targetChapterIds: options.targetChapterIds }
            : {}),
          granularity,
          concurrency: selectedConcurrency,
          overviewLowReasoning: selectedLowReasoning,
          ...(resolvedSourceRevision !== undefined
            ? { sourceRevision: resolvedSourceRevision }
            : {}),
          ...(resolvedExpectedSourceSignature
            ? { expectedSourceSignature: resolvedExpectedSourceSignature }
            : {}),
          ...(resolvedExpectedStructureFingerprint
            ? { expectedStructureFingerprint: resolvedExpectedStructureFingerprint }
            : {}),
        },
      });

      if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
      if (result) {
        if (!docTypeTouchedRef.current && result.docType) {
          setDocType(result.docType);
        }
        if (result.granularity) {
          setGranularity(result.granularity);
        }
        if (synthesisMode === 'selected_chapters') {
          setSelectedChapterIds(new Set());
        }
        setEstimate(null);
        setPlannedChaptersExpanded(false);
      }
    },
    [
      docIdentity,
      docType,
      documentKey,
      estimate,
      estimating,
      expectedSourceSignature,
      generateFn,
      generating,
      granularity,
      l,
      listenProgressFn,
      llmConfig,
      modelKey,
      paperTitle,
      refreshingStructure,
      resolvedLocale,
      selectedConcurrency,
      selectedLowReasoning,
      sourceRevision,
      sourceType,
      startStoreGeneration,
    ],
  );

  const handlePause = useCallback(async () => {
    if (!documentKey || pausing) return;
    await pauseStoreGeneration({
      documentKey,
      sourceType,
      pauseFn,
      formatError: (err) =>
        formatOverviewErrorMessage(err, l, l('暂停生成失败', 'Failed to pause generation')),
    });
  }, [documentKey, l, pauseFn, pauseStoreGeneration, pausing, sourceType]);

  const chapters = useMemo<RagOverviewChapterCardV2[]>(() => {
    if (Array.isArray(overviewData?.chapters) && overviewData.chapters.length > 0) {
      return overviewData.chapters;
    }
    if (Array.isArray(overviewData?.overview?.chapters)) {
      return overviewData.overview.chapters as RagOverviewChapterCardV2[];
    }
    return [];
  }, [overviewData]);

  const corruptionReport = useMemo(
    () => inspectOverviewCorruption(overviewData),
    [overviewData],
  );
  const corruptedNodeIdSet = useMemo(
    () => new Set(corruptionReport.corruptedNodeIds),
    [corruptionReport.corruptedNodeIds],
  );

  const { bodyChapters, auxiliaryChapters } = useMemo(() => {
    const body: RagOverviewChapterCardV2[] = [];
    const aux: RagOverviewChapterCardV2[] = [];
    for (const ch of chapters) {
      if (isFrontOrBackMatterChapter(ch)) {
        aux.push(ch);
      } else {
        body.push(ch);
      }
    }
    return { bodyChapters: body, auxiliaryChapters: aux };
  }, [chapters]);

  const effectiveExportScope: ExportScopeOption = exportScopeTouched
    ? exportScope
    : auxiliaryChapters.length > 0 || (overviewData?.pageCount ?? 0) >= 60
      ? 'executive_and_body'
      : 'all';

  const existingOverviewNoteIds = useMemo(() => {
    const ids = new Set<string>();
    if (Array.isArray(overviewData?.existingOverviewNoteIds)) {
      for (const id of overviewData.existingOverviewNoteIds) {
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
      }
    }
    if (Array.isArray(exportedNoteResult?.existingNoteIds)) {
      for (const id of exportedNoteResult.existingNoteIds) {
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
      }
    }
    return Array.from(ids);
  }, [exportedNoteResult?.existingNoteIds, overviewData?.existingOverviewNoteIds]);

  const handleExportToNote = useCallback(
    async (options: { mode?: 'create' | 'update'; existingNoteId?: string } = {}) => {
      if (!documentKey || exportingNote) return;
      setExportingNote(true);
      setLocalErrorMessage('');
      try {
        const result = await exportNoteFn({
          paperId: paperId ?? documentKey,
          paperTitle,
          documentKey,
          sourceType,
          locale: resolvedLocale,
          scope: effectiveExportScope,
          ...(corruptionReport.corruptedCount > 0 ? { skipCorrupted: true } : {}),
          ...(options.mode ? { mode: options.mode } : {}),
          ...(options.existingNoteId ? { existingNoteId: options.existingNoteId } : {}),
        });
        if (!mountedRef.current) return;
        setExportedNoteResult(result);
        onNoteExported?.(result);
      } catch (err) {
        if (!mountedRef.current) return;
        setLocalErrorMessage(
          formatOverviewErrorMessage(
            err,
            l,
            l('导出带锚点笔记失败', 'Failed to export anchored note'),
          ),
        );
      } finally {
        if (mountedRef.current) setExportingNote(false);
      }
    },
    [
      corruptionReport.corruptedCount,
      documentKey,
      effectiveExportScope,
      exportNoteFn,
      exportingNote,
      l,
      onNoteExported,
      paperId,
      paperTitle,
      resolvedLocale,
      sourceType,
    ],
  );

  const handleLongDocModeChange = useCallback(
    async (nextMode: LongDocModeOption) => {
      if (!documentKey || overrideSaving) return;
      const previousMode = longDocMode;
      const override = modeOptionToOverride(nextMode);
      setLongDocMode(nextMode);
      setOverrideSaving(true);
      setLocalErrorMessage('');
      try {
        const result = await setOverrideFn({
          documentKey,
          sourceType,
          override,
        });
        if (!mountedRef.current) return;
        onLongDocOverrideChanged?.(override, result);
      } catch (err) {
        if (!mountedRef.current) return;
        setLongDocMode(previousMode);
        setLocalErrorMessage(
          formatOverviewErrorMessage(
            err,
            l,
            l('切换长文档模式失败', 'Failed to update long-document mode'),
          ),
        );
      } finally {
        if (mountedRef.current) setOverrideSaving(false);
      }
    },
    [
      documentKey,
      l,
      longDocMode,
      onLongDocOverrideChanged,
      overrideSaving,
      setOverrideFn,
      sourceType,
    ],
  );

  const toggleChapterExpanded = useCallback((nodeId: string) => {
    setExpandedChapterIds((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const toggleChapterSelected = useCallback((nodeId: string) => {
    setSelectedChapterIds((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const concurrencyOptions = useMemo(
    () => buildOverviewConcurrencyOptions(selectedConcurrency),
    [selectedConcurrency],
  );
  const estimateUnavailable = isOverviewEstimateUnavailable(estimate);
  const unavailableReason = getOverviewUnavailableReason(estimate);
  const plannedChapters = useMemo(
    () => (Array.isArray(estimate?.plannedChapters) ? estimate.plannedChapters : []),
    [estimate],
  );
  const plannedByNodeId = useMemo(() => {
    const map = new Map<string, RagOverviewPlannedChapter>();
    for (const item of plannedChapters) {
      if (item?.nodeId) map.set(item.nodeId, item);
    }
    return map;
  }, [plannedChapters]);

  const hasTelemetry =
    typeof progress?.effectiveConcurrency === 'number' ||
    typeof progress?.inFlight === 'number' ||
    progress?.rateLimited === true;

  const isPaused =
    !generating &&
    (overviewData?.paused === true ||
      overviewData?.overviewStatus === 'paused' ||
      overviewData?.status === 'paused');

  const isExecutiveOnly = overviewData?.completeness === 'executive_only';
  const hasPersistedOverview = Boolean(
    overviewData?.overview || chapters.some((chapter) => Boolean(chapter.summary?.trim())),
  );
  const hasChapterSkeleton = chapters.length > 0;

  const sanitizedExecutive = useMemo(
    () =>
      sanitizeOverviewSummaryText(
        overviewData?.overview?.executiveSummary,
        corruptionReport.executiveSummaryCorrupted,
      ),
    [corruptionReport.executiveSummaryCorrupted, overviewData?.overview?.executiveSummary],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filterChapterList = useCallback(
    (list: readonly RagOverviewChapterCardV2[]) => {
      return list.filter((ch) => {
        const chSanitized = sanitizeOverviewSummaryText(
          ch.summary,
          ch.corrupted === true ||
            ch.summaryStatus === 'error' ||
            corruptedNodeIdSet.has(ch.nodeId),
        );
        const isCorrupted = chSanitized.corrupted;
        const isDone = Boolean(chSanitized.text) && !isCorrupted;
        if (statusFilter === 'done' && !isDone) return false;
        if (statusFilter === 'pending' && (isDone || isCorrupted)) return false;
        if (statusFilter === 'corrupted' && !isCorrupted) return false;

        if (!normalizedQuery) return true;
        if (ch.title.toLowerCase().includes(normalizedQuery)) return true;
        if (chSanitized.text.toLowerCase().includes(normalizedQuery)) return true;
        if (
          Array.isArray(ch.subSections) &&
          ch.subSections.some((sub) => sub.title.toLowerCase().includes(normalizedQuery))
        ) {
          return true;
        }
        return false;
      });
    },
    [corruptedNodeIdSet, normalizedQuery, statusFilter],
  );

  const visibleMainChapters = useMemo(
    () => filterChapterList(hideAuxiliary ? bodyChapters : chapters),
    [bodyChapters, chapters, filterChapterList, hideAuxiliary],
  );
  const visibleAuxiliaryChapters = useMemo(
    () => (hideAuxiliary ? filterChapterList(auxiliaryChapters) : []),
    [auxiliaryChapters, filterChapterList, hideAuxiliary],
  );

  const progressPercent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
      : 0;
  const phaseLabel =
    progress?.phase === 'document'
      ? l('汇总全文导览', 'Synthesizing document guide')
      : progress?.phase === 'chapter'
        ? l('汇总章节卡片', 'Rolling up chapters')
        : l('提炼叶子小节', 'Summarizing leaf sections');

  const structureSource = overviewData?.structureSource;
  const displayModelKey = modelKey || overviewData?.overviewModelKey || estimate?.modelKey || '';
  const persistedGranularityLabel = formatGranularityLabel(
    overviewData?.granularity ?? granularity,
    l,
  );
  const completedCount = overviewData?.completedNodeCount ?? chapters.length;
  const totalCount = overviewData?.totalNodes ?? chapters.length;

  const handleConfirmClick = useCallback(() => {
    if (!estimate || estimateUnavailable) return;
    if (estimate.alreadyReady && hasPersistedOverview) {
      handleCancelEstimate();
      return;
    }
    void runGeneration({ forceRegenerate: false, synthesisMode: 'full' });
  }, [estimate, estimateUnavailable, handleCancelEstimate, hasPersistedOverview, runGeneration]);

  return (
    <section
      data-testid="long-doc-overview-panel"
      aria-label={l('长文档导览与章节卡片', 'Long-Document Guide & Chapter Cards')}
      className="space-y-3 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-3.5 text-xs text-[var(--pq-text)]"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--pq-text)]">
            <BookOpenText
              className="h-4 w-4 shrink-0 text-[var(--pq-accent)]"
              strokeWidth={1.8}
            />
            <span>{l('长文档导览 / 章节卡片', 'Long-Document Guide / Chapter Cards')}</span>
          </div>
          <p className="mt-0.5 text-[11px] leading-4 text-[var(--pq-text-muted)]">
            {l(
              '支持 1 次调用快速全书导览、按章按需生成与断点续跑。',
              'Supports 1-call executive guide, on-demand per-chapter synthesis, and resumable progress.',
            )}
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label={l('长文档模式', 'Long-document mode')}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-0.5"
        >
          {(
            [
              ['auto', l('自动', 'Auto')],
              ['on', l('开启', 'On')],
              ['off', l('关闭', 'Off')],
            ] as const
          ).map(([mode, label]) => {
            const checked = longDocMode === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={checked}
                data-testid={`long-doc-override-${mode}`}
                disabled={overrideSaving}
                onClick={() => void handleLongDocModeChange(mode)}
                className={cn(
                  'rounded-md px-2 py-1 text-[11px] font-medium transition',
                  checked
                    ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                    : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Stage 0: Compact Top Status Bar ([文档类型 ▾] [结构来源徽标] [完成度 & 模型] [管理 ▾]) */}
      <div
        data-testid="long-doc-status-bar"
        className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-2.5 py-1.5"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <select
            data-testid="long-doc-type-select"
            aria-label={l('文档类型', 'Document type')}
            value={docType}
            disabled={generating || refreshingStructure}
            onChange={(event) => handleDocTypeChange(event.target.value as RagLongDocType)}
            className="pq-input h-7 rounded-lg px-2 text-[11px] text-[var(--pq-text)]"
          >
            {DOC_TYPE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {l(option.zh, option.en)}
              </option>
            ))}
          </select>

          {structureSource ? (
            <span
              data-testid="long-doc-structure-source-badge"
              className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)]"
            >
              {formatStructureSourceLabel(structureSource, l)}
            </span>
          ) : null}

          {isExecutiveOnly ? (
            <span
              data-testid="long-doc-completeness-badge"
              className="rounded-full bg-[var(--pq-info-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-info)]"
            >
              {l('全书导览已就绪 · 章节卡片按需生成', 'Executive Guide Ready · Chapters On Demand')}
            </span>
          ) : hasPersistedOverview ? (
            <span
              data-testid="long-doc-completeness-badge"
              className="rounded-full bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]"
            >
              {`${persistedGranularityLabel} · ${completedCount}/${totalCount}`}
            </span>
          ) : null}

          {displayModelKey ? (
            <span
              title={displayModelKey}
              className="max-w-[140px] truncate rounded-full border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] text-[var(--pq-text-faint)]"
            >
              {displayModelKey}
            </span>
          ) : null}
        </div>

        <div className="relative shrink-0">
          <button
            type="button"
            data-testid="long-doc-manage-menu-btn"
            aria-haspopup="menu"
            aria-expanded={manageMenuOpen}
            disabled={generating || refreshingStructure || !documentKey}
            onClick={() => setManageMenuOpen((open) => !open)}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] disabled:opacity-50"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
            <span>{l('管理', 'Manage')}</span>
          </button>

          {manageMenuOpen ? (
            <div
              role="menu"
              data-testid="long-doc-manage-menu"
              className="absolute right-0 top-full z-20 mt-1 w-52 space-y-0.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-1 shadow-[var(--pq-shadow-soft)]"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setManageMenuOpen(false);
                  void handleRequestEstimate(granularity);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] text-[var(--pq-text)] hover:bg-[var(--pq-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5 text-[var(--pq-text-muted)]" />
                <span>{l('重新估算 / 重新生成…', 'Re-estimate / Regenerate…')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleRefreshStructure({ useAiArbitration: false })}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] text-[var(--pq-text)] hover:bg-[var(--pq-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5 text-[var(--pq-text-muted)]" />
                <span>{l('刷新章节划分（零 Embedding）', 'Refresh Structure (Zero Embedding)')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!aiConfigured}
                onClick={() => {
                  setManageMenuOpen(false);
                  setAiCalibrateConfirmOpen(true);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] text-[var(--pq-accent)] hover:bg-[var(--pq-hover)] disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>{l('AI 校准目录（低成本可选）', 'AI Calibrate TOC (Low-Cost)')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setManageMenuOpen(false);
                  void handleLoadPersistedOverview();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{l('重新读取已保存导览', 'Reload Saved Guide')}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {/* Inline AI Calibration Cost Confirmation */}
      {aiCalibrateConfirmOpen ? (
        <div
          data-testid="long-doc-ai-calibrate-confirm"
          role="region"
          aria-label={l('AI 目录校准确认', 'Confirm AI TOC calibration')}
          className="space-y-2 rounded-lg border border-[var(--pq-accent-border)] bg-[var(--pq-info-bg)] p-2.5 text-[11px] text-[var(--pq-text)]"
        >
          <p className="leading-4 text-[var(--pq-info)]">
            {l(
              '「AI 校准目录」仅发送紧凑标题清单与页码由模型裁判章节层级（约消耗 1k–5k Token，1–2 次调用），不会重写全文索引。确认执行？',
              '"AI Calibrate TOC" sends only compact candidate headings to refine chapter hierarchy (~1k–5k tokens, 1–2 LLM calls) without rebuilding embeddings. Proceed?',
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              data-testid="long-doc-ai-calibrate-confirm-btn"
              disabled={!aiConfigured || refreshingStructure}
              onClick={() => void handleRefreshStructure({ useAiArbitration: true })}
              className="inline-flex items-center rounded-md font-medium"
            >
              <Sparkles className="h-3 w-3" />
              <span>{l('确认 AI 校准', 'Confirm AI Calibration')}</span>
            </Button>
            <Button
              size="sm"
              onClick={() => setAiCalibrateConfirmOpen(false)}
              className="rounded-md font-medium text-[var(--pq-text-muted)]"
            >
              {l('取消', 'Cancel')}
            </Button>
          </div>
        </div>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          data-testid="long-doc-overview-error"
          className="rounded-lg border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs text-[var(--pq-danger)]"
        >
          {errorMessage}
        </div>
      ) : null}

      {structureRefreshNotice ? (
        <div
          role="status"
          data-testid="long-doc-structure-refresh-status"
          className="rounded-lg border border-[var(--pq-border)] bg-[var(--pq-info-bg)] px-3 py-2 text-[11px] leading-4 text-[var(--pq-info)]"
        >
          {structureRefreshNotice}
        </div>
      ) : null}

      {/* Corruption Warning Banner + One-Click Surgical Repair (P0-1) */}
      {!generating &&
      (corruptionReport.corruptedCount > 0 || corruptionReport.executiveSummaryCorrupted) ? (
        <div
          data-testid="long-doc-overview-corrupted-banner"
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-warning-bg)] px-3 py-2 text-[11px] text-[var(--pq-warning)]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {l(
                `检测到 ${corruptionReport.corruptedCount} 条损坏摘要${corruptionReport.executiveSummaryCorrupted ? '（含全文导览摘要）' : ''}，可仅重算异常项且保留健康缓存。`,
                `Detected ${corruptionReport.corruptedCount} corrupted summaries${corruptionReport.executiveSummaryCorrupted ? ' (including executive summary)' : ''}; repair only broken entries while preserving healthy cache.`,
              )}
            </span>
          </div>
          <Button
            size="sm"
            data-testid="long-doc-overview-repair-btn"
            disabled={!aiConfigured || refreshingStructure || !documentKey}
            onClick={() =>
              void runGeneration({
                synthesisMode: 'repair_corrupted',
                forceRegenerate: false,
              })
            }
            className="inline-flex shrink-0 items-center rounded-md font-medium text-[var(--pq-warning)] disabled:opacity-50"
          >
            <Wrench className="h-3 w-3" />
            <span>{l('仅修复损坏项', 'Repair Corrupted Only')}</span>
          </Button>
        </div>
      ) : null}

      {/* Step 1 Triggers (never auto-runs on document open) */}
      {!generating && !estimate ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="long-doc-overview-executive-btn"
            disabled={!aiConfigured || estimating || refreshingStructure || !documentKey}
            onClick={() =>
              void runGeneration({
                synthesisMode: 'executive_only',
                forceRegenerate: false,
              })
            }
            variant="primary"
            className="inline-flex items-center rounded-lg font-medium disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {l('快速生成全书导览 (1次调用)', 'Quick Executive Guide (1 Call)')}
            </span>
          </Button>

          <Button
            data-testid="long-doc-overview-start-btn"
            disabled={estimating || refreshingStructure || !documentKey}
            onClick={() => void handleRequestEstimate(granularity)}
            className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text)] disabled:opacity-50"
          >
            {estimating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : hasPersistedOverview ? (
              <RefreshCw className="h-3.5 w-3.5" />
            ) : (
              <BookOpenText className="h-3.5 w-3.5" />
            )}
            <span>
              {hasPersistedOverview
                ? l('重新估算 / 更新导览', 'Re-estimate / Update Guide')
                : l('估算并生成完整章节卡片', 'Estimate & Generate Full Cards')}
            </span>
          </Button>

          {!hasPersistedOverview ? (
            <Button
              data-testid="long-doc-overview-load-btn"
              disabled={loadingPersisted || refreshingStructure || !documentKey}
              onClick={() => void handleLoadPersistedOverview()}
              className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
            >
              {loadingPersisted ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>{l('读取已保存导览', 'Load Saved Guide')}</span>
            </Button>
          ) : null}

          {isPaused && !isExecutiveOnly ? (
            <Button
              data-testid="long-doc-overview-resume-btn"
              disabled={!aiConfigured || refreshingStructure}
              onClick={() =>
                void runGeneration({
                  forceRegenerate: false,
                  resumePaused: true,
                  synthesisMode: 'full',
                })
              }
              className="inline-flex items-center rounded-lg font-medium text-[var(--pq-accent)]"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{l('继续生成（跳过已完成）', 'Resume (Skip Completed)')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Step 1: Cost Estimate Confirmation Card (holds the SINGLE force-regenerate trigger) */}
      {estimate && !generating ? (
        <LongDocConfirmCard
          estimate={estimate}
          docType={docType}
          granularity={granularity}
          selectedConcurrency={selectedConcurrency}
          concurrencyOptions={concurrencyOptions}
          selectedLowReasoning={selectedLowReasoning}
          aiConfigured={aiConfigured}
          estimating={estimating}
          generating={generating}
          refreshingStructure={refreshingStructure}
          documentKey={documentKey}
          estimateUnavailable={estimateUnavailable}
          unavailableReason={unavailableReason}
          hasPersistedOverview={hasPersistedOverview}
          hasMainChapterTree={hasChapterSkeleton}
          plannedChapters={plannedChapters}
          plannedChaptersExpanded={plannedChaptersExpanded}
          onTogglePlannedChapters={() => setPlannedChaptersExpanded((open) => !open)}
          onGranularityChange={handleGranularityChange}
          onConcurrencyChange={(next) => {
            concurrencyTouchedRef.current = true;
            setSelectedConcurrency(next);
          }}
          onLowReasoningChange={(next) => {
            lowReasoningTouchedRef.current = true;
            setSelectedLowReasoning(next);
          }}
          onRefreshStructure={() => void handleRefreshStructure({ useAiArbitration: false })}
          onRequestAiCalibrate={() => setAiCalibrateConfirmOpen(true)}
          onConfirm={handleConfirmClick}
          onForceRegenerate={() =>
            void runGeneration({ forceRegenerate: true, synthesisMode: 'full' })
          }
          onReestimate={() => void handleRequestEstimate(granularity)}
          onCancel={handleCancelEstimate}
          formatTokenCount={formatTokenCount}
          l={l}
        />
      ) : null}

      {/* Step 2: Live Progress & Pause (store-lifted across tab & paper switches) */}
      {generating ? (
        <div
          data-testid="long-doc-overview-progress"
          role="status"
          aria-live="polite"
          className="space-y-2.5 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]" />
              <span className="truncate font-medium text-[var(--pq-text)]">{phaseLabel}</span>
            </div>
            <Button
              data-testid="long-doc-overview-pause-btn"
              disabled={pausing}
              onClick={() => void handlePause()}
              size="sm"
              className="inline-flex shrink-0 items-center rounded-lg font-medium text-[var(--pq-text)]"
            >
              <Pause className="h-3 w-3" />
              <span>{pausing ? l('正在暂停…', 'Pausing…') : l('暂停', 'Pause')}</span>
            </Button>
          </div>

          <div
            role="progressbar"
            aria-label={l('长文档导览生成进度', 'Long-document guide progress')}
            aria-valuemin={0}
            aria-valuemax={progress?.total ?? 100}
            aria-valuenow={progress?.completed ?? 0}
            className="h-2 w-full overflow-hidden rounded-full bg-[var(--pq-surface-3)]"
          >
            <div
              className="h-full rounded-full bg-[var(--pq-accent)] transition-all"
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--pq-text-muted)]">
            <span className="min-w-0 flex-1 truncate">
              {progress?.currentNodeTitle
                ? l(`当前章节：${progress.currentNodeTitle}`, `Current: ${progress.currentNodeTitle}`)
                : l('正在准备章节内容…', 'Preparing chapter content…')}
            </span>
            <span className="shrink-0 tabular-nums">
              {progress
                ? `${progress.completed}/${progress.total} · ${formatTokenCount(progress.tokensUsed?.totalTokens)} tok`
                : l('初始化中…', 'Initializing…')}
            </span>
          </div>

          {hasTelemetry ? (
            <div
              data-testid="long-doc-overview-telemetry"
              className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--pq-text-faint)]"
            >
              <span className="tabular-nums">
                {typeof progress?.inFlight === 'number' &&
                typeof progress?.effectiveConcurrency === 'number'
                  ? l(
                      `并发 ${progress.inFlight}/${progress.effectiveConcurrency}`,
                      `Concurrency ${progress.inFlight}/${progress.effectiveConcurrency}`,
                    )
                  : typeof progress?.effectiveConcurrency === 'number'
                    ? l(
                        `并发 ${progress.effectiveConcurrency}`,
                        `Concurrency ${progress.effectiveConcurrency}`,
                      )
                    : typeof progress?.inFlight === 'number'
                      ? l(`进行中 ${progress.inFlight}`, `In-flight ${progress.inFlight}`)
                      : null}
                {typeof progress?.effectiveConcurrency === 'number' &&
                typeof progress?.targetConcurrency === 'number' &&
                progress.targetConcurrency !== progress.effectiveConcurrency
                  ? l(
                      `（目标 ${progress.targetConcurrency}）`,
                      ` (target ${progress.targetConcurrency})`,
                    )
                  : null}
              </span>
              {progress?.rateLimited === true ? (
                <span
                  data-testid="long-doc-overview-rate-limit-badge"
                  className="rounded-full bg-[var(--pq-warning-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]"
                >
                  {l('触发限流，已自动降速退避', 'Rate-limited · backing off')}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Step 3: Persisted Overview + Stage 0/2/3 Chapter Tree + Smart Export */}
      {hasPersistedOverview || hasChapterSkeleton ? (
        <div data-testid="long-doc-overview-content" className="space-y-3">
          {overviewData?.overview?.executiveSummary ? (
            <div className="space-y-2 rounded-xl border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--pq-text)]">
                  {l('全文导览摘要', 'Executive Summary')}
                </span>
                <div className="flex items-center gap-1.5">
                  {sanitizedExecutive.corrupted ? (
                    <span
                      data-testid="long-doc-corrupted-badge"
                      className="inline-flex items-center gap-1 rounded-full bg-[var(--pq-warning-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]"
                    >
                      <AlertTriangle className="h-3 w-3" />
                      {l('摘要异常', 'Corrupted')}
                    </span>
                  ) : isExecutiveOnly ? (
                    <span className="rounded-full bg-[var(--pq-info-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-info)]">
                      {l('全书导览已就绪', 'Executive Ready')}
                    </span>
                  ) : isPaused ? (
                    <span className="rounded-full bg-[var(--pq-warning-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]">
                      {l('已暂停', 'Paused')}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--pq-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-success)]">
                      <CheckCircle2 className="h-3 w-3" />
                      {l('已就绪', 'Ready')}
                    </span>
                  )}
                </div>
              </div>

              {sanitizedExecutive.corrupted ? (
                <div
                  data-testid="long-doc-executive-corrupted-notice"
                  className="space-y-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-warning-bg)] px-2.5 py-2 text-[11px] leading-4 text-[var(--pq-warning)]"
                >
                  <div className="font-medium">
                    {sanitizedExecutive.extractedFromJson
                      ? l(
                          '全文导览摘要原始输出存在 JSON 截断，以下为安全提取内容，建议点击「仅修复损坏项」修复：',
                          'Executive summary output contained truncated/malformed JSON; showing safely extracted fallback below. Use "Repair Corrupted Only" to fix:',
                        )
                      : l(
                          '全文导览摘要已损坏，已隐藏原始异常内容。请点击上方「仅修复损坏项」重新生成。',
                          'Executive summary is corrupted; raw broken output is hidden. Click "Repair Corrupted Only" above to regenerate.',
                        )}
                  </div>
                  {sanitizedExecutive.text ? (
                    <p className="whitespace-pre-wrap text-[var(--pq-text-muted)]">
                      {sanitizedExecutive.text}
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="whitespace-pre-wrap leading-5 text-[var(--pq-text-muted)]">
                  {sanitizedExecutive.text}
                </p>
              )}

              {Array.isArray(overviewData.overview.coreThemes) &&
              overviewData.overview.coreThemes.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {overviewData.overview.coreThemes.map((theme, index) => (
                    <span
                      key={`${index}-${theme}`}
                      className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)]"
                    >
                      {theme}
                    </span>
                  ))}
                </div>
              ) : null}

              {overviewData.overview.readingGuide ? (
                <div className="border-t border-[var(--pq-border-soft)] pt-2 text-[11px] leading-5 text-[var(--pq-text-muted)]">
                  <span className="font-semibold text-[var(--pq-text)]">
                    {l('阅读路线：', 'Reading guide: ')}
                  </span>
                  {overviewData.overview.readingGuide}
                </div>
              ) : null}
            </div>
          ) : null}

          {hasChapterSkeleton ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] font-medium text-[var(--pq-text-muted)]">
                <span data-testid="long-doc-saved-guide-header">
                  {l(
                    `已保存导览（${persistedGranularityLabel} · ${completedCount}/${totalCount}）`,
                    `Saved Guide (${persistedGranularityLabel} · ${completedCount}/${totalCount})`,
                  )}
                </span>
                <span className="tabular-nums text-[var(--pq-text-faint)]">
                  {l(`共 ${chapters.length} 章`, `${chapters.length} chapters`)}
                </span>
              </div>

              {/* Stage 3: Search / Status Filter / Hide Auxiliary Toolbar */}
              <div className="space-y-1.5 rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] p-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--pq-text-faint)]" />
                  <input
                    type="text"
                    data-testid="long-doc-chapter-search-input"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder={l('搜索章节标题或摘要关键词…', 'Search chapters or summaries…')}
                    className="pq-input h-7 w-full rounded-md pl-7 pr-2 text-[11px] text-[var(--pq-text)] placeholder:text-[var(--pq-text-faint)]"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="inline-flex flex-wrap items-center gap-1">
                    {(
                      [
                        ['all', l('全部', 'All')],
                        ['done', l('已生成', 'Done')],
                        ['pending', l('未生成', 'Pending')],
                        ['corrupted', l('异常', 'Corrupted')],
                      ] as const
                    ).map(([filterKey, label]) => {
                      const active = statusFilter === filterKey;
                      return (
                        <button
                          key={filterKey}
                          type="button"
                          data-testid={`long-doc-chapter-filter-${filterKey}`}
                          aria-pressed={active}
                          onClick={() => setStatusFilter(filterKey)}
                          className={cn(
                            'rounded-md px-2 py-0.5 text-[11px] font-medium transition',
                            active
                              ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                              : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                          )}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>

                  {auxiliaryChapters.length > 0 ? (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--pq-text-muted)]">
                      <input
                        type="checkbox"
                        data-testid="long-doc-hide-auxiliary-toggle"
                        checked={hideAuxiliary}
                        onChange={(event) => setHideAuxiliary(event.target.checked)}
                        className="h-3.5 w-3.5 rounded border-[var(--pq-border-strong)] accent-[var(--pq-accent)]"
                      />
                      <span>{l('隐藏前置与习题', 'Hide front/back & exercises')}</span>
                    </label>
                  ) : null}
                </div>
              </div>

              {/* Stage 2: Batch Multi-Chapter Selection Action Bar */}
              {selectedChapterIds.size > 0 ? (
                <div
                  data-testid="long-doc-batch-generate-bar"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2.5 py-1.5 text-[11px]"
                >
                  <span className="font-medium text-[var(--pq-accent)]">
                    {l(
                      `已选择 ${selectedChapterIds.size} 个章节`,
                      `${selectedChapterIds.size} chapters selected`,
                    )}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="primary"
                      data-testid="long-doc-batch-generate-btn"
                      disabled={!aiConfigured || generating || refreshingStructure}
                      onClick={() =>
                        void runGeneration({
                          synthesisMode: 'selected_chapters',
                          targetChapterIds: Array.from(selectedChapterIds),
                          forceRegenerate: false,
                        })
                      }
                      className="inline-flex items-center rounded-md font-medium"
                    >
                      <Sparkles className="h-3 w-3" />
                      <span>
                        {l(
                          `生成已选 ${selectedChapterIds.size} 章`,
                          `Generate ${selectedChapterIds.size} Selected`,
                        )}
                      </span>
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => setSelectedChapterIds(new Set())}
                      className="rounded-md font-medium text-[var(--pq-text-muted)]"
                    >
                      {l('清空', 'Clear')}
                    </Button>
                  </div>
                </div>
              ) : null}

              {/* Main Chapters */}
              <div className="space-y-1.5">
                {visibleMainChapters.map((chapter, index) => (
                  <LongDocChapterCard
                    key={`${index}-${chapter.nodeId}`}
                    chapter={chapter}
                    expanded={expandedChapterIds.has(chapter.nodeId)}
                    selected={selectedChapterIds.has(chapter.nodeId)}
                    corruptedNodeIds={corruptedNodeIdSet}
                    plannedChapter={plannedByNodeId.get(chapter.nodeId) ?? null}
                    disabled={generating || refreshingStructure}
                    aiConfigured={aiConfigured}
                    onToggleExpand={toggleChapterExpanded}
                    onToggleSelect={toggleChapterSelected}
                    onGenerateChapter={(nodeId) =>
                      void runGeneration({
                        synthesisMode: 'selected_chapters',
                        targetChapterIds: [nodeId],
                        forceRegenerate: false,
                      })
                    }
                    onJumpToPage={onJumpToPage}
                    onAskAboutChapter={onAskAboutChapter}
                    formatTokenCount={formatTokenCount}
                    l={l}
                  />
                ))}
                {visibleMainChapters.length === 0 && visibleAuxiliaryChapters.length === 0 ? (
                  <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-3 py-2 text-center text-[11px] text-[var(--pq-text-faint)]">
                    {l('当前筛选条件下暂无匹配章节。', 'No chapters match the current filter.')}
                  </div>
                ) : null}
              </div>

              {/* Stage 0: Low-Emphasis Collapsible Front/Back Matter & Exercises Drawer */}
              {hideAuxiliary && visibleAuxiliaryChapters.length > 0 ? (
                <div className="overflow-hidden rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)]">
                  <button
                    type="button"
                    data-testid="long-doc-auxiliary-drawer-toggle"
                    aria-expanded={auxiliaryExpanded}
                    onClick={() => setAuxiliaryExpanded((open) => !open)}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
                  >
                    {auxiliaryExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
                    )}
                    <span>
                      {l(
                        `前置 / 参考与习题节点（${visibleAuxiliaryChapters.length}）`,
                        `Front / Back Matter & Exercises (${visibleAuxiliaryChapters.length})`,
                      )}
                    </span>
                  </button>
                  {auxiliaryExpanded ? (
                    <div
                      data-testid="long-doc-auxiliary-drawer-list"
                      className="space-y-1.5 border-t border-[var(--pq-border-soft)] p-2"
                    >
                      {visibleAuxiliaryChapters.map((chapter, index) => (
                        <LongDocChapterCard
                          key={`aux-${index}-${chapter.nodeId}`}
                          chapter={chapter}
                          expanded={expandedChapterIds.has(chapter.nodeId)}
                          selected={selectedChapterIds.has(chapter.nodeId)}
                          corruptedNodeIds={corruptedNodeIdSet}
                          plannedChapter={plannedByNodeId.get(chapter.nodeId) ?? null}
                          disabled={generating || refreshingStructure}
                          aiConfigured={aiConfigured}
                          onToggleExpand={toggleChapterExpanded}
                          onToggleSelect={toggleChapterSelected}
                          onGenerateChapter={(nodeId) =>
                            void runGeneration({
                              synthesisMode: 'selected_chapters',
                              targetChapterIds: [nodeId],
                              forceRegenerate: false,
                            })
                          }
                          onJumpToPage={onJumpToPage}
                          onAskAboutChapter={onAskAboutChapter}
                          formatTokenCount={formatTokenCount}
                          l={l}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Smart Export to Anchored Note (P1-4) */}
          {hasPersistedOverview ? (
            <div className="space-y-2 border-t border-[var(--pq-border-soft)] pt-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  data-testid="long-doc-export-scope-select"
                  aria-label={l('导出范围', 'Export scope')}
                  value={effectiveExportScope}
                  disabled={exportingNote}
                  onChange={(event) => {
                    setExportScopeTouched(true);
                    setExportScope(event.target.value as ExportScopeOption);
                  }}
                  className="pq-input h-7 rounded-lg px-2 text-[11px] text-[var(--pq-text)]"
                >
                  <option value="executive_and_body">
                    {l('全文总览 + 正文顶层章', 'Executive + Body Chapters')}
                  </option>
                  <option value="all">
                    {l('全部章节（含前置/附表）', 'All Chapters')}
                  </option>
                </select>

                <Button
                  data-testid="long-doc-overview-export-btn"
                  disabled={exportingNote}
                  onClick={() => void handleExportToNote()}
                  className="inline-flex items-center rounded-lg font-medium text-[var(--pq-accent)]"
                >
                  {exportingNote ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FilePlus2 className="h-3.5 w-3.5" />
                  )}
                  <span>{l('导出为带锚点笔记', 'Export as Anchored Note')}</span>
                </Button>
              </div>

              {corruptionReport.corruptedCount > 0 ? (
                <div
                  data-testid="long-doc-export-corrupted-warning"
                  className="text-[11px] text-[var(--pq-warning)]"
                >
                  {l(
                    `提示：导出将自动跳过 ${corruptionReport.corruptedCount} 条损坏摘要；建议先点击「仅修复损坏项」。`,
                    `Note: export will skip ${corruptionReport.corruptedCount} corrupted summaries; consider repairing them first.`,
                  )}
                </div>
              ) : null}

              {existingOverviewNoteIds.length > 0 ? (
                <div
                  data-testid="long-doc-export-existing-actions"
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-2.5 py-1.5 text-[11px]"
                >
                  <span className="text-[var(--pq-text-muted)]">
                    {l(
                      `检测到已有导览笔记（${existingOverviewNoteIds.length} 份）：`,
                      `Existing overview note(s) found (${existingOverviewNoteIds.length}):`,
                    )}
                  </span>
                  <Button
                    size="sm"
                    data-testid="long-doc-export-update-existing-btn"
                    disabled={exportingNote}
                    onClick={() =>
                      void handleExportToNote({
                        mode: 'update',
                        existingNoteId: existingOverviewNoteIds[0],
                      })
                    }
                    className="rounded-md font-medium text-[var(--pq-accent)]"
                  >
                    {l('更新已有笔记', 'Update Existing')}
                  </Button>
                  <Button
                    size="sm"
                    data-testid="long-doc-export-create-new-btn"
                    disabled={exportingNote}
                    onClick={() => void handleExportToNote({ mode: 'create' })}
                    className="rounded-md font-medium text-[var(--pq-text-muted)]"
                  >
                    {l('另存为新笔记', 'Create New')}
                  </Button>
                </div>
              ) : null}

              {exportedNoteResult ? (
                <span
                  data-testid="long-doc-overview-export-status"
                  className="block text-[11px] text-[var(--pq-success)]"
                >
                  {l(
                    `已保存「${exportedNoteResult.title}」（${exportedNoteResult.anchorCount} 个锚点${(exportedNoteResult.corruptedSkippedCount ?? 0) > 0 ? `，已跳过 ${exportedNoteResult.corruptedSkippedCount} 条异常摘要` : ''}）`,
                    `Saved "${exportedNoteResult.title}" (${exportedNoteResult.anchorCount} anchors${(exportedNoteResult.corruptedSkippedCount ?? 0) > 0 ? `, skipped ${exportedNoteResult.corruptedSkippedCount} corrupted` : ''})`,
                  )}
                </span>
              ) : null}

              <p className="text-[11px] text-[var(--pq-text-faint)]">
                {l(
                  '仅保存至 PaperQuay 本地笔记库，绝不自动修改或同步 Obsidian Vault。',
                  'Saves strictly to PaperQuay local notes; never auto-modifies or syncs your Obsidian Vault.',
                )}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
