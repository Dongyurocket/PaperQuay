'use strict';

const { ALL_OPERATION_SPECS, bindDomainOperations } = require('../../core/operations/index.cjs');

/**
 * Batch D4 Attachment Extras MCP + Operation Catalog domain (strictly read-only):
 * - `list_attachment_history` (RO)
 * - `find_pdf_candidates` (RO)
 */

const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError } = require('../../core/operationCatalog.cjs');
const { safeRealpathSync } = require('../../shared/pathUtils.cjs');
const {
  findAttachmentsByStoredPathInDb,
  getPaperFromDb,
  loadLibrarySettingsFromDb,
} = require('../../backend/libraryDatabaseStore.cjs');
const { createPathPolicy, hasUnsafePathSyntax, isUncPath } = require('../../backend/pathPolicy.cjs');
const pdfAttachmentHistory = require('../../backend/pdfAttachmentHistory.cjs');
const pdfQuality = require('../../backend/pdfQuality.cjs');
const { boundedInt, cleanString, getTableColumns } = require('./shared.cjs');

/**
 * Build a strictly read-only store shim around a read-only `library.sqlite` connection.
 * @param {any} db
 */
function createReadOnlyAttachmentStore(db) {
  return {
    getDatabase: () => db,
    getPaper(/** @type {string} */ paperId) {
      if (!db) return null;
      try {
        return getPaperFromDb(db, paperId);
      } catch {
        return null;
      }
    },
    loadSettings() {
      if (!db) return {};
      try {
        return loadLibrarySettingsFromDb(db);
      } catch {
        return {};
      }
    },
    findAttachmentsByStoredPath(/** @type {string} */ storedPath) {
      if (!db) return [];
      try {
        return findAttachmentsByStoredPathInDb(db, storedPath);
      } catch {
        return [];
      }
    },
    isKnownAttachmentLocation(/** @type {string} */ filePath) {
      if (!db || getTableColumns(db, 'attachments').size === 0) return false;
      const target = cleanString(filePath);
      if (!target) return false;
      const resolved = path.resolve(target).toLowerCase();
      try {
        const rows = db.prepare('SELECT stored_path AS storedPath, original_path AS originalPath FROM attachments').all();
        for (const row of rows) {
          for (const candidate of [row.storedPath, row.originalPath]) {
            const c = cleanString(candidate);
            if (!c) continue;
            const resolvedCand = path.resolve(c).toLowerCase();
            const dirPrefix = `${path.dirname(resolvedCand)}${path.sep}`;
            if (resolved === resolvedCand || resolved.startsWith(dirPrefix)) {
              return true;
            }
          }
        }
      } catch {}
      return false;
    },
  };
}

/**
 * Build a read-only context (`store`, `pathPolicy`, `appPaths`) for attachment inspection.
 * Never mutates the database or filesystem.
 * @param {any} service
 * @param {any} db
 */
function createReadOnlyAttachmentContext(service, db) {
  const roStore = createReadOnlyAttachmentStore(db);
  const pathPolicy = service.pathPolicy ?? createPathPolicy({
    appPaths: service.appPaths,
    store: roStore,
  });
  return {
    appPaths: service.appPaths,
    store: roStore,
    pathPolicy,
  };
}

/**
 * Tool 1 (RO): `list_attachment_history`
 * Query detached / historical PDF attachment records for a paper (`pdf_attachment_history`).
 *
 * @param {any} service
 * @param {{ paperId?: string; detachedOnly?: boolean; limit?: number; offset?: number }} [options]
 */
async function listAttachmentHistory(service, options = {}) {
  const paperId = canonicalPaperId(options.paperId);
  if (!paperId) {
    throw createOperationError('INVALID_ARGUMENT', 'paperId is required');
  }
  const detachedOnly = options.detachedOnly === true;
  const limit = boundedInt(options.limit, 50, 1, 200);
  const offset = boundedInt(options.offset, 0, 0, 1_000_000);

  const db = service.getLibraryDb();
  if (!db) {
    return {
      available: false,
      paperId,
      detachedOnly,
      entries: [],
      total: 0,
      matchedTotal: 0,
      offset,
      limit,
      hasMore: false,
      nextOffset: null,
    };
  }

  try {
    if (getTableColumns(db, 'papers').size > 0) {
      const exists = db.prepare('SELECT 1 FROM papers WHERE id = ?').get(paperId);
      if (!exists) {
        throw createOperationError('PAPER_NOT_FOUND', `Paper does not exist: ${paperId}`, { paperId });
      }
    }

    const roContext = createReadOnlyAttachmentContext(service, db);
    const allEntries = await pdfAttachmentHistory.listAttachmentHistory(roContext, {
      paperId,
      detachedOnly,
    });
    const page = allEntries.slice(offset, offset + limit);
    const hasMore = offset + page.length < allEntries.length;

    return {
      available: true,
      paperId,
      detachedOnly,
      entries: page,
      total: page.length,
      matchedTotal: allEntries.length,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? offset + page.length : null,
    };
  } finally {
    db.close();
  }
}

