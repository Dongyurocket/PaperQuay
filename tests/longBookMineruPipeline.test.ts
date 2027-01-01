import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

import {
  blockHasReplacementChar,
  containsReplacementCharDeep,
  splitMineruPagesIntoParts,
  type MineruOutlineIndexItem,
} from '../src/features/reader/mineruSegments.ts';
import {
  parseMineruDocumentOffThread,
  parseMineruPagesOffThread,
  parseMineruPayloadOffThread,
  resetMineruParseWorkerForTests,
  type MineruSegmentProgress,
} from '../src/features/reader/mineruParseWorker.ts';
import { loadSavedMineruPages } from '../src/features/reader/documentReaderCache.ts';
import { parseMineruMarkdownPages } from '../src/services/mineru.ts';
import type { MineruPage, PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';
import { repairMineruCacheImages } from '../electron/backend/mineruCacheCommands.cjs';
import { createFileCommands } from '../electron/backend/fileCommands.cjs';

async function loadReaderLibraryPreviewWithMockDesktop(desktopMockCode: string) {
  const desktopMockUrl = `data:text/javascript;base64,${Buffer.from(desktopMockCode).toString('base64')}`;
  const noopModuleUrl = `data:text/javascript;base64,${Buffer.from(`
    export const applyCachedPdfjsRepairPatch = async (_p, pages) => ({ pages, patched: false });
    export const buildMineruMarkdownDocument = () => '';
    export const buildSummaryBlockInputs = () => [];
    export const extractPdfTextByPdfJs = async () => '';
    export const SUMMARY_PROMPT_VERSION = 'v1';
    export const resolveSummaryOutputLanguage = () => 'en';
    export const buildLegacyPaperSummarySourceKeys = () => [];
    export const buildPaperSummarySourceKey = () => '';
    export const computeMineruBlocksContentSignature = () => '';
    export const writeTranslationCache = async () => {};
  `).toString('base64')}`;

  const previewUrl = new URL('../src/features/reader/readerLibraryPreview.ts', import.meta.url);
  const stripped = stripTypeScriptTypes(await readFile(previewUrl, 'utf8'))
    .replace("'../../services/desktop'", JSON.stringify(desktopMockUrl))
    .replace("'./pdfjsRepairPatch'", JSON.stringify(noopModuleUrl))
    .replace("'../../services/summarySource'", JSON.stringify(noopModuleUrl))
    .replace("'../../services/summaryLanguage'", JSON.stringify(noopModuleUrl))
    .replace("'../../services/mineru'", JSON.stringify(new URL('../src/services/mineru.ts', import.meta.url).href))
    .replace("'../../utils/text'", JSON.stringify(new URL('../src/utils/text.ts', import.meta.url).href))
    .replace("'../../utils/mineruCache'", JSON.stringify(new URL('../src/utils/mineruCache.ts', import.meta.url).href))
    .replace("'./readerShared'", JSON.stringify(noopModuleUrl))
    .replace("'./documentReaderSummarySource'", JSON.stringify(noopModuleUrl))
    .replace("'./readerTranslationCache'", JSON.stringify(noopModuleUrl));

  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(stripped).toString('base64')}`,
  ) as typeof import('../src/features/reader/readerLibraryPreview.ts');
  const desktopMock = await import(desktopMockUrl);
  return { mod, desktopMock };
}

async function loadMineruOcrFallbackWithMockDesktop(desktopMockCode: string) {
  const desktopMockUrl = `data:text/javascript;base64,${Buffer.from(desktopMockCode).toString('base64')}`;
  const fallbackUrl = new URL('../src/features/reader/mineruOcrFallback.ts', import.meta.url);
  const source = stripTypeScriptTypes(await readFile(fallbackUrl, 'utf8'))
    .replace("'../../services/desktop'", JSON.stringify(desktopMockUrl))
    .replace("'../../services/mineru'", JSON.stringify(new URL('../src/services/mineru.ts', import.meta.url).href))
    .replace("'../../shared/typographyNormalize.cjs'", JSON.stringify(new URL('../src/shared/typographyNormalize.cjs', import.meta.url).href))
    .replace("'./mineruParseWorker.ts'", JSON.stringify(new URL('../src/features/reader/mineruParseWorker.ts', import.meta.url).href));

  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`,
  ) as typeof import('../src/features/reader/mineruOcrFallback.ts');
  const desktopMock = await import(desktopMockUrl);
  return { mod, desktopMock };
}

function makeItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    itemKey: overrides.itemKey ?? 'long-book-1',
    title: overrides.title ?? 'Fundamentals of Aerodynamics',
    creators: overrides.creators ?? 'John D. Anderson Jr.',
    year: overrides.year ?? '2017',
    itemType: overrides.itemType ?? 'book',
    source: overrides.source ?? 'native-library',
    workspaceId: overrides.workspaceId ?? 'workspace-long-1',
    groupKey: overrides.groupKey ?? 'group-1',
    localPdfPath: overrides.localPdfPath ?? 'D:/library/aero.pdf',
    ...overrides,
  };
}

function makePages(pageCount: number, blocksPerPage: number, corruptPageIndex = -1): MineruPage[] {
  const pages: MineruPage[] = [];
  for (let p = 0; p < pageCount; p += 1) {
    const page: MineruPage = [];
    if (p % 10 === 0) {
      page.push({
        type: 'title',
        content: {
          title_content: [{ type: 'text', content: `Chapter ${p / 10 + 1}` }],
          level: 1,
        },
      });
    }
    for (let b = 0; b < blocksPerPage; b += 1) {
      const text =
        p === corruptPageIndex && b === 0
          ? `Corrupted glyph \uFFFD on page ${p + 1}`
          : `Body paragraph ${b + 1} on page ${p + 1}`;
      page.push({
        type: 'paragraph',
        content: {
          paragraph_content: [{ type: 'text', content: text }],
        },
      });
    }
    pages.push(page);
  }
  return pages;
}

// ---------------------------------------------------------------------------
// B1-7: hasExistingMineruOutput uses batched stat (size > 0), never full read
// ---------------------------------------------------------------------------

test('B1-7: hasExistingMineruOutput probes candidates in one batch without reading file text', async () => {
  const { mod } = await loadReaderLibraryPreviewWithMockDesktop(`
    export async function localPathsExist(paths) { return paths.map(() => false); }
    export async function readLocalTextFileIfExists() { throw new Error('must not read file'); }
    export async function readLocalBinaryFile() { return new Uint8Array(); }
    export async function readMineruRepairPatch() { return null; }
    export async function writeLocalTextFile() {}
  `);
  const batchCalls: string[][] = [];
  const item = makeItem();

  const hit = await mod.hasExistingMineruOutput(item, {
    autoLoadSiblingJson: true,
    mineruCacheDir: 'D:/cache',
    pathsExist: async (paths) => {
      batchCalls.push(paths);
      return paths.map((p) => p.endsWith('content_list_v2.json'));
    },
  });

  assert.equal(hit, true);
  assert.equal(batchCalls.length, 1, 'must probe all candidate paths in a single batch call');
  assert.ok(batchCalls[0].length >= 2);
  assert.equal(
    new Set(batchCalls[0]).size,
    batchCalls[0].length,
    'candidate paths must be deduplicated before probing',
  );

  const miss = await mod.hasExistingMineruOutput(item, {
    autoLoadSiblingJson: false,
    mineruCacheDir: 'D:/cache',
    pathsExist: async (paths) => paths.map(() => false),
  });
  assert.equal(miss, false);

  // Browser / non-desktop fallback: throwing or missing desktop bridge returns false safely.
  const fallbackOnError = await mod.hasExistingMineruOutput(item, {
    autoLoadSiblingJson: false,
    mineruCacheDir: 'D:/cache',
    pathsExist: async () => {
      throw new Error('PaperQuay Electron bridge is not available');
    },
  });
  assert.equal(fallbackOnError, false);
});

