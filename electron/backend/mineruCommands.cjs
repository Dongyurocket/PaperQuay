const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  MINERU_API_BASE,
  cleanString,
  ensureFile,
  fileNameFromPath,
  hashBytes,
  isPdf,
  now,
  parseMineruTokens,
  readRequestJson,
  readZipWithAdm,
  safeFileName,
} = require('./utils.cjs');
const { getPdfPageCount, planPdfSplits, splitPdfFiles } = require('./pdfSplitter.cjs');
const { mergeMineruParseResults } = require('./mineruMerge.cjs');
const { isWithinRoot } = require('./pathPolicy.cjs');

let globalMineruKeyIndex = 0;

function normalizeEndpoint(value) {
  return cleanString(value).replace(/\/+$/, '');
}

function isPrivateIpv4(hostname) {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  return (
    parts[0] === 10 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 169 && parts[1] === 254) ||
    parts[0] === 127
  );
}

/**
 * MinerU 端点白名单：官方云端 + 本机/局域网自建服务。
 *
 * 不再与配置文件的 mineruApiBaseUrl 比对——配置文件是渲染层可写的，
 * 渲染层能同时改「配置端点」和「请求端点」，这个比对挡不住它。这里只允许
 * 云端官方主机与回环/私有地址，阻断把本地 PDF 上传到公网攻击者主机。
 */
function isAllowedMineruEndpoint(value) {
  const raw = normalizeEndpoint(value);
  if (!raw) return true;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const hostname = parsed.hostname.toLowerCase();
  let officialHost = '';
  try {
    officialHost = new URL(MINERU_API_BASE).hostname.toLowerCase();
  } catch {}

  if (officialHost && hostname === officialHost) return true;
  if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true;
  if (hostname.endsWith('.local')) return true;
  return isPrivateIpv4(hostname);
}

/**
 * 解压目录只能落在 MinerU 缓存根目录内。渲染层传入的 extractDir 通常就是
 * 阅读器按缓存键算出的目录，这里只做包含校验；越界时回退到受控默认目录，
 * 而不是把攻击者指定的路径交给解压器。
 */
function resolveExtractDir(appPaths, requestedExtractDir, fallbackName, pathPolicy) {
  const requested = cleanString(requestedExtractDir);
  if (requested) {
    const absolute = path.resolve(requested);
    // 默认缓存根，或主进程已授权的自定义缓存目录（目录对话框/持久化授权）。
    if (
      isWithinRoot(absolute, appPaths.mineruCacheDir) ||
      (pathPolicy && pathPolicy.isWriteAllowed(absolute))
    ) {
      return absolute;
    }
  }

  return path.join(appPaths.mineruCacheDir, fallbackName);
}

const DEFAULT_MINERU_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MINERU_TRANSFER_TIMEOUT_MS = 180_000;
const DEFAULT_MINERU_POLL_MAX_RETRIES = 5;
const DEFAULT_MINERU_POLL_RETRY_BASE_MS = 1_500;
const MAX_MINERU_POLL_RETRY_DELAY_MS = 30_000;

const MAX_CLOUD_PAGES_PER_BATCH = 200;
const DEFAULT_SPLIT_CHUNK_PAGES = 150;
const MAX_CLOUD_FILE_SIZE_BYTES = 200 * 1024 * 1024; // 200 MB
const TARGET_SPLIT_FILE_SIZE_BYTES = 180 * 1024 * 1024; // 180 MB 安全余量

function isOfficialMineruCloudEndpoint(value) {
  const raw = normalizeEndpoint(value);
  if (!raw) return true;

  let parsed;
  let officialHost = '';
  try {
    parsed = new URL(raw);
    officialHost = new URL(MINERU_API_BASE).hostname.toLowerCase();
  } catch {
    return false;
  }

  return Boolean(officialHost && parsed.hostname.toLowerCase() === officialHost);
}

