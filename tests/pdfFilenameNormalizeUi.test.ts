import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  PdfAssetNameOperation,
  PdfAssetOperationSummary,
} from '../src/types/library.ts';

import {
  PDF_NAMING_MAX_REGEX_RULES,
  addRegexRule,
  applyPdfNamingPreset,
  buildPdfNamingSettingsPatch,
  buildPdfNamingSyncScope,
  computeSelectAllState,
  createDefaultPdfNamingConfig,
  createRegexRule,
  filterPlanOperations,
  findInterruptedOperation,
  findLatestUndoableOperation,
  getDefaultSelectedAttachmentIds,
  getRenameableAttachmentIds,
  getRenameItemStateDisplay,
  insertPlaceholderAtSelection,
  isRenameableOperation,
  isRollbackResult,
  moveRegexRule,
  normalizeRegexFlagsText,
  pdfNamingConfigSignature,
  removeRegexRule,
  resolveEffectivePdfNamingConfig,
  resolvePdfNamingSyncPolicy,
  shouldRunPdfNamingSync,
  shouldTriggerPdfNamingSyncForMetadataRequest,
  summarizePlanOperations,
  updatePdfNamingConfig,
  updateRegexRule,
  validatePdfNamingConfigLocally,
} from '../src/features/literature/pdfFilenameNormalizeUi.ts';

function makeRule(overrides = {}) {
  return createRegexRule({
    id: 'rule-test',
    name: 'Test rule',
    scope: 'title',
    applyTo: 'both',
    pattern: 'foo',
    flags: 'g',
    replacement: '',
    ...overrides,
  });
}

function makeOperation(
  overrides: Partial<PdfAssetNameOperation> = {},
): PdfAssetNameOperation {
  return {
    paperId: 'paper-1',
    paperTitle: 'Paper 1',
    attachmentId: 'att-1',
    role: 'original',
    language: null as string | null,
    currentPath: 'C:\\lib\\messy.pdf',
    currentFileName: 'messy.pdf',
    proposedPath: 'C:\\lib\\2026_Zhang_Title.pdf',
    proposedFileName: '2026_Zhang_Title.pdf',
    contentHash: null,
    action: 'rename-preview',
    executionStatus: 'rename' as PdfAssetNameOperation['executionStatus'],
    ownership: true,
    ...overrides,
  };
}

function makeOperationSummary(
  overrides: Partial<PdfAssetOperationSummary> = {},
): PdfAssetOperationSummary {
  return {
    operationId: 'op_1',
    status: 'completed' as const,
    createdAt: 1000,
    updatedAt: 1000,
    plannedCount: 2,
    renamedCount: 2,
    failedCount: 0,
    hasPendingTempFiles: false,
    ...overrides,
  };
}

