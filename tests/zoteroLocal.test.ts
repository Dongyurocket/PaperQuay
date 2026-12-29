import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync, withTransaction } = require('../electron/backend/nodeSqlite.cjs');
const {
  getLocalZoteroTelemetry,
  listLocalCollections,
  listLocalCollectionItems,
  listLocalLibraryItems,
  getLocalItemsByKeys,
  resetLocalZoteroTelemetry,
  searchLocalLibraryItems,
} = require('../electron/backend/zoteroLocal.cjs');

function prefsString(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

async function createZoteroFixture(count: number) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-zotero-test-'));
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));

  try {
    withTransaction(db, () => {
      db.exec(`
        create table itemAttachments (itemID integer, parentItemID integer, contentType text, path text);
        create table items (itemID integer primary key, key text, itemTypeID integer, dateModified text);
        create table itemTypes (itemTypeID integer primary key, typeName text);
        create table fields (fieldID integer primary key, fieldName text);
        create table itemData (itemID integer, fieldID integer, valueID integer);
        create table itemDataValues (valueID integer primary key, value text);
        create table itemCreators (itemID integer, creatorID integer, orderIndex integer);
        create table creators (creatorID integer primary key, firstName text, lastName text);
        create table collections (collectionID integer primary key, key text, collectionName text, parentCollectionID integer);
        create table collectionItems (collectionID integer, itemID integer);
        create table deletedItems (itemID integer primary key, dateDeleted text);
      `);
      db.exec("insert into itemTypes values (1, 'journalArticle'), (2, 'attachment')");
      db.exec("insert into fields values (1, 'title'), (2, 'date')");
      db.exec("insert into collections values (10, 'COLL', 'Collection', null)");

      const insertItem = db.prepare("insert into items values (?, ?, ?, '2026-01-01')");
      const insertAttachment = db.prepare("insert into itemAttachments values (?, ?, 'application/pdf', ?)");
      const insertCollectionItem = db.prepare('insert into collectionItems values (10, ?)');
      const insertValue = db.prepare('insert into itemDataValues values (?, ?)');
      const insertTitle = db.prepare('insert into itemData values (?, 1, ?)');

      for (let index = 1; index <= count; index += 1) {
        const parentId = index;
        const attachmentId = 1000 + index;
        const parentKey = `PARENT_${index}`;
        const attachmentKey = `ATT_${index}`;
        const filename = `paper-${index}.pdf`;
        const storageDir = path.join(dataDir, 'storage', attachmentKey);

        mkdirSync(storageDir, { recursive: true });
        writeFileSync(path.join(storageDir, filename), '%PDF-1.7\n');

        insertItem.run(parentId, parentKey, 1);
        insertItem.run(attachmentId, attachmentKey, 2);
        insertAttachment.run(attachmentId, parentId, `storage:${filename}`);
        insertCollectionItem.run(parentId);
        insertValue.run(index, `Paper ${index}`);
        insertTitle.run(parentId, index);
      }

      db.exec("insert into deletedItems values (1001, '2026-01-02')");
    });
  } finally {
    db.close();
  }

  return dataDir;
}

