'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { openSqliteWithTimeout } = require('./nodeSqlite.cjs');
const defaultContainer = require('./backupContainer.cjs');
const { canonicalPath, remapRendererStorage } = require('../../src/shared/rendererStorageRemap.cjs');
const {
  isMineruImage,
  pathInside,
  safeRelativePath,
  safeSegment,
  scrubPdfChangeOperationsInDb,
} = require('./backupSources.cjs');
const { remapQaSessionPathsInDb } = require('./qaSessionStore.cjs');
const { hasUnsafePathSyntax, isUncPath, isWithinRoot } = require('./pathPolicy.cjs');
const { safeRealpathSync } = require('../shared/pathUtils.cjs');
const { AES_SECRET_PREFIX, SAFE_STORAGE_SECRET_PREFIX, encryptSecretValue } = require('./secretStorage.cjs');
const { isDesktopRunMarkerEntryName } = require('./desktopRunMarker.cjs');
const PACKAGE_VERSION = require('../../package.json').version;
const SUPPORTED_SCHEMA = { library: 3, notes: 1, rag: 1 };
const { pendingBackupPath, hasPendingBackupRestore } = require('./backupRestoreMarker.cjs');

const RESTORE_ROOT_NAME = 'PaperQuay-restore';
const PENDING_NAME = 'pending.json';
const VAULT_MANIFEST = '.paperquay-vault.json';
const RESTORE_STAGE_MARKER_FILE = '.paperquay-restore-stage.json';
const VALID_PENDING_STEPS = new Set([
  'prepared',
  'swapping',
  'rebinding',
  'done',
  'rolling-back',
  'rollback-failed',
  'rolled-back',
]);

function codedError(code, message, cause) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareVersion(left, right) {
  const parse = (value) => String(value || '0').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function assertCompatibleManifest(manifest, { appVersion = PACKAGE_VERSION, schemaVersions = SUPPORTED_SCHEMA } = {}) {
  if (!isRecord(manifest) || !Array.isArray(manifest.entries) || !isRecord(manifest.app)) {
    throw codedError('INVALID_PACKAGE', 'Backup manifest is incomplete');
  }
  if (compareVersion(manifest.app.version, appVersion) > 0 || compareVersion(manifest.app.minReaderVersion, appVersion) > 0) {
    throw codedError('UNSUPPORTED_VERSION', 'This backup requires a newer version of PaperQuay');
  }
  for (const [name, supported] of Object.entries(schemaVersions)) {
    const incoming = Number(manifest.schema?.[name] ?? 0);
    if (!Number.isFinite(incoming) || incoming > supported) {
      throw codedError('UNSUPPORTED_VERSION', `Backup ${name} schema is newer than this PaperQuay version`);
    }
  }
  return manifest;
}

function containerFor(context, dependencies) {
  return dependencies?.container || context?.container || defaultContainer;
}

function getAppPaths(context) {
  const appPaths = context?.appPaths || context;
  if (!appPaths || typeof appPaths.dataDir !== 'string' || !path.isAbsolute(appPaths.dataDir)) {
    throw codedError('INVALID_ARGUMENT', 'An absolute appPaths.dataDir is required');
  }
  return appPaths;
}

function rootPaths(appPaths) {
  const dataDir = path.resolve(appPaths.dataDir);
  const userDataDir = path.resolve(appPaths.userDataDir || path.dirname(dataDir));
  return {
    dataDir,
    userDataDir,
    restoreRoot: path.join(userDataDir, RESTORE_ROOT_NAME),
    pendingPath: path.join(userDataDir, RESTORE_ROOT_NAME, PENDING_NAME),
    configPath: appPaths.configPath || path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: appPaths.libraryDatabasePath || path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: appPaths.notesDatabasePath || path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: appPaths.ragDatabasePath || path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: appPaths.mineruCacheDir || path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: appPaths.remotePdfDownloadDir || path.join(dataDir, '.downloads', 'pdfs'),
  };
}

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])]));
}

function pendingChecksum(pending) {
  const { checksum: _checksum, ...fields } = pending;
  return crypto.createHash('sha256').update(JSON.stringify(sortedJson(fields))).digest('hex');
}

function sealPending(pending) {
  return { ...pending, checksum: pendingChecksum(pending) };
}

function validPending(pending) {
  if (!isRecord(pending) || typeof pending.checksum !== 'string' || !/^[a-f0-9]{64}$/i.test(pending.checksum)) return false;
  const actual = Buffer.from(pending.checksum, 'hex');
  const expected = Buffer.from(pendingChecksum(pending), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function readPendingRestoreRecord(pendingPath, fsImpl = fs) {
  let raw;
  try {
    raw = fsImpl.readFileSync(pendingPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (typeof fsImpl.lstatSync === 'function') {
        let entryExists = false;
        try {
          fsImpl.lstatSync(pendingPath);
          entryExists = true;
        } catch (entryError) {
          if (entryError?.code !== 'ENOENT') {
            throw codedError('RESTORE_PENDING_UNREADABLE', 'Cannot inspect PaperQuay-restore/pending.json', entryError);
          }
        }
        if (entryExists) {
          throw codedError('RESTORE_PENDING_UNREADABLE', 'PaperQuay-restore/pending.json exists as an unreadable entry', error);
        }
        let parentStat = null;
        try {
          parentStat = fsImpl.lstatSync(path.dirname(pendingPath));
        } catch (parentError) {
          if (parentError?.code === 'ENOENT') return { state: 'absent', record: null };
          throw codedError('RESTORE_PENDING_UNREADABLE', 'Cannot inspect PaperQuay-restore directory', parentError);
        }
        if (parentStat.isDirectory()) return { state: 'absent', record: null };
        throw codedError('RESTORE_PENDING_UNREADABLE', 'PaperQuay-restore is not a directory', error);
      }
      return { state: 'absent', record: null };
    }
    throw codedError('RESTORE_PENDING_UNREADABLE', 'Cannot read PaperQuay-restore/pending.json', error);
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch (error) {
    throw codedError('RESTORE_PENDING_CORRUPT', 'Cannot parse PaperQuay-restore/pending.json', error);
  }
  if (!validPending(record)) {
    throw codedError('PENDING_CHECKSUM_INVALID', 'Invalid checksum in PaperQuay-restore/pending.json');
  }
  if (!VALID_PENDING_STEPS.has(record.step)) {
    throw codedError('INVALID_RESTORE_STEP', 'Unrecognized pending restore step: ' + String(record.step));
  }
  if (record.version !== 1 || !['import', 'rollback'].includes(record.mode)
    || typeof record.restoreId !== 'string' || !record.restoreId.trim() || !isRecord(record.targets)
    || (record.stagingAssetsDir != null && (typeof record.stagingAssetsDir !== 'string' || !path.isAbsolute(record.stagingAssetsDir)))
    || (record.originalDataDirWasEmpty !== undefined && typeof record.originalDataDirWasEmpty !== 'boolean')
    || ![record.stagingDir, record.stagingDataDir, record.oldDataDir].every(
      (dir) => typeof dir === 'string' && path.isAbsolute(dir))
    || (record.assetStages !== undefined && (!Array.isArray(record.assetStages)
      || !record.assetStages.every((dir) => typeof dir === 'string' && path.isAbsolute(dir))))
    || (record.completedSwaps !== undefined && (!isRecord(record.completedSwaps)
      || typeof record.completedSwaps.dataDir !== 'boolean'))
    || (record.restoreStageMarker !== undefined && typeof record.restoreStageMarker !== 'boolean')
    || (record.rollbackSourceRestoreId !== undefined && record.rollbackSourceRestoreId !== null
      && (typeof record.rollbackSourceRestoreId !== 'string' || !record.rollbackSourceRestoreId.trim()))) {
    throw codedError('RESTORE_PENDING_CORRUPT', 'Invalid restore record in PaperQuay-restore/pending.json');
  }
  return { state: 'present', record };
}

async function syncHandle(handle) {
  try { await handle.sync(); }
  catch (error) {
    if (!(process.platform === 'win32' && error?.code === 'EPERM')) throw error;
  }
}

async function renameWithWindowsRetry(sourcePath, destinationPath) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fsp.rename(sourcePath, destinationPath);
      return;
    } catch (error) {
      const retryable = process.platform === 'win32'
        && (error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES');
      if (!retryable || attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (2 ** attempt)));
    }
  }
}

