import { invoke } from '../platform/electron/core.ts';
import { listen } from '../platform/electron/event.ts';
import type {
  PdfSource,
  QaSynthesisChapterProgress,
  RagDocumentOutlineTreeResponse,
  RagDocumentOverviewPayload,
  RagLongDocType,
  RagOverviewChapterCard,
  RagOverviewEstimate,
  RagOverviewExportNoteResult,
  RagOverviewGranularity,
  RagOverviewProgressEvent,
  RagOverviewSubSectionSummary,
  RagRefreshDocumentStructureResult,
  RagSetLongDocOverrideResult,
  RerankProvider,
} from '../types/reader';

export interface AppDefaultPaths {
  executableDir: string;
  configPath: string;
  mineruCacheDir: string;
  remotePdfDownloadDir: string;
}

export type PathAuthorizationReason =
  | 'default'
  | 'configured'
  | 'dialog-approved'
  | 'known-attachment'
  | 'missing-approval'
  | 'missing'
  | 'unsafe'
  | 'unavailable';

export interface PathAuthorizationStatusEntry {
  path: string;
  exists: boolean;
  authorized: boolean;
  reason: PathAuthorizationReason;
}

export interface PathAuthorizationStatus {
  storageDir: PathAuthorizationStatusEntry;
  translatedPdfDir: PathAuthorizationStatusEntry;
  mineruCacheDir: PathAuthorizationStatusEntry;
  notesVaultDir?: PathAuthorizationStatusEntry;
}

export interface LocalDirectoryFileEntry {
  path: string;
  name: string;
  size: number;
  modifiedAtMs: number;
  role?: string;
}

export interface CapturedScreenshot {
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface MineruCacheDirectoryPreparation {
  directory: string;
  created: boolean;
  markerPath: string;
  entryCount: number;
  migratedCount: number;
  skippedCount: number;
  /** 旧目录不可读时跳过迁移的原因；selection 本身仍然成功。 */
  migrationSkippedReason?: string;
  looseOutputFilesIgnored: boolean;
  errors: Array<{
    name: string;
    message: string;
  }>;
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === 'string') {
    return error;
  }

  return fallback;
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';

  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }

  return btoa(binary);
}

function decodeAscii(bytes: Uint8Array): string {
  let text = '';

  for (let index = 0; index < bytes.length; index += 1) {
    text += String.fromCharCode(bytes[index]);
  }

  return text;
}

function assertProbablyCompletePdf(bytes: Uint8Array, sourceLabel: string): void {
  const head = decodeAscii(bytes.slice(0, Math.min(bytes.length, 1024)));
  const tail = decodeAscii(bytes.slice(Math.max(0, bytes.length - 8192)));

  if (!head.includes('%PDF-') || !tail.includes('%%EOF')) {
    throw new Error(`PDF 读取不完整或文件已损坏: ${sourceLabel}`);
  }
}

export async function selectLocalPdfSource(): Promise<PdfSource> {
  try {
    const path = await invoke<string | null>('select_pdf_file');

    return path ? { kind: 'local-path', path } : null;
  } catch (error) {
    throw new Error(toErrorMessage(error, '选择 PDF 文件失败'));
  }
}

export async function selectLocalMineruJsonPath(): Promise<string | null> {
  try {
    return await invoke<string | null>('select_json_file');
  } catch (error) {
    throw new Error(toErrorMessage(error, '选择 MinerU JSON 文件失败'));
  }
}

