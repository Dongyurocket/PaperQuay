'use strict';

/** @type {Readonly<Record<string, string>>} */
const HTML_NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  minus: '−',
  times: '×',
  divide: '÷',
  plusmn: '±',
  le: '≤',
  ge: '≥',
  ne: '≠',
  approx: '≈',
  deg: '°',
  micro: 'μ',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  pi: 'π',
  sigma: 'σ',
  tau: 'τ',
  phi: 'φ',
  omega: 'ω',
  Delta: 'Δ',
  Sigma: 'Σ',
  Omega: 'Ω',
  rho: 'ρ',
  eta: 'η',
  zeta: 'ζ',
  iota: 'ι',
  kappa: 'κ',
  nu: 'ν',
  xi: 'ξ',
  upsilon: 'υ',
  chi: 'χ',
  psi: 'ψ',
  Gamma: 'Γ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Psi: 'Ψ',
  infin: '∞',
  part: '∂',
  nabla: '∇',
  sum: '∑',
  prod: '∏',
  int: '∫',
  radic: '√',
  prop: '∝',
  equiv: '≡',
  sim: '∼',
  cong: '≅',
  isin: '∈',
  notin: '∉',
  cap: '∩',
  cup: '∪',
  larr: '←',
  rarr: '→',
  harr: '↔',
  rArr: '⇒',
  hArr: '⇔',
  forall: '∀',
  exist: '∃',
  empty: '∅',
  perp: '⊥',
  ang: '∠',
  prime: '′',
  Prime: '″',
  hellip: '…',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  permil: '‰',
  dagger: '†',
  Dagger: '‡',
  sect: '§',
  para: '¶',
});

/**
 * Decode numeric (decimal/hex) and common named HTML/scientific entities.
 * @param {string} value
 * @returns {string}
 */
function decodeHtmlEntities(value) {
  if (!value || !value.includes('&')) {
    return value;
  }

  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : full;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : full;
    }
    return HTML_NAMED_ENTITIES[entity] ?? HTML_NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

module.exports = {
  HTML_NAMED_ENTITIES,
  decodeHtmlEntities,
};
