import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  cleanupLegacyLocalStorage,
  getStorageAuditSummary,
  inspectLegacyLocalStorage,
  resolveEffectiveMineruCacheDir,
  runStorageReclaim,
  type StorageAuditSummary,
  type StorageReclaimResult,
} from '../src/services/storageGovernance.ts';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const name of [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'Event',
  'InputEvent',
  'MouseEvent',
  'CustomEvent',
  'localStorage',
  'getComputedStyle',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const LUCIDE_ICONS = [
  'AlertTriangle',
  'Archive',
  'BookOpenText',
  'CheckCircle2',
  'Cpu',
  'Database',
  'Eye',
  'EyeOff',
  'FolderOpen',
  'Info',
  'Languages',
  'Library',
  'Loader2',
  'MessageSquareText',
  'RefreshCw',
  'ScanText',
  'Settings2',
  'Wrench',
  'X',
];

async function loadBundle(entryPoint: string, mocks: Record<string, string>) {
  const bundle = await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'batch1-storage-ui-fixtures',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            mocks[args.path]
              ? { path: args.path, namespace: 'batch1-storage-ui-fixture' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'batch1-storage-ui-fixture' }, (args) => ({
            contents: mocks[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
}

async function flushMicrotasks(rounds = 3) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function clickElement(element: Element) {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function makeSampleAudit(overrides: Partial<StorageAuditSummary> = {}): StorageAuditSummary {
  return {
    generatedAt: 1700000000000,
    totalBytes: 5_000_000_000,
    reclaimableBytes: 3_100_000_000,
    pausedProtection: {
      enforced: true,
      pausedPaperCount: 29,
      pausedRagBytes: 240_000_000,
    },
    rag: {
      available: true,
      error: null,
      databasePath: 'C:/data/paperquay-rag.sqlite',
      totalBytes: 2_150_000_000,
      fileBytes: 2_100_000_000,
      walBytes: 50_000_000,
      activeBytes: 900_000_000,
      pausedBytes: 240_000_000,
      pausedPaperCount: 29,
      dualSourceBytes: 760_000_000,
      dualSourceCount: 183,
      orphanBytes: 120_000_000,
      orphanCount: 20,
      sparseHoleBytes: 80_000_000,
      sparseHoleRatio: 0.28,
      freelistBytes: 12_000_000,
      reclaimableBytes: 972_000_000,
      vectorInfo: {
        dimensions: [4096],
        primaryDimension: 4096,
        quantization: 'float32',
        int8Supported: true,
        estimatedInt8SavingsBytes: 580_000_000,
      },
    },
    mineru: {
      available: true,
      rootDir: 'C:/data/.mineru-cache',
      exists: true,
      scannedDirs: 265,
      totalBytes: 2_850_000_000,
      activeKeptBytes: 722_000_000,
      reclaimableBytes: 2_128_000_000,
      debugPdfs: { count: 125, bytes: 714_000_000 },
      redundantJson: { count: 420, bytes: 723_000_000 },
      unreferencedImages: { count: 1800, bytes: 540_000_000 },
      deletedPaperCaches: { count: 7, bytes: 151_000_000 },
    },
    pdfAssets: {
      attachmentsCount: 334,
      boundAssetsCount: 251,
      unboundAttachmentsCount: 83,
      assetsCount: 251,
      missingAttachmentsCount: 2,
    },
    topPapers: [
      {
        paperId: 'paper-big-1',
        title: 'Aeroacoustics of Multirotor Hovering Systems',
        ragBytes: 42_000_000,
        mineruBytes: 68_000_000,
        totalBytes: 110_000_000,
        ragEnabled: true,
        hasDualSource: true,
      },
      {
        paperId: 'paper-paused-2',
        title: 'Paused Reference Monograph',
        ragBytes: 28_000_000,
        mineruBytes: 12_000_000,
        totalBytes: 40_000_000,
        ragEnabled: false,
        hasDualSource: false,
      },
    ],
    ...overrides,
  };
}

function makeSampleReclaimResult(
  overrides: Partial<StorageReclaimResult> = {},
): StorageReclaimResult {
  const emptyOutcome = {
    requested: false,
    executed: false,
    itemCount: 0,
    reclaimableBytes: 0,
    freedBytes: 0,
    errors: [] as string[],
  };
  return {
    dryRun: true,
    completedAt: 1700000001000,
    pausedProtection: {
      enforced: true,
      pausedPaperCount: 29,
      skippedPausedPapers: 29,
    },
    totalReclaimableBytes: 2_400_000_000,
    totalFreedBytes: 0,
    actions: {
      orphanRag: { ...emptyOutcome, requested: true, executed: true, itemCount: 20, reclaimableBytes: 120_000_000 },
      supersededPdfText: { ...emptyOutcome, requested: true, executed: true, itemCount: 183, reclaimableBytes: 760_000_000 },
      mineruDebugPdfs: { ...emptyOutcome, requested: true, executed: true, itemCount: 125, reclaimableBytes: 714_000_000 },
      mineruRedundantJson: { ...emptyOutcome, requested: true, executed: true, itemCount: 420, reclaimableBytes: 723_000_000 },
      mineruUnreferencedImages: { ...emptyOutcome, requested: true, executed: true, itemCount: 1800, reclaimableBytes: 540_000_000 },
      mineruDeletedPaperCaches: { ...emptyOutcome, requested: true, executed: true, itemCount: 7, reclaimableBytes: 151_000_000 },
      compactRag: { ...emptyOutcome, requested: true, executed: true, itemCount: 1, reclaimableBytes: 80_000_000 },
      quantizeInt8: { ...emptyOutcome },
    },
    errors: [],
    auditAfter: null,
    ...overrides,
  };
}

const storageGovernanceSectionPromise = loadBundle(
  'src/app/settings/StorageGovernanceSection.tsx',
  {
    'lucide-react': LUCIDE_ICONS.map((icon) => `export const ${icon} = () => null;`).join('\n'),
    '../../ui/confirmHost': 'export const confirmAction = async (opts) => globalThis.__sgConfirm(opts);',
    '../../ui/toast': 'export const toast = (input) => globalThis.__sgToasts.push(input);',
    '../../i18n/uiLanguage': `export const useAppLocale = () => 'zh-CN';
      export const useLocaleText = () => (zh) => zh;`,
  },
);

const preferencesContentPromise = loadBundle(
  'src/features/reader/readerPreferencesContent.tsx',
  {
    'lucide-react': LUCIDE_ICONS.map((icon) => `export const ${icon} = () => null;`).join('\n'),
    '../../services/desktop': `export const listApprovedRoots = async () => ({ roots: [] });
      export const revokeApprovedRoot = async () => ({ revoked: true, roots: [] });
      export const getPathAuthorizationStatus = async () => globalThis.__b1PrefsAuthStatus();
      export const openExternalUrl = async () => {};
      export const pruneMineruCacheOrphans = async (rootDir, dryRun) => globalThis.__b1PruneMineru(rootDir, dryRun);
      export const selectDirectory = async () => null;`,
    '../../services/notes': `export const getNotesVaultSettings = async () => ({ dir: '', updatedAtMs: 0 });
      export const updateNotesVaultSettings = async (settings) => ({ dir: settings.dir, updatedAtMs: 1 });`,
    '../../services/rag': 'export const testRagEmbeddingEndpoint = async (opts) => globalThis.__b1TestEmbedding(opts);',
    '../../services/summarySource': "export const resolveSummaryOutputLanguage = () => 'zh-CN';",
    '../../services/translation': "export const translateTextMicrosoftFree = async () => 'ok';",
    '../../app/settings/BackupTransferSection': 'export const BackupTransferSection = () => null;',
    './readerPreferencesModelsSection': 'export const ReaderPreferencesModelsSection = () => null;',
    './PdfNamingSettingsSection': 'export default function PdfNamingSettingsSection() { return null; }',
    '../../app/settings/McpSettingsSection': 'export const McpSettingsSection = () => null;',
    '../../app/settings/UpdateSettingsSection': 'export const UpdateSettingsSection = () => null;',
    '../../ui/confirmHost': 'export const confirmAction = async () => true;',
    '../../ui/toast': 'export const toast = (input) => { if (globalThis.__b1PrefsToasts) globalThis.__b1PrefsToasts.push(input); };',
    '../../i18n/uiLanguage': `export const useAppLocale = () => 'zh-CN';
      export const useLocaleText = () => (zh) => zh;`,
  },
);

const catalogHookPromise = loadBundle(
  'src/features/literature/hooks/useLibraryCatalog.ts',
  {
    '../../../services/desktop': 'export const localPathsExist = async (paths) => globalThis.__b1PathsExist(paths);',
    '../../../services/library': `export const initializeLiteratureLibrary = async () => globalThis.__b1LibInit();
      export const getLibraryPaper = async () => null;
      export const queryLibraryPapers = async (req) => globalThis.__b1LibQuery(req);
      export const listAllLibraryPapers = async () => globalThis.__b1LibAll();
      export const listLibraryCategories = async () => globalThis.__b1LibCats();
      export const listLibraryTags = async () => [];
      export const getLibraryPaperSummary = async () => null;`,
  },
);

test('storageGovernance service: legacy localStorage inspection and cleanup preserve reading state and respect SQLite migration flag', () => {
  dom.window.localStorage.clear();

  // Case 1: before SQLite QA migration, QA shards must NOT be stripped, while graph cache is cleanable.
  dom.window.localStorage.setItem(
    'paper-reader-paper-history-v2:native-library:p1',
    JSON.stringify({
      workspaceId: 'native-library:p1',
      selectedQaSessionId: 's1',
      pdfScrollPositions: { main: { top: 420 } },
      qaSessions: [{ id: 's1', title: 'Test', messages: [{ role: 'user', content: 'A'.repeat(2000) }] }],
    }),
  );
  dom.window.localStorage.setItem('paperquay-graph-positions-v2', JSON.stringify({ n1: { x: 1, y: 2 } }));
  dom.window.localStorage.setItem('paperquay-keep-me', 'preserved');

  const preMigration = inspectLegacyLocalStorage(dom.window.localStorage);
  assert.equal(preMigration.qaMigratedToSqlite, false);
  assert.equal(preMigration.legacyQaBytes, 0);
  assert.ok(preMigration.graphCacheBytes > 0);
  assert.equal(preMigration.reclaimableBytes, preMigration.graphCacheBytes);

  // Case 2: after SQLite QA migration, both v2 QA payloads and v1 legacy map become safely cleanable.
  dom.window.localStorage.setItem('paperquay:qa-sessions-sqlite-migrated:v1', JSON.stringify({ version: 1 }));
  dom.window.localStorage.setItem('paper-reader-paper-history-v1', JSON.stringify({ old: 'B'.repeat(1000) }));

  const migrated = inspectLegacyLocalStorage(dom.window.localStorage);
  assert.equal(migrated.qaMigratedToSqlite, true);
  assert.equal(migrated.legacyQaShardCount, 2);
  assert.ok(migrated.legacyQaBytes > 2500);
  assert.equal(migrated.reclaimableBytes, migrated.legacyQaBytes + migrated.graphCacheBytes);

  const cleaned = cleanupLegacyLocalStorage(dom.window.localStorage);
  assert.ok(cleaned.freedBytes > 2500);
  assert.equal(cleaned.cleanedShards, 1);
  assert.equal(cleaned.removedKeys, 2);
  assert.equal(cleaned.after.reclaimableBytes, 0);
  assert.equal(dom.window.localStorage.getItem('paper-reader-paper-history-v1'), null);
  assert.equal(dom.window.localStorage.getItem('paperquay-graph-positions-v2'), null);
  assert.equal(dom.window.localStorage.getItem('paperquay-keep-me'), 'preserved');

  const preservedShard = JSON.parse(
    dom.window.localStorage.getItem('paper-reader-paper-history-v2:native-library:p1') ?? '{}',
  );
  assert.deepEqual(preservedShard.qaSessions, []);
  assert.equal(preservedShard.selectedQaSessionId, 's1');
  assert.deepEqual(preservedShard.pdfScrollPositions, { main: { top: 420 } });
});

test('storageGovernance service: IPC wrappers send flat top-level args matching backend contract', async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  (dom.window as any).paperquay = {
    invoke: async (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      if (command === 'storage_audit_summary') return makeSampleAudit();
      if (command === 'storage_reclaim') return makeSampleReclaimResult();
      if (command === 'get_app_default_paths') {
        return { mineruCacheDir: 'C:/Users/tester/AppData/Roaming/PaperQuay/.mineru-cache' };
      }
      return null;
    },
  };

  try {
    await getStorageAuditSummary({ topN: 15, includeTopPapers: true });
    await runStorageReclaim({ dryRun: true, actions: { orphanRag: true, compactRag: true } });
    const resolved = await resolveEffectiveMineruCacheDir('');

    assert.equal(resolved, 'C:/Users/tester/AppData/Roaming/PaperQuay/.mineru-cache');
    assert.deepEqual(calls[0], {
      command: 'storage_audit_summary',
      args: { topN: 15, includeTopPapers: true },
    });
    assert.deepEqual(calls[1], {
      command: 'storage_reclaim',
      args: { dryRun: true, actions: { orphanRag: true, compactRag: true } },
    });
    assert.deepEqual(calls[2], {
      command: 'get_app_default_paths',
      args: {},
    });
  } finally {
    delete (dom.window as any).paperquay;
  }
});

test('FEAT-01: StorageGovernanceSection renders dashboard, ADR-0003 badge, top papers, dry-run/reclaim/compact/int8/localStorage actions, and a11y labels', async () => {
  const { StorageGovernanceSection } = await storageGovernanceSectionPromise;
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem('paperquay:qa-sessions-sqlite-migrated:v1', JSON.stringify({ version: 1 }));
  dom.window.localStorage.setItem('paperquay-graph-positions-v2', JSON.stringify({ p: 'X'.repeat(4096) }));

  const ipcCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const confirms: Array<Record<string, unknown>> = [];
  const toasts: Array<Record<string, unknown>> = [];
  (globalThis as any).__sgConfirm = (opts: Record<string, unknown>) => {
    confirms.push(opts);
    return true;
  };
  (globalThis as any).__sgToasts = toasts;
  (dom.window as any).paperquay = {
    invoke: async (command: string, args: Record<string, unknown>) => {
      ipcCalls.push({ command, args });
      if (command === 'storage_audit_summary') {
        return makeSampleAudit();
      }
      if (command === 'storage_reclaim') {
        const dryRun = Boolean(args.dryRun);
        const actions = (args.actions ?? {}) as Record<string, boolean>;
        if (actions.quantizeInt8) {
          return makeSampleReclaimResult({
            dryRun,
            totalReclaimableBytes: 580_000_000,
            totalFreedBytes: dryRun ? 0 : 570_000_000,
            actions: {
              ...makeSampleReclaimResult().actions,
              quantizeInt8: {
                requested: true,
                executed: true,
                itemCount: 1,
                reclaimableBytes: 580_000_000,
                freedBytes: dryRun ? 0 : 570_000_000,
                errors: [],
              },
            },
            auditAfter: dryRun
              ? null
              : makeSampleAudit({
                  rag: {
                    ...makeSampleAudit().rag,
                    vectorInfo: {
                      ...makeSampleAudit().rag.vectorInfo,
                      quantization: 'int8',
                      estimatedInt8SavingsBytes: 0,
                    },
                  },
                }),
          });
        }
        return makeSampleReclaimResult({
          dryRun,
          totalFreedBytes: dryRun ? 0 : 2_350_000_000,
          auditAfter: dryRun ? null : makeSampleAudit({ totalBytes: 2_650_000_000, reclaimableBytes: 0 }),
        });
      }
      return null;
    },
  };

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    // Inactive mounts render nothing and do not call IPC.
    await act(async () => {
      root.render(
        React.createElement(StorageGovernanceSection, {
          active: false,
          l: <T,>(zh: T) => zh,
        }),
      );
    });
    assert.equal(container.innerHTML, '');
    assert.equal(ipcCalls.length, 0);

    // Active mount loads audit and renders full dashboard.
    await act(async () => {
      root.render(
        React.createElement(StorageGovernanceSection, {
          active: true,
          l: <T,>(zh: T) => zh,
        }),
      );
    });
    await flushMicrotasks();

    assert.equal(ipcCalls[0].command, 'storage_audit_summary');
    const text = container.textContent ?? '';
    assert.match(text, /暂停文献保护已启用/);
    assert.match(text, /29 篇/);
    assert.match(text, /Aeroacoustics of Multirotor Hovering Systems/);
    assert.match(text, /Paused Reference Monograph/);
    assert.match(text, /334/);
    assert.match(text, /251/);
    assert.match(text, /83/);

    // Accessibility: every checkbox has an associated label[for].
    const checkboxes = Array.from(container.querySelectorAll('input[type="checkbox"]'));
    assert.ok(checkboxes.length >= 7, 'reclaim checklist must render checkboxes');
    for (const box of checkboxes) {
      assert.ok(box.id, 'checkbox must have id');
      assert.ok(container.querySelector(`label[for="${box.id}"]`), `checkbox ${box.id} must have matching label`);
    }
    assert.equal(container.querySelectorAll('th[scope="col"]').length, 4);

    // Dry-Run Preview invokes storage_reclaim({ dryRun: true, actions }).
    const previewBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('预估可回收空间'),
    );
    assert.ok(previewBtn);
    await act(async () => {
      clickElement(previewBtn);
    });
    await flushMicrotasks();

    const previewCall = ipcCalls.find((call) => call.command === 'storage_reclaim' && call.args.dryRun === true);
    assert.ok(previewCall, 'Dry-Run Preview must invoke storage_reclaim with dryRun: true');
    assert.ok(container.querySelector('[data-testid="storage-reclaim-report"]'));

    // One-Click Safe Reclaim asks confirmAction and invokes dryRun: false.
    const reclaimBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('一键安全回收'),
    );
    assert.ok(reclaimBtn);
    await act(async () => {
      clickElement(reclaimBtn);
    });
    await flushMicrotasks();

    assert.equal(confirms.length, 1);
    const execCall = ipcCalls.find((call) => call.command === 'storage_reclaim' && call.args.dryRun === false);
    assert.ok(execCall, 'One-Click Safe Reclaim must invoke storage_reclaim with dryRun: false');

    // Vector compaction standalone button.
    const compactBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('仅压缩向量库'),
    );
    assert.ok(compactBtn);
    await act(async () => {
      clickElement(compactBtn);
    });
    await flushMicrotasks();
    assert.ok(
      ipcCalls.some(
        (call) =>
          call.command === 'storage_reclaim'
          && call.args.dryRun === false
          && (call.args.actions as Record<string, unknown>)?.compactRag === true
          && (call.args.actions as Record<string, unknown>)?.orphanRag === undefined,
      ),
      'Compact Vectors Now must run standalone compactRag',
    );

    const advanced = [...container.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent?.includes('int8'));
    assert.ok(advanced);
    assert.equal(advanced.open, false);
    await act(async () => advanced.querySelector('summary')!.click());
    assert.equal(advanced.open, true);
    // Optional int8 migration button.
    const quantizeBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('迁移向量至 int8'),
    );
    assert.ok(quantizeBtn);
    await act(async () => {
      clickElement(quantizeBtn);
    });
    await flushMicrotasks();
    assert.ok(
      ipcCalls.some(
        (call) =>
          call.command === 'storage_reclaim'
          && (call.args.actions as Record<string, unknown>)?.quantizeInt8 === true,
      ),
      'Migrate Vectors to int8 must invoke storage_reclaim with quantizeInt8: true',
    );

    // Legacy localStorage one-click cleanup button.
    const cleanLsBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('清理旧版缓存'),
    );
    assert.ok(cleanLsBtn);
    assert.equal((cleanLsBtn as HTMLButtonElement).disabled, false);
    await act(async () => {
      clickElement(cleanLsBtn);
    });
    await flushMicrotasks();
    assert.equal(dom.window.localStorage.getItem('paperquay-graph-positions-v2'), null);

    // English bilingual check.
    await act(async () => {
      root.render(
        React.createElement(StorageGovernanceSection, {
          active: true,
          l: <T,>(_zh: T, en: T) => en,
        }),
      );
    });
    await flushMicrotasks();
    assert.match(container.textContent ?? '', /Paused Paper Protection Active/);
    assert.match(container.textContent ?? '', /Space estimate/);
    assert.match(container.textContent ?? '', /One-Click Safe Reclaim/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (dom.window as any).paperquay;
    delete (globalThis as any).__sgConfirm;
    delete (globalThis as any).__sgToasts;
  }
});

