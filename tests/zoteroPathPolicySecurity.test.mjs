import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
const { createZoteroCommands } = require('../electron/backend/zoteroCommands.cjs');
const {
  listRelatedNotes,
  resolveLocalAttachmentPath,
  resolveLocalZoteroDataDir,
} = require('../electron/backend/zoteroLocal.cjs');

/**
 * @param {string} zoteroDir
 * @param {{
 *   pdfPath?: string;
 *   noteRawPath?: string;
 *   noteContentType?: string;
 *   createStoragePdf?: boolean;
 * }} [options]
 */
function createMinimalZoteroDb(zoteroDir, options = {}) {
  mkdirSync(zoteroDir, { recursive: true });
  const storageDir = path.join(zoteroDir, 'storage', 'ATTKEY1');
  mkdirSync(storageDir, { recursive: true });
  if (options.createStoragePdf !== false) {
    writeFileSync(path.join(storageDir, 'paper.pdf'), '%PDF-1.7\n', 'utf8');
    writeFileSync(path.join(storageDir, 'sibling-secret.txt'), 'TOP_SECRET', 'utf8');
    writeFileSync(path.join(storageDir, 'other.pdf'), '%PDF-1.7\n', 'utf8');
  }

  const db = new DatabaseSync(path.join(zoteroDir, 'zotero.sqlite'));
  db.exec(`
    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT, dateAdded TEXT, dateModified TEXT);
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
    CREATE TABLE itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, note TEXT);
    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT);
    CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, orderIndex INTEGER);
    CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, key TEXT);
    CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);

    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
    INSERT INTO items VALUES (10, 1, 'PARENT1', '2026-01-01', '2026-01-01'), (11, 2, 'ATTKEY1', '2026-01-01', '2026-01-01');
    INSERT INTO fields VALUES (1, 'title');
    INSERT INTO itemDataValues VALUES (1, 'Security Paper');
    INSERT INTO itemData VALUES (10, 1, 1);
    INSERT INTO collections VALUES (100, 'Sec', NULL, 'COLL1');
    INSERT INTO collectionItems VALUES (100, 10);
  `);
  db.prepare('INSERT INTO itemAttachments VALUES (?, ?, ?, ?, ?)').run(
    11,
    10,
    0,
    'application/pdf',
    options.pdfPath ?? 'storage:paper.pdf',
  );
  if (options.noteRawPath) {
    db.prepare('INSERT INTO items VALUES (12, 2, ?, ?, ?)').run('NOTEKEY1', '2026-01-01', '2026-01-01');
    db.prepare('INSERT INTO itemAttachments VALUES (?, ?, ?, ?, ?)').run(
      12,
      10,
      2,
      options.noteContentType ?? 'text/plain',
      options.noteRawPath,
    );
  }
  db.close();
  return storageDir;
}

