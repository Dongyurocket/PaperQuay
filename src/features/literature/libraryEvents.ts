import type { LibrarySettings, LiteraturePaper } from '../../types/library';
import { remapPaperHistoryPaths } from '../../utils/paperHistory.ts';

export const LIBRARY_SETTINGS_UPDATED_EVENT = 'paperquay:library-settings-updated';
export const ZOTERO_IMPORT_REQUEST_EVENT = 'paperquay:zotero-import-request';
export const LIBRARY_METADATA_ENRICH_REQUEST_EVENT = 'paperquay:library-metadata-enrich-request';
export const NATIVE_PAPER_UPDATED_EVENT = 'paperquay:native-paper-updated';
export const LIBRARY_READING_UPDATED_EVENT = 'paperquay:library-reading-updated';

export interface LibrarySettingsUpdatedEventDetail {
  settings: LibrarySettings;
  source?: string;
}

export interface ZoteroImportRequestEventDetail {
  dataDir?: string;
  source?: string;
}

export function emitLibrarySettingsUpdated(settings: LibrarySettings, source?: string) {
  window.dispatchEvent(
    new CustomEvent<LibrarySettingsUpdatedEventDetail>(LIBRARY_SETTINGS_UPDATED_EVENT, {
      detail: { settings, source },
    }),
  );
}

export function emitZoteroImportRequest(dataDir?: string, source?: string) {
  window.dispatchEvent(
    new CustomEvent<ZoteroImportRequestEventDetail>(ZOTERO_IMPORT_REQUEST_EVENT, {
      detail: { dataDir, source },
    }),
  );
}

export function emitLibraryMetadataEnrichRequest() {
  window.dispatchEvent(new CustomEvent(LIBRARY_METADATA_ENRICH_REQUEST_EVENT));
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
