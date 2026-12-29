import type { LocalDirectoryFileEntry } from '../../services/desktop';
import type { PdfSource, WorkspaceItem } from '../../types/reader';
import { buildMineruCachePaths } from '../../utils/mineruCache.ts';
import { getParentDirectory } from '../../utils/path.ts';
import { getFileNameFromPath } from '../../utils/text.ts';
import {
  buildRemotePdfDownloadPath,
  isSameLocalPath,
} from './documentReaderPdfPaths.ts';

export interface ReaderPdfOption {
  path: string;
  label: string;
  title: string;
}

export type ReaderProjectPdfEntry = LocalDirectoryFileEntry & {
  role?: string;
  label?: string | null;
  versionDate?: string | null;
};

function formatPdfRoleLabel(
  rawRole: string,
  localize: (zh: string, en: string) => string,
  options?: { originalZh?: string; fallbackToOther?: boolean },
): string {
  const role = rawRole.trim();
  const translatedMatch = role.match(/^(?:translated|translated-pdf)(?:\s*[·:]\s*(.*))?$/i);
  if (translatedMatch) {
    const translatedLanguage = translatedMatch[1]?.trim() ?? '';
    return translatedLanguage && !/^(?:und|unknown|undefined)$/i.test(translatedLanguage)
      ? localize(`译版 · ${translatedLanguage}`, `Translated · ${translatedLanguage}`)
      : localize('译版 · 语言待确认', 'Translated · language unconfirmed');
  }
  if (/^(?:original|original pdf|pdf)$/i.test(role)) {
    return localize(options?.originalZh ?? '原版 PDF', 'Original PDF');
  }
  if (/^(?:annotated|annotated pdf|annotated-pdf)$/i.test(role)) {
    return localize('批注版 PDF', 'Annotated PDF');
  }
  if (/^(?:version|version-pdf|other version)$/i.test(role)) {
    return localize('其他原文版本', 'Other version');
  }
  if (/^(?:supplementary|supplementary-pdf|supplementary material|supplement)$/i.test(role)) {
    return localize('补充材料', 'Supplementary material');
  }
  return options?.fallbackToOther === false
    ? ''
    : localize('其他 PDF', 'Other PDF');
}

function formatEntryMetadataTitle(entry: ReaderProjectPdfEntry): string {
  const baseName = (entry.name || getFileNameFromPath(entry.path)).trim();
  const parts: string[] = [];
  const label = typeof entry.label === 'string' ? entry.label.trim() : '';
  const versionDate = typeof entry.versionDate === 'string' ? entry.versionDate.trim() : '';

  if (label && !baseName.includes(label)) {
    parts.push(label);
  }
  if (versionDate && !baseName.includes(versionDate)) {
    parts.push(versionDate);
  }
  if (baseName) {
    parts.push(baseName);
  }
  return parts.join(' · ');
}

export function resolvePdfCompareLeftSource(
  pdfCompareMode: boolean,
  originalPdfPath: string,
  activePdfSource: PdfSource,
): PdfSource {
  return pdfCompareMode && originalPdfPath.trim()
    ? { kind: 'local-path', path: originalPdfPath }
    : activePdfSource;
}

export function resolveOriginalPdfPath(
  document: WorkspaceItem,
  remotePdfDownloadDir: string,
): string {
  if (document.source === 'native-library' && document.primaryAttachmentId !== undefined) {
    return document.pdfVariants?.find(entry => entry.attachmentId === document.primaryAttachmentId)?.path ?? '';
  }
  if (document.localPdfPath?.trim()) {
    return document.localPdfPath;
  }

  if (document.attachmentKey && remotePdfDownloadDir.trim()) {
    return buildRemotePdfDownloadPath(remotePdfDownloadDir, document);
  }

  return '';
}

export function resolveCurrentLocalPdfPath(
  pdfPath: string,
  pdfSource: PdfSource,
): string {
  return pdfPath || (pdfSource?.kind === 'local-path' ? pdfSource.path : '');
}

