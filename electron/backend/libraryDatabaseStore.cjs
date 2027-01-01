const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync, sqlStringLiteral, withTransaction } = require('./nodeSqlite.cjs');
const { cleanString, readJson, writeJsonSync } = require('./utils.cjs');
const { normalizePaperYear } = require('./metadataValidation.cjs');
const { comparablePath } = require('../shared/pathUtils.cjs');
const {
  normalizeAuthorKey,
  normalizeRorId,
  safeNormalizeOrcid,
} = require('../../src/shared/authorIdentity.cjs');
const {
  buildLibraryFilter,
  libraryOrderClause,
  normalizePage,
} = require('./libraryQuery.cjs');
const { isManagedPath } = require('./pdfAssetGovernance.cjs');
const {
  deleteSessionsForPaperInDb,
  ensureQaSessionSchema,
} = require('./qaSessionStore.cjs');
const {
  deleteRelationsForNodesInDb,
  ensureGraphRelationSchema,
} = require('./graphRelationStore.cjs');

const { assertTranslationCombinations } = require('./translatedPdfAttachments.cjs');
const pdfStore = require('./pdfAttachmentStore.cjs');

const LIBRARY_SCHEMA_VERSION = 3;

function openDatabase(databasePath, snapshotBeforeUpgrade = false) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath, { timeout: 5000 });
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version > LIBRARY_SCHEMA_VERSION) throw new Error('UNSUPPORTED_LIBRARY_VERSION');
    if (snapshotBeforeUpgrade && version < 3 && db.prepare("SELECT 1 FROM sqlite_master WHERE name='papers'").get()) {
      const snapshot = databasePath + '.pre-v3.sqlite';
      const destination = fs.existsSync(snapshot) ? snapshot + '.' + crypto.randomUUID() : snapshot;
      db.exec('VACUUM main INTO ' + sqlStringLiteral(destination));
    }
  } catch (error) {
    db.close();
    throw error;
  }
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -32768;');
  db.exec('PRAGMA foreign_keys = ON;');
  createSchema(db);
  return db;
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS library_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id TEXT,
      sort_order INTEGER NOT NULL,
      is_system INTEGER NOT NULL,
      system_key TEXT,
      default_rag_enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS papers (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      title_zh TEXT,
      year TEXT,
      publication TEXT,
      doi TEXT,
      url TEXT,
      abstract_text TEXT,
      item_type TEXT,
      publisher TEXT,
      institution TEXT,
      report_number TEXT,
      volume TEXT,
      issue TEXT,
      pages TEXT,
      isbn TEXT,
      issn TEXT,
      language TEXT,
      citation_key TEXT,
      tier TEXT,
      imported_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_read_at INTEGER,
      reading_progress REAL NOT NULL,
      is_favorite INTEGER NOT NULL,
      user_note TEXT,
      ai_summary TEXT,
      citation TEXT,
      source TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      references_fetched_at INTEGER,
      cited_by_count INTEGER,
      arxiv_id TEXT
    );

    CREATE TABLE IF NOT EXISTS paper_keywords (
      paper_id TEXT NOT NULL,
      keyword TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      PRIMARY KEY (paper_id, sort_order),
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS authors (
      id TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      name TEXT NOT NULL,
      given_name TEXT,
      family_name TEXT,
      affiliation TEXT,
      orcid TEXT,
      ror_id TEXT,
      sort_order INTEGER NOT NULL,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS author_aliases (
      alias_key TEXT PRIMARY KEY,
      canonical_key TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      canonical_orcid TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tags (
      id TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT,
      sort_order INTEGER NOT NULL,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS paper_categories (
      paper_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      PRIMARY KEY (paper_id, category_id),
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      paper_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      original_path TEXT,
      stored_path TEXT NOT NULL,
      relative_path TEXT,
      language TEXT,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      content_hash TEXT,
      created_at INTEGER NOT NULL,
      missing INTEGER NOT NULL,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );

    -- Note: legacy paper_citations table (from retired Office plugin) is deprecated;
    -- do not write to it. Keep any existing rows untouched for read-safe backward compatibility.
    CREATE TABLE IF NOT EXISTS paper_references (
      id TEXT PRIMARY KEY,
      paper_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      doi TEXT,
      title TEXT,
      authors TEXT,
      year TEXT,
      journal TEXT,
      volume TEXT,
      issue TEXT,
      pages TEXT,
      unstructured TEXT,
      arxiv_id TEXT,
      fetched_at INTEGER NOT NULL,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pdf_assets (
      asset_id TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      format TEXT NOT NULL DEFAULT 'application/pdf',
      created_at INTEGER NOT NULL,
      availability TEXT NOT NULL DEFAULT 'verified'
    );

    CREATE TABLE IF NOT EXISTS pdf_asset_locations (
      location_id TEXT PRIMARY KEY,
      asset_id TEXT NOT NULL,
      root_id TEXT,
      relative_path TEXT,
      absolute_path TEXT NOT NULL,
      ownership TEXT NOT NULL,
      replica_role TEXT NOT NULL DEFAULT 'primary',
      verified_at INTEGER NOT NULL,
      FOREIGN KEY (asset_id) REFERENCES pdf_assets(asset_id)
    );

    CREATE TABLE IF NOT EXISTS pdf_attachment_bindings (
      attachment_id TEXT PRIMARY KEY,
      paper_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      role TEXT NOT NULL,
      language TEXT,
      derived_from_asset_id TEXT,
      display_name TEXT,
      original_filename TEXT,
      FOREIGN KEY (asset_id) REFERENCES pdf_assets(asset_id)
    );

    CREATE TABLE IF NOT EXISTS pdf_path_aliases (
      alias_id TEXT PRIMARY KEY,
      library_id TEXT NOT NULL,
      old_locator TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      location_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (library_id, old_locator, operation_id),
      FOREIGN KEY (asset_id) REFERENCES pdf_assets(asset_id),
      FOREIGN KEY (location_id) REFERENCES pdf_asset_locations(location_id)
    );

    CREATE TABLE IF NOT EXISTS pdf_asset_operations (
      operation_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      rule_version INTEGER NOT NULL,
      plan_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      progress_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS saved_views (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      filter_json TEXT NOT NULL,
      sort_by TEXT,
      sort_direction TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS paper_processing_status (
      paper_id TEXT PRIMARY KEY,
      mineru_status TEXT NOT NULL DEFAULT 'unknown',
      mineru_cache_dir TEXT,
      page_count INTEGER,
      updated_at INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_papers_sort_order ON papers(sort_order);
    CREATE INDEX IF NOT EXISTS idx_papers_imported_at ON papers(imported_at);
    CREATE INDEX IF NOT EXISTS idx_papers_is_favorite ON papers(is_favorite);
    CREATE INDEX IF NOT EXISTS idx_attachments_paper_id ON attachments(paper_id);
    CREATE INDEX IF NOT EXISTS idx_authors_paper_id ON authors(paper_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_author_aliases_canonical_key ON author_aliases(canonical_key);
    CREATE INDEX IF NOT EXISTS idx_tags_paper_id ON tags(paper_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_paper_categories_category_id ON paper_categories(category_id);
    CREATE INDEX IF NOT EXISTS idx_paper_references_paper_id ON paper_references(paper_id);
    CREATE INDEX IF NOT EXISTS idx_paper_references_doi ON paper_references(doi);
    CREATE INDEX IF NOT EXISTS idx_pdf_asset_locations_asset ON pdf_asset_locations(asset_id);
    CREATE INDEX IF NOT EXISTS idx_pdf_attachment_bindings_asset ON pdf_attachment_bindings(asset_id);
    CREATE INDEX IF NOT EXISTS idx_pdf_path_aliases_locator ON pdf_path_aliases(library_id, old_locator);
    CREATE INDEX IF NOT EXISTS idx_pdf_asset_operations_status ON pdf_asset_operations(status);
  `);

  migrateRepeatedIdListTable(db, 'authors', `
    CREATE TABLE authors (
      id TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      name TEXT NOT NULL,
      given_name TEXT,
      family_name TEXT,
      affiliation TEXT,
      orcid TEXT,
      ror_id TEXT,
      sort_order INTEGER NOT NULL,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    )
  `, 'id, paper_id, name, given_name, family_name, affiliation, orcid, ror_id, sort_order');

  migrateRepeatedIdListTable(db, 'tags', `
    CREATE TABLE tags (
      id TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT,
      sort_order INTEGER NOT NULL,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    )
  `, 'id, paper_id, name, color, sort_order');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_authors_paper_id ON authors(paper_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_tags_paper_id ON tags(paper_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_paper_references_paper_id ON paper_references(paper_id);
    CREATE INDEX IF NOT EXISTS idx_paper_references_doi ON paper_references(doi);
  `);

  ensureColumn(db, 'papers', 'title_zh', 'TEXT');
  ensureColumn(db, 'papers', 'item_type', 'TEXT');
  ensureColumn(db, 'papers', 'publisher', 'TEXT');
  ensureColumn(db, 'papers', 'institution', 'TEXT');
  ensureColumn(db, 'papers', 'report_number', 'TEXT');
  ensureColumn(db, 'papers', 'volume', 'TEXT');
  ensureColumn(db, 'papers', 'issue', 'TEXT');
  ensureColumn(db, 'papers', 'pages', 'TEXT');
  ensureColumn(db, 'papers', 'isbn', 'TEXT');
  ensureColumn(db, 'papers', 'issn', 'TEXT');
  ensureColumn(db, 'papers', 'language', 'TEXT');
  ensureColumn(db, 'papers', 'citation_key', 'TEXT');
  ensureColumn(db, 'papers', 'tier', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_papers_tier ON papers(tier)');
  ensureColumn(db, 'authors', 'affiliation', 'TEXT');
  ensureColumn(db, 'authors', 'orcid', 'TEXT');
  ensureColumn(db, 'authors', 'ror_id', 'TEXT');
  ensureColumn(db, 'categories', 'default_rag_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'papers', 'rag_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'papers', 'references_fetched_at', 'INTEGER');
  ensureColumn(db, 'papers', 'cited_by_count', 'INTEGER');
  ensureColumn(db, 'papers', 'arxiv_id', 'TEXT');
  ensureColumn(db, 'attachments', 'language', 'TEXT');
  migrateLegacyPaperProcessingStatusTable(db);
  ensureColumn(db, 'paper_processing_status', 'mineru_status', "TEXT NOT NULL DEFAULT 'unknown'");
  ensureColumn(db, 'paper_processing_status', 'mineru_cache_dir', 'TEXT');
  ensureColumn(db, 'paper_processing_status', 'page_count', 'INTEGER');
  ensureColumn(db, 'paper_processing_status', 'updated_at', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_paper_processing_status_mineru ON paper_processing_status(mineru_status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_papers_arxiv_id ON papers(arxiv_id)');
  db.exec("UPDATE paper_processing_status SET mineru_status = 'parsed' WHERE mineru_status = 'available'");

  db.exec(`DELETE FROM library_settings WHERE key = 'backupEnabled'`);
  ensureColumn(db, 'paper_references', 'arxiv_id', 'TEXT');
  require('./pdfBookmarkStore.cjs').ensurePdfBookmarkSchema(db);
  require('./comparisonMatrixStore.cjs').ensureComparisonMatrixSchema(db);
  ensureQaSessionSchema(db);
  ensureGraphRelationSchema(db);
  applyLibrarySchemaMigrations(db);
  pdfStore.ensurePdfLifecycleSchema(db, ensureColumn);
  pdfStore.backfillPdfSources(db, ensureColumn);
}

function applyLibrarySchemaMigrations(db) {
  const currentVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version) || 0;
  if (currentVersion >= LIBRARY_SCHEMA_VERSION) {
    return currentVersion;
  }

  withTransaction(db, () => {
    const versionInTx = Number(db.prepare('PRAGMA user_version').get()?.user_version) || 0;
    if (versionInTx >= LIBRARY_SCHEMA_VERSION) {
      return;
    }
    if (versionInTx < 2) {
      ensureGraphRelationSchema(db);
    }
    if (versionInTx < 3) pdfStore.migratePdfSources(db, ensureColumn);
    db.exec(`PRAGMA user_version = ${LIBRARY_SCHEMA_VERSION};`);
  });

  return LIBRARY_SCHEMA_VERSION;
}

function ensureColumn(db, tableName, columnName, columnDefinition) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();

  if (columns.some((column) => column.name === columnName)) return;

  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
}

function tableHasPrimaryKey(db, tableName) {
  return db
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .some((column) => Number(column.pk) > 0);
}

function migrateRepeatedIdListTable(db, tableName, createSql, columns) {
  if (!tableHasPrimaryKey(db, tableName)) return;

  const tempTableName = `${tableName}_legacy_${Date.now()}`;

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    withTransaction(db, () => {
      db.exec(`ALTER TABLE ${tableName} RENAME TO ${tempTableName}`);
      db.exec(createSql);
      const targetColumns = columns.split(',').map((column) => column.trim()).filter(Boolean);
      const sourceColumns = new Set(
        db.prepare(`PRAGMA table_info(${tempTableName})`).all().map((column) => column.name),
      );
      const sourceExpressions = targetColumns.map((column) => sourceColumns.has(column) ? column : 'NULL');
      db.exec(`
        INSERT INTO ${tableName} (${targetColumns.join(', ')})
        SELECT ${sourceExpressions.join(', ')}
        FROM ${tempTableName}
      `);
      db.exec(`DROP TABLE ${tempTableName}`);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateLegacyPaperProcessingStatusTable(db) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'paper_processing_status'")
    .get();
  const tableSql = typeof row?.sql === 'string' ? row.sql : '';
  const hasLegacyCheck = Boolean(tableSql && /\bCHECK\s*\(/i.test(tableSql) && !/'parsed'/i.test(tableSql));
  const legacyTriggers = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'invalidate_mineru_status_after_%'")
    .all()
    .map((entry) => cleanString(entry?.name))
    .filter(Boolean);

  if (!hasLegacyCheck && legacyTriggers.length === 0) {
    return;
  }

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    withTransaction(db, () => {
      for (const triggerName of legacyTriggers) {
        db.exec(`DROP TRIGGER IF EXISTS "${triggerName.replace(/"/g, '""')}"`);
      }
      if (!hasLegacyCheck) return;
      const nextTableName = `paper_processing_status_new_${Date.now()}`;
      db.exec(`
        CREATE TABLE ${nextTableName} (
          paper_id TEXT PRIMARY KEY,
          mineru_status TEXT NOT NULL DEFAULT 'unknown',
          mineru_cache_dir TEXT,
          page_count INTEGER,
          updated_at INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
        )
      `);
      const sourceColumns = new Set(
        db.prepare('PRAGMA table_info(paper_processing_status)').all().map((column) => column.name),
      );
      const statusExpr = sourceColumns.has('mineru_status')
        ? "CASE WHEN mineru_status = 'available' THEN 'parsed' ELSE COALESCE(mineru_status, 'unknown') END"
        : "'unknown'";
      const cacheDirExpr = sourceColumns.has('mineru_cache_dir') ? 'mineru_cache_dir' : 'NULL';
      const pageCountExpr = sourceColumns.has('page_count') ? 'page_count' : 'NULL';
      const updatedAtExpr = sourceColumns.has('updated_at') ? 'COALESCE(updated_at, 0)' : '0';
      db.exec(`
        INSERT INTO ${nextTableName} (paper_id, mineru_status, mineru_cache_dir, page_count, updated_at)
        SELECT paper_id, ${statusExpr}, ${cacheDirExpr}, ${pageCountExpr}, ${updatedAtExpr}
        FROM paper_processing_status
      `);
      db.exec('DROP TABLE paper_processing_status');
      db.exec(`ALTER TABLE ${nextTableName} RENAME TO paper_processing_status`);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function boolToInteger(value) {
  return value ? 1 : 0;
}

function parseJsonValue(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function loadKeyValueTable(db, tableName) {
  return Object.fromEntries(
    db
      .prepare(`SELECT key, value_json FROM ${tableName} ORDER BY key`)
      .all()
      .map((row) => [row.key, parseJsonValue(row.value_json)]),
  );
}

function saveKeyValueTable(db, tableName, values) {
  const entries = Object.entries(values ?? {});

  if (entries.length === 0) {
    db.prepare(`DELETE FROM ${tableName}`).run();
    return;
  }

  // 按键 UPSERT，只删除本次确实移除的键；不再先清空全表再重插，
  // 避免与并发写入者互相覆盖。
  const placeholders = entries.map(() => '?').join(', ');
  db.prepare(`DELETE FROM ${tableName} WHERE key NOT IN (${placeholders})`)
    .run(...entries.map(([key]) => key));

  const upsert = db.prepare(`
    INSERT INTO ${tableName} (key, value_json) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
  `);

  for (const [key, value] of entries) {
    upsert.run(key, JSON.stringify(value ?? null));
  }
}

function rowsByPaperId(rows) {
  const grouped = new Map();

  for (const row of rows) {
    if (!grouped.has(row.paper_id)) grouped.set(row.paper_id, []);
    grouped.get(row.paper_id).push(row);
  }

  return grouped;
}

// MCP read-only previews can open pre-migration databases before the desktop app.
function paperSelectColumns(db) {
  if (db.isReadOnly && !db.prepare("SELECT 1 FROM pragma_table_info('papers') WHERE name='cited_by_count'").get()) {
    return PAPER_SELECT_COLUMNS;
  }
  return PAPER_SELECT_COLUMNS + ', cited_by_count AS citedByCount, arxiv_id AS arxivId';
}

const PAPER_SELECT_COLUMNS = `
  id,
  title,
  title_zh AS titleZh,
  year,
  publication,
  doi,
  url,
  abstract_text AS abstractText,
  item_type AS itemType,
  publisher,
  institution,
  report_number AS reportNumber,
  volume,
  issue,
  pages,
  isbn,
  issn,
  language,
  citation_key AS citationKey,
  tier,
  imported_at AS importedAt,
  updated_at AS updatedAt,
  last_read_at AS lastReadAt,
  reading_progress AS readingProgress,
  is_favorite AS isFavorite,
  user_note AS userNote,
  ai_summary AS aiSummary,
  citation,
  source,
  sort_order AS sortOrder,
  rag_enabled AS ragEnabled
`;

/**
 * 列表摘要投影：不含 abstract/doi/url/keywords 等大字段，供阅读进度等
 * 单篇增量刷新使用；关联表仍按一个论文 id 水合。
 */
const PAPER_SUMMARY_SELECT_COLUMNS = `
  id,
  title,
  title_zh AS titleZh,
  year,
  publication,
  item_type AS itemType,
  tier,
  imported_at AS importedAt,
  updated_at AS updatedAt,
  last_read_at AS lastReadAt,
  reading_progress AS readingProgress,
  is_favorite AS isFavorite,
  ai_summary AS aiSummary,
  source,
  sort_order AS sortOrder,
  rag_enabled AS ragEnabled
`;

function normalizeMineruStatus(value) {
  const normalized = cleanString(value).toLowerCase();
  if (normalized === 'parsed' || normalized === 'available') return 'parsed';
  if (normalized === 'missing') return 'missing';
  return 'unknown';
}

function normalizeOptionalPageCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.trunc(num);
}

function hasPaperProcessingPageCountColumn(db) {
  try {
    return db
      .prepare('PRAGMA table_info(paper_processing_status)')
      .all()
      .some((column) => column.name === 'page_count');
  } catch {
    return false;
  }
}

function mapPaperRows(paperRows, { sources, keywordRows, authorRows, tagRows, categoryRows, attachmentRows, processingStatusRows }) {
  return paperRows.map((paper) => {
    const statusEntry = processingStatusRows?.get(paper.id);
    const mineruStatus = typeof statusEntry === 'string'
      ? statusEntry
      : (statusEntry?.mineruStatus ?? 'unknown');
    const pageCount = typeof statusEntry === 'object' && statusEntry !== null
      ? (statusEntry.pageCount ?? null)
      : null;
    const source = pdfStore.sourceFields(sources.get(paper.id), attachmentRows.get(paper.id) ?? []);
    return pdfStore.trackSnapshot({
      ...paper,
      ...source,
      tier: paper.tier ?? null,
      isFavorite: Boolean(paper.isFavorite),
      ragEnabled: paper.ragEnabled !== 0 && paper.ragEnabled !== false,
      mineruStatus,
      pageCount,
      keywords: (keywordRows.get(paper.id) ?? []).map((row) => row.keyword),
      authors: (authorRows.get(paper.id) ?? []).map(({ paper_id: _paperId, rorId, ...author }) => (
        rorId ? { ...author, rorId } : author
      )),
      tags: (tagRows.get(paper.id) ?? []).map(({ paper_id: _paperId, ...tag }) => tag),
      categoryIds: (categoryRows.get(paper.id) ?? []).map((row) => row.category_id),
      attachments: (attachmentRows.get(paper.id) ?? []).map(({ paper_id: _paperId, missing, ...attachment }) => ({
        ...attachment,
        pageCount: attachment.pageCount ?? (attachment.id === source.primaryAttachmentId ? pageCount : null),
        ownership: pdfStore.readOwnership(attachment.ownership),
        paperId: paper.id,
        missing: Boolean(missing),
      })),
    });
  });
}

/**
 * 只为给定 papers 行加载关联表（keywords/authors/tags/categories/attachments），
 * 供 SQL 分页按页水合，避免全库关联扫描。
 */
function hydratePaperRows(db, paperRows) {
  if (paperRows.length === 0) return [];

  const ids = paperRows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(', ');
  const keywordRows = rowsByPaperId(db.prepare(`
    SELECT paper_id, keyword
    FROM paper_keywords
    WHERE paper_id IN (${placeholders})
    ORDER BY paper_id, sort_order
  `).all(...ids));
  const authorRows = rowsByPaperId(db.prepare(`
    SELECT
      paper_id,
      id,
      name,
      given_name AS givenName,
      family_name AS familyName,
      affiliation,
      orcid,
      ror_id AS rorId,
      sort_order AS sortOrder
    FROM authors
    WHERE paper_id IN (${placeholders})
    ORDER BY paper_id, sort_order
  `).all(...ids));
  const tagRows = rowsByPaperId(db.prepare(`
    SELECT
      paper_id,
      id,
      name,
      color,
      sort_order AS sortOrder
    FROM tags
    WHERE paper_id IN (${placeholders})
    ORDER BY paper_id, sort_order
  `).all(...ids));
  const categoryRows = rowsByPaperId(db.prepare(`
    SELECT paper_id, category_id
    FROM paper_categories
    WHERE paper_id IN (${placeholders})
    ORDER BY paper_id, sort_order
  `).all(...ids));
  const attachmentRows = rowsByPaperId(db.prepare(`
    SELECT
      paper_id,
      id,
      kind,
      original_path AS originalPath,
      stored_path AS storedPath,
      relative_path AS relativePath,
      language,
      ${pdfStore.attachmentColumns(db)}
      file_name AS fileName,
      mime_type AS mimeType,
      file_size AS fileSize,
      content_hash AS contentHash,
      created_at AS createdAt,
      missing
    FROM attachments
    WHERE paper_id IN (${placeholders})
    ORDER BY paper_id, created_at, id
  `).all(...ids));

  const hasPageCountCol = hasPaperProcessingPageCountColumn(db);
  const processingStatusRows = new Map(
    db.prepare(`
      SELECT
        paper_id,
        mineru_status AS mineruStatus
        ${hasPageCountCol ? ', page_count AS pageCount' : ''}
      FROM paper_processing_status
      WHERE paper_id IN (${placeholders})
    `).all(...ids).map((row) => [
      row.paper_id,
      {
        mineruStatus: normalizeMineruStatus(row.mineruStatus),
        pageCount: hasPageCountCol ? normalizeOptionalPageCount(row.pageCount) : null,
      },
    ]),
  );

  return mapPaperRows(paperRows, {
    sources: pdfStore.readSources(db, ids),
    keywordRows,
    authorRows,
    tagRows,
    categoryRows,
    attachmentRows,
    processingStatusRows,
  });
}

/** SQL 分页查询（P2-1）：筛选/搜索/排序/分页全部下推，返回 { papers, total, offset, limit }。 */
function queryPapersFromDb(db, request = {}) {
  const { limit, offset } = normalizePage(request);
  const filter = buildLibraryFilter(db, request);
  const total = db
    .prepare(`${filter.cteSql} SELECT COUNT(*) AS n FROM papers p ${filter.whereSql}`)
    .get(...filter.params).n;
  const rows = db
    .prepare(
      `${filter.cteSql} SELECT ${paperSelectColumns(db)} FROM papers p ${filter.whereSql} ${libraryOrderClause(request)} LIMIT ? OFFSET ?`,
    )
    .all(...filter.params, limit, offset);

  return { papers: hydratePaperRows(db, rows), total, offset, limit };
}

/** 与 queryPapersFromDb 同筛选的完整匹配计数（独立 COUNT 查询，不取行）。 */
function countPapersFromDb(db, request = {}) {
  const filter = buildLibraryFilter(db, request);
  return db
    .prepare(`${filter.cteSql} SELECT COUNT(*) AS n FROM papers p ${filter.whereSql}`)
    .get(...filter.params).n;
}

/** 与 queryPapersFromDb 同筛选同排序，仅枚举 id（供全选/批量目标分批枚举，P2-2）。 */
function listPaperIdsFromDb(db, request = {}) {
  const { limit, offset } = normalizePage({ ...request, limit: request?.limit ?? 5000 });
  const filter = buildLibraryFilter(db, request);
  const rows = db
    .prepare(
      `${filter.cteSql} SELECT p.id FROM papers p ${filter.whereSql} ${libraryOrderClause(request)} LIMIT ? OFFSET ?`,
    )
    .all(...filter.params, limit, offset);

  return rows.map((row) => row.id);
}

/** 分类计数独立查询（P2-1）：与 libraryStore.categoryCounts 语义一致，但不加载全库。 */
function categoryCountsFromDb(db) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM papers').get().n;
  const counts = new Map();
  counts.set('all', total);
  counts.set('recent', Math.min(30, total));
  counts.set(
    'uncategorized',
    db.prepare('SELECT COUNT(*) AS n FROM papers p WHERE NOT EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id)').get().n,
  );
  counts.set('favorites', db.prepare('SELECT COUNT(*) AS n FROM papers WHERE is_favorite = 1').get().n);

  const categories = db.prepare('SELECT id, is_system AS isSystem FROM categories').all();
  // UNION（而非 UNION ALL）让递归结果去重，历史数据里万一存在环也会自然终止。
  const countDescendants = db.prepare(`
    WITH RECURSIVE d(id) AS (
      SELECT ?
      UNION
      SELECT c.id FROM categories c JOIN d ON c.parent_id = d.id
    )
    SELECT COUNT(DISTINCT pc.paper_id) AS n FROM paper_categories pc WHERE pc.category_id IN (SELECT id FROM d)
  `);

  for (const category of categories) {
    if (category.isSystem) continue;
    counts.set(category.id, countDescendants.get(category.id).n);
  }

  return counts;
}

/** 分类列表 + 计数（替代 attachCategoryCounts(store.load())，不加载 papers）。 */
function listCategoriesWithCountsFromDb(db) {
  const counts = categoryCountsFromDb(db);
  const categoryCols = new Set(db.prepare('PRAGMA table_info(categories)').all().map((row) => row.name));
  const defaultRagSelect = categoryCols.has('default_rag_enabled')
    ? 'COALESCE(default_rag_enabled, 1) AS defaultRagEnabled,'
    : '1 AS defaultRagEnabled,';
  const categories = db.prepare(`
    SELECT
      id,
      name,
      parent_id AS parentId,
      sort_order AS sortOrder,
      is_system AS isSystem,
      system_key AS systemKey,
      ${defaultRagSelect}
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM categories
    ORDER BY is_system DESC, (parent_id IS NOT NULL), sort_order, name
  `).all();

  return categories.map((category) => {
    const isSystem = Boolean(category.isSystem);
    return {
      ...category,
      isSystem,
      defaultRagEnabled: isSystem ? true : (category.defaultRagEnabled !== 0 && category.defaultRagEnabled !== false),
      paperCount: isSystem ? counts.get(category.systemKey) ?? 0 : counts.get(category.id) ?? 0,
    };
  });
}

function getPaperFromDb(db, paperId) {
  const id = cleanString(paperId);
  if (!id) return null;
  const row = db.prepare(`SELECT ${paperSelectColumns(db)} FROM papers WHERE id = ?`).get(id);
  if (!row) return null;
  const paper = hydratePaperRows(db, [row])[0];
  return pdfStore.recomputeEmptyHashesOnRead(db, paper);
}

/** 单篇列表摘要：只取列表/排序/阅读态字段并水合关联表，不返回正文类大字段。 */
function getPaperSummaryFromDb(db, paperId) {
  const id = cleanString(paperId);
  if (!id) return null;
  const row = db.prepare(`SELECT ${PAPER_SUMMARY_SELECT_COLUMNS} FROM papers WHERE id = ?`).get(id);
  if (!row) return null;
  return hydratePaperRows(db, [row])[0];
}

/** 轻量 citationKey 索引：详情表单查重不再需要整库 LiteraturePaper 快照。 */
function listCitationKeysFromDb(db) {
  return db.prepare(`
    SELECT id, citation_key AS citationKey
    FROM papers
    WHERE citation_key IS NOT NULL AND length(trim(citation_key)) > 0
    ORDER BY id
  `).all();
}

function expandPaperRelationNodeIds(paperIds = []) {
  const expanded = [];
  for (const rawId of paperIds) {
    const paperId = cleanString(rawId);
    if (!paperId) continue;
    expanded.push(paperId, `paper:${paperId}`, `native-library:${paperId}`);
  }
  return expanded;
}

/** 批量删除：单事务删除全部 id；返回实际删除数量（不存在的 id 忽略）。 */
function deletePapersFromDb(db, paperIds = []) {  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean))];
  if (ids.length === 0) return 0;

  return withTransaction(db, () => {
    cleanupPdfAssetsForDeletedPapersInDb(db, ids);
    deleteRelationsForNodesInDb(db, expandPaperRelationNodeIds(ids));
    const deleteStatusStatement = db.prepare('DELETE FROM paper_processing_status WHERE paper_id = ?');
    const statement = db.prepare('DELETE FROM papers WHERE id = ?');
    let deleted = 0;
    for (const paperId of ids) {
      deleteStatusStatement.run(paperId);
      deleted += Number(statement.run(paperId).changes) || 0;
    }
    deleteSessionsForPaperInDb(db, ids);
    return deleted;
  });
}

function findAttachmentsByStoredPathInDb(db, storedPath) {
  return db
    .prepare(
      'SELECT id, paper_id AS paperId, stored_path AS storedPath FROM attachments WHERE lower(stored_path) = lower(?)',
    )
    .all(cleanString(storedPath));
}

/**
 * 附件筛选（hasPdf/hasTranslatedPdf/missingFile）只需要 paper id 与附件行，
 * 不需要水合作者/标签/关键词/摘要；供 library_query_papers 避免 store.load()
 * 整库加载后仅用于 stat。
 */
function listAttachmentFilterSnapshotFromDb(db) {
  return {
    paperIds: db.prepare('SELECT id FROM papers').all().map((row) => row.id),
    attachments: db.prepare(`
      SELECT
        id,
        paper_id AS paperId,
        kind,
        original_path AS originalPath,
        stored_path AS storedPath,
        relative_path AS relativePath,
        missing
      FROM attachments
    `).all(),
  };
}

function loadLibrarySettingsFromDb(db) {
  try {
    return loadKeyValueTable(db, 'library_settings');
  } catch {
    // 旧库/半初始化库可能没有 settings 表；只读预览按空设置处理（不会误删文件）。
    return {};
  }
}

function getPaperIdByAttachmentId(db, attachmentId) {
  const row = db
    .prepare('SELECT paper_id AS paperId FROM attachments WHERE id = ?')
    .get(cleanString(attachmentId));
  return row?.paperId ?? null;
}

/**
 * 读取判定受管 PDF 根目录所需的最小设置（仅 2 个主键查询）。
 * @param {any} db
 */
function readManagedRootSettings(db) {
  try {
    const rows = db.prepare(
      "SELECT key, value_json FROM library_settings WHERE key IN ('storageDir', 'translatedPdfDir')",
    ).all();
    /** @type {Record<string, any>} */
    const settings = {};
    for (const row of rows) {
      settings[row.key] = parseJsonValue(row.value_json);
    }
    return settings;
  } catch {
    return {};
  }
}

/** @param {unknown} storedPath */
function normalizeStoredPathForAsset(storedPath) {
  const raw = cleanString(storedPath);
  if (!raw) return '';
  return path.isAbsolute(raw) ? path.resolve(raw) : raw;
}

/**
 * @param {string} storedPath
 * @param {Record<string, any> | null} settings
 * @param {{ dataDir?: string } | null} appPaths
 */
function computeAttachmentOwnership(storedPath, settings, appPaths) {
  if (!storedPath || !path.isAbsolute(storedPath)) return 'external';
  return isManagedPath(storedPath, settings || {}, appPaths) ? 'managed' : 'external';
}

/**
 * 清理不再被任何 `pdf_attachment_bindings` 引用的孤儿 `pdf_assets` 及其关联位置和别名。
 * 严格先删 `pdf_path_aliases` 再删 `pdf_asset_locations` 与 `pdf_assets`，保证外键约束恒成立。
 * @param {any} db
 * @param {string[] | null} [candidateAssetIds]
 */
function cleanupUnreferencedPdfAssetsInDb(db, candidateAssetIds = null) {
  /** @type {string[]} */
  let orphanAssetIds;
  if (Array.isArray(candidateAssetIds)) {
    const unique = [...new Set(candidateAssetIds.map(cleanString).filter(Boolean))];
    if (unique.length === 0) return 0;
    const placeholders = unique.map(() => '?').join(', ');
    orphanAssetIds = db.prepare(`
      SELECT a.asset_id AS assetId
      FROM pdf_assets a
      WHERE a.asset_id IN (${placeholders})
        AND NOT EXISTS (
          SELECT 1 FROM pdf_attachment_bindings b WHERE b.asset_id = a.asset_id
        )
    `).all(...unique).map((row) => row.assetId);
  } else {
    orphanAssetIds = db.prepare(`
      SELECT a.asset_id AS assetId
      FROM pdf_assets a
      WHERE NOT EXISTS (
        SELECT 1 FROM pdf_attachment_bindings b WHERE b.asset_id = a.asset_id
      )
    `).all().map((row) => row.assetId);
  }
  if (orphanAssetIds.length === 0) return 0;

  const deleteAliasesByAsset = db.prepare('DELETE FROM pdf_path_aliases WHERE asset_id = ?');
  const deleteAliasesByLocations = db.prepare(`
    DELETE FROM pdf_path_aliases
    WHERE location_id IN (SELECT location_id FROM pdf_asset_locations WHERE asset_id = ?)
  `);
  const deleteLocations = db.prepare('DELETE FROM pdf_asset_locations WHERE asset_id = ?');
  const deleteAsset = db.prepare('DELETE FROM pdf_assets WHERE asset_id = ?');
  for (const assetId of orphanAssetIds) {
    deleteAliasesByAsset.run(assetId);
    deleteAliasesByLocations.run(assetId);
    deleteLocations.run(assetId);
    deleteAsset.run(assetId);
  }
  return orphanAssetIds.length;
}

/**
 * 将单条附件同步至 `pdf_assets` / `pdf_asset_locations` / `pdf_attachment_bindings`
 * （严格遵守 ADR-0001 使用 ON CONFLICT DO UPDATE，禁用 INSERT OR REPLACE）。
 * 保留既有 `asset_id`、`location_id`、`original_filename`、`derived_from_asset_id` 与 `created_at`。
 *
 * @param {any} db
 * @param {Record<string, any>} attachment
 * @param {{
 *   paperId?: string;
 *   settings?: Record<string, any> | null;
 *   appPaths?: { dataDir?: string } | null;
 *   derivedFromAssetId?: string | null;
 *   timestamp?: number;
 * }} [options]
 */
function syncAttachmentPdfAssetInDb(db, attachment, options = {}) {
  const attachmentKey = cleanString(attachment?.id);
  const paperKey = cleanString(options.paperId || attachment?.paperId);
  if (!attachmentKey || !paperKey) return null;

  const timestamp = Number.isFinite(Number(options.timestamp)) ? Math.trunc(Number(options.timestamp)) : Date.now();
  const storedPath = normalizeStoredPathForAsset(attachment.storedPath);
  const relativePath = cleanString(attachment.relativePath) || null;
  const fileName = cleanString(attachment.fileName) || (storedPath ? path.basename(storedPath) : '');
  const originalPath = cleanString(attachment.originalPath);
  const format = cleanString(attachment.mimeType) || 'application/pdf';
  const kind = cleanString(attachment.kind) || 'pdf';

  const existingBinding = db.prepare(`
    SELECT
      attachment_id AS attachmentId,
      paper_id AS paperId,
      asset_id AS assetId,
      role,
      language,
      derived_from_asset_id AS derivedFromAssetId,
      display_name AS displayName,
      original_filename AS originalFilename
    FROM pdf_attachment_bindings
    WHERE attachment_id = ?
  `).get(attachmentKey);
  const existingAsset = existingBinding?.assetId
    ? db.prepare(`
        SELECT asset_id AS assetId, sha256, byte_length AS byteLength, format, created_at AS createdAt, availability
        FROM pdf_assets
        WHERE asset_id = ?
      `).get(existingBinding.assetId)
    : null;
  const availability = attachment.missing
    ? 'missing'
    : (attachment.availability === 'cloud-only' || existingAsset?.availability === 'cloud-only' || attachment.source === 'cloud-placeholder')
      ? 'cloud-only'
      : 'verified';

  const assetId = existingAsset?.assetId || `pdf_asset_${attachmentKey}`;
  const sha256 = cleanString(attachment.contentHash) || cleanString(existingAsset?.sha256) || '';
  const parsedSize = Number(attachment.fileSize);
  const byteLength = Number.isFinite(parsedSize) && parsedSize >= 0
    ? Math.trunc(parsedSize)
    : (Number(existingAsset?.byteLength) || 0);
  const createdAt = Number(existingAsset?.createdAt) || Number(attachment.createdAt) || timestamp;

  db.prepare(`
    INSERT INTO pdf_assets (asset_id, sha256, byte_length, format, created_at, availability)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(asset_id) DO UPDATE SET
      sha256 = excluded.sha256,
      byte_length = excluded.byte_length,
      format = excluded.format,
      availability = excluded.availability
  `).run(assetId, sha256, byteLength, format, createdAt, availability);

  const existingLocation = db.prepare(`
    SELECT
      location_id AS locationId,
      root_id AS rootId,
      replica_role AS replicaRole
    FROM pdf_asset_locations
    WHERE asset_id = ?
    ORDER BY (replica_role = 'primary') DESC, verified_at DESC, location_id ASC
    LIMIT 1
  `).get(assetId);
  const locationId = existingLocation?.locationId || `pdf_location_${attachmentKey}`;
  const ownership = pdfStore.assetOwnership(attachment.ownership) ?? computeAttachmentOwnership(storedPath, options.settings ?? null, options.appPaths ?? null);

  db.prepare(`
    INSERT INTO pdf_asset_locations (
      location_id, asset_id, root_id, relative_path, absolute_path, ownership, replica_role, verified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(location_id) DO UPDATE SET
      asset_id = excluded.asset_id,
      relative_path = excluded.relative_path,
      absolute_path = excluded.absolute_path,
      ownership = excluded.ownership,
      replica_role = excluded.replica_role,
      verified_at = excluded.verified_at
  `).run(
    locationId,
    assetId,
    existingLocation?.rootId ?? null,
    relativePath,
    storedPath,
    ownership,
    existingLocation?.replicaRole || 'primary',
    timestamp,
  );

  const role = pdfStore.assetRole(kind) || cleanString(existingBinding?.role) || kind;
  const originalFilename = cleanString(existingBinding?.originalFilename)
    || (originalPath ? path.basename(originalPath) : '')
    || fileName;
  const effectiveDerivedFrom = kind === 'translated-pdf'
    ? (existingBinding ? existingBinding.derivedFromAssetId : options.derivedFromAssetId ?? null)
    : null;

  db.prepare(`
    INSERT INTO pdf_attachment_bindings (
      attachment_id, paper_id, asset_id, role, language, derived_from_asset_id, display_name, original_filename
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(attachment_id) DO UPDATE SET
      paper_id = excluded.paper_id,
      asset_id = excluded.asset_id,
      role = excluded.role,
      language = excluded.language,
      derived_from_asset_id = excluded.derived_from_asset_id,
      display_name = excluded.display_name,
      original_filename = excluded.original_filename
  `).run(
    attachmentKey,
    paperKey,
    assetId,
    role,
    attachment.language ?? null,
    effectiveDerivedFrom,
    fileName || null,
    originalFilename || null,
  );

  return { assetId, locationId, attachmentId: attachmentKey };
}

/**
 * 同步单篇文献全部附件至 PDF 资产治理表，并可选回收该文献已移除附件的绑定与孤儿资产。
 * @param {any} db
 * @param {Record<string, any>} paper
 * @param {{ settings?: Record<string, any> | null; appPaths?: { dataDir?: string } | null; pruneRemoved?: boolean; changedIds?: Set<string> }} [options]
 */
function syncPaperPdfAssetsInDb(db, paper, options = {}) {
  const paperKey = cleanString(paper?.id);
  if (!paperKey) return;
  const effectiveSettings = options.settings ?? readManagedRootSettings(db);
  const appPaths = options.appPaths ?? null;
  const pruneRemoved = options.pruneRemoved !== false;
  const attachments = Array.isArray(paper.attachments) ? paper.attachments : [];
  const timestamp = Date.now();

  const ordered = [...attachments].sort((left, right) => (
    (left?.kind === 'translated-pdf' ? 1 : 0) - (right?.kind === 'translated-pdf' ? 1 : 0)
  ));

  /** @type {Set<string>} */
  const activeAttachmentIds = new Set();
  /** @type {string | null} */
  let primaryOriginalAssetId = null;

  for (const attachment of ordered) {
    if (options.changedIds && !options.changedIds.has(attachment.id)) {
      activeAttachmentIds.add(attachment.id);
      if (attachment.kind === 'pdf') {
        primaryOriginalAssetId = db.prepare('SELECT asset_id FROM pdf_attachment_bindings WHERE attachment_id=?')
          .get(attachment.id)?.asset_id ?? null;
      }
      continue;
    }
    const synced = syncAttachmentPdfAssetInDb(db, attachment, {
      paperId: paperKey,
      settings: effectiveSettings,
      appPaths,
      derivedFromAssetId: attachment?.kind === 'translated-pdf' ? primaryOriginalAssetId : null,
      timestamp,
    });
    if (!synced) continue;
    activeAttachmentIds.add(synced.attachmentId);
    if (attachment?.kind === 'pdf' && !primaryOriginalAssetId) {
      primaryOriginalAssetId = synced.assetId;
    }
  }

  if (!pruneRemoved) return;

  const existingBindings = db.prepare(
    'SELECT attachment_id AS attachmentId, asset_id AS assetId FROM pdf_attachment_bindings WHERE paper_id = ?',
  ).all(paperKey);
  /** @type {string[]} */
  const removedAssetIds = [];
  const deleteBinding = db.prepare('DELETE FROM pdf_attachment_bindings WHERE attachment_id = ?');
  for (const row of existingBindings) {
    if (!activeAttachmentIds.has(row.attachmentId)) {
      deleteBinding.run(row.attachmentId);
      removedAssetIds.push(row.assetId);
    }
  }
  if (removedAssetIds.length > 0) {
    cleanupUnreferencedPdfAssetsInDb(db, removedAssetIds);
  }
}

/**
 * 删除文献前同步清理其 `pdf_attachment_bindings` 与无引用的孤儿 `pdf_assets` / `pdf_asset_locations`。
 * @param {any} db
 * @param {string[] | string} paperIds
 */
function cleanupPdfAssetsForDeletedPapersInDb(db, paperIds) {
  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : [paperIds]).map(cleanString).filter(Boolean))];
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => '?').join(', ');
  const boundAssetIds = db.prepare(
    `SELECT DISTINCT asset_id AS assetId FROM pdf_attachment_bindings WHERE paper_id IN (${placeholders})`,
  ).all(...ids).map((row) => row.assetId);
  const removedBindings = Number(
    db.prepare(`DELETE FROM pdf_attachment_bindings WHERE paper_id IN (${placeholders})`).run(...ids).changes,
  ) || 0;
  if (boundAssetIds.length > 0) {
    cleanupUnreferencedPdfAssetsInDb(db, boundAssetIds);
  }
  return removedBindings;
}

/**
 * 幂等对账回填 `pdf_assets` / `pdf_asset_locations` / `pdf_attachment_bindings`，
 * 确保全生命周期 `COUNT(attachments) === COUNT(pdf_attachment_bindings)` 且无孤儿记录。
 * 已完全一致时不开启写事务（零写入快路径）。
 *
 * @param {any} db
 * @param {{ dataDir?: string } | null} [appPaths]
 */
function reconcilePdfAssetsInDb(db, appPaths = null) {
  const attachments = db.prepare(`
    SELECT
      id,
      paper_id AS paperId,
      kind,
      original_path AS originalPath,
      stored_path AS storedPath,
      relative_path AS relativePath,
      language,
      ${pdfStore.attachmentColumns(db)}
      file_name AS fileName,
      mime_type AS mimeType,
      file_size AS fileSize,
      content_hash AS contentHash,
      created_at AS createdAt,
      missing
    FROM attachments
    ORDER BY paper_id ASC, (kind = 'translated-pdf') ASC, created_at ASC, id ASC
  `).all();
  const bindings = db.prepare(`
    SELECT
      attachment_id AS attachmentId,
      paper_id AS paperId,
      asset_id AS assetId,
      role,
      language,
      derived_from_asset_id AS derivedFromAssetId,
      display_name AS displayName,
      original_filename AS originalFilename
    FROM pdf_attachment_bindings
  `).all();
  const assets = db.prepare(`
    SELECT asset_id AS assetId, sha256, byte_length AS byteLength, format, created_at AS createdAt, availability
    FROM pdf_assets
  `).all();
  const locations = db.prepare(`
    SELECT location_id AS locationId, asset_id AS assetId, relative_path AS relativePath,
      absolute_path AS absolutePath, ownership, replica_role AS replicaRole, verified_at AS verifiedAt
    FROM pdf_asset_locations
    ORDER BY (replica_role = 'primary') DESC, verified_at DESC, location_id ASC
  `).all();

  const attachmentIds = new Set(attachments.map((row) => row.id));
  const bindingByAttachmentId = new Map(bindings.map((row) => [row.attachmentId, row]));
  const assetById = new Map(assets.map((row) => [row.assetId, row]));
  /** @type {Map<string, any>} */
  const primaryLocationByAssetId = new Map();
  for (const loc of locations) {
    if (!primaryLocationByAssetId.has(loc.assetId)) {
      primaryLocationByAssetId.set(loc.assetId, loc);
    }
  }

  const settings = readManagedRootSettings(db);
  const orphanBindingIds = bindings
    .filter((binding) => !attachmentIds.has(binding.attachmentId))
    .map((binding) => binding.attachmentId);

  /** @type {Array<{ attachment: any; kind: 'backfill' | 'update' }>} */
  const dirtyAttachments = [];
  for (const attachment of attachments) {
    const binding = bindingByAttachmentId.get(attachment.id);
    const asset = binding ? assetById.get(binding.assetId) : null;
    const location = asset ? primaryLocationByAssetId.get(asset.assetId) : null;
    if (!binding || !asset) {
      dirtyAttachments.push({ attachment, kind: 'backfill' });
      continue;
    }
    const expectedPath = normalizeStoredPathForAsset(attachment.storedPath);
    const expectedRel = cleanString(attachment.relativePath) || null;
    const expectedOwnership = pdfStore.assetOwnership(attachment.ownership) ?? computeAttachmentOwnership(expectedPath, settings, appPaths);
    const expectedFileName = cleanString(attachment.fileName) || (expectedPath ? path.basename(expectedPath) : '') || null;
    const expectedAvailability = attachment.missing
      ? 'missing'
      : (asset.availability === 'cloud-only' || attachment.source === 'cloud-placeholder')
        ? 'cloud-only'
        : 'verified';
    const expectedHash = cleanString(attachment.contentHash);
    const parsedSize = Number(attachment.fileSize);
    const expectedSize = Number.isFinite(parsedSize) && parsedSize >= 0 ? Math.trunc(parsedSize) : 0;

    const drifted = !location
      || binding.paperId !== attachment.paperId
      || binding.role !== (pdfStore.assetRole(attachment.kind) ?? binding.role)
      || (binding.language ?? null) !== (attachment.language ?? null)
      || (binding.displayName ?? null) !== expectedFileName
      || location.absolutePath !== expectedPath
      || (location.relativePath ?? null) !== expectedRel
      || location.ownership !== expectedOwnership
      || asset.availability !== expectedAvailability
      || Number(asset.byteLength) !== expectedSize
      || (Boolean(expectedHash) && asset.sha256 !== expectedHash);

    if (drifted) {
      dirtyAttachments.push({ attachment, kind: 'update' });
    }
  }

  const survivingBoundAssetIds = new Set(
    bindings
      .filter((binding) => attachmentIds.has(binding.attachmentId))
      .map((binding) => binding.assetId),
  );
  const hasOrphanAssets = assets.some((asset) => !survivingBoundAssetIds.has(asset.assetId));

  if (orphanBindingIds.length === 0 && dirtyAttachments.length === 0 && !hasOrphanAssets) {
    return {
      attachmentsCount: attachments.length,
      bindingsCount: bindings.length,
      backfilledCount: 0,
      updatedCount: 0,
      removedBindingsCount: 0,
      removedOrphanAssetsCount: 0,
    };
  }

  return withTransaction(db, () => {
    let removedBindingsCount = 0;
    if (orphanBindingIds.length > 0) {
      const deleteBinding = db.prepare('DELETE FROM pdf_attachment_bindings WHERE attachment_id = ?');
      for (const attachmentId of orphanBindingIds) {
        removedBindingsCount += Number(deleteBinding.run(attachmentId).changes) || 0;
      }
    }

    const timestamp = Date.now();
    /** @type {Map<string, string>} */
    const primaryOriginalAssetByPaper = new Map();
    for (const attachment of attachments) {
      if (attachment.kind === 'pdf') {
        const existingBinding = bindingByAttachmentId.get(attachment.id);
        if (existingBinding?.assetId && !primaryOriginalAssetByPaper.has(attachment.paperId)) {
          primaryOriginalAssetByPaper.set(attachment.paperId, existingBinding.assetId);
        }
      }
    }

    let backfilledCount = 0;
    let updatedCount = 0;
    for (const item of dirtyAttachments) {
      const attachment = item.attachment;
      const synced = syncAttachmentPdfAssetInDb(db, attachment, {
        paperId: attachment.paperId,
        settings,
        appPaths,
        derivedFromAssetId: attachment.kind === 'translated-pdf'
          ? (primaryOriginalAssetByPaper.get(attachment.paperId) ?? null)
          : null,
        timestamp,
      });
      if (synced && attachment.kind === 'pdf' && !primaryOriginalAssetByPaper.has(attachment.paperId)) {
        primaryOriginalAssetByPaper.set(attachment.paperId, synced.assetId);
      }
      if (item.kind === 'backfill') backfilledCount += 1;
      else updatedCount += 1;
    }

    const removedOrphanAssetsCount = cleanupUnreferencedPdfAssetsInDb(db);
    const bindingsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM pdf_attachment_bindings').get()?.n) || 0;

    return {
      attachmentsCount: attachments.length,
      bindingsCount,
      backfilledCount,
      updatedCount,
      removedBindingsCount,
      removedOrphanAssetsCount,
    };
  });
}

/**
 * 子集手动排序（LIB-08）：复用待排文献原有 `sort_order` 槽位集合，避免重写全局 `0..N-1`
 * 破坏其他分类的相对顺序；仅在子集内部本身存在重复 `sort_order` 并列时回落到保留其余文献
 * 相对位置的全局重排，确保请求顺序严格生效。
 *
 * @param {any} db
 * @param {string[]} paperIds
 */
function reorderPapersInDb(db, paperIds = []) {
  const orderedIds = [...new Set(
    (Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean),
  )];
  if (orderedIds.length === 0) return 0;

  return withTransaction(db, () => {
    const placeholders = orderedIds.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT id, sort_order AS sortOrder FROM papers WHERE id IN (${placeholders})`,
    ).all(...orderedIds);
    const sortById = new Map(rows.map((row) => [row.id, Number(row.sortOrder) || 0]));
    const existingIds = orderedIds.filter((paperId) => sortById.has(paperId));
    if (existingIds.length === 0) return 0;

    const slots = existingIds
      .map((paperId) => /** @type {number} */ (sortById.get(paperId)))
      .sort((left, right) => left - right);

    let hasDuplicateSlots = false;
    for (let index = 1; index < slots.length; index += 1) {
      if (slots[index] === slots[index - 1]) {
        hasDuplicateSlots = true;
        break;
      }
    }

    const updateStatement = db.prepare('UPDATE papers SET sort_order = ? WHERE id = ?');
    if (!hasDuplicateSlots) {
      let updated = 0;
      for (let index = 0; index < existingIds.length; index += 1) {
        updated += Number(updateStatement.run(slots[index], existingIds[index]).changes) || 0;
      }
      return updated;
    }

    // 子集存在重复 sort_order 并列：按现有全局顺序定位子集占用的槽位索引并原位替换为新序。
    const allRows = db.prepare('SELECT id FROM papers ORDER BY sort_order ASC, id ASC').all();
    const subsetSet = new Set(existingIds);
    /** @type {number[]} */
    const subsetPositions = [];
    for (let index = 0; index < allRows.length; index += 1) {
      if (subsetSet.has(allRows[index].id)) subsetPositions.push(index);
    }
    const nextOrder = allRows.map((row) => row.id);
    for (let index = 0; index < existingIds.length && index < subsetPositions.length; index += 1) {
      nextOrder[subsetPositions[index]] = existingIds[index];
    }
    let updated = 0;
    for (let index = 0; index < nextOrder.length; index += 1) {
      updated += Number(updateStatement.run(index, nextOrder[index]).changes) || 0;
    }
    return updated;
  });
}

/**
 * Atomically persist a single attachment rename across the attachments table,
 * paper timestamp, PDF asset governance tables and path alias log.
 *
 * @param {any} db
 * @param {{
 *   paperId?: string;
 *   attachmentId?: string;
 *   oldPath?: string;
 *   newPath?: string;
 *   relativePath?: string | null;
 *   newFileName?: string;
 *   contentHash?: string | null;
 *   fileSize?: number | null;
 *   operationId?: string;
 *   libraryId?: string;
 * }} input
 */
function commitAttachmentRenameInDb(db, input = {}) {
  return withTransaction(db, () => {
    const paperKey = cleanString(input.paperId);
    const attachmentKey = cleanString(input.attachmentId);
    const oldKey = cleanString(input.oldPath);
    const newKey = cleanString(input.newPath);
    if (!paperKey || !attachmentKey || !oldKey || !newKey) {
      throw new Error('Attachment rename payload is incomplete');
    }

    const row = db.prepare(`
      SELECT
        id,
        paper_id AS paperId,
        kind,
        original_path AS originalPath,
        stored_path AS storedPath,
        relative_path AS relativePath,
        language,
        file_name AS fileName,
        file_size AS fileSize,
        content_hash AS contentHash
      FROM attachments
      WHERE id = ?
    `).get(attachmentKey);
    if (!row) throw new Error(`Attachment does not exist: ${attachmentKey}`);
    if (row.paperId !== paperKey) {
      throw new Error(`Attachment does not belong to paper: ${attachmentKey}`);
    }
    if (comparablePath(row.storedPath) !== comparablePath(oldKey)) {
      throw new Error(`Attachment stored path has drifted: ${attachmentKey}`);
    }

    const resolvedOld = path.resolve(oldKey);
    const resolvedNew = path.resolve(newKey);
    const timestamp = Date.now();
    const nextFileName = cleanString(input.newFileName) || path.basename(resolvedNew);
    const nextRelativePath = input.relativePath === undefined
      ? (row.relativePath ?? null)
      : (cleanString(input.relativePath) || null);
    const operationId = cleanString(input.operationId);
    const libraryId = cleanString(input.libraryId) || 'native-library';

    db.prepare(`
      UPDATE attachments
      SET stored_path = ?, relative_path = ?, file_name = ?, missing = 0
      WHERE id = ? AND paper_id = ?
    `).run(resolvedNew, nextRelativePath, nextFileName, attachmentKey, paperKey);

    db.prepare(`
      UPDATE papers
      SET updated_at = MAX(updated_at + 1, ?)
      WHERE id = ?
    `).run(timestamp, paperKey);

    const existingBinding = db.prepare(`
      SELECT
        attachment_id AS attachmentId,
        paper_id AS paperId,
        asset_id AS assetId,
        role,
        language,
        derived_from_asset_id AS derivedFromAssetId,
        display_name AS displayName,
        original_filename AS originalFilename
      FROM pdf_attachment_bindings
      WHERE attachment_id = ?
    `).get(attachmentKey);
    const existingAsset = existingBinding?.assetId
      ? db.prepare(`
          SELECT asset_id AS assetId, sha256, byte_length AS byteLength, format, created_at AS createdAt, availability
          FROM pdf_assets WHERE asset_id = ?
        `).get(existingBinding.assetId)
      : null;

    const assetId = existingAsset?.assetId || `pdf_asset_${attachmentKey}`;
    const effectiveHash = cleanString(input.contentHash)
      || cleanString(row.contentHash)
      || cleanString(existingAsset?.sha256)
      || '';
    const fileSizeNumber = Number(input.fileSize);
    const effectiveSize = Number.isFinite(fileSizeNumber) && fileSizeNumber >= 0
      ? Math.trunc(fileSizeNumber)
      : (Number(row.fileSize) || Number(existingAsset?.byteLength) || 0);

    db.prepare(`
      INSERT INTO pdf_assets (asset_id, sha256, byte_length, format, created_at, availability)
      VALUES (?, ?, ?, 'application/pdf', ?, 'verified')
      ON CONFLICT(asset_id) DO UPDATE SET
        sha256 = excluded.sha256,
        byte_length = excluded.byte_length,
        availability = excluded.availability
    `).run(
      assetId,
      effectiveHash,
      effectiveSize,
      Number(existingAsset?.createdAt) || timestamp,
    );

    const existingLocation = db.prepare(`
      SELECT
        location_id AS locationId,
        root_id AS rootId,
        ownership,
        replica_role AS replicaRole
      FROM pdf_asset_locations
      WHERE asset_id = ?
      ORDER BY (replica_role = 'primary') DESC, verified_at DESC, location_id ASC
      LIMIT 1
    `).get(assetId);
    const locationId = existingLocation?.locationId || `pdf_location_${attachmentKey}`;

    if (existingLocation) {
      db.prepare(`
        UPDATE pdf_asset_locations
        SET absolute_path = ?, relative_path = ?, ownership = ?, replica_role = 'primary', verified_at = ?
        WHERE location_id = ?
      `).run(
        resolvedNew,
        nextRelativePath,
        existingLocation.ownership || 'managed',
        timestamp,
        locationId,
      );
    } else {
      db.prepare(`
        INSERT INTO pdf_asset_locations (
          location_id, asset_id, root_id, relative_path, absolute_path, ownership, replica_role, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'primary', ?)
      `).run(
        locationId,
        assetId,
        null,
        nextRelativePath,
        resolvedNew,
        'managed',
        timestamp,
      );
    }

    const bindingRole = cleanString(existingBinding?.role)
      || pdfStore.assetRole(row.kind) || row.kind;
    const preservedOriginalFilename = cleanString(existingBinding?.originalFilename)
      || cleanString(row.fileName)
      || path.basename(resolvedOld);
    if (existingBinding) {
      db.prepare(`
        UPDATE pdf_attachment_bindings
        SET paper_id = ?, asset_id = ?, role = ?, language = ?,
          derived_from_asset_id = ?, display_name = ?, original_filename = ?
        WHERE attachment_id = ?
      `).run(
        paperKey,
        assetId,
        bindingRole,
        row.language ?? null,
        existingBinding.derivedFromAssetId ?? null,
        nextFileName,
        preservedOriginalFilename,
        attachmentKey,
      );
    } else {
      db.prepare(`
        INSERT INTO pdf_attachment_bindings (
          attachment_id, paper_id, asset_id, role, language, derived_from_asset_id, display_name, original_filename
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        attachmentKey,
        paperKey,
        assetId,
        bindingRole,
        row.language ?? null,
        null,
        nextFileName,
        preservedOriginalFilename,
      );
    }

    db.prepare(`
      INSERT INTO pdf_path_aliases (
        alias_id, library_id, old_locator, asset_id, location_id, operation_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(
      `alias_${crypto.randomBytes(8).toString('hex')}`,
      libraryId,
      resolvedOld,
      assetId,
      locationId,
      operationId,
      timestamp,
    );

    return getPaperFromDb(db, paperKey);
  });
}

function loadLibraryFromDb(db, appPaths, normalizeLibrary) {
  const settings = loadKeyValueTable(db, 'library_settings');
  const categoryCols = new Set(db.prepare('PRAGMA table_info(categories)').all().map((row) => row.name));
  const defaultRagSelect = categoryCols.has('default_rag_enabled')
    ? 'COALESCE(default_rag_enabled, 1) AS defaultRagEnabled,'
    : '1 AS defaultRagEnabled,';
  const categories = db.prepare(`
    SELECT
      id,
      name,
      parent_id AS parentId,
      sort_order AS sortOrder,
      is_system AS isSystem,
      system_key AS systemKey,
      ${defaultRagSelect}
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM categories
    ORDER BY is_system DESC, sort_order, name
  `).all().map((category) => {
    const isSystem = Boolean(category.isSystem);
    return {
      ...category,
      isSystem,
      defaultRagEnabled: isSystem ? true : (category.defaultRagEnabled !== 0 && category.defaultRagEnabled !== false),
      paperCount: 0,
    };
  });
  const authorRows = rowsByPaperId(db.prepare(`
    SELECT
      paper_id,
      id,
      name,
      given_name AS givenName,
      family_name AS familyName,
      affiliation,
      orcid,
      ror_id AS rorId,
      sort_order AS sortOrder
    FROM authors
    ORDER BY paper_id, sort_order
  `).all());
  const tagRows = rowsByPaperId(db.prepare(`
    SELECT
      paper_id,
      id,
      name,
      color,
      sort_order AS sortOrder
    FROM tags
    ORDER BY paper_id, sort_order
  `).all());
  const keywordRows = rowsByPaperId(db.prepare(`
    SELECT paper_id, keyword
    FROM paper_keywords
    ORDER BY paper_id, sort_order
  `).all());
  const categoryRows = rowsByPaperId(db.prepare(`
    SELECT paper_id, category_id
    FROM paper_categories
    ORDER BY paper_id, sort_order
  `).all());
  const attachmentRows = rowsByPaperId(db.prepare(`
    SELECT
      paper_id,
      id,
      kind,
      original_path AS originalPath,
      stored_path AS storedPath,
      relative_path AS relativePath,
      language,
      ${pdfStore.attachmentColumns(db)}
      file_name AS fileName,
      mime_type AS mimeType,
      file_size AS fileSize,
      content_hash AS contentHash,
      created_at AS createdAt,
      missing
    FROM attachments
    ORDER BY paper_id, created_at, id
  `).all());
  const hasPageCountCol = hasPaperProcessingPageCountColumn(db);
  const processingStatusRows = new Map(
    db.prepare(`
      SELECT
        paper_id,
        mineru_status AS mineruStatus
        ${hasPageCountCol ? ', page_count AS pageCount' : ''}
      FROM paper_processing_status
    `).all()
      .map((row) => [
        row.paper_id,
        {
          mineruStatus: normalizeMineruStatus(row.mineruStatus),
          pageCount: hasPageCountCol ? normalizeOptionalPageCount(row.pageCount) : null,
        },
      ]),
  );
  const papers = mapPaperRows(
    db.prepare(`SELECT ${paperSelectColumns(db)} FROM papers ORDER BY sort_order, title`).all(),
    { sources: pdfStore.readSources(db), keywordRows, authorRows, tagRows, categoryRows, attachmentRows, processingStatusRows },
  );

  return normalizeLibrary({
    version: 1,
    settings,
    categories,
    papers,
  }, appPaths);
}

/**
 * Lightweight projection for Knowledge Graph snapshot construction (KG-07).
 * Loads only graph-relevant columns (skipping abstract_text, attachments,
 * user_note, ai_summary, keywords, citation, and processing statuses).
 */
function loadGraphProjectionFromDb(db) {
  const categoryCountRows = db.prepare(`
    SELECT category_id AS categoryId, COUNT(*) AS cnt
    FROM paper_categories
    GROUP BY category_id
  `).all();
  const directCountByCategory = new Map(
    categoryCountRows.map((row) => [row.categoryId, Number(row.cnt) || 0]),
  );

  const categories = db.prepare(`
    SELECT
      id,
      name,
      parent_id AS parentId,
      sort_order AS sortOrder,
      is_system AS isSystem,
      system_key AS systemKey
    FROM categories
    ORDER BY is_system DESC, sort_order, name
  `).all().map((category) => ({
    id: category.id,
    name: category.name,
    parentId: category.parentId ?? null,
    sortOrder: Number(category.sortOrder) || 0,
    isSystem: Boolean(category.isSystem),
    systemKey: category.systemKey ?? null,
    paperCount: directCountByCategory.get(category.id) ?? 0,
  }));

  const authorRows = rowsByPaperId(db.prepare(`
    SELECT
      paper_id,
      name,
      given_name AS givenName,
      family_name AS familyName,
      affiliation,
      orcid,
      ror_id AS rorId
    FROM authors
    ORDER BY paper_id, sort_order
  `).all());

  const tagRows = rowsByPaperId(db.prepare(`
    SELECT paper_id, name
    FROM tags
    ORDER BY paper_id, sort_order
  `).all());

  const categoryRows = rowsByPaperId(db.prepare(`
    SELECT paper_id, category_id
    FROM paper_categories
    ORDER BY paper_id, sort_order
  `).all());

  const paperRows = db.prepare(`
    SELECT
      id,
      title,
      year,
      publication,
      doi,
      institution,
      reading_progress AS readingProgress,
      rag_enabled AS ragEnabled
    FROM papers
    ORDER BY sort_order, title
  `).all();

  const papers = paperRows.map((row) => ({
    id: row.id,
    title: row.title,
    year: row.year ?? null,
    publication: row.publication ?? null,
    doi: row.doi ?? null,
    institution: row.institution ?? null,
    readingProgress: Number(row.readingProgress) || 0,
    ragEnabled: row.ragEnabled === undefined || row.ragEnabled === null ? true : Boolean(row.ragEnabled),
    authors: (authorRows.get(row.id) ?? []).map(({ paper_id: _paperId, ...author }) => author),
    tags: (tagRows.get(row.id) ?? []).map((tag) => ({ name: tag.name })),
    categoryIds: (categoryRows.get(row.id) ?? []).map((entry) => entry.category_id),
  }));

  return { categories, papers };
}

function clearLibraryRelationsAndSettings(db) {
  for (const table of [
    'attachments',
    'paper_categories',
    'tags',
    'authors',
    'paper_keywords',
    'categories',
    'library_settings',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
}

function normalizeReferenceRow(row) {
  return {
    id: cleanString(row?.id),
    paperId: cleanString(row?.paperId || row?.paper_id),
    seq: Number(row?.seq) || 0,
    ...(row?.arxivId ? { arxivId: row.arxivId } : {}),
    doi: cleanString(row?.doi),
    title: cleanString(row?.title),
    authors: cleanString(row?.authors),
    year: cleanString(row?.year),
    journal: cleanString(row?.journal),
    volume: cleanString(row?.volume),
    issue: cleanString(row?.issue),
    pages: cleanString(row?.pages),
    unstructured: cleanString(row?.unstructured),
    fetchedAt: Number(row?.fetchedAt || row?.fetched_at) || 0,
  };
}

function loadReferenceRows(db, paperId = '') {
  const sql = `
    SELECT
      id,
      paper_id AS paperId,
      seq,
      doi,
      title,
      authors,
      year,
      journal,
      volume,
      issue,
      pages,
      unstructured,
      arxiv_id AS arxivId,
      fetched_at AS fetchedAt
    FROM paper_references
    ${paperId ? 'WHERE paper_id = ?' : ''}
    ORDER BY paper_id, seq
  `;
  const statement = db.prepare(sql);
  const rows = paperId ? statement.all(paperId) : statement.all();
  return rows.map(normalizeReferenceRow);
}

function saveReferenceRows(db, paperId, refs) {
  const normalizedPaperId = cleanString(paperId);
  if (!normalizedPaperId) {
    return [];
  }

  const fetchedAt = Date.now();
  const normalizedRefs = (Array.isArray(refs) ? refs : [])
    .map((ref, index) => ({
      id: cleanString(ref?.id) || `ref:${normalizedPaperId}:${index + 1}`,
      paperId: normalizedPaperId,
      seq: Number.isFinite(Number(ref?.seq)) ? Number(ref.seq) : index + 1,
      doi: cleanString(ref?.doi).toLowerCase(),
      title: cleanString(ref?.title),
      ...(ref?.arxivId ? { arxivId: ref.arxivId } : {}),
      authors: Array.isArray(ref?.authors) ? ref.authors.join('; ') : cleanString(ref?.authors),
      year: String(ref?.year ?? '').trim(),
      journal: cleanString(ref?.journal),
      volume: cleanString(ref?.volume),
      issue: cleanString(ref?.issue),
      pages: cleanString(ref?.pages),
      unstructured: cleanString(ref?.unstructured),
      fetchedAt: Number(ref?.fetchedAt || ref?.fetched_at) || fetchedAt,
    }))
    .filter((ref) => ref.doi || ref.title || ref.unstructured);

  const deleteStatement = db.prepare('DELETE FROM paper_references WHERE paper_id = ?');
  const insertStatement = db.prepare(`
    INSERT INTO paper_references (
      id,
      paper_id,
      seq,
      doi,
      title,
      authors,
      year,
      journal,
      volume,
      issue,
      pages,
      unstructured,
      arxiv_id,
      fetched_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  deleteStatement.run(normalizedPaperId);
  for (const ref of normalizedRefs) {
    insertStatement.run(
      ref.id,
      ref.paperId,
      ref.seq,
      ref.doi || null,
      ref.title || null,
      ref.authors || null,
      ref.year || null,
      ref.journal || null,
      ref.volume || null,
      ref.issue || null,
      ref.pages || null,
      ref.unstructured || null,
      ref.arxivId || null,
      ref.fetchedAt,
    );
  }

  // Persist fetch timestamp even when refs is empty so Crossref negative-cache avoids repeated requests (KG-04).
  db.prepare('UPDATE papers SET references_fetched_at = ? WHERE id = ?').run(fetchedAt, normalizedPaperId);

  return normalizedRefs;
}

function getReferencesFetchedAtFromDb(db, paperId) {
  const normalizedPaperId = cleanString(paperId);
  if (!normalizedPaperId) return 0;
  const row = db.prepare('SELECT references_fetched_at AS fetchedAt FROM papers WHERE id = ?').get(normalizedPaperId);
  return Number(row?.fetchedAt) || 0;
}

function listReferencesFetchedAtFromDb(db) {
  const rows = db.prepare(
    'SELECT id, references_fetched_at AS fetchedAt FROM papers WHERE references_fetched_at IS NOT NULL AND references_fetched_at > 0',
  ).all();
  return new Map(rows.map((row) => [String(row.id), Number(row.fetchedAt) || 0]));
}

/**
 * D3 + R4: 写入单篇文献的 MinerU 解析状态与页数（严格遵守 ADR-0001 使用 UPSERT，禁用 INSERT OR REPLACE）。
 * 局部更新省略 `mineruStatus` / `mineruCacheDir` / `pageCount` 时自动保留库中已有值。
 * 可选 `sourceRevision` / `expectedSourceRevision` 护栏：若当前文献的来源代次已变化，则忽略过期写回。
 * @param {any} db
 * @param {{ paperId?: string; mineruStatus?: string; mineruCacheDir?: string | null; pageCount?: number | null; page_count?: number | null; updatedAt?: number; sourceRevision?: number | null; expectedSourceRevision?: number | null; strictRevision?: boolean }} [entry]
 */
function upsertPaperProcessingStatusInDb(db, entry = {}) {
  const idValue = cleanString(entry.paperId);
  if (!idValue) return null;
  if (!db.prepare('SELECT 1 FROM papers WHERE id = ?').get(idValue)) return null;
  const sourceState = pdfStore.readPaperSourceState(db, idValue);
  if (sourceState.sourceStatus === 'ambiguous') {
    throw pdfStore.ambiguousOriginalsError(idValue, sourceState.candidateAttachmentIds ?? []);
  }
  const revisionFence = entry.expectedSourceRevision !== undefined && entry.expectedSourceRevision !== null
    ? entry.expectedSourceRevision
    : entry.sourceRevision;
  if (revisionFence !== undefined && revisionFence !== null) {
    const expectedRevision = Number(revisionFence);
    const actualRevision = Number(sourceState.sourceRevision ?? 0);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision !== actualRevision) {
      if (entry.strictRevision === true) {
        /** @type {Error & { code?: string; expectedSourceRevision?: unknown; actualSourceRevision?: number }} */
        const error = new Error(`PDF_SOURCE_REVISION_CONFLICT: expected sourceRevision ${revisionFence}, actual ${actualRevision}`);
        error.code = 'PDF_SOURCE_REVISION_CONFLICT';
        error.expectedSourceRevision = revisionFence;
        error.actualSourceRevision = actualRevision;
        throw error;
      }
      return {
        ...getPaperProcessingStatusFromDb(db, idValue),
        stale: true,
        skipped: true,
        reason: 'PDF_SOURCE_REVISION_CONFLICT',
        expectedSourceRevision: revisionFence,
        actualSourceRevision: actualRevision,
      };
    }
  }
  const hasMineruStatus = Object.prototype.hasOwnProperty.call(entry, 'mineruStatus') && entry.mineruStatus !== undefined;
  const hasCacheDir = Object.prototype.hasOwnProperty.call(entry, 'mineruCacheDir') && entry.mineruCacheDir !== undefined;
  const hasPageCount =
    (Object.prototype.hasOwnProperty.call(entry, 'pageCount') && entry.pageCount !== undefined) ||
    (Object.prototype.hasOwnProperty.call(entry, 'page_count') && entry.page_count !== undefined);
  const status = hasMineruStatus ? normalizeMineruStatus(entry.mineruStatus) : 'unknown';
  const cacheDirValue = hasCacheDir
    ? (entry.mineruCacheDir ? cleanString(entry.mineruCacheDir) || null : null)
    : null;
  const rawPageCount = Object.prototype.hasOwnProperty.call(entry, 'pageCount') && entry.pageCount !== undefined
    ? entry.pageCount
    : entry.page_count;
  const pageCountValue = hasPageCount ? normalizeOptionalPageCount(rawPageCount) : null;
  const ts = Number.isFinite(Number(entry.updatedAt)) ? Math.trunc(Number(entry.updatedAt)) : Date.now();

  db.prepare(`
    INSERT INTO paper_processing_status (paper_id, mineru_status, mineru_cache_dir, page_count, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (paper_id) DO UPDATE SET
      mineru_status = CASE WHEN ? THEN excluded.mineru_status ELSE paper_processing_status.mineru_status END,
      mineru_cache_dir = CASE WHEN ? THEN excluded.mineru_cache_dir ELSE paper_processing_status.mineru_cache_dir END,
      page_count = CASE WHEN ? THEN excluded.page_count ELSE paper_processing_status.page_count END,
      updated_at = excluded.updated_at
  `).run(
    idValue,
    status,
    cacheDirValue,
    pageCountValue,
    ts,
    hasMineruStatus ? 1 : 0,
    hasCacheDir ? 1 : 0,
    hasPageCount ? 1 : 0,
  );
  if (pageCountValue && sourceState.primaryAttachmentId) {
    db.prepare('UPDATE attachments SET page_count=? WHERE paper_id=? AND id=?').run(pageCountValue, idValue, sourceState.primaryAttachmentId);
  }
  return getPaperProcessingStatusFromDb(db, idValue);
}

/**
 * D3 + R4: 批量校准写入 paper_processing_status（单事务 UPSERT，省略字段自动保留已有值）。
 * 跳过处于歧义态或 `sourceRevision` 过期的条目。
 * @param {any} db
 * @param {Array<{ paperId: string; mineruStatus?: string; mineruCacheDir?: string | null; pageCount?: number | null; page_count?: number | null; updatedAt?: number; sourceRevision?: number | null; expectedSourceRevision?: number | null }>} entries
 */
function batchUpsertPaperProcessingStatusesInDb(db, entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  return withTransaction(db, () => {
    const existingStmt = db.prepare('SELECT 1 FROM papers WHERE id = ?');
    const upsertStmt = db.prepare(`
      INSERT INTO paper_processing_status (paper_id, mineru_status, mineru_cache_dir, page_count, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (paper_id) DO UPDATE SET
        mineru_status = CASE WHEN ? THEN excluded.mineru_status ELSE paper_processing_status.mineru_status END,
        mineru_cache_dir = CASE WHEN ? THEN excluded.mineru_cache_dir ELSE paper_processing_status.mineru_cache_dir END,
        page_count = CASE WHEN ? THEN excluded.page_count ELSE paper_processing_status.page_count END,
        updated_at = excluded.updated_at
    `);
    let updated = 0;
    const defaultTs = Date.now();
    for (const entry of entries) {
      const idValue = cleanString(entry?.paperId);
      if (!idValue || !existingStmt.get(idValue)) continue;
      const sourceState = pdfStore.readPaperSourceState(db, idValue);
      if (sourceState.sourceStatus === 'ambiguous') continue;
      const revisionFence = entry.expectedSourceRevision !== undefined && entry.expectedSourceRevision !== null
        ? entry.expectedSourceRevision
        : entry.sourceRevision;
      if (revisionFence !== undefined && revisionFence !== null) {
        const expectedRevision = Number(revisionFence);
        const actualRevision = Number(sourceState.sourceRevision ?? 0);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision !== actualRevision) {
          continue;
        }
      }
      const hasMineruStatus = Object.prototype.hasOwnProperty.call(entry, 'mineruStatus') && entry.mineruStatus !== undefined;
      const hasCacheDir = Object.prototype.hasOwnProperty.call(entry, 'mineruCacheDir') && entry.mineruCacheDir !== undefined;
      const hasPageCount =
        (Object.prototype.hasOwnProperty.call(entry, 'pageCount') && entry.pageCount !== undefined) ||
        (Object.prototype.hasOwnProperty.call(entry, 'page_count') && entry.page_count !== undefined);
      const status = hasMineruStatus ? normalizeMineruStatus(entry.mineruStatus) : 'unknown';
      const cacheDirValue = hasCacheDir
        ? (entry.mineruCacheDir ? cleanString(entry.mineruCacheDir) || null : null)
        : null;
      const rawPageCount = Object.prototype.hasOwnProperty.call(entry, 'pageCount') && entry.pageCount !== undefined
        ? entry.pageCount
        : entry.page_count;
      const pageCountValue = hasPageCount ? normalizeOptionalPageCount(rawPageCount) : null;
      const ts = Number.isFinite(Number(entry.updatedAt)) ? Math.trunc(Number(entry.updatedAt)) : defaultTs;
      upsertStmt.run(
        idValue,
        status,
        cacheDirValue,
        pageCountValue,
        ts,
        hasMineruStatus ? 1 : 0,
        hasCacheDir ? 1 : 0,
        hasPageCount ? 1 : 0,
      );
      if (pageCountValue && sourceState.primaryAttachmentId) {
        db.prepare('UPDATE attachments SET page_count=? WHERE paper_id=? AND id=?').run(pageCountValue, idValue, sourceState.primaryAttachmentId);
      }
      updated += 1;
    }
    return updated;
  });
}

function deletePaperProcessingStatusInDb(db, paperId) {
  const idValue = cleanString(paperId);
  if (!idValue) return false;
  return (Number(db.prepare('DELETE FROM paper_processing_status WHERE paper_id = ?').run(idValue).changes) || 0) > 0;
}

function getPaperProcessingStatusFromDb(db, paperId) {
  const idValue = cleanString(paperId);
  if (!idValue) return null;
  const hasPageCountCol = hasPaperProcessingPageCountColumn(db);
  const row = db.prepare(`
    SELECT
      paper_id AS paperId,
      mineru_status AS mineruStatus,
      mineru_cache_dir AS mineruCacheDir,
      ${hasPageCountCol ? 'page_count AS pageCount,' : 'NULL AS pageCount,'}
      updated_at AS updatedAt
    FROM paper_processing_status
    WHERE paper_id = ?
  `).get(idValue);
  if (!row) {
    return {
      paperId: idValue,
      mineruStatus: 'unknown',
      mineruCacheDir: null,
      pageCount: null,
      updatedAt: 0,
    };
  }
  return {
    paperId: row.paperId,
    mineruStatus: normalizeMineruStatus(row.mineruStatus),
    mineruCacheDir: row.mineruCacheDir ?? null,
    pageCount: normalizeOptionalPageCount(row.pageCount),
    updatedAt: Number(row.updatedAt) || 0,
  };
}

function listPaperProcessingStatusSnapshotFromDb(db, { onlyUnknown = false, paperIds = null, limit = 5000 } = {}) {
  const safeLimit = Math.max(1, Math.min(50000, Math.trunc(Number(limit) || 5000)));
  const where = [];
  const params = [];

  if (Array.isArray(paperIds) && paperIds.length > 0) {
    const cleanIds = [...new Set(paperIds.map(cleanString).filter(Boolean))];
    if (cleanIds.length === 0) return [];
    where.push('p.id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(cleanIds));
  }
  if (onlyUnknown) {
    where.push("(pps.mineru_status IS NULL OR pps.mineru_status NOT IN ('parsed', 'available', 'missing'))");
  }

  const hasPageCountCol = hasPaperProcessingPageCountColumn(db);
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const paperRows = db.prepare(`
    SELECT
      p.id,
      p.title,
      COALESCE(p.rag_enabled, 1) AS ragEnabled,
      pps.mineru_status AS mineruStatus,
      pps.mineru_cache_dir AS mineruCacheDir,
      ${hasPageCountCol ? 'pps.page_count AS pageCount,' : 'NULL AS pageCount,'}
      COALESCE(pps.updated_at, 0) AS statusUpdatedAt
    FROM papers p
    LEFT JOIN paper_processing_status pps ON pps.paper_id = p.id
    ${whereSql}
    ORDER BY p.sort_order ASC, p.id ASC
    LIMIT ?
  `).all(...params, safeLimit);

  if (paperRows.length === 0) return [];

  const ids = paperRows.map((row) => row.id);
  const sources = pdfStore.readSources(db, ids);
  const attachmentsByPaper = new Map();
  for (const att of db.prepare(`
    SELECT id, paper_id AS paperId, stored_path AS storedPath, original_path AS originalPath,
      relative_path AS relativePath, file_name AS fileName, kind, missing
    FROM attachments
    WHERE paper_id IN (SELECT value FROM json_each(?)) AND kind = 'pdf'
    ORDER BY paper_id, created_at, id
  `).all(JSON.stringify(ids))) {
    const list = attachmentsByPaper.get(att.paperId) ?? [];
    list.push({
      id: att.id,
      relativePath: att.relativePath,
      storedPath: att.storedPath,
      originalPath: att.originalPath ?? null,
      fileName: att.fileName,
      kind: att.kind,
      missing: Boolean(att.missing),
    });
    attachmentsByPaper.set(att.paperId, list);
  }

  return paperRows.map((row) => ({
    id: row.id,
    ...pdfStore.sourceFields(sources.get(row.id), attachmentsByPaper.get(row.id) ?? []),
    title: row.title,
    ragEnabled: row.ragEnabled !== 0 && row.ragEnabled !== false,
    mineruStatus: normalizeMineruStatus(row.mineruStatus),
    mineruCacheDir: row.mineruCacheDir ?? null,
    pageCount: normalizeOptionalPageCount(row.pageCount),
    statusUpdatedAt: Number(row.statusUpdatedAt) || 0,
    attachments: attachmentsByPaper.get(row.id) ?? [],
  }));
}

function countPaperProcessingStatusesFromDb(db) {
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM papers').get()?.n) || 0;
  const parsed = Number(db.prepare(`
    SELECT COUNT(*) AS n
    FROM papers p
    JOIN paper_processing_status pps ON pps.paper_id = p.id
    WHERE pps.mineru_status IN ('parsed', 'available')
  `).get()?.n) || 0;
  const missing = Number(db.prepare(`
    SELECT COUNT(*) AS n
    FROM papers p
    JOIN paper_processing_status pps ON pps.paper_id = p.id
    WHERE pps.mineru_status = 'missing'
  `).get()?.n) || 0;
  return {
    total,
    parsed,
    missing,
    unknown: Math.max(0, total - parsed - missing),
  };
}

function getPdfAssetsAuditSummaryFromDb(db) {
  const attachmentsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM attachments').get()?.n) || 0;
  const missingAttachmentsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE missing != 0').get()?.n) || 0;
  const assetsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM pdf_assets').get()?.n) || 0;
  const boundAssetsCount = Number(db.prepare(`
    SELECT COUNT(*) AS n
    FROM pdf_attachment_bindings b
    INNER JOIN attachments a ON a.id = b.attachment_id
  `).get()?.n) || 0;
  return {
    attachmentsCount,
    boundAssetsCount,
    unboundAttachmentsCount: Math.max(0, attachmentsCount - boundAssetsCount),
    assetsCount,
    missingAttachmentsCount,
  };
}

function setPapersRagEnabled(db, paperIds, enabled) {
  const ids = [];
  const seen = new Set();
  for (const raw of paperIds ?? []) {
    const id = cleanString(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  const value = enabled ? 1 : 0;
  const timestamp = Date.now();
  withTransaction(db, () => {
    const update = db.prepare(`
      UPDATE papers
      SET
        rag_enabled = ?,
        updated_at = CASE WHEN COALESCE(rag_enabled, 1) != ? THEN MAX(updated_at + 1, ?) ELSE updated_at END
      WHERE id = ?
    `);
    for (const id of ids) update.run(value, value, timestamp, id);
  });
  return ids.length;
}

/** 按 RAG 状态筛选只需要 id + 成员开关，不要为了一次筛选水合整库。 */
function listRagStatusSnapshot(db) {
  return db
    .prepare('SELECT id, COALESCE(rag_enabled, 1) AS ragEnabled FROM papers')
    .all()
    .map((row) => ({ id: row.id, ragEnabled: row.ragEnabled !== 0 }));
}

function listRagDisabledPaperIds(db) {
  return db
    .prepare('SELECT id FROM papers WHERE rag_enabled = 0 ORDER BY id')
    .all()
    .map((row) => row.id);
}


const PAPER_TABLE_COLUMNS = [
  'id',
  'title',
  'title_zh',
  'year',
  'publication',
  'doi',
  'url',
  'abstract_text',
  'item_type',
  'publisher',
  'institution',
  'report_number',
  'volume',
  'issue',
  'pages',
  'isbn',
  'issn',
  'language',
  'citation_key',
  'tier',
  'imported_at',
  'updated_at',
  'last_read_at',
  'reading_progress',
  'is_favorite',
  'user_note',
  'ai_summary',
  'citation',
  'cited_by_count',
  'arxiv_id',
  'source',
  'sort_order',
];

const PAPER_UPSERT_ASSIGNMENTS = PAPER_TABLE_COLUMNS.filter((column) => column !== 'id')
  .map((column) => {
    if (column === 'arxiv_id' || column === 'cited_by_count') {
      return `${column} = COALESCE(excluded.${column}, papers.${column})`;
    }
    if (column === 'last_read_at') {
      return `last_read_at = CASE WHEN papers.last_read_at IS NULL THEN excluded.last_read_at
        WHEN excluded.last_read_at IS NULL THEN papers.last_read_at
        ELSE MAX(papers.last_read_at, excluded.last_read_at) END`;
    }
    if (column === 'reading_progress') {
      return 'reading_progress = MAX(COALESCE(papers.reading_progress, 0), COALESCE(excluded.reading_progress, 0))';
    }
    return `${column} = excluded.${column}`;
  })
  .join(', ');

function paperRowValues(paper) {
  return [
    paper.id,
    paper.title,
    paper.titleZh ?? null,
    paper.year ?? null,
    paper.publication ?? null,
    paper.doi ?? null,
    paper.url ?? null,
    paper.abstractText ?? null,
    paper.itemType ?? 'journalArticle',
    paper.publisher ?? null,
    paper.institution ?? null,
    paper.reportNumber ?? null,
    paper.volume ?? null,
    paper.issue ?? null,
    paper.pages ?? null,
    paper.isbn ?? null,
    paper.issn ?? null,
    paper.language ?? null,
    paper.citationKey ?? null,
    paper.tier ?? null,
    Number(paper.importedAt) || 0,
    Number(paper.updatedAt) || 0,
    paper.lastReadAt ?? null,
    Number(paper.readingProgress) || 0,
    boolToInteger(paper.isFavorite),
    paper.userNote ?? null,
    paper.aiSummary ?? null,
    paper.citation ?? null,
    paper.citedByCount ?? paper.cited_by_count ?? null,
    paper.arxivId ?? paper.arxiv_id ?? null,
    paper.source || 'local',
    Number(paper.sortOrder) || 0,
  ];
}

/**
 * 单篇/批量共用的 papers 写入器（P2-1 增量事务）：行写入 + 关联表重建。
 * 关联表（keywords/authors/tags/paper_categories/attachments）按 paper_id
 * 删除后重插；paper_references 不在此触碰，由引用命令单独维护。
 */
function createPaperWriters(db, appPaths = null, managedSettings = null) {
  const placeholders = PAPER_TABLE_COLUMNS.map(() => '?').join(', ');
  const upsertPaper = db.prepare(
    `INSERT INTO papers (${PAPER_TABLE_COLUMNS.join(', ')}) VALUES (${placeholders})
     ON CONFLICT (id) DO UPDATE SET ${PAPER_UPSERT_ASSIGNMENTS}`,
  );
  const deleteRelations = ['paper_keywords', 'authors', 'tags', 'paper_categories', 'attachments'].map(
    (table) => db.prepare(`DELETE FROM ${table} WHERE paper_id = ?`),
  );
  const insertKeyword = db.prepare(`
    INSERT INTO paper_keywords (paper_id, keyword, sort_order)
    VALUES (?, ?, ?)
  `);
  const insertAuthor = db.prepare(`
    INSERT INTO authors (id, paper_id, name, given_name, family_name, affiliation, orcid, ror_id, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertTag = db.prepare(`
    INSERT INTO tags (id, paper_id, name, color, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertPaperCategory = db.prepare(`
    INSERT INTO paper_categories (paper_id, category_id, sort_order)
    VALUES (?, ?, ?)
  `);
  const insertAttachment = pdfStore.createAttachmentWriter(db);
  const checkSnapshot = pdfStore.createSnapshotGuard(db);
  const writeSource = pdfStore.createSourceWriter(db);

  const knownPageCounts = db.prepare(`
    SELECT id, page_count, content_hash, stored_path, file_size FROM attachments
    WHERE paper_id=? AND page_count > 0
  `);
  const insertRelationRows = (paper, counts = new Map()) => {
    (paper.keywords ?? []).forEach((keyword, index) => {
      insertKeyword.run(paper.id, String(keyword), index);
    });
    (paper.authors ?? []).forEach((author, index) => {
      insertAuthor.run(
        author.id,
        paper.id,
        author.name,
        author.givenName ?? null,
        author.familyName ?? null,
        author.affiliation ?? null,
        author.orcid ?? null,
        normalizeRorId(author.rorId ?? author.ror_id),
        Number(author.sortOrder ?? index) || 0,
      );
    });
    (paper.tags ?? []).forEach((tag, index) => {
      insertTag.run(tag.id, paper.id, tag.name, tag.color ?? null, index);
    });
    (paper.categoryIds ?? []).forEach((categoryId, index) => {
      insertPaperCategory.run(paper.id, categoryId, index);
    });
    for (const attachment of paper.attachments ?? []) {
      const previous = counts.get(attachment.id);
      // Full metadata saves may carry an attachment snapshot from before PDF inspection.
      const sameFile = previous && previous.content_hash === (attachment.contentHash ?? null)
        && previous.stored_path === attachment.storedPath && previous.file_size === attachment.fileSize;
      insertAttachment(paper.id, sameFile ? { ...attachment, pageCount: previous.page_count } : attachment);
    }
  };

  const writers = {
    upsertRow(paper) {
      const previous = checkSnapshot(paper);
      upsertPaper.run(...paperRowValues(paper));
      writeSource(paper, previous);
    },
    insertRelations(paper) {
      insertRelationRows(paper);
      syncPaperPdfAssetsInDb(db, paper, {
        settings: managedSettings,
        appPaths,
        pruneRemoved: false,
      });
    },
    replaceRelations(paper) {
      const counts = new Map(knownPageCounts.all(paper.id).map(row => [row.id, row]));
      for (const statement of deleteRelations) statement.run(paper.id);
      insertRelationRows(paper, counts);
      syncPaperPdfAssetsInDb(db, paper, {
        settings: managedSettings,
        appPaths,
        pruneRemoved: true,
      });
    },
  };

  return writers;
}

function writePaperRowAndRelations(db, paper, appPaths = null) {
  const writers = createPaperWriters(db, appPaths);
  writers.upsertRow(paper);
  writers.replaceRelations(paper);
  return paper;
}

/** 单项增量事务（P2-1）：UPSERT 一篇文献并重建其关联表，不重写全库。 */
function savePaperToDb(db, paper, appPaths = null) {
  withTransaction(db, () => {
    pdfStore.assertNotAmbiguous(db, paper?.id, paper);
    writePaperRowAndRelations(db, paper, appPaths);
  });
  return pdfStore.trackSnapshot(paper);
}

/**
 * 新建导入事务：写入文献并在显式/分类默认 `ragEnabled === false` 时同事务落盘 `rag_enabled = 0`，
 * 不破坏 `savePaper` / `PAPER_UPSERT_ASSIGNMENTS` 永不覆写已有 `rag_enabled` 的不变式。
 * @param {any} db
 * @param {any} paper
 * @param {{ ragEnabled?: boolean; appPaths?: { dataDir?: string } | null }} [options]
 */
function saveImportedPaperToDb(db, paper, { ragEnabled = true, appPaths = null } = {}) {
  const effectiveRagEnabled = ragEnabled !== false;
  withTransaction(db, () => {
    writePaperRowAndRelations(db, paper, appPaths);
    if (!effectiveRagEnabled) {
      db.prepare('UPDATE papers SET rag_enabled = 0 WHERE id = ?').run(paper.id);
    }
  });
  paper.ragEnabled = effectiveRagEnabled;
  return pdfStore.trackSnapshot(paper);
}

/** 单调递增的 updatedAt：同毫秒连续写入也不会绕过乐观并发检查。 */
function nextUpdatedAt(previous) {
  return Math.max(Date.now(), (Number(previous) || 0) + 1);
}

const {
  assertRecordVersion,
  versionConflictError,
  versionRequiredError,
} = require('../shared/recordVersion.cjs');

/**
 * 单篇文献的版本检查写入：读取、校验、变更与 UPSERT 在同一事务内完成。
 * `change` 直接修改传入的文献对象，返回后统一刷新 updatedAt。
 * 显式传入布尔 `ragEnabled` 时，在同一事务内更新 `papers.rag_enabled`，
 * 保持 `savePaper`/`store.save` 不覆盖 `rag_enabled` 的防误覆盖不变式。
 * @param {any} db
 * @param {{ paperId: string; expectedUpdatedAt?: number | null; expectedSourceRevision?: number | null; requireVersion?: boolean; ragEnabled?: boolean; change?: ((paper: any) => unknown) | null; appPaths?: { dataDir?: string } | null }} input
 */
function applyPaperChangeToDb(db, { paperId, expectedUpdatedAt, expectedSourceRevision, requireVersion, ragEnabled, change, appPaths = null }) {
  const idValue = cleanString(paperId);
  const current = getPaperFromDb(db, idValue);
  if (!current) throw new Error(`Paper does not exist: ${idValue}`);

  pdfStore.assertNotAmbiguous(db, idValue, current);
  if (expectedSourceRevision !== undefined && expectedSourceRevision !== null) {
    const expectedRevision = Number(expectedSourceRevision);
    const actualRevision = Number(current.sourceRevision ?? 0);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision !== actualRevision) {
      /** @type {Error & { code?: string; expectedSourceRevision?: unknown; actualSourceRevision?: number }} */
      const error = new Error(`PDF_SOURCE_REVISION_CONFLICT: expected sourceRevision ${expectedSourceRevision}, actual ${actualRevision}`);
      error.code = 'PDF_SOURCE_REVISION_CONFLICT';
      error.expectedSourceRevision = expectedSourceRevision;
      error.actualSourceRevision = actualRevision;
      throw error;
    }
  }
  assertRecordVersion('paper', idValue, expectedUpdatedAt, current.updatedAt, requireVersion);
  const hasRagEnabled = typeof ragEnabled === 'boolean';
  if (typeof change === 'function') {
    const changeResult = change(current);
    if (changeResult === false && !hasRagEnabled) {
      return current;
    }
  } else if (!hasRagEnabled) {
    return current;
  }
  pdfStore.assertNotAmbiguous(db, idValue, current);
  current.updatedAt = nextUpdatedAt(current.updatedAt);
  writePaperRowAndRelations(db, current, appPaths);
  if (hasRagEnabled) {
    db.prepare('UPDATE papers SET rag_enabled = ? WHERE id = ?').run(ragEnabled ? 1 : 0, idValue);
  }
  return getPaperFromDb(db, idValue);
}

function applyPaperChange(db, input) {
  return withTransaction(db, () => applyPaperChangeToDb(db, input));
}

function applyPaperChanges(db, { changes = [], requireVersion = false, appPaths = null } = {}) {
  return withTransaction(db, () => {
    const results = [];
    for (const change of changes) {
      if (
        !change
        || !cleanString(change.paperId)
        || (typeof change.change !== 'function' && typeof change.ragEnabled !== 'boolean')
      ) {
        throw new Error('Each paper change requires paperId and change');
      }
      results.push(applyPaperChangeToDb(db, { ...change, requireVersion, appPaths }));
    }
    return results;
  });
}

/**
 * 分类单行写入：创建或更新，可带版本检查。
 * @param {any} db
 * @param {any} category
 * @param {{ expectedUpdatedAt?: number | null; requireVersion?: boolean }} [options]
 */
function saveCategoryToDb(db, category, { expectedUpdatedAt, requireVersion = false } = {}) {
  const idValue = cleanString(category?.id);
  if (!idValue) throw new Error('Category id is required');
  const existing = db.prepare(
    'SELECT updated_at AS updatedAt, parent_id AS parentId, COALESCE(default_rag_enabled, 1) AS defaultRagEnabled FROM categories WHERE id = ?',
  ).get(idValue);

  if (existing) {
    assertRecordVersion('category', idValue, expectedUpdatedAt, existing.updatedAt, requireVersion);
  } else if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null) {
    throw versionConflictError('category', idValue, expectedUpdatedAt, null);
  }

  const isSystem = Boolean(category.isSystem);
  const defaultRagEnabled = isSystem
    ? true
    : typeof category.defaultRagEnabled === 'boolean'
      ? category.defaultRagEnabled
      : existing
        ? existing.defaultRagEnabled !== 0
        : true;
  const next = {
    ...category,
    isSystem,
    defaultRagEnabled,
    updatedAt: existing ? nextUpdatedAt(existing.updatedAt) : (Number(category.updatedAt) || Date.now()),
  };

  // 只在父级发生变化（含新建）时校验，避免历史 dangling parent 阻塞无关的重命名。
  if (!existing || (next.parentId ?? null) !== (existing.parentId ?? null)) {
    assertCategoryParentAllowed(db, idValue, next.parentId);
  }
  db.prepare(`
    INSERT INTO categories (
      id, name, parent_id, sort_order, is_system, system_key, default_rag_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name,
      parent_id = excluded.parent_id,
      sort_order = excluded.sort_order,
      is_system = excluded.is_system,
      system_key = excluded.system_key,
      default_rag_enabled = excluded.default_rag_enabled,
      updated_at = excluded.updated_at
  `).run(
    idValue,
    cleanString(next.name),
    next.parentId ?? null,
    Number(next.sortOrder) || 0,
    boolToInteger(next.isSystem),
    next.systemKey ?? null,
    boolToInteger(next.defaultRagEnabled),
    Number(next.createdAt) || Date.now(),
    Number(next.updatedAt) || Date.now(),
  );

  return { ...next, isSystem: Boolean(next.isSystem), defaultRagEnabled };
}

function getCategoryFromDb(db, categoryId) {
  const row = db.prepare(`
    SELECT id, name, parent_id AS parentId, sort_order AS sortOrder,
      is_system AS isSystem, system_key AS systemKey,
      COALESCE(default_rag_enabled, 1) AS defaultRagEnabled,
      created_at AS createdAt, updated_at AS updatedAt
    FROM categories WHERE id = ?
  `).get(cleanString(categoryId));
  if (!row) return null;
  const isSystem = Boolean(row.isSystem);
  return {
    ...row,
    isSystem,
    defaultRagEnabled: isSystem ? true : (row.defaultRagEnabled !== 0 && row.defaultRagEnabled !== false),
  };
}

function mapSavedViewRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    filterJson: row.filterJson,
    filters: parseJsonValue(row.filterJson, {}),
    sortBy: row.sortBy ?? null,
    sortDirection: row.sortDirection ?? null,
    pinned: Boolean(row.pinned),
    sortOrder: Number(row.sortOrder) || 0,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
  };
}

function listSavedViewsFromDb(db) {
  return db.prepare(`
    SELECT
      id,
      name,
      filter_json AS filterJson,
      sort_by AS sortBy,
      sort_direction AS sortDirection,
      pinned,
      sort_order AS sortOrder,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM saved_views
    ORDER BY pinned DESC, sort_order ASC, created_at ASC, id ASC
  `).all().map(mapSavedViewRow);
}

function getSavedViewFromDb(db, viewId) {
  const row = db.prepare(`
    SELECT
      id,
      name,
      filter_json AS filterJson,
      sort_by AS sortBy,
      sort_direction AS sortDirection,
      pinned,
      sort_order AS sortOrder,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM saved_views
    WHERE id = ?
  `).get(cleanString(viewId));
  return mapSavedViewRow(row);
}

function saveSavedViewToDb(db, view) {
  const idValue = cleanString(view?.id);
  const name = cleanString(view?.name);
  if (!idValue) throw new Error('Saved view id is required');
  if (!name) throw new Error('Saved view name cannot be empty');
  const filterJson = typeof view.filterJson === 'string'
    ? view.filterJson
    : JSON.stringify(view.filters ?? {});
  const existing = getSavedViewFromDb(db, idValue);
  const createdAt = existing ? existing.createdAt : (Number(view.createdAt) || Date.now());
  const updatedAt = existing ? nextUpdatedAt(existing.updatedAt) : (Number(view.updatedAt) || createdAt);
  const sortOrder = view.sortOrder != null
    ? Number(view.sortOrder) || 0
    : existing
      ? existing.sortOrder
      : (Number(db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM saved_views').get()?.next) || 0);

  db.prepare(`
    INSERT INTO saved_views (
      id, name, filter_json, sort_by, sort_direction, pinned, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name,
      filter_json = excluded.filter_json,
      sort_by = excluded.sort_by,
      sort_direction = excluded.sort_direction,
      pinned = excluded.pinned,
      sort_order = excluded.sort_order,
      updated_at = excluded.updated_at
  `).run(
    idValue,
    name,
    filterJson,
    cleanString(view.sortBy) || null,
    view.sortDirection === 'asc' || view.sortDirection === 'desc' ? view.sortDirection : null,
    boolToInteger(view.pinned),
    sortOrder,
    createdAt,
    updatedAt,
  );
  return getSavedViewFromDb(db, idValue);
}

function deleteSavedViewFromDb(db, viewId) {
  const idValue = cleanString(viewId);
  if (!idValue) return false;
  const result = db.prepare('DELETE FROM saved_views WHERE id = ?').run(idValue);
  return Number(result.changes) > 0;
}

function normalizeAliasKeyInput(value) {
  const raw = cleanString(value);
  if (!raw) return '';
  if (raw.toLowerCase().startsWith('orcid:')) {
    const orcid = safeNormalizeOrcid(raw.slice(6));
    return orcid ? `orcid:${orcid}` : '';
  }
  return normalizeAuthorKey(raw);
}

function mapAuthorAliasRow(row) {
  if (!row) return null;
  return {
    aliasKey: row.aliasKey,
    canonicalKey: row.canonicalKey,
    canonicalName: row.canonicalName,
    canonicalOrcid: row.canonicalOrcid ?? null,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
  };
}

function listAuthorAliasesFromDb(db) {
  return db.prepare(`
    SELECT
      alias_key AS aliasKey,
      canonical_key AS canonicalKey,
      canonical_name AS canonicalName,
      canonical_orcid AS canonicalOrcid,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM author_aliases
    ORDER BY canonical_name ASC, alias_key ASC
  `).all().map(mapAuthorAliasRow);
}

function upsertAuthorAliasToDb(db, input = {}) {
  const aliasKey = normalizeAliasKeyInput(input.aliasKey ?? input.alias_key ?? input.aliasName);
  const canonicalOrcid = safeNormalizeOrcid(input.canonicalOrcid ?? input.canonical_orcid);
  const canonicalName = cleanString(input.canonicalName ?? input.canonical_name);
  const canonicalKey = normalizeAliasKeyInput(
    input.canonicalKey ?? input.canonical_key ?? (canonicalOrcid ? `orcid:${canonicalOrcid}` : canonicalName),
  );
  if (!aliasKey) throw new Error('Author aliasKey is required');
  if (!canonicalKey) throw new Error('Author canonicalKey is required');
  if (!canonicalName) throw new Error('Author canonicalName is required');
  if (aliasKey === canonicalKey) {
    throw new Error('Author aliasKey and canonicalKey must differ');
  }

  const existing = db.prepare(
    'SELECT created_at AS createdAt, updated_at AS updatedAt FROM author_aliases WHERE alias_key = ?',
  ).get(aliasKey);
  const createdAt = existing ? Number(existing.createdAt) || Date.now() : (Number(input.createdAt) || Date.now());
  const updatedAt = existing ? nextUpdatedAt(existing.updatedAt) : (Number(input.updatedAt) || createdAt);

  db.prepare(`
    INSERT INTO author_aliases (
      alias_key, canonical_key, canonical_name, canonical_orcid, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (alias_key) DO UPDATE SET
      canonical_key = excluded.canonical_key,
      canonical_name = excluded.canonical_name,
      canonical_orcid = excluded.canonical_orcid,
      updated_at = excluded.updated_at
  `).run(aliasKey, canonicalKey, canonicalName, canonicalOrcid, createdAt, updatedAt);

  const row = db.prepare(`
    SELECT
      alias_key AS aliasKey,
      canonical_key AS canonicalKey,
      canonical_name AS canonicalName,
      canonical_orcid AS canonicalOrcid,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM author_aliases
    WHERE alias_key = ?
  `).get(aliasKey);
  return mapAuthorAliasRow(row);
}

function deleteAuthorAliasFromDb(db, aliasKey) {
  const key = normalizeAliasKeyInput(aliasKey);
  if (!key) return false;
  const result = db.prepare('DELETE FROM author_aliases WHERE alias_key = ?').run(key);
  return Number(result.changes) > 0;
}

/**
 * 收集非系统分类及其全部后代分类下的去重文献 ID，以及其中同时归属其他分类的共享文献 ID。
 */
function listCategorySubtreePaperScopeFromDb(db, categoryId) {
  const category = getCategoryFromDb(db, categoryId);
  if (!category) throw new Error(`Category does not exist: ${categoryId}`);
  if (category.isSystem) throw new Error('System categories do not support bulk RAG membership toggling');

  const categoryIds = db.prepare(`
    WITH RECURSIVE d(id) AS (
      SELECT ?
      UNION
      SELECT c.id FROM categories c JOIN d ON c.parent_id = d.id
    )
    SELECT id FROM d
  `).all(category.id).map((row) => row.id);

  const placeholders = categoryIds.map(() => '?').join(', ');
  const paperIds = db.prepare(`
    SELECT DISTINCT paper_id AS paperId
    FROM paper_categories
    WHERE category_id IN (${placeholders})
    ORDER BY paper_id
  `).all(...categoryIds).map((row) => row.paperId);

  const sharedPaperIds = paperIds.length > 0
    ? db.prepare(`
        SELECT DISTINCT pc1.paper_id AS paperId
        FROM paper_categories pc1
        WHERE pc1.category_id IN (${placeholders})
          AND EXISTS (
            SELECT 1 FROM paper_categories pc2
            WHERE pc2.paper_id = pc1.paper_id
              AND pc2.category_id NOT IN (${placeholders})
          )
        ORDER BY pc1.paper_id
      `).all(...categoryIds, ...categoryIds).map((row) => row.paperId)
    : [];

  return {
    categoryId: category.id,
    categoryName: category.name,
    categoryIds,
    paperIds,
    sharedPaperIds,
  };
}

/**
 * 分类级联删除：单事务内校验所有受影响分类版本，先解除 paper_categories 关联再删分类。
 * `expectedVersions` 为 { categoryId: updatedAt } 快照；任一不匹配即整批拒绝。
 */
/**
 * 删除文献的原子路径：同一事务内读取文献、生成删除预览并校验 previewVersion，再删除记录。
 * `describe` 由调用方提供，返回 { previewVersion, ... }；不匹配即抛 PAPER_CONFLICT。
 * @param {any} db
 * @param {{ paperIds?: string[]; expectedPreviewVersion?: string | null; requirePreview?: boolean; describe?: Function }} [options]
 */
function deletePapersWithPreviewFromDb(db, {
  paperIds = [],
  expectedPreviewVersion = null,
  requirePreview = false,
  describe,
} = {}) {
  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean))];

  return withTransaction(db, () => {
    const papers = ids.map((paperId) => {
      const paper = getPaperFromDb(db, paperId);
      if (!paper) throw new Error(`Paper does not exist: ${paperId}`);
      return paper;
    });
    const findAttachmentsByStoredPath = (storedPath) => findAttachmentsByStoredPathInDb(db, storedPath);
    const settings = loadLibrarySettingsFromDb(db);
    const description = describe({
      papers,
      settings,
      findAttachmentsByStoredPath,
    });

    if (requirePreview && !expectedPreviewVersion) {
      /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
      const error = new Error('Delete preview version is required while PaperQuay is running.');
      error.code = 'PAPER_CONFLICT';
      error.details = { reason: 'missing-preview-version', retry: 'preview' };
      throw error;
    }
    if (expectedPreviewVersion && description.previewVersion !== expectedPreviewVersion) {
      /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
      const error = new Error(
        'Delete preview is stale: papers or attachments changed after the preview. Re-run the preview and retry.',
      );
      error.code = 'PAPER_CONFLICT';
      error.details = {
        reason: 'stale-preview',
        expectedPreviewVersion,
        currentPreviewVersion: description.previewVersion,
        retry: 'preview',
      };
      throw error;
    }

    cleanupPdfAssetsForDeletedPapersInDb(db, papers.map((paper) => paper.id));
    deleteRelationsForNodesInDb(db, expandPaperRelationNodeIds(papers.map((paper) => paper.id)));
    const deleteStatusStatement = db.prepare('DELETE FROM paper_processing_status WHERE paper_id = ?');
    const deleteStatement = db.prepare('DELETE FROM papers WHERE id = ?');
    for (const paper of papers) {
      deleteStatusStatement.run(paper.id);
      deleteStatement.run(paper.id);
    }
    deleteSessionsForPaperInDb(db, papers.map((paper) => paper.id));

    return { ...description, papers: papers.map((paper) => ({ id: paper.id, title: paper.title })) };
  });
}

function deleteCategoriesFromDb(db, {
  categoryIds = [],
  expectedVersions = null,
  requireVersion = false,
  strictDescendantVersions = false,
} = {}) {
  const seedIds = [...new Set((Array.isArray(categoryIds) ? categoryIds : []).map(cleanString).filter(Boolean))];
  if (seedIds.length === 0) return { deletedCategoryIds: [], affectedPaperIds: [] };

  return withTransaction(db, () => {
    // 在事务内基于最新分类树实时递归收集全部后代，避免并发新增子分类变成孤儿或漏检版本。
    const allRows = db.prepare('SELECT id, parent_id AS parentId, is_system AS isSystem FROM categories').all();
    const byId = new Map(allRows.map((row) => [row.id, row]));
    for (const seedId of seedIds) {
      if (!byId.has(seedId)) throw new Error(`Category does not exist: ${seedId}`);
    }

    const expandedIds = new Set(seedIds);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of allRows) {
        if (row.parentId && expandedIds.has(row.parentId) && !expandedIds.has(row.id)) {
          expandedIds.add(row.id);
          changed = true;
        }
      }
    }

    const ids = [...expandedIds];
    const rows = ids.map((categoryId) => {
      const category = getCategoryFromDb(db, categoryId);
      if (!category) throw new Error(`Category does not exist: ${categoryId}`);
      if (category.isSystem) throw new Error('系统分类不能修改或删除');
      return category;
    });

    if (expectedVersions && typeof expectedVersions === 'object') {
      for (const category of rows) {
        const expected = expectedVersions[category.id];
        if (expected === undefined || expected === null) {
          if (requireVersion || strictDescendantVersions) {
            throw versionRequiredError('category', category.id);
          }
          continue;
        }
        assertRecordVersion('category', category.id, expected, category.updatedAt, requireVersion);
      }
    } else if (requireVersion) {
      throw versionRequiredError('category', rows[0].id);
    }

    const placeholders = ids.map(() => '?').join(', ');
    const affectedPaperIds = db.prepare(
      `SELECT DISTINCT paper_id AS paperId FROM paper_categories WHERE category_id IN (${placeholders})`,
    ).all(...ids).map((row) => row.paperId);

    db.prepare(`DELETE FROM paper_categories WHERE category_id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM categories WHERE id IN (${placeholders})`).run(...ids);

    return { deletedCategoryIds: ids, affectedPaperIds };
  });
}

/** 单篇删除：papers 行删除后关联表（含 paper_references、PDF 资产绑定与单篇 QA 会话）同事务级联清理。 */
function deletePaperFromDb(db, paperId) {
  const id = cleanString(paperId);
  if (!id) return;

  withTransaction(db, () => {
    cleanupPdfAssetsForDeletedPapersInDb(db, [id]);
    deleteRelationsForNodesInDb(db, expandPaperRelationNodeIds([id]));
    db.prepare('DELETE FROM paper_processing_status WHERE paper_id = ?').run(id);
    db.prepare('DELETE FROM papers WHERE id = ?').run(id);
    deleteSessionsForPaperInDb(db, id);
  });
}

function saveLibraryToDb(db, appPaths, normalizeLibrary, library) {
  const normalized = normalizeLibrary(library, appPaths);

  withTransaction(db, () => {
    // Keep parent rows alive for references, bookmarks, reading state and processing status.
    const previousIds = db.prepare('SELECT id FROM papers').all();
    const writers = createPaperWriters(db, appPaths, normalized.settings);
    for (const paper of normalized.papers) {
      pdfStore.assertNotAmbiguous(db, paper.id, paper);
      writers.upsertRow(paper);
    }
    clearLibraryRelationsAndSettings(db);
    saveKeyValueTable(db, 'library_settings', normalized.settings);
    db.prepare(`
      INSERT INTO library_meta (key, value)
      VALUES ('initialized', '1'), ('version', '1')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `).run();

    const insertCategory = db.prepare(`
      INSERT INTO categories (
        id,
        name,
        parent_id,
        sort_order,
        is_system,
        system_key,
        default_rag_enabled,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const category of normalized.categories) {
      const isSystem = Boolean(category.isSystem);
      const defaultRagEnabled = isSystem ? true : category.defaultRagEnabled !== false;
      insertCategory.run(
        category.id,
        category.name,
        category.parentId ?? null,
        Number(category.sortOrder) || 0,
        boolToInteger(isSystem),
        category.systemKey ?? null,
        boolToInteger(defaultRagEnabled),
        Number(category.createdAt) || 0,
        Number(category.updatedAt) || 0,
      );
    }

    for (const paper of normalized.papers) {
      writers.insertRelations(paper);
    }

    db.prepare('DELETE FROM pdf_attachment_bindings WHERE attachment_id NOT IN (SELECT id FROM attachments)').run();
    cleanupUnreferencedPdfAssetsInDb(db);

    const survivingPaperIds = new Set(normalized.papers.map((paper) => paper.id));
    const remove = db.prepare('DELETE FROM papers WHERE id=?');
    for (const { id } of previousIds) {
      if (!survivingPaperIds.has(id)) remove.run(id);
    }
  });

  normalized.papers.forEach(pdfStore.trackSnapshot);
  return normalized;
}

function databaseInitialized(db) {
  const row = db
    .prepare("SELECT value FROM library_meta WHERE key = 'initialized'")
    .get();
  return row?.value === '1';
}

/**
 * 校验分类父级：不能是自身、不能挂到不存在的分类或系统分类下，
 * 也不能挂到自己的后代下（否则形成环，递归 CTE 会退化）。
 * 遍历带 visited 集合，历史数据已有环时也能安全终止。
 */
function assertCategoryParentAllowed(db, categoryId, parentId) {
  const nextParentId = cleanString(parentId);
  if (!nextParentId) return;
  if (nextParentId === categoryId) {
    throw new Error('A category cannot be its own parent');
  }

  const parent = db.prepare(
    'SELECT id, is_system AS isSystem FROM categories WHERE id = ?',
  ).get(nextParentId);

  if (!parent) throw new Error(`Parent category does not exist: ${nextParentId}`);
  if (parent.isSystem) throw new Error('System categories cannot be used as a parent');

  const seen = new Set([categoryId]);
  let cursor = nextParentId;
  while (cursor) {
    if (seen.has(cursor)) {
      throw new Error('A category cannot be moved under itself or its descendants');
    }
    seen.add(cursor);
    cursor = db.prepare('SELECT parent_id AS parentId FROM categories WHERE id = ?')
      .get(cursor)?.parentId ?? null;
  }
}

/**
 * 启动自检：断开历史数据中的分类环。
 *
 * 只摘除真正位于环上的一个节点（取 id 最小者，保证结果确定），
 * 环外的子分类保持原来的父子关系——单纯把「遍历起点」置空会误伤
 * 只是挂在环下面、本身不在环上的正常子分类。
 * 可重复执行；不改 updated_at，避免修复动作触发版本冲突。
 */
function repairCategoryCyclesFromDb(db) {
  const rows = db.prepare('SELECT id, parent_id AS parentId FROM categories').all();
  const parentById = new Map(rows.map((row) => [row.id, row.parentId ?? null]));
  const detach = db.prepare('UPDATE categories SET parent_id = NULL WHERE id = ?');
  let repaired = 0;
  // 每次只断一个环，最多需要节点数次迭代。
  const maxRounds = rows.length + 1;

  for (let round = 0; round < maxRounds; round += 1) {
    let cycleMembers = null;

    for (const row of rows) {
      const chain = [];
      const indexById = new Map();
      let cursor = row.id;

      while (cursor && parentById.has(cursor)) {
        if (indexById.has(cursor)) {
          cycleMembers = chain.slice(indexById.get(cursor));
          break;
        }
        indexById.set(cursor, chain.length);
        chain.push(cursor);
        cursor = parentById.get(cursor) ?? null;
      }

      if (cycleMembers) break;
    }

    if (!cycleMembers || cycleMembers.length === 0) {
      return repaired;
    }

    const targetId = [...cycleMembers].sort()[0];
    detach.run(targetId);
    parentById.set(targetId, null);
    repaired += 1;
  }

  return repaired;
}

function legacyRagIndexes(raw) {
  return raw?.ragIndexes && typeof raw.ragIndexes === 'object' ? raw.ragIndexes : {};
}

/**
 * Windows 上历史导入可能把 `C:/x/y.pdf` 原样写入数据库。统一为平台分隔符，
 * 让附件目录包含校验与 `path.dirname` 的语义一致。
 */
function normalizeAttachmentPathSeparators(db) {
  if (process.platform !== 'win32') return 0;

  return withTransaction(db, () => {
    const stored = db.prepare(
      "UPDATE attachments SET stored_path = replace(stored_path, '/', char(92)) WHERE instr(stored_path, '/') > 0",
    ).run();
    const original = db.prepare(
      "UPDATE attachments SET original_path = replace(original_path, '/', char(92)) WHERE original_path IS NOT NULL AND instr(original_path, '/') > 0",
    ).run();
    return Number(stored.changes) + Number(original.changes);
  });
}

/**
 * 幂等启动清洗：将存量形如 "2024.0"、" 2024 "、"2024-05-01"、"2024年" 的年份归一为 4 位年份串；
 * 不修改 updated_at，避免影响乐观并发版本。
 */
function normalizeStoredPaperYears(db) {
  const candidates = db.prepare(`
    SELECT id, year FROM papers
    WHERE year IS NOT NULL AND NOT (year GLOB '[0-9][0-9][0-9][0-9]')
  `).all();
  if (candidates.length === 0) return 0;

  return withTransaction(db, () => {
    const update = db.prepare('UPDATE papers SET year = ? WHERE id = ?');
    let fixed = 0;
    for (const row of candidates) {
      const normalized = normalizePaperYear(row.year);
      if (normalized !== row.year) {
        update.run(normalized, row.id);
        fixed += 1;
      }
    }
    return fixed;
  });
}

function createLibraryDatabaseStore(appPaths, helpers) {
  let db = openDatabase(appPaths.libraryDatabasePath, true);
  const { normalizeLibrary } = helpers;

  if (!databaseInitialized(db)) {
    const rawLibrary = readJson(appPaths.libraryPath, null);

    if (rawLibrary && typeof rawLibrary === 'object') {
      saveLibraryToDb(db, appPaths, normalizeLibrary, rawLibrary);
    } else {
      // 全新数据库或旧版 SQLite：只补默认系统分类与设置，绝不整库重写，
      // 否则会把旧库里的文献清空。按记录 UPSERT 的写入路径依赖系统分类
      // 已经存在（旧实现靠整库保存顺带补齐）。
      const defaults = normalizeLibrary({}, appPaths);
      const existingCategoryIds = new Set(
        db.prepare('SELECT id FROM categories').all().map((row) => row.id),
      );

      withTransaction(db, () => {
        for (const category of defaults.categories) {
          if (!existingCategoryIds.has(category.id)) {
            saveCategoryToDb(db, category);
          }
        }
        if (!db.prepare('SELECT 1 FROM library_settings LIMIT 1').get()) {
          saveKeyValueTable(db, 'library_settings', defaults.settings);
        }
        db.prepare(`
          INSERT INTO library_meta (key, value)
          VALUES ('initialized', '1'), ('version', '1')
          ON CONFLICT (key) DO UPDATE SET value = excluded.value
        `).run();
      });
    }
  }

  const repairedCategoryCycles = repairCategoryCyclesFromDb(db);
  if (repairedCategoryCycles > 0) {
    console.warn(
      `[library] detached ${repairedCategoryCycles} category node(s) to break parent cycles`,
    );
  }

  const normalizedAttachmentPaths = normalizeAttachmentPathSeparators(db);
  if (normalizedAttachmentPaths > 0) {
    console.warn(
      `[library] normalized ${normalizedAttachmentPaths} attachment path(s) to the platform separator`,
    );
  }

  const normalizedYears = normalizeStoredPaperYears(db);
  if (normalizedYears > 0) {
    console.warn(
      `[library] normalized ${normalizedYears} paper year value(s)`,
    );
  }

  reconcilePdfAssetsInDb(db, appPaths);

  return {
    getDatabase() {
      return db;
    },

    close() {
      if (db.isOpen) db.close();
    },

    load() {
      return loadLibraryFromDb(db, appPaths, normalizeLibrary);
    },

    save(library) {
      saveLibraryToDb(db, appPaths, normalizeLibrary, library);
    },

    saveSync(library) {
      saveLibraryToDb(db, appPaths, normalizeLibrary, library);
    },

    queryPapers(request) {
      return queryPapersFromDb(db, request);
    },

    listPaperIds(request) {
      return listPaperIdsFromDb(db, request);
    },

    countPapers(request) {
      return countPapersFromDb(db, request);
    },

    listCategoriesWithCounts() {
      return listCategoriesWithCountsFromDb(db);
    },

    listTags() {
      return db.prepare(`
        SELECT id, MIN(name) AS name, MIN(color) AS color, COUNT(DISTINCT paper_id) AS count
        FROM tags GROUP BY id ORDER BY lower(name), id
      `).all();
    },

    getPaper(paperId) {
      return getPaperFromDb(db, paperId);
    },

    getPaperSummary(paperId) {
      return getPaperSummaryFromDb(db, paperId);
    },

    listCitationKeys() {
      return listCitationKeysFromDb(db);
    },

    getCategory(categoryId) {
      return getCategoryFromDb(db, categoryId);
    },

    listCategorySubtreePaperScope(categoryId) {
      return listCategorySubtreePaperScopeFromDb(db, categoryId);
    },

    listSavedViews() {
      return listSavedViewsFromDb(db);
    },

    getSavedView(viewId) {
      return getSavedViewFromDb(db, viewId);
    },

    saveSavedView(view) {
      return withTransaction(db, () => saveSavedViewToDb(db, view));
    },

    deleteSavedView(viewId) {
      return withTransaction(db, () => deleteSavedViewFromDb(db, viewId));
    },

    listAuthorAliases() {
      return listAuthorAliasesFromDb(db);
    },

    upsertAuthorAlias(alias) {
      return withTransaction(db, () => upsertAuthorAliasToDb(db, alias));
    },

    deleteAuthorAlias(aliasKey) {
      return withTransaction(db, () => deleteAuthorAliasFromDb(db, aliasKey));
    },

    saveCategory(category, options = {}) {
      return withTransaction(db, () => saveCategoryToDb(db, category, options));
    },

    deleteCategories(input = {}) {
      return deleteCategoriesFromDb(db, input);
    },

    commitPdfAttachments(input) {
      return withTransaction(db, () => {
        const current = getPaperFromDb(db, input.paperId);
        if (!current) throw new Error('PAPER_NOT_FOUND');
        assertRecordVersion('paper', current.id, input.expectedUpdatedAt, current.updatedAt, true);
        const updatedAt = nextUpdatedAt(current.updatedAt);
        const { moves, changedIds } = pdfStore.updateAttachments(db, current, input, updatedAt);
        syncPaperPdfAssetsInDb(db, { id: current.id, attachments: input.attachments }, { appPaths, changedIds });
        pdfStore.finishOperation(db, input, moves, updatedAt);
        return getPaperFromDb(db, current.id);
      });
    },

    applyPaperChange(input) {
      return applyPaperChange(db, { ...input, appPaths });
    },

    applyPaperChanges(input = {}) {
      return applyPaperChanges(db, { ...input, appPaths });
    },

    getPaperIdByAttachment(attachmentId) {
      return getPaperIdByAttachmentId(db, attachmentId);
    },

    findAttachmentsByStoredPath(storedPath) {
      return findAttachmentsByStoredPathInDb(db, storedPath);
    },

    commitAttachmentRename(input) {
      return commitAttachmentRenameInDb(db, input);
    },

    listAttachmentFilterSnapshot() {
      return listAttachmentFilterSnapshotFromDb(db);
    },

    /**
     * 文件访问边界查询：候选路径本身是已登记附件，或位于某个附件的目录
     * （含子目录）下。只允许「候选在附件目录内」，不能反过来把附件的祖先
     * 目录当成附件目录。
     *
     * SQLite 没有 dirname；`rtrim(path, replace(path, sep, ''))` 会去掉尾部
     * 非分隔符字符，正好留下以分隔符结尾的目录前缀。
     */
    isKnownAttachmentLocation(filePath) {
      const absolute = cleanString(filePath);
      if (!absolute) return false;
      const resolved = path.resolve(absolute);
      const directoryPrefix = `${path.dirname(resolved)}${path.sep}`;
      // 目录前缀 = 去掉尾部所有非分隔符字符后的路径。同时接受 `/` 与 `\`
      // 作为分隔符（历史导入可能原样保存正斜杠路径），再统一成平台分隔符
      // 比较；长度必须 > 0，避免无分隔符的路径得到空前缀而匹配一切。
      const dirExpr = (column) =>
        `rtrim(${column}, replace(replace(${column}, '/', ''), char(92), ''))`;

      return Boolean(
        db.prepare(`
          SELECT 1 FROM attachments
          WHERE lower(stored_path) = lower(?1)
             OR lower(original_path) = lower(?1)
             OR (
               stored_path IS NOT NULL
               AND length(${dirExpr('stored_path')}) > 0
               AND lower(replace(substr(?2, 1, length(${dirExpr('stored_path')})), '/', ?3))
                 = lower(replace(${dirExpr('stored_path')}, '/', ?3))
             )
             OR (
               original_path IS NOT NULL
               AND length(${dirExpr('original_path')}) > 0
               AND lower(replace(substr(?2, 1, length(${dirExpr('original_path')})), '/', ?3))
                 = lower(replace(${dirExpr('original_path')}, '/', ?3))
             )
          LIMIT 1
        `).get(resolved, directoryPrefix, path.sep),
      );
    },

    isKnownAttachmentDirectory(directoryPath) {
      const directory = cleanString(directoryPath);
      if (!directory) return false;
      // 用一个占位文件名复用同一套包含校验：目录本身及其子目录返回 true，
      // 附件目录的祖先目录返回 false。
      return this.isKnownAttachmentLocation(path.join(path.resolve(directory), '__paperquay_probe__'));
    },

    savePaper(paper) {
      return savePaperToDb(db, paper, appPaths);
    },

    saveImportedPaper(paper, options = {}) {
      return saveImportedPaperToDb(db, paper, { ...options, appPaths });
    },

    recordPaperReading(paperId, lastReadAt, readingProgress, attachmentId = undefined, sourceRevision = undefined) {
      // Legacy callers can only refer to the initial source. Check the binding
      // in the UPDATE so a concurrent attachment commit cannot race the write.
      const legacy = attachmentId === undefined && sourceRevision === undefined;
      const result = db.prepare(`
        UPDATE papers
        SET last_read_at = MAX(COALESCE(last_read_at, 0), ?),
            reading_progress = MAX(COALESCE(reading_progress, 0), ?)
        WHERE id = ?
          AND EXISTS (
            SELECT 1 FROM paper_pdf_sources s
            WHERE s.paper_id = papers.id AND s.source_revision = ?
              AND s.primary_attachment_id IS NOT NULL
              AND (? = 1 OR s.primary_attachment_id = ?)
          )
      `).run(lastReadAt, readingProgress, paperId, legacy ? 0 : sourceRevision, legacy ? 1 : 0, attachmentId ?? null);
      return result.changes > 0;
    },

    updateTranslatedPdfLanguages(changes) {
      return withTransaction(db, () => {
        const selectAttachment = db.prepare(`
          SELECT paper_id AS paperId, kind, language
          FROM attachments WHERE id = ?
        `);
        const updateAttachment = db.prepare(`
          UPDATE attachments SET language = ? WHERE id = ? AND paper_id = ?
        `);
        const updateBinding = db.prepare(`
          UPDATE pdf_attachment_bindings SET language = ? WHERE attachment_id = ?
        `);
        const updatePaper = db.prepare('UPDATE papers SET updated_at = MAX(updated_at + 1, ?) WHERE id = ?');
        const changedPaperIds = new Set();
        const now = Date.now();

        for (const change of changes) {
          const attachment = selectAttachment.get(change.attachmentId);
          if (!attachment || attachment.paperId !== change.paperId || attachment.kind !== 'translated-pdf') {
            throw new Error(`译版附件已移除或归属已变化，请刷新预览后重试：${change.attachmentId}`);
          }
          if (attachment.language !== change.expectedLanguage) {
            throw new Error(`译版语言已变化，请刷新预览后重试：${change.attachmentId}`);
          }
          if (attachment.language === change.language) continue;
          updateAttachment.run(change.language, change.attachmentId, change.paperId);
          updateBinding.run(change.language, change.attachmentId);
          changedPaperIds.add(change.paperId);
        }

        const changedIds = new Set(changes.filter(change => change.expectedLanguage !== change.language)
          .map(change => change.attachmentId));
        const papers = [];
        for (const paperId of changedPaperIds) {
          updatePaper.run(now, paperId);
          const paper = getPaperFromDb(db, paperId);
          assertTranslationCombinations(paper.attachments, changedIds);
          papers.push(paper);
        }
        return {
          changedCount: changedIds.size,
          papers,
        };
      });
    },

    setPapersRagEnabled(paperIds, enabled) {
      return setPapersRagEnabled(db, paperIds, enabled);
    },

    listRagStatusSnapshot() {
      return listRagStatusSnapshot(db);
    },

    listRagDisabledPaperIds() {
      return listRagDisabledPaperIds(db);
    },

    upsertPaperProcessingStatus(entry) {
      return withTransaction(db, () => upsertPaperProcessingStatusInDb(db, entry));
    },

    batchUpsertPaperProcessingStatuses(entries) {
      return batchUpsertPaperProcessingStatusesInDb(db, entries);
    },

    deletePaperProcessingStatus(paperId) {
      return withTransaction(db, () => deletePaperProcessingStatusInDb(db, paperId));
    },

    getPaperProcessingStatus(paperId) {
      return getPaperProcessingStatusFromDb(db, paperId);
    },

    listPaperProcessingStatusSnapshot(options = {}) {
      return listPaperProcessingStatusSnapshotFromDb(db, options);
    },

    countPaperProcessingStatuses() {
      return countPaperProcessingStatusesFromDb(db);
    },

    getPdfAssetsAuditSummary() {
      return getPdfAssetsAuditSummaryFromDb(db);
    },

    reconcilePdfAssets() {
      return reconcilePdfAssetsInDb(db, appPaths);
    },

    deletePaper(paperId) {
      deletePaperFromDb(db, paperId);
    },

    deletePapers(paperIds) {
      return deletePapersFromDb(db, paperIds);
    },

    deletePapersWithPreview(input = {}) {
      return deletePapersWithPreviewFromDb(db, input);
    },

    loadSettings() {
      return loadKeyValueTable(db, 'library_settings');
    },

    /** 迁移完成后清除 SQLite 中遗留的明文 openAlexApiKey。 */
    clearPlaintextOpenAlexApiKey() {
      return withTransaction(db, () => {
        const result = db.prepare("DELETE FROM library_settings WHERE key = 'openAlexApiKey'").run();
        return Number(result.changes) > 0;
      });
    },

    /** 只写设置，不触碰 papers/categories；替代整库 DELETE+重插。 */
    saveSettings(settings) {
      return withTransaction(db, () => {
        saveKeyValueTable(db, 'library_settings', settings);
        db.prepare(`
          INSERT INTO library_meta (key, value)
          VALUES ('initialized', '1'), ('version', '1')
          ON CONFLICT (key) DO UPDATE SET value = excluded.value
        `).run();
      });
    },

    /** 仅更新排序字段，避免拖拽排序触发整库重写。 */
    savePaperSortOrders(entries = []) {
      const statement = db.prepare('UPDATE papers SET sort_order = ? WHERE id = ?');
      return withTransaction(db, () => {
        let updated = 0;
        for (const entry of entries) {
          const paperId = cleanString(entry?.paperId);
          if (!paperId) continue;
          updated += Number(statement.run(Number(entry.sortOrder) || 0, paperId).changes) || 0;
        }
        return updated;
      });
    },

    /** 子集重排：复用待排文献既有 sort_order 槽位，保护其他分类排序。 */
    reorderPapers(paperIds = []) {
      return reorderPapersInDb(db, paperIds);
    },

    savePdfAssetOperation(operation) {
      const timestamp = Number(operation.updatedAt) || Date.now();
      db.prepare(`
        INSERT INTO pdf_asset_operations (
          operation_id, schema_version, rule_version, plan_hash, status,
          plan_json, progress_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(operation_id) DO UPDATE SET
          status = excluded.status,
          progress_json = excluded.progress_json,
          updated_at = excluded.updated_at
      `).run(
        cleanString(operation.operationId), Number(operation.schemaVersion) || 1,
        Number(operation.ruleVersion) || 1, cleanString(operation.planHash),
        cleanString(operation.status), JSON.stringify(operation.plan ?? null),
        JSON.stringify(operation.progress ?? null), Number(operation.createdAt) || timestamp, timestamp,
      );
      return this.getPdfAssetOperation(operation.operationId);
    },

    /** @returns {Record<string, any> | null} */
    getPdfAssetOperation(operationId) {
      const row = db.prepare(`
        SELECT operation_id AS operationId, schema_version AS schemaVersion,
          rule_version AS ruleVersion, plan_hash AS planHash, status,
          plan_json AS planJson, progress_json AS progressJson,
          created_at AS createdAt, updated_at AS updatedAt
        FROM pdf_asset_operations WHERE operation_id = ?
      `).get(cleanString(operationId));
      if (!row) return null;
      return {
        ...row,
        plan: parseJsonValue(row.planJson),
        progress: parseJsonValue(row.progressJson),
      };
    },

    listPdfAssetOperations({ activeOnly = false } = {}) {
      const rows = activeOnly
        ? db.prepare("SELECT operation_id FROM pdf_asset_operations WHERE status NOT IN ('completed', 'rolled-back') ORDER BY created_at").all()
        : db.prepare('SELECT operation_id FROM pdf_asset_operations ORDER BY created_at DESC').all();
      return rows.map((row) => this.getPdfAssetOperation(row.operation_id));
    },

    upsertPdfAsset({ asset, location, binding }) {
      withTransaction(db, () => {
        const previousBinding = binding?.attachmentId
          ? db.prepare('SELECT asset_id AS assetId FROM pdf_attachment_bindings WHERE attachment_id = ?').get(binding.attachmentId)
          : null;
        db.prepare(`INSERT INTO pdf_assets (asset_id, sha256, byte_length, format, created_at, availability)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(asset_id) DO UPDATE SET sha256=excluded.sha256, byte_length=excluded.byte_length,
            format=excluded.format, availability=excluded.availability`).run(
          asset.assetId, asset.sha256, asset.byteLength, asset.format || 'application/pdf',
          asset.createdAt || Date.now(), asset.availability || 'verified',
        );
        if (location) db.prepare(`INSERT INTO pdf_asset_locations
          (location_id, asset_id, root_id, relative_path, absolute_path, ownership, replica_role, verified_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(location_id) DO UPDATE SET asset_id=excluded.asset_id, absolute_path=excluded.absolute_path,
            relative_path=excluded.relative_path, ownership=excluded.ownership,
            replica_role=excluded.replica_role, verified_at=excluded.verified_at`).run(
          location.locationId, asset.assetId, location.rootId || null, location.relativePath || null,
          location.absolutePath, location.ownership, location.replicaRole || 'primary',
          location.verifiedAt || Date.now(),
        );
        if (binding) db.prepare(`INSERT INTO pdf_attachment_bindings
          (attachment_id, paper_id, asset_id, role, language, derived_from_asset_id, display_name, original_filename)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(attachment_id) DO UPDATE SET paper_id=excluded.paper_id, asset_id=excluded.asset_id,
            role=excluded.role, language=excluded.language, derived_from_asset_id=excluded.derived_from_asset_id,
            display_name=excluded.display_name, original_filename=excluded.original_filename`).run(
          binding.attachmentId, binding.paperId, asset.assetId, binding.role,
          binding.language || null, binding.derivedFromAssetId || null,
          binding.displayName || null, binding.originalFilename || null,
        );
        if (previousBinding?.assetId && previousBinding.assetId !== asset.assetId) {
          cleanupUnreferencedPdfAssetsInDb(db, [String(previousBinding.assetId)]);
        }
      });
    },

    saveCitationCount(paperId, count) {
      if (!Number.isSafeInteger(count) || count < 0) return;
      db.prepare('UPDATE papers SET cited_by_count=? WHERE id=?').run(count, paperId);
    },

    saveReferences(paperId, refs) {
      return withTransaction(db, () => saveReferenceRows(db, paperId, refs));
    },

    loadReferences(paperId) {
      return loadReferenceRows(db, cleanString(paperId));
    },

    loadAllReferences() {
      return loadReferenceRows(db);
    },

    getReferencesFetchedAt(paperId) {
      return getReferencesFetchedAtFromDb(db, paperId);
    },

    listReferencesFetchedAt() {
      return listReferencesFetchedAtFromDb(db);
    },

    loadGraphProjection() {
      return loadGraphProjectionFromDb(db);
    },

    loadFromSnapshot(snapshotPath) {
      const snapshotDb = openDatabase(snapshotPath);
      try {
        return loadLibraryFromDb(snapshotDb, appPaths, normalizeLibrary);
      } finally {
        if (snapshotDb.isOpen) snapshotDb.close();
      }
    },

    snapshotTo(targetPath) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.rmSync(targetPath, { force: true });
      db.exec(`VACUUM main INTO ${sqlStringLiteral(targetPath)}`);
      return targetPath;
    },

    loadLegacyRagIndexes() {
      return legacyRagIndexes(readJson(appPaths.libraryPath, null));
    },

    clearLegacyRagIndexesSync() {
      const rawLibrary = readJson(appPaths.libraryPath, null);
      if (!rawLibrary || typeof rawLibrary !== 'object' || !rawLibrary.ragIndexes) return;

      delete rawLibrary.ragIndexes;
      writeJsonSync(appPaths.libraryPath, rawLibrary);
    },

    async replaceWithSnapshot(snapshotPath, replaceOptions = {}) {
      const { replaceSqliteDatabaseWithSnapshot } = require('./sqliteSnapshotReplace.cjs');
      const dbPath = appPaths.libraryDatabasePath;
      await replaceSqliteDatabaseWithSnapshot({
        dbPath, snapshotPath, replaceOptions,
        validateCandidate(probe) {
          if (!probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'papers'").get()) {
            throw new Error('SNAPSHOT_SCHEMA_INVALID: Snapshot is missing the papers table.');
          }
          const version = Number(probe.prepare('PRAGMA user_version').get()?.user_version);
          if (Number.isFinite(version) && version > LIBRARY_SCHEMA_VERSION) throw new Error('UNSUPPORTED_LIBRARY_VERSION');
        },
        async backupLiveDb(backupPath) {
          if (db && db.isOpen) db.exec('VACUUM main INTO ' + sqlStringLiteral(backupPath));
          else if (fs.existsSync(dbPath)) await fsp.copyFile(dbPath, backupPath);
        },
        closeLiveDb() { if (db && db.isOpen) db.close(); },
        reopenLiveDb() {
          db = openDatabase(dbPath);
          reconcilePdfAssetsInDb(db, appPaths);
        },
      });
    },
  };
}

module.exports = {
  LIBRARY_SCHEMA_VERSION,
  batchUpsertPaperProcessingStatusesInDb,
  countPaperProcessingStatusesFromDb,
  createLibraryDatabaseStore,
  deletePaperProcessingStatusInDb,
  findAttachmentsByStoredPathInDb,
  getPaperFromDb,
  getPaperProcessingStatusFromDb,
  getPdfAssetsAuditSummaryFromDb,
  listCategoriesWithCountsFromDb,
  listPaperProcessingStatusSnapshotFromDb,
  loadLibraryFromDb,
  loadLibrarySettingsFromDb,
  normalizeMineruStatus,
  reconcilePdfAssetsInDb,
  reorderPapersInDb,
  upsertPaperProcessingStatusInDb,
};
