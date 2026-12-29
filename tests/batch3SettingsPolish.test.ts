import { test } from 'node:test';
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
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'Event',
  'InputEvent', 'MouseEvent', 'CustomEvent', 'localStorage', 'getComputedStyle',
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
      export { default as ReaderPreferencesWindow } from './src/features/reader/ReaderPreferencesWindow';
      export { DEFAULT_SETTINGS } from './src/features/reader/readerShared';
      export { useThemeStore } from './src/stores/useThemeStore';
      export * from './src/app/settings/appSettingsCache';
    `,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'lucide-react'],
  define: { 'import.meta.hot': 'undefined', 'import.meta.url': JSON.stringify(import.meta.url) },
  loader: { '.css': 'empty' },
  write: false,
  logLevel: 'silent',
});

const mod = { exports: {} as Record<string, any> };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
const { ReaderPreferencesWindow, DEFAULT_SETTINGS, useThemeStore, primeAppSettingsCache,
  patchZoteroLocalDataDirAndSync, getAppSettingsSnapshot, subscribeAppSettings } = mod.exports;

function makeWindowProps() {
  const noop = () => {};
  return {
    open: true,
    onClose: noop,
    settingsState: {
      settings: { ...DEFAULT_SETTINGS, uiLanguage: 'zh-CN', mineruCacheDir: 'cache', localRagEnabled: true },
      onSettingChange: noop,
      onSelectMineruCacheDir: noop,
      onSelectRemotePdfDownloadDir: noop,
    },
    libraryContext: {
      librarySettings: {
        storageDir: '', translatedPdfDir: '', zoteroLocalDataDir: '', importMode: 'copy',
        autoRenameFiles: true, fileNamingRule: '{author}_{year}_{title}', createCategoryFolders: true,
        folderWatchEnabled: true, preserveOriginalPath: true, openAlexEnabled: true,
        openAlexApiKey: '', openAlexMailto: '',
      },
      zoteroLocalDataDir: '',
      zoteroApiKey: '',
      zoteroUserId: '',
      libraryLoading: false,
      onNativeLibrarySettingsChange: noop,
      onSelectLibraryStorageDir: noop,
      onSelectTranslatedPdfStorageDir: noop,
      onZoteroLocalDataDirChange: noop,
      onOpenAlexApiKeyChange: noop,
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
      summaryApiKey: '',
      qaModelPresets: [],
      onMineruApiTokenChange: noop,
      onEmbeddingApiKeyChange: noop,
      onListLlmModels: async () => ({ endpoint: '', models: [] }),
      onTestLlmConnection: async () => ({ ok: true, endpoint: '', model: '', latencyMs: 1, message: 'ok' }),
      onQaModelPresetAdd: noop,
      onQaModelPresetRemove: noop,
      onQaModelPresetChange: noop,
    },
    translationState: {
      retainPdfCredentials: {
        retainPdfPaddleToken: '', retainPdfMineruToken: '', retainPdfTranslationApiKey: '',
      },
      translationApiKey: '',
      translatedCount: 42,
      onTranslate: noop,
      onCancelTranslate: noop,
      onClearTranslations: noop,
    },
    batchActions: {
      batchMineruProgress: { running: false, total: 0 },
      batchSummaryProgress: { running: false, total: 0 },
      onBatchMineruParse: noop,
      onBatchGenerateSummaries: noop,
      onToggleBatchMineruPause: noop,
      onCancelBatchMineru: noop,
      onToggleBatchSummaryPause: noop,
      onCancelBatchSummary: noop,
    },
    ragState: {
      ragStorageStats: { fileBytes: 12000, reclaimableBytes: 1500 },
      onBatchRagIndex: noop,
      onCheckParseUpdatedRagIndexes: noop,
      onToggleRagIndexPause: noop,
      onCancelRagIndex: noop,
      onCompactRagStorage: noop,
    },
  };
}

test('Zotero subscribers keep dirB throughout the completion of dirA', async (t) => {
  const state = {
    version: 2, revision: 1, settings: {}, zoteroLocalDataDir: 'initial',
    leftSidebarCollapsed: false, updatedAt: 1,
  };
  const writes: Array<{ path: string; revision: number; finish: () => void }> = [];
  Object.defineProperty(window, 'paperquay', {
    configurable: true,
    value: {
      invoke(command: string, { zoteroLocalDataDir: path, expectedRevision: revision }: {
        zoteroLocalDataDir: string;
        expectedRevision: number;
      }) {
        assert.equal(command, 'app_settings_patch');
        return new Promise((resolve) => {
          writes.push({
            path, revision,
            finish: () => resolve({ ...state, ok: true, revision: revision + 1, zoteroLocalDataDir: path }),
          });
        });
      },
    },
  });
  t.after(() => {
    Reflect.deleteProperty(window, 'paperquay');
    mod.exports.resetAppSettingsCache();
  });
  primeAppSettingsCache(state, {});
  const current = () => getAppSettingsSnapshot().zoteroLocalDataDir;
  const first = patchZoteroLocalDataDirAndSync('dirA');
  assert.equal(current(), 'dirA');
  const observed: string[] = [];
  t.after(subscribeAppSettings(() => observed.push(current())));
  const second = patchZoteroLocalDataDirAndSync('dirB');
  assert.equal(current(), 'dirB');

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(writes.map(write => write.path), ['dirA']);
  writes[0].finish();
  assert.equal((await first).ok, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(writes.map(write => [write.path, write.revision]), [['dirA', 1], ['dirB', 2]]);
  assert.equal(current(), 'dirB');
  writes[1].finish();
  assert.equal((await second).ok, true);
  assert.equal(current(), 'dirB');
  assert.deepEqual([...new Set(observed)], ['dirB']);
});

test('ReaderPreferencesWindow exposes theme, cache, library and parsing controls', async (t) => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const props = makeWindowProps();
  let clears = 0;
  props.translationState.onClearTranslations = () => { clears++; };
  const render = async () => act(async () => root.render(React.createElement(ReaderPreferencesWindow, props)));
  await render();
  const sidebar = document.querySelector('aside');
  const content = document.querySelector('aside + section');
  assert.ok(sidebar && content);
  async function navigate(label: string) {
    const button = Array.from(sidebar!.querySelectorAll('button')).find(
      item => item.textContent?.includes(label),
    );
    assert.ok(button, label);
    await act(async () => button.click());
    assert.equal(content!.querySelector('h3')?.textContent, label);
  }

  await t.test('General changes the shared theme preference', async () => {
    const radios = content.querySelectorAll<HTMLButtonElement>('[aria-label="界面主题"] [role="radio"]');
    assert.deepEqual(Array.from(radios, radio => radio.textContent), ['浅色', '深色', '跟随系统']);
    for (const [index, mode] of ['light', 'dark', 'system'].entries()) {
      await act(async () => radios[index].click());
      assert.equal(useThemeStore.getState().mode, mode);
      assert.equal(radios[index].getAttribute('aria-checked'), 'true');
    }
  });

  await t.test('Translation shows the forwarded count only in the content pane', async () => {
    await navigate('翻译');
    assert.match(content.textContent ?? '', /翻译缓存/);
    assert.equal(content.querySelector('[data-testid="translation-cache-count"]')?.textContent, '已缓存42 块');
    assert.doesNotMatch(sidebar.textContent ?? '', /翻译缓存|42/);
  });

  await t.test('cache links use the settings sidebar destination and preserve document scope', async () => {
    const find = (label: string) => [...content!.querySelectorAll('button')].find(button => button.textContent?.trim() === label);
    for (const source of ['翻译', '文档解析', '概览与问答']) {
      await navigate(source);
      assert.equal(find('整理索引存储'), undefined);
      assert.equal(find('扫描并清理冗余缓存'), undefined);
      assert.equal(find('清空当前文档译文缓存'), undefined);
      const link = find('前往存储与目录权限');
      assert.ok(link);
      await act(async () => link.click());
      assert.equal(sidebar.querySelector('[aria-current="page"]')?.textContent, '存储与目录权限');
      assert.equal(document.activeElement, content);
      assert.ok(find('扫描并清理冗余缓存'));
    }
    const clear = find('清空当前文档译文缓存')!;
    assert.equal(clears, 0);
    await act(async () => clear.click());
    assert.equal(clears, 1);
    await act(async () => root.render(React.createElement(ReaderPreferencesWindow, {
      ...props, translationState: { ...props.translationState, translating: true },
    })));
    assert.equal(clear.disabled, true);
    await act(async () => root.render(React.createElement(ReaderPreferencesWindow, {
      ...props, translationState: { ...props.translationState, onTranslate: null, onCancelTranslate: null, onClearTranslations: null },
    })));
    assert.equal(find('清空当前文档译文缓存'), undefined);
    await render();
  });

  await t.test('Library hides both D4 switches even for enabled legacy values', async () => {
    await navigate('文库与 Zotero');
    assert.match(content.textContent ?? '', /保留原始路径记录/);
    assert.doesNotMatch(content.textContent ?? '', /按分类创建文件夹|监听文件夹|Create category folders|Folder watch/);
  });

  await t.test('Document Parsing ends with collapsed legacy credentials after batch jobs', async () => {
    await navigate('文档解析');
    const details = content.querySelector('details');
    assert.ok(details);
    assert.equal(details.open, false);
    assert.match(details.querySelector('summary')?.textContent ?? '', /旧版兼容.*RetainPDF/);
    assert.equal(details.nextElementSibling, null);
    assert.match(details.previousElementSibling?.textContent ?? '', /自动解析与批量任务/);
    assert.match(details.previousElementSibling?.previousElementSibling?.textContent ?? '', /默认解析参数与缓存/);
    details.querySelector('summary')!.click();
    assert.equal(details.open, true);
    const inputs = details.querySelectorAll<HTMLInputElement>('input[type="password"]');
    assert.equal(inputs.length, 3);
    for (const input of inputs) assert.ok(input.labels?.length);
  });
});
