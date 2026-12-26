'use strict';

/**
 * Shared deterministic author identity normalization, ROR ID normalization,
 * institution key canonicalization, and candidate author-variant detection.
 *
 * Red line: NEVER auto-merge single-letter initials or missing middle names
 * (e.g. "J. Wang" vs "Jun Wang") in the deterministic layer. Ambiguous
 * variants are surfaced as review candidates and only merged after explicit
 * confirmation into `author_aliases`.
 */

const ROR_ID_PATTERN = /^0[a-hj-km-np-tv-z0-9]{6}[0-9]{2}$/i;
const ORCID_PATTERN = /^\d{4}-\d{4}-\d{4}-[\dX]{4}$/i;

const COMMON_SURNAMES = new Set([
  'wang', 'li', 'zhang', 'liu', 'chen', 'yang', 'huang', 'zhao', 'wu', 'zhou',
  'xu', 'sun', 'ma', 'zhu', 'hu', 'guo', 'he', 'lin', 'gao', 'luo', 'zheng',
  'liang', 'xie', 'song', 'tang', 'han', 'feng', 'yu', 'dong', 'xiao', 'cheng',
  'kim', 'lee', 'park', 'choi', 'jung', 'kang', 'cho', 'yoon',
  'smith', 'johnson', 'williams', 'brown', 'jones', 'garcia', 'miller', 'davis',
  'rodriguez', 'martinez', 'wilson', 'anderson', 'taylor', 'thomas', 'moore',
  'singh', 'patel', 'kumar', 'gupta', 'sharma',
]);

const NAME_SUFFIX_PATTERN = /^(?:jr|sr|ii|iii|iv|v|phd|md)\.?$/i;

/** @param {unknown} value */
function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Normalize an ORCID string into canonical `0000-0000-0000-000X` or null (never throws).
 * @param {unknown} value
 * @returns {string | null}
 */
function safeNormalizeOrcid(value) {
  const normalized = cleanText(value)
    .replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, '')
    .replace(/^orcid:/i, '')
    .trim();
  if (!ORCID_PATTERN.test(normalized)) return null;
  const compact = normalized.replace(/-/g, '');
  let total = 0;
  for (const digit of compact.slice(0, -1)) {
    total = (total + Number(digit)) * 2;
  }
  const remainder = total % 11;
  const checkValue = (12 - remainder) % 11;
  const expected = checkValue === 10 ? 'X' : String(checkValue);
  if (normalized.slice(-1).toUpperCase() !== expected) return null;
  return normalized.slice(0, -1) + expected;
}

/**
 * Normalize a ROR identifier to canonical `https://ror.org/<code>` or null.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeRorId(value) {
  const cleaned = cleanText(value)
    .replace(/^https?:\/\/(?:www\.)?ror\.org\//i, '')
    .replace(/^ror:/i, '')
    .replace(/\/+$/, '')
    .trim();
  if (!cleaned || !ROR_ID_PATTERN.test(cleaned)) return null;
  return `https://ror.org/${cleaned.toLowerCase()}`;
}

/**
 * Deterministic author key normalization:
 * - Unicode NFKD diacritic stripping (`José` -> `jose`)
 * - `Last, First` -> `First Last` reordering (excluding name suffixes like `, Jr.`)
 * - Punctuation/hyphen cleanup & lowercase whitespace collapsing
 *
 * Does NOT strip middle names or collapse initials.
 *
 * @param {unknown} input
 * @returns {string}
 */
