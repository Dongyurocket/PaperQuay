import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { LIBRARY_SCHEMA_VERSION } = require('../electron/backend/libraryDatabaseStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createKnowledgeGraphCommands } = require('../electron/backend/knowledgeGraphCommands.cjs');
const {
  MIGRATED_RELATION_STORE_SUFFIX,
  RELATION_STORE_FILE,
  listRelations,
  migratedRelationStorePath,
  readLegacyRelationText,
  readRelationStore,
  relationStorePath,
} = require('../electron/backend/graphRelationStore.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

/**
 * @param {string} prefix
 */
function createTempFixture(prefix) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), prefix));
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
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

/**
 * @param {string} paperId
 * @param {string} [title]
 */
function makePaper(paperId, title = `Paper ${paperId}`) {
  return {
    id: paperId,
    title,
    titleZh: null,
    year: '2025',
    publication: 'Test Journal',
    doi: null,
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: 1000,
    updatedAt: 1000,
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
    tier: null,
    ragEnabled: true,
  };
}

/**
 * @param {string} script
 * @param {string[]} args
 * @returns {Promise<{ stdout: string; stderr: string }>}
 */
function runChildNode(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, ...args], {
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Child exited with code ${code}: ${stderr || stdout}`));
      }
    });
  });
}

const legacySnapshot = JSON.stringify({
  version: 1, relations: [{ id: 'old', source: 'paper:1', target: 'paper:2', label: '旧关系' }],
});

function legacyReadFixture(t, faults, contents = legacySnapshot) {
  const fx = createTempFixture('paperquay-legacy-relation-read-');
  t.after(fx.cleanup);
  const file = relationStorePath(fx.appPaths);
  writeFileSync(file, contents);
  const errors = faults.map(([code, syscall]) =>
    Object.assign(new Error(`${syscall} ${code}`), { code, syscall, path: file }));
  let attempts = 0;
  t.mock.method(fs, 'readFileSync', (target, options) => {
    if (target === file) {
      const error = errors[attempts++];
      if (error) throw error;
    }
    return readFileSync(target, options);
  });
  return {
    file, errors, contents, attempts: () => attempts,
    readStore: () => readRelationStore(fx.appPaths, { readOnly: true }),
  };
}

test('legacy relation store recovers from transient Windows open denials', t => {
  const fx = legacyReadFixture(t, [['EPERM', 'open'], ['EBUSY', 'open']]);
  if (process.platform === 'win32') {
    const store = fx.readStore();
    assert.deepEqual(store.relations.map(rel => [rel.id, rel.label]), [['old', '旧关系']]);
    assert.equal(fx.attempts(), 3);
  } else {
    assert.throws(fx.readStore, { code: 'GRAPH_RELATION_STORE_UNREADABLE', cause: fx.errors[0] });
    assert.equal(fx.attempts(), 1);
  }
  assert.equal(readFileSync(fx.file, 'utf8'), fx.contents);
  assert.deepEqual(readdirSync(path.dirname(fx.file)), [RELATION_STORE_FILE]);
});

test('legacy relation store reopens a briefly missing Windows snapshot', t => {
  const fx = legacyReadFixture(t, [['ENOENT', 'open']]);
  const store = fx.readStore();
  const expectedAttempts = process.platform === 'win32' ? 2 : 1;
  assert.equal(fx.attempts(), expectedAttempts);
  assert.deepEqual(store.relations.map(rel => [rel.id, rel.label]),
    process.platform === 'win32' ? [['old', '旧关系']] : []);
  assert.equal(readFileSync(fx.file, 'utf8'), fx.contents);
  assert.deepEqual(readdirSync(path.dirname(fx.file)), [RELATION_STORE_FILE]);
});

test('legacy relation text preserves the first persistent open error and reports each retry', t => {
  const fx = legacyReadFixture(t, [
    ['ENOENT', 'open'], ['EPERM', 'open'], ['EBUSY', 'open'], ['EPERM', 'open'],
  ]);
  const retries = [];
  assert.throws(() => readLegacyRelationText(fx.file, retry => retries.push(retry)), error => error === fx.errors[0]);
  const expectedRetries = process.platform === 'win32' ? 3 : 0;
  assert.equal(fx.attempts(), expectedRetries + 1);
  assert.deepEqual(retries, [
    { attempt: 1, delayMs: 0, error: fx.errors[0] },
    { attempt: 2, delayMs: 4, error: fx.errors[1] },
    { attempt: 3, delayMs: 4, error: fx.errors[2] },
  ].slice(0, expectedRetries));
});

for (const [code, syscall] of [['ENOENT', 'open'], ['EACCES', 'open'], ['EPERM', 'read'], ['EBUSY', 'read']]) {
  test(`legacy relation store handles ${code} during ${syscall} in one read`, t => {
    const faults = code === 'ENOENT'
      ? Array.from({ length: 4 }, () => [code, syscall])
      : [[code, syscall]];
    const fx = legacyReadFixture(t, faults);
    if (code === 'ENOENT') assert.deepEqual(fx.readStore(), { version: 1, relations: [] });
    else assert.throws(fx.readStore, { code: 'GRAPH_RELATION_STORE_UNREADABLE', cause: fx.errors[0] });
    const expectedAttempts = code === 'ENOENT' && process.platform === 'win32' ? 4 : 1;
    assert.equal(fx.attempts(), expectedAttempts);
  });
}

test('invalid legacy relation JSON is reported after one read and preserved on disk', t => {
  const fx = legacyReadFixture(t, [], '{"relations":[');
  assert.throws(fx.readStore, { code: 'GRAPH_RELATION_STORE_CORRUPT', backupPath: null });
  assert.equal(fx.attempts(), 1);
  assert.equal(readFileSync(fx.file, 'utf8'), fx.contents);
  assert.deepEqual(readdirSync(path.dirname(fx.file)), [RELATION_STORE_FILE]);
});

test('M3: incremental user_version migration upgrades legacy v1 library DB and creates graph_custom_relations', () => {
  const fx = createTempFixture('paperquay-m3-schema-');
  try {
    // Seed a real library DB, then roll it back to pre-M3 v1 state (user_version = 1, no graph_custom_relations).
    const initialStore = createLibraryStore(fx.appPaths);
    try {
      initialStore.savePaper(makePaper('p-legacy', 'Legacy Paper'));
    } finally {
      initialStore.close();
    }

    const raw = new DatabaseSync(fx.appPaths.libraryDatabasePath);
    try {
      raw.exec(`
        DROP TABLE IF EXISTS graph_custom_relations;
        PRAGMA user_version = 1;
      `);
      assert.equal(Number(raw.prepare('PRAGMA user_version').get()?.user_version), 1);
      assert.equal(
        raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'graph_custom_relations'").get(),
        undefined,
      );
    } finally {
      raw.close();
    }

    const store = createLibraryStore(fx.appPaths);
    try {
      const db = store.getDatabase();
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version) || 0;
      assert.equal(version, LIBRARY_SCHEMA_VERSION);
      assert.ok(LIBRARY_SCHEMA_VERSION >= 2);

      const table = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'graph_custom_relations'",
      ).get();
      assert.equal(table?.name, 'graph_custom_relations');

      // Existing paper row survived migration intact.
      const paper = store.getPaper('p-legacy');
      assert.equal(paper?.title, 'Legacy Paper');
    } finally {
      store.close();
    }
  } finally {
    fx.cleanup();
  }
});

test('M3: legacy JSON migrates once into SQLite, preserves all fields, creates .migrated.bak, and stays read-only when requested', () => {
  const fx = createTempFixture('paperquay-m3-migrate-');
  const store = createLibraryStore(fx.appPaths);
  try {
    store.savePaper(makePaper('p1', 'Alpha'));
    store.savePaper(makePaper('p2', 'Beta'));
    store.savePaper(makePaper('p3', 'Gamma'));

    const legacyPath = relationStorePath(fx.appPaths);
    const migratedPath = migratedRelationStorePath(fx.appPaths);
    assert.equal(path.basename(legacyPath), RELATION_STORE_FILE);
    assert.equal(path.basename(migratedPath), `${RELATION_STORE_FILE}${MIGRATED_RELATION_STORE_SUFFIX}`);

    writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        relations: [
          {
            id: 'rel-legacy-1',
            source: 'paper:p1',
            target: 'paper:p2',
            type: 'custom_relation',
            label: 'extends',
            description: 'Extends baseline formulation',
            weight: 0.88,
            direction: 'forward',
            relationType: 'method_lineage',
            confidence: 0.95,
            createdAt: 1700000001000,
            updatedAt: 1700000002000,
          },
          {
            id: 'rel-legacy-2',
            source: 'paper:p2',
            target: 'paper:p3',
            type: 'custom_relation',
            label: 'contrasts',
            description: 'Alternative solver',
            weight: 0.62,
            createdAt: 1700000003000,
            updatedAt: 1700000004000,
          },
          {
            id: 'rel-retired-ai',
            source: 'paper:p1',
            target: 'paper:p3',
            type: 'ai_suggested',
            label: 'old-ai-edge',
            confidence: 0.5,
          },
        ],
      }),
      'utf8',
    );

    // 1. Strict read-only inspection must read legacy JSON without modifying disk or migrating.
    const mtimeBefore = statSync(legacyPath).mtimeMs;
    const roList = listRelations(fx.appPaths, { readOnly: true });
    assert.equal(roList.length, 2);
    assert.equal(existsSync(legacyPath), true);
    assert.equal(existsSync(migratedPath), false);
    assert.equal(statSync(legacyPath).mtimeMs, mtimeBefore);

    // 2. First RW desktop access migrates into SQLite, filters retired AI relations, and archives to .migrated.bak.
    const commands = createKnowledgeGraphCommands({ appPaths: fx.appPaths, store });
    const migratedList = commands.knowledge_graph_list_relations();
    assert.equal(migratedList.length, 2);
    assert.equal(existsSync(legacyPath), false, 'legacy JSON must be renamed away after migration');
    assert.equal(existsSync(migratedPath), true, '.migrated.bak backup must be created');

    const aiBackups = readdirSync(fx.dataDir).filter((name) => name.includes('ai-suggested-backup-'));
    assert.equal(aiBackups.length, 1, 'retired AI relations must still be backed up before filtering');

    const rel1 = migratedList.find((/** @type {any} */ rel) => rel.id === 'rel-legacy-1');
    assert.ok(rel1);
    assert.equal(rel1.source, 'paper:p1');
    assert.equal(rel1.target, 'paper:p2');
    assert.equal(rel1.label, 'extends');
    assert.equal(rel1.description, 'Extends baseline formulation');
    assert.equal(rel1.weight, 0.88);
    assert.equal(rel1.createdAt, 1700000001000);
    assert.equal(rel1.updatedAt, 1700000002000);
    assert.equal(rel1.direction, 'forward');
    assert.equal(rel1.relationType, 'method_lineage');
    assert.equal(rel1.confidence, 0.95);

    // Verify SQLite table directly contains exact migrated rows.
    const dbCount = Number(
      store.getDatabase().prepare('SELECT COUNT(*) AS n FROM graph_custom_relations').get()?.n,
    );
    assert.equal(dbCount, 2);

    // Second access is a clean no-op with identical rows and no extra backups.
    const secondList = commands.knowledge_graph_list_relations();
    assert.equal(secondList.length, 2);
    assert.equal(
      readdirSync(fx.dataDir).filter((name) => name.includes('ai-suggested-backup-')).length,
      1,
    );
  } finally {
    store.close();
    fx.cleanup();
  }
});

test('M3: concurrent cross-process migration of the same legacy JSON produces zero duplicates and zero errors', async () => {
  const fx = createTempFixture('paperquay-m3-race-migrate-');
  const store = createLibraryStore(fx.appPaths);
  try {
    store.savePaper(makePaper('p1'));
    store.savePaper(makePaper('p2'));
    store.savePaper(makePaper('p3'));
  } finally {
    store.close();
  }

  try {
    writeFileSync(
      relationStorePath(fx.appPaths),
      JSON.stringify({
        version: 1,
        relations: [
          { id: 'r-m1', source: 'paper:p1', target: 'paper:p2', label: 'edge-1', weight: 0.7, createdAt: 100, updatedAt: 100 },
          { id: 'r-m2', source: 'paper:p2', target: 'paper:p3', label: 'edge-2', weight: 0.8, createdAt: 200, updatedAt: 200 },
        ],
      }),
      'utf8',
    );

    const storeModulePath = require.resolve('../electron/backend/graphRelationStore.cjs');
    const workerScript = [
      'const { listRelations } = require(process.argv[1]);',
      'const dataDir = process.argv[2];',
      'const dbPath = process.argv[3];',
      'const rows = listRelations({ dataDir, libraryDatabasePath: dbPath });',
      'process.stdout.write(JSON.stringify({ count: rows.length }));',
    ].join('\n');

    const results = await Promise.all([
      runChildNode(workerScript, [storeModulePath, fx.dataDir, fx.appPaths.libraryDatabasePath]),
      runChildNode(workerScript, [storeModulePath, fx.dataDir, fx.appPaths.libraryDatabasePath]),
      runChildNode(workerScript, [storeModulePath, fx.dataDir, fx.appPaths.libraryDatabasePath]),
    ]);

    for (const res of results) {
      assert.equal(JSON.parse(res.stdout).count, 2);
    }
    assert.equal(existsSync(relationStorePath(fx.appPaths)), false);
    assert.equal(existsSync(migratedRelationStorePath(fx.appPaths)), true);
    assert.equal(listRelations(fx.appPaths, { readOnly: true }).length, 2);
  } finally {
    fx.cleanup();
  }
});

test('M3: concurrent Desktop and MCP cross-process writes incur zero lost updates', async () => {
  const fx = createTempFixture('paperquay-m3-concurrent-');
  const store = createLibraryStore(fx.appPaths);
  const noteStore = createNoteStore(fx.appPaths);
  const desktopCount = 20;
  const mcpCount = 20;

  try {
    for (let i = 0; i < 45; i += 1) {
      store.savePaper(makePaper(`p-${i}`, `Paper ${i}`));
    }
    const note = noteStore.createNote({
      paperId: 'p-0',
      type: 'standalone',
      pageKind: 'paper-card',
      title: 'Shared Note',
      content: 'Note for concurrency check',
    });

    const commands = createKnowledgeGraphCommands({ appPaths: fx.appPaths, store });
    const desktopSeed = commands.knowledge_graph_create_relation({
      request: { source: 'paper:p-0', target: 'paper:p-1', label: 'desktop-init', weight: 0.5 },
    });
    const mcpSeed = commands.knowledge_graph_create_relation({
      request: { source: 'paper:p-1', target: 'paper:p-2', label: 'mcp-init', weight: 0.5 },
    });

    const mcpServicePath = require.resolve('../electron/mcp/knowledgeMcpService.cjs');
    const mcpWorkerScript = [
      'const { PaperQuayKnowledgeService } = require(process.argv[1]);',
      'const dataDir = process.argv[2];',
      'const mcpCount = Number(process.argv[3]);',
      'const mcpSeedId = process.argv[4];',
      'const mcpSeedUpdatedAt = Number(process.argv[5]);',
      'const noteId = process.argv[6];',
      '(async () => {',
      '  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => true });',
      '  try {',
      '    const batchItems = [];',
      '    for (let i = 0; i < 10; i += 1) {',
      '      batchItems.push({ source: `paper:p-${20 + i}`, target: `paper:p-${21 + i}`, label: `mcp-batch-${i}`, weight: 0.75 });',
      '    }',
      '    await service.manageGraphRelation({ action: "batch_create", relations: batchItems, allowWhileAppRunning: true });',
      '    for (let i = 10; i < mcpCount; i += 1) {',
      '      await service.manageGraphRelation({',
      '        action: "create",',
      '        source: `paper:p-${20 + i}`,',
      '        target: i === mcpCount - 1 ? `note:${noteId}` : `paper:p-${21 + i}`,',
      '        label: `mcp-single-${i}`,',
      '        weight: 0.8,',
      '        allowWhileAppRunning: true,',
      '      });',
      '    }',
      '    await service.manageGraphRelation({',
      '      action: "update",',
      '      relationId: mcpSeedId,',
      '      label: "mcp-updated",',
      '      expectedUpdatedAt: mcpSeedUpdatedAt,',
      '      allowWhileAppRunning: true,',
      '    });',
      '  } finally {',
      '    service.close();',
      '  }',
      '})().catch((err) => { console.error(err); process.exit(1); });',
    ].join('\n');

    // Run MCP child process concurrently with Desktop writes in this process.
    const mcpPromise = runChildNode(mcpWorkerScript, [
      mcpServicePath,
      fx.dataDir,
      String(mcpCount),
      mcpSeed.id,
      String(mcpSeed.updatedAt),
      note.id,
    ]);

    const desktopPromise = (async () => {
      for (let i = 0; i < desktopCount; i += 1) {
        commands.knowledge_graph_create_relation({
          request: {
            source: `paper:p-${i}`,
            target: `paper:p-${i + 2}`,
            label: `desktop-${i}`,
            weight: 0.65,
          },
        });
        await new Promise((resolve) => setImmediate(resolve));
      }
      commands.knowledge_graph_update_relation({
        relationId: desktopSeed.id,
        request: {
          label: 'desktop-updated',
          expectedUpdatedAt: desktopSeed.updatedAt,
        },
      });
    })();

    await Promise.all([mcpPromise, desktopPromise]);

    const allFromDesktop = commands.knowledge_graph_list_relations();
    const service = new PaperQuayKnowledgeService({ dataDir: fx.dataDir, isAppRunning: () => false });
    try {
      const allFromMcp = service.listGraphRelations({ limit: 200 });
      const expectedTotal = 2 + desktopCount + mcpCount;
      assert.equal(allFromDesktop.length, expectedTotal, 'Desktop must see every relation with zero lost updates');
      assert.equal(allFromMcp.total, expectedTotal, 'MCP must see every relation with zero lost updates');

      const labels = new Set(allFromDesktop.map((/** @type {any} */ rel) => rel.label));
      for (let i = 0; i < desktopCount; i += 1) {
        assert.ok(labels.has(`desktop-${i}`), `Missing desktop relation desktop-${i}`);
      }
      for (let i = 0; i < 10; i += 1) {
        assert.ok(labels.has(`mcp-batch-${i}`), `Missing MCP batch relation mcp-batch-${i}`);
      }
      for (let i = 10; i < mcpCount; i += 1) {
        assert.ok(labels.has(`mcp-single-${i}`), `Missing MCP single relation mcp-single-${i}`);
      }
      assert.equal(
        allFromDesktop.find((/** @type {any} */ rel) => rel.id === desktopSeed.id)?.label,
        'desktop-updated',
      );
      assert.equal(
        allFromDesktop.find((/** @type {any} */ rel) => rel.id === mcpSeed.id)?.label,
        'mcp-updated',
      );
    } finally {
      service.close();
    }
  } finally {
    noteStore.close();
    store.close();
    fx.cleanup();
  }
});

test('M3: stale expectedUpdatedAt throws GRAPH_RELATION_CONFLICT and preserves newer update; failed batch_create rolls back atomically', async () => {
  const fx = createTempFixture('paperquay-m3-conflict-');
  const store = createLibraryStore(fx.appPaths);
  let service = null;
  try {
    store.savePaper(makePaper('p1', 'Paper 1'));
    store.savePaper(makePaper('p2', 'Paper 2'));
    store.savePaper(makePaper('p3', 'Paper 3'));

    const commands = createKnowledgeGraphCommands({ appPaths: fx.appPaths, store });
    const created = commands.knowledge_graph_create_relation({
      request: {
        source: 'paper:p1',
        target: 'paper:p2',
        label: 'v1-label',
        description: 'initial',
        weight: 0.6,
      },
    });
    const staleVersion = created.updatedAt;

    // Desktop advances the relation to v2.
    const desktopUpdated = commands.knowledge_graph_update_relation({
      relationId: created.id,
      request: { label: 'desktop-v2', description: 'newer desktop edit', weight: 0.9 },
    });
    assert.ok(desktopUpdated.updatedAt > staleVersion);

    // Desktop update with stale expectedUpdatedAt must fail with GRAPH_RELATION_CONFLICT.
    assert.throws(
      () => commands.knowledge_graph_update_relation({
        relationId: created.id,
        request: { label: 'desktop-stale', expectedUpdatedAt: staleVersion },
      }),
      (/** @type {any} */ err) => (
        err?.code === 'GRAPH_RELATION_CONFLICT'
        && err?.details?.currentUpdatedAt === desktopUpdated.updatedAt
      ),
    );

    // MCP update and delete with stale expectedUpdatedAt must fail with GRAPH_RELATION_CONFLICT.
    service = new PaperQuayKnowledgeService({ dataDir: fx.dataDir, isAppRunning: () => true });
    await assert.rejects(
      () => service.manageGraphRelation({
        action: 'update',
        relationId: created.id,
        label: 'mcp-stale-overwrite',
        expectedUpdatedAt: staleVersion,
        allowWhileAppRunning: true,
      }),
      (/** @type {any} */ err) => (
        err?.code === 'GRAPH_RELATION_CONFLICT'
        && err?.details?.expectedUpdatedAt === staleVersion
        && err?.details?.currentUpdatedAt === desktopUpdated.updatedAt
      ),
    );

    await assert.rejects(
      () => service.manageGraphRelation({
        action: 'delete',
        relationId: created.id,
        expectedUpdatedAt: staleVersion,
        allowWhileAppRunning: true,
      }),
      (/** @type {any} */ err) => (
        err?.code === 'GRAPH_RELATION_CONFLICT'
        && err?.details?.currentUpdatedAt === desktopUpdated.updatedAt
      ),
    );

    // Newer desktop update must remain completely intact.
    const current = commands.knowledge_graph_list_relations().find((/** @type {any} */ rel) => rel.id === created.id);
    assert.equal(current?.label, 'desktop-v2');
    assert.equal(current?.description, 'newer desktop edit');
    assert.equal(current?.updatedAt, desktopUpdated.updatedAt);

    // Atomic batch_create rollback: item 0 is new & valid, item 1 collides with existing (p1 -> p2).
    await assert.rejects(
      () => service.manageGraphRelation({
        action: 'batch_create',
        relations: [
          { source: 'paper:p2', target: 'paper:p3', label: 'must-rollback', weight: 0.7 },
          { source: 'paper:p1', target: 'paper:p2', label: 'duplicate-pair', weight: 0.7 },
        ],
        allowWhileAppRunning: true,
      }),
      (/** @type {any} */ err) => err?.code === 'GRAPH_RELATION_CONFLICT',
    );
    const afterFailedBatch = commands.knowledge_graph_list_relations();
    assert.equal(afterFailedBatch.length, 1, 'failed batch_create must roll back item 0 atomically');
    assert.equal(afterFailedBatch[0].id, created.id);

    // Refreshing expectedUpdatedAt allows MCP update and delete to succeed.
    const mcpUpdated = /** @type {any} */ (await service.manageGraphRelation({
      action: 'update',
      relationId: created.id,
      label: 'mcp-v3',
      expectedUpdatedAt: desktopUpdated.updatedAt,
      allowWhileAppRunning: true,
    }));
    assert.equal(mcpUpdated.relation.label, 'mcp-v3');
    assert.ok(mcpUpdated.relation.updatedAt > desktopUpdated.updatedAt);

    const mcpDeleted = /** @type {any} */ (await service.manageGraphRelation({
      action: 'delete',
      relationId: created.id,
      expectedUpdatedAt: mcpUpdated.relation.updatedAt,
      allowWhileAppRunning: true,
    }));
    assert.equal(mcpDeleted.deleted, true);
    assert.equal(commands.knowledge_graph_list_relations().length, 0);
  } finally {
    service?.close();
    store.close();
    fx.cleanup();
  }
});