test('B1-7: hasExistingMineruOutput never calls readLocalTextFileIfExists and paths_exist enforces size > 0', async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-7-stat-'));
  try {
    const emptyFile = path.join(tempRoot, 'empty.json');
    const nonEmptyFile = path.join(tempRoot, 'content_list_v2.json');
    const subDir = path.join(tempRoot, 'subdir');
    await fsp.writeFile(emptyFile, '', 'utf8');
    await fsp.writeFile(nonEmptyFile, '[]', 'utf8');
    await fsp.mkdir(subDir);

    const fileCommands = createFileCommands({
      appPaths: {
        dataDir: tempRoot,
        configPath: path.join(tempRoot, 'config.json'),
        mineruCacheDir: tempRoot,
        remotePdfDownloadDir: tempRoot,
        screenshotDir: tempRoot,
      },
      pathPolicy: {
        isReadAllowed: () => true,
        isWriteAllowed: () => true,
        assertReadAllowed: () => {},
        assertWriteAllowed: () => {},
      },
    });

    const flags = await fileCommands.paths_exist({
      paths: [emptyFile, nonEmptyFile, subDir, path.join(tempRoot, 'missing.json')],
    });
    assert.deepEqual(flags, [false, true, false, false]);

    // Verify default desktop integration in readerLibraryPreview calls localPathsExist, not readLocalTextFileIfExists.
    const { mod: previewMod, desktopMock } = await loadReaderLibraryPreviewWithMockDesktop(`
      export const pathsExistCalls = [];
      export async function localPathsExist(paths) {
        pathsExistCalls.push(paths);
        return paths.map((_, idx) => idx === 0);
      }
      export async function readLocalTextFileIfExists() {
        throw new Error('readLocalTextFileIfExists MUST NOT be called by hasExistingMineruOutput');
      }
      export async function readLocalBinaryFile() { return new Uint8Array(); }
      export async function readMineruRepairPatch() { return null; }
      export async function writeLocalTextFile() {}
    `);
    const result = await previewMod.hasExistingMineruOutput(makeItem(), {
      autoLoadSiblingJson: true,
      mineruCacheDir: tempRoot,
    });
    assert.equal(result, true);
    assert.equal(desktopMock.pathsExistCalls.length, 1);
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B3-4: repairMineruCacheImages O(1) Set lookup (zero existsSync) + compact JSON
// ---------------------------------------------------------------------------

test('B3-4: repairMineruCacheImages avoids per-block fs.existsSync and writes compact JSON', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b3-4-repair-'));
  const imagesDir = path.join(dir, 'images');
  await fsp.mkdir(imagesDir, { recursive: true });

  const totalImages = 400;
  const pageBlocks: Record<string, unknown> = {};
  for (let i = 0; i < totalImages; i += 1) {
    if (i % 10 === 0) {
      await fsp.writeFile(path.join(imagesDir, `part_1_fig_${i}.jpg`), 'img');
    } else {
      await fsp.writeFile(path.join(imagesDir, `fig_${i}.jpg`), 'img');
    }
    pageBlocks[String(i)] = {
      type: 'image',
      content: { image_source: { path: `images/fig_${i}.jpg` } },
    };
  }
  // Include a directory-only table stub ("images/") which must stay untouched and resolved.
  pageBlocks[String(totalImages)] = {
    type: 'table',
    content: { image_source: { path: 'images/' } },
  };

  const jsonPath = path.join(dir, 'content_list_v2.json');
  const prettyInitial = JSON.stringify([pageBlocks], null, 2);
  await fsp.writeFile(jsonPath, prettyInitial, 'utf8');

  const originalExistsSync = fs.existsSync;
  let existsSyncCalls = 0;
  fs.existsSync = ((...args: Parameters<typeof fs.existsSync>) => {
    existsSyncCalls += 1;
    return originalExistsSync(...args);
  }) as typeof fs.existsSync;

  try {
    const report = await repairMineruCacheImages({ directory: dir });
    assert.equal(existsSyncCalls, 0, 'repairMineruCacheImages must not invoke fs.existsSync in block loop');
    assert.equal(report.fixed, totalImages / 10);
    assert.equal(report.unresolved, 0);
    assert.deepEqual(report.changedFiles, ['content_list_v2.json']);

    const rewrittenRaw = await fsp.readFile(jsonPath, 'utf8');
    assert.equal(
      rewrittenRaw.includes('\n  '),
      false,
      'repaired content_list_v2.json must use compact JSON.stringify without pretty indentation',
    );
    assert.ok(
      rewrittenRaw.length < prettyInitial.length,
      `compact JSON (${rewrittenRaw.length}B) should be smaller than pretty JSON (${prettyInitial.length}B)`,
    );

    const parsed = JSON.parse(rewrittenRaw);
    assert.equal(parsed[0]['0'].content.image_source.path, 'images/part_1_fig_0.jpg');
    assert.equal(parsed[0]['1'].content.image_source.path, 'images/fig_1.jpg');
    assert.equal(parsed[0][String(totalImages)].content.image_source.path, 'images/');
  } finally {
    fs.existsSync = originalExistsSync;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B3-1: mineruSegments hasReplacementChar detection without JSON.stringify
// ---------------------------------------------------------------------------

test('B3-1: mineruSegments detects U+FFFD per segment and in metadata without JSON.stringify', () => {
  const cleanPages = makePages(30, 3);
  const corruptPages = makePages(60, 3, 35); // page index 35 -> segment 1 (pages 25..49)

  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls += 1;
    return originalStringify(...args);
  }) as typeof JSON.stringify;

  try {
    const cleanParts = splitMineruPagesIntoParts(cleanPages, 25, '/cache/clean.json');
    assert.equal(cleanParts.metadata.hasReplacementChar, false);
    assert.ok(cleanParts.segments.every((seg) => seg.hasReplacementChar === false));

    const corruptParts = splitMineruPagesIntoParts(corruptPages, 25, '/cache/corrupt.json');
    assert.equal(corruptParts.metadata.hasReplacementChar, true);
    assert.equal(corruptParts.segments[0].hasReplacementChar, false);
    assert.equal(corruptParts.segments[1].hasReplacementChar, true);
    assert.equal(corruptParts.segments[2].hasReplacementChar, false);
    assert.ok(corruptParts.segments[0].blocks.length > 0);
    assert.equal(
      stringifyCalls,
      0,
      'U+FFFD detection in splitMineruPagesIntoParts must never call JSON.stringify',
    );
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(containsReplacementCharDeep({ nested: ['ok', { text: 'bad \uFFFD char' }] }), true);
  assert.equal(containsReplacementCharDeep({ nested: ['clean', 123, null] }), false);
  assert.equal(blockHasReplacementChar({ content: null, text: 'bad \uFFFD' }), true);
  assert.equal(blockHasReplacementChar({ content: { text: 'ok' } }), false);
});

// ---------------------------------------------------------------------------
// B3-1: mineruParse.worker.ts accepts jsonBytes (Uint8Array) and posts blocks + hasReplacementChar
// ---------------------------------------------------------------------------

test('B3-1: mineruParse.worker.ts decodes jsonBytes and posts seg.blocks + hasReplacementChar', async () => {
  const pages = makePages(35, 2, 28); // 2 segments: 25 + 10; corrupt block in segment 1
  const jsonText = JSON.stringify(pages);
  const jsonBytes = new TextEncoder().encode(jsonText);

  const workerUrl = new URL('../src/features/reader/mineruParse.worker.ts', import.meta.url);
  const workerSource = stripTypeScriptTypes(await readFile(workerUrl, 'utf8'))
    .replace("'../../services/mineru.ts'", JSON.stringify(new URL('../src/services/mineru.ts', import.meta.url).href))
    .replace("'./mineruSegments.ts'", JSON.stringify(new URL('../src/features/reader/mineruSegments.ts', import.meta.url).href));

  const posted: Array<Record<string, unknown>> = [];
  const originalSelf = (globalThis as Record<string, unknown>).self;
  const fakeSelf: {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage: (msg: Record<string, unknown>) => void;
  } = {
    onmessage: null,
    postMessage(msg) {
      posted.push(msg);
    },
  };
  (globalThis as Record<string, unknown>).self = fakeSelf;

  try {
    await import(`data:text/javascript;base64,${Buffer.from(workerSource).toString('base64')}`);
    assert.equal(typeof fakeSelf.onmessage, 'function');

    fakeSelf.onmessage!({
      data: { id: 7, jsonBytes, sourcePath: '/cache/book/content_list_v2.json' },
    } as MessageEvent);

    // Expect 1 metadata message + 2 segment messages
    assert.equal(posted.length, 3);
    assert.equal(posted[0].segmentIndex, -1);
    assert.equal(posted[0].hasReplacementChar, true);
    assert.equal((posted[0].metadata as { hasReplacementChar?: boolean }).hasReplacementChar, true);
    assert.ok((posted[0].outlineIndex as MineruOutlineIndexItem[]).length > 0);

    // Segment 0: first 25 pages + pre-flattened blocks, no replacement char
    assert.equal(posted[1].segmentIndex, 0);
    assert.equal((posted[1].pages as MineruPage[]).length, 25);
    assert.ok((posted[1].blocks as PositionedMineruBlock[]).length > 50);
    assert.equal(posted[1].hasReplacementChar, false);
    assert.equal(posted[1].done, false);

    // Segment 1: remaining 10 pages + blocks, has replacement char
    assert.equal(posted[2].segmentIndex, 1);
    assert.equal((posted[2].pages as MineruPage[]).length, 10);
    assert.ok((posted[2].blocks as PositionedMineruBlock[]).length > 20);
    assert.equal(posted[2].hasReplacementChar, true);
    assert.equal(posted[2].done, true);
  } finally {
    if (originalSelf === undefined) {
      delete (globalThis as Record<string, unknown>).self;
    } else {
      (globalThis as Record<string, unknown>).self = originalSelf;
    }
  }
});

// ---------------------------------------------------------------------------
// B3-1: mineruParseWorker.ts streaming blocks, Uint8Array transfer & compatibility
// ---------------------------------------------------------------------------

test('B3-1: parseMineruPayloadOffThread streams blocks + hasReplacementChar via Worker and supports Uint8Array', async () => {
  const pages = makePages(35, 2, 2);
  const jsonBytes = new TextEncoder().encode(JSON.stringify(pages));
  const originalWorker = (globalThis as Record<string, unknown>).Worker;

  const postedRequests: Array<{ data: Record<string, unknown>; transfer?: unknown[] }> = [];

  class StreamingMockWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    postMessage(data: Record<string, unknown>, transfer?: unknown[]) {
      postedRequests.push({ data, transfer });
      const text =
        data.jsonBytes instanceof Uint8Array
          ? new TextDecoder('utf-8').decode(data.jsonBytes)
          : String(data.jsonText ?? '');
      const parsedPages = JSON.parse(text) as MineruPage[];
      const parts = splitMineruPagesIntoParts(parsedPages, 25, data.sourcePath as string | undefined);
      queueMicrotask(() => {
        this.onmessage?.({
          data: {
            id: data.id,
            ok: true,
            done: false,
            metadata: parts.metadata,
            outlineIndex: parts.outlineIndex,
            hasReplacementChar: parts.metadata.hasReplacementChar,
            segmentIndex: -1,
            totalSegments: parts.segments.length,
            pages: [],
            blocks: [],
          },
        } as MessageEvent);
        for (const seg of parts.segments) {
          this.onmessage?.({
            data: {
              id: data.id,
              ok: true,
              done: seg.done,
              segmentIndex: seg.segmentIndex,
              totalSegments: seg.totalSegments,
              pages: seg.pages,
              blocks: seg.blocks,
              hasReplacementChar: seg.hasReplacementChar,
            },
          } as MessageEvent);
        }
      });
    }
    terminate() {}
  }

  resetMineruParseWorkerForTests();
  (globalThis as Record<string, unknown>).Worker = StreamingMockWorker;

  try {
    const segmentEvents: MineruSegmentProgress[] = [];
    let outlineCount = 0;

    const result = await parseMineruPayloadOffThread(jsonBytes, {
      sourcePath: '/cache/aero/content_list_v2.json',
      transferBytes: true,
      onOutlineIndex: (outline) => {
        outlineCount = outline.length;
      },
      onSegment: (_segPages, progress) => {
        segmentEvents.push({
          ...progress,
          allPagesSoFar: [...progress.allPagesSoFar],
          blocks: [...progress.blocks],
          allBlocksSoFar: [...progress.allBlocksSoFar],
        });
      },
    });

    assert.equal(postedRequests.length, 1);
    assert.ok(postedRequests[0].data.jsonBytes instanceof Uint8Array);
    assert.equal(postedRequests[0].transfer?.length, 1, 'transferBytes: true should transfer underlying ArrayBuffer');
    assert.equal(outlineCount, result.outlineIndex.length);
    assert.equal(segmentEvents.length, 2);
    assert.equal(segmentEvents[0].segmentIndex, 0);
    assert.equal(segmentEvents[0].allPagesSoFar.length, 25);
    assert.ok(segmentEvents[0].blocks.length > 0);
    assert.equal(segmentEvents[0].allBlocksSoFar.length, segmentEvents[0].blocks.length);
    assert.equal(segmentEvents[0].hasReplacementChar, true);
    assert.equal(segmentEvents[1].done, true);
    assert.equal(result.pages.length, 35);
    assert.equal(result.blocks.length, segmentEvents[1].allBlocksSoFar.length);
    assert.equal(result.hasReplacementChar, true);

    // Backwards-compatible parseMineruPagesOffThread still resolves MineruPage[]
    const compatPages = await parseMineruPagesOffThread(JSON.stringify(pages));
    assert.equal(Array.isArray(compatPages), true);
    assert.equal(compatPages.length, 35);

    // parseMineruDocumentOffThread now also returns blocks + hasReplacementChar
    const docResult = await parseMineruDocumentOffThread(JSON.stringify(pages));
    assert.equal(docResult.blocks.length, result.blocks.length);
    assert.equal(docResult.hasReplacementChar, true);
  } finally {
    resetMineruParseWorkerForTests();
    if (originalWorker === undefined) {
      delete (globalThis as Record<string, unknown>).Worker;
    } else {
      (globalThis as Record<string, unknown>).Worker = originalWorker;
    }
  }
});

// ---------------------------------------------------------------------------
// B3-1: loadSavedMineruPages forwards onOutlineIndex/onSegment & returns blocks/outline/hasReplacementChar
// ---------------------------------------------------------------------------

test('B3-1: loadSavedMineruPages streams first 25-page segment and returns blocks, outlineIndex & hasReplacementChar', async () => {
  const pages = makePages(40, 2, 12);
  const jsonText = JSON.stringify(pages);
  const seenSegments: Array<{ segmentIndex: number; pageCount: number; blockCount: number }> = [];
  let outlineCaptured: MineruOutlineIndexItem[] = [];

  const loaded = await loadSavedMineruPages({
    item: makeItem(),
    mineruCacheDir: 'D:/cache',
    l: (zh) => zh,
    readText: async (filePath) => (filePath.endsWith('content_list_v2.json') ? jsonText : null),
    parsePages: parseMineruPagesOffThread,
    onOutlineIndex: (outline) => {
      outlineCaptured = outline;
    },
    onSegment: (segPages, progress) => {
      seenSegments.push({
        segmentIndex: progress.segmentIndex,
        pageCount: segPages.length,
        blockCount: progress.blocks.length,
      });
    },
  });

  assert.ok(loaded);
  assert.equal(loaded.pages.length, 40);
  assert.ok(Array.isArray(loaded.blocks) && loaded.blocks.length > 80);
  assert.ok(Array.isArray(loaded.outlineIndex) && loaded.outlineIndex.length > 0);
  assert.equal(loaded.outlineIndex.length, outlineCaptured.length);
  assert.equal(loaded.hasReplacementChar, true);
  assert.equal(seenSegments.length, 2);
  assert.equal(seenSegments[0].pageCount, 25);
  assert.ok(seenSegments[0].blockCount > 50);

  // Markdown fallback also populates blocks, outlineIndex & hasReplacementChar
  const mdLoaded = await loadSavedMineruPages({
    item: makeItem(),
    mineruCacheDir: 'D:/cache',
    l: (zh) => zh,
    readText: async (filePath) =>
      filePath.endsWith('full.md') ? '# Chapter 1\n\nBody text with \uFFFD char.' : null,
    parsePages: parseMineruPagesOffThread,
    parseMarkdownPages: parseMineruMarkdownPages,
  });
  assert.ok(mdLoaded);
  assert.ok((mdLoaded.blocks?.length ?? 0) >= 2);
  assert.equal(mdLoaded.outlineIndex?.[0]?.title, 'Chapter 1');
  assert.equal(mdLoaded.hasReplacementChar, true);
});

// ---------------------------------------------------------------------------
// B3-1: mineruOcrFallback avoids double parse on large / deliveredByPath JSON
// ---------------------------------------------------------------------------

test('B3-1: selectValidMineruSourceAsync offloads large JSON to Worker once and returns parsed pages/blocks/outline', async () => {
  const { mod } = await loadMineruOcrFallbackWithMockDesktop(`
    export async function runMineruCloudParse() { throw new Error('unused'); }
    export async function readLocalTextFileIfExists() { return null; }
  `);

  // Build a > 1 MiB JSON payload
  const bigPages = makePages(120, 4);
  const bigText = JSON.stringify(bigPages).padEnd(mod.LARGE_MINERU_JSON_THRESHOLD_BYTES + 128, ' ');
  let workerCalls = 0;

  const selected = await mod.selectValidMineruSourceAsync(
    {
      contentJsonText: bigText,
      middleJsonText: null,
      markdownText: null,
    },
    {
      sourcePath: 'C:/cache/aero/content_list_v2.json',
      parseOffThread: async (payload, options) => {
        workerCalls += 1;
        return parseMineruPayloadOffThread(payload, options);
      },
    },
  );

  assert.equal(workerCalls, 1, 'large JSON must be parsed off-thread exactly once');
  assert.equal(selected.pages.length, 120);
  assert.ok(selected.blocks.length > 480);
  assert.equal(selected.blockCount, selected.blocks.length);
  assert.ok((selected.outlineIndex?.length ?? 0) > 0);
  assert.equal(selected.hasReplacementChar, false);
});

test('B3-1: runDocumentParseWithFallback lazily reads deliveredByPath and skips middle.json/full.md once content_list_v2.json succeeds', async () => {
  const { mod: api, desktopMock: mock } = await loadMineruOcrFallbackWithMockDesktop(`
    export const responses = [];
    export const diskFiles = new Map();
    export const readCalls = [];
    export async function runMineruCloudParse() {
      return responses.shift();
    }
    export async function readLocalTextFileIfExists(filePath) {
      readCalls.push(filePath);
      return diskFiles.has(filePath) ? diskFiles.get(filePath) : null;
    }
  `);

  const cacheRoot = 'C:/paperquay-cache/aero-long';
  const contentPath = `${cacheRoot}/content_list_v2.json`;
  const middlePath = `${cacheRoot}/middle.json`;
  const mdPath = `${cacheRoot}/full.md`;

  const pages = makePages(30, 2);
  mock.diskFiles.set(contentPath, JSON.stringify(pages));
  mock.diskFiles.set(middlePath, JSON.stringify({ pdf_info: [] }));
  mock.diskFiles.set(mdPath, '# should not be read');

  mock.responses.push({
    deliveredByPath: true,
    contentJsonText: null,
    middleJsonText: null,
    markdownText: null,
    contentJsonPath: contentPath,
    middleJsonPath: middlePath,
    markdownPath: mdPath,
    assetRootDir: cacheRoot,
  });

  const parsed = await api.runDocumentParseWithFallback({
    pdfPath: 'C:/library/aero.pdf',
    extractDir: cacheRoot,
    mineruApiToken: 'tok',
    language: 'en',
    ocrMode: 'auto',
  });

  assert.deepEqual(
    mock.readCalls,
    [contentPath],
    'must stop after content_list_v2.json succeeds instead of reading huge middle.json and full.md',
  );
  assert.equal(parsed.deliveredByPath, true);
  assert.equal(parsed.resolvedJsonPath, contentPath);
  assert.equal(parsed.pages.length, 30);
  assert.ok(parsed.blocks.length > 60);
  assert.ok(parsed.outlineIndex.length > 0);
  assert.equal(parsed.hasReplacementChar, false);
});
