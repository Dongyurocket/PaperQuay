'use strict';

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { parseMarkdownToTiptap } = require('../../../src/shared/markdownToTiptap.cjs');
const { appendNoteAnchorBlocks } = require('../../../src/shared/noteAnchorBlocks.cjs');
const {
  buildValidatedNoteAnchors,
  extractAnchorsFromQaSession,
} = require('./noteAnchors.cjs');
const {
  assertRecordVersion,
  cleanString,
  getTableColumns,
  isVersionRequiredWrite,
  slimNote,
} = require('./shared.cjs');

/** @returns {any} */
function loadNoteSearch() {
  return require('../../backend/noteSearch.cjs');
}

/** @returns {any} */
function loadNoteStoreModule() {
  return require('../../backend/noteStore.cjs');
}

/** @returns {any} */
function loadNoteEmbedding() {
  return require('../../backend/noteEmbedding.cjs');
}

/** @returns {any} */
function loadNoteHybridSearch() {
  return require('../../backend/noteHybridSearch.cjs');
}

/** @returns {any} */
function loadNoteVectors() {
  return require('../../backend/noteVectors.cjs');
}

/**
 * @param {any} service
 * @param {{ paperId?: string }} [options]
 */
function getNotesStats(service, { paperId = '' } = {}) {
  const { buildPaperNotesPredicate, checkNotesFtsHealth } = loadNoteSearch();
  const rawPaperId = cleanString(paperId);
  const targetPaperId = canonicalPaperId(rawPaperId);
  const notesDb = service.getNotesDb();
  if (!notesDb) return { notes: { available: false } };
  try {
    if (getTableColumns(notesDb, 'notes').size === 0) return { notes: { available: false } };
    const predicate = rawPaperId ? buildPaperNotesPredicate(notesDb, rawPaperId) : null;
    const rows = notesDb.prepare(`SELECT type, COUNT(*) AS n FROM notes WHERE deleted_at IS NULL ${predicate ? `AND ${predicate.sql}` : ''} GROUP BY type`).all(...(predicate?.params || []));
    /** @type {Record<string, number>} */
    const byType = {};
    let total = 0;
    for (const row of rows) {
      byType[row.type] = Number(row.n) || 0;
      total += Number(row.n) || 0;
    }
    if (rawPaperId) {
      const direct = buildPaperNotesPredicate(notesDb, rawPaperId, { paperIdOnly: true });
      const directCount = Number(notesDb.prepare(`SELECT COUNT(*) AS n FROM notes WHERE deleted_at IS NULL AND ${direct.sql}`).get(...direct.params).n);
      return { notes: { available: true, scope: 'paper', paperId: targetPaperId || rawPaperId, total, byType, directCount, linkedCount: total - directCount } };
    }
    const health = checkNotesFtsHealth(notesDb);
    return { notes: { available: true, total, byType, ...(health.stale ? { ftsIndexed: health.ftsCount, ftsStale: true } : {}) } };
  } finally {
    notesDb.close();
  }
}

/**
 * @param {any} service
 * @param {Record<string, any>} [request]
 */
