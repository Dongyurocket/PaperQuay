const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { cleanString } = require('./utils.cjs');
const { yearFromDate } = require('./zoteroApi.cjs');
const { DatabaseSync, sqlStringLiteral } = require('./nodeSqlite.cjs');
const { hasUnsafePathSyntax, isUncPath, isWithinRoot } = require('./pathPolicy.cjs');

const PDF_ATTACHMENT_EXTENSIONS = new Set(['.pdf']);
const RELATED_NOTE_EXTENSIONS = new Set(['.md', '.markdown', '.txt']);
const MAX_RELATED_FILE_NOTE_BYTES = 2 * 1024 * 1024;
const PROTECTED_ATTACHMENT_SQLITE_PATTERN = /\.sqlite(?:-(?:wal|shm|journal))?$/i;
const PROTECTED_ATTACHMENT_EXACT_NAMES = new Set([
  'paperquay.config.json',
  'paperquay-secrets.key',
  '.retainpdf-jobs.json',
  'paperquay-library.json',
  '.paperquay-approved-roots.json',
]);

function safeRealpathSync(filePath) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

function isProtectedAttachmentName(filePath) {
  const baseName = path.basename(String(filePath ?? '')).toLowerCase();
  if (!baseName) return true;
  return PROTECTED_ATTACHMENT_SQLITE_PATTERN.test(baseName) || PROTECTED_ATTACHMENT_EXACT_NAMES.has(baseName);
}

function isSafeAttachmentKey(key) {
  const value = cleanString(key);
  if (!value) return false;
  if (value === '.' || value === '..') return false;
  if (/[\\/\0:]/.test(value)) return false;
  return true;
}

// 每次查询都会先做一份一致性快照。并发上限避免多个 300MB+ 的 Zotero 库
// 同时 VACUUM/复制拖垮主进程或占满临时盘；内存由 SQLite 页缓存控制，
// 不再把整个数据库读进 sql.js/WASM。
const MAX_CONCURRENT_SNAPSHOTS = 2;
const SNAPSHOT_ATTEMPTS = 3;
const SNAPSHOT_RETRY_DELAY_MS = 25;
const HYDRATION_BATCH_SIZE = 500;
const HYDRATED_FIELD_NAMES = [
  'title',
  'date',
  'DOI',
  'publicationTitle',
  'proceedingsTitle',
  'bookTitle',
  'volume',
  'issue',
  'pages',
  'ISSN',
  'ISBN',
  'publisher',
  'institution',
  'university',
  'reportNumber',
  'abstractNote',
  'url',
  'language',
  'extra',
];

let activeSnapshots = 0;
let totalSnapshotsCreated = 0;
let totalQueriesExecuted = 0;
const snapshotWaiters = [];
/** @type {Set<string>} */
const activeSyncDataDirs = new Set();

function escapeSqlLike(value) {
  return String(value ?? '').replace(/[\\%_]/g, '\\$&');
}

