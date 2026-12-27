const { cleanString, toError } = require('../utils.cjs');
const { comparablePath } = require('../../shared/pathUtils.cjs');
const { paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const {
  buildFtsMatchQuery,
  computeQueryTermCoverage,
  dedupeCrossSourceByPage,
  applyPerPaperDiversityQuota,
} = require('../../../src/shared/ragQueryUtils.cjs');
const {
  assembleNeighborSnippets,
  getTableColumns,
  ragResultKey,
  rrfFuse,
  searchFtsChunks,
  searchExactSignalChunks,
  mergeRankedRows,
  searchVectorChunks,
} = require('../../shared/ragSearch.cjs');
const {
  getVectorTableSchemaInfo,
  hasVectorTable,
  quantizeFloat32ToInt8,
} = require('./schema.cjs');
const {
  decodeEmbeddingValue,
  getStatus,
  normalizeBoundedString,
  normalizeDocumentKey,
  normalizeNonNegativeInteger,
  normalizeRequiredString,
  normalizeSourceType,
  parseStoredSectionPath,
  toFloat32Array,
  validateEmbedding,
} = require('./indexing.cjs');

const MAX_RAG_RETRIEVAL_TOP_K = 100;
const MAX_CONTEXT_NEIGHBORS = 8;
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

function retrieveVectorChunks(db, { documentKey, documentKeys, sourceType, queryEmbedding, dimension, limit, modelKey, sourceSignature, excludedDocumentKeys }) {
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
  });
}

