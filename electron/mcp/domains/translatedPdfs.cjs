'use strict';

const fs = require('node:fs');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { assertRecordVersion, cleanString, isVersionRequiredWrite } = require('./shared.cjs');

/** @returns {any} */
function loadTranslatedPdfAttachments() {
  return require('../../backend/translatedPdfAttachments.cjs');
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
async function attachTranslatedPdf(service, {
  paperId = '',
  sourcePath = '',
  language,
  variant,
  expectedUpdatedAt,
  allowWhileAppRunning = false,
} = {}) {
  const guard = service.assertWritable(allowWhileAppRunning);
  const targetId = canonicalPaperId(paperId);
  if (!targetId) throw new Error('paperId is required');
  const cleanSource = cleanString(sourcePath);
  if (!cleanSource) throw new Error('sourcePath is required');
  let normalizedVariant = '';
  if (variant !== undefined && variant !== null) {
    if (typeof variant !== 'string') {
      throw new Error(`Invalid translated PDF variant: ${String(variant)} (expected 'default' or 'sbs')`);
    }
    normalizedVariant = cleanString(variant);
    if (normalizedVariant && normalizedVariant !== 'default' && normalizedVariant !== 'sbs') {
      throw new Error(`Invalid translated PDF variant: ${variant} (expected 'default' or 'sbs')`);
    }
  }

  const { addTranslatedPdfAttachment } = loadTranslatedPdfAttachments();
  const store = service.getLibraryStore();
  const paper = store.getPaper(targetId);
  if (!paper) throw new Error(`Paper does not exist: ${targetId}`);
  if (isVersionRequiredWrite(guard)) {
    assertRecordVersion('paper', targetId, expectedUpdatedAt, paper.updatedAt, true);
  }
  const settings = store.loadSettings();
  /** @type {any} */
  let persisted = null;
  /** @type {any} */
  let concurrentDuplicate = null;
  const existingIdsBefore = new Set((paper.attachments || []).map((/** @type {any} */ item) => item.id));

  const result = await addTranslatedPdfAttachment({
    paper,
    sourcePath: cleanSource,
    ...(language !== undefined ? { language } : {}),
    ...(normalizedVariant === 'sbs' ? { variant: 'sbs' } : {}),
    settings: settings || {},
    appPaths: service.appPaths,
    persist: async () => {
      const addedAttachment = (paper.attachments || []).find((/** @type {any} */ item) => !existingIdsBefore.has(item.id));
      persisted = store.applyPaperChange({
        paperId: targetId,
        expectedUpdatedAt,
        requireVersion: isVersionRequiredWrite(guard),
        /** @param {any} current */
        change(current) {
          const currentList = Array.isArray(current.attachments) ? current.attachments : [];
          if (addedAttachment?.contentHash) {
            const existingDup = currentList.find(
              (/** @type {any} */ item) => item.kind === 'translated-pdf'
                && item.contentHash === addedAttachment.contentHash
                && item.missing !== true,
            );
            if (existingDup) {
              concurrentDuplicate = existingDup;
              return false;
            }
          }
          if (addedAttachment && !currentList.some((/** @type {any} */ item) => item.id === addedAttachment.id)) {
            current.attachments = [...currentList, addedAttachment];
          }
        },
      });
    },
    listAttachmentsByStoredPath: (/** @type {string} */ storedPath) => store.findAttachmentsByStoredPath(storedPath),
  });

  if (concurrentDuplicate) {
    if (
      result.attachment?.storedPath
      && result.attachment.storedPath !== concurrentDuplicate.storedPath
      && result.attachment.storedPath !== cleanSource
    ) {
      try { fs.rmSync(result.attachment.storedPath, { force: true }); } catch {}
    }
    return {
      paperId: paper.id,
      attachmentId: concurrentDuplicate.id,
      language: concurrentDuplicate.language ?? null,
      storedPath: concurrentDuplicate.storedPath,
      relativePath: concurrentDuplicate.relativePath ?? null,
      fileName: concurrentDuplicate.fileName,
      attached: false,
      duplicate: true,
      replaced: false,
      pageCountMismatch: null,
      updatedAt: persisted?.updatedAt ?? paper.updatedAt,
      ...(guard.warning ? { warning: guard.warning } : {}),
    };
  }
  if (persisted) service.markExternalWrite('library');

  return {
    paperId: paper.id,
    attachmentId: result.attachment.id,
    language: result.attachment.language ?? null,
    storedPath: result.attachment.storedPath,
    relativePath: result.attachment.relativePath,
    fileName: result.attachment.fileName,
    attached: !result.duplicate,
    duplicate: Boolean(result.duplicate),
    replaced: false,
    pageCountMismatch: result.pageCountMismatch,
    updatedAt: persisted?.updatedAt ?? paper.updatedAt,
    ...(guard.warning ? { warning: guard.warning } : {}),
  };
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
async function removeTranslatedPdf(service, {
  paperId = '',
  attachmentId = '',
  deleteFile = true,
  expectedUpdatedAt,
  allowWhileAppRunning = false,
} = {}) {
  const guard = service.assertWritable(allowWhileAppRunning);
  const targetId = canonicalPaperId(paperId);
  if (!targetId) throw new Error('paperId is required');
  const wantedAttachmentId = cleanString(attachmentId);

  const { removeTranslatedPdfAttachment } = loadTranslatedPdfAttachments();
  const store = service.getLibraryStore();
  const paper = store.getPaper(targetId);
  if (!paper) throw new Error(`Paper does not exist: ${targetId}`);
  if (isVersionRequiredWrite(guard)) {
    assertRecordVersion('paper', targetId, expectedUpdatedAt, paper.updatedAt, true);
  }
  const translatedAttachments = (paper.attachments || [])
    .filter((/** @type {any} */ item) => item.kind === 'translated-pdf')
    .sort((/** @type {any} */ left, /** @type {any} */ right) => Number(right.createdAt) - Number(left.createdAt));
  const attachment = wantedAttachmentId
    ? translatedAttachments.find((/** @type {any} */ item) => item.id === wantedAttachmentId)
    : translatedAttachments[0];
  if (!attachment) {
    throw new Error(
      wantedAttachmentId
        ? `Translated PDF attachment does not exist: ${wantedAttachmentId}`
        : 'Translated PDF attachment does not exist',
    );
  }
  const settings = store.loadSettings();
  /** @type {any} */
  let persisted = null;

  const result = await removeTranslatedPdfAttachment({
    paper,
    attachmentId: attachment.id,
    deleteFile,
    settings: settings || {},
    appPaths: service.appPaths,
    persist: async () => {
      persisted = store.applyPaperChange({
        paperId: targetId,
        expectedUpdatedAt,
        requireVersion: isVersionRequiredWrite(guard),
        /** @param {any} current */
        change(current) {
          const currentList = Array.isArray(current.attachments) ? current.attachments : [];
          current.attachments = currentList.filter((/** @type {any} */ item) => item.id !== attachment.id);
        },
      });
    },
    listAttachmentsByStoredPath: (/** @type {string} */ storedPath) => store.findAttachmentsByStoredPath(storedPath),
  });
  service.markExternalWrite('library');

  return {
    paperId: paper.id,
    attachmentId: result.attachment.id,
    deletedFile: Boolean(result.deletedFile),
    updatedAt: persisted?.updatedAt ?? paper.updatedAt,
    ...(guard.warning ? { warning: guard.warning } : {}),
  };
}

module.exports = {
  attachTranslatedPdf,
  removeTranslatedPdf,
};
