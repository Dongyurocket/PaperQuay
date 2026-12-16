const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  cleanString,
  ensureFile,
  fileNameFromPath,
  hashBytes,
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
  if (!attachment?.storedPath) {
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
  language = 'und',
  variant = '',
  settings,
  appPaths,
  pathPolicy,
  persist,
}) {
  if (!paper) throw new Error('Paper does not exist');

  const cleanSource = cleanString(sourcePath);
  const attachmentKind = cleanString(kind) || 'translated-pdf';
  let attachmentLanguage = language === undefined ? 'und' : null;
  if (language !== undefined && language !== null && cleanString(language)) {
    try {
      [attachmentLanguage] = Intl.getCanonicalLocales(cleanString(language));
    } catch {
      throw new Error(`Invalid BCP 47 language tag: ${language}`);
    }
  }
  if (!cleanSource) throw new Error('Missing source path');
  if (attachmentKind !== 'translated-pdf') throw new Error('Only translated-pdf attachments are supported');
  if (!isPdf(cleanSource)) throw new Error('Only PDF files can be attached');
  await ensureFile(cleanSource);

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
  const existingTranslated = (paper.attachments || []).find((attachment) =>
    attachment.kind === attachmentKind && attachment.contentHash === contentHash &&
    attachment.missing !== true,
  );
  if (existingTranslated) {
    return { attachment: existingTranslated, replaced: false, duplicate: true, pageCountMismatch: null };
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
      variant: cleanString(variant),
      originalStem,
      stableId: attachmentId,
      pdfNamingConfig: namingConfig,
      directoryPath: targetDir,
      occupiedNames,
    }).fileName;
  }
  const fileName = storedName;
  const storedPath = path.join(targetDir, storedName);
  const replaced = (paper.attachments || []).filter((attachment) => attachment.kind === attachmentKind);
  const createdAt = Math.max(now(), ...replaced.map((attachment) => (Number(attachment.createdAt) || 0) + 1));
  const copiedToLibrary = !isSamePath(cleanSource, storedPath);
  const pageCountMismatch = await compareTranslatedPdfPageCounts(paper, cleanSource);
  const previousAttachments = paper.attachments;
  const previousUpdatedAt = paper.updatedAt;

  try {
    if (copiedToLibrary) {
      await fsp.copyFile(cleanSource, storedPath, require('node:fs').constants.COPYFILE_EXCL);
    }
    const stat = await fsp.stat(storedPath);
    const attachment = {
      id: attachmentId,
      paperId: paper.id,
      kind: attachmentKind,
      originalPath: cleanSource,
      storedPath,
      relativePath: isSubPath(storageDir, storedPath)
        ? path.relative(storageDir, storedPath).replace(/\\/g, '/')
        : null,
      language: attachmentLanguage,
      fileName,
      mimeType: 'application/pdf',
      fileSize: stat.size,
      contentHash,
      createdAt,
      missing: false,
    };

    paper.attachments = [...(paper.attachments || []), attachment];
    paper.updatedAt = now();
    await persist();

    return {
      attachment,
      attached: true,
      duplicate: false,
      replaced: false,
      pageCountMismatch,
    };
  } catch (error) {
    paper.attachments = previousAttachments;
    paper.updatedAt = previousUpdatedAt;
    if (copiedToLibrary) {
      await fsp.rm(storedPath, { force: true }).catch(() => {});
    }
    throw error;
  }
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
  paper.updatedAt = now();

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
  addTranslatedPdfAttachment,
  compareTranslatedPdfPageCounts,
  readPdfPageCount,
  removeTranslatedPdfAttachment,
  resolveTranslatedPdfStorageDir,
};