export async function selectChatAttachmentPaths(
  kind: 'image' | 'file' = 'file',
): Promise<string[]> {
  try {
    return (await invoke<string[] | null>('select_attachment_files', { kind })) ?? [];
  } catch (error) {
    throw new Error(toErrorMessage(error, '选择问答附件失败'));
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  try {
    await invoke('open_external_url', { url });
  } catch (error) {
    throw new Error(toErrorMessage(error, '打开外部链接失败'));
  }
}

export async function captureSystemScreenshot(): Promise<CapturedScreenshot | null> {
  try {
    return await invoke<CapturedScreenshot | null>('capture_system_screenshot');
  } catch (error) {
    throw new Error(toErrorMessage(error, '调用系统截图失败'));
  }
}

export async function cancelSystemScreenshot(): Promise<boolean> {
  try {
    return Boolean(await invoke<boolean>('capture_system_screenshot_cancel'));
  } catch {
    return false;
  }
}

export async function selectDirectory(title?: string): Promise<string | null> {
  try {
    return await invoke<string | null>('select_directory', { title });
  } catch (error) {
    throw new Error(toErrorMessage(error, '选择目录失败'));
  }
}

export async function prepareMineruCacheDir(
  directory: string,
  previousDirectory?: string,
): Promise<MineruCacheDirectoryPreparation> {
  try {
    return await invoke<MineruCacheDirectoryPreparation>('prepare_mineru_cache_dir', {
      directory,
      previousDirectory: previousDirectory ?? '',
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, `准备 MinerU 缓存目录失败: ${directory}`));
  }
}

export async function listLocalDirectoryFiles(
  directory: string,
  extensionFilter?: string,
): Promise<LocalDirectoryFileEntry[]> {
  try {
    return await invoke<LocalDirectoryFileEntry[]>('list_directory_files', {
      directory,
      extensionFilter: extensionFilter ?? null,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, `读取目录失败: ${directory}`));
  }
}

export async function selectSavePdfPath(options?: {
  suggestedFileName?: string;
  initialDirectory?: string;
}): Promise<string | null> {
  try {
    return await invoke<string | null>('select_save_pdf_path', {
      suggestedFileName: options?.suggestedFileName ?? null,
      initialDirectory: options?.initialDirectory ?? null,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '选择 PDF 保存路径失败'));
  }
}

export async function selectSaveFilePath(options?: {
  suggestedFileName?: string;
  initialDirectory?: string;
  filterName?: string;
  extensions?: string[];
}): Promise<string | null> {
  try {
    return await invoke<string | null>('select_save_file_path', {
      suggestedFileName: options?.suggestedFileName ?? null,
      initialDirectory: options?.initialDirectory ?? null,
      filterName: options?.filterName ?? null,
      extensions: options?.extensions ?? null,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '选择保存路径失败'));
  }
}

export type RevealLocalPathResult =
  | { ok: true; kind: 'file' | 'directory' }
  | { ok: false; reason: 'missing' | 'error'; message?: string };

/** 在系统文件管理器中定位文件（目录则直接打开）；仅限文库相关目录。 */
export async function revealLocalPath(path: string): Promise<RevealLocalPathResult> {
  try {
    return await invoke<RevealLocalPathResult>('reveal_path', { path });
  } catch (error) {
    throw new Error(toErrorMessage(error, `Failed to reveal path: ${path}`));
  }
}

export async function localPathExists(path: string): Promise<boolean> {
  try {
    return await invoke<boolean>('path_exists', { path });
  } catch {
    return false;
  }
}

export async function localPathsExist(paths: string[]): Promise<boolean[]> {
  if (paths.length === 0) {
    return [];
  }

  try {
    const result = await invoke<boolean[]>('paths_exist', { paths });
    return Array.isArray(result) ? result.map(Boolean) : paths.map(() => false);
  } catch {
    return paths.map(() => false);
  }
}

export async function getAppDefaultPaths(): Promise<AppDefaultPaths> {
  try {
    return await invoke<AppDefaultPaths>('get_app_default_paths');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取应用默认路径失败'));
  }
}

/**
 * 只读查询文库/译版/MinerU/笔记 Vault 目录的授权状态。升级后自定义目录没有
 * `.paperquay-approved-roots.json` 记录时返回 missing-approval，设置页据此
 * 提示用户重新选择目录（select_directory 会登记授权）。
 */
export async function getPathAuthorizationStatus(): Promise<PathAuthorizationStatus> {
  try {
    return await invoke<PathAuthorizationStatus>('path_authorization_status');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取目录授权状态失败'));
  }
}

export async function readLocalTextFile(path: string): Promise<string> {
  try {
    return await invoke<string>('read_text_file', { path });
  } catch (error) {
    throw new Error(toErrorMessage(error, `读取文本文件失败: ${path}`));
  }
}

export async function readLocalTextFileIfExists(path: string): Promise<string | null> {
  try {
    return await invoke<string | null>('read_text_file_if_exists', { path });
  } catch (error) {
    throw new Error(toErrorMessage(error, `Failed to read text file: ${path}`));
  }
}

export async function writeLocalTextFile(path: string, content: string): Promise<void> {
  try {
    await invoke('write_text_file', { path, content });
  } catch (error) {
    throw new Error(toErrorMessage(error, `写入文本文件失败: ${path}`));
  }
}

/**
 * 删除一个文本缓存文件。主进程只接受已授权写入根目录下的 `.json`，
 * 返回 false 表示文件本来就不存在。
 */
export async function deleteLocalTextFile(path: string): Promise<boolean> {
  try {
    return Boolean(await invoke<boolean>('delete_text_file', { path }));
  } catch (error) {
    throw new Error(toErrorMessage(error, `删除文本文件失败: ${path}`));
  }
}

export async function readLocalBinaryFile(path: string): Promise<Uint8Array> {
  try {
    const base64 = await invoke<string>('read_binary_file_base64', { path });

    return decodeBase64(base64);
  } catch (error) {
    throw new Error(toErrorMessage(error, `读取二进制文件失败: ${path}`));
  }
}

/**
 * MinerU 资源只能通过缓存目录 + 相对引用读取：主进程会做字符串层拒绝与
 * realpath 包含校验，渲染层不再持有任意绝对路径的读取能力。
 */
export async function readMineruAssetBytes(
  cacheDir: string,
  assetPath: string,
): Promise<Uint8Array> {
  try {
    const base64 = await invoke<string>('read_mineru_asset_base64', { cacheDir, assetPath });

    return decodeBase64(base64);
  } catch (error) {
    throw new Error(toErrorMessage(error, `读取 MinerU 资源失败: ${assetPath}`));
  }
}

export async function readMineruRepairPatch(directory: string, pdfPath?: string) {
  return invoke<{ sourceSignature: string; pdfFingerprint: string; patch: unknown; fallbackOriginPdfPath: string | null }>(
    'read_mineru_repair_patch', { directory, pdfPath },
  );
}

export async function writeMineruRepairPatch(directory: string, patch: unknown) {
  return invoke<{ saved: boolean; path: string }>('write_mineru_repair_patch', { directory, patch });
}

export async function writeLocalBinaryFile(path: string, data: Uint8Array): Promise<void> {
  try {
    await invoke('write_binary_file_base64', {
      path,
      contentBase64: encodeBase64(data),
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, `写入二进制文件失败: ${path}`));
  }
}

export async function downloadRemoteFileToPath(
  url: string,
  path: string,
  headers?: Record<string, string>,
): Promise<void> {
  try {
    await invoke('download_remote_file_to_path', {
      url,
      path,
      headers: headers ?? null,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, `下载远程文件失败: ${path}`));
  }
}

export interface PdfTextPageEntry {
  pageNumber: number;
  text: string;
  charCount: number;
}

export interface PdfExtractTextPagesOptions {
  startPage?: number;
  endPage?: number;
  maxPages?: number;
}

export interface PdfExtractTextPagesResult {
  pageCount: number;
  startPage: number;
  endPage: number;
  hasMore: boolean;
  pages: PdfTextPageEntry[];
}

export interface PdfOutlineNodeEntry {
  title: string;
  pageNumber: number | null;
  items: PdfOutlineNodeEntry[];
}

export interface PdfExtractOutlineResult {
  pageCount: number;
  outline: PdfOutlineNodeEntry[];
}

export interface PdfHealthProbePageEntry {
  pageNumber: number;
  charCount: number;
  textPreview?: string;
}

export interface PdfHealthProbeMainResult {
  pageCount: number;
  sampledPages: number;
  totalSampledChars: number;
  avgCharsPerPage: number;
  emptySampledPages: number;
  fileSizeBytes: number;
  pages: PdfHealthProbePageEntry[];
}

export function isDesktopBridgeAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.paperquay?.invoke === 'function';
}

