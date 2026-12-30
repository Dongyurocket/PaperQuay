import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeLibraryWorkspaceItem } from '../src/features/reader/readerShared.ts';
import { computeReaderPathHotSync } from '../src/features/reader/readerPdfPathSync.ts';
import { createLibraryReadingWriter } from '../src/features/reader/libraryReadingProgress.ts';
import { isSideBySideTranslatedAttachment, resolvePaperPdfAttachment } from '../src/utils/libraryPaper.ts';
import type { LiteraturePaper } from '../src/types/library.ts';
import type { PaperHistoryRecord, WorkspaceItem } from '../src/types/reader.ts';
import {
  mapAnchorJump, attachmentHistory, canUseOriginal, matchesAttachment, selectReaderAttachment,
} from '../src/features/reader/readerAttachments.ts';

test('mapping selects the destination page and retains geometry only for exact matches', () => {
  const detail = { noteId: 'n', anchorId: 'a', blockId: 'old-block', pageIndex: 28,
    pdfLocation: { pageNumber: 29, boundingRect: { x: 1, y: 2, width: 3, height: 4 } } };
  const target = { attachmentId: 'new', pageNumber: 7, contentHash: 'hash', exact: false };
  const mapped = mapAnchorJump(detail, target);
  assert.equal(mapped.pageIndex, 6);
  assert.equal(mapped.blockId, null);
  assert.deepEqual(mapped.pdfLocation, { attachmentId: 'new', pageNumber: 7, contentHash: 'hash' });
  assert.deepEqual(mapAnchorJump(detail, { ...target, exact: true }).pdfLocation?.boundingRect, detail.pdfLocation.boundingRect);
  assert.equal(mapAnchorJump(detail, null), detail);
  assert.equal(detail.pageIndex, 28);
});

const attachments = ['old', 'new'].map(id => ({ id, kind: 'pdf', storedPath: id + '.pdf' }));
test('stored layout wins over the file name and only legacy basenames infer side by side', () => {
  const edition = { kind: 'translated-pdf', fileName: 'paper.pdf', storedPath: 'C:/library_sbs_files/paper.pdf', originalPath: null };
  assert.equal(isSideBySideTranslatedAttachment(edition), false);
  assert.equal(isSideBySideTranslatedAttachment({ ...edition, variant: ' Side-by-side ' }), true);
  assert.equal(isSideBySideTranslatedAttachment({ ...edition, fileName: 'paper_sbs.pdf' }), true);
  assert.equal(isSideBySideTranslatedAttachment({ ...edition, variant: 'default', fileName: 'paper_sbs.pdf' }), false);
});
test('explicit primary wins and null or dangling primary cannot open a historical file', () => {
  for (const id of ['new', null, 'gone']) {
    const paper = { attachments, primaryAttachmentId: id } as unknown as LiteraturePaper;
    assert.equal(resolvePaperPdfAttachment(paper)?.attachment.id, id === 'new' ? id : undefined);
  }
  assert.equal(resolvePaperPdfAttachment({ attachments } as LiteraturePaper)?.attachment.id, 'old');
});

const item = {
  source: 'native-library', workspaceId: 'native-library:p', itemKey: 'p',
  primaryAttachmentId: 'new', sourceRevision: 2, localPdfPath: 'new.pdf',
  pdfVariants: [
    { attachmentId: 'old', path: 'translated.pdf', role: 'Translated', name: 'old' },
    { attachmentId: 'new', path: 'new.pdf', role: 'Original', name: 'new' },
    { attachmentId: 'other', path: 'version.pdf', role: 'Version', name: 'other' },
    { attachmentId: 'extra', path: 'extra.pdf', role: 'Supplementary', name: 'extra' },
  ],
} as WorkspaceItem;

