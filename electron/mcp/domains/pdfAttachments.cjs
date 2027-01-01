'use strict';

const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createPathPolicy } = require('../../backend/pathPolicy.cjs');
const { dispatchRebuild } = require('../../backend/pdfRebuildDispatcher.cjs');
const {
  getPaperFromDb, loadLibrarySettingsFromDb, findAttachmentsByStoredPathInDb,
} = require('../../backend/libraryDatabaseStore.cjs');

const text = { type: 'string', minLength: 1 };
const fields = {
  paperId: text,
  attachmentId: text,
  originalAttachmentId: { type: ['string', 'null'], description: 'Current original attachment ID, or explicit null when absent.' },
  sourcePath: { ...text, description: 'Absolute authorized path to the candidate PDF.' },
  newPath: { ...text, description: 'Absolute authorized path to the same PDF.' },
  importMode: { type: 'string', enum: ['copy', 'keep'], default: 'copy' },
  oldDisposition: { type: 'string', enum: ['detach', 'translated', 'delete', 'version'], default: 'detach' },
  language: { type: ['string', 'null'], minLength: 1 },
  variant: { type: 'string', enum: ['default', 'standard', 'sbs'] },
  deleteFile: { type: 'boolean', default: false },
  rebuild: { type: 'boolean', default: false },
  label: { type: 'string' },
  versionDate: { type: 'string' },
  source: { type: 'string' },
};
const confirmation = {
  previewVersion: { ...text, description: 'Unmodified timestamp.digest from preview_attachment_change (10 minutes).' },
  expectedUpdatedAt: { type: 'number', minimum: 0 },
  requestId: { ...text, description: 'Unique idempotency key. Reuse only for an identical retry.' },
};
const metadata = ['label', 'versionDate', 'source'];
const translation = ['language', 'variant'];
const roleChange = ['attachmentId', 'originalAttachmentId'];

/** @typedef {{action:string, required:string[], optional:string[], kind?:string}} Operation */
/** @type {Record<string, Operation>} */
const operations = {
  attach_original_pdf: { action: 'attach-original', required: ['sourcePath'], optional: ['importMode'] },
  replace_original_pdf: { action: 'replace', required: ['attachmentId', 'sourcePath'], optional: ['importMode', 'oldDisposition', ...translation, ...metadata] },
  remove_original_pdf: { action: 'remove', required: ['attachmentId'], optional: ['deleteFile'], kind: 'pdf' },
  relocate_attachment: { action: 'relocate', required: ['attachmentId', 'newPath'], optional: [] },
  swap_pdf_roles: { action: 'swap', required: roleChange, optional: translation },
  demote_original_pdf: { action: 'demote', required: ['attachmentId'], optional: translation },
  set_primary_pdf: { action: 'set-primary', required: roleChange, optional: [] },
  attach_version_pdf: { action: 'attach-version', required: ['sourcePath'], optional: ['importMode', ...metadata] },
  update_version_pdf: { action: 'update-version', required: ['attachmentId'], optional: metadata },
  remove_version_pdf: { action: 'remove', required: ['attachmentId'], optional: ['deleteFile'], kind: 'version-pdf' },
  attach_supplementary_pdf: { action: 'attach-supplementary', required: ['sourcePath'], optional: ['importMode', ...metadata] },
  remove_supplementary_pdf: { action: 'remove', required: ['attachmentId'], optional: ['deleteFile'], kind: 'supplementary-pdf' },
  update_translated_pdf: { action: 'update-translation', required: ['attachmentId'], optional: translation },
  replace_translated_pdf: { action: 'replace-translation', required: ['attachmentId', 'sourcePath'], optional: ['importMode', ...translation] },
};
const attachTranslation = { action: 'attach-translation', required: ['sourcePath'], optional: ['importMode', ...translation] };
const removeTranslation = { ...operations.remove_original_pdf, kind: 'translated-pdf' };
const actions = new Map([...Object.values(operations), attachTranslation].map(op => [op.action, op]));

/**
 * CLI-friendly action aliases mapped to canonical `preview_attachment_change` action names.
 * MCP `inputSchema` enum remains canonical so MCP clients are unaffected.
 *
 * @type {Readonly<Record<string, string>>}
 */
const ATTACHMENT_ACTION_ALIASES = Object.freeze({
  'attach-translated': 'attach-translation',
  'replace-translated': 'replace-translation',
  'update-translated': 'update-translation',
  'remove-translated': 'remove',
  'remove-original': 'remove',
  'remove-version': 'remove',
  'remove-supplementary': 'remove',
  'swap-roles': 'swap',
  'demote-original': 'demote',
});

