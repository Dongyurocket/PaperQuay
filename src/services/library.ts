import { invoke } from '../platform/electron/core';
import { emitRagIndexStatusUpdated } from './ragIndexStatus.ts';
import { listen } from '../platform/electron/event';

// Keep service-level event broadcasts free of paperHistory.ts top-level window.addEventListener side effects.
const LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT = 'paperquay:library-rag-membership-updated';
const LIBRARY_PAPERS_DELETED_EVENT = 'paperquay:papers-deleted';

function dispatchLibraryRagMembershipUpdated(
  papers: ReadonlyArray<{ paperId: string; enabled: boolean; updatedAt?: number }>,
): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  const byPaperId = new Map<string, { paperId: string; enabled: boolean; updatedAt?: number }>();
  for (const paper of papers) {
    if (!paper || typeof paper.paperId !== 'string') continue;
    const paperId = paper.paperId.trim();
    if (!paperId) continue;
    byPaperId.set(paperId, {
      paperId,
      enabled: Boolean(paper.enabled),
      ...(typeof paper.updatedAt === 'number' && Number.isFinite(paper.updatedAt)
        ? { updatedAt: paper.updatedAt }
        : {}),
    });
  }
  const updates = [...byPaperId.values()];
  if (updates.length === 0) return;
  window.dispatchEvent(
    new CustomEvent(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, { detail: { updates } }),
  );
}

function dispatchLibraryPapersDeleted(paperIds: readonly string[]): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawId of paperIds) {
    if (typeof rawId !== 'string') continue;
    const trimmed = rawId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  if (normalized.length === 0) return;
  const workspaceIds = normalized.map((id) =>
    id.startsWith('native-library:') ? id : `native-library:${id}`,
  );
  window.dispatchEvent(
    new CustomEvent(LIBRARY_PAPERS_DELETED_EVENT, { detail: { paperIds: normalized, workspaceIds } }),
  );
}
import type {
  AddAttachmentRequest,
  AddAttachmentResult,
  AttachmentChangePreview,
  AttachmentChangePreviewRequest,
  AuthorAlias,
  AuthorVariantCandidateGroup,
  BackfillAuthorAffiliationsResult,
  UpdateTranslatedPdfLanguagesRequest,
  UpdateTranslatedPdfLanguagesResult,
  AssignPaperCategoryRequest,
  BatchDeletePapersResult,
  BatchUpdatePapersResult,
  CreateCategoryRequest,
  CreateSavedViewRequest,
  DeletePaperRequest,
  FetchAllReferencesResult,
  FetchPaperReferencesResult,
  ImportedPdfResult,
  ImportPdfRequest,
  LibraryAffiliationProgress,
  LibraryReferenceProgress,
  LibrarySettings,
  LibrarySnapshot,
  ListPapersRequest,
  QueryPapersResult,
  PaperListSummary,
  PaperReference,
  PaperTier,
  LiteratureAttachment,
  LiteratureCategory,
  LiteraturePaper,
  PdfAssetNamePlanRequest,
  PdfAssetInventoryReport,
  PdfAssetNamePlan,
  PdfAssetOperationSummary,
  PdfAssetRenameApplyRequest,
  PdfAssetRenameApplyResult,
  PdfAssetRollbackResult,
  PdfNamingConfig,
  PdfNamingValidationResult,
  MoveCategoryRequest,
  RelocateAttachmentRequest,
  AttachmentChangeCommitRequest,
  AttachmentChangeResult,
  RemoveAttachmentRequest,
  ReorderPapersRequest,
  SavedLibraryView,
  SetPaperCategoriesRequest,
  UpdatePaperRequest,
  UpdateCategoryRequest,
  UpdateSavedViewRequest,
  UpsertAuthorAliasRequest,
} from '../types/library';

export const LIBRARY_REFERENCE_PROGRESS_EVENT = 'paperquay://library-reference-progress';
export const LIBRARY_AFFILIATION_PROGRESS_EVENT = 'paperquay://library-affiliation-progress';

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === 'string') {
    return error;
  }

  return fallback;
}

export async function selectLibraryPdfFiles(): Promise<string[]> {
  try {
    return (await invoke<string[] | null>('library_select_pdf_files')) ?? [];
  } catch (error) {
    throw new Error(toErrorMessage(error, '选择 PDF 文件失败'));
  }
}

