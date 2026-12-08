import type {
  BBox,
  BBoxCoordinateSystem,
  BBoxPageSize,
  MineruBlockBase,
  MineruPage,
  PositionedMineruBlock,
  RenderableMineruBlock,
} from '../types/reader';
import { isValidBBox } from '../utils/bbox.ts';
import {
  htmlTableToMarkdown,
  isLikelyCurrencySpan,
  normalizeMarkdownMath,
  normalizeRawLatexExpression,
  sanitizeDropCapArtifacts,
  sanitizeFakeSuperscripts,
} from '../utils/markdown.ts';
import { joinReadableText as joinTextParts } from '../utils/text.ts';
import { sanitizeMineruAssetReference } from '../shared/mineruCachePaths.cjs';
import {
  dehyphenateLineBreaks,
  isPageDecorationBlockType,
  normalizeDisplayTypography,
} from '../shared/typographyNormalize.cjs';

export { htmlTableToMarkdown };

// MinerU content 对象中的结构性字段：资产路径、几何与排版元数据。
// 文本提取与 Markdown fallback 都必须忽略它们，避免把 images/<hash>.jpg
// 之类的资源路径当作正文、图注或翻译输入。
const STRUCTURAL_CONTENT_KEYS = new Set([
  'type',
  'raw_type',
  'bbox',
  'path',
  'img_path',
  'image_path',
  'image_source',
  'table_type',
  'table_nest_level',
  'level',
  'text_level',
  'math_type',
  'list_type',
  'item_type',
  'bboxCoordinateSystem',
  'bboxPageSize',
]);

function joinReadableText(parts: string[]): string {
  return joinTextParts(parts.map((part) => dehyphenateLineBreaks(part)));
}

function collectTextParts(input: unknown): string[] {
  if (input == null) {
    return [];
  }

  if (typeof input === 'string') {
    return [input];
  }

  if (typeof input === 'number' || typeof input === 'boolean') {
    return [String(input)];
  }

  if (Array.isArray(input)) {
    const inline = input.every((item) => typeof item === 'string' ||
      /^(?:text|equation_inline|inline_equation|interline_equation|equation)$/.test(String(getRecord(item)?.type ?? '')));
    if (!inline) {
      return input.flatMap(collectTextParts);
    }
    let text = '';
    let previousMath = false;
    for (const item of input) {
      const part = collectTextParts(item).join(' ');
      const math = String(getRecord(item)?.type ?? '').includes('equation');
      if (text && part && (previousMath || math) && !/\s$/.test(text) && !/^\s/.test(part)) {
        text += ' ';
      }
      text += part;
      if (part) {
        previousMath = math;
      }
    }
    return [text];
  }

  if (typeof input === 'object') {
    const record = input as Record<string, unknown>;
    const nodeType = typeof record.type === 'string' ? record.type.toLowerCase() : '';

    if (nodeType === 'equation_inline' || nodeType.includes('equation')) {
      const mathRaw = record.math_content ?? record.content ?? record.latex ?? record.text ?? record.value;
      if (typeof mathRaw === 'string' && mathRaw.trim()) {
        return [normalizeRawLatexExpression(mathRaw)];
      }
    }

    return Object.entries(record).flatMap(([key, value]) => {
      if (STRUCTURAL_CONTENT_KEYS.has(key)) {
        return [];
      }

      return collectTextParts(value);
    });
  }

  return [];
}

function getRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

function removeSpelledMineruTokenNoise(value: string): string {
  const chars = ['t', 'e', 'x', 't', 'l', 'i', 's', 't'];
  const spacedTokenPattern = new RegExp(
    // eslint-disable-next-line no-misleading-character-class -- 需要匹配零宽连接符等组合字符，保持原有语义
    `(?:^|\\s)${chars.join('[\\s\u200b\u200c\u200d\ufeff_-]*')}(?=\\s|[\x00\u2022\u25cf\u25aa\u25ab\u25e6\ufffd])`,
    'gi',
  );

  return value.replace(spacedTokenPattern, ' ');
}

function getDirectoryPath(filePath: string): string {
  const lastSlashIndex = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));

  return lastSlashIndex >= 0 ? filePath.slice(0, lastSlashIndex) : '.';
}

function joinPath(basePath: string, ...segments: string[]): string {
  const normalizedBase = basePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedSegments = segments
    .filter(Boolean)
    .flatMap((segment) => segment.replace(/\\/g, '/').split('/'));
  const output: string[] = normalizedBase.split('/');

  for (const segment of normalizedSegments) {
    if (!segment || segment === '.') {
      continue;
    }

    if (segment === '..') {
      if (output.length > 0) {
        output.pop();
      }
      continue;
    }

    output.push(segment);
  }

  if (/^[a-zA-Z]:$/.test(output[0] ?? '')) {
    return output.join('\\');
  }

  if (basePath.startsWith('\\') || basePath.startsWith('/')) {
    return `/${output.filter(Boolean).join('/')}`;
  }

  return output.join('/');
}

function extractTypedContentText(
  block: Pick<MineruBlockBase, 'content'>,
  preferredKeys: string[],
  options: { allowFallback?: boolean; mode?: 'first' | 'concat' } = {},
): string {
  const content = getRecord(block.content);

  if (!content) {
    return options.allowFallback === false
      ? ''
      : sanitizeFakeSuperscripts(normalizeDisplayTypography(joinReadableText(collectTextParts(block.content))));
  }

  const preferredParts = preferredKeys.map((key) => joinReadableText(collectTextParts(content[key])))
    .filter((text) => text.trim());

  if (preferredParts.length > 0) {
    return sanitizeFakeSuperscripts(normalizeDisplayTypography(
      options.mode === 'first' ? preferredParts[0] : joinReadableText(preferredParts),
    ));
  }

  // 图注等语义字段必须支持严格模式：空 caption 不能回退到整个 content，
  // 否则 table 的 html / chart 的资源字段会被误当作图注文本。
  if (options.allowFallback === false) {
    return '';
  }

  return sanitizeFakeSuperscripts(normalizeDisplayTypography(joinReadableText(collectTextParts(block.content))));
}

