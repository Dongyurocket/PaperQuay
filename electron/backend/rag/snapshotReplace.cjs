const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { replaceSqliteDatabaseWithSnapshot } = require('../sqliteSnapshotReplace.cjs');

/** @param {any} params */
async function replaceRagDatabaseWithSnapshot({
  dbPath, snapshotPath, getDb, setDb, reopenRagDb, cancelBackgroundFtsRebuild, snapshotTo, onReopened, replaceOptions = {},
}) {
  await replaceSqliteDatabaseWithSnapshot({
    dbPath, snapshotPath, replaceOptions,
    validateCandidate(probe) {
      if (!probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('rag_indexes', 'rag_documents') LIMIT 1").get()) {
        throw new Error('SNAPSHOT_SCHEMA_INVALID: RAG snapshot is missing core RAG tables.');
      }
    },
    async backupLiveDb(backupPath) {
      const db = getDb();
      if (db && db.isOpen) snapshotTo(db, backupPath);
      else if (fs.existsSync(dbPath)) await fsp.copyFile(dbPath, backupPath);
    },
    closeLiveDb() {
      const db = getDb();
      cancelBackgroundFtsRebuild(db);
      if (db && db.isOpen) db.close();
    },
    reopenLiveDb() {
      const reopened = reopenRagDb();
      setDb(reopened.opened, reopened.nextFtsAvailable);
      onReopened(reopened.opened);
    },
  });
}

module.exports = { replaceRagDatabaseWithSnapshot };
