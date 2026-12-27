import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const sqliteVec = require('sqlite-vec');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const {
  DEFAULT_FAILED_REBUILD_STAGING_MAX_AGE_MS,
  DEFAULT_ORPHAN_STAGING_MAX_AGE_MS,
  cleanupOrphanStaging,
} = require('../electron/backend/rag/indexing.cjs');
const {
  DEFAULT_EMBEDDING_MAX_RETRIES,
  DEFAULT_EMBEDDING_RETRY_BASE_DELAY_MS,
  DEFAULT_EMBEDDING_RETRY_MAX_DELAY_MS,
  MAX_EMBEDDING_RETRY_AFTER_MS,
  MAX_RETRY_AFTER_MS,
  computeEmbeddingRetryDelayMs,
  embedTexts,
  openAiChat,
  parseRetryAfterMs,
} = require('../electron/backend/openAiTransport.cjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-${prefix}`));
}

function cleanupTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function openVecDb(dbPath: string) {
  const db = new DatabaseSync(dbPath, { allowExtension: true });
  db.enableLoadExtension(true);
  try {
    sqliteVec.load(db);
  } finally {
    db.enableLoadExtension(false);
  }
  return db;
}

function listIndexColumns(db: any, indexName: string): string[] {
  return db
    .prepare(`PRAGMA index_info(${indexName})`)
    .all()
    .sort((left: { seqno: number }, right: { seqno: number }) => left.seqno - right.seqno)
    .map((row: { name: string }) => row.name);
}

