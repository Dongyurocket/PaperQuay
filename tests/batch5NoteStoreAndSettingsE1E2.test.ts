import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createNoteVault } = require('../electron/backend/noteVault.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-batch5-e1e2-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function docFromParagraphs(paragraphs: string[]) {
  return {
    type: 'doc',
    content: paragraphs.map((text) => ({
      type: 'paragraph',
      content: text ? [{ type: 'text', text }] : [],
    })),
  };
}

test('E2: partial contentJson update recomputes contentText, excerpt, wordCount and syncs FTS', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'paperquay-notes.sqlite');
    const store = createNoteStore({ dataDir: dir, notesDatabasePath: dbPath });
    try {
      const created = store.createNote({
        title: 'Aerodynamics Note',
        contentJson: docFromParagraphs(['alpha beta']),
      });
      assert.equal(created.wordCount, 2);
      assert.equal(created.contentText, 'alpha beta');
      assert.equal(created.excerpt, 'alpha beta');

      // 仅 patch contentJson，不显式传 contentText / excerpt / wordCount
      const updated = store.updateNote({
        id: created.id,
        patch: {
          contentJson: docFromParagraphs([
            'Rotor wake vortex interaction improves hover efficiency across five distinct regimes.',
          ]),
        },
      });

      assert.equal(
        updated.contentText,
        'Rotor wake vortex interaction improves hover efficiency across five distinct regimes.',
      );
      assert.equal(updated.wordCount, 11);
      assert.ok(updated.excerpt?.includes('Rotor wake vortex'));

      // 直接核验 notes_fts 虚表已同步为最新正文，旧词不再命中
      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const newHits = verifyDb
          .prepare('SELECT note_id FROM notes_fts WHERE notes_fts MATCH ?')
          .all('vortex');
        assert.equal(newHits.length, 1);
        assert.equal(newHits[0].note_id, created.id);

        const staleHits = verifyDb
          .prepare('SELECT note_id FROM notes_fts WHERE notes_fts MATCH ?')
          .all('alpha');
        assert.equal(staleHits.length, 0, 'FTS must no longer return stale removed text');
      } finally {
        verifyDb.close();
      }

      // 清空正文后 wordCount 必须归零，不得残留旧值
      const cleared = store.updateNote({
        id: created.id,
        patch: { contentJson: docFromParagraphs(['']) },
      });
      assert.equal(cleared.contentText, '');
      assert.equal(cleared.wordCount, 0);
      assert.equal(cleared.excerpt, undefined);
    } finally {
      store.close();
    }
  });
});

test('E2: partial plain content update recomputes derived fields while metadata-only update preserves them', async () => {
  await withTempDir(async (dir) => {
    const store = createNoteStore({
      dataDir: dir,
      notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
    });
    try {
      const created = store.createNote({
        title: 'Initial',
        contentJson: docFromParagraphs(['old words']),
      });
      assert.equal(created.wordCount, 2);

      // 仅改纯文本 content 时必须以新 content 重算，并清空旧 contentJson 避免编辑器读到旧结构
      const bodyUpdated = store.updateNote({
        id: created.id,
        patch: { content: '旋翼气动优化方法测试报告' },
      });
      assert.equal(bodyUpdated.contentText, '旋翼气动优化方法测试报告');
      assert.equal(bodyUpdated.contentJson, null);
      assert.equal(bodyUpdated.wordCount, 12);
      assert.equal(bodyUpdated.excerpt, '旋翼气动优化方法测试报告');

      // 仅改标题与置顶时不改动正文和字数
      const metaUpdated = store.updateNote({
        id: created.id,
        patch: { title: 'Renamed', isPinned: true },
      });
      assert.equal(metaUpdated.title, 'Renamed');
      assert.equal(metaUpdated.isPinned, true);
      assert.equal(metaUpdated.wordCount, 12);
      assert.equal(metaUpdated.contentText, '旋翼气动优化方法测试报告');

      // 仅 patch { contentText: '' } 也能清空正文与字数
      const emptiedByText = store.updateNote({
        id: created.id,
        patch: { contentText: '' },
      });
      assert.equal(emptiedByText.contentText, '');
      assert.equal(emptiedByText.wordCount, 0);
      assert.equal(emptiedByText.excerpt, undefined);
    } finally {
      store.close();
    }
  });
});

test('E2: Vault sync import updates wordCount and excerpt accurately after external markdown edit', async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, 'data');
    const vaultDir = path.join(dir, 'vault');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(vaultDir, { recursive: true });

    const noteStore = createNoteStore({
      dataDir,
      notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    });
    const library = { settings: { notesVaultDir: vaultDir }, papers: [] as any[] };
    const vault = createNoteVault({
      noteStore,
      store: { load: () => library, save: async () => undefined },
    });

    try {
      const note = noteStore.createNote({
        title: 'Vault Word Count Test',
        content: 'short body',
      });
      assert.equal(note.wordCount, 2);

      const firstSync = await vault.syncNow({ reason: 'manual' });
      assert.equal(firstSync.exported, 1);

      const files = (await fs.readdir(vaultDir)).filter((name) => name.endsWith('.md'));
      assert.equal(files.length, 1);
      const mdPath = path.join(vaultDir, files[0]);
      const originalRaw = await fs.readFile(mdPath, 'utf8');
      const expandedRaw = originalRaw.replace(
        'short body',
        'one two three four five six seven eight nine ten',
      );
      await fs.writeFile(mdPath, expandedRaw, 'utf8');
      const future = new Date(Date.now() + 5000);
      await fs.utimes(mdPath, future, future);

      const secondSync = await vault.syncNow({ reason: 'manual' });
      assert.equal(secondSync.imported, 1);

      const reloaded = noteStore.getNote({ id: note.id });
      assert.ok(reloaded, 'note must still exist after vault import');
      assert.equal(reloaded.wordCount, 10);
      assert.ok(reloaded.excerpt?.includes('one two three four'));
    } finally {
      noteStore.close();
    }
  });
});

