'use strict';

const { stripUnclosedThinkTags } = require('../../../src/shared/blockReparseSanitizer.cjs');

const LATEX_ESCAPE_COMMANDS = {
  b: /^(?:beta|bar|begin|bf|big[glmrs]?|Big[glmrs]?|bigg[glmrs]?|Bigg[glmrs]?|binom|boldsymbol|bm|bot|box|bullet|bmod|bowtie|bottomrule)(?![a-zA-Z])/,
  f: /^(?:frac|forall|flat|frown|footnotesize|fbox)(?![a-zA-Z])/,
  n: /^(?:nabla|neq|ne|nu|not|notin|norm|natural|newline|noindent|nonumber|neg|nexists|ni|nwarrow|nearrow|nleq|ngeq)(?![a-zA-Z])/,
  r: /^(?:rho|rightarrow|Rightarrow|right|rangle|rceil|rfloor|rm|ref|real|Re|rightharpoonup|rightharpoondown)(?![a-zA-Z])/,
  t: /^(?:theta|Theta|tau|times|tilde|text|textbf|textit|textrm|texttt|mathrm|tan|tanh|to|top|triangle|triangledown|triangleright|triangleleft|tag|tfrac|tiny|toprule|textstyle)(?![a-zA-Z])/,
};

// JSON.parse turns an unescaped \t or \r into a control character before the
// parsed value reaches the normal LaTeX repair path. These suffixes describe
// the command after the first character has been consumed as the JSON escape.
const CONTROL_CHAR_LATEX_SUFFIXES = {
  t: /^(?:heta|Theta|au|imes|ilde|ext(?:bf|it|rm|tt|style)?|frac|riangle(?:down|left|right)?|oprule|iny|an|anh|o|op|ag)(?![a-zA-Z])/,
  r: /^(?:ho|ightarrow|ight|angle|ceil|floor|harpoonup|harpoondown|ightharpoonup|ightharpoondown|m|ef|eal|e)(?![a-zA-Z])/,
};

const SHORT_CONTROL_CHAR_LATEX_SUFFIXES = new Set(['an', 'anh', 'o', 'op', 'ag', 'm', 'ef', 'eal', 'e']);

function isInsideDollarMath(value, index) {
  let inMath = false;
  let escaped = false;
  for (let cursor = 0; cursor < index; cursor += 1) {
    const character = value[cursor];
    if (character === '\\' && !escaped) {
      escaped = true;
      continue;
    }
    if (character === '$' && !escaped) {
      inMath = !inMath;
      while (cursor + 1 < index && value[cursor + 1] === '$') cursor += 1;
    }
    escaped = false;
  }
  return inMath;
}

function matchesControlCharLatexSuffix(value, index, code) {
  const suffixPattern = code === 0x09
    ? CONTROL_CHAR_LATEX_SUFFIXES.t
    : CONTROL_CHAR_LATEX_SUFFIXES.r;
  const match = suffixPattern.exec(value.slice(index + 1));
  if (!match) return false;

  const suffix = match[0];
  // Control characters from \t/\r are also common in prose. Require math
  // context for every t/r suffix so a normal tab before the word "text" is
  // never rewritten as a LaTeX command.
  if (!SHORT_CONTROL_CHAR_LATEX_SUFFIXES.has(suffix) && isInsideDollarMath(value, index)) {
    return true;
  }
  return isInsideDollarMath(value, index) ||
    value[index - 1] === '$' ||
    value[index + suffix.length + 1] === '$';
}

/**
 * Repairs unescaped single LaTeX backslashes inside JSON string literals.
 * Preserves valid JSON escapes (\\", \\\\, \\/, \\uXXXX, and prose \\n/\\r/\\t).
 */
