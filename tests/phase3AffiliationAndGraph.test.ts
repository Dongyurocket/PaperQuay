import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createLibraryMetadataCommands, mapOpenAlexWork, mapCrossrefWork, mergeMetadataResults, mergePaperAuthorAffiliations } = require('../electron/backend/libraryMetadata.cjs');
const { createKnowledgeGraphSnapshot } = require('../electron/backend/knowledgeGraphCommands.cjs');
const {
  buildAuthorAliasMap,
  findAuthorVariantCandidates,
  normalizeAuthorKey,
  normalizeInstitutionIdentity,
  normalizeRorId,
  resolveAuthorIdentity,
} = require('../src/shared/authorIdentity.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { handleMessage, parseStructuredErrorText } = require('../electron/mcp/mcpTools.cjs');
const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');

const VALID_ORCID_1 = '0000-0002-1825-0097';
const VALID_ORCID_2 = '0000-0001-5109-3700';

function createFixture(prefix: string) {
  const dataDir = mkdtempSync(path.join(tmpdir(), prefix));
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
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makePaper(overrides: Record<string, any>) {
  return {
    id: overrides.id,
    title: overrides.title || 'Untitled',
    titleZh: overrides.titleZh ?? null,
    year: overrides.year ?? '2024',
    publication: overrides.publication ?? 'Journal of Aero',
    doi: overrides.doi ?? null,
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: overrides.importedAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: overrides.sortOrder ?? 0,
    authors: overrides.authors ?? [],
    tags: overrides.tags ?? [],
    categoryIds: overrides.categoryIds ?? [],
    attachments: [],
    tier: overrides.tier ?? null,
    ragEnabled: overrides.ragEnabled ?? true,
  };
}

test('A3 Step 1: mapOpenAlexWork extracts affiliations/ROR/ORCID and mergeMetadataResults merges per-author fields', () => {
  const openAlex = mapOpenAlexWork({
    doi: 'https://doi.org/10.1000/aero-1',
    title: 'Adjoint Aerodynamic Optimization',
    publication_year: 2023,
    language: 'en',
    primary_location: { source: { display_name: 'AIAA Journal' } },
    authorships: [
      {
        author: {
          display_name: 'Juan Jose Alonso',
          orcid: `https://orcid.org/${VALID_ORCID_1}`,
        },
        institutions: [
          { display_name: 'Stanford University', ror: 'https://ror.org/00f54p054' },
        ],
        raw_affiliation_strings: ['Dept. of Aeronautics and Astronautics, Stanford Univ.'],
      },
      {
        author: { display_name: 'Jane Doe' },
        institutions: [],
        raw_affiliation_strings: ['NASA Ames Research Center'],
      },
    ],
  });

  assert.ok(openAlex);
  assert.equal(openAlex.authors.length, 2);
  assert.equal(openAlex.authorDetails.length, 2);
  assert.equal(openAlex.authorDetails[0].affiliation, 'Stanford University');
  assert.equal(openAlex.authorDetails[0].rorId, 'https://ror.org/00f54p054');
  assert.equal(openAlex.authorDetails[0].orcid, VALID_ORCID_1);
  assert.equal(openAlex.authorDetails[1].affiliation, 'NASA Ames Research Center');
  assert.equal(openAlex.language, 'en');

  // Simulate Crossref arriving FIRST with givenName/familyName but null affiliation
  const crossref = mapCrossrefWork({
    DOI: '10.1000/aero-1',
    title: ['Adjoint Aerodynamic Optimization'],
    author: [
      { given: 'Juan J.', family: 'Alonso', ORCID: `https://orcid.org/${VALID_ORCID_1}`, affiliation: [] },
      { given: 'Jane', family: 'Doe', affiliation: [] },
    ],
    issued: { 'date-parts': [[2023]] },
  });

  const mergedCrossrefFirst = mergeMetadataResults(crossref, openAlex);
  assert.ok(mergedCrossrefFirst);
  assert.equal(mergedCrossrefFirst.authorDetails[0].givenName, 'Juan J.');
  assert.equal(mergedCrossrefFirst.authorDetails[0].familyName, 'Alonso');
  assert.equal(mergedCrossrefFirst.authorDetails[0].affiliation, 'Stanford University');
  assert.equal(mergedCrossrefFirst.authorDetails[0].rorId, 'https://ror.org/00f54p054');
  assert.equal(mergedCrossrefFirst.authorDetails[1].affiliation, 'NASA Ames Research Center');

  // Verify mergePaperAuthorAffiliations fills missing affiliation/rorId without erasing existing name
  const backfill = mergePaperAuthorAffiliations(
    [
      { id: 'a1', name: 'Juan J. Alonso', givenName: 'Juan J.', familyName: 'Alonso', affiliation: null, orcid: null, sortOrder: 0 },
      { id: 'a2', name: 'Jane Doe', givenName: 'Jane', familyName: 'Doe', affiliation: null, orcid: null, sortOrder: 1 },
    ],
    openAlex.authorDetails,
  );
  assert.equal(backfill.changed, true);
  assert.equal(backfill.authors[0].affiliation, 'Stanford University');
  assert.equal(backfill.authors[0].rorId, 'https://ror.org/00f54p054');
  assert.equal(backfill.authors[0].orcid, VALID_ORCID_1);
  assert.equal(backfill.authors[1].affiliation, 'NASA Ames Research Center');
});

test('A3 Step 2: deterministic author normalization merges diacritics/order/ORCID but refuses common-surname initial auto-merge', () => {
  assert.equal(normalizeAuthorKey('José García'), normalizeAuthorKey('Jose Garcia'));
  assert.equal(normalizeAuthorKey('Alonso, Juan Jose'), normalizeAuthorKey('Juan Jose Alonso'));
  assert.notEqual(normalizeAuthorKey('J. Wang'), normalizeAuthorKey('Jun Wang'));
  assert.notEqual(normalizeAuthorKey('Juan J. Alonso'), normalizeAuthorKey('Juan Jose Alonso'));

  // ORCID strong binding merges different spellings automatically
  const idA = resolveAuthorIdentity({ name: 'J. Alonso', orcid: VALID_ORCID_1 });
  const idB = resolveAuthorIdentity({ name: 'Juan Jose Alonso', orcid: VALID_ORCID_1 });
  assert.equal(idA.key, idB.key);
  assert.equal(idA.key, `orcid:${VALID_ORCID_1}`);

  // ROR normalization & institution identity grouping
  assert.equal(normalizeRorId('00f54p054'), 'https://ror.org/00f54p054');
  const instA = normalizeInstitutionIdentity('Stanford University', 'https://ror.org/00f54p054');
  const instB = normalizeInstitutionIdentity('Dept. of Aero, Stanford Univ.', '00f54p054');
  assert.equal(instA?.key, instB?.key);

  // Common surname bare-initial guard: J. Wang vs Jun Wang with NO shared co-author/institution must NOT be flagged
  const noisy = findAuthorVariantCandidates([
    { id: 'p1', authors: [{ name: 'J. Wang' }, { name: 'Alice Brown' }] },
    { id: 'p2', authors: [{ name: 'Jun Wang' }, { name: 'Bob Green' }] },
  ]);
  assert.equal(noisy.length, 0);

  // Middle-name variant & corroborated variant ARE surfaced as candidates
  const candidates = findAuthorVariantCandidates([
    { id: 'p1', authors: [{ name: 'Juan J. Alonso', affiliation: 'Stanford University', rorId: 'https://ror.org/00f54p054' }, { name: 'Antony Jameson' }] },
    { id: 'p2', authors: [{ name: 'Juan Jose Alonso', affiliation: 'Stanford University', rorId: 'https://ror.org/00f54p054' }, { name: 'Antony Jameson' }] },
  ]);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].confidence, 'high');
  assert.equal(candidates[0].variants.length, 2);

  // Confirmed alias map resolves both variants to one canonical key
  const aliasMap = buildAuthorAliasMap([
    { aliasKey: 'juan j alonso', canonicalKey: 'juan jose alonso', canonicalName: 'Juan Jose Alonso', canonicalOrcid: null },
  ]);
  assert.equal(
    resolveAuthorIdentity({ name: 'Juan J. Alonso' }, aliasMap).key,
    resolveAuthorIdentity({ name: 'Juan Jose Alonso' }, aliasMap).key,
  );
});

