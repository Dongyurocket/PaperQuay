import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { loadSqliteVec } = require('../electron/shared/sqliteVec.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const {
  createRagWorkerStore,
  RAG_WORKER_METHODS,
  READ_ONLY_METHODS,
  BARRIER_METHODS,
} = require('../electron/backend/ragWorkerHost.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const {
  assertPaperAllowsRagIndex,
  createPaperRagLock,
  guardRagIndexCommands,
  isLibraryPaperDocumentKey,
  RAG_INDEX_MISSING_PAPER_MESSAGE,
  withPaperRagLock,
} = require('../electron/backend/ragMembership.cjs');
const {
  VECTOR_TABLE_CHUNK_SIZE,
  quantizeFloat32ToInt8,
  getVectorTableSchemaInfo,
  inspectVectorTableSparsity,
} = require('../electron/backend/rag/schema.cjs');
const { searchFtsChunks, searchVectorChunks } = require('../electron/shared/ragSearch.cjs');
const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
const {
  computeQueryTermCoverage,
  stripChunkMetadataHeader,
} = require('../src/shared/ragQueryUtils.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('../src/shared/ragIndexVersions.cjs');
const {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
} = require('../src/shared/mineruCachePaths.cjs');
const {
  computeRepairBlockOrigHash,
  PDFJS_REPAIR_PATCH_FILENAME,
} = require('../src/shared/pdfjsBlockRepairCore.cjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeRagFixture(t: test.TestContext, options: Record<string, unknown> = {}) {
  const dataDir = makeTempDir('pq-b1-rag-core-');
  const ragDatabasePath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ dataDir, ragDatabasePath }, { deferVectorBackfill: true, ...options });
  t.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  return { dataDir, ragDatabasePath, store };
}

function unitVec(dim: number, seed: number): number[] {
  const out = new Array<number>(dim);
  let state = seed | 0;
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    const val = state / 2147483648;
    out[i] = val;
    normSq += val * val;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < dim; i += 1) {
    out[i] /= norm;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. RAG-01: Default mineru-preferred eviction, hybrid opt-in, reclaimSupersededPdfText (ADR-0003)
// ---------------------------------------------------------------------------

test('RAG-01: mineru-markdown ready evicts superseded pdf-text by default across indexDocument/finalize/stagedRebuild, while hybrid preserves both', (t) => {
  const { ragDatabasePath, store } = makeRagFixture(t);

  // Paper A: index pdf-text first, then mineru-markdown (default mineru-preferred) -> pdf-text evicted.
  store.indexDocument({
    documentKey: 'paper_a',
    title: 'Paper A',
    sourceType: 'pdf-text',
    sourceSignature: 'sig-pdf-a',
    embeddingModelKey: 'model-1',
    totalChunkCount: 1,
    chunks: [{ chunkId: 'pdf-a-0', chunkIndex: 0, pageIndex: 0, text: 'Legacy pdf text alpha', embedding: [1, 0, 0, 0] }],
  });
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_a', sourceType: 'pdf-text' })?.status, 'ready');

  // Commit mineru-markdown under native-library:paper_a alias -> must also evict bare paper_a pdf-text!
  store.indexDocument({
    documentKey: 'native-library:paper_a',
    title: 'Paper A',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-mineru-a',
    embeddingModelKey: 'model-1',
    totalChunkCount: 1,
    chunks: [{ chunkId: 'mineru-a-0', chunkIndex: 0, pageIndex: 0, text: 'Clean MinerU body alpha', embedding: [1, 0, 0, 0] }],
  });

  assert.equal(store.getDocumentIndexStatus({ documentKey: 'native-library:paper_a', sourceType: 'mineru-markdown' })?.status, 'ready');
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_a', sourceType: 'pdf-text' }), null);

  // Verify chunks, FTS5, and vec0 rows for paper_a pdf-text are all gone.
  const ro = new DatabaseSync(ragDatabasePath, { readOnly: true, allowExtension: true });
  ro.enableLoadExtension(true);
  loadSqliteVec(ro);
  ro.enableLoadExtension(false);
  try {
    assert.equal(
      Number(ro.prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = 'paper_a' AND source_type = 'pdf-text'").get().n),
      0,
    );
    assert.equal(
      Number(ro.prepare("SELECT COUNT(*) AS n FROM rag_chunks_fts WHERE rag_chunks_fts MATCH '\"Legacy pdf text\"'").get().n),
      0,
    );
    assert.equal(
      Number(ro.prepare("SELECT COUNT(*) AS n FROM rag_vec_4 WHERE document_key = 'paper_a' AND source_type = 'pdf-text'").get().n),
      0,
    );
  } finally {
    ro.close();
  }

  // Paper B: commitStagedRebuild for mineru-markdown also evicts pdf-text by default.
  store.indexDocument({
    documentKey: 'paper_b',
    title: 'Paper B',
    sourceType: 'pdf-text',
    sourceSignature: 'sig-pdf-b',
    embeddingModelKey: 'model-1',
    totalChunkCount: 1,
    chunks: [{ chunkId: 'pdf-b-0', chunkIndex: 0, pageIndex: 0, text: 'Legacy pdf beta', embedding: [0, 1, 0, 0] }],
  });
  store.prepareStagedRebuild({
    documentKey: 'paper_b',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-mineru-b',
    embeddingModelKey: 'model-1',
    extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
    totalChunkCount: 1,
  });
  store.stageEmbeddedChunks({
    documentKey: 'paper_b',
    sourceType: 'mineru-markdown',
    chunks: [{ chunkId: 'mineru-b-0', chunkIndex: 0, pageIndex: 0, text: 'Staged MinerU beta', embedding: [0, 1, 0, 0] }],
  });
  store.commitStagedRebuild({
    documentKey: 'paper_b',
    title: 'Paper B',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-mineru-b',
    embeddingModelKey: 'model-1',
    extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
    totalChunkCount: 1,
    expectedChunkIds: ['mineru-b-0'],
  });
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_b', sourceType: 'pdf-text' }), null);
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_b', sourceType: 'mineru-markdown' })?.status, 'ready');

  // Paper C: explicit ragSourceMode='hybrid' keeps both sources.
  store.indexDocument({
    documentKey: 'paper_c',
    title: 'Paper C',
    sourceType: 'pdf-text',
    sourceSignature: 'sig-pdf-c',
    embeddingModelKey: 'model-1',
    totalChunkCount: 1,
    chunks: [{ chunkId: 'pdf-c-0', chunkIndex: 0, pageIndex: 0, text: 'Hybrid pdf gamma', embedding: [0, 0, 1, 0] }],
  });
  store.indexDocument({
    documentKey: 'paper_c',
    title: 'Paper C',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-mineru-c',
    embeddingModelKey: 'model-1',
    totalChunkCount: 1,
    ragSourceMode: 'hybrid',
    chunks: [{ chunkId: 'mineru-c-0', chunkIndex: 0, pageIndex: 0, text: 'Hybrid mineru gamma', embedding: [0, 0, 1, 0] }],
  });
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_c', sourceType: 'pdf-text' })?.status, 'ready');
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_c', sourceType: 'mineru-markdown' })?.status, 'ready');
});

test('RAG-01: reclaimSupersededPdfText supports dryRun and strictly skips paused (rag_enabled=0) papers per ADR-0003', (t) => {
  const { store } = makeRagFixture(t);

  for (const id of ['paper_active', 'paper_paused', 'paper_pdf_only']) {
    store.indexDocument({
      documentKey: id,
      title: id,
      sourceType: 'pdf-text',
      sourceSignature: `sig-pdf-${id}`,
      embeddingModelKey: 'model-1',
      totalChunkCount: 1,
      chunks: [{ chunkId: `pdf-${id}`, chunkIndex: 0, pageIndex: 0, text: `PDF content for ${id}`, embedding: [1, 0, 0, 0] }],
    });
  }
  for (const id of ['paper_active', 'paper_paused']) {
    store.indexDocument({
      documentKey: `native-library:${id}`,
      title: id,
      sourceType: 'mineru-markdown',
      sourceSignature: `sig-mineru-${id}`,
      embeddingModelKey: 'model-1',
      totalChunkCount: 1,
      ragSourceMode: 'hybrid',
      chunks: [{ chunkId: `mineru-${id}`, chunkIndex: 0, pageIndex: 0, text: `MinerU content for ${id}`, embedding: [1, 0, 0, 0] }],
    });
  }

  const preview = store.reclaimSupersededPdfText({
    dryRun: true,
    pausedPaperIds: ['paper_paused'],
  });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.reclaimedPapers, ['paper_active']);
  assert.equal(preview.reclaimedCount, 1);
  assert.equal(preview.reclaimedChunks, 1);
  assert.ok(preview.estimatedReclaimableBytes > 0);
  assert.equal(preview.freedBytes, 0);
  assert.deepEqual(preview.skippedPausedPapers, ['paper_paused']);
  assert.equal(preview.skippedPausedCount, 1);
  // Dry-run must not mutate anything.
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_active', sourceType: 'pdf-text' })?.status, 'ready');

  const applied = store.reclaimSupersededPdfText({
    dryRun: false,
    pausedPaperIds: ['native-library:paper_paused'],
  });
  assert.equal(applied.dryRun, false);
  assert.deepEqual(applied.reclaimedPapers, ['paper_active']);
  assert.equal(applied.reclaimedCount, 1);
  assert.ok(applied.freedBytes > 0);
  assert.deepEqual(applied.skippedPausedPapers, ['paper_paused']);

  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_active', sourceType: 'pdf-text' }), null);
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'native-library:paper_active', sourceType: 'mineru-markdown' })?.status, 'ready');
  // ADR-0003: Paused paper retains its preserved pdf-text and mineru-markdown indexes untouched!
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_paused', sourceType: 'pdf-text' })?.status, 'ready');
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'native-library:paper_paused', sourceType: 'mineru-markdown' })?.status, 'ready');
  // PDF-only paper retains its pdf-text fallback untouched!
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_pdf_only', sourceType: 'pdf-text' })?.status, 'ready');
});

