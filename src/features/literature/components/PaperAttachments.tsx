import { translatedLanguageLabel, translatedLayoutLabel } from '../../../utils/translatedPdfLabels';
import { Button, IconButton } from '../../../ui/button';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { emitOpenLibraryPaper, OPEN_LIBRARY_PAPER_EVENT } from '../../../app/appEvents';
import { useLocaleText } from '../../../i18n/uiLanguage';
import {
  getLibraryPaper,
  listAttachmentHistory,
  reopenHistoricalAttachment,
  type AttachmentHistoryEntry,
} from '../../../services/library';
import { invoke } from '../../../platform/electron/core';
import { revealLocalPath, selectSavePdfPath } from '../../../services/desktop';
import type {
  AttachmentChangeAction, AttachmentChangeCommitRequest, AttachmentChangePreviewRequest,
  LiteratureAttachment, LiteraturePaper,
} from '../../../types/library';
import { Menu, type MenuEntry } from '../../../ui/menu';
import { toast } from '../../../ui/toast';
import { copyTextToClipboard } from '../../../utils/clipboard';
import { formatFileSize } from '../../../utils/files';
import { isSideBySideTranslatedAttachment, resolveAttachmentPdfPath } from '../../../utils/libraryPaper';
import type { AttachmentRebuild } from '../hooks/useAttachmentRebuild';
import {
  indexStatusLabel,
  attachmentDraft,
  primaryPdf,
  rebuildRequested,
  resolveEffectiveIndexStatus,
  type AttachmentChangeResultWithRebuild,
} from '../attachmentChange';
import {
  emitNativePaperUpdated,
  LIBRARY_PAPERS_DELETED_EVENT,
  type LibraryPapersDeletedDetail,
} from '../libraryEvents';
import AttachmentChangeDialog from './AttachmentChangeDialog';
import { ChevronDown, Ellipsis } from 'lucide-react';
import { Dialog } from '../../../ui/dialog';
import { LocatorDialog } from './PdfLocatorPanel';
import { PdfQualityPanel } from './PdfQualityPanel';
import { needsPdfReview, subscribeToPdfReview } from '../pdfQualityReview';
import { getAttachmentToolSummary } from '../../../services/library';

export interface AttachmentIntent {
  paperId: string;
  action?: AttachmentChangeAction;
  attachmentId?: string;
}

interface Props {
  paper: LiteraturePaper;
  storageDir?: string | null;
  disabled: boolean;
  rebuild: AttachmentRebuild;
  canRebuild: boolean;
  intent?: AttachmentIntent;
  onLanguageChanged?: (paperId: string) => void;
  onHandled: () => void;
  onRefresh: () => Promise<void>;
}

