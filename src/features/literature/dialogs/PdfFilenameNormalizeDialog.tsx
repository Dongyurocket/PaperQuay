import { IconButton, Button } from '../../../ui/button';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import {
  applyLibraryPdfAssetNames,
  listLibraryPdfAssetOperations,
  previewLibraryPdfAssetNames,
  rollbackLibraryPdfAssetOperation,
} from '../../../services/library';
import type {
  LibrarySettings,
  PdfAssetNameOperation,
  PdfAssetNamePlan,
  PdfAssetNamePlanRequest,
  PdfAssetOperationSummary,
  PdfAssetRenameApplyResult,
  PdfAssetRollbackResult,
  PdfNamingConfig,
} from '../../../types/library';
import { getFileNameFromPath } from '../../../utils/text';
import { confirmAction } from '../../../ui/confirmHost';
import { Dialog } from '../../../ui/dialog';
import { toast } from '../../../ui/toast';
import {
  LIBRARY_SETTINGS_UPDATED_EVENT,
  emitNativePapersRenamed,
} from '../libraryEvents';
import {
  buildPdfNamingSyncScope,
  filterPlanOperations,
  findInterruptedOperation,
  findLatestUndoableOperation,
  getDefaultSelectedAttachmentIds,
  getOperationStatusDisplay,
  getRenameableAttachmentIds,
  getRenameItemStateDisplay,
  isRenameableOperation,
  isRollbackResult,
  PDF_PLAN_FILTER_TABS,
  resolvePdfNamingSyncPolicy,
  shouldRunPdfNamingSync,
  summarizePlanOperations,
  type PdfNamingSyncEventKind,
  type PdfNamingSyncPrompt,
  type PdfPlanFilterTab,
} from '../pdfFilenameNormalizeUi';

export interface PdfNormalizeDialogRequest {
  title?: string;
  scope?: PdfAssetNamePlanRequest;
  overrideConfig?: Partial<PdfNamingConfig>;
}

export interface PdfFilenameNormalizeDialogProps {
  open: boolean;
  title?: string;
  scope?: PdfAssetNamePlanRequest;
  overrideConfig?: Partial<PdfNamingConfig>;
  onClose: () => void;
  onApplied?: (result: PdfAssetRenameApplyResult | PdfAssetRollbackResult) => void | Promise<void>;
}

type DialogResult = PdfAssetRenameApplyResult | PdfAssetRollbackResult;
type OperationBusy = 'apply' | 'rollback' | 'recovery' | null;

function filterTabLabel(tab: PdfPlanFilterTab, l: <T>(zh: T, en: T) => T): string {
  switch (tab) {
    case 'renameable':
      return l('仅可改名', 'Renameable');
    case 'original':
      return l('仅原版', 'Original only');
    case 'translated':
      return l('仅译版', 'Translated only');
    case 'skipped':
      return l('跳过与阻塞', 'Skipped & blocked');
    case 'all':
    default:
      return l('全部', 'All');
  }
}

function statusBadgeClass(tone: string): string {
  switch (tone) {
    case 'accent':
      return 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]';
    case 'success':
      return 'border-[color-mix(in_srgb,var(--pq-success)_32%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]';
    case 'danger':
      return 'border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]';
    case 'warning':
      return 'border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]';
    case 'muted':
    default:
      return 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]';
  }
}