test('A3 Step 2 & 3: author_aliases & ror_id persist in SQLite, connect co-authors, and power institution perspective', async () => {
  const fx = createFixture('paperquay-phase3-graph-');
  const store = createLibraryStore(fx.appPaths);
  try {
    const p1 = makePaper({
      id: 'paper_1',
      title: 'Rotorcraft Adjoint Shape Optimization',
      doi: '10.1000/r1',
      year: '2022',
      authors: [
        { id: 'a1', name: 'Juan J. Alonso', affiliation: 'Stanford University', rorId: 'https://ror.org/00f54p054', orcid: null, sortOrder: 0 },
        { id: 'a2', name: 'Jane Doe', affiliation: 'NASA Ames Research Center', rorId: 'https://ror.org/02acart68', orcid: null, sortOrder: 1 },
      ],
      tags: [{ id: 't1', name: '组:Alonso课题组', color: null }],
    });
    const p2 = makePaper({
      id: 'paper_2',
      title: 'Coupled Aero-Acoustic eVTOL Design',
      doi: '10.1000/r2',
      year: '2024',
      authors: [
        { id: 'a3', name: 'Juan Jose Alonso', affiliation: 'Dept. of Aero, Stanford Univ.', rorId: 'https://ror.org/00f54p054', orcid: null, sortOrder: 0 },
        { id: 'a4', name: 'Mark Smith', affiliation: 'Georgia Institute of Technology', rorId: 'https://ror.org/01zkghx44', orcid: null, sortOrder: 1 },
      ],
      tags: [{ id: 't2', name: '组:Alonso课题组', color: null }],
    });
    store.savePaper(p1);
    store.savePaper(p2);
    store.saveReferences('paper_2', [
      { id: 'ref:paper_2:1', paperId: 'paper_2', seq: 1, doi: '10.1000/r1', title: p1.title, authors: 'Alonso', year: '2022' },
    ]);

    // Verify rorId persisted and round-trips
    const reloaded = store.getPaper('paper_1');
    assert.equal(reloaded.authors[0].rorId, 'https://ror.org/00f54p054');

    // Before confirming alias, co-author edge does NOT link Juan J. Alonso & Juan Jose Alonso
    const beforeCoAuthor = await createKnowledgeGraphSnapshot({ appPaths: fx.appPaths, store }, {
      includeCoAuthors: true,
      includeReferences: false,
      includeNotes: false,
      includeTags: false,
      includeCategories: false,
      includeEmbeddingEdges: false,
    });
    assert.equal(beforeCoAuthor.edges.filter((e: any) => e.type === 'co_author').length, 0);

    // Confirm alias via metadata commands
    const metaCommands = createLibraryMetadataCommands({ store, httpLimits: {}, graphSnapshotCache: null });
    const candidates = metaCommands.library_find_author_variant_candidates({ limit: 10 });
    assert.equal(candidates.length, 1);
    const savedAlias = metaCommands.library_upsert_author_alias({
      request: {
        aliasKey: 'juan j alonso',
        canonicalKey: 'juan jose alonso',
        canonicalName: 'Juan Jose Alonso',
        canonicalOrcid: VALID_ORCID_2,
      },
    });
    assert.equal(savedAlias.aliasKey, 'juan j alonso');
    assert.equal(metaCommands.library_list_author_aliases().length, 1);

    // After confirming alias, co-author edge connects paper_1 & paper_2
    const afterCoAuthor = await createKnowledgeGraphSnapshot({ appPaths: fx.appPaths, store }, {
      includeCoAuthors: true,
      includeReferences: false,
      includeNotes: false,
      includeTags: false,
      includeCategories: false,
      includeEmbeddingEdges: false,
    });
    assert.equal(afterCoAuthor.edges.filter((e: any) => e.type === 'co_author').length, 1);

    // Institution perspective merges Stanford variants by ROR, shows group tag node, cross-institution co-authorship, and cross-institution citation
    const instSnapshot = await createKnowledgeGraphSnapshot({ appPaths: fx.appPaths, store }, {
      perspective: 'institution',
    });
    const instNodes = instSnapshot.nodes.filter((n: any) => n.type === 'institution');
    assert.ok(instNodes.some((n: any) => n.rorId === 'https://ror.org/00f54p054' && n.paperCount === 2));
    assert.ok(instNodes.some((n: any) => n.institutionKind === 'group' && n.label === 'Alonso课题组'));
    assert.ok(instSnapshot.edges.some((e: any) => e.type === 'co_author_institution'));
    assert.ok(instSnapshot.edges.some((e: any) => e.type === 'cites_institution'));
    assert.equal(instSnapshot.metadata.institutionCoverage.papersWithRor, 2);
    assert.equal(instSnapshot.metadata.institutionCoverage.papersWithGroupTag, 2);
  } finally {
    store.close();
    fx.cleanup();
  }
});

