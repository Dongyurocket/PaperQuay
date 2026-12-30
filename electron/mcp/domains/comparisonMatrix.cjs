'use strict';

/**
 * Batch D2 Comparison Matrix MCP + Operation Catalog domain (2 tools: 1 RO + 1 W):
 * - `list_comparison_matrices` (RO): list all matrices or inspect a single matrix with columns & cells
 * - `manage_comparison_matrix` (W · Class A/B): create, update_cell, delete, export (Markdown/CSV/LaTeX)
 *
 * Strictly read-only queries use `service.getLibraryDb()` and never instantiate the
 * writable matrix store (which resets interrupted `'running'` cells on startup).
 * Write mutations reuse `electron/backend/comparisonMatrixStore.cjs` and record
 * `markExternalWrite('library')`.
 */

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, defineOperation } = require('../../core/operationCatalog.cjs');
const {
  createComparisonMatrixStore,
  ensureComparisonMatrixSchema,
} = require('../../backend/comparisonMatrixStore.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const {
  assertRecordVersion,
  boundedInt,
  cleanString,
  isVersionRequiredWrite,
} = require('./shared.cjs');

const VALID_MATRIX_ACTIONS = Object.freeze(['create', 'update_cell', 'delete', 'export']);
const VALID_EXPORT_FORMATS = Object.freeze(['markdown', 'csv', 'latex-booktabs']);

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
  default: false,
};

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
 * @param {any} row
 */
