import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { handleMessage } = require('../electron/mcp/mcpTools.cjs');

test('get_paper_graph_neighbors returns citations, semantic neighbors, custom relations, co-authors, and notes', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'paperquay-mcp-graph-'));
  const appPaths = {
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };

  const libraryStore = createLibraryStore(appPaths);
  const noteStore = createNoteStore(appPaths);
  const ragStore = createRagStore(appPaths);

  try {
    libraryStore.save({
      categories: [],
      papers: [
        {
          id: 'p1',
          title: 'Target Transformer Paper',
          doi: '10.1000/target.1',
          year: '2025',
          authors: [{ id: 'a1', name: 'Alice Chen' }, { id: 'a2', name: 'Bob Wu' }],
          tags: [{ id: 't1', name: 'LLM' }],
          categoryIds: [],
          ragEnabled: true,
        },
        {
          id: 'p2',
          title: 'Cited Foundation Paper',
          doi: '10.1000/cited.2',
          year: '2023',
          authors: [{ id: 'a3', name: 'Charlie Lin' }],
          tags: [{ id: 't2', name: 'LLM' }],
          categoryIds: [],
          ragEnabled: true,
        },
        {
          id: 'p3',
          title: 'Follow-Up Paper Sharing Author',
          doi: '10.1000/followup.3',
          year: '2025',
          authors: [{ id: 'a4', name: 'Alice Chen' }],
          tags: [{ id: 't3', name: 'Eval' }],
          categoryIds: [],
          ragEnabled: true,
        },
      ],
    });

    libraryStore.saveReferences('p1', [
      { seq: 1, title: 'Cited Foundation Paper', doi: '10.1000/cited.2', year: '2023', authors: 'Charlie Lin' },
    ]);
    libraryStore.saveReferences('p3', [
      { seq: 1, title: 'Target Transformer Paper', doi: '10.1000/target.1', year: '2025', authors: 'Alice Chen' },
    ]);

    noteStore.createNote({
      paperId: 'p1',
      title: 'Target Analysis Note',
      content: 'Key takeaways for Target Transformer Paper',
      pageKind: 'paper-card',
      tags: ['LLM'],
    });

    ragStore.indexDocument({
      documentKey: 'p1',
      title: 'Target Transformer Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 's1',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, sectionPath: ['Abstract'], text: 'Target', embedding: [1, 0, 0, 0] }],
    });
    ragStore.indexDocument({
      documentKey: 'p2',
      title: 'Cited Foundation Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 's2',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c2', chunkIndex: 0, pageIndex: 0, sectionPath: ['Abstract'], text: 'Cited', embedding: [0.95, 0.31, 0, 0] }],
    });
    ragStore.indexDocument({
      documentKey: 'p3',
      title: 'Follow-Up Paper Sharing Author',
      sourceType: 'mineru-markdown',
      sourceSignature: 's3',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c3', chunkIndex: 0, pageIndex: 0, sectionPath: ['Abstract'], text: 'Follow', embedding: [0, 0, 1, 0] }],
    });

    writeFileSync(
      path.join(dataDir, 'paperquay-knowledge-graph-relations.json'),
      JSON.stringify({
        version: 1,
        relations: [
          {
            id: 'rel-1',
            source: 'paper:p1',
            target: 'paper:p3',
            type: 'custom_relation',
            label: 'extends',
            description: 'Builds evaluation suite',
            weight: 0.85,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      }),
      'utf8',
    );
  } finally {
    ragStore.close();
    noteStore.close();
    libraryStore.close();
  }

  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  try {
    const direct = service.getPaperGraphNeighbors({ paperId: 'p1', minCenteredCosine: 0 });
    assert.equal(direct.paper.paperId, 'p1');
    assert.deepEqual(direct.citations.cites.map((item) => item.paperId), ['p2']);
    assert.deepEqual(direct.citations.citedBy.map((item) => item.paperId), ['p3']);
    assert.ok(direct.semanticNeighbors.length >= 1);
    assert.equal(direct.customRelations.length, 1);
    assert.equal(direct.customRelations[0].label, 'extends');
    assert.deepEqual(direct.coAuthors.map((item) => item.paperId), ['p3']);
    assert.equal(direct.linkedNotes.length, 1);
    assert.equal(direct.linkedNotes[0].title, 'Target Analysis Note');

    // JSON-RPC handleMessage end-to-end verification
    const results: Array<{ id: unknown; result: any }> = [];
    const errors: Array<{ id: unknown; code: number; message: string }> = [];
    await handleMessage({
      service,
      message: {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: { name: 'get_paper_graph_neighbors', arguments: { paperId: 'p1', minCenteredCosine: 0 } },
      },
      sendResult: (id: unknown, result: any) => results.push({ id, result }),
      sendError: (id: unknown, code: number, message: string) => errors.push({ id, code, message }),
    });
    assert.equal(errors.length, 0);
    assert.equal(results[0].result.isError, false);
    const parsed = JSON.parse(results[0].result.content[0].text);
    assert.equal(parsed.paper.paperId, 'p1');
  } finally {
    service.close();
  }

  // Graceful degradation when RAG database is missing
  rmSync(appPaths.ragDatabasePath, { force: true });
  const serviceWithoutRag = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  try {
    const degraded = serviceWithoutRag.getPaperGraphNeighbors({ paperId: 'p1' });
    assert.deepEqual(degraded.semanticNeighbors, []);
    assert.ok(degraded.warnings?.some((msg: string) => /RAG database/i.test(msg)));
    assert.deepEqual(degraded.citations.cites.map((item) => item.paperId), ['p2']);
  } finally {
    serviceWithoutRag.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('get_paper_graph_neighbors isolates excluded papers with preserved vectors, picks active model from enabled papers, and restores on re-include', () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'paperquay-mcp-graph-excl-'));
  const appPaths = {
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };

  const libraryStore = createLibraryStore(appPaths);
  const ragStore = createRagStore(appPaths);
  try {
    libraryStore.save({
      categories: [],
      papers: [
        { id: 'p1', title: 'Enabled A', authors: [], tags: [], categoryIds: [], ragEnabled: true },
        { id: 'p2', title: 'Enabled B', authors: [], tags: [], categoryIds: [], ragEnabled: true },
        { id: 'p-ex-1', title: 'Excluded 1', authors: [], tags: [], categoryIds: [], ragEnabled: true },
        { id: 'p-ex-2', title: 'Excluded 2', authors: [], tags: [], categoryIds: [], ragEnabled: true },
        { id: 'p-ex-3', title: 'Excluded 3', authors: [], tags: [], categoryIds: [], ragEnabled: true },
      ],
    });
    // Enabled papers use model-active; three excluded papers use model-stale so naive COUNT(*) would pick model-stale.
    ragStore.indexDocument({
      documentKey: 'p1',
      title: 'Enabled A',
      sourceType: 'mineru-markdown',
      sourceSignature: 's1',
      embeddingModelKey: 'model-active',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'A', embedding: [1, 0, 0, 0] }],
    });
    ragStore.indexDocument({
      documentKey: 'p2',
      title: 'Enabled B',
      sourceType: 'mineru-markdown',
      sourceSignature: 's2',
      embeddingModelKey: 'model-active',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c2', chunkIndex: 0, pageIndex: 0, text: 'B', embedding: [0.95, 0.31, 0, 0] }],
    });
    ragStore.indexDocument({
      documentKey: 'p-ex-1',
      title: 'Excluded 1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sx1',
      embeddingModelKey: 'model-active',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'cx1', chunkIndex: 0, pageIndex: 0, text: 'X1', embedding: [1, 0, 0, 0] }],
    });
    for (const exId of ['p-ex-2', 'p-ex-3']) {
      ragStore.indexDocument({
        documentKey: exId,
        title: exId,
        sourceType: 'mineru-markdown',
        sourceSignature: `s-${exId}`,
        embeddingModelKey: 'model-stale',
        totalChunkCount: 1,
        chunks: [{ chunkId: `c-${exId}`, chunkIndex: 0, pageIndex: 0, text: exId, embedding: [1, 0, 0, 0] }],
      });
    }
    libraryStore.setPapersRagEnabled(['p-ex-1', 'p-ex-2', 'p-ex-3'], false);
  } finally {
    ragStore.close();
    libraryStore.close();
  }

  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  try {
    const p1Neighbors = service.getPaperGraphNeighbors({
      paperId: 'p1',
      includeCitations: false,
      includeCoAuthors: false,
      includeCustomRelations: false,
      includeNotes: false,
      minCenteredCosine: -1,
    });
    assert.deepEqual(
      p1Neighbors.semanticNeighbors.map((item: any) => item.paperId),
      ['p2'],
      'enabled p1 must see p2 under model-active and never leak excluded p-ex-1',
    );

    const excludedSelf = service.getPaperGraphNeighbors({
      paperId: 'p-ex-1',
      includeCitations: false,
      includeCoAuthors: false,
      includeCustomRelations: false,
      includeNotes: false,
      minCenteredCosine: -1,
    });
    assert.deepEqual(excludedSelf.semanticNeighbors, [], 'excluded paper must have no semanticNeighbors');

    // Re-enabling p-ex-1 restores its semantic neighbor immediately without rebuilding.
    service.updatePaper({ paperId: 'p-ex-1', ragEnabled: true });
    const restored = service.getPaperGraphNeighbors({
      paperId: 'p-ex-1',
      includeCitations: false,
      includeCoAuthors: false,
      includeCustomRelations: false,
      includeNotes: false,
      minCenteredCosine: -1,
    });
    assert.ok(
      restored.semanticNeighbors.some((item: any) => item.paperId === 'p1'),
      're-included paper immediately restores semanticNeighbors from preserved vectors',
    );
  } finally {
    service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