function normalizeAuthorKey(input) {
  let raw = '';
  if (typeof input === 'string') {
    raw = input.trim();
  } else if (input && typeof input === 'object') {
    const obj = /** @type {Record<string, any>} */ (input);
    const name = cleanText(obj.name);
    if (name) {
      raw = name;
    } else {
      const parts = [cleanText(obj.givenName), cleanText(obj.familyName)].filter(Boolean);
      raw = parts.join(' ');
    }
  }
  if (!raw) return '';

  // Handle "Last, First" when there is a single comma and the right half isn't a suffix.
  const commaParts = raw.split(',');
  if (commaParts.length === 2) {
    const left = commaParts[0].trim();
    const right = commaParts[1].trim();
    if (left && right && !NAME_SUFFIX_PATTERN.test(right)) {
      raw = `${right} ${left}`;
    }
  }

  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build a lookup map from persisted `author_aliases` rows.
 * @param {Array<{ aliasKey?: string; alias_key?: string; canonicalKey?: string; canonical_key?: string; canonicalName?: string; canonical_name?: string; canonicalOrcid?: string | null; canonical_orcid?: string | null }>} [aliases]
 * @returns {Map<string, { canonicalKey: string; canonicalName: string; canonicalOrcid: string | null }>}
 */
function buildAuthorAliasMap(aliases = []) {
  /** @type {Map<string, { canonicalKey: string; canonicalName: string; canonicalOrcid: string | null }>} */
  const map = new Map();
  for (const row of Array.isArray(aliases) ? aliases : []) {
    const aliasKey = cleanText(row?.aliasKey ?? row?.alias_key);
    const canonicalKey = cleanText(row?.canonicalKey ?? row?.canonical_key);
    if (!aliasKey || !canonicalKey) continue;
    map.set(aliasKey, {
      canonicalKey,
      canonicalName: cleanText(row?.canonicalName ?? row?.canonical_name) || canonicalKey,
      canonicalOrcid: safeNormalizeOrcid(row?.canonicalOrcid ?? row?.canonical_orcid),
    });
  }
  return map;
}

/**
 * Resolve an author's canonical deterministic identity key:
 * 1. Confirmed alias table override (`author_aliases`),
 * 2. Valid ORCID strong binding (`orcid:<id>`),
 * 3. Deterministic normalized name key.
 *
 * @param {unknown} author
 * @param {Map<string, { canonicalKey: string; canonicalName: string; canonicalOrcid: string | null }> | null} [aliasMap]
 * @returns {{ key: string; nameKey: string; displayName: string; orcid: string | null }}
 */
function resolveAuthorIdentity(author, aliasMap = null) {
  const displayName = typeof author === 'string'
    ? author.trim()
    : cleanText(/** @type {any} */ (author)?.name)
      || [cleanText(/** @type {any} */ (author)?.givenName), cleanText(/** @type {any} */ (author)?.familyName)].filter(Boolean).join(' ');
  const nameKey = normalizeAuthorKey(author);
  const orcid = author && typeof author === 'object' ? safeNormalizeOrcid(/** @type {any} */ (author).orcid) : null;

  if (aliasMap && aliasMap.size > 0) {
    const byOrcid = orcid ? aliasMap.get(`orcid:${orcid}`) : null;
    const byName = nameKey ? aliasMap.get(nameKey) : null;
    const matched = byOrcid || byName;
    if (matched) {
      return {
        key: matched.canonicalKey,
        nameKey,
        displayName: matched.canonicalName || displayName,
        orcid: matched.canonicalOrcid || orcid,
      };
    }
  }

  if (orcid) {
    return {
      key: `orcid:${orcid}`,
      nameKey,
      displayName,
      orcid,
    };
  }

  return {
    key: nameKey,
    nameKey,
    displayName,
    orcid: null,
  };
}

/**
 * Normalize an institution name or ROR ID into a stable grouping key.
 * @param {unknown} affiliation
 * @param {unknown} [rorId]
 * @returns {{ key: string; label: string; rorId: string | null } | null}
 */
function normalizeInstitutionIdentity(affiliation, rorId = null) {
  const normalizedRor = normalizeRorId(rorId);
  const rawAff = cleanText(affiliation);
  if (normalizedRor) {
    return {
      key: `ror:${normalizedRor}`,
      label: rawAff || normalizedRor,
      rorId: normalizedRor,
    };
  }
  if (!rawAff) return null;
  const normalizedName = rawAff
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(?:dept\.?|department of|school of|college of|faculty of|institute of|laboratory of|lab\.?)\b/g, ' ')
    .replace(/\buniv\.?\b/g, 'university')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalizedName.length < 2) return null;
  return {
    key: `inst:${normalizedName}`,
    label: rawAff,
    rorId: null,
  };
}

