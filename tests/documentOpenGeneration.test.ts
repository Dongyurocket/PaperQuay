import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createDocumentOpenGeneration } from '../src/features/reader/documentOpenGeneration.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

interface ReaderState {
  workspaceId: string;
  pdfSource: string;
  currentDocument: string;
  loading: boolean;
  error: string;
}

test('switching pdfSource in the same workspace keeps only the latest commit', () => {
  const generation = createDocumentOpenGeneration();
  const state: ReaderState = {
    workspaceId: 'paper-1',
    pdfSource: 'original.pdf',
    currentDocument: 'paper-1',
    loading: true,
    error: '',
  };

  // 原始 PDF 仍在打开时，同一 workspace 切换到批注版。
  const openToken = generation.begin();
  const switchToken = generation.begin();

  // 旧 open 晚到：pdfSource/currentDocument/loading/error 都不得被它写回。
  generation.ifCurrent(openToken, () => {
    state.pdfSource = 'stale-original.pdf';
    state.currentDocument = 'paper-1';
    state.loading = false;
    state.error = 'stale open failed';
  });

  assert.equal(state.pdfSource, 'original.pdf');
  assert.equal(state.currentDocument, 'paper-1');
  assert.equal(state.loading, true, 'a stale request must not clear loading');
  assert.equal(state.error, '');

  assert.equal(
    generation.ifCurrent(switchToken, () => {
      state.pdfSource = 'annotated.pdf';
      state.loading = false;
      return true;
    }),
    true,
  );
  assert.equal(state.pdfSource, 'annotated.pdf');
  assert.equal(state.loading, false);
});

test('out-of-order async opens apply only the latest resolved pdfSource', async () => {
  const generation = createDocumentOpenGeneration();
  const state: ReaderState = {
    workspaceId: 'paper-1',
    pdfSource: 'original.pdf',
    currentDocument: 'paper-1',
    loading: true,
    error: '',
  };
  const slowOriginal = deferred<string>();

  const openOriginal = (async () => {
    const token = generation.begin();
    const path = await slowOriginal.promise;
    generation.ifCurrent(token, () => {
      state.pdfSource = path;
      state.loading = false;
    });
  })();

  const openAnnotated = (async () => {
    const token = generation.begin();
    await Promise.resolve();
    generation.ifCurrent(token, () => {
      state.pdfSource = 'annotated.pdf';
      state.loading = false;
    });
  })();

  await openAnnotated;
  slowOriginal.resolve('original.pdf');
  await openOriginal;

  assert.equal(state.pdfSource, 'annotated.pdf', 'the older open must not overwrite the newer source');
  assert.equal(state.loading, false);
});

test('a later open cancels deferred MinerU restoration from the previous document', async () => {
  const generation = createDocumentOpenGeneration();
  let applied = '';

  const openToken = generation.begin();
  const switchedToken = generation.begin();

  const restoreDeferredWork = async () => {
    await Promise.resolve();
    if (!generation.isCurrent(openToken)) return;
    applied = 'cached-mineru';
  };

  await restoreDeferredWork();
  assert.equal(applied, '');

  if (generation.isCurrent(switchedToken)) applied = 'switched';
  assert.equal(applied, 'switched');
});

test('stale error and loading settle callbacks are ignored', () => {
  const generation = createDocumentOpenGeneration();
  const state: ReaderState = {
    workspaceId: 'paper-1',
    pdfSource: 'original.pdf',
    currentDocument: 'paper-1',
    loading: false,
    error: '',
  };

  const staleToken = generation.begin();
  const currentToken = generation.begin();

  generation.ifCurrent(staleToken, () => {
    state.error = 'stale failure';
    state.loading = true;
  });
  assert.equal(state.error, '');
  assert.equal(state.loading, false);

  generation.ifCurrent(currentToken, () => {
    state.error = 'current failure';
    state.loading = true;
  });
  assert.equal(state.error, 'current failure');
  assert.equal(state.loading, true);
  assert.equal(generation.isCurrent(currentToken), true);
  assert.equal(generation.isCurrent(staleToken), false);
});