test('default config and preset application mirror backend defaults and preserve non-preset fields', () => {
  const defaults = createDefaultPdfNamingConfig();
  assert.equal(defaults.preset, 'clean-academic');
  assert.equal(defaults.originalTemplate, '{year}_{authorLast}_{title}');
  assert.equal(defaults.translatedTemplate, '{originalStem}_{language}');
  assert.equal(defaults.stableIdSuffixPolicy, 'on-conflict');
  assert.equal(defaults.maxLength, 120);
  assert.equal(defaults.builtinNoiseCleanup, true);
  assert.equal(defaults.syncOnMetadataUpdate, 'prompt');
  assert.equal(defaults.syncOnTranslatedLanguageUpdate, 'prompt');

  const custom: any = {
    ...defaults,
    preferChineseTitleForTranslated: true,
    titleCase: 'lower',
    regexRules: [makeRule()],
    syncOnMetadataUpdate: 'auto',
    syncOnTranslatedLanguageUpdate: 'off',
  };
  const legacy = applyPdfNamingPreset(custom, 'legacy-stable-hash');
  assert.equal(legacy.preset, 'legacy-stable-hash');
  assert.equal(legacy.originalTemplate, '{author}_{year}_{title}');
  assert.equal(legacy.translatedTemplate, '{author}_{year}_{title}');
  assert.equal(legacy.stableIdSuffixPolicy, 'always');
  assert.equal(legacy.authorStyle, 'first-full');
  assert.equal(legacy.separator, '_');
  assert.equal(legacy.maxLength, 100);
  assert.equal(legacy.builtinNoiseCleanup, false);
  // Regex rules, sync policies, title preference, and title case are preserved.
  assert.equal(legacy.regexRules.length, 1);
  assert.equal(legacy.syncOnMetadataUpdate, 'auto');
  assert.equal(legacy.syncOnTranslatedLanguageUpdate, 'off');
  assert.equal(legacy.preferChineseTitleForTranslated, true);
  assert.equal(legacy.titleCase, 'lower');

  const citation = applyPdfNamingPreset(defaults, 'citation-key');
  assert.equal(citation.originalTemplate, '{citationKey}');
  assert.equal(citation.translatedTemplate, '{originalStem}_{language}');
  assert.equal(citation.maxLength, 100);

  const asCustom = applyPdfNamingPreset(citation, 'custom');
  assert.equal(asCustom.preset, 'custom');
  assert.equal(asCustom.originalTemplate, '{citationKey}');

  const patch = buildPdfNamingSettingsPatch(legacy);
  assert.equal(patch.fileNamingRule, legacy.originalTemplate);
  assert.equal(patch.pdfNamingConfig, legacy);
});

test('resolveEffectivePdfNamingConfig handles defaults, legacy fileNamingRule, and malformed stored fields', () => {
  const bare = resolveEffectivePdfNamingConfig(null);
  assert.equal(bare.preset, 'clean-academic');
  assert.equal(bare.maxLength, 120);

  const legacyDefault = resolveEffectivePdfNamingConfig({ fileNamingRule: '{author}_{year}_{title}' });
  assert.equal(legacyDefault.preset, 'clean-academic');
  assert.equal(legacyDefault.originalTemplate, '{year}_{authorLast}_{title}');

  const legacyCustom = resolveEffectivePdfNamingConfig({ fileNamingRule: '{citationKey}_{year}' });
  assert.equal(legacyCustom.preset, 'custom');
  assert.equal(legacyCustom.originalTemplate, '{citationKey}_{year}');

  const stored = resolveEffectivePdfNamingConfig({
    fileNamingRule: '{old}',
    pdfNamingConfig: {
      ...createDefaultPdfNamingConfig(),
      preset: 'custom',
      originalTemplate: '{title}_{year}',
      translatedTemplate: '{originalStem}_{language}',
      maxLength: 999,
      regexRules: [makeRule({ flags: 'ig' })],
    },
  });
  assert.equal(stored.preset, 'custom');
  assert.equal(stored.originalTemplate, '{title}_{year}');
  assert.equal(stored.maxLength, 180);
  assert.equal(stored.regexRules[0].flags, 'gi');
  // Legacy field must not override an explicit template.
  assert.equal(stored.originalTemplate, '{title}_{year}');
});

test('updatePdfNamingConfig switches manual preset-owned edits to custom while keeping non-preset edits', () => {
  const base = createDefaultPdfNamingConfig();
  const editedTemplate = updatePdfNamingConfig(base, { originalTemplate: '{title}_{year}' });
  assert.equal(editedTemplate.preset, 'custom');
  assert.equal(editedTemplate.originalTemplate, '{title}_{year}');

  const editedSync = updatePdfNamingConfig(base, {
    syncOnMetadataUpdate: 'auto',
    syncOnTranslatedLanguageUpdate: 'off',
  });
  assert.equal(editedSync.preset, 'clean-academic');
  assert.equal(editedSync.syncOnMetadataUpdate, 'auto');
  assert.equal(editedSync.syncOnTranslatedLanguageUpdate, 'off');

  const editedRegex = updatePdfNamingConfig(base, { regexRules: [makeRule()] });
  assert.equal(editedRegex.preset, 'clean-academic');
  assert.equal(editedRegex.regexRules.length, 1);

  const presetSetExplicitly = updatePdfNamingConfig(base, {
    preset: 'clean-academic',
    maxLength: 140,
  });
  assert.equal(presetSetExplicitly.preset, 'clean-academic');
  assert.equal(presetSetExplicitly.maxLength, 140);
});

