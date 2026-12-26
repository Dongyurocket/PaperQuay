import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Database,
  Info,
  Loader2,
  RefreshCw,
  ScanText,
  Wrench,
} from 'lucide-react';

import {
  cleanupLegacyLocalStorage,
  getStorageAuditSummary,
  inspectLegacyLocalStorage,
  runStorageReclaim,
  type LegacyLocalStorageSummary,
  type StorageAuditSummary,
  type StorageReclaimActionKey,
  type StorageReclaimActionsRequest,
  type StorageReclaimResult,
} from '../../services/storageGovernance';
import { formatFileSize } from '../../utils/files';
import { Button } from '../../ui/button';
import { confirmAction } from '../../ui/confirmHost';
import { toast } from '../../ui/toast';
import { SettingsGroup, SettingsRow } from './settingsPrimitives';
import type { SettingsLocalizer } from './settingsTypes';

export interface StorageGovernanceSectionProps {
  active: boolean;
  l: SettingsLocalizer;
}

type ChecklistActionKey = Exclude<StorageReclaimActionKey, 'quantizeInt8'>;

type ReclaimChecklistState = Record<ChecklistActionKey, boolean> & {
  forceCompact: boolean;
};

const DEFAULT_RECLAIM_CHECKLIST: ReclaimChecklistState = {
  orphanRag: true,
  supersededPdfText: true,
  mineruDebugPdfs: true,
  mineruRedundantJson: true,
  mineruUnreferencedImages: true,
  mineruDeletedPaperCaches: true,
  compactRag: true,
  forceCompact: false,
};

function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%';
  return `${Math.min(100, Math.round(ratio * 100))}%`;
}

function formatQuantizationLabel(
  quantization: StorageAuditSummary['rag']['vectorInfo']['quantization'],
  l: SettingsLocalizer,
): string {
  switch (quantization) {
    case 'float32':
      return l('float32（默认精度）', 'float32 (Default)');
    case 'int8':
      return l('int8（标量量化）', 'int8 (Scalar Quantized)');
    case 'mixed':
      return l('混合（float32 + int8）', 'Mixed (float32 + int8)');
    case 'none':
    default:
      return l('暂无向量表', 'No vector tables');
  }
}

function actionLabel(key: StorageReclaimActionKey, l: SettingsLocalizer): string {
  switch (key) {
    case 'orphanRag':
      return l('孤儿 RAG 索引', 'Orphan RAG indexes');
    case 'supersededPdfText':
      return l('被 MinerU 替代的 pdf-text 索引', 'Superseded pdf-text indexes');
    case 'mineruDebugPdfs':
      return l('MinerU 调试 / 原版副本 PDF', 'MinerU debug & origin PDFs');
    case 'mineruRedundantJson':
      return l('冗余 MinerU JSON', 'Redundant MinerU JSON');
    case 'mineruUnreferencedImages':
      return l('未被引用的 MinerU 图片', 'Unreferenced MinerU images');
    case 'mineruDeletedPaperCaches':
      return l('已删论文 MinerU 缓存目录', 'Deleted-paper cache directories');
    case 'compactRag':
      return l('RAG 向量与 SQLite 压缩整理', 'RAG vector & SQLite compaction');
    case 'quantizeInt8':
      return l('int8 向量标量量化迁移', 'int8 vector quantization migration');
  }
}

function StatTile({
  label,
  value,
  subtext,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  subtext?: string;
  tone?: 'neutral' | 'accent' | 'warning' | 'success';
}) {
  return (
    <div
      className={clsx(
        'rounded-[var(--pq-radius-sm)] border px-3.5 py-3',
        tone === 'accent'
          ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)]'
          : tone === 'warning'
            ? 'border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)]'
            : tone === 'success'
              ? 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)]'
              : 'border-[var(--pq-border)] bg-[var(--pq-surface-2)]',
      )}
    >
      <div className="text-[11px] font-medium text-[var(--pq-text-muted)]">{label}</div>
      <div
        className={clsx(
          'mt-1 font-mono text-sm font-semibold tabular-nums',
          tone === 'accent'
            ? 'text-[var(--pq-accent)]'
            : tone === 'warning'
              ? 'text-[var(--pq-warning)]'
              : tone === 'success'
                ? 'text-[var(--pq-success)]'
                : 'text-[var(--pq-text)]',
        )}
      >
        {value}
      </div>
      {subtext ? (
        <div className="mt-1 text-[11px] leading-4 text-[var(--pq-text-muted)]">{subtext}</div>
      ) : null}
    </div>
  );
}

function BreakdownItem({
  label,
  value,
  meta,
  highlight = false,
}: {
  label: string;
  value: string;
  meta?: string;
  highlight?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs">
      <div className="min-w-0">
        <div className="truncate font-medium text-[var(--pq-text)]">{label}</div>
        {meta ? <div className="text-[11px] text-[var(--pq-text-faint)]">{meta}</div> : null}
      </div>
      <div
        className={clsx(
          'shrink-0 font-mono font-semibold tabular-nums',
          highlight ? 'text-[var(--pq-warning)]' : 'text-[var(--pq-text)]',
        )}
      >
        {value}
      </div>
    </div>
  );
}

