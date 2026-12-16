import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createLibraryStore, sortPapers } = require('../electron/backend/libraryStore.cjs');

function createAppPaths() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-upstream-library-adoption-'));

  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function makePaper(overrides) {
  return {
    id: overrides.id,
    title: overrides.title ?? overrides.id,
    titleZh: null,
    year: '2026',
    publication: null,
    doi: null,
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: overrides.importedAt ?? 100,
    updatedAt: overrides.updatedAt ?? 100,
    lastReadAt: overrides.lastReadAt ?? null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: overrides.sortOrder ?? 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
  };
}

test('library_create_category rejects case-insensitive duplicate siblings but allows same name under different parents', async () => {
  const appPaths = createAppPaths();
  let store = null;

  try {
    store = createLibraryStore(appPaths);
    const commands = createLibraryCommands({ appPaths, store });

    const rootA = await commands.library_create_category({ request: { name: 'Aeroacoustics' } });
    const rootB = await commands.library_create_category({ request: { name: 'Structures' } });

    await assert.rejects(
      commands.library_create_category({ request: { name: '  aeroacoustics  ' } }),
      /分类“aeroacoustics”已存在，请使用其他名称/,
    );

    const childA = await commands.library_create_category({
      request: { name: 'Aeroacoustics', parentId: rootA.id },
    });
    assert.equal(childA.parentId, rootA.id);

    const childB = await commands.library_create_category({
      request: { name: 'Aeroacoustics', parentId: rootB.id },
    });
    assert.equal(childB.parentId, rootB.id);

    await assert.rejects(
      commands.library_create_category({
        request: { name: 'AEROACOUSTICS', parentId: rootA.id },
      }),
      /分类“AEROACOUSTICS”已存在，请使用其他名称/,
    );
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('library_update_category and library_move_category reject duplicate siblings while allowing self updates', async () => {
  const appPaths = createAppPaths();
  let store = null;

  try {
    store = createLibraryStore(appPaths);
    const commands = createLibraryCommands({ appPaths, store });

    const rootA = await commands.library_create_category({ request: { name: 'Rotor' } });
    const rootB = await commands.library_create_category({ request: { name: 'Wing' } });
    const childUnderA = await commands.library_create_category({
      request: { name: 'Noise', parentId: rootA.id },
    });
    const childUnderB = await commands.library_create_category({
      request: { name: 'noise', parentId: rootB.id },
    });

    // Renaming to an existing sibling (case-insensitive) must be rejected.
    await assert.rejects(
      commands.library_update_category({
        request: { id: rootB.id, name: 'rotor' },
      }),
      /分类“rotor”已存在，请使用其他名称/,
    );

    // Moving a category into a parent that already has a same-named sibling must be rejected.
    await assert.rejects(
      commands.library_move_category({
        request: { categoryId: childUnderB.id, parentId: rootA.id },
      }),
      /分类“noise”已存在，请使用其他名称/,
    );

    // Self-rename (case change) must succeed.
    const renamedSelf = await commands.library_update_category({
      request: { id: rootA.id, name: 'ROTOR' },
    });
    assert.equal(renamedSelf.name, 'ROTOR');

    // Updating defaultRagEnabled without changing name must succeed.
    const toggledRag = await commands.library_update_category({
      request: { id: childUnderA.id, defaultRagEnabled: false },
    });
    assert.equal(toggledRag.defaultRagEnabled, false);

    // Moving to a parent without a conflicting sibling must succeed.
    const movedToRoot = await commands.library_move_category({
      request: { categoryId: childUnderB.id, parentId: null },
    });
    assert.equal(movedToRoot.parentId, null);
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('lastReadAt sorting keeps unread papers after read papers in both asc and desc for sortPapers and SQLite queries', async () => {
  const appPaths = createAppPaths();
  let store = null;

  try {
    const papers = [
      makePaper({ id: 'paper-unread-a', title: 'Alpha Unread', lastReadAt: null, sortOrder: 0 }),
      makePaper({ id: 'paper-read-early', title: 'Read Early', lastReadAt: 1000, sortOrder: 1 }),
      makePaper({ id: 'paper-unread-b', title: 'Beta Unread', lastReadAt: null, sortOrder: 2 }),
      makePaper({ id: 'paper-read-late', title: 'Read Late', lastReadAt: 2000, sortOrder: 3 }),
      makePaper({ id: 'paper-read-mid', title: 'Read Mid', lastReadAt: 1500, sortOrder: 4 }),
    ];

    // 1. In-memory sortPapers (libraryStore.cjs)
    const jsDesc = sortPapers(papers, { sortBy: 'lastReadAt', sortDirection: 'desc' }).map((p) => p.id);
    assert.deepEqual(jsDesc, [
      'paper-read-late',
      'paper-read-mid',
      'paper-read-early',
      'paper-unread-a',
      'paper-unread-b',
    ]);

    const jsAsc = sortPapers(papers, { sortBy: 'lastReadAt', sortDirection: 'asc' }).map((p) => p.id);
    assert.deepEqual(jsAsc, [
      'paper-read-early',
      'paper-read-mid',
      'paper-read-late',
      'paper-unread-a',
      'paper-unread-b',
    ]);

    // 2. Persisted store: library_list_papers + SQLite library_query_papers (libraryDatabaseStore.cjs + libraryQuery.cjs)
    store = createLibraryStore(appPaths);
    const library = store.load();
    library.papers.push(...papers);
    await store.save(library);

    const commands = createLibraryCommands({ appPaths, store });

    const listedDesc = (await commands.library_list_papers({
      request: { sortBy: 'lastReadAt', sortDirection: 'desc' },
    })).map((p) => p.id);
    assert.deepEqual(listedDesc, [
      'paper-read-late',
      'paper-read-mid',
      'paper-read-early',
      'paper-unread-a',
      'paper-unread-b',
    ]);

    const listedAsc = (await commands.library_list_papers({
      request: { sortBy: 'lastReadAt', sortDirection: 'asc' },
    })).map((p) => p.id);
    assert.deepEqual(listedAsc, [
      'paper-read-early',
      'paper-read-mid',
      'paper-read-late',
      'paper-unread-a',
      'paper-unread-b',
    ]);

    const queriedDesc = (await commands.library_query_papers({
      request: { sortBy: 'lastReadAt', sortDirection: 'desc' },
    })).papers.map((p) => p.id);
    assert.deepEqual(queriedDesc, [
      'paper-read-late',
      'paper-read-mid',
      'paper-read-early',
      'paper-unread-a',
      'paper-unread-b',
    ]);

    const queriedAsc = (await commands.library_query_papers({
      request: { sortBy: 'lastReadAt', sortDirection: 'asc' },
    })).papers.map((p) => p.id);
    assert.deepEqual(queriedAsc, [
      'paper-read-early',
      'paper-read-mid',
      'paper-read-late',
      'paper-unread-a',
      'paper-unread-b',
    ]);
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});
