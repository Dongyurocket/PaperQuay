import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createGraphSnapshotCache } = require('../electron/backend/graphSnapshotCache.cjs');
const { createFileCommands } = require('../electron/backend/fileCommands.cjs');
const { fetchLatestRelease } = require('../electron/backend/updateCommands.cjs');
const { listOpenAiModels } = require('../electron/backend/utils.cjs');
const { lookupZoteroKey, listZoteroLibraryItems } = require('../electron/backend/zoteroApi.cjs');
const {
  clearSystemNodeProbeCache,
  createMcpClientConfigCommands,
  probeSystemNodeCachedAsync,
} = require('../electron/backend/mcpClientConfig.cjs');
const { openDatabase } = require('../electron/backend/rag/schema.cjs');
const ragIndexing = require('../electron/backend/rag/indexing.cjs');

function createIsolatedAppPaths(prefix = 'paperquay-d7-') {
  const dataDir = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    parseEditsDir: path.join(dataDir, 'parse-edits'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function makePaper(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Paper ${id}`,
    year: '2024',
    publication: 'Test Journal',
    doi: null,
    url: null,
    abstractText: null,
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
    ...overrides,
  };
}

function makeAttachment(id: string, paperId: string, storedPath: string, relativePath: string | null = null) {
  return {
    id,
    paperId,
    kind: 'pdf',
    originalPath: storedPath,
    storedPath,
    relativePath,
    fileName: path.basename(storedPath),
    mimeType: 'application/pdf',
    fileSize: 32,
    contentHash: null,
    createdAt: 1000,
    missing: false,
  };
}

function wrapStoreCountingLoads<T extends Record<string, any>>(store: T) {
  let loadCalls = 0;
  const proxy = new Proxy(store, {
    get(target, prop) {
      if (prop === 'load') {
        return (...args: unknown[]) => {
          loadCalls += 1;
          return target.load(...args);
        };
      }
      const value = target[prop as keyof T];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    proxy,
    getLoadCalls: () => loadCalls,
    resetLoadCalls: () => {
      loadCalls = 0;
    },
  };
}

function createAbortAwareStallFetch() {
  return (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      signal?.addEventListener(
        'abort',
        () => {
          reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        },
        { once: true },
      );
    });
}

function createChunkedResponse(payload: string, chunkSize = 64, headers: Record<string, string> = {}) {
  const bytes = Buffer.from(payload, 'utf8');
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const slice = bytes.subarray(offset, offset + chunkSize);
      offset += slice.length;
      controller.enqueue(slice);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('D7-1: lightweight library, category, and metadata commands never call full store.load()', async () => {
  const appPaths = createIsolatedAppPaths('paperquay-d7-lightweight-');
  const store = createLibraryStore(appPaths);
  const { proxy, getLoadCalls, resetLoadCalls } = wrapStoreCountingLoads(store);
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (url: unknown) => {
    const target = String(url);
    if (target.includes('openalex')) {
      return new Response(JSON.stringify({ id: 'https://openalex.org/W1', title: 'Mock OpenAlex Paper' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        message: {
          title: ['Mock Crossref Paper'],
          reference: [{ DOI: '10.1000/ref-1', 'article-title': 'Referenced Paper', year: '2023' }],
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    store.savePaper(makePaper('p-1', { doi: '10.1000/paper-1', sortOrder: 0 }));
    store.savePaper(makePaper('p-2', { doi: '10.1000/paper-2', sortOrder: 1 }));

    const graphSnapshotCache = createGraphSnapshotCache();
    const commands = createLibraryCommands({ appPaths, store: proxy, graphSnapshotCache });
    resetLoadCalls();

    const settings = await commands.library_get_settings();
    assert.equal(settings.importMode, 'copy');
    assert.equal(getLoadCalls(), 0, 'library_get_settings must not call store.load()');

    const updatedSettings = await commands.library_update_settings({
      settings: { autoRenameFiles: false },
    });
    assert.equal(updatedSettings.autoRenameFiles, false);
    assert.equal(getLoadCalls(), 0, 'non-migration library_update_settings must not call store.load()');

    await commands.library_reorder_papers({ request: { paperIds: ['p-2', 'p-1'] } });
    assert.equal(store.getPaper('p-2').sortOrder, 0);
    assert.equal(store.getPaper('p-1').sortOrder, 1);
    assert.equal(getLoadCalls(), 0, 'library_reorder_papers must not call store.load()');

    const parentCat = await commands.library_create_category({ request: { name: 'Parent Cat' } });
    const childCat = await commands.library_create_category({
      request: { name: 'Child Cat', parentId: parentCat.id },
    });
    assert.equal(getLoadCalls(), 0, 'library_create_category must not call store.load()');

    const renamed = await commands.library_update_category({
      request: { id: childCat.id, name: 'Child Cat Renamed' },
    });
    assert.equal(renamed.name, 'Child Cat Renamed');
    await commands.library_move_category({
      request: { categoryId: childCat.id, parentId: null, sortOrder: 5 },
    });
    assert.equal(getLoadCalls(), 0, 'library_update_category / library_move_category must not call store.load()');

    await commands.library_assign_paper_category({
      request: { paperId: 'p-1', categoryId: parentCat.id },
    });
    await commands.library_set_paper_categories({
      request: { paperId: 'p-1', categoryIds: [parentCat.id, childCat.id] },
    });
    assert.deepEqual(store.getPaper('p-1').categoryIds, [parentCat.id, childCat.id]);
    assert.equal(getLoadCalls(), 0, 'category assignment commands must not call store.load()');

    await commands.library_delete_category({ categoryId: childCat.id });
    assert.equal(getLoadCalls(), 0, 'library_delete_category must not call store.load()');

    const metadata = await commands.lookup_literature_metadata({ request: { doi: '10.1000/paper-1' } });
    assert.ok(metadata?.title);
    assert.equal(getLoadCalls(), 0, 'lookup_literature_metadata must not call store.load()');

    const refsResult = await commands.library_fetch_paper_references({ paperId: 'p-1', force: true });
    assert.equal(refsResult.fetched, 1);
    assert.equal(getLoadCalls(), 0, 'library_fetch_paper_references must not call store.load()');
  } finally {
    globalThis.fetch = originalFetch;
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('D7-1b: library_batch_delete_papers cleans shared managed PDFs within the deleted batch and cascades QA session cleanup', async () => {
  const appPaths = createIsolatedAppPaths('paperquay-d7-batch-delete-');
  const store = createLibraryStore(appPaths);
  const deletedQaPaperIds: string[] = [];
  const qaSessionStore = {
    deleteSessionsForPaper(paperId: string) {
      deletedQaPaperIds.push(paperId);
    },
  };

  try {
    const storageDir = path.join(appPaths.dataDir, 'managed-pdfs');
    mkdirSync(storageDir, { recursive: true });
    store.saveSettings({ ...store.loadSettings(), storageDir });

    const sharedBatchPdf = path.join(storageDir, 'shared-batch.pdf');
    const sharedSurvivorPdf = path.join(storageDir, 'shared-survivor.pdf');
    const singlePdf = path.join(storageDir, 'single-paper.pdf');
    writeFileSync(sharedBatchPdf, '%PDF-1.7\nshared batch');
    writeFileSync(sharedSurvivorPdf, '%PDF-1.7\nshared survivor');
    writeFileSync(singlePdf, '%PDF-1.7\nsingle');

    // paper-a & paper-b ONLY share sharedBatchPdf within the batch -> MUST be deleted.
    store.savePaper(makePaper('paper-a', {
      attachments: [makeAttachment('att-a', 'paper-a', sharedBatchPdf, 'shared-batch.pdf')],
    }));
    store.savePaper(makePaper('paper-b', {
      attachments: [makeAttachment('att-b', 'paper-b', sharedBatchPdf, 'shared-batch.pdf')],
    }));

    // paper-c, paper-d, and paper-survivor share sharedSurvivorPdf; deleting only c & d MUST preserve it.
    store.savePaper(makePaper('paper-c', {
      attachments: [makeAttachment('att-c', 'paper-c', sharedSurvivorPdf, 'shared-survivor.pdf')],
    }));
    store.savePaper(makePaper('paper-d', {
      attachments: [makeAttachment('att-d', 'paper-d', sharedSurvivorPdf, 'shared-survivor.pdf')],
    }));
    store.savePaper(makePaper('paper-survivor', {
      attachments: [makeAttachment('att-s', 'paper-survivor', sharedSurvivorPdf, 'shared-survivor.pdf')],
    }));

    // Single delete test paper
    store.savePaper(makePaper('paper-single', {
      attachments: [makeAttachment('att-single', 'paper-single', singlePdf, 'single-paper.pdf')],
    }));

    const commands = createLibraryCommands({ appPaths, store, qaSessionStore });
    const batchResult = await commands.library_batch_delete_papers({
      request: { paperIds: ['paper-a', 'paper-b', 'paper-c', 'paper-d'], deleteFiles: true },
    });

    assert.equal(batchResult.deleted, 4);
    assert.deepEqual(batchResult.fileFailures, []);
    assert.equal(existsSync(sharedBatchPdf), false, 'PDF shared exclusively by deleted batch must be removed');
    assert.equal(existsSync(sharedSurvivorPdf), true, 'PDF still referenced by surviving paper must be preserved');
    assert.deepEqual([...deletedQaPaperIds].sort(), ['paper-a', 'paper-b', 'paper-c', 'paper-d']);

    await commands.library_delete_paper({
      request: { paperId: 'paper-single', deleteFiles: true },
    });
    assert.equal(existsSync(singlePdf), false);
    assert.equal(deletedQaPaperIds.includes('paper-single'), true, 'single delete must also clean QA sessions');
  } finally {
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('D7-2: mcpClientConfig uses async TTL-cached Node probe and skips probing when packaged', async () => {
  clearSystemNodeProbeCache();
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-d7-mcp-'));
  try {
    const fakeNodeBin = path.join(root, 'node');
    writeFileSync(fakeNodeBin, 'stub');
    let nowMs = 10_000;
    let execCalls = 0;

    const fakeExecFile = ((command: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      execCalls += 1;
      setTimeout(() => {
        if (args[0] === 'node') {
          cb(null, `${fakeNodeBin}\n`);
        } else if (args[0] === '--version') {
          cb(null, 'v22.18.0\n');
        } else {
          cb(null, '22.18.0\n');
        }
      }, 15);
    }) as any;

    const probeOpts = {
      fs: { existsSync: (target: string) => path.resolve(target) === path.resolve(fakeNodeBin) },
      execFile: fakeExecFile,
      process: { platform: 'linux', versions: { electron: '35.0.0' }, execPath: '/electron' } as unknown as NodeJS.Process,
      platform: 'linux' as NodeJS.Platform,
      ttlMs: 5000,
      now: () => nowMs,
    };

    // Concurrent calls share a single in-flight async probe.
    const [first, second] = await Promise.all([
      probeSystemNodeCachedAsync(probeOpts),
      probeSystemNodeCachedAsync(probeOpts),
    ]);
    assert.equal(first.systemNodePath?.path, path.resolve(fakeNodeBin));
    assert.equal(first.systemNodeVersion, 'v22.18.0');
    assert.deepEqual(second, first);
    assert.equal(execCalls, 2, 'concurrent probe should only execute where/which + --version once');

    // Subsequent call within TTL hits memory cache with zero spawns.
    nowMs += 2000;
    const cached = await probeSystemNodeCachedAsync(probeOpts);
    assert.deepEqual(cached, first);
    assert.equal(execCalls, 2, 'cached probe within TTL must not spawn');

    // Once TTL expires, it re-probes asynchronously.
    nowMs += 4000;
    const refreshed = await probeSystemNodeCachedAsync(probeOpts);
    assert.equal(refreshed.systemNodeVersion, 'v22.18.0');
    assert.equal(execCalls, 4, 'expired cache must trigger a fresh async probe');

    // Packaged app skips dev-only Node probing completely.
    let devProbeInvocations = 0;
    const packagedCommands = createMcpClientConfigCommands({
      app: { isPackaged: true, getAppPath: () => root },
      appPaths: { dataDir: path.join(root, 'data') },
      probeSystemNode: async () => {
        devProbeInvocations += 1;
        return { systemNodePath: { path: fakeNodeBin, version: 'v22.18.0' }, systemNodeVersion: 'v22.18.0' };
      },
    });
    const packagedConfig = await packagedCommands.mcp_get_client_config();
    assert.equal(packagedConfig.mode, 'installed');
    assert.equal(devProbeInvocations, 0, 'packaged mode must skip dev-only Node probing');

    // Dev mode awaits the async probe cleanly.
    const devCommands = createMcpClientConfigCommands({
      app: { isPackaged: false, getAppPath: () => root },
      appPaths: { dataDir: path.join(root, 'data') },
      probeSystemNode: async () => {
        devProbeInvocations += 1;
        return { systemNodePath: { path: fakeNodeBin, version: 'v22.18.0' }, systemNodeVersion: 'v22.18.0' };
      },
    });
    const devConfig = await devCommands.mcp_get_client_config();
    assert.equal(devConfig.mode, 'development');
    assert.equal(devConfig.command, fakeNodeBin);
    assert.equal(devProbeInvocations, 1, 'development mode must invoke async Node probe');
  } finally {
    clearSystemNodeProbeCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('D7-3: fetchLatestRelease, listOpenAiModels, and zoteroApi enforce httpIO timeouts and body size limits', async () => {
  const originalFetch = globalThis.fetch;

  try {
    // 1. Timeout enforcement across all three modules.
    globalThis.fetch = createAbortAwareStallFetch() as typeof fetch;

    await assert.rejects(
      () => fetchLatestRelease({ timeoutMs: 25 }),
      (error: any) => error?.code === 'HTTP_TIMEOUT',
      'fetchLatestRelease must time out via httpIO',
    );
    await assert.rejects(
      () => listOpenAiModels({ baseUrl: 'https://api.example.com/v1', apiKey: 'k', timeoutMs: 25 }),
      (error: any) => error?.code === 'HTTP_TIMEOUT',
      'listOpenAiModels must time out via httpIO',
    );
    await assert.rejects(
      () => lookupZoteroKey('zotero-key', { timeoutMs: 25 }),
      (error: any) => error?.code === 'HTTP_TIMEOUT',
      'lookupZoteroKey must time out via httpIO',
    );
    await assert.rejects(
      () => listZoteroLibraryItems({ apiKey: 'zotero-key', userId: '42', timeoutMs: 25 }),
      (error: any) => error?.code === 'HTTP_TIMEOUT',
      'listZoteroLibraryItems must time out via httpIO',
    );

    // 2. Response body size limit enforcement (streamed chunked responses without content-length).
    const hugeJson = JSON.stringify({ tag_name: 'v9.9.9', body: 'x'.repeat(2048), data: [{ id: 'gpt-4' }], userID: 42 });
    globalThis.fetch = (async () => createChunkedResponse(hugeJson, 128)) as typeof fetch;

    await assert.rejects(
      () => fetchLatestRelease({ maxBytes: 256 }),
      (error: any) => error?.code === 'HTTP_RESPONSE_TOO_LARGE',
      'fetchLatestRelease must enforce maxBytes cap',
    );
    await assert.rejects(
      () => listOpenAiModels({ baseUrl: 'https://api.example.com/v1', apiKey: 'k', maxBytes: 256 }),
      (error: any) => error?.code === 'HTTP_RESPONSE_TOO_LARGE',
      'listOpenAiModels must enforce maxBytes cap',
    );
    await assert.rejects(
      () => lookupZoteroKey('zotero-key', { maxBytes: 256 }),
      (error: any) => error?.code === 'HTTP_RESPONSE_TOO_LARGE',
      'lookupZoteroKey must enforce maxBytes cap',
    );
    await assert.rejects(
      () => listZoteroLibraryItems({ apiKey: 'zotero-key', userId: '42', maxBytes: 256 }),
      (error: any) => error?.code === 'HTTP_RESPONSE_TOO_LARGE',
      'listZoteroLibraryItems must enforce maxBytes cap',
    );

    // 3. Zotero child attachment fetch also inherits timeout & size limits.
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes('/children')) {
        return createChunkedResponse(JSON.stringify([{ key: 'C1', data: { pad: 'y'.repeat(1024) } }]), 128);
      }
      return new Response(JSON.stringify([{ key: 'ITEM1', data: { itemType: 'journalArticle', title: 'T' } }]), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await assert.rejects(
      () => listZoteroLibraryItems({ apiKey: 'zotero-key', userId: '42', maxBytes: 256 }),
      (error: any) => error?.code === 'HTTP_RESPONSE_TOO_LARGE',
      'Zotero child items fetch must enforce maxBytes cap',
    );

    // 4. Happy paths still parse cleanly.
    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes('github.com')) {
        return new Response(JSON.stringify({ tag_name: 'v0.7.0', name: 'v0.7.0', html_url: 'https://example.com' }));
      }
      if (target.includes('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }));
      }
      return new Response(JSON.stringify({ userID: 77, username: 'alice' }));
    }) as typeof fetch;

    const release = await fetchLatestRelease();
    assert.equal(release.version, '0.7.0');
    const models = await listOpenAiModels({ baseUrl: 'https://api.example.com/v1', apiKey: 'k' });
    assert.deepEqual(models.models.map((item: { id: string }) => item.id), ['model-a', 'model-b']);
    const zoteroKey = await lookupZoteroKey('zotero-key');
    assert.equal(zoteroKey.userId, '77');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('D7-4: Crossref batch enrichment bounds concurrency to <= 3 and invalidates graphSnapshotCache', async () => {
  const appPaths = createIsolatedAppPaths('paperquay-d7-crossref-pool-');
  const store = createLibraryStore(appPaths);
  const originalFetch = globalThis.fetch;

  let active = 0;
  let maxActive = 0;
  let completedFetches = 0;

  globalThis.fetch = (async (_url: unknown) => {
    active += 1;
    if (active > maxActive) maxActive = active;
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      completedFetches += 1;
      return new Response(
        JSON.stringify({
          message: {
            reference: [{ DOI: `10.1000/cited-${completedFetches}`, 'article-title': `Ref ${completedFetches}` }],
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    } finally {
      active -= 1;
    }
  }) as typeof fetch;

  try {
    for (let i = 0; i < 8; i += 1) {
      store.savePaper(makePaper(`doi-paper-${i}`, { doi: `10.1000/batch-${i}` }));
    }

    const graphSnapshotCache = createGraphSnapshotCache();
    graphSnapshotCache.set({ scope: 'all' }, 'rev-1', { nodes: [] });
    const genBefore = graphSnapshotCache.stats().generation;
    const commands = createLibraryCommands({ appPaths, store, graphSnapshotCache });

    const summary = await commands.library_fetch_all_references({ force: true });
    assert.equal(summary.fetched, 8);
    assert.equal(summary.failed, 0);
    assert.ok(maxActive <= 3, `expected Crossref batch concurrency <= 3, observed ${maxActive}`);
    assert.ok(maxActive >= 2, `expected pooled concurrency (>= 2), observed ${maxActive}`);
    assert.ok(
      graphSnapshotCache.stats().generation > genBefore,
      'library_fetch_all_references must invalidate graphSnapshotCache',
    );
    assert.equal(graphSnapshotCache.get({ scope: 'all' }, 'rev-1'), null);

    // Also verify post-import background Crossref fetches respect concurrency <= 3 and invalidate graphSnapshotCache.
    active = 0;
    maxActive = 0;
    completedFetches = 0;
    const pdfPaths: string[] = [];
    const metadata: Record<string, { title: string; doi: string }> = {};
    for (let i = 0; i < 7; i += 1) {
      const pdf = path.join(appPaths.dataDir, `import-${i}.pdf`);
      writeFileSync(pdf, `%PDF-1.7\nimport payload ${i}`);
      pdfPaths.push(pdf);
      metadata[pdf] = { title: `Imported ${i}`, doi: `10.1000/imported-${i}` };
    }

    graphSnapshotCache.set({ scope: 'post-import' }, 'rev-2', { nodes: [] });
    const genBeforeImport = graphSnapshotCache.stats().generation;
    const imported = await commands.library_import_pdfs({
      request: { paths: pdfPaths, importMode: 'keep', metadata },
    });
    assert.equal(imported.filter((item: { status: string }) => item.status === 'imported').length, 7);

    // Wait for background Crossref pool to drain.
    const waitDeadline = Date.now() + 5000;
    while (completedFetches < 7 && Date.now() < waitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(completedFetches, 7, 'all 7 background Crossref fetches must complete');
    assert.ok(maxActive <= 3, `post-import Crossref concurrency must stay <= 3, observed ${maxActive}`);
    assert.ok(
      graphSnapshotCache.stats().generation > genBeforeImport,
      'post-import Crossref persistence must invalidate graphSnapshotCache',
    );
  } finally {
    globalThis.fetch = originalFetch;
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('D7-5: capture_system_screenshot enforces single-instance lock, pre-mkdir baseline, and deterministic cancellation', async () => {
  const appPaths = createIsolatedAppPaths('paperquay-d7-screenshot-');
  try {
    let clipboardState = Buffer.from('initial-image');
    let spawnCount = 0;
    let readCount = 0;
    let pngEncodes = 0;
    const spawnWaiters: Array<{ target: number; resolve: () => void }> = [];
    const readWaiters: Array<{ target: number; resolve: () => void }> = [];

    const waitForSpawn = (target: number) =>
      spawnCount >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            spawnWaiters.push({ target, resolve });
          });

    const waitForReads = (target: number) =>
      readCount >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            readWaiters.push({ target, resolve });
          });

    const notifyWaiters = (waiters: Array<{ target: number; resolve: () => void }>, current: number) => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (current >= waiters[i].target) {
          const waiter = waiters.splice(i, 1)[0];
          waiter.resolve();
        }
      }
    };

    const fakeClipboard = {
      readImage() {
        readCount += 1;
        notifyWaiters(readWaiters, readCount);
        const snapshot = clipboardState;
        return {
          isEmpty: () => snapshot.length === 0,
          getSize: () => ({ width: 10, height: 10 }),
          toBitmap: () => snapshot,
          toPNG: () => {
            pngEncodes += 1;
            return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), snapshot]);
          },
        };
      },
    };
    const fakeSpawn = () => {
      spawnCount += 1;
      notifyWaiters(spawnWaiters, spawnCount);
      const child = new EventEmitter() as EventEmitter & { unref?: () => void };
      child.unref = () => {};
      return child;
    };

    const commands = createFileCommands({
      appPaths,
      store: { load: () => ({ settings: { storageDir: appPaths.dataDir }, papers: [] }) },
      clipboard: fakeClipboard,
      spawn: fakeSpawn,
      platform: 'win32',
      screenshotPollIntervalMs: 10,
      screenshotTimeoutMs: 5000,
    });

    // Start first capture; a concurrent second call must reject immediately without spawning again.
    const firstPromise = commands.capture_system_screenshot();
    assert.equal(readCount, 1, 'baseline clipboard fingerprint must be sampled synchronously before async mkdir/spawn');
    await assert.rejects(
      () => commands.capture_system_screenshot(),
      (error: any) => error?.code === 'SCREENSHOT_CAPTURE_IN_PROGRESS',
      'overlapping capture_system_screenshot must be rejected by single-instance lock',
    );

    // Deterministically wait for spawn and >= 3 clipboard polls while clipboard is unchanged.
    await waitForSpawn(1);
    await waitForReads(4);
    assert.equal(spawnCount, 1, 'spawn must only run once while capture is active');
    assert.equal(pngEncodes, 0, 'bitmap comparison should avoid PNG re-encoding while clipboard is unchanged');

    // Deliver a new screenshot on the clipboard.
    clipboardState = Buffer.from('captured-frame-1');
    const captured = await firstPromise;
    assert.ok(captured?.path);
    assert.equal(existsSync(captured.path), true);
    assert.equal(pngEncodes, 1, 'toPNG should only encode once when new screenshot arrives');

    // Cancellation via AbortSignal aborts immediately and releases the lock.
    const abortController = new AbortController();
    const cancelledPromise = commands.capture_system_screenshot({ signal: abortController.signal });
    await waitForSpawn(2);
    abortController.abort();
    const cancelledResult = await cancelledPromise;
    assert.equal(cancelledResult, null);

    // Cancellation via destroyed webContents sender also aborts and releases the lock.
    const fakeSender = new EventEmitter() as EventEmitter & { isDestroyed: () => boolean };
    let destroyed = false;
    fakeSender.isDestroyed = () => destroyed;
    const senderCancelPromise = commands.capture_system_screenshot({}, { sender: fakeSender });
    await waitForSpawn(3);
    destroyed = true;
    fakeSender.emit('destroyed');
    assert.equal(await senderCancelPromise, null);

    // Cancellation via explicit capture_system_screenshot_cancel IPC releases the lock immediately.
    const ipcCancelPromise = commands.capture_system_screenshot();
    await waitForSpawn(4);
    assert.equal(await commands.capture_system_screenshot_cancel(), true);
    assert.equal(await commands.capture_system_screenshot_cancel(), false);
    assert.equal(await ipcCancelPromise, null);

    // Synchronous baseline capture: even if clipboard updates immediately before mkdir/spawn completes,
    // the new image is still detected reliably without any sleep.
    const nextPromise = commands.capture_system_screenshot();
    clipboardState = Buffer.from('captured-frame-2');
    const secondCapture = await nextPromise;
    assert.ok(secondCapture?.path);
    assert.equal(existsSync(secondCapture.path), true);
  } finally {
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('D7-6: staleTextIndexCache uses WeakMap keyed by DatabaseSync with isolated bounded per-DB maps', () => {
  assert.equal(
    ragIndexing.staleTextIndexCache instanceof WeakMap,
    true,
    'staleTextIndexCache must be a WeakMap so closed databases can be garbage-collected',
  );

  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-d7-rag-cache-'));
  const dbA = openDatabase(path.join(dir, 'a.sqlite'));
  const dbB = openDatabase(path.join(dir, 'b.sqlite'));

  try {
    // Index same (doc-1, mineru-markdown) with different chunk texts in two independent DBs.
    ragIndexing.indexDocument(dbA, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      title: 'Doc A',
      sourceSignature: 'sig-a',
      embeddingModelKey: 'model-x',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'only-in-db-a', embedding: [1, 0, 0, 0] }],
    });
    ragIndexing.indexDocument(dbB, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      title: 'Doc B',
      sourceSignature: 'sig-b',
      embeddingModelKey: 'model-x',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'only-in-db-b', embedding: [0, 1, 0, 0] }],
    });

    ragIndexing.prepareStagedRebuild(dbA, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-a-2',
      embeddingModelKey: 'model-x',
      totalChunkCount: 1,
    });
    ragIndexing.prepareStagedRebuild(dbB, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-b-2',
      embeddingModelKey: 'model-x',
      totalChunkCount: 1,
    });

    const reuseA = ragIndexing.stageReusedChunks(dbA, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-x',
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'only-in-db-a' }],
    });
    assert.deepEqual(reuseA.stagedChunkIds, ['c1']);

    // dbB must NOT read dbA's cached text map for the same (doc-1, mineru-markdown) key!
    const reuseBWrong = ragIndexing.stageReusedChunks(dbB, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-x',
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'only-in-db-a' }],
    });
    assert.deepEqual(reuseBWrong.stagedChunkIds, [], 'dbB must not hit dbA cache entries');

    const reuseBRight = ragIndexing.stageReusedChunks(dbB, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-x',
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'only-in-db-b' }],
    });
    assert.deepEqual(reuseBRight.stagedChunkIds, ['c1']);

    // Clearing dbA leaves dbB's per-DB cache intact.
    ragIndexing.failStagedRebuild(dbA, {
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      errorMessage: 'abort-a',
    });
    assert.equal(ragIndexing.staleTextIndexCache.get(dbA)?.has('doc-1::mineru-markdown'), false);
    assert.equal(ragIndexing.staleTextIndexCache.get(dbB)?.has('doc-1::mineru-markdown'), true);

    // Per-DB cache stays bounded at MAX_STALE_TEXT_INDEX_CACHE_ENTRIES.
    const cap = ragIndexing.MAX_STALE_TEXT_INDEX_CACHE_ENTRIES;
    for (let i = 0; i < cap + 5; i += 1) {
      const docKey = `bounded-doc-${i}`;
      ragIndexing.indexDocument(dbA, {
        documentKey: docKey,
        sourceType: 'mineru-markdown',
        title: docKey,
        sourceSignature: `sig-${i}`,
        embeddingModelKey: 'model-x',
        totalChunkCount: 1,
        chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: `text-${i}`, embedding: [1, 0, 0, 0] }],
      });
      ragIndexing.prepareStagedRebuild(dbA, {
        documentKey: docKey,
        sourceType: 'mineru-markdown',
        sourceSignature: `sig-${i}-next`,
        embeddingModelKey: 'model-x',
        totalChunkCount: 1,
      });
      ragIndexing.stageReusedChunks(dbA, {
        documentKey: docKey,
        sourceType: 'mineru-markdown',
        embeddingModelKey: 'model-x',
        chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: `text-${i}` }],
      });
    }
    assert.ok(
      (ragIndexing.staleTextIndexCache.get(dbA)?.size ?? 0) <= cap,
      `per-DB cache must stay bounded at <= ${cap}`,
    );
  } finally {
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
