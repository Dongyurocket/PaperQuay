import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createQaSessionStore } = require('../electron/backend/qaSessionStore.cjs');
const {
  createAiCommands,
  resetTranslationRateLimitState,
  waitForTranslationRateLimit,
} = require('../electron/backend/aiCommands.cjs');

const TEST_TMP = path.join(process.cwd(), '.tmp-test');
mkdirSync(TEST_TMP, { recursive: true });

async function createIsolatedQaDb(prefix: string) {
  const dir = await mkdtemp(path.join(TEST_TMP, prefix));
  const dbPath = path.join(dir, 'qa-b6.sqlite');
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const store = createQaSessionStore(db);
  return {
    dir,
    db,
    store,
    dispose: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test('B6.1: preset_id distinguishes undefined (keep existing) from explicit null or empty string (clear to NULL)', async () => {
  const fx = await createIsolatedQaDb('b6-preset-');
  try {
    fx.store.upsertSession({
      id: 'sess-preset',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Preset Lifecycle',
      presetId: 'preset-alpha',
      createdAt: 1000,
      updatedAt: 1000,
      messages: [],
    });
    assert.equal(fx.store.getSession('sess-preset')?.presetId, 'preset-alpha');

    // Omitting presetId preserves existing preset_id.
    fx.store.upsertSession({
      id: 'sess-preset',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Preset Lifecycle Updated',
      createdAt: 1000,
      updatedAt: 2000,
    });
    assert.equal(fx.store.getSession('sess-preset')?.presetId, 'preset-alpha');

    // Passing presetId: undefined also preserves existing preset_id.
    fx.store.upsertSession({
      id: 'sess-preset',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Preset Lifecycle Undefined',
      presetId: undefined,
      createdAt: 1000,
      updatedAt: 2500,
    });
    assert.equal(fx.store.getSession('sess-preset')?.presetId, 'preset-alpha');

    // Passing explicit null clears preset_id to NULL.
    fx.store.upsertSession({
      id: 'sess-preset',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Preset Cleared Null',
      presetId: null,
      createdAt: 1000,
      updatedAt: 3000,
    });
    assert.equal(fx.store.getSession('sess-preset')?.presetId, null);

    // Re-set and then clear using empty string ''.
    fx.store.upsertSession({
      id: 'sess-preset',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Preset Re-set',
      presetId: 'preset-beta',
      createdAt: 1000,
      updatedAt: 3500,
    });
    assert.equal(fx.store.getSession('sess-preset')?.presetId, 'preset-beta');

    fx.store.upsertSession({
      id: 'sess-preset',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Preset Cleared Empty',
      presetId: '',
      createdAt: 1000,
      updatedAt: 4000,
    });
    assert.equal(fx.store.getSession('sess-preset')?.presetId, null);
  } finally {
    await fx.dispose();
  }
});

test('B6.2: keep-newer batch merge and partial upsert assign strictly monotonic seq without reordering collisions', async () => {
  const fx = await createIsolatedQaDb('b6-seq-');
  try {
    fx.store.upsertSession({
      id: 'sess-merge',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Merge Order',
      createdAt: 1000,
      updatedAt: 2500,
      messages: [
        { id: 'm1', role: 'user', content: 'Q1', createdAt: 1000 },
        { id: 'm2', role: 'assistant', content: 'A1', createdAt: 2000 },
        { id: 'm-local', role: 'user', content: 'Local note follow-up', createdAt: 2500 },
      ],
    });

    // Partial update on middle message m2 with pruneRemovedMessages: false must keep m2 at seq=1, not jump to seq=0.
    fx.store.upsertSession(
      {
        id: 'sess-merge',
        scopeType: 'paper',
        workspaceId: 'native-library:p1',
        title: 'Merge Order',
        createdAt: 1000,
        updatedAt: 2600,
        messages: [{ id: 'm2', role: 'assistant', content: 'A1 (edited)', createdAt: 2000 }],
      },
      { pruneRemovedMessages: false },
    );

    const afterPartial = fx.store.getSession('sess-merge');
    assert.deepEqual(
      afterPartial?.messages.map((m: { id: string }) => m.id),
      ['m1', 'm2', 'm-local'],
    );
    assert.equal(afterPartial?.messages[1].content, 'A1 (edited)');

    // keep-newer batch merge brings newer messages [m1, m2, m3, m4] while retaining m-local chronologically.
    const batchRes = fx.store.importSessionsBatch({
      conflictStrategy: 'keep-newer',
      sessions: [
        {
          id: 'sess-merge',
          scopeType: 'paper',
          workspaceId: 'native-library:p1',
          title: 'Merge Order (newer)',
          createdAt: 1000,
          updatedAt: 4000,
          messages: [
            { id: 'm1', role: 'user', content: 'Q1', createdAt: 1000 },
            { id: 'm2', role: 'assistant', content: 'A1 (synced)', createdAt: 2000 },
            { id: 'm3', role: 'user', content: 'Q2', createdAt: 3000 },
            { id: 'm4', role: 'assistant', content: 'A2', createdAt: 4000 },
          ],
        },
      ],
    });
    assert.equal(batchRes.updatedCount, 1);

    const rawRows = fx.db.prepare(
      'SELECT id, seq, created_at FROM qa_messages WHERE session_id = ? ORDER BY seq ASC',
    ).all('sess-merge') as Array<{ id: string; seq: number; created_at: number }>;

    assert.deepEqual(
      rawRows.map((r) => r.id),
      ['m1', 'm2', 'm-local', 'm3', 'm4'],
      'merged messages must preserve chronological order across existing and incoming rows',
    );
    assert.deepEqual(
      rawRows.map((r) => r.seq),
      [0, 1, 2, 3, 4],
      'seq values must be strictly monotonic and collision-free',
    );

    // Same-timestamp append merge preserves existing order followed by incoming order.
    fx.store.upsertSession({
      id: 'sess-same-ts',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'Same Timestamp',
      createdAt: 5000,
      updatedAt: 5000,
      messages: [
        { id: 'st-1', role: 'user', content: 'first', createdAt: 5000 },
        { id: 'st-2', role: 'assistant', content: 'second', createdAt: 5000 },
      ],
    });
    fx.store.upsertSession(
      {
        id: 'sess-same-ts',
        scopeType: 'paper',
        workspaceId: 'native-library:p1',
        title: 'Same Timestamp',
        createdAt: 5000,
        updatedAt: 5100,
        messages: [
          { id: 'st-3', role: 'user', content: 'third', createdAt: 5000 },
          { id: 'st-4', role: 'assistant', content: 'fourth', createdAt: 5000 },
        ],
      },
      { pruneRemovedMessages: false },
    );
    const sameTsRows = fx.db.prepare(
      'SELECT id, seq FROM qa_messages WHERE session_id = ? ORDER BY seq ASC',
    ).all('sess-same-ts') as Array<{ id: string; seq: number }>;
    assert.deepEqual(
      sameTsRows.map((r) => ({ id: r.id, seq: r.seq })),
      [
        { id: 'st-1', seq: 0 },
        { id: 'st-2', seq: 1 },
        { id: 'st-3', seq: 2 },
        { id: 'st-4', seq: 3 },
      ],
    );
  } finally {
    await fx.dispose();
  }
});

test('B6.3: global qa_messages.id collision cannot hijack or overwrite a message owned by another session', async () => {
  const fx = await createIsolatedQaDb('b6-hijack-');
  try {
    fx.store.upsertSession({
      id: 'session-owner',
      scopeType: 'paper',
      workspaceId: 'native-library:paper-a',
      title: 'Owner Session',
      createdAt: 1000,
      updatedAt: 2000,
      messages: [
        { id: 'shared-msg-id', role: 'user', content: 'Belongs strictly to session-owner', createdAt: 1000 },
        { id: 'owner-m2', role: 'assistant', content: 'Owner reply', createdAt: 1500 },
      ],
    });

    // Another session tries to upsert with the same message ID.
    fx.store.upsertSession({
      id: 'session-intruder',
      scopeType: 'paper',
      workspaceId: 'native-library:paper-b',
      title: 'Intruder Session',
      createdAt: 3000,
      updatedAt: 4000,
      messages: [
        { id: 'shared-msg-id', role: 'user', content: 'HIJACKED CONTENT', createdAt: 3000 },
        { id: 'intruder-own', role: 'assistant', content: 'Legitimate intruder message', createdAt: 3500 },
      ],
    });

    // Also test via importSessionsBatch.
    fx.store.importSessionsBatch({
      conflictStrategy: 'overwrite',
      sessions: [
        {
          id: 'session-import-intruder',
          scopeType: 'global',
          title: 'Import Intruder',
          createdAt: 5000,
          updatedAt: 6000,
          messages: [
            { id: 'shared-msg-id', role: 'user', content: 'IMPORT HIJACK', createdAt: 5000 },
            { id: 'import-own', role: 'user', content: 'Import safe message', createdAt: 5500 },
          ],
        },
      ],
    });

    const owner = fx.store.getSession('session-owner');
    assert.equal(owner?.messages.length, 2);
    assert.equal(owner?.messages[0].id, 'shared-msg-id');
    assert.equal(owner?.messages[0].content, 'Belongs strictly to session-owner');

    const intruder = fx.store.getSession('session-intruder');
    assert.deepEqual(
      intruder?.messages.map((m: { id: string }) => m.id),
      ['intruder-own'],
    );
    const importIntruder = fx.store.getSession('session-import-intruder');
    assert.deepEqual(
      importIntruder?.messages.map((m: { id: string }) => m.id),
      ['import-own'],
    );
  } finally {
    await fx.dispose();
  }
});

test('B6.4: Chinese search prioritizes multi-term FTS AND hits over OR/LIKE fallbacks and restricts full-table LIKE', async () => {
  const fx = await createIsolatedQaDb('b6-zh-search-');
  try {
    // Session 1 matches BOTH '旋翼' and '气动噪声' in message content (should rank #1).
    fx.store.upsertSession({
      id: 'sess-both',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: '多目标实验记录',
      createdAt: 1000,
      updatedAt: 1000,
      messages: [
        {
          id: 'zh-m1',
          role: 'assistant',
          content: '倾转旋翼在悬停与巡航工况下的气动噪声与推力平衡分析。',
          createdAt: 1000,
        },
      ],
    });

    // Session 2 matches ONLY '气动噪声' (single FTS term) and has newer updatedAt.
    fx.store.upsertSession({
      id: 'sess-fts-one',
      scopeType: 'paper',
      workspaceId: 'native-library:p2',
      title: '气动噪声综述',
      createdAt: 2000,
      updatedAt: 5000,
      messages: [
        {
          id: 'zh-m2',
          role: 'assistant',
          content: '仅讨论喷流与机身气动噪声，未涉及其他构型。',
          createdAt: 2000,
        },
      ],
    });

    // Session 3 matches ONLY the 2-char short term '旋翼' in title (newest updatedAt!).
    // Before B6 fix, shortTerms triggered full-table LIKE giving title score=12 which beat FTS!
    fx.store.upsertSession({
      id: 'sess-short-only',
      scopeType: 'paper',
      workspaceId: 'native-library:p3',
      title: '旋翼结构材料笔记',
      createdAt: 3000,
      updatedAt: 9000,
      messages: [
        {
          id: 'zh-m3',
          role: 'assistant',
          content: '复合材料桨叶刚度与疲劳寿命测试。',
          createdAt: 3000,
        },
      ],
    });

    // 1) Mixed long+short Chinese query: '气动噪声 旋翼'
    //    - sess-both matches BOTH terms -> Tier 1 (rank #1)
    //    - sess-fts-one matches FTS term '气动噪声' -> Tier 2 (rank #2)
    //    - sess-short-only must NOT outrank sess-both (in fact full-table LIKE is skipped because FTS yielded hits!).
    const mixedHits = fx.store.searchSessions({ query: '气动噪声 旋翼', scopeType: 'all' });
    assert.ok(mixedHits.length >= 1);
    assert.equal(mixedHits[0].session.id, 'sess-both', 'multi-term match must rank #1 over single-term or short-LIKE title match');
    assert.ok(
      !mixedHits.some((h: { session: { id: string } }) => h.session.id === 'sess-short-only'),
      'full-table LIKE fallback must not pull unrelated short-term-only rows when FTS already returned hits',
    );

    // 2) Two >=3-char Chinese terms with whitespace: '倾转旋翼 气动噪声' (strict FTS AND)
    const strictAndHits = fx.store.searchSessions({ query: '倾转旋翼 气动噪声', scopeType: 'all' });
    assert.deepEqual(
      strictAndHits.map((h: { session: { id: string } }) => h.session.id),
      ['sess-both'],
    );

    // 3) Pure short CJK query ('旋翼' / '旋翼 材料') that FTS5 trigram cannot tokenize still uses LIKE fallback.
    const pureShortHits = fx.store.searchSessions({ query: '旋翼 材料', scopeType: 'all' });
    assert.ok(pureShortHits.length >= 1);
    assert.equal(pureShortHits[0].session.id, 'sess-short-only');
  } finally {
    await fx.dispose();
  }
});

test('B6.5: deleteSessionsForPaper cascade-deletes canonical and native-library:<id> paper sessions while preserving global and other papers', async () => {
  const fx = await createIsolatedQaDb('b6-cascade-');
  try {
    fx.store.upsertSession({
      id: 'p1-prefixed',
      scopeType: 'paper',
      workspaceId: 'native-library:paper-del',
      title: 'Prefixed paper session',
      createdAt: 1000,
      updatedAt: 1000,
      messages: [{ id: 'del-m1', role: 'user', content: 'orphanuniqalpha', createdAt: 1000 }],
    });
    fx.store.upsertSession({
      id: 'p1-bare',
      scopeType: 'paper',
      workspaceId: 'paper-del',
      title: 'Bare paper session',
      createdAt: 1000,
      updatedAt: 1000,
      messages: [{ id: 'del-m2', role: 'user', content: 'orphanuniqbeta', createdAt: 1000 }],
    });
    fx.store.upsertSession({
      id: 'p2-keep',
      scopeType: 'paper',
      workspaceId: 'native-library:paper-keep',
      title: 'Other paper session',
      createdAt: 1000,
      updatedAt: 1000,
      messages: [{ id: 'keep-m1', role: 'user', content: 'keepuniqgamma', createdAt: 1000 }],
    });
    fx.store.upsertSession({
      id: 'global-keep',
      scopeType: 'global',
      workspaceId: null,
      title: 'Global comparative session',
      ragScopeMode: 'selected',
      ragScopePaperIds: ['paper-del', 'paper-keep'],
      createdAt: 1000,
      updatedAt: 1000,
      messages: [{ id: 'global-m1', role: 'user', content: 'globaluniqdelta', createdAt: 1000 }],
    });

    const result = fx.store.deleteSessionsForPaper('native-library:paper-del');
    assert.equal(result.deletedCount, 2);
    assert.deepEqual([...result.deletedSessionIds].sort(), ['p1-bare', 'p1-prefixed']);

    assert.equal(fx.store.getSession('p1-prefixed'), null);
    assert.equal(fx.store.getSession('p1-bare'), null);
    assert.equal(
      Number((fx.db.prepare("SELECT COUNT(*) AS n FROM qa_messages WHERE id IN ('del-m1', 'del-m2')").get() as { n: number }).n),
      0,
      'child qa_messages must be cascade-deleted',
    );
    assert.equal(
      Number((fx.db.prepare("SELECT COUNT(*) AS n FROM qa_search_fts WHERE session_id IN ('p1-prefixed', 'p1-bare')").get() as { n: number }).n),
      0,
      'qa_search_fts rows for deleted sessions must be removed',
    );
    assert.equal(
      fx.store.searchSessions({ query: 'orphanuniqalpha', scopeType: 'all' }).length,
      0,
      'FTS search for deleted paper sessions must return 0 hits',
    );

    // Other paper and global sessions remain intact.
    assert.ok(fx.store.getSession('p2-keep'));
    assert.ok(fx.store.getSession('global-keep'));
  } finally {
    await fx.dispose();
  }
});

test('D7 aiCommands: waitForTranslationRateLimit and translate_blocks_openai_compatible abort immediately on AbortSignal during rate-limit wait', async () => {
  resetTranslationRateLimitState();
  const key = 'http://127.0.0.1:0/v1::rate-limit-unit-model';

  // 1) Direct waitForTranslationRateLimit aborts immediately during a 60s (1 RPM) sleep and rolls back its slot.
  await waitForTranslationRateLimit(key, 1); // 1st call takes slot immediately
  const controller = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => controller.abort(), 35);
  await assert.rejects(
    waitForTranslationRateLimit(key, 1, controller.signal),
    (err: { code?: string; name?: string }) => err?.code === 'TRANSLATION_CANCELLED' && err?.name === 'AbortError',
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1000, `rate-limit wait must abort immediately instead of sleeping 60s (took ${elapsed}ms)`);

  // Pre-aborted signal rejects synchronously without waiting.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    waitForTranslationRateLimit(key, 1, preAborted.signal),
    (err: { code?: string }) => err?.code === 'TRANSLATION_CANCELLED',
  );

  // 2) End-to-end translate_blocks_openai_compatible + translate_cancel during a 60s rate-limit wait between batch 1 & batch 2.
  resetTranslationRateLimitState();
  let requestCount = 0;
  let batch1DoneResolve: (() => void) | null = null;
  const batch1Done = new Promise<void>((resolve) => { batch1DoneResolve = resolve; });

  const server = http.createServer(async (req, res) => {
    requestCount += 1;
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    const userMsg = parsed.messages[parsed.messages.length - 1];
    const blocks = JSON.parse(userMsg.content).blocks as Array<{ blockId: string; text: string }>;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            blocks: blocks.map((b) => ({ blockId: b.blockId, translatedText: `译文:${b.blockId}` })),
          }),
        },
      }],
    }));
    if (requestCount === 1) batch1DoneResolve?.();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const commands = createAiCommands({});

  try {
    // 25 blocks -> 2 batches (20 + 5). Batch 1 completes immediately; Batch 2 enters a 60s (1 RPM) rate-limit wait.
    const blocks = Array.from({ length: 25 }, (_, i) => ({
      blockId: `blk-${i}`,
      text: `Paragraph ${i} for rate limit cancel test.`,
    }));

    const pending = commands.translate_blocks_openai_compatible({
      options: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'k',
        model: 'rpm-cancel-model',
        sourceLanguage: 'English',
        targetLanguage: 'Simplified Chinese',
        blocks,
        requestId: 'rpm-cancel-req',
        requestsPerMinute: 1,
      },
    });

    await batch1Done;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const cancelStarted = Date.now();
    const cancelRes = await commands.translate_cancel({ requestId: 'rpm-cancel-req' });
    assert.equal(cancelRes.cancelled, true);

    await assert.rejects(pending, /TRANSLATION_CANCELLED/);
    const cancelLatency = Date.now() - cancelStarted;
    assert.ok(cancelLatency < 1000, `translate_cancel must interrupt rate-limit sleep immediately (took ${cancelLatency}ms)`);
    assert.equal(requestCount, 1, 'batch 2 must never be sent after cancelling during rate-limit wait');
  } finally {
    resetTranslationRateLimitState();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