async function writeJsonAtomic(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const handle = await fsp.open(temporaryPath, 'w', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await syncHandle(handle);
  } finally {
    await handle.close();
  }
  try {
    await renameWithWindowsRetry(temporaryPath, filePath);
  } catch (error) {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
  const directory = await fsp.open(path.dirname(filePath), 'r').catch(() => null);
  if (directory) {
    try { await syncHandle(directory); } finally { await directory.close(); }
  }
}

async function reencryptRestoredConfigSecrets(dataDir) {
  const configPath = path.join(dataDir, '.settings', 'paperquay.config.json');
  if (!(await exists(configPath))) return { encrypted: false };
  const config = JSON.parse(await fsp.readFile(configPath, 'utf8'));
  if (!isRecord(config) || !Object.prototype.hasOwnProperty.call(config, 'secrets')) {
    return { encrypted: false };
  }
  const hasPlaintextSecrets = isRecord(config.secrets) && Object.keys(config.secrets).length > 0;
  if (hasPlaintextSecrets) {
    const encrypted = encryptSecretValue(JSON.stringify(config.secrets), { dataDir });
    if (
      typeof encrypted !== 'string'
      || (!encrypted.startsWith(AES_SECRET_PREFIX) && !encrypted.startsWith(SAFE_STORAGE_SECRET_PREFIX))
    ) {
      throw codedError('RESTORE_APPLY_FAILED', 'Failed to encrypt restored API secrets');
    }
    config.secretsEncrypted = encrypted;
  }
  delete config.secrets;
  await writeJsonAtomic(configPath, config);
  return { encrypted: hasPlaintextSecrets };
}

async function scrubPlaintextSecretsInDir(targetDir) {
  if (!targetDir || !(await exists(targetDir))) return;
  const configPath = path.join(targetDir, '.settings', 'paperquay.config.json');
  if (await exists(configPath)) {
    const config = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    if (isRecord(config) && Object.prototype.hasOwnProperty.call(config, 'secrets')) {
      delete config.secrets;
      await writeJsonAtomic(configPath, config);
    }
  }
  const rendererPath = path.join(targetDir, '.settings', 'renderer-local-storage.json');
  if (await exists(rendererPath)) {
    const rendererState = JSON.parse(await fsp.readFile(rendererPath, 'utf8'));
    if (isRecord(rendererState) && Object.prototype.hasOwnProperty.call(rendererState, 'paper-reader-secrets-v1')) {
      delete rendererState['paper-reader-secrets-v1'];
      await writeJsonAtomic(rendererPath, rendererState);
    }
  }
}

function uniquePreImportPathSync(basePath, stamp) {
  let candidate = `${basePath}.pre-import-${stamp}`;
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${basePath}.pre-import-${stamp}-${counter}`;
    counter += 1;
  }
  return candidate;
}

async function ensureUniquePreImportPath(candidatePath) {
  if (!(await exists(candidatePath))) return candidatePath;
  const match = candidatePath.match(/^(.*\.pre-import-\d+)(?:-\d+)?$/);
  const prefix = match ? match[1] : candidatePath;
  let counter = 1;
  while (await exists(`${prefix}-${counter}`)) counter += 1;
  return `${prefix}-${counter}`;
}

function ensureCompletedSwaps(pending) {
  if (!isRecord(pending.completedSwaps)) {
    pending.completedSwaps = {
      dataDir: false,
      libraryStorageDir: false,
      translatedPdfDir: false,
    };
  } else {
    pending.completedSwaps = {
      dataDir: pending.completedSwaps.dataDir === true,
      libraryStorageDir: pending.completedSwaps.libraryStorageDir === true,
      translatedPdfDir: pending.completedSwaps.translatedPdfDir === true,
    };
  }
  return pending.completedSwaps;
}

function ensureRollbackProgress(pending) {
  if (!isRecord(pending.rollbackProgress)) {
    pending.rollbackProgress = {
      translatedPdfDir: false,
      libraryStorageDir: false,
      dataDir: false,
    };
  } else {
    pending.rollbackProgress = {
      translatedPdfDir: pending.rollbackProgress.translatedPdfDir === true,
      libraryStorageDir: pending.rollbackProgress.libraryStorageDir === true,
      dataDir: pending.rollbackProgress.dataDir === true,
    };
  }
  return pending.rollbackProgress;
}

async function isEmptyOrMarkerOnlyDataDir(dirPath) {
  try {
    const stat = await fsp.lstat(dirPath);
    if (!stat.isDirectory()) return false;
    const entries = await fsp.readdir(dirPath);
    return entries.length === 0 || entries.every((name) => isDesktopRunMarkerEntryName(name));
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function removeEmptyOrMarkerOnlyDataDir(dirPath) {
  if (!(await isEmptyOrMarkerOnlyDataDir(dirPath))) return false;
  const entries = await fsp.readdir(dirPath);
  for (const name of entries) {
    if (!isDesktopRunMarkerEntryName(name)) return false;
    await fsp.rm(path.join(dirPath, name), { force: true });
  }
  await fsp.rmdir(dirPath);
  return true;
}

async function hasExpectedRestoredDataIdentity(dirPath, pending) {
  try {
    if (!(await fsp.lstat(dirPath)).isDirectory()) return false;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (await isEmptyOrMarkerOnlyDataDir(dirPath)) return false;
  if (!isRecord(pending) || typeof pending.restoreId !== 'string' || !pending.restoreId.trim()) return false;
  const isDonePhase = pending.step === 'done' || pending.originalFailure?.failedAtStep === 'done';
  if (pending.mode === 'rollback') {
    if (isDonePhase) {
      const summary = readJsonSync(path.join(dirPath, '.settings', 'restore-summary.json'), null);
      return isRecord(summary) && summary.restoreId === pending.restoreId;
    }
    const stageMarker = readJsonSync(path.join(dirPath, '.settings', RESTORE_STAGE_MARKER_FILE), null);
    if (pending.restoreStageMarker === true) {
      return isRecord(stageMarker)
        && stageMarker.restoreId === pending.restoreId
        && stageMarker.mode === 'rollback';
    }
    if (isRecord(stageMarker) && stageMarker.restoreId === pending.restoreId && stageMarker.mode === 'rollback') {
      return true;
    }
    // Legacy rollback records without restoreStageMarker must still prove identity via the
    // matching PaperQuay pre-import data marker; never accept an arbitrary non-empty directory.
    const expectedSourceDir = typeof pending.restoreDir === 'string' && pending.restoreDir
      ? pending.restoreDir
      : (typeof pending.stagingDataDir === 'string' && pending.stagingDataDir ? pending.stagingDataDir : '');
    if (!expectedSourceDir) return false;
    const preImportMarker = readJsonSync(path.join(dirPath, PRE_IMPORT_MARKER_FILE), null);
    if (
      !isRecord(preImportMarker)
      || preImportMarker.product !== 'PaperQuay'
      || preImportMarker.kind !== 'pre-import-backup'
      || preImportMarker.role !== 'data'
      || typeof preImportMarker.restoreId !== 'string'
      || !preImportMarker.restoreId.trim()
      || typeof preImportMarker.targetPath !== 'string'
      || !preImportMarker.targetPath.trim()
    ) {
      return false;
    }
    if (comparableResolvedPath(preImportMarker.targetPath) !== comparableResolvedPath(expectedSourceDir)) {
      return false;
    }
    if (typeof pending.rollbackSourceRestoreId === 'string' && pending.rollbackSourceRestoreId.trim()) {
      return preImportMarker.restoreId === pending.rollbackSourceRestoreId;
    }
    return true;
  }
  if (pending.mode === 'import' && pending.restoreStageMarker === true) {
    if (!isDonePhase) {
      const stageMarker = readJsonSync(path.join(dirPath, '.settings', RESTORE_STAGE_MARKER_FILE), null);
      return isRecord(stageMarker) && stageMarker.restoreId === pending.restoreId;
    }
    // The marker can already have been removed while finishing the done step.
    const summary = readJsonSync(path.join(dirPath, '.settings', 'restore-summary.json'), null);
    return isRecord(summary) && summary.restoreId === pending.restoreId;
  }
  const candidateArtifacts = [
    path.join(dirPath, 'paperquay-library.sqlite'),
    path.join(dirPath, 'paperquay-notes.sqlite'),
    path.join(dirPath, 'paperquay-rag.sqlite'),
    path.join(dirPath, '.settings', 'paperquay.config.json'),
    path.join(dirPath, PRE_IMPORT_MARKER_FILE),
  ];
  for (const artifact of candidateArtifacts) {
    if (await exists(artifact)) return true;
  }
  return false;
}

async function ensureUniqueSiblingPath(basePath) {
  if (!(await exists(basePath))) return basePath;
  let counter = 1;
  while (await exists(`${basePath}-${counter}`)) counter += 1;
  return `${basePath}-${counter}`;
}

function buildDataPreImportMetadata(pending) {
  return {
    oldLibraryDir: pending.oldLibraryDir || null,
    libraryStorageTarget: pending.targets?.libraryStorageDir || '',
    oldTranslatedPdfDir: pending.oldTranslatedPdfDir || null,
    translatedPdfTarget: pending.targets?.translatedPdfDir || '',
    previous: isRecord(pending.previous) ? { ...pending.previous } : {},
    sizeEstimate: isRecord(pending.sizeEstimate) ? { ...pending.sizeEstimate } : null,
  };
}

function readJsonSync(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

async function retractPublishedPendingIfMatches(pendingPath, restoreId) {
  let pendingState;
  try {
    pendingState = readPendingRestoreRecord(pendingPath);
  } catch {
    // Cannot prove pending.json is absent or owned by another restore; preserve staging fail-closed.
    return true;
  }
  if (pendingState.state === 'absent') return false;
  if (pendingState.record?.restoreId !== restoreId) return false;
  try {
    await fsp.rm(pendingPath, { force: true });
  } catch {}
  try {
    return await exists(pendingPath);
  } catch {
    return true;
  }
}

async function exists(target) {
  try { await fsp.lstat(target); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function manifestSummary(manifest, packageSize) {
  return {
    createdAt: manifest.createdAt || '',
    app: {
      version: manifest.app?.version || '',
      platform: manifest.app?.platform,
      arch: manifest.app?.arch,
    },
    counts: isRecord(manifest.counts) ? manifest.counts : {},
    totalBytes: manifest.entries.reduce((total, entry) => total + (Number(entry.size) || 0), 0),
    packageBytes: packageSize,
    hasRag: manifest.entries.some((entry) => entry.kind === 'database' && entry.databaseKind === 'rag'),
    hasDerived: manifest.entries.some((entry) => entry.kind === 'mineru'),
    hasVault: manifest.entries.some((entry) => entry.kind === 'notes-vault'),
  };
}

async function inspectBackupPackage({ packagePath, password, ...options }, dependencies) {
  const container = containerFor(null, dependencies);
  const inspected = await container.inspectBackupPackage({ packagePath, password });
  const manifest = assertCompatibleManifest(inspected.manifest, options);
  const warnings = Array.isArray(manifest.warnings) ? manifest.warnings.slice() : [];
  return {
    ok: true,
    manifestSummary: manifestSummary(manifest, inspected.packageSize),
    warnings,
  };
}

function validateAbsoluteTarget(value, label) {
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) {
    throw codedError('TARGET_NOT_WRITABLE', `${label} must be an absolute path`);
  }
  // 绝不允许 UNC / 设备路径：realpath 与后续 mkdir 会先触发 SMB 探测或设备访问。
  if (isUncPath(value) || hasUnsafePathSyntax(value)) {
    throw codedError('UNSAFE_DESTINATION', `${label} cannot be a UNC or device path`);
  }
  return path.resolve(value);
}

// 恢复目标只能来自主进程文件对话框。渲染层传入的绝对路径不可信：
// 旧实现会把任意绝对路径（含 UNC 与用户文档）重命名为 .pre-import-* 并写入备份内容。
function authorizedRestoreRoots(authorizedTargets) {
  const roots = [];
  for (const value of Array.isArray(authorizedTargets) ? authorizedTargets : []) {
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) continue;
    if (isUncPath(value) || hasUnsafePathSyntax(value)) continue;
    for (const candidate of [path.resolve(value), realpathOrSelf(value)]) {
      if (candidate && !roots.includes(candidate)) roots.push(candidate);
    }
  }
  return roots;
}

function assertRestoreTargetAuthorized(target, label, roots) {
  if (!target) return;
  const candidates = [path.resolve(target), resolveLinkedParents(target), realpathOrSelf(target)].filter(Boolean);
  if (!roots.some((root) => candidates.some((candidate) => isWithinRoot(candidate, root)))) {
    throw codedError('UNSAFE_DESTINATION', `${label} must be a directory selected through the application dialog`);
  }
}

async function assertNoLinkPath(target) {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) throw codedError('UNSAFE_DESTINATION', 'Import destination contains a symbolic link');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

// 目标路径的父级若经过 junction/符号链接（如 Documents\BaiduSyncdisk → C:\BaiduSyncdisk），
// 先解析成真实路径，再用真实路径做全部安全校验与写入；目标目录自身是链接时保持原样，由 assertNoLinkPath 拒绝。
// 只有父级确实存在链接时才改写路径；没有链接的路径原样保留，
// 避免 realpath 把 8.3 短名（如 RUNNER~1）等写法展开，改变用户选择的目录文本。
function resolveLinkedParents(target) {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  let linkedAncestor = null;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = fs.lstatSync(current); } catch { break; }
    if (stat.isSymbolicLink()) linkedAncestor = index;
  }
  if (linkedAncestor === null) return resolved;
  let ancestor = path.dirname(resolved);
  const remainder = [path.basename(resolved)];
  while (ancestor !== path.dirname(ancestor)) {
    try {
      fs.statSync(ancestor);
      return path.join(fs.realpathSync.native(ancestor), ...remainder);
    } catch {
      remainder.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
  }
  return resolved;
}

function realpathOrSelf(value) {
  if (!value) return '';
  try { return fs.realpathSync.native(value); } catch { return value; }
}

function sourceRootValue(roots, key) {
  const value = roots?.[key];
  if (typeof value !== 'string' || !value.trim() || value.trim() === '.') return null;
  return value.trim();
}

function isWindowsAbsolutePath(value) {
  return typeof value === 'string' && (/^[a-z]:[\\/]/i.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value) || /^\/\/[^/]+\/[^/]+/.test(value));
}

function sourcePathFromRoot(root, relativePath) {
  if (!root || !safeRelativePath(relativePath)) return null;
  const segments = relativePath.split('/');
  return isWindowsAbsolutePath(root)
    ? path.win32.join(root, ...segments)
    : path.posix.join(root, ...segments);
}

function isUnder(candidate, root) {
  return Boolean(root && pathInside(root, candidate));
}

function pathsOverlap(left, right) {
  return Boolean(left && right && (pathInside(left, right) || pathInside(right, left)));
}

function entryOutput(entry, roots) {
  const pkg = String(entry.packagePath || '');
  if (entry.kind === 'parse-edits' || entry.kind === 'screenshots') {
    const folder = entry.kind === 'parse-edits' ? 'parse-edits' : '.screenshots';
    const prefix = 'data/' + folder + '/';
    if (!pkg.startsWith(prefix)) throw codedError('INVALID_PACKAGE', 'Invalid auxiliary file location');
    return { root: roots.stagingDataDir, relativePath: pkg.slice(5) };
  }
  if (entry.kind === 'database') return { root: roots.stagingDataDir, relativePath: pkg.replace(/^data\//, '') };
  if (entry.kind === 'config') return { root: roots.stagingDataDir, relativePath: '.settings/paperquay.config.json' };
  if (entry.kind === 'renderer-local-storage') return { root: roots.stagingDataDir, relativePath: '.settings/renderer-local-storage.json' };
  if (entry.kind === 'knowledge-graph') return { root: roots.stagingDataDir, relativePath: 'paperquay-knowledge-graph-relations.json' };
  if (entry.kind === 'agent-memory') return { root: roots.stagingDataDir, relativePath: pkg.replace(/^data\//, '') };
  if (entry.kind === 'library-pdf') return { root: roots.stagingAssetsDir, relativePath: pkg.replace(/^library\//, 'library/') };
  if (entry.kind === 'translated-pdf') return { root: roots.translatedRoot, relativePath: pkg.replace(/^translated\//, 'translated/') };
  if (entry.kind === 'mineru') {
    if (!pkg.startsWith('derived/mineru/')) throw codedError('INVALID_PACKAGE', 'Invalid MinerU entry location');
    return { root: roots.stagingDir, relativePath: pkg };
  }
  if (entry.kind === 'notes-vault') return { root: roots.vaultRoot, relativePath: pkg.replace(/^notes-vault\//, 'notes-vault/') };
  throw codedError('INVALID_PACKAGE', `Unsupported backup entry kind: ${entry.kind}`);
}

function validateEntryRelative(relativePath) {
  if (!safeRelativePath(relativePath)) throw codedError('UNSAFE_ENTRY_PATH', 'Backup entry path is not a safe relative path');
  return relativePath;
}

function pathsFromRoots(sourceRoots, resolvedRoots, sourceName, relativePath) {
  if (!safeRelativePath(relativePath)) return [];
  return [sourceRootValue(sourceRoots, sourceName), sourceRootValue(resolvedRoots, sourceName)]
    .filter((root, index, roots) => root && roots.indexOf(root) === index)
    .map((root) => sourcePathFromRoot(root, relativePath))
    .filter(Boolean);
}

function makeRootMap(manifest, targets) {
  const map = {};
  const newRoots = {
    dataDir: targets.dataDir,
    libraryStorageDir: targets.libraryStorageDir,
    translatedPdfDir: targets.translatedPdfDir,
    mineruCacheDir: targets.mineruCacheDir,
    remotePdfDownloadDir: targets.remotePdfDownloadDir,
    notesVaultDir: targets.notesVaultDir,
  };
  for (const rootSet of [manifest.sourceRoots || {}, manifest.resolvedRoots || {}]) {
    for (const [key, value] of Object.entries(rootSet)) {
      const sourcePath = sourceRootValue({ [key]: value }, key);
      const destination = newRoots[key];
      if (sourcePath && typeof destination === 'string' && destination) map[sourcePath] = destination;
    }
  }
  return map;
}

function addMappedPath(pathMap, value, rootMap) {
  if (typeof value !== 'string' || !value) return;
  const mapped = mapByRoot(value, rootMap);
  if (mapped && mapped !== value) pathMap[value] = mapped;
}

function canonicalKey(value) {
  if (typeof value !== 'string' || !value) return '';
  const windows = isWindowsAbsolutePath(value);
  return canonicalPath(windows ? path.win32.normalize(value) : path.posix.normalize(value), windows);
}

// 包内条目给出的精确映射必须优先于由阅读历史按根推导的映射。
// 推导值只换根、保留原文件名，而包内 PDF 已改名为 <paperId>-<attachmentId>.pdf；
// 若推导值覆盖精确值（含大小写/分隔符不同的同一路径），附件会被绑到不存在的文件。
function mergeEntryPathMap(derivedPathMap, entryPathMap) {
  const entryKeys = new Set(Object.keys(entryPathMap || {}).map(canonicalKey));
  const merged = {};
  for (const [source, target] of Object.entries(derivedPathMap || {})) {
    if (!entryKeys.has(canonicalKey(source))) merged[source] = target;
  }
  return Object.assign(merged, entryPathMap || {});
}

function createCanonicalLookup(pathMap) {
  const index = new Map();
  for (const [source, target] of Object.entries(pathMap || {})) {
    const key = canonicalKey(source);
    if (key && typeof target === 'string' && target && !index.has(key)) index.set(key, target);
  }
  return (value) => index.get(canonicalKey(value)) || null;
}

// stage 阶段已用 pathMap/rootMap 映射过阅读状态；这里只按数据库最终改绑结果补一次精确改写，
// 然后清空映射表，避免 preload 再映射一次（映射非幂等，源根与目标根嵌套时会多嵌一层）。
function finalizeRendererPayload(payload, reboundPaths) {
  if (!isRecord(payload) || !isRecord(payload.state)) return payload;
  const rebound = isRecord(reboundPaths) ? reboundPaths : {};
  const remapped = Object.keys(rebound).length
    ? remapRendererStorage(payload.state, {
      pathMap: rebound,
      rootMap: {},
      platform: process.platform,
      hasMineruCache: payload.hasMineruCache === true,
    })
    : { state: payload.state, warnings: [] };
  return {
    ...payload,
    state: remapped.state,
    pathMap: {},
    rootMap: {},
    warnings: [...(Array.isArray(payload.warnings) ? payload.warnings : []), ...remapped.warnings],
  };
}


/**
 * PaddleOCR-VL 已退役：旧备份的解析引擎配置统一归一到 MinerU。
 *
 * 只规范化暂存副本，原始 .pqbackup 文件保持原样；重复执行无副作用。
 */
function stripRetiredParserSettings(config, rendererState) {
  if (isRecord(config?.settings)) {
    delete config.settings.parseProvider;
    delete config.settings.paddleOcrApiBaseUrl;
    delete config.settings.agentModelPresetId;
    if (isRecord(config.settings.modelRuntimeConfigs)) {
      delete config.settings.modelRuntimeConfigs.agent;
    }
  }

  if (isRecord(config?.secrets)) {
    delete config.secrets.paddleOcrApiToken;
  }

  if (!isRecord(rendererState)) return;

  for (const key of ['paper-reader-settings-v3']) {
    const raw = rendererState[key];

    if (typeof raw !== 'string' || !raw.trim()) continue;

    try {
      const parsed = JSON.parse(raw);

      if (!isRecord(parsed)) continue;
      delete parsed.parseProvider;
      delete parsed.paddleOcrApiBaseUrl;
      delete parsed.agentModelPresetId;
      if (isRecord(parsed.modelRuntimeConfigs)) delete parsed.modelRuntimeConfigs.agent;
      rendererState[key] = JSON.stringify(parsed);
    } catch {
      // 保留无法解析的旧值，由渲染端加载时兜底。
    }
  }

  delete rendererState['paperquay-agent-history-v1'];

  const secrets = rendererState['paper-reader-secrets-v1'];

  if (isRecord(secrets)) {
    delete secrets.paddleOcrApiToken;
  }
}

function collectHistoryRecordPaths(record, pathMap, rootMap) {
  if (!isRecord(record)) return;
  for (const [object, fields] of [[record.document, ['localPdfPath', 'translatedPdfPath']], [record, ['lastPdfPath', 'lastMineruPath']]]) {
    if (isRecord(object)) for (const field of fields) addMappedPath(pathMap, object[field], rootMap);
  }
  const sessions = Array.isArray(record.qaSessions) ? record.qaSessions : [];
  for (const session of sessions) collectAttachmentPaths(session?.messages, pathMap, rootMap);
  collectAttachmentPaths(record.qaMessages, pathMap, rootMap);
  addMappedLocalSource(pathMap, record.paperSummarySourceKey, rootMap, true);
  for (const field of ['pdfScrollPositions', 'pdfReadingHeatmaps']) {
    const sourceMap = record[field];
    if (!isRecord(sourceMap)) continue;
    for (const [key, value] of Object.entries(sourceMap)) {
      addMappedLocalSource(pathMap, key, rootMap);
      if (isRecord(value)) addMappedLocalSource(pathMap, value.sourceKey, rootMap);
    }
  }
}

function buildRendererExactPathMap(state, rootMap, existingPathMap = {}) {
  const pathMap = {};
  const history = readJsonValue(state?.['paper-reader-paper-history-v1']);
  if (isRecord(history)) {
    for (const record of Object.values(history)) {
      collectHistoryRecordPaths(record, pathMap, rootMap);
    }
  }
  if (isRecord(state)) {
    for (const [key, rawValue] of Object.entries(state)) {
      if (!key.startsWith('paper-reader-paper-history-v2:')) continue;
      const record = readJsonValue(rawValue);
      collectHistoryRecordPaths(record, pathMap, rootMap);
    }
  }
  const settings = readJsonValue(state?.['paper-reader-settings-v3']);
  if (isRecord(settings)) {
    addMappedPath(pathMap, settings.mineruCacheDir, rootMap);
    addMappedPath(pathMap, settings.remotePdfDownloadDir, rootMap);
  }
  return mergeEntryPathMap(pathMap, existingPathMap);
}

function readJsonValue(value) {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function collectAttachmentPaths(messages, pathMap, rootMap) {
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.attachments)) continue;
    for (const attachment of message.attachments) addMappedPath(pathMap, attachment?.filePath, rootMap);
  }
}

function addMappedLocalSource(pathMap, sourceKey, rootMap, composite = false) {
  if (typeof sourceKey !== 'string') return;
  let prefix = '';
  let sourcePath = sourceKey;
  if (composite) {
    const marker = '::pdf-text::local:';
    const index = sourceKey.indexOf(marker);
    if (index < 0) {
      addMappedLocalSource(pathMap, sourceKey, rootMap);
      return;
    }
    prefix = sourceKey.slice(0, index + marker.length);
    sourcePath = sourceKey.slice(index + marker.length);
  } else if (sourceKey.startsWith('local:')) {
    prefix = 'local:';
    sourcePath = sourceKey.slice(prefix.length);
  } else return;
  const mapped = mapByRoot(sourcePath, rootMap);
  if (mapped && mapped !== sourcePath) pathMap[sourcePath] = mapped;
}

function deriveEntryMaps(manifest, targets, warnings) {
  const pathMap = {};
  for (const entry of manifest.entries) {
    if (!['library-pdf', 'translated-pdf', 'mineru', 'notes-vault'].includes(entry.kind)) continue;
    const oldPaths = pathsFromRoots(manifest.sourceRoots, manifest.resolvedRoots, entry.sourceRoot, entry.relativePath);
    let newPath = null;
    if (entry.kind === 'library-pdf') newPath = path.join(targets.libraryStorageDir, path.basename(entry.packagePath));
    else if (entry.kind === 'translated-pdf') newPath = path.join(targets.translatedPdfDir, path.basename(entry.packagePath));
    else if (entry.kind === 'mineru') {
      const relative = String(entry.packagePath).replace(/^derived\/mineru\/(?:default|custom-[^/]+)\//, '');
      if (safeRelativePath(relative)) newPath = path.join(targets.mineruCacheDir, ...relative.split('/'));
    } else if (entry.kind === 'notes-vault' && targets.notesVaultDir) newPath = path.join(targets.notesVaultDir, ...String(entry.packagePath).replace(/^notes-vault\//, '').split('/'));
    if (newPath) {
      for (const oldPath of oldPaths) pathMap[oldPath] = newPath;
      if (typeof entry.sourceAbsolutePath === 'string' && (path.isAbsolute(entry.sourceAbsolutePath) || isWindowsAbsolutePath(entry.sourceAbsolutePath))) {
        pathMap[entry.sourceAbsolutePath] = newPath;
      }
    }
  }
  if (!targets.notesVaultDir && manifest.entries.some((entry) => entry.kind === 'notes-vault')) {
    warnings.push('Vault entries were not restored because no notes vault target was selected.');
  }
  return pathMap;
}

// 按 attachmentId 记录每个附件在目标机上的安装位置，改绑不依赖 stored_path 文本。
function deriveAttachmentMap(manifest, targets) {
  const attachmentMap = Object.create(null);
  for (const entry of manifest.entries) {
    if (!['library-pdf', 'translated-pdf'].includes(entry.kind) || !entry.attachmentId) continue;
    const directory = entry.kind === 'library-pdf' ? targets.libraryStorageDir : targets.translatedPdfDir;
    if (directory) attachmentMap[String(entry.attachmentId)] = path.join(directory, path.basename(String(entry.packagePath)));
  }
  return attachmentMap;
}

// 与导出端命名一致：<safeSegment(paperId)>-<safeSegment(attachmentId)><ext>（backupSources.cjs）。
function renamedAttachmentPath(attachment, targets) {
  const directory = attachment.kind === 'translated-pdf' ? targets.translatedPdfDir : targets.libraryStorageDir;
  if (!directory || !attachment.paper_id || !attachment.id) return null;
  const extension = path.extname(String(attachment.stored_path || '')).slice(0, 12) || '.pdf';
  return path.join(directory, `${safeSegment(attachment.paper_id, 'paper')}-${safeSegment(attachment.id, 'attachment')}${extension}`);
}

function isRegularFile(filePath) {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

const { loadSqliteVec } = require('../shared/sqliteVec.cjs');

function openDatabase(filePath, { rag = false, readOnly = false } = {}) {
  const db = openSqliteWithTimeout(filePath, { readOnly, allowExtension: rag });
  if (rag) {
    loadSqliteVec(db, { toggleExtension: true });
  }
  return db;
}

function checkIntegrity(filePath, { rag = false, deep = true } = {}) {
  const db = openDatabase(filePath, { rag, readOnly: true });
  try {
    const row = db.prepare(deep ? 'PRAGMA integrity_check' : 'PRAGMA quick_check').get();
    if (!row || Object.values(row)[0] !== 'ok') throw codedError('DB_INTEGRITY_FAILED', `Database integrity check failed: ${path.basename(filePath)}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name);
  return Boolean(row);
}

