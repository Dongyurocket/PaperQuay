export type LibraryImportMode = 'copy' | 'move' | 'keep';

export type PdfNamingPreset = 'clean-academic' | 'legacy-stable-hash' | 'citation-key' | 'custom';
export type PdfRegexScope = 'title' | 'titleZh' | 'author' | 'publication' | 'stem';
export type PdfRegexApplyTo = 'both' | 'original' | 'translated';
export type PdfNamingSyncPolicy = 'off' | 'prompt' | 'auto';

export interface PdfFilenameRegexRule {
  id: string;
  name: string;
  enabled: boolean;
  scope: PdfRegexScope;
  applyTo: PdfRegexApplyTo;
  pattern: string;
  flags: string;
  replacement: string;
}

export interface PdfNamingConfig {
  version: 1;
  preset: PdfNamingPreset;
  originalTemplate: string;
  translatedTemplate: string;
  preferChineseTitleForTranslated: boolean;
  stableIdSuffixPolicy: 'on-conflict' | 'always';
  maxLength: number;
  separator: '_' | '-' | ' ';
  titleCase: 'preserve' | 'lower' | 'title';
  authorStyle: 'first-surname' | 'first-full' | 'first-et-al';
  builtinNoiseCleanup: boolean;
  regexRules: PdfFilenameRegexRule[];
  syncOnMetadataUpdate: PdfNamingSyncPolicy;
  syncOnTranslatedLanguageUpdate: PdfNamingSyncPolicy;
}

export interface PdfNamingValidationError {
  field: string;
  ruleId?: string;
  message: string;
}

export interface PdfNamingValidationResult {
  valid: boolean;
  errors: PdfNamingValidationError[];
  warnings: string[];
  normalized: PdfNamingConfig;
  samples: {
    original: string;
    translated: string;
    translatedSideBySide: string;
  } | null;
}

export interface LibrarySettings {
  storageDir: string;
  translatedPdfDir?: string;
  zoteroLocalDataDir: string;
  importMode: LibraryImportMode;
  autoRenameFiles: boolean;
  fileNamingRule: string;
  pdfNamingConfig?: PdfNamingConfig;
  createCategoryFolders: boolean;
  folderWatchEnabled: boolean;
  preserveOriginalPath: boolean;
  openAlexEnabled: boolean;
  openAlexApiKey: string;
  openAlexMailto: string;
}

export interface LiteratureAuthor {
  id: string;
  name: string;
  givenName: string | null;
  familyName: string | null;
  affiliation?: string | null;
  rorId?: string | null;
  orcid?: string | null;
  sortOrder: number;
}

export interface LiteratureAuthorInput {
  id?: string | null;
  name: string;
  givenName?: string | null;
  familyName?: string | null;
  affiliation?: string | null;
  rorId?: string | null;
  orcid?: string | null;
}

