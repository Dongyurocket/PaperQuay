import test from 'node:test';
import assert from 'node:assert/strict';

import {
  splitMineruPagesIntoParts,
  type MineruOutlineIndexItem,
} from '../src/features/reader/mineruSegments.ts';
import {
  parseMineruDocumentOffThread,
  parseMineruPagesOffThread,
} from '../src/features/reader/mineruParseWorker.ts';
import { buildMineruOutline, buildMineruOutlineFromIndex } from '../src/features/pdf/pdfOutline.ts';
import { buildMineruRagChunks } from '../src/features/reader/readerRag.ts';
import { flattenMineruPages } from '../src/services/mineru.ts';
import type { MineruPage } from '../src/types/reader.ts';
import type { PdfTextHealthReport } from '../src/features/reader/pdfHealthProbe.ts';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

test('OCR fallback selects the first source with meaningful content and uses the language ratio', async () => {
  const desktopMockUrl = `data:text/javascript;base64,${Buffer.from(`
    export const calls = [];
    export const responses = [];
    export const diskFiles = new Map();
    export const readCalls = [];
    export async function runMineruCloudParse(options) {
      calls.push(options);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    }
    export async function readLocalTextFileIfExists(filePath) {
      readCalls.push(filePath);
      return diskFiles.has(filePath) ? diskFiles.get(filePath) : null;
    }
  `).toString('base64')}`;
  const sourceUrl = new URL('../src/features/reader/mineruOcrFallback.ts', import.meta.url);
  const source = stripTypeScriptTypes(await readFile(sourceUrl, 'utf8'))
    .replace("'../../services/desktop'", JSON.stringify(desktopMockUrl))
    .replace("'../../services/mineru'", JSON.stringify(new URL('../src/services/mineru.ts', import.meta.url).href))
    .replace("'../../shared/typographyNormalize.cjs'", JSON.stringify(new URL('../src/shared/typographyNormalize.cjs', import.meta.url).href));
  const api = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`) as typeof import('../src/features/reader/mineruOcrFallback.ts');
  for (const count of [8, 9, 10, 11, 12]) {
    assert.equal(api.detectMineruLanguageFromText('a'.repeat(1000) + '中'.repeat(count)), 'en');
  }
  assert.equal(api.detectMineruLanguageFromText('a'.repeat(92) + '中'.repeat(8)), 'ch');
  assert.equal(api.detectMineruLanguageFromText('short'), 'ch');

  const middleJsonText = JSON.stringify({ pdf_info: [{ para_blocks: [{ type: 'text', lines: [{ spans: [{ type: 'text', content: 'Middle body' }] }] }] }] });
  const contentJsonText = JSON.stringify([[{ type: 'page_aside_text', content: { text: 'Decoration' } }, { type: 'image', content: { img_path: 'images/' } }]]);
  const middle = api.selectValidMineruSource({ contentJsonText, middleJsonText, markdownText: 'Markdown body' });
  assert.equal(middle.jsonText, middleJsonText);
  assert.equal(middle.blockCount, 1);
  const content = JSON.stringify([{ type: 'text', text: 'Preferred body' }]);
  assert.equal(api.selectValidMineruSource({ contentJsonText: content, middleJsonText, markdownText: 'Body' }).jsonText, content);
  for (const markdownText of ['Markdown body', '| A | B |\n| --- | --- |\n| 1 | 2 |', '![](images/fig.png)']) {
    const markdown = api.selectValidMineruSource({ contentJsonText: '{invalid', middleJsonText: '{}', markdownText });
    assert.equal(markdown.blockCount, 1);
    assert.ok(Array.isArray(JSON.parse(markdown.jsonText)));
  }
  for (const block of [
    { type: 'table', content: { html: '<table><tr><td>A</td></tr></table>' } },
    { type: 'image', content: { img_path: 'images/fig.png' } },
  ]) {
    assert.equal(api.selectValidMineruSource({ contentJsonText: JSON.stringify([[block]]), middleJsonText: null, markdownText: null }).blockCount, 1);
  }
  assert.throws(() => api.selectValidMineruSource({ contentJsonText, middleJsonText: null, markdownText: '' }), /empty structured result/);

  const mock = await import(desktopMockUrl);
  mock.responses.push(
    { contentJsonText, middleJsonText: null, markdownText: null },
    { contentJsonText: content, middleJsonText: null, markdownText: null },
  );
  let retries = 0;
  const retried = await api.runMineruCloudParseWithOcrFallback({ apiToken: 'test', pdfPath: 'paper.pdf' }, () => { retries += 1; });
  assert.equal(retried.usedOcr, true);
  assert.equal(retries, 1);
  assert.deepEqual(mock.calls.map((call: { isOcr: boolean }) => call.isOcr), [false, true]);
  mock.responses.push({ contentJsonText, middleJsonText, markdownText: null });
  const fallback = await api.runMineruCloudParseWithOcrFallback({ apiToken: 'test', pdfPath: 'paper.pdf' });
  assert.equal(fallback.usedOcr, false);
  assert.equal(mock.calls.length, 3);

  const damagedProbe: PdfTextHealthReport = {
    sampledPages: 5,
    sampleText: `English cover and abstract. ${'中文正文研究方法与实验结果。'.repeat(12)}`,
    avgCharsPerPage: 120,
    fffdCount: 4,
    fffdRate: 0.01,
    puaCount: 0,
    puaRate: 0,
    exoticCmapCount: 0,
    mathAlphaCount: 0,
    recommendedOcr: true,
    reasons: ['fffd-corrupted'],
  };
  mock.responses.push({ contentJsonText: content, middleJsonText: null, markdownText: null });
  let selectedReport: unknown = null;
  const directOcr = await api.runDocumentParseWithFallback({
    pdfPath: 'paper.pdf',
    mineruApiToken: 'test',
    modelVersion: 'vlm',
    language: 'auto',
    ocrMode: 'auto',
    detectHealthProbe: async () => damagedProbe,
    onAutoOcrSelected: (report: unknown) => { selectedReport = report; },
  });
  assert.equal(directOcr.usedOcr, true);
  assert.equal(directOcr.resolvedLanguage, 'ch');
  assert.equal(directOcr.modelVersion, 'vlm');
  assert.equal(selectedReport, damagedProbe);
  assert.equal(mock.calls.at(-1).isOcr, true);
  assert.equal(mock.calls.at(-1).language, 'ch');

  const healthyMathProbe = {
    ...damagedProbe,
    sampleText: `${'Readable English research text. '.repeat(8)}𝑥𝑦𝛼𝛽`,
    fffdCount: 0,
    fffdRate: 0,
    mathAlphaCount: 4,
    recommendedOcr: false,
    reasons: [],
  };
  mock.responses.push(
    { contentJsonText: '[]', middleJsonText: null, markdownText: null },
    { contentJsonText: content, middleJsonText: null, markdownText: null },
  );
  let documentRetryCount = 0;
  const withRetry = await api.runDocumentParseWithFallback({
    pdfPath: 'paper.pdf',
    mineruApiToken: 'test',
    language: 'auto',
    ocrMode: 'auto',
    healthProbe: healthyMathProbe,
  }, () => { documentRetryCount += 1; });
  assert.equal(withRetry.usedOcr, true);
  assert.equal(documentRetryCount, 1);
  assert.equal(withRetry.resolvedLanguage, 'en');
  assert.deepEqual(mock.calls.slice(-2).map((call: { isOcr: boolean }) => call.isOcr), [false, true]);

  // R4: deliveredByPath === true reads authorized cache artifact via readLocalTextFileIfExists without triggering OCR retry.
  const cacheRoot = 'C:/paperquay-cache/doc-1';
  const diskJsonPath = `${cacheRoot}/content_list_v2.json`;
  mock.diskFiles.set(diskJsonPath, content);
  const callsBeforePathDelivery = mock.calls.length;
  mock.responses.push({
    deliveredByPath: true,
    contentJsonText: null,
    middleJsonText: null,
    markdownText: null,
    contentJsonPath: diskJsonPath,
    middleJsonPath: null,
    markdownPath: `${cacheRoot}/full.md`,
    assetRootDir: cacheRoot,
  });
  let pathRetries = 0;
  const delivered = await api.runDocumentParseWithFallback(
    {
      pdfPath: 'paper.pdf',
      extractDir: cacheRoot,
      mineruApiToken: 'test',
      language: 'en',
      ocrMode: 'auto',
    },
    () => { pathRetries += 1; },
  );
  assert.equal(delivered.deliveredByPath, true);
  assert.equal(delivered.jsonText, content);
  assert.equal(delivered.blockCount, 1);
  assert.equal(pathRetries, 0, 'valid deliveredByPath artifact must NOT trigger OCR retry');
  assert.equal(mock.calls.length, callsBeforePathDelivery + 1);

  // R4: buildMineruCacheWritePayload skips giant JSON write when artifact already resides in target cache dir.
  const writePayload = api.buildMineruCacheWritePayload(
    {
      deliveredByPath: false,
      contentJsonText: content,
      middleJsonText: null,
      markdownText: '# md',
      contentJsonPath: diskJsonPath,
      middleJsonPath: null,
      markdownPath: `${cacheRoot}/full.md`,
    },
    cacheRoot,
  );
  assert.equal(writePayload.contentJsonText, null);
  assert.equal(writePayload.markdownText, null);
  assert.equal(writePayload.skippedAlreadyCached, true);

  // R4: missing artifact on disk throws DELIVERED_ARTIFACT_MISSING and MUST NOT trigger a second paid OCR retry.
  const callsBeforeMissing = mock.calls.length;
  mock.responses.push({
    deliveredByPath: true,
    contentJsonText: null,
    middleJsonText: null,
    markdownText: null,
    contentJsonPath: `${cacheRoot}/missing_content_list_v2.json`,
    middleJsonPath: null,
    markdownPath: null,
    assetRootDir: cacheRoot,
  });
  let missingRetries = 0;
  await assert.rejects(
    api.runDocumentParseWithFallback(
      {
        pdfPath: 'paper.pdf',
        extractDir: cacheRoot,
        mineruApiToken: 'test',
        language: 'en',
        ocrMode: 'auto',
      },
      () => { missingRetries += 1; },
    ),
    (err: Error & { code?: string }) =>
      err.code === 'DELIVERED_ARTIFACT_MISSING' && err.message.includes('DELIVERED_ARTIFACT_MISSING'),
  );
  assert.equal(missingRetries, 0, 'DELIVERED_ARTIFACT_MISSING must NEVER retry with OCR');
  assert.equal(mock.calls.length, callsBeforeMissing + 1);

  // R4: path traversal ("..") and escape outside authorized cache root are rejected without OCR retry.
  for (const unsafePath of [
    `${cacheRoot}/../secret/content_list_v2.json`,
    'C:/Windows/System32/drivers/etc/hosts',
  ]) {
    const callsBeforeUnsafe = mock.calls.length;
    mock.responses.push({
      deliveredByPath: true,
      contentJsonText: null,
      middleJsonText: null,
      markdownText: null,
      contentJsonPath: unsafePath,
      middleJsonPath: null,
      markdownPath: null,
      assetRootDir: cacheRoot,
    });
    await assert.rejects(
      api.runDocumentParseWithFallback({
        pdfPath: 'paper.pdf',
        extractDir: cacheRoot,
        mineruApiToken: 'test',
        language: 'en',
        ocrMode: 'auto',
      }),
      (err: Error & { code?: string }) => err.code === 'DELIVERED_ARTIFACT_PATH_UNSAFE',
    );
    assert.equal(mock.calls.length, callsBeforeUnsafe + 1, 'unsafe path must NOT trigger OCR retry');
  }

  // R6: AbortError / MINERU_PARSE_CANCELLED must NOT trigger OCR retry.
  const callsBeforeAbort = mock.calls.length;
  const abortError = new Error('MinerU parse cancelled: req-1') as Error & { code: string };
  abortError.name = 'AbortError';
  abortError.code = 'MINERU_PARSE_CANCELLED';
  mock.responses.push(abortError);
  await assert.rejects(
    api.runDocumentParseWithFallback({
      requestId: 'req-1',
      pdfPath: 'paper.pdf',
      extractDir: cacheRoot,
      mineruApiToken: 'test',
      language: 'en',
      ocrMode: 'auto',
    }),
    /cancelled/i,
  );
  assert.equal(mock.calls.length, callsBeforeAbort + 1, 'aborted parse must NOT trigger OCR retry');
});

function createMockPages(pageCount: number, blocksPerPage: number): MineruPage[] {
  const pages: MineruPage[] = [];
  for (let p = 0; p < pageCount; p++) {
    const page: MineruPage = [];
    // 偶数页包含一个标题块
    if (p % 2 === 0) {
      page.push({
        type: 'title',
        content: { text: `Chapter or Section ${p + 1}`, text_level: p === 0 ? 1 : 2 },
      });
    }
    for (let b = 0; b < blocksPerPage; b++) {
      page.push({
        type: 'paragraph',
        content: { text: `Paragraph content on page ${p + 1} block ${b + 1}` },
      });
    }
    pages.push(page);
  }
  return pages;
}

test('splitMineruPagesIntoParts separates metadata, outline index and page segments', () => {
  const mockPages = createMockPages(60, 4); // 60 页，每批 25 页应拆为 3 段
  const parts = splitMineruPagesIntoParts(mockPages, 25, '/test/paper.json');

  // 1. 元数据验证
  assert.equal(parts.metadata.pageCount, 60);
  assert.ok(parts.metadata.blockCount > 240);
  assert.equal(parts.metadata.sourcePath, '/test/paper.json');

  // 2. 章节索引验证（从标题块抽取，含层级、页码、blockId 与标题）
  assert.ok(parts.outlineIndex.length > 0);
  assert.equal(parts.outlineIndex[0].title, 'Chapter or Section 1');
  assert.equal(parts.outlineIndex[0].level, 1);
  assert.equal(parts.outlineIndex[0].pageIndex, 0);
  assert.equal(parts.outlineIndex[0].blockId, 'page-1-block-1');

  // 3. 正文分段验证
  assert.equal(parts.segments.length, 3);
  // 第一段：0-24 页
  assert.equal(parts.segments[0].segmentIndex, 0);
  assert.equal(parts.segments[0].startPageIndex, 0);
  assert.equal(parts.segments[0].pageCount, 25);
  assert.equal(parts.segments[0].done, false);
  assert.equal(parts.segments[0].blocks[0].blockId, 'page-1-block-1');

  // 第二段：25-49 页
  assert.equal(parts.segments[1].segmentIndex, 1);
  assert.equal(parts.segments[1].startPageIndex, 25);
  assert.equal(parts.segments[1].pageCount, 25);
  assert.equal(parts.segments[1].done, false);
  // 校验跨分段时全局 pageIndex 与 blockId 保持全局绝对连续，而非从 0 开始
  assert.equal(parts.segments[1].blocks[0].pageIndex, 25);
  assert.equal(parts.segments[1].blocks[0].blockId, 'page-26-block-1');

  // 第三段：50-59 页（最后一段）
  assert.equal(parts.segments[2].segmentIndex, 2);
  assert.equal(parts.segments[2].startPageIndex, 50);
  assert.equal(parts.segments[2].pageCount, 10);
  assert.equal(parts.segments[2].done, true);
});

test('progressive availability: outline is ready from index without waiting for later segments', () => {
  const mockPages = createMockPages(80, 5);
  const parts = splitMineruPagesIntoParts(mockPages, 25);

  // 模拟渐进式到达过程：
  // 步骤 A：第 0 步首先到达 outlineIndex，正文尚无任何块到达
  const immediateOutline = buildMineruOutlineFromIndex(parts.outlineIndex);
  assert.ok(immediateOutline.length > 0, 'Outline is fully built from index');
  assert.equal(immediateOutline[0].title, 'Chapter or Section 1');
  assert.ok(immediateOutline[0].children.length > 0, 'Outline hierarchy is preserved');

  // 步骤 B：第 1 批正文分段到达（前 25 页），正文前段已可渲染
  const firstSegmentBlocks = parts.segments[0].blocks;
  assert.equal(parts.segments[0].pageCount, 25);
  assert.ok(firstSegmentBlocks.length > 0);

  // 步骤 C：各分段累加，最终结果完整保留原有结构
  const allBlocksProgressive = parts.segments.flatMap((seg) => seg.blocks);
  const totalBlocks = parts.metadata.blockCount;
  assert.equal(allBlocksProgressive.length, totalBlocks);
});

test('parseMineruPagesOffThread and parseMineruDocumentOffThread support progressive callbacks', async () => {
  const mockPages = createMockPages(30, 2);
  const jsonText = JSON.stringify(mockPages);

  let capturedOutline: MineruOutlineIndexItem[] = [];
  const segmentsReceived: number[] = [];

  const pages = await parseMineruPagesOffThread(jsonText, {
    sourcePath: '/path/doc.json',
    onOutlineIndex: (outline) => {
      capturedOutline = outline;
    },
    onSegment: (segmentPages, progress) => {
      segmentsReceived.push(segmentPages.length);
      assert.ok(progress.totalSegments >= 1);
    },
  });

  // 保证回调在解析完成前已被正常调用
  assert.ok(capturedOutline.length > 0, 'onOutlineIndex triggered');
  assert.ok(segmentsReceived.length > 0, 'onSegment triggered for each batch');
  // 最终 resolve 的数据依然是完整的 MinerU 页面数组（原有完整路径不变）
  assert.equal(pages.length, 30);

  // parseMineruDocumentOffThread 结构化返回元数据、章节索引和完整页面
  const docResult = await parseMineruDocumentOffThread(jsonText, { sourcePath: '/path/doc.json' });
  assert.equal(docResult.metadata.pageCount, 30);
  assert.ok(docResult.outlineIndex.length > 0);
  assert.equal(docResult.pages.length, 30);
});

test('content_list_v2 title_content[] and content.level populate outlineIndex, buildMineruOutline and RAG sectionPath', () => {
  const v2Pages: MineruPage[] = [
    [
      {
        type: 'title',
        content: {
          title_content: [{ type: 'text', content: '1 Introduction' }],
          level: 1,
        },
      },
      {
        type: 'title',
        content: {
          title_content: [
            { type: 'text', content: '1.1 Effect of ' },
            { type: 'equation_inline', content: '\\alpha' },
          ],
          level: 2,
        },
      },
      {
        type: 'paragraph',
        content: {
          paragraph_content: [{ type: 'text', content: 'Body text under subsection 1.1.' }],
        },
      },
    ],
  ];

  const parts = splitMineruPagesIntoParts(v2Pages, 25);
  assert.equal(parts.outlineIndex.length, 2);
  assert.equal(parts.outlineIndex[0].title, '1 Introduction');
  assert.equal(parts.outlineIndex[0].level, 1);
  assert.equal(parts.outlineIndex[1].title, '1.1 Effect of \\alpha');
  assert.equal(parts.outlineIndex[1].level, 2);

  const outlineFromIndex = buildMineruOutlineFromIndex(parts.outlineIndex);
  assert.equal(outlineFromIndex.length, 1);
  assert.equal(outlineFromIndex[0].children.length, 1);
  assert.equal(outlineFromIndex[0].children[0].title, '1.1 Effect of \\alpha');

  const flatBlocks = flattenMineruPages(v2Pages);
  const outlineFromBlocks = buildMineruOutline(flatBlocks);
  assert.equal(outlineFromBlocks.length, 1);
  assert.equal(outlineFromBlocks[0].children.length, 1);

  const chunks = buildMineruRagChunks(flatBlocks, { paperTitle: 'Demo Paper' });
  const bodyChunk = chunks.find((c) => c.text.includes('Body text under subsection 1.1.'));
  assert.ok(bodyChunk, 'expected body chunk');
  assert.deepEqual(bodyChunk.sectionPath, ['1 Introduction', '1.1 Effect of \\alpha']);
});

test('splitMineruPagesIntoParts preserves cross-page table stub linkage across the 25-page segment boundary', () => {
  const pages: MineruPage[] = [];
  for (let p = 0; p < 28; p += 1) {
    if (p === 24) {
      // 第 25 页（segment 0 末页）：有内容表格
      pages.push([
        {
          type: 'table',
          content: {
            html: '<table><tr><td>Metric</td><td>Value</td></tr></table>',
            image_source: { path: 'images/table-p25.jpg' },
          },
          bbox: [50, 100, 950, 900],
        },
      ]);
    } else if (p === 25) {
      // 第 26 页（segment 1 首页）：跨页表格空壳块
      pages.push([
        {
          type: 'table',
          content: { image_source: { path: 'images/' } },
          bbox: [50, 50, 950, 400],
        },
      ]);
    } else if (p === 26) {
      // 第 27 页（segment 1 内）：新表格
      pages.push([
        {
          type: 'table',
          content: {
            html: '<table><tr><td>A</td><td>B</td></tr></table>',
            image_source: { path: 'images/table-p27.jpg' },
          },
          bbox: [50, 100, 950, 900],
        },
      ]);
    } else if (p === 27) {
      // 第 28 页（segment 1 内）：该新表格的空壳块（验证 segment 1 内也保留全局 page-27 blockId）
      pages.push([
        {
          type: 'table',
          content: { image_source: { path: '' } },
          bbox: [50, 50, 950, 400],
        },
      ]);
    } else {
      pages.push([{ type: 'paragraph', content: { text: `Page ${p + 1}` } }]);
    }
  }

  const parts = splitMineruPagesIntoParts(pages, 25);
  assert.equal(parts.segments.length, 2);

  const page25Table = parts.segments[0].blocks.find((b) => b.pageIndex === 24);
  const page26Stub = parts.segments[1].blocks.find((b) => b.pageIndex === 25);
  const page27Table = parts.segments[1].blocks.find((b) => b.pageIndex === 26);
  const page28Stub = parts.segments[1].blocks.find((b) => b.pageIndex === 27);

  assert.equal(page25Table?.blockId, 'page-25-block-1');
  assert.equal(page26Stub?.blockId, 'page-26-block-1');
  assert.equal(page26Stub?.contentSourceBlockId, 'page-25-block-1');
  assert.equal(page27Table?.blockId, 'page-27-block-1');
  assert.equal(page28Stub?.blockId, 'page-28-block-1');
  assert.equal(page28Stub?.contentSourceBlockId, 'page-27-block-1');
});
