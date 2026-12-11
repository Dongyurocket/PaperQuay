import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
// 通过路径变量加载尚未清零 checkJs 存量债的后端模块，避免测试文件被上游存量诊断阻断。
const PATH_POLICY_MODULE = '../electron/backend/pathPolicy.cjs';
const FILE_COMMANDS_MODULE = '../electron/backend/fileCommands.cjs';
const BACKUP_IMPORT_MODULE = '../electron/backend/backupImport.cjs';
const { createPathPolicy } = require(PATH_POLICY_MODULE);
const { createFileCommands } = require(FILE_COMMANDS_MODULE);
const { deleteOldData } = require(BACKUP_IMPORT_MODULE);

function createHarness() {
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-sandbox-escape-'));
  const dataDir = path.join(userDataDir, 'PaperQuay');
  mkdirSync(path.join(dataDir, '.settings'), { recursive: true });
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    parseEditsDir: path.join(dataDir, 'parse-edits'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
  const policy = createPathPolicy({
    appPaths,
    store: {
      loadSettings: () => ({ storageDir: path.join(dataDir, 'paperquay-data') }),
      isKnownAttachmentLocation: () => false,
      isKnownAttachmentDirectory: () => false,
    },
    approvedReadPaths: new Set(),
    approvedWritePaths: new Set(),
  });
  const fileCommands = createFileCommands({
    appPaths,
    pathPolicy: policy,
    approvedWritePaths: new Set(),
    store: {
      loadSettings: () => ({ storageDir: path.join(dataDir, 'paperquay-data') }),
      load: () => ({ settings: { storageDir: path.join(dataDir, 'paperquay-data') }, papers: [] }),
    },
  });
  return { userDataDir, dataDir, appPaths, policy, fileCommands };
}

test('generic file IPC blocks writes and reads to protected main-process files and dataDir root', async () => {
  const { userDataDir, dataDir, appPaths, policy, fileCommands } = createHarness();
  try {
    const protectedTargets = [
      appPaths.libraryDatabasePath,
      `${appPaths.libraryDatabasePath}-wal`,
      `${appPaths.notesDatabasePath}-shm`,
      path.join(dataDir, '.settings', 'restore-summary.json'),
      appPaths.configPath,
      path.join(dataDir, '.paperquay-approved-roots.json'),
      path.join(dataDir, '.paperquay-desktop-running.json'),
      path.join(dataDir, '.retainpdf-jobs.json'),
      path.join(dataDir, 'paperquay-library.json'),
    ];

    for (const target of protectedTargets) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, '{"original":true}', 'utf8');

      assert.equal(policy.isWriteAllowed(target), false, `expected write denied: ${target}`);
      assert.equal(policy.isReadAllowed(target), false, `expected read denied: ${target}`);
      await assert.rejects(
        () => fileCommands.write_text_file({ path: target, content: '{"tampered":true}' }),
        /not allowed/i,
        `write_text_file must reject ${target}`,
      );
      await assert.rejects(
        () => fileCommands.write_binary_file_base64({
          path: target,
          contentBase64: Buffer.from('tampered').toString('base64'),
        }),
        /not allowed/i,
        `write_binary_file_base64 must reject ${target}`,
      );
      await assert.rejects(
        () => fileCommands.read_text_file({ path: target }),
        /not allowed/i,
        `read_text_file must reject ${target}`,
      );
      if (target.endsWith('.json')) {
        await assert.rejects(
          () => fileCommands.delete_text_file({ path: target }),
          /not allowed/i,
          `delete_text_file must reject ${target}`,
        );
      }
      assert.equal(readFileSync(target, 'utf8'), '{"original":true}');
    }

    // 任意 dataDir 根下未白名单化的路径也禁止写入。
    const arbitraryInDataDir = path.join(dataDir, 'escape-probe.txt');
    assert.equal(policy.isWriteAllowed(arbitraryInDataDir), false);
    await assert.rejects(
      () => fileCommands.write_text_file({ path: arbitraryInDataDir, content: 'pwn' }),
      /not allowed/i,
    );
    assert.equal(existsSync(arbitraryInDataDir), false);

    // 白名单子目录仍可正常写入。
    const allowedTargets = [
      path.join(appPaths.mineruCacheDir, 'doc-1', 'translations', 'zh.json'),
      path.join(appPaths.parseEditsDir, 'hash.json'),
      path.join(appPaths.remotePdfDownloadDir, 'sample.pdf'),
      path.join(dataDir, 'paperquay-data', 'notes.txt'),
    ];
    for (const allowed of allowedTargets) {
      await fileCommands.write_text_file({ path: allowed, content: 'ok' });
      assert.equal(readFileSync(allowed, 'utf8'), 'ok');
    }
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('deleteOldData refuses forged restore-summary.json pointing to external temp directories', () => {
  const { userDataDir, dataDir, appPaths } = createHarness();
  const victimPlain = mkdtempSync(path.join(tmpdir(), 'paperquay-victim-plain-'));
  const victimWithSuffix = path.join(path.dirname(victimPlain), `${path.basename(victimPlain)}.pre-import-1730000000000`);
  mkdirSync(victimWithSuffix, { recursive: true });
  writeFileSync(path.join(victimPlain, 'keep.txt'), 'precious-1', 'utf8');
  writeFileSync(path.join(victimWithSuffix, 'keep.txt'), 'precious-2', 'utf8');

  try {
    // 伪造 restore-summary.json 企图诱导 backup_delete_old_data 删除外部目录。
    writeFileSync(
      path.join(dataDir, '.settings', 'restore-summary.json'),
      JSON.stringify({
        oldLibraryDir: victimPlain,
        oldTranslatedPdfDir: victimWithSuffix,
      }, null, 2),
      'utf8',
    );

    assert.throws(
      () => deleteOldData({ appPaths }, { path: victimPlain }),
      (error) => /** @type {{ code?: string }} */ (error)?.code === 'UNSAFE_DESTINATION',
    );
    assert.throws(
      () => deleteOldData({ appPaths }, { path: victimWithSuffix }),
      (error) => /** @type {{ code?: string }} */ (error)?.code === 'UNSAFE_DESTINATION',
    );
    assert.equal(readFileSync(path.join(victimPlain, 'keep.txt'), 'utf8'), 'precious-1');
    assert.equal(readFileSync(path.join(victimWithSuffix, 'keep.txt'), 'utf8'), 'precious-2');

    // 只有位于主进程 PaperQuay-restore 白名单且带合法标记文件的 pre-import 资产目录才允许删除。
    const restoreRoot = path.join(userDataDir, 'PaperQuay-restore');
    const legitimateOldLibrary = path.join(userDataDir, 'Library.pre-import-1730000000123');
    mkdirSync(restoreRoot, { recursive: true });
    mkdirSync(legitimateOldLibrary, { recursive: true });
    writeFileSync(path.join(legitimateOldLibrary, 'old.pdf'), '%PDF-1.7', 'utf8');
    writeFileSync(
      path.join(legitimateOldLibrary, '.paperquay-pre-import.json'),
      JSON.stringify({
        version: 1,
        product: 'PaperQuay',
        kind: 'pre-import-backup',
        role: 'library',
        restoreId: 'r-1',
        targetPath: path.resolve(legitimateOldLibrary),
      }),
      'utf8',
    );
    writeFileSync(
      path.join(restoreRoot, 'deletable-pre-import.json'),
      JSON.stringify({
        version: 1,
        entries: [{ path: path.resolve(legitimateOldLibrary), role: 'library', restoreId: 'r-1' }],
      }),
      'utf8',
    );

    const deleted = deleteOldData({ appPaths }, { path: legitimateOldLibrary });
    assert.equal(deleted.ok, true);
    assert.ok(deleted.freedBytes > 0);
    assert.equal(existsSync(legitimateOldLibrary), false);

    // 缺失或 targetPath 不匹配的标记文件必须被拒绝。
    const mismatchedDir = path.join(userDataDir, 'Mismatched.pre-import-1730000000456');
    mkdirSync(mismatchedDir, { recursive: true });
    writeFileSync(path.join(mismatchedDir, 'keep.txt'), 'stay', 'utf8');
    writeFileSync(
      path.join(restoreRoot, 'deletable-pre-import.json'),
      JSON.stringify({
        version: 1,
        entries: [{ path: path.resolve(mismatchedDir), role: 'library', restoreId: 'r-2' }],
      }),
      'utf8',
    );
    assert.throws(
      () => deleteOldData({ appPaths }, { path: mismatchedDir }),
      (error) => /** @type {{ code?: string }} */ (error)?.code === 'UNSAFE_DESTINATION',
    );
    writeFileSync(
      path.join(mismatchedDir, '.paperquay-pre-import.json'),
      JSON.stringify({
        version: 1,
        product: 'PaperQuay',
        kind: 'pre-import-backup',
        role: 'library',
        restoreId: 'r-2',
        targetPath: path.resolve(victimPlain),
      }),
      'utf8',
    );
    assert.throws(
      () => deleteOldData({ appPaths }, { path: mismatchedDir }),
      (error) => /** @type {{ code?: string }} */ (error)?.code === 'UNSAFE_DESTINATION',
    );
    assert.equal(readFileSync(path.join(mismatchedDir, 'keep.txt'), 'utf8'), 'stay');

    // junction/符号链接目标（即使位于白名单）也必须被拒绝。
    const junctionTarget = path.join(userDataDir, 'Link.pre-import-1730000000789');
    let junctionCreated = false;
    try {
      symlinkSync(victimPlain, junctionTarget, 'junction');
      junctionCreated = true;
    } catch {
      junctionCreated = false;
    }
    if (junctionCreated) {
      writeFileSync(
        path.join(restoreRoot, 'deletable-pre-import.json'),
        JSON.stringify({
          version: 1,
          entries: [{ path: path.resolve(junctionTarget), role: 'library', restoreId: 'r-3' }],
        }),
        'utf8',
      );
      assert.throws(
        () => deleteOldData({ appPaths }, { path: junctionTarget }),
        (error) => /** @type {{ code?: string }} */ (error)?.code === 'UNSAFE_DESTINATION',
      );
      assert.equal(readFileSync(path.join(victimPlain, 'keep.txt'), 'utf8'), 'precious-1');
    }
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(victimPlain, { recursive: true, force: true });
    rmSync(victimWithSuffix, { recursive: true, force: true });
  }
});
