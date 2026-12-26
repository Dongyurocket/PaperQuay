import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
  buildAuthorAliasMap,
  classifyVariantTokens,
  findAuthorVariantCandidates,
} = require('../src/shared/authorIdentity.cjs');
const {
  buildLocalPaperReferenceIndex,
  clearComputedCitationEdgesCache,
  createKnowledgeGraphCommands,
  createKnowledgeGraphSnapshot,
  extractPaperInstitutions,
  extractYearNumbers,
  findReferencedPaper,
  normalizeReferenceCandidate,
  resolveRagEmbeddingModelKey,
} = require('../electron/backend/knowledgeGraphCommands.cjs');
const {
  createLibraryMetadataCommands,
  LIBRARY_REFERENCE_PROGRESS_EVENT,
} = require('../electron/backend/libraryMetadata.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const {
  buildDocumentGeometry,
  getDocumentGeometryCacheStats,
  resetDocumentGeometryCache,
} = require('../electron/backend/rag/retrieval.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { handleToolCall } = require('../electron/mcp/mcpTools.cjs');
const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');
const { validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');
const { GRAPH_INVALIDATING_COMMANDS } = require('../electron/backend/graphSnapshotCache.cjs');

function createTempPaths(prefix = 'pq-b4-graph-') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
  return {
    dataDir,
    appPaths,
    cleanup() {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
    },
  };
}

function makePaper(id: string, title: string, overrides: Record<string, any> = {}) {
  const ts = Date.now();
  return {
    id,
    title,
    titleZh: null,
    year: '2023',
    publication: 'Journal of Flight Sciences',
    doi: null,
    url: null,
    abstractText: 'Long abstract text that should be skipped by loadGraphProjection',
    itemType: 'journalArticle',
    publisher: null,
    institution: null,
    reportNumber: null,
    volume: null,
    issue: null,
    pages: null,
    isbn: null,
    issn: null,
    language: 'en',
    citationKey: null,
    tier: null,
    keywords: ['aerodynamics', 'rotors'],
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
    importedAt: ts,
    updatedAt: ts,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: 'Detailed private user notes',
    aiSummary: 'Detailed AI summary',
    citation: 'Full citation text',
    source: 'manual',
    sortOrder: 0,
    ragEnabled: true,
    ...overrides,
  };
}

test('KG-03: classifyVariantTokens & findAuthorVariantCandidates detect East Asian joined/hyphenated variants', () => {
  assert.equal(classifyVariantTokens(['chi', 'hyun', 'ahn'], ['chihyun', 'ahn']), 'joined-given');
  assert.equal(classifyVariantTokens(['sang', 'joon', 'shin'], ['sangjoon', 'shin']), 'joined-given');
  assert.equal(classifyVariantTokens(['chi', 'hyun', 'ahn'], ['chi', 'hoon', 'ahn']), null);

  const papers = [
    {
      id: 'p1',
      authors: [
        { name: 'Chi-Hyun Ahn', affiliation: 'KAIST' },
        { name: 'Sang Joon Shin', affiliation: 'Seoul National University' },
      ],
    },
    {
      id: 'p2',
      authors: [
        { name: 'Chihyun Ahn', affiliation: 'KAIST' },
        { name: 'SangJoon Shin', affiliation: 'Seoul National University' },
      ],
    },
    {
      id: 'p3',
      authors: [
        { name: 'J. Wang' },
      ],
    },
    {
      id: 'p4',
      authors: [
        { name: 'Jun Wang' },
      ],
    },
  ];

  const candidates = findAuthorVariantCandidates(papers, null, { limit: 20 });
  const ahnGroup = candidates.find((g: any) => g.surname === 'ahn');
  const shinGroup = candidates.find((g: any) => g.surname === 'shin');
  const wangGroup = candidates.find((g: any) => g.surname === 'wang');

  assert.ok(ahnGroup, 'expected Chi-Hyun Ahn <-> Chihyun Ahn cluster');
  assert.equal(ahnGroup.confidence, 'high');
  assert.equal(ahnGroup.totalPaperCount, 2);

  assert.ok(shinGroup, 'expected Sang Joon Shin <-> SangJoon Shin cluster');
  assert.equal(shinGroup.confidence, 'high');
  assert.equal(shinGroup.totalPaperCount, 2);

  assert.equal(wangGroup, undefined, 'common surname bare initial without corroboration must stay filtered');
});

test('KG-03: extractPaperInstitutions & Institution perspective unify merged author aliases', async () => {
  const fx = createTempPaths('pq-b4-inst-');
  const store = createLibraryStore(fx.appPaths);
  try {
    store.savePaper(makePaper('p1', 'Rotor Aeroacoustics 1', {
      authors: [{ id: 'a1', name: 'Chi-Hyun Ahn', affiliation: 'KAIST', sortOrder: 0 }],
    }));
    store.savePaper(makePaper('p2', 'Rotor Aeroacoustics 2', {
      authors: [{ id: 'a2', name: 'Chihyun Ahn', affiliation: 'KAIST', sortOrder: 0 }],
    }));

    const before = await createKnowledgeGraphSnapshot(
      { appPaths: fx.appPaths, store },
      { perspective: 'institution' },
    );
    const kaistBefore = before.nodes.find((n: any) => /kaist/i.test(n.label));
    assert.ok(kaistBefore);
    assert.equal(kaistBefore.authorCount, 2, 'before alias merge, two distinct author keys exist');

    store.upsertAuthorAlias({
      aliasKey: 'chihyun ahn',
      canonicalKey: 'chi hyun ahn',
      canonicalName: 'Chi-Hyun Ahn',
    });

    const aliasMap = buildAuthorAliasMap(store.listAuthorAliases());
    const inst = extractPaperInstitutions(
      { authors: [{ name: 'Chihyun Ahn', affiliation: 'KAIST' }] },
      { aliasMap },
    );
    assert.ok(inst.institutions[0].authorKeys.has('chi hyun ahn'));

    const after = await createKnowledgeGraphSnapshot(
      { appPaths: fx.appPaths, store },
      { perspective: 'institution' },
    );
    const kaistAfter = after.nodes.find((n: any) => /kaist/i.test(n.label));
    assert.ok(kaistAfter);
    assert.equal(kaistAfter.authorCount, 1, 'after alias merge, Institution perspective counts 1 unified author');
  } finally {
    store.close();
    fx.cleanup();
  }
});

test('FEAT-03 MCP: list_author_aliases & manage_author_alias enforce ADR-0006, optimistic lock, and external write marker', async () => {
  const fx = createTempPaths('pq-b4-mcp-alias-');
  const store = createLibraryStore(fx.appPaths);
  try {
    store.savePaper(makePaper('p1', 'Paper A', {
      authors: [{ id: 'a1', name: 'Chi-Hyun Ahn', affiliation: 'KAIST', orcid: '0000-0002-1825-0097', sortOrder: 0 }],
    }));
    store.savePaper(makePaper('p2', 'Paper B', {
      authors: [{ id: 'a2', name: 'Chihyun Ahn', affiliation: 'KAIST', sortOrder: 0 }],
    }));
  } finally {
    store.close();
  }

  let running = true;
  const service = new PaperQuayKnowledgeService({
    dataDir: fx.dataDir,
    isAppRunning: () => running,
  });

  try {
    const listedBefore = await handleToolCall(service, 'list_author_aliases', {});
    assert.equal(listedBefore.totalAliases, 0);
    assert.ok(listedBefore.variantCandidates.some((g: any) => g.surname === 'ahn'));

    // Blocked while app is running without allowWhileAppRunning
    await assert.rejects(
      () => handleToolCall(service, 'manage_author_alias', {
        action: 'upsert',
        aliasKey: 'Chihyun Ahn',
        canonicalName: 'Chi-Hyun Ahn',
        canonicalOrcid: '0000-0002-1825-0097',
      }),
      (err: any) => err?.code === 'APP_RUNNING_WRITE_BLOCKED',
    );

    // Allowed with allowWhileAppRunning: true for initial create
    const created = await handleToolCall(service, 'manage_author_alias', {
      action: 'upsert',
      aliasKey: 'Chihyun Ahn',
      canonicalName: 'Chi-Hyun Ahn',
      canonicalOrcid: '0000-0002-1825-0097',
      allowWhileAppRunning: true,
    });
    assert.equal(created.action, 'upsert');
    assert.equal(created.created, true);
    assert.equal(created.alias.aliasKey, 'chihyun ahn');
    assert.equal(created.alias.canonicalKey, 'orcid:0000-0002-1825-0097');
    assert.ok(readExternalWriteMarker(fx.dataDir).state.library.revision > 0);

    // After merge, variant cluster disappears from list_author_aliases
    const listedAfter = await handleToolCall(service, 'list_author_aliases', {});
    assert.equal(listedAfter.totalAliases, 1);
    assert.equal(listedAfter.variantCandidates.some((g: any) => g.surname === 'ahn'), false);

    // Updating existing rule while running requires matching expectedUpdatedAt
    await assert.rejects(
      () => handleToolCall(service, 'manage_author_alias', {
        action: 'upsert',
        aliasKey: 'chihyun ahn',
        canonicalName: 'Chi-Hyun Ahn Jr',
        expectedUpdatedAt: created.alias.updatedAt - 1,
        allowWhileAppRunning: true,
      }),
      (err: any) => err?.code === 'PAPER_CONFLICT',
    );

    // Deleting with stale expectedUpdatedAt rejects with PAPER_CONFLICT
    await assert.rejects(
      () => handleToolCall(service, 'manage_author_alias', {
        action: 'delete',
        aliasKey: 'chihyun ahn',
        expectedUpdatedAt: created.alias.updatedAt - 1,
        allowWhileAppRunning: true,
      }),
      (err: any) => err?.code === 'PAPER_CONFLICT',
    );

    // Deleting with matching expectedUpdatedAt succeeds
    const deleted = await handleToolCall(service, 'manage_author_alias', {
      action: 'delete',
      aliasKey: 'chihyun ahn',
      expectedUpdatedAt: created.alias.updatedAt,
      allowWhileAppRunning: true,
    });
    assert.equal(deleted.deleted, true);

    // Respects PAPERQUAY_MCP_WRITE=off even when app is not running
    running = false;
    const prevEnv = process.env.PAPERQUAY_MCP_WRITE;
    process.env.PAPERQUAY_MCP_WRITE = 'off';
    try {
      await assert.rejects(
        () => handleToolCall(service, 'manage_author_alias', {
          action: 'upsert',
          aliasKey: 'chihyun ahn',
          canonicalName: 'Chi-Hyun Ahn',
        }),
        (err: any) => err?.code === 'MCP_WRITE_DISABLED',
      );
    } finally {
      if (prevEnv === undefined) delete process.env.PAPERQUAY_MCP_WRITE;
      else process.env.PAPERQUAY_MCP_WRITE = prevEnv;
    }
  } finally {
    service.close();
    fx.cleanup();
  }
});

test('KG-04: multi-year extraction fixes access-date mismatch & relaxes year diff for long textbook editions', () => {
  assert.deepEqual(extractYearNumbers('Accessed 2024; originally published 2016'), [2024, 2016]);

  const raymerBook = {
    id: 'book-raymer',
    title: 'Aircraft Design: A Conceptual Approach',
    year: '2018',
    doi: '',
    authors: [{ name: 'Daniel P. Raymer' }],
  };
  const leishmanBook = {
    id: 'book-leishman',
    title: 'Principles of Helicopter Aerodynamics',
    year: '2006',
    doi: '',
    authors: [{ name: 'J. Gordon Leishman' }],
  };
  const uberWhitepaper = {
    id: 'wp-uber',
    title: 'Fast-Forwarding to a Future of On-Demand Urban Air Transportation',
    year: '2016',
    doi: '',
    authors: [{ name: 'Jeff Holden' }],
  };
  const shortPaper = {
    id: 'short-1',
    title: 'Rotor Noise Study',
    year: '2010',
    doi: '',
    authors: [{ name: 'Alice Smith' }],
  };
  const citingPaper = { id: 'citing-1', title: 'eVTOL Design Analysis', year: '2024', authors: [] };

  const refIndex = buildLocalPaperReferenceIndex([raymerBook, leishmanBook, uberWhitepaper, shortPaper, citingPaper]);

  // 1. Web access-date year first (2024), real publication year second (2016)
  const accessDateCand = normalizeReferenceCandidate({
    unstructured: '[Accessed 2024] Holden, J., Fast-Forwarding to a Future of On-Demand Urban Air Transportation, Uber Elevate, 2016.',
  });
  assert.equal(findReferencedPaper(accessDateCand, citingPaper, refIndex)?.id, 'wp-uber');

  // 2. Textbook edition gap (2006 vs 2018) with long exact title (>= 28 chars) + matching first-author surname
  const raymerStructured = normalizeReferenceCandidate({
    title: 'Aircraft Design: A Conceptual Approach',
    authors: 'Raymer, D. P.',
    year: '2006',
  });
  assert.equal(findReferencedPaper(raymerStructured, citingPaper, refIndex)?.id, 'book-raymer');

  // 3. Unstructured textbook edition reference (2000 vs 2006)
  const leishmanUnstructured = normalizeReferenceCandidate({
    unstructured: 'Leishman, J. G., Principles of Helicopter Aerodynamics, 1st ed., Cambridge University Press, 2000.',
  });
  assert.equal(findReferencedPaper(leishmanUnstructured, citingPaper, refIndex)?.id, 'book-leishman');

  // 4. Wrong author surname with large year gap must NOT match
  const wrongAuthorCand = normalizeReferenceCandidate({
    title: 'Aircraft Design: A Conceptual Approach',
    authors: 'Totally Differentauthor',
    year: '2006',
  });
  assert.equal(findReferencedPaper(wrongAuthorCand, citingPaper, refIndex), null);

  // 5. Short title (< 28 chars) with large year gap must NOT match
  const shortGapCand = normalizeReferenceCandidate({
    title: 'Rotor Noise Study',
    authors: 'Alice Smith',
    year: '2022',
  });
  assert.equal(findReferencedPaper(shortGapCand, citingPaper, refIndex), null);
});

test('KG-04: Crossref negative cache persists references_fetched_at, skips repeat empty fetches, and broadcasts refresh', async () => {
  const fx = createTempPaths('pq-b4-negcache-');
  const store = createLibraryStore(fx.appPaths);
  try {
    store.savePaper(makePaper('p-empty', 'Zero-Ref DOI Paper', { doi: '10.1234/empty-refs' }));

    let fetchCalls = 0;
    const events: Array<{ channel: string; eventName: string; payload: any }> = [];
    const fakeEvent = {
      sender: {
        send(channel: string, eventName: string, payload: any) {
          events.push({ channel, eventName, payload });
        },
      },
    };

    const cmds = createLibraryMetadataCommands({
      store,
      httpLimits: {},
      graphSnapshotCache: { invalidate() {} },
      fetchReferencesFn: async () => {
        fetchCalls += 1;
        return [];
      },
    });

    const first = await cmds.library_fetch_paper_references({ paperId: 'p-empty' }, fakeEvent);
    assert.equal(first.skipped, false);
    assert.equal(first.fetched, 0);
    assert.equal(fetchCalls, 1);
    assert.ok(store.getReferencesFetchedAt('p-empty') > 0, 'references_fetched_at must be persisted even for 0 refs');
    assert.ok(
      events.some((e) => e.eventName === LIBRARY_REFERENCE_PROGRESS_EVENT && e.payload.status === 'done'),
      'should broadcast reference refresh event',
    );

    // Second single fetch hits negative cache -> 0 Crossref calls
    const second = await cmds.library_fetch_paper_references({ paperId: 'p-empty' }, fakeEvent);
    assert.equal(second.skipped, true);
    assert.equal(second.negativeCached, true);
    assert.equal(fetchCalls, 1);

    // Bulk fetch also skips negative-cached DOI
    const bulk = await cmds.library_fetch_all_references({ force: false }, fakeEvent);
    assert.equal(bulk.skipped, 1);
    assert.equal(bulk.fetched, 0);
    assert.equal(fetchCalls, 1);

    // force: true bypasses negative cache
    const forced = await cmds.library_fetch_paper_references({ paperId: 'p-empty', force: true }, fakeEvent);
    assert.equal(forced.skipped, false);
    assert.equal(fetchCalls, 2);
  } finally {
    store.close();
    fx.cleanup();
  }
});

test('KG-05: paper delete cleans up custom relations, deleted notes are filtered, and desktop enforces endpoint & optimistic lock', async () => {
  const fx = createTempPaths('pq-b4-rel-');
  const store = createLibraryStore(fx.appPaths);
  const noteStore = createNoteStore(fx.appPaths);
  let service: any = null;
  try {
    store.savePaper(makePaper('p1', 'Paper 1'));
    store.savePaper(makePaper('p2', 'Paper 2'));
    const note = noteStore.createNote({ title: 'Note 1', content: 'Body', paperId: 'p1' });

    const commands = createKnowledgeGraphCommands({ appPaths: fx.appPaths, store, noteStore });

    // Creating relation with non-existent paper endpoint throws NODE_NOT_FOUND
    assert.throws(
      () => commands.knowledge_graph_create_relation({
        request: { source: 'paper:p1', target: 'paper:missing-paper', label: 'cites' },
      }),
      (err: any) => err?.code === 'NODE_NOT_FOUND',
    );

    const ppRel = commands.knowledge_graph_create_relation({
      request: { source: 'paper:p1', target: 'paper:p2', label: 'extends' },
    });
    const pnRel = commands.knowledge_graph_create_relation({
      request: { source: 'paper:p1', target: `note:${note.id}`, label: 'summarized-by' },
    });

    // Stale expectedUpdatedAt on desktop update & delete throws GRAPH_RELATION_CONFLICT
    const updated = commands.knowledge_graph_update_relation({
      relationId: ppRel.id,
      request: { label: 'strongly-extends', expectedUpdatedAt: ppRel.updatedAt },
    });
    assert.equal(updated.label, 'strongly-extends');

    assert.throws(
      () => commands.knowledge_graph_update_relation({
        relationId: ppRel.id,
        request: { label: 'stale-edit', expectedUpdatedAt: ppRel.updatedAt },
      }),
      (err: any) => err?.code === 'GRAPH_RELATION_CONFLICT',
    );
    assert.throws(
      () => commands.knowledge_graph_delete_relation({
        relationId: ppRel.id,
        expectedUpdatedAt: ppRel.updatedAt,
      }),
      (err: any) => err?.code === 'GRAPH_RELATION_CONFLICT',
    );

    // Soft-deleting note hides the note relation in desktop & MCP and blocks updating it
    noteStore.deleteNote({ id: note.id });
    assert.equal(
      commands.knowledge_graph_list_relations().some((r: any) => r.id === pnRel.id),
      false,
      'soft-deleted note relation must be filtered from desktop list',
    );
    assert.throws(
      () => commands.knowledge_graph_update_relation({
        relationId: pnRel.id,
        request: { label: 'cannot-edit-orphan' },
      }),
      (err: any) => err?.code === 'NODE_NOT_FOUND',
    );

    service = new PaperQuayKnowledgeService({ dataDir: fx.dataDir, isAppRunning: () => false });
    const mcpRels = service.listGraphRelations({ limit: 50 });
    assert.equal(mcpRels.relations.some((r: any) => r.id === pnRel.id), false);
    assert.equal(mcpRels.relations.some((r: any) => r.id === ppRel.id), true);

    // Deleting p2 transactionally removes ppRel from graph_custom_relations
    store.deletePaper('p2');
    const rawCount = store.getDatabase().prepare(
      'SELECT COUNT(*) AS n FROM graph_custom_relations WHERE id = ?',
    ).get(ppRel.id).n;
    assert.equal(Number(rawCount), 0, 'deleting paper must clean up graph_custom_relations rows');
  } finally {
    service?.close();
    noteStore.close();
    store.close();
    fx.cleanup();
  }
});

test('KG-07: loadGraphProjection, secret-free model key, metadata-first vector cache, and cached citation edges', async () => {
  const fx = createTempPaths('pq-b4-perf-');
  const store = createLibraryStore(fx.appPaths);
  try {
    store.savePaper(makePaper('p1', 'Aircraft Design: A Conceptual Approach', {
      doi: '10.1000/p1',
      year: '2018',
      authors: [{ id: 'a1', name: 'Daniel P. Raymer', sortOrder: 0 }],
    }));
    store.savePaper(makePaper('p2', 'Follow-up Rotorcraft Study', {
      doi: '10.1000/p2',
      year: '2023',
      authors: [{ id: 'a2', name: 'Jane Doe', sortOrder: 0 }],
    }));
    store.saveReferences('p2', [{ doi: '10.1000/p1', title: 'Aircraft Design: A Conceptual Approach', year: '2018' }]);

    // 1. Lightweight loadGraphProjection omits heavy fields
    const proj = store.loadGraphProjection();
    assert.equal(proj.papers.length, 2);
    assert.equal('abstractText' in proj.papers[0], false);
    assert.equal('attachments' in proj.papers[0], false);
    assert.equal('userNote' in proj.papers[0], false);

    // 2. Snapshot build uses loadGraphProjection without calling store.load() and uses in-memory appSettings
    let loadCalled = 0;
    let getSecretsCalled = 0;
    const wrappedStore = Object.assign(Object.create(store), {
      load() {
        loadCalled += 1;
        return store.load();
      },
      loadAllReferences: (() => {
        let refLoads = 0;
        const fn = () => {
          refLoads += 1;
          return store.loadAllReferences();
        };
        (fn as any).getCount = () => refLoads;
        return fn;
      })(),
    });
    const fakeAppSettings = {
      getPublic() {
        return {
          settings: {
            embeddingBaseUrl: 'https://api.example.com/v1',
            embeddingModel: 'text-embedding-3-large',
            embeddingDimensions: 1024,
          },
        };
      },
      getSecrets() {
        getSecretsCalled += 1;
        throw new Error('Must not decrypt secrets for graph model key');
      },
    };

    clearComputedCitationEdgesCache();
    assert.equal(
      resolveRagEmbeddingModelKey(fx.appPaths, fakeAppSettings),
      'https://api.example.com/v1::text-embedding-3-large::1024',
    );
    assert.equal(getSecretsCalled, 0);

    const snap1 = await createKnowledgeGraphSnapshot(
      { appPaths: fx.appPaths, appSettings: fakeAppSettings, store: wrappedStore },
      { includeNotes: false },
    );
    const snap2 = await createKnowledgeGraphSnapshot(
      { appPaths: fx.appPaths, appSettings: fakeAppSettings, store: wrappedStore },
      { includeNotes: false, includeTags: false },
    );
    assert.equal(loadCalled, 0, 'snapshot build must use loadGraphProjection instead of store.load()');
    assert.equal((wrappedStore.loadAllReferences as any).getCount(), 1, 'computed citation edges must be cached across builds');
    assert.ok(snap1.edges.some((e: any) => e.type === 'paper_cites_paper'));
    assert.ok(snap2.edges.some((e: any) => e.type === 'paper_cites_paper'));

    // 3. Vector geometry cache checks metadata fingerprint BEFORE decoding BLOBs
    resetDocumentGeometryCache();
    const ragDb = new DatabaseSync(':memory:');
    try {
      ragDb.exec(`
        CREATE TABLE rag_document_vectors (
          document_key TEXT NOT NULL,
          dimension INTEGER NOT NULL,
          embedding_model_key TEXT NOT NULL,
          embedding BLOB NOT NULL,
          source_types_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const vec1 = new Float32Array([1, 0, 0, 0]);
      const vec2 = new Float32Array([0.8, 0.6, 0, 0]);
      const insert = ragDb.prepare(
        'INSERT INTO rag_document_vectors VALUES (?, ?, ?, ?, ?, ?)',
      );
      insert.run('p1', 4, 'model-a', Buffer.from(vec1.buffer), '["mineru-markdown"]', 1000);
      insert.run('p2', 4, 'model-a', Buffer.from(vec2.buffer), '["mineru-markdown"]', 1000);

      buildDocumentGeometry(ragDb, { embeddingModelKey: 'model-a' });
      const statsAfterMiss = getDocumentGeometryCacheStats();
      assert.equal(statsAfterMiss.misses, 1);
      assert.equal(statsAfterMiss.blobDecodes, 2);

      buildDocumentGeometry(ragDb, { embeddingModelKey: 'model-a' });
      const statsAfterHit = getDocumentGeometryCacheStats();
      assert.equal(statsAfterHit.hits, 1);
      assert.equal(statsAfterHit.blobDecodes, 2, 'cache hit must decode 0 additional vector BLOBs');
    } finally {
      ragDb.close();
    }
  } finally {
    store.close();
    fx.cleanup();
  }
});

test('Batch 4 Note Trash & Revision IPCs are allowlisted, schema-validated, and graph-invalidating', () => {
  const newNoteIpcs = [
    'notes_list_trash',
    'notes_restore',
    'notes_purge',
    'notes_empty_trash',
    'notes_list_revisions',
    'notes_restore_revision',
  ];
  for (const cmd of newNoteIpcs) {
    assert.ok(RENDERER_ALLOWED_COMMANDS.has(cmd), `Expected ${cmd} in RENDERER_ALLOWED_COMMANDS`);
  }
  for (const mutating of ['notes_restore', 'notes_purge', 'notes_empty_trash', 'notes_restore_revision']) {
    assert.ok(GRAPH_INVALIDATING_COMMANDS.has(mutating), `Expected ${mutating} in GRAPH_INVALIDATING_COMMANDS`);
  }

  validateIpcArgs('notes_list_trash', {});
  validateIpcArgs('notes_list_trash', { limit: 100 });
  validateIpcResult('notes_list_trash', []);

  validateIpcArgs('notes_restore', { id: 'note-1' });
  validateIpcResult('notes_restore', { id: 'note-1' });

  validateIpcArgs('notes_purge', { id: 'note-1' });
  validateIpcResult('notes_purge', { purged: true });

  validateIpcArgs('notes_empty_trash', {});
  validateIpcArgs('notes_empty_trash', { olderThanDays: 30 });
  validateIpcArgs('notes_empty_trash', { olderThanDays: null });
  validateIpcResult('notes_empty_trash', { purgedCount: 2 });

  validateIpcArgs('notes_list_revisions', { noteId: 'note-1', limit: 20 });
  validateIpcResult('notes_list_revisions', []);

  validateIpcArgs('notes_restore_revision', { noteId: 'note-1', revisionId: 'rev-1', expectedUpdatedAt: 1234 });
  validateIpcArgs('notes_restore_revision', { noteId: 'note-1', revisionId: 'rev-1', expectedUpdatedAt: null });
  validateIpcResult('notes_restore_revision', { id: 'note-1' });

  assert.throws(() => validateIpcArgs('notes_restore', {}));
  assert.throws(() => validateIpcArgs('notes_restore_revision', { noteId: 'note-1' }));
});