export async function initializeLiteratureLibrary(): Promise<LibrarySnapshot> {
  try {
    return await invoke<LibrarySnapshot>('library_init');
  } catch (error) {
    throw new Error(toErrorMessage(error, '初始化文献库失败'));
  }
}

export async function getLibrarySettings(): Promise<LibrarySettings> {
  try {
    return await invoke<LibrarySettings>('library_get_settings');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取文献库设置失败'));
  }
}

export async function inspectLibraryPdfAssets(): Promise<PdfAssetInventoryReport> {
  try {
    return await invoke<PdfAssetInventoryReport>('library_inspect_pdf_assets');
  } catch (error) {
    throw new Error(toErrorMessage(error, '盘点 PDF 附件失败'));
  }
}

export async function validateLibraryPdfNamingConfig(
  request: { config?: Partial<PdfNamingConfig>; samplePaperId?: string } = {},
): Promise<PdfNamingValidationResult> {
  try {
    return await invoke<PdfNamingValidationResult>('library_validate_pdf_naming_config', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '校验 PDF 命名配置失败'));
  }
}

export async function previewLibraryPdfAssetNames(
  request?: PdfAssetNamePlanRequest,
): Promise<PdfAssetNamePlan> {
  try {
    return await invoke<PdfAssetNamePlan>('library_plan_pdf_asset_names', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '生成 PDF 命名预览失败'));
  }
}

export async function applyLibraryPdfAssetNames(
  request: PdfAssetRenameApplyRequest,
): Promise<PdfAssetRenameApplyResult> {
  try {
    return await invoke<PdfAssetRenameApplyResult>('library_apply_pdf_asset_names', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '执行 PDF 文件名规范化失败'));
  }
}

export async function rollbackLibraryPdfAssetOperation(
  request: { operationId: string },
): Promise<PdfAssetRollbackResult> {
  try {
    return await invoke<PdfAssetRollbackResult>('library_rollback_pdf_asset_operation', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '撤销 PDF 文件名规范化失败'));
  }
}

export async function listLibraryPdfAssetOperations(
  request: { limit?: number; activeOnly?: boolean } = {},
): Promise<PdfAssetOperationSummary[]> {
  try {
    return await invoke<PdfAssetOperationSummary[]>('library_list_pdf_asset_operations', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取 PDF 改名操作记录失败'));
  }
}

export async function updateLibrarySettings(
  settings: LibrarySettings,
): Promise<LibrarySettings> {
  try {
    return await invoke<LibrarySettings>('library_update_settings', { settings });
  } catch (error) {
    throw new Error(toErrorMessage(error, '保存文献库设置失败'));
  }
}

export async function listLibraryCategories(): Promise<LiteratureCategory[]> {
  try {
    return await invoke<LiteratureCategory[]>('library_list_categories');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取分类失败'));
  }
}

export async function createLibraryCategory(
  request: CreateCategoryRequest,
): Promise<LiteratureCategory> {
  try {
    return await invoke<LiteratureCategory>('library_create_category', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '创建分类失败'));
  }
}

export async function updateLibraryCategory(
  request: UpdateCategoryRequest,
): Promise<LiteratureCategory> {
  try {
    return await invoke<LiteratureCategory>('library_update_category', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '更新分类失败'));
  }
}

export async function moveLibraryCategory(
  request: MoveCategoryRequest,
): Promise<LiteratureCategory> {
  try {
    return await invoke<LiteratureCategory>('library_move_category', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '移动分类失败'));
  }
}

export async function deleteLibraryCategory(categoryId: string): Promise<void> {
  try {
    await invoke('library_delete_category', { categoryId });
  } catch (error) {
    throw new Error(toErrorMessage(error, '删除分类失败'));
  }
}

