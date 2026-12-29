import { translatedLanguageLabel, translatedLayoutLabel } from '../../../utils/translatedPdfLabels';
import { Button } from '../../../ui/button';
import { useEffect, useRef, useState } from 'react';
import { getAppSettingsSnapshot } from '../../../app/settings/appSettingsCache';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { commitLibraryAttachmentChange, previewLibraryAttachmentChange, selectLibraryPdfFiles } from '../../../services/library';
import type {
  AttachmentChangeCommitRequest, AttachmentChangePreview, AttachmentChangePreviewRequest,
  AttachmentChangeResult, LiteratureAttachment, LiteraturePaper,
} from '../../../types/library';
import { Dialog } from '../../../ui/dialog';
import {
  confirmedChange,
  primaryPdf,
  VERSION_TAG_PRESETS,
  type VersionTagPreset,
} from '../attachmentChange';
import { canonicalizeBcp47Language } from '../metadataValidation';
import AttachmentImpact from './AttachmentImpact';

interface Props {
  paper: LiteraturePaper;
  canRebuild: boolean;
  initial: AttachmentChangePreviewRequest;
  title: string;
  onRefresh: () => Promise<void>;
  onClose: () => void;
  onEditDuplicate?: (item: LiteratureAttachment) => void;
  onRemovalSaved?: (result: AttachmentChangeResult) => void;
  onSaved: (result: AttachmentChangeResult, request: AttachmentChangeCommitRequest) => void;
}

