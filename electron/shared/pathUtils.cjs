'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Resolve a filesystem path to a canonical string suitable for equality / prefix
 * comparisons (lowercased on Windows).
 * @param {string} filePath
 * @returns {string}
 */
function comparablePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve a filesystem path through OS-native realpath when available so
 * Windows 8.3 short paths (e.g. `RUNNER~1`) match full long paths consistently.
 * @param {string} filePath
 * @returns {string}
 */
function safeRealpathSync(filePath) {
  if (typeof fs.realpathSync.native === 'function') {
    return fs.realpathSync.native(filePath);
  }
  return fs.realpathSync(filePath);
}

/**
 * @param {string | null | undefined} left
 * @param {string | null | undefined} right
 * @returns {boolean}
 */
function samePath(left, right) {
  if (!left || !right) return false;
  return comparablePath(left) === comparablePath(right);
}

/**
 * @param {string} absolutePath
 * @param {string} root
 * @returns {boolean}
 */
function isWithinRoot(absolutePath, root) {
  const comparableAbsolute = comparablePath(absolutePath);
  const comparableRoot = comparablePath(root);
  const rootWithSep = comparableRoot.endsWith(path.sep) ? comparableRoot : `${comparableRoot}${path.sep}`;
  return comparableAbsolute === comparableRoot || comparableAbsolute.startsWith(rootWithSep);
}

/**
 * Check whether `filePath`'s resolved real path stays inside `root`'s resolved
 * real path (case-insensitive and 8.3-safe on Windows).
 * @param {string} filePath
 * @param {string} root
 * @param {{ strict?: boolean }} [options]
 * @returns {boolean}
 */
function isWithinRealRoot(filePath, root, options = {}) {
  try {
    const realFile = safeRealpathSync(filePath);
    const realRoot = safeRealpathSync(root);
    if (!isWithinRoot(realFile, realRoot)) {
      return false;
    }
    return options.strict ? !samePath(realFile, realRoot) : true;
  } catch {
    return false;
  }
}

module.exports = {
  comparablePath,
  isWithinRealRoot,
  isWithinRoot,
  safeRealpathSync,
  samePath,
};