export async function listLibraryPapers(
  request: ListPapersRequest = {},
): Promise<LiteraturePaper[]> {
  try {
    return await invoke<LiteraturePaper[]>('library_list_papers', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取文献列表失败'));
  }
}

/** SQL 分页查询（P2-1）：筛选/排序/分页在 SQLite 完成，返回当前筛选的完整匹配数。 */
export async function queryLibraryPapers(
  request: ListPapersRequest = {},
): Promise<QueryPapersResult> {
  try {
    return await invoke<QueryPapersResult>('library_query_papers', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取文献列表失败'));
  }
}

const ALL_PAPERS_PAGE_SIZE = 1000;

/**
 * 按当前筛选取全量文献（分页拉取，不受 library_list_papers 的 1000 条上限影响）。
 * 仅供必须持有完整快照的流程（阅读器跨文献跳转、批量任务）使用。
 */
export async function listAllLibraryPapers(
  request: ListPapersRequest = {},
): Promise<LiteraturePaper[]> {
  const papers: LiteraturePaper[] = [];
  const seenPaperIds = new Set<string>();
  let offset = 0;

  for (;;) {
    const result = await queryLibraryPapers({
      ...request,
      limit: ALL_PAPERS_PAGE_SIZE,
      offset,
    });

    for (const paper of result.papers) {
      if (!seenPaperIds.has(paper.id)) {
        seenPaperIds.add(paper.id);
        papers.push(paper);
      }
    }

    if (result.papers.length === 0 || offset + result.papers.length >= result.total) {
      return papers;
    }
    offset += result.papers.length;
  }
}

/** 单条文献查询：跨文献跳转时不再依赖被截断的列表快照。 */
export async function getLibraryPaper(paperId: string): Promise<LiteraturePaper | null> {
  try {
    return await invoke<LiteraturePaper | null>('library_get_paper', { paperId });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取文献失败'));
  }
}

/** 单篇列表摘要：阅读进度/收藏等增量刷新使用，不返回正文类大字段。 */
export async function getLibraryPaperSummary(paperId: string): Promise<PaperListSummary | null> {
  try {
    return await invoke<PaperListSummary | null>('library_get_paper_summary', { paperId });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取文献摘要失败'));
  }
}

/** 批量收藏、分档、添加或移除分类关系。整批更新在一个事务内完成。 */
export async function batchUpdateLibraryPapers(request: {
  paperIds: string[];
  isFavorite?: boolean;
  addCategoryId?: string;
  removeCategoryId?: string;
  tier?: PaperTier | null;
}): Promise<BatchUpdatePapersResult> {
  try {
    return await invoke<BatchUpdatePapersResult>('library_batch_update_papers', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '批量更新文献失败'));
  }
}

/** 在单个事务中删除文献记录，提交后清理用户勾选的托管文件。 */
export async function batchDeleteLibraryPapers(request: {
  paperIds: string[];
  deleteFiles?: boolean;
}): Promise<BatchDeletePapersResult> {
  try {
    const result = await invoke<BatchDeletePapersResult>('library_batch_delete_papers', { request });
    if (typeof window !== 'undefined' && Array.isArray(request.paperIds)) {
      for (const paperId of request.paperIds) {
        if (paperId) {
          emitRagIndexStatusUpdated({ documentKey: paperId });
        }
      }
      dispatchLibraryPapersDeleted(request.paperIds);
    }
    return result;
  } catch (error) {
    throw new Error(toErrorMessage(error, '批量删除文献失败'));
  }
}

export async function listLibraryTags(): Promise<import('../types/library').LibraryTagCount[]> {
  try {
    return await invoke<import('../types/library').LibraryTagCount[]>('library_list_tags');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取标签失败'));
  }
}

/** 详情表单 citationKey 查重索引；只传 id + key，不拉整库文献。 */
export async function listLibraryCitationKeys(): Promise<Array<{ id: string; citationKey: string }>> {
  try {
    return await invoke<Array<{ id: string; citationKey: string }>>('library_list_citation_keys');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取引用键失败'));
  }
}

/** 当前筛选的完整匹配计数（供全选三态与批量目标管理，P2-2）。 */
export async function countLibraryPapers(
  request: ListPapersRequest = {},
): Promise<number> {
  try {
    return await invoke<number>('library_count_papers', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '统计文献数量失败'));
  }
}

/** 与 queryLibraryPapers 同筛选同排序，分批枚举文献 id（供全选目标展开，P2-2）。 */
export async function listLibraryPaperIds(
  request: ListPapersRequest = {},
): Promise<string[]> {
  try {
    return await invoke<string[]>('library_list_paper_ids', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '枚举文献失败'));
  }
}

const PAPER_ID_PAGE_SIZE = 5000;

