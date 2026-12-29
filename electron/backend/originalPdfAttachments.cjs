'use strict';

const path = require('node:path');
const { cleanString } = require('./utils.cjs');
const { normalizeTranslatedPdfVariant, inferTranslatedPdfVariant } = require('./translatedPdfAttachments.cjs');
const { ambiguousOriginalsError } = require('./pdfAttachmentStore.cjs');

const imports = new Map([
  ['attach-original', 'pdf'], ['replace', 'pdf'], ['attach-version', 'version-pdf'],
  ['attach-supplementary', 'supplementary-pdf'], ['attach-translation', 'translated-pdf'],
  ['replace-translation', 'translated-pdf'],
]);

function requireChange(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

function normalizeHash(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

function resolvePrimaryPdfState(paper) {
  const originals = (paper.attachments || []).filter(item => item.kind === 'pdf');
  const persistedAmbiguous = paper.sourceStatus === 'ambiguous' || paper.state === 'ambiguous';
  const sourceStatus = (persistedAmbiguous || originals.length > 1)
    ? 'ambiguous'
    : originals.length === 1
      ? 'single'
      : 'missing';
  const primary = sourceStatus === 'single'
    ? (originals.find(item => item.id === paper.primaryAttachmentId)
      ?? originals.find(item => !item.missing && item.storedPath)
      ?? originals[0])
    : null;
  const warnings = [];
  if (sourceStatus === 'ambiguous') warnings.push('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
  if (primary?.missing) warnings.push('PRIMARY_PDF_MISSING');
  const candidateAttachmentIds = originals.map(item => item.id);
  return {
    paperId: paper.id,
    sourceStatus,
    state: sourceStatus,
    primaryAttachmentId: primary?.id ?? null,
    candidateAttachmentIds,
    sourceRevision: Number.isSafeInteger(paper.sourceRevision) ? paper.sourceRevision : 0,
    sourcePaused: sourceStatus === 'ambiguous' ? true : Boolean(paper.sourcePaused),
    contentHash: normalizeHash(primary?.contentHash),
    warnings,
  };
}

function translation(item, request) {
  let language;
  try {
    [language] = Intl.getCanonicalLocales(cleanString(request.language ?? item.language) || 'und');
  } catch {
    throw Object.assign(new Error('INVALID_LANGUAGE'), { code: 'INVALID_LANGUAGE' });
  }
  const variant = normalizeTranslatedPdfVariant(request.variant ?? (inferTranslatedPdfVariant(item) || 'standard'));
  return { ...item, kind: 'translated-pdf', language, variant };
}

function metadata(item, request) {
  const result = { ...item };
  for (const key of ['label', 'versionDate', 'source']) {
    if (request[key] === undefined) continue;
    requireChange(typeof request[key] === 'string' && request[key].length <= 512, 'INVALID_VERSION_METADATA');
    result[key] = request[key].trim();
  }
  return result;
}

function changeRoles(paper, request, incoming) {
  const action = request.action === 'resolve-primary' ? 'set-primary' : request.action;
  const { attachmentId, oldDisposition = 'detach' } = request;
  const before = resolvePrimaryPdfState(paper);
  const resolvingAmbiguous = before.sourceStatus === 'ambiguous' && action === 'set-primary';
  if (before.sourceStatus === 'ambiguous' && !resolvingAmbiguous) {
    throw ambiguousOriginalsError(paper.id, before.candidateAttachmentIds);
  }
  const attachments = new Map(paper.attachments.map(item => [item.id, item]));
  const primary = attachments.get(before.primaryAttachmentId);
  const target = attachments.get(attachmentId);
  const kind = imports.get(action);
  const adding = kind && !action.startsWith('replace');
  requireChange(adding ? !attachmentId : target && (!target.paperId || target.paperId === paper.id), 'ATTACHMENT_NOT_FOUND');
  requireChange(!request.deleteFile || ['remove', 'replace-translation'].includes(action), 'INVALID_DELETE_OPTION');
  requireChange(!request.importMode || (kind && ['copy', 'keep'].includes(request.importMode)), 'INVALID_IMPORT_MODE');
  requireChange(!request.oldDisposition || (action === 'replace' && ['detach', 'translated', 'delete', 'version'].includes(oldDisposition)), 'INVALID_DISPOSITION');
  requireChange(!request.sourcePath || kind, 'UNEXPECTED_SOURCE');
  requireChange(!request.newPath || action === 'relocate', 'UNEXPECTED_TARGET');
  requireChange(!request.rebuild || paper.ragEnabled !== false, 'RAG_EXCLUDED');
  let edited;
  switch (action) {
    case 'attach-original':
      requireChange(!primary, 'PRIMARY_ALREADY_EXISTS');
      break;
    case 'replace':
      requireChange(target === primary, 'NOT_PRIMARY');
      attachments.delete(target.id);
      if (oldDisposition === 'translated') edited = translation(target, request);
      if (oldDisposition === 'version') edited = metadata({ ...target, kind: 'version-pdf' }, request);
      break;
    case 'replace-translation':
      requireChange(target.kind === 'translated-pdf', 'NOT_TRANSLATION');
      attachments.delete(target.id);
      break;
    case 'attach-version':
    case 'attach-supplementary':
    case 'attach-translation':
      break;
    case 'remove':
      requireChange(['pdf', 'translated-pdf', 'version-pdf', 'supplementary-pdf'].includes(target.kind), 'UNKNOWN_ROLE');
      attachments.delete(target.id);
      break;
    case 'demote':
      requireChange(target === primary, 'NOT_PRIMARY');
      edited = translation(target, request);
      break;
    case 'swap':
    case 'set-primary':
      if (resolvingAmbiguous) {
        requireChange((request.originalAttachmentId ?? null) === null, 'PRIMARY_CONFLICT');
        requireChange(target.kind === 'pdf', 'INVALID_TARGET_ROLE');
        for (const item of attachments.values()) {
          if (item.kind === 'pdf' && item.id !== target.id) {
            attachments.set(item.id, { ...item, kind: 'version-pdf' });
          }
        }
        attachments.set(target.id, { ...target, kind: 'pdf', language: null, variant: null });
      } else {
        requireChange(request.originalAttachmentId === before.primaryAttachmentId, 'PRIMARY_CONFLICT');
        requireChange(target.kind === (action === 'swap' ? 'translated-pdf' : 'version-pdf'), 'INVALID_TARGET_ROLE');
        attachments.set(target.id, { ...target, kind: 'pdf', language: null, variant: null });
        if (primary) edited = action === 'swap' ? translation(primary, request) : { ...primary, kind: 'version-pdf' };
      }
      break;
    case 'update-version':
      requireChange(['version-pdf', 'supplementary-pdf', 'pdf'].includes(target.kind), 'INVALID_TARGET_ROLE');
      edited = metadata(target, request);
      break;
    case 'update-translation':
      requireChange(target.kind === 'translated-pdf', 'NOT_TRANSLATION');
      edited = translation(target, request);
      break;
    case 'relocate':
      edited = { ...target, ...incoming, fileName: path.basename(incoming.storedPath), missing: false,
        relativePath: null, ownership: 'external' };
      break;
    default:
      requireChange(false, 'INVALID_ACTION');
  }
  if (kind) {
    const incomingHash = normalizeHash(incoming?.contentHash);
    requireChange(
      !incomingHash || !paper.attachments.some(item => normalizeHash(item.contentHash) === incomingHash),
      'DUPLICATE_CONTENT',
    );
    let added = { ...incoming, kind, paperId: paper.id, mimeType: 'application/pdf', missing: false };
    if (action !== 'replace') added = metadata(added, request);
    if (kind === 'translated-pdf') {
      added = translation({ ...added, language: target?.language, variant: target?.variant }, request);
      edited = added;
    } else {
      attachments.set(added.id, added);
    }
  }
  if (edited) {
    attachments.set(edited.id, edited);
    if (edited.kind === 'translated-pdf' && action !== 'relocate') {
      for (const other of attachments.values()) {
        if (other.id === edited.id || other.kind !== edited.kind) continue;
        requireChange((other.language || 'und').toLowerCase() !== edited.language.toLowerCase()
          || inferTranslatedPdfVariant(other) !== edited.variant, 'TRANSLATION_CONFLICT');
      }
    }
  }
  const next = [...attachments.values()];
  const after = resolvePrimaryPdfState({
    ...paper,
    sourceStatus: undefined,
    state: undefined,
    primaryAttachmentId: resolvingAmbiguous ? target.id : paper.primaryAttachmentId,
    attachments: next,
  });
  if (resolvingAmbiguous || after.primaryAttachmentId !== before.primaryAttachmentId) {
    after.sourceRevision = before.sourceRevision + 1;
    after.sourcePaused = true;
  }
  requireChange(!request.rebuild || (after.primaryAttachmentId && after.sourceRevision !== before.sourceRevision), 'INVALID_REBUILD');
  return { attachments: next, before, after };
}

module.exports = { changeRoles, imports, requireChange, resolvePrimaryPdfState };
