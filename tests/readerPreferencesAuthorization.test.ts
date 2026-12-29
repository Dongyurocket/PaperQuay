import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

/**
 * B1 + Batch 5 授权守卫与真实组件行为回归：
 * - 验证设置页已接入 path_authorization_status（含 notesVaultDir），在未授权/目录缺失时提供「重新选择目录」及目录更换/解绑；
 * - 验证 NotesWorkspace 在捕获 NOTE_VAULT_UNAUTHORIZED 时自动弹起目录选择框重新授权并续跑同步（含删除熔断确认与取消兜底）。
 */

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());
for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement',
  'Event', 'MouseEvent', 'CustomEvent', 'localStorage', 'getComputedStyle',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

function read(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), 'utf8');
}

function clickElement(element: Element) {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const PREFS_LUCIDE_ICONS = [
  'ArrowUp', 'ArrowDown', 'Trash2',
  'AlertTriangle', 'Archive', 'BookOpenText', 'CheckCircle2', 'Cpu', 'Database',
  'Eye', 'EyeOff', 'FolderOpen', 'Info', 'Languages', 'Library', 'Loader2',
  'MessageSquareText', 'RefreshCw', 'ScanText', 'Settings2', 'Wrench', 'X',
];

const NOTES_LUCIDE_ICONS = [
  'AlertTriangle', 'Check', 'CheckCircle2', 'ChevronDown', 'ChevronRight', 'Copy', 'FileText',
  'Folder', 'FolderOpen', 'FolderPlus', 'FolderSync', 'History', 'Info', 'Loader2', 'Network',
  'NotebookText', 'PanelRightClose', 'PanelRightOpen', 'Pencil', 'Pin', 'Plus', 'Search',
  'RefreshCw', 'Star', 'Trash2', 'X',
];

async function loadFixtureBundle(entryPoint: string, mocks: Record<string, string>) {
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
    plugins: [{
      name: 'auth-test-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => (
          mocks[args.path] ? { path: args.path, namespace: 'auth-test-fixture' } : undefined
        ));
        builder.onLoad({ filter: /.*/, namespace: 'auth-test-fixture' }, (args) => ({
          contents: mocks[args.path],
          loader: 'js',
        }));
      },
    }],
  });
  const mod = { exports: {} as any };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports as any;
}

const preferencesModulePromise = loadFixtureBundle(
  'src/features/reader/readerPreferencesContent.tsx',
  {
    'lucide-react': PREFS_LUCIDE_ICONS.map((icon) => `export const ${icon} = () => null;`).join('\n'),
    '../../services/desktop': `export const listApprovedRoots = async () => ({ roots: [] });
      export const revokeApprovedRoot = async () => ({ revoked: true, roots: [] });
      export const getPathAuthorizationStatus = async () => globalThis.__prefsAuthStatus();
      export const openExternalUrl = async () => {};
      export const pruneMineruCacheOrphans = async () => ({ orphanCount: 0 });
      export const selectDirectory = async (title) => globalThis.__prefsSelectDir(title);`,
    '../../services/notes': `export const getNotesVaultSettings = async () => globalThis.__prefsGetVault();
      export const updateNotesVaultSettings = async (settings) => globalThis.__prefsUpdateVault(settings);`,
    '../../services/rag': 'export const testRagEmbeddingEndpoint = async () => ({ ok: true });',
    '../../services/summarySource': "export const resolveSummaryOutputLanguage = () => 'zh-CN';",
    '../../app/settings/BackupTransferSection': 'export const BackupTransferSection = () => null;',
    './readerPreferencesModelsSection': 'export const ReaderPreferencesModelsSection = () => null;',
    '../../app/settings/McpSettingsSection': 'export const McpSettingsSection = () => null;',
    '../../app/settings/UpdateSettingsSection': 'export const UpdateSettingsSection = () => null;',
    '../../ui/confirmHost': 'export const confirmAction = async () => true;',
    '../../ui/toast': 'export const toast = () => {};',
    '../../i18n/uiLanguage': `export const useAppLocale = () => 'zh-CN';
      export const useLocaleText = () => (zh) => zh;`,
  },
);