function repairJsonLatexBackslashes(raw) {
  const input = String(raw ?? '');
  let out = '';
  let inString = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (!inString) {
      out += ch;
      if (ch === '"') {
        inString = true;
      }
      continue;
    }

    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }

    if (ch !== '\\') {
      out += ch;
      continue;
    }

    const next = input[i + 1];
    if (next === undefined) {
      out += '\\\\';
      continue;
    }

    // Already escaped backslash, quote, or slash
    if (next === '\\' || next === '"' || next === '/') {
      out += ch + next;
      i += 1;
      continue;
    }

    // Valid unicode escape \uXXXX
    if (next === 'u' && /^[0-9a-fA-F]{4}/.test(input.slice(i + 2, i + 6))) {
      out += input.slice(i, i + 6);
      i += 5;
      continue;
    }

    // Ambiguous JSON control escapes (\b, \f, \n, \r, \t) — check if they start a LaTeX command
    const latexPattern = LATEX_ESCAPE_COMMANDS[next];
    if (latexPattern) {
      const rest = input.slice(i + 1);
      if (latexPattern.test(rest)) {
        out += '\\\\' + next;
        i += 1;
        continue;
      }
      out += ch + next;
      i += 1;
      continue;
    }

    // Strictly invalid JSON escape (e.g. \alpha, \sum, \in, \_, \{, \}, \%) -> double-escape
    out += '\\\\' + next;
    i += 1;
  }

  return out;
}

function hasControlCharLatexCorruption(value) {
  if (typeof value === 'string') {
    // \x08 (\b) or \x0c (\f) followed by letters almost always came from
    // unescaped \beta/\bar/\frac.
    for (let i = 0; i < value.length - 1; i += 1) {
      const code = value.charCodeAt(i);
      if (code === 0x08 || code === 0x0c) {
        const nextCode = value.charCodeAt(i + 1);
        if ((nextCode >= 65 && nextCode <= 90) || (nextCode >= 97 && nextCode <= 122)) {
          return true;
        }
      }

      // Exclude a normal CRLF pair. A lone \r followed by a known LaTeX
      // suffix is the JSON.parse form of an unescaped \rho/\right/etc.
      if ((code === 0x09 || code === 0x0d) &&
          !(code === 0x0d && value.charCodeAt(i + 1) === 0x0a) &&
          matchesControlCharLatexSuffix(value, i, code)) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(hasControlCharLatexCorruption);
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(hasControlCharLatexCorruption);
  }
  return false;
}

function extractJsonCandidates(text) {
  const cleaned = stripUnclosedThinkTags(String(text ?? '')).trim();
  const candidates = [];
  if (!cleaned) return candidates;

  candidates.push(cleaned);

  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]?.trim()) {
    candidates.push(fenced[1].trim());
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }

  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    candidates.push(cleaned.slice(firstBracket, lastBracket + 1));
  }

  return [...new Set(candidates)];
}

/**
 * Parses a JSON object/array from model output with tolerance for:
 * - <think>...</think> wrappers and ```json fences
 * - Unescaped single LaTeX backslashes (\alpha, \frac, \theta, \sum, etc.)
 */
function parseJsonObjectTolerant(text) {
  const candidates = extractJsonCandidates(text);
  if (candidates.length === 0) {
    throw new Error('Model returned empty content');
  }

  let lastError = null;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (hasControlCharLatexCorruption(parsed)) {
        try {
          return JSON.parse(repairJsonLatexBackslashes(candidate));
        } catch {
          return parsed;
        }
      }
      return parsed;
    } catch (error) {
      lastError = error;
    }

    try {
      const repaired = repairJsonLatexBackslashes(candidate);
      if (repaired !== candidate) {
        return JSON.parse(repaired);
      }
    } catch (error) {
      lastError = error;
    }
  }

  const preview = String(text ?? '').trim().slice(0, 240);
  const detail = lastError instanceof Error ? lastError.message : '';
  throw new Error(`Model returned non-JSON content${detail ? ` (${detail})` : ''}: ${preview}`);
}

function extractStrictJsonObjectCandidates(text) {
  const cleaned = stripUnclosedThinkTags(String(text ?? '')).trim();
  const candidates = [];
  if (!cleaned) return candidates;

  candidates.push(cleaned);

  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]?.trim()) {
    candidates.push(fenced[1].trim());
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }

  return [...new Set(candidates)];
}

