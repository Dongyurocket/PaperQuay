const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  IMAGE_FILE_PATTERN,
  isBlockEntry,
  mapContentListBlocks,
  remapAssetPathValuesDeep,
} = require('./mineruContentList.cjs');

const INLINE_IPC_JSON_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const STREAM_WRITE_FLUSH_BYTES = 64 * 1024;

/**
 * 判断合并产物总字节数是否超过 IPC 内联安全阈值。
 * @param {number} totalBytes
 * @param {number} [maxInlineBytes]
 * @returns {boolean}
 */
function shouldDeliverByPath(totalBytes, maxInlineBytes = INLINE_IPC_JSON_MAX_BYTES) {
  const safeTotal = Math.max(0, Number(totalBytes) || 0);
  const safeLimit =
    typeof maxInlineBytes === 'number' && Number.isFinite(maxInlineBytes) && maxInlineBytes >= 0
      ? maxInlineBytes
      : INLINE_IPC_JSON_MAX_BYTES;
  return safeTotal > safeLimit;
}

/**
 * 统一对 MinerU 合并/单卷产物应用 IPC 交付策略：
 * - 总字节数 <= 阈值：向后兼容，保留内联文本并标记 deliveredByPath: false；
 * - 总字节数 > 阈值：省略巨型内联字符串（置 null），仅保留磁盘路径与轻量摘要并标记 deliveredByPath: true。
 *
 * @template {Record<string, any>} T
 * @param {T} payload
 * @param {{ maxInlineBytes?: number }} [options]
 */
function applyMineruIpcDeliveryPolicy(payload, options = {}) {
  const contentJsonPath = payload.mergedContentJsonPath ?? payload.contentJsonPath ?? null;
  const middleJsonPath = payload.mergedMiddleJsonPath ?? payload.middleJsonPath ?? null;
  const markdownPath = payload.mergedMarkdownPath ?? payload.markdownPath ?? null;

  const computedBytes =
    typeof payload.mergedContentBytes === 'number' && Number.isFinite(payload.mergedContentBytes) && payload.mergedContentBytes >= 0
      ? payload.mergedContentBytes
      : (
          (typeof payload.contentJsonText === 'string' ? Buffer.byteLength(payload.contentJsonText, 'utf8') : 0)
          + (typeof payload.middleJsonText === 'string' ? Buffer.byteLength(payload.middleJsonText, 'utf8') : 0)
          + (typeof payload.markdownText === 'string' ? Buffer.byteLength(payload.markdownText, 'utf8') : 0)
        );

  const deliveredByPath = shouldDeliverByPath(computedBytes, options.maxInlineBytes);

  return {
    ...payload,
    contentJsonText: deliveredByPath ? null : (payload.contentJsonText ?? null),
    middleJsonText: deliveredByPath ? null : (payload.middleJsonText ?? null),
    markdownText: deliveredByPath ? null : (payload.markdownText ?? null),
    contentJsonPath,
    middleJsonPath,
    markdownPath,
    mergedContentJsonPath: contentJsonPath,
    mergedMiddleJsonPath: middleJsonPath,
    mergedMarkdownPath: markdownPath,
    mergedContentBytes: computedBytes,
    pageCount: Number.isFinite(payload.pageCount) ? payload.pageCount : 0,
    blockCount: Number.isFinite(payload.blockCount) ? payload.blockCount : 0,
    deliveredByPath,
  };
}

/**
 * 以紧凑 JSON 流式分块写入数组文件，避免一次性分配巨型美化字符串。
 * @param {string} filePath
 * @param {unknown[]} items
 * @param {string} [prefix]
 * @param {string} [suffix]
 * @returns {Promise<number>} 写入的 UTF-8 字节总数
 */