const workspaceModulePromise = loadFixtureBundle(
  'src/features/notes/NotesWorkspace.tsx',
  {
    'lucide-react': NOTES_LUCIDE_ICONS.map((icon) => `export const ${icon} = () => null;`).join('\n'),
    '../../i18n/uiLanguage': `const localize = (zh, en) => ((globalThis.__wsLocale ?? 'zh-CN') === 'en-US' ? en : zh);
      export const useLocaleText = () => localize;
      export const useAppLocale = () => globalThis.__wsLocale ?? 'zh-CN';`,
    '../../services/notes': `export const cancelNotesVaultAutoSync = async () => {};
      export const exportNotes = async () => ({ files: [] });
      export const listUnlinkedMentions = async () => [];
      export const linkMention = async () => { throw new Error('Unexpected mention edit'); };
      export const createNoteFolder = async (request) => ({ id: 'f1', name: request.name, parentId: request.parentId ?? null });
      export const deleteNoteFolder = async () => ({ deletedFolderIds: [] });
      export const listNoteFolders = async () => [];
      export const renameNoteFolder = async (id, name) => ({ id, name, parentId: null });
      export const getNotesVaultSettings = async () => globalThis.__wsGetVault();
      export const syncNotesVaultNow = async (options) => globalThis.__wsSyncVault(options);
      export const updateNotesVaultSettings = async (settings) => globalThis.__wsUpdateVault(settings);
      export const rebuildNotesIndex = async () => ({ queued: 0 });
      export const getNote = async () => null;
      export const getNotesIndexStatus = async () => ({ pending: 0, running: false, completed: 0, failed: 0, lastError: null });
      export const searchNotes = async () => ({ notes: [], total: 0, retrievalMode: 'keyword' });
      export const listNoteTrash = async () => [];
      export const restoreNote = async (id) => ({ id, title: '', updatedAt: 0 });
      export const purgeNote = async () => ({ purged: true });
      export const emptyNoteTrash = async () => ({ purgedCount: 0 });
      export const listNoteRevisions = async () => [];
      export const restoreNoteRevision = async (noteId) => ({ id: noteId, title: '', updatedAt: 0 });`,
    '../../services/desktop': 'export const selectDirectory = async (title) => globalThis.__wsSelectDir(title); export const revealLocalPath = async () => ({ ok: true });',
    './NoteEditor': 'export const NoteEditor = () => null;',
    './NotesGraphView': 'export const NotesGraphView = () => null;',
    '../../services/library': 'export const listAllLibraryPapers = async () => [];',
    '../../app/appEvents': `export const NOTE_CHANGED_EVENT = 'test:note-changed';
      export const emitJumpToNoteAnchor = () => {};
      export const emitNoteChanged = () => {};
      export const emitOpenLibraryPaper = () => {};`,
    '../../stores/useNotesStore': `const state = { notes: [], tags: [], activeNoteId: null, search: '', tag: null, loading: false, saving: false, error: '',
        setActiveNoteId() {}, setSearch() {}, setTag() {},
        loadNotes: async () => {}, refreshTags: async () => {},
        createWorkspaceNote: async () => ({ id: 'c', title: '', updatedAt: 0 }),
        updateWorkspaceNote: async () => ({ id: 'n', title: '', updatedAt: 0 }),
        deleteWorkspaceNote: async () => {} };
      export const useNotesStore = Object.assign(() => state, { getState: () => state });`,
    '../../stores/useTabsStore': `const state = { tabs: [], activeTabId: null, openNoteTab() {}, updateNoteTabTitle() {}, setNoteTabExternalUpdate() {}, closeTab() {} };
      export const useTabsStore = Object.assign((selector) => selector(state), { getState: () => state });`,
    '../../services/externalWrite': `export const EXTERNAL_NOTES_WRITE_EVENT = 'test:ext-notes';
      export const EXTERNAL_LIBRARY_WRITE_EVENT = 'test:ext-lib';`,
    '../reader/readerShared': 'export const loadSettings = () => globalThis.__wsLegacySettings ?? null;',
    '../../app/settings/useAppSettings': 'export const useAppSettingsSnapshot = () => null;',
    './notesQuickWins': 'export const shouldRunVaultAutoSync = () => Boolean(globalThis.__wsShouldAutoSync);',
    '../../utils/cn': "export const cn = (...values) => values.filter(Boolean).join(' ');",
    './NotesContextMenu': `export const NotesContextMenu = () => null;
      export const copyTextToClipboard = async () => true;
      export const shouldUseNativeTextContextMenu = () => false;`,
    './notesTiptap': `export const extractOutline = () => [];
      export const noteContentToTiptap = () => ({ type: 'doc', content: [] });`,
    './noteUtils': 'export const countNotesInFolderTree = () => ({ uncategorizedCount: 0, folderCounts: new Map() });',
    './noteAnchorLocation.ts': 'export const resolveNoteAnchorLocation = () => ({});',
    './noteReferences': 'export const extractNoteReferences = () => [];',
    '../../ui/confirmHost': 'export const confirmAction = async (options) => globalThis.__wsConfirm(options);',
  },
);