function mapMatrixRow(row) {
  return {
    id: String(row.id),
    title: String(row.title ?? ''),
    paperIds: parseJsonSafe(row.paper_ids, []),
    columns: parseJsonSafe(row.columns_json, []),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

/**
 * @param {any} row
 */
function mapCellRow(row) {
  return {
    id: String(row.id),
    matrixId: String(row.matrix_id),
    paperId: String(row.paper_id),
    columnId: String(row.column_id),
    value: String(row.value ?? ''),
    quote: row.quote ?? null,
    pageIndex: row.page_index === null || row.page_index === undefined ? null : Number(row.page_index),
    blockId: row.block_id ?? null,
    status: String(row.status || 'idle'),
    error: row.error ?? null,
    editedByUser: Boolean(row.edited_by_user),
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
 * Tool 19 (RO): `list_comparison_matrices`
 * List all comparison matrices, or pass `matrixId` to read full column definitions and cells.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function listComparisonMatrices(service, options = {}) {
  const matrixId = cleanString(options.matrixId);
  const limit = boundedInt(options.limit, 50, 1, 200);
  const offset = boundedInt(options.offset, 0, 0, 1_000_000);

  const db = service.getLibraryDb();
  if (!db) {
    if (matrixId) {
      throw createOperationError('MATRIX_NOT_FOUND', `Comparison matrix does not exist: ${matrixId}`, { matrixId });
    }
    return { matrices: [], total: 0, matchedTotal: 0, offset, limit, hasMore: false, nextOffset: null };
  }

  try {
    if (!tableExists(db, 'comparison_matrices')) {
      if (matrixId) {
        throw createOperationError('MATRIX_NOT_FOUND', `Comparison matrix does not exist: ${matrixId}`, { matrixId });
      }
      return { matrices: [], total: 0, matchedTotal: 0, offset, limit, hasMore: false, nextOffset: null };
    }

    if (matrixId) {
      const row = db.prepare('SELECT * FROM comparison_matrices WHERE id = ?').get(matrixId);
      if (!row) {
        throw createOperationError('MATRIX_NOT_FOUND', `Comparison matrix does not exist: ${matrixId}`, { matrixId });
      }
      const matrix = mapMatrixRow(row);
      const cells = tableExists(db, 'comparison_matrix_cells')
        ? db.prepare('SELECT * FROM comparison_matrix_cells WHERE matrix_id = ? ORDER BY rowid ASC').all(matrixId).map(mapCellRow)
        : [];
      return {
        matrix,
        cells,
        cellCount: cells.length,
      };
    }

    const matchedTotal = Number(db.prepare('SELECT COUNT(*) AS n FROM comparison_matrices').get()?.n) || 0;
    const rows = db.prepare(`
      SELECT *
      FROM comparison_matrices
      ORDER BY updated_at DESC, id ASC
      LIMIT ? OFFSET ?
    `).all(limit, offset);

    /** @type {Map<string, { cellCount: number; doneCount: number }>} */
    const cellStatsByMatrix = new Map();
    if (rows.length > 0 && tableExists(db, 'comparison_matrix_cells')) {
      const ids = rows.map((/** @type {any} */ r) => String(r.id));
      const placeholders = ids.map(() => '?').join(', ');
      const statRows = db.prepare(`
        SELECT
          matrix_id AS matrixId,
          COUNT(*) AS cellCount,
          SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS doneCount
        FROM comparison_matrix_cells
        WHERE matrix_id IN (${placeholders})
        GROUP BY matrix_id
      `).all(...ids);
      for (const s of statRows) {
        cellStatsByMatrix.set(String(s.matrixId), {
          cellCount: Number(s.cellCount) || 0,
          doneCount: Number(s.doneCount) || 0,
        });
      }
    }

    const matrices = rows.map((/** @type {any} */ row) => {
      const mapped = mapMatrixRow(row);
      const stats = cellStatsByMatrix.get(mapped.id) ?? { cellCount: 0, doneCount: 0 };
      return {
        ...mapped,
        cellCount: stats.cellCount,
        completedCellCount: stats.doneCount,
      };
    });

    const hasMore = offset + matrices.length < matchedTotal;
    return {
      matrices,
      total: matrices.length,
      matchedTotal,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? offset + matrices.length : null,
    };
  } finally {
    db.close();
  }
}

/**
 * Tool 20 (W · Class A/B): `manage_comparison_matrix`
 * Create, update a cell, delete, or export a comparison matrix via `comparisonMatrixStore.cjs`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
function manageComparisonMatrix(service, options = {}, ctx = {}) {
  const action = cleanString(options.action).toLowerCase();
  if (!VALID_MATRIX_ACTIONS.includes(action)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `action must be one of: ${VALID_MATRIX_ACTIONS.join(', ')} (got: ${options.action})`,
      { field: 'action', value: options.action },
    );
  }

  const writeClass = action === 'create' ? 'A' : 'B';
  const guard = service.writeGuard ?? service.assertWritable(options.allowWhileAppRunning === true, { writeClass });

  const libraryStore = service.getLibraryStore();
  const db = libraryStore.getDatabase();
  ensureComparisonMatrixSchema(db);
  const matrixStore = createComparisonMatrixStore({ store: libraryStore });

  if (action === 'create') {
    const title = cleanString(options.title);
    if (!title) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_comparison_matrix action "create" requires a non-empty title');
    }
    if (!Array.isArray(options.paperIds) || options.paperIds.length === 0) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_comparison_matrix action "create" requires a non-empty paperIds array');
    }
    const paperIds = options.paperIds.map((/** @type {unknown} */ raw) => canonicalPaperId(cleanString(raw))).filter(Boolean);
    if (paperIds.length !== options.paperIds.length || new Set(paperIds).size !== paperIds.length) {
      throw createOperationError('INVALID_ARGUMENT', 'paperIds must contain distinct, non-empty paper IDs');
    }
    for (const paperId of paperIds) {
      if (!libraryStore.getPaper(paperId)) {
        throw createOperationError('PAPER_NOT_FOUND', `Paper does not exist: ${paperId}`, { paperId });
      }
    }

    if (!Array.isArray(options.columns) || options.columns.length === 0) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_comparison_matrix action "create" requires a non-empty columns array');
    }
    const columns = options.columns.map((/** @type {any} */ col, /** @type {number} */ idx) => {
      if (!col || typeof col !== 'object' || Array.isArray(col)) {
        throw createOperationError('INVALID_ARGUMENT', `columns[${idx}] must be an object`);
      }
      const id = cleanString(col.id);
      const label = cleanString(col.label);
      if (!id || !label) {
        throw createOperationError('INVALID_ARGUMENT', `columns[${idx}] requires non-empty id and label`);
      }
      return {
        id,
        label,
        ...(typeof col.prompt === 'string' && col.prompt.trim() ? { prompt: col.prompt.trim() } : {}),
      };
    });
    if (new Set(columns.map((c) => c.id)).size !== columns.length) {
      throw createOperationError('INVALID_ARGUMENT', 'columns must have distinct id values');
    }

    const matrix = matrixStore.create({ title, paperIds, columns });
    const full = matrixStore.get(matrix.id);
    emitLibraryExternalWrite(service, ctx?.transport);

    return withGuardWarning({
      action: 'create',
      matrix: full.matrix,
      matrixId: full.matrix.id,
      cells: full.cells,
      updatedAt: full.matrix.updatedAt,
    }, guard);
  }

  const matrixId = cleanString(options.matrixId);
  if (!matrixId) {
    throw createOperationError('INVALID_ARGUMENT', `manage_comparison_matrix action "${action}" requires matrixId`);
  }

  /** @type {{ matrix: any; cells: any[] }} */
  let existing;
  try {
    existing = matrixStore.get(matrixId);
  } catch {
    throw createOperationError('MATRIX_NOT_FOUND', `Comparison matrix does not exist: ${matrixId}`, { matrixId });
  }

  if (action === 'update_cell') {
    const paperId = canonicalPaperId(cleanString(options.paperId));
    const columnId = cleanString(options.columnId);
    if (!paperId || !columnId) {
      throw createOperationError('INVALID_ARGUMENT', 'manage_comparison_matrix action "update_cell" requires paperId and columnId');
    }
    if (typeof options.value !== 'string') {
      throw createOperationError('INVALID_ARGUMENT', 'manage_comparison_matrix action "update_cell" requires string value');
    }

    const existingCell = existing.cells.find((c) => c.paperId === paperId && c.columnId === columnId);
    if (!existingCell) {
      throw createOperationError(
        'MATRIX_CELL_NOT_FOUND',
        `Cell (${paperId}, ${columnId}) does not exist in matrix ${matrixId}`,
        { matrixId, paperId, columnId },
      );
    }

    // Check optimistic version against either cell.updatedAt or matrix.updatedAt when provided/required.
    if (options.expectedUpdatedAt !== undefined && options.expectedUpdatedAt !== null) {
      const expected = Number(options.expectedUpdatedAt);
      if (expected !== Number(existing.matrix.updatedAt) && expected !== Number(existingCell.updatedAt)) {
        assertRecordVersion('paper', matrixId, expected, existing.matrix.updatedAt, true);
      }
    } else if (isVersionRequiredWrite(guard)) {
      assertRecordVersion('paper', matrixId, undefined, existing.matrix.updatedAt, true);
    }

    /** @type {Record<string, any>} */
    const patch = {
      matrixId,
      paperId,
      columnId,
      value: options.value,
      editedByUser: options.editedByUser === undefined ? true : Boolean(options.editedByUser),
    };
    if (options.quote !== undefined) {
      patch.quote = options.quote === null ? null : String(options.quote);
    }
    if (options.pageIndex !== undefined) {
      if (options.pageIndex === null) {
        patch.pageIndex = null;
      } else {
        const pageIdx = Number(options.pageIndex);
        if (!Number.isInteger(pageIdx) || pageIdx < 0) {
          throw createOperationError('INVALID_ARGUMENT', 'pageIndex must be a non-negative integer or null');
        }
        patch.pageIndex = pageIdx;
      }
    }
    if (options.blockId !== undefined) {
      patch.blockId = options.blockId === null ? null : cleanString(options.blockId) || null;
    }

    const cell = matrixStore.updateCell(patch);
    const updatedMatrix = matrixStore.get(matrixId).matrix;
    emitLibraryExternalWrite(service, ctx?.transport);

    return withGuardWarning({
      action: 'update_cell',
      matrixId,
      cell,
      updatedAt: updatedMatrix.updatedAt,
    }, guard);
  }

  if (action === 'delete') {
    assertRecordVersion(
      'paper',
      matrixId,
      options.expectedUpdatedAt,
      existing.matrix.updatedAt,
      isVersionRequiredWrite(guard),
    );
    const deleted = matrixStore.delete({ id: matrixId });
    if (deleted) {
      emitLibraryExternalWrite(service, ctx?.transport);
    }
    return withGuardWarning({
      action: 'delete',
      deleted,
      matrixId,
      title: existing.matrix.title,
    }, guard);
  }

  // action === 'export'
  const format = cleanString(options.format).toLowerCase() || 'markdown';
  if (!VALID_EXPORT_FORMATS.includes(format)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `export format must be one of: ${VALID_EXPORT_FORMATS.join(', ')} (got: ${options.format})`,
      { field: 'format', value: options.format },
    );
  }
  const exported = matrixStore.export({ matrixId, format, noteTitle: undefined });
  return withGuardWarning({
    action: 'export',
    matrixId,
    title: existing.matrix.title,
    format: exported.format,
    content: exported.content,
  }, guard);
}

