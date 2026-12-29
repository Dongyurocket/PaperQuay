const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  cleanString,
  ensureFile,
  fileNameFromPath,
  hashBytes,
  hashFile,
  id,
  isPdf,
  now,
  safeFileName,
} = require('./utils.cjs');
const {
  buildNormalizedPdfFileName,
  readDirectoryOccupiedNamesSync,
  resolvePdfNamingConfig,
} = require('../shared/pdfNamingEngine.cjs');
const { comparablePath } = require('../shared/pathUtils.cjs');

const { canonicalizeBcp47Language } = require('./metadataValidation.cjs');

const SIDE_BY_SIDE_FILE_PATTERN = /(?:^|[-_])(?:side-by-side|sbs)(?:[-_.]|$)/i;

function normalizeTranslatedPdfVariant(variant) {
  if (variant === undefined || variant === null) return 'standard';
  if (typeof variant !== 'string') {
    throw new Error(`Invalid translated PDF variant: ${String(variant)}`);
  }
  const cleaned = cleanString(variant).toLowerCase();
  if (!cleaned || cleaned === 'default' || cleaned === 'standard') return 'standard';
  if (cleaned === 'sbs' || cleaned === 'side-by-side') return 'sbs';
  throw new Error(`Invalid translated PDF variant: ${variant}`);
}

function inferTranslatedPdfVariant(attachment) {
  if (attachment?.kind !== 'translated-pdf') return '';
  const explicit = cleanString(attachment.variant).toLowerCase();
  if (explicit === 'sbs' || explicit === 'side-by-side') return 'sbs';
  if (explicit === 'standard' || explicit === 'default') return 'standard';
  for (const candidate of [attachment.fileName, attachment.storedPath, attachment.originalPath]) {
    const text = cleanString(candidate);
    if (text && SIDE_BY_SIDE_FILE_PATTERN.test(path.basename(text))) {
      return 'sbs';
    }
  }
  return 'standard';
}

function translationMetadata(item) {
  if (item?.kind !== 'translated-pdf') return null;
  return { language: item.language ?? null, variant: inferTranslatedPdfVariant(item) };
}

function translationCombination(item) {
  const raw = cleanString(item.language).toLowerCase();
  const language = !raw || ['unknown', 'undefined', 'und'].includes(raw)
    ? 'und' : canonicalizeBcp47Language(raw) || raw;
  return language + '/' + inferTranslatedPdfVariant(item);
}

// Check touched editions against the final state, including other touched editions.
function assertTranslationCombinations(attachments, changedIds) {
  const occupied = new Map();
  for (const item of attachments) {
    if (item.kind !== 'translated-pdf') continue;
    const key = translationCombination(item);
    const touched = changedIds.has(item.id);
    if (occupied.has(key) && (touched || occupied.get(key))) {
      throw Object.assign(new Error('TRANSLATION_CONFLICT'), { code: 'TRANSLATION_CONFLICT' });
    }
    occupied.set(key, touched);
  }
}

function ensureSideBySideFileName(fileName, occupiedNames) {
  const baseName = cleanString(fileName) || 'translated.pdf';
  if (SIDE_BY_SIDE_FILE_PATTERN.test(baseName)) {
    return baseName;
  }
  const ext = path.extname(baseName) || '.pdf';
  const stem = baseName.slice(0, baseName.length - ext.length) || 'translated';
  const occupied = occupiedNames instanceof Set ? occupiedNames : new Set();
  const primaryCandidate = `${stem}_sbs${ext}`;
  if (!occupied.has(primaryCandidate.toLowerCase())) {
    return primaryCandidate;
  }
  for (let counter = 2; counter <= 999; counter += 1) {
    const numbered = `${stem}_sbs_${counter}${ext}`;
    if (!occupied.has(numbered.toLowerCase())) {
      return numbered;
    }
  }
  return `${stem}_sbs_${Date.now().toString(36)}${ext}`;
}

function isSamePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

