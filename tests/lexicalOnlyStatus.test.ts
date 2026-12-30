import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, rmdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { openDatabase } = require('../electron/backend/rag/schema.cjs');
const indexing = require('../electron/backend/rag/indexing.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const ragStatus = require('../src/shared/ragIndexStatus.cjs');

const WORK_ROOT = path.resolve('.tmp-work', 'gate0-runtime-test');
const SUITE_ROOT = path.join(WORK_ROOT, `lexical-only-${process.pid}-${Date.now()}`);

function createIsolatedDb(name: string) {
  const dir = path.join(SUITE_ROOT, name);
  mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const db = openDatabase(dbPath, { deferVectorBackfill: true });
  return { dir, dbPath, db };
}

test.after(() => {
  rmSync(SUITE_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    rmdirSync(WORK_ROOT);
  } catch {
    // Non-empty or already removed.
  }
});

test('LEXICAL_ONLY_MODEL_KEY contract and ragIndexStatus aggregation/upgrade rules', () => {
  assert.equal(indexing.LEXICAL_ONLY_MODEL_KEY, 'lexical-only');
  assert.equal(ragStatus.LEXICAL_ONLY_MODEL_KEY, 'lexical-only');

  const lexicalEntry = {
    documentKey: 'paper-1',
    sourceType: 'mineru-markdown',
    status: 'pending',
    embeddingModelKey: ragStatus.LEXICAL_ONLY_MODEL_KEY,
    embeddingDimension: 0,
    indexedChunkCount: 0,
    lexicalReadyAt: 1700000000000,
    extractorVersion: 'mineru-chunks-v2',
  };

  assert.equal(ragStatus.isLexicalOnlyEntry(lexicalEntry), true);
  assert.equal(ragStatus.aggregateRagIndexStatus([lexicalEntry]), 'lexical-only');

  // Even when a real embedding model or newer extractorVersion is configured,
  // lexical-only must NOT be misreported as stale or failed, and must report needsVectorUpgrade=true.
  const realModelOptions = {
    embeddingModelKey: 'openai:text-embedding-3-small',
    extractorVersion: 'mineru-chunks-v3',
  };
  assert.equal(ragStatus.isRagIndexStale(lexicalEntry, realModelOptions), false);
  assert.equal(ragStatus.aggregateRagIndexStatus([lexicalEntry], realModelOptions), 'lexical-only');
  assert.equal(ragStatus.needsVectorUpgrade(lexicalEntry, realModelOptions), true);
  assert.equal(ragStatus.needsVectorUpgrade([lexicalEntry], realModelOptions), true);

  // Without a real embedding model configured, no vector upgrade is requested.
  assert.equal(ragStatus.needsVectorUpgrade(lexicalEntry, {}), false);
  assert.equal(ragStatus.needsVectorUpgrade(lexicalEntry, { embeddingModelKey: 'lexical-only' }), false);

  // Precedence: failed > pending (real model) > lexical-only > stale > ready.
  const realPending = {
    documentKey: 'paper-1',
    sourceType: 'pdf-text',
    status: 'pending',
    embeddingModelKey: 'openai:text-embedding-3-small',
    embeddingDimension: 0,
    indexedChunkCount: 0,
    lexicalReadyAt: 1700000000000,
  };
  const failed = {
    documentKey: 'paper-1',
    sourceType: 'pdf-text',
    status: 'failed',
    embeddingModelKey: 'lexical-only',
    embeddingDimension: 0,
    indexedChunkCount: 0,
    lexicalReadyAt: 1700000000000,
  };
  const readyReal = {
    documentKey: 'paper-1',
    sourceType: 'pdf-text',
    status: 'ready',
    embeddingModelKey: 'openai:text-embedding-3-small',
    embeddingDimension: 4,
    indexedChunkCount: 10,
    lexicalReadyAt: 1700000000000,
  };

  assert.equal(ragStatus.aggregateRagIndexStatus([lexicalEntry, failed], realModelOptions), 'failed');
  assert.equal(ragStatus.aggregateRagIndexStatus([lexicalEntry, realPending], realModelOptions), 'pending');
  assert.equal(ragStatus.aggregateRagIndexStatus([lexicalEntry, readyReal], realModelOptions), 'lexical-only');
  assert.equal(ragStatus.aggregateRagIndexStatus([readyReal], realModelOptions), 'ready');
  assert.equal(ragStatus.needsVectorUpgrade([readyReal], realModelOptions), false);
});

test('indexDocumentLexical allows LEXICAL_ONLY_MODEL_KEY with dim=0, serves FTS search, and upgrades to full vectors', () => {
  const dir = path.join(SUITE_ROOT, 'upgrade-lifecycle');
  mkdirSync(dir, { recursive: true });
  const store = createRagStore({
    ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite'),
  }, { deferVectorBackfill: true });

  try {
    // Reject lexical-only combined with non-zero embeddingDimension.
    assert.throws(
      () => store.indexDocumentLexical({
        documentKey: 'paper-bad',
        sourceType: 'mineru-markdown',
        title: 'Bad Dim',
        sourceSignature: 'sig-bad',
        embeddingModelKey: indexing.LEXICAL_ONLY_MODEL_KEY,
        embeddingDimension: 4,
        totalChunkCount: 1,
        chunks: [{ chunkId: 'c1', chunkIndex: 0, text: 'hello' }],
      }),
      /embeddingDimension === 0/,
    );

    // Phase 1: lexical-only indexing (no real embedding model).
    const lexicalResult = store.indexDocumentLexical({
      documentKey: 'paper-lex',
      sourceType: 'mineru-markdown',
      title: 'Rotor Aeroacoustics Study',
      sourceSignature: 'sig-v1',
      embeddingModelKey: indexing.LEXICAL_ONLY_MODEL_KEY,
      embeddingDimension: 0,
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'Coaxial rotor hover aeroacoustics tonal noise' },
        { chunkId: 'c2', chunkIndex: 1, pageIndex: 1, text: 'Blade vortex interaction and broadband sound' },
      ],
    });
    assert.equal(lexicalResult.status, 'lexical-only');
    assert.ok(lexicalResult.lexicalReadyAt > 0);
    assert.equal(lexicalResult.indexedChunkCount, 0);
    assert.equal(lexicalResult.totalChunkCount, 2);

    const statusAfterLexical = store.getDocumentIndexStatus({
      documentKey: 'paper-lex',
      sourceType: 'mineru-markdown',
    });
    assert.ok(statusAfterLexical);
    assert.equal(statusAfterLexical.embeddingModelKey, 'lexical-only');
    assert.equal(statusAfterLexical.embeddingDimension, 0);
    assert.equal(statusAfterLexical.indexedChunkCount, 0);
    assert.ok(statusAfterLexical.lexicalReadyAt > 0);
    assert.equal(
      ragStatus.aggregateRagIndexStatus([statusAfterLexical], { embeddingModelKey: 'openai:embed-v3' }),
      'lexical-only',
    );
    assert.equal(
      ragStatus.needsVectorUpgrade([statusAfterLexical], { embeddingModelKey: 'openai:embed-v3' }),
      true,
    );

    // Immediate FTS5 keyword retrieval works on lexical-only index.
    const hits = store.retrieveKeywordChunks({
      queryText: 'aeroacoustics tonal',
      documentKeys: ['paper-lex'],
      topK: 5,
    });
    assert.ok(hits.length >= 1, 'lexical-only index must be immediately searchable via FTS5');
    assert.equal(hits[0].documentKey, 'paper-lex');

    // Upgrade to a real embedding model: lexical-only -> pending -> ready.
    const upgradePhase1 = store.indexDocumentLexical({
      documentKey: 'paper-lex',
      sourceType: 'mineru-markdown',
      title: 'Rotor Aeroacoustics Study',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'openai:embed-v3',
      embeddingDimension: 4,
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'Coaxial rotor hover aeroacoustics tonal noise' },
        { chunkId: 'c2', chunkIndex: 1, pageIndex: 1, text: 'Blade vortex interaction and broadband sound' },
      ],
    });
    assert.equal(upgradePhase1.status, 'pending');
    assert.equal(
      ragStatus.aggregateRagIndexStatus([
        store.getDocumentIndexStatus({ documentKey: 'paper-lex', sourceType: 'mineru-markdown' }),
      ], { embeddingModelKey: 'openai:embed-v3' }),
      'pending',
    );

    store.attachChunkVectors({
      documentKey: 'paper-lex',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'openai:embed-v3',
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'c1', embedding: [1, 0, 0, 0] },
        { chunkId: 'c2', embedding: [0, 1, 0, 0] },
      ],
    });
    const finalized = store.finalizeDocumentIndex({
      documentKey: 'paper-lex',
      sourceType: 'mineru-markdown',
      title: 'Rotor Aeroacoustics Study',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'openai:embed-v3',
      totalChunkCount: 2,
      expectedChunkIds: ['c1', 'c2'],
    });
    assert.equal(finalized.status, 'ready');
    assert.equal(finalized.embeddingDimension, 4);
    assert.equal(finalized.indexedChunkCount, 2);
    assert.equal(
      ragStatus.aggregateRagIndexStatus([finalized], { embeddingModelKey: 'openai:embed-v3' }),
      'ready',
    );
    assert.equal(
      ragStatus.needsVectorUpgrade([finalized], { embeddingModelKey: 'openai:embed-v3' }),
      false,
    );
  } finally {
    store.close();
  }
});