function providerHost(url?: string) {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

function matchPresetTag(label?: string): VersionTagPreset | '' {
  const normalized = (label ?? '').trim().toLowerCase();
  return (VERSION_TAG_PRESETS as readonly string[]).includes(normalized)
    ? (normalized as VersionTagPreset)
    : '';
}

const field = 'pq-input w-full min-w-0 text-xs';

export default function AttachmentChangeDialog({ paper, canRebuild, initial, title, onClose, onSaved, onEditDuplicate, onRemovalSaved, onRefresh }: Props) {
  const l = useLocaleText();
  const [draft, setDraft] = useState(initial);
  const [promoteVersionId, setPromoteVersionId] = useState('');
  const [preview, setPreview] = useState<AttachmentChangePreview>();
  const [commit, setCommit] = useState<AttachmentChangeCommitRequest | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState<AttachmentChangeResult>();
  const promotionCommit = useRef<AttachmentChangeCommitRequest | null>(null);
  const lock = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const { action, oldDisposition } = draft;
  const rebuildAllowed = canRebuild && paper.ragEnabled !== false;
  const settings = getAppSettingsSnapshot()?.settings;
  const target = paper.attachments.find(item => item.id === draft.attachmentId);
  const original = primaryPdf(paper);
  const candidate = draft.sourcePath || draft.newPath;
  const stale = preview && (preview.expectedUpdatedAt !== paper.updatedAt || (!commit && !preview.blockedReasons.length));
  const duplicateHash = action === 'attach-translation' && preview?.blockedReasons.includes('DUPLICATE_CONTENT')
    ? preview.affectedFiles.find(item => !item.attachmentId && !item.id)?.contentHash : null;
  const duplicates = paper.attachments.filter(item => item.kind === 'translated-pdf' && (preview?.duplicateAttachmentId
    ? item.id === preview.duplicateAttachmentId
    : duplicateHash && item.contentHash?.toLowerCase() === duplicateHash.toLowerCase()));
  const deleting = draft.deleteFile || oldDisposition === 'delete';
  const removingPrimary = action === 'remove' && Boolean(original) && target?.id === original?.id;
  const promotableVersions = removingPrimary
    ? paper.attachments.filter(item => item.kind === 'version-pdf' && item.id !== target?.id && !item.missing)
    : [];
  const showVersion = action === 'update-version'
    || action === 'attach-version'
    || action === 'attach-supplementary'
    || (action === 'replace' && oldDisposition === 'version');
  const file = target && preview?.affectedFiles.find(item => {
    const id = item.attachmentId ?? item.id;
    return id ? id === target.id : item.storedPath === target.storedPath;
  });
  const ownership = file?.ownership ?? target?.ownership;
  const managed = (ownership === true || ownership === 'managed') && !target?.missing && !target?.shared && !file?.shared;
  const presetValue = matchPresetTag(draft.label);

  const versionPresetLabels: Record<VersionTagPreset, string> = {
    preprint: l('预印本 (preprint)', 'Preprint (preprint)'),
    accepted: l('录用稿 (accepted)', 'Accepted (accepted)'),
    published: l('出版版 (published)', 'Published (published)'),
    revised: l('修订稿 (revised)', 'Revised (revised)'),
    unknown: l('未知版本 (unknown)', 'Unknown (unknown)'),
  };

  useEffect(() => {
    if (deleting || action === 'remove') {
      requestAnimationFrame(() => cancel.current?.focus());
    }
  }, [deleting, action]);

  function change(patch: Partial<AttachmentChangePreviewRequest>) {
    setDraft({ ...draft, ...patch });
    setError('');
    setPreview(undefined);
    setCommit(null);
  }

  function changePromoteVersion(nextId: string) {
    setPromoteVersionId(nextId);
    setError('');
    setPreview(undefined);
    setCommit(null);
  }

  async function run(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (/PAPER_CONFLICT|PREVIEW_(CONFLICT|EXPIRED)|PRIMARY_CONFLICT/.test(message)) {
        setCommit(null);
        setError(l('预览已失效，请核对文件并重新预览。', 'Preview expired. Check the files and preview again.'));
        await onRefresh().catch(() => setError(l('刷新失败，请重试。', 'Refresh failed. Try again.')));
      } else {
        setError(message);
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function pick() {
    const paths = await selectLibraryPdfFiles();
    if (!paths.length) return;
    if (paths.length !== 1) throw new Error(l('请选择一个 PDF 文件', 'Choose one PDF file'));
    change(action === 'relocate' ? { newPath: paths[0] } : { sourcePath: paths[0] });
  }

  async function review() {
    setCommit(null);
    setPreview(undefined);
    const request: AttachmentChangePreviewRequest = { ...draft };
    if (request.oldDisposition && request.oldDisposition !== 'translated') {
      delete request.language;
      delete request.variant;
    }
    if (request.action === 'replace' && request.oldDisposition !== 'version') {
      delete request.label;
      delete request.versionDate;
      delete request.source;
    }
    if (action === 'update-translation' || action === 'replace-translation') {
      if (draft.language === initial.language) delete request.language;
      if (draft.variant === initial.variant) delete request.variant;
    }
    if (request.language !== undefined) {
      request.language = draft.language?.trim() ? canonicalizeBcp47Language(draft.language) : null;
      if (!request.language && draft.language?.trim()) {
        throw new Error(l('请输入有效的 BCP 47 语言标签', 'Enter a valid BCP 47 language tag'));
      }
    }
    for (const key of Object.keys(request) as (keyof typeof request)[]) {
      if (request[key] === undefined) delete request[key];
    }
    const result = await previewLibraryAttachmentChange(request);
    setPreview(result);
    setCommit(confirmedChange(request, result, paper.updatedAt));
    if (result.expectedUpdatedAt !== paper.updatedAt) await onRefresh();
    requestAnimationFrame(() => cancel.current?.focus());
  }

  async function save() {
    if (!commit || stale || (commit.rebuild && !rebuildAllowed) || (deleting && !managed)) return;
    const result = await commitLibraryAttachmentChange(commit);
    setCommit(null);
    if (!removingPrimary || !promoteVersionId) {
      onSaved(result, commit);
      return;
    }
    setRemoved(result);
    setPreview(undefined);
    onRemovalSaved?.(result);
    await promote(result);
  }

  async function promote(removal: AttachmentChangeResult) {
    try {
      if (!promotionCommit.current) {
        const request: AttachmentChangePreviewRequest = {
          paperId: removal.paperId, action: 'set-primary', attachmentId: promoteVersionId, originalAttachmentId: null,
        };
        const next = await previewLibraryAttachmentChange(request);
        const verified = confirmedChange(request, next, next.expectedUpdatedAt);
        if (!verified || next.before.primaryAttachmentId) {
          throw new Error(l('请核对当前主原文和所选版本。', 'Check the current primary PDF and selected version.'));
        }
        promotionCommit.current = verified;
      }
      const request = promotionCommit.current;
      const result = await commitLibraryAttachmentChange(request);
      onSaved({
        ...result,
        deletedFile: removal.deletedFile || result.deletedFile,
        warnings: [...new Set([...removal.warnings, ...result.warnings])],
        reviewCount: result.reviewCount ?? removal.reviewCount,
      }, request);
    } catch (reason) {
      if (/PAPER_CONFLICT|PREVIEW_(CONFLICT|EXPIRED)|PRIMARY_CONFLICT/.test(String(reason))) {
        promotionCommit.current = null;
      }
      setError(l('主原文已移除，提升所选版本失败。', 'Primary PDF removed. The selected version could not be promoted.'));
      await onRefresh().catch(() => setError(l('主原文已移除。提升和刷新均失败，请重试。', 'Primary PDF removed. Promotion and refresh failed. Please retry.')));
    }
  }

  function disposition(value: AttachmentChangePreviewRequest['oldDisposition']) {
    change({
      oldDisposition: value,
      language: value === 'translated' ? 'zh-CN' : undefined,
      variant: value === 'translated' ? 'standard' : undefined,
      label: value === 'version' ? (draft.label ?? target?.label ?? '') : undefined,
      versionDate: value === 'version' ? (draft.versionDate ?? target?.versionDate ?? '') : undefined,
      source: value === 'version' ? (draft.source ?? target?.source ?? '') : undefined,
    });
  }

  const summary = (item: LiteratureAttachment) => (
    <p className="break-all" key={item.id}>{item.fileName} · {item.storedPath}</p>
  );
  return (
    <Dialog open size="lg" labelledBy="attachment-action" initialFocusRef={action === 'remove' || deleting ? cancel : undefined} dismissOnBackdrop={false}
      onClose={() => { if (!lock.current) onClose(); }}>
      <div className="max-h-[85vh] space-y-3 overflow-auto p-4 text-xs text-[var(--pq-text)]">
        <div className="flex items-center justify-between gap-2">
          <h2 id="attachment-action" className="text-base font-semibold">{title}</h2>
          <Button size="sm" ref={cancel} disabled={busy} onClick={onClose}>{l('取消', 'Cancel')}</Button>
        </div>
        <p className="break-words">{paper.title}</p>
        {removed && <>
          <p role="status">{l('主原文已移除。', 'Primary PDF removed.')}</p>
          {error && <p role="alert">{error}</p>}
          <Button size="sm" disabled={busy} onClick={() => void run(() => promote(removed))}>{l('仅重试提升', 'Retry promotion only')}</Button>
        </>}
        {!removed && <>
        {target && summary(target)}
        {draft.originalAttachmentId && original && <>
          {summary(original)}
          <p>{action === 'swap' ? l('当前原文将保留为译版', 'Keep the current original as a translation')
            : l('当前原文将保留为其他版本', 'Keep the current original as another version')}</p>
        </>}
        {(action === 'demote' || (removingPrimary && !promoteVersionId)) &&
          <p>{l('将暂停原文任务，直至添加或指定主原文。', 'Source jobs will pause until a primary PDF is selected.')}</p>}
        {removingPrimary && promoteVersionId &&
          <p>{l('移除后将自动把所选替代版本提升为主原文。', 'The selected replacement version will be promoted to primary PDF after removal.')}</p>}
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          {(draft.importMode || action === 'relocate') && <div className="space-y-1">
            <Button size="sm" onClick={() => void run(pick)}>{l('选择 PDF', 'Choose PDF')}</Button>
            <p className="break-all">{candidate}</p>
          </div>}
          {draft.importMode && <label className="block">{l('导入方式', 'Import mode')}
            <select className={field} value={draft.importMode} onChange={event => change({ importMode: event.target.value === 'keep' ? 'keep' : 'copy' })}>
              <option value="copy">{l('复制到文库', 'Copy into library')}</option>
              <option value="keep">{l('链接外部文件', 'Link external file')}</option>
            </select>
          </label>}
          {action === 'replace' && <label className="block">{l('旧原文去向', 'Current original')}
            <select className={field} value={oldDisposition} onChange={event => disposition(event.target.value as typeof oldDisposition)}>
              <option value="detach">{l('解除关联并保留文件', 'Detach and keep file')}</option>
              <option value="translated">{l('保留为译版', 'Keep as translation')}</option>
              <option value="version">{l('保留为其他原文版本', 'Keep as another version')}</option>
              <option value="delete" disabled={!managed}>{l('删除旧文件', 'Delete old file')}</option>
            </select>
          </label>}
          {removingPrimary && promotableVersions.length > 0 && <label className="block">{l('移除后主原文安排', 'After removing primary PDF')}
            <select
              className={field}
              aria-label={l('移除后主原文安排', 'After removing primary PDF')}
              value={promoteVersionId}
              onChange={event => changePromoteVersion(event.target.value)}
            >
              <option value="">{l('留空（暂不指定主原文）', 'Leave empty (no primary PDF)')}</option>
              {promotableVersions.map(item => (
                <option key={item.id} value={item.id}>
                  {l('提升为新主原文：', 'Promote to primary: ')}{item.fileName}{item.label ? ` · ${item.label}` : ''}
                </option>
              ))}
            </select>
          </label>}
          {draft.deleteFile !== undefined && <label className="block">
            <input type="checkbox" disabled={!managed && !draft.deleteFile} checked={draft.deleteFile}
              onChange={event => change({ deleteFile: event.target.checked })} />
            {' '}{l('同时删除磁盘上的 1 个文件', 'Also delete 1 file from disk')}
          </label>}
          {(draft.deleteFile !== undefined || action === 'replace') && !managed &&
            <p>{l('仅可删除经核实由文库独占管理的文件。', 'Deletion requires a verified, exclusively managed file.')}</p>}
          {draft.variant && <div className="grid grid-cols-2 gap-2">
            <label>{l('译版语言', 'Translation language')}
              <input className={field} value={draft.language ?? ''} placeholder="zh-CN"
                onChange={event => change({ language: event.target.value })} />
            </label>
            <label>{l('版式', 'Layout')}
              <select className={field} value={draft.variant} onChange={event => change({ variant: event.target.value === 'sbs' ? 'sbs' : 'standard' })}>
                <option value="standard">{l('单栏译文', 'Single column')}</option>
                <option value="sbs">{l('双栏对照', 'Side by side')}</option>
              </select>
            </label>
          </div>}
          {(action === 'update-translation' || action === 'replace-translation') && draft.language != null && <Button size="sm"
            onClick={() => change({ language: null })}>{l('清除语言', 'Clear language')}</Button>}
          {showVersion && <div className="space-y-2">
            <label className="block">{l('版本预置标签', 'Version tag preset')}
              <select
                className={field}
                aria-label={l('版本预置标签', 'Version tag preset')}
                value={presetValue}
                onChange={event => {
                  const selected = event.target.value;
                  if (selected) change({ label: selected });
                }}
              >
                <option value="">{l('自定义标签', 'Custom label')}</option>
                {VERSION_TAG_PRESETS.map(tag => (
                  <option key={tag} value={tag}>{versionPresetLabels[tag]}</option>
                ))}
              </select>
            </label>
            <label className="block">{l('版本或材料标签', 'Version or supplement label')}
              <input className={field} value={draft.label ?? ''} onChange={event => change({ label: event.target.value })} />
            </label>
            <label className="block">{l('版本日期', 'Version date')}
              <input type="date" className={field} value={draft.versionDate ?? ''} onChange={event => change({ versionDate: event.target.value })} />
            </label>
            <label className="block">{l('来源', 'Source')}
              <input className={field} value={draft.source ?? ''} onChange={event => change({ source: event.target.value })} />
            </label>
          </div>}
          {['attach-original', 'replace', 'swap', 'set-primary'].includes(action) && <div className="space-y-1">
            <label>
              <input type="checkbox" disabled={!rebuildAllowed && !draft.rebuild} checked={draft.rebuild ?? false}
                onChange={event => change({ rebuild: event.target.checked })} />
              {' '}{l('保存后重新解析并建立索引', 'Parse and index after saving')}
            </label>
            {!rebuildAllowed && <p>{paper.ragEnabled === false ? l('已移出知识库', 'Excluded from knowledge base')
              : l('请检查索引配置或等待当前任务完成。', 'Check indexing settings or wait for current jobs.')}</p>}
            {draft.rebuild && <p className="break-words">{l('可能向外部服务发送 PDF 与文本', 'May send PDF and text to external services')}
              {' · MinerU '}{providerHost(settings?.mineruApiBaseUrl)}
              {' · '}{settings?.embeddingModel || l('嵌入模型', 'Embedding model')} {providerHost(settings?.embeddingBaseUrl)}</p>}
          </div>}
        </fieldset>
        {preview && !preview.affectedAttachments && action === 'update-translation' && target && <p className="break-words">
          {target.fileName} · {translatedLanguageLabel(target.language, l)} → {translatedLanguageLabel(commit?.language === undefined ? draft.language : commit.language, l)}
          {' · '}{translatedLayoutLabel(initial.variant, l)} → {translatedLayoutLabel(draft.variant, l)}
        </p>}
        {onEditDuplicate && duplicates.map(item => <Button key={item.id} size="sm" disabled={busy || stale}
          onClick={() => onEditDuplicate(item)}>
          {l('设置这份译版的语言', 'Set language for this translated PDF')} · {item.fileName} · {translatedLanguageLabel(item.language, l)}
        </Button>)}
        {preview && <AttachmentImpact preview={preview} current={target} candidate={candidate} />}
        {stale && <p role="alert">{l('文献已更新，请刷新并重新预览。', 'Paper changed. Refresh and preview again.')}</p>}
        {error && <p className="break-all text-[var(--pq-danger)]" role="alert">{error}</p>}
        {deleting && <p className="break-all text-[var(--pq-danger)]">{l('永久删除后只能从备份恢复', 'Permanent deletion requires a backup to restore')} · {target?.fileName}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" disabled={busy || Boolean((draft.importMode || action === 'relocate') && !candidate)}
            onClick={() => void run(review)}>{preview ? l('重新预览', 'Preview again') : l('预览影响', 'Preview impact')}</Button>
          {commit && !stale && <Button size="sm" variant={deleting || action === 'remove' ? 'danger' : 'secondary'} disabled={busy || Boolean(commit.rebuild && !rebuildAllowed) || Boolean(deleting && !managed)}
            onClick={() => void run(save)}>{deleting ? l('确认删除 1 个文件', 'Confirm deletion of 1 file')
              : action === 'remove'
                ? (promoteVersionId ? l('移除并提升所选版本', 'Remove and promote version') : l('解除关联并保留文件', 'Detach and keep file'))
                : l('确认更改', 'Confirm changes')}</Button>}
        </div>
        </>}
      </div>
    </Dialog>
  );
}
