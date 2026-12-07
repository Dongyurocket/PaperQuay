'use strict';

/**
 * 64-bit FNV-1a hex fingerprint shared between renderer parse-edits and MCP outline reader.
 * Zero-require CommonJS so Vite's vite.sharedCjs.ts can serve it directly in the browser.
 * @param {string} input
 * @returns {string}
 */
function fnv1a64Hex(input) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;

  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * prime) & mask;
  }

  return hash.toString(16).padStart(16, '0');
}

/**
 * @param {string} blockType
 * @param {string} rawText
 * @param {string} [tableHtml]
 * @returns {string}
 */
function computeBlockFingerprintFromParts(blockType, rawText, tableHtml = '') {
  return fnv1a64Hex([blockType, String(rawText ?? '').trim(), String(tableHtml ?? '').trim()].join('\u0000'));
}

module.exports = {
  fnv1a64Hex,
  computeBlockFingerprintFromParts,
};
