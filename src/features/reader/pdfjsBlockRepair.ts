import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist';
import type { MineruPage } from '../../types/reader';
import { buildPdfJsDataDocumentInit } from '../../utils/pdfJsCompatibility';
import {
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
  normalizePdfJsTextItems,
  repairPageBlocksWithPdfItems,
} from '../../shared/pdfjsBlockRepairCore.cjs';
import { blockHasReplacementChar } from './mineruSegments.ts';

export const DEFAULT_PDFJS_REPAIR_PATCH_BATCH_SIZE = 50;

const NON_REPAIRABLE_DECORATION_TYPES = new Set([
  'page_header',
  'page_footer',
  'page_number',
  'page_footnote',
  'page_aside_text',
]);

export interface PdfjsRepairPatch {
  schemaVersion: 1;
  sourceSignature: string;
  pdfFingerprint: string;
  generatedAt: string;
  stats: {
    totalSlots: number;
    recoveredSlots: number;
    unrecoveredSlots: number;
    splitWordsFixed: number;
    fDropFixed: number;
  };
  blocks: Record<string, { origHash: string; spans: Record<string, string> }>;
}

export interface RepairMineruPagesOptions {
  pages: MineruPage[];
  pdfDocument?: PDFDocumentProxy;
  pdfBytes?: Uint8Array;
  sourceSignature: string;
  pdfFingerprint: string;
  priorityPageIndex?: number;
  perPageTimeoutMs?: number;
  /** 合并批量页数：每修满若干候选页最多回调一次 onPatchUpdate，默认 50 页以减少大文档高频整树刷新。 */
  patchUpdateBatchSize?: number;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
  onPatchUpdate?: (patch: PdfjsRepairPatch) => void | Promise<void>;
}

type PdfjsRepairPatchListener = (patch: PdfjsRepairPatch) => void;

const repairPatchListeners = new Set<PdfjsRepairPatchListener>();

export function subscribePdfjsRepairPatchApplied(
  listener: PdfjsRepairPatchListener,
): () => void {
  repairPatchListeners.add(listener);
  return () => {
    repairPatchListeners.delete(listener);
  };
}

function notifyPdfjsRepairPatchApplied(patch: PdfjsRepairPatch): void {
  for (const listener of [...repairPatchListeners]) {
    try {
      listener(patch);
    } catch {
      // Listener errors must never disrupt background PDF.js repair.
    }
  }
}

export function pageHasRepairableReplacement(page: MineruPage): boolean {
  for (let i = 0; i < page.length; i += 1) {
    const block = page[i];
    if (!block || NON_REPAIRABLE_DECORATION_TYPES.has(block.type)) {
      continue;
    }
    if (blockHasReplacementChar(block)) {
      return true;
    }
  }
  return false;
}

export function pagesHaveRepairableReplacement(pages: readonly MineruPage[]): boolean {
  for (let i = 0; i < pages.length; i += 1) {
    if (pageHasRepairableReplacement(pages[i])) {
      return true;
    }
  }
  return false;
}

