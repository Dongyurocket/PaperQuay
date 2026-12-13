import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildPaperQuery,
  DEFAULT_LIBRARY_FILTERS,
  describeActiveFilters,
  matchesDemoLibraryFilters,
  parseLibraryFilters,
  removeLibraryFilter,
  serializeLibraryFilters,
} from '../src/features/literature/libraryFilters.ts';
import type { LiteraturePaper } from '../src/types/library.ts';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { writeBackupPackage } = require('../electron/backend/backupContainer.cjs');
const { stageBackupImport, applyPendingBackupRestore } = require('../electron/backend/backupImport.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

const PASSWORD = 'correct horse battery staple';

function makeAppPaths(dataDir: string) {
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function makePaper(id: string, overrides: Partial<LiteraturePaper> = {}): LiteraturePaper {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2025',
    publication: 'AIAA Journal',
    doi: `10.2514/${id}`,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    tier: null,
    publisher: null,
    institution: null,
    reportNumber: null,
    volume: null,
    issue: null,
    pages: null,
    isbn: null,
    issn: null,
    language: 'en',
    citationKey: null,
    keywords: [],
    importedAt: 1000,
    updatedAt: 1000,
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
    attachments: [],
    ragEnabled: true,
    ...overrides,
  };
}

function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

test('A2: papers.tier CRUD, validation, batch update, SQL/JS/MCP filtering with tag AND/NOT', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-p2-tier-'));
  const appPaths = makeAppPaths(dir);
  let store: any = null;
  try {
    store = createLibraryStore(appPaths);
    const commands = createLibraryCommands({ appPaths, store });

    store.savePaper(makePaper('p1', {
      tier: 'T1',
      tags: [{ id: 't-noise', name: '题:噪声机理', color: null }, { id: 't-psu', name: '组:PennState', color: null }],
    }));
    store.savePaper(makePaper('p2', {
      tier: 'T2',
      tags: [{ id: 't-noise', name: '题:噪声机理', color: null }, { id: 't-old', name: '过时', color: null }],
    }));
    store.savePaper(makePaper('p3', {
      tier: null,
      tags: [{ id: 't-psu', name: '组:PennState', color: null }],
    }));
    store.savePaper(makePaper('p4', {
      tier: 'archive',
      tags: [],
    }));
    store.setPapersRagEnabled(['p4'], false);

    // SQL filtering: tiers + unassigned
    assert.deepEqual(store.queryPapers({ tiers: ['T1'] }).papers.map((p: any) => p.id), ['p1']);
    assert.deepEqual(store.queryPapers({ tiers: ['unassigned'] }).papers.map((p: any) => p.id), ['p3']);
    assert.deepEqual(
      store.queryPapers({ tiers: ['T1', 'unassigned'] }).papers.map((p: any) => p.id).sort(),
      ['p1', 'p3'],
    );

    // SQL filtering: tagMatchMode = 'all' (AND) vs 'any' (OR) and excludeTagIds (NOT)
    assert.deepEqual(
      store.queryPapers({ tagIds: ['t-noise', 't-psu'], tagMatchMode: 'all' }).papers.map((p: any) => p.id),
      ['p1'],
    );
    assert.deepEqual(
      store.queryPapers({ tagIds: ['t-noise', 't-psu'], tagMatchMode: 'any' }).papers.map((p: any) => p.id).sort(),
      ['p1', 'p2', 'p3'],
    );
    assert.deepEqual(
      store.queryPapers({ tagIds: ['t-noise'], excludeTagIds: ['t-old'] }).papers.map((p: any) => p.id),
      ['p1'],
    );

    // JS fallback library_list_papers parity
    const jsMatched = await commands.library_list_papers({
      request: { tagIds: ['t-noise', 't-psu'], tagMatchMode: 'all', tiers: ['T1'] },
    });
    assert.deepEqual(jsMatched.map((p: any) => p.id), ['p1']);

    // Desktop update & batch tier update + validation
    await commands.library_batch_update_papers({ request: { paperIds: ['p2', 'p3'], tier: 'ref' } });
    assert.equal(store.getPaper('p2').tier, 'ref');
    assert.equal(store.getPaper('p3').tier, 'ref');
    await commands.library_update_paper({ request: { paperId: 'p3', tier: '' } });
    assert.equal(store.getPaper('p3').tier, null);
    await assert.rejects(
      commands.library_update_paper({ request: { paperId: 'p3', tier: 'S+' } }),
      /Invalid paper tier/,
    );

    store.close();
    store = null;

    // MCP read/write parity for tier
    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    try {
      const t1 = service.searchPapers({ tier: 'T1' });
      assert.deepEqual(t1.papers.map((p: any) => p.id), ['p1']);
      assert.equal(t1.papers[0].tier, 'T1');

      const unassigned = service.searchPapers({ tiers: ['unassigned', 'archive'] });
      assert.deepEqual(unassigned.papers.map((p: any) => p.id).sort(), ['p3', 'p4']);

      const updated = service.updatePaper({ paperId: 'p3', tier: 'T3' });
      assert.equal(updated.paper.tier, 'T3');
      assert.equal(service.getPaperDetails({ paperId: 'p3' }).tier, 'T3');
      assert.equal(service.getPaperBrief({ paperId: 'p3', includeOutline: false, includeAnnotations: false }).paper.tier, 'T3');

      const batch = service.batchUpdatePapers({
        items: [{ paperId: 'p3', patch: { tier: null } }],
      });
      assert.equal(batch.updated[0].tier, null);
    } finally {
      service.close();
    }
  } finally {
    store?.close();
    cleanup(dir);
  }
});

