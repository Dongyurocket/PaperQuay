'use strict';

const { createOperationError, defineOperation } = require('../../core/operationCatalog.cjs');
const { boundedInt, cleanString } = require('./shared.cjs');

/**
 * @param {any} service
 * @param {{ dataDir?: string; itemKey?: string; includeContent?: boolean; maxContentChars?: number }} [options]
 */
async function zoteroListRelatedNotes(service, {
  dataDir = '',
  itemKey = '',
  includeContent = true,
  maxContentChars = 20000,
} = {}) {
  const cleanItemKey = cleanString(itemKey);
  if (!cleanItemKey) {
    throw createOperationError('INVALID_ARGUMENT', 'itemKey is required');
  }
  const safeMaxChars = boundedInt(maxContentChars, 20000, 100, 100000);
  const zoteroLocal = require('../../backend/zoteroLocal.cjs');
  const listNotesFn = typeof service?.zotero?.listRelatedNotes === 'function'
    ? service.zotero.listRelatedNotes
    : zoteroLocal.listRelatedNotes;

  const forbiddenWritableRoots = [cleanString(service?.appPaths?.dataDir)].filter(Boolean);
  const rawNotes = await listNotesFn({
    dataDir: cleanString(dataDir),
    itemKey: cleanItemKey,
    forbiddenWritableRoots,
  });

  const notes = (Array.isArray(rawNotes) ? rawNotes : []).map((/** @type {any} */ note) => {
    const rawContent = typeof note?.content === 'string' ? note.content : '';
    const truncated = includeContent !== false && rawContent.length > safeMaxChars;
    const content = includeContent === false
      ? undefined
      : (truncated ? `${rawContent.slice(0, safeMaxChars)}...` : rawContent);
    return {
      id: cleanString(note?.id),
      parentItemKey: cleanString(note?.parentItemKey) || cleanItemKey,
      title: cleanString(note?.title) || 'Zotero note',
      kind: cleanString(note?.kind) || 'zotero-note',
      contentFormat: cleanString(note?.contentFormat) || 'html',
      sourceLabel: cleanString(note?.sourceLabel) || 'Zotero note',
      filePath: cleanString(note?.filePath) || null,
      contentLength: rawContent.length,
      ...(includeContent !== false ? { content, truncated } : {}),
    };
  });

  const resolvedDataDir = cleanString(dataDir)
    || (typeof service?.zotero?.detectLocalZoteroDataDir === 'function'
      ? await service.zotero.detectLocalZoteroDataDir()
      : await zoteroLocal.detectLocalZoteroDataDir());

  return {
    itemKey: cleanItemKey,
    dataDir: resolvedDataDir || null,
    notes,
    total: notes.length,
  };
}

const ZOTERO_LIST_RELATED_NOTES_SCHEMA = {
  type: 'object',
  required: ['itemKey'],
  properties: {
    itemKey: {
      type: 'string',
      description: 'Zotero item key whose related notes and Markdown/text attachment notes should be retrieved.',
    },
    dataDir: {
      type: 'string',
      description: 'Optional custom local Zotero data directory. Omit to auto-detect.',
    },
    includeContent: {
      type: 'boolean',
      default: true,
      description: 'Include note body content in the response (default true).',
    },
    maxContentChars: {
      type: 'integer',
      minimum: 100,
      maximum: 100000,
      default: 20000,
      description: 'Maximum characters per note body before truncation (default 20000).',
    },
  },
};

const ZOTERO_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'zotero.notes',
    domain: 'zotero',
    readOnly: true,
    writeClass: 'read',
    inputSchema: ZOTERO_LIST_RELATED_NOTES_SCHEMA,
    mcpMeta: {
      name: 'zotero_list_related_notes',
      description:
        'List Zotero child notes and linked Markdown/text attachment notes associated with a local Zotero item key (read-only).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['zotero', 'notes'],
      summary: 'List local Zotero notes associated with an item key',
      positionals: [{ name: 'itemKey', description: 'Zotero item key', required: true }],
      supportsJsonl: false,
    },
    handler: (ctx, input) => zoteroListRelatedNotes(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
]);

const ZOTERO_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'zotero_list_related_notes',
    domain: 'zotero',
    method: 'zoteroListRelatedNotes',
    writeClass: 'read',
    annotations: ZOTERO_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: ZOTERO_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: ZOTERO_LIST_RELATED_NOTES_SCHEMA,
  },
]);

module.exports = {
  ZOTERO_LIST_RELATED_NOTES_SCHEMA,
  ZOTERO_OPERATION_DEFINITIONS,
  ZOTERO_TOOL_DEFINITIONS,
  zoteroListRelatedNotes,
};