export function extractTypedInlineMarkdown(
  block: Pick<MineruBlockBase, 'content'>,
  preferredKeys: string[],
  options: { allowFallback?: boolean; mode?: 'first' | 'concat' } = {},
): string {
  const content = getRecord(block.content);
  if (!content) {
    return options.allowFallback === false
      ? ''
      : renderInlineMarkdownContent(block.content).replace(/[ \t]+/g, ' ').trim();
  }
  const parts = preferredKeys
    .map((key) => renderInlineMarkdownContent(content[key]).replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  if (parts.length) return sanitizeFakeSuperscripts(normalizeDisplayTypography(options.mode === 'first' ? parts[0] : parts.join(' ')));
  return options.allowFallback === false ? '' : sanitizeFakeSuperscripts(normalizeDisplayTypography(renderInlineMarkdownContent(block.content).replace(/[ \t]+/g, ' ').trim()));
}

export function extractPlainCaptionFromMineruBlock(block: PositionedMineruBlock): string {
  const keys = block.type === 'table'
    ? ['table_caption', 'caption']
    : block.type === 'image'
      ? ['image_caption', 'chart_caption', 'caption']
      : [];
  return extractTypedContentText(block, keys, { allowFallback: false }).trim();
}

/**
 * 统一提取 MinerU 标题块层级（单一事实源，兼容 v1 `text_level` 与 v2 `content.level`）。
 */
export function extractMineruHeadingLevel(block: MineruBlockBase): number | null {
  if (!block || typeof block !== 'object') {
    return null;
  }

  const content = getRecord(block.content);
  const rawBlock = block as unknown as Record<string, unknown>;
  const candidates = [content?.text_level, content?.level, rawBlock.text_level, rawBlock.level];

  for (const raw of candidates) {
    if (raw == null || raw === '') {
      continue;
    }
    const level = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
    if (Number.isFinite(level) && level > 0) {
      return Math.min(Math.round(level), 6);
    }
  }

  return null;
}

/**
 * 统一提取 MinerU 标题块文本（单一事实源，兼容 v2 `content.title_content[]` 及内嵌公式、v1 `text` / `title`）。
 */
export function extractMineruHeadingText(block: MineruBlockBase): string {
  if (!block || typeof block !== 'object') {
    return '';
  }

  const textOverride = (block as Partial<PositionedMineruBlock>).textOverride?.trim();
  if (textOverride) {
    return textOverride.replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ').trim();
  }

  const preferred = extractTypedContentText(block, ['title_content', 'text', 'title'], {
    allowFallback: false,
    mode: 'first',
  });
  if (preferred.trim()) {
    return sanitizeFakeSuperscripts(preferred).replace(/\s+/g, ' ').trim();
  }

  const rawBlock = block as unknown as Record<string, unknown>;
  for (const fallback of [rawBlock.text, rawBlock.title]) {
    if (typeof fallback === 'string' && fallback.trim()) {
      return sanitizeFakeSuperscripts(normalizeDisplayTypography(dehyphenateLineBreaks(fallback))).replace(/\s+/g, ' ').trim();
    }
  }

  const loose = extractTypedContentText(block, ['title_content', 'text', 'title']);
  return sanitizeFakeSuperscripts(loose).replace(/\s+/g, ' ').trim();
}

function normalizeRawBlockType(rawType: unknown, textLevel?: unknown): string {
  const type = typeof rawType === 'string' ? rawType : 'paragraph';
  const lowerType = type.toLowerCase();

  if (lowerType === 'text') {
    return Number(textLevel) > 0 ? 'title' : 'paragraph';
  }

  if (lowerType.includes('title')) {
    return 'title';
  }

  if (lowerType.includes('table')) {
    return 'table';
  }

  if (lowerType.includes('image')) {
    return 'image';
  }

  // MinerU v2 会把图表/插图输出为 chart（部分版本为 figure）；它们带有
  // image_source 本地资产，应统一走图片渲染分支，而不是普通 Markdown 文本。
  if (lowerType.includes('chart') || lowerType.includes('figure')) {
    return 'image';
  }

  if (lowerType.includes('equation')) {
    return 'equation';
  }

  if (lowerType.includes('algorithm')) {
    return 'algorithm';
  }

  if (lowerType.includes('code')) {
    return 'code';
  }

  if (lowerType.includes('list')) {
    return 'list';
  }

  return type;
}

function extractMathText(input: unknown): string {
  const record = getRecord(input);
  const candidates = [
    record?.math_content,
    record?.content,
    record?.latex,
    record?.text,
    record?.value,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return normalizeRawLatexExpression(candidate);
    }
  }

  return normalizeRawLatexExpression(joinReadableText(collectTextParts(input)));
}

type InlineMarkdownPart = { text: string; startsWithKind: 'display_math' | 'inline_math' | 'text'; endsWithKind: 'display_math' | 'inline_math' | 'text' };

function inlineBoundarySeparator(prev: InlineMarkdownPart, next: InlineMarkdownPart): string {
  const left = prev.text.trimEnd(); const right = next.text.trimStart();
  if (!left || !right) return '';
  if (/\s$/.test(prev.text) || /^\s/.test(next.text)) return '';
  if (prev.endsWithKind === 'display_math' || next.startsWithKind === 'display_math') return '\n\n';
  if (prev.endsWithKind !== 'text' && next.startsWithKind !== 'text') {
    return left.endsWith('$$') || right.startsWith('$$') ? '\n\n' : ' ';
  }
  if (prev.endsWithKind === 'inline_math' && next.startsWithKind === 'text') {
    if (/^[A-Za-z0-9\u00C0-\u024F\u0370-\u03FF\u{1D400}-\u{1D7FF}]/u.test(right) || /^[([][A-Za-z0-9\\$]/.test(right) || /^[=<>+±×≤≥≈]/.test(right)) return ' ';
  }
  if (prev.endsWithKind === 'text' && next.startsWithKind === 'inline_math') {
    const latex = right.replace(/^\$+/, '');
    if (latex.startsWith('^')) return '';
    if (/[A-Za-z0-9,:;)\]\u00C0-\u024F\u0370-\u03FF]$/u.test(left)) return ' ';
  }
  return '';
}

function joinInlineMarkdownParts(parts: InlineMarkdownPart[]): InlineMarkdownPart {
  if (!parts.length) return { text: '', startsWithKind: 'text', endsWithKind: 'text' };
  let text = parts[0].text;
  for (let index = 1; index < parts.length; index += 1) {
    text += inlineBoundarySeparator(parts[index - 1], parts[index]) + parts[index].text;
  }
  return {
    text,
    startsWithKind: parts[0].startsWithKind,
    endsWithKind: parts[parts.length - 1].endsWithKind,
  };
}

function isUnescapedDollar(value: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 0;
}

export function stripMathDelimitersForPlainText(text: string): string {
  const currencyPattern = /\$\s*\d[\d,.]*(?:\s*(?:billion|million|thousand))?\s*(?:and|to|至|到|或|[-–—/,;&])\s*\$\s*\d[\d,.]*/gi;
  const currencyRanges: Array<{ start: number; end: number }> = [];
  let currencyMatch: RegExpExecArray | null;
  while ((currencyMatch = currencyPattern.exec(text)) !== null) {
    if (isLikelyCurrencySpan(currencyMatch[0])) currencyRanges.push({ start: currencyMatch.index, end: currencyPattern.lastIndex });
  }

  let output = '';
  let cursor = 0;
  while (cursor < text.length) {
    const currency = currencyRanges.find((range) => range.start === cursor);
    if (currency) {
      output += text.slice(currency.start, currency.end);
      cursor = currency.end;
      continue;
    }
    if (text[cursor] !== '$' || !isUnescapedDollar(text, cursor)) {
      output += text[cursor];
      cursor += 1;
      continue;
    }

    const display = text.startsWith('$$', cursor);
    const delimiter = display ? '$$' : '$';
    let closing = -1;
    let searchFrom = cursor + delimiter.length;
    while (searchFrom < text.length) {
      const next = text.indexOf('$', searchFrom);
      if (next < 0) break;
      if (display ? text.startsWith('$$', next) && isUnescapedDollar(text, next) : isUnescapedDollar(text, next)) {
        closing = next;
        break;
      }
      searchFrom = next + 1;
    }
    if (closing < 0) {
      output += delimiter;
      cursor += delimiter.length;
      continue;
    }
    output += text.slice(cursor + delimiter.length, closing);
    cursor = closing + delimiter.length;
  }
  return output;
}

function renderInlineMarkdownContent(input: unknown, listContext = false): string {
  return renderInlineMarkdownPart(input, listContext).text;
}

