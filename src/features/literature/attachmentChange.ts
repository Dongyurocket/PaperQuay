import type {
  AttachmentChangeAction, AttachmentChangeCommitRequest, AttachmentChangePreview,
  AttachmentChangePreviewRequest, AttachmentChangeResult, LiteratureAttachment, LiteraturePaper,
} from '../../types/library.ts';
import { isSideBySideTranslatedAttachment } from '../../utils/libraryPaper.ts';

export const VERSION_TAG_PRESETS = ['preprint', 'accepted', 'published', 'revised', 'unknown'] as const;
export type VersionTagPreset = (typeof VERSION_TAG_PRESETS)[number];

export type AttachmentRebuildStatus =
  | 'not-requested'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'not-started';

export interface AttachmentRebuildReceipt {
  requested: boolean;
  status: AttachmentRebuildStatus;
  taskId: string | null;
  reason: string | null;
}

export type AttachmentIndexStatus =
  | 'unchanged'
  | 'excluded'
  | 'paused'
  | 'waiting-attachment'
  | 'rebuild-queued'
  | 'rebuild-running'
  | 'rebuild-succeeded'
  | 'rebuild-failed'
  | 'rebuild-not-started';

export type AttachmentChangeResultWithRebuild = AttachmentChangeResult & {
  rebuild?: AttachmentRebuildReceipt | null;
};

/**
 * Contract 5 rebuild eligibility check for the renderer fallback runner.
 * Returns true only when the user explicitly consented AND the backend had no runner
 * (`rebuild.status === 'not-started'` with `reason` absent or `'REBUILD_RUNNER_UNAVAILABLE'`,
 * or `indexStatus === 'rebuild-not-started'`). Never accepts legacy `'rebuild-requested'`.
 */
export function rebuildRequested(
  consent: boolean | undefined,
  statusOrResult: string | Pick<AttachmentChangeResultWithRebuild, 'indexStatus' | 'rebuild'>,
  rebuild?: AttachmentRebuildReceipt | null,
): boolean {
  if (consent !== true) return false;
  const indexStatus = typeof statusOrResult === 'string' ? statusOrResult : statusOrResult.indexStatus;
  const receiptRebuild = typeof statusOrResult === 'string' ? rebuild : statusOrResult.rebuild;
  if (receiptRebuild) {
    if (!receiptRebuild.requested) return false;
    return receiptRebuild.status === 'not-started'
      && (!receiptRebuild.reason || receiptRebuild.reason === 'REBUILD_RUNNER_UNAVAILABLE');
  }
  return indexStatus === 'rebuild-not-started';
}

export function resolveEffectiveIndexStatus(
  receipt: Pick<AttachmentChangeResultWithRebuild, 'operationId' | 'indexStatus' | 'rebuild'>,
  job?: { running?: boolean; status?: AttachmentRebuildStatus; error?: string; operationId?: string } | null,
): string {
  if (job && (!job.operationId || job.operationId === receipt.operationId)) {
    if (job.running || job.status === 'running') return 'rebuild-running';
    if (job.error || job.status === 'failed') return 'rebuild-failed';
    if (job.status === 'succeeded') return 'rebuild-succeeded';
    if (job.status === 'queued') return 'rebuild-queued';
  }
  if (receipt.rebuild?.requested) {
    switch (receipt.rebuild.status) {
      case 'queued': return 'rebuild-queued';
      case 'running': return 'rebuild-running';
      case 'succeeded': return 'rebuild-succeeded';
      case 'failed': return 'rebuild-failed';
      case 'not-started': return 'rebuild-not-started';
      default: break;
    }
  }
  return receipt.indexStatus;
}

export async function runRebuildSteps(steps: Array<() => Promise<void>>) {
  while (steps.length) {
    await steps[0]();
    steps.shift();
  }
}

export function primaryPdf(paper: LiteraturePaper) {
  const originals = paper.attachments.filter(item => item.kind === 'pdf');
  if (paper.primaryAttachmentId !== undefined) {
    return originals.find(item => item.id === paper.primaryAttachmentId);
  }
  return originals.find(item => !item.missing && item.storedPath) ?? originals[0];
}

export function attachmentDraft(
  paper: LiteraturePaper, action: AttachmentChangeAction, target?: LiteratureAttachment,
): AttachmentChangePreviewRequest {
  const request: AttachmentChangePreviewRequest = { paperId: paper.id, action };
  if (target) request.attachmentId = target.id;
  if (action.startsWith('attach-') || action === 'replace' || action === 'replace-translation') {
    request.importMode = 'copy';
  }
  if (action === 'replace') request.oldDisposition = 'detach';
  if (action === 'remove') request.deleteFile = false;
  if (action === 'swap' || action === 'set-primary') {
    request.originalAttachmentId = primaryPdf(paper)?.id ?? null;
  }
  if (action === 'demote' || (action === 'swap' && request.originalAttachmentId)) {
    request.language = 'zh-CN';
    request.variant = 'standard';
  }
  if (action.endsWith('-translation')) {
    request.language = target ? target.language ?? null : 'zh-CN';
    request.variant = target && target.variant !== 'default' && isSideBySideTranslatedAttachment(target)
      ? 'sbs' : 'standard';
  }
  if (action === 'update-version' && target) {
    request.label = target.label ?? '';
    request.versionDate = target.versionDate ?? '';
    request.source = target.source ?? '';
  }
  return request;
}

export function confirmedChange(
  request: AttachmentChangePreviewRequest, preview: AttachmentChangePreview, updatedAt: number,
): AttachmentChangeCommitRequest | null {
  if (preview.paperId !== request.paperId || preview.action !== request.action ||
      preview.expectedUpdatedAt !== updatedAt || !preview.previewVersion || preview.blockedReasons.length) {
    return null;
  }
  return {
    ...request, expectedUpdatedAt: updatedAt, previewVersion: preview.previewVersion,
    requestId: crypto.randomUUID(),
  };
}

export function indexStatusLabel(value: string, l: (zh: string, en: string) => string) {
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
  return indexLabels[value] ?? l('请查看索引状态', 'Check index status');
}