function makeBasePreferencesProps(overrides: Record<string, unknown> = {}) {
  const noop = () => {};
  return {
    activeSection: overrides.activeSection ?? 'summaryQa',
    l: <T,>(zh: T) => zh,
    settingsState: {
      settings: overrides.settings ?? {
        uiLanguage: 'zh-CN',
        notesVaultAutoSyncEnabled: false,
        notesVaultAutoSyncIntervalMinutes: 30,
        noteCitationStyle: 'gbt7714',
        mineruCacheDir: '',
        remotePdfDownloadDir: '',
        embeddingBaseUrl: 'https://api.example.com',
        embeddingModel: 'Qwen/Qwen3-Embedding-8B',
        embeddingDimensions: null,
        embeddingRequestTimeoutSeconds: 60,
        embeddingBatchSize: 24,
        summaryModelPresetId: 'p1',
        translationModelPresetId: 'p1',
        selectionTranslationModelPresetId: 'p1',
        qaActivePresetId: 'p1',
        modelRuntimeConfigs: {},
        qaQuickTemplates: [],
        qaCustomResearchSkills: [],
        readerFontFamily: 'sans',
        compactReading: false,
        softPageShadow: false,
        autoLoadSiblingJson: false,
        smoothScroll: false,
        enablePdfReadingHeatmap: false,
        showBlockMeta: false,
        hidePageDecorationsInBlockView: false,
        showLibraryReadingHeatmap: false,
        autoMineruParse: false,
        autoGenerateSummary: false,
        libraryBatchConcurrency: 2,
        mineruApiBaseUrl: '',
        mineruModelVersion: 'vlm',
        mineruLanguage: 'auto',
        mineruOcrMode: 'auto',
        localRagEnabled: true,
        localRagTopK: 6,
        qaQueryRewriteEnabled: true,
        qaRetrievalMode: 'adaptive',
        qaMaxRounds: 4,
        ragSourceMode: 'mineru-preferred',
        ragAutoIndexAfterParse: true,
        ragAutoRetryFailed: false,
        ragAutoRetryMaxAttempts: 2,
        ragAutoRetryIntervalMinutes: 30,
        summarySourceMode: 'mineru-markdown',
        summaryOutputLanguage: 'follow-ui',
        qaSourceMode: 'mineru-markdown',
        translationProvider: 'openai',
        selectionTranslationProvider: 'openai',
        translationSourceLanguage: 'English',
        translationTargetLanguage: 'Chinese',
        translationDisplayMode: 'translated',
        translationBatchSize: 4,
        translationConcurrency: 2,
        translationRequestsPerMinute: 30,
        translationGlossary: '',
        translationStyleRules: '',
        qaAdditionalInstructions: '',
        summaryAdditionalInstructions: '',
        noteDistillOutputLanguage: 'follow-excerpt',
      },
      onSettingChange: overrides.onSettingChange ?? noop,
      onSelectMineruCacheDir: noop,
      onSelectRemotePdfDownloadDir: noop,
    },
    libraryContext: {
      librarySettings: overrides.librarySettings ?? {
        storageDir: '',
        translatedPdfDir: '',
        zoteroLocalDataDir: '',
        importMode: 'copy',
        autoRenameFiles: true,
        fileNamingRule: '{author}_{year}_{title}',
        createCategoryFolders: false,
        folderWatchEnabled: false,
        preserveOriginalPath: true,
        openAlexEnabled: true,
        openAlexApiKey: '',
        openAlexMailto: '',
      },
      zoteroLocalDataDir: '',
      openAlexApiKey: overrides.openAlexApiKey ?? '',
      zoteroApiKey: '',
      zoteroUserId: '',
      libraryLoading: false,
      onNativeLibrarySettingsChange: overrides.onNativeLibrarySettingsChange ?? noop,
      onSelectLibraryStorageDir: noop,
      onSelectTranslatedPdfStorageDir: noop,
      onZoteroLocalDataDirChange: noop,
      onOpenAlexApiKeyChange: overrides.onOpenAlexApiKeyChange ?? noop,
      onZoteroApiKeyChange: noop,
      onZoteroUserIdChange: noop,
      onDetectLocalZotero: noop,
      onSelectLocalZoteroDir: noop,
      onReloadLocalZotero: noop,
      onImportLocalZotero: noop,
      onEnrichAllLibraryMetadata: noop,
    },
    modelSettings: {
      mineruApiToken: '',
      embeddingApiKey: 'sk-embed-test',
      qaModelPresets: [],
      onMineruApiTokenChange: noop,
      onEmbeddingApiKeyChange: noop,
      onListLlmModels: async () => ({ endpoint: '', models: [] }),
      onTestLlmConnection: async () => ({
        ok: true,
        endpoint: '',
        model: '',
        latencyMs: 1,
        message: 'ok',
      }),
      onQaModelPresetAdd: noop,
      onQaModelPresetRemove: noop,
      onQaModelPresetChange: noop,
    },
    translationState: {
      translationApiKey: '',
    },
    batchActions: {
      batchMineruProgress: {
        running: false,
        paused: false,
        total: 0,
        completed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        currentTitle: '',
        statusText: '',
      },
      batchSummaryProgress: {
        running: false,
        paused: false,
        total: 0,
        completed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        currentTitle: '',
        statusText: '',
      },
      onBatchMineruParse: noop,
      onBatchGenerateSummaries: noop,
      onToggleBatchMineruPause: noop,
      onCancelBatchMineru: noop,
      onToggleBatchSummaryPause: noop,
      onCancelBatchSummary: noop,
    },
    ragState: {
    },
  };
}

