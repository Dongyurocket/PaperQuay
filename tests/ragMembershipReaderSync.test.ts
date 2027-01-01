import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { computeReaderPathHotSync } from '../src/features/reader/readerPdfPathSync.ts';
import { loadScopedRagDocuments } from '../src/features/reader/readerQaScope.ts';
import type { IndexableRagEntry } from '../src/features/reader/useReaderRagIndexActions.ts';
import type { LiteraturePaper } from '../src/types/library.ts';
import type { PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';
import type { ScopedRagDocument } from '../src/services/localRag.ts';

async function loadRagIndexActionHelpers() {
  const { build, stop } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  try {
    const bundled = await build({
      entryPoints: ['src/features/reader/useReaderRagIndexActions.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
      external: ['react'],
      plugins: [{
        name: 'stub-non-helper-deps',
        setup(builder) {
          builder.onResolve({ filter: /libraryRagIndexing|mineru|confirmHost|toast|services\/rag/ }, (args) => ({
            path: args.path,
            namespace: 'stub',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            loader: 'js',
            contents: `
              export const flattenMineruPages = () => [];
              export const parseMineruPages = () => [];
              export const buildRagEmbeddingModelKey = () => '';
              export const cancelActiveRagIndexing = () => {};
              export const ragListIndexStatuses = async () => [];
              export const isRagAuthOrBillingError = () => false;
              export const resolveRagBatchForce = () => true;
              export const aggregateRagIndexStatus = () => 'none';
              export const groupRagIndexStatuses = () => ({});
              export const RAG_INDEX_STATUS_UPDATED_EVENT = 'paperquay:rag-index-status-updated';
              export const selectRagBatchTargets = () => ({ candidateIds: [], skipped: { unparsed: 0, excluded: 0, ready: 0, pending: 0, other: 0 } });
              export const summarizeRagIndexOverview = () => ({});
              export const indexLibraryPaperMineruSource = async () => ({ outcome: 'skipped' });
              export const inspectLibraryPaperMineruRagRefresh = async () => ({ needsRefresh: false });
              export const confirmAction = async () => false;
              export const toast = { info() {}, error() {}, success() {} };
            `,
          }));
        },
      }],
    });
    const mod = { exports: {} as Record<string, unknown> };
    new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, mod, mod.exports);
    return mod.exports as {
      resolveFreshIndexableEntry: typeof import('../src/features/reader/useReaderRagIndexActions.ts').resolveFreshIndexableEntry;
      resolveFreshBatchEntries: typeof import('../src/features/reader/useReaderRagIndexActions.ts').resolveFreshBatchEntries;
    };
  } finally {
    await stop();
  }
}

function makeWorkspaceItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  const itemKey = overrides.itemKey ?? 'paper-1';
  const workspaceId = overrides.workspaceId ?? `native-library:${itemKey}`;
  return {
    itemKey,
    title: 'Original Title',
    creators: 'Author A',
    year: '2025',
    itemType: 'pdf',
    attachmentFilename: 'paper-1.pdf',
    localPdfPath: 'C:/library/paper-1.pdf',
    primaryAttachmentId: 'att-1',
    sourceRevision: 1,
    sourcePaused: false,
    source: 'native-library',
    workspaceId,
    groupKey: workspaceId,
    ragEnabled: true,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<WorkspaceItem> = {}): IndexableRagEntry {
  const item = makeWorkspaceItem(overrides);
  return {
    documentKey: item.itemKey,
    workspaceId: item.workspaceId,
    title: item.title,
    ragEnabled: item.ragEnabled,
    item,
  };
}

function makePaper(
  id: string,
  patch: Partial<LiteraturePaper & { mineruStatus?: string | null }> = {},
): LiteraturePaper & { mineruStatus?: string | null } {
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
    importedAt: 100,
    updatedAt: 100,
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
    ...patch,
  } as LiteraturePaper & { mineruStatus?: string | null };
}

function makeBlock(text: string): PositionedMineruBlock[] {
  return [{
    type: 'paragraph',
    blockId: `${text}-block`,
    pageIndex: 0,
    blockIndex: 0,
    content: { paragraph_content: [{ type: 'text', content: text }] },
  } as PositionedMineruBlock];
}