test('reportFailure preserves indexed chunks, FTS rows, and vectors and enables zero-duplicate differential resume', () => {
  const dataDir = makeTempDir('pq-r1-resume-');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });

  try {
    const allChunks = [
      {
        chunkId: 'c-0',
        chunkIndex: 0,
        pageIndex: 0,
        sectionId: 'sec-1',
        sectionPath: ['Chapter 1'],
        text: 'Preserved alpha aerodynamic derivation.',
        embedding: [1, 0, 0, 0],
      },
      {
        chunkId: 'c-1',
        chunkIndex: 1,
        pageIndex: 1,
        sectionId: 'sec-1',
        sectionPath: ['Chapter 1'],
        text: 'Preserved beta boundary condition.',
        embedding: [0, 1, 0, 0],
      },
      {
        chunkId: 'c-2',
        chunkIndex: 2,
        pageIndex: 2,
        sectionId: 'sec-2',
        sectionPath: ['Chapter 2'],
        text: 'Resumed gamma vortex lattice method.',
        embedding: [0, 0, 1, 0],
      },
      {
        chunkId: 'c-3',
        chunkIndex: 3,
        pageIndex: 3,
        sectionId: 'sec-2',
        sectionPath: ['Chapter 2'],
        text: 'Resumed delta acoustic prediction.',
        embedding: [0, 0, 0, 1],
      },
    ];

    // Batch 1 succeeds (2 of 4 chunks).
    store.indexDocument({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v1',
      embeddingModelKey: 'model-embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: allChunks.length,
      deferDocumentVectorRebuild: true,
      chunks: allChunks.slice(0, 2),
    });

    // Batch 2 fails with rate limit -> reportFailure must NOT wipe batch 1 data.
    const beforeFail = Date.now();
    store.reportFailure({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v1',
      embeddingModelKey: 'model-embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: allChunks.length,
      errorMessage: 'Embedding HTTP 429: rate limit exceeded',
      retryAfterMs: 30_000,
    });
    const afterFail = Date.now();

    const failedStatus = store.getDocumentIndexStatus({
      documentKey: 'book-1',
      sourceType: 'mineru-markdown',
    });
    assert.equal(failedStatus.status, 'failed');
    assert.equal(failedStatus.lastError, 'Embedding HTTP 429: rate limit exceeded');
    assert.equal(failedStatus.indexedChunkCount, 2);
    assert.equal(failedStatus.chunkCount, 2);
    assert.equal(failedStatus.totalChunkCount, 4);
    assert.equal(failedStatus.embeddingDimension, 4);
    assert.equal(failedStatus.retryAfterMs, 30_000);
    assert.ok(failedStatus.failedAt >= beforeFail && failedStatus.failedAt <= afterFail);
    assert.equal(failedStatus.cooldownUntil, failedStatus.failedAt + 30_000);

    // Chunks, FTS5 entries, and vec0 rows must all still be persisted on disk.
    const inspectDb = openVecDb(dbPath);
    try {
      const chunkRows = inspectDb
        .prepare("SELECT id, chunk_id FROM rag_chunks WHERE document_key = 'book-1' AND source_type = 'mineru-markdown' ORDER BY chunk_index")
        .all() as Array<{ id: number; chunk_id: string }>;
      assert.deepEqual(chunkRows.map((row) => row.chunk_id), ['c-0', 'c-1']);

      const ftsCount = Number(
        inspectDb
          .prepare('SELECT COUNT(*) AS n FROM rag_chunks_fts WHERE rowid IN (?, ?)')
          .get(chunkRows[0].id, chunkRows[1].id).n,
      );
      assert.equal(ftsCount, 2, 'FTS rows must be preserved on reportFailure');

      const vecCount = Number(
        inspectDb
          .prepare("SELECT COUNT(*) AS n FROM rag_vec_4 WHERE document_key = 'book-1' AND source_type = 'mineru-markdown'")
          .get().n,
      );
      assert.equal(vecCount, 2, 'vec0 rows must be preserved on reportFailure');
    } finally {
      inspectDb.close();
    }

    // Retrieval still hides failed (incomplete) indexes until resumed to ready.
    assert.deepEqual(
      store.retrieveDocumentChunks({
        documentKey: 'book-1',
        sourceType: 'mineru-markdown',
        queryEmbedding: [1, 0, 0, 0],
        queryText: 'aerodynamic',
        topK: 4,
      }),
      [],
    );

    // Differential resume: listIndexedChunkIds skips c-0 and c-1 -> zero duplicate embedding.
    const alreadyIndexed = new Set(
      store.listIndexedChunkIds({ documentKey: 'book-1', sourceType: 'mineru-markdown' }),
    );
    assert.deepEqual([...alreadyIndexed].sort(), ['c-0', 'c-1']);

    const remaining = allChunks.filter((chunk) => !alreadyIndexed.has(chunk.chunkId));
    assert.deepEqual(remaining.map((chunk) => chunk.chunkId), ['c-2', 'c-3']);

    store.indexDocument({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v1',
      embeddingModelKey: 'model-embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: allChunks.length,
      deferDocumentVectorRebuild: true,
      chunks: remaining,
    });

    const finalized = store.finalizeDocumentIndex({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v1',
      embeddingModelKey: 'model-embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: allChunks.length,
      expectedChunkIds: allChunks.map((chunk) => chunk.chunkId),
    });
    assert.equal(finalized.status, 'ready');
    assert.equal(finalized.indexedChunkCount, 4);
    assert.equal(finalized.lastError, null);
    assert.equal(finalized.failedAt, null);
    assert.equal(finalized.cooldownUntil, null);

    // Both preserved batch-1 chunks and resumed batch-2 chunks are now retrievable.
    const hitPreserved = store.retrieveDocumentChunks({
      documentKey: 'book-1',
      sourceType: 'mineru-markdown',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'aerodynamic',
      topK: 2,
    });
    assert.equal(hitPreserved[0]?.chunkId, 'c-0');

    const hitResumed = store.retrieveDocumentChunks({
      documentKey: 'book-1',
      sourceType: 'mineru-markdown',
      queryEmbedding: [0, 0, 0, 1],
      queryText: 'acoustic',
      topK: 2,
    });
    assert.equal(hitResumed[0]?.chunkId, 'c-3');

    // Switching embeddingModelKey and hitting two consecutive pre-batch failures must NOT
    // miscount stale chunks from the previous model as valid progress under the new model.
    store.reportFailure({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v1',
      embeddingModelKey: 'model-embed-v2',
      totalChunkCount: 4,
      errorMessage: 'rate limited on batch 1 (attempt 1)',
    });
    const firstSwitchFail = store.getDocumentIndexStatus({
      documentKey: 'book-1',
      sourceType: 'mineru-markdown',
    });
    assert.ok(firstSwitchFail);
    assert.equal(firstSwitchFail.indexedChunkCount, 0);
    assert.equal(firstSwitchFail.embeddingDimension, 0);

    store.reportFailure({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v1',
      embeddingModelKey: 'model-embed-v2',
      totalChunkCount: 4,
      errorMessage: 'rate limited on batch 1 (attempt 2)',
    });
    const secondSwitchFail = store.getDocumentIndexStatus({
      documentKey: 'book-1',
      sourceType: 'mineru-markdown',
    });
    assert.ok(secondSwitchFail);
    assert.equal(secondSwitchFail.indexedChunkCount, 0);
    assert.equal(secondSwitchFail.chunkCount, 0);
    assert.equal(secondSwitchFail.embeddingDimension, 0);

    // If content signature later changes after a failure, indexDocument resets cleanly.
    store.reportFailure({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v1',
      embeddingModelKey: 'model-embed-v1',
      totalChunkCount: 4,
      errorMessage: 'transient error',
    });
    store.indexDocument({
      documentKey: 'book-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book-v2',
      embeddingModelKey: 'model-embed-v1',
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'v2-0',
        chunkIndex: 0,
        pageIndex: 0,
        text: 'Updated second edition text.',
        embedding: [0.5, 0.5, 0.5, 0.5],
      }],
    });
    assert.deepEqual(
      store.listIndexedChunkIds({ documentKey: 'book-1', sourceType: 'mineru-markdown' }),
      ['v2-0'],
    );
  } finally {
    store.close();
    cleanupTempDir(dataDir);
  }
});