function countDatabase(db, kind) {
  const count = (sql) => Number(db.prepare(sql).get().n) || 0;
  if (kind === 'library') {
    const counts = {
      papers: count('SELECT COUNT(*) AS n FROM papers'),
      attachments: count('SELECT COUNT(*) AS n FROM attachments'),
    };
    if (tableExists(db, 'qa_sessions')) {
      counts.qaSessions = count('SELECT COUNT(*) AS n FROM qa_sessions');
    }
    if (tableExists(db, 'qa_messages')) {
      counts.qaMessages = count('SELECT COUNT(*) AS n FROM qa_messages');
    }
    return counts;
  }
  if (kind === 'notes') return { notes: count('SELECT COUNT(*) AS n FROM notes'), noteFolders: count('SELECT COUNT(*) AS n FROM note_folders') };
  return {
    ragIndexes: count('SELECT COUNT(*) AS n FROM rag_indexes'),
    ragDocuments: count('SELECT COUNT(DISTINCT document_key) AS n FROM rag_chunks'),
    ragChunks: count('SELECT COUNT(*) AS n FROM rag_chunks'),
  };
}

function compareCounts(actual, expected) {
  if (!isRecord(expected)) return;
  for (const [key, value] of Object.entries(actual)) {
    if (
      expected[key] !== undefined &&
      expected[key] !== null &&
      Number.isFinite(Number(expected[key])) &&
      Number(expected[key]) !== value
    ) {
      throw codedError('DB_INTEGRITY_FAILED', `Backup count mismatch for ${key}`);
    }
  }
}