function isSubPath(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function resolveTranslatedPdfStorageDir(settings, appPaths) {
  const custom = cleanString(settings?.translatedPdfDir);
  if (custom) {
    return path.resolve(custom);
  }

  const base = cleanString(settings?.storageDir) || path.join(appPaths.dataDir, 'paperquay-data');
  return path.join(base, 'translated-pdfs');
}

function storageDirFor(settings, appPaths) {
  return cleanString(settings?.storageDir) || path.join(appPaths.dataDir, 'paperquay-data');
}

async function canDeleteOwnedFile(listAttachmentsByStoredPath, attachment, allowedDirs) {
  if (!attachment?.storedPath || attachment.ownership === 'external') {
    return false;
  }

  const dirs = (Array.isArray(allowedDirs) ? allowedDirs : [allowedDirs])
    .map(cleanString)
    .filter(Boolean);
  let realFile;
  try {
    realFile = await fsp.realpath(attachment.storedPath);
  } catch {
    return false;
  }
  let insideManagedRoot = false;
  for (const dir of dirs) {
    try {
      const realRoot = await fsp.realpath(dir);
      if (isSubPath(realRoot, realFile)) {
        insideManagedRoot = true;
        break;
      }
    } catch {}
  }
  if (!insideManagedRoot) {
    return false;
  }

  const others = typeof listAttachmentsByStoredPath === 'function'
    ? listAttachmentsByStoredPath(attachment.storedPath)
    : [];
  return !(Array.isArray(others) ? others : [])
    .some((other) => other.id !== attachment.id && isSamePath(other.storedPath, attachment.storedPath));
}

async function cleanupReplacedFiles(targets, retainedPath, allowedDirs, listAttachmentsByStoredPath) {
  for (const removed of targets) {
    if (isSamePath(removed.storedPath, retainedPath)) continue;
    const canDelete = await canDeleteOwnedFile(listAttachmentsByStoredPath, removed, allowedDirs).catch(() => false);
    if (canDelete) await fsp.unlink(removed.storedPath).catch(() => {});
  }
}

async function readPdfPageCount(filePath) {
  try {
    const { PDFDocument } = require('pdf-lib');
    const bytes = await fsp.readFile(filePath);
    const document = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const count = document.getPageCount();
    return Number.isInteger(count) && count > 0 ? count : null;
  } catch {
    return null;
  }
}

async function compareTranslatedPdfPageCounts(paper, translatedPath) {
  const original = (paper?.attachments || []).find((attachment) =>
    attachment?.kind === 'pdf' && cleanString(attachment.storedPath) && attachment.missing !== true,
  );
  if (!original?.storedPath) {
    return null;
  }

  const [originalCount, translatedCount] = await Promise.all([
    readPdfPageCount(original.storedPath),
    readPdfPageCount(translatedPath),
  ]);
  if (!originalCount || !translatedCount || originalCount === translatedCount) {
    return null;
  }

  return { original: originalCount, translated: translatedCount };
}

/** @param {Record<string, any>} options */
async function addTranslatedPdfAttachment({
  paper,
  sourcePath,
  kind = 'translated-pdf',
  language,
  variant,
  replaceExisting = false,
  replaceAttachmentId = '',
  deleteReplacedFile = true,
  settings,
  appPaths,
  pathPolicy,
  persist,
  listAttachmentsByStoredPath,
}) {
  if (!paper) throw new Error('Paper does not exist');

  const cleanSource = cleanString(sourcePath);
  const attachmentKind = cleanString(kind) || 'translated-pdf';
  const explicitReplaceId = cleanString(replaceAttachmentId);
  const isReplaceMode = Boolean(replaceExisting) || Boolean(explicitReplaceId);
  const explicitTarget = explicitReplaceId && (paper.attachments || []).find(item => item.id === explicitReplaceId);
  const normalizedVariant = normalizeTranslatedPdfVariant(variant ?? inferTranslatedPdfVariant(explicitTarget));
  let attachmentLanguage = language === undefined ? 'zh-CN' : null;
  if (language !== undefined && language !== null) {
    attachmentLanguage = canonicalizeBcp47Language(language);
    if (!attachmentLanguage) throw new Error(`Invalid BCP 47 language tag: ${language}`);
  }
  if (!cleanSource) throw new Error('Missing source path');
  if (attachmentKind !== 'translated-pdf') throw new Error('Only translated-pdf attachments are supported');
  if (!isPdf(cleanSource)) throw new Error('Only PDF files can be attached');
  await ensureFile(cleanSource);

  let targetsToReplace = [];
  if (explicitReplaceId) {
    const target = explicitTarget;
    if (!target) throw new Error('Attachment does not exist');
    if (target.kind !== attachmentKind) {
      throw new Error('Only translated-pdf attachments can be replaced');
    }
    targetsToReplace = [target];
  } else if (replaceExisting) {
    targetsToReplace = (paper.attachments || []).filter(
      (item) => item.kind === attachmentKind && inferTranslatedPdfVariant(item) === normalizedVariant,
    );
  }
  if (language === undefined && targetsToReplace.length === 1) {
    attachmentLanguage = targetsToReplace[0].language ?? null;
  }
  const replaceTargetIds = new Set(targetsToReplace.map((item) => item.id));

  const storageDir = storageDirFor(settings, appPaths);
  const targetDir = resolveTranslatedPdfStorageDir(settings, appPaths);
  // 渲染层可调的附件写入也必须经过统一路径策略：自定义译版目录若未在
  // 目录对话框重新授权，不能借「附加译版」把文件写进去再读出来。
  if (pathPolicy && !pathPolicy.isWriteAllowed(path.join(targetDir, 'probe.pdf'))) {
    throw new Error('Translated PDF directory is not authorized; select the directory again');
  }
  await fsp.mkdir(targetDir, { recursive: true });

  const bytes = await fsp.readFile(cleanSource);
  const contentHash = hashBytes(bytes);
  // Prefer the requested ID when older editions share a file.
  const candidates = explicitTarget
    ? [explicitTarget, ...paper.attachments.filter(item => item.id !== explicitTarget.id)]
    : paper.attachments || [];
  let existingTranslated;
  for (const item of candidates) {
    if (item.kind !== attachmentKind || item.missing || inferTranslatedPdfVariant(item) !== normalizedVariant) continue;
    let hash = cleanString(item.contentHash).toLowerCase();
    if (!hash && item.storedPath && (!pathPolicy || pathPolicy.isReadAllowed(item.storedPath))) {
      hash = await hashFile(item.storedPath).catch(() => '');
    }
    if (hash === contentHash) {
      existingTranslated = item;
      break;
    }
  }
  if (existingTranslated) {
    if (!isReplaceMode) {
      return {
        attachment: existingTranslated,
        attached: false,
        replaced: false,
        duplicate: true,
        replacedAttachmentIds: [],
        pageCountMismatch: null,
      };
    }

    const removedTargets = targetsToReplace.filter((item) => item.id !== existingTranslated.id);
    const shouldUpdateLanguage = language !== undefined && existingTranslated.language !== attachmentLanguage;
    if (removedTargets.length === 0 && !shouldUpdateLanguage) {
      return {
        attachment: existingTranslated,
        attached: false,
        replaced: false,
        duplicate: true,
        replacedAttachmentIds: [],
        pageCountMismatch: null,
      };
    }

    const previousAttachments = paper.attachments;
    const previousUpdatedAt = paper.updatedAt;
    const removedIds = new Set(removedTargets.map((item) => item.id));
    const updatedExisting = {
      ...existingTranslated,
      ...(shouldUpdateLanguage ? { language: attachmentLanguage } : {}),
      variant: normalizedVariant,
    };
    const nextAttachments = (paper.attachments || [])
      .filter((item) => !removedIds.has(item.id))
      .map((item) => (item.id === existingTranslated.id ? updatedExisting : item));
    assertTranslationCombinations(nextAttachments, new Set([updatedExisting.id]));
    paper.attachments = nextAttachments;
    paper.updatedAt = Math.max(now(), (Number(previousUpdatedAt) || 0) + 1);

    try {
      await persist();
    } catch (error) {
      paper.attachments = previousAttachments;
      paper.updatedAt = previousUpdatedAt;
      throw error;
    }

    if (deleteReplacedFile !== false && removedTargets.length > 0) {
      await cleanupReplacedFiles(removedTargets, updatedExisting.storedPath, [storageDir, targetDir], listAttachmentsByStoredPath);
    }

    return {
      attachment: updatedExisting,
      attached: false,
      duplicate: false,
      replaced: true,
      replacedAttachmentIds: removedTargets.map((item) => item.id),
      pageCountMismatch: null,
    };
  }
  const sourceFileName = safeFileName(fileNameFromPath(cleanSource));
  const attachmentId = id('att');
  const occupiedNames = readDirectoryOccupiedNamesSync(targetDir);
  let storedName;
  if (settings?.autoRenameFiles === false) {
    const baseCandidate = `${attachmentId}-${sourceFileName}`;
    storedName = occupiedNames.has(baseCandidate.toLowerCase())
      ? `${attachmentId}-${Date.now().toString(36)}-${sourceFileName}`
      : baseCandidate;
  } else {
    const namingConfig = resolvePdfNamingConfig(settings || {});
    const primaryOriginal = (paper.attachments || []).find((att) => att?.kind === 'pdf' && att?.storedPath);
    const originalStem = buildNormalizedPdfFileName({
      paper,
      fallbackFileName: primaryOriginal?.originalPath || primaryOriginal?.fileName || '',
      role: 'original',
      stableId: primaryOriginal?.id || paper.id,
      pdfNamingConfig: namingConfig,
      directoryPath: targetDir,
    }).stem;
    storedName = buildNormalizedPdfFileName({
      paper,
      fallbackFileName: sourceFileName,
      role: 'translated',
      language: attachmentLanguage,
      variant: normalizedVariant === 'sbs' ? 'sbs' : '',
      originalStem,
      stableId: attachmentId,
      pdfNamingConfig: namingConfig,
      directoryPath: targetDir,
      occupiedNames,
    }).fileName;
  }
  if (normalizedVariant === 'sbs') {
    storedName = ensureSideBySideFileName(storedName, occupiedNames);
  }
  const fileName = storedName;
  const storedPath = path.join(targetDir, storedName);
  const sameKind = (paper.attachments || []).filter((attachment) => attachment.kind === attachmentKind);
  const createdAt = Math.max(now(), ...sameKind.map((attachment) => (Number(attachment.createdAt) || 0) + 1));
  const copiedToLibrary = !isSamePath(cleanSource, storedPath);
  const pageCountMismatch = await compareTranslatedPdfPageCounts(paper, cleanSource);
  const previousAttachments = paper.attachments;
  const previousUpdatedAt = paper.updatedAt;

  let copyCreated = false;
  let attachment;
  try {
    if (copiedToLibrary) {
      await fsp.copyFile(cleanSource, storedPath, require('node:fs').constants.COPYFILE_EXCL);
      copyCreated = true;
    }
    const stat = await fsp.stat(storedPath);
    attachment = {
      id: attachmentId,
      paperId: paper.id,
      kind: attachmentKind,
      ownership: 'managed',
      originalPath: cleanSource,
      storedPath,
      relativePath: isSubPath(storageDir, storedPath)
        ? path.relative(storageDir, storedPath).replace(/\\/g, '/')
        : null,
      language: attachmentLanguage,
      variant: normalizedVariant,
      fileName,
      mimeType: 'application/pdf',
      fileSize: stat.size,
      contentHash,
      createdAt,
      missing: false,
    };

    const retainedAttachments = isReplaceMode
      ? (paper.attachments || []).filter((item) => !replaceTargetIds.has(item.id))
      : (paper.attachments || []);
    const nextAttachments = [...retainedAttachments, attachment];
    assertTranslationCombinations(nextAttachments, new Set([attachment.id]));
    paper.attachments = nextAttachments;
    paper.updatedAt = Math.max(now(), (Number(previousUpdatedAt) || 0) + 1);
    await persist();
  } catch (error) {
    paper.attachments = previousAttachments;
    paper.updatedAt = previousUpdatedAt;
    if (copyCreated) {
      await fsp.rm(storedPath, { force: true }).catch(() => {});
    }
    throw error;
  }

  if (deleteReplacedFile !== false) {
    await cleanupReplacedFiles(targetsToReplace, storedPath, [storageDir, targetDir], listAttachmentsByStoredPath);
  }
  return {
    attachment,
    attached: true,
    duplicate: false,
    replaced: targetsToReplace.length > 0,
    replacedAttachmentIds: targetsToReplace.map(item => item.id),
    pageCountMismatch,
  };
}

async function removeTranslatedPdfAttachment({
  paper,
  attachmentId,
  deleteFile = true,
  settings,
  appPaths,
  persist,
  listAttachmentsByStoredPath,
}) {
  if (!paper) throw new Error('Attachment does not exist');

  const attachment = (paper.attachments || []).find((item) => item.id === attachmentId);
  if (!attachment) throw new Error('Attachment does not exist');
  if (attachment.kind !== 'translated-pdf') {
    throw new Error('Only translated-pdf attachments can be removed');
  }

  const previousAttachments = paper.attachments;
  const previousUpdatedAt = paper.updatedAt;
  paper.attachments = paper.attachments.filter((item) => item.id !== attachmentId);
  paper.updatedAt = Math.max(now(), (Number(previousUpdatedAt) || 0) + 1);

  try {
    await persist();
  } catch (error) {
    paper.attachments = previousAttachments;
    paper.updatedAt = previousUpdatedAt;
    throw error;
  }

  const storageDir = storageDirFor(settings, appPaths);
  const targetDir = resolveTranslatedPdfStorageDir(settings, appPaths);
  let deletedFile = false;
  if (
    deleteFile !== false &&
    await canDeleteOwnedFile(listAttachmentsByStoredPath, attachment, [storageDir, targetDir])
  ) {
    try {
      await fsp.unlink(attachment.storedPath);
      deletedFile = true;
    } catch {
      deletedFile = false;
    }
  }

  return { attachment, deletedFile };
}

module.exports = {
  assertTranslationCombinations,
  translationMetadata,
  addTranslatedPdfAttachment,
  compareTranslatedPdfPageCounts,
  inferTranslatedPdfVariant,
  normalizeTranslatedPdfVariant,
  readPdfPageCount,
  removeTranslatedPdfAttachment,
  resolveTranslatedPdfStorageDir,
};
