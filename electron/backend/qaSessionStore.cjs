'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, withTransaction } = require('./nodeSqlite.cjs');
const {
  buildFtsMatchQuery,
  extractShortCoreTerms,
  tokenizeMixedLanguageText,
} = require('../../src/shared/ragQueryUtils.cjs');
const { paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');

/** @typedef {'paper' | 'global'} QaSessionScopeType */
/** @typedef {'current' | 'selected' | 'library'} QaRagScopeMode */

const VALID_SCOPE_TYPES = new Set(['paper', 'global']);
const VALID_RAG_SCOPE_MODES = new Set(['current', 'selected', 'library']);
const VALID_ROLES = new Set(['user', 'assistant']);
const VALID_RENDER_MODES = new Set(['markdown', 'html']);
const CJK_ONLY_TERM_RE = /^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+$/;

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function toTimestamp(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : fallback;
}

/**
 * @param {unknown} value
 * @param {any} fallback
 * @returns {any}
 */
function parseJsonSafe(value, fallback = null) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeSqlLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {boolean}
 */
function tableExists(db, tableName) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

/**
 * @param {any} db
 * @param {string} tableName
 * @param {string} columnName
 * @param {string} definition
 */
function ensureColumn(db, tableName, columnName, definition) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (columns.some((/** @type {{ name: string }} */ col) => col.name === columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
}

/**
 * 初始化 `qa_sessions`、`qa_messages` 表、索引与 `qa_search_fts` 全文索引。
 * 可在已有主库上安全重复调用；绝不使用 `INSERT OR REPLACE`。
 *
 * @param {any} db
 */
function ensureQaSessionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS qa_sessions (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL DEFAULT 'paper' CHECK (scope_type IN ('paper', 'global')),
      workspace_id TEXT,
      title TEXT NOT NULL,
      rag_scope_mode TEXT NOT NULL DEFAULT 'current' CHECK (rag_scope_mode IN ('current', 'selected', 'library')),
      scope_paper_ids_json TEXT NOT NULL DEFAULT '[]',
      preset_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qa_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      thinking TEXT,
      thinking_duration_ms INTEGER,
      model_id TEXT,
      model_label TEXT,
      render_mode TEXT,
      qa_context_json TEXT,
      retrieval_trace_json TEXT,
      citations_json TEXT,
      attachments_meta_json TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES qa_sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_qa_sessions_scope_workspace_updated
      ON qa_sessions(scope_type, workspace_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_qa_sessions_updated
      ON qa_sessions(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_qa_messages_session_seq
      ON qa_messages(session_id, seq ASC, created_at ASC);
  `);

  ensureColumn(db, 'qa_sessions', 'scope_type', "TEXT NOT NULL DEFAULT 'paper'");
  ensureColumn(db, 'qa_sessions', 'workspace_id', 'TEXT');
  ensureColumn(db, 'qa_sessions', 'rag_scope_mode', "TEXT NOT NULL DEFAULT 'current'");
  ensureColumn(db, 'qa_sessions', 'scope_paper_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'qa_sessions', 'preset_id', 'TEXT');
  ensureColumn(db, 'qa_messages', 'thinking', 'TEXT');
  ensureColumn(db, 'qa_messages', 'thinking_duration_ms', 'INTEGER');
  ensureColumn(db, 'qa_messages', 'model_id', 'TEXT');
  ensureColumn(db, 'qa_messages', 'model_label', 'TEXT');
  ensureColumn(db, 'qa_messages', 'render_mode', 'TEXT');
  ensureColumn(db, 'qa_messages', 'qa_context_json', 'TEXT');
  ensureColumn(db, 'qa_messages', 'retrieval_trace_json', 'TEXT');
  ensureColumn(db, 'qa_messages', 'skill_meta_json', 'TEXT');
  ensureColumn(db, 'qa_messages', 'citations_json', 'TEXT');
  ensureColumn(db, 'qa_messages', 'attachments_meta_json', 'TEXT');

  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS qa_search_fts USING fts5(
        session_id UNINDEXED,
        message_id UNINDEXED,
        title,
        content,
        tokenize = 'trigram'
      );
    `);
    rebuildQaSearchFtsIfStale(db);
  } catch (error) {
    console.warn('[qa-sessions] FTS5 index unavailable; falling back to LIKE search.', error);
  }
}

/**
 * 若 `qa_sessions` 非空但 `qa_search_fts` 为空或行数失同步，自动回填全文索引。
 *
 * @param {any} db
 */
function rebuildQaSearchFtsIfStale(db) {
  if (!tableExists(db, 'qa_search_fts')) return;
  const sessionCount = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_sessions').get()?.n) || 0;
  const messageCount = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_messages').get()?.n) || 0;
  const expectedRows = sessionCount + messageCount;
  const ftsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_search_fts').get()?.n) || 0;

  if (expectedRows === 0 && ftsCount === 0) return;
  if (ftsCount === expectedRows) return;

  withTransaction(db, () => {
    db.prepare('DELETE FROM qa_search_fts').run();
    const insertFts = db.prepare(
      'INSERT INTO qa_search_fts (session_id, message_id, title, content) VALUES (?, ?, ?, ?)',
    );
    const sessions = db.prepare('SELECT id, title FROM qa_sessions').all();
    for (const row of sessions) {
      insertFts.run(row.id, '', String(row.title ?? ''), '');
    }
    const messages = db.prepare('SELECT id, session_id, content FROM qa_messages ORDER BY session_id, seq ASC').all();
    for (const msg of messages) {
      // 消息行仅索引 content，避免标题词误命中消息行导致 matchedIn/matchedSnippet 失真。
      insertFts.run(msg.session_id, msg.id, '', String(msg.content ?? ''));
    }
  });
}

/**
 * 同步单个会话在 `qa_search_fts` 中的索引行（仅删/插 FTS 虚拟表，不触碰主表外键）。
 *
 * @param {any} db
 * @param {string} sessionId
 */
function syncSessionFts(db, sessionId) {
  if (!tableExists(db, 'qa_search_fts')) return;
  db.prepare('DELETE FROM qa_search_fts WHERE session_id = ?').run(sessionId);
  const session = db.prepare('SELECT id, title FROM qa_sessions WHERE id = ?').get(sessionId);
  if (!session) return;

  const insertFts = db.prepare(
    'INSERT INTO qa_search_fts (session_id, message_id, title, content) VALUES (?, ?, ?, ?)',
  );
  insertFts.run(session.id, '', String(session.title ?? ''), '');

  const messages = db.prepare(
    'SELECT id, content FROM qa_messages WHERE session_id = ? ORDER BY seq ASC, created_at ASC',
  ).all(sessionId);
  for (const msg of messages) {
    insertFts.run(session.id, msg.id, '', String(msg.content ?? ''));
  }
}

/**
 * 剥离附件大体积内联字段（dataUrl / textContent），仅持久化元信息。
 *
 * @param {unknown} attachments
 * @returns {Array<Record<string, unknown>> | undefined}
 */
function sanitizeAttachmentsMeta(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  /** @type {Array<Record<string, unknown>>} */
  const sanitized = [];
  for (const item of attachments) {
    if (!item || typeof item !== 'object') continue;
    const raw = /** @type {Record<string, unknown>} */ (item);
    const id = cleanString(raw.id);
    const name = cleanString(raw.name);
    if (!id && !name) continue;
    /** @type {Record<string, unknown>} */
    const next = {
      id: id || `att-${sanitized.length}`,
      kind: raw.kind === 'image' || raw.kind === 'screenshot' ? raw.kind : 'file',
      name: name || 'attachment',
      mimeType: cleanString(raw.mimeType) || 'application/octet-stream',
      size: Number.isFinite(Number(raw.size)) ? Math.max(0, Math.round(Number(raw.size))) : 0,
    };
    const filePath = cleanString(raw.filePath);
    if (filePath) next.filePath = filePath;
    const summary = cleanString(raw.summary);
    if (summary) next.summary = summary;
    sanitized.push(next);
  }
  return sanitized.length > 0 ? sanitized : undefined;
}

/**
 * @param {any} input
 * @param {number} seq
 * @param {number} fallbackTimestamp
 */
function normalizeMessageInput(input, seq, fallbackTimestamp) {
  if (!input || typeof input !== 'object') return null;
  const id = cleanString(input.id);
  const role = VALID_ROLES.has(input.role) ? input.role : null;
  if (!id || !role) return null;

  const content = typeof input.content === 'string' ? input.content : '';
  const thinking = typeof input.thinking === 'string' && input.thinking.trim()
    ? input.thinking
    : null;
  const rawDuration = input.thinkingDurationMs ?? input.thinking_duration_ms;
  const thinkingDurationMs =
    thinking && Number.isFinite(Number(rawDuration)) && Number(rawDuration) >= 0
      ? Math.round(Number(rawDuration))
      : null;
  const modelId = cleanString(input.modelId ?? input.model_id) || null;
  const modelLabel = cleanString(input.modelLabel ?? input.model_label) || null;
  const rawRenderMode = cleanString(input.renderMode ?? input.render_mode);
  const renderMode = VALID_RENDER_MODES.has(rawRenderMode) ? rawRenderMode : null;
  const qaContext = input.qaContext && typeof input.qaContext === 'object' ? input.qaContext : null;
  const retrievalTrace = input.retrievalTrace && typeof input.retrievalTrace === 'object' ? input.retrievalTrace : null;
  const citations = Array.isArray(input.citations) && input.citations.length > 0 ? input.citations : null;
  const attachmentsMeta = sanitizeAttachmentsMeta(input.attachments);
  const createdAt = toTimestamp(input.createdAt ?? input.created_at, fallbackTimestamp);

  return {
    id,
    seq: Number.isInteger(input.seq) && input.seq >= 0 ? input.seq : seq,
    role,
    content,
    thinking,
    thinkingDurationMs,
    modelId,
    modelLabel,
    renderMode,
    qaContextJson: qaContext ? JSON.stringify(qaContext) : null,
    retrievalTraceJson: retrievalTrace ? JSON.stringify(retrievalTrace) : null,
    skillMetaJson: input.researchSkill || input.locatorState || input.evidenceAudit
      ? JSON.stringify({ researchSkill: input.researchSkill, locatorState: input.locatorState, evidenceAudit: input.evidenceAudit }) : null,
    citationsJson: citations ? JSON.stringify(citations) : null,
    attachmentsMetaJson: attachmentsMeta ? JSON.stringify(attachmentsMeta) : null,
    createdAt,
  };
}

/**
 * @param {any[]} messages
 * @returns {string}
 */
function deriveSessionTitle(messages) {
  const firstUser = messages.find((msg) => msg.role === 'user' && cleanString(msg.content));
  if (!firstUser) return 'New chat';
  const compact = String(firstUser.content).replace(/\s+/g, ' ').trim();
  return compact.length > 36 ? `${compact.slice(0, 36)}…` : compact;
}

/**
 * @param {any} input
 */
function normalizeSessionInput(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('QA session payload must be an object');
  }
  const id = cleanString(input.id);
  if (!id) {
    throw new Error('QA session id is required');
  }

  const now = Date.now();
  const hasMessages = Array.isArray(input.messages);
  const normalizedMessages = hasMessages
    ? input.messages
      .map((/** @type {any} */ msg, /** @type {number} */ idx) => normalizeMessageInput(msg, idx, now))
      .filter(Boolean)
    : undefined;

  const rawWorkspaceId = cleanString(input.workspaceId ?? input.workspace_id);
  const rawScopeType = cleanString(input.scopeType ?? input.scope_type);
  /** @type {QaSessionScopeType} */
  let scopeType;
  if (VALID_SCOPE_TYPES.has(rawScopeType)) {
    scopeType = /** @type {QaSessionScopeType} */ (rawScopeType);
  } else if (!rawWorkspaceId || rawWorkspaceId === 'global') {
    scopeType = 'global';
  } else {
    scopeType = 'paper';
  }

  /** @type {string | null} */
  const workspaceId = scopeType === 'global' ? null : (rawWorkspaceId || null);
  if (scopeType === 'paper' && !workspaceId) {
    scopeType = 'global';
  }

  const rawRagScopeMode = cleanString(input.ragScopeMode ?? input.rag_scope_mode);
  /** @type {QaRagScopeMode} */
  const ragScopeMode = VALID_RAG_SCOPE_MODES.has(rawRagScopeMode)
    ? /** @type {QaRagScopeMode} */ (rawRagScopeMode)
    : 'current';

  const rawPaperIds = Array.isArray(input.ragScopePaperIds)
    ? input.ragScopePaperIds
    : Array.isArray(input.scopePaperIds)
      ? input.scopePaperIds
      : [];
  const scopePaperIds = [...new Set(rawPaperIds.map(cleanString).filter(Boolean))];
  const hasPresetId =
    Object.prototype.hasOwnProperty.call(input, 'presetId')
    || Object.prototype.hasOwnProperty.call(input, 'preset_id');
  const rawPresetId = Object.prototype.hasOwnProperty.call(input, 'presetId')
    ? input.presetId
    : input.preset_id;
  const presetIdProvided = hasPresetId && rawPresetId !== undefined;
  const presetId = cleanString(rawPresetId) || null;

  const firstMessageTime = normalizedMessages?.[0]?.createdAt;
  const lastMessageTime = normalizedMessages?.[normalizedMessages.length - 1]?.createdAt;
  const createdAt = toTimestamp(input.createdAt ?? input.created_at, firstMessageTime || now);
  const updatedAt = toTimestamp(
    input.updatedAt ?? input.updated_at,
    lastMessageTime || createdAt,
  );
  const title = cleanString(input.title).slice(0, 200)
    || deriveSessionTitle(normalizedMessages ?? []);

  return {
    id,
    scopeType,
    workspaceId,
    title,
    ragScopeMode,
    scopePaperIds,
    scopePaperIdsJson: JSON.stringify(scopePaperIds),
    presetId,
    presetIdProvided,
    createdAt,
    updatedAt,
    messages: normalizedMessages,
  };
}

/**
 * @param {any} row
 */
function mapMessageRow(row) {
  const skillMeta = parseJsonSafe(row.skill_meta_json, null);
  const qaContext = parseJsonSafe(row.qa_context_json, undefined);
  const retrievalTrace = parseJsonSafe(row.retrieval_trace_json, undefined);
  const citations = parseJsonSafe(row.citations_json, undefined);
  const attachments = parseJsonSafe(row.attachments_meta_json, undefined);

  /** @type {Record<string, unknown>} */
  const message = {
    id: String(row.id),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: String(row.content ?? ''),
    createdAt: Number(row.created_at) || 0,
  };

  if (skillMeta && typeof skillMeta === 'object') {
    for (const key of ['researchSkill', 'locatorState', 'evidenceAudit']) {
      if (skillMeta[key] !== undefined) message[key] = skillMeta[key];
    }
  }
  if (typeof row.model_id === 'string' && row.model_id) message.modelId = row.model_id;
  if (typeof row.model_label === 'string' && row.model_label) message.modelLabel = row.model_label;
  if (row.render_mode === 'markdown' || row.render_mode === 'html') message.renderMode = row.render_mode;
  if (qaContext && typeof qaContext === 'object') message.qaContext = qaContext;
  if (retrievalTrace && typeof retrievalTrace === 'object') message.retrievalTrace = retrievalTrace;
  if (Array.isArray(citations) && citations.length > 0) message.citations = citations;
  if (Array.isArray(attachments) && attachments.length > 0) message.attachments = attachments;
  if (typeof row.thinking === 'string' && row.thinking) message.thinking = row.thinking;
  if (row.thinking_duration_ms !== null && row.thinking_duration_ms !== undefined && Number.isFinite(Number(row.thinking_duration_ms))) {
    message.thinkingDurationMs = Number(row.thinking_duration_ms);
  }
  return message;
}

/**
 * @param {any} row
 * @param {any[]} messages
 * @param {number} [messageCount]
 */
function mapSessionRow(row, messages, messageCount) {
  const rawPaperIds = parseJsonSafe(row.scope_paper_ids_json, []);
  const ragScopePaperIds = Array.isArray(rawPaperIds)
    ? rawPaperIds.filter((/** @type {unknown} */ item) => typeof item === 'string' && item.trim())
    : [];
  const count = Number.isFinite(Number(messageCount))
    ? Number(messageCount)
    : messages.length;

  return {
    id: String(row.id),
    scopeType: row.scope_type === 'global' ? 'global' : 'paper',
    workspaceId: row.scope_type === 'global' ? null : (typeof row.workspace_id === 'string' ? row.workspace_id : null),
    title: String(row.title ?? ''),
    ragScopeMode: VALID_RAG_SCOPE_MODES.has(row.rag_scope_mode) ? row.rag_scope_mode : 'current',
    ragScopePaperIds,
    presetId: typeof row.preset_id === 'string' && row.preset_id ? row.preset_id : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    messageCount: count,
    messages,
  };
}

/**
 * @param {any} db
 * @param {string[]} sessionIds
 * @returns {Map<string, any[]>}
 */
function loadMessagesBySessionIds(db, sessionIds) {
  /** @type {Map<string, any[]>} */
  const grouped = new Map();
  if (sessionIds.length === 0) return grouped;

  const placeholders = sessionIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT
      id,
      session_id,
      seq,
      role,
      content,
      thinking,
      thinking_duration_ms,
      model_id,
      model_label,
      render_mode,
      qa_context_json,
      retrieval_trace_json,
      skill_meta_json,
      citations_json,
      attachments_meta_json,
      created_at
    FROM qa_messages
    WHERE session_id IN (${placeholders})
    ORDER BY session_id ASC, seq ASC, created_at ASC, id ASC
  `).all(...sessionIds);

  for (const row of rows) {
    const list = grouped.get(row.session_id);
    const mapped = mapMessageRow(row);
    if (list) list.push(mapped);
    else grouped.set(row.session_id, [mapped]);
  }
  return grouped;
}

/**
 * @param {any} db
 * @param {string[]} sessionIds
 * @returns {Map<string, number>}
 */
function loadMessageCountsBySessionIds(db, sessionIds) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  if (sessionIds.length === 0) return counts;
  const placeholders = sessionIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT session_id, COUNT(*) AS n
    FROM qa_messages
    WHERE session_id IN (${placeholders})
    GROUP BY session_id
  `).all(...sessionIds);
  for (const row of rows) {
    counts.set(String(row.session_id), Number(row.n) || 0);
  }
  return counts;
}