export async function extractPdfTextPages(
  path: string,
  options?: PdfExtractTextPagesOptions,
): Promise<PdfExtractTextPagesResult> {
  if (!isDesktopBridgeAvailable()) {
    throw new Error('PaperQuay Electron bridge is not available');
  }

  try {
    const payload: Record<string, unknown> = { path };
    if (options?.startPage !== undefined) payload.startPage = options.startPage;
    if (options?.endPage !== undefined) payload.endPage = options.endPage;
    if (options?.maxPages !== undefined) payload.maxPages = options.maxPages;

    return await invoke<PdfExtractTextPagesResult>('pdf_extract_text_pages', payload);
  } catch (error) {
    throw new Error(toErrorMessage(error, `主进程提取 PDF 文本失败: ${path}`));
  }
}

export async function extractPdfOutline(path: string): Promise<PdfExtractOutlineResult> {
  if (!isDesktopBridgeAvailable()) {
    throw new Error('PaperQuay Electron bridge is not available');
  }

  try {
    return await invoke<PdfExtractOutlineResult>('pdf_extract_outline', { path });
  } catch (error) {
    throw new Error(toErrorMessage(error, `主进程提取 PDF 目录失败: ${path}`));
  }
}

export async function probePdfHealthMain(
  path: string,
  samplePages?: number,
): Promise<PdfHealthProbeMainResult> {
  if (!isDesktopBridgeAvailable()) {
    throw new Error('PaperQuay Electron bridge is not available');
  }

  try {
    const payload: Record<string, unknown> = { path };
    if (samplePages !== undefined) payload.samplePages = samplePages;

    return await invoke<PdfHealthProbeMainResult>('pdf_health_probe', payload);
  } catch (error) {
    throw new Error(toErrorMessage(error, `主进程 PDF 文本健康探测失败: ${path}`));
  }
}