test('insertPlaceholderAtSelection inserts at cursor, replaces selection, and appends by default', () => {
  assert.deepEqual(
    insertPlaceholderAtSelection('', '{year}', 0, 0),
    { value: '{year}', selectionStart: 6, selectionEnd: 6 },
  );
  assert.deepEqual(
    insertPlaceholderAtSelection('{year}_', 'authorLast', 7, 7),
    { value: '{year}_{authorLast}', selectionStart: 19, selectionEnd: 19 },
  );
  assert.deepEqual(
    insertPlaceholderAtSelection('{year}_{title}', '{authorLast}', 7, 14),
    { value: '{year}_{authorLast}', selectionStart: 19, selectionEnd: 19 },
  );
  assert.deepEqual(
    insertPlaceholderAtSelection('{year}_', 'title'),
    { value: '{year}_{title}', selectionStart: 14, selectionEnd: 14 },
  );
  assert.deepEqual(
    insertPlaceholderAtSelection('{year}_', 'title', 999, 999),
    { value: '{year}_{title}', selectionStart: 14, selectionEnd: 14 },
  );
});

test('local config validation catches template, placeholder, formatting, and regex errors', () => {
  const valid = createDefaultPdfNamingConfig();
  assert.deepEqual(validatePdfNamingConfigLocally(valid), []);

  const missingBrace = validatePdfNamingConfigLocally({
    ...valid,
    originalTemplate: '{year_{title}',
  });
  assert.ok(missingBrace.some((error) => error.field === 'originalTemplate'));

  const emptyTemplate = validatePdfNamingConfigLocally({
    ...valid,
    translatedTemplate: '   ',
  });
  assert.ok(emptyTemplate.some((error) => error.field === 'translatedTemplate'));

  const unknownPlaceholder = validatePdfNamingConfigLocally({
    ...valid,
    originalTemplate: '{year}_{unknown}',
  });
  assert.ok(unknownPlaceholder.some((error) => error.field === 'originalTemplate'));

  const originalStemInOriginal = validatePdfNamingConfigLocally({
    ...valid,
    originalTemplate: '{originalStem}_{title}',
  });
  assert.ok(originalStemInOriginal.some((error) => error.field === 'originalTemplate'));

  const originalStemInTranslated = validatePdfNamingConfigLocally({
    ...valid,
    translatedTemplate: '{originalStem}_{language}_{variant}',
  });
  assert.deepEqual(originalStemInTranslated, []);

  const pathSeparator = validatePdfNamingConfigLocally({
    ...valid,
    originalTemplate: '{year}/{title}',
  });
  assert.ok(pathSeparator.some((error) => error.field === 'originalTemplate'));

  const badFormat = validatePdfNamingConfigLocally({
    ...valid,
    maxLength: 20,
    separator: ':' as any,
  });
  assert.ok(badFormat.some((error) => error.field === 'maxLength'));
  assert.ok(badFormat.some((error) => error.field === 'separator'));

  const badFlags = validatePdfNamingConfigLocally({
    ...valid,
    regexRules: [makeRule({ flags: 'gy' })],
  });
  assert.ok(badFlags.some((error) => error.ruleId === 'rule-test' && /g、i、u|g, i, and u/.test(error.messageEn + error.messageZh)));

  const badSyntax = validatePdfNamingConfigLocally({
    ...valid,
    regexRules: [makeRule({ pattern: '[' })],
  });
  assert.ok(badSyntax.some((error) => error.ruleId === 'rule-test' && /invalid regex syntax/i.test(error.messageEn)));

  const unsafePattern = validatePdfNamingConfigLocally({
    ...valid,
    regexRules: [makeRule({ pattern: '(a+)+$' })],
  });
  assert.ok(unsafePattern.some((error) => error.ruleId === 'rule-test'));

  const emptyPattern = validatePdfNamingConfigLocally({
    ...valid,
    regexRules: [makeRule({ pattern: '' })],
  });
  assert.ok(emptyPattern.some((error) => error.ruleId === 'rule-test'));

  const longReplacement = validatePdfNamingConfigLocally({
    ...valid,
    regexRules: [makeRule({ replacement: 'x'.repeat(101) })],
  });
  assert.ok(longReplacement.some((error) => error.ruleId === 'rule-test'));

  const tooManyRules = validatePdfNamingConfigLocally({
    ...valid,
    regexRules: Array.from({ length: PDF_NAMING_MAX_REGEX_RULES + 1 }, (_, index) => makeRule({
      id: `r${index}`,
      pattern: '\\s+',
    })),
  });
  assert.ok(tooManyRules.some((error) => error.field === 'regexRules'));
});