/**
 * 合并已有消息与新导入消息并分配严格单调的 `seq`（0..N-1），
 * 保留时间顺序与同时间戳内的相对次序，避免以原始循环下标覆写造成 `seq` 碰撞或乱序。
 *
 * @param {Array<{ id: string, seq: number, createdAt: number }>} existingRows
 * @param {Array<{ id: string, createdAt: number }>} acceptedMessages
 * @returns {Map<string, number>}
 */
function computeMergedMessageSeqMap(existingRows, acceptedMessages) {
  /** @type {Map<string, number>} */
  const seqById = new Map();
  if (existingRows.length === 0) {
    for (let i = 0; i < acceptedMessages.length; i += 1) {
      seqById.set(acceptedMessages[i].id, i);
    }
    return seqById;
  }

  /** @type {Map<string, { id: string, existingSeq: number, existingOrder: number, createdAt: number }>} */
  const existingById = new Map();
  for (let i = 0; i < existingRows.length; i += 1) {
    const row = existingRows[i];
    existingById.set(row.id, {
      id: row.id,
      existingSeq: row.seq,
      existingOrder: i,
      createdAt: row.createdAt,
    });
  }

  const hasNewMessages = acceptedMessages.some((msg) => !existingById.has(msg.id));
  if (!hasNewMessages) {
    // 仅局部更新既有消息内容时，保持会话内原有 seq 不漂移。
    for (const row of existingRows) {
      seqById.set(row.id, row.seq);
    }
    return seqById;
  }

  /** @type {Map<string, number>} */
  const incomingOrderById = new Map();
  /** @type {Map<string, { id: string, createdAt: number }>} */
  const incomingById = new Map();
  for (let i = 0; i < acceptedMessages.length; i += 1) {
    const msg = acceptedMessages[i];
    incomingOrderById.set(msg.id, i);
    incomingById.set(msg.id, msg);
  }

  // 按 createdAt 分桶排序，桶内保持既有消息次序并将新消息插入其紧后锚点之前（无锚点则追加）。
  /** @type {Map<number, { existing: string[], incomingNew: string[] }>} */
  const buckets = new Map();
  /** @param {number} ts */
  const getBucket = (ts) => {
    let bucket = buckets.get(ts);
    if (!bucket) {
      bucket = { existing: [], incomingNew: [] };
      buckets.set(ts, bucket);
    }
    return bucket;
  };

  for (const row of existingRows) {
    const updated = incomingById.get(row.id);
    const ts = updated ? updated.createdAt : row.createdAt;
    getBucket(ts).existing.push(row.id);
  }
  for (const msg of acceptedMessages) {
    if (!existingById.has(msg.id)) {
      getBucket(msg.createdAt).incomingNew.push(msg.id);
    }
  }

  const sortedTimestamps = [...buckets.keys()].sort((a, b) => a - b);
  /** @type {string[]} */
  const mergedOrder = [];
  for (const ts of sortedTimestamps) {
    const bucket = buckets.get(ts);
    if (!bucket) continue;
    const ordered = [...bucket.existing];
    for (const newId of bucket.incomingNew) {
      const newIncomingPos = incomingOrderById.get(newId) ?? Number.MAX_SAFE_INTEGER;
      let insertAt = ordered.length;
      for (let idx = 0; idx < ordered.length; idx += 1) {
        const anchorIncomingPos = incomingOrderById.get(ordered[idx]);
        if (anchorIncomingPos !== undefined && anchorIncomingPos > newIncomingPos) {
          insertAt = idx;
          break;
        }
      }
      ordered.splice(insertAt, 0, newId);
    }
    mergedOrder.push(...ordered);
  }

  for (let i = 0; i < mergedOrder.length; i += 1) {
    seqById.set(mergedOrder[i], i);
  }
  return seqById;
}

