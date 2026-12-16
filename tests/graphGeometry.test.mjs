import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  BRIDGE_MIN_RANK_WEIGHT,
  DEFAULT_MUTUAL_MIN_SIMILARITY,
  buildDocumentGeometry,
  getDocumentGeometryCacheStats,
  listDocumentSimilarities,
  listMutualKnnEdges,
  normalizeVector,
  resetDocumentGeometryCache,
  resolveAdaptiveGeometryComponents,
} from '../electron/backend/rag/retrieval.cjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

// 合成数据：所有向量共享一个强公共方向，两个真实主题各带自己的偏移，
// doc-0/doc-1 是近重复对。用来锁定 all-but-the-top + 互近邻的行为。
function createRows() {
  const dimension = 24;
  const rows = [];
  const topicA = new Float64Array(dimension);
  const topicB = new Float64Array(dimension);
  for (let axis = 0; axis < dimension; axis += 1) {
    topicA[axis] = axis === 0 ? 1 : 0;
    topicB[axis] = axis === 1 ? 1 : 0;
  }

  const push = (index, topicShift, noiseSeed) => {
    const vector = new Float32Array(dimension);
    for (let axis = 0; axis < dimension; axis += 1) {
      const shared = 1;
      const topic = topicShift ? (topicShift[axis] || 0) * 1.6 : 0;
      const noise = Math.sin((index + 1) * (axis + 1) * noiseSeed) * 0.06;
      vector[axis] = shared + topic + noise;
    }
    rows.push({
      documentKey: `doc-${String(index).padStart(3, '0')}`,
      dimension,
      embeddingModelKey: 'test-model',
      embedding: vector,
      sourceTypesJson: '["mineru-markdown"]',
      updatedAt: 1000 + index,
    });
  };

  for (let index = 0; index < 10; index += 1) push(index, topicA, 1.3);
  for (let index = 10; index < 20; index += 1) push(index, topicB, 1.7);
  // 近重复：把 doc-0 的向量复制给 doc-20，仅保留极小差异。
  rows.push({
    ...rows[0],
    documentKey: 'doc-020',
    embedding: Float32Array.from(rows[0].embedding),
    updatedAt: 2000,
  });
  return rows;
}

function createMockDb(rows) {
  return {
    prepare() {
      return {
        all(...params) {
          if (params.length === 0) return rows;
          const allowed = new Set(JSON.parse(params[0]));
          return rows.filter((row) => allowed.has(row.documentKey));
        },
      };
    },
  };
}

