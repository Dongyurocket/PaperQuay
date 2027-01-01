import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  buildRagContextText,
  buildReaderRagDocumentKey,
  resolveChunkContextDocumentKey,
} from '../src/features/reader/readerRag.ts';
import {
  buildQaContext,
  formatQaContextHint,
} from '../src/features/reader/readerQaContext.ts';
import { cleanQaAssistantOutput } from '../src/utils/qaOutput.ts';
import { translateBlocksBestEffort } from '../src/features/reader/readerTranslation.ts';
import {
  invalidatePaperHistoryCache,
  loadPaperHistory,
  savePaperHistory,
} from '../src/utils/paperHistory.ts';
import type { PaperHistoryRecord, WorkspaceItem } from '../src/types/reader.ts';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { cleanupOrphanStaging } = require('../electron/backend/rag/indexing.cjs');
const {
  createAiCommands,
  cleanTranslationText,
  qaMessages,
} = require('../electron/backend/aiCommands.cjs');
const {
  createPaperRagLock,
  guardRagIndexCommands,
  RAG_INDEX_WRITE_COMMANDS,
} = require('../electron/backend/ragMembership.cjs');
const utils = require('../electron/backend/utils.cjs');

const zh = (zhText: string) => zhText;
const en = (_zhText: string, enText: string) => enText;

