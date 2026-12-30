'use strict';

/**
 * Batch D2 Annotations & QA Sessions Write MCP + Operation Catalog domain (2 tools: 2 W):
 * - `manage_annotations` (W · Class A/B/C):
 *     Annotations (`type IN ('highlight', 'area')`) live in `notes.sqlite` (`notes` table)
 *     and MUST be mutated exclusively through `electron/backend/noteStore.cjs` — zero raw SQL
 *     bypass! Enforces Tiptap `content_json` integrity, ADR-0002 `noteAnchorBlock`/`noteAnchorLink`
 *     preservation, optimistic version conflict checks, soft-delete into trash, notes FTS/embedding
 *     sync, and `markExternalWrite('notes')`.
 * - `manage_qa_sessions` (W · Class B/C):
 *     Reuses `electron/backend/qaSessionStore.cjs` (strict `ON CONFLICT(id) DO UPDATE`, zero
 *     `INSERT OR REPLACE`). Strictly splits `action: 'rename' | 'update_scope' | 'create' | 'upsert' | 'delete'`.
 *     `upsert` distinguishes creation vs overwrite and enforces `updated_at` check on overwrite;
 *     `delete` counts linked `qa_messages` inside the transaction before deleting and returns
 *     `deletedMessageCount`. Syncs `qa_search_fts` and records `markExternalWrite('library')`.
 */

const crypto = require('node:crypto');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { parseMarkdownToTiptap } = require('../../../src/shared/markdownToTiptap.cjs');
const { appendNoteAnchorBlocks } = require('../../../src/shared/noteAnchorBlocks.cjs');
const { createOperationError, defineOperation } = require('../../core/operationCatalog.cjs');
const {
  createNoteStore,
  enforceCanonicalAnchorNodes,
  extractNoteAnchorIds,
} = require('../../backend/noteStore.cjs');
const { enqueueExternalNote } = require('../../backend/noteEmbedding.cjs');
const {
  createQaSessionStore,
  ensureQaSessionSchema,
} = require('../../backend/qaSessionStore.cjs');
const { withTransaction } = require('../../backend/nodeSqlite.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const { buildValidatedNoteAnchors } = require('./noteAnchors.cjs');
const {
  assertRecordVersion,
  cleanString,
  isVersionRequiredWrite,
  slimNote,
} = require('./shared.cjs');

const VALID_ANNOTATION_ACTIONS = Object.freeze(['create', 'update', 'delete']);
const VALID_ANNOTATION_TYPES = Object.freeze(['highlight', 'area']);
const VALID_QA_ACTIONS = Object.freeze(['rename', 'update_scope', 'create', 'upsert', 'delete']);
const VALID_QA_SCOPE_TYPES = Object.freeze(['paper', 'global']);
const VALID_QA_RAG_SCOPE_MODES = Object.freeze(['current', 'selected', 'library']);
const MAX_CONTENT_JSON_CHARS = 2_000_000;

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
  default: false,
};

/**
 * @param {any} service
 * @param {'notes' | 'library'} scope
 * @param {string} [transport]
 */
function emitExternalWrite(service, scope, transport) {
  if (typeof service?.markExternalWrite === 'function') {
    service.markExternalWrite(scope);
    return;
  }
  if (service?.appPaths?.dataDir) {
    try {
      recordExternalWrite(service.appPaths.dataDir, scope, {
        source: transport === 'cli' ? 'cli' : 'mcp',
      });
    } catch {}
  }
}

/**
 * @param {Record<string, any>} result
 * @param {{ warning?: string | null } | null | undefined} guard
 * @returns {Record<string, any>}
 */
function withGuardWarning(result, guard) {
  if (guard?.warning && !result.warning) {
    return { ...result, warning: guard.warning };
  }
  return result;
}

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {boolean}
 */
function tableExists(db, tableName) {
  if (!db) return false;
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
    );
  } catch {
    return false;
  }
}

/**
 * Build a clean annotation return DTO preserving PDF location & Tiptap JSON metadata.
 * @param {Record<string, any>} note
 */
function formatAnnotationResult(note) {
  const base = slimNote(note) || {};
  let contentJson = null;
  let contentJsonTruncated = false;
  if (note.contentJson && typeof note.contentJson === 'object') {
    const serialized = JSON.stringify(note.contentJson);
    if (serialized.length <= MAX_CONTENT_JSON_CHARS) {
      contentJson = note.contentJson;
    } else {
      contentJsonTruncated = true;
    }
  }
  return {
    ...base,
    color: note.color ?? null,
    pdfLocation: note.pdfLocation ?? null,
    highlightColor: note.pdfLocation?.highlightColor ?? null,
    pageNumber: note.pdfLocation?.pageNumber ?? null,
    contentFormat: note.contentJson ? 'tiptap-json' : 'text',
    contentJson,
    contentJsonTruncated,
  };
}

/**
 * Validate a Tiptap document JSON structure.
 * @param {unknown} value
 * @param {string} label
 */
function assertValidTiptapDoc(value, label) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    /** @type {any} */ (value).type !== 'doc' ||
    !Array.isArray(/** @type {any} */ (value).content)
  ) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `${label} must be a Tiptap doc object ({ type: "doc", content: [...] })`,
    );
  }
}