// ---------------------------------------------------------------------------
// 2. RAG-02: searchVectorChunks excludes pdf-text when mineru-markdown ready + pre-slice dedupe
// ---------------------------------------------------------------------------

test('RAG-02: searchVectorChunks excludes superseded pdf-text and retrieveDocumentChunks + search_evidence dedupe before top-K slice', async (t) => {
  const { ragDatabasePath, store } = makeRagFixture(t);

  // Dual-source paper A (hybrid) + pdf-only paper B.
  store.indexDocument({
    documentKey: 'paper_dual',
    title: 'Dual Paper',
    sourceType: 'pdf-text',
    sourceSignature: 'sig-pdf-dual',
    embeddingModelKey: 'model-1',
    totalChunkCount: 2,
    chunks: [
      { chunkId: 'pdf-p0', chunkIndex: 0, pageIndex: 0, text: 'hover acoustic blade vortex interaction twin page', embedding: [1, 0, 0, 0] },
      { chunkId: 'pdf-p1', chunkIndex: 1, pageIndex: 1, text: 'secondary pdf page one', embedding: [0.2, 0.9, 0, 0] },
    ],
  });
  store.indexDocument({
    documentKey: 'paper_dual',
    title: 'Dual Paper',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-mineru-dual',
    embeddingModelKey: 'model-1',
    totalChunkCount: 2,
    ragSourceMode: 'hybrid',
    chunks: [
      { chunkId: 'mineru-p0', chunkIndex: 0, pageIndex: 0, text: 'hover acoustic blade vortex interaction twin page', embedding: [0.99, 0.1, 0, 0] },
      { chunkId: 'mineru-p1', chunkIndex: 1, pageIndex: 1, text: 'hover acoustic trailing edge serration reduction', embedding: [0.85, 0.5, 0, 0] },
    ],
  });
  store.indexDocument({
    documentKey: 'paper_pdf_only',
    title: 'PDF Only',
    sourceType: 'pdf-text',
    sourceSignature: 'sig-pdf-only',
    embeddingModelKey: 'model-1',
    totalChunkCount: 1,
    chunks: [
      { chunkId: 'only-p0', chunkIndex: 0, pageIndex: 0, text: 'hover acoustic rotorcraft experiment', embedding: [0.7, 0.7, 0, 0] },
    ],
  });

  // Direct searchVectorChunks check: paper_dual must never return pdf-text unless sourceType is pinned.
  const ro = new DatabaseSync(ragDatabasePath, { readOnly: true, allowExtension: true });
  ro.enableLoadExtension(true);
  loadSqliteVec(ro);
  ro.enableLoadExtension(false);
  try {
    const vecHits = searchVectorChunks(ro, {
      queryVector: [1, 0, 0, 0],
      dimension: 4,
      limit: 10,
      modelKey: 'model-1',
      requireReady: true,
    });
    assert.ok(vecHits.some((row: any) => row.documentKey === 'paper_dual' && row.sourceType === 'mineru-markdown'));
    assert.ok(vecHits.some((row: any) => row.documentKey === 'paper_pdf_only' && row.sourceType === 'pdf-text'));
    assert.equal(
      vecHits.some((row: any) => row.documentKey === 'paper_dual' && row.sourceType === 'pdf-text'),
      false,
      'eligiblePairs must exclude pdf-text for papers with ready mineru-markdown',
    );
    // Explicit sourceType='pdf-text' still works when pinned.
    const pinnedPdf = searchVectorChunks(ro, {
      queryVector: [1, 0, 0, 0],
      dimension: 4,
      documentKey: 'paper_dual',
      sourceType: 'pdf-text',
      limit: 5,
      modelKey: 'model-1',
      requireReady: true,
    });
    assert.equal(pinnedPdf.length, 2);
  } finally {
    ro.close();
  }

  // retrieveDocumentChunks with topK=2 must dedupe twin page 0 BEFORE slicing so both page 0 and page 1 fit!
  const retrieved = store.retrieveDocumentChunks({
    documentKey: 'paper_dual',
    queryEmbedding: [1, 0, 0, 0],
    queryText: 'hover acoustic blade vortex interaction twin page',
    embeddingModelKey: 'model-1',
    topK: 2,
  });
  assert.equal(retrieved.length, 2);
  assert.equal(retrieved.filter((row: any) => row.pageIndex === 0).length, 1);
  assert.equal(retrieved[0].sourceType, 'mineru-markdown');
  assert.ok(retrieved.some((row: any) => row.pageIndex === 1 && row.sourceType === 'mineru-markdown'));

  // Adaptive search_evidence must never allocate twin [S1]/[S2] handles for the same page!
  const box = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:paper_dual',
    ragStore: {
      retrieveKeywordChunks: () => [
        { documentKey: 'paper_dual', sourceType: 'mineru-markdown', chunkId: 'm0', pageIndex: 0, text: 'MinerU page 1 text', channels: ['fts'] },
        { documentKey: 'native-library:paper_dual', sourceType: 'pdf-text', chunkId: 'p0', pageIndex: 0, text: 'PDF twin page 1 text', channels: ['fts'] },
        { documentKey: 'paper_dual', sourceType: 'mineru-markdown', chunkId: 'm1', pageIndex: 1, text: 'MinerU page 2 text', channels: ['fts'] },
      ],
    },
  });
  const searchRes = await box.execute('search_evidence', { query: 'hover', mode: 'keyword', limit: 2 });
  assert.equal(searchRes.evidence.length, 2);
  assert.deepEqual(searchRes.evidence.map((e: any) => e.chunkId), ['m0', 'm1']);
  assert.deepEqual(searchRes.evidence.map((e: any) => e.citationId), ['S1', 'S2']);
  box.close();
});

