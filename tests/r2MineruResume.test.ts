import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { build, stop as stopEsbuild } from 'esbuild';
import { PDFDocument } from 'pdf-lib';

import type { WorkspaceItem } from '../src/types/reader.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pickEn = <T,>(_zh: T, en: T): T => en;

const {
  DEFAULT_SPLIT_CHECKPOINT_MAX_AGE_MS,
  SPLIT_CHECKPOINT_ROOT_DIR_NAME,
  SPLIT_MANIFEST_FILE_NAME,
  buildSplitCheckpointDir,
  computeSplitPdfFingerprint,
  createMineruCommands,
  pruneExpiredSplitCheckpoints,
} = require('../electron/backend/mineruCommands.cjs');

const {
  INLINE_IPC_JSON_MAX_BYTES,
  applyMineruIpcDeliveryPolicy,
  mergeMineruParseResults,
  shouldDeliverByPath,
} = require('../electron/backend/mineruMerge.cjs');

const PUBLIC_DNS_LOOKUP = async () => [{ address: '47.117.160.189', family: 4 }];

function createZipBuffer(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

async function createSamplePdf(filePath: string, pageCount: number) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage([200, 200]);
  }
  await fsp.writeFile(filePath, await doc.save());
}

function makeJsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function makeBinaryResponse(status: number, buffer: Buffer) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/zip' }),
    async arrayBuffer() {
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  };
}

function makeWorkspaceItem(id = 'paper-r2'): WorkspaceItem {
  return {
    workspaceId: `ws-${id}`,
    groupKey: `group-${id}`,
    itemKey: id,
    source: 'native-library',
    title: 'Long-Document Rotor Aerodynamics Handbook',
    creators: 'A. Researcher',
    itemType: 'book',
    authors: [{ name: 'A. Researcher' }],
    year: '2026',
    attachmentKey: `att-${id}`,
    localPdfPath: path.join(os.tmpdir(), `${id}.pdf`),
    ragEnabled: true,
  };
}

