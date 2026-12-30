const fs = require('node:fs');
const { resolveReaderConfigSecrets } = require('./secretStorage.cjs');
const { SECRET_KEYS } = require('../../src/shared/appSettingsContract.cjs');
const { hasUnsafePathSyntax, isUncPath } = require('./pathPolicy.cjs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { openSqliteWithTimeout } = require('./nodeSqlite.cjs');
const {
  snapshotDatabaseInWorker,
} = require('./backupDatabaseSnapshot.cjs');

const MAX_ENTRIES = 200_000;
const MAX_WARNINGS = 1_000;
const VAULT_MANIFEST = '.paperquay-vault.json';
const UNSTABLE_SUFFIXES = ['.tmp', '.part', '.crdownload'];
const FORBIDDEN_OPERATION_PATH_KEYS = new Set([
  'storedPath', 'originalPath', 'stored_path', 'original_path',
  'real', 'library', 'temp', 'destination', 'quarantine',
  'sourcePath', 'newPath', 'absolutePath', 'filePath', 'directory', 'root',
]);

/** @param {unknown} value */
function looksLikeAbsolutePath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\[^\\]+\\[^\\]+/.test(trimmed)) return true;
  if (/^\/\/[^/]+\/[^/]+/.test(trimmed)) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && /^\/(?:[^/\0]+\/?)+$/.test(trimmed)) return true;
  return false;
}

/**
 * Recursively strip machine-local absolute paths and forbidden path fields from JSON values.
 * @param {unknown} value
 * @param {boolean} [isResultRoot]
 * @returns {any}
 */
function scrubOperationValue(value, isResultRoot = false) {
  if (typeof value === 'string') {
    return looksLikeAbsolutePath(value) ? null : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubOperationValue(item, false));
  }
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, any>} */
  const output = {};
  for (const [key, entry] of Object.entries(/** @type {Record<string, any>} */ (value))) {
    if (isResultRoot && key === 'attachments') continue;
    if (FORBIDDEN_OPERATION_PATH_KEYS.has(key)) continue;
    if (key === 'fileName' && typeof entry === 'string' && looksLikeAbsolutePath(entry)) {
      output[key] = path.win32.basename(entry);
      continue;
    }
    if (typeof entry === 'string' && looksLikeAbsolutePath(entry)) continue;
    output[key] = scrubOperationValue(entry, false);
  }
  return output;
}

/** @param {string | null | undefined} raw */
function sanitizeOperationResultJson(raw) {
  if (raw == null || raw === '') return raw ?? null;
  try {
    const parsed = JSON.parse(String(raw));
    return JSON.stringify(scrubOperationValue(parsed, true));
  } catch {
    return '{}';
  }
}

/** @param {string | null | undefined} raw @param {string | null | undefined} status */
function sanitizeOperationRecoveryJson(raw, status) {
  if (status === 'completed') return '{}';
  if (raw == null || raw === '') return '{}';
  try {
    const parsed = JSON.parse(String(raw));
    const scrubbed = scrubOperationValue(parsed, false);
    return JSON.stringify(scrubbed && typeof scrubbed === 'object' ? scrubbed : {});
  } catch {
    return '{}';
  }
}

/**
 * Scrub absolute paths and transient process leases from `pdf_change_operations`
 * (and `pdf_change_operations_archive` if present) inside an open SQLite database.
 * @param {any} db
 */
function scrubPdfChangeOperationsInDb(db) {
  for (const table of ['pdf_change_operations', 'pdf_change_operations_archive']) {
    if (!tableExists(db, table)) continue;
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((/** @type {any} */ col) => col.name));
    const hasLeaseOwner = cols.has('lease_owner');
    const hasLeaseExpires = cols.has('lease_expires_at');
    const rows = db.prepare(`SELECT rowid AS _rowid, status, result_json, recovery_json FROM ${table}`).all();
    const setClauses = ['result_json = ?', 'recovery_json = ?'];
    if (hasLeaseOwner) setClauses.push('lease_owner = NULL');
    if (hasLeaseExpires) setClauses.push('lease_expires_at = NULL');
    const update = db.prepare(`UPDATE ${table} SET ${setClauses.join(', ')} WHERE rowid = ?`);
    for (const row of rows) {
      const nextResult = sanitizeOperationResultJson(row.result_json);
      const nextRecovery = sanitizeOperationRecoveryJson(row.recovery_json, row.status);
      update.run(nextResult, nextRecovery, row._rowid);
    }
  }
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function pushWarning(warnings, warning) {
  if (warnings.length < MAX_WARNINGS) warnings.push(warning);
  else warnings.truncated = (warnings.truncated || 0) + 1;
}