test('cleanupOrphanStaging uses 24h retention window and extends protection for jobs with rebuild_error', () => {
  assert.equal(DEFAULT_ORPHAN_STAGING_MAX_AGE_MS, 24 * 60 * 60 * 1000);
  assert.equal(DEFAULT_FAILED_REBUILD_STAGING_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);

  const dataDir = makeTempDir('pq-r1-staging-');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { skipOrphanStagingCleanup: true });

  try {
    // 1. Orphan staging (no rag_indexes row at all).
    store.prepareStagedRebuild({
      documentKey: 'doc-orphan',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-orphan',
      embeddingModelKey: 'model-a',
      totalChunkCount: 3,
    });
    store.stageEmbeddedChunks({
      documentKey: 'doc-orphan',
      sourceType: 'mineru-markdown',
      chunks: [{ chunkId: 'o-0', chunkIndex: 0, pageIndex: 0, text: 'orphan chunk', embedding: [1, 0, 0, 0] }],
    });

    // 2. Ready index with failed staged rebuild (has rebuild_error).
    store.indexDocument({
      documentKey: 'doc-failed-rebuild',
      title: 'Long Book Rebuild',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-old',
      embeddingModelKey: 'model-a',
      extractorVersion: 'mineru-chunks-v6',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'old-0', chunkIndex: 0, pageIndex: 0, text: 'old body', embedding: [1, 0, 0, 0] }],
    });
    store.prepareStagedRebuild({
      documentKey: 'doc-failed-rebuild',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-new',
      embeddingModelKey: 'model-a',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: 3,
    });
    store.stageEmbeddedChunks({
      documentKey: 'doc-failed-rebuild',
      sourceType: 'mineru-markdown',
      chunks: [{ chunkId: 'new-0', chunkIndex: 0, pageIndex: 0, text: 'new partial chunk', embedding: [0, 1, 0, 0] }],
    });
    store.failStagedRebuild({
      documentKey: 'doc-failed-rebuild',
      sourceType: 'mineru-markdown',
      errorMessage: 'Embedding HTTP 429',
    });

    const db = new DatabaseSync(dbPath);
    try {
      const countRows = (table: string, key: string) =>
        Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE document_key = ?`).get(key) as any).n);

      const baseNow = Date.now();
      const twoHoursAgo = baseNow - 2 * 3600_000;
      const twentyThreeHoursAgo = baseNow - 23 * 3600_000;
      const thirtySixHoursAgo = baseNow - 36 * 3600_000;
      const eightDaysAgo = baseNow - 8 * 24 * 3600_000;

      // At 2h and 23h (< 24h), even orphan staging without rebuild_error is retained.
      for (const ts of [twoHoursAgo, twentyThreeHoursAgo]) {
        db.prepare("UPDATE rag_index_staging_meta SET started_at = ? WHERE document_key = 'doc-orphan'").run(ts);
        db.prepare("UPDATE rag_index_staging SET updated_at = ? WHERE document_key = 'doc-orphan'").run(ts);
        cleanupOrphanStaging(db, { nowMs: baseNow });
        assert.equal(countRows('rag_index_staging', 'doc-orphan'), 1, `orphan must survive within 24h (ts=${ts})`);
        assert.equal(countRows('rag_index_staging_meta', 'doc-orphan'), 1);
      }

      // At 36h (> 24h, < 7d): orphan without rebuild_error is cleaned, while failed rebuild with rebuild_error is protected.
      db.prepare("UPDATE rag_index_staging_meta SET started_at = ?").run(thirtySixHoursAgo);
      db.prepare("UPDATE rag_index_staging SET updated_at = ?").run(thirtySixHoursAgo);
      db.prepare("UPDATE rag_indexes SET rebuild_attempted_at = ? WHERE document_key = 'doc-failed-rebuild'").run(thirtySixHoursAgo);

      cleanupOrphanStaging(db, { nowMs: baseNow });
      assert.equal(countRows('rag_index_staging', 'doc-orphan'), 0, 'orphan > 24h must be cleaned');
      assert.equal(countRows('rag_index_staging_meta', 'doc-orphan'), 0);
      assert.equal(countRows('rag_index_staging', 'doc-failed-rebuild'), 1, 'rebuild_error staging must be protected past 24h');
      assert.equal(countRows('rag_index_staging_meta', 'doc-failed-rebuild'), 1);

      // Resuming the failed staged rebuild still sees the preserved staged chunk.
      const resumed = store.prepareStagedRebuild({
        documentKey: 'doc-failed-rebuild',
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-new',
        embeddingModelKey: 'model-a',
        extractorVersion: 'mineru-chunks-v7',
        totalChunkCount: 3,
      });
      assert.deepEqual(resumed.stagedChunkIds, ['new-0']);

      // Past the extended 7d protection window, abandoned failed rebuild staging is eventually reclaimed.
      db.prepare("UPDATE rag_index_staging_meta SET started_at = ? WHERE document_key = 'doc-failed-rebuild'").run(eightDaysAgo);
      db.prepare("UPDATE rag_index_staging SET updated_at = ? WHERE document_key = 'doc-failed-rebuild'").run(eightDaysAgo);
      db.prepare("UPDATE rag_indexes SET rebuild_attempted_at = ? WHERE document_key = 'doc-failed-rebuild'").run(eightDaysAgo);

      cleanupOrphanStaging(db, { nowMs: baseNow });
      assert.equal(countRows('rag_index_staging', 'doc-failed-rebuild'), 0, 'abandoned failed rebuild > 7d must be cleaned');
      assert.equal(countRows('rag_index_staging_meta', 'doc-failed-rebuild'), 0);

      // Old ready index remains intact.
      const readyStatus = store.getDocumentIndexStatus({
        documentKey: 'doc-failed-rebuild',
        sourceType: 'mineru-markdown',
      });
      assert.equal(readyStatus.status, 'ready');
      assert.equal(readyStatus.sourceSignature, 'sig-old');
    } finally {
      db.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dataDir);
  }
});

test('embedTexts retries up to 5 times with 1s->2s->4s->8s->16s exponential backoff and 30s Retry-After cap', async () => {
  assert.equal(DEFAULT_EMBEDDING_MAX_RETRIES, 5);
  assert.equal(DEFAULT_EMBEDDING_RETRY_BASE_DELAY_MS, 1_000);
  assert.equal(DEFAULT_EMBEDDING_RETRY_MAX_DELAY_MS, 16_000);
  assert.equal(MAX_EMBEDDING_RETRY_AFTER_MS, 30_000);
  assert.equal(MAX_RETRY_AFTER_MS, 5_000);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((attempt) => computeEmbeddingRetryDelayMs(attempt)),
    [1_000, 2_000, 4_000, 8_000, 16_000, 16_000],
  );

  // parseRetryAfterMs keeps 5s default for chat, supports 30s cap for embeddings.
  const longRetryResponse = new Response('', { status: 429, headers: { 'Retry-After': '120' } });
  assert.equal(parseRetryAfterMs(longRetryResponse), 5_000);
  assert.equal(parseRetryAfterMs(longRetryResponse, MAX_EMBEDDING_RETRY_AFTER_MS), 30_000);
  assert.equal(
    parseRetryAfterMs(new Response('', { status: 429, headers: { 'Retry-After': '25' } }), MAX_EMBEDDING_RETRY_AFTER_MS),
    25_000,
  );

  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const recordedDelays: number[] = [];

  // Intercept setTimeout to record retry delays deterministically without real wall-clock waits.
  // Keep long request-timeout timers (e.g., openAiChat's 120s timeout) passive so clearTimeout cancels them.
  (globalThis as any).setTimeout = (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const delay = Number(ms) || 0;
    if (delay >= 60_000) {
      return 0 as any;
    }
    recordedDelays.push(delay);
    queueMicrotask(() => fn(...args));
    return 0 as any;
  };
  (globalThis as any).clearTimeout = () => undefined;

  try {
    // 1. 5 consecutive 503s then 200 -> 6 total attempts, exact 1s -> 2s -> 4s -> 8s -> 16s backoff.
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      if (attempts <= 5) {
        return new Response('temporary outage', { status: 503 });
      }
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.25, 0.75] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const vectors = await embedTexts(['chunk text'], {
      baseUrl: 'https://embed.example.test/v1',
      apiKey: 'sk-test',
      model: 'text-embedding-test',
    });
    assert.equal(attempts, 6);
    assert.deepEqual(vectors, [[0.25, 0.75]]);
    assert.deepEqual(recordedDelays, [1_000, 2_000, 4_000, 8_000, 16_000]);

    // 2. Retry-After respected up to 30s cap (seconds and HTTP-date).
    recordedDelays.length = 0;
    attempts = 0;
    const futureHttpDate = new Date(Date.now() + 90_000).toUTCString();
    globalThis.fetch = (async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '18' } });
      }
      if (attempts === 2) {
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '120' } });
      }
      if (attempts === 3) {
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': futureHttpDate } });
      }
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const retryAfterVectors = await embedTexts(['chunk text'], {
      baseUrl: 'https://embed.example.test/v1',
      apiKey: 'sk-test',
      model: 'text-embedding-test',
    });
    assert.equal(attempts, 4);
    assert.deepEqual(retryAfterVectors, [[1, 0]]);
    assert.deepEqual(recordedDelays, [18_000, 30_000, 30_000]);

    // 3. Exhausting all 5 retries throws after 6 total attempts.
    recordedDelays.length = 0;
    attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      return new Response('still rate limited', { status: 429 });
    }) as typeof fetch;

    await assert.rejects(
      () => embedTexts(['chunk text'], {
        baseUrl: 'https://embed.example.test/v1',
        apiKey: 'sk-test',
        model: 'text-embedding-test',
      }),
      /Embedding HTTP 429/,
    );
    assert.equal(attempts, 6);
    assert.deepEqual(recordedDelays, [1_000, 2_000, 4_000, 8_000, 16_000]);

    // 4. Non-embedding openAiChat keeps its existing 2-retry / 5s Retry-After cap semantics.
    recordedDelays.length = 0;
    attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      if (attempts <= 2) {
        return new Response('chat 429', { status: 429, headers: { 'Retry-After': '60' } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const chatResult = await openAiChat(
      { baseUrl: 'https://chat.example.test/v1', apiKey: 'sk-test', model: 'gpt-test' },
      [{ role: 'user', content: 'hi' }],
    );
    assert.equal(attempts, 3);
    assert.equal(chatResult.choices[0].message.content, 'ok');
    assert.deepEqual(recordedDelays, [5_000, 5_000]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('rag_chunks composite indexes idx_rag_chunks_doc_page and idx_rag_chunks_doc_section are created idempotently on fresh and migrated DBs', () => {
  // 1. Fresh DB
  const freshDir = makeTempDir('pq-r1-fresh-idx-');
  const freshPath = path.join(freshDir, 'paperquay-rag.sqlite');
  const freshStore = createRagStore({ ragDatabasePath: freshPath });
  try {
    freshStore.close();
    const db = new DatabaseSync(freshPath, { readOnly: true });
    try {
      const indexNames = db
        .prepare("PRAGMA index_list('rag_chunks')")
        .all()
        .map((row: { name: string }) => row.name);
      assert.ok(indexNames.includes('idx_rag_chunks_doc_page'), 'fresh DB must have idx_rag_chunks_doc_page');
      assert.ok(indexNames.includes('idx_rag_chunks_doc_section'), 'fresh DB must have idx_rag_chunks_doc_section');
      assert.deepEqual(
        listIndexColumns(db, 'idx_rag_chunks_doc_page'),
        ['document_key', 'source_type', 'page_index', 'chunk_index'],
      );
      assert.deepEqual(
        listIndexColumns(db, 'idx_rag_chunks_doc_section'),
        ['document_key', 'source_type', 'section_id', 'chunk_index'],
      );

      const pagePlan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT chunk_id FROM rag_chunks WHERE document_key = ? AND source_type = ? AND page_index = ? ORDER BY chunk_index',
        )
        .all('doc-1', 'mineru-markdown', 2)
        .map((row: { detail: string }) => row.detail)
        .join(' ');
      assert.match(pagePlan, /idx_rag_chunks_doc_page/);

      const sectionPlan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT chunk_id FROM rag_chunks WHERE document_key = ? AND source_type = ? AND section_id = ? ORDER BY chunk_index',
        )
        .all('doc-1', 'mineru-markdown', 'sec-1')
        .map((row: { detail: string }) => row.detail)
        .join(' ');
      assert.match(sectionPlan, /idx_rag_chunks_doc_section/);
    } finally {
      db.close();
    }
  } finally {
    cleanupTempDir(freshDir);
  }

  // 2. Migrated legacy DB (pre-section_id schema, without either composite index)
  const legacyDir = makeTempDir('pq-r1-legacy-idx-');
  const legacyPath = path.join(legacyDir, 'paperquay-rag.sqlite');
  const legacyDb = new DatabaseSync(legacyPath);
  try {
    legacyDb.exec(`
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        page_index INTEGER,
        block_id TEXT,
        text TEXT NOT NULL,
        UNIQUE (document_key, source_type, chunk_id)
      );
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text)
      VALUES ('legacy-doc', 'pdf-text', 'legacy-0', 0, 1, 'Legacy chunk content');
    `);
  } finally {
    legacyDb.close();
  }

  // First open migrates columns + creates both indexes.
  const migratedStore = createRagStore({ ragDatabasePath: legacyPath });
  migratedStore.close();

  // Second open verifies idempotency.
  const reopenedStore = createRagStore({ ragDatabasePath: legacyPath });
  reopenedStore.close();

  const verifyDb = new DatabaseSync(legacyPath, { readOnly: true });
  try {
    const indexNames = verifyDb
      .prepare("PRAGMA index_list('rag_chunks')")
      .all()
      .map((row: { name: string }) => row.name);
    assert.ok(indexNames.includes('idx_rag_chunks_doc_page'), 'migrated DB must have idx_rag_chunks_doc_page');
    assert.ok(indexNames.includes('idx_rag_chunks_doc_section'), 'migrated DB must have idx_rag_chunks_doc_section');
    assert.deepEqual(
      listIndexColumns(verifyDb, 'idx_rag_chunks_doc_page'),
      ['document_key', 'source_type', 'page_index', 'chunk_index'],
    );
    assert.deepEqual(
      listIndexColumns(verifyDb, 'idx_rag_chunks_doc_section'),
      ['document_key', 'source_type', 'section_id', 'chunk_index'],
    );
    const legacyRow = verifyDb
      .prepare("SELECT chunk_id, text FROM rag_chunks WHERE document_key = 'legacy-doc'")
      .get() as { chunk_id: string; text: string };
    assert.equal(legacyRow.chunk_id, 'legacy-0');
    assert.equal(legacyRow.text, 'Legacy chunk content');
  } finally {
    verifyDb.close();
    cleanupTempDir(legacyDir);
  }
});
