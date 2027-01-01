'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

// Shared text, identity, and atomic JSON helpers with no backend dependencies.


/** @param {unknown} error */
function toError(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  return String(error ?? 'Unknown error');
}


/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}



function now() {
  return Date.now();
}


/** @param {string} prefix */
function id(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}


/** @param {number} milliseconds */
function sleepSyncMilliseconds(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}


/**
 * Windows MoveFileEx fails with EPERM/EBUSY while another process briefly holds
 * the destination open (antivirus, indexer, a concurrent reader). Retry a few
 * times instead of falling back to a non-atomic overwrite.
 * @param {string} from
 * @param {string} to
 * @param {number} [attempts]
 */
function renameSyncWithRetry(from, to, attempts = 60) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (attempt + 1 >= attempts || !TRANSIENT_RENAME_CODES.has(code)) throw error;
      sleepSyncMilliseconds(25);
    }
  }
}


/**
 * Atomic JSON write: write a sibling temp file, fsync it, then rename over the
 * target. Readers see either the previous file or the complete new one; a crash
 * or concurrent writer can no longer leave a truncated JSON document behind.
 * @param {string} filePath
 * @param {unknown} value
 */
function writeJsonSync(filePath, value) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const data = JSON.stringify(value, null, 2);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  /** @type {number | undefined} */
  let descriptor;
  try {
    descriptor = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, data, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    renameSyncWithRetry(tempPath, filePath);
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}


/** @param {unknown} text */
function stripThinkBlocksFromText(text) {
  const source = String(text ?? '');
  const withoutClosedBlocks = source.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
  const openThinkMatch = withoutClosedBlocks.match(/<think\b[^>]*>/i);

  if (!openThinkMatch || openThinkMatch.index === undefined) {
    return withoutClosedBlocks;
  }

  return withoutClosedBlocks.slice(0, openThinkMatch.index).trim();
}


/** @param {Record<string, any> | null | undefined} data */
function pickChatText(data) {
  const outputText = stripThinkBlocksFromText(data?.output_text);
  if (outputText) return outputText;

  const chatText = stripThinkBlocksFromText(data?.choices?.[0]?.message?.content);
  if (chatText) return chatText;

  /** @type {string[]} */
  const responseParts = [];

  for (const outputItem of Array.isArray(data?.output) ? data.output : []) {
    if (cleanString(outputItem?.type).toLowerCase().includes('reason')) {
      continue;
    }

    for (const contentItem of Array.isArray(outputItem?.content) ? outputItem.content : []) {
      if (cleanString(contentItem?.type).toLowerCase().includes('reason')) {
        continue;
      }

      const text = cleanString(contentItem?.text || contentItem?.content);
      if (text) responseParts.push(text);
    }
  }

  return stripThinkBlocksFromText(responseParts.join('\n'));
}

module.exports = { cleanString, toError, now, id, writeJsonSync, stripThinkBlocksFromText, pickChatText };
