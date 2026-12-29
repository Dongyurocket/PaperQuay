import { useEffect, useRef, useState } from 'react';
import { OPEN_LIBRARY_PAPER_EVENT } from '../../../app/appEvents';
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
  attachmentDraft,
  primaryPdf,
  rebuildRequested,
  resolveEffectiveIndexStatus,
  type AttachmentChangeResultWithRebuild,
} from '../attachmentChange';
import { emitNativePaperUpdated } from '../libraryEvents';
import AttachmentChangeDialog from './AttachmentChangeDialog';
import { ownershipLabel } from './AttachmentImpact';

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
  onHandled: () => void;
  onRefresh: () => Promise<void>;
}

export default function PaperAttachments({ paper, storageDir, disabled, rebuild, canRebuild, intent, onHandled, onRefresh }: Props) {
  const l = useLocaleText();
  const job = rebuild.states[paper.id];
  const original = primaryPdf(paper);
  const add = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLButtonElement; entries: MenuEntry[]; title: string }>();
  const [draft, setDraft] = useState<AttachmentChangePreviewRequest>();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [receipt, setReceipt] = useState<AttachmentChangeResultWithRebuild>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyItems, setHistoryItems] = useState<AttachmentHistoryEntry[]>([]);
  const roles: Record<string, string> = {
    pdf: l('主原文', 'Primary PDF'), 'translated-pdf': l('译版', 'Translation'),
    'version-pdf': l('其他原文版本', 'Other version'), 'supplementary-pdf': l('补充材料', 'Supplement'),
  };
  const indexLabels: Record<string, string> = {
    unchanged: l('保持原状', 'Unchanged'),
    excluded: l('已排除', 'Excluded'),
    paused: l('已暂停', 'Paused'),
    'waiting-attachment': l('等待原文', 'Waiting for original'),
    'rebuild-queued': l('已排队重建', 'Rebuild queued'),
    'rebuild-running': l('正在重建索引', 'Rebuilding index'),
    'rebuild-succeeded': l('已重建', 'Rebuilt'),
    'rebuild-failed': l('重建失败', 'Rebuild failed'),
    'rebuild-not-started': l('重建未启动', 'Rebuild not started'),
  };
  const status: Record<string, string> = {
    missing: l('文件缺失', 'Missing'), available: l('可用', 'Available'),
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
    void refresh(request);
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

  function rowMenu(item: LiteratureAttachment, location: string, unavailable: boolean) {
    const entries: MenuEntry[] = [
      { id: 'open', label: l('打开', 'Open'), disabled: unavailable,
        onSelect: () => {
          window.dispatchEvent(new CustomEvent(OPEN_LIBRARY_PAPER_EVENT, {
            detail: { paperId: paper.id, attachmentId: item.id },
          }));
        } },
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
          <button
            type="button"
            className="pq-button px-2 py-1"
            aria-expanded={historyOpen}
            disabled={disabled}
            onClick={toggleHistory}
          >
            {l('解绑历史', 'Detached history')}
          </button>
          <button ref={add} className="pq-button px-2 py-1" aria-haspopup="menu" disabled={disabled}
            onClick={event => show(event.currentTarget, [
              ...(!original ? [actionEntry('attach-original')] : []), actionEntry('attach-translation'),
              actionEntry('attach-version'), actionEntry('attach-supplementary'),
            ], l('添加附件', 'Add attachment'))}>{l('添加', 'Add')}</button>
        </div>
      </div>
      {!attachments.length && <p>{l('未附加全文', 'No full text attached')}</p>}
      {!original && attachments.length > 0 && <p>{attachments.every(item => item.kind === 'translated-pdf')
        ? l('仅有译版', 'Translations only') : l('无主原文', 'No primary PDF')}</p>}
      {original && paper.sourcePaused && <p>{l('新原文的自动解析和索引已暂停。', 'Automatic parsing and indexing are paused for this version.')}</p>}
      {!original && <p>{l('添加或指定主原文后可解析、翻译和建立索引。', 'Add or select a primary PDF to parse, translate and index.')}</p>}
      {attachments.map(item => {
        const location = resolveAttachmentPdfPath(item, { storageDir });
        const state = item.availability || (item.missing || !location ? 'missing' : 'available');
        const name = roles[item.kind] + ' · ' + item.fileName;
        const variant = item.kind === 'translated-pdf' && (item.variant !== 'default' && isSideBySideTranslatedAttachment(item)
          ? l('并排对照', 'Side by side') : l('普通译版', 'Standard'));
        return (
          <div key={item.id} className="mt-2 flex items-start gap-2 border-t border-[var(--pq-border-subtle)] pt-2">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-all font-medium">{name}</p>
              <p className="break-words">{[item.label, item.versionDate, item.source, item.language, variant,
                (item.pageCount ?? '?') + l(' 页', ' pages'), formatFileSize(item.fileSize),
                ownershipLabel(item.ownership, l), status[state] ?? state].filter(Boolean).join(' · ')}</p>
              {location && <div className="flex min-w-0 items-center gap-1.5">
                <p className="min-w-0 flex-1 truncate text-[var(--pq-text-muted)]" title={location}>{location}</p>
                <button
                  type="button"
                  className="pq-button shrink-0 px-1.5 py-0.5 text-[11px]"
                  aria-label={l('复制完整路径', 'Copy full path') + ' · ' + item.fileName}
                  onClick={async () => {
                    if (await copyTextToClipboard(location)) {
                      toast.success(l('已复制完整路径', 'Full path copied'));
                    } else {
                      toast.error(l('复制失败', 'Copy failed'));
                    }
                  }}
                >
                  {l('复制完整路径', 'Copy full path')}
                </button>
              </div>}
            </div>
            <button className="pq-button shrink-0 px-2 py-1" aria-haspopup="menu" aria-label={l('更多操作', 'More actions') + ' · ' + name}
              onClick={event => show(event.currentTarget, rowMenu(item, location, state !== 'available'), name)}>{l('更多操作', 'More actions')}</button>
          </div>
        );
      })}
      {historyOpen && <div className="mt-2 space-y-2 border-t border-[var(--pq-border)] pt-2" aria-label={l('解绑历史附件', 'Detached historical attachments')}>
        <p className="font-medium">{l('解绑历史附件', 'Detached historical attachments')}</p>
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
                  (entry.pageCount ?? '?') + l(' 页', ' pages'),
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
                  <button
                    type="button"
                    className="pq-button px-2 py-0.5"
                    disabled={disabled}
                    onClick={() => void reopenHistoryEntry(entry)}
                  >
                    {l('打开历史文件', 'Open historical file')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="pq-button px-2 py-0.5"
                      disabled={disabled}
                      onClick={event => openHistoricalRecovery(entry, 'relocate', event.currentTarget)}
                    >
                      {l('重新定位', 'Relocate')}
                    </button>
                    <button
                      type="button"
                      className="pq-button px-2 py-0.5"
                      disabled={disabled}
                      onClick={event => openHistoricalRecovery(entry, 'reattach', event.currentTarget)}
                    >
                      {l('重新附加', 'Re-attach')}
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>}
      {receipt && effectiveIndexStatus && <p role="status" className="mt-2 break-words">{[
        l('附件已保存', 'Attachments saved'),
        receipt.deletedFile && l('已删除 1 个文件', '1 file deleted'),
        l('待复核', 'Review') + ' ' + (receipt.reviewCount ?? l('未知', 'Unknown')),
        l('索引', 'Index') + ' ' + (indexLabels[effectiveIndexStatus] ?? effectiveIndexStatus),
        receipt.rebuild?.requested && receipt.rebuild.reason && effectiveIndexStatus === 'rebuild-not-started'
          ? receipt.rebuild.reason
          : null,
        ...receipt.warnings,
      ].filter(Boolean).join(' · ')}</p>}
      {job?.running && <p role="status">{l('正在重新解析并建立索引…', 'Parsing and indexing…')}</p>}
      {job?.error && <div role="alert" className="break-words">
        {job.error}
        <button className="pq-button" onClick={() => rebuild.retry(paper.id)}>{l('重试失败任务', 'Retry failed task')}</button>
      </div>}
      {backendRebuildFailed && receipt && <div role="alert" className="break-words">
        {receipt.rebuild?.reason || l('重建任务失败', 'Rebuild failed')}
        <button className="pq-button" onClick={() => void rebuild.run(receipt)}>{l('重试失败任务', 'Retry failed task')}</button>
      </div>}
      {refreshFailed && <button className="pq-button" onClick={() => void refresh()}>{l('已保存，重试刷新', 'Saved. Retry refresh')}</button>}
      {menu && bounds && <Menu title={menu.title} x={bounds.left} y={bounds.bottom} keyboardAnchor={menu.anchor}
        entries={menu.entries} onClose={() => { setMenu(undefined); menu.anchor.focus(); }} />}
      {draft && <AttachmentChangeDialog canRebuild={canRebuild && !job?.running} onRefresh={onRefresh} paper={paper} initial={draft} title={actions[draft.action]} onClose={close} onSaved={saved} />}
    </section>
  );
}