function safeSegment(value, fallback = 'file') {
  let segment = String(value ?? '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex -- 需要匹配并剔除不可见控制字符，保持原有字节级语义
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!segment || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment)) segment = fallback;
  return segment.slice(0, 120);
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.startsWith('/')) return false;
  const parts = value.split('/');
  return parts.every((part) => part && part !== '.' && part !== '..' && !part.includes(':') &&
    !/[. ]$/.test(part) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));
}

function pathInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function realpathOrNull(value) {
  if (!value) return null;
  try {
    return fs.realpathSync.native(value);
  } catch {
    return null;
  }
}

function readJsonFile(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function parseJsonString(value) {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isMineruImage(relative) {
  return /(?:^|\/)images\/|\.(?:pdf|png|jpe?g|webp|gif|bmp|tiff?)$/i.test(relative);
}

function normalizeOptions(options = {}) {
  const preset = ['migration', 'daily', 'custom'].includes(options.preset) ? options.preset : 'migration';
  const compressionLevel = ['fast', 'standard', 'none'].includes(options.compressionLevel)
    ? options.compressionLevel
    : 'standard';
  const excludeSecretsForAgent = options.excludeSecretsForAgent === true;
  return {
    preset,
    includeRag: options.includeRag ?? preset === 'migration',
    includeMineruText: options.includeMineruText ?? options.includeMineruCache ?? options.includeDerived ?? true,
    includeMineruImages: options.includeMineruImages ?? options.includeMineruCache ?? options.includeDerived ?? false,
    includeDerived: options.includeDerived ?? preset === 'migration',
    includeVault: options.includeVault !== false,
    includePdfs: options.includePdfs !== false,
    includeRendererState: excludeSecretsForAgent ? false : options.includeRendererState !== false,
    excludeSecretsForAgent,
    compressionLevel,
    verifyAfterExport: options.selfVerify ?? options.verifyAfterExport ?? true,
  };
}

function createSourceRoots(context, library, config) {
  const settings = library?.settings ?? {};
  const readerSettings = config?.settings ?? {};
  const configured = {
    dataDir: context.appPaths.dataDir,
    libraryStorageDir: cleanString(settings.storageDir),
    translatedPdfDir: cleanString(settings.translatedPdfDir) || null,
    mineruCacheDir: cleanString(readerSettings.mineruCacheDir) || context.appPaths.mineruCacheDir,
    remotePdfDownloadDir: cleanString(readerSettings.remotePdfDownloadDir) || context.appPaths.remotePdfDownloadDir,
    notesVaultDir: cleanString(settings.notesVaultDir) || null,
  };
  const sourceRoots = {};
  const resolvedRoots = {};
  for (const [key, value] of Object.entries(configured)) {
    sourceRoots[key] = value ? path.resolve(value) : null;
    resolvedRoots[key] = realpathOrNull(value);
  }
  return { sourceRoots, resolvedRoots };
}

function identifySourceRoot(filePath, sourceRoots, resolvedRoots) {
  const absolute = path.resolve(filePath);
  const real = realpathOrNull(absolute) || absolute;
  const candidates = [];
  for (const key of Object.keys(sourceRoots)) {
    for (const root of [sourceRoots[key], resolvedRoots[key]]) {
      if (!root) continue;
      const resolved = path.resolve(root);
      if (pathInside(resolved, absolute) || pathInside(resolved, real)) {
        candidates.push({ key, root: resolved, length: resolved.length });
      }
    }
  }
  candidates.sort((left, right) => right.length - left.length);
  if (candidates.length) {
    const selected = candidates[0];
    const relativePath = path.relative(selected.root, pathInside(selected.root, real) ? real : absolute)
      .split(path.sep).join('/');
    if (safeRelativePath(relativePath)) return { sourceRoot: selected.key, relativePath };
  }
  const digest = crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
  return {
    sourceRoot: 'external',
    relativePath: `${digest}/${safeSegment(path.basename(absolute))}`,
  };
}

async function statRegularFile(filePath, warnings, kind, startedAt) {
  let stat;
  try {
    const entry = await fsp.lstat(filePath);
    if (entry.isSymbolicLink()) {
      pushWarning(warnings, { code: 'SYMLINK_IN_ROOT', kind, originalName: safeSegment(path.basename(filePath)) });
      return null;
    }
    if (!entry.isFile()) return null;
    stat = entry;
  } catch (error) {
    const code = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'PERMISSION_DENIED' : 'FILE_MISSING_AT_EXPORT';
    pushWarning(warnings, { code, kind, originalName: safeSegment(path.basename(filePath)) });
    return null;
  }
  const suffix = path.extname(filePath).toLowerCase();
  if (UNSTABLE_SUFFIXES.includes(suffix) || startedAt - stat.mtimeMs < 10_000) {
    pushWarning(warnings, { code: 'FILE_UNSTABLE_AT_EXPORT', kind, originalName: safeSegment(path.basename(filePath)) });
    return null;
  }
  return stat;
}

async function walkFiles(rootDir, { warnings, kind, startedAt, signal, maxEntries = MAX_ENTRIES }) {
  const files = [];
  const stack = [rootDir];
  while (stack.length) {
    if (signal?.aborted) throw Object.assign(new Error('Backup source scan cancelled'), { code: 'CANCELLED' });
    const directory = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      const code = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'PERMISSION_DENIED' : 'FILE_MISSING_AT_EXPORT';
      pushWarning(warnings, { code, kind, originalName: safeSegment(path.basename(directory)) });
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        pushWarning(warnings, { code: 'SYMLINK_IN_ROOT', kind, originalName: safeSegment(entry.name) });
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(absolute);
      } else if (entry.isFile()) {
        const stat = await statRegularFile(absolute, warnings, kind, startedAt);
        if (stat) files.push({ path: absolute, stat });
      }
      if (files.length > maxEntries) throw new Error('Backup package exceeds the entry limit');
    }
  }
  return files;
}

