const MAX_NOTE_KNN_LIMIT = 512;
const MIN_NOTE_KNN_LIMIT = 64;

/**
 * 单次分区 `vec0 MATCH` 批量检索笔记向量，消除逐篇 N+1 KNN 查询：
 * 1. 一次查询 `rag_indexes` 预筛状态为 ready、模型与正文签名均匹配的笔记分区；
 * 2. 仅执行 1 次分区限定 `vec0 MATCH` 获取候选 `(rowid, document_key, distance)`；
 * 3. 按笔记聚合最优分片后，一次性回表 `rag_chunks` 读取 `chunk_id`。
 */
function retrieveNoteVectors(db, { queryEmbedding, modelKey, documents, limit = 100 }) {
  const dimension = queryEmbedding.length;
  if (!Number.isSafeInteger(dimension) || dimension < 1 || dimension > 32768) {
    throw new Error('Invalid embedding dimension');
  }
  if (!Array.isArray(documents) || documents.length === 0) {
    return [];
  }

  const table = `rag_vec_${dimension}`;
  if (!db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)) {
    return [];
  }

  const safeLimit = Math.max(1, Math.min(500, Math.round(Number(limit)) || 100));
  const expectedByDocKey = new Map();
  for (const document of documents) {
    if (!document || !document.id) continue;
    expectedByDocKey.set(`note:${document.id}`, {
      id: document.id,
      signature: document.signature,
    });
  }
  if (expectedByDocKey.size === 0) {
    return [];
  }

  // 1. 一次性校验哪些笔记分区就绪且模型/签名完全匹配。
  const candidateDocKeys = [...expectedByDocKey.keys()];
  const indexRows = db.prepare(`
    SELECT document_key AS documentKey, source_signature AS sourceSignature
    FROM rag_indexes
    WHERE source_type = 'note'
      AND status = 'ready'
      AND embedding_model_key = ?
      AND embedding_dimension = ?
      AND document_key IN (SELECT value FROM json_each(?))
  `).all(modelKey, dimension, JSON.stringify(candidateDocKeys));

  const readyDocKeys = [];
  for (const row of indexRows) {
    const expected = expectedByDocKey.get(row.documentKey);
    if (expected && row.sourceSignature === expected.signature) {
      readyDocKeys.push(row.documentKey);
    }
  }
  if (readyDocKeys.length === 0) {
    return [];
  }

  // 2. 单次分区 vec0 MATCH 批量 KNN（受控过采样，兼容单篇多 chunk）。
  const knnLimit = Math.min(MAX_NOTE_KNN_LIMIT, Math.max(safeLimit * 4, MIN_NOTE_KNN_LIMIT));
  const vector = new Float32Array(queryEmbedding);
  const vecRows = db.prepare(`
    SELECT v.rowid AS rowId, v.document_key AS documentKey, v.distance
    FROM ${table} v
    WHERE v.embedding MATCH ?
      AND k = ?
      AND v.source_type = 'note'
      AND v.document_key IN (SELECT value FROM json_each(?))
    ORDER BY v.distance
  `).all(vector, knnLimit, JSON.stringify(readyDocKeys));

  if (vecRows.length === 0) {
    return [];
  }

  // 每篇笔记仅保留距离最近的最优分片。
  const bestByDocKey = new Map();
  for (const row of vecRows) {
    const docKey = row.documentKey;
    const distance = Number(row.distance);
    const existing = bestByDocKey.get(docKey);
    if (!existing || distance < existing.score) {
      bestByDocKey.set(docKey, {
        rowId: Number(row.rowId),
        documentKey: docKey,
        score: distance,
      });
    }
  }

  const bestEntries = [...bestByDocKey.values()]
    .map((entry) => ({
      ...entry,
      id: expectedByDocKey.get(entry.documentKey)?.id ?? '',
    }))
    .filter((entry) => entry.id)
    .sort((left, right) => left.score - right.score || left.id.localeCompare(right.id))
    .slice(0, safeLimit);

  if (bestEntries.length === 0) {
    return [];
  }

  // 3. 仅对入围笔记的最优 rowid 回表读取 chunk_id。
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

module.exports = { retrieveNoteVectors };