/**
 * 在已有事务中执行单条会话及消息的严格 UPSERT（不使用 INSERT OR REPLACE）。
 *
 * @param {any} db
 * @param {ReturnType<typeof normalizeSessionInput>} normalized
 * @param {{ pruneRemovedMessages?: boolean }} [options]
 * @returns {{ acceptedMessageCount: number, skippedForeignMessageCount: number }}
 */
function upsertSessionInternal(db, normalized, options = {}) {
  const pruneRemovedMessages = options.pruneRemovedMessages !== false;

  db.prepare(`
    INSERT INTO qa_sessions (
      id,
      scope_type,
      workspace_id,
      title,
      rag_scope_mode,
      scope_paper_ids_json,
      preset_id,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      scope_type = excluded.scope_type,
      workspace_id = excluded.workspace_id,
      title = excluded.title,
      rag_scope_mode = excluded.rag_scope_mode,
      scope_paper_ids_json = excluded.scope_paper_ids_json,
      preset_id = CASE WHEN ? THEN excluded.preset_id ELSE qa_sessions.preset_id END,
      created_at = MIN(qa_sessions.created_at, excluded.created_at),
      updated_at = excluded.updated_at
  `).run(
    normalized.id,
    normalized.scopeType,
    normalized.workspaceId,
    normalized.title,
    normalized.ragScopeMode,
    normalized.scopePaperIdsJson,
    normalized.presetId,
    normalized.createdAt,
    normalized.updatedAt,
    normalized.presetIdProvided ? 1 : 0,
  );

  let acceptedMessageCount = 0;
  let skippedForeignMessageCount = 0;

  if (Array.isArray(normalized.messages)) {
    const incomingIds = [...new Set(normalized.messages.map((/** @type {any} */ msg) => msg.id))];
    /** @type {Set<string>} */
    const foreignIds = new Set();
    if (incomingIds.length > 0) {
      const idPlaceholders = incomingIds.map(() => '?').join(', ');
      const ownerRows = db.prepare(
        `SELECT id, session_id FROM qa_messages WHERE id IN (${idPlaceholders})`,
      ).all(...incomingIds);
      for (const ownerRow of ownerRows) {
        if (String(ownerRow.session_id) !== normalized.id) {
          foreignIds.add(String(ownerRow.id));
        }
      }
    }

    /** @type {any[]} */
    const acceptedMessages = [];
    /** @type {Set<string>} */
    const seenIncomingIds = new Set();
    for (const msg of normalized.messages) {
      if (!msg) continue;
      if (foreignIds.has(msg.id)) {
        skippedForeignMessageCount += 1;
        continue;
      }
      if (seenIncomingIds.has(msg.id)) continue;
      seenIncomingIds.add(msg.id);
      acceptedMessages.push(msg);
    }
    acceptedMessageCount = acceptedMessages.length;

    /** @type {Array<{ id: string, seq: number, createdAt: number }>} */
    const existingRows = pruneRemovedMessages
      ? []
      : db.prepare(`
          SELECT id, seq, created_at
          FROM qa_messages
          WHERE session_id = ?
          ORDER BY seq ASC, created_at ASC, id ASC
        `).all(normalized.id).map((/** @type {any} */ row) => ({
          id: String(row.id),
          seq: Number(row.seq) || 0,
          createdAt: Number(row.created_at) || 0,
        }));

    /** @type {Map<string, number>} */
    const seqById = pruneRemovedMessages
      ? new Map(acceptedMessages.map((msg, index) => [msg.id, index]))
      : computeMergedMessageSeqMap(existingRows, acceptedMessages);

    const upsertMessage = db.prepare(`
      INSERT INTO qa_messages (
        id,
        session_id,
        seq,
        role,
        content,
        thinking,
        thinking_duration_ms,
        model_id,
        model_label,
        render_mode,
        qa_context_json,
        retrieval_trace_json,
        skill_meta_json,
        citations_json,
        attachments_meta_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        seq = excluded.seq,
        role = excluded.role,
        content = excluded.content,
        thinking = excluded.thinking,
        thinking_duration_ms = excluded.thinking_duration_ms,
        model_id = excluded.model_id,
        model_label = excluded.model_label,
        render_mode = excluded.render_mode,
        qa_context_json = excluded.qa_context_json,
        retrieval_trace_json = excluded.retrieval_trace_json,
        skill_meta_json = excluded.skill_meta_json,
        citations_json = excluded.citations_json,
        attachments_meta_json = excluded.attachments_meta_json,
        created_at = excluded.created_at
      WHERE qa_messages.session_id = excluded.session_id
    `);

    for (let index = 0; index < acceptedMessages.length; index += 1) {
      const msg = acceptedMessages[index];
      const nextSeq = seqById.get(msg.id) ?? index;
      upsertMessage.run(
        msg.id,
        normalized.id,
        nextSeq,
        msg.role,
        msg.content,
        msg.thinking,
        msg.thinkingDurationMs,
        msg.modelId,
        msg.modelLabel,
        msg.renderMode,
        msg.qaContextJson,
        msg.retrievalTraceJson,
        msg.skillMetaJson,
        msg.citationsJson,
        msg.attachmentsMetaJson,
        msg.createdAt,
      );
    }

    if (!pruneRemovedMessages && existingRows.length > 0) {
      const updateExistingSeq = db.prepare(
        'UPDATE qa_messages SET seq = ? WHERE id = ? AND session_id = ?',
      );
      for (const row of existingRows) {
        if (seenIncomingIds.has(row.id)) continue;
        const nextSeq = seqById.get(row.id);
        if (nextSeq !== undefined && nextSeq !== row.seq) {
          updateExistingSeq.run(nextSeq, row.id, normalized.id);
        }
      }
    }

    if (pruneRemovedMessages) {
      if (acceptedMessages.length === 0) {
        db.prepare('DELETE FROM qa_messages WHERE session_id = ?').run(normalized.id);
      } else {
        const keepIds = acceptedMessages.map((/** @type {any} */ msg) => msg.id);
        const placeholders = keepIds.map(() => '?').join(', ');
        db.prepare(
          `DELETE FROM qa_messages WHERE session_id = ? AND id NOT IN (${placeholders})`,
        ).run(normalized.id, ...keepIds);
      }
    }
  }

  syncSessionFts(db, normalized.id);
  return { acceptedMessageCount, skippedForeignMessageCount };
}

