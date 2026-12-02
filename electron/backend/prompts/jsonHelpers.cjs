'use strict';

const { stripUnclosedThinkTags } = require('../../../src/shared/blockReparseSanitizer.cjs');

const LATEX_ESCAPE_COMMANDS = {
  b: /^(?:beta|bar|begin|bf|big[glmrs]?|Big[glmrs]?|bigg[glmrs]?|Bigg[glmrs]?|binom|boldsymbol|bm|bot|box|bullet|bmod|bowtie|bottomrule)(?![a-zA-Z])/,
  f: /^(?:frac|forall|flat|frown|footnotesize|fbox)(?![a-zA-Z])/,
  n: /^(?:nabla|neq|ne|nu|not|notin|norm|natural|newline|noindent|nonumber|neg|nexists|ni|nwarrow|nearrow|nleq|ngeq)(?![a-zA-Z])/,
  r: /^(?:rho|rightarrow|Rightarrow|right|rangle|rceil|rfloor|rm|ref|real|Re|rightharpoonup|rightharpoondown)(?![a-zA-Z])/,
  t: /^(?:theta|Theta|tau|times|tilde|text|textbf|textit|textrm|texttt|mathrm|tan|tanh|to|top|triangle|triangledown|triangleright|triangleleft|tag|tfrac|tiny|toprule|textstyle)(?![a-zA-Z])/,
};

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
    // \x08 (\b) or \x0c (\f) followed by letters almost always came from unescaped \beta/\bar/\frac
    for (let i = 0; i < value.length - 1; i += 1) {
      const code = value.charCodeAt(i);
      if (code === 0x08 || code === 0x0c) {
        const nextCode = value.charCodeAt(i + 1);
        if ((nextCode >= 65 && nextCode <= 90) || (nextCode >= 97 && nextCode <= 122)) {
          return true;
        }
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
  parseJsonObjectTolerant,
  repairJsonLatexBackslashes,
};
