import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readParagraphTranslationStatus } from '../src/features/literature/paragraphTranslationStatus.ts';
import {
  deleteTranslationCache, markTranslationCacheCleared, readTranslationCache,
  resetTranslationCacheSessionState, writeTranslationCache,
} from '../src/features/reader/readerTranslationCache.ts';
import type { LiteraturePaper } from '../src/types/library.ts';
import type { PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';

const paper: LiteraturePaper = {
  id: 'A', title: 'Paper A', year: null, attachments: [], authors: [], keywords: [], tags: [], categoryIds: [],
  titleZh: null, publication: null, doi: null, url: null, abstractText: null, importedAt: 1,
  updatedAt: 1, lastReadAt: null, readingProgress: 0, isFavorite: false, userNote: null,
  aiSummary: null, citation: null, source: 'local', sortOrder: 0, ragEnabled: true,
};
const item: WorkspaceItem = {
  workspaceId: 'native-library:A', itemKey: 'A', title: paper.title, groupKey: 'native-library:A',
  source: 'native-library', creators: '', year: '', itemType: 'pdf',
};
const blocks: PositionedMineruBlock[] = [
  { type: 'text', content: 'One', blockId: 'one', pageIndex: 0, blockIndex: 0 },
  { type: 'text', content: 'Two', blockId: 'two', pageIndex: 0, blockIndex: 1 },
  { type: 'text', content: 'Merged', blockId: 'child', contentSourceBlockId: 'one', pageIndex: 0, blockIndex: 2 },
];

test('restores saved paragraph coverage from disk without a PDF or task record', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'paragraph-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = {
    mineruCacheDir: root, identity: null, targetLanguage: 'Chinese', sourceLanguage: 'English',
    resolveFallbackRoot: async () => '',
    readText: async (file: string) => readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }),
    writeText: async (file: string, text: string) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text, 'utf8');
    },
  };
  const lookup = (document = paper, currentBlocks = blocks) => readParagraphTranslationStatus(
    document, null, cache.targetLanguage, selected => readTranslationCache({ ...cache, item: selected }),
    async () => ({ blocks: currentBlocks, jsonPath: currentBlocks.length ? 'content_list.json' : undefined }),
  );
  await writeTranslationCache({ ...cache, item, translations: { one: '一', removed: 'Old block', child: 'Merged child' } });
  assert.equal(await lookup({ ...paper, id: 'B' }), null);
  assert.deepEqual(await lookup(), { saved: 1, total: 2 });
  await writeTranslationCache({ ...cache, item, translations: { two: '二' } });
  resetTranslationCacheSessionState();
  assert.deepEqual(await lookup(), { saved: 2, total: 2 });
  assert.deepEqual(await lookup(paper, []), { saved: 4, total: null });
  assert.deepEqual(await lookup(paper, [{ ...blocks[0], textOverride: 'Changed' }, blocks[1]]), { saved: 1, total: 2 });
  assert.equal(await lookup({ ...paper, sourceRevision: 1 }), null);

  const deleted = await deleteTranslationCache({
    ...cache, item, listFiles: async () => [],
    deleteText: async file => unlink(file).then(() => true).catch(error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }),
  });
  assert.deepEqual(deleted.failed, []);
  resetTranslationCacheSessionState();
  assert.equal(await lookup(), null);
  await writeTranslationCache({ ...cache, item, translations: { two: '新' } });
  assert.deepEqual(await lookup(), { saved: 1, total: 2 });
});

test('a clear during block reconciliation invalidates the lookup, scoped by source revision', async () => {
  const revision = 3;
  let finish!: (preview: { blocks: PositionedMineruBlock[] }) => void;
  const preview = new Promise<{ blocks: PositionedMineruBlock[] }>(resolve => { finish = resolve; });
  const read = () => readParagraphTranslationStatus(
    { ...paper, sourceRevision: revision }, null, 'English',
    async () => ({ path: '', translatedAt: '', sourceLanguage: '', targetLanguage: 'English', translations: { one: 'One' }, sourceHashes: {} }),
    () => preview,
  );
  const pending = read();
  await Promise.resolve();
  markTranslationCacheCleared({ ...item, sourceRevision: revision - 1 }, 'English');
  finish({ blocks });
  assert.deepEqual(await pending, { saved: 1, total: 2 });
  const cleared = read();
  await Promise.resolve();
  markTranslationCacheCleared({ ...item, sourceRevision: revision }, 'English');
  assert.equal(await cleared, null);
});