/**
 * @param {string} text
 * @param {string[]} terms
 * @returns {string}
 */
function buildMatchedSnippet(text, terms) {
  const source = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!source) return '';
  const lower = source.toLowerCase();
  let matchIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (matchIndex < 0 || idx < matchIndex)) {
      matchIndex = idx;
    }
  }
  if (matchIndex < 0) {
    return source.length > 140 ? `${source.slice(0, 140)}…` : source;
  }
  const start = Math.max(0, matchIndex - 42);
  const end = Math.min(source.length, matchIndex + 98);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < source.length ? '…' : '';
  return `${prefix}${source.slice(start, end).trim()}${suffix}`;
}

/**
 * @param {string} fieldText
 * @param {string} term
 * @returns {boolean}
 */
function termMatchesText(fieldText, term) {
  const text = String(fieldText ?? '');
  if (!text || !term) return false;
  if (CJK_ONLY_TERM_RE.test(term)) {
    return text.includes(term);
  }
  if (term.length <= 2) {
    return new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(term)}(?=$|[^A-Za-z0-9_])`, 'i').test(text);
  }
  return text.toLowerCase().includes(term.toLowerCase());
}

/**
 * @param {{ scopeType?: string, workspaceId?: string | null }} filter
 * @param {string} [alias]
 */
function buildScopeWhere(filter, alias = 's') {
  const prefix = alias ? `${alias}.` : '';
  const scopeType = cleanString(filter?.scopeType) || 'all';
  const workspaceId = cleanString(filter?.workspaceId);

  /** @type {string[]} */
  const clauses = [];
  /** @type {any[]} */
  const params = [];

  if (scopeType === 'global') {
    clauses.push(`${prefix}scope_type = 'global'`);
  } else if (scopeType === 'paper') {
    clauses.push(`${prefix}scope_type = 'paper'`);
    if (workspaceId) {
      clauses.push(`${prefix}workspace_id = ?`);
      params.push(workspaceId);
    }
  } else if (workspaceId) {
    // scopeType === 'all' 且显式传了 workspaceId 时，仅用于 paper+global 联合；若不传则全库。
    clauses.push(`(${prefix}scope_type = 'global' OR (${prefix}scope_type = 'paper' AND ${prefix}workspace_id = ?))`);
    params.push(workspaceId);
  }

  return {
    whereSql: clauses.length > 0 ? clauses.join(' AND ') : '1 = 1',
    params,
  };
}

/**
 * 重映射单个 `standalone:<path>` / `local:<path>` 键里的本地路径。
 *
 * @param {string} value
 * @param {(p: string) => string | null} remapPath
 * @returns {string}
 */
function remapPrefixedPath(value, remapPath) {
  if (typeof value !== 'string' || !value) return value;
  for (const prefix of ['standalone:', 'local:']) {
    if (value.startsWith(prefix)) {
      const rawPath = value.slice(prefix.length);
      const mapped = remapPath(rawPath);
      if (mapped && mapped !== rawPath) {
        return `${prefix}${mapped}`;
      }
      return value;
    }
  }
  return value;
}

/**
 * `.pqbackup` 恢复阶段调用：重映射 `qa_sessions` 和 `qa_messages` 中的本机路径引用
 * （`standalone:<path>` workspace_id、附件 `filePath`、引用 `documentKey`），
 * 同时保持 `native-library:<paperId>` 与 `scope_paper_ids_json` 中的文献 ID 映射一致。
 *
 * @param {any} db
 * @param {{ lookup?: (p: string) => string | null, mapByRoot?: (p: string) => string | null }} mapper
 */
function remapQaSessionPathsInDb(db, mapper = {}) {
  if (!tableExists(db, 'qa_sessions')) {
    return { sessionsUpdated: 0, messagesUpdated: 0 };
  }

  /** @param {string} filePath */
  const remapPath = (filePath) => {
    if (typeof filePath !== 'string' || !filePath) return null;
    const exact = typeof mapper.lookup === 'function' ? mapper.lookup(filePath) : null;
    if (exact && exact !== filePath) return exact;
    const byRoot = typeof mapper.mapByRoot === 'function' ? mapper.mapByRoot(filePath) : null;
    return byRoot && byRoot !== filePath ? byRoot : null;
  };

  let sessionsUpdated = 0;
  let messagesUpdated = 0;

  const sessionRows = db.prepare(
    'SELECT id, workspace_id, scope_paper_ids_json FROM qa_sessions',
  ).all();
  const updateSession = db.prepare(
    'UPDATE qa_sessions SET workspace_id = ?, scope_paper_ids_json = ? WHERE id = ?',
  );

  for (const row of sessionRows) {
    let changed = false;
    let nextWorkspaceId = row.workspace_id;
    if (typeof nextWorkspaceId === 'string' && nextWorkspaceId) {
      const remappedWorkspaceId = remapPrefixedPath(nextWorkspaceId, remapPath);
      if (remappedWorkspaceId !== nextWorkspaceId) {
        nextWorkspaceId = remappedWorkspaceId;
        changed = true;
      }
    }

    let nextScopeIdsJson = row.scope_paper_ids_json;
    const parsedIds = parseJsonSafe(row.scope_paper_ids_json, null);
    if (Array.isArray(parsedIds)) {
      const mappedIds = parsedIds.map((item) =>
        typeof item === 'string' ? remapPrefixedPath(item, remapPath) : item,
      );
      const serialized = JSON.stringify(mappedIds);
      if (serialized !== row.scope_paper_ids_json) {
        nextScopeIdsJson = serialized;
        changed = true;
      }
    }

    if (changed) {
      updateSession.run(nextWorkspaceId, nextScopeIdsJson, row.id);
      sessionsUpdated += 1;
    }
  }

  if (tableExists(db, 'qa_messages')) {
    const messageRows = db.prepare(
      'SELECT id, attachments_meta_json, citations_json FROM qa_messages WHERE attachments_meta_json IS NOT NULL OR citations_json IS NOT NULL',
    ).all();
    const updateMessage = db.prepare(
      'UPDATE qa_messages SET attachments_meta_json = ?, citations_json = ? WHERE id = ?',
    );

    for (const row of messageRows) {
      let changed = false;
      let nextAttachmentsJson = row.attachments_meta_json;
      const attachments = parseJsonSafe(row.attachments_meta_json, null);
      if (Array.isArray(attachments)) {
        let attChanged = false;
        const mapped = attachments.map((att) => {
          if (!att || typeof att !== 'object' || typeof att.filePath !== 'string') return att;
          const nextPath = remapPath(att.filePath);
          if (!nextPath || nextPath === att.filePath) return att;
          attChanged = true;
          return { ...att, filePath: nextPath };
        });
        if (attChanged) {
          nextAttachmentsJson = JSON.stringify(mapped);
          changed = true;
        }
      }

      let nextCitationsJson = row.citations_json;
      const citations = parseJsonSafe(row.citations_json, null);
      if (Array.isArray(citations)) {
        let citeChanged = false;
        const mapped = citations.map((cite) => {
          if (!cite || typeof cite !== 'object' || typeof cite.documentKey !== 'string') return cite;
          const nextKey = remapPrefixedPath(cite.documentKey, remapPath);
          if (nextKey === cite.documentKey) return cite;
          citeChanged = true;
          return { ...cite, documentKey: nextKey };
        });
        if (citeChanged) {
          nextCitationsJson = JSON.stringify(mapped);
          changed = true;
        }
      }

      if (changed) {
        updateMessage.run(nextAttachmentsJson, nextCitationsJson, row.id);
        messagesUpdated += 1;
      }
    }
  }

  return { sessionsUpdated, messagesUpdated };
}

/**
 * 将 FTS5 `bm25()`（越负越相关）单调映射到 `(0, 10)` 区间。
 *
 * @param {unknown} rawScore
 * @returns {number}
 */
function normalizeBm25Bonus(rawScore) {
  const num = Number(rawScore);
  if (!Number.isFinite(num)) return 5;
  if (num <= 0) {
    const neg = -num;
    return 1 + (9 * neg) / (neg + 4);
  }
  return 1 / (1 + num);
}

/**
 * 删除指定文献（支持裸 `paperId`、`native-library:<paperId>` 或数组）对应的单篇 `qa_sessions`、
 * 子表 `qa_messages` 及 `qa_search_fts` 索引行，避免文献删除后残留孤儿会话。
 *
 * @param {any} db
 * @param {string | string[]} paperIdOrIds
 * @returns {{ deletedCount: number, deletedSessionIds: string[] }}
 */
function deleteSessionsForPaperInDb(db, paperIdOrIds) {
  if (!db || !tableExists(db, 'qa_sessions')) {
    return { deletedCount: 0, deletedSessionIds: [] };
  }
  const rawList = Array.isArray(paperIdOrIds) ? paperIdOrIds : [paperIdOrIds];
  /** @type {string[]} */
  const candidates = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of rawList) {
    for (const candidate of paperIdCandidates(raw)) {
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
      }
    }
  }
  if (candidates.length === 0) {
    return { deletedCount: 0, deletedSessionIds: [] };
  }

  const run = () => {
    const wsPlaceholders = candidates.map(() => '?').join(', ');
    const sessionRows = db.prepare(`
      SELECT id
      FROM qa_sessions
      WHERE scope_type = 'paper'
        AND workspace_id IN (${wsPlaceholders})
    `).all(...candidates);

    const deletedSessionIds = sessionRows.map((/** @type {any} */ row) => String(row.id));
    if (deletedSessionIds.length === 0) {
      return { deletedCount: 0, deletedSessionIds: [] };
    }

    const idPlaceholders = deletedSessionIds.map(() => '?').join(', ');
    if (tableExists(db, 'qa_search_fts')) {
      db.prepare(`DELETE FROM qa_search_fts WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds);
    }
    if (tableExists(db, 'qa_messages')) {
      db.prepare(`DELETE FROM qa_messages WHERE session_id IN (${idPlaceholders})`).run(...deletedSessionIds);
    }
    const res = db.prepare(`DELETE FROM qa_sessions WHERE id IN (${idPlaceholders})`).run(...deletedSessionIds);
    return {
      deletedCount: Number(res.changes) || deletedSessionIds.length,
      deletedSessionIds,
    };
  };

  return db.isTransaction ? run() : withTransaction(db, run);
}