test('RAG-01 / RAG-03 / RAG-07 & FEAT-01 settings wiring in ReaderPreferencesContent', async () => {
  const { buildReaderPreferencesSections, ReaderPreferencesContent } = await preferencesContentPromise;

  // FEAT-01 section descriptor registered under Data & System.
  const zhSections = buildReaderPreferencesSections(<T,>(zh: T) => zh);
  const storageSection = zhSections.find((item: { key: string }) => item.key === 'storage');
  assert.ok(storageSection, 'storage governance section must be registered in preferences nav');
  assert.equal(storageSection.group, '数据与系统');
  assert.equal(storageSection.title, '存储与目录权限');

  const enSections = buildReaderPreferencesSections(<T,>(_zh: T, en: T) => en);
  const enStorageSection = enSections.find((item: { key: string }) => item.key === 'storage');
  assert.equal(enStorageSection?.group, 'Data & System');
  assert.equal(enStorageSection?.title, 'Storage & folder permissions');

  const settingChanges: Array<[string, unknown]> = [];
  const pruneCalls: Array<{ rootDir: string; dryRun: boolean }> = [];
  let embeddingTestResult = {
    ok: true,
    endpoint: 'https://api.example.com/v1/embeddings',
    model: 'Qwen/Qwen3-Embedding-8B',
    dimensions: 4096,
    latencyMs: 85,
  };
  let authStatus: Record<string, unknown> = {
    storageDir: { path: 'C:/data/library', exists: true, authorized: true, reason: 'default' },
    translatedPdfDir: { path: 'C:/data/translated', exists: true, authorized: true, reason: 'default' },
    mineruCacheDir: { path: 'C:/data/.mineru-cache', exists: true, authorized: true, reason: 'default' },
  };

  (globalThis as any).__b1PrefsAuthStatus = () => authStatus;
  (globalThis as any).__b1PruneMineru = (rootDir: string, dryRun: boolean) => {
    pruneCalls.push({ rootDir, dryRun });
    return {
      rootDir,
      dryRun,
      scannedDirs: 10,
      affectedDirs: 0,
      orphanCount: 0,
      reclaimableBytes: 0,
      deletedCount: 0,
      freedBytes: 0,
      failedCount: 0,
      samplePaths: [],
    };
  };
  (globalThis as any).__b1TestEmbedding = () => embeddingTestResult;
  (globalThis as any).__b1PrefsToasts = [];

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    // 1. RAG-01: mineru-preferred recommended default + hybrid advanced opt-in.
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makeBasePreferencesProps({
            activeSection: 'summaryQa',
            onSettingChange: (key: string, value: unknown) => {
              settingChanges.push([key, value]);
            },
          }),
        ),
      );
    });

    const ragGroup = container.querySelector('[role="radiogroup"][aria-label="检索来源模式"]');
    assert.ok(ragGroup, 'RAG source mode radiogroup must exist');
    const radios = Array.from(ragGroup.querySelectorAll('[role="radio"]'));
    assert.ok(radios.length >= 5);
    assert.match(radios[0].textContent ?? '', /智能优先（推荐）/);
    assert.equal(radios[0].getAttribute('aria-checked'), 'true');
    const hybridRadio = radios.find((radio) => (radio.textContent ?? '').includes('混合双源（高级可选）'));
    assert.ok(hybridRadio, 'hybrid must remain available as advanced opt-in');

    await act(async () => {
      clickElement(hybridRadio);
    });
    assert.deepEqual(settingChanges, [['ragSourceMode', 'hybrid']]);

    // 2. RAG-03: embedding test >= 2048 dims shows recommendation banner WITHOUT auto-changing setting!
    settingChanges.length = 0;
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makeBasePreferencesProps({
            activeSection: 'models',
            onSettingChange: (key: string, value: unknown) => {
              settingChanges.push([key, value]);
            },
          }),
        ),
      );
    });

    const testEmbedBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('测试 Embedding 连接'),
    );
    assert.ok(testEmbedBtn);
    await act(async () => {
      clickElement(testEmbedBtn);
    });
    await flushMicrotasks();

    const banner = container.querySelector('[data-testid="pq-embedding-dimension-recommendation"]');
    assert.ok(banner, 'dimensions >= 2048 must render non-blocking dimension recommendation banner');
    assert.match(banner.textContent ?? '', /4096/);
    assert.match(banner.textContent ?? '', /1024/);
    assert.match(banner.textContent ?? '', /2048/);
    assert.deepEqual(settingChanges, [], 'D1: embedding test must NEVER auto-change embeddingDimensions');

    // Low dimension (< 2048) must NOT show the recommendation banner.
    embeddingTestResult = { ...embeddingTestResult, dimensions: 1536 };
    await act(async () => {
      clickElement(testEmbedBtn);
    });
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-testid="pq-embedding-dimension-recommendation"]'), null);

    // 3. RAG-07: MinerU cache cleanup button enabled via default .mineru-cache even when custom input is empty!
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makeBasePreferencesProps({
            activeSection: 'mineru',
          }),
        ),
      );
    });
    await flushMicrotasks();

    const cacheInput = container.querySelector('#pq-pref-mineru-cache-dir') as HTMLInputElement | null;
    assert.ok(cacheInput);
    assert.equal(cacheInput.value, '');

    const pruneBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('扫描并清理冗余缓存'),
    ) as HTMLButtonElement | undefined;
    assert.ok(pruneBtn);
    assert.equal(
      pruneBtn.disabled,
      false,
      'MinerU cache prune button must be enabled when default .mineru-cache exists even if custom textbox is empty',
    );

    await act(async () => {
      clickElement(pruneBtn);
    });
    await flushMicrotasks();
    assert.deepEqual(pruneCalls, [{ rootDir: 'C:/data/.mineru-cache', dryRun: true }]);

    // If default cache dir does NOT exist on disk and custom textbox is empty, stay disabled.
    authStatus = {
      ...authStatus,
      mineruCacheDir: { path: 'C:/data/.mineru-cache', exists: false, authorized: true, reason: 'default' },
    };
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makeBasePreferencesProps({
            activeSection: 'general',
          }),
        ),
      );
    });
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makeBasePreferencesProps({
            activeSection: 'mineru',
          }),
        ),
      );
    });
    await flushMicrotasks();
    const pruneBtnWhenMissing = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('扫描并清理冗余缓存'),
    ) as HTMLButtonElement | undefined;
    assert.equal(pruneBtnWhenMissing?.disabled, true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as any).__b1PrefsAuthStatus;
    delete (globalThis as any).__b1PruneMineru;
    delete (globalThis as any).__b1TestEmbedding;
    delete (globalThis as any).__b1PrefsToasts;
  }
});