test('workspace keeps a translation readable with no primary and handles final removal', () => {
  const paper = {
    id: 'p', title: 'Test', authors: [], primaryAttachmentId: null, sourceRevision: 3,
    attachments: [{ id: 'old', fileName: 'translation.pdf', kind: 'translated-pdf', storedPath: 'translation.pdf' }],
  } as unknown as LiteraturePaper;
  const view = createNativeLibraryWorkspaceItem(paper)!;
  assert.equal(view.activeAttachmentId, 'old');
  assert.equal(view.primaryAttachmentId, null);
  assert.equal(canUseOriginal(view), false);
  assert.equal(createNativeLibraryWorkspaceItem({ ...paper, attachments: [] }), null);
});

test('new translation reusing the old path must not inherit the previous page', () => {
  const currentDocument = { ...item, activeAttachmentId: 'new' };
  const incomingDocument = { ...currentDocument,
    pdfVariants: item.pdfVariants!.map(entry => entry.attachmentId === 'old'
      ? { ...entry, attachmentId: 'replacement' } : entry) };
  const key = 'local:translated.pdf';
  const synced = computeReaderPathHotSync({
    currentDocument, incomingDocument, currentPdfPath: 'new.pdf',
    currentPdfSource: { kind: 'local-path', path: 'new.pdf' }, currentSummarySourceKey: '',
    scrollPositions: { [key]: { sourceKey: key, page: 29, top: 0, left: 0, pageOffsetTop: 0, updatedAt: 1 } },
    readingHeatmaps: {},
  });
  assert.equal(synced.nextScrollPositions[key], undefined);
  assert.equal(synced.nextScrollPositions['attachment:old']?.page, 29);
});

test('pending primary progress can be invalidated before the next revision', () => {
  const sent: number[] = [];
  const writer = createLibraryReadingWriter(async update => { sent.push(update.readingProgress!); });
  writer.record({ paperId: 'p', attachmentId: 'old', sourceRevision: 1, lastReadAt: 1, readingProgress: 1 });
  writer.discard();
  writer.record({ paperId: 'p', attachmentId: 'new', sourceRevision: 2, lastReadAt: 2, readingProgress: 0.1 });
  writer.flush();
  assert.deepEqual(sent, [0.1]);
});

test('temporary versions stay local and pause original work', () => {
  for (const id of ['old', 'other', 'extra']) {
    const view = selectReaderAttachment(item, id);
    assert.equal(view.activeAttachmentId, id);
    assert.equal(view.primaryAttachmentId, 'new');
    assert.equal(canUseOriginal(view), false);
  }
  assert.equal(canUseOriginal(selectReaderAttachment(item, 'removed')), true);
  assert.equal(canUseOriginal({ ...item, sourcePaused: true }), false);
  assert.equal(item.localPdfPath, 'new.pdf');
});

test('29-page history follows attachment across role change and relocation, never path reuse', () => {
  const history = {
    document: { ...item, primaryAttachmentId: 'old', sourceRevision: 1,
      pdfVariants: [{ attachmentId: 'old', path: 'new.pdf' }] },
    pdfScrollPositions: { 'local:new.pdf': { page: 29, sourceKey: 'local:new.pdf' } },
    pdfReadingHeatmaps: { 'local:new.pdf': { totalMs: 900, sourceKey: 'local:new.pdf' } },
  } as unknown as PaperHistoryRecord;
  const restored = attachmentHistory(history, item);
  assert.equal(restored.pdfScrollPositions['local:new.pdf'], undefined);
  assert.equal(restored.pdfReadingHeatmaps['local:new.pdf'], undefined);
  assert.equal(restored.pdfScrollPositions['local:translated.pdf']?.page, 29);
  assert.equal(restored.pdfReadingHeatmaps['local:translated.pdf']?.totalMs, 900);
  assert.equal(matchesAttachment(item, { attachmentId: 'old' }), false);
  assert.equal(matchesAttachment(selectReaderAttachment(item, 'old'), { attachmentId: 'old' }), true);
  assert.equal(matchesAttachment(item, {}), false);
});