function getNote(service, request = {}) {
  const id = cleanString(request.noteId);
  if (!id) throw new Error('noteId is required');
  const offset = Number(request.offset ?? 0);
  const limit = Number(request.limit ?? 12000);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20000) {
    throw new Error('offset must be non-negative and limit must be between 1 and 20000');
  }
  const db = service.getNotesDb();
  if (!db) throw new Error('Notes database not found');
  try {
    const row = db.prepare('SELECT * FROM notes WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!row) return { note: null };
    const text = String(row.content_text ?? row.content ?? '');
    /** @type {any[]} */
    let rawAnchors = [];
    try { rawAnchors = JSON.parse(row.anchors || '[]'); } catch {}
    const anchors = (Array.isArray(rawAnchors) ? rawAnchors : [])
      .filter((anchor) => anchor && typeof anchor === 'object')
      .slice(0, 100)
      .map((anchor) => ({
        id: anchor.id,
        paperId: anchor.paperId ?? null,
        label: anchor.label,
        pageIndex: anchor.pageIndex ?? null,
        blockId: anchor.blockId ?? null,
        source: anchor.source ?? null,
        sourceTitle: anchor.sourceTitle ?? null,
        excerpt: String(anchor.excerpt ?? '').slice(0, 1000),
      }));
    const tags = db.prepare('SELECT tag FROM note_tags WHERE note_id = ? ORDER BY tag').all(id).map((/** @type {any} */ item) => item.tag);
    const rawLinks = db.prepare('SELECT target_note_id AS noteId, link_text AS label FROM note_links WHERE source_note_id = ? ORDER BY target_note_id LIMIT 101').all(id);
    const links = rawLinks.slice(0, 100);
    let contentJson = null;
    let contentJsonTruncated = false;
    if (row.content_json) {
      try {
        const parsed = JSON.parse(row.content_json);
        if (parsed && typeof parsed === 'object') {
          if (JSON.stringify(parsed).length <= 2_000_000) {
            contentJson = parsed;
          } else {
            contentJsonTruncated = true;
          }
        }
      } catch {}
    }
    const nextOffset = offset + limit < text.length ? offset + limit : null;
    return {
      note: {
        id: row.id,
        title: row.title,
        paperId: row.paper_id,
        pageKind: row.page_kind ?? null,
        folderId: row.folder_id ?? null,
        tags,
        links,
        anchors,
        updatedAt: Number(row.updated_at) || 0,
        contentFormat: contentJson ? 'tiptap-json' : 'text',
        contentJson,
        contentJsonTruncated,
        contentText: text.slice(offset, offset + limit),
        offset,
        nextOffset,
        truncated: nextOffset !== null,
        totalCharacters: text.length,
        anchorsTruncated: Array.isArray(rawAnchors) && rawAnchors.length > anchors.length,
        linksTruncated: rawLinks.length > links.length,
      },
    };
  } finally {
    db.close();
  }
}

/**
 * @param {any} service
 * @param {Record<string, any>} [request]
 */
function searchNotes(service, request = {}) {
  const { resolveNoteEmbedding } = loadNoteEmbedding();
  const { keywordNotes, eligibleNoteRows } = loadNoteSearch();
  const { hybridNotes } = loadNoteHybridSearch();
  const query = cleanString(request.query);
  const limit = Math.max(1, Math.min(50, Number(request.limit) || 10));
  const embeddingDisabled = cleanString(process.env.PAPERQUAY_MCP_EMBEDDING).toLowerCase() === 'off';
  const embedding = request.mode === 'keyword' || embeddingDisabled
    ? null
    : resolveNoteEmbedding(service.appPaths);
  const db = service.getNotesDb();
  if (!db) {
    return {
      notes: [],
      total: 0,
      message: `Notes database not found at: ${service.appPaths.notesDatabasePath}`,
      retrievalMode: 'keyword',
      ...(query && request.mode === 'hybrid' ? { warning: '笔记库不可用，已降级为关键词检索。' } : {}),
    };
  }
  let keyword;
  try {
    keyword = keywordNotes(db, { ...request, query, limit: embedding ? Math.min(100, limit * 2) : limit });
  } catch (error) {
    db.close();
    throw error;
  }
  /**
   * @param {any} row
   * @param {string[]} channels
   * @param {number} [score]
   */
  const mapNote = (row, channels, score) => ({
    id: row.id,
    paperId: row.paper_id,
    type: row.type,
    pageKind: row.page_kind ?? null,
    title: row.title,
    content: row.content_text || row.content,
    excerpt: row.excerpt || null,
    pageNumber: row.pdf_page_number || null,
    highlightColor: row.highlight_color || null,
    isFavorite: Boolean(row.is_favorite),
    updatedAt: row.updated_at,
    channels,
    ...(score === undefined ? {} : { score }),
  });
  if (!query || !embedding) {
    const notes = keyword.rows.map((/** @type {any} */ row) => mapNote(row, [keyword.channel]));
    db.close();
    const warning = [query && request.mode === 'hybrid' ? 'Embedding 未配置或已禁用，已降级为关键词检索。' : '', keyword.warning].filter(Boolean).join(' ');
    return {
      notes,
      total: notes.length,
      retrievalMode: 'keyword',
      ...(keyword.ftsHealth ? { ftsHealth: keyword.ftsHealth } : {}),
      ...(warning ? { warning } : {}),
    };
  }
  const run = async () => {
    /** @type {any} */
    let ragDb;
    try {
      const result = await hybridNotes({
        query,
        limit,
        keyword,
        embedding,
        eligible: () => eligibleNoteRows(db, request),
        embed: (/** @type {string} */ text, /** @type {any} */ config) => service.embedQuery(text, config),
        retrieve: (/** @type {any} */ args) => {
          ragDb = service.getRagDb({ withVec: true });
          if (!ragDb) return [];
          return loadNoteVectors().retrieveNoteVectors(ragDb, args);
        },
      });
      const notes = result.notes
        .filter((/** @type {any} */ row) => db.prepare('SELECT 1 FROM notes WHERE id = ? AND deleted_at IS NULL').get(row.id))
        .map((/** @type {any} */ row) => mapNote(row, row.channels, row.score));
      const warning = [result.warning, keyword.warning].filter(Boolean).join(' ');
      return {
        ...result,
        notes,
        total: notes.length,
        ...(keyword.ftsHealth ? { ftsHealth: keyword.ftsHealth } : {}),
        ...(warning ? { warning } : {}),
      };
    } finally {
      ragDb?.close();
      db.close();
    }
  };
  return run();
}