// ---------------------------------------------------------------------------
// 3. RAG-03: chunk_size=32, source_type partitioning, opt-in int8 quantization & migration
// ---------------------------------------------------------------------------

test('RAG-03: vec0 uses chunk_size=32 with source_type partitioning and supports offline int8 quantization migration', (t) => {
  const { ragDatabasePath, store } = makeRagFixture(t);
  assert.equal(VECTOR_TABLE_CHUNK_SIZE, 32);

  // Verify absmax int8 quantization preserves cosine accuracy at 1024 dimensions.
  const dim = 1024;
  const vA = unitVec(dim, 101);
  const vNoise = unitVec(dim, 202);
  const vB = vA.map((x, idx) => 0.75 * x + 0.25 * vNoise[idx]);
  const qA = quantizeFloat32ToInt8(vA);
  const qB = quantizeFloat32ToInt8(vB);
  const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
    let s = 0; let na = 0; let nb = 0;
    for (let i = 0; i < a.length; i += 1) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return s / (Math.sqrt(na) * Math.sqrt(nb));
  };
  assert.ok(Math.abs(dot(vA, vB) - dot(qA, qB)) < 0.002, 'absmax int8 cosine error must be < 0.002 at 1024d');

  // Seed 20 distinct notes + 10 distinct papers (default float32 per D1).
  const vecDim = 64;
  for (let i = 0; i < 20; i += 1) {
    store.indexDocument({
      documentKey: `note:n-${i}`,
      title: `Note ${i}`,
      sourceType: 'note',
      sourceSignature: `sig-n-${i}`,
      embeddingModelKey: 'model-64',
      totalChunkCount: 1,
      chunks: [{ chunkId: `nc-${i}`, chunkIndex: 0, text: `Note text ${i}`, embedding: unitVec(vecDim, 1000 + i) }],
    });
  }
  for (let i = 0; i < 10; i += 1) {
    store.indexDocument({
      documentKey: `paper_q_${i}`,
      title: `Paper ${i}`,
      sourceType: 'mineru-markdown',
      sourceSignature: `sig-p-${i}`,
      embeddingModelKey: 'model-64',
      totalChunkCount: 2,
      chunks: [
        { chunkId: `pc-${i}-0`, chunkIndex: 0, pageIndex: 0, text: `Paper ${i} abstract rotorcraft`, embedding: unitVec(vecDim, 2000 + i) },
        { chunkId: `pc-${i}-1`, chunkIndex: 1, pageIndex: 1, text: `Paper ${i} methods section`, embedding: unitVec(vecDim, 3000 + i) },
      ],
    });
  }

  // Confirm default schema is float32, chunk_size=32, source_type partitioned (NOT 30 per-doc partitions!).
  const ro = new DatabaseSync(ragDatabasePath, { readOnly: true, allowExtension: true });
  ro.enableLoadExtension(true);
  loadSqliteVec(ro);
  ro.enableLoadExtension(false);
  try {
    const schemaInfo = getVectorTableSchemaInfo(ro, vecDim);
    assert.equal(schemaInfo.quantization, 'float32');
    assert.equal(schemaInfo.chunkSize, 32);
    assert.equal(schemaInfo.legacyPartitionSchema, false);
    const sparsity = inspectVectorTableSparsity(ro, vecDim);
    assert.equal(sparsity.liveSlots, 40);
    // 20 notes fit in 1 slab (32 slots) + 20 paper chunks fit in 1 slab (32 slots) = 2 slabs total!
    assert.equal(sparsity.allocatedChunks, 2);
  } finally {
    ro.close();
  }

  // Dry-run int8 migration does not mutate.
  const dryMig = store.migrateVectorQuantization({ targetQuantization: 'int8', dryRun: true });
  assert.equal(dryMig.dryRun, true);
  assert.deepEqual(dryMig.migratedDimensions, [vecDim]);
  assert.equal(dryMig.migratedRows, 40);
  assert.ok(dryMig.estimatedSavingsBytes > 0);
  assert.equal(store.storageStats().vectorInfo.quantization, 'float32');

  // Execute offline int8 migration (zero re-embedding).
  const mig = store.migrateVectorQuantization({ targetQuantization: 'int8' });
  assert.equal(mig.dryRun, false);
  assert.deepEqual(mig.migratedDimensions, [vecDim]);
  assert.equal(mig.migratedRows, 40);
  assert.equal(store.storageStats().vectorInfo.quantization, 'int8');

  // Retrieval works for papers AND notes after int8 migration!
  const targetPaperVec = unitVec(vecDim, 2003);
  const paperHits = store.retrieveDocumentChunks({
    documentKey: 'paper_q_3',
    queryEmbedding: targetPaperVec,
    queryText: 'abstract rotorcraft',
    embeddingModelKey: 'model-64',
    topK: 2,
  });
  assert.equal(paperHits[0]?.chunkId, 'pc-3-0');

  const targetNoteVec = unitVec(vecDim, 1007);
  const noteHits = store.retrieveNoteVectors({
    queryEmbedding: targetNoteVec,
    modelKey: 'model-64',
    documents: Array.from({ length: 20 }, (_, i) => ({ id: `n-${i}`, signature: `sig-n-${i}` })),
    limit: 3,
  });
  assert.equal(noteHits[0]?.id, 'n-7');

  // Subsequent indexDocument writes auto-encode to int8 and are retrievable!
  const newVec = unitVec(vecDim, 9999);
  store.indexDocument({
    documentKey: 'paper_q_new',
    title: 'New Int8 Paper',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-new',
    embeddingModelKey: 'model-64',
    totalChunkCount: 1,
    chunks: [{ chunkId: 'new-0', chunkIndex: 0, pageIndex: 0, text: 'Fresh int8 indexed body', embedding: newVec }],
  });
  const newHits = store.retrieveDocumentChunks({
    documentKey: 'paper_q_new',
    queryEmbedding: newVec,
    embeddingModelKey: 'model-64',
    topK: 1,
  });
  assert.equal(newHits[0]?.chunkId, 'new-0');

  // Document similarities (pooling from int8 vec0) still work cleanly.
  const sims = store.listDocumentSimilarities({ embeddingModelKey: 'model-64', k: 5 });
  assert.ok(Array.isArray(sims));

  // Migrating back to float32 also works cleanly.
  const back = store.migrateVectorQuantization({ targetQuantization: 'float32' });
  assert.deepEqual(back.migratedDimensions, [vecDim]);
  assert.equal(store.storageStats().vectorInfo.quantization, 'float32');
});

