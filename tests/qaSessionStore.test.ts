import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import {
  PAPER_QA_SQLITE_MIGRATION_KEY,
  clearQaSessionsMigratedFlag,
  collectLegacyLocalStorageQaSessions,
  invalidatePaperHistoryCache,
  isQaSessionsMigratedToSqlite,
  loadPaperHistory,
  savePaperHistory,
} from '../src/utils/paperHistory.ts';
import {
  ensureQaSessionsMigratedToSqlite,
  resetQaSessionsMigrationStateForTest,
} from '../src/services/qaSessions.ts';
import type { DocumentChatMessage, DocumentChatSession, PaperHistoryRecord } from '../src/types/reader.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createQaSessionStore } = require('../electron/backend/qaSessionStore.cjs');
const { createQaSessionCommands } = require('../electron/backend/qaSessionCommands.cjs');
const { runBackupExport } = require('../electron/backend/backupExport.cjs');
const {
  applyPendingBackupRestore,
  inspectBackupPackage,
  stageBackupImport,
} = require('../electron/backend/backupImport.cjs');

const TEST_TMP = path.join(process.cwd(), '.tmp-test');
mkdirSync(TEST_TMP, { recursive: true });

class FakeStorage {
  map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  get length(): number {
    return this.map.size;
  }
}

function installStorage(storage: FakeStorage) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  });
}

function restoreStorage(original: unknown) {
  if (original) {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: original });
  } else {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  }
}

