import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';

import { selectRagBatchTargets } from '../src/services/ragIndexStatus.ts';
import { MINERU_RAG_EXTRACTOR_VERSION } from '../src/shared/ragIndexVersions.ts';
import { computeBlockFingerprintFromParts } from '../src/shared/parseEditFingerprint.cjs';
import { computeRepairBlockOrigHash } from '../src/shared/pdfjsBlockRepairCore.cjs';
import type { PositionedMineruBlock, RagDocumentIndexStatus, WorkspaceItem } from '../src/types/reader.ts';

test.after(stopEsbuild);

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeRequire = createRequire(import.meta.url);
const pickEn = <T,>(_zh: T, en: T): T => en;

async function loadLibraryRagIndexing() {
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
  loader(mod.exports, nodeRequire, mod);
  return mod.exports;
}

function makeItem(id = 'paper-d7'): WorkspaceItem {
  return {
    workspaceId: `ws-${id}`,
    groupKey: `group-${id}`,
    itemKey: id,
    source: 'native-library',
    title: 'Sample Aeroacoustics Study',
    creators: 'A. Author',
    itemType: 'journalArticle',
    authors: [{ name: 'A. Author' }],
    year: '2026',
    attachmentKey: `att-${id}`,
    localPdfPath: `/tmp/${id}.pdf`,
    ragEnabled: true,
  };
}

function makeBlocks(text: string): PositionedMineruBlock[] {
  return [
    {
      blockId: 'page-1-block-1',
      type: 'paragraph',
      pageIndex: 0,
      blockIndex: 0,
      bbox: [10, 10, 200, 40],
      content: {
        paragraph_content: [{ type: 'text', content: text }],
      },
    },
  ];
}

const baseSettings = {
  ragSourceMode: 'mineru-markdown' as const,
  mineruCacheDir: '/tmp/mineru-cache',
};

test('F6 / Decision D7: MINERU_RAG_EXTRACTOR_VERSION stays at mineru-chunks-v6 (no silent global recompute)', () => {
  assert.equal(MINERU_RAG_EXTRACTOR_VERSION, 'mineru-chunks-v6');
});

test('F6 / Decision D7: selectRagBatchTargets parse-updated picks only ready/stale parsed papers', () => {
  const selection = selectRagBatchTargets(
    [
      { paperId: 'p-ready', ragEnabled: true, mineruParsed: true, status: 'ready' },
      { paperId: 'p-stale', ragEnabled: true, mineruParsed: true, status: 'stale' },
      { paperId: 'p-none', ragEnabled: true, mineruParsed: true, status: 'none' },
      { paperId: 'p-failed', ragEnabled: true, mineruParsed: true, status: 'failed' },
      { paperId: 'p-pending', ragEnabled: true, mineruParsed: true, status: 'pending' },
      { paperId: 'p-unparsed', ragEnabled: true, mineruParsed: false, status: 'ready' },
      { paperId: 'p-excluded', ragEnabled: false, mineruParsed: true, status: 'ready' },
    ],
    'parse-updated',
  );

  assert.deepEqual(selection.candidateIds, ['p-ready', 'p-stale']);
  assert.equal(selection.skipped.unparsed, 1);
  assert.equal(selection.skipped.excluded, 1);
  assert.equal(selection.skipped.pending, 1);
  assert.equal(selection.skipped.other, 2);
});