export async function loadPdfBinary(source: PdfSource): Promise<Uint8Array | null> {
  if (!source) {
    return null;
  }

  if (source.kind === 'local-path') {
    const bytes = await readLocalBinaryFile(source.path);
    assertProbablyCompletePdf(bytes, source.path);

    return bytes;
  }

  const response = await fetch(source.url, {
    headers: source.headers,
  });

  if (!response.ok) {
    throw new Error(`远程 PDF 加载失败: ${response.status}`);
  }

  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  assertProbablyCompletePdf(bytes, source.fileName || source.url);

  return bytes;
}

export interface MineruCloudParseOptions {
  requestId?: string;
  apiToken?: string;
  apiTokens?: string[];
  apiBaseUrl?: string;
  pdfPath: string;
  extractDir?: string;
  language?: string;
  modelVersion?: string;
  enableFormula?: boolean;
  enableTable?: boolean;
  isOcr?: boolean;
  timeoutSecs?: number;
  pollIntervalSecs?: number;
}

export interface MineruCloudParseResult {
  requestId?: string;
  taskId?: string;
  batchId: string;
  dataId: string;
  fileName: string;
  state: string;
  fullZipUrl: string;
  usedToken?: string;
  contentJsonText: string | null;
  middleJsonText: string | null;
  markdownText: string | null;
  assetRootDir: string | null;
  contentJsonPath: string | null;
  middleJsonPath: string | null;
  markdownPath: string | null;
  layoutJsonPath: string | null;
  zipEntries: string[];
  deliveredByPath?: boolean;
  mergedContentBytes?: number;
  pageCount?: number;
  blockCount?: number;
  mineruBackend?: string;
  mineruOcrEnable?: boolean;
  mineruVersion?: string;
}

export interface CancelMineruCloudParseResult {
  ok: boolean;
  cancelled: boolean;
  requestId: string;
}

export async function runMineruCloudParse(
  options: MineruCloudParseOptions,
): Promise<MineruCloudParseResult> {
  try {
    return await invoke<MineruCloudParseResult>('run_mineru_cloud_parse', { options });
  } catch (error) {
    throw new Error(toErrorMessage(error, '调用 MinerU 云端解析失败'));
  }
}

export async function cancelMineruCloudParse(
  requestId: string,
): Promise<CancelMineruCloudParseResult> {
  const normalizedRequestId = requestId.trim();
  if (!normalizedRequestId) {
    return { ok: false, cancelled: false, requestId: '' };
  }
  try {
    return await invoke<CancelMineruCloudParseResult>('cancel_mineru_cloud_parse', {
      requestId: normalizedRequestId,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '取消 MinerU 云端解析失败'));
  }
}

export interface MineruCacheRepairReport {
  directory: string;
  imageFileCount: number;
  scannedFiles: string[];
  changedFiles: string[];
  scannedRefs: number;
  fixed: number;
  unresolved: number;
  unresolvedSamples: string[];
}

export interface MineruCachePruneReport {
  rootDir: string;
  dryRun: boolean;
  scannedDirs: number;
  affectedDirs: number;
  orphanCount: number;
  reclaimableBytes: number;
  deletedCount: number;
  freedBytes: number;
  failedCount: number;
  samplePaths: string[];
}