async function writeCompactJsonArrayToFile(filePath, items, prefix = '[', suffix = ']') {
  const handle = await fsp.open(filePath, 'w');
  let totalBytes = 0;
  /** @type {string[]} */
  let bufferParts = [];
  let bufferedChars = 0;

  const flush = async () => {
    if (bufferParts.length === 0) return;
    const chunk = bufferParts.join('');
    bufferParts = [];
    bufferedChars = 0;
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    await handle.write(chunk, null, 'utf8');
    totalBytes += chunkBytes;
  };

  try {
    bufferParts.push(prefix);
    bufferedChars += prefix.length;
    for (let i = 0; i < items.length; i += 1) {
      const serialized = (i > 0 ? ',' : '') + JSON.stringify(items[i]);
      bufferParts.push(serialized);
      bufferedChars += serialized.length;
      if (bufferedChars >= STREAM_WRITE_FLUSH_BYTES) {
        await flush();
      }
    }
    bufferParts.push(suffix);
    bufferedChars += suffix.length;
    await flush();
    return totalBytes;
  } finally {
    await handle.close();
  }
}

/**
 * 分段流式写入合并后的 Markdown 文件并统计 UTF-8 字节数。
 * @param {string} filePath
 * @param {string[]} sections
 * @returns {Promise<number>}
 */
async function writeMarkdownSectionsToFile(filePath, sections) {
  const handle = await fsp.open(filePath, 'w');
  let totalBytes = 0;
  try {
    for (let i = 0; i < sections.length; i += 1) {
      const piece = (i > 0 ? '\n\n' : '') + sections[i];
      await handle.write(piece, null, 'utf8');
      totalBytes += Buffer.byteLength(piece, 'utf8');
    }
    return totalBytes;
  } finally {
    await handle.close();
  }
}

/**
 * 统计合并后 content_list 的页数与块数（兼容 flat / pages / dict 三种形状）。
 * @param {unknown[]} allMergedBlocks
 * @param {unknown[]} allMergedPdfInfo
 * @param {Array<{ pageCount?: number }>} parts
 * @returns {{ pageCount: number; blockCount: number }}
 */
function summarizeMergedContentList(allMergedBlocks, allMergedPdfInfo, parts) {
  let blockCount = 0;
  let pageCount = 0;
  let flatMaxPageIdx = -1;
  let hasPageContainers = false;

  for (const entry of allMergedBlocks) {
    if (Array.isArray(entry)) {
      hasPageContainers = true;
      pageCount += 1;
      blockCount += entry.length;
    } else if (entry && typeof entry === 'object') {
      if (isBlockEntry(entry)) {
        blockCount += 1;
        const pageIdx = /** @type {{ page_idx?: unknown }} */ (entry).page_idx;
        if (typeof pageIdx === 'number' && Number.isFinite(pageIdx)) {
          flatMaxPageIdx = Math.max(flatMaxPageIdx, Math.floor(pageIdx));
        }
      } else {
        hasPageContainers = true;
        pageCount += 1;
        blockCount += Object.keys(entry).length;
      }
    }
  }

  if (!hasPageContainers) {
    if (flatMaxPageIdx >= 0) {
      pageCount = flatMaxPageIdx + 1;
    } else if (allMergedPdfInfo.length > 0) {
      pageCount = allMergedPdfInfo.length;
    } else {
      pageCount = parts.reduce((sum, part) => sum + Math.max(0, Number(part?.pageCount) || 0), 0);
    }
  }

  return { pageCount, blockCount };
}

/**
 * 递归获取目录下所有文件的相对路径
 */
async function listRelativeFiles(dir, baseDir = dir) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const subFiles = await listRelativeFiles(fullPath, baseDir);
        files.push(...subFiles);
      } else {
        files.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
      }
    }
    return files;
  } catch {
    return [];
  }
}

/**
 * 将 Markdown 中 `![alt](target)` 与 HTML `<img src="target">` 的本地图片路径精确映射，
 * 避免简单子串替换导致同前缀文件名（如 fig1.jpg 与 fig1.jpg_2.png）误替换或无 `images/` 前缀漏替。
 * @param {string} markdown
 * @param {(rawTarget: string) => string} remapTarget
 * @returns {string}
 */
