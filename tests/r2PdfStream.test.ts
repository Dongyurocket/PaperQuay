import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, PDFHexString, PDFName, PDFNumber, StandardFonts } from 'pdf-lib';

import {
  extractPdfOutline,
  extractPdfTextPages,
  isDesktopBridgeAvailable,
  probePdfHealthMain,
} from '../src/services/desktop.ts';
import {
  evaluateMainHealthProbe,
  probePdfForMineruParse,
} from '../src/features/reader/pdfHealthProbe.ts';

const require = createRequire(import.meta.url);
const {
  DEFAULT_MAX_PDF_STREAM_BYTES,
  DEFAULT_PDF_RANGE_CHUNK_SIZE,
  createFileHandleRangeTransport,
  createPdfMetadataCommands,
  resolvePdfOutlineTree,
  selectHealthProbePageNumbers,
} = require('../electron/backend/pdfMetadataCommands.cjs');
const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
const { RENDERER_ALLOWED_COMMANDS, isRendererCommandAllowed } = require('../electron/ipcAllowlist.cjs');
const {
  COMMAND_SCHEMAS,
  validateIpcArgs,
  validateIpcResult,
} = require('../electron/ipcCommandRegistry.cjs');

interface RangeEvent {
  begin: number;
  end: number;
  length: number;
}

function createCommandContext(options: {
  pdfStreamMaxBytes?: number;
  pdfRangeChunkSize?: number;
  onRangeRead?: (event: RangeEvent) => void;
} = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-r2-pdf-stream-'));
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
  };
  const approvedReadPaths = new Set<string>();
  const approvedWritePaths = new Set<string>();
  const store = {
    loadSettings: () => ({ storageDir: path.join(dataDir, 'paperquay-data') }),
    load: () => ({
      settings: { storageDir: path.join(dataDir, 'paperquay-data') },
      papers: [],
    }),
  };
  const pathPolicy = createPathPolicy({ appPaths, store, approvedReadPaths, approvedWritePaths });
  const commands = createPdfMetadataCommands({
    appPaths,
    store,
    approvedReadPaths,
    approvedWritePaths,
    pathPolicy,
    pdfStreamMaxBytes: options.pdfStreamMaxBytes,
    pdfRangeChunkSize: options.pdfRangeChunkSize,
    onRangeRead: options.onRangeRead,
  });

  return { dataDir, commands, pathPolicy, approvedReadPaths };
}

async function createMultiPagePdf(
  filePath: string,
  pageTexts: string[],
  options: { withOutline?: boolean; extraPaddingPerPage?: number } = {},
): Promise<void> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);

  for (let index = 0; index < pageTexts.length; index += 1) {
    const page = document.addPage([595, 842]);
    const text = pageTexts[index];
    if (text) {
      const lines = text.split('\n');
      lines.forEach((line, lineIndex) => {
        page.drawText(line, { x: 48, y: 780 - lineIndex * 18, size: 11, font });
      });
    }
    if (options.extraPaddingPerPage && options.extraPaddingPerPage > 0) {
      // Embed an uncompressed per-page stream so the PDF exceeds rangeChunkSize naturally.
      const stream = document.context.stream(new Uint8Array(options.extraPaddingPerPage).fill(0x41));
      const streamRef = document.context.register(stream);
      page.node.set(PDFName.of('PieceInfo'), document.context.obj({ Pad: streamRef }));
    }
  }

  if (options.withOutline && pageTexts.length >= 4) {
    const pages = document.getPages();
    const ctx = document.context;
    const outlinesRef = ctx.nextRef();
    const chapter1Ref = ctx.nextRef();
    const section11Ref = ctx.nextRef();
    const chapter2Ref = ctx.nextRef();

    ctx.assign(
      section11Ref,
      ctx.obj({
        Title: PDFHexString.fromText('1.1 Range Transport'),
        Parent: chapter1Ref,
        Dest: ctx.obj([pages[1].ref, PDFName.of('Fit')]),
      }),
    );

    ctx.assign(
      chapter1Ref,
      ctx.obj({
        Title: PDFHexString.fromText('Chapter 1 Introduction'),
        Parent: outlinesRef,
        First: section11Ref,
        Last: section11Ref,
        Count: PDFNumber.of(1),
        Next: chapter2Ref,
        Dest: ctx.obj([pages[0].ref, PDFName.of('Fit')]),
      }),
    );

    ctx.assign(
      chapter2Ref,
      ctx.obj({
        Title: PDFHexString.fromText('Chapter 2 Experiments'),
        Parent: outlinesRef,
        Prev: chapter1Ref,
        Dest: ctx.obj([pages[3].ref, PDFName.of('Fit')]),
      }),
    );

    ctx.assign(
      outlinesRef,
      ctx.obj({
        Type: PDFName.of('Outlines'),
        First: chapter1Ref,
        Last: chapter2Ref,
        Count: PDFNumber.of(3),
      }),
    );

    document.catalog.set(PDFName.of('Outlines'), outlinesRef);
  }

  const bytes = await document.save({ useObjectStreams: false });
  writeFileSync(filePath, Buffer.from(bytes));
}

