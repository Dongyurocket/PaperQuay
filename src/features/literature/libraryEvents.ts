import type { LibrarySettings, LiteraturePaper } from '../../types/library';
import { remapPaperHistoryPaths } from '../../utils/paperHistory.ts';

export const LIBRARY_SETTINGS_UPDATED_EVENT = 'paperquay:library-settings-updated';
export const ZOTERO_IMPORT_REQUEST_EVENT = 'paperquay:zotero-import-request';
export const LIBRARY_METADATA_ENRICH_REQUEST_EVENT = 'paperquay:library-metadata-enrich-request';
export const NATIVE_PAPER_UPDATED_EVENT = 'paperquay:native-paper-updated';
export const LIBRARY_READING_UPDATED_EVENT = 'paperquay:library-reading-updated';
export const LIBRARY_PAPERS_IMPORTED_EVENT = 'paperquay:library-papers-imported';
export const LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT = 'paperquay:library-rag-membership-updated';
export const LIBRARY_PAPER_DELETED_EVENT = 'paperquay:paper-deleted';
export const LIBRARY_PAPERS_DELETED_EVENT = 'paperquay:papers-deleted';
export const LIBRARY_CATEGORIES_UPDATED_EVENT = 'paperquay:library-categories-updated';

export type LibraryPapersImportSource = 'local' | 'drop' | 'zotero' | 'external' | 'mcp';

export interface LibraryPapersImportedDetail {
  eventId: string;
  paperIds: string[];
  source: LibraryPapersImportSource;
  timestamp: number;
}

export interface EmitLibraryPapersImportedInput {
  paperIds: readonly string[];
  source: LibraryPapersImportSource;
  eventId?: string;
  timestamp?: number;
}

export interface ImportedEventDeduper {
  /** 返回 true 表示该 eventId 首次出现（并记录）；重复或空串返回 false。 */
  shouldProcess(eventId: string | null | undefined): boolean;
  has(eventId: string): boolean;
  clear(): void;
  readonly size: number;
}

let importedEventSequence = 0;