test('cloud parse does not overwrite newly opened PDF state when document switches mid-parse', async () => {
  const generation = createDocumentOpenGeneration();
  const state = {
    workspaceId: 'paper-A',
    mineruPath: '',
    mineruPages: [] as string[],
    outlineIndex: [] as string[],
    statusMessage: '',
    error: '',
    loading: false,
    operationStatus: '' as '' | 'running' | 'success' | 'error',
  };

  // 1. Open Paper A and begin a long-running cloud parse
  generation.begin();
  const cloudParse = deferred<{ pages: string[]; path: string }>();
  const parseTask = (async () => {
    const parseGenerationToken = generation.current();
    const isCurrentGeneration = () => generation.isCurrent(parseGenerationToken);
    state.loading = true;
    state.error = '';
    state.statusMessage = 'Parsing Paper A...';
    state.operationStatus = 'running';

    try {
      const result = await cloudParse.promise;
      if (isCurrentGeneration()) {
        state.outlineIndex = ['A-outline'];
        state.mineruPages = result.pages;
        state.mineruPath = result.path;
        state.statusMessage = 'Saved Paper A';
        state.operationStatus = 'success';
      }
    } catch (err) {
      if (isCurrentGeneration()) {
        state.error = err instanceof Error ? err.message : String(err);
        state.statusMessage = 'Cloud parsing failed';
        state.operationStatus = 'error';
      }
    } finally {
      if (isCurrentGeneration()) {
        state.loading = false;
      }
    }
  })();

  // 2. While Paper A is still parsing, user switches to Paper B
  generation.begin();
  state.workspaceId = 'paper-B';
  state.mineruPath = 'cache/paper-B/content_list_v2.json';
  state.mineruPages = ['B-page-1'];
  state.outlineIndex = ['B-outline'];
  state.statusMessage = 'Loaded Paper B';
  state.error = '';
  state.loading = true;
  state.operationStatus = '';

  // 3. Paper A's cloud parse resolves late — Paper B's state must remain untouched
  cloudParse.resolve({ pages: ['A-page-1'], path: 'cache/paper-A/content_list_v2.json' });
  await parseTask;

  assert.equal(state.workspaceId, 'paper-B');
  assert.equal(state.mineruPath, 'cache/paper-B/content_list_v2.json');
  assert.deepEqual(state.mineruPages, ['B-page-1']);
  assert.deepEqual(state.outlineIndex, ['B-outline']);
  assert.equal(state.statusMessage, 'Loaded Paper B');
  assert.equal(state.error, '');
  assert.equal(state.operationStatus, '');
  assert.equal(state.loading, true, 'stale cloud parse finally must not clear newly opened PDF loading state');
});

test('stale cloud parse failure does not write error or clear loading on newly opened PDF', async () => {
  const generation = createDocumentOpenGeneration();
  const state = {
    statusMessage: 'Opening Paper B...',
    error: '',
    loading: true,
    operationStatus: '' as '' | 'error',
  };

  generation.begin();
  const parseToken = generation.current();
  const cloudParse = deferred<void>();

  const parseTask = (async () => {
    try {
      await cloudParse.promise;
    } catch (err) {
      if (generation.isCurrent(parseToken)) {
        state.error = err instanceof Error ? err.message : String(err);
        state.statusMessage = 'Cloud parsing failed';
        state.operationStatus = 'error';
      }
    } finally {
      if (generation.isCurrent(parseToken)) {
        state.loading = false;
      }
    }
  })();

  // Switch document before parse fails
  generation.begin();
  cloudParse.reject(new Error('network timeout on Paper A'));
  await parseTask;

  assert.equal(state.error, '');
  assert.equal(state.statusMessage, 'Opening Paper B...');
  assert.equal(state.operationStatus, '');
  assert.equal(state.loading, true);
});

test('useReaderDocument.runDocumentParse guards state writes with documentOpenGenerationRef and useReaderLibraryActions avoids duplicate JSON parse', () => {
  const readerDocSource = fs.readFileSync(
    path.resolve('src/features/reader/hooks/useReaderCloudParse.ts'),
    'utf8',
  );
  const parseStart = readerDocSource.indexOf('const runDocumentParse = useCallback(');
  const parseEnd = readerDocSource.indexOf('const handleCloudParse = useCallback(');
  assert.ok(parseStart > 0 && parseEnd > parseStart, 'runDocumentParse block should exist');
  const parseBody = readerDocSource.slice(parseStart, parseEnd);

  assert.match(parseBody, /documentOpenGenerationRef\.current/);
  assert.match(parseBody, /parseGenerationToken\s*=\s*generation\.current\(\)/);
  assert.match(parseBody, /isCurrentGeneration\s*=\s*\(\)\s*=>\s*generation\.isCurrent\(parseGenerationToken\)/);
  // Every post-await state commit must check isCurrentGeneration()
  assert.match(parseBody, /if\s*\(isCurrentGeneration\(\)\)\s*\{\s*applyMineruPages\(/);
  assert.match(parseBody, /if\s*\(isCurrentGeneration\(\)\)\s*\{\s*const message =/);
  assert.match(parseBody, /finally\s*\{\s*if\s*\(isCurrentGeneration\(\)\)\s*\{\s*setLoading\(false\);/);

  const libraryActionsSource = fs.readFileSync(
    path.resolve('src/features/reader/useReaderLibraryActions.ts'),
    'utf8',
  );
  const libParseStart = libraryActionsSource.indexOf('const runLibraryItemMineruParse = useCallback(');
  const libParseEnd = libraryActionsSource.indexOf('const runLibraryItemTranslation = useCallback(');
  assert.ok(libParseStart > 0 && libParseEnd > libParseStart);
  const libParseBody = libraryActionsSource.slice(libParseStart, libParseEnd);

  assert.equal(
    libParseBody.includes('parseMineruPages('),
    false,
    'runLibraryItemMineruParse must reuse parsedState.pages from syncLibraryParsedState instead of calling parseMineruPages twice',
  );
  assert.match(libParseBody, /assessMineruParseQuality\(parsedState\.pages\)/);
});
