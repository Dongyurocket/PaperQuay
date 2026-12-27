import type { PdfSource } from '../../types/reader';
import type { PdfHealthProbeMainResult } from '../../services/desktop.ts';
import { buildPdfJsDataDocumentInit } from '../../utils/pdfJsCompatibility.ts';
import type { PDFDocumentProxy } from 'pdfjs-dist';

export type PdfTextHealthReason =
  | 'low-text-density'
  | 'fffd-corrupted'
  | 'exotic-cmap'
  | 'pua-heavy';

export interface PdfTextHealthReport {
  sampledPages: number;
  sampleText: string;
  avgCharsPerPage: number;
  fffdCount: number;
  fffdRate: number;
  puaCount: number;
  puaRate: number;
  exoticCmapCount: number;
  mathAlphaCount: number;
  recommendedOcr: boolean;
  reasons: PdfTextHealthReason[];
}

export function selectProbePageIndices(numPages: number): number[] {
  if (!Number.isFinite(numPages) || numPages <= 0) return [];
  const count = Math.floor(numPages);
  if (count <= 5) return Array.from({ length: count }, (_, index) => index);
  return [...new Set([
    0,
    1,
    Math.floor(count * 0.35),
    Math.floor(count * 0.65),
    count - 2,
  ].map((index) => Math.max(0, Math.min(count - 1, index))))].sort((left, right) => left - right);
}

function countMatches(text: string, expression: RegExp): number {
  return [...text.matchAll(expression)].length;
}

export function evaluatePdfTextHealth(pageTexts: string[]): PdfTextHealthReport {
  const pages = Array.isArray(pageTexts) ? pageTexts : [];
  const joinedText = pages.join('\n');
  const nonWhitespaceChars = [...joinedText.replace(/\s/gu, '')].length;
  const latinCjkCount = countMatches(joinedText, /[A-Za-z\u4e00-\u9fff]/gu);
  const letterCount = countMatches(joinedText, /[\p{L}\p{N}]/gu);
  const predominantlyLatinOrCjk = letterCount > 0 && latinCjkCount / letterCount >= 0.7;
  const fffdCount = countMatches(joinedText, /\uFFFD/gu);
  const puaCount = countMatches(joinedText, /[\uE000-\uF8FF]/gu);
  const exoticCmapCount = predominantlyLatinOrCjk
    // eslint-disable-next-line no-misleading-character-class -- Indic combining marks are counted as independent corrupted PDF glyphs.
    ? countMatches(joinedText, /[\u0D80-\u0DFF\u0900-\u0D7F\u1200-\u137F]/gu)
    : 0;
  const reasons: PdfTextHealthReason[] = [];
  const avgCharsPerPage = nonWhitespaceChars / Math.max(pages.length, 1);
  const fffdRate = fffdCount / Math.max(nonWhitespaceChars, 1);
  const puaRate = puaCount / Math.max(nonWhitespaceChars, 1);

  if (avgCharsPerPage < 40) reasons.push('low-text-density');
  if (fffdCount >= 3 || fffdRate >= 0.0005) reasons.push('fffd-corrupted');
  if (exoticCmapCount >= 3) reasons.push('exotic-cmap');
  if (puaRate >= 0.003) reasons.push('pua-heavy');

  return {
    sampledPages: pages.length,
    sampleText: joinedText.slice(0, 4000),
    avgCharsPerPage,
    fffdCount,
    fffdRate,
    puaCount,
    puaRate,
    exoticCmapCount,
    mathAlphaCount: countMatches(joinedText, /[\u{1D400}-\u{1D7FF}]/gu),
    recommendedOcr: reasons.length > 0,
    reasons,
  };
}

export function evaluateMainHealthProbe(
  probe: PdfHealthProbeMainResult,
): PdfTextHealthReport {
  const pages = Array.isArray(probe?.pages) ? probe.pages : [];
  const pageTexts = pages.map((page) => (typeof page?.textPreview === 'string' ? page.textPreview : ''));
  const report = evaluatePdfTextHealth(pageTexts);
  const avgCharsPerPage = pages.length > 0 && Number.isFinite(probe.avgCharsPerPage)
    ? Math.max(report.avgCharsPerPage, probe.avgCharsPerPage)
    : report.avgCharsPerPage;
  const reasons = avgCharsPerPage >= 40
    ? report.reasons.filter((reason) => reason !== 'low-text-density')
    : report.reasons;

  return {
    ...report,
    sampledPages: Number.isFinite(probe.sampledPages) ? probe.sampledPages : report.sampledPages,
    avgCharsPerPage,
    recommendedOcr: reasons.length > 0,
    reasons,
  };
}

export async function probePdfForMineruParse(
  pdfPathOrSource: string | PdfSource | Uint8Array | null | undefined,
): Promise<PdfTextHealthReport | null> {
  if (!pdfPathOrSource) return null;

  let pdfDocument: PDFDocumentProxy | null = null;
  try {
    const localPath = typeof pdfPathOrSource === 'string'
      ? pdfPathOrSource
      : !(pdfPathOrSource instanceof Uint8Array) && pdfPathOrSource?.kind === 'local-path'
        ? pdfPathOrSource.path
        : '';

    // 桌面端本地 PDF 直接走主进程流式采样（最高 512 MiB），绕开 64 MiB base64 IPC 上限。
    if (localPath) {
      const { isDesktopBridgeAvailable, probePdfHealthMain } = await import('../../services/desktop.ts');
      if (isDesktopBridgeAvailable()) {
        try {
          const mainProbe = await probePdfHealthMain(localPath, 5);
          return evaluateMainHealthProbe(mainProbe);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error ?? '');
          if (!/Unsupported Electron command/i.test(message)) {
            return null;
          }
          // 仅当旧测试桩未注册 pdf_health_probe 时回退到二进制路径。
        }
      }
    }

    const source = typeof pdfPathOrSource === 'string'
      ? { kind: 'local-path' as const, path: pdfPathOrSource }
      : pdfPathOrSource;

    let bytes: Uint8Array | null;
    if (pdfPathOrSource instanceof Uint8Array) {
      bytes = new Uint8Array(pdfPathOrSource);
    } else {
      const { loadPdfBinary } = await import('../../services/desktop.ts');
      bytes = await loadPdfBinary(source as PdfSource);
    }
    if (!bytes?.length) return null;

    const { pdfjs } = await import('react-pdf');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.min.mjs',
      import.meta.url,
    ).toString();
    const loadedDocument = await pdfjs.getDocument(
      buildPdfJsDataDocumentInit(new Uint8Array(bytes)) as Parameters<typeof pdfjs.getDocument>[0],
    ).promise;
    pdfDocument = loadedDocument;

    const pageTexts: string[] = [];
    for (const pageIndex of selectProbePageIndices(loadedDocument.numPages)) {
      const page = await loadedDocument.getPage(pageIndex + 1);
      const content = await page.getTextContent();
      pageTexts.push(content.items
        .map((item) => 'str' in item && typeof item.str === 'string' ? item.str : '')
        .filter(Boolean)
        .join(' '));
      page.cleanup?.();
    }
    return evaluatePdfTextHealth(pageTexts);
  } catch {
    return null;
  } finally {
    if (pdfDocument) await pdfDocument.destroy().catch(() => undefined);
  }
}
