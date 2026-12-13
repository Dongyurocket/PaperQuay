'use strict';

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { boundedInt, cleanString, isVersionRequiredWrite } = require('./shared.cjs');

/** @returns {any} */
function loadKnowledgeGraphCommands() {
  return require('../../backend/knowledgeGraphCommands.cjs');
}

/** @type {Map<string, Promise<unknown>>} */
const graphRelationWriteQueues = new Map();

/**
 * Serialize in-process custom relation JSON mutations per dataDir.
 * @template T
 * @param {string} dataDir
 * @param {() => T | Promise<T>} task
 * @returns {Promise<T>}
 */
function withGraphRelationWriteQueue(dataDir, task) {
  const key = cleanString(dataDir) || '__default__';
  const previous = graphRelationWriteQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => task());
  const tracked = next.then(() => {}, () => {}).finally(() => {
    if (graphRelationWriteQueues.get(key) === tracked) {
      graphRelationWriteQueues.delete(key);
    }
  });
  graphRelationWriteQueues.set(key, tracked);
  return next;
}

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
 * Read-only list of user custom knowledge-graph relations (with updatedAt version tokens).
 * @param {any} service
 * @param {{ nodeId?: string; label?: string; limit?: number; offset?: number }} [options]
 */
function listGraphRelations(service, { nodeId = '', label = '', limit = 50, offset = 0 } = {}) {
  const safeLimit = boundedInt(limit, 50, 1, 200);
  const safeOffset = boundedInt(offset, 0, 0, 100000);
  const { listCustomRelations } = loadKnowledgeGraphCommands();

  const rawNode = cleanString(nodeId);
  const normalizedNode = rawNode ? normalizeGraphNodeId(rawNode) : null;
  const labelNeedle = cleanString(label).toLowerCase();

  let relations = listCustomRelations(service.appPaths, { readOnly: true });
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
 * node existence validation, optimistic locking, atomic JSON writes, and desktop hot-refresh.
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

  return withGraphRelationWriteQueue(service.appPaths.dataDir, () => {
    const guard = service.assertWritable(allowWhileAppRunning);
    const {
      MAX_RELATION_DESCRIPTION_LENGTH,
      MAX_RELATION_LABEL_LENGTH,
      normalizeCustomRelation,
      readRelationStore,
      writeRelationStore,
    } = loadKnowledgeGraphCommands();

    const store = readRelationStore(service.appPaths);
    const existingRelations = Array.isArray(store.relations) ? store.relations : [];

    if (normalizedAction === 'create' || normalizedAction === 'batch_create') {
      const items = normalizedAction === 'create'
        ? [{ source, target, label, description, weight }]
        : (Array.isArray(relations) ? relations : []);
      if (items.length === 0) {
        throw new Error(normalizedAction === 'batch_create'
          ? 'relations must be a non-empty array of 1 to 100 relation objects'
          : 'source and target are required');
      }
      if (items.length > 100) {
        throw new Error('batch_create accepts at most 100 relations per call');
      }

      const existingPairKeys = new Set(
        existingRelations.map((/** @type {any} */ rel) => `${cleanString(rel.source)}->${cleanString(rel.target)}`),
      );
      const batchPairKeys = new Set();
      /** @type {Array<Record<string, any>>} */
      const created = [];
      let timestamp = Date.now();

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
        assertGraphNodeExists(service, parsedSource);
        assertGraphNodeExists(service, parsedTarget);

        const pairKey = `${parsedSource.nodeId}->${parsedTarget.nodeId}`;
        if (existingPairKeys.has(pairKey)) {
          throw Object.assign(
            new Error(`A custom relation already exists between ${parsedSource.nodeId} and ${parsedTarget.nodeId}.`),
            { code: 'GRAPH_RELATION_CONFLICT', details: { source: parsedSource.nodeId, target: parsedTarget.nodeId } },
          );
        }
        if (batchPairKeys.has(pairKey)) {
          throw new Error(`Duplicate relation in batch_create: ${parsedSource.nodeId} -> ${parsedTarget.nodeId}`);
        }
        batchPairKeys.add(pairKey);

        timestamp += 1;
        const normalized = normalizeCustomRelation({
          source: parsedSource.nodeId,
          target: parsedTarget.nodeId,
          label: raw.label,
          description: raw.description,
          weight: raw.weight,
          createdAt: timestamp,
          updatedAt: timestamp,
        }, { strict: true });
        if (!normalized) {
          throw new Error(`Item ${index}: invalid graph relation`);
        }
        created.push(normalized);
      }

      writeRelationStore(service.appPaths, {
        version: 1,
        relations: [...existingRelations, ...created],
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
    const existing = existingRelations.find((/** @type {any} */ rel) => cleanString(rel.id) === targetId);
    if (!existing) {
      throw Object.assign(new Error(`Graph relation does not exist: ${targetId}`), {
        code: 'NODE_NOT_FOUND',
        details: { relationId: targetId },
      });
    }
    if (cleanString(existing.type) === 'ai_suggested') {
      throw new Error('Retired AI relations cannot be edited.');
    }

    const shouldCheckVersion = isVersionRequiredWrite(guard) || expectedUpdatedAt !== undefined;
    if (shouldCheckVersion) {
      if (expectedUpdatedAt === undefined || expectedUpdatedAt === null || !Number.isFinite(Number(expectedUpdatedAt))) {
        throw Object.assign(
          new Error(`expectedUpdatedAt is required to ${normalizedAction} relation ${targetId} while PaperQuay is running.`),
          {
            code: 'GRAPH_RELATION_CONFLICT',
            details: { relationId: targetId, currentUpdatedAt: Number(existing.updatedAt) || 0 },
          },
        );
      }
      if (Number(expectedUpdatedAt) !== Number(existing.updatedAt)) {
        throw Object.assign(
          new Error(`Graph relation version conflict for ${targetId}: expected ${expectedUpdatedAt}, current is ${existing.updatedAt}.`),
          {
            code: 'GRAPH_RELATION_CONFLICT',
            details: {
              relationId: targetId,
              expectedUpdatedAt: Number(expectedUpdatedAt),
              currentUpdatedAt: Number(existing.updatedAt) || 0,
            },
          },
        );
      }
    }

    if (normalizedAction === 'delete') {
      const nextRelations = existingRelations.filter((/** @type {any} */ rel) => cleanString(rel.id) !== targetId);
      writeRelationStore(service.appPaths, { version: 1, relations: nextRelations });
      service.markExternalWrite('graph');
      return {
        action: 'delete',
        deleted: true,
        relationId: targetId,
        ...(guard.warning ? { warning: guard.warning } : {}),
      };
    }

    const nextLabel = label === undefined ? cleanString(existing.label) : cleanString(label);
    if (!nextLabel) throw new Error('Relation label cannot be empty.');
    if (nextLabel.length > MAX_RELATION_LABEL_LENGTH) {
      throw new Error(`Relation label must be at most ${MAX_RELATION_LABEL_LENGTH} characters.`);
    }
    const nextDescription = description === undefined ? cleanString(existing.description) : cleanString(description);
    if (nextDescription.length > MAX_RELATION_DESCRIPTION_LENGTH) {
      throw new Error(`Relation description must be at most ${MAX_RELATION_DESCRIPTION_LENGTH} characters.`);
    }
    const nextWeight = weight === undefined ? (Number(existing.weight) || 0.58) : Number(weight);
    if (!Number.isFinite(nextWeight)) {
      throw new Error('Relation weight must be a number between 0.1 and 1.');
    }

    const updatedRelation = {
      ...existing,
      type: 'custom_relation',
      label: nextLabel,
      description: nextDescription,
      weight: Math.max(0.1, Math.min(1, nextWeight)),
      updatedAt: Math.max(Date.now(), (Number(existing.updatedAt) || 0) + 1),
    };
    writeRelationStore(service.appPaths, {
      version: 1,
      relations: existingRelations.map((/** @type {any} */ rel) => (
        cleanString(rel.id) === targetId ? updatedRelation : rel
      )),
    });
    service.markExternalWrite('graph');
    return {
      action: 'update',
      relation: updatedRelation,
      ...(guard.warning ? { warning: guard.warning } : {}),
    };
  });
}

module.exports = {
  assertGraphNodeExists,
  listGraphRelations,
  manageGraphRelation,
  normalizeGraphNodeId,
};
