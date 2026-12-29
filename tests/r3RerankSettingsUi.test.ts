import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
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
  'KeyboardEvent',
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

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export * from './src/features/reader/readerShared.ts';
      export * from './src/app/settings/appSettingsCache.ts';
      export { testRagRerankEndpoint } from './src/services/desktop.ts';
      export { ReaderPreferencesContent } from './src/features/reader/readerPreferencesContent.tsx';
      export { default as ReaderPreferencesWindow } from './src/features/reader/ReaderPreferencesWindow.tsx';
    `,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'lucide-react'],
  define: {
    'import.meta.hot': 'undefined',
    'import.meta.url': JSON.stringify(import.meta.url),
  },
  loader: { '.css': 'empty' },
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'r3-rerank-settings-ui-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/readerPreferencesModelsSection$/ }, () => ({
          path: 'models-section',
          namespace: 'r3-ui-mock',
        }));
        builder.onLoad({ filter: /^models-section$/, namespace: 'r3-ui-mock' }, () => ({
          loader: 'js',
          contents: 'export const ReaderPreferencesModelsSection = () => null;',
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

const {
  DEFAULT_SETTINGS,
  DEFAULT_SECRETS,
  DEFAULT_RERANK_TOP_N,
  MIN_RERANK_TOP_N,
  MAX_RERANK_TOP_N,
  RERANK_PROVIDERS,
  RERANK_PROVIDER_PRESETS,
  buildRerankProviderOptions,
  normalizeReaderSettings,
  normalizeRerankProvider,
  normalizeRerankTopN,
  loadSecrets,
  mergeReaderConfigWithDefaults,
  SECRETS_STORAGE_KEY,
  hydrateAppSettings,
  resetAppSettingsCache,
  primeAppSettingsCache,
  getAppSettingsSnapshot,
  getAppSettingsSecretsSnapshot,
  patchAppSettingsAndSync,
  patchAppSettingsSecretsAndSync,
  testRagRerankEndpoint,
  ReaderPreferencesContent,
  ReaderPreferencesWindow,
} = mod.exports;

function setControlValue(
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) {
  const proto = Object.getPrototypeOf(element);
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

function clickElement(element: Element) {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function hasAccessibleName(control: HTMLElement, root: ParentNode): boolean {
  if (control.getAttribute('aria-label')?.trim()) return true;
  const labelledBy = control.getAttribute('aria-labelledby')?.trim();
  if (labelledBy) {
    const resolved = labelledBy
      .split(/\s+/)
      .map((id) => root.querySelector(`[id="${id}"]`)?.textContent?.trim() ?? '')
      .join(' ')
      .trim();
    if (resolved) return true;
  }
  const id = control.getAttribute('id')?.trim();
  if (id) {
    const label = root.querySelector(`label[for="${id}"]`);
    if (label?.textContent?.trim()) return true;
  }
  const wrappingLabel = control.closest('label');
  if (wrappingLabel?.textContent?.trim()) return true;
  return false;
}

function makePreferencesProps(overrides: {
  activeSection?: string;
  uiLanguage?: 'zh-CN' | 'en-US';
  settings?: Record<string, unknown>;
  rerankApiKey?: string;
  onSettingChange?: (key: string, value: unknown) => void;
  onRerankApiKeyChange?: (value: string) => void;
} = {}) {
  const noop = () => {};
  const uiLanguage = overrides.uiLanguage ?? 'zh-CN';
  const l = <T,>(zh: T, en: T) => (uiLanguage === 'en-US' ? en : zh);

  return {
    activeSection: overrides.activeSection ?? 'models',
    l,
    settingsState: {
      settings: {
        ...DEFAULT_SETTINGS,
        uiLanguage,
        ...(overrides.settings ?? {}),
      },
      onSettingChange: overrides.onSettingChange ?? noop,
      onSelectMineruCacheDir: noop,
      onSelectRemotePdfDownloadDir: noop,
    },
    libraryContext: {
      librarySettings: null,
      zoteroLocalDataDir: '',
      zoteroApiKey: '',
      zoteroUserId: '',
      libraryLoading: false,
      onNativeLibrarySettingsChange: noop,
      onSelectLibraryStorageDir: noop,
      onSelectTranslatedPdfStorageDir: noop,
      onZoteroLocalDataDirChange: noop,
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
      summaryApiKey: '',
      embeddingApiKey: '',
      rerankApiKey: overrides.rerankApiKey,
      qaModelPresets: [],
      onMineruApiTokenChange: noop,
      onSummaryApiKeyChange: noop,
      onEmbeddingApiKeyChange: noop,
      onRerankApiKeyChange: overrides.onRerankApiKeyChange,
      onListLlmModels: async () => ({ endpoint: '', models: [] }),
      onTestLlmConnection: async () => ({ ok: true, endpoint: '', model: '', latencyMs: 1, message: 'ok' }),
      onQaModelPresetAdd: noop,
      onQaModelPresetRemove: noop,
      onQaModelPresetChange: noop,
    },
    translationState: {
      translationApiKey: '',
      onTranslationApiKeyChange: noop,
    },
    batchActions: {
      batchMineruProgress: { running: false, paused: false, cancelRequested: false, total: 0, completed: 0, succeeded: 0, skipped: 0, failed: 0, currentLabel: '' },
      batchSummaryProgress: { running: false, paused: false, cancelRequested: false, total: 0, completed: 0, succeeded: 0, skipped: 0, failed: 0, currentLabel: '' },
      onBatchMineruParse: noop,
      onBatchGenerateSummaries: noop,
      onToggleBatchMineruPause: noop,
      onCancelBatchMineru: noop,
      onToggleBatchSummaryPause: noop,
      onCancelBatchSummary: noop,
    },
    ragState: {},
  };
}

// ===========================================================================
// 1. Defaults, Normalization, and Secrets Separation
// ===========================================================================

test('DEFAULT_SETTINGS, DEFAULT_SECRETS, and normalization enforce the locked Reranker contract', () => {
  assert.deepEqual(RERANK_PROVIDERS, ['siliconflow', 'dashscope', 'cohere', 'jina', 'custom']);
  assert.equal(DEFAULT_RERANK_TOP_N, 8);
  assert.equal(MIN_RERANK_TOP_N, 1);
  assert.equal(MAX_RERANK_TOP_N, 30);

  // Exact 6 default settings keys.
  assert.equal(DEFAULT_SETTINGS.rerankEnabled, false);
  assert.equal(DEFAULT_SETTINGS.rerankProvider, 'siliconflow');
  assert.equal(DEFAULT_SETTINGS.rerankBaseUrl, '');
  assert.equal(DEFAULT_SETTINGS.rerankModel, '');
  assert.equal(DEFAULT_SETTINGS.rerankLlmFallbackEnabled, false);
  assert.equal(DEFAULT_SETTINGS.rerankTopN, 8);
  assert.equal('rerankApiKey' in DEFAULT_SETTINGS, false, 'rerankApiKey must NEVER live in DEFAULT_SETTINGS');

  // Exact 1 new secret key.
  assert.equal(DEFAULT_SECRETS.rerankApiKey, '');

  // Provider normalization.
  for (const provider of ['siliconflow', 'dashscope', 'cohere', 'jina', 'custom'] as const) {
    assert.equal(normalizeRerankProvider(provider), provider);
    assert.equal(normalizeRerankProvider(`  ${provider.toUpperCase()}  `), provider);
  }
  assert.equal(normalizeRerankProvider('openai-compatible'), 'custom');
  assert.equal(normalizeRerankProvider('unknown-vendor'), 'siliconflow');
  assert.equal(normalizeRerankProvider(null), 'siliconflow');

  // Top-N clamping to 1..30.
  assert.equal(normalizeRerankTopN(undefined), 8);
  assert.equal(normalizeRerankTopN(null), 8);
  assert.equal(normalizeRerankTopN(''), 8);
  assert.equal(normalizeRerankTopN(true), 8);
  assert.equal(normalizeRerankTopN(Number.NaN), 8);
  assert.equal(normalizeRerankTopN(-10), 1);
  assert.equal(normalizeRerankTopN(0), 1);
  assert.equal(normalizeRerankTopN(1), 1);
  assert.equal(normalizeRerankTopN(12), 12);
  assert.equal(normalizeRerankTopN(30), 30);
  assert.equal(normalizeRerankTopN(99), 30);

  // Full normalizeReaderSettings sanitization.
  const normalized = normalizeReaderSettings({
    rerankEnabled: true,
    rerankProvider: 'dashscope',
    rerankBaseUrl: '  https://dashscope.aliyuncs.com/compatible-api/v1/reranks  ',
    rerankModel: '  qwen3-rerank  ',
    rerankLlmFallbackEnabled: true,
    rerankTopN: 45,
  });
  assert.equal(normalized.rerankEnabled, true);
  assert.equal(normalized.rerankProvider, 'dashscope');
  assert.equal(normalized.rerankBaseUrl, 'https://dashscope.aliyuncs.com/compatible-api/v1/reranks');
  assert.equal(normalized.rerankModel, 'qwen3-rerank');
  assert.equal(normalized.rerankLlmFallbackEnabled, true);
  assert.equal(normalized.rerankTopN, 30);

  const sanitizedInvalid = normalizeReaderSettings({
    rerankEnabled: 'yes' as any,
    rerankProvider: 'bogus' as any,
    rerankBaseUrl: 123 as any,
    rerankModel: null as any,
    rerankLlmFallbackEnabled: 1 as any,
    rerankTopN: -5,
  });
  assert.equal(sanitizedInvalid.rerankEnabled, false);
  assert.equal(sanitizedInvalid.rerankProvider, 'siliconflow');
  assert.equal(sanitizedInvalid.rerankBaseUrl, '');
  assert.equal(sanitizedInvalid.rerankModel, '');
  assert.equal(sanitizedInvalid.rerankLlmFallbackEnabled, false);
  assert.equal(sanitizedInvalid.rerankTopN, 1);

  // Bilingual provider option labels.
  assert.equal(buildRerankProviderOptions('zh-CN').length, 5);
  assert.equal(buildRerankProviderOptions('en-US').length, 5);
  assert.equal(RERANK_PROVIDER_PRESETS.siliconflow.defaultBaseUrl, 'https://api.siliconflow.cn/v1/rerank');
  assert.equal(RERANK_PROVIDER_PRESETS.siliconflow.defaultModel, 'Qwen/Qwen3-Reranker-4B');
  assert.equal(
    RERANK_PROVIDER_PRESETS.dashscope.defaultBaseUrl,
    'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
  );
  assert.equal(RERANK_PROVIDER_PRESETS.dashscope.defaultModel, 'qwen3-rerank');
});

test('rerankApiKey loads, merges, and syncs exclusively via secrets patch without polluting settings', async (t) => {
  dom.window.localStorage.setItem(
    SECRETS_STORAGE_KEY,
    JSON.stringify({ rerankApiKey: '  sk-rerank-legacy  ' }),
  );
  t.after(() => {
    dom.window.localStorage.removeItem(SECRETS_STORAGE_KEY);
    Reflect.deleteProperty(window, 'paperquay');
    resetAppSettingsCache();
  });

  const loaded = loadSecrets();
  assert.equal(loaded.rerankApiKey, 'sk-rerank-legacy');

  const merged = mergeReaderConfigWithDefaults(
    {
      version: 2,
      settings: { rerankEnabled: true, rerankTopN: 15 },
      secrets: { rerankApiKey: 'sk-rerank-merged' },
    },
    DEFAULT_SETTINGS,
    DEFAULT_SECRETS,
    {
      executableDir: 'C:/app',
      configPath: 'C:/app/config.json',
      mineruCacheDir: 'C:/app/cache',
      remotePdfDownloadDir: 'C:/app/pdfs',
    },
  );
  assert.equal(merged.settings.rerankEnabled, true);
  assert.equal(merged.settings.rerankTopN, 15);
  assert.equal(merged.secrets?.rerankApiKey, 'sk-rerank-merged');
  assert.equal('rerankApiKey' in merged.settings, false);

  const ipcCalls: Array<{ command: string; args: Record<string, any> }> = [];
  const state = {
    version: 2,
    revision: 1,
    settings: {} as Record<string, unknown>,
    secrets: { rerankApiKey: '' } as Record<string, unknown>,
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1,
  };
  Object.defineProperty(window, 'paperquay', {
    configurable: true,
    value: {
      async invoke(command: string, args: Record<string, any> = {}) {
        ipcCalls.push({ command, args });
        if (command === 'app_settings_get') {
          return {
            version: state.version,
            revision: state.revision,
            settings: { ...state.settings },
            zoteroLocalDataDir: state.zoteroLocalDataDir,
            leftSidebarCollapsed: state.leftSidebarCollapsed,
            updatedAt: state.updatedAt,
          };
        }
        if (command === 'app_settings_get_secrets') {
          return { ...state.secrets };
        }
        if (command === 'app_settings_patch') {
          state.settings = { ...state.settings, ...(args.patch ?? {}) };
          state.revision += 1;
          return { ok: true, ...state, settings: { ...state.settings } };
        }
        if (command === 'app_settings_patch_secrets') {
          state.secrets = { ...state.secrets, ...(args.patch ?? {}) };
          state.revision += 1;
          return { ok: true, ...state, settings: { ...state.settings } };
        }
        throw new Error(`Unexpected IPC command: ${command}`);
      },
    },
  });

  resetAppSettingsCache();
  await hydrateAppSettings();

  assert.equal((await patchAppSettingsSecretsAndSync({ rerankApiKey: 'sk-rerank-live' })).ok, true);
  assert.equal((await patchAppSettingsAndSync({ rerankEnabled: true, rerankTopN: 10 })).ok, true);

  assert.equal(getAppSettingsSecretsSnapshot()?.rerankApiKey, 'sk-rerank-live');
  assert.equal(getAppSettingsSnapshot()?.settings.rerankEnabled, true);
  assert.equal(getAppSettingsSnapshot()?.settings.rerankTopN, 10);

  const settingsPatchCalls = ipcCalls.filter((call) => call.command === 'app_settings_patch');
  const secretsPatchCalls = ipcCalls.filter((call) => call.command === 'app_settings_patch_secrets');
  assert.equal(secretsPatchCalls.length, 1);
  assert.deepEqual(secretsPatchCalls[0].args.patch, { rerankApiKey: 'sk-rerank-live' });
  assert.equal(settingsPatchCalls.length, 1);
  assert.equal('rerankApiKey' in settingsPatchCalls[0].args.patch, false);
});

// ===========================================================================
// 2. Desktop IPC Wrapper (`testRagRerankEndpoint`)
// ===========================================================================

test('desktop.ts testRagRerankEndpoint invokes rag_test_rerank_endpoint with trimmed options and propagates errors', async (t) => {
  const calls: Array<{ command: string; args: Record<string, any> }> = [];
  let nextHandler: (args: Record<string, any>) => unknown = () => ({
    ok: true,
    message: 'Rerank probe succeeded',
    latencyMs: 142,
    provider: 'siliconflow',
    model: 'Qwen/Qwen3-Reranker-4B',
    statusCode: 200,
  });

  Object.defineProperty(window, 'paperquay', {
    configurable: true,
    value: {
      async invoke(command: string, args: Record<string, any>) {
        calls.push({ command, args });
        return nextHandler(args);
      },
    },
  });
  t.after(() => Reflect.deleteProperty(window, 'paperquay'));

  const result = await testRagRerankEndpoint({
    provider: 'siliconflow',
    baseUrl: '  https://api.siliconflow.cn/v1/rerank  ',
    apiKey: '  sk-test-rerank  ',
    model: '  Qwen/Qwen3-Reranker-4B  ',
    timeoutSeconds: 15,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'rag_test_rerank_endpoint');
  assert.deepEqual(calls[0].args, {
    options: {
      provider: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1/rerank',
      apiKey: 'sk-test-rerank',
      model: 'Qwen/Qwen3-Reranker-4B',
      timeoutSeconds: 15,
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.latencyMs, 142);
  assert.equal(result.statusCode, 200);

  nextHandler = () => {
    throw new Error('HTTP 401 Unauthorized');
  };
  await assert.rejects(
    () =>
      testRagRerankEndpoint({
        provider: 'cohere',
        baseUrl: 'https://api.cohere.com/v2/rerank',
        apiKey: 'bad-key',
        model: 'rerank-v3.5',
      }),
    /HTTP 401 Unauthorized/,
  );
});

// ===========================================================================
// 3. Settings UI Rendering (ZH & EN), A11y, Provider Hints, Secrets, & Test Flow
// ===========================================================================

test('Retrieval Reranker settings UI renders cleanly in Chinese and English with accessible labels and controls', async (t) => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  // Render in Chinese under `models` section.
  await act(async () => {
    root.render(React.createElement(ReaderPreferencesContent, makePreferencesProps({
      activeSection: 'models',
      uiLanguage: 'zh-CN',
      settings: { rerankEnabled: true },
      rerankApiKey: 'sk-rerank-zh',
    })));
  });

  assert.match(container.textContent ?? '', /检索重排（Reranker）/);
  assert.match(container.textContent ?? '', /启用检索重排/);
  assert.match(container.textContent ?? '', /未配置重排 API 时启用 LLM 列表重排降级/);
  assert.match(container.textContent ?? '', /无缝回退到 RRF/);
  assert.match(container.textContent ?? '', /加密保存/);

  // Every input/select/textarea in the section must have an accessible name.
  const zhControls = Array.from(
    container.querySelectorAll<HTMLElement>('input:not([type="hidden"]), select, textarea'),
  );
  assert.ok(zhControls.length > 0);
  for (const control of zhControls) {
    assert.equal(
      hasAccessibleName(control, container),
      true,
      `unlabeled control in models(zh-CN): ${control.outerHTML}`,
    );
  }

  // API key input must default to password type and toggle visibility cleanly.
  const apiKeyInput = container.querySelector('#pq-pref-rerank-api-key') as HTMLInputElement | null;
  assert.ok(apiKeyInput);
  assert.equal(apiKeyInput.type, 'password');
  assert.equal(apiKeyInput.value, 'sk-rerank-zh');

  const toggleVisibilityBtn = container.querySelector(
    'button[aria-label="显示重排 API Key"]',
  ) as HTMLButtonElement | null;
  assert.ok(toggleVisibilityBtn, 'show/hide toggle button must have accessible aria-label');
  assert.equal(toggleVisibilityBtn.getAttribute('aria-pressed'), 'false');

  await act(async () => {
    clickElement(toggleVisibilityBtn);
  });
  assert.equal(apiKeyInput.type, 'text');
  assert.equal(toggleVisibilityBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(toggleVisibilityBtn.getAttribute('aria-label'), '隐藏重排 API Key');

  await act(async () => {
    clickElement(toggleVisibilityBtn);
  });
  assert.equal(apiKeyInput.type, 'password');

  // Render in English under legacy `embedding` section key as well.
  await act(async () => {
    root.render(React.createElement(ReaderPreferencesContent, makePreferencesProps({
      activeSection: 'embedding',
      uiLanguage: 'en-US',
      settings: { rerankEnabled: true, rerankProvider: 'dashscope' },
      rerankApiKey: 'sk-rerank-en',
    })));
  });

  assert.match(container.textContent ?? '', /Retrieval Reranker/);
  assert.match(container.textContent ?? '', /Enable Retrieval Reranking/);
  assert.match(container.textContent ?? '', /Enable LLM Listwise Rerank Fallback when Rerank API is not configured/);
  assert.match(container.textContent ?? '', /fall back seamlessly to RRF/i);
  assert.match(container.textContent ?? '', /encrypted app secrets/i);

  const enBaseUrlInput = container.querySelector('#pq-pref-rerank-base-url') as HTMLInputElement | null;
  const enModelInput = container.querySelector('#pq-pref-rerank-model') as HTMLInputElement | null;
  assert.equal(
    enBaseUrlInput?.placeholder,
    'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
  );
  assert.equal(enModelInput?.placeholder, 'qwen3-rerank');

  const enControls = Array.from(
    container.querySelectorAll<HTMLElement>('input:not([type="hidden"]), select, textarea'),
  );
  for (const control of enControls) {
    assert.equal(
      hasAccessibleName(control, container),
      true,
      `unlabeled control in embedding(en-US): ${control.outerHTML}`,
    );
  }
});

test('Reranker controls update settings/secrets safely, preserve custom URL on provider switch, and show status feedback on test connection', async (t) => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  const invoked: Array<{ command: string; args: Record<string, any> }> = [];
  let resolveProbe: ((value: any) => void) | null = null;
  let rejectProbe: ((error: Error) => void) | null = null;

  Object.defineProperty(window, 'paperquay', {
    configurable: true,
    value: {
      invoke(command: string, args: Record<string, any>) {
        invoked.push({ command, args });
        if (command === 'rag_test_rerank_endpoint') {
          return new Promise((resolve, reject) => {
            resolveProbe = resolve;
            rejectProbe = reject;
          });
        }
        return Promise.resolve(null);
      },
    },
  });

  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, 'paperquay');
  });

  let currentSettings = { ...DEFAULT_SETTINGS };
  let currentRerankApiKey = '';
  const settingLog: Array<[string, unknown]> = [];
  const secretLog: string[] = [];

  const rerender = async () => {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderPreferencesContent,
          makePreferencesProps({
            activeSection: 'models',
            uiLanguage: 'zh-CN',
            settings: currentSettings,
            rerankApiKey: currentRerankApiKey,
            onSettingChange: (key, value) => {
              settingLog.push([key, value]);
              currentSettings = normalizeReaderSettings({ ...currentSettings, [key]: value });
            },
            onRerankApiKeyChange: (value) => {
              secretLog.push(value);
              currentRerankApiKey = value;
            },
          }),
        ),
      );
    });
  };

  await rerender();

  // 1. Toggle master rerankEnabled switch & LLM fallback switch.
  const switches = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'));
  const masterSwitch = switches.find((btn) => btn.textContent?.includes('启用检索重排'));
  assert.ok(masterSwitch);
  assert.equal(masterSwitch.getAttribute('aria-checked'), 'false');
  assert.equal(container.querySelector('#pq-pref-rerank-top-n'), null);
  await act(async () => clickElement(masterSwitch));
  await rerender();
  const fallbackSwitch = Array.from(container.querySelectorAll('button[role="switch"]')).find((btn) => btn.textContent?.includes('LLM 列表重排降级'));
  assert.ok(fallbackSwitch);
  assert.equal(fallbackSwitch.getAttribute('aria-checked'), 'false');
  await act(async () => clickElement(fallbackSwitch));
  await rerender();
  assert.equal(currentSettings.rerankEnabled, true);
  assert.equal(currentSettings.rerankLlmFallbackEnabled, true);

  // 2. Enter custom Base URL, switch provider -> custom Base URL must NOT be clobbered!
  const baseUrlInput = container.querySelector('#pq-pref-rerank-base-url') as HTMLInputElement;
  const modelInput = container.querySelector('#pq-pref-rerank-model') as HTMLInputElement;
  const providerSelect = container.querySelector('#pq-pref-rerank-provider') as HTMLSelectElement;
  const topNInput = container.querySelector('#pq-pref-rerank-top-n') as HTMLInputElement;
  const apiKeyInput = container.querySelector('#pq-pref-rerank-api-key') as HTMLInputElement;

  await act(async () => {
    setControlValue(baseUrlInput, 'https://my-proxy.internal/v1/rerank');
  });
  await rerender();
  assert.equal(currentSettings.rerankBaseUrl, 'https://my-proxy.internal/v1/rerank');

  await act(async () => {
    setControlValue(providerSelect, 'cohere');
  });
  await rerender();
  assert.equal(currentSettings.rerankProvider, 'cohere');
  assert.equal(currentSettings.rerankBaseUrl, 'https://my-proxy.internal/v1/rerank');
  assert.equal(baseUrlInput.placeholder, 'https://api.cohere.com/v2/rerank');
  assert.equal(modelInput.placeholder, 'rerank-v3.5');

  // Explicit "填入推荐默认" button fills provider defaults when clicked.
  const fillDefaultsBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes('填入推荐默认'),
  );
  assert.ok(fillDefaultsBtn);
  await act(async () => {
    clickElement(fillDefaultsBtn);
  });
  await rerender();
  assert.equal(currentSettings.rerankBaseUrl, 'https://api.cohere.com/v2/rerank');
  assert.equal(currentSettings.rerankModel, 'rerank-v3.5');

  // 3. Top-N input clamps to 1..30.
  await act(async () => {
    topNInput.focus();
    setControlValue(topNInput, '50');
    assert.equal(currentSettings.rerankTopN, 8);
    topNInput.blur();
  });
  await rerender();
  assert.equal(currentSettings.rerankTopN, 30);

  // 4. API Key writes ONLY through onRerankApiKeyChange (never onSettingChange).
  await act(async () => {
    setControlValue(apiKeyInput, 'sk-cohere-secret');
  });
  await rerender();
  assert.deepEqual(secretLog, ['sk-cohere-secret']);
  assert.equal(settingLog.some(([key]) => key === 'rerankApiKey'), false);

  // 5. Test Connection button: loading -> success -> failure inline feedback in role="status" aria-live="polite".
  const testBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
    btn.textContent?.includes('测试连通'),
  );
  assert.ok(testBtn);
  assert.equal(testBtn.disabled, false);

  const statusNode = container.querySelector('[data-testid="pq-rerank-test-status"]');
  assert.ok(statusNode);
  assert.equal(statusNode.getAttribute('role'), 'status');
  assert.equal(statusNode.getAttribute('aria-live'), 'polite');

  await act(async () => {
    clickElement(testBtn);
  });
  assert.match(statusNode.textContent ?? '', /正在测试重排接口连通性/);
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].command, 'rag_test_rerank_endpoint');
  assert.deepEqual(invoked[0].args, {
    options: {
      provider: 'cohere',
      baseUrl: 'https://api.cohere.com/v2/rerank',
      apiKey: 'sk-cohere-secret',
      model: 'rerank-v3.5',
    },
  });

  await act(async () => {
    resolveProbe?.({
      ok: true,
      message: 'Cohere v2 rerank OK',
      latencyMs: 188,
      provider: 'cohere',
      model: 'rerank-v3.5',
      statusCode: 200,
    });
  });
  await flushMicrotasks();
  assert.match(statusNode.textContent ?? '', /连接成功.*188 ms.*Cohere v2 rerank OK/);

  // Failure path.
  await act(async () => {
    clickElement(testBtn);
  });
  await act(async () => {
    rejectProbe?.(new Error('HTTP 403 Forbidden'));
  });
  await flushMicrotasks();
  assert.match(statusNode.textContent ?? '', /连接失败.*HTTP 403 Forbidden/);
});

test('ReaderPreferencesWindow redirects preferredSection="embedding" to AI Models and bridges rerankApiKey via appSettingsCache secrets', async (t) => {
  const secretWrites: Array<Record<string, unknown>> = [];
  const state = {
    version: 2,
    revision: 1,
    settings: {},
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1,
  };
  Object.defineProperty(window, 'paperquay', {
    configurable: true,
    value: {
      async invoke(command: string, args: Record<string, any> = {}) {
        if (command === 'app_settings_patch_secrets') {
          secretWrites.push(args.patch ?? {});
          state.revision += 1;
          return { ok: true, ...state };
        }
        return null;
      },
    },
  });
  primeAppSettingsCache(state, { rerankApiKey: 'sk-from-cache' });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, 'paperquay');
    resetAppSettingsCache();
  });

  const props = makePreferencesProps({ uiLanguage: 'zh-CN', settings: { rerankEnabled: true } });
  await act(async () => {
    root.render(
      React.createElement(ReaderPreferencesWindow, {
        open: true,
        onClose: () => {},
        preferredSection: 'embedding',
        settingsState: props.settingsState,
        libraryContext: props.libraryContext,
        modelSettings: {
          ...props.modelSettings,
          rerankApiKey: undefined,
          onRerankApiKeyChange: undefined,
        },
        translationState: props.translationState,
        batchActions: props.batchActions,
        ragState: props.ragState,
      }),
    );
  });

  const apiKeyInput = document.querySelector('#pq-pref-rerank-api-key') as HTMLInputElement | null;
  assert.ok(apiKeyInput, 'ReaderPreferencesWindow must show Reranker settings when opened with preferredSection="embedding"');
  assert.equal(apiKeyInput.value, 'sk-from-cache');

  await act(async () => {
    setControlValue(apiKeyInput, 'sk-updated-secret');
  });
  await flushMicrotasks();

  assert.deepEqual(secretWrites, [{ rerankApiKey: 'sk-updated-secret' }]);
  assert.equal(getAppSettingsSecretsSnapshot()?.rerankApiKey, 'sk-updated-secret');
});

test('Reranker settings UI uses only --pq-* design tokens with no hardcoded colors', () => {
  const source = readFileSync(
    path.resolve('src/features/reader/readerPreferencesContent.tsx'),
    'utf8',
  );
  const startIdx = source.indexOf("title={l('检索重排（Reranker）', 'Retrieval Reranker')}");
  assert.ok(startIdx > 0, 'Retrieval Reranker SettingsGroup must exist in readerPreferencesContent.tsx');
  const endIdx = source.indexOf('</SettingsGroup>', startIdx);
  assert.ok(endIdx > startIdx);
  const snippet = source.slice(startIdx, endIdx + '</SettingsGroup>'.length);

  assert.match(snippet, /var\(--pq-/);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(snippet), false, 'no raw hex colors allowed');
  assert.equal(/rgba?\(/i.test(snippet), false, 'no raw rgb/rgba colors allowed');
  assert.equal(
    /(?:bg|text|border|ring)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}/.test(
      snippet,
    ),
    false,
    'no hardcoded Tailwind palette classes allowed',
  );
  assert.equal(/\btext-\[(?:[0-9]|10)px\]/.test(snippet), false, 'no font sizes below 11px');
});
