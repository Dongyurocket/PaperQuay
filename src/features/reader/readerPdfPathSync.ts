import { attachmentHistory } from './readerAttachments.ts';
import type {
  PaperHistoryRecord,
  PdfReadingHeatmap,
  PdfScrollPosition,
  PdfSource,
  WorkspaceItem,
} from '../../types/reader';

function isWindowsStylePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.includes('\\');
}

export function normalizeComparablePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const windows = isWindowsStylePath(trimmed);
  let normalized = windows ? trimmed.replace(/[\\/]/g, '\\') : trimmed;
  const separator = windows ? '\\' : '/';
  while (normalized.length > 1 && normalized.endsWith(separator)) {
    if (windows && /^[a-z]:\\$/i.test(normalized)) break;
    normalized = normalized.slice(0, -1);
  }
  return windows ? normalized.toLowerCase() : normalized;
}

export function createExactPathRemapper(
  pathMap: Record<string, string>,
): (rawPath: string) => string {
  const lookup = new Map<string, string>();
  for (const [oldPath, newPath] of Object.entries(pathMap)) {
    const key = normalizeComparablePath(oldPath);
    const trimmedTarget = typeof newPath === 'string' ? newPath.trim() : '';
    if (key && trimmedTarget) {
      lookup.set(key, trimmedTarget);
    }
  }
  if (lookup.size === 0) {
    return (rawPath: string) => rawPath;
  }
  return (rawPath: string) => {
    if (!rawPath) return rawPath;
    const mapped = lookup.get(normalizeComparablePath(rawPath));
    return mapped ?? rawPath;
  };
}

export function remapLocalSourceKey(
  sourceKey: string,
  mapPath: (rawPath: string) => string,
): string {
  if (!sourceKey.startsWith('local:')) return sourceKey;
  const rawPath = sourceKey.slice('local:'.length);
  const mapped = mapPath(rawPath);
  return mapped === rawPath ? sourceKey : `local:${mapped}`;
}

export function remapPaperSummarySourceKey(
  sourceKey: string,
  mapPath: (rawPath: string) => string,
): string {
  if (!sourceKey) return sourceKey;
  const marker = '::pdf-text::local:';
  const index = sourceKey.indexOf(marker);
  if (index >= 0) {
    const prefix = sourceKey.slice(0, index + marker.length);
    const rawPath = sourceKey.slice(index + marker.length);
    const mapped = mapPath(rawPath);
    return mapped === rawPath ? sourceKey : `${prefix}${mapped}`;
  }
  return remapLocalSourceKey(sourceKey, mapPath);
}

export function remapSourceKeyRecord<T extends { sourceKey: string; updatedAt?: number }>(
  sourceMap: Record<string, T>,
  mapPath: (rawPath: string) => string,
): { value: Record<string, T>; changed: boolean } {
  let changed = false;
  const next: Record<string, T> = {};

  for (const [key, entry] of Object.entries(sourceMap)) {
    const mappedKey = remapLocalSourceKey(key, mapPath);
    const mappedEntryKey = remapLocalSourceKey(entry.sourceKey, mapPath);
    const mappedEntry = mappedEntryKey === entry.sourceKey
      ? entry
      : { ...entry, sourceKey: mappedEntryKey };

    if (mappedKey !== key || mappedEntry !== entry) {
      changed = true;
    }

    const existing = next[mappedKey];
    if (!existing || (Number(mappedEntry.updatedAt) || 0) >= (Number(existing.updatedAt) || 0)) {
      next[mappedKey] = mappedEntry;
    }
  }

  return { value: changed ? next : sourceMap, changed };
}