test('regex rule CRUD and reordering helpers are immutable, bounded, and capped at 30', () => {
  const base = createDefaultPdfNamingConfig();
  const first = createRegexRule({ name: 'First', pattern: '\\s+', flags: 'g', replacement: ' ' });
  const firstWithId = { ...first, id: 'rule-first', flags: 'gi' };
  const second = makeRule({ id: 'rule-second', name: 'Second', pattern: 'foo' });
  const third = makeRule({ id: 'rule-third', name: 'Third', pattern: 'bar' });

  const withOne = addRegexRule(base, firstWithId);
  assert.equal(withOne.regexRules.length, 1);
  assert.equal(base.regexRules.length, 0);
  assert.notEqual(withOne, base);

  const withThree = addRegexRule(addRegexRule(withOne, second), third);
  assert.deepEqual(withThree.regexRules.map((rule) => rule.id), ['rule-first', 'rule-second', 'rule-third']);

  const updated = updateRegexRule(withThree, 'rule-second', { pattern: 'baz', enabled: false });
  assert.equal(updated.regexRules[1].pattern, 'baz');
  assert.equal(updated.regexRules[1].enabled, false);
  assert.equal(updated.regexRules[1].name, 'Second');
  assert.equal(updateRegexRule(withThree, 'missing', { pattern: 'x' }), withThree);

  const movedDown = moveRegexRule(updated, 'rule-first', 1);
  assert.deepEqual(movedDown.regexRules.map((rule) => rule.id), ['rule-second', 'rule-first', 'rule-third']);
  const movedUp = moveRegexRule(updated, 'rule-third', -1);
  assert.deepEqual(movedUp.regexRules.map((rule) => rule.id), ['rule-first', 'rule-third', 'rule-second']);
  assert.equal(moveRegexRule(updated, 'rule-first', -1), updated);
  assert.equal(moveRegexRule(updated, 'rule-third', 1), updated);
  assert.equal(moveRegexRule(updated, 'missing', 1), updated);

  const removed = removeRegexRule(updated, 'rule-second');
  assert.deepEqual(removed.regexRules.map((rule) => rule.id), ['rule-first', 'rule-third']);
  assert.equal(removeRegexRule(updated, 'missing'), updated);

  let capped = createDefaultPdfNamingConfig();
  for (let index = 0; index < PDF_NAMING_MAX_REGEX_RULES + 3; index += 1) {
    capped = addRegexRule(capped, makeRule({ id: `rule-${index}`, pattern: '\\s+' }));
  }
  assert.equal(capped.regexRules.length, PDF_NAMING_MAX_REGEX_RULES);
  const extra = makeRule({ id: 'rule-extra', pattern: '\\s+' });
  assert.equal(addRegexRule(capped, extra), capped);

  const generated = createRegexRule();
  assert.ok(generated.id.length > 0);
  assert.equal(generated.enabled, true);
  assert.equal(generated.scope, 'title');
  assert.equal(generated.applyTo, 'both');
  assert.equal(generated.flags, 'g');
  assert.equal(normalizeRegexFlagsText('uig'), 'giu');
  assert.equal(normalizeRegexFlagsText('ggx'), 'g');
  assert.equal(normalizeRegexFlagsText(''), '');
});