// ---------------------------------------------------------------------------
// 4. RAG-04: ragMembership rejects missing paper_* + withPaperRagLock + pruneOrphanRagIndexes
// ---------------------------------------------------------------------------

test('RAG-04: assertPaperAllowsRagIndex rejects missing paper_* / native-library:*, withPaperRagLock serializes, and pruneOrphanRagIndexes cleans orphans', async (t) => {
  const dataDir = makeTempDir('pq-b1-rag-04-');
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
  const libraryStore = createLibraryStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true });
  t.after(() => {
    ragStore.close();
    libraryStore.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  // Seed one active paper.
  const lib = libraryStore.load();
  lib.papers.push({
    id: 'paper_alive_1',
    title: 'Alive Paper',
    titleZh: null, year: '2026', publication: null, doi: null, url: null,
    abstractText: null, keywords: [], importedAt: 1, updatedAt: 1, lastReadAt: null,
    readingProgress: 0, isFavorite: false, userNote: null, aiSummary: null, citation: null,
    source: 'local', sortOrder: 0, authors: [], tags: [], categoryIds: [], attachments: [],
  });
  libraryStore.save(lib);

  assert.equal(isLibraryPaperDocumentKey('paper_deleted_99'), true);
  assert.equal(isLibraryPaperDocumentKey('native-library:paper_deleted_99'), true);
  assert.equal(isLibraryPaperDocumentKey('standalone:/tmp/a.pdf'), false);
  assert.equal(isLibraryPaperDocumentKey('note:n1'), false);

  // Missing paper_* and native-library:* must be rejected.
  assert.throws(
    () => assertPaperAllowsRagIndex(libraryStore, { documentKey: 'paper_deleted_99', sourceType: 'mineru-markdown' }),
    new RegExp(RAG_INDEX_MISSING_PAPER_MESSAGE),
  );
  assert.throws(
    () => assertPaperAllowsRagIndex(libraryStore, { documentKey: 'native-library:paper_deleted_99', sourceType: 'pdf-text' }),
    /rag_index_excluded/,
  );
  // Existing enabled paper, notes, and standalone docs remain allowed.
  assert.doesNotThrow(() =>
    assertPaperAllowsRagIndex(libraryStore, { documentKey: 'paper_alive_1', sourceType: 'mineru-markdown' }),
  );
  assert.doesNotThrow(() =>
    assertPaperAllowsRagIndex(libraryStore, { documentKey: 'note:n1', sourceType: 'note' }),
  );
  assert.doesNotThrow(() =>
    assertPaperAllowsRagIndex(libraryStore, { documentKey: 'standalone:local.pdf', sourceType: 'pdf-text' }),
  );

  // Direct exported withPaperRagLock serializes same paperId.
  const order: string[] = [];
  const lock = createPaperRagLock();
  assert.equal(typeof withPaperRagLock, 'function');
  await Promise.all([
    lock.withPaperRagLock('paper_alive_1', async () => {
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 20));
      order.push('end-1');
    }),
    lock.withPaperRagLock('paper_alive_1', async () => {
      order.push('start-2');
      order.push('end-2');
    }),
  ]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);

  // Guarded command blocks missing paper_* writes too.
  const commands: Record<string, (args: any) => Promise<void>> = {
    async rag_index_document({ request }) {
      ragStore.indexDocument(request);
    },
  };
  guardRagIndexCommands(commands, { store: libraryStore, withPaperRagLock: lock.withPaperRagLock });
  await assert.rejects(
    () => commands.rag_index_document({
      request: {
        documentKey: 'paper_ghost_1',
        title: 'Ghost',
        sourceType: 'mineru-markdown',
        sourceSignature: 's',
        embeddingModelKey: 'm',
        totalChunkCount: 1,
        chunks: [{ chunkId: 'g-0', chunkIndex: 0, text: 'ghost', embedding: [1, 0, 0, 0] }],
      },
    }),
    /rag_index_excluded/,
  );

  // Seed alive paper + orphan papers + note + standalone into ragStore, then prune orphans.
  for (const [docKey, src] of [
    ['paper_alive_1', 'mineru-markdown'],
    ['paper_orphan_1', 'mineru-markdown'],
    ['native-library:paper_orphan_2', 'pdf-text'],
    ['note:keep-1', 'note'],
    ['standalone:/tmp/local.pdf', 'pdf-text'],
  ] as const) {
    ragStore.indexDocument({
      documentKey: docKey,
      title: docKey,
      sourceType: src,
      sourceSignature: `sig-${docKey}`,
      embeddingModelKey: 'm1',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c-0', chunkIndex: 0, text: `body ${docKey}`, embedding: [1, 0, 0, 0] }],
    });
  }

  assert.throws(() => ragStore.pruneOrphanRagIndexes({}), /activePaperIds/);

  const dry = ragStore.pruneOrphanRagIndexes({ activePaperIds: ['paper_alive_1'], dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.orphanPaperIds, ['paper_orphan_1', 'paper_orphan_2']);
  assert.equal(dry.prunedIndexCount, 2);
  assert.equal(dry.prunedChunkCount, 2);
  assert.equal(dry.freedBytes, 0);
  assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'paper_orphan_1', sourceType: 'mineru-markdown' })?.status, 'ready');

  const pruned = ragStore.pruneOrphanRagIndexes({ activePaperIds: ['paper_alive_1'], dryRun: false });
  assert.equal(pruned.dryRun, false);
  assert.deepEqual(pruned.orphanPaperIds, ['paper_orphan_1', 'paper_orphan_2']);
  assert.equal(pruned.prunedIndexCount, 2);
  assert.ok(pruned.freedBytes > 0);

  assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'paper_orphan_1', sourceType: 'mineru-markdown' }), null);
  assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'native-library:paper_orphan_2', sourceType: 'pdf-text' }), null);
  assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'paper_alive_1', sourceType: 'mineru-markdown' })?.status, 'ready');
  assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'note:keep-1', sourceType: 'note' })?.status, 'ready');
  assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'standalone:/tmp/local.pdf', sourceType: 'pdf-text' })?.status, 'ready');
});