test('A2: libraryFilters serialization/parsing keeps legacy compatibility and handles tier + tag AND/NOT', () => {
  // Legacy localStorage JSON without tiers/tagMatchMode/excludeTagIds parses cleanly.
  const legacyJson = JSON.stringify({
    favorite: true, recentlyRead: false, tagIds: ['t1'], yearFrom: 2020, yearTo: 2025,
    itemTypes: ['journalArticle'], readStatus: null, hasPdf: true, hasTranslatedPdf: false,
    missingFile: false, hasSummary: false, mineruParsed: false, source: '', ragMembership: 'all',
  });
  const parsedLegacy = parseLibraryFilters(legacyJson);
  assert.equal(parsedLegacy.favorite, true);
  assert.deepEqual(parsedLegacy.tiers, []);
  assert.equal(parsedLegacy.tagMatchMode, 'any');
  assert.deepEqual(parsedLegacy.excludeTagIds, []);

  const rich = {
    ...DEFAULT_LIBRARY_FILTERS,
    tiers: ['T1' as const, 'unassigned' as const],
    tagIds: ['t1', 't2'],
    tagMatchMode: 'all' as const,
    excludeTagIds: ['t3'],
  };
  const roundTripped = parseLibraryFilters(serializeLibraryFilters(rich));
  assert.deepEqual(roundTripped, rich);

  const query = buildPaperQuery(rich, { sortBy: 'year', sortDirection: 'desc' }, null, '');
  assert.deepEqual(query.tiers, ['T1', 'unassigned']);
  assert.equal(query.tagMatchMode, 'all');
  assert.deepEqual(query.excludeTagIds, ['t3']);

  const l = (zh: string) => zh;
  const active = describeActiveFilters(rich, l, [{ id: 't1', name: 'A', color: null, count: 1 }, { id: 't2', name: 'B', color: null, count: 1 }, { id: 't3', name: 'C', color: null, count: 1 }]);
  assert.ok(active.some((chip) => chip.id === 'tier:T1'));
  assert.ok(active.some((chip) => chip.id === 'tagMatchMode'));
  assert.ok(active.some((chip) => chip.id === 'excludeTag:t3'));

  const afterRemove = removeLibraryFilter(removeLibraryFilter(rich, 'tier:T1'), 'excludeTag:t3');
  assert.deepEqual(afterRemove.tiers, ['unassigned']);
  assert.deepEqual(afterRemove.excludeTagIds, []);

  // Demo library filter parity
  const pMatch = makePaper('d1', { tier: 'T1', tags: [{ id: 't1', name: 'A', color: null }, { id: 't2', name: 'B', color: null }] });
  const pExcluded = makePaper('d2', { tier: 'T1', tags: [{ id: 't1', name: 'A', color: null }, { id: 't2', name: 'B', color: null }, { id: 't3', name: 'C', color: null }] });
  const pMissingTag = makePaper('d3', { tier: 'T1', tags: [{ id: 't1', name: 'A', color: null }] });
  assert.equal(matchesDemoLibraryFilters(pMatch, rich, []), true);
  assert.equal(matchesDemoLibraryFilters(pExcluded, rich, []), false);
  assert.equal(matchesDemoLibraryFilters(pMissingTag, rich, []), false);
});