/**
 * Merge PDF location input with optional top-level `pageNumber` / `highlightColor` and existing location.
 * @param {Record<string, any>} options
 * @param {Record<string, any> | null} [existingLocation]
 * @returns {Record<string, any> | undefined}
 */
function resolveAnnotationPdfLocation(options, existingLocation = null) {
  const hasPdfLocation = options.pdfLocation !== undefined;
  const hasPageNumber = options.pageNumber !== undefined && options.pageNumber !== null;
  const hasHighlightColor = options.highlightColor !== undefined;

  if (!hasPdfLocation && !hasPageNumber && !hasHighlightColor) {
    return undefined;
  }

  if (hasPdfLocation && options.pdfLocation === null) {
    return /** @type {any} */ (null);
  }

  const base = {
    ...(existingLocation && typeof existingLocation === 'object' ? existingLocation : {}),
    ...(hasPdfLocation && options.pdfLocation && typeof options.pdfLocation === 'object'
      ? options.pdfLocation
      : {}),
  };

  if (hasPageNumber) {
    const pageNumber = Number(options.pageNumber);
    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
      throw createOperationError('INVALID_ARGUMENT', 'pageNumber must be an integer >= 1');
    }
    base.pageNumber = pageNumber;
  }

  if (hasHighlightColor) {
    base.highlightColor = options.highlightColor === null
      ? undefined
      : cleanString(options.highlightColor) || undefined;
  }

  if (base.pageNumber !== undefined) {
    const parsedPage = Number(base.pageNumber);
    if (!Number.isInteger(parsedPage) || parsedPage < 1) {
      throw createOperationError('INVALID_ARGUMENT', 'pdfLocation.pageNumber must be an integer >= 1');
    }
    base.pageNumber = parsedPage;
  }

  return base;
}