const { loadSqliteVec } = require('../shared/sqliteVec.cjs');

function openReadOnly(databasePath, { rag = false } = {}) {
  const db = openSqliteWithTimeout(databasePath, { readOnly: true, allowExtension: rag });
  if (rag) {
    loadSqliteVec(db, { toggleExtension: true });
  }
  return db;
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name);
  return Boolean(row);
}

function readCountsFast(databasePath, kind) {
  const db = openReadOnly(databasePath, { rag: kind === 'rag' });
  try {
    if (kind === 'library') {
      const counts = {
        papers: Number(db.prepare('SELECT COUNT(*) AS n FROM papers').get().n) || 0,
        attachments: Number(db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n) || 0,
      };
      if (tableExists(db, 'qa_sessions')) {
        counts.qaSessions = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_sessions').get().n) || 0;
      }
      if (tableExists(db, 'qa_messages')) {
        counts.qaMessages = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_messages').get().n) || 0;
      }
      return counts;
    }
    if (kind === 'notes') return {
      notes: Number(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n) || 0,
      noteFolders: Number(db.prepare('SELECT COUNT(*) AS n FROM note_folders').get().n) || 0,
    };
    return {
      ragIndexes: Number(db.prepare('SELECT COUNT(*) AS n FROM rag_indexes').get().n) || 0,
      ragDocuments: Number(db.prepare('SELECT COUNT(DISTINCT document_key) AS n FROM rag_chunks').get().n) || 0,
      ragChunks: Number(db.prepare('SELECT COUNT(*) AS n FROM rag_chunks').get().n) || 0,
    };
  } finally { db.close(); }
}

/**
 * @param {Record<string, any>} args
 * @returns {Record<string, any>}
 */