function validateDatabases(manifest, roots, { deepRag = false } = {}) {
  const counts = {};
  const databaseEntries = manifest.entries.filter((item) => item.kind === 'database');
  const databaseKinds = databaseEntries.map((entry) => entry.databaseKind);
  for (const required of ['library', 'notes']) {
    if (databaseKinds.filter((kind) => kind === required).length !== 1) {
      throw codedError('DB_INTEGRITY_FAILED', `Backup must contain exactly one ${required} database`);
    }
  }
  if (databaseKinds.filter((kind) => kind === 'rag').length > 1) throw codedError('INVALID_PACKAGE', 'Backup contains duplicate RAG databases');
  for (const entry of databaseEntries) {
    const kind = entry.databaseKind;
    if (!['library', 'notes', 'rag'].includes(kind)) throw codedError('INVALID_PACKAGE', 'Database entry has an unknown databaseKind');
    const databasePath = path.join(roots.stagingDataDir, ...String(entry.packagePath).replace(/^data\//, '').split('/'));
    if (!fs.existsSync(databasePath)) throw codedError('DB_INTEGRITY_FAILED', `Missing ${kind} database`);
    const db = checkIntegrity(databasePath, { rag: kind === 'rag', deep: kind !== 'rag' || deepRag });
    try {
      const databaseCounts = countDatabase(db, kind);
      compareCounts(databaseCounts, manifest.counts);
      Object.assign(counts, databaseCounts);
    } finally {
      db.close();
    }
  }
  if (!counts.papers && manifest.counts?.papers) throw codedError('DB_INTEGRITY_FAILED', 'Library database is missing');
  if (!counts.notes && manifest.counts?.notes) throw codedError('DB_INTEGRITY_FAILED', 'Notes database is missing');
  return counts;
}

function dbTransaction(db, callback) {
  db.exec('BEGIN IMMEDIATE');
  try { callback(); db.exec('COMMIT'); } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}

// A restored snapshot has a different filesystem history, even at the same database path.
// Retain the journal for audit without exposing old cleanup work to startup or request retries,
// and scrub all machine-local absolute paths from both live and archived operation rows.
function archivePendingPdfChanges(db) {
  scrubPdfChangeOperationsInDb(db);
  if (!tableExists(db, 'pdf_change_operations') ||
      !db.prepare("SELECT 1 FROM pdf_change_operations WHERE status IN ('preparing','committed') LIMIT 1").get()) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS pdf_change_operations_archive AS
      SELECT * FROM pdf_change_operations WHERE 0;
  `);
  const sourceCols = db.prepare('PRAGMA table_info(pdf_change_operations)').all().map((/** @type {any} */ c) => c.name);
  const archiveCols = new Set(db.prepare('PRAGMA table_info(pdf_change_operations_archive)').all().map((/** @type {any} */ c) => c.name));
  for (const col of sourceCols) {
    if (!archiveCols.has(col)) {
      const def = col === 'lease_expires_at' || col === 'created_at' ? 'INTEGER' : 'TEXT';
      db.exec(`ALTER TABLE pdf_change_operations_archive ADD COLUMN ${col} ${def}`);
      archiveCols.add(col);
    }
  }
  const sharedCols = sourceCols.filter((col) => archiveCols.has(col));
  const colList = sharedCols.join(', ');
  db.exec(`
    INSERT INTO pdf_change_operations_archive (${colList})
      SELECT ${colList} FROM pdf_change_operations WHERE status IN ('preparing', 'committed');
    DELETE FROM pdf_change_operations WHERE status IN ('preparing', 'committed');
  `);
  scrubPdfChangeOperationsInDb(db);
}

// Older exporters deduplicated bytes by export directory and stored path. Never infer
// a shared file from a historical import path, a renderer alias or a matching basename.
function sharedPdfKey(attachment) {
  const folder = attachment.kind === 'translated-pdf' ? 'translated' : 'library';
  return folder + ':' + canonicalKey(attachment.stored_path);
}

function updateLibraryPaths(databasePath, { targets, pathMap, attachmentMap = {}, verifiedPdfs = {}, warnings }) {
  const db = openDatabase(databasePath);
  const lookup = createCanonicalLookup(pathMap);
  const rebound = {};
  const counts = { attachmentsRestored: 0, attachmentsUnresolved: 0, attachmentsNotInPackage: 0 };
  try {
    dbTransaction(db, () => {
      const settings = Object.fromEntries(db.prepare('SELECT key, value_json FROM library_settings').all().map((row) => {
        try { return [row.key, JSON.parse(String(row.value_json))]; } catch { return [row.key, null]; }
      }));
      settings.storageDir = targets.libraryStorageDir;
      settings.translatedPdfDir = targets.translatedPdfDir;
      settings.notesVaultDir = targets.notesVaultDir || '';
      settings.zoteroLocalDataDir = '';
      settings.folderWatchEnabled = false;
      delete settings.backupEnabled;
      const writeSetting = db.prepare('INSERT INTO library_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json');
      for (const [key, value] of Object.entries(settings)) writeSetting.run(key, JSON.stringify(value));

      archivePendingPdfChanges(db);
      const versioned = tableExists(db, 'paper_pdf_sources');
      const attachments = db.prepare('SELECT id, paper_id, kind, stored_path, original_path, content_hash, file_size, missing FROM attachments').all();
      const packaged = new Map();
      for (const item of attachments) {
        if (item.stored_path && !item.missing && Object.hasOwn(attachmentMap, String(item.id))) {
          packaged.set(sharedPdfKey(item), item.id);
        }
      }
      const fillSourceHash = versioned ? db.prepare(`UPDATE paper_pdf_sources SET content_hash=?
        WHERE paper_id=? AND primary_attachment_id=? AND COALESCE(content_hash, '')=''`) : null;
      const markMissing = db.prepare('UPDATE attachments SET missing=1 WHERE id=?');
      const update = db.prepare('UPDATE attachments SET stored_path=?, relative_path=?, file_size=?, missing=?, original_path=?, content_hash=? WHERE id=?');
      for (const attachment of attachments) {
        const storedPath = String(attachment.stored_path || '');
        const entryId = Object.hasOwn(attachmentMap, String(attachment.id)) ? String(attachment.id)
          : !attachment.missing && packaged.get(sharedPdfKey(attachment));
        const fromEntry = entryId ? attachmentMap[entryId] : null;
        const fromPath = versioned ? null : lookup(storedPath);
        const fromRename = versioned ? null : renamedAttachmentPath(attachment, targets);
        const fromRoot = versioned ? null : mapByRoot(storedPath, targets.rootMap);
        // 依次尝试：包内条目 → 规范化路径映射 → 导出端改名规则 → 按根映射；取第一个实际存在的文件。
        // 0.4.19 写下的 pending.pathMap 可能已被阅读历史污染，改名规则兜底可绕过。
        const candidates = [fromEntry, fromPath, fromRename, fromRoot].filter(Boolean);
        const resolvedPath = candidates.find(isRegularFile) || null;
        const mappedPath = resolvedPath || fromEntry || fromPath || fromRoot || storedPath;
        const stat = resolvedPath ? fs.statSync(resolvedPath) : null;
        const verified = entryId && verifiedPdfs[entryId];
        const unchanged = stat && resolvedPath === fromEntry && verified?.sha256
          && verified.size === stat.size && verified.mtimeMs === stat.mtimeMs && verified.ino === stat.ino;
        const mappedHash = unchanged ? verified.sha256 : stat ? hashFile(mappedPath) : null;
        const contentHash = String(attachment.content_hash || mappedHash || '');
        if (mappedHash && contentHash.toLowerCase() !== mappedHash) {
          warnings.push({ code: 'CONTENT_HASH_MISMATCH', kind: 'attachment', detail: String(attachment.id) });
          if (versioned && /^[a-f0-9]{64}$/i.test(contentHash)) {
            // Keep the original evidence and the extracted file, but never activate unrelated bytes.
            counts.attachmentsUnresolved += 1;
            markMissing.run(attachment.id);
            continue;
          }
        }
        if (stat) counts.attachmentsRestored += 1;
        else if (!fromEntry && !fromPath) {
          counts.attachmentsNotInPackage += 1;
          warnings.push({ code: 'NOT_IN_PACKAGE', kind: attachment.kind === 'translated-pdf' ? 'translated-pdf' : 'library-pdf', detail: String(attachment.id) });
        } else {
          counts.attachmentsUnresolved += 1;
          warnings.push({ code: 'ATTACHMENT_UNRESOLVED', kind: attachment.kind === 'translated-pdf' ? 'translated-pdf' : 'library-pdf', detail: String(attachment.id) });
        }
        if (resolvedPath) {
          for (const previous of [storedPath, fromPath, fromRoot]) {
            if (previous && previous !== resolvedPath) rebound[previous] = resolvedPath;
          }
        }
        const originalPath = versioned ? attachment.original_path
          : lookup(attachment.original_path) || mapByRoot(attachment.original_path, targets.rootMap) || attachment.original_path;
        const relative = stat && pathInside(targets.libraryStorageDir, mappedPath) ? path.relative(targets.libraryStorageDir, mappedPath).split(path.sep).join('/') : null;
        // file_name 保留原值：包内改名只是为了避免冲突，不应改变界面显示的文件名。
        update.run(mappedPath, relative, stat?.size ?? attachment.file_size ?? 0, stat ? 0 : 1, originalPath || null, contentHash || null, attachment.id);
        if (contentHash) fillSourceHash?.run(contentHash, attachment.paper_id, attachment.id);
      }

      // 同步重映射 qa_sessions / qa_messages 中的本机路径引用（standalone:<path>、附件 filePath、引用 documentKey），
      // 保留 native-library:<paperId> 与 scope_paper_ids_json 文献 ID 一致。
      const qaPathLookup = createCanonicalLookup({ ...rebound, ...pathMap });
      remapQaSessionPathsInDb(db, {
        lookup: qaPathLookup,
        mapByRoot: (value) => mapByRoot(value, targets.rootMap),
      });
    });
  } finally { db.close(); }
  return { rebound, counts };
}

function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes;
    while ((bytes = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
  } finally { fs.closeSync(descriptor); }
  return hash.digest('hex');
}

function mapByRoot(filePath, rootMap) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const entries = Object.entries(rootMap || {}).filter(([source, target]) => source && target).sort((a, b) => b[0].length - a[0].length);
  for (const [source, target] of entries) {
    const windows = isWindowsAbsolutePath(source);
    const normalize = (value) => windows ? value.replace(/[\\/]/g, '\\\\') : value;
    const comparablePath = normalize(filePath);
    const comparableRoot = normalize(source);
    const equalPath = windows ? comparablePath.toLowerCase() === comparableRoot.toLowerCase() : comparablePath === comparableRoot;
    if (equalPath) return target;
    const prefixRoot = comparableRoot.replace(/[\\/]+$/, '');
    const prefix = `${prefixRoot}\\`;
    const matches = windows
      ? comparablePath.toLowerCase().startsWith(prefix.toLowerCase())
      : comparablePath.startsWith(`${prefixRoot}/`);
    if (!matches) continue;
    const remainder = comparablePath.slice(prefix.length).split(/[\\/]+/).filter(Boolean);
    return path.join(target, ...remainder);
  }
  return null;
}

function isExistingDirectory(value) {
  try { return fs.statSync(value).isDirectory() && fs.readdirSync(value).length > 0; } catch { return false; }
}

async function nearestExistingDirectory(value) {
  let current = path.resolve(value);
  while (true) {
    try {
      if ((await fsp.stat(current)).isDirectory()) return current;
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function availableBytes(directory) {
  try {
    const stats = await fsp.statfs(directory);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch { return null; }
}

async function assertImportDiskSpace(base, targets, manifest) {
  const oldDataBytes = await directorySizeAsync(base.dataDir);
  const totals = new Map([[base.dataDir, oldDataBytes]]);
  const assetRoots = {
    'library-pdf': targets.libraryStorageDir,
    'translated-pdf': targets.translatedPdfDir,
    'notes-vault': targets.notesVaultDir,
  };
  for (const entry of manifest.entries) {
    if (entry.kind === 'notes-vault' && !targets.notesVaultDir) continue;
    const destination = assetRoots[entry.kind] || base.dataDir;
    totals.set(destination, (totals.get(destination) || 0) + entry.size);
  }
  const volumes = new Map();
  for (const [destination, bytes] of totals) {
    const root = await nearestExistingDirectory(destination);
    const { dev } = await fsp.stat(root);
    volumes.set(dev, { root, required: (volumes.get(dev)?.required ?? 1024 ** 3) + bytes });
  }
  for (const { root, required } of volumes.values()) {
    const free = await availableBytes(root);
    if (free !== null && free < required) {
      throw codedError('DISK_FULL', `Insufficient space on ${root}: need ${required} bytes`);
    }
  }
  return { oldDataBytes };
}

function remapAuxiliaryHashes(manifest, pathMap, dataDir) {
  const auxiliary = manifest.entries.filter((entry) => ['parse-edits', 'screenshots'].includes(entry.kind));
  if (!auxiliary.length) return new Map();
  const hashes = new Map();
  const wanted = new Set(auxiliary.flatMap((entry) => entry.packagePath.match(/[a-f0-9]{64}/g) || []));
  const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
  for (const [source, destination] of Object.entries(pathMap)) {
    if (hashes.size === wanted.size) break;
    const windows = isWindowsAbsolutePath(source);
    const parent = windows ? path.win32.dirname(source) : path.posix.dirname(source);
    for (const [before, after] of [[source, destination], [parent, path.dirname(destination)]]) {
      const key = digest(windows ? before.toLowerCase() : before);
      if (wanted.has(key)) hashes.set(key, digest(process.platform === 'win32' ? after.toLowerCase() : after));
    }
  }
  const names = new Map();
  for (const entry of auxiliary) {
    const relative = entry.packagePath.slice(5);
    const mapped = relative.replace(/[a-f0-9]{64}/g, (key) => hashes.get(key) || key);
    names.set(entry.packagePath, mapped);
    for (const original of pathsFromRoots(manifest.sourceRoots, manifest.resolvedRoots, entry.sourceRoot, entry.relativePath)) {
      pathMap[original] = path.join(dataDir, mapped);
    }
  }
  return names;
}

async function stageBackupImport(context, input, dependencies) {
  const appPaths = getAppPaths(context);
  const base = rootPaths(appPaths);
  const container = containerFor(context, dependencies);
  const {
    packagePath,
    password,
    targets: requestedTargets = {},
    currentRendererState = {},
    signal = dependencies?.signal || context?.signal,
    onProgress = dependencies?.onProgress,
  } = input || {};
  if (typeof packagePath !== 'string' || !path.isAbsolute(packagePath)) throw codedError('INVALID_PACKAGE', 'Package path must be absolute');
  const inspected = assertCompatibleManifest((await container.inspectBackupPackage({ packagePath, password })).manifest);
  const skipRag = input.skipRag ?? input.options?.skipRag ?? false;
  const skipImages = input.skipMineruImages ?? input.options?.skipMineruImages ?? false;
  const skipped = (entry) => entry.kind === 'agent-memory'
    || (skipRag && entry.kind === 'database' && entry.databaseKind === 'rag')
    || (skipImages && entry.kind === 'mineru' && isMineruImage(entry.packagePath));
  const manifest = { ...inspected, entries: inspected.entries.filter((entry) => !skipped(entry)) };
  const roots = { sourceRoots: manifest.sourceRoots || {}, resolvedRoots: manifest.resolvedRoots || {} };
  const authorizedRoots = authorizedRestoreRoots(input?.authorizedTargets);
  const libraryStorageDir = resolveLinkedParents(validateAbsoluteTarget(requestedTargets.libraryStorageDir, 'libraryStorageDir'));
  const translatedPdfDir = resolveLinkedParents(validateAbsoluteTarget(requestedTargets.translatedPdfDir || path.join(libraryStorageDir, 'translated-pdfs'), 'translatedPdfDir'));
  const hasVault = manifest.entries.some((entry) => entry.kind === 'notes-vault');
  const notesVaultDir = requestedTargets.notesVaultDir ? resolveLinkedParents(validateAbsoluteTarget(requestedTargets.notesVaultDir, 'notesVaultDir')) : '';
  assertRestoreTargetAuthorized(libraryStorageDir, 'libraryStorageDir', authorizedRoots);
  assertRestoreTargetAuthorized(translatedPdfDir, 'translatedPdfDir', authorizedRoots);
  assertRestoreTargetAuthorized(notesVaultDir, 'notesVaultDir', authorizedRoots);
  const restoreId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(4).toString('hex')}`;
  const stagingDir = path.join(base.restoreRoot, restoreId);
  const stagingDataDir = path.join(stagingDir, 'data');
  const stagingAssetsDir = path.join(path.dirname(libraryStorageDir), `.pq-import-${restoreId}`);
  const oldLibrarySettings = readLibrarySettings(base.libraryDatabasePath);
  const previousLibraryStorageDir = oldLibrarySettings.storageDir || '';
  const previousLibraryRealDir = realpathOrSelf(previousLibraryStorageDir);
  const stamp = Date.now();
  const oldLibraryDir = isExistingDirectory(libraryStorageDir)
    ? uniquePreImportPathSync(libraryStorageDir, stamp)
    : null;
  const oldTranslatedPdfDir = !pathInside(libraryStorageDir, translatedPdfDir) && isExistingDirectory(translatedPdfDir)
    ? uniquePreImportPathSync(translatedPdfDir, stamp)
    : null;
  const previous = {
    libraryStorageDir: previousLibraryStorageDir,
    translatedPdfDir: oldLibrarySettings.translatedPdfDir || '',
    notesVaultDir: oldLibrarySettings.notesVaultDir || '',
  };
  const warnings = Array.isArray(manifest.warnings) ? manifest.warnings.slice() : [];
  const includesRendererState = manifest.entries.some((entry) => entry.kind === 'renderer-local-storage');
  if (!includesRendererState) warnings.push({ code: 'RENDERER_STATE_NOT_INCLUDED', kind: 'renderer-local-storage' });
  const targets = {
    dataDir: base.dataDir,
    libraryStorageDir,
    translatedPdfDir,
    mineruCacheDir: base.mineruCacheDir,
    remotePdfDownloadDir: base.remotePdfDownloadDir,
    notesVaultDir: hasVault ? notesVaultDir : '',
  };
  if (hasVault && !notesVaultDir) warnings.push('Backup contains a notes vault, but no destination was selected.');
  if (await exists(base.pendingPath)) throw codedError('RESTORE_LOCK_CONFLICT', 'Another backup restore is already pending');
  const sourceMineruRoots = [sourceRootValue(roots.sourceRoots, 'mineruCacheDir'), sourceRootValue(roots.resolvedRoots, 'mineruCacheDir')].filter(Boolean);
  const sourceVaultRoots = [sourceRootValue(roots.sourceRoots, 'notesVaultDir'), sourceRootValue(roots.resolvedRoots, 'notesVaultDir')].filter(Boolean);
  for (const candidate of [packagePath, libraryStorageDir, translatedPdfDir, notesVaultDir].filter(Boolean)) {
    const allowedOldLibraryTarget = candidate === libraryStorageDir || candidate === translatedPdfDir;
    const insidePreviousLibrary = (isUnder(candidate, previousLibraryStorageDir) || isUnder(candidate, previousLibraryRealDir)) && !allowedOldLibraryTarget;
    if (isUnder(candidate, base.dataDir) || insidePreviousLibrary ||
        sourceMineruRoots.some((root) => isUnder(candidate, root)) || sourceVaultRoots.some((root) => isUnder(candidate, root))) {
      throw codedError('UNSAFE_DESTINATION', 'Package and restore destinations cannot be inside data, library, MinerU cache or vault roots');
    }
  }
  if (pathsOverlap(libraryStorageDir, notesVaultDir) || pathsOverlap(translatedPdfDir, notesVaultDir)) {
    throw codedError('UNSAFE_DESTINATION', 'The notes vault destination cannot overlap the library or translated PDF directory');
  }
  if (pathsOverlap(libraryStorageDir, translatedPdfDir) && !pathInside(libraryStorageDir, translatedPdfDir)) {
    throw codedError('UNSAFE_DESTINATION', 'Translated PDFs may be inside the library directory, not its parent');
  }
  for (const target of [libraryStorageDir, translatedPdfDir, notesVaultDir].filter(Boolean)) {
    await assertNoLinkPath(target);
    if (target !== translatedPdfDir || !pathInside(libraryStorageDir, target)) {
      await fsp.mkdir(path.dirname(target), { recursive: true });
    }
  }
  const spaceEstimate = await assertImportDiskSpace(base, targets, manifest);
  const stageFor = (target) => path.join(path.dirname(target), '.pq-import-' + restoreId);
  const translatedRoot = pathInside(libraryStorageDir, translatedPdfDir) ? stagingAssetsDir : stageFor(translatedPdfDir);
  const vaultRoot = targets.notesVaultDir ? stageFor(targets.notesVaultDir) : stagingAssetsDir;
  const assetStages = [...new Set([stagingAssetsDir, translatedRoot, vaultRoot])];
  const entryPaths = deriveEntryMaps(manifest, targets, warnings);
  const auxiliary = remapAuxiliaryHashes(manifest, entryPaths, base.dataDir);
  const snapshotPath = path.join(stagingDir, 'renderer-local-storage.pre-import.json');
  const verifiedPdfs = Object.create(null);
  const createdStages = [];
  try {
    await fsp.mkdir(stagingDataDir, { recursive: true, mode: 0o700 });
    const owner = { pid: process.pid, startedAt: Date.now(), restoreId, assetStages };
    await writeJsonAtomic(path.join(stagingDir, 'owner.json'), owner);
    for (const stage of assetStages) {
      await fsp.mkdir(stage, { mode: 0o700 });
      createdStages.push(stage);
      await writeJsonAtomic(path.join(stage, 'owner.json'), owner);
    }
    await writeJsonAtomic(snapshotPath, isRecord(currentRendererState) ? currentRendererState : {});
    await container.extractBackupPackage({
      packagePath,
      password,
      resolveDestination: async (entry) => {
        if (skipped(entry) || (entry.kind === 'notes-vault' && !targets.notesVaultDir)) return { skip: true };
        const destination = entryOutput(entry, { stagingDataDir, stagingAssetsDir, stagingDir, translatedRoot, vaultRoot });
        if (auxiliary.has(entry.packagePath)) destination.relativePath = auxiliary.get(entry.packagePath);
        validateEntryRelative(destination.relativePath);
        return destination;
      },
      onEntry: async ({ entry, outputPath }) => {
        if (outputPath && ['library-pdf', 'translated-pdf'].includes(entry.kind) && entry.attachmentId) {
          const stat = await fsp.stat(outputPath);
          verifiedPdfs[entry.attachmentId] = { sha256: entry.sha256, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
        }
        if (dependencies?.onEntry) await dependencies.onEntry({ entry, outputPath });
      },
      onProgress,
      signal,
    });
    validateDatabases(manifest, { stagingDataDir }, { deepRag: dependencies?.deepRag });
    const packageRendererPath = path.join(stagingDataDir, '.settings', 'renderer-local-storage.json');
    const packageState = readJsonSync(packageRendererPath, {});
    const settingsPath = path.join(stagingDataDir, '.settings', 'paperquay.config.json');
    const config = readJsonSync(settingsPath, {});
    const legacySecrets = packageState['paper-reader-secrets-v1'];
    if (isRecord(legacySecrets)) {
      config.secrets = isRecord(config.secrets) ? config.secrets : {};
      for (const [key, value] of Object.entries(legacySecrets)) {
        if (config.secrets[key] === undefined || config.secrets[key] === null || config.secrets[key] === '') config.secrets[key] = value;
      }
      delete packageState['paper-reader-secrets-v1'];
    }
    const rootMap = makeRootMap(manifest, targets);
    const attachmentMap = deriveAttachmentMap(manifest, targets);
    const pathMap = buildRendererExactPathMap(packageState, rootMap, entryPaths);
    const remapped = remapRendererStorage(isRecord(packageState) ? packageState : {}, {
      pathMap,
      rootMap,
      platform: manifest.app?.platform || process.platform,
      hasMineruCache: manifest.entries.some((entry) => entry.kind === 'mineru'),
    });
    warnings.push(...remapped.warnings);
    stripRetiredParserSettings(null, remapped.state);
    if (fs.existsSync(packageRendererPath)) await writeJsonAtomic(packageRendererPath, remapped.state);
    config.version = Number(config.version) || 1;
    config.zoteroLocalDataDir = '';
    config.settings = {
      ...(isRecord(config.settings) ? config.settings : {}),
      mineruCacheDir: targets.mineruCacheDir,
      remotePdfDownloadDir: targets.remotePdfDownloadDir,
      autoMineruParse: false,
      autoGenerateSummary: false,
      notesVaultAutoSyncEnabled: false,
    };
    stripRetiredParserSettings(config, remapped.state);
    if (fs.existsSync(settingsPath)) await writeJsonAtomic(settingsPath, config);
    await writeJsonAtomic(path.join(stagingDataDir, '.settings', RESTORE_STAGE_MARKER_FILE), {
      restoreId,
      mode: 'import',
      createdAt: new Date().toISOString(),
    });
    const dataStat = await fsp.stat(stagingDataDir);
    const oldDataBytes = spaceEstimate.oldDataBytes;
    const oldLibraryBytes = oldLibraryDir ? await directorySizeAsync(libraryStorageDir) : 0;
    const oldTranslatedPdfBytes = oldTranslatedPdfDir ? await directorySizeAsync(translatedPdfDir) : 0;
    const restorePayload = includesRendererState ? {
      restoreId,
      state: remapped.state,
      pathMap,
      rootMap,
      warnings,
      hasMineruCache: manifest.entries.some((entry) => entry.kind === 'mineru'),
      mode: 'import',
      createdAt: new Date().toISOString(),
    } : null;
    const pending = sealPending({
      version: 1,
      restoreId,
      createdAt: new Date().toISOString(),
      step: 'prepared',
      stagingDir,
      stagingDataDir,
      stagingAssetsDir,
      assetStages,
      translatedRoot,
      vaultRoot,
      mineruStage: path.join(stagingDir, 'derived', 'mineru'),
      rendererSnapshotPath: snapshotPath,
      oldDataDir: uniquePreImportPathSync(base.dataDir, stamp),
      oldLibraryDir,
      oldTranslatedPdfDir,
      completedSwaps: {
        dataDir: false,
        libraryStorageDir: false,
        translatedPdfDir: false,
      },
      targets,
      previous,
      sourceRoots: manifest.sourceRoots || {},
      resolvedRoots: manifest.resolvedRoots || {},
      pathMap,
      rootMap,
      attachmentMap,
      verifiedPdfs,
      warnings,
      restorePayload,
      restoreStageMarker: true,
      mode: 'import',
      package: { createdAt: manifest.createdAt, version: manifest.app.version, packagePath },
      sizeEstimate: { stagingDataBytes: dataStat.size, oldDataBytes, oldLibraryBytes, oldTranslatedPdfBytes },
    });
    await writeJsonAtomic(base.pendingPath, pending);
    return { ok: true, restoreId, restartRequired: true };
  } catch (error) {
    const pendingRemainsPublished = await retractPublishedPendingIfMatches(base.pendingPath, restoreId);
    if (!pendingRemainsPublished) {
      await scrubPlaintextSecretsInDir(stagingDataDir).catch(() => {});
      await Promise.all([
        fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {}),
        ...createdStages.map((stage) => fsp.rm(stage, { recursive: true, force: true }).catch(() => {})),
      ]);
    }
    throw error;
  }
}

function readLibrarySettings(databasePath) {
  try {
    const db = openDatabase(databasePath, { readOnly: true });
    try {
      return Object.fromEntries(db.prepare('SELECT key, value_json FROM library_settings').all().map((row) => {
        try { return [row.key, JSON.parse(String(row.value_json))]; } catch { return [row.key, null]; }
      }));
    } finally { db.close(); }
  } catch { return {}; }
}

// Windows may keep a SQLite or Electron worker handle briefly after shutdown.
// Keep the rename atomic, but allow the handle enough time to drain before the
// restore is rolled back.
const MOVE_RETRY_DELAYS_MS = Object.freeze([100, 200, 400, 800, 1000, 1000, 1000, 1000, 1000]);
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function renameDirectoryWithBackoff(
  source,
  destination,
  {
    retryDelaysMs = MOVE_RETRY_DELAYS_MS,
    renameSyncFn = fs.renameSync,
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const totalAttempts = retryDelaysMs.length + 1;
  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    try {
      renameSyncFn(source, destination);
      return;
    } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt === totalAttempts - 1) {
        throw error;
      }
      await sleepFn(retryDelaysMs[attempt]);
    }
  }
}

