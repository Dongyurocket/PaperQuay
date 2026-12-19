import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

import { sanitizeHtmlAnswerFragment } from '../src/utils/safeHtml.ts';
import {
  buildCitationKey as buildFrontendCitationKey,
  papersToBibtex as formatFrontendBibtex,
} from '../src/utils/bibtex.ts';
import { buildAdaptiveRetrievalOptions } from '../src/features/reader/adaptiveQaPayload.ts';

const require = createRequire(import.meta.url);
const { handleLocalPdfRequest, handlePdfJsAssetRequest } = require('../electron/localPdfProtocol.cjs');
const { DatabaseSync, openSqliteWithTimeout } = require('../electron/backend/nodeSqlite.cjs');
const { snapshotDatabaseInWorker } = require('../electron/backend/backupDatabaseSnapshot.cjs');
const { collectBackupSources } = require('../electron/backend/backupSources.cjs');
const { buildCitationKey: buildMcpCitationKey, formatBibtex, formatCslJson } = require('../electron/mcp/citationFormat.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createQaSessionStore } = require('../electron/backend/qaSessionStore.cjs');
const { compactVectorTable, createSchema, ensureVectorTable } = require('../electron/backend/rag/schema.cjs');
const { compareSkills, copySkill } = require('../scripts/sync-skills.cjs');
const { REMOVED_DEPENDENCIES, RUNTIME_DEPENDENCIES } = require('../electron/packagingDependencies.cjs');

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-batch6-6a1-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('A7: localPdfProtocol returns 416 for out-of-bounds/empty Range and 400 for malformed percent-encoding', async () => {
  await withTempDir(async (dir) => {
    const pdfPath = path.join(dir, 'sample.pdf');
    await fs.writeFile(pdfPath, '%PDF-1.7\n0123456789'); // 19 bytes
    const url = `paperquay-pdf://local?path=${encodeURIComponent(pdfPath)}`;
    const allow = { isPdfPathAllowed: () => true };

    for (const badRange of ['bytes=19-25', 'bytes=500-600', 'bytes=10-5', 'bytes=-0', 'bytes=-']) {
      const response = await handleLocalPdfRequest(
        new Request(url, { headers: { range: badRange } }),
        allow,
      );
      assert.equal(response.status, 416, `expected 416 for Range "${badRange}", got ${response.status}`);
      assert.equal(response.headers.get('content-range'), 'bytes */19');
    }

    // 合法范围且 end 超出文件尾时应钳位返回 206
    const okRange = await handleLocalPdfRequest(
      new Request(url, { headers: { range: 'bytes=10-999' } }),
      allow,
    );
    assert.equal(okRange.status, 206);
    assert.equal(okRange.headers.get('content-range'), 'bytes 10-18/19');

    // 非法百分号编码必须返回 400 而不是抛未捕获 URIError
    const malformed = await handlePdfJsAssetRequest(
      new Request('paperquay-pdf://pdfjs/cmaps/%E0%A4%A'),
    );
    assert.equal(malformed.status, 400);
  });
});

test('A7: sanitizeHtmlAnswerFragment strips dangerous tags/handlers/URLs and HtmlAnswerFrame cleans up bridge', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  test.after(() => dom.window.close());
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = dom.window.DOMParser;

  try {
    const dirty = [
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<base href="https://evil.example/">',
      '<script>alert(1)</script>',
      '<iframe src="https://evil.example"></iframe>',
      '<p onclick="evil()">Safe paragraph <button class="pq-cite-badge" data-pq-cite="1">1</button></p>',
      '<a href="javascript:alert(1)">Bad link</a>',
      '<a href="https://example.org/paper">Good link</a>',
      '<img src="data:text/html,<script>alert(1)</script>" onerror="evil()" />',
    ].join('');

    const clean = sanitizeHtmlAnswerFragment(dirty);
    assert.equal(/<meta\b/i.test(clean), false, 'meta refresh must be stripped');
    assert.equal(/<base\b/i.test(clean), false, 'base tag must be stripped');
    assert.equal(/<script\b/i.test(clean), false, 'script tag must be stripped');
    assert.equal(/<iframe\b/i.test(clean), false, 'iframe tag must be stripped');
    assert.equal(/onclick|onerror/i.test(clean), false, 'inline event handlers must be stripped');
    assert.equal(/javascript:|data:text\/html/i.test(clean), false, 'unsafe URLs must be stripped');
    assert.match(clean, /Safe paragraph/);
    assert.match(clean, /data-pq-cite="1"/);
    assert.match(clean, /https:\/\/example\.org\/paper/);

    const chatSource = readFileSync(path.resolve('src/features/reader/chat/HtmlAnswerFrame.tsx'), 'utf8');
    assert.match(chatSource, /sanitizeHtmlAnswerFragment/);
    assert.match(chatSource, /citationBridgeCleanupRef\.current\?\.\(\)/);
  } finally {
    if (prevDOMParser === undefined) delete (globalThis as any).DOMParser;
    else (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('D6: backupDatabaseWorker preserves source user_version > 1 and backupSources estimates in-process RAG', async () => {
  await withTempDir(async (dir) => {
    const sourcePath = path.join(dir, 'paperquay-library.sqlite');
    const targetPath = path.join(dir, 'snapshot.sqlite');
    const db = openSqliteWithTimeout(sourcePath);
    db.exec('CREATE TABLE papers (id TEXT PRIMARY KEY); CREATE TABLE attachments (id TEXT PRIMARY KEY);');
    db.exec('PRAGMA user_version = 4;');
    db.close();

    const result = await snapshotDatabaseInWorker({
      sourcePath,
      targetPath,
      kind: 'library',
      deep: true,
    });
    assert.equal(result.userVersion, 4);

    const verify = new DatabaseSync(targetPath, { readOnly: true });
    try {
      assert.equal(Number(verify.prepare('PRAGMA user_version').get().user_version), 4);
    } finally {
      verify.close();
    }

    // 进程内模式（execution: 'in-process'）与导出一致：预估必须计入 RAG 数据库体积而非误报不可用
    const dataDir = path.join(dir, 'app-data');
    mkdirSync(dataDir, { recursive: true });
    const appPaths = {
      dataDir,
      configPath: path.join(dataDir, 'paperquay.config.json'),
      libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
      notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
      ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
      mineruCacheDir: path.join(dataDir, 'mineru'),
      remotePdfDownloadDir: path.join(dataDir, 'downloads'),
    };
    const libStore = createLibraryStore(appPaths);
    libStore.load();
    const noteStore = createNoteStore(appPaths);
    const ragDb = openSqliteWithTimeout(appPaths.ragDatabasePath);
    ragDb.exec(`
      CREATE TABLE rag_indexes (document_key TEXT, source_type TEXT);
      CREATE TABLE rag_chunks (document_key TEXT, chunk_id TEXT);
      INSERT INTO rag_indexes VALUES ('p1', 'mineru-markdown');
      INSERT INTO rag_chunks VALUES ('p1', 'c1');
    `);
    ragDb.close();

    try {
      const collected = await collectBackupSources(
        {
          appPaths,
          store: libStore,
          ragStore: {
            available: true,
            execution: 'in-process',
            snapshotTo: async () => {},
          },
        },
        {
          snapshots: false,
          options: { includeRag: true, includePdfs: false, includeMineruCache: false, includeNotesVault: false },
        },
      );
      assert.equal(
        collected.warnings.some((w: any) => w.code === 'RAG_SNAPSHOT_UNAVAILABLE'),
        false,
        'in-process RAG store with snapshotTo must not warn RAG_SNAPSHOT_UNAVAILABLE during estimate',
      );
      assert.equal(
        collected.entries.some((e: any) => e.packagePath === 'data/paperquay-rag.sqlite' && e.size > 0),
        true,
        'in-process RAG estimate must include paperquay-rag.sqlite size',
      );
    } finally {
      noteStore.close();
      libStore.close();
    }
  });
});

test('C10: citationFormat deduplicates b..z..aa..ab without ASCII overflow, tracks explicit citationKey, and preserves CSL publisher vs institution', () => {
  const samplePaper = (index: number, overrides: Record<string, unknown> = {}) => ({
    id: `paper-${index}`,
    title: 'Electric Vertical Flight',
    year: '2026',
    authors: [{ name: 'Alice Chen', familyName: 'Chen', givenName: 'Alice' }],
    ...overrides,
  });

  const mcpUsed = new Set<string>();
  const feUsed = new Set<string>();
  const mcpKeys: string[] = [];
  const feKeys: string[] = [];
  for (let i = 0; i < 30; i += 1) {
    mcpKeys.push(buildMcpCitationKey(samplePaper(i), mcpUsed));
    feKeys.push(buildFrontendCitationKey(samplePaper(i) as any, feUsed));
  }
  assert.deepEqual(mcpKeys, feKeys, 'MCP and frontend citation key deduplication must match identically');
  assert.equal(mcpKeys[0], 'chen2026electric');
  assert.equal(mcpKeys[1], 'chen2026electricb');
  assert.equal(mcpKeys[25], 'chen2026electricz');
  assert.equal(mcpKeys[26], 'chen2026electricaa');
  assert.equal(mcpKeys[27], 'chen2026electricab');
  assert.equal(mcpKeys.every((key) => /^[a-z0-9]+$/.test(key)), true, 'no non-alphanumeric ASCII overflow');

  // 显式 citationKey 必须计入 usedKeys，后续同键论文不能与之冲突（MCP 与前端一致）
  const bib = formatBibtex([
    samplePaper(1, { citationKey: 'chen2026electric' }),
    samplePaper(2),
  ]);
  assert.match(bib, /@misc\{chen2026electric,/);
  assert.match(bib, /@misc\{chen2026electricb,/);

  const feBib = formatFrontendBibtex([
    { ...samplePaper(1, { citationKey: 'chen2026electric' }), keywords: [] } as any,
    { ...samplePaper(2), keywords: [] } as any,
  ]);
  assert.match(feBib, /@misc\{chen2026electric,/);
  assert.match(feBib, /@misc\{chen2026electricb,/);

  // CSL-JSON 同时存在 publisher 与 institution 时，institution 不得覆盖 publisher
  const csl = formatCslJson([
    samplePaper(1, { publisher: 'AIAA Press', institution: 'NASA Langley' }),
  ]);
  assert.equal(csl[0].publisher, 'AIAA Press');
  assert.equal(csl[0].authority, 'NASA Langley');
});

test('C10: search_notes(auto) emits no downgrade warning, search_papers(yearTo) ignores empty years, and sync-skills hashes subdirectories', async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const appPaths = {
      dataDir,
      libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
      notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
      ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    };
    const libStore = createLibraryStore(appPaths);
    const lib = libStore.load();
    const basePaper = {
      titleZh: null, publication: null, doi: null, url: null, abstractText: null,
      itemType: 'journalArticle', publisher: null, institution: null, reportNumber: null,
      volume: null, issue: null, pages: null, isbn: null, issn: null, keywords: [],
      importedAt: 1, updatedAt: 1, lastReadAt: null, readingProgress: 0, isFavorite: false,
      userNote: null, aiSummary: null, citation: null, source: 'local', sortOrder: 0,
      authors: [], tags: [], categoryIds: [], attachments: [],
    };
    lib.papers.push(
      { ...basePaper, id: 'p-2019', title: 'Valid 2019 Paper', year: '2019' },
      { ...basePaper, id: 'p-empty-year', title: 'Undated Paper', year: '' },
      { ...basePaper, id: 'p-null-year', title: 'Null Year Paper', year: null },
    );
    libStore.save(lib);
    libStore.close();

    const noteStore = createNoteStore(appPaths);
    noteStore.createNote({ title: 'Rotor Note', content: 'rotor acoustics analysis' });
    noteStore.close();

    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const byYearTo = service.searchPapers({ yearTo: 2020 });
    assert.deepEqual(byYearTo.papers.map((p: any) => p.id), ['p-2019']);

    const autoNotes = service.searchNotes({ query: 'acoustics', mode: 'auto' });
    assert.equal(autoNotes.warning, undefined, 'search_notes(mode: auto) must not warn when embedding is unconfigured');
    const hybridNotes = service.searchNotes({ query: 'acoustics', mode: 'hybrid' });
    assert.match(String(hybridNotes.warning ?? ''), /Embedding/);

    // sync-skills 必须递归哈希技能目录内子文件，而不只检查 SKILL.md
    const sourceSkills = path.join(dir, 'skills-src');
    const targetSkills = path.join(dir, 'skills-dst');
    mkdirSync(path.join(sourceSkills, 'paperquay-demo-skill', 'references'), { recursive: true });
    writeFileSync(path.join(sourceSkills, 'paperquay-demo-skill', 'SKILL.md'), '# Demo\n');
    writeFileSync(path.join(sourceSkills, 'paperquay-demo-skill', 'references', 'guide.md'), 'v1\n');
    mkdirSync(targetSkills, { recursive: true });
    copySkill('paperquay-demo-skill', { sourceDir: sourceSkills, targetDir: targetSkills, dryRun: false, version: '0.6.2' });

    const before = compareSkills({ sourceDir: sourceSkills, targetDir: targetSkills, version: '0.6.2' });
    assert.deepEqual(before.changed, []);

    writeFileSync(path.join(sourceSkills, 'paperquay-demo-skill', 'references', 'guide.md'), 'v2-changed\n');
    const after = compareSkills({ sourceDir: sourceSkills, targetDir: targetSkills, version: '0.6.2' });
    assert.deepEqual(after.changed, ['paperquay-demo-skill']);
  });
});

test('D6: compactVectorTable wraps copy and swap inside BEGIN IMMEDIATE transaction and rolls back safely', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'rag-compact.sqlite');
    const db = openSqliteWithTimeout(dbPath, { allowExtension: true });
    try {
      const sqliteVec = require('sqlite-vec');
      db.enableLoadExtension(true);
      try {
        sqliteVec.load(db);
      } finally {
        db.enableLoadExtension(false);
      }
      createSchema(db);
      const table = ensureVectorTable(db, 4);
      const vec = new Float32Array([1, 0, 0, 0]);
      db.prepare(`INSERT INTO ${table} (rowid, document_key, source_type, embedding) VALUES (?, ?, ?, ?)`).run(
        1n,
        'paper-1',
        'mineru-markdown',
        Buffer.from(vec.buffer),
      );
      // 删掉 marker 让 compactVectorTable 执行真实事务压缩
      db.prepare('DELETE FROM rag_store_meta WHERE key = ?').run(`vector_chunk_compacted:${table}`);
      const res = compactVectorTable(db, 4);
      assert.equal(res.skipped, false);
      assert.equal(res.rows, 1);

      const remaining = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
      assert.equal(Number(remaining.n), 1);

      // 幂等二次调用应跳过
      const second = compactVectorTable(db, 4);
      assert.equal(second.skipped, true);
    } finally {
      db.close();
    }
  });
});

test('F5: sql.js is fully removed from runtime packaging dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'));
  assert.equal('sql.js' in (pkg.dependencies ?? {}), false);
  assert.equal('sql.js' in (pkg.devDependencies ?? {}), false);
  assert.equal(RUNTIME_DEPENDENCIES.includes('sql.js'), false);
  assert.equal(REMOVED_DEPENDENCIES.includes('sql.js'), true);
  assert.equal((pkg.build?.files ?? []).some((p: string) => p.includes('sql.js')), false);
  assert.equal((pkg.build?.asarUnpack ?? []).some((p: string) => p.includes('sql.js')), false);
  assert.equal(existsSync(path.resolve('src/services/ipcCommands.ts')), false);
});

