const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync, sqlStringLiteral, withTransaction } = require('./nodeSqlite.cjs');
const { cleanString, id, now } = require('./textUtils.cjs');
const { canonicalPaperId, isSamePaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const { appendNoteAnchorBlocks } = require('../../src/shared/noteAnchorBlocks.cjs');

const MAX_REVISIONS_PER_NOTE = 20;
const CHECKPOINT_MIN_INTERVAL_MS = 30_000;
const CHECKPOINT_MIN_CHAR_DELTA = 40;

const NOTE_TYPES = new Set(['highlight', 'area', 'standalone', 'ai-chat']);
const NOTE_PAGE_KINDS = new Set([
  'paper-card',
  'concept',
  'synthesis',
  'qa',
  'excerpt',
  'index',
  'log',
  'overview',
]);
const GLOBAL_NOTES_PAPER_ID = 'global-notes';

function openDatabase(databasePath) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -32768;');
  db.exec('PRAGMA foreign_keys = ON;');
  createSchema(db);
  return db;
}

function getTableColumns(db, tableName) {
  return new Set(
    db.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => row.name),
  );
}

function ensureColumn(db, tableName, columnName, definition) {
  const columns = getTableColumns(db, tableName);
  if (columns.has(columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      paper_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('highlight', 'area', 'standalone', 'ai-chat')),
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      content_json TEXT,
      content_html TEXT,
      content_text TEXT,
      excerpt TEXT,
      anchors TEXT,
      linked_paper_id TEXT,
      folder_id TEXT,
      pdf_page_number INTEGER,
      pdf_attachment_id TEXT,
      pdf_content_hash TEXT,
      pdf_source_revision INTEGER,
      pdf_bounding_rect TEXT,
      pdf_bbox TEXT,
      pdf_bbox_coordinate_system TEXT,
      pdf_bbox_page_size TEXT,
      highlight_color TEXT,
      ai_chat_id TEXT,
      ai_chat_message_ids TEXT,
      color TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      word_count INTEGER NOT NULL DEFAULT 0,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS note_tags (
      note_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (note_id, tag),
      FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS note_links (
      source_note_id TEXT NOT NULL,
      target_note_id TEXT NOT NULL,
      link_text TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (source_note_id, target_note_id),
      FOREIGN KEY (source_note_id) REFERENCES notes(id) ON DELETE CASCADE,
      FOREIGN KEY (target_note_id) REFERENCES notes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS note_paper_links (
      note_id TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      PRIMARY KEY (note_id, paper_id),
      FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
    );

  `);

  ensureColumn(db, 'notes', 'content_json', 'TEXT');
  ensureColumn(db, 'notes', 'page_kind', 'TEXT');
  ensureColumn(db, 'notes', 'content_html', 'TEXT');
  ensureColumn(db, 'notes', 'content_text', 'TEXT');
  ensureColumn(db, 'notes', 'excerpt', 'TEXT');
  ensureColumn(db, 'notes', 'anchors', 'TEXT');
  ensureColumn(db, 'notes', 'linked_paper_id', 'TEXT');
  ensureColumn(db, 'notes', 'folder_id', 'TEXT');
  ensureColumn(db, 'notes', 'pdf_page_number', 'INTEGER');
  ensureColumn(db, 'notes', 'pdf_attachment_id', 'TEXT');
  ensureColumn(db, 'notes', 'pdf_content_hash', 'TEXT');
  ensureColumn(db, 'notes', 'pdf_source_revision', 'INTEGER');
  ensureColumn(db, 'notes', 'pdf_bounding_rect', 'TEXT');
  ensureColumn(db, 'notes', 'pdf_bbox', 'TEXT');
  ensureColumn(db, 'notes', 'pdf_bbox_coordinate_system', 'TEXT');
  ensureColumn(db, 'notes', 'pdf_bbox_page_size', 'TEXT');
  ensureColumn(db, 'notes', 'highlight_color', 'TEXT');
  ensureColumn(db, 'notes', 'ai_chat_id', 'TEXT');
  ensureColumn(db, 'notes', 'ai_chat_message_ids', 'TEXT');
  ensureColumn(db, 'notes', 'deleted_at', 'INTEGER');
  ensureColumn(db, 'notes', 'word_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'notes', 'is_favorite', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'notes', 'is_pinned', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'note_tags', 'created_at', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'note_links', 'link_text', 'TEXT');
  ensureColumn(db, 'note_links', 'created_at', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    UPDATE notes
    SET page_kind = CASE type
      WHEN 'highlight' THEN 'excerpt'
      WHEN 'ai-chat' THEN 'qa'
      ELSE NULL
    END
    WHERE page_kind IS NULL
      AND type IN ('highlight', 'ai-chat');
  `);

  // 文件夹树入库：此前只存 localStorage，换设备/清缓存即丢失，且笔记的
  // folder_id 外键没有对应实体可查。删除文件夹时子文件夹级联删除、笔记归入未分类。
  db.exec(`
    CREATE TABLE IF NOT EXISTS note_folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS note_revisions (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content_json TEXT,
      content_text TEXT,
      reason TEXT NOT NULL DEFAULT 'checkpoint',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_notes_paper_id ON notes(paper_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notes_linked_paper_id ON notes(linked_paper_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notes_created_at ON notes(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notes_deleted_at ON notes(deleted_at);
    CREATE INDEX IF NOT EXISTS idx_notes_type ON notes(type);
    CREATE INDEX IF NOT EXISTS idx_notes_page_kind ON notes(page_kind);
    CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag);
    CREATE INDEX IF NOT EXISTS idx_note_links_target ON note_links(target_note_id);
    CREATE INDEX IF NOT EXISTS idx_note_paper_links_paper_id ON note_paper_links(paper_id);
    CREATE INDEX IF NOT EXISTS idx_note_folders_parent ON note_folders(parent_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_note_revisions_note_created ON note_revisions(note_id, created_at DESC, id DESC);
  `);

  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        note_id UNINDEXED,
        title,
        content_text,
        excerpt,
        tokenize = 'trigram'
      );
    `);
  } catch (error) {
    console.warn('PaperQuay notes FTS5 is unavailable; falling back to LIKE search.', error);
  }

  try {
    normalizeLegacyNotePaperIds(db);
  } catch (error) {
    console.warn('PaperQuay notes paperId canonicalization failed; continuing.', error);
  }

  // 旧库/迁移后 FTS 表可能存在但内容缺失（例如早期版本先有笔记、后加
  // 全文索引），这类笔记此前会静默不可搜索。启动时比对有效笔记数与索引
  // 行数并全量回填；不回填已软删除笔记，避免旧残留行复活。
  try {
    rebuildNotesFtsIfStale(db);
  } catch (error) {
    console.warn('PaperQuay notes FTS backfill failed; search will fall back to LIKE.', error);
  }
}

function notesFtsRowCount(db) {
  if (!ftsTableExists(db)) return null;
  try {
    return Number(db.prepare('SELECT COUNT(*) AS count FROM notes_fts').get()?.count) || 0;
  } catch {
    return null;
  }
}

function rebuildNotesFts(db) {
  if (!ftsTableExists(db)) return false;
  withTransaction(db, () => {
    db.prepare('DELETE FROM notes_fts').run();
    db.prepare(`
      INSERT INTO notes_fts (note_id, title, content_text, excerpt)
      SELECT id, title, COALESCE(content_text, content, ''), COALESCE(excerpt, '')
      FROM notes
      WHERE deleted_at IS NULL
    `).run();
  });
  return true;
}

/**
 * 只在索引行数与有效笔记数不一致时重建；内容文本的外观变更由逐条写入
 * syncFtsRow 维护，这里不承担全量比对成本。
 */
function rebuildNotesFtsIfStale(db) {
  const actual = notesFtsRowCount(db);
  if (actual === null) return false;
  const expected = Number(
    db.prepare('SELECT COUNT(*) AS count FROM notes WHERE deleted_at IS NULL').get()?.count,
  ) || 0;
  if (actual === expected) {
    // 行数相同也可能因残留行/漏行互相抵消：再确认没有有效笔记缺索引。
    const missing = Number(db.prepare(`
      SELECT COUNT(*) AS count
      FROM notes n
      LEFT JOIN notes_fts f ON f.note_id = n.id
      WHERE n.deleted_at IS NULL AND f.note_id IS NULL
    `).get()?.count) || 0;
    if (missing === 0) return false;
  }
  return rebuildNotesFts(db);
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function toJson(value) {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function normalizeNoteType(value) {
  const noteType = cleanString(value) || 'standalone';
  if (!NOTE_TYPES.has(noteType)) throw new Error(`Unsupported note type: ${noteType}`);
  return noteType;
}

function normalizePageKind(value) {
  const pageKind = cleanString(value);
  if (!pageKind) return null;
  if (!NOTE_PAGE_KINDS.has(pageKind)) throw new Error(`Unsupported note page kind: ${pageKind}`);
  return pageKind;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];

  const seen = new Set();
  const output = [];
  for (const tag of tags) {
    const cleanTag = cleanString(tag).replace(/^#/, '');
    if (!cleanTag || seen.has(cleanTag.toLowerCase())) continue;
    seen.add(cleanTag.toLowerCase());
    output.push(cleanTag);
  }
  return output;
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];

  const seen = new Set();
  const output = [];
  for (const item of value) {
    const text = cleanString(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    output.push(text);
  }
  return output;
}

function normalizeBoolean(value, fallback = false) {
  if (value === undefined || value === null) return Boolean(fallback);
  return value === true || value === 1 || value === '1';
}

function normalizeTimestamp(value) {
  if (value === null) return null;
  const timestamp = Math.trunc(Number(value));
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
}

function normalizeBBox(value) {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const bbox = value.map((item) => Number(item));
  return bbox.every((item) => Number.isFinite(item)) ? bbox : null;
}

function normalizePageSize(value) {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const pageSize = value.map((item) => Number(item));
  return pageSize.every((item) => Number.isFinite(item) && item > 0) ? pageSize : null;
}

function normalizeBoundingRect(value) {
  if (!value || typeof value !== 'object') return null;

  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);

  if (![x, y, width, height].every(Number.isFinite)) return null;
  return { x, y, width, height };
}

function normalizePdfLocation(value) {
  if (!value || typeof value !== 'object') return null;

  const pageNumber = Math.trunc(Number(value.pageNumber));
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) return null;

  const bbox = normalizeBBox(value.bbox);
  const boundingRect = normalizeBoundingRect(value.boundingRect);
  const bboxPageSize = normalizePageSize(value.bboxPageSize);
  const bboxCoordinateSystem =
    value.bboxCoordinateSystem === 'pdf' || value.bboxCoordinateSystem === 'normalized-1000'
      ? value.bboxCoordinateSystem
      : bbox
        ? 'normalized-1000'
        : undefined;

  return {
    pageNumber,
    ...(cleanString(value.attachmentId) ? { attachmentId: cleanString(value.attachmentId) } : {}),
    ...(cleanString(value.contentHash) ? { contentHash: cleanString(value.contentHash) } : {}),
    ...(Number.isSafeInteger(value.sourceRevision) ? { sourceRevision: value.sourceRevision } : {}),
    boundingRect: boundingRect ?? undefined,
    bbox: bbox ?? undefined,
    bboxCoordinateSystem,
    bboxPageSize: bboxPageSize ?? undefined,
    highlightColor: cleanString(value.highlightColor) || undefined,
  };
}

function normalizeNotePaperId(value) {
  const cleaned = cleanString(value);
  return cleaned ? canonicalPaperId(cleaned) : '';
}

/**
 * 幂等迁移：剥离存量 notes.paper_id、notes.linked_paper_id、note_paper_links.paper_id
 * 及 anchors[].paperId 中的 `native-library:` 前缀，不触碰 standalone:/zotero-local:/global-notes。
 */
function normalizeLegacyNotePaperIds(db) {
  const hasPrefixedNotes = Boolean(
    db.prepare(`
      SELECT 1 FROM notes
      WHERE paper_id LIKE 'native-library:%'
         OR linked_paper_id LIKE 'native-library:%'
         OR anchors LIKE '%native-library:%'
      LIMIT 1
    `).get(),
  );
  const hasPrefixedLinks = Boolean(
    db.prepare(`
      SELECT 1 FROM note_paper_links
      WHERE paper_id LIKE 'native-library:%'
      LIMIT 1
    `).get(),
  );
  if (!hasPrefixedNotes && !hasPrefixedLinks) return 0;

  return withTransaction(db, () => {
    let changed = 0;
    changed += Number(db.prepare(`
      UPDATE notes
      SET paper_id = substr(paper_id, 16)
      WHERE paper_id LIKE 'native-library:%' AND length(paper_id) > 15
    `).run().changes) || 0;
    changed += Number(db.prepare(`
      UPDATE notes
      SET linked_paper_id = substr(linked_paper_id, 16)
      WHERE linked_paper_id LIKE 'native-library:%' AND length(linked_paper_id) > 15
    `).run().changes) || 0;

    if (hasPrefixedLinks) {
      db.prepare(`
        INSERT OR IGNORE INTO note_paper_links (note_id, paper_id)
        SELECT note_id, substr(paper_id, 16)
        FROM note_paper_links
        WHERE paper_id LIKE 'native-library:%' AND length(paper_id) > 15
      `).run();
      changed += Number(db.prepare(`
        DELETE FROM note_paper_links
        WHERE paper_id LIKE 'native-library:%' AND length(paper_id) > 15
      `).run().changes) || 0;
    }

    const anchorRows = db.prepare(`
      SELECT id, anchors FROM notes WHERE anchors LIKE '%native-library:%'
    `).all();
    if (anchorRows.length > 0) {
      const updateAnchors = db.prepare('UPDATE notes SET anchors = ? WHERE id = ?');
      for (const row of anchorRows) {
        const parsed = parseJson(row.anchors, null);
        if (!Array.isArray(parsed)) continue;
        let touched = false;
        const normalized = parsed.map((anchor) => {
          if (anchor && typeof anchor === 'object' && typeof anchor.paperId === 'string' && anchor.paperId.startsWith('native-library:')) {
            touched = true;
            return { ...anchor, paperId: canonicalPaperId(anchor.paperId) };
          }
          return anchor;
        });
        if (touched) {
          updateAnchors.run(JSON.stringify(normalized), row.id);
          changed += 1;
        }
      }
    }
    return changed;
  });
}

function normalizeAnchors(value) {
  if (!Array.isArray(value)) return [];

  const output = [];
  const seen = new Set();

  for (const item of value) {
    if (!item || typeof item !== 'object') continue;

    const idValue = cleanString(item.id) || id('note-anchor');
    if (seen.has(idValue)) continue;

    const excerpt = cleanString(item.excerpt);
    const paperId = normalizeNotePaperId(item.paperId);
    const label = cleanString(item.label) || (excerpt ? excerpt.slice(0, 48) : '');
    const sourceTitle = cleanString(item.sourceTitle);
    const source = ['pdf', 'blocks', 'ai-chat', 'manual'].includes(item.source)
      ? item.source
      : undefined;
    const aiEnhanced = item.aiEnhanced === true;
    const pdfLocation = normalizePdfLocation(item.pdfLocation);
    // 位置字段必须原样保留：润色锚点只带 blockId/pageIndex，丢了就再也跳不回原文。
    const blockId = cleanString(item.blockId) || undefined;
    const blockIds = Array.isArray(item.blockIds)
      ? [...new Set(item.blockIds.map(cleanString).filter(Boolean))]
      : [];
    const pageIndexValue = Math.trunc(Number(item.pageIndex));
    const pageIndex =
      item.pageIndex === null || item.pageIndex === undefined
        ? undefined
        : Number.isSafeInteger(pageIndexValue) && pageIndexValue >= 0
          ? pageIndexValue
          : undefined;
    const pageEndIndexValue = Math.trunc(Number(item.pageEndIndex));
    const pageEndIndex =
      item.pageEndIndex === null
        ? null
        : item.pageEndIndex !== undefined
          && Number.isSafeInteger(pageEndIndexValue)
          && pageEndIndexValue >= 0
          ? pageEndIndexValue
          : undefined;
    const createdAt = normalizeTimestamp(item.createdAt) || now();

    seen.add(idValue);
    output.push({
      id: idValue,
      paperId: paperId || undefined,
      label,
      sourceTitle: sourceTitle || undefined,
      excerpt,
      source,
      ...(aiEnhanced ? { aiEnhanced: true } : {}),
      blockId,
      ...(blockIds.length ? { blockIds } : {}),
      pageIndex,
      ...(pageEndIndex !== undefined ? { pageEndIndex } : {}),
      pdfLocation: pdfLocation ?? undefined,
      createdAt,
    });
  }

  return output;
}

function stripHtml(value) {
  return cleanString(value)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function textFromJsonContent(value) {
  if (!value || typeof value !== 'object') return '';
  const chunks = [];

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string') chunks.push(node.text);

    if (node.type === 'wikiLink') {
      const label = cleanString(node.attrs?.label || node.attrs?.noteTitle || node.attrs?.id);
      const heading = node.attrs?.heading ? `#${node.attrs.heading}` : '';
      const alias = node.attrs?.alias ? `|${node.attrs.alias}` : '';
      if (label) chunks.push(`[[${label}${heading}${alias}]]`);
    } else if (node.type === 'hashTag') {
      const tag = cleanString(node.attrs?.tag || node.attrs?.label);
      if (tag) chunks.push(`#${tag}`);
    } else if (node.type === 'paperReference') {
      const paperId = cleanString(node.attrs?.paperId || node.attrs?.id);
      if (paperId) chunks.push(`@${paperId}`);
    } else if (node.type === 'noteAnchorLink') {
      const label = cleanString(node.attrs?.label || '定位');
      if (label) chunks.push(`引用 · ${label}`);
    } else if (node.type === 'noteAnchorBlock') {
      const label = cleanString(node.attrs?.label || '定位');
      const sourceLabel = cleanString(node.attrs?.sourceLabel || '摘录');
      const sourceTitle = cleanString(node.attrs?.sourceTitle);
      const excerpt = cleanString(node.attrs?.excerpt);
      chunks.push(`引用 ${sourceTitle || sourceLabel} ${label}`);
      if (excerpt) chunks.push(excerpt);
    } else if (node.type === 'inlineMath' || node.type === 'blockMath') {
      const latex = cleanString(node.attrs?.latex);
      if (latex) chunks.push(latex);
    } else if (node.type === 'noteComponentBlock') {
      const title = cleanString(node.attrs?.title);
      if (title) chunks.push(title);
    }

    if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
    }
  };

  visit(value);
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