// ---------------------------------------------------------------------------
// 5. RAG-05: Repeated compaction on >20% sparse holes, force, ENOSPC guard, side-db cleanup, storageStats
// ---------------------------------------------------------------------------

test('RAG-05: compactStorage re-triggers on >20% sparse holes (no one-time skip), enforces disk check, cleans side-db, and storageStats breaks down bytes', (t) => {
  const { dataDir, ragDatabasePath, store } = makeRagFixture(t);

  // Seed 8 papers × 16 chunks = 128 chunks (4 slabs of 32; every slab holds 2 papers
  // so deleting alternate papers leaves 50% scattered holes inside every slab!).
  for (let p = 0; p < 8; p += 1) {
    const chunks = Array.from({ length: 16 }, (_, idx) => ({
      chunkId: `p${p}-c${idx}`,
      chunkIndex: idx,
      pageIndex: idx % 4,
      text: `Paper ${p} chunk ${idx} aerodynamic analysis text`,
      embedding: unitVec(16, p * 100 + idx + 1),
    }));
    store.indexDocument({
      documentKey: `paper_c_${p}`,
      title: `Compact Paper ${p}`,
      sourceType: 'mineru-markdown',
      sourceSignature: `sig-${p}`,
      embeddingModelKey: 'model-16',
      totalChunkCount: chunks.length,
      chunks,
    });
  }

  // Add dual-source on paper_c_0 (active), paused paper_c_1, and orphan paper_orphan_x.
  store.indexDocument({
    documentKey: 'paper_c_0',
    title: 'Compact Paper 0',
    sourceType: 'pdf-text',
    sourceSignature: 'sig-pdf-0',
    embeddingModelKey: 'model-16',
    totalChunkCount: 4,
    ragSourceMode: 'hybrid',
    chunks: Array.from({ length: 4 }, (_, idx) => ({
      chunkId: `pdf0-${idx}`,
      chunkIndex: idx,
      pageIndex: idx,
      text: `Legacy pdf text ${idx}`,
      embedding: unitVec(16, 700 + idx),
    })),
  });
  store.indexDocument({
    documentKey: 'paper_orphan_x',
    title: 'Orphan Paper',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-orphan',
    embeddingModelKey: 'model-16',
    totalChunkCount: 4,
    chunks: Array.from({ length: 4 }, (_, idx) => ({
      chunkId: `orph-${idx}`,
      chunkIndex: idx,
      pageIndex: idx,
      text: `Orphan chunk ${idx}`,
      embedding: unitVec(16, 800 + idx),
    })),
  });

  // Verify detailed storageStats breakdown.
  const stats = store.storageStats({
    activePaperIds: Array.from({ length: 8 }, (_, i) => `paper_c_${i}`),
    pausedPaperIds: ['paper_c_1'],
    topN: 3,
  });
  assert.ok(stats.fileBytes > 0);
  assert.ok(stats.totalBytes >= stats.fileBytes);
  assert.ok(stats.walBytes >= 0);
  assert.ok(stats.activeBytes > 0);
  assert.ok(stats.pausedBytes > 0);
  assert.equal(stats.pausedPaperCount, 1);
  assert.equal(stats.dualSourceCount, 1);
  assert.ok(stats.dualSourceBytes > 0);
  assert.equal(stats.orphanCount, 1);
  assert.equal(stats.orphanPaperCount, 1);
  assert.ok(stats.orphanBytes > 0);
  assert.equal(stats.topPapers.length, 3);
  assert.equal(stats.topPapers[0].paperId, 'paper_c_0');
  assert.equal(stats.topPapers[0].hasDualSource, true);
  assert.equal(stats.vectorInfo.primaryDimension, 16);
  assert.equal(stats.vectorInfo.quantization, 'float32');
  assert.ok(stats.vectorInfo.estimatedInt8SavingsBytes > 0);

  // Disk space safety check must reject when availableDiskBytes is insufficient.
  assert.throws(
    () => store.compactStorage({ force: true, availableDiskBytes: 1 }),
    (error: any) => error?.code === 'ENOSPC_COMPACT',
  );

  // Delete alternate papers (1, 3, 5, 7 -> 64 chunks scattered across all 4 slabs -> >45% holes) -> 1st compaction repacks!
  for (const idx of [1, 3, 5, 7]) {
    store.removeDocumentIndex({ documentKey: `paper_c_${idx}` });
  }
  const firstCompact = store.compactStorage();
  assert.equal(firstCompact.tables[0]?.skipped, false);
  assert.ok((firstCompact.tables[0]?.sparseHoleRatioBefore ?? 0) > 0.20);

  // Second scattered deletion: delete paper_c_2 + paper_c_4 (32 chunks scattered across repacked slabs -> >45% holes AGAIN) -> 2nd compaction MUST ALSO repack!
  store.removeDocumentIndex({ documentKey: 'paper_c_2' });
  store.removeDocumentIndex({ documentKey: 'paper_c_4' });
  const secondCompact = store.compactStorage();
  assert.equal(secondCompact.tables[0]?.skipped, false, 'second compaction must NOT be blocked by a one-time skip flag');

  // Now table is tightly packed -> 3rd compaction without force should skip the vector table repack.
  const thirdCompact = store.compactStorage();
  assert.equal(thirdCompact.tables[0]?.skipped, true);

  // With force: true, compaction MUST repack even when below sparse threshold.
  const forcedCompact = store.compactStorage({ force: true });
  assert.equal(forcedCompact.tables[0]?.skipped, false);
  assert.equal(forcedCompact.tables[0]?.reason, 'forced');

  // Verify side-DB temp files are completely cleaned up.
  const leftovers = readdirSync(dataDir).filter((name) => name.includes('.compact-'));
  assert.deepEqual(leftovers, []);

  // Remaining vectors are still reachable.
  const hits = store.retrieveDocumentChunks({
    documentKey: 'paper_c_0',
    queryEmbedding: unitVec(16, 1),
    embeddingModelKey: 'model-16',
    topK: 2,
  });
  assert.ok(hits.length > 0);
  assert.ok(statSync(ragDatabasePath).size > 0);
});