/**
 * @param {any} service
 * @param {(store: any, guard: any) => any} mutator
 * @param {{ allowWhileAppRunning?: boolean }} [options]
 */
function withWritableNoteStore(service, mutator, { allowWhileAppRunning = false } = {}) {
  const { createNoteStore } = loadNoteStoreModule();
  const guard = service.assertWritable(allowWhileAppRunning);
  const store = createNoteStore(service.appPaths);
  store.setMutationListener((/** @type {any} */ note) => {
    loadNoteEmbedding().enqueueExternalNote(service.appPaths, note);
  });
  try {
    const result = mutator(store, guard);
    if (guard.warning && result && typeof result === 'object' && !Array.isArray(result)) {
      return { ...result, warning: guard.warning };
    }
    return result;
  } finally {
    store.close();
  }
}

/** @param {any} service */
function listPaperStubsReadOnly(service) {
  const db = service.getLibraryDb();
  if (!db) return [];
  try {
    const cols = getTableColumns(db, 'papers');
    if (cols.size === 0) return [];
    const titleZhSelect = cols.has('title_zh') ? 'title_zh AS titleZh,' : 'NULL AS titleZh,';
    const citationKeySelect = cols.has('citation_key') ? 'citation_key AS citationKey,' : 'NULL AS citationKey,';
    return db.prepare(`
      SELECT id, title, ${titleZhSelect} year, doi, ${citationKeySelect} publication
      FROM papers
    `).all();
  } finally {
    db.close();
  }
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function createNote(service, {
  title = '',
  content = '',
  tags = [],
  paperId = '',
  type = '',
  pageKind = '',
  folderId = '',
  anchors,
  fromQaSessionId = '',
  qaMessageIds,
  allowWhileAppRunning = false,
} = {}) {
  const cleanTitle = cleanString(title);
  const cleanContent = typeof content === 'string' ? content : String(content ?? '');
  if (!cleanTitle && !cleanContent.trim()) {
    throw new Error('create_note requires a non-empty title or content');
  }
  const cleanTags = (Array.isArray(tags) ? tags : [])
    .map((tag) => cleanString(tag).replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 30);
  const noteType = cleanString(type);
  if (noteType && !['highlight', 'area', 'standalone', 'ai-chat'].includes(noteType)) {
    throw new Error(`Unsupported note type: ${noteType}`);
  }
  if (pageKind && !['paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'].includes(pageKind)) {
    throw new Error(`Unsupported note page kind: ${pageKind}`);
  }

  const cleanFromQaSessionId = cleanString(fromQaSessionId);
  if (qaMessageIds !== undefined && !cleanFromQaSessionId) {
    throw new Error('qaMessageIds can only be used together with fromQaSessionId');
  }

  const rawPaperId = cleanString(paperId);
  let resolvedPaperId = rawPaperId ? canonicalPaperId(rawPaperId) : 'global-notes';
  if (rawPaperId && !resolvedPaperId) {
    /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
    const error = new Error(`PAPER_NOT_FOUND: Paper does not exist: ${rawPaperId}`);
    error.code = 'PAPER_NOT_FOUND';
    error.details = { paperId: rawPaperId };
    throw error;
  }

  /** @type {any} */
  let qaSession = null;
  /** @type {Array<Record<string, any>>} */
  let selectedQaMessages = [];
  /** @type {string | null} */
  let aiChatId = null;
  /** @type {string[]} */
  let aiChatMessageIds = [];

  if (cleanFromQaSessionId) {
    qaSession = service.getQaSession({
      sessionId: cleanFromQaSessionId,
      includeRetrievalTrace: false,
      includeThinking: false,
      maxChars: 120000,
    });
    if (!qaSession) {
      throw Object.assign(new Error(`QA session not found: ${cleanFromQaSessionId}`), {
        code: 'NODE_NOT_FOUND',
        details: { fromQaSessionId: cleanFromQaSessionId },
      });
    }
    const allMessages = Array.isArray(qaSession.messages) ? qaSession.messages : [];
    if (Array.isArray(qaMessageIds) && qaMessageIds.length > 0) {
      const byId = new Map(allMessages.map((/** @type {any} */ m) => [m.id, m]));
      for (const rawMsgId of qaMessageIds) {
        const msgId = cleanString(rawMsgId);
        const found = byId.get(msgId);
        if (!found) {
          throw Object.assign(
            new Error(`QA message "${msgId}" was not found in session ${cleanFromQaSessionId}`),
            { code: 'NODE_NOT_FOUND', details: { fromQaSessionId: cleanFromQaSessionId, messageId: msgId } },
          );
        }
        selectedQaMessages.push(found);
      }
    } else {
      const assistantWithCitations = allMessages.filter(
        (/** @type {any} */ m) => m.role === 'assistant' && Array.isArray(m.citations) && m.citations.length > 0,
      );
      selectedQaMessages = assistantWithCitations.length > 0
        ? assistantWithCitations
        : allMessages.filter((/** @type {any} */ m) => m.role === 'assistant');
    }
    aiChatId = qaSession.sessionId;
    aiChatMessageIds = [...new Set(selectedQaMessages.map((m) => cleanString(m.id)).filter(Boolean))];

    if (!rawPaperId && qaSession.paperId) {
      const sessionPaper = canonicalPaperId(qaSession.paperId);
      if (sessionPaper && service.paperExists(sessionPaper)) {
        resolvedPaperId = sessionPaper;
      }
    }
  }

  return service.withWritableNoteStore((/** @type {any} */ store) => {
    const papers = service.listPaperStubsReadOnly();
    const paperById = new Map(papers.map((/** @type {any} */ p) => [p.id, p]));
    const notes = store.listNotes({ includeDeleted: false });
    const createdAt = Date.now();

    /** @type {Array<{ id: string; [key: string]: any }>} */
    let resolvedAnchors = [];
    if (anchors !== undefined) {
      resolvedAnchors = buildValidatedNoteAnchors(service, anchors, resolvedPaperId, paperById, createdAt);
    } else if (qaSession) {
      resolvedAnchors = extractAnchorsFromQaSession(qaSession, selectedQaMessages, paperById, createdAt);
    }

    const parsedDoc = parseMarkdownToTiptap(cleanContent, {
      papers,
      notes,
      anchors: resolvedAnchors,
    });
    const contentJson = appendNoteAnchorBlocks(parsedDoc, resolvedAnchors);
    const effectivePageKind = pageKind || (cleanFromQaSessionId ? 'qa' : null);

    const note = store.createNote({
      paperId: resolvedPaperId,
      type: noteType || 'standalone',
      pageKind: effectivePageKind,
      title: cleanTitle || '',
      content: cleanContent,
      contentText: cleanContent,
      contentJson,
      contentHtml: null,
      tags: cleanTags,
      folderId: cleanString(folderId) || null,
      anchors: resolvedAnchors,
      aiChatId,
      aiChatMessageIds,
      assertPaperExists: (/** @type {string} */ targetPaperId) => service.paperExists(targetPaperId),
    });
    service.markExternalWrite('notes');
    return { note: slimNote(note), noteId: note.id, updatedAt: note.updatedAt };
  }, { allowWhileAppRunning });
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function updateNote(service, {
  noteId = '',
  title,
  content,
  contentJson,
  tags,
  pageKind,
  folderId,
  paperId,
  expectedUpdatedAt,
  allowWhileAppRunning = false,
} = {}) {
  const { extractNoteAnchorIds } = loadNoteStoreModule();
  const idValue = cleanString(noteId);
  if (!idValue) throw new Error('update_note requires noteId');
  if (typeof content === 'string' && contentJson !== undefined) {
    throw new Error('update_note accepts either content (Markdown) or contentJson (structured Tiptap JSON), not both');
  }
  if (contentJson !== undefined && (
    !contentJson
    || typeof contentJson !== 'object'
    || contentJson.type !== 'doc'
    || !Array.isArray(contentJson.content)
  )) {
    throw new Error('update_note contentJson must be a Tiptap doc object with a content array');
  }
  /** @type {Record<string, any>} */
  const patch = {};
  if (typeof title === 'string') patch.title = title;
  if (typeof content === 'string') {
    patch.content = content;
    patch.contentText = content;
    patch.contentHtml = null;
  }
  if (contentJson !== undefined) {
    patch.contentJson = contentJson;
    patch.content = '';
    patch.contentText = null;
    patch.contentHtml = null;
  }
  if (Array.isArray(tags)) {
    patch.tags = tags.map((tag) => cleanString(tag).replace(/^#/, '')).filter(Boolean).slice(0, 30);
  }
  if (typeof pageKind === 'string') {
    if (pageKind && !['paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'].includes(pageKind)) {
      throw new Error(`Unsupported note page kind: ${pageKind}`);
    }
    patch.pageKind = pageKind || null;
  }
  if (typeof folderId === 'string') {
    patch.folderId = cleanString(folderId) || null;
  }
  if (typeof paperId === 'string') {
    const rawPaperId = cleanString(paperId);
    if (!rawPaperId) {
      patch.paperId = 'global-notes';
    } else {
      const canonical = canonicalPaperId(rawPaperId);
      if (!canonical) {
        /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
        const error = new Error(`PAPER_NOT_FOUND: Paper does not exist: ${rawPaperId}`);
        error.code = 'PAPER_NOT_FOUND';
        error.details = { paperId: rawPaperId };
        throw error;
      }
      patch.paperId = canonical;
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new Error('update_note requires at least one of title, content, contentJson, tags, pageKind, folderId, paperId');
  }
  return service.withWritableNoteStore((/** @type {any} */ store, /** @type {any} */ guard) => {
    const existing = store.getNote({ id: idValue });
    if (!existing) throw new Error(`Note does not exist: ${idValue}`);
    assertRecordVersion('note', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));

    const existingAnchorIds = (Array.isArray(existing.anchors) ? existing.anchors : [])
      .map((/** @type {any} */ anchor) => cleanString(anchor?.id))
      .filter(Boolean);

    if (typeof content === 'string' && existingAnchorIds.length > 0) {
      const missingAnchorIds = existingAnchorIds
        .filter((/** @type {string} */ anchorId) => !content.includes(`paperquay://anchor/${anchorId}`));
      if (missingAnchorIds.length > 0) {
        /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
        const error = new Error(
          `NOTE_ANCHOR_MISSING: content is missing anchors ${missingAnchorIds.join(', ')}. `
          + 'Keep each anchor link (paperquay://anchor/<id>), or update only title/tags/folder/pageKind.',
        );
        error.code = 'NOTE_ANCHOR_MISSING';
        error.details = { noteId: idValue, missingAnchorIds, retry: 'preserve-anchors' };
        throw error;
      }
    }

    if (contentJson !== undefined && existingAnchorIds.length > 0) {
      const nextAnchorIds = extractNoteAnchorIds(contentJson);
      const missingAnchorIds = existingAnchorIds.filter((/** @type {string} */ anchorId) => !nextAnchorIds.has(anchorId));
      if (missingAnchorIds.length > 0) {
        /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
        const error = new Error(
          `NOTE_ANCHOR_MISSING: contentJson is missing anchors ${missingAnchorIds.join(', ')}. `
          + 'Keep every noteAnchorBlock/noteAnchorLink, or update only title/tags/folder/pageKind.',
        );
        error.code = 'NOTE_ANCHOR_MISSING';
        error.details = { noteId: idValue, missingAnchorIds, retry: 'preserve-anchors' };
        throw error;
      }
    }

    if (typeof content === 'string') {
      const papers = service.listPaperStubsReadOnly();
      patch.contentJson = parseMarkdownToTiptap(content, {
        papers,
        notes: store.listNotes({ includeDeleted: false }),
        anchors: existing.anchors ?? [],
      });
    }
    const note = store.updateNote({
      id: idValue,
      patch,
      ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
        ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
        : {}),
      assertPaperExists: (/** @type {string} */ targetPaperId) => service.paperExists(targetPaperId),
    });
    service.markExternalWrite('notes');
    return { note: slimNote(note), noteId: note.id, updatedAt: note.updatedAt };
  }, { allowWhileAppRunning });
}

/**
 * @param {any} service
 * @param {{ noteId?: string; expectedUpdatedAt?: number; allowWhileAppRunning?: boolean }} [options]
 */
function deleteNote(service, { noteId = '', expectedUpdatedAt, allowWhileAppRunning = false } = {}) {
  const idValue = cleanString(noteId);
  if (!idValue) throw new Error('delete_note requires noteId');
  return service.withWritableNoteStore((/** @type {any} */ store, /** @type {any} */ guard) => {
    const existing = store.getNote({ id: idValue });
    if (!existing) throw new Error(`Note does not exist: ${idValue}`);
    assertRecordVersion('note', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));
    const result = store.deleteNote({
      id: idValue,
      ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
        ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
        : {}),
    });
    service.markExternalWrite('notes');
    return {
      deleted: true,
      noteId: idValue,
      title: existing.title,
      updatedAt: result?.deletedAt ?? Date.now(),
    };
  }, { allowWhileAppRunning });
}

/**
 * @param {any} service
 * @param {{ paperId?: string }} [options]
 */
function listNoteTags(service, { paperId = '' } = {}) {
  const { queryNoteTags } = loadNoteStoreModule();
  const db = service.getNotesDb();
  if (!db) return { tags: [], total: 0 };
  try {
    const tags = queryNoteTags(db, { paperId: cleanString(paperId) });
    return { tags, total: tags.length };
  } finally {
    db.close();
  }
}

/** @param {any} service */
function listNoteFolders(service) {
  const { queryNoteFolders } = loadNoteStoreModule();
  const db = service.getNotesDb();
  if (!db) return { folders: [], total: 0 };
  try {
    const folders = queryNoteFolders(db);
    return { folders, total: folders.length };
  } finally {
    db.close();
  }
}

/**
 * @param {any} service
 * @param {{ name?: string; parentId?: string; allowWhileAppRunning?: boolean }} [options]
 */
function createNoteFolder(service, { name = '', parentId = '', allowWhileAppRunning = false } = {}) {
  const cleanName = cleanString(name);
  if (!cleanName) throw new Error('create_note_folder requires a non-empty name');
  return service.withWritableNoteStore((/** @type {any} */ store) => {
    const folder = store.createFolder({ name: cleanName, parentId: cleanString(parentId) || null });
    service.markExternalWrite('notes');
    return { folder, folderId: folder.id, updatedAt: folder.updatedAt };
  }, { allowWhileAppRunning });
}

/**
 * @param {any} service
 * @param {{ folderId?: string; name?: string; expectedUpdatedAt?: number; allowWhileAppRunning?: boolean }} [options]
 */
function renameNoteFolder(service, {
  folderId = '',
  name = '',
  expectedUpdatedAt,
  allowWhileAppRunning = false,
} = {}) {
  const idValue = cleanString(folderId);
  const cleanName = cleanString(name);
  if (!idValue) throw new Error('rename_note_folder requires folderId');
  if (!cleanName) throw new Error('rename_note_folder requires a non-empty name');
  return service.withWritableNoteStore((/** @type {any} */ store, /** @type {any} */ guard) => {
    const existing = store.listFolders().find((/** @type {any} */ folder) => folder.id === idValue);
    if (!existing) throw new Error(`Folder does not exist: ${idValue}`);
    assertRecordVersion('folder', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));
    const folder = store.renameFolder({
      id: idValue,
      name: cleanName,
      ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
        ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
        : {}),
    });
    service.markExternalWrite('notes');
    return { folder, folderId: folder.id, updatedAt: folder.updatedAt };
  }, { allowWhileAppRunning });
}

