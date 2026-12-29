import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');

test('progress rejects late revisions, wrong attachments, partial tokens and unversioned writes after a switch', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'reader-revision-'));
  const appPaths = { dataDir, libraryPath: join(dataDir, 'library.json'),
    libraryDatabasePath: join(dataDir, 'library.sqlite'), configPath: join(dataDir, 'config.json') };
  const store = createLibraryStore(appPaths);
  const { library_record_reading: record } = createLibraryCommands({ appPaths, store });
  t.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const library = store.load();
  library.papers.push({ id: 'p', title: 'Reading', importedAt: 1, updatedAt: 1,
    attachments: [{ id: 'a', kind: 'pdf', fileName: 'a.pdf', storedPath: join(dataDir, 'a.pdf') }] });
  store.save(library);
  const request = { paperId: 'p', lastReadAt: 100, readingProgress: 0.2 };
  assert.equal(await record({ request }), true);
  const db = new DatabaseSync(appPaths.libraryDatabasePath);
  try {
    db.exec("UPDATE paper_pdf_sources SET source_revision = 2 WHERE paper_id = 'p'");
  } finally { db.close(); }
  const current = { ...request, attachmentId: 'a', sourceRevision: 2, lastReadAt: 200, readingProgress: 0.4 };
  assert.equal(await record({ request: current }), true);
  for (const stale of [{ ...current, sourceRevision: 0 }, { ...current, attachmentId: 'b' }, request]) {
    assert.equal(await record({ request: { ...stale, readingProgress: 1, lastReadAt: 300 } }), false);
  }
  for (const invalid of [{ attachmentId: 'a' }, { sourceRevision: 2 }, { ...current, sourceRevision: -1 },
    { ...current, attachmentId: '' }, { ...current, sourceRevision: null }, { ...current, sourceRevision: '2' }]) {
    await assert.rejects(record({ request: { ...request, ...invalid } }), /Invalid reading source/);
  }
  assert.equal(store.getPaper('p').readingProgress, 0.4);
  assert.equal(store.getPaper('p').lastReadAt, 200);
});