const LIST_COMPARISON_MATRICES_SCHEMA = {
  type: 'object',
  properties: {
    matrixId: {
      type: 'string',
      description: 'Optional matrix ID. When provided, returns full column definitions and all cell entries for that matrix.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      default: 50,
      description: 'Maximum matrices returned when listing (1-200, default 50).',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Pagination offset when listing (default 0).',
    },
  },
};

const MANAGE_COMPARISON_MATRIX_SCHEMA = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['create', 'update_cell', 'delete', 'export'],
      description: 'Action to perform: create, update_cell, delete, or export (Markdown/CSV/LaTeX text).',
    },
    matrixId: {
      type: 'string',
      description: 'Target matrix ID (required for update_cell, delete, export).',
    },
    title: {
      type: 'string',
      description: 'For create: title of the comparison matrix.',
    },
    paperIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'For create: distinct library paper IDs to include as rows.',
    },
    columns: {
      type: 'array',
      items: { type: 'object' },
      description: 'For create: distinct column specs [{ id, label, prompt? }].',
    },
    paperId: {
      type: 'string',
      description: 'For update_cell: row paper ID.',
    },
    columnId: {
      type: 'string',
      description: 'For update_cell: target column ID.',
    },
    value: {
      type: 'string',
      description: 'For update_cell: cell text value.',
    },
    quote: {
      type: ['string', 'null'],
      description: 'For update_cell: optional supporting quote excerpt.',
    },
    pageIndex: {
      type: ['integer', 'null'],
      minimum: 0,
      description: 'For update_cell: optional 0-based page index for provenance.',
    },
    blockId: {
      type: ['string', 'null'],
      description: 'For update_cell: optional MinerU block ID for provenance.',
    },
    editedByUser: {
      type: 'boolean',
      default: true,
      description: 'For update_cell: mark cell as user/agent-curated (default true).',
    },
    format: {
      type: 'string',
      enum: ['markdown', 'csv', 'latex-booktabs'],
      default: 'markdown',
      description: 'For export: text output format (markdown, csv, or latex-booktabs).',
    },
    expectedUpdatedAt: {
      type: 'number',
      description: 'Optimistic lock timestamp read from list_comparison_matrices (required for update_cell/delete in strict parallel mode while app is running).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const COMPARISON_MATRIX_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'matrix.list',
    domain: 'comparisonMatrix',
    readOnly: true,
    writeClass: 'read',
    inputSchema: LIST_COMPARISON_MATRICES_SCHEMA,
    mcpMeta: {
      name: 'list_comparison_matrices',
      description:
        'Read-only listing of PaperQuay literature comparison matrices. Pass matrixId to return the full column definitions and every populated or idle cell.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['matrix', 'list'],
      summary: 'List literature comparison matrices or inspect one matrix with cells',
      supportsJsonl: false,
    },
    handler: (ctx, input) => listComparisonMatrices(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'matrix.manage',
    domain: 'comparisonMatrix',
    readOnly: false,
    writeClass: 'B',
    inputSchema: MANAGE_COMPARISON_MATRIX_SCHEMA,
    mcpMeta: {
      name: 'manage_comparison_matrix',
      description:
        'Create, update a cell, delete, or export (Markdown/CSV/LaTeX) a literature comparison matrix via comparisonMatrixStore. Records an external library write on mutations.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['matrix', 'manage'],
      summary: 'Create, update cells, delete, or export a comparison matrix',
      supportsJsonl: false,
    },
    handler: (ctx, input) => manageComparisonMatrix(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
]);

const COMPARISON_MATRIX_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'list_comparison_matrices',
    domain: 'comparisonMatrix',
    method: 'listComparisonMatrices',
    writeClass: 'read',
    annotations: COMPARISON_MATRIX_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: COMPARISON_MATRIX_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: LIST_COMPARISON_MATRICES_SCHEMA,
  },
  {
    name: 'manage_comparison_matrix',
    domain: 'comparisonMatrix',
    method: 'manageComparisonMatrix',
    writeClass: 'B',
    conditional: true,
    annotations: COMPARISON_MATRIX_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: COMPARISON_MATRIX_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: MANAGE_COMPARISON_MATRIX_SCHEMA,
  },
]);

module.exports = {
  COMPARISON_MATRIX_OPERATION_DEFINITIONS,
  COMPARISON_MATRIX_TOOL_DEFINITIONS,
  LIST_COMPARISON_MATRICES_SCHEMA,
  MANAGE_COMPARISON_MATRIX_SCHEMA,
  listComparisonMatrices,
  manageComparisonMatrix,
};
