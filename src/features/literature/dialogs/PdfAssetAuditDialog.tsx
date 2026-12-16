import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import {
  applyLibraryPdfAssetNames,
  rollbackLibraryPdfAssetOperation,
} from '../../../services/library';
import type {
  PdfAssetInventoryReport,
  PdfAssetNameOperation,
  PdfAssetNamePlan,
  PdfAssetOperationSummary,
  PdfAssetRenameApplyResult,
  PdfAssetRollbackResult,
} from '../../../types/library';
import { confirmAction } from '../../../ui/confirmHost';
import { Dialog } from '../../../ui/dialog';
import { toast } from '../../../ui/toast';
import { getFileNameFromPath } from '../../../utils/text';
import { emitNativePapersRenamed } from '../libraryEvents';
import {
  computeSelectAllState,
  findInterruptedOperation,
  findLatestUndoableOperation,
  getDefaultSelectedAttachmentIds,
  getOperationStatusDisplay,
  getRenameItemStateDisplay,
  isRenameableOperation,
  isRollbackResult,
} from '../pdfFilenameNormalizeUi';

interface PdfAssetAuditDialogProps {
  open: boolean;
  loading: boolean;
  error: string;
  inventory: PdfAssetInventoryReport | null;
  namePlan: PdfAssetNamePlan | null;
  operations?: PdfAssetOperationSummary[];
  duplicateAttachmentIds: ReadonlySet<string>;
  onRefresh?: () => Promise<void> | void;
  onClose: () => void;
}

type AuditBusy = 'apply' | 'rollback' | 'recovery' | null;
type AuditResult = PdfAssetRenameApplyResult | PdfAssetRollbackResult;

function toneBadgeClass(tone: string): string {
  switch (tone) {
    case 'accent':
      return 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]';
    case 'warning':
      return 'border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]';
    case 'muted':
    default:
      return 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]';
  }
}