export async function pruneMineruCacheOrphans(
  rootDir: string,
  dryRun = true,
): Promise<MineruCachePruneReport> {
  try {
    return await invoke<MineruCachePruneReport>('prune_mineru_cache_orphans', { rootDir, dryRun });
  } catch (error) {
    throw new Error(toErrorMessage(error, '扫描并清理冗余 MinerU 缓存失败'));
  }
}

/**
 * 修复解析缓存中指向不存在文件的图片引用。
 * 幂等：已经正确的引用不会被改写，可安全地在每次打开文档前调用。
 */
export async function repairMineruCacheImages(
  directory: string,
): Promise<MineruCacheRepairReport> {
  try {
    return await invoke<MineruCacheRepairReport>('repair_mineru_cache_images', { directory });
  } catch (error) {
    throw new Error(toErrorMessage(error, '修复解析缓存图片引用失败'));
  }
}

export interface MineruParseEditBlockRecord {
  hash: string;
  text?: string;
  deleted?: boolean;
}

export interface MineruParseEditsPayload {
  version: number;
  updatedAt: string;
  blocks: Record<string, MineruParseEditBlockRecord>;
}

/** 读取某个解析路径下的手动编辑表；文件不存在时返回空表。 */
export async function readMineruParseEdits(
  parsePath: string,
): Promise<MineruParseEditsPayload> {
  try {
    return await invoke<MineruParseEditsPayload>('read_parse_edits', { parsePath });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取识别结果编辑失败'));
  }
}

/** 保存手动编辑表；空表会删除文件。 */
export async function writeMineruParseEdits(
  parsePath: string,
  blocks: Record<string, MineruParseEditBlockRecord>,
): Promise<{ saved: boolean; count: number }> {
  try {
    return await invoke<{ saved: boolean; count: number }>('write_parse_edits', {
      parsePath,
      blocks,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '保存识别结果编辑失败'));
  }
}

export interface MineruReparsePreparation {
  directory: string;
  removedStaleBackups: string[];
  backups: Array<{ name: string; backupName: string }>;
  removedFiles: string[];
}

/**
 * 强制重新识别前的准备：备份译文/摘要/图片并清理上一次的解析产物。
 * 译文按 blockId 索引，重新识别后顺序会变，必须隔离而不能沿用。
 */
export async function prepareMineruReparse(
  directory: string,
): Promise<MineruReparsePreparation> {
  try {
    return await invoke<MineruReparsePreparation>('prepare_mineru_reparse', { directory });
  } catch (error) {
    throw new Error(toErrorMessage(error, '准备重新识别失败'));
  }
}

/** 重新识别成功后清理备份代；失败时保留备份以便回退。 */
export async function finishMineruCacheReparse(
  directory: string,
  success: boolean,
): Promise<{ directory: string; removed: string[] }> {
  try {
    return await invoke<{ directory: string; removed: string[] }>('finish_mineru_cache_reparse', {
      directory,
      success,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '清理重新识别备份失败'));
  }
}

export interface RagRerankTestOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  provider?: RerankProvider;
  timeoutSeconds?: number;
}

export interface RagRerankTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  provider?: string;
  model?: string;
  endpoint?: string;
  statusCode?: number;
}

export async function testRagRerankEndpoint(
  options: RagRerankTestOptions,
): Promise<RagRerankTestResult> {
  try {
    const payload: RagRerankTestOptions = {
      baseUrl: options.baseUrl.trim(),
      apiKey: options.apiKey.trim(),
      model: options.model.trim(),
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
    };
    return await invoke<RagRerankTestResult>('rag_test_rerank_endpoint', {
      options: payload,
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '测试重排接口连通性失败'));
  }
}

export interface ApprovedRoot {
  path: string;
  access: 'read' | 'write' | 'readwrite';
  source?: string;
  addedAt?: number;
}

export function listApprovedRoots() {
  return invoke<{ roots: ApprovedRoot[] }>('path_list_approved_roots', {});
}

export function revokeApprovedRoot(path: string) {
  return invoke<{ revoked: boolean; roots: ApprovedRoot[] }>('path_revoke_approved_root', { path });
}