function makePreferencesProps(overrides: Record<string, unknown> = {}) {
  const noop = () => {};
  return {
    activeSection: overrides.activeSection ?? 'general',
    l: <T,>(zh: T) => zh,
    settingsState: {
      settings: overrides.settings ?? {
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
        summaryModelPresetId: '',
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
        libraryBatchConcurrency: 2,
        mineruOcrMode: 'auto',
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
      zoteroApiKey: '',
      zoteroUserId: '',
      libraryLoading: false,
      onNativeLibrarySettingsChange: overrides.onNativeLibrarySettingsChange ?? noop,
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
      embeddingApiKey: '',
      qaModelPresets: [],
      onMineruApiTokenChange: noop,
      onEmbeddingApiKeyChange: noop,
      onListLlmModels: async () => [],
      onTestLlmConnection: async () => ({ ok: true }),
      onQaModelPresetAdd: noop,
      onQaModelPresetRemove: noop,
      onQaModelPresetChange: noop,
    },
    translationState: {
      translationApiKey: '',
    },
    batchActions: {
    },
    ragState: {
    },
  };
}

test('reader preferences exposes re-authorization guidance for storage paths and notesVaultDir', () => {
  const content = read('src/features/reader/readerPreferencesContent.tsx');
  const desktop = read('src/services/desktop.ts');
  const types = read('src/features/reader/readerPreferencesTypes.ts');

  assert.match(desktop, /path_authorization_status/, 'desktop service must call the read-only status command');
  assert.match(desktop, /getPathAuthorizationStatus/, 'desktop service must export a typed status helper');
  assert.match(desktop, /notesVaultDir\?:\s*PathAuthorizationStatusEntry/);
  assert.match(content, /getPathAuthorizationStatus/, 'preferences must query authorization status');
  assert.match(content, /getNotesVaultSettings/);
  assert.match(content, /updateNotesVaultSettings/);
  assert.match(content, /authorizationStatus\?\.notesVaultDir/);
  assert.match(content, /重新选择目录/);
  assert.match(content, /Select Directory Again/);
  assert.match(content, /解绑目录/);
  assert.match(content, /Unbind Directory/);
  assert.match(content, /未授权|not authorized/i);
  assert.match(
    types,
    /onSelectLibraryStorageDir: \(\) => void \| Promise<void>/,
    'selection callbacks must be awaitable so the warning can refresh after re-authorization',
  );
  assert.match(types, /onSelectTranslatedPdfStorageDir: \(\) => void \| Promise<void>/);
  assert.match(types, /onSelectMineruCacheDir: \(\) => void \| Promise<void>/);
});

test('General -> Notes & Vault displays notesVaultDir authorization warning, re-selects to clear, and supports unbinding', async () => {
  const { ReaderPreferencesContent } = await preferencesModulePromise;
  let currentVaultDir = 'C:/Users/tester/vault';
  let authorized = false;
  const updatedDirs: string[] = [];

  (globalThis as any).__prefsGetVault = () => ({ dir: currentVaultDir, updatedAtMs: 1 });
  (globalThis as any).__prefsUpdateVault = (next: { dir: string }) => {
    currentVaultDir = next.dir;
    updatedDirs.push(next.dir);
    if (next.dir) authorized = true;
    return { dir: currentVaultDir, updatedAtMs: 2 };
  };
  (globalThis as any).__prefsSelectDir = () => 'C:/Users/tester/vault';
  (globalThis as any).__prefsAuthStatus = () => ({
    storageDir: { path: 'C:/data/paperquay-data', exists: true, authorized: true, reason: 'default' },
    translatedPdfDir: { path: 'C:/data/paperquay-data/translated-pdfs', exists: true, authorized: true, reason: 'default' },
    mineruCacheDir: { path: 'C:/data/.mineru-cache', exists: true, authorized: true, reason: 'default' },
    notesVaultDir: currentVaultDir
      ? {
        path: currentVaultDir,
        exists: authorized,
        authorized,
        reason: authorized ? 'dialog-approved' : 'missing-approval',
      }
      : { path: '', exists: false, authorized: false, reason: 'missing' },
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(ReaderPreferencesContent, makePreferencesProps()));
    });
    await flushMicrotasks();
    await flushMicrotasks();

    const input = container.querySelector('#pq-pref-notes-vault-dir') as HTMLInputElement | null;
    assert.ok(input, 'notesVaultDir read-only input must render under General -> Notes & Vault');
    assert.equal(input.readOnly, true);
    assert.equal(input.value, 'C:/Users/tester/vault');

    // 未授权时展示告警条与一键重选按钮。
    const alertBefore = container.querySelector('[role="alert"]');
    assert.ok(alertBefore, 'unauthorized notesVaultDir must render PathAuthorizationWarning');
    assert.match(alertBefore.textContent ?? '', /尚未获得授权/);
    const reselectBtn = Array.from(alertBefore.querySelectorAll('button')).find(
      (btn) => (btn.textContent ?? '').includes('重新选择目录'),
    );
    assert.ok(reselectBtn, 'warning must include re-select directory button');

    // 点击一键重选后，写回设置并刷新授权状态，告警消失。
    await act(async () => {
      clickElement(reselectBtn);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushMicrotasks();

    assert.deepEqual(updatedDirs, ['C:/Users/tester/vault']);
    assert.equal(container.querySelector('[role="alert"]'), null, 'warning must disappear after re-authorization');

    // 点击「解绑目录」置空配置，按钮消失且不再提示告警。
    const unbindBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => (btn.textContent ?? '').includes('解绑目录'),
    );
    assert.ok(unbindBtn, 'configured vault must render unbind button');

    await act(async () => {
      clickElement(unbindBtn);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushMicrotasks();

    assert.deepEqual(updatedDirs, ['C:/Users/tester/vault', '']);
    assert.equal((container.querySelector('#pq-pref-notes-vault-dir') as HTMLInputElement).value, '');
    assert.equal(container.querySelector('[role="alert"]'), null);
    assert.equal(
      Array.from(container.querySelectorAll('button')).some((btn) => (btn.textContent ?? '').includes('解绑目录')),
      false,
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as any).__prefsGetVault;
    delete (globalThis as any).__prefsUpdateVault;
    delete (globalThis as any).__prefsSelectDir;
    delete (globalThis as any).__prefsAuthStatus;
  }
});

test('NotesWorkspace auto-opens directory picker on NOTE_VAULT_UNAUTHORIZED, retries sync, and preserves removal confirmation', async () => {
  const { NotesWorkspace } = await workspaceModulePromise;
  const syncCalls: Array<Record<string, unknown>> = [];
  const updateCalls: Array<{ dir: string }> = [];
  const confirmCalls: Array<Record<string, unknown>> = [];
  let selectResult: string | null = 'C:/Users/tester/vault';
  let attempt = 0;

  (globalThis as any).__wsLocale = 'zh-CN';
  (globalThis as any).__wsGetVault = () => ({ dir: 'C:/Users/tester/vault', updatedAtMs: 1 });
  (globalThis as any).__wsSelectDir = () => selectResult;
  (globalThis as any).__wsUpdateVault = (settings: { dir: string }) => {
    updateCalls.push(settings);
    return { dir: settings.dir, updatedAtMs: 2 };
  };
  (globalThis as any).__wsConfirm = (options: Record<string, unknown>) => {
    confirmCalls.push(options);
    return true;
  };
  (globalThis as any).__wsSyncVault = (options?: Record<string, unknown>) => {
    syncCalls.push(options ?? {});
    attempt += 1;
    if (attempt === 1) {
      throw new Error("Error invoking remote method 'paperquay:invoke': Error: NOTE_VAULT_UNAUTHORIZED: 笔记 vault 目录未经授权");
    }
    if (attempt === 2) {
      return {
        vaultDir: 'C:/Users/tester/vault',
        exported: 1,
        imported: 0,
        created: 0,
        updated: 0,
        removed: 0,
        skipped: 0,
        conflicts: 0,
        total: 1,
        createdFolders: 0,
        removalConfirmationRequired: true,
        pendingRemovals: 3,
      };
    }
    return {
      vaultDir: 'C:/Users/tester/vault',
      exported: 1,
      imported: 0,
      created: 0,
      updated: 0,
      removed: 3,
      skipped: 0,
      conflicts: 0,
      total: 1,
      createdFolders: 0,
      removalConfirmationRequired: false,
      pendingRemovals: 0,
    };
  };

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(NotesWorkspace, {}));
    });
    await flushMicrotasks();

    const syncButton = container.querySelector('button[title="同步笔记 vault（兼容 Obsidian）"]');
    assert.ok(syncButton, 'sync vault button must exist');

    await act(async () => {
      clickElement(syncButton);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushMicrotasks();

    assert.deepEqual(updateCalls, [{ dir: 'C:/Users/tester/vault' }]);
    assert.equal(confirmCalls.length, 1, 'removal confirmation dialog must still run after re-authorization');
    assert.deepEqual(syncCalls, [{}, {}, { confirmRemoval: true }]);
    assert.match(container.textContent ?? '', /同步完成：导入 0（新建 0）、导出 1、清理 3、冲突副本 0/);

    // 取消选择目录时，保留明确的未授权提示文案且不重试同步。
    selectResult = null;
    attempt = 0;
    syncCalls.length = 0;
    updateCalls.length = 0;

    await act(async () => {
      clickElement(syncButton);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushMicrotasks();

    assert.equal(updateCalls.length, 0);
    assert.equal(syncCalls.length, 1);
    assert.match(container.textContent ?? '', /笔记 vault 目录尚未授权，请通过目录选择框重新选择目录以授权/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as any).__wsLocale;
    delete (globalThis as any).__wsGetVault;
    delete (globalThis as any).__wsSelectDir;
    delete (globalThis as any).__wsUpdateVault;
    delete (globalThis as any).__wsConfirm;
    delete (globalThis as any).__wsSyncVault;
  }
});

test('useVaultAutoSyncSchedule pauses retries after NOTE_VAULT_UNAUTHORIZED until vault settings update', async () => {
  const { useVaultAutoSyncSchedule } = await workspaceModulePromise;
  const scheduledCallbacks: Array<() => void> = [];
  const originalSetInterval = dom.window.setInterval;
  const originalClearInterval = dom.window.clearInterval;
  let vaultSettings = { dir: 'C:/Users/tester/vault', updatedAtMs: 100 };
  let shouldThrowUnauthorized = true;
  let syncAttempts = 0;

  (dom.window as any).setInterval = (cb: () => void) => {
    scheduledCallbacks.push(cb);
    return scheduledCallbacks.length;
  };
  (dom.window as any).clearInterval = () => {};
  (globalThis as any).__wsLegacySettings = {
    notesVaultAutoSyncEnabled: true,
    notesVaultAutoSyncIntervalMinutes: 15,
  };
  (globalThis as any).__wsShouldAutoSync = true;
  (globalThis as any).__wsGetVault = () => vaultSettings;
  (globalThis as any).__wsSyncVault = () => {
    syncAttempts += 1;
    if (shouldThrowUnauthorized) {
      throw new Error('NOTE_VAULT_UNAUTHORIZED: 笔记 vault 目录未经授权');
    }
    return { vaultDir: vaultSettings.dir };
  };

  function Harness() {
    const lastRunAtRef = React.useRef(null);
    useVaultAutoSyncSchedule({
      loadNotes: () => {},
      refreshFolders: () => {},
      lastRunAtRef,
    });
    return null;
  }

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    assert.equal(scheduledCallbacks.length, 1);

    // 首次触发未授权：捕获后暂停同一目录版本的后续重试。
    await act(async () => {
      scheduledCallbacks[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(syncAttempts, 1);

    // 同一 updatedAtMs 下的后续定时触发不会继续无效报错重试。
    await act(async () => {
      scheduledCallbacks[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(syncAttempts, 1);

    // 重新授权并更新 vault 设置（updatedAtMs 变化）后自动恢复。
    shouldThrowUnauthorized = false;
    vaultSettings = { dir: 'C:/Users/tester/vault', updatedAtMs: 200 };
    await act(async () => {
      scheduledCallbacks[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(syncAttempts, 2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    (dom.window as any).setInterval = originalSetInterval;
    (dom.window as any).clearInterval = originalClearInterval;
    delete (globalThis as any).__wsLegacySettings;
    delete (globalThis as any).__wsShouldAutoSync;
    delete (globalThis as any).__wsGetVault;
    delete (globalThis as any).__wsSyncVault;
  }
});
