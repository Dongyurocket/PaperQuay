import type {
  DocumentChatCitation,
  DocumentChatQaContext,
  PositionedMineruBlock,
  QaModelPreset,
  QaRetrievalTrace,
  RagChunkContextBoundary,
  RagChunkInput,
  RagDocumentSourceType,
  RagRerankRequestConfig,
  RagRetrievalDiagnostics,
  RagRetrievalRangeFilter,
  RagRetrievalResult,
  ReaderSettings,
  WorkspaceItem,
} from '../../types/reader.ts';
import {
  extractMineruHeadingLevel,
  extractMineruHeadingText,
  extractTextFromMineruBlock,
} from '../../services/mineru.ts';
import {
  chunkMatchesFormulaNumber,
  chunkMatchesReferenceEntry,
  extractFormulaNumbers,
  extractReferenceNumbers,
  hasSourceOriginIntent,
} from '../../shared/ragQueryUtils.cjs';
import {
  extractXrefMentions,
  parseSectionPathSegments,
} from '../../shared/cjkFtsTokenizer.cjs';
import {
  normalizeRerankProvider,
  normalizeRerankTopN,
  textSignature,
} from './readerShared.ts';
import { compressExcerptForRagQuery, MAX_RAG_QUERY_TOTAL_CHARS } from './selectionGuards.ts';
import { isPageDecorationBlockType, joinHyphenatedBreak, normalizeDisplayTypography } from '../../shared/typographyNormalize.cjs';

export interface ReaderRagPreparedSource {
  sourceType: RagDocumentSourceType;
  sourceSignature: string;
  /** mineru-markdown 的抽取器版本；pdf-text 为 null。 */
  extractorVersion?: string | null;
  chunks: RagChunkInput[];
}

export interface ReaderRagPreparedDocument {
  documentKey: string;
  title: string;
  sources: ReaderRagPreparedSource[];
}

export interface ReaderRagContextDocument {
  documentText: string;
  sectionCount: number;
  citations: DocumentChatCitation[];
  retrievals: RagRetrievalResult[];
  /** 超出预算被截去的证据段数量（按相关性从低到高丢弃）。 */
  budgetSkippedCount?: number;
  /** 1-hop 交叉引用补充进入最终上下文的数量。 */
  xrefAddedCount?: number;
  /** 同子节 Auto-Merge 合并结果的数量。 */
  autoMergedCount?: number;
}

const DEFAULT_CHUNK_SIZE = 900;
/** 中文嵌入模型常见上限 512 tokens；正文上限留出元数据头与安全余量。 */
const DEFAULT_CHUNK_MAX_TOKENS = 420;
const DEFAULT_CHUNK_OVERLAP = 120;
const SOFT_MERGE_CHUNK_TARGET = 650;
const SOFT_MERGE_MAX_TOKENS = 320;
const MAX_LEAD_IN_MERGE_CHARS = 450;
const MAX_NEIGHBOR_STEPS = 6;
const MAX_HEADING_NEIGHBOR_BLOCKS = 3;
const MAX_HEADING_SECTION_CHARS = 2_400;
const MAX_HEADING_LENGTH = 140;
const MIN_SOFT_BREAK_RATIO = 0.52;
const MAX_HEADER_TITLE_CHARS = 120;
const MAX_HEADER_SECTION_CHARS = 140;
/** 上下文预算起始值（方案 §5.5，均为待调优参数）：单目标窗口 1500 tokens，一次问答 6000 tokens。 */
const CONTEXT_TARGET_TOKEN_BUDGET = 1_500;
const CONTEXT_QUESTION_TOKEN_BUDGET = 6_000;

/**
 * 无 tokenizer 时的保守 token 估算（方案 §5.5-5）：
 * CJK/假名/谚文字符约 1 token，其余约每 3 字符 1 token。
 */
export function estimateRagTokens(text: string): number {
  const wideCount = (text.match(/[㐀-鿿豈-﫿぀-ヿ가-힯]/g) ?? []).length;
  return Math.ceil(wideCount + (text.length - wideCount) / 3);
}

/**
 * 全文回退（MinerU Markdown / PDF 文本）也要服从模型上下文预算。
 * 保留开头（标题、摘要、方法通常在前），按 token 估算二分出最大前缀，
 * 尽量切在行边界，并附上一行截断说明。
 */
export function trimDocumentTextToTokenBudget(
  text: string,
  tokenBudget?: number,
): { text: string; truncated: boolean } {
  if (
    typeof tokenBudget !== 'number' ||
    !Number.isFinite(tokenBudget) ||
    tokenBudget <= 0 ||
    !text
  ) {
    return { text, truncated: false };
  }

  if (estimateRagTokens(text) <= tokenBudget) {
    return { text, truncated: false };
  }

  const marker = '\n\n[truncated]';
  // 截断说明本身也占 token；先扣掉，保证最终文本不超过预算。
  const contentBudget = Math.max(1, tokenBudget - estimateRagTokens(marker));
  let low = 0;
  let high = text.length;

  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateRagTokens(text.slice(0, mid)) <= contentBudget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  let cut = low;
  const lastLineBreak = text.lastIndexOf('\n', cut);
  if (lastLineBreak > cut * 0.8) {
    cut = lastLineBreak;
  }

  return {
    text: `${text.slice(0, cut).trim()}${marker}`,
    truncated: true,
  };
}

// Page decorations (page numbers, headers/footers, page footnotes) are not real
// content. They must not become RAG chunks or citation anchors, otherwise a
// citation can point at a page-number block and clicking it highlights the page
// number instead of the cited paragraph.
function isPageDecorationBlock(block: PositionedMineruBlock): boolean {
  return isPageDecorationBlockType(block.type);
}

function normalizeChunkText(value: string): string {
  return normalizeDisplayTypography(value)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface TextSpan {
  start: number;
  end: number;
}

/** 识别不可在内部截断的显示公式块（$$...$$、\[...\]、\begin{...}...\end{...}）。 */
function findProtectedMathSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const pattern = /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\begin\{([^}]+)\}[\s\S]*?\\end\{\1\}/g;

  for (const match of text.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const start = match.index;
    const end = start + match[0].length;
    if (spans.length > 0 && start < spans[spans.length - 1].end) {
      if (end > spans[spans.length - 1].end) {
        spans[spans.length - 1].end = end;
      }
      continue;
    }
    spans.push({ start, end });
  }

  return spans;
}

function findEnclosingSpan(pos: number, spans: TextSpan[]): TextSpan | null {
  for (const span of spans) {
    if (pos > span.start && pos < span.end) {
      return span;
    }
    if (span.start >= pos) {
      break;
    }
  }
  return null;
}

function fitsChunkLimit(
  text: string,
  maxChars = DEFAULT_CHUNK_SIZE,
  maxTokens = DEFAULT_CHUNK_MAX_TOKENS,
): boolean {
  return text.length <= maxChars && estimateRagTokens(text) <= maxTokens;
}

/** 按字符上限与语言感知 token 上限计算单片的硬终点（保护中文 512-token 模型）。 */
function computeHardChunkEnd(
  text: string,
  start: number,
  maxChars = DEFAULT_CHUNK_SIZE,
  maxTokens = DEFAULT_CHUNK_MAX_TOKENS,
): number {
  const charEnd = Math.min(text.length, start + maxChars);
  if (estimateRagTokens(text.slice(start, charEnd)) <= maxTokens) {
    return charEnd;
  }

  let low = start + 1;
  let high = charEnd;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateRagTokens(text.slice(start, mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  return Math.max(start + 1, low);
}

function findLastMatchEnd(
  window: string,
  pattern: RegExp,
  startOffset: number,
  minEnd: number,
  protectedSpans: TextSpan[],
): number | null {
  let bestEnd: number | null = null;
  for (const match of window.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const candidateEnd = startOffset + match.index + match[0].length;
    if (candidateEnd < minEnd) continue;
    if (findEnclosingSpan(candidateEnd, protectedSpans)) continue;
    bestEnd = candidateEnd;
  }
  return bestEnd;
}

function findChunkEnd(
  text: string,
  start: number,
  hardEnd: number,
  protectedSpans: TextSpan[],
): number {
  if (hardEnd >= text.length) {
    return text.length;
  }

  const enclosing = findEnclosingSpan(hardEnd, protectedSpans);
  if (enclosing) {
    const spanLen = enclosing.end - enclosing.start;
    // 优先在公式块前切分；若公式本身贴近起点且长度可控则整块保留，绝不截断 $$...$$ 内部。
    if (enclosing.start > start + 60) {
      return enclosing.start;
    }
    if (enclosing.end - start <= DEFAULT_CHUNK_SIZE * 1.6 && spanLen <= DEFAULT_CHUNK_SIZE * 1.5) {
      return enclosing.end;
    }
  }

  const windowLen = hardEnd - start;
  const minEnd = start + Math.floor(windowLen * MIN_SOFT_BREAK_RATIO);
  const window = text.slice(start, hardEnd);
  // 修复中文断句正则：中文标点 [。！？；] 不再要求后随空白；英文仍要求标点后带空白或行尾。
  const breakPatterns = [
    /\n{2,}/g,
    /(?:[。！？][”’」』）)]*|[.!?](?:\s+|$))/g,
    /(?:[；][”’」』）)]*|;(?:\s+|$))/g,
    /\n/g,
    /\s+/g,
  ];

  for (const pattern of breakPatterns) {
    const matchedEnd = findLastMatchEnd(window, pattern, start, minEnd, protectedSpans);
    if (matchedEnd !== null) {
      return matchedEnd;
    }
  }

  return hardEnd;
}

function findNextChunkStart(
  text: string,
  previousStart: number,
  previousEnd: number,
  protectedSpans: TextSpan[],
): number {
  const prevLen = previousEnd - previousStart;
  const overlapChars = Math.min(DEFAULT_CHUNK_OVERLAP, Math.max(24, Math.floor(prevLen * 0.2)));
  let overlapStart = Math.max(previousStart + 1, previousEnd - overlapChars);

  const enclosing = findEnclosingSpan(overlapStart, protectedSpans);
  if (enclosing) {
    overlapStart = enclosing.start > previousStart ? enclosing.start : enclosing.end;
  }

  if (overlapStart >= previousEnd) {
    return previousEnd;
  }

  const overlapText = text.slice(overlapStart, previousEnd);
  const sentenceBoundary = /(?:[。！？；][”’」』）)]*\s*|[.!?][”’」』）)]*\s+|\n+\s*)/g;
  for (const match of overlapText.matchAll(sentenceBoundary)) {
    const candidate = overlapStart + match.index + match[0].length;
    if (
      candidate > previousStart &&
      candidate < previousEnd &&
      previousEnd - candidate >= 24 &&
      !findEnclosingSpan(candidate, protectedSpans)
    ) {
      return candidate;
    }
  }

  let candidate = overlapStart;
  if (
    overlapStart > previousStart &&
    (
      (/[A-Za-z0-9_]/.test(text[overlapStart - 1]) && /[A-Za-z0-9_]/.test(text[overlapStart])) ||
      /(?:[A-Za-z0-9_][.-]|[.-][A-Za-z0-9_])/.test(text.slice(overlapStart - 1, overlapStart + 1))
    )
  ) {
    // Prefer whitespace so decimal points and hyphens stay with their token.
    const separator = overlapText.match(/\s+\S/) ?? overlapText.match(/[^A-Za-z0-9_.-]\s*\S/);
    candidate = separator ? overlapStart + separator.index! + separator[0].length - 1 : previousEnd;
  } else if (/\s/.test(text[overlapStart])) {
    const nextNonWhitespace = overlapText.search(/\S/);
    candidate = nextNonWhitespace < 0 ? previousEnd : overlapStart + nextNonWhitespace;
  }

  const candidateSpan = findEnclosingSpan(candidate, protectedSpans);
  if (candidateSpan) {
    candidate = candidateSpan.start > previousStart && candidateSpan.start >= overlapStart
      ? candidateSpan.start
      : candidateSpan.end;
  }

  return candidate >= previousEnd || candidate <= previousStart ? previousEnd : candidate;
}

function splitTextWithOverlap(
  text: string,
  maxChars = DEFAULT_CHUNK_SIZE,
  maxTokens = DEFAULT_CHUNK_MAX_TOKENS,
): Array<{ text: string; startOffset: number; endOffset: number }> {
  const chunks: Array<{ text: string; startOffset: number; endOffset: number }> = [];
  const protectedSpans = findProtectedMathSpans(text);
  let start = 0;

  while (start < text.length) {
    const hardEnd = computeHardChunkEnd(text, start, maxChars, maxTokens);
    const end = findChunkEnd(text, start, hardEnd, protectedSpans);
    const chunk = normalizeChunkText(text.slice(start, end));

    if (chunk) {
      chunks.push({ text: chunk, startOffset: start, endOffset: end });
    }

    if (end >= text.length) {
      break;
    }

    const nextStart = findNextChunkStart(text, start, end, protectedSpans);
    start = nextStart > start ? nextStart : end;
  }

  return chunks;
}