async function loadLibraryRagIndexingCjs() {
  const result = await build({
    entryPoints: [path.join(rootDir, 'src/features/reader/libraryRagIndexing.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'error',
    absWorkingDir: rootDir,
  });
  const code = result.outputFiles[0].text;
  const mod = { exports: {} as Record<string, any> };
  const loader = new Function('exports', 'require', 'module', code);
  loader(mod.exports, require, mod);
  return mod.exports;
}

async function loadLibraryRagIndexingEsm(tmpDir: string) {
  const outFile = path.join(tmpDir, 'libraryRagIndexing.bundle.mjs');
  await build({
    entryPoints: [path.join(rootDir, 'src/features/reader/libraryRagIndexing.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: outFile,
    logLevel: 'error',
    absWorkingDir: rootDir,
  });
  return await import(`${new URL(`file:///${outFile.replace(/\\/g, '/')}`).href}?t=${Date.now()}`);
}

test('split checkpoint persists part 1 on part 2 failure, skips part 1 on rerun, merges both parts, and cleans up after merge', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-r2-resume-'));
  try {
    const pdfPath = path.join(tmpDir, 'handbook.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 4);

    let failPart2 = true;
    let submittedParts: number[] = [];

    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      if (url.includes('/file-urls/batch')) {
        const body = JSON.parse(String(init.body || '{}')) as { files?: Array<{ name?: string }> };
        const fileName = body.files?.[0]?.name || '';
        const match = fileName.match(/part[_-]?0*(\d+)/i);
        const partNumber = match ? Number(match[1]) : 1;
        submittedParts.push(partNumber);

        if (partNumber === 2 && failPart2) {
          return makeJsonResponse(500, 'part 2 transient server failure');
        }

        const batchId = `batch-part-${partNumber}`;
        return makeJsonResponse(200, {
          code: 0,
          data: {
            batch_id: batchId,
            file_urls: [`https://mineru.net/upload/${batchId}`],
          },
        });
      }
      if (url.startsWith('https://mineru.net/upload/')) {
        return { ok: true, status: 200 };
      }
      if (url.includes('/extract-results/batch/')) {
        const batchId = url.split('/extract-results/batch/')[1];
        return makeJsonResponse(200, {
          code: 0,
          data: {
            extract_result: [
              {
                state: 'done',
                full_zip_url: `https://mineru.net/download/${batchId}.zip`,
              },
            ],
          },
        });
      }
      if (url.startsWith('https://mineru.net/download/')) {
        const match = url.match(/batch-part-(\d+)\.zip/);
        const partNumber = match ? Number(match[1]) : 1;
        const zip = createZipBuffer({
          'content_list_v2.json': JSON.stringify([
            [
              { type: 'paragraph', content: { text: `part-${partNumber}-page-1` } },
              { type: 'image', content: { image_source: { path: 'images/fig.png' } } },
            ],
            [{ type: 'paragraph', content: { text: `part-${partNumber}-page-2` } }],
          ]),
          'middle.json': JSON.stringify({
            pdf_info: [
              { page_idx: 0, para_blocks: [{ text: `mid-${partNumber}-0` }] },
              { page_idx: 1, para_blocks: [{ text: `mid-${partNumber}-1` }] },
            ],
          }),
          'full.md': `# Part ${partNumber}\n\n![](images/fig.png)`,
          'images/fig.png': `binary-image-part-${partNumber}`,
        });
        return makeBinaryResponse(200, zip);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const parseOptions = {
      pdfPath,
      apiToken: 'token-resume-12345678',
      maxPagesPerBatch: 2,
      splitChunkPages: 2,
      pollIntervalMs: 1,
      retryBaseDelayMs: 1,
    };

    // Run 1: part 1 succeeds, part 2 fails
    await assert.rejects(
      commands.run_mineru_cloud_parse({ options: parseOptions }),
      /part 2 transient server failure/,
    );
    assert.deepEqual(submittedParts, [1, 2], 'run 1 should submit part 1 then part 2');

    const checkpointRoot = path.join(cacheDir, SPLIT_CHECKPOINT_ROOT_DIR_NAME);
    const checkpointDirs = await fsp.readdir(checkpointRoot);
    assert.equal(checkpointDirs.length, 1, 'splitWorkDir must be preserved on single-part failure');

    const splitWorkDir = path.join(checkpointRoot, checkpointDirs[0]);
    const manifestPath = path.join(splitWorkDir, SPLIT_MANIFEST_FILE_NAME);
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.parts.length, 2);

    assert.equal(manifest.parts[0].partIndex, 0);
    assert.equal(manifest.parts[0].pageStart, 1);
    assert.equal(manifest.parts[0].pageEnd, 2);
    assert.equal(manifest.parts[0].status, 'done');
    assert.ok(await fsp.stat(manifest.parts[0].outputDir));
    assert.ok(await fsp.stat(manifest.parts[0].contentJsonPath));
    assert.equal(manifest.parts[0].middleJsonPath, null);
    assert.ok(await fsp.stat(manifest.parts[0].markdownPath));
    assert.ok(typeof manifest.parts[0].updatedAt === 'string' && manifest.parts[0].updatedAt.length > 0);

    assert.equal(manifest.parts[1].partIndex, 1);
    assert.equal(manifest.parts[1].pageStart, 3);
    assert.equal(manifest.parts[1].pageEnd, 4);
    assert.equal(manifest.parts[1].status, 'failed');
    assert.match(String(manifest.parts[1].error), /part 2 transient server failure/);

    // Run 2: part 2 now succeeds; part 1 MUST be skipped (submission count === 1)
    failPart2 = false;
    submittedParts = [];
    const resumedResult = await commands.run_mineru_cloud_parse({ options: parseOptions });

    assert.deepEqual(submittedParts, [2], 'rerun must skip completed part 1 and submit only part 2');
    assert.equal(resumedResult.state, 'done');
    assert.equal(resumedResult.isSplitMerged, true);
    assert.equal(resumedResult.splitPartCount, 2);
    assert.equal(resumedResult.resumedPartCount, 1);
    assert.equal(resumedResult.checkpointResumed, true);
    assert.equal(resumedResult.pageCount, 4);
    assert.equal(resumedResult.blockCount, 6);

    // Merged outputs must include both part 1 (from checkpoint) and part 2 (fresh)
    const mergedPages = JSON.parse(
      await fsp.readFile(resumedResult.mergedContentJsonPath, 'utf8'),
    ) as Array<Array<{ type: string; content?: { text?: string; image_source?: { path?: string } } }>>;
    assert.equal(mergedPages.length, 4);
    assert.equal(mergedPages[0][0].content?.text, 'part-1-page-1');
    assert.equal(mergedPages[0][1].content?.image_source?.path, 'images/part_1_fig.png');
    assert.equal(mergedPages[1][0].content?.text, 'part-1-page-2');
    assert.equal(mergedPages[2][0].content?.text, 'part-2-page-1');
    assert.equal(mergedPages[2][1].content?.image_source?.path, 'images/part_2_fig.png');
    assert.equal(mergedPages[3][0].content?.text, 'part-2-page-2');

    // Part 1 & Part 2 images must both be copied to final output
    assert.equal(
      await fsp.readFile(path.join(resumedResult.assetRootDir, 'images', 'part_1_fig.png'), 'utf8'),
      'binary-image-part-1',
    );
    assert.equal(
      await fsp.readFile(path.join(resumedResult.assetRootDir, 'images', 'part_2_fig.png'), 'utf8'),
      'binary-image-part-2',
    );

    // splitWorkDir must be removed ONLY after final merge succeeds
    const remainingCheckpoints = await fsp.readdir(checkpointRoot).catch(() => []);
    assert.deepEqual(remainingCheckpoints, [], 'splitWorkDir must be cleaned up after final merge succeeds');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('split checkpoint re-submits a part marked done if its on-disk artifact was deleted, and prunes abandoned >7d checkpoints', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-r2-verify-prune-'));
  try {
    const pdfPath = path.join(tmpDir, 'thesis.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 4);

    // Seed an abandoned checkpoint (10 days old) and a recent checkpoint (1 day old)
    const checkpointRoot = path.join(cacheDir, SPLIT_CHECKPOINT_ROOT_DIR_NAME);
    const staleDir = path.join(checkpointRoot, 'abandoned-old');
    const freshDir = path.join(checkpointRoot, 'abandoned-recent');
    await fsp.mkdir(staleDir, { recursive: true });
    await fsp.mkdir(freshDir, { recursive: true });

    const nowMs = Date.now();
    await fsp.writeFile(
      path.join(staleDir, SPLIT_MANIFEST_FILE_NAME),
      JSON.stringify({ version: 1, updatedAt: new Date(nowMs - DEFAULT_SPLIT_CHECKPOINT_MAX_AGE_MS - 3 * 86_400_000).toISOString() }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(freshDir, SPLIT_MANIFEST_FILE_NAME),
      JSON.stringify({ version: 1, updatedAt: new Date(nowMs - 86_400_000).toISOString() }),
      'utf8',
    );

    const pruneResult = await pruneExpiredSplitCheckpoints(cacheDir, { nowMs });
    assert.equal(pruneResult.prunedCount, 1);
    assert.equal(await fsp.stat(staleDir).catch(() => null), null, 'expired checkpoint (>7d) must be pruned');
    assert.ok(await fsp.stat(freshDir), 'recent checkpoint (<7d) must be preserved');

    // Verify fingerprint determinism & missing-file recovery on resume
    const stat = await fsp.stat(pdfPath);
    const fp1 = computeSplitPdfFingerprint({
      pdfPath,
      fileSizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      totalPageCount: 4,
      splitPlans: [
        { partIndex: 0, startPage: 1, endPage: 2 },
        { partIndex: 1, startPage: 3, endPage: 4 },
      ],
    });
    const fp2 = computeSplitPdfFingerprint({
      pdfPath,
      fileSizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      totalPageCount: 4,
      splitPlans: [
        { partIndex: 0, startPage: 1, endPage: 2 },
        { partIndex: 1, startPage: 3, endPage: 4 },
      ],
    });
    assert.equal(fp1, fp2);
    const expectedDir = buildSplitCheckpointDir(cacheDir, 'thesis.pdf', fp1);

    let failPart2 = true;
    const submittedParts: number[] = [];
    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      if (url.includes('/file-urls/batch')) {
        const body = JSON.parse(String(init.body || '{}')) as { files?: Array<{ name?: string }> };
        const match = (body.files?.[0]?.name || '').match(/part[_-]?0*(\d+)/i);
        const partNumber = match ? Number(match[1]) : 1;
        submittedParts.push(partNumber);
        if (partNumber === 2 && failPart2) {
          return makeJsonResponse(503, 'part 2 unavailable');
        }
        return makeJsonResponse(200, {
          code: 0,
          data: { batch_id: `b-${partNumber}`, file_urls: [`https://mineru.net/upload/b-${partNumber}`] },
        });
      }
      if (url.startsWith('https://mineru.net/upload/')) return { ok: true, status: 200 };
      if (url.includes('/extract-results/batch/')) {
        const batchId = url.split('/extract-results/batch/')[1];
        return makeJsonResponse(200, {
          code: 0,
          data: { extract_result: [{ state: 'done', full_zip_url: `https://mineru.net/download/${batchId}.zip` }] },
        });
      }
      if (url.startsWith('https://mineru.net/download/')) {
        const match = url.match(/b-(\d+)\.zip/);
        const partNumber = match ? Number(match[1]) : 1;
        return makeBinaryResponse(
          200,
          createZipBuffer({
            'content_list_v2.json': JSON.stringify([[{ type: 'paragraph', content: { text: `rebuilt-${partNumber}` } }]]),
          }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const opts = {
      pdfPath,
      apiToken: 'token-recover-1234',
      maxPagesPerBatch: 2,
      splitChunkPages: 2,
      pollIntervalMs: 1,
      retryBaseDelayMs: 1,
    };

    await assert.rejects(commands.run_mineru_cloud_parse({ options: opts }), /part 2 unavailable/);

    // Delete part 1's on-disk content_list_v2.json to simulate external cleanup/corruption
    const manifest = JSON.parse(await fsp.readFile(path.join(expectedDir, SPLIT_MANIFEST_FILE_NAME), 'utf8'));
    assert.equal(manifest.parts[0].status, 'done');
    await fsp.rm(manifest.parts[0].contentJsonPath, { force: true });

    failPart2 = false;
    submittedParts.length = 0;
    const result = await commands.run_mineru_cloud_parse({ options: opts });
    assert.deepEqual(submittedParts, [1, 2], 'part 1 must be re-submitted when its on-disk artifact is missing');
    assert.equal(result.resumedPartCount, 0);
    assert.equal(result.checkpointResumed, false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('mergeMineruParseResults delivers large merged outputs via disk paths without giant inline IPC JSON, while keeping small outputs inline', async () => {
  assert.equal(INLINE_IPC_JSON_MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(shouldDeliverByPath(INLINE_IPC_JSON_MAX_BYTES), false);
  assert.equal(shouldDeliverByPath(INLINE_IPC_JSON_MAX_BYTES + 1), true);

  const policyLarge = applyMineruIpcDeliveryPolicy(
    {
      contentJsonText: 'x'.repeat(500),
      middleJsonText: 'y'.repeat(500),
      markdownText: 'z'.repeat(500),
      contentJsonPath: '/tmp/content_list_v2.json',
      middleJsonPath: '/tmp/middle.json',
      markdownPath: '/tmp/full.md',
      pageCount: 12,
      blockCount: 48,
    },
    { maxInlineBytes: 1024 },
  );
  assert.equal(policyLarge.deliveredByPath, true);
  assert.equal(policyLarge.contentJsonText, null);
  assert.equal(policyLarge.middleJsonText, null);
  assert.equal(policyLarge.markdownText, null);
  assert.equal(policyLarge.mergedContentJsonPath, '/tmp/content_list_v2.json');
  assert.equal(policyLarge.mergedMiddleJsonPath, '/tmp/middle.json');
  assert.equal(policyLarge.mergedMarkdownPath, '/tmp/full.md');
  assert.equal(policyLarge.mergedContentBytes, 1500);
  assert.equal(policyLarge.pageCount, 12);
  assert.equal(policyLarge.blockCount, 48);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-r2-delivery-'));
  try {
    const part1Dir = path.join(tmpDir, 'part1');
    const part2Dir = path.join(tmpDir, 'part2');
    const smallFinalDir = path.join(tmpDir, 'final-small');
    const largeFinalDir = path.join(tmpDir, 'final-large');
    await fsp.mkdir(part1Dir, { recursive: true });
    await fsp.mkdir(part2Dir, { recursive: true });

    // 1. Small doc -> backward-compatible inline strings + summary metadata
    const smallMerged = await mergeMineruParseResults(
      [
        {
          partIndex: 0,
          pageOffset: 0,
          pageCount: 1,
          extracted: {
            contentJsonText: JSON.stringify([[{ type: 'paragraph', content: { text: 'Small part 1' } }]]),
            middleJsonText: JSON.stringify({ pdf_info: [{ page_idx: 0, para_blocks: [] }] }),
            markdownText: '# Small 1',
            assetRootDir: part1Dir,
          },
        },
        {
          partIndex: 1,
          pageOffset: 1,
          pageCount: 1,
          extracted: {
            contentJsonText: JSON.stringify([[{ type: 'paragraph', content: { text: 'Small part 2' } }]]),
            middleJsonText: JSON.stringify({ pdf_info: [{ page_idx: 0, para_blocks: [] }] }),
            markdownText: '# Small 2',
            assetRootDir: part2Dir,
          },
        },
      ],
      smallFinalDir,
    );

    assert.equal(smallMerged.deliveredByPath, false);
    assert.ok(typeof smallMerged.contentJsonText === 'string' && smallMerged.contentJsonText.length > 0);
    assert.ok(typeof smallMerged.middleJsonText === 'string' && smallMerged.middleJsonText.length > 0);
    assert.ok(typeof smallMerged.markdownText === 'string' && smallMerged.markdownText.includes('# Small 2'));
    assert.equal(smallMerged.mergedContentJsonPath, smallMerged.contentJsonPath);
    assert.equal(smallMerged.mergedMiddleJsonPath, smallMerged.middleJsonPath);
    assert.equal(smallMerged.mergedMarkdownPath, smallMerged.markdownPath);
    assert.equal(smallMerged.pageCount, 2);
    assert.equal(smallMerged.blockCount, 2);
    assert.ok(smallMerged.mergedContentBytes > 0 && smallMerged.mergedContentBytes <= INLINE_IPC_JSON_MAX_BYTES);

    // 2. Large doc (> 2 MiB default threshold) -> delivered by disk paths only, no giant inline JSON
    const largeChunkText = 'A'.repeat(12_000);
    const buildLargePages = (label: string) =>
      Array.from({ length: 100 }, (_, pageIdx) => [
        { type: 'paragraph', content: { text: `${label}-p${pageIdx}-${largeChunkText}` } },
      ]);

    const largeMerged = await mergeMineruParseResults(
      [
        {
          partIndex: 0,
          pageOffset: 0,
          pageCount: 100,
          extracted: {
            contentJsonText: JSON.stringify(buildLargePages('part1')),
            middleJsonText: JSON.stringify({
              pdf_info: Array.from({ length: 100 }, (_, i) => ({ page_idx: i, para_blocks: [] })),
            }),
            markdownText: '# Large Part 1\n' + 'M'.repeat(20_000),
            assetRootDir: part1Dir,
          },
        },
        {
          partIndex: 1,
          pageOffset: 100,
          pageCount: 100,
          extracted: {
            contentJsonText: JSON.stringify(buildLargePages('part2')),
            middleJsonText: JSON.stringify({
              pdf_info: Array.from({ length: 100 }, (_, i) => ({ page_idx: i, para_blocks: [] })),
            }),
            markdownText: '# Large Part 2\n' + 'N'.repeat(20_000),
            assetRootDir: part2Dir,
          },
        },
      ],
      largeFinalDir,
    );

    assert.equal(largeMerged.deliveredByPath, true);
    assert.equal(largeMerged.contentJsonText, null, 'must omit giant inline contentJsonText above 2 MiB');
    assert.equal(largeMerged.middleJsonText, null, 'must omit giant inline middleJsonText above 2 MiB');
    assert.equal(largeMerged.markdownText, null, 'must omit giant inline markdownText above 2 MiB');
    assert.ok(largeMerged.mergedContentBytes > INLINE_IPC_JSON_MAX_BYTES);
    assert.equal(largeMerged.pageCount, 200);
    assert.equal(largeMerged.blockCount, 200);
    assert.ok(largeMerged.mergedContentJsonPath);
    assert.ok(largeMerged.mergedMiddleJsonPath);
    assert.ok(largeMerged.mergedMarkdownPath);

    // Disk files must be valid compact JSON & Markdown
    const onDiskContent = JSON.parse(await fsp.readFile(largeMerged.mergedContentJsonPath, 'utf8'));
    assert.equal(onDiskContent.length, 200);
    assert.ok(onDiskContent[0][0].content.text.startsWith('part1-p0-'));
    assert.ok(onDiskContent[199][0].content.text.startsWith('part2-p99-'));

    const onDiskMiddle = JSON.parse(await fsp.readFile(largeMerged.mergedMiddleJsonPath, 'utf8'));
    assert.equal(onDiskMiddle.pdf_info.length, 200);
    assert.equal(onDiskMiddle.pdf_info[199].page_idx, 199);

    const onDiskMarkdown = await fsp.readFile(largeMerged.mergedMarkdownPath, 'utf8');
    assert.ok(onDiskMarkdown.includes('# Large Part 1'));
    assert.ok(onDiskMarkdown.includes('# Large Part 2'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('run_mineru_cloud_parse split merge honors inlineIpcMaxBytes and returns disk-path delivery summary', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-r2-cmd-path-delivery-'));
  try {
    const pdfPath = path.join(tmpDir, 'large-book.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 4);

    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      if (url.includes('/file-urls/batch')) {
        const body = JSON.parse(String(init.body || '{}')) as { files?: Array<{ name?: string }> };
        const match = (body.files?.[0]?.name || '').match(/part[_-]?0*(\d+)/i);
        const partNumber = match ? Number(match[1]) : 1;
        return makeJsonResponse(200, {
          code: 0,
          data: {
            batch_id: `large-part-${partNumber}`,
            file_urls: [`https://mineru.net/upload/large-part-${partNumber}`],
          },
        });
      }
      if (url.startsWith('https://mineru.net/upload/')) return { ok: true, status: 200 };
      if (url.includes('/extract-results/batch/')) {
        const batchId = url.split('/extract-results/batch/')[1];
        return makeJsonResponse(200, {
          code: 0,
          data: { extract_result: [{ state: 'done', full_zip_url: `https://mineru.net/download/${batchId}.zip` }] },
        });
      }
      if (url.startsWith('https://mineru.net/download/')) {
        const match = url.match(/large-part-(\d+)\.zip/);
        const partNumber = match ? Number(match[1]) : 1;
        return makeBinaryResponse(
          200,
          createZipBuffer({
            'content_list_v2.json': JSON.stringify([
              [{ type: 'paragraph', content: { text: `part-${partNumber}-${'X'.repeat(500)}` } }],
              [{ type: 'paragraph', content: { text: `part-${partNumber}-b-${'Y'.repeat(500)}` } }],
            ]),
            'full.md': `# Part ${partNumber}\n${'Z'.repeat(300)}`,
          }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const result = await commands.run_mineru_cloud_parse({
      options: {
        pdfPath,
        apiToken: 'token-ipc-delivery-1234',
        maxPagesPerBatch: 2,
        splitChunkPages: 2,
        inlineIpcMaxBytes: 512,
        pollIntervalMs: 1,
        retryBaseDelayMs: 1,
      },
    });

    assert.equal(result.deliveredByPath, true);
    assert.equal(result.contentJsonText, null);
    assert.equal(result.middleJsonText, null);
    assert.equal(result.markdownText, null);
    assert.equal('usedToken' in result, false, 'split-merged MinerU result must never expose usedToken');
    assert.equal(result.pageCount, 4);
    assert.equal(result.blockCount, 4);
    assert.ok(result.mergedContentBytes > 512);
    assert.ok(result.mergedContentJsonPath);
    assert.ok(result.mergedMarkdownPath);

    const parsedOnDisk = JSON.parse(await fsp.readFile(result.mergedContentJsonPath, 'utf8'));
    assert.equal(parsedOnDisk.length, 4);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('libraryRagIndexing scheduleLibraryItemRagIndexing enforces ragAutoIndexAfterParse, canUseOriginal, and ragEnabled (S5)', async () => {
  const cjsMod = await loadLibraryRagIndexingCjs();
  const baseItem = makeWorkspaceItem('s5-gate');
  const baseSettings = {
    localRagEnabled: true,
    ragSourceMode: 'mineru-markdown',
    ragAutoIndexAfterParse: true,
    embeddingBaseUrl: '',
    embeddingModel: '',
    embeddingDimensions: null,
    embeddingRequestTimeoutSeconds: 30,
    embeddingBatchSize: 16,
    mineruCacheDir: '',
  };

  assert.equal(cjsMod.canAutoIndexParsedLibraryItem(baseItem, { ragAutoIndexAfterParse: true }), true);
  assert.equal(cjsMod.canAutoIndexParsedLibraryItem(baseItem, { ragAutoIndexAfterParse: false }), false);
  assert.equal(
    cjsMod.canAutoIndexParsedLibraryItem({ ...baseItem, ragEnabled: false }, { ragAutoIndexAfterParse: true }),
    false,
  );
  assert.equal(
    cjsMod.canAutoIndexParsedLibraryItem(
      { ...baseItem, primaryAttachmentId: 'orig-1', activeAttachmentId: 'trans-1' },
      { ragAutoIndexAfterParse: true },
    ),
    false,
  );

  // When ragAutoIndexAfterParse === false, scheduleLibraryItemRagIndexing returns null without running indexing.
  const skippedPromise = cjsMod.scheduleLibraryItemRagIndexing({
    item: baseItem,
    settings: { ...baseSettings, ragAutoIndexAfterParse: false },
    embeddingApiKey: '',
    blocks: [],
    mineruPath: '',
    l: pickEn,
  });
  assert.equal(skippedPromise, null);
});

test('libraryRagIndexing delegates MinerU JSON parsing to Worker when available and falls back cleanly in Node env (including disk-path delivery)', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-r2-worker-idx-'));
  const originalWorker = globalThis.Worker;
  try {
    const samplePages = [
      [
        {
          type: 'title',
          content: {
            title_content: [{ type: 'text', content: '1 Hover Aeroacoustics' }],
            level: 1,
          },
        },
        {
          type: 'paragraph',
          content: {
            paragraph_content: [
              { type: 'text', content: 'Rotor tip vortex interaction dominates broadband acoustic radiation in hover.' },
            ],
          },
        },
      ],
    ];
    const sampleJsonText = JSON.stringify(samplePages);
    const contentJsonPath = path.join(tmpDir, 'content_list_v2.json');
    const markdownPath = path.join(tmpDir, 'full.md');
    await fsp.writeFile(contentJsonPath, sampleJsonText, 'utf8');
    await fsp.writeFile(
      markdownPath,
      '# 1 Hover Aeroacoustics\n\nRotor tip vortex interaction dominates broadband acoustic radiation in hover.',
      'utf8',
    );

    // 1. Node environment fallback (Worker === undefined) + disk-path-delivered MinerU output
    const cjsMod = await loadLibraryRagIndexingCjs();
    assert.equal(typeof globalThis.Worker, 'undefined');

    const fallbackBlocks = await cjsMod.parseMineruBlocksForIndexing(sampleJsonText, {
      sourcePath: contentJsonPath,
    });
    assert.equal(fallbackBlocks.length, 2);
    assert.equal(fallbackBlocks[0].type, 'title');

    const diskPrepared = await cjsMod.prepareLibraryPaperMineruSource({
      item: makeWorkspaceItem('disk-fallback'),
      settings: {
        ragSourceMode: 'mineru-markdown',
        mineruCacheDir: tmpDir,
      },
      // Simulate deliveredByPath: true (no pre-parsed blocks, no inline JSON/markdown strings)
      contentJsonPath,
      markdownPath,
      l: pickEn,
      deps: {
        readRepairPatch: async () => ({ sourceSignature: '', patch: null }),
        readParseEdits: async () => ({ blocks: {}, updatedAt: 0 }),
        readTextFile: async (filePath: string) => await fsp.readFile(filePath, 'utf8').catch(() => null),
      },
    });
    assert.ok(diskPrepared.mineruSource, 'disk-delivered MinerU files must produce a valid RAG source');
    assert.ok(diskPrepared.mineruSource.chunks.length > 0);
    assert.ok(
      diskPrepared.mineruSource.chunks.some((c: { text: string }) => c.text.includes('Rotor tip vortex interaction')),
    );

    // 2. Worker-available environment: mock globalThis.Worker and verify mineruParseWorker dispatches via Worker.postMessage
    const postedPayloads: Array<{ id: number; jsonText: string; sourcePath?: string }> = [];
    class FakeMineruWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      url: URL | string;
      options?: WorkerOptions;
      constructor(url: URL | string, options?: WorkerOptions) {
        this.url = url;
        this.options = options;
      }
      postMessage(data: { id: number; jsonText: string; sourcePath?: string }) {
        postedPayloads.push(data);
        const parsed = JSON.parse(data.jsonText);
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: data.id,
              ok: true,
              done: true,
              pages: parsed,
              segmentIndex: 0,
              totalSegments: 1,
              metadata: { pageCount: parsed.length, blockCount: parsed[0].length, sourcePath: data.sourcePath },
              outlineIndex: [],
            },
          } as MessageEvent);
        });
      }
      terminate() {}
    }

    (globalThis as unknown as { Worker: unknown }).Worker = FakeMineruWorker;
    const esmMod = await loadLibraryRagIndexingEsm(tmpDir);

    const workerPrepared = await esmMod.prepareLibraryPaperMineruSource({
      item: makeWorkspaceItem('worker-path'),
      settings: {
        ragSourceMode: 'mineru-markdown',
        mineruCacheDir: tmpDir,
      },
      contentJsonPath,
      markdownPath,
      l: pickEn,
      deps: {
        readRepairPatch: async () => ({ sourceSignature: '', patch: null }),
        readParseEdits: async () => ({ blocks: {}, updatedAt: 0 }),
        readTextFile: async (filePath: string) => await fsp.readFile(filePath, 'utf8').catch(() => null),
      },
    });

    assert.equal(postedPayloads.length, 1, 'indexing must delegate MinerU JSON parsing to Worker when Worker is available');
    assert.equal(postedPayloads[0].sourcePath, contentJsonPath);
    assert.equal(postedPayloads[0].jsonText, sampleJsonText);
    assert.ok(workerPrepared.mineruSource);
    assert.equal(
      workerPrepared.mineruSource.sourceSignature,
      diskPrepared.mineruSource.sourceSignature,
      'Worker and synchronous fallback paths must produce identical RAG signatures',
    );
  } finally {
    if (originalWorker === undefined) {
      delete (globalThis as unknown as { Worker?: unknown }).Worker;
    } else {
      globalThis.Worker = originalWorker;
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