export async function repairMineruPagesWithPdfJs(options: RepairMineruPagesOptions): Promise<PdfjsRepairPatch | null> {
  const candidates: number[] = [];
  for (let index = 0; index < options.pages.length; index += 1) {
    if (pageHasRepairableReplacement(options.pages[index])) {
      candidates.push(index);
    }
  }
  if (!candidates.length || options.signal?.aborted) return null;
  let document = options.pdfDocument;
  let ownsDocument = false;
  const blocks: PdfjsRepairPatch['blocks'] = {};
  const stats = { totalSlots: 0, recoveredSlots: 0, unrecoveredSlots: 0, splitWordsFixed: 0, fDropFixed: 0 };
  const batchSize = Math.max(
    1,
    Math.floor(options.patchUpdateBatchSize ?? DEFAULT_PDFJS_REPAIR_PATCH_BATCH_SIZE),
  );
  let lastFlushedBlockCount = 0;
  let lastNotifiedBlockCount = 0;
  try {
    if (!document) {
      if (!options.pdfBytes) return null;
      document = await getDocument(buildPdfJsDataDocumentInit(options.pdfBytes) as Parameters<typeof getDocument>[0]).promise;
      ownsDocument = true;
      if (options.signal?.aborted) return null;
    }
    const priority = options.priorityPageIndex ?? 0;
    candidates.sort((left, right) => Math.abs(left - priority) - Math.abs(right - priority));
    for (let offset = 0; offset < candidates.length; offset += 1) {
      if (options.signal?.aborted) break;
      const pageIndex = candidates[offset];
      const task = (async () => {
        const page = await document!.getPage(pageIndex + 1);
        try {
          const viewport = page.getViewport({ scale: 1 });
          const text = await page.getTextContent();
          return {
            items: normalizePdfJsTextItems(text.items, viewport.transform, viewport.width, viewport.height),
            pageSize: [viewport.width, viewport.height] as [number, number],
          };
        } finally {
          try {
            if (typeof page.cleanup === 'function') {
              page.cleanup();
            }
          } catch {
            // Ignore cleanup errors on cancelled or destroyed pages.
          }
        }
      })();
      void task.catch(() => undefined);

      const timeout = options.perPageTimeoutMs ?? 5000;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timer = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('PDF.js page repair timed out')), timeout);
      });
      void timer.catch(() => undefined);

      let onAbort: (() => void) | undefined;
      const racers: Array<Promise<{ items: ReturnType<typeof normalizePdfJsTextItems>; pageSize: [number, number] }>> = [task, timer];
      if (options.signal) {
        const abortPromise = new Promise<never>((_resolve, reject) => {
          if (options.signal!.aborted) {
            reject(new Error('PDF.js page repair aborted'));
            return;
          }
          onAbort = () => reject(new Error('PDF.js page repair aborted'));
          options.signal!.addEventListener('abort', onAbort, { once: true });
        });
        void abortPromise.catch(() => undefined);
        racers.push(abortPromise);
      }

      try {
        const pageData = await Promise.race(racers);
        if (options.signal?.aborted) break;
        const result = repairPageBlocksWithPdfItems(options.pages[pageIndex], pageData.items, { pageIndex, pageSize: pageData.pageSize });
        Object.assign(blocks, result.blocks);
        for (const key of Object.keys(stats) as Array<keyof typeof stats>) stats[key] += result.stats[key];
      } catch {
        // An individual page failure or abort leaves its original replacement characters intact.
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
      }

      if (options.signal?.aborted) break;
      options.onProgress?.(offset + 1, candidates.length);
      const currentBlockCount = Object.keys(blocks).length;
      if (
        options.onPatchUpdate
        && (offset + 1) % batchSize === 0
        && currentBlockCount > lastFlushedBlockCount
      ) {
        const partialPatch: PdfjsRepairPatch = {
          schemaVersion: PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
          sourceSignature: options.sourceSignature,
          pdfFingerprint: options.pdfFingerprint,
          generatedAt: new Date().toISOString(),
          stats: { ...stats },
          blocks: { ...blocks },
        };
        await options.onPatchUpdate(partialPatch);
        if (options.signal?.aborted) break;
        lastFlushedBlockCount = currentBlockCount;
        lastNotifiedBlockCount = currentBlockCount;
        notifyPdfjsRepairPatchApplied(partialPatch);
      }
    }
    const finalBlockCount = Object.keys(blocks).length;
    if (options.signal?.aborted || !finalBlockCount) return null;
    const patch: PdfjsRepairPatch = {
      schemaVersion: PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
      sourceSignature: options.sourceSignature,
      pdfFingerprint: options.pdfFingerprint,
      generatedAt: new Date().toISOString(),
      stats,
      blocks,
    };
    if (options.onPatchUpdate && finalBlockCount > lastFlushedBlockCount) {
      await options.onPatchUpdate(patch);
      if (options.signal?.aborted) return null;
    }
    if (finalBlockCount > lastNotifiedBlockCount) {
      notifyPdfjsRepairPatchApplied(patch);
    }
    return patch;
  } finally {
    if (ownsDocument && document) await document.destroy();
  }
}