/**
 * Normalize an attachment preview action alias to its canonical action string.
 * Returns the canonical string when aliased, otherwise returns the original value.
 *
 * @param {unknown} action
 * @returns {unknown}
 */
function normalizeAttachmentPreviewAction(action) {
  if (typeof action !== 'string') return action;
  const trimmed = action.trim();
  if (!trimmed) return action;
  const lower = trimmed.toLowerCase();
  return Object.prototype.hasOwnProperty.call(ATTACHMENT_ACTION_ALIASES, lower)
    ? ATTACHMENT_ACTION_ALIASES[lower]
    : action;
}

/** @param {string} name */
function methodName(name) {
  return name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

/** @param {Operation} op */
function operationFields(op) {
  return ['paperId', ...op.required, ...op.optional, 'rebuild'];
}

/** @param {any} annotations */
function definitions({ read, write, destructive, allow }) {
  const domain = 'pdfAttachments';
  const previewFields = Object.fromEntries(Object.entries(fields).map(([key, schema]) => {
    const { default: ignored, ...property } = /** @type {any} */ (schema);
    return [key, property];
  }));
  return [
    {
      name: 'preview_attachment_change', domain, conditional: false, method: 'previewAttachmentChange', annotations: read,
      description: 'Preview one PDF change without writing. Use the matching write tool fields, omitting confirmation tokens. Check blockedReasons, affected files, locators and jobs before confirming.',
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['paperId', 'action'],
        properties: { ...previewFields, action: { type: 'string', enum: [...actions.keys()] } },
      },
    },
    {
      name: 'inspect_pdf_identity', domain, conditional: false, method: 'inspectPdfIdentity', annotations: read,
      description: 'Compare local PDF evidence with metadata for paperId or 1–500 paperIds. No downloads or changes.',
      inputSchema: {
        type: 'object', additionalProperties: false, oneOf: [{ required: ['paperId'] }, { required: ['paperIds'] }],
        properties: {
          paperId: text, paperIds: { type: 'array', items: text, minItems: 1, maxItems: 500 },
          depth: { type: 'string', enum: ['quick', 'deep'], default: 'quick' },
          cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
    ...Object.entries(operations).map(([name, op]) => ({
      name, domain, conditional: false, method: methodName(name),
      annotations: ['remove', 'replace', 'replace-translation'].includes(op.action) ? destructive : write,
      description: name.replaceAll('_', ' ') + ' on the same paper. First call preview_attachment_change with action "' + op.action
        + '" and identical options. Confirm the specific attachments, then read back get_paper_details.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        required: ['paperId', ...op.required, ...Object.keys(confirmation)],
        properties: {
          ...Object.fromEntries(operationFields(op).map(key => [key, fields[/** @type {keyof typeof fields} */ (key)]])),
          ...confirmation, allowWhileAppRunning: allow,
        },
      },
    })),
  ];
}

/** @param {Record<string, any>} args */
function usesPreview(args) {
  return ['requestId', 'previewVersion', 'rebuild', 'importMode'].some(key => Object.hasOwn(args, key));
}

/** @param {string} name @param {Record<string, any>} args */
function validate(name, args) {
  const preview = name === 'preview_attachment_change';
  const translated = name === 'attach_translated_pdf' || name === 'remove_translated_pdf';
  const lifecycle = translated && args.previewVersion !== undefined;
  const op = preview ? actions.get(args.action) : operations[name];
  const identity = name === 'inspect_pdf_identity';
  if (!op && !identity && !lifecycle) return [];
  /** @type {{path:string, keyword:string, message:string}[]} */
  const issues = [];
  /** @param {string} key @param {string} message */
  function issue(key, message) {
    issues.push({ path: key, keyword: 'constraint', message });
  }
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && !value.trim() && !metadata.includes(key)) issue(key, key + ' cannot be blank');
  }
  if (identity) {
    if (typeof args.paperId === 'string' && args.paperId.length > 256) issue('paperId', 'Paper ID exceeds 256 characters');
    if (('paperId' in args) === ('paperIds' in args)) issue('paperIds', 'Specify exactly one of paperId and paperIds');
    const ids = args.paperIds;
    if (Array.isArray(ids) && (!ids.length || ids.length > 500 || ids.some(id => !canonicalPaperId(id) || id.length > 256))) {
      issue('paperIds', 'Supply 1–500 valid paper IDs');
    }
  }
  if (lifecycle) {
    const translationOp = name === 'attach_translated_pdf' ? attachTranslation : removeTranslation;
    for (const key of [...translationOp.required, ...Object.keys(confirmation)]) {
      if (!(key in args)) issue(key, key + ' is required to commit a preview');
    }
  }
  if (!op) return issues;
  if (preview) {
    for (const key of op.required) if (!(key in args)) issue(key, key + ' is required for ' + op.action);
    for (const key of Object.keys(args)) {
      if (key !== 'action' && !operationFields(op).includes(key)) issue(key, key + ' is incompatible with ' + op.action);
    }
  }
  if (op.action === 'replace' && args.oldDisposition !== 'translated' && translation.some(key => key in args)) {
    issue('language', 'Choose translated to set language or variant');
  }
  if (op.action.startsWith('update-') && !op.optional.some(key => key in args)) issue('attachmentId', 'Specify at least one change');
  return issues;
}

