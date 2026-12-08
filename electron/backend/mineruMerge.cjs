const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  IMAGE_FILE_PATTERN,
  mapContentListBlocks,
  remapAssetPathValuesDeep,
} = require('./mineruContentList.cjs');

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
 *     assetRootDir?: string | null,
 *     zipEntries?: string[]
 *   }
 * }>} parts 各分卷信息与解析产物
 * @param {string} finalExtractDir 目标合并输出目录
 */
async function mergeMineruParseResults(parts, finalExtractDir) {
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
    if (extracted.contentJsonText) {
      try {
        const parsed = JSON.parse(extracted.contentJsonText);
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
    if (extracted.middleJsonText) {
      try {
        const parsedMiddle = JSON.parse(extracted.middleJsonText);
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
    if (extracted.markdownText) {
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

      const md = remapMarkdownImagePaths(extracted.markdownText, remapMarkdownTarget);
      markdownSections.push(md.trim());
    }
  }

  // 写入最终合并产物
  const finalContentJsonPath = path.join(finalExtractDir, 'content_list_v2.json');
  const finalMiddleJsonPath = path.join(finalExtractDir, 'middle.json');
  const finalMarkdownPath = path.join(finalExtractDir, 'full.md');

  let mergedContentJsonText = null;
  if (allMergedBlocks.length > 0) {
    mergedContentJsonText = JSON.stringify(allMergedBlocks, null, 2);
    await fsp.writeFile(finalContentJsonPath, mergedContentJsonText, 'utf8');
  }

  let mergedMiddleJsonText = null;
  if (allMergedPdfInfo.length > 0) {
    const mergedMiddle = { pdf_info: allMergedPdfInfo };
    mergedMiddleJsonText = JSON.stringify(mergedMiddle, null, 2);
    await fsp.writeFile(finalMiddleJsonPath, mergedMiddleJsonText, 'utf8');
  }

  let mergedMarkdownText = null;
  if (markdownSections.length > 0) {
    mergedMarkdownText = markdownSections.join('\n\n');
    await fsp.writeFile(finalMarkdownPath, mergedMarkdownText, 'utf8');
  }

  const zipEntries = await listRelativeFiles(finalExtractDir);

  return {
    contentJsonText: mergedContentJsonText,
    middleJsonText: mergedMiddleJsonText,
    markdownText: mergedMarkdownText,
    assetRootDir: finalExtractDir,
    contentJsonPath: mergedContentJsonText ? finalContentJsonPath : null,
    middleJsonPath: mergedMiddleJsonText ? finalMiddleJsonPath : null,
    markdownPath: mergedMarkdownText ? finalMarkdownPath : null,
    layoutJsonPath: null,
    zipEntries,
  };
}

module.exports = {
  mergeMineruParseResults,
};
