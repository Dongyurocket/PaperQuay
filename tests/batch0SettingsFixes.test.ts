import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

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
  'ChevronDown',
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
  'Plus',
  'RefreshCw',
  'ScanText',
  'Settings2',
  'TestTube2',
  'Trash2',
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
        name: 'batch0-settings-fixtures',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            mocks[args.path]
              ? { path: args.path, namespace: 'batch0-settings-fixture' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'batch0-settings-fixture' }, (args) => ({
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

const modelsSectionModulePromise = loadBundle(
  'src/features/reader/readerPreferencesModelsSection.tsx',
  {
    'lucide-react': LUCIDE_ICONS.map((icon) => `export const ${icon} = () => null;`).join('\n'),
    '../../i18n/uiLanguage': `export const useAppLocale = () => 'zh-CN';
      export const useLocaleText = () => (zh) => zh;`,
  },
);

const preferencesContentModulePromise = loadBundle(
  'src/features/reader/readerPreferencesContent.tsx',
  {
    'lucide-react': LUCIDE_ICONS.map((icon) => `export const ${icon} = () => null;`).join('\n'),
    '../../services/desktop': `export const listApprovedRoots = async () => ({ roots: [] });
      export const revokeApprovedRoot = async () => ({ revoked: true, roots: [] });
      export const getPathAuthorizationStatus = async () => null;
      export const openExternalUrl = async () => {};
      export const pruneMineruCacheOrphans = async () => ({ orphanCount: 0 });
      export const selectDirectory = async () => null;`,
    '../../services/notes': `export const getNotesVaultSettings = async () => ({ dir: '', updatedAtMs: 0 });
      export const updateNotesVaultSettings = async (settings) => ({ dir: settings.dir, updatedAtMs: 1 });`,
    '../../services/rag': 'export const testRagEmbeddingEndpoint = async () => ({ ok: true });',
    '../../services/summarySource': "export const resolveSummaryOutputLanguage = () => 'zh-CN';",
    '../../services/translation': "export const translateTextMicrosoftFree = async () => 'ok';",
    '../../app/settings/BackupTransferSection': 'export const BackupTransferSection = () => null;',
    './readerPreferencesModelsSection': 'export const ReaderPreferencesModelsSection = () => null;',
    './PdfNamingSettingsSection': 'export default function PdfNamingSettingsSection() { return null; }',
    '../../app/settings/McpSettingsSection': 'export const McpSettingsSection = () => null;',
    '../../app/settings/UpdateSettingsSection': 'export const UpdateSettingsSection = () => null;',
    '../../ui/confirmHost': 'export const confirmAction = async () => true;',
    '../../ui/toast': 'export const toast = () => {};',
    '../../i18n/uiLanguage': `export const useAppLocale = () => 'zh-CN';
      export const useLocaleText = () => (zh) => zh;`,
  },
);

function setControlValue(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const proto = Object.getPrototypeOf(element);
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeBaseSettings(overrides: Record<string, unknown> = {}) {
  return {
    uiLanguage: 'zh-CN',
    notesVaultAutoSyncEnabled: false,
    notesVaultAutoSyncIntervalMinutes: 30,
    noteCitationStyle: 'gbt7714',
    mineruCacheDir: '',
    remotePdfDownloadDir: '',
    embeddingBaseUrl: '',
    embeddingModel: '',
    embeddingDimensions: 1536,
    embeddingRequestTimeoutSeconds: 30,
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
    ragSourceMode: 'hybrid',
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
    ...overrides,
  };
}

function makePreferencesProps(overrides: Record<string, unknown> = {}) {
  const noop = () => {};
  return {
    activeSection: overrides.activeSection ?? 'summaryQa',
    l: <T,>(zh: T) => zh,
    settingsState: {
      settings: overrides.settings ?? makeBaseSettings(),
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
      embeddingApiKey: '',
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

test('SET-01: ReaderPreferencesModelsSection renders exactly one Tool Calling selector per model preset card', async () => {
  const { ReaderPreferencesModelsSection } = await modelsSectionModulePromise;
  const presetChanges: Array<{ presetId: string; patch: Record<string, unknown> }> = [];

  const presets = [
    {
      id: 'preset-1',
      label: 'DeepSeek Chat',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test-1',
      model: 'deepseek-chat',
      apiMode: 'chat_completions',
      supportsTools: 'auto',
      supportsVision: false,
    },
    {
      id: 'preset-2',
      label: 'GPT-4o',
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-test-2',
      model: 'gpt-4o',
      apiMode: 'responses',
      supportsTools: 'on',
      supportsVision: true,
    },
  ];

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        React.createElement(ReaderPreferencesModelsSection, {
          active: true,
          l: <T,>(zh: T) => zh,
          uiLanguage: 'zh-CN',
          settings: makeBaseSettings(),
          qaModelPresets: presets,
          onSettingChange: () => {},
          onListLlmModels: async () => ({ endpoint: '', models: [] }),
          onTestLlmConnection: async () => ({
            ok: true,
            endpoint: '',
            model: '',
            latencyMs: 1,
            message: 'ok',
          }),
          onQaModelPresetAdd: () => {},
          onQaModelPresetRemove: () => {},
          onQaModelPresetChange: (presetId: string, patch: Record<string, unknown>) => {
            presetChanges.push({ presetId, patch });
          },
        }),
      );
    });

    const toolCallingLabels = Array.from(container.querySelectorAll('div')).filter(
      (node) => node.childNodes.length === 1 && node.textContent?.trim() === '工具调用能力',
    );
    assert.equal(
      toolCallingLabels.length,
      presets.length,
      'each model preset card must render exactly one Tool Calling selector',
    );

    const firstSelect = toolCallingLabels[0].parentElement?.querySelector(
      'select',
    ) as HTMLSelectElement | null;
    assert.ok(firstSelect, 'Tool Calling label must accompany its select element');
    assert.equal(firstSelect.value, 'auto');

    await act(async () => {
      setControlValue(firstSelect, 'off');
    });

    assert.deepEqual(presetChanges, [{ presetId: 'preset-1', patch: { supportsTools: 'off' } }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('SET-01: qaMaxRounds range slider and numeric readout sit inside a single flex row', async () => {
  const { ReaderPreferencesContent } = await preferencesContentModulePromise;
  const changes: Array<[string, unknown]> = [];

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makePreferencesProps({
            activeSection: 'summaryQa',
            settings: makeBaseSettings({ qaMaxRounds: 4, qaRetrievalMode: 'adaptive', localRagEnabled: true }),
            onSettingChange: (key: string, value: unknown) => {
              changes.push([key, value]);
            },
          }),
        ),
      );
    });

    const slider = container.querySelector('#pq-pref-qa-max-rounds') as HTMLInputElement | null;
    assert.ok(slider, 'qaMaxRounds range input must render');
    const rowWrapper = slider.parentElement;
    assert.ok(rowWrapper, 'slider must have a wrapper element');
    assert.equal(rowWrapper.classList.contains('flex'), true);
    assert.equal(rowWrapper.classList.contains('items-center'), true);
    assert.equal(rowWrapper.classList.contains('gap-2.5'), true);

    const readout = rowWrapper.querySelector('span');
    assert.ok(readout, 'numeric readout span must sit alongside the slider in the flex wrapper');
    assert.equal(readout.textContent?.trim(), '4');

    await act(async () => {
      setControlValue(slider, '6');
    });
    assert.deepEqual(changes, [['qaMaxRounds', 6]]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('SET-01: editing custom research skill id keeps the card mounted and focused, and protects dirty drafts from external refreshes', async () => {
  const { ReaderPreferencesContent } = await preferencesContentModulePromise;
  const initialSkill = {
    id: 'alpha-mode',
    command: '/alpha',
    slashCommand: '/alpha',
    label: 'Alpha Mode',
    labelEn: 'Alpha Mode',
    summary: 'Initial summary',
    version: '1.0.0',
    allowedScopes: ['current'],
    recommendedRetrievalMode: 'single',
    minLocatorLevel: 'structure-grounded',
    noteExportPageKind: 'qa',
    outputMode: 'markdown',
    promptDelta: 'Compare methods with exact citations.',
    custom: true,
  };

  let currentSettings: Record<string, unknown> = makeBaseSettings({
    qaCustomResearchSkills: [initialSkill],
  });
  const committedSkillsHistory: unknown[] = [];

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  const renderWithSettings = async (nextSettings: Record<string, unknown>) => {
    currentSettings = nextSettings;
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makePreferencesProps({
            activeSection: 'summaryQa',
            settings: currentSettings,
            onSettingChange: (key: string, value: unknown) => {
              if (key === 'qaCustomResearchSkills') {
                committedSkillsHistory.push(value);
                currentSettings = {
                  ...currentSettings,
                  qaCustomResearchSkills: value,
                };
              }
            },
          }),
        ),
      );
    });
  };

  try {
    await renderWithSettings(currentSettings);

    const idInputBefore = container.querySelector('input[placeholder="id"]') as HTMLInputElement | null;
    assert.ok(idInputBefore, 'custom research skill id input must render');
    assert.equal(idInputBefore.value, 'alpha-mode');

    // Focus the id input and edit it through valid and invalid states while simulating parent re-renders.
    idInputBefore.focus();
    assert.equal(document.activeElement, idInputBefore);

    await act(async () => {
      setControlValue(idInputBefore, 'alpha-mode-2');
    });
    // Echo the committed settings back with a fresh array reference (as appSettingsCache does).
    await renderWithSettings({
      ...currentSettings,
      qaCustomResearchSkills: JSON.parse(JSON.stringify(currentSettings.qaCustomResearchSkills)),
    });

    const idInputAfterValid = container.querySelector('input[placeholder="id"]') as HTMLInputElement | null;
    assert.equal(
      idInputAfterValid,
      idInputBefore,
      'editing skill id must not unmount/remount the card or input DOM node',
    );
    assert.equal(
      document.activeElement,
      idInputBefore,
      'focus must remain on the id input while editing',
    );
    assert.equal(committedSkillsHistory.length, 1);

    // Type a temporarily invalid id (making the draft dirty/unsaved).
    await act(async () => {
      setControlValue(idInputBefore, 'A');
    });
    assert.equal(committedSkillsHistory.length, 1, 'invalid draft must not commit');

    // Simulate an external settings refresh with a new array reference while the draft is dirty.
    await renderWithSettings({
      ...currentSettings,
      qaMaxRounds: 5,
      qaCustomResearchSkills: [
        {
          ...initialSkill,
          id: 'external-other',
          command: '/external-other',
        },
      ],
    });

    const idInputAfterExternal = container.querySelector('input[placeholder="id"]') as HTMLInputElement | null;
    assert.equal(idInputAfterExternal, idInputBefore, 'dirty draft card must remain mounted');
    assert.equal(
      idInputAfterExternal?.value,
      'A',
      'external settings refresh must not wipe unsaved dirty edits',
    );

    // Click "新增" to append another unsaved draft (empty promptDelta -> dirty).
    const addButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === '新增',
    );
    assert.ok(addButton, 'Add custom skill button must exist');
    await act(async () => {
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    assert.equal(container.querySelectorAll('input[placeholder="id"]').length, 2);

    // Another external settings refresh must still preserve both drafts.
    await renderWithSettings({
      ...currentSettings,
      qaMaxRounds: 3,
      qaCustomResearchSkills: [initialSkill],
    });
    assert.equal(
      container.querySelectorAll('input[placeholder="id"]').length,
      2,
      'external settings refresh must not wipe a newly added unsaved draft',
    );

    // Delete the newly added invalid card and fix the first card's id so the draft becomes clean again.
    const deleteButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === '删除',
    );
    assert.equal(deleteButtons.length, 2);
    await act(async () => {
      deleteButtons[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      setControlValue(idInputBefore, 'beta-mode');
    });
    assert.equal(committedSkillsHistory.length, 2, 'valid state after fix must commit');

    // Once clean (no unsaved local edits), a genuine external settings update should sync normally.
    await renderWithSettings({
      ...currentSettings,
      qaCustomResearchSkills: [
        {
          ...initialSkill,
          id: 'synced-external',
          command: '/synced-external',
        },
      ],
    });
    const syncedInputs = container.querySelectorAll('input[placeholder="id"]');
    assert.equal(syncedInputs.length, 1);
    assert.equal((syncedInputs[0] as HTMLInputElement).value, 'synced-external');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('CORE-03 UI: OpenAlex API key uses masked password input bound to encrypted secret prop, never plaintext librarySettings', async () => {
  const { ReaderPreferencesContent } = await preferencesContentModulePromise;
  const secretUpdates: string[] = [];
  const libraryPatches: Array<Record<string, unknown>> = [];

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makePreferencesProps({
            activeSection: 'library',
            openAlexApiKey: 'oa-secret-from-encrypted-store',
            librarySettings: {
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
              openAlexApiKey: 'stale-plaintext-key-must-be-ignored',
              openAlexMailto: 'researcher@example.edu',
            },
            onOpenAlexApiKeyChange: (nextValue: string) => {
              secretUpdates.push(nextValue);
            },
            onNativeLibrarySettingsChange: (patch: Record<string, unknown>) => {
              libraryPatches.push(patch);
            },
          }),
        ),
      );
    });

    const apiKeyInput = container.querySelector('#pq-pref-openalex-api-key') as HTMLInputElement | null;
    assert.ok(apiKeyInput, 'OpenAlex API key input must render in library section');
    assert.equal(apiKeyInput.type, 'password', 'OpenAlex API key input must stay masked as password');
    assert.equal(apiKeyInput.getAttribute('autocomplete'), 'off');
    assert.equal(
      apiKeyInput.value,
      'oa-secret-from-encrypted-store',
      'OpenAlex API key must read from encrypted appSettings secret prop rather than plaintext librarySettings',
    );

    await act(async () => {
      setControlValue(apiKeyInput, 'oa-updated-secret');
    });

    assert.deepEqual(secretUpdates, ['oa-updated-secret']);
    assert.deepEqual(
      libraryPatches,
      [],
      'updating OpenAlex API key must NOT write plaintext openAlexApiKey back into librarySettings',
    );

    // Editing mailto still updates librarySettings normally.
    const mailtoInput = container.querySelector('#pq-pref-openalex-mailto') as HTMLInputElement | null;
    assert.ok(mailtoInput, 'OpenAlex mailto input must render');
    await act(async () => {
      setControlValue(mailtoInput, 'lab@example.edu');
    });
    assert.deepEqual(libraryPatches, [{ openAlexMailto: 'lab@example.edu' }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});


test('selecting a custom overview language focuses the input and saves the entered language', async () => {
  const { ReaderPreferencesContent } = await preferencesContentModulePromise;
  const changes: Array<[string, unknown]> = [];
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(React.createElement(ReaderPreferencesContent, makePreferencesProps({
      activeSection: 'summaryQa',
      onSettingChange: (key: string, value: unknown) => changes.push([key, value]),
    }))));
    const selector = container.querySelector('select[aria-label="概览输出语言预设"]') as HTMLSelectElement;
    await act(async () => setControlValue(selector, 'custom'));
    const input = container.querySelector('input[aria-label="自定义概览输出语言"]') as HTMLInputElement;
    assert.ok(input);
    assert.equal(document.activeElement, input);
    assert.equal(selector.value, 'custom');
    await act(async () => setControlValue(input, 'Español'));
    assert.deepEqual(changes[changes.length - 1], ['summaryOutputLanguage', 'Español']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