test('H1: resolveFreshIndexableEntry prefers fresh SQLite item over stale cached ragEnabled=false entry', async () => {
  const { resolveFreshIndexableEntry } = await loadRagIndexActionHelpers();
  const staleCached = [makeEntry({ itemKey: 'paper-1', ragEnabled: false, sourcePaused: true, sourceRevision: 1 })];
  const freshItem = makeWorkspaceItem({ itemKey: 'paper-1', ragEnabled: true, sourcePaused: false, sourceRevision: 2 });

  const resolved = await resolveFreshIndexableEntry('paper-1', staleCached, async (key) => {
    assert.equal(key, 'paper-1');
    return freshItem;
  });

  assert.ok(resolved);
  assert.equal(resolved.ragEnabled, true);
  assert.equal(resolved.item.ragEnabled, true);
  assert.equal(resolved.item.sourcePaused, false);
  assert.equal(resolved.item.sourceRevision, 2);
});

test('H1: resolveFreshIndexableEntry falls back to cached entry when resolver is omitted, returns null, or throws', async () => {
  const { resolveFreshIndexableEntry } = await loadRagIndexActionHelpers();
  const cached = [makeEntry({ itemKey: 'paper-1', ragEnabled: true })];

  const withoutResolver = await resolveFreshIndexableEntry('paper-1', cached);
  assert.equal(withoutResolver?.documentKey, 'paper-1');

  const nullResolver = await resolveFreshIndexableEntry('paper-1', cached, async () => null);
  assert.equal(nullResolver?.documentKey, 'paper-1');

  const failingResolver = await resolveFreshIndexableEntry('paper-1', cached, async () => {
    throw new Error('ipc unavailable');
  });
  assert.equal(failingResolver?.documentKey, 'paper-1');
});

test('H1: resolveFreshBatchEntries refreshes explicit paperIds from SQLite instead of trusting stale cache', async () => {
  const { resolveFreshBatchEntries } = await loadRagIndexActionHelpers();
  const staleCached = [
    makeEntry({ itemKey: 'p1', ragEnabled: false }),
    makeEntry({ itemKey: 'p2', ragEnabled: false }),
  ];
  const freshById = new Map<string, WorkspaceItem>([
    ['p1', makeWorkspaceItem({ itemKey: 'p1', ragEnabled: true, sourceRevision: 3 })],
    ['p2', makeWorkspaceItem({ itemKey: 'p2', ragEnabled: true, sourceRevision: 4 })],
  ]);

  const resolved = await resolveFreshBatchEntries(
    ['p1', 'p2', 'p1'],
    staleCached,
    async (id) => freshById.get(id) ?? null,
  );

  assert.equal(resolved.length, 2);
  assert.deepEqual(resolved.map((e) => [e.documentKey, e.ragEnabled, e.item.sourceRevision]), [
    ['p1', true, 3],
    ['p2', true, 4],
  ]);

  // Without explicit paperIds, uses cached entries without invoking resolver
  let resolverCalls = 0;
  const all = await resolveFreshBatchEntries(undefined, staleCached, async () => {
    resolverCalls += 1;
    return null;
  });
  assert.equal(all.length, 2);
  assert.equal(resolverCalls, 0);
});

