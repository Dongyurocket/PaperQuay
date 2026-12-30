'use strict';

/**
 * Batch D4 Attachment Extras MCP + Operation Catalog domain (strictly read-only):
 * - `list_attachment_history` (RO)
 * - `find_pdf_candidates` (RO)
 */

const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, defineOperation } = require('../../core/operationCatalog.cjs');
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

const LIST_ATTACHMENT_HISTORY_SCHEMA = {
  type: 'object',
  required: ['paperId'],
  properties: {
    paperId: {
      type: 'string',
      description: 'Paper ID whose historical / detached PDF attachment records should be listed.',
    },
    detachedOnly: {
      type: 'boolean',
      default: false,
      description: 'Return only detached (no longer active) historical attachment entries (default false).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      default: 50,
      description: 'Maximum entries to return (1-200, default 50).',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Pagination offset (default 0).',
    },
  },
};

const FIND_PDF_CANDIDATES_SCHEMA = {
  type: 'object',
  required: ['paperId'],
  properties: {
    paperId: {
      type: 'string',
      description: 'Paper ID to match local candidate PDFs against.',
    },
    directory: {
      type: 'string',
      description: 'Optional absolute path to an authorized local directory to scan (defaults to configured storageDir).',
    },
    source: {
      type: 'string',
      enum: ['local', 'zotero'],
      default: 'local',
      description: "Scan source mode: 'local' (recursive) or 'zotero' (shallow subdirectories). Default 'local'.",
    },
    cursor: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Pagination cursor for scanning large directories (default 0).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: 10,
      description: 'Maximum PDF files to inspect per page (1-50, default 10).',
    },
  },
};

const ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'attachment.history',
    domain: 'attachmentExtras',
    readOnly: true,
    writeClass: 'read',
    inputSchema: LIST_ATTACHMENT_HISTORY_SCHEMA,
    mcpMeta: {
      name: 'list_attachment_history',
      description:
        'List historical and detached PDF attachment change records for a paper (aligned with pdf_attachment_history), including hash verification status and locator review counts (read-only).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['attachment', 'history'],
      summary: 'List historical and detached PDF attachment records for a paper',
      supportsJsonl: false,
    },
    handler: (ctx, input) => listAttachmentHistory(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'attachment.candidates',
    domain: 'attachmentExtras',
    readOnly: true,
    writeClass: 'read',
    inputSchema: FIND_PDF_CANDIDATES_SCHEMA,
    mcpMeta: {
      name: 'find_pdf_candidates',
      description:
        'Read-only scan of a configured or authorized local directory for PDF files matching a paper by title, DOI, authors, and page count. Strictly rejects path escapes and never modifies disk.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['attachment', 'candidates'],
      summary: 'Search authorized local directories for candidate PDFs matching a paper',
      supportsJsonl: false,
    },
    handler: (ctx, input) => findPdfCandidates(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
]);

const ATTACHMENT_EXTRAS_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'list_attachment_history',
    domain: 'attachmentExtras',
    method: 'listAttachmentHistory',
    writeClass: 'read',
    annotations: ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: LIST_ATTACHMENT_HISTORY_SCHEMA,
  },
  {
    name: 'find_pdf_candidates',
    domain: 'attachmentExtras',
    method: 'findPdfCandidates',
    writeClass: 'read',
    annotations: ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: FIND_PDF_CANDIDATES_SCHEMA,
  },
]);

module.exports = {
  ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS,
  ATTACHMENT_EXTRAS_TOOL_DEFINITIONS,
  FIND_PDF_CANDIDATES_SCHEMA,
  LIST_ATTACHMENT_HISTORY_SCHEMA,
  findPdfCandidates,
  listAttachmentHistory,
};