function renderInlineMarkdownPart(input: unknown, listContext = false): InlineMarkdownPart {
  if (input == null) {
    return { text: '', startsWithKind: 'text', endsWithKind: 'text' };
  }

  if (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') {
    // eslint-disable-next-line no-control-regex -- 将 MinerU 列表项中 NUL 占位符转为项目符号以便拆项
    const text = listContext ? String(input).replace(/\x00/g, '•') : String(input);
    return { text: sanitizeFakeSuperscripts(normalizeDisplayTypography(dehyphenateLineBreaks(text))), startsWithKind: 'text', endsWithKind: 'text' };
  }

  if (Array.isArray(input)) {
    const parts: InlineMarkdownPart[] = [];
    for (const item of input) {
      const rendered = renderInlineMarkdownPart(item, listContext);
      if (rendered.text) parts.push(rendered);
    }
    return joinInlineMarkdownParts(parts);
  }

  const record = getRecord(input);

  if (!record) {
    return { text: '', startsWithKind: 'text', endsWithKind: 'text' };
  }

  const nodeType = typeof record.type === 'string' ? record.type.toLowerCase() : '';

  if (nodeType === 'text') {
    const textContent = record.content ?? record.text ?? record.value;
    const nested = typeof textContent === 'string'
      ? { text: textContent, startsWithKind: 'text' as const, endsWithKind: 'text' as const }
      : renderInlineMarkdownPart(textContent, listContext);
    // eslint-disable-next-line no-control-regex -- 将 MinerU 列表项中 NUL 占位符转为项目符号以便拆项
    const normalizedInput = listContext ? nested.text.replace(/\x00/g, '•') : nested.text;
    return {
      text: sanitizeFakeSuperscripts(normalizeDisplayTypography(dehyphenateLineBreaks(normalizedInput))),
      startsWithKind: nested.startsWithKind,
      endsWithKind: nested.endsWithKind,
    };
  }

  if (nodeType === 'equation_inline' || nodeType === 'inline_equation') {
    const mathText = extractMathText(record);
    const text = mathText ? `$${mathText}$` : '';
    return { text, startsWithKind: 'inline_math', endsWithKind: 'inline_math' };
  }

  if (nodeType.includes('equation')) {
    const mathText = extractMathText(record);
    const text = mathText ? `$$\n${mathText}\n$$` : '';
    return { text, startsWithKind: 'display_math', endsWithKind: 'display_math' };
  }

  for (const key of [
    'paragraph_content',
    'title_content',
    'list_content',
    'list_items',
    'item_content',
    'algorithm_content',
    'algorithm_caption',
    'caption_content',
    'table_caption',
    'image_caption',
    'chart_caption',
    'caption',
    'table_footnote',
    'image_footnote',
    'chart_footnote',
    'content',
    'value',
  ]) {
    if (!(key in record)) {
      continue;
    }

    const rendered = renderInlineMarkdownPart(record[key], listContext);

    if (rendered.text) {
      return rendered;
    }
  }

  // fallback 只拼接可读文本字段；结构性资产字段（image_source / img_path / path
  // 等）与表格 html 都不应进入 Markdown，避免渲染或翻译出 images/<hash>.jpg、
  // <table> 源码之类的噪声。
  return joinInlineMarkdownParts(Object.entries(record)
    .filter(([key]) => !STRUCTURAL_CONTENT_KEYS.has(key) && key !== 'html')
    .map(([, value]) => renderInlineMarkdownPart(value, listContext))
    .filter((part) => part.text));
}

function cleanMineruListText(value: string): string {
  const lines = value.split(/\r?\n/).filter((line) => !isMineruListMetadataNoise(line));
  return removeSpelledMineruTokenNoise(lines.join('\n'))
    // eslint-disable-next-line no-misleading-character-class -- 需要匹配零宽连接符等组合字符，保持原有语义
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\btext\s*[_-]?\s*l\s*ist\s*text\b/gi, '')
    .replace(/\btext\s*[_-]\s*list\s*text\b/gi, '')
    .replace(/\btext\s*list\s*text\b/gi, '')
    .replace(/\btext\s*ist\s*text\b/gi, '')
    .replace(/\btextlist\s*text\b/gi, '')
    // eslint-disable-next-line no-control-regex -- 需要匹配并剔除不可见控制字符，保持原有字节级语义
    .replace(/\btext\s*(?=[\x00\u2022\u25cf\u25aa\u25ab\u25e6\ufffd])/gi, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function isMineruListMetadataNoise(value: string): boolean {
  const normalized = value
    // eslint-disable-next-line no-misleading-character-class -- 需要匹配零宽连接符等组合字符，保持原有语义
    .replace(/[\u200b\u200c\u200d\ufeff\u2060]/g, '')
    // eslint-disable-next-line no-control-regex -- Strip metadata control bytes only.
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();

  return !normalized || /^(?:text[\s_-]*list(?:\s+text)?|text\s+ist\s+text)$/i.test(normalized);
}

interface ParsedListItem {
  kind: 'ordered' | 'prefixed' | 'unordered';
  marker: string;
  text: string;
}

const ORDERED_LIST_MARKER_PATTERN = /^(\d+[.)])\s+([\s\S]+)$/;
const PREFIXED_LIST_MARKER_PATTERN = /^(\(\d+\)|\[\d+\]|[a-zA-Z]\))\s+([\s\S]+)$/;
const UNORDERED_LIST_MARKER_PATTERN = /^[-*+]\s+([\s\S]+)$/;

function hasPackedListBoundary(prefix: string): boolean {
  const endsInReference = /\b(?:Eq\.?|Fig\.?|Tab\.?|Sec\.?|Ref\.?|No\.?|Part|Step|Case|Chapter|Appendix|Vol\.?|pp\.?)$/i.test(prefix);
  const endsInOrdinalLabel = /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+(?:part|step|case|chapter|appendix)$/i.test(prefix);
  if (endsInReference && !endsInOrdinalLabel) {
    return false;
  }
  return /[.!?。！？;；:：)\]]$/.test(prefix) || prefix.length >= 12;
}

function splitPackedSequentialMarkersInLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) {
    return line;
  }

  // 仅当整行本身以编号起头且行内出现严格连续递增（+1）的同类编号时才拆分，
  // 绝不在参考文献年份（2019.）、文章编号（115169.）、型号（184.）或行内引用（[5]）处腰斩。
  const orderedStart = trimmed.match(/^(\d+)([.)])[ \t]+/);
  if (orderedStart) {
    let expected = Number(orderedStart[1]) + 1;
    const delim = orderedStart[2];
    const escapedDelim = delim === '.' ? '\\.' : '\\)';
    let result = trimmed;
    let searchFrom = orderedStart[0].length;

    while (expected <= 999) {
      const markerRe = new RegExp(`[ \\t]+(?=${expected}${escapedDelim}[ \\t]+)`);
      const tail = result.slice(searchFrom);
      const match = markerRe.exec(tail);
      if (!match || match.index === undefined) {
        break;
      }
      const splitAt = searchFrom + match.index;
      const prefix = result.slice(result.lastIndexOf('\n', splitAt) + 1, splitAt).trimEnd();
      if (!hasPackedListBoundary(prefix)) {
        searchFrom = splitAt + match[0].length + String(expected).length + 1;
        continue;
      }
      const wsLen = match[0].length;
      result = `${result.slice(0, splitAt)}\n${result.slice(splitAt + wsLen)}`;
      searchFrom = splitAt + 1 + String(expected).length + 2;
      expected += 1;
    }

    return result;
  }

  const bracketStart = trimmed.match(/^\[(\d+)\][ \t]+/);
  if (bracketStart) {
    let expected = Number(bracketStart[1]) + 1;
    let result = trimmed;
    let searchFrom = bracketStart[0].length;

    while (expected <= 999) {
      const markerRe = new RegExp(`[ \\t]+(?=\\[${expected}\\][ \\t]+)`);
      const tail = result.slice(searchFrom);
      const match = markerRe.exec(tail);
      if (!match || match.index === undefined) {
        break;
      }
      const splitAt = searchFrom + match.index;
      const prefix = result.slice(result.lastIndexOf('\n', splitAt) + 1, splitAt).trimEnd();
      if (!hasPackedListBoundary(prefix)) {
        searchFrom = splitAt + match[0].length + String(expected).length + 1;
        continue;
      }
      const wsLen = match[0].length;
      result = `${result.slice(0, splitAt)}\n${result.slice(splitAt + wsLen)}`;
      searchFrom = splitAt + 1 + String(expected).length + 3;
      expected += 1;
    }

    return result;
  }

  return line;
}

