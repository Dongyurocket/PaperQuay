import {
  extractCaptionFromMineruBlock,
  extractTableFootnoteFromMineruBlock,
  extractTableHtmlFromMineruBlock,
  extractTranslatableMarkdownFromMineruBlock,
} from '../../services/mineru.ts';
import type {
  PositionedMineruBlock,
  TranslationBlockInput,
  TranslationMap,
  TranslationSourceHashes,
} from '../../types/reader';
import {
  buildStructuredTableFingerprintSource,
  extractStructuredTableTranslationPayload,
  type StructuredTableTranslationPayload,
} from '../../utils/tableTranslation.ts';

/**
 * 块级源文本指纹。键是 blockId，值是生成译文时使用的源文本指纹。
 * 指纹只用于本地译文缓存失效判断，不承担任何安全用途。
 */
export type { TranslationSourceHashes };

const HASH_SEED_1 = 0x9e3779b9;
const HASH_SEED_2 = 0x85ebca6b;
const HASH_SEED_3 = 0xc2b2ae35;
const FNV_PRIME = 0x01000193;

function avalanche(value: number): number {
  let hash = value >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * 同步计算源文本指纹（3 × 32 位混合 + 长度）。
 *
 * 重解析覆盖、全文翻译和缓存读取都在渲染路径上，必须同步且足够快；
 * 单块文本可达数千字符，整篇可达上千块，因此不用 `crypto.subtle`
 * （异步）也不做逐字符 BigInt 运算。碰撞概率远低于本地缓存误用的可接受
 * 水平，且判据始终与 blockId 一起使用。
 */
export function hashTranslationSourceText(text: string): string {
  const normalized = text.trim();
  let hash1 = (0x811c9dc5 ^ HASH_SEED_1) >>> 0;
  let hash2 = (0x811c9dc5 ^ HASH_SEED_2) >>> 0;
  let hash3 = (0x811c9dc5 ^ HASH_SEED_3) >>> 0;

  for (let index = 0; index < normalized.length; index += 1) {
    const code = normalized.charCodeAt(index);
    hash1 = Math.imul(hash1 ^ code, FNV_PRIME);
    hash2 = Math.imul(hash2 ^ code, HASH_SEED_2);
    hash3 = Math.imul(hash3 ^ code, HASH_SEED_3);
  }

  return [avalanche(hash1), avalanche(hash2), avalanche(hash3), normalized.length >>> 0]
    .map((value) => value.toString(16).padStart(8, '0'))
    .join('');
}

/** 解析阅读器当前用于翻译的源文本：AI 重解析覆盖优先，否则用原始 MinerU 文本。 */
export function resolveBlockTranslationText(
  block: PositionedMineruBlock,
  getOverrideMarkdown?: (blockId: string) => string | undefined,
): string {
  const override = getOverrideMarkdown?.(block.blockId)?.trim();

  return override || extractTranslatableMarkdownFromMineruBlock(block).trim();
}

/**
 * 解析表格块的结构化 HTML 翻译载荷：
 * 仅对未被手动/AI 覆盖且带有原始 HTML 的 `table` 块启用，
 * 使全文翻译得以保留 `rowspan` / `colspan` / 多级表头 / 数值与公式排版。
 */
export function resolveBlockTableTranslationPayload(
  block: PositionedMineruBlock,
  getOverrideMarkdown?: (blockId: string) => string | undefined,
): StructuredTableTranslationPayload | null {
  if (block.type !== 'table') {
    return null;
  }

  const override = getOverrideMarkdown?.(block.blockId)?.trim() || block.textOverride?.trim();
  if (override) {
    return null;
  }

  const tableHtml = extractTableHtmlFromMineruBlock(block);
  if (!tableHtml) {
    return null;
  }

  return extractStructuredTableTranslationPayload({
    tableHtml,
    caption: extractCaptionFromMineruBlock(block),
    footnote: extractTableFootnoteFromMineruBlock(block),
  });
}

/**
 * 计算单个结构块的当前翻译源指纹（单一事实源，供输入构造与缓存校验共用）。
 */
export function computeBlockTranslationSourceHash(
  block: PositionedMineruBlock,
  getOverrideMarkdown?: (blockId: string) => string | undefined,
): string {
  const tablePayload = resolveBlockTableTranslationPayload(block, getOverrideMarkdown);
  if (tablePayload) {
    return hashTranslationSourceText(buildStructuredTableFingerprintSource(tablePayload));
  }

  return hashTranslationSourceText(resolveBlockTranslationText(block, getOverrideMarkdown));
}

/**
 * 构造翻译输入。`text` 与 `sourceHash` 必须同时生成，保证“送进模型的文本”
 * 与“之后判定译文是否仍然有效”的指纹完全一致。
 */
export function buildBlockTranslationInput(
  block: PositionedMineruBlock,
  getOverrideMarkdown?: (blockId: string) => string | undefined,
): TranslationBlockInput | null {
  if (block.contentSourceBlockId) {
    return null;
  }

  const tablePayload = resolveBlockTableTranslationPayload(block, getOverrideMarkdown);
  const text = resolveBlockTranslationText(block, getOverrideMarkdown);

  if (tablePayload) {
    const fallbackText = text || tablePayload.tableHtml;
    return {
      blockId: block.blockId,
      text: fallbackText,
      sourceHash: hashTranslationSourceText(buildStructuredTableFingerprintSource(tablePayload)),
      tablePayload,
    };
  }

  return text
    ? {
        blockId: block.blockId,
        text,
        sourceHash: hashTranslationSourceText(text),
        ...(block.continuationOfBlockId
          ? { continuationOfBlockId: block.continuationOfBlockId }
          : {}),
      }
    : null;
}

export function buildBlockTranslationInputs(
  blocks: PositionedMineruBlock[],
  getOverrideMarkdown?: (blockId: string) => string | undefined,
): TranslationBlockInput[] {
  return blocks
    .map((block) => buildBlockTranslationInput(block, getOverrideMarkdown))
    .filter((block): block is TranslationBlockInput => Boolean(block));
}

/** 为一批当前文档块生成指纹表。 */
export function buildTranslationSourceHashes(
  blocks: Iterable<Pick<TranslationBlockInput, 'blockId' | 'text' | 'sourceHash'>>,
): TranslationSourceHashes {
  const hashes: TranslationSourceHashes = {};

  for (const block of blocks) {
    const blockId = block.blockId.trim();

    if (!blockId) {
      continue;
    }

    hashes[blockId] = block.sourceHash?.trim() || hashTranslationSourceText(block.text);
  }

  return hashes;
}

/** 已确定的译文对应的就是当前源文本，直接给这些块补上当前指纹。 */
export function withCurrentSourceHashes(
  translations: TranslationMap | null | undefined,
  currentHashes: TranslationSourceHashes,
): TranslationSourceHashes {
  const hashes: TranslationSourceHashes = {};

  if (!translations) {
    return hashes;
  }

  for (const blockId of Object.keys(translations)) {
    const currentHash = currentHashes[blockId];

    if (currentHash) {
      hashes[blockId] = currentHash;
    }
  }

  return hashes;
}

export function mergeSourceHashes(
  ...hashMaps: Array<TranslationSourceHashes | null | undefined>
): TranslationSourceHashes {
  const merged: TranslationSourceHashes = {};

  for (const hashMap of hashMaps) {
    if (!hashMap) {
      continue;
    }

    Object.assign(merged, hashMap);
  }

  return merged;
}

export interface ReconcileTranslationsInput {
  translations: TranslationMap | null | undefined;
  /** 译文写入时记录的源文本指纹；旧版缓存没有该字段 */
  storedHashes?: TranslationSourceHashes | null;
  /** 需要校验的块当前源文本指纹；未提供的块按 `knownBlockIds` 判断。 */
  currentHashes: TranslationSourceHashes;
  /** 当前存在 AI 重解析覆盖的块 */
  customSourceBlockIds?: Iterable<string> | null;
  /** 当前文档的块集合；传入时丢弃文档中已不存在的块 */
  knownBlockIds?: ReadonlySet<string> | null;
}

export interface ReconcileTranslationsResult {
  translations: TranslationMap;
  sourceHashes: TranslationSourceHashes;
}

function isTranslationEntryCurrent(
  blockId: string,
  storedHash: string,
  currentHash: string,
  customBlockIds: ReadonlySet<string>,
): boolean {
  return storedHash
    ? storedHash === currentHash
    : !customBlockIds.has(blockId);
}

/**
 * 只保留“译文确实对应当前源文本”的条目，并返回这些条目当前的指纹。
 *
 * 判定规则：
 * - 有指纹：必须与当前源文本指纹一致；
 * - 无指纹（旧版缓存）：视为基于原始 OCR 生成的译文。若该块已被 AI 重解析
 *   覆盖，则必然过期；否则仍然有效，并补写当前指纹；
 * - 当前文档中不存在该块：传入 `knownBlockIds` 时丢弃，避免重新解析后
 *   blockId 漂移导致旧译文张冠李戴。
 */
export function reconcileTranslations({
  translations,
  storedHashes,
  currentHashes,
  customSourceBlockIds,
  knownBlockIds,
}: ReconcileTranslationsInput): ReconcileTranslationsResult {
  const normalizedTranslations: TranslationMap = {};
  const nextHashes: TranslationSourceHashes = {};
  const customBlockIds = new Set(customSourceBlockIds ?? []);

  for (const [rawBlockId, rawTranslatedText] of Object.entries(translations ?? {})) {
    const blockId = rawBlockId.trim();
    const translatedText = typeof rawTranslatedText === 'string'
      ? rawTranslatedText.trim()
      : '';

    if (!blockId || !translatedText) {
      continue;
    }

    if (knownBlockIds && !knownBlockIds.has(blockId)) {
      continue;
    }

    const currentHash = currentHashes[blockId];

    if (!currentHash) {
      // 无法取得当前文本（调用方只算了候选块）；保留条目，由其它路径决定。
      normalizedTranslations[blockId] = translatedText;
      const storedHash = (storedHashes?.[blockId] ?? '').trim();

      if (storedHash) {
        nextHashes[blockId] = storedHash;
      }

      continue;
    }

    const storedHash = (storedHashes?.[blockId] ?? '').trim();
    if (!isTranslationEntryCurrent(blockId, storedHash, currentHash, customBlockIds)) {
      continue;
    }

    normalizedTranslations[blockId] = translatedText;
    nextHashes[blockId] = currentHash;
  }

  return { translations: normalizedTranslations, sourceHashes: nextHashes };
}

/** 找出在对账前后被剔除的 blockId（用于同步清理磁盘缓存中的失效块）。 */
export function collectPrunedTranslationBlockIds(
  previous: TranslationMap | null | undefined,
  reconciled: TranslationMap | null | undefined,
): string[] {
  const pruned: string[] = [];

  if (!previous) {
    return pruned;
  }

  const next = reconciled ?? {};

  for (const rawBlockId of Object.keys(previous)) {
    const blockId = rawBlockId.trim();

    if (blockId && !(blockId in next)) {
      pruned.push(blockId);
    }
  }

  return pruned;
}

export interface VerifyTranslationBlockChunkInput {
  blockIds: readonly string[];
  translations: TranslationMap;
  storedHashes?: TranslationSourceHashes | null;
  currentHashes: TranslationSourceHashes;
  customSourceBlockIds?: ReadonlySet<string> | null;
  knownBlockIds?: ReadonlySet<string> | null;
}

export interface VerifyTranslationBlockChunkResult {
  staleBlockIds: string[];
  verifiedHashes: TranslationSourceHashes;
}

/**
 * 分块异步校验已恢复译文的源文本指纹（与 `reconcileTranslations` 共享同一判定规则）：
 * - 保留无指纹旧版缓存兼容（未处于 customSourceBlockIds 时视为有效并回填当前指纹）；
 * - 发现指纹失配或块已不存在时返回 `staleBlockIds`，供调用方在代次校验通过后清理内存与磁盘。
 */
export function verifyTranslationBlockChunk({
  blockIds,
  translations,
  storedHashes,
  currentHashes,
  customSourceBlockIds,
  knownBlockIds,
}: VerifyTranslationBlockChunkInput): VerifyTranslationBlockChunkResult {
  const staleBlockIds: string[] = [];
  const verifiedHashes: TranslationSourceHashes = {};
  const customBlockIds = customSourceBlockIds ?? new Set<string>();

  for (const rawBlockId of blockIds) {
    const blockId = rawBlockId.trim();
    if (!blockId || !(blockId in translations)) {
      continue;
    }

    if (knownBlockIds && !knownBlockIds.has(blockId)) {
      staleBlockIds.push(blockId);
      continue;
    }

    const currentHash = currentHashes[blockId];
    if (!currentHash) {
      continue;
    }

    const storedHash = (storedHashes?.[blockId] ?? '').trim();
    if (!isTranslationEntryCurrent(blockId, storedHash, currentHash, customBlockIds)) {
      staleBlockIds.push(blockId);
      continue;
    }

    verifiedHashes[blockId] = currentHash;
  }

  return { staleBlockIds, verifiedHashes };
}

export function sameTranslationMap(left: TranslationMap, right: TranslationMap): boolean {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);

  if (leftEntries.length !== rightEntries.length) {
    return false;
  }

  return leftEntries.every(([blockId, text]) => right[blockId] === text);
}