export const RAG_OVERVIEW_PROGRESS_EVENT = 'paperquay://overview-progress';
export const QA_STREAM_PROGRESS_EVENT = 'paperquay://qa-stream';

export interface GetRagDocumentOutlineTreeOptions {
  documentKey: string;
  sourceType?: string | null;
  maxDepth?: number | null;
  parentNodeId?: string | null;
  offset?: number;
  limit?: number;
  query?: string | null;
  excludedDocumentKeys?: string[];
}

export interface SetRagLongDocOverrideOptions {
  documentKey: string;
  sourceType?: string | null;
  override: boolean | string | null;
}

export type RagOverviewSynthesisMode =
  | 'full'
  | 'executive_only'
  | 'selected_chapters'
  | 'repair_corrupted';

export type RagOverviewCompleteness = 'full' | 'executive_only' | 'partial' | 'none';

export type RagOutlineSectionSubRole =
  | 'cover_copyright'
  | 'marketing_front'
  | 'formula_sheet'
  | 'preface_abstract'
  | 'toc_echo'
  | 'exercises'
  | 'standard_body';

export interface RagOverviewEstimateV2 extends RagOverviewEstimate {
  topLevelChapterCount?: number;
  totalSynthesisTasks?: number;
  leafUnitCount?: number;
  chapterRollupCount?: number;
  rollupFromCachedCount?: number;
  filteredContentCount?: number;
  filteredNoiseCount?: number;
  estimatedOutputTokensLow?: number;
  estimatedOutputTokensHigh?: number;
}

export interface RagOverviewSubSectionSummaryV2 extends RagOverviewSubSectionSummary {
  subRole?: RagOutlineSectionSubRole | string;
  keyEquationsOrTables?: string[];
  corrupted?: boolean;
  summaryStatus?: string;
}

export interface RagOverviewChapterCardV2 extends Omit<RagOverviewChapterCard, 'subSections'> {
  subRole?: RagOutlineSectionSubRole | string;
  corrupted?: boolean;
  subSections?: RagOverviewSubSectionSummaryV2[];
}

export interface RagDocumentOverviewPayloadV2
  extends Omit<RagDocumentOverviewPayload, 'structureSource' | 'chapters'> {
  longDocOverride?: boolean | null;
  structureSource?: string;
  activeRequestId?: string | null;
  completeness?: RagOverviewCompleteness;
  granularity?: RagOverviewGranularity;
  corruptedSummaryCount?: number;
  corruptedNodeIds?: string[];
  executiveSummaryCorrupted?: boolean;
  existingOverviewNoteIds?: string[];
  chapters: RagOverviewChapterCardV2[];
}

export interface RagOverviewExportNoteResultV2 extends RagOverviewExportNoteResult {
  existingNoteIds?: string[];
  corruptedSkippedCount?: number;
}

export interface RagRefreshDocumentStructureResultV2 extends RagRefreshDocumentStructureResult {
  previousChapterCount?: number;
  nextChapterCount?: number;
  previousStructureSource?: string;
  nextStructureSource?: string;
}

export type PauseRagDocumentOverviewOptions =
  | string
  | {
      requestId?: string | null;
      documentKey?: string | null;
      sourceType?: string | null;
    };

export interface EstimateRagDocumentOverviewOptions {
  documentKey: string;
  sourceType?: string | null;
  docType?: RagLongDocType | null;
  modelKey?: string | null;
  includeCompleted?: boolean;
  excludeRoles?: string[];
  excludedDocumentKeys?: string[];
  sourceRevision?: number;
  expectedSourceSignature?: string;
  granularity?: RagOverviewGranularity;
}

export interface GenerateRagDocumentOverviewOptions {
  requestId?: string | null;
  documentKey: string;
  sourceType?: string | null;
  docType?: RagLongDocType | null;
  paperTitle?: string | null;
  llmConfig?: Record<string, unknown> | null;
  modelKey?: string | null;
  responseLanguage?: string | null;
  concurrency?: number;
  overviewLowReasoning?: boolean;
  forceRegenerate?: boolean;
  synthesisMode?: RagOverviewSynthesisMode;
  targetChapterIds?: string[];
  excludeRoles?: string[];
  excludedDocumentKeys?: string[];
  timeoutMs?: number;
  sourceRevision?: number;
  expectedSourceSignature?: string;
  expectedStructureFingerprint?: string;
  granularity?: RagOverviewGranularity;
}