/** 按当前筛选枚举全部文献 id。只取 id，不水合详情；单页上限与 SQL 查询上限一致。 */
export async function listAllLibraryPaperIds(
  request: ListPapersRequest = {},
): Promise<string[]> {
  const ids: string[] = [];
  let offset = 0;

  for (;;) {
    const page = await listLibraryPaperIds({
      ...request,
      offset,
      limit: PAPER_ID_PAGE_SIZE,
    });
    ids.push(...page);
    if (page.length < PAPER_ID_PAGE_SIZE) {
      return ids;
    }

    offset += page.length;
  }
}

export async function reorderLibraryPapers(
  request: ReorderPapersRequest,
): Promise<void> {
  try {
    await invoke('library_reorder_papers', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '保存文献排序失败'));
  }
}

export async function importPdfsToLibrary(
  request: ImportPdfRequest,
): Promise<ImportedPdfResult[]> {
  try {
    return await invoke<ImportedPdfResult[]>('library_import_pdfs', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '导入 PDF 失败'));
  }
}

export async function assignPaperToLibraryCategory(
  request: AssignPaperCategoryRequest,
): Promise<LiteraturePaper> {
  try {
    return await invoke<LiteraturePaper>('library_assign_paper_category', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '移动文献到分类失败'));
  }
}

export async function setLibraryPaperCategories(
  request: SetPaperCategoriesRequest,
): Promise<LiteraturePaper> {
  try {
    return await invoke<LiteraturePaper>('library_set_paper_categories', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '保存文献分类失败'));
  }
}

export type UpdateLibraryPaperRequest = UpdatePaperRequest & {
  /** Compare membership inside the metadata transaction, including when a category deletion did not advance updatedAt. */
  expectedCategoryIds?: string[];
  /** Omit to preserve memberships, or send [] to clear them. Requires both snapshot guards. */
  categoryIds?: string[];
  sourceRevision?: number;
  expectedSourceRevision?: number;
};

export async function updateLibraryPaper(
  request: UpdateLibraryPaperRequest,
): Promise<LiteraturePaper> {
  try {
    return await invoke<LiteraturePaper>('library_update_paper', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '更新文献信息失败'));
  }
}

export interface LibraryRagMembershipResult {
  papers: Array<{ paperId: string; enabled: boolean; removed: boolean; updatedAt?: number }>;
  failures: Array<{ paperId: string; error: string }>;
}

export async function setLibraryRagMembership(
  paperIds: string[],
  enabled: boolean,
): Promise<LibraryRagMembershipResult> {
  try {
    const result = await invoke<LibraryRagMembershipResult>('library_set_rag_membership', {
      request: { paperIds, enabled },
    });

    if (typeof window !== 'undefined' && Array.isArray(result.papers) && result.papers.length > 0) {
      for (const paper of result.papers) {
        emitRagIndexStatusUpdated({ documentKey: paper.paperId });
      }
      dispatchLibraryRagMembershipUpdated(result.papers);
    }

    return result;
  } catch (error) {
    throw new Error(toErrorMessage(error, enabled ? '加入本地知识库失败' : '移出本地知识库失败'));
  }
}

export interface CategoryRagMembershipResult {
  categoryId: string;
  categoryName: string;
  enabled: boolean;
  totalPapers: number;
  updatedCount: number;
  sharedPaperCount: number;
  papers: Array<{ paperId: string; enabled: boolean; removed: boolean; updatedAt?: number }>;
  failures: Array<{ paperId: string; error: string }>;
}

export async function setCategoryRagMembership(
  categoryId: string,
  enabled: boolean,
): Promise<CategoryRagMembershipResult> {
  try {
    const result = await invoke<CategoryRagMembershipResult>('library_set_category_rag_membership', {
      request: { categoryId, enabled },
    });

    if (typeof window !== 'undefined' && Array.isArray(result.papers) && result.papers.length > 0) {
      for (const paper of result.papers) {
        emitRagIndexStatusUpdated({ documentKey: paper.paperId });
      }
      dispatchLibraryRagMembershipUpdated(result.papers);
    }

    return result;
  } catch (error) {
    throw new Error(toErrorMessage(error, enabled ? '将分类文献加入知识库失败' : '将分类文献移出知识库失败'));
  }
}

export interface ClearPaperRagIndexResult {
  paperId: string;
  removed: boolean;
}