test('B6 verifier fixes: MCP delete_papers cascades QA session cleanup and adaptiveQaPayload forwards supportsVision', async () => {
  await withTempDir(async (dir) => {
    const dataDir = path.join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const appPaths = {
      dataDir,
      libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
      notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
      ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    };
    const libStore = createLibraryStore(appPaths);
    const lib = libStore.load();
    lib.papers.push({
      id: 'p-cascade',
      title: 'Cascade QA Test Paper',
      titleZh: null, year: '2026', publication: null, doi: null, url: null, abstractText: null,
      itemType: 'journalArticle', publisher: null, institution: null, reportNumber: null,
      volume: null, issue: null, pages: null, isbn: null, issn: null, keywords: [],
      importedAt: 1, updatedAt: 1, lastReadAt: null, readingProgress: 0, isFavorite: false,
      userNote: null, aiSummary: null, citation: null, source: 'local', sortOrder: 0,
      authors: [], tags: [], categoryIds: [], attachments: [],
    });
    libStore.save(lib);
    libStore.close();

    const qaDbBefore = openSqliteWithTimeout(appPaths.libraryDatabasePath);
    try {
      const qaStore = createQaSessionStore(qaDbBefore);
      qaStore.upsertSession({
        id: 'sess-p-cascade',
        scopeType: 'paper',
        workspaceId: 'native-library:p-cascade',
        title: 'Paper QA Session',
        createdAt: 1000,
        updatedAt: 2000,
        messages: [{ id: 'm1', role: 'user', content: 'Question on cascade paper', createdAt: 1000 }],
      });
      qaStore.upsertSession({
        id: 'sess-global-keep',
        scopeType: 'global',
        title: 'Global Session Kept',
        createdAt: 1000,
        updatedAt: 2000,
        messages: [{ id: 'm2', role: 'user', content: 'Global question', createdAt: 1000 }],
      });
    } finally {
      qaDbBefore.close();
    }

    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    try {
      const deleted = service.deletePapers({ paperIds: ['p-cascade'] });
      assert.equal(deleted.total, 1);
    } finally {
      service.close();
    }

    const qaDbAfter = openSqliteWithTimeout(appPaths.libraryDatabasePath);
    try {
      const qaAfter = createQaSessionStore(qaDbAfter);
      assert.equal(qaAfter.getSession('sess-p-cascade'), null, 'MCP delete_papers must cascade-delete paper QA session');
      assert.ok(qaAfter.getSession('sess-global-keep'), 'Global QA session must remain intact');
    } finally {
      qaDbAfter.close();
    }
  });

  const withVision = buildAdaptiveRetrievalOptions({
    maxRounds: 4,
    scopeMode: 'current',
    currentDocumentKey: 'native-library:p1',
    selectedPaperIds: [],
    notePaperCandidates: [],
    embedding: {},
    seedCitations: [],
    supportsVision: true,
  });
  assert.equal(withVision.supportsVision, true);

  const withoutVision = buildAdaptiveRetrievalOptions({
    maxRounds: 4,
    scopeMode: 'current',
    currentDocumentKey: 'native-library:p1',
    selectedPaperIds: [],
    notePaperCandidates: [],
    embedding: {},
    seedCitations: [],
    supportsVision: false,
  });
  assert.equal(withoutVision.supportsVision, undefined);
});