export interface AuthorAlias {
  aliasKey: string;
  canonicalKey: string;
  canonicalName: string;
  canonicalOrcid: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertAuthorAliasRequest {
  aliasKey?: string;
  aliasName?: string;
  canonicalKey?: string;
  canonicalName: string;
  canonicalOrcid?: string | null;
}

export interface AuthorVariantCandidateGroup {
  surname: string;
  canonicalSuggestion: {
    canonicalKey: string;
    canonicalName: string;
    canonicalOrcid: string | null;
  };
  confidence: 'high' | 'medium' | 'low';
  highAmbiguitySurname: boolean;
  sharedCoAuthorCount: number;
  sharedInstitutionCount: number;
  totalPaperCount: number;
  variants: Array<{
    key: string;
    nameKey: string;
    name: string;
    orcid: string | null;
    paperCount: number;
    samplePaperIds: string[];
    affiliations: string[];
  }>;
  warning?: string;
}

export interface BackfillAuthorAffiliationsResult {
  total: number;
  updated: number;
  skipped: number;
  failed: number;
  updatedPaperIds: string[];
}

export interface LibraryAffiliationProgress {
  status: 'running' | 'done' | 'error';
  current: number;
  total: number;
  paperId?: string;
  title?: string;
  updated: number;
  skipped: number;
  failed: number;
  updatedAt: number;
}

export interface LiteratureTag {
  id: string;
  name: string;
  color: string | null;
}

export interface LiteratureCategory {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  isSystem: boolean;
  systemKey: 'all' | 'recent' | 'uncategorized' | 'favorites' | string | null;
  defaultRagEnabled?: boolean;
  createdAt: number;
  updatedAt: number;
  paperCount: number;
}

export interface LiteratureAttachment {
  id: string;
  paperId: string;
  kind: 'pdf' | 'translated-pdf' | 'version-pdf' | 'supplementary-pdf' | (string & {});
  label?: string | null;
  versionDate?: string | null;
  source?: string | null;
  pageCount?: number | null;
  ownership?: string | boolean | null;
  availability?: string;
  shared?: boolean;
  originalPath: string | null;
  storedPath: string;
  relativePath: string | null;
  language?: string | null;
  variant?: 'standard' | 'sbs' | string | null;
  fileName: string;
  mimeType: string;
  fileSize: number;
  contentHash: string | null;
  createdAt: number;
  missing: boolean;
}

export type LiteratureItemType =
  | 'journalArticle'
  | 'book'
  | 'bookSection'
  | 'conferencePaper'
  | 'thesis'
  | 'report'
  | 'preprint'
  | 'misc'
  | string;

export type PaperTier = 'T1' | 'T2' | 'T3' | 'ref' | 'archive';
export type PaperTierFilterValue = PaperTier | 'unassigned';

export interface SavedLibraryView {
  id: string;
  name: string;
  filterJson: string;
  filters: Record<string, unknown>;
  sortBy: ListPapersRequest['sortBy'] | null;
  sortDirection: 'asc' | 'desc' | null;
  pinned: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSavedViewRequest {
  name: string;
  filterJson?: string;
  filters?: Record<string, unknown>;
  sortBy?: ListPapersRequest['sortBy'] | null;
  sortDirection?: 'asc' | 'desc' | null;
  pinned?: boolean;
  sortOrder?: number;
}

export interface UpdateSavedViewRequest {
  id: string;
  name?: string;
  filterJson?: string;
  filters?: Record<string, unknown>;
  sortBy?: ListPapersRequest['sortBy'] | null;
  sortDirection?: 'asc' | 'desc' | null;
  pinned?: boolean;
  sortOrder?: number;
}

export interface LiteraturePaper {
  /** Older snapshots may lack the source state. Explicit null means no primary. */
  primaryAttachmentId?: string | null;
  sourceRevision?: number;
  sourcePaused?: boolean;
  sourceStatus?: 'missing' | 'single' | 'ambiguous';
  candidateAttachmentIds?: string[];
  id: string;
  title: string;
  titleZh: string | null;
  year: string | null;
  publication: string | null;
  doi: string | null;
  url: string | null;
  abstractText: string | null;
  itemType?: LiteratureItemType | null;
  tier?: PaperTier | null;
  publisher?: string | null;
  institution?: string | null;
  reportNumber?: string | null;
  volume?: string | null;
  issue?: string | null;
  pages?: string | null;
  isbn?: string | null;
  issn?: string | null;
  language?: string | null;
  citationKey?: string | null;
  keywords: string[];
  importedAt: number;
  updatedAt: number;
  lastReadAt: number | null;
  readingProgress: number;
  isFavorite: boolean;
  userNote: string | null;
  aiSummary: string | null;
  citation: string | null;
  source: 'local' | 'zotero' | string;
  sortOrder: number;
  authors: LiteratureAuthor[];
  tags: LiteratureTag[];
  categoryIds: string[];
  pageCount?: number | null;
  attachments: LiteratureAttachment[];
  /** 为 false 时不参与本地 RAG 索引。缺省视为加入。 */
  ragEnabled: boolean;
}

export interface PaperReference {
  id: string;
  paperId: string;
  seq: number;
  doi: string;
  title: string;
  authors: string;
  year: string;
  journal: string;
  volume: string;
  issue: string;
  pages: string;
  unstructured: string;
  fetchedAt: number;
}

export interface FetchPaperReferencesResult {
  paperId: string;
  fetched: number;
  skipped: boolean;
  references: PaperReference[];
}

export interface FetchAllReferencesResult {
  fetched: number;
  skipped: number;
  failed: number;
}

export interface LibraryReferenceProgress {
  status: 'running' | 'done' | 'error';
  current: number;
  total: number;
  paperId?: string;
  title?: string;
  fetched: number;
  skipped: number;
  failed: number;
  updatedAt?: number;
}

export interface LibrarySnapshot {
  settings: LibrarySettings;
  categories: LiteratureCategory[];
}

/**
 * 列表摘要：单篇增量刷新只返回这些字段，不含 abstract/doi/keywords 等
 * 正文类大字段。合并进已有行时必须逐字段覆盖，不能整体替换。
 */
export type PaperListSummary = Pick<
  LiteraturePaper,
  | 'id'
  | 'title'
  | 'titleZh'
  | 'year'
  | 'publication'
  | 'itemType'
  | 'tier'
  | 'primaryAttachmentId'
  | 'sourceRevision'
  | 'sourcePaused'
  | 'sourceStatus'
  | 'candidateAttachmentIds'
  | 'importedAt'
  | 'updatedAt'
  | 'lastReadAt'
  | 'readingProgress'
  | 'isFavorite'
  | 'aiSummary'
  | 'source'
  | 'sortOrder'
  | 'ragEnabled'
  | 'authors'
  | 'tags'
  | 'categoryIds'
  | 'attachments'
>;

export interface BatchUpdatePapersResult {
  papers: LiteraturePaper[];
  updated: number;
}

export interface BatchDeletePapersResult {
  deleted: number;
  ragFailures: Array<{ paperId: string; error: string }>;
  fileFailures?: Array<{ path: string; error: string }>;
}

export interface PdfAssetInventoryEntry {
  paperId: string;
  paperTitle: string;
  attachmentId: string;
  role: string;
  path: string;
  ownership: boolean;
  expectedHash: string | null;
  status: 'verified' | 'missing' | 'unreadable' | 'hash-mismatch' | string;
  byteLength: number | null;
  sha256: string | null;
}

export interface PdfAssetInventoryReport {
  createdAt: number;
  attachmentCount: number;
  verifiedCount: number;
  missingCount: number;
  unreadableCount: number;
  hashMismatchCount: number;
  uniqueVerifiedAssetCount: number;
  duplicateGroups: PdfAssetInventoryEntry[][];
  entries: PdfAssetInventoryEntry[];
}

export type PdfAssetRenameExecutionStatus =
  | 'rename'
  | 'unchanged'
  | 'skipped-external'
  | 'skipped-unauthorized'
  | 'skipped-missing'
  | 'blocked-active-job'
  | 'skipped-shared';

export interface PdfAssetNameOperation {
  paperId: string;
  paperTitle?: string;
  paperUpdatedAt?: number;
  attachmentId: string;
  role: string;
  language?: string | null;
  currentPath: string;
  currentFileName?: string;
  proposedPath: string;
  proposedFileName?: string;
  contentHash: string | null;
  fileSize?: number | null;
  action: 'unchanged' | 'rename-preview' | string;
  executionStatus?: PdfAssetRenameExecutionStatus;
  reason?: string;
  ownership: boolean;
  usedConflictSuffix?: boolean;
  isCaseOnlyRename?: boolean;
  hasSiblingJson?: boolean;
}

export interface PdfAssetNamePlanSummary {
  total: number;
  renameCount: number;
  originalRenameCount: number;
  translatedRenameCount: number;
  unchangedCount: number;
  externalCount: number;
  missingCount: number;
  blockedCount: number;
  sharedCount: number;
  unauthorizedCount: number;
}

export interface PdfAssetNamePlan {
  createdAt: number;
  namingVersion: number;
  planHash?: string;
  config?: PdfNamingConfig;
  operations: PdfAssetNameOperation[];
  renameCount: number;
  externalCount: number;
  summary?: PdfAssetNamePlanSummary;
}

export interface PdfAssetNamePlanRequest {
  paperIds?: string[];
  attachmentIds?: string[];
  roles?: Array<'original' | 'translated'>;
  overrideConfig?: Partial<PdfNamingConfig>;
  detectSiblingJson?: boolean;
}

export interface PdfAssetRenameApplyRequest {
  planHash: string;
  attachmentIds: string[];
  overrideConfig?: Partial<PdfNamingConfig>;
  scope?: PdfAssetNamePlanRequest;
}

export interface PdfAssetRenameItemResult {
  paperId: string;
  attachmentId: string;
  role: string;
  oldPath: string;
  newPath: string;
  oldFileName: string;
  newFileName: string;
  state: 'renamed' | 'unchanged' | 'skipped' | 'failed-locked' | 'failed' | 'rolled-back' | 'rollback-conflict';
  reason?: string;
  error?: string;
}

export interface PdfAssetRenameApplyResult {
  operationId: string;
  status: 'completed' | 'partial' | 'failed' | 'noop';
  renamedCount: number;
  skippedCount: number;
  failedCount: number;
  pathMap: Record<string, string>;
  updatedPapers: LiteraturePaper[];
  items: PdfAssetRenameItemResult[];
}

export interface PdfAssetRollbackResult {
  operationId: string;
  status: 'rolled-back' | 'partial' | 'failed';
  rolledBackCount: number;
  conflictCount: number;
  failedCount: number;
  pathMap: Record<string, string>;
  updatedPapers: LiteraturePaper[];
  items: PdfAssetRenameItemResult[];
}

export interface PdfAssetOperationSummary {
  operationId: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'rolled-back' | string;
  createdAt: number;
  updatedAt: number;
  plannedCount: number;
  renamedCount: number;
  failedCount: number;
  hasPendingTempFiles: boolean;
}

export interface ListPapersRequest {
  categoryId?: string | null;
  tagId?: string | null;
  search?: string | null;
  sortBy?: 'manual' | 'title' | 'year' | 'author' | 'tier' | 'importedAt' | 'updatedAt' | 'lastReadAt';
  sortDirection?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  /** true 只看已加入，false 只看已排除，null/缺省为全部。 */
  ragEnabled?: boolean | null;
  /**
   * 按 RAG 索引聚合状态筛选；已排除文献不参与（由 ragEnabled 表达）。
   * 缺省/null 表示不筛选。
   */
  ragStatus?: 'ready' | 'stale' | 'pending' | 'failed' | 'none' | null;
  favorite?: boolean | null;
  tagIds?: string[];
  tagMatchMode?: 'any' | 'all';
  excludeTagIds?: string[];
  tiers?: PaperTierFilterValue[];
  yearFrom?: number | null;
  yearTo?: number | null;
  itemTypes?: string[];
  readStatus?: 'unread' | 'reading' | 'finished' | null;
  readAfter?: number;
  hasPdf?: boolean | null;
  hasTranslatedPdf?: boolean | null;
  missingFile?: boolean | null;
  hasSummary?: boolean | null;
  /** true 只看 MinerU 已解析文献，false 只看未解析，null/缺省不限。 */
  mineruParsed?: boolean | null;
  mineruStatus?: 'parsed' | 'missing' | 'unknown' | null;
  source?: string | null;
  /** 空数组表示不匹配任何文献；缺省表示不限制。 */
  paperIds?: string[];
}

export interface LibraryTagCount {
  id: string;
  name: string;
  color: string | null;
  count: number;
}

/** SQL 分页查询结果（P2-1）：total 为当前筛选的完整匹配数，不受 offset/limit 限制。 */
export interface QueryPapersResult {
  papers: LiteraturePaper[];
  total: number;
  offset: number;
  limit: number;
  /** null=未按 RAG 状态筛选；false=RAG 库不可用，筛选结果按空/全部降级。 */
  ragStatusAvailable?: boolean | null;
}

export interface CreateCategoryRequest {
  name: string;
  parentId?: string | null;
  defaultRagEnabled?: boolean;
}

export interface UpdateCategoryRequest {
  id: string;
  name?: string | null;
  parentId?: string | null;
  sortOrder?: number | null;
  defaultRagEnabled?: boolean;
}

export interface MoveCategoryRequest {
  categoryId: string;
  parentId?: string | null;
  sortOrder?: number | null;
}

export interface ImportPdfMetadata {
  pageCount?: number;
  title?: string | null;
  year?: string | null;
  publication?: string | null;
  doi?: string | null;
  url?: string | null;
  abstractText?: string | null;
  itemType?: LiteratureItemType | null;
  publisher?: string | null;
  institution?: string | null;
  reportNumber?: string | null;
  volume?: string | null;
  issue?: string | null;
  pages?: string | null;
  isbn?: string | null;
  issn?: string | null;
  keywords?: string[] | null;
  tags?: string[] | null;
  authors?: string[] | null;
  authorDetails?: LiteratureAuthorInput[] | null;
  language?: string | null;
  citationKey?: string | null;
  tier?: PaperTier | null;
}

export interface ImportPdfRequest {
  paths: string[];
  targetCategoryId?: string | null;
  importMode?: LibraryImportMode | null;
  source?: 'local' | 'zotero';
  ragEnabled?: boolean | null;
  metadata?: Record<string, ImportPdfMetadata> | null;
}

export interface ImportedPdfResult {
  sourcePath: string;
  paper: LiteraturePaper | null;
  duplicated: boolean;
  existingPaperId: string | null;
  status: 'imported' | 'duplicate' | 'failed' | string;
  message: string;
}

export interface RelocateAttachmentRequest {
  attachmentId: string;
  newPath: string;
}

export interface AddAttachmentRequest {
  paperId: string;
  sourcePath: string;
  kind: 'translated-pdf';
  language?: string | null;
  variant?: 'standard' | 'default' | 'sbs' | '';
  replaceExisting?: boolean;
  replaceAttachmentId?: string | null;
  deleteReplacedFile?: boolean;
}

export interface AddAttachmentResult extends LiteraturePaper {
  attachmentOutcome?: {
    status: 'added' | 'duplicate' | 'replaced';
    attachmentId: string;
  };
}

export interface TranslatedPdfLanguageChange {
  paperId: string;
  attachmentId: string;
  /** Exact raw value observed in the preview; null and '' remain distinct. */
  expectedLanguage: string | null;
  /** null explicitly clears the language. */
  language: string | null;
}

export interface UpdateTranslatedPdfLanguagesRequest {
  changes: TranslatedPdfLanguageChange[];
}

export interface UpdateTranslatedPdfLanguagesResult {
  changedCount: number;
  papers: LiteraturePaper[];
}

export interface RemoveAttachmentRequest {
  attachmentId: string;
  deleteFile?: boolean;
}

export type AttachmentChangeAction =
  | 'attach-original' | 'replace' | 'remove' | 'relocate' | 'swap' | 'demote'
  | 'set-primary' | 'attach-version' | 'attach-supplementary' | 'update-version'
  | 'update-translation' | 'replace-translation' | 'attach-translation';

export interface AttachmentChangePreviewRequest {
  paperId: string;
  action: AttachmentChangeAction;
  attachmentId?: string;
  originalAttachmentId?: string | null;
  sourcePath?: string;
  newPath?: string;
  importMode?: 'copy' | 'keep';
  oldDisposition?: 'detach' | 'translated' | 'delete' | 'version';
  language?: string | null;
  variant?: 'standard' | 'sbs';
  deleteFile?: boolean;
  rebuild?: boolean;
  label?: string;
  versionDate?: string;
  source?: string;
}

export interface AttachmentPreviewFile {
  id?: string;
  fileName: string;
  storedPath: string;
  pageCount?: number | null;
  fileSize?: number | null;
  contentHash?: string | null;
  title?: string | null;
  doi?: string | null;
  language?: string | null;
  ownership?: LiteratureAttachment['ownership'];
  shared?: boolean;
  attachmentId?: string;
}

export interface AttachmentChangePreview {
  previewVersion: string;
  paperId: string;
  action: AttachmentChangeAction;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  affectedFiles: AttachmentPreviewFile[];
  duplicateAttachmentId?: string;
  affectedAttachments?: Array<{
    attachmentId: string;
    fileName: string;
    disposition: string;
    beforeTranslation: { language: string | null; variant: 'standard' | 'sbs' } | null;
    afterTranslation: { language: string | null; variant: 'standard' | 'sbs' } | null;
  }>;
  affectedLocators: Array<Record<string, unknown>> | Record<string, unknown>;
  affectedJobs: Array<Record<string, unknown>> | Record<string, unknown>;
  warnings: string[];
  blockedReasons: string[];
  expectedUpdatedAt: number;
}

export interface AttachmentChangeCommitRequest extends AttachmentChangePreviewRequest {
  previewVersion: string;
  expectedUpdatedAt: number;
  requestId: string;
}

export interface AttachmentChangeResult {
  operationId: string;
  paperId: string;
  updatedAt: number;
  primaryAttachmentId: string | null;
  sourceRevision: number;
  attachments: LiteratureAttachment[];
  deletedFile: boolean;
  warnings: string[];
  indexStatus: string;
  reviewCount: number | null;
}

export interface AssignPaperCategoryRequest {
  paperId: string;
  categoryId: string;
}

export interface SetPaperCategoriesRequest {
  paperId: string;
  categoryIds: string[];
}

export interface UpdatePaperRequest {
  paperId: string;
  /** 读取详情时的 updatedAt；外部已更新时保存会被拒绝（PAPER_CONFLICT）。 */
  expectedUpdatedAt?: number;
  title?: string | null;
  titleZh?: string | null;
  year?: string | null;
  publication?: string | null;
  doi?: string | null;
  url?: string | null;
  abstractText?: string | null;
  itemType?: LiteratureItemType | null;
  publisher?: string | null;
  institution?: string | null;
  reportNumber?: string | null;
  volume?: string | null;
  issue?: string | null;
  pages?: string | null;
  isbn?: string | null;
  issn?: string | null;
  keywords?: string[] | null;
  tags?: string[] | null;
  authors?: string[] | null;
  authorDetails?: LiteratureAuthorInput[] | null;
  language?: string | null;
  citationKey?: string | null;
  tier?: PaperTier | null;
  userNote?: string | null;
  aiSummary?: string | null;
  citation?: string | null;
  isFavorite?: boolean | null;
}

export interface DeletePaperRequest {
  paperId: string;
  deleteFiles?: boolean;
}

export type LiteraturePaperTaskKind = 'mineru' | 'translation' | 'overview';

export type LiteraturePaperTaskStatus = 'running' | 'success' | 'error';

export interface LiteraturePaperTaskState {
  kind: LiteraturePaperTaskKind;
  status: LiteraturePaperTaskStatus;
  label: string;
  message: string;
  completed?: number | null;
  total?: number | null;
  updatedAt: number;
}

export interface ReorderPapersRequest {
  paperIds: string[];
}
