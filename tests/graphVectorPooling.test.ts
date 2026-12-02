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
  computeChunkSectionWeight,
  rebuildDocumentVectors,
  selectPrimaryDocumentSourceType,
} = require('../electron/backend/rag/indexing.cjs');

test('selectPrimaryDocumentSourceType prefers mineru-markdown exclusively over pdf-text', () => {
  assert.equal(selectPrimaryDocumentSourceType(['pdf-text', 'mineru-markdown']), 'mineru-markdown');
  assert.equal(selectPrimaryDocumentSourceType(['pdf-text']), 'pdf-text');
  assert.equal(selectPrimaryDocumentSourceType(['mineru-markdown']), 'mineru-markdown');
  assert.equal(selectPrimaryDocumentSourceType([]), '');
});

test('computeChunkSectionWeight emphasizes core sections and drops references', () => {
  const abstractW = computeChunkSectionWeight(['Abstract'], 'This paper proposes a graph retriever.', 0);
  const methodsW = computeChunkSectionWeight(['3. Methods'], 'Algorithm details.', 3);
  const introW = computeChunkSectionWeight(['1. Introduction'], 'Background.', 1);
  const bodyW = computeChunkSectionWeight(['2.1 Problem Setup'], 'Setup.', 2);
  const appendixW = computeChunkSectionWeight(['Appendix A'], 'Extra proofs.', 8);
  const ackW = computeChunkSectionWeight(['Acknowledgments'], 'Thanks to reviewers.', 9);
  const refsW = computeChunkSectionWeight(['References'], '[1] Smith et al.', 10);
  const zhRefsW = computeChunkSectionWeight(['参考文献'], '[1] 张三.', 11);

  assert.ok(abstractW > methodsW);
  assert.ok(methodsW > bodyW);
  assert.ok(introW > bodyW);
  assert.ok(bodyW > appendixW);
  assert.ok(appendixW > ackW);
  assert.equal(refsW, 0);
  assert.equal(zhRefsW, 0);
});

test('rebuildDocumentVectors keeps only primary source, excludes references, and falls back safely', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paperquay-pool-'));
  const dbPath = path.join(dir, 'rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });
  try {
    // Same paper has both pdf-text and mineru-markdown indexed: only mineru-markdown may contribute.
    store.indexDocument({
      documentKey: 'doc-pooled',
      title: 'Pooled Paper',
      sourceType: 'pdf-text',
      sourceSignature: 'sig-pdf',
      embeddingModelKey: 'model-1',
      totalChunkCount: 1,
      chunks: [
        { chunkId: 'pdf-1', chunkIndex: 0, pageIndex: 0, text: 'Legacy pdf text', embedding: [0, 0, 1, 0] },
      ],
    });
    store.indexDocument({
      documentKey: 'doc-pooled',
      title: 'Pooled Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-mineru',
      embeddingModelKey: 'model-1',
      totalChunkCount: 2,
      chunks: [
        {
          chunkId: 'm-abs',
          chunkIndex: 0,
          pageIndex: 0,
          sectionPath: ['Abstract'],
          text: 'Abstract focus axis 0',
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'm-ref',
          chunkIndex: 1,
          pageIndex: 4,
          sectionPath: ['References'],
          text: 'References axis 1 noise',
          embedding: [0, 1, 0, 0],
        },
      ],
    });

    // Reference-only document must fall back to uniform pooling rather than producing NaN/empty vector
    store.indexDocument({
      documentKey: 'doc-refs-only',
      title: 'Refs Only',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-refs',
      embeddingModelKey: 'model-1',
      totalChunkCount: 1,
      chunks: [
        {
          chunkId: 'r-1',
          chunkIndex: 0,
          pageIndex: 0,
          sectionPath: ['References'],
          text: '[1] Only references here',
          embedding: [0, 1, 0, 0],
        },
      ],
    });

    const dbRead = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = dbRead.prepare(
        "SELECT embedding, chunk_count, source_types_json FROM rag_document_vectors WHERE document_key = 'doc-pooled' AND embedding_model_key = 'model-1'",
      ).get();
      assert.ok(row);
      assert.deepEqual(JSON.parse(row.source_types_json), ['mineru-markdown']);
      assert.equal(row.chunk_count, 2, 'only primary source chunks are stored');

      const vec = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
      assert.ok(vec[0] > 0.99, 'Abstract axis dominates');
      assert.ok(Math.abs(vec[1]) < 1e-5, 'References axis excluded');
      assert.ok(Math.abs(vec[2]) < 1e-5, 'Legacy pdf-text source excluded');

      const refsOnlyRow = dbRead.prepare(
        "SELECT embedding, chunk_count FROM rag_document_vectors WHERE document_key = 'doc-refs-only' AND embedding_model_key = 'model-1'",
      ).get();
      assert.ok(refsOnlyRow);
      assert.equal(refsOnlyRow.chunk_count, 1);
      const refsVec = new Float32Array(refsOnlyRow.embedding.buffer, refsOnlyRow.embedding.byteOffset, refsOnlyRow.embedding.byteLength / 4);
      assert.ok(refsVec[1] > 0.99, 'Fallback keeps unit vector rather than zero vector');
    } finally {
      dbRead.close();
    }

    // Re-running rebuildDocumentVectors directly must UPSERT cleanly with no error
    const rwDb = new DatabaseSync(dbPath, { allowExtension: true });
    rwDb.enableLoadExtension(true);
    try {
      sqliteVec.load(rwDb);
    } finally {
      rwDb.enableLoadExtension(false);
    }
    try {
      rebuildDocumentVectors(rwDb, 'doc-pooled');
      const after = rwDb.prepare("SELECT chunk_count FROM rag_document_vectors WHERE document_key = 'doc-pooled'").all();
      assert.equal(after.length, 1);
    } finally {
      rwDb.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
