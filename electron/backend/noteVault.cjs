const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cleanString, now } = require('./utils.cjs');
const { hasUnsafePathSyntax, isUncPath, isWithinRoot } = require('./pathPolicy.cjs');
const { parseMarkdownToTiptap } = require('../../src/shared/markdownToTiptap.cjs');
const { extractNoteAnchorIds } = require('./noteStore.cjs');

function isNotFoundFsError(error) {
  return error?.code === 'ENOENT';
}

function isSamePhysicalVaultPath(pathA, pathB, statFn) {
  if (process.platform === 'win32' && path.resolve(pathA).toLowerCase() === path.resolve(pathB).toLowerCase()) return true;
  const sameIdentity = ([a, b]) => Boolean(a && b && a.dev === b.dev && a.ino && a.ino === b.ino);
  try {
    const a = statFn(pathA);
    const b = statFn(pathB);
    if (a?.then || b?.then) return Promise.all([a, b]).then(sameIdentity);
    return sameIdentity([a, b]);
  } catch (error) {
    if (isNotFoundFsError(error)) return false;
    throw error;
  }
}

const ALLOWED_VAULT_PAGE_KINDS = new Set([
  'paper-card',
  'concept',
  'synthesis',
  'qa',
  'excerpt',
  'index',
  'log',
  'overview',
]);

function sanitizeVaultPageKind(value) {
  const cleaned = cleanString(value);
  return cleaned && ALLOWED_VAULT_PAGE_KINDS.has(cleaned) ? cleaned : null;
}

// PaperQuay 笔记 Markdown vault 双向同步。
//
// 设计约束（见 docs/notes-charter.md）：
// - Tiptap JSON 是唯一事实源；vault 里的 .md 是外部可编辑的镜像，不是存储格式。
// - frontmatter 的 id 是同步锚；Obsidian 侧禁止改 id，无 id 的文件视为新笔记。
// - 锚点（anchors）以 JSON 原样写入 frontmatter；正文中的已知锚点链接由共享解析器恢复。
// - 只管理 manifest 记录过的文件：用户自己的 Obsidian 文件（无 id 且未被导入过）不会被删除。

const VAULT_MANIFEST_NAME = '.paperquay-vault.json';
// 文件系统保留字符 + 控制字符（必须写成转义，否则源码会被误识别为二进制）。
// eslint-disable-next-line no-control-regex -- 需要匹配并剔除不可见控制字符，保持原有字节级语义
const UNSAFE_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;

function sanitizeFileName(value, fallback = 'untitled') {
  const cleaned = cleanString(value)
    .replace(UNSAFE_FILENAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return (cleaned || fallback).slice(0, 80);
}

function sanitizePathSegment(value) {
  return sanitizeFileName(value, 'folder');
}

function normalizeLineEndings(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTagKey(tags) {
  if (!Array.isArray(tags)) return '';
  return [...new Set(
    tags
      .map((tag) => cleanString(String(tag)).replace(/^#/, '').toLowerCase())
      .filter(Boolean),
  )].sort().join('\u0000');
}

function parseYamlScalar(rawValue) {
  const value = String(rawValue ?? '').trim();
  if (value === 'null' || value === '~' || value === '') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[[{"]/.test(value) || /^-?\d+(\.\d+)?$/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      if (value.startsWith('[') && value.endsWith(']')) {
        const inner = value.slice(1, -1).trim();
        if (!inner) return [];
        return inner
          .split(',')
          .map((item) => parseYamlScalar(item))
          .filter((item) => item !== null && item !== '');
      }
      return value;
    }
  }
  return value;
}

function shouldQuoteYamlString(text) {
  if (text === '') return true;
  if (/^\s|\s$/.test(text)) return true;
  if (/^(?:null|~|true|false|-?\d+(?:\.\d+)?)$/i.test(text)) return true;
  if (/^['\-?>|@&*!%]/.test(text)) return true;
  return /[[\]:#{}"\n\r]/.test(text);
}

// ---- 极简 frontmatter 编解码：兼容 Obsidian Properties 多行 YAML 列表与单引号 ----
function encodeFrontmatter(fields) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value === null) {
      lines.push(`${key}: null`);
    } else if (Array.isArray(value) || typeof value === 'object') {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      lines.push(`${key}: ${value}`);
    } else {
      const text = String(value);
      lines.push(`${key}: ${shouldQuoteYamlString(text) ? JSON.stringify(text) : text}`);
    }
  }
  lines.push('---');
  return lines.join('\n');
}

function decodeFrontmatter(text) {
  const normalized = normalizeLineEndings(text);
  if (!normalized.startsWith('---\n')) return { fields: {}, body: normalized };
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return { fields: {}, body: normalized };
  const afterClose = normalized.slice(end + 4);
  if (afterClose !== '' && !afterClose.startsWith('\n')) {
    return { fields: {}, body: normalized };
  }

  const raw = normalized.slice(4, end);
  const body = afterClose.startsWith('\n') ? afterClose.slice(1) : '';
  const fields = {};
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    const value = rawValue.trim();
    if (value === '') {
      const items = [];
      let cursor = i + 1;
      while (cursor < lines.length) {
        const nextLine = lines[cursor];
        if (!nextLine.trim()) {
          cursor += 1;
          continue;
        }
        const listMatch = nextLine.match(/^\s*-\s+(.*)$/);
        if (!listMatch) break;
        const parsedItem = parseYamlScalar(listMatch[1]);
        if (parsedItem !== null && parsedItem !== '') items.push(parsedItem);
        cursor += 1;
      }
      if (items.length > 0) {
        fields[key] = items;
        i = cursor - 1;
      } else {
        fields[key] = null;
      }
      continue;
    }
    fields[key] = parseYamlScalar(value);
  }
  return { fields, body };
}

// ---- 可暂停的文件系统流程 ----
// syncNow 在 Electron 主线程运行。为此把文件扫描/读写写成 generator：把每个 IO
// 作为 operation 交还驱动层。
// - 手动同步（默认）：小 vault 由同步驱动一次跑完（保持旧 API 行为），超过
//   SYNC_IO_BUDGET 个 IO 后交给异步驱动。
// - 后台同步（options.background）：从第一个 IO 起就走异步驱动（调用栈内不做
//   文件 IO），每 ASYNC_CHUNK_IO 次 IO 用 setImmediate 让出事件循环，使 1000
//   文件基准下每块连续 CPU（解析/序列化/DB 写入）保持在 16ms 以内。
// - 取消：options.shouldCancel() 或 AbortSignal。驱动在每个 IO 前检查，取消后
//   不再执行任何 IO（不写 manifest、不删文件），返回 cancelled:true 的 stats。
// 预算按「文件系统操作数」计。一个导入文件约 2 个 IO（读 + stat），
// 一个导出文件约 3 个 IO。同步前缀 20 个 IO 足够覆盖 1-2 篇笔记的小 vault
// （保持旧调用方直接读 stats）；异步每 8 个 IO 让出一次事件循环。
const SYNC_IO_BUDGET = 20;
const ASYNC_CHUNK_IO = 8;

function createCancellationCheck(options = {}) {
  const signal = options.signal;
  const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
  if (!signal && !shouldCancel) return null;
  return () => Boolean((signal && signal.aborted) || (shouldCancel && shouldCancel()));
}

function createSyncStats(vaultDir) {
  return {
    vaultDir,
    exported: 0,
    imported: 0,
    created: 0,
    updated: 0,
    removed: 0,
    skipped: 0,
    conflicts: 0,
    errors: [],
    total: 0,
    createdFolders: 0,
    cancelled: false,
  };
}

// 取消时生成器可能停在任意 yield 上：return() 让它在不执行剩余 IO 的情况下结束，
// stats 保留已完成的计数并标记 cancelled。
function finishCancelledFlow(flow, stats) {
  if (stats) stats.cancelled = true;
  try {
    flow.return(stats);
  } catch {
    // 生成器已被关闭时忽略。
  }
  return stats;
}

// 阶段边界（例如全量笔记水合）是同步大块 CPU；插入 yield 操作让异步驱动在它们
// 前后各让出一次事件循环，避免与相邻分片的 CPU 叠加成一次 >16ms 的停顿。
const YIELD_OPERATION = { type: 'yield' };

function* loadManifestFlow(vaultDir) {
  try {
    const raw = JSON.parse(
      yield { type: 'readFile', abs: path.join(vaultDir, VAULT_MANIFEST_NAME), encoding: 'utf8' },
    );
    const files = raw && typeof raw.files === 'object' && raw.files ? raw.files : {};
    const normalizedFiles = {};
    const metadata = {};
    for (const [noteId, value] of Object.entries(files)) {
      if (typeof value === 'string') {
        normalizedFiles[noteId] = value;
      } else if (value && typeof value === 'object') {
        normalizedFiles[noteId] = cleanString(value.path);
        metadata[noteId] = {
          exportedUpdatedAt: Number(value.exportedUpdatedAt) || 0,
          contentHash: cleanString(value.contentHash),
        };
      }
    }
    return {
      files: normalizedFiles,
      metadata: raw && typeof raw.metadata === 'object' && raw.metadata ? raw.metadata : metadata,
    };
  } catch {
    return { files: {}, metadata: {} };
  }
}

function* saveManifestFlow(vaultDir, manifest) {
  yield {
    type: 'writeFile',
    abs: path.join(vaultDir, VAULT_MANIFEST_NAME),
    data: JSON.stringify({ version: 2, files: manifest.files, metadata: manifest.metadata, updatedAt: now() }, null, 2),
  };
}

function contentHash(value) {
  return crypto.createHash('sha256').update(normalizeLineEndings(value), 'utf8').digest('hex');
}

function safeRealpathSync(filePath) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

function canonicalizeExistingAncestor(filePath) {
  const absolute = path.resolve(filePath);
  const real = safeRealpathSync(absolute);
  if (real) return real;
  const suffix = [path.basename(absolute)];
  let ancestor = path.dirname(absolute);
  while (true) {
    const realAncestor = safeRealpathSync(ancestor);
    if (realAncestor) return path.join(realAncestor, ...suffix);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return absolute;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
}

async function safeRealpathAsync(filePath) {
  try {
    return fs.promises.realpath ? await fs.promises.realpath(filePath) : safeRealpathSync(filePath);
  } catch {
    return null;
  }
}

async function canonicalizeExistingAncestorAsync(filePath) {
  const absolute = path.resolve(filePath);
  const real = await safeRealpathAsync(absolute);
  if (real) return real;
  const suffix = [path.basename(absolute)];
  let ancestor = path.dirname(absolute);
  while (true) {
    const realAncestor = await safeRealpathAsync(ancestor);
    if (realAncestor) return path.join(realAncestor, ...suffix);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return absolute;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
}

const { comparablePath } = require('../shared/pathUtils.cjs');

/**
 * 将 vault 内相对路径安全解析为真实绝对路径：
 * 拒绝绝对路径、`..`、驱动器前缀、UNC/设备路径、ADS，以及经符号链接逃逸 vaultDir 的路径。
 */
function resolveVaultChildPath(vaultDir, rel, options = {}) {
  if (typeof rel !== 'string') return null;
  const raw = rel.trim();
  if (!raw || raw.includes('\0')) return null;
  if (hasUnsafePathSyntax(raw) || isUncPath(raw)) return null;
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    return null;
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes(':'))) {
    return null;
  }
  const verifyRealpath = options.verifyRealpath !== false;
  const canonicalVaultRoot = options.canonicalVaultRoot
    || (verifyRealpath ? canonicalizeExistingAncestor(path.resolve(vaultDir)) : path.resolve(vaultDir));
  const candidate = path.resolve(canonicalVaultRoot, ...segments);
  const resolvedCandidate = verifyRealpath ? canonicalizeExistingAncestor(candidate) : candidate;
  if (
    !isWithinRoot(resolvedCandidate, canonicalVaultRoot)
    || comparablePath(resolvedCandidate) === comparablePath(canonicalVaultRoot)
  ) {
    return null;
  }
  return resolvedCandidate;
}

function* resolveVerifiedVaultChildFlow(vaultDir, rel, canonicalVaultRoot) {
  const candidate = resolveVaultChildPath(vaultDir, rel, { canonicalVaultRoot, verifyRealpath: false });
  if (!candidate) return null;
  const realTarget = yield { type: 'realpath', abs: candidate };
  if (
    !realTarget
    || !isWithinRoot(realTarget, canonicalVaultRoot)
    || comparablePath(realTarget) === comparablePath(canonicalVaultRoot)
  ) {
    return null;
  }
  return realTarget;
}

function isConflictMarkdownFile(rel, fields) {
  if (cleanString(fields?.conflictOf)) return true;
  return /--conflict-\d{8}-\d{6}(?:-\d+)?\.md$/i.test(path.basename(rel));
}

function buildConflictFileContent(fields, body, noteId, timestamp, extraFields = null) {
  const nextFields = { ...(fields && typeof fields === 'object' ? fields : {}) };
  delete nextFields.id;
  nextFields.conflictOf = noteId;
  nextFields.conflictAt = new Date(timestamp).toISOString();
  if (extraFields && typeof extraFields === 'object') {
    for (const [key, value] of Object.entries(extraFields)) {
      if (value !== undefined) nextFields[key] = value;
    }
  }
  const normalizedBody = String(body || '').replace(/^\n+/, '');
  return `${encodeFrontmatter(nextFields)}\n\n${normalizedBody}${normalizedBody.endsWith('\n') ? '' : '\n'}`;
}

function conflictPath(rel, timestamp, sequence = 0) {
  const extension = path.extname(rel);
  const base = rel.slice(0, -extension.length);
  const stamp = new Date(timestamp).toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15);
  const suffix = sequence > 0 ? `-${sequence + 1}` : '';
  return `${base}--conflict-${stamp}${suffix}${extension || '.md'}`;
}

function* listMarkdownFilesFlow(rootDir, canonicalVaultRoot) {
  const vaultRoot = canonicalVaultRoot || path.resolve(rootDir);
  const result = [];
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop();
    const abs = rel
      ? resolveVaultChildPath(rootDir, rel, { canonicalVaultRoot: vaultRoot, verifyRealpath: false })
      : vaultRoot;
    if (!abs) continue;
    let entries = [];
    try {
      entries = yield { type: 'readdir', abs };
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const verifiedDir = yield* resolveVerifiedVaultChildFlow(rootDir, entryRel, vaultRoot);
        if (verifiedDir) {
          stack.push(entryRel);
        }
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        if (resolveVaultChildPath(rootDir, entryRel, { canonicalVaultRoot: vaultRoot, verifyRealpath: false })) {
          result.push(entryRel);
        }
      }
    }
  }
  return result;
}

