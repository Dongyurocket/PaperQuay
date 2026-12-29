'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  DatabaseSync,
  DEFAULT_SQLITE_TIMEOUT_MS,
  withTransaction,
} = require('./nodeSqlite.cjs');
const { cleanString, id, writeJsonSync } = require('./utils.cjs');

const RELATION_STORE_FILE = 'paperquay-knowledge-graph-relations.json';
const MIGRATED_RELATION_STORE_SUFFIX = '.migrated.bak';
const MAX_RELATION_LABEL_LENGTH = 80;
const MAX_RELATION_DESCRIPTION_LENGTH = 2000;
const DEFAULT_MAX_BATCH_CREATE = 200;
const DEFAULT_RELATION_WEIGHT = 0.58;

const KNOWN_RELATION_KEYS = new Set([
  'id',
  'source',
  'sourceId',
  'target',
  'targetId',
  'type',
  'label',
  'description',
  'weight',
  'createdAt',
  'created_at',
  'updatedAt',
  'updated_at',
  'metadata_json',
]);

/**
 * @typedef {Object} GraphCustomRelation
 * @property {string} id
 * @property {string} source
 * @property {string} target
 * @property {string} type
 * @property {string} label
 * @property {string} description
 * @property {number} weight
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * @param {any} appPaths
 * @returns {string}
 */
function relationStorePath(appPaths) {
  const dataDir = cleanString(appPaths?.dataDir);
  return dataDir ? path.join(dataDir, RELATION_STORE_FILE) : '';
}

/**
 * @param {any} appPaths
 * @returns {string}
 */
function migratedRelationStorePath(appPaths) {
  const filePath = relationStorePath(appPaths);
  return filePath ? `${filePath}${MIGRATED_RELATION_STORE_SUFFIX}` : '';
}

/**
 * @param {any} appPaths
 * @returns {string}
 */
function resolveGraphRelationDatabasePath(appPaths) {
  const explicit = cleanString(appPaths?.libraryDatabasePath);
  if (explicit) return explicit;
  const dataDir = cleanString(appPaths?.dataDir);
  return dataDir ? path.join(dataDir, 'paperquay-library.sqlite') : '';
}

/**
 * Determine whether a SQLite library database is configured or already present.
 * Read paths avoid spontaneously creating an empty library SQLite file in directories
 * that have neither a configured `libraryDatabasePath` nor an existing SQLite DB.
 *
 * @param {any} appPaths
 * @param {any} [externalDb]
 * @returns {boolean}
 */
function hasConfiguredOrExistingSqliteDb(appPaths, externalDb = null) {
  if (externalDb && externalDb.isOpen) return true;
  if (cleanString(appPaths?.libraryDatabasePath)) return true;
  const dataDir = cleanString(appPaths?.dataDir);
  if (!dataDir) return false;
  return fs.existsSync(path.join(dataDir, 'paperquay-library.sqlite'));
}

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {boolean}
 */
function tableExists(db, tableName) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName),
    );
  } catch {
    return false;
  }
}

/**
 * @param {any} db
 * @param {string} indexName
 * @returns {boolean}
 */
function indexExists(db, indexName) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1").get(indexName),
    );
  } catch {
    return false;
  }
}

/**
 * @param {any} db
 * @param {string} tableName
 * @param {string} columnName
 * @param {string} columnDefinition
 */
