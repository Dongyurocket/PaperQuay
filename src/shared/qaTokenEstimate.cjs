'use strict';

function estimateTextTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = str.length - cjk;
  // Conservative estimate: CJK ~1.2 tokens/char, Latin ~1 token / 3.5 chars
  return Math.ceil(cjk * 1.2 + nonCjk / 3.5);
}

module.exports = { estimateTextTokens };
