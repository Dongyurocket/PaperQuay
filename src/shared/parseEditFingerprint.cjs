'use strict';

/**
 * 64-bit FNV-1a hex fingerprint shared between renderer parse-edits and MCP outline reader.
 * Zero-require CommonJS so Vite's vite.sharedCjs.ts can serve it directly in the browser.
 * @param {string} input
 * @returns {string}
 */
function fnv1a64Hex(input) {
  // 64-bit FNV-1a offset basis 0xcbf29ce484222325 split into two 32-bit words.
  // Prime 0x100000001b3 = 2^40 + 0x1b3:
  //   (hi * 2^32 + lo) * (2^40 + 0x1b3) mod 2^64
  //   = (hi * 0x1b3 + (lo << 8) + carry(lo * 0x1b3)) * 2^32 + ((lo * 0x1b3) & 0xffffffff)
  let hi = 0xcbf29ce4 | 0;
  let lo = 0x84222325 | 0;

  for (let index = 0; index < input.length; index += 1) {
    lo ^= input.charCodeAt(index);
    const p0 = Math.imul(lo & 0xffff, 0x1b3);
    const p1 = Math.imul(lo >>> 16, 0x1b3) + (p0 >>> 16);
    hi = (Math.imul(hi, 0x1b3) + (lo << 8) + (p1 >>> 16)) | 0;
    lo = (p0 & 0xffff) | (p1 << 16);
  }

  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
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
