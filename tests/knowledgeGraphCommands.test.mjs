import test from 'node:test';
import assert from 'node:assert/strict';
import { exerciseRelationWriters } from './support/graphRelationConcurrency.mjs';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  buildLocalPaperReferenceIndex,
  createKnowledgeGraphSnapshot,
  createKnowledgeGraphCommands,
  extractDoiFromText,
  findReferencedPaper,
  normalizeDoi,
} from '../electron/backend/knowledgeGraphCommands.cjs';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const { writeJsonSync } = require('../electron/backend/utils.cjs');
const {
  wrapGraphInvalidatingCommands,
} = require('../electron/backend/graphSnapshotCache.cjs');
const {
  buildEmbeddingModelKey,
} = require('../src/shared/embeddingConfig.cjs');
const {
  detectGraphCommunities,
} = require('../src/shared/graphCommunities.cjs');

function createContext(overrides = {}) {
  return {
    appPaths: {
      dataDir: overrides.dataDir ?? '',
    },
    store: {
      load() {
        return {
          papers: [
            {
              id: 'paper-1',
              title: 'Retrieval-Augmented Paper Reading',
              authors: [{ name: 'Smith J' }, { name: 'Chen L' }],
              year: '2025',
              publication: 'PaperQuay Journal',
              readingProgress: 0.5,
              tags: [{ name: 'RAG' }],
              categoryIds: ['cat-1'],
              references: [
                {
                  title: 'Semantic Literature Graphs',
                  doi: '10.1234/graph.1',
                },
                '[2] External Graph Mining Reference. doi:10.9999/external.1',
              ],
            },
            {
              id: 'paper-2',
              title: 'Semantic Literature Graphs',
              doi: '10.1234/graph.1',
              authors: [{ name: 'Wang K' }],
              year: '2024',
              publication: 'Knowledge Systems',
              readingProgress: 0,
              tags: [{ name: 'Graph' }],
              categoryIds: ['cat-1'],
            },
          ],
          categories: [
            {
              id: 'cat-1',
              name: 'Reading Systems',
              paperCount: 2,
              isSystem: false,
            },
          ],
        };
      },
      loadAllReferences() {
        return overrides.paperReferences ?? [];
      },
    },
    noteStore: {
      listNotes() {
        return [
          {
            id: 'note-1',
            title: 'RAG reading note',
            contentText: 'Connects paper parsing, RAG retrieval, and inline notes.',
            tags: ['RAG'],
            linkedPaperId: 'native-library:paper-1',
            linkedPaperIds: ['native-library:paper-2'],
            linkedNoteIds: ['note-2'],
            anchors: [{ paperId: 'native-library:paper-1' }],
            isPinned: true,
          },
          {
            id: 'note-2',
            title: 'Graph note',
            contentText: 'Graph view helps inspect related papers.',
            tags: ['Graph'],
            linkedPaperIds: [],
            linkedNoteIds: [],
            anchors: [],
          },
        ];
      },
    },
    ragStore: {
      available: true,
      listDocumentSimilarities() {
        return [
          {
            sourceDocumentKey: 'native-library:paper-1',
            targetDocumentKey: 'native-library:paper-2',
            similarity: 0.91,
            sourceTypes: ['mineru'],
          },
        ];
      },
    },
  };
}