test('A2: saved_views CRUD persists across restarts and encrypted .pqbackup backup/restore', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pq-p2-views-'));
  try {
    const sourceDir = path.join(root, 'source');
    const targetDir = path.join(root, 'target', 'PaperQuay');
    mkdirSync(sourceDir, { recursive: true });
    const sourcePaths = makeAppPaths(sourceDir);

    const store = createLibraryStore(sourcePaths);
    const commands = createLibraryCommands({ appPaths: sourcePaths, store });
    const viewFilterJson = serializeLibraryFilters({
      ...DEFAULT_LIBRARY_FILTERS,
      tiers: ['T1', 'T2'],
      tagIds: ['t-noise'],
      tagMatchMode: 'all',
    });
    const created = await commands.library_create_saved_view({
      request: {
        name: 'T1-T2 噪声核心',
        filterJson: viewFilterJson,
        sortBy: 'year',
        sortDirection: 'desc',
      },
    });
    assert.ok(created.id);
    assert.equal(created.name, 'T1-T2 噪声核心');
    assert.equal(created.sortBy, 'year');

    const updated = await commands.library_update_saved_view({
      request: { id: created.id, name: '核心噪声视图' },
    });
    assert.equal(updated.name, '核心噪声视图');
    assert.equal((await commands.library_list_saved_views()).length, 1);

    // Prepare backup containing library + notes DBs
    store.close();
    const notesStore = createNoteStore({ notesDatabasePath: sourcePaths.notesDatabasePath });
    notesStore.close();

    const packagePath = path.join(root, 'views.pqbackup');
    await writeBackupPackage({
      outputPath: packagePath,
      password: PASSWORD,
      manifest: {
        manifestVersion: 1,
        packageId: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        app: { name: 'PaperQuay', version: '0.6.6', minReaderVersion: '0.6.6', platform: process.platform, arch: process.arch },
        schema: { library: 1, notes: 1, rag: 0 },
        sourceRoots: { dataDir: sourceDir },
        resolvedRoots: { dataDir: sourceDir },
        counts: { papers: 0, attachments: 0, notes: 0, noteFolders: 0 },
        entries: [],
      },
      entries: [
        { kind: 'database', databaseKind: 'library', sourceRoot: 'dataDir', relativePath: 'paperquay-library.sqlite', packagePath: 'data/paperquay-library.sqlite', sourcePath: sourcePaths.libraryDatabasePath },
        { kind: 'database', databaseKind: 'notes', sourceRoot: 'dataDir', relativePath: 'paperquay-notes.sqlite', packagePath: 'data/paperquay-notes.sqlite', sourcePath: sourcePaths.notesDatabasePath },
      ],
    });

    const targetPaths = makeAppPaths(targetDir);
    const curStore = createLibraryStore(targetPaths);
    const curLib = curStore.load();
    curLib.settings.storageDir = path.join(root, 'CurrentLib');
    curStore.save(curLib);
    curStore.close();

    const restoredLibDir = path.join(root, 'RestoredLib');
    const staged = await stageBackupImport(targetPaths, {
      packagePath,
      password: PASSWORD,
      targets: { libraryStorageDir: restoredLibDir },
      authorizedTargets: [restoredLibDir],
      currentRendererState: {},
    });
    assert.equal(staged.ok, true);
    const applied = await applyPendingBackupRestore(targetPaths);
    assert.equal(applied.restored, true);

    const restoredStore = createLibraryStore(targetPaths);
    const restoredViews = restoredStore.listSavedViews();
    assert.equal(restoredViews.length, 1);
    assert.equal(restoredViews[0].name, '核心噪声视图');
    assert.equal(restoredViews[0].filterJson, viewFilterJson);

    assert.equal(restoredStore.deleteSavedView(created.id), true);
    assert.equal(restoredStore.listSavedViews().length, 0);
    restoredStore.close();
  } finally {
    cleanup(root);
  }
});
