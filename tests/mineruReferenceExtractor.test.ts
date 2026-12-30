import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createMineruReferenceExtractor, readMineru } = require('../electron/backend/mineruReferenceExtractor.cjs');

async function createIsolatedWorkspace(label: string) {
  const workRoot = path.resolve('.tmp-work', 'w1-b-test', `${label}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  await fs.mkdir(workRoot, { recursive: true });
  const appPaths = {
    dataDir: workRoot,
    mineruCacheDir: path.join(workRoot, 'mineru-cache'),
    libraryPath: path.join(workRoot, 'library.json'),
    libraryDatabasePath: path.join(workRoot, 'library.sqlite'),
    configPath: path.join(workRoot, 'settings.json'),
  };
  await fs.mkdir(appPaths.mineruCacheDir, { recursive: true });
  const store = createLibraryStore(appPaths);
  return {
    workRoot,
    appPaths,
    store,
    async cleanup() {
      store.close();
      await fs.rm(workRoot, { recursive: true, force: true });
    },
  };
}

test('S7: readMineru catches ENOENT on missing content_list_v2.json and falls back to content_list.json without failing when full.md is absent', async (t) => {
  const env = await createIsolatedWorkspace('s7-enoent');
  t.after(() => env.cleanup());

  const cacheDir = path.join(env.appPaths.mineruCacheDir, 'paper-s7-fallback');
  await fs.mkdir(cacheDir, { recursive: true });
  // Only content_list.json exists; content_list_v2.json and full.md are both absent (ENOENT).
  await fs.writeFile(
    path.join(cacheDir, 'content_list.json'),
    JSON.stringify([
      { type: 'title', text: 'References', page_idx: 1 },
      {
        type: 'text',
        text: '[1] Jane Doe. Attention Mechanisms in Practice. 2024. 10.1000/test-ref-1',
        page_idx: 1,
      },
    ]),
    'utf8',
  );

  env.store.savePaper({
    id: 'paper-s7-fallback',
    title: 'Fallback Paper',
    importedAt: 1,
    updatedAt: 1,
    authors: [],
    tags: [],
    categoryIds: [],
    keywords: [],
    attachments: [],
  });
  env.store.getDatabase().prepare(
    'INSERT OR REPLACE INTO paper_processing_status (paper_id, mineru_status, mineru_cache_dir, updated_at) VALUES (?, ?, ?, ?)',
  ).run('paper-s7-fallback', 'parsed', cacheDir, Date.now());

  const context = {
    appPaths: env.appPaths,
    store: env.store,
  };

  const result = await readMineru(context, 'paper-s7-fallback');
  assert.equal(result.markdown, '');
  assert.equal(result.blocks.length, 2);
  assert.ok(result.blocks[1].text.includes('10.1000/test-ref-1'));

  const extractor = createMineruReferenceExtractor(context);
  const extracted = await extractor.extract({ paperId: 'paper-s7-fallback', force: true });
  assert.equal(extracted.extractedCount, 1);
  assert.equal(extracted.savedCount, 1);
  const refs = env.store.loadReferences('paper-s7-fallback');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].doi, '10.1000/test-ref-1');
});

test('S7: readMineru reads autoLoadSiblingJson from appSettings and passes storageDir to probePaperMineruStatus', async (t) => {
  const env = await createIsolatedWorkspace('s7-sibling');
  t.after(() => env.cleanup());

  const storageDir = path.join(env.workRoot, 'storage');
  const paperSubdir = path.join(storageDir, 'topic-a');
  await fs.mkdir(paperSubdir, { recursive: true });

  const pdfFile = path.join(paperSubdir, 'sibling-paper.pdf');
  await fs.writeFile(pdfFile, '%PDF-1.7\nsibling\n');
  // Sibling full.md next to PDF resolved via relativePath + storageDir (no cache dir).
  await fs.writeFile(
    path.join(paperSubdir, 'full.md'),
    '# Introduction\n\n## References\n\n[1] Alice Smith. Sibling JSON Discovery. 2025. 10.1000/sibling-2025\n',
    'utf8',
  );

  const library = env.store.load();
  library.settings.storageDir = storageDir;
  library.papers.push({
    id: 'paper-s7-sibling',
    title: 'Sibling Discovery Paper',
    importedAt: 1,
    updatedAt: 1,
    primaryAttachmentId: 'att-sib',
    sourceRevision: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    keywords: [],
    attachments: [{
      id: 'att-sib',
      paperId: 'paper-s7-sibling',
      kind: 'pdf',
      storedPath: '',
      relativePath: path.join('topic-a', 'sibling-paper.pdf'),
      fileName: 'sibling-paper.pdf',
      ownership: 'managed',
      missing: false,
    }],
  });
  env.store.save(library);

  // When autoLoadSiblingJson is false, sibling full.md must NOT be loaded.
  const disabledResult = await readMineru(
    {
      appPaths: env.appPaths,
      store: env.store,
      appSettings: {
        getPublic: () => ({ settings: { autoLoadSiblingJson: false } }),
      },
    },
    'paper-s7-sibling',
  );
  assert.equal(disabledResult.blocks.length, 0);
  assert.equal(disabledResult.markdown, '');

  // When autoLoadSiblingJson is true, storageDir + relativePath locates the sibling full.md.
  const enabledResult = await readMineru(
    {
      appPaths: env.appPaths,
      store: env.store,
      appSettings: {
        getPublic: () => ({ settings: { autoLoadSiblingJson: true } }),
      },
    },
    'paper-s7-sibling',
  );
  assert.ok(enabledResult.markdown.includes('10.1000/sibling-2025'));

  const extractor = createMineruReferenceExtractor({
    appPaths: env.appPaths,
    store: env.store,
    appSettings: {
      getPublic: () => ({ settings: { autoLoadSiblingJson: true } }),
    },
  });
  const extracted = await extractor.extract({ paperId: 'paper-s7-sibling' });
  assert.equal(extracted.extractedCount, 1);
  assert.equal(extracted.savedCount, 1);
});