/**
 * Tool 2 (RO): `find_pdf_candidates`
 * Search authorized / configured local directories read-only for PDF files matching
 * a paper's bibliographic identity. Never writes to disk and strictly rejects path
 * escapes, symlinks escaping authorized roots, UNC paths, and unauthorized directories.
 *
 * @param {any} service
 * @param {{ paperId?: string; directory?: string; source?: string; cursor?: number; limit?: number }} [options]
 */
async function findPdfCandidates(service, options = {}) {
  const paperId = canonicalPaperId(options.paperId);
  if (!paperId) {
    throw createOperationError('INVALID_ARGUMENT', 'paperId is required');
  }

  const source = cleanString(options.source).toLowerCase() || 'local';
  if (source !== 'local' && source !== 'zotero') {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `source must be 'local' or 'zotero' (got: ${options.source})`,
    );
  }

  const cursor = boundedInt(options.cursor, 0, 0, 1_000_000);
  const limit = boundedInt(options.limit, 10, 1, 50);

  const db = service.getLibraryDb();
  if (!db) {
    throw createOperationError('LIBRARY_UNAVAILABLE', 'Library database is not available.');
  }

  try {
    const roContext = createReadOnlyAttachmentContext(service, db);
    const paper = roContext.store.getPaper(paperId);
    if (!paper) {
      throw createOperationError('PAPER_NOT_FOUND', `Paper does not exist: ${paperId}`, { paperId });
    }

    const settings = roContext.store.loadSettings();
    const rawDirectory = cleanString(options.directory)
      || cleanString(settings?.storageDir)
      || path.join(service.appPaths.dataDir, 'paperquay-data');

    if (!rawDirectory || !path.isAbsolute(rawDirectory) || isUncPath(rawDirectory) || hasUnsafePathSyntax(rawDirectory)) {
      throw createOperationError(
        'PATH_NOT_AUTHORIZED',
        `Directory path is not an allowed absolute local path: ${rawDirectory}`,
        { directory: rawDirectory },
      );
    }

    // Reject path traversal syntax before normalization so escape attempts are denied explicitly.
    const rawSegments = rawDirectory.split(/[\\/]+/);
    if (rawSegments.includes('..')) {
      throw createOperationError(
        'PATH_ESCAPE_REJECTED',
        `Path traversal segments ("..") are not allowed in directory: ${rawDirectory}`,
        { directory: rawDirectory },
      );
    }

    if (!roContext.pathPolicy.isReadAllowed(rawDirectory)) {
      throw createOperationError(
        'PATH_NOT_AUTHORIZED',
        `Directory is outside configured or approved read roots: ${rawDirectory}`,
        { directory: rawDirectory },
      );
    }

    let realDir;
    try {
      const lstat = fs.lstatSync(rawDirectory);
      if (lstat.isSymbolicLink()) {
        // Resolve symlink target and verify it stays within an authorized root.
        realDir = safeRealpathSync(rawDirectory);
        if (!roContext.pathPolicy.isReadAllowed(realDir)) {
          throw createOperationError(
            'PATH_ESCAPE_REJECTED',
            `Symbolic link directory escapes authorized read roots: ${rawDirectory}`,
            { directory: rawDirectory },
          );
        }
      } else {
        realDir = safeRealpathSync(rawDirectory);
      }
    } catch (error) {
      if (error && typeof error === 'object' && /** @type {any} */ (error).code === 'PATH_ESCAPE_REJECTED') {
        throw error;
      }
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw createOperationError('DIRECTORY_NOT_FOUND', `Directory does not exist: ${rawDirectory}`, { directory: rawDirectory });
      }
      throw createOperationError('PATH_NOT_AUTHORIZED', `Cannot inspect directory: ${rawDirectory}`, { directory: rawDirectory });
    }

    if (isUncPath(realDir) || !roContext.pathPolicy.isReadAllowed(realDir)) {
      throw createOperationError(
        'PATH_ESCAPE_REJECTED',
        `Resolved directory is outside authorized read roots: ${rawDirectory}`,
        { directory: rawDirectory },
      );
    }

    const result = await pdfQuality.findPdfCandidates(roContext, {
      paperId,
      directory: realDir,
      source,
      cursor,
      limit,
    });

    return {
      paperId,
      directory: realDir,
      source,
      candidates: result.candidates,
      total: result.total,
      cursor,
      limit,
      nextCursor: result.nextCursor,
      hasMore: result.nextCursor !== null,
      warnings: result.warnings,
      directoryFingerprint: result.directoryFingerprint,
    };
  } finally {
    db.close();
  }
}

const LIST_ATTACHMENT_HISTORY_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'list_attachment_history').inputSchema;

const FIND_PDF_CANDIDATES_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'find_pdf_candidates').inputSchema;

const { operationDefinitions: ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS, toolDefinitions: ATTACHMENT_EXTRAS_TOOL_DEFINITIONS } = bindDomainOperations('attachmentExtras', {
  "list_attachment_history": (ctx, input) => listAttachmentHistory(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  "find_pdf_candidates": (ctx, input) => findPdfCandidates(ctx.service, /** @type {Record<string, any>} */ (input || {})),
});

module.exports = {
  ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS,
  ATTACHMENT_EXTRAS_TOOL_DEFINITIONS,
  FIND_PDF_CANDIDATES_SCHEMA,
  LIST_ATTACHMENT_HISTORY_SCHEMA,
  findPdfCandidates,
  listAttachmentHistory,
};
