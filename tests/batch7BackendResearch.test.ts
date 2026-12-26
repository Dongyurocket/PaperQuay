import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createBackend } = require('../electron/backend.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryMetadataCommands } = require('../electron/backend/libraryMetadata.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');
const { validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch7-backend-'));
  process.env.PAPERQUAY_RAG_INPROCESS = '1';
  process.env.PAPERQUAY_VALIDATE_IPC_RESULTS = '1';
  process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION = '1';
  const backend = createBackend({ app: { getPath: () => root, getVersion: () => 'test', isPackaged: false } });
  const { appPaths, invoke } = backend;
  const store = createLibraryStore(appPaths);
  const db = store.getDatabase();
  t.after(async () => {
    store.close();
    await backend.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  function paper(id: string, fields = {}) {
    store.savePaper({ id, title: 'Study ' + id, ...fields });
    const dir = buildMineruCachePaths(appPaths.mineruCacheDir, { workspaceId: 'native-library:' + id }).directory;
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  return { appPaths, store, db, invoke, paper };
}

test('strict nested schemas reject invalid columns, locators and result objects', () => {
  assert.throws(() => validateIpcArgs('matrix_create', {
    title: 'A', paperIds: ['a'], columns: [{ id: 'a', label: 'A', extra: true }],
  }), /unexpected/);
  assert.throws(() => validateIpcArgs('matrix_extract_cells', { matrixId: 'm', concurrency: 7 }));
  assert.throws(() => validateIpcArgs('matrix_update_cell', {
    matrixId: 'm', paperId: 'a', columnId: 'a', value: 'v', pageIndex: -1,
  }));
  assert.throws(() => validateIpcResult('matrix_update_cell', { cell: {} }));
  assert.throws(() => validateIpcResult('library_find_duplicate_papers', { clusters: [{}] }));
});

test('PDF bookmarks survive full library save, MCP sees both geometric notes and PDF bytes are stable', async t => {
  const { invoke, store, appPaths, paper } = fixture(t);
  const pdf = await require('pdf-lib').PDFDocument.create();
  pdf.addPage();
  const file = path.join(appPaths.dataDir, 'sample.pdf');
  fs.writeFileSync(file, await pdf.save());
  const digest = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const initial = digest();
  paper('a', { attachments: [{ id: 'pdf', kind: 'pdf', storedPath: file, fileName: 'sample.pdf', mimeType: 'application/pdf' }] });
  const { bookmark } = await invoke('pdf_bookmarks_upsert', { paperId: 'a', pageNumber: 1, title: 'Start', color: 'red' });
  await invoke('pdf_bookmarks_upsert', { id: bookmark.id, paperId: 'a', pageNumber: 1, title: 'Revised' });
  store.save(store.load());
  const { bookmarks } = await invoke('pdf_bookmarks_list', { paperId: 'a' });
  assert.equal(bookmarks.length, 1);
  assert.equal(bookmarks[0].title, 'Revised');
  assert.equal(bookmarks[0].createdAt, bookmark.createdAt);
  assert.equal(bookmarks[0].color, 'red');
  for (const type of ['highlight', 'area']) {
    await invoke('notes_create', { request: {
      paperId: 'a', type, title: type, content: 'sticky comment', excerpt: 'quote',
      pdfLocation: { pageNumber: 1, bbox: [10, 20, 30, 40], highlightColor: 'yellow' },
    } });
  }
  const service = new PaperQuayKnowledgeService({ dataDir: appPaths.dataDir, isAppRunning: () => false });
  const result = service.listAnnotations({ paperId: 'a' });
  assert.equal(result.total, 2);
  for (const annotation of result.annotations) {
    assert.deepEqual(annotation.bbox, [10, 20, 30, 40]);
    assert.equal(annotation.color, 'yellow');
    assert.equal(annotation.pageIndex, 0);
    assert.match(annotation.comment, /sticky comment/);
  }
  assert.equal((await invoke('pdf_bookmarks_delete', { id: bookmark.id })).deleted, true);
  assert.equal(digest(), initial);
});

test('arXiv Atom and OpenAlex work fallback resolve and persist through metadata commands', async t => {
  const { store, paper } = fixture(t);
  paper('a', { doi: '10.1000/source' });
  const commands = createLibraryMetadataCommands({
    store, fetchReferencesFn: async () => [],
    fetchText: async (url: string) => {
      assert.equal(url, 'https://export.arxiv.org/api/query?id_list=2412.12345');
      return '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2412.12345v2</id>' +
        '<title>A &amp; B</title><author><name>Li Wu</name></author><published>2024-12-01</published></entry></feed>';
    },
    fetchJson: async (url: string) => url.includes('filter=')
      ? { results: [{ id: 'W1', title: 'Missing', doi: 'https://doi.org/10.1000/other' }] }
      : { title: 'Source', referenced_works: ['https://openalex.org/W1'], cited_by_count: 42 },
  });
  const item = await commands.lookup_literature_metadata({ request: { url: 'https://arxiv.org/pdf/2412.12345v2.pdf' } });
  assert.equal(item.title, 'A & B');
  assert.deepEqual(item.authors, ['Li Wu']);
  assert.equal(item.year, '2024');
  await commands.library_fetch_paper_references({ paperId: 'a' });
  assert.equal(store.getPaper('a').citedByCount, 42);
  assert.equal(store.loadReferences('a')[0].doi, '10.1000/other');
});

test('offline References and 参考文献 ignore prose, retain provider rows and count distinct citing papers', async t => {
  const { invoke, paper, store } = fixture(t);
  const a = paper('a');
  const b = paper('b');
  paper('local', { arxivId: '2101.01234' });
  store.saveReferences('a', [{ title: 'Provider', authors: 'Lee', doi: '10.1111/provider' }]);
  fs.writeFileSync(path.join(a, 'full.md'), [
    '# Introduction', 'Not a reference', '## References', '[1] Smith (2021). Robust rotors. Journal. doi:10.1234/ABC',
    '[2] Smith. Local. arXiv:2101.01234v3', '## Appendix', '[3] Noise',
  ].join('\n'));
  fs.writeFileSync(path.join(b, 'content_list_v2.json'), JSON.stringify([[
    { type: 'paragraph', content: { paragraph_content: [{ content: 'Body text' }] } },
    { type: 'title', content: { title_content: [{ content: '参考文献' }] } },
    { type: 'paragraph', content: { paragraph_content: [{ content: '[1] Smith. Robust rotors. 2021. https://doi.org/10.1234/abc' }] } },
  ]]));
  assert.equal((await invoke('library_extract_mineru_references', { paperId: 'a' })).savedCount, 2);
  assert.equal((await invoke('library_extract_mineru_references', { paperId: 'a' })).savedCount, 0);
  assert.equal((await invoke('library_extract_mineru_references', { paperId: 'b' })).savedCount, 1);
  await invoke('library_extract_mineru_references', { paperId: 'a', force: true });
  assert.equal(store.loadReferences('a').length, 3);
  const { items } = await invoke('library_list_missing_cited_papers', {});
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Robust rotors');
  assert.deepEqual(items[0].authors, ['Smith']);
  assert.equal(items[0].citationCount, 2);
  assert.equal((await invoke('library_list_missing_cited_papers', { minCitations: 1 })).items.length, 2);
});

test('merge rolls attached notes back on a late failure and retains assets, links, QA and graph collisions', async t => {
  const { invoke, db, paper, store, appPaths } = fixture(t);
  paper('a', { title: 'Keep', doi: '10.1234/a', categoryIds: ['shared'] });
  paper('b', {
    doi: 'https://doi.org/10.1234/A', abstractText: 'richer', categoryIds: ['shared', 'other'],
    tags: [{ id: 't', name: 'test' }], keywords: ['term'],
    attachments: ['pdf', 'translated-pdf'].map(kind => ({
      id: kind, kind, fileName: kind + '.pdf', mimeType: 'application/pdf',
      storedPath: path.join(appPaths.dataDir, kind + '.pdf'), contentHash: 'a'.repeat(64),
    })),
  });
  paper('c', { doi: '10.1234/a', categoryIds: ['other'] });
  const { clusters } = await invoke('library_find_duplicate_papers', {});
  assert.deepEqual(clusters[0].paperIds, ['a', 'b', 'c']);
  assert.equal(clusters[0].suggestedPrimaryId, 'b');
  await invoke('pdf_bookmarks_upsert', { paperId: 'b', title: 'Keep', pageNumber: 1 });
  const note = await invoke('notes_create', { request: {
    paperId: 'b', title: 'Evidence', type: 'standalone', content: 'keep',
    linkedPaperIds: ['a', 'c'], anchors: [{ id: 'anchor', paperId: 'b', excerpt: 'exact', pageIndex: 0, blockId: 'block' }],
  } });
  db.exec(`INSERT INTO qa_sessions(id,workspace_id,title,scope_paper_ids_json,created_at,updated_at)
    VALUES ('q','native-library:b','QA','["a","b","c"]',1,1);
    INSERT INTO graph_custom_relations(id,source,target,created_at,updated_at)
    VALUES ('r1','paper:b','note:n',1,1),('r2','paper:c','note:n',1,1);
    CREATE TRIGGER fail_merge BEFORE DELETE ON papers WHEN OLD.id='c' BEGIN SELECT RAISE(ABORT,'rollback'); END;`);
  const merge = () => invoke('library_merge_duplicate_papers', { primaryPaperId: 'a', duplicatePaperIds: ['b', 'c'] });
  await assert.rejects(merge(), /rollback/);
  assert.equal((await invoke('notes_get', { id: note.id })).paperId, 'b');
  assert.equal(store.getPaper('b').attachments.length, 2);
  db.exec('DROP TRIGGER fail_merge');
  assert.deepEqual(await merge(), {
    mergedPaperId: 'a', mergedCount: 2, preservedAttachments: 2, preservedNotes: 1, preservedQaSessions: 1, preservedRelations: 2,
  });
  const primary = store.getPaper('a');
  assert.equal(primary.title, 'Keep');
  assert.equal(primary.abstractText, 'richer');
  assert.equal(primary.attachments.length, 2);
  assert.equal(primary.tags[0].name, 'test');
  assert.equal(primary.categoryIds.length, 2);
  assert.equal(store.getPaper('b'), null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pdf_attachment_bindings WHERE paper_id='a'").get().n, 2);
  assert.equal(db.prepare('SELECT workspace_id FROM qa_sessions').get().workspace_id, 'native-library:a');
  assert.match(db.prepare('SELECT metadata_json FROM graph_custom_relations').get().metadata_json, /r2/);
  const saved = await invoke('notes_get', { id: note.id });
  assert.equal(saved.paperId, 'a');
  assert.deepEqual(saved.linkedPaperIds, ['a']);
  assert.equal(saved.anchors[0].paperId, 'a');
  assert.equal(saved.anchors[0].id, 'anchor');
  assert.equal((await invoke('pdf_bookmarks_list', { paperId: 'a' })).bookmarks.length, 1);
});

test('ten-paper evidence extraction can cancel, retry, preserve edits, export and reopen anchored notes', async t => {
  const { invoke, paper, appPaths, db } = fixture(t);
  const paperIds = Array.from({ length: 10 }, (_, i) => 'p' + i);
  for (const id of paperIds) {
    const dir = paper(id);
    fs.writeFileSync(path.join(dir, 'content_list_v2.json'), JSON.stringify([[
      { type: 'text', text: 'Method: ' + id }, { type: 'text', text: 'Dataset: ' + id },
    ]]));
  }
  const columns = [{ id: 'm', label: 'Method' }, { id: 'd', label: 'Dataset' }];
  const { matrix } = await invoke('matrix_create', { title: 'Results', paperIds, columns });
  const matrixId = matrix.id;
  assert.equal((await invoke('matrix_list', {})).matrices.length, 1);
  const pending = invoke('matrix_extract_cells', { matrixId, concurrency: 1, runId: 'stop' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(db.prepare("SELECT count(*) AS n FROM comparison_matrix_cells WHERE status='running'").get().n, 1);
  assert.equal((await invoke('matrix_cancel_extraction', { runId: 'stop' })).canceled, true);
  const stopped = await pending;
  assert.equal(stopped.canceled, true);
  assert.ok(stopped.cells.every((cell: { status: string }) => cell.status === 'idle'));
  const done = await invoke('matrix_extract_cells', { matrixId, concurrency: 3, runId: 'all' });
  assert.equal(done.completed, 20, JSON.stringify(done.cells[0]));
  const runDb = new DatabaseSync(appPaths.ragDatabasePath, { readOnly: true });
  try {
    assert.equal(runDb.prepare("SELECT status FROM agent_runs WHERE run_id='stop'").get().status, 'aborted');
    assert.equal(runDb.prepare("SELECT status FROM agent_runs WHERE run_id='all'").get().status, 'done');
  } finally { runDb.close(); }
  const value = 'a,"b"|c\n%&_#$' + '{}~^\\';
  await invoke('matrix_update_cell', { matrixId, paperId: 'p0', columnId: 'm', value });
  const retry = await invoke('matrix_extract_cells', { matrixId, paperIds: ['p0'], columnIds: ['d'] });
  assert.equal(retry.completed, 1);
  const { cells } = await invoke('matrix_get', { id: matrixId });
  assert.equal(cells[0].value, value);
  assert.equal(cells[1].quote, 'Dataset: p0');
  assert.equal(cells[1].blockId, 'page-1-block-2');
  const output = (format: string) => invoke('matrix_export', { matrixId, format });
  assert.ok((await output('csv')).content.includes('"a,""b""|c\n'));
  assert.ok((await output('markdown')).content.includes('\\|c<br>'));
  const latex = (await output('latex-booktabs')).content;
  assert.ok(latex.includes('\\%\\&\\_\\#\\$\\{\\}\\textasciitilde{}\\textasciicircum{}\\textbackslash{}'));
  assert.match(latex, /\\begin\{table\}.*\\toprule.*\\midrule.*\\bottomrule.*\\end\{table\}/s);
  const { noteId } = await output('synthesis-note');
  const note = await invoke('notes_get', { id: noteId });
  assert.equal(note.anchors.length, 20);
  assert.equal(note.contentJson.content[0].type, 'table');
  assert.deepEqual(note.contentJson.content.slice(1).map((node: { attrs: { anchorId: string } }) => node.attrs.anchorId),
    note.anchors.map((anchor: { id: string }) => anchor.id));
  assert.equal((await invoke('matrix_delete', { id: matrixId })).deleted, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM comparison_matrix_cells').get().n, 0);
});

test('SHA grouping takes precedence, title matching honors its threshold, and optional cleanup keeps all bindings', async t => {
  const { invoke, store, paper, db } = fixture(t);
  const dir = store.loadSettings().storageDir;
  fs.mkdirSync(dir, { recursive: true });
  const hash = createHash('sha256').update('identical').digest('hex');
  for (const id of ['primary', 'dup']) {
    const file = path.join(dir, id + '.pdf');
    fs.writeFileSync(file, 'identical');
    paper(id, { attachments: [{
      id, kind: 'pdf', fileName: path.basename(file), storedPath: file, relativePath: path.basename(file),
      contentHash: hash, fileSize: 9, mimeType: 'application/pdf',
    }] });
  }
  paper('x', { title: 'Comparing large rotor systems' });
  paper('y', { title: 'Comparing small rotor systems' });
  const { clusters } = await invoke('library_find_duplicate_papers', {});
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].reason, 'sha256');
  const relaxed = await invoke('library_find_duplicate_papers', { titleThreshold: 0.75 });
  assert.equal(relaxed.clusters[1].reason, 'title');
  await invoke('library_merge_duplicate_papers', {
    primaryPaperId: 'primary', duplicatePaperIds: ['dup'], deleteMergedFiles: true,
  });
  assert.equal(fs.existsSync(path.join(dir, 'dup.pdf')), false);
  assert.equal(store.getPaper('primary').attachments.length, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pdf_attachment_bindings').get().n, 2);
  for (const file of store.getPaper('primary').attachments) assert.equal(fs.readFileSync(file.storedPath, 'utf8'), 'identical');
});

test('keyword evidence stays scoped to one paper, retries a failed cell and keeps manual revisions', async t => {
  const { invoke, paper, appPaths } = fixture(t);
  const dir = paper('a');
  paper('b');
  const rag = require('../electron/backend/ragStore.cjs').createRagStore(appPaths);
  try {
    for (const id of ['a', 'b']) {
      rag.indexDocument({
        documentKey: 'native-library:' + id, sourceType: 'mineru-markdown', sourceSignature: 's',
        embeddingModelKey: 'test', dimension: 4, chunks: [{
          chunkId: id, pageIndex: 4, blockId: 'page-5-block-2', chunkIndex: 0,
          text: 'Rotor design evidence ' + id, embedding: [1, 0, 0, 0],
        }],
      });
    }
  } finally { rag.close(); }
  const { matrix } = await invoke('matrix_create', {
    title: 'RAG', paperIds: ['a'], columns: [{ id: 'c', label: 'Rotor' }, { id: 'd', label: 'Bandwidth' }],
  });
  const matrixId = matrix.id;
  const first = await invoke('matrix_extract_cells', { matrixId });
  assert.equal(first.cells[0].quote, 'Rotor design evidence a');
  assert.equal(first.cells[0].pageIndex, 4);
  assert.equal(first.failed, 1);
  await invoke('matrix_update_cell', { matrixId, paperId: 'a', columnId: 'c', value: 'manual' });
  fs.writeFileSync(path.join(dir, 'full.md'), 'Bandwidth measured at 10 Hz');
  const retry = await invoke('matrix_extract_cells', { matrixId });
  assert.equal(retry.completed, 1);
  assert.equal(retry.cells[0].value, 'manual');
  assert.equal(retry.cells[1].value, 'Bandwidth measured at 10 Hz');
  assert.equal(retry.cells[1].pageIndex, null);
});