function syncLockKeyForDir(dataDir) {
  const resolved = path.resolve(dataDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getLocalZoteroTelemetry() {
  return {
    snapshotsCreated: totalSnapshotsCreated,
    queriesExecuted: totalQueriesExecuted,
  };
}

function resetLocalZoteroTelemetry() {
  totalSnapshotsCreated = 0;
  totalQueriesExecuted = 0;
}

function acquireSnapshotSlot() {
  if (activeSnapshots < MAX_CONCURRENT_SNAPSHOTS) {
    activeSnapshots += 1;
    return Promise.resolve();
  }

  return new Promise((resolve) => snapshotWaiters.push(resolve));
}

function releaseSnapshotSlot() {
  const next = snapshotWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeSnapshots = Math.max(0, activeSnapshots - 1);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function snapshotPaths(sqlitePath) {
  return [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`];
}

async function removeSnapshotFiles(sqlitePath) {
  await Promise.all(snapshotPaths(sqlitePath).map((filePath) => fsp.rm(filePath, { force: true }).catch(() => {})));
}

function openReadOnlyDatabase(filePath) {
  return new DatabaseSync(filePath, { readOnly: true, timeout: 5000 });
}

function assertSnapshotIntegrity(sqlitePath, { readOnly = true } = {}) {
  const db = readOnly
    ? openReadOnlyDatabase(sqlitePath)
    // 复制出来的临时副本可以安全地以读写方式恢复 WAL；缺少 -shm 时
    // SQLite 需要自己创建，只读打开会直接失败。
    : new DatabaseSync(sqlitePath, { timeout: 5000 });
  try {
    const row = db.prepare('PRAGMA quick_check').get();
    const value = row ? Object.values(row)[0] : '';
    if (value !== 'ok') {
      throw new Error(`Zotero snapshot failed quick_check: ${value}`);
    }
  } finally {
    db.close();
  }
}

async function copySnapshotFiles(sourcePath, targetPath) {
  await fsp.copyFile(sourcePath, targetPath);
  for (const suffix of ['-wal', '-shm']) {
    await fsp.copyFile(`${sourcePath}${suffix}`, `${targetPath}${suffix}`).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }
}

/**
 * 只读连接上的 `VACUUM INTO` 会读取 WAL 中尚未 checkpoint 的行，并写出一个
 * 一致的单文件快照；Zotero 运行中也可以安全执行。若当前 SQLite/文件系统
 * 不支持（或拿不到读锁），退回复制 sqlite + wal + shm 后再做 quick_check，
 * 并有限重试，避免把半写入的文件当成数据库。
 */
async function createConsistentSnapshot(sourcePath, tempDir) {
  totalSnapshotsCreated += 1;
  await fsp.mkdir(tempDir, { recursive: true });
  const sqlitePath = path.join(
    tempDir,
    `zotero-${process.pid}-${crypto.randomBytes(8).toString('hex')}.sqlite`,
  );
  let lastError = null;

  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
    await removeSnapshotFiles(sqlitePath);
    try {
      const db = openReadOnlyDatabase(sourcePath);
      try {
        db.exec(`VACUUM main INTO ${sqlStringLiteral(sqlitePath)}`);
      } finally {
        db.close();
      }
      assertSnapshotIntegrity(sqlitePath);
      return sqlitePath;
    } catch (error) {
      lastError = error;
    }

    try {
      await removeSnapshotFiles(sqlitePath);
      await copySnapshotFiles(sourcePath, sqlitePath);
      assertSnapshotIntegrity(sqlitePath, { readOnly: false });
      return sqlitePath;
    } catch (error) {
      lastError = error;
      await removeSnapshotFiles(sqlitePath);
      if (attempt + 1 < SNAPSHOT_ATTEMPTS) {
        await delay(SNAPSHOT_RETRY_DELAY_MS * (attempt + 1));
      }
    }
  }

  throw lastError ?? new Error('Could not create a consistent Zotero database snapshot');
}

function isReadableFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function candidateLocalZoteroDirs() {
  const candidates = [];
  const home = os.homedir();

  if (home) candidates.push(path.join(home, 'Zotero'));
  if (process.env.USERPROFILE) candidates.push(path.join(process.env.USERPROFILE, 'Zotero'));

  const appDataProfiles = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'Zotero', 'Zotero', 'Profiles')
    : '';
  const macProfiles = home
    ? path.join(home, 'Library', 'Application Support', 'Zotero', 'Profiles')
    : '';

  for (const profilesDir of [appDataProfiles, macProfiles]) {
    if (!profilesDir) continue;
    try {
      for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push(path.join(profilesDir, entry.name));
      }
    } catch {}
  }

  const seen = new Set();
  return candidates.filter((candidate) => {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function candidateLocalZoteroProfileDirs() {
  const home = os.homedir();
  const appDataProfiles = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'Zotero', 'Zotero', 'Profiles')
    : '';
  const macProfiles = home
    ? path.join(home, 'Library', 'Application Support', 'Zotero', 'Profiles')
    : '';
  const linuxProfiles = home
    ? path.join(home, '.zotero', 'zotero')
    : '';
  const candidates = [];

  for (const profilesDir of [appDataProfiles, macProfiles, linuxProfiles]) {
    if (!profilesDir) continue;
    try {
      for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push(path.join(profilesDir, entry.name));
      }
    } catch {}
  }

  return candidates;
}

function resolveLocalZoteroDataDir(input) {
  const requested = cleanString(input);
  if (requested) {
    if (isUncPath(requested) || hasUnsafePathSyntax(requested)) {
      throw new Error(`Unsafe Zotero data directory path: ${requested}`);
    }
    const dataDir = path.resolve(requested);
    if (isReadableFile(path.join(dataDir, 'zotero.sqlite'))) return dataDir;
    throw new Error(`zotero.sqlite was not found in: ${dataDir}`);
  }

  const detected = candidateLocalZoteroDirs().find((candidate) =>
    isReadableFile(path.join(candidate, 'zotero.sqlite')),
  );
  if (!detected) throw new Error('No local Zotero data directory was found');

  return detected;
}

function samePath(left, right) {
  if (!left || !right) return false;
  try {
    return path.resolve(left) === path.resolve(right);
  } catch {
    return false;
  }
}

function decodePrefsString(value) {
  try {
    return JSON.parse(`"${value}"`);
  } catch {
    return value.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

function readZoteroPreference(filePath, prefName) {
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }

  const escapedName = prefName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `(?:user_)?pref\\(\\s*"${escapedName}"\\s*,\\s*"((?:\\\\.|[^"\\\\])*)"\\s*\\)`,
  );
  const match = text.match(pattern);
  return match ? cleanString(decodePrefsString(match[1])) : '';
}

function expandHomePath(value) {
  const raw = cleanString(value);
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function defaultZoteroDataDirs() {
  const home = os.homedir();
  return [
    home ? path.join(home, 'Zotero') : '',
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Zotero') : '',
  ].filter(Boolean);
}

function isInsideAnyRoot(targetPath, roots) {
  if (!targetPath || !Array.isArray(roots) || roots.length === 0) return false;
  const resolved = path.resolve(targetPath);
  const real = safeRealpathSync(resolved) ?? resolved;
  return roots.some((root) => {
    const cleaned = cleanString(root);
    if (!cleaned) return false;
    const resolvedRoot = path.resolve(cleaned);
    const realRoot = safeRealpathSync(resolvedRoot) ?? resolvedRoot;
    return (
      isWithinRoot(resolved, resolvedRoot) ||
      isWithinRoot(real, resolvedRoot) ||
      isWithinRoot(real, realRoot)
    );
  });
}

/**
 * 仅从官方 Zotero Profiles 目录读取 `prefs.js`，绝不信任任意非官方 `dataDir`
 * 或应用可写目录内伪造的 `prefs.js`（防止借 `baseAttachmentPath` 逃逸读取任意文件）。
 *
 * @param {string} _dataDir
 * @param {{ forbiddenWritableRoots?: string[] }} [options]
 */
function zoteroPreferenceFiles(_dataDir, options = {}) {
  const { forbiddenWritableRoots = [] } = options;
  const files = [];
  for (const profileDir of candidateLocalZoteroProfileDirs()) {
    if (!profileDir || isUncPath(profileDir) || hasUnsafePathSyntax(profileDir)) continue;
    const realProfileDir = safeRealpathSync(profileDir);
    if (!realProfileDir) continue;
    if (isInsideAnyRoot(profileDir, forbiddenWritableRoots) || isInsideAnyRoot(realProfileDir, forbiddenWritableRoots)) {
      continue;
    }
    const prefsPath = path.join(profileDir, 'prefs.js');
    if (!isReadableFile(prefsPath)) continue;
    const realPrefs = safeRealpathSync(prefsPath);
    if (!realPrefs || !isWithinRoot(realPrefs, realProfileDir)) continue;
    if (isInsideAnyRoot(realPrefs, forbiddenWritableRoots)) continue;
    files.push(prefsPath);
  }

  const seen = new Set();
  return files.filter((filePath) => {
    const normalized = path.resolve(filePath);
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

/**
 * @param {string} dataDir
 * @param {{ forbiddenWritableRoots?: string[] }} [options]
 */
function readBaseAttachmentPath(dataDir, options = {}) {
  const { forbiddenWritableRoots = [] } = options;
  const candidates = [];
  const defaultDataDir = defaultZoteroDataDirs().some((candidate) => samePath(candidate, dataDir));

  for (const prefsFile of zoteroPreferenceFiles(dataDir, { forbiddenWritableRoots })) {
    const basePath = expandHomePath(readZoteroPreference(prefsFile, 'extensions.zotero.baseAttachmentPath'));
    if (!basePath || isUncPath(basePath) || hasUnsafePathSyntax(basePath)) continue;
    if (isInsideAnyRoot(basePath, forbiddenWritableRoots)) continue;

    const configuredDataDir = expandHomePath(readZoteroPreference(prefsFile, 'extensions.zotero.dataDir'));
    const hasConfiguredDataDir = Boolean(configuredDataDir);
    const matchesDataDir = configuredDataDir
      ? samePath(configuredDataDir, dataDir)
      : defaultDataDir || samePath(path.dirname(prefsFile), dataDir);
    candidates.push({ basePath, matchesDataDir, hasConfiguredDataDir });
  }

  return candidates.find((candidate) => candidate.matchesDataDir)?.basePath
    ?? candidates.find((candidate) => !candidate.hasConfiguredDataDir)?.basePath
    ?? '';
}

/**
 * @param {string} dataDirInput
 * @param {(db: any, dataDir: string, baseAttachmentPath: string) => any} callback
 * @param {{ forbiddenWritableRoots?: string[] }} [options]
 */
async function withLocalZoteroDatabase(dataDirInput, callback, options = {}) {
  const { forbiddenWritableRoots = [] } = options;
  const dataDir = resolveLocalZoteroDataDir(dataDirInput);
  const source = path.join(dataDir, 'zotero.sqlite');
  const tempDir = path.join(os.tmpdir(), 'paperquay-zotero');

  await acquireSnapshotSlot();
  let sqlitePath = '';
  let db = null;

  try {
    sqlitePath = await createConsistentSnapshot(source, tempDir);
    db = openReadOnlyDatabase(sqlitePath);
    const baseAttachmentPath = readBaseAttachmentPath(dataDir, { forbiddenWritableRoots });
    return await callback(createQueryDatabase(db), dataDir, baseAttachmentPath);
  } finally {
    if (db) db.close();
    if (sqlitePath) await removeSnapshotFiles(sqlitePath);
    releaseSnapshotSlot();
  }
}

/**
 * sql.js 风格的窄适配层：只暴露 prepare(sql).all(...params)。查询代码
 * 不需要知道底层是 node:sqlite，也避免把整个数据库载入 WASM 内存。
 */
function createQueryDatabase(database) {
  return {
    prepare(sql) {
      const statement = database.prepare(sql);
      return {
        all(...params) {
          return statement.all(...params);
        },
      };
    },
  };
}

function rows(db, sql, params = []) {
  totalQueriesExecuted += 1;
  return db.prepare(sql).all(...params);
}

function one(db, sql, params = []) {
  return rows(db, sql, params)[0] ?? null;
}

function normalizeLimit(value) {
  if (value == null || value === 0) return null;

  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;

  return Math.max(1, Math.min(10000, Math.floor(numeric)));
}

function withOptionalLimit(sql, limit) {
  return limit == null
    ? { sql, params: [] }
    : { sql: `${sql}\n      limit ?`, params: [limit] };
}

/**
 * 解析 Zotero 附件路径并强制边界校验：
 * - `storage:` 必须在 `dataDir/storage/<attachmentKey>` 内（含 realpath 校验，防符号链接逃逸）
 * - `attachments:` 必须在 Zotero 配置的 `baseAttachmentPath` 内（含 realpath 校验）
 * - 拒绝 UNC / 设备路径 / ADS / 受保护文件 / 裸绝对路径
 * @param {string} dataDir
 * @param {string} attachmentKey
 * @param {string} rawPath
 * @param {string} [baseAttachmentPath]
 * @param {{ allowedExtensions?: Set<string> | null }} [options]
 */
function resolveLocalAttachmentPath(
  dataDir,
  attachmentKey,
  rawPath,
  baseAttachmentPath = '',
  { allowedExtensions = null } = {},
) {
  const raw = cleanString(rawPath);
  if (!raw || raw.includes('\0') || isUncPath(raw)) return undefined;

  let candidate = '';
  let allowedRoot = '';

  if (raw.startsWith('storage:')) {
    if (!isSafeAttachmentKey(attachmentKey)) return undefined;
    const relativePath = raw.slice('storage:'.length).replace(/^[/\\]+/, '');
    if (!relativePath || isUncPath(relativePath) || hasUnsafePathSyntax(relativePath)) return undefined;
    allowedRoot = path.join(dataDir, 'storage', attachmentKey);
    candidate = path.join(allowedRoot, relativePath);
  } else if (raw.startsWith('attachments:')) {
    const safeBase = cleanString(baseAttachmentPath);
    if (!safeBase || isUncPath(safeBase) || hasUnsafePathSyntax(safeBase)) return undefined;
    const relativePath = raw.slice('attachments:'.length).replace(/^[/\\]+/, '');
    if (!relativePath || isUncPath(relativePath) || hasUnsafePathSyntax(relativePath)) return undefined;
    allowedRoot = safeBase;
    candidate = path.join(allowedRoot, relativePath);
  } else {
    // 裸绝对路径默认拒绝，防止伪造 zotero.sqlite 通过任意绝对路径越权读取文件。
    if (hasUnsafePathSyntax(raw) || path.isAbsolute(raw)) return undefined;
    allowedRoot = dataDir;
    candidate = path.join(dataDir, raw);
  }

  if (!candidate || !allowedRoot || isUncPath(candidate) || hasUnsafePathSyntax(candidate)) {
    return undefined;
  }
  if (!isReadableFile(candidate)) return undefined;

  const realCandidate = safeRealpathSync(candidate);
  const realRoot = safeRealpathSync(allowedRoot);
  if (!realCandidate || !realRoot || !isWithinRoot(realCandidate, realRoot)) {
    return undefined;
  }
  if (isProtectedAttachmentName(candidate) || isProtectedAttachmentName(realCandidate)) {
    return undefined;
  }

  if (allowedExtensions && allowedExtensions.size > 0) {
    const candidateExt = path.extname(candidate).toLowerCase();
    const realExt = path.extname(realCandidate).toLowerCase();
    if (!allowedExtensions.has(candidateExt) || !allowedExtensions.has(realExt)) {
      return undefined;
    }
  }

  return candidate;
}

function attachmentFilename(rawPath) {
  const raw = cleanString(rawPath);
  if (!raw) return undefined;
  const value = raw.startsWith('storage:')
    ? raw.slice('storage:'.length)
    : raw.startsWith('attachments:')
      ? raw.slice('attachments:'.length)
      : raw;
  return path.basename(value) || undefined;
}

function stripHtmlTags(input) {
  return cleanString(input)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

function buildNoteTitle(prefix, content) {
  const plain = stripHtmlTags(content);
  if (!plain) return prefix;
  return `${prefix}: ${plain.slice(0, 28)}${plain.length > 28 ? '...' : ''}`;
}

function loadRelatedNoteItems(db, parentItemId, parentItemKey) {
  return rows(db, `
    select noteItem.itemID as noteItemId, coalesce(itemNotes.note, '') as content
    from itemNotes
    join items noteItem on noteItem.itemID = itemNotes.itemID
    where itemNotes.parentItemID = ?
    order by noteItem.dateModified desc
  `, [parentItemId])
    .filter((row) => cleanString(row.content))
    .map((row) => ({
      id: `note-${row.noteItemId}`,
      parentItemKey,
      title: buildNoteTitle('Zotero note', row.content),
      kind: 'zotero-note',
      content: String(row.content),
      contentFormat: 'html',
      sourceLabel: 'Zotero note',
      filePath: undefined,
    }));
}

async function loadRelatedFileNotes(db, dataDir, baseAttachmentPath, parentItemId, parentItemKey) {
  const notes = [];
  const fileRows = rows(db, `
    select attachment.key as attachmentKey, ia.path as rawPath, coalesce(ia.contentType, '') as contentType
    from itemAttachments ia
    join items attachment on attachment.itemID = ia.itemID
    where ia.parentItemID = ?
      and ia.path is not null
      and (
        ia.contentType in ('text/markdown', 'text/plain')
        or lower(ia.path) like '%.md'
        or lower(ia.path) like '%.markdown'
        or lower(ia.path) like '%.txt'
        or lower(ia.path) like 'storage:%.md'
        or lower(ia.path) like 'storage:%.markdown'
        or lower(ia.path) like 'storage:%.txt'
        or lower(ia.path) like 'attachments:%.md'
        or lower(ia.path) like 'attachments:%.markdown'
        or lower(ia.path) like 'attachments:%.txt'
      )
    order by attachment.dateModified desc
  `, [parentItemId]);

  for (const row of fileRows) {
    const filePath = resolveLocalAttachmentPath(
      dataDir,
      String(row.attachmentKey),
      String(row.rawPath),
      baseAttachmentPath,
      { allowedExtensions: RELATED_NOTE_EXTENSIONS },
    );
    if (!filePath) continue;

    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size > MAX_RELATED_FILE_NOTE_BYTES) continue;

    const content = await fsp.readFile(filePath, 'utf8').catch(() => '');
    if (!cleanString(content)) continue;

    const lowerPath = filePath.toLowerCase();
    const isMarkdown = row.contentType === 'text/markdown' || lowerPath.endsWith('.md') || lowerPath.endsWith('.markdown');

    notes.push({
      id: `attachment-${row.attachmentKey}`,
      parentItemKey,
      title: path.basename(filePath) || 'Zotero attachment note',
      kind: isMarkdown ? 'markdown' : 'text',
      content,
      contentFormat: isMarkdown ? 'markdown' : 'plain',
      sourceLabel: isMarkdown ? 'Zotero Markdown' : 'Zotero text attachment',
      filePath,
    });
  }

  return notes;
}

const PDF_ATTACHMENT_FILTER = `
        (
          ia.contentType = 'application/pdf'
          or lower(ia.path) like '%.pdf'
          or lower(ia.path) like 'storage:%.pdf'
          or lower(ia.path) like 'attachments:%.pdf'
        )
        and ia.path is not null
`;

async function detectLocalZoteroDataDir() {
  return candidateLocalZoteroDirs().find((candidate) =>
    isReadableFile(path.join(candidate, 'zotero.sqlite')),
  ) ?? null;
}

function formatCreatorSummary(authors) {
  const names = (Array.isArray(authors) ? authors : []).map((creator) => creator.name).filter(Boolean);
  if (names.length === 0) return '';
  if (names.length <= 2) return names.join(', ');
  return `${names[0]} et al.`;
}

/**
 * 批量水合 Zotero 条目的字段（itemData）与作者（itemCreators）：
 * 按 500 条分块执行 2 次 IN (...) 批量查询，并在内存中由 authors 派生 creators 摘要，
 * 将 O(N * 12) 的 N+1 查询收敛为 O(ceil(N / 500) * 2)。
 */
function hydrateLocalLibraryItems(db, dataDir, baseAttachmentPath, rawRows) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

  const fieldItemIdSet = new Set();
  const creatorItemIdSet = new Set();
  for (const row of rawRows) {
    const attachmentItemId = Number(row.attachmentItemId);
    const parentItemId = row.parentItemId == null ? null : Number(row.parentItemId);
    const metadataItemId = parentItemId ?? attachmentItemId;
    fieldItemIdSet.add(metadataItemId);
    fieldItemIdSet.add(attachmentItemId);
    creatorItemIdSet.add(metadataItemId);
  }

  /** @type {Map<number, Record<string, string>>} */
  const fieldsByItemId = new Map();
  const fieldItemIds = [...fieldItemIdSet];
  const fieldNamePlaceholders = HYDRATED_FIELD_NAMES.map(() => '?').join(',');
  for (let offset = 0; offset < fieldItemIds.length; offset += HYDRATION_BATCH_SIZE) {
    const chunk = fieldItemIds.slice(offset, offset + HYDRATION_BATCH_SIZE);
    const idPlaceholders = chunk.map(() => '?').join(',');
    const fieldRows = rows(db, `
      select
        id.itemID as itemId,
        f.fieldName as fieldName,
        idv.value as value
      from itemData id
      join fields f on f.fieldID = id.fieldID
      join itemDataValues idv on idv.valueID = id.valueID
      where id.itemID in (${idPlaceholders})
        and f.fieldName in (${fieldNamePlaceholders})
    `, [...chunk, ...HYDRATED_FIELD_NAMES]);
    for (const row of fieldRows) {
      const itemId = Number(row.itemId);
      let entry = fieldsByItemId.get(itemId);
      if (!entry) {
        entry = {};
        fieldsByItemId.set(itemId, entry);
      }
      if (entry[row.fieldName] === undefined && row.value != null) {
        entry[row.fieldName] = String(row.value);
      }
    }
  }

  /** @type {Map<number, Array<{ name: string; givenName?: string; familyName?: string }>>} */
  const authorsByItemId = new Map();
  const creatorItemIds = [...creatorItemIdSet];
  for (let offset = 0; offset < creatorItemIds.length; offset += HYDRATION_BATCH_SIZE) {
    const chunk = creatorItemIds.slice(offset, offset + HYDRATION_BATCH_SIZE);
    const idPlaceholders = chunk.map(() => '?').join(',');
    const creatorRows = rows(db, `
      select
        ic.itemID as itemId,
        coalesce(c.firstName, '') as firstName,
        coalesce(c.lastName, '') as lastName
      from itemCreators ic
      join creators c on c.creatorID = ic.creatorID
      where ic.itemID in (${idPlaceholders})
      order by ic.itemID asc, ic.orderIndex asc
    `, chunk);
    for (const row of creatorRows) {
      const givenName = cleanString(row.firstName);
      const familyName = cleanString(row.lastName);
      const name = [givenName, familyName].filter(Boolean).join(' ');
      if (!name) continue;
      const itemId = Number(row.itemId);
      let list = authorsByItemId.get(itemId);
      if (!list) {
        list = [];
        authorsByItemId.set(itemId, list);
      }
      list.push({
        name,
        givenName: givenName || undefined,
        familyName: familyName || undefined,
      });
    }
  }

  /** @type {Map<number, string[]>} */
  const tagsByItemId = new Map();
  for (let offset = 0; offset < creatorItemIds.length; offset += HYDRATION_BATCH_SIZE) {
    const chunk = creatorItemIds.slice(offset, offset + HYDRATION_BATCH_SIZE);
    const idPlaceholders = chunk.map(() => '?').join(',');
    let tagRows = [];
    try {
      tagRows = rows(db, `
        select
          it.itemID as itemId,
          coalesce(t.name, '') as name
        from itemTags it
        join tags t on t.tagID = it.tagID
        where it.itemID in (${idPlaceholders})
        order by it.itemID asc, lower(t.name) asc
      `, chunk);
    } catch (error) {
      if (/no such table/i.test(String(error?.message ?? error))) {
        break;
      }
      throw error;
    }
    for (const row of tagRows) {
      const tagName = cleanString(row.name);
      if (!tagName) continue;
      const itemId = Number(row.itemId);
      let list = tagsByItemId.get(itemId);
      if (!list) {
        list = [];
        tagsByItemId.set(itemId, list);
      }
      if (!list.some((existing) => existing.toLowerCase() === tagName.toLowerCase())) {
        list.push(tagName);
      }
    }
  }

  return rawRows.map((row) => {
    const attachmentItemId = Number(row.attachmentItemId);
    const parentItemId = row.parentItemId == null ? null : Number(row.parentItemId);
    const metadataItemId = parentItemId ?? attachmentItemId;
    const attachmentKey = String(row.attachmentKey);
    const rawPath = String(row.rawPath ?? '');
    const metaFields = fieldsByItemId.get(metadataItemId) ?? {};
    const attachmentFields = fieldsByItemId.get(attachmentItemId) ?? {};
    const title = cleanString(metaFields.title)
      || cleanString(attachmentFields.title)
      || 'Untitled PDF';
    const authors = authorsByItemId.get(metadataItemId) ?? [];
    const doi = cleanString(metaFields.DOI);
    const publication = cleanString(metaFields.publicationTitle)
      || cleanString(metaFields.proceedingsTitle)
      || cleanString(metaFields.bookTitle);
    const volume = cleanString(metaFields.volume);
    const issue = cleanString(metaFields.issue);
    const pages = cleanString(metaFields.pages);
    const issn = cleanString(metaFields.ISSN);
    const isbn = cleanString(metaFields.ISBN);
    const publisher = cleanString(metaFields.publisher);
    const institution = cleanString(metaFields.institution) || cleanString(metaFields.university);
    const reportNumber = cleanString(metaFields.reportNumber);
    const abstractNote = cleanString(metaFields.abstractNote);
    const url = cleanString(metaFields.url);
    const language = cleanString(metaFields.language);
    const extra = cleanString(metaFields.extra);
    const tags = tagsByItemId.get(metadataItemId) ?? [];

    return {
      itemKey: String(row.itemKey),
      title,
      creators: formatCreatorSummary(authors),
      authors,
      year: yearFromDate(metaFields.date ?? null),
      doi: doi || undefined,
      publication: publication || undefined,
      volume: volume || undefined,
      issue: issue || undefined,
      pages: pages || undefined,
      issn: issn || undefined,
      isbn: isbn || undefined,
      publisher: publisher || undefined,
      institution: institution || undefined,
      reportNumber: reportNumber || undefined,
      abstractNote: abstractNote || undefined,
      url: url || undefined,
      language: language || undefined,
      extra: extra || undefined,
      tags,
      itemType: cleanString(row.itemType) || 'attachment',
      attachmentKey,
      attachmentTitle: undefined,
      attachmentFilename: attachmentFilename(rawPath),
      localPdfPath: resolveLocalAttachmentPath(dataDir, attachmentKey, rawPath, baseAttachmentPath, {
        allowedExtensions: PDF_ATTACHMENT_EXTENSIONS,
      }),
    };
  });
}

function queryLocalCollections(db) {
  return rows(db, `
    select
      c.key as collectionKey,
      c.collectionName as name,
      parent.key as parentCollectionKey,
      count(distinct pdfItems.itemID) as itemCount
    from collections c
    left join collections parent on parent.collectionID = c.parentCollectionID
    left join collectionItems ci on ci.collectionID = c.collectionID
    left join (
      select distinct
        ia.itemID as attachmentItemID,
        coalesce(ia.parentItemID, ia.itemID) as itemID
      from itemAttachments ia
      join items attachment on attachment.itemID = ia.itemID
      left join items parent on parent.itemID = ia.parentItemID
      left join deletedItems deletedAttachment on deletedAttachment.itemID = attachment.itemID
      left join deletedItems deletedParent on deletedParent.itemID = parent.itemID
      where ${PDF_ATTACHMENT_FILTER}
        and deletedAttachment.itemID is null
        and deletedParent.itemID is null
    ) pdfItems on pdfItems.itemID = ci.itemID or pdfItems.attachmentItemID = ci.itemID
    group by c.collectionID, c.key, c.collectionName, parent.key, c.parentCollectionID
    order by
      case when c.parentCollectionID is null then 0 else 1 end asc,
      lower(c.collectionName) asc
  `).map((row) => ({
    collectionKey: String(row.collectionKey),
    name: String(row.name),
    parentCollectionKey: row.parentCollectionKey == null ? null : String(row.parentCollectionKey),
    itemCount: Math.max(0, Number(row.itemCount) || 0),
  }));
}

function queryLocalCollectionItems(db, dataDir, baseAttachmentPath, collectionKey, limit) {
  const query = withOptionalLimit(`
    select distinct
      attachment.itemID as attachmentItemId,
      attachment.key as attachmentKey,
      ia.parentItemID as parentItemId,
      ia.path as rawPath,
      coalesce(parent.key, attachment.key) as itemKey,
      coalesce(parentType.typeName, attachmentType.typeName, 'attachment') as itemType
    from collections c
    join collectionItems ci on ci.collectionID = c.collectionID
    join itemAttachments ia
      on (ia.parentItemID = ci.itemID or ia.itemID = ci.itemID)
      and ${PDF_ATTACHMENT_FILTER}
    join items attachment on attachment.itemID = ia.itemID
    left join items parent on parent.itemID = ia.parentItemID
    left join itemTypes parentType on parentType.itemTypeID = parent.itemTypeID
    left join itemTypes attachmentType on attachmentType.itemTypeID = attachment.itemTypeID
    left join deletedItems deletedAttachment on deletedAttachment.itemID = attachment.itemID
    left join deletedItems deletedParent on deletedParent.itemID = parent.itemID
    where c.key = ?
      and deletedAttachment.itemID is null
      and deletedParent.itemID is null
    order by attachment.dateModified desc
  `, limit);

  return hydrateLocalLibraryItems(db, dataDir, baseAttachmentPath, rows(db, query.sql, [collectionKey, ...query.params]));
}

function queryLocalItemsByKeys(db, dataDir, baseAttachmentPath, itemKeys) {
  if (!Array.isArray(itemKeys) || itemKeys.length === 0) return [];
  const rawRows = [];
  for (let offset = 0; offset < itemKeys.length; offset += HYDRATION_BATCH_SIZE) {
    const chunk = itemKeys.slice(offset, offset + HYDRATION_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const query = `
      select distinct
        attachment.itemID as attachmentItemId,
        attachment.key as attachmentKey,
        ia.parentItemID as parentItemId,
        ia.path as rawPath,
        coalesce(parent.key, attachment.key) as itemKey,
        coalesce(parentType.typeName, attachmentType.typeName, 'attachment') as itemType
      from itemAttachments ia
      join items attachment on attachment.itemID = ia.itemID
      left join items parent on parent.itemID = ia.parentItemID
      left join itemTypes parentType on parentType.itemTypeID = parent.itemTypeID
      left join itemTypes attachmentType on attachmentType.itemTypeID = attachment.itemTypeID
      left join deletedItems deletedAttachment on deletedAttachment.itemID = attachment.itemID
      left join deletedItems deletedParent on deletedParent.itemID = parent.itemID
      where ${PDF_ATTACHMENT_FILTER}
        and deletedAttachment.itemID is null
        and deletedParent.itemID is null
        and (
          parent.key in (${placeholders})
          or attachment.key in (${placeholders})
        )
      order by attachment.dateModified desc
    `;
    rawRows.push(...rows(db, query, [...chunk, ...chunk]));
  }
  return hydrateLocalLibraryItems(db, dataDir, baseAttachmentPath, rawRows);
}

/**
 * 在同一快照会话内反查目标条目（parent key 或 attachment key）的集合归属映射。
 * @returns {Record<string, string[]>}
 */
function queryCollectionKeysByItemKeys(db, itemKeys) {
  const uniqueKeys = [...new Set((Array.isArray(itemKeys) ? itemKeys : []).map(cleanString).filter(Boolean))];
  /** @type {Record<string, string[]>} */
  const mapping = {};
  if (uniqueKeys.length === 0) return mapping;

  for (let offset = 0; offset < uniqueKeys.length; offset += HYDRATION_BATCH_SIZE) {
    const chunk = uniqueKeys.slice(offset, offset + HYDRATION_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const matchRows = rows(db, `
      select distinct
        c.key as collectionKey,
        item.key as directKey,
        attachment.key as attachmentKey,
        parent.key as parentKey
      from collections c
      join collectionItems ci on ci.collectionID = c.collectionID
      join items item on item.itemID = ci.itemID
      left join itemAttachments ia on ia.parentItemID = item.itemID or ia.itemID = item.itemID
      left join items attachment on attachment.itemID = ia.itemID
      left join items parent on parent.itemID = ia.parentItemID
      where item.key in (${placeholders})
        or attachment.key in (${placeholders})
        or parent.key in (${placeholders})
      order by lower(c.collectionName) asc
    `, [...chunk, ...chunk, ...chunk]);

    const chunkSet = new Set(chunk);
    for (const row of matchRows) {
      const collectionKey = cleanString(row.collectionKey);
      if (!collectionKey) continue;
      for (const candidateKey of [row.directKey, row.attachmentKey, row.parentKey]) {
        const key = cleanString(candidateKey);
        if (!key || !chunkSet.has(key)) continue;
        if (!mapping[key]) mapping[key] = [];
        if (!mapping[key].includes(collectionKey)) mapping[key].push(collectionKey);
      }
    }
  }

  return mapping;
}

function localDbOptions(options) {
  return {
    forbiddenWritableRoots: Array.isArray(options?.forbiddenWritableRoots)
      ? options.forbiddenWritableRoots
      : [],
  };
}

async function listLocalCollections(options = {}) {
  return withLocalZoteroDatabase(options.dataDir, (db) => queryLocalCollections(db), localDbOptions(options));
}

function queryLocalLibraryItems(db, dataDir, baseAttachmentPath, limit) {
  const query = withOptionalLimit(`
      select distinct
        attachment.itemID as attachmentItemId,
        attachment.key as attachmentKey,
        ia.parentItemID as parentItemId,
        ia.path as rawPath,
        coalesce(parent.key, attachment.key) as itemKey,
        coalesce(parentType.typeName, attachmentType.typeName, 'attachment') as itemType
      from itemAttachments ia
      join items attachment on attachment.itemID = ia.itemID
      left join items parent on parent.itemID = ia.parentItemID
      left join itemTypes parentType on parentType.itemTypeID = parent.itemTypeID
      left join itemTypes attachmentType on attachmentType.itemTypeID = attachment.itemTypeID
      left join deletedItems deletedAttachment on deletedAttachment.itemID = attachment.itemID
      left join deletedItems deletedParent on deletedParent.itemID = parent.itemID
      where ${PDF_ATTACHMENT_FILTER}
        and deletedAttachment.itemID is null
        and deletedParent.itemID is null
      order by attachment.dateModified desc
    `, limit);

  return hydrateLocalLibraryItems(db, dataDir, baseAttachmentPath, rows(db, query.sql, query.params));
}

async function listLocalLibraryItems(options = {}) {
  return withLocalZoteroDatabase(options.dataDir, (db, dataDir, baseAttachmentPath) => {
    const limit = normalizeLimit(options.limit);
    return queryLocalLibraryItems(db, dataDir, baseAttachmentPath, limit);
  }, localDbOptions(options));
}

async function listLocalCollectionItems(options = {}) {
  const collectionKey = cleanString(options.collectionKey);
  if (!collectionKey) throw new Error('Zotero collection key cannot be empty');

  return withLocalZoteroDatabase(options.dataDir, (db, dataDir, baseAttachmentPath) => {
    const limit = normalizeLimit(options.limit);
    return queryLocalCollectionItems(db, dataDir, baseAttachmentPath, collectionKey, limit);
  }, localDbOptions(options));
}

async function listRelatedNotes(options = {}) {
  const itemKey = cleanString(options.itemKey);
  if (!itemKey) throw new Error('Zotero item key cannot be empty');

  return withLocalZoteroDatabase(options.dataDir, async (db, dataDir, baseAttachmentPath) => {
    const parent = one(db, 'select itemID as itemId from items where key = ? limit 1', [itemKey]);
    if (!parent) return [];

    const noteItems = loadRelatedNoteItems(db, Number(parent.itemId), itemKey);
    const fileNotes = await loadRelatedFileNotes(db, dataDir, baseAttachmentPath, Number(parent.itemId), itemKey);
    return [...noteItems, ...fileNotes];
  }, localDbOptions(options));
}

async function getLocalItemsByKeys(options = {}) {
  const itemKeys = Array.isArray(options.itemKeys)
    ? options.itemKeys.map(cleanString).filter(Boolean)
    : [];
  if (itemKeys.length === 0) return [];

  return withLocalZoteroDatabase(options.dataDir, (db, dataDir, baseAttachmentPath) =>
    queryLocalItemsByKeys(db, dataDir, baseAttachmentPath, itemKeys),
  localDbOptions(options));
}

async function listCollectionKeysByItemKeys(options = {}, itemKeys = []) {
  const keys = Array.isArray(itemKeys) ? itemKeys.map(cleanString).filter(Boolean) : [];
  if (keys.length === 0) return {};
  return withLocalZoteroDatabase(options.dataDir, (db) => queryCollectionKeysByItemKeys(db, keys), localDbOptions(options));
}

function buildSyncCollectionBuckets(candidates, collections, collectionKeysByItemKey) {
  /** @type {Record<string, any[]>} */
  const itemsByCollectionKey = {};
  for (const collection of collections) {
    itemsByCollectionKey[collection.collectionKey] = [];
  }
  /** @type {any[]} */
  const unfiledItems = [];
  /** @type {Map<string, Set<string>>} */
  const seenByCollection = new Map();

  for (const item of candidates) {
    const identity = cleanString(item.attachmentKey) || cleanString(item.localPdfPath) || cleanString(item.itemKey);
    const matchedKeys = [...new Set([
      ...(Array.isArray(collectionKeysByItemKey[item.attachmentKey]) ? collectionKeysByItemKey[item.attachmentKey] : []),
      ...(Array.isArray(collectionKeysByItemKey[item.itemKey]) ? collectionKeysByItemKey[item.itemKey] : []),
    ])];

    if (matchedKeys.length === 0) {
      unfiledItems.push(item);
      continue;
    }

    for (const colKey of matchedKeys) {
      if (!itemsByCollectionKey[colKey]) {
        itemsByCollectionKey[colKey] = [];
      }
      let seen = seenByCollection.get(colKey);
      if (!seen) {
        seen = new Set();
        seenByCollection.set(colKey, seen);
      }
      if (identity && seen.has(identity)) continue;
      if (identity) seen.add(identity);
      itemsByCollectionKey[colKey].push(item);
    }
  }

  return { itemsByCollectionKey, unfiledItems };
}

/**
 * 单次快照内完成同步所需的候选条目、集合树、条目集合归属反查与未归档拆分，
 * 将 O(Collections + 2) 次全库 VACUUM INTO 快照降至 1 次，并带同目录防重入锁。
 */
async function loadLocalSyncSnapshot(options = {}) {
  const itemKeys = Array.isArray(options.itemKeys)
    ? options.itemKeys.map(cleanString).filter(Boolean)
    : [];
  const collectionKey = cleanString(options.collectionKey);
  const includeCollections = options.includeCollections !== false;
  const limit = normalizeLimit(options.limit);

  const resolvedDataDir = resolveLocalZoteroDataDir(options.dataDir);
  const lockKey = syncLockKeyForDir(resolvedDataDir);
  if (activeSyncDataDirs.has(lockKey)) {
    throw Object.assign(
      new Error('Zotero sync is already in progress for this data directory'),
      { code: 'ZOTERO_SYNC_IN_PROGRESS' },
    );
  }
  activeSyncDataDirs.add(lockKey);

  const snapshotsBefore = totalSnapshotsCreated;
  try {
    return await withLocalZoteroDatabase(resolvedDataDir, (db, dataDir, baseAttachmentPath) => {
      let candidates = [];
      if (itemKeys.length > 0) {
        candidates = queryLocalItemsByKeys(db, dataDir, baseAttachmentPath, itemKeys);
      } else if (collectionKey) {
        candidates = queryLocalCollectionItems(db, dataDir, baseAttachmentPath, collectionKey, limit);
      } else {
        candidates = queryLocalLibraryItems(db, dataDir, baseAttachmentPath, limit);
      }

      const snapshotsCreated = totalSnapshotsCreated - snapshotsBefore;
      if (!includeCollections) {
        return {
          candidates,
          allItems: candidates,
          collections: [],
          collectionKeysByItemKey: {},
          itemsByCollectionKey: {},
          unfiledItems: [],
          snapshotsCreated,
        };
      }

      const collections = queryLocalCollections(db);
      if (candidates.length === 0) {
        const { itemsByCollectionKey, unfiledItems } = buildSyncCollectionBuckets([], collections, {});
        return {
          candidates,
          allItems: candidates,
          collections,
          collectionKeysByItemKey: {},
          itemsByCollectionKey,
          unfiledItems,
          snapshotsCreated,
        };
      }

      /** @type {Record<string, string[]>} */
      let collectionKeysByItemKey = {};
      if (collectionKey) {
        for (const item of candidates) {
          if (item.attachmentKey) collectionKeysByItemKey[item.attachmentKey] = [collectionKey];
          if (item.itemKey) collectionKeysByItemKey[item.itemKey] = [collectionKey];
        }
      } else {
        const lookupKeys = [];
        for (const item of candidates) {
          if (item.itemKey) lookupKeys.push(item.itemKey);
          if (item.attachmentKey) lookupKeys.push(item.attachmentKey);
        }
        collectionKeysByItemKey = queryCollectionKeysByItemKeys(db, lookupKeys);
      }

      const { itemsByCollectionKey, unfiledItems } = buildSyncCollectionBuckets(
        candidates,
        collections,
        collectionKeysByItemKey,
      );
      return {
        candidates,
        allItems: candidates,
        collections,
        collectionKeysByItemKey,
        itemsByCollectionKey,
        unfiledItems,
        snapshotsCreated,
      };
    }, localDbOptions(options));
  } finally {
    activeSyncDataDirs.delete(lockKey);
  }
}

async function searchLocalLibraryItems(options = {}) {
  const queryText = cleanString(options.query).toLowerCase();
  const collectionKey = cleanString(options.collectionKey);
  const limit = normalizeLimit(options.limit) ?? 50;

  return withLocalZoteroDatabase(options.dataDir, (db, dataDir, baseAttachmentPath) => {
    const canPushSqlFilter = Boolean(queryText) && !queryText.includes(',') && !queryText.includes('et al');
    const likePattern = `%${escapeSqlLike(queryText)}%`;
    const whereExtra = canPushSqlFilter
      ? `
        and (
          lower(coalesce(parent.key, attachment.key)) like ? escape '\\'
          or exists (
            select 1
            from itemData id
            join fields f on f.fieldID = id.fieldID
            join itemDataValues idv on idv.valueID = id.valueID
            where id.itemID in (coalesce(ia.parentItemID, ia.itemID), ia.itemID)
              and f.fieldName in ('title', 'date', 'DOI')
              and lower(idv.value) like ? escape '\\'
          )
          or exists (
            select 1
            from itemCreators ic
            join creators c on c.creatorID = ic.creatorID
            where ic.itemID = coalesce(ia.parentItemID, ia.itemID)
              and lower(trim(coalesce(c.firstName, '') || ' ' || coalesce(c.lastName, ''))) like ? escape '\\'
          )
        )`
      : '';
    const filterParams = canPushSqlFilter ? [likePattern, likePattern, likePattern] : [];
    const limitClause = (!queryText || canPushSqlFilter) ? '\n        limit ?' : '';
    const limitParams = (!queryText || canPushSqlFilter) ? [limit] : [];

    let sql;
    let params = [];

    if (collectionKey) {
      sql = `
        select distinct
          attachment.itemID as attachmentItemId,
          attachment.key as attachmentKey,
          ia.parentItemID as parentItemId,
          ia.path as rawPath,
          coalesce(parent.key, attachment.key) as itemKey,
          coalesce(parentType.typeName, attachmentType.typeName, 'attachment') as itemType
        from collections c
        join collectionItems ci on ci.collectionID = c.collectionID
        join itemAttachments ia
          on (ia.parentItemID = ci.itemID or ia.itemID = ci.itemID)
          and ${PDF_ATTACHMENT_FILTER}
        join items attachment on attachment.itemID = ia.itemID
        left join items parent on parent.itemID = ia.parentItemID
        left join itemTypes parentType on parentType.itemTypeID = parent.itemTypeID
        left join itemTypes attachmentType on attachmentType.itemTypeID = attachment.itemTypeID
        left join deletedItems deletedAttachment on deletedAttachment.itemID = attachment.itemID
        left join deletedItems deletedParent on deletedParent.itemID = parent.itemID
        where c.key = ?
          and deletedAttachment.itemID is null
          and deletedParent.itemID is null${whereExtra}
        order by attachment.dateModified desc${limitClause}
      `;
      params = [collectionKey, ...filterParams, ...limitParams];
    } else {
      sql = `
        select distinct
          attachment.itemID as attachmentItemId,
          attachment.key as attachmentKey,
          ia.parentItemID as parentItemId,
          ia.path as rawPath,
          coalesce(parent.key, attachment.key) as itemKey,
          coalesce(parentType.typeName, attachmentType.typeName, 'attachment') as itemType
        from itemAttachments ia
        join items attachment on attachment.itemID = ia.itemID
        left join items parent on parent.itemID = ia.parentItemID
        left join itemTypes parentType on parentType.itemTypeID = parent.itemTypeID
        left join itemTypes attachmentType on attachmentType.itemTypeID = attachment.itemTypeID
        left join deletedItems deletedAttachment on deletedAttachment.itemID = attachment.itemID
        left join deletedItems deletedParent on deletedParent.itemID = parent.itemID
        where ${PDF_ATTACHMENT_FILTER}
          and deletedAttachment.itemID is null
          and deletedParent.itemID is null${whereExtra}
        order by attachment.dateModified desc${limitClause}
      `;
      params = [...filterParams, ...limitParams];
    }

    let items = hydrateLocalLibraryItems(db, dataDir, baseAttachmentPath, rows(db, sql, params));

    if (queryText && !canPushSqlFilter) {
      items = items.filter((item) => {
        const titleMatch = item.title && item.title.toLowerCase().includes(queryText);
        const creatorMatch = item.creators && item.creators.toLowerCase().includes(queryText);
        const yearMatch = item.year && item.year.includes(queryText);
        const doiMatch = item.doi && item.doi.toLowerCase().includes(queryText);
        const keyMatch = item.itemKey && item.itemKey.toLowerCase().includes(queryText);
        return titleMatch || creatorMatch || yearMatch || doiMatch || keyMatch;
      });
    }

    return items.slice(0, limit);
  }, localDbOptions(options));
}

module.exports = {
  MAX_RELATED_FILE_NOTE_BYTES,
  candidateLocalZoteroDirs,
  candidateLocalZoteroProfileDirs,
  detectLocalZoteroDataDir,
  escapeSqlLike,
  getLocalZoteroTelemetry,
  hydrateLocalLibraryItems,
  listCollectionKeysByItemKeys,
  listLocalCollections,
  listLocalLibraryItems,
  listLocalCollectionItems,
  listRelatedNotes,
  loadLocalSyncSnapshot,
  getLocalItemsByKeys,
  readBaseAttachmentPath,
  resetLocalZoteroTelemetry,
  resolveLocalAttachmentPath,
  resolveLocalZoteroDataDir,
  searchLocalLibraryItems,
  zoteroPreferenceFiles,
};