/**
 * 创建 QA 会话 SQLite 存储服务。
 * 支持传入：
 * - `() => DatabaseSync`（复用主库 `libraryDatabaseStore` 连接，并自动跟随快照替换重连）；
 * - `DatabaseSync` 实例；
 * - `{ databasePath: string }`（独立打开并拥有连接生命周期）。
 *
 * @param {any} dbSource
 */
function createQaSessionStore(dbSource) {
  /** @type {any} */
  let ownedDb = null;

  if (dbSource && typeof dbSource === 'object' && typeof dbSource.databasePath === 'string') {
    fs.mkdirSync(path.dirname(dbSource.databasePath), { recursive: true });
    ownedDb = new DatabaseSync(dbSource.databasePath, { timeout: 5000 });
    ownedDb.exec('PRAGMA journal_mode = WAL;');
    ownedDb.exec('PRAGMA foreign_keys = ON;');
    ensureQaSessionSchema(ownedDb);
  }

  const getDb = () => {
    if (ownedDb) return ownedDb;
    if (typeof dbSource === 'function') return dbSource();
    return dbSource;
  };

  // 若直接传入已有 db 实例，确保 schema 已就绪。
  if (!ownedDb && typeof dbSource !== 'function' && dbSource) {
    ensureQaSessionSchema(dbSource);
  }

  return {
    close() {
      if (ownedDb?.isOpen) ownedDb.close();
    },

    /**
     * @param {{ scopeType?: 'paper' | 'global' | 'all', workspaceId?: string | null, includeMessages?: boolean, limit?: number, offset?: number }} [request]
     */
    listSessions(request = {}) {
      const db = getDb();
      const limit = Math.max(1, Math.min(500, Number(request.limit) || 200));
      const offset = Math.max(0, Number(request.offset) || 0);
      const includeMessages = request.includeMessages !== false;
      const { whereSql, params } = buildScopeWhere(request, 's');

      const rows = db.prepare(`
        SELECT
          s.id,
          s.scope_type,
          s.workspace_id,
          s.title,
          s.rag_scope_mode,
          s.scope_paper_ids_json,
          s.preset_id,
          s.created_at,
          s.updated_at
        FROM qa_sessions s
        WHERE ${whereSql}
        ORDER BY s.updated_at DESC, s.created_at DESC, s.id ASC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset);

      const sessionIds = rows.map((/** @type {any} */ r) => String(r.id));
      if (includeMessages) {
        const messagesMap = loadMessagesBySessionIds(db, sessionIds);
        return rows.map((/** @type {any} */ row) => {
          const messages = messagesMap.get(String(row.id)) ?? [];
          return mapSessionRow(row, messages, messages.length);
        });
      }

      const countsMap = loadMessageCountsBySessionIds(db, sessionIds);
      return rows.map((/** @type {any} */ row) =>
        mapSessionRow(row, [], countsMap.get(String(row.id)) ?? 0),
      );
    },

    /**
     * @param {string} sessionId
     */
    getSession(sessionId) {
      const db = getDb();
      const id = cleanString(sessionId);
      if (!id) return null;

      const row = db.prepare(`
        SELECT
          id,
          scope_type,
          workspace_id,
          title,
          rag_scope_mode,
          scope_paper_ids_json,
          preset_id,
          created_at,
          updated_at
        FROM qa_sessions
        WHERE id = ?
      `).get(id);

      if (!row) return null;
      const messages = loadMessagesBySessionIds(db, [id]).get(id) ?? [];
      return mapSessionRow(row, messages, messages.length);
    },

    /**
     * @param {any} sessionInput
     * @param {{ pruneRemovedMessages?: boolean }} [options]
     */
    upsertSession(sessionInput, options = {}) {
      const db = getDb();
      const normalized = normalizeSessionInput(sessionInput);
      withTransaction(db, () => {
        upsertSessionInternal(db, normalized, options);
      });
      return this.getSession(normalized.id);
    },

    /**
     * @param {string} sessionId
     * @param {string} nextTitle
     */
    renameSession(sessionId, nextTitle) {
      const db = getDb();
      const id = cleanString(sessionId);
      const title = cleanString(nextTitle).slice(0, 200);
      if (!id || !title) return null;

      const updatedAt = Date.now();
      const changes = withTransaction(db, () => {
        const res = db.prepare(
          'UPDATE qa_sessions SET title = ?, updated_at = ? WHERE id = ?',
        ).run(title, updatedAt, id);
        if (Number(res.changes) > 0) {
          syncSessionFts(db, id);
        }
        return Number(res.changes) || 0;
      });

      return changes > 0 ? this.getSession(id) : null;
    },

    /**
     * @param {string} sessionId
     */
    deleteSession(sessionId) {
      const db = getDb();
      const id = cleanString(sessionId);
      if (!id) return { deleted: false };

      const changes = withTransaction(db, () => {
        if (tableExists(db, 'qa_search_fts')) {
          db.prepare('DELETE FROM qa_search_fts WHERE session_id = ?').run(id);
        }
        const res = db.prepare('DELETE FROM qa_sessions WHERE id = ?').run(id);
        return Number(res.changes) || 0;
      });

      return { deleted: changes > 0 };
    },

    /**
     * 级联删除指定文献关联的单篇 QA 会话、消息与 FTS 索引行。
     * 同时兼容裸 `paperId` 与 `native-library:<paperId>`。
     *
     * @param {string | string[]} paperId
     */
    deleteSessionsForPaper(paperId) {
      return deleteSessionsForPaperInDb(getDb(), paperId);
    },

    /**
     * 批量级联删除多篇文献关联的单篇 QA 会话。
     *
     * @param {string[]} paperIds
     */
    deleteSessionsForPapers(paperIds) {
      return deleteSessionsForPaperInDb(getDb(), Array.isArray(paperIds) ? paperIds : []);
    },

    /**
     * 跨会话关键词搜索（支持会话标题与消息正文；FTS5 trigram + BM25 + 严格受限 LIKE 兜底）。
     *
     * @param {{ query?: string, scopeType?: 'paper' | 'global' | 'all', workspaceId?: string | null, limit?: number }} [request]
     */
    searchSessions(request = {}) {
      const db = getDb();
      const rawQuery = cleanString(request.query);
      const limit = Math.max(1, Math.min(200, Number(request.limit) || 50));
      const { whereSql, params } = buildScopeWhere(request, 's');

      if (!rawQuery) {
        const sessions = this.listSessions({
          scopeType: request.scopeType,
          workspaceId: request.workspaceId,
          includeMessages: false,
          limit,
        });
        return sessions.map((session) => ({
          session,
          matchedIn: 'title',
          matchedMessageId: null,
          matchedSnippet: null,
          messageCount: session.messageCount,
        }));
      }

      const queryLower = rawQuery.toLowerCase();
      const rawWhitespaceTokens = queryLower.split(/\s+/).filter(Boolean);
      const shortTerms = extractShortCoreTerms(rawQuery);
      const contentTerms = tokenizeMixedLanguageText(rawQuery, { includeCjkBigrams: false });
      const highlightTerms = [...new Set([rawQuery, ...shortTerms, ...contentTerms].filter(Boolean))];
      const ftsExists = tableExists(db, 'qa_search_fts');
      const orMatchQuery = buildFtsMatchQuery(rawQuery);
      const ftsEligibleTerms = contentTerms.filter((/** @type {string} */ token) => token.length >= 3);

      /** @type {Map<string, { score: number, matchedTitle: boolean, matchedMessage: boolean, matchedMessageId: string | null, snippetSource: string }>} */
      const candidates = new Map();

      /**
       * @param {string} sessionId
       * @param {number} score
       * @param {boolean} isTitle
       * @param {string | null} messageId
       * @param {string} content
       */
      const recordHit = (sessionId, score, isTitle, messageId, content) => {
        const existing = candidates.get(sessionId);
        if (!existing) {
          candidates.set(sessionId, {
            score,
            matchedTitle: isTitle,
            matchedMessage: !isTitle,
            matchedMessageId: isTitle ? null : messageId,
            snippetSource: isTitle ? '' : content,
          });
          return;
        }
        existing.score = Math.max(existing.score, score);
        if (isTitle) existing.matchedTitle = true;
        else {
          existing.matchedMessage = true;
          if (!existing.snippetSource && content) {
            existing.snippetSource = content;
            existing.matchedMessageId = messageId;
          }
        }
      };

      /** @param {string} matchExpression */
      const runFts = (matchExpression) => {
        if (!matchExpression || !ftsExists) return [];
        try {
          return db.prepare(`
            SELECT
              f.session_id,
              f.message_id,
              f.title,
              f.content,
              bm25(qa_search_fts, 0.0, 0.0, 4.0, 1.0) AS rank_score
            FROM qa_search_fts f
            JOIN qa_sessions s ON s.id = f.session_id
            WHERE qa_search_fts MATCH ?
              AND ${whereSql}
            ORDER BY rank_score ASC, s.updated_at DESC
            LIMIT ?
          `).all(matchExpression, ...params, limit * 4);
        } catch {
          return [];
        }
      };

      const strictWhitespaceAnd =
        rawWhitespaceTokens.length >= 2 &&
        rawWhitespaceTokens.every((token) => token.length >= 3);

      // 构建用于覆盖率判断的核心词组（去重并忽略被更长词完全包含的 3 字切分碎片）。
      /** @type {string[]} */
      const rawCoreTerms = rawWhitespaceTokens.length >= 2
        ? rawWhitespaceTokens
        : [...new Set([...contentTerms, ...shortTerms].filter((term) => term.length >= 2))];
      const coreTerms = rawCoreTerms.filter(
        (term, idx) => !rawCoreTerms.some((other, otherIdx) =>
          otherIdx !== idx && other.length > term.length && other.toLowerCase().includes(term.toLowerCase()),
        ),
      );

      let ftsRows = [];
      let crossRowAndMode = false;
      /** @type {'none' | 'and' | 'exact' | 'or'} */
      let ftsMatchTier = 'none';
      if (ftsExists) {
        if (strictWhitespaceAnd) {
          const andMatch = rawWhitespaceTokens
            .map((token) => `"${token.replaceAll('"', '""')}"`)
            .join(' AND ');
          ftsRows = runFts(andMatch);
          if (ftsRows.length > 0) {
            ftsMatchTier = 'and';
          } else if (orMatchQuery) {
            // 允许查询词分别命中标题和消息（如 "Transformer softmax"）。
            ftsRows = runFts(orMatchQuery);
            crossRowAndMode = ftsRows.length > 0;
            if (crossRowAndMode) ftsMatchTier = 'and';
          }
        } else if (orMatchQuery && ftsEligibleTerms.length > 0) {
          const exactPhrase =
            rawWhitespaceTokens.length === 1 && rawQuery.length >= 3 && rawQuery.length <= 24
              ? `"${rawQuery.replaceAll('"', '""')}"`
              : '';
          if (exactPhrase) {
            ftsRows = runFts(exactPhrase);
            if (ftsRows.length > 0) {
              ftsMatchTier = 'exact';
            }
          }
          if (ftsRows.length === 0) {
            ftsRows = runFts(orMatchQuery);
            if (ftsRows.length > 0) {
              ftsMatchTier = 'or';
            }
          }
        }
      }

      if (crossRowAndMode) {
        /** @type {Map<string, string[]>} */
        const textsBySession = new Map();
        for (const row of ftsRows) {
          const sid = String(row.session_id);
          const list = textsBySession.get(sid) || [];
          list.push(`${String(row.title ?? '')} ${String(row.content ?? '')}`);
          textsBySession.set(sid, list);
        }
        ftsRows = ftsRows.filter((row) => {
          const combined = (textsBySession.get(String(row.session_id)) || []).join(' ');
          return rawWhitespaceTokens.every((token) => termMatchesText(combined, token));
        });
      }

      /** @type {Map<string, number>} */
      const ftsSessionCoverage = new Map();
      if (ftsRows.length > 0 && ftsMatchTier === 'or' && coreTerms.length >= 2) {
        const ftsSessionIds = [...new Set(ftsRows.map((/** @type {any} */ row) => String(row.session_id)))];
        const sidPlaceholders = ftsSessionIds.map(() => '?').join(', ');
        /** @type {Map<string, string[]>} */
        const sessionTexts = new Map();
        const titleRows = db.prepare(
          `SELECT id, title FROM qa_sessions WHERE id IN (${sidPlaceholders})`,
        ).all(...ftsSessionIds);
        for (const tRow of titleRows) {
          sessionTexts.set(String(tRow.id), [String(tRow.title ?? '')]);
        }
        const msgRows = db.prepare(
          `SELECT session_id, content FROM qa_messages WHERE session_id IN (${sidPlaceholders})`,
        ).all(...ftsSessionIds);
        for (const mRow of msgRows) {
          const sid = String(mRow.session_id);
          const arr = sessionTexts.get(sid);
          if (arr) arr.push(String(mRow.content ?? ''));
          else sessionTexts.set(sid, [String(mRow.content ?? '')]);
        }
        for (const sid of ftsSessionIds) {
          const combined = (sessionTexts.get(sid) || []).join(' ');
          let matchedCount = 0;
          for (const term of coreTerms) {
            if (termMatchesText(combined, term)) matchedCount += 1;
          }
          ftsSessionCoverage.set(sid, matchedCount / coreTerms.length);
        }
      }

      for (const row of ftsRows) {
        const sid = String(row.session_id);
        const isTitleRow = !cleanString(row.message_id);
        const bm25Bonus = normalizeBm25Bonus(row.rank_score);
        let score;
        if (ftsMatchTier === 'and' || ftsMatchTier === 'exact') {
          // Tier 1：多词 FTS AND / 精确短语命中（40..54），始终高于 FTS OR 与 LIKE 兜底。
          score = 40 + bm25Bonus + (isTitleRow ? 4 : 0);
        } else {
          const coverage = ftsSessionCoverage.get(sid);
          if (coverage !== undefined && coverage >= 1) {
            // FTS OR 候选若经会话文本复核覆盖全部核心词，晋升至 Tier 1。
            score = 40 + bm25Bonus + (isTitleRow ? 4 : 0);
          } else {
            // Tier 2：部分词 FTS OR 命中（20..38）。
            const coverageBonus = coverage !== undefined ? coverage * 5 : 0;
            score = 20 + bm25Bonus + coverageBonus + (isTitleRow ? 3 : 0);
          }
        }
        recordHit(
          sid,
          score,
          isTitleRow,
          isTitleRow ? null : String(row.message_id),
          String(row.content ?? ''),
        );
      }

      // 兜底 LIKE 通道：仅在 FTS 不可用、FTS 零命中，或查询完全由 <3 字符短词/未分词项组成时触发，
      // 且分数严格压在 3..8 区间，绝不允许单次 LIKE OR 命中反超 FTS 多词 AND / OR 命中。
      const untokenizableShortQuery = ftsEligibleTerms.length === 0 || rawQuery.length < 3;
      const shouldRunLikeFallback =
        !ftsExists || candidates.size === 0 || untokenizableShortQuery;

      if (shouldRunLikeFallback) {
        /** @type {string[]} */
        const likeTerms = [];
        const seen = new Set();
        /** @param {string} term */
        const addLike = (term) => {
          const t = cleanString(term).toLowerCase();
          if (!t || seen.has(t)) return;
          seen.add(t);
          likeTerms.push(t);
        };
        if (strictWhitespaceAnd) {
          for (const token of rawWhitespaceTokens) addLike(token);
        } else {
          addLike(queryLower);
          for (const term of shortTerms.slice(0, 6)) addLike(term);
          if (ftsEligibleTerms.length === 0) {
            for (const token of rawWhitespaceTokens.slice(0, 6)) addLike(token);
          }
        }

        if (likeTerms.length > 0) {
          const joinOp = strictWhitespaceAnd ? ' AND ' : ' OR ';
          const titleClauses = likeTerms.map(() => "lower(s.title) LIKE ? ESCAPE '\\'");
          const titleParams = likeTerms.map((term) => `%${escapeSqlLike(term)}%`);
          const matchedTitleSessions = db.prepare(`
            SELECT s.id, s.title
            FROM qa_sessions s
            WHERE ${whereSql}
              AND (${titleClauses.join(joinOp)})
            ORDER BY s.updated_at DESC
            LIMIT ?
          `).all(...params, ...titleParams, limit * 2);

          for (const row of matchedTitleSessions) {
            const matchedCount = likeTerms.filter((term) => termMatchesText(row.title, term)).length;
            const passed = strictWhitespaceAnd ? matchedCount === likeTerms.length : matchedCount > 0;
            if (passed) {
              const exactOrAll = termMatchesText(row.title, queryLower)
                || (coreTerms.length > 0 && coreTerms.every((term) => termMatchesText(row.title, term)));
              const likeScore = exactOrAll ? 7 : 4.5 + Math.min(1.5, matchedCount * 0.5);
              recordHit(String(row.id), likeScore, true, null, '');
            }
          }

          const msgClauses = likeTerms.map(() => "lower(m.content) LIKE ? ESCAPE '\\'");
          const msgParams = likeTerms.map((term) => `%${escapeSqlLike(term)}%`);
          const matchedMessages = db.prepare(`
            SELECT m.id AS message_id, m.session_id, m.content
            FROM qa_messages m
            JOIN qa_sessions s ON s.id = m.session_id
            WHERE ${whereSql}
              AND (${msgClauses.join(joinOp)})
            ORDER BY s.updated_at DESC, m.seq ASC
            LIMIT ?
          `).all(...params, ...msgParams, limit * 4);

          for (const row of matchedMessages) {
            const matchedCount = likeTerms.filter((term) => termMatchesText(row.content, term)).length;
            const passed = strictWhitespaceAnd ? matchedCount === likeTerms.length : matchedCount > 0;
            if (passed) {
              const exactOrAll = termMatchesText(row.content, queryLower)
                || (coreTerms.length > 0 && coreTerms.every((term) => termMatchesText(row.content, term)));
              const likeScore = exactOrAll ? 5.5 : 3 + Math.min(1.5, matchedCount * 0.5);
              recordHit(String(row.session_id), likeScore, false, String(row.message_id), String(row.content ?? ''));
            }
          }
        }
      }

      if (candidates.size === 0) return [];

      const sessionIds = [...candidates.keys()];
      const placeholders = sessionIds.map(() => '?').join(', ');
      const sessionRows = db.prepare(`
        SELECT
          id,
          scope_type,
          workspace_id,
          title,
          rag_scope_mode,
          scope_paper_ids_json,
          preset_id,
          created_at,
          updated_at
        FROM qa_sessions
        WHERE id IN (${placeholders})
      `).all(...sessionIds);

      const countsMap = loadMessageCountsBySessionIds(db, sessionIds);
      const rowById = new Map(sessionRows.map((/** @type {any} */ r) => [String(r.id), r]));

      return [...candidates.entries()]
        .map(([sessionId, hit]) => {
          const row = rowById.get(sessionId);
          if (!row) return null;
          const session = mapSessionRow(row, [], countsMap.get(sessionId) ?? 0);
          const matchedIn = hit.matchedTitle && hit.matchedMessage
            ? 'both'
            : hit.matchedTitle
              ? 'title'
              : 'message';
          return {
            session,
            score: hit.score,
            matchedIn,
            matchedMessageId: hit.matchedMessageId,
            matchedSnippet: hit.snippetSource ? buildMatchedSnippet(hit.snippetSource, highlightTerms) : null,
            messageCount: session.messageCount,
          };
        })
        .filter(Boolean)
        .sort((/** @type {any} */ left, /** @type {any} */ right) => (
          right.score - left.score ||
          right.session.updatedAt - left.session.updatedAt ||
          left.session.id.localeCompare(right.session.id)
        ))
        .slice(0, limit)
        .map((/** @type {any} */ { score: _score, ...entry }) => entry);
    },

    /**
     * 幂等批量导入（供 `localStorage -> SQLite` 一次性迁移使用）。
     *
     * @param {{ sessions?: any[], conflictStrategy?: 'keep-newer' | 'skip-existing' | 'overwrite' }} [request]
     */
    importSessionsBatch(request = {}) {
      const db = getDb();
      const rawSessions = Array.isArray(request.sessions) ? request.sessions : [];
      const strategy = ['keep-newer', 'skip-existing', 'overwrite'].includes(String(request.conflictStrategy))
        ? String(request.conflictStrategy)
        : 'keep-newer';

      let importedCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      let messageCount = 0;

      withTransaction(db, () => {
        const selectExisting = db.prepare(
          'SELECT id, updated_at, (SELECT COUNT(*) FROM qa_messages WHERE session_id = qa_sessions.id) AS msg_count FROM qa_sessions WHERE id = ?',
        );

        for (const item of rawSessions) {
          if (!item || typeof item !== 'object' || !cleanString(item.id)) {
            skippedCount += 1;
            continue;
          }
          const normalized = normalizeSessionInput(item);
          const existing = selectExisting.get(normalized.id);

          if (!existing) {
            const res = upsertSessionInternal(db, normalized, { pruneRemovedMessages: false });
            importedCount += 1;
            messageCount += res.acceptedMessageCount;
            continue;
          }

          if (strategy === 'skip-existing') {
            skippedCount += 1;
            continue;
          }

          if (strategy === 'keep-newer') {
            const existingUpdatedAt = Number(existing.updated_at) || 0;
            const existingMsgCount = Number(existing.msg_count) || 0;
            const incomingMsgCount = normalized.messages?.length ?? 0;
            // SQLite 已有更新（或同时间戳且消息不少于导入项）的会话时跳过，绝不覆盖新数据。
            if (
              existingUpdatedAt > normalized.updatedAt ||
              (existingUpdatedAt === normalized.updatedAt && existingMsgCount >= incomingMsgCount)
            ) {
              skippedCount += 1;
              continue;
            }
            // 导入项更新：以 UPSERT 合并，单调分配 seq 且不裁剪 SQLite 既有子消息。
            const res = upsertSessionInternal(db, normalized, { pruneRemovedMessages: false });
            updatedCount += 1;
            messageCount += res.acceptedMessageCount;
            continue;
          }

          const res = upsertSessionInternal(db, normalized, { pruneRemovedMessages: true });
          updatedCount += 1;
          messageCount += res.acceptedMessageCount;
        }
      });

      return { importedCount, updatedCount, skippedCount, messageCount };
    },
  };
}

module.exports = {
  createQaSessionStore,
  deleteSessionsForPaper: deleteSessionsForPaperInDb,
  deleteSessionsForPaperInDb,
  ensureQaSessionSchema,
  rebuildQaSearchFtsIfStale,
  remapQaSessionPathsInDb,
};
