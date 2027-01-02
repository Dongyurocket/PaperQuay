import { Button } from '../../ui/button';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpenText,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  Loader2,
  MessageSquarePlus,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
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
} from '../../services/desktop';
import {
  getOverviewConcurrencyPreference,
  getOverviewLowReasoningPreference,
  subscribeAppSettings,
} from '../../app/settings/appSettingsCache';
import {
  OVERVIEW_CONCURRENCY_DEFAULT,
  OVERVIEW_CONCURRENCY_MAX,
  OVERVIEW_CONCURRENCY_MIN,
  normalizeOverviewConcurrency,
} from '../../shared/appSettingsContract.cjs';
import type {
  RagDocumentOverviewPayload,
  RagLongDocType,
  RagOverviewChapterCard,
  RagOverviewEstimate,
  RagOverviewExportNoteResult,
  RagOverviewGranularity,
  RagOverviewProgressEvent,
  RagRefreshDocumentStructureResult,
  RagSetLongDocOverrideResult,
} from '../../types/reader';
import { cn } from '../../utils/cn';
import { formatOutlineNodePageRange, resolveOutlineNodeDisplayPageRange } from './longDocQaHelpers';
import {
  formatOverviewErrorMessage,
  getOverviewUnavailableMessage,
  getOverviewUnavailableReason,
  isOverviewEstimateUnavailable,
} from './overviewErrorHelpers';

