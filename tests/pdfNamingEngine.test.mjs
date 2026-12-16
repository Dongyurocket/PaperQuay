import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
  PDF_NAMING_PRESETS,
  assertValidLibraryNamingSettings,
  buildNormalizedPdfFileName,
  cleanFallbackTitleFromFileName,
  createDefaultPdfNamingConfig,
  extractFirstAuthorSurname,
  isUnsafeRegexPattern,
  mergeAndValidateLibraryNamingSettings,
  previewPdfNamingSamples,
  resolveManagedPdfRoots,
  resolvePdfNamingConfig,
  validatePdfNamingConfig,
} = require('../electron/shared/pdfNamingEngine.cjs');
const {
  buildPdfAssetNamePlan,
  isManagedPath,
} = require('../electron/backend/pdfAssetGovernance.cjs');

test('default clean-academic naming produces readable paired original and translated PDF names', () => {
  const config = createDefaultPdfNamingConfig();
  const paper = {
    id: 'paper-1',
    title: 'Aeroacoustic Optimization of Tiltrotor Blades: Hover & Cruise',
    titleZh: '倾转旋翼桨叶气动与噪声多目标优化',
    year: '2026',
    publication: 'Aerospace Science and Technology',
    citationKey: 'zhang2026aeroacoustic',
    doi: '10.1016/j.ast.2026.109001',
    authors: [
      { name: 'Lin Chen', familyName: 'Chen', sortOrder: 1 },
      { name: 'Wei Zhang', familyName: 'Zhang', sortOrder: 0 },
    ],
  };

  // sortOrder=0 的作者必须排第一，即便数组顺序相反
  const orig = buildNormalizedPdfFileName({
    paper,
    role: 'original',
    stableId: 'att-orig',
    pdfNamingConfig: config,
  });
  assert.equal(orig.fileName, '2026_Zhang_Aeroacoustic_Optimization_of_Tiltrotor_Blades_Hover_&_Cruise.pdf');
  assert.equal(orig.usedConflictSuffix, false);

  const zh = buildNormalizedPdfFileName({
    paper,
    role: 'translated',
    language: 'zh-CN',
    originalStem: orig.stem,
    stableId: 'att-zh',
    pdfNamingConfig: config,
  });
  assert.equal(zh.fileName, `${orig.stem}_zh-CN.pdf`);

  // 同语言第二份双栏对照译版在冲突时优先使用 _sbs 后缀
  const occupied = new Set([orig.fileName.toLowerCase(), zh.fileName.toLowerCase()]);
  const zhSbs = buildNormalizedPdfFileName({
    paper,
    role: 'translated',
    language: 'zh-CN',
    variant: 'sbs',
    originalStem: orig.stem,
    stableId: 'att-zh-sbs',
    pdfNamingConfig: config,
    occupiedNames: occupied,
  });
  assert.equal(zhSbs.fileName, `${orig.stem}_zh-CN_sbs.pdf`);

  // 若无 variant 再次冲突，确定性追加 __<shortId8>
  occupied.add(zhSbs.fileName.toLowerCase());
  const zhDup = buildNormalizedPdfFileName({
    paper,
    role: 'translated',
    language: 'zh-CN',
    originalStem: orig.stem,
    stableId: 'att-zh-dup',
    pdfNamingConfig: config,
    occupiedNames: occupied,
  });
  assert.match(zhDup.fileName, /_zh-CN__[a-f0-9]{8}\.pdf$/);
});

test('custom regex rules clean titles and stems while respecting applyTo scope and ReDoS guard', () => {
  const config = {
    ...createDefaultPdfNamingConfig(),
    preset: 'custom',
    originalTemplate: '{year}-{authorLast}-{title}',
    translatedTemplate: '{originalStem}-{language}',
    separator: '-',
    regexRules: [
      {
        id: 'strip-subtitle',
        name: '去除副标题',
        enabled: true,
        scope: 'title',
        applyTo: 'both',
        pattern: ':\\s*.*$',
        flags: 'g',
        replacement: '',
      },
      {
        id: 'zh-prefix',
        name: '译版加中文前缀',
        enabled: true,
        scope: 'stem',
        applyTo: 'translated',
        pattern: '^',
        flags: 'g',
        replacement: 'CN-',
      },
    ],
  };

  const validation = validatePdfNamingConfig(config);
  assert.equal(validation.valid, true);

  const paper = {
    id: 'paper-regex',
    title: 'Tiltrotor Noise Reduction: A Comprehensive Wind-Tunnel Study',
    year: '2025',
    authors: [{ name: '娄喻森', sortOrder: 0 }],
  };

  const orig = buildNormalizedPdfFileName({ paper, role: 'original', stableId: 'a1', pdfNamingConfig: config });
  assert.equal(orig.fileName, '2025-娄喻森-Tiltrotor-Noise-Reduction.pdf');

  const trans = buildNormalizedPdfFileName({
    paper,
    role: 'translated',
    language: 'zh-CN',
    originalStem: orig.stem,
    stableId: 'a2',
    pdfNamingConfig: config,
  });
  assert.equal(trans.fileName, 'CN-2025-娄喻森-Tiltrotor-Noise-Reduction-zh-CN.pdf');

  // ReDoS 嵌套量词与非法占位符拦截
  assert.equal(isUnsafeRegexPattern('(a+)+').unsafe, true);
  assert.equal(isUnsafeRegexPattern('(foo|foobar)+').unsafe, true);
  assert.equal(isUnsafeRegexPattern(':\\s*.*$').unsafe, false);

  const badRegex = validatePdfNamingConfig({
    ...config,
    regexRules: [{
      id: 'bad',
      name: 'bad',
      enabled: true,
      scope: 'title',
      applyTo: 'both',
      pattern: '(a+)+$',
      flags: 'g',
      replacement: '',
    }],
  });
  assert.equal(badRegex.valid, false);

  const badPlaceholder = validatePdfNamingConfig({
    ...config,
    originalTemplate: '{year}_{originalStem}_{title}',
  });
  assert.equal(badPlaceholder.valid, false);
  assert.throws(
    () => assertValidLibraryNamingSettings({ fileNamingRule: '{unknown_field}_{title}' }),
    /Unsupported PDF naming placeholder/,
  );
});