function createLibraryImportedEventId(): string {
  importedEventSequence += 1;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `imp-${importedEventSequence}-${globalThis.crypto.randomUUID()}`;
  }
  return `imp-${Date.now().toString(36)}-${importedEventSequence}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeImportedPaperIds(paperIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawId of paperIds) {
    if (typeof rawId !== 'string') continue;
    const trimmed = rawId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function isPaperIdList(
  value: EmitLibraryPapersImportedInput | readonly string[],
): value is readonly string[] {
  return Array.isArray(value);
}

/**
 * 广播新导入文献事件：自动生成唯一 `eventId` 并对非空 `paperIds` 去重。
 * 当去重后没有有效 `paperIds` 时不派发事件并返回 `null`。
 */
export function emitLibraryPapersImported(
  input: EmitLibraryPapersImportedInput,
): LibraryPapersImportedDetail | null;
export function emitLibraryPapersImported(
  paperIds: readonly string[],
  source: LibraryPapersImportSource,
  options?: { eventId?: string; timestamp?: number },
): LibraryPapersImportedDetail | null;
export function emitLibraryPapersImported(
  inputOrPaperIds: EmitLibraryPapersImportedInput | readonly string[],
  sourceArg?: LibraryPapersImportSource,
  optionsArg?: { eventId?: string; timestamp?: number },
): LibraryPapersImportedDetail | null {
  const rawInput: EmitLibraryPapersImportedInput = isPaperIdList(inputOrPaperIds)
    ? {
        paperIds: inputOrPaperIds,
        source: sourceArg ?? 'local',
        eventId: optionsArg?.eventId,
        timestamp: optionsArg?.timestamp,
      }
    : inputOrPaperIds;
  const paperIds = normalizeImportedPaperIds(rawInput.paperIds);
  if (paperIds.length === 0) {
    return null;
  }

  const eventId =
    typeof rawInput.eventId === 'string' && rawInput.eventId.trim()
      ? rawInput.eventId.trim()
      : createLibraryImportedEventId();
  const timestamp =
    typeof rawInput.timestamp === 'number' && Number.isFinite(rawInput.timestamp)
      ? rawInput.timestamp
      : Date.now();
  const detail: LibraryPapersImportedDetail = {
    eventId,
    paperIds,
    source: rawInput.source,
    timestamp,
  };

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<LibraryPapersImportedDetail>(LIBRARY_PAPERS_IMPORTED_EVENT, {
        detail,
      }),
    );
  }

  return detail;
}

/**
 * 为导入事件监听器提供有界 FIFO 去重器，避免同一 `eventId` 在重放或双通道转发时被重复触发。
 */
export function createImportedEventDeduper(maxEntries = 200): ImportedEventDeduper {
  const limit =
    Number.isFinite(maxEntries) && maxEntries > 0 ? Math.trunc(maxEntries) : 200;
  const seen = new Set<string>();

  return {
    shouldProcess(eventId: string | null | undefined): boolean {
      const normalized = typeof eventId === 'string' ? eventId.trim() : '';
      if (!normalized || seen.has(normalized)) {
        return false;
      }
      seen.add(normalized);
      while (seen.size > limit) {
        const oldest = seen.values().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      return true;
    },
    has(eventId: string): boolean {
      const normalized = typeof eventId === 'string' ? eventId.trim() : '';
      return normalized ? seen.has(normalized) : false;
    },
    clear(): void {
      seen.clear();
    },
    get size(): number {
      return seen.size;
    },
  };
}

export interface LibrarySettingsUpdatedEventDetail {
  settings: LibrarySettings;
  source?: string;
}

export interface ZoteroImportRequestEventDetail {
  dataDir?: string;
  source?: string;
}

export function emitLibrarySettingsUpdated(settings: LibrarySettings, source?: string) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<LibrarySettingsUpdatedEventDetail>(LIBRARY_SETTINGS_UPDATED_EVENT, {
      detail: { settings, source },
    }),
  );
}

export function emitZoteroImportRequest(dataDir?: string, source?: string) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<ZoteroImportRequestEventDetail>(ZOTERO_IMPORT_REQUEST_EVENT, {
      detail: { dataDir, source },
    }),
  );
}

export function emitLibraryMetadataEnrichRequest() {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  window.dispatchEvent(new CustomEvent(LIBRARY_METADATA_ENRICH_REQUEST_EVENT));
}

export interface LibraryRagMembershipUpdatedEntry {
  paperId: string;
  enabled: boolean;
  updatedAt?: number;
}

export interface LibraryRagMembershipUpdatedDetail {
  updates: LibraryRagMembershipUpdatedEntry[];
}

export function emitLibraryRagMembershipUpdated(
  updates: readonly LibraryRagMembershipUpdatedEntry[],
): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  const normalized: LibraryRagMembershipUpdatedEntry[] = [];
  const byPaperId = new Map<string, LibraryRagMembershipUpdatedEntry>();
  for (const entry of updates) {
    if (!entry || typeof entry.paperId !== 'string') continue;
    const paperId = entry.paperId.trim();
    if (!paperId) continue;
    byPaperId.set(paperId, {
      paperId,
      enabled: Boolean(entry.enabled),
      ...(typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
        ? { updatedAt: entry.updatedAt }
        : {}),
    });
  }
  for (const entry of byPaperId.values()) {
    normalized.push(entry);
  }
  if (normalized.length === 0) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<LibraryRagMembershipUpdatedDetail>(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, {
      detail: { updates: normalized },
    }),
  );
}

export interface LibraryPapersDeletedDetail {
  paperIds: string[];
  workspaceIds: string[];
}

export function emitLibraryPapersDeleted(paperIds: readonly string[]): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  const normalized = normalizeImportedPaperIds(paperIds);
  if (normalized.length === 0) {
    return;
  }
  const workspaceIds = normalized.map((id) =>
    id.startsWith('native-library:') ? id : `native-library:${id}`,
  );
  window.dispatchEvent(
    new CustomEvent<LibraryPapersDeletedDetail>(LIBRARY_PAPERS_DELETED_EVENT, {
      detail: {
        paperIds: normalized,
        workspaceIds,
      },
    }),
  );
}

export function emitLibraryCategoriesUpdated(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  window.dispatchEvent(new CustomEvent(LIBRARY_CATEGORIES_UPDATED_EVENT));
}

export interface NativePaperUpdatedEventDetail {
  paper: LiteraturePaper;
  /** 附件原地改名/回滚时的 oldPath -> newPath 映射，用于热更新阅读器与历史缓存。 */
  pathMap?: Record<string, string>;
}

/** 阅读进度写入后的增量事件；缺失 detail 时调用方应退回完整重查。 */
export interface LibraryReadingUpdatedEventDetail {
  paperId?: string;
  lastReadAt?: number;
  readingProgress?: number;
}

/** 文献附件或元数据在某一侧（文献库/阅读器）变更后广播，另一侧据此增量刷新本地状态。 */
export function emitNativePaperUpdated(
  paper: LiteraturePaper,
  options?: { pathMap?: Record<string, string> },
) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<NativePaperUpdatedEventDetail>(NATIVE_PAPER_UPDATED_EVENT, {
      detail: {
        paper,
        ...(options?.pathMap && Object.keys(options.pathMap).length > 0
          ? { pathMap: options.pathMap }
          : {}),
      },
    }),
  );
}

/**
 * PDF 文件名规范化或撤销完成后统一广播：先重映射本地阅读历史分片，
 * 再逐篇广播更新事件，确保文库、阅读器、笔记与图谱立即同步。
 */
export function emitNativePapersRenamed(
  papers: LiteraturePaper[],
  pathMap: Record<string, string>,
) {
  const workspaceIds = papers.map((paper) => `native-library:${paper.id}`);
  if (pathMap && Object.keys(pathMap).length > 0) {
    remapPaperHistoryPaths(pathMap, workspaceIds);
  }
  for (const paper of papers) {
    emitNativePaperUpdated(paper, { pathMap });
  }
}