test('RAG-03 + RAG-05: compactStorage upgrades legacy chunk_size=128 per-document vec0 tables to chunk_size=32 source_type partitioned', (t) => {
  const dataDir = makeTempDir('pq-b1-legacy-vec-');
  const ragDatabasePath = path.join(dataDir, 'paperquay-rag.sqlite');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  // Create a legacy v0.6.23 DB with chunk_size=128 and document_key TEXT partition key + old one-time skip meta!
  const legacy = new DatabaseSync(ragDatabasePath, { allowExtension: true });
  legacy.enableLoadExtension(true);
  loadSqliteVec(legacy);
  legacy.enableLoadExtension(false);
  try {
    const { createSchema } = require('../electron/backend/rag/schema.cjs');
    createSchema(legacy);
    legacy.exec(`
      CREATE VIRTUAL TABLE rag_vec_4 USING vec0(
        document_key TEXT partition key,
        source_type TEXT partition key,
        embedding float[4] distance_metric=cosine,
        chunk_size=128
      );
      INSERT INTO rag_vec_dimensions (dimension) VALUES (4);
      INSERT INTO rag_store_meta (key, value) VALUES ('rag_vec_chunk_size_4', '1700000000000');
      INSERT INTO rag_indexes (
        document_key, source_type, title, source_signature, embedding_model_key,
        embedding_dimension, total_chunk_count, chunk_count, indexed_chunk_count, indexed_at, status
      ) VALUES
        ('paper_leg_1', 'mineru-markdown', 'Legacy 1', 's1', 'm1', 4, 1, 1, 1, 1, 'ready'),
        ('paper_leg_2', 'mineru-markdown', 'Legacy 2', 's2', 'm1', 4, 1, 1, 1, 1, 'ready');
      INSERT INTO rag_chunks (id, document_key, source_type, chunk_id, chunk_index, page_index, text) VALUES
        (1, 'paper_leg_1', 'mineru-markdown', 'l1', 0, 0, 'legacy alpha vector'),
        (2, 'paper_leg_2', 'mineru-markdown', 'l2', 0, 0, 'legacy beta vector');
    `);
    legacy.prepare('INSERT INTO rag_vec_4 (rowid, document_key, source_type, embedding) VALUES (?, ?, ?, ?)')
      .run(1n, 'paper_leg_1', 'mineru-markdown', new Float32Array([1, 0, 0, 0]));
    legacy.prepare('INSERT INTO rag_vec_4 (rowid, document_key, source_type, embedding) VALUES (?, ?, ?, ?)')
      .run(2n, 'paper_leg_2', 'mineru-markdown', new Float32Array([0, 1, 0, 0]));
  } finally {
    legacy.close();
  }

  const store = createRagStore({ dataDir, ragDatabasePath }, { deferVectorBackfill: true });
  try {
    const beforeStats = store.storageStats();
    assert.equal(beforeStats.needsCompaction, true);
    assert.equal(beforeStats.vectorInfo.tables[0]?.legacyPartitionSchema, true);
    assert.equal(beforeStats.vectorInfo.tables[0]?.chunkSize, 128);

    // Must ignore legacy one-time skip flag and upgrade schema to chunk_size=32, source_type partition!
    const compacted = store.compactStorage();
    assert.equal(compacted.tables[0]?.skipped, false);
    assert.equal(compacted.tables[0]?.reason, 'legacy-schema');
    assert.equal(compacted.tables[0]?.rows, 2);

    const afterStats = store.storageStats();
    assert.equal(afterStats.vectorInfo.tables[0]?.legacyPartitionSchema, false);
    assert.equal(afterStats.vectorInfo.tables[0]?.chunkSize, 32);

    const hits = store.retrieveDocumentChunks({
      documentKey: 'paper_leg_1',
      queryEmbedding: [1, 0, 0, 0],
      embeddingModelKey: 'm1',
      topK: 2,
    });
    assert.equal(hits[0]?.chunkId, 'l1');
  } finally {
    store.close();
  }
});

// ---------------------------------------------------------------------------
// 6. RAG-06: Strip [Paper: ...] header before FTS5 body & termCoverage + v7 version bump
// ---------------------------------------------------------------------------

test('RAG-06: [Paper: ...] header is stripped from FTS5 body and termCoverage while display text & title stay intact', (t) => {
  assert.equal(MINERU_RAG_EXTRACTOR_VERSION, 'mineru-chunks-v7');
  assert.equal(
    stripChunkMetadataHeader('[Paper: Quantum Helicopter [v2] | Section: 1. Intro]\nActual body line'),
    'Actual body line',
  );
  assert.equal(
    stripChunkMetadataHeader('[18] Leishman (2000) Principles of Helicopter Aerodynamics'),
    '[18] Leishman (2000) Principles of Helicopter Aerodynamics',
  );

  // Title-only overlap must NOT inflate termCoverage!
  assert.equal(
    computeQueryTermCoverage('[Paper: Quantum Aerodynamics | Section: Results]\n4426 1.18', 'Quantum Aerodynamics'),
    0,
  );
  assert.equal(
    computeQueryTermCoverage('[Paper: Quantum Aerodynamics]\nQuantum aerodynamics reduces drag.', 'Quantum Aerodynamics'),
    1,
  );

  const { ragDatabasePath, store } = makeRagFixture(t);
  store.indexDocument({
    documentKey: 'paper_hdr',
    title: 'Hypersonic Plasma Diagnostics',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-hdr',
    embeddingModelKey: 'm-hdr',
    totalChunkCount: 2,
    chunks: [
      {
        chunkId: 'noise-header',
        chunkIndex: 0,
        pageIndex: 0,
        text: '[Paper: Hypersonic Plasma Diagnostics | Section: Fig 1]\n4426 1.18',
        embedding: [0, 1, 0, 0],
      },
      {
        chunkId: 'real-body',
        chunkIndex: 1,
        pageIndex: 1,
        text: '[Paper: Hypersonic Plasma Diagnostics | Section: 2. Method]\nWe measure hypersonic plasma diagnostics with Langmuir probes.',
        embedding: [1, 0, 0, 0],
      },
    ],
  });

  // FTS5 must match ONLY the chunk whose body actually mentions "hypersonic plasma diagnostics".
  const ftsHits = store.retrieveKeywordChunks({
    documentKey: 'paper_hdr',
    queryText: 'hypersonic plasma diagnostics',
    topK: 5,
  });
  assert.deepEqual(ftsHits.map((r: any) => r.chunkId), ['real-body']);
  assert.equal(ftsHits[0].termCoverage, 1);

  // Full display text in rag_chunks and separate title in rag_indexes are preserved.
  const ro = new DatabaseSync(ragDatabasePath, { readOnly: true });
  try {
    const chunkRow = ro.prepare("SELECT text FROM rag_chunks WHERE chunk_id = 'noise-header'").get();
    assert.ok(chunkRow.text.startsWith('[Paper: Hypersonic Plasma Diagnostics'));
    const idxRow = ro.prepare("SELECT title FROM rag_indexes WHERE document_key = 'paper_hdr'").get();
    assert.equal(idxRow.title, 'Hypersonic Plasma Diagnostics');
  } finally {
    ro.close();
  }
});

