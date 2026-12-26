import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';
import { DEFAULT_SETTINGS, normalizeReaderSettings } from '../src/features/reader/readerShared.ts';
import {
  buildMineruRagChunks,
  prepareReaderRagDocument,
} from '../src/features/reader/readerRag.ts';
import {
  PAPER_QA_SQLITE_MIGRATION_KEY,
  cleanupLegacyPaperHistoryQaStorage,
  invalidatePaperHistoryCache,
} from '../src/utils/paperHistory.ts';

test.after(stopEsbuild);
const require = createRequire(import.meta.url);

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
}

test('Batch 1 defaults to mineru-preferred and normalizes vector quantization', () => {
  assert.equal(DEFAULT_SETTINGS.ragSourceMode, 'mineru-preferred');
  assert.equal(DEFAULT_SETTINGS.ragVectorQuantization, 'float32');
  assert.equal(normalizeReaderSettings({ ragSourceMode: 'hybrid' }).ragSourceMode, 'hybrid');
  assert.equal(normalizeReaderSettings({ ragVectorQuantization: 'int8' }).ragVectorQuantization, 'int8');
});

test('mineru-preferred selects MinerU alone and falls back to PDF text', () => {
  const item = { itemKey: 'paper-1', title: 'Paper 1' } as any;
  const mineruBlocks = [{
    type: 'paragraph', blockId: 'p1', pageIndex: 0, blockIndex: 0, content: { text: 'MinerU body text with enough content.' },
  }] as any;
  const withMineru = prepareReaderRagDocument({
    item,
    settings: { ragSourceMode: 'mineru-preferred' },
    mineruBlocks,
    mineruDocumentText: 'MinerU body text with enough content.',
    pdfDocumentText: '# Page 1\nPDF fallback text',
  });
  assert.deepEqual(withMineru.sources.map((source) => source.sourceType), ['mineru-markdown']);

  const withoutMineru = prepareReaderRagDocument({
    item,
    settings: { ragSourceMode: 'mineru-preferred' },
    mineruBlocks: [],
    mineruDocumentText: '',
    pdfDocumentText: '# Page 1\nPDF fallback text with enough content.',
  });
  assert.deepEqual(withoutMineru.sources.map((source) => source.sourceType), ['pdf-text']);
});

test('RAG chunk post-processing removes numeric noise, folds headings, and merges short bodies', () => {
  const chunks = buildMineruRagChunks([
    { type: 'title', blockId: 'h1', pageIndex: 0, blockIndex: 0, content: { text: 'Results', text_level: 1 } },
    { type: 'paragraph', blockId: 'p1', pageIndex: 0, blockIndex: 1, content: { text: 'The measured result is stable across the tested range.' } },
    { type: 'paragraph', blockId: 'noise', pageIndex: 0, blockIndex: 2, content: { text: '4426 1.18' } },
  ] as any);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.blockId, 'p1');
  assert.match(chunks[0]?.text ?? '', /Results/);
  assert.doesNotMatch(chunks[0]?.text ?? '', /4426 1\.18/);
});