test('plan filtering, default selection, select-all state, and summaries work across execution statuses', () => {
  const operations = [
    makeOperation({ attachmentId: 'orig-rename', role: 'original', executionStatus: 'rename' }),
    makeOperation({ attachmentId: 'trans-rename', role: 'translated', language: 'zh-CN', executionStatus: 'rename' }),
    makeOperation({ attachmentId: 'unchanged', role: 'original', executionStatus: 'unchanged', action: 'unchanged' }),
    makeOperation({ attachmentId: 'external', role: 'original', executionStatus: 'skipped-external', action: 'rename-preview' }),
    makeOperation({ attachmentId: 'missing', role: 'original', executionStatus: 'skipped-missing' }),
    makeOperation({ attachmentId: 'blocked', role: 'translated', executionStatus: 'blocked-active-job' }),
    makeOperation({ attachmentId: 'shared', role: 'original', executionStatus: 'skipped-shared' }),
    makeOperation({ attachmentId: 'unauth', role: 'translated', executionStatus: 'skipped-unauthorized' }),
    makeOperation({ attachmentId: 'legacy-rename', role: 'original', executionStatus: undefined, action: 'rename-preview' }),
  ];
  assert.equal(isRenameableOperation(operations[0]), true);
  assert.equal(isRenameableOperation(operations[2]), false);
  assert.equal(isRenameableOperation(operations[8]), true);

  assert.equal(filterPlanOperations(operations, 'all').length, operations.length);
  assert.deepEqual(
    filterPlanOperations(operations, 'renameable').map((op) => op.attachmentId),
    ['orig-rename', 'trans-rename', 'legacy-rename'],
  );
  assert.deepEqual(
    filterPlanOperations(operations, 'original').map((op) => op.attachmentId),
    ['orig-rename', 'legacy-rename'],
  );
  assert.deepEqual(
    filterPlanOperations(operations, 'translated').map((op) => op.attachmentId),
    ['trans-rename'],
  );
  assert.deepEqual(
    filterPlanOperations(operations, 'skipped').map((op) => op.attachmentId),
    ['external', 'missing', 'blocked', 'shared', 'unauth'],
  );

  assert.deepEqual(
    getDefaultSelectedAttachmentIds(operations),
    ['orig-rename', 'trans-rename', 'legacy-rename'],
  );
  assert.deepEqual(
    getRenameableAttachmentIds({ operations } as any),
    ['orig-rename', 'trans-rename', 'legacy-rename'],
  );
  assert.deepEqual(getRenameableAttachmentIds(null), []);

  const selected = new Set(['orig-rename']);
  assert.equal(computeSelectAllState(operations, selected), 'partial');
  selected.add('trans-rename');
  selected.add('legacy-rename');
  assert.equal(computeSelectAllState(operations, selected), 'all');
  assert.equal(computeSelectAllState(operations, new Set()), 'none');
  assert.equal(
    computeSelectAllState([operations[2], operations[3]], new Set()),
    'none',
  );

  assert.deepEqual(summarizePlanOperations(operations), {
    total: 9,
    renameable: 3,
    renameableOriginal: 2,
    renameableTranslated: 1,
    unchanged: 1,
    external: 1,
    unauthorized: 1,
    missing: 1,
    blocked: 1,
    shared: 1,
  });
});