test('H2: computeReaderPathHotSync syncs ragEnabled, title, creators, year, sourcePaused without resetting PDF source or scroll state', () => {
  const pdfPath = 'C:/library/paper-1.pdf';
  const pdfSource = { kind: 'local-path' as const, path: pdfPath };
  const scrollPositions = {
    [`local:${pdfPath}`]: {
      sourceKey: `local:${pdfPath}`,
      page: 12,
      top: 240,
      left: 0,
      pageOffsetTop: 0,
      updatedAt: 1000,
    },
  };
  const readingHeatmaps = {
    [`local:${pdfPath}`]: {
      sourceKey: `local:${pdfPath}`,
      bins: [1, 2],
      totalMs: 300,
      updatedAt: 1000,
    },
  };

  // Case 1: activeAttachmentId branch
  const currentWithAttachment = makeWorkspaceItem({
    activeAttachmentId: 'att-1',
    ragEnabled: false,
    title: 'Old Title',
    creators: 'Old Author',
    year: '2023',
    sourcePaused: true,
    pdfVariants: [{ attachmentId: 'att-1', path: pdfPath, name: 'paper-1.pdf', role: 'Original' }],
  });
  const incomingWithAttachment = makeWorkspaceItem({
    activeAttachmentId: 'att-1',
    ragEnabled: true,
    title: 'New Title',
    creators: 'New Author',
    year: '2026',
    sourcePaused: false,
    pdfVariants: [{ attachmentId: 'att-1', path: pdfPath, name: 'paper-1.pdf', role: 'Original' }],
  });

  const syncedWithAttachment = computeReaderPathHotSync({
    currentDocument: currentWithAttachment,
    incomingDocument: incomingWithAttachment,
    currentPdfPath: pdfPath,
    currentPdfSource: pdfSource,
    currentSummarySourceKey: 'summary-key',
    scrollPositions,
    readingHeatmaps,
  });

  assert.equal(syncedWithAttachment.changed, true);
  assert.equal(syncedWithAttachment.nextDocument.ragEnabled, true);
  assert.equal(syncedWithAttachment.nextDocument.title, 'New Title');
  assert.equal(syncedWithAttachment.nextDocument.creators, 'New Author');
  assert.equal(syncedWithAttachment.nextDocument.year, '2026');
  assert.equal(syncedWithAttachment.nextDocument.sourcePaused, false);
  assert.equal(syncedWithAttachment.nextPdfSource, pdfSource);
  assert.equal(syncedWithAttachment.nextPdfPath, pdfPath);
  assert.equal(syncedWithAttachment.nextScrollPositions, scrollPositions);
  assert.equal(syncedWithAttachment.nextReadingHeatmaps, readingHeatmaps);
  assert.equal(syncedWithAttachment.nextSummarySourceKey, 'summary-key');
  assert.deepEqual(syncedWithAttachment.pathMap, {});

  // Case 2: non-activeAttachmentId branch
  const currentLegacy = makeWorkspaceItem({
    activeAttachmentId: undefined,
    ragEnabled: false,
    title: 'Old Legacy Title',
    creators: 'Old Legacy Author',
    year: '2022',
    sourcePaused: true,
  });
  const incomingLegacy = makeWorkspaceItem({
    activeAttachmentId: undefined,
    ragEnabled: true,
    title: 'New Legacy Title',
    creators: 'New Legacy Author',
    year: '2026',
    sourcePaused: false,
  });

  const syncedLegacy = computeReaderPathHotSync({
    currentDocument: currentLegacy,
    incomingDocument: incomingLegacy,
    currentPdfPath: pdfPath,
    currentPdfSource: pdfSource,
    currentSummarySourceKey: 'summary-key',
    scrollPositions,
    readingHeatmaps,
  });

  assert.equal(syncedLegacy.changed, true);
  assert.equal(syncedLegacy.nextDocument.ragEnabled, true);
  assert.equal(syncedLegacy.nextDocument.title, 'New Legacy Title');
  assert.equal(syncedLegacy.nextDocument.creators, 'New Legacy Author');
  assert.equal(syncedLegacy.nextDocument.year, '2026');
  assert.equal(syncedLegacy.nextDocument.sourcePaused, false);
  assert.equal(syncedLegacy.nextPdfSource, pdfSource);
  assert.equal(syncedLegacy.nextPdfPath, pdfPath);
  assert.equal(syncedLegacy.nextScrollPositions, scrollPositions);
  assert.equal(syncedLegacy.nextReadingHeatmaps, readingHeatmaps);
  assert.deepEqual(syncedLegacy.pathMap, {});

  // Case 3: unchanged metadata & paths => changed: false
  const unchanged = computeReaderPathHotSync({
    currentDocument: incomingLegacy,
    incomingDocument: { ...incomingLegacy },
    currentPdfPath: pdfPath,
    currentPdfSource: pdfSource,
    currentSummarySourceKey: 'summary-key',
    scrollPositions,
    readingHeatmaps,
  });
  assert.equal(unchanged.changed, false);
});