// ---------------------------------------------------------------------------
// 7. RAG-09: SQLite PRAGMAs, zero N+1 in FTS, qaRetrievalToolbox reuse/cache/async MinerU, WAL read lane
// ---------------------------------------------------------------------------

test('RAG-09: SQLite perf PRAGMAs are active and retrieveKeywordChunks avoids per-row N+1 metadata queries', (t) => {
  const { ragDatabasePath, store } = makeRagFixture(t);
  store.indexDocument({
    documentKey: 'paper_perf',
    title: 'Perf Paper',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-perf',
    embeddingModelKey: 'm-perf',
    totalChunkCount: 3,
    chunks: [
      { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, sectionPath: ['1. Intro'], text: 'tiltrotor hover aerodynamics alpha', embedding: [1, 0, 0, 0] },
      { chunkId: 'c1', chunkIndex: 1, pageIndex: 1, sectionPath: ['2. Methods'], text: 'tiltrotor hover aerodynamics beta', embedding: [0, 1, 0, 0] },
      { chunkId: 'c2', chunkIndex: 2, pageIndex: 2, sectionPath: ['3. Results'], text: 'tiltrotor hover aerodynamics gamma', embedding: [0, 0, 1, 0] },
    ],
  });

  // Verify searchFtsChunks directly projects chunkIndex & sectionPath.
  const db = new DatabaseSync(ragDatabasePath, { allowExtension: true });
  db.enableLoadExtension(true);
  loadSqliteVec(db);
  db.enableLoadExtension(false);
  try {
    // Open via createRagStore already applied PRAGMAs on its handle; verify openDatabase PRAGMAs directly.
    const { openDatabase } = require('../electron/backend/rag/schema.cjs');
    const perfDb = openDatabase(ragDatabasePath, { deferVectorBackfill: true });
    try {
      assert.equal(String(perfDb.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
      assert.equal(Number(perfDb.prepare('PRAGMA synchronous').get().synchronous), 1); // NORMAL
      assert.equal(Number(perfDb.prepare('PRAGMA temp_store').get().temp_store), 2); // MEMORY
      assert.equal(Number(perfDb.prepare('PRAGMA cache_size').get().cache_size), -32768);

      const ftsRes = searchFtsChunks(perfDb, { matchQuery: '"tiltrotor"', limit: 5, readyMode: 'index' });
      assert.equal(ftsRes.rows.length, 3);
      const row0 = ftsRes.rows.find((row: any) => row.chunkId === 'c0');
      assert.equal(row0?.chunkIndex, 0);
      assert.equal(row0?.sectionPath, JSON.stringify(['1. Intro']));

      // Spy on perfDb.prepare to verify retrieveKeywordChunks does ZERO per-row SELECT chunk_index N+1 queries!
      const preparedSql: string[] = [];
      const origPrepare = perfDb.prepare.bind(perfDb);
      perfDb.prepare = (sql: string) => {
        preparedSql.push(sql);
        return origPrepare(sql);
      };
      const { retrieveKeywordChunks } = require('../electron/backend/rag/retrieval.cjs');
      const kw = retrieveKeywordChunks(perfDb, { queryText: 'tiltrotor hover', topK: 5 }, true);
      assert.equal(kw.length, 3);
      const kwRow0 = kw.find((row: any) => row.chunkId === 'c0');
      assert.deepEqual(kwRow0?.sectionPath, ['1. Intro']);
      assert.equal(
        preparedSql.some((sql) => /SELECT\s+chunk_index\s+AS\s+chunkIndex\s*,\s*section_path\s+AS\s+sectionPath\s+FROM\s+rag_chunks\s+WHERE\s+document_key\s*=/i.test(sql)),
        false,
        'retrieveKeywordChunks must not issue per-row N+1 metadata lookups',
      );
    } finally {
      perfDb.close();
    }
  } finally {
    db.close();
  }
});

test('RAG-09: qaRetrievalToolbox reuses shared library store, caches exclusions per turn with ADR-0003 invalidation, and reads MinerU JSON asynchronously', async (t) => {
  const dataDir = makeTempDir('pq-b1-qa-toolbox-');
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: cacheRoot,
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
  const libraryStore = createLibraryStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true });
  t.after(() => {
    ragStore.close();
    libraryStore.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  const lib = libraryStore.load();
  lib.papers.push({
    id: 'paper_async_1',
    title: 'Async MinerU Paper',
    titleZh: null, year: '2026', publication: null, doi: null, url: null,
    abstractText: null, keywords: [], importedAt: 1, updatedAt: 1, lastReadAt: null,
    readingProgress: 0, isFavorite: false, userNote: null, aiSummary: null, citation: null,
    source: 'local', sortOrder: 0, authors: [{ id: 'au1', name: 'Alice' }], tags: [], categoryIds: [], attachments: [],
  });
  libraryStore.save(lib);

  // Create MinerU JSON + PDF.js repair patch + figure PNG on disk.
  const cachePaths = buildMineruCachePathCandidates(cacheRoot, {
    workspaceId: 'native-library:paper_async_1',
    itemKey: 'paper_async_1',
    title: 'Async MinerU Paper',
  })[0];
  const jsonPath = getMineruJsonPathCandidates(cachePaths)[0];
  mkdirSync(path.join(cachePaths.directory, 'images'), { recursive: true });
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  writeFileSync(path.join(cachePaths.directory, 'images', 'fig1.png'), pngBytes);
  const blocks = [
    { type: 'title', content: { title_content: [{ type: 'text', content: 'Raw Title' }] } },
    {
      type: 'image',
      content: {
        image_source: { path: 'images/fig1.png' },
        image_caption: [{ type: 'text', content: 'Figure 1: Hover thrust map' }],
      },
    },
  ];
  writeFileSync(jsonPath, JSON.stringify([blocks]));
  const stat = statSync(jsonPath);
  writeFileSync(path.join(cachePaths.directory, PDFJS_REPAIR_PATCH_FILENAME), JSON.stringify({
    schemaVersion: 1,
    sourceSignature: `${path.basename(jsonPath)}:${stat.mtimeMs}:${stat.size}`,
    blocks: {
      'page-1-block-1': { origHash: computeRepairBlockOrigHash(blocks[0]), spans: { 'title_content.0.content': 'Repaired Async Heading' } },
    },
  }));

  // Track excludedRagKeys calls & fs.readFileSync calls on MinerU JSON.
  let exclusionQueryCalls = 0;
  const syncMineruReads: string[] = [];
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function patchedReadFileSync(filePath: any, ...rest: any[]) {
    if (typeof filePath === 'string' && filePath.includes('content_list')) {
      syncMineruReads.push(filePath);
    }
    return (origReadFileSync as any).call(fs, filePath, ...rest);
  });

  const box = createQaRetrievalToolbox({
    scopeMode: 'library',
    appPaths,
    store: libraryStore,
    ragStore,
    supportsVision: true,
    excludedRagKeys: () => {
      exclusionQueryCalls += 1;
      return libraryStore.listRagDisabledPaperIds();
    },
  });

  const outlineRes = await box.execute('get_paper_outline', { paperRef: 'paper_async_1' });
  assert.deepEqual(outlineRes.sections, [{ title: 'Repaired Async Heading', level: 1, pageNumber: 1 }]);
  const figRes = await box.execute('read_paper_figure', { paperRef: 'paper_async_1', blockId: 'page-1-block-2', includeImage: true });
  assert.equal(figRes.found, true);
  assert.equal(figRes.imageAttached, true);
  assert.match(figRes.caption, /Hover thrust map/);
  assert.deepEqual(syncMineruReads, [], 'MinerU JSON must be read asynchronously via fsp.readFile, never fs.readFileSync');

  // Across two full tool calls with unchanged DB, exclusion cache hit avoided redundant scans (called only once!).
  assert.equal(exclusionQueryCalls, 1, 'turn exclusion cache should reuse unchanged exclusion snapshot');

  // Toggle rag_enabled=0 mid-turn -> SQLite version stamp changes -> cache invalidates immediately (ADR-0003)!
  libraryStore.setPapersRagEnabled(['paper_async_1'], false);
  const denied = await box.execute('get_paper_outline', { paperRef: 'paper_async_1' });
  assert.equal(denied.error, 'SCOPE_DENIED');
  assert.ok(exclusionQueryCalls >= 2, 'exclusion cache must invalidate immediately after rag_enabled mutation');
  box.close();
});

test('RAG-09 + Worker IPC: dedicated WAL read-only lane serves concurrent reads alongside indexing writes and coordinates barriers cleanly', { timeout: 15_000 }, async (t) => {
  assert.ok(RAG_WORKER_METHODS.includes('pruneOrphanRagIndexes'));
  assert.ok(RAG_WORKER_METHODS.includes('reclaimSupersededPdfText'));
  assert.ok(RAG_WORKER_METHODS.includes('migrateVectorQuantization'));
  assert.ok(READ_ONLY_METHODS.has('retrieveDocumentChunks'));
  assert.ok(BARRIER_METHODS.has('compactStorage'));
  assert.ok(BARRIER_METHODS.has('migrateVectorQuantization'));
  assert.ok(BARRIER_METHODS.has('replaceWithSnapshot'));

  const dataDir = makeTempDir('pq-b1-worker-lane-');
  const ragDatabasePath = path.join(dataDir, 'paperquay-rag.sqlite');
  const workerStore = createRagWorkerStore({ dataDir, ragDatabasePath }, { deferVectorBackfill: true });
  t.after(async () => {
    await workerStore.close({ timeoutMs: 2000 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  // Seed initial paper and wait for writer to commit.
  await workerStore.indexDocument({
    documentKey: 'paper_w_1',
    title: 'Worker Paper 1',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-w-1',
    embeddingModelKey: 'model-w',
    totalChunkCount: 1,
    chunks: [{ chunkId: 'w-0', chunkIndex: 0, pageIndex: 0, text: 'Initial committed rotorcraft evidence', embedding: [1, 0, 0, 0] }],
  });

  // Fire multiple indexing write batches concurrently with interactive QA read calls (WAL read lane!).
  const writes = Array.from({ length: 6 }, (_, i) =>
    workerStore.indexDocument({
      documentKey: `paper_bg_${i}`,
      title: `Bg ${i}`,
      sourceType: 'mineru-markdown',
      sourceSignature: `sig-bg-${i}`,
      embeddingModelKey: 'model-w',
      totalChunkCount: 1,
      chunks: [{ chunkId: `bg-${i}`, chunkIndex: 0, pageIndex: 0, text: `Background chunk ${i}`, embedding: [0, 1, 0, 0] }],
    }),
  );
  const readPromise = workerStore.retrieveDocumentChunks({
    documentKey: 'paper_w_1',
    queryEmbedding: [1, 0, 0, 0],
    queryText: 'rotorcraft evidence',
    embeddingModelKey: 'model-w',
    topK: 2,
  });

  const [readRes] = await Promise.all([readPromise, ...writes]);
  assert.equal(readRes.length, 1);
  assert.equal(readRes[0].chunkId, 'w-0');

  // Exercise new worker governance methods + barrier coordination (migrate -> compact -> read -> prune).
  const stats = await workerStore.storageStats({ activePaperIds: ['paper_w_1'] });
  assert.equal(stats.orphanPaperCount, 6);

  const migrated = await workerStore.migrateVectorQuantization({ targetQuantization: 'int8' });
  assert.deepEqual(migrated.migratedDimensions, [4]);

  const compacted = await workerStore.compactStorage({ force: true });
  assert.equal(compacted.tables[0]?.quantization, 'int8');

  const afterBarrierRead = await workerStore.retrieveDocumentChunks({
    documentKey: 'paper_w_1',
    queryEmbedding: [1, 0, 0, 0],
    embeddingModelKey: 'model-w',
    topK: 1,
  });
  assert.equal(afterBarrierRead[0]?.chunkId, 'w-0');

  const pruned = await workerStore.pruneOrphanRagIndexes({ activePaperIds: ['paper_w_1'] });
  assert.equal(pruned.orphanPaperIds.length, 6);

  const reclaimed = await workerStore.reclaimSupersededPdfText({ dryRun: true, pausedPaperIds: [] });
  assert.equal(reclaimed.reclaimedCount, 0);
});