async function verifyCopiedDirectory(sourceDir, copiedDir) {
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop();
    const srcCurrent = rel ? path.join(sourceDir, rel) : sourceDir;
    const dstCurrent = rel ? path.join(copiedDir, rel) : copiedDir;
    const srcEntries = await fsp.readdir(srcCurrent, { withFileTypes: true });
    const dstEntries = await fsp.readdir(dstCurrent, { withFileTypes: true });
    if (srcEntries.length !== dstEntries.length) {
      throw codedError('RESTORE_APPLY_FAILED', `Cross-device copy entry count mismatch at ${rel || '.'}`);
    }
    for (const entry of srcEntries) {
      const childRel = rel ? path.join(rel, entry.name) : entry.name;
      const srcChild = path.join(srcCurrent, entry.name);
      const dstChild = path.join(dstCurrent, entry.name);
      const [srcStat, dstStat] = await Promise.all([fsp.lstat(srcChild), fsp.lstat(dstChild)]);
      if (srcStat.isDirectory()) {
        if (!dstStat.isDirectory()) {
          throw codedError('RESTORE_APPLY_FAILED', `Cross-device copy type mismatch for ${childRel}`);
        }
        stack.push(childRel);
      } else if (srcStat.isFile()) {
        if (!dstStat.isFile() || srcStat.size !== dstStat.size) {
          throw codedError('RESTORE_APPLY_FAILED', `Cross-device copy size mismatch for ${childRel}`);
        }
      }
    }
  }
}

/**
 * @param {string} source
 * @param {string} destination
 * @param {Record<string, any>} [options]
 */