test('S1: isProtectedMainFile protects PaperQuay-secrets.key and blocks approveReadFilesOnly on it', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-s1-key-'));
  const dataDir = path.join(root, 'PaperQuay');
  mkdirSync(dataDir, { recursive: true });
  const secretsKeyFile = path.join(root, 'PaperQuay-secrets.key');
  writeFileSync(secretsKeyFile, Buffer.alloc(32, 7));
  const otherNamedKey = path.join(root, 'somewhere', 'PaperQuay-secrets.key');
  mkdirSync(path.dirname(otherNamedKey), { recursive: true });
  writeFileSync(otherNamedKey, Buffer.alloc(32, 9));

  const policy = createPathPolicy({
    appPaths: { dataDir, mineruCacheDir: path.join(dataDir, '.mineru-cache') },
    store: { loadSettings: () => ({}) },
  });

  try {
    assert.equal(policy.isProtectedMainFile(secretsKeyFile), true);
    assert.equal(policy.isProtectedMainFile(otherNamedKey), true);
    assert.equal(policy.isReadAllowed(secretsKeyFile), false);

    policy.approveReadFilesOnly([secretsKeyFile]);
    assert.equal(policy.isReadAllowed(secretsKeyFile), false);

    // Even if someone approved the parent directory, PaperQuay-secrets.key must remain protected.
    policy.approveReadDirectory(root);
    assert.equal(policy.isReadAllowed(secretsKeyFile), false);
    assert.equal(policy.isWriteAllowed(secretsKeyFile), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S1: forged zotero.sqlite inside renderer-writable app dirs or unauthorized dirs is rejected', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-s1-forged-'));
  const dataDir = path.join(root, 'PaperQuay');
  const mineruCacheDir = path.join(dataDir, '.mineru-cache');
  const forgedInCache = path.join(mineruCacheDir, 'fake-zotero');
  const unapprovedDir = path.join(root, 'unapproved-zotero');
  const secretFile = path.join(root, 'PaperQuay-secrets.key');

  mkdirSync(dataDir, { recursive: true });
  writeFileSync(secretFile, 'SUPER-SECRET-KEY-DATA', 'utf8');
  createMinimalZoteroDb(forgedInCache, { noteRawPath: secretFile });
  createMinimalZoteroDb(unapprovedDir, { noteRawPath: secretFile });

  const policy = createPathPolicy({
    appPaths: { dataDir, mineruCacheDir, remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs') },
    store: { loadSettings: () => ({ storageDir: path.join(dataDir, 'paperquay-data') }) },
  });
  const cmds = createZoteroCommands({
    appPaths: { dataDir, mineruCacheDir, remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs') },
    appSettings: { getPublic: () => ({ zoteroLocalDataDir: forgedInCache }) },
    pathPolicy: policy,
    store: { loadSettings: () => ({ storageDir: path.join(dataDir, 'paperquay-data') }) },
  });

  try {
    await assert.rejects(
      () => cmds.zotero_list_related_notes({ options: { dataDir: forgedInCache, itemKey: 'PARENT1' } }),
      /not allowed inside application storage/i,
    );
    await assert.rejects(
      () => cmds.zotero_list_local_library_items({ options: { dataDir: forgedInCache } }),
      /not allowed inside application storage/i,
    );
    await assert.rejects(
      () => cmds.zotero_list_local_library_items({ options: { dataDir: unapprovedDir } }),
      /not authorized/i,
    );
    await assert.rejects(
      () => cmds.zotero_list_related_notes({ options: { dataDir: unapprovedDir, itemKey: 'PARENT1' } }),
      /not authorized/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S1: UNC and unsafe Zotero dataDir paths are rejected before fs.statSync is ever invoked', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-s1-unc-'));
  const dataDir = path.join(root, 'PaperQuay');
  mkdirSync(dataDir, { recursive: true });
  const policy = createPathPolicy({
    appPaths: { dataDir, mineruCacheDir: path.join(dataDir, '.mineru-cache') },
    store: { loadSettings: () => ({}) },
  });
  const cmds = createZoteroCommands({
    appPaths: { dataDir, mineruCacheDir: path.join(dataDir, '.mineru-cache') },
    pathPolicy: policy,
  });

  const statCalls = [];
  const fsMutable = /** @type {any} */ (fs);
  const originalStatSync = fsMutable.statSync;
  fsMutable.statSync = (...args) => {
    statCalls.push(String(args[0]));
    return Reflect.apply(originalStatSync, fs, args);
  };

  try {
    await assert.rejects(
      () => cmds.zotero_list_local_collections({ options: { dataDir: '\\\\attacker\\share' } }),
      /unsafe/i,
    );
    await assert.rejects(
      () => cmds.zotero_list_local_library_items({ options: { dataDir: '//attacker/share' } }),
      /unsafe/i,
    );
    if (process.platform === 'win32') {
      await assert.rejects(
        () => cmds.zotero_list_local_collections({ options: { dataDir: 'C:\\Zotero:ads' } }),
        /unsafe/i,
      );
    }
    if (typeof resolveLocalZoteroDataDir === 'function') {
      assert.throws(() => resolveLocalZoteroDataDir('\\\\attacker\\share'), /unsafe/i);
    }
    assert.equal(
      statCalls.some((target) => target.includes('attacker')),
      false,
      `fs.statSync must never probe UNC paths: ${statCalls.join(', ')}`,
    );
  } finally {
    fsMutable.statSync = originalStatSync;
    rmSync(root, { recursive: true, force: true });
  }
});

test('S1: approved Zotero PDF only grants single-file read permission without exposing parent dir or sibling pdf writes', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-s1-singlefile-'));
  const dataDir = path.join(root, 'PaperQuay');
  const zoteroDir = path.join(root, 'Zotero');
  mkdirSync(dataDir, { recursive: true });
  const storageDir = createMinimalZoteroDb(zoteroDir);
  const paperPdf = path.join(storageDir, 'paper.pdf');
  const siblingSecret = path.join(storageDir, 'sibling-secret.txt');
  const siblingOtherPdf = path.join(storageDir, 'other.pdf');
  const siblingWriteTarget = path.join(storageDir, 'evil-write.pdf');

  const policy = createPathPolicy({
    appPaths: { dataDir, mineruCacheDir: path.join(dataDir, '.mineru-cache') },
    store: { loadSettings: () => ({}) },
  });
  let selectDirArgs = null;
  const cmds = createZoteroCommands({
    appPaths: { dataDir, mineruCacheDir: path.join(dataDir, '.mineru-cache') },
    pathPolicy: policy,
    fileCommands: {
      async select_directory(args) {
        selectDirArgs = args;
        return zoteroDir;
      },
    },
  });

  try {
    const selected = await cmds.zotero_select_local_data_dir({}, {});
    assert.equal(selected, zoteroDir);
    assert.deepEqual(selectDirArgs, {
      title: 'Select Zotero data directory',
      approveRead: false,
      approveWrite: false,
    });
    assert.equal(policy.isReadAllowed(zoteroDir), false, 'Zotero dir must not become a general read root');
    assert.equal(policy.isWriteAllowed(path.join(zoteroDir, 'probe.txt')), false, 'Zotero dir must not become writable');

    const canonicalRealpath = (filePath) => (realpathSync.native ? realpathSync.native(filePath) : realpathSync(filePath));
    const items = await cmds.zotero_list_local_library_items({ options: { dataDir: zoteroDir } });
    assert.equal(items.length, 1);
    assert.equal(canonicalRealpath(items[0].localPdfPath), canonicalRealpath(paperPdf));

    assert.equal(policy.isReadAllowed(paperPdf), true, 'listed PDF must be readable');
    assert.equal(policy.isReadAllowed(siblingSecret), false, 'sibling non-PDF must NOT be readable');
    assert.equal(policy.isReadAllowed(siblingOtherPdf), false, 'unlisted sibling PDF must NOT be readable');
    assert.equal(policy.isReadAllowed(storageDir), false, 'parent storage dir must NOT be listable');
    assert.equal(policy.isWriteAllowed(siblingWriteTarget), false, 'sibling PDF write must NOT be granted');
    assert.equal(policy.isWriteAllowed(paperPdf), false, 'listed PDF must remain read-only');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S1: resolveLocalAttachmentPath and listRelatedNotes block absolute paths, traversal, protected files, and oversized notes', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-s1-attach-'));
  const zoteroDir = path.join(root, 'Zotero');
  const outsideFile = path.join(root, 'outside.txt');
  writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');

  const storageDir = createMinimalZoteroDb(zoteroDir, { noteRawPath: outsideFile });
  const noteDir = path.join(zoteroDir, 'storage', 'NOTEKEY2');
  mkdirSync(noteDir, { recursive: true });
  const validMd = path.join(noteDir, 'good.md');
  writeFileSync(validMd, '# Legit note', 'utf8');
  const hugeTxt = path.join(noteDir, 'huge.txt');
  writeFileSync(hugeTxt, 'x'.repeat(2 * 1024 * 1024 + 64), 'utf8');

  try {
    // Absolute path outside Zotero must be rejected
    assert.equal(resolveLocalAttachmentPath(zoteroDir, 'ATTKEY1', outsideFile), undefined);
    // Parent traversal out of storage/<key> must be rejected
    assert.equal(resolveLocalAttachmentPath(zoteroDir, 'ATTKEY1', 'storage:../../zotero.sqlite'), undefined);
    assert.equal(resolveLocalAttachmentPath(zoteroDir, '../evil', 'storage:paper.pdf'), undefined);
    // Valid storage note allowed
    assert.equal(
      resolveLocalAttachmentPath(zoteroDir, 'NOTEKEY2', 'storage:good.md', '', {
        allowedExtensions: new Set(['.md', '.markdown', '.txt']),
      }),
      validMd,
    );
    // Disallowed extension rejected
    assert.equal(
      resolveLocalAttachmentPath(zoteroDir, 'ATTKEY1', 'storage:sibling-secret.txt', '', {
        allowedExtensions: new Set(['.pdf']),
      }),
      undefined,
    );

    // Symlink escape inside storage/<key> pointing outside must be rejected (best-effort on Windows privileges)
    const symlinkTarget = path.join(storageDir, 'escape.pdf');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, symlinkTarget);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      assert.equal(
        resolveLocalAttachmentPath(zoteroDir, 'ATTKEY1', 'storage:escape.pdf', '', {
          allowedExtensions: new Set(['.pdf']),
        }),
        undefined,
      );
    }

    // listRelatedNotes rejects bare absolute path outside storage
    const related = await listRelatedNotes({ dataDir: zoteroDir, itemKey: 'PARENT1' });
    assert.equal(related.length, 0);

    // Add valid note + oversized note -> only valid note is returned
    const db = new DatabaseSync(path.join(zoteroDir, 'zotero.sqlite'));
    db.prepare('INSERT INTO items VALUES (13, 2, ?, ?, ?)').run('NOTEKEY2', '2026-01-01', '2026-01-01');
    db.prepare('INSERT INTO itemAttachments VALUES (13, 10, 0, ?, ?)').run('text/markdown', 'storage:good.md');
    db.prepare('INSERT INTO items VALUES (14, 2, ?, ?, ?)').run('NOTEKEY3', '2026-01-01', '2026-01-01');
    db.prepare('INSERT INTO itemAttachments VALUES (14, 10, 0, ?, ?)').run('text/plain', 'storage:huge.txt');
    db.close();

    // Put huge.txt under NOTEKEY3
    const noteDir3 = path.join(zoteroDir, 'storage', 'NOTEKEY3');
    mkdirSync(noteDir3, { recursive: true });
    writeFileSync(path.join(noteDir3, 'huge.txt'), 'x'.repeat(2 * 1024 * 1024 + 64), 'utf8');

    const relatedAfter = await listRelatedNotes({ dataDir: zoteroDir, itemKey: 'PARENT1' });
    assert.equal(relatedAfter.length, 1);
    assert.equal(relatedAfter[0].content, '# Legit note');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
