import { flattenMineruPages, parseMineruPages } from '../../services/mineru.ts';
import type { MineruPage, PositionedMineruBlock } from '../../types/reader.ts';
import {
  MINERU_PARSE_PAGE_BATCH,
  type MineruDocumentMetadata,
  type MineruOutlineIndexItem,
  splitMineruPagesIntoParts,
} from './mineruSegments.ts';

interface WorkerResponse {
  id: number;
  ok: boolean;
  done?: boolean;
  pages?: MineruPage[];
  blocks?: PositionedMineruBlock[];
  hasReplacementChar?: boolean;
  metadata?: MineruDocumentMetadata;
  outlineIndex?: MineruOutlineIndexItem[];
  segmentIndex?: number;
  totalSegments?: number;
  error?: string;
}

export interface ParseMineruResult {
  metadata: MineruDocumentMetadata;
  outlineIndex: MineruOutlineIndexItem[];
  pages: MineruPage[];
  blocks: PositionedMineruBlock[];
  hasReplacementChar: boolean;
}

export interface MineruSegmentProgress {
  segmentIndex: number;
  totalSegments: number;
  done: boolean;
  allPagesSoFar: MineruPage[];
  blocks: PositionedMineruBlock[];
  allBlocksSoFar: PositionedMineruBlock[];
  hasReplacementChar: boolean;
}

export interface MineruParseProgressEvent {
  metadata?: MineruDocumentMetadata;
  outlineIndex?: MineruOutlineIndexItem[];
  newPages: MineruPage[];
  allPagesSoFar: MineruPage[];
  newBlocks: PositionedMineruBlock[];
  allBlocksSoFar: PositionedMineruBlock[];
  hasReplacementChar: boolean;
  segmentIndex: number;
  totalSegments: number;
  done: boolean;
}

export interface ParseMineruOffThreadOptions {
  sourcePath?: string;
  /** 当传入 Uint8Array 且独占底层 ArrayBuffer 时，以 Transferable 零拷贝移交 Worker。 */
  transferBytes?: boolean;
  onProgress?: (event: MineruParseProgressEvent) => void;
  onOutlineIndex?: (outlineIndex: MineruOutlineIndexItem[], metadata: MineruDocumentMetadata) => void;
  onSegment?: (
    segmentPages: MineruPage[],
    progress: MineruSegmentProgress,
  ) => void;
}

const fallbackUtf8Decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

function decodePayloadToSyncInput(payload: string | Uint8Array | unknown): string | unknown {
  if (payload instanceof Uint8Array && fallbackUtf8Decoder) {
    return fallbackUtf8Decoder.decode(payload);
  }
  return payload;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<
  number,
  {
    pages: MineruPage[];
    blocks: PositionedMineruBlock[];
    sawWorkerBlocks: boolean;
    hasReplacementChar: boolean;
    metadata?: MineruDocumentMetadata;
    outlineIndex?: MineruOutlineIndexItem[];
    options?: ParseMineruOffThreadOptions;
    resolve: (result: ParseMineruResult) => void;
    reject: (error: Error) => void;
  }
>();

function failAll(error: Error) {
  for (const entry of pending.values()) {
    entry.reject(error);
  }
  pending.clear();
  worker = null;
}

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') {
    return null;
  }

  if (worker) {
    return worker;
  }

  try {
    worker = new Worker(new URL('./mineruParse.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
    return null;
  }

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const message = event.data;
    const entry = pending.get(message?.id);
    if (!entry) {
      return;
    }

    if (!message.ok) {
      pending.delete(message.id);
      entry.reject(new Error(message.error || 'MinerU JSON 解析失败'));
      return;
    }

    if (message.hasReplacementChar === true || message.metadata?.hasReplacementChar === true) {
      entry.hasReplacementChar = true;
    }

    if (message.metadata || message.outlineIndex) {
      if (message.metadata) {
        entry.metadata = {
          ...message.metadata,
          hasReplacementChar: Boolean(
            message.metadata.hasReplacementChar || entry.hasReplacementChar,
          ),
        };
      }
      if (message.outlineIndex) entry.outlineIndex = message.outlineIndex;
      try {
        entry.options?.onOutlineIndex?.(
          entry.outlineIndex ?? [],
          entry.metadata ?? {
            pageCount: 0,
            blockCount: 0,
            hasReplacementChar: entry.hasReplacementChar,
          },
        );
      } catch (err) {
        console.error('Error in onOutlineIndex callback:', err);
      }
    }

    const hasNewPages = Array.isArray(message.pages) && message.pages.length > 0;
    const segmentBlocks = Array.isArray(message.blocks) ? message.blocks : [];
    if (Array.isArray(message.blocks)) {
      entry.sawWorkerBlocks = true;
      if (segmentBlocks.length > 0) {
        entry.blocks.push(...segmentBlocks);
      }
    }

    if (hasNewPages) {
      entry.pages.push(...message.pages!);
      try {
        entry.options?.onSegment?.(message.pages!, {
          segmentIndex: message.segmentIndex ?? 0,
          totalSegments: message.totalSegments ?? 1,
          done: Boolean(message.done),
          allPagesSoFar: entry.pages,
          blocks: segmentBlocks,
          allBlocksSoFar: entry.blocks,
          hasReplacementChar: Boolean(message.hasReplacementChar || entry.hasReplacementChar),
        });
      } catch (err) {
        console.error('Error in onSegment callback:', err);
      }
    }

    try {
      entry.options?.onProgress?.({
        metadata: entry.metadata,
        outlineIndex: entry.outlineIndex,
        newPages: message.pages ?? [],
        allPagesSoFar: entry.pages,
        newBlocks: segmentBlocks,
        allBlocksSoFar: entry.blocks,
        hasReplacementChar: Boolean(message.hasReplacementChar || entry.hasReplacementChar),
        segmentIndex: message.segmentIndex ?? 0,
        totalSegments: message.totalSegments ?? 1,
        done: Boolean(message.done),
      });
    } catch (err) {
      console.error('Error in onProgress callback:', err);
    }

    if (message.done) {
      pending.delete(message.id);
      if (!entry.sawWorkerBlocks && entry.pages.length > 0) {
        entry.blocks = flattenMineruPages(entry.pages);
      }
      const metadata: MineruDocumentMetadata = entry.metadata
        ? { ...entry.metadata, hasReplacementChar: entry.hasReplacementChar }
        : {
            pageCount: entry.pages.length,
            blockCount: entry.blocks.length,
            sourcePath: entry.options?.sourcePath,
            hasReplacementChar: entry.hasReplacementChar,
          };
      const outlineIndex =
        entry.outlineIndex
        ?? splitMineruPagesIntoParts(entry.pages, MINERU_PARSE_PAGE_BATCH, entry.options?.sourcePath).outlineIndex;
      entry.resolve({
        metadata,
        outlineIndex,
        pages: entry.pages,
        blocks: entry.blocks,
        hasReplacementChar: entry.hasReplacementChar,
      });
    }
  };

  worker.onerror = () => {
    failAll(new Error('MinerU 解析 Worker 失败，已改在当前线程解析。'));
  };

  return worker;
}