export function PdfRenameResultSummary({ result }: { result: DialogResult }) {
  const l = useLocaleText();
  const rollback = isRollbackResult(result);
  const statusLabel = rollback
    ? result.status === 'rolled-back'
      ? l('已撤销', 'Rolled back')
      : result.status === 'partial'
        ? l('部分撤销', 'Partially rolled back')
        : l('撤销失败', 'Rollback failed')
    : result.status === 'completed'
      ? l('规范化完成', 'Normalization completed')
      : result.status === 'partial'
        ? l('部分完成', 'Partially completed')
        : result.status === 'noop'
          ? l('无需变更', 'No changes needed')
          : l('规范化失败', 'Normalization failed');
  const allItems = result.items ?? [];
  const problemItems = allItems.filter((item) => (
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
          {l('整理结果', 'Normalization result')} · {statusLabel}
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
      </div>
      {problemItems.length > 0 ? (
        <ul className="mt-2 max-h-24 space-y-1 overflow-y-auto text-[var(--pq-text-muted)]">
          {problemItems.map((item) => {
            const stateInfo = getRenameItemStateDisplay(item.state);
            const lockHint = item.state === 'failed-locked'
              ? l('文件正被外部程序占用，已跳过', 'File is locked by another program; skipped')
              : item.state === 'rollback-conflict'
                ? l('目标旧路径已被占用，无法回滚', 'Original path is occupied; cannot roll back')
                : l('改名失败', 'Rename failed');
            return (
              <li key={`${item.attachmentId}:${item.state}`} className="break-all leading-5">
                <span className="font-medium text-[var(--pq-danger)]">
                  {l(stateInfo.labelZh, stateInfo.labelEn)}
                </span>
                {' · '}
                {item.oldFileName || getFileNameFromPath(item.oldPath)}
                {item.newFileName ? ` → ${item.newFileName}` : ''}
                {' · '}
                {lockHint}
                {item.error ? `（${item.error}）` : ''}
                {item.reason ? `（${item.reason}）` : ''}
              </li>
            );
          })}
        </ul>
      ) : null}
      {allItems.length > 0 ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-[var(--pq-accent)]">
            {l(`查看 ${allItems.length} 项明细`, `View ${allItems.length} item(s)`)}
          </summary>
          <ul className="mt-1.5 max-h-28 space-y-1 overflow-y-auto text-[var(--pq-text-muted)]">
            {allItems.map((item) => {
              const stateInfo = getRenameItemStateDisplay(item.state);
              return (
                <li key={`${item.attachmentId}:${item.state}`} className="break-all leading-5">
                  <span className="font-medium text-[var(--pq-text)]">
                    {l(stateInfo.labelZh, stateInfo.labelEn)}
                  </span>
                  {' · '}
                  {item.oldFileName || getFileNameFromPath(item.oldPath)}
                  {item.newFileName ? ` → ${item.newFileName}` : ''}
                  {item.state === 'failed-locked'
                    ? l(' · 文件被占用', ' · locked by another program')
                    : ''}
                  {item.error ? ` · ${item.error}` : ''}
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

export default function PdfFilenameNormalizeDialog(props: PdfFilenameNormalizeDialogProps) {
  return <NormalizeDialogContent key={JSON.stringify([props.open, props.scope])} {...props} />;
}

function NormalizeDialogContent({
  open,
  title,
  scope,
  overrideConfig,
  onClose,
  onApplied,
}: PdfFilenameNormalizeDialogProps) {
  const l = useLocaleText();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [plan, setPlan] = useState<PdfAssetNamePlan | null>(null);
  const [operations, setOperations] = useState<PdfAssetOperationSummary[]>([]);
  const [activeTab, setActiveTab] = useState<PdfPlanFilterTab>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [operationBusy, setOperationBusy] = useState<OperationBusy>(null);
  const [result, setResult] = useState<DialogResult | null>(null);

  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const singlePaper = scope?.paperIds?.length === 1;
  const scopeRef = useRef(scope);
  const overrideConfigRef = useRef(overrideConfig);
  const onAppliedRef = useRef(onApplied);
  const loadRequestRef = useRef(0);
  const busyRef = useRef(false);
  scopeRef.current = scope;
  overrideConfigRef.current = overrideConfig;
  onAppliedRef.current = onApplied;
  busyRef.current = operationBusy !== null;

  const scopeKey = JSON.stringify(scope ?? null);
  const overrideKey = JSON.stringify(overrideConfig ?? null);

  const fetchPlanAndOperations = useCallback(async (resetFeedback: boolean) => {
    if (!active.current) return;
    const requestId = ++loadRequestRef.current;
    setLoading(true);
    setError('');
    if (resetFeedback) {
      setActionError('');
      setResult(null);
    }
    try {
      const currentScope = scopeRef.current;
      const currentOverride = overrideConfigRef.current;
      const [nextPlan, nextOperations] = await Promise.all([
        previewLibraryPdfAssetNames({
          ...(currentScope ?? {}),
          ...(currentOverride ? { overrideConfig: currentOverride } : {}),
          detectSiblingJson: true,
        }),
        currentScope?.paperIds?.length === 1 ? [] : listLibraryPdfAssetOperations({ limit: 5 }),
      ]);
      if (requestId !== loadRequestRef.current) return;
      setPlan(nextPlan);
      setOperations(nextOperations);
      setSelectedIds(new Set(getDefaultSelectedAttachmentIds(nextPlan.operations ?? [])));
    } catch (nextError) {
      if (requestId !== loadRequestRef.current) return;
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    setActiveTab('all');
    void fetchPlanAndOperations(true);
    return () => {
      loadRequestRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scopeKey, overrideKey]);

  const planOperations = useMemo(() => plan?.operations ?? [], [plan]);
  const visibleOperations = useMemo(
    () => filterPlanOperations(planOperations, activeTab),
    [planOperations, activeTab],
  );
  const stats = useMemo(() => summarizePlanOperations(planOperations), [planOperations]);
  const visibleRenameableIds = useMemo(
    () => visibleOperations.filter(isRenameableOperation).map((op) => op.attachmentId),
    [visibleOperations],
  );
  const visibleSelectedCount = visibleRenameableIds.filter((id) => selectedIds.has(id)).length;
  const allVisibleSelected = visibleSelectedCount > 0 && visibleSelectedCount === visibleRenameableIds.length;
  const renameableIds = useMemo(
    () => new Set(planOperations.filter(isRenameableOperation).map((op) => op.attachmentId)),
    [planOperations],
  );
  const selectedRenameableCount = useMemo(() => {
    let count = 0;
    for (const id of selectedIds) {
      if (renameableIds.has(id)) count += 1;
    }
    return count;
  }, [renameableIds, selectedIds]);

  const busy = operationBusy !== null;
  const interruptedOperation = useMemo(() => findInterruptedOperation(operations), [operations]);
  const latestUndoableOperation = useMemo(
    () => findLatestUndoableOperation(operations),
    [operations],
  );

  const handleClose = useCallback(() => {
    if (busyRef.current) return;
    onClose();
  }, [onClose]);

  const toggleAttachment = (attachmentId: string, checked: boolean) => {
    if (busy || !renameableIds.has(attachmentId)) return;
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(attachmentId);
      else next.delete(attachmentId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (busy || loading || !visibleRenameableIds.length) return;
    setSelectedIds((current) => {
      const clear = visibleRenameableIds.every((id) => current.has(id));
      const next = new Set(current);
      for (const id of visibleRenameableIds) {
        if (clear) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const handleApply = async () => {
    if (busy || loading || !plan?.planHash || selectedRenameableCount === 0) return;
    setOperationBusy('apply');
    setActionError('');
    try {
      const attachmentIds = [...selectedIds].filter((id) => renameableIds.has(id));
      const nextResult = await applyLibraryPdfAssetNames({
        planHash: plan.planHash,
        attachmentIds,
        scope: scopeRef.current,
        overrideConfig: overrideConfigRef.current,
      });
      emitNativePapersRenamed(nextResult.updatedPapers, nextResult.pathMap);
      try {
        await onAppliedRef.current?.(nextResult);
      } catch {
        // The rename already succeeded; refresh failures surface through the library state.
      }
      if (!active.current) return;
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
      await fetchPlanAndOperations(false);
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : String(nextError);
      if (!active.current) return;
      setActionError(message);
      toast({
        tone: 'error',
        message: l(`执行规范化失败：${message}`, `Failed to normalize filenames: ${message}`),
      });
    } finally {
      setOperationBusy(null);
    }
  };

  const handleRollback = async (operationId: string, mode: 'rollback' | 'recovery') => {
    if (busy || singlePaper || !active.current) return;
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
      if (!confirmed || !active.current) return;
    }
    setOperationBusy(mode);
    setActionError('');
    try {
      const nextResult = await rollbackLibraryPdfAssetOperation({ operationId });
      emitNativePapersRenamed(nextResult.updatedPapers, nextResult.pathMap);
      try {
        await onAppliedRef.current?.(nextResult);
      } catch {
        // The rollback already succeeded; refresh failures surface through the library state.
      }
      if (!active.current) return;
      setResult(nextResult);
      const message = nextResult.conflictCount > 0 || nextResult.failedCount > 0
        ? l(
            `已撤销 ${nextResult.rolledBackCount} 项，冲突 ${nextResult.conflictCount} 项，失败 ${nextResult.failedCount} 项`,
            `Rolled back ${nextResult.rolledBackCount}, ${nextResult.conflictCount} conflicts, ${nextResult.failedCount} failed`,
          )
        : l(`已撤销 ${nextResult.rolledBackCount} 个文件改名`, `Rolled back ${nextResult.rolledBackCount} rename(s)`);
      toast({
        tone: nextResult.conflictCount > 0 || nextResult.failedCount > 0 ? 'info' : 'success',
        message,
      });
      await fetchPlanAndOperations(false);
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : String(nextError);
      if (!active.current) return;
      setActionError(message);
      toast({
        tone: 'error',
        message: l(`撤销整理失败：${message}`, `Failed to undo normalization: ${message}`),
      });
    } finally {
      setOperationBusy(null);
    }
  };

  const scopePaperCount = scope?.paperIds?.length ?? 0;
  const translatedOnly = Array.isArray(scope?.roles)
    && scope.roles.length === 1
    && scope.roles[0] === 'translated';
  const hasScopeHint = scopePaperCount > 0 || translatedOnly;

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      size="xl"
      dismissOnBackdrop={!busy}
      labelledBy="pdf-filename-normalize-title"
      describedBy="pdf-filename-normalize-description"
      className="max-h-[90vh]"
    >
      <div className="flex items-start justify-between gap-3 border-b border-[var(--pq-border)] px-5 py-4">
        <div className="min-w-0">
          <h2 id="pdf-filename-normalize-title" className="text-base font-semibold text-[var(--pq-text)]">
            {title || l('规范化 PDF 文件名', 'Normalize PDF Filenames')}
          </h2>
          <p id="pdf-filename-normalize-description" className="mt-1 text-xs leading-5 text-[var(--pq-text-muted)]">
            {l(
              '预览受管 PDF 的新文件名，然后勾选要改名的附件。',
              'Preview the new filenames, then select the attachments to rename.',
            )}
            {hasScopeHint ? (
              <span className="ml-1">
                {l(
                  `当前范围：${scopePaperCount > 0 ? `${scopePaperCount} 篇文献` : '全部文献'}${translatedOnly ? ' · 仅译版 PDF' : ''}。`,
                  `Scope: ${scopePaperCount > 0 ? `${scopePaperCount} paper(s)` : 'entire library'}${translatedOnly ? ' · translated PDFs only' : ''}.`,
                )}
              </span>
            ) : null}
          </p>
        </div>
        <IconButton size="sm" variant="ghost"
          onClick={handleClose}
          disabled={busy}
          aria-label={l('关闭', 'Close')}
          title={l('关闭', 'Close')} className="shrink-0"
        >
          <span aria-hidden="true" className="text-base leading-none">×</span>
        </IconButton>
      </div>

      <div className="max-h-[calc(90vh-176px)] overflow-y-auto px-5 py-4">
        {!plan && !error ? (
          <div className="py-10 text-center text-sm text-[var(--pq-text-muted)]">
            {l('正在生成文件名预览…', 'Preparing filename preview…')}
          </div>
        ) : error && !plan ? (
          <div role="alert" className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] p-3 text-sm text-[var(--pq-danger)]">
            {error}
          </div>
        ) : plan ? (
          <>
            {!singlePaper && interruptedOperation ? (
              <div
                role="alert"
                className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2.5 text-xs text-[var(--pq-danger)]"
              >
                <span className="min-w-0 flex-1 leading-5">
                  {l(
                    `检测到上次中断的改名批次（计划 ${interruptedOperation.plannedCount} 项，已改名 ${interruptedOperation.renamedCount} 项${interruptedOperation.hasPendingTempFiles ? '，存在残留临时文件' : ''}）。可以恢复/撤销该批次。`,
                    `An interrupted rename batch was detected (${interruptedOperation.plannedCount} planned, ${interruptedOperation.renamedCount} renamed${interruptedOperation.hasPendingTempFiles ? ', temporary files remain' : ''}). You can recover or undo it.`,
                  )}
                </span>
                <Button size="sm"
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRollback(interruptedOperation.operationId, 'recovery')} className="text-xs"
                >
                  {operationBusy === 'recovery'
                    ? l('正在恢复…', 'Recovering…')
                    : l('恢复/撤销中断批次', 'Recover / Undo Interrupted Batch')}
                </Button>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs text-[var(--pq-text-muted)]">
              <span className="font-medium text-[var(--pq-text)]">
                {l(`可改名 ${stats.renameable}`, `Renameable ${stats.renameable}`)}
              </span>
              <span>
                {l(
                  `原版 ${stats.renameableOriginal} / 译版 ${stats.renameableTranslated}`,
                  `Original ${stats.renameableOriginal} / Translated ${stats.renameableTranslated}`,
                )}
              </span>
              <span>{l(`已合规 ${stats.unchanged}`, `Unchanged ${stats.unchanged}`)}</span>
              <span>{l(`外部跳过 ${stats.external}`, `External skipped ${stats.external}`)}</span>
              <span>
                {l(
                  `缺失/阻塞/共享 ${stats.missing}/${stats.blocked}/${stats.shared}`,
                  `Missing/blocked/shared ${stats.missing}/${stats.blocked}/${stats.shared}`,
                )}
              </span>
              {stats.unauthorized > 0 ? (
                <span className="text-[var(--pq-warning)]">
                  {l(`未授权 ${stats.unauthorized}`, `Unauthorized ${stats.unauthorized}`)}
                </span>
              ) : null}
              {loading ? (
                <span className="text-[var(--pq-accent)]">
                  {l('正在刷新预览…', 'Refreshing preview…')}
                </span>
              ) : null}
            </div>

            {error ? (
              <div role="alert" className="mt-3 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs text-[var(--pq-danger)]">
                {error}
              </div>
            ) : null}

            {result ? <PdfRenameResultSummary result={result} /> : null}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div role="tablist" aria-label={l('筛选命名预览项', 'Filter naming preview items')} className="flex flex-wrap gap-1.5">
                {PDF_PLAN_FILTER_TABS.filter((tab) => tab !== 'skipped' || stats.total > 0).map((tab) => {
                  const selected = activeTab === tab;
                  const count = filterPlanOperations(planOperations, tab).length;
                  return (
                    <Button size="sm" variant="ghost"
                      key={tab}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      disabled={busy}
                      onClick={() => setActiveTab(tab)}
                      className={[
                        'rounded-[var(--pq-radius-sm)] border px-2.5 py-1 text-xs font-medium transition disabled:opacity-50',
                        selected
                          ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                          : 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)] hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)]',
                      ].join(' ')}
                    >
                      {filterTabLabel(tab, l)}
                      {' '}
                      <span className="tabular-nums">({count})</span>
                    </Button>
                  );
                })}
              </div>
              <span className="text-xs text-[var(--pq-text-muted)]">
                {l(`已选 ${selectedRenameableCount} / ${stats.renameable} 项`, `${selectedRenameableCount} / ${stats.renameable} selected`)}
              </span>
            </div>

            <div className="mt-3 max-h-[46vh] overflow-auto rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)]">
              {visibleOperations.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-[var(--pq-text-muted)]">
                  {l('当前筛选下没有匹配的 PDF 附件。', 'No PDF attachments match the current filter.')}
                </div>
              ) : (
                <table className="w-full min-w-[760px] table-fixed text-left text-xs">
                  <colgroup>
                    <col className="w-9" />
                    <col className="w-[22%]" />
                    <col className="w-[25%]" />
                    <col className="w-[26%]" />
                    <col className="w-[23%]" />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]">
                    <tr>
                      <th className="px-2 py-2 font-medium">
                        <input
                          type="checkbox"
                          className="shrink-0 accent-[var(--pq-accent)]"
                          checked={allVisibleSelected}
                          disabled={busy || loading || visibleRenameableIds.length === 0}
                          ref={(element) => {
                            if (element) element.indeterminate = visibleSelectedCount > 0 && !allVisibleSelected;
                          }}
                          onChange={toggleSelectAll}
                          aria-label={l('全选当前筛选下可改名的 PDF', 'Select all renameable PDFs in this filter')}
                        />
                      </th>
                      <th className="px-2 py-2 font-medium">{l('文献与角色', 'Paper & role')}</th>
                      <th className="px-2 py-2 font-medium">{l('当前文件名', 'Current filename')}</th>
                      <th className="px-2 py-2 font-medium">{l('规范化后文件名', 'Normalized filename')}</th>
                      <th className="px-2 py-2 font-medium">{l('状态说明', 'Status')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleOperations.map((operation) => (
                      <OperationRow
                        key={operation.attachmentId}
                        operation={operation}
                        selected={selectedIds.has(operation.attachmentId)}
                        busy={busy}
                        l={l}
                        onToggle={(checked) => toggleAttachment(operation.attachmentId, checked)}
                      />
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-5 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {!singlePaper && latestUndoableOperation ? (
            <Button size="sm"
              type="button"
              disabled={busy || loading}
              onClick={() => void handleRollback(latestUndoableOperation.operationId, 'rollback')}
              title={l('撤销该批次已完成的改名', 'Undo the renames completed in this batch')} className="text-xs"
            >
              {operationBusy === 'rollback'
                ? l('正在撤销…', 'Undoing…')
                : l(
                    `撤销上次整理（${latestUndoableOperation.renamedCount} 个文件${latestUndoableOperation.status === 'partial' ? ' · 部分完成' : ''}）`,
                    `Undo last normalization (${latestUndoableOperation.renamedCount} file(s)${latestUndoableOperation.status === 'partial' ? ' · partial' : ''})`,
                  )}
            </Button>
          ) : null}
          {actionError ? (
            <span role="alert" className="text-xs text-[var(--pq-danger)]">{actionError}</span>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button size="sm"
            type="button"
            disabled={busy}
            onClick={handleClose} className="text-xs"
          >
            {l('关闭', 'Close')}
          </Button>
          <Button size="sm" variant="primary"
            type="button"
            disabled={busy || loading || !plan?.planHash || selectedRenameableCount === 0}
            onClick={() => void handleApply()} className="text-xs"
          >
            {operationBusy === 'apply'
              ? l('正在规范化…', 'Normalizing…')
              : l(`执行规范化 (${selectedRenameableCount} 项)`, `Normalize (${selectedRenameableCount})`)}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function OperationRow({
  operation,
  selected,
  busy,
  l,
  onToggle,
}: {
  operation: PdfAssetNameOperation;
  selected: boolean;
  busy: boolean;
  l: <T>(zh: T, en: T) => T;
  onToggle: (checked: boolean) => void;
}) {
  const renameable = isRenameableOperation(operation);
  const status = getOperationStatusDisplay(operation);
  const currentName = operation.currentFileName
    || getFileNameFromPath(operation.currentPath);
  const proposedName = operation.proposedFileName
    || getFileNameFromPath(operation.proposedPath);
  const isTranslated = operation.role === 'translated';
  const roleLabel = isTranslated
    ? l(
        `译版${operation.language ? ` · ${operation.language}` : ''}`,
        `Translated${operation.language ? ` · ${operation.language}` : ''}`,
      )
    : l('原版', 'Original');
  const paperTitle = operation.paperTitle || operation.paperId;

  return (
    <tr className="border-t border-[var(--pq-border-subtle)] align-top">
      <td className="px-2 py-2.5">
        <input
          type="checkbox"
          className="shrink-0 accent-[var(--pq-accent)]"
          checked={renameable && selected}
          disabled={busy || !renameable}
          onChange={(event) => onToggle(event.target.checked)}
          title={renameable ? undefined : l(status.detailZh, status.detailEn)}
          aria-label={l(
            `选择 ${paperTitle}（${roleLabel}）`,
            `Select ${paperTitle} (${roleLabel})`,
          )}
        />
      </td>
      <td className="px-2 py-2.5">
        <div className="truncate font-medium text-[var(--pq-text)]" title={paperTitle}>
          {paperTitle}
        </div>
        <span className="mt-1 inline-flex items-center rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">
          {roleLabel}
        </span>
      </td>
      <td className="px-2 py-2.5">
        <div className="truncate font-mono text-[var(--pq-text-muted)]" title={operation.currentPath}>
          {currentName || '—'}
        </div>
        <div className="mt-1 truncate text-[11px] text-[var(--pq-text-faint)]" title={operation.currentPath}>
          {operation.currentPath}
        </div>
      </td>
      <td className="px-2 py-2.5">
        <div
          className={[
            'truncate font-mono',
            renameable ? 'font-semibold text-[var(--pq-accent)]' : 'text-[var(--pq-text-muted)]',
          ].join(' ')}
          title={operation.proposedPath}
        >
          {proposedName || '—'}
        </div>
        {operation.hasSiblingJson ? (
          <span
            className="mt-1 inline-block rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] px-1.5 py-0.5 text-[11px] text-[var(--pq-warning)]"
            title={l(
              '此 PDF 有同目录解析结果。改名后将优先使用已缓存的解析结果。',
              'This PDF has parsing results in its folder. Cached results will be used first after renaming.',
            )}
          >
            {l('已有本地解析结果', 'Local parsing results found')}
          </span>
        ) : null}
      </td>
      <td className="px-2 py-2.5">
        <span
          className={[
            'inline-flex items-center rounded-[var(--pq-radius-sm)] border px-1.5 py-0.5 text-[11px] font-medium',
            statusBadgeClass(status.tone),
          ].join(' ')}
          title={operation.reason || undefined}
        >
          {l(status.labelZh, status.labelEn)}
        </span>
        <div className="mt-1 text-[11px] leading-4 text-[var(--pq-text-muted)]">
          {l(status.detailZh, status.detailEn)}
        </div>
        {operation.usedConflictSuffix ? (
          <div className="mt-1 text-[11px] text-[var(--pq-text-faint)]">
            {l('已自动追加冲突短 ID', 'Conflict short ID appended')}
          </div>
        ) : null}
      </td>
    </tr>
  );
}

export function usePdfNamingSync({
  librarySettings,
  demoMode,
  l,
  refreshLibrary,
  setStatusMessage,
}: {
  librarySettings: LibrarySettings | null | undefined;
  demoMode: boolean;
  l: (zh: string, en: string) => string;
  refreshLibrary?: () => Promise<void> | void;
  setStatusMessage?: (message: string) => void;
}) {
  const [prompts, setPrompts] = useState<PdfNamingSyncPrompt[]>([]);
  const settingsRef = useRef(librarySettings);
  const localeRef = useRef(l);
  const refreshLibraryRef = useRef(refreshLibrary);
  const setStatusMessageRef = useRef(setStatusMessage);
  settingsRef.current = librarySettings;
  localeRef.current = l;
  refreshLibraryRef.current = refreshLibrary;
  setStatusMessageRef.current = setStatusMessage;

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleSettingsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ settings?: LibrarySettings }>).detail;
      if (detail?.settings) settingsRef.current = detail.settings;
    };
    window.addEventListener(LIBRARY_SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
    return () => window.removeEventListener(LIBRARY_SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
  }, []);

  const runSync = useCallback(async (
    paperIds: string[],
    kind: PdfNamingSyncEventKind = 'metadata',
  ) => {
    if (demoMode) return;
    const ids = [...new Set(paperIds.map((id) => String(id ?? '').trim()).filter(Boolean))];
    if (ids.length === 0) return;
    const policy = resolvePdfNamingSyncPolicy(
      settingsRef.current?.pdfNamingConfig,
      kind,
    );
    if (!shouldRunPdfNamingSync(policy, demoMode)) return;
    const scope = buildPdfNamingSyncScope(ids, kind);
    const lNow = localeRef.current;
    try {
      const plan = await previewLibraryPdfAssetNames(scope);
      const attachmentIds = getRenameableAttachmentIds(plan);
      if (plan.renameCount <= 0 || attachmentIds.length === 0) return;
      if (policy === 'prompt') {
        const next = { paperIds: ids, ...(scope.roles ? { roles: scope.roles } : {}), renameCount: plan.renameCount, kind };
        const sameScope = (pending: PdfNamingSyncPrompt) =>
          pending.kind === kind && pending.paperIds.length === ids.length && pending.paperIds.every(id => ids.includes(id));
        setPrompts(current => current.some(sameScope)
          ? current.map(pending => sameScope(pending) ? next : pending)
          : [...current, next]);
        return;
      }
      if (!plan.planHash) return;
      const result = await applyLibraryPdfAssetNames({
        planHash: plan.planHash,
        attachmentIds,
        scope,
      });
      emitNativePapersRenamed(result.updatedPapers, result.pathMap);
      try {
        await refreshLibraryRef.current?.();
      } catch {
        // The rename already succeeded; keep the toast/summary visible.
      }
      const message = kind === 'translatedLanguage'
        ? lNow(
            `已自动规范化 ${result.renamedCount} 个译版 PDF 文件名`,
            `Auto-normalized ${result.renamedCount} translated PDF filename(s)`,
          )
        : lNow(
            `已自动规范化 ${result.renamedCount} 个 PDF 文件名`,
            `Auto-normalized ${result.renamedCount} PDF filename(s)`,
          );
      setStatusMessageRef.current?.(message);
      if (result.failedCount > 0 || result.skippedCount > 0) {
        toast({
          tone: 'info',
          message,
          description: lNow(
            `跳过 ${result.skippedCount} 项，失败 ${result.failedCount} 项`,
            `${result.skippedCount} skipped, ${result.failedCount} failed`,
          ),
        });
      } else {
        toast({ tone: 'success', message });
      }
    } catch (nextError) {
      const detail = nextError instanceof Error ? nextError.message : String(nextError);
      toast({
        tone: 'error',
        message: lNow(
          `同步 PDF 文件名失败：${detail}`,
          `Failed to sync PDF filenames: ${detail}`,
        ),
      });
    }
  }, [demoMode]);

  const dismissPrompt = useCallback(() => setPrompts(current => current.slice(1)), []);

  return {
    prompt: prompts[0] ?? null,
    runSync,
    dismissPrompt,
  };
}

export function PdfNamingSyncPromptBanner({
  prompt,
  onNormalizeNow,
  onDismiss,
}: {
  prompt: PdfNamingSyncPrompt | null;
  onNormalizeNow: (prompt: PdfNamingSyncPrompt) => void;
  onDismiss: () => void;
}) {
  const l = useLocaleText();
  if (!prompt) return null;
  const message = prompt.kind === 'translatedLanguage'
    ? l(
        `译版语言已更新，${prompt.renameCount} 个译版 PDF 文件名可规范化。`,
        `Translated PDF language updated: ${prompt.renameCount} translated PDF filename(s) can be normalized.`,
      )
    : l(
        `元数据已更新，${prompt.renameCount} 个受管 PDF 文件名可规范化。`,
        `Metadata updated: ${prompt.renameCount} managed PDF filename(s) can be normalized.`,
      );
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-2 border-b border-[var(--pq-border)] bg-[var(--pq-info-bg)] px-4 py-2 text-xs text-[var(--pq-info)]"
    >
      <span className="min-w-0 flex-1 leading-5">{message}</span>
      <Button size="sm"
        type="button"
        onClick={() => onNormalizeNow(prompt)} className="text-xs"
      >
        {l('立即整理', 'Normalize now')}
      </Button>
      <Button size="sm"
        type="button"
        onClick={onDismiss} className="text-xs"
      >
        {l('忽略', 'Dismiss')}
      </Button>
    </div>
  );
}
