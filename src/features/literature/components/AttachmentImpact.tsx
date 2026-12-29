import { Button } from '../../../ui/button';
import { useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { AttachmentChangePreview, AttachmentPreviewFile, LiteratureAttachment } from '../../../types/library';
import { translatedLanguageLabel, translatedLayoutLabel } from '../../../utils/translatedPdfLabels';
import { formatFileSize } from '../../../utils/files';
import AttachmentPreview from './AttachmentPreview';

type Localize = ReturnType<typeof useLocaleText>;

export function ownershipLabel(value: LiteratureAttachment['ownership'], l: Localize) {
  if (value === true || value === 'managed') return l('受管', 'Managed');
  if (value === false || value === 'external' || value === 'linked' || value === 'keep') return l('外链', 'Linked');
  return l('管理方式待核实', 'File ownership unverified');
}

function impactText(value: unknown, l: Localize): string {
  if (value == null || value === '') return l('未知', 'Unknown');
  if (Array.isArray(value)) return value.map(item => impactText(item, l)).join(' · ') || '0';
  if (typeof value !== 'object') return String(value);
  const labels: Record<string, string> = {
    qaSessions: l('历史问答', 'QA sessions'), bookmarks: l('书签', 'Bookmarks'), references: l('参考文献', 'References'),
    notes: l('笔记', 'Notes'), anchors: l('锚点', 'Anchors'),
    attachmentId: l('附件', 'Attachment'), status: l('状态', 'Status'), count: l('数量', 'Count'),
    annotations: l('批注', 'Annotations'), excerpts: l('摘录', 'Excerpts'), citations: l('引用', 'Citations'),
    readingProgress: l('阅读进度', 'Reading progress'), index: l('索引', 'Index'),
    parseCache: l('解析缓存', 'Parse cache'), running: l('运行中', 'Running'),
  };
  if ('type' in value && 'count' in value) {
    const key = String(value.type);
    return (labels[key] ?? key) + ' ' + impactText(value.count, l);
  }
  return Object.entries(value).map(([key, entry]) => (labels[key] ?? key) + ' ' + impactText(entry, l))
    .join(' · ') || l('未知', 'Unknown');
}

export default function AttachmentImpact({ preview, current, candidate }: {
  preview: AttachmentChangePreview;
  current?: LiteratureAttachment;
  candidate?: string;
}) {
  const l = useLocaleText();
  const [path, setPath] = useState('');
  const unknown = l('未知', 'Unknown');
  const files: AttachmentPreviewFile[] = [...preview.affectedFiles];
  function matchesCurrent(file: AttachmentPreviewFile) {
    const id = file.attachmentId ?? file.id;
    return current && (id ? id === current.id : file.storedPath === current.storedPath);
  }
  if (current && !files.some(matchesCurrent)) {
    files.unshift(current);
  }
  if (candidate && !files.some(file => file.storedPath === candidate)) {
    files.push({ fileName: candidate.split(/[\\/]/).pop() || candidate, storedPath: candidate });
  }
  const oldFile = files.find(matchesCurrent);
  const next = files.find(file => file.storedPath === candidate);
  const translations = preview.affectedAttachments?.filter(item =>
    (item.beforeTranslation || item.afterTranslation) &&
    (item.disposition !== 'kept' || item.attachmentId === current?.id));
  const before = preview.before.primaryAttachmentId;
  const after = preview.after.primaryAttachmentId;
  const name = (id: unknown) => id === null ? l('无', 'None')
    : files.find(file => (file.attachmentId ?? file.id) === id)?.fileName || (id === after && next ? next.fileName : unknown);
  const messages: Record<string, string> = {
    TRANSLATION_CONFLICT: l('该语言和版式已存在。请修改选项，或从对应译版行选择更换。', 'Language and layout in use. Change options or replace that translation from its row.'),
    POSSIBLE_EXTRA_PAGES: l('页数超过题录范围，请核对末页。', 'More pages than expected. Check the last page.'),
    DUPLICATE_CONTENT: l('内容已存在，请从附件行调整角色。', 'Already attached. Change the role from its row.'),
    REVIEW_PREVIOUS_LOCATORS: l('请复核旧版定位。', 'Review previous locators.'),
    OLD_FILE_UNAVAILABLE: l('旧文件不可用', 'Old file unavailable'),
    CONTENT_CHANGED_REQUIRES_REPLACE: l('内容不同，请使用更换操作。', 'Content differs. Use Replace.'),
    UNVERIFIED_CONTENT_REQUIRES_REPLACE: l('无法确认内容一致，请使用更换操作。', 'Cannot verify identity. Use Replace.'),
    SHARED_FILE_CANNOT_BE_DELETED: l('共享文件仅可解除关联。', 'Shared files can only be detached.'),
  };
  return (
    <section className="space-y-2 break-words border-t border-[var(--pq-border)] pt-3">
      <h3 className="font-semibold">{l('影响预览', 'Impact preview')}</h3>
      {translations?.map(({ attachmentId, fileName, beforeTranslation: old, afterTranslation: updated }) => (
        <p key={attachmentId} className="break-words">
          {fileName} · {old ? translatedLanguageLabel(old.language, l) : l('无译版', 'No translation')}
          {' → '}{updated ? translatedLanguageLabel(updated.language, l) : l('无译版', 'No translation')}
          {' · '}{old ? translatedLayoutLabel(old.variant, l) : '—'} → {updated ? translatedLayoutLabel(updated.variant, l) : '—'}
        </p>
      ))}
      {before !== after && <p>{l('主原文', 'Primary PDF')} · {name(before)} → {name(after)}</p>}
      {files.map((file, index) => (
        <div className="rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-2)] p-2" key={index}>
          <p className="font-medium">{file === next ? l('新文件', 'New file') : l('当前文件', 'Current file')} · {file.fileName || unknown}</p>
          <p className="break-all">{file.storedPath || unknown}</p>
          <p>{file.pageCount ?? unknown} {l('页', 'pages')} · {file.fileSize == null ? unknown : formatFileSize(file.fileSize)} · {preview.action === 'update-translation' ? translatedLanguageLabel(file.language, l) : file.language || unknown} · {ownershipLabel(file.ownership, l)}</p>
          <p>{l('题名', 'Title')} · {file.title || unknown} · DOI · {file.doi || unknown}</p>
          {file.storedPath && <Button size="sm" onClick={() => setPath(file.storedPath)}>{l('预览首页与末页', 'Preview first and last pages')}</Button>}
        </div>
      ))}
      {current && candidate && <p>{l('内容比对', 'Content comparison')} · {
        oldFile?.contentHash && next?.contentHash
          ? oldFile.contentHash === next.contentHash ? l('一致', 'Identical') : l('不同', 'Different')
          : unknown
      }</p>}
      <p>{l('定位与引用', 'Locators and citations')} · {impactText(preview.affectedLocators, l)}</p>
      <p>{l('缓存、索引与任务', 'Cache, index and jobs')} · {impactText(preview.affectedJobs, l)}</p>
      {preview.warnings.map(message => <p className="text-[var(--pq-warning)]" key={message}>{messages[message] ?? message}</p>)}
      {preview.blockedReasons.map(message => <p role="alert" className="text-[var(--pq-danger)]" key={message}>{messages[message] ?? message}</p>)}
      {path && <AttachmentPreview path={path} onClose={() => setPath('')} />}
    </section>
  );
}