export interface LongDocOverviewPanelApi {
  estimateOverview?: typeof estimateRagDocumentOverview;
  generateOverview?: typeof generateRagDocumentOverview;
  pauseOverview?: typeof pauseRagDocumentOverview;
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
  initialOverview?: RagDocumentOverviewPayload | null;
  /** Zero-LLM persisted state lookup on mount; defaults to false (zero automatic IPC fetches until user interacts). */
  loadPersistedOnMount?: boolean;
  llmConfig?: Record<string, unknown> | null;
  modelKey?: string;
  aiConfigured?: boolean;
  onJumpToPage?: (pageNumber: number, nodeId?: string) => void;
  onAskAboutChapter?: (chapter: RagOverviewChapterCard) => void;
  onNoteExported?: (result: RagOverviewExportNoteResult) => void;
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

const GRANULARITY_OPTIONS: ReadonlyArray<{
  value: RagOverviewGranularity;
  zh: string;
  en: string;
}> = [
  { value: 'compact', zh: '精简', en: 'Compact' },
  { value: 'standard', zh: '标准', en: 'Standard' },
  { value: 'detailed', zh: '详尽', en: 'Detailed' },
];

const OVERVIEW_CONCURRENCY_TIER_OPTIONS = [
  1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32,
] as const;

type LongDocModeOption = 'auto' | 'on' | 'off';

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
  result: RagRefreshDocumentStructureResult | null | undefined,
  l: (zh: string, en: string) => string,
): string {
  const status = typeof result?.status === 'string' ? result.status.trim() : '';
  const nodeCount = Math.max(0, Math.round(Number(result?.nodeCount) || 0));
  const preservedCount = Math.max(0, Math.round(Number(result?.preservedSummaryCount) || 0));

  if (status === 'refreshed' || status === 'written') {
    const preservedZh = preservedCount > 0 ? `，保留 ${preservedCount} 条未变摘要` : '';
    const preservedEn = preservedCount > 0 ? `, preserved ${preservedCount} unchanged summaries` : '';
    return l(
      `已刷新章节划分：共 ${nodeCount} 个节点${preservedZh}（零 Embedding）。`,
      `Chapter structure refreshed: ${nodeCount} nodes${preservedEn} (zero embedding).`,
    );
  }
  if (status === 'preserved_native_outline' || result?.reason === 'pdf_outline_protected') {
    return l(
      `已保留原生 PDF 目录（${nodeCount} 个节点），未用分块降级；可通过粒度切换调整章节卡片划分。`,
      `Preserved native PDF outline (${nodeCount} nodes) without downgrading; adjust granularity to tune card grouping.`,
    );
  }
  if (status === 'unchanged') {
    return l(
      `章节结构已为最新（${nodeCount} 个节点），已有摘要已完整保留。`,
      `Chapter structure is already up to date (${nodeCount} nodes); existing summaries preserved.`,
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
  return l('章节结构检查已完成，正在重新估算。', 'Chapter structure check completed; re-estimating.');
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

  const [docType, setDocType] = useState<RagLongDocType>(
    initialOverview?.docType ?? defaultDocType,
  );
  const [granularity, setGranularity] = useState<RagOverviewGranularity>(
    initialOverview?.granularity ?? 'standard',
  );
  const [selectedConcurrency, setSelectedConcurrency] = useState<number>(() =>
    getOverviewConcurrencyPreference(),
  );
  const [selectedLowReasoning, setSelectedLowReasoning] = useState<boolean>(() =>
    getOverviewLowReasoningPreference(),
  );
  const [longDocMode, setLongDocMode] = useState<LongDocModeOption>(
    overrideToModeOption(initialLongDocOverride),
  );
  const [overrideSaving, setOverrideSaving] = useState(false);

  const [overviewData, setOverviewData] = useState<RagDocumentOverviewPayload | null>(
    initialOverview ?? null,
  );
  const [loadingPersisted, setLoadingPersisted] = useState(false);
  const [estimate, setEstimate] = useState<RagOverviewEstimate | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [refreshingStructure, setRefreshingStructure] = useState(false);
  const [structureRefreshNotice, setStructureRefreshNotice] = useState('');
  const [plannedChaptersExpanded, setPlannedChaptersExpanded] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [progress, setProgress] = useState<RagOverviewProgressEvent | null>(null);
  const [exportingNote, setExportingNote] = useState(false);
  const [exportedNoteResult, setExportedNoteResult] = useState<RagOverviewExportNoteResult | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState('');
  const [expandedChapterIds, setExpandedChapterIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const activeRequestIdRef = useRef<string | null>(null);
  const estimateRequestSeqRef = useRef(0);
  const concurrencyTouchedRef = useRef(false);
  const lowReasoningTouchedRef = useRef(false);
  const mountedRef = useRef(true);
  const getOverviewFnRef = useRef(getOverviewFn);
  getOverviewFnRef.current = getOverviewFn;
  const loadedPersistedKeyRef = useRef<string | null>(null);
  const docIdentity = `${documentKey}::${sourceRevision === undefined ? 'none' : String(sourceRevision)}`;
  const docIdentityRef = useRef(docIdentity);
  const estimateScopeKey = `${docIdentity}::${sourceType ?? ''}::${modelKey ?? ''}`;
  const estimateScopeKeyRef = useRef(estimateScopeKey);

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

  // Defense-in-depth reset when documentKey or sourceRevision changes without unmounting.
  useEffect(() => {
    if (docIdentityRef.current === docIdentity) {
      return;
    }
    docIdentityRef.current = docIdentity;
    estimateScopeKeyRef.current = estimateScopeKey;
    activeRequestIdRef.current = null;
    loadedPersistedKeyRef.current = null;
    estimateRequestSeqRef.current += 1;
    concurrencyTouchedRef.current = false;
    lowReasoningTouchedRef.current = false;
    setDocType(initialOverview?.docType ?? defaultDocType);
    setGranularity(initialOverview?.granularity ?? 'standard');
    setSelectedConcurrency(getOverviewConcurrencyPreference());
    setSelectedLowReasoning(getOverviewLowReasoningPreference());
    setLongDocMode(overrideToModeOption(initialLongDocOverride));
    setOverrideSaving(false);
    setOverviewData(initialOverview ?? null);
    setLoadingPersisted(false);
    setEstimate(null);
    setEstimating(false);
    setRefreshingStructure(false);
    setStructureRefreshNotice('');
    setPlannedChaptersExpanded(false);
    setGenerating(false);
    setPausing(false);
    setProgress(null);
    setExportingNote(false);
    setExportedNoteResult(null);
    setErrorMessage('');
    setExpandedChapterIds(new Set());
  }, [defaultDocType, docIdentity, estimateScopeKey, initialLongDocOverride, initialOverview]);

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

  // Optional one-shot zero-LLM read of persisted overview (disabled by default; NEVER triggers estimate or LLM generation,
  // and guarded by loadedPersistedKeyRef + stable ref so inline api objects never cause re-render loops).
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
        if (cancelled || !mountedRef.current || docIdentityRef.current !== expectedIdentity || !persisted) return;
        setOverviewData(persisted);
        if (persisted.docType) {
          setDocType(persisted.docType);
        }
        if (persisted.granularity) {
          setGranularity(persisted.granularity);
        }
      })
      .catch(() => {
        // Silent fallback when document has not been indexed yet.
      });
    return () => {
      cancelled = true;
    };
  }, [docIdentity, documentKey, hasCustomGetOverview, initialOverview, loadPersistedOnMount, sourceType]);

  const handleLoadPersistedOverview = useCallback(async () => {
    if (!documentKey || loadingPersisted || refreshingStructure) return;
    const expectedIdentity = docIdentity;
    setLoadingPersisted(true);
    setErrorMessage('');
    try {
      const persisted = await getOverviewFnRef.current({ documentKey, sourceType });
      if (!mountedRef.current || docIdentityRef.current !== expectedIdentity || !persisted) return;
      setOverviewData(persisted);
      if (persisted.docType) {
        setDocType(persisted.docType);
      }
      if (persisted.granularity) {
        setGranularity(persisted.granularity);
      }
    } catch (err) {
      if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
      setErrorMessage(
        formatOverviewErrorMessage(
          err,
          l,
          l('读取已保存导览失败', 'Failed to load saved guide'),
        ),
      );
    } finally {
      if (mountedRef.current && docIdentityRef.current === expectedIdentity) setLoadingPersisted(false);
    }
  }, [docIdentity, documentKey, l, loadingPersisted, refreshingStructure, sourceType]);

  const handleRequestEstimate = useCallback(
    async (
      nextDocType: RagLongDocType = docType,
      nextGranularity: RagOverviewGranularity = granularity,
      options: { preserveRefreshNotice?: boolean } = {},
    ) => {
      if (!documentKey) return;
      const expectedIdentity = docIdentity;
      const expectedScopeKey = estimateScopeKey;
      const seq = ++estimateRequestSeqRef.current;
      setEstimating(true);
      setErrorMessage('');
      if (!options.preserveRefreshNotice) {
        setStructureRefreshNotice('');
      }
      try {
        const result = await estimateFn({
          documentKey,
          sourceType,
          docType: nextDocType,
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
        if (result.docType) {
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
        setErrorMessage(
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
      sourceRevision,
      sourceType,
    ],
  );

  const handleDocTypeChange = useCallback(
    (nextDocType: RagLongDocType) => {
      setDocType(nextDocType);
      if (estimate) {
        void handleRequestEstimate(nextDocType, granularity);
      }
    },
    [estimate, granularity, handleRequestEstimate],
  );

  const handleGranularityChange = useCallback(
    (nextGranularity: RagOverviewGranularity) => {
      if (nextGranularity === granularity) return;
      setGranularity(nextGranularity);
      setPlannedChaptersExpanded(false);
      void handleRequestEstimate(docType, nextGranularity);
    },
    [docType, granularity, handleRequestEstimate],
  );

  const handleCancelEstimate = useCallback(() => {
    estimateRequestSeqRef.current += 1;
    setEstimate(null);
    setEstimating(false);
    setPlannedChaptersExpanded(false);
    setStructureRefreshNotice('');
  }, []);

  const handleRefreshStructure = useCallback(async () => {
    if (!documentKey || generating || estimating || refreshingStructure) return;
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

    setRefreshingStructure(true);
    setErrorMessage('');
    setStructureRefreshNotice('');
    let shouldReestimate = false;
    try {
      const result = await refreshStructureFn({
        documentKey,
        sourceType,
        docType,
        ...(resolvedSourceRevision !== undefined ? { sourceRevision: resolvedSourceRevision } : {}),
        ...(resolvedSourceSignature ? { expectedSourceSignature: resolvedSourceSignature } : {}),
        ...(resolvedStructureFingerprint
          ? { expectedStructureFingerprint: resolvedStructureFingerprint }
          : {}),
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
      setStructureRefreshNotice(formatStructureRefreshNotice(result, l));
      shouldReestimate = estimateRequestSeqRef.current === refreshSeq;
    } catch (err) {
      if (
        !mountedRef.current ||
        docIdentityRef.current !== expectedIdentity ||
        estimateScopeKeyRef.current !== expectedScopeKey
      ) {
        return;
      }
      setErrorMessage(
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
      await handleRequestEstimate(docType, granularity, { preserveRefreshNotice: true });
    }
  }, [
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
    refreshStructureFn,
    refreshingStructure,
    sourceRevision,
    sourceType,
  ]);

  const runGeneration = useCallback(
    async (options: { forceRegenerate?: boolean; resumePaused?: boolean } = {}) => {
      if (!documentKey || generating || refreshingStructure) return;
      if (!options.resumePaused && (estimating || (estimate && isOverviewEstimateUnavailable(estimate)))) {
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
        typeof estimate?.structureFingerprint === 'string' && estimate.structureFingerprint.trim()
          ? estimate.structureFingerprint.trim()
          : undefined;

      activeRequestIdRef.current = requestId;
      setGenerating(true);
      setPausing(false);
      setErrorMessage('');
      setStructureRefreshNotice('');
      setProgress(null);

      let unlisten: (() => void) | null = null;
      try {
        unlisten = await listenProgressFn((evt) => {
          if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
          if (evt.requestId && evt.requestId !== requestId) return;
          if (evt.documentKey && evt.documentKey !== documentKey) return;
          setProgress(evt);
        });

        const result = await generateFn({
          requestId,
          documentKey,
          sourceType,
          docType,
          paperTitle,
          llmConfig,
          modelKey,
          responseLanguage: resolvedLocale === 'en-US' ? 'English' : 'Simplified Chinese',
          forceRegenerate: options.forceRegenerate === true,
          granularity,
          concurrency: selectedConcurrency,
          overviewLowReasoning: selectedLowReasoning,
          ...(resolvedSourceRevision !== undefined ? { sourceRevision: resolvedSourceRevision } : {}),
          ...(resolvedExpectedSourceSignature
            ? { expectedSourceSignature: resolvedExpectedSourceSignature }
            : {}),
          ...(resolvedExpectedStructureFingerprint
            ? { expectedStructureFingerprint: resolvedExpectedStructureFingerprint }
            : {}),
        });
        if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
        setOverviewData(result);
        if (result.docType) {
          setDocType(result.docType);
        }
        if (result.granularity) {
          setGranularity(result.granularity);
        }
        setEstimate(null);
        setPlannedChaptersExpanded(false);
      } catch (err) {
        if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
        setErrorMessage(
          formatOverviewErrorMessage(
            err,
            l,
            l('生成长文档导览失败', 'Failed to generate long-document guide'),
          ),
        );
      } finally {
        unlisten?.();
        if (activeRequestIdRef.current === requestId) {
          activeRequestIdRef.current = null;
        }
        if (mountedRef.current && docIdentityRef.current === expectedIdentity) {
          setGenerating(false);
          setPausing(false);
        }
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
    ],
  );

  const handlePause = useCallback(async () => {
    const requestId = activeRequestIdRef.current;
    if (!requestId || pausing) return;
    setPausing(true);
    try {
      await pauseFn(requestId);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(
          formatOverviewErrorMessage(err, l, l('暂停生成失败', 'Failed to pause generation')),
        );
      }
    } finally {
      if (mountedRef.current) setPausing(false);
    }
  }, [l, pauseFn, pausing]);

  const handleExportToNote = useCallback(async () => {
    if (!documentKey || exportingNote) return;
    setExportingNote(true);
    setErrorMessage('');
    try {
      const result = await exportNoteFn({
        paperId: paperId ?? documentKey,
        paperTitle,
        documentKey,
        sourceType,
        locale: resolvedLocale,
      });
      if (!mountedRef.current) return;
      setExportedNoteResult(result);
      onNoteExported?.(result);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(
        formatOverviewErrorMessage(
          err,
          l,
          l('导出带锚点笔记失败', 'Failed to export anchored note'),
        ),
      );
    } finally {
      if (mountedRef.current) setExportingNote(false);
    }
  }, [
    documentKey,
    exportNoteFn,
    exportingNote,
    l,
    onNoteExported,
    paperId,
    paperTitle,
    resolvedLocale,
    sourceType,
  ]);

  const handleLongDocModeChange = useCallback(
    async (nextMode: LongDocModeOption) => {
      if (!documentKey || overrideSaving) return;
      const previousMode = longDocMode;
      const override = modeOptionToOverride(nextMode);
      setLongDocMode(nextMode);
      setOverrideSaving(true);
      setErrorMessage('');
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
        setErrorMessage(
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

  const chapters = useMemo<RagOverviewChapterCard[]>(() => {
    if (Array.isArray(overviewData?.chapters) && overviewData.chapters.length > 0) {
      return overviewData.chapters;
    }
    if (Array.isArray(overviewData?.overview?.chapters)) {
      return overviewData.overview.chapters;
    }
    return [];
  }, [overviewData]);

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
  const filteredContentCount = Math.max(0, Number(estimate?.filteredContentCount) || 0);
  const excludedNoiseNodeCount = Math.max(0, Number(estimate?.excludedNoiseNodeCount) || 0);
  const showFilteredBadge =
    Boolean(estimate) &&
    estimate?.excluded !== true &&
    (filteredContentCount > 0 || excludedNoiseNodeCount > 0);
  const hasTelemetry =
    typeof progress?.effectiveConcurrency === 'number' ||
    typeof progress?.inFlight === 'number' ||
    progress?.rateLimited === true;

  const isPaused =
    !generating &&
    (overviewData?.paused === true ||
      overviewData?.overviewStatus === 'paused' ||
      overviewData?.status === 'paused');
  const hasPersistedOverview = Boolean(
    overviewData?.overview || chapters.some((chapter) => Boolean(chapter.summary?.trim())),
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

  return (
    <section
      data-testid="long-doc-overview-panel"
      aria-label={l('长文档导览与章节卡片', 'Long-Document Guide & Chapter Cards')}
      className="space-y-3 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-3.5 text-xs text-[var(--pq-text)]"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--pq-text)]">
            <BookOpenText className="h-4 w-4 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
            <span>{l('长文档导览 / 章节卡片', 'Long-Document Guide / Chapter Cards')}</span>
          </div>
          <p className="mt-1 text-[11px] leading-5 text-[var(--pq-text-muted)]">
            {l(
              '按需手动触发，先估算开销并确认，支持随时暂停与断点续跑。',
              'Explicitly triggered on demand with pre-flight cost confirmation, pause, and resumable progress.',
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

      {/* Step 1 Trigger (never auto-runs on document open) */}
      {!generating && !estimate ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="long-doc-overview-start-btn"
            disabled={estimating || refreshingStructure || !documentKey}
            onClick={() => void handleRequestEstimate(docType, granularity)}
            variant="primary" className="inline-flex items-center rounded-lg font-medium disabled:opacity-50"
          >
            {estimating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : hasPersistedOverview ? (
              <RefreshCw className="h-3.5 w-3.5" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            <span>
              {hasPersistedOverview
                ? l('重新估算 / 更新导览', 'Re-estimate / Update Guide')
                : l('生成长文档导览 / 章节卡片', 'Generate Long-Document Guide / Chapter Cards')}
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

          {hasPersistedOverview ? (
            <Button
              data-testid="long-doc-overview-force-regenerate-btn"
              disabled={!aiConfigured || estimating || refreshingStructure || !documentKey || estimateUnavailable}
              onClick={() => void runGeneration({ forceRegenerate: true })}
              className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{l('强制重新生成', 'Force regenerate')}</span>
            </Button>
          ) : null}

          {isPaused ? (
            <Button
              data-testid="long-doc-overview-resume-btn"
              disabled={!aiConfigured || refreshingStructure}
              onClick={() => void runGeneration({ forceRegenerate: false, resumePaused: true })}
              className="inline-flex items-center rounded-lg font-medium text-[var(--pq-accent)]"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{l('继续生成（跳过已完成）', 'Resume (Skip Completed)')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Step 1: Cost Estimate Confirmation Card */}
      {estimate && !generating ? (
        <div
          data-testid="long-doc-overview-confirm-card"
          role="region"
          aria-label={l('生成开销确认', 'Overview cost confirmation')}
          className="space-y-3 rounded-xl border border-[var(--pq-accent-border)] bg-[var(--pq-surface-2)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--pq-text)]">
              {l('生成前费用与规模确认', 'Confirm Scope & Estimated Cost')}
            </span>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--pq-text-muted)]">
              <span>{l('文档类型', 'Doc type')}</span>
              <select
                data-testid="long-doc-type-select"
                aria-label={l('文档类型', 'Document type')}
                value={docType}
                disabled={refreshingStructure}
                onChange={(event) => handleDocTypeChange(event.target.value as RagLongDocType)}
                className="pq-input h-7 rounded-lg px-2 text-xs text-[var(--pq-text)]"
              >
                {DOC_TYPE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {l(option.zh, option.en)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[var(--pq-text-muted)]">
                {l('章节粒度', 'Granularity')}
              </span>
              <div
                data-testid="long-doc-granularity-select"
                role="radiogroup"
                aria-label={l('章节划分粒度', 'Chapter granularity')}
                className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-0.5"
              >
                {GRANULARITY_OPTIONS.map((option) => {
                  const checked = granularity === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      data-testid={`long-doc-granularity-${option.value}`}
                      disabled={generating || refreshingStructure}
                      onClick={() => handleGranularityChange(option.value)}
                      className={cn(
                        'rounded-md px-2 py-0.5 text-[11px] font-medium transition disabled:opacity-50',
                        checked
                          ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                          : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                      )}
                    >
                      {l(option.zh, option.en)}
                    </button>
                  );
                })}
              </div>
            </div>

            <Button
              data-testid="long-doc-refresh-structure-btn"
              size="sm"
              disabled={generating || estimating || refreshingStructure || !documentKey}
              onClick={() => void handleRefreshStructure()}
              className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
            >
              {refreshingStructure ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>
                {l('刷新章节划分（零 Embedding）', 'Refresh Chapter Structure (Zero Embedding)')}
              </span>
            </Button>
          </div>

          {estimateUnavailable ? (
            <div
              role="status"
              data-testid="long-doc-overview-unavailable-notice"
              className="rounded-lg bg-[var(--pq-warning-bg)] px-2.5 py-2 text-xs leading-5 text-[var(--pq-warning)]"
            >
              {getOverviewUnavailableMessage(
                unavailableReason,
                estimate.excludedNoiseNodeCount ?? 0,
                l,
              )}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
              <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
                <div className="text-[var(--pq-text-faint)]">{l('章节 / 小节', 'Chapters / Sections')}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-text)]">
                  {estimate.chapterCount} / {estimate.leafCount}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
                <div className="text-[var(--pq-text-faint)]">{l('待生成 / 已完成', 'Pending / Done')}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-text)]">
                  {estimate.pendingNodeCount} / {estimate.completedNodeCount}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
                <div className="text-[var(--pq-text-faint)]">{l('预估总 Token', 'Est. Tokens')}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-accent)]">
                  ~{formatTokenCount(estimate.estimatedTotalTokens)}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
                <div className="text-[var(--pq-text-faint)]">{l('预估调用次数', 'Est. Calls')}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-text)]">
                  {estimate.estimatedCalls}
                </div>
              </div>
            </div>
          )}

          {estimate.truncated === true ? (
            <div
              data-testid="long-doc-overview-truncated-notice"
              className="rounded-lg bg-[var(--pq-info-bg)] px-2.5 py-1.5 text-[11px] leading-4 text-[var(--pq-info)]"
            >
              {l(
                '目录大纲节点已达 5,000 上限，当前费用与章节预估仅覆盖已纳入节点。',
                'Outline nodes reached the 5,000 cap; cost and chapter estimates cover only included nodes.',
              )}
            </div>
          ) : null}

          {showFilteredBadge ? (
            <div
              data-testid="long-doc-overview-filtered-badge"
              className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2.5 py-1.5 text-[11px] leading-4 text-[var(--pq-text-muted)]"
            >
              {filteredContentCount > 0 && excludedNoiseNodeCount > 0
                ? l(
                    `已自动跳过 ${filteredContentCount} 个致谢/声明等非核心节与 ${excludedNoiseNodeCount} 个参考文献/索引噪声节点；切换至「详尽」可保留非核心节。`,
                    `Skipped ${filteredContentCount} boilerplate and ${excludedNoiseNodeCount} reference/noise sections; switch to "Detailed" to keep boilerplate sections.`,
                  )
                : filteredContentCount > 0
                  ? l(
                      `已自动跳过 ${filteredContentCount} 个致谢/基金/声明等非核心节；切换至「详尽」可保留。`,
                      `Skipped ${filteredContentCount} boilerplate sections; switch to "Detailed" to keep boilerplate sections.`,
                    )
                  : l(
                      `已自动过滤 ${excludedNoiseNodeCount} 个参考文献/索引噪声节点；切换至「详尽」可保留非核心样板节。`,
                      `Filtered ${excludedNoiseNodeCount} reference/index noise sections; switch to "Detailed" to keep boilerplate sections.`,
                    )}
            </div>
          ) : null}

          {!estimateUnavailable && estimate.alreadyReady ? (
            <div className="text-[11px] text-[var(--pq-success)]">
              {l(
                '所有节点摘要与导览均已就绪；确认后可直接复用或选择强制重新生成。',
                'All node summaries and the document guide are already up to date.',
              )}
            </div>
          ) : null}

          {plannedChapters.length > 0 ? (
            <div className="overflow-hidden rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)]">
              <button
                type="button"
                data-testid="long-doc-planned-chapters-toggle"
                aria-expanded={plannedChaptersExpanded}
                onClick={() => setPlannedChaptersExpanded((open) => !open)}
                className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--pq-text)] transition hover:bg-[var(--pq-hover)]"
              >
                {plannedChaptersExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
                )}
                <span>
                  {l(
                    `查看将生成的章节划分（${plannedChapters.length} 章）`,
                    `Preview planned chapters (${plannedChapters.length})`,
                  )}
                </span>
              </button>
              {plannedChaptersExpanded ? (
                <ul
                  data-testid="long-doc-planned-chapters-list"
                  className="max-h-56 space-y-1 overflow-y-auto border-t border-[var(--pq-border-soft)] px-2.5 py-2 text-[11px]"
                >
                  {plannedChapters.map((chapter, index) => {
                    const chapterPageRange =
                      chapter.pageRange ||
                      formatOutlineNodePageRange({
                        pageStart: chapter.pageStart ?? null,
                        pageEnd: chapter.pageEnd ?? null,
                        pageNumber: chapter.pageNumber ?? null,
                      });
                    const subSectionCount = Math.max(0, Number(chapter.subSectionCount) || 0);
                    const absorbedCount = Math.max(0, Number(chapter.absorbedCount) || 0);
                    return (
                      <li
                        key={`${chapter.nodeId}-${index}`}
                        className="flex flex-wrap items-center justify-between gap-1.5 rounded-md bg-[var(--pq-surface-2)] px-2 py-1"
                      >
                        <span className="min-w-0 flex-1 truncate font-medium text-[var(--pq-text)]">
                          {chapter.title}
                        </span>
                        <div className="flex shrink-0 flex-wrap items-center gap-1 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                          {chapterPageRange ? (
                            <span className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-1.5 py-0.5">
                              {chapterPageRange}
                            </span>
                          ) : null}
                          {typeof chapter.tokenEstimate === 'number' ? (
                            <span className="text-[var(--pq-text-faint)]">
                              ~{formatTokenCount(chapter.tokenEstimate)} tok
                            </span>
                          ) : null}
                          {subSectionCount > 0 ? (
                            <span className="rounded-full bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[var(--pq-accent)]">
                              {l(`${subSectionCount} 子节`, `${subSectionCount} sub`)}
                            </span>
                          ) : null}
                          {absorbedCount > 0 ? (
                            <span className="rounded-full bg-[var(--pq-surface-3)] px-1.5 py-0.5 text-[var(--pq-text-muted)]">
                              {l(`合并 ${absorbedCount}`, `merged ${absorbedCount}`)}
                            </span>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2.5 py-1.5">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--pq-text-muted)]">
              <span>{l('本次并发', 'Concurrency')}</span>
              <select
                data-testid="long-doc-concurrency-select"
                aria-label={l('本次生成并发数', 'Per-run concurrency')}
                value={String(selectedConcurrency)}
                disabled={generating || refreshingStructure}
                onChange={(event) => {
                  concurrencyTouchedRef.current = true;
                  setSelectedConcurrency(normalizeOverviewConcurrency(Number(event.target.value)));
                }}
                className="pq-input h-7 rounded-lg px-2 text-xs text-[var(--pq-text)]"
              >
                {concurrencyOptions.map((count) => (
                  <option key={count} value={count}>
                    {count === 1
                      ? l('1（串行）', '1 (Serial)')
                      : count === OVERVIEW_CONCURRENCY_DEFAULT
                        ? l(`${count}（默认）`, `${count} (Default)`)
                        : String(count)}
                  </option>
                ))}
              </select>
            </label>

            <label
              title={l(
                '仅对已知支持的推理模型降低思考强度以加快章节摘要，不影响非推理网关。',
                'Lowers reasoning effort only on supported reasoning models without affecting non-reasoning gateways.',
              )}
              className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--pq-text-muted)]"
            >
              <input
                type="checkbox"
                data-testid="long-doc-low-reasoning-toggle"
                checked={selectedLowReasoning}
                disabled={generating || refreshingStructure}
                onChange={(event) => {
                  lowReasoningTouchedRef.current = true;
                  setSelectedLowReasoning(event.target.checked);
                }}
                className="h-3.5 w-3.5 rounded border-[var(--pq-border-strong)] accent-[var(--pq-accent)]"
              />
              <span className="text-[var(--pq-text)]">{l('低推理提速', 'Low reasoning')}</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="long-doc-overview-confirm-btn"
              disabled={!aiConfigured || estimateUnavailable || estimating || refreshingStructure}
              onClick={() => void runGeneration({ forceRegenerate: false })}
              variant="primary" className="inline-flex items-center rounded-lg font-medium disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              <span>
                {estimate.completedNodeCount > 0 && estimate.pendingNodeCount > 0
                  ? l('确认并继续生成', 'Confirm & Resume')
                  : l('确认并开始生成', 'Confirm & Generate')}
              </span>
            </Button>
            {estimate.alreadyReady || hasPersistedOverview ? (
              <Button
                data-testid="long-doc-overview-force-regenerate-btn"
                disabled={!aiConfigured || estimateUnavailable || estimating || refreshingStructure}
                onClick={() => void runGeneration({ forceRegenerate: true })}
                className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{l('强制重新生成', 'Force regenerate')}</span>
              </Button>
            ) : null}
            {estimateUnavailable ? (
              <Button
                data-testid="long-doc-overview-reestimate-btn"
                disabled={estimating || refreshingStructure || !documentKey}
                onClick={() => void handleRequestEstimate(docType, granularity)}
                className="inline-flex items-center rounded-lg font-medium text-[var(--pq-accent)] disabled:opacity-50"
              >
                {estimating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>{l('重新估算', 'Re-estimate')}</span>
              </Button>
            ) : null}
            <Button
              data-testid="long-doc-overview-cancel-btn"
              onClick={handleCancelEstimate}
              className="rounded-lg font-medium text-[var(--pq-text-muted)]"
            >
              {l('取消', 'Cancel')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Step 2: Live Progress & Pause */}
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
              size="sm" className="inline-flex shrink-0 items-center rounded-lg font-medium text-[var(--pq-text)]"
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

      {/* Step 3: Persisted Overview + Collapsible Chapter Cards + Export */}
      {hasPersistedOverview ? (
        <div data-testid="long-doc-overview-content" className="space-y-3">
          {overviewData?.overview?.executiveSummary ? (
            <div className="space-y-2 rounded-xl border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--pq-text)]">
                  {l('全文导览摘要', 'Executive Summary')}
                </span>
                {hasPersistedOverview ? (
            <Button
              data-testid="long-doc-overview-force-regenerate-btn"
              disabled={
                !aiConfigured ||
                estimating ||
                generating ||
                refreshingStructure ||
                !documentKey ||
                estimateUnavailable
              }
              onClick={() => void runGeneration({ forceRegenerate: true })}
              className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{l('强制重新生成', 'Force regenerate')}</span>
            </Button>
          ) : null}

          {isPaused ? (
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
              <p className="whitespace-pre-wrap leading-5 text-[var(--pq-text-muted)]">
                {overviewData.overview.executiveSummary}
              </p>
              {Array.isArray(overviewData.overview.coreThemes) &&
              overviewData.overview.coreThemes.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {overviewData.overview.coreThemes.map((theme) => (
                    <span
                      key={theme}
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

          {chapters.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-medium text-[var(--pq-text-muted)]">
                <span>
                  {l(`章节卡片（${chapters.length}）`, `Chapter Cards (${chapters.length})`)}
                </span>
                <span className="tabular-nums text-[var(--pq-text-faint)]">
                  {l(
                    `已完成 ${overviewData?.completedNodeCount ?? chapters.length}/${overviewData?.totalNodes ?? chapters.length}`,
                    `${overviewData?.completedNodeCount ?? chapters.length}/${overviewData?.totalNodes ?? chapters.length} done`,
                  )}
                </span>
              </div>
              {chapters.map((chapter) => {
                const expanded = expandedChapterIds.has(chapter.nodeId);
                const pageRange =
                  chapter.pageRange || formatOutlineNodePageRange(chapter);
                const displayPages = resolveOutlineNodeDisplayPageRange(chapter);
                return (
                  <div
                    key={chapter.nodeId}
                    data-testid="long-doc-chapter-card"
                    className="overflow-hidden rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)]"
                  >
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => toggleChapterExpanded(chapter.nodeId)}
                      className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition hover:bg-[var(--pq-hover)]"
                    >
                      {expanded ? (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
                      )}
                      <span className="min-w-0 flex-1 truncate font-medium text-[var(--pq-text)]">
                        {chapter.title}
                      </span>
                      {pageRange ? (
                        <span className="shrink-0 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                          {pageRange}
                        </span>
                      ) : null}
                    </button>
                    {expanded ? (
                      <div className="space-y-2 border-t border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs leading-5 text-[var(--pq-text-muted)]">
                        <p className="whitespace-pre-wrap">
                          {chapter.summary ||
                            l('该章节尚未生成摘要。', 'Summary not generated yet.')}
                        </p>
                        {Array.isArray(chapter.keyPoints) && chapter.keyPoints.length > 0 ? (
                          <ul className="list-disc space-y-1 pl-4 text-[11px]">
                            {chapter.keyPoints.map((point) => (
                              <li key={point}>{point}</li>
                            ))}
                          </ul>
                        ) : null}
                        {Array.isArray(chapter.keyEquationsOrTables) &&
                        chapter.keyEquationsOrTables.length > 0 ? (
                          <div className="text-[11px] text-[var(--pq-text-faint)]">
                            <span className="font-medium text-[var(--pq-text-muted)]">
                              {l('关键公式 / 图表：', 'Key equations / tables: ')}
                            </span>
                            {chapter.keyEquationsOrTables.join(' · ')}
                          </div>
                        ) : null}
                        {Array.isArray(chapter.subSections) && chapter.subSections.length > 0 ? (
                          <div
                            data-testid="long-doc-chapter-subsections"
                            className="space-y-1.5 border-t border-[var(--pq-border-soft)] pt-2"
                          >
                            <div className="text-[11px] font-medium text-[var(--pq-text)]">
                              {l(
                                `下属小节（${chapter.subSections.length}）`,
                                `Subsections (${chapter.subSections.length})`,
                              )}
                            </div>
                            <ul className="space-y-1.5">
                              {chapter.subSections.map((sub, index) => {
                                const subPageRange =
                                  sub.pageRange ||
                                  formatOutlineNodePageRange({
                                    pageStart: sub.pageStart ?? null,
                                    pageEnd: sub.pageEnd ?? null,
                                    pageNumber: sub.pageNumber ?? null,
                                  });
                                const subDisplayPages = resolveOutlineNodeDisplayPageRange({
                                  pageStart: sub.pageStart ?? null,
                                  pageEnd: sub.pageEnd ?? null,
                                  pageNumber: sub.pageNumber ?? null,
                                  pageRange: sub.pageRange ?? null,
                                });
                                return (
                                  <li
                                    key={`${sub.nodeId}-${index}`}
                                    className="rounded-md border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2.5 py-1.5"
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                                      <span className="min-w-0 flex-1 font-medium text-[var(--pq-text)]">
                                        {sub.title}
                                      </span>
                                      <div className="flex shrink-0 items-center gap-1">
                                        {sub.absorbed ? (
                                          <span className="rounded-full bg-[var(--pq-surface-3)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">
                                            {l('已合并', 'Merged')}
                                          </span>
                                        ) : null}
                                        {onJumpToPage && subDisplayPages ? (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              onJumpToPage(subDisplayPages.startPage, sub.nodeId)
                                            }
                                            className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                                          >
                                            {subPageRange ||
                                              l(
                                                `第 ${subDisplayPages.startPage} 页`,
                                                `p. ${subDisplayPages.startPage}`,
                                              )}
                                          </button>
                                        ) : subPageRange ? (
                                          <span className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                                            {subPageRange}
                                          </span>
                                        ) : null}
                                      </div>
                                    </div>
                                    {sub.summary?.trim() ? (
                                      <p className="mt-1 whitespace-pre-wrap text-[11px] leading-4 text-[var(--pq-text-muted)]">
                                        {sub.summary}
                                      </p>
                                    ) : null}
                                  </li>
                                );
                              })}
                            </ul>
                          </div>
                        ) : Array.isArray(chapter.absorbedTitles) &&
                          chapter.absorbedTitles.length > 0 ? (
                          <div
                            data-testid="long-doc-chapter-absorbed-sections"
                            className="space-y-1.5 border-t border-[var(--pq-border-soft)] pt-2"
                          >
                            <div className="text-[11px] font-medium text-[var(--pq-text)]">
                              {l('已合并涵盖小节', 'Merged sections')}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {chapter.absorbedTitles.map((rawAbsorbed, index) => {
                                const absorbed =
                                  typeof rawAbsorbed === 'string'
                                    ? {
                                        nodeId: `${chapter.nodeId}-absorbed-${index}`,
                                        title: rawAbsorbed,
                                        pageStart: null,
                                        pageEnd: null,
                                        pageRange: null,
                                      }
                                    : rawAbsorbed;
                                const absPageRange =
                                  absorbed.pageRange ||
                                  formatOutlineNodePageRange({
                                    pageStart: absorbed.pageStart ?? null,
                                    pageEnd: absorbed.pageEnd ?? null,
                                    pageNumber: null,
                                  });
                                const absDisplayPages = resolveOutlineNodeDisplayPageRange({
                                  pageStart: absorbed.pageStart ?? null,
                                  pageEnd: absorbed.pageEnd ?? null,
                                  pageNumber: null,
                                  pageRange: absorbed.pageRange ?? null,
                                });
                                const tagLabel = absPageRange
                                  ? `${absorbed.title} (${absPageRange})`
                                  : absorbed.title;
                                return onJumpToPage && absDisplayPages ? (
                                  <button
                                    key={`${absorbed.nodeId}-${index}`}
                                    type="button"
                                    onClick={() =>
                                      onJumpToPage(absDisplayPages.startPage, absorbed.nodeId)
                                    }
                                    className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                                  >
                                    {tagLabel}
                                  </button>
                                ) : (
                                  <span
                                    key={`${absorbed.nodeId}-${index}`}
                                    className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)]"
                                  >
                                    {tagLabel}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        ) : null}
                        {(onJumpToPage && displayPages) || onAskAboutChapter ? (
                          <div className="flex flex-wrap items-center gap-2 pt-1">
                            {onJumpToPage && displayPages ? (
                              <Button
                                onClick={() => onJumpToPage(displayPages.startPage, chapter.nodeId)}
                                size="sm" className="rounded-md font-medium text-[var(--pq-accent)]"
                              >
                                {l(`跳转第 ${displayPages.startPage} 页`, `Jump to p. ${displayPages.startPage}`)}
                              </Button>
                            ) : null}
                            {onAskAboutChapter ? (
                              <Button
                                onClick={() => onAskAboutChapter(chapter)}
                                size="sm" className="inline-flex items-center rounded-md font-medium text-[var(--pq-text-muted)]"
                              >
                                <MessageSquarePlus className="h-3 w-3" />
                                <span>{l('围绕本章提问', 'Ask about chapter')}</span>
                              </Button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className="space-y-1.5 border-t border-[var(--pq-border-soft)] pt-2.5">
            <div className="flex flex-wrap items-center gap-2">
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
              {exportedNoteResult ? (
                <span
                  data-testid="long-doc-overview-export-status"
                  className="text-[11px] text-[var(--pq-success)]"
                >
                  {l(
                    `已保存「${exportedNoteResult.title}」（${exportedNoteResult.anchorCount} 个锚点）`,
                    `Saved "${exportedNoteResult.title}" (${exportedNoteResult.anchorCount} anchors)`,
                  )}
                </span>
              ) : null}
            </div>
            <p className="text-[11px] text-[var(--pq-text-faint)]">
              {l(
                '仅保存至 PaperQuay 本地笔记库，绝不自动修改或同步 Obsidian Vault。',
                'Saves strictly to PaperQuay local notes; never auto-modifies or syncs your Obsidian Vault.',
              )}
            </p>
          </div>
        </div>
      ) : null}
    </section>
  );
}