function assertPathWithinVaultSync(targetPath, vaultRoot) {
  if (!vaultRoot) return;
  const canonicalTarget = canonicalizeExistingAncestor(targetPath);
  if (!isWithinRoot(canonicalTarget, vaultRoot)) {
    /** @type {Error & { code?: string }} */
    const error = new Error(`Vault path escaped root: ${targetPath}`);
    error.code = 'EPERM';
    throw error;
  }
}

async function assertPathWithinVaultAsync(targetPath, vaultRoot) {
  if (!vaultRoot) return;
  const canonicalTarget = await canonicalizeExistingAncestorAsync(targetPath);
  if (!isWithinRoot(canonicalTarget, vaultRoot)) {
    /** @type {Error & { code?: string }} */
    const error = new Error(`Vault path escaped root: ${targetPath}`);
    error.code = 'EPERM';
    throw error;
  }
}

function executeIo(operation) {
  switch (operation.type) {
    case 'samePhysicalPath':
      return isSamePhysicalVaultPath(operation.pathA, operation.pathB, fs.lstatSync);
    case 'readFile': {
      const stat = fs.lstatSync(operation.abs);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        /** @type {Error & { code?: string }} */
        const error = new Error(`Refusing to read symbolic link or non-file in vault: ${operation.abs}`);
        error.code = 'EPERM';
        throw error;
      }
      return fs.readFileSync(operation.abs, operation.encoding || 'utf8');
    }
    case 'stat':
      return fs.statSync(operation.abs);
    case 'readdir':
      return fs.readdirSync(operation.abs, { withFileTypes: true });
    case 'realpath':
      return canonicalizeExistingAncestor(operation.abs);
    case 'mkdir':
      assertPathWithinVaultSync(operation.dir, operation.vaultRoot);
      return fs.mkdirSync(operation.dir, { recursive: true });
    case 'writeFile': {
      assertPathWithinVaultSync(path.dirname(operation.abs), operation.vaultRoot);
      let existingStat = null;
      try {
        existingStat = fs.lstatSync(operation.abs);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
        /** @type {Error & { code?: string }} */
        const error = new Error(`Refusing to overwrite symbolic link or non-file in vault: ${operation.abs}`);
        error.code = 'EPERM';
        throw error;
      }
      return fs.writeFileSync(operation.abs, operation.data, operation.encoding || 'utf8');
    }
    case 'remove': {
      let stat;
      try {
        stat = fs.lstatSync(operation.abs);
      } catch (error) {
        if (error?.code === 'ENOENT') return undefined;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        /** @type {Error & { code?: string }} */
        const error = new Error(`Refusing to remove symbolic link or non-file in vault: ${operation.abs}`);
        error.code = 'EPERM';
        throw error;
      }
      if (operation.expectedContentHash) {
        const current = fs.readFileSync(operation.abs, 'utf8');
        if (
          contentHash(current) !== operation.expectedContentHash
          || (operation.expectedNoteId && cleanString(decodeFrontmatter(current).fields.id) !== operation.expectedNoteId)
        ) {
          /** @type {Error & { code?: string }} */
          const conflict = new Error(`Refusing to remove modified vault file: ${operation.abs}`);
          conflict.code = 'VAULT_CONFLICT';
          throw conflict;
        }
      }
      return fs.unlinkSync(operation.abs);
    }
    case 'utimes':
      return fs.utimesSync(operation.abs, operation.mtime, operation.mtime);
    default:
      throw new Error(`Unsupported vault IO operation: ${operation.type}`);
  }
}

async function executeIoAsync(operation) {
  switch (operation.type) {
    case 'samePhysicalPath':
      try {
        return await isSamePhysicalVaultPath(operation.pathA, operation.pathB, fs.promises.lstat);
      } catch (error) {
        if (isNotFoundFsError(error)) return false;
        throw error;
      }
    case 'readFile': {
      const stat = await fs.promises.lstat(operation.abs);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        /** @type {Error & { code?: string }} */
        const error = new Error(`Refusing to read symbolic link or non-file in vault: ${operation.abs}`);
        error.code = 'EPERM';
        throw error;
      }
      return fs.promises.readFile(operation.abs, operation.encoding || 'utf8');
    }
    case 'stat':
      return fs.promises.stat(operation.abs);
    case 'readdir':
      return fs.promises.readdir(operation.abs, { withFileTypes: true });
    case 'realpath':
      return canonicalizeExistingAncestorAsync(operation.abs);
    case 'mkdir':
      await assertPathWithinVaultAsync(operation.dir, operation.vaultRoot);
      return fs.promises.mkdir(operation.dir, { recursive: true });
    case 'writeFile': {
      await assertPathWithinVaultAsync(path.dirname(operation.abs), operation.vaultRoot);
      let existingStat = null;
      try {
        existingStat = await fs.promises.lstat(operation.abs);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
        /** @type {Error & { code?: string }} */
        const error = new Error(`Refusing to overwrite symbolic link or non-file in vault: ${operation.abs}`);
        error.code = 'EPERM';
        throw error;
      }
      return fs.promises.writeFile(operation.abs, operation.data, operation.encoding || 'utf8');
    }
    case 'remove': {
      let stat;
      try {
        stat = await fs.promises.lstat(operation.abs);
      } catch (error) {
        if (error?.code === 'ENOENT') return undefined;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        /** @type {Error & { code?: string }} */
        const error = new Error(`Refusing to remove symbolic link or non-file in vault: ${operation.abs}`);
        error.code = 'EPERM';
        throw error;
      }
      if (operation.expectedContentHash) {
        const current = await fs.promises.readFile(operation.abs, 'utf8');
        if (
          contentHash(current) !== operation.expectedContentHash
          || (operation.expectedNoteId && cleanString(decodeFrontmatter(current).fields.id) !== operation.expectedNoteId)
        ) {
          /** @type {Error & { code?: string }} */
          const conflict = new Error(`Refusing to remove modified vault file: ${operation.abs}`);
          conflict.code = 'VAULT_CONFLICT';
          throw conflict;
        }
      }
      return fs.promises.unlink(operation.abs);
    }
    case 'utimes':
      return fs.promises.utimes(operation.abs, operation.mtime, operation.mtime);
    default:
      throw new Error(`Unsupported vault IO operation: ${operation.type}`);
  }
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function driveFlowAsync(flow, firstOperation, options = {}) {
  const {
    stats = null,
    shouldCancel = null,
    asyncChunkIo = ASYNC_CHUNK_IO,
    executeAsync = executeIoAsync,
    yieldToLoop = yieldToEventLoop,
  } = options;
  let operation = firstOperation;
  let input;
  let error = null;
  let executed = 0;

  for (;;) {
    if (operation) {
      if (shouldCancel && shouldCancel()) return finishCancelledFlow(flow, stats);
      if (operation.type === 'yield') {
        // 只让出事件循环，不算一次文件 IO，也不占用分片预算。
        await yieldToLoop();
        operation = null;
      } else {
        executed += 1;
        try {
          input = await executeAsync(operation);
          error = null;
        } catch (caught) {
          error = caught;
        }
        operation = null;
        if (executed % asyncChunkIo === 0) await yieldToLoop();
      }
    }

    let step = error ? flow.throw(error) : flow.next(input);
    error = null;
    input = undefined;
    if (step.done) return step.value;
    operation = step.value;
  }
}