/**
 * Check whether two multi-token Latin author keys are compatible spelling/middle-name/initial/concatenated variants.
 * Returns null if incompatible, or `'joined-given' | 'middle-name' | 'initial'`.
 * @param {string[]} tokensA
 * @param {string[]} tokensB
 * @returns {'joined-given' | 'middle-name' | 'initial' | null}
 */
function classifyVariantTokens(tokensA, tokensB) {
  if (tokensA.length < 2 || tokensB.length < 2) return null;
  const surnameA = tokensA[tokensA.length - 1];
  const surnameB = tokensB[tokensB.length - 1];
  if (surnameA !== surnameB || surnameA.length < 2) return null;

  const givenA = tokensA.slice(0, -1);
  const givenB = tokensB.slice(0, -1);
  const firstA = givenA[0];
  const firstB = givenB[0];
  if (!firstA || !firstB) return null;

  // East Asian & hyphenated/spaced given-name variants (e.g. "Chi-Hyun Ahn" <-> "Chihyun Ahn",
  // "Sang Joon Shin" <-> "SangJoon Shin"): same surname and identical space/hyphen-stripped given name.
  const joinedGivenA = givenA.join('');
  const joinedGivenB = givenB.join('');
  if (
    joinedGivenA.length >= 3
    && joinedGivenA === joinedGivenB
    && givenA.join(' ') !== givenB.join(' ')
  ) {
    return 'joined-given';
  }

  // Same full first name (length >= 2), differing only by middle name presence or middle initial.
  if (firstA === firstB && firstA.length >= 2) {
    const midA = givenA.slice(1);
    const midB = givenB.slice(1);
    if (midA.length === 0 || midB.length === 0) {
      return midA.length !== midB.length ? 'middle-name' : null;
    }
    const minMid = Math.min(midA.length, midB.length);
    for (let i = 0; i < minMid; i += 1) {
      if (midA[i] === midB[i]) continue;
      if ((midA[i].length === 1 && midB[i].startsWith(midA[i])) || (midB[i].length === 1 && midA[i].startsWith(midB[i]))) {
        continue;
      }
      return null;
    }
    return 'middle-name';
  }

  // First name initial match (e.g. "j alonso" vs "juan alonso" or "j j alonso" vs "juan jose alonso").
  const firstInitialCompatible =
    (firstA.length === 1 && firstB.length >= 2 && firstB.startsWith(firstA)) ||
    (firstB.length === 1 && firstA.length >= 2 && firstA.startsWith(firstB));
  if (!firstInitialCompatible) return null;

  const midA = givenA.slice(1);
  const midB = givenB.slice(1);
  if (midA.length > 0 && midB.length > 0) {
    const minMid = Math.min(midA.length, midB.length);
    for (let i = 0; i < minMid; i += 1) {
      if (midA[i] === midB[i]) continue;
      if ((midA[i].length === 1 && midB[i].startsWith(midA[i])) || (midB[i].length === 1 && midA[i].startsWith(midB[i]))) {
        continue;
      }
      return null;
    }
  }
  return 'initial';
}

/** @param {Set<string>} left @param {Set<string>} right */
function setIntersection(left, right) {
  /** @type {string[]} */
  const out = [];
  for (const item of left) {
    if (right.has(item)) out.push(item);
  }
  return out;
}

/**
 * Find suspected author name variants across papers for human/Agent review.
 * Never mutates anything; guards against false merges on common surnames.
 *
 * @param {Array<{ id: string; authors?: Array<any> }>} papers
 * @param {Map<string, { canonicalKey: string; canonicalName: string; canonicalOrcid: string | null }> | null} [aliasMap]
 * @param {{ limit?: number }} [options]
 */
