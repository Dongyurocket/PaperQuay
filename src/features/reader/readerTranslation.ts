import type {
  OpenAICompatibleTranslateOptions,
  TranslationBlockInput,
  TranslationBlockOutput,
  TranslationMap,
} from '../../types/reader';
import {
  reconstructTranslatedTablePayload,
  type StructuredTableSlot,
} from '../../utils/tableTranslation.ts';

const TABLE_SLOT_MAX_ITEMS_PER_REQUEST = 20;
const TABLE_SLOT_MAX_CHARS_PER_REQUEST = 4_000;

export type TranslationTextFn = (zh: string, en: string) => string;

export interface IncrementalTranslationProgress {
  /** 本批次新增成功的译文块（约 10 块），热路径优先消费此增量而非全量拷贝。 */
  deltaTranslations: TranslationMap;
  failedBlockCount: number;
  pendingCount: number;
  totalBlocks: number;
  translatedCount: number;
  /** 向后兼容的全量译文快照（惰性构造，仅在旧调用方访问该属性时生成）。 */
  translations: TranslationMap;
}

export interface IncrementalTranslationResult {
  cancelled: boolean;
  failedBlocks: TranslationBlockInput[];
  failureMessages: string[];
  totalBlocks: number;
  translatedCount: number;
  translations: TranslationMap;
}

export interface TranslateBlocksBestEffortOptions {
  apiKey: string;
  apiMode?: OpenAICompatibleTranslateOptions['apiMode'];
  baseUrl: string;
  batchSize: number;
  blocks: TranslationBlockInput[];
  concurrency: number;
  existingTranslations?: TranslationMap;
  maxOutputTokens?: number;
  model: string;
  onProgress?: (progress: IncrementalTranslationProgress) => Promise<void> | void;
  reasoningEffort?: OpenAICompatibleTranslateOptions['reasoningEffort'];
  requestsPerMinute?: number;
  signal?: AbortSignal;
  sourceLanguage: string;
  targetLanguage: string;
  temperature?: number;
  paperTitle?: string;
  glossary?: string;
  styleRules?: string;
  translateBatch: (
    options: OpenAICompatibleTranslateOptions & { signal?: AbortSignal },
  ) => Promise<TranslationBlockOutput[]>;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === 'string') {
    return error;
  }

  return '';
}

// 定点失效：历史版本曾把 MinerU 资产路径拼进翻译输入，产生的污染译文以
// images/<hash>.<ext> 开头（可能带“图片说明”等前缀）。这类条目不是有效译文，
// 在缓存读取与写入归一化时直接丢弃；对应块会重新进入待翻译列表，下次翻译自动重翻。
const ASSET_PATH_TRANSLATION_PATTERN =
  /^[*_\s>]*(?:(?:图片|表格|图像)说明)?[*_\s]*images\/[^\s)]+\.(?:jpe?g|png|webp|gif|bmp)/i;

export function normalizeTranslationMap(translations: TranslationMap | null | undefined): TranslationMap {
  const normalized: TranslationMap = {};

  if (!translations) {
    return normalized;
  }

  for (const [blockId, translatedText] of Object.entries(translations)) {
    const nextBlockId = blockId.trim();
    const nextTranslatedText = translatedText.trim();

    if (!nextBlockId || !nextTranslatedText) {
      continue;
    }

    if (ASSET_PATH_TRANSLATION_PATTERN.test(nextTranslatedText)) {
      continue;
    }

    normalized[nextBlockId] = nextTranslatedText;
  }

  return normalized;
}

function mergeTranslationMaps(...translationMaps: Array<TranslationMap | null | undefined>): TranslationMap {
  const merged: TranslationMap = {};

  for (const translationMap of translationMaps) {
    Object.assign(merged, normalizeTranslationMap(translationMap));
  }

  return merged;
}

function isMarkdownTableLikeText(text: string): boolean {
  const lines = text.split('\n');
  let pipeLineCount = 0;
  let hasSeparator = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      pipeLineCount += 1;
      if (/^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(trimmed)) {
        hasSeparator = true;
      }
    }
  }
  return pipeLineCount >= 2 && hasSeparator;
}