/**
 * Tool 23 (W · Class A/B/C): `manage_annotations`
 * Create, update, or soft-delete PDF highlight/area annotations exclusively through `noteStore.cjs`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
function manageAnnotations(service, options = {}, ctx = {}) {
  const action = cleanString(options.action).toLowerCase();
  if (!VALID_ANNOTATION_ACTIONS.includes(action)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `action must be one of: ${VALID_ANNOTATION_ACTIONS.join(', ')} (got: ${options.action})`,
      { field: 'action', value: options.action },
    );
  }

  const hasBodyMutation = typeof options.content === 'string' || options.contentJson !== undefined;
  /** @type {'A' | 'B' | 'C'} */
  const writeClass = action === 'create'
    ? 'A'
    : (action === 'update' && hasBodyMutation ? 'C' : 'B');
  const guard = service.writeGuard ?? service.assertWritable(options.allowWhileAppRunning === true, { writeClass });

  const store = createNoteStore(service.appPaths);
  store.setMutationListener((/** @type {any} */ note) => {
    enqueueExternalNote(service.appPaths, note);
  });

  try {
    if (action === 'create') {
      const rawPaperId = cleanString(options.paperId);
      const paperId = rawPaperId ? canonicalPaperId(rawPaperId) : '';
      if (!paperId) {
        throw createOperationError('INVALID_ARGUMENT', 'manage_annotations action "create" requires paperId');
      }
      if (typeof service.paperExists === 'function' && !service.paperExists(paperId)) {
        throw createOperationError('PAPER_NOT_FOUND', `Paper does not exist: ${rawPaperId}`, { paperId: rawPaperId });
      }

      const annotationType = cleanString(options.annotationType ?? options.type).toLowerCase() || 'highlight';
      if (!VALID_ANNOTATION_TYPES.includes(annotationType)) {
        throw createOperationError(
          'INVALID_ARGUMENT',
          `annotationType must be one of: ${VALID_ANNOTATION_TYPES.join(', ')} (got: ${annotationType})`,
        );
      }

      if (typeof options.content === 'string' && options.contentJson !== undefined) {
        throw createOperationError(
          'INVALID_ARGUMENT',
          'manage_annotations accepts either content (Markdown) or contentJson (Tiptap JSON), not both',
        );
      }
      if (options.contentJson !== undefined) {
        assertValidTiptapDoc(options.contentJson, 'contentJson');
      }

      const cleanTitle = cleanString(options.title);
      const cleanContent = typeof options.content === 'string' ? options.content : '';
      const cleanExcerpt = cleanString(options.excerpt);
      const pdfLocation = resolveAnnotationPdfLocation(options, null);

      if (!cleanTitle && !cleanContent.trim() && !cleanExcerpt && options.contentJson === undefined) {
        throw createOperationError(
          'INVALID_ARGUMENT',
          'manage_annotations action "create" requires at least one of excerpt, content, contentJson, or title',
        );
      }

      const cleanTags = (Array.isArray(options.tags) ? options.tags : [])
        .map((/** @type {unknown} */ tag) => cleanString(tag).replace(/^#/, ''))
        .filter(Boolean)
        .slice(0, 30);

      const papers = typeof service.listPaperStubsReadOnly === 'function'
        ? service.listPaperStubsReadOnly()
        : [];
      const paperById = new Map(papers.map((/** @type {any} */ p) => [p.id, p]));
      const existingNotes = store.listAllNotes({ includeDeleted: false });
      const createdAt = Date.now();

      /** @type {Array<{ id: string; [key: string]: any }>} */
      let resolvedAnchors = [];
      if (options.anchors !== undefined) {
        resolvedAnchors = buildValidatedNoteAnchors(service, options.anchors, paperId, paperById, createdAt);
      }

      let contentJson;
      if (options.contentJson !== undefined) {
        contentJson = resolvedAnchors.length > 0
          ? appendNoteAnchorBlocks(
            enforceCanonicalAnchorNodes(options.contentJson, resolvedAnchors),
            resolvedAnchors,
          )
          : options.contentJson;
      } else {
        const parsedDoc = parseMarkdownToTiptap(cleanContent || cleanExcerpt, {
          papers,
          notes: existingNotes,
          anchors: resolvedAnchors,
        });
        contentJson = appendNoteAnchorBlocks(parsedDoc, resolvedAnchors);
      }

      const note = store.createNote({
        paperId,
        type: annotationType,
        pageKind: annotationType === 'highlight' ? 'excerpt' : null,
        title: cleanTitle,
        content: cleanContent || cleanExcerpt,
        contentText: options.contentJson !== undefined ? undefined : (cleanContent || cleanExcerpt),
        contentJson,
        contentHtml: null,
        excerpt: cleanExcerpt || undefined,
        pdfLocation: pdfLocation ?? undefined,
        color: cleanString(options.color) || cleanString(options.highlightColor) || undefined,
        tags: cleanTags,
        folderId: cleanString(options.folderId) || null,
        anchors: resolvedAnchors,
        assertPaperExists: (/** @type {string} */ pid) =>
          typeof service.paperExists === 'function' ? service.paperExists(pid) : true,
      });

      emitExternalWrite(service, 'notes', ctx?.transport);

      return withGuardWarning({
        action: 'create',
        annotationId: note.id,
        updatedAt: note.updatedAt,
        annotation: formatAnnotationResult(note),
      }, guard);
    }

    const annotationId = cleanString(options.annotationId ?? options.noteId);
    if (!annotationId) {
      throw createOperationError('INVALID_ARGUMENT', `manage_annotations action "${action}" requires annotationId`);
    }

    const existing = store.getNote({ id: annotationId });
    if (!existing) {
      throw createOperationError('ANNOTATION_NOT_FOUND', `Annotation does not exist: ${annotationId}`, { annotationId });
    }
    if (!VALID_ANNOTATION_TYPES.includes(existing.type)) {
      throw createOperationError(
        'INVALID_ANNOTATION_TYPE',
        `Note ${annotationId} has type "${existing.type}" and is not a highlight/area annotation; use update_note/delete_note instead.`,
        { annotationId, type: existing.type },
      );
    }

    if (action === 'update') {
      if (typeof options.content === 'string' && options.contentJson !== undefined) {
        throw createOperationError(
          'INVALID_ARGUMENT',
          'manage_annotations accepts either content (Markdown) or contentJson (Tiptap JSON), not both',
        );
      }
      if (options.contentJson !== undefined) {
        assertValidTiptapDoc(options.contentJson, 'contentJson');
      }

      assertRecordVersion(
        'note',
        annotationId,
        options.expectedUpdatedAt,
        existing.updatedAt,
        isVersionRequiredWrite(guard),
      );

      /** @type {Record<string, any>} */
      const patch = {};
      if (typeof options.title === 'string') patch.title = options.title;
      if (typeof options.excerpt === 'string') patch.excerpt = options.excerpt;
      if (typeof options.color === 'string') patch.color = options.color;
      if (typeof options.isFavorite === 'boolean') patch.isFavorite = options.isFavorite;
      if (typeof options.isPinned === 'boolean') patch.isPinned = options.isPinned;
      if (typeof options.folderId === 'string') patch.folderId = cleanString(options.folderId) || null;
      if (Array.isArray(options.tags)) {
        patch.tags = options.tags
          .map((/** @type {unknown} */ tag) => cleanString(tag).replace(/^#/, ''))
          .filter(Boolean)
          .slice(0, 30);
      }
      const nextPdfLocation = resolveAnnotationPdfLocation(options, existing.pdfLocation ?? null);
      if (nextPdfLocation !== undefined) {
        patch.pdfLocation = nextPdfLocation;
      }

      const existingAnchorIds = (Array.isArray(existing.anchors) ? existing.anchors : [])
        .map((/** @type {any} */ anchor) => cleanString(anchor?.id))
        .filter(Boolean);

      if (typeof options.content === 'string') {
        const papers = typeof service.listPaperStubsReadOnly === 'function'
          ? service.listPaperStubsReadOnly()
          : [];
        patch.content = options.content;
        patch.contentText = options.content;
        patch.contentHtml = null;
        patch.contentJson = parseMarkdownToTiptap(options.content, {
          papers,
          notes: store.listAllNotes({ includeDeleted: false }),
          anchors: existing.anchors ?? [],
        });
      } else if (options.contentJson !== undefined) {
        patch.content = '';
        patch.contentText = null;
        patch.contentHtml = null;
        patch.contentJson = existingAnchorIds.length > 0
          ? enforceCanonicalAnchorNodes(options.contentJson, existing.anchors ?? [])
          : options.contentJson;
      }

      if (Object.keys(patch).length === 0) {
        throw createOperationError(
          'INVALID_ARGUMENT',
          'manage_annotations action "update" requires at least one mutable field (title, content, contentJson, excerpt, tags, folderId, pdfLocation, pageNumber, highlightColor, color, isFavorite, isPinned)',
        );
      }

      // ADR-0002: content/contentJson updates must preserve every existing anchor reference.
      if (hasBodyMutation && existingAnchorIds.length > 0) {
        const nextAnchorIds = extractNoteAnchorIds(patch.contentJson);
        const missingAnchorIds = existingAnchorIds.filter((/** @type {string} */ aid) => !nextAnchorIds.has(aid));
        if (missingAnchorIds.length > 0) {
          throw createOperationError(
            'NOTE_ANCHOR_MISSING',
            `${options.contentJson !== undefined ? 'contentJson' : 'content'} is missing anchors ${missingAnchorIds.join(', ')}. `
            + 'Keep every noteAnchorBlock/noteAnchorLink (paperquay://anchor/<id>), or update only metadata fields.',
            { noteId: annotationId, missingAnchorIds, retry: 'preserve-anchors' },
          );
        }
      }

      const updated = store.updateNote({
        id: annotationId,
        patch,
        revisionReason: 'mcp_annotation_update',
        ...(options.expectedUpdatedAt !== undefined && options.expectedUpdatedAt !== null
          ? { expectedUpdatedAt: Number(options.expectedUpdatedAt) }
          : {}),
        assertPaperExists: (/** @type {string} */ pid) =>
          typeof service.paperExists === 'function' ? service.paperExists(pid) : true,
      });

      emitExternalWrite(service, 'notes', ctx?.transport);

      return withGuardWarning({
        action: 'update',
        annotationId: updated.id,
        updatedAt: updated.updatedAt,
        annotation: formatAnnotationResult(updated),
      }, guard);
    }

    // action === 'delete' (soft-delete into trash via noteStore.deleteNote)
    assertRecordVersion(
      'note',
      annotationId,
      options.expectedUpdatedAt,
      existing.updatedAt,
      isVersionRequiredWrite(guard),
    );
    const deleted = store.deleteNote({
      id: annotationId,
      ...(options.expectedUpdatedAt !== undefined && options.expectedUpdatedAt !== null
        ? { expectedUpdatedAt: Number(options.expectedUpdatedAt) }
        : {}),
    });

    emitExternalWrite(service, 'notes', ctx?.transport);

    return withGuardWarning({
      action: 'delete',
      deleted: true,
      softDeleted: true,
      annotationId,
      title: existing.title,
      deletedAt: deleted?.deletedAt ?? Date.now(),
    }, guard);
  } finally {
    store.close();
  }
}

/**
 * Validate and normalize QA session messages array for `create` / `upsert`.
 * @param {unknown} rawMessages
 * @param {number} fallbackTime
 * @returns {Array<Record<string, any>> | undefined}
 */
function normalizeQaMessagesArgument(rawMessages, fallbackTime) {
  if (rawMessages === undefined) return undefined;
  if (!Array.isArray(rawMessages)) {
    throw createOperationError('INVALID_ARGUMENT', 'messages must be an array of { id?, role, content, ... }');
  }
  return rawMessages.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw createOperationError('INVALID_ARGUMENT', `messages[${idx}] must be an object`);
    }
    const role = cleanString(item.role);
    if (role !== 'user' && role !== 'assistant') {
      throw createOperationError('INVALID_ARGUMENT', `messages[${idx}].role must be "user" or "assistant"`);
    }
    if (typeof item.content !== 'string') {
      throw createOperationError('INVALID_ARGUMENT', `messages[${idx}].content must be a string`);
    }
    return {
      ...item,
      id: cleanString(item.id) || `msg_${crypto.randomUUID()}`,
      seq: Number.isInteger(item.seq) && item.seq >= 0 ? item.seq : idx,
      role,
      content: item.content,
      createdAt: Number.isFinite(Number(item.createdAt)) && Number(item.createdAt) > 0
        ? Math.round(Number(item.createdAt))
        : fallbackTime + idx,
    };
  });
}

