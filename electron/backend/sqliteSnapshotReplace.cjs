const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('./nodeSqlite.cjs');

/**
 * @typedef {object} SnapshotReplaceOptions
 * @property {number[]} [retryDelaysMs]
 * @property {(ms: number) => Promise<void>} [sleepFn]
 * @property {typeof fsp.rename} [renameFn]
 * @property {typeof fsp.rm} [rmFn]
 * @property {typeof fsp.copyFile} [copyFileFn]
 */
/**
 * @param {object} params
 * @param {string} params.dbPath
 * @param {string} params.snapshotPath
 * @param {(probe: InstanceType<typeof DatabaseSync>) => void} params.validateCandidate
 * @param {(backupPath: string) => void | Promise<void>} params.backupLiveDb
 * @param {() => void | Promise<void>} params.closeLiveDb
 * @param {() => void | Promise<void>} params.reopenLiveDb
 * @param {SnapshotReplaceOptions} [params.replaceOptions]
 */
async function replaceSqliteDatabaseWithSnapshot({
  dbPath, snapshotPath, validateCandidate, backupLiveDb, closeLiveDb, reopenLiveDb, replaceOptions = {},
}) {
  const suffix = Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  const replacementPath = dbPath + '.restore-' + suffix + '.tmp';
  const backupPath = dbPath + '.pre-replace-' + suffix + '.sqlite';
  const displacedPath = dbPath + '.displaced-' + suffix + '.sqlite';
  const renameFn = replaceOptions.renameFn || fsp.rename;
  const rmFn = replaceOptions.rmFn || fsp.rm;
  const copyFileFn = replaceOptions.copyFileFn || fsp.copyFile;
  const sleepFn = replaceOptions.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const retryDelaysMs = replaceOptions.retryDelaysMs || [25, 50, 100, 200, 400];
  /** @param {() => Promise<unknown>} operation */
  const withFsRetry = async (operation) => {
    for (let attempt = 0; ; attempt += 1) {
      try { return await operation(); } catch (error) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(error?.code) || attempt >= retryDelaysMs.length) throw error;
        await sleepFn(retryDelaysMs[attempt]);
      }
    }
  };
  const clearLiveFiles = async () => {
    for (const filename of [dbPath, dbPath + '-wal', dbPath + '-shm']) {
      await withFsRetry(() => rmFn(filename, { force: true }));
      if (fs.existsSync(filename)) throw new Error('Failed to remove candidate file ' + filename);
    }
  };
  const cleanupTemporaryFiles = async () => {
    for (const filename of [replacementPath, backupPath, displacedPath]) {
      await fsp.rm(filename, { force: true }).catch(() => {});
    }
  };

  await fsp.mkdir(path.dirname(dbPath), { recursive: true });
  try {
    await copyFileFn(snapshotPath, replacementPath);
    const probe = new DatabaseSync(replacementPath, { readOnly: true });
    try {
      const rows = probe.prepare('PRAGMA quick_check').all();
      if (!rows.length || !rows.every((row) => String(row.quick_check).toLowerCase() === 'ok')) {
        throw new Error('SNAPSHOT_INTEGRITY_FAILED: Snapshot failed SQLite quick_check.');
      }
      validateCandidate(probe);
    } finally { probe.close(); }
    await backupLiveDb(backupPath);
  } catch (error) {
    await cleanupTemporaryFiles();
    throw error;
  }

  const hadLiveDb = fs.existsSync(dbPath);
  let displacedLiveDb = false;
  let installedCandidate = false;
  let liveRestored = false;
  let succeeded = false;
  try {
    await closeLiveDb();
    await withFsRetry(() => rmFn(dbPath + '-wal', { force: true }));
    await withFsRetry(() => rmFn(dbPath + '-shm', { force: true }));
    if (fs.existsSync(dbPath)) {
      await withFsRetry(() => renameFn(dbPath, displacedPath));
      displacedLiveDb = true;
    }
    await withFsRetry(() => renameFn(replacementPath, dbPath));
    installedCandidate = true;
    await reopenLiveDb();
    succeeded = true;
  } catch (swapError) {
    // A candidate that survived deletion must never be reopened as the restored original.
    let candidateCleared = !installedCandidate;
    let rollbackError = null;
    try {
      await closeLiveDb();
      if (installedCandidate) {
        await clearLiveFiles();
        candidateCleared = !fs.existsSync(dbPath);
      }
      if (!candidateCleared) throw new Error('Candidate remains at ' + dbPath);
      // Only a known untouched original or an explicitly restored copy proves live identity.
      let originalAtLivePath = !installedCandidate && !displacedLiveDb && hadLiveDb && fs.existsSync(dbPath);
      if (!fs.existsSync(dbPath)) {
        if (displacedLiveDb && fs.existsSync(displacedPath)) {
          try {
            await withFsRetry(() => renameFn(displacedPath, dbPath));
          } catch (renameError) {
            if (fs.existsSync(dbPath) || !fs.existsSync(backupPath)) throw renameError;
            await withFsRetry(() => copyFileFn(backupPath, dbPath));
          }
          originalAtLivePath = fs.existsSync(dbPath);
        } else if (fs.existsSync(backupPath)) {
          await withFsRetry(() => copyFileFn(backupPath, dbPath));
          originalAtLivePath = fs.existsSync(dbPath);
        }
      }
      if (!originalAtLivePath) throw new Error('Original live database could not be confirmed restored');
      await reopenLiveDb();
      liveRestored = true;
    } catch (error) { rollbackError = error; }
    // Retain both recovery files unless the original was confirmed and reopened.
    if (!liveRestored) {
      throw Object.assign(new Error(
        'SNAPSHOT_ROLLBACK_FAILED: ' + (swapError?.message || swapError) + '; rollback: ' + (rollbackError?.message || rollbackError),
      ), { code: 'SNAPSHOT_ROLLBACK_FAILED', cause: swapError, rollbackError,
        candidateCleared, liveRestored, backupPath, displacedPath });
    }
    throw swapError;
  } finally {
    if (succeeded || liveRestored) await cleanupTemporaryFiles();
    else await fsp.rm(replacementPath, { force: true }).catch(() => {});
  }
}

module.exports = { replaceSqliteDatabaseWithSnapshot };