/** @param {any} store @param {any} appPaths @param {any} request */
function contextFor(store, appPaths, request) {
  // The desktop store also recognizes sibling directories. Match the preview's exact-file grant.
  const pathPolicy = createPathPolicy({
    appPaths,
    store: {
      loadSettings: () => store.loadSettings(),
      isKnownAttachmentLocation: (/** @type {string} */ file) => store.findAttachmentsByStoredPath(file).length > 0,
    },
  });
  for (const candidate of [request.sourcePath, request.newPath]) {
    if (candidate !== undefined && (!path.isAbsolute(candidate) || !pathPolicy.isPdfPathAllowed(candidate))) {
      throw Object.assign(new Error('Select the PDF again in PaperQuay or use an authorized PDF directory.'), { code: 'PATH_NOT_AUTHORIZED' });
    }
  }
  return { store, appPaths, pathPolicy };
}

/** @param {any} service @param {any} request @param {Function} run */
async function withReadOnlyStore(service, request, run) {
  const db = service.getLibraryDb();
  if (!db) throw new Error('Library database unavailable');
  try {
    const store = {
      getDatabase: () => db,
      getPaper: (/** @type {string} */ id) => getPaperFromDb(db, id),
      loadSettings: () => loadLibrarySettingsFromDb(db),
      findAttachmentsByStoredPath: (/** @type {string} */ file) => findAttachmentsByStoredPathInDb(db, file),
    };
    return await run(contextFor(store, service.appPaths, request), request);
  } finally {
    db.close();
  }
}

/** @param {Operation} op @param {Record<string, any>} args */
function requestFor(op, args) {
  const { allowWhileAppRunning, ...request } = args;
  request.paperId = canonicalPaperId(args.paperId);
  request.action = op.action;
  request.rebuild ??= false;
  if (op.optional.includes('importMode')) request.importMode ??= 'copy';
  if (op.action === 'replace') request.oldDisposition ??= 'detach';
  if (op.action === 'remove') request.deleteFile ??= false;
  return request;
}

/** @param {any} service @param {Record<string, any>} args */
async function previewAttachmentChange(service, args) {
  const op = actions.get(args.action);
  if (!op) throw new Error('Unknown attachment action');
  return withReadOnlyStore(service, requestFor(op, args), require('../../backend/pdfAttachmentLifecycle.cjs').previewAttachmentChange);
}

/** @param {any} service @param {Record<string, any>} args */
async function inspectPdfIdentity(service, args) {
  const { paperId, paperIds, ...options } = args;
  const request = { ...options, paperIds: (paperIds ?? [paperId]).map(canonicalPaperId) };
  return withReadOnlyStore(service, request, require('../../backend/pdfQuality.cjs').inspectPdfIdentity);
}

/** @param {any} service @param {Operation} op @param {Record<string, any>} args */
async function commit(service, op, args) {
  const request = requestFor(op, args);
  const store = service.getLibraryStore();
  if (op.kind) {
    // A completed removal may be replayed after the binding has gone.
    const current = store.getPaper(request.paperId)?.attachments.find((/** @type {any} */ item) => item.id === request.attachmentId);
    if (current && current.kind !== op.kind) {
      throw Object.assign(new Error('Attachment role changed. Refresh get_paper_details and preview again.'), { code: 'ATTACHMENT_ROLE_CONFLICT' });
    }
  }
  const context = contextFor(store, service.appPaths, request);
  context.dispatchRebuild = (rebuildRequest) => dispatchRebuild({
    ...rebuildRequest,
    runner: service.pdfRebuildRunner,
  });
  return require('../../backend/pdfAttachmentLifecycle.cjs').commitAttachmentChange(context, request);
}

module.exports = {
  ATTACHMENT_ACTION_ALIASES, normalizeAttachmentPreviewAction,
  definitions, validate, usesPreview, previewAttachmentChange, inspectPdfIdentity, contextFor, confirmation,
  commit, attachTranslation, removeTranslation,
  ...Object.fromEntries(Object.entries(operations).map(([name, op]) => [
    methodName(name), async (/** @type {any} */ service, /** @type {any} */ args) => commit(service, op, args),
  ])),
};