test('native projection refreshes metadata without replacing the PDF source or view state', () => {
  const paper = {
    id: 'p', title: 'Test', authors: [], primaryAttachmentId: 'primary',
    attachments: [
      { id: 'primary', kind: 'pdf', storedPath: 'original.pdf', fileName: 'original.pdf' },
      { id: 'translated', kind: 'translated-pdf', storedPath: 'copy.pdf', fileName: 'copy.pdf', language: 'und' },
    ],
  } as unknown as LiteraturePaper;
  const document = createNativeLibraryWorkspaceItem(paper)!;
  const incoming = createNativeLibraryWorkspaceItem({ ...paper, attachments: paper.attachments.map(attachment =>
    attachment.id === 'translated' ? { ...attachment, language: 'zh-CN', variant: 'sbs' } : attachment) })!;
  assert.equal(incoming.translatedAttachmentId, 'translated');
  for (const id of ['primary', 'translated']) {
    const currentDocument = selectReaderAttachment(document, id);
    const incomingDocument = selectReaderAttachment(incoming, id);
    const path = currentDocument.localPdfPath!;
    const source = { kind: 'local-path' as const, path };
    const scrollPositions = { ['local:' + path]: { sourceKey: 'local:' + path, page: 6, top: 12, left: 0, pageOffsetTop: 0, updatedAt: 1 } };
    const sync = computeReaderPathHotSync({ currentDocument, incomingDocument, currentPdfPath: path,
      currentPdfSource: source, currentSummarySourceKey: 'summary', scrollPositions, readingHeatmaps: {} });
    assert.ok(sync.changed);
    assert.equal(sync.nextDocument.pdfVariants?.find(v => v.attachmentId === 'translated')?.language, 'zh-CN');
    assert.equal(sync.nextPdfSource, source);
    assert.equal(sync.nextPdfPath, path);
    assert.equal(sync.nextScrollPositions, scrollPositions);
    assert.equal(sync.nextSummarySourceKey, 'summary');
    assert.deepEqual(sync.pathMap, {});
  }
});