function remapMarkdownImagePaths(markdown, remapTarget) {
  const imageStart = /!\[(?:\\.|[^\]\\])*\]\([ \t]*/g;
  let output = '';
  let cursor = 0;
  while (imageStart.exec(markdown) !== null) {
    const start = imageStart.lastIndex;
    const angled = markdown[start] === '<';
    const targetStart = start + (angled ? 1 : 0);
    let end = targetStart;
    let depth = 0;
    for (; end < markdown.length; end += 1) {
      const ch = markdown[end];
      if (ch === '\\') { end += 1; continue; }
      if (angled ? ch === '>' : (depth === 0 && (ch === ')' || /\s/.test(ch)))) break;
      if (!angled && ch === '(') depth += 1;
      if (!angled && ch === ')') depth -= 1;
      if (ch === '\r' || ch === '\n') break;
    }
    if (end >= markdown.length || (angled && markdown[end] !== '>')) continue;
    const suffixStart = end + (angled ? 1 : 0);
    const suffix = markdown.slice(suffixStart).match(/^[ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\))[ \t]*\)|^[ \t]*\)/);
    if (!suffix) continue;
    const rawTarget = markdown.slice(targetStart, end);
    const decoded = rawTarget.replace(/\\([()])/g, '$1');
    const remapped = remapTarget(decoded);
    const target = remapped === decoded ? rawTarget : (rawTarget.includes('\\') ? remapped.replace(/[()]/g, '\\$&') : remapped);
    output += markdown.slice(cursor, targetStart) + target;
    cursor = end;
    imageStart.lastIndex = suffixStart + suffix[0].length;
  }
  output += markdown.slice(cursor);

  output = output.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix, quote, rawTarget) => {
      const remapped = remapTarget(rawTarget);
      if (remapped === rawTarget) return full;
      return `${prefix}${quote}${remapped}${quote}`;
    },
  );

  return output;
}

/**
 * 合并多个分卷的 MinerU 解析产物
 * @param {Array<{
 *   partIndex: number,
 *   pageOffset: number,
 *   pageCount: number,
 *   extracted: {
 *     contentJsonText?: string | null,
 *     middleJsonText?: string | null,
 *     markdownText?: string | null,
 *     contentJsonPath?: string | null,
 *     middleJsonPath?: string | null,
 *     markdownPath?: string | null,
 *     assetRootDir?: string | null,
 *     zipEntries?: string[]
 *   }
 * }>} parts 各分卷信息与解析产物
 * @param {string} finalExtractDir 目标合并输出目录
 * @param {{ inlineMaxBytes?: number }} [options]
 */