function createAppPaths(prefix = 'paperquay-batch1-') {
  const dataDir = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function seedLibraryPaper(store: ReturnType<typeof createLibraryStore>, id: string) {
  const library = store.load();
  library.papers.push({
    id,
    title: `Title ${id}`,
    titleZh: null,
    year: 2024,
    publication: null,
    doi: null,
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: 1,
    updatedAt: 1,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
  });
  store.save(library);
}

// ---------------------------------------------------------------------------
// Group 1: Multi-paper context attribution, dedup & QA messages
// ---------------------------------------------------------------------------

test('Group 1: buildRagContextText deduplicates by documentKey+sourceType+chunkId and renders paper header with offset', () => {
  const papers: Record<string, { documentKey: string; paperId: string; paperTitle: string; paperAuthors: string; paperYear: string }> = {
    'paper-a': {
      documentKey: 'paper-a',
      paperId: 'paper-a',
      paperTitle: 'Aeroacoustic Noise of Rotors',
      paperAuthors: 'Alice Smith, Bob Jones',
      paperYear: '2023',
    },
    'paper-b': {
      documentKey: 'paper-b',
      paperId: 'paper-b',
      paperTitle: 'Boundary Layer Acoustics',
      paperAuthors: 'Carol Lee; David Wu',
      paperYear: '2025',
    },
  };

  const context = buildRagContextText({
    results: [
      {
        documentKey: 'paper-a',
        chunkId: 'pdf:0:0',
        sourceType: 'pdf-text',
        pageIndex: 0,
        text: 'Evidence A literally mentioning # Source [1] inside text.',
        score: 0.1,
      },
      {
        documentKey: 'paper-b',
        chunkId: 'pdf:0:0',
        sourceType: 'pdf-text',
        pageIndex: 2,
        text: 'Evidence B sharing the exact same chunkId pdf:0:0.',
        score: 0.15,
      },
    ],
    topK: 4,
    mineruBlocks: [],
    preparedSources: [],
    citationIndexOffset: 2,
    includePaperHeader: true,
    paperLookup: (result) => papers[result.documentKey ?? ''] ?? null,
  });

  assert.equal(context.sectionCount, 2, 'identical chunkIds across different papers must not overwrite each other');
  assert.equal(context.citations.length, 2);
  assert.equal(context.citations[0].label, '3');
  assert.equal(context.citations[0].documentKey, 'paper-a');
  assert.equal(context.citations[1].label, '4');
  assert.equal(context.citations[1].documentKey, 'paper-b');

  assert.match(context.documentText, /^# Source \[S3\]\nPaper: Aeroacoustic Noise of Rotors \(Alice Smith, 2023\) \| Page 1/m);
  assert.match(context.documentText, /^# Source \[S4\]\nPaper: Boundary Layer Acoustics \(Carol Lee, 2025\) \| Page 3/m);
  assert.match(context.documentText, /literally mentioning # Source \[1\] inside text/);
});

test('Group 1: qaMessages scopes Paper header to current only, injects excerptText, and eliminates consecutive user turns', () => {
  const currentMsgs = qaMessages({
    qaScopeMode: 'current',
    title: 'Current Paper Title',
    excerptText: 'Eq. (4) defines the vortex shedding frequency.',
    documentText: '# Source [1]\nPage 2\nVortex shedding details.',
    messages: [
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Second question' },
    ],
  });

  assert.equal(currentMsgs[0].role, 'system');
  for (let i = 1; i < currentMsgs.length; i += 1) {
    assert.notEqual(
      currentMsgs[i].role,
      currentMsgs[i - 1].role,
      'qaMessages must never emit two consecutive messages with the same role',
    );
  }
  const lastUser = currentMsgs[currentMsgs.length - 1];
  assert.equal(lastUser.role, 'user');
  assert.match(lastUser.content, /Paper: Current Paper Title/);
  assert.match(lastUser.content, /Selected Excerpt:\n"""\nEq\. \(4\) defines the vortex shedding frequency\.\n"""/);
  assert.match(lastUser.content, /User Question:\nSecond question/);

  const libraryMsgs = qaMessages({
    qaScopeMode: 'library',
    title: 'Current Paper Title',
    documentText: '# Source [1]\nPaper: Other Paper (Lee, 2025) | Page 1\nBody',
    messages: [
      { role: 'user', content: 'Unpaired user 1' },
      { role: 'user', content: 'Unpaired user 2' },
    ],
  });
  assert.equal(libraryMsgs.length, 2, 'consecutive user turns must coalesce with context');
  assert.doesNotMatch(libraryMsgs[1].content, /Paper: Current Paper Title/);
  assert.match(libraryMsgs[1].content, /Unpaired user 1\n\nUnpaired user 2/);
});

test('Group 1: formatQaContextHint displays actual qaScopeMode instead of hardcoded current paper', () => {
  const selectedCtx = buildQaContext({
    origin: 'local-rag',
    scopeMode: 'selected',
    rag: {
      kind: 'retrieved',
      documentText: 'evidence',
      retrievedChunkCount: 2,
      citations: [],
      retrievals: [],
      ftsStatuses: ['searched'],
      ftsHitCount: 2,
    },
  });
  assert.match(formatQaContextHint(selectedCtx, zh) ?? '', /检索范围：选定文献/);
  assert.match(formatQaContextHint(selectedCtx, en) ?? '', /Scope: selected papers/);

  const libraryCtx = buildQaContext({
    origin: 'local-rag',
    scopeMode: 'library',
    rag: {
      kind: 'retrieved',
      documentText: 'evidence',
      retrievedChunkCount: 3,
      citations: [],
      retrievals: [],
      ftsStatuses: ['searched'],
      ftsHitCount: 1,
    },
  });
  assert.match(formatQaContextHint(libraryCtx, zh) ?? '', /检索范围：整个文献库/);
  assert.match(formatQaContextHint(libraryCtx, en) ?? '', /Scope: whole library/);
});

// ---------------------------------------------------------------------------
// Group 2: Staged rebuild RAG permission guards & staging integrity
// ---------------------------------------------------------------------------

test('Group 2: ragMembership blocks all 6 staged rebuild and extractor-version commands for excluded papers', async () => {
  const appPaths = createAppPaths('paperquay-batch1-guard-');
  const store = createLibraryStore(appPaths);
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  const lock = createPaperRagLock();

  const stagedCommandNames = [
    'rag_prepare_staged_rebuild',
    'rag_stage_reused_chunks',
    'rag_stage_embedded_chunks',
    'rag_commit_staged_rebuild',
    'rag_fail_staged_rebuild',
    'rag_stamp_extractor_version',
  ] as const;

  for (const name of stagedCommandNames) {
    assert.ok(RAG_INDEX_WRITE_COMMANDS.includes(name), `${name} must be in RAG_INDEX_WRITE_COMMANDS`);
  }

  try {
    seedLibraryPaper(store, 'excluded-paper');
    store.setPapersRagEnabled(['excluded-paper'], false);

    const commands = createAiCommands({ store, ragStore: rag });
    guardRagIndexCommands(commands, { store, withPaperRagLock: lock.withPaperRagLock });

    const baseReq = {
      documentKey: 'excluded-paper',
      sourceType: 'mineru-markdown',
      title: 'Excluded Paper',
      sourceSignature: 'sig-1',
      embeddingModelKey: 'model-1',
      extractorVersion: 'mineru-chunks-v3',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'hello', embedding: [1, 0, 0, 0] }],
      errorMessage: 'boom',
    };

    for (const commandName of stagedCommandNames) {
      await assert.rejects(
        () => commands[commandName]({ request: baseReq }),
        /rag_index_excluded/,
        `${commandName} must reject bare excluded documentKey`,
      );
      await assert.rejects(
        () => commands[commandName]({ request: { ...baseReq, documentKey: 'native-library:excluded-paper' } }),
        /rag_index_excluded/,
        `${commandName} must reject native-library: prefixed excluded documentKey`,
      );
    }
  } finally {
    rag.close();
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('Group 2: commitStagedRebuild enforces exact chunkId set, cleanupOrphanStaging matches (document_key, source_type), failStagedRebuild clears cache', () => {
  const appPaths = createAppPaths('paperquay-batch1-staged-');
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });

  try {
    const base = {
      documentKey: 'doc-1',
      title: 'Doc 1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-a',
    };

    rag.indexDocument({
      ...base,
      sourceSignature: 'sig-old',
      extractorVersion: 'v1',
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'alpha', embedding: [1, 0, 0, 0] },
        { chunkId: 'c2', chunkIndex: 1, pageIndex: 0, text: 'beta', embedding: [0, 1, 0, 0] },
      ],
    });

    // Also seed a pdf-text index so we can test (document_key, source_type) orphan cleanup.
    rag.indexDocument({
      ...base,
      sourceType: 'pdf-text',
      sourceSignature: 'pdf-sig-1',
      totalChunkCount: 1,
      chunks: [
        { chunkId: 'p1', chunkIndex: 0, pageIndex: 0, text: 'pdf body', embedding: [0, 0, 1, 0] },
      ],
    });

    rag.prepareStagedRebuild({
      ...base,
      sourceSignature: 'sig-new',
      extractorVersion: 'v2',
      totalChunkCount: 2,
    });
    rag.stageEmbeddedChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      chunks: [
        { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'alpha', embedding: [1, 0, 0, 0] },
        { chunkId: 'c-wrong', chunkIndex: 1, pageIndex: 0, text: 'gamma', embedding: [0, 0, 0, 1] },
      ],
    });

    // Same count (2), but wrong chunkId set -> must reject!
    assert.throws(
      () =>
        rag.commitStagedRebuild({
          ...base,
          sourceSignature: 'sig-new',
          extractorVersion: 'v2',
          totalChunkCount: 2,
          expectedChunkIds: ['c1', 'c2'],
        }),
      /chunk mismatch/i,
    );

    // Extra staged row (3 vs totalChunkCount 2) -> must reject even without expectedChunkIds!
    rag.stageEmbeddedChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      chunks: [
        { chunkId: 'c2', chunkIndex: 1, pageIndex: 0, text: 'beta-2', embedding: [0, 1, 0, 0] },
      ],
    });
    assert.throws(
      () =>
        rag.commitStagedRebuild({
          ...base,
          sourceSignature: 'sig-new',
          extractorVersion: 'v2',
          totalChunkCount: 2,
        }),
      /count mismatch/i,
    );

    // Trigger stageReusedChunks to populate staleTextIndexCache, then failStagedRebuild must clear it.
    rag.stageReusedChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-a',
      chunks: [{ chunkId: 'c-reused', chunkIndex: 0, pageIndex: 0, text: 'alpha' }],
    });
    rag.failStagedRebuild({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      errorMessage: 'simulated failure',
    });

    // Directly verify cleanupOrphanStaging removes staging for deleted (doc-1, mineru-markdown)
    // even while (doc-1, pdf-text) still exists in rag_indexes.
    const db = new DatabaseSync(appPaths.ragDatabasePath);
    try {
      db.prepare("DELETE FROM rag_indexes WHERE document_key = 'doc-1' AND source_type = 'mineru-markdown'").run();
      // Add a staging row for pdf-text (which DOES still have an index) to verify it is preserved.
      db.prepare(
        "INSERT INTO rag_index_staging_meta (document_key, source_type, source_signature, embedding_model_key, extractor_version, total_chunk_count, started_at) VALUES ('doc-1', 'pdf-text', 'pdf-sig-2', 'model-a', NULL, 1, 1)",
      ).run();
      // Default 1h time-window guard protects recent staging rows; forced/aged cleanup removes orphans.
      cleanupOrphanStaging(db);
      const recentMineruStaging = db
        .prepare("SELECT COUNT(*) AS count FROM rag_index_staging WHERE document_key = 'doc-1' AND source_type = 'mineru-markdown'")
        .get() as { count: number };
      assert.ok(recentMineruStaging.count > 0, 'recent orphan staging rows must be preserved by default time window');

      cleanupOrphanStaging(db, { force: true });

      const mineruStaging = db
        .prepare("SELECT COUNT(*) AS count FROM rag_index_staging WHERE document_key = 'doc-1' AND source_type = 'mineru-markdown'")
        .get() as { count: number };
      const mineruMeta = db
        .prepare("SELECT COUNT(*) AS count FROM rag_index_staging_meta WHERE document_key = 'doc-1' AND source_type = 'mineru-markdown'")
        .get() as { count: number };
      const pdfMeta = db
        .prepare("SELECT COUNT(*) AS count FROM rag_index_staging_meta WHERE document_key = 'doc-1' AND source_type = 'pdf-text'")
        .get() as { count: number };

      assert.equal(mineruStaging.count, 0, 'orphan mineru-markdown staging rows must be deleted');
      assert.equal(mineruMeta.count, 0, 'orphan mineru-markdown staging meta must be deleted');
      assert.equal(pdfMeta.count, 1, 'non-orphan pdf-text staging meta must remain intact');
    } finally {
      db.close();
    }
  } finally {
    rag.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Group 3: LLM parameter passthrough, UTF-16 sanitization & SSE stream
// ---------------------------------------------------------------------------

test('Group 3: utils.cjs merges extra.temperature, sanitizes UTF-16 surrogates, omits empty apiKey auth, adapts reasoning models & fixes responses JSON hint', async () => {
  const captured: Array<{ headers: Record<string, string>; body: any }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    captured.push({
      headers: init.headers,
      body: JSON.parse(init.body),
    });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as any;

  try {
    // 1. extra.temperature overrides options.temperature; lone surrogate sanitized, valid emoji kept; empty apiKey omits Authorization
    await utils.openAiChat(
      {
        baseUrl: 'https://local.example/v1',
        apiKey: '',
        model: 'gpt-4o-mini',
        temperature: 0.7,
        maxOutputTokens: 2048,
      },
      [{ role: 'user', content: `Broken \udc45 pair \ud83d\ude00` }],
      { temperature: 0.1 },
    );

    assert.equal(captured[0].headers.Authorization, undefined, 'empty apiKey must omit Authorization header');
    assert.equal(captured[0].body.temperature, 0.1, 'extra.temperature must override options.temperature');
    assert.equal(captured[0].body.max_tokens, 2048);
    assert.equal(captured[0].body.messages[0].content, 'Broken \uFFFD pair 😀');

    // 2. Reasoning model o3-mini / gpt-5 uses max_completion_tokens, omits temperature, maps xhigh -> high
    await utils.openAiChat(
      {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-5-mini',
        temperature: 0.5,
        reasoningEffort: 'xhigh',
        maxOutputTokens: 4096,
      },
      [{ role: 'user', content: 'solve' }],
    );

    assert.equal(captured[1].headers.Authorization, 'Bearer sk-test');
    assert.equal(captured[1].body.max_completion_tokens, 4096);
    assert.equal(captured[1].body.max_tokens, undefined);
    assert.equal(captured[1].body.temperature, undefined);
    assert.equal(captured[1].body.reasoning_effort, 'high');

    // 3. Responses API JSON prompt injection works even for structured input array
    const respBody = utils.buildResponsesRequestBody(
      { model: 'gpt-4o', apiMode: 'responses' },
      [
        { role: 'system', content: 'Extract fields cleanly.' },
        { role: 'user', content: 'Title: Example' },
      ],
      { responseFormat: { type: 'json_object' } },
    );
    assert.match(respBody.instructions, /Return valid JSON only\./);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Group 3: openAiChat retries 429/5xx and auto-downgrades unsupported response_format json_object on HTTP 400', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const bodies: any[] = [];

  globalThis.fetch = (async (_url: any, init: any) => {
    calls += 1;
    bodies.push(JSON.parse(init.body));

    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: 'response_format json_object is not supported' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (calls === 2) {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as any;

  try {
    const data = await utils.openAiChat(
      { baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'm' },
      [{ role: 'user', content: 'return json' }],
      { responseFormat: { type: 'json_object' }, retryDelayMs: 5 },
    );
    assert.equal(calls, 3);
    assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
    assert.equal(bodies[1].response_format, undefined, '400 downgrade retry must omit response_format');
    assert.equal(utils.pickChatText(data), '{"ok":true}');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Group 3: translateBlocksBestEffort forwards maxOutputTokens to translateBatch', async () => {
  let seenMaxOutputTokens: number | undefined;
  await translateBlocksBestEffort({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    model: 'm',
    batchSize: 5,
    concurrency: 1,
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    maxOutputTokens: 3072,
    blocks: [{ blockId: 'b1', text: 'Hello' }],
    translateBatch: async (opts) => {
      seenMaxOutputTokens = opts.maxOutputTokens;
      return [{ blockId: 'b1', translatedText: '你好' }];
    },
  });
  assert.equal(seenMaxOutputTokens, 3072);
});

test('Group 3: ask_document_openai_compatible_stream flushes EOF tail frame, propagates SSE error, emits thinking_delta, and guards destroyed sender', async () => {
  const originalFetch = globalThis.fetch;
  const commands = createAiCommands({});

  try {
    // 1. Tail frame without trailing \n\n + thinking_delta
    globalThis.fetch = (async () =>
      new Response(
        'data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"tail-without-newline"}}]}',
        { headers: { 'content-type': 'text/event-stream' } },
      )) as any;

    const events: any[] = [];
    const thinkingSeen: string[] = [];
    const answer = await commands.ask_document_openai_compatible_stream(
      {
        requestId: 'r-tail',
        options: {
          baseUrl: 'https://example.test/v1',
          apiKey: 'k',
          model: 'm',
          title: 'Paper',
          messages: [{ role: 'user', content: 'Q' }],
          onThinkingDelta: (chunk: string) => thinkingSeen.push(chunk),
        },
      },
      { sender: { id: 101, isDestroyed: () => false, send: (_ch: string, _ev: string, payload: any) => events.push(payload) } },
    );
    assert.equal(answer, 'Hello tail-without-newline');
    assert.deepEqual(thinkingSeen, ['step 1']);
    assert.ok(events.some((e) => e.kind === 'thinking_delta' && e.text === 'step 1'));
    assert.ok(events.some((e) => e.kind === 'done'));

    // 2. Upstream SSE error event is surfaced directly (not swallowed or mislabeled as invalid JSON)
    globalThis.fetch = (async () =>
      new Response(
        'data: {"error":{"message":"Upstream quota exceeded"}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )) as any;

    const errEvents: any[] = [];
    await assert.rejects(
      () =>
        commands.ask_document_openai_compatible_stream(
          {
            requestId: 'r-err',
            options: {
              baseUrl: 'https://example.test/v1',
              apiKey: 'k',
              model: 'm',
              title: 'Paper',
              messages: [{ role: 'user', content: 'Q' }],
            },
          },
          { sender: { id: 102, isDestroyed: () => false, send: (_ch: string, _ev: string, payload: any) => errEvents.push(payload) } },
        ),
      /Upstream quota exceeded/,
    );
    assert.ok(errEvents.some((e) => e.kind === 'error' && /Upstream quota exceeded/.test(e.error)));

    // 3. Destroyed sender never triggers sender.send
    globalThis.fetch = (async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"Ignored"}}]}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )) as any;

    let sendCalled = false;
    await commands.ask_document_openai_compatible_stream(
      {
        requestId: 'r-destroyed',
        options: {
          baseUrl: 'https://example.test/v1',
          apiKey: 'k',
          model: 'm',
          title: 'Paper',
          messages: [{ role: 'user', content: 'Q' }],
        },
      },
      {
        sender: {
          id: 103,
          isDestroyed: () => true,
          send: () => {
            sendCalled = true;
            throw new Error('Object has been destroyed');
          },
        },
      },
    ).catch(() => undefined);
    assert.equal(sendCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Group 4: Output post-processing & sidechat P0 regressions
// ---------------------------------------------------------------------------

test('Group 4: cleanQaAssistantOutput preserves normal academic English and still strips explicit think/meta leaks', () => {
  const academic1 = 'Analysis of Table 2 reveals a 12.4% reduction in error.\n\n## Conclusion\nThe method converges.';
  assert.equal(cleanQaAssistantOutput(academic1), academic1);

  const academic2 = 'Considering the boundary condition, Eq. (3) simplifies.\n\n## Details\nFurther steps.';
  assert.equal(cleanQaAssistantOutput(academic2), academic2);

  const academic3 = 'Reasoning behind the loss weight is likely tied to gradient variance.\n\n## Summary\nStable.';
  assert.equal(cleanQaAssistantOutput(academic3), academic3);

  assert.equal(
    cleanQaAssistantOutput('<think>The user asks about Table 2.</think>\nAnalysis of Table 2 shows 92.3%.'),
    'Analysis of Table 2 shows 92.3%.',
  );
  assert.equal(
    cleanQaAssistantOutput('<thought>Checking context</thought>\n## Results\n92.3%'),
    '## Results\n92.3%',
  );
  assert.equal(
    cleanQaAssistantOutput('<think>Unclosed draft\n## Results\n92.3%'),
    '## Results\n92.3%',
  );
  assert.equal(
    cleanQaAssistantOutput('The user is asking about the baseline.\nI need to check the context.\n## Baseline\nResNet-50.'),
    '## Baseline\nResNet-50.',
  );
});

test('Group 4: cleanTranslationText preserves Result:/最终结果： and quotes without think block, and batch missing blocks fall back individually', async () => {
  assert.equal(
    cleanTranslationText('实验评估表明，最终结果：92.3% 的准确率。'),
    '实验评估表明，最终结果：92.3% 的准确率。',
  );
  assert.equal(
    cleanTranslationText('In Table 1, Result: 92.3% accuracy was achieved.'),
    'In Table 1, Result: 92.3% accuracy was achieved.',
  );
  assert.equal(
    cleanTranslationText('“自注意力机制”显著提升了长程依赖建模能力。'),
    '“自注意力机制”显著提升了长程依赖建模能力。',
  );
  assert.equal(
    cleanTranslationText('<think>Let me translate carefully.\n最终译文：这是正确的译文。'),
    '这是正确的译文。',
  );
  assert.equal(
    cleanTranslationText('思考过程：先分析术语。\n最终译文：神经网络模型。'),
    '神经网络模型。',
  );

  // Partial batch JSON output (missing b2) must trigger single-block fallback ONLY for b2.
  const commands = createAiCommands({});
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    requests += 1;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const userContent = body.messages[body.messages.length - 1].content;

    res.writeHead(200, { 'content-type': 'application/json' });
    if (requests === 1) {
      // Omit b2 intentionally
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              blocks: [
                { blockId: 'b1', translatedText: '第一段译文' },
                { blockId: 'b3', translatedText: '第三段译文' },
              ],
            }),
          },
        }],
      }));
      return;
    }
    assert.equal(userContent, 'Second block text');
    res.end(JSON.stringify({
      choices: [{ message: { content: '第二段补翻译文' } }],
    }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const out = await commands.translate_blocks_openai_compatible({
      options: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'k',
        model: 'm',
        sourceLanguage: 'English',
        targetLanguage: 'Simplified Chinese',
        blocks: [
          { blockId: 'b1', text: 'First block text' },
          { blockId: 'b2', text: 'Second block text' },
          { blockId: 'b3', text: 'Third block text' },
        ],
        requestId: 'partial-fallback',
        requestsPerMinute: 0,
      },
    });
    assert.equal(requests, 2, 'must make 1 batch call + 1 single-block fallback call for the missing block');
    assert.deepEqual(out, [
      { blockId: 'b1', translatedText: '第一段译文' },
      { blockId: 'b2', translatedText: '第二段补翻译文' },
      { blockId: 'b3', translatedText: '第三段译文' },
    ]);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('Group 4: RagChunkContextPreview key alignment resolves native-library bare id and cross-paper citation documentKey', () => {
  const nativeItem = {
    source: 'native-library',
    itemKey: 'paper-abc',
    workspaceId: 'native-library:paper-abc',
  } as WorkspaceItem;
  const fallbackKey = buildReaderRagDocumentKey(nativeItem);
  assert.equal(fallbackKey, 'paper-abc');

  // 1. Cross-paper citation with explicit documentKey takes precedence
  assert.equal(
    resolveChunkContextDocumentKey({ documentKey: 'paper-other', paperId: 'paper-other' }, fallbackKey),
    'paper-other',
  );
  // 2. Legacy citation with only paperId (including native-library: prefix)
  assert.equal(
    resolveChunkContextDocumentKey({ paperId: 'native-library:paper-legacy' }, fallbackKey),
    'paper-legacy',
  );
  // 3. Fallback defensively strips native-library: prefix too
  assert.equal(
    resolveChunkContextDocumentKey({}, 'native-library:paper-abc'),
    'paper-abc',
  );

  // Verify against real ragStore.getChunkContext: bare id returns 'ready', prefixed id returns 'not-ready'
  const appPaths = createAppPaths('paperquay-batch1-ctx-');
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  try {
    rag.indexDocument({
      documentKey: 'paper-abc',
      title: 'Native Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-1',
      embeddingModelKey: 'embed-1',
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, blockId: 'b0', text: 'Before text', embedding: [1, 0, 0] },
        { chunkId: 'c1', chunkIndex: 1, pageIndex: 0, blockId: 'b1', text: 'Hit text', embedding: [0, 1, 0] },
      ],
    });
    const resolvedKey = resolveChunkContextDocumentKey({}, buildReaderRagDocumentKey(nativeItem));
    const ctx = rag.getChunkContext({
      documentKey: resolvedKey,
      sourceType: 'mineru-markdown',
      chunkId: 'c1',
      before: 1,
      after: 1,
    });
    assert.equal(ctx.status, 'ready');
    assert.equal(ctx.slices.length, 2);
  } finally {
    rag.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('Group 4: background Tab QA persistence, multi-citation regex, garbled copy fix, RAG-off scope fallback & useMemo deps', () => {
  const root = process.cwd();
  const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

  // 1. useReaderHistoryAndLayout.ts QA persistence & unload flush useEffects are no longer gated by !isActive
  const docHook = read('src/features/reader/hooks/useReaderHistoryAndLayout.ts');
  const e254Marker = docHook.lastIndexOf('qaHistoryReadyWorkspaceRef.current !== currentDocument.workspaceId');
  const e254Start = docHook.lastIndexOf('useEffect(() => {', e254Marker);
  const e255Marker = docHook.indexOf('const handleBeforeUnload = () => forceSaveCurrentPaperHistoryRef.current();', e254Marker);
  const e255Start = docHook.lastIndexOf('useEffect(() => {', e255Marker);
  const e255End = docHook.indexOf('const handleSplitResizeStart', e255Start);
  assert.ok(e254Start > 0 && e255Start > e254Start && e255End > e255Start, 'inline persistence and unload useEffects must exist');
  assert.doesNotMatch(docHook.slice(e254Start, e255Start), /!isActive/, 'QA persistence effect must persist background tabs too');
  assert.doesNotMatch(docHook.slice(e255Start, e255End), /!isActive/, 'unload flush effect must flush background tabs on unload/unmount');

  // 2. useQaStreaming.ts & useReaderQa.ts commits trigger immediate persistence, pass maxOutputTokens, fall back scope when RAG off, and include 4 scope deps in useMemo
  const qaStreamingHook = read('src/features/reader/hooks/useQaStreaming.ts');
  const qaHook = read('src/features/reader/hooks/useReaderQa.ts');
  assert.match(qaStreamingHook, /forceSaveCurrentPaperHistoryRef\.current\(\)/);
  assert.match(qaStreamingHook, /maxOutputTokens:\s*activeQaPreset\.maxOutputTokens/);
  assert.match(qaStreamingHook, /effectiveQaScopeMode:\s*ReaderQaScopeMode\s*=\s*ragEnabledForQa\s*\?\s*qaScopeMode\s*:\s*'current'/);
  const memoStart = qaHook.indexOf('const assistantSidebarProps = useMemo');
  const memoEnd = qaHook.indexOf('const handleBridgeTranslate', memoStart);
  assert.ok(memoStart > 0 && memoEnd > memoStart, 'assistantSidebarProps useMemo must exist before bridge handlers');
  const memoBlock = qaHook.slice(memoStart, memoEnd);
  const memoDepsStart = memoBlock.indexOf('[\n      activeNoteId');
  const memoDepsEnd = memoBlock.indexOf('],', memoDepsStart);
  assert.ok(memoDepsStart > 0 && memoDepsEnd > memoDepsStart, 'assistantSidebarProps useMemo must declare a dependency array');
  const memoDeps = memoBlock.slice(memoDepsStart, memoDepsEnd);
  for (const dep of ['qaScopeMode', 'qaScopePaperIds', 'qaScopePaperOptions', 'updateQaScope']) {
    assert.match(memoDeps, new RegExp(`\\b${dep}\\b`), `assistantSidebarProps useMemo must depend on ${dep}`);
  }

  // 3. readerQaCitations.ts & assistantSidebarChat.tsx (+ chat/*) support Chinese punctuation & [S1, S2] without garbled '?' or '路'
  const chatUi = [
    read('src/features/reader/assistantSidebarChat.tsx'),
    read('src/features/reader/chat/QaComposerBar.tsx'),
    read('src/features/reader/chat/chatHelpers.ts'),
  ].join('\n');
  const citeUtils = read('src/features/reader/readerQaCitations.ts');
  assert.ok(citeUtils.includes('[,，、]'));
  assert.ok(citeUtils.includes('.split(/\\s*[,，、]\\s*/)'));
  assert.doesNotMatch(chatUi, /\[,\?\]/);
  assert.doesNotMatch(chatUi, /Enter to send 路 Shift\+Enter/);
  assert.match(chatUi, /Enter to send · Shift\+Enter/);

  // 4. paperHistory round-trips background-committed session cleanly
  const originalLocalStorage = globalThis.localStorage;
  const backing = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => backing.set(k, String(v)),
      removeItem: (k: string) => backing.delete(k),
      clear: () => backing.clear(),
      key: (i: number) => [...backing.keys()][i] ?? null,
      get length() { return backing.size; },
    },
  });
  invalidatePaperHistoryCache();
  try {
    const record = {
      version: 6,
      workspaceId: 'native-library:bg-tab',
      lastOpenedAt: 1,
      lastUpdatedAt: 2,
      pdfScrollPositions: {},
      pdfReadingHeatmaps: {},
      workspaceNoteMarkdown: '',
      annotations: [],
      selectedQaSessionId: 's1',
      qaSessions: [{
        id: 's1',
        title: 'BG Question',
        createdAt: 1,
        updatedAt: 2,
        messages: [
          { id: 'm1', role: 'user', content: 'Q', createdAt: 1 },
          { id: 'm2', role: 'assistant', content: 'Background streamed answer', createdAt: 2 },
        ],
      }],
    } as unknown as PaperHistoryRecord;
    savePaperHistory(record);
    invalidatePaperHistoryCache();
    const loaded = loadPaperHistory('native-library:bg-tab');
    assert.equal(loaded?.qaSessions[0]?.messages[1]?.content, 'Background streamed answer');
  } finally {
    invalidatePaperHistoryCache();
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalLocalStorage });
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  }
});