function findAuthorVariantCandidates(papers = [], aliasMap = null, { limit = 30 } = {}) {
  /**
   * @type {Map<string, {
   *   key: string;
   *   nameKey: string;
   *   displayName: string;
   *   orcid: string | null;
   *   paperIds: Set<string>;
   *   coAuthorKeys: Set<string>;
   *   institutionKeys: Set<string>;
   *   affiliations: Set<string>;
   * }>}
   */
  const profiles = new Map();

  for (const paper of Array.isArray(papers) ? papers : []) {
    const paperId = cleanText(paper?.id);
    const rawAuthors = Array.isArray(paper?.authors) ? paper.authors : [];
    if (!paperId || rawAuthors.length === 0) continue;

    /** @type {Array<{ key: string; nameKey: string; displayName: string; orcid: string | null; author: any }>} */
    const resolved = [];
    for (const author of rawAuthors) {
      const identity = resolveAuthorIdentity(author, aliasMap);
      if (!identity.key || identity.nameKey.length < 2) continue;
      resolved.push({ ...identity, author });
    }

    for (const entry of resolved) {
      let profile = profiles.get(entry.key);
      if (!profile) {
        profile = {
          key: entry.key,
          nameKey: entry.nameKey,
          displayName: entry.displayName,
          orcid: entry.orcid,
          paperIds: new Set(),
          coAuthorKeys: new Set(),
          institutionKeys: new Set(),
          affiliations: new Set(),
        };
        profiles.set(entry.key, profile);
      } else if (entry.displayName.length > profile.displayName.length) {
        profile.displayName = entry.displayName;
      }
      profile.paperIds.add(paperId);
      for (const other of resolved) {
        if (other.key !== entry.key) profile.coAuthorKeys.add(other.key);
      }
      if (entry.author && typeof entry.author === 'object') {
        const aff = cleanText(entry.author.affiliation);
        const rorId = normalizeRorId(entry.author.rorId ?? entry.author.ror_id);
        if (aff) profile.affiliations.add(aff);
        const inst = normalizeInstitutionIdentity(aff, rorId);
        if (inst) profile.institutionKeys.add(inst.key);
      }
    }
  }

  /** @type {Map<string, Array<any>>} */
  const bySurname = new Map();
  for (const profile of profiles.values()) {
    const tokens = profile.nameKey.split(' ').filter(Boolean);
    if (tokens.length < 2) continue;
    const surname = tokens[tokens.length - 1];
    if (surname.length < 2) continue;
    const bucket = bySurname.get(surname) ?? [];
    bucket.push({ ...profile, tokens, surname });
    bySurname.set(surname, bucket);
  }

  /** @type {Array<Record<string, any>>} */
  const groups = [];

  for (const [surname, bucket] of bySurname.entries()) {
    if (bucket.length < 2) continue;
    const isCommonSurname = COMMON_SURNAMES.has(surname);

    /** @type {Map<number, Set<number>>} */
    const adj = new Map();
    /** @type {Map<string, { matchKind: string; sharedCoAuthors: number; sharedInstitutions: number }>} */
    const pairMeta = new Map();

    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const a = bucket[i];
        const b = bucket[j];
        if (a.orcid && b.orcid && a.orcid !== b.orcid) continue;
        const matchKind = classifyVariantTokens(a.tokens, b.tokens);
        if (!matchKind) continue;

        const sharedCoAuthors = setIntersection(a.coAuthorKeys, b.coAuthorKeys).length;
        const sharedInstitutions = setIntersection(a.institutionKeys, b.institutionKeys).length;

        // Guard against noisy false positives for common surnames with bare single-letter initials.
        if (matchKind === 'initial' && isCommonSurname && sharedCoAuthors === 0 && sharedInstitutions === 0) {
          continue;
        }

        if (!adj.has(i)) adj.set(i, new Set());
        if (!adj.has(j)) adj.set(j, new Set());
        adj.get(i)?.add(j);
        adj.get(j)?.add(i);
        pairMeta.set(`${i}:${j}`, { matchKind, sharedCoAuthors, sharedInstitutions });
      }
    }

    /** @type {Set<number>} */
    const visited = new Set();
    for (const start of adj.keys()) {
      if (visited.has(start)) continue;
      /** @type {number[]} */
      const component = [];
      const queue = [start];
      visited.add(start);
      while (queue.length > 0) {
        const idx = /** @type {number} */ (queue.shift());
        component.push(idx);
        for (const neighbor of adj.get(idx) ?? []) {
          if (!visited.has(neighbor)) {
            visited.add(neighbor);
            queue.push(neighbor);
          }
        }
      }
      if (component.length < 2) continue;

      let maxSharedCoAuthors = 0;
      let maxSharedInstitutions = 0;
      let hasInitialOnly = true;
      let hasJoinedGiven = false;
      for (let ci = 0; ci < component.length; ci += 1) {
        for (let cj = ci + 1; cj < component.length; cj += 1) {
          const aIdx = Math.min(component[ci], component[cj]);
          const bIdx = Math.max(component[ci], component[cj]);
          const meta = pairMeta.get(`${aIdx}:${bIdx}`);
          if (!meta) continue;
          if (meta.matchKind === 'middle-name' || meta.matchKind === 'joined-given') hasInitialOnly = false;
          if (meta.matchKind === 'joined-given') hasJoinedGiven = true;
          if (meta.sharedCoAuthors > maxSharedCoAuthors) maxSharedCoAuthors = meta.sharedCoAuthors;
          if (meta.sharedInstitutions > maxSharedInstitutions) maxSharedInstitutions = meta.sharedInstitutions;
        }
      }

      const members = component
        .map((idx) => bucket[idx])
        .sort((left, right) => (
          Number(Boolean(right.orcid)) - Number(Boolean(left.orcid))
          || right.displayName.length - left.displayName.length
          || right.paperIds.size - left.paperIds.size
          || left.key.localeCompare(right.key)
        ));
      const canonical = members[0];
      const corroborated = maxSharedCoAuthors > 0 || maxSharedInstitutions > 0;
      const confidence = corroborated || (hasJoinedGiven && !isCommonSurname)
        ? 'high'
        : (!hasInitialOnly ? 'medium' : 'low');
      const totalPaperCount = new Set(members.flatMap((m) => [...m.paperIds])).size;

      groups.push({
        surname,
        canonicalSuggestion: {
          canonicalKey: canonical.key,
          canonicalName: canonical.displayName,
          canonicalOrcid: canonical.orcid,
        },
        confidence,
        highAmbiguitySurname: isCommonSurname,
        sharedCoAuthorCount: maxSharedCoAuthors,
        sharedInstitutionCount: maxSharedInstitutions,
        totalPaperCount,
        variants: members.map((member) => ({
          key: member.key,
          nameKey: member.nameKey,
          name: member.displayName,
          orcid: member.orcid,
          paperCount: member.paperIds.size,
          samplePaperIds: [...member.paperIds].slice(0, 5),
          affiliations: [...member.affiliations].slice(0, 3),
        })),
        ...(isCommonSurname
          ? { warning: 'Common surname detected; verify co-authors and affiliations manually before confirming merge.' }
          : {}),
      });
    }
  }

  const rank = { high: 3, medium: 2, low: 1 };
  groups.sort((left, right) => (
    (rank[/** @type {'high'|'medium'|'low'} */ (right.confidence)] || 0) - (rank[/** @type {'high'|'medium'|'low'} */ (left.confidence)] || 0)
    || right.sharedCoAuthorCount - left.sharedCoAuthorCount
    || right.totalPaperCount - left.totalPaperCount
    || left.surname.localeCompare(right.surname)
  ));

  return groups.slice(0, Math.max(1, limit));
}

module.exports = {
  COMMON_SURNAMES,
  buildAuthorAliasMap,
  classifyVariantTokens,
  findAuthorVariantCandidates,
  normalizeAuthorKey,
  normalizeInstitutionIdentity,
  normalizeRorId,
  resolveAuthorIdentity,
  safeNormalizeOrcid,
};