const TAG_SKIP_BLOCK_NODE_TYPES = new Set(['noteAnchorBlock', 'codeBlock']);
const TAG_SKIP_INLINE_NODE_TYPES = new Set(['noteAnchorLink', 'paperReference']);
const TAG_BLOCK_NODE_TYPES = new Set([
  'doc',
  'paragraph',
  'heading',
  'blockquote',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'horizontalRule',
  'noteComponentBlock',
]);

function extractTagsFromText(text) {
  const output = [];
  const regex = /(^|[\s([{"'，。；、])#([\p{L}\p{N}_-]{1,48})/gu;
  let match = regex.exec(text);

  while (match) {
    output.push(match[2]);
    match = regex.exec(text);
  }

  return output;
}

/**
 * 纯文本回退场景（无 contentJson）：剔除围栏代码、行内代码与 Markdown 锚点引用行。
 * @param {string} text
 * @returns {string}
 */
function stripPlainTextNonProse(text) {
  if (!text) return '';
  return String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]+`/g, '\uFFFC')
    .split(/\r?\n/)
    .filter((line) => !/paperquay:\/\/anchor\//i.test(line))
    .join('\n');
}

/**
 * 纯文本回退场景（无 contentJson）：跳过围栏代码、行内代码与 Markdown 锚点引用行后再提取标签。
 * @param {string} text
 * @returns {string[]}
 */
function extractTagsFromPlainText(text) {
  if (!text) return [];
  return extractTagsFromText(stripPlainTextNonProse(text));
}

/**
 * 基于 Tiptap contentJson 提取正文标签：整块跳过 noteAnchorBlock（含 attrs 与嵌套 content）、
 * noteAnchorLink、paperReference、codeBlock 及行内 code mark，保留 hashTag 与正文普通 #tag。
 * @param {any} value
 * @returns {string[]}
 */
function extractTagsFromJsonContent(value) {
  if (!value || typeof value !== 'object') return [];
  /** @type {string[]} */
  const output = [];
  let buffer = '';

  const flushBuffer = () => {
    if (!buffer) return;
    output.push(...extractTagsFromText(buffer));
    buffer = '';
  };

  /** @param {any} node */
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (TAG_SKIP_BLOCK_NODE_TYPES.has(node.type)) {
      flushBuffer();
      return;
    }
    if (TAG_SKIP_INLINE_NODE_TYPES.has(node.type)) {
      buffer += '\uFFFC';
      return;
    }
    if (node.type === 'hashTag') {
      const tag = cleanString(node.attrs?.tag || node.attrs?.label).replace(/^#+/, '');
      if (tag) output.push(tag);
      buffer += '\uFFFC';
      return;
    }
    if (node.type === 'hardBreak') {
      buffer += '\n';
      return;
    }
    if (typeof node.text === 'string') {
      const hasCodeMark = Array.isArray(node.marks)
        && node.marks.some((/** @type {any} */ mark) => mark && mark.type === 'code');
      buffer += hasCodeMark ? '\uFFFC' : node.text;
      return;
    }

    const isBlock = TAG_BLOCK_NODE_TYPES.has(node.type);
    if (isBlock) flushBuffer();
    if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
    } else if (!isBlock) {
      buffer += '\uFFFC';
    }
    if (isBlock) flushBuffer();
  };

  visit(value);
  flushBuffer();
  return output;
}

/**
 * 按正文载体提取内联标签：优先走结构化 contentJson，否则回退纯文本。
 * @param {any} contentJson
 * @param {string | null | undefined} contentText
 * @param {string | null | undefined} [fallbackContent]
 * @returns {string[]}
 */
function extractInlineTags(contentJson, contentText, fallbackContent = '') {
  return normalizeTags(
    contentJson
      ? extractTagsFromJsonContent(contentJson)
      : extractTagsFromPlainText(contentText || fallbackContent || ''),
  );
}

function wikiTarget(label) {
  return label.split(/[|#]/, 1)[0].trim();
}

// Vault imports and older snapshots may still carry the full expression in label.
function resolveWikiNodes(db, node) {
  if (!node || TAG_SKIP_BLOCK_NODE_TYPES.has(node.type)) return;
  if (node.type === 'wikiLink' && node.attrs) {
    const attrs = node.attrs;
    const raw = cleanString(attrs.label || attrs.noteTitle || attrs.title);
    const label = wikiTarget(raw);
    if (!label) return;
    if (raw !== label) {
      const [destination, ...alias] = raw.split('|');
      attrs.label = label;
      if (destination.includes('#')) attrs.heading = destination.slice(destination.indexOf('#') + 1).trim();
      if (alias.length) attrs.alias = alias.join('|').trim();
    }
    if (!attrs.noteId && (!attrs.id || attrs.id === raw || attrs.id === label)) {
      const id = findNoteIdByTitle(db, label);
      if (id) Object.assign(attrs, { id, noteId: id });
    }
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) resolveWikiNodes(db, child);
  }
}

function extractWikiTitlesFromText(text) {
  const output = [];
  const regex = /\[\[([^[\]\n]{1,160})\]\]/g;
  let match = regex.exec(text);

  while (match) {
    output.push(match[1]);
    match = regex.exec(text);
  }

  return output;
}

function extractPaperRefsFromText(text) {
  const output = [];
  const regex = /(^|[\s([{"'，。；、])@([a-zA-Z0-9:_-]{2,160})/g;
  let match = regex.exec(text);

  while (match) {
    output.push(match[2]);
    match = regex.exec(text);
  }

  return output;
}

function extractWikiTitlesFromPlainText(text) {
  if (!text) return [];
  return extractWikiTitlesFromText(stripPlainTextNonProse(text));
}

function extractPaperRefsFromPlainText(text) {
  if (!text) return [];
  return extractPaperRefsFromText(stripPlainTextNonProse(text));
}

/**
 * 遍历 Tiptap AST 提取正文 [[双链]] 标题，整块跳过 codeBlock / noteAnchorBlock /
 * noteAnchorLink / paperReference 以及带 code mark 的文本节点，避免代码与摘录污染 note_links。
 * @param {any} value
 * @returns {string[]}
 */
function extractWikiTitlesFromJsonContent(value) {
  if (!value || typeof value !== 'object') return [];
  /** @type {string[]} */
  const output = [];
  let buffer = '';

  const flushBuffer = () => {
    if (!buffer) return;
    output.push(...extractWikiTitlesFromText(buffer));
    buffer = '';
  };

  /** @param {any} node */
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (TAG_SKIP_BLOCK_NODE_TYPES.has(node.type)) {
      flushBuffer();
      return;
    }
    if (TAG_SKIP_INLINE_NODE_TYPES.has(node.type)) {
      buffer += '\uFFFC';
      return;
    }
    if (node.type === 'wikiLink') {
      const noteId = cleanString(node.attrs?.noteId);
      if (!noteId) {
        const label = cleanString(node.attrs?.label || node.attrs?.noteTitle || node.attrs?.title);
        if (label) output.push(label);
      }
      buffer += '\uFFFC';
      return;
    }
    if (node.type === 'hardBreak') {
      buffer += '\n';
      return;
    }
    if (typeof node.text === 'string') {
      const hasCodeMark = Array.isArray(node.marks)
        && node.marks.some((/** @type {any} */ mark) => mark && mark.type === 'code');
      buffer += hasCodeMark ? '\uFFFC' : node.text;
      return;
    }

    const isBlock = TAG_BLOCK_NODE_TYPES.has(node.type);
    if (isBlock) flushBuffer();
    if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
    } else if (!isBlock) {
      buffer += '\uFFFC';
    }
    if (isBlock) flushBuffer();
  };

  visit(value);
  flushBuffer();
  return output;
}

/**
 * 遍历 Tiptap AST 提取正文 @paperId 引用，整块跳过 codeBlock / noteAnchorBlock /
 * noteAnchorLink 以及带 code mark 的文本节点，避免代码中 `@param` 污染 note_paper_links。
 * @param {any} value
 * @returns {string[]}
 */
function extractPaperRefsFromJsonContent(value) {
  if (!value || typeof value !== 'object') return [];
  /** @type {string[]} */
  const output = [];
  let buffer = '';

  const flushBuffer = () => {
    if (!buffer) return;
    output.push(...extractPaperRefsFromText(buffer));
    buffer = '';
  };

  /** @param {any} node */
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (TAG_SKIP_BLOCK_NODE_TYPES.has(node.type)) {
      flushBuffer();
      return;
    }
    if (node.type === 'noteAnchorLink') {
      buffer += '\uFFFC';
      return;
    }
    if (node.type === 'paperReference') {
      const paperId = normalizeNotePaperId(node.attrs?.paperId || node.attrs?.id);
      if (paperId) output.push(paperId);
      buffer += '\uFFFC';
      return;
    }
    if (node.type === 'hardBreak') {
      buffer += '\n';
      return;
    }
    if (typeof node.text === 'string') {
      const hasCodeMark = Array.isArray(node.marks)
        && node.marks.some((/** @type {any} */ mark) => mark && mark.type === 'code');
      buffer += hasCodeMark ? '\uFFFC' : node.text;
      return;
    }

    const isBlock = TAG_BLOCK_NODE_TYPES.has(node.type);
    if (isBlock) flushBuffer();
    if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
    } else if (!isBlock) {
      buffer += '\uFFFC';
    }
    if (isBlock) flushBuffer();
  };

  visit(value);
  flushBuffer();
  return output;
}

function countWords(text) {
  const normalized = cleanString(text);
  if (!normalized) return 0;
  const latinWords = normalized.match(/[A-Za-z0-9_]+/g)?.length ?? 0;
  const cjkChars = normalized.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  return latinWords + cjkChars;
}

function normalizeContentJson(value, fallback) {
  if (value === undefined) return fallback ?? null;
  if (value === null) return null;
  return typeof value === 'object' ? value : fallback ?? null;
}

function extractWikiLinkIds(value, output = []) {
  if (!value || typeof value !== 'object') return output;
  if (TAG_SKIP_BLOCK_NODE_TYPES.has(value.type)) return output;
  if (value.type === 'wikiLink') {
    const noteId = cleanString(value.attrs?.noteId || value.attrs?.id);
    if (noteId && !output.includes(noteId)) output.push(noteId);
  }
  for (const child of Array.isArray(value.content) ? value.content : []) {
    extractWikiLinkIds(child, output);
  }
  return output;
}

/**
 * 提取结构化正文中的 paperReference 节点所引用的规范 paperId。
 * @param {any} value
 * @param {string[]} [output]
 * @returns {string[]}
 */
function extractPaperReferenceIds(value, output = []) {
  if (!value || typeof value !== 'object') return output;
  if (TAG_SKIP_BLOCK_NODE_TYPES.has(value.type)) return output;
  if (value.type === 'paperReference') {
    const paperId = normalizeNotePaperId(value.attrs?.paperId || value.attrs?.id);
    if (paperId && !output.includes(paperId)) output.push(paperId);
  }
  for (const child of Array.isArray(value.content) ? value.content : []) {
    extractPaperReferenceIds(child, output);
  }
  return output;
}

/**
 * ADR-0002 摘录锚点不可变守卫：强制把 contentJson 内 noteAnchorBlock 的原文快照、
 * 来源标题等受保护字段归一为权威 anchors[] 中的规范值，防止 MCP 或版本回滚篡改原文证据。
 * @param {any} contentJson
 * @param {Array<Record<string, any>>} anchors
 * @returns {any}
 */
function enforceCanonicalAnchorNodes(contentJson, anchors) {
  if (!contentJson || typeof contentJson !== 'object') return contentJson;
  const anchorsById = new Map();
  for (const anchor of Array.isArray(anchors) ? anchors : []) {
    const anchorId = cleanString(anchor?.id);
    if (anchorId) anchorsById.set(anchorId, anchor);
  }
  if (anchorsById.size === 0) return contentJson;

  /** @param {any} node */
  const cloneAndNormalize = (node) => {
    if (!node || typeof node !== 'object') return node;
    if (node.type === 'noteAnchorBlock') {
      const anchorId = cleanString(node.attrs?.anchorId);
      const canonical = anchorId ? anchorsById.get(anchorId) : null;
      if (!canonical) return node;
      const canonicalExcerpt = typeof canonical.excerpt === 'string' ? canonical.excerpt : '';
      const nextAttrs = {
        ...(node.attrs && typeof node.attrs === 'object' ? node.attrs : {}),
        anchorId: canonical.id,
        excerpt: canonicalExcerpt,
        ...(cleanString(canonical.sourceTitle) ? { sourceTitle: cleanString(canonical.sourceTitle) } : {}),
        ...(cleanString(canonical.label) ? { label: cleanString(canonical.label) } : {}),
      };
      /** @type {Record<string, any>} */
      const nextNode = { ...node, attrs: nextAttrs };
      if (Array.isArray(node.content)) {
        const nestedText = textFromJsonContent({ type: 'doc', content: node.content });
        if (nestedText !== cleanString(canonicalExcerpt)) {
          nextNode.content = [
            {
              type: 'paragraph',
              content: canonicalExcerpt ? [{ type: 'text', text: canonicalExcerpt }] : [],
            },
          ];
        }
      }
      return nextNode;
    }
    if (Array.isArray(node.content)) {
      return {
        ...node,
        content: node.content.map(cloneAndNormalize),
      };
    }
    return node;
  };

  return cloneAndNormalize(contentJson);
}

/** 结构化正文中的锚点 id：锚点块与锚点行内链接都算，供写入时校验不丢锚点。 */
function extractNoteAnchorIds(value, output = new Set()) {
  if (!value || typeof value !== 'object') return output;
  if (value.type === 'noteAnchorBlock' || value.type === 'noteAnchorLink') {
    const anchorId = cleanString(value.attrs?.anchorId);
    if (anchorId) output.add(anchorId);
  }
  for (const child of Array.isArray(value.content) ? value.content : []) {
    extractNoteAnchorIds(child, output);
  }
  return output;
}

function noteTargetError(code, message, details) {
  // Electron IPC 只保留 message，error.code 会丢失；把稳定码写进 message 前缀，
  // 渲染层才能在真实 IPC 拒绝里映射 PAPER_NOT_FOUND / FOLDER_NOT_FOUND。
  /** @type {Error & { code?: string; details?: any }} */
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  error.details = details;
  return error;
}

/**
 * 笔记目标校验：folder 必须存在于同一 notes 库；paper 是否存在由调用方注入
 * （MCP 使用文库只读连接），这样 noteStore 不依赖文库路径，桌面写路径行为不变。
 * 事务内执行，校验失败会整体回滚，不留下绑定到不可见目标的笔记。
 * @param {any} db
 * @param {Record<string, any>} [targets]
 */
function assertNoteTargets(db, { paperId, linkedPaperId, folderId, assertPaperExists } = {}) {
  const validatePaper = (candidate) => {
    const targetPaperId = cleanString(candidate);
    if (
      targetPaperId
      && targetPaperId !== GLOBAL_NOTES_PAPER_ID
      && typeof assertPaperExists === 'function'
    ) {
      const canonical = canonicalPaperId(targetPaperId);
      const exists = assertPaperExists(targetPaperId)
        || Boolean(canonical && canonical !== targetPaperId && assertPaperExists(canonical));
      if (!exists) {
        throw noteTargetError('PAPER_NOT_FOUND', `Paper does not exist: ${targetPaperId}`, { paperId: targetPaperId });
      }
    }
  };

  validatePaper(paperId);
  // linkedPaperId 是笔记指向的文库条目，变化时与 paperId 同等校验。
  validatePaper(linkedPaperId);

  const targetFolderId = cleanString(folderId);
  if (targetFolderId) {
    const folder = db.prepare('SELECT id FROM note_folders WHERE id = ?').get(targetFolderId);
    if (!folder) {
      throw noteTargetError('FOLDER_NOT_FOUND', `Folder does not exist: ${targetFolderId}`, { folderId: targetFolderId });
    }
  }
}

function hasDefinedOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined;
}

function normalizeNoteInput(input, existing = null) {
  const timestamp = now();
  const hasJsonPatch = hasDefinedOwn(input, 'contentJson');
  const hasHtmlPatch = hasDefinedOwn(input, 'contentHtml');
  const hasContentStringPatch = hasDefinedOwn(input, 'content') && typeof input.content === 'string';
  const hasContentTextPatch = hasDefinedOwn(input, 'contentText');
  const hasContentPatch = Boolean(existing) && (hasJsonPatch || hasHtmlPatch || hasContentStringPatch);
  const hasAnyBodyChange = !existing || hasContentPatch || hasContentTextPatch;

  const contentJson = hasJsonPatch
    ? structuredClone(normalizeContentJson(input.contentJson, null))
    : hasContentPatch || (Boolean(existing) && hasContentTextPatch)
      ? null
      : normalizeContentJson(undefined, existing?.contentJson);
  const contentHtml = hasHtmlPatch
    ? cleanString(input.contentHtml) || null
    : hasContentPatch || (Boolean(existing) && hasContentTextPatch)
      ? null
      : existing?.contentHtml ?? null;

  // 局部更新正文（只传 contentJson / contentHtml / content 中的一项或多项）时，
  // 必须仅从本轮新传入的正文字段重算纯文本，避免回退到 existing 旧字段。
  let fallbackContentText;
  if (hasContentPatch) {
    fallbackContentText =
      (hasJsonPatch ? textFromJsonContent(contentJson) : '') ||
      (hasHtmlPatch ? stripHtml(contentHtml) : '') ||
      (hasContentStringPatch ? input.content : '');
  } else {
    fallbackContentText =
      textFromJsonContent(contentJson) ||
      stripHtml(contentHtml) ||
      (typeof input?.content === 'string' ? input.content : existing?.content ?? '');
  }

  let contentText;
  if (hasContentTextPatch) {
    contentText = hasContentPatch || !existing
      ? (cleanString(input.contentText) || fallbackContentText)
      : cleanString(input.contentText);
  } else if (hasContentPatch) {
    contentText = fallbackContentText;
  } else {
    contentText = existing?.contentText ?? fallbackContentText;
  }

  const content =
    typeof input?.content === 'string'
      ? input.content
      : hasContentPatch || hasContentTextPatch
        ? contentText
        : typeof existing?.content === 'string'
          ? existing.content
          : contentText;
  const linkedPaperId =
    input?.linkedPaperId === undefined
      ? (normalizeNotePaperId(existing?.linkedPaperId) || null)
      : (normalizeNotePaperId(input.linkedPaperId) || null);
  const paperId =
    normalizeNotePaperId(input?.paperId ?? existing?.paperId) ||
    linkedPaperId ||
    GLOBAL_NOTES_PAPER_ID;
  const type = normalizeNoteType(input?.type ?? existing?.type);
  const pageKind = input?.pageKind === undefined
    ? normalizePageKind(existing?.pageKind)
    : normalizePageKind(input.pageKind);
  // 空标题保持空串：界面按当前语言显示「未命名笔记 / Untitled note」，
  // noteHealth 也把空标题判为 untitled；不再把英文哨兵写进数据层。
  const title = cleanString(input?.title ?? existing?.title) || '';
  const pdfLocation = input?.pdfLocation === undefined
    ? existing?.pdfLocation ?? null
    : normalizePdfLocation(input.pdfLocation);
  const anchors = input?.anchors === undefined
    ? existing?.anchors ?? []
    : normalizeAnchors(input.anchors);
  const hasExplicitTags = input?.tags !== undefined && input?.tags !== null;
  const extractedTags = extractInlineTags(contentJson, contentText);
  let explicitTags;
  if (hasExplicitTags) {
    explicitTags = normalizeTags(input.tags);
  } else if (hasAnyBodyChange && existing) {
    // 正文变化且未显式传 tags 时，剥离仅来自旧正文的内联 #tag，保留显式元数据标签。
    const oldInlineTagSet = new Set(
      extractInlineTags(existing.contentJson, existing.contentText, existing.content)
        .map((tag) => tag.toLowerCase()),
    );
    explicitTags = normalizeTags(existing.tags).filter(
      (tag) => !oldInlineTagSet.has(tag.toLowerCase()),
    );
  } else {
    explicitTags = normalizeTags(existing?.tags);
  }
  const extractedWikiTitles = contentJson
    ? extractWikiTitlesFromJsonContent(contentJson)
    : extractWikiTitlesFromPlainText(contentText);
  const linkedNoteTitles = normalizeStringList([
    ...normalizeStringList(input?.linkedNoteTitles),
    ...extractedWikiTitles,
  ].map(wikiTarget));
  const hasExplicitLinkedPaperIds = input?.linkedPaperIds !== undefined && input?.linkedPaperIds !== null;
  const baseLinkedPaperIds = hasExplicitLinkedPaperIds
    ? normalizeStringList(input.linkedPaperIds)
    : hasAnyBodyChange
      ? []
      : normalizeStringList(existing?.linkedPaperIds);
  const extractedPaperRefs = contentJson
    ? extractPaperRefsFromJsonContent(contentJson)
    : extractPaperRefsFromPlainText(contentText);
  const linkedPaperIds = normalizeStringList([
    ...baseLinkedPaperIds.map(normalizeNotePaperId),
    ...extractPaperReferenceIds(contentJson),
    ...extractedPaperRefs.map(normalizeNotePaperId),
  ]);
  const hasExplicitLinkedNoteIds = input?.linkedNoteIds !== undefined && input?.linkedNoteIds !== null;
  const baseLinkedNoteIds = hasExplicitLinkedNoteIds
    ? normalizeStringList(input.linkedNoteIds)
    : hasAnyBodyChange
      ? []
      : normalizeStringList(existing?.linkedNoteIds);
  const linkedNoteIds = normalizeStringList([
    ...baseLinkedNoteIds,
    ...extractWikiLinkIds(contentJson),
  ]);
  const hasExplicitExcerpt = hasDefinedOwn(input, 'excerpt');
  const excerpt = hasExplicitExcerpt
    ? cleanString(input.excerpt) || null
    : hasAnyBodyChange
      ? (contentText ? contentText.slice(0, 200) : null)
      : existing?.excerpt ?? (contentText ? contentText.slice(0, 200) : null);
  const hasExplicitWordCount =
    hasDefinedOwn(input, 'wordCount')
    && input.wordCount !== null
    && input.wordCount !== ''
    && Number.isFinite(Number(input.wordCount))
    && Number.isSafeInteger(Math.trunc(Number(input.wordCount)));
  const wordCount = hasExplicitWordCount
    ? Math.max(0, Math.trunc(Number(input.wordCount)))
    : hasAnyBodyChange
      ? countWords(contentText)
      : Number.isSafeInteger(Math.trunc(Number(existing?.wordCount)))
        ? Math.max(0, Math.trunc(Number(existing.wordCount)))
        : countWords(contentText);

  return {
    id: cleanString(input?.id ?? existing?.id) || id('note'),
    paperId,
    type,
    pageKind,
    title,
    content,
    contentJson,
    contentHtml,
    contentText,
    excerpt,
    pdfLocation,
    anchors,
    aiChatId:
      input?.aiChatId === undefined
        ? existing?.aiChatId ?? null
        : cleanString(input.aiChatId) || null,
    aiChatMessageIds: normalizeStringList(input?.aiChatMessageIds ?? existing?.aiChatMessageIds),
    linkedPaperId,
    folderId:
      input?.folderId === undefined
        ? existing?.folderId ?? null
        : cleanString(input.folderId) || null,
    tags: normalizeTags([...explicitTags, ...extractedTags]),
    color: cleanString(input?.color ?? existing?.color) || '#fef3c7',
    createdAt: Number(existing?.createdAt) || Math.trunc(Number(input?.createdAt)) || timestamp,
    updatedAt: Math.max(timestamp, (Number(existing?.updatedAt) || 0) + 1),
    deletedAt:
      input?.deletedAt === undefined
        ? existing?.deletedAt ?? null
        : normalizeTimestamp(input.deletedAt),
    wordCount,
    isFavorite: normalizeBoolean(input?.isFavorite, existing?.isFavorite),
    isPinned: normalizeBoolean(input?.isPinned, existing?.isPinned),
    linkedNoteIds,
    linkedNoteTitles,
    linkedPaperIds,
  };
}

function rowToNote(row, tags = [], linkedNoteIds = [], linkedPaperIds = [], backlinks = []) {
  if (!row) return null;

  const pdfLocation = row.pdf_page_number
    ? {
        pageNumber: Number(row.pdf_page_number),
        ...(row.pdf_attachment_id != null ? { attachmentId: row.pdf_attachment_id } : {}),
        ...(row.pdf_content_hash != null ? { contentHash: row.pdf_content_hash } : {}),
        ...(row.pdf_source_revision != null ? { sourceRevision: row.pdf_source_revision } : {}),
        boundingRect: parseJson(row.pdf_bounding_rect, undefined),
        bbox: parseJson(row.pdf_bbox, undefined),
        bboxCoordinateSystem: row.pdf_bbox_coordinate_system || undefined,
        bboxPageSize: parseJson(row.pdf_bbox_page_size, undefined),
        highlightColor: row.highlight_color || undefined,
      }
    : undefined;

  return {
    id: row.id,
    paperId: row.paper_id,
    type: row.type,
    pageKind: row.page_kind ?? null,
    title: row.title,
    content: row.content,
    contentJson: parseJson(row.content_json, null),
    contentHtml: row.content_html ?? null,
    contentText: row.content_text ?? null,
    excerpt: row.excerpt ?? undefined,
    pdfLocation,
    anchors: parseJson(row.anchors, []),
    aiChatId: row.ai_chat_id ?? undefined,
    aiChatMessageIds: parseJson(row.ai_chat_message_ids, []),
    linkedPaperId: row.linked_paper_id ?? null,
    folderId: row.folder_id ?? null,
    tags,
    color: row.color,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
    wordCount: Number(row.word_count) || 0,
    isFavorite: Boolean(row.is_favorite),
    isPinned: Boolean(row.is_pinned),
    linkedNoteIds,
    linkedPaperIds,
    backlinks,
  };
}

function relatedRowsByNoteId(db, table, keyColumn, noteIds) {
  const output = new Map(noteIds.map((noteId) => [noteId, []]));
  if (noteIds.length === 0) return output;

  const placeholders = noteIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT note_id, ${keyColumn} AS value
    FROM ${table}
    WHERE note_id IN (${placeholders})
    ORDER BY value
  `).all(...noteIds);

  for (const row of rows) {
    output.get(row.note_id)?.push(row.value);
  }

  return output;
}

function linkRowsBySourceId(db, noteIds) {
  const output = new Map(noteIds.map((noteId) => [noteId, []]));
  if (noteIds.length === 0) return output;

  const placeholders = noteIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT link.source_note_id, link.target_note_id
    FROM note_links AS link
    INNER JOIN notes AS target ON target.id = link.target_note_id
    WHERE link.source_note_id IN (${placeholders})
      AND target.deleted_at IS NULL
    ORDER BY link.target_note_id
  `).all(...noteIds);

  for (const row of rows) {
    output.get(row.source_note_id)?.push(row.target_note_id);
  }

  return output;
}

function backlinkRowsByTargetId(db, noteIds) {
  const output = new Map(noteIds.map((noteId) => [noteId, []]));
  if (noteIds.length === 0) return output;

  const placeholders = noteIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT
      link.target_note_id,
      link.source_note_id,
      COALESCE(link.link_text, source.title) AS link_text,
      COALESCE(link.created_at, source.created_at) AS created_at,
      source.title AS source_title,
      source.excerpt AS source_excerpt,
      source.updated_at AS source_updated_at
    FROM note_links AS link
    INNER JOIN notes AS source ON source.id = link.source_note_id
    INNER JOIN notes AS target ON target.id = link.target_note_id
    WHERE link.target_note_id IN (${placeholders})
      AND source.deleted_at IS NULL
      AND target.deleted_at IS NULL
    ORDER BY source.updated_at DESC
  `).all(...noteIds);

  for (const row of rows) {
    output.get(row.target_note_id)?.push({
      sourceNoteId: row.source_note_id,
      targetNoteId: row.target_note_id,
      linkText: row.link_text,
      sourceTitle: row.source_title,
      sourceExcerpt: row.source_excerpt,
      sourceUpdatedAt: Number(row.source_updated_at) || 0,
      createdAt: Number(row.created_at) || 0,
    });
  }

  return output;
}

function hydrateNotes(db, rows) {
  const noteIds = rows.map((row) => row.id);
  const tagMap = relatedRowsByNoteId(db, 'note_tags', 'tag', noteIds);
  const paperLinkMap = relatedRowsByNoteId(db, 'note_paper_links', 'paper_id', noteIds);
  const noteLinkMap = linkRowsBySourceId(db, noteIds);
  const backlinkMap = backlinkRowsByTargetId(db, noteIds);

  return rows.map((row) =>
    rowToNote(
      row,
      tagMap.get(row.id) ?? [],
      noteLinkMap.get(row.id) ?? [],
      paperLinkMap.get(row.id) ?? [],
      backlinkMap.get(row.id) ?? [],
    ),
  );
}

function findNoteIdByTitle(db, title) {
  const normalized = cleanString(title);
  if (!normalized) return null;

  const row = db.prepare(`
    SELECT id
    FROM notes
    WHERE deleted_at IS NULL AND lower(title) = lower(?)
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(normalized);

  return row?.id ?? null;
}

function resolveNoteLinks(db, note) {
  const links = new Map();

  for (const targetNoteId of note.linkedNoteIds) {
    if (!targetNoteId || targetNoteId === note.id) continue;
    const target = db.prepare(
      'SELECT id, title FROM notes WHERE id = ? AND deleted_at IS NULL',
    ).get(targetNoteId);
    if (target) links.set(target.id, target.title);
  }

  for (const title of note.linkedNoteTitles ?? []) {
    const targetNoteId = findNoteIdByTitle(db, title);
    if (!targetNoteId || targetNoteId === note.id) continue;
    links.set(targetNoteId, title);
  }

  return Array.from(links.entries()).map(([targetNoteId, linkText]) => ({
    targetNoteId,
    linkText,
  }));
}

function ftsTableExists(db) {
  try {
    const row = db.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table' AND name = 'notes_fts'
      LIMIT 1
    `).get();
    return Boolean(row);
  } catch {
    return false;
  }
}

function deleteFtsRow(db, noteId) {
  if (!ftsTableExists(db)) return;
  try {
    db.prepare('DELETE FROM notes_fts WHERE note_id = ?').run(noteId);
  } catch {}
}

function syncFtsRow(db, note) {
  if (!ftsTableExists(db)) return;
  try {
    deleteFtsRow(db, note.id);
    if (!note.deletedAt) {
      db.prepare(`
        INSERT INTO notes_fts (note_id, title, content_text, excerpt)
        VALUES (?, ?, ?, ?)
      `).run(note.id, note.title, note.contentText || note.content || '', note.excerpt || '');
    }
  } catch {}
}

function saveRelations(db, note) {
  db.prepare('DELETE FROM note_tags WHERE note_id = ?').run(note.id);
  db.prepare('DELETE FROM note_links WHERE source_note_id = ?').run(note.id);
  db.prepare('DELETE FROM note_paper_links WHERE note_id = ?').run(note.id);

  const timestamp = note.updatedAt || now();
  const insertTag = db.prepare(
    'INSERT OR IGNORE INTO note_tags (note_id, tag, created_at) VALUES (?, ?, ?)',
  );
  const insertNoteLink = db.prepare(`
    INSERT OR IGNORE INTO note_links (source_note_id, target_note_id, link_text, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const insertPaperLink = db.prepare(
    'INSERT OR IGNORE INTO note_paper_links (note_id, paper_id) VALUES (?, ?)',
  );

  for (const tag of note.tags) insertTag.run(note.id, tag, timestamp);
  for (const link of resolveNoteLinks(db, note)) {
    insertNoteLink.run(note.id, link.targetNoteId, link.linkText, timestamp);
  }
  for (const paperId of note.linkedPaperIds.filter((linkedId) => !isSamePaperId(linkedId, note.paperId))) {
    insertPaperLink.run(note.id, paperId);
  }
}

function upsertNote(db, note) {
  resolveWikiNodes(db, note.contentJson);
  db.prepare(`
    INSERT INTO notes (
      id,
      paper_id,
      type,
      page_kind,
      title,
      content,
      content_json,
      content_html,
      content_text,
      excerpt,
      anchors,
      linked_paper_id,
      folder_id,
      pdf_page_number,
      pdf_attachment_id,
      pdf_content_hash,
      pdf_source_revision,
      pdf_bounding_rect,
      pdf_bbox,
      pdf_bbox_coordinate_system,
      pdf_bbox_page_size,
      highlight_color,
      ai_chat_id,
      ai_chat_message_ids,
      color,
      created_at,
      updated_at,
      deleted_at,
      word_count,
      is_favorite,
      is_pinned
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      paper_id = excluded.paper_id,
      type = excluded.type,
      page_kind = excluded.page_kind,
      title = excluded.title,
      content = excluded.content,
      content_json = excluded.content_json,
      content_html = excluded.content_html,
      content_text = excluded.content_text,
      excerpt = excluded.excerpt,
      anchors = excluded.anchors,
      linked_paper_id = excluded.linked_paper_id,
      folder_id = excluded.folder_id,
      pdf_page_number = excluded.pdf_page_number,
      pdf_attachment_id = excluded.pdf_attachment_id,
      pdf_content_hash = excluded.pdf_content_hash,
      pdf_source_revision = excluded.pdf_source_revision,
      pdf_bounding_rect = excluded.pdf_bounding_rect,
      pdf_bbox = excluded.pdf_bbox,
      pdf_bbox_coordinate_system = excluded.pdf_bbox_coordinate_system,
      pdf_bbox_page_size = excluded.pdf_bbox_page_size,
      highlight_color = excluded.highlight_color,
      ai_chat_id = excluded.ai_chat_id,
      ai_chat_message_ids = excluded.ai_chat_message_ids,
      color = excluded.color,
      updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at,
      word_count = excluded.word_count,
      is_favorite = excluded.is_favorite,
      is_pinned = excluded.is_pinned
  `).run(
    note.id,
    note.paperId,
    note.type,
    note.pageKind,
    note.title,
    note.content,
    toJson(note.contentJson),
    note.contentHtml,
    note.contentText,
    note.excerpt,
    toJson(note.anchors),
    note.linkedPaperId,
    note.folderId,
    note.pdfLocation?.pageNumber ?? null,
    note.pdfLocation?.attachmentId ?? null,
    note.pdfLocation?.contentHash ?? null,
    note.pdfLocation?.sourceRevision ?? null,
    toJson(note.pdfLocation?.boundingRect),
    toJson(note.pdfLocation?.bbox),
    note.pdfLocation?.bboxCoordinateSystem ?? null,
    toJson(note.pdfLocation?.bboxPageSize),
    note.pdfLocation?.highlightColor ?? null,
    note.aiChatId,
    toJson(note.aiChatMessageIds),
    note.color,
    note.createdAt,
    note.updatedAt,
    note.deletedAt,
    note.wordCount,
    note.isFavorite ? 1 : 0,
    note.isPinned ? 1 : 0,
  );
  saveRelations(db, note);
  syncFtsRow(db, note);
}

function getNoteById(db, noteId, options = {}) {
  const idValue = cleanString(noteId);
  if (!idValue) return null;

  const row = db.prepare(`
    SELECT *
    FROM notes
    WHERE id = ?
      ${options.includeDeleted ? '' : 'AND deleted_at IS NULL'}
  `).get(idValue);
  return hydrateNotes(db, row ? [row] : [])[0] ?? null;
}

function noteConflictError(message) {
  /** @type {Error & { code?: string; details?: any }} */
  const error = new Error(`NOTE_CONFLICT: ${message}`);
  error.code = 'NOTE_CONFLICT';
  error.details = { retry: 're-read' };
  return error;
}

function rowToFolder(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    parentId: row.parent_id ?? null,
    sortOrder: Number(row.sort_order) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function rowToRevision(row) {
  if (!row) return null;
  return {
    id: row.id,
    noteId: row.note_id,
    title: row.title ?? '',
    contentJson: parseJson(row.content_json, null),
    contentText: row.content_text ?? '',
    reason: row.reason || 'checkpoint',
    createdAt: Number(row.created_at) || 0,
  };
}

function insertNoteRevision(db, note, reason = 'checkpoint') {
  if (!note || !note.id) return null;
  const latest = db.prepare(`
    SELECT created_at
    FROM note_revisions
    WHERE note_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get(note.id);
  const createdAt = Math.max(now(), (Number(latest?.created_at) || 0) + 1);
  const revisionId = id('note-rev');
  const title = cleanString(note.title);
  const contentJsonStr = toJson(note.contentJson);
  const contentText = String(note.contentText ?? note.content ?? '');
  const cleanReason = cleanString(reason) || 'checkpoint';

  db.prepare(`
    INSERT INTO note_revisions (id, note_id, title, content_json, content_text, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(revisionId, note.id, title, contentJsonStr, contentText, cleanReason, createdAt);

  db.prepare(`
    DELETE FROM note_revisions
    WHERE note_id = ?
      AND id NOT IN (
        SELECT id
        FROM note_revisions
        WHERE note_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      )
  `).run(note.id, note.id, MAX_REVISIONS_PER_NOTE);

  return rowToRevision(db.prepare('SELECT * FROM note_revisions WHERE id = ?').get(revisionId));
}

function shouldAutoCheckpoint(db, existing, next) {
  if (!existing || !next) return false;
  const prevTitle = cleanString(existing.title);
  const nextTitle = cleanString(next.title);
  const prevText = String(existing.contentText ?? existing.content ?? '');
  const nextText = String(next.contentText ?? next.content ?? '');
  const prevJson = toJson(existing.contentJson);
  const nextJson = toJson(next.contentJson);
  if (prevTitle === nextTitle && prevText === nextText && prevJson === nextJson) {
    return false;
  }

  const latest = db.prepare(`
    SELECT title, content_json, content_text, created_at
    FROM note_revisions
    WHERE note_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get(existing.id);

  if (!latest) return true;
  if (
    cleanString(latest.title) === prevTitle
    && String(latest.content_text ?? '') === prevText
    && (latest.content_json ?? null) === prevJson
  ) {
    return false;
  }

  const elapsed = now() - (Number(latest.created_at) || 0);
  const charDelta = Math.abs(nextText.length - prevText.length);
  return prevTitle !== nextTitle
    || charDelta >= CHECKPOINT_MIN_CHAR_DELTA
    || elapsed >= CHECKPOINT_MIN_INTERVAL_MS;
}

// MCP 只读路径复用这两个查询：它们不建库、不迁移，表缺失时按空结果处理。
function queryNoteTags(db, request = {}) {
  if (getTableColumns(db, 'note_tags').size === 0) return [];
  const paperId = cleanString(request.paperId);
  const args = [];
  const hasDeletedAt = getTableColumns(db, 'notes').has('deleted_at');
  const where = [hasDeletedAt ? 'notes.deleted_at IS NULL' : '1 = 1'];

  if (paperId) {
    const candidates = paperIdCandidates(paperId);
    if (candidates.length > 0) {
      where.push(`notes.paper_id IN (${candidates.map(() => '?').join(', ')})`);
      args.push(...candidates);
    } else {
      where.push('0');
    }
  }

  return db.prepare(`
    SELECT note_tags.tag AS tag, COUNT(*) AS count
    FROM note_tags
    INNER JOIN notes ON notes.id = note_tags.note_id
    WHERE ${where.join(' AND ')}
    GROUP BY note_tags.tag
    ORDER BY count DESC, lower(note_tags.tag) ASC
  `).all(...args).map((row) => ({
    tag: row.tag,
    count: Number(row.count) || 0,
  }));
}

function queryNoteFolders(db) {
  if (getTableColumns(db, 'note_folders').size === 0) return [];
  return db.prepare(`
    SELECT id, name, parent_id, sort_order, created_at, updated_at
    FROM note_folders
    ORDER BY sort_order ASC, created_at ASC
  `).all().map(rowToFolder);
}

function getFolderDescendantIds(db, folderId) {
  const ids = [];
  const stack = [folderId];
  while (stack.length > 0) {
    const current = stack.pop();
    const rows = db.prepare('SELECT id FROM note_folders WHERE parent_id = ?').all(current);
    for (const row of rows) {
      ids.push(row.id);
      stack.push(row.id);
    }
  }
  return ids;
}

/** @param {string} title */
function mentionPattern(title) {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = '[\\p{L}\\p{M}\\p{N}_]';
  const cjk = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]';
  const boundary = new RegExp(`^(?!${cjk})${word}$`, 'u');
  const chars = Array.from(title);
  const left = boundary.test(chars[0]) ? `(?<!${word})|(?<=${cjk})` : '';
  const right = boundary.test(chars[chars.length - 1]) ? `(?!${word})|(?=${cjk})` : '';
  return new RegExp(`(?:${left})${escaped}(?:${right})`, 'iu');
}

function findMention(node, pattern, indices = []) {
  if (!node || TAG_SKIP_BLOCK_NODE_TYPES.has(node.type) ||
      ['wikiLink', 'noteAnchorLink', 'paperReference'].includes(node.type)) return null;
  if (node.type === 'text' && !node.marks?.some((mark) => ['code', 'link'].includes(mark.type))) {
    // Mask syntax without changing UTF-16 offsets used for the subsequent edit.
    const text = node.text || '';
    const prose = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/\S+|@[\w:-]+/g,
      (token) => '\uFFFC'.repeat(token.length));
    const match = pattern.exec(prose);
    if (match) {
      const offset = match.index;
      return {
        indices, offset, matched: match[0], nodeCount: 1,
        snippet: text.slice(Math.max(0, offset - 36), offset + match[0].length + 48),
      };
    }
  }
  if (Array.isArray(node.content)) {
    // Adjacent marks can split a word across several text nodes. Match the entire run
    // before mapping the exact affected span back to its first and last node.
    const isProse = (child) => child?.type === 'text' &&
      !child.marks?.some((mark) => mark.type === 'code' || mark.type === 'link');
    for (let index = 0; index < node.content.length;) {
      if (!isProse(node.content[index])) {
        const hit = findMention(node.content[index], pattern, [...indices, index]);
        if (hit) return hit;
        index++;
        continue;
      }
      const start = index;
      let text = '';
      while (isProse(node.content[index])) {
        text += node.content[index].text;
        index++;
      }
      const hit = findMention({ type: 'text', text }, pattern);
      if (!hit) continue;
      let first = start;
      while (first < index - 1 && hit.offset >= node.content[first].text.length) {
        hit.offset -= node.content[first].text.length;
        first++;
      }
      let length = node.content[first].text.length;
      while (first + hit.nodeCount < index && length < hit.offset + hit.matched.length) {
        length += node.content[first + hit.nodeCount].text.length;
        hit.nodeCount++;
      }
      return { ...hit, indices: [...indices, first] };
    }
  }
  return null;
}

function createNoteStore(appPaths) {
  if (!appPaths?.notesDatabasePath) {
    throw new Error('notesDatabasePath is required');
  }

  let db = openDatabase(appPaths.notesDatabasePath);
  let onMutation = null;
  const notifyMutation = (note) => {
    try { onMutation?.(note); } catch { /* Indexing must never make a committed save fail. */ }
  };

  function buildNoteListFilter(request = {}) {
    const paperId = cleanString(request.paperId);
    const linkedPaperId = cleanString(request.linkedPaperId);
    const type = cleanString(request.type);
    const pageKind = normalizePageKind(request.pageKind);
    const tag = cleanString(request.tag).replace(/^#/, '');
    const search = cleanString(request.search).toLowerCase();
    const includeDeleted = request.includeDeleted === true;
    const where = [];
    const args = [];

    if (!includeDeleted) {
      where.push('deleted_at IS NULL');
    }
    if (paperId) {
      const candidates = paperIdCandidates(paperId);
      if (candidates.length > 0) {
        where.push(`paper_id IN (${candidates.map(() => '?').join(', ')})`);
        args.push(...candidates);
      } else {
        where.push('0');
      }
    }
    if (linkedPaperId) {
      const candidates = paperIdCandidates(linkedPaperId);
      if (candidates.length > 0) {
        where.push(`linked_paper_id IN (${candidates.map(() => '?').join(', ')})`);
        args.push(...candidates);
      } else {
        where.push('0');
      }
    }
    if (NOTE_TYPES.has(type)) {
      where.push('type = ?');
      args.push(type);
    }
    if (pageKind) {
      where.push('page_kind = ?');
      args.push(pageKind);
    }
    if (tag) {
      where.push('id IN (SELECT note_id FROM note_tags WHERE lower(tag) = lower(?))');
      args.push(tag);
    }
    if (search) {
      where.push("(lower(title) LIKE ? OR lower(content) LIKE ? OR lower(COALESCE(content_text, '')) LIKE ? OR lower(COALESCE(excerpt, '')) LIKE ?)");
      const pattern = `%${search}%`;
      args.push(pattern, pattern, pattern, pattern);
    }

    return {
      whereSql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
      args,
    };
  }

  function listNotes(request = {}) {
    const limit = Math.max(1, Math.min(5000, Math.trunc(Number(request.limit)) || 500));
    const { whereSql, args } = buildNoteListFilter(request);
    const rows = db.prepare(`
      SELECT *
      FROM notes
      ${whereSql}
      ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id ASC
      LIMIT ?
    `).all(...args, limit);

    return hydrateNotes(db, rows);
  }

  /**
   * 全量列表：不套 500/5000 上限。仅给 vault 同步这类必须看到每一条笔记的内部流程使用；
   * 渲染层列表仍走 listNotes 的分页/上限语义。
   */
  function listAllNotes(request = {}) {
    const { whereSql, args } = buildNoteListFilter(request);
    const rows = db.prepare(`
      SELECT *
      FROM notes
      ${whereSql}
      ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id ASC
    `).all(...args);

    return hydrateNotes(db, rows);
  }

  function listTags(request = {}) {
    return queryNoteTags(db, request);
  }

  function createNote(request) {
    const saved = withTransaction(db, () => {
      const note = normalizeNoteInput(request);
      assertNoteTargets(db, {
        paperId: note.paperId,
        linkedPaperId: note.linkedPaperId,
        folderId: note.folderId,
        assertPaperExists: request?.assertPaperExists,
      });
      upsertNote(db, note);
      return getNoteById(db, note.id);
    });
    notifyMutation(saved);
    return saved;
  }

  function updateNote(request) {
    const noteId = cleanString(request?.id);
    if (!noteId) throw new Error('note id is required');

    const saved = withTransaction(db, () => {
      const existing = getNoteById(db, noteId, { includeDeleted: true });
      if (!existing) throw new Error(`Note does not exist: ${noteId}`);
      if (request.expectedUpdatedAt !== undefined &&
        (existing.deletedAt || existing.updatedAt !== request.expectedUpdatedAt)) {
        throw noteConflictError('笔记已被其他操作修改，请刷新或确认后重试。');
      }
      if (existing.deletedAt) {
        throw noteTargetError('NOTE_DELETED', `Note is in trash and cannot be updated: ${noteId}`, { noteId });
      }

      // 只在显式移动文件夹时校验：历史笔记可能已绑定被删除的 folder，不应阻塞其他字段更新。
      if (request?.patch && Object.prototype.hasOwnProperty.call(request.patch, 'folderId')) {
        assertNoteTargets(db, { folderId: request.patch.folderId });
      }

      const patch = request?.patch && typeof request.patch === 'object' ? request.patch : {};
      const note = normalizeNoteInput({ ...patch, id: noteId }, existing);

      // paperId / linkedPaperId 显式变化时在事务内校验目标文献存在，失败整体回滚。
      if (request?.patch && (
        Object.prototype.hasOwnProperty.call(request.patch, 'paperId')
        || Object.prototype.hasOwnProperty.call(request.patch, 'linkedPaperId')
      )) {
        assertNoteTargets(db, {
          paperId: note.paperId,
          linkedPaperId: note.linkedPaperId,
          assertPaperExists: request.assertPaperExists,
        });
      }

      const explicitReason = cleanString(request?.revisionReason);
      if (explicitReason) {
        insertNoteRevision(db, existing, explicitReason);
      } else if (shouldAutoCheckpoint(db, existing, note)) {
        insertNoteRevision(db, existing, 'checkpoint');
      }

      upsertNote(db, note);
      return getNoteById(db, note.id, { includeDeleted: true });
    });
    notifyMutation(saved);
    return saved;
  }

  function listTrashedNotes(request = {}) {
    const limit = Math.max(1, Math.min(5000, Math.trunc(Number(request?.limit)) || 500));
    const rows = db.prepare(`
      SELECT *
      FROM notes
      WHERE deleted_at IS NOT NULL
      ORDER BY deleted_at DESC, updated_at DESC, id ASC
      LIMIT ?
    `).all(limit);
    return hydrateNotes(db, rows);
  }

  function restoreNote(request) {
    const noteId = cleanString(request?.id);
    if (!noteId) throw new Error('note id is required');

    const restored = withTransaction(db, () => {
      const existing = getNoteById(db, noteId, { includeDeleted: true });
      if (!existing) throw new Error(`Note does not exist: ${noteId}`);
      if (!existing.deletedAt) return existing;

      let folderId = existing.folderId ?? null;
      if (folderId) {
        const folderExists = db.prepare('SELECT id FROM note_folders WHERE id = ?').get(folderId);
        if (!folderExists) folderId = null;
      }

      const nextNote = normalizeNoteInput({
        id: noteId,
        deletedAt: null,
        folderId,
      }, { ...existing, deletedAt: null, folderId });
      nextNote.deletedAt = null;
      upsertNote(db, nextNote);
      return getNoteById(db, noteId);
    });
    notifyMutation(restored);
    return restored;
  }

  function purgeNote(request) {
    const noteId = cleanString(request?.id);
    if (!noteId) throw new Error('note id is required');

    const purged = withTransaction(db, () => {
      const row = db.prepare('SELECT id, deleted_at FROM notes WHERE id = ?').get(noteId);
      if (!row) return false;
      if (row.deleted_at === null || row.deleted_at === undefined) {
        throw noteTargetError('NOTE_NOT_DELETED', `Note must be in trash before purging: ${noteId}`, { noteId });
      }
      deleteFtsRow(db, noteId);
      db.prepare('DELETE FROM note_revisions WHERE note_id = ?').run(noteId);
      db.prepare('DELETE FROM note_tags WHERE note_id = ?').run(noteId);
      db.prepare('DELETE FROM note_links WHERE source_note_id = ? OR target_note_id = ?').run(noteId, noteId);
      db.prepare('DELETE FROM note_paper_links WHERE note_id = ?').run(noteId);
      db.prepare('DELETE FROM notes WHERE id = ?').run(noteId);
      return true;
    });
    if (purged) {
      notifyMutation({ id: noteId, deletedAt: now(), purged: true });
    }
    return { purged };
  }

  function emptyTrash(request = {}) {
    const hasRetention = request?.olderThanDays !== undefined && request?.olderThanDays !== null;
    let cutoff = null;
    if (hasRetention) {
      const days = Number(request.olderThanDays);
      if (!Number.isFinite(days) || days < 0) {
        throw new Error('olderThanDays must be a non-negative number');
      }
      cutoff = now() - Math.floor(days * 24 * 60 * 60 * 1000);
    }

    const purgedIds = withTransaction(db, () => {
      const rows = cutoff === null
        ? db.prepare('SELECT id FROM notes WHERE deleted_at IS NOT NULL').all()
        : db.prepare('SELECT id FROM notes WHERE deleted_at IS NOT NULL AND deleted_at <= ?').all(cutoff);
      const ids = rows.map((row) => row.id);
      if (ids.length === 0) return [];
      for (const noteId of ids) {
        deleteFtsRow(db, noteId);
        db.prepare('DELETE FROM note_revisions WHERE note_id = ?').run(noteId);
        db.prepare('DELETE FROM note_tags WHERE note_id = ?').run(noteId);
        db.prepare('DELETE FROM note_links WHERE source_note_id = ? OR target_note_id = ?').run(noteId, noteId);
        db.prepare('DELETE FROM note_paper_links WHERE note_id = ?').run(noteId);
        db.prepare('DELETE FROM notes WHERE id = ?').run(noteId);
      }
      return ids;
    });
    const timestamp = now();
    for (const noteId of purgedIds) {
      notifyMutation({ id: noteId, deletedAt: timestamp, purged: true });
    }
    return { purgedCount: purgedIds.length };
  }

  function saveRevision(request) {
    const noteId = cleanString(request?.noteId ?? request?.id);
    if (!noteId) throw new Error('noteId is required');
    const reason = cleanString(request?.reason) || 'manual';

    return withTransaction(db, () => {
      const existing = getNoteById(db, noteId, { includeDeleted: false });
      if (!existing) throw new Error(`Note does not exist: ${noteId}`);
      return insertNoteRevision(db, existing, reason);
    });
  }

  function listRevisions(request) {
    const noteId = cleanString(request?.noteId ?? request?.id);
    if (!noteId) throw new Error('noteId is required');
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(request?.limit)) || MAX_REVISIONS_PER_NOTE));
    const rows = db.prepare(`
      SELECT *
      FROM note_revisions
      WHERE note_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(noteId, limit);
    return rows.map(rowToRevision);
  }

  function restoreRevision(request) {
    const noteId = cleanString(request?.noteId);
    const revisionId = cleanString(request?.revisionId);
    if (!noteId) throw new Error('noteId is required');
    if (!revisionId) throw new Error('revisionId is required');

    const saved = withTransaction(db, () => {
      const existing = getNoteById(db, noteId, { includeDeleted: true });
      if (!existing) throw new Error(`Note does not exist: ${noteId}`);
      if (request?.expectedUpdatedAt !== undefined && request?.expectedUpdatedAt !== null &&
        (existing.deletedAt || existing.updatedAt !== Number(request.expectedUpdatedAt))) {
        throw noteConflictError('笔记已被其他操作修改，请刷新或确认后重试。');
      }
      if (existing.deletedAt) {
        throw noteTargetError('NOTE_DELETED', `Note is in trash and cannot restore revision: ${noteId}`, { noteId });
      }

      const revRow = db.prepare('SELECT * FROM note_revisions WHERE id = ? AND note_id = ?').get(revisionId, noteId);
      if (!revRow) {
        throw noteTargetError('REVISION_NOT_FOUND', `Revision does not exist: ${revisionId}`, { noteId, revisionId });
      }

      insertNoteRevision(db, existing, 'pre_restore');

      const canonicalAnchors = Array.isArray(existing.anchors) ? existing.anchors : [];
      let restoredJson = parseJson(revRow.content_json, null);
      if (restoredJson && typeof restoredJson === 'object' && canonicalAnchors.length > 0) {
        restoredJson = enforceCanonicalAnchorNodes(restoredJson, canonicalAnchors);
        const presentAnchorIds = extractNoteAnchorIds(restoredJson);
        const missingAnchors = canonicalAnchors.filter(
          (anchor) => anchor?.id && !presentAnchorIds.has(anchor.id),
        );
        if (missingAnchors.length > 0) {
          restoredJson = appendNoteAnchorBlocks(restoredJson, missingAnchors);
        }
      }

      const patch = restoredJson
        ? {
            title: revRow.title ?? '',
            contentJson: restoredJson,
            content: '',
            contentText: null,
            contentHtml: null,
            anchors: canonicalAnchors,
          }
        : {
            title: revRow.title ?? '',
            contentJson: null,
            content: revRow.content_text ?? '',
            contentText: revRow.content_text ?? '',
            contentHtml: null,
            anchors: canonicalAnchors,
          };

      const nextNote = normalizeNoteInput({ ...patch, id: noteId }, existing);
      upsertNote(db, nextNote);
      return getNoteById(db, noteId);
    });
    notifyMutation(saved);
    return saved;
  }

  function deleteNote(request) {
    const noteId = cleanString(request?.id);
    if (!noteId) throw new Error('note id is required');

    const saved = withTransaction(db, () => {
      const existing = getNoteById(db, noteId, { includeDeleted: true });
      if (!existing) throw new Error(`Note does not exist: ${noteId}`);
      if (request?.expectedUpdatedAt !== undefined &&
        (existing.deletedAt || existing.updatedAt !== request.expectedUpdatedAt)) {
        throw noteConflictError('笔记已被其他操作修改，请刷新或确认后重试。');
      }

      const timestamp = now();
      db.prepare('UPDATE notes SET deleted_at = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ?')
        .run(timestamp, timestamp, noteId);
      deleteFtsRow(db, noteId);
      return { noteId, deletedAt: timestamp };
    });
    notifyMutation({ id: noteId, deletedAt: saved.deletedAt });
    return saved;
  }

  function listFolders() {
    return queryNoteFolders(db);
  }

  function createFolder(request) {
    const name = cleanString(request?.name);
    if (!name) throw new Error('folder name is required');
    const parentId = cleanString(request?.parentId) || null;
    const requestedId = cleanString(request?.id) || null;

    return withTransaction(db, () => {
      if (parentId) {
        const parent = db.prepare('SELECT id FROM note_folders WHERE id = ?').get(parentId);
        if (!parent) throw new Error(`Parent folder does not exist: ${parentId}`);
      }

      const timestamp = now();
      const folderId = requestedId || id('note-folder');
      const maxSort = db.prepare(
        'SELECT COALESCE(MAX(sort_order), 0) AS maxSort FROM note_folders WHERE parent_id IS ?',
      ).get(parentId);

      db.prepare(`
        INSERT INTO note_folders (id, name, parent_id, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(folderId, name, parentId, (Number(maxSort?.maxSort) || 0) + 1, timestamp, timestamp);

      return rowToFolder(db.prepare('SELECT * FROM note_folders WHERE id = ?').get(folderId));
    });
  }

  function renameFolder(request) {
    const folderId = cleanString(request?.id);
    const name = cleanString(request?.name);
    if (!folderId) throw new Error('folder id is required');
    if (!name) throw new Error('folder name is required');

    return withTransaction(db, () => {
      const existing = db.prepare('SELECT updated_at FROM note_folders WHERE id = ?').get(folderId);
      if (!existing) throw new Error(`Folder does not exist: ${folderId}`);
      if (request?.expectedUpdatedAt !== undefined &&
        Number(existing.updated_at) !== Number(request.expectedUpdatedAt)) {
        throw noteConflictError('文件夹已被其他操作修改，请刷新或确认后重试。');
      }

      const timestamp = Math.max(now(), (Number(existing.updated_at) || 0) + 1);
      db.prepare('UPDATE note_folders SET name = ?, updated_at = ? WHERE id = ?')
        .run(name, timestamp, folderId);
      return rowToFolder(db.prepare('SELECT * FROM note_folders WHERE id = ?').get(folderId));
    });
  }

  // 删除文件夹及其全部后代；其中的笔记归入未分类（folder_id 置 NULL）。
  // expectedFolderVersions 为 { folderId: updatedAt } 快照，任一变化整批拒绝。
  function deleteFolder(request) {
    const folderId = cleanString(request?.id);
    if (!folderId) throw new Error('folder id is required');

    return withTransaction(db, () => {
      const existing = db.prepare('SELECT id, updated_at FROM note_folders WHERE id = ?').get(folderId);
      if (!existing) throw new Error(`Folder does not exist: ${folderId}`);

      const removedIds = [folderId, ...getFolderDescendantIds(db, folderId)];
      const placeholders = removedIds.map(() => '?').join(',');
      const rows = db.prepare(`SELECT id, updated_at FROM note_folders WHERE id IN (${placeholders})`).all(...removedIds);
      const expected = request?.expectedFolderVersions && typeof request.expectedFolderVersions === 'object'
        ? request.expectedFolderVersions
        : null;
      if (request?.expectedUpdatedAt !== undefined && Number(existing.updated_at) !== Number(request.expectedUpdatedAt)) {
        throw noteConflictError('文件夹已被其他操作修改，请刷新或确认后重试。');
      }
      if (expected) {
        // 版本快照必须覆盖全部将被删除的文件夹（目标 + 后代）。缺失条目意味着
        // 调用方读到的树不完整，继续删除可能误删并发新建/移动的子文件夹。
        const missingIds = rows
          .map((row) => String(row.id))
          .filter((rowId) => expected[rowId] === undefined || expected[rowId] === null);
        if (missingIds.length > 0) {
          throw noteConflictError(
            `expectedFolderVersions 缺少文件夹 ${missingIds.join(', ')} 的版本，请重新读取文件夹树后重试。`,
          );
        }
        for (const row of rows) {
          const wanted = expected[String(row.id)];
          if (Number(wanted) !== Number(row.updated_at)) {
            throw noteConflictError(`文件夹 ${row.id} 已被其他操作修改，请刷新或确认后重试。`);
          }
        }
      }

      const affectedNoteIds = db.prepare(
        `SELECT id FROM notes WHERE folder_id IN (${placeholders}) AND deleted_at IS NULL`,
      ).all(...removedIds).map((row) => row.id);
      const timestamp = now();
      db.prepare(`UPDATE notes SET folder_id = NULL, updated_at = MAX(?, updated_at + 1) WHERE folder_id IN (${placeholders}) AND deleted_at IS NULL`)
        .run(timestamp, ...removedIds);
      db.prepare(`DELETE FROM note_folders WHERE id IN (${placeholders})`).run(...removedIds);
      const notes = affectedNoteIds.map((noteId) => {
        const row = db.prepare('SELECT id, updated_at FROM notes WHERE id = ?').get(noteId);
        return { id: noteId, updatedAt: Number(row?.updated_at) || 0 };
      });
      return { deletedFolderIds: removedIds, affectedNoteIds, notes };
    });
  }

  function close() {
    if (db.isOpen) {
      db.close();
    }
  }

  return {
    setMutationListener(listener) { onMutation = listener; },
    searchNotes(request) {
      return require('./noteSearch.cjs').keywordNotes(db, request);
    },
    eligibleSearchNotes(request) {
      return require('./noteSearch.cjs').eligibleNoteRows(db, request);
    },
    close,
    createFolder,
    createNote,
    deleteFolder,
    deleteNote,
    listFolders,
    renameFolder,
    getNote(request) {
      return getNoteById(db, request?.id, {
        includeDeleted: request?.includeDeleted === true,
      });
    },
    listBacklinks(request = {}) {
      const noteId = cleanString(request.noteId);
      if (!noteId) return [];
      return backlinkRowsByTargetId(db, [noteId]).get(noteId) ?? [];
    },
    listUnlinkedMentions({ noteId }) {
      const target = getNoteById(db, noteId);
      if (!target || Array.from(target.title).length < 2) return [];
      const pattern = mentionPattern(target.title);
      // Avoid loading large embedded image payloads for unrelated documents.
      // Stored plain text may add spaces between differently marked runs.
      const compactTitle = target.title.replace(/\s/g, '').toLowerCase();
      const readBody = db.prepare('SELECT content_json FROM notes WHERE id = ?');
      const rows = db.prepare(`
        SELECT id, title, updated_at, coalesce(nullif(content_text, ''), content, '') AS prose
        FROM notes n WHERE deleted_at IS NULL AND id <> ?
          AND NOT EXISTS (SELECT 1 FROM note_links WHERE source_note_id = n.id AND target_note_id = ?)
        ORDER BY updated_at DESC
      `).iterate(noteId, noteId);
      const matches = [];
      for (const row of rows) {
        const text = String(row.prose);
        if (text && !pattern.test(text) && !text.replace(/\s/g, '').toLowerCase().includes(compactTitle)) continue;
        const root = parseJson(readBody.get(row.id)?.content_json, null) || { type: 'text', text };
        const match = findMention(root, pattern);
        if (match) matches.push({ id: row.id, title: row.title, updatedAt: row.updated_at, ...match });
      }
      return matches;
    },
    listNotes,
    listAllNotes,
    listTrashedNotes,
    restoreNote,
    purgeNote,
    emptyTrash,
    saveRevision,
    listRevisions,
    restoreRevision,
    listTags,
    updateNote,
    snapshotTo(targetPath) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.rmSync(targetPath, { force: true });
      db.exec(`VACUUM main INTO ${sqlStringLiteral(targetPath)}`);
      return targetPath;
    },
    async replaceWithSnapshot(snapshotPath, replaceOptions = {}) {
      const { replaceSqliteDatabaseWithSnapshot } = require('./sqliteSnapshotReplace.cjs');
      const dbPath = appPaths.notesDatabasePath;
      await replaceSqliteDatabaseWithSnapshot({
        dbPath, snapshotPath, replaceOptions,
        validateCandidate(probe) {
          if (!probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get()) {
            throw new Error('SNAPSHOT_SCHEMA_INVALID: Snapshot is missing the notes table.');
          }
        },
        async backupLiveDb(backupPath) {
          if (db && db.isOpen) db.exec('VACUUM main INTO ' + sqlStringLiteral(backupPath));
          else if (fs.existsSync(dbPath)) await fsp.copyFile(dbPath, backupPath);
        },
        closeLiveDb() { if (db && db.isOpen) db.close(); },
        reopenLiveDb() {
          db = openDatabase(dbPath);
        },
      });
    },
  };
}

module.exports = {
  createNoteStore,
  queryNoteTags,
  queryNoteFolders,
  extractNoteAnchorIds,
  extractTagsFromJsonContent,
  extractPaperRefsFromJsonContent,
  enforceCanonicalAnchorNodes,
};
