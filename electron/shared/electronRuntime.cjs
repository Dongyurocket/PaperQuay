'use strict';

/**
 * Returns true only when running inside an active Electron runtime
 * (never in pure Node.js and never under `ELECTRON_RUN_AS_NODE=1`).
 * @returns {boolean}
 */
function isElectronGuiRuntime() {
  return Boolean(process.versions && process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE !== '1';
}

/**
 * Safely load the `electron` module only inside the Electron GUI runtime.
 * Returns `null` in pure Node, under `ELECTRON_RUN_AS_NODE=1`, or when the
 * module resolves to a binary path string / throws.
 * @returns {typeof import('electron') | null}
 */
function getElectronModule() {
  if (!isElectronGuiRuntime()) {
    return null;
  }
  try {
    const mod = require('electron');
    if (!mod || typeof mod === 'string') {
      return null;
    }
    return /** @type {typeof import('electron')} */ (mod);
  } catch {
    return null;
  }
}

module.exports = {
  getElectronModule,
  isElectronGuiRuntime,
};