test('knowledge graph snapshot includes library, note, tag, category, and embedding edges', async () => {
  const snapshot = await createKnowledgeGraphSnapshot(createContext(), {
    embeddingStrategy: 'mutual-knn',
    embeddingK: 10,
  });
  const nodeIds = new Set(snapshot.nodes.map((node) => node.id));
  const edgeTypes = new Set(snapshot.edges.map((edge) => edge.type));

  assert.ok(nodeIds.has('paper:paper-1'));
  assert.ok(nodeIds.has('paper:paper-2'));
  assert.ok(nodeIds.has('note:note-1'));
  assert.ok(nodeIds.has('tag:rag'));
  assert.ok(nodeIds.has('category:cat-1'));
  assert.ok(edgeTypes.has('note_paper'));
  assert.ok(edgeTypes.has('note_link'));
  assert.ok(edgeTypes.has('paper_tag'));
  assert.ok(edgeTypes.has('note_tag'));
  assert.ok(edgeTypes.has('paper_category'));
  assert.ok(edgeTypes.has('related_by_embedding'));
  assert.ok(edgeTypes.has('paper_cites_paper'));
  assert.ok(!edgeTypes.has('paper_reference'));

  const semanticEdge = snapshot.edges.find((edge) => edge.type === 'related_by_embedding');
  assert.equal(semanticEdge?.source, 'paper:paper-1');
  assert.equal(semanticEdge?.target, 'paper:paper-2');
  assert.equal(semanticEdge?.weight, 0.91);

  const paperNode = snapshot.nodes.find((node) => node.id === 'paper:paper-1');
  assert.equal(typeof paperNode?.degree, 'number');
  assert.ok(paperNode.degree >= 1);
  assert.equal(typeof paperNode?.color, 'string');
  assert.ok(snapshot.metadata?.graphQuality);
  assert.equal(snapshot.metadata.graphQuality.semanticCoverage.total, 2);
  assert.equal(snapshot.metadata.graphQuality.geometryVersion, 'abtt-adaptive-mutual-knn-v2');
});

test('knowledge graph builds citation edges from cached paper references', async () => {
  const snapshot = await createKnowledgeGraphSnapshot(createContext({
    paperReferences: [
      {
        id: 'ref:paper-2:1',
        paperId: 'paper-2',
        seq: 1,
        doi: '10.1234/graph.1',
        title: 'Retrieval-Augmented Paper Reading',
        authors: 'Smith J',
        year: '2025',
        journal: 'PaperQuay Journal',
        pages: '1-10',
        unstructured: '',
        fetchedAt: Date.now(),
      },
      {
        id: 'ref:paper-2:2',
        paperId: 'paper-2',
        seq: 2,
        doi: '10.7777/external.2',
        title: 'External Cached Reference',
        unstructured: 'External Cached Reference. doi:10.7777/external.2',
        fetchedAt: Date.now(),
      },
    ],
  }), {
    includeReferences: true,
  });

  const citeEdge = snapshot.edges.find((edge) =>
    edge.type === 'paper_cites_paper' &&
    edge.source === 'paper:paper-2' &&
    edge.target === 'paper:paper-1',
  );
  const externalNode = snapshot.nodes.find((node) =>
    node.type === 'reference' &&
    node.label === 'External Cached Reference',
  );
  const externalReferenceEdge = snapshot.edges.find((edge) => edge.type === 'paper_reference');

  assert.ok(citeEdge);
  assert.equal(externalNode, undefined);
  assert.equal(externalReferenceEdge, undefined);
});

