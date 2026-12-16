'use strict';

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { boundedInt, cleanString, isVersionRequiredWrite } = require('./shared.cjs');

/** @returns {any} */
function loadGraphRelationStore() {
  return require('../../backend/graphRelationStore.cjs');
}

const MAX_MCP_BATCH_CREATE = 100;

/**
 * Normalize a graph node ID: accepts `paper:<id>`, `note:<id>`, `native-library:<id>`, or bare `<paperId>`.
 * @param {unknown} rawValue
 * @returns {{ nodeId: string; kind: 'paper' | 'note'; rawId: string } | null}
 */
function normalizeGraphNodeId(rawValue) {
  const raw = cleanString(rawValue);
  if (!raw) return null;
  if (raw.startsWith('paper:')) {
    const paperId = canonicalPaperId(raw.slice('paper:'.length));
    return paperId ? { nodeId: `paper:${paperId}`, kind: 'paper', rawId: paperId } : null;
  }
  if (raw.startsWith('note:')) {
    const noteId = cleanString(raw.slice('note:'.length));
    return noteId ? { nodeId: `note:${noteId}`, kind: 'note', rawId: noteId } : null;
  }
  if (raw.startsWith('native-library:')) {
    const paperId = canonicalPaperId(raw);
    return paperId ? { nodeId: `paper:${paperId}`, kind: 'paper', rawId: paperId } : null;
  }
  if (raw.includes(':')) {
    return null;
  }
  const paperId = canonicalPaperId(raw);
  return paperId ? { nodeId: `paper:${paperId}`, kind: 'paper', rawId: paperId } : null;
}

/**
 * Check whether a normalized paper/note node exists in the local databases.
 * @param {any} service
 * @param {{ nodeId: string; kind: 'paper' | 'note'; rawId: string }} node
 */
function assertGraphNodeExists(service, node) {
  if (node.kind === 'paper') {
    if (!service.paperExists(node.rawId)) {
      throw Object.assign(new Error(`Graph paper node does not exist: ${node.nodeId}`), {
        code: 'NODE_NOT_FOUND',
        details: { nodeId: node.nodeId, kind: 'paper', paperId: node.rawId },
      });
    }
    return;
  }
  const notesDb = service.getNotesDb();
  if (!notesDb) {
    throw Object.assign(new Error(`Notes database unavailable; cannot verify node: ${node.nodeId}`), {
      code: 'NODE_NOT_FOUND',
      details: { nodeId: node.nodeId, kind: 'note', noteId: node.rawId },
    });
  }
  try {
    const row = notesDb.prepare('SELECT 1 FROM notes WHERE id = ? AND deleted_at IS NULL').get(node.rawId);
    if (!row) {
      throw Object.assign(new Error(`Graph note node does not exist: ${node.nodeId}`), {
        code: 'NODE_NOT_FOUND',
        details: { nodeId: node.nodeId, kind: 'note', noteId: node.rawId },
      });
    }
  } finally {
    notesDb.close();
  }
}

/**
 * Batch-verify node existence inside a transaction using at most one query per database.
 * Falls back to `service.paperExists` if the connection has no `papers` table.
 *
 * @param {any} service
 * @param {Array<{ nodeId: string; kind: 'paper' | 'note'; rawId: string }>} nodes
 * @param {any} libraryDb
 */