test('pdf_extract_text_pages extracts normalized text via range transport and respects startPage/endPage/maxPages', async () => {
  const rangeEvents: RangeEvent[] = [];
  const { dataDir, commands } = createCommandContext({
    pdfRangeChunkSize: 4096,
    onRangeRead: (event) => rangeEvents.push(event),
  });
  const pdfPath = path.join(dataDir, 'textbook.pdf');

  try {
    await createMultiPagePdf(pdfPath, [
      'Chapter 1 Overview of multi-page streaming extraction.',
      'Page two discusses aero-\ndynamics and boundary layers.',
      'Page three covers numerical integration methods.',
      'Page four summarizes experimental findings.',
      'Page five contains concluding remarks.',
    ]);

    const full = await commands.pdf_extract_text_pages({ path: pdfPath });
    assert.equal(full.pageCount, 5);
    assert.equal(full.startPage, 1);
    assert.equal(full.endPage, 5);
    assert.equal(full.hasMore, false);
    assert.equal(full.pages.length, 5);
    assert.match(full.pages[0].text, /Chapter 1 Overview/);
    assert.match(full.pages[1].text, /aerodynamics/);
    assert.equal(full.pages[0].charCount, full.pages[0].text.length);
    assert.ok(rangeEvents.length > 0, 'expected PDFDataRangeTransport to serve byte ranges');
    assert.equal(validateIpcResult('pdf_extract_text_pages', full), true);

    const slice = await commands.pdf_extract_text_pages({
      path: pdfPath,
      startPage: 2,
      endPage: 5,
      maxPages: 2,
    });
    assert.equal(slice.pageCount, 5);
    assert.equal(slice.startPage, 2);
    assert.equal(slice.endPage, 3);
    assert.equal(slice.hasMore, true);
    assert.deepEqual(
      slice.pages.map((p: { pageNumber: number }) => p.pageNumber),
      [2, 3],
    );

    const tail = await commands.pdf_extract_text_pages({
      path: pdfPath,
      startPage: 4,
      endPage: 20,
    });
    assert.equal(tail.startPage, 4);
    assert.equal(tail.endPage, 5);
    assert.equal(tail.hasMore, false);
    assert.deepEqual(
      tail.pages.map((p: { pageNumber: number }) => p.pageNumber),
      [4, 5],
    );

    const pastEnd = await commands.pdf_extract_text_pages({
      path: pdfPath,
      startPage: 10,
    });
    assert.equal(pastEnd.pageCount, 5);
    assert.equal(pastEnd.hasMore, false);
    assert.deepEqual(pastEnd.pages, []);

    const invertedRange = await commands.pdf_extract_text_pages({
      path: pdfPath,
      startPage: 4,
      endPage: 2,
    });
    assert.equal(invertedRange.hasMore, false);
    assert.deepEqual(invertedRange.pages, []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('range transport reads bounded chunks and supports files above the 64 MiB base64 IPC cap up to 512 MiB', async () => {
  assert.equal(DEFAULT_MAX_PDF_STREAM_BYTES, 512 * 1024 * 1024);
  assert.equal(DEFAULT_PDF_RANGE_CHUNK_SIZE, 64 * 1024);
  assert.ok(DEFAULT_MAX_PDF_STREAM_BYTES > 64 * 1024 * 1024);

  // Unit test FileHandleRangeTransport with a mock >64 MiB (128 MiB) file handle.
  const simulatedLargeSize = 128 * 1024 * 1024;
  const mockReadCalls: Array<{ length: number; position: number }> = [];
  const mockFileHandle = {
    async read(buffer: Uint8Array, offset: number, length: number, position: number) {
      mockReadCalls.push({ length, position });
      const actual = Math.min(length, Math.max(0, simulatedLargeSize - position));
      for (let i = 0; i < actual; i += 1) {
        buffer[offset + i] = (position + i) & 0xff;
      }
      return { bytesRead: actual, buffer };
    },
  };

  class FakeBaseTransport {
    length: number;
    initialData: Uint8Array | null;
    listeners: Array<(begin: number, chunk: Uint8Array) => void> = [];
    constructor(length: number, initialData: Uint8Array | null) {
      this.length = length;
      this.initialData = initialData;
    }
    addRangeListener(fn: (begin: number, chunk: Uint8Array) => void) {
      this.listeners.push(fn);
    }
    onDataRange(begin: number, chunk: Uint8Array) {
      for (const listener of this.listeners) listener(begin, chunk);
    }
  }

  const received: Array<{ begin: number; byteLength: number }> = [];
  const transport = createFileHandleRangeTransport(
    { PDFDataRangeTransport: FakeBaseTransport },
    mockFileHandle,
    simulatedLargeSize,
    { chunkSize: 64 * 1024 },
  );
  transport.addRangeListener((begin: number, chunk: Uint8Array) => {
    received.push({ begin, byteLength: chunk.byteLength });
  });

  // Request a range near the end of a 128 MiB file (well beyond 64 MiB).
  const tailStart = 100 * 1024 * 1024;
  const tailEnd = tailStart + 128 * 1024;
  transport.requestDataRange(tailStart, tailEnd);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(received.length, 1);
  assert.equal(received[0].begin, tailStart);
  assert.equal(received[0].byteLength, 128 * 1024);
  assert.equal(mockReadCalls.length, 2, '128 KiB range should be read in two 64 KiB bounded slices');
  assert.ok(mockReadCalls.every((call) => call.length <= 64 * 1024));
  assert.equal(transport.getStats().bytesRead, 128 * 1024);
  await transport.drainPendingReads();

  // Also verify on a real multi-page PDF with per-page padding that chunked range reads are bounded.
  const rangeEvents: RangeEvent[] = [];
  const { dataDir, commands } = createCommandContext({
    pdfRangeChunkSize: 8192,
    onRangeRead: (event) => rangeEvents.push(event),
  });
  const pdfPath = path.join(dataDir, 'chunked.pdf');
  try {
    await createMultiPagePdf(
      pdfPath,
      Array.from({ length: 8 }, (_, index) => `Page ${index + 1} detailed technical content for range verification.`),
      { extraPaddingPerPage: 24_000 },
    );
    const fileSize = statSync(pdfPath).size;
    assert.ok(fileSize > 16_384);

    const result = await commands.pdf_extract_text_pages({ path: pdfPath, startPage: 1, maxPages: 1 });
    assert.equal(result.pageCount, 8);
    assert.equal(result.pages.length, 1);
    const totalBytesRead = rangeEvents.reduce((sum, event) => sum + event.length, 0);
    assert.ok(rangeEvents.length >= 2, `expected multiple range requests, got ${rangeEvents.length}`);
    // pdf.js may coalesce the final partial remainder into the last rangeChunkSize chunk (<= 2 * chunkSize).
    assert.ok(
      rangeEvents.every((event) => event.length <= 8192 * 2),
      'every range read must stay bounded relative to the configured chunk size',
    );
    assert.ok(
      totalBytesRead < fileSize,
      `selective range read should read less than full file (${totalBytesRead}B vs ${fileSize}B)`,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pdf_extract_outline extracts empty and nested outlines and gracefully handles broken destinations', async () => {
  const { dataDir, commands } = createCommandContext();
  const emptyOutlinePdf = path.join(dataDir, 'no-outline.pdf');
  const nestedOutlinePdf = path.join(dataDir, 'with-outline.pdf');

  try {
    await createMultiPagePdf(emptyOutlinePdf, ['Page 1', 'Page 2'], { withOutline: false });
    const emptyResult = await commands.pdf_extract_outline({ path: emptyOutlinePdf });
    assert.equal(emptyResult.pageCount, 2);
    assert.deepEqual(emptyResult.outline, []);
    assert.equal(validateIpcResult('pdf_extract_outline', emptyResult), true);

    await createMultiPagePdf(
      nestedOutlinePdf,
      ['Page 1 Intro', 'Page 2 Transport', 'Page 3 Middle', 'Page 4 Experiments'],
      { withOutline: true },
    );
    const nestedResult = await commands.pdf_extract_outline({ path: nestedOutlinePdf });
    assert.equal(nestedResult.pageCount, 4);
    assert.equal(nestedResult.outline.length, 2);
    assert.equal(nestedResult.outline[0].title, 'Chapter 1 Introduction');
    assert.equal(nestedResult.outline[0].pageNumber, 1);
    assert.equal(nestedResult.outline[0].items.length, 1);
    assert.equal(nestedResult.outline[0].items[0].title, '1.1 Range Transport');
    assert.equal(nestedResult.outline[0].items[0].pageNumber, 2);
    assert.equal(nestedResult.outline[1].title, 'Chapter 2 Experiments');
    assert.equal(nestedResult.outline[1].pageNumber, 4);
    assert.equal(validateIpcResult('pdf_extract_outline', nestedResult), true);

    // Direct unit check on resolvePdfOutlineTree with broken/missing/named destinations.
    const fakePdfDoc = {
      numPages: 10,
      async getDestination(name: string) {
        if (name === 'good-named') return [{ num: 10, gen: 0 }, { name: 'Fit' }];
        if (name === 'broken-named') throw new Error('missing destination');
        return null;
      },
      async getPageIndex(ref: { num: number; gen: number }) {
        if (ref.num === 10) return 4;
        if (ref.num === 99) throw new Error('invalid page ref');
        return 0;
      },
    };
    const resolved = await resolvePdfOutlineTree(fakePdfDoc, [
      {
        title: '  Named   Destination  ',
        dest: 'good-named',
        items: [
          { title: 'Broken Ref', dest: [{ num: 99, gen: 0 }], items: [] },
          { title: 'Broken Named', dest: 'broken-named', items: [] },
          { title: 'Missing Dest', dest: null, items: [] },
          { title: 'Numeric Page Index', dest: [7], items: [] },
          { title: 'Out Of Range Page Index', dest: [42], items: [] },
        ],
      },
    ]);
    assert.deepEqual(resolved, [
      {
        title: 'Named Destination',
        pageNumber: 5,
        items: [
          { title: 'Broken Ref', pageNumber: null, items: [] },
          { title: 'Broken Named', pageNumber: null, items: [] },
          { title: 'Missing Dest', pageNumber: null, items: [] },
          { title: 'Numeric Page Index', pageNumber: 8, items: [] },
          { title: 'Out Of Range Page Index', pageNumber: null, items: [] },
        ],
      },
    ]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pdf_health_probe samples pages accurately and probePdfForMineruParse routes local desktop paths via main process', async () => {
  assert.deepEqual(selectHealthProbePageNumbers(100, 5), [1, 2, 36, 66, 99]);
  assert.deepEqual(selectHealthProbePageNumbers(10, 1), [1]);
  assert.deepEqual(selectHealthProbePageNumbers(4, 20), [1, 2, 3, 4]);

  const { dataDir, commands } = createCommandContext();
  const healthyPdf = path.join(dataDir, 'healthy.pdf');
  const emptyPdf = path.join(dataDir, 'scanned-empty.pdf');
  const previousWindow = (globalThis as any).window;

  try {
    const richParagraph = 'Aerodynamic boundary layer analysis and rotor thrust performance measurements remain clearly readable across every page.';
    await createMultiPagePdf(
      healthyPdf,
      Array.from({ length: 12 }, (_, index) => `Page ${index + 1}: ${richParagraph}`),
    );
    await createMultiPagePdf(emptyPdf, ['', '', '']);

    const probe = await commands.pdf_health_probe({ path: healthyPdf, samplePages: 5 });
    assert.equal(probe.pageCount, 12);
    assert.equal(probe.sampledPages, 5);
    assert.equal(probe.emptySampledPages, 0);
    assert.ok(probe.totalSampledChars > 200);
    assert.ok(probe.avgCharsPerPage >= 40);
    assert.equal(probe.fileSizeBytes, statSync(healthyPdf).size);
    assert.equal(probe.pages.length, 5);
    assert.equal(validateIpcResult('pdf_health_probe', probe), true);

    const emptyProbe = await commands.pdf_health_probe({ path: emptyPdf, samplePages: 5 });
    assert.equal(emptyProbe.pageCount, 3);
    assert.equal(emptyProbe.sampledPages, 3);
    assert.equal(emptyProbe.emptySampledPages, 3);
    assert.equal(emptyProbe.totalSampledChars, 0);
    assert.equal(emptyProbe.avgCharsPerPage, 0);

    // Wire Electron desktop bridge mock: verify probePdfForMineruParse calls pdf_health_probe,
    // NEVER read_binary_file_base64!
    const invokedCommands: Array<{ command: string; args: unknown }> = [];
    (globalThis as any).window = {
      paperquay: {
        invoke: async (command: string, args: Record<string, unknown>) => {
          invokedCommands.push({ command, args });
          if (command === 'pdf_health_probe') {
            return commands.pdf_health_probe(args);
          }
          if (command === 'pdf_extract_text_pages') {
            return commands.pdf_extract_text_pages(args);
          }
          if (command === 'pdf_extract_outline') {
            return commands.pdf_extract_outline(args);
          }
          throw new Error(`Unexpected IPC command: ${command}`);
        },
      },
    };

    assert.equal(isDesktopBridgeAvailable(), true);
    const healthyReport = await probePdfForMineruParse(healthyPdf);
    assert.ok(healthyReport);
    assert.equal(healthyReport.recommendedOcr, false);
    assert.equal(healthyReport.sampledPages, 5);
    assert.ok(healthyReport.avgCharsPerPage >= 40);
    assert.deepEqual(
      invokedCommands.map((c) => c.command),
      ['pdf_health_probe'],
      'local path must route directly through pdf_health_probe without calling read_binary_file_base64',
    );

    const emptyReport = await probePdfForMineruParse({ kind: 'local-path', path: emptyPdf });
    assert.ok(emptyReport);
    assert.equal(emptyReport.recommendedOcr, true);
    assert.ok(emptyReport.reasons.includes('low-text-density'));

    // Also test desktop.ts wrappers for extractPdfTextPages, extractPdfOutline, probePdfHealthMain.
    const textResult = await extractPdfTextPages(healthyPdf, { startPage: 1, maxPages: 2 });
    assert.equal(textResult.pages.length, 2);
    assert.equal(textResult.hasMore, true);

    const outlineResult = await extractPdfOutline(healthyPdf);
    assert.equal(outlineResult.pageCount, 12);
    assert.deepEqual(outlineResult.outline, []);

    const mainProbeResult = await probePdfHealthMain(healthyPdf, 3);
    assert.equal(mainProbeResult.sampledPages, 3);

    // evaluateMainHealthProbe handles corrupted glyph previews from main process.
    const corruptedReport = evaluateMainHealthProbe({
      pageCount: 10,
      sampledPages: 1,
      totalSampledChars: 120,
      avgCharsPerPage: 120,
      emptySampledPages: 0,
      fileSizeBytes: 90 * 1024 * 1024,
      pages: [{ pageNumber: 1, charCount: 120, textPreview: `${'Readable text '.repeat(8)}\uFFFD\uFFFD\uFFFD` }],
    });
    assert.equal(corruptedReport.recommendedOcr, true);
    assert.ok(corruptedReport.reasons.includes('fffd-corrupted'));

    // Non-desktop environment gracefully rejects desktop wrappers and returns null for local path probe.
    delete (globalThis as any).window;
    assert.equal(isDesktopBridgeAvailable(), false);
    await assert.rejects(() => extractPdfTextPages(healthyPdf), /Electron bridge is not available/i);
    await assert.rejects(() => extractPdfOutline(healthyPdf), /Electron bridge is not available/i);
    await assert.rejects(() => probePdfHealthMain(healthyPdf), /Electron bridge is not available/i);
    assert.equal(await probePdfForMineruParse(healthyPdf), null);
  } finally {
    if (previousWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = previousWindow;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('streaming PDF commands enforce pathPolicy authorization, extension, missing file, and size limits', async () => {
  const { dataDir, commands } = createCommandContext({ pdfStreamMaxBytes: 256 });
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'paperquay-r2-pdf-outside-'));
  const outsidePdf = path.join(outsideDir, 'secret.pdf');
  const insidePdf = path.join(dataDir, 'oversized.pdf');
  const emptyFile = path.join(dataDir, 'empty.pdf');
  const nonPdf = path.join(dataDir, 'notes.txt');
  const missingPdf = path.join(dataDir, 'missing.pdf');

  try {
    await createMultiPagePdf(outsidePdf, ['Secret']);
    await createMultiPagePdf(insidePdf, ['Oversized test PDF']);
    writeFileSync(emptyFile, Buffer.alloc(0));
    writeFileSync(nonPdf, 'hello');

    for (const cmd of [
      () => commands.pdf_extract_text_pages({ path: outsidePdf }),
      () => commands.pdf_extract_outline({ path: outsidePdf }),
      () => commands.pdf_health_probe({ path: outsidePdf }),
    ]) {
      await assert.rejects(cmd, /not allowed|Reading this path/i);
    }

    await assert.rejects(() => commands.pdf_extract_text_pages({ path: '\\\\server\\share\\a.pdf' }), /not allowed/i);
    await assert.rejects(() => commands.pdf_extract_outline({ path: '\\\\?\\C:\\a.pdf' }), /not allowed/i);
    await assert.rejects(() => commands.pdf_health_probe({ path: '' }), /empty/i);
    await assert.rejects(() => commands.pdf_extract_text_pages({ path: nonPdf }), /\.pdf/i);
    await assert.rejects(() => commands.pdf_extract_outline({ path: missingPdf }), /not found/i);
    await assert.rejects(() => commands.pdf_health_probe({ path: emptyFile }), /empty/i);
    await assert.rejects(() => commands.pdf_extract_text_pages({ path: insidePdf }), /too large/i);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('new streaming PDF commands are allowlisted and have strict IPC args schemas', () => {
  for (const command of ['pdf_extract_text_pages', 'pdf_extract_outline', 'pdf_health_probe']) {
    assert.equal(isRendererCommandAllowed(command), true, `${command} must be allowlisted`);
    assert.equal(RENDERER_ALLOWED_COMMANDS.has(command), true);
    assert.ok(COMMAND_SCHEMAS[command]?.args, `${command} must declare args schema`);
    assert.ok(COMMAND_SCHEMAS[command]?.result, `${command} must declare result schema`);
  }

  assert.equal(validateIpcArgs('pdf_extract_text_pages', { path: 'C:\\a.pdf' }), true);
  assert.equal(
    validateIpcArgs('pdf_extract_text_pages', { path: 'C:\\a.pdf', startPage: 1, endPage: 10, maxPages: 5 }),
    true,
  );
  assert.throws(() => validateIpcArgs('pdf_extract_text_pages', {}), /args\.path: required/);
  assert.throws(() => validateIpcArgs('pdf_extract_text_pages', { path: 'C:\\a.pdf', startPage: 0 }), /minimum|>= 1/);
  assert.throws(() => validateIpcArgs('pdf_extract_text_pages', { path: 'C:\\a.pdf', extra: true }), /unexpected property/);

  assert.equal(validateIpcArgs('pdf_extract_outline', { path: 'C:\\a.pdf' }), true);
  assert.throws(() => validateIpcArgs('pdf_extract_outline', {}), /args\.path: required/);
  assert.throws(() => validateIpcArgs('pdf_extract_outline', { path: 'C:\\a.pdf', depth: 2 }), /unexpected property/);

  assert.equal(validateIpcArgs('pdf_health_probe', { path: 'C:\\a.pdf' }), true);
  assert.equal(validateIpcArgs('pdf_health_probe', { path: 'C:\\a.pdf', samplePages: 20 }), true);
  assert.throws(() => validateIpcArgs('pdf_health_probe', { path: 'C:\\a.pdf', samplePages: 0 }), />= 1/);
  assert.throws(() => validateIpcArgs('pdf_health_probe', { path: 'C:\\a.pdf', samplePages: 21 }), /<= 20/);
  assert.throws(() => validateIpcArgs('pdf_health_probe', { path: 'C:\\a.pdf', extra: 1 }), /unexpected property/);
});