async function moveDirectory(source, destination, options = {}) {
  const {
    retryDelaysMs = MOVE_RETRY_DELAYS_MS,
    renameSyncFn = fs.renameSync,
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    cpFn = fsp.cp,
    rmFn = fsp.rm,
    verifyFn = verifyCopiedDirectory,
  } = options;
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  try {
    await renameDirectoryWithBackoff(source, destination, { retryDelaysMs, renameSyncFn, sleepFn });
    return;
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
  }
  const tempDestination = path.join(
    path.dirname(destination),
    `.tmp-move-${path.basename(destination)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    await cpFn(source, tempDestination, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: false,
    });
    await verifyFn(source, tempDestination);
    await renameDirectoryWithBackoff(tempDestination, destination, { retryDelaysMs, renameSyncFn, sleepFn });
  } catch (copyError) {
    await rmFn(tempDestination, { recursive: true, force: true }).catch(() => {});
    throw copyError;
  }
  await rmFn(source, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function copyTreeNoOverwrite(source, destination, warnings, prefix = '') {
  if (!(await exists(source))) return;
  await fsp.mkdir(destination, { recursive: true });
  const entries = await fsp.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const stat = await fsp.lstat(sourcePath);
    if (stat.isSymbolicLink()) throw codedError('UNSAFE_DESTINATION', 'Staged assets cannot contain symbolic links');
    if (entry.isDirectory()) {
      await copyTreeNoOverwrite(sourcePath, destinationPath, warnings, relative);
      continue;
    }
    try {
      await fsp.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      warnings.push({ code: 'ASSET_CONFLICT', kind: 'asset', originalName: relative });
    }
  }
}

async function installTree(source, target, warnings) {
  if (!(await exists(source))) return;
  // Folder pickers normally return an existing empty directory. Windows rename
  // requires a vacant destination. Never delete a populated picker target.
  await assertNoLinkPath(target);
  let removedEmpty = false;
  try {
    await fsp.rmdir(target);
    removedEmpty = true;
  } catch (error) {
    if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') {
      return copyTreeNoOverwrite(source, target, warnings);
    }
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await moveDirectory(source, target);
  } catch (error) {
    if (removedEmpty) await fsp.mkdir(target, { recursive: true });
    throw error;
  }
}

async function installAssets(base, pending, moveDir = moveDirectory) {
  ensureCompletedSwaps(pending);
  const libraryStage = path.join(pending.stagingAssetsDir, 'library');
  const translatedStage = path.join(pending.translatedRoot || pending.stagingAssetsDir, 'translated');
  const mineruStage = pending.mineruStage || path.join(pending.stagingAssetsDir, 'derived', 'mineru');
  const vaultStage = path.join(pending.vaultRoot || pending.stagingAssetsDir, 'notes-vault');

  if (!pending.completedSwaps.libraryStorageDir || await exists(libraryStage)) {
    if (pending.oldLibraryDir && await exists(pending.targets.libraryStorageDir) && !(await exists(pending.oldLibraryDir))) {
      await moveDir(pending.targets.libraryStorageDir, pending.oldLibraryDir);
      pending.completedSwaps.libraryStorageDir = true;
      await persistStep(base, pending, 'swapping');
      await writePreImportMarker(pending.oldLibraryDir, 'library', pending.restoreId);
    }
    const staged = await exists(libraryStage);
    await installTree(libraryStage, pending.targets.libraryStorageDir, pending.warnings);
    if (!pending.completedSwaps.libraryStorageDir && staged) {
      pending.completedSwaps.libraryStorageDir = true;
      await persistStep(base, pending, 'swapping');
    }
  }

  if (!pending.completedSwaps.translatedPdfDir || await exists(translatedStage)) {
    if (pending.oldTranslatedPdfDir && await exists(pending.targets.translatedPdfDir) && !(await exists(pending.oldTranslatedPdfDir))) {
      await moveDir(pending.targets.translatedPdfDir, pending.oldTranslatedPdfDir);
      pending.completedSwaps.translatedPdfDir = true;
      await persistStep(base, pending, 'swapping');
      await writePreImportMarker(pending.oldTranslatedPdfDir, 'translated', pending.restoreId);
    }
    const staged = await exists(translatedStage);
    await installTree(translatedStage, pending.targets.translatedPdfDir, pending.warnings);
    if (!pending.completedSwaps.translatedPdfDir && staged) {
      pending.completedSwaps.translatedPdfDir = true;
      await persistStep(base, pending, 'swapping');
    }
  }

  if (await exists(mineruStage)) await installMineruCache(mineruStage, pending.targets.mineruCacheDir, pending.sourceRoots, pending.warnings);
  if (pending.targets.notesVaultDir && await exists(vaultStage)) await mergeVault(vaultStage, pending.targets.notesVaultDir, pending.warnings);
}

const MINERU_ROOT_KEY = /^(?:default|custom-[0-9a-f]{8})$/;

// 与导出端 backupSources.cjs 的 custom-<sha256 前 8 位> 算法一致，用于识别源机实际生效的缓存根。
function activeMineruRootKey(sourceRoots) {
  const configured = sourceRootValue(sourceRoots, 'mineruCacheDir');
  if (!configured) return 'default';
  return `custom-${crypto.createHash('sha256').update(String(configured)).digest('hex').slice(0, 8)}`;
}

// 包内 MinerU 缓存按源根分开存放：derived/mineru/<default|custom-xxxxxxxx>/<缓存目录>/...。
// 阅读器只在 <mineruCacheDir>/<缓存目录> 下查找，所以安装时必须去掉根 key 这一层。
// 先装源机生效的根，再装其余根；同名缓存目录整目录跳过，避免一个目录混入两个根的文件。
async function installMineruCache(mineruStage, targetDir, sourceRoots, warnings) {
  const rootEntries = await fsp.readdir(mineruStage, { withFileTypes: true });
  const activeKey = activeMineruRootKey(sourceRoots);
  const rootNames = [];
  for (const entry of rootEntries) {
    if (entry.isDirectory() && MINERU_ROOT_KEY.test(entry.name)) rootNames.push(entry.name);
    else warnings.push({ code: 'MINERU_ROOT_UNKNOWN', kind: 'mineru', originalName: entry.name });
  }
  const rank = (name) => (name === activeKey ? 0 : name === 'default' ? 1 : 2);
  rootNames.sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
  if (rootNames.length && !(await exists(targetDir))) {
    const first = path.join(mineruStage, rootNames[0]);
    // Keep the historical hidden-file exclusion even on the directory fast path.
    if (!(await fsp.readdir(first)).some((name) => name.startsWith('.'))) {
      await moveDirectory(first, targetDir);
      rootNames.shift();
    }
  }
  await fsp.mkdir(targetDir, { recursive: true });
  for (const rootName of rootNames) {
    const rootDir = path.join(mineruStage, rootName);
    for (const child of await fsp.readdir(rootDir, { withFileTypes: true })) {
      if (child.name.startsWith('.')) continue;
      const source = path.join(rootDir, child.name);
      const destination = path.join(targetDir, child.name);
      if (child.isDirectory()) {
        if (await exists(destination)) {
          warnings.push({ code: 'MINERU_CACHE_CONFLICT', kind: 'mineru', originalName: child.name });
          continue;
        }
        await moveDirectory(source, destination);
      } else if (child.isFile()) {
        await copyTreeNoOverwriteFile(source, destination, warnings, child.name);
      }
    }
  }
}

async function copyTreeNoOverwriteFile(source, destination, warnings, relative) {
  try {
    await fsp.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    warnings.push({ code: 'ASSET_CONFLICT', kind: 'asset', originalName: relative });
  }
}

async function installRollbackAssets(base, pending, moveDir = moveDirectory) {
  ensureCompletedSwaps(pending);
  const restoreLibraryDir = pending.targets?.libraryStorageDir || '';
  const libraryDestination = pending.rollbackLibraryDestination || restoreLibraryDir;
  const currentLibrary = pending.rollbackCurrentLibraryDir || libraryDestination;
  const hasRollbackLibrary = Boolean(pending.rollbackLibraryDir && libraryDestination);
  const libraryTargetToDisplace = hasRollbackLibrary
    ? libraryDestination
    : (currentLibrary && (!restoreLibraryDir || comparableResolvedPath(currentLibrary) !== comparableResolvedPath(restoreLibraryDir))
      ? currentLibrary
      : '');
  const displacedLibrary = libraryTargetToDisplace
    ? `${libraryTargetToDisplace}.rolledback-${pending.restoreId}`
    : '';

  if (!pending.completedSwaps.libraryStorageDir) {
    let libraryTouched = false;
    if (libraryTargetToDisplace && await exists(libraryTargetToDisplace) && !(await exists(displacedLibrary))) {
      await moveDir(libraryTargetToDisplace, displacedLibrary);
      pending.rollbackDisplacedLibraryTarget = libraryTargetToDisplace;
      pending.rollbackDisplacedLibraryDir = displacedLibrary;
      await persistStep(base, pending, 'swapping');
      libraryTouched = true;
    }
    if (hasRollbackLibrary && await exists(pending.rollbackLibraryDir) && !(await exists(libraryDestination))) {
      await moveDir(pending.rollbackLibraryDir, libraryDestination);
      libraryTouched = true;
    }
    if (libraryTouched) {
      pending.completedSwaps.libraryStorageDir = true;
      await persistStep(base, pending, 'swapping');
    }
  }

  const restoreTranslatedDir = pending.targets?.translatedPdfDir || '';
  const translatedDestination = pending.rollbackTranslatedDestination || restoreTranslatedDir;
  const currentTranslated = pending.rollbackCurrentTranslatedPdfDir || translatedDestination;
  const hasRollbackTranslated = Boolean(pending.rollbackTranslatedPdfDir && translatedDestination);
  const translatedInsideLibrary = Boolean(
    currentTranslated && (
      (libraryDestination && pathInside(libraryDestination, currentTranslated))
      || (currentLibrary && pathInside(currentLibrary, currentTranslated))
    ),
  );
  const translatedTargetToDisplace = hasRollbackTranslated
    ? translatedDestination
    : (currentTranslated && !translatedInsideLibrary
      && (!restoreTranslatedDir || comparableResolvedPath(currentTranslated) !== comparableResolvedPath(restoreTranslatedDir))
      ? currentTranslated
      : '');
  const displacedTranslated = translatedTargetToDisplace
    ? `${translatedTargetToDisplace}.rolledback-${pending.restoreId}`
    : '';

  if (!pending.completedSwaps.translatedPdfDir) {
    let translatedTouched = false;
    if (translatedTargetToDisplace && await exists(translatedTargetToDisplace) && !(await exists(displacedTranslated))) {
      await moveDir(translatedTargetToDisplace, displacedTranslated);
      pending.rollbackDisplacedTranslatedTarget = translatedTargetToDisplace;
      pending.rollbackDisplacedTranslatedDir = displacedTranslated;
      await persistStep(base, pending, 'swapping');
      translatedTouched = true;
    }
    if (hasRollbackTranslated && await exists(pending.rollbackTranslatedPdfDir) && !(await exists(translatedDestination))) {
      await moveDir(pending.rollbackTranslatedPdfDir, translatedDestination);
      translatedTouched = true;
    }
    if (translatedTouched) {
      pending.completedSwaps.translatedPdfDir = true;
      await persistStep(base, pending, 'swapping');
    }
  }
}

async function mergeVault(stagingVault, destinationVault, warnings) {
  await fsp.mkdir(destinationVault, { recursive: true });
  const packageManifestPath = path.join(stagingVault, VAULT_MANIFEST);
  const currentManifestPath = path.join(destinationVault, VAULT_MANIFEST);
  const packageManifest = readJsonSync(packageManifestPath, { files: {} });
  const currentManifest = readJsonSync(currentManifestPath, null);
  if (!currentManifest) {
    await copyTreeNoOverwrite(stagingVault, destinationVault, warnings);
    return;
  }
  const stamp = Date.now();
  await fsp.copyFile(currentManifestPath, `${currentManifestPath}.pre-import-${stamp}`);
  const files = { ...(isRecord(currentManifest.files) ? currentManifest.files : {}) };
  for (const [noteId, value] of Object.entries(packageManifest.files || {})) {
    if (Object.prototype.hasOwnProperty.call(files, noteId)) {
      warnings.push({ code: 'VAULT_CONFLICT', kind: 'notes-vault', originalName: String(noteId) });
      continue;
    }
    const relative = typeof value === 'string' ? value : value?.path;
    if (!safeRelativePath(relative)) continue;
    const source = path.join(stagingVault, ...relative.split('/'));
    const target = path.join(destinationVault, ...relative.split('/'));
    await fsp.mkdir(path.dirname(target), { recursive: true });
    if (!(await exists(target)) && await exists(source)) {
      await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      files[noteId] = value;
    } else warnings.push({ code: 'VAULT_CONFLICT', kind: 'notes-vault', originalName: path.basename(relative) });
  }
  const merged = { ...currentManifest, files };
  await writeJsonAtomic(currentManifestPath, merged);
}

async function persistStep(base, pending, step) {
  pending.step = step;
  await writeJsonAtomic(base.pendingPath, sealPending(pending));
}

function pidState(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

async function removeAssetStages(pending) {
  for (const stage of pending.assetStages || [pending.stagingAssetsDir]) {
    if (!stage) continue;
    if (pending.assetStages && path.basename(stage) !== '.pq-import-' + pending.restoreId) continue;
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

async function cleanupOrphanBackupImports(appPaths, { maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  const base = rootPaths(getAppPaths(appPaths));
  let pending;
  try {
    pending = readPendingRestoreRecord(base.pendingPath).record;
  } catch {
    return [];
  }
  const retained = new Set([pending?.stagingDir, pending?.stagingAssetsDir, ...(pending?.assetStages || [])].filter(Boolean).map((value) => path.resolve(value)));
  const removed = [];
  for (const root of [base.restoreRoot, path.dirname(base.dataDir)]) {
    let entries = [];
    try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const candidate = path.join(root, entry.name);
      const isImportStage = root === base.restoreRoot && entry.isDirectory();
      const isAssetStage = root === path.dirname(base.dataDir) && entry.isDirectory() && entry.name.startsWith('.pq-import-');
      if ((!isImportStage && !isAssetStage) || retained.has(path.resolve(candidate))) continue;
      const owner = readJsonSync(path.join(candidate, 'owner.json'), null);
      const alive = pidState(Number(owner?.pid));
      const stat = await fsp.stat(candidate).catch(() => null);
      const age = stat ? Date.now() - stat.mtimeMs : 0;
      if (alive === true || (alive === null && age < maxAgeMs)) continue;
      if (isImportStage) {
        for (const stage of Array.isArray(owner?.assetStages) ? owner.assetStages : []) {
          if (typeof stage !== 'string' || !path.isAbsolute(stage) || isUncPath(stage) || hasUnsafePathSyntax(stage) || retained.has(path.resolve(stage))
            || path.basename(stage) !== '.pq-import-' + entry.name || owner.restoreId !== entry.name) continue;
          const metadata = readJsonSync(path.join(stage, 'owner.json'), null);
          if (metadata?.restoreId !== owner.restoreId || metadata.pid !== owner.pid) continue;
          await fsp.rm(stage, { recursive: true, force: true });
          removed.push(stage);
        }
        await scrubPlaintextSecretsInDir(path.join(candidate, 'data')).catch(() => {});
      }
      await fsp.rm(candidate, { recursive: true, force: true });
      removed.push(candidate);
    }
  }
  return removed;
}

/**
 * @param {any} appPaths
 * @param {Record<string, any>} [options]
 */
async function applyPendingBackupRestore(
  appPaths,
  { dialog, marker, onError, moveDirectory: customMoveDirectory, rollbackMoveDirectory } = {},
) {
  const base = rootPaths(getAppPaths(appPaths));
  const moveDir = typeof customMoveDirectory === 'function' ? customMoveDirectory : moveDirectory;
  const rollbackMoveDir = typeof rollbackMoveDirectory === 'function' ? rollbackMoveDirectory : moveDirectory;
  let pending;
  try {
    pending = readPendingRestoreRecord(base.pendingPath).record;
  } catch (error) {
    if (error.code !== 'PENDING_CHECKSUM_INVALID') throw error;
    return { rendererRestorePayload: null, restored: false, dataDir: base.dataDir, error: error.code };
  }
  if (!pending) return { rendererRestorePayload: null, restored: false, dataDir: base.dataDir };
  // Persisted progress cannot prove that the installed directory still belongs to this restore.
  // Keep this outside automatic rollback so an unknown live directory remains untouched.
  if ((pending.step === 'swapping' && pending.completedSwaps?.dataDir)
    || pending.step === 'rebinding' || pending.step === 'done') {
    if (!(await hasExpectedRestoredDataIdentity(base.dataDir, pending))) {
      throw codedError('RESTORE_IDENTITY_MISMATCH', 'Cannot verify the installed data directory. Restore files were preserved.');
    }
  }
  if (pending.step === 'rolled-back') {
    await cleanupPendingRestoreArtifacts(base, pending);
    return {
      rendererRestorePayload: readJsonSync(path.join(base.dataDir, '.settings', 'renderer-restore.json'), null),
      restored: false,
      rolledBack: true,
      dataDir: base.dataDir,
      restoreId: pending.restoreId,
    };
  }
  if (pending.step === 'rolling-back' || pending.step === 'rollback-failed') {
    const resumeError = codedError(
      pending.originalFailure?.code || 'RESTORE_APPLY_FAILED',
      pending.originalFailure?.message || 'Previous restore failed and requires rollback completion',
    );
    const rollbackOutcome = await rollbackFailedRestore(base, pending, resumeError, {
      dialog,
      onError,
      moveDir: rollbackMoveDir,
    });
    if (!rollbackOutcome.ok) {
      throw rollbackOutcome.error || codedError('ROLLBACK_FAILED', 'Backup restore rollback did not complete cleanly');
    }
    return {
      rendererRestorePayload: readJsonSync(path.join(base.dataDir, '.settings', 'renderer-restore.json'), null),
      restored: false,
      rolledBack: true,
      dataDir: base.dataDir,
      restoreId: pending.restoreId,
    };
  }
  try {
    ensureCompletedSwaps(pending);
    if (pending.step === 'prepared') {
      if (!(await exists(pending.stagingDataDir))) throw codedError('STAGING_MISSING', 'Restore staging data is missing');
      if (await exists(pending.oldDataDir)) pending.oldDataDir = await ensureUniquePreImportPath(pending.oldDataDir);
      await persistStep(base, pending, 'swapping');
    }
    if (pending.step === 'swapping') {
      if (!pending.completedSwaps.dataDir) {
        const oldExists = await exists(pending.oldDataDir);
        const stagingExists = await exists(pending.stagingDataDir);
        const liveExists = await exists(base.dataDir);
        if (!oldExists && !stagingExists && pending.restoreStageMarker) {
          if (!(await hasExpectedRestoredDataIdentity(base.dataDir, pending))) {
            throw codedError('RESTORE_IDENTITY_MISMATCH', 'Cannot identify installed staging after an interrupted swap');
          }
          pending.originalDataDirWasEmpty = true;
        } else if (liveExists) {
          if (!oldExists) {
            if (await isEmptyOrMarkerOnlyDataDir(base.dataDir) && stagingExists) {
              pending.originalDataDirWasEmpty = true;
              await persistStep(base, pending, 'swapping');
              await removeEmptyOrMarkerOnlyDataDir(base.dataDir);
            } else {
              await moveDir(base.dataDir, pending.oldDataDir);
              if (pending.mode !== 'rollback') {
                await writePreImportMarker(pending.oldDataDir, 'data', pending.restoreId, buildDataPreImportMetadata(pending));
              }
            }
          } else if (stagingExists) {
            if (await isEmptyOrMarkerOnlyDataDir(base.dataDir)) {
              await removeEmptyOrMarkerOnlyDataDir(base.dataDir);
            } else {
              throw codedError(
                'RESTORE_APPLY_FAILED',
                'Cannot resume data directory swap: target dataDir is populated while both oldDataDir and stagingDataDir exist',
              );
            }
          } else if (!(await hasExpectedRestoredDataIdentity(base.dataDir, pending))) {
            throw codedError(
              'RESTORE_APPLY_FAILED',
              'Target data directory failed restored directory identity verification',
            );
          }
        }
        if (!(await exists(base.dataDir)) && stagingExists) {
          if (!oldExists && !liveExists && !pending.originalDataDirWasEmpty) {
            pending.originalDataDirWasEmpty = true;
            await persistStep(base, pending, 'swapping');
          }
          await moveDir(pending.stagingDataDir, base.dataDir);
        }
        if (!(await exists(base.dataDir)) || !(await hasExpectedRestoredDataIdentity(base.dataDir, pending))) {
          throw codedError('RESTORE_APPLY_FAILED', 'Neither a verified restored data directory nor the previous data directory is available');
        }
        pending.completedSwaps.dataDir = true;
        await persistStep(base, pending, 'swapping');
      }
      await reencryptRestoredConfigSecrets(base.dataDir);
      if (pending.mode === 'rollback') {
        await installRollbackAssets(base, pending, moveDir);
        const libraryPath = path.join(base.dataDir, 'paperquay-library.sqlite');
        if (await exists(libraryPath)) {
          const db = openDatabase(libraryPath);
          try { dbTransaction(db, () => archivePendingPdfChanges(db)); } finally { db.close(); }
        }
      } else {
        pending.warnings = Array.isArray(pending.warnings) ? pending.warnings : [];
        await installAssets(base, pending, moveDir);
        const libraryDbPath = path.join(base.dataDir, 'paperquay-library.sqlite');
        if (await exists(libraryDbPath)) {
          const rebind = updateLibraryPaths(libraryDbPath, {
            targets: { ...pending.targets, rootMap: pending.rootMap || {} },
            pathMap: pending.pathMap || {},
            verifiedPdfs: pending.verifiedPdfs || {},
            attachmentMap: isRecord(pending.attachmentMap) ? pending.attachmentMap : {},
            warnings: pending.warnings,
          });
          pending.reboundPaths = rebind.rebound;
          pending.attachmentCounts = rebind.counts;
        }
      }
      await persistStep(base, pending, 'rebinding');
    }
    if (pending.step === 'rebinding') {
      const restoreFile = path.join(base.dataDir, '.settings', 'renderer-restore.json');
      const payload = pending.mode === 'rollback' ? pending.restorePayload : finalizeRendererPayload(pending.restorePayload, pending.reboundPaths);
      if (payload) await writeJsonAtomic(restoreFile, payload);
      const summary = {
        restoreId: pending.restoreId,
        createdAt: pending.createdAt,
        package: pending.package || null,
        sourceVersion: pending.package?.version || null,
        packagePath: pending.package?.packagePath || null,
        targets: pending.targets,
        oldDataDir: pending.oldDataDir,
        oldLibraryDir: pending.oldLibraryDir || null,
        oldTranslatedPdfDir: pending.oldTranslatedPdfDir || null,
        sizeEstimate: pending.sizeEstimate || null,
        previous: pending.previous || {},
        sourceRoots: pending.sourceRoots || {},
        attachmentCounts: pending.attachmentCounts || null,
        ...(pending.mode === 'rollback' ? {} : { pathRepair: { version: RESTORE_PATH_REPAIR_VERSION, fixedAtImport: true } }),
        warnings: pending.warnings || [],
      };
      await writeJsonAtomic(path.join(base.dataDir, '.settings', 'restore-summary.json'), summary);
      if (pending.mode !== 'rollback') {
        await recordDeletablePreImportDirs(base, [
          pending.oldDataDir ? { path: pending.oldDataDir, role: 'data', restoreId: pending.restoreId } : null,
          pending.oldLibraryDir ? { path: pending.oldLibraryDir, role: 'library', restoreId: pending.restoreId } : null,
          pending.oldTranslatedPdfDir ? { path: pending.oldTranslatedPdfDir, role: 'translated', restoreId: pending.restoreId } : null,
        ].filter(Boolean));
      }
      pending.rendererRestorePath = restoreFile;
      await persistStep(base, pending, 'done');
    }
    if (pending.step === 'done') {
      const payloadPath = path.join(base.dataDir, '.settings', 'renderer-restore.json');
      const rendererRestorePayload = readJsonSync(payloadPath, null);
      if (pending.mode !== 'rollback' && pending.rendererSnapshotPath && await exists(pending.rendererSnapshotPath) && await exists(pending.oldDataDir)) {
        const previousSettings = path.join(pending.oldDataDir, '.settings');
        await fsp.mkdir(previousSettings, { recursive: true });
        await fsp.rename(pending.rendererSnapshotPath, path.join(previousSettings, 'renderer-local-storage.pre-import.json')).catch(() => {});
      }
      const historyPath = path.join(base.dataDir, '.settings', 'backup-history.json');
      const history = readJsonSync(historyPath, []);
      const records = Array.isArray(history) ? history : [];
      if (!records.some((record) => record.restoreId === pending.restoreId)) {
        records.unshift({
          direction: pending.mode === 'rollback' ? 'rollback' : 'import',
          createdAt: pending.createdAt,
          completedAt: new Date().toISOString(),
          packagePath: pending.package?.packagePath,
          sourceVersion: pending.package?.version || null,
          result: 'success',
          warnings: pending.warnings || [],
          restoreId: pending.restoreId,
        });
        await writeJsonAtomic(historyPath, records.slice(0, 5));
      }
      await fsp.rm(path.join(base.dataDir, '.settings', RESTORE_STAGE_MARKER_FILE), { force: true }).catch(() => {});
      if (pending.mode === 'rollback') {
        await fsp.rm(path.join(base.dataDir, PRE_IMPORT_MARKER_FILE), { force: true }).catch(() => {});
        if (pending.rollbackLibraryDir) {
          const libDest = pending.rollbackLibraryDestination || pending.targets?.libraryStorageDir;
          if (libDest) await fsp.rm(path.join(libDest, PRE_IMPORT_MARKER_FILE), { force: true }).catch(() => {});
        }
        if (pending.rollbackTranslatedPdfDir) {
          const transDest = pending.rollbackTranslatedDestination || pending.targets?.translatedPdfDir;
          if (transDest) await fsp.rm(path.join(transDest, PRE_IMPORT_MARKER_FILE), { force: true }).catch(() => {});
        }
      } else {
        await scrubPlaintextSecretsInDir(pending.stagingDataDir).catch(() => {});
      }
      if (!rendererRestorePayload) {
        await fsp.rm(path.join(base.dataDir, '.settings', 'renderer-local-storage.json'), { force: true }).catch(() => {});
      }
      await removeAssetStages(pending);
      await fsp.rm(pending.stagingDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(base.pendingPath, { force: true });
      if (marker) await marker(base.dataDir);
      return { rendererRestorePayload, restored: true, dataDir: base.dataDir, restoreId: pending.restoreId };
    }
    throw codedError(
      'INVALID_RESTORE_STEP',
      `Unhandled pending restore step: ${String(pending.step)}`,
    );
  } catch (error) {
    if (error.code === 'RESTORE_IDENTITY_MISMATCH') throw error;
    await rollbackFailedRestore(base, pending, error, { dialog, onError, moveDir: rollbackMoveDir });
    throw error;
  }
}

const RESTORE_PATH_REPAIR_VERSION = 1;

// 一次性修复 0.4.19 导入留下的两类路径问题，在后端打开数据库之前运行：
// 1) MinerU 缓存多一层 default/ 或 custom-xxxxxxxx/；2) 附件被绑到不存在的原文件名（missing=1）。
// 只在本机存在导入摘要、且摘要未带 attachmentCounts（修复前版本写下）时执行，完成后写标记，不重复运行。
async function repairRestoredBackupPaths(appPaths) {
  const base = rootPaths(getAppPaths(appPaths));
  const summaryPath = path.join(base.dataDir, '.settings', 'restore-summary.json');
  const summary = readJsonSync(summaryPath, null);
  if (!isRecord(summary) || !summary.package?.version || summary.attachmentCounts || summary.pathRepair?.version >= RESTORE_PATH_REPAIR_VERSION) {
    return { repaired: false };
  }
  if (await exists(base.pendingPath)) return { repaired: false };
  const result = { mineruDirsMoved: 0, mineruDirsSkipped: 0, attachmentsRepaired: 0, attachmentsStillMissing: 0 };

  const cacheDir = base.mineruCacheDir;
  let cacheEntries = [];
  try { cacheEntries = await fsp.readdir(cacheDir, { withFileTypes: true }); } catch {}
  // 旧摘要不含 sourceRoots：源机若设置过自定义缓存目录，custom-* 才是生效的根，default 只可能是残留，故 custom 优先。
  const activeKey = isRecord(summary.sourceRoots) ? activeMineruRootKey(summary.sourceRoots) : null;
  const rootNames = cacheEntries.filter((entry) => entry.isDirectory() && MINERU_ROOT_KEY.test(entry.name)).map((entry) => entry.name);
  const rank = (name) => (name === activeKey ? 0 : activeKey === null ? (name === 'default' ? 2 : 1) : name === 'default' ? 1 : 2);
  rootNames.sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
  for (const rootName of rootNames) {
    const rootDir = path.join(cacheDir, rootName);
    for (const child of await fsp.readdir(rootDir, { withFileTypes: true })) {
      const source = path.join(rootDir, child.name);
      const destination = path.join(cacheDir, child.name);
      if (!child.isDirectory() || child.name.startsWith('.')) continue;
      if (await exists(destination)) { result.mineruDirsSkipped += 1; continue; }
      await moveDirectory(source, destination);
      result.mineruDirsMoved += 1;
    }
    try { await fsp.rmdir(rootDir); } catch {}
  }

  const libraryDbPath = base.libraryDatabasePath;
  if (await exists(libraryDbPath)) {
    const db = openDatabase(libraryDbPath);
    try {
      const settings = Object.fromEntries(db.prepare('SELECT key, value_json FROM library_settings').all().map((row) => {
        try { return [row.key, JSON.parse(String(row.value_json))]; } catch { return [row.key, null]; }
      }));
      const libraryStorageDir = typeof settings.storageDir === 'string' ? settings.storageDir : '';
      const translatedPdfDir = typeof settings.translatedPdfDir === 'string' && settings.translatedPdfDir
        ? settings.translatedPdfDir
        : (libraryStorageDir ? path.join(libraryStorageDir, 'translated-pdfs') : '');
      const targets = { libraryStorageDir, translatedPdfDir };
      const update = db.prepare('UPDATE attachments SET stored_path=?, relative_path=?, file_size=?, missing=0 WHERE id=?');
      dbTransaction(db, () => {
        for (const attachment of db.prepare('SELECT id, paper_id, kind, stored_path FROM attachments WHERE missing=1').all()) {
          const candidate = renamedAttachmentPath(attachment, targets);
          if (!candidate || !isRegularFile(candidate)) { result.attachmentsStillMissing += 1; continue; }
          const relative = libraryStorageDir && pathInside(libraryStorageDir, candidate)
            ? path.relative(libraryStorageDir, candidate).split(path.sep).join('/')
            : null;
          update.run(candidate, relative, fs.statSync(candidate).size, attachment.id);
          result.attachmentsRepaired += 1;
        }
      });
    } finally { db.close(); }
  }

  summary.pathRepair = { version: RESTORE_PATH_REPAIR_VERSION, completedAt: new Date().toISOString(), ...result };
  await writeJsonAtomic(summaryPath, summary);
  return { repaired: true, ...result };
}

async function cleanupPendingRestoreArtifacts(base, pending) {
  if (pending.mode === 'rollback') {
    const rollbackTargetDir = pending.restoreDir || pending.stagingDataDir;
    if (rollbackTargetDir) {
      const markerPath = path.join(rollbackTargetDir, '.settings', RESTORE_STAGE_MARKER_FILE);
      const stageMarker = readJsonSync(markerPath, null);
      if (isRecord(stageMarker) && stageMarker.restoreId === pending.restoreId) {
        await fsp.rm(markerPath, { force: true }).catch(() => {});
      }
    }
  } else {
    await scrubPlaintextSecretsInDir(pending.stagingDataDir).catch(() => {});
  }
  await removeAssetStages(pending);
  if (pending.stagingDir) {
    await fsp.rm(pending.stagingDir, { recursive: true, force: true }).catch(() => {});
  }
  await fsp.rm(base.pendingPath, { force: true }).catch(() => {});
}

/**
 * @param {any} base
 * @param {any} pending
 * @param {any} error
 * @param {Record<string, any>} [options]
 */
async function rollbackFailedRestore(base, pending, error, { dialog, onError, moveDir = moveDirectory } = {}) {
  const swaps = ensureCompletedSwaps(pending);
  const rollbackProgress = ensureRollbackProgress(pending);
  const failedDir = `${base.dataDir}.failed-${pending.restoreId}`;
  const dataWasSwapped = swaps.dataDir === true
    || pending.rollbackDataWasSwapped === true
    || Boolean(pending.oldDataDir && await exists(pending.oldDataDir))
    || (pending.restoreStageMarker === true
      && await hasExpectedRestoredDataIdentity(base.dataDir, pending));
  pending.rollbackDataWasSwapped = dataWasSwapped;
  if (!isRecord(pending.originalFailure)) {
    pending.originalFailure = {
      code: error?.code || 'RESTORE_APPLY_FAILED',
      message: error?.message || String(error),
      failedAtStep: pending.step,
    };
  }
  let firstRollbackError = null;
  const runRollbackStep = async (assetKey, fn) => {
    if (rollbackProgress[assetKey] === true) return;
    try {
      await fn();
      rollbackProgress[assetKey] = true;
      await persistStep(base, pending, 'rolling-back');
    } catch (stepError) {
      if (!firstRollbackError) firstRollbackError = stepError;
    }
  };

  const rollbackDataDirectory = async () => {
    const liveExists = await exists(base.dataDir);
    const liveEmptyOrMarkerOnly = liveExists && await isEmptyOrMarkerOnlyDataDir(base.dataDir);
    const oldExists = Boolean(pending.oldDataDir && await exists(pending.oldDataDir));
    const liveIsThisRestore = await hasExpectedRestoredDataIdentity(base.dataDir, pending);
    const originalSelectedDir = pending.restoreDir || pending.stagingDataDir;
    if (!oldExists && pending.originalDataDirWasEmpty === true) {
      if (liveIsThisRestore) {
        if (pending.mode === 'import') {
          await scrubPlaintextSecretsInDir(base.dataDir);
          await moveDir(base.dataDir, await ensureUniqueSiblingPath(failedDir));
        } else {
          if (!originalSelectedDir || await exists(originalSelectedDir)) {
            throw codedError('ROLLBACK_FAILED', 'Rollback target cannot safely return to originalSelectedDir');
          }
          await moveDir(base.dataDir, originalSelectedDir);
        }
      } else if (liveExists && !liveEmptyOrMarkerOnly) {
        throw codedError('ROLLBACK_FAILED', 'Cannot replace unknown live data with an empty directory');
      }
      await fsp.mkdir(base.dataDir, { recursive: true });
      return;
    }
    if (!oldExists) {
      const originalAlreadyRestored = liveExists && !liveEmptyOrMarkerOnly
        && (pending.mode === 'import' ? !liveIsThisRestore
          : Boolean(originalSelectedDir && await exists(originalSelectedDir) && !liveIsThisRestore));
      if (!originalAlreadyRestored) {
        throw codedError('ROLLBACK_FAILED', 'Original data directory is missing and live data cannot be confirmed restored');
      }
    } else {
      if (liveExists && !liveEmptyOrMarkerOnly) {
        if (pending.mode === 'import') {
          if (!liveIsThisRestore) {
            throw codedError('ROLLBACK_FAILED', 'Live data identity does not match this restoreId while oldDataDir still exists');
          }
          await scrubPlaintextSecretsInDir(base.dataDir);
          await moveDir(base.dataDir, await ensureUniqueSiblingPath(failedDir));
        } else {
          if (!liveIsThisRestore) {
            throw codedError('ROLLBACK_FAILED', 'Live data identity does not match this rollback restoreId while oldDataDir still exists');
          }
          if (!originalSelectedDir || await exists(originalSelectedDir)) {
            throw codedError('ROLLBACK_FAILED', 'Rollback target cannot safely return to originalSelectedDir');
          }
          await moveDir(base.dataDir, originalSelectedDir);
        }
      } else if (liveExists) {
        await removeEmptyOrMarkerOnlyDataDir(base.dataDir);
      }
      await moveDir(pending.oldDataDir, base.dataDir);
    }
    await fsp.rm(path.join(base.dataDir, PRE_IMPORT_MARKER_FILE), { force: true });
  };

  let displacedTranslatedDir = '';
  let displacedLibraryDir = '';
  let rollbackSucceeded = false;

  try {
    await persistStep(base, pending, 'rolling-back');

    if (pending.mode === 'rollback') {
      // Strictly reverse order of completedSwaps: translatedPdfDir -> libraryStorageDir -> dataDir
      const translatedDestination = pending.rollbackTranslatedDestination || pending.targets?.translatedPdfDir || '';
      const displacedTranslatedTarget = pending.rollbackDisplacedTranslatedTarget
        || (pending.rollbackTranslatedPdfDir ? translatedDestination : (pending.rollbackCurrentTranslatedPdfDir || translatedDestination));
      displacedTranslatedDir = pending.rollbackDisplacedTranslatedDir
        || (displacedTranslatedTarget ? `${displacedTranslatedTarget}.rolledback-${pending.restoreId}` : '');
      if (swaps.translatedPdfDir || (displacedTranslatedDir && await exists(displacedTranslatedDir))) {
        await runRollbackStep('translatedPdfDir', async () => {
          if (
            pending.rollbackTranslatedPdfDir
            && translatedDestination
            && await exists(translatedDestination)
            && !(await exists(pending.rollbackTranslatedPdfDir))
          ) {
            await moveDir(translatedDestination, pending.rollbackTranslatedPdfDir);
          }
          if (
            displacedTranslatedTarget
            && displacedTranslatedDir
            && await exists(displacedTranslatedDir)
            && !(await exists(displacedTranslatedTarget))
          ) {
            await moveDir(displacedTranslatedDir, displacedTranslatedTarget);
          }
        });
      } else {
        rollbackProgress.translatedPdfDir = true;
      }

      const libraryDestination = pending.rollbackLibraryDestination || pending.targets?.libraryStorageDir || '';
      const displacedLibraryTarget = pending.rollbackDisplacedLibraryTarget
        || (pending.rollbackLibraryDir ? libraryDestination : (pending.rollbackCurrentLibraryDir || libraryDestination));
      displacedLibraryDir = pending.rollbackDisplacedLibraryDir
        || (displacedLibraryTarget ? `${displacedLibraryTarget}.rolledback-${pending.restoreId}` : '');
      if (swaps.libraryStorageDir || (displacedLibraryDir && await exists(displacedLibraryDir))) {
        await runRollbackStep('libraryStorageDir', async () => {
          if (
            pending.rollbackLibraryDir
            && libraryDestination
            && await exists(libraryDestination)
            && !(await exists(pending.rollbackLibraryDir))
          ) {
            await moveDir(libraryDestination, pending.rollbackLibraryDir);
          }
          if (
            displacedLibraryTarget
            && displacedLibraryDir
            && await exists(displacedLibraryDir)
            && !(await exists(displacedLibraryTarget))
          ) {
            await moveDir(displacedLibraryDir, displacedLibraryTarget);
          }
        });
      } else {
        rollbackProgress.libraryStorageDir = true;
      }

      if (dataWasSwapped) {
        await runRollbackStep('dataDir', rollbackDataDirectory);
      } else {
        rollbackProgress.dataDir = true;
      }
    } else {
      // Import mode: strictly reverse order of completedSwaps: translatedPdfDir -> libraryStorageDir -> dataDir
      if (swaps.translatedPdfDir) {
        await runRollbackStep('translatedPdfDir', async () => {
          if (pending.oldTranslatedPdfDir && await exists(pending.oldTranslatedPdfDir)) {
            if (await exists(pending.targets.translatedPdfDir)) {
              const targetFailed = await ensureUniqueSiblingPath(`${pending.targets.translatedPdfDir}.failed-${pending.restoreId}`);
              await moveDir(pending.targets.translatedPdfDir, targetFailed);
            }
            await moveDir(pending.oldTranslatedPdfDir, pending.targets.translatedPdfDir);
            await fsp.rm(path.join(pending.targets.translatedPdfDir, PRE_IMPORT_MARKER_FILE), { force: true }).catch(() => {});
          }
        });
      } else {
        rollbackProgress.translatedPdfDir = true;
      }

      if (swaps.libraryStorageDir) {
        await runRollbackStep('libraryStorageDir', async () => {
          if (pending.oldLibraryDir && await exists(pending.oldLibraryDir)) {
            if (await exists(pending.targets.libraryStorageDir)) {
              const targetFailed = await ensureUniqueSiblingPath(`${pending.targets.libraryStorageDir}.failed-${pending.restoreId}`);
              await moveDir(pending.targets.libraryStorageDir, targetFailed);
            }
            await moveDir(pending.oldLibraryDir, pending.targets.libraryStorageDir);
            await fsp.rm(path.join(pending.targets.libraryStorageDir, PRE_IMPORT_MARKER_FILE), { force: true }).catch(() => {});
          }
        });
      } else {
        rollbackProgress.libraryStorageDir = true;
      }

      if (dataWasSwapped) {
        await runRollbackStep('dataDir', rollbackDataDirectory);
      } else {
        rollbackProgress.dataDir = true;
      }
    }

    // Verify original data is actually restored before declaring rollback complete.
    let verifiedRestored = firstRollbackError === null
      && rollbackProgress.translatedPdfDir === true
      && rollbackProgress.libraryStorageDir === true
      && rollbackProgress.dataDir === true;
    if (verifiedRestored && dataWasSwapped) {
      const liveDataPresent = await exists(base.dataDir);
      const oldDataStillDisplaced = Boolean(pending.oldDataDir && await exists(pending.oldDataDir));
      if (!liveDataPresent || oldDataStillDisplaced) {
        verifiedRestored = false;
        rollbackProgress.dataDir = false;
        firstRollbackError = codedError(
          'ROLLBACK_FAILED',
          'Original data directory was not restored after rollback attempt',
        );
      }
    }
    if (verifiedRestored && pending.mode !== 'rollback') {
      if (swaps.libraryStorageDir && pending.oldLibraryDir && await exists(pending.oldLibraryDir)) {
        verifiedRestored = false;
        rollbackProgress.libraryStorageDir = false;
        firstRollbackError = codedError('ROLLBACK_FAILED', 'Original library directory was not restored after rollback attempt');
      }
      if (verifiedRestored && swaps.translatedPdfDir && pending.oldTranslatedPdfDir && await exists(pending.oldTranslatedPdfDir)) {
        verifiedRestored = false;
        rollbackProgress.translatedPdfDir = false;
        firstRollbackError = codedError('ROLLBACK_FAILED', 'Original translated PDF directory was not restored after rollback attempt');
      }
    } else if (verifiedRestored && pending.mode === 'rollback') {
      if (displacedLibraryDir && await exists(displacedLibraryDir)) {
        verifiedRestored = false;
        rollbackProgress.libraryStorageDir = false;
        firstRollbackError = codedError('ROLLBACK_FAILED', 'Displaced library directory was not restored after rollback attempt');
      }
      if (verifiedRestored && displacedTranslatedDir && await exists(displacedTranslatedDir)) {
        verifiedRestored = false;
        rollbackProgress.translatedPdfDir = false;
        firstRollbackError = codedError('ROLLBACK_FAILED', 'Displaced translated PDF directory was not restored after rollback attempt');
      }
    }

    rollbackSucceeded = verifiedRestored;

    if (rollbackSucceeded) {
      const restoreError = {
        code: error?.code || 'RESTORE_APPLY_FAILED',
        message: error?.message || String(error),
        restoreId: pending.restoreId,
        dataWasSwapped,
      };
      await writeJsonAtomic(path.join(base.dataDir, '.settings', 'restore-error.json'), restoreError).catch(() => {});
      await fsp.rm(path.join(base.dataDir, '.settings', 'renderer-restore.json'), { force: true }).catch(() => {});
      if (pending.mode !== 'rollback' && dataWasSwapped && pending.rendererSnapshotPath && await exists(pending.rendererSnapshotPath)) {
        const snapshot = readJsonSync(pending.rendererSnapshotPath, {});
        const rollbackPayload = {
          restoreId: crypto.randomUUID(), mode: 'rollback', state: isRecord(snapshot) ? snapshot : {},
          pathMap: {}, rootMap: {}, warnings: [{ code: 'RESTORE_ROLLED_BACK' }],
        };
        await writeJsonAtomic(path.join(base.dataDir, '.settings', 'renderer-restore.json'), rollbackPayload);
      }
      await persistStep(base, pending, 'rolled-back');
    } else {
      const effectiveError = firstRollbackError || codedError('ROLLBACK_FAILED', 'Backup restore rollback failed');
      pending.lastRollbackError = {
        code: effectiveError.code || 'ROLLBACK_FAILED',
        message: effectiveError.message || String(effectiveError),
        at: new Date().toISOString(),
      };
      await persistStep(base, pending, 'rollback-failed');
      if (onError) await onError(effectiveError);
    }
  } catch (rollbackError) {
    rollbackSucceeded = false;
    if (!firstRollbackError) firstRollbackError = rollbackError;
    pending.lastRollbackError = {
      code: rollbackError?.code || 'ROLLBACK_FAILED',
      message: rollbackError?.message || String(rollbackError),
      at: new Date().toISOString(),
    };
    await persistStep(base, pending, 'rollback-failed').catch(() => {});
    if (onError) await onError(rollbackError);
  } finally {
    if (rollbackSucceeded) {
      await cleanupPendingRestoreArtifacts(base, pending);
    }
  }
  if (dialog?.showErrorBox) {
    const summaryMessage = rollbackSucceeded
      ? `The previous data was restored when possible. Details: ${error?.message || String(error)}`
      : `Rollback did not finish cleanly; pending.json was preserved so PaperQuay can retry recovery on next launch. Details: ${(firstRollbackError || error)?.message || String(error)}`;
    dialog.showErrorBox('PaperQuay restore failed', summaryMessage);
  }
  return { ok: rollbackSucceeded, error: rollbackSucceeded ? null : (firstRollbackError || codedError('ROLLBACK_FAILED', 'Backup restore rollback failed')) };
}

/**
 * @param {any} context
 * @param {Record<string, any>} [args]
 */
async function prepareRollback(context, { oldDataDir, currentRendererState = {} } = {}) {
  const base = rootPaths(getAppPaths(context));
  if (await exists(base.pendingPath)) throw codedError('RESTORE_LOCK_CONFLICT', 'Another backup restore is already pending');
  const selected = validateAbsoluteTarget(oldDataDir, 'oldDataDir');
  if (!/^PaperQuay\.pre-import-/.test(path.basename(selected)) || path.dirname(selected) !== path.dirname(base.dataDir)) {
    throw codedError('UNSAFE_DESTINATION', 'Rollback source must be a PaperQuay.pre-import-* directory under userData');
  }
  if (!(await exists(selected))) throw codedError('OLD_DATA_NOT_FOUND', 'Rollback directory does not exist');
  const marker = readPreImportMarker(selected);
  const hasMarkerMetadata = hasCompanionRollbackMetadata(marker);
  const priorSummary = hasMarkerMetadata
    ? {}
    : readJsonSync(path.join(base.dataDir, '.settings', 'restore-summary.json'), {});
  const selectedLibrarySettings = readLibrarySettings(path.join(selected, 'paperquay-library.sqlite'));
  const currentLibrarySettings = readLibrarySettings(base.libraryDatabasePath);
  const previous = hasMarkerMetadata
    ? (isRecord(marker.previous) ? marker.previous : {})
    : (isRecord(priorSummary.previous) ? priorSummary.previous : {});
  const restoreLibraryDir = previous.libraryStorageDir || selectedLibrarySettings.storageDir || '';
  const restoreTranslatedDir = previous.translatedPdfDir
    || selectedLibrarySettings.translatedPdfDir
    || (restoreLibraryDir ? path.join(restoreLibraryDir, 'translated-pdfs') : '');
  const restoreVaultDir = previous.notesVaultDir || selectedLibrarySettings.notesVaultDir || '';
  const rollbackLibraryDir = hasMarkerMetadata
    ? (typeof marker.oldLibraryDir === 'string' && marker.oldLibraryDir ? marker.oldLibraryDir : null)
    : (priorSummary.oldLibraryDir || null);
  const rollbackLibraryDestination = hasMarkerMetadata
    ? (marker.libraryStorageTarget || restoreLibraryDir)
    : (priorSummary.targets?.libraryStorageDir || restoreLibraryDir);
  const rollbackTranslatedPdfDir = hasMarkerMetadata
    ? (typeof marker.oldTranslatedPdfDir === 'string' && marker.oldTranslatedPdfDir ? marker.oldTranslatedPdfDir : null)
    : (priorSummary.oldTranslatedPdfDir || null);
  const rollbackTranslatedDestination = hasMarkerMetadata
    ? (marker.translatedPdfTarget || restoreTranslatedDir)
    : (priorSummary.targets?.translatedPdfDir || restoreTranslatedDir);
  const rollbackCurrentLibraryDir = currentLibrarySettings.storageDir
    || (hasMarkerMetadata ? '' : priorSummary.targets?.libraryStorageDir)
    || '';
  const rollbackCurrentTranslatedPdfDir = currentLibrarySettings.translatedPdfDir
    || (hasMarkerMetadata ? '' : priorSummary.targets?.translatedPdfDir)
    || '';
  const restoreId = `rollback-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const currentDataDir = `${base.dataDir}.rolledback-${restoreId}`;
  const rendererSnapshotPath = path.join(selected, '.settings', 'renderer-local-storage.pre-import.json');
  const stageMarkerPath = path.join(selected, '.settings', RESTORE_STAGE_MARKER_FILE);
  if (await exists(stageMarkerPath)) {
    throw codedError('RESTORE_LOCK_CONFLICT', 'Selected rollback directory already contains an active restore stage marker');
  }
  const rollbackSourceRestoreId = isRecord(marker) && typeof marker.restoreId === 'string' && marker.restoreId.trim()
    ? marker.restoreId.trim()
    : null;
  const stagingDir = path.join(base.restoreRoot, restoreId);
  try {
    await fsp.mkdir(stagingDir, { recursive: true, mode: 0o700 });
    if (!(await exists(rendererSnapshotPath))) await writeJsonAtomic(rendererSnapshotPath, currentRendererState);
    await writeJsonAtomic(stageMarkerPath, {
      restoreId,
      mode: 'rollback',
      createdAt: new Date().toISOString(),
    });
    const pending = sealPending({
      version: 1,
      restoreId,
      createdAt: new Date().toISOString(),
      mode: 'rollback',
      step: 'prepared',
      restoreStageMarker: true,
      rollbackSourceRestoreId,
      completedSwaps: {
        dataDir: false,
        libraryStorageDir: false,
        translatedPdfDir: false,
      },
      stagingDir,
      stagingDataDir: selected,
      stagingAssetsDir: path.join(path.dirname(selected), `.pq-rollback-${restoreId}`),
      rendererSnapshotPath,
      oldDataDir: currentDataDir,
      restoreDir: selected,
      targets: {
        dataDir: base.dataDir,
        libraryStorageDir: restoreLibraryDir,
        translatedPdfDir: restoreTranslatedDir,
        mineruCacheDir: base.mineruCacheDir,
        remotePdfDownloadDir: base.remotePdfDownloadDir,
        notesVaultDir: restoreVaultDir,
      },
      rollbackCurrentLibraryDir,
      rollbackLibraryDir,
      rollbackLibraryDestination,
      rollbackCurrentTranslatedPdfDir,
      rollbackTranslatedPdfDir,
      rollbackTranslatedDestination,
      previous,
      warnings: [],
      restorePayload: { restoreId, mode: 'rollback', state: readJsonSync(rendererSnapshotPath, {}), pathMap: {}, rootMap: {}, warnings: [] },
    });
    await writeJsonAtomic(base.pendingPath, pending);
    return { ok: true, restoreId, restartRequired: true };
  } catch (error) {
    const pendingRemainsPublished = await retractPublishedPendingIfMatches(base.pendingPath, restoreId);
    if (!pendingRemainsPublished) {
      const existingStageMarker = readJsonSync(stageMarkerPath, null);
      if (isRecord(existingStageMarker) && existingStageMarker.restoreId === restoreId) {
        await fsp.rm(stageMarkerPath, { force: true }).catch(() => {});
      }
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

function getRendererRestorePayload(appPaths, { maxAgeMs = 7 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const base = rootPaths(getAppPaths(appPaths));
  const restorePath = path.join(base.dataDir, '.settings', 'renderer-restore.json');
  const payload = readJsonSync(restorePath, null);
  if (!payload) return null;
  try {
    const stat = fs.statSync(restorePath);
    if (now - stat.mtimeMs > maxAgeMs) {
      fs.rmSync(restorePath, { force: true });
      fs.rmSync(path.join(base.dataDir, '.settings', 'renderer-local-storage.json'), { force: true });
      return null;
    }
  } catch { return null; }
  return payload;
}

function getBackupStatus(context) {
  const base = rootPaths(getAppPaths(context));
  const history = readJsonSync(path.join(base.dataDir, '.settings', 'backup-history.json'), []);
  const currentSummary = readJsonSync(path.join(base.dataDir, '.settings', 'restore-summary.json'), {});
  const oldDataDirs = [];
  try {
    for (const name of fs.readdirSync(path.dirname(base.dataDir))) {
      if (name.startsWith('PaperQuay.pre-import-')) oldDataDirs.push(path.join(path.dirname(base.dataDir), name));
    }
  } catch {}
  const oldDataDirDetails = oldDataDirs.flatMap((target) => {
    let createdAt;
    try { createdAt = fs.statSync(target).birthtime.toISOString(); } catch {}
    const marker = readPreImportMarker(target);
    const bytes = Number.isFinite(Number(marker?.sizeEstimate?.oldDataBytes))
      ? Number(marker.sizeEstimate.oldDataBytes)
      : (path.resolve(currentSummary.oldDataDir || '') === path.resolve(target)
        ? Number(currentSummary.sizeEstimate?.oldDataBytes) || undefined
        : undefined);
    const targetSummary = readJsonSync(path.join(target, '.settings', 'restore-summary.json'), null);
    const assetDetails = [];
    for (const [kind, directory, size] of [
      ['library', marker?.oldLibraryDir ?? targetSummary?.oldLibraryDir, marker?.sizeEstimate?.oldLibraryBytes ?? targetSummary?.sizeEstimate?.oldLibraryBytes],
      ['translated', marker?.oldTranslatedPdfDir ?? targetSummary?.oldTranslatedPdfDir, marker?.sizeEstimate?.oldTranslatedPdfBytes ?? targetSummary?.sizeEstimate?.oldTranslatedPdfBytes],
    ]) {
      if (!directory || !fs.existsSync(directory)) continue;
      let assetCreatedAt;
      try { assetCreatedAt = fs.statSync(directory).birthtime.toISOString(); } catch {}
      assetDetails.push({ path: directory, kind, ...(Number.isFinite(Number(size)) ? { bytes: Number(size), sizeBytes: Number(size) } : {}), createdAt: assetCreatedAt });
    }
    return [{ path: target, kind: 'data', ...(bytes === undefined ? {} : { bytes, sizeBytes: bytes }), createdAt }, ...assetDetails];
  });
  const knownDetails = new Set(oldDataDirDetails.map((item) => path.resolve(item.path)));
  for (const [kind, target, bytes] of [
    ['library', currentSummary.oldLibraryDir, currentSummary.sizeEstimate?.oldLibraryBytes],
    ['translated', currentSummary.oldTranslatedPdfDir, currentSummary.sizeEstimate?.oldTranslatedPdfBytes],
  ]) {
    if (!target || !fs.existsSync(target) || knownDetails.has(path.resolve(target))) continue;
    let createdAt;
    try { createdAt = fs.statSync(target).birthtime.toISOString(); } catch {}
    oldDataDirDetails.push({ path: target, kind, ...(Number.isFinite(Number(bytes)) ? { bytes: Number(bytes), sizeBytes: Number(bytes) } : {}), createdAt });
  }
  return {
    pendingRestore: hasPendingBackupRestore(base),
    lastExport: Array.isArray(history) ? history.find((item) => item.direction === 'export') || null : null,
    lastRestore: Array.isArray(history) ? history.find((item) => item.direction === 'import' || item.direction === 'rollback') || null : null,
    history: Array.isArray(history) ? history.slice(0, 5) : [],
    oldDataDirs,
    oldDataDirDetails,
  };
}

async function directorySizeAsync(target) {
  let total = 0;
  const stack = [target];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const next = path.join(current, entry.name);
      try {
        const stat = await fsp.lstat(next);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) stack.push(next);
        else if (stat.isFile()) total += stat.size;
      } catch {}
    }
  }
  return total;
}

function directorySize(target) {
  let total = 0;
  const stack = [target];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const next = path.join(current, entry.name);
      try {
        const stat = fs.lstatSync(next);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) stack.push(next);
        else if (stat.isFile()) total += stat.size;
      } catch {}
    }
  }
  return total;
}