// 小负载同步跑完（保持 syncNow 的旧返回值，测试和直接调用方无需 await）；
// 超过预算或 background 模式切换为异步驱动，避免一次性阻塞主线程。
function driveFlow(flow, options = {}) {
  const {
    background = false,
    stats = null,
    shouldCancel = null,
    syncIoBudget = SYNC_IO_BUDGET,
    asyncChunkIo = ASYNC_CHUNK_IO,
    executeSync = executeIo,
    executeAsync = executeIoAsync,
    yieldToLoop = yieldToEventLoop,
  } = options;

  let step = flow.next();
  if (step.done) return step.value;

  const asyncOptions = { stats, shouldCancel, asyncChunkIo, executeAsync, yieldToLoop };

  // 后台模式不在调用栈内执行任何 IO：首个 mkdir 也交给异步驱动。
  if (background) {
    return driveFlowAsync(flow, step.value, asyncOptions);
  }

  let operation = step.value;
  let input;
  let error = null;
  let executed = 0;

  while (executed < syncIoBudget) {
    if (shouldCancel && shouldCancel()) return finishCancelledFlow(flow, stats);
    if (operation.type === 'yield') {
      // 同步驱动无法让出主线程；边界 yield 直接跳过，语义与异步驱动一致。
      step = flow.next(undefined);
      if (step.done) return step.value;
      operation = step.value;
      continue;
    }
    executed += 1;
    try {
      input = executeSync(operation);
      error = null;
    } catch (caught) {
      error = caught;
    }
    step = error ? flow.throw(error) : flow.next(input);
    error = null;
    input = undefined;
    if (step.done) return step.value;
    operation = step.value;
  }

  return driveFlowAsync(flow, operation, asyncOptions);
}

function noteBody(note) {
  return (note.contentText || note.content || '').replace(/\s+$/u, '');
}

// ---- Tiptap JSON → Markdown 序列化（痛点 7 导出约定）----
// 内联 paperReference 渲染为顺序编码 [n]（按首次出现编号、同 paperId 同号），文末追加
// GB/T 7714 参考文献列表；锚点块序列化为 paperquay://anchor/<id> 链接，锚点 ID 不丢。
// Tiptap JSON 是唯一事实源；Markdown 导出和共享解析器只负责交换格式。

