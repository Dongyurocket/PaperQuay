import type {
  PositionedMineruBlock,
  SummaryBlockInput,
} from '../types/reader';
import {
  buildRenderableBlocks,
  extractTextFromMineruBlock,
} from './mineru.ts';
import { buildPdfJsDataDocumentInit } from '../utils/pdfJsCompatibility.ts';
import { SUMMARY_PROMPT_VERSION } from '../shared/promptVersions.cjs';
import { dehyphenateLineBreaks } from '../shared/typographyNormalize.cjs';
export { resolveSummaryOutputLanguage } from './summaryLanguage.ts';
export { SUMMARY_PROMPT_VERSION };

export function normalizePdfPageText(text: string): string {
  return dehyphenateLineBreaks(text).replace(/\s+/g, ' ').trim();
}

interface PdfTextFragment {
  str?: string;
  hasEOL?: boolean;
  transform?: number[];
  width?: number;
  height?: number;
}

export function joinPdfTextItems(items: Array<PdfTextFragment | { type: string }>): string {
  let text = '';
  let previous: PdfTextFragment | undefined;
  for (const item of items) {
    if (!('str' in item) || typeof item.str !== 'string') continue;
    if (previous && !/\s$/.test(text) && !/^\s/.test(item.str)) {
      const left = previous.transform;
      const right = item.transform;
      const fontHeight = Math.max(
        previous.height || 0,
        Math.hypot(left?.[2] ?? 0, left?.[3] ?? 0),
        1,
      );
      const hasGeometry = left && right && Number.isFinite(left[4])
        && Number.isFinite(left[5]) && Number.isFinite(right[4])
        && Number.isFinite(right[5]) && Number.isFinite(previous.width);
      if (previous.hasEOL || (hasGeometry && (
        Math.abs(right[5] - left[5]) > fontHeight * 0.5
        || right[4] - (left[4] + previous.width!) > fontHeight * 0.18
      ))) {
        text += ' ';
      }
    }
    text += item.str;
    // Empty end-of-line items still delimit the preceding visible text.
    if (item.hasEOL) text += '\n';
    if (item.str) previous = item;
  }
  return text;
}

export function buildSummaryBlockInputs(
  blocks: PositionedMineruBlock[],
): SummaryBlockInput[] {
  return blocks
    .map((block) => ({
      blockId: block.blockId,
      blockType: block.type,
      pageIndex: block.pageIndex,
      text: extractTextFromMineruBlock(block),
    }))
    .filter((block) => block.text.trim().length > 0);
}

export function buildMineruMarkdownDocument(
  blocks: PositionedMineruBlock[],
  mineruPath?: string,
): string {
  return buildRenderableBlocks(blocks, mineruPath)
    .map((renderable) => renderable.markdown.trim())
    .filter(Boolean)
    .join('\n\n');
}

export async function extractPdfTextByPdfJs(
  pdfData: Uint8Array,
  maxPages?: number,
): Promise<string> {
  const { pdfjs } = await import('react-pdf');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url,
  ).toString();
  // pdf.js 可能会转移传入的 ArrayBuffer，这里始终复制一份，避免后续再次问答或摘要时原始数据被 detached。
  const safePdfData = new Uint8Array(pdfData);
  const loadingTask = pdfjs.getDocument(
    buildPdfJsDataDocumentInit(safePdfData) as Parameters<typeof pdfjs.getDocument>[0],
  );
  const pdfDocument = await loadingTask.promise;
  const pages: string[] = [];
  const limit =
    typeof maxPages === 'number' && Number.isFinite(maxPages) && maxPages > 0
      ? Math.min(Math.floor(maxPages), pdfDocument.numPages)
      : pdfDocument.numPages;

  try {
    for (let pageNumber = 1; pageNumber <= limit; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const pageText = normalizePdfPageText(
        joinPdfTextItems(textContent.items),
      );

      if (pageText) {
        pages.push(`# Page ${pageNumber}\n${pageText}`);
      }

      page.cleanup();
    }
  } finally {
    await pdfDocument.destroy();
  }

  return pages.join('\n\n');
}