test('fencingCheck executes inside write transactions and rolls back stale writes across all 5 indexing entrypoints', () => {
  const { db } = createIsolatedDb('fencing');
  try {
    const staleError = () => {
      throw Object.assign(new Error('FENCING_TOKEN_STALE: lease superseded'), { code: 'FENCING_TOKEN_STALE' });
    };

    // 1. indexDocumentLexical rolls back when fencingCheck throws.
    assert.throws(
      () => indexing.indexDocumentLexical(db, {
        documentKey: 'doc-fence',
        sourceType: 'mineru-markdown',
        title: 'Fenced Doc',
        sourceSignature: 'sig-1',
        embeddingModelKey: 'model-a',
        totalChunkCount: 1,
        chunks: [{ chunkId: 'c1', chunkIndex: 0, text: 'must not persist' }],
        fencingCheck: staleError,
      }),
      /FENCING_TOKEN_STALE/,
    );
    assert.equal(indexing.getStatus(db, 'doc-fence', 'mineru-markdown'), null);
    assert.equal(indexing.countChunks(db, 'doc-fence', 'mineru-markdown'), 0);

    // Seed valid lexical index with passing fencingCheck.
    let lexicalChecks = 0;
    indexing.indexDocumentLexical(db, {
      documentKey: 'doc-fence',
      sourceType: 'mineru-markdown',
      title: 'Fenced Doc',
      sourceSignature: 'sig-1',
      embeddingModelKey: 'model-a',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', chunkIndex: 0, text: 'valid chunk' }],
      fencingCheck: () => { lexicalChecks += 1; },
    });
    assert.equal(lexicalChecks, 1);

    // 2. attachChunkVectors rejects and writes zero vectors when fencingCheck throws.
    assert.throws(
      () => indexing.attachChunkVectors(db, {
        documentKey: 'doc-fence',
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-1',
        embeddingModelKey: 'model-a',
        totalChunkCount: 1,
        chunks: [{ chunkId: 'c1', embedding: [1, 0, 0, 0] }],
        fencingCheck: staleError,
      }),
      /FENCING_TOKEN_STALE/,
    );
    assert.equal(indexing.getStatus(db, 'doc-fence', 'mineru-markdown').indexedChunkCount, 0);

    // 3. finalizeDocumentIndex rejects when fencingCheck throws.
    let attachChecks = 0;
    indexing.attachChunkVectors(db, {
      documentKey: 'doc-fence',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-1',
      embeddingModelKey: 'model-a',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', embedding: [1, 0, 0, 0] }],
      fencingCheck: () => { attachChecks += 1; },
    });
    assert.equal(attachChecks, 1);

    assert.throws(
      () => indexing.finalizeDocumentIndex(db, {
        documentKey: 'doc-fence',
        sourceType: 'mineru-markdown',
        title: 'Should Not Overwrite Title',
        sourceSignature: 'sig-1',
        embeddingModelKey: 'model-a',
        totalChunkCount: 1,
        expectedChunkIds: ['c1'],
        fencingCheck: staleError,
      }),
      /FENCING_TOKEN_STALE/,
    );

    let finalizeChecks = 0;
    const finalized = indexing.finalizeDocumentIndex(db, {
      documentKey: 'doc-fence',
      sourceType: 'mineru-markdown',
      title: 'Fenced Doc Final',
      sourceSignature: 'sig-1',
      embeddingModelKey: 'model-a',
      totalChunkCount: 1,
      expectedChunkIds: ['c1'],
      fencingCheck: () => { finalizeChecks += 1; },
    });
    assert.equal(finalizeChecks, 1);
    assert.equal(finalized.status, 'ready');

    // 4. prepareStagedRebuild rejects and leaves no staging meta when fencingCheck throws.
    assert.throws(
      () => indexing.prepareStagedRebuild(db, {
        documentKey: 'doc-fence',
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-2',
        embeddingModelKey: 'model-a',
        totalChunkCount: 1,
        fencingCheck: staleError,
      }),
      /FENCING_TOKEN_STALE/,
    );
    assert.equal(indexing.getStagingMeta(db, 'doc-fence', 'mineru-markdown'), null);

    let prepareChecks = 0;
    indexing.prepareStagedRebuild(db, {
      documentKey: 'doc-fence',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-2',
      embeddingModelKey: 'model-a',
      totalChunkCount: 1,
      fencingCheck: () => { prepareChecks += 1; },
    });
    assert.equal(prepareChecks, 1);

    indexing.stageEmbeddedChunks(db, {
      documentKey: 'doc-fence',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-a',
      chunks: [{ chunkId: 'c1-v2', chunkIndex: 0, text: 'rebuilt chunk', embedding: [0, 1, 0, 0] }],
    });

    // 5. commitStagedRebuild rejects stale fencingCheck before mutating live index.
    assert.throws(
      () => indexing.commitStagedRebuild(db, {
        documentKey: 'doc-fence',
        sourceType: 'mineru-markdown',
        title: 'Fenced Doc V2',
        sourceSignature: 'sig-2',
        embeddingModelKey: 'model-a',
        totalChunkCount: 1,
        expectedChunkIds: ['c1-v2'],
        fencingCheck: staleError,
      }),
      /FENCING_TOKEN_STALE/,
    );
    assert.equal(indexing.getStatus(db, 'doc-fence', 'mineru-markdown').sourceSignature, 'sig-1');
    assert.ok(indexing.getStagingMeta(db, 'doc-fence', 'mineru-markdown'));

    // Passing fencingCheck invokes verification across commit transactions and succeeds.
    let commitChecks = 0;
    const committed = indexing.commitStagedRebuild(db, {
      documentKey: 'doc-fence',
      sourceType: 'mineru-markdown',
      title: 'Fenced Doc V2',
      sourceSignature: 'sig-2',
      embeddingModelKey: 'model-a',
      totalChunkCount: 1,
      expectedChunkIds: ['c1-v2'],
      fencingCheck: () => { commitChecks += 1; },
    });
    assert.ok(commitChecks >= 3, `expected fencingCheck in commit stages, got ${commitChecks}`);
    assert.equal(committed.status, 'ready');
    assert.equal(committed.sourceSignature, 'sig-2');
    assert.equal(indexing.getStagingMeta(db, 'doc-fence', 'mineru-markdown'), null);
  } finally {
    db.close();
  }
});