test('R7: attachmentRebuildSteps passes extractDir and handles deliveredByPath + qualitySummary', async () => {
  const { build, stop } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const previousWindow = (globalThis as Record<string, unknown>).window;
  const previousCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;

  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const parseCalls: Array<Record<string, unknown>> = [];
  const cacheCalls: Array<Record<string, unknown>> = [];
  const indexCalls: Array<Record<string, unknown>> = [];
  const emittedPapers: unknown[] = [];

  class MockCustomEvent<D = unknown> {
    type: string;
    detail: D;
    constructor(type: string, init?: { detail?: D }) {
      this.type = type;
      this.detail = init?.detail as D;
    }
  }

  (globalThis as Record<string, unknown>).CustomEvent = MockCustomEvent;
  (globalThis as Record<string, unknown>).window = {
    dispatchEvent(event: { type: string; detail: unknown }) {
      dispatched.push({ type: event.type, detail: event.detail });
      return true;
    },
  };
  (globalThis as Record<string, unknown>).__r7Mocks = {
    paper: {
      id: 'paper-r7',
      title: 'Long Doc',
      authors: [],
      primaryAttachmentId: 'att-new',
      sourceRevision: 2,
      ragEnabled: true,
      attachments: [
        { id: 'att-new', kind: 'pdf', storedPath: 'C:/storage/long.pdf', fileName: 'long.pdf' },
      ],
    },
    settings: {
      mineruCacheDir: 'C:/mineru-cache',
      mineruApiBaseUrl: 'https://mineru.net',
      mineruModelVersion: 'vlm',
      mineruLanguage: 'auto',
      mineruOcrMode: 'auto',
      localRagEnabled: true,
      ragSourceMode: 'mineru-preferred',
      embeddingBaseUrl: 'https://embed.example/v1',
      embeddingModel: 'text-embedding-3-small',
      embeddingDimensions: 1536,
      embeddingRequestTimeoutSeconds: 30,
      embeddingBatchSize: 16,
    },
    secrets: {
      mineruApiToken: 'secret-token',
      embeddingApiKey: 'embed-key',
    },
    parseCalls,
    cacheCalls,
    indexCalls,
    emittedPapers,
  };

  try {
    const bundled = await build({
      entryPoints: ['src/features/literature/attachmentRebuild.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
      plugins: [{
        name: 'r7-mocks',
        setup(builder) {
          builder.onResolve({ filter: /appSettingsCache/ }, () => ({ path: 'appSettingsCache', namespace: 'm' }));
          builder.onResolve({ filter: /services\/library/ }, () => ({ path: 'library', namespace: 'm' }));
          builder.onResolve({ filter: /libraryEvents/ }, () => ({ path: 'libraryEvents', namespace: 'm' }));
          builder.onResolve({ filter: /mineruOcrFallback/ }, () => ({ path: 'mineruOcrFallback', namespace: 'm' }));
          builder.onResolve({ filter: /libraryRagIndexing/ }, () => ({ path: 'libraryRagIndexing', namespace: 'm' }));
          builder.onResolve({ filter: /pdfHealthProbe/ }, () => ({ path: 'pdfHealthProbe', namespace: 'm' }));
          builder.onResolve({ filter: /readerLibraryPreview/ }, () => ({ path: 'readerLibraryPreview', namespace: 'm' }));
          builder.onLoad({ filter: /.*/, namespace: 'm' }, (args) => {
            if (args.path === 'appSettingsCache') {
              return {
                loader: 'js',
                contents: `
                  export const getAppSettingsSnapshot = () => ({ settings: globalThis.__r7Mocks.settings });
                  export const getAppSettingsSecretsSnapshot = () => globalThis.__r7Mocks.secrets;
                `,
              };
            }
            if (args.path === 'library') {
              return { loader: 'js', contents: 'export const getLibraryPaper = async () => globalThis.__r7Mocks.paper;' };
            }
            if (args.path === 'libraryEvents') {
              return { loader: 'js', contents: 'export const emitNativePaperUpdated = (p) => globalThis.__r7Mocks.emittedPapers.push(p);' };
            }
            if (args.path === 'mineruOcrFallback') {
              return {
                loader: 'js',
                contents: `
                  export const getMissingMineruCredentialMessage = () => null;
                  export const runDocumentParseWithFallback = async (req) => {
                    globalThis.__r7Mocks.parseCalls.push(req);
                    return {
                      result: {
                        batchId: 'b-1',
                        dataId: 'd-1',
                        fileName: 'long.pdf',
                        state: 'done',
                        fullZipUrl: '',
                        contentJsonText: null,
                        middleJsonText: null,
                        markdownText: null,
                        assetRootDir: req.extractDir,
                        contentJsonPath: req.extractDir + '/content_list_v2.json',
                        middleJsonPath: req.extractDir + '/middle.json',
                        markdownPath: req.extractDir + '/full.md',
                        layoutJsonPath: null,
                        zipEntries: [],
                        deliveredByPath: true,
                      },
                      jsonText: JSON.stringify([[{ type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'Clean paragraph' }] } }]]),
                      blockCount: 1,
                      usedOcr: false,
                      resolvedLanguage: 'en',
                      modelVersion: 'vlm',
                    };
                  };
                `,
              };
            }
            if (args.path === 'libraryRagIndexing') {
              return {
                loader: 'js',
                contents: `
                  export const resolveLibraryRagEmbeddingOptions = () => ({ baseUrl: 'https://embed.example/v1', apiKey: 'k', model: 'm' });
                  export const indexLibraryPaperMineruSource = async (input) => {
                    globalThis.__r7Mocks.indexCalls.push(input);
                    return { outcome: 'indexed' };
                  };
                `,
              };
            }
            if (args.path === 'pdfHealthProbe') {
              return { loader: 'js', contents: 'export const probePdfForMineruParse = async () => null;' };
            }
            return {
              loader: 'js',
              contents: `
                export const writeMineruParseCache = async (input) => {
                  globalThis.__r7Mocks.cacheCalls.push(input);
                  return {
                    directory: input.assetRootDir,
                    contentJsonPath: input.assetRootDir + '/content_list_v2.json',
                    middleJsonPath: input.assetRootDir + '/middle.json',
                    markdownPath: input.assetRootDir + '/full.md',
                    manifestPath: input.assetRootDir + '/paper_reader_manifest.json',
                  };
                };
              `,
            };
          });
        },
      }],
    });
    const mod = { exports: {} as Record<string, unknown> };
    new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, mod, mod.exports);
    const { attachmentRebuildSteps } = mod.exports as {
      attachmentRebuildSteps: typeof import('../src/features/literature/attachmentRebuild.ts').attachmentRebuildSteps;
    };

    const steps = attachmentRebuildSteps(
      { paperId: 'paper-r7', sourceRevision: 2, primaryAttachmentId: 'att-new' } as never,
      'C:/storage',
      (zh) => zh,
    );
    for (const step of steps) {
      await step();
    }

    assert.equal(parseCalls.length, 1);
    assert.ok(typeof parseCalls[0].extractDir === 'string' && String(parseCalls[0].extractDir).startsWith('C:/mineru-cache'));
    assert.equal(cacheCalls.length, 1);
    assert.equal(cacheCalls[0].contentJsonText, null);
    assert.ok(cacheCalls[0].qualitySummary && typeof cacheCalls[0].qualitySummary === 'object');
    assert.equal(indexCalls.length, 1);
    assert.equal(indexCalls[0].contentJsonPath, `${parseCalls[0].extractDir}/content_list_v2.json`);
    assert.equal(indexCalls[0].markdownPath, `${parseCalls[0].extractDir}/full.md`);
    assert.equal(indexCalls[0].mineruPath, `${parseCalls[0].extractDir}/content_list_v2.json`);
    assert.ok(dispatched.some((event) => event.type === 'paperquay:native-mineru-status-updated'));
    assert.equal(emittedPapers.length, 1);
  } finally {
    await stop();
    delete (globalThis as Record<string, unknown>).__r7Mocks;
    if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = previousWindow;
    if (previousCustomEvent === undefined) delete (globalThis as Record<string, unknown>).CustomEvent;
    else (globalThis as Record<string, unknown>).CustomEvent = previousCustomEvent;
  }
});