function escapeMarkdownText(text) {
  return String(text).replace(/([\\`*_[\]])/g, '\\$1');
}

function serializeInline(node, ctx) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') {
    let text = escapeMarkdownText(node.text ?? '');
    for (const mark of node.marks ?? []) {
      if (mark.type === 'bold') text = `**${text}**`;
      else if (mark.type === 'italic') text = `*${text}*`;
      else if (mark.type === 'strike') text = `~~${text}~~`;
      else if (mark.type === 'code') text = `\`${String(node.text ?? '')}\``;
      else if (mark.type === 'link' && mark.attrs?.href) text = `[${text}](${mark.attrs.href})`;
    }
    return text;
  }
  if (node.type === 'hardBreak') return '  \n';
  if (node.type === 'inlineMath') {
    const latex = String(node.attrs?.latex ?? '').trim();
    return latex ? `$${latex}$` : '';
  }
  if (node.type === 'paperReference') {
    const paperId = cleanString(node.attrs?.paperId);
    const label = cleanString(node.attrs?.label) || paperId;
    if (!paperId) return `@${label}`;
    if (!ctx.refNumberByPaperId.has(paperId)) {
      ctx.refNumberByPaperId.set(paperId, ctx.refNumberByPaperId.size + 1);
      ctx.refs.push({ paperId, label });
    }
    return `[${ctx.refNumberByPaperId.get(paperId)}]`;
  }
  if (node.type === 'noteAnchorLink') {
    const anchorId = cleanString(node.attrs?.anchorId);
    const label = cleanString(node.attrs?.label) || '锚点';
    return anchorId ? `[${label}](paperquay://anchor/${anchorId})` : label;
  }
  if (node.type === 'wikiLink') {
    const noteId = cleanString(node.attrs?.noteId);
    const currentTitle = noteId ? ctx.notesById?.get(noteId)?.title : '';
    const label = cleanString(currentTitle) || cleanString(node.attrs?.label) || cleanString(node.attrs?.title) || cleanString(node.attrs?.id) || '';
    const heading = cleanString(node.attrs?.heading);
    const alias = cleanString(node.attrs?.alias);
    const destination = heading ? `${label}#${heading}` : label;
    return label ? `[[${destination}${alias ? `|${alias}` : ''}]]` : '';
  }
  if (node.type === 'hashTag') {
    const tag = cleanString(node.attrs?.tag) || cleanString(node.attrs?.label) || '';
    return tag ? `#${tag}` : '';
  }
  return serializeChildrenInline(node, ctx);
}

function serializeChildrenInline(node, ctx) {
  return (node.content ?? []).map((child) => serializeInline(child, ctx)).join('');
}

function serializeBlock(node, ctx, indent = '') {
  if (!node || typeof node !== 'object') return '';
  switch (node.type) {
    case 'paragraph': {
      const text = serializeChildrenInline(node, ctx);
      return text ? `${indent}${text}` : '';
    }
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${indent}${'#'.repeat(level)} ${serializeChildrenInline(node, ctx)}`;
    }
    case 'blockquote': {
      const inner = serializeBlocks(node.content, ctx, '');
      return inner
        .split('\n')
        .map((line) => (line ? `${indent}> ${line}` : `${indent}>`))
        .join('\n');
    }
    case 'codeBlock': {
      const lang = cleanString(node.attrs?.language);
      const code = (node.content ?? []).map((child) => child.text ?? '').join('');
      return `${indent}\`\`\`${lang}\n${code}\n${indent}\`\`\``;
    }
    case 'horizontalRule':
      return `${indent}---`;
    case 'blockMath': {
      const latex = String(node.attrs?.latex ?? '').trim();
      if (!latex) return '';
      const lines = latex.split('\n').map((line) => `${indent}${line}`);
      return [`${indent}$$`, ...lines, `${indent}$$`].join('\n');
    }
    case 'bulletList':
    case 'orderedList': {
      const ordered = node.type === 'orderedList';
      return (node.content ?? [])
        .map((item, index) => {
          const marker = ordered ? `${index + 1}. ` : '- ';
          const inner = serializeBlocks(item.content, ctx, `${indent}  `);
          const lines = inner.split('\n');
          const first = lines[0]?.replace(new RegExp(`^${indent}  `), '') ?? '';
          const rest = lines.slice(1).filter((line) => line !== '');
          return [`${indent}${marker}${first}`, ...rest].join('\n');
        })
        .filter(Boolean)
        .join('\n');
    }
    case 'taskList': {
      const indentPrefix = new RegExp(`^${escapeRegExp(indent)}  `);
      return (node.content ?? [])
        .map((item) => {
          const checked = item?.attrs?.checked === true;
          const marker = checked ? '- [x] ' : '- [ ] ';
          const inner = serializeBlocks(item?.content, ctx, `${indent}  `);
          const lines = inner.split('\n');
          const first = lines[0]?.replace(indentPrefix, '') ?? '';
          const rest = lines.slice(1).filter((line) => line !== '');
          return [`${indent}${marker}${first}`, ...rest].join('\n');
        })
        .filter(Boolean)
        .join('\n');
    }
    case 'noteAnchorBlock': {
      // 锚点块：保留 anchorId 于 URI，并在下方附只读原文摘录供 Obsidian 阅读；
      // 回导时始终以 frontmatter anchors[] 为权威（ADR-0002），不改写原文快照。
      const anchorId = cleanString(node.attrs?.anchorId);
      const canonicalAnchor = anchorId ? ctx.anchorsById?.get(anchorId) : null;
      const label = cleanString(node.attrs?.label) || cleanString(canonicalAnchor?.label) || cleanString(node.attrs?.sourceTitle) || '锚点';
      const inner = serializeBlocks(node.content, ctx, '');
      const excerpt = cleanString(canonicalAnchor?.excerpt) || cleanString(node.attrs?.excerpt);
      const head = anchorId ? `> 📎 [${label}](paperquay://anchor/${anchorId})` : `> 📎 ${label}`;
      const bodyText = inner || excerpt;
      if (!bodyText) return head;
      const quotedLines = normalizeLineEndings(bodyText)
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'));
      return `${head}\n${quotedLines.join('\n')}`;
    }
    case 'table': {
      const tableRows = (node.content ?? []).filter((row) => row && row.type === 'tableRow');
      if (tableRows.length === 0) return '';
      const serializeCell = (cell) => {
        const parts = (cell?.content ?? [])
          .map((child) => {
            if (!child || typeof child !== 'object') return '';
            if (child.type === 'paragraph') return serializeChildrenInline(child, ctx);
            return serializeBlock(child, ctx, '');
          })
          .filter((part) => part !== '');
        return parts
          .join('<br>')
          .replace(/\r?\n/g, '<br>')
          .replace(/(?<!\\)\|/g, '\\|')
          .trim();
      };
      const serializedRows = tableRows.map((row) => (row.content ?? []).map(serializeCell));
      const colCount = Math.max(1, ...serializedRows.map((cells) => cells.length));
      const formatRow = (cells) => {
        const padded = cells.length < colCount
          ? [...cells, ...Array(colCount - cells.length).fill('')]
          : cells;
        return `${indent}| ${padded.join(' | ')} |`;
      };
      const headerLine = formatRow(serializedRows[0]);
      const dividerLine = `${indent}| ${Array(colCount).fill('---').join(' | ')} |`;
      const bodyLines = serializedRows.slice(1).map(formatRow);
      return [headerLine, dividerLine, ...bodyLines].join('\n');
    }
    case 'image': {
      const src = cleanString(node.attrs?.src);
      const alt = cleanString(node.attrs?.alt).replace(/[\\\]]/g, '\\$&');
      const title = cleanString(node.attrs?.title).replace(/[\\"]/g, '\\$&');
      const destination = /\s|[()]/.test(src) ? '<' + src + '>' : src;
      return src ? `${indent}![${alt}](${destination}${title ? ` "${title}"` : ''})` : '';
    }
    default: {
      // 未知块（table/noteComponentBlock 等）：退化为纯文本，保证内容不丢。
      const text = serializeChildrenInline(node, ctx) || (typeof node.text === 'string' ? node.text : '');
      return text ? `${indent}${text}` : '';
    }
  }
}

function serializeBlocks(content, ctx, indent = '') {
  return (content ?? [])
    .map((child) => serializeBlock(child, ctx, indent))
    .filter((block) => block !== '')
    .join('\n\n');
}

// GB/T 7714-2015 顺序编码制（与 src/features/notes/bibliography.ts 同规则的精简移植；
// 后端无法 import TS，改动时请同步两侧）。
function formatGbt7714Entry(paper, fallbackLabel) {
  const clean = (value) => String(value ?? '').trim().replace(/[.。]+$/, '');
  if (!paper) return `${clean(fallbackLabel)}.`;
  const names = (Array.isArray(paper.authors) ? paper.authors : [])
    .map((author) => clean(typeof author === 'string' ? author : author?.name))
    .filter(Boolean);
  let authors = names.slice(0, 3).join(', ');
  if (names.length > 3) {
    const isCjk = names[0] && !/\s/.test(names[0]) && /[\u3000-\u9fff\uf900-\ufaff]/.test(names[0]);
    authors += isCjk ? ', 等' : ', et al.';
  }
  const title = clean(paper.title) || clean(fallbackLabel);
  const mark =
    paper.itemType === 'conferencePaper' ? 'C'
      : paper.itemType === 'book' || paper.itemType === 'bookSection' ? 'M'
        : paper.itemType === 'thesis' ? 'D'
          : paper.itemType === 'report' ? 'R'
            : paper.itemType === 'preprint' ? 'EB/OL'
              : clean(paper.publication) ? 'J' : 'EB/OL';
  const year = clean(paper.year);
  const publication = clean(paper.publication);
  const volume = clean(paper.volume);
  const issue = clean(paper.issue);
  const pages = clean(paper.pages);
  const doi = clean(paper.doi);

  let entry = authors ? `${authors}. ${title}` : title;
  entry += `[${mark}]`;
  if (mark === 'M') {
    const tail = [clean(paper.publisher), year].filter(Boolean).join(', ');
    if (tail) entry += `. ${tail}`;
    if (pages) entry += `: ${pages}`;
  } else if (mark === 'EB/OL') {
    const tail = [publication || clean(paper.publisher), year].filter(Boolean).join(', ');
    if (tail) entry += `. ${tail}`;
  } else {
    const volumeIssue = issue ? `${volume}(${issue})` : volume;
    const tail = [publication, year, volumeIssue].filter(Boolean).join(', ');
    if (tail) entry += `. ${tail}`;
    if (pages) entry += `: ${pages}`;
  }
  if (doi) entry += `. DOI: ${doi}`;
  return `${entry.replace(/[.。]+$/, '')}.`;
}

const REFERENCE_HEADING_TEXTS = new Set(['参考文献', 'references']);
const FENCE_LINE_PATTERN = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/;

/** 标题的纯文本：去掉行内强调/代码/链接标记与 HTML 标签，供参考文献标题识别。 */
function headingPlainText(line) {
  const match = String(line ?? '').match(/^#{1,6}\s+(.*)$/);
  if (!match) return null;
  return match[1]
    .replace(/<[^>]*>/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+#+\s*$/, '')
    .trim();
}

function isReferenceHeadingLine(line) {
  const text = headingPlainText(line);
  return text !== null && REFERENCE_HEADING_TEXTS.has(text.toLowerCase());
}

function referenceHeadingLanguage(line) {
  return headingPlainText(line).toLowerCase() === 'references' ? 'References' : '参考文献';
}

/** 代码围栏状态；长度不短于开启围栏且无 info string 的行才关闭（CommonMark）。 */
function advanceFence(fence, line) {
  const match = String(line ?? '').match(FENCE_LINE_PATTERN);
  if (!fence) {
    return match ? { char: match[1][0], length: match[1].length } : null;
  }
  if (
    match &&
    match[1][0] === fence.char &&
    match[1].length >= fence.length &&
    match[2].trim() === ''
  ) {
    return null;
  }
  return fence;
}

function listMarkerOf(line) {
  const match = String(line ?? '').match(/^(\s*)([-*+]|\d+[.)])\s+/);
  if (!match) return null;
  return { indent: match[1].length, ordered: /\d/.test(match[2]) };
}

/**
 * 从 list 起始行扫描到列表结束：同级换成另一种标记（有序 ↔ 无序）即视为
 * 另一份列表；空行后只有同级同类的下一个条目才继续。缩进续行与嵌套列表
 * 属于同一份列表。返回最后一行下标。
 */
function scanReferenceList(lines, start) {
  const first = listMarkerOf(lines[start]);
  if (!first) return null;
  const baseIndent = first.indent;
  let end = start;
  let fence = null;

  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    const nextFence = advanceFence(fence, line);
    if (fence) {
      fence = nextFence;
      end = index;
      continue;
    }
    if (nextFence) {
      const fenceMarker = listMarkerOf(line);
      // 顶格的普通围栏是列表之后的新代码块，不属于这份列表。
      if (!fenceMarker && !/^\s+/.test(line)) break;
      fence = nextFence;
      end = index;
      continue;
    }

    const marker = listMarkerOf(line);
    if (marker) {
      if (marker.indent < baseIndent) break;
      if (marker.indent === baseIndent && marker.ordered !== first.ordered) break;
      end = index;
      continue;
    }

    if (!line.trim()) {
      // serializeBlocks 用空行分隔两个列表块；同一列表的条目之间不会出现
      // 空行（条目的多段内容会被过滤成续行），因此空行后的列表是另一份列表。
      break;
    }

    // 列表项的续行；标题或新的代码围栏意味着列表已结束。
    if (/^#{1,6}\s+/.test(line)) break;
    end = index;
  }

  return { end };
}

/**
 * 导出前剔除已有的参考文献小节（标题 + 紧邻列表）。
 *
 * 旧导出把规范列表写进笔记正文，回导后它变成普通 heading/list；再次导出
 * 若不识别就会追加第二份列表，中英标题并存时还会同时出现两份。
 * 只处理「标题后紧跟列表」或空标题：标题后是正文时视为用户手写小节，
 * 保留正文并停止追加规范列表，避免出现两个同名标题。
 * 代码围栏内的同名标题是代码内容，必须跳过；围栏长度与 info string 按
 * CommonMark 处理，列表项内的代码块同样跳过。
 * 返回首个被删标题的语言，让规范列表沿用笔记原有语言（References/参考文献）。
 */
function stripExistingReferenceSections(markdown) {
  const lines = String(markdown ?? '').split('\n');
  const removed = new Set();
  let headingLanguage = null;
  let preserveExisting = false;
  let fence = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const nextFence = advanceFence(fence, line);
    if (fence || nextFence) {
      fence = nextFence;
      continue;
    }
    if (!isReferenceHeadingLine(line)) continue;

    let cursor = index + 1;
    while (cursor < lines.length && lines[cursor].trim() === '') cursor += 1;

    const emptySection = cursor >= lines.length || isReferenceHeadingLine(lines[cursor]);
    if (emptySection) {
      if (headingLanguage === null) headingLanguage = referenceHeadingLanguage(line);
      removed.add(index);
      continue;
    }

    if (!listMarkerOf(lines[cursor])) {
      // 标题后是正文：用户手写小节，原样保留，不再追加第二份规范列表。
      preserveExisting = true;
      continue;
    }

    const block = scanReferenceList(lines, cursor);
    if (!block) continue;
    if (headingLanguage === null) headingLanguage = referenceHeadingLanguage(line);
    for (let remove = index; remove <= block.end; remove += 1) removed.add(remove);
    index = block.end;
  }

  if (removed.size === 0) return { body: markdown, headingLanguage: null, preserveExisting };
  return {
    body: lines
      .filter((_, index) => !removed.has(index))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/\s+$/u, ''),
    headingLanguage,
    preserveExisting,
  };
}