/**
 * 仅官方云端触发 >200 页或 >200 MB 自动拆分；本地/局域网自建服务不强行拆分。
 * 文件体积超限时，按估算每页体积计算每卷安全页数。
 */
function planMineruCloudSplits({
  totalPageCount,
  fileSizeBytes = 0,
  isOfficialCloud = true,
  maxPagesPerBatch = MAX_CLOUD_PAGES_PER_BATCH,
  maxFileSizeBytes = MAX_CLOUD_FILE_SIZE_BYTES,
  defaultSplitChunkPages = DEFAULT_SPLIT_CHUNK_PAGES,
  targetSplitFileSizeBytes = TARGET_SPLIT_FILE_SIZE_BYTES,
}) {
  if (!isOfficialCloud) {
    return null;
  }
  const safePages = Math.max(0, Math.floor(Number(totalPageCount) || 0));
  const safeSize = Math.max(0, Number(fileSizeBytes) || 0);
  const exceedsPages = safePages > maxPagesPerBatch;
  const exceedsSize = safeSize > maxFileSizeBytes;

  if (!exceedsPages && !exceedsSize) {
    return null;
  }

  if (safePages <= 1) {
    // 单页本身已超过 200 MB 无法继续按页拆分，由调用方给出清晰错误
    return exceedsSize ? [] : null;
  }

  let pagesPerPart = Math.max(1, Math.floor(defaultSplitChunkPages));
  if (exceedsSize) {
    const bytesPerPage = safeSize / safePages;
    const sizeSafePages = Math.max(1, Math.floor(targetSplitFileSizeBytes / Math.max(bytesPerPage, 1)));
    pagesPerPart = Math.min(pagesPerPart, sizeSafePages);
  }

  return planPdfSplits(safePages, pagesPerPart);
}

function maskToken(token) {
  if (!token || token.length < 8) return '***';
  return `${token.slice(0, 4)}...${token.slice(-4)}`;
}

function createHttpStatusError(label, status, bodyText) {
  const err = new Error(`${label} HTTP ${status}: ${bodyText}`);
  err.httpStatus = status;
  return err;
}

function isRetryablePollError(error) {
  const status = typeof error?.httpStatus === 'number' ? error.httpStatus : null;
  if (status === 401 || status === 403) return false;
  if (status === 429 || (status !== null && status >= 500 && status < 600)) return true;
  if (status !== null) return false;
  // 无 HTTP 状态码且来自网络抖动/超时（fetch TypeError、TimeoutError、ECONNRESET 等）
  return error?.isNonRetryableApiError !== true;
}

function withTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0) {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

async function readMineruJsonResponse(response, label) {
  const text = await response.text();
  if (!response.ok) {
    throw createHttpStatusError(label, response.status, text);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    const parseErr = new Error(`${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    parseErr.isNonRetryableApiError = true;
    throw parseErr;
  }
}

/**
 * 单个具体的 PDF 文件的 MinerU 云端解析生命周期（申请、上传、轮询、下载解压）
 */
async function runSingleMineruParse({
  pdfPath,
  fileName,
  dataId,
  tokens,
  apiBaseUrl,
  options,
  extractDir,
  fetchImpl,
}) {
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const uploadUrlEndpoint = `${apiBaseUrl}/file-urls/batch`;
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_MINERU_REQUEST_TIMEOUT_MS;
  const uploadTimeoutMs =
    typeof options.uploadTimeoutMs === 'number' && options.uploadTimeoutMs > 0
      ? options.uploadTimeoutMs
      : DEFAULT_MINERU_TRANSFER_TIMEOUT_MS;
  const downloadTimeoutMs =
    typeof options.downloadTimeoutMs === 'number' && options.downloadTimeoutMs > 0
      ? options.downloadTimeoutMs
      : DEFAULT_MINERU_TRANSFER_TIMEOUT_MS;
  const maxPollRetries =
    typeof options.maxPollRetries === 'number' && options.maxPollRetries >= 0
      ? Math.floor(options.maxPollRetries)
      : DEFAULT_MINERU_POLL_MAX_RETRIES;
  const retryBaseDelayMs =
    typeof options.retryBaseDelayMs === 'number' && options.retryBaseDelayMs >= 0
      ? options.retryBaseDelayMs
      : DEFAULT_MINERU_POLL_RETRY_BASE_MS;

  const enableFormula = options.enableFormula !== false;
  const enableTable = options.enableTable !== false;
  const language = cleanString(options.language) || 'ch';
  const modelVersion = cleanString(options.modelVersion) || 'vlm';
  const isOcr = options.isOcr === true;

  // 轮询调度（Round-Robin）选择初始 key，并支持故障切换
  const startKeyIndex = globalMineruKeyIndex % tokens.length;
  globalMineruKeyIndex = (globalMineruKeyIndex + 1) % 1000000;

  let activeToken = null;
  let batchId = null;
  let uploadUrl = null;
  const keyAttemptErrors = [];

  for (let attempt = 0; attempt < tokens.length; attempt++) {
    const candidateToken = tokens[(startKeyIndex + attempt) % tokens.length];
    try {
      const uploadResponse = await fetchFn(uploadUrlEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${candidateToken}`,
          'Content-Type': 'application/json',
        },
        signal: withTimeoutSignal(requestTimeoutMs),
        body: JSON.stringify({
          enable_formula: enableFormula,
          enable_table: enableTable,
          language,
          model_version: modelVersion,
          files: [{ name: fileName, data_id: dataId, is_ocr: isOcr }],
        }),
      });
      const uploadEnvelope = await readRequestJson(uploadResponse, 'MinerU upload URL');

      if (uploadEnvelope.code !== 0) {
        const errMsg = uploadEnvelope.msg || uploadEnvelope.message || 'MinerU upload URL failed';
        throw new Error(errMsg);
      }

      const curBatchId = uploadEnvelope.data?.batch_id;
      const curUploadUrl = uploadEnvelope.data?.file_urls?.[0];
      if (!curBatchId || !curUploadUrl) {
        throw new Error('MinerU did not return an upload URL');
      }

      activeToken = candidateToken;
      batchId = curBatchId;
      uploadUrl = curUploadUrl;
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      keyAttemptErrors.push(`Key[${maskToken(candidateToken)}]: ${message}`);
      if (attempt + 1 < tokens.length) {
        continue;
      }
      break;
    }
  }

  if (!activeToken || !batchId || !uploadUrl) {
    if (tokens.length > 1) {
      throw new Error(`全部 ${tokens.length} 个 MinerU Key 均调用失败（已尝试轮询与故障重试）：\n${keyAttemptErrors.join('\n')}`);
    }
    throw new Error(keyAttemptErrors[0] || 'MinerU upload URL failed');
  }

  const putResponse = await fetchFn(uploadUrl, {
    method: 'PUT',
    body: await fsp.readFile(pdfPath),
    signal: withTimeoutSignal(uploadTimeoutMs),
  });
  if (!putResponse.ok) throw new Error(`MinerU PDF upload failed: HTTP ${putResponse.status}`);

  const timeoutAt = Date.now() + (options.timeoutSecs ?? 900) * 1000;
  const intervalMs =
    typeof options.pollIntervalMs === 'number' && options.pollIntervalMs >= 0
      ? options.pollIntervalMs
      : Math.max(1, options.pollIntervalSecs ?? 5) * 1000;
  let finalResult = null;
  let consecutivePollErrors = 0;

  while (Date.now() < timeoutAt) {
    if (intervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, Math.max(0, timeoutAt - Date.now()))));
    }
    if (Date.now() >= timeoutAt) break;

    let statusEnvelope;
    try {
      const statusResponse = await fetchFn(`${apiBaseUrl}/extract-results/batch/${batchId}`, {
        headers: { Authorization: `Bearer ${activeToken}`, Accept: '*/*' },
        signal: withTimeoutSignal(requestTimeoutMs),
      });
      statusEnvelope = await readMineruJsonResponse(statusResponse, 'MinerU status');
      consecutivePollErrors = 0;
    } catch (pollError) {
      if (!isRetryablePollError(pollError)) {
        throw pollError;
      }
      consecutivePollErrors += 1;
      if (consecutivePollErrors > maxPollRetries) {
        throw pollError;
      }
      const backoffMs = Math.min(
        retryBaseDelayMs * (2 ** (consecutivePollErrors - 1)),
        MAX_MINERU_POLL_RETRY_DELAY_MS,
      );
      const remainingMs = timeoutAt - Date.now();
      if (remainingMs <= 0) {
        throw pollError;
      }
      if (backoffMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(backoffMs, remainingMs)));
      }
      continue;
    }

    if (statusEnvelope.code !== 0) {
      throw new Error(statusEnvelope.msg || statusEnvelope.message || 'MinerU status failed');
    }

    const results = Array.isArray(statusEnvelope.data?.extract_result)
      ? statusEnvelope.data.extract_result
      : [statusEnvelope.data?.extract_result].filter(Boolean);
    const current = results.find((item) => item.data_id === dataId || item.file_name === fileName) ?? results[0];
    if (!current) continue;

    if (current.state === 'done') {
      finalResult = current;
      break;
    }

    if (current.state === 'failed') {
      const rawErrMsg = current.err_msg || 'MinerU parse failed';
      if (
        /\b200\s*pages?\b|200\s*页|page\s*(?:count|limit|num)[^.\n]{0,24}\b200\b|exceeds?\s*(?:page|max(?:imum)?\s*page|the\s*200[\s-]*page)|exceeds?\s*limit/i.test(rawErrMsg)
      ) {
        throw new Error(
          `MinerU 解析失败：PDF 页数超出 MinerU 云端单次 200 页限制（服务端提示: ${rawErrMsg}）。建议：请使用 PDF 工具将文档按 100~150 页拆分为分卷后再试；或在设置中配置本地部署的 MinerU 服务以解除页数限制。`,
        );
      }
      throw new Error(rawErrMsg);
    }
  }

  if (!finalResult?.full_zip_url) {
    throw new Error(`MinerU parse timed out or missed full_zip_url: ${batchId}`);
  }

  const zipResponse = await fetchFn(finalResult.full_zip_url, {
    signal: withTimeoutSignal(downloadTimeoutMs),
  });
  if (!zipResponse.ok) throw new Error(`MinerU zip download failed: HTTP ${zipResponse.status}`);

  const sourceStat = await fsp.stat(pdfPath).catch(() => null);
  const resolvedPdfPath = path.resolve(pdfPath);
  const resolvedExtractDir = path.resolve(extractDir);
  const relativePdfPath = path.relative(resolvedExtractDir, resolvedPdfPath);
  const hasExternalReadableSourcePdf = Boolean(
    sourceStat?.isFile()
    && (relativePdfPath === '..'
      || relativePdfPath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativePdfPath)),
  );
  const extracted = await readZipWithAdm(
    Buffer.from(await zipResponse.arrayBuffer()),
    extractDir,
    { skipOriginPdf: hasExternalReadableSourcePdf },
  );

  return {
    batchId,
    dataId,
    fileName,
    state: finalResult.state,
    fullZipUrl: finalResult.full_zip_url,
    usedToken: maskToken(activeToken),
    ...extracted,
  };
}