test('S6: pdfAttachmentLifecycle jobAndCacheImpacts reads mineru_status, awaits async RAG statuses, and falls back to cross_process_job_leases', async (t) => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
  const { previewAttachmentChange } = require('../electron/backend/pdfAttachmentLifecycle.cjs');
  const { acquireJobLease, createProcessOwnerId } = require('../electron/shared/crossProcessLease.cjs');
  const { hashFile } = require('../electron/backend/utils.cjs');

  const workRoot = path.resolve('.tmp-work', 'w1-b-test', `s6-${Date.now()}`);
  await fs.mkdir(workRoot, { recursive: true });
  const appPaths = {
    dataDir: workRoot,
    libraryPath: path.join(workRoot, 'library.json'),
    libraryDatabasePath: path.join(workRoot, 'library.sqlite'),
    configPath: path.join(workRoot, 'settings.json'),
  };
  const store = createLibraryStore(appPaths);
  t.after(async () => {
    store.close();
    await fs.rm(workRoot, { recursive: true, force: true });
  });

  const pdfA = path.join(workRoot, 'a.pdf');
  const pdfB = path.join(workRoot, 'b.pdf');
  const { PDFDocument } = require('pdf-lib');
  const docA = await PDFDocument.create();
  docA.addPage();
  await fs.writeFile(pdfA, await docA.save());
  const docB = await PDFDocument.create();
  docB.addPage();
  docB.addPage();
  await fs.writeFile(pdfB, await docB.save());

  const library = store.load();
  library.settings.storageDir = path.join(workRoot, 'managed');
  library.papers.push({
    id: 'p-s6',
    title: 'Lifecycle Impact Paper',
    importedAt: 1,
    updatedAt: 1,
    ragEnabled: true,
    primaryAttachmentId: 'att-a',
    sourceRevision: 1,
    attachments: [{
      id: 'att-a',
      paperId: 'p-s6',
      kind: 'pdf',
      storedPath: pdfA,
      fileName: 'a.pdf',
      contentHash: await hashFile(pdfA),
      ownership: 'managed',
      missing: false,
      pageCount: 1,
    }],
  });
  store.save(library);

  const db = store.getDatabase();
  db.prepare(
    'INSERT OR REPLACE INTO paper_processing_status (paper_id, mineru_status, updated_at) VALUES (?, ?, ?)',
  ).run('p-s6', 'parsed', Date.now());

  const ownerId = createProcessOwnerId();
  acquireJobLease(db, {
    leaseKey: 'rag:p-s6',
    jobKind: 'rag-index',
    ownerId,
    ttlMs: 60_000,
    metadata: { paperId: 'p-s6' },
  });
  acquireJobLease(db, {
    leaseKey: 'mineru:p-s6',
    jobKind: 'mineru-parse',
    ownerId,
    ttlMs: 60_000,
    metadata: { paperId: 'p-s6' },
  });

  const ragCalls: Array<Record<string, unknown>> = [];
  const preview = await previewAttachmentChange(
    {
      appPaths,
      store,
      ragStore: {
        available: true,
        async getDocumentIndexStatus(req: { documentKey: string; sourceType: string }) {
          ragCalls.push(req);
          if (req.sourceType === 'mineru-markdown') return { status: 'lexical-only', chunkCount: 0 };
          return { status: 'ready', chunkCount: 12 };
        },
      },
    },
    { paperId: 'p-s6', action: 'replace', attachmentId: 'att-a', sourcePath: pdfB },
  );

  assert.equal(preview.affectedJobs.find((item: { type: string }) => item.type === 'parseCache')?.count, 1);
  assert.equal(preview.affectedJobs.find((item: { type: string }) => item.type === 'index')?.count, 2);
  assert.equal(preview.affectedJobs.find((item: { type: string }) => item.type === 'RAG')?.count, 1);
  assert.equal(preview.affectedJobs.find((item: { type: string }) => item.type === 'MinerU')?.count, 1);
  assert.deepEqual(
    ragCalls.map((call) => [call.documentKey, call.sourceType]),
    [['p-s6', 'mineru-markdown'], ['p-s6', 'pdf-text']],
  );

  db.prepare('UPDATE paper_processing_status SET mineru_status=? WHERE paper_id=?').run('missing', 'p-s6');
  const previewInjected = await previewAttachmentChange(
    {
      appPaths,
      store,
      ragStore: {
        available: true,
        async getDocumentIndexStatus() {
          return null;
        },
      },
      getActiveRagPaperIds: async () => new Set<string>(),
      getActiveMineruPaperIds: () => ['p-s6'],
    },
    { paperId: 'p-s6', action: 'replace', attachmentId: 'att-a', sourcePath: pdfB },
  );
  assert.equal(previewInjected.affectedJobs.find((item: { type: string }) => item.type === 'parseCache')?.count, 0);
  assert.equal(previewInjected.affectedJobs.find((item: { type: string }) => item.type === 'index')?.count, 0);
  assert.equal(previewInjected.affectedJobs.find((item: { type: string }) => item.type === 'RAG')?.count, 0);
  assert.equal(previewInjected.affectedJobs.find((item: { type: string }) => item.type === 'MinerU')?.count, 1);
});

