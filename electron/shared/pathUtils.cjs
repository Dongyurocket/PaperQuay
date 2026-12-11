'use strict';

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

module.exports = {
  comparablePath,
  isWithinRoot,
  samePath,
};