export async function clearLibraryPaperRagIndex(
  paperId: string,
): Promise<ClearPaperRagIndexResult> {
  try {
    const result = await invoke<ClearPaperRagIndexResult>('library_clear_paper_rag_index', {
      request: { paperId },
    });

    if (typeof window !== 'undefined') {
      emitRagIndexStatusUpdated({ documentKey: result.paperId || paperId });
    }

    return result;
  } catch (error) {
    throw new Error(toErrorMessage(error, '清除文献索引失败'));
  }
}

export async function deleteLibraryPaper(
  request: DeletePaperRequest,
): Promise<void> {
  try {
    await invoke('library_delete_paper', { request });
    if (typeof window !== 'undefined' && request?.paperId) {
      emitRagIndexStatusUpdated({ documentKey: request.paperId });
      dispatchLibraryPapersDeleted([request.paperId]);
    }
  } catch (error) {
    throw new Error(toErrorMessage(error, '删除文献记录失败'));
  }
}

export async function relocateLibraryAttachment(
  request: RelocateAttachmentRequest,
): Promise<LiteratureAttachment> {
  try {
    return await invoke<LiteratureAttachment>('library_relocate_attachment', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '重新定位 PDF 文件失败'));
  }
}

export async function previewLibraryAttachmentChange(
  request: AttachmentChangePreviewRequest,
): Promise<AttachmentChangePreview> {
  try {
    return await invoke<AttachmentChangePreview>('library_preview_attachment_change', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '预览 PDF 附件操作失败'));
  }
}

export async function addLibraryAttachment(
  request: AddAttachmentRequest,
): Promise<AddAttachmentResult> {
  try {
    return await invoke<AddAttachmentResult>('library_add_attachment', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '添加附件失败'));
  }
}

export async function updateTranslatedPdfLanguages(
  request: UpdateTranslatedPdfLanguagesRequest,
): Promise<UpdateTranslatedPdfLanguagesResult> {
  try {
    return await invoke<UpdateTranslatedPdfLanguagesResult>(
      'library_update_translated_pdf_languages', { request },
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '更新译版语言失败'));
  }
}

export async function removeLibraryAttachment(
  request: RemoveAttachmentRequest,
): Promise<LiteraturePaper> {
  try {
    return await invoke<LiteraturePaper>('library_remove_attachment', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '移除附件失败'));
  }
}

export async function commitLibraryAttachmentChange(
  request: AttachmentChangeCommitRequest,
): Promise<AttachmentChangeResult> {
  try {
    const result = await invoke<AttachmentChangeResult>('library_commit_attachment_change', { request });
    if (typeof window !== 'undefined') {
      const paperId = result?.paperId || request?.paperId;
      if (paperId) {
        emitRagIndexStatusUpdated({ documentKey: paperId });
      }
    }
    return result;
  } catch (error) {
    throw new Error(toErrorMessage(error, '提交 PDF 附件操作失败'));
  }
}

export type HistoricalAttachmentStatus = 'available' | 'unlocatable' | 'hash-mismatch';

export interface AttachmentHistoryEntry {
  paperId: string;
  attachmentId: string;
  operationId: string;
  sourceRevision: number;
  kind: string;
  fileName: string | null;
  pageCount: number | null;
  contentHash: string | null;
  assetId: string | null;
  createdAt: number;
  detached: boolean;
  status: HistoricalAttachmentStatus;
  reason: string | null;
  storedPath: string | null;
  ownership: string | null;
  pendingReviewCount: number;
  excerpts: string[];
}

export interface ReopenHistoricalAttachmentResult {
  status: HistoricalAttachmentStatus;
  reason: string | null;
  paperId: string;
  attachmentId: string;
  operationId: string | null;
  fileName: string | null;
  pageCount: number | null;
  contentHash: string | null;
  actualHash: string | null;
  assetId: string | null;
  storedPath: string | null;
  ownership: string | null;
  detached: boolean;
  pendingReviewCount: number;
  excerpts: string[];
  suggestedActions: Array<'relocate' | 'reattach'>;
}

export function getAttachmentToolSummary(paperId: string) {
  return invoke<{ detachedCount: number; pendingReviewCount: number }>('library_attachment_tool_summary', { paperId });
}

export async function listAttachmentHistory(
  request: { paperId: string; detachedOnly?: boolean },
): Promise<AttachmentHistoryEntry[]> {
  try {
    return await invoke<AttachmentHistoryEntry[]>('library_list_attachment_history', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取解绑历史附件失败'));
  }
}

export async function reopenHistoricalAttachment(
  request: { paperId: string; attachmentId: string; operationId?: string },
): Promise<ReopenHistoricalAttachmentResult> {
  try {
    return await invoke<ReopenHistoricalAttachmentResult>('library_reopen_historical_attachment', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '重新打开历史附件失败'));
  }
}