test('legacy history cleanup strips QA payloads idempotently and prunes supplied deleted papers', () => {
  const storage = new MemoryStorage();
  let setCalls = 0;
  const originalSetItem = storage.setItem.bind(storage);
  storage.setItem = (key: string, value: string) => {
    setCalls += 1;
    originalSetItem(key, value);
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  invalidatePaperHistoryCache();
  originalSetItem('paper-reader-paper-history-v2:paper-keep', JSON.stringify({ workspaceId: 'paper-keep', qaSessions: [{ id: 's1' }], qaMessages: [{ id: 'm1' }] }));
  originalSetItem('paper-reader-paper-history-v2:paper-already-clean', JSON.stringify({ workspaceId: 'paper-already-clean', qaSessions: [] }));
  originalSetItem('paper-reader-paper-history-v2:paper-delete', JSON.stringify({ workspaceId: 'paper-delete', qaSessions: [{ id: 's2' }] }));

  const first = cleanupLegacyPaperHistoryQaStorage({ existingWorkspaceIds: ['paper-keep', 'paper-already-clean'] });
  assert.equal(first.strippedQaSessions, 1);
  assert.equal(first.prunedShards, 1);
  assert.deepEqual(JSON.parse(storage.getItem('paper-reader-paper-history-v2:paper-keep')!), { workspaceId: 'paper-keep', qaSessions: [] });
  assert.equal(storage.getItem('paper-reader-paper-history-v2:paper-delete'), null);

  // Second run must be completely idempotent (zero rewrites).
  setCalls = 0;
  const second = cleanupLegacyPaperHistoryQaStorage();
  assert.equal(second.strippedQaSessions, 0);
  assert.equal(setCalls, 0);
});

async function loadBundledModule(entryPoint: string, mocks: Record<string, string> = {}) {
  const bundle = await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'batch1-fixes-mocks',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            mocks[args.path]
              ? { path: args.path, namespace: 'batch1-fixes-mock' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'batch1-fixes-mock' }, (args) => ({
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

test('upgraded users with existing v1 migration flag still run one-time v2 legacy localStorage cleanup', async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = {
    paperquay: { invoke: async () => null },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  try {
    const qaSessionsMod = await loadBundledModule('src/services/qaSessions.ts');
    storage.setItem(PAPER_QA_SQLITE_MIGRATION_KEY, JSON.stringify({ version: 1 }));
    storage.setItem(
      'paper-reader-paper-history-v2:paper-upgraded',
      JSON.stringify({ workspaceId: 'paper-upgraded', qaSessions: [{ id: 'old-1', messages: [] }] }),
    );

    const status = await qaSessionsMod.ensureQaSessionsMigratedToSqlite();
    assert.equal(status.alreadyDone, true);
    assert.equal(storage.getItem(qaSessionsMod.PAPER_QA_LEGACY_CLEANUP_V2_KEY), '1');
    assert.deepEqual(
      JSON.parse(storage.getItem('paper-reader-paper-history-v2:paper-upgraded')!),
      { workspaceId: 'paper-upgraded', qaSessions: [] },
    );
  } finally {
    (globalThis as any).window = originalWindow;
  }
});

test('loadQaDocumentTexts under mineru-preferred prefers MinerU and falls back to PDF text when unparsed', async () => {
  const helpers = await loadBundledModule('src/features/reader/hooks/qaHookHelpers.ts');
  const l = (zh: string) => zh;

  // 1. Parsed paper: loads MinerU text and skips PDF extraction.
  let pdfLoadCalls = 0;
  const parsed = await helpers.loadQaDocumentTexts({
    settings: { ...DEFAULT_SETTINGS, ragSourceMode: 'mineru-preferred', qaSourceMode: 'mineru-markdown', localRagEnabled: true },
    scopedQa: false,
    pdfSource: { kind: 'local-path', path: 'C:/papers/a.pdf' },
    loadCachedPdfDocumentText: async () => {
      pdfLoadCalls += 1;
      return 'pdf fallback text';
    },
    loadMineruMarkdownForSummary: async () => 'MinerU parsed markdown body',
    blockReparseEditCount: 0,
    effectiveBlocks: [],
    summaryBlockInputs: [],
    l,
  });
  assert.equal(parsed.mineruDocumentText, 'MinerU parsed markdown body');
  assert.equal(parsed.pdfDocumentText, '');
  assert.equal(pdfLoadCalls, 0);

  // 2. Unparsed paper: falls back to PDF text without throwing MinerU-required error.
  const unparsed = await helpers.loadQaDocumentTexts({
    settings: { ...DEFAULT_SETTINGS, ragSourceMode: 'mineru-preferred', qaSourceMode: 'mineru-markdown', localRagEnabled: true },
    scopedQa: false,
    pdfSource: { kind: 'local-path', path: 'C:/papers/b.pdf' },
    loadCachedPdfDocumentText: async () => {
      pdfLoadCalls += 1;
      return 'PDF fallback content for unparsed paper';
    },
    loadMineruMarkdownForSummary: async () => '',
    blockReparseEditCount: 0,
    effectiveBlocks: [],
    summaryBlockInputs: [],
    l,
  });
  assert.equal(unparsed.mineruDocumentText, '');
  assert.equal(unparsed.pdfDocumentText, 'PDF fallback content for unparsed paper');
  assert.equal(pdfLoadCalls, 1);
});

test('libraryRagIndexing declares mineruSource before includePdfText and qaHookHelpers catches persist rejections', () => {
  const indexingSource = readFileSync(path.resolve('src/features/reader/libraryRagIndexing.ts'), 'utf8');
  const mineruDeclIdx = indexingSource.indexOf('const mineruSource = prepared.mineruSource;');
  const includePdfIdx = indexingSource.indexOf('const includePdfText =');
  assert.ok(mineruDeclIdx >= 0 && includePdfIdx > mineruDeclIdx, 'mineruSource must be declared before includePdfText');

  const helpersSource = readFileSync(path.resolve('src/features/reader/hooks/qaHookHelpers.ts'), 'utf8');
  const queueStart = helpersSource.indexOf('export function enqueueQaSessionPersistence');
  assert.ok(queueStart >= 0, 'enqueueQaSessionPersistence must be exported from qaHookHelpers.ts');
  const queueBody = helpersSource.slice(queueStart);
  assert.match(queueBody, /\.catch\(\(persistError\)\s*=>/, 'queued persistence must catch rejections');
  assert.match(queueBody, /console\.warn\(/, 'queued persistence must warn on failure');

  const sessionsSource = readFileSync(path.resolve('src/features/reader/hooks/useQaSessions.ts'), 'utf8');
  assert.match(sessionsSource, /enqueueQaSessionPersistence\(/, 'useQaSessions must serialize writes via enqueueQaSessionPersistence');
});