// 笔记正文 Markdown：优先从 contentJson 序列化（保引用编号/锚点链接），无 JSON 时用纯文本。
function serializeNoteMarkdown(note, papersById, notesById = new Map()) {
  let json = note.contentJson;
  if (typeof json === 'string') {
    try {
      json = JSON.parse(json);
    } catch {
      json = null;
    }
  }
  if (!json || typeof json !== 'object' || !Array.isArray(json.content)) {
    return noteBody(note);
  }
  const anchorsById = new Map();
  for (const anchor of Array.isArray(note.anchors) ? note.anchors : []) {
    const anchorId = cleanString(anchor?.id);
    if (anchorId) anchorsById.set(anchorId, anchor);
  }
  const ctx = { refNumberByPaperId: new Map(), refs: [], notesById, anchorsById };
  const body = serializeBlocks(json.content, ctx);
  // ctx.refs 为空时保留用户手写的参考文献列表，不做任何剔除。
  if (ctx.refs.length === 0) return body;
  const { body: strippedBody, headingLanguage, preserveExisting } = stripExistingReferenceSections(body);
  // 已有手写参考文献正文时保留用户小节，不再追加第二份同名列表。
  if (preserveExisting) return strippedBody;
  // 文末追加规范参考文献列表（编号与内联 [n] 同源同序），标题沿用笔记已有语言。
  const lines = ctx.refs.map(
    (ref, index) => `${index + 1}. ${formatGbt7714Entry(papersById.get(ref.paperId), ref.label)}`,
  );
  const heading = headingLanguage ?? '参考文献';
  return `${strippedBody ? `${strippedBody}\n\n` : ''}## ${heading}\n\n${lines.join('\n')}`;
}

function buildNoteFileContent(note, folderPath, papersById, notesById = new Map()) {
  const frontmatter = encodeFrontmatter({
    id: note.id,
    title: note.title ?? '',
    type: note.type,
    pageKind: note.pageKind ?? null,
    paperId: note.paperId,
    folder: folderPath || null,
    tags: Array.isArray(note.tags) ? note.tags : [],
    sources: Array.isArray(note.linkedPaperIds) ? note.linkedPaperIds : [],
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    anchors: Array.isArray(note.anchors) ? note.anchors : [],
  });
  const body = serializeNoteMarkdown(note, papersById, notesById);
  return `${frontmatter}\n\n${body}${body ? '\n' : ''}`;
}

function buildFolderPath(folderId, foldersById) {
  const names = [];
  let current = folderId ? foldersById.get(folderId) : null;
  let guard = 32;
  while (current && guard > 0) {
    guard -= 1;
    names.unshift(sanitizePathSegment(current.name));
    current = current.parentId ? foldersById.get(current.parentId) : null;
  }
  return names.join('/');
}

function collectPaperIdsFromContentJson(node, targetSet) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectPaperIdsFromContentJson(item, targetSet);
    return;
  }
  if (node.type === 'paperReference') {
    const pid = cleanString(node.attrs?.paperId);
    if (pid && pid !== 'global-notes') targetSet.add(pid);
  }
  if (Array.isArray(node.content)) {
    collectPaperIdsFromContentJson(node.content, targetSet);
  }
}

function collectReferencedPaperIdsFromNote(note, targetSet) {
  if (!note || typeof note !== 'object') return;
  const primaryPaperId = cleanString(note.paperId);
  if (primaryPaperId && primaryPaperId !== 'global-notes') targetSet.add(primaryPaperId);
  if (Array.isArray(note.linkedPaperIds)) {
    for (const pid of note.linkedPaperIds) {
      const cleaned = cleanString(pid);
      if (cleaned && cleaned !== 'global-notes') targetSet.add(cleaned);
    }
  }
  if (Array.isArray(note.anchors)) {
    for (const anchor of note.anchors) {
      const cleaned = cleanString(anchor?.paperId);
      if (cleaned && cleaned !== 'global-notes') targetSet.add(cleaned);
    }
  }
  let json = note.contentJson;
  if (typeof json === 'string') {
    try {
      json = JSON.parse(json);
    } catch {
      json = null;
    }
  }
  if (json && typeof json === 'object') {
    collectPaperIdsFromContentJson(json, targetSet);
  }
}

function collectReferencedPaperIdsFromFields(fields, targetSet) {
  if (!fields || typeof fields !== 'object') return;
  const paperId = cleanString(fields.paperId);
  if (paperId && paperId !== 'global-notes') targetSet.add(paperId);
  if (Array.isArray(fields.sources)) {
    for (const pid of fields.sources) {
      const cleaned = cleanString(pid);
      if (cleaned && cleaned !== 'global-notes') targetSet.add(cleaned);
    }
  }
  if (Array.isArray(fields.anchors)) {
    for (const anchor of fields.anchors) {
      const cleaned = cleanString(anchor?.paperId);
      if (cleaned && cleaned !== 'global-notes') targetSet.add(cleaned);
    }
  }
}

