import type {
  LiteratureAttachment,
  LiteraturePaper,
} from '../types/library';

/** 翻译版 PDF 附件的 kind 值 */
export const ATTACHMENT_KIND_TRANSLATED_PDF = 'translated-pdf';

export interface ResolvedPaperPdfAttachment {
  attachment: LiteratureAttachment;
  path: string;
}

export interface ResolvePaperPdfAttachmentOptions {
  storageDir?: string | null;
  /** 仅解析指定译版变体：standard（主译版）、sbs（双栏对照）或 any（优先 standard，无则回退 sbs）。 */
  variant?: 'standard' | 'sbs' | 'any';
}

const SIDE_BY_SIDE_ATTACHMENT_PATTERN = /(?:^|[-_])(?:side-by-side|sbs)(?:[-_.]|$)/i;

/**
 * 判断翻译版 PDF 附件是否为双栏对照（sbs）变体。
 * 同时兼容内存态 `attachment.variant` 与经 SQLite 往返后的文件名/路径标识。
 */
export function isSideBySideTranslatedAttachment(
  attachment: Pick<LiteratureAttachment, 'kind' | 'variant' | 'fileName' | 'storedPath' | 'originalPath'>,
): boolean {
  if (attachment.kind !== ATTACHMENT_KIND_TRANSLATED_PDF) {
    return false;
  }
  const variant = attachment.variant?.trim().toLowerCase();
  if (variant === 'sbs' || variant === 'side-by-side') {
    return true;
  }
  if (variant === 'standard' || variant === 'default') {
    return false;
  }
  return [attachment.fileName, attachment.storedPath, attachment.originalPath].some(value =>
    SIDE_BY_SIDE_ATTACHMENT_PATTERN.test(value?.trim().split(/[\\/]/).pop() ?? ''));
}

function cleanPath(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

function joinStorageRelativePath(storageDir: string, relativePath: string): string {
  const separator = storageDir.includes('\\') ? '\\' : '/';
  const normalizedStorageDir = storageDir.replace(/[\\/]+$/, '');
  const normalizedRelativePath = relativePath.replace(/^[\\/]+/, '');

  return normalizedStorageDir
    ? `${normalizedStorageDir}${separator}${normalizedRelativePath}`
    : normalizedRelativePath;
}

export function resolveAttachmentPdfPath(
  attachment: LiteratureAttachment,
  options: ResolvePaperPdfAttachmentOptions = {},
): string {
  const storageDir = cleanPath(options.storageDir);
  const relativePath = cleanPath(attachment.relativePath);

  if (storageDir && relativePath) {
    return joinStorageRelativePath(storageDir, relativePath);
  }

  return cleanPath(attachment.storedPath) || cleanPath(attachment.originalPath);
}

export function resolvePaperPdfAttachment(
  paper: LiteraturePaper,
  options: ResolvePaperPdfAttachmentOptions = {},
): ResolvedPaperPdfAttachment | null {
  const pdfAttachments = paper.attachments.filter((attachment) =>
    attachment.kind === 'pdf' &&
    (paper.primaryAttachmentId === undefined || attachment.id === paper.primaryAttachmentId),
  );

  for (const attachment of pdfAttachments) {
    if (attachment.missing) {
      continue;
    }

    const path = resolveAttachmentPdfPath(attachment, options);

    if (path) {
      return { attachment, path };
    }
  }

  for (const attachment of pdfAttachments) {
    const path = resolveAttachmentPdfPath(attachment, options);

    if (path) {
      return { attachment, path };
    }
  }

  return null;
}

export function paperPdfPath(
  paper: LiteraturePaper,
  options: ResolvePaperPdfAttachmentOptions = {},
): string | null {
  return resolvePaperPdfAttachment(paper, options)?.path ?? null;
}

/**
 * 解析文献的翻译版 PDF 附件（kind === 'translated-pdf'）。
 * 默认（variant 未指定或 'any'）优先返回标准主译版，避免双栏对照版（sbs）
 * 因创建时间更新而劫持主译版槽位；无标准译版时再回退到双栏对照版。
 */
export function resolvePaperTranslatedPdfAttachment(
  paper: LiteraturePaper,
  options: ResolvePaperPdfAttachmentOptions = {},
): ResolvedPaperPdfAttachment | null {
  const activeTranslated = paper.attachments
    .filter((attachment) => attachment.kind === ATTACHMENT_KIND_TRANSLATED_PDF && !attachment.missing)
    .sort((left, right) => right.createdAt - left.createdAt);

  const pickFirstWithPath = (list: LiteratureAttachment[]): ResolvedPaperPdfAttachment | null => {
    for (const attachment of list) {
      const path = resolveAttachmentPdfPath(attachment, options);
      if (path) {
        return { attachment, path };
      }
    }
    return null;
  };

  if (options.variant === 'sbs') {
    return pickFirstWithPath(activeTranslated.filter((attachment) => isSideBySideTranslatedAttachment(attachment)));
  }

  const standardCandidates = activeTranslated.filter((attachment) => !isSideBySideTranslatedAttachment(attachment));
  if (options.variant === 'standard') {
    return pickFirstWithPath(standardCandidates);
  }

  return pickFirstWithPath(standardCandidates)
    ?? pickFirstWithPath(activeTranslated.filter((attachment) => isSideBySideTranslatedAttachment(attachment)));
}

/** 解析文献的双栏对照翻译版 PDF 附件（variant === 'sbs'）。 */
export function resolvePaperSideBySidePdfAttachment(
  paper: LiteraturePaper,
  options: Omit<ResolvePaperPdfAttachmentOptions, 'variant'> = {},
): ResolvedPaperPdfAttachment | null {
  return resolvePaperTranslatedPdfAttachment(paper, { ...options, variant: 'sbs' });
}

export function paperTranslatedPdfPath(
  paper: LiteraturePaper,
  options: ResolvePaperPdfAttachmentOptions = {},
): string | null {
  return resolvePaperTranslatedPdfAttachment(paper, options)?.path ?? null;
}