function splitListItems(value: string, options: { splitPackedSequential?: boolean } = {}): ParsedListItem[] {
  const cleaned = cleanMineruListText(value);

  if (!cleaned) {
    return [];
  }

  // 仅在真正项目符号（\x00 • ● ▪ ▫）或行首/非角度符号的白圆点（◦）处拆项；
  // 绝不在数字后的角度符号（90◦ / 180◦ / 360◦）、<sup>◦</sup> 标签内部或 OCR 替身符（，如 11631172）处拆碎列表项！
  const bulletNormalized = cleaned
    // eslint-disable-next-line no-control-regex -- 需要匹配并剔除不可见控制字符，保持原有字节级语义
    .replace(/\s*[\x00\u2022\u25cf\u25aa\u25ab]\s*/g, '\n- ')
    .replace(/(?:^|[ \t]+)\u25e6[ \t]+(?=\S)/g, '\n- ');

  const normalized = options.splitPackedSequential
    ? bulletNormalized
        .split(/\r?\n/)
        .map((line) => splitPackedSequentialMarkersInLine(line))
        .join('\n')
    : bulletNormalized;

  const items: ParsedListItem[] = [];

  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || isMineruListMetadataNoise(line)) {
      continue;
    }

    const orderedMatch = line.match(ORDERED_LIST_MARKER_PATTERN);
    if (orderedMatch) {
      const text = orderedMatch[2].trim();
      if (text && !isMineruListMetadataNoise(text)) {
        items.push({ kind: 'ordered', marker: orderedMatch[1], text });
      }
      continue;
    }

    const prefixedMatch = line.match(PREFIXED_LIST_MARKER_PATTERN);
    if (prefixedMatch) {
      const text = prefixedMatch[2].trim();
      if (text && !isMineruListMetadataNoise(text)) {
        items.push({ kind: 'prefixed', marker: prefixedMatch[1], text });
      }
      continue;
    }

    const unorderedMatch = line.match(UNORDERED_LIST_MARKER_PATTERN);
    if (!unorderedMatch && /^\s+/.test(rawLine) && items.length > 0) {
      items[items.length - 1].text += `\n  ${line}`;
      continue;
    }
    const body = (unorderedMatch ? unorderedMatch[1] : line).trim();
    if (body && !isMineruListMetadataNoise(body)) {
      items.push({ kind: 'unordered', marker: '-', text: body });
    }
  }

  return items;
}

function getMineruListItems(input: unknown): unknown[] {
  const record = getRecord(input);

  if (record) {
    if (Array.isArray(record.list_items)) {
      return record.list_items;
    }

    if (Array.isArray(record.list_content)) {
      return record.list_content;
    }

    if (Array.isArray(record.item_content)) {
      return [record.item_content];
    }

    if (Array.isArray(record.content)) {
      return record.content;
    }
  }

  return Array.isArray(input) ? input : [input];
}

export function renderListMarkdownContent(input: unknown): string {
  const rawItems = getMineruListItems(input);
  const splitPackedSequential = rawItems.length <= 1;
  const items = rawItems.flatMap((item) => {
    const record = getRecord(item);
    const content = record?.item_content ?? record?.list_content ?? record?.content ?? item;

    return splitListItems(sanitizeFakeSuperscripts(renderInlineMarkdownContent(content, true)), {
      splitPackedSequential,
    });
  });

  if (items.length === 0) {
    return '';
  }

  const allPrefixed = items.every((item) => item.kind === 'prefixed');
  if (allPrefixed) {
    return items.map((item) => `${item.marker} ${item.text}`).join('\n\n');
  }

  return items
    .map((item) => {
      if (item.kind === 'ordered' || item.kind === 'prefixed') {
        return `${item.marker} ${item.text}`;
      }
      return `- ${item.text}`;
    })
    .join('\n');
}

export function extractTableHtmlFromMineruBlock(
  block: PositionedMineruBlock,
): string | undefined {
  const content = getRecord(block.content);
  return [content?.html, content?.table_body].find(
    (html): html is string => typeof html === 'string' && /<table\b[^>]*>[\s\S]*<\/table\s*>/i.test(html),
  );
}