test('operation summary helpers find interrupted and latest undoable batches', () => {
  const operations = [
    makeOperationSummary({ operationId: 'op-old', updatedAt: 1000, renamedCount: 1 }),
    makeOperationSummary({ operationId: 'op-new', updatedAt: 3000, status: 'partial', renamedCount: 2 }),
    makeOperationSummary({ operationId: 'op-failed', updatedAt: 4000, status: 'failed', renamedCount: 0 }),
    makeOperationSummary({ operationId: 'op-done-zero', updatedAt: 5000, renamedCount: 0 }),
  ];
  assert.equal(findInterruptedOperation(operations), null);
  assert.equal(
    findInterruptedOperation([
      ...operations,
      makeOperationSummary({ operationId: 'op-running', status: 'running', hasPendingTempFiles: true }),
    ])?.operationId,
    'op-running',
  );
  assert.equal(
    findInterruptedOperation([
      makeOperationSummary({ operationId: 'op-temp', status: 'failed', hasPendingTempFiles: true }),
    ])?.operationId,
    'op-temp',
  );
  assert.equal(findLatestUndoableOperation(operations)?.operationId, 'op-new');
  assert.equal(
    findLatestUndoableOperation([
      ...operations,
      makeOperationSummary({ operationId: 'op-pending-temp', status: 'completed', renamedCount: 3, hasPendingTempFiles: true, updatedAt: 9999 }),
    ])?.operationId,
    'op-new',
  );
  assert.equal(findLatestUndoableOperation([]), null);
});

test('sync policy, scope, metadata trigger, and result helpers behave deterministically', () => {
  const defaults = createDefaultPdfNamingConfig();
  assert.equal(resolvePdfNamingSyncPolicy(null, 'metadata'), 'prompt');
  assert.equal(resolvePdfNamingSyncPolicy(undefined, 'translatedLanguage'), 'prompt');
  assert.equal(resolvePdfNamingSyncPolicy({ ...defaults, syncOnMetadataUpdate: 'auto' }, 'metadata'), 'auto');
  assert.equal(resolvePdfNamingSyncPolicy({ ...defaults, syncOnTranslatedLanguageUpdate: 'off' }, 'translatedLanguage'), 'off');
  assert.equal(resolvePdfNamingSyncPolicy({ ...defaults, syncOnMetadataUpdate: 'bogus' as any }, 'metadata'), 'prompt');

  assert.equal(shouldRunPdfNamingSync('off', false), false);
  assert.equal(shouldRunPdfNamingSync('prompt', false), true);
  assert.equal(shouldRunPdfNamingSync('auto', false), true);
  assert.equal(shouldRunPdfNamingSync('auto', true), false);

  assert.deepEqual(buildPdfNamingSyncScope(['p1', 'p1', ' p2 ', ''], 'metadata'), {
    paperIds: ['p1', 'p2'],
  });
  assert.deepEqual(buildPdfNamingSyncScope(['p1'], 'translatedLanguage'), {
    paperIds: ['p1'],
    roles: ['translated'],
  });

  assert.equal(shouldTriggerPdfNamingSyncForMetadataRequest({ paperId: 'p1', title: 'New' }), true);
  assert.equal(shouldTriggerPdfNamingSyncForMetadataRequest({ paperId: 'p1', doi: '10.1/x' }), true);
  assert.equal(shouldTriggerPdfNamingSyncForMetadataRequest({ paperId: 'p1', language: 'zh-CN' }), true);
  assert.equal(shouldTriggerPdfNamingSyncForMetadataRequest({ paperId: 'p1', isFavorite: true }), false);
  assert.equal(shouldTriggerPdfNamingSyncForMetadataRequest({ paperId: 'p1' }), false);
  assert.equal(shouldTriggerPdfNamingSyncForMetadataRequest(null), false);

  assert.equal(isRollbackResult({ rolledBackCount: 1 } as any), true);
  assert.equal(isRollbackResult({ renamedCount: 1 } as any), false);

  const renamed = getRenameItemStateDisplay('renamed');
  assert.equal(renamed.labelEn, 'Renamed');
  const locked = getRenameItemStateDisplay('failed-locked');
  assert.equal(locked.tone, 'danger');
  assert.equal(locked.labelEn, 'File locked');
  const conflict = getRenameItemStateDisplay('rollback-conflict');
  assert.equal(conflict.tone, 'danger');

  assert.equal(
    pdfNamingConfigSignature({ ...defaults, regexRules: [makeRule()] }),
    pdfNamingConfigSignature({ ...defaults, regexRules: [makeRule()] }),
  );
  assert.notEqual(
    pdfNamingConfigSignature(defaults),
    pdfNamingConfigSignature({ ...defaults, maxLength: 121 }),
  );
});