function splitTextIntoChunks(
  prefix: string,
  text: string,
  pageIndex: number | null,
  blockId?: string | null,
  maxChars = DEFAULT_CHUNK_SIZE,
  maxTokens = DEFAULT_CHUNK_MAX_TOKENS,
): RagChunkInput[] {
  const normalized = normalizeChunkText(text);

  if (!normalized) {
    return [];
  }

  return splitTextWithOverlap(normalized, maxChars, maxTokens)
    .map((piece, index) => ({
      chunkId: `${prefix}:${index}`,
      chunkIndex: index,
      pageIndex,
      blockId,
      text: piece.text,
      startOffset: piece.startOffset,
      endOffset: piece.endOffset,
    }))
    .filter((chunk) => chunk.text);
}

/**
 * 超长 Markdown 表格按行切分，并在每片自动重复表注（caption）、表头行与分隔行，
 * 避免后半张表脱离列名而丢失列语义。
 */
function splitTableTextIntoChunks(
  prefix: string,
  text: string,
  pageIndex: number | null,
  blockId?: string | null,
): RagChunkInput[] {
  const normalized = normalizeChunkText(text);
  if (!normalized) {
    return [];
  }
  if (fitsChunkLimit(normalized)) {
    const single = buildBlockScopedChunk(prefix, normalized, pageIndex, blockId);
    return single ? [single] : [];
  }

  const lines = normalized.split('\n');
  const separatorIndex = lines.findIndex((line, index) =>
    index > 0 &&
    lines[index - 1]?.trim().startsWith('|') &&
    /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(line.trim()),
  );

  if (separatorIndex < 1) {
    return splitTextIntoChunks(prefix, normalized, pageIndex, blockId);
  }

  const captionLines = lines.slice(0, separatorIndex - 1).filter((line) => line.trim().length > 0);
  const headerLines = [lines[separatorIndex - 1], lines[separatorIndex]];
  const bodyLines = lines.slice(separatorIndex + 1).filter((line) => line.trim().length > 0);

  if (bodyLines.length === 0) {
    return splitTextIntoChunks(prefix, normalized, pageIndex, blockId);
  }

  const repeatedHeader = [
    ...(captionLines.length > 0 ? [captionLines.join('\n')] : []),
    headerLines.join('\n'),
  ].join('\n\n');

  // 若表注+表头本身已超过分片预算，回退到常规切分防止死循环。
  if (repeatedHeader.length >= DEFAULT_CHUNK_SIZE * 0.85 || estimateRagTokens(repeatedHeader) >= DEFAULT_CHUNK_MAX_TOKENS * 0.85) {
    return splitTextIntoChunks(prefix, normalized, pageIndex, blockId);
  }

  const pieces: string[] = [];
  let currentRows: string[] = [];

  for (const rowLine of bodyLines) {
    const candidateRows = [...currentRows, rowLine];
    const candidateText = `${repeatedHeader}\n${candidateRows.join('\n')}`;
    if (currentRows.length > 0 && !fitsChunkLimit(candidateText)) {
      pieces.push(`${repeatedHeader}\n${currentRows.join('\n')}`);
      currentRows = [rowLine];
    } else {
      currentRows = candidateRows;
    }
  }

  if (currentRows.length > 0) {
    pieces.push(`${repeatedHeader}\n${currentRows.join('\n')}`);
  }

  return pieces.map((pieceText, index) => ({
    chunkId: `${prefix}:${index}`,
    chunkIndex: index,
    pageIndex,
    blockId,
    text: pieceText,
    startOffset: 0,
    endOffset: pieceText.length,
  }));
}

export function formatChunkMetadataHeader(options: {
  paperTitle?: string | null;
  sectionPath?: string[] | null;
}): string {
  const title = (options.paperTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_HEADER_TITLE_CHARS);
  const section = (options.sectionPath ?? [])
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' > ')
    .slice(0, MAX_HEADER_SECTION_CHARS);
  const parts: string[] = [];
  if (title) {
    parts.push(`Paper: ${title}`);
  }
  if (section) {
    parts.push(`Section: ${section}`);
  }
  return parts.length > 0 ? `[${parts.join(' | ')}]` : '';
}