const PRE_IMPORT_MARKER_FILE = '.paperquay-pre-import.json';
const DELETABLE_PRE_IMPORT_FILE = 'deletable-pre-import.json';
const PRE_IMPORT_DIR_PATTERN = /\.pre-import-\d+(?:-\d+)?$/;
const PRE_IMPORT_DATA_DIR_PATTERN = /^PaperQuay\.pre-import-\d+(?:-\d+)?$/;

function canonicalizeExistingPath(value) {
  const resolved = path.resolve(String(value || ''));
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    const suffix = [path.basename(resolved)];
    let ancestor = path.dirname(resolved);
    while (true) {
      try {
        const realAncestor = fs.realpathSync.native ? fs.realpathSync.native(ancestor) : fs.realpathSync(ancestor);
        return path.join(realAncestor, ...suffix);
      } catch {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return resolved;
        suffix.unshift(path.basename(ancestor));
        ancestor = parent;
      }
    }
  }
}

function comparableResolvedPath(value) {
  const canonical = canonicalizeExistingPath(value);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

async function writePreImportMarker(targetDir, role, restoreId, extra = {}) {
  const resolvedTarget = path.resolve(targetDir);
  await writeJsonAtomic(path.join(resolvedTarget, PRE_IMPORT_MARKER_FILE), {
    version: 1,
    product: 'PaperQuay',
    kind: 'pre-import-backup',
    role,
    restoreId: String(restoreId || ''),
    targetPath: resolvedTarget,
    createdAt: new Date().toISOString(),
    ...(isRecord(extra) ? extra : {}),
  });
}

function readPreImportMarker(target) {
  return readJsonSync(path.join(target, PRE_IMPORT_MARKER_FILE), null);
}

function hasCompanionRollbackMetadata(marker) {
  if (!isRecord(marker) || marker.product !== 'PaperQuay' || marker.kind !== 'pre-import-backup' || marker.role !== 'data') {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(marker, 'oldLibraryDir')
    || Object.prototype.hasOwnProperty.call(marker, 'libraryStorageTarget')
    || Object.prototype.hasOwnProperty.call(marker, 'oldTranslatedPdfDir')
    || Object.prototype.hasOwnProperty.call(marker, 'translatedPdfTarget')
    || isRecord(marker.previous);
}

function deletableAllowlistPath(base) {
  return path.join(base.restoreRoot, DELETABLE_PRE_IMPORT_FILE);
}

function readDeletableAllowlist(base) {
  const raw = readJsonSync(deletableAllowlistPath(base), null);
  return Array.isArray(raw?.entries) ? raw.entries.filter((entry) => entry && typeof entry.path === 'string') : [];
}

async function recordDeletablePreImportDirs(base, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const existing = readDeletableAllowlist(base);
  const byPath = new Map(existing.map((entry) => [comparableResolvedPath(entry.path), entry]));
  for (const entry of entries) {
    const resolved = path.resolve(entry.path);
    byPath.set(comparableResolvedPath(resolved), {
      path: resolved,
      role: entry.role,
      restoreId: String(entry.restoreId || ''),
      recordedAt: new Date().toISOString(),
    });
  }
  await writeJsonAtomic(deletableAllowlistPath(base), {
    version: 1,
    entries: [...byPath.values()],
  });
}

function hasValidPreImportMarker(target, expectedRoles) {
  const marker = readJsonSync(path.join(target, PRE_IMPORT_MARKER_FILE), null);
  if (!marker || marker.product !== 'PaperQuay' || marker.kind !== 'pre-import-backup') {
    return false;
  }
  if (expectedRoles && !expectedRoles.includes(marker.role)) {
    return false;
  }
  if (typeof marker.targetPath !== 'string' || !marker.targetPath) {
    return false;
  }
  return comparableResolvedPath(marker.targetPath) === comparableResolvedPath(target);
}

function hasLegacyPreImportDataSignature(target) {
  return fs.existsSync(path.join(target, '.settings'))
    || fs.existsSync(path.join(target, 'paperquay-library.sqlite'))
    || fs.existsSync(path.join(target, 'paperquay-notes.sqlite'));
}

/**
 * @param {any} context
 * @param {Record<string, any>} [args]
 */
function deleteOldData(context, { path: requestedPath } = {}) {
  const base = rootPaths(getAppPaths(context));
  const target = validateAbsoluteTarget(requestedPath, 'path');
  const targetComparable = comparableResolvedPath(target);
  const baseName = path.basename(target);

  if (!PRE_IMPORT_DIR_PATTERN.test(baseName)) {
    throw codedError('UNSAFE_DESTINATION', 'Refusing to delete a path without a PaperQuay pre-import suffix');
  }

  const status = getBackupStatus(context);
  const isSiblingOfDataDir = comparableResolvedPath(path.dirname(target))
    === comparableResolvedPath(path.dirname(base.dataDir));
  const allowedData = isSiblingOfDataDir
    && PRE_IMPORT_DATA_DIR_PATTERN.test(baseName)
    && status.oldDataDirs.some((candidate) => comparableResolvedPath(candidate) === targetComparable);

  // 绝不单独信任可能被篡改的 .settings/restore-summary.json：
  // 资产备份目录必须同时位于主进程维护的 PaperQuay-restore/deletable-pre-import.json
  // 只读白名单中，并在目录内携带主进程写入的 .paperquay-pre-import.json 标记文件。
  const allowlist = readDeletableAllowlist(base);
  const allowlistedAsset = allowlist.some(
    (entry) => (entry.role === 'library' || entry.role === 'translated')
      && comparableResolvedPath(entry.path) === targetComparable,
  );

  if (!allowedData && !allowlistedAsset) {
    throw codedError('UNSAFE_DESTINATION', 'Refusing to delete a path that is not in the main-process pre-import allowlist');
  }

  let targetStat = null;
  try {
    targetStat = fs.lstatSync(target);
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }

  if (targetStat) {
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      throw codedError('UNSAFE_DESTINATION', 'Refusing to delete a symbolic link or non-directory path');
    }
    const realParent = safeRealpathSync(path.dirname(target));
    const realTarget = safeRealpathSync(target);
    if (!pathInside(realParent, realTarget) || realTarget === realParent) {
      throw codedError('UNSAFE_DESTINATION', 'Delete path escaped its allowed parent');
    }
    if (allowedData) {
      const validDataMarker = hasValidPreImportMarker(target, ['data']) || hasLegacyPreImportDataSignature(target);
      if (!validDataMarker) {
        throw codedError('UNSAFE_DESTINATION', 'Refusing to delete a pre-import data directory missing PaperQuay backup markers');
      }
    } else if (!hasValidPreImportMarker(target, ['library', 'translated'])) {
      throw codedError('UNSAFE_DESTINATION', 'Refusing to delete a pre-import asset directory missing its PaperQuay marker');
    }
  }

  const freedBytes = targetStat ? directorySize(target) : 0;
  if (targetStat) {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }

  const remaining = allowlist.filter((entry) => comparableResolvedPath(entry.path) !== targetComparable);
  if (remaining.length !== allowlist.length) {
    try {
      fs.mkdirSync(base.restoreRoot, { recursive: true });
      fs.writeFileSync(
        deletableAllowlistPath(base),
        `${JSON.stringify({ version: 1, entries: remaining }, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // 白名单清理失败不影响删除结果。
    }
  }
  return { ok: true, freedBytes };
}

/**
 * @param {any} appPaths
 * @param {Record<string, any>} [args]
 */
async function handleRendererRestoreAck(appPaths, { restoreId, failedKeys = [] } = {}) {
  const base = rootPaths(getAppPaths(appPaths));
  const restorePath = path.join(base.dataDir, '.settings', 'renderer-restore.json');
  const payload = readJsonSync(restorePath, null);
  if (!payload || payload.restoreId !== restoreId) return { ok: true, ignored: true };
  const summaryPath = path.join(base.dataDir, '.settings', 'restore-summary.json');
  const summary = readJsonSync(summaryPath, {});
  const warnings = Array.isArray(summary.warnings) ? summary.warnings : [];
  if (Array.isArray(failedKeys) && failedKeys.length) warnings.push({ code: 'RENDERER_STORAGE_QUOTA', failedKeys: failedKeys.slice(0, 200) });
  summary.warnings = warnings;
  await writeJsonAtomic(summaryPath, summary);
  const historyPath = path.join(base.dataDir, '.settings', 'backup-history.json');
  const history = readJsonSync(historyPath, []);
  const records = Array.isArray(history) ? history : [];
  if (!records.some((record) => record.restoreId === restoreId)) {
    records.unshift({
      direction: payload.mode === 'rollback' ? 'rollback' : 'import',
      createdAt: summary.createdAt || new Date().toISOString(),
      completedAt: new Date().toISOString(),
      packagePath: summary.package?.packagePath,
      sourceVersion: summary.package?.version,
      result: 'success',
      warnings,
      restoreId,
    });
    await writeJsonAtomic(historyPath, records.slice(0, 5));
  }
  await fsp.rm(restorePath, { force: true });
  // RAG-10: 渲染层确认恢复水合完成后删除中转文件 .settings/renderer-local-storage.json，
  // 若恢复失败或尚未确认则保持原样作为安全兜底。
  await fsp.rm(path.join(base.dataDir, '.settings', 'renderer-local-storage.json'), { force: true }).catch(() => {});
  return { ok: true, ignored: false };
}

module.exports = {
  PRE_IMPORT_MARKER_FILE,
  applyPendingBackupRestore,
  cleanupOrphanBackupImports,
  deleteOldData,
  getBackupStatus,
  getRendererRestorePayload,
  handleRendererRestoreAck,
  hasPendingBackupRestore,
  inspectBackupPackage,
  isWindowsAbsolutePath,
  mapByRoot,
  moveDirectory,
  pendingBackupPath,
  pendingChecksum,
  prepareRollback,
  reencryptRestoredConfigSecrets,
  repairRestoredBackupPaths,
  stageBackupImport,
  stripRetiredParserSettings,
  validPending,
};