export async function listSavedLibraryViews(): Promise<SavedLibraryView[]> {
  try {
    return await invoke<SavedLibraryView[]>('library_list_saved_views');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取智能视图失败'));
  }
}

export async function createSavedLibraryView(
  request: CreateSavedViewRequest,
): Promise<SavedLibraryView> {
  try {
    return await invoke<SavedLibraryView>('library_create_saved_view', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '创建智能视图失败'));
  }
}

export async function updateSavedLibraryView(
  request: UpdateSavedViewRequest,
): Promise<SavedLibraryView> {
  try {
    return await invoke<SavedLibraryView>('library_update_saved_view', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '更新智能视图失败'));
  }
}

export async function deleteSavedLibraryView(viewId: string): Promise<{ deleted: boolean }> {
  try {
    return await invoke<{ deleted: boolean }>('library_delete_saved_view', { viewId });
  } catch (error) {
    throw new Error(toErrorMessage(error, '删除智能视图失败'));
  }
}

export async function getLibraryPaperReferences(paperId: string): Promise<PaperReference[]> {
  try {
    return await invoke<PaperReference[]>('library_get_paper_references', { paperId });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取参考文献缓存失败'));
  }
}

export async function fetchLibraryPaperReferences(
  paperId: string,
  force = false,
): Promise<FetchPaperReferencesResult> {
  try {
    return await invoke<FetchPaperReferencesResult>('library_fetch_paper_references', { paperId, force });
  } catch (error) {
    throw new Error(toErrorMessage(error, '同步参考文献失败'));
  }
}

export async function fetchAllLibraryReferences(force = false): Promise<FetchAllReferencesResult> {
  try {
    return await invoke<FetchAllReferencesResult>('library_fetch_all_references', { force });
  } catch (error) {
    throw new Error(toErrorMessage(error, '批量同步参考文献失败'));
  }
}

export async function listenLibraryReferenceProgress(
  handler: (progress: LibraryReferenceProgress) => void,
): Promise<() => void> {
  return listen<LibraryReferenceProgress>(LIBRARY_REFERENCE_PROGRESS_EVENT, ({ payload }) => {
    if (payload) {
      handler(payload);
    }
  });
}

export async function backfillLibraryAuthorAffiliations(
  options: { paperIds?: string[]; force?: boolean } = {},
): Promise<BackfillAuthorAffiliationsResult> {
  try {
    return await invoke<BackfillAuthorAffiliationsResult>('library_backfill_author_affiliations', options);
  } catch (error) {
    throw new Error(toErrorMessage(error, '批量回填作者机构信息失败'));
  }
}

export async function listenLibraryAffiliationProgress(
  handler: (progress: LibraryAffiliationProgress) => void,
): Promise<() => void> {
  return listen<LibraryAffiliationProgress>(LIBRARY_AFFILIATION_PROGRESS_EVENT, ({ payload }) => {
    if (payload) {
      handler(payload);
    }
  });
}

export async function listAuthorAliases(): Promise<AuthorAlias[]> {
  try {
    return await invoke<AuthorAlias[]>('library_list_author_aliases');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取作者别名失败'));
  }
}

export async function upsertAuthorAlias(request: UpsertAuthorAliasRequest): Promise<AuthorAlias> {
  try {
    return await invoke<AuthorAlias>('library_upsert_author_alias', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '保存作者别名失败'));
  }
}

export async function deleteAuthorAlias(aliasKey: string): Promise<{ deleted: boolean }> {
  try {
    return await invoke<{ deleted: boolean }>('library_delete_author_alias', { aliasKey });
  } catch (error) {
    throw new Error(toErrorMessage(error, '删除作者别名失败'));
  }
}

export async function findAuthorVariantCandidates(
  limit = 30,
): Promise<AuthorVariantCandidateGroup[]> {
  try {
    return await invoke<AuthorVariantCandidateGroup[]>('library_find_author_variant_candidates', { limit });
  } catch (error) {
    throw new Error(toErrorMessage(error, '扫描作者名称变体失败'));
  }
}

export const suggestAuthorAliases = findAuthorVariantCandidates;
