import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (relativePath: string) => readFileSync(path.join(root, relativePath), 'utf8');
const lineCount = (relativePath: string) => read(relativePath).split(/\r?\n/).length;

const HOOKS = [
  'readerTabContext.ts',
  'useReaderDocument.ts',
  'useReaderSummary.ts',
  'useReaderNotes.ts',
  'useReaderAnnotations.ts',
  'useReaderQa.ts',
  'useQaSessions.ts',
  'useQaStreaming.ts',
  'useQaCitations.ts',
  'qaHookHelpers.ts',
];

const QA_SPLIT_FILES = [
  'src/features/reader/hooks/useReaderQa.ts',
  'src/features/reader/hooks/useQaSessions.ts',
  'src/features/reader/hooks/useQaStreaming.ts',
  'src/features/reader/hooks/useQaCitations.ts',
  'src/features/reader/hooks/qaHookHelpers.ts',
];

test('DocumentReaderTab is a thin composition shell over the reader hooks', () => {
  for (const hook of HOOKS) {
    const relativePath = `src/features/reader/hooks/${hook}`;
    assert.equal(existsSync(path.join(root, relativePath)), true, `${relativePath} must exist`);
  }

  for (const qaFile of QA_SPLIT_FILES) {
    const count = lineCount(qaFile);
    assert.ok(count <= 800, `${qaFile} must stay at or below 800 lines (got ${count})`);
  }

  const tabPath = 'src/features/reader/DocumentReaderTab.tsx';
  const tab = read(tabPath);

  assert.ok(lineCount(tabPath) <= 1_500, `${tabPath} must stay at or below 1,500 lines`);
  assert.match(tab, /useReaderTabState\(props\)/);

  for (const hook of [
    'useReaderDocument',
    'useReaderSummary',
    'useReaderNotes',
    'useReaderAnnotations',
    'useReaderQa',
  ]) {
    assert.match(tab, new RegExp(`import \\{ ${hook} \\}`), `${hook} must be imported`);
    assert.match(tab, new RegExp(`${hook}\\(state`), `${hook} must be composed from the shared state`);
  }

  // The component no longer owns domain state or the large callbacks.
  assert.equal(/useState</.test(tab), false, 'reader state belongs to useReaderTabState');
  assert.equal(/useRef</.test(tab), false, 'reader refs belong to useReaderTabState');
  assert.equal(/handleSubmitQa\s*=\s*useCallback/.test(tab), false);
  assert.equal(/openWorkspaceDocument\s*=\s*useCallback/.test(tab), false);

  for (const hook of ['useReaderDocument', 'useReaderSummary', 'useReaderNotes', 'useReaderAnnotations', 'useReaderQa']) {
    const source = read(`src/features/reader/hooks/${hook}.ts`);
    assert.match(source, new RegExp(`export function ${hook}\\(`), `${hook} must export a hook`);
    assert.match(source, new RegExp(`export type .* = ReturnType<typeof ${hook}>`), `${hook} must export its API type`);
    assert.match(source, /useCallback\(/, `${hook} must own callbacks`);
    if (hook !== 'useReaderQa') {
      assert.equal(/useState</.test(source), false, `${hook} consumes shared state instead of owning it`);
    }
  }
});

test('domain hooks own inline useEffects with zero shell-forwarding wrappers or eslint-disable comments', () => {
  const tab = read('src/features/reader/DocumentReaderTab.tsx');
  assert.equal((tab.match(/\beffect_\d+\b/g) ?? []).length, 0, 'DocumentReaderTab must not forward effect_xxx wrappers');
  assert.equal(/eslint-disable/.test(tab), false, 'DocumentReaderTab must not use eslint-disable');
  // Only the inline locale/l ref-sync effect remains in the shell.
  assert.equal((tab.match(/useEffect\(/g) ?? []).length, 1);

  const hooksOwningEffects = [
    'src/features/reader/hooks/useReaderDocument.ts',
    'src/features/reader/hooks/useReaderSummary.ts',
    'src/features/reader/hooks/useReaderNotes.ts',
    'src/features/reader/hooks/useReaderAnnotations.ts',
    'src/features/reader/hooks/useReaderQa.ts',
    'src/features/reader/hooks/useQaSessions.ts',
    'src/features/reader/hooks/useQaCitations.ts',
  ];

  for (const hookPath of hooksOwningEffects) {
    const source = read(hookPath);
    assert.equal((source.match(/\beffect_\d+\b/g) ?? []).length, 0, `${hookPath} must not export effect_xxx wrappers`);
    assert.match(source, /useEffect\(\s*\(\)\s*=>/, `${hookPath} must own inline useEffect calls`);
    assert.equal(/eslint-disable/.test(source), false, `${hookPath} must not use eslint-disable`);
  }

  for (const hook of HOOKS) {
    const source = read(`src/features/reader/hooks/${hook}`);
    assert.equal(/eslint-disable/.test(source), false, `${hook} must not use eslint-disable`);
  }
});

test('reader QA routes selected and library scopes through resolveScopedLocalRag', () => {
  const qaStreaming = read('src/features/reader/hooks/useQaStreaming.ts');

  assert.match(qaStreaming, /resolveScopedLocalRag/);
  assert.match(qaStreaming, /loadScopedRagDocuments/);
  assert.match(qaStreaming, /buildScopedRagLibraryItems/);
  assert.match(qaStreaming, /describeScopedRagFailure/);

  const start = qaStreaming.indexOf('const resolveQaRequest');
  const end = qaStreaming.indexOf('const submitQaTurn', start);
  assert.notEqual(start, -1, 'resolveQaRequest must exist');
  assert.notEqual(end, -1, 'resolveQaRequest must stay before submitQaTurn');

  const resolver = qaStreaming.slice(start, end);
  assert.match(resolver, /resolveScopedLocalRag\(/);
  assert.match(resolver, /qaScopePaperIds/);

  const depsStart = resolver.lastIndexOf('},');
  const depsArrayStart = resolver.indexOf('[', depsStart);
  const depsEnd = resolver.indexOf('],', depsArrayStart);
  assert.notEqual(depsStart, -1, 'resolveQaRequest must declare a dependency array');
  assert.notEqual(depsArrayStart, -1, 'resolveQaRequest dependency array must open');
  assert.notEqual(depsEnd, -1, 'resolveQaRequest dependency array must close');

  const deps = resolver.slice(depsArrayStart, depsEnd);
  assert.match(deps, /qaScopeMode/, 'qaScopeMode must invalidate the resolver when the scope changes');
  assert.match(deps, /qaScopePaperIds/, 'qaScopePaperIds must invalidate the resolver when the selection changes');
  assert.match(deps, /libraryStorageDir/);
  assert.match(deps, /loadLibraryPreviewBlocks/);
  assert.match(deps, /notePaperCandidates/);
});

test('reader hooks are acyclic: later domains may consume earlier APIs only', () => {
  const document = read('src/features/reader/hooks/useReaderDocument.ts');
  const summary = read('src/features/reader/hooks/useReaderSummary.ts');
  const notes = read('src/features/reader/hooks/useReaderNotes.ts');
  const annotations = read('src/features/reader/hooks/useReaderAnnotations.ts');
  const qa = read('src/features/reader/hooks/useReaderQa.ts');
  const qaSessions = read('src/features/reader/hooks/useQaSessions.ts');
  const qaCitations = read('src/features/reader/hooks/useQaCitations.ts');
  const qaStreaming = read('src/features/reader/hooks/useQaStreaming.ts');

  assert.match(document, /from '\.\/readerTabContext'/);
  assert.match(summary, /documentApi: ReaderDocumentApi/);
  assert.match(notes, /documentApi: ReaderDocumentApi/);
  assert.match(annotations, /notesApi: ReaderNotesApi/);
  assert.match(qa, /notesApi: ReaderNotesApi/);
  assert.match(qa, /annotationsApi: ReaderAnnotationsApi/);
  assert.match(qa, /useQaSessions\(state\)/);
  assert.match(qa, /useQaCitations\(state, documentApi\)/);
  assert.match(qa, /useQaStreaming\(state, documentApi, summaryApi, sessionsApi\)/);

  assert.equal(/ReaderNotesApi/.test(document), false);
  assert.equal(/ReaderAnnotationsApi/.test(document), false);
  assert.equal(/ReaderQaApi/.test(document), false);
  assert.equal(/ReaderAnnotationsApi/.test(summary), false);
  assert.equal(/ReaderQaApi/.test(notes), false);
  assert.equal(/ReaderQaApi/.test(annotations), false);
  assert.equal(/\buseReaderQa\b/.test(qaSessions), false);
  assert.equal(/\buseReaderQa\b/.test(qaCitations), false);
  assert.equal(/\buseReaderQa\b/.test(qaStreaming), false);
});