function shouldIsolateTranslationBlock(block: TranslationBlockInput): boolean {
  return Boolean(block.tablePayload) || isMarkdownTableLikeText(block.text);
}

function chunkTableSlots(slots: StructuredTableSlot[]): StructuredTableSlot[][] {
  const chunks: StructuredTableSlot[][] = [];
  let current: StructuredTableSlot[] = [];
  let currentChars = 0;

  for (const slot of slots) {
    const textLength = slot.text.length;
    const wouldExceedCount = current.length >= TABLE_SLOT_MAX_ITEMS_PER_REQUEST;
    const wouldExceedChars =
      current.length > 0 && currentChars + textLength > TABLE_SLOT_MAX_CHARS_PER_REQUEST;

    if (wouldExceedCount || wouldExceedChars) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }

    current.push(slot);
    currentChars += textLength;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

export function chunkTranslationBlocks(
  blocks: TranslationBlockInput[],
  size: number,
): TranslationBlockInput[][] {
  const nextSize = Math.max(1, size);
  const chunks: TranslationBlockInput[][] = [];
  let index = 0;

  while (index < blocks.length) {
    const first = blocks[index];
    if (first && shouldIsolateTranslationBlock(first)) {
      chunks.push([first]);
      index += 1;
      continue;
    }

    let end = index + 1;
    while (
      end < blocks.length &&
      end - index < nextSize &&
      !shouldIsolateTranslationBlock(blocks[end])
    ) {
      end += 1;
    }

    // 跨页/跨栏高置信度续段尽量留在同一翻译批次中，保证上下文语义连贯（最多额外顺延 2 块）
    let extra = 0;
    while (
      end < blocks.length &&
      extra < 2 &&
      !shouldIsolateTranslationBlock(blocks[end]) &&
      blocks[end]?.continuationOfBlockId &&
      blocks[end]?.continuationOfBlockId === blocks[end - 1]?.blockId
    ) {
      end += 1;
      extra += 1;
    }
    chunks.push(blocks.slice(index, end));
    index = end;
  }

  return chunks;
}

function buildAllowedTranslationMap(
  translations: TranslationMap | null | undefined,
  allowedBlockIds: Set<string>,
): TranslationMap {
  const normalized = normalizeTranslationMap(translations);
  const nextTranslations: TranslationMap = {};

  for (const [blockId, translatedText] of Object.entries(normalized)) {
    if (!allowedBlockIds.has(blockId)) {
      continue;
    }

    nextTranslations[blockId] = translatedText;
  }

  return nextTranslations;
}

function buildRequestedBlockIds(blocks: TranslationBlockInput[]): Set<string> {
  return new Set(
    blocks
      .map((block) => block.blockId.trim())
      .filter((blockId) => blockId.length > 0),
  );
}

export function countTranslatedBlocks(translations: TranslationMap | null | undefined): number {
  return Object.keys(normalizeTranslationMap(translations)).length;
}

export function getPendingTranslationBlocks(
  blocks: TranslationBlockInput[],
  existingTranslations: TranslationMap | null | undefined,
): TranslationBlockInput[] {
  const normalizedTranslations = normalizeTranslationMap(existingTranslations);

  return blocks.filter((block) => !normalizedTranslations[block.blockId]?.trim());
}

export function sanitizeTranslationErrorMessage(
  error: unknown,
  l: TranslationTextFn,
  context: 'document' | 'selection' = 'document',
): string {
  const message = toErrorMessage(error).trim();

  if (!message) {
    return context === 'selection'
      ? l(
          '划词翻译失败，请稍后重试。',
          'Selected-text translation failed. Please try again later.',
        )
      : l('全文翻译失败，请稍后重试。', 'Full-document translation failed. Please try again later.');
  }

  if (
    message.includes('Translation output was not valid JSON') ||
    message.includes('Fallback translation returned empty text') ||
    message.includes('Translation did not produce usable content')
  ) {
    return context === 'selection'
      ? l(
          '模型没有返回可用的划词译文，请稍后重试，或更换翻译模型后再试。',
          'The model did not return a usable translation for the selected text. Try again later or switch to another translation model.',
        )
      : l(
          '部分翻译请求没有返回可用内容，已保留成功译文。请稍后重试剩余部分，或更换翻译模型后再试。',
          'Some translation requests did not return usable content. Successful translations were kept. Retry the remaining parts later or switch to another translation model.',
        );
  }

  return message;
}

export async function translateBlocksBestEffort({
  apiKey,
  apiMode,
  baseUrl,
  batchSize,
  blocks,
  concurrency,
  existingTranslations,
  maxOutputTokens,
  model,
  onProgress,
  reasoningEffort,
  requestsPerMinute,
  signal,
  sourceLanguage,
  targetLanguage,
  temperature,
  paperTitle,
  glossary,
  styleRules,
  translateBatch,
}: TranslateBlocksBestEffortOptions): Promise<IncrementalTranslationResult> {
  const requestedBlocks = blocks.filter(
    (block) => block.text.trim().length > 0 || Boolean(block.tablePayload),
  );
  const requestedBlockIds = buildRequestedBlockIds(requestedBlocks);
  const collectedTranslations = new Map<string, string>(
    Object.entries(buildAllowedTranslationMap(existingTranslations, requestedBlockIds)),
  );
  const failedBlocksById = new Map<string, TranslationBlockInput>();
  const failureMessages: string[] = [];
  // collectedTranslations 已由 buildAllowedTranslationMap 归一化，直接 O(N) 过滤待翻块，
  // 避免初始化阶段再对全量译文执行 Object.fromEntries + 20,000 次正则校验。
  const pendingBlocks = requestedBlocks.filter((block) => !collectedTranslations.has(block.blockId));
  const batches = chunkTranslationBlocks(pendingBlocks, batchSize);

  if (requestedBlocks.length === 0) {
    return {
      cancelled: Boolean(signal?.aborted),
      failedBlocks: [],
      failureMessages: [],
      totalBlocks: 0,
      translatedCount: 0,
      translations: {},
    };
  }

  let progressChain = Promise.resolve();
  const emitProgress = (deltaTranslations: TranslationMap = {}) => {
    if (!onProgress) {
      return progressChain;
    }

    const translatedCount = collectedTranslations.size;
    const failedBlockCount = failedBlocksById.size;
    const pendingCount = Math.max(0, requestedBlocks.length - translatedCount);
    const totalBlocks = requestedBlocks.length;
    let cachedTranslations: TranslationMap | null = null;
    const progress: IncrementalTranslationProgress = {
      deltaTranslations,
      failedBlockCount,
      pendingCount,
      totalBlocks,
      translatedCount,
      get translations(): TranslationMap {
        if (!cachedTranslations) {
          cachedTranslations = Object.fromEntries(collectedTranslations);
        }
        return cachedTranslations;
      },
    };

    progressChain = progressChain.then(() => onProgress(progress));

    return progressChain;
  };

  if (batches.length === 0) {
    await emitProgress({});

    const translations = Object.fromEntries(collectedTranslations);

    return {
      cancelled: Boolean(signal?.aborted),
      failedBlocks: [],
      failureMessages: [],
      totalBlocks: requestedBlocks.length,
      translatedCount: collectedTranslations.size,
      translations,
    };
  }

  let cursor = 0;
  const runWorker = async () => {
    while (true) {
      if (signal?.aborted) {
        return;
      }

      const currentIndex = cursor;
      cursor += 1;

      if (currentIndex >= batches.length || signal?.aborted) {
        return;
      }

      const batch = batches[currentIndex];
      const structuredTableBlock =
        batch.length === 1 && batch[0]?.tablePayload ? batch[0] : null;

      if (structuredTableBlock?.tablePayload) {
        const tablePayload = structuredTableBlock.tablePayload;
        try {
          const slotTranslations = new Map<string, string>();

          if (tablePayload.slots.length > 0) {
            const slotChunks = chunkTableSlots(tablePayload.slots);
            const slotPrefix = `${structuredTableBlock.blockId}::`;

            for (const slotChunk of slotChunks) {
              if (signal?.aborted) {
                return;
              }

              const slotBlocks: TranslationBlockInput[] = slotChunk.map((slot) => ({
                blockId: `${slotPrefix}${slot.slotId}`,
                text: slot.text,
              }));
              const outputs = await translateBatch({
                apiKey,
                apiMode,
                baseUrl,
                batchSize: slotBlocks.length,
                blocks: slotBlocks,
                concurrency: 1,
                maxOutputTokens,
                model,
                reasoningEffort,
                requestsPerMinute,
                signal,
                sourceLanguage,
                targetLanguage,
                temperature,
                paperTitle,
                glossary,
                styleRules,
                tableContext: tablePayload.tableContext || undefined,
              });

              if (signal?.aborted) {
                return;
              }

              const expectedSlotIds = new Set(slotChunk.map((slot) => slot.slotId));
              let matchedCount = 0;

              for (const output of outputs) {
                const translatedText = output.translatedText.trim();
                if (!translatedText) {
                  continue;
                }
                const resolvedSlotId = output.blockId.startsWith(slotPrefix)
                  ? output.blockId.slice(slotPrefix.length)
                  : output.blockId;
                if (!expectedSlotIds.has(resolvedSlotId)) {
                  continue;
                }
                slotTranslations.set(resolvedSlotId, translatedText);
                matchedCount += 1;
              }

              if (matchedCount === 0) {
                throw new Error('Translation returned no usable content.');
              }
            }
          }

          if (signal?.aborted) {
            return;
          }

          const reconstructed = reconstructTranslatedTablePayload(tablePayload, slotTranslations);
          collectedTranslations.set(structuredTableBlock.blockId, reconstructed);
          failedBlocksById.delete(structuredTableBlock.blockId);
          await emitProgress({ [structuredTableBlock.blockId]: reconstructed });
        } catch (error) {
          if (signal?.aborted) {
            return;
          }

          const message = toErrorMessage(error).trim();
          if (message) {
            failureMessages.push(message);
          }

          failedBlocksById.set(structuredTableBlock.blockId, structuredTableBlock);
          await emitProgress({});
        }

        continue;
      }

      try {
        const outputs = await translateBatch({
          apiKey,
          apiMode,
          baseUrl,
          batchSize: batch.length,
          blocks: batch,
          concurrency: 1,
          maxOutputTokens,
          model,
          reasoningEffort,
          requestsPerMinute,
          signal,
          sourceLanguage,
          targetLanguage,
          temperature,
          paperTitle,
          glossary,
          styleRules,
        });

        if (signal?.aborted) {
          return;
        }

        const nextTranslations = new Map<string, string>();

        for (const output of outputs) {
          const translatedText = output.translatedText.trim();

          if (!translatedText) {
            continue;
          }

          nextTranslations.set(output.blockId, translatedText);
        }

        if (nextTranslations.size === 0) {
          failureMessages.push('Translation returned no usable content.');

          for (const block of batch) {
            failedBlocksById.set(block.blockId, block);
          }

          await emitProgress({});
          continue;
        }

        const deltaTranslations: TranslationMap = {};
        for (const block of batch) {
          const translatedText = nextTranslations.get(block.blockId);

          if (!translatedText) {
            failedBlocksById.set(block.blockId, block);
            continue;
          }

          collectedTranslations.set(block.blockId, translatedText);
          deltaTranslations[block.blockId] = translatedText;
          failedBlocksById.delete(block.blockId);
        }

        await emitProgress(deltaTranslations);
      } catch (error) {
        if (signal?.aborted) {
          return;
        }

        const message = toErrorMessage(error).trim();

        if (message) {
          failureMessages.push(message);
        }

        for (const block of batch) {
          failedBlocksById.set(block.blockId, block);
        }

        await emitProgress({});
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, concurrency), batches.length) }, () => runWorker()),
  );
  await progressChain;

  const translations = Object.fromEntries(collectedTranslations);

  return {
    cancelled: Boolean(signal?.aborted),
    failedBlocks: requestedBlocks.filter((block) => !translations[block.blockId]?.trim()),
    failureMessages,
    totalBlocks: requestedBlocks.length,
    translatedCount: Object.keys(translations).length,
    translations,
  };
}

export function mergeReaderTranslations(
  currentTranslations: TranslationMap | null | undefined,
  incomingTranslations: TranslationMap | null | undefined,
): TranslationMap {
  return mergeTranslationMaps(currentTranslations, incomingTranslations);
}