test('S8: library_import_pdfs respects preserveOriginalPath=false by setting originalPath to null', async (t) => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
  const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');

  const workRoot = path.resolve('.tmp-work', 'w1-b-test', `s8-${Date.now()}`);
  await fs.mkdir(workRoot, { recursive: true });
  const appPaths = {
    dataDir: workRoot,
    libraryPath: path.join(workRoot, 'library.json'),
    libraryDatabasePath: path.join(workRoot, 'library.sqlite'),
    configPath: path.join(workRoot, 'settings.json'),
  };
  const store = createLibraryStore(appPaths);
  t.after(async () => {
    store.close();
    await fs.rm(workRoot, { recursive: true, force: true });
  });

  const pdfPath = path.join(workRoot, 'import-sample.pdf');
  await fs.writeFile(pdfPath, '%PDF-1.7\nsample\n');

  const library = store.load();
  library.settings.storageDir = path.join(workRoot, 'storage');
  library.settings.importMode = 'copy';
  library.settings.preserveOriginalPath = false;
  store.save(library);

  const commands = createLibraryCommands({ appPaths, store });
  const results = await commands.library_import_pdfs({ request: { paths: [pdfPath] } });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'imported');
  assert.equal(results[0].paper.attachments[0].originalPath, null);
});

test('H2: libraryMetadata enforces single-flight mutex, AbortController cancellation, and lightweight DB projection', async (t) => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
  const {
    createLibraryMetadataCommands,
    cancelLibraryFetchAllReferences,
    cancelLibraryBackfillAuthorAffiliations,
  } = require('../electron/backend/libraryMetadata.cjs');

  const workRoot = path.resolve('.tmp-work', 'w1-b-test', `h2-${Date.now()}`);
  await fs.mkdir(workRoot, { recursive: true });
  const appPaths = {
    dataDir: workRoot,
    libraryPath: path.join(workRoot, 'library.json'),
    libraryDatabasePath: path.join(workRoot, 'library.sqlite'),
    configPath: path.join(workRoot, 'settings.json'),
  };
  const store = createLibraryStore(appPaths);
  t.after(async () => {
    store.close();
    await fs.rm(workRoot, { recursive: true, force: true });
  });

  store.savePaper({
    id: 'p-h2-1',
    title: 'Paper One',
    doi: '10.1000/h2-1',
    importedAt: 1,
    updatedAt: 1,
    authors: [{ id: 'author-h2-1', name: 'Alice Smith', givenName: 'Alice', familyName: 'Smith', affiliation: null, orcid: null, sortOrder: 0 }],
    attachments: [],
    tags: [],
    categoryIds: [],
    keywords: [],
  });
  store.savePaper({
    id: 'p-h2-2',
    title: 'Paper Two',
    doi: '10.1000/h2-2',
    importedAt: 2,
    updatedAt: 2,
    authors: [{ id: 'author-h2-2', name: 'Bob Lee', givenName: 'Bob', familyName: 'Lee', affiliation: null, orcid: null, sortOrder: 0 }],
    attachments: [],
    tags: [],
    categoryIds: [],
    keywords: [],
  });

  let fullLoadCalls = 0;
  const wrappedStore = Object.create(store);
  wrappedStore.load = () => {
    fullLoadCalls += 1;
    return store.load();
  };

  let releaseFirstRef!: () => void;
  const firstRefStarted = new Promise<void>((resolve) => {
    releaseFirstRef = resolve;
  });

  const cmds = createLibraryMetadataCommands({
    store: wrappedStore,
    httpLimits: {},
    fetchReferencesFn: async (_doi: string, _paperId: string, limits: { signal?: AbortSignal }) => {
      releaseFirstRef();
      if (limits?.signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve([]), 5000);
        limits?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
    fetchJson: async (_url: string, _label: string, limits: { signal?: AbortSignal }) => {
      if (limits?.signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({}), 5000);
        limits?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
  });

  const firstRun = cmds.library_fetch_all_references({ force: true });
  await firstRefStarted;
  await assert.rejects(
    cmds.library_fetch_all_references({ force: true }),
    (err: { code?: string }) => err?.code === 'JOB_ALREADY_RUNNING',
  );
  const cancelRefRes = cancelLibraryFetchAllReferences();
  assert.equal(cancelRefRes.cancelled, true);
  const refOutcome = await firstRun;
  assert.equal(refOutcome.cancelled, true);
  assert.equal(fullLoadCalls, 0, 'library_fetch_all_references must use lightweight SQL projection');

  let releaseAffil!: () => void;
  const affilStarted = new Promise<void>((resolve) => {
    releaseAffil = resolve;
  });
  const affilCmds = createLibraryMetadataCommands({
    store: wrappedStore,
    httpLimits: {},
    fetchJson: async (_url: string, _label: string, limits: { signal?: AbortSignal }) => {
      releaseAffil();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ authorships: [] }), 5000);
        limits?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
  });

  const affilRun = affilCmds.library_backfill_author_affiliations({ force: true });
  await affilStarted;
  await assert.rejects(
    affilCmds.library_backfill_author_affiliations({ force: true }),
    (err: { code?: string }) => err?.code === 'JOB_ALREADY_RUNNING',
  );
  const cancelAffilRes = cancelLibraryBackfillAuthorAffiliations();
  assert.equal(cancelAffilRes.cancelled, true);
  const affilOutcome = await affilRun;
  assert.equal(affilOutcome.cancelled, true);
  assert.equal(fullLoadCalls, 0, 'library_backfill_author_affiliations must use lightweight SQL projection');
});