function assertGraphNodesExist(service, nodes, libraryDb) {
  /** @type {Array<{ nodeId: string; kind: 'paper'; rawId: string }>} */
  const paperNodes = [];
  /** @type {Array<{ nodeId: string; kind: 'note'; rawId: string }>} */
  const noteNodes = [];
  const seenPaperIds = new Set();
  const seenNoteIds = new Set();

  for (const node of nodes) {
    if (node.kind === 'paper') {
      if (!seenPaperIds.has(node.rawId)) {
        seenPaperIds.add(node.rawId);
        paperNodes.push(/** @type {{ nodeId: string; kind: 'paper'; rawId: string }} */ (node));
      }
    } else if (!seenNoteIds.has(node.rawId)) {
      seenNoteIds.add(node.rawId);
      noteNodes.push(/** @type {{ nodeId: string; kind: 'note'; rawId: string }} */ (node));
    }
  }

  if (paperNodes.length > 0) {
    const hasPapersTable = Boolean(
      libraryDb
      && libraryDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'papers' LIMIT 1").get(),
    );
    if (hasPapersTable) {
      const ids = paperNodes.map((node) => node.rawId);
      const placeholders = ids.map(() => '?').join(', ');
      const foundRows = libraryDb.prepare(`SELECT id FROM papers WHERE id IN (${placeholders})`).all(...ids);
      const foundIds = new Set(foundRows.map((/** @type {any} */ row) => String(row.id)));
      for (const node of paperNodes) {
        if (!foundIds.has(node.rawId)) {
          throw Object.assign(new Error(`Graph paper node does not exist: ${node.nodeId}`), {
            code: 'NODE_NOT_FOUND',
            details: { nodeId: node.nodeId, kind: 'paper', paperId: node.rawId },
          });
        }
      }
    } else {
      for (const node of paperNodes) {
        assertGraphNodeExists(service, node);
      }
    }
  }

  if (noteNodes.length > 0) {
    const notesDb = service.getNotesDb();
    if (!notesDb) {
      const first = noteNodes[0];
      throw Object.assign(new Error(`Notes database unavailable; cannot verify node: ${first.nodeId}`), {
        code: 'NODE_NOT_FOUND',
        details: { nodeId: first.nodeId, kind: 'note', noteId: first.rawId },
      });
    }
    try {
      const ids = noteNodes.map((node) => node.rawId);
      const placeholders = ids.map(() => '?').join(', ');
      const foundRows = notesDb.prepare(
        `SELECT id FROM notes WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      ).all(...ids);
      const foundIds = new Set(foundRows.map((/** @type {any} */ row) => String(row.id)));
      for (const node of noteNodes) {
        if (!foundIds.has(node.rawId)) {
          throw Object.assign(new Error(`Graph note node does not exist: ${node.nodeId}`), {
            code: 'NODE_NOT_FOUND',
            details: { nodeId: node.nodeId, kind: 'note', noteId: node.rawId },
          });
        }
      }
    } finally {
      notesDb.close();
    }
  }
}

/**
 * Read-only list of user custom knowledge-graph relations (with updatedAt version tokens).
 * @param {any} service
 * @param {{ nodeId?: string; label?: string; limit?: number; offset?: number }} [options]
 */
function listGraphRelations(service, { nodeId = '', label = '', limit = 50, offset = 0 } = {}) {
  const safeLimit = boundedInt(limit, 50, 1, 200);
  const safeOffset = boundedInt(offset, 0, 0, 100000);
  const { listRelations } = loadGraphRelationStore();

  const rawNode = cleanString(nodeId);
  const normalizedNode = rawNode ? normalizeGraphNodeId(rawNode) : null;
  const labelNeedle = cleanString(label).toLowerCase();

  let relations = listRelations(service.appPaths, { readOnly: true });
  if (rawNode) {
    const matchTargets = new Set([rawNode]);
    if (normalizedNode) {
      matchTargets.add(normalizedNode.nodeId);
      if (normalizedNode.kind === 'paper') matchTargets.add(normalizedNode.rawId);
    }
    relations = relations.filter((/** @type {any} */ rel) => (
      matchTargets.has(rel.source) || matchTargets.has(rel.target)
    ));
  }
  if (labelNeedle) {
    relations = relations.filter((/** @type {any} */ rel) => (
      cleanString(rel.label).toLowerCase().includes(labelNeedle)
    ));
  }

  relations.sort((/** @type {any} */ a, /** @type {any} */ b) => (
    (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
    || String(a.id).localeCompare(String(b.id))
  ));

  const total = relations.length;
  const page = relations.slice(safeOffset, safeOffset + safeLimit).map((/** @type {any} */ rel) => ({
    id: rel.id,
    source: rel.source,
    target: rel.target,
    type: rel.type || 'custom_relation',
    label: rel.label,
    description: rel.description || '',
    weight: Number(rel.weight) || 0.58,
    createdAt: Number(rel.createdAt) || 0,
    updatedAt: Number(rel.updatedAt) || 0,
  }));
  const hasMore = safeOffset + page.length < total;

  return {
    relations: page,
    total,
    offset: safeOffset,
    hasMore,
    nextOffset: hasMore ? safeOffset + page.length : null,
  };
}

/**
 * Create, batch-create, update, or delete custom knowledge-graph relations with
 * node existence validation, optimistic locking, atomic SQLite BEGIN IMMEDIATE
 * transactions, and desktop hot-refresh.
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
async function manageGraphRelation(service, {
  action = '',
  source = '',
  target = '',
  label,
  description,
  weight,
  relations = [],
  relationId = '',
  expectedUpdatedAt,
  allowWhileAppRunning = false,
} = {}) {
  const normalizedAction = cleanString(action).toLowerCase();
  if (!['create', 'batch_create', 'update', 'delete'].includes(normalizedAction)) {
    throw new Error(`action must be one of: create, batch_create, update, delete (got: ${action})`);
  }

  const guard = service.assertWritable(allowWhileAppRunning);
  const {
    batchCreateRelations,
    deleteRelation,
    updateRelation,
  } = loadGraphRelationStore();

  if (normalizedAction === 'create' || normalizedAction === 'batch_create') {
    const items = normalizedAction === 'create'
      ? [{ source, target, label, description, weight }]
      : (Array.isArray(relations) ? relations : []);
    if (items.length === 0) {
      throw new Error(normalizedAction === 'batch_create'
        ? `relations must be a non-empty array of 1 to ${MAX_MCP_BATCH_CREATE} relation objects`
        : 'source and target are required');
    }
    if (items.length > MAX_MCP_BATCH_CREATE) {
      throw new Error(`batch_create accepts at most ${MAX_MCP_BATCH_CREATE} relations per call`);
    }

    /** @type {Array<{ nodeId: string; kind: 'paper' | 'note'; rawId: string }>} */
    const parsedNodes = [];
    /** @type {Array<Record<string, any>>} */
    const preparedItems = [];
    const batchPairKeys = new Set();

    for (let index = 0; index < items.length; index += 1) {
      const raw = items[index] || {};
      const parsedSource = normalizeGraphNodeId(raw.source);
      const parsedTarget = normalizeGraphNodeId(raw.target);
      if (!parsedSource || !parsedTarget) {
        throw new Error(`Item ${index}: source and target must be valid paper:<id>, note:<id>, or bare paperId`);
      }
      if (parsedSource.nodeId === parsedTarget.nodeId) {
        throw new Error(`Item ${index}: source and target must be different nodes (${parsedSource.nodeId})`);
      }

      const pairKey = `${parsedSource.nodeId}->${parsedTarget.nodeId}`;
      if (batchPairKeys.has(pairKey)) {
        throw new Error(`Duplicate relation in batch_create: ${parsedSource.nodeId} -> ${parsedTarget.nodeId}`);
      }
      batchPairKeys.add(pairKey);

      parsedNodes.push(parsedSource, parsedTarget);
      preparedItems.push({
        source: parsedSource.nodeId,
        target: parsedTarget.nodeId,
        label: raw.label,
        description: raw.description,
        weight: raw.weight,
      });
    }

    const created = batchCreateRelations(service.appPaths, preparedItems, {
      maxBatchSize: MAX_MCP_BATCH_CREATE,
      beforeCommit: (/** @type {any} */ db) => {
        assertGraphNodesExist(service, parsedNodes, db);
      },
    });
    service.markExternalWrite('graph');

    if (normalizedAction === 'create') {
      return {
        action: 'create',
        relation: created[0],
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    }
    return {
      action: 'batch_create',
      created,
      total: created.length,
      ...(guard.warning ? { warning: guard.warning } : {}),
    };
  }

  const targetId = cleanString(relationId);
  if (!targetId) throw new Error('relationId is required');
  const requireVersion = isVersionRequiredWrite(guard);

  if (normalizedAction === 'delete') {
    deleteRelation(service.appPaths, targetId, {
      expectedUpdatedAt,
      requireVersion,
      throwIfNotFound: true,
    });
    service.markExternalWrite('graph');
    return {
      action: 'delete',
      deleted: true,
      relationId: targetId,
      ...(guard.warning ? { warning: guard.warning } : {}),
    };
  }

  const updatedRelation = updateRelation(
    service.appPaths,
    targetId,
    { label, description, weight },
    { expectedUpdatedAt, requireVersion },
  );
  service.markExternalWrite('graph');
  return {
    action: 'update',
    relation: updatedRelation,
    ...(guard.warning ? { warning: guard.warning } : {}),
  };
}

module.exports = {
  assertGraphNodeExists,
  listGraphRelations,
  manageGraphRelation,
  normalizeGraphNodeId,
};