/**
 * Validate a library paper reference unless it is a standalone/local document key.
 * @param {any} libraryStore
 * @param {string} rawId
 * @returns {string}
 */
function normalizeAndValidateQaPaperId(libraryStore, rawId) {
  const cleaned = cleanString(rawId);
  if (!cleaned) return '';
  if (cleaned.startsWith('standalone:') || cleaned.startsWith('local:')) {
    return cleaned;
  }
  const canonical = canonicalPaperId(cleaned);
  if (!canonical || !libraryStore.getPaper(canonical)) {
    throw createOperationError('PAPER_NOT_FOUND', `Paper does not exist: ${rawId}`, { paperId: rawId });
  }
  return canonical;
}

/**
 * Assert optimistic version match for a QA session, raising `QA_SESSION_CONFLICT`.
 * @param {string} sessionId
 * @param {number | null | undefined} expectedUpdatedAt
 * @param {number} currentUpdatedAt
 * @param {boolean} requireVersion
 */
function assertQaSessionVersion(sessionId, expectedUpdatedAt, currentUpdatedAt, requireVersion) {
  const hasExpected = expectedUpdatedAt !== undefined && expectedUpdatedAt !== null;
  if (!hasExpected) {
    if (requireVersion) {
      throw createOperationError(
        'QA_SESSION_CONFLICT',
        `QA session ${sessionId} requires expectedUpdatedAt matching current updatedAt (${currentUpdatedAt}).`,
        { sessionId, currentUpdatedAt, reason: 'missing-expected-updated-at', retry: 're-read' },
      );
    }
    return;
  }
  if (Number(expectedUpdatedAt) !== Number(currentUpdatedAt)) {
    throw createOperationError(
      'QA_SESSION_CONFLICT',
      `QA session ${sessionId} was modified outside this call (expected updatedAt ${expectedUpdatedAt}, current ${currentUpdatedAt}).`,
      {
        sessionId,
        expectedUpdatedAt: Number(expectedUpdatedAt),
        currentUpdatedAt: Number(currentUpdatedAt),
        retry: 're-read',
      },
    );
  }
}