/**
 * @param {any} service
 * @param {{ folderId?: string; expectedUpdatedAt?: number; expectedFolderVersions?: Record<string, number>; allowWhileAppRunning?: boolean }} [options]
 */
function deleteNoteFolder(service, {
  folderId = '',
  expectedUpdatedAt,
  expectedFolderVersions,
  allowWhileAppRunning = false,
} = {}) {
  const idValue = cleanString(folderId);
  if (!idValue) throw new Error('delete_note_folder requires folderId');
  return service.withWritableNoteStore((/** @type {any} */ store, /** @type {any} */ guard) => {
    const folders = store.listFolders();
    const existing = folders.find((/** @type {any} */ folder) => folder.id === idValue);
    if (!existing) throw new Error(`Folder does not exist: ${idValue}`);
    assertRecordVersion('folder', idValue, expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));
    if (isVersionRequiredWrite(guard) && !expectedFolderVersions) {
      /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
      const error = new Error(
        'delete_note_folder requires expectedFolderVersions while PaperQuay is running. '
        + 'Read list_note_folders first and pass every affected folder version.',
      );
      error.code = 'NOTE_CONFLICT';
      error.details = { folderId: idValue, reason: 'missing-version-snapshot', retry: 're-read' };
      throw error;
    }
    const result = store.deleteFolder({
      id: idValue,
      ...(expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
        ? { expectedUpdatedAt: Number(expectedUpdatedAt) }
        : {}),
      ...(expectedFolderVersions && typeof expectedFolderVersions === 'object'
        ? { expectedFolderVersions }
        : {}),
    });
    service.markExternalWrite('notes');
    return {
      deleted: true,
      deletedFolderIds: result.deletedFolderIds,
      affectedNoteIds: result.affectedNoteIds ?? [],
      notes: result.notes ?? [],
    };
  }, { allowWhileAppRunning });
}

module.exports = {
  createNote,
  createNoteFolder,
  deleteNote,
  deleteNoteFolder,
  getNote,
  getNotesStats,
  listNoteFolders,
  listNoteTags,
  listPaperStubsReadOnly,
  renameNoteFolder,
  searchNotes,
  updateNote,
  withWritableNoteStore,
};