function searchFts(db, { documentKey, documentKeys, sourceType, queryText, dimension, limit, modelKey, sourceSignature, excludedDocumentKeys }, ftsAvailable) {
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
  });

  if (!ftsAvailable) {
    return exactRows.length > 0
      ? { status: 'unavailable', rows: exactRows, ftsRows: [], exactRows }
      : { rows: [], ftsRows: [], exactRows: [], status: 'unavailable' };
  }

  const matchQuery = buildFtsMatchQuery(queryText);

  if (!matchQuery) {
    return exactRows.length > 0
      ? { status: 'searched', rows: exactRows, ftsRows: [], exactRows }
      : { rows: [], ftsRows: [], exactRows: [], status: 'not-queried' };
  }

  const result = searchFtsChunks(db, {
    matchQuery,
    documentKey,
    documentKeys,
    sourceType,
    limit,
    excludedDocumentKeys,
    readyMode: 'index',
    dimension,
    modelKey,
    sourceSignature,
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

function emptyScopedRetrievalResult(request, scope, sourceType) {
  if (request?.includeDiagnostics !== true) {
    return [];
  }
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
    ...(indexCoverage ? { indexCoverage } : {}),
  };
}

function retrieveKeywordChunks(db, request, ftsAvailable) {
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  const sourceType = request?.sourceType ? normalizeSourceType(request.sourceType) : null;
  const topK = Math.min(MAX_RAG_RETRIEVAL_TOP_K, Math.max(1, normalizeNonNegativeInteger(request?.topK, 6)));
  const scope = resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType);
  if (scope.isEmpty) return emptyScopedRetrievalResult(request, scope, sourceType);
  const { documentKey, documentKeys } = scope;
  const queryText = normalizeBoundedString(request?.queryText, 'RAG queryText', { maxLength: 2000 });
  const fts = searchFts(db, {
    documentKey, documentKeys, sourceType, queryText,
    dimension: null,
    modelKey: cleanString(request?.embeddingModelKey || request?.modelKey) || null,
    sourceSignature: cleanString(request?.sourceSignature) || null,
    excludedDocumentKeys,
    limit: Math.min(MAX_RAG_RETRIEVAL_TOP_K, topK * 4),
  }, ftsAvailable);
  const ftsKeys = new Set(fts.ftsRows.map(ragResultKey));
  const exactKeys = new Set(fts.exactRows.map(ragResultKey));
  // RAG-09: `searchFtsChunks` and `searchExactSignalChunks` now project chunk_index
  // and section_path in a single query, eliminating per-row N+1 metadata lookups.
  const candidates = fts.rows
    .filter((row) => row.sourceType !== 'note' && !excludedDocumentKeys.has(row.documentKey))
    .map((row) => ({
      ...row,
      chunkIndex: row.chunkIndex,
      sectionPath: Array.isArray(row.sectionPath)
        ? row.sectionPath
        : parseStoredSectionPath(row.sectionPath),
      channels: [
        ...(ftsKeys.has(ragResultKey(row)) ? ['fts'] : []),
        ...(exactKeys.has(ragResultKey(row)) || row.exactMatched ? ['exact'] : []),
      ],
      termCoverage: computeQueryTermCoverage(row.text, queryText),
    }));
  /** @type {Array<Record<string, any>>} */
  const results = applyPerPaperDiversityQuota(dedupeCrossSourceByPage(candidates), topK);
  if (request?.includeNeighborSnippets === true) {
    const snippets = assembleNeighborSnippets(db, results);
    for (const row of results) {
      const snippet = snippets.get(ragResultKey(row));
      if (snippet && snippet !== row.text) row.snippet = snippet;
    }
  }
  if (request?.includeDiagnostics === true) {
    let indexCoverage;
    if (request?.includeIndexCoverage === true && scope.coverageKeys && sourceType !== 'note') {
      const keys = scope.coverageKeys;
      const eligible = scope.documentKeys ?? [];
      const hasLexicalReadyCol = getTableColumns(db, 'rag_indexes').has('lexical_ready_at');
      const readyClause = hasLexicalReadyCol
        ? "(status = 'ready' OR lexical_ready_at IS NOT NULL)"
        : "status = 'ready'";
      const conditions = [readyClause, "source_type IN ('mineru-markdown', 'pdf-text')",
        'document_key IN (SELECT value FROM json_each(?))'];
      const args = [JSON.stringify(eligible)];
      for (const [column, value] of [
        ['source_type', sourceType],
        ['embedding_model_key', cleanString(request?.embeddingModelKey || request?.modelKey)],
        ['source_signature', cleanString(request?.sourceSignature)],
      ]) {
        if (value) { conditions.push(`${column} = ?`); args.push(value); }
      }
      const ready = Number(db.prepare(`SELECT COUNT(DISTINCT document_key) AS count
        FROM rag_indexes WHERE ${conditions.join(' AND ')}`).get(...args).count);
      indexCoverage = { total: keys.length, excluded: keys.length - eligible.length, ready, unavailable: eligible.length - ready };
    }
    return { results, ftsStatus: fts.status, ftsHitCount: fts.rows.length, ...(indexCoverage ? { indexCoverage } : {}) };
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

function retrieveDocumentChunks(db, request, ftsAvailable) {
  if (request?.mode === 'keyword') return retrieveKeywordChunks(db, request, ftsAvailable);
  const sourceType = request?.sourceType ? normalizeSourceType(request.sourceType) : null;
  const modelKey = cleanString(request?.embeddingModelKey) || null;
  const sourceSignature = cleanString(request?.sourceSignature) || null;
  const excludedDocumentKeys = expandExcludedDocumentKeys(request?.excludedDocumentKeys);
  const scope = resolveScopedDocumentKeys(request, excludedDocumentKeys, sourceType);
  if (scope.isEmpty) return emptyScopedRetrievalResult(request, scope, sourceType);
  const { documentKey, documentKeys } = scope;
  const topK = Math.min(
    MAX_RAG_RETRIEVAL_TOP_K,
    Math.max(1, normalizeNonNegativeInteger(request?.topK, 6)),
  );
  const queryText = normalizeBoundedString(request?.queryText, 'RAG queryText', { maxLength: 2000 });
  const rawQueryEmbedding = request?.queryEmbedding;
  const hasQueryEmbedding = Array.isArray(rawQueryEmbedding) && rawQueryEmbedding.length > 0;
  if (!hasQueryEmbedding && rawQueryEmbedding !== undefined && rawQueryEmbedding !== null && !Array.isArray(rawQueryEmbedding)) {
    validateEmbedding(rawQueryEmbedding);
  }
  const dimension = hasQueryEmbedding ? validateEmbedding(rawQueryEmbedding) : null;
  const candidateLimit = Math.min(MAX_RAG_RETRIEVAL_TOP_K, Math.max(topK, topK * 2));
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
  }, ftsAvailable);

  const vectorKeys = new Set(vectorRows.map(ragResultKey));
  const ftsOnlyKeys = new Set((fts.ftsRows ?? []).map(ragResultKey));
  const exactKeys = new Set((fts.exactRows ?? []).map(ragResultKey));
  const attachChannels = (row) => {
    const key = ragResultKey(row);
    const channels = [];
    if (vectorKeys.has(key)) channels.push('vector');
    if (ftsOnlyKeys.has(key)) channels.push('fts');
    if (exactKeys.has(key) || row.exactMatched) channels.push('exact');
    return channels.length > 0 ? { ...row, channels } : row;
  };
  const mergedCandidates = (fts.rows.length === 0
    ? vectorRows.map((row) => {
      const termCoverage = queryText ? computeQueryTermCoverage(row.text, queryText) : null;
      return attachChannels(termCoverage !== null ? { ...row, termCoverage } : row);
    })
    : rrfFuse(vectorRows, fts.rows, { queryText }).map(attachChannels));

  // RAG-02: Deduplicate same-page cross-source twins BEFORE truncating to topK
  // so legacy pdf-text chunks never crowd out distinct pages or papers.
  const rawResults = dedupeCrossSourceByPage(mergedCandidates, topK);

  const snippets = request?.includeNeighborSnippets === true && rawResults.length > 0
    ? assembleNeighborSnippets(db, rawResults)
    : null;

  const results = rawResults.map((row) => {
    const key = ragResultKey(row);
    const snippet = snippets ? snippets.get(key) : undefined;
    return {
      ...row,
      ...(snippet && snippet !== row.text ? { snippet } : {}),
    };
  });
  if (request?.includeDiagnostics === true) {
    let indexCoverage;
    if (request?.includeIndexCoverage === true && scope.coverageKeys && sourceType !== 'note') {
      const keys = scope.coverageKeys;
      const eligible = scope.documentKeys ?? [];
      const hasLexicalReadyCol = getTableColumns(db, 'rag_indexes').has('lexical_ready_at');
      const readyClause = hasLexicalReadyCol
        ? "(status = 'ready' OR lexical_ready_at IS NOT NULL)"
        : "status = 'ready'";
      const clauses = [readyClause, "source_type IN ('mineru-markdown', 'pdf-text')", 'document_key IN (SELECT value FROM json_each(?))'];
      /** @type {any[]} */
      const args = [JSON.stringify(eligible)];
      if (dimension !== null) {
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
      const ready = db.prepare(`SELECT COUNT(DISTINCT document_key) AS count FROM rag_indexes WHERE ${clauses.join(' AND ')}`).get(...args).count;
      indexCoverage = { total: keys.length, excluded: keys.length - eligible.length, ready: Number(ready), unavailable: eligible.length - Number(ready) };
    }
    return { results, ftsStatus: fts.status, ftsHitCount: fts.rows.length, ...(indexCoverage ? { indexCoverage } : {}) };
  }
  return results;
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

module.exports = {
  BRIDGE_MIN_RANK_WEIGHT,
  DEFAULT_MAX_SIMILARITY_CANDIDATES,
  DEFAULT_MUTUAL_MIN_SIMILARITY,
  DEFAULT_MUTUAL_NEIGHBORS,
  DOCUMENT_GEOMETRY_VERSION,
  MAX_SIMILARITY_CANDIDATES,
  MAX_SIMILARITY_EDGE_LIMIT,
  VECTOR_NORM_EPSILON,
  buildDocumentGeometry,
  getChunkContext,
  getDocumentGeometryCacheStats,
  readDocumentPages,
  listDocumentSimilarities,
  listMutualKnnEdges,
  normalizeVector,
  resetDocumentGeometryCache,
  resolveAdaptiveGeometryComponents,
  resolveScopedDocumentKeys,
  retrieveDocumentChunks,
  retrieveKeywordChunks,
  retrieveNoteVectors,
  retrieveVectorChunks,
  searchFts,
};