async function mergeMineruParseResults(parts, finalExtractDir, options = {}) {
  await fsp.mkdir(finalExtractDir, { recursive: true });
  const finalImagesDir = path.join(finalExtractDir, 'images');
  await fsp.mkdir(finalImagesDir, { recursive: true });

  const allMergedBlocks = [];
  const allMergedPdfInfo = [];
  const markdownSections = [];

  for (const part of parts) {
    const { partIndex, pageOffset, extracted } = part;
    const assetRootDir = extracted.assetRootDir;
    const partImagesDir = assetRootDir ? path.join(assetRootDir, 'images') : null;

    // 1. 处理图片复制与重命名
    const imageMap = new Map(); // oldRelPath -> newRelPath
    if (partImagesDir && fs.existsSync(partImagesDir)) {
      try {
        const imageFiles = await fsp.readdir(partImagesDir);
        for (const imgName of imageFiles) {
          const srcImgPath = path.join(partImagesDir, imgName);
          const stat = await fsp.stat(srcImgPath).catch(() => null);
          if (!stat || !stat.isFile()) continue;

          const newImgName = `part_${partIndex + 1}_${imgName}`;
          const destImgPath = path.join(finalImagesDir, newImgName);
          await fsp.copyFile(srcImgPath, destImgPath);

          imageMap.set(`images/${imgName}`, `images/${newImgName}`);
          imageMap.set(imgName, `images/${newImgName}`);
        }
      } catch (err) {
        console.warn(`[MinerU Merge] Failed to copy images for part ${partIndex + 1}:`, err);
      }
    }

    // 只改写真能命中的图片引用：
    // 1. 完整相对路径（images/<name>）精确命中；
    // 2. 否则要求字符串本身带图片扩展名，再用 basename 命中本卷图片，
    //    避免把正文里恰好出现的同名字符串一并改写。
    const remapImagePath = (rawPath) => {
      if (!rawPath || typeof rawPath !== 'string' || /^(?:https?:|data:|blob:|file:|mailto:)/i.test(rawPath.trim())) return rawPath;
      const normalized = rawPath.replace(/\\/g, '/');
      if (imageMap.has(normalized)) return imageMap.get(normalized);
      if (!IMAGE_FILE_PATTERN.test(normalized.trim())) return rawPath;
      const base = path.basename(normalized);
      if (imageMap.has(base)) return imageMap.get(base) ?? rawPath;
      return rawPath;
    };

    // 2. 合并 content_list.json / content_list_v2.json
    //
    // 产物可能是 flat / pages / dict 三种形状（见 mineruContentList.cjs）。三种都必须
    // 改写图片路径：图片在上一步已统一重命名为 part_<N>_<原名>，JSON 里的旧引用不会
    // 自动跟着变。只有 flat 形状能靠 page_idx 做页偏移；pages / dict 的页序由数组顺序
    // 保持，偏移在切片时已经隐含。
    const rawContentJsonText =
      typeof extracted.contentJsonText === 'string' && extracted.contentJsonText.length > 0
        ? extracted.contentJsonText
        : (extracted.contentJsonPath
            ? await fsp.readFile(extracted.contentJsonPath, 'utf8').catch(() => null)
            : null);
    if (rawContentJsonText) {
      try {
        const parsed = JSON.parse(rawContentJsonText);
        const normalized = mapContentListBlocks(parsed, (block) => {
          const adjusted = /** @type {Record<string, unknown>} */ (remapAssetPathValuesDeep(block, remapImagePath));

          if (adjusted && typeof adjusted === 'object' && !Array.isArray(adjusted)) {
            if (typeof adjusted.page_idx === 'number') {
              adjusted.page_idx += pageOffset;
            }
            return adjusted;
          }

          return block;
        });

        if (normalized) {
          allMergedBlocks.push(...normalized);
        }
      } catch (err) {
        console.warn(`[MinerU Merge] Error parsing contentJson for part ${partIndex + 1}:`, err);
      }
    }

    // 3. 合并 middle.json（同步重写 page 内嵌套图片引用路径）
    const rawMiddleJsonText =
      typeof extracted.middleJsonText === 'string' && extracted.middleJsonText.length > 0
        ? extracted.middleJsonText
        : (extracted.middleJsonPath
            ? await fsp.readFile(extracted.middleJsonPath, 'utf8').catch(() => null)
            : null);
    if (rawMiddleJsonText) {
      try {
        const parsedMiddle = JSON.parse(rawMiddleJsonText);
        if (parsedMiddle && Array.isArray(parsedMiddle.pdf_info)) {
          for (const pageInfo of parsedMiddle.pdf_info) {
            if (pageInfo && typeof pageInfo === 'object') {
              const remappedPage = remapAssetPathValuesDeep(pageInfo, remapImagePath);
              const adjustedPage =
                remappedPage && typeof remappedPage === 'object' && !Array.isArray(remappedPage)
                  ? { ...remappedPage }
                  : { ...pageInfo };
              if (typeof adjustedPage.page_idx === 'number') {
                adjustedPage.page_idx = adjustedPage.page_idx + pageOffset;
              }
              allMergedPdfInfo.push(adjustedPage);
            }
          }
        }
      } catch (err) {
        console.warn(`[MinerU Merge] Error parsing middleJson for part ${partIndex + 1}:`, err);
      }
    }

    // 4. 合并 markdownText（仅改写 Markdown 图片与 HTML <img src> 中的本地图片路径）
    const rawMarkdownText =
      typeof extracted.markdownText === 'string' && extracted.markdownText.length > 0
        ? extracted.markdownText
        : (extracted.markdownPath
            ? await fsp.readFile(extracted.markdownPath, 'utf8').catch(() => null)
            : null);
    if (rawMarkdownText) {
      const remapMarkdownTarget = (rawTarget) => {
        const trimmed = rawTarget.trim();
        if (!trimmed || /^(?:https?:|data:|blob:|file:|mailto:)/i.test(trimmed)) {
          return rawTarget;
        }
        const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
        if (imageMap.has(normalized)) {
          const mapped = imageMap.get(normalized);
          return mapped && !mapped.startsWith('images/') ? `images/${mapped}` : (mapped ?? rawTarget);
        }
        if (!IMAGE_FILE_PATTERN.test(normalized)) {
          return rawTarget;
        }
        const base = path.basename(normalized);
        if (imageMap.has(base)) {
          return imageMap.get(base) ?? rawTarget;
        }
        return rawTarget;
      };

      const md = remapMarkdownImagePaths(rawMarkdownText, remapMarkdownTarget);
      markdownSections.push(md.trim());
    }
  }

  // 直接流式紧凑写入最终合并产物，避免巨型 JSON 字符串在主/渲染进程间拷贝与内存峰值
  const finalContentJsonPath = path.join(finalExtractDir, 'content_list_v2.json');
  const finalMiddleJsonPath = path.join(finalExtractDir, 'middle.json');
  const finalMarkdownPath = path.join(finalExtractDir, 'full.md');

  const hasContent = allMergedBlocks.length > 0;
  const hasMiddle = allMergedPdfInfo.length > 0;
  const hasMarkdown = markdownSections.length > 0;

  let contentBytes = 0;
  if (hasContent) {
    contentBytes = await writeCompactJsonArrayToFile(finalContentJsonPath, allMergedBlocks);
  }

  let middleBytes = 0;
  if (hasMiddle) {
    middleBytes = await writeCompactJsonArrayToFile(
      finalMiddleJsonPath,
      allMergedPdfInfo,
      '{"pdf_info":[',
      ']}',
    );
  }

  let markdownBytes = 0;
  if (hasMarkdown) {
    markdownBytes = await writeMarkdownSectionsToFile(finalMarkdownPath, markdownSections);
  }

  const mergedContentBytes = contentBytes + middleBytes + markdownBytes;
  const summary = summarizeMergedContentList(allMergedBlocks, allMergedPdfInfo, parts);
  const deliveredByPath = shouldDeliverByPath(mergedContentBytes, options.inlineMaxBytes);

  let mergedContentJsonText = null;
  let mergedMiddleJsonText = null;
  let mergedMarkdownText = null;

  if (!deliveredByPath) {
    if (hasContent) {
      mergedContentJsonText = await fsp.readFile(finalContentJsonPath, 'utf8');
    }
    if (hasMiddle) {
      mergedMiddleJsonText = await fsp.readFile(finalMiddleJsonPath, 'utf8');
    }
    if (hasMarkdown) {
      mergedMarkdownText = await fsp.readFile(finalMarkdownPath, 'utf8');
    }
  }

  const zipEntries = await listRelativeFiles(finalExtractDir);

  return applyMineruIpcDeliveryPolicy(
    {
      contentJsonText: mergedContentJsonText,
      middleJsonText: mergedMiddleJsonText,
      markdownText: mergedMarkdownText,
      assetRootDir: finalExtractDir,
      contentJsonPath: hasContent ? finalContentJsonPath : null,
      middleJsonPath: hasMiddle ? finalMiddleJsonPath : null,
      markdownPath: hasMarkdown ? finalMarkdownPath : null,
      mergedContentJsonPath: hasContent ? finalContentJsonPath : null,
      mergedMiddleJsonPath: hasMiddle ? finalMiddleJsonPath : null,
      mergedMarkdownPath: hasMarkdown ? finalMarkdownPath : null,
      mergedContentBytes,
      pageCount: summary.pageCount,
      blockCount: summary.blockCount,
      layoutJsonPath: null,
      zipEntries,
    },
    { maxInlineBytes: options.inlineMaxBytes },
  );
}

module.exports = {
  INLINE_IPC_JSON_MAX_BYTES,
  applyMineruIpcDeliveryPolicy,
  mergeMineruParseResults,
  shouldDeliverByPath,
};