/**
 * Tool 24 (W · Class B/C): `manage_qa_sessions`
 * Manage sidebar QA sessions via `qaSessionStore.cjs` (strict UPSERT, zero `INSERT OR REPLACE`),
 * strictly splitting `rename | update_scope | create | upsert | delete`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
function manageQaSessions(service, options = {}, ctx = {}) {
  const action = cleanString(options.action).toLowerCase();
  if (!VALID_QA_ACTIONS.includes(action)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `action must be one of: ${VALID_QA_ACTIONS.join(', ')} (got: ${options.action})`,
      { field: 'action', value: options.action },
    );
  }

  /** @type {'A' | 'B' | 'C'} */
  const writeClass = action === 'create'
    ? 'A'
    : (action === 'rename' || action === 'update_scope' ? 'B' : 'C');
  const guard = service.writeGuard ?? service.assertWritable(options.allowWhileAppRunning === true, { writeClass });

  const libraryStore = service.getLibraryStore();
  const db = libraryStore.getDatabase();
  ensureQaSessionSchema(db);
  const qaStore = createQaSessionStore(() => libraryStore.getDatabase());

  if (action === 'rename') {
    const sessionId = cleanString(options.sessionId);
    const title = cleanString(options.title);
    if (!sessionId) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_qa_sessions action "rename" requires sessionId');
    }
    if (!title) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_qa_sessions action "rename" requires a non-empty title');
    }
    const existing = qaStore.getSession(sessionId);
    if (!existing) {
      throw createOperationError('QA_SESSION_NOT_FOUND', `QA session does not exist: ${sessionId}`, { sessionId });
    }
    assertQaSessionVersion(sessionId, options.expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));

    const updated = qaStore.renameSession(sessionId, title);
    emitExternalWrite(service, 'library', ctx?.transport);

    return withGuardWarning({
      action: 'rename',
      sessionId: updated.id,
      title: updated.title,
      updatedAt: updated.updatedAt,
      session: updated,
    }, guard);
  }

  if (action === 'update_scope') {
    const sessionId = cleanString(options.sessionId);
    if (!sessionId) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_qa_sessions action "update_scope" requires sessionId');
    }
    const existing = qaStore.getSession(sessionId);
    if (!existing) {
      throw createOperationError('QA_SESSION_NOT_FOUND', `QA session does not exist: ${sessionId}`, { sessionId });
    }
    assertQaSessionVersion(sessionId, options.expectedUpdatedAt, existing.updatedAt, isVersionRequiredWrite(guard));

    const hasScopeType = options.scopeType !== undefined;
    const hasWorkspace = options.paperId !== undefined || options.workspaceId !== undefined;
    const hasRagScopeMode = options.ragScopeMode !== undefined;
    const hasScopePaperIds = options.scopePaperIds !== undefined;
    if (!hasScopeType && !hasWorkspace && !hasRagScopeMode && !hasScopePaperIds) {
      throw createOperationError(
        'INVALID_ARGUMENT',
        'manage_qa_sessions action "update_scope" requires at least one of scopeType, paperId/workspaceId, ragScopeMode, or scopePaperIds',
      );
    }

    let nextScopeType = existing.scopeType;
    if (hasScopeType) {
      const candidate = cleanString(options.scopeType).toLowerCase();
      if (!VALID_QA_SCOPE_TYPES.includes(candidate)) {
        throw createOperationError('INVALID_ARGUMENT', `scopeType must be one of: ${VALID_QA_SCOPE_TYPES.join(', ')}`);
      }
      nextScopeType = candidate;
    }

    let nextWorkspaceId = existing.workspaceId;
    if (nextScopeType === 'global') {
      nextWorkspaceId = null;
    } else if (hasWorkspace) {
      const rawWs = cleanString(options.paperId ?? options.workspaceId);
      if (!rawWs) {
        throw createOperationError('INVALID_ARGUMENT', 'paperId or workspaceId is required when scopeType is "paper"');
      }
      nextWorkspaceId = normalizeAndValidateQaPaperId(libraryStore, rawWs);
    } else if (!nextWorkspaceId) {
      throw createOperationError('INVALID_ARGUMENT', 'paperId or workspaceId is required when switching scopeType to "paper"');
    }

    let nextRagScopeMode = existing.ragScopeMode;
    if (hasRagScopeMode) {
      const candidate = cleanString(options.ragScopeMode).toLowerCase();
      if (!VALID_QA_RAG_SCOPE_MODES.includes(candidate)) {
        throw createOperationError('INVALID_ARGUMENT', `ragScopeMode must be one of: ${VALID_QA_RAG_SCOPE_MODES.join(', ')}`);
      }
      nextRagScopeMode = candidate;
    }

    let nextScopePaperIds = existing.ragScopePaperIds;
    if (hasScopePaperIds) {
      if (!Array.isArray(options.scopePaperIds)) {
        throw createOperationError('INVALID_ARGUMENT', 'scopePaperIds must be an array of paper IDs');
      }
      nextScopePaperIds = [...new Set(
        options.scopePaperIds
          .map((/** @type {unknown} */ id) => normalizeAndValidateQaPaperId(libraryStore, cleanString(id)))
          .filter(Boolean),
      )];
    }

    const updated = qaStore.upsertSession({
      id: existing.id,
      title: existing.title,
      scopeType: nextScopeType,
      workspaceId: nextWorkspaceId,
      ragScopeMode: nextRagScopeMode,
      ragScopePaperIds: nextScopePaperIds,
      createdAt: existing.createdAt,
      updatedAt: Math.max(Date.now(), existing.updatedAt + 1),
    }, { pruneRemovedMessages: false });

    emitExternalWrite(service, 'library', ctx?.transport);

    return withGuardWarning({
      action: 'update_scope',
      sessionId: updated.id,
      updatedAt: updated.updatedAt,
      session: updated,
    }, guard);
  }

  if (action === 'create' || action === 'upsert') {
    const requestedId = cleanString(options.sessionId);
    const existing = requestedId ? qaStore.getSession(requestedId) : null;

    if (action === 'create' && existing) {
      throw createOperationError(
        'QA_SESSION_ALREADY_EXISTS',
        `QA session already exists: ${requestedId}. Use action "upsert" with expectedUpdatedAt to overwrite.`,
        { sessionId: requestedId, currentUpdatedAt: existing.updatedAt },
      );
    }

    if (action === 'upsert') {
      if (!existing) {
        if (options.expectedUpdatedAt !== undefined && options.expectedUpdatedAt !== null) {
          throw createOperationError(
            'QA_SESSION_CONFLICT',
            `QA session ${requestedId || '(new)'} does not exist, but expectedUpdatedAt (${options.expectedUpdatedAt}) was provided.`,
            { sessionId: requestedId || null, expectedUpdatedAt: Number(options.expectedUpdatedAt) },
          );
        }
      } else {
        // Explicit overwrite branch: ALWAYS validate expectedUpdatedAt against existing.updatedAt.
        assertQaSessionVersion(existing.id, options.expectedUpdatedAt, existing.updatedAt, true);
      }
    }

    const now = Date.now();
    const sessionId = existing ? existing.id : (requestedId || `qa_${crypto.randomUUID()}`);

    const rawScopeType = cleanString(options.scopeType).toLowerCase();
    if (rawScopeType && !VALID_QA_SCOPE_TYPES.includes(rawScopeType)) {
      throw createOperationError('INVALID_ARGUMENT', `scopeType must be one of: ${VALID_QA_SCOPE_TYPES.join(', ')}`);
    }

    const rawWorkspace = cleanString(options.paperId ?? options.workspaceId);
    const scopeType = rawScopeType || (rawWorkspace ? 'paper' : (existing?.scopeType || 'global'));
    /** @type {string | null} */
    let workspaceId = null;
    if (scopeType === 'paper') {
      const targetWs = rawWorkspace || existing?.workspaceId || '';
      if (!targetWs) {
        throw createOperationError('INVALID_ARGUMENT', 'paperId or workspaceId is required when scopeType is "paper"');
      }
      workspaceId = normalizeAndValidateQaPaperId(libraryStore, targetWs);
    }

    const rawRagScopeMode = cleanString(options.ragScopeMode).toLowerCase();
    if (rawRagScopeMode && !VALID_QA_RAG_SCOPE_MODES.includes(rawRagScopeMode)) {
      throw createOperationError('INVALID_ARGUMENT', `ragScopeMode must be one of: ${VALID_QA_RAG_SCOPE_MODES.join(', ')}`);
    }
    const ragScopeMode = rawRagScopeMode || existing?.ragScopeMode || 'current';

    let scopePaperIds = existing?.ragScopePaperIds ?? [];
    if (options.scopePaperIds !== undefined) {
      if (!Array.isArray(options.scopePaperIds)) {
        throw createOperationError('INVALID_ARGUMENT', 'scopePaperIds must be an array of paper IDs');
      }
      scopePaperIds = [...new Set(
        options.scopePaperIds
          .map((/** @type {unknown} */ id) => normalizeAndValidateQaPaperId(libraryStore, cleanString(id)))
          .filter(Boolean),
      )];
    }

    const messages = normalizeQaMessagesArgument(options.messages, now);
    const title = cleanString(options.title) || existing?.title || '';
    const updatedAt = existing ? Math.max(now, existing.updatedAt + 1) : now;
    const pruneRemovedMessages = options.pruneRemovedMessages !== false;

    const payload = {
      id: sessionId,
      scopeType,
      workspaceId,
      title,
      ragScopeMode,
      ragScopePaperIds: scopePaperIds,
      ...(options.presetId !== undefined ? { presetId: options.presetId } : {}),
      createdAt: existing ? existing.createdAt : now,
      updatedAt,
      ...(messages !== undefined ? { messages } : {}),
    };

    const saved = qaStore.upsertSession(payload, { pruneRemovedMessages });
    emitExternalWrite(service, 'library', ctx?.transport);

    if (action === 'create') {
      return withGuardWarning({
        action: 'create',
        created: true,
        sessionId: saved.id,
        messageCount: saved.messageCount,
        updatedAt: saved.updatedAt,
        session: saved,
      }, guard);
    }

    return withGuardWarning({
      action: 'upsert',
      mode: existing ? 'overwritten' : 'created',
      created: !existing,
      overwritten: Boolean(existing),
      ...(existing ? { previousUpdatedAt: existing.updatedAt } : {}),
      sessionId: saved.id,
      messageCount: saved.messageCount,
      updatedAt: saved.updatedAt,
      session: saved,
    }, guard);
  }

  // action === 'delete': atomic transaction that counts linked qa_messages before deleting
  const sessionId = cleanString(options.sessionId);
  if (!sessionId) {
    throw createOperationError('INVALID_ARGUMENT', 'manage_qa_sessions action "delete" requires sessionId');
  }

  const deletion = withTransaction(db, () => {
    const existingRow = db.prepare(
      'SELECT id, title, updated_at FROM qa_sessions WHERE id = ?',
    ).get(sessionId);
    if (!existingRow) {
      throw createOperationError('QA_SESSION_NOT_FOUND', `QA session does not exist: ${sessionId}`, { sessionId });
    }

    const currentUpdatedAt = Number(existingRow.updated_at) || 0;
    assertQaSessionVersion(sessionId, options.expectedUpdatedAt, currentUpdatedAt, isVersionRequiredWrite(guard));

    const deletedMessageCount = tableExists(db, 'qa_messages')
      ? (Number(db.prepare('SELECT COUNT(*) AS n FROM qa_messages WHERE session_id = ?').get(sessionId)?.n) || 0)
      : 0;

    if (tableExists(db, 'qa_search_fts')) {
      db.prepare('DELETE FROM qa_search_fts WHERE session_id = ?').run(sessionId);
    }
    if (tableExists(db, 'qa_messages')) {
      db.prepare('DELETE FROM qa_messages WHERE session_id = ?').run(sessionId);
    }
    const res = db.prepare('DELETE FROM qa_sessions WHERE id = ?').run(sessionId);

    return {
      deleted: Number(res.changes) > 0,
      deletedMessageCount,
      title: String(existingRow.title ?? ''),
      previousUpdatedAt: currentUpdatedAt,
    };
  });

  if (deletion.deleted) {
    emitExternalWrite(service, 'library', ctx?.transport);
  }

  return withGuardWarning({
    action: 'delete',
    deleted: deletion.deleted,
    sessionId,
    title: deletion.title,
    deletedMessageCount: deletion.deletedMessageCount,
  }, guard);
}