function createNoteVault(context) {
  const { noteStore, store } = context;

  function loadStoreSettings() {
    if (typeof store?.loadSettings === 'function') {
      return store.loadSettings() || {};
    }
    return store?.load?.()?.settings || {};
  }

  function getSettings() {
    const settings = loadStoreSettings();
    return {
      dir: cleanString(settings?.notesVaultDir),
      updatedAtMs: Number(settings?.notesVaultUpdatedAtMs) || 0,
    };
  }

  function assertVaultDirAllowed(dir) {
    if (!dir) return;
    if (isUncPath(dir) || hasUnsafePathSyntax(dir)) {
      throw new Error(`NOTE_VAULT_DIR_UNSAFE: 笔记 vault 目录路径不安全：${dir}`);
    }
    // 用 manifest 探测子文件路径而非仅测 dir 本身，防止 <knownAttachmentDir>/evil.pdf 借 .pdf 写例外绕过。
    const probeFile = path.join(dir, VAULT_MANIFEST_NAME);
    if (context.pathPolicy && typeof context.pathPolicy.isWriteAllowed === 'function' && !context.pathPolicy.isWriteAllowed(probeFile)) {
      throw new Error('NOTE_VAULT_UNAUTHORIZED: 笔记 vault 目录未经授权，请通过目录选择框重新选择。');
    }
  }

  async function updateSettings(settings) {
    const dir = cleanString(settings?.dir);
    assertVaultDirAllowed(dir);
    const currentSettings = loadStoreSettings();
    const nextSettings = {
      ...currentSettings,
      notesVaultDir: dir,
      notesVaultUpdatedAtMs: now(),
    };
    // 只写设置；整库保存会用旧快照覆盖并发的桌面/MCP 写入。
    if (typeof store.saveSettings === 'function') {
      await store.saveSettings(nextSettings);
    } else if (typeof store.load === 'function' && typeof store.save === 'function') {
      const library = store.load();
      library.settings = nextSettings;
      await store.save(library);
    }
    return {
      dir: nextSettings.notesVaultDir,
      updatedAtMs: nextSettings.notesVaultUpdatedAtMs,
    };
  }

  function resolveFolderByPath(segments, folders, createdFolders) {
    let parentId = null;
    for (const segment of segments) {
      const name = cleanString(segment);
      if (!name) continue;
      const existing = folders.find(
        (folder) =>
          (folder.parentId ?? null) === parentId &&
          folder.name.toLowerCase() === name.toLowerCase(),
      );
      if (existing) {
        parentId = existing.id;
        continue;
      }
      const created = noteStore.createFolder({ name, parentId });
      folders.push(created);
      createdFolders.push(created);
      parentId = created.id;
    }
    return parentId;
  }

  // 单次同步删除文件的熔断阈值：删除数超过受管文件总数的 5% 或超过 20 个时，
  // 必须由调用方带入 confirmRemoval 才真正删除，避免「截断列表/异常数据」造成批量误删。
  const REMOVAL_CONFIRM_MIN_COUNT = 20;
  const REMOVAL_CONFIRM_RATIO = 0.05;

  function* writeConflictCopyFlow(vaultDir, canonicalVaultRoot, rel, fields, body, noteId, extraFields = null) {
    const conflictTimestamp = Date.now();
    let conflictRel = conflictPath(rel, conflictTimestamp, 0);
    let conflictAbs = yield* resolveVerifiedVaultChildFlow(vaultDir, conflictRel, canonicalVaultRoot);
    for (let seq = 1; conflictAbs && seq < 50; seq += 1) {
      let existsAlready = false;
      try {
        yield { type: 'stat', abs: conflictAbs };
        existsAlready = true;
      } catch {
        existsAlready = false;
      }
      if (!existsAlready) break;
      conflictRel = conflictPath(rel, conflictTimestamp, seq);
      conflictAbs = yield* resolveVerifiedVaultChildFlow(vaultDir, conflictRel, canonicalVaultRoot);
    }
    if (conflictAbs) {
      const conflictData = buildConflictFileContent(fields, body, noteId, conflictTimestamp, extraFields);
      yield { type: 'mkdir', dir: path.dirname(conflictAbs), vaultRoot: canonicalVaultRoot };
      yield { type: 'writeFile', abs: conflictAbs, data: conflictData, vaultRoot: canonicalVaultRoot };
      return true;
    }
    return false;
  }

  function* syncVaultFlow(vaultDir, options, stats, syncGuard = { stage1CommitActive: false }) {
    yield { type: 'mkdir', dir: vaultDir };
    const canonicalVaultRoot = yield { type: 'realpath', abs: path.resolve(vaultDir) };

    const manifest = yield* loadManifestFlow(vaultDir);
    const createdFolders = [];
    /** @type {Map<string, any>} */
    const papersById = new Map();
    /** @type {Set<string>} */
    const checkedPaperIds = new Set();
    let fallbackLibraryLoaded = false;

    const hydratePapersByIds = (candidateIds) => {
      const missingIds = [];
      for (const rawId of candidateIds) {
        const pid = cleanString(rawId);
        if (!pid || pid === 'global-notes' || checkedPaperIds.has(pid)) continue;
        checkedPaperIds.add(pid);
        missingIds.push(pid);
      }
      if (missingIds.length === 0) return;
      if (typeof store?.getPapersByIds === 'function') {
        const fetched = store.getPapersByIds(missingIds);
        for (const paper of Array.isArray(fetched) ? fetched : []) {
          if (paper?.id) papersById.set(paper.id, paper);
        }
        return;
      }
      if (typeof store?.getPaper === 'function') {
        for (const pid of missingIds) {
          const paper = store.getPaper(pid);
          if (paper?.id) papersById.set(paper.id, paper);
        }
        return;
      }
      if (!fallbackLibraryLoaded && typeof store?.load === 'function') {
        fallbackLibraryLoaded = true;
        const allPapers = store.load()?.papers;
        for (const paper of Array.isArray(allPapers) ? allPapers : []) {
          if (paper?.id) papersById.set(paper.id, paper);
        }
      }
    };

    const getReferencedPapersList = () => [...papersById.values()];
    // 记录 Stage 1 已经处理过（已导回、已生成冲突副本或确认为无语义改动）的磁盘内容哈希，
    // 以便 Stage 2 在覆盖或重命名删旧前精确识别“Stage 1 之后外部 Obsidian 发生的新改动”。
    /** @type {Map<string, Set<string>>} */
    const stage1HandledHashes = new Map();
    const recordStage1HandledHash = (noteId, hash) => {
      if (!noteId || !hash) return;
      let set = stage1HandledHashes.get(noteId);
      if (!set) {
        set = new Set();
        stage1HandledHashes.set(noteId, set);
      }
      set.add(hash);
    };
    let stage1ManifestDirty = false;

    // ---- 阶段 1：导入（vault → DB）----
    const files = yield* listMarkdownFilesFlow(vaultDir, canonicalVaultRoot);
    yield YIELD_OPERATION;
    let folders = noteStore.listFolders();
    const foldersByIdStage1 = new Map(folders.map((folder) => [folder.id, folder]));
    // 同步必须看到全量笔记：listNotes 默认只返回 500 条，用它做后续清理判断会误删文件。
    let notes = noteStore.listAllNotes({ includeDeleted: false });
    const stage1PaperIds = new Set();
    for (const note of notes) collectReferencedPaperIdsFromNote(note, stage1PaperIds);
    hydratePapersByIds(stage1PaperIds);
    // 全量水合是同步大块，先让出事件循环再继续后续 CPU。
    yield YIELD_OPERATION;
    // 标题索引只给 wikiLink 解析用，增量维护；不再在每个文件里重建 O(N) 的 Map。
    const notesById = new Map(notes.map((item) => [item.id, item]));
    const noteIndexById = new Map(notes.map((item, index) => [item.id, index]));
    const upsertLocalNote = (note) => {
      const index = noteIndexById.get(note.id);
      if (index === undefined) {
        noteIndexById.set(note.id, notes.length);
        notes.push(note);
      } else {
        notes[index] = note;
      }
      notesById.set(note.id, note);
    };
    for (const rel of files) {
      try {
        const abs = resolveVaultChildPath(vaultDir, rel, { canonicalVaultRoot, verifyRealpath: false });
        if (!abs) {
          stats.skipped += 1;
          continue;
        }
        let raw;
        let stat;
        try {
          raw = yield { type: 'readFile', abs, encoding: 'utf8' };
          stat = yield { type: 'stat', abs };
        } catch {
          stats.skipped += 1;
          continue;
        }
        const { fields, body } = decodeFrontmatter(raw);
        // 冲突副本只供用户人工审阅，绝不再次匹配原笔记 id 或当作新笔记导入。
        if (isConflictMarkdownFile(rel, fields)) {
          stats.skipped += 1;
          continue;
        }
        const fieldPaperIds = new Set();
        collectReferencedPaperIdsFromFields(fields, fieldPaperIds);
        hydratePapersByIds(fieldPaperIds);
        const noteId = cleanString(fields.id);
        const titleFromFile = cleanString(
          path.basename(rel, path.extname(rel)).replace(/--[A-Za-z0-9_-]{4,}$/, ''),
        );
        const hasFrontmatterTitle = Object.prototype.hasOwnProperty.call(fields, 'title')
          && typeof fields.title === 'string';
        const importedTitle = hasFrontmatterTitle ? cleanString(fields.title) : titleFromFile;
        const contentText = normalizeLineEndings(body).replace(/^\n+/, '').replace(/\s+$/u, '');
        const dirSegments = path.posix
          .dirname(rel)
          .split('/')
          .filter((seg) => seg && seg !== '.');
        const tags = Array.isArray(fields.tags)
          ? fields.tags.map((tag) => cleanString(String(tag)).replace(/^#/, '')).filter(Boolean)
          : [];
        const hasFrontmatterPageKind = Object.prototype.hasOwnProperty.call(fields, 'pageKind');
        const safePageKind = sanitizeVaultPageKind(fields.pageKind);

        if (noteId) {
          const existing = noteStore.getNote({ id: noteId });
          if (!existing) {
            // 笔记已在应用内删除；不复活，文件留给用户自行处理。
            stats.skipped += 1;
            continue;
          }
          const existingFolderPath = buildFolderPath(existing.folderId, foldersByIdStage1);
          const fileFolderPath = dirSegments.map((seg) => sanitizePathSegment(seg)).join('/');
          const bodyChanged = serializeNoteMarkdown(existing, papersById, notesById) !== contentText;
          const titleChanged = cleanString(existing.title) !== importedTitle;
          const folderChanged = fileFolderPath.toLowerCase() !== existingFolderPath.toLowerCase();
          const tagsChanged = Array.isArray(fields.tags)
            && normalizeTagKey(tags) !== normalizeTagKey(existing.tags);
          const incomingPageKind = fields.pageKind === null || fields.pageKind === ''
            ? null
            : safePageKind;
          const pageKindChanged = hasFrontmatterPageKind
            && (fields.pageKind === null || fields.pageKind === '' || safePageKind !== null)
            && incomingPageKind !== (existing.pageKind ?? null);
          const contentChanged = bodyChanged || titleChanged || folderChanged || tagsChanged || pageKindChanged;

          const meta = manifest.metadata[noteId] || {};
          const hasBaseline = Boolean(cleanString(meta.contentHash) && Number(meta.exportedUpdatedAt) > 0);
          const fileHash = contentHash(raw);
          const fileChangedSinceExport = hasBaseline
            ? meta.contentHash !== fileHash
            : contentChanged;
          const pathMoved = Boolean(manifest.files[noteId] && manifest.files[noteId] !== rel);
          const vaultModified = fileChangedSinceExport || pathMoved;
          const fieldUpdatedAt = Number(fields.updatedAt) || 0;
          const fileUpdatedAt = Math.max(fieldUpdatedAt, Number(stat.mtimeMs) || 0);
          const exportedUpdatedAt = Number(meta.exportedUpdatedAt) || 0;
          const dbChangedSinceExport = hasBaseline && Number(existing.updatedAt) > exportedUpdatedAt;
          const fileIsClearlyNewer = fileUpdatedAt > Number(existing.updatedAt) + 1000;
          // 兼容旧版 v1 manifest（只有 manifest.files[id] 而无 metadata）：仅当 DB 未晚于文件 frontmatter updatedAt 且文件 mtime 不早于 DB 才按单向编辑导入。
          const legacyV1FileOnlyEdit = !hasBaseline
            && Boolean(manifest.files[noteId])
            && fieldUpdatedAt > 0
            && Number(existing.updatedAt) <= fieldUpdatedAt
            && Number(stat.mtimeMs) >= Number(existing.updatedAt);

          // 若存在基线且文件哈希未变、路径也未移动，则绝不因 mtimeMs 漂移触发回导覆盖。
          if (hasBaseline && !vaultModified) {
            stats.skipped += 1;
            continue;
          }

          const shouldWriteConflict = contentChanged && (
            (hasBaseline && vaultModified && dbChangedSinceExport)
            || (!hasBaseline && !fileIsClearlyNewer && !legacyV1FileOnlyEdit)
          );
          const shouldImport = contentChanged && !shouldWriteConflict && (
            (hasBaseline && vaultModified)
            || (!hasBaseline && (fileIsClearlyNewer || legacyV1FileOnlyEdit))
          );

          if (shouldWriteConflict) {
            try {
              noteStore.saveRevision?.({ noteId, reason: 'vault_conflict' });
            } catch {
              // 冲突副本优先，历史快照失败不阻断同步。
            }
            const wroteConflict = yield* writeConflictCopyFlow(vaultDir, canonicalVaultRoot, rel, fields, body, noteId);
            if (wroteConflict) recordStage1HandledHash(noteId, fileHash);
            stats.conflicts += 1;
            stats.skipped += 1;
          } else if (shouldImport) {
            const effectiveAnchors = Array.isArray(existing.anchors) && existing.anchors.length > 0
              ? existing.anchors
              : (Array.isArray(fields.anchors) ? fields.anchors : []);
            const nextContentJson = parseMarkdownToTiptap(contentText, {
              anchors: effectiveAnchors,
              papers: getReferencedPapersList(),
              notes,
            });
            const existingAnchorIdSet = new Set(
              (Array.isArray(existing.anchors) ? existing.anchors : [])
                .map((anchor) => cleanString(anchor?.id))
                .filter(Boolean),
            );
            const existingBodyAnchorIds = [...extractNoteAnchorIds(existing.contentJson)]
              .filter((anchorId) => existingAnchorIdSet.has(anchorId));
            if (existingBodyAnchorIds.length > 0) {
              const nextAnchorIds = extractNoteAnchorIds(nextContentJson);
              const missingAnchorIds = existingBodyAnchorIds.filter((anchorId) => !nextAnchorIds.has(anchorId));
              if (missingAnchorIds.length > 0) {
                try {
                  noteStore.saveRevision?.({ noteId, reason: 'vault_conflict' });
                } catch {}
                const wroteConflict = yield* writeConflictCopyFlow(vaultDir, canonicalVaultRoot, rel, fields, body, noteId, {
                  conflictReason: 'NOTE_ANCHOR_MISSING',
                  missingAnchorIds,
                });
                if (wroteConflict) recordStage1HandledHash(noteId, fileHash);
                stats.conflicts += 1;
                stats.skipped += 1;
                continue;
              }
            }
            const folderId = resolveFolderByPath(dirSegments, folders, createdFolders);
            for (const folder of createdFolders) foldersByIdStage1.set(folder.id, folder);
            let saved;
            try {
              saved = noteStore.updateNote({
                id: noteId,
                expectedUpdatedAt: existing.updatedAt,
                revisionReason: 'vault_overwrite',
                patch: {
                  title: hasFrontmatterTitle ? importedTitle : (titleFromFile || existing.title),
                  content: contentText,
                  contentText,
                  contentJson: nextContentJson,
                  contentHtml: null,
                  tags: Array.isArray(fields.tags) ? tags : existing.tags,
                  pageKind: hasFrontmatterPageKind
                    ? (fields.pageKind === null || fields.pageKind === '' ? null : (safePageKind ?? existing.pageKind ?? null))
                    : (existing.pageKind ?? null),
                  folderId,
                },
              });
            } catch (updateError) {
              if (updateError?.code === 'NOTE_CONFLICT') {
                try {
                  noteStore.saveRevision?.({ noteId, reason: 'vault_conflict' });
                } catch {}
                const wroteConflict = yield* writeConflictCopyFlow(vaultDir, canonicalVaultRoot, rel, fields, body, noteId, {
                  conflictReason: 'NOTE_CONFLICT',
                });
                if (wroteConflict) recordStage1HandledHash(noteId, fileHash);
                stats.conflicts += 1;
                stats.skipped += 1;
                continue;
              }
              throw updateError;
            }
            recordStage1HandledHash(noteId, fileHash);
            stats.imported += 1;
            stats.updated += 1;
            upsertLocalNote(saved);
          } else {
            if (!contentChanged) recordStage1HandledHash(noteId, fileHash);
            stats.skipped += 1;
          }
        } else {
          // 无 id 的新文件 → 新笔记：在不可取消提交窗口内完成建库并立即回写带 id 的 frontmatter，
          // 避免中途异常或 cancelAutoSync() 导致下次同步反复新建重复笔记。
          syncGuard.stage1CommitActive = true;
          try {
            const folderId = resolveFolderByPath(dirSegments, folders, createdFolders);
            for (const folder of createdFolders) foldersByIdStage1.set(folder.id, folder);
            const created = noteStore.createNote({
              paperId: 'global-notes',
              type: 'standalone',
              pageKind: safePageKind,
              title: importedTitle,
              content: contentText,
              contentText,
              contentJson: parseMarkdownToTiptap(contentText, {
                anchors: Array.isArray(fields.anchors) ? fields.anchors : [],
                papers: getReferencedPapersList(),
                notes,
              }),
              contentHtml: null,
              tags,
              folderId,
            });
            stats.imported += 1;
            stats.created += 1;
            manifest.files[created.id] = rel;
            stage1ManifestDirty = true;
            upsertLocalNote(created);

            const folderPath = buildFolderPath(created.folderId, foldersByIdStage1);
            const writtenContent = buildNoteFileContent(created, folderPath, papersById, notesById);
            try {
              yield { type: 'writeFile', abs, data: writtenContent, vaultRoot: canonicalVaultRoot };
              const mtime = new Date(Number(created.updatedAt) || Date.now());
              try {
                yield { type: 'utimes', abs, mtime };
              } catch {
                // utimes 失败不影响 id 回写正确性。
              }
              manifest.metadata[created.id] = {
                exportedUpdatedAt: Number(created.updatedAt) || now(),
                contentHash: contentHash(writtenContent),
              };
              stage1ManifestDirty = true;
              stats.exported += 1;
            } catch (writeBackError) {
              stats.errors.push({
                file: rel,
                stage: 'stage1-writeback',
                message: writeBackError instanceof Error ? writeBackError.message : String(writeBackError),
              });
            }
          } finally {
            syncGuard.stage1CommitActive = false;
          }
        }
      } catch (fileError) {
        stats.errors.push({
          file: rel,
          stage: 'stage1-import',
          message: fileError instanceof Error ? fileError.message : String(fileError),
        });
        stats.skipped += 1;
      }
    }

    // Stage 1 已提交边界：仅在 Stage 1 实际改动了 manifest 时持久化，且由驱动层在 IO 前检查取消信号，
    // 确保取消触发后绝不写盘。
    if (stage1ManifestDirty) {
      yield* saveManifestFlow(vaultDir, manifest);
    }

    // ---- 阶段 2：导出（DB → vault）----
    yield YIELD_OPERATION;
    folders = noteStore.listFolders();
    const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
    notes = noteStore.listAllNotes({ includeDeleted: false });
    const stage2PaperIds = new Set();
    for (const note of notes) collectReferencedPaperIdsFromNote(note, stage2PaperIds);
    hydratePapersByIds(stage2PaperIds);
    // 阶段 2 的 wikiLink 解析索引只建一次；notes 在本阶段不再变化。
    const exportNotesById = new Map(notes.map((item) => [item.id, item]));
    yield YIELD_OPERATION;

    let stage2ManifestDirty = false;
    const isDivergedFromBaseline = (noteId, diskContent) => {
      const baselineHash = cleanString(manifest.metadata[noteId]?.contentHash);
      if (!baselineHash) return false;
      const diskHash = contentHash(diskContent);
      if (diskHash === baselineHash) return false;
      if (stage1HandledHashes.get(noteId)?.has(diskHash)) return false;
      return true;
    };

    const verifiedFolderDirs = new Map([['', canonicalVaultRoot]]);
    for (const note of notes) {
      const folderPath = buildFolderPath(note.folderId, foldersById);
      if (!verifiedFolderDirs.has(folderPath)) {
        const verifiedDir = yield* resolveVerifiedVaultChildFlow(vaultDir, folderPath, canonicalVaultRoot);
        verifiedFolderDirs.set(folderPath, verifiedDir);
      }
      if (!verifiedFolderDirs.get(folderPath)) {
        // 目标文件夹经符号链接/junction 逃逸出 vaultDir：拒绝读或写。
        stats.skipped += 1;
        continue;
      }
      const baseName = sanitizeFileName(note.title);
      const expectedPrefix = folderPath ? `${folderPath}/` : '';
      // 标题或文件夹变化都让文件名跟随，旧文件在下方按 manifest 清理。
      let rel = `${expectedPrefix}${baseName}.md`;
      let targetAbs = resolveVaultChildPath(vaultDir, rel, { canonicalVaultRoot, verifyRealpath: false });
      if (!targetAbs) continue;

      const content = buildNoteFileContent(note, folderPath, papersById, exportNotesById);
      let existingContent = null;
      let targetBlocked = false;
      try {
        existingContent = yield { type: 'readFile', abs: targetAbs, encoding: 'utf8' };
      } catch (error) {
        if (!isNotFoundFsError(error)) {
          // 无法安全读取目标（含符号链接、权限或 IO 错误）时跳过写入。
          targetBlocked = true;
        }
        existingContent = null;
      }
      if (targetBlocked) {
        stats.skipped += 1;
        continue;
      }

      const normalizedContent = normalizeLineEndings(content);
      const normalizedExisting = existingContent === null ? null : normalizeLineEndings(existingContent);
      let skipManifestUpdate = false;
      let initialTargetContent = existingContent;
      if (normalizedExisting !== normalizedContent) {
        // 同名冲突判定：文件已存在、且不属于本笔记（manifest 未登记、内容里也没有本笔记的
        // frontmatter id）时才追加短 id 后缀；兼容 CRLF 行尾避免每次同步反复改写。
        const ownIdPattern = new RegExp(`^id:\\s*${escapeRegExp(note.id)}\\s*$`, 'm');
        const isOwnFile =
          manifest.files[note.id] === rel ||
          (normalizedExisting !== null && ownIdPattern.test(normalizedExisting));
        let needsWrite = true;
        if (normalizedExisting !== null && !isOwnFile) {
          rel = `${expectedPrefix}${baseName}--${note.id.slice(-6)}.md`;
          targetAbs = resolveVaultChildPath(vaultDir, rel, { canonicalVaultRoot, verifyRealpath: false });
          if (!targetAbs) continue;
          let suffixedExisting = null;
          try {
            suffixedExisting = yield { type: 'readFile', abs: targetAbs, encoding: 'utf8' };
          } catch (error) {
            if (!isNotFoundFsError(error)) {
              stats.skipped += 1;
              continue;
            }
            suffixedExisting = null;
          }
          initialTargetContent = suffixedExisting;
          if (suffixedExisting !== null && normalizeLineEndings(suffixedExisting) === normalizedContent) {
            needsWrite = false;
          } else if (suffixedExisting !== null && isDivergedFromBaseline(note.id, suffixedExisting)) {
            const parsedSuffixed = decodeFrontmatter(suffixedExisting);
            try {
              noteStore.saveRevision?.({ noteId: note.id, reason: 'vault_conflict' });
            } catch {}
            const wroteConflict = yield* writeConflictCopyFlow(
              vaultDir,
              canonicalVaultRoot,
              rel,
              parsedSuffixed.fields,
              parsedSuffixed.body,
              note.id,
              { conflictReason: 'STAGE2_CONCURRENT_EDIT' },
            );
            stats.conflicts += 1;
            if (!wroteConflict) {
              needsWrite = false;
              skipManifestUpdate = true;
              stats.skipped += 1;
            }
          }
        } else if (normalizedExisting !== null && isOwnFile && isDivergedFromBaseline(note.id, existingContent)) {
          // Stage 1 之后外部 Obsidian 编辑了该文件：先将外部版本保存为冲突副本，绝不静默覆盖。
          const parsedExisting = decodeFrontmatter(existingContent);
          try {
            noteStore.saveRevision?.({ noteId: note.id, reason: 'vault_conflict' });
          } catch {}
          const wroteConflict = yield* writeConflictCopyFlow(
            vaultDir,
            canonicalVaultRoot,
            rel,
            parsedExisting.fields,
            parsedExisting.body,
            note.id,
            { conflictReason: 'STAGE2_CONCURRENT_EDIT' },
          );
          stats.conflicts += 1;
          if (!wroteConflict) {
            needsWrite = false;
            skipManifestUpdate = true;
            stats.skipped += 1;
          }
        }
        if (needsWrite) {
          try {
            yield { type: 'mkdir', dir: path.dirname(targetAbs), vaultRoot: canonicalVaultRoot };
            let latestContent = null;
            try {
              latestContent = yield { type: 'readFile', abs: targetAbs, encoding: 'utf8' };
            } catch (error) {
              if (!isNotFoundFsError(error)) {
                stats.skipped += 1;
                continue;
              }
            }
            if (latestContent !== null && contentHash(latestContent) !== contentHash(initialTargetContent || '')
              && contentHash(latestContent) !== cleanString(manifest.metadata[note.id]?.contentHash)) {
              const parsedLatest = decodeFrontmatter(latestContent);
              const wroteConflict = yield* writeConflictCopyFlow(
                vaultDir, canonicalVaultRoot, rel, parsedLatest.fields, parsedLatest.body, note.id,
                { conflictReason: 'STAGE2_CONCURRENT_EDIT' },
              );
              stats.conflicts += 1;
              if (!wroteConflict) {
                skipManifestUpdate = true;
                stats.skipped += 1;
                continue;
              }
            }
            yield { type: 'writeFile', abs: targetAbs, data: content, vaultRoot: canonicalVaultRoot };
          } catch (error) {
            if (error?.code === 'EPERM') {
              stats.skipped += 1;
              continue;
            }
            throw error;
          }
          // mtime 对齐 updatedAt，让阶段 1 的新旧比较在下次同步时稳定。
          const mtime = new Date(Number(note.updatedAt) || Date.now());
          try {
            yield { type: 'utimes', abs: targetAbs, mtime };
          } catch {
            // utimes 失败不影响正确性，只是下次同步可能多一次导入判断。
          }
          stats.exported += 1;
        }
      }

      if (skipManifestUpdate) {
        continue;
      }

      // 旧路径（重命名/移动后）清理：删除前核对磁盘哈希与基线，若 Stage 1 后有外部编辑先落冲突副本。
      const previousRel = manifest.files[note.id];
      if (previousRel && previousRel !== rel) {
        const previousAbs = yield* resolveVerifiedVaultChildFlow(vaultDir, previousRel, canonicalVaultRoot);
        let samePhysicalPath = false;
        if (previousAbs) {
          try {
            samePhysicalPath = yield { type: 'samePhysicalPath', pathA: previousAbs, pathB: targetAbs };
          } catch {
            stats.skipped += 1;
            continue;
          }
        }
        if (previousAbs && !samePhysicalPath) {
          let previousContent = null;
          let canRemovePrevious = true;
          try {
            previousContent = yield { type: 'readFile', abs: previousAbs, encoding: 'utf8' };
          } catch (error) {
            previousContent = null;
            if (!isNotFoundFsError(error)) canRemovePrevious = false;
          }
          if (previousContent !== null && isDivergedFromBaseline(note.id, previousContent)) {
            const parsedPrevious = decodeFrontmatter(previousContent);
            try {
              noteStore.saveRevision?.({ noteId: note.id, reason: 'vault_conflict' });
            } catch {}
            const wroteConflict = yield* writeConflictCopyFlow(
              vaultDir,
              canonicalVaultRoot,
              previousRel,
              parsedPrevious.fields,
              parsedPrevious.body,
              note.id,
              { conflictReason: 'STAGE2_RENAME_CONCURRENT_EDIT' },
            );
            stats.conflicts += 1;
            if (!wroteConflict) {
              canRemovePrevious = false;
            }
          }
          if (canRemovePrevious) {
            try {
              yield { type: 'remove', abs: previousAbs };
            } catch {
              // 忽略清理失败。
            }
          }
        }
      }

      const nextHash = contentHash(content);
      const nextExportedUpdatedAt = Number(note.updatedAt) || now();
      const prevMeta = manifest.metadata[note.id];
      if (
        manifest.files[note.id] !== rel
        || !prevMeta
        || prevMeta.contentHash !== nextHash
        || prevMeta.exportedUpdatedAt !== nextExportedUpdatedAt
      ) {
        manifest.files[note.id] = rel;
        manifest.metadata[note.id] = {
          exportedUpdatedAt: nextExportedUpdatedAt,
          contentHash: nextHash,
        };
        stage2ManifestDirty = true;
      }
    }

    // Stage 2 已提交边界：先持久化 Stage 2 的 manifest 更新，再进入 Stage 3 清理。
    // 驱动层在每次 IO 前校验取消信号，取消后绝不写盘。
    if (stage2ManifestDirty) {
      yield* saveManifestFlow(vaultDir, manifest);
    }

    // ---- 阶段 3：清理 manifest 里已不存在笔记对应的文件 ----
    // 只按 id 存在性判断，且 notes 来自 listAllNotes（全量），不会因为列表截断误删。
    const liveNoteIds = new Set(notes.map((note) => note.id));
    const pendingRemovals = Object.entries(manifest.files)
      .filter(([noteId]) => !liveNoteIds.has(noteId));
    const managedFileCount = Object.keys(manifest.files).length;
    const removalNeedsConfirmation =
      pendingRemovals.length > REMOVAL_CONFIRM_MIN_COUNT ||
      (managedFileCount > 0 &&
        pendingRemovals.length / managedFileCount > REMOVAL_CONFIRM_RATIO);
    stats.pendingRemovals = pendingRemovals.length;

    if (pendingRemovals.length > 0 && removalNeedsConfirmation && options.confirmRemoval !== true) {
      // 熔断：本轮不删文件、不改 manifest，保留待清理条目供用户确认后重试。
      stats.removalConfirmationRequired = true;
    } else {
      stats.removalConfirmationRequired = false;
      for (const [noteId, rel] of pendingRemovals) {
        const removeAbs = yield* resolveVerifiedVaultChildFlow(vaultDir, rel, canonicalVaultRoot);
        if (!removeAbs) {
          stats.skipped += 1;
          continue;
        }
        try {
          const disk = yield { type: 'readFile', abs: removeAbs, encoding: 'utf8' };
          const baseline = cleanString(manifest.metadata[noteId]?.contentHash);
          if (!baseline || contentHash(disk) !== baseline || cleanString(decodeFrontmatter(disk).fields.id) !== noteId) {
            stats.conflicts += 1;
            continue;
          }
          yield { type: 'remove', abs: removeAbs, expectedContentHash: baseline, expectedNoteId: noteId };
          stats.removed += 1;
        } catch (error) {
          if (error?.code === 'VAULT_CONFLICT') {
            stats.conflicts += 1;
            continue;
          }
          if (!isNotFoundFsError(error)) {
            stats.skipped += 1;
            continue;
          }
        }
        delete manifest.files[noteId];
        delete manifest.metadata[noteId];
        stats.pendingRemovals -= 1;
      }
    }

    yield* saveManifestFlow(vaultDir, manifest);
    stats.total = notes.length;
    stats.createdFolders = createdFolders.length;
    return stats;
  }

  // 正在运行的调度器同步（background:true）集合与全局串行互斥锁。
  const activeAutoSyncHandles = new Set();
  let activeSyncPromise = null;

  function trackSyncResult(result) {
    if (!result || typeof result.then !== 'function') return result;
    const tracked = Promise.resolve(result).finally(() => {
      if (activeSyncPromise === tracked) activeSyncPromise = null;
    });
    activeSyncPromise = tracked;
    return tracked;
  }

  // 返回 stats（小 vault，同步完成）或 Promise<stats>（大 vault / 后台模式 / 排队串行）。
  // 调用方统一 await 即可兼容两种返回；直接读取属性的旧调用只在无并发的小 vault 下成立。
  function syncNow(options = {}) {
    const settings = getSettings();
    const vaultDir = settings.dir;
    if (!vaultDir) {
      throw new Error('NOTE_VAULT_DIR_NOT_CONFIGURED: 笔记 vault 目录未配置，请先在设置中选择目录。');
    }
    assertVaultDirAllowed(vaultDir);

    const stats = createSyncStats(vaultDir);
    const externalCancelled = createCancellationCheck(options);
    const handle = {
      requested: false,
      cancel() {
        handle.requested = true;
      },
    };
    const syncGuard = { stage1CommitActive: false };
    const shouldCancel = () =>
      !syncGuard.stage1CommitActive &&
      (handle.requested || Boolean(externalCancelled && externalCancelled()));
    const driveOptions = {
      stats,
      shouldCancel,
      background: options.background === true,
    };
    const run = () => driveFlow(syncVaultFlow(vaultDir, options, stats, syncGuard), driveOptions);

    if (options.background === true) {
      // 后台（调度器）同步：登记到 activeAutoSyncHandles 并排队等待前序同步结束；
      // 从微任务 + 异步驱动起步，调用栈内不做文件 IO。
      const previous = activeSyncPromise;
      activeAutoSyncHandles.add(handle);
      const start = () => (shouldCancel() ? { ...stats, cancelled: true } : run());
      const chained = (previous ? previous.catch(() => undefined) : Promise.resolve())
        .then(start)
        .finally(() => {
          activeAutoSyncHandles.delete(handle);
        });
      return trackSyncResult(chained);
    }

    if (activeSyncPromise) {
      // 手动同步等待在途同步干净落盘后再串行启动，避免中途打断 Stage 1 导入导致无 id 文件重复建笔记。
      const previous = activeSyncPromise;
      const chained = previous.catch(() => undefined).then(run);
      return trackSyncResult(chained);
    }

    return trackSyncResult(run());
  }

  // 中止所有在跑/排队的调度器同步；返回是否确有任务被请求取消。手动同步不受影响。
  function cancelAutoSync() {
    if (activeAutoSyncHandles.size === 0) return false;
    for (const handle of activeAutoSyncHandles) {
      handle.cancel();
    }
    return true;
  }

  return {
    getSettings,
    syncNow,
    updateSettings,
    cancelAutoSync,
  };
}

module.exports = {
  createNoteVault,
  decodeFrontmatter,
  encodeFrontmatter,
  resolveVaultChildPath,
  sanitizeFileName,
  serializeNoteMarkdown,
  // 驱动层导出供测试注入假 IO 基准（1000 文件让出断言）。
  driveFlow,
  ASYNC_CHUNK_IO,
  SYNC_IO_BUDGET,
};