test('Windows path budget preserves translated language suffix and cleans download noise', () => {
  assert.equal(cleanFallbackTitleFromFileName('retainpdf-0123456789abcdef01234567.pdf'), '');
  assert.equal(cleanFallbackTitleFromFileName('1-s2.0-S0376042124000123-main (1).pdf'), '1-s2.0-S0376042124000123');
  assert.equal(cleanFallbackTitleFromFileName('Old_Paper__original__a1b2c3d4.pdf'), 'Old_Paper');
  assert.equal(extractFirstAuthorSurname({ name: 'Smith, John' }), 'Smith');
  assert.equal(extractFirstAuthorSurname({ name: 'John A. Smith Jr.' }), 'Smith');
  assert.equal(extractFirstAuthorSurname({ name: '陈宝' }), '陈宝');

  const config = createDefaultPdfNamingConfig();
  const deepDir = 'C:\\Users\\researcher\\Documents\\PaperQuay\\VeryLongWorkspaceDirectoryName\\Subfolder\\translated-pdfs';
  const orig = buildNormalizedPdfFileName({
    title: 'Extremely Long Aerodynamic And Aeroacoustic Title '.repeat(6),
    author: 'Wei Zhang',
    year: '2026',
    role: 'original',
    stableId: 'deep-orig',
    pdfNamingConfig: config,
    directoryPath: deepDir,
  });
  assert.ok(deepDir.length + 1 + orig.fileName.length <= 240);

  const trans = buildNormalizedPdfFileName({
    title: 'Extremely Long Aerodynamic And Aeroacoustic Title '.repeat(6),
    author: 'Wei Zhang',
    year: '2026',
    role: 'translated',
    language: 'zh-CN',
    originalStem: orig.stem,
    stableId: 'deep-trans',
    pdfNamingConfig: config,
    directoryPath: deepDir,
  });
  assert.ok(trans.fileName.endsWith('_zh-CN.pdf'), `Expected _zh-CN.pdf suffix, got: ${trans.fileName}`);
  assert.ok(deepDir.length + 1 + trans.fileName.length <= 240);
});

test('mergeAndValidateLibraryNamingSettings syncs fileNamingRule and resolves managed roots with default appPaths', () => {
  const merged = mergeAndValidateLibraryNamingSettings(
    { fileNamingRule: '{year}_{authorLast}_{title}' },
    { pdfNamingConfig: { ...PDF_NAMING_PRESETS['legacy-stable-hash'], version: 1 } },
  );
  assert.equal(merged.fileNamingRule, '{author}_{year}_{title}');
  assert.equal(merged.pdfNamingConfig.stableIdSuffixPolicy, 'always');

  const customResolved = resolvePdfNamingConfig({ fileNamingRule: '{year}_{author}_{title}' });
  assert.equal(customResolved.preset, 'custom');
  assert.equal(customResolved.originalTemplate, '{year}_{author}_{title}');

  const roots = resolveManagedPdfRoots({ storageDir: '', translatedPdfDir: '' }, { dataDir: 'C:\\pq-data' });
  assert.equal(roots.roots.length, 2);
  assert.equal(isManagedPath('C:\\pq-data\\paperquay-data\\sample.pdf', { storageDir: '' }, { dataDir: 'C:\\pq-data' }), true);
  assert.equal(isManagedPath('C:\\pq-data\\paperquay-data\\translated-pdfs\\t.pdf', { storageDir: '' }, { dataDir: 'C:\\pq-data' }), true);

  const samplePreview = previewPdfNamingSamples(createDefaultPdfNamingConfig());
  assert.equal(samplePreview.valid, true);
  assert.ok(samplePreview.samples?.original.endsWith('.pdf'));
  assert.ok(samplePreview.samples?.translated.endsWith('_zh-CN.pdf'));
});