test('retired AI relations are backed up, removed once, and manual relations survive', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-'));

  try {
    const relationPath = path.join(dir, 'paperquay-knowledge-graph-relations.json');
    await writeFile(
      relationPath,
      JSON.stringify({
        version: 1,
        relations: [
          {
            id: 'rel-1',
            source: 'paper:paper-1',
            target: 'note:note-1',
            type: 'custom_relation',
            label: 'explains',
            description: 'The note explains the paper.',
          },
          {
            id: 'rel-2',
            source: 'note:note-1',
            target: 'paper:paper-2',
            type: 'ai_suggested',
            label: 'contrasts_with',
            confidence: 0.82,
          },
        ],
      }),
      'utf8',
    );

    const snapshot = await createKnowledgeGraphSnapshot(createContext({ dataDir: dir }));
    assert.equal(snapshot.edges.some((edge) => edge.id === 'rel-1'), true);
    assert.equal(snapshot.edges.some((edge) => edge.id === 'rel-2'), false);

    const persisted = JSON.parse(await readFile(relationPath, 'utf8'));
    assert.deepEqual(persisted.relations.map((relation) => relation.id), ['rel-1']);
    const backups = (await readdir(dir)).filter((name) => name.includes('ai-suggested-backup-'));
    assert.equal(backups.length, 1);
    const backup = JSON.parse(await readFile(path.join(dir, backups[0]), 'utf8'));
    assert.equal(backup.relations.some((relation) => relation.id === 'rel-2'), true);

    // Second load: no new backup and manual relation untouched.
    await createKnowledgeGraphSnapshot(createContext({ dataDir: dir }));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes('ai-suggested-backup-')).length,
      1,
    );

    const hidden = await createKnowledgeGraphSnapshot(createContext({ dataDir: dir }), { includeCustomRelations: false });
    assert.equal(hidden.edges.some((edge) => edge.id === 'rel-1'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('manual relations can be updated without changing endpoints and reject invalid fields', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-'));
  try {
    const commands = createKnowledgeGraphCommands(createContext({ dataDir: dir }));
    const relation = commands.knowledge_graph_create_relation({ request: {
      source: 'paper:paper-1', target: 'note:note-1', label: 'explains',
    } });
    assert.throws(
      () => commands.knowledge_graph_create_relation({ request: {
        source: 'paper:paper-1', target: 'note:note-1', label: 'duplicate',
      } }),
      /already exists/,
    );

    const updated = commands.knowledge_graph_update_relation({
      relationId: relation.id,
      request: { label: 'explains better', description: 'New description', weight: 0.7 },
    });
    assert.equal(updated.source, relation.source);
    assert.equal(updated.target, relation.target);
    assert.equal(updated.label, 'explains better');
    assert.equal(updated.weight, 0.7);
    assert.ok(updated.updatedAt > relation.updatedAt);

    assert.throws(
      () => commands.knowledge_graph_update_relation({ relationId: relation.id, request: { label: 'x'.repeat(81) } }),
      /at most 80/,
    );
    assert.throws(
      () => commands.knowledge_graph_update_relation({ relationId: relation.id, request: { description: 'x'.repeat(2001) } }),
      /at most 2000/,
    );
    assert.throws(
      () => commands.knowledge_graph_update_relation({ relationId: 'missing', request: { label: 'x' } }),
      /does not exist/,
    );

    const reloaded = commands.knowledge_graph_list_relations().find((item) => item.id === relation.id);
    assert.equal(reloaded.label, 'explains better');
    assert.equal(reloaded.description, 'New description');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('knowledge graph permits manual relations but cannot generate or create AI relations', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-'));
  try {
    const commands = createKnowledgeGraphCommands(createContext({ dataDir: dir }));
    assert.equal(commands.knowledge_graph_suggest_relations, undefined);
    assert.throws(() => commands.knowledge_graph_create_relation({ request: {
      source: 'paper:paper-1', target: 'note:note-1', type: 'ai_suggested',
    } }), /Invalid graph relation type/);
    const relation = commands.knowledge_graph_create_relation({ request: {
      source: 'paper:paper-1', target: 'note:note-1', label: 'explains',
    } });
    assert.equal(relation.type, 'custom_relation');
    assert.deepEqual(commands.knowledge_graph_delete_relation({ relationId: relation.id }), { deleted: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('knowledge graph local mode keeps only nodes within the requested depth', async () => {
  const snapshot = await createKnowledgeGraphSnapshot(createContext(), {
    localNodeId: 'paper:paper-1',
    localDepth: 1,
  });
  const nodeIds = new Set(snapshot.nodes.map((node) => node.id));

  assert.ok(nodeIds.has('paper:paper-1'));
  assert.ok(nodeIds.has('note:note-1'));
  assert.ok(nodeIds.has('tag:rag'));
  assert.ok(nodeIds.has('category:cat-1'));
  assert.equal(nodeIds.has('note:note-2'), false);
});

const RELATION_FILE = 'paperquay-knowledge-graph-relations.json';

test('corrupted relation store is backed up and reported instead of treated as empty', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-corrupt-'));
  try {
    const relationPath = path.join(dir, RELATION_FILE);
    const raw = '{"version":1,"relations":[{"id":"broken"';
    await writeFile(relationPath, raw, 'utf8');
    const commands = createKnowledgeGraphCommands(createContext({ dataDir: dir }));

    await assert.rejects(
      async () => commands.knowledge_graph_list_relations(),
      (error) => {
        assert.ok(error instanceof Error && 'code' in error);
        assert.equal(error.code, 'GRAPH_RELATION_STORE_CORRUPT');
        assert.match(error.message, /corrupt/i);
        assert.match(error.message, /corrupt\.json/);
        return true;
      },
    );
    assert.equal(await readFile(relationPath, 'utf8'), raw, 'the damaged file must not be rewritten');
    const backupPath = path.join(dir, `${RELATION_FILE}.corrupt.json`);
    assert.equal(await readFile(backupPath, 'utf8'), raw);

    // Writes must refuse to start from the damaged file, and repeated reads must
    // reuse the existing evidence backup instead of stacking new ones.
    assert.throws(
      () => commands.knowledge_graph_create_relation({ request: {
        source: 'paper:paper-1', target: 'note:note-1', label: 'explains',
      } }),
      /corrupt/i,
    );
    assert.equal(await readFile(relationPath, 'utf8'), raw);
    assert.equal(await readFile(backupPath, 'utf8'), raw);
    const backups = (await readdir(dir)).filter((name) => name.includes('.corrupt'));
    assert.deepEqual(backups, [`${RELATION_FILE}.corrupt.json`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed atomic writes keep the previous relation store and leave no temp files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-atomic-'));
  try {
    const relationPath = path.join(dir, RELATION_FILE);
    const previous = JSON.stringify({ version: 1, relations: [{ id: 'keep-me' }] });
    await writeFile(relationPath, previous, 'utf8');
    const originalRename = fs.renameSync;
    fs.renameSync = () => { throw new Error('mock rename failure'); };
    try {
      assert.throws(
        () => writeJsonSync(relationPath, { version: 1, relations: [{ id: 'must-not-land' }] }),
        /mock rename failure/,
      );
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(await readFile(relationPath, 'utf8'), previous);
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.tmp')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function graphFixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-concurrent-'));
  return path.join(dir, RELATION_FILE);
}

test('concurrent relation writes stay atomic and readable', async t => {
  await exerciseRelationWriters(t.name, await graphFixture());
});

for (const [scenario, stage, code] of [
  ['startup', 'writer-start', 'ENOENT'],
  ['nonzero', 'writer-exit', 'ENOENT'],
  ['timeout', 'timeout', 'ETIMEDOUT'],
  ['disappeared', 'read', 'ENOENT'],
  ['open reports missing with file present', 'read', 'ENOENT'],
  ['read failure', 'read', 'EPERM'],
  ['invalid JSON and cleanup failure', 'parse', undefined],
]) {
  test(`graph writer fault: ${scenario}`, async t => {
    const file = await graphFixture();
    const events = [];
    const options = {
      modes: { a: 'stall', b: 'keep-writing' },
      observe: (name, details) => events.push({ name, ...details }),
    };
    if (scenario === 'startup') options.modes.a = 'missing-executable';
    if (scenario === 'nonzero') options.modes.a = 'fail-after-peer-write';
    if (scenario === 'timeout') options.timeoutMs = 400;
    if (stage === 'read') {
      options.modes = { a: 'stall', b: 'stall' };
      await writeFile(file, JSON.stringify({ version: 1, relations: [{ id: 'a-0', blob: 'a'.repeat(48000) }] }));
      let published = false;
      options.read = async target => {
        if (published) {
          if (scenario === 'disappeared') {
            await rm(target);
            return readFile(target, 'utf8');
          }
          throw Object.assign(new Error(scenario), { code, syscall: 'open', path: target });
        }
        const text = await readFile(target, 'utf8');
        published = true;
        return text;
      };
    }
    if (stage === 'parse') {
      options.read = async () => '{';
      options.remove = async (dir, settings) => {
        assert.equal(settings.maxRetries, 5);
        assert.equal(settings.retryDelay, 50);
        throw Object.assign(new Error('injected cleanup failure'), { syscall: 'rmdir', path: dir });
      };
      t.after(() => rm(path.dirname(file), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    }

    await assert.rejects(exerciseRelationWriters(t.name, file, options), error => {
      assert.ok(error instanceof AggregateError);
      const [first] = error.errors;
      assert.equal(first.context.stage, stage);
      assert.equal(first.context.code, code);
      assert.ok(first.context.stack);
      if (stage.startsWith('writer')) assert.equal(first.context.writer, 'a');
      if (scenario === 'nonzero') {
        assert.equal(first.context.syscall, 'rename');
        assert.equal(first.context.dest, file);
        assert.equal(first.context.exitCode, 1);
        assert.match(first.context.stderr, /ENOENT/);
      }
      if (stage === 'read') {
        assert.equal(first.context.published, true);
        assert.equal(first.context.reads, 1);
        assert.deepEqual(first.context.writers.map(w => w.writer).sort(), ['a', 'b']);
        const { fileState, directory } = first.context.observation;
        if (scenario === 'disappeared') {
          assert.equal(fileState.code, 'ENOENT');
          assert.deepEqual(directory.entries, []);
        } else {
          assert.ok(fileState.complete && fileState.bytes >= 48000);
          assert.deepEqual(directory.entries, [path.basename(file)]);
        }
      }
      if (stage === 'parse') {
        assert.equal(first.context.snapshotText, '{');
        assert.deepEqual(error.errors.map(e => e.context.stage), ['parse', 'cleanup']);
      }
      return true;
    });
    const closed = events.filter(e => e.name === 'graph-writer-close');
    assert.deepEqual(closed.map(e => e.writer).sort(), ['a', 'b']);
    assert.ok(events.some(e => e.name === 'graph-reader-end'));
    if (scenario === 'nonzero') {
      const firstError = events.findIndex(e => e.name === 'graph-error');
      assert.ok(events.findIndex(e => e.name === 'graph-writer-close' && e.writer === 'b') > firstError);
    }
    if (stage === 'parse') {
      assert.equal(events.at(-1).stage, 'cleanup');
    } else {
      assert.equal(events.at(-1).name, 'graph-cleanup');
      assert.equal(fs.existsSync(path.dirname(file)), false);
    }
  });
}

test('snapshot cache returns the same revision until explicitly invalidated', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-cache-'));
  try {
    const context = createContext();
    context.appPaths.dataDir = dir;
    const commands = createKnowledgeGraphCommands(context);

    const first = await commands.knowledge_graph_get({ request: { includeTags: false } });
    const second = await commands.knowledge_graph_get({ request: { includeTags: false } });
    assert.equal(second, first, 'identical request and revision must hit the cache');

    const stats = commands.knowledge_graph_cache_stats();
    assert.equal(stats.hits, 1);
    assert.equal(stats.misses, 1);

    commands.knowledge_graph_invalidate_cache();
    const third = await commands.knowledge_graph_get({ request: { includeTags: false } });
    assert.notEqual(third, first, 'invalidation must force a rebuild');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paper nodes carry tags, category names, reading progress and RAG status', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-fields-'));
  try {
    const context = createContext();
    context.appPaths.dataDir = dir;
    const { MINERU_RAG_EXTRACTOR_VERSION } = require('../src/shared/ragIndexVersions.cjs');
    context.ragStore.listIndexStatuses = () => [{
      documentKey: 'paper-1',
      sourceType: 'mineru-markdown',
      status: 'ready',
      embeddingModelKey: 'embedding-a',
      extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
    }];
    const snapshot = await createKnowledgeGraphSnapshot(context, {});
    const paper = snapshot.nodes.find((node) => node.id === 'paper:paper-1');
    assert.ok(paper);
    assert.deepEqual(paper.tags, ['RAG']);
    assert.deepEqual(paper.categoryNames, ['Reading Systems']);
    assert.equal(paper.primaryCategoryId, 'cat-1');
    assert.equal(paper.readingProgress, 0.5);
    assert.equal(paper.ragStatus, 'ready');
    assert.ok(Number.isFinite(paper.degree));
    assert.ok(snapshot.metadata.graphQuality.annotationEdgesExcluded);
    assert.ok(snapshot.metadata.graphQuality.contentNodeCount <= snapshot.nodes.length);
    const semantic = snapshot.edges.find((edge) => edge.type === 'related_by_embedding');
    assert.ok(semantic);
    assert.ok(Number.isFinite(semantic.similarity));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('8 backend bug fixes: doi, legacy oversized relation, listAllNotes, tags/orphan guard, self-loop, canonical key, strict modelKey coverage', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperquay-graph-bugs-'));
  try {
    // 1. Oversized legacy custom relation truncates with warn instead of throwing, while create still throws
    const longLabel = 'L'.repeat(120);
    const longDesc = 'D'.repeat(2300);
    writeJsonSync(path.join(dir, 'paperquay-knowledge-graph-relations.json'), {
      version: 1,
      relations: [{
        id: 'rel-legacy-long',
        source: 'paper:p1',
        target: 'paper:p2',
        type: 'custom_relation',
        label: longLabel,
        description: longDesc,
        weight: 0.7,
      }],
    });

    fs.mkdirSync(path.join(dir, '.settings'), { recursive: true });
    const configPath = path.join(dir, '.settings', 'paperquay.config.json');
    writeJsonSync(configPath, {
      settings: {
        embeddingBaseUrl: 'https://api.example/v1',
        embeddingModel: 'embed-v2',
        embeddingDimensions: 4,
      },
    });
    const activeModelKey = buildEmbeddingModelKey({
      baseUrl: 'https://api.example/v1',
      model: 'embed-v2',
      dimensions: 4,
    });

    let listAllCalled = false;
    let listNotesCalled = false;
    const context = {
      appPaths: { dataDir: dir, configPath },
      store: {
        load() {
          return {
            papers: [
              {
                id: 'p1',
                title: 'Alpha Study',
                doi: '10.1000/alpha(05)1',
                year: '2025',
                tags: ['PlainStringTag', { name: 'ObjectTag' }],
                categoryIds: ['c1'],
              },
              {
                id: 'p2',
                title: 'Beta Study',
                doi: '10.1000/beta.2',
                year: '2024',
                tags: ['PlainStringTag'],
                categoryIds: ['c1'],
              },
            ],
            categories: [{ id: 'c1', name: 'Core', paperCount: 2, isSystem: false }],
          };
        },
        loadAllReferences() { return []; },
      },
      noteStore: {
        listAllNotes() {
          listAllCalled = true;
          return [
            {
              id: 'n1',
              title: 'Note One',
              contentText: 'Notes on Alpha',
              tags: ['NoteOnlyTag'],
              linkedPaperId: 'p1',
              linkedPaperIds: ['p2'],
              linkedNoteIds: ['n1', 'n-missing'], // self-loop + broken link
              updatedAt: Date.now() - 40 * 24 * 60 * 60 * 1000, // stale
            },
          ];
        },
        listNotes() {
          listNotesCalled = true;
          return [];
        },
      },
      ragStore: {
        listIndexStatuses() {
          return [
            // p1 has active model, plus duplicate prefixed key that must normalize cleanly
            { documentKey: 'p1', sourceType: 'mineru-markdown', status: 'ready', embeddingModelKey: activeModelKey },
            { documentKey: 'native-library:p1', sourceType: 'pdf-text', status: 'ready', embeddingModelKey: activeModelKey },
            // p2 is indexed only under an old model -> must NOT count toward semanticCoverage.indexed
            { documentKey: 'p2', sourceType: 'mineru-markdown', status: 'ready', embeddingModelKey: 'stale-model-v1' },
          ];
        },
        listDocumentSimilarities({ embeddingModelKey }) {
          assert.equal(embeddingModelKey, activeModelKey);
          return [
            { sourceDocumentKey: 'p1', targetDocumentKey: 'native-library:p1', similarity: 0.99, rankWeight: 1 },
            { sourceDocumentKey: 'p1', targetDocumentKey: 'p2', similarity: 0.88, rankWeight: 0.9 },
          ];
        },
      },
    };

    const commands = createKnowledgeGraphCommands(context);
    const listedRelations = commands.knowledge_graph_list_relations();
    assert.equal(listedRelations.length, 1);
    assert.equal(listedRelations[0].label.length, 80);
    assert.equal(listedRelations[0].description.length, 2000);
    assert.throws(
      () => commands.knowledge_graph_create_relation({
        request: { source: 'paper:p1', target: 'paper:p2', label: longLabel },
      }),
      /at most 80/,
    );

    const snapshot = await createKnowledgeGraphSnapshot(context, { includeCustomRelations: true });
    assert.equal(listAllCalled, true);
    assert.equal(listNotesCalled, false);

    const p1Node = snapshot.nodes.find((node) => node.id === 'paper:p1');
    assert.equal(p1Node?.doi, '10.1000/alpha(05)1');
    assert.deepEqual(p1Node?.tags, ['PlainStringTag', 'ObjectTag']);
    // No self-loop on semantic or note_link edges
    assert.ok(!snapshot.edges.some((edge) => edge.source === edge.target));
    // Strict active embeddingModelKey semantic coverage (only p1, not p2's stale model)
    assert.equal(snapshot.metadata.graphQuality.semanticCoverage.indexed, 1);
    // Semantic edge carries explainability
    const semEdge = snapshot.edges.find((edge) => edge.type === 'related_by_embedding');
    assert.ok(semEdge?.explanation);
    assert.deepEqual(semEdge.explanation.sharedTags, ['PlainStringTag']);
    assert.deepEqual(semEdge.explanation.sharedCategories, ['Core']);
    // Note health surfaced in snapshot
    const n1Node = snapshot.nodes.find((node) => node.id === 'note:n1');
    assert.ok(n1Node?.healthIssues?.includes('broken-link'));
    assert.ok(n1Node?.healthIssues?.includes('stale'));
    assert.ok(snapshot.metadata.noteHealth);
    assert.equal(snapshot.metadata.noteHealth['broken-link'], 1);

    // Search by DOI must match paper:p1
    const doiSearch = await createKnowledgeGraphSnapshot(context, { search: 'alpha(05)' });
    assert.ok(doiSearch.nodes.some((node) => node.id === 'paper:p1'));

    // includePapers: false must not emit orphan paper tags (only note tags)
    const noteOnly = await createKnowledgeGraphSnapshot(context, { includePapers: false, includeTags: true });
    const noteOnlyTagLabels = noteOnly.nodes.filter((node) => node.type === 'tag').map((node) => node.label);
    assert.ok(noteOnlyTagLabels.includes('#NoteOnlyTag'));
    assert.ok(!noteOnlyTagLabels.includes('#PlainStringTag'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('citation matching: 150+ refs past 48, complex DOI/URL handling, survey/year guard, and inverted-index performance', async () => {
  // Complex DOI preservation and non-DOI URL tolerance
  assert.equal(normalizeDoi('https://doi.org/10.1000/abc(05)123).'), '10.1000/abc(05)123');
  assert.equal(
    extractDoiFromText('Code at https://github.com/example/repo and paper doi:10.1016/j.comp(2025)01.002.'),
    '10.1016/j.comp(2025)01.002',
  );

  // 150-ref survey citing a target at index 120 (well beyond old 48-ref cutoff)
  const papers = [
    {
      id: 'target-paper',
      title: 'Attention Mechanisms in Neural Graph Systems',
      doi: '10.1000/graph.attn',
      authors: [{ name: 'Jordan Lee' }],
      year: '2022',
      tags: [],
      categoryIds: [],
    },
    {
      id: 'survey-paper',
      title: 'A Survey of Attention Mechanisms in Neural Graph Systems',
      authors: [{ name: 'Jordan Lee' }],
      year: '2024',
      tags: [],
      categoryIds: [],
    },
    {
      id: 'citing-review',
      title: 'Comprehensive Literature Review on Document Graphs',
      authors: [{ name: 'Taylor Kim' }],
      year: '2025',
      tags: [],
      categoryIds: [],
      references: Array.from({ length: 150 }, (_, index) =>
        index === 120
          ? { title: 'Attention Mechanisms in Neural Graph Systems', year: '2022' }
          : { title: `Unrelated Background Paper Number ${index + 1}`, year: '2020' },
      ),
    },
  ];
  const refIndex = buildLocalPaperReferenceIndex(papers);

  // Survey must NOT false-match target when referenced by its own survey title
  const matchedSurvey = findReferencedPaper({
    title: 'A Survey of Attention Mechanisms in Neural Graph Systems',
    year: '2024',
    authors: 'Jordan Lee',
  }, papers[2], refIndex);
  assert.equal(matchedSurvey?.id, 'survey-paper');

  // Short title or missing/mismatched author with year mismatch (>1y off) must not false-link
  const wrongYearNoAuthor = findReferencedPaper({
    title: 'Attention Mechanisms in Neural Graph Systems',
    year: '2018',
  }, papers[2], refIndex);
  assert.equal(wrongYearNoAuthor, null);

  const wrongYearDifferentAuthor = findReferencedPaper({
    title: 'Attention Mechanisms in Neural Graph Systems',
    year: '2018',
    authors: 'Different Person',
  }, papers[2], refIndex);
  assert.equal(wrongYearDifferentAuthor, null);

  // KG-04: long exact normalized title (>= 28 chars) + matching first-author surname relaxes edition year gap
  const editionMatch = findReferencedPaper({
    title: 'Attention Mechanisms in Neural Graph Systems',
    year: '2018',
    authors: 'Jordan Lee',
  }, papers[2], refIndex);
  assert.equal(editionMatch?.id, 'target-paper');

  // Snapshot connects ref #120 (no 48-ref truncation)
  const snapshot = await createKnowledgeGraphSnapshot({
    appPaths: { dataDir: '' },
    store: { load: () => ({ papers, categories: [] }), loadAllReferences: () => [] },
    noteStore: { listAllNotes: () => [] },
  }, { includeReferences: true, includeEmbeddingEdges: false, includeNotes: false, includeTags: false, includeCategories: false });
  assert.ok(snapshot.edges.some((edge) => edge.type === 'paper_cites_paper' && edge.source === 'paper:citing-review' && edge.target === 'paper:target-paper'));

  // 1,500-paper inverted-index lookup performance
  const largeCorpus = Array.from({ length: 1500 }, (_, i) => ({
    id: `bulk-${i}`,
    title: `Graph Method Study Variant ${i} on Retrieval Systems`,
    doi: `10.5555/bulk.${i}`,
    year: '2024',
    authors: [{ name: `Author ${i}` }],
  }));
  const started = performance.now();
  const largeIndex = buildLocalPaperReferenceIndex(largeCorpus);
  for (let i = 0; i < 1500; i += 1) {
    const found = findReferencedPaper({
      title: `Graph Method Study Variant ${i} on Retrieval Systems`,
      year: '2024',
    }, { id: 'probe' }, largeIndex);
    assert.equal(found?.id, `bulk-${i}`);
  }
  assert.ok(performance.now() - started < 2000, 'inverted-index 1500-paper matching must finish well under 2s');
});

test('Louvain community detection names clusters deterministically and wrapGraphInvalidatingCommands invalidates cache', async () => {
  const nodes = [
    { id: 'paper:a1', type: 'paper', label: 'Quantum Error Correction Surface Codes', tags: ['Quantum'], categoryIds: [], primaryCategoryId: null },
    { id: 'paper:a2', type: 'paper', label: 'Fault-Tolerant Quantum Decoding Architecture', tags: ['Quantum'], categoryIds: [], primaryCategoryId: null },
    { id: 'paper:b1', type: 'paper', label: 'Soil Microbiome Nitrogen Cycling Dynamics', tags: ['Ecology'], categoryIds: [], primaryCategoryId: null },
    { id: 'paper:b2', type: 'paper', label: 'Rhizosphere Microbial Community Carbon Flux', tags: ['Ecology'], categoryIds: [], primaryCategoryId: null },
    { id: 'paper:iso', type: 'paper', label: 'Isolated Manuscript', tags: [], categoryIds: [], primaryCategoryId: null },
    { id: 'tag:Quantum', type: 'tag', label: '#Quantum' },
  ];
  const edges = [
    { id: 'e1', source: 'paper:a1', target: 'paper:a2', type: 'related_by_embedding', weight: 0.9 },
    { id: 'e2', source: 'paper:b1', target: 'paper:b2', type: 'related_by_embedding', weight: 0.9 },
    { id: 'e3', source: 'paper:a1', target: 'tag:Quantum', type: 'paper_tag', weight: 0.4 },
  ];
  const first = detectGraphCommunities(nodes, edges);
  const second = detectGraphCommunities(nodes, edges);
  assert.deepEqual(first, second);
  assert.equal(first.communities.length, 2);
  assert.equal(first.assignmentByNodeId.get('paper:iso'), undefined, 'isolated node must not form a community');
  assert.notEqual(first.assignmentByNodeId.get('paper:a1')?.clusterId, first.assignmentByNodeId.get('paper:b1')?.clusterId);

  let invalidated = 0;
  const wrapped = wrapGraphInvalidatingCommands(
    {
      library_import_pdfs: () => ({ id: 'x' }),
      library_get_paper: () => ({ id: 'x' }),
    },
    { invalidate() { invalidated += 1; } },
  );
  await wrapped.library_get_paper();
  assert.equal(invalidated, 0);
  await wrapped.library_import_pdfs();
  assert.equal(invalidated, 1);
});