test('H4: deleteLibraryPaper, batchDeleteLibraryPapers, and commitLibraryAttachmentChange emit RAG_INDEX_STATUS_UPDATED_EVENT', async () => {
  const { build, stop } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { RAG_INDEX_STATUS_UPDATED_EVENT } = await import('../src/services/ragIndexStatus.ts');

  const previousWindow = (globalThis as Record<string, unknown>).window;
  const previousCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;
  const events: Array<{ type: string; detail: { documentKey?: string } }> = [];

  class MockCustomEvent<D = unknown> {
    type: string;
    detail: D;
    constructor(type: string, init?: { detail?: D }) {
      this.type = type;
      this.detail = init?.detail as D;
    }
  }

  (globalThis as Record<string, unknown>).CustomEvent = MockCustomEvent;
  (globalThis as Record<string, unknown>).window = {
    dispatchEvent(event: { type: string; detail: { documentKey?: string } }) {
      events.push(event);
      return true;
    },
    paperquay: {
      async invoke(cmd: string, args: { request?: Record<string, unknown> }) {
        if (cmd === 'library_batch_delete_papers') {
          return { deleted: 2, ragFailures: [], fileFailures: [] };
        }
        if (cmd === 'library_commit_attachment_change') {
          return { paperId: args?.request?.paperId ?? 'p-commit' };
        }
        return undefined;
      },
    },
  };

  try {
    const bundled = await build({
      entryPoints: ['src/services/library.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
    });
    const mod = { exports: {} as Record<string, unknown> };
    new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, mod, mod.exports);
    const {
      deleteLibraryPaper,
      batchDeleteLibraryPapers,
      commitLibraryAttachmentChange,
    } = mod.exports as typeof import('../src/services/library.ts');

    await deleteLibraryPaper({ paperId: 'p-del-1', deleteFiles: false });
    await batchDeleteLibraryPapers({ paperIds: ['p-del-2', 'p-del-3'], deleteFiles: false });
    await commitLibraryAttachmentChange({
      paperId: 'p-commit-4',
      action: 'replace',
      previewVersion: 'v1',
      expectedUpdatedAt: 1,
      requestId: 'req-1',
    } as never);

    const ragKeys = events
      .filter((event) => event.type === RAG_INDEX_STATUS_UPDATED_EVENT)
      .map((event) => event.detail?.documentKey);
    assert.deepEqual(ragKeys, ['p-del-1', 'p-del-2', 'p-del-3', 'p-commit-4']);
  } finally {
    await stop();
    if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = previousWindow;
    if (previousCustomEvent === undefined) delete (globalThis as Record<string, unknown>).CustomEvent;
    else (globalThis as Record<string, unknown>).CustomEvent = previousCustomEvent;
  }
});