async function createAppFixture(prefix: string) {
  const userDataDir = await mkdtemp(path.join(TEST_TMP, prefix));
  const dataDir = path.join(userDataDir, 'PaperQuay');
  const storageDir = path.join(userDataDir, 'Library');
  const translatedPdfDir = path.join(storageDir, 'translated-pdfs');
  const appPaths = {
    userDataDir,
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
  await mkdir(path.join(dataDir, '.settings'), { recursive: true });
  await mkdir(storageDir, { recursive: true });
  await mkdir(translatedPdfDir, { recursive: true });
  return {
    userDataDir,
    dataDir,
    storageDir,
    translatedPdfDir,
    appPaths,
    dispose: () => rm(userDataDir, { recursive: true, force: true }),
  };
}

function createMinimalNotesDb(filePath: string) {
  const db = new DatabaseSync(filePath);
  db.exec('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS note_folders (id TEXT PRIMARY KEY);');
  db.close();
}

function makeMessage(id: string, role: 'user' | 'assistant', content: string, overrides: Partial<DocumentChatMessage> = {}): DocumentChatMessage {
  return {
    id,
    role,
    content,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeHistoryRecord(workspaceId: string, overrides: Partial<PaperHistoryRecord> = {}): PaperHistoryRecord {
  return {
    version: 2,
    workspaceId,
    document: { workspaceId, itemKey: workspaceId, title: workspaceId } as never,
    lastOpenedAt: 1_700_000_000_000,
    lastUpdatedAt: 1_700_000_000_000,
    lastPdfPath: '',
    pdfScrollPositions: {
      'local:C:\\papers\\a.pdf': {
        sourceKey: 'local:C:\\papers\\a.pdf',
        top: 320,
        left: 0,
        page: 3,
        pageOffsetTop: 40,
        updatedAt: 1_700_000_000_000,
      } as never,
    },
    pdfReadingHeatmaps: {},
    lastMineruPath: '',
    lastActiveBlockId: 'b-1',
    workspaceStage: 'saved' as never,
    readingViewMode: 'pdf-only' as never,
    paperSummary: null,
    paperSummarySourceKey: '',
    qaSessions: [],
    selectedQaSessionId: '',
    selectedQaPresetId: 'preset-a',
    annotations: [{ id: 'ann-1', note: '关键批注', quote: 'excerpt', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 } as never],
    workspaceNoteMarkdown: '',
    ...overrides,
  };
}

test('qaSessionStore never uses INSERT OR REPLACE in SQL', () => {
  const source = readFileSync(path.join(process.cwd(), 'electron', 'backend', 'qaSessionStore.cjs'), 'utf8');
  // 剥离块注释与行注释后检查可执行 SQL 代码
  const codeWithoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '');
  assert.equal(/INSERT\s+OR\s+REPLACE/i.test(codeWithoutComments), false, 'qaSessionStore.cjs must use ON CONFLICT DO UPDATE (UPSERT), never INSERT OR REPLACE');
});

test('UPSERT is idempotent, preserves child messages without cascade wipe, strips attachment blobs, and has no 40-message cap', async () => {
  const fx = await createAppFixture('qa-store-upsert-');
  const libraryStore = createLibraryStore(fx.appPaths);
  const qaStore = createQaSessionStore(() => libraryStore.getDatabase());
  try {
    // 写入 120 条消息，验证彻底解除旧版 40 条消息上限，且保留完整字段并脱敏附件内联大字段。
    const messages: DocumentChatMessage[] = Array.from({ length: 120 }, (_, idx) =>
      makeMessage(
        `msg-${idx}`,
        idx % 2 === 0 ? 'user' : 'assistant',
        idx % 2 === 0 ? `第 ${idx} 个问题：关于误差收敛` : `第 ${idx} 个回答：证明如下`,
        {
          createdAt: 1_700_000_000_000 + idx * 1000,
          thinking: idx % 2 === 1 ? `思考链 #${idx}` : undefined,
          thinkingDurationMs: idx % 2 === 1 ? 1234 + idx : undefined,
          modelId: idx % 2 === 1 ? 'gpt-5' : undefined,
          modelLabel: idx % 2 === 1 ? 'GPT-5' : undefined,
          renderMode: idx % 2 === 1 ? 'markdown' : undefined,
          citations: idx === 1 ? [{ index: 1, documentKey: 'native-library:paper-1', paperTitle: 'Paper 1', page: 4, quote: 'quote' } as never] : undefined,
          retrievalTrace: idx === 1 ? {
            mode: 'adaptive',
            roundsUsed: 2,
            maxRounds: 4,
            toolCallCount: 3,
            totalEvidenceCount: 5,
            totalDurationMs: 2100,
            steps: [],
            roundNotes: [],
          } : undefined,
          attachments: idx === 0
            ? [{
                id: 'att-1',
                kind: 'image',
                name: 'fig1.png',
                mimeType: 'image/png',
                filePath: 'C:\\tmp\\fig1.png',
                size: 2048,
                dataUrl: 'data:image/png;base64,AAAA_SHOULD_BE_STRIPPED',
                textContent: 'INLINE_TEXT_SHOULD_BE_STRIPPED',
              }]
            : undefined,
        },
      ),
    );

    const saved = qaStore.upsertSession(
      {
        id: 'sess-120',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-1',
        title: '长对话压测',
        ragScopeMode: 'current',
        ragScopePaperIds: [],
        presetId: 'preset-1',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_200_000,
        messages,
      },
      { pruneRemovedMessages: true },
    );

    assert.equal(saved.messages.length, 120);
    assert.equal(saved.messageCount, 120);
    assert.equal(saved.messages[0].attachments?.[0]?.filePath, 'C:\\tmp\\fig1.png');
    assert.equal(saved.messages[0].attachments?.[0]?.dataUrl, undefined);
    assert.equal(saved.messages[0].attachments?.[0]?.textContent, undefined);
    assert.equal(saved.messages[1].thinking, '思考链 #1');
    assert.equal(saved.messages[1].thinkingDurationMs, 1235);
    assert.equal(saved.messages[1].citations?.[0]?.documentKey, 'native-library:paper-1');
    assert.equal(saved.messages[1].retrievalTrace?.roundsUsed, 2);

    // 1) 仅更新会话元数据（不传 messages），严禁触发 ON DELETE CASCADE 清空子消息。
    qaStore.upsertSession(
      {
        id: 'sess-120',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-1',
        title: '长对话压测（重命名）',
        ragScopeMode: 'current',
        ragScopePaperIds: [],
        presetId: 'preset-2',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_300_000,
      },
      { pruneRemovedMessages: false },
    );

    const afterMetaUpdate = qaStore.getSession('sess-120');
    assert.equal(afterMetaUpdate?.title, '长对话压测（重命名）');
    assert.equal(afterMetaUpdate?.presetId, 'preset-2');
    assert.equal(afterMetaUpdate?.messages.length, 120, 'metadata-only upsert must preserve all child messages');

    // 1b) 显式传入 presetId: null 可清空 preset_id，未传 presetId 时保留既有值。
    qaStore.upsertSession(
      {
        id: 'sess-120',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-1',
        title: '长对话压测（重命名）',
        presetId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_310_000,
      },
      { pruneRemovedMessages: false },
    );
    assert.equal(qaStore.getSession('sess-120')?.presetId, null, 'explicit presetId: null must clear preset_id');
    qaStore.upsertSession(
      {
        id: 'sess-120',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-1',
        title: '长对话压测（重命名）',
        presetId: 'preset-2',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_320_000,
      },
      { pruneRemovedMessages: false },
    );
    assert.equal(qaStore.getSession('sess-120')?.presetId, 'preset-2');

    // 2) 更新部分消息且 pruneRemovedMessages=false，验证幂等更新且其余消息完好。
    qaStore.upsertSession(
      {
        id: 'sess-120',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-1',
        title: '长对话压测（重命名）',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_350_000,
        messages: [
          makeMessage('msg-0', 'user', '第 0 个问题（已修订）', { createdAt: 1_700_000_000_000 }),
        ],
      },
      { pruneRemovedMessages: false },
    );
    const afterPartial = qaStore.getSession('sess-120');
    assert.equal(afterPartial?.messages.length, 120);
    assert.equal(afterPartial?.messages[0].content, '第 0 个问题（已修订）');

    // 3) 显式删掉最后一条消息并设置 pruneRemovedMessages=true，验证精确裁剪。
    const trimmed = messages.slice(0, 119);
    qaStore.upsertSession(
      {
        id: 'sess-120',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-1',
        title: '长对话压测（重命名）',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_400_000,
        messages: trimmed,
      },
      { pruneRemovedMessages: true },
    );
    const afterPrune = qaStore.getSession('sess-120');
    assert.equal(afterPrune?.messages.length, 119);

    // 4) 验证主库 libraryStore.save() 不会影响 qa_sessions / qa_messages。
    const currentLibrary = libraryStore.load();
    libraryStore.save(currentLibrary);
    const afterLibrarySave = qaStore.getSession('sess-120');
    assert.equal(afterLibrarySave?.messages.length, 119, 'libraryStore.save must not clear qa_sessions/qa_messages');
  } finally {
    libraryStore.close();
    await fx.dispose();
  }
});

test('global vs paper session isolation, IPC commands, rename/delete, and cross-session keyword search', async () => {
  const fx = await createAppFixture('qa-store-search-');
  const libraryStore = createLibraryStore(fx.appPaths);
  const qaSessionStore = createQaSessionStore(() => libraryStore.getDatabase());
  const commands = createQaSessionCommands({ qaSessionStore });
  try {
    commands.qa_sessions_upsert({
      session: {
        id: 'paper-a-1',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-a',
        title: 'Transformer 注意力机制推导',
        ragScopeMode: 'current',
        ragScopePaperIds: [],
        createdAt: 1000,
        updatedAt: 2000,
        messages: [
          makeMessage('pa-m1', 'user', '为什么缩放点积注意力要除以 sqrt(d_k)？', { createdAt: 1100 }),
          makeMessage('pa-m2', 'assistant', '避免大维度下点积方差过大导致 softmax 梯度消失，减少优化误差。', { createdAt: 1200 }),
        ],
      },
    });
    commands.qa_sessions_upsert({
      session: {
        id: 'paper-b-1',
        scopeType: 'paper',
        workspaceId: 'native-library:paper-b',
        title: 'Diffusion Schedule 讨论',
        ragScopeMode: 'current',
        ragScopePaperIds: [],
        createdAt: 1500,
        updatedAt: 2500,
        messages: [
          makeMessage('pb-m1', 'user', 'DDIM 采样如何减小 KL 散度？', { createdAt: 1600 }),
          makeMessage('pb-m2', 'assistant', '通过非马尔可夫前向过程保持边缘分布一致，显著加速推理。', { createdAt: 1700 }),
        ],
      },
    });
    commands.qa_sessions_upsert({
      session: {
        id: 'global-1',
        scopeType: 'global',
        workspaceId: null,
        title: '跨文献对比：强化学习与对齐',
        ragScopeMode: 'selected',
        ragScopePaperIds: ['paper-a', 'paper-b'],
        createdAt: 1800,
        updatedAt: 3000,
        messages: [
          makeMessage('g-m1', 'user', '比较 PPO 与 GRPO 在 RL 训练中的优势', { createdAt: 1900 }),
          makeMessage('g-m2', 'assistant', 'GRPO 去掉了独立 critic 模型，组内归一化降低显存与方差。', { createdAt: 2000 }),
        ],
      },
    });

    // 单篇 vs 全局隔离
    const paperAList = commands.qa_sessions_list({ scopeType: 'paper', workspaceId: 'native-library:paper-a', includeMessages: true });
    assert.deepEqual(paperAList.map((s: DocumentChatSession) => s.id), ['paper-a-1']);

    const paperBList = commands.qa_sessions_list({ scopeType: 'paper', workspaceId: 'native-library:paper-b', includeMessages: true });
    assert.deepEqual(paperBList.map((s: DocumentChatSession) => s.id), ['paper-b-1']);

    const globalList = commands.qa_sessions_list({ scopeType: 'global', includeMessages: true });
    assert.deepEqual(globalList.map((s: DocumentChatSession) => s.id), ['global-1']);
    assert.equal(globalList[0].workspaceId, null);
    assert.deepEqual(globalList[0].ragScopePaperIds, ['paper-a', 'paper-b']);

    const allList = commands.qa_sessions_list({ scopeType: 'all', includeMessages: false });
    assert.deepEqual(allList.map((s: DocumentChatSession) => s.id), ['global-1', 'paper-b-1', 'paper-a-1']);
    assert.equal(allList[0].messageCount, 2);

    // 跨会话关键词搜索：标题、长正文、中文 2 字短词、英文 2 字缩写、范围过滤
    const byTitle = commands.qa_sessions_search({ query: 'Transformer', scopeType: 'all' });
    assert.equal(byTitle.length, 1);
    assert.equal(byTitle[0].session.id, 'paper-a-1');
    assert.equal(byTitle[0].matchedIn, 'title');

    const byChineseShort = commands.qa_sessions_search({ query: '误差', scopeType: 'all' });
    assert.equal(byChineseShort.length, 1);
    assert.equal(byChineseShort[0].session.id, 'paper-a-1');
    assert.equal(byChineseShort[0].matchedIn, 'message');
    assert.ok(byChineseShort[0].matchedSnippet.includes('误差'));

    const byEnglishShortKL = commands.qa_sessions_search({ query: 'KL', scopeType: 'all' });
    assert.equal(byEnglishShortKL.length, 1);
    assert.equal(byEnglishShortKL[0].session.id, 'paper-b-1');

    const byEnglishShortRL = commands.qa_sessions_search({ query: 'RL', scopeType: 'global' });
    assert.equal(byEnglishShortRL.length, 1);
    assert.equal(byEnglishShortRL[0].session.id, 'global-1');

    // 跨标题+正文多词 AND 检索（Transformer 在标题，softmax 在消息正文）
    const byCrossField = commands.qa_sessions_search({ query: 'Transformer softmax', scopeType: 'all' });
    assert.equal(byCrossField.length, 1);
    assert.equal(byCrossField[0].session.id, 'paper-a-1');
    assert.equal(byCrossField[0].matchedIn, 'both');

    // 在 paper-a 范围搜 paper-b 关键词必须为空
    const scopedMiss = commands.qa_sessions_search({
      query: 'DDIM',
      scopeType: 'paper',
      workspaceId: 'native-library:paper-a',
    });
    assert.equal(scopedMiss.length, 0);

    // 重命名后立即可被新标题检索到，且不丢消息
    const renamed = commands.qa_sessions_rename({ sessionId: 'paper-a-1', title: '稀疏注意力深度笔记' });
    assert.equal(renamed?.title, '稀疏注意力深度笔记');
    const renamedFull = commands.qa_sessions_get({ sessionId: 'paper-a-1' });
    assert.equal(renamedFull?.messages.length, 2);
    const searchRenamed = commands.qa_sessions_search({ query: '稀疏注意力', scopeType: 'all' });
    assert.equal(searchRenamed.length, 1);
    assert.equal(searchRenamed[0].session.id, 'paper-a-1');

    // 删除会话后级联清除消息与 FTS
    const deleted = commands.qa_sessions_delete({ sessionId: 'paper-b-1' });
    assert.equal(deleted.deleted, true);
    assert.equal(commands.qa_sessions_get({ sessionId: 'paper-b-1' }), null);
    assert.equal(commands.qa_sessions_search({ query: 'DDIM', scopeType: 'all' }).length, 0);
  } finally {
    libraryStore.close();
    await fx.dispose();
  }
});

test('localStorage -> SQLite one-time migration is idempotent, protects newer SQLite data, and stops writing QA sessions to localStorage', async () => {
  const originalStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const storage = new FakeStorage();
  installStorage(storage);
  invalidatePaperHistoryCache();
  resetQaSessionsMigrationStateForTest();

  const fx = await createAppFixture('qa-store-migrate-');
  const libraryStore = createLibraryStore(fx.appPaths);
  const qaStore = createQaSessionStore(() => libraryStore.getDatabase());

  try {
    // 1) v1 旧键含 1 个会话（较旧版本）
    storage.setItem(
      'paper-reader-paper-history-v1',
      JSON.stringify({
        'native-library:p1': makeHistoryRecord('native-library:p1', {
          qaSessions: [
            {
              id: 'shared-s1',
              title: '旧版标题',
              createdAt: 1000,
              updatedAt: 2000,
              messages: [makeMessage('m1', 'user', '旧消息', { createdAt: 1000 })],
            },
          ],
        }),
      }),
    );

    // 2) v2 分片：p1 更新了 shared-s1；p2 未出现在 index-v2 中（孤儿分片也应被扫描）；
    //    p3 只有空白会话（应跳过）；shared-s1 还包含空 assistant 占位（应剥离）。
    storage.setItem(
      'paper-reader-paper-history-index-v2',
      JSON.stringify({ 'native-library:p1': 5000 }),
    );
    storage.setItem(
      'paper-reader-paper-history-v2:native-library:p1',
      JSON.stringify(
        makeHistoryRecord('native-library:p1', {
          selectedQaSessionId: 'shared-s1',
          qaSessions: [
            {
              id: 'shared-s1',
              title: '新版标题',
              createdAt: 1000,
              updatedAt: 5000,
              messages: [
                makeMessage('m1', 'user', '旧消息', { createdAt: 1000 }),
                makeMessage('m2', 'assistant', '回答内容', { createdAt: 2000 }),
                makeMessage('m-empty', 'assistant', '   ', { createdAt: 2100 }),
              ],
            },
          ],
        }),
      ),
    );
    storage.setItem(
      'paper-reader-paper-history-v2:native-library:p2',
      JSON.stringify(
        makeHistoryRecord('native-library:p2', {
          qaSessions: [
            {
              id: 'orphan-s2',
              title: '未登记分片会话',
              createdAt: 3000,
              updatedAt: 4000,
              messages: [makeMessage('m-p2', 'user', '孤儿分片问题', { createdAt: 3000 })],
            },
          ],
        }),
      ),
    );
    storage.setItem(
      'paper-reader-paper-history-v2:native-library:p3',
      JSON.stringify(
        makeHistoryRecord('native-library:p3', {
          qaSessions: [
            {
              id: 'blank-s3',
              title: '新对话',
              createdAt: 3000,
              updatedAt: 3000,
              messages: [],
            },
          ],
        }),
      ),
    );

    const collected = collectLegacyLocalStorageQaSessions();
    assert.equal(collected.length, 2, 'should collect p1 (deduped) and orphan p2 while skipping blank p3');
    const p1Collected = collected.find((item) => item.id === 'shared-s1');
    assert.equal(p1Collected?.title, '新版标题');
    assert.equal(p1Collected?.messages.length, 2, 'empty assistant placeholder must be stripped');

    // 执行首次迁移
    let importCallCount = 0;
    const firstRun = await ensureQaSessionsMigratedToSqlite({
      isAvailable: () => true,
      importBatch: async (sessions, conflictStrategy) => {
        importCallCount += 1;
        return qaStore.importSessionsBatch({ sessions, conflictStrategy });
      },
    });
    assert.equal(firstRun.alreadyDone, false);
    assert.equal(firstRun.importedCount, 2);
    assert.equal(importCallCount, 1);
    assert.equal(isQaSessionsMigratedToSqlite(), true);
    assert.ok(storage.getItem(PAPER_QA_SQLITE_MIGRATION_KEY));
    // 只读兜底：原 localStorage 分片未被删除
    assert.ok(storage.getItem('paper-reader-paper-history-v2:native-library:p1'));

    // 再次调用应直接命中迁移标记，不触发任何 IPC
    const secondRun = await ensureQaSessionsMigratedToSqlite({
      isAvailable: () => true,
      importBatch: async (sessions, conflictStrategy) => {
        importCallCount += 1;
        return qaStore.importSessionsBatch({ sessions, conflictStrategy });
      },
    });
    assert.equal(secondRun.alreadyDone, true);
    assert.equal(importCallCount, 1);

    // 冲突保护：在 SQLite 中更新 shared-s1（更新时间戳 + 追加新消息），即使清掉迁移标记重跑也不会被旧 localStorage 覆盖
    qaStore.upsertSession({
      id: 'shared-s1',
      scopeType: 'paper',
      workspaceId: 'native-library:p1',
      title: 'SQLite 最新标题',
      createdAt: 1000,
      updatedAt: 99_999,
      messages: [
        makeMessage('m1', 'user', '旧消息', { createdAt: 1000 }),
        makeMessage('m2', 'assistant', '回答内容', { createdAt: 2000 }),
        makeMessage('m3', 'user', 'SQLite 新增追问', { createdAt: 99_999 }),
      ],
    });

    clearQaSessionsMigratedFlag();
    resetQaSessionsMigrationStateForTest();
    const rerunAfterReset = await ensureQaSessionsMigratedToSqlite({
      isAvailable: () => true,
      importBatch: async (sessions, conflictStrategy) =>
        qaStore.importSessionsBatch({ sessions, conflictStrategy }),
    });
    assert.equal(rerunAfterReset.importedCount, 0);
    assert.equal(rerunAfterReset.updatedCount, 0);
    assert.equal(rerunAfterReset.skippedCount, 2);

    const protectedSession = qaStore.getSession('shared-s1');
    assert.equal(protectedSession?.title, 'SQLite 最新标题');
    assert.equal(protectedSession?.messages.length, 3, 'newer SQLite session must never be overwritten by legacy localStorage');

    // 迁移完成后，savePaperHistory 不再将 QA 会话正文写入 localStorage，但保留轻态阅读状态和 selectedQaSessionId
    invalidatePaperHistoryCache();
    savePaperHistory(
      makeHistoryRecord('native-library:p1', {
        selectedQaSessionId: 'shared-s1',
        selectedQaPresetId: 'preset-new',
        qaSessions: [
          {
            id: 'shared-s1',
            title: '不应写入 localStorage',
            createdAt: 1000,
            updatedAt: 100_000,
            messages: [makeMessage('m-big', 'assistant', 'X'.repeat(5000))],
          },
        ],
      }),
    );

    const rawShard = storage.getItem('paper-reader-paper-history-v2:native-library:p1');
    assert.ok(rawShard);
    const parsedShard = JSON.parse(rawShard);
    assert.deepEqual(parsedShard.qaSessions, [], 'qaSessions must not be persisted to localStorage after SQLite migration');
    assert.equal(parsedShard.selectedQaSessionId, 'shared-s1');
    assert.equal(parsedShard.selectedQaPresetId, 'preset-new');
    assert.equal(parsedShard.annotations.length, 1);
    assert.ok(parsedShard.pdfScrollPositions['local:C:\\papers\\a.pdf']);

    invalidatePaperHistoryCache();
    const reloaded = loadPaperHistory('native-library:p1');
    assert.equal(reloaded?.selectedQaSessionId, 'shared-s1', 'selectedQaSessionId must survive reload even when localStorage qaSessions is empty');
  } finally {
    libraryStore.close();
    clearQaSessionsMigratedFlag();
    resetQaSessionsMigrationStateForTest();
    invalidatePaperHistoryCache();
    restoreStorage(originalStorage);
    await fx.dispose();
  }
});

test('.pqbackup export and import round-trip preserves QA sessions/messages and remaps standalone paths & paper IDs consistently', async () => {
  const src = await createAppFixture('qa-backup-src-');
  const dst = await createAppFixture('qa-backup-dst-');
  const password = 'paperquay-batch3b-backup-password';

  const srcLibraryStore = createLibraryStore(src.appPaths);
  const srcQaStore = createQaSessionStore(() => srcLibraryStore.getDatabase());
  try {
    createMinimalNotesDb(src.appPaths.notesDatabasePath);

    // 构造真实源库 PDF 文件并回拨 mtime，避免触发 FILE_UNSTABLE_AT_EXPORT
    const paper1Pdf = path.join(src.storageDir, 'paper-one.pdf');
    const standalonePdf = path.join(src.storageDir, 'standalone-note.pdf');
    const attachedImg = path.join(src.appPaths.remotePdfDownloadDir, 'clip.png');
    await mkdir(path.dirname(attachedImg), { recursive: true });
    writeFileSync(paper1Pdf, '%PDF-1.4\npaper-1\n');
    writeFileSync(standalonePdf, '%PDF-1.4\nstandalone\n');
    writeFileSync(attachedImg, 'PNG_DATA');
    const past = new Date(Date.now() - 60_000);
    utimesSync(paper1Pdf, past, past);
    utimesSync(standalonePdf, past, past);
    utimesSync(attachedImg, past, past);

    const lib = srcLibraryStore.load();
    lib.settings.storageDir = src.storageDir;
    lib.settings.translatedPdfDir = src.translatedPdfDir;
    lib.papers = [
      {
        id: 'paper-1',
        title: 'Attention Paper',
        authors: [],
        keywords: [],
        tags: [],
        categoryIds: [],
        attachments: [
          {
            id: 'att-paper-1',
            paperId: 'paper-1',
            kind: 'pdf',
            storedPath: paper1Pdf,
            relativePath: 'paper-one.pdf',
            fileName: 'paper-one.pdf',
            mimeType: 'application/pdf',
            fileSize: 17,
            missing: false,
            createdAt: 1000,
          },
        ],
        importedAt: 1000,
        updatedAt: 1000,
        sortOrder: 0,
      },
      {
        id: 'paper-2',
        title: 'Diffusion Paper',
        authors: [],
        keywords: [],
        tags: [],
        categoryIds: [],
        attachments: [
          {
            id: 'att-paper-2',
            paperId: 'paper-2',
            kind: 'pdf',
            storedPath: standalonePdf,
            relativePath: 'standalone-note.pdf',
            fileName: 'standalone-note.pdf',
            mimeType: 'application/pdf',
            fileSize: 20,
            missing: false,
            createdAt: 1000,
          },
        ],
        importedAt: 1000,
        updatedAt: 1000,
        sortOrder: 1,
      },
    ];
    srcLibraryStore.save(lib);

    // 写入 3 类典型会话：文库单篇、独立路径单篇、全局跨文献
    srcQaStore.upsertSession({
      id: 'bk-paper-1',
      scopeType: 'paper',
      workspaceId: 'native-library:paper-1',
      title: '文库论文问答',
      ragScopeMode: 'current',
      ragScopePaperIds: [],
      presetId: 'preset-main',
      createdAt: 1000,
      updatedAt: 2000,
      messages: [
        makeMessage('bk-m1', 'user', '核心贡献是什么？', { createdAt: 1100 }),
        makeMessage('bk-m2', 'assistant', '提出全注意力架构。', {
          createdAt: 1200,
          thinking: '核对摘要与结论',
          thinkingDurationMs: 800,
          citations: [{ index: 1, documentKey: 'native-library:paper-1', paperTitle: 'Attention Paper', page: 1 } as never],
        }),
      ],
    });
    srcQaStore.upsertSession({
      id: 'bk-standalone',
      scopeType: 'paper',
      workspaceId: `standalone:${standalonePdf}`,
      title: '独立文件问答',
      ragScopeMode: 'current',
      ragScopePaperIds: [],
      createdAt: 1500,
      updatedAt: 2500,
      messages: [
        makeMessage('bk-m3', 'user', '解释图表含义', {
          createdAt: 1600,
          attachments: [{ id: 'a1', kind: 'image', name: 'clip.png', mimeType: 'image/png', size: 8, filePath: attachedImg }],
        }),
        makeMessage('bk-m4', 'assistant', '图表展示了消融实验结果。', {
          createdAt: 1700,
          citations: [{ index: 1, documentKey: `standalone:${standalonePdf}`, paperTitle: 'standalone-note.pdf', page: 2 } as never],
        }),
      ],
    });
    srcQaStore.upsertSession({
      id: 'bk-global',
      scopeType: 'global',
      workspaceId: null,
      title: '两篇论文横向对比',
      ragScopeMode: 'selected',
      ragScopePaperIds: ['paper-1', 'paper-2'],
      createdAt: 2000,
      updatedAt: 3000,
      messages: [
        makeMessage('bk-m5', 'user', '比较 paper-1 与 paper-2 的计算复杂度', { createdAt: 2100 }),
      ],
    });

    const packagePath = path.join(src.userDataDir, 'export.pqbackup');
    const srcContext = {
      appPaths: src.appPaths,
      store: srcLibraryStore,
      ragStore: { available: false },
    };

    const exported = await runBackupExport(srcContext, {
      destinationPath: packagePath,
      password,
      options: {
        preset: 'daily',
        includeRag: false,
        includeDerived: false,
        includeVault: false,
        includePdfs: true,
        includeRendererState: true,
      },
      rendererState: {
        [PAPER_QA_SQLITE_MIGRATION_KEY]: JSON.stringify({ version: 1, migratedAt: 3000 }),
      },
    });
    assert.equal(exported.counts.qaSessions, 3);
    assert.equal(exported.counts.qaMessages, 5);

    // 校验 inspect 摘要计数
    const inspected = await inspectBackupPackage({ packagePath, password });
    assert.equal(inspected.manifestSummary.counts.qaSessions, 3);
    assert.equal(inspected.manifestSummary.counts.qaMessages, 5);

    // 执行导入暂存 + 恢复应用到全新目标目录
    const staged = await stageBackupImport(
      dst.appPaths,
      {
        packagePath,
        password,
        targets: {
          libraryStorageDir: dst.storageDir,
          translatedPdfDir: dst.translatedPdfDir,
          mineruCacheDir: dst.appPaths.mineruCacheDir,
          remotePdfDownloadDir: dst.appPaths.remotePdfDownloadDir,
          notesVaultDir: '',
        },
        authorizedTargets: [
          dst.storageDir,
          dst.translatedPdfDir,
          dst.appPaths.mineruCacheDir,
          dst.appPaths.remotePdfDownloadDir,
        ],
        currentRendererState: {},
      },
    );
    assert.equal(staged.ok, true);

    const applied = await applyPendingBackupRestore(dst.appPaths);
    assert.equal(applied.restored, true);

    // 打开恢复后的 SQLite 验证所有会话、消息、路径重映射和全文搜索
    const restoredQaStore = createQaSessionStore({ databasePath: dst.appPaths.libraryDatabasePath });
    try {
      const restoredAll = restoredQaStore.listSessions({ scopeType: 'all', includeMessages: true });
      assert.equal(restoredAll.length, 3);

      const restoredPaper1 = restoredQaStore.getSession('bk-paper-1');
      assert.equal(restoredPaper1?.workspaceId, 'native-library:paper-1');
      assert.equal(restoredPaper1?.messages.length, 2);
      assert.equal(restoredPaper1?.messages[1].thinking, '核对摘要与结论');
      assert.equal(restoredPaper1?.messages[1].citations?.[0]?.documentKey, 'native-library:paper-1');

      const restoredGlobal = restoredQaStore.getSession('bk-global');
      assert.equal(restoredGlobal?.scopeType, 'global');
      assert.equal(restoredGlobal?.workspaceId, null);
      assert.deepEqual(restoredGlobal?.ragScopePaperIds, ['paper-1', 'paper-2']);

      const restoredStandalone = restoredQaStore.getSession('bk-standalone');
      assert.ok(restoredStandalone);
      assert.ok(
        restoredStandalone.workspaceId?.startsWith(`standalone:${dst.storageDir}`),
        `expected standalone workspaceId to remap into dst.storageDir, got: ${restoredStandalone.workspaceId}`,
      );
      assert.equal(
        restoredStandalone.messages[0].attachments?.[0]?.filePath,
        path.join(dst.appPaths.remotePdfDownloadDir, 'clip.png'),
      );
      assert.ok(
        restoredStandalone.messages[1].citations?.[0]?.documentKey?.startsWith(`standalone:${dst.storageDir}`),
        `expected citation documentKey to remap into dst.storageDir, got: ${restoredStandalone.messages[1].citations?.[0]?.documentKey}`,
      );

      // 恢复后全文检索可用
      const searchHits = restoredQaStore.searchSessions({ query: '消融实验', scopeType: 'all' });
      assert.equal(searchHits.length, 1);
      assert.equal(searchHits[0].session.id, 'bk-standalone');
    } finally {
      restoredQaStore.close();
    }
  } finally {
    srcLibraryStore.close();
    await src.dispose();
    await dst.dispose();
  }
});