function makeEntry({ kind, sourcePath, data, sourceRoot, relativePath, packagePath, name, stat, metadata = {}, compression = 'none' }) {
  const size = stat ? stat.size : Buffer.byteLength(data ?? Buffer.alloc(0));
  return {
    kind,
    sourceRoot,
    relativePath,
    packagePath,
    originalName: name || path.basename(relativePath),
    size,
    mtimeMs: stat?.mtimeMs ?? Date.now(),
    compression: /\.(json|md|txt|sqlite)$/i.test(packagePath) ? 'deflate-raw' : compression,
    ...(sourcePath ? { sourcePath } : {}),
    ...(data !== undefined ? { data: Buffer.isBuffer(data) ? data : Buffer.from(data) } : {}),
    ...metadata,
  };
}

// The live library may have changed between the initial estimate and VACUUM INTO.
// Match each exported PDF to the attachment rows in the actual encrypted snapshot.
function snapshotPdfAttachments(snapshotPath) {
  const db = openReadOnly(snapshotPath);
  try {
    if (!tableExists(db, 'paper_pdf_sources')) return null;
    return db.prepare(`
      SELECT paper_id AS paperId, id, kind, stored_path AS storedPath, original_path AS originalPath,
        file_name AS fileName, content_hash AS contentHash, missing
      FROM attachments ORDER BY paper_id, created_at, id
    `).all();
  } finally {
    db.close();
  }
}

function canSnapshotRag(context) {
  return Boolean(context.ragStore?.available && typeof context.ragStore.snapshotTo === 'function');
}

function workerSnapshotOptions(context, signal) {
  const configured = Number(context.backupSnapshotTimeoutMs);
  return {
    signal,
    timeoutMs: Number.isFinite(configured) && configured > 0
      ? Math.trunc(configured)
      : undefined,
    createWorker: typeof context.createBackupSnapshotWorker === 'function'
      ? context.createBackupSnapshotWorker
      : undefined,
  };
}