function ensureColumn(db, tableName, columnName, columnDefinition) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (columns.some((/** @type {{ name: string }} */ col) => col.name === columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
}

/**
 * Ensure `graph_custom_relations` table and indexes exist on the given SQLite connection.
 * Safe to invoke repeatedly; performs zero writes once table, columns, and indexes exist.
 *
 * @param {any} db
 */
function ensureGraphRelationSchema(db) {
  const hasTable = tableExists(db, 'graph_custom_relations');
  if (!hasTable) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS graph_custom_relations (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'custom_relation',
        label TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        weight REAL NOT NULL DEFAULT 0.58,
        metadata_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(source, target)
      );
    `);
  } else {
    ensureColumn(db, 'graph_custom_relations', 'type', "TEXT NOT NULL DEFAULT 'custom_relation'");
    ensureColumn(db, 'graph_custom_relations', 'label', "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, 'graph_custom_relations', 'description', "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, 'graph_custom_relations', 'weight', 'REAL NOT NULL DEFAULT 0.58');
    ensureColumn(db, 'graph_custom_relations', 'metadata_json', 'TEXT');
  }

  if (!indexExists(db, 'idx_graph_custom_relations_source')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_graph_custom_relations_source ON graph_custom_relations(source);');
  }
  if (!indexExists(db, 'idx_graph_custom_relations_target')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_graph_custom_relations_target ON graph_custom_relations(target);');
  }
  if (!indexExists(db, 'idx_graph_custom_relations_updated_at')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_graph_custom_relations_updated_at ON graph_custom_relations(updated_at DESC);');
  }
}

/**
 * @param {string} databasePath
 * @returns {any}
 */
function openGraphRelationDatabase(databasePath) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath, { timeout: DEFAULT_SQLITE_TIMEOUT_MS });
  db.exec(`PRAGMA busy_timeout = ${DEFAULT_SQLITE_TIMEOUT_MS};`);
  const modeRow = db.prepare('PRAGMA journal_mode').get();
  const currentMode = String(modeRow?.journal_mode ?? '').toLowerCase();
  if (currentMode !== 'wal') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  ensureGraphRelationSchema(db);
  return db;
}

/**
 * @param {string} databasePath
 * @returns {any | null}
 */
function openReadOnlyGraphRelationDatabase(databasePath) {
  if (!databasePath || !fs.existsSync(databasePath)) {
    return null;
  }
  const db = new DatabaseSync(databasePath, {
    readOnly: true,
    timeout: DEFAULT_SQLITE_TIMEOUT_MS,
  });
  return db;
}

/**
 * @template T
 * @param {any} appPaths
 * @param {{ db?: any } | null | undefined} options
 * @param {(db: any) => T} callback
 * @returns {T}
 */
function withGraphRelationDb(appPaths, options, callback) {
  const externalDb = options?.db;
  if (externalDb && externalDb.isOpen) {
    ensureGraphRelationSchema(externalDb);
    return callback(externalDb);
  }
  const databasePath = resolveGraphRelationDatabasePath(appPaths);
  if (!databasePath) {
    throw new Error('Cannot resolve graph relation database path without dataDir or libraryDatabasePath.');
  }
  const db = openGraphRelationDatabase(databasePath);
  try {
    return callback(db);
  } finally {
    if (db.isOpen) {
      try {
        db.close();
      } catch {}
    }
  }
}

/**
 * Keep the damaged bytes for manual recovery and surface an error instead of
 * silently treating the store as empty (a later write would erase every relation).
 * The first backup is never overwritten, so repeated reads do not stack copies.
 *
 * @param {string} filePath
 * @param {{ readOnly?: boolean }} [options]
 * @returns {Error & { code: string; backupPath: string | null }}
 */
function corruptedRelationStoreError(filePath, { readOnly = false } = {}) {
  if (readOnly) {
    return Object.assign(
      new Error(`Knowledge graph relation store is corrupted: ${filePath}.`),
      { code: 'GRAPH_RELATION_STORE_CORRUPT', backupPath: null },
    );
  }

  const backupPath = `${filePath}.corrupt.json`;
  /** @type {string | null} */
  let keptBackup = backupPath;
  try {
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(filePath, backupPath);
    }
  } catch (error) {
    keptBackup = null;
    console.warn('[paperquay] Failed to back up the corrupted knowledge graph relation store.', error);
  }
  const message = keptBackup
    ? `Knowledge graph relation store is corrupted: ${filePath}. The damaged file was kept at ${keptBackup}.`
    : `Knowledge graph relation store is corrupted: ${filePath}. A backup could not be created.`;
  return Object.assign(new Error(message), {
    code: 'GRAPH_RELATION_STORE_CORRUPT',
    backupPath: keptBackup,
  });
}

/**
 * @param {unknown} rawValue
 * @returns {Record<string, unknown> | null}
 */
function extractExtraMetadata(rawValue) {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
    return null;
  }
  /** @type {Record<string, unknown>} */
  const extra = {};
  for (const [key, value] of Object.entries(rawValue)) {
    if (KNOWN_RELATION_KEYS.has(key) || value === undefined) continue;
    extra[key] = value;
  }
  return Object.keys(extra).length > 0 ? extra : null;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function parseExtraMetadataJson(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return /** @type {Record<string, unknown>} */ (parsed);
    }
  } catch {}
  return null;
}

/**
 * Normalize a custom relation input object.
 *
 * @param {Record<string, any>} [input]
 * @param {{ strict?: boolean }} [options]
 * @returns {GraphCustomRelation | null}
 */
function normalizeCustomRelation(input = {}, { strict = true } = {}) {
  const source = cleanString(input.source || input.sourceId);
  const target = cleanString(input.target || input.targetId);
  let label = cleanString(input.label) || 'related';

  if (!source || !target || source === target) {
    return null;
  }

  if (label.length > MAX_RELATION_LABEL_LENGTH) {
    if (strict) {
      throw new Error(`Relation label must be at most ${MAX_RELATION_LABEL_LENGTH} characters.`);
    }
    console.warn(`[paperquay] Truncating legacy graph relation label exceeding ${MAX_RELATION_LABEL_LENGTH} chars (id=${cleanString(input.id) || 'unknown'}).`);
    label = label.slice(0, MAX_RELATION_LABEL_LENGTH);
  }

  let description = cleanString(input.description);
  if (description.length > MAX_RELATION_DESCRIPTION_LENGTH) {
    if (strict) {
      throw new Error(`Relation description must be at most ${MAX_RELATION_DESCRIPTION_LENGTH} characters.`);
    }
    console.warn(`[paperquay] Truncating legacy graph relation description exceeding ${MAX_RELATION_DESCRIPTION_LENGTH} chars (id=${cleanString(input.id) || 'unknown'}).`);
    description = description.slice(0, MAX_RELATION_DESCRIPTION_LENGTH);
  }

  const createdAt = Number(input.createdAt ?? input.created_at) || Date.now();
  return {
    id: cleanString(input.id) || id('kgrel'),
    source,
    target,
    type: 'custom_relation',
    label,
    description,
    weight: Number.isFinite(Number(input.weight))
      ? Math.max(0.1, Math.min(1, Number(input.weight)))
      : DEFAULT_RELATION_WEIGHT,
    createdAt,
    updatedAt: Number(input.updatedAt ?? input.updated_at) || createdAt,
  };
}

/**
 * @param {Record<string, any>} row
 * @returns {GraphCustomRelation & Record<string, any>}
 */
function mapRelationRow(row) {
  /** @type {GraphCustomRelation} */
  const base = {
    id: String(row.id),
    source: String(row.source),
    target: String(row.target),
    type: cleanString(row.type) || 'custom_relation',
    label: String(row.label ?? ''),
    description: String(row.description ?? ''),
    weight: Number.isFinite(Number(row.weight))
      ? Math.max(0.1, Math.min(1, Number(row.weight)))
      : DEFAULT_RELATION_WEIGHT,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
  const extra = parseExtraMetadataJson(row.metadata_json);
  if (extra && Object.keys(extra).length > 0) {
    return { ...extra, ...base };
  }
  return base;
}

/**
 * Windows can briefly deny open or hide a replaced legacy snapshot while a
 * complete sibling-temp replacement is in flight. Keep the first OS error if
 * the path stays unavailable across all four opens.
 * @param {string} filePath
 * @param {(retry: { attempt: number; delayMs: number; error: NodeJS.ErrnoException }) => void} [onRetry]
 * @returns {string}
 */
function readLegacyRelationText(filePath, onRetry) {
  let firstError;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (process.platform !== 'win32' || error?.syscall !== 'open'
        || !['ENOENT', 'EPERM', 'EBUSY'].includes(error.code)) {
        throw error;
      }
      firstError ??= error;
      if (attempt === 4) throw firstError;
      // Try again immediately, then allow active Windows file replacement time to finish.
      const delayMs = attempt === 1 ? 0 : 4;
      onRetry?.({ attempt, delayMs, error });
      if (delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
}

/**
 * @param {string} filePath
 * @param {{ readOnly?: boolean }} [options]
 * @returns {{ exists: boolean; relations: any[] }}
 */
function readRawLegacyRelationFile(filePath, { readOnly = false } = {}) {
  if (!filePath) {
    return { exists: false, relations: [] };
  }
  let rawText;
  try {
    rawText = readLegacyRelationText(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, relations: [] };
    }
    throw Object.assign(
      new Error(`Unable to read the knowledge graph relation store: ${filePath}.`),
      { code: 'GRAPH_RELATION_STORE_UNREADABLE', cause: error },
    );
  }

  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw corruptedRelationStoreError(filePath, { readOnly });
  }

  const relations = Array.isArray(raw?.relations) ? raw.relations : [];
  return { exists: true, relations };
}

/**
 * Back up retired `ai_suggested` relations before stripping them.
 *
 * @param {string} filePath
 * @returns {string | null}
 */
function backupRetiredAiRelationsFile(filePath) {
  const backupPath = `${filePath}.ai-suggested-backup-${Date.now()}.json`;
  try {
    fs.copyFileSync(filePath, backupPath);
    return backupPath;
  } catch (error) {
    console.warn('[paperquay] Failed to back up the retired AI relations; cleanup skipped.', error);
    return null;
  }
}

/**
 * Legacy helper: one-time cleanup of retired AI relations (`ai_suggested`) in-place
 * on the legacy JSON file when operating without a SQLite library database.
 *
 * @param {any} appPaths
 * @returns {{ cleaned: number; backupPath: string | null }}
 */
function migrateRetiredAiRelations(appPaths) {
  const filePath = relationStorePath(appPaths);
  if (!filePath) {
    return { cleaned: 0, backupPath: null };
  }

  let rawText;
  try {
    rawText = readLegacyRelationText(filePath);
  } catch {
    return { cleaned: 0, backupPath: null };
  }

  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return { cleaned: 0, backupPath: null };
  }

  const relations = Array.isArray(raw?.relations) ? raw.relations : [];
  const retired = relations.filter((/** @type {any} */ relation) => cleanString(relation?.type) === 'ai_suggested');
  if (retired.length === 0) {
    return { cleaned: 0, backupPath: null };
  }

  const backupPath = backupRetiredAiRelationsFile(filePath);
  if (!backupPath) {
    return { cleaned: 0, backupPath: null };
  }

  const kept = relations.filter((/** @type {any} */ relation) => cleanString(relation?.type) !== 'ai_suggested');
  writeJsonSync(filePath, { version: 1, relations: kept });
  console.info(`[paperquay] Removed ${retired.length} retired AI relation(s). Backup: ${backupPath}`);
  return { cleaned: retired.length, backupPath };
}

/**
 * Atomically archive the migrated legacy JSON file to `.migrated.bak`.
 * Ignores `ENOENT` when a concurrent process already renamed it.
 *
 * @param {string} filePath
 * @returns {string}
 */
function archiveMigratedLegacyJson(filePath) {
  const migratedPath = `${filePath}${MIGRATED_RELATION_STORE_SUFFIX}`;
  try {
    fs.renameSync(filePath, migratedPath);
    return migratedPath;
  } catch (error) {
    if (error?.code === 'ENOENT' || !fs.existsSync(filePath)) {
      return migratedPath;
    }
    const fallbackPath = `${filePath}.migrated-${Date.now()}.bak`;
    try {
      fs.renameSync(filePath, fallbackPath);
      return fallbackPath;
    } catch (fallbackError) {
      if (fallbackError?.code === 'ENOENT' || !fs.existsSync(filePath)) {
        return migratedPath;
      }
      throw fallbackError;
    }
  }
}

/**
 * Validate legacy JSON before creating a brand-new SQLite file on write paths,
 * so a corrupted legacy JSON file fails fast without leaving an empty SQLite DB behind.
 *
 * @param {any} appPaths
 * @param {any} [externalDb]
 */
function assertLegacyJsonReadableBeforeCreateDb(appPaths, externalDb = null) {
  if (externalDb && externalDb.isOpen) return;
  const dbPath = resolveGraphRelationDatabasePath(appPaths);
  const filePath = relationStorePath(appPaths);
  if (!filePath || !fs.existsSync(filePath)) return;
  if (dbPath && fs.existsSync(dbPath)) return;
  readRawLegacyRelationFile(filePath, { readOnly: false });
}

/**
 * Automatically migrate legacy `paperquay-knowledge-graph-relations.json` into
 * SQLite (`graph_custom_relations`) inside a `BEGIN IMMEDIATE` transaction, then
 * atomically rename the legacy file to `paperquay-knowledge-graph-relations.json.migrated.bak`.
 *
 * Safe across concurrent processes:
 * - `BEGIN IMMEDIATE` serializes the migration transaction.
 * - `INSERT OR IGNORE` avoids duplicates if a peer raced between commit and rename.
 * - `ENOENT` on rename is ignored if a peer already archived the legacy file.
 *
 * @param {any} db
 * @param {any} appPaths
 * @returns {{ migrated: number; skipped: boolean; archivedPath: string | null }}
 */
function migrateLegacyJsonIfNeeded(db, appPaths) {
  const filePath = relationStorePath(appPaths);
  if (!filePath || !fs.existsSync(filePath)) {
    return { migrated: 0, skipped: true, archivedPath: null };
  }

  ensureGraphRelationSchema(db);

  const outcome = withTransaction(db, () => {
    const legacy = readRawLegacyRelationFile(filePath, { readOnly: false });
    if (!legacy.exists) {
      return { migrated: 0, skipped: true, shouldArchive: false };
    }

    const retired = legacy.relations.filter(
      (/** @type {any} */ rel) => cleanString(rel?.type) === 'ai_suggested',
    );
    if (retired.length > 0) {
      backupRetiredAiRelationsFile(filePath);
    }

    const kept = legacy.relations.filter(
      (/** @type {any} */ rel) => cleanString(rel?.type) !== 'ai_suggested',
    );

    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO graph_custom_relations (
        id, source, target, type, label, description, weight, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let migrated = 0;
    for (const rawItem of kept) {
      const normalized = normalizeCustomRelation(rawItem, { strict: false });
      if (!normalized) continue;
      const extra = extractExtraMetadata(rawItem);
      const metadataJson = extra ? JSON.stringify(extra) : null;
      const info = insertStmt.run(
        normalized.id,
        normalized.source,
        normalized.target,
        normalized.type,
        normalized.label,
        normalized.description,
        normalized.weight,
        metadataJson,
        normalized.createdAt,
        normalized.updatedAt,
      );
      migrated += Number(info?.changes) || 0;
    }

    return { migrated, skipped: false, shouldArchive: true };
  });

  if (!outcome.shouldArchive) {
    return { migrated: 0, skipped: true, archivedPath: null };
  }

  const archivedPath = archiveMigratedLegacyJson(filePath);
  return {
    migrated: outcome.migrated,
    skipped: false,
    archivedPath,
  };
}

/**
 * @param {any} db
 * @returns {Array<GraphCustomRelation & Record<string, any>>}
 */
function selectAllRelationsFromDb(db) {
  if (!tableExists(db, 'graph_custom_relations')) {
    return [];
  }
  const rows = db.prepare(`
    SELECT
      id,
      source,
      target,
      type,
      label,
      description,
      weight,
      metadata_json,
      created_at,
      updated_at
    FROM graph_custom_relations
    ORDER BY created_at ASC, id ASC
  `).all();
  return rows.map((/** @type {Record<string, any>} */ row) => mapRelationRow(row));
}

/**
 * @param {any} db
 * @param {string} relationId
 * @returns {(GraphCustomRelation & Record<string, any>) | null}
 */
function selectRelationByIdFromDb(db, relationId) {
  const row = db.prepare(`
    SELECT
      id,
      source,
      target,
      type,
      label,
      description,
      weight,
      metadata_json,
      created_at,
      updated_at
    FROM graph_custom_relations
    WHERE id = ?
  `).get(relationId);
  return row ? mapRelationRow(row) : null;
}

/**
 * @param {Array<GraphCustomRelation & Record<string, any>>} primary
 * @param {Array<GraphCustomRelation & Record<string, any>>} secondary
 * @returns {Array<GraphCustomRelation & Record<string, any>>}
 */
function mergeRelationsWithoutDuplicates(primary, secondary) {
  if (secondary.length === 0) return primary;
  if (primary.length === 0) return secondary;

  const seenIds = new Set(primary.map((rel) => rel.id));
  const seenPairs = new Set(primary.map((rel) => `${rel.source}->${rel.target}`));
  const merged = [...primary];

  for (const rel of secondary) {
    const pairKey = `${rel.source}->${rel.target}`;
    if (seenIds.has(rel.id) || seenPairs.has(pairKey)) continue;
    seenIds.add(rel.id);
    seenPairs.add(pairKey);
    merged.push(rel);
  }
  return merged;
}

/**
 * List custom graph relations.
 *
 * - With `{ readOnly: true }`: strictly zero writes and zero file creation; reads SQLite
 *   read-only if present and merges any unmigrated legacy JSON in memory.
 * - Default (`readOnly: false`): uses SQLite (running one-time legacy JSON migration
 *   when a library database is configured or already exists), or reads legacy JSON
 *   directly when invoked against a synthetic directory without a library DB.
 *
 * @param {any} appPaths
 * @param {{ readOnly?: boolean; db?: any }} [options]
 * @returns {Array<GraphCustomRelation & Record<string, any>>}
 */
function listRelations(appPaths, options = {}) {
  const readOnly = Boolean(options?.readOnly);
  const externalDb = options?.db;

  if (
    !cleanString(appPaths?.dataDir)
    && !cleanString(appPaths?.libraryDatabasePath)
    && !(externalDb && externalDb.isOpen)
  ) {
    return [];
  }

  if (readOnly) {
    /** @type {Array<GraphCustomRelation & Record<string, any>>} */
    let dbRelations = [];
    if (externalDb && externalDb.isOpen) {
      dbRelations = selectAllRelationsFromDb(externalDb);
    } else {
      const dbPath = resolveGraphRelationDatabasePath(appPaths);
      const roDb = openReadOnlyGraphRelationDatabase(dbPath);
      if (roDb) {
        try {
          dbRelations = selectAllRelationsFromDb(roDb);
        } finally {
          if (roDb.isOpen) {
            try {
              roDb.close();
            } catch {}
          }
        }
      }
    }

    const filePath = relationStorePath(appPaths);
    if (!filePath || !fs.existsSync(filePath)) {
      return dbRelations;
    }

    const legacy = readRawLegacyRelationFile(filePath, { readOnly: true });
    const legacyRelations = legacy.relations
      .filter((/** @type {any} */ rel) => cleanString(rel?.type) !== 'ai_suggested')
      .map((/** @type {any} */ rel) => {
        const normalized = normalizeCustomRelation(rel, { strict: false });
        if (!normalized) return null;
        const extra = extractExtraMetadata(rel);
        return extra ? { ...extra, ...normalized } : normalized;
      })
      .filter(Boolean);

    return mergeRelationsWithoutDuplicates(
      dbRelations,
      /** @type {Array<GraphCustomRelation & Record<string, any>>} */ (legacyRelations),
    );
  }

  if (!hasConfiguredOrExistingSqliteDb(appPaths, externalDb)) {
    migrateRetiredAiRelations(appPaths);
    const filePath = relationStorePath(appPaths);
    const legacy = readRawLegacyRelationFile(filePath, { readOnly: false });
    return /** @type {Array<GraphCustomRelation & Record<string, any>>} */ (
      legacy.relations
        .filter((/** @type {any} */ rel) => cleanString(rel?.type) !== 'ai_suggested')
        .map((/** @type {any} */ rel) => {
          const normalized = normalizeCustomRelation(rel, { strict: false });
          if (!normalized) return null;
          const extra = extractExtraMetadata(rel);
          return extra ? { ...extra, ...normalized } : normalized;
        })
        .filter(Boolean)
    );
  }

  return withGraphRelationDb(appPaths, options, (db) => {
    migrateLegacyJsonIfNeeded(db, appPaths);
    return selectAllRelationsFromDb(db);
  });
}

/**
 * @param {string} source
 * @param {string} target
 * @returns {Error & { code: string; details: { source: string; target: string } }}
 */
function duplicatePairConflictError(source, target) {
  return Object.assign(
    new Error(`A custom relation already exists between ${source} and ${target}.`),
    {
      code: 'GRAPH_RELATION_CONFLICT',
      details: { source, target },
    },
  );
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isUniqueConstraintError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /UNIQUE constraint failed/i.test(message);
}

/**
 * Create a single custom relation atomically inside a `BEGIN IMMEDIATE` transaction.
 *
 * @param {any} appPaths
 * @param {Record<string, any>} input
 * @param {{ db?: any; allowUpsertById?: boolean; beforeCommit?: (db: any) => void }} [options]
 * @returns {GraphCustomRelation & Record<string, any>}
 */
function createRelation(appPaths, input = {}, options = {}) {
  if (input.type && input.type !== 'custom_relation') {
    throw new Error('Invalid graph relation type.');
  }
  const normalized = normalizeCustomRelation(input, { strict: true });
  if (!normalized) {
    throw new Error('Invalid graph relation.');
  }
  const extra = extractExtraMetadata(input);
  const metadataJson = extra ? JSON.stringify(extra) : null;
  const allowUpsertById = options.allowUpsertById === true;

  assertLegacyJsonReadableBeforeCreateDb(appPaths, options.db);

  return withGraphRelationDb(appPaths, options, (db) => {
    migrateLegacyJsonIfNeeded(db, appPaths);
    return withTransaction(db, () => {
      if (typeof options.beforeCommit === 'function') {
        options.beforeCommit(db);
      }

      const duplicate = db.prepare(
        'SELECT id FROM graph_custom_relations WHERE source = ? AND target = ?',
      ).get(normalized.source, normalized.target);
      if (duplicate && (!allowUpsertById || String(duplicate.id) !== normalized.id)) {
        throw duplicatePairConflictError(normalized.source, normalized.target);
      }

      try {
        if (allowUpsertById) {
          db.prepare(`
            INSERT INTO graph_custom_relations (
              id, source, target, type, label, description, weight, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              source = excluded.source,
              target = excluded.target,
              type = excluded.type,
              label = excluded.label,
              description = excluded.description,
              weight = excluded.weight,
              metadata_json = excluded.metadata_json,
              updated_at = excluded.updated_at
          `).run(
            normalized.id,
            normalized.source,
            normalized.target,
            normalized.type,
            normalized.label,
            normalized.description,
            normalized.weight,
            metadataJson,
            normalized.createdAt,
            normalized.updatedAt,
          );
        } else {
          db.prepare(`
            INSERT INTO graph_custom_relations (
              id, source, target, type, label, description, weight, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            normalized.id,
            normalized.source,
            normalized.target,
            normalized.type,
            normalized.label,
            normalized.description,
            normalized.weight,
            metadataJson,
            normalized.createdAt,
            normalized.updatedAt,
          );
        }
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw duplicatePairConflictError(normalized.source, normalized.target);
        }
        throw error;
      }

      return extra ? { ...extra, ...normalized } : normalized;
    });
  });
}