async function createLinkedAttachmentFixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-zotero-test-'));
  const linkedBaseDir = mkdtempSync(path.join(tmpdir(), 'paperquay-zotero-linked-'));
  const fakeAppData = mkdtempSync(path.join(tmpdir(), 'paperquay-zotero-appdata-'));
  const profileDir = path.join(fakeAppData, 'Zotero', 'Zotero', 'Profiles', 'test.default');
  const linkedPdfPath = path.join(linkedBaseDir, 'nested', 'linked.pdf');
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));

  mkdirSync(path.dirname(linkedPdfPath), { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(linkedPdfPath, '%PDF-1.7\n');
  writeFileSync(
    path.join(profileDir, 'prefs.js'),
    [
      `user_pref("extensions.zotero.dataDir", "${prefsString(dataDir)}");`,
      `user_pref("extensions.zotero.baseAttachmentPath", "${prefsString(linkedBaseDir)}");`,
    ].join('\n') + '\n',
  );

  db.exec(`
    create table itemAttachments (itemID integer, parentItemID integer, contentType text, path text);
    create table items (itemID integer primary key, key text, itemTypeID integer, dateModified text);
    create table itemTypes (itemTypeID integer primary key, typeName text);
    create table fields (fieldID integer primary key, fieldName text);
    create table itemData (itemID integer, fieldID integer, valueID integer);
    create table itemDataValues (valueID integer primary key, value text);
    create table itemCreators (itemID integer, creatorID integer, orderIndex integer);
    create table creators (creatorID integer primary key, firstName text, lastName text);
    create table collections (collectionID integer primary key, key text, collectionName text, parentCollectionID integer);
    create table collectionItems (collectionID integer, itemID integer);
    create table deletedItems (itemID integer primary key, dateDeleted text);
  `);
  db.exec("insert into itemTypes values (1, 'journalArticle'), (2, 'attachment')");
  db.exec("insert into fields values (1, 'title'), (2, 'date')");
  db.exec("insert into collections values (10, 'COLL', 'Collection', null)");
  db.prepare('insert into items values (?, ?, 1, ?)').run(1, 'PARENT_LINKED', '2026-01-01');
  db.prepare('insert into items values (?, ?, 2, ?)').run(2, 'ATT_LINKED', '2026-01-01');
  db.prepare('insert into itemAttachments values (?, ?, ?, ?)').run(
    2,
    1,
    null,
    'attachments:nested/linked.pdf',
  );
  db.prepare('insert into collectionItems values (10, 1)').run();

  db.close();

  return { dataDir, fakeAppData, linkedBaseDir, linkedPdfPath };
}

test('local Zotero queries return all PDFs by default and still support explicit limits', async () => {
  const dataDir = await createZoteroFixture(405);

  try {
    const allItems = await listLocalLibraryItems({ dataDir });
    const limitedItems = await listLocalLibraryItems({ dataDir, limit: 10 });
    const collectionItems = await listLocalCollectionItems({ dataDir, collectionKey: 'COLL' });
    const collections = await listLocalCollections({ dataDir });

    assert.equal(allItems.length, 404);
    assert.equal(limitedItems.length, 10);
    assert.equal(collectionItems.length, 404);
    assert.equal(collections[0].itemCount, 404);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('local Zotero queries resolve linked attachment base paths and pdf extensions', async () => {
  const { dataDir, fakeAppData, linkedBaseDir, linkedPdfPath } = await createLinkedAttachmentFixture();
  const previousAppData = process.env.APPDATA;
  process.env.APPDATA = fakeAppData;

  try {
    const collectionItems = await listLocalCollectionItems({ dataDir, collectionKey: 'COLL' });
    const libraryItems = await listLocalLibraryItems({ dataDir });

    assert.equal(collectionItems.length, 1);
    assert.equal(collectionItems[0].localPdfPath, linkedPdfPath);
    assert.equal(collectionItems[0].attachmentFilename, 'linked.pdf');
    assert.equal(libraryItems.length, 1);
    assert.equal(libraryItems[0].localPdfPath, linkedPdfPath);
  } finally {
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(linkedBaseDir, { recursive: true, force: true });
    rmSync(fakeAppData, { recursive: true, force: true });
  }
});

test('local Zotero queries support getLocalItemsByKeys and searchLocalLibraryItems', async () => {
  const dataDir = await createZoteroFixture(20);

  try {
    const keysResult = await getLocalItemsByKeys({
      dataDir,
      itemKeys: ['PARENT_2', 'PARENT_5', 'UNKNOWN_KEY'],
    });
    assert.equal(keysResult.length, 2);
    assert.ok(keysResult.some((item: any) => item.itemKey === 'PARENT_2'));
    assert.ok(keysResult.some((item: any) => item.itemKey === 'PARENT_5'));

    const searchResult = await searchLocalLibraryItems({
      dataDir,
      query: 'Paper 15',
    });
    assert.equal(searchResult.length, 1);
    assert.equal(searchResult[0].title, 'Paper 15');

    const collectionSearchResult = await searchLocalLibraryItems({
      dataDir,
      collectionKey: 'COLL',
      query: 'Paper',
      limit: 5,
    });
    assert.equal(collectionSearchResult.length, 5);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

/**
 * Zotero 运行时用 WAL：新行先写入 -wal，主库文件不更新。这里保持写入连接
 * 打开（且关闭 autocheckpoint），模拟“未 checkpoint”的真实状态。
 */
function createWalZoteroFixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-zotero-wal-test-'));
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA wal_autocheckpoint = 0');
  db.exec(`
    create table itemAttachments (itemID integer, parentItemID integer, contentType text, path text);
    create table items (itemID integer primary key, key text, itemTypeID integer, dateModified text);
    create table itemTypes (itemTypeID integer primary key, typeName text);
    create table fields (fieldID integer primary key, fieldName text);
    create table itemData (itemID integer, fieldID integer, valueID integer);
    create table itemDataValues (valueID integer primary key, value text);
    create table itemCreators (itemID integer, creatorID integer, orderIndex integer);
    create table creators (creatorID integer primary key, firstName text, lastName text);
    create table collections (collectionID integer primary key, key text, collectionName text, parentCollectionID integer);
    create table collectionItems (collectionID integer, itemID integer);
    create table deletedItems (itemID integer primary key, dateDeleted text);
  `);
  db.exec("insert into itemTypes values (1, 'journalArticle'), (2, 'attachment')");
  db.exec("insert into fields values (1, 'title'), (2, 'date')");
  db.exec("insert into collections values (10, 'COLL', 'Collection', null)");

  const storageDir = path.join(dataDir, 'storage', 'ATT_WAL');
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(path.join(storageDir, 'wal-paper.pdf'), '%PDF-1.7\n');

  db.exec("insert into items values (1, 'PARENT_WAL', 1, '2026-01-01')");
  db.exec("insert into items values (2, 'ATT_WAL', 2, '2026-01-01')");
  db.exec("insert into itemAttachments values (2, 1, 'application/pdf', 'storage:wal-paper.pdf')");
  db.exec('insert into collectionItems values (10, 1)');
  db.exec("insert into itemDataValues values (1, 'WAL Paper')");
  db.exec('insert into itemData values (1, 1, 1)');

  return { dataDir, db };
}

test('local Zotero reads rows still uncheckpointed in the WAL', async () => {
  const { dataDir, db } = createWalZoteroFixture();

  try {
    assert.ok(statSync(path.join(dataDir, 'zotero.sqlite-wal')).size > 0);
    const items = await listLocalLibraryItems({ dataDir });
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'WAL Paper');
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('local Zotero reads use node:sqlite instead of loading the database into WASM', async () => {
  const dataDir = await createZoteroFixture(30);

  try {
    const moduleLoader = require('node:module');
    const originalLoad = moduleLoader._load;
    moduleLoader._load = function patchedLoad(request: string, ...args: any[]) {
      if (request === 'sql.js') {
        throw new Error('sql.js must not be used for local Zotero reads');
      }
      return originalLoad.call(this, request, ...args);
    };

    try {
      const items = await listLocalLibraryItems({ dataDir });
      assert.equal(items.length, 29);
    } finally {
      moduleLoader._load = originalLoad;
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('local Zotero bounds concurrent snapshot creation', async () => {
  const dataDir = await createZoteroFixture(12);

  try {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => listLocalLibraryItems({ dataDir })),
    );
    assert.deepEqual(results.map((items: any[]) => items.length), [11, 11, 11, 11, 11, 11]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('M4: batch hydration keeps SQL query count constant-batch and 50-collection MCP sync uses 1 single snapshot', async () => {
  const zoteroDir = mkdtempSync(path.join(tmpdir(), 'paperquay-m4-zotero-'));
  const appDataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-m4-app-'));
  const db = new DatabaseSync(path.join(zoteroDir, 'zotero.sqlite'));
  db.exec(`
    create table itemAttachments (itemID integer, parentItemID integer, contentType text, path text);
    create table items (itemID integer primary key, key text, itemTypeID integer, dateModified text);
    create table itemTypes (itemTypeID integer primary key, typeName text);
    create table fields (fieldID integer primary key, fieldName text);
    create table itemData (itemID integer, fieldID integer, valueID integer);
    create table itemDataValues (valueID integer primary key, value text);
    create table itemCreators (itemID integer, creatorID integer, orderIndex integer);
    create table creators (creatorID integer primary key, firstName text, lastName text);
    create table collections (collectionID integer primary key, key text, collectionName text, parentCollectionID integer);
    create table collectionItems (collectionID integer, itemID integer);
    create table deletedItems (itemID integer primary key, dateDeleted text);
  `);
  db.exec("insert into itemTypes values (1, 'journalArticle'), (2, 'attachment')");
  db.exec("insert into fields values (1, 'title'), (2, 'date'), (3, 'DOI')");
  db.exec("insert into creators values (1, 'Ada', 'Lovelace'), (2, 'Grace', 'Hopper'), (3, 'Alan', 'Turing')");

  for (let c = 1; c <= 50; c += 1) {
    db.prepare('insert into collections values (?, ?, ?, null)').run(c, `COL_${c}`, `Collection ${c}`);
  }
  for (let index = 1; index <= 40; index += 1) {
    const parentId = index;
    const attachmentId = 1000 + index;
    const storageDir = path.join(zoteroDir, 'storage', `ATT_${index}`);
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(path.join(storageDir, `paper-${index}.pdf`), `%PDF-1.7\n%paper-${index}\n`);
    db.prepare('insert into items values (?, ?, 1, ?)').run(parentId, `ITEM_${index}`, '2026-01-01');
    db.prepare('insert into items values (?, ?, 2, ?)').run(attachmentId, `ATT_${index}`, '2026-01-01');
    db.prepare('insert into itemAttachments values (?, ?, ?, ?)').run(attachmentId, parentId, 'application/pdf', `storage:paper-${index}.pdf`);
    db.prepare('insert into itemDataValues values (?, ?)').run(index, `Batch Hydrated Paper ${index}`);
    db.prepare('insert into itemData values (?, 1, ?)').run(parentId, index);
    db.prepare('insert into itemCreators values (?, 1, 0), (?, 2, 1), (?, 3, 2)').run(parentId, parentId, parentId);
  }
  // Put ITEM_7 in Collection 23
  db.prepare('insert into collectionItems values (23, 7)').run();
  db.close();

  try {
    // 1. Listing 40 items must run in constant batched queries (1 list + 1 fields + 1 creators = 3), not 40 * 12 = 480!
    resetLocalZoteroTelemetry();
    const listed = await listLocalLibraryItems({ dataDir: zoteroDir });
    const listTelemetry = getLocalZoteroTelemetry();
    assert.equal(listed.length, 40);
    assert.equal(listed[0].authors.length, 3);
    assert.equal(listed[0].creators, 'Ada Lovelace et al.');
    assert.equal(listTelemetry.snapshotsCreated, 1);
    assert.ok(listTelemetry.queriesExecuted <= 5, `expected batched hydration <= 5 queries, got ${listTelemetry.queriesExecuted}`);

    // 2. SQL-pushed search executes <= 5 queries
    resetLocalZoteroTelemetry();
    const searched = await searchLocalLibraryItems({ dataDir: zoteroDir, query: 'Paper 7', limit: 5 });
    const searchTelemetry = getLocalZoteroTelemetry();
    assert.equal(searched.length, 1);
    assert.equal(searched[0].itemKey, 'ITEM_7');
    assert.equal(searchTelemetry.snapshotsCreated, 1);
    assert.ok(searchTelemetry.queriesExecuted <= 5, `expected pushed search <= 5 queries, got ${searchTelemetry.queriesExecuted}`);

    // 3. Syncing 1 item across 50 collections via MCP executes EXACTLY 1 snapshot!
    const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
    const service = new PaperQuayKnowledgeService({ dataDir: appDataDir, isAppRunning: () => false });
    resetLocalZoteroTelemetry();
    const syncResult = await service.paperquaySyncFromZotero({
      dataDir: zoteroDir,
      itemKeys: ['ITEM_7'],
      createCollectionCategory: true,
    });
    const syncTelemetry = getLocalZoteroTelemetry();
    service.close();

    assert.equal(syncResult.summary.importedCount, 1);
    assert.equal(
      syncTelemetry.snapshotsCreated,
      1,
      `syncing 1 paper across 50 collections must take 1 snapshot (got ${syncTelemetry.snapshotsCreated})`,
    );
    assert.ok(
      syncTelemetry.queriesExecuted <= 10,
      `expected batched sync queries <= 10, got ${syncTelemetry.queriesExecuted}`,
    );
  } finally {
    rmSync(zoteroDir, { recursive: true, force: true });
    rmSync(appDataDir, { recursive: true, force: true });
  }
});