function cosine(left, right) {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let axis = 0; axis < left.length; axis += 1) {
    dot += left[axis] * right[axis];
    leftNorm += left[axis] * left[axis];
    rightNorm += right[axis] * right[axis];
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

test('document geometry removes the shared direction but keeps near duplicates', () => {
  const rows = createRows();
  const geometry = buildDocumentGeometry(createMockDb(rows), { components: 2 });
  assert.equal(geometry.documents.length, rows.length);
  assert.ok(geometry.documents.every((document) => document.vector.every(Number.isFinite)));

  let total = 0;
  let count = 0;
  for (let left = 0; left < geometry.documents.length; left += 1) {
    for (let right = left + 1; right < geometry.documents.length; right += 1) {
      total += cosine(geometry.documents[left].vector, geometry.documents[right].vector);
      count += 1;
    }
  }
  assert.ok(total / count < 0.35, 'mean centered cosine should be near the baseline');

  const duplicate = cosine(geometry.documents[0].vector, geometry.documents[20].vector);
  const crossTopic = cosine(geometry.documents[0].vector, geometry.documents[10].vector);
  assert.ok(duplicate > 0.95, 'near duplicate must stay close');
  assert.ok(duplicate > crossTopic + 0.4, 'near duplicate must beat a cross-topic pair');
});

test('mutual-knn caps degree, removes hubness and bridges components', () => {
  const rows = createRows();
  const edges = listDocumentSimilarities(createMockDb(rows), {
    strategy: 'mutual-knn',
    k: 4,
  });

  const degree = new Map(rows.map((row) => [row.documentKey, 0]));
  const parent = new Map(rows.map((row) => [row.documentKey, row.documentKey]));
  const find = (key) => {
    let current = key;
    while (parent.get(current) !== current) {
      parent.set(current, parent.get(parent.get(current)));
      current = parent.get(current);
    }
    return current;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };

  for (const edge of edges) {
    assert.ok(Number.isFinite(edge.similarity));
    degree.set(edge.sourceDocumentKey, degree.get(edge.sourceDocumentKey) + 1);
    degree.set(edge.targetDocumentKey, degree.get(edge.targetDocumentKey) + 1);
    if (!edge.isBridge) {
      assert.ok(degree.get(edge.sourceDocumentKey) <= 4);
      assert.ok(degree.get(edge.targetDocumentKey) <= 4);
    } else {
      assert.ok(edge.rankWeight >= 0.25);
    }
    union(edge.sourceDocumentKey, edge.targetDocumentKey);
  }

  assert.equal(new Set(rows.map((row) => find(row.documentKey))).size, 1);
  assert.ok(edges.length < rows.length * 4, 'mutual kNN should not approach the old global top-N density');
  assert.ok(edges.every((edge) => edge.sourceDocumentKey < edge.targetDocumentKey), 'pair orientation is deterministic');
});

test('geometry cache returns the same document set for the same key', () => {
  const rows = createRows();
  const db = createMockDb(rows);
  const first = buildDocumentGeometry(db, { components: 2 });
  const second = buildDocumentGeometry(db, { components: 2 });
  assert.equal(second.documents.length, first.documents.length);
  assert.deepEqual(
    second.documents.map((document) => document.documentKey),
    first.documents.map((document) => document.documentKey),
  );
});

test('mutual-knn clamps k to 1..20 and defaults to the same algorithm', () => {
  const rows = createRows();
  const db = createMockDb(rows);
  const degreeOf = (edges) => {
    const degree = new Map();
    for (const edge of edges) {
      if (edge.isBridge) continue;
      degree.set(edge.sourceDocumentKey, (degree.get(edge.sourceDocumentKey) ?? 0) + 1);
      degree.set(edge.targetDocumentKey, (degree.get(edge.targetDocumentKey) ?? 0) + 1);
    }
    return Math.max(...degree.values());
  };

  const kOne = listDocumentSimilarities(db, { strategy: 'mutual-knn', k: 1 });
  assert.ok(kOne.length > 0);
  assert.ok(degreeOf(kOne) <= 1, 'k=1 must keep degree <= 1');

  const kHundred = listDocumentSimilarities(db, { strategy: 'mutual-knn', k: 100 });
  assert.ok(degreeOf(kHundred) <= 20, 'k must clamp at MAX_MUTUAL_NEIGHBORS=20');

  const defaultStrategy = listDocumentSimilarities(db, { k: 4 });
  const explicit = listDocumentSimilarities(db, { strategy: 'mutual-knn', k: 4 });
  assert.deepEqual(defaultStrategy, explicit);
});

test('bridge=false preserves disconnected components', () => {
  const rows = createRows();
  const db = createMockDb(rows);
  const bridged = listDocumentSimilarities(db, { strategy: 'mutual-knn', k: 1 });
  const unbridged = listDocumentSimilarities(db, { strategy: 'mutual-knn', k: 1, bridge: false });

  const components = (edges) => {
    const parent = new Map(rows.map((row) => [row.documentKey, row.documentKey]));
    const find = (key) => {
      let current = key;
      while (parent.get(current) !== current) {
        parent.set(current, parent.get(parent.get(current)));
        current = parent.get(current);
      }
      return current;
    };
    for (const edge of edges) {
      const left = find(edge.sourceDocumentKey);
      const right = find(edge.targetDocumentKey);
      if (left !== right) parent.set(right, left);
    }
    return new Set(rows.map((row) => find(row.documentKey))).size;
  };

  assert.equal(components(bridged), 1);
  assert.ok(components(unbridged) > 1, 'disabling bridge must expose genuine topic isolation');
});

test('ABTT adapts components by N (2,3,4,10,50) and epsilon guards tiny norms without NaN', () => {
  assert.equal(normalizeVector(new Float64Array([1e-12, -1e-12, 0])), null);
  assert.equal(resolveAdaptiveGeometryComponents(2), 0);
  assert.equal(resolveAdaptiveGeometryComponents(3), 0);
  assert.equal(resolveAdaptiveGeometryComponents(4), 0);
  assert.equal(resolveAdaptiveGeometryComponents(10), 0);
  assert.equal(resolveAdaptiveGeometryComponents(12), 1);
  assert.equal(resolveAdaptiveGeometryComponents(29), 1);
  assert.equal(resolveAdaptiveGeometryComponents(30), 2);
  assert.equal(resolveAdaptiveGeometryComponents(50), 2);

  for (const n of [2, 3, 4, 10, 50]) {
    const dimension = 16;
    const rows = Array.from({ length: n }, (_, index) => {
      const vec = new Float32Array(dimension);
      for (let axis = 0; axis < dimension; axis += 1) {
        vec[axis] = axis === (index % dimension) ? 1 : (axis === 0 ? 0.5 : 0.02 * ((index + axis) % 5));
      }
      return {
        documentKey: `n${n}-doc-${String(index).padStart(3, '0')}`,
        dimension,
        embeddingModelKey: 'adaptive-model',
        embedding: vec,
        sourceTypesJson: '["mineru-markdown"]',
        updatedAt: 2000 + index,
      };
    });
    // Near-identical pair for small-N ABTT testing
    if (n <= 4) {
      rows[1].embedding = Float32Array.from(rows[0].embedding);
    }
    const db = createMockDb(rows);
    const geometry = buildDocumentGeometry(db);
    assert.equal(geometry.documents.length, n);
    assert.equal(geometry.effectiveComponents, resolveAdaptiveGeometryComponents(n));
    for (const doc of geometry.documents) {
      for (let i = 0; i < doc.vector.length; i += 1) {
        assert.ok(Number.isFinite(doc.vector[i]), `N=${n} geometry must stay finite`);
      }
    }
    const edges = listDocumentSimilarities(db, { strategy: 'mutual-knn', k: 4 });
    for (const edge of edges) {
      assert.ok(Number.isFinite(edge.similarity));
      assert.ok(Number.isFinite(edge.rankWeight));
      if (edge.isBridge) {
        assert.ok(edge.rankWeight >= BRIDGE_MIN_RANK_WEIGHT);
      }
    }
  }
});

test('mutual-knn filters below minCenteredCosine, averages ranks harmonically, and bridges best pair', () => {
  const dimension = 12;
  const makeVec = (hotAxis, bias = 0.05) => {
    const v = new Float32Array(dimension);
    for (let i = 0; i < dimension; i += 1) v[i] = bias;
    v[hotAxis] = 2;
    return v;
  };
  // 2 disconnected clusters + orthogonal low-similarity docs
  const rows = [
    { documentKey: 'a1', dimension, embeddingModelKey: 'm', embedding: makeVec(0, 0.01), updatedAt: 1 },
    { documentKey: 'a2', dimension, embeddingModelKey: 'm', embedding: makeVec(0, 0.02), updatedAt: 2 },
    { documentKey: 'b1', dimension, embeddingModelKey: 'm', embedding: makeVec(1, 0.01), updatedAt: 3 },
    { documentKey: 'b2', dimension, embeddingModelKey: 'm', embedding: makeVec(1, 0.02), updatedAt: 4 },
  ];
  // Strictly high threshold rejects weak cross-cluster noise before bridge connects the two components
  const db = createMockDb(rows);
  const strictUnbridged = listDocumentSimilarities(db, {
    strategy: 'mutual-knn',
    k: 3,
    minCenteredCosine: 0.5,
    bridge: false,
  });
  for (const edge of strictUnbridged) {
    assert.ok(edge.similarity >= 0.5);
  }
  assert.equal(DEFAULT_MUTUAL_MIN_SIMILARITY, 0.15);

  const bridged = listDocumentSimilarities(db, {
    strategy: 'mutual-knn',
    k: 3,
    minCenteredCosine: 0.5,
    bridge: true,
  });
  const bridges = bridged.filter((edge) => edge.isBridge);
  assert.ok(bridges.length >= 1, 'disconnected clusters must be connected by Prim bridge');
  assert.ok(bridges.every((edge) => edge.rankWeight >= BRIDGE_MIN_RANK_WEIGHT));
});

test('geometry removes 1200-doc hard cap and uses d<N covariance path + isolated DB/fingerprint cache', () => {
  const dimension = 8; // d < N covariance branch
  const count = 1250;
  const rows = Array.from({ length: count }, (_, index) => {
    const v = new Float32Array(dimension);
    const cluster = index % 4;
    for (let axis = 0; axis < dimension; axis += 1) {
      v[axis] = (axis === cluster ? 2 : 0.2) + 0.05 * Math.sin(index + axis);
    }
    return {
      documentKey: `scale-${String(index).padStart(4, '0')}`,
      dimension,
      embeddingModelKey: 'cov-model',
      embedding: v,
      sourceTypesJson: '["mineru-markdown"]',
      updatedAt: 3000 + index,
    };
  });

  const db1 = createMockDb(rows);
  const geom1 = buildDocumentGeometry(db1);
  assert.equal(geom1.documents.length, count, 'must not truncate corpus at 1200 documents');
  assert.equal(geom1.effectiveComponents, 2);

  // Separate DB instance with different document set must never collide in geometry cache
  const db2 = createMockDb(rows.slice(0, 40));
  const geom2 = buildDocumentGeometry(db2);
  assert.equal(geom2.documents.length, 40);

  // Re-reading same mock db with different document keys (same updatedAt max) misses due to fingerprint
  const modifiedRows = rows.slice(0, 40).map((row, idx) => ({
    ...row,
    documentKey: `renamed-${idx}`,
  }));
  const db2Changed = createMockDb(modifiedRows);
  const geom2Changed = buildDocumentGeometry(db2Changed);
  assert.equal(geom2Changed.documents[0].documentKey, 'renamed-0');
});

test('M2: documentGeometryCache & mutualKnnEdgeCache hit across separate file-backed DatabaseSync connections', () => {
  resetDocumentGeometryCache();
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-m2-cache-'));
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  try {
    const setupDb = new DatabaseSync(dbPath);
    setupDb.exec(`
      CREATE TABLE rag_document_vectors (
        document_key TEXT NOT NULL,
        embedding_model_key TEXT NOT NULL,
        dimension INTEGER NOT NULL,
        embedding BLOB NOT NULL,
        source_types_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (document_key, embedding_model_key)
      );
    `);
    const insert = setupDb.prepare(`
      INSERT INTO rag_document_vectors (document_key, embedding_model_key, dimension, embedding, source_types_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const row of createRows()) {
      insert.run(
        row.documentKey,
        row.embeddingModelKey,
        row.dimension,
        new Uint8Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength),
        row.sourceTypesJson,
        row.updatedAt,
      );
    }
    setupDb.close();

    const conn1 = new DatabaseSync(dbPath, { readOnly: true });
    let edges1;
    try {
      edges1 = listDocumentSimilarities(conn1, { strategy: 'mutual-knn', k: 4, embeddingModelKey: 'test-model' });
    } finally {
      conn1.close();
    }

    const conn2 = new DatabaseSync(dbPath, { readOnly: true });
    let edges2;
    try {
      edges2 = listDocumentSimilarities(conn2, { strategy: 'mutual-knn', k: 4, embeddingModelKey: 'test-model' });
    } finally {
      conn2.close();
    }

    const stats = getDocumentGeometryCacheStats();
    assert.ok(stats.hits >= 1, `expected geometry cache hit across reopened DB connections, got ${JSON.stringify(stats)}`);
    assert.ok(stats.edgeHits >= 1, `expected mutual-knn edge cache hit across reopened DB connections, got ${JSON.stringify(stats)}`);
    assert.deepEqual(edges2, edges1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: upper-triangular bounded listMutualKnnEdges matches naive O(N^2) reference and enforces maxCandidates', () => {
  const rows = createRows();
  const geometry = buildDocumentGeometry(createMockDb(rows), { components: 2 });
  const k = 4;
  const minSimilarity = DEFAULT_MUTUAL_MIN_SIMILARITY;
  const actual = listMutualKnnEdges(geometry, { k, minSimilarity, bridge: false });

  // Reference naive O(N^2) computation
  const docs = geometry.documents;
  const dot = (a, b) => {
    let s = 0;
    for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
    return s;
  };
  const rankMaps = docs.map((doc, i) => {
    const scored = [];
    for (let j = 0; j < docs.length; j += 1) {
      if (i === j) continue;
      scored.push({ index: j, similarity: dot(doc.vector, docs[j].vector) });
    }
    scored.sort((a, b) => b.similarity - a.similarity || a.index - b.index);
    const map = new Map();
    scored.slice(0, k).filter((e) => e.similarity >= minSimilarity).forEach((e, rank) => map.set(e.index, { rank, similarity: e.similarity }));
    return map;
  });
  const expectedKeys = [];
  for (let i = 0; i < docs.length; i += 1) {
    for (const [j, leftMeta] of rankMaps[i]) {
      if (j <= i) continue;
      const rightMeta = rankMaps[j].get(i);
      if (!rightMeta) continue;
      const wL = 1 - leftMeta.rank / k;
      const wR = 1 - rightMeta.rank / k;
      expectedKeys.push({
        sourceDocumentKey: docs[i].documentKey,
        targetDocumentKey: docs[j].documentKey,
        similarity: leftMeta.similarity,
        rankWeight: (2 * wL * wR) / (wL + wR),
      });
    }
  }
  expectedKeys.sort((a, b) => b.similarity - a.similarity
    || a.sourceDocumentKey.localeCompare(b.sourceDocumentKey)
    || a.targetDocumentKey.localeCompare(b.targetDocumentKey));

  assert.equal(actual.length, expectedKeys.length);
  for (let idx = 0; idx < actual.length; idx += 1) {
    assert.equal(actual[idx].sourceDocumentKey, expectedKeys[idx].sourceDocumentKey);
    assert.equal(actual[idx].targetDocumentKey, expectedKeys[idx].targetDocumentKey);
    assert.ok(Math.abs(actual[idx].similarity - expectedKeys[idx].similarity) < 1e-12);
    assert.ok(Math.abs(actual[idx].rankWeight - expectedKeys[idx].rankWeight) < 1e-12);
  }

  // maxCandidates cap is enforced on mutual-knn
  const capped = listMutualKnnEdges(geometry, { k: 4, maxCandidates: 5, bridge: false });
  const allowed5 = new Set(docs.slice(0, 5).map((d) => d.documentKey));
  assert.ok(capped.every((edge) => allowed5.has(edge.sourceDocumentKey) && allowed5.has(edge.targetDocumentKey)));
});

test('M2: get_paper_graph_neighbors never executes an unfiltered full-table scan on paper_references', () => {
  const { getPaperGraphNeighbors } = require('../electron/mcp/domains/graph.cjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-m2-refs-'));
  const libPath = path.join(dir, 'paperquay-library.sqlite');
  try {
    const setupDb = new DatabaseSync(libPath);
    setupDb.exec(`
      CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT, doi TEXT, year TEXT, publication TEXT, rag_enabled INTEGER DEFAULT 1);
      CREATE TABLE authors (paper_id TEXT, name TEXT, sort_order INTEGER);
      CREATE TABLE paper_references (paper_id TEXT, seq INTEGER, doi TEXT, title TEXT, authors TEXT, year TEXT, unstructured TEXT);
      INSERT INTO papers VALUES
        ('p1', 'Tiltrotor Aerodynamics Study', '10.1000/tilt.1', '2025', 'J. Aero', 1),
        ('p2', 'Hover Noise Analysis', '10.1000/noise.2', '2026', 'AIAA J', 1);
      INSERT INTO paper_references VALUES
        ('p1', 1, '10.1000/other.9', 'Unrelated Paper', 'Doe', '2020', NULL),
        ('p2', 1, '10.1000/tilt.1', 'Tiltrotor Aerodynamics Study', 'Smith', '2025', NULL);
    `);
    setupDb.close();

    const executedRefSql = [];
    const mockService = {
      appPaths: { dataDir: dir, libraryDatabasePath: libPath },
      getLibraryDb() {
        const rawDb = new DatabaseSync(libPath, { readOnly: true });
        return {
          prepare(sql) {
            if (/FROM\s+paper_references/i.test(sql)) executedRefSql.push(sql);
            return rawDb.prepare(sql);
          },
          close() {
            rawDb.close();
          },
        };
      },
      getRagDb() {
        return null;
      },
      resolveEmbeddingConfig() {
        return null;
      },
    };

    const result = getPaperGraphNeighbors(mockService, {
      paperId: 'p1',
      includeCitations: true,
      includeSemantic: false,
      includeCoAuthors: false,
      includeCustomRelations: false,
      includeNotes: false,
    });
    assert.equal(result.citations.citedBy.length, 1);
    assert.equal(result.citations.citedBy[0].paperId, 'p2');
    assert.ok(executedRefSql.length >= 2);
    for (const sql of executedRefSql) {
      assert.match(sql, /\bWHERE\b/i, `paper_references query must use SQL WHERE prefilter: ${sql}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: listMutualKnnEdges N=1000 x D=1536 stays far below 2097ms cold budget and hits warm cache', {
  skip: process.env.CI ? 'shared CI runners vary in single-core throughput' : false,
}, () => {
  resetDocumentGeometryCache();
  const N = 1000;
  const D = 1536;
  let seed = 99 >>> 0;
  const nextRand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed / 4294967296;
  };
  const clusterCount = 20;
  const clusterCenters = Array.from({ length: clusterCount }, () => {
    const center = new Float32Array(D);
    for (let axis = 0; axis < D; axis += 1) center[axis] = nextRand() * 2 - 1;
    return normalizeVector(center);
  });
  const documents = Array.from({ length: N }, (_, index) => {
    const raw = new Float32Array(D);
    const center = index < N - 20 ? clusterCenters[index % clusterCount] : null;
    for (let axis = 0; axis < D; axis += 1) {
      const noise = (nextRand() * 2 - 1) * 0.03;
      raw[axis] = center ? center[axis] + noise : noise;
    }
    return {
      documentKey: `doc-${String(index).padStart(4, '0')}`,
      vector: normalizeVector(raw),
      sourceTypes: [],
    };
  });
  const geometry = { documents, cacheKey: 'bench-n1000-d1536' };

  const coldStart = performance.now();
  const coldEdges = listMutualKnnEdges(geometry, { k: 8, bridge: true });
  const coldMs = performance.now() - coldStart;

  const warmStart = performance.now();
  const warmEdges = listMutualKnnEdges(geometry, { k: 8, bridge: true });
  const warmMs = performance.now() - warmStart;

  assert.ok(coldEdges.length > 0, 'expected non-empty mutual-knn edges for N=1000');
  assert.ok(coldEdges.some((edge) => edge.isBridge), 'expected bridge edges connecting clusters/outliers');
  assert.equal(warmEdges.length, coldEdges.length);
  assert.ok(coldMs < 1500, `N=1000 mutual-knn cold run took ${coldMs.toFixed(1)}ms (expected < 1500ms, old baseline 2097ms)`);
  assert.ok(warmMs < 50, `N=1000 mutual-knn warm cache hit took ${warmMs.toFixed(2)}ms (expected < 50ms)`);
});

test('M2: createQaRetrievalToolbox offloads get_paper_graph_neighbors semantic similarity to ragStore worker even with appPaths.dataDir', async () => {
  const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-m2-worker-offload-'));
  const libPath = path.join(dir, 'paperquay-library.sqlite');
  const ragPath = path.join(dir, 'paperquay-rag.sqlite');
  try {
    const libDb = new DatabaseSync(libPath);
    libDb.exec(`
      CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT, doi TEXT, year TEXT, publication TEXT, rag_enabled INTEGER DEFAULT 1);
      CREATE TABLE authors (paper_id TEXT, name TEXT, sort_order INTEGER);
      CREATE TABLE paper_references (paper_id TEXT, seq INTEGER, doi TEXT, title TEXT, authors TEXT, year TEXT, unstructured TEXT);
      INSERT INTO papers VALUES
        ('p1', 'Paper One', NULL, '2025', 'J1', 1),
        ('p2', 'Paper Two', NULL, '2026', 'J2', 1);
    `);
    libDb.close();

    const ragDb = new DatabaseSync(ragPath);
    ragDb.exec(`
      CREATE TABLE rag_document_vectors (
        document_key TEXT NOT NULL,
        embedding_model_key TEXT NOT NULL,
        dimension INTEGER NOT NULL,
        embedding BLOB NOT NULL,
        source_types_json TEXT DEFAULT '[]'
      );
      INSERT INTO rag_document_vectors VALUES
        ('native-library:p1', 'test-model', 2, X'0000803F00000000', '["mineru-markdown"]'),
        ('native-library:p2', 'test-model', 2, X'0000803F00000000', '["mineru-markdown"]');
    `);
    ragDb.close();

    let workerCalls = 0;
    const toolbox = createQaRetrievalToolbox({
      scopeMode: 'library',
      currentDocumentKey: 'native-library:p1',
      scopePapers: [
        { paperId: 'p1', documentKey: 'native-library:p1', title: 'Paper One' },
        { paperId: 'p2', documentKey: 'native-library:p2', title: 'Paper Two' },
      ],
      trustedContext: {
        appPaths: {
          dataDir: dir,
          libraryDatabasePath: libPath,
          ragDatabasePath: ragPath,
        },
        ragStore: {
          available: true,
          async listDocumentSimilarities(request) {
            workerCalls += 1;
            assert.equal(request.strategy, 'mutual-knn');
            return [{
              sourceDocumentKey: 'native-library:p1',
              targetDocumentKey: 'native-library:p2',
              similarity: 0.91,
              isBridge: false,
            }];
          },
        },
      },
    });
    try {
      const result = await toolbox.execute('get_paper_graph_neighbors', {
        paperRef: 'p1',
        includeCitations: false,
        includeSemantic: true,
        includeCoAuthors: false,
        includeCustomRelations: false,
        includeNotes: false,
      });
      assert.equal(workerCalls, 1, 'desktop Sidebar QA must offload semantic similarity to ragStore worker');
      assert.equal(result?.semanticNeighbors?.length, 1);
      assert.equal(result.semanticNeighbors[0].paperId, 'p2');
    } finally {
      await toolbox.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