function createMineruCommands(context) {
  const { appPaths, pathPolicy, fetchImpl } = context;

  return {
    async run_mineru_cloud_parse({ options }) {
      const rawTokens = options.apiTokens || options.apiToken;
      const tokens = parseMineruTokens(rawTokens);
      if (tokens.length === 0) throw new Error('MinerU API Token cannot be empty');
      const apiBaseUrl = normalizeEndpoint(options.apiBaseUrl) || MINERU_API_BASE;

      // 只允许官方云端或本机/局域网 MinerU；否则渲染层可以把任意本地
      // 文件上传到公网攻击者主机。
      if (!isAllowedMineruEndpoint(apiBaseUrl)) {
        throw new Error(`MinerU API endpoint is not allowed: ${apiBaseUrl}`);
      }

      const pdfPath = options.pdfPath;
      if (!isPdf(pdfPath)) {
        throw new Error('Only PDF files can be parsed by MinerU');
      }
      // 只接受文库附件、缓存或用户通过文件对话框选过的 PDF。
      pathPolicy.assertReadAllowed(pdfPath);
      await ensureFile(pdfPath);

      const fileName = fileNameFromPath(pdfPath);
      const dataId = `paper_reader_${now()}`;
      const fallbackExtractName = `${safeFileName(path.basename(fileName, '.pdf'))}-${hashBytes(Buffer.from(dataId)).slice(0, 8)}`;

      // 1. 读取页数与文件体积，仅官方云端判断是否触发 >200 页或 >200 MB 自动拆分
      let totalPageCount = 0;
      try {
        totalPageCount = await getPdfPageCount(pdfPath);
      } catch (err) {
        console.warn(`[MinerU] Failed to read page count for ${fileName}:`, err);
      }

      let fileSizeBytes = 0;
      try {
        const stat = await fsp.stat(pdfPath);
        fileSizeBytes = stat.size;
      } catch {}

      const isOfficialCloud = isOfficialMineruCloudEndpoint(apiBaseUrl);
      const maxPagesPerBatch =
        typeof options.maxPagesPerBatch === 'number' && options.maxPagesPerBatch > 0
          ? Math.floor(options.maxPagesPerBatch)
          : MAX_CLOUD_PAGES_PER_BATCH;
      const maxFileSizeBytes =
        typeof options.maxFileSizeBytes === 'number' && options.maxFileSizeBytes > 0
          ? Math.floor(options.maxFileSizeBytes)
          : MAX_CLOUD_FILE_SIZE_BYTES;
      const splitChunkPages =
        typeof options.splitChunkPages === 'number' && options.splitChunkPages > 0
          ? Math.floor(options.splitChunkPages)
          : DEFAULT_SPLIT_CHUNK_PAGES;

      const splitPlans = planMineruCloudSplits({
        totalPageCount,
        fileSizeBytes,
        isOfficialCloud,
        maxPagesPerBatch,
        maxFileSizeBytes,
        defaultSplitChunkPages: splitChunkPages,
      });

      if (Array.isArray(splitPlans) && splitPlans.length === 0) {
        throw new Error(
          `PDF 文件体积（${(fileSizeBytes / (1024 * 1024)).toFixed(1)} MB）超过 MinerU 云端单次 200 MB 限制且无法继续按页拆分，请压缩 PDF 或配置本地自建 MinerU 服务。`,
        );
      }

      // 本地端点或未超限，走原生单卷解析
      if (!splitPlans || splitPlans.length <= 1) {
        const singleExtractDir = resolveExtractDir(
          appPaths,
          options.extractDir,
          fallbackExtractName,
          pathPolicy,
        );
        return await runSingleMineruParse({
          pdfPath,
          fileName,
          dataId,
          tokens,
          apiBaseUrl,
          options,
          extractDir: singleExtractDir,
          fetchImpl,
        });
      }

      // 2. 官方云端超限（>200 页或 >200 MB）：按安全页数切片拆分
      const splitWorkDir = path.join(
        appPaths.mineruCacheDir,
        '.split-tmp',
        `${safeFileName(path.basename(fileName, '.pdf'))}-${now()}`,
      );

      let splitPdfResults = [];
      try {
        splitPdfResults = await splitPdfFiles(pdfPath, splitPlans, splitWorkDir);
      } catch (splitErr) {
        await fsp.rm(splitWorkDir, { recursive: true, force: true }).catch(() => {});
        console.warn(`[MinerU] Failed to split PDF for ${fileName}, falling back to direct parse:`, splitErr);
        const singleExtractDir = resolveExtractDir(
          appPaths,
          options.extractDir,
          fallbackExtractName,
          pathPolicy,
        );
        return await runSingleMineruParse({
          pdfPath,
          fileName,
          dataId,
          tokens,
          apiBaseUrl,
          options,
          extractDir: singleExtractDir,
          fetchImpl,
        });
      }

      // 3. 受控并发执行分卷解析（多 Key 时并发度 min(tokens.length, 2)，单卷仍保留全 Key 故障切换），
      // 任何阶段失败均在 finally 完整清理 splitWorkDir（含 extracted_part_*）
      const configuredConcurrency =
        typeof options.maxSplitConcurrency === 'number' && options.maxSplitConcurrency > 0
          ? Math.floor(options.maxSplitConcurrency)
          : 2;
      const splitConcurrency = Math.max(
        1,
        Math.min(tokens.length, configuredConcurrency, splitPdfResults.length),
      );
      const partResults = new Array(splitPdfResults.length);
      try {
        let nextCursor = 0;
        let firstError = null;
        const worker = async () => {
          while (!firstError) {
            const idx = nextCursor;
            nextCursor += 1;
            if (idx >= splitPdfResults.length) {
              break;
            }
            const part = splitPdfResults[idx];
            try {
              const partExtractDir = path.join(splitWorkDir, `extracted_part_${part.partIndex + 1}`);
              const partParsed = await runSingleMineruParse({
                pdfPath: part.path,
                fileName: path.basename(part.path),
                dataId: `paper_reader_part_${part.partIndex + 1}_${now()}`,
                tokens,
                apiBaseUrl,
                options,
                extractDir: partExtractDir,
                fetchImpl,
              });

              partResults[part.partIndex] = {
                partIndex: part.partIndex,
                startPage: part.startPage,
                endPage: part.endPage,
                pageOffset: part.pageOffset,
                pageCount: part.pageCount,
                extracted: partParsed,
              };
            } catch (err) {
              if (!firstError) {
                firstError = err;
              }
              break;
            }
          }
        };

        await Promise.all(Array.from({ length: splitConcurrency }, () => worker()));
        if (firstError) {
          throw firstError;
        }

        const orderedPartResults = partResults.filter(Boolean);

        // 4. 产物合并（统一 content_list.json、middle.json、full.md 与 images）
        const finalExtractDir = resolveExtractDir(
          appPaths,
          options.extractDir,
          fallbackExtractName,
          pathPolicy,
        );

        const merged = await mergeMineruParseResults(orderedPartResults, finalExtractDir);

        const usedTokens = Array.from(
          new Set(orderedPartResults.map((p) => p.extracted.usedToken).filter(Boolean)),
        ).join(', ');
        const layoutMetadata = orderedPartResults.find((part) =>
          part.extracted.mineruBackend !== undefined
          || part.extracted.mineruOcrEnable !== undefined
          || part.extracted.mineruVersion !== undefined,
        )?.extracted;

        return {
          batchId: orderedPartResults.map((p) => p.extracted.batchId).join(','),
          dataId,
          fileName,
          state: 'done',
          fullZipUrl: orderedPartResults[0]?.extracted.fullZipUrl || '',
          usedToken: usedTokens,
          isSplitMerged: true,
          splitPartCount: orderedPartResults.length,
          totalPageCount,
          mineruBackend: layoutMetadata?.mineruBackend,
          mineruOcrEnable: layoutMetadata?.mineruOcrEnable,
          mineruVersion: layoutMetadata?.mineruVersion,
          ...merged,
        };
      } finally {
        await fsp.rm(splitWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

module.exports = {
  MAX_CLOUD_FILE_SIZE_BYTES,
  createMineruCommands,
  isAllowedMineruEndpoint,
  isOfficialMineruCloudEndpoint,
  planMineruCloudSplits,
  resolveExtractDir,
};