function attachChunkMetadataHeader(chunk: RagChunkInput, paperTitle?: string | null): RagChunkInput {
  const trimmedTitle = (paperTitle ?? '').trim();
  if (!trimmedTitle) {
    return chunk;
  }
  const text = chunk.text.trim();
  if (!text || /^\[(?:Paper|Section):/.test(text)) {
    return chunk;
  }
  const header = formatChunkMetadataHeader({
    paperTitle: trimmedTitle,
    sectionPath: chunk.sectionPath,
  });
  if (!header) {
    return chunk;
  }
  return {
    ...chunk,
    text: `${header}\n${text}`,
  };
}

function ragChunkBody(text: string): string {
  return text.replace(/^\[(?:Paper|Section):[^\n]*\]\s*/u, '').trim();
}

function isMarkdownTableSeparatorLine(line: string): boolean {
  return /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/u.test(line);
}

function isDiscardableRagFragment(text: string): boolean {
  const body = ragChunkBody(text);
  if (
    body.length >= 24
    || isMarkdownTableSeparatorLine(body)
    || /\\(?:\(|\[|begin\{)/u.test(body)
    || /\$\$?|\\[A-Za-z]/u.test(body)
  ) {
    return false;
  }
  return /^[\d\s.,;:!?()[\]{}+\-*/=<>%°′″'"|]+$/u.test(body);
}

function stripDiscardableRagLines(text: string): string {
  const header = text.match(/^\[(?:Paper|Section):[^\n]*\]/u)?.[0] ?? '';
  const body = ragChunkBody(text);
  const cleaned = body
    .split(/\n+/u)
    .filter((line) => !isDiscardableRagFragment(line))
    .join('\n')
    .trim();
  return header && cleaned ? `${header}\n${cleaned}` : cleaned;
}

function mergeRagChunks(left: RagChunkInput, right: RagChunkInput): RagChunkInput | null {
  if (left.sectionId !== right.sectionId || left.sectionPath?.join('\u001f') !== right.sectionPath?.join('\u001f')) {
    return null;
  }
  const body = `${ragChunkBody(left.text)}\n\n${ragChunkBody(right.text)}`.trim();
  if (!fitsChunkLimit(body)) return null;
  const header = left.text.match(/^\[(?:Paper|Section):[^\n]*\]/u)?.[0];
  return {
    ...left,
    text: header ? `${header}\n${body}` : body,
    endOffset: right.endOffset,
  };
}

function postProcessRagChunks(
  chunks: RagChunkInput[],
  titleBlockIds: ReadonlySet<string> = new Set(),
): RagChunkInput[] {
  const kept = chunks
    .map((chunk) => ({ ...chunk, text: stripDiscardableRagLines(chunk.text) }))
    .filter((chunk) => chunk.text.length > 0 && !isDiscardableRagFragment(chunk.text));
  const folded: RagChunkInput[] = [];

  for (let index = 0; index < kept.length; index += 1) {
    const current = kept[index];
    const isOrphanTitle = current.blockId !== undefined && current.blockId !== null && titleBlockIds.has(current.blockId);
    const next = kept[index + 1];
    if (isOrphanTitle && next) {
      const merged = mergeRagChunks(current, next);
      if (merged) {
        folded.push({
          ...merged,
          chunkId: next.chunkId,
          blockId: next.blockId,
          startOffset: next.startOffset,
        });
        index += 1;
        continue;
      }
    }
    folded.push(current);
  }

  const merged: RagChunkInput[] = [];
  for (const chunk of folded) {
    const previous = merged[merged.length - 1];
    if (previous && ragChunkBody(chunk.text).length < 120) {
      const combined = mergeRagChunks(previous, chunk);
      if (combined) {
        merged[merged.length - 1] = combined;
        continue;
      }
    }
    merged.push(chunk);
  }

  return merged.map((chunk, index) => ({ ...chunk, chunkIndex: index }));
}

function buildBlockScopedChunk(
  prefix: string,
  text: string,
  pageIndex: number | null,
  blockId?: string | null,
): RagChunkInput | null {
  const normalized = normalizeChunkText(text);

  if (!normalized) {
    return null;
  }

  return {
    chunkId: `${prefix}:0`,
    chunkIndex: 0,
    pageIndex,
    blockId,
    text: normalized,
    startOffset: 0,
    endOffset: normalized.length,
  };
}

function headingLevel(block: PositionedMineruBlock): number | null {
  if (block.type !== 'title') {
    return null;
  }

  return extractMineruHeadingLevel(block) ?? 1;
}

export function buildReaderRagDocumentKey(item: WorkspaceItem): string {
  if (item.source === 'native-library') {
    return item.itemKey;
  }

  return item.workspaceId;
}

/**
 * 解析切片上下文查询使用的本地 RAG documentKey：
 * 1. 优先取引用项自身携带的 `documentKey`（覆盖跨文献与多源检索）；
 * 2. 兼容旧会话引用（仅有 `paperId`）：剥离 `native-library:` 前缀；
 * 3. 回退到调用方传入的当前文献索引键（同样剥离 `native-library:` 前缀防御）。
 */
export function resolveChunkContextDocumentKey(
  citation: Pick<DocumentChatCitation, 'documentKey' | 'paperId'>,
  fallbackDocumentKey: string,
): string {
  const fromCitation = citation.documentKey?.trim();
  if (fromCitation) {
    return fromCitation;
  }

  const fromPaperId = citation.paperId?.trim();
  if (fromPaperId) {
    return fromPaperId.replace(/^native-library:/, '');
  }

  return fallbackDocumentKey.trim().replace(/^native-library:/, '');
}

function wrapEquationMarkdown(text: string): string {
  const trimmed = normalizeChunkText(text);
  if (!trimmed) {
    return '';
  }
  if (/^\$\$[\s\S]*\$\$$/.test(trimmed) || /^\\\[[\s\S]*\\\]$/.test(trimmed)) {
    return trimmed;
  }
  return `$$\n${trimmed}\n$$`;
}

function isVariableExplanationText(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:where|in which|here,|with\b|式中|其中)/i.test(trimmed);
}

function joinContinuationPair(prevText: string, nextText: string): string {
  const left = prevText.trimEnd();
  const right = nextText.trimStart();
  if (!left) return right;
  if (!right) return left;

  return joinHyphenatedBreak(left, right);
}

function joinRagBufferTexts(items: MineruChunkCandidate[]): string {
  if (items.length === 0) return '';
  let combined = items[0].text;
  for (let index = 1; index < items.length; index += 1) {
    const prev = items[index - 1];
    const current = items[index];
    if (
      current.kind === 'prose' &&
      prev.kind === 'prose' &&
      current.block.continuationOfBlockId &&
      current.block.continuationOfBlockId === prev.block.blockId
    ) {
      combined = joinContinuationPair(combined, current.text);
    } else {
      combined = `${combined}\n\n${current.text}`;
    }
  }
  return combined;
}

interface MineruChunkCandidate {
  block: PositionedMineruBlock;
  text: string;
  pageIndex: number | null;
  sectionId: string | null;
  sectionPath: string[] | null;
  kind: 'title' | 'table' | 'equation' | 'caption' | 'prose';
}

export function buildMineruRagChunks(
  blocks: PositionedMineruBlock[],
  options: { paperTitle?: string } = {},
): RagChunkInput[] {
  const paperTitle = options.paperTitle?.trim() || '';
  const headingStack: Array<{ level: number; title: string }> = [];
  let sectionId: string | null = null;

  const entries: MineruChunkCandidate[] = [];

  for (const block of blocks) {
    if (isPageDecorationBlock(block)) {
      continue;
    }

    const level = headingLevel(block);
    if (level !== null) {
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      const title = normalizeChunkText(extractMineruHeadingText(block)) || block.blockId;
      headingStack.push({ level, title });
      sectionId = block.blockId;
    }

    const sectionPath = headingStack.length > 0 ? headingStack.map((entry) => entry.title) : null;
    const pageIndex = Number.isFinite(block.pageIndex) ? block.pageIndex : null;
    const rawText = extractTextFromMineruBlock(block);
    const normalized = normalizeChunkText(rawText);

    if (!normalized) {
      continue;
    }

    const kind: MineruChunkCandidate['kind'] =
      level !== null || block.type === 'title'
        ? 'title'
        : block.type === 'table'
          ? 'table'
          : block.type === 'equation'
            ? 'equation'
            : block.type === 'image' || block.type === 'caption'
              ? 'caption'
              : 'prose';

    entries.push({
      block,
      text: kind === 'equation' ? wrapEquationMarkdown(normalized) : normalized,
      pageIndex,
      sectionId,
      sectionPath,
      kind,
    });
  }

  const output: RagChunkInput[] = [];
  let buffer: MineruChunkCandidate[] = [];

  const pushWithSection = (
    chunk: RagChunkInput,
    targetSectionId: string | null,
    targetSectionPath: string[] | null,
  ) => {
    output.push(
      attachChunkMetadataHeader(
        { ...chunk, sectionId: targetSectionId, sectionPath: targetSectionPath },
        paperTitle,
      ),
    );
  };

  const flushBuffer = () => {
    if (buffer.length === 0) {
      return;
    }

    const first = buffer[0];
    const hasEquation = buffer.some((item) => item.kind === 'equation');
    const hasProse = buffer.some((item) => item.kind === 'prose');
    const primaryEquation = buffer.find((item) => item.kind === 'equation');
    const anchor = primaryEquation ?? first;
    // 无 paperTitle 时仍为纯公式块保留轻量 Section 头；有 paperTitle 时统一由结构化检索头携带完整路径。
    const sectionPrefix =
      !paperTitle && hasEquation && !hasProse && anchor.sectionPath && anchor.sectionPath.length > 0
        ? `[Section: ${anchor.sectionPath[anchor.sectionPath.length - 1]}]\n`
        : '';
    const combinedText = `${sectionPrefix}${joinRagBufferTexts(buffer)}`;
    const prefix = `mineru:${anchor.block.blockId}`;

    if (fitsChunkLimit(combinedText)) {
      const chunk = buildBlockScopedChunk(prefix, combinedText, anchor.pageIndex, anchor.block.blockId);
      if (chunk) {
        pushWithSection(chunk, anchor.sectionId, anchor.sectionPath);
      }
    } else {
      splitTextIntoChunks(prefix, combinedText, anchor.pageIndex, anchor.block.blockId)
        .forEach((chunk) => {
          pushWithSection(chunk, anchor.sectionId, anchor.sectionPath);
        });
    }

    buffer = [];
  };

  for (const entry of entries) {
    if (entry.kind === 'title' || entry.kind === 'table') {
      flushBuffer();
      const prefix = `mineru:${entry.block.blockId}`;
      if (entry.kind === 'table') {
        splitTableTextIntoChunks(prefix, entry.text, entry.pageIndex, entry.block.blockId)
          .forEach((chunk) => {
            pushWithSection(chunk, entry.sectionId, entry.sectionPath);
          });
      } else if (fitsChunkLimit(entry.text)) {
        const chunk = buildBlockScopedChunk(prefix, entry.text, entry.pageIndex, entry.block.blockId);
        if (chunk) {
          pushWithSection(chunk, entry.sectionId, entry.sectionPath);
        }
      } else {
        splitTextIntoChunks(prefix, entry.text, entry.pageIndex, entry.block.blockId)
          .forEach((chunk) => {
            pushWithSection(chunk, entry.sectionId, entry.sectionPath);
          });
      }
      continue;
    }

    if (buffer.length === 0) {
      buffer.push(entry);
      continue;
    }

    const prev = buffer[buffer.length - 1];
    const sameSection = prev.sectionId === entry.sectionId;
    let lastEquationIndex = -1;
    for (let idx = buffer.length - 1; idx >= 0; idx -= 1) {
      if (buffer[idx].kind === 'equation') {
        lastEquationIndex = idx;
        break;
      }
    }
    const bufferHasEquation = lastEquationIndex >= 0;
    const hasTrailingProseAfterEq =
      bufferHasEquation && buffer.slice(lastEquationIndex + 1).some((item) => item.kind === 'prose');
    const bufferHasCaptionOnly = buffer.every((item) => item.kind === 'caption');
    const isDirectContinuation =
      entry.kind === 'prose' &&
      prev.kind === 'prose' &&
      Boolean(
        entry.block.continuationOfBlockId &&
          entry.block.continuationOfBlockId === prev.block.blockId,
      );
    const currentText = joinRagBufferTexts(buffer);
    const currentLen = currentText.length;
    const combinedPreview = joinRagBufferTexts([...buffer, entry]);
    const combinedLen = combinedPreview.length;
    const combinedTokens = estimateRagTokens(combinedPreview);

    let canMerge = false;
    if (sameSection && combinedLen <= DEFAULT_CHUNK_SIZE && combinedTokens <= DEFAULT_CHUNK_MAX_TOKENS) {
      if (isDirectContinuation) {
        canMerge = true;
      } else if (entry.kind === 'caption' && bufferHasCaptionOnly) {
        canMerge = true;
      } else if (entry.kind === 'equation' && !bufferHasCaptionOnly) {
        canMerge = (bufferHasEquation && !hasTrailingProseAfterEq) || currentLen <= MAX_LEAD_IN_MERGE_CHARS;
      } else if (entry.kind === 'prose') {
        if (bufferHasEquation) {
          canMerge =
            !hasTrailingProseAfterEq &&
            (isVariableExplanationText(entry.text) || entry.text.length <= MAX_LEAD_IN_MERGE_CHARS);
        } else if (!bufferHasCaptionOnly) {
          canMerge =
            (currentLen < 260 || entry.text.length < 220) &&
            combinedLen <= SOFT_MERGE_CHUNK_TARGET &&
            combinedTokens <= SOFT_MERGE_MAX_TOKENS;
        }
      }
    }

    if (canMerge) {
      buffer.push(entry);
    } else {
      flushBuffer();
      buffer.push(entry);
    }
  }

  flushBuffer();

  const titleBlockIds = new Set(entries.filter((entry) => entry.kind === 'title').map((entry) => entry.block.blockId));
  return postProcessRagChunks(output, titleBlockIds);
}

export function buildPdfRagChunks(
  documentText: string,
  options: { paperTitle?: string } = {},
): RagChunkInput[] {
  const paperTitle = options.paperTitle?.trim() || '';
  const sections = documentText
    .split(/(?=^# Page[ \t]+[1-9]\d*[ \t]*\r?$)/m)
    .map((section) => {
      const match = section.match(/^# Page[ \t]+([1-9]\d*)[ \t]*(?:\r?\n|$)([\s\S]*)$/);

      return {
        pageIndex: match ? Number(match[1]) - 1 : null,
        text: match ? match[2] : section,
      };
    })
    .filter((section) => section.text.trim());

  const chunks = sections
    .flatMap((section, index) => splitTextIntoChunks(`pdf:${index}`, section.text, section.pageIndex)
      .map((chunk) =>
        attachChunkMetadataHeader(
          {
            ...chunk,
            sectionId: section.pageIndex === null ? null : `page:${section.pageIndex}`,
            sectionPath: section.pageIndex === null ? null : [`Page ${section.pageIndex + 1}`],
          },
          paperTitle,
        ),
      ));
  return postProcessRagChunks(chunks);
}

function uniqueChunks(chunks: RagChunkInput[]): RagChunkInput[] {
  const seen = new Set<string>();

  return chunks
    .filter((chunk) => {
      const signature = `${chunk.pageIndex ?? 'na'}::${chunk.blockId ?? 'na'}::${textSignature(chunk.text)}`;

      if (seen.has(signature)) {
        return false;
      }

      seen.add(signature);
      return true;
    })
    .map((chunk, index) => ({
      ...chunk,
      chunkIndex: index,
    }));
}

import { MINERU_RAG_EXTRACTOR_VERSION } from '../../shared/ragIndexVersions.ts';

export { MINERU_RAG_EXTRACTOR_VERSION };

export function prepareReaderRagDocument(input: {
  item: WorkspaceItem;
  settings: Pick<ReaderSettings, 'ragSourceMode'>;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
}): ReaderRagPreparedDocument {
  const documentKey = buildReaderRagDocumentKey(input.item);
  const sources: ReaderRagPreparedSource[] = [];
  const sourceMode = input.settings.ragSourceMode as string;
  const wantMineru = sourceMode === 'mineru-markdown' || sourceMode === 'hybrid' || sourceMode === 'mineru-preferred';
  const wantPdf = sourceMode === 'pdf-text' || sourceMode === 'hybrid' || sourceMode === 'mineru-preferred';
  let mineruReady = false;

  if (wantMineru) {
    const mineruSourceText = normalizeChunkText(input.mineruDocumentText);
    const mineruChunks = uniqueChunks(
      buildMineruRagChunks(input.mineruBlocks, { paperTitle: input.item.title }),
    );

    if (mineruSourceText && mineruChunks.length > 0) {
      mineruReady = true;
      sources.push({
        sourceType: 'mineru-markdown',
        sourceSignature: textSignature(`${MINERU_RAG_EXTRACTOR_VERSION}\n${mineruSourceText}`),
        extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
        chunks: mineruChunks,
      });
    }
  }

  if (wantPdf && (sourceMode !== 'mineru-preferred' || !mineruReady)) {
    const pdfSourceText = normalizeChunkText(input.pdfDocumentText);
    const pdfChunks = uniqueChunks(
      buildPdfRagChunks(input.pdfDocumentText, { paperTitle: input.item.title }),
    );

    if (pdfSourceText && pdfChunks.length > 0) {
      sources.push({
        sourceType: 'pdf-text',
        sourceSignature: textSignature(`${MINERU_RAG_EXTRACTOR_VERSION}\n${pdfSourceText}`),
        extractorVersion: null,
        chunks: pdfChunks,
      });
    }
  }

  return {
    documentKey,
    title: input.item.title,
    sources,
  };
}

export function buildRagRetrievalQuery(question: string, excerptText?: string | null): string {
  const trimmedQuestion = question.trim();
  const trimmedExcerpt = excerptText?.trim();

  if (!trimmedExcerpt) {
    return trimmedQuestion.length > MAX_RAG_QUERY_TOTAL_CHARS
      ? compressExcerptForRagQuery(trimmedQuestion, MAX_RAG_QUERY_TOTAL_CHARS)
      : trimmedQuestion;
  }

  const prefix = `Question:\n${trimmedQuestion}\n\nSelected excerpt:\n`;
  if (prefix.length + trimmedExcerpt.length <= MAX_RAG_QUERY_TOTAL_CHARS) {
    return `${prefix}${trimmedExcerpt}`;
  }

  const remainingForExcerpt = MAX_RAG_QUERY_TOTAL_CHARS - prefix.length;
  if (remainingForExcerpt <= 60) {
    return compressExcerptForRagQuery(trimmedQuestion, MAX_RAG_QUERY_TOTAL_CHARS);
  }

  const compressedExcerpt = compressExcerptForRagQuery(trimmedExcerpt, remainingForExcerpt);
  return compressedExcerpt
    ? `${prefix}${compressedExcerpt}`
    : compressExcerptForRagQuery(trimmedQuestion, MAX_RAG_QUERY_TOTAL_CHARS);
}

function looksLikeSectionHeading(text: string): boolean {
  const normalized = normalizeChunkText(text);

  if (!normalized || normalized.length > MAX_HEADING_LENGTH) {
    return false;
  }

  const collapsed = normalized.replace(/\s+/g, ' ').trim();
  const lineCount = normalized.split('\n').filter(Boolean).length;

  if (lineCount > 2 || collapsed.length > MAX_HEADING_LENGTH) {
    return false;
  }

  if (/^(abstract|introduction|background|related work|method|methods|approach|experiment|experiments|results|discussion|conclusion|conclusions|references)\b/i.test(collapsed)) {
    return true;
  }

  if (/^(section\s+)?\d+(\.\d+)*[\s.:_-]+[A-Z]/.test(collapsed)) {
    return true;
  }

  if (/^[一二三四五六七八九十0-9]+[、.\s]/.test(collapsed)) {
    return true;
  }

  return /^[A-Z][A-Za-z0-9\s:()/_-]{0,120}$/.test(collapsed) && collapsed.split(/\s+/).length <= 10;
}

function buildChunkLookup(
  preparedSources: ReaderRagPreparedSource[],
): Map<string, Map<string, RagChunkInput[]>> {
  const lookup = new Map<string, Map<string, RagChunkInput[]>>();

  preparedSources.forEach((source) => {
    const byBlockId = new Map<string, RagChunkInput[]>();

    source.chunks.forEach((chunk) => {
      const blockId = chunk.blockId?.trim();

      if (!blockId) {
        return;
      }

      const existing = byBlockId.get(blockId) ?? [];
      existing.push(chunk);
      byBlockId.set(blockId, existing);
    });

    byBlockId.forEach((chunks) => {
      chunks.sort((left, right) => left.chunkIndex - right.chunkIndex);
    });

    lookup.set(source.sourceType, byBlockId);
  });

  return lookup;
}

function isHeadingResult(
  result: RagRetrievalResult,
  blockById: Map<string, PositionedMineruBlock>,
): boolean {
  if (result.sourceType !== 'mineru-markdown' || !result.blockId) {
    return false;
  }

  const block = blockById.get(result.blockId);

  if (block?.type === 'title') {
    return true;
  }

  return looksLikeSectionHeading(result.text);
}

function buildUsedChunkKey(
  documentKey: string | undefined,
  sourceType: string,
  chunkId: string,
): string {
  return `${documentKey ?? ''}::${sourceType}::${chunkId}`;
}

function extractFirstAuthor(authors?: string): string {
  const cleaned = String(authors ?? '').trim();
  if (!cleaned || /^unknown authors?$/i.test(cleaned)) {
    return '';
  }
  return cleaned.split(/[;；、,，]|\s+and\s+/i)[0]?.trim() ?? '';
}

function buildExpandedHeadingSection(
  seed: RagRetrievalResult,
  orderedBlocks: PositionedMineruBlock[],
  blockById: Map<string, PositionedMineruBlock>,
  blockOrder: Map<string, number>,
  chunksBySourceAndBlock: Map<string, Map<string, RagChunkInput[]>>,
  usedChunkIds: Set<string>,
  defaultDocumentKey: string,
): RagRetrievalResult[] {
  if (!seed.blockId || !isHeadingResult(seed, blockById)) {
    return [];
  }

  const startIndex = blockOrder.get(seed.blockId);

  if (typeof startIndex !== 'number') {
    return [];
  }

  const seedDocKey = seed.documentKey ?? defaultDocumentKey;
  const additions: RagRetrievalResult[] = [];
  let collectedChars = 0;
  let collectedBlocks = 0;

  for (let cursor = startIndex + 1; cursor < orderedBlocks.length; cursor += 1) {
    const nextBlock = orderedBlocks[cursor];
    const nextText = normalizeChunkText(extractTextFromMineruBlock(nextBlock));

    if (!nextText) {
      continue;
    }

    if (nextBlock.type === 'title') {
      break;
    }

    const chunks = chunksBySourceAndBlock.get(seed.sourceType)?.get(nextBlock.blockId) ?? [];

    if (chunks.length === 0) {
      continue;
    }

    chunks.forEach((chunk) => {
      if (usedChunkIds.has(buildUsedChunkKey(seedDocKey, seed.sourceType, chunk.chunkId))) {
        return;
      }

      additions.push({
        ...(seedDocKey ? { documentKey: seedDocKey } : {}),
        chunkId: chunk.chunkId,
        sourceType: seed.sourceType,
        pageIndex: chunk.pageIndex,
        blockId: chunk.blockId,
        text: chunk.text,
        score: seed.score,
        retrievalRole: 'context',
        expandedFrom: seed.chunkId,
      });
      collectedChars += chunk.text.length;
    });

    collectedBlocks += 1;

    if (
      collectedBlocks >= MAX_HEADING_NEIGHBOR_BLOCKS ||
      collectedChars >= MAX_HEADING_SECTION_CHARS
    ) {
      break;
    }
  }

  return additions;
}

function isCaptionOrImageChunk(
  chunk: RagChunkInput,
  blockById: Map<string, PositionedMineruBlock>,
): boolean {
  const block = chunk.blockId ? blockById.get(chunk.blockId) : undefined;
  if (block && (block.type === 'image' || block.type === 'caption')) {
    return true;
  }
  const trimmed = chunk.text.trim();
  return trimmed.length < 120 && /^(?:\([a-z0-9]+\)|fig(?:ure)?\.?\s*\d)/i.test(trimmed);
}

function isEquationLikeChunk(
  chunk: RagChunkInput | RagRetrievalResult,
  blockById: Map<string, PositionedMineruBlock>,
): boolean {
  const block = chunk.blockId ? blockById.get(chunk.blockId) : undefined;
  if (block?.type === 'equation') {
    return true;
  }
  const trimmed = chunk.text.trim();
  return /\\tag\{\s*\d+(?:\.\d+)?\s*\}/.test(trimmed) || /^\$\$[\s\S]*\$\$$/m.test(trimmed);
}

function isHeadingChunk(
  chunk: RagChunkInput,
  blockById: Map<string, PositionedMineruBlock>,
): boolean {
  const block = chunk.blockId ? blockById.get(chunk.blockId) : undefined;
  if (block?.type === 'title') {
    return true;
  }
  return false;
}

/**
 * 普通正文/公式命中的自适应邻接扩展：
 * - 普通正文默认前后各 1 片，保持上下文紧致；
 * - 遇到图注碎片、连续公式组或种子本身为公式时，在同章节及 token 预算内穿透碎片并打包完整公式组与释义段。
 */
function buildNeighborContext(input: {
  seed: RagRetrievalResult;
  orderedChunks: RagChunkInput[];
  positionByChunkId: Map<string, number>;
  blockById: Map<string, PositionedMineruBlock>;
  usedChunkIds: Set<string>;
  defaultDocumentKey: string;
  tokenBudget: number;
  contextBoundary?: RagChunkContextBoundary;
}): { additions: RagRetrievalResult[]; before: RagRetrievalResult[]; usedTokens: number } {
  let position = input.positionByChunkId.get(input.seed.chunkId);
  if (typeof position !== 'number' && input.seed.blockId) {
    const byBlock = input.orderedChunks.findIndex((chunk) => chunk.blockId === input.seed.blockId);
    if (byBlock >= 0) {
      position = byBlock;
    }
  }

  if (typeof position !== 'number') {
    return { additions: [], before: [], usedTokens: 0 };
  }

  const seedDocKey = input.seed.documentKey ?? input.defaultDocumentKey;
  const chunkUsedKey = (chunkId: string) =>
    buildUsedChunkKey(seedDocKey, input.seed.sourceType, chunkId);

  const seedChunk = input.orderedChunks[position];
  const seedIsEquation = isEquationLikeChunk(input.seed, input.blockById);
  const restrictToSection = (input.contextBoundary ?? 'section') !== 'document';
  const parsePageSection = (sectionId?: string | null): number | null => {
    if (!sectionId) return null;
    const match = sectionId.match(/^page:(\d+)$/);
    return match ? Number(match[1]) : null;
  };
  const seedPageSection = parsePageSection(seedChunk?.sectionId);
  const canExtendPast = (candidate: RagChunkInput | undefined): candidate is RagChunkInput => {
    if (!candidate) return false;
    if (isHeadingChunk(candidate, input.blockById)) return false;
    if (
      restrictToSection &&
      seedChunk?.sectionId &&
      candidate.sectionId &&
      candidate.sectionId !== seedChunk.sectionId
    ) {
      // pdf-text 的 sectionId 仅为页号标记（page:N），放宽为允许跨 1 页边界扩展以衔接跨页段落。
      if (input.seed.sourceType === 'pdf-text' && seedPageSection !== null) {
        const candidatePageSection = parsePageSection(candidate.sectionId);
        if (candidatePageSection !== null && Math.abs(candidatePageSection - seedPageSection) <= 1) {
          return true;
        }
      }
      return false;
    }
    return true;
  };

  const beforePicks: RagChunkInput[] = [];
  const afterPicks: RagChunkInput[] = [];
  let usedTokens = 0;

  const tryPick = (chunk: RagChunkInput): boolean => {
    const key = chunkUsedKey(chunk.chunkId);
    if (input.usedChunkIds.has(key)) {
      return false;
    }
    const tokens = estimateRagTokens(chunk.text);
    if (usedTokens + tokens > input.tokenBudget) {
      return false;
    }
    usedTokens += tokens;
    input.usedChunkIds.add(key);
    return true;
  };

  // Backward scan: gather at least 1 non-caption, non-equation lead-in if seed is an equation or preceded by fragments.
  let hasProseBefore = false;
  for (let step = 1; step <= MAX_NEIGHBOR_STEPS; step += 1) {
    const candidate = input.orderedChunks[position - step];
    if (!canExtendPast(candidate)) {
      break;
    }
    if (input.usedChunkIds.has(chunkUsedKey(candidate.chunkId))) {
      if (step === 1 && !seedIsEquation) break;
      continue;
    }
    const picked = tryPick(candidate);
    if (!picked) {
      if (step === 1) break;
      continue;
    }
    beforePicks.unshift(candidate);

    const isEq = isEquationLikeChunk(candidate, input.blockById);
    const isFrag = isCaptionOrImageChunk(candidate, input.blockById);
    if (!isEq && !isFrag) {
      hasProseBefore = true;
      break;
    }
    if (!seedIsEquation && step === 1 && hasProseBefore) {
      break;
    }
  }

  // Forward scan: bridge short caption fragments and keep contiguous equation groups + explanation together.
  let hasSubstantiveProseAfter = false;
  let sawEquationAfter = seedIsEquation;
  for (let step = 1; step <= MAX_NEIGHBOR_STEPS; step += 1) {
    const candidate = input.orderedChunks[position + step];
    if (!canExtendPast(candidate)) {
      break;
    }
    if (input.usedChunkIds.has(chunkUsedKey(candidate.chunkId))) {
      if (step === 1 && !seedIsEquation) break;
      continue;
    }

    const isEq = isEquationLikeChunk(candidate, input.blockById);
    const isFrag = isCaptionOrImageChunk(candidate, input.blockById);

    // Once we already have a normal prose chunk after (and didn't touch equations unless we just got its explanation), stop.
    if (hasSubstantiveProseAfter) {
      break;
    }
    if (sawEquationAfter && !isEq && !isFrag && afterPicks.some((item) => !isCaptionOrImageChunk(item, input.blockById) && !isEquationLikeChunk(item, input.blockById))) {
      break;
    }

    const picked = tryPick(candidate);
    if (!picked) {
      break;
    }
    afterPicks.push(candidate);

    if (isEq) {
      sawEquationAfter = true;
      continue;
    }
    if (!isFrag) {
      hasSubstantiveProseAfter = true;
      if (!sawEquationAfter) {
        break;
      }
    }
  }

  const toAddition = (chunk: RagChunkInput): RagRetrievalResult => ({
    ...(seedDocKey ? { documentKey: seedDocKey } : {}),
    chunkId: chunk.chunkId,
    sourceType: input.seed.sourceType,
    pageIndex: chunk.pageIndex,
    blockId: chunk.blockId,
    text: chunk.text,
    // 上下文补充不参与排名；保留种子分仅为排序稳定，retrievalRole 是区分依据。
    score: input.seed.score,
    retrievalRole: 'context',
    expandedFrom: input.seed.chunkId,
  });

  const before = beforePicks.map(toAddition);
  const after = afterPicks.map(toAddition);
  return {
    additions: [...before, ...after],
    before,
    usedTokens,
  };
}

function buildOrderedChunksBySource(
  preparedSources: ReaderRagPreparedSource[],
): Map<string, RagChunkInput[]> {
  const bySource = new Map<string, RagChunkInput[]>();

  preparedSources.forEach((source) => {
    bySource.set(
      source.sourceType,
      [...source.chunks].sort((left, right) => left.chunkIndex - right.chunkIndex),
    );
  });

  return bySource;
}

function formatResultBodyForContext(
  result: RagRetrievalResult,
  blockById: Map<string, PositionedMineruBlock>,
): string {
  const trimmed = (result.snippet?.trim() || result.text.trim());
  if (!trimmed) {
    return '';
  }
  const block = result.blockId ? blockById.get(result.blockId) : undefined;
  if (block?.type === 'equation' && !trimmed.includes('$$')) {
    return wrapEquationMarkdown(trimmed);
  }
  return trimmed;
}

function buildContextSection(
  results: RagRetrievalResult[],
  index: number,
  anchor: RagRetrievalResult,
  blockById: Map<string, PositionedMineruBlock>,
  chunkSectionMap: Map<string, string[]>,
  options: {
    citationIndexOffset?: number;
    includePaperHeader?: boolean;
    paperTitle?: string;
    paperAuthors?: string;
    paperYear?: string;
  } = {},
): string {
  const body = results
    .map((result) => formatResultBodyForContext(result, blockById))
    .filter(Boolean)
    .join('\n\n')
    .trim();

  const mappedSectionPath = chunkSectionMap.get(`${anchor.sourceType}::${anchor.chunkId}`);
  const sectionPath = mappedSectionPath && mappedSectionPath.length > 0
    ? mappedSectionPath
    : parseSectionPathSegments(anchor.sectionPath);
  const sectionHint = sectionPath.length > 0 ? sectionPath[sectionPath.length - 1] : '';
  const baseHint =
    anchor?.pageIndex !== null && anchor?.pageIndex !== undefined
      ? `Page ${anchor.pageIndex + 1}`
      : anchor?.sourceType ?? 'Context';
  const xrefHint = anchor.xrefExpanded
    ? [
        'Xref',
        anchor.xrefTargetKind ?? '',
        anchor.xrefTargetLabel ?? '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';
  const anchorHintParts = [
    baseHint,
    sectionHint && !body.startsWith(sectionHint) ? sectionHint : '',
    xrefHint,
  ].filter(Boolean);
  const anchorHint = anchorHintParts.join(' · ');

  let headerLine = anchorHint;
  const trimmedTitle = options.paperTitle?.trim() ?? '';
  if (options.includePaperHeader && trimmedTitle) {
    const firstAuthor = extractFirstAuthor(options.paperAuthors);
    const year = options.paperYear?.trim() ?? '';
    const authorYearParts = [firstAuthor, year].filter(Boolean);
    const authorYearSuffix = authorYearParts.length > 0 ? ` (${authorYearParts.join(', ')})` : '';
    headerLine = `Paper: ${trimmedTitle}${authorYearSuffix} | ${anchorHint}`;
  }

  const displayIndex = index + 1 + (options.citationIndexOffset ?? 0);
  return `# Source [S${displayIndex}]\n${headerLine}\n${body}`;
}

function isPageDecorationResult(
  result: RagRetrievalResult,
  blockById: Map<string, PositionedMineruBlock>,
): boolean {
  if (!result.blockId) {
    return false;
  }

  const block = blockById.get(result.blockId);

  return Boolean(block && isPageDecorationBlock(block));
}

function selectCitationAnchor(
  results: RagRetrievalResult[],
  blockById: Map<string, PositionedMineruBlock>,
): RagRetrievalResult | null {
  if (results.length === 0) {
    return null;
  }

  // 引用锚点必须保留真实目标位置：上下文补充段（retrievalRole=context）不作锚点。
  const directHits = results.filter((result) => result.retrievalRole !== 'context');

  // Prefer a body result: not a heading and not a page decoration.
  const bodyResult = directHits.find(
    (result) =>
      !isHeadingResult(result, blockById) && !isPageDecorationResult(result, blockById),
  );

  if (bodyResult) {
    return bodyResult;
  }

  // Otherwise allow a heading, but never anchor on a page decoration.
  const nonDecoration = directHits.find((result) => !isPageDecorationResult(result, blockById));

  return nonDecoration ?? directHits[0] ?? results[0] ?? null;
}

function evidenceKindFor(
  blockId: string | null | undefined,
  blockById: Map<string, PositionedMineruBlock>,
): DocumentChatCitation['evidenceKind'] {
  if (!blockId) return 'text';
  const block = blockById.get(blockId);
  if (!block) return 'text';
  if (block.type === 'table') return 'table';
  if (block.type === 'image' || block.type === 'chart') return 'image';
  if (block.type === 'equation') return 'equation';
  return 'text';
}

const MAX_CITATION_PREVIEW_CHARS = 480;
export const MAX_SYNTHESIS_SOURCE_TEXT_CHARS = 1_800;

export type SynthesisCitationSource = DocumentChatCitation & { text?: string };

function clipSafeCitationText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) {
    return raw;
  }
  const clipped = raw.slice(0, maxChars);
  const fenceCount = (clipped.match(/\$\$/g) ?? []).length;
  if (fenceCount % 2 === 1) {
    const lastOpen = clipped.lastIndexOf('$$');
    if (lastOpen > 40) {
      return clipped.slice(0, lastOpen).trimEnd();
    }
  }
  return clipped;
}

function buildSafeCitationPreview(results: RagRetrievalResult[]): string {
  const raw = results
    .map((result) => normalizeChunkText(result.text))
    .filter(Boolean)
    .join('\n\n');
  return clipSafeCitationText(raw, MAX_CITATION_PREVIEW_CHARS);
}

function normalizeSynthesisDocumentKey(key: string | null | undefined): string {
  return typeof key === 'string' ? key.trim().replace(/^native-library:/, '') : '';
}

function extractSynthesisCitationNumber(citation: DocumentChatCitation): string | null {
  for (const candidate of [citation.label, citation.id]) {
    const raw = typeof candidate === 'string' ? candidate.trim().replace(/^\[|\]$/g, '') : '';
    const match = raw.match(/^(?:S|cite:)?([1-9]\d*)$/i);
    if (match) return match[1];
  }
  return null;
}

function parseSynthesisSectionsFromDocumentText(documentText: string | undefined): Map<string, string> {
  const sections = new Map<string, string>();
  if (!documentText?.trim()) return sections;
  const headerPattern = /^# Source \[S([1-9]\d*)\][ \t]*\r?\n/gm;
  const matches = [...documentText.matchAll(headerPattern)];
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i];
    const sourceNum = current[1];
    const start = (current.index ?? 0) + current[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? documentText.length) : documentText.length;
    const rawSection = documentText.slice(start, end).trim();
    if (!rawSection) continue;
    const firstNewline = rawSection.indexOf('\n');
    const body = firstNewline >= 0 ? rawSection.slice(firstNewline + 1).trim() : rawSection;
    if (body && !sections.has(sourceNum)) {
      sections.set(sourceNum, body);
    }
  }
  return sections;
}

function resolveRetrievalTextForCitation(
  citation: DocumentChatCitation,
  retrievals: RagRetrievalResult[] | undefined,
): string {
  if (!retrievals?.length || !citation.chunkId) return '';
  const citeDocKey = normalizeSynthesisDocumentKey(citation.documentKey ?? citation.paperId);
  const exactMatches = citeDocKey
    ? retrievals.filter(
        (result) =>
          result.sourceType === citation.sourceType &&
          normalizeSynthesisDocumentKey(result.documentKey) === citeDocKey,
      )
    : [];
  const sameSource = exactMatches.length > 0
    ? exactMatches
    : retrievals.filter(
        (result) =>
          result.sourceType === citation.sourceType &&
          (!normalizeSynthesisDocumentKey(result.documentKey) || !citeDocKey),
      );
  const anchor = sameSource.find((result) => result.chunkId === citation.chunkId);
  if (!anchor) return '';
  const expanded = sameSource.filter(
    (result) => result.retrievalRole === 'context' && result.expandedFrom === anchor.chunkId,
  );
  return [anchor, ...expanded]
    .map((result) => normalizeChunkText(result.text))
    .filter(Boolean)
    .join('\n\n');
}

export function buildSynthesisSources(input: {
  citations: DocumentChatCitation[];
  retrievals?: RagRetrievalResult[];
  documentText?: string;
  maxCharsPerSource?: number;
}): SynthesisCitationSource[] {
  const maxChars =
    typeof input.maxCharsPerSource === 'number' &&
    Number.isFinite(input.maxCharsPerSource) &&
    input.maxCharsPerSource > 0
      ? Math.floor(input.maxCharsPerSource)
      : MAX_SYNTHESIS_SOURCE_TEXT_CHARS;
  const sectionBodies = parseSynthesisSectionsFromDocumentText(input.documentText);

  return input.citations.map((citation) => {
    const existingText =
      'text' in citation && typeof (citation as SynthesisCitationSource).text === 'string'
        ? normalizeChunkText((citation as SynthesisCitationSource).text ?? '')
        : '';
    const sourceNum = extractSynthesisCitationNumber(citation);
    const sectionText = sourceNum ? normalizeChunkText(sectionBodies.get(sourceNum) ?? '') : '';
    const retrievalText = resolveRetrievalTextForCitation(citation, input.retrievals);
    const fallbackPreview = normalizeChunkText(citation.previewText ?? '');

    const rawText =
      existingText ||
      (sectionText && sectionText.length >= retrievalText.length ? sectionText : retrievalText) ||
      sectionText ||
      fallbackPreview;

    if (!rawText) {
      return { ...citation };
    }

    return {
      ...citation,
      text: clipSafeCitationText(rawText, maxChars),
    };
  });
}

function buildCitation(
  anchor: RagRetrievalResult | null,
  results: RagRetrievalResult[],
  index: number,
  meta: { documentKey?: string; paperId?: string; paperTitle?: string; indexOffset?: number },
  blockById: Map<string, PositionedMineruBlock>,
): DocumentChatCitation | null {
  if (!anchor) {
    return null;
  }

  const displayIndex = index + 1 + (meta.indexOffset ?? 0);
  const resolvedDocumentKey = anchor.documentKey || meta.documentKey;

  return {
    id: `cite:${displayIndex}`,
    label: String(displayIndex),
    sourceType: anchor.sourceType,
    pageIndex: anchor.pageIndex,
    blockId: anchor.blockId,
    chunkId: anchor.chunkId,
    ...(resolvedDocumentKey ? { documentKey: resolvedDocumentKey } : {}),
    previewText: buildSafeCitationPreview(results),
    ...(meta.paperId ? { paperId: meta.paperId } : {}),
    ...(meta.paperTitle ? { paperTitle: meta.paperTitle } : {}),
    evidenceKind: evidenceKindFor(anchor.blockId, blockById),
    score: anchor.score,
    ...(anchor.rerankScore !== undefined ? { rerankScore: anchor.rerankScore } : {}),
    ...(anchor.rerankRank !== undefined ? { rerankRank: anchor.rerankRank } : {}),
    ...(anchor.xrefExpanded !== undefined ? { xrefExpanded: anchor.xrefExpanded } : {}),
    ...(anchor.xrefSourceChunkId !== undefined ? { xrefSourceChunkId: anchor.xrefSourceChunkId } : {}),
    ...(anchor.xrefTargetKind !== undefined ? { xrefTargetKind: anchor.xrefTargetKind } : {}),
    ...(anchor.xrefTargetLabel !== undefined ? { xrefTargetLabel: anchor.xrefTargetLabel } : {}),
    ...(anchor.autoMerged !== undefined ? { autoMerged: anchor.autoMerged } : {}),
    ...(Array.isArray(anchor.mergedChunkIds) && anchor.mergedChunkIds.length > 0
      ? { mergedChunkIds: [...anchor.mergedChunkIds] }
      : {}),
  };
}

interface BuiltContextSectionEntry {
  sectionResults: RagRetrievalResult[];
  anchor: RagRetrievalResult;
  hydrated?: boolean;
}

function findHydratedFormulaChunk(
  formulaNum: string,
  orderedChunksBySource: Map<string, RagChunkInput[]>,
  blockById: Map<string, PositionedMineruBlock>,
  usedChunkIds: Set<string>,
  defaultDocumentKey: string,
): { sourceType: RagDocumentSourceType; chunk: RagChunkInput } | null {
  const sourceOrder: RagDocumentSourceType[] = ['mineru-markdown', 'pdf-text'];
  let fallbackMatch: { sourceType: RagDocumentSourceType; chunk: RagChunkInput } | null = null;

  for (const sourceType of sourceOrder) {
    const chunks = orderedChunksBySource.get(sourceType) ?? [];
    for (const chunk of chunks) {
      if (usedChunkIds.has(buildUsedChunkKey(defaultDocumentKey, sourceType, chunk.chunkId))) continue;
      if (!chunkMatchesFormulaNumber(chunk.text, formulaNum)) continue;
      const block = chunk.blockId ? blockById.get(chunk.blockId) : undefined;
      if (block?.type === 'equation' || /\\tag\{/.test(chunk.text)) {
        return { sourceType, chunk };
      }
      if (!fallbackMatch) {
        fallbackMatch = { sourceType, chunk };
      }
    }
  }

  return fallbackMatch;
}

function findHydratedReferenceChunk(
  refNum: string,
  orderedChunksBySource: Map<string, RagChunkInput[]>,
  usedChunkIds: Set<string>,
  defaultDocumentKey: string,
): { sourceType: RagDocumentSourceType; chunk: RagChunkInput } | null {
  const sourceOrder: RagDocumentSourceType[] = ['mineru-markdown', 'pdf-text'];

  for (const sourceType of sourceOrder) {
    const chunks = orderedChunksBySource.get(sourceType) ?? [];
    if (chunks.length === 0) continue;
    const tailStart = Math.floor(chunks.length * 0.6);

    // 1. Prefer explicit References / Bibliography section or tail chunks.
    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      const chunk = chunks[index];
      if (usedChunkIds.has(buildUsedChunkKey(defaultDocumentKey, sourceType, chunk.chunkId))) continue;
      const inReferenceSection = Boolean(
        chunk.sectionPath?.some((heading) => /reference|bibliography|参考文献/i.test(heading)),
      );
      if (!inReferenceSection && index < tailStart) continue;
      if (chunkMatchesReferenceEntry(chunk.text, refNum)) {
        return { sourceType, chunk };
      }
    }

    // 2. Fallback across full document in case heading hierarchy didn't mark References.
    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      const chunk = chunks[index];
      if (usedChunkIds.has(buildUsedChunkKey(defaultDocumentKey, sourceType, chunk.chunkId))) continue;
      if (chunkMatchesReferenceEntry(chunk.text, refNum)) {
        return { sourceType, chunk };
      }
    }
  }

  return null;
}

export function buildRagContextText(input: {
  results: RagRetrievalResult[];
  topK: number;
  mineruBlocks: PositionedMineruBlock[];
  preparedSources: ReaderRagPreparedSource[];
  documentKey?: string;
  paperId?: string;
  paperTitle?: string;
  paperAuthors?: string;
  paperYear?: string;
  /** 多文献范围（selected/library）在每个 Source 头部显式输出论文标题、作者与年份。 */
  includePaperHeader?: boolean;
  /** 原始用户问题，用于交叉引用公式/文献编号的确定性补全。 */
  question?: string;
  /** 多文献合并时把引用编号整体后移，避免 [n] 冲突。 */
  citationIndexOffset?: number;
  /** 多文献合并时按检索结果补齐文献身份（documentKey → paper）。 */
  paperLookup?: (result: RagRetrievalResult) => {
    documentKey?: string;
    paperId?: string;
    paperTitle?: string;
    paperAuthors?: string;
    paperYear?: string;
  } | null;
  /** 当前文献可用的证据 token 预算；未提供时不主动截取。 */
  tokenBudget?: number;
  /** 邻接上下文扩展边界策略（默认按章节 section 隔离）。 */
  contextBoundary?: RagChunkContextBoundary;
}): ReaderRagContextDocument {
  const defaultDocumentKey = input.documentKey ?? input.paperId ?? '';
  const pdfChunks = input.preparedSources.find((source) => source.sourceType === 'pdf-text')?.chunks ?? [];
  const primaryPool = input.results.filter((result) => !result.xrefExpanded).slice(0, input.topK);
  const autoMergedChildKeys = new Set<string>();
  const primaryCoveredKeys = new Set<string>();
  for (const item of primaryPool) {
    const docKey = item.documentKey ?? defaultDocumentKey;
    const ownKey = buildUsedChunkKey(docKey, item.sourceType, item.chunkId);
    primaryCoveredKeys.add(ownKey);
    if (item.autoMerged && Array.isArray(item.mergedChunkIds)) {
      for (const mergedId of item.mergedChunkIds) {
        const mergedKey = buildUsedChunkKey(docKey, item.sourceType, mergedId);
        primaryCoveredKeys.add(mergedKey);
        if (mergedKey !== ownKey) {
          autoMergedChildKeys.add(mergedKey);
        }
      }
    }
  }
  const deduplicatedPrimary = primaryPool.filter((item) => {
    if (item.autoMerged) return true;
    const docKey = item.documentKey ?? defaultDocumentKey;
    return !autoMergedChildKeys.has(buildUsedChunkKey(docKey, item.sourceType, item.chunkId));
  });
  const xrefPool: RagRetrievalResult[] = [];
  for (const item of input.results) {
    if (!item.xrefExpanded) continue;
    const docKey = item.documentKey ?? defaultDocumentKey;
    const key = buildUsedChunkKey(docKey, item.sourceType, item.chunkId);
    if (primaryCoveredKeys.has(key)) continue;
    primaryCoveredKeys.add(key);
    xrefPool.push(item);
    if (xrefPool.length >= 4) break;
  }
  const results = [...deduplicatedPrimary, ...xrefPool].map((result) => {
    if (result.sourceType !== 'pdf-text' || result.pageIndex !== null || result.chunkId !== 'pdf:0:0') {
      return result;
    }
    const match = result.text.match(/^# Page[ \t]+([1-9]\d*)[ \t]*\r?\n([\s\S]+)$/);
    const current = pdfChunks.find((chunk) => chunk.chunkId === result.chunkId);
    const body = match ? normalizeChunkText(match[2]) : '';
    const currentText = current ? normalizeChunkText(current.text) : '';
    const pageIndex = match ? Number(match[1]) - 1 : null;
    if (!body || !currentText || current?.pageIndex !== pageIndex ||
        !(currentText.startsWith(body) || body.startsWith(currentText))) {
      return result;
    }
    return { ...result, pageIndex };
  });
  const seeds = results;

  if (seeds.length === 0) {
    return {
      documentText: '',
      sectionCount: 0,
      citations: [],
      retrievals: [],
    };
  }

  const orderedBlocks = [...input.mineruBlocks].sort((left, right) => {
    if (left.pageIndex !== right.pageIndex) {
      return left.pageIndex - right.pageIndex;
    }

    return left.blockIndex - right.blockIndex;
  });
  const blockById = new Map(orderedBlocks.map((block) => [block.blockId, block]));
  const blockOrder = new Map(orderedBlocks.map((block, index) => [block.blockId, index]));
  const chunksBySourceAndBlock = buildChunkLookup(input.preparedSources);
  const orderedChunksBySource = buildOrderedChunksBySource(input.preparedSources);
  const chunkSectionMap = new Map<string, string[]>();
  input.preparedSources.forEach((source) => {
    source.chunks.forEach((chunk) => {
      if (chunk.sectionPath && chunk.sectionPath.length > 0) {
        chunkSectionMap.set(`${source.sourceType}::${chunk.chunkId}`, chunk.sectionPath);
      }
    });
  });

  const positionMapsBySource = new Map<string, Map<string, number>>();
  const getPositionMap = (sourceType: string): Map<string, number> => {
    const cached = positionMapsBySource.get(sourceType);

    if (cached) {
      return cached;
    }

    const map = new Map<string, number>();
    (orderedChunksBySource.get(sourceType) ?? []).forEach((chunk, index) => {
      map.set(chunk.chunkId, index);
    });
    positionMapsBySource.set(sourceType, map);
    return map;
  };
  const includePaperHeader = Boolean(input.includePaperHeader || input.paperLookup);
  const usedChunkIds = new Set<string>();
  const sectionEntries: BuiltContextSectionEntry[] = [];
  /** 上下文补充段（标题扩展 + 前后邻接 + 交叉引用补全），标记 retrievalRole=context 后随结果返回。 */
  const contextSupplements: RagRetrievalResult[] = [];
  let questionContextTokenBudget = CONTEXT_QUESTION_TOKEN_BUDGET;

  seeds.forEach((seed) => {
    const seedDocKey = seed.documentKey ?? defaultDocumentKey;
    const seedKey = buildUsedChunkKey(seedDocKey, seed.sourceType, seed.chunkId);
    if (usedChunkIds.has(seedKey)) {
      return;
    }

    usedChunkIds.add(seedKey);
    if (seed.autoMerged && Array.isArray(seed.mergedChunkIds)) {
      for (const mergedId of seed.mergedChunkIds) {
        usedChunkIds.add(buildUsedChunkKey(seedDocKey, seed.sourceType, mergedId));
      }
    }
    const beforeAdditions: RagRetrievalResult[] = [];
    const afterAdditions: RagRetrievalResult[] = [];

    if (seed.autoMerged || seed.xrefExpanded) {
      // 后端已完成同子节 Auto-Merge 或 1-hop 交叉引用扩展，不再做重复邻接/标题扩展。
    } else if (isHeadingResult(seed, blockById)) {
      buildExpandedHeadingSection(
        seed,
        orderedBlocks,
        blockById,
        blockOrder,
        chunksBySourceAndBlock,
        usedChunkIds,
        defaultDocumentKey,
      ).forEach((result) => {
        const resultKey = buildUsedChunkKey(result.documentKey ?? seedDocKey, result.sourceType, result.chunkId);
        if (usedChunkIds.has(resultKey)) {
          return;
        }

        afterAdditions.push(result);
        contextSupplements.push(result);
        usedChunkIds.add(resultKey);
      });
    } else if (questionContextTokenBudget > 0 && (
      seed.sourceType !== 'pdf-text' ||
      (orderedChunksBySource.get(seed.sourceType) ?? []).some((chunk) =>
        chunk.chunkId === seed.chunkId && chunk.text === seed.text)
    )) {
      // 普通正文/公式命中：自适应邻接扩展，单目标窗口与整次问答双层预算约束。
      const targetBudget = Math.min(
        Math.max(0, CONTEXT_TARGET_TOKEN_BUDGET - estimateRagTokens(seed.text)),
        questionContextTokenBudget,
      );
      const neighbor = buildNeighborContext({
        seed,
        orderedChunks: orderedChunksBySource.get(seed.sourceType) ?? [],
        positionByChunkId: getPositionMap(seed.sourceType),
        blockById,
        usedChunkIds,
        defaultDocumentKey,
        tokenBudget: targetBudget,
        contextBoundary: input.contextBoundary ?? 'section',
      });

      questionContextTokenBudget -= neighbor.usedTokens;
      neighbor.additions.forEach((result) => {
        contextSupplements.push(result);

        if (neighbor.before.includes(result)) {
          beforeAdditions.push(result);
          return;
        }

        afterAdditions.push(result);
      });
    }

    const sectionResults = [...beforeAdditions, seed, ...afterAdditions];
    const anchor = selectCitationAnchor(sectionResults, blockById);
    if (!anchor) {
      return;
    }

    sectionEntries.push({
      sectionResults,
      anchor,
      ...(seed.xrefExpanded ? { hydrated: true } : {}),
    });
  });

  // 交叉引用确定性补全：若问句或高相关正文引用了公式编号（如 Eqs. 5-7 / 公式(6)）或文献条目（如 [18]），
  // 且对应公式块/文献条目尚未出现在已选上下文中，从本篇 preparedSources 直接补齐，解决跨页/被图表隔断导致的缺失。
  const questionText = input.question?.trim() ?? '';
  if (input.preparedSources.length > 0 && (questionText || seeds.length > 0)) {
    const includedTexts = () =>
      sectionEntries.flatMap((entry) => entry.sectionResults.map((item) => item.text));

    const seedInspectionText = seeds.slice(0, 4).map((item) => item.text).join('\n');
    const questionFormulaNumbers = extractFormulaNumbers(questionText, { includeStandaloneParens: true });
    const seedFormulaNumbers = extractFormulaNumbers(seedInspectionText, { includeStandaloneParens: false });
    const targetFormulaNumbers = [...new Set([...questionFormulaNumbers, ...seedFormulaNumbers])].slice(0, 6);

    for (const formulaNum of targetFormulaNumbers) {
      if (includedTexts().some((text) => chunkMatchesFormulaNumber(text, formulaNum))) {
        continue;
      }

      const found = findHydratedFormulaChunk(
        formulaNum,
        orderedChunksBySource,
        blockById,
        usedChunkIds,
        defaultDocumentKey,
      );
      if (!found) continue;

      const anchorSeed: RagRetrievalResult = {
        ...(defaultDocumentKey ? { documentKey: defaultDocumentKey } : {}),
        chunkId: found.chunk.chunkId,
        sourceType: found.sourceType,
        pageIndex: found.chunk.pageIndex,
        blockId: found.chunk.blockId,
        text: found.chunk.text,
        score: seeds[0].score,
        retrievalRole: 'context',
        expandedFrom: seeds[0].chunkId,
      };
      usedChunkIds.add(buildUsedChunkKey(defaultDocumentKey, found.sourceType, found.chunk.chunkId));
      contextSupplements.push(anchorSeed);

      const neighbor = buildNeighborContext({
        seed: anchorSeed,
        orderedChunks: orderedChunksBySource.get(found.sourceType) ?? [],
        positionByChunkId: getPositionMap(found.sourceType),
        blockById,
        usedChunkIds,
        defaultDocumentKey,
        tokenBudget: Math.min(800, Math.max(250, questionContextTokenBudget)),
        contextBoundary: input.contextBoundary ?? 'section',
      });
      questionContextTokenBudget = Math.max(0, questionContextTokenBudget - neighbor.usedTokens);

      const beforeHydrated: RagRetrievalResult[] = [];
      const afterHydrated: RagRetrievalResult[] = [];
      neighbor.additions.forEach((result) => {
        contextSupplements.push(result);
        if (neighbor.before.includes(result)) {
          beforeHydrated.push(result);
        } else {
          afterHydrated.push(result);
        }
      });

      const sectionResults = [...beforeHydrated, anchorSeed, ...afterHydrated];
      sectionEntries.push({
        sectionResults,
        anchor: anchorSeed,
        hydrated: true,
      });
    }

    const questionRefNumbers = extractReferenceNumbers(questionText);
    const shouldHydrateSeedRefs =
      hasSourceOriginIntent(questionText) || questionFormulaNumbers.length > 0;
    const seedRefNumbers = shouldHydrateSeedRefs ? extractReferenceNumbers(seedInspectionText) : [];
    const targetRefNumbers = [...new Set([...questionRefNumbers, ...seedRefNumbers])].slice(0, 3);

    for (const refNum of targetRefNumbers) {
      if (includedTexts().some((text) => chunkMatchesReferenceEntry(text, refNum))) {
        continue;
      }

      const found = findHydratedReferenceChunk(
        refNum,
        orderedChunksBySource,
        usedChunkIds,
        defaultDocumentKey,
      );
      if (!found) continue;

      const refSeed: RagRetrievalResult = {
        ...(defaultDocumentKey ? { documentKey: defaultDocumentKey } : {}),
        chunkId: found.chunk.chunkId,
        sourceType: found.sourceType,
        pageIndex: found.chunk.pageIndex,
        blockId: found.chunk.blockId,
        text: found.chunk.text,
        score: seeds[0].score,
        retrievalRole: 'context',
        expandedFrom: seeds[0].chunkId,
      };
      usedChunkIds.add(buildUsedChunkKey(defaultDocumentKey, found.sourceType, found.chunk.chunkId));
      contextSupplements.push(refSeed);
      sectionEntries.push({
        sectionResults: [refSeed],
        anchor: refSeed,
        hydrated: true,
      });
    }
  }

  const renderSection = (entry: BuiltContextSectionEntry, index: number) => {
    const lookup = input.paperLookup?.(entry.anchor);
    return buildContextSection(entry.sectionResults, index, entry.anchor, blockById, chunkSectionMap, {
      citationIndexOffset: input.citationIndexOffset,
      includePaperHeader,
      paperTitle: lookup?.paperTitle ?? input.paperTitle,
      paperAuthors: lookup?.paperAuthors ?? input.paperAuthors,
      paperYear: lookup?.paperYear ?? input.paperYear,
    });
  };

  // 超出预算时优先保留第一条直击与交叉引用补全的公式/文献条目，按相关性从低到高丢弃普通尾段。
  const keptEntries = [...sectionEntries];
  let budgetSkippedCount = 0;
  if (typeof input.tokenBudget === 'number' && Number.isFinite(input.tokenBudget) && input.tokenBudget > 0) {
    while (
      keptEntries.length > 1 &&
      estimateRagTokens(keptEntries.map((entry, idx) => renderSection(entry, idx)).join('\n\n')) > input.tokenBudget
    ) {
      let dropIndex = -1;
      for (let i = keptEntries.length - 1; i >= 1; i -= 1) {
        if (!keptEntries[i].hydrated) {
          dropIndex = i;
          break;
        }
      }
      if (dropIndex === -1) {
        dropIndex = keptEntries.length - 1;
      }
      keptEntries.splice(dropIndex, 1);
      budgetSkippedCount += 1;
    }
  }

  const keptSections = keptEntries.map((entry, idx) => renderSection(entry, idx));
  let documentText = keptSections.join('\n\n').trim();

  // 最后一道硬裁剪：只剩一个超长 section 时上面的循环无法再丢条目，
  // 这里按预算裁剪文本本身，确保最终提示词不超过模型窗口。
  if (
    documentText &&
    typeof input.tokenBudget === 'number' &&
    Number.isFinite(input.tokenBudget) &&
    input.tokenBudget > 0 &&
    estimateRagTokens(documentText) > input.tokenBudget
  ) {
    // 注意：只截断正文、不丢弃证据条目，因此不增加 budgetSkippedCount
    // （该字段的 UI 语义是「已丢弃证据」）。截断由文本末尾的标记表示。
    documentText = trimDocumentTextToTokenBudget(documentText, input.tokenBudget).text;
  }

  const keptCitations = keptEntries
    .map((entry, idx) => {
      const lookup = input.paperLookup?.(entry.anchor);
      return buildCitation(
        entry.anchor,
        entry.sectionResults,
        idx,
        {
          documentKey: lookup?.documentKey ?? entry.anchor.documentKey ?? input.documentKey,
          paperId: lookup?.paperId ?? input.paperId,
          paperTitle: lookup?.paperTitle ?? input.paperTitle,
          indexOffset: input.citationIndexOffset,
        },
        blockById,
      );
    })
    .filter((citation): citation is DocumentChatCitation => Boolean(citation));

  const keptXrefCount = keptEntries.filter((entry) => entry.anchor.xrefExpanded === true).length;
  const keptAutoMergedCount = keptEntries.filter((entry) => entry.anchor.autoMerged === true).length;

  return {
    documentText,
    sectionCount: keptSections.length,
    citations: keptCitations,
    retrievals: [...results, ...contextSupplements],
    ...(budgetSkippedCount > 0 ? { budgetSkippedCount } : {}),
    ...(keptXrefCount > 0 ? { xrefAddedCount: keptXrefCount } : {}),
    ...(keptAutoMergedCount > 0 ? { autoMergedCount: keptAutoMergedCount } : {}),
  };
}

const RAG_RESULT_MIN_MARGIN = 0.12;
const RAG_RESULT_MAX_MARGIN = 0.45;
const RAG_RESULT_RELATIVE_MARGIN = 0.4;
const RAG_COSINE_MAX_MARGIN = 0.35;
const RAG_MIN_FTS_TERM_COVERAGE = 0.25;
const RAG_STRONG_FTS_TERM_COVERAGE = 0.5;

function resolveVectorDistance(result: RagRetrievalResult, isRrfScored: boolean): number | null {
  if (typeof result.vectorDistance === 'number' && Number.isFinite(result.vectorDistance)) {
    return result.vectorDistance;
  }
  if (!isRrfScored && typeof result.score === 'number' && Number.isFinite(result.score)) {
    return result.score;
  }
  return null;
}

function compareRetrievalOrder(left: RagRetrievalResult, right: RagRetrievalResult): number {
  const leftHasRank = typeof left.rerankRank === 'number' && Number.isFinite(left.rerankRank);
  const rightHasRank = typeof right.rerankRank === 'number' && Number.isFinite(right.rerankRank);
  if (leftHasRank || rightHasRank) {
    if (leftHasRank && rightHasRank && left.rerankRank !== right.rerankRank) {
      return left.rerankRank! - right.rerankRank!;
    }
    if (leftHasRank !== rightHasRank) return leftHasRank ? -1 : 1;
  }

  const leftHasScore = typeof left.rerankScore === 'number' && Number.isFinite(left.rerankScore);
  const rightHasScore = typeof right.rerankScore === 'number' && Number.isFinite(right.rerankScore);
  if (leftHasScore || rightHasScore) {
    if (leftHasScore && rightHasScore && left.rerankScore !== right.rerankScore) {
      return right.rerankScore! - left.rerankScore!;
    }
    if (leftHasScore !== rightHasScore) return leftHasScore ? -1 : 1;
  }

  return left.score - right.score;
}

function appendUniqueXrefResults(
  primary: RagRetrievalResult[],
  xrefCandidates: RagRetrievalResult[],
  maxXrefs = 4,
): RagRetrievalResult[] {
  if (xrefCandidates.length === 0) {
    return primary;
  }
  const seen = new Set<string>();
  for (const item of primary) {
    seen.add(buildUsedChunkKey(item.documentKey, item.sourceType, item.chunkId));
    if (Array.isArray(item.mergedChunkIds)) {
      for (const mergedId of item.mergedChunkIds) {
        seen.add(buildUsedChunkKey(item.documentKey, item.sourceType, mergedId));
      }
    }
  }
  const keptXrefs: RagRetrievalResult[] = [];
  for (const item of xrefCandidates) {
    const key = buildUsedChunkKey(item.documentKey, item.sourceType, item.chunkId);
    if (seen.has(key)) continue;
    seen.add(key);
    keptXrefs.push(item);
    if (keptXrefs.length >= maxXrefs) break;
  }
  return keptXrefs.length > 0 ? [...primary, ...keptXrefs] : primary;
}

export function filterRelevantRetrievals(
  results: RagRetrievalResult[],
  topK: number,
  options?: { isRrfScored?: boolean },
): RagRetrievalResult[] {
  const primary = results.filter((result) => !result.xrefExpanded);
  const xrefs = results.filter((result) => result.xrefExpanded === true);

  if (primary.length <= 1) {
    return appendUniqueXrefResults(primary.slice(0, topK), xrefs);
  }

  const hasRerankOrder = primary.some(
    (result) =>
      (typeof result.rerankRank === 'number' && Number.isFinite(result.rerankRank)) ||
      (typeof result.rerankScore === 'number' && Number.isFinite(result.rerankScore)),
  );
  const sorted = [...primary].sort(
    hasRerankOrder ? compareRetrievalOrder : (left, right) => left.score - right.score,
  );
  const isRrfScored = Boolean(options?.isRrfScored);
  const vectorDistances = sorted
    .map((result) => resolveVectorDistance(result, isRrfScored))
    .filter((value): value is number => value !== null);
  const bestVectorDistance = vectorDistances.length > 0 ? Math.min(...vectorDistances) : null;
  const usesCosine = sorted.some((result) => result.distanceMetric === 'cosine');
  const maxMargin = usesCosine ? RAG_COSINE_MAX_MARGIN : RAG_RESULT_MAX_MARGIN;
  const vectorThreshold = bestVectorDistance !== null
    ? bestVectorDistance + Math.max(
        RAG_RESULT_MIN_MARGIN,
        Math.min(maxMargin, Math.abs(bestVectorDistance) * RAG_RESULT_RELATIVE_MARGIN),
      )
    : null;

  const bestRrfScore = sorted[0]?.rrfScore;
  const bestScore = sorted[0]?.score ?? 0;

  const filtered = sorted.filter((result, index) => {
    if (index === 0) {
      return true;
    }

    if (result.autoMerged === true) {
      return true;
    }

    if (
      hasRerankOrder &&
      ((typeof result.rerankRank === 'number' && Number.isFinite(result.rerankRank)) ||
        (typeof result.rerankScore === 'number' && Number.isFinite(result.rerankScore)))
    ) {
      return true;
    }

    const hasExact = Boolean(result.channels?.includes('exact'));
    if (hasExact) {
      return true;
    }

    const dist = resolveVectorDistance(result, isRrfScored);
    const hasFts = Boolean(result.channels?.includes('fts'));
    const coverage = typeof result.termCoverage === 'number' && Number.isFinite(result.termCoverage)
      ? result.termCoverage
      : null;

    if (isRrfScored) {
      const withinVectorThreshold = dist !== null && vectorThreshold !== null && dist <= vectorThreshold;
      if (withinVectorThreshold) {
        return true;
      }

      if (hasFts) {
        // 仅当词法命中真实覆盖足够比例的去停用词实词时才放行，杜绝停用词噪声绕过相关性过滤。
        if (coverage !== null) {
          if (dist !== null && vectorThreshold !== null && dist > vectorThreshold) {
            return coverage >= RAG_STRONG_FTS_TERM_COVERAGE;
          }
          return coverage >= RAG_MIN_FTS_TERM_COVERAGE;
        }
        // 未附带 coverage 且有明确过远向量距离时拒绝；否则按 RRF 相对比例兜底。
        if (dist !== null && vectorThreshold !== null) {
          return false;
        }
        return true;
      }

      // 纯向量候选在 RRF 模式下若无原始 vectorDistance，按 RRF 相对比值截断。
      if (dist === null) {
        if (typeof bestRrfScore === 'number' && bestRrfScore > 0 && typeof result.rrfScore === 'number') {
          return result.rrfScore >= bestRrfScore * 0.5;
        }
        return result.score <= bestScore + 0.012;
      }

      return false;
    }

    // 非 RRF（纯向量）模式：按原始距离动态阈值过滤，并要求任何 FTS 标记也满足实词覆盖率。
    if (hasFts && (coverage === null || coverage >= RAG_MIN_FTS_TERM_COVERAGE)) {
      return true;
    }
    return dist !== null && vectorThreshold !== null && dist <= vectorThreshold;
  });

  const primaryKept = (filtered.length > 0 ? filtered : sorted).slice(0, topK);
  return appendUniqueXrefResults(primaryKept, xrefs);
}

/**
 * 多来源（mineru-markdown + pdf-text）混合合并：
 * - 先在各来源内完成阈值过滤，避免一个来源的 `1 - RRF` 分数与另一来源的 L2 distance 跨尺度比较；
 * - 再按来源内排名转为统一打分，保留精确关键词/公式命中（fts/exact）与重排顺序，优先使用结构更干净的 MinerU 块，
 *   并对同页冗余的纯向量 pdf-text 分块去重以留出更多证据名额；同时无损保留 1-hop `xrefExpanded` 证据。
 */
export function mergeHybridSourceRetrievals(
  perSourceLists: Array<{
    sourceType: string;
    ftsHitCount: number;
    results: RagRetrievalResult[];
  }>,
  topK: number,
): RagRetrievalResult[] {
  const filteredLists = perSourceLists.map((entry) => ({
    sourceType: entry.sourceType,
    results: filterRelevantRetrievals(entry.results, topK, {
      isRrfScored: entry.ftsHitCount > 0,
    }),
  }));

  if (filteredLists.length <= 1) {
    const single = filteredLists[0]?.results ?? [];
    const primary = single.filter((item) => !item.xrefExpanded).slice(0, topK);
    const xrefs = single.filter((item) => item.xrefExpanded === true);
    return appendUniqueXrefResults(primary, xrefs);
  }

  const allXrefs = filteredLists.flatMap((entry) =>
    entry.results.filter((result) => result.xrefExpanded === true),
  );
  const ranked = filteredLists
    .flatMap((entry) =>
      entry.results
        .filter((result) => !result.xrefExpanded)
        .map((result, rankIndex) => {
          const hasKeywordHit = Boolean(
            result.channels?.includes('fts') || result.channels?.includes('exact'),
          );
          const sourceBonus = result.sourceType === 'mineru-markdown' ? 0.002 : 0;
          const keywordBonus = hasKeywordHit ? 0.025 : 0;
          const rerankBonus =
            typeof result.rerankScore === 'number' && Number.isFinite(result.rerankScore)
              ? Math.max(0, Math.min(1, result.rerankScore)) * 0.04
              : 0;
          const unifiedPriority = 1 / (60 + rankIndex + 1) + sourceBonus + keywordBonus + rerankBonus;
          return {
            result,
            hasKeywordHit,
            unifiedPriority,
          };
        }),
    )
    .sort((left, right) => right.unifiedPriority - left.unifiedPriority);

  const mineruPages = new Set<number>();
  for (const item of ranked) {
    if (
      item.result.sourceType === 'mineru-markdown' &&
      typeof item.result.pageIndex === 'number'
    ) {
      mineruPages.add(item.result.pageIndex);
    }
  }

  const picked: RagRetrievalResult[] = [];
  const deferredPdfOverlaps: RagRetrievalResult[] = [];

  for (const item of ranked) {
    if (
      item.result.sourceType === 'pdf-text' &&
      !item.hasKeywordHit &&
      !item.result.autoMerged &&
      typeof item.result.pageIndex === 'number' &&
      mineruPages.has(item.result.pageIndex)
    ) {
      deferredPdfOverlaps.push(item.result);
      continue;
    }
    picked.push(item.result);
    if (picked.length >= topK) {
      return appendUniqueXrefResults(picked, allXrefs);
    }
  }

  for (const fallback of deferredPdfOverlaps) {
    picked.push(fallback);
    if (picked.length >= topK) {
      break;
    }
  }

  return appendUniqueXrefResults(picked, allXrefs);
}

// ---------------------------------------------------------------------------
// Release 3 Frontend Retrieval Wiring Helpers
// ---------------------------------------------------------------------------

export type QaRerankSettingsSlice = Partial<
  Pick<
    ReaderSettings,
    | 'rerankEnabled'
    | 'rerankProvider'
    | 'rerankBaseUrl'
    | 'rerankModel'
    | 'rerankLlmFallbackEnabled'
    | 'rerankTopN'
  >
>;

export type QaRerankPresetSlice = Pick<
  QaModelPreset,
  'id' | 'baseUrl' | 'apiKey' | 'model' | 'apiMode'
>;

export function buildQaRerankConfig(
  settings: QaRerankSettingsSlice | null | undefined,
  rerankApiKey?: string | null,
  activeQaPreset?: QaRerankPresetSlice | null,
  options?: { timeoutMs?: number },
): RagRerankRequestConfig | null {
  if (!settings || settings.rerankEnabled !== true) {
    return null;
  }

  const provider = normalizeRerankProvider(settings.rerankProvider);
  const baseUrl = typeof settings.rerankBaseUrl === 'string' ? settings.rerankBaseUrl.trim() : '';
  const model = typeof settings.rerankModel === 'string' ? settings.rerankModel.trim() : '';
  const apiKey = typeof rerankApiKey === 'string' ? rerankApiKey.trim() : '';
  const llmFallbackEnabled = settings.rerankLlmFallbackEnabled === true;
  const topN = normalizeRerankTopN(settings.rerankTopN);

  const llmFallbackConfig =
    llmFallbackEnabled &&
    activeQaPreset &&
    activeQaPreset.baseUrl?.trim() &&
    activeQaPreset.model?.trim()
      ? {
          baseUrl: activeQaPreset.baseUrl.trim(),
          apiKey: (activeQaPreset.apiKey ?? '').trim(),
          model: activeQaPreset.model.trim(),
          ...(activeQaPreset.apiMode ? { apiMode: activeQaPreset.apiMode } : {}),
          ...(activeQaPreset.id?.trim() ? { presetId: activeQaPreset.id.trim() } : {}),
        }
      : null;

  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.trunc(options.timeoutMs)
      : undefined;

  return {
    enabled: true,
    provider,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(model ? { model } : {}),
    llmFallbackEnabled,
    topN,
    llmFallbackConfig,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

const EXPLICIT_CHAPTER_LOCATOR_RE =
  /(?:第\s*(?:[一二三四五六七八九十百零两]+|\d{1,3})\s*[章节篇卷]|\b(?:Chapter|Chap\.?|Appendix|App\.?)\s+(?:\d{1,3}|[A-Z])\b)/i;

const DEICTIC_PRONOUN_RE =
  /(?:它[们]?|这[个些种项段句条块篇]|那[个些种项段句条块篇]|其[中他余]|上面|上述|前面|前述|刚才|前者|后者|两者|二者|\b(?:it|its|they|them|their|this|that|these|those|above|previous|former|latter|both)\b)/i;

const BARE_ELLIPSIS_FOLLOWUP_RE =
  /^(?:为什么|为啥|怎么[算做推导实现理解解释]?|如何[算做推导实现理解解释]?|具体[呢是指]?|展开[说讲]?[说讲]?|详细[说讲]?[说讲]?|举例[说明]?|进一步[说明解释]?|再说说|还有吗|区别[是什么]?|差异[是什么]?|优缺点[是什么]?|局限[性]?[是什么]?|why|how|elaborate|more\s+details?|tell\s+me\s+more|go\s+on|continue)[?？!！。.\s]*$/i;

const AMBIGUOUS_META_STRIP_RE =
  /(?:请[问帮]?|帮我|帮忙|能否|可以|一下|一点|什么意思|是什么意思|意思|含义|表示什么|指什么|怎么理解|怎么解释|怎么算|怎么做|怎么推导|如何理解|如何解释|如何推导|为什么会|为什么是|为什么|为啥|是什么|有哪些|怎么样|具体|详细|展开|再说说|说说|解释|说明|介绍|概括|总结|分析|推导|对比|比较|区别|差异|优缺点|局限|关系|它[们]?|这[个些种项段句条块篇里]|那[个些种项段句条块篇里]|其[中他余]|上面|上述|前面|前述|刚才|前者|后者|两者|二者|的|了|吗|呢|吧|啊|呀|是|在|和|与|及|或|把|被|将|对|于|中|里|\b(?:please|can|could|would|you|tell|me|what|why|how|does|do|did|is|are|was|were|be|it|its|they|them|their|this|that|these|those|above|previous|former|latter|both|mean|means|meaning|explain|describe|elaborate|more|details?|in|detail|of|about|for|to|the|a|an|stand|refer|here|there|compare|difference|differences|between)\b|[\s\p{P}\p{S}]+)/giu;

const SHORT_FOLLOWUP_REWRITE_MAX_CHARS = 24;
const SELF_CONTAINED_REWRITE_LONG_CHARS = 120;
const ZH_REWRITE_TRIGGER_RE =
  /(?:这[个些种篇段表图公式方法模型结果项类]|那[个些种篇段表图公式方法模型结果项类]|它[们]?|其[中他余]|上面|上述|前面|前述|刚才|后者|前者|两者|二者|相比|对比|区别|差异|优缺点|局限|缺点|优势|为什么[会是呢]?|怎么[做实现算推导]?|还有吗|具体[呢是指]?|展开|举例|进一步|再说说|呢\??$|吗\??$)/;
const EN_REWRITE_TRIGGER_RE =
  /\b(?:it|its|they|them|their|this|that|these|those|above|previous|former|latter|both|same|such|compare\s+them|elaborate|more\s+details?|what\s+about|how\s+about|why\s+so|why\s+does\s+it|how\s+does\s+it)\b/i;

export function hasExplicitStructuralSignal(question: string): boolean {
  const trimmed = String(question ?? '').trim();
  if (!trimmed) return false;

  // Explicit prefixed formula citations like `Eq. 4.12`, `式(A.12)`, `公式(6)`.
  if (extractFormulaNumbers(trimmed, { includeStandaloneParens: false }).length > 0) {
    return true;
  }

  // Standalone parenthesized multi-part formula numbers like `(3.2.1)`, `(4.12)`, `(A.12)`, `(B-4)`.
  const standaloneFormulas = extractFormulaNumbers(trimmed, { includeStandaloneParens: true });
  if (standaloneFormulas.some((num) => /[A-Za-z.-]/.test(num))) {
    return true;
  }

  // Explicit Table / Figure / Section / Equation mentions (`Table 7.4`, `图 12.2`, `Sec. 3.2`, etc.).
  if (extractXrefMentions(trimmed).length > 0) {
    return true;
  }

  return EXPLICIT_CHAPTER_LOCATOR_RE.test(trimmed);
}

export function isAmbiguousBarePronounQuestion(question: string): boolean {
  const trimmed = String(question ?? '').trim();
  if (!trimmed) return true;
  if (hasExplicitStructuralSignal(trimmed)) return false;
  if (BARE_ELLIPSIS_FOLLOWUP_RE.test(trimmed)) return true;
  if (!DEICTIC_PRONOUN_RE.test(trimmed)) return false;

  const residual = trimmed.replace(AMBIGUOUS_META_STRIP_RE, '').trim();
  return residual.length < 2;
}

export interface QueryRewriteShortCircuitOptions {
  strongLexicalProbe?: { strong: boolean; reason?: string | null } | null;
}

export interface QueryRewriteShortCircuitDecision {
  shortCircuit: boolean;
  reason: 'explicit-structural-signal' | 'strong-lexical-probe' | null;
}

export function evaluateQueryRewriteShortCircuit(
  question: string,
  options?: QueryRewriteShortCircuitOptions,
): QueryRewriteShortCircuitDecision {
  const trimmed = String(question ?? '').trim();
  if (!trimmed) {
    return { shortCircuit: false, reason: null };
  }

  if (hasExplicitStructuralSignal(trimmed)) {
    return { shortCircuit: true, reason: 'explicit-structural-signal' };
  }

  if (isAmbiguousBarePronounQuestion(trimmed)) {
    return { shortCircuit: false, reason: null };
  }

  if (options?.strongLexicalProbe?.strong === true) {
    return { shortCircuit: true, reason: 'strong-lexical-probe' };
  }

  return { shortCircuit: false, reason: null };
}

export function shouldShortCircuitQueryRewrite(
  question: string,
  options?: QueryRewriteShortCircuitOptions,
): boolean {
  return evaluateQueryRewriteShortCircuit(question, options).shortCircuit;
}

export function shouldTriggerQaQueryRewrite(
  question: string,
  history: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>,
): boolean {
  const trimmed = String(question ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return false;
  const usable = (Array.isArray(history) ? history : []).filter(
    (msg) => (msg.role === 'user' || msg.role === 'assistant') && msg.content.trim().length > 0,
  );
  if (usable.length < 2) return false;
  if (trimmed.length < SHORT_FOLLOWUP_REWRITE_MAX_CHARS) return true;
  if (trimmed.length > SELF_CONTAINED_REWRITE_LONG_CHARS) return false;
  return ZH_REWRITE_TRIGGER_RE.test(trimmed) || EN_REWRITE_TRIGGER_RE.test(trimmed);
}

export async function resolveQaQueryWithShortCircuit(input: {
  question: string;
  history: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>;
  enabled?: boolean;
  canProbeLexical?: boolean;
  probeLexical?: () => Promise<{ strong: boolean; reason?: string | null } | null>;
  rewrite: () => Promise<{ query: string; rewritten: boolean }>;
}): Promise<{
  retrievalQuestion: string;
  rewrittenQuery?: string;
  shortCircuited: boolean;
  shortCircuitReason?: string;
  strongLexicalProbe?: { strong: boolean; reason?: string | null } | null;
}> {
  if (input.enabled === false || !shouldTriggerQaQueryRewrite(input.question, input.history)) {
    return { retrievalQuestion: input.question, shortCircuited: false };
  }

  const staticDecision = evaluateQueryRewriteShortCircuit(input.question);
  if (staticDecision.shortCircuit) {
    return {
      retrievalQuestion: input.question,
      shortCircuited: true,
      shortCircuitReason: staticDecision.reason ?? 'explicit-structural-signal',
    };
  }

  let probeResult: { strong: boolean; reason?: string | null } | null = null;
  if (
    input.canProbeLexical &&
    input.probeLexical &&
    !isAmbiguousBarePronounQuestion(input.question)
  ) {
    try {
      probeResult = await input.probeLexical();
    } catch {
      probeResult = null;
    }
    const probeDecision = evaluateQueryRewriteShortCircuit(input.question, {
      strongLexicalProbe: probeResult,
    });
    if (probeDecision.shortCircuit) {
      return {
        retrievalQuestion: input.question,
        shortCircuited: true,
        shortCircuitReason: probeResult?.reason || probeDecision.reason || 'strong-lexical-probe',
        strongLexicalProbe: probeResult,
      };
    }
  }

  const rewrite = await input.rewrite();
  if (rewrite.rewritten && rewrite.query) {
    return {
      retrievalQuestion: rewrite.query,
      rewrittenQuery: rewrite.query,
      shortCircuited: false,
      ...(probeResult ? { strongLexicalProbe: probeResult } : {}),
    };
  }

  return {
    retrievalQuestion: input.question,
    shortCircuited: false,
    ...(probeResult ? { strongLexicalProbe: probeResult } : {}),
  };
}

export function buildRangeFilterFromQaDirectives(
  directives?: ReadonlyArray<{ kind: string; pageNumbers?: number[] }> | null,
): RagRetrievalRangeFilter | undefined {
  if (!Array.isArray(directives) || directives.length === 0) {
    return undefined;
  }
  const pages: number[] = [];
  for (const directive of directives) {
    if (directive.kind === 'page' && Array.isArray(directive.pageNumbers)) {
      for (const page of directive.pageNumbers) {
        if (Number.isInteger(page) && page >= 1) {
          pages.push(page - 1);
        }
      }
    }
  }
  if (pages.length === 0) {
    return undefined;
  }
  return {
    pageStart: Math.min(...pages),
    pageEnd: Math.max(...pages),
  };
}

export type RagRetrievalTraceMetadata = Pick<
  RagRetrievalDiagnostics,
  | 'strongLexicalSignal'
  | 'strongLexicalReason'
  | 'rerankMode'
  | 'rerankProvider'
  | 'rerankModel'
  | 'rerankFallbackReason'
  | 'rerankLatencyMs'
  | 'rerankCandidateCount'
  | 'xrefAddedCount'
  | 'autoMergedCount'
  | 'rangeFiltered'
>;

export function extractRetrievalTraceMetadata(
  source?: Partial<RagRetrievalTraceMetadata> | null,
): Partial<RagRetrievalTraceMetadata> {
  if (!source || typeof source !== 'object') return {};
  const meta: Partial<RagRetrievalTraceMetadata> = {};
  if (source.strongLexicalSignal !== undefined) meta.strongLexicalSignal = source.strongLexicalSignal;
  if (source.strongLexicalReason !== undefined) meta.strongLexicalReason = source.strongLexicalReason;
  if (source.rerankMode !== undefined) meta.rerankMode = source.rerankMode;
  if (source.rerankProvider !== undefined) meta.rerankProvider = source.rerankProvider;
  if (source.rerankModel !== undefined) meta.rerankModel = source.rerankModel;
  if (source.rerankFallbackReason !== undefined) meta.rerankFallbackReason = source.rerankFallbackReason;
  if (source.rerankLatencyMs !== undefined) meta.rerankLatencyMs = source.rerankLatencyMs;
  if (source.rerankCandidateCount !== undefined) meta.rerankCandidateCount = source.rerankCandidateCount;
  if (source.xrefAddedCount !== undefined) meta.xrefAddedCount = source.xrefAddedCount;
  if (source.autoMergedCount !== undefined) meta.autoMergedCount = source.autoMergedCount;
  if (source.rangeFiltered !== undefined) meta.rangeFiltered = source.rangeFiltered;
  return meta;
}

export function attachRetrievalMetadataToQaContext(
  qaContext: DocumentChatQaContext,
  source?: Partial<RagRetrievalTraceMetadata> | null,
  extras?: { queryRewriteSkippedReason?: string },
): DocumentChatQaContext {
  const meta = extractRetrievalTraceMetadata(source);
  const skippedReason = extras?.queryRewriteSkippedReason?.trim();
  if (Object.keys(meta).length === 0 && !skippedReason) {
    return qaContext;
  }
  return {
    ...qaContext,
    ...meta,
    ...(skippedReason ? { queryRewriteSkippedReason: skippedReason } : {}),
  };
}

export function mergeRetrievalMetaIntoTrace(
  trace: QaRetrievalTrace,
  meta?: Partial<RagRetrievalTraceMetadata> | null,
): QaRetrievalTrace {
  const extracted = extractRetrievalTraceMetadata(meta);
  if (Object.keys(extracted).length === 0) {
    return trace;
  }
  return {
    ...extracted,
    ...trace,
  };
}