function makeCatalogPaper(
  id: string,
  mineruStatus?: 'parsed' | 'missing' | 'unknown',
) {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2025',
    publication: null,
    doi: null,
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: 1,
    updatedAt: 1,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [
      {
        id: `att-${id}`,
        paperId: id,
        kind: 'pdf',
        originalPath: null,
        storedPath: `C:/library/${id}.pdf`,
        relativePath: `${id}.pdf`,
        fileName: `${id}.pdf`,
        mimeType: 'application/pdf',
        fileSize: 1024,
        contentHash: null,
        createdAt: 1,
        missing: false,
      },
    ],
    ragEnabled: true,
    ...(mineruStatus !== undefined ? { mineruStatus } : {}),
  };
}

test('RAG-08: useLibraryCatalog consumes SQL mineruStatus with zero paths_exist probes when known, and falls back only for unknown/legacy items', async () => {
  const { useLibraryCatalog } = await catalogHookPromise;
  dom.window.localStorage.clear();

  const pathsExistCalls: string[][] = [];
  let catalogPapers = [
    makeCatalogPaper('p-sql-parsed', 'parsed'),
    makeCatalogPaper('p-sql-missing', 'missing'),
  ];

  const categories = [
    {
      id: 'cat-all',
      name: 'All',
      parentId: null,
      sortOrder: 0,
      isSystem: true,
      systemKey: 'all',
      createdAt: 1,
      updatedAt: 1,
      paperCount: 2,
    },
  ];

  (globalThis as any).__b1PathsExist = (paths: string[]) => {
    pathsExistCalls.push(paths);
    return paths.map((p) => p.includes('p-unknown'));
  };
  (globalThis as any).__b1LibInit = () => ({
    settings: {
      storageDir: 'C:/library',
      zoteroLocalDataDir: '',
      importMode: 'copy',
      autoRenameFiles: true,
      fileNamingRule: '{title}',
      createCategoryFolders: false,
      folderWatchEnabled: false,
      preserveOriginalPath: true,
      openAlexEnabled: true,
      openAlexApiKey: '',
      openAlexMailto: '',
    },
    categories,
  });
  (globalThis as any).__b1LibQuery = () => ({
    papers: catalogPapers,
    total: catalogPapers.length,
    offset: 0,
    limit: 500,
    ragStatusAvailable: true,
  });
  (globalThis as any).__b1LibAll = () => catalogPapers;
  (globalThis as any).__b1LibCats = () => categories;

  let latestCatalog: any = null;
  const stableL = (zh: string) => zh;

  function Harness() {
    latestCatalog = useLibraryCatalog({
      demoLibrary: null,
      mineruCacheDir: 'C:/data/.mineru-cache',
      autoLoadSiblingJson: false,
      l: stableL,
    });
    return null;
  }

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    // 1. All papers have known SQL mineruStatus ('parsed' / 'missing') -> ZERO paths_exist IPC calls!
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    await flushMicrotasks(5);

    assert.equal(pathsExistCalls.length, 0, 'SQL-known catalog must issue ZERO paths_exist IPC calls');
    assert.equal(latestCatalog.paperStatuses['p-sql-parsed']?.mineruParsed, true);
    assert.equal(latestCatalog.paperStatuses['p-sql-parsed']?.checkingMineru, false);
    assert.equal(latestCatalog.paperStatuses['p-sql-missing']?.mineruParsed, false);
    assert.equal(latestCatalog.paperStatuses['p-sql-missing']?.checkingMineru, false);

    // 2. Mixed batch: SQL-known + 'unknown' + legacy paper lacking mineruStatus -> probe ONLY unknown & legacy!
    const mixedPapers = [
      makeCatalogPaper('p-sql-parsed-2', 'parsed'),
      makeCatalogPaper('p-unknown', 'unknown'),
      makeCatalogPaper('p-legacy-no-field'),
    ];
    await act(async () => {
      await latestCatalog.refreshMineruStatusesForPapers(mixedPapers);
    });
    await flushMicrotasks(3);

    assert.equal(pathsExistCalls.length, 1, 'fallback probe should run once for unknown + legacy papers');
    const probedPaths = pathsExistCalls[0];
    assert.equal(
      probedPaths.some((p) => p.includes('p-sql-parsed-2')),
      false,
      'SQL-known paper must never be probed via paths_exist',
    );
    assert.equal(
      probedPaths.some((p) => p.includes('p-unknown')),
      true,
      'unknown paper must fall back to paths_exist',
    );
    assert.equal(
      probedPaths.some((p) => p.includes('p-legacy-no-field')),
      true,
      'legacy paper without mineruStatus field must fall back to paths_exist',
    );
    assert.equal(latestCatalog.paperStatuses['p-sql-parsed-2']?.mineruParsed, true);
    assert.equal(latestCatalog.paperStatuses['p-unknown']?.mineruParsed, true);
    assert.equal(latestCatalog.paperStatuses['p-legacy-no-field']?.mineruParsed, false);

    // 3. Live native event updates status cleanly.
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.CustomEvent('paperquay:native-mineru-status-updated', {
          detail: { paperId: 'p-sql-missing', mineruParsed: true },
        }),
      );
    });
    await flushMicrotasks(2);
    assert.equal(latestCatalog.paperStatuses['p-sql-missing']?.mineruParsed, true);

    // 4. Deleting a paper detected during refreshAll removes its localStorage history shard.
    dom.window.localStorage.setItem(
      'paper-reader-paper-history-v2:native-library:p-sql-missing',
      JSON.stringify({ workspaceId: 'native-library:p-sql-missing', qaSessions: [] }),
    );
    catalogPapers = [makeCatalogPaper('p-sql-parsed', 'parsed')];
    await act(async () => {
      await latestCatalog.refreshAll();
    });
    await flushMicrotasks(3);
    assert.equal(
      dom.window.localStorage.getItem('paper-reader-paper-history-v2:native-library:p-sql-missing'),
      null,
      'refreshAll must prune localStorage history shard for papers removed from the library',
    );
    assert.equal(latestCatalog.paperStatuses['p-sql-missing'], undefined);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as any).__b1PathsExist;
    delete (globalThis as any).__b1LibInit;
    delete (globalThis as any).__b1LibQuery;
    delete (globalThis as any).__b1LibAll;
    delete (globalThis as any).__b1LibCats;
  }
});