test('F6 / Decision D7: inspectLibraryPaperMineruRagRefresh detects PDF.js repairs, manual edits, and extractor drift locally with zero embedding calls', async () => {
  const { inspectLibraryPaperMineruRagRefresh, prepareLibraryPaperMineruSource } =
    await loadLibraryRagIndexing();
  const item = makeItem();
  const rawBlocks = makeBlocks('Boundary layer e\uFFFDect on rotor broadband noise generation in hover.');
  const mineruPath = '/tmp/paper-d7/content_list_v2.json';

  const noSidecarDeps = {
    readRepairPatch: async () => ({ sourceSignature: 'content_list_v2.json:100:1', patch: null }),
    readParseEdits: async () => ({ blocks: {}, updatedAt: 0 }),
    readTextFile: async () => null,
  };

  // Baseline stored signature computed before any PDF.js repair or manual edit
  const baseline = await prepareLibraryPaperMineruSource({
    item,
    settings: baseSettings,
    blocks: rawBlocks,
    mineruPath,
    l: pickEn,
    deps: noSidecarDeps,
  });
  assert.ok(baseline.mineruSource, 'expected mineru-markdown source');

  const storedReadyStatus: RagDocumentIndexStatus = {
    documentKey: item.itemKey,
    sourceType: 'mineru-markdown',
    sourceSignature: baseline.mineruSource.sourceSignature,
    extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
    status: 'ready',
    embeddingModelKey: 'model-v1',
    embeddingDimension: 1536,
    totalChunkCount: baseline.mineruSource.chunks.length,
    chunkCount: baseline.mineruSource.chunks.length,
    indexedChunkCount: baseline.mineruSource.chunks.length,
    indexedAt: Date.now(),
  };

  // 1. No change -> up-to-date
  const upToDate = await inspectLibraryPaperMineruRagRefresh({
    item,
    settings: baseSettings,
    blocks: rawBlocks,
    mineruPath,
    existingStatuses: [storedReadyStatus],
    l: pickEn,
    deps: noSidecarDeps,
  });
  assert.equal(upToDate.needsRefresh, false);
  assert.equal(upToDate.reason, 'up-to-date');

  // 2. PDF.js repair patch fixes U+FFFD -> signature-changed + hasPdfjsRepairPatch
  const origHash = computeRepairBlockOrigHash(rawBlocks[0]);
  const pdfjsRepaired = await inspectLibraryPaperMineruRagRefresh({
    item,
    settings: baseSettings,
    blocks: rawBlocks,
    mineruPath,
    existingStatuses: [storedReadyStatus],
    l: pickEn,
    deps: {
      ...noSidecarDeps,
      readRepairPatch: async () => ({
        sourceSignature: 'content_list_v2.json:100:1',
        patch: {
          schemaVersion: 1,
          sourceSignature: 'content_list_v2.json:100:1',
          blocks: {
            'page-1-block-1': {
              origHash,
              spans: {
                'paragraph_content.0.content':
                  'Boundary layer effect on rotor broadband noise generation in hover.',
              },
            },
          },
        },
      }),
    },
  });
  assert.equal(pdfjsRepaired.needsRefresh, true);
  assert.equal(pdfjsRepaired.reason, 'signature-changed');
  assert.equal(pdfjsRepaired.hasPdfjsRepairPatch, true);
  assert.equal(pdfjsRepaired.hasParseEdits, false);

  // 3. Manual parse edit changes block text -> signature-changed + hasParseEdits
  const blockHash = computeBlockFingerprintFromParts(
    'paragraph',
    'Boundary layer e\uFFFDect on rotor broadband noise generation in hover.',
    '',
  );
  const parseEdited = await inspectLibraryPaperMineruRagRefresh({
    item,
    settings: baseSettings,
    blocks: rawBlocks,
    mineruPath,
    existingStatuses: [storedReadyStatus],
    l: pickEn,
    deps: {
      ...noSidecarDeps,
      readParseEdits: async () => ({
        version: 1,
        updatedAt: new Date().toISOString(),
        blocks: {
          'page-1-block-1': {
            hash: blockHash,
            text: 'Boundary layer effect on rotor acoustics (manually corrected).',
          },
        },
      }),
    },
  });
  assert.equal(parseEdited.needsRefresh, true);
  assert.equal(parseEdited.reason, 'signature-changed');
  assert.equal(parseEdited.hasParseEdits, true);

  // 4. Older extractor version -> extractor-changed
  const oldExtractor = await inspectLibraryPaperMineruRagRefresh({
    item,
    settings: baseSettings,
    blocks: rawBlocks,
    mineruPath,
    existingStatuses: [{ ...storedReadyStatus, extractorVersion: 'mineru-chunks-v5' }],
    l: pickEn,
    deps: noSidecarDeps,
  });
  assert.equal(oldExtractor.needsRefresh, true);
  assert.equal(oldExtractor.reason, 'extractor-changed');

  // 5. Not-ready status -> not-ready
  const notReady = await inspectLibraryPaperMineruRagRefresh({
    item,
    settings: baseSettings,
    blocks: rawBlocks,
    mineruPath,
    existingStatuses: [{ ...storedReadyStatus, status: 'failed' }],
    l: pickEn,
    deps: noSidecarDeps,
  });
  assert.equal(notReady.needsRefresh, false);
  assert.equal(notReady.reason, 'not-ready');
});