export function resolveCurrentPdfVariantLabel(options: {
  currentLocalPdfPath: string;
  originalPdfPath: string;
  pdfSource: PdfSource;
  localize: (zh: string, en: string) => string;
  role?: string;
  projectPdfFiles?: ReaderProjectPdfEntry[];
}): string {
  const {
    currentLocalPdfPath,
    originalPdfPath,
    pdfSource,
    localize,
    role,
    projectPdfFiles,
  } = options;

  if (!currentLocalPdfPath) {
    return pdfSource?.kind === 'remote-url' ? localize('远程 PDF', 'Remote PDF') : '';
  }

  const matchedEntry = projectPdfFiles?.find((entry) => isSameLocalPath(entry.path, currentLocalPdfPath));
  const resolvedRole = (role ?? matchedEntry?.role ?? '').trim();
  if (resolvedRole) {
    const formatted = formatPdfRoleLabel(resolvedRole, localize, {
      originalZh: '原始 PDF',
      fallbackToOther: false,
    });
    if (formatted) {
      return formatted;
    }
  }

  if (originalPdfPath && isSameLocalPath(currentLocalPdfPath, originalPdfPath)) {
    return localize('原始 PDF', 'Original PDF');
  }

  return localize('批注版 PDF', 'Annotated PDF');
}

export function canSwitchToOriginalPdf(
  currentLocalPdfPath: string,
  originalPdfPath: string,
): boolean {
  return Boolean(
    originalPdfPath &&
      currentLocalPdfPath &&
      !isSameLocalPath(currentLocalPdfPath, originalPdfPath),
  );
}

export function resolveAnnotationSaveDirectory(options: {
  mineruCacheDir: string;
  document: WorkspaceItem;
  originalPdfPath: string;
  currentLocalPdfPath: string;
}): string {
  const { mineruCacheDir, document, originalPdfPath, currentLocalPdfPath } = options;

  if (mineruCacheDir.trim()) {
    return buildMineruCachePaths(mineruCacheDir.trim(), document).directory;
  }

  if (originalPdfPath) {
    return getParentDirectory(originalPdfPath);
  }

  if (currentLocalPdfPath) {
    return getParentDirectory(currentLocalPdfPath);
  }

  return '';
}

export function buildAvailablePdfOptions(options: {
  originalPdfPath: string;
  projectPdfFiles: ReaderProjectPdfEntry[];
  currentLocalPdfPath: string;
  currentPdfVariantLabel: string;
  localize: (zh: string, en: string) => string;
}): ReaderPdfOption[] {
  const {
    originalPdfPath,
    projectPdfFiles,
    currentLocalPdfPath,
    currentPdfVariantLabel,
    localize,
  } = options;
  const pdfOptions: ReaderPdfOption[] = [];
  const appendOption = (path: string, label: string, title = getFileNameFromPath(path)) => {
    if (!path.trim()) {
      return;
    }

    const existing = pdfOptions.find((option) => isSameLocalPath(option.path, path));
    if (existing) {
      const bareName = getFileNameFromPath(path);
      if (title && title !== bareName && (!existing.title || existing.title === bareName)) {
        existing.title = title;
      }
      return;
    }

    pdfOptions.push({ path, label, title });
  };

  if (originalPdfPath) {
    const primaryProjectEntry = projectPdfFiles.find((entry) => isSameLocalPath(entry.path, originalPdfPath));
    const primaryTitle = primaryProjectEntry
      ? formatEntryMetadataTitle(primaryProjectEntry)
      : getFileNameFromPath(originalPdfPath);
    appendOption(originalPdfPath, localize('原版 PDF', 'Original PDF'), primaryTitle);
  }

  projectPdfFiles.forEach((entry) => {
    const role = (entry.role || (
      originalPdfPath && isSameLocalPath(entry.path, originalPdfPath) ? 'Original' : 'Project'
    )).trim();
    const label = formatPdfRoleLabel(role, localize, { originalZh: '原版 PDF' });
    appendOption(entry.path, label, formatEntryMetadataTitle(entry));
  });

  if (currentLocalPdfPath) {
    appendOption(
      currentLocalPdfPath,
      currentPdfVariantLabel || localize('当前 PDF', 'Current PDF'),
    );
  }

  return pdfOptions;
}