export function extractMineruAssetPathFromBlock(
  block: PositionedMineruBlock,
): string | undefined {
  const content = getRecord(block.content);
  const imageSource = getRecord(content?.image_source);
  for (const candidate of [imageSource?.path, content?.img_path, content?.path, content?.image_path]) {
    if (typeof candidate !== 'string') {
      continue;
    }

    const trimmed = candidate.trim();
    // 跨页表格分片可能只保留目录名，继续尝试其他资产字段。
    if (!trimmed || /[\\/]$/.test(trimmed)) {
      continue;
    }

    const segments = trimmed.split(/[\\/]/).filter(Boolean);
    const baseName = segments[segments.length - 1];
    if (baseName && baseName !== '.' && baseName !== '..' && sanitizeMineruAssetReference(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

export function resolveMineruAssetPath(
  mineruPath: string,
  assetPath: string,
): string | undefined {
  if (!mineruPath.trim() || !assetPath.trim()) {
    return undefined;
  }

  if (mineruPath.startsWith('cloud:')) {
    return undefined;
  }

  // content_list 是不可信数据：绝对路径、盘符、UNC、ADS 与 `..` 一律拒绝，
  // 不允许把任意路径直接交给 read_binary_file_base64。
  const reference = sanitizeMineruAssetReference(assetPath);
  if (!reference) {
    return undefined;
  }

  return joinPath(getDirectoryPath(mineruPath), ...reference.split('/'));
}

export function extractCaptionFromMineruBlock(block: PositionedMineruBlock): string {
  switch (block.type) {
    case 'table':
      // 严格提取：table_caption 为空时不得回退到整个 content，
      // 否则 html 表格源码会被当作图注显示。
      return extractTypedInlineMarkdown(block, ['table_caption', 'caption'], {
        allowFallback: false,
      });
    case 'image':
      return extractTypedInlineMarkdown(block, ['image_caption', 'chart_caption', 'caption'], {
        allowFallback: false,
      });
    default:
      return '';
  }
}

export function extractTableFootnoteFromMineruBlock(block: PositionedMineruBlock): string {
  if (block.type !== 'table') {
    return '';
  }
  return extractTypedInlineMarkdown(block, ['table_footnote', 'footnote'], {
    allowFallback: false,
  });
}

function inferHeadingLevelFromText(titleText: string): number {
  const trimmed = titleText.trim();
  if (!trimmed) {
    return 2;
  }
  if (/^(?:\d+\.\d+\.\d+(?:\.\d+)*|[A-Z]\.\d+\.\d+)\.?\s+/.test(trimmed)) {
    return 4;
  }
  if (/^(?:\d+\.\d+|[A-Z]\.\d+)\.?\s+/.test(trimmed)) {
    return 3;
  }
  if (
    /^(?:\d+\.?|[IVX]+\.|Appendix\b|References\b|Abstract\b|Acknowledgments?\b|Conclusion\b|第[一二三四五六七八九十百\d]+[章节])/i.test(
      trimmed,
    )
  ) {
    return 2;
  }
  return 2;
}

function extractRawPreservedText(input: unknown): string {
  if (input == null) {
    return '';
  }
  if (typeof input === 'string') {
    return input.replace(/\r\n?/g, '\n');
  }
  if (Array.isArray(input)) {
    return input
      .map((item) => {
        if (typeof item === 'string') {
          return item.replace(/\r\n?/g, '\n');
        }
        return extractRawPreservedText(item);
      })
      .join('');
  }
  const record = getRecord(input);
  if (!record) return String(input);
  return extractRawPreservedText(record.content ?? record.text ?? record.value ?? '');
}

function extractCodeFromMineruBlock(block: PositionedMineruBlock): {
  caption: string;
  language: string;
  code: string;
} {
  const content = getRecord(block.content);
  const caption = extractTypedInlineMarkdown(block, ['code_caption', 'caption'], {
    allowFallback: false,
  });
  const rawCodeSource =
    content?.code_body ??
    content?.code_content ??
    content?.text ??
    content?.content ??
    block.content;
  const code = extractRawPreservedText(rawCodeSource).replace(/^\n+|\n+$/g, '');

  const rawLangCandidates = [content?.language, content?.lang, content?.sub_type];
  let language = '';
  for (const candidate of rawLangCandidates) {
    if (typeof candidate !== 'string') continue;
    const normalized = candidate.trim().toLowerCase();
    if (
      normalized &&
      normalized !== 'code' &&
      normalized !== 'algorithm' &&
      /^[a-z0-9+#._-]{1,24}$/i.test(normalized)
    ) {
      language = normalized;
      break;
    }
  }

  return { caption, language, code };
}

export function extractAlgorithmFromMineruBlock(block: PositionedMineruBlock): {
  caption: string;
  lines: string[];
} {
  const content = getRecord(block.content);
  const caption = extractTypedInlineMarkdown(block, ['algorithm_caption', 'code_caption', 'caption'], {
    allowFallback: false,
  });
  const rawBodySource =
    content?.algorithm_content ??
    content?.code_body ??
    content?.text ??
    content?.content ??
    block.content;
  const rawBody = extractRawPreservedText(rawBodySource);
  const lines = rawBody
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line, index, arr) => {
      if (line.trim()) return true;
      // 去掉首尾空行，保留正文内部合理空行
      return index > 0 && index < arr.length - 1;
    });

  return { caption, lines };
}

function formatTableMarkdownParts(block: PositionedMineruBlock): string {
  const caption = extractCaptionFromMineruBlock(block).trim();
  const tableHtml = extractTableHtmlFromMineruBlock(block);
  const tableMarkdown = tableHtml ? htmlTableToMarkdown(tableHtml).trim() : '';
  const footnote = extractTableFootnoteFromMineruBlock(block).trim();

  return [caption, tableMarkdown, footnote].filter(Boolean).join('\n\n');
}

function toMarkdownFragment(block: PositionedMineruBlock, plainText: string): string {
  // 手动/AI 修正后的文本优先：用户已经确认过结构与版式，不再套用原始块类型模板。
  const textOverride = block.textOverride?.trim();

  if (textOverride) {
    return textOverride;
  }

  const structuredMarkdown = renderInlineMarkdownContent(block.content).trim();
  const safeText = plainText || `未提取到 ${block.type} 文本`;

  switch (block.type) {
    case 'title': {
      const headingBody = structuredMarkdown || safeText;
      if (/^#{1,6}\s+/.test(headingBody)) {
        return headingBody;
      }
      const rawLevel = extractMineruHeadingLevel(block) ?? inferHeadingLevelFromText(headingBody);
      const clampedLevel = Math.max(1, Math.min(4, rawLevel));
      return `${'#'.repeat(clampedLevel)} ${headingBody}`;
    }
    case 'list': {
      const listMarkdown = renderListMarkdownContent(block.content);
      const fallbackListMarkdown = renderListMarkdownContent(structuredMarkdown || safeText);

      return listMarkdown || fallbackListMarkdown || `- ${safeText}`;
    }
    case 'equation': {
      const mathText = extractMathText(block.content);
      return mathText ? `$$\n${mathText}\n$$` : structuredMarkdown || safeText;
    }
    case 'code': {
      const { caption, language, code } = extractCodeFromMineruBlock(block);
      const body = code || safeText;
      const fence = body.includes('```') ? '````' : '```';
      const fenced = `${fence}${language}\n${body}\n${fence}`;
      return caption ? `${caption}\n\n${fenced}` : fenced;
    }
    case 'algorithm': {
      const { caption, lines } = extractAlgorithmFromMineruBlock(block);
      const body = lines.join('\n');
      if (caption && body) {
        return `${caption}\n${body}`;
      }
      return caption || body || structuredMarkdown || safeText;
    }
    case 'image': {
      // 无图注且无 OCR 正文的视觉块不产生文本片段：纯资源路径不应成为
      // 翻译单元，界面也不需要“未提取到文本”之类的占位说明。
      const caption = extractTypedInlineMarkdown(block, ['image_caption', 'chart_caption', 'caption'], { allowFallback: false });
      const footnote = extractTypedInlineMarkdown(block, ['image_footnote', 'chart_footnote', 'footnote'], { allowFallback: false });
      return [caption, footnote].filter(Boolean).join('\n\n') || structuredMarkdown || plainText || '';
    }
    case 'table': {
      const formatted = formatTableMarkdownParts(block);
      if (formatted) {
        return formatted;
      }
      return structuredMarkdown || plainText || '';
    }
    case 'caption':
      return `> ${sanitizeFakeSuperscripts(structuredMarkdown || safeText)}`;
    default: {
      const content = structuredMarkdown || safeText;
      return sanitizeDropCapArtifacts(sanitizeFakeSuperscripts(content));
    }
  }
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readBBox(value: unknown): BBox | undefined {
  if (!Array.isArray(value) || value.length !== 4) {
    return undefined;
  }

  const numbers = value.map(toFiniteNumber);

  if (numbers.some((number) => number == null)) {
    return undefined;
  }

  const bbox = numbers as BBox;

  return isValidBBox(bbox) ? bbox : undefined;
}

function readPageSize(value: unknown): BBoxPageSize | undefined {
  if (!Array.isArray(value) || value.length < 2) {
    return undefined;
  }

  const width = toFiniteNumber(value[0]);
  const height = toFiniteNumber(value[1]);

  if (!width || !height || width <= 0 || height <= 0) {
    return undefined;
  }

  return [width, height];
}

function readCoordinateSystem(
  value: unknown,
  fallback: BBoxCoordinateSystem,
): BBoxCoordinateSystem {
  return value === 'pdf' || value === 'normalized-1000' ? value : fallback;
}

function normalizeMineruBlock(
  input: unknown,
  pageIndex: number,
  blockIndex: number,
  fallbackCoordinateSystem: BBoxCoordinateSystem,
): MineruBlockBase {
  if (!input || typeof input !== 'object') {
    throw new Error(`第 ${pageIndex + 1} 页第 ${blockIndex + 1} 个块不是有效对象`);
  }

  const rawBlock = input as Record<string, unknown>;
  const bbox = readBBox(rawBlock.bbox);

  return {
    type: mapFlatContentType(rawBlock),
    content: pickFlatContent(rawBlock),
    bbox,
    bboxCoordinateSystem: readCoordinateSystem(
      rawBlock.bboxCoordinateSystem,
      fallbackCoordinateSystem,
    ),
    bboxPageSize: readPageSize(rawBlock.bboxPageSize),
  };
}

function mapFlatContentType(rawBlock: Record<string, unknown>): string {
  return normalizeRawBlockType(rawBlock.type, getRecord(rawBlock.content)?.text_level ?? rawBlock.text_level);
}

function pickFlatContent(rawBlock: Record<string, unknown>): Record<string, unknown> {
  const contentKeys = [
    'text',
    'text_level',
    'level',
    'table_body',
    'table_caption',
    'table_footnote',
    'image_caption',
    'image_footnote',
    'chart_caption',
    'chart_footnote',
    'algorithm_content',
    'algorithm_caption',
    'img_path',
    'code_body',
    'code_content',
    'code_caption',
    'code_footnote',
    'language',
    'lang',
    'sub_type',
  ];
  contentKeys.push('html', 'image_source', 'path', 'image_path', 'caption', 'footnote',
    'paragraph_content', 'title_content', 'list_content', 'list_items', 'math_content', 'latex');
  const nestedContent = getRecord(rawBlock.content);
  const content: Record<string, unknown> = nestedContent ? { ...nestedContent } :
    rawBlock.content != null ? { value: rawBlock.content } : {};

  for (const key of contentKeys) {
    if (!(key in content) && key in rawBlock) {
      content[key] = rawBlock[key];
    }
  }

  return Object.keys(content).length > 0 ? content : { value: rawBlock.content ?? null };
}

function parseFlatContentList(items: unknown[]): MineruPage[] {
  const pages: MineruPage[] = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }

    const rawBlock = item as Record<string, unknown>;
    const rawPageIndex = toFiniteNumber(rawBlock.page_idx);
    const pageIndex = rawPageIndex != null && rawPageIndex >= 0 ? Math.floor(rawPageIndex) : 0;
    const page = pages[pageIndex] ?? [];

    page.push({
      type: mapFlatContentType(rawBlock),
      content: pickFlatContent(rawBlock),
      bbox: readBBox(rawBlock.bbox),
      bboxCoordinateSystem: 'normalized-1000',
    });

    pages[pageIndex] = page;
  }

  return pages.map((page) => page ?? []);
}

function mapMiddleBlockType(rawType: unknown): string {
  return normalizeRawBlockType(rawType);
}

function extractMiddleContent(rawBlock: Record<string, unknown>): Record<string, unknown> {
  const content = pickFlatContent(rawBlock);
  const textLines: string[] = [];
  const visit = (block: Record<string, unknown>) => {
    const nestedContent = pickFlatContent(block);
    for (const key of ['html', 'table_body', 'img_path', 'image_path', 'image_source']) {
      if (nestedContent[key] && !content[key]) content[key] = nestedContent[key];
    }
    for (const line of Array.isArray(block.lines) ? block.lines : []) {
      const spans = getRecord(line)?.spans;
      if (!Array.isArray(spans)) continue;
      const text = spans.map((span) => {
        const rawSpan = getRecord(span);
        if (!rawSpan) return '';
        const type = rawSpan.type;
        if (type === 'inline_equation' || type === 'interline_equation') {
          const math = extractMathText(rawSpan);
          return type === 'inline_equation' ? `$${math}$` : `$$\n${math}\n$$`;
        }
        if (type === 'text' || type == null) {
          return extractRawPreservedText(rawSpan.content ?? rawSpan.text ?? '');
        }
        for (const key of ['html', 'table_body', 'img_path', 'image_path', 'image_source']) {
          if (rawSpan[key] && !content[key]) content[key] = rawSpan[key];
        }
        return '';
      }).join('');
      if (text) textLines.push(text);
    }
    for (const child of Array.isArray(block.blocks) ? block.blocks : []) {
      const nested = getRecord(child);
      if (nested) visit(nested);
    }
  };
  visit(rawBlock);
  if (textLines.length > 0) content.text = textLines.join('\n');
  content.raw_type = rawBlock.type;
  return content;
}

function parseMiddleJson(raw: Record<string, unknown>): MineruPage[] {
  if (!Array.isArray(raw.pdf_info)) {
    throw new Error('MinerU middle JSON 缺少 pdf_info 数组');
  }

  const pages: MineruPage[] = [];

  for (const pageInfo of raw.pdf_info) {
    if (!pageInfo || typeof pageInfo !== 'object') {
      continue;
    }

    const rawPage = pageInfo as Record<string, unknown>;
    const rawPageIndex = toFiniteNumber(rawPage.page_idx);
    const pageIndex = rawPageIndex != null && rawPageIndex >= 0 ? Math.floor(rawPageIndex) : pages.length;
    const pageSize = readPageSize(rawPage.page_size);
    const paraBlocks = Array.isArray(rawPage.para_blocks) ? rawPage.para_blocks : [];

    pages[pageIndex] = paraBlocks
      .filter((block) => block && typeof block === 'object')
      .map((block) => {
        const rawBlock = block as Record<string, unknown>;

        return {
          type: mapMiddleBlockType(rawBlock.type),
          content: extractMiddleContent(rawBlock),
          bbox: readBBox(rawBlock.bbox),
          bboxCoordinateSystem: 'pdf',
          bboxPageSize: pageSize,
        };
      });
  }

  return pages.map((page) => page ?? []);
}

export function parseMineruPages(payload: string | unknown): MineruPage[] {
  const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;

  if (Array.isArray(parsed)) {
    // 兼容 MinerU 结构：每页可能是二维子数组，也可能是以数字索引为键的页字典对象（如超页大文件拆分合并产物）。
    const normalizedPageArrays = parsed.map((pageCandidate) => {
      if (Array.isArray(pageCandidate)) {
        return pageCandidate;
      }
      if (
        pageCandidate &&
        typeof pageCandidate === 'object' &&
        !('type' in (pageCandidate as Record<string, unknown>))
      ) {
        const values = Object.values(pageCandidate as Record<string, unknown>);
        if (
          values.every((v) => v && typeof v === 'object' && 'type' in (v as Record<string, unknown>))
        ) {
          return values;
        }
      }
      return null;
    });

    if (normalizedPageArrays.length > 0 && normalizedPageArrays.every((p): p is unknown[] => Array.isArray(p))) {
      return normalizedPageArrays.map((page, pageIndex) => {
        return page.map((block, blockIndex) => {
          return normalizeMineruBlock(block, pageIndex, blockIndex, 'normalized-1000');
        });
      });
    }

    return parseFlatContentList(parsed);
  }

  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).pdf_info)) {
    return parseMiddleJson(parsed as Record<string, unknown>);
  }

  throw new Error('MinerU JSON 必须是 content_list_v2、content_list 或 middle JSON');
}