test('E1: external appSettingsCache patch triggers zero echo IPC writebacks in useReaderSettings', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  test.after(() => dom.window.close());
  const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'CustomEvent', 'Event', 'localStorage'];
  for (const key of keys) {
    previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: (dom.window as any)[key],
      configurable: true,
      writable: true,
    });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  let patchCalls = 0;
  const state = {
    version: 2,
    revision: 1,
    settings: {
      uiLanguage: 'zh-CN',
      noteCitationStyle: 'gbt7714',
      smoothScroll: true,
    },
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1,
    secrets: {},
  };
  const publicDoc = () => ({
    version: state.version,
    revision: state.revision,
    settings: { ...state.settings },
    zoteroLocalDataDir: state.zoteroLocalDataDir,
    leftSidebarCollapsed: state.leftSidebarCollapsed,
    updatedAt: state.updatedAt,
  });

  (globalThis as any).__e1HookBridge = {
    async invoke(command: string, args: any = {}) {
      if (command === 'app_settings_get') return publicDoc();
      if (command === 'app_settings_get_secrets') return { ...state.secrets };
      if (command === 'app_settings_migrate_legacy') return { ok: true, ...publicDoc() };
      if (command === 'app_settings_patch') {
        patchCalls += 1;
        state.settings = { ...state.settings, ...(args.patch ?? {}) };
        state.revision += 1;
        return { ok: true, ...publicDoc() };
      }
      if (command === 'app_settings_patch_secrets') {
        state.secrets = { ...state.secrets, ...(args.patch ?? {}) };
        state.revision += 1;
        return { ok: true, ...publicDoc() };
      }
      if (command === 'get_default_paths') {
        return {
          dataDir: 'C:\\mock',
          configPath: 'C:\\mock\\config.json',
          mineruCacheDir: 'C:\\mock\\mineru',
          remotePdfDownloadDir: 'C:\\mock\\downloads',
        };
      }
      if (command === 'library_get_settings') {
        return {
          storageDir: 'C:\\mock\\papers',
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
        };
      }
      return {};
    },
  };

  const bundle = await build({
    stdin: {
      contents: `
        export * from './src/app/settings/appSettingsCache.ts';
        export { useReaderSettings } from './src/features/reader/useReaderSettings.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    plugins: [{
      name: 'e1-hook-bridge',
      setup(builder) {
        builder.onResolve({ filter: /platform\/electron\/core(\.ts)?$/ }, () => ({
          path: 'bridge',
          namespace: 'mock',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          loader: 'js',
          contents: `
            export async function invoke(command, args) {
              return globalThis.__e1HookBridge.invoke(command, args);
            }
          `,
        }));
      },
    }],
  });

  const compiled = { exports: {} as any };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    compiled,
    compiled.exports,
  );
  const { resetAppSettingsCache, patchAppSettingsAndSync, useReaderSettings } = compiled.exports;
  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');

  resetAppSettingsCache();
  let latestHook: any = null;
  function Harness() {
    latestHook = useReaderSettings({
      setError: () => {},
      setStatusMessage: () => {},
    });
    return null;
  }

  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    // 等待异步 hydration 与首次稳定
    for (let i = 0; i < 20 && !latestHook?.configHydrated; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
    }
    assert.equal(latestHook?.configHydrated, true);

    // 清零计数，再模拟外部入口（如笔记工作区）更新引用样式和语言
    const callsBeforeExternal = patchCalls;
    await act(async () => {
      await patchAppSettingsAndSync({ noteCitationStyle: 'apa7', uiLanguage: 'en-US' });
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    assert.equal(latestHook.settings.noteCitationStyle, 'apa7');
    assert.equal(latestHook.settings.uiLanguage, 'en-US');
    // 只有外部那 1 次 patchAppSettingsAndSync，useReaderSettings 不得触发回声写回
    assert.equal(
      patchCalls - callsBeforeExternal,
      1,
      `expected exactly 1 IPC patch from external caller and 0 echo writebacks, got ${patchCalls - callsBeforeExternal}`,
    );

    // 反向验证：本 hook 的本地修改依然能正常触发 1 次持久化写入（证明持久化确已启用）
    const callsBeforeLocal = patchCalls;
    await act(async () => {
      latestHook.updateSetting('smoothScroll', false);
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(patchCalls - callsBeforeLocal, 1, 'local setting update must still persist once');
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetAppSettingsCache();
    delete (globalThis as any).__e1HookBridge;
    for (const [key, descriptor] of previousGlobals.entries()) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});