/**
 * Create multiple custom relations atomically inside a single `BEGIN IMMEDIATE` transaction.
 * If any validation, node check, or duplicate `(source, target)` check fails, the entire
 * batch rolls back cleanly.
 *
 * @param {any} appPaths
 * @param {Array<Record<string, any>>} items
 * @param {{ db?: any; maxBatchSize?: number; beforeCommit?: (db: any) => void }} [options]
 * @returns {Array<GraphCustomRelation & Record<string, any>>}
 */
function batchCreateRelations(appPaths, items, options = {}) {
  const maxBatchSize = Number.isFinite(Number(options.maxBatchSize)) && Number(options.maxBatchSize) > 0
    ? Math.floor(Number(options.maxBatchSize))
    : DEFAULT_MAX_BATCH_CREATE;

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`relations must be a non-empty array of 1 to ${maxBatchSize} relation objects`);
  }
  if (items.length > maxBatchSize) {
    throw new Error(`batch_create accepts at most ${maxBatchSize} relations per call`);
  }

  /** @type {Set<string>} */
  const batchPairKeys = new Set();
  /** @type {Array<{ relation: GraphCustomRelation; extra: Record<string, unknown> | null; metadataJson: string | null }>} */
  const prepared = [];
  let timestamp = Date.now();

  for (let index = 0; index < items.length; index += 1) {
    const raw = items[index] || {};
    if (raw.type && raw.type !== 'custom_relation') {
      throw new Error(`Item ${index}: invalid graph relation type.`);
    }
    timestamp += 1;
    const normalized = normalizeCustomRelation({
      ...raw,
      createdAt: raw.createdAt ?? timestamp,
      updatedAt: raw.updatedAt ?? timestamp,
    }, { strict: true });
    if (!normalized) {
      throw new Error(`Item ${index}: invalid graph relation`);
    }
    const pairKey = `${normalized.source}->${normalized.target}`;
    if (batchPairKeys.has(pairKey)) {
      throw new Error(`Duplicate relation in batch_create: ${normalized.source} -> ${normalized.target}`);
    }
    batchPairKeys.add(pairKey);

    const extra = extractExtraMetadata(raw);
    prepared.push({
      relation: normalized,
      extra,
      metadataJson: extra ? JSON.stringify(extra) : null,
    });
  }

  assertLegacyJsonReadableBeforeCreateDb(appPaths, options.db);

  return withGraphRelationDb(appPaths, options, (db) => {
    migrateLegacyJsonIfNeeded(db, appPaths);
    return withTransaction(db, () => {
      if (typeof options.beforeCommit === 'function') {
        options.beforeCommit(db);
      }

      const checkPair = db.prepare(
        'SELECT id FROM graph_custom_relations WHERE source = ? AND target = ?',
      );
      const insertStmt = db.prepare(`
        INSERT INTO graph_custom_relations (
          id, source, target, type, label, description, weight, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      /** @type {Array<GraphCustomRelation & Record<string, any>>} */
      const created = [];
      for (const entry of prepared) {
        const { relation, extra, metadataJson } = entry;
        const existing = checkPair.get(relation.source, relation.target);
        if (existing) {
          throw duplicatePairConflictError(relation.source, relation.target);
        }
        try {
          insertStmt.run(
            relation.id,
            relation.source,
            relation.target,
            relation.type,
            relation.label,
            relation.description,
            relation.weight,
            metadataJson,
            relation.createdAt,
            relation.updatedAt,
          );
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw duplicatePairConflictError(relation.source, relation.target);
          }
          throw error;
        }
        created.push(extra ? { ...extra, ...relation } : relation);
      }

      return created;
    });
  });
}

/**
 * Assert optimistic version check against an existing custom relation row.
 *
 * @param {'update' | 'delete'} action
 * @param {string} targetId
 * @param {GraphCustomRelation} existing
 * @param {{ expectedUpdatedAt?: unknown; requireVersion?: boolean }} options
 */
function assertRelationVersion(action, targetId, existing, { expectedUpdatedAt, requireVersion = false }) {
  const shouldCheckVersion = Boolean(requireVersion) || expectedUpdatedAt !== undefined;
  if (!shouldCheckVersion) return false;

  if (
    expectedUpdatedAt === undefined
    || expectedUpdatedAt === null
    || !Number.isFinite(Number(expectedUpdatedAt))
  ) {
    throw Object.assign(
      new Error(`expectedUpdatedAt is required to ${action} relation ${targetId} while PaperQuay is running.`),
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
  return true;
}

/**
 * Update a custom relation's label, description, and/or weight atomically inside a
 * `BEGIN IMMEDIATE` transaction with optional `expectedUpdatedAt` optimistic locking.
 *
 * @param {any} appPaths
 * @param {string} relationId
 * @param {{ label?: unknown; description?: unknown; weight?: unknown; expectedUpdatedAt?: unknown }} [patch]
 * @param {{ db?: any; expectedUpdatedAt?: unknown; requireVersion?: boolean }} [options]
 * @returns {GraphCustomRelation & Record<string, any>}
 */
function updateRelation(appPaths, relationId, patch = {}, options = {}) {
  const targetId = cleanString(relationId);
  if (!targetId) throw new Error('relationId is required');

  const expectedUpdatedAt = options.expectedUpdatedAt !== undefined
    ? options.expectedUpdatedAt
    : patch?.expectedUpdatedAt;

  assertLegacyJsonReadableBeforeCreateDb(appPaths, options.db);

  return withGraphRelationDb(appPaths, options, (db) => {
    migrateLegacyJsonIfNeeded(db, appPaths);
    return withTransaction(db, () => {
      const existing = selectRelationByIdFromDb(db, targetId);
      if (!existing) {
        throw Object.assign(new Error(`Graph relation does not exist: ${targetId}`), {
          code: 'NODE_NOT_FOUND',
          details: { relationId: targetId },
        });
      }
      if (cleanString(existing.type) === 'ai_suggested') {
        throw new Error('Retired AI relations cannot be edited.');
      }

      const checkedVersion = assertRelationVersion('update', targetId, existing, {
        expectedUpdatedAt,
        requireVersion: Boolean(options.requireVersion),
      });

      const nextLabel = patch?.label === undefined ? cleanString(existing.label) : cleanString(patch.label);
      if (!nextLabel) throw new Error('Relation label cannot be empty.');
      if (nextLabel.length > MAX_RELATION_LABEL_LENGTH) {
        throw new Error(`Relation label must be at most ${MAX_RELATION_LABEL_LENGTH} characters.`);
      }
      const nextDescription = patch?.description === undefined
        ? cleanString(existing.description)
        : cleanString(patch.description);
      if (nextDescription.length > MAX_RELATION_DESCRIPTION_LENGTH) {
        throw new Error(`Relation description must be at most ${MAX_RELATION_DESCRIPTION_LENGTH} characters.`);
      }
      const nextWeight = patch?.weight === undefined
        ? (Number(existing.weight) || DEFAULT_RELATION_WEIGHT)
        : Number(patch.weight);
      if (!Number.isFinite(nextWeight)) {
        throw new Error('Relation weight must be a number between 0.1 and 1.');
      }

      const clampedWeight = Math.max(0.1, Math.min(1, nextWeight));
      const updatedAt = Math.max(Date.now(), (Number(existing.updatedAt) || 0) + 1);

      const result = checkedVersion
        ? db.prepare(`
            UPDATE graph_custom_relations
            SET type = ?, label = ?, description = ?, weight = ?, updated_at = ?
            WHERE id = ? AND updated_at = ?
          `).run(
            'custom_relation',
            nextLabel,
            nextDescription,
            clampedWeight,
            updatedAt,
            targetId,
            Number(expectedUpdatedAt),
          )
        : db.prepare(`
            UPDATE graph_custom_relations
            SET type = ?, label = ?, description = ?, weight = ?, updated_at = ?
            WHERE id = ?
          `).run(
            'custom_relation',
            nextLabel,
            nextDescription,
            clampedWeight,
            updatedAt,
            targetId,
          );

      if (checkedVersion && Number(result?.changes) === 0) {
        const latest = selectRelationByIdFromDb(db, targetId);
        throw Object.assign(
          new Error(`Graph relation version conflict for ${targetId}: expected ${expectedUpdatedAt}, current is ${latest?.updatedAt ?? 0}.`),
          {
            code: 'GRAPH_RELATION_CONFLICT',
            details: {
              relationId: targetId,
              expectedUpdatedAt: Number(expectedUpdatedAt),
              currentUpdatedAt: Number(latest?.updatedAt) || 0,
            },
          },
        );
      }

      return {
        ...existing,
        source: existing.source,
        target: existing.target,
        type: 'custom_relation',
        label: nextLabel,
        description: nextDescription,
        weight: clampedWeight,
        updatedAt,
      };
    });
  });
}

/**
 * Delete a custom relation atomically inside a `BEGIN IMMEDIATE` transaction with
 * optional `expectedUpdatedAt` optimistic locking.
 *
 * @param {any} appPaths
 * @param {string} relationId
 * @param {{ db?: any; expectedUpdatedAt?: unknown; requireVersion?: boolean; throwIfNotFound?: boolean }} [options]
 * @returns {{ deleted: boolean; relationId: string }}
 */
function deleteRelation(appPaths, relationId, options = {}) {
  const targetId = cleanString(relationId);
  if (!targetId) {
    if (options.throwIfNotFound) {
      throw new Error('relationId is required');
    }
    return { deleted: false, relationId: '' };
  }

  assertLegacyJsonReadableBeforeCreateDb(appPaths, options.db);

  return withGraphRelationDb(appPaths, options, (db) => {
    migrateLegacyJsonIfNeeded(db, appPaths);
    return withTransaction(db, () => {
      const existing = selectRelationByIdFromDb(db, targetId);
      if (!existing) {
        if (options.throwIfNotFound) {
          throw Object.assign(new Error(`Graph relation does not exist: ${targetId}`), {
            code: 'NODE_NOT_FOUND',
            details: { relationId: targetId },
          });
        }
        return { deleted: false, relationId: targetId };
      }

      if (cleanString(existing.type) === 'ai_suggested') {
        throw new Error('Retired AI relations cannot be edited.');
      }

      const checkedVersion = assertRelationVersion('delete', targetId, existing, {
        expectedUpdatedAt: options.expectedUpdatedAt,
        requireVersion: Boolean(options.requireVersion),
      });

      const result = checkedVersion
        ? db.prepare('DELETE FROM graph_custom_relations WHERE id = ? AND updated_at = ?')
          .run(targetId, Number(options.expectedUpdatedAt))
        : db.prepare('DELETE FROM graph_custom_relations WHERE id = ?').run(targetId);

      if (checkedVersion && Number(result?.changes) === 0) {
        const latest = selectRelationByIdFromDb(db, targetId);
        throw Object.assign(
          new Error(`Graph relation version conflict for ${targetId}: expected ${options.expectedUpdatedAt}, current is ${latest?.updatedAt ?? 0}.`),
          {
            code: 'GRAPH_RELATION_CONFLICT',
            details: {
              relationId: targetId,
              expectedUpdatedAt: Number(options.expectedUpdatedAt),
              currentUpdatedAt: Number(latest?.updatedAt) || 0,
            },
          },
        );
      }

      return { deleted: Number(result?.changes) > 0, relationId: targetId };
    });
  });
}

/**
 * Delete all custom relations whose source or target matches any of the given node IDs.
 * Intended for transactional cleanup when papers or notes are deleted (KG-05).
 *
 * @param {any} db
 * @param {string[]} [nodeIds]
 * @returns {number}
 */
function deleteRelationsForNodesInDb(db, nodeIds = []) {
  if (!db || !db.isOpen || !tableExists(db, 'graph_custom_relations')) {
    return 0;
  }
  const normalized = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(cleanString).filter(Boolean))];
  if (normalized.length === 0) return 0;

  let deleted = 0;
  const CHUNK_SIZE = 200;
  for (let offset = 0; offset < normalized.length; offset += CHUNK_SIZE) {
    const chunk = normalized.slice(offset, offset + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const result = db.prepare(
      `DELETE FROM graph_custom_relations WHERE source IN (${placeholders}) OR target IN (${placeholders})`,
    ).run(...chunk, ...chunk);
    deleted += Number(result?.changes) || 0;
  }
  return deleted;
}

/**
 * Compatibility wrapper matching the former JSON relation store reader shape.
 *
 * @param {any} appPaths
 * @param {{ readOnly?: boolean; db?: any }} [options]
 * @returns {{ version: number; relations: Array<GraphCustomRelation & Record<string, any>> }}
 */
function readRelationStore(appPaths, options = {}) {
  return {
    version: 1,
    relations: listRelations(appPaths, options),
  };
}

/**
 * Compatibility wrapper writing a full relation snapshot atomically into SQLite
 * (or legacy JSON if no library DB is configured/present).
 *
 * @param {any} appPaths
 * @param {{ relations?: Array<Record<string, any>> }} store
 * @param {{ db?: any }} [options]
 */
function writeRelationStore(appPaths, store, options = {}) {
  const relations = Array.isArray(store?.relations) ? store.relations : [];
  if (!hasConfiguredOrExistingSqliteDb(appPaths, options?.db)) {
    const filePath = relationStorePath(appPaths);
    if (filePath) {
      writeJsonSync(filePath, { version: 1, relations });
    }
    return;
  }

  withGraphRelationDb(appPaths, options, (db) => {
    migrateLegacyJsonIfNeeded(db, appPaths);
    withTransaction(db, () => {
      const normalized = relations
        .filter((/** @type {any} */ rel) => cleanString(rel?.type) !== 'ai_suggested')
        .map((/** @type {any} */ rel) => ({
          relation: normalizeCustomRelation(rel, { strict: false }),
          extra: extractExtraMetadata(rel),
        }))
        .filter((entry) => Boolean(entry.relation));

      const keepIds = normalized.map((entry) => /** @type {GraphCustomRelation} */ (entry.relation).id);
      if (keepIds.length === 0) {
        db.prepare('DELETE FROM graph_custom_relations').run();
      } else {
        const placeholders = keepIds.map(() => '?').join(', ');
        db.prepare(`DELETE FROM graph_custom_relations WHERE id NOT IN (${placeholders})`).run(...keepIds);
      }

      const upsert = db.prepare(`
        INSERT INTO graph_custom_relations (
          id, source, target, type, label, description, weight, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          source = excluded.source,
          target = excluded.target,
          type = excluded.type,
          label = excluded.label,
          description = excluded.description,
          weight = excluded.weight,
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at
      `);

      for (const entry of normalized) {
        const rel = /** @type {GraphCustomRelation} */ (entry.relation);
        const metadataJson = entry.extra ? JSON.stringify(entry.extra) : null;
        upsert.run(
          rel.id,
          rel.source,
          rel.target,
          rel.type,
          rel.label,
          rel.description,
          rel.weight,
          metadataJson,
          rel.createdAt,
          rel.updatedAt,
        );
      }
    });
  });
}

module.exports = {
  DEFAULT_MAX_BATCH_CREATE,
  DEFAULT_RELATION_WEIGHT,
  MAX_RELATION_DESCRIPTION_LENGTH,
  MAX_RELATION_LABEL_LENGTH,
  MIGRATED_RELATION_STORE_SUFFIX,
  RELATION_STORE_FILE,
  batchCreateRelations,
  corruptedRelationStoreError,
  createRelation,
  deleteRelation,
  deleteRelationsForNodesInDb,
  ensureGraphRelationSchema,
  extractExtraMetadata,
  hasConfiguredOrExistingSqliteDb,
  listRelations,
  migrateLegacyJsonIfNeeded,
  migrateRetiredAiRelations,
  migratedRelationStorePath,
  normalizeCustomRelation,
  openGraphRelationDatabase,
  readLegacyRelationText,
  readRelationStore,
  relationStorePath,
  resolveGraphRelationDatabasePath,
  updateRelation,
  writeRelationStore,
};