/** PDF 存储体检与文件名校规范化治理：核查完整性、勾选执行并可一键撤销。 */
export default function PdfAssetAuditDialog({
  open,
  loading,
  error,
  inventory,
  namePlan,
  operations = [],
  duplicateAttachmentIds,
  onRefresh,
  onClose,
}: PdfAssetAuditDialogProps) {
  const l = useLocaleText();
  const [onlyRenameable, setOnlyRenameable] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<AuditBusy>(null);
  const [actionError, setActionError] = useState('');
  const [result, setResult] = useState<AuditResult | null>(null);

  const planOperations = useMemo<PdfAssetNameOperation[]>(
    () => namePlan?.operations ?? [],
    [namePlan],
  );
  const operationByAttachmentId = useMemo(() => {
    const map = new Map<string, PdfAssetNameOperation>();
    for (const operation of planOperations) {
      map.set(operation.attachmentId, operation);
    }
    return map;
  }, [planOperations]);
  const renameableIdSet = useMemo(
    () => new Set(planOperations.filter(isRenameableOperation).map((operation) => operation.attachmentId)),
    [planOperations],
  );
  const renameableOperations = useMemo(
    () => planOperations.filter(isRenameableOperation),
    [planOperations],
  );
  const selectAllState = useMemo(
    () => computeSelectAllState(planOperations, selectedIds),
    [planOperations, selectedIds],
  );
  const selectedRenameableIds = useMemo(
    () => [...selectedIds].filter((id) => renameableIdSet.has(id)),
    [renameableIdSet, selectedIds],
  );
  const interruptedOperation = useMemo(
    () => findInterruptedOperation(operations),
    [operations],
  );
  const latestUndoableOperation = useMemo(
    () => findLatestUndoableOperation(operations),
    [operations],
  );

  useEffect(() => {
    if (!open) {
      setActionError('');
      setResult(null);
      setBusy(null);
      return;
    }
    setSelectedIds(new Set(getDefaultSelectedAttachmentIds(planOperations)));
  }, [open, namePlan, planOperations]);

  const filteredEntries = useMemo(() => {
    const entries = inventory?.entries ?? [];
    if (!onlyRenameable) return entries;
    return entries.filter((entry) => {
      const proposed = operationByAttachmentId.get(entry.attachmentId);
      return Boolean(proposed && isRenameableOperation(proposed));
    });
  }, [inventory, onlyRenameable, operationByAttachmentId]);

  const busyNow = busy !== null;

  const handleToggleRow = (attachmentId: string, checked: boolean) => {
    if (busyNow || !renameableIdSet.has(attachmentId)) return;
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(attachmentId);
      else next.delete(attachmentId);
      return next;
    });
  };

  const handleToggleAll = () => {
    if (busyNow || renameableIdSet.size === 0) return;
    setSelectedIds((current) => {
      if (computeSelectAllState(planOperations, current) === 'all') {
        return new Set();
      }
      return new Set(renameableIdSet);
    });
  };

  const handleApply = async () => {
    if (busyNow || loading || !namePlan?.planHash || selectedRenameableIds.length === 0) return;
    setBusy('apply');
    setActionError('');
    try {
      const nextResult = await applyLibraryPdfAssetNames({
        planHash: namePlan.planHash,
        attachmentIds: selectedRenameableIds,
      });
      emitNativePapersRenamed(nextResult.updatedPapers, nextResult.pathMap);
      setResult(nextResult);
      const message = nextResult.failedCount > 0 || nextResult.skippedCount > 0
        ? l(
            `已规范化 ${nextResult.renamedCount} 个 PDF，跳过 ${nextResult.skippedCount} 项，失败 ${nextResult.failedCount} 项`,
            `Normalized ${nextResult.renamedCount} PDF(s), skipped ${nextResult.skippedCount}, failed ${nextResult.failedCount}`,
          )
        : l(
            `已规范化 ${nextResult.renamedCount} 个 PDF 文件名`,
            `Normalized ${nextResult.renamedCount} PDF filename(s)`,
          );
      toast({
        tone: nextResult.failedCount > 0 || nextResult.skippedCount > 0 ? 'info' : 'success',
        message,
      });
      try {
        await onRefresh?.();
      } catch {
        // Refresh failures surface through the audit hook error state.
      }
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : String(nextError);
      setActionError(message);
      toast({
        tone: 'error',
        message: l(`执行规范化失败：${message}`, `Failed to normalize filenames: ${message}`),
      });
    } finally {
      setBusy(null);
    }
  };

  const handleRollback = async (operationId: string, mode: 'rollback' | 'recovery') => {
    if (busyNow) return;
    if (mode === 'rollback') {
      const confirmed = await confirmAction({
        title: l('撤销上次 PDF 文件名整理？', 'Undo the last PDF filename normalization?'),
        description: l(
          '将把该批次已改名的附件恢复为整理前的文件名，不会覆盖被占用的目标路径。',
          'Renamed attachments in this batch will be restored to their previous filenames; occupied targets are not overwritten.',
        ),
        confirmLabel: l('撤销整理', 'Undo Normalization'),
        cancelLabel: l('取消', 'Cancel'),
        danger: true,
      });
      if (!confirmed) return;
    }
    setBusy(mode);
    setActionError('');
    try {
      const nextResult = await rollbackLibraryPdfAssetOperation({ operationId });
      emitNativePapersRenamed(nextResult.updatedPapers, nextResult.pathMap);
      setResult(nextResult);
      const message = nextResult.conflictCount > 0 || nextResult.failedCount > 0
        ? l(
            `已撤销 ${nextResult.rolledBackCount} 项，冲突 ${nextResult.conflictCount} 项，失败 ${nextResult.failedCount} 项`,
            `Rolled back ${nextResult.rolledBackCount}, ${nextResult.conflictCount} conflicts, ${nextResult.failedCount} failed`,
          )
        : l(
            `已撤销 ${nextResult.rolledBackCount} 个文件改名`,
            `Rolled back ${nextResult.rolledBackCount} rename(s)`,
          );
      toast({
        tone: nextResult.conflictCount > 0 || nextResult.failedCount > 0 ? 'info' : 'success',
        message,
      });
      try {
        await onRefresh?.();
      } catch {
        // Refresh failures surface through the audit hook error state.
      }
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : String(nextError);
      setActionError(message);
      toast({
        tone: 'error',
        message: l(`撤销整理失败：${message}`, `Failed to undo normalization: ${message}`),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busyNow) onClose();
      }}
      size="xl"
      dismissOnBackdrop={!busyNow}
      labelledBy="pdf-asset-audit-title"
      className="max-h-[90vh]"
    >
      <div className="flex items-start justify-between gap-3 border-b border-[var(--pq-border)] px-5 py-4">
        <div className="min-w-0">
          <h2 id="pdf-asset-audit-title" className="text-base font-semibold">
            {l('PDF 存储体检', 'PDF storage audit')}
          </h2>
          <p className="mt-1 text-xs leading-5 text-[var(--pq-text-muted)]">
            {l(
              '核查已登记附件的完整性，并可对受管 PDF 执行规范化改名与一键撤销；不会删除文件或改写 PDF 内容。',
              'Check registered attachment integrity, normalize managed PDF filenames, and undo batches; files are never deleted or rewritten.',
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            if (!busyNow) onClose();
          }}
          disabled={busyNow}
          className="pq-icon-button h-8 w-8 shrink-0 disabled:opacity-50"
          aria-label={l('关闭', 'Close')}
        >
          <X className="h-4 w-4" strokeWidth={1.9} />
        </button>
      </div>
      <div className="max-h-[calc(90vh-160px)] overflow-auto px-5 py-4">
        {loading ? (
          <div className="py-10 text-center text-sm text-[var(--pq-text-muted)]">
            {l('正在核验已登记的 PDF…', 'Verifying registered PDFs…')}
          </div>
        ) : error ? (
          <div role="alert" className="rounded border border-[var(--pq-danger)]/30 bg-[var(--pq-error-bg)] p-3 text-sm text-[var(--pq-danger)]">{error}</div>
        ) : inventory && namePlan ? (
          <>
            <dl className="grid grid-cols-2 gap-x-5 gap-y-3 border-b border-[var(--pq-border)] pb-4 text-sm sm:grid-cols-4">
              <div><dt className="text-xs text-[var(--pq-text-muted)]">{l('附件', 'Attachments')}</dt><dd className="mt-1 font-medium">{inventory.attachmentCount}</dd></div>
              <div><dt className="text-xs text-[var(--pq-text-muted)]">{l('已核验 / 唯一内容', 'Verified / unique')}</dt><dd className="mt-1 font-medium">{inventory.verifiedCount} / {inventory.uniqueVerifiedAssetCount}</dd></div>
              <div><dt className="text-xs text-[var(--pq-text-muted)]">{l('准确重复组', 'Exact duplicate groups')}</dt><dd className="mt-1 font-medium">{inventory.duplicateGroups.length}</dd></div>
              <div><dt className="text-xs text-[var(--pq-text-muted)]">{l('缺失 / 不可读 / hash 不符', 'Missing / unreadable / hash mismatch')}</dt><dd className="mt-1 font-medium">{inventory.missingCount} / {inventory.unreadableCount} / {inventory.hashMismatchCount}</dd></div>
            </dl>

            {interruptedOperation ? (
              <div
                role="alert"
                className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2.5 text-xs text-[var(--pq-danger)]"
              >
                <span className="min-w-0 flex-1 leading-5">
                  {l(
                    `检测到上次中断的改名批次（${interruptedOperation.operationId}，计划 ${interruptedOperation.plannedCount} 项，已改名 ${interruptedOperation.renamedCount} 项${interruptedOperation.hasPendingTempFiles ? '，存在残留临时文件' : ''}）。`,
                    `An interrupted rename batch was detected (${interruptedOperation.operationId}, ${interruptedOperation.plannedCount} planned, ${interruptedOperation.renamedCount} renamed${interruptedOperation.hasPendingTempFiles ? ', temporary files remain' : ''}).`,
                  )}
                </span>
                <button
                  type="button"
                  disabled={busyNow}
                  onClick={() => void handleRollback(interruptedOperation.operationId, 'recovery')}
                  className="pq-button px-2.5 py-1 text-xs disabled:opacity-50"
                >
                  {busy === 'recovery'
                    ? l('正在恢复…', 'Recovering…')
                    : l('恢复/撤销中断批次', 'Recover / Undo Interrupted Batch')}
                </button>
              </div>
            ) : null}

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-1.5 text-xs text-[var(--pq-text)]">
                <input
                  type="checkbox"
                  checked={onlyRenameable}
                  disabled={busyNow}
                  onChange={(event) => setOnlyRenameable(event.target.checked)}
                  className="accent-[var(--pq-accent)]"
                />
                {l('仅显示可改名', 'Renameable only')}
              </label>
              {latestUndoableOperation ? (
                <button
                  type="button"
                  disabled={busyNow}
                  onClick={() => void handleRollback(latestUndoableOperation.operationId, 'rollback')}
                  className="pq-button px-2.5 py-1.5 text-xs disabled:opacity-50"
                >
                  {busy === 'rollback'
                    ? l('正在撤销…', 'Undoing…')
                    : l(
                        `撤销上次整理（${new Date(latestUndoableOperation.updatedAt || latestUndoableOperation.createdAt).toLocaleString()} · ${latestUndoableOperation.renamedCount} 个文件）`,
                        `Undo last normalization (${new Date(latestUndoableOperation.updatedAt || latestUndoableOperation.createdAt).toLocaleString()} · ${latestUndoableOperation.renamedCount} file(s))`,
                      )}
                </button>
              ) : null}
              <button
                type="button"
                disabled={busyNow || !namePlan.planHash || selectedRenameableIds.length === 0}
                onClick={() => void handleApply()}
                className="pq-button-primary px-3 py-1.5 text-xs disabled:opacity-50"
              >
                {busy === 'apply'
                  ? l('正在规范化…', 'Normalizing…')
                  : l(`执行规范化 (${selectedRenameableIds.length} 项)`, `Normalize (${selectedRenameableIds.length})`)}
              </button>
              <span className="text-xs text-[var(--pq-text-muted)]">
                {l(
                  `已选 ${selectedRenameableIds.length} / ${renameableOperations.length} · 可管理路径的命名预览 ${namePlan.renameCount} · 外链或未知归属 ${namePlan.externalCount}`,
                  `${selectedRenameableIds.length} / ${renameableOperations.length} selected · managed naming preview ${namePlan.renameCount} · external or unknown ownership ${namePlan.externalCount}`,
                )}
              </span>
            </div>

            {actionError ? (
              <div role="alert" className="mt-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-danger)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs text-[var(--pq-danger)]">
                {actionError}
              </div>
            ) : null}

            {result ? <AuditResultSummary result={result} l={l} /> : null}

            <div className="mt-3 overflow-x-auto border-y border-[var(--pq-border)]">
              <table className="w-full min-w-[820px] table-fixed text-left text-xs">
                <colgroup>
                  <col className="w-9" />
                  <col className="w-[21%]" />
                  <col className="w-[27%]" />
                  <col className="w-[28%]" />
                  <col className="w-[24%]" />
                </colgroup>
                <thead className="sticky top-0 bg-[var(--pq-bg-primary)] text-[var(--pq-text-muted)]">
                  <tr>
                    <th className="px-2 py-2 font-medium">
                      <input
                        type="checkbox"
                        checked={selectAllState === 'all'}
                        disabled={busyNow || renameableOperations.length === 0}
                        ref={(element) => {
                          if (element) element.indeterminate = selectAllState === 'partial';
                        }}
                        onChange={handleToggleAll}
                        aria-label={l('全选可改名的 PDF', 'Select all renameable PDFs')}
                        className="accent-[var(--pq-accent)]"
                      />
                    </th>
                    <th className="px-2 py-2 font-medium">{l('文献 / 角色', 'Paper / role')}</th>
                    <th className="px-2 py-2 font-medium">{l('当前文件', 'Current file')}</th>
                    <th className="px-2 py-2 font-medium">{l('规范化后文件名', 'Normalized filename')}</th>
                    <th className="px-2 py-2 font-medium">{l('核验 / 归属 / 状态', 'Verification / ownership / status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEntries.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-2 py-8 text-center text-xs text-[var(--pq-text-muted)]">
                        {onlyRenameable
                          ? l('当前没有可改名的受管 PDF。', 'No renameable managed PDFs right now.')
                          : l('没有已登记的 PDF 附件。', 'No registered PDF attachments.')}
                      </td>
                    </tr>
                  ) : null}
                  {filteredEntries.map((entry) => {
                    const proposed = operationByAttachmentId.get(entry.attachmentId);
                    const renameable = Boolean(proposed && isRenameableOperation(proposed));
                    const isExactDuplicate = duplicateAttachmentIds.has(entry.attachmentId);
                    const status = entry.status === 'verified'
                      ? l('已核验', 'Verified')
                      : entry.status === 'missing'
                        ? l('缺失', 'Missing')
                        : entry.status === 'hash-mismatch'
                          ? l('hash 不符', 'Hash mismatch')
                          : l('不可读', 'Unreadable');
                    const operationStatus = proposed ? getOperationStatusDisplay(proposed) : null;
                    return (
                      <tr key={entry.attachmentId} className="border-t border-[var(--pq-border-subtle)] align-top">
                        <td className="px-2 py-2">
                          <input
                            type="checkbox"
                            checked={renameable && selectedIds.has(entry.attachmentId)}
                            disabled={busyNow || !renameable}
                            onChange={(event) => handleToggleRow(entry.attachmentId, event.target.checked)}
                            aria-label={l(
                              `选择 ${entry.paperTitle}（${entry.role === 'translated' ? '译版' : '原版'}）`,
                              `Select ${entry.paperTitle} (${entry.role === 'translated' ? 'translated' : 'original'})`,
                            )}
                            title={proposed ? l(operationStatus!.detailZh, operationStatus!.detailEn) : undefined}
                            className="accent-[var(--pq-accent)]"
                          />
                        </td>
                        <td className="px-2 py-2">
                          <div className="truncate font-medium" title={entry.paperTitle}>{entry.paperTitle}</div>
                          <div className="mt-1 text-[var(--pq-text-muted)]">
                            {proposed?.role === 'translated'
                              ? l(
                                  `译版${proposed.language ? ` · ${proposed.language}` : ''}`,
                                  `Translated${proposed.language ? ` · ${proposed.language}` : ''}`,
                                )
                              : entry.role === 'translated' || entry.role === 'translated-pdf'
                                ? l('译版', 'Translated')
                                : l('原版', 'Original')}
                          </div>
                        </td>
                        <td className="px-2 py-2">
                          <div className="truncate" title={entry.path}>{getFileNameFromPath(entry.path)}</div>
                          <div className="mt-1 truncate text-[var(--pq-text-muted)]" title={entry.path}>
                            {entry.path}
                          </div>
                          <div className="mt-1 text-[var(--pq-text-muted)]">{entry.byteLength == null ? '—' : `${entry.byteLength.toLocaleString()} B`}</div>
                        </td>
                        <td className="px-2 py-2">
                          {proposed ? (
                            <>
                              <div
                                className={[
                                  'truncate font-mono',
                                  renameable ? 'font-semibold text-[var(--pq-accent)]' : 'text-[var(--pq-text-muted)]',
                                ].join(' ')}
                                title={proposed.proposedPath}
                              >
                                {getFileNameFromPath(proposed.proposedPath)}
                              </div>
                              {proposed.hasSiblingJson ? (
                                <span
                                  className="mt-1 inline-block rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] px-1.5 py-0.5 text-[11px] text-[var(--pq-warning)]"
                                  title={l(
                                    '检测到同目录旁挂 JSON，改名后将优先使用 MinerU 缓存',
                                    'Sibling JSON detected in the same folder; MinerU cache will be preferred after renaming',
                                  )}
                                >
                                  {l('检测到同目录旁挂 JSON', 'Sibling JSON detected')}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <div className="text-[var(--pq-text-muted)]">—</div>
                          )}
                        </td>
                        <td className="px-2 py-2">
                          <div>{status}{isExactDuplicate ? ` · ${l('准确重复', 'Exact duplicate')}` : ''}</div>
                          <div className="mt-1 text-[var(--pq-text-muted)]">
                            {entry.ownership ? l('受管路径', 'Managed path') : l('外链 / 未知', 'External / unknown')}
                          </div>
                          {proposed && operationStatus ? (
                            <span
                              className={[
                                'mt-1 inline-flex items-center rounded-[var(--pq-radius-sm)] border px-1.5 py-0.5 text-[11px] font-medium',
                                toneBadgeClass(operationStatus.tone),
                              ].join(' ')}
                              title={proposed.reason || undefined}
                            >
                              {l(operationStatus.labelZh, operationStatus.labelEn)}
                            </span>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

function AuditResultSummary({
  result,
  l,
}: {
  result: AuditResult;
  l: <T>(zh: T, en: T) => T;
}) {
  const rollback = isRollbackResult(result);
  const problemItems = (result.items ?? []).filter((item) => (
    item.state === 'failed-locked' || item.state === 'failed' || item.state === 'rollback-conflict'
  ));
  return (
    <div
      role="status"
      aria-live="polite"
      className="mt-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold text-[var(--pq-text)]">
          {l('整理结果', 'Normalization result')}
        </span>
        {rollback ? (
          <>
            <span className="text-[var(--pq-success)]">
              {l(`已撤销 ${result.rolledBackCount} 项`, `${result.rolledBackCount} rolled back`)}
            </span>
            {result.conflictCount > 0 ? (
              <span className="text-[var(--pq-danger)]">
                {l(`冲突 ${result.conflictCount} 项`, `${result.conflictCount} conflicts`)}
              </span>
            ) : null}
            {result.failedCount > 0 ? (
              <span className="text-[var(--pq-danger)]">
                {l(`失败 ${result.failedCount} 项`, `${result.failedCount} failed`)}
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className="text-[var(--pq-success)]">
              {l(`已改名 ${result.renamedCount} 项`, `${result.renamedCount} renamed`)}
            </span>
            {result.skippedCount > 0 ? (
              <span className="text-[var(--pq-text-muted)]">
                {l(`跳过 ${result.skippedCount} 项`, `${result.skippedCount} skipped`)}
              </span>
            ) : null}
            {result.failedCount > 0 ? (
              <span className="text-[var(--pq-danger)]">
                {l(`失败 ${result.failedCount} 项`, `${result.failedCount} failed`)}
              </span>
            ) : null}
          </>
        )}
        <span className="font-mono text-[var(--pq-text-faint)]">{result.operationId}</span>
      </div>
      {problemItems.length > 0 ? (
        <ul className="mt-2 max-h-24 space-y-1 overflow-y-auto text-[var(--pq-text-muted)]">
          {problemItems.map((item) => {
            const stateInfo = getRenameItemStateDisplay(item.state);
            return (
              <li key={`${item.attachmentId}:${item.state}`} className="break-all leading-5">
                <span className="font-medium text-[var(--pq-danger)]">
                  {l(stateInfo.labelZh, stateInfo.labelEn)}
                </span>
                {' · '}
                {item.oldFileName || getFileNameFromPath(item.oldPath)}
                {' · '}
                {item.state === 'failed-locked'
                  ? l('文件正被外部程序占用，已跳过', 'File is locked by another program; skipped')
                  : item.state === 'rollback-conflict'
                    ? l('目标旧路径已被占用，无法回滚', 'Original path is occupied; cannot roll back')
                    : l('改名失败', 'Rename failed')}
                {item.error ? `（${item.error}）` : ''}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