function isMarkdownTableBlock(value: string): boolean {
  const lines = value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  return (
    lines.length >= 2 &&
    lines.every((line) => line.startsWith('|') && line.endsWith('|')) &&
    lines.some((line) => /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(line))
  );
}

function isMarkdownListLine(line: string): boolean {
  return /^(\s*)([-*+]|\d+[.)])\s+\S/.test(line);
}

function isMarkdownListContinuation(line: string): boolean {
  return /^\s{2,}\S/.test(line);
}

function stripMarkdownHeading(value: string): string {
  return value.replace(/^#{1,6}\s+/, '').trim();
}

function stripMathFence(value: string): string {
  const trimmed = value.trim();
  const displayMathMatch = trimmed.match(/^\$\$\s*([\s\S]*?)\s*\$\$$/);
  const bracketMathMatch = trimmed.match(/^\\\[\s*([\s\S]*?)\s*\\\]$/);

  return (displayMathMatch?.[1] ?? bracketMathMatch?.[1] ?? trimmed).trim();
}

function extractMarkdownImage(value: string): { alt: string; path: string } | null {
  const match = value.match(/!\[([^\]]*)\]\(([^)]+)\)/);

  if (!match) {
    return null;
  }

  return {
    alt: match[1]?.trim() ?? '',
    path: match[2]?.trim().replace(/^<|>$/g, '') ?? '',
  };
}

function inferMarkdownBlockType(markdown: string): MineruBlockBase['type'] {
  const trimmed = markdown.trim();

  if (/^#{1,6}\s+\S/.test(trimmed)) {
    return 'title';
  }

  if (
    /^\$\$[\s\S]*\$\$$/.test(trimmed) ||
    /^\\\[[\s\S]*\\\]$/.test(trimmed) ||
    /^```(?:latex|tex|math|katex)\s*[\s\S]*```$/i.test(trimmed)
  ) {
    return 'equation';
  }

  if (isMarkdownTableBlock(trimmed) || /^<table[\s\S]*<\/table>$/i.test(trimmed)) {
    return 'table';
  }

  if (extractMarkdownImage(trimmed)) {
    return 'image';
  }

  const nonEmptyLines = trimmed.split('\n').filter((line) => line.trim());
  if (
    nonEmptyLines.length > 0 &&
    nonEmptyLines.every((line, index) =>
      isMarkdownListLine(line) || (index > 0 && isMarkdownListContinuation(line))
    )
  ) {
    return 'list';
  }

  return 'paragraph';
}

