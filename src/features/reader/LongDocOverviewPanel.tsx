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
  setRagLongDocOverride,
} from '../../services/desktop';
import type {
  RagDocumentOverviewPayload,
  RagLongDocType,
  RagOverviewChapterCard,
  RagOverviewEstimate,
  RagOverviewExportNoteResult,
  RagOverviewProgressEvent,
  RagSetLongDocOverrideResult,
} from '../../types/reader';
import { cn } from '../../utils/cn';
import { formatOutlineNodePageRange, resolveOutlineNodeDisplayPageRange } from './longDocQaHelpers';

export interface LongDocOverviewPanelApi {
  estimateOverview?: typeof estimateRagDocumentOverview;
  generateOverview?: typeof generateRagDocumentOverview;
  pauseOverview?: typeof pauseRagDocumentOverview;
  getOverview?: typeof getRagDocumentOverview;
  exportOverviewToNote?: typeof exportRagOverviewToNote;
  setLongDocOverride?: typeof setRagLongDocOverride;
  listenProgress?: typeof listenRagOverviewProgress;
}

export interface LongDocOverviewPanelProps {
  documentKey: string;
  sourceRevision?: number;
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

type LongDocModeOption = 'auto' | 'on' | 'off';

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

  const [docType, setDocType] = useState<RagLongDocType>(
    initialOverview?.docType ?? defaultDocType,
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
  const mountedRef = useRef(true);
  const getOverviewFnRef = useRef(getOverviewFn);
  getOverviewFnRef.current = getOverviewFn;
  const loadedPersistedKeyRef = useRef<string | null>(null);
  const docIdentity = `${documentKey}::${sourceRevision ?? 0}`;
  const docIdentityRef = useRef(docIdentity);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Defense-in-depth reset when documentKey or sourceRevision changes without unmounting.
  useEffect(() => {
    if (docIdentityRef.current === docIdentity) {
      return;
    }
    docIdentityRef.current = docIdentity;
    activeRequestIdRef.current = null;
    loadedPersistedKeyRef.current = null;
    setDocType(initialOverview?.docType ?? defaultDocType);
    setLongDocMode(overrideToModeOption(initialLongDocOverride));
    setOverrideSaving(false);
    setOverviewData(initialOverview ?? null);
    setLoadingPersisted(false);
    setEstimate(null);
    setEstimating(false);
    setGenerating(false);
    setPausing(false);
    setProgress(null);
    setExportingNote(false);
    setExportedNoteResult(null);
    setErrorMessage('');
    setExpandedChapterIds(new Set());
  }, [defaultDocType, docIdentity, initialLongDocOverride, initialOverview]);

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
      })
      .catch(() => {
        // Silent fallback when document has not been indexed yet.
      });
    return () => {
      cancelled = true;
    };
  }, [docIdentity, documentKey, hasCustomGetOverview, initialOverview, loadPersistedOnMount, sourceType]);

  const handleLoadPersistedOverview = useCallback(async () => {
    if (!documentKey || loadingPersisted) return;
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
    } catch (err) {
      if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
      setErrorMessage(
        err instanceof Error
          ? err.message
          : l('读取已保存导览失败', 'Failed to load saved guide'),
      );
    } finally {
      if (mountedRef.current && docIdentityRef.current === expectedIdentity) setLoadingPersisted(false);
    }
  }, [docIdentity, documentKey, l, loadingPersisted, sourceType]);

  const handleRequestEstimate = useCallback(
    async (nextDocType: RagLongDocType = docType) => {
      if (!documentKey) return;
      const expectedIdentity = docIdentity;
      setEstimating(true);
      setErrorMessage('');
      try {
        const result = await estimateFn({
          documentKey,
          sourceType,
          docType: nextDocType,
          modelKey,
        });
        if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
        setEstimate(result);
        if (result.docType) {
          setDocType(result.docType);
        }
      } catch (err) {
        if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
        setErrorMessage(
          err instanceof Error
            ? err.message
            : l('估算长文档导览开销失败', 'Failed to estimate overview cost'),
        );
      } finally {
        if (mountedRef.current && docIdentityRef.current === expectedIdentity) setEstimating(false);
      }
    },
    [docIdentity, docType, documentKey, estimateFn, l, modelKey, sourceType],
  );

  const handleDocTypeChange = useCallback(
    (nextDocType: RagLongDocType) => {
      setDocType(nextDocType);
      if (estimate) {
        void handleRequestEstimate(nextDocType);
      }
    },
    [estimate, handleRequestEstimate],
  );

  const runGeneration = useCallback(
    async (options: { forceRegenerate?: boolean } = {}) => {
      if (!documentKey || generating) return;
      const expectedIdentity = docIdentity;
      const requestId = createOverviewRequestId();
      activeRequestIdRef.current = requestId;
      setGenerating(true);
      setPausing(false);
      setErrorMessage('');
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
        });
        if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
        setOverviewData(result);
        setEstimate(null);
      } catch (err) {
        if (!mountedRef.current || docIdentityRef.current !== expectedIdentity) return;
        setErrorMessage(
          err instanceof Error
            ? err.message
            : l('生成长文档导览失败', 'Failed to generate long-document guide'),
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
      generateFn,
      generating,
      l,
      listenProgressFn,
      llmConfig,
      modelKey,
      paperTitle,
      resolvedLocale,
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
          err instanceof Error ? err.message : l('暂停生成失败', 'Failed to pause generation'),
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
        err instanceof Error
          ? err.message
          : l('导出带锚点笔记失败', 'Failed to export anchored note'),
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
          err instanceof Error
            ? err.message
            : l('切换长文档模式失败', 'Failed to update long-document mode'),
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

      {/* Step 1 Trigger (never auto-runs on document open) */}
      {!generating && !estimate ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="long-doc-overview-start-btn"
            disabled={estimating || !documentKey}
            onClick={() => void handleRequestEstimate(docType)}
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
              disabled={loadingPersisted || !documentKey}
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
              disabled={!aiConfigured || estimating || !documentKey}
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
              disabled={!aiConfigured}
              onClick={() => void runGeneration({ forceRegenerate: false })}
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

          {estimate.excluded ? (
            <div className="rounded-lg bg-[var(--pq-warning-bg)] px-2.5 py-2 text-xs text-[var(--pq-warning)]">
              {l(
                '当前文献已暂停检索。恢复本地知识库检索后即可生成导览。',
                'Resume local knowledge base retrieval for this paper to generate its guide.',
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

          {estimate.alreadyReady ? (
            <div className="text-[11px] text-[var(--pq-success)]">
              {l(
                '所有节点摘要与导览均已就绪；确认后可直接复用或选择强制重新生成。',
                'All node summaries and the document guide are already up to date.',
              )}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="long-doc-overview-confirm-btn"
              disabled={!aiConfigured || estimate.excluded || estimating}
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
                disabled={!aiConfigured || estimate.excluded || estimating}
                onClick={() => void runGeneration({ forceRegenerate: true })}
                className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{l('强制重新生成', 'Force regenerate')}</span>
              </Button>
            ) : null}
            <Button
              data-testid="long-doc-overview-cancel-btn"
              onClick={() => setEstimate(null)}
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
              disabled={!aiConfigured || estimating || !documentKey}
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