export interface RefreshRagDocumentStructureOptions {
  documentKey: string;
  sourceType?: string;
  sourceRevision?: number;
  expectedSourceSignature?: string;
  expectedStructureFingerprint?: string;
  docType?: RagLongDocType;
  useAiArbitration?: boolean;
  llmConfig?: Record<string, unknown> | null;
}

export interface GetRagDocumentOverviewOptions {
  documentKey: string;
  sourceType?: string | null;
  excludeRoles?: string[];
  excludedDocumentKeys?: string[];
}

export interface ExportRagOverviewToNoteOptions {
  paperId?: string | null;
  paperTitle?: string | null;
  documentKey: string;
  sourceType?: string | null;
  locale?: string | null;
  folderId?: string | null;
  tags?: string[];
  excludedDocumentKeys?: string[];
  scope?: 'executive_and_body' | 'all';
  existingNoteId?: string | null;
  mode?: 'create' | 'update';
  skipCorrupted?: boolean;
}

function stripUndefinedFields<T extends object>(input: T): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value !== undefined) {
      payload[key] = value;
    }
  }
  return payload;
}

export async function getRagDocumentOutlineTree(
  options: GetRagDocumentOutlineTreeOptions,
): Promise<RagDocumentOutlineTreeResponse> {
  try {
    return await invoke<RagDocumentOutlineTreeResponse>(
      'rag_get_document_outline_tree',
      stripUndefinedFields(options),
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取文档目录结构树失败'));
  }
}

export async function setRagLongDocOverride(
  options: SetRagLongDocOverrideOptions,
): Promise<RagSetLongDocOverrideResult> {
  try {
    return await invoke<RagSetLongDocOverrideResult>(
      'rag_set_long_doc_override',
      stripUndefinedFields(options),
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '更新长文档模式覆盖设置失败'));
  }
}

export async function estimateRagDocumentOverview(
  options: EstimateRagDocumentOverviewOptions,
): Promise<RagOverviewEstimateV2> {
  try {
    return await invoke<RagOverviewEstimateV2>(
      'rag_estimate_document_overview',
      stripUndefinedFields(options),
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '估算长文档导览开销失败'));
  }
}

export async function generateRagDocumentOverview(
  options: GenerateRagDocumentOverviewOptions,
): Promise<RagDocumentOverviewPayloadV2> {
  try {
    return await invoke<RagDocumentOverviewPayloadV2>(
      'rag_generate_document_overview',
      stripUndefinedFields(options),
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '生成长文档导览失败'));
  }
}

export async function refreshRagDocumentStructure(
  options: RefreshRagDocumentStructureOptions,
): Promise<RagRefreshDocumentStructureResultV2> {
  try {
    return await invoke<RagRefreshDocumentStructureResultV2>(
      'rag_refresh_document_structure',
      stripUndefinedFields(options),
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '刷新文档章节结构失败'));
  }
}

export async function pauseRagDocumentOverview(
  request: PauseRagDocumentOverviewOptions,
): Promise<{ paused: boolean; requestId?: string; documentKey?: string }> {
  try {
    const payload =
      typeof request === 'string'
        ? { requestId: request }
        : stripUndefinedFields(request ?? {});
    return await invoke<{ paused: boolean; requestId?: string; documentKey?: string }>(
      'rag_pause_document_overview',
      payload,
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '暂停长文档导览生成失败'));
  }
}

