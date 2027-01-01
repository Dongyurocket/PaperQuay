'use strict';

const { ALL_OPERATION_SPECS, bindDomainOperations } = require('../../core/operations/index.cjs');

/**
 * Batch D2 PDF Bookmarks MCP + Operation Catalog domain (2 tools: 1 RO + 1 W):
 * - `list_pdf_bookmarks` (RO): query PDF bookmarks for a paper using a strictly read-only handle
 * - `manage_pdf_bookmarks` (W · Class A/B): upsert or delete bookmarks via `pdfBookmarkStore.cjs`,
 *   recording `markExternalWrite('library')`.
 */

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError } = require('../../core/operationCatalog.cjs');
const {
  createPdfBookmarkStore,
  ensurePdfBookmarkSchema,
} = require('../../backend/pdfBookmarkStore.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const {
  assertRecordVersion,
  cleanString,
  isVersionRequiredWrite,
} = require('./shared.cjs');

const VALID_BOOKMARK_ACTIONS = Object.freeze(['upsert', 'delete']);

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
 * @param {any} row
 */
function mapBookmarkRow(row) {
  return {
    id: String(row.id),
    paperId: String(row.paper_id),
    pageNumber: Number(row.page_number),
    title: String(row.title ?? ''),
    ...(row.color == null ? {} : { color: String(row.color) }),
    ...(row.note == null ? {} : { note: String(row.note) }),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

/**
 * @param {any} service
 * @param {string} [transport]
 */
function emitLibraryExternalWrite(service, transport) {
  if (typeof service?.markExternalWrite === 'function') {
    service.markExternalWrite('library');
    return;
  }
  if (service?.appPaths?.dataDir) {
    try {
      recordExternalWrite(service.appPaths.dataDir, 'library', {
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
 * Tool 21 (RO): `list_pdf_bookmarks`
 * Query all PDF bookmarks for a specified paper (strictly read-only).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function listPdfBookmarks(service, options = {}) {
  const paperId = canonicalPaperId(cleanString(options.paperId));
  if (!paperId) {
    throw createOperationError('INVALID_ARGUMENT', 'list_pdf_bookmarks requires paperId');
  }

  const db = service.getLibraryDb();
  if (!db) {
    return { paperId, bookmarks: [], total: 0 };
  }

  try {
    if (!tableExists(db, 'pdf_bookmarks')) {
      return { paperId, bookmarks: [], total: 0 };
    }
    const rows = db.prepare(`
      SELECT id, paper_id, page_number, title, color, note, created_at, updated_at
      FROM pdf_bookmarks
      WHERE paper_id = ?
      ORDER BY page_number ASC, updated_at ASC, id ASC
    `).all(paperId);
    const bookmarks = rows.map(mapBookmarkRow);
    return {
      paperId,
      bookmarks,
      total: bookmarks.length,
    };
  } finally {
    db.close();
  }
}

/**
 * Tool 22 (W · Class A/B): `manage_pdf_bookmarks`
 * Upsert or delete PDF bookmarks via `pdfBookmarkStore.cjs`, enforcing write guards
 * and recording an external library write.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
function managePdfBookmarks(service, options = {}, ctx = {}) {
  const action = cleanString(options.action).toLowerCase();
  if (!VALID_BOOKMARK_ACTIONS.includes(action)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `action must be one of: ${VALID_BOOKMARK_ACTIONS.join(', ')} (got: ${options.action})`,
      { field: 'action', value: options.action },
    );
  }

  const bookmarkId = cleanString(options.bookmarkId ?? options.id);
  const writeClass = action === 'upsert' && !bookmarkId ? 'A' : 'B';
  const guard = service.writeGuard ?? service.assertWritable(options.allowWhileAppRunning === true, { writeClass });

  const libraryStore = service.getLibraryStore();
  const db = libraryStore.getDatabase();
  ensurePdfBookmarkSchema(db);
  const bookmarkStore = createPdfBookmarkStore({ store: libraryStore });

  if (action === 'upsert') {
    const paperId = canonicalPaperId(cleanString(options.paperId));
    if (!paperId) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_pdf_bookmarks action "upsert" requires paperId');
    }
    if (!libraryStore.getPaper(paperId)) {
      throw createOperationError('PAPER_NOT_FOUND', `Paper does not exist: ${paperId}`, { paperId });
    }

    const pageNumber = Number(options.pageNumber);
    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_pdf_bookmarks action "upsert" requires pageNumber >= 1');
    }
    const title = cleanString(options.title);
    if (!title) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_pdf_bookmarks action "upsert" requires a non-empty title');
    }

    const prior = bookmarkId
      ? db.prepare('SELECT id, paper_id, updated_at FROM pdf_bookmarks WHERE id = ?').get(bookmarkId)
      : null;
    if (prior) {
      if (String(prior.paper_id) !== paperId) {
        throw createOperationError(
          'BOOKMARK_PAPER_MISMATCH',
          `Bookmark ${bookmarkId} belongs to another paper (${prior.paper_id})`,
          { bookmarkId, paperId, ownerPaperId: prior.paper_id },
        );
      }
      assertRecordVersion(
        'paper',
        bookmarkId,
        options.expectedUpdatedAt,
        Number(prior.updated_at),
        isVersionRequiredWrite(guard),
      );
    }

    /** @type {Record<string, any>} */
    const input = {
      ...(bookmarkId ? { id: bookmarkId } : {}),
      paperId,
      pageNumber,
      title,
    };
    if (options.color !== undefined) {
      input.color = options.color === null ? null : cleanString(options.color) || null;
    }
    if (options.note !== undefined) {
      input.note = options.note === null ? null : String(options.note);
    }

    const bookmark = bookmarkStore.upsert(input);
    emitLibraryExternalWrite(service, ctx?.transport);

    return withGuardWarning({
      action: 'upsert',
      created: !prior,
      bookmark,
      bookmarkId: bookmark.id,
      updatedAt: bookmark.updatedAt,
    }, guard);
  }

  // action === 'delete'
  if (!bookmarkId) {
    throw createOperationError('INVALID_ARGUMENT', 'manage_pdf_bookmarks action "delete" requires bookmarkId');
  }
  const existing = db.prepare('SELECT id, paper_id, updated_at FROM pdf_bookmarks WHERE id = ?').get(bookmarkId);
  if (!existing) {
    throw createOperationError('BOOKMARK_NOT_FOUND', `PDF bookmark does not exist: ${bookmarkId}`, { bookmarkId });
  }

  assertRecordVersion(
    'paper',
    bookmarkId,
    options.expectedUpdatedAt,
    Number(existing.updated_at),
    isVersionRequiredWrite(guard),
  );

  const deleted = bookmarkStore.delete({ id: bookmarkId });
  if (deleted) {
    emitLibraryExternalWrite(service, ctx?.transport);
  }

  return withGuardWarning({
    action: 'delete',
    deleted,
    bookmarkId,
    paperId: String(existing.paper_id),
  }, guard);
}

const LIST_PDF_BOOKMARKS_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'list_pdf_bookmarks').inputSchema;

const MANAGE_PDF_BOOKMARKS_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'manage_pdf_bookmarks').inputSchema;

const { operationDefinitions: PDF_BOOKMARKS_OPERATION_DEFINITIONS, toolDefinitions: PDF_BOOKMARKS_TOOL_DEFINITIONS } = bindDomainOperations('pdfBookmarks', {
  "list_pdf_bookmarks": (ctx, input) => listPdfBookmarks(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  "manage_pdf_bookmarks": (ctx, input) => managePdfBookmarks(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
});

module.exports = {
  LIST_PDF_BOOKMARKS_SCHEMA,
  MANAGE_PDF_BOOKMARKS_SCHEMA,
  PDF_BOOKMARKS_OPERATION_DEFINITIONS,
  PDF_BOOKMARKS_TOOL_DEFINITIONS,
  listPdfBookmarks,
  managePdfBookmarks,
};
