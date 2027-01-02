const fs = require('node:fs');
const { cleanString, toError } = require('../textUtils.cjs');
const { createAppSettingsStore, resolveRerankSettings } = require('../appSettings.cjs');
const { comparablePath } = require('../../shared/pathUtils.cjs');
const { paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { estimateTextTokens } = require('../../../src/shared/qaTokenEstimate.cjs');
const { buildDerivedOverviewOutline, computeStructureFingerprint } = require('./structureRecovery.cjs');
const {
  buildFtsMatchQuery,
  buildLayeredFtsMatchQueries,
  computeQueryTermCoverage,
  dedupeCrossSourceByPage,
  applyPerPaperDiversityQuota,
  extractShortCoreTerms,
  scoreChunkByExactQuerySignals,
  stripChunkMetadataHeader,
} = require('../../../src/shared/ragQueryUtils.cjs');
const {
  assembleNeighborSnippets,
  detectStrongLexicalSignal,
  getTableColumns,
  normalizeRangeFilter,
  ragResultKey,
  rrfFuse,
  searchFtsChunks,
  searchExactSignalChunks,
  mergeRankedRows,
  searchVectorChunks,
} = require('../../shared/ragSearch.cjs');
const {
  RAG_DOCUMENTS_TABLE_NAME,
  RAG_NODES_FTS_TABLE_NAME,
  RAG_NODES_TABLE_NAME,
  getVectorTableSchemaInfo,
  hasChunkXrefsTable,
  hasRagDocumentsTable,
  hasRagNodesFtsTable,
  hasRagNodesTable,
  hasVectorTable,
  quantizeFloat32ToInt8,
} = require('./schema.cjs');
const {
  rerankCandidates,
  rerankWithLlmListwise,
} = require('./rerank.cjs');
const {
  decodeEmbeddingValue,
  getStatus,
  normalizeBoundedString,
  normalizeDocumentKey,
  normalizeNonNegativeInteger,
  normalizeRequiredString,
  normalizeSourceType,
  parseStoredSectionPath,
  rowToDocumentStructureMeta,
  selectPrimaryDocumentSourceType,
  toFloat32Array,
  validateEmbedding,
} = require('./indexing.cjs');

const MAX_RAG_RETRIEVAL_TOP_K = 100;
const MAX_CONTEXT_NEIGHBORS = 8;
const DEFAULT_RRF_POOL_MIN = 35;
const DEFAULT_RRF_POOL_MAX = 40;
const DEFAULT_MAX_XREF_ITEMS = 4;
const DEFAULT_MAX_XREF_TOKENS = 1200;
const DEFAULT_MAX_AUTO_MERGE_TOKENS = 1200;
const MAX_SECTION_XREF_TOKENS = 350;
// S5-GRAPH-2：文档相似度是 O(n^2) 热点。候选向量集与输出边数都有上限，
// 超过上限时按 document_key 升序确定性地截断，再做 top-K 保留。
const DEFAULT_MAX_SIMILARITY_CANDIDATES = 2000;
const MAX_SIMILARITY_CANDIDATES = 5000;
const MAX_SIMILARITY_EDGE_LIMIT = 1000;
const DEFAULT_MUTUAL_NEIGHBORS = 10;
const MAX_MUTUAL_NEIGHBORS = 20;
const MAX_MUTUAL_EDGE_LIMIT = 20000;
const DEFAULT_GEOMETRY_COMPONENTS = 2;
const MAX_GEOMETRY_COMPONENTS = 3;
const VECTOR_NORM_EPSILON = 1e-9;
const DEFAULT_MUTUAL_MIN_SIMILARITY = 0.15;
const BRIDGE_MIN_RANK_WEIGHT = 0.25;
const DOCUMENT_GEOMETRY_VERSION = 'abtt-adaptive-mutual-knn-v2';
const documentGeometryCache = new Map();
const MAX_DOCUMENT_GEOMETRY_CACHE = 6;
const mutualKnnEdgeCache = new Map();
const MAX_MUTUAL_KNN_EDGE_CACHE = 6;
const dbCacheIds = new WeakMap();
let nextDbCacheId = 1;
const geometryCacheStats = {
  hits: 0,
  misses: 0,
  edgeHits: 0,
  edgeMisses: 0,
  blobDecodes: 0,
};

function getDocumentGeometryCacheStats() {
  return {
    hits: geometryCacheStats.hits,
    misses: geometryCacheStats.misses,
    size: documentGeometryCache.size,
    edgeHits: geometryCacheStats.edgeHits,
    edgeMisses: geometryCacheStats.edgeMisses,
    edgeCacheSize: mutualKnnEdgeCache.size,
    blobDecodes: geometryCacheStats.blobDecodes,
  };
}

function resetDocumentGeometryCache() {
  documentGeometryCache.clear();
  mutualKnnEdgeCache.clear();
  geometryCacheStats.hits = 0;
  geometryCacheStats.misses = 0;
  geometryCacheStats.edgeHits = 0;
  geometryCacheStats.edgeMisses = 0;
  geometryCacheStats.blobDecodes = 0;
}

function resolveDbCacheId(db) {
  if (!db || typeof db !== 'object') return 'db:none';
  let location = '';
  try {
    if (typeof db.location === 'function') {
      location = cleanString(db.location());
    }
  } catch {
    location = '';
  }
  if (location && location !== ':memory:') {
    return `file:${comparablePath(location)}`;
  }
  let id = dbCacheIds.get(db);
  if (!id) {
    id = nextDbCacheId;
    nextDbCacheId += 1;
    dbCacheIds.set(db, id);
  }
  return `mem:${id}`;
}

function computeDocumentSetFingerprint(documents) {
  let h1 = 2166136261;
  let h2 = 33554467;
  const feed = (value) => {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 ^= (code + index) & 0xffff;
      h2 = Math.imul(h2, 2654435761);
    }
  };
  for (const doc of documents) {
    feed(`${doc.documentKey}@${Number(doc.updatedAt) || 0}\u0001`);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

function resolveAdaptiveGeometryComponents(documentCount, requestedComponents = DEFAULT_GEOMETRY_COMPONENTS) {
  const requested = Math.min(
    MAX_GEOMETRY_COMPONENTS,
    Math.max(0, normalizeNonNegativeInteger(requestedComponents, DEFAULT_GEOMETRY_COMPONENTS)),
  );
  if (documentCount < 12) return 0;
  if (documentCount < 30) return Math.min(requested, 1);
  return Math.min(requested, 2);
}

function vectorNorm(vector) {
  let sum = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = Number(vector[index]) || 0;
    sum += value * value;
  }
  return Math.sqrt(sum);
}

function normalizeVector(vector) {
  const norm = vectorNorm(vector);
  if (!Number.isFinite(norm) || norm <= VECTOR_NORM_EPSILON) return null;
  const normalized = new Float64Array(vector.length);
  for (let index = 0; index < vector.length; index += 1) {
    normalized[index] = vector[index] / norm;
  }
  return normalized;
}

/** Exact left-to-right IEEE-754 dot product kept as a small monomorphic helper for V8 TurboFan. */
function dotProductSequential(left, right) {
  const length = left.length < right.length ? left.length : right.length;
  let sum = 0;
  for (let axis = 0; axis < length; axis += 1) {
    sum += left[axis] * right[axis];
  }
  return sum;
}

function dotProduct(left, right) {
  const len = left.length;
  let sum0 = 0;
  let sum1 = 0;
  let sum2 = 0;
  let sum3 = 0;
  let index = 0;
  const limit = len - 3;
  for (; index < limit; index += 4) {
    sum0 += left[index] * right[index];
    sum1 += left[index + 1] * right[index + 1];
    sum2 += left[index + 2] * right[index + 2];
    sum3 += left[index + 3] * right[index + 3];
  }
  let dot = sum0 + sum1 + sum2 + sum3;
  for (; index < len; index += 1) {
    dot += left[index] * right[index];
  }
  return dot;
}

function canonicalizeDocumentKey(documentKey) {
  return documentKey.startsWith('native-library:')
    ? documentKey.slice('native-library:'.length)
    : documentKey;
}

function shouldPreferDocumentEntry(candidate, existing) {
  const candidateHasMineru = candidate.sourceTypes.includes('mineru-markdown');
  const existingHasMineru = existing.sourceTypes.includes('mineru-markdown');
  if (candidateHasMineru !== existingHasMineru) return candidateHasMineru;

  const candidateBare = !candidate.documentKey.startsWith('native-library:');
  const existingBare = !existing.documentKey.startsWith('native-library:');
  if (candidateBare !== existingBare) return candidateBare;

  return (Number(candidate.updatedAt) || 0) > (Number(existing.updatedAt) || 0);
}

/**
 * KG-07: Read only lightweight vector metadata (no 4096-d BLOBs) so
 * buildDocumentGeometry can check documentGeometryCache BEFORE decoding BLOBs.
 */
function readDocumentVectorMetadata(db, request = {}) {
  const allowedDocumentKeys = Array.isArray(request.documentKeys)
    ? new Set(request.documentKeys.map((key) => cleanString(key)).filter(Boolean))
    : null;
  const requestedModelKey = cleanString(request.embeddingModelKey);
  const dedupeNativePrefix = request.dedupeNativeLibraryPrefix !== false;
  const where = [
    `NOT EXISTS (
      SELECT 1 FROM json_each(rag_document_vectors.source_types_json) WHERE value = 'note'
    )`,
  ];
  const params = [];

  const blocked = expandExcludedDocumentKeys(request.excludedDocumentKeys);
  if (blocked.size) {
    where.push('document_key NOT IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify([...blocked]));
  }
  if (allowedDocumentKeys) {
    where.push('document_key IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(Array.from(allowedDocumentKeys).sort()));
  }
  if (requestedModelKey) {
    where.push('embedding_model_key = ?');
    params.push(requestedModelKey);
  }

  const rows = db.prepare(`
    SELECT
      document_key AS documentKey,
      dimension,
      embedding_model_key AS embeddingModelKey,
      source_types_json AS sourceTypesJson,
      updated_at AS updatedAt
    FROM rag_document_vectors
    WHERE ${where.join(' AND ')}
    ORDER BY document_key, dimension
  `).all(...params);

  const groups = new Map();
  for (const row of rows) {
    const documentKey = cleanString(row.documentKey);
    const dimension = Number(row.dimension);
    const modelKey = cleanString(row.embeddingModelKey) || 'unknown';

    if (!documentKey || !Number.isFinite(dimension) || dimension <= 0) continue;
    if (allowedDocumentKeys && !allowedDocumentKeys.has(documentKey)) continue;

    const groupKey = `${modelKey}\u0000${dimension}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        modelKey,
        rawModelKey: cleanString(row.embeddingModelKey),
        dimension,
        documents: [],
        byCanonical: new Map(),
        maxUpdatedAt: 0,
      };
      groups.set(groupKey, group);
    }

    const entry = {
      documentKey,
      sourceTypes: parseSourceTypesJson(row.sourceTypesJson),
      updatedAt: Number(row.updatedAt) || 0,
    };

    if (dedupeNativePrefix) {
      const canonical = canonicalizeDocumentKey(documentKey);
      const existingIndex = group.byCanonical.get(canonical);
      if (existingIndex !== undefined) {
        if (shouldPreferDocumentEntry(entry, group.documents[existingIndex])) {
          group.documents[existingIndex] = entry;
        }
      } else {
        group.byCanonical.set(canonical, group.documents.length);
        group.documents.push(entry);
      }
    } else {
      group.documents.push(entry);
    }
    group.maxUpdatedAt = Math.max(group.maxUpdatedAt, entry.updatedAt);
  }

  let selected = null;
  for (const group of groups.values()) {
    if (!selected
      || group.documents.length > selected.documents.length
      || (group.documents.length === selected.documents.length && group.maxUpdatedAt > selected.maxUpdatedAt)
      || (group.documents.length === selected.documents.length
        && group.maxUpdatedAt === selected.maxUpdatedAt
        && `${group.modelKey}\u0000${group.dimension}` < `${selected.modelKey}\u0000${selected.dimension}`)) {
      selected = group;
    }
  }

  if (!selected) {
    return {
      documents: [],
      modelKey: requestedModelKey || null,
      rawModelKey: requestedModelKey || '',
      dimension: 0,
      maxUpdatedAt: 0,
    };
  }

  selected.documents.sort((left, right) => left.documentKey.localeCompare(right.documentKey));
  return {
    documents: selected.documents,
    modelKey: selected.modelKey,
    rawModelKey: selected.rawModelKey,
    dimension: selected.dimension,
    maxUpdatedAt: selected.maxUpdatedAt,
  };
}

function hydrateDocumentVectorsFromMetadata(db, metadata) {
  if (!metadata || metadata.documents.length === 0) {
    return { ...metadata, documents: [] };
  }
  const keys = metadata.documents.map((doc) => doc.documentKey);
  const metaByKey = new Map(metadata.documents.map((doc) => [doc.documentKey, doc]));
  // Keep JSON document_key array as parameter #1 so lightweight mock DBs that inspect params[0]
  // stay compatible alongside real SQLite queries.
  const rows = db.prepare(`
    SELECT
      document_key AS documentKey,
      dimension,
      embedding_model_key AS embeddingModelKey,
      embedding
    FROM rag_document_vectors
    WHERE document_key IN (SELECT value FROM json_each(?))
      AND dimension = ?
      AND COALESCE(NULLIF(TRIM(embedding_model_key), ''), 'unknown') = ?
  `).all(JSON.stringify(keys), metadata.dimension, metadata.modelKey);

  const decodedByKey = new Map();
  for (const row of rows) {
    const documentKey = cleanString(row.documentKey);
    if (!documentKey || !metaByKey.has(documentKey)) continue;
    if (row.dimension !== undefined && Number(row.dimension) !== metadata.dimension) continue;
    if (row.embeddingModelKey !== undefined) {
      const rowModelKey = cleanString(row.embeddingModelKey) || 'unknown';
      if (rowModelKey !== metadata.modelKey) continue;
    }
    const vector = decodeEmbeddingValue(row.embedding, metadata.dimension);
    geometryCacheStats.blobDecodes += 1;
    if (vector) decodedByKey.set(documentKey, vector);
  }

  const documents = [];
  for (const meta of metadata.documents) {
    const vector = decodedByKey.get(meta.documentKey);
    if (!vector) continue;
    documents.push({ ...meta, vector });
  }
  return {
    ...metadata,
    documents,
  };
}

/**
 * 读取同一 embedding 模型、同一维度的文档向量。
 *
 * 旧缓存可能同时存在多个模型；选“文档数最多”的一组，避免把不同模型的
 * 平均向量混在一起做几何。没有模型键的旧数据按 unknown 处理。
 */
function readDocumentVectors(db, request = {}) {
  const metadata = readDocumentVectorMetadata(db, request);
  return hydrateDocumentVectorsFromMetadata(db, metadata);
}

/**
 * 用对称矩阵（Gram 或 d×d 协方差）上的幂迭代求前 D 个主成分。
 */
function topPrincipalComponents(gram, count) {
  const size = Math.sqrt(gram.length) | 0;
  const matrix = Float64Array.from(gram);
  const components = [];

  for (let componentIndex = 0; componentIndex < count; componentIndex += 1) {
    let vector = new Float64Array(size);
    for (let index = 0; index < size; index += 1) {
      vector[index] = Math.sin((index + 1) * (componentIndex + 1) * 1.6180339887498949);
    }
    if (size > componentIndex) vector[componentIndex] += 1;

    const orthogonalize = (candidate) => {
      for (const previous of components) {
        const projection = dotProduct(candidate, previous);
        for (let index = 0; index < size; index += 1) {
          candidate[index] -= projection * previous[index];
        }
      }
    };

    orthogonalize(vector);
    let norm = vectorNorm(vector);
    if (norm <= 1e-12) break;
    for (let index = 0; index < size; index += 1) vector[index] /= norm;

    for (let iteration = 0; iteration < 96; iteration += 1) {
      const next = new Float64Array(size);
      for (let row = 0; row < size; row += 1) {
        let sum = 0;
        const offset = row * size;
        for (let column = 0; column < size; column += 1) {
          sum += matrix[offset + column] * vector[column];
        }
        next[row] = sum;
      }

      orthogonalize(next);
      norm = vectorNorm(next);
      if (norm <= 1e-12) {
        vector = null;
        break;
      }
      for (let index = 0; index < size; index += 1) next[index] /= norm;
      const convergence = Math.abs(dotProduct(vector, next));
      vector = next;
      if (convergence > 1 - 1e-10) break;
    }

    if (!vector) break;

    let eigenvalue = 0;
    for (let row = 0; row < size; row += 1) {
      eigenvalue += vector[row] * dotProduct(matrix.subarray(row * size, (row + 1) * size), vector);
    }
    if (!(eigenvalue > 1e-9)) break;

    components.push(vector);
    // 对称矩阵的降幂：A <- A - λ v vᵀ
    for (let row = 0; row < size; row += 1) {
      for (let column = 0; column < size; column += 1) {
        matrix[row * size + column] -= eigenvalue * vector[row] * vector[column];
      }
    }
  }

  return components;
}

/**
 * 大样本且高维时走无矩阵幂迭代（O(N·d) 每步），避免构建 N×N 或 d×d 矩阵阻塞 Worker。
 */
function topPrincipalComponentsMatrixFree(centered, dimension, count) {
  const components = [];
  const validRows = centered.filter(Boolean);
  if (validRows.length === 0) return components;

  for (let componentIndex = 0; componentIndex < count; componentIndex += 1) {
    let vector = new Float64Array(dimension);
    for (let axis = 0; axis < dimension; axis += 1) {
      vector[axis] = Math.sin((axis + 1) * (componentIndex + 1) * 1.6180339887498949);
    }
    if (dimension > componentIndex) vector[componentIndex] += 1;

    const orthogonalize = (candidate) => {
      for (const previous of components) {
        const projection = dotProduct(candidate, previous);
        for (let axis = 0; axis < dimension; axis += 1) {
          candidate[axis] -= projection * previous[axis];
        }
      }
    };

    orthogonalize(vector);
    let norm = vectorNorm(vector);
    if (norm <= 1e-12) break;
    for (let axis = 0; axis < dimension; axis += 1) vector[axis] /= norm;

    for (let iteration = 0; iteration < 64; iteration += 1) {
      const next = new Float64Array(dimension);
      for (const row of validRows) {
        const weight = dotProduct(row, vector);
        if (!weight) continue;
        for (let axis = 0; axis < dimension; axis += 1) {
          next[axis] += weight * row[axis];
        }
      }

      orthogonalize(next);
      norm = vectorNorm(next);
      if (norm <= 1e-12) {
        vector = null;
        break;
      }
      for (let axis = 0; axis < dimension; axis += 1) next[axis] /= norm;
      const convergence = Math.abs(dotProduct(vector, next));
      vector = next;
      if (convergence > 1 - 1e-9) break;
    }

    if (!vector) break;

    let rayleigh = 0;
    for (const row of validRows) {
      const proj = dotProduct(row, vector);
      rayleigh += proj * proj;
    }
    if (!(rayleigh > 1e-9)) break;
    components.push(vector);
  }

  return components;
}

/**
 * 文档几何：单位化 → 去均值（N>=3）→ 自适应 ABTT 去主成分 → 再单位化（含 1e-9 epsilon 保护）。
 * KG-07：先查轻量元数据指纹命中缓存，未命中再读取并解码 4096 维 BLOB。
 */
function buildDocumentGeometry(db, request = {}) {
  const metadata = readDocumentVectorMetadata(db, request);
  if (metadata.documents.length === 0) {
    return {
      ...metadata,
      geometryVersion: DOCUMENT_GEOMETRY_VERSION,
      documents: [],
    };
  }

  const explicitMaxCandidates = Number.isFinite(Number(request.maxCandidates))
    ? Math.min(MAX_SIMILARITY_CANDIDATES, Math.max(2, Math.trunc(Number(request.maxCandidates))))
    : null;
  if (explicitMaxCandidates !== null && metadata.documents.length > explicitMaxCandidates) {
    metadata.documents = metadata.documents.slice(0, explicitMaxCandidates);
  }

  const effectiveComponents = resolveAdaptiveGeometryComponents(metadata.documents.length, request.components);
  const docFingerprint = computeDocumentSetFingerprint(metadata.documents);
  const dbId = resolveDbCacheId(db);
  const cacheKey = [
    dbId,
    metadata.modelKey,
    metadata.dimension,
    metadata.documents.length,
    metadata.maxUpdatedAt,
    docFingerprint,
    effectiveComponents,
  ].join('\u0000');

  const cached = documentGeometryCache.get(cacheKey);
  if (cached) {
    geometryCacheStats.hits += 1;
    return cached;
  }
  geometryCacheStats.misses += 1;

  const source = hydrateDocumentVectorsFromMetadata(db, metadata);
  if (source.documents.length === 0) {
    return {
      ...source,
      geometryVersion: DOCUMENT_GEOMETRY_VERSION,
      documents: [],
    };
  }

  const normalized = source.documents.map((document) => normalizeVector(document.vector));
  const validCount = normalized.reduce((sum, vector) => sum + (vector ? 1 : 0), 0);

  let centered;
  if (validCount <= 2) {
    // N <= 2 时减均值会让两篇相似论文严格反向（cosine = -1），直接保留单位化向量。
    centered = normalized.map((vector) => (vector ? new Float64Array(vector) : null));
  } else {
    const mean = new Float64Array(source.dimension);
    for (const vector of normalized) {
      if (!vector) continue;
      for (let index = 0; index < source.dimension; index += 1) mean[index] += vector[index];
    }
    for (let index = 0; index < source.dimension; index += 1) mean[index] /= validCount;

    centered = normalized.map((vector) => {
      if (!vector) return null;
      const next = new Float64Array(source.dimension);
      for (let index = 0; index < source.dimension; index += 1) {
        next[index] = vector[index] - mean[index];
      }
      return next;
    });
  }

  let principalComponents = [];
  if (effectiveComponents > 0) {
    const size = centered.length;
    if (size <= source.dimension && size <= 400) {
      const gram = new Float64Array(size * size);
      for (let row = 0; row < size; row += 1) {
        if (!centered[row]) continue;
        for (let column = row; column < size; column += 1) {
          if (!centered[column]) continue;
          const value = dotProduct(centered[row], centered[column]);
          gram[row * size + column] = value;
          gram[column * size + row] = value;
        }
      }
      principalComponents = topPrincipalComponents(gram, effectiveComponents)
        .map((weights) => {
          const direction = new Float64Array(source.dimension);
          for (let row = 0; row < weights.length; row += 1) {
            const weight = weights[row];
            if (!weight || !centered[row]) continue;
            for (let axis = 0; axis < source.dimension; axis += 1) {
              direction[axis] += weight * centered[row][axis];
            }
          }
          return normalizeVector(direction);
        })
        .filter(Boolean);
    } else if (source.dimension < size && source.dimension <= 512) {
      const dim = source.dimension;
      const covariance = new Float64Array(dim * dim);
      for (const row of centered) {
        if (!row) continue;
        for (let i = 0; i < dim; i += 1) {
          const vi = row[i];
          if (!vi) continue;
          const offset = i * dim;
          for (let j = i; j < dim; j += 1) {
            covariance[offset + j] += vi * row[j];
          }
        }
      }
      for (let i = 0; i < dim; i += 1) {
        for (let j = 0; j < i; j += 1) {
          covariance[i * dim + j] = covariance[j * dim + i];
        }
      }
      principalComponents = topPrincipalComponents(covariance, effectiveComponents)
        .map((component) => normalizeVector(component))
        .filter(Boolean);
    } else {
      principalComponents = topPrincipalComponentsMatrixFree(centered, source.dimension, effectiveComponents);
    }
  }

  const documents = source.documents.map((document, index) => {
    const baseVector = centered[index];
    if (!baseVector) {
      return { ...document, vector: new Float64Array(source.dimension) };
    }

    const projected = new Float64Array(baseVector);
    for (const component of principalComponents) {
      const projection = dotProduct(projected, component);
      for (let axis = 0; axis < source.dimension; axis += 1) {
        projected[axis] -= projection * component[axis];
      }
    }

    // epsilon 保护：去主成分后残差极小时置为零向量，绝不放大数值噪声。
    const finalVector = normalizeVector(projected) ?? new Float64Array(source.dimension);
    return { ...document, vector: finalVector };
  });

  const result = {
    ...source,
    documents,
    effectiveComponents,
    geometryVersion: DOCUMENT_GEOMETRY_VERSION,
    cacheKey,
  };
  documentGeometryCache.set(cacheKey, result);
  if (documentGeometryCache.size > MAX_DOCUMENT_GEOMETRY_CACHE) {
    documentGeometryCache.delete(documentGeometryCache.keys().next().value);
  }
  return result;
}

function unionFind(size) {
  const parent = Array.from({ length: size }, (_, index) => index);
  const find = (value) => {
    let current = value;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]];
      current = parent[current];
    }
    return current;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
  };
  return { find, union };
}

/**
 * 互近邻语义边：
 * - 带可配置最低中心化余弦门槛（默认 >= 0.15）；
 * - 双向权重取调和均值；
 * - 断开的连通分量通过最大跨越相似对（Prim 树桥接）连通，并赋予 isBridge: true 与保底权重。
 */
function listMutualKnnEdges(geometry, request = {}) {
  const candidateLimit = Math.min(
    MAX_SIMILARITY_CANDIDATES,
    Math.max(2, normalizeNonNegativeInteger(request.maxCandidates, DEFAULT_MAX_SIMILARITY_CANDIDATES)),
  );
  const documents = geometry.documents.length > candidateLimit
    ? geometry.documents.slice(0, candidateLimit)
    : geometry.documents;
  const size = documents.length;
  if (size < 2) return [];

  const k = Math.min(
    MAX_MUTUAL_NEIGHBORS,
    Math.max(1, normalizeNonNegativeInteger(request.k, DEFAULT_MUTUAL_NEIGHBORS)),
  );
  const rawThreshold = request.minCenteredCosine ?? request.minSimilarity;
  const minSimilarity = Number.isFinite(Number(rawThreshold))
    ? Math.max(-1, Math.min(1, Number(rawThreshold)))
    : DEFAULT_MUTUAL_MIN_SIMILARITY;
  const bridgeEnabled = request.bridge !== false;
  const explicitLimit = Number.isFinite(Number(request.limit))
    ? Math.max(0, Math.min(MAX_MUTUAL_EDGE_LIMIT, Math.trunc(Number(request.limit))))
    : MAX_MUTUAL_EDGE_LIMIT;

  const edgeCacheKey = geometry.cacheKey
    ? `${geometry.cacheKey}\u0000${candidateLimit}\u0000${k}\u0000${minSimilarity}\u0000${bridgeEnabled ? 1 : 0}`
    : '';
  if (edgeCacheKey) {
    const cachedEdges = mutualKnnEdgeCache.get(edgeCacheKey);
    if (cachedEdges) {
      geometryCacheStats.edgeHits += 1;
      return cachedEdges.slice(0, explicitLimit);
    }
    geometryCacheStats.edgeMisses += 1;
  }

  // 上三角对称点积 + 每节点定长 typed-array top-k 有序槽，避免 O(N^2) 临时对象分配与重复点积。
  const topSims = new Float64Array(size * k);
  const topIndices = new Int32Array(size * k);
  const counts = new Int32Array(size);
  const worstSims = new Float64Array(size);
  const worstIndices = new Int32Array(size);
  topSims.fill(-Infinity);
  topIndices.fill(-1);
  worstSims.fill(-Infinity);
  worstIndices.fill(-1);

  const insertNeighbor = (node, other, sim) => {
    const count = counts[node];
    if (count === k) {
      const wSim = worstSims[node];
      if (sim < wSim || (sim === wSim && other > worstIndices[node])) {
        return;
      }
    }
    const base = node * k;
    let pos = count < k ? count : k - 1;
    while (pos > 0) {
      const prevSim = topSims[base + pos - 1];
      const prevIdx = topIndices[base + pos - 1];
      if (prevSim > sim || (prevSim === sim && prevIdx < other)) {
        break;
      }
      topSims[base + pos] = prevSim;
      topIndices[base + pos] = prevIdx;
      pos -= 1;
    }
    topSims[base + pos] = sim;
    topIndices[base + pos] = other;
    const nextCount = count < k ? count + 1 : k;
    counts[node] = nextCount;
    if (nextCount === k) {
      worstSims[node] = topSims[base + k - 1];
      worstIndices[node] = topIndices[base + k - 1];
    }
  };

  const vectors = documents.map((doc) => doc.vector);
  // 桥接开启且规模适中（<=1500）时复用紧凑上三角矩阵（N=1000 约 4MB），
  // 避免存在大量孤立分量时 Prim 桥接把全矩阵点积再算一遍。
  const simMatrix = bridgeEnabled && size <= 1500
    ? new Float64Array((size * (size - 1)) / 2)
    : null;
  const pairOffset = (left, right) => (left * (2 * size - left - 1)) / 2 + (right - left - 1);
  for (let i = 0; i < size; i += 1) {
    const leftVec = vectors[i];
    const rowBase = simMatrix ? (i * (2 * size - i - 1)) / 2 - i - 1 : 0;
    for (let j = i + 1; j < size; j += 1) {
      const sim = dotProduct(leftVec, vectors[j]);
      if (simMatrix) simMatrix[rowBase + j] = sim;
      if (sim < minSimilarity) continue;
      insertNeighbor(i, j, sim);
      insertNeighbor(j, i, sim);
    }
  }

  const neighborRankByNode = Array.from({ length: size }, (_, node) => {
    const rankMap = new Map();
    const base = node * k;
    const count = counts[node];
    for (let rank = 0; rank < count; rank += 1) {
      rankMap.set(topIndices[base + rank], { rank, similarity: topSims[base + rank] });
    }
    return rankMap;
  });

  const edges = new Map();
  const union = unionFind(size);

  const buildEdgeRecord = (leftIndex, rightIndex, similarity, rankWeight, isBridge) => {
    const left = Math.min(leftIndex, rightIndex);
    const right = Math.max(leftIndex, rightIndex);
    return {
      key: `${left}:${right}`,
      edge: {
        sourceDocumentKey: documents[left].documentKey,
        targetDocumentKey: documents[right].documentKey,
        similarity,
        rankWeight,
        isBridge: Boolean(isBridge),
        sourceTypes: Array.from(new Set([
          ...documents[left].sourceTypes,
          ...documents[right].sourceTypes,
        ])).sort(),
      },
    };
  };

  for (let index = 0; index < size; index += 1) {
    for (const [neighborIndex, leftMeta] of neighborRankByNode[index]) {
      if (neighborIndex <= index) continue;
      const rightMeta = neighborRankByNode[neighborIndex].get(index);
      if (!rightMeta) continue;

      const wLeft = 1 - leftMeta.rank / k;
      const wRight = 1 - rightMeta.rank / k;
      const harmonicWeight = (wLeft + wRight) > 0
        ? (2 * wLeft * wRight) / (wLeft + wRight)
        : 0;
      const { key, edge } = buildEdgeRecord(index, neighborIndex, leftMeta.similarity, harmonicWeight, false);
      edges.set(key, edge);
      union.union(index, neighborIndex);
    }
  }

  // 跨分量桥接：寻找跨分量真实最高相似对（Prim 风格），赋予 isBridge: true 与保底权重防 LOD 裁掉。
  if (request.bridge !== false) {
    const compMap = new Map();
    for (let index = 0; index < size; index += 1) {
      const root = union.find(index);
      if (!compMap.has(root)) compMap.set(root, []);
      compMap.get(root).push(index);
    }

    if (compMap.size > 1) {
      const components = Array.from(compMap.values())
        .sort((left, right) => right.length - left.length || left[0] - right[0]);
      const mergedNodes = [...components[0]];
      const remaining = components.slice(1).map((nodes, compIdx) => ({ id: compIdx, nodes }));

      const bestByComponent = new Map();
      const computeBestFromSet = (sourceNodes, targetComp) => {
        let best = bestByComponent.get(targetComp.id) ?? null;
        for (const u of sourceNodes) {
          const uVec = simMatrix ? null : vectors[u];
          for (const v of targetComp.nodes) {
            const left = u < v ? u : v;
            const right = u < v ? v : u;
            const sim = simMatrix ? simMatrix[pairOffset(left, right)] : dotProduct(uVec, vectors[v]);
            if (
              !best
              || sim > best.similarity + 1e-12
              || (Math.abs(sim - best.similarity) <= 1e-12
                && (left < best.left || (left === best.left && right < best.right)))
            ) {
              best = { u, v, left, right, similarity: sim };
            }
          }
        }
        bestByComponent.set(targetComp.id, best);
      };

      for (const comp of remaining) {
        computeBestFromSet(mergedNodes, comp);
      }

      while (remaining.length > 0) {
        let bestIndex = 0;
        let bestEdge = bestByComponent.get(remaining[0].id);
        for (let idx = 1; idx < remaining.length; idx += 1) {
          const candidate = bestByComponent.get(remaining[idx].id);
          if (
            candidate
            && (!bestEdge
              || candidate.similarity > bestEdge.similarity + 1e-12
              || (Math.abs(candidate.similarity - bestEdge.similarity) <= 1e-12
                && (candidate.left < bestEdge.left
                  || (candidate.left === bestEdge.left && candidate.right < bestEdge.right))))
          ) {
            bestIndex = idx;
            bestEdge = candidate;
          }
        }

        const [chosen] = remaining.splice(bestIndex, 1);
        bestByComponent.delete(chosen.id);

        if (bestEdge) {
          const bridgeWeight = Math.max(
            BRIDGE_MIN_RANK_WEIGHT,
            Math.min(0.45, (bestEdge.similarity + 1) / 4),
          );
          const { key, edge } = buildEdgeRecord(
            bestEdge.u,
            bestEdge.v,
            bestEdge.similarity,
            bridgeWeight,
            true,
          );
          edges.set(key, edge);
        }

        for (const comp of remaining) {
          computeBestFromSet(chosen.nodes, comp);
        }
        mergedNodes.push(...chosen.nodes);
      }
    }
  }

  const values = Array.from(edges.values())
    .sort((left, right) => right.similarity - left.similarity
      || left.sourceDocumentKey.localeCompare(right.sourceDocumentKey)
      || left.targetDocumentKey.localeCompare(right.targetDocumentKey));
  if (edgeCacheKey) {
    mutualKnnEdgeCache.set(edgeCacheKey, values);
    if (mutualKnnEdgeCache.size > MAX_MUTUAL_KNN_EDGE_CACHE) {
      mutualKnnEdgeCache.delete(mutualKnnEdgeCache.keys().next().value);
    }
  }
  return values.slice(0, explicitLimit);
}

function listGlobalTopEdges(geometry, request = {}) {
  const limit = Math.min(
    MAX_SIMILARITY_EDGE_LIMIT,
    Math.max(0, normalizeNonNegativeInteger(request.limit, 80)),
  );
  const minSimilarity = Number.isFinite(Number(request.minSimilarity))
    ? Math.max(-1, Math.min(1, Number(request.minSimilarity)))
    : 0.82;
  const candidateLimit = Math.min(
    MAX_SIMILARITY_CANDIDATES,
    Math.max(2, normalizeNonNegativeInteger(request.maxCandidates, DEFAULT_MAX_SIMILARITY_CANDIDATES)),
  );

  if (limit === 0) return [];

  const candidates = (geometry.documents.length > candidateLimit
    ? geometry.documents.slice(0, candidateLimit)
    : geometry.documents);
  const candidateCount = candidates.length;
  const vectors = new Array(candidateCount);
  const norms = new Float64Array(candidateCount);
  for (let index = 0; index < candidateCount; index += 1) {
    vectors[index] = candidates[index].vector;
    norms[index] = vectorNorm(vectors[index]);
  }
  const collector = createTopEdgeCollector(limit);

  for (let leftIndex = 0; leftIndex < candidateCount; leftIndex += 1) {
    const leftNorm = norms[leftIndex];
    if (leftNorm === 0 && minSimilarity > 0) continue;
    const left = candidates[leftIndex];
    const leftVector = vectors[leftIndex];

    for (let rightIndex = leftIndex + 1; rightIndex < candidateCount; rightIndex += 1) {
      const rightNorm = norms[rightIndex];
      let similarity = 0;
      if (leftNorm !== 0 && rightNorm !== 0) {
        similarity = dotProductSequential(leftVector, vectors[rightIndex]) / (leftNorm * rightNorm);
      }
      if (similarity < minSimilarity) continue;

      const right = candidates[rightIndex];
      collector.push({
        sourceDocumentKey: left.documentKey,
        targetDocumentKey: right.documentKey,
        similarity,
        sourceTypes: Array.from(new Set([...left.sourceTypes, ...right.sourceTypes])).sort(),
      });
    }
  }

  return collector.values();
}

// 保留“最差边在堆顶”的小顶堆，内存只与 limit 有关。
function isWorseEdge(left, right) {
  if (left.similarity !== right.similarity) return left.similarity < right.similarity;
  return left.order > right.order;
}

function createTopEdgeCollector(limit) {
  const heap = [];
  let order = 0;

  const siftUp = (index) => {
    let current = index;
    while (current > 0) {
      const parent = (current - 1) >> 1;
      if (!isWorseEdge(heap[current], heap[parent])) break;
      [heap[current], heap[parent]] = [heap[parent], heap[current]];
      current = parent;
    }
  };

  const siftDown = (index) => {
    let current = index;
    for (;;) {
      const left = current * 2 + 1;
      const right = left + 1;
      let worst = current;
      if (left < heap.length && isWorseEdge(heap[left], heap[worst])) worst = left;
      if (right < heap.length && isWorseEdge(heap[right], heap[worst])) worst = right;
      if (worst === current) break;
      [heap[current], heap[worst]] = [heap[worst], heap[current]];
      current = worst;
    }
  };

  return {
    push(edge) {
      const entry = { ...edge, order };
      order += 1;
      if (limit <= 0) return;
      if (heap.length < limit) {
        heap.push(entry);
        siftUp(heap.length - 1);
        return;
      }
      // The heap root is the worst kept edge; replace it only with a better one.
      if (isWorseEdge(entry, heap[0]) || entry.similarity === heap[0].similarity) return;
      heap[0] = entry;
      siftDown(0);
    },
    values() {
      return heap
        .slice()
        .sort((left, right) => (
          right.similarity - left.similarity || left.order - right.order
        ))
        .map(({ order: _order, ...edge }) => edge);
    },
    get size() {
      return heap.length;
    },
  };
}

function parseSourceTypesJson(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.map((item) => cleanString(item)).filter(Boolean).sort() : [];
  } catch {
    return [];
  }
}

function createRerankConfigResolver(appPaths, options = {}) {
  if (typeof options?.resolveRerankConfig === 'function') {
    return options.resolveRerankConfig;
  }
  const configPath = typeof appPaths?.configPath === 'string' ? appPaths.configPath.trim() : '';
  if (!configPath) {
    return null;
  }
  let settingsStore = null;
  return (overrides = {}) => {
    try {
      if (!fs.existsSync(configPath)) {
        return overrides;
      }
      if (!settingsStore) {
        settingsStore = createAppSettingsStore({ appPaths });
      }
      return resolveRerankSettings(settingsStore, overrides);
    } catch {
      return overrides;
    }
  };
}

function extractRangeOptions(request) {
  return {
    pageStart: request?.pageStart ?? null,
    pageEnd: request?.pageEnd ?? null,
    sectionIds: Array.isArray(request?.sectionIds) ? request.sectionIds : null,
    sectionPathPrefix: request?.sectionPathPrefix ?? null,
    nodeId: request?.nodeId ?? null,
    nodeIds: Array.isArray(request?.nodeIds) ? request.nodeIds : null,
  };
}

function normalizeSectionPathArray(value) {
  if (Array.isArray(value)) {
    const cleaned = value.filter((part) => typeof part === 'string' && part.trim()).map((part) => part.trim());
    return cleaned.length > 0 ? cleaned : null;
  }
  return parseStoredSectionPath(value);
}

function computeRrfCandidatePoolLimit(topK, { expanded = false } = {}) {
  const safeTopK = Math.min(MAX_RAG_RETRIEVAL_TOP_K, Math.max(1, normalizeNonNegativeInteger(topK, 6)));
  if (!expanded) {
    return Math.min(MAX_RAG_RETRIEVAL_TOP_K, Math.max(safeTopK, safeTopK * 2));
  }
  const targetPool = Math.max(
    DEFAULT_RRF_POOL_MIN,
    Math.min(DEFAULT_RRF_POOL_MAX, Math.max(safeTopK * 4, DEFAULT_RRF_POOL_MIN)),
  );
  return Math.min(MAX_RAG_RETRIEVAL_TOP_K, Math.max(safeTopK * 2, targetPool));
}

function retrieveVectorChunks(db, {
  documentKey,
  documentKeys,
  sourceType,
  queryEmbedding,
  dimension,
  limit,
  modelKey,
  sourceSignature,
  excludedDocumentKeys,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
  nodeIds = null,
}) {
  if (!hasVectorTable(db, dimension)) {
    return [];
  }

  const scopedKey = documentKey && (!documentKeys || documentKeys.length <= 1) ? documentKey : null;
  return searchVectorChunks(db, {
    queryVector: queryEmbedding,
    dimension,
    limit,
    documentKey: scopedKey,
    documentKeys: scopedKey ? null : documentKeys,
    sourceType,
    modelKey,
    sourceSignature,
    excludedDocumentKeys,
    requireReady: true,
    pageStart,
    pageEnd,
    sectionIds,
    sectionPathPrefix,
    nodeId,
    nodeIds,
  });
}

function searchFts(db, {
  documentKey,
  documentKeys,
  sourceType,
  queryText,
  dimension,
  limit,
  modelKey,
  sourceSignature,
  excludedDocumentKeys,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
  nodeIds = null,
}, ftsAvailable) {
  const exactRows = searchExactSignalChunks(db, {
    queryText,
    documentKey,
    documentKeys,
    sourceType,
    limit,
    excludedDocumentKeys,
    readyMode: 'index',
    dimension,
    modelKey,
    sourceSignature,
    pageStart,
    pageEnd,
    sectionIds,
    sectionPathPrefix,
    nodeId,
    nodeIds,
  });

  if (!ftsAvailable) {
    return exactRows.length > 0
      ? { status: 'unavailable', rows: exactRows, ftsRows: [], exactRows }
      : { rows: [], ftsRows: [], exactRows: [], status: 'unavailable' };
  }

  const matchQueries = buildLayeredFtsMatchQueries(queryText);
  const matchQuery = matchQueries[matchQueries.length - 1] || buildFtsMatchQuery(queryText);

  if (!matchQuery) {
    return exactRows.length > 0
      ? { status: 'searched', rows: exactRows, ftsRows: [], exactRows }
      : { rows: [], ftsRows: [], exactRows: [], status: 'not-queried' };
  }

  const result = searchFtsChunks(db, {
    matchQuery,
    queryText,
    matchQueries,
    documentKey,
    documentKeys,
    sourceType,
    limit,
    excludedDocumentKeys,
    readyMode: 'index',
    dimension,
    modelKey,
    sourceSignature,
    pageStart,
    pageEnd,
    sectionIds,
    sectionPathPrefix,
    nodeId,
    nodeIds,
  });

  if (result.status === 'failed') {
    console.warn('[paperquay] FTS retrieval failed; local RAG used vector retrieval only.', toError(result.error));
    return exactRows.length > 0
      ? { rows: exactRows, ftsRows: [], exactRows, status: 'failed' }
      : { rows: [], ftsRows: [], exactRows: [], status: 'failed' };
  }

  return {
    status: 'searched',
    rows: mergeRankedRows(exactRows, result.rows, limit),
    ftsRows: result.rows,
    exactRows,
  };
}

function expandExcludedDocumentKeys(values) {
  const out = new Set();
  const source = values instanceof Set
    ? [...values]
    : (Array.isArray(values) ? values : []);
  for (const item of source) {
    const cleaned = cleanString(item);
    if (!cleaned) continue;
    out.add(cleaned);
    for (const candidate of paperIdCandidates(cleaned)) {
      out.add(candidate);
    }
  }
  return out;
}

function isDocumentKeyExcluded(key, excludedDocumentKeys) {
  if (!key || !excludedDocumentKeys || excludedDocumentKeys.size === 0) {
    return false;
  }
  return (
    excludedDocumentKeys.has(key) ||
    paperIdCandidates(key).some((candidate) => excludedDocumentKeys.has(candidate))
  );
}

/**
 * 统一解析检索作用域：
 * - 区分显式传入 `documentKeys` 数组（包括空数组 `[]`）与未传入（`null`）；
 * - 同时提供 `documentKey` 与 `documentKeys` 时求交集 `documentKey ∩ suppliedKeys`；
 * - 对非 note 来源剔除 `excludedDocumentKeys`，空交集直接短路返回，防止静默退化为全库检索。
 */
function resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType = null) {
  const rawDocKey = cleanString(request?.documentKey) || null;
  const hasDocumentKeysArray = Array.isArray(request?.documentKeys);
  const suppliedKeys = hasDocumentKeysArray
    ? [...new Set(request.documentKeys.map(cleanString).filter(Boolean))]
    : null;
  const hasExplicitScope = Boolean(rawDocKey) || hasDocumentKeysArray;

  if (!hasExplicitScope) {
    return {
      hasExplicitScope: false,
      isEmpty: false,
      documentKey: null,
      documentKeys: null,
      coverageKeys: null,
    };
  }

  /** @type {string[]} */
  const scopedBeforeExclusion = rawDocKey && suppliedKeys
    ? (suppliedKeys.includes(rawDocKey) ? [rawDocKey] : [])
    : (suppliedKeys ?? (rawDocKey ? [rawDocKey] : []));
  const applyExclusions = sourceType !== 'note';
  const allowedKeys = applyExclusions
    ? scopedBeforeExclusion.filter((key) => !isDocumentKeyExcluded(key, excludedDocumentKeys))
    : scopedBeforeExclusion;

  if (allowedKeys.length === 0) {
    return {
      hasExplicitScope: true,
      isEmpty: true,
      documentKey: null,
      documentKeys: [],
      coverageKeys: scopedBeforeExclusion,
    };
  }

  return {
    hasExplicitScope: true,
    isEmpty: false,
    documentKey: rawDocKey ? allowedKeys[0] : null,
    documentKeys: allowedKeys,
    coverageKeys: scopedBeforeExclusion,
  };
}

function emptyScopedRetrievalResult(request, scope, sourceType, extraDiagnostics = null) {
  if (request?.includeDiagnostics !== true) {
    return [];
  }
  const rangeFilter = normalizeRangeFilter(extractRangeOptions(request));
  const indexCoverage = request?.includeIndexCoverage === true && scope.coverageKeys && sourceType !== 'note'
    ? {
      total: scope.coverageKeys.length,
      excluded: scope.coverageKeys.length - scope.documentKeys.length,
      ready: 0,
      unavailable: 0,
    }
    : undefined;
  return {
    results: [],
    ftsStatus: 'not-queried',
    ftsHitCount: 0,
    ...(extraDiagnostics
      ? {
        strongLexicalSignal: false,
        strongLexicalReason: null,
        rangeFiltered: rangeFilter.active,
        ...extraDiagnostics,
      }
      : (rangeFilter.active
        ? {
          strongLexicalSignal: false,
          strongLexicalReason: null,
          rangeFiltered: true,
        }
        : {})),
    ...(indexCoverage ? { indexCoverage } : {}),
  };
}

function buildMergedPassageText(rows) {
  /** @type {string[]} */
  const parts = [];
  for (let index = 0; index < rows.length; index += 1) {
    const raw = typeof rows[index]?.text === 'string' ? rows[index].text.trim() : '';
    if (!raw) continue;
    if (index === 0) {
      parts.push(raw);
    } else {
      const stripped = stripChunkMetadataHeader(raw).trim();
      if (stripped) parts.push(stripped);
    }
  }
  return parts.join('\n\n');
}

function mergeChannelsUnion(chunks) {
  const order = ['vector', 'fts', 'exact'];
  const present = new Set();
  for (const item of chunks) {
    if (!Array.isArray(item?.channels)) continue;
    for (const ch of item.channels) {
      present.add(ch);
    }
  }
  const merged = order.filter((ch) => present.has(ch));
  for (const ch of present) {
    if (!merged.includes(ch)) merged.push(ch);
  }
  return merged;
}

/**
 * Post-rerank / post-ranking context expansion (MUST run strictly AFTER reranking
 * or final ranking — NEVER before):
 *
 * 1) Same-subsection bounded Auto-Merge: groups ranked non-xref chunks by
 *    `(documentKey, sourceType, sectionId)`; when a subsection has >=2 hits AND
 *    (hitCount / totalSubsectionChunks > 0.5 OR totalSubsectionTokens <= maxAutoMergeTokens),
 *    fetches ordered subsection chunks (capped at `maxAutoMergeTokens = 1200`), merges
 *    them in section order preserving `blockId`/`pageIndex`/`sectionId`/`sectionPath`,
 *    tags `autoMerged: true` and `mergedChunkIds`, and replaces the constituent hits in place.
 * 2) 1-hop `rag_chunk_xrefs` expansion: queries `rag_chunk_xrefs` (table-existence guarded)
 *    for `equation`/`table`/`figure` (and small `section`) targets, skipping already-present
 *    chunks and any `excludedDocumentKeys`, appending up to `maxXrefItems = 4` items and
 *    `maxXrefTokens = 1200` estimated tokens tagged with `xrefExpanded: true`,
 *    `xrefSourceChunkId`, `xrefTargetKind`, `xrefTargetLabel`.
 *
 * @param {any} db
 * @param {Record<string, any>} [options]
 */
function expandPostRerankContext(db, {
  chunks = [],
  documentKey = null,
  sourceType = null,
  excludedDocumentKeys = new Set(),
  maxXrefItems = DEFAULT_MAX_XREF_ITEMS,
  maxXrefTokens = DEFAULT_MAX_XREF_TOKENS,
  maxAutoMergeTokens = DEFAULT_MAX_AUTO_MERGE_TOKENS,
  enableXrefExpansion = true,
  enableAutoMerge = true,
} = {}) {
  const inputChunks = Array.isArray(chunks) ? chunks : [];
  if (inputChunks.length === 0) {
    return { results: [], xrefAddedCount: 0, autoMergedCount: 0, xrefTokensUsed: 0 };
  }

  const excluded = expandExcludedDocumentKeys(excludedDocumentKeys);
  const scopedDocKey = cleanString(documentKey) || null;
  const scopedSourceType = sourceType ? normalizeSourceType(sourceType) : null;
  const safeMaxXrefItems = Math.max(0, Math.min(20, normalizeNonNegativeInteger(maxXrefItems, DEFAULT_MAX_XREF_ITEMS)));
  const safeMaxXrefTokens = Math.max(0, Math.min(8000, normalizeNonNegativeInteger(maxXrefTokens, DEFAULT_MAX_XREF_TOKENS)));
  const safeMaxAutoMergeTokens = Math.max(0, Math.min(8000, normalizeNonNegativeInteger(maxAutoMergeTokens, DEFAULT_MAX_AUTO_MERGE_TOKENS)));

  // ADR-0003 defense-in-depth: never process or leak excluded documents.
  const allowedChunks = inputChunks.filter((chunk) => {
    const docKey = cleanString(chunk?.documentKey || chunk?.paperId);
    const srcType = cleanString(chunk?.sourceType);
    if (!docKey || !srcType) return true;
    if (srcType !== 'note' && isDocumentKeyExcluded(docKey, excluded)) return false;
    return true;
  });

  if (allowedChunks.length === 0) {
    return { results: [], xrefAddedCount: 0, autoMergedCount: 0, xrefTokensUsed: 0 };
  }

  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const hasGeneration = chunkColumns.has('generation_id');
  const hasSectionId = chunkColumns.has('section_id');
  const hasSectionPath = chunkColumns.has('section_path');
  const hasChunkIndex = chunkColumns.has('chunk_index');

  // Batch-lookup DB rowids and section metadata for all ranked input chunks.
  /** @type {Map<string, any>} */
  const dbMetaByKey = new Map();
  const lookupConditions = [];
  /** @type {any[]} */
  const lookupParams = [];
  const lookupKeys = new Set();

  for (const chunk of allowedChunks) {
    const docKey = cleanString(chunk?.documentKey || chunk?.paperId);
    const srcType = cleanString(chunk?.sourceType);
    const chunkId = cleanString(chunk?.chunkId);
    if (!docKey || !srcType || !chunkId) continue;
    const key = ragResultKey({ documentKey: docKey, sourceType: srcType, chunkId });
    if (lookupKeys.has(key)) continue;
    lookupKeys.add(key);
    lookupConditions.push('(document_key = ? AND source_type = ? AND chunk_id = ?)');
    lookupParams.push(docKey, srcType, chunkId);
  }

  if (lookupConditions.length > 0) {
    try {
      const metaRows = db.prepare(`
        SELECT
          id AS rowId,
          document_key AS documentKey,
          source_type AS sourceType,
          chunk_id AS chunkId,
          ${hasChunkIndex ? 'chunk_index' : 'NULL'} AS chunkIndex,
          page_index AS pageIndex,
          block_id AS blockId,
          ${hasGeneration ? 'generation_id' : "''"} AS generationId,
          ${hasSectionId ? 'section_id' : 'NULL'} AS sectionId,
          ${hasSectionPath ? 'section_path' : 'NULL'} AS sectionPath
        FROM rag_chunks
        WHERE ${lookupConditions.join(' OR ')}
      `).all(...lookupParams);

      for (const row of metaRows) {
        dbMetaByKey.set(ragResultKey(row), row);
      }
    } catch (error) {
      console.warn('[paperquay] Post-rerank metadata lookup failed:', toError(error));
    }
  }

  /** @type {Set<string>} */
  const presentKeys = new Set();
  for (const chunk of allowedChunks) {
    presentKeys.add(ragResultKey(chunk));
  }

  // -------------------------------------------------------------------------
  // Step 1 (Auto-Merge): Same-subsection bounded merging of fragmented hits
  // -------------------------------------------------------------------------
  let autoMergedCount = 0;
  /** @type {Array<Record<string, any>>} */
  let mergedList = allowedChunks.slice();

  if (enableAutoMerge !== false && safeMaxAutoMergeTokens > 0 && hasSectionId) {
    /** @type {Map<string, Array<{ listIndex: number; chunk: Record<string, any>; meta: any }>>} */
    const sectionGroups = new Map();

    for (let i = 0; i < allowedChunks.length; i += 1) {
      const chunk = allowedChunks[i];
      if (chunk?.xrefExpanded === true || chunk?.autoMerged === true) continue;
      const key = ragResultKey(chunk);
      const meta = dbMetaByKey.get(key);
      const docKey = cleanString(chunk?.documentKey || chunk?.paperId);
      const srcType = cleanString(chunk?.sourceType);
      const sectionId = cleanString(meta?.sectionId ?? chunk?.sectionId);
      if (!docKey || !srcType || !sectionId) continue;
      if (srcType === 'pdf-text' && /^page:\d+$/.test(sectionId)) continue;
      if (srcType !== 'note' && isDocumentKeyExcluded(docKey, excluded)) continue;
      const generationId = hasGeneration ? (meta?.generationId ?? '') : '';
      const groupKey = JSON.stringify([docKey, srcType, generationId, sectionId]);
      const bucket = sectionGroups.get(groupKey) ?? [];
      bucket.push({ listIndex: i, chunk, meta });
      sectionGroups.set(groupKey, bucket);
    }

    /** @type {Map<number, Record<string, any>>} */
    const replacementsByIndex = new Map();
    /** @type {Set<number>} */
    const removedIndices = new Set();

    const sectionSql = `
      SELECT
        id AS rowId,
        document_key AS documentKey,
        source_type AS sourceType,
        chunk_id AS chunkId,
        ${hasChunkIndex ? 'chunk_index' : 'id'} AS chunkIndex,
        page_index AS pageIndex,
        block_id AS blockId,
        ${hasSectionId ? 'section_id' : 'NULL'} AS sectionId,
        ${hasSectionPath ? 'section_path' : 'NULL'} AS sectionPath,
        text
      FROM rag_chunks
      WHERE document_key = ?
        AND source_type = ?
        ${hasGeneration ? 'AND generation_id = ?' : ''}
        AND section_id = ?
      ORDER BY ${hasChunkIndex ? 'chunk_index ASC,' : ''} id ASC
    `;
    const selectSectionStmt = db.prepare(sectionSql);

    for (const group of sectionGroups.values()) {
      if (group.length < 2) continue;
      const anchor = group[0];
      const docKey = cleanString(anchor.chunk?.documentKey || anchor.chunk?.paperId);
      const srcType = cleanString(anchor.chunk?.sourceType);
      const sectionId = cleanString(anchor.meta?.sectionId ?? anchor.chunk?.sectionId);
      const generationId = hasGeneration ? (anchor.meta?.generationId ?? '') : '';

      /** @type {Array<Record<string, any>>} */
      let sectionRows = [];
      try {
        sectionRows = hasGeneration
          ? selectSectionStmt.all(docKey, srcType, generationId, sectionId)
          : selectSectionStmt.all(docKey, srcType, sectionId);
      } catch (error) {
        console.warn('[paperquay] Auto-merge subsection lookup failed:', toError(error));
        continue;
      }

      if (sectionRows.length < 2) continue;
      const hitRatio = group.length / sectionRows.length;
      const fullSectionText = buildMergedPassageText(sectionRows);
      const fullSectionTokens = estimateTextTokens(fullSectionText);
      const shouldMerge = hitRatio > 0.5 || fullSectionTokens <= safeMaxAutoMergeTokens;
      if (!shouldMerge) continue;

      /** @type {Array<Record<string, any>>} */
      let selectedRows = [];
      if (fullSectionTokens <= safeMaxAutoMergeTokens) {
        selectedRows = sectionRows;
      } else {
        // Section exceeds token cap but hitRatio > 0.5: grow a contiguous section-ordered
        // window around the highest-ranked hit covering as many constituent hits as fit.
        const hitChunkIds = new Set(group.map((entry) => cleanString(entry.chunk?.chunkId)));
        const anchorPos = sectionRows.findIndex((row) => row.chunkId === cleanString(anchor.chunk?.chunkId));
        if (anchorPos < 0) continue;
        if (estimateTextTokens(buildMergedPassageText([sectionRows[anchorPos]])) > safeMaxAutoMergeTokens) {
          continue;
        }
        let left = anchorPos;
        let right = anchorPos;
        const hitPositions = sectionRows
          .map((row, idx) => (hitChunkIds.has(row.chunkId) ? idx : -1))
          .filter((idx) => idx >= 0);

        for (;;) {
          const canLeft = left > 0;
          const canRight = right < sectionRows.length - 1;
          if (!canLeft && !canRight) break;

          const leftHasUncoveredHit = hitPositions.some((pos) => pos < left);
          const rightHasUncoveredHit = hitPositions.some((pos) => pos > right);
          const tryOrder = [];
          if (canLeft && leftHasUncoveredHit && !(canRight && rightHasUncoveredHit)) {
            tryOrder.push('left', 'right');
          } else if (canRight && rightHasUncoveredHit && !(canLeft && leftHasUncoveredHit)) {
            tryOrder.push('right', 'left');
          } else if (canRight && !canLeft) {
            tryOrder.push('right');
          } else if (canLeft && !canRight) {
            tryOrder.push('left');
          } else {
            // Both sides available: prefer direct hit neighbor, otherwise expand symmetrically.
            const nextLeftIsHit = hitChunkIds.has(sectionRows[left - 1].chunkId);
            const nextRightIsHit = hitChunkIds.has(sectionRows[right + 1].chunkId);
            if (nextLeftIsHit && !nextRightIsHit) {
              tryOrder.push('left', 'right');
            } else {
              tryOrder.push('right', 'left');
            }
          }

          let expanded = false;
          for (const dir of tryOrder) {
            const nextLeft = dir === 'left' ? left - 1 : left;
            const nextRight = dir === 'right' ? right + 1 : right;
            if (nextLeft < 0 || nextRight >= sectionRows.length) continue;
            const candidateTokens = estimateTextTokens(
              buildMergedPassageText(sectionRows.slice(nextLeft, nextRight + 1)),
            );
            if (candidateTokens <= safeMaxAutoMergeTokens) {
              left = nextLeft;
              right = nextRight;
              expanded = true;
              break;
            }
          }
          if (!expanded) break;
        }
        selectedRows = sectionRows.slice(left, right + 1);
      }

      if (selectedRows.length < 2) continue;
      const selectedChunkIdSet = new Set(selectedRows.map((row) => row.chunkId));
      const coveredGroup = group.filter((entry) => selectedChunkIdSet.has(cleanString(entry.chunk?.chunkId)));
      if (coveredGroup.length < 2) continue;

      const mergedText = buildMergedPassageText(selectedRows);
      if (!mergedText || estimateTextTokens(mergedText) > safeMaxAutoMergeTokens) continue;

      const primaryEntry = coveredGroup[0];
      const primaryChunk = primaryEntry.chunk;
      const mergedChunkIds = selectedRows.map((row) => row.chunkId);
      const mergedChannels = mergeChannelsUnion(coveredGroup.map((entry) => entry.chunk));
      const rerankScores = coveredGroup
        .map((entry) => entry.chunk?.rerankScore)
        .filter((val) => typeof val === 'number' && Number.isFinite(val));
      const bestRerankScore = rerankScores.length > 0 ? Math.max(...rerankScores) : primaryChunk.rerankScore;
      const sectionPath = normalizeSectionPathArray(primaryChunk.sectionPath)
        ?? normalizeSectionPathArray(selectedRows[0]?.sectionPath);

      const { snippet: _droppedSnippet, ...basePrimaryChunk } = primaryChunk;
      /** @type {Record<string, any>} */
      const mergedItem = {
        ...basePrimaryChunk,
        text: mergedText,
        pageIndex: primaryChunk.pageIndex ?? selectedRows[0]?.pageIndex ?? null,
        blockId: primaryChunk.blockId ?? selectedRows[0]?.blockId ?? null,
        sectionId,
        ...(sectionPath ? { sectionPath } : {}),
        ...(mergedChannels.length > 0 ? { channels: mergedChannels } : {}),
        ...(bestRerankScore !== undefined ? { rerankScore: bestRerankScore } : {}),
        autoMerged: true,
        mergedChunkIds,
      };

      replacementsByIndex.set(primaryEntry.listIndex, mergedItem);
      for (let idx = 1; idx < coveredGroup.length; idx += 1) {
        removedIndices.add(coveredGroup[idx].listIndex);
      }
      for (const row of selectedRows) {
        presentKeys.add(ragResultKey({ documentKey: docKey, sourceType: srcType, chunkId: row.chunkId }));
      }
      autoMergedCount += 1;
    }

    if (autoMergedCount > 0) {
      mergedList = [];
      for (let i = 0; i < allowedChunks.length; i += 1) {
        if (removedIndices.has(i)) continue;
        mergedList.push(replacementsByIndex.get(i) ?? allowedChunks[i]);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 2 (1-hop Xref Expansion): rag_chunk_xrefs equation/table/figure/(small section)
  // -------------------------------------------------------------------------
  /** @type {Array<Record<string, any>>} */
  const xrefAdded = [];
  let xrefTokensUsed = 0;

  if (
    enableXrefExpansion !== false &&
    safeMaxXrefItems > 0 &&
    safeMaxXrefTokens > 0 &&
    hasChunkXrefsTable(db)
  ) {
    /** @type {Array<{ rowId: number; documentKey: string; sourceType: string; chunk: Record<string, any> }>} */
    const orderedSources = [];
    const seenSrcRowIds = new Set();

    for (const chunk of allowedChunks) {
      if (chunk?.xrefExpanded === true) continue;
      const meta = dbMetaByKey.get(ragResultKey(chunk));
      const rowId = Number(meta?.rowId);
      if (!Number.isSafeInteger(rowId) || rowId <= 0 || seenSrcRowIds.has(rowId)) continue;
      const docKey = cleanString(meta?.documentKey || chunk?.documentKey || chunk?.paperId);
      const srcType = cleanString(meta?.sourceType || chunk?.sourceType);
      if (!docKey || !srcType) continue;
      if (scopedDocKey && docKey !== scopedDocKey) continue;
      if (scopedSourceType && srcType !== scopedSourceType) continue;
      if (srcType !== 'note' && isDocumentKeyExcluded(docKey, excluded)) continue;
      seenSrcRowIds.add(rowId);
      orderedSources.push({ rowId, documentKey: docKey, sourceType: srcType, chunk });
    }

    if (orderedSources.length > 0) {
      try {
        const selectChunkIndex = hasChunkIndex ? 't.chunk_index AS chunkIndex,' : '';
        const selectSectionId = hasSectionId ? 't.section_id AS sectionId,' : '';
        const selectSectionPath = hasSectionPath ? 't.section_path AS sectionPath,' : '';
        const edgeRows = db.prepare(`
          SELECT
            x.document_key AS documentKey,
            x.source_type AS sourceType,
            x.src_chunk_id AS srcRowId,
            x.target_kind AS targetKind,
            x.target_label AS targetLabel,
            t.chunk_id AS chunkId,
            ${selectChunkIndex}
            t.page_index AS pageIndex,
            t.block_id AS blockId,
            ${selectSectionId}
            ${selectSectionPath}
            t.text AS text
          FROM rag_chunk_xrefs x
          JOIN rag_chunks t ON t.id = x.target_chunk_id
          WHERE x.src_chunk_id IN (SELECT value FROM json_each(?))
            AND x.target_kind IN ('equation', 'table', 'figure', 'section')
          ORDER BY
            CASE x.target_kind
              WHEN 'equation' THEN 0
              WHEN 'table' THEN 1
              WHEN 'figure' THEN 2
              ELSE 3
            END ASC,
            x.id ASC
        `).all(JSON.stringify(orderedSources.map((s) => s.rowId)));

        /** @type {Map<number, Array<Record<string, any>>>} */
        const edgesBySrcRowId = new Map();
        for (const edge of edgeRows) {
          const srcRowId = Number(edge.srcRowId);
          const list = edgesBySrcRowId.get(srcRowId) ?? [];
          list.push(edge);
          edgesBySrcRowId.set(srcRowId, list);
        }

        for (const source of orderedSources) {
          if (xrefAdded.length >= safeMaxXrefItems) break;
          const edges = edgesBySrcRowId.get(source.rowId);
          if (!edges || edges.length === 0) continue;

          for (const edge of edges) {
            if (xrefAdded.length >= safeMaxXrefItems) break;
            const docKey = cleanString(edge.documentKey);
            const srcType = cleanString(edge.sourceType);
            if (docKey !== source.documentKey || srcType !== source.sourceType) continue;
            if (scopedDocKey && docKey !== scopedDocKey) continue;
            if (scopedSourceType && srcType !== scopedSourceType) continue;
            if (srcType !== 'note' && isDocumentKeyExcluded(docKey, excluded)) continue;

            const targetKey = ragResultKey({ documentKey: docKey, sourceType: srcType, chunkId: edge.chunkId });
            if (presentKeys.has(targetKey)) continue;

            const text = typeof edge.text === 'string' ? edge.text : '';
            const tokens = estimateTextTokens(text);
            if (edge.targetKind === 'section' && tokens > MAX_SECTION_XREF_TOKENS) continue;
            if (xrefTokensUsed + tokens > safeMaxXrefTokens) continue;

            const parsedSectionPath = normalizeSectionPathArray(edge.sectionPath);
            xrefAdded.push({
              documentKey: docKey,
              chunkId: edge.chunkId,
              sourceType: srcType,
              ...(edge.chunkIndex !== undefined ? { chunkIndex: edge.chunkIndex } : {}),
              pageIndex: edge.pageIndex ?? null,
              blockId: edge.blockId ?? null,
              ...(edge.sectionId !== undefined ? { sectionId: edge.sectionId } : {}),
              ...(parsedSectionPath ? { sectionPath: parsedSectionPath } : {}),
              text,
              score: Number(source.chunk?.score) || 1,
              xrefExpanded: true,
              xrefSourceChunkId: source.chunk?.chunkId ?? null,
              xrefTargetKind: edge.targetKind,
              xrefTargetLabel: edge.targetLabel,
            });
            presentKeys.add(targetKey);
            xrefTokensUsed += tokens;
          }
        }
      } catch (error) {
        console.warn('[paperquay] 1-hop xref expansion failed:', toError(error));
      }
    }
  }

  return {
    results: [...mergedList, ...xrefAdded],
    xrefAddedCount: xrefAdded.length,
    autoMergedCount,
    xrefTokensUsed,
  };
}

function computeIndexCoverage(db, request, scope, { sourceType, dimension, modelKey, sourceSignature }) {
  if (request?.includeIndexCoverage !== true || !scope.coverageKeys || sourceType === 'note') {
    return undefined;
  }
  const keys = scope.coverageKeys;
  const eligible = scope.documentKeys ?? [];
  const hasLexicalReadyCol = getTableColumns(db, 'rag_indexes').has('lexical_ready_at');
  const readyClause = hasLexicalReadyCol
    ? "(status = 'ready' OR lexical_ready_at IS NOT NULL)"
    : "status = 'ready'";
  const clauses = [readyClause, "source_type IN ('mineru-markdown', 'pdf-text')", 'document_key IN (SELECT value FROM json_each(?))'];
  /** @type {any[]} */
  const args = [JSON.stringify(eligible)];
  if (dimension !== null && dimension !== undefined) {
    clauses.push(
      hasLexicalReadyCol
        ? '(embedding_dimension = ? OR (lexical_ready_at IS NOT NULL AND embedding_dimension = 0))'
        : 'embedding_dimension = ?',
    );
    args.push(dimension);
  }
  if (sourceType) {
    clauses.push('source_type = ?');
    args.push(sourceType);
  }
  if (modelKey) {
    clauses.push('embedding_model_key = ?');
    args.push(modelKey);
  }
  if (sourceSignature) {
    clauses.push('source_signature = ?');
    args.push(sourceSignature);
  }
  const ready = Number(
    db.prepare(`SELECT COUNT(DISTINCT document_key) AS count FROM rag_indexes WHERE ${clauses.join(' AND ')}`).get(...args).count,
  );
  return {
    total: keys.length,
    excluded: keys.length - eligible.length,
    ready,
    unavailable: eligible.length - ready,
  };
}

function attachOptionalNeighborSnippets(db, results, includeNeighborSnippets) {
  if (includeNeighborSnippets !== true || results.length === 0) {
    return results;
  }
  const snippetTargets = results.filter((row) => row?.autoMerged !== true);
  if (snippetTargets.length === 0) return results;
  const snippets = assembleNeighborSnippets(db, snippetTargets);
  return results.map((row) => {
    if (row?.autoMerged === true) return row;
    const snippet = snippets.get(ragResultKey(row));
    return snippet && snippet !== row.text ? { ...row, snippet } : row;
  });
}

function retrieveKeywordChunks(db, request, ftsAvailable) {
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  const sourceType = request?.sourceType ? normalizeSourceType(request.sourceType) : null;
  const topK = Math.min(MAX_RAG_RETRIEVAL_TOP_K, Math.max(1, normalizeNonNegativeInteger(request?.topK, 6)));
  const rangeOpts = extractRangeOptions(request);
  const rangeFilter = normalizeRangeFilter(rangeOpts);
  const scope = resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType);
  if (scope.isEmpty) return emptyScopedRetrievalResult(request, scope, sourceType);
  const { documentKey, documentKeys } = scope;
  const queryText = normalizeBoundedString(request?.queryText, 'RAG queryText', { maxLength: 2000 });
  const modelKey = cleanString(request?.embeddingModelKey || request?.modelKey) || null;
  const sourceSignature = cleanString(request?.sourceSignature) || null;
  const fts = searchFts(db, {
    documentKey,
    documentKeys,
    sourceType,
    queryText,
    dimension: null,
    modelKey,
    sourceSignature,
    excludedDocumentKeys,
    limit: Math.min(MAX_RAG_RETRIEVAL_TOP_K, topK * 4),
    ...rangeOpts,
  }, ftsAvailable);

  const lexicalSignal = detectStrongLexicalSignal({
    ftsRows: fts.ftsRows,
    exactRows: fts.exactRows,
    queryText,
  });
  const shortCoreTerms = extractShortCoreTerms(queryText);
  const ftsKeys = new Set(fts.ftsRows.map(ragResultKey));
  const exactKeys = new Set(fts.exactRows.map(ragResultKey));
  // RAG-09: `searchFtsChunks` and `searchExactSignalChunks` project chunk_index,
  // section_id, and section_path in a single query, eliminating per-row N+1 metadata lookups.
  const candidates = fts.rows
    .filter((row) => row.sourceType !== 'note' && !isDocumentKeyExcluded(row.documentKey, excludedDocumentKeys))
    .map((row) => {
      const key = ragResultKey(row);
      const isFtsHit = ftsKeys.has(key);
      const isExactHit =
        exactKeys.has(key) ||
        Boolean(row.exactMatched) ||
        (isFtsHit && shortCoreTerms.length > 0 && scoreChunkByExactQuerySignals(row.text, queryText) > 0);
      return {
        ...row,
        chunkIndex: row.chunkIndex,
        sectionPath: normalizeSectionPathArray(row.sectionPath),
        channels: [
          ...(isFtsHit ? ['fts'] : []),
          ...(isExactHit ? ['exact'] : []),
        ],
        termCoverage: computeQueryTermCoverage(row.text, queryText),
      };
    });

  /** @type {Array<Record<string, any>>} */
  let results = applyPerPaperDiversityQuota(dedupeCrossSourceByPage(candidates), topK);
  let xrefAddedCount = 0;
  let autoMergedCount = 0;

  if (request?.enableXrefExpansion === true || request?.enableAutoMerge === true) {
    const expanded = expandPostRerankContext(db, {
      chunks: results,
      documentKey,
      sourceType,
      excludedDocumentKeys,
      maxXrefItems: request?.maxXrefItems,
      maxXrefTokens: request?.maxXrefTokens,
      maxAutoMergeTokens: request?.maxAutoMergeTokens,
      enableXrefExpansion: request?.enableXrefExpansion === true,
      enableAutoMerge: request?.enableAutoMerge === true,
    });
    results = expanded.results;
    xrefAddedCount = expanded.xrefAddedCount;
    autoMergedCount = expanded.autoMergedCount;
  }

  results = attachOptionalNeighborSnippets(db, results, request?.includeNeighborSnippets === true);

  if (request?.includeDiagnostics === true) {
    const indexCoverage = computeIndexCoverage(db, request, scope, {
      sourceType,
      dimension: null,
      modelKey,
      sourceSignature,
    });
    return {
      results,
      ftsStatus: fts.status,
      ftsHitCount: fts.rows.length,
      strongLexicalSignal: lexicalSignal.strong,
      strongLexicalReason: lexicalSignal.reason,
      rangeFiltered: rangeFilter.active,
      ...(request?.enableXrefExpansion === true || request?.enableAutoMerge === true
        ? { xrefAddedCount, autoMergedCount }
        : {}),
      ...(indexCoverage ? { indexCoverage } : {}),
    };
  }
  return results;
}

function readDocumentPages(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = request?.sourceType ?? 'auto';
  if (!['auto', 'mineru-markdown', 'pdf-text'].includes(sourceType)) throw new Error('Invalid page sourceType');
  const pageStart = request?.pageStart;
  const requestedEnd = request?.pageEnd ?? pageStart;
  if (!Number.isInteger(pageStart) || pageStart < 1 || !Number.isInteger(requestedEnd) || requestedEnd < pageStart) {
    throw new Error('pageStart/pageEnd must be 1-based integers with pageEnd >= pageStart');
  }
  const pageEnd = Math.min(requestedEnd, pageStart + 2);
  const truncated = pageEnd < requestedEnd;
  const result = {
    documentKey, pageStart, pageEnd, slices: [], truncated,
    ...(truncated ? { message: '最多读取 3 页；请从下一页继续。', truncationReason: 'page-limit' } : {}),
  };
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  if (paperIdCandidates(documentKey).some((key) => excludedDocumentKeys.has(key))) return result;
  const hasLexicalReadyCol = getTableColumns(db, 'rag_indexes').has('lexical_ready_at');
  const readyClause = hasLexicalReadyCol
    ? "(i.status = 'ready' OR i.lexical_ready_at IS NOT NULL)"
    : "i.status = 'ready'";
  const rows = db.prepare(`
    SELECT c.document_key AS documentKey, c.source_type AS sourceType,
      c.chunk_id AS chunkId, c.chunk_index AS chunkIndex, c.page_index AS pageIndex,
      c.block_id AS blockId, c.text, c.section_path AS sectionPath
    FROM rag_chunks c JOIN rag_indexes i
      ON i.document_key = c.document_key AND i.source_type = c.source_type
    WHERE c.document_key = ? AND ${readyClause}
      AND c.source_type IN ('mineru-markdown', 'pdf-text')
      AND c.page_index BETWEEN ? AND ?
      ${sourceType === 'auto' ? '' : 'AND c.source_type = ?'}
    ORDER BY c.page_index, c.chunk_index, c.chunk_id
  `).all(documentKey, pageStart - 1, pageEnd - 1, ...(sourceType === 'auto' ? [] : [sourceType]));
  const mineruPages = new Set(rows.filter((row) => row.sourceType === 'mineru-markdown').map((row) => row.pageIndex));
  result.slices = rows
    .filter((row) => sourceType !== 'auto' || row.sourceType === 'mineru-markdown' || !mineruPages.has(row.pageIndex))
    .map((row) => ({ ...row, sectionPath: parseStoredSectionPath(row.sectionPath) }));
  return result;
}

function buildHybridCandidatePool(db, {
  documentKey,
  documentKeys,
  sourceType,
  queryText,
  rawQueryEmbedding,
  modelKey,
  sourceSignature,
  excludedDocumentKeys,
  candidateLimit,
  rangeOpts,
}, ftsAvailable) {
  const hasQueryEmbedding = Array.isArray(rawQueryEmbedding) && rawQueryEmbedding.length > 0;
  if (!hasQueryEmbedding && rawQueryEmbedding !== undefined && rawQueryEmbedding !== null && !Array.isArray(rawQueryEmbedding)) {
    validateEmbedding(rawQueryEmbedding);
  }
  const dimension = hasQueryEmbedding ? validateEmbedding(rawQueryEmbedding) : null;
  const vectorRows = hasQueryEmbedding && dimension !== null
    ? retrieveVectorChunks(db, {
      documentKey,
      documentKeys,
      sourceType,
      queryEmbedding: toFloat32Array(rawQueryEmbedding),
      dimension,
      limit: candidateLimit,
      modelKey,
      sourceSignature,
      excludedDocumentKeys,
      ...rangeOpts,
    })
    : [];
  const fts = searchFts(db, {
    documentKey,
    documentKeys,
    sourceType,
    queryText,
    dimension,
    limit: candidateLimit,
    modelKey,
    sourceSignature,
    excludedDocumentKeys,
    ...rangeOpts,
  }, ftsAvailable);

  const lexicalSignal = detectStrongLexicalSignal({
    ftsRows: fts.ftsRows,
    exactRows: fts.exactRows,
    queryText,
  });
  const shortCoreTerms = extractShortCoreTerms(queryText);
  const vectorKeys = new Set(vectorRows.map(ragResultKey));
  const ftsOnlyKeys = new Set((fts.ftsRows ?? []).map(ragResultKey));
  const exactKeys = new Set((fts.exactRows ?? []).map(ragResultKey));

  const attachChannels = (row) => {
    const key = ragResultKey(row);
    const channels = [];
    const isFtsHit = ftsOnlyKeys.has(key);
    const isExactHit =
      exactKeys.has(key) ||
      Boolean(row.exactMatched) ||
      (isFtsHit && shortCoreTerms.length > 0 && scoreChunkByExactQuerySignals(row.text, queryText) > 0);
    if (vectorKeys.has(key)) channels.push('vector');
    if (isFtsHit) channels.push('fts');
    if (isExactHit) channels.push('exact');
    const sectionPath = normalizeSectionPathArray(row.sectionPath);
    return {
      ...row,
      ...(sectionPath ? { sectionPath } : {}),
      ...(channels.length > 0 ? { channels } : {}),
    };
  };

  const mergedCandidates = (fts.rows.length === 0
    ? vectorRows.map((row) => {
      const termCoverage = queryText ? computeQueryTermCoverage(row.text, queryText) : null;
      return attachChannels(termCoverage !== null ? { ...row, termCoverage } : row);
    })
    : rrfFuse(vectorRows, fts.rows, { queryText }).map(attachChannels))
    .filter((row) => row.sourceType === 'note' || !isDocumentKeyExcluded(row.documentKey, excludedDocumentKeys));

  return {
    dimension,
    fts,
    lexicalSignal,
    mergedCandidates,
  };
}

function retrieveDocumentChunks(db, request, ftsAvailable) {
  if (request?.mode === 'keyword') return retrieveKeywordChunks(db, request, ftsAvailable);
  const sourceType = request?.sourceType ? normalizeSourceType(request.sourceType) : null;
  const modelKey = cleanString(request?.embeddingModelKey) || null;
  const sourceSignature = cleanString(request?.sourceSignature) || null;
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  const rangeOpts = extractRangeOptions(request);
  const rangeFilter = normalizeRangeFilter(rangeOpts);
  const scope = resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType);
  if (scope.isEmpty) return emptyScopedRetrievalResult(request, scope, sourceType);
  const { documentKey, documentKeys } = scope;
  const topK = Math.min(
    MAX_RAG_RETRIEVAL_TOP_K,
    Math.max(1, normalizeNonNegativeInteger(request?.topK, 6)),
  );
  const queryText = normalizeBoundedString(request?.queryText, 'RAG queryText', { maxLength: 2000 });
  const candidateLimit = computeRrfCandidatePoolLimit(topK, {
    expanded: Boolean(documentKey),
  });

  const { dimension, fts, lexicalSignal, mergedCandidates } = buildHybridCandidatePool(db, {
    documentKey,
    documentKeys,
    sourceType,
    queryText,
    rawQueryEmbedding: request?.queryEmbedding,
    modelKey,
    sourceSignature,
    excludedDocumentKeys,
    candidateLimit,
    rangeOpts,
  }, ftsAvailable);

  // RAG-02: Deduplicate same-page cross-source twins BEFORE truncating to topK
  // so legacy pdf-text chunks never crowd out distinct pages or papers.
  /** @type {Array<Record<string, any>>} */
  let results = dedupeCrossSourceByPage(mergedCandidates, topK);
  let xrefAddedCount = 0;
  let autoMergedCount = 0;

  if (request?.enableXrefExpansion === true || request?.enableAutoMerge === true) {
    const expanded = expandPostRerankContext(db, {
      chunks: results,
      documentKey,
      sourceType,
      excludedDocumentKeys,
      maxXrefItems: request?.maxXrefItems,
      maxXrefTokens: request?.maxXrefTokens,
      maxAutoMergeTokens: request?.maxAutoMergeTokens,
      enableXrefExpansion: request?.enableXrefExpansion === true,
      enableAutoMerge: request?.enableAutoMerge === true,
    });
    results = expanded.results;
    xrefAddedCount = expanded.xrefAddedCount;
    autoMergedCount = expanded.autoMergedCount;
  }

  results = attachOptionalNeighborSnippets(db, results, request?.includeNeighborSnippets === true);

  if (request?.includeDiagnostics === true) {
    const indexCoverage = computeIndexCoverage(db, request, scope, {
      sourceType,
      dimension,
      modelKey,
      sourceSignature,
    });
    return {
      results,
      ftsStatus: fts.status,
      ftsHitCount: fts.rows.length,
      strongLexicalSignal: lexicalSignal.strong,
      strongLexicalReason: lexicalSignal.reason,
      rangeFiltered: rangeFilter.active,
      ...(request?.enableXrefExpansion === true || request?.enableAutoMerge === true
        ? { xrefAddedCount, autoMergedCount }
        : {}),
      ...(indexCoverage ? { indexCoverage } : {}),
    };
  }
  return results;
}

/**
 * Step 1 (synchronous local SQLite read, zero network I/O):
 * Build the hybrid candidate pool for reranking and return a plain structured-cloneable
 * payload so the SQLite read worker can be released immediately before outbound HTTP rerank.
 *
 * @param {any} db
 * @param {Record<string, any>} request
 * @param {boolean} ftsAvailable
 */
function prepareRerankRetrievalCandidates(db, request, ftsAvailable) {
  const sourceType = request?.sourceType ? normalizeSourceType(request.sourceType) : null;
  const modelKey = cleanString(request?.embeddingModelKey || request?.modelKey) || null;
  const sourceSignature = cleanString(request?.sourceSignature) || null;
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  const rangeOpts = extractRangeOptions(request);
  const rangeFilter = normalizeRangeFilter(rangeOpts);
  const scope = resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType);

  const emptyRerankDiagnostics = {
    rerankMode: /** @type {'http-api' | 'llm-listwise' | 'rrf-fallback' | 'disabled'} */ ('disabled'),
    rerankProvider: null,
    rerankModel: null,
    rerankFallbackReason: null,
    rerankLatencyMs: null,
    rerankCandidateCount: 0,
    xrefAddedCount: 0,
    autoMergedCount: 0,
  };

  if (scope.isEmpty || rangeFilter.isEmptyRange) {
    return {
      empty: true,
      emptyResponse: emptyScopedRetrievalResult(request, scope, sourceType, emptyRerankDiagnostics),
    };
  }

  const { documentKey, documentKeys } = scope;
  const hasExplicitTopK = request?.topK !== undefined && request?.topK !== null;
  const topK = Math.min(
    MAX_RAG_RETRIEVAL_TOP_K,
    Math.max(1, normalizeNonNegativeInteger(request?.topK, 6)),
  );
  const queryText = normalizeBoundedString(request?.queryText, 'RAG queryText', { maxLength: 2000 });
  const rrfPoolSize = computeRrfCandidatePoolLimit(topK, { expanded: true });

  const isKeywordMode = request?.mode === 'keyword';
  const { dimension, fts, lexicalSignal, mergedCandidates } = buildHybridCandidatePool(db, {
    documentKey,
    documentKeys,
    sourceType,
    queryText,
    rawQueryEmbedding: isKeywordMode ? null : request?.queryEmbedding,
    modelKey,
    sourceSignature,
    excludedDocumentKeys,
    candidateLimit: rrfPoolSize,
    rangeOpts,
  }, ftsAvailable);

  const dedupedPool = dedupeCrossSourceByPage(mergedCandidates, rrfPoolSize);
  const rerankPool = isKeywordMode && !documentKey
    ? applyPerPaperDiversityQuota(dedupedPool, rrfPoolSize)
    : dedupedPool;

  return {
    empty: false,
    rerankPool,
    queryText,
    topK,
    hasExplicitTopK,
    isKeywordMode,
    sourceType,
    modelKey,
    sourceSignature,
    scope,
    documentKey,
    documentKeys,
    excludedDocumentKeys: [...excludedDocumentKeys],
    dimension,
    ftsStatus: fts.status,
    ftsHitCount: fts.rows.length,
    strongLexicalSignal: lexicalSignal.strong,
    strongLexicalReason: lexicalSignal.reason,
    rangeFiltered: rangeFilter.active,
  };
}

/**
 * Step 2 (pure async network/rerank layer, zero SQLite access):
 * Executes layered reranking (HTTP `/rerank` API -> optional LLM listwise fallback ->
 * RRF fallback) under a unified deadline budget outside the serial SQLite worker queue.
 *
 * @param {Record<string, any>} prepared
 * @param {Record<string, any>} request
 * @param {{
 *   resolveRerankConfig?: (overrides: Record<string, any>) => Record<string, any> | null;
 *   fetchImpl?: typeof fetch;
 *   chatRequestImpl?: (options: Record<string, any>, messages: Array<Record<string, any>>, extra?: Record<string, any>) => Promise<any>;
 *   signal?: AbortSignal;
 * }} [options]
 */
async function executeRerankCandidatesAsync(prepared, request, options = {}) {
  const rerankPool = Array.isArray(prepared?.rerankPool) ? prepared.rerankPool : [];
  const excludedDocumentKeys = expandExcludedDocumentKeys(prepared?.excludedDocumentKeys);
  const hasExplicitTopK = Boolean(prepared?.hasExplicitTopK);
  const topK = Math.min(
    MAX_RAG_RETRIEVAL_TOP_K,
    Math.max(1, normalizeNonNegativeInteger(prepared?.topK ?? request?.topK, 6)),
  );
  const queryText = typeof prepared?.queryText === 'string'
    ? prepared.queryText
    : normalizeBoundedString(request?.queryText, 'RAG queryText', { maxLength: 2000 });

  // Resolve effective rerank configuration (merging stored encrypted rerankApiKey if resolver provided).
  const rawRerank = request?.rerank && typeof request.rerank === 'object' ? request.rerank : null;
  let effectiveRerank = rawRerank ? { ...rawRerank } : null;
  if (rawRerank && typeof options?.resolveRerankConfig === 'function') {
    try {
      const resolved = options.resolveRerankConfig(rawRerank);
      if (resolved && typeof resolved === 'object') {
        effectiveRerank = {
          ...resolved,
          ...rawRerank,
          // Preserve resolved stored secret when caller omitted or passed empty apiKey.
          apiKey: cleanString(rawRerank.apiKey) || cleanString(resolved.apiKey),
          baseUrl: rawRerank.baseUrl !== undefined && cleanString(rawRerank.baseUrl)
            ? cleanString(rawRerank.baseUrl)
            : cleanString(resolved.baseUrl),
          model: rawRerank.model !== undefined && cleanString(rawRerank.model)
            ? cleanString(rawRerank.model)
            : cleanString(resolved.model),
          provider: cleanString(rawRerank.provider) || cleanString(resolved.provider),
          enabled: typeof rawRerank.enabled === 'boolean' ? rawRerank.enabled : Boolean(resolved.enabled),
          llmFallbackEnabled: typeof rawRerank.llmFallbackEnabled === 'boolean'
            ? rawRerank.llmFallbackEnabled
            : Boolean(resolved.llmFallbackEnabled),
          topN: rawRerank.topN ?? resolved.topN,
          llmFallbackConfig: rawRerank.llmFallbackConfig ?? resolved.llmFallbackConfig ?? null,
        };
      }
    } catch (error) {
      console.warn('[paperquay] Failed to resolve stored rerank config:', toError(error));
    }
  }

  const httpRerankRequested = Boolean(effectiveRerank?.enabled === true);
  const llmFallbackRequested = Boolean(effectiveRerank?.llmFallbackEnabled === true);
  const rerankRequested = httpRerankRequested || llmFallbackRequested;
  const rawTopN = Number(effectiveRerank?.topN);
  const configuredTopN = Number.isFinite(rawTopN) && rawTopN >= 1
    ? Math.min(MAX_RAG_RETRIEVAL_TOP_K, Math.trunc(rawTopN))
    : null;
  const finalLimit = hasExplicitTopK
    ? (rerankRequested && configuredTopN !== null ? Math.min(topK, configuredTopN) : topK)
    : (rerankRequested && configuredTopN !== null ? configuredTopN : topK);

  /** @type {'http-api' | 'llm-listwise' | 'rrf-fallback' | 'disabled'} */
  let rerankMode = 'disabled';
  /** @type {string | null} */
  let rerankProvider = null;
  /** @type {string | null} */
  let rerankModel = null;
  /** @type {string | null} */
  let rerankFallbackReason = null;
  /** @type {number | null} */
  let rerankLatencyMs = null;
  const rerankCandidateCount = rerankPool.length;
  /** @type {Array<Record<string, any>>} */
  let rankedChunks = rerankPool.slice(0, finalLimit);

  if (rerankRequested && rerankPool.length > 0) {
    const llmFallbackConfig = effectiveRerank?.llmFallbackConfig ?? request?.llmFallbackConfig ?? null;
    const timeoutMs = effectiveRerank?.timeoutMs ?? request?.timeoutMs;
    const signal = options?.signal ?? request?.signal;
    const fetchImpl = options?.fetchImpl ?? request?.fetchImpl;
    const chatRequestImpl = options?.chatRequestImpl ?? request?.chatRequestImpl;
    // Ensure the full Top-35..40 RRF candidate pool is evaluated by the reranker
    // (computeDynamicRerankCandidateLimit uses topN * 3), then slice strictly to finalLimit below.
    const rerankPoolTopN = Math.min(30, Math.max(finalLimit, Math.ceil(rerankPool.length / 3)));

    let rerankResult;
    if (httpRerankRequested) {
      rerankResult = await rerankCandidates({
        query: queryText,
        candidates: rerankPool,
        topN: rerankPoolTopN,
        rerankConfig: effectiveRerank,
        llmFallbackConfig,
        timeoutMs,
        signal,
        fetchImpl,
        chatRequestImpl,
      });
    } else {
      // HTTP API disabled, LLM listwise fallback explicitly enabled.
      rerankResult = await rerankWithLlmListwise({
        query: queryText,
        candidates: rerankPool,
        topN: rerankPoolTopN,
        llmConfig: llmFallbackConfig,
        timeoutMs,
        signal,
        chatRequestImpl,
      });
    }

    rerankMode = /** @type {'http-api' | 'llm-listwise' | 'rrf-fallback'} */ (
      rerankResult?.mode || 'rrf-fallback'
    );
    rerankProvider = cleanString(rerankResult?.provider) || null;
    rerankModel = cleanString(rerankResult?.model) || null;
    rerankFallbackReason = cleanString(rerankResult?.fallbackReason) || null;
    rerankLatencyMs = Number.isFinite(Number(rerankResult?.latencyMs))
      ? Number(rerankResult.latencyMs)
      : null;

    const rerankedItems = Array.isArray(rerankResult?.items) ? rerankResult.items : rerankPool;
    const scoredByReranker = rerankMode === 'http-api' || rerankMode === 'llm-listwise';
    rankedChunks = rerankedItems
      .filter((row) => row?.sourceType === 'note' || !isDocumentKeyExcluded(row?.documentKey, excludedDocumentKeys))
      .slice(0, finalLimit)
      .map((item, idx) => ({
        ...item,
        rerankScore: scoredByReranker && typeof item?.rerankScore === 'number' && Number.isFinite(item.rerankScore)
          ? item.rerankScore
          : null,
        rerankRank: scoredByReranker ? idx + 1 : null,
      }));
  }

  return {
    rankedChunks,
    rerankMode,
    rerankProvider,
    rerankModel,
    rerankFallbackReason,
    rerankLatencyMs,
    rerankCandidateCount,
  };
}

/**
 * Step 3 (synchronous local SQLite read after reranking):
 * Applies final dynamic/source-barrier exclusions, executes strictly post-rerank
 * 1-hop xref expansion + bounded same-subsection auto-merge, attaches optional
 * neighbor snippets, and builds the final response / diagnostics envelope.
 *
 * @param {any} db
 * @param {Record<string, any>} prepared
 * @param {Record<string, any>} rerankOutcome
 * @param {Record<string, any>} request
 */
function finalizeRerankRetrievalResults(db, prepared, rerankOutcome, request) {
  const excludedDocumentKeys = expandExcludedDocumentKeys(prepared?.excludedDocumentKeys);
  const sourceType = prepared?.sourceType ?? null;
  const documentKey = prepared?.documentKey ?? null;
  const rawRanked = Array.isArray(rerankOutcome?.rankedChunks) ? rerankOutcome.rankedChunks : [];
  const allowedRankedChunks = rawRanked.filter(
    (row) => row?.sourceType === 'note' || !isDocumentKeyExcluded(row?.documentKey, excludedDocumentKeys),
  );

  // Strictly AFTER reranking & slicing: run 1-hop xref expansion + bounded same-section auto-merge.
  const expanded = expandPostRerankContext(db, {
    chunks: allowedRankedChunks,
    documentKey,
    sourceType,
    excludedDocumentKeys,
    maxXrefItems: request?.maxXrefItems,
    maxXrefTokens: request?.maxXrefTokens,
    maxAutoMergeTokens: request?.maxAutoMergeTokens,
    enableXrefExpansion: request?.enableXrefExpansion !== false,
    enableAutoMerge: request?.enableAutoMerge !== false,
  });

  const results = attachOptionalNeighborSnippets(
    db,
    expanded.results,
    request?.includeNeighborSnippets === true,
  );

  if (request?.includeDiagnostics === true) {
    const effectiveScope = resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType);
    const indexCoverage = computeIndexCoverage(db, request, effectiveScope, {
      sourceType,
      dimension: prepared?.isKeywordMode ? null : prepared?.dimension,
      modelKey: prepared?.modelKey ?? null,
      sourceSignature: prepared?.sourceSignature ?? null,
    });
    return {
      results,
      ftsStatus: prepared?.ftsStatus ?? 'not-queried',
      ftsHitCount: Number(prepared?.ftsHitCount) || 0,
      strongLexicalSignal: Boolean(prepared?.strongLexicalSignal),
      strongLexicalReason: prepared?.strongLexicalReason ?? null,
      rerankMode: rerankOutcome?.rerankMode ?? 'disabled',
      rerankProvider: rerankOutcome?.rerankProvider ?? null,
      rerankModel: rerankOutcome?.rerankModel ?? null,
      rerankFallbackReason: rerankOutcome?.rerankFallbackReason ?? null,
      rerankLatencyMs: rerankOutcome?.rerankLatencyMs ?? null,
      rerankCandidateCount: Number(rerankOutcome?.rerankCandidateCount) || 0,
      xrefAddedCount: expanded.xrefAddedCount,
      autoMergedCount: expanded.autoMergedCount,
      rangeFiltered: Boolean(prepared?.rangeFiltered),
      ...(indexCoverage ? { indexCoverage } : {}),
    };
  }
  return results;
}

/**
 * Full Release 3 async retrieval pipeline:
 * Hybrid Vector + Dual-Column Layered FTS + Structural Exact -> RRF Top-35..40 pool ->
 * Layered Reranker (HTTP API -> LLM listwise fallback -> RRF fallback) ->
 * Slice to topN/topK -> Post-rerank 1-hop Xref & Bounded Same-Subsection Auto-Merge.
 *
 * @param {any} db
 * @param {Record<string, any>} request
 * @param {boolean} ftsAvailable
 * @param {{
 *   resolveRerankConfig?: (overrides: Record<string, any>) => Record<string, any> | null;
 *   fetchImpl?: typeof fetch;
 *   chatRequestImpl?: (options: Record<string, any>, messages: Array<Record<string, any>>, extra?: Record<string, any>) => Promise<any>;
 *   signal?: AbortSignal;
 * }} [options]
 */
async function retrieveDocumentChunksWithRerank(db, request, ftsAvailable, options = {}) {
  const prepared = prepareRerankRetrievalCandidates(db, request, ftsAvailable);
  if (prepared.empty) {
    return prepared.emptyResponse;
  }
  const rerankOutcome = await executeRerankCandidatesAsync(prepared, request, options);
  return finalizeRerankRetrievalResults(db, prepared, rerankOutcome, request);
}

function getChunkContext(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const chunkId = normalizeRequiredString(request?.chunkId, 'chunkId');
  const before = Math.min(MAX_CONTEXT_NEIGHBORS, normalizeNonNegativeInteger(request?.before, 1));
  const after = Math.min(MAX_CONTEXT_NEIGHBORS, normalizeNonNegativeInteger(request?.after, 1));
  const emptyResult = (status) => ({
    status,
    sectionPath: null,
    slices: [],
    hasMoreBefore: false,
    hasMoreAfter: false,
    truncated: false,
    truncationReason: null,
  });

  if (sourceType !== 'note') {
    const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
    if (paperIdCandidates(documentKey).some((key) => excludedDocumentKeys.has(key))) {
      return emptyResult('not-ready');
    }
  }

  const statusRow = getStatus(db, documentKey, sourceType);
  const isLexicalReady = Boolean(
    statusRow && (statusRow.status === 'ready' || statusRow.lexicalReadyAt !== null),
  );
  if (!isLexicalReady) {
    return emptyResult('not-ready');
  }

  const target = db
    .prepare(
      `SELECT chunk_id, chunk_index, page_index, block_id, text,
              generation_id, section_id, section_path
       FROM rag_chunks
       WHERE document_key = ? AND source_type = ? AND chunk_id = ?`,
    )
    .get(documentKey, sourceType, chunkId);
  if (!target) {
    return emptyResult('not-found');
  }

  const generationId = target.generation_id ?? '';
  const restrictSection = request?.boundary === 'document' || !target.section_id
    ? null
    : target.section_id;
  const neighborSql = `
    SELECT chunk_id, chunk_index, page_index, block_id, text
    FROM rag_chunks
    WHERE document_key = ? AND source_type = ? AND generation_id = ?
      AND (? IS NULL OR section_id = ?)
  `;

  const beforeRows = before > 0
    ? db
        .prepare(`${neighborSql} AND chunk_index < ? ORDER BY chunk_index DESC LIMIT ?`)
        .all(
          documentKey,
          sourceType,
          generationId,
          restrictSection,
          restrictSection,
          target.chunk_index,
          before,
        )
        .reverse()
    : [];
  const afterRows = after > 0
    ? db
        .prepare(`${neighborSql} AND chunk_index > ? ORDER BY chunk_index ASC LIMIT ?`)
        .all(
          documentKey,
          sourceType,
          generationId,
          restrictSection,
          restrictSection,
          target.chunk_index,
          after,
        )
    : [];

  const minFetchedIndex = beforeRows.length > 0 ? beforeRows[0].chunk_index : target.chunk_index;
  const maxFetchedIndex = afterRows.length > 0 ? afterRows[afterRows.length - 1].chunk_index : target.chunk_index;
  const hasMoreBefore = Boolean(
    db
      .prepare(
        `SELECT 1 FROM rag_chunks
         WHERE document_key = ? AND source_type = ? AND generation_id = ?
           AND (? IS NULL OR section_id = ?)
           AND chunk_index < ? LIMIT 1`,
      )
      .get(documentKey, sourceType, generationId, restrictSection, restrictSection, minFetchedIndex),
  );
  const hasMoreAfter = Boolean(
    db
      .prepare(
        `SELECT 1 FROM rag_chunks
         WHERE document_key = ? AND source_type = ? AND generation_id = ?
           AND (? IS NULL OR section_id = ?)
           AND chunk_index > ? LIMIT 1`,
      )
      .get(documentKey, sourceType, generationId, restrictSection, restrictSection, maxFetchedIndex),
  );
  // 仅当本次请求的 before/after 窗口真实触碰章节边界（同章节内取不满且边界外存在其他章节切片）时置 true。
  const hitBeforeBoundary = Boolean(
    restrictSection &&
    before > 0 &&
    beforeRows.length < before &&
    db.prepare(
      `SELECT 1 FROM rag_chunks
       WHERE document_key = ? AND source_type = ? AND generation_id = ?
         AND chunk_index < ?
         AND (section_id IS NULL OR section_id != ?)
       LIMIT 1`,
    ).get(documentKey, sourceType, generationId, minFetchedIndex, restrictSection),
  );
  const hitAfterBoundary = Boolean(
    restrictSection &&
    after > 0 &&
    afterRows.length < after &&
    db.prepare(
      `SELECT 1 FROM rag_chunks
       WHERE document_key = ? AND source_type = ? AND generation_id = ?
         AND chunk_index > ?
         AND (section_id IS NULL OR section_id != ?)
       LIMIT 1`,
    ).get(documentKey, sourceType, generationId, maxFetchedIndex, restrictSection),
  );
  const stoppedAtSectionBoundary = hitBeforeBoundary || hitAfterBoundary;

  const toSlice = (row, position) => ({
    chunkId: row.chunk_id,
    chunkIndex: row.chunk_index,
    pageIndex: row.page_index ?? null,
    blockId: row.block_id ?? null,
    text: row.text,
    position,
  });

  return {
    status: 'ready',
    sectionPath: parseStoredSectionPath(target.section_path),
    generationId,
    slices: [
      ...beforeRows.map((row) => toSlice(row, 'before')),
      toSlice(target, 'hit'),
      ...afterRows.map((row) => toSlice(row, 'after')),
    ],
    hasMoreBefore,
    hasMoreAfter,
    truncated: stoppedAtSectionBoundary,
    truncationReason: stoppedAtSectionBoundary ? 'boundary' : null,
  };
}

/**
 * S5-GRAPH-2：文档级相似度边（知识图谱 embedding 边数据源）。
 *
 * 规模与采样策略：
 * - 候选向量：默认 DEFAULT_MAX_SIMILARITY_CANDIDATES = 2000，硬上限 5000；
 *   候选超过上限时按 document_key 升序截断（SQL 已按 document_key 排序），再两两比较，
 *   因此成对规模始终受候选上限约束，不会退化为无界 O(n^2)。
 * - 输出边：默认 limit 80，硬上限 MAX_SIMILARITY_EDGE_LIMIT = 1000，用小顶堆 top-K 收集。
 * - 复杂度：O(C² × D)。生产 embedding 为 768 维；2000 候选 / 768 维实测约 0.8s
 *   （内联点积优化前约 1.05s），8 维 2500 文档约 33–43ms。基准见
 *   tests/graphSimilarityScale.test.mjs。
 * - 精确性：始终对全部候选做精确 cosine（零向量相似度按 0 处理），不做近似或抽样；
 *   若未来需要近似索引，必须另行设计误差边界并同步更新文档与基准。
 */
function listDocumentSimilarities(db, request = {}) {
  const strategy = request.strategy === 'global-top' ? 'global-top' : 'mutual-knn';

  // global-top 保留原始空间与旧的预算语义，便于回退和旧测试对照。
  if (strategy === 'global-top') {
    const source = readDocumentVectors(db, request);
    return source.documents.length < 2 ? [] : listGlobalTopEdges(source, request);
  }

  const candidateLimit = Math.min(
    MAX_SIMILARITY_CANDIDATES,
    Math.max(2, normalizeNonNegativeInteger(request.maxCandidates, DEFAULT_MAX_SIMILARITY_CANDIDATES)),
  );
  const geometry = buildDocumentGeometry(db, {
    ...request,
    maxCandidates: candidateLimit,
  });
  if (geometry.documents.length < 2) {
    return [];
  }

  return listMutualKnnEdges(geometry, { ...request, maxCandidates: candidateLimit });
}

function retrieveNoteVectorsInt8(db, { queryEmbedding, modelKey, documents, limit = 100 }) {
  const dimension = queryEmbedding.length;
  const table = `rag_vec_${dimension}`;
  const safeLimit = Math.max(1, Math.min(500, Math.round(Number(limit)) || 100));
  const expectedByDocKey = new Map();
  for (const document of documents) {
    if (!document || !document.id) continue;
    expectedByDocKey.set(`note:${document.id}`, {
      id: document.id,
      signature: document.signature,
    });
  }
  if (expectedByDocKey.size === 0) return [];

  const indexRows = db.prepare(`
    SELECT document_key AS documentKey, source_signature AS sourceSignature
    FROM rag_indexes
    WHERE source_type = 'note'
      AND status = 'ready'
      AND embedding_model_key = ?
      AND embedding_dimension = ?
      AND document_key IN (SELECT value FROM json_each(?))
  `).all(modelKey, dimension, JSON.stringify([...expectedByDocKey.keys()]));

  const readyDocKeys = [];
  for (const row of indexRows) {
    const expected = expectedByDocKey.get(row.documentKey);
    if (expected && row.sourceSignature === expected.signature) {
      readyDocKeys.push(row.documentKey);
    }
  }
  if (readyDocKeys.length === 0) return [];

  const knnLimit = Math.min(512, Math.max(safeLimit * 4, 64));
  const queryInt8 = quantizeFloat32ToInt8(toFloat32Array(queryEmbedding));
  const vecRows = db.prepare(`
    SELECT v.rowid AS rowId, v.document_key AS documentKey, v.distance
    FROM ${table} v
    WHERE v.embedding MATCH vec_int8(?)
      AND k = ?
      AND v.source_type = 'note'
      AND v.document_key IN (SELECT value FROM json_each(?))
    ORDER BY v.distance
  `).all(queryInt8, knnLimit, JSON.stringify(readyDocKeys));

  if (vecRows.length === 0) return [];

  const bestByDocKey = new Map();
  for (const row of vecRows) {
    const docKey = row.documentKey;
    const distance = Number(row.distance);
    const existing = bestByDocKey.get(docKey);
    if (!existing || distance < existing.score) {
      bestByDocKey.set(docKey, { rowId: Number(row.rowId), documentKey: docKey, score: distance });
    }
  }

  const bestEntries = [...bestByDocKey.values()]
    .map((entry) => ({ ...entry, id: expectedByDocKey.get(entry.documentKey)?.id ?? '' }))
    .filter((entry) => entry.id)
    .sort((left, right) => left.score - right.score || left.id.localeCompare(right.id))
    .slice(0, safeLimit);

  if (bestEntries.length === 0) return [];

  const chunkRows = db.prepare(`
    SELECT id AS rowId, chunk_id AS chunkId
    FROM rag_chunks
    WHERE id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(bestEntries.map((entry) => entry.rowId)));
  const chunkIdByRowId = new Map(chunkRows.map((row) => [Number(row.rowId), row.chunkId]));

  return bestEntries
    .filter((entry) => chunkIdByRowId.has(entry.rowId))
    .map((entry) => ({
      id: entry.id,
      score: entry.score,
      chunkId: chunkIdByRowId.get(entry.rowId),
    }));
}

function retrieveNoteVectors(db, request) {
  const dimension = Array.isArray(request?.queryEmbedding) || ArrayBuffer.isView(request?.queryEmbedding)
    ? request.queryEmbedding.length
    : 0;
  if (Number.isSafeInteger(dimension) && dimension >= 1 && dimension <= 32768) {
    const info = getVectorTableSchemaInfo(db, dimension);
    if (info.exists && info.quantization === 'int8') {
      if (!Array.isArray(request?.documents) || request.documents.length === 0) return [];
      return retrieveNoteVectorsInt8(db, request);
    }
  }
  return require('../noteVectors.cjs').retrieveNoteVectors(db, request);
}

function buildSummaryPreview(summaryText, maxChars = 240) {
  if (typeof summaryText !== 'string') return null;
  const compact = summaryText.replace(/\s+/g, ' ').trim();
  if (!compact) return null;
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function mapOutlineNodeRow(row) {
  const summaryText = row.summary_text ?? null;
  const hasSummary = Boolean(typeof summaryText === 'string' && summaryText.trim().length > 0);
  const pageStart = row.page_start === null || row.page_start === undefined ? null : Number(row.page_start);
  const pageEnd = row.page_end === null || row.page_end === undefined ? null : Number(row.page_end);
  return {
    nodeId: row.node_id,
    parentNodeId: row.parent_node_id ?? null,
    depth: Number(row.depth) || 1,
    ordinal: Number(row.ordinal) || 0,
    title: row.title,
    sectionPath: parseStoredSectionPath(row.section_path_json) ?? [],
    role: row.role || 'body',
    pageStart,
    pageEnd,
    pageNumber: pageStart !== null ? pageStart + 1 : null,
    chunkStart: row.chunk_start === null || row.chunk_start === undefined ? null : Number(row.chunk_start),
    chunkEnd: row.chunk_end === null || row.chunk_end === undefined ? null : Number(row.chunk_end),
    chunkCount: Number(row.chunk_count) || 0,
    tokenEstimate: Number(row.token_estimate) || 0,
    hasSummary,
    summaryStatus: row.summary_status || 'none',
    summaryPreview: hasSummary ? buildSummaryPreview(summaryText, 240) : null,
    summaryText,
    summaryModelKey: row.summary_model_key ?? null,
    summaryInputFingerprint: row.summary_input_fingerprint ?? null,
  };
}

function resolveStructureDocRows(db, documentKey, requestedSourceType, exactPhysicalKey = false) {
  const explicitSource = cleanString(requestedSourceType);
  const pinnedSource = explicitSource && explicitSource !== 'auto'
    ? normalizeSourceType(explicitSource)
    : null;
  const keys = exactPhysicalKey
    ? [documentKey]
    : [documentKey, ...paperIdCandidates(documentKey).filter((k) => k !== documentKey)];

  if (hasRagDocumentsTable(db)) {
    for (const key of keys) {
      const rows = pinnedSource
        ? db.prepare(
            `SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`,
          ).all(key, pinnedSource)
        : db.prepare(
            `SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
          ).all(key);
      if (rows.length > 0) {
        const chosenSource = pinnedSource || selectPrimaryDocumentSourceType(rows.map((r) => r.source_type));
        const chosenRow = rows.find((r) => r.source_type === chosenSource) ?? rows[0];
        return {
          documentKey: chosenRow.document_key,
          sourceType: chosenRow.source_type,
          document: rowToDocumentStructureMeta(chosenRow),
        };
      }
    }
  }

  if (hasRagNodesTable(db)) {
    for (const key of keys) {
      const rows = pinnedSource
        ? db.prepare(
            `SELECT DISTINCT source_type AS sourceType FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type = ?`,
          ).all(key, pinnedSource)
        : db.prepare(
            `SELECT DISTINCT source_type AS sourceType FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
          ).all(key);
      if (rows.length > 0) {
        const chosenSource = pinnedSource || selectPrimaryDocumentSourceType(rows.map((r) => r.sourceType));
        if (chosenSource) {
          return {
            documentKey: key,
            sourceType: chosenSource,
            document: null,
          };
        }
      }
    }
  }

  return null;
}

/**
 * Retrieve document-level structure metadata from `rag_documents`, strictly
 * honoring ADR-0003 `excludedDocumentKeys`.
 */
function getDocumentStructureMeta(db, request = {}) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  if (isDocumentKeyExcluded(documentKey, excludedDocumentKeys)) {
    return null;
  }
  const resolved = resolveStructureDocRows(db, documentKey, request?.sourceType, request?.exactPhysicalKey === true);
  if (!resolved || !resolved.document) {
    return null;
  }
  if (isDocumentKeyExcluded(resolved.documentKey, excludedDocumentKeys)) {
    return null;
  }
  return resolved.document;
}

function getDocumentOverviewOutlinePreview(db, request = {}) {
  return buildDerivedOverviewOutline(db, request);
}

/**
 * Paginated, filterable outline tree query over `rag_nodes` + `rag_documents`
 * (+ `rag_nodes_fts` when `query` is provided), strictly honoring ADR-0003 exclusions.
 */
function getDocumentOutlineTree(db, request = {}) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const empty = {
    document: null,
    nodes: [],
    totalCount: 0,
    hasMore: false,
    nextOffset: null,
    structureFingerprint: '',
    structureSource: 'synthetic',
    structureConfidence: 0,
    isLongDocument: false,
    outlinePreferred: false,
    pageCount: 0,
    docType: 'paper',
  };

  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  if (isDocumentKeyExcluded(documentKey, excludedDocumentKeys)) {
    return empty;
  }
  if (!hasRagNodesTable(db) && !hasRagDocumentsTable(db)) {
    return empty;
  }

  const resolved = resolveStructureDocRows(db, documentKey, request?.sourceType, request?.exactPhysicalKey === true);
  if (!resolved || isDocumentKeyExcluded(resolved.documentKey, excludedDocumentKeys)) {
    return empty;
  }

  const { documentKey: targetDocKey, sourceType: targetSourceType, document } = resolved;
  const maxDepthRaw = request?.maxDepth;
  const maxDepth = maxDepthRaw !== undefined && maxDepthRaw !== null && Number.isFinite(Number(maxDepthRaw)) && Number(maxDepthRaw) >= 1
    ? Math.trunc(Number(maxDepthRaw))
    : null;
  const parentNodeId = cleanString(request?.parentNodeId) || null;
  const offset = normalizeNonNegativeInteger(request?.offset, 0);
  const limit = Math.max(1, Math.min(2000, normalizeNonNegativeInteger(request?.limit, 100) || 100));
  const query = normalizeBoundedString(request?.query, 'outline query', { maxLength: 500 });

  if (!hasRagNodesTable(db)) {
    return {
      ...empty,
      document,
      structureSource: document?.structureSource ?? 'synthetic',
      structureConfidence: document?.structureConfidence ?? 0,
      isLongDocument: document?.isLongDocument ?? false,
      outlinePreferred: document?.outlinePreferred ?? false,
      pageCount: document?.pageCount ?? 0,
      docType: document?.docType ?? 'paper',
    };
  }

  const rows = db.prepare(`
    SELECT n.rowid AS _rowid, n.*
    FROM ${RAG_NODES_TABLE_NAME} n
    WHERE n.document_key = ? AND n.source_type = ?
    ORDER BY n.ordinal ASC, n.node_id ASC
  `).all(targetDocKey, targetSourceType);
  // Fingerprint the persisted tree before applying any view filters or pagination.
  const structureSource = document?.structureSource ?? 'synthetic';
  const nodes = rows.map(mapOutlineNodeRow);
  const structureFingerprint = nodes.length ? computeStructureFingerprint(nodes, structureSource) : '';

  /** @type {Set<number>} */
  const ftsRowIds = new Set();
  if (query && hasRagNodesFtsTable(db)) {
    const matchQueries = buildLayeredFtsMatchQueries(query);
    const fallbackMatch = buildFtsMatchQuery(query);
    const candidates = matchQueries.length > 0 ? matchQueries : (fallbackMatch ? [fallbackMatch] : []);
    for (const ftsExpr of candidates) {
      try {
        const hits = db.prepare(`
          SELECT n.rowid AS rowId
          FROM ${RAG_NODES_FTS_TABLE_NAME}
          JOIN ${RAG_NODES_TABLE_NAME} n ON n.rowid = ${RAG_NODES_FTS_TABLE_NAME}.rowid
          WHERE ${RAG_NODES_FTS_TABLE_NAME} MATCH ?
            AND n.document_key = ?
            AND n.source_type = ?
        `).all(ftsExpr, targetDocKey, targetSourceType);
        for (const hit of hits) {
          ftsRowIds.add(Number(hit.rowId));
        }
        if (ftsRowIds.size > 0) break;
      } catch {
        // Fall back to substring filtering below.
      }
    }
  }

  const queryLower = query.toLowerCase();
  const queryParts = queryLower.split(/\s+/).filter(Boolean);
  const filtered = nodes.filter((node, index) => {
    if (maxDepth !== null && node.depth > maxDepth) return false;
    if (parentNodeId && node.parentNodeId !== parentNodeId) return false;
    const row = rows[index];
    if (!query || ftsRowIds.has(Number(row._rowid))) return true;
    const haystack = `${row.title || ''} ${row.section_path_json || ''} ${row.summary_text || ''}`.toLowerCase();
    if (haystack.includes(queryLower)) return true;
    return queryParts.length > 1 && queryParts.every((part) => haystack.includes(part));
  });
  const totalCount = filtered.length;
  const pageRows = filtered.slice(offset, offset + limit);
  const hasMore = offset + pageRows.length < totalCount;
  const nextOffset = hasMore ? offset + pageRows.length : null;
  let sourceSignature = null;
  try {
    const idxRow = db.prepare(
      'SELECT source_signature AS sourceSignature FROM rag_indexes WHERE document_key = ? AND source_type = ?',
    ).get(targetDocKey, targetSourceType);
    sourceSignature = idxRow?.sourceSignature ?? null;
  } catch {
    sourceSignature = null;
  }

  return {
    documentKey: targetDocKey,
    sourceType: targetSourceType,
    sourceSignature,
    document,
    nodes: pageRows,
    totalCount,
    hasMore,
    nextOffset,
    structureSource,
    structureFingerprint,
    structureConfidence: document?.structureConfidence ?? 0,
    isLongDocument: document?.isLongDocument ?? false,
    outlinePreferred: document?.outlinePreferred ?? false,
    pageCount: document?.pageCount ?? 0,
    docType: document?.docType ?? 'paper',
  };
}

/**
 * Sequentially read a subtree (default) or only the specified nodes' own chunks,
 * paginating by `offsetChunks`, `limitChunks`, and `maxTokens`, while strictly
 * honoring ADR-0003 `excludedDocumentKeys`.
 */
function readDocumentSection(db, request = {}) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const nodeId = normalizeRequiredString(request?.nodeId, 'nodeId');
  const offsetChunks = normalizeNonNegativeInteger(request?.offsetChunks, 0);
  const limitChunks = Math.max(1, Math.min(200, normalizeNonNegativeInteger(request?.limitChunks, 40) || 40));
  const maxTokens = Math.max(100, Math.min(64000, normalizeNonNegativeInteger(request?.maxTokens, 4000) || 4000));

  const empty = {
    node: null,
    chunks: [],
    totalChunks: 0,
    offsetChunks,
    nextOffsetChunks: null,
    hasMore: false,
    truncated: false,
    stoppedByTokenCap: false,
    estimatedTokens: 0,
  };

  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  if (isDocumentKeyExcluded(documentKey, excludedDocumentKeys)) {
    return empty;
  }
  if (!hasRagNodesTable(db)) {
    return empty;
  }

  const explicitSource = cleanString(request?.sourceType);
  const pinnedSource = explicitSource && explicitSource !== 'auto'
    ? normalizeSourceType(explicitSource)
    : null;
  const keys = request?.exactPhysicalKey === true
    ? [documentKey]
    : [documentKey, ...paperIdCandidates(documentKey).filter((k) => k !== documentKey)];

  let targetNodeRow = null;
  for (const key of keys) {
    const rows = pinnedSource
      ? db.prepare(
          `SELECT * FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type = ? AND node_id = ?`,
        ).all(key, pinnedSource, nodeId)
      : db.prepare(
          `SELECT * FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type != 'note' AND node_id = ?`,
        ).all(key, nodeId);
    if (rows.length > 0) {
      const chosenSource = pinnedSource || selectPrimaryDocumentSourceType(rows.map((r) => r.source_type));
      targetNodeRow = rows.find((r) => r.source_type === chosenSource) ?? rows[0];
      break;
    }
  }

  if (!targetNodeRow || isDocumentKeyExcluded(targetNodeRow.document_key, excludedDocumentKeys)) {
    return empty;
  }

  const targetDocKey = targetNodeRow.document_key;
  const targetSourceType = targetNodeRow.source_type;
  const readMode = request?.readMode ?? 'subtree';
  let nodeIds;
  let selectedRows;
  if (readMode === 'direct_only') {
    nodeIds = [nodeId];
    selectedRows = [targetNodeRow];
  } else if (readMode === 'selected_nodes') {
    if (!Array.isArray(request?.nodeIds)) return empty;
    const selectedIds = [...new Set(request.nodeIds.map(cleanString).filter(Boolean))];
    if (!selectedIds.length) return empty;
    selectedRows = db.prepare(`
      SELECT * FROM ${RAG_NODES_TABLE_NAME}
      WHERE document_key = ? AND source_type = ? AND node_id IN (SELECT value FROM json_each(?))
    `).all(targetDocKey, targetSourceType, JSON.stringify(selectedIds));
    if (selectedRows.length !== selectedIds.length) return empty;
    nodeIds = selectedIds;
  } else if (readMode === 'subtree') {
    const descendantRows = db.prepare(`
      WITH RECURSIVE subtree(node_id) AS (
        SELECT node_id FROM ${RAG_NODES_TABLE_NAME}
        WHERE document_key = ? AND source_type = ? AND node_id = ?
        UNION
        SELECT n.node_id
        FROM ${RAG_NODES_TABLE_NAME} n
        JOIN subtree s ON n.parent_node_id = s.node_id
        WHERE n.document_key = ? AND n.source_type = ?
      )
      SELECT node_id AS nodeId FROM subtree
    `).all(targetDocKey, targetSourceType, nodeId, targetDocKey, targetSourceType);
    nodeIds = descendantRows.map((row) => row.nodeId).filter(Boolean);
  } else {
    return empty;
  }

  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const hasNodeId = chunkColumns.has('node_id');
  const selectChunks = `
    SELECT
      c.document_key AS documentKey,
      c.source_type AS sourceType,
      c.chunk_id AS chunkId,
      c.chunk_index AS chunkIndex,
      c.page_index AS pageIndex,
      ${chunkColumns.has('block_id') ? 'c.block_id' : 'NULL'} AS blockId,
      ${chunkColumns.has('section_id') ? 'c.section_id' : 'NULL'} AS sectionId,
      ${chunkColumns.has('section_path') ? 'c.section_path' : 'NULL'} AS sectionPath,
      ${hasNodeId ? 'c.node_id' : 'NULL'} AS nodeId,
      c.text
    FROM rag_chunks c
  `;
  const sourceFilter = 'c.document_key = ? AND c.source_type = ?';
  const orderBy = 'ORDER BY c.chunk_index ASC, c.id ASC';
  const idsJson = JSON.stringify(nodeIds);
  /** @type {Array<Record<string, any>>} */
  let chunkRows = [];
  if (hasNodeId && nodeIds.length > 0) {
    chunkRows = db.prepare(`
      ${selectChunks}
      WHERE ${sourceFilter} AND c.node_id IN (SELECT value FROM json_each(?))
      ${orderBy}
    `).all(targetDocKey, targetSourceType, idsJson);
  }

  if (selectedRows) {
    if (!chunkRows.length && selectedRows.some((row) => row.chunk_start != null && row.chunk_end != null)) {
      // Parent ranges include all descendants. Subtract each immediate child's
      // range, even for selected children, which contribute their own rows separately.
      // Never use a page span or override an explicit link to an unselected node.
      const unknownChildRange = 'chunk_count' in targetNodeRow ? 'COALESCE(child.chunk_count, 1) > 0' : '1';
      chunkRows = db.prepare(`
        ${selectChunks}
        JOIN ${RAG_NODES_TABLE_NAME} n
          ON n.document_key = c.document_key AND n.source_type = c.source_type
          AND c.chunk_index BETWEEN n.chunk_start AND n.chunk_end
        WHERE ${sourceFilter}
          AND n.node_id IN (SELECT value FROM json_each(?))
          ${hasNodeId ? "AND (c.node_id IS NULL OR c.node_id = '')" : ''}
          AND NOT EXISTS (
            SELECT 1 FROM ${RAG_NODES_TABLE_NAME} child
            WHERE child.document_key = n.document_key AND child.source_type = n.source_type
              AND child.parent_node_id = n.node_id
              AND CASE WHEN child.chunk_start IS NULL OR child.chunk_end IS NULL OR child.chunk_end < child.chunk_start
                THEN ${unknownChildRange}
                ELSE c.chunk_index BETWEEN child.chunk_start AND child.chunk_end END
          )
        ${orderBy}
      `).all(targetDocKey, targetSourceType, idsJson);
    }
    const seenChunkIds = new Set();
    chunkRows = chunkRows.filter((row) => {
      if (seenChunkIds.has(row.chunkId)) return false;
      seenChunkIds.add(row.chunkId);
      return true;
    });
  } else if (chunkRows.length === 0) {
    // Preserve the legacy chunk/page fallback for whole subtrees only.
    const { chunk_start: chunkStart, chunk_end: chunkEnd, page_start: pageStart, page_end: pageEnd } = targetNodeRow;
    if (chunkStart != null && chunkEnd != null && Number(chunkEnd) >= Number(chunkStart)) {
      chunkRows = db.prepare(`
        ${selectChunks}
        WHERE ${sourceFilter} AND c.chunk_index BETWEEN ? AND ?
        ${orderBy}
      `).all(targetDocKey, targetSourceType, Number(chunkStart), Number(chunkEnd));
    } else if (pageStart != null && pageEnd != null && Number(pageEnd) >= Number(pageStart)) {
      chunkRows = db.prepare(`
        ${selectChunks}
        WHERE ${sourceFilter} AND c.page_index BETWEEN ? AND ?
        ${orderBy}
      `).all(targetDocKey, targetSourceType, Number(pageStart), Number(pageEnd));
    }
  }

  const totalChunks = chunkRows.length;
  /** @type {Array<Record<string, any>>} */
  const picked = [];
  let estimatedTokens = 0;
  let stoppedByTokenCap = false;

  for (let idx = offsetChunks; idx < totalChunks && picked.length < limitChunks; idx += 1) {
    const row = chunkRows[idx];
    const tokens = estimateTextTokens(row.text);
    if (picked.length > 0 && estimatedTokens + tokens > maxTokens) {
      stoppedByTokenCap = true;
      break;
    }
    estimatedTokens += tokens;
    const pageIndex = row.pageIndex === null || row.pageIndex === undefined ? null : Number(row.pageIndex);
    picked.push({
      documentKey: row.documentKey,
      sourceType: row.sourceType,
      chunkId: row.chunkId,
      chunkIndex: Number(row.chunkIndex) || 0,
      pageIndex,
      pageNumber: pageIndex !== null ? pageIndex + 1 : null,
      blockId: row.blockId ?? null,
      sectionId: row.sectionId ?? null,
      sectionPath: parseStoredSectionPath(row.sectionPath) ?? [],
      nodeId: row.nodeId ?? null,
      text: row.text,
    });
    if (estimatedTokens >= maxTokens && idx + 1 < totalChunks) {
      stoppedByTokenCap = true;
      break;
    }
  }

  const hasMore = offsetChunks + picked.length < totalChunks;
  const nextOffsetChunks = hasMore ? offsetChunks + picked.length : null;
  const truncated = stoppedByTokenCap || hasMore;

  return {
    node: mapOutlineNodeRow(targetNodeRow),
    chunks: picked,
    totalChunks,
    offsetChunks,
    nextOffsetChunks,
    hasMore,
    truncated,
    stoppedByTokenCap,
    estimatedTokens,
  };
}

/**
 * Search node titles, section paths, and persisted summaries via `rag_nodes_fts`
 * (using `app_bigram_edge` query tokens) with safe LIKE fallback and strict
 * ADR-0003 `excludedDocumentKeys` filtering.
 */
function searchNodeSummaries(db, request = {}) {
  const queryText = normalizeBoundedString(request?.queryText, 'queryText', { maxLength: 1000 });
  if (!queryText) return [];
  if (!hasRagNodesTable(db)) return [];

  const limit = Math.max(1, Math.min(100, normalizeNonNegativeInteger(request?.limit, 10) || 10));
  const explicitSource = cleanString(request?.sourceType);
  const sourceType = explicitSource && explicitSource !== 'auto'
    ? normalizeSourceType(explicitSource)
    : null;
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  const scope = resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType);
  if (scope.isEmpty) return [];

  const scopeConditions = [];
  /** @type {any[]} */
  const scopeParams = [];
  if (scope.documentKey) {
    scopeConditions.push('n.document_key = ?');
    scopeParams.push(scope.documentKey);
  } else if (Array.isArray(scope.documentKeys) && scope.documentKeys.length > 0) {
    scopeConditions.push('n.document_key IN (SELECT value FROM json_each(?))');
    scopeParams.push(JSON.stringify(scope.documentKeys));
  }
  if (sourceType) {
    scopeConditions.push('n.source_type = ?');
    scopeParams.push(sourceType);
  } else {
    scopeConditions.push("n.source_type != 'note'");
  }
  if (excludedDocumentKeys.size > 0) {
    scopeConditions.push('n.document_key NOT IN (SELECT value FROM json_each(?))');
    scopeParams.push(JSON.stringify([...excludedDocumentKeys]));
  }
  const scopeWhere = scopeConditions.length > 0 ? `AND ${scopeConditions.join(' AND ')}` : '';

  /** @type {Array<Record<string, any>>} */
  let matchedRows = [];

  if (hasRagNodesFtsTable(db)) {
    const matchQueries = buildLayeredFtsMatchQueries(queryText);
    const fallbackQuery = buildFtsMatchQuery(queryText);
    const queries = matchQueries.length > 0 ? matchQueries : (fallbackQuery ? [fallbackQuery] : []);
    const seenKeys = new Set();

    for (const ftsExpr of queries) {
      try {
        const rows = db.prepare(`
          SELECT
            n.*,
            bm25(${RAG_NODES_FTS_TABLE_NAME}, 1.2, 0.6, 1.0) AS rank
          FROM ${RAG_NODES_FTS_TABLE_NAME}
          JOIN ${RAG_NODES_TABLE_NAME} n ON n.rowid = ${RAG_NODES_FTS_TABLE_NAME}.rowid
          WHERE ${RAG_NODES_FTS_TABLE_NAME} MATCH ?
            ${scopeWhere}
          ORDER BY rank ASC, n.ordinal ASC
          LIMIT ?
        `).all(ftsExpr, ...scopeParams, limit);

        for (const row of rows) {
          const key = `${row.document_key}\0${row.source_type}\0${row.node_id}`;
          if (seenKeys.has(key)) continue;
          if (isDocumentKeyExcluded(row.document_key, excludedDocumentKeys)) continue;
          seenKeys.add(key);
          matchedRows.push(row);
          if (matchedRows.length >= limit) break;
        }
        if (matchedRows.length >= limit) break;
      } catch {
        // Fall through to LIKE fallback.
      }
    }
  }

  if (matchedRows.length === 0) {
    const likePattern = `%${queryText.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const rows = db.prepare(`
      SELECT n.*, 0 AS rank
      FROM ${RAG_NODES_TABLE_NAME} n
      WHERE (
        lower(n.title) LIKE ? ESCAPE '\\'
        OR lower(n.section_path_json) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(n.summary_text, '')) LIKE ? ESCAPE '\\'
      )
      ${scopeWhere}
      ORDER BY n.ordinal ASC
      LIMIT ?
    `).all(likePattern, likePattern, likePattern, ...scopeParams, limit);
    matchedRows = rows.filter((row) => !isDocumentKeyExcluded(row.document_key, excludedDocumentKeys));
  }

  return matchedRows.slice(0, limit).map((row) => ({
    documentKey: row.document_key,
    sourceType: row.source_type,
    ...mapOutlineNodeRow(row),
    score: Number(row.rank) || 0,
  }));
}

module.exports = {
  BRIDGE_MIN_RANK_WEIGHT,
  DEFAULT_MAX_AUTO_MERGE_TOKENS,
  DEFAULT_MAX_SIMILARITY_CANDIDATES,
  DEFAULT_MAX_XREF_ITEMS,
  DEFAULT_MAX_XREF_TOKENS,
  DEFAULT_MUTUAL_MIN_SIMILARITY,
  DEFAULT_MUTUAL_NEIGHBORS,
  DEFAULT_RRF_POOL_MAX,
  DEFAULT_RRF_POOL_MIN,
  DOCUMENT_GEOMETRY_VERSION,
  MAX_SIMILARITY_CANDIDATES,
  MAX_SIMILARITY_EDGE_LIMIT,
  VECTOR_NORM_EPSILON,
  buildDocumentGeometry,
  computeRrfCandidatePoolLimit,
  createRerankConfigResolver,
  executeRerankCandidatesAsync,
  expandPostRerankContext,
  finalizeRerankRetrievalResults,
  getChunkContext,
  getDocumentGeometryCacheStats,
  getDocumentOutlineTree,
  getDocumentOverviewOutlinePreview,
  getDocumentStructureMeta,
  prepareRerankRetrievalCandidates,
  readDocumentPages,
  readDocumentSection,
  listDocumentSimilarities,
  listMutualKnnEdges,
  normalizeVector,
  resetDocumentGeometryCache,
  resolveAdaptiveGeometryComponents,
  resolveScopedDocumentKeys,
  retrieveDocumentChunks,
  retrieveDocumentChunksWithRerank,
  retrieveKeywordChunks,
  retrieveNoteVectors,
  retrieveVectorChunks,
  searchFts,
  searchNodeSummaries,
};
