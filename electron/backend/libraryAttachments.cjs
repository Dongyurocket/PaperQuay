const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { canonicalizeBcp47Language } = require('./metadataValidation.cjs');
const { cleanString, isPdf } = require('./utils.cjs');
const { comparablePath, safeRealpathSync } = require('../shared/pathUtils.cjs');
const { hasUnsafePathSyntax, isUncPath } = require('./pathPolicy.cjs');
const {
  addTranslatedPdfAttachment,
  removeTranslatedPdfAttachment,
} = require('./translatedPdfAttachments.cjs');
const {
  buildPdfAssetNamePlan,
  inspectPdfAssets,
  isRealManagedFilePath,
} = require('./pdfAssetGovernance.cjs');
const { previewPdfNamingSamples } = require('../shared/pdfNamingEngine.cjs');
const {
  applyPdfAssetNamePlan,
  listPdfAssetOperationSummaries,
  rollbackPdfAssetOperation,
} = require('./pdfAssetRenameExecutor.cjs');
const { invalidateAttachmentAvailability } = require('./libraryAttachmentAvailability.cjs');
const { previewAttachmentChange, commitAttachmentChange, relocateLegacy } = require('./pdfAttachmentLifecycle.cjs');
const { resolvePrimaryPdfState } = require('./originalPdfAttachments.cjs');
const { ambiguousOriginalsError, assetOwnership } = require('./pdfAttachmentStore.cjs');
const {
  createPdfAttachmentHistoryCommands,
  listAttachmentHistory,
  reopenHistoricalAttachment,
} = require('./pdfAttachmentHistory.cjs');