/** @param {any} context @param {Record<string, any>} [args] */
async function collectBackupSources(context, {
  stagingDir,
  rendererState = {},
  options: rawOptions,
  signal,
  startedAt = Date.now(),
  snapshots = true,
} = {}) {
  const options = normalizeOptions(rawOptions);
  /** @type {any[] & { truncated?: number }} */
  const warnings = [];
  const library = context.store.load();
  const config = readJsonFile(context.appPaths.configPath) || {};
  const { sourceRoots, resolvedRoots } = createSourceRoots(context, library, config);
  const entries = [];
  let counts = {
    papers: Array.isArray(library?.papers) ? library.papers.length : 0,
    attachments: Array.isArray(library?.papers) ? library.papers.reduce((total, paper) => total + (Array.isArray(paper.attachments) ? paper.attachments.length : 0), 0) : 0,
    notes: 0,
    noteFolders: 0,
    ragIndexes: 0,
    ragDocuments: 0,
    ragChunks: 0,
    agentMemoryFiles: 0,
    localStorageKeys: options.includeRendererState ? Object.keys(rendererState || {}).length : 0,
  };

  async function addPathEntry(kind, filePath, packagePath, metadata = {}, compression = 'none', scannedStat = null) {
    const stat = scannedStat ?? await statRegularFile(filePath, warnings, kind, startedAt);
    if (!stat) return null;
    const source = identifySourceRoot(filePath, sourceRoots, resolvedRoots);
    if (entries.length >= MAX_ENTRIES) throw new Error('Backup package exceeds the entry limit');
    const entry = makeEntry({ kind, sourcePath: filePath, sourceRoot: source.sourceRoot, relativePath: source.relativePath, packagePath, name: path.basename(filePath), stat, metadata, compression });
    entries.push(entry);
    return entry;
  }

  async function addMemoryEntry(kind, sourceRoot, relativePath, packagePath, data, metadata = {}, compression = 'deflate-raw') {
    if (!safeRelativePath(relativePath)) throw Object.assign(new Error('Unsafe generated backup source path'), { code: 'UNSAFE_ENTRY_PATH' });
    if (entries.length >= MAX_ENTRIES) throw new Error('Backup package exceeds the entry limit');
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let entry;
    if (snapshots && bytes.length > 8 * 1024 * 1024) {
      const sourcePath = path.join(stagingDir, `.source-${entries.length}.json`);
      const handle = await fsp.open(sourcePath, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const stat = await fsp.stat(sourcePath);
      entry = makeEntry({ kind, sourcePath, sourceRoot, relativePath, packagePath, name: path.posix.basename(relativePath), stat, metadata, compression });
    } else {
      entry = makeEntry({ kind, data: bytes, sourceRoot, relativePath, packagePath, name: path.posix.basename(relativePath), metadata, compression });
    }
    entries.push(entry);
    return entry;
  }

  if (snapshots) {
    await fsp.mkdir(stagingDir, { recursive: true });
    const snapshotsToCreate = [
      ['library', context.appPaths.libraryDatabasePath, 'paperquay-library.sqlite'],
      ['notes', context.appPaths.notesDatabasePath, 'paperquay-notes.sqlite'],
    ];
    for (const [kind, sourcePath, fileName] of snapshotsToCreate) {
      if (signal?.aborted) throw Object.assign(new Error('Backup source scan cancelled'), { code: 'CANCELLED' });
      const targetPath = path.join(stagingDir, fileName);
      // VACUUM + integrity_check 在 worker 线程执行；只读连接产出的快照
      // 同时包含 WAL 中尚未 checkpoint 的最新数据。
      const snapshot = await snapshotDatabaseInWorker({
        sourcePath,
        targetPath,
        kind,
        deep: true,
        ...workerSnapshotOptions(context, signal),
      });
      if (kind === 'library' && typeof context.createBackupSnapshotWorker === 'function') {
        const snapshotDb = openSqliteWithTimeout(targetPath);
        try {
          scrubPdfChangeOperationsInDb(snapshotDb);
        } finally {
          snapshotDb.close();
        }
      }
      counts = { ...counts, ...snapshot.counts };
      const stat = await fsp.stat(targetPath);
      const entry = makeEntry({
        kind: 'database', sourcePath: targetPath, sourceRoot: 'dataDir', relativePath: fileName,
        packagePath: `data/${fileName}`, name: fileName, stat,
        metadata: { databaseKind: kind, schemaVersion: snapshot.userVersion || 1 }, compression: 'none',
      });
      entries.push(entry);
    }
    if (options.includeRag && canSnapshotRag(context)) {
      const targetPath = path.join(stagingDir, 'paperquay-rag.sqlite');
      const snapshot = await snapshotDatabaseInWorker({
        sourcePath: context.appPaths.ragDatabasePath,
        targetPath,
        kind: 'rag',
        deep: false,
        ...workerSnapshotOptions(context, signal),
      });
      counts = { ...counts, ...snapshot.counts };
      const stat = await fsp.stat(targetPath);
      entries.push(makeEntry({
        kind: 'database', sourcePath: targetPath, sourceRoot: 'dataDir', relativePath: 'paperquay-rag.sqlite',
        packagePath: 'data/paperquay-rag.sqlite', name: 'paperquay-rag.sqlite', stat,
        metadata: { databaseKind: 'rag', schemaVersion: snapshot.userVersion || 1 }, compression: 'none',
      }));
    } else if (options.includeRag) {
      pushWarning(warnings, { code: 'RAG_SNAPSHOT_UNAVAILABLE', kind: 'database' });
    }
  } else {
    const ragEligible = canSnapshotRag(context);
    const databaseSources = [
      ['library', context.appPaths.libraryDatabasePath, 'paperquay-library.sqlite'],
      ['notes', context.appPaths.notesDatabasePath, 'paperquay-notes.sqlite'],
      ...(options.includeRag && ragEligible
        ? [['rag', context.appPaths.ragDatabasePath, 'paperquay-rag.sqlite']]
        : []),
    ];
    for (const [databaseKind, sourcePath, fileName] of databaseSources) {
      let size = 0;
      let mtimeMs = 0;
      for (const suffix of ['', '-wal']) {
        try {
          const stat = await fsp.stat(`${sourcePath}${suffix}`);
          if (stat.isFile()) {
            size += stat.size;
            mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
          }
        } catch {}
      }
      if (size === 0) {
        pushWarning(warnings, { code: 'FILE_MISSING_AT_EXPORT', kind: 'database', originalName: fileName });
      } else {
        try { counts = { ...counts, ...readCountsFast(sourcePath, databaseKind) }; }
        catch { pushWarning(warnings, { code: 'DB_COUNT_UNAVAILABLE', kind: 'database', originalName: fileName }); }
      }
      entries.push(makeEntry({
        kind: 'database', sourceRoot: 'dataDir', relativePath: fileName, packagePath: `data/${fileName}`,
        name: fileName, stat: { size, mtimeMs }, metadata: { databaseKind }, compression: 'none',
      }));
    }
    if (options.includeRag && !ragEligible) {
      pushWarning(warnings, { code: 'RAG_SNAPSHOT_UNAVAILABLE', kind: 'database' });
    }
  }

  const normalizedConfig = { ...config };
  normalizedConfig.version = Number(normalizedConfig.version) || 1;
  if (options.excludeSecretsForAgent === true) {
    // Agent 备份安全红线：在调用 resolveReaderConfigSecrets() 之前分叉，
    // 强制清空 secrets、移除 secretsEncrypted、剔除 settings 内全部 SECRET_KEYS，
    // 且绝不读取或写入 renderer/local-storage.json。
    normalizedConfig.settings = {
      ...(normalizedConfig.settings && typeof normalizedConfig.settings === 'object' ? normalizedConfig.settings : {}),
    };
    for (const secretKey of SECRET_KEYS) {
      delete normalizedConfig.settings[secretKey];
    }
    normalizedConfig.secrets = {};
    delete normalizedConfig.secretsEncrypted;
  } else {
    const localSettings = parseJsonString(rendererState?.['paper-reader-settings-v3']);
    const legacySecrets = parseJsonString(rendererState?.['paper-reader-secrets-v1']);
    normalizedConfig.settings = {
      ...(normalizedConfig.settings && typeof normalizedConfig.settings === 'object' ? normalizedConfig.settings : {}),
      ...(localSettings && typeof localSettings === 'object' ? localSettings : {}),
    };
    const secretResolver = typeof context.resolveReaderConfigSecrets === 'function'
      ? context.resolveReaderConfigSecrets
      : resolveReaderConfigSecrets;
    const configSecrets = secretResolver(config, context.appPaths) ?? {};
    normalizedConfig.secrets = {
      ...(legacySecrets && typeof legacySecrets === 'object' ? legacySecrets : {}),
      ...(normalizedConfig.secrets && typeof normalizedConfig.secrets === 'object' ? normalizedConfig.secrets : {}),
      ...configSecrets,
    };
    // 备份容器本身有密码加密；把 secrets 以明文写入备份，才能跨机器恢复。
    delete normalizedConfig.secretsEncrypted;
  }
  normalizedConfig.zoteroLocalDataDir = cleanString(normalizedConfig.zoteroLocalDataDir);
  normalizedConfig.settings.mineruCacheDir = sourceRoots.mineruCacheDir;
  normalizedConfig.settings.remotePdfDownloadDir = sourceRoots.remotePdfDownloadDir;
  await addMemoryEntry('config', 'dataDir', '.settings/paperquay.config.json', 'config/paperquay.config.json', Buffer.from(JSON.stringify(normalizedConfig, null, 2)), { encoding: 'utf8' });
  if (!options.excludeSecretsForAgent && options.includeRendererState) {
    await addMemoryEntry('renderer-local-storage', 'dataDir', 'renderer-local-storage.json', 'renderer/local-storage.json', Buffer.from(JSON.stringify(rendererState || {})), { encoding: 'utf8' });
  }

  const graphPath = path.join(context.appPaths.dataDir, 'paperquay-knowledge-graph-relations.json');
  await addPathEntry('knowledge-graph', graphPath, 'data/knowledge-graph-relations.json', {}, 'deflate-raw');

  if (options.includePdfs) {
    const attachmentSeen = new Set();
    const snapshot = snapshots ? snapshotPdfAttachments(path.join(stagingDir, 'paperquay-library.sqlite')) : null;
    const attachments = snapshot ?? (library?.papers ?? []).flatMap(paper =>
      (paper.attachments ?? []).map(item => ({ ...item, paperId: paper.id })));
    for (const attachment of attachments) {
      const sourcePath = cleanString(attachment?.storedPath);
      if (!sourcePath || attachment?.missing) {
        pushWarning(warnings, { code: 'FILE_MISSING_AT_EXPORT', kind: attachment?.kind === 'translated-pdf' ? 'translated-pdf' : 'library-pdf', originalName: safeSegment(attachment?.fileName || attachment?.name || 'attachment.pdf') });
        continue;
      }
      const kind = attachment?.kind === 'translated-pdf' ? 'translated-pdf' : 'library-pdf';
      const targetRoot = kind === 'translated-pdf' ? 'translated' : 'library';
      const extension = path.extname(sourcePath).slice(0, 12) || '.pdf';
      const entryName = `${safeSegment(attachment.paperId, 'paper')}-${safeSegment(attachment.id, 'attachment')}${extension}`;
      const absolute = path.resolve(sourcePath);
      const dedupeKey = kind + ':' + (process.platform === 'win32' ? absolute.toLowerCase() : absolute);
      if (attachmentSeen.has(dedupeKey)) continue;
      attachmentSeen.add(dedupeKey);
      await addPathEntry(kind, sourcePath, `${targetRoot}/${entryName}`, {
        paperId: String(attachment.paperId), attachmentId: String(attachment.id), fileName: safeSegment(attachment.fileName || path.basename(sourcePath)),
        sourceAbsolutePath: path.resolve(sourcePath),
        originalSourcePath: cleanString(attachment.originalPath) ? path.resolve(attachment.originalPath) : null,
        expectedContentHash: cleanString(attachment.contentHash),
      });
    }
  }

  for (const [kind, directory, extension] of [['parse-edits', 'parse-edits', '.json'], ['screenshots', '.screenshots', '.png']]) {
    if (kind === 'parse-edits' && !options.includeMineruText) continue;
    const root = path.join(context.appPaths.dataDir, directory);
    const info = await fsp.lstat(root).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info || !info.isDirectory()) continue;
    for (const file of await walkFiles(root, { warnings, kind, startedAt, signal })) {
      const relative = path.relative(root, file.path).split(path.sep).join('/');
      if (safeRelativePath(relative) && relative.toLowerCase().endsWith(extension)) {
        await addPathEntry(kind, file.path, `data/${directory}/${relative}`, {}, 'none', file.stat);
      }
    }
  }

  if (options.includeMineruText || options.includeMineruImages) {
    const roots = [
      { key: 'default', value: context.appPaths.mineruCacheDir },
      { key: `custom-${crypto.createHash('sha256').update(String(sourceRoots.mineruCacheDir || '')).digest('hex').slice(0, 8)}`, value: sourceRoots.mineruCacheDir },
    ];
    const scanned = new Set();
    for (const root of roots) {
      if (!root.value || scanned.has(path.resolve(root.value).toLowerCase())) continue;
      scanned.add(path.resolve(root.value).toLowerCase());
      if (isUncPath(root.value) || hasUnsafePathSyntax(root.value)) {
        pushWarning(warnings, { code: 'MINERU_CACHE_NOT_AUTHORIZED', kind: 'mineru', originalName: safeSegment(path.basename(root.value)) });
        continue;
      }
      if (
        root.key !== 'default' &&
        context.pathPolicy &&
        typeof context.pathPolicy.isReadAllowed === 'function' &&
        !context.pathPolicy.isReadAllowed(root.value)
      ) {
        pushWarning(warnings, { code: 'MINERU_CACHE_NOT_AUTHORIZED', kind: 'mineru', originalName: safeSegment(path.basename(root.value)) });
        continue;
      }
      const files = await walkFiles(root.value, { warnings, kind: 'mineru', startedAt, signal });
      for (const file of files) {
        if (context.pathPolicy?.isProtectedMainFile?.(file.path)) {
          continue;
        }
        const relative = path.relative(root.value, file.path).split(path.sep).join('/');
        if (!safeRelativePath(relative)) {
          pushWarning(warnings, { code: 'UNSAFE_SOURCE_PATH', kind: 'mineru', originalName: safeSegment(path.basename(file.path)) });
          continue;
        }
        if (isMineruImage(relative) ? !options.includeMineruImages : !options.includeMineruText) continue;
        await addPathEntry('mineru', file.path, `derived/mineru/${root.key}/${relative}`, {}, 'none', file.stat);
      }
    }
  }

  if (options.includeVault && sourceRoots.notesVaultDir) {
    const vaultDir = sourceRoots.notesVaultDir;
    const manifestPath = path.join(vaultDir, VAULT_MANIFEST);
    const manifest = readJsonFile(manifestPath);
    const files = manifest?.files && typeof manifest.files === 'object' ? manifest.files : {};
    const vaultEntries = [{ relative: VAULT_MANIFEST, kind: 'manifest' }];
    for (const [noteId, value] of Object.entries(files)) {
      const relative = typeof value === 'string' ? value : cleanString(value?.path);
      if (!safeRelativePath(relative)) {
        pushWarning(warnings, { code: 'VAULT_ORPHAN', kind: 'notes-vault', originalName: safeSegment(noteId) });
        continue;
      }
      vaultEntries.push({ relative, kind: 'note', noteId });
    }
    for (const item of vaultEntries) {
      const sourcePath = path.resolve(vaultDir, ...item.relative.split('/'));
      if (!pathInside(vaultDir, sourcePath)) {
        pushWarning(warnings, { code: 'VAULT_ORPHAN', kind: 'notes-vault', originalName: safeSegment(path.basename(item.relative)) });
        continue;
      }
      const entry = await addPathEntry('notes-vault', sourcePath, `notes-vault/${item.relative}`, item.noteId ? { noteId: item.noteId } : {});
      if (!entry && item.kind === 'note') pushWarning(warnings, { code: 'VAULT_ORPHAN', kind: 'notes-vault', originalName: safeSegment(path.basename(item.relative)) });
    }
  }

  if (entries.length > MAX_ENTRIES) throw new Error('Backup package exceeds the entry limit');
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  const flags = {
    includesRag: entries.some((entry) => entry.databaseKind === 'rag'),
    includesDerived: entries.some((entry) => entry.kind === 'mineru'),
    includesVault: entries.some((entry) => entry.kind === 'notes-vault'),
  };
  return {
    entries,
    counts,
    sourceRoots,
    resolvedRoots,
    warnings,
    warningsTruncated: warnings.truncated || 0,
    totalBytes,
    flags,
    options,
  };
}

