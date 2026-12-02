const { fuseNotes, noteSignature } = require('./noteSearch.cjs');
const { noteModelKey } = require('./noteEmbedding.cjs');

const MAX_SIGNATURE_CACHE_ENTRIES = 8000;
const signatureCache = new Map();

function rowNote(row) {
  let contentJson = null;
  try { contentJson = row.content_json ? JSON.parse(row.content_json) : null; }
  catch { /* Historical malformed JSON retains the plain-text fallback. */ }
  return {
    id: row.id, title: row.title, content: row.content, contentText: row.content_text,
    contentJson,
  };
}

function sameRawNoteSnapshot(left, right) {
  return (
    left.updated_at === right.updated_at &&
    left.title === right.title &&
    left.content === right.content &&
    left.content_text === right.content_text &&
    left.content_json === right.content_json
  );
}

/**
 * 复用已存签名或按 (id, updated_at, 内容字段) 缓存签名，消除每次搜索全库重复 SHA-256。
 */
function cachedNoteSignature(row, computeSignature = noteSignature) {
  if (!row || !row.id) return '';
  if (typeof row.content_hash === 'string' && row.content_hash.trim()) {
    return row.content_hash.trim();
  }
  if (typeof row.signature === 'string' && row.signature.trim()) {
    return row.signature.trim();
  }

  const cached = signatureCache.get(row.id);
  if (cached && sameRawNoteSnapshot(cached, row)) {
    return cached.signature;
  }

  const signature = computeSignature(rowNote(row));
  if (signatureCache.size >= MAX_SIGNATURE_CACHE_ENTRIES) {
    const oldestKey = signatureCache.keys().next().value;
    if (oldestKey !== undefined) signatureCache.delete(oldestKey);
  }
  signatureCache.set(row.id, {
    updated_at: row.updated_at,
    title: row.title,
    content: row.content,
    content_text: row.content_text,
    content_json: row.content_json,
    signature,
  });
  return signature;
}

function clearNoteSignatureCache() {
  signatureCache.clear();
}

async function hybridNotes({ query, limit, keyword, eligible, embedding, embed, retrieve, computeSignature = noteSignature }) {
  const getSig = (row) => cachedNoteSignature(row, computeSignature);
  const currentKeywords = (latestById = null) => {
    const current = latestById ?? new Map(eligible().map((row) => [row.id, row]));
    return keyword.rows
      .filter((row) => {
        const latest = current.get(row.id);
        if (!latest) return false;
        return sameRawNoteSnapshot(row, latest) || getSig(row) === getSig(latest);
      })
      .map((row) => current.get(row.id));
  };
  const fallback = (warning) => ({
    notes: currentKeywords().slice(0, limit).map((row) => ({ ...row, channels: [keyword.channel] })),
    retrievalMode: 'keyword', warning,
  });
  if (!embedding) return {
    notes: keyword.rows.slice(0, limit).map((row) => ({ ...row, channels: [keyword.channel] })),
    retrievalMode: 'keyword', warning: 'Embedding 未在 PaperQuay 中配置，已降级为关键词检索。',
  };
  try {
    const queryEmbedding = await embed(query, embedding);
    if (!Array.isArray(queryEmbedding) || !queryEmbedding.length || queryEmbedding.some((value) => !Number.isFinite(value))) {
      throw new Error('Embedding service returned an invalid query vector');
    }
    const preRows = eligible();
    const preById = new Map();
    const documents = preRows.map((row) => {
      const signature = getSig(row);
      preById.set(row.id, { row, signature });
      return { id: row.id, signature };
    });
    const vectors = await retrieve({ queryEmbedding, modelKey: noteModelKey(embedding), documents, limit: 100 });
    if (!vectors.length) return fallback('笔记库没有与当前模型及正文版本匹配的向量结果，已降级为关键词检索。');

    const postRows = eligible();
    const postById = new Map(postRows.map((row) => [row.id, row]));
    const validById = new Map();
    for (const row of postRows) {
      const before = preById.get(row.id);
      if (!before) continue;
      // 优先比较时间戳与原文快照，无变化直接复用，无需二次 SHA-256。
      if (sameRawNoteSnapshot(before.row, row) || before.signature === getSig(row)) {
        validById.set(row.id, row);
      }
    }

    const seen = new Set();
    const vectorNotes = vectors
      .filter((row) => validById.has(row.id) && !seen.has(row.id) && seen.add(row.id))
      .map((row) => ({ ...validById.get(row.id), score: row.score }));
    return {
      notes: fuseNotes(vectorNotes, currentKeywords(postById), keyword.channel, limit),
      retrievalMode: 'hybrid', embeddingModel: embedding.model,
    };
  } catch (error) {
    return fallback(`向量检索失败，已降级为关键词检索：${error.message}`);
  }
}

module.exports = { hybridNotes, rowNote, cachedNoteSignature, clearNoteSignatureCache };