export async function getRagDocumentOverview(
  options: GetRagDocumentOverviewOptions,
): Promise<RagDocumentOverviewPayloadV2> {
  try {
    return await invoke<RagDocumentOverviewPayloadV2>(
      'rag_get_document_overview',
      stripUndefinedFields(options),
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取长文档导览失败'));
  }
}

export async function exportRagOverviewToNote(
  options: ExportRagOverviewToNoteOptions,
): Promise<RagOverviewExportNoteResultV2> {
  try {
    return await invoke<RagOverviewExportNoteResultV2>(
      'rag_export_overview_to_note',
      stripUndefinedFields(options),
    );
  } catch (error) {
    throw new Error(toErrorMessage(error, '导出长文档导览为笔记失败'));
  }
}

export async function listenRagOverviewProgress(
  handler: (event: RagOverviewProgressEvent) => void,
): Promise<() => void> {
  if (typeof window === 'undefined' || typeof window.paperquay?.listen !== 'function') {
    return () => {};
  }
  return listen<RagOverviewProgressEvent>(RAG_OVERVIEW_PROGRESS_EVENT, (event) => {
    if (event?.payload) {
      handler(event.payload);
    }
  });
}

export async function listenQaSynthesisChapterProgress(
  handler: (event: QaSynthesisChapterProgress & { requestId?: string }) => void,
): Promise<() => void> {
  if (typeof window === 'undefined' || typeof window.paperquay?.listen !== 'function') {
    return () => {};
  }
  return listen<
    Partial<QaSynthesisChapterProgress> & {
      kind?: string;
      type?: string;
      requestId?: string;
    }
  >(QA_STREAM_PROGRESS_EVENT, (event) => {
    const payload = event?.payload;
    if (
      !payload ||
      (payload.kind !== 'synthesis_chapter_progress' &&
        payload.type !== 'synthesis_chapter_progress')
    ) {
      return;
    }
    handler({
      requestId: payload.requestId,
      chapterIndex: Number(payload.chapterIndex) || 1,
      totalChapters: Number(payload.totalChapters) || 1,
      nodeId: String(payload.nodeId ?? ''),
      chapterTitle: String(payload.chapterTitle ?? ''),
      status:
        payload.status === 'done' || payload.status === 'failed' ? payload.status : 'running',
      claimCount: Number(payload.claimCount) || 0,
    });
  });
}

export interface DesktopMcpSyncTargetInput {
  id?: string;
  configPath: string;
  label?: string;
  format?: 'proma-json' | 'mcpServers-json' | 'codex-toml';
}

export interface DesktopMcpClientSyncPreviewItem {
  id: string;
  label: string;
  configPath: string;
  format: 'proma-json' | 'mcpServers-json' | 'codex-toml';
  action: 'create' | 'insert' | 'update' | 'up-to-date' | 'error';
  beforeSnippet: string;
  afterSnippet: string;
  fingerprint: string;
  error: string | null;
}

export interface DesktopMcpClientSyncPreviewReport {
  ok: boolean;
  items: DesktopMcpClientSyncPreviewItem[];
}

export interface DesktopMcpHealthProbeRow {
  id: 'env' | 'mcpHandshake' | 'storage';
  ok: boolean;
  status: 'pass' | 'warn' | 'fail';
  durationMs: number;
  summary: string;
  detail: string;
  metrics?: Record<string, string | number | boolean | null>;
}

export interface DesktopMcpHealthProbeReport {
  ok: boolean;
  checkedAt: string;
  totalDurationMs: number;
  probes: {
    env: DesktopMcpHealthProbeRow;
    mcpHandshake: DesktopMcpHealthProbeRow;
    storage: DesktopMcpHealthProbeRow;
  };
  rows: DesktopMcpHealthProbeRow[];
}

export async function previewMcpClientSync(options: {
  targets?: Array<string | DesktopMcpSyncTargetInput>;
  launchMode?: 'standard' | 'env-free';
  allowParallelWrite?: boolean;
  createMissing?: boolean;
}): Promise<DesktopMcpClientSyncPreviewReport> {
  return invoke<DesktopMcpClientSyncPreviewReport>(
    'mcp_preview_client_sync',
    stripUndefinedFields(options),
  );
}

export async function runMcpHealthProbe(options?: {
  timeoutMs?: number;
}): Promise<DesktopMcpHealthProbeReport> {
  return invoke<DesktopMcpHealthProbeReport>(
    'mcp_run_health_probe',
    options ? stripUndefinedFields(options) : {},
  );
}

export async function syncMcpClientConfigs<T = unknown>(options: {
  targets?: Array<string | DesktopMcpSyncTargetInput>;
  launchMode?: 'standard' | 'env-free';
  allowParallelWrite?: boolean;
  createMissing?: boolean;
  expectedFingerprints?: Record<string, string>;
}): Promise<T> {
  return invoke<T>('mcp_sync_client_configs', stripUndefinedFields(options));
}

export async function syncMcpBundledSkills<T = unknown>(options: {
  targetDirs?: string[];
  createMissingDir?: boolean;
}): Promise<T> {
  return invoke<T>('mcp_sync_bundled_skills', stripUndefinedFields(options));
}