export default function PaperAttachments({ paper, storageDir, disabled, rebuild, canRebuild, intent, onLanguageChanged, onHandled, onRefresh }: Props) {
  const l = useLocaleText();
  const job = rebuild.states[paper.id];
  const original = primaryPdf(paper);
  const add = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLButtonElement; entries: MenuEntry[]; title: string }>();
  const [draft, setDraft] = useState<AttachmentChangePreviewRequest>();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [receipt, setReceipt] = useState<AttachmentChangeResultWithRebuild>();
  const reviewNeeded = useSyncExternalStore(subscribeToPdfReview, () => needsPdfReview(paper), () => false);
  const [tool, setTool] = useState<'quality' | 'locator'>();
  const [summary, setSummary] = useState({ detachedCount: 0, pendingReviewCount: 0 });
  const [summaryVersion, setSummaryVersion] = useState(0);
  const deletedPaperIdRef = useRef<string | null>(null);
  const fetchedSummaryKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (deletedPaperIdRef.current && deletedPaperIdRef.current !== paper.id) {
      deletedPaperIdRef.current = null;
    }
    const handlePapersDeleted = (event: Event) => {
      const detail = (event as CustomEvent<LibraryPapersDeletedDetail>).detail;
      if (Array.isArray(detail?.paperIds) && detail.paperIds.includes(paper.id)) {
        deletedPaperIdRef.current = paper.id;
      }
    };
    window.addEventListener(LIBRARY_PAPERS_DELETED_EVENT, handlePapersDeleted);
    return () => {
      window.removeEventListener(LIBRARY_PAPERS_DELETED_EVENT, handlePapersDeleted);
    };
  }, [paper.id]);
  useEffect(() => {
    if (disabled || deletedPaperIdRef.current === paper.id) return;
    const summaryKey = `${paper.id}:${paper.updatedAt ?? ''}:${summaryVersion}`;
    if (fetchedSummaryKeyRef.current === summaryKey) return;
    let active = true;
    void getAttachmentToolSummary(paper.id).then(next => {
      if (active && next && deletedPaperIdRef.current !== paper.id) {
        fetchedSummaryKeyRef.current = summaryKey;
        setSummary(next);
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [disabled, paper.id, paper.updatedAt, summaryVersion]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyItems, setHistoryItems] = useState<AttachmentHistoryEntry[]>([]);
  const languageNames = new Intl.DisplayNames([l('zh-CN', 'en')], { type: 'language' });
  function languageLabel(code?: string | null) {
    if (!code || code === 'und') return null;
    try { return languageNames.of(code) || code; } catch { return code; }
  }
  const roles: Record<string, string> = {
    pdf: l('主原文', 'Primary PDF'), 'translated-pdf': l('译版', 'Translation'),
    'version-pdf': l('其他原文版本', 'Other version'), 'supplementary-pdf': l('补充材料', 'Supplement'),
  };
  const status: Record<string, string> = {
    missing: l('文件缺失', 'Missing'),
    denied: l('无权限', 'Access denied'), 'permission-denied': l('无权限', 'Access denied'),
    'cloud-only': l('云端未下载', 'Cloud only'), encrypted: l('已加密', 'Encrypted'),
    corrupt: l('文件损坏', 'Corrupt'), checking: l('检查中', 'Checking'),
  };
  const historyStatusLabels: Record<AttachmentHistoryEntry['status'], string> = {
    available: l('可重新打开', 'Available to reopen'),
    unlocatable: l('无法定位 · 待复核', 'Unlocatable · Pending review'),
    'hash-mismatch': l('文件内容已变更 · 待复核', 'File changed · Pending review'),
  };
  const actions: Record<AttachmentChangeAction, string> = {
    'attach-original': l('添加原文 PDF', 'Add original PDF'),
    'attach-version': l('添加其他原文版本', 'Add another version'),
    'attach-translation': l('添加译版', 'Add translation'),
    'attach-supplementary': l('添加补充材料', 'Add supplement'),
    replace: l('更换原文 PDF', 'Replace original PDF'),
    'replace-translation': l('更换译版 PDF', 'Replace translation'),
    'update-translation': l('更改语言或版式', 'Change language or layout'),
    'update-version': l('编辑版本信息', 'Edit version details'),
    relocate: l('重新定位', 'Relocate'), remove: l('移除附件', 'Remove attachment'),
    demote: l('设为译版', 'Make translation'),
    swap: original ? l('互换原文与译版', 'Swap original and translation') : l('设为原文', 'Make original'),
    'set-primary': l('设为主原文', 'Set as primary'),
  };
  const attachments = paper.attachments.filter(item => Object.prototype.hasOwnProperty.call(roles, item.kind));

  useEffect(() => {
    setHistoryOpen(false);
    setHistoryItems([]);
    setHistoryError('');
  }, [paper.id]);

  useEffect(() => {
    if (!intent || intent.paperId !== paper.id || disabled) return;
    add.current?.scrollIntoView?.({ block: 'center' });
    add.current?.focus();
    trigger.current = add.current;
    const target = paper.attachments.find(item => item.id === intent.attachmentId);
    if (intent.action && (!intent.attachmentId || target)) setDraft(attachmentDraft(paper, intent.action, target));
    onHandled();
  }, [intent, paper, disabled, onHandled]);

  async function loadDetachedHistory() {
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const entries = await listAttachmentHistory({ paperId: paper.id, detachedOnly: true });
      setHistoryItems(Array.isArray(entries) ? entries : []);
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : String(error));
    } finally {
      setHistoryLoading(false);
    }
  }

  function toggleHistory() {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (next) void loadDetachedHistory();
  }

  async function reopenHistoryEntry(entry: AttachmentHistoryEntry) {
    try {
      const result = await reopenHistoricalAttachment({
        paperId: paper.id,
        attachmentId: entry.attachmentId,
        operationId: entry.operationId,
      });
      setHistoryItems(current => current.map(item => (
        item.attachmentId === entry.attachmentId && item.operationId === entry.operationId
          ? {
              ...item,
              status: result.status,
              reason: result.reason,
              storedPath: result.storedPath,
              ownership: result.ownership,
              pendingReviewCount: result.pendingReviewCount,
              excerpts: result.excerpts,
            }
          : item
      )));
      if (result.status === 'available' && result.storedPath) {
        window.dispatchEvent(new CustomEvent(OPEN_LIBRARY_PAPER_EVENT, {
          detail: {
            paperId: paper.id,
            attachmentId: entry.attachmentId,
            historicalPath: result.storedPath,
          },
        }));
      } else {
        toast.error(
          result.status === 'hash-mismatch'
            ? l('历史文件内容已变化，请核对后重新定位或重新附加。', 'Historical file content changed. Relocate or re-attach after review.')
            : l('无法定位历史文件，请查看摘录或选择重新定位 / 重新附加。', 'Historical file cannot be located. Review excerpts or relocate / re-attach.'),
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  function openHistoricalRecovery(entry: AttachmentHistoryEntry, mode: 'relocate' | 'reattach', anchor: HTMLElement | null) {
    trigger.current = anchor;
    const existing = paper.attachments.find(item => item.id === entry.attachmentId);
    if (mode === 'relocate' && existing) {
      setDraft(attachmentDraft(paper, 'relocate', existing));
      return;
    }
    const nextAction: AttachmentChangeAction = !original && entry.kind === 'pdf'
      ? 'attach-original'
      : 'attach-version';
    const nextDraft = attachmentDraft(paper, nextAction);
    if (entry.fileName) {
      nextDraft.label = entry.fileName.replace(/\.pdf$/i, '');
    }
    setDraft(nextDraft);
  }

  async function refresh(request?: AttachmentChangeCommitRequest) {
    try {
      const updated = await getLibraryPaper(paper.id);
      if (!updated) throw new Error(l('文献已移除', 'Paper removed'));
      const old = paper.attachments.find(item => item.id === request?.attachmentId);
      const moved = updated.attachments.find(item => item.id === old?.id);
      const pathMap = request?.action === 'relocate' && old?.storedPath && moved?.storedPath
        ? { [old.storedPath]: moved.storedPath } : undefined;
      emitNativePaperUpdated(updated, { pathMap });
      await onRefresh();
      setRefreshFailed(false);
      if (historyOpen) void loadDetachedHistory();
    } catch {
      setRefreshFailed(true);
    }
  }

  function close() {
    setDraft(undefined);
    requestAnimationFrame(() => (trigger.current?.isConnected ? trigger.current : add.current)?.focus());
  }

  function saved(result: AttachmentChangeResultWithRebuild, request: AttachmentChangeCommitRequest) {
    close();
    setReceipt(result);
    if (!result.attachments.some(item => item.id === request.attachmentId)) trigger.current = add.current;
    const before = paper.attachments.find(item => item.id === request.attachmentId);
    const replacingTranslation = request.action === 'replace-translation';
    const after = replacingTranslation
      ? result.attachments.find(item => item.kind === 'translated-pdf' && !paper.attachments.some(old => old.id === item.id))
      : result.attachments.find(item => item.id === request.attachmentId);
    const changed = (request.action === 'update-translation' || replacingTranslation) && request.language !== undefined
      && before && after && (before.language ?? null) !== (after.language ?? null);
    void refresh(request).then(() => {
      if (changed) onLanguageChanged?.(result.paperId);
    });
    if (rebuildRequested(request.rebuild, result)) void rebuild.run(result);
  }

  function actionEntry(action: AttachmentChangeAction, target?: LiteratureAttachment): MenuEntry {
    return {
      id: action, label: actions[action], disabled,
      tone: action === 'remove' ? 'danger' : 'default',
      onSelect: () => setDraft(attachmentDraft(paper, action, target)),
    };
  }

  function fileEntry(id: string, label: string, task: () => Promise<void>, unavailable = false): MenuEntry {
    return { id, label, disabled: unavailable, onSelect: async () => {
      try { await task(); } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
    } };
  }

  function openAttachment(item: LiteratureAttachment) {
    emitOpenLibraryPaper(paper.id, item.id);
  }

  function rowMenu(item: LiteratureAttachment, location: string, unavailable: boolean) {
    const entries: MenuEntry[] = [
      { id: 'open', label: l('打开', 'Open'), disabled: unavailable,
        onSelect: () => openAttachment(item) },
      fileEntry('show', l('在文件夹中显示', 'Show in folder'), async () => {
        const result = await revealLocalPath(location);
        if (!result.ok) throw new Error(result.message || l('无法显示文件', 'Could not reveal file'));
      }, !location),
      fileEntry('copy', l('复制完整路径', 'Copy full path'), async () => {
        if (!await copyTextToClipboard(location)) throw new Error(l('复制失败', 'Copy failed'));
      }, !location),
      fileEntry('export', l('导出副本', 'Export copy'), async () => {
        const destination = await selectSavePdfPath({ suggestedFileName: item.fileName });
        if (!destination) return;
        const copied = await invoke<boolean>('library_export_pdf_copy', {
          request: { paperId: paper.id, attachmentId: item.id, destination },
        }).catch(error => {
          if (String(error).includes('EEXIST')) {
            throw new Error(l('目标已存在，请另选文件名。', 'File exists. Choose another name.'));
          }
          throw error;
        });
        if (!copied) throw new Error(l('导出失败，请选择可写的新文件名。', 'Export failed. Choose a new writable destination.'));
        toast.success(l('已导出副本', 'Copy exported'));
      }, unavailable),
    ];
    if (item.id === original?.id) entries.push(actionEntry('replace', item), actionEntry('demote', item));
    if (item.kind === 'translated-pdf') {
      entries.push(actionEntry('replace-translation', item), actionEntry('update-translation', item), actionEntry('swap', item));
    } else {
      if (item.kind === 'version-pdf') entries.push(actionEntry('set-primary', item));
      entries.push(actionEntry('update-version', item));
    }
    entries.push(actionEntry('relocate', item), actionEntry('remove', item));
    return entries;
  }

  function show(anchor: HTMLButtonElement, entries: MenuEntry[], title: string) {
    trigger.current = anchor;
    setMenu({ anchor, entries, title });
  }

  const effectiveIndexStatus = receipt ? resolveEffectiveIndexStatus(receipt, job) : null;
  const backendRebuildFailed = Boolean(
    receipt?.rebuild?.requested && receipt.rebuild.status === 'failed' && !job?.running && !job?.error,
  );
  const bounds = menu?.anchor.getBoundingClientRect();

  return (
    <section aria-label={l('附件', 'Attachments')} className="min-w-0 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{l('附件', 'Attachments')}</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" ref={add} aria-haspopup="menu" disabled={disabled}
            onClick={event => show(event.currentTarget, [
              ...(!original ? [actionEntry('attach-original')] : []), actionEntry('attach-translation'),
              actionEntry('attach-version'), actionEntry('attach-supplementary'),
            ], l('添加附件', 'Add attachment'))}>{l('添加', 'Add')}</Button>
          <Button size="sm" disabled={disabled} aria-haspopup="menu" onClick={event => show(event.currentTarget, [
            { id: 'quality', label: l('检查与补齐 PDF…', 'Check and complete PDF…'), onSelect: () => setTool('quality') },
            { id: 'locator', label: l('复核摘录定位', 'Review excerpt locations'), onSelect: () => setTool('locator') },
            { id: 'history', label: l('解绑历史', 'Detached history') + (summary.detachedCount ? ` (${summary.detachedCount})` : ''), onSelect: toggleHistory },
          ], l('附件工具', 'Attachment tools'))}>
            {l('工具', 'Tools')} <ChevronDown aria-hidden="true" size={14} />
          </Button>
        </div>
      </div>
      {!attachments.length && <p>{l('未附加全文', 'No full text attached')}</p>}
      {!original && attachments.length > 0 && <p>{attachments.every(item => item.kind === 'translated-pdf')
        ? l('仅有译版', 'Translations only') : l('无主原文', 'No primary PDF')}</p>}
      {original && paper.sourcePaused && <p>{l('新原文的自动解析和索引已暂停。', 'Automatic parsing and indexing are paused for this version.')}</p>}
      {!disabled && (reviewNeeded || !original || original.missing || (original.availability && !['available', 'checking'].includes(original.availability))) &&
        <div className="mt-2 flex items-center justify-between gap-2 text-[var(--pq-warning)]">
          <span>{!original || original.missing ? l('缺少主原文 PDF', 'Primary PDF missing') : l('主原文需要核对', 'Check the primary PDF')}</span>
          <Button size="sm" onClick={() => setTool('quality')}>{l('去修复', 'Review PDF')}</Button>
        </div>}
      {!disabled && summary.pendingReviewCount > 0 && <Button size="sm" onClick={() => setTool('locator')}>
        {l(`有 ${summary.pendingReviewCount} 处摘录待复核`, `${summary.pendingReviewCount} excerpt locations to review`)}
      </Button>}
      {attachments.map(item => {
        const location = resolveAttachmentPdfPath(item, { storageDir });
        const state = item.availability || (item.missing || !location ? 'missing' : 'available');
        const name = roles[item.kind] + ' · ' + item.fileName;
        const count = item.pageCount ?? (item.id === original?.id ? paper.pageCount : null);
        const metadata = [item.label, item.kind === 'translated-pdf' ? translatedLanguageLabel(item.language, l) : languageLabel(item.language),
          item.kind === 'translated-pdf' && translatedLayoutLabel(isSideBySideTranslatedAttachment(item) ? 'sbs' : 'standard', l),
          count && count > 0 ? count + l(' 页', ' pages') : null, item.fileSize ? formatFileSize(item.fileSize) : null].filter(Boolean).join(' · ');
        return (
          <div key={item.id} className="mt-2 flex items-center gap-2 border-t border-[var(--pq-border-subtle)] pt-2">
            <div className="min-w-0 flex-1">
              <Button size="sm" variant="ghost" className="min-w-0 w-full justify-start px-0 font-medium hover:underline" disabled={state !== 'available'}
                title={location || name} onClick={() => openAttachment(item)}><span className="truncate">{name}</span></Button>
              <p className="truncate text-[var(--pq-text-muted)]" title={[metadata, item.source, item.versionDate].filter(Boolean).join(' · ')}>
                {state !== 'available' && <span className="text-[var(--pq-danger)]">{status[state]}{metadata && ' · '}</span>}{metadata}
              </p>
            </div>
            <IconButton size="sm" aria-haspopup="menu" aria-label={l('更多操作', 'More actions') + ' · ' + name}
              onClick={event => show(event.currentTarget, rowMenu(item, location, state !== 'available'), name)}><Ellipsis aria-hidden="true" size={16} /></IconButton>
          </div>
        );
      })}
      {tool === 'quality' && <Dialog open size="lg" labelledBy="attachment-quality" onClose={() => setTool(undefined)}>
        <div className="max-h-[80vh] space-y-3 overflow-auto p-4">
          <header className="flex items-center justify-between gap-2"><h2 id="attachment-quality">{l('检查与补齐 PDF', 'Check and complete PDF')}</h2>
            <Button size="sm" onClick={() => setTool(undefined)}>{l('关闭', 'Close')}</Button></header>
          <PdfQualityPanel paper={paper} onInspected={result => {
            if (result.pageCount && result.pageCount !== original?.pageCount) void refresh();
          }} />
        </div>
      </Dialog>}
      {tool === 'locator' && <LocatorDialog key={paper.id} paper={paper} close={() => {
        setTool(undefined);
        setSummaryVersion(n => n + 1);
      }} />}
      {historyOpen && <Dialog open size="lg" labelledBy="attachment-history" onClose={() => setHistoryOpen(false)}><div className="max-h-[80vh] space-y-2 overflow-auto p-4" aria-label={l('解绑历史附件', 'Detached historical attachments')}>
        <header className="flex items-center justify-between gap-2"><h2 id="attachment-history">{l('解绑历史附件', 'Detached historical attachments')}</h2>
          <Button size="sm" onClick={() => setHistoryOpen(false)}>{l('关闭', 'Close')}</Button></header>
        {historyLoading && <p role="status">{l('正在加载解绑历史…', 'Loading detached history…')}</p>}
        {historyError && <p role="alert" className="break-words text-[var(--pq-danger)]">{historyError}</p>}
        {!historyLoading && !historyError && historyItems.length === 0 && (
          <p className="text-[var(--pq-text-muted)]">{l('暂无已解绑的历史附件', 'No detached historical attachments')}</p>
        )}
        {historyItems.map(entry => {
          const entryRole = roles[entry.kind] ?? entry.kind;
          const entryName = entry.fileName || entry.attachmentId;
          return (
            <div
              key={`${entry.attachmentId}-${entry.operationId}`}
              className="space-y-1 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-subtle)] bg-[var(--pq-surface-2)] p-2"
            >
              <p className="break-all font-medium">{entryRole} · {entryName}</p>
              <p className="break-words text-[var(--pq-text-muted)]">
                {[
                  entry.pageCount ? entry.pageCount + l(' 页', ' pages') : null,
                  l('修订 ', 'Rev ') + entry.sourceRevision,
                  historyStatusLabels[entry.status],
                  entry.pendingReviewCount > 0
                    ? l('待复核定位 ', 'Pending review ') + entry.pendingReviewCount
                    : null,
                ].filter(Boolean).join(' · ')}
              </p>
              {entry.status !== 'available' && entry.excerpts.length > 0 && (
                <div className="space-y-0.5 text-[var(--pq-text-muted)]">
                  <p className="font-medium">{l('原始摘录', 'Original excerpt')}</p>
                  {entry.excerpts.map((excerpt, index) => (
                    <p key={index} className="break-words">{excerpt}</p>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-1.5 pt-1">
                {entry.status === 'available' ? (
                  <Button size="sm"
                    type="button"
                    disabled={disabled}
                    onClick={() => void reopenHistoryEntry(entry)}
                  >
                    {l('打开历史文件', 'Open historical file')}
                  </Button>
                ) : (
                  <>
                    <Button size="sm"
                      type="button"
                      disabled={disabled}
                      onClick={event => openHistoricalRecovery(entry, 'relocate', event.currentTarget)}
                    >
                      {l('重新定位', 'Relocate')}
                    </Button>
                    <Button size="sm"
                      type="button"
                      disabled={disabled}
                      onClick={event => openHistoricalRecovery(entry, 'reattach', event.currentTarget)}
                    >
                      {l('重新附加', 'Re-attach')}
                    </Button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div></Dialog>}
      {receipt && effectiveIndexStatus && <p role="status" className="mt-2 break-words">{[
        l('附件已保存', 'Attachments saved'),
        receipt.deletedFile && l('已删除 1 个文件', '1 file deleted'),
        l('待复核', 'Review') + ' ' + (receipt.reviewCount ?? l('未知', 'Unknown')),
        l('索引', 'Index') + ' ' + indexStatusLabel(effectiveIndexStatus, l),
        receipt.rebuild?.requested && receipt.rebuild.reason && effectiveIndexStatus === 'rebuild-not-started'
          ? receipt.rebuild.reason
          : null,
        ...receipt.warnings,
      ].filter(Boolean).join(' · ')}</p>}
      {job?.running && <p role="status">{l('正在重新解析并建立索引…', 'Parsing and indexing…')}</p>}
      {job?.error && <div role="alert" className="break-words">
        {job.error}
        <Button size="sm" onClick={() => rebuild.retry(paper.id)}>{l('重试失败任务', 'Retry failed task')}</Button>
      </div>}
      {backendRebuildFailed && receipt && <div role="alert" className="break-words">
        {receipt.rebuild?.reason || l('重建任务失败', 'Rebuild failed')}
        <Button size="sm" onClick={() => void rebuild.run(receipt)}>{l('重试失败任务', 'Retry failed task')}</Button>
      </div>}
      {refreshFailed && <Button size="sm" onClick={() => void refresh()}>{l('已保存，重试刷新', 'Saved. Retry refresh')}</Button>}
      {menu && bounds && <Menu title={menu.title} x={bounds.left} y={bounds.bottom} keyboardAnchor={menu.anchor}
        entries={menu.entries} onClose={() => { setMenu(undefined); menu.anchor.focus(); }} />}
      {draft && <AttachmentChangeDialog key={draft.action + ':' + (draft.attachmentId ?? '')}
        onEditDuplicate={item => setDraft(attachmentDraft(paper, 'update-translation', item))}
        canRebuild={canRebuild && !job?.running} onRemovalSaved={setReceipt} onRefresh={refresh} paper={paper} initial={draft} title={actions[draft.action]} onClose={close} onSaved={saved} />}
    </section>
  );
}
