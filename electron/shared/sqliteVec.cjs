'use strict';

const fs = require('node:fs');

/**
 * Resolve the loadable sqlite-vec binary path, mapping `.asar` paths to
 * `.asar.unpacked` when packaged inside Electron.
 * @param {{ getLoadablePath?: () => string }} sqliteVec
 * @returns {string}
 */
function resolveSqliteVecLoadablePath(sqliteVec) {
  const loadablePath = typeof sqliteVec?.getLoadablePath === 'function'
    ? sqliteVec.getLoadablePath()
    : '';
  const unpackedPath = loadablePath.replace(/\.asar([\\/])/, '.asar.unpacked$1');

  if (unpackedPath !== loadablePath && fs.existsSync(unpackedPath)) {
    return unpackedPath;
  }

  return loadablePath;
}

/**
 * Load the sqlite-vec extension onto a `node:sqlite` DatabaseSync connection.
 * When `toggleExtension` is true, enables extension loading only for the duration
 * of the load call and disables it in `finally`.
 * @param {any} db
 * @param {{ toggleExtension?: boolean }} [options]
 */
function loadSqliteVec(db, { toggleExtension = false } = {}) {
  const sqliteVec = require('sqlite-vec');
  const load = () => {
    const loadablePath = resolveSqliteVecLoadablePath(sqliteVec);
    if (loadablePath) {
      db.loadExtension(loadablePath);
      return;
    }
    sqliteVec.load(db);
  };

  if (!toggleExtension || typeof db?.enableLoadExtension !== 'function') {
    load();
    return;
  }

  db.enableLoadExtension(true);
  try {
    load();
  } finally {
    db.enableLoadExtension(false);
  }
}

module.exports = {
  loadSqliteVec,
  resolveSqliteVecLoadablePath,
};
