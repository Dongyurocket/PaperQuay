'use strict';

const { ALL_OPERATION_SPECS, bindDomainOperations } = require('../../core/operations/index.cjs');

const { createOperationError } = require('../../core/operationCatalog.cjs');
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

const ZOTERO_LIST_RELATED_NOTES_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'zotero_list_related_notes').inputSchema;

const { operationDefinitions: ZOTERO_OPERATION_DEFINITIONS, toolDefinitions: ZOTERO_TOOL_DEFINITIONS } = bindDomainOperations('zotero', {
  "zotero_list_related_notes": (ctx, input) => zoteroListRelatedNotes(ctx.service, /** @type {Record<string, any>} */ (input || {})),
});

module.exports = {
  ZOTERO_LIST_RELATED_NOTES_SCHEMA,
  ZOTERO_OPERATION_DEFINITIONS,
  ZOTERO_TOOL_DEFINITIONS,
  zoteroListRelatedNotes,
};
