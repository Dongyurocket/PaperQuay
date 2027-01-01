'use strict';

const fs = require('node:fs');
const path = require('node:path');
const RESTORE_ROOT_NAME = 'PaperQuay-restore';
const PENDING_NAME = 'pending.json';

function pendingBackupPath(appPaths) {
  if (!appPaths || typeof appPaths.dataDir !== 'string' || !path.isAbsolute(appPaths.dataDir)) return null;
  const dataDir = path.resolve(appPaths.dataDir);
  const userDataDir = path.resolve(appPaths.userDataDir || path.dirname(dataDir));
  return path.join(userDataDir, RESTORE_ROOT_NAME, PENDING_NAME);
}

function hasPendingBackupRestore(appPaths) {
  const pendingPath = pendingBackupPath(appPaths);
  if (!pendingPath) return false;
  try {
    fs.lstatSync(pendingPath);
    return true;
  } catch (error) {
    if (error?.code !== 'ENOENT') return true;
    try {
      return !fs.lstatSync(path.dirname(pendingPath)).isDirectory();
    } catch (parentError) {
      return parentError?.code !== 'ENOENT';
    }
  }
}

module.exports = { pendingBackupPath, hasPendingBackupRestore };