/**
 * Strictly parses a plain JSON object `{ ... }` from model output.
 * Intentionally NEVER slices or accepts bare `[...]` JSON arrays.
 */
function parseStrictJsonObject(text) {
  const candidates = extractStrictJsonObjectCandidates(text);
  if (candidates.length === 0) {
    throw new Error('Model returned empty content');
  }

  let lastError = null;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (hasControlCharLatexCorruption(parsed)) {
          try {
            const repairedObj = JSON.parse(repairJsonLatexBackslashes(candidate));
            if (repairedObj && typeof repairedObj === 'object' && !Array.isArray(repairedObj)) {
              return repairedObj;
            }
          } catch {
            return parsed;
          }
        }
        return parsed;
      }
      lastError = new Error('Model returned non-object JSON value');
    } catch (error) {
      lastError = error;
    }

    try {
      const repaired = repairJsonLatexBackslashes(candidate);
      if (repaired !== candidate) {
        const parsed = JSON.parse(repaired);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch (error) {
      lastError = error;
    }
  }

  const preview = String(text ?? '').trim().slice(0, 240);
  const detail = lastError instanceof Error ? lastError.message : '';
  throw new Error(`Model returned non-object JSON content${detail ? ` (${detail})` : ''}: ${preview}`);
}

/**
 * Detect corrupted summary text leaked from truncated JSON, bare JSON arrays,
 * math-interval array slices (`[0,2]`, `[8]`), or empty/unclosed JSON wrappers.
 *
 * Returns `false` for empty strings (empty means missing/pending, not corrupted);
 * callers validating freshly generated text should check `!text || isCorruptedSummaryText(text)`.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
function isCorruptedSummaryText(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Fenced JSON block leaked verbatim into summary text
  if (/^```(?:json)?\s*[[{]/i.test(trimmed)) return true;

  // Any summary starting with `{` is a truncated or raw JSON object leak
  if (trimmed.startsWith('{')) return true;

  // Bare JSON array, truncated JSON array, or math-interval leak (`[0,2]`, `[8]`, `["..."]`, `[]`)
  if (trimmed.startsWith('[')) {
    if (trimmed === '[' || trimmed === '[]' || /^\[\s*$/.test(trimmed)) return true;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return true;
    } catch {
      // Truncated JSON array such as `["以极限为基础...` or `[{"title":...` or `[0, 2`
      if (/^\[\s*(?:"|'|`|\{|\[|-?\d)/.test(trimmed)) {
        const closeIdx = trimmed.indexOf(']');
        if (closeIdx === -1 || closeIdx === trimmed.length - 1) {
          return true;
        }
      }
    }
  }

  // Raw structured overview JSON keys leaked into prose
  if (/^\s*"(?:summary|executiveSummary|keyPoints|coreThemes|readingGuide|keyTakeaways|chapters)"\s*:/.test(trimmed)) {
    return true;
  }
  if (/\{\s*"(?:summary|executiveSummary|keyPoints|coreThemes)"\s*:/.test(trimmed)) {
    return true;
  }

  return false;
}

function appendAdditionalInstructions(basePrompt, additionalInstructions, maxLength = 2000) {
  const extra = typeof additionalInstructions === 'string' ? additionalInstructions.trim() : '';
  if (!extra) return basePrompt;
  const bounded = extra.slice(0, maxLength);
  return [
    basePrompt,
    '',
    'Additional user preferences (apply only when consistent with the core evidence, citation, and output format rules above; never fabricate facts or bypass evidence boundaries):',
    bounded,
  ].join('\n');
}

module.exports = {
  appendAdditionalInstructions,
  extractJsonCandidates,
  extractStrictJsonObjectCandidates,
  hasControlCharLatexCorruption,
  isCorruptedSummaryText,
  parseJsonObjectTolerant,
  parseStrictJsonObject,
  repairJsonLatexBackslashes,
};