export function StorageGovernanceSection({
  active,
  l,
}: StorageGovernanceSectionProps) {
  const [audit, setAudit] = useState<StorageAuditSummary | null>(null);
  const [localStorageSummary, setLocalStorageSummary] = useState<LegacyLocalStorageSummary>(() =>
    inspectLegacyLocalStorage(),
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [checklist, setChecklist] = useState<ReclaimChecklistState>(DEFAULT_RECLAIM_CHECKLIST);
  const [busyAction, setBusyAction] = useState<
    null | 'preview' | 'reclaim' | 'compact' | 'quantize-preview' | 'quantize' | 'localStorage'
  >(null);
  const [reclaimReport, setReclaimReport] = useState<StorageReclaimResult | null>(null);
  const [quantizeReport, setQuantizeReport] = useState<StorageReclaimResult | null>(null);

  const refreshAudit = useCallback(async () => {
    setLoading(true);
    setError('');
    setLocalStorageSummary(inspectLegacyLocalStorage());
    try {
      const next = await getStorageAuditSummary({ topN: 10, includeTopPapers: true });
      setAudit(next);
    } catch (auditError) {
      setError(
        auditError instanceof Error
          ? auditError.message
          : l('读取存储审计报告失败', 'Failed to load storage audit summary'),
      );
    } finally {
      setLoading(false);
    }
  }, [l]);

  useEffect(() => {
    if (!active) return;
    void refreshAudit();
  }, [active, refreshAudit]);

  const selectedReclaimActions = useMemo<StorageReclaimActionsRequest>(
    () => ({
      orphanRag: checklist.orphanRag,
      supersededPdfText: checklist.supersededPdfText,
      mineruDebugPdfs: checklist.mineruDebugPdfs,
      mineruRedundantJson: checklist.mineruRedundantJson,
      mineruUnreferencedImages: checklist.mineruUnreferencedImages,
      mineruDeletedPaperCaches: checklist.mineruDeletedPaperCaches,
      compactRag: checklist.compactRag,
      forceCompact: checklist.compactRag ? checklist.forceCompact : false,
    }),
    [checklist],
  );

  const hasSelectedReclaimAction = useMemo(
    () =>
      checklist.orphanRag
      || checklist.supersededPdfText
      || checklist.mineruDebugPdfs
      || checklist.mineruRedundantJson
      || checklist.mineruUnreferencedImages
      || checklist.mineruDeletedPaperCaches
      || checklist.compactRag,
    [checklist],
  );

  const checklistItems = useMemo(
    () => [
      {
        key: 'orphanRag' as const,
        label: l('清理孤儿 RAG 索引', 'Prune orphan RAG indexes'),
        description: l(
          '移除对应文献已从文库删除但仍残留在 rag_indexes / vec0 中的索引记录。',
          'Remove index rows whose parent papers no longer exist in the library.',
        ),
        meta: audit
          ? l(
              `${audit.rag.orphanCount} 条 · 约 ${formatFileSize(audit.rag.orphanBytes)}`,
              `${audit.rag.orphanCount} items · ~${formatFileSize(audit.rag.orphanBytes)}`,
            )
          : '',
      },
      {
        key: 'supersededPdfText' as const,
        label: l('回收已被 MinerU 替代的 pdf-text 索引', 'Reclaim superseded pdf-text indexes'),
        description: l(
          '当同篇活跃文献已具备就绪的 MinerU Markdown 索引时，回收冗余的双源 pdf-text 切片（暂停文献不受影响）。',
          'Reclaim redundant dual-source pdf-text chunks for active papers that already have a ready MinerU Markdown index (paused papers are never touched).',
        ),
        meta: audit
          ? l(
              `${audit.rag.dualSourceCount} 篇 · 约 ${formatFileSize(audit.rag.dualSourceBytes)}`,
              `${audit.rag.dualSourceCount} papers · ~${formatFileSize(audit.rag.dualSourceBytes)}`,
            )
          : '',
      },
      {
        key: 'mineruDebugPdfs' as const,
        label: l('清理 MinerU 调试与原版副本 PDF', 'Remove MinerU debug & origin PDFs'),
        description: l(
          '回收缓存目录内的 *_layout.pdf、*_spans.pdf 与冗余 *_origin.pdf，不影响文献库原始 PDF。',
          'Remove *_layout.pdf, *_spans.pdf, and duplicate *_origin.pdf files inside cache folders without touching library PDFs.',
        ),
        meta: audit
          ? l(
              `${audit.mineru.debugPdfs.count} 个文件 · ${formatFileSize(audit.mineru.debugPdfs.bytes)}`,
              `${audit.mineru.debugPdfs.count} files · ${formatFileSize(audit.mineru.debugPdfs.bytes)}`,
            )
          : '',
      },
      {
        key: 'mineruRedundantJson' as const,
        label: l('清理冗余 MinerU JSON（model/layout/middle）', 'Remove redundant MinerU JSON'),
        description: l(
          '在 content_list_v2.json 完好存在时回收可重建或调试用 JSON；始终保留 full.md、译文、概览与手工编辑。',
          'Remove debug/redundant JSON when content_list_v2.json is intact; full.md, translations, overviews, and manual parse edits are always kept.',
        ),
        meta: audit
          ? l(
              `${audit.mineru.redundantJson.count} 个文件 · ${formatFileSize(audit.mineru.redundantJson.bytes)}`,
              `${audit.mineru.redundantJson.count} files · ${formatFileSize(audit.mineru.redundantJson.bytes)}`,
            )
          : '',
      },
      {
        key: 'mineruUnreferencedImages' as const,
        label: l('清理未被引用的 MinerU 图片', 'Remove unreferenced MinerU images'),
        description: l(
          '核对 full.md 与 content_list*.json 引用表，仅移除未被任何内容块引用的孤立图片文件。',
          'Cross-check against full.md and content_list*.json and remove only image files referenced by no content block.',
        ),
        meta: audit
          ? l(
              `${audit.mineru.unreferencedImages.count} 张图片 · ${formatFileSize(audit.mineru.unreferencedImages.bytes)}`,
              `${audit.mineru.unreferencedImages.count} images · ${formatFileSize(audit.mineru.unreferencedImages.bytes)}`,
            )
          : '',
      },
      {
        key: 'mineruDeletedPaperCaches' as const,
        label: l('清理已删除论文的 MinerU 缓存目录', 'Remove deleted-paper MinerU cache folders'),
        description: l(
          '移除已不在文献库中的论文残留缓存目录。',
          'Remove cache directories left behind by papers that are no longer in the library.',
        ),
        meta: audit
          ? l(
              `${audit.mineru.deletedPaperCaches.count} 个目录 · ${formatFileSize(audit.mineru.deletedPaperCaches.bytes)}`,
              `${audit.mineru.deletedPaperCaches.count} folders · ${formatFileSize(audit.mineru.deletedPaperCaches.bytes)}`,
            )
          : '',
      },
      {
        key: 'compactRag' as const,
        label: l('整理并压缩 RAG 向量与 SQLite 存储', 'Compact RAG vector & SQLite storage'),
        description: l(
          '回收 vec0 稀疏空洞与 SQLite freelist / WAL 空间，释放已删除索引占用的磁盘体积。',
          'Repack vec0 sparse holes and reclaim SQLite freelist / WAL pages to shrink database size on disk.',
        ),
        meta: audit
          ? l(
              `空洞率 ${formatPercent(audit.rag.sparseHoleRatio)} · 约 ${formatFileSize(audit.rag.sparseHoleBytes + audit.rag.freelistBytes)}`,
              `Hole ratio ${formatPercent(audit.rag.sparseHoleRatio)} · ~${formatFileSize(audit.rag.sparseHoleBytes + audit.rag.freelistBytes)}`,
            )
          : '',
      },
    ],
    [audit, l],
  );

  if (!active) return null;

  const isBusy = busyAction !== null;

  const handleToggleChecklist = (key: ChecklistActionKey) => {
    setChecklist((current) => ({ ...current, [key]: !current[key] }));
    setReclaimReport(null);
  };

  const handleDryRunPreview = async () => {
    if (!hasSelectedReclaimAction || isBusy) return;
    setBusyAction('preview');
    setError('');
    try {
      const result = await runStorageReclaim({
        dryRun: true,
        actions: selectedReclaimActions,
      });
      setReclaimReport(result);
      toast({
        tone: 'info',
        message: l(
          `预演完成：预计可安全回收 ${formatFileSize(result.totalReclaimableBytes)}（已跳过 ${result.pausedProtection.skippedPausedPapers} 篇暂停文献）`,
          `Dry-run ready: estimated ${formatFileSize(result.totalReclaimableBytes)} reclaimable (${result.pausedProtection.skippedPausedPapers} paused papers protected)`,
        ),
      });
    } catch (previewError) {
      const message =
        previewError instanceof Error
          ? previewError.message
          : l('干跑预览失败', 'Dry-run preview failed');
      setError(message);
      toast({ tone: 'error', message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecuteSafeReclaim = async () => {
    if (!hasSelectedReclaimAction || isBusy) return;
    const previewBytes = reclaimReport?.dryRun
      ? reclaimReport.totalReclaimableBytes
      : audit?.reclaimableBytes ?? 0;
    const pausedCount = audit?.pausedProtection.pausedPaperCount ?? 0;

    const confirmed = await confirmAction({
      title: l('执行一键安全空间回收？', 'Run one-click safe storage reclaim?'),
      description: l(
        `将按已勾选项清理冗余索引与缓存（预计释放约 ${formatFileSize(previewBytes)}）。受 ADR-0003 保护，已暂停知识库文献（rag_enabled=0，共 ${pausedCount} 篇）不会被清理或改动，原始论文 PDF、full.md、译文与手工编辑也会严格保留。`,
        `Selected redundant indexes and cache artifacts will be reclaimed (estimated ${formatFileSize(previewBytes)}). Under ADR-0003 protection, all ${pausedCount} paused knowledge-base papers (rag_enabled=0) are never touched, and library PDFs, full.md, translations, and manual edits are preserved.`,
      ),
      confirmLabel: l('确认安全回收', 'Reclaim Safely'),
      danger: true,
    });
    if (!confirmed) return;

    setBusyAction('reclaim');
    setError('');
    try {
      const result = await runStorageReclaim({
        dryRun: false,
        actions: selectedReclaimActions,
      });
      setReclaimReport(result);
      if (result.auditAfter) {
        setAudit(result.auditAfter);
      } else {
        await refreshAudit();
      }
      toast({
        tone: result.errors.length > 0 ? 'info' : 'success',
        message: l(
          `安全回收完成，共释放 ${formatFileSize(result.totalFreedBytes)}${result.errors.length > 0 ? `（${result.errors.length} 项告警）` : ''}`,
          `Safe reclaim finished: freed ${formatFileSize(result.totalFreedBytes)}${result.errors.length > 0 ? ` (${result.errors.length} warning(s))` : ''}`,
        ),
      });
    } catch (reclaimError) {
      const message =
        reclaimError instanceof Error
          ? reclaimError.message
          : l('执行安全回收失败', 'Safe storage reclaim failed');
      setError(message);
      toast({ tone: 'error', message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCompactVectorsNow = async () => {
    if (isBusy || !audit?.rag.available) return;
    setBusyAction('compact');
    setError('');
    try {
      const result = await runStorageReclaim({
        dryRun: false,
        actions: { compactRag: true, forceCompact: checklist.forceCompact },
      });
      setReclaimReport(result);
      if (result.auditAfter) {
        setAudit(result.auditAfter);
      } else {
        await refreshAudit();
      }
      const outcome = result.actions.compactRag;
      toast({
        tone: outcome?.errors?.length ? 'info' : 'success',
        message: outcome?.skipped
          ? l(
              `向量存储暂无需压缩：${outcome.reason || '空洞率未达阈值'}`,
              `Vector compaction skipped: ${outcome.reason || 'sparse-hole ratio below threshold'}`,
            )
          : l(
              `向量存储压缩完成，释放 ${formatFileSize(result.totalFreedBytes)}`,
              `Vector compaction finished, freed ${formatFileSize(result.totalFreedBytes)}`,
            ),
      });
    } catch (compactError) {
      const message =
        compactError instanceof Error
          ? compactError.message
          : l('压缩向量存储失败', 'Vector compaction failed');
      setError(message);
      toast({ tone: 'error', message });
    } finally {
      setBusyAction(null);
    }
  };

  const handlePreviewQuantizeInt8 = async () => {
    if (isBusy || !audit?.rag.available || !audit.rag.vectorInfo.int8Supported) return;
    setBusyAction('quantize-preview');
    setError('');
    try {
      const result = await runStorageReclaim({
        dryRun: true,
        actions: { quantizeInt8: true },
      });
      setQuantizeReport(result);
      toast({
        tone: 'info',
        message: l(
          `int8 量化预演完成：预计可额外节省 ${formatFileSize(result.totalReclaimableBytes)}（零 Embedding API 费用）`,
          `int8 preview ready: estimated ${formatFileSize(result.totalReclaimableBytes)} additional savings (zero embedding API cost)`,
        ),
      });
    } catch (quantError) {
      const message =
        quantError instanceof Error
          ? quantError.message
          : l('int8 量化预演失败', 'int8 quantization preview failed');
      setError(message);
      toast({ tone: 'error', message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleMigrateQuantizeInt8 = async () => {
    if (isBusy || !audit?.rag.available || !audit.rag.vectorInfo.int8Supported) return;
    const estimatedSavings =
      quantizeReport?.dryRun
        ? quantizeReport.totalReclaimableBytes
        : audit.rag.vectorInfo.estimatedInt8SavingsBytes;

    const confirmed = await confirmAction({
      title: l('将现有向量表离线量化为 int8？', 'Migrate existing vectors to int8 offline?'),
      description: l(
        `此操作在本地离线将 float32 向量量化为 int8（无需重新调用 Embedding 接口，预计节省约 ${formatFileSize(estimatedSavings)}）。已暂停文献（rag_enabled=0）会保持原有暂停状态。建议迁移前先完成一次常规备份。`,
        `Quantizes local float32 vectors to int8 offline with zero embedding API calls (estimated savings ~${formatFileSize(estimatedSavings)}). Paused papers (rag_enabled=0) stay protected. Consider creating a backup first.`,
      ),
      confirmLabel: l('执行 int8 迁移', 'Migrate to int8'),
      danger: true,
    });
    if (!confirmed) return;

    setBusyAction('quantize');
    setError('');
    try {
      const result = await runStorageReclaim({
        dryRun: false,
        actions: { quantizeInt8: true },
      });
      setQuantizeReport(result);
      if (result.auditAfter) {
        setAudit(result.auditAfter);
      } else {
        await refreshAudit();
      }
      toast({
        tone: result.errors.length > 0 ? 'info' : 'success',
        message: l(
          `int8 向量量化迁移完成，释放 ${formatFileSize(result.totalFreedBytes)}`,
          `int8 vector quantization completed, freed ${formatFileSize(result.totalFreedBytes)}`,
        ),
      });
    } catch (quantError) {
      const message =
        quantError instanceof Error
          ? quantError.message
          : l('int8 向量量化迁移失败', 'int8 vector quantization failed');
      setError(message);
      toast({ tone: 'error', message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCleanupLegacyLocalStorage = async () => {
    if (isBusy || localStorageSummary.reclaimableBytes <= 0) return;
    const confirmed = await confirmAction({
      title: l('清理旧版浏览器缓存数据？', 'Clean legacy browser localStorage data?'),
      description: l(
        `将清理已迁入 SQLite 的旧版 QA 历史副本与可重建图谱坐标缓存，预计释放 ${formatFileSize(localStorageSummary.reclaimableBytes)}，不会影响阅读滚动位置、阅读热力、批注或 SQLite 中的问答记录。`,
        `Removes already-migrated legacy QA history copies and rebuildable graph coordinate caches (estimated ${formatFileSize(localStorageSummary.reclaimableBytes)}). Scroll positions, heatmaps, annotations, and SQLite QA sessions are preserved.`,
      ),
      confirmLabel: l('清理旧版缓存', 'Clean Legacy Cache'),
    });
    if (!confirmed) return;

    setBusyAction('localStorage');
    try {
      const cleanup = cleanupLegacyLocalStorage();
      setLocalStorageSummary(cleanup.after);
      toast({
        tone: 'success',
        message: l(
          `已清理 ${cleanup.cleanedShards} 个历史分片与 ${cleanup.removedKeys} 个旧缓存键，释放 ${formatFileSize(cleanup.freedBytes)}`,
          `Cleaned ${cleanup.cleanedShards} history shard(s) and ${cleanup.removedKeys} legacy key(s), freeing ${formatFileSize(cleanup.freedBytes)}`,
        ),
      });
    } catch (cleanupError) {
      toast({
        tone: 'error',
        message:
          cleanupError instanceof Error
            ? cleanupError.message
            : l('清理浏览器旧缓存失败', 'Failed to clean legacy browser storage'),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const totalCombinedBytes = (audit?.totalBytes ?? 0) + localStorageSummary.totalBytes;
  const totalReclaimableCombinedBytes =
    (audit?.reclaimableBytes ?? 0) + localStorageSummary.reclaimableBytes;
  const pausedPaperCount = audit?.pausedProtection.pausedPaperCount ?? 0;
  const pausedRagBytes = audit?.pausedProtection.pausedRagBytes ?? 0;
  const pdfAssetsHasDelta = Boolean(
    audit
      && (audit.pdfAssets.unboundAttachmentsCount > 0 || audit.pdfAssets.missingAttachmentsCount > 0),
  );
  const activeReportEntries = reclaimReport
    ? (Object.entries(reclaimReport.actions) as Array<
        [StorageReclaimActionKey, StorageReclaimResult['actions'][StorageReclaimActionKey]]
      >).filter(([, outcome]) => outcome?.requested)
    : [];

  return (
    <div className="space-y-6" data-testid="storage-governance-section">
      <SettingsGroup
        title={l('存储总览与健康状态', 'Storage Overview & Health')}
        description={l(
          '统一审计本地 RAG 向量库、MinerU 解析缓存、PDF 资产绑定对账与旧版渲染器缓存，并提供可预览的安全回收。',
          'Audit local RAG SQLite indexes, MinerU parse cache, PDF asset reconciliation, and legacy browser cache with dry-run safe reclaim.',
        )}
        action={
          <Button
            size="sm"
            variant="secondary"
            disabled={loading || isBusy}
            onClick={() => void refreshAudit()}
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.8} />
            )}
            {l('刷新审计', 'Refresh Audit')}
          </Button>
        }
      >
        <SettingsRow>
          <div
            role="status"
            data-testid="adr0003-paused-protection-badge"
            className="flex flex-wrap items-start gap-2.5 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] px-3 py-2.5 text-xs leading-5 text-[var(--pq-success)]"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.9} />
            <div className="min-w-0 flex-1">
              <span className="font-semibold">
                {l('ADR-0003 暂停文献保护已启用', 'ADR-0003 Paused Paper Protection Active')}
              </span>
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              <span>
                {l(
                  `已暂停知识库文献（rag_enabled=0，共 ${pausedPaperCount} 篇 / ${formatFileSize(pausedRagBytes)}）永不被自动清理或修改。`,
                  `Paused knowledge-base papers (rag_enabled=0, ${pausedPaperCount} papers / ${formatFileSize(pausedRagBytes)}) are never reclaimed or modified.`,
                )}
              </span>
            </div>
          </div>

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-danger)]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span>{error}</span>
            </div>
          ) : null}

          {loading && !audit ? (
            <div className="flex items-center gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-4 text-xs text-[var(--pq-text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--pq-accent)]" strokeWidth={1.8} />
              <span>{l('正在扫描 RAG 索引、MinerU 缓存与 PDF 资产…', 'Scanning RAG indexes, MinerU cache, and PDF assets...')}</span>
            </div>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              <StatTile
                label={l('受管存储总计', 'Total Managed Storage')}
                value={formatFileSize(totalCombinedBytes)}
                subtext={
                  audit
                    ? l(
                        `索引与缓存 ${formatFileSize(audit.totalBytes)}`,
                        `Indexes & cache ${formatFileSize(audit.totalBytes)}`,
                      )
                    : undefined
                }
              />
              <StatTile
                label={l('预计可安全回收', 'Estimated Reclaimable')}
                value={formatFileSize(totalReclaimableCombinedBytes)}
                tone={totalReclaimableCombinedBytes > 0 ? 'accent' : 'success'}
                subtext={
                  totalReclaimableCombinedBytes > 0
                    ? l('可通过下方干跑预览核验', 'Verify via Dry-Run Preview below')
                    : l('当前存储整洁', 'Storage is clean')
                }
              />
              <StatTile
                label={l('RAG 向量库', 'RAG SQLite')}
                value={audit ? formatFileSize(audit.rag.totalBytes) : '—'}
                subtext={
                  audit
                    ? l(
                        `活跃 ${formatFileSize(audit.rag.activeBytes)} · 暂停 ${formatFileSize(audit.rag.pausedBytes)}`,
                        `Active ${formatFileSize(audit.rag.activeBytes)} · Paused ${formatFileSize(audit.rag.pausedBytes)}`,
                      )
                    : undefined
                }
              />
              <StatTile
                label={l('MinerU 解析缓存', 'MinerU Parse Cache')}
                value={audit ? formatFileSize(audit.mineru.totalBytes) : '—'}
                subtext={
                  audit
                    ? l(
                        `${audit.mineru.scannedDirs} 个目录 · 有效保留 ${formatFileSize(audit.mineru.activeKeptBytes)}`,
                        `${audit.mineru.scannedDirs} folders · Kept ${formatFileSize(audit.mineru.activeKeptBytes)}`,
                      )
                    : undefined
                }
              />
            </div>
          )}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title={l('空间占用明细', 'Storage Breakdown')}
        description={l(
          '按存储子系统拆分可回收项与受保护数据，定位膨胀来源。',
          'Inspect reclaimable overhead and protected data across every storage subsystem.',
        )}
      >
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-1.5">
              <Database className="h-3.5 w-3.5 text-[var(--pq-accent)]" strokeWidth={1.8} />
              {l('RAG SQLite 索引明细', 'RAG SQLite Breakdown')}
            </span>
          }
          description={
            audit?.rag.databasePath
              ? l(
                  `数据库路径：${audit.rag.databasePath}`,
                  `Database path: ${audit.rag.databasePath}`,
                )
              : undefined
          }
        >
          {audit && !audit.rag.available ? (
            <div
              role="alert"
              className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs text-[var(--pq-warning)]"
            >
              {audit.rag.error || l('本地 RAG 数据库当前不可用。', 'Local RAG database is currently unavailable.')}
            </div>
          ) : audit ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <BreakdownItem
                label={l('活跃知识库索引', 'Active KB Indexes')}
                value={formatFileSize(audit.rag.activeBytes)}
                meta={l('参与检索的正常向量与文本', 'Indexed papers active in retrieval')}
              />
              <BreakdownItem
                label={l('暂停文献索引（受保护）', 'Paused Indexes (Protected)')}
                value={formatFileSize(audit.rag.pausedBytes)}
                meta={l(
                  `${audit.rag.pausedPaperCount} 篇 rag_enabled=0（ADR-0003）`,
                  `${audit.rag.pausedPaperCount} papers with rag_enabled=0 (ADR-0003)`,
                )}
              />
              <BreakdownItem
                label={l('双源冗余 pdf-text', 'Dual-Source Redundant pdf-text')}
                value={formatFileSize(audit.rag.dualSourceBytes)}
                meta={l(
                  `${audit.rag.dualSourceCount} 篇已有 MinerU 索引`,
                  `${audit.rag.dualSourceCount} papers already indexed from MinerU`,
                )}
                highlight={audit.rag.dualSourceBytes > 0}
              />
              <BreakdownItem
                label={l('孤儿索引记录', 'Orphan Index Records')}
                value={formatFileSize(audit.rag.orphanBytes)}
                meta={l(
                  `${audit.rag.orphanCount} 条不属于现存文献`,
                  `${audit.rag.orphanCount} records not linked to any existing paper`,
                )}
                highlight={audit.rag.orphanCount > 0}
              />
              <BreakdownItem
                label={l('向量表稀疏空洞', 'Vector Sparse Holes')}
                value={formatFileSize(audit.rag.sparseHoleBytes)}
                meta={l(
                  `空洞率 ${formatPercent(audit.rag.sparseHoleRatio)} · Freelist ${formatFileSize(audit.rag.freelistBytes)}`,
                  `Hole ratio ${formatPercent(audit.rag.sparseHoleRatio)} · Freelist ${formatFileSize(audit.rag.freelistBytes)}`,
                )}
                highlight={audit.rag.sparseHoleRatio > 0.2}
              />
              <BreakdownItem
                label={l('SQLite 主文件与 WAL', 'SQLite File & WAL')}
                value={formatFileSize(audit.rag.walBytes)}
                meta={l(
                  `主库 ${formatFileSize(audit.rag.fileBytes)} + WAL ${formatFileSize(audit.rag.walBytes)}`,
                  `Main DB ${formatFileSize(audit.rag.fileBytes)} + WAL ${formatFileSize(audit.rag.walBytes)}`,
                )}
              />
            </div>
          ) : null}
        </SettingsRow>

        <SettingsRow
          label={
            <span className="inline-flex items-center gap-1.5">
              <ScanText className="h-3.5 w-3.5 text-[var(--pq-accent)]" strokeWidth={1.8} />
              {l('MinerU 解析缓存明细', 'MinerU Cache Breakdown')}
            </span>
          }
          description={
            audit?.mineru.rootDir
              ? l(
                  `缓存根目录：${audit.mineru.rootDir}${audit.mineru.exists ? '' : '（目录尚未创建）'}`,
                  `Cache root: ${audit.mineru.rootDir}${audit.mineru.exists ? '' : ' (directory not created yet)'}`,
                )
              : undefined
          }
        >
          {audit ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <BreakdownItem
                label={l('调试 / 原版副本 PDF', 'Debug & Origin PDFs')}
                value={formatFileSize(audit.mineru.debugPdfs.bytes)}
                meta={l(
                  `${audit.mineru.debugPdfs.count} 个文件（layout/spans/origin）`,
                  `${audit.mineru.debugPdfs.count} files (layout/spans/origin)`,
                )}
                highlight={audit.mineru.debugPdfs.bytes > 0}
              />
              <BreakdownItem
                label={l('冗余 JSON 产物', 'Redundant JSON Files')}
                value={formatFileSize(audit.mineru.redundantJson.bytes)}
                meta={l(
                  `${audit.mineru.redundantJson.count} 个文件（model/layout/middle）`,
                  `${audit.mineru.redundantJson.count} files (model/layout/middle)`,
                )}
                highlight={audit.mineru.redundantJson.bytes > 0}
              />
              <BreakdownItem
                label={l('未引用图片文件', 'Unreferenced Images')}
                value={formatFileSize(audit.mineru.unreferencedImages.bytes)}
                meta={l(
                  `${audit.mineru.unreferencedImages.count} 张图片未被正文引用`,
                  `${audit.mineru.unreferencedImages.count} images unreferenced by content`,
                )}
                highlight={audit.mineru.unreferencedImages.bytes > 0}
              />
              <BreakdownItem
                label={l('已删论文残留缓存', 'Deleted-Paper Caches')}
                value={formatFileSize(audit.mineru.deletedPaperCaches.bytes)}
                meta={l(
                  `${audit.mineru.deletedPaperCaches.count} 个孤立缓存目录`,
                  `${audit.mineru.deletedPaperCaches.count} orphan cache directories`,
                )}
                highlight={audit.mineru.deletedPaperCaches.bytes > 0}
              />
            </div>
          ) : null}
        </SettingsRow>

        <SettingsRow
          label={l('PDF 资产绑定对账（pdf_assets）', 'PDF Asset Reconciliation (pdf_assets)')}
          description={l(
            '对比文献附件记录与 pdf_assets 治理绑定表之间的差值。',
            'Reconciliation delta between library attachment records and pdf_assets bindings.',
          )}
        >
          {audit ? (
            <div className="space-y-2.5">
              <div className="grid gap-2 sm:grid-cols-3">
                <BreakdownItem
                  label={l('附件总数', 'Attachments')}
                  value={String(audit.pdfAssets.attachmentsCount)}
                  meta={l(`缺失文件 ${audit.pdfAssets.missingAttachmentsCount}`, `Missing ${audit.pdfAssets.missingAttachmentsCount}`)}
                  highlight={audit.pdfAssets.missingAttachmentsCount > 0}
                />
                <BreakdownItem
                  label={l('已绑定资产', 'Bound Assets')}
                  value={String(audit.pdfAssets.boundAssetsCount)}
                  meta={l(`资产表 ${audit.pdfAssets.assetsCount} 条`, `${audit.pdfAssets.assetsCount} asset rows`)}
                />
                <BreakdownItem
                  label={l('未对账差值', 'Reconciliation Delta')}
                  value={String(audit.pdfAssets.unboundAttachmentsCount)}
                  meta={
                    pdfAssetsHasDelta
                      ? l('存在未登记绑定附件', 'Unbound attachments detected')
                      : l('附件与资产表完全一致', 'Fully reconciled')
                  }
                  highlight={audit.pdfAssets.unboundAttachmentsCount > 0}
                />
              </div>
              {pdfAssetsHasDelta ? (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                  <span>
                    {l(
                      `当前有 ${audit.pdfAssets.unboundAttachmentsCount} 个附件尚未绑定到 pdf_assets（缺失文件 ${audit.pdfAssets.missingAttachmentsCount} 个）。可在“文库与 Zotero”中运行 PDF 资产检查或文件名规范化预览进行核对。`,
                      `${audit.pdfAssets.unboundAttachmentsCount} attachment(s) are not yet bound in pdf_assets (${audit.pdfAssets.missingAttachmentsCount} missing file(s)). Review in Library & Zotero PDF asset audit.`,
                    )}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}
        </SettingsRow>

        <SettingsRow
          label={
            <span className="inline-flex items-center gap-1.5">
              <Archive className="h-3.5 w-3.5 text-[var(--pq-accent)]" strokeWidth={1.8} />
              {l('旧版渲染器本地缓存（localStorage）', 'Legacy Renderer Storage (localStorage)')}
            </span>
          }
          description={l(
            '实时统计当前窗口 localStorage 占用，支持一键剥离已迁入 SQLite 的旧 QA 副本与图谱坐标缓存。',
            'Measures live browser localStorage usage with one-click cleanup for SQLite-migrated QA copies and graph layout caches.',
          )}
        >
          <div className="space-y-2.5">
            <div className="grid gap-2 sm:grid-cols-3">
              <BreakdownItem
                label={l('localStorage 总占用', 'Total localStorage')}
                value={formatFileSize(localStorageSummary.totalBytes)}
                meta={l(`${localStorageSummary.totalKeys} 个键`, `${localStorageSummary.totalKeys} keys`)}
              />
              <BreakdownItem
                label={l('旧版 QA 历史副本', 'Legacy QA History Copies')}
                value={formatFileSize(localStorageSummary.legacyQaBytes)}
                meta={
                  localStorageSummary.qaMigratedToSqlite
                    ? l(
                        `${localStorageSummary.legacyQaShardCount} 个分片可剥离`,
                        `${localStorageSummary.legacyQaShardCount} shard(s) cleanable`,
                      )
                    : l('尚未完成 SQLite 迁移（暂不清理）', 'Awaiting SQLite migration (kept safe)')
                }
                highlight={localStorageSummary.legacyQaBytes > 0}
              />
              <BreakdownItem
                label={l('图谱坐标缓存', 'Graph Coordinate Cache')}
                value={formatFileSize(localStorageSummary.graphCacheBytes)}
                meta={l(
                  `${localStorageSummary.graphCacheKeys} 个可重建键`,
                  `${localStorageSummary.graphCacheKeys} rebuildable key(s)`,
                )}
                highlight={localStorageSummary.graphCacheBytes > 0}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[var(--pq-text-muted)]">
                {localStorageSummary.reclaimableBytes > 0
                  ? l(
                      `可一键释放约 ${formatFileSize(localStorageSummary.reclaimableBytes)}，不影响阅读进度与 SQLite 问答。`,
                      `~${formatFileSize(localStorageSummary.reclaimableBytes)} can be cleaned safely without losing reading progress or SQLite QA.`,
                    )
                  : l('当前没有需要清理的旧版 localStorage 冗余数据。', 'No reclaimable legacy localStorage overhead detected.')}
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={isBusy || localStorageSummary.reclaimableBytes <= 0}
                onClick={() => void handleCleanupLegacyLocalStorage()}
              >
                {busyAction === 'localStorage' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
                ) : (
                  <Wrench className="h-3.5 w-3.5" strokeWidth={1.8} />
                )}
                {l('一键清理旧版 localStorage', 'Clean Legacy localStorage')}
              </Button>
            </div>
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title={l('占用空间最大的论文', 'Largest Papers by Storage')}
        description={l(
          '按 RAG 索引与 MinerU 缓存合计体积排序的前 10 篇论文。',
          'Top 10 papers ranked by combined RAG index and MinerU cache footprint.',
        )}
      >
        <SettingsRow>
          {audit && audit.topPapers.length > 0 ? (
            <div className="overflow-x-auto rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)]">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--pq-table-border)] bg-[var(--pq-table-head-bg)] text-[var(--pq-table-head-text)]">
                    <th scope="col" className="px-3 py-2 font-semibold">
                      {l('论文标题', 'Paper Title')}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2 text-right font-semibold">
                      {l('RAG 占用', 'RAG')}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2 text-right font-semibold">
                      {l('MinerU 占用', 'MinerU')}
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2 text-right font-semibold">
                      {l('合计', 'Total')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--pq-border-soft)] text-[var(--pq-table-text)]">
                  {audit.topPapers.map((paper) => (
                    <tr
                      key={paper.paperId}
                      className="transition-colors hover:bg-[var(--pq-table-row-hover-bg)]"
                    >
                      <td className="max-w-[340px] px-3 py-2">
                        <div className="truncate font-medium text-[var(--pq-text)]" title={paper.title}>
                          {paper.title || paper.paperId}
                        </div>
                        {!paper.ragEnabled || paper.hasDualSource ? (
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {!paper.ragEnabled ? (
                              <span className="inline-flex items-center rounded-[var(--pq-radius-sm)] bg-[var(--pq-success-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-success)]">
                                {l('已暂停（受保护）', 'Paused (Protected)')}
                              </span>
                            ) : null}
                            {paper.hasDualSource ? (
                              <span className="inline-flex items-center rounded-[var(--pq-radius-sm)] bg-[var(--pq-warning-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]">
                                {l('双源冗余', 'Dual-Source')}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">
                        {formatFileSize(paper.ragBytes)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">
                        {formatFileSize(paper.mineruBytes)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-semibold tabular-nums text-[var(--pq-text)]">
                        {formatFileSize(paper.totalBytes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3 text-xs text-[var(--pq-text-muted)]">
              {loading
                ? l('正在统计论文占用排行…', 'Calculating largest papers...')
                : l('暂无可展示的论文存储占用记录。', 'No paper storage footprint records to display yet.')}
            </div>
          )}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title={l('安全回收清单与向量压缩', 'Safe Reclaim Checklist & Compaction')}
        description={l(
          '先运行干跑预览确认释放空间与跳过项，再一键安全回收；全程严守 ADR-0003，绝不触碰已暂停文献。',
          'Preview reclaimable space with a dry run before applying safe reclaim. ADR-0003 protection ensures paused papers are never touched.',
        )}
        badge={
          <span className="inline-flex items-center gap-1 rounded-[var(--pq-radius-sm)] bg-[var(--pq-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-success)]">
            <CheckCircle2 className="h-3 w-3" strokeWidth={2} />
            {l('ADR-0003 保护', 'ADR-0003 Protected')}
          </span>
        }
      >
        <SettingsRow>
          <div className="space-y-2">
            {checklistItems.map((item) => {
              const checkboxId = `pq-storage-reclaim-${item.key}`;
              return (
                <div
                  key={item.key}
                  className="flex items-start gap-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5"
                >
                  <input
                    id={checkboxId}
                    type="checkbox"
                    checked={checklist[item.key]}
                    disabled={isBusy}
                    onChange={() => handleToggleChecklist(item.key)}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded accent-[var(--pq-accent)]"
                  />
                  <label htmlFor={checkboxId} className="min-w-0 flex-1 cursor-pointer">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-medium text-[var(--pq-text)]">
                        {item.label}
                      </span>
                      {item.meta ? (
                        <span className="font-mono text-[11px] text-[var(--pq-text-muted)]">
                          {item.meta}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
                      {item.description}
                    </div>
                  </label>
                </div>
              );
            })}

            {checklist.compactRag ? (
              <div className="flex items-center gap-2.5 pl-7 pt-0.5 text-xs text-[var(--pq-text-muted)]">
                <input
                  id="pq-storage-reclaim-force-compact"
                  type="checkbox"
                  checked={checklist.forceCompact}
                  disabled={isBusy}
                  onChange={() => {
                    setChecklist((current) => ({
                      ...current,
                      forceCompact: !current.forceCompact,
                    }));
                    setReclaimReport(null);
                  }}
                  className="h-3.5 w-3.5 shrink-0 rounded accent-[var(--pq-accent)]"
                />
                <label htmlFor="pq-storage-reclaim-force-compact" className="cursor-pointer">
                  {l(
                    '强制重排向量表（即使稀疏空洞率低于 20% 也执行压实）',
                    'Force vector table repack (compact even when sparse-hole ratio is below 20%)',
                  )}
                </label>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="md"
              variant="secondary"
              disabled={!hasSelectedReclaimAction || isBusy}
              onClick={() => void handleDryRunPreview()}
            >
              {busyAction === 'preview' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
              ) : (
                <ScanText className="h-3.5 w-3.5" strokeWidth={1.8} />
              )}
              {l('干跑预览', 'Dry-Run Preview')}
            </Button>
            <Button
              size="md"
              variant="primary"
              disabled={!hasSelectedReclaimAction || isBusy}
              onClick={() => void handleExecuteSafeReclaim()}
            >
              {busyAction === 'reclaim' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
              ) : (
                <Wrench className="h-3.5 w-3.5" strokeWidth={1.8} />
              )}
              {l('一键安全回收', 'One-Click Safe Reclaim')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!audit?.rag.available || isBusy}
              onClick={() => void handleCompactVectorsNow()}
            >
              {busyAction === 'compact' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
              ) : (
                <Database className="h-3.5 w-3.5" strokeWidth={1.8} />
              )}
              {l('仅压缩向量库', 'Compact Vectors Now')}
            </Button>
          </div>

          {reclaimReport ? (
            <div
              role="status"
              data-testid="storage-reclaim-report"
              className="space-y-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[var(--pq-text)]">
                  {reclaimReport.dryRun
                    ? l('干跑预览结果（未修改任何文件）', 'Dry-Run Preview Result (No files modified)')
                    : l('安全回收执行结果', 'Safe Reclaim Execution Result')}
                </span>
                <span className="font-mono font-semibold text-[var(--pq-accent)]">
                  {reclaimReport.dryRun
                    ? l(
                        `预计可释放 ${formatFileSize(reclaimReport.totalReclaimableBytes)}`,
                        `Est. reclaimable ${formatFileSize(reclaimReport.totalReclaimableBytes)}`,
                      )
                    : l(
                        `已释放 ${formatFileSize(reclaimReport.totalFreedBytes)}`,
                        `Freed ${formatFileSize(reclaimReport.totalFreedBytes)}`,
                      )}
                </span>
              </div>
              <div className="text-[11px] text-[var(--pq-success)]">
                {l(
                  `ADR-0003 核验：已保护 ${reclaimReport.pausedProtection.pausedPaperCount} 篇暂停文献（跳过 ${reclaimReport.pausedProtection.skippedPausedPapers} 篇）`,
                  `ADR-0003 verified: ${reclaimReport.pausedProtection.pausedPaperCount} paused paper(s) protected (${reclaimReport.pausedProtection.skippedPausedPapers} skipped)`,
                )}
              </div>
              {activeReportEntries.length > 0 ? (
                <ul className="space-y-1 border-t border-[var(--pq-border-soft)] pt-2">
                  {activeReportEntries.map(([key, outcome]) => (
                    <li key={key} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="text-[var(--pq-text)]">{actionLabel(key, l)}</span>
                      <span className="font-mono text-[var(--pq-text-muted)]">
                        {outcome.skipped
                          ? l(`跳过（${outcome.reason || '无需处理'}）`, `Skipped (${outcome.reason || 'not needed'})`)
                          : reclaimReport.dryRun
                            ? l(
                                `${outcome.itemCount} 项 · ${formatFileSize(outcome.reclaimableBytes)}`,
                                `${outcome.itemCount} items · ${formatFileSize(outcome.reclaimableBytes)}`,
                              )
                            : l(
                                `${outcome.itemCount} 项 · 释放 ${formatFileSize(outcome.freedBytes)}`,
                                `${outcome.itemCount} items · freed ${formatFileSize(outcome.freedBytes)}`,
                              )}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {reclaimReport.errors.length > 0 ? (
                <div role="alert" className="border-t border-[var(--pq-border-soft)] pt-2 text-[11px] text-[var(--pq-danger)]">
                  {reclaimReport.errors.join('；')}
                </div>
              ) : null}
            </div>
          ) : null}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title={l('可选向量标量量化（int8）', 'Optional Vector Quantization (int8)')}
        description={l(
          '默认保持 float32 零强制重嵌（D1）。如需进一步缩减向量库体积约 4×，可手动预览并执行离线 int8 标量量化。',
          'float32 stays the default with zero forced re-embedding (D1). Optionally preview and run offline int8 scalar quantization to shrink vectors ~4x.',
        )}
      >
        <SettingsRow>
          {audit ? (
            <div className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-3">
                <BreakdownItem
                  label={l('当前精度模式', 'Current Quantization')}
                  value={formatQuantizationLabel(audit.rag.vectorInfo.quantization, l)}
                />
                <BreakdownItem
                  label={l('向量维度', 'Vector Dimensions')}
                  value={
                    audit.rag.vectorInfo.dimensions.length > 0
                      ? audit.rag.vectorInfo.dimensions.join(', ')
                      : l('无', 'None')
                  }
                  meta={
                    audit.rag.vectorInfo.primaryDimension
                      ? l(
                          `主维度 ${audit.rag.vectorInfo.primaryDimension}`,
                          `Primary ${audit.rag.vectorInfo.primaryDimension}`,
                        )
                      : undefined
                  }
                />
                <BreakdownItem
                  label={l('预计 int8 额外节省', 'Est. int8 Savings')}
                  value={formatFileSize(audit.rag.vectorInfo.estimatedInt8SavingsBytes)}
                  meta={l('离线转换，不调用 Embedding API', 'Offline transform, zero API cost')}
                />
              </div>

              <div className="flex items-start gap-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-info)_28%,transparent)] bg-[var(--pq-info-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-info)]">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                <span>
                  {l(
                    '此功能为高级可选压缩开关：不会自动改变现有 float32 默认配置；新配置 Embedding 模型时也可在“AI 模型”中手动将维度设为 1024 或 2048。',
                    'This is an opt-in advanced compression control. Your default float32 setup is never changed automatically; for new indexing you can also set Dimensions to 1024 or 2048 under AI Models.',
                  )}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={
                    isBusy
                    || !audit.rag.available
                    || !audit.rag.vectorInfo.int8Supported
                    || audit.rag.vectorInfo.quantization === 'int8'
                    || audit.rag.vectorInfo.quantization === 'none'
                  }
                  onClick={() => void handlePreviewQuantizeInt8()}
                >
                  {busyAction === 'quantize-preview' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
                  ) : (
                    <ScanText className="h-3.5 w-3.5" strokeWidth={1.8} />
                  )}
                  {l('预演 int8 量化', 'Preview int8 Migration')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={
                    isBusy
                    || !audit.rag.available
                    || !audit.rag.vectorInfo.int8Supported
                    || audit.rag.vectorInfo.quantization === 'int8'
                    || audit.rag.vectorInfo.quantization === 'none'
                  }
                  onClick={() => void handleMigrateQuantizeInt8()}
                >
                  {busyAction === 'quantize' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
                  ) : (
                    <Wrench className="h-3.5 w-3.5" strokeWidth={1.8} />
                  )}
                  {audit.rag.vectorInfo.quantization === 'int8'
                    ? l('已完成 int8 量化', 'Already Quantized (int8)')
                    : l('迁移向量至 int8', 'Migrate Vectors to int8')}
                </Button>
              </div>

              {quantizeReport ? (
                <div
                  role="status"
                  data-testid="storage-quantize-report"
                  className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs text-[var(--pq-text-muted)]"
                >
                  {quantizeReport.dryRun
                    ? l(
                        `int8 预演：预计可回收 ${formatFileSize(quantizeReport.totalReclaimableBytes)}（涉及 ${quantizeReport.actions?.quantizeInt8?.itemCount ?? 0} 项）。`,
                        `int8 preview: estimated ${formatFileSize(quantizeReport.totalReclaimableBytes)} reclaimable (${quantizeReport.actions?.quantizeInt8?.itemCount ?? 0} item(s)).`,
                      )
                    : l(
                        `int8 迁移结果：已释放 ${formatFileSize(quantizeReport.totalFreedBytes)}（处理 ${quantizeReport.actions?.quantizeInt8?.itemCount ?? 0} 项）。`,
                        `int8 migration result: freed ${formatFileSize(quantizeReport.totalFreedBytes)} (${quantizeReport.actions?.quantizeInt8?.itemCount ?? 0} item(s)).`,
                      )}
                </div>
              ) : null}
            </div>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