function createMarkdownMineruBlock(markdown: string): MineruBlockBase | null {
  const normalizedMarkdown = normalizeMarkdownMath(markdown.trim());

  if (!normalizedMarkdown) {
    return null;
  }

  const type = inferMarkdownBlockType(normalizedMarkdown);

  if (type === 'title') {
    const headingMatch = normalizedMarkdown.match(/^(#{1,6})\s+/);
    const textLevel = headingMatch ? headingMatch[1].length : 1;

    return {
      type,
      content: {
        markdown: normalizedMarkdown,
        title_content: stripMarkdownHeading(normalizedMarkdown),
        text_level: textLevel,
      },
    };
  }

  if (type === 'equation') {
    return {
      type,
      content: {
        markdown: normalizedMarkdown,
        math_content: stripMathFence(normalizedMarkdown),
      },
    };
  }

  if (type === 'image') {
    const image = extractMarkdownImage(normalizedMarkdown);

    return {
      type,
      content: {
        markdown: normalizedMarkdown,
        image_caption: image?.alt ?? '',
        image_path: image?.path ?? '',
      },
    };
  }

  if (type === 'table') {
    return {
      type,
      content: {
        markdown: normalizedMarkdown,
        table_body: /^<table/i.test(normalizedMarkdown) ? normalizedMarkdown : undefined,
      },
    };
  }

  return {
    type,
    content: {
      markdown: normalizedMarkdown,
    },
  };
}

function flushMarkdownBlock(buffer: string[], blocks: MineruBlockBase[]): void {
  const block = createMarkdownMineruBlock(buffer.join('\n'));

  if (block) {
    blocks.push(block);
  }

  buffer.length = 0;
}

export function parseMineruMarkdownPages(markdownText: string): MineruPage[] {
  const text = markdownText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();

  if (!text) {
    return [];
  }

  const blocks: MineruBlockBase[] = [];
  const buffer: string[] = [];
  const lines = text.split('\n');
  let fencedBlock: { marker: string; isMath: boolean } | null = null;

  const flush = () => flushMarkdownBlock(buffer, blocks);

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(```+|~~~+)(.*)$/);

    if (fencedBlock) {
      buffer.push(line);

      if (trimmed.startsWith(fencedBlock.marker)) {
        flush();
        fencedBlock = null;
      }

      continue;
    }

    if (!trimmed) {
      flush();
      continue;
    }

    if (fenceMatch) {
      flush();
      buffer.push(line);
      fencedBlock = {
        marker: fenceMatch[1],
        isMath: /(?:latex|tex|math|katex)/i.test(fenceMatch[2] ?? ''),
      };
      continue;
    }

    if (trimmed.startsWith('$$')) {
      flush();
      buffer.push(line);

      if (!/^\$\$[\s\S]+\$\$$/.test(trimmed)) {
        fencedBlock = {
          marker: '$$',
          isMath: true,
        };
      } else {
        flush();
      }

      continue;
    }

    if (/^#{1,6}\s+\S/.test(trimmed)) {
      flush();
      buffer.push(line);
      flush();
      continue;
    }

    if (isMarkdownTableBlock(line)) {
      flush();
      buffer.push(line);
      flush();
      continue;
    }

    const currentIsTable = buffer.length > 0 && buffer.every((entry) => entry.trim().startsWith('|'));
    const lineIsTable = trimmed.startsWith('|') && trimmed.endsWith('|');

    if (lineIsTable) {
      if (!currentIsTable) {
        flush();
      }

      buffer.push(line);
      continue;
    }

    if (currentIsTable) {
      flush();
    }

    const currentIsList = buffer.length > 0 && isMarkdownListLine(buffer[0] ?? '');
    const lineIsList = isMarkdownListLine(line) || (currentIsList && isMarkdownListContinuation(line));

    if (lineIsList) {
      if (!currentIsList && buffer.length > 0) {
        flush();
      }

      buffer.push(line);
      continue;
    }

    if (currentIsList) {
      flush();
    }

    if (extractMarkdownImage(trimmed)) {
      flush();
      buffer.push(line);
      flush();
      continue;
    }

    buffer.push(line);
  }

  flush();

  return blocks.length > 0 ? [blocks] : [];
}

export interface FlattenMineruPagesState {
  lastTextParagraph: PositionedMineruBlock | null;
  lastContentfulTable: PositionedMineruBlock | null;
  lastLogicalContinuationAnchor?: { block: PositionedMineruBlock; text: string } | null;
}

export interface FlattenMineruPagesOptions {
  pageIndexOffset?: number;
  state?: FlattenMineruPagesState;
}

const CONTINUATION_TERMINAL_PUNCT_PATTERN = /[.!?:;。！？：；…]["”’」』)\]]*$/;
const NON_CONTINUATION_NEXT_START_PATTERN =
  /^(?:[-*+•▪◦]\s+|\d+(?:\.\d+)*[.)、]\s+|\(\d+\)\s*|\[\d+\]\s*|[a-zA-Z]\)\s+|(?:Table|Tab\.|Fig\.|Figure|Algorithm|Listing|Theorem|Lemma|Proposition|Definition|Corollary|Proof|Remark|Appendix|Section|Chapter)\s*(?:\d|[A-Z]|[.:])|第[一二三四五六七八九十百\d]+[章节条款部分]|图\s*\d|表\s*\d|算法\s*\d|引理|定理|证明)/;

function normalizeBBoxFraction(
  block: PositionedMineruBlock,
): [number, number, number, number] | null {
  if (!isValidBBox(block.bbox)) {
    return null;
  }

  const [x0, y0, x1, y1] = block.bbox;
  if (block.bboxCoordinateSystem === 'pdf' && block.bboxPageSize) {
    const [width, height] = block.bboxPageSize;
    if (width > 0 && height > 0) {
      return [x0 / width, y0 / height, x1 / width, y1 / height];
    }
  }

  return [x0 / 1000, y0 / 1000, x1 / 1000, y1 / 1000];
}

/**
 * 判定相邻两段 `paragraph` 是否为高置信度的跨页或跨栏逻辑续段（D3）。
 * 仅用于为后段打上轻量 `continuationOfBlockId` 标记，不修改既有 `blockId` 或 `bbox`。
 */
export function isLikelyParagraphContinuation(
  prevBlock: PositionedMineruBlock,
  prevText: string,
  nextBlock: PositionedMineruBlock,
  nextText: string,
): boolean {
  if (prevBlock.type !== 'paragraph' || nextBlock.type !== 'paragraph') {
    return false;
  }

  const prevTrimmed = prevText.trim();
  const nextTrimmed = nextText.trim();
  if (prevTrimmed.length < 4 || !nextTrimmed) {
    return false;
  }

  const isNextPage = nextBlock.pageIndex === prevBlock.pageIndex + 1;
  if (isNextPage) {
    const prevFrac = normalizeBBoxFraction(prevBlock);
    const nextFrac = normalizeBBoxFraction(nextBlock);
    if (prevFrac && nextFrac && (
      (prevFrac[3] < 0.45 && nextFrac[1] >= 0.25) ||
      (prevFrac[1] < 0.25 && nextFrac[1] < 0.25 && prevFrac[3] < 0.35)
    )) {
      return false;
    }
  }
  let isSamePageNextColumn = false;
  if (!isNextPage && nextBlock.pageIndex === prevBlock.pageIndex) {
    const prevFrac = normalizeBBoxFraction(prevBlock);
    const nextFrac = normalizeBBoxFraction(nextBlock);
    if (prevFrac && nextFrac) {
      // 同页右栏：x0 明显右移（>25% 页宽）且 y0 回到前段底边上方（至少 15% 页高）
      isSamePageNextColumn =
        nextFrac[0] > prevFrac[0] + 0.25 && nextFrac[1] < prevFrac[3] - 0.15;
    }
  }

  if (!isNextPage && !isSamePageNextColumn) {
    return false;
  }

  if (CONTINUATION_TERMINAL_PUNCT_PATTERN.test(prevTrimmed)) {
    return false;
  }

  if (NON_CONTINUATION_NEXT_START_PATTERN.test(nextTrimmed)) {
    return false;
  }

  // 英文连字符断词跨页/跨栏（例如 "high-dimen-" + "sional"）
  if (/[A-Za-z]-$/.test(prevTrimmed) && /^[A-Za-z]/.test(nextTrimmed)) {
    return true;
  }

  // 英文小写字母或续接标点开头
  if (/^[a-z,;:\])]/.test(nextTrimmed)) {
    return true;
  }

  // 中文连续语段：前段以汉字、逗号、顿号或行内公式结束，后段以汉字或续接逗号开头
  if (
    /[\u4e00-\u9fff，、,)$]$/.test(prevTrimmed) &&
    /^[\u4e00-\u9fff，、]/.test(nextTrimmed)
  ) {
    return true;
  }

  return false;
}

export function flattenMineruPages(
  pages: MineruPage[],
  options?: FlattenMineruPagesOptions,
): PositionedMineruBlock[] {
  const pageIndexOffset =
    typeof options?.pageIndexOffset === 'number' && Number.isFinite(options.pageIndexOffset)
      ? Math.max(0, Math.floor(options.pageIndexOffset))
      : 0;
  const blocks = pages.flatMap((page, localPageIndex) => {
    const pageIndex = pageIndexOffset + localPageIndex;
    return page.map((block, blockIndex) => ({
      ...block,
      blockId: `page-${pageIndex + 1}-block-${blockIndex + 1}`,
      pageIndex,
      blockIndex,
    }));
  });
  let lastTextParagraph: PositionedMineruBlock | null = options?.state?.lastTextParagraph ?? null;
  let lastContentfulTable: PositionedMineruBlock | null = options?.state?.lastContentfulTable ?? null;
  let lastLogicalContinuationAnchor: { block: PositionedMineruBlock; text: string } | null =
    options?.state?.lastLogicalContinuationAnchor ?? null;

  const flattened = blocks.map((block) => {
    if (isPageDecorationBlockType(block.type)) {
      // 页眉、页脚、页码与页脚注不应打断正文跨页续段的判定
      return block;
    }

    if (block.type === 'title') {
      lastTextParagraph = null;
      lastContentfulTable = null;
    }
    if (lastTextParagraph && block.pageIndex - lastTextParagraph.pageIndex > 2) {
      lastTextParagraph = null;
    }
    if (lastContentfulTable && block.pageIndex - lastContentfulTable.pageIndex > 2) {
      lastContentfulTable = null;
    }
    const blockText = extractTextFromMineruBlock(block).trim();
    const isEmptyParagraphContinuation =
      block.type === 'paragraph' &&
      Boolean(block.bbox) &&
      !blockText &&
      lastTextParagraph != null;

    if (isEmptyParagraphContinuation && lastTextParagraph) {
      return {
        ...block,
        contentSourceBlockId: lastTextParagraph.blockId,
      };
    }

    if (block.type === 'paragraph' && blockText) {
      lastTextParagraph = block;
      if (
        lastLogicalContinuationAnchor &&
        isLikelyParagraphContinuation(
          lastLogicalContinuationAnchor.block,
          lastLogicalContinuationAnchor.text,
          block,
          blockText,
        )
      ) {
        const linkedBlock: PositionedMineruBlock = {
          ...block,
          continuationOfBlockId: lastLogicalContinuationAnchor.block.blockId,
        };
        lastLogicalContinuationAnchor = { block: linkedBlock, text: blockText };
        return linkedBlock;
      }

      lastLogicalContinuationAnchor = { block, text: blockText };
      return block;
    }

    // 非正文块（标题、图表、公式、列表、代码、算法等）打断连续段落链
    lastLogicalContinuationAnchor = null;

    if (block.type === 'table') {
      // MinerU 云端会把跨页表格合并进第一个分片，后续分片只留下没有
      // html、没有截图文件名的空壳块。将其标记为续块，由查看器隐藏并
      // 把 PDF 点击解析到合并表格上，避免渲染出无效的错误卡片。
      const hasTableContent = Boolean(
        blockText ||
        extractTableHtmlFromMineruBlock(block) ||
        extractMineruAssetPathFromBlock(block)
      );

      if (!hasTableContent && lastContentfulTable) {
        return {
          ...block,
          contentSourceBlockId: lastContentfulTable.blockId,
        };
      }

      if (hasTableContent) {
        lastContentfulTable = block;
      }
    }

    return block;
  });

  if (options?.state) {
    options.state.lastTextParagraph = lastTextParagraph;
    options.state.lastContentfulTable = lastContentfulTable;
    options.state.lastLogicalContinuationAnchor = lastLogicalContinuationAnchor;
  }

  return flattened;
}

export function resolveMineruBlockContentSource(
  block: PositionedMineruBlock,
  blockById: Map<string, PositionedMineruBlock>,
): PositionedMineruBlock {
  return block.contentSourceBlockId
    ? blockById.get(block.contentSourceBlockId) ?? block
    : block;
}

export function extractTextFromMineruBlock(block: PositionedMineruBlock): string {
  // 用户编辑过的块以编辑文本为准；这是阅读、翻译、摘要与 RAG 分块的共同来源。
  if (block.textOverride?.trim()) {
    return block.textOverride;
  }

  if (block.type === 'table') {
    // 图注、表格正文与表注都进入索引，确保 RAG 与摘要完整可见。
    const caption = extractCaptionFromMineruBlock(block);
    const tableHtml = extractTableHtmlFromMineruBlock(block);
    const markdown = getRecord(block.content)?.markdown;
    const tableText = tableHtml ? htmlTableToMarkdown(tableHtml)
      : typeof markdown === 'string' && isMarkdownTableBlock(markdown) ? normalizeDisplayTypography(markdown) : '';
    const footnote = extractTableFootnoteFromMineruBlock(block);

    return [caption, tableText, footnote].map((value) => value.trim()).filter(Boolean).join('\n\n');
  }

  if (block.type === 'image') {
    return extractTypedInlineMarkdown(block, [
      'image_caption',
      'chart_caption',
      'image_footnote',
      'chart_footnote',
      'caption',
      'footnote',
    ]);
  }

  if (block.type === 'title') {
    return extractMineruHeadingText(block);
  }

  if (block.type === 'equation') {
    return extractMathText(block.content);
  }

  if (block.type === 'code') {
    const { caption, code } = extractCodeFromMineruBlock(block);
    return [caption, code].filter(Boolean).join('\n\n');
  }

  if (block.type === 'algorithm') {
    const { caption, lines } = extractAlgorithmFromMineruBlock(block);
    return [caption, lines.join('\n')].filter(Boolean).join('\n');
  }

  return sanitizeDropCapArtifacts(sanitizeFakeSuperscripts(normalizeDisplayTypography(joinReadableText(collectTextParts(block.content)))));
}

export function extractTranslatableMarkdownFromMineruBlock(
  block: PositionedMineruBlock,
): string {
  if (block.textOverride?.trim()) {
    return block.textOverride.trim();
  }
  if (block.type === 'table') {
    const formatted = formatTableMarkdownParts(block);
    if (formatted) {
      return formatted;
    }
  }
  const plainText = extractTextFromMineruBlock(block);
  return toMarkdownFragment(block, plainText);
}

export function buildRenderableBlocks(
  blocks: PositionedMineruBlock[],
  mineruPath?: string,
): RenderableMineruBlock[] {
  return blocks.map((block) => {
    const plainText = extractTextFromMineruBlock(block);
    const mathText = block.type === 'equation' ? extractMathText(block.content) : undefined;
    const tableHtml = block.type === 'table' ? extractTableHtmlFromMineruBlock(block) : undefined;
    const tableFootnote =
      block.type === 'table' ? extractTableFootnoteFromMineruBlock(block) || undefined : undefined;
    const algorithmData =
      block.type === 'algorithm' ? extractAlgorithmFromMineruBlock(block) : undefined;
    const captionText =
      block.type === 'table' || block.type === 'image'
        ? extractCaptionFromMineruBlock(block)
        : undefined;
    const relativeAssetPath = extractMineruAssetPathFromBlock(block);
    const assetReference = relativeAssetPath
      ? sanitizeMineruAssetReference(relativeAssetPath) ?? undefined
      : undefined;
    const usableMineruPath =
      mineruPath && !mineruPath.startsWith('cloud:') ? mineruPath : undefined;
    const assetCacheDir =
      usableMineruPath && assetReference ? getDirectoryPath(usableMineruPath) : undefined;

    return {
      block,
      plainText,
      markdown: toMarkdownFragment(block, plainText),
      mathText,
      tableHtml,
      tableFootnote,
      algorithmData,
      captionText,
      assetPath:
        usableMineruPath && assetReference
          ? resolveMineruAssetPath(usableMineruPath, assetReference)
          : undefined,
      assetCacheDir,
      assetReference,
      isInteractive: isValidBBox(block.bbox),
    };
  });
}

export function parseMineruTokens(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
      .filter((item, index, self) => self.indexOf(item) === index);
  }
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[\r\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item, index, self) => self.indexOf(item) === index);
}