test('B4 MCP: get_library_graph_summary, list_graph_relations, manage_graph_relation, and get_paper_graph_neighbors alias parity', async () => {
  const fx = createFixture('paperquay-phase3-mcp-');
  const store = createLibraryStore(fx.appPaths);
  const noteStore = createNoteStore(fx.appPaths);
  let service: any = null;
  try {
    store.savePaper(makePaper({
      id: 'paper_hub',
      title: 'Foundational Rotor Aeroacoustics',
      doi: '10.1000/hub',
      year: '2020',
      tier: 'T1',
      authors: [{ id: 'a1', name: 'Juan J. Alonso', affiliation: 'Stanford University', rorId: 'https://ror.org/00f54p054', orcid: null, sortOrder: 0 }],
      tags: [{ id: 't1', name: '气动声学', color: null }, { id: 't2', name: 'eVTOL', color: null }],
    }));
    store.savePaper(makePaper({
      id: 'paper_child',
      title: 'Follow-up Rotor Acoustic Study',
      doi: '10.1000/child',
      year: '2024',
      tier: 'T2',
      authors: [
        { id: 'a2', name: 'Juan Jose Alonso', affiliation: 'Stanford University', rorId: 'https://ror.org/00f54p054', orcid: null, sortOrder: 0 },
        { id: 'a3', name: 'Claire Wu', affiliation: 'MIT', rorId: 'https://ror.org/042nb2s44', orcid: null, sortOrder: 1 },
      ],
      tags: [{ id: 't1', name: '气动声学', color: null }, { id: 't2', name: 'eVTOL', color: null }],
    }));
    store.savePaper(makePaper({
      id: 'paper_iso',
      title: 'Isolated Unrelated Monograph',
      year: '2018',
      tier: 'archive',
      ragEnabled: false,
      authors: [{ id: 'a4', name: 'Solo Author', affiliation: null, orcid: null, sortOrder: 0 }],
    }));
    store.setPapersRagEnabled(['paper_iso'], false);
    store.saveReferences('paper_child', [
      { id: 'ref:paper_child:1', paperId: 'paper_child', seq: 1, doi: '10.1000/hub', title: 'Foundational Rotor Aeroacoustics', authors: 'Alonso', year: '2020' },
    ]);
    const note = noteStore.createNote({
      paperId: 'paper_hub',
      type: 'standalone',
      pageKind: 'paper-card',
      title: 'Hub Reading Card',
      content: 'Core insight',
    });
    store.close();
    noteStore.close();

    let appRunning = false;
    service = new PaperQuayKnowledgeService({
      dataDir: fx.dataDir,
      isAppRunning: () => appRunning,
    });

    // 1. get_library_graph_summary
    const summary = service.getLibraryGraphSummary({ topN: 10, includeCommunities: true });
    assert.equal(summary.overview.totalPapers, 3);
    assert.equal(summary.overview.ragEnabledPapers, 2);
    assert.equal(summary.overview.ragExcludedPapers, 1);
    assert.equal(summary.overview.internalCitationEdges, 1);
    assert.equal(summary.citationHubs.topCited[0].paperId, 'paper_hub');
    assert.equal(summary.citationHubs.topCited[0].citedByCount, 1);
    assert.equal(summary.authorVariants.length, 1);
    assert.equal(summary.tagCooccurrence[0].count, 2);
    assert.ok(summary.institutions.topInstitutions.some((i: any) => i.rorId === 'https://ror.org/00f54p054'));
    assert.equal(summary.institutions.crossInstitutionCoAuthorships.length, 1);
    assert.equal(summary.isolatedPapers.count, 1);
    assert.equal(summary.isolatedPapers.papers[0].paperId, 'paper_iso');

    // 2. manage_graph_relation create + batch_create + node existence check
    await assert.rejects(
      () => service.manageGraphRelation({
        action: 'create',
        source: 'paper_child',
        target: 'paper:nonexistent',
        label: '方法继承',
      }),
      (err: any) => err?.code === 'NODE_NOT_FOUND',
    );

    const created = await service.manageGraphRelation({
      action: 'create',
      source: 'paper_child',
      target: 'paper:paper_hub',
      label: '方法继承',
      description: '沿用伴随优化框架',
      weight: 0.85,
    });
    assert.equal(created.relation.source, 'paper:paper_child');
    assert.equal(created.relation.target, 'paper:paper_hub');
    assert.equal(created.relation.label, '方法继承');

    // Verify external-write 'graph' marker was recorded
    const extState = readExternalWriteMarker(fx.dataDir);
    assert.ok((extState?.state?.graph?.revision ?? 0) >= 1, 'manage_graph_relation must record external graph write marker');

    // batch_create supports paper->note edges too
    const batch = await service.manageGraphRelation({
      action: 'batch_create',
      relations: [
        { source: 'paper:paper_hub', target: `note:${note.id}`, label: '精读卡', weight: 0.7 },
      ],
    });
    assert.equal(batch.total, 1);

    // 3. list_graph_relations
    const listed = service.listGraphRelations({ nodeId: 'paper_hub' });
    assert.equal(listed.total, 2);

    // 4. Optimistic lock enforcement while app is running -> GRAPH_RELATION_CONFLICT
    appRunning = true;
    const responses: any[] = [];
    await handleMessage({
      service,
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'manage_graph_relation',
          arguments: {
            action: 'update',
            relationId: created.relation.id,
            label: '新标签',
            expectedUpdatedAt: 1,
            allowWhileAppRunning: true,
          },
        },
      },
      sendResult: (_id: unknown, res: any) => responses.push(res),
      sendError: () => {},
    });
    assert.equal(responses[0].isError, true);
    const errEnv = parseStructuredErrorText(responses[0].content[0].text);
    assert.equal(errEnv.errorCode, 'GRAPH_RELATION_CONFLICT');
    assert.equal(errEnv.retryable, true);

    // Matching expectedUpdatedAt succeeds
    const updated = await service.manageGraphRelation({
      action: 'update',
      relationId: created.relation.id,
      label: '理论奠基',
      expectedUpdatedAt: created.relation.updatedAt,
      allowWhileAppRunning: true,
    });
    assert.equal(updated.relation.label, '理论奠基');

    // Delete with refreshed expectedUpdatedAt succeeds
    const deleted = await service.manageGraphRelation({
      action: 'delete',
      relationId: created.relation.id,
      expectedUpdatedAt: updated.relation.updatedAt,
      allowWhileAppRunning: true,
    });
    assert.equal(deleted.deleted, true);

    // 5. Confirm author alias connects get_paper_graph_neighbors coAuthors
    const reopenStore = createLibraryStore(fx.appPaths);
    reopenStore.upsertAuthorAlias({
      aliasKey: 'juan j alonso',
      canonicalKey: 'juan jose alonso',
      canonicalName: 'Juan Jose Alonso',
    });
    reopenStore.close();

    const neighbors = service.getPaperGraphNeighbors({ paperId: 'paper_hub', includeSemantic: false });
    assert.equal(neighbors.coAuthors.length, 1);
    assert.equal(neighbors.coAuthors[0].paperId, 'paper_child');
  } finally {
    service?.close();
    fx.cleanup();
  }
});