async function managedFilesForDeletion(papers, store, settings, appPaths) {
  const deleting = new Set(papers.map(paper => paper.id));
  const candidates = new Map();
  const protectedPaths = new Set();
  for (const paper of papers) {
    for (const attachment of paper.attachments) {
      if (!attachment?.storedPath) continue;
      const key = comparablePath(attachment.storedPath);
      if (assetOwnership(attachment.ownership) === 'external') protectedPaths.add(key);
      else candidates.set(key, attachment.storedPath);
    }
  }
  const files = [];
  for (const [key, storedPath] of candidates) {
    if (protectedPaths.has(key)) continue;
    if (store.findAttachmentsByStoredPath(storedPath).some(entry => !deleting.has(entry.paperId))) continue;
    if (await isRealManagedFilePath(storedPath, settings, appPaths)) files.push(storedPath);
  }
  return files;
}
function createLibraryAttachmentCommands(context) {
  const { appPaths, pathPolicy, store, getActiveRetainPdfPaperIds } = context;
  return {
    ...require('./pdfLocators.cjs').createPdfLocatorCommands(context),
    async library_export_pdf_copy({ request }) {
      const { paperId, attachmentId, destination } = request || {};
      const item = store.getPaper(paperId)?.attachments.find(entry => entry.id === attachmentId);
      if (
        !item
        || !isPdf(item.storedPath)
        || !path.isAbsolute(item.storedPath)
        || !isPdf(destination)
        || !path.isAbsolute(destination)
        || isUncPath(item.storedPath)
        || hasUnsafePathSyntax(item.storedPath)
        || isUncPath(destination)
        || hasUnsafePathSyntax(destination)
      ) {
        throw Object.assign(new Error('INVALID_PDF_EXPORT'), { code: 'INVALID_PDF_EXPORT' });
      }
      if (!pathPolicy?.isReadAllowed(item.storedPath) || !pathPolicy.isWriteAllowed(destination)) {
        throw Object.assign(new Error('PATH_NOT_AUTHORIZED'), { code: 'PATH_NOT_AUTHORIZED' });
      }
      let realSource;
      try {
        realSource = safeRealpathSync(item.storedPath);
      } catch {
        throw Object.assign(new Error('INVALID_PDF_EXPORT'), { code: 'INVALID_PDF_EXPORT' });
      }
      if (!isPdf(realSource) || isUncPath(realSource) || hasUnsafePathSyntax(realSource) || !pathPolicy.isReadAllowed(realSource)) {
        throw Object.assign(new Error('PATH_NOT_AUTHORIZED'), { code: 'PATH_NOT_AUTHORIZED' });
      }
      if (!fs.statSync(realSource).isFile()) {
        throw Object.assign(new Error('INVALID_PDF_EXPORT'), { code: 'INVALID_PDF_EXPORT' });
      }
      const existingDest = fs.lstatSync(destination, { throwIfNoEntry: false });
      if (existingDest) {
        throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
      }
      let realDestDir;
      try {
        realDestDir = safeRealpathSync(path.dirname(destination));
      } catch {
        throw Object.assign(new Error('INVALID_PDF_EXPORT'), { code: 'INVALID_PDF_EXPORT' });
      }
      if (!fs.statSync(realDestDir).isDirectory()) {
        throw Object.assign(new Error('INVALID_PDF_EXPORT'), { code: 'INVALID_PDF_EXPORT' });
      }
      const realDestination = path.join(realDestDir, path.basename(destination));
      if (!isPdf(realDestination) || isUncPath(realDestination) || hasUnsafePathSyntax(realDestination) || !pathPolicy.isWriteAllowed(realDestination)) {
        throw Object.assign(new Error('PATH_NOT_AUTHORIZED'), { code: 'PATH_NOT_AUTHORIZED' });
      }
      await fsp.copyFile(realSource, realDestination, fs.constants.COPYFILE_EXCL);
      return true;
    },
    library_preview_attachment_change: ({ request }) => previewAttachmentChange(context, request),
    library_commit_attachment_change: ({ request }) => commitAttachmentChange(context, request),
    library_inspect_pdf_identity: ({ request }) => require('./pdfQuality.cjs').inspectPdfIdentity(context, request, { savePageCount: true }),
    library_find_pdf_candidates: ({ request }) => require('./pdfQuality.cjs').findPdfCandidates(context, request),
    async library_inspect_pdf_assets() {
      if (typeof store.reconcilePdfAssets === 'function') {
        store.reconcilePdfAssets();
      }
      return inspectPdfAssets(store.load(), { appPaths });
    },

    /** @param {{ request?: any }} [input] */
    async library_plan_pdf_asset_names(input = {}) {
      const request = input?.request;
      const library = store.load();
      return buildPdfAssetNamePlan(library, {
        ...(request && typeof request === 'object' ? request : {}),
        appPaths,
        pathPolicy,
        activeRetainPdfPaperIds: getActiveRetainPdfPaperIds?.() ?? [],
      });
    },

    /** @param {{ request?: any }} [input] */
    async library_validate_pdf_naming_config(input = {}) {
      const request = input?.request;
      const requestObject = request && typeof request === 'object' ? request : {};
      const samplePaperId = cleanString(requestObject.samplePaperId);
      let samplePaper = null;
      if (samplePaperId) {
        if (typeof store.getPaper === 'function') {
          samplePaper = store.getPaper(samplePaperId);
        }
        if (!samplePaper && typeof store.load === 'function') {
          const library = store.load();
          samplePaper = (library?.papers ?? []).find((paper) => paper?.id === samplePaperId) ?? null;
        }
      }
      return previewPdfNamingSamples(requestObject.config ?? {}, samplePaper);
    },

    /** @param {{ request?: any }} [input] */
    async library_apply_pdf_asset_names(input = {}) {
      const request = input?.request;
      const requestObject = request && typeof request === 'object' ? request : {};
      return applyPdfAssetNamePlan({
        store,
        appPaths,
        pathPolicy,
        activeRetainPdfPaperIds: getActiveRetainPdfPaperIds?.() ?? [],
        planHash: requestObject.planHash,
        attachmentIds: requestObject.attachmentIds,
        scope: requestObject.scope,
        overrideConfig: requestObject.overrideConfig,
      });
    },

    /** @param {{ request?: any }} [input] */
    async library_rollback_pdf_asset_operation(input = {}) {
      const request = input?.request;
      return rollbackPdfAssetOperation({
        store,
        appPaths,
        pathPolicy,
        operationId: request?.operationId,
      });
    },

    /** @param {{ request?: any }} [input] */
    async library_list_pdf_asset_operations(input = {}) {
      const request = input?.request;
      return listPdfAssetOperationSummaries(store, {
        limit: request?.limit,
        activeOnly: Boolean(request?.activeOnly),
      });
    },

    library_relocate_attachment: ({ request }) => relocateLegacy(context, request),

    async library_add_attachment({ request }) {
      const paper = store.getPaper(request.paperId);
      if (!paper) throw new Error('Paper does not exist');
      const before = resolvePrimaryPdfState(paper);
      if (before.sourceStatus === 'ambiguous') {
        throw ambiguousOriginalsError(paper.id, before.candidateAttachmentIds);
      }

      const requestedKind = cleanString(request.kind) || 'translated-pdf';
      if (requestedKind !== 'translated-pdf') {
        /** @type {Error & { code?: string }} */
        const error = new Error('Only translated-pdf attachments are supported by library_add_attachment; use attachment lifecycle preview/commit for original, version, or supplementary PDFs');
        error.code = 'USE_ATTACHMENT_LIFECYCLE';
        throw error;
      }
      if (cleanString(request.replaceAttachmentId)) {
        const replaceTarget = (paper.attachments || []).find((item) => item.id === cleanString(request.replaceAttachmentId));
        if (replaceTarget && replaceTarget.kind !== 'translated-pdf') {
          /** @type {Error & { code?: string }} */
          const error = new Error('Only translated-pdf attachments can be replaced');
          error.code = 'USE_ATTACHMENT_LIFECYCLE';
          throw error;
        }
      }

      const sourcePath = path.resolve(cleanString(request.sourcePath));
      if (!isPdf(sourcePath)) throw new Error('Only PDF attachments can be added');
      if (pathPolicy && !pathPolicy.isReadAllowed(sourcePath)) {
        throw new Error(`Adding this attachment path is not allowed: ${sourcePath}`);
      }

      const settings = store.loadSettings();
      const expectedUpdatedAt = paper.updatedAt;
      let savedPaper;
      const result = await addTranslatedPdfAttachment({
        paper,
        sourcePath,
        kind: requestedKind,
        language: request.language,
        variant: request.variant,
        replaceExisting: request.replaceExisting,
        replaceAttachmentId: request.replaceAttachmentId,
        deleteReplacedFile: request.deleteReplacedFile,
        settings,
        appPaths,
        pathPolicy,
        persist: async () => {
          savedPaper = store.applyPaperChange({
            paperId: paper.id, expectedUpdatedAt, expectedSourceRevision: before.sourceRevision,
            change(current) { current.attachments = paper.attachments; },
          });
        },
        listAttachmentsByStoredPath: (storedPath) => store.findAttachmentsByStoredPath(storedPath),
      });
      invalidateAttachmentAvailability();
      // A same-content no-op can also finish after a competing edit.
      savedPaper ??= store.applyPaperChange({ paperId: paper.id, expectedUpdatedAt });
      return { ...savedPaper, attachmentOutcome: {
        status: result.duplicate ? 'duplicate' : result.replaced ? 'replaced' : 'added',
        attachmentId: result.attachment.id,
      } };
    },

    async library_update_translated_pdf_languages({ request }) {
      const changes = request?.changes;
      if (!Array.isArray(changes) || changes.length === 0) {
        throw new Error('至少需要一个译版语言变更');
      }
      const seen = new Set();
      const normalized = changes.map((change) => {
        const paperId = cleanString(change?.paperId);
        const attachmentId = cleanString(change?.attachmentId);
        if (!paperId || !attachmentId) throw new Error('文献和附件 ID 不能为空');
        if (seen.has(attachmentId)) throw new Error(`重复的译版附件：${attachmentId}`);
        seen.add(attachmentId);
        if (!Object.prototype.hasOwnProperty.call(change, 'expectedLanguage')
          || !(change.expectedLanguage === null || typeof change.expectedLanguage === 'string')) {
          throw new Error('预览语言值无效，请刷新后重试');
        }
        if (!Object.prototype.hasOwnProperty.call(change, 'language')) {
          throw new Error('缺少目标语言；清除语言请明确传入 null');
        }
        let language = change.language;
        if (language !== null) {
          if (typeof language !== 'string' || !language.trim()) throw new Error('语言标签不能为空；清除语言请使用专用操作');
          language = canonicalizeBcp47Language(change.language);
          if (!language) throw new Error(`无效的 BCP 47 语言标签：${change.language}`);
        }
        return { paperId, attachmentId, expectedLanguage: change.expectedLanguage, language };
      });
      return store.updateTranslatedPdfLanguages(normalized);
    },

    async library_remove_attachment({ request }) {
      const settings = store.loadSettings();
      const paperId = store.getPaperIdByAttachment(request.attachmentId);
      const paper = paperId ? store.getPaper(paperId) : null;
      if (!paper) throw new Error('Attachment does not exist');
      const before = resolvePrimaryPdfState(paper);
      if (before.sourceStatus === 'ambiguous') {
        throw ambiguousOriginalsError(paper.id, before.candidateAttachmentIds);
      }
      const target = (paper.attachments || []).find((item) => item.id === request.attachmentId);
      if (!target) throw new Error('Attachment does not exist');
      if (target.kind !== 'translated-pdf') {
        /** @type {Error & { code?: string }} */
        const error = new Error('Only translated-pdf attachments can be removed via library_remove_attachment; use attachment lifecycle preview/commit for original, version, or supplementary PDFs');
        error.code = 'USE_ATTACHMENT_LIFECYCLE';
        throw error;
      }

      const expectedUpdatedAt = paper.updatedAt;
      let savedPaper = null;
      await removeTranslatedPdfAttachment({
        paper,
        attachmentId: request.attachmentId,
        deleteFile: request.deleteFile,
        settings,
        appPaths,
        persist: async () => {
          if (typeof store.applyPaperChange === 'function') {
            savedPaper = store.applyPaperChange({
              paperId: paper.id,
              expectedUpdatedAt,
              expectedSourceRevision: before.sourceRevision,
              change(current) {
                const freshState = resolvePrimaryPdfState(current);
                if (freshState.sourceStatus === 'ambiguous') {
                  throw ambiguousOriginalsError(paper.id, freshState.candidateAttachmentIds);
                }
                current.attachments = paper.attachments;
              },
            });
            return;
          }
          const fresh = store.getPaper(paper.id);
          if (!fresh) throw new Error('Paper does not exist');
          const freshState = resolvePrimaryPdfState(fresh);
          if (freshState.sourceStatus === 'ambiguous') {
            throw ambiguousOriginalsError(paper.id, freshState.candidateAttachmentIds);
          }
          store.savePaper(paper);
          savedPaper = store.getPaper(paper.id) ?? paper;
        },
        listAttachmentsByStoredPath: (storedPath) => store.findAttachmentsByStoredPath(storedPath),
      });
      invalidateAttachmentAvailability();
      return savedPaper ?? store.getPaper(paper.id) ?? paper;
    },

  };
}

module.exports = {
  managedFilesForDeletion,
  createLibraryAttachmentCommands,
  createPdfAttachmentHistoryCommands,
  listAttachmentHistory,
  reopenHistoricalAttachment,
};