test('H4: loadScopedRagDocuments cacheKey invalidates on ragEnabled, sourceRevision, sourcePaused, and mineruStatus changes even with identical updatedAt', async () => {
  const cache = new Map<string, ScopedRagDocument>();
  let loads = 0;

  const runLoad = (
    paperPatch: Partial<LiteraturePaper & { mineruStatus?: string | null }>,
    itemPatch: Partial<WorkspaceItem>,
  ) =>
    loadScopedRagDocuments({
      papers: [makePaper('p1', paperPatch)],
      paperIds: ['p1'],
      ragSourceMode: 'mineru-markdown',
      cache,
      deps: {
        createItem: (paper) =>
          makeWorkspaceItem({
            itemKey: paper.id,
            ragEnabled: paper.ragEnabled,
            ...itemPatch,
          }),
        loadLibraryPreviewBlocks: async () => {
          loads += 1;
          return { blocks: makeBlock(`load-${loads}`) };
        },
        readLocalBinaryFile: async () => new Uint8Array(),
        extractPdfTextByPdfJs: async () => '',
        buildMineruMarkdownDocument: (blocks) => blocks[0]?.blockId ?? '',
      },
    });

  // Initial load
  const r1 = await runLoad({ ragEnabled: false, mineruStatus: 'missing' }, { sourceRevision: 1, sourcePaused: false });
  assert.equal(loads, 1);
  assert.equal(r1.documents[0].item.ragEnabled, false);

  // Same inputs => cache hit
  await runLoad({ ragEnabled: false, mineruStatus: 'missing' }, { sourceRevision: 1, sourcePaused: false });
  assert.equal(loads, 1);

  // Toggle ragEnabled false -> true with same updatedAt => cache miss
  const r2 = await runLoad({ ragEnabled: true, mineruStatus: 'missing' }, { sourceRevision: 1, sourcePaused: false });
  assert.equal(loads, 2);
  assert.equal(r2.documents[0].item.ragEnabled, true);

  // sourceRevision changes with same updatedAt => cache miss
  await runLoad({ ragEnabled: true, mineruStatus: 'missing' }, { sourceRevision: 2, sourcePaused: false });
  assert.equal(loads, 3);

  // sourcePaused changes with same updatedAt => cache miss
  await runLoad({ ragEnabled: true, mineruStatus: 'missing' }, { sourceRevision: 2, sourcePaused: true });
  assert.equal(loads, 4);

  // mineruStatus changes with same updatedAt => cache miss
  await runLoad({ ragEnabled: true, mineruStatus: 'parsed' }, { sourceRevision: 2, sourcePaused: true });
  assert.equal(loads, 5);
});

test('H1/H3/H4/L2: Reader.tsx and useQaSessions.ts wire all required state-sync event listeners', () => {
  const readerSource = readFileSync(
    path.resolve(process.cwd(), 'src/features/reader/Reader.tsx'),
    'utf8',
  ) + readFileSync(
    path.resolve(process.cwd(), 'src/features/reader/hooks/useReaderLibrarySync.ts'),
    'utf8',
  );
  const qaSessionsSource = readFileSync(
    path.resolve(process.cwd(), 'src/features/reader/hooks/useQaSessions.ts'),
    'utf8',
  );

  // Reader.tsx listens to membership, deletion, and category events
  assert.match(readerSource, /LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT/);
  assert.match(readerSource, /LIBRARY_PAPERS_DELETED_EVENT/);
  assert.match(readerSource, /LIBRARY_CATEGORIES_UPDATED_EVENT/);
  assert.match(readerSource, /updateReaderTabTitle\(workspaceId,\s*paper\.title\)/);
  assert.match(readerSource, /closeReaderTabsByDocumentIds\(deletedWorkspaceIds\)/);
  // H3: no one-shot lock preventing notePaperCandidates refreshes
  assert.doesNotMatch(readerSource, /notePaperCandidatesRequestedRef/);
  assert.match(readerSource, /notePaperCandidatesDirtyRef/);

  // useQaSessions.ts clears qaScopeDocumentsRef on all 4 invalidation events
  assert.match(qaSessionsSource, /NATIVE_PAPER_UPDATED_EVENT/);
  assert.match(qaSessionsSource, /LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT/);
  assert.match(qaSessionsSource, /LIBRARY_PAPERS_DELETED_EVENT/);
  assert.match(qaSessionsSource, /paperquay:native-mineru-status-updated/);
});
