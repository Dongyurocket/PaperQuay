'use strict';

const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { boundedInt, cleanString, getTableColumns } = require('./shared.cjs');

function tableExists(db, name) {
  return Boolean(db?.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
}

function parseJson(value, fallback = null) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function scopePaperIds(row) {
  const parsed = parseJson(row.scopePaperIdsJson ?? row.scope_paper_ids_json, []);
  return Array.isArray(parsed)
    ? [...new Set(parsed.map((value) => cleanString(value)).filter(Boolean))]
    : [];
}

function normalizeScopeType(value) {
  const scope = cleanString(value) || 'all';
  if (!['all', 'paper', 'global'].includes(scope)) {
    throw new Error('scopeType must be one of: all, paper, global');
  }
  return scope;
}

/**
 * Read distillation linkage from the notes database (read-only, gracefully empty if absent).
 * @param {any} service
 * @returns {{ distilledBySessionId: Map<string, string[]>; papersWithCardNote: Set<string> }}
 */
function loadDistillationLookup(service) {
  /** @type {Map<string, string[]>} */
  const distilledBySessionId = new Map();
  /** @type {Set<string>} */
  const papersWithCardNote = new Set();

  const notesDb = typeof service?.getNotesDb === 'function' ? service.getNotesDb() : null;
  if (!notesDb) return { distilledBySessionId, papersWithCardNote };

  try {
    const cols = getTableColumns(notesDb, 'notes');
    if (cols.size === 0) return { distilledBySessionId, papersWithCardNote };

    if (cols.has('ai_chat_id')) {
      const deletedFilter = cols.has('deleted_at') ? 'deleted_at IS NULL AND ' : '';
      const rows = notesDb.prepare(`
        SELECT id, ai_chat_id AS aiChatId
        FROM notes
        WHERE ${deletedFilter}ai_chat_id IS NOT NULL AND trim(ai_chat_id) != ''
        ORDER BY updated_at DESC, id ASC
      `).all();
      for (const row of rows) {
        const chatId = cleanString(row.aiChatId);
        const noteId = cleanString(row.id);
        if (!chatId || !noteId) continue;
        const list = distilledBySessionId.get(chatId) ?? [];
        list.push(noteId);
        distilledBySessionId.set(chatId, list);
      }
    }

    if (cols.has('page_kind')) {
      const deletedFilter = cols.has('deleted_at') ? 'deleted_at IS NULL AND ' : '';
      const linkedSelect = cols.has('linked_paper_id') ? ', linked_paper_id AS linkedPaperId' : '';
      const cardRows = notesDb.prepare(`
        SELECT paper_id AS paperId${linkedSelect}
        FROM notes
        WHERE ${deletedFilter}page_kind = 'paper-card'
      `).all();
      for (const row of cardRows) {
        const pid = canonicalPaperId(row.paperId);
        if (pid) papersWithCardNote.add(pid);
        const lpid = canonicalPaperId(row.linkedPaperId);
        if (lpid) papersWithCardNote.add(lpid);
      }
    }
  } catch {
    return { distilledBySessionId, papersWithCardNote };
  } finally {
    notesDb.close();
  }

  return { distilledBySessionId, papersWithCardNote };
}

function sessionItem(row, messages, distillation = null) {
  const scope = row.scopeType === 'global' ? 'global' : 'paper';
  const paperId = scope === 'paper' ? (canonicalPaperId(row.workspaceId) || row.workspaceId || null) : null;
  const last = messages[messages.length - 1];
  const sessionId = String(row.sessionId);
  const distilledNoteIds = distillation?.distilledBySessionId?.get(sessionId) ?? [];
  const paperHasCardNote = Boolean(paperId && distillation?.papersWithCardNote?.has(paperId));
  return {
    sessionId,
    title: String(row.title ?? ''),
    scopeType: scope,
    paperId,
    ragScopeMode: ['current', 'selected', 'library'].includes(row.ragScopeMode) ? row.ragScopeMode : 'current',
    scopePaperIds: scopePaperIds(row),
    presetId: row.presetId || null,
    messageCount: Number(row.messageCount) || messages.length,
    distilledNoteIds,
    paperHasCardNote,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
    lastMessagePreview: cleanString(last?.content).slice(0, 240),
  };
}

function readSessionRows(db) {
  if (!tableExists(db, 'qa_sessions')) return [];
  const cols = getTableColumns(db, 'qa_sessions');
  const select = [
    'id AS sessionId',
    'title',
    cols.has('scope_type') ? 'scope_type AS scopeType' : "'global' AS scopeType",
    cols.has('workspace_id') ? 'workspace_id AS workspaceId' : 'NULL AS workspaceId',
    cols.has('rag_scope_mode') ? 'rag_scope_mode AS ragScopeMode' : "'current' AS ragScopeMode",
    cols.has('scope_paper_ids_json') ? 'scope_paper_ids_json AS scopePaperIdsJson' : "'[]' AS scopePaperIdsJson",
    cols.has('preset_id') ? 'preset_id AS presetId' : 'NULL AS presetId',
    'created_at AS createdAt',
    'updated_at AS updatedAt',
  ];
  return db.prepare(`SELECT ${select.join(', ')} FROM qa_sessions ORDER BY updated_at DESC, id ASC`).all();
}

function readMessages(db, sessionId) {
  if (!tableExists(db, 'qa_messages')) return [];
  const cols = getTableColumns(db, 'qa_messages');
  const select = [
    'id', 'seq', 'role', 'content', 'created_at AS createdAt',
    cols.has('thinking') ? 'thinking' : 'NULL AS thinking',
    cols.has('thinking_duration_ms') ? 'thinking_duration_ms AS thinkingDurationMs' : 'NULL AS thinkingDurationMs',
    cols.has('model_id') ? 'model_id AS modelId' : 'NULL AS modelId',
    cols.has('model_label') ? 'model_label AS modelLabel' : 'NULL AS modelLabel',
    cols.has('render_mode') ? 'render_mode AS renderMode' : 'NULL AS renderMode',
    cols.has('qa_context_json') ? 'qa_context_json AS qaContextJson' : 'NULL AS qaContextJson',
    cols.has('retrieval_trace_json') ? 'retrieval_trace_json AS retrievalTraceJson' : 'NULL AS retrievalTraceJson',
    cols.has('skill_meta_json') ? 'skill_meta_json AS skillMetaJson' : 'NULL AS skillMetaJson',
    cols.has('citations_json') ? 'citations_json AS citationsJson' : 'NULL AS citationsJson',
    cols.has('attachments_meta_json') ? 'attachments_meta_json AS attachmentsMetaJson' : 'NULL AS attachmentsMetaJson',
  ];
  const rows = db.prepare(`
    SELECT ${select.join(', ')} FROM qa_messages
    WHERE session_id = ? ORDER BY seq ASC, created_at ASC, id ASC
  `).all(sessionId);
  return rows.map((row) => ({
    id: String(row.id),
    seq: Number(row.seq) || 0,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: String(row.content ?? ''),
    createdAt: Number(row.createdAt) || 0,
    thinking: typeof row.thinking === 'string' && row.thinking ? row.thinking : undefined,
    thinkingDurationMs: row.thinkingDurationMs == null ? undefined : Number(row.thinkingDurationMs),
    modelId: row.modelId || undefined,
    modelLabel: row.modelLabel || undefined,
    renderMode: row.renderMode || undefined,
    qaContext: parseJson(row.qaContextJson, undefined),
    retrievalTrace: parseJson(row.retrievalTraceJson, undefined),
    researchSkill: parseJson(row.skillMetaJson)?.researchSkill,
    locatorState: parseJson(row.skillMetaJson)?.locatorState,
    evidenceAudit: parseJson(row.skillMetaJson)?.evidenceAudit,
    citations: parseJson(row.citationsJson, undefined),
    attachmentsMeta: parseJson(row.attachmentsMetaJson, undefined),
  }));
}

/**
 * @param {any} service
 * @param {{ paperId?: string; scopeType?: string; query?: string; minMessageCount?: number; undistilledOnly?: boolean; limit?: number; offset?: number }} [options]
 */
function listQaSessions(service, {
  paperId = '',
  scopeType = 'all',
  query = '',
  minMessageCount = 0,
  undistilledOnly = false,
  limit = 20,
  offset = 0,
} = {}) {
  const safeScope = normalizeScopeType(scopeType);
  const safeLimit = boundedInt(limit, 20, 1, 50);
  const safeOffset = boundedInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const safeMinMessages = boundedInt(minMessageCount, 0, 0, 10000);
  const onlyUndistilled = Boolean(undistilledOnly);
  const queryText = cleanString(query).toLowerCase();
  const wantedPaper = cleanString(paperId);
  const wantedCandidates = wantedPaper ? new Set(paperIdCandidates(wantedPaper)) : null;
  const db = service.getLibraryDb();
  if (!db || !tableExists(db, 'qa_sessions')) {
    try { db?.close(); } catch {}
    return { sessions: [], total: 0, matchedTotal: 0, offset: safeOffset, hasMore: false, nextOffset: null };
  }

  const distillation = loadDistillationLookup(service);

  try {
    const rows = readSessionRows(db);
    const scoped = rows.filter((row) => {
      if (safeScope !== 'all' && row.scopeType !== safeScope) return false;
      if (!wantedCandidates) return true;
      const workspace = cleanString(row.workspaceId);
      const selected = scopePaperIds(row);
      return wantedCandidates.has(workspace) || selected.some((id) => wantedCandidates.has(id));
    });
    const matched = [];
    for (const row of scoped) {
      const messages = readMessages(db, row.sessionId);
      if (safeMinMessages > 0 && messages.length < safeMinMessages) continue;
      const distilledNoteIds = distillation.distilledBySessionId.get(String(row.sessionId)) ?? [];
      if (onlyUndistilled && distilledNoteIds.length > 0) continue;
      if (queryText) {
        const hit = String(row.title ?? '').toLowerCase().includes(queryText)
          || messages.some((message) => message.content.toLowerCase().includes(queryText));
        if (!hit) continue;
      }
      matched.push({ row, messages });
    }
    const items = matched.slice(safeOffset, safeOffset + safeLimit).map(({ row, messages }) => (
      sessionItem(row, messages, distillation)
    ));
    const hasMore = safeOffset + items.length < matched.length;
    return {
      sessions: items,
      total: scoped.length,
      matchedTotal: matched.length,
      offset: safeOffset,
      hasMore,
      nextOffset: hasMore ? safeOffset + items.length : null,
    };
  } finally {
    db.close();
  }
}

/**
 * @param {any} service
 * @param {{ sessionId?: string; includeRetrievalTrace?: boolean; includeThinking?: boolean; maxChars?: number }} [options]
 */
function getQaSession(service, {
  sessionId = '',
  includeRetrievalTrace = true,
  includeThinking = false,
  maxChars = 40000,
} = {}) {
  const id = cleanString(sessionId);
  if (!id) throw new Error('sessionId is required');
  const safeMaxChars = boundedInt(maxChars, 40000, 1000, 120000);
  const db = service.getLibraryDb();
  if (!db || !tableExists(db, 'qa_sessions')) {
    try { db?.close(); } catch {}
    return null;
  }
  try {
    const row = readSessionRows(db).find((item) => item.sessionId === id);
    if (!row) return null;
    const rawMessages = readMessages(db, id);
    let returnedChars = 0;
    let truncated = false;
    const messages = [];
    for (const raw of rawMessages) {
      if (returnedChars >= safeMaxChars) {
        truncated = true;
        break;
      }
      const next = { ...raw };
      if (!includeRetrievalTrace) delete next.retrievalTrace;
      if (!includeThinking) {
        delete next.thinking;
        delete next.thinkingDurationMs;
      }
      const content = String(next.content ?? '');
      const thinking = includeThinking ? String(next.thinking ?? '') : '';
      const remaining = safeMaxChars - returnedChars;
      const availableContent = Math.min(content.length, remaining);
      if (availableContent < content.length) {
        next.content = content.slice(0, availableContent);
        next.truncated = true;
        truncated = true;
      }
      returnedChars += availableContent;
      const remainingAfterContent = safeMaxChars - returnedChars;
      if (includeThinking && thinking && remainingAfterContent < thinking.length) {
        next.thinking = thinking.slice(0, Math.max(0, remainingAfterContent));
        next.truncated = true;
        truncated = true;
      } else if (includeThinking && thinking) {
        returnedChars += thinking.length;
      }
      if (next.thinking && next.thinking.length < thinking.length) {
        returnedChars += next.thinking.length;
      }
      if (next.truncated !== true) next.truncated = false;
      messages.push(next);
      if (availableContent < content.length) break;
    }
    const distillation = loadDistillationLookup(service);
    const item = sessionItem(row, rawMessages, distillation);
    return {
      ...item,
      messages,
      truncated,
      returnedChars,
      maxChars: safeMaxChars,
    };
  } finally {
    db.close();
  }
}

module.exports = {
  getQaSession,
  listQaSessions,
};