function extractPathBaseName(rawPath: string): string {
  const normalized = rawPath.replace(/[\\/]+$/, '');
  const lastSlash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

function remapPdfVariants(
  variants: WorkspaceItem['pdfVariants'],
  mapPath: (rawPath: string) => string,
): { value: WorkspaceItem['pdfVariants']; changed: boolean } {
  if (!Array.isArray(variants) || variants.length === 0) {
    return { value: variants, changed: false };
  }
  let changed = false;
  const next = variants.map((variant) => {
    const mappedPath = variant.path ? mapPath(variant.path) : variant.path;
    if (mappedPath === variant.path) return variant;
    changed = true;
    return {
      ...variant,
      path: mappedPath,
      name: extractPathBaseName(mappedPath) || variant.name,
    };
  });
  return { value: changed ? next : variants, changed };
}

function pdfVariantsChanged(
  prev: WorkspaceItem['pdfVariants'],
  next: WorkspaceItem['pdfVariants'],
): boolean {
  if (prev === next) return false;
  const left = Array.isArray(prev) ? prev : [];
  const right = Array.isArray(next) ? next : [];
  if (left.length !== right.length) return true;
  for (let i = 0; i < left.length; i += 1) {
    if (
      left[i]?.attachmentId !== right[i]?.attachmentId
      || left[i]?.contentHash !== right[i]?.contentHash
      || left[i]?.pageCount !== right[i]?.pageCount
      || left[i]?.label !== right[i]?.label
      || left[i]?.path !== right[i]?.path
      || left[i]?.name !== right[i]?.name
      || left[i]?.language !== right[i]?.language
      || left[i]?.variant !== right[i]?.variant
      || left[i]?.role !== right[i]?.role
    ) {
      return true;
    }
  }
  return false;
}

export function remapPaperHistoryRecordPaths(
  record: PaperHistoryRecord,
  pathMap: Record<string, string>,
): { record: PaperHistoryRecord; changed: boolean } {
  const mapPath = createExactPathRemapper(pathMap);
  let changed = false;

  const nextLocalPdfPath = record.document.localPdfPath
    ? mapPath(record.document.localPdfPath)
    : record.document.localPdfPath;
  const nextTranslatedPdfPath = record.document.translatedPdfPath
    ? mapPath(record.document.translatedPdfPath)
    : record.document.translatedPdfPath;
  const variantsResult = remapPdfVariants(record.document.pdfVariants, mapPath);
  const nextAttachmentFilename =
    nextLocalPdfPath && nextLocalPdfPath !== record.document.localPdfPath
      ? extractPathBaseName(nextLocalPdfPath)
      : record.document.attachmentFilename;

  let nextDocument = record.document;
  if (
    nextLocalPdfPath !== record.document.localPdfPath
    || nextTranslatedPdfPath !== record.document.translatedPdfPath
    || variantsResult.changed
    || nextAttachmentFilename !== record.document.attachmentFilename
  ) {
    changed = true;
    nextDocument = {
      ...record.document,
      ...(nextLocalPdfPath !== undefined ? { localPdfPath: nextLocalPdfPath } : {}),
      ...(nextTranslatedPdfPath !== undefined ? { translatedPdfPath: nextTranslatedPdfPath } : {}),
      ...(nextAttachmentFilename !== undefined ? { attachmentFilename: nextAttachmentFilename } : {}),
      ...(variantsResult.changed ? { pdfVariants: variantsResult.value } : {}),
    };
  }

  const nextLastPdfPath = record.lastPdfPath ? mapPath(record.lastPdfPath) : record.lastPdfPath;
  if (nextLastPdfPath !== record.lastPdfPath) {
    changed = true;
  }

  const scrollResult = remapSourceKeyRecord<PdfScrollPosition>(record.pdfScrollPositions, mapPath);
  if (scrollResult.changed) changed = true;

  const heatmapResult = remapSourceKeyRecord<PdfReadingHeatmap>(record.pdfReadingHeatmaps, mapPath);
  if (heatmapResult.changed) changed = true;

  const nextSummarySourceKey = remapPaperSummarySourceKey(record.paperSummarySourceKey, mapPath);
  if (nextSummarySourceKey !== record.paperSummarySourceKey) changed = true;

  let nextQaSessions = record.qaSessions;
  if (Array.isArray(record.qaSessions) && record.qaSessions.length > 0) {
    let sessionsChanged = false;
    const mappedSessions = record.qaSessions.map((session) => {
      if (!Array.isArray(session.messages) || session.messages.length === 0) return session;
      let messagesChanged = false;
      const mappedMessages = session.messages.map((message) => {
        if (!Array.isArray(message.attachments) || message.attachments.length === 0) return message;
        let attachmentsChanged = false;
        const mappedAttachments = message.attachments.map((attachment) => {
          if (!attachment.filePath) return attachment;
          const mappedFilePath = mapPath(attachment.filePath);
          if (mappedFilePath === attachment.filePath) return attachment;
          attachmentsChanged = true;
          return { ...attachment, filePath: mappedFilePath };
        });
        if (!attachmentsChanged) return message;
        messagesChanged = true;
        return { ...message, attachments: mappedAttachments };
      });
      if (!messagesChanged) return session;
      sessionsChanged = true;
      return { ...session, messages: mappedMessages };
    });
    if (sessionsChanged) {
      changed = true;
      nextQaSessions = mappedSessions;
    }
  }

  if (!changed) {
    return { record, changed: false };
  }

  return {
    changed: true,
    record: {
      ...record,
      document: nextDocument,
      lastPdfPath: nextLastPdfPath,
      pdfScrollPositions: scrollResult.value,
      pdfReadingHeatmaps: heatmapResult.value,
      paperSummarySourceKey: nextSummarySourceKey,
      qaSessions: nextQaSessions,
    },
  };
}

export interface ReaderPathHotSyncInput {
  currentDocument: WorkspaceItem;
  incomingDocument: WorkspaceItem;
  currentPdfPath: string;
  currentPdfSource: PdfSource;
  currentSummarySourceKey: string;
  scrollPositions: Record<string, PdfScrollPosition>;
  readingHeatmaps: Record<string, PdfReadingHeatmap>;
}

export interface ReaderPathHotSyncResult {
  changed: boolean;
  nextDocument: WorkspaceItem;
  nextPdfPath: string;
  nextPdfSource: PdfSource;
  nextSummarySourceKey: string;
  nextScrollPositions: Record<string, PdfScrollPosition>;
  nextReadingHeatmaps: Record<string, PdfReadingHeatmap>;
  pathMap: Record<string, string>;
}

/**
 * Compute in-place hot-sync updates when an already-open library document has its
 * original or translated PDF path updated (e.g. filename normalization or rollback).
 * Migrates scroll/heatmap keys BEFORE updating PdfSource so the viewer restores
 * the exact page and scroll position without jumping back to page 1.
 */
export function computeReaderPathHotSync(
  input: ReaderPathHotSyncInput,
): ReaderPathHotSyncResult {
  const {
    currentDocument,
    incomingDocument,
    currentPdfPath,
    currentPdfSource,
    currentSummarySourceKey,
    scrollPositions,
    readingHeatmaps,
  } = input;

  if (currentDocument.workspaceId !== incomingDocument.workspaceId) {
    return {
      changed: false,
      nextDocument: currentDocument,
      nextPdfPath: currentPdfPath,
      nextPdfSource: currentPdfSource,
      nextSummarySourceKey: currentSummarySourceKey,
      nextScrollPositions: scrollPositions,
      nextReadingHeatmaps: readingHeatmaps,
      pathMap: {},
    };
  }

  const prevLocal = currentDocument.localPdfPath?.trim() ?? '';
  const nextLocal = incomingDocument.localPdfPath?.trim() ?? '';
  const prevTranslated = currentDocument.translatedPdfPath?.trim() ?? '';
  const nextTranslated = incomingDocument.translatedPdfPath?.trim() ?? '';

  const localChanged = Boolean(nextLocal && prevLocal !== nextLocal);
  const translatedChanged = prevTranslated !== nextTranslated ||
    currentDocument.translatedAttachmentId !== incomingDocument.translatedAttachmentId;
  const attachmentNameChanged =
    (incomingDocument.attachmentFilename ?? '') !== (currentDocument.attachmentFilename ?? '');
  const variantsDidChange = pdfVariantsChanged(currentDocument.pdfVariants, incomingDocument.pdfVariants);

  const identityChanged = currentDocument.activeAttachmentId !== incomingDocument.activeAttachmentId ||
    currentDocument.sourceRevision !== incomingDocument.sourceRevision;
  const nextTitle = incomingDocument.title !== undefined ? incomingDocument.title : currentDocument.title;
  const nextCreators = incomingDocument.creators !== undefined ? incomingDocument.creators : currentDocument.creators;
  const nextYear = incomingDocument.year !== undefined ? incomingDocument.year : currentDocument.year;
  const nextRagEnabled = incomingDocument.ragEnabled !== undefined ? incomingDocument.ragEnabled : currentDocument.ragEnabled;
  const nextSourcePaused = incomingDocument.sourcePaused !== undefined ? incomingDocument.sourcePaused : currentDocument.sourcePaused;
  const metadataChanged =
    currentDocument.title !== nextTitle ||
    currentDocument.creators !== nextCreators ||
    currentDocument.year !== nextYear ||
    currentDocument.ragEnabled !== nextRagEnabled ||
    currentDocument.sourcePaused !== nextSourcePaused;
  if (
    !identityChanged &&
    !localChanged &&
    !translatedChanged &&
    !attachmentNameChanged &&
    !variantsDidChange &&
    !metadataChanged
  ) {
    return {
      changed: false,
      nextDocument: currentDocument,
      nextPdfPath: currentPdfPath,
      nextPdfSource: currentPdfSource,
      nextSummarySourceKey: currentSummarySourceKey,
      nextScrollPositions: scrollPositions,
      nextReadingHeatmaps: readingHeatmaps,
      pathMap: {},
    };
  }

  const pathMap: Record<string, string> = {};
  if (incomingDocument.activeAttachmentId) {
    for (const previous of currentDocument.pdfVariants ?? []) {
      const next = incomingDocument.pdfVariants?.find(entry => entry.attachmentId === previous.attachmentId);
      if (next && next.path !== previous.path) pathMap[previous.path] = next.path;
    }
  } else {
    if (prevLocal && nextLocal && prevLocal !== nextLocal) pathMap[prevLocal] = nextLocal;
    if (prevTranslated && nextTranslated && prevTranslated !== nextTranslated) pathMap[prevTranslated] = nextTranslated;
  }

  const mapPath = createExactPathRemapper(pathMap);
  const nextDocument: WorkspaceItem = {
    ...currentDocument,
    title: nextTitle,
    creators: nextCreators,
    year: nextYear,
    ragEnabled: nextRagEnabled,
    sourcePaused: nextSourcePaused,
    ...(nextLocal ? { localPdfPath: incomingDocument.localPdfPath } : {}),
    translatedPdfPath: incomingDocument.translatedPdfPath,
    translatedAttachmentId: incomingDocument.translatedAttachmentId,
    ...(incomingDocument.attachmentFilename !== undefined
      ? { attachmentFilename: incomingDocument.attachmentFilename }
      : {}),
    ...(incomingDocument.pdfVariants !== undefined
      ? { pdfVariants: incomingDocument.pdfVariants }
      : {}),
  };

  if (incomingDocument.activeAttachmentId) {
    const filesChanged = identityChanged || localChanged || currentDocument.pdfVariants?.some(previous => {
      const next = incomingDocument.pdfVariants?.find(entry => entry.attachmentId === previous.attachmentId);
      return !next || next.path !== previous.path || next.contentHash !== previous.contentHash || next.pageCount !== previous.pageCount;
    });
    const mergedIncoming: WorkspaceItem = {
      ...incomingDocument,
      title: nextTitle,
      creators: nextCreators,
      year: nextYear,
      ragEnabled: nextRagEnabled,
      sourcePaused: nextSourcePaused,
    };
    if (!filesChanged) {
      return {
        changed: true, nextDocument: mergedIncoming, nextPdfPath: currentPdfPath, nextPdfSource: currentPdfSource,
        nextSummarySourceKey: currentSummarySourceKey, nextScrollPositions: scrollPositions,
        nextReadingHeatmaps: readingHeatmaps, pathMap,
      };
    }
    const history = attachmentHistory({
      document: currentDocument, pdfScrollPositions: scrollPositions, pdfReadingHeatmaps: readingHeatmaps,
    }, mergedIncoming);
    return {
      changed: true,
      nextDocument: mergedIncoming,
      nextPdfPath: nextLocal,
      nextPdfSource: !identityChanged && !localChanged ? currentPdfSource
        : nextLocal ? { kind: 'local-path' as const, path: nextLocal } : null,
      nextSummarySourceKey: identityChanged ? '' : remapPaperSummarySourceKey(currentSummarySourceKey, mapPath),
      nextScrollPositions: history.pdfScrollPositions,
      nextReadingHeatmaps: history.pdfReadingHeatmaps,
      pathMap,
    };
  }
  const hasPathRemap = Object.keys(pathMap).length > 0;
  if (!hasPathRemap) {
    return {
      changed: true,
      nextDocument,
      nextPdfPath: currentPdfPath,
      nextPdfSource: currentPdfSource,
      nextSummarySourceKey: currentSummarySourceKey,
      nextScrollPositions: scrollPositions,
      nextReadingHeatmaps: readingHeatmaps,
      pathMap,
    };
  }
  const nextPdfPath = currentPdfPath ? mapPath(currentPdfPath) : currentPdfPath;
  let nextPdfSource = currentPdfSource;
  if (currentPdfSource?.kind === 'local-path') {
    const mappedSourcePath = mapPath(currentPdfSource.path);
    if (mappedSourcePath !== currentPdfSource.path) {
      nextPdfSource = { kind: 'local-path', path: mappedSourcePath };
    }
  }

  const nextSummarySourceKey = remapPaperSummarySourceKey(currentSummarySourceKey, mapPath);
  const scrollResult = remapSourceKeyRecord(scrollPositions, mapPath);
  const heatmapResult = remapSourceKeyRecord(readingHeatmaps, mapPath);

  return {
    changed: true,
    nextDocument,
    nextPdfPath,
    nextPdfSource,
    nextSummarySourceKey,
    nextScrollPositions: scrollResult.value,
    nextReadingHeatmaps: heatmapResult.value,
    pathMap,
  };
}

/**
 * Determine effective translated pane page/pageCount across path changes:
 * preserve reading page when only the filename changed within the same paper workspace;
 * reset when switching papers or detaching the translated PDF.
 */
export function resolveTranslatedPanePageState(input: {
  workspaceKey: string;
  translatedPdfPath: string;
  snapshotWorkspaceKey: string;
  snapshotPath: string;
  snapshotValue: number;
  fallback: number;
}): number {
  const {
    workspaceKey,
    translatedPdfPath,
    snapshotWorkspaceKey,
    snapshotPath,
    snapshotValue,
    fallback,
  } = input;
  if (!translatedPdfPath) return fallback;
  if (snapshotPath === translatedPdfPath) return snapshotValue;
  if (workspaceKey && snapshotWorkspaceKey === workspaceKey && snapshotPath) {
    return snapshotValue;
  }
  return fallback;
}