test('buildPdfAssetNamePlan classifies external, missing, shared, active-job, and resolves batch collisions', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-naming-plan-'));
  try {
    const storageDir = path.join(root, 'storage');
    const externalDir = path.join(root, 'external');
    const translatedDir = path.join(storageDir, 'translated-pdfs');
    const fs = require('node:fs');
    fs.mkdirSync(translatedDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    const p1 = path.join(storageDir, 'messy-1.pdf');
    const p2 = path.join(storageDir, 'messy-2.pdf');
    const t1 = path.join(translatedDir, 'retainpdf-0123456789abcdef01234567.pdf');
    const ext = path.join(externalDir, 'external.pdf');
    const shared = path.join(storageDir, 'shared.pdf');
    const active = path.join(storageDir, 'active.pdf');
    for (const file of [p1, p2, t1, ext, shared, active]) writeFileSync(file, '%PDF-1.7\ntest\n');

    const library = {
      settings: { storageDir, translatedPdfDir: '', pdfNamingConfig: createDefaultPdfNamingConfig() },
      papers: [
        {
          id: 'p1',
          title: 'Same Title',
          year: '2026',
          updatedAt: 10,
          authors: [{ name: 'Wei Zhang', sortOrder: 0 }],
          attachments: [
            { id: 'a1', kind: 'pdf', storedPath: p1, fileName: 'messy-1.pdf', createdAt: 1 },
            { id: 't1', kind: 'translated-pdf', language: 'zh-CN', storedPath: t1, fileName: 'retainpdf-0123456789abcdef01234567.pdf', createdAt: 2 },
          ],
        },
        {
          id: 'p2',
          title: 'Same Title',
          year: '2026',
          updatedAt: 11,
          authors: [{ name: 'Wei Zhang', sortOrder: 0 }],
          attachments: [
            { id: 'a2', kind: 'pdf', storedPath: p2, fileName: 'messy-2.pdf', createdAt: 3 },
            { id: 'a-missing', kind: 'pdf', storedPath: path.join(storageDir, 'gone.pdf'), fileName: 'gone.pdf', createdAt: 4 },
          ],
        },
        {
          id: 'p-ext',
          title: 'External Paper',
          year: '2024',
          updatedAt: 12,
          authors: [{ name: 'Jane Doe', sortOrder: 0 }],
          attachments: [
            { id: 'a-ext', kind: 'pdf', storedPath: ext, fileName: 'external.pdf', createdAt: 5 },
          ],
        },
        {
          id: 'p-shared-1',
          title: 'Shared 1',
          year: '2024',
          updatedAt: 13,
          authors: [],
          attachments: [
            { id: 'a-shared-1', kind: 'pdf', storedPath: shared, fileName: 'shared.pdf', createdAt: 6 },
            { id: 'a-shared-2', kind: 'pdf', storedPath: shared, fileName: 'shared.pdf', createdAt: 7 },
          ],
        },
        {
          id: 'p-active',
          title: 'Active RetainPDF',
          year: '2026',
          updatedAt: 14,
          authors: [],
          attachments: [
            { id: 'a-active', kind: 'pdf', storedPath: active, fileName: 'active.pdf', createdAt: 8 },
          ],
        },
      ],
    };

    const plan = buildPdfAssetNamePlan(library, { activeRetainPdfPaperIds: ['p-active'] });
    const byId = new Map(plan.operations.map((op) => [op.attachmentId, op]));

    assert.equal(byId.get('a1')?.executionStatus, 'rename');
    assert.equal(byId.get('a1')?.proposedFileName, '2026_Zhang_Same_Title.pdf');
    assert.equal(byId.get('t1')?.executionStatus, 'rename');
    assert.equal(byId.get('t1')?.proposedFileName, '2026_Zhang_Same_Title_zh-CN.pdf');

    // 同目录同名碰撞：p2 自动附加 __<shortId8>
    assert.equal(byId.get('a2')?.executionStatus, 'rename');
    assert.match(String(byId.get('a2')?.proposedFileName), /^2026_Zhang_Same_Title__[a-f0-9]{8}\.pdf$/);
    assert.notEqual(byId.get('a1')?.proposedPath, byId.get('a2')?.proposedPath);

    assert.equal(byId.get('a-missing')?.executionStatus, 'skipped-missing');
    assert.equal(byId.get('a-ext')?.executionStatus, 'skipped-external');
    assert.equal(byId.get('a-shared-1')?.executionStatus, 'skipped-shared');
    assert.equal(byId.get('a-shared-2')?.executionStatus, 'skipped-shared');
    assert.equal(byId.get('a-active')?.executionStatus, 'blocked-active-job');
    assert.equal(plan.summary.renameCount, 3);
    assert.equal(plan.summary.externalCount, 1);
    assert.equal(plan.summary.missingCount, 1);
    assert.equal(plan.summary.sharedCount, 2);
    assert.equal(plan.summary.blockedCount, 1);
    assert.match(plan.planHash, /^[a-f0-9]{64}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