const MANAGE_ANNOTATIONS_SCHEMA = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['create', 'update', 'delete'],
      description: 'Annotation mutation action: create, update, or delete (soft-delete to trash).',
    },
    annotationId: {
      type: 'string',
      description: 'Annotation note ID (required for update and delete).',
    },
    paperId: {
      type: 'string',
      description: 'Target paper ID (required for create).',
    },
    annotationType: {
      type: 'string',
      enum: ['highlight', 'area'],
      default: 'highlight',
      description: 'For create: annotation type ("highlight" or "area", stored in notes.sqlite via noteStore).',
    },
    title: {
      type: 'string',
      description: 'Optional annotation title.',
    },
    content: {
      type: 'string',
      description: 'Annotation comment/body in Markdown or plain text (do not combine with contentJson).',
    },
    contentJson: {
      type: 'object',
      description: 'Structured Tiptap doc ({ type: "doc", content: [...] }) preserving rich blocks and anchors.',
    },
    excerpt: {
      type: 'string',
      description: 'Highlighted quote or region excerpt text.',
    },
    pageNumber: {
      type: 'integer',
      minimum: 1,
      description: '1-based PDF page number shortcut (merged into pdfLocation).',
    },
    pdfLocation: {
      type: 'object',
      description: 'PDF coordinates object: { pageNumber, boundingRect?, bbox?, bboxCoordinateSystem?, bboxPageSize?, highlightColor?, attachmentId?, contentHash?, sourceRevision? }.',
    },
    highlightColor: {
      type: 'string',
      description: 'Highlight color string (e.g. "#fef08a", "yellow").',
    },
    color: {
      type: 'string',
      description: 'Card accent color string.',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Tags list (leading # stripped).',
    },
    folderId: {
      type: 'string',
      description: 'Note folder ID (empty string clears folder assignment on update).',
    },
    anchors: {
      type: 'array',
      items: { type: 'object' },
      description: 'For create: optional verified source anchors[] (ADR-0002).',
    },
    isFavorite: {
      type: 'boolean',
      description: 'For update: favorite flag.',
    },
    isPinned: {
      type: 'boolean',
      description: 'For update: pinned flag.',
    },
    expectedUpdatedAt: {
      type: 'number',
      description: 'Optimistic lock updatedAt from get_note/search_notes (required in strict parallel mode while app is running).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const MANAGE_QA_SESSIONS_SCHEMA = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['rename', 'update_scope', 'create', 'upsert', 'delete'],
      description: 'QA session mutation action: rename, update_scope, create, upsert (create vs checked overwrite), or delete.',
    },
    sessionId: {
      type: 'string',
      description: 'QA session ID (required for rename, update_scope, delete; optional for create/upsert).',
    },
    title: {
      type: 'string',
      description: 'Session title (required for rename; optional for create/upsert).',
    },
    scopeType: {
      type: 'string',
      enum: ['paper', 'global'],
      description: 'Session scope type ("paper" or "global").',
    },
    paperId: {
      type: 'string',
      description: 'Paper ID for paper-scoped sessions (alias of workspaceId).',
    },
    workspaceId: {
      type: 'string',
      description: 'Workspace ID for paper-scoped sessions (supports paperId or standalone:<path>).',
    },
    ragScopeMode: {
      type: 'string',
      enum: ['current', 'selected', 'library'],
      description: 'RAG retrieval scope mode for the QA session.',
    },
    scopePaperIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Selected paper IDs for multi-paper QA scope.',
    },
    presetId: {
      type: ['string', 'null'],
      description: 'Optional QA model preset ID (pass null to clear).',
    },
    messages: {
      type: 'array',
      items: { type: 'object' },
      description: 'For create/upsert: ordered QA messages [{ id?, role: "user"|"assistant", content, createdAt?, citations?, ... }].',
    },
    pruneRemovedMessages: {
      type: 'boolean',
      default: true,
      description: 'For upsert when messages is provided: true replaces the message list; false merges/appends without removing existing messages.',
    },
    expectedUpdatedAt: {
      type: 'number',
      description: 'Optimistic lock updatedAt from list_qa_sessions/get_qa_session (ALWAYS required when action="upsert" overwrites an existing session; required for rename/update_scope/delete in strict parallel mode).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'annotation.manage',
    domain: 'annotationsAndQaWrite',
    readOnly: false,
    writeClass: 'C',
    inputSchema: MANAGE_ANNOTATIONS_SCHEMA,
    mcpMeta: {
      name: 'manage_annotations',
      description:
        'Create, update, or soft-delete PDF highlight/area annotations in notes.sqlite exclusively via noteStore. Preserves Tiptap content_json, ADR-0002 noteAnchorBlock/noteAnchorLink invariants, optimistic version checks, soft-delete trash recovery, and notes FTS/vector sync.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['annotation', 'manage'],
      summary: 'Create, update, or soft-delete PDF highlight/area annotations',
      supportsJsonl: false,
    },
    handler: (ctx, input) => manageAnnotations(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'qa.manage',
    domain: 'annotationsAndQaWrite',
    readOnly: false,
    writeClass: 'C',
    inputSchema: MANAGE_QA_SESSIONS_SCHEMA,
    mcpMeta: {
      name: 'manage_qa_sessions',
      description:
        'Create, rename, update_scope, upsert (strictly distinguishing creation vs version-checked overwrite), or delete sidebar QA sessions via qaSessionStore (strict UPSERT, zero INSERT OR REPLACE). Delete counts linked qa_messages inside the transaction and returns deletedMessageCount. Syncs FTS and records an external library write.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['qa', 'manage'],
      summary: 'Create, rename, update scope, upsert, or delete QA sessions',
      supportsJsonl: false,
    },
    handler: (ctx, input) => manageQaSessions(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
]);

const ANNOTATIONS_AND_QA_WRITE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'manage_annotations',
    domain: 'annotationsAndQaWrite',
    method: 'manageAnnotations',
    writeClass: 'C',
    conditional: true,
    annotations: ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: MANAGE_ANNOTATIONS_SCHEMA,
  },
  {
    name: 'manage_qa_sessions',
    domain: 'annotationsAndQaWrite',
    method: 'manageQaSessions',
    writeClass: 'C',
    conditional: true,
    annotations: ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: MANAGE_QA_SESSIONS_SCHEMA,
  },
]);

module.exports = {
  ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS,
  ANNOTATIONS_AND_QA_WRITE_TOOL_DEFINITIONS,
  MANAGE_ANNOTATIONS_SCHEMA,
  MANAGE_QA_SESSIONS_SCHEMA,
  manageAnnotations,
  manageQaSessions,
};