function parseSynchronously(
  payload: string | Uint8Array | unknown,
  options?: ParseMineruOffThreadOptions,
): ParseMineruResult {
  const pages = parseMineruPages(decodePayloadToSyncInput(payload));
  const parts = splitMineruPagesIntoParts(pages, MINERU_PARSE_PAGE_BATCH, options?.sourcePath);
  const allBlocks: PositionedMineruBlock[] = [];
  let hasReplacementChar = Boolean(parts.metadata.hasReplacementChar);

  try {
    options?.onOutlineIndex?.(parts.outlineIndex, parts.metadata);
    for (const seg of parts.segments) {
      if (seg.blocks.length > 0) {
        allBlocks.push(...seg.blocks);
      }
      if (seg.hasReplacementChar) {
        hasReplacementChar = true;
      }
      const pagesSoFar = pages.slice(0, seg.startPageIndex + seg.pageCount);
      options?.onSegment?.(seg.pages, {
        segmentIndex: seg.segmentIndex,
        totalSegments: seg.totalSegments,
        done: seg.done,
        allPagesSoFar: pagesSoFar,
        blocks: seg.blocks,
        allBlocksSoFar: allBlocks,
        hasReplacementChar: seg.hasReplacementChar || hasReplacementChar,
      });
      options?.onProgress?.({
        metadata: parts.metadata,
        outlineIndex: parts.outlineIndex,
        newPages: seg.pages,
        allPagesSoFar: pagesSoFar,
        newBlocks: seg.blocks,
        allBlocksSoFar: allBlocks,
        hasReplacementChar: seg.hasReplacementChar || hasReplacementChar,
        segmentIndex: seg.segmentIndex,
        totalSegments: seg.totalSegments,
        done: seg.done,
      });
    }
  } catch (callbackErr) {
    console.error('Error in synchronous mineru fallback callbacks:', callbackErr);
  }

  return {
    metadata: { ...parts.metadata, hasReplacementChar },
    outlineIndex: parts.outlineIndex,
    pages,
    blocks: allBlocks,
    hasReplacementChar,
  };
}

/** 仅供单测重置模块级 Worker 单例。 */
export function resetMineruParseWorkerForTests(): void {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // ignore terminate errors in mock workers
    }
  }
  worker = null;
  pending.clear();
}

/**
 * 富返回离线程解析接口：一步返回 `pages`、`blocks`（已展平）、`outlineIndex`、`metadata` 与 `hasReplacementChar`，
 * 并在 `onSegment` 回调中流式推送每段预处理块，避免主线程二次 `flattenMineruPages`。
 */
export function parseMineruPayloadOffThread(
  payload: string | Uint8Array | unknown,
  options?: ParseMineruOffThreadOptions,
): Promise<ParseMineruResult> {
  const current = getWorker();
  if (!current) {
    return Promise.resolve(parseSynchronously(payload, options));
  }

  const isBytes = payload instanceof Uint8Array;
  const jsonText = isBytes
    ? undefined
    : (typeof payload === 'string' ? payload : JSON.stringify(payload ?? ''));

  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    pending.set(id, {
      pages: [],
      blocks: [],
      sawWorkerBlocks: false,
      hasReplacementChar: false,
      options,
      resolve,
      reject,
    });
    try {
      if (isBytes) {
        const message = { id, jsonBytes: payload, sourcePath: options?.sourcePath };
        const canTransfer =
          options?.transferBytes === true
          && payload.byteOffset === 0
          && payload.byteLength === payload.buffer.byteLength;
        if (canTransfer) {
          current.postMessage(message, [payload.buffer]);
        } else {
          current.postMessage(message);
        }
      } else {
        current.postMessage({ id, jsonText, sourcePath: options?.sourcePath });
      }
    } catch (error) {
      pending.delete(id);
      resolve(parseSynchronously(payload, options));
      void error;
    }
  });
}

export function parseMineruPagesOffThread(
  payload: string | Uint8Array | unknown,
  options?: ParseMineruOffThreadOptions,
): Promise<MineruPage[]> {
  return parseMineruPayloadOffThread(payload, options).then((result) => result.pages);
}

export function parseMineruDocumentOffThread(
  payload: string | Uint8Array | unknown,
  options?: ParseMineruOffThreadOptions,
): Promise<ParseMineruResult> {
  return parseMineruPayloadOffThread(payload, options);
}