/** @param {any} context @param {Record<string, any>} [args] */
async function estimateBackupSources(context, { rendererState = {}, options, signal, startedAt = Date.now() } = {}) {
  const result = await collectBackupSources(context, { rendererState, options, signal, startedAt, snapshots: false, stagingDir: '' });
  const breakdown = {
    databases: { entries: 0, totalBytes: 0 },
    pdfs: { entries: 0, totalBytes: 0 },
    rag: { entries: 0, totalBytes: 0 },
    derived: { entries: 0, totalBytes: 0 },
    vault: { entries: 0, totalBytes: 0 },
    rendererState: { entries: 0, totalBytes: 0 },
  };
  for (const entry of result.entries) {
    const group = entry.kind === 'database'
      ? entry.databaseKind === 'rag' ? 'rag' : 'databases'
      : ['library-pdf', 'translated-pdf'].includes(entry.kind) ? 'pdfs'
        : ['mineru', 'parse-edits', 'screenshots'].includes(entry.kind) ? 'derived'
          : entry.kind === 'notes-vault' ? 'vault' : 'rendererState';
    breakdown[group].entries += 1;
    breakdown[group].totalBytes += entry.size;
  }
  return {
    entries: result.entries.length,
    totalBytes: result.totalBytes,
    breakdown,
    counts: result.counts,
    warnings: result.warnings,
    warningsTruncated: result.warningsTruncated,
    options: result.options,
  };
}

module.exports = {
  isMineruImage,
  MAX_ENTRIES,
  MAX_WARNINGS,
  collectBackupSources,
  estimateBackupSources,
  identifySourceRoot,
  looksLikeAbsolutePath,
  normalizeOptions,
  pathInside,
  safeRelativePath,
  safeSegment,
  sanitizeOperationRecoveryJson,
  sanitizeOperationResultJson,
  scrubPdfChangeOperationsInDb,
};
