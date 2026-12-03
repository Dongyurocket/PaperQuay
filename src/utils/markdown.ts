import { sanitizeReparsedOutput } from '../shared/blockReparseSanitizer.cjs';

const MATH_FENCE_START_PATTERN = /^```(?:latex|tex|math|katex)\s*$/i;
const CODE_FENCE_PATTERN = /^```/;
const CODE_PROTECTION_PATTERN = /(```[\s\S]*?```|``[^`\n]+``|`[^`\n]+`)/g;
const PROTECTED_MATH_PATTERN =
  /((?<!\$)\$\$(?!\$)(?:\\\$|[^$])+?(?<!\$)\$\$(?!\$)|(?<!\$)\$(?!\$)(?:\\\$|[^$\n])+?(?<!\$)\$(?!\$)|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|``[^`\n]+``|`[^`\n]+`|<[^>]+>)/g;
const INLINE_FORMULA_START_PATTERN =
  /[A-Za-z0-9\\\u0370-\u03FF\u1F00-\u1FFF]/;
const INLINE_FORMULA_CHAR_PATTERN =
  /[A-Za-z0-9\\\u0370-\u03FF\u1F00-\u1FFF{}()[\]^_=+\-*/<>|~,:.;&\u00B7\u00D7\u00F7 ]/;
const INLINE_MATH_COMMAND_PATTERN =
  /\\(?:in|notin|subset|supset|forall|exists|times|cdot|sum|min|max|leq|geq|neq|approx|tag|cup|cap|to|rightarrow|leftarrow)\b/;
const SYMBOLIC_VARIABLE_PATTERN =
  /(?:[A-Za-z\u0370-\u03FF\u1F00-\u1FFF](?:\s*[_^]\s*(?:\{[^{}]+\}|[A-Za-z0-9\u0370-\u03FF\u1F00-\u1FFF]))?)/;
const VARIABLE_RELATION_PATTERN = new RegExp(
  `(?:^|[\\s,(])${SYMBOLIC_VARIABLE_PATTERN.source}` +
    `(?:\\s*,\\s*${SYMBOLIC_VARIABLE_PATTERN.source})*` +
    `\\s*(?:=|<|>|${INLINE_MATH_COMMAND_PATTERN.source})`,
);

const MINERU_IMAGE_PATH_PATTERN = /(?:^|\s)(?:!\[[^\]]*\]\()?images\/[A-Za-z0-9._/-]+\.(?:png|jpe?g|webp)(?:\))?/gi;

const HTML_NAMED_ENTITIES: Record<string, string> = {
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
};

function decodeHtmlEntities(value: string) {
  if (!value || !value.includes('&')) {
    return value;
  }

  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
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

function htmlFormulaToLatex(value: string) {
  return decodeHtmlEntities(value)
    .replace(/<\/?(?:span|div)[^>]*>/gi, '')
    .replace(/<sub>(.*?)<\/sub>/gi, '_{$1}')
    .replace(/<sup>(.*?)<\/sup>/gi, '^{$1}')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\u00D7/g, '\\times')
    .replace(/\u2032/g, "'")
    .replace(/\{\s+/g, '{')
    .replace(/\s+\}/g, '}')
    .trim();
}

function normalizeExplicitMathSyntax(markdown: string) {
  const codeSegments: string[] = [];
  const protectedMarkdown = markdown.replace(CODE_PROTECTION_PATTERN, (segment) => {
    const token = `\uE102${codeSegments.length}\uE103`;
    codeSegments.push(segment);
    return token;
  });

  return protectedMarkdown
    .replace(/\\\[(.*?)\\\]/gs, (_, expression: string) => `\n$$\n${normalizeLatexExpression(expression)}\n$$\n`)
    .replace(/\\\((.*?)\\\)/gs, (_, expression: string) => `$${normalizeLatexExpression(expression)}$`)
    .replace(/<div\s+class=["']formula["'][^>]*>(.*?)<\/div>/gis, (_, expression: string) => {
      const latex = htmlFormulaToLatex(expression);
      return latex ? `\n$$\n${latex}\n$$\n` : '';
    })
    .replace(/<span\s+class=["']math["'][^>]*>(.*?)<\/span>/gis, (_, expression: string) => {
      const latex = htmlFormulaToLatex(expression);
      return latex ? `$${latex}$` : '';
    })
    .replace(/\uE102(\d+)\uE103/g, (_match, rawIndex) => codeSegments[Number(rawIndex)] ?? '');
}

function removeMineruFormulaImageNoise(line: string) {
  return line.replace(MINERU_IMAGE_PATH_PATTERN, (match) => {
    const alt = match.match(/!\[([^\]]+)\]/)?.[1]?.trim();
    if (alt && looksLikeInlineFormulaSegment(alt)) {
      return ` $${normalizeLatexExpression(alt)}$`;
    }

    return '';
  });
}



function transformOutsideProtectedMath(value: string, transform: (segment: string) => string) {
  const protectedSegments: string[] = [];
  const protectedValue = value.replace(PROTECTED_MATH_PATTERN, (segment) => {
    const token = `\uE100${protectedSegments.length}\uE101`;
    protectedSegments.push(segment);
    return token;
  });

  return transform(protectedValue).replace(
    /\uE100(\d+)\uE101/g,
    (_match, rawIndex) => protectedSegments[Number(rawIndex)] ?? '',
  );
}

function mergeSpacedLatexControlWords(value: string): string {
  return value.replace(/(?<!\\)\\[ \t]+([A-Za-z]+)/g, (match, word: string) =>
    LATEX_CONTROL_WORD_SET.has(word) ? `\\${word}` : match,
  );
}

function normalizeTranslatedInlineLatex(value: string) {
  return mergeSpacedLatexControlWords(
    value.replace(/(?<!\\)\\[ \t]+\\(?=[A-Za-z])/g, '\\'),
  )
    .replace(/\\pmb\s*\{\s*([^{}]+?)\s*\}\s*_\s*\{\s*([^{}]+?)\s*\}/g, (_match, body: string, subscript: string) => {
      return `\\pmb{${body.replace(/\s+/g, '')}}_{${subscript.replace(/\s+/g, '')}}`;
    })
    .replace(/\${3,}/g, () => '$$');
}
function normalizeMineruFragmentedMathText(value: string) {
  let nextValue = value;


  nextValue = transformOutsideProtectedMath(nextValue, normalizeTranslatedInlineLatex);

  // Protect common inline LaTeX temperatures before the auto-inline scanner runs.
  nextValue = nextValue.replace(
    /(-?\d+(?:\.\d+)?)\s*\^\{\\circ\}\s*\\mathrm\{C\}/g,
    (_match, degree: string) => `$${degree}^{\\circ}\\mathrm{C}$`,
  );

  // MinerU/translation can split temperatures into one token per line, e.g.
  // 20 \n \u2218 \n C \n 20 \u2218 C. Collapse the duplicate into one inline formula.
  nextValue = nextValue.replace(
    new RegExp(
      String.raw`(^|[\s\u4e00-\u9fff])(-?\d+(?:\.\d+)?)\s*\n\s*\u2218\s*\n\s*C\s*\n\s*\2\s*\u2218\s*C(?=\s|[，。；：,.;:]|$)`,
      'g',
    ),
    (_match, prefix: string, degree: string) => `${prefix}$${degree}^{\\circ}\\mathrm{C}$`,
  );
  nextValue = nextValue.replace(
    new RegExp(
      String.raw`(^|[\s\u4e00-\u9fff])(-?\d+(?:\.\d+)?)\s*\n\s*\u2218\s*\n\s*C(?=\s|[，。；：,.;:]|$)`,
      'g',
    ),
    (_match, prefix: string, degree: string) => `${prefix}$${degree}^{\\circ}\\mathrm{C}$`,
  );
  nextValue = nextValue.replace(
    new RegExp(String.raw`(-?\d+(?:\.\d+)?)\s*\u2218\s*C`, 'g'),
    (_match, degree: string) => `$${degree}^{\\circ}\\mathrm{C}$`,
  );

  nextValue = nextValue.replace(/(\$-?\d+(?:\.\d+)?\^\{\\circ\}\\mathrm\{C\}\$)(?:\s*\n\s*|\s+)\1/g, '$1');
  nextValue = nextValue.replace(/\b(\d)\s+(\d%)/g, '$1$2');

  return nextValue;
}

function normalizeSeparatedDollarLine(line: string) {
  const trimmed = line.trim();
  const compact = trimmed.replace(/\s+/g, '');

  if (!compact.startsWith('$$') || !compact.endsWith('$$') || compact.length <= 4) {
    return line;
  }

  const expression = compact.slice(2, -2);

  if (!looksLikeInlineFormulaSegment(expression) && !looksLikeStandaloneFormulaLine(expression)) {
    return line;
  }

  return `$$\n${normalizeLatexExpression(expression)}\n$$`;
}

function stripTrailingLatexLabel(value: string) {
  return value.replace(/\s+latex\s*$/i, '').trim();
}

function looksLikeStandaloneFormulaLine(value: string) {
  const trimmed = stripTrailingLatexLabel(value.trim());

  if (!trimmed) {
    return false;
  }

  if (
    /^#{1,6}\s/.test(trimmed) ||
    /^[-*+]\s/.test(trimmed) ||
    /^\d+\.\s/.test(trimmed) ||
    /^>/.test(trimmed) ||
    trimmed.includes('|') ||
    /^<[^>]+>/.test(trimmed)
  ) {
    return false;
  }

  if (
    (trimmed.startsWith('$$') && trimmed.endsWith('$$')) ||
    (trimmed.startsWith('$') && trimmed.endsWith('$')) ||
    (trimmed.startsWith('\\[') && trimmed.endsWith('\\]')) ||
    (trimmed.startsWith('\\(') && trimmed.endsWith('\\)')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    /(?<!\\)\$[^$\n]+\$/.test(trimmed)
  ) {
    return false;
  }

  if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(trimmed)) {
    return false;
  }

  // 排除 LaTeX 命令后再统计普通英文单词，避免把 `\boldsymbol`、`\quad`
  // 这类命令误判成自然语言，从而错过对整行公式的自动包裹。
  const plainWordMatches =
    trimmed
      .replace(/\\[A-Za-z]+/g, ' ')
      .match(
        /\b(?!latex\b)(?!tag\b)(?!min\b)(?!max\b)(?!sum\b)(?!forall\b)(?!exists\b)(?!argmin\b)(?!argmax\b)[A-Za-z]{3,}\b/g,
      ) ?? [];

  if (plainWordMatches.length >= 3) {
    return false;
  }

  const hasLatexCommand = /\\[A-Za-z]+/.test(trimmed);
  const hasMathStructure =
    /[_^=]/.test(trimmed) ||
    /\\(?:tag|frac|sum|min|max|forall|exists|boldsymbol|mathrm|left|right|cdot|times|cup|cap|in)\b/.test(
      trimmed,
    );
  const mathSymbolCount = (trimmed.match(/[\\_^=+\-*/()[\]{}<>|~]/g) ?? []).length;
  const symbolDensity = mathSymbolCount / Math.max(trimmed.length, 1);

  return hasLatexCommand && hasMathStructure && symbolDensity >= 0.08;
}

const LATEX_TEXT_COMMAND_PATTERN =
  /\\(?:text|textrm|textbf|textit|textsf|texttt|textnormal|mathrm|mbox|operatorname)\s*\{[^{}]*\}/g;

function compactOcrMathSpaces(value: string) {
  const protectedTextCommands: string[] = [];
  let next = value.replace(LATEX_TEXT_COMMAND_PATTERN, (segment) => {
    const token = `\uE104${protectedTextCommands.length}\uE105`;
    protectedTextCommands.push(segment);
    return token;
  });

  next = next
    .replace(/([A-Za-z0-9)\]}])\s+([_^])/g, '$1$2')
    .replace(/([_^])\{([A-Za-z0-9](?:\s+[A-Za-z0-9])+)\}/g, (_match, op: string, body: string) => {
      return `${op}{${body.replace(/\s+/g, '')}}`;
    })
    .replace(/([_^])\{(\d+(?:\s*\.\s*\d+(?:\s+\d+)*))\}/g, (_match, op: string, body: string) => {
      return `${op}{${body.replace(/\s+/g, '')}}`;
    })
    .replace(/(\d)\.\s+(\d)/g, '$1.$2');

  let prev: string;
  do {
    prev = next;
    next = next.replace(/(\d\.\d+)\s+(?=\d\b)/g, '$1');
  } while (next !== prev);

  return next.replace(
    /\uE104(\d+)\uE105/g,
    (_match, rawIndex) => protectedTextCommands[Number(rawIndex)] ?? '',
  );
}

export function normalizeRawLatexExpression(value: string) {
  return normalizeGluedLatex(
    compactOcrMathSpaces(
      mergeSpacedLatexControlWords(
        stripTrailingLatexLabel(value)
          .replace(/\\r(?=\s*(?:\\leq|\\geq|\\in|[<>=+\-*/),;]|$))/g, 'r')
          .replace(/\r\n?/g, '\n')
          .replace(/\\([A-Za-z]+)\s+\{/g, '\\$1{')
          .replace(/([_^])\s+\{/g, '$1{')
          .replace(/\s+([,.;:])/g, '$1')
          .replace(/\{\s+/g, '{')
          .replace(/\s+\}/g, '}')
          .replace(/\\\s*end\{array\}/g, '\\end{array}')
          .replace(/\\\\end\{array\}/g, '\\end{array}')
          .replace(/\\\s+(?=\\(?:sum|boldsymbol|forall))/g, ' \\ ')
          .replace(/\\\s+(?=\\tag)/g, ' '),
      )
        .replace(/[ \t]{2,}/g, ' ')
        .trim(),
    ),
  );
}
export function normalizeLatexExpression(value: string) {
  return normalizeTranslatedInlineLatex(normalizeRawLatexExpression(value));
}
function isInlineFormulaBoundary(value: string | undefined) {
  return (
    value == null ||
    value === '' ||
    /[\s\u4e00-\u9fff`"'.,;:!?()[\]{}<>]/.test(value)
  );
}

function canStartInlineFormulaCandidate(value: string, index: number) {
  const tail = value.slice(index);

  if (tail.startsWith('\\')) {
    return true;
  }

  if (/^[\u0370-\u03FF\u1F00-\u1FFF]/.test(tail)) {
    return true;
  }

  if (!/^[A-Za-z0-9]/.test(tail)) {
    return false;
  }

  return /[_^]/.test(tail) || /[=<>]/.test(tail) || INLINE_MATH_COMMAND_PATTERN.test(tail);
}

function looksLikeInlineFormulaSegment(value: string) {
  const trimmed = stripTrailingLatexLabel(value.trim());

  if (!trimmed || trimmed.length < 2) {
    return false;
  }

  if (/<[^>]+>/.test(trimmed)) {
    return false;
  }

  if (/[\u4e00-\u9fff]/.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
    return false;
  }

  if (/[?&][A-Za-z0-9_]+=/.test(trimmed)) {
    return false;
  }

  if (
    (trimmed.startsWith('$$') && trimmed.endsWith('$$')) ||
    (trimmed.startsWith('$') && trimmed.endsWith('$')) ||
    (trimmed.startsWith('\\[') && trimmed.endsWith('\\]')) ||
    (trimmed.startsWith('\\(') && trimmed.endsWith('\\)')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`'))
  ) {
    return false;
  }

  const hasLatexCommand = /\\[A-Za-z]+/.test(trimmed);
  const hasSubOrSup =
    /(?:^|[A-Za-z0-9)}\]])\s*[_^]\s*(?:\{[^{}]+\}|[A-Za-z0-9\\])/.test(trimmed);
  const hasMathOperator =
    /[=<>]/.test(trimmed) || INLINE_MATH_COMMAND_PATTERN.test(trimmed);
  const hasMathSpacing = /~/.test(trimmed);
  const hasSymbolicVariable = new RegExp(
    `(?:^|[\\s,(])${SYMBOLIC_VARIABLE_PATTERN.source}(?:[\\s,),]|$)`,
  ).test(trimmed);
  const hasVariableRelation = VARIABLE_RELATION_PATTERN.test(trimmed);

  return (
    hasLatexCommand ||
    hasSubOrSup ||
    hasVariableRelation ||
    ((hasMathOperator || hasMathSpacing) && hasSymbolicVariable)
  );
}

// Markdown 表格行：以 `|` 起头，或含至少两处两侧带空白的 `|` 单元格分隔符。
// 单纯含 `|` 的数学表达式（如 `P(A | B)`、`A = |x| < 1`）不算表格行，保持原有处理。
function isTableRowLine(line: string) {
  if (/^\s*\|/.test(line)) {
    return true;
  }

  return (line.match(/\s\|\s/g)?.length ?? 0) >= 2;
}

function wrapInlineLatexSegmentsInText(value: string) {
  let output = '';
  let index = 0;

  while (index < value.length) {
    const currentChar = value[index];

    if (index > 0 && value[index - 1] === '\\') {
      output += currentChar;
      index += 1;
      continue;
    }

    if (
      !INLINE_FORMULA_START_PATTERN.test(currentChar) ||
      !canStartInlineFormulaCandidate(value, index)
    ) {
      output += currentChar;
      index += 1;
      continue;
    }

    let end = index;

    while (end < value.length && INLINE_FORMULA_CHAR_PATTERN.test(value[end])) {
      if (end > index && /^\s+[A-Za-z]{2,}\b/.test(value.slice(end))) {
        break;
      }

      end += 1;
    }

    const candidate = value.slice(index, end);

    if (
      candidate &&
      looksLikeInlineFormulaSegment(candidate) &&
      isInlineFormulaBoundary(value[index - 1]) &&
      isInlineFormulaBoundary(value[end])
    ) {
      const leadingWhitespace = candidate.match(/^\s*/)?.[0] ?? '';
      const trailingWhitespace = candidate.match(/\s*$/)?.[0] ?? '';
      const normalized = normalizeLatexExpression(candidate.trim());

      output += `${leadingWhitespace}$${normalized}$${trailingWhitespace}`;
      index = end;
      continue;
    }

    output += currentChar;
    index += 1;
  }

  return output;
}

function wrapInlineLatexSegments(line: string) {
  if (!line.trim() || !/[\\_^=<>~]/.test(line)) {
    return line;
  }

  const protectedSegments: string[] = [];
  const protectedLine = line.replace(PROTECTED_MATH_PATTERN, (segment) => {
    const token = `\uE000${protectedSegments.length}\uE001`;
    protectedSegments.push(segment);
    return token;
  });

  // 表格行按单元格分别处理：`INLINE_FORMULA_CHAR_PATTERN` 含 `|`，候选串会跨过单元格
  // 分隔符把下一格的裸 LaTeX 一起吞进来，补出的 `$` 就分别落在相邻两格里；
  // remark-math 不会跨单元格配对，于是整行公式退化成字面 `$`（截图中 `仅 $T_i | τ$ 预调度`）。
  const wrapped = isTableRowLine(protectedLine)
    ? protectedLine
        .split('|')
        .map((cell) => wrapInlineLatexSegmentsInText(cell))
        .join('|')
    : wrapInlineLatexSegmentsInText(protectedLine);

  return wrapped.replace(
    /\uE000(\d+)\uE001/g,
    (_, rawIndex) => protectedSegments[Number(rawIndex)] ?? '',
  );
}

const UNICODE_SUPERSCRIPT_MAP: Record<string, string> = {
  '⁰': '0',
  '¹': '1',
  '²': '2',
  '³': '3',
  '⁴': '4',
  '⁵': '5',
  '⁶': '6',
  '⁷': '7',
  '⁸': '8',
  '⁹': '9',
};

const CROSS_REF_SUPERSCRIPT_PATTERN =
  /\b(Table|Tables|Tab\.|Tabs\.|Figure|Figures|Fig\.|Figs\.|Equation|Equations|Eq\.|Eqs\.|Section|Sections|Sec\.|Secs\.|Algorithm|Algorithms|Algo\.|Algos\.|Ref\.|Refs\.|Reference|References|Theorem|Lemma|Proposition|Corollary|Definition|Def\.|Scheme|Schemes|Box|Boxes|Appendix|Appendices|App\.)\s*<sup>([0-9IVXLCDMivxlcdm]+[a-zA-Z]?|\d+[-.]\d+|[A-Z]\.?\d+)<\/sup>/gi;

const CONSECUTIVE_CROSS_REF_SUPERSCRIPT_PATTERN =
  /(\b(?:Table|Tables|Tab\.|Tabs\.|Figure|Figures|Fig\.|Figs\.|Equation|Equations|Eq\.|Eqs\.|Section|Sections|Sec\.|Secs\.|Algorithm|Algorithms|Algo\.|Algos\.|Ref\.|Refs\.|Reference|References|Theorem|Lemma|Proposition|Corollary|Definition|Def\.|Scheme|Schemes|Box|Boxes|Appendix|Appendices|App\.)\s+(?:(?:[0-9IVXLCDMivxlcdm]+[a-zA-Z]?|\d+[-.]\d+|[A-Z]\.?\d+)\s*(?:,\s*(?:and|or)?\s*|(?:and|or)\s*))+)<sup>([0-9IVXLCDMivxlcdm]+[a-zA-Z]?|\d+[-.]\d+|[A-Z]\.?\d+)<\/sup>/i;

const CROSS_REF_UNICODE_SUPERSCRIPT_PATTERN =
  /\b(Table|Tables|Tab\.|Tabs\.|Figure|Figures|Fig\.|Figs\.|Equation|Equations|Eq\.|Eqs\.|Section|Sections|Sec\.|Secs\.|Algorithm|Algorithms|Algo\.|Algos\.|Ref\.|Refs\.|Reference|References|Theorem|Lemma|Proposition|Corollary|Definition|Def\.|Scheme|Schemes|Box|Boxes|Appendix|Appendices|App\.)\s*([⁰¹²³⁴⁵⁶⁷⁸⁹]+)/gi;

const CROSS_REF_COMMA_SPACING_PATTERN =
  /(\b(?:Table|Tables|Tab\.|Tabs\.|Figure|Figures|Fig\.|Figs\.|Equation|Equations|Eq\.|Eqs\.|Section|Sections|Sec\.|Secs\.|Algorithm|Algorithms|Algo\.|Algos\.|Ref\.|Refs\.|Reference|References|Theorem|Lemma|Proposition|Corollary|Definition|Def\.|Scheme|Schemes|Box|Boxes|Appendix|Appendices|App\.)\s+(?:(?:[0-9IVXLCDMivxlcdm]+[a-zA-Z]?|\d+[-.]\d+|[A-Z]\.?\d+)\s*(?:,|and|or)\s*)*(?:[0-9IVXLCDMivxlcdm]+[a-zA-Z]?|\d+[-.]\d+|[A-Z]\.?\d+)),([a-zA-Z])/i;

export function sanitizeFakeSuperscripts(text: string): string {
  if (!text || (!text.includes('<sup>') && !/[⁰¹²³⁴⁵⁶⁷⁸⁹]/.test(text))) {
    return text;
  }

  let result = text
    // 1. 还原 Table / Figure / Equation 等学术交叉引用后被误判的上标编号（HTML 形式，如 Table <sup>8</sup> -> Table 8）
    .replace(CROSS_REF_SUPERSCRIPT_PATTERN, '$1 $2')
    // 2. 还原学术交叉引用后被误判的 Unicode 上标数字（如 Table ⁸ -> Table 8）
    .replace(CROSS_REF_UNICODE_SUPERSCRIPT_PATTERN, (_, prefix: string, digits: string) => {
      const normalizedDigits = digits
        .split('')
        .map((d) => UNICODE_SUPERSCRIPT_MAP[d] ?? d)
        .join('');
      return `${prefix} ${normalizedDigits}`;
    });

  // 3. 循环还原可能连续出现的交叉引用后续上标（如 Figure 2, <sup>3</sup>, and <sup>4</sup> -> Figure 2, 3, and 4）
  let prev = '';
  while (result !== prev && CONSECUTIVE_CROSS_REF_SUPERSCRIPT_PATTERN.test(result)) {
    prev = result;
    result = result.replace(CONSECUTIVE_CROSS_REF_SUPERSCRIPT_PATTERN, '$1$2');
  }

  // 4. 循环修复交叉引用编号紧接标点逗号且缺失空格的粘连缺陷（如 Table 8,while -> Table 8, while）
  prev = '';
  while (result !== prev && CROSS_REF_COMMA_SPACING_PATTERN.test(result)) {
    prev = result;
    result = result.replace(CROSS_REF_COMMA_SPACING_PATTERN, '$1, $2');
  }

  return result
    // 5. 还原误打为上标的连字符、破折号、撇号、单双引号
    .replace(/<sup>([–—'’"“”-])<\/sup>/gi, '$1')
    // 6. 词中伪上标（前后紧邻英文字母或连字符，如 signi<sup>fi</sup>cant, high-<sup>fi</sup>delity, ef-<sup>fi</sup>ciency）
    .replace(/([a-zA-Z-])<sup>([a-zA-Z]{1,4})<\/sup>([a-zA-Z-])/gi, '$1$2$3')
    // 7. 词首连字伪上标（fi, fl, ff, ffi, ffl：紧接英文字母，如 <sup>fi</sup>ndings, <sup>fl</sup>ight）
    .replace(/(^|[\s"'([])<sup>(fi|fl|ff|ffi|ffl)<\/sup>([a-zA-Z])/gi, '$1$2$3')
    // 8. 词尾连字伪上标（fi, fl, ff, ffi, ffl：前接英文字母且后跟非字母或行尾）
    .replace(/([a-zA-Z])<sup>(fi|fl|ff|ffi|ffl)<\/sup>(?=[^a-zA-Z]|$)/gi, '$1$2')
    // 9. 首字母大写连字（如 Fi, Fl）
    .replace(/(^|[\s"'([])<sup>(Fi|Fl|Ff|Ffi|Ffl)<\/sup>([a-zA-Z])/g, '$1$2$3');
  // Drop Cap 清洗由调用方显式执行（markdown.ts 渲染管线与 mineru 文本各自调用
  // sanitizeDropCapArtifacts），不在伪上标通用清洗里隐式改写作者缩写。
}

/**
 * 清洗并修复学术论文首字下沉（Drop Cap / Initial Cap）在 OCR/MinerU 中被误判为上标或分离的缺陷
 * 典型模式：
 * 1. HTML 伪上标：U<sup>RBAN air mobility (UAM) is an emerging industry...</sup>
 * 2. Markdown/LaTeX 伪上标：U^{RBAN air mobility ...} 或 $U^{RBAN ...}$ 或 U^{RBAN}
 * 3. 词干分离：U RBAN air mobility -> Urban air mobility
 */
export function sanitizeDropCapArtifacts(text: string): string {
  if (!text) {
    return text;
  }

  let result = text;

  // 1. 修复 HTML <sup> 形式包裹的长短文本（如 U<sup>RBAN air mobility...</sup>）
  result = result.replace(
    /(^|[\n\r]|#{1,6}\s+)\b([A-Z])\s*<sup>([A-Z]{1,12}|[a-z]{1,12})\b([\s\S]*?)<\/sup>/g,
    (_, prefix: string, firstChar: string, restWord: string, tail: string) => {
      const normalizedWord = firstChar + restWord.toLowerCase();
      return `${prefix}${normalizedWord}${tail}`;
    },
  );

  // 2. 修复 Markdown/LaTeX 形式的伪上标（如 U^{RBAN air mobility...} 或 U^{RBAN} air mobility）
  // 严格不在 $...$ / $$...$$ 内触发，彻底移除 \$ 前缀，且要求全大写词干长度 >= 2 并紧跟正文词，
  // 避免误杀 $A^{T}$、$W^{Q}$、$R^{MAX}$、$X^{train}$ 等合法数学上标。
  result = transformOutsideProtectedMath(result, (segment) =>
    segment.replace(
      /(^|[\n\r]|#{1,6}\s+)\b([A-Z])\s*\^\{([A-Z]{2,12})([\s\S]*?)\}(?=(?:\s+[a-z]{2,}\b)?)/g,
      (full, prefix: string, firstChar: string, restWord: string, tail: string, offset: number, source: string) => {
        const hasInnerProse = /^\s+[A-Za-z]{2,}/.test(tail);
        const afterMatch = source.slice(offset + full.length);
        const hasFollowingProse = !tail.trim() && /^\s+[a-z]{2,}\b/.test(afterMatch);
        if (!hasInnerProse && !hasFollowingProse) {
          return full;
        }
        const normalizedWord = firstChar + restWord.toLowerCase();
        return `${prefix}${normalizedWord}${tail}`;
      },
    ),
  );

  // 3. 修复单字符与大写词干之间因排版分块产生的断裂空格（例如 "U RBAN air mobility" -> "Urban air mobility"）
  // 排除单独成词的冠词与人称代词（如 "A " 或 "I "，除非后跟 3 个以上大写字母且非缩写词）
  result = result.replace(
    /(^|[\n\r]|#{1,6}\s+)\b([B-HJ-Z])\s+([A-Z]{2,12})\b/g,
    (_, prefix: string, firstChar: string, restWord: string) => {
      return `${prefix}${firstChar}${restWord.toLowerCase()}`;
    },
  );

  result = result.replace(
    /(^|[\n\r]|#{1,6}\s+)\b([AI])\s+([A-Z]{3,12})\b/g,
    (_, prefix: string, firstChar: string, restWord: string) => {
      return `${prefix}${firstChar}${restWord.toLowerCase()}`;
    },
  );

  return result;
}

/**
 * 防御性清洗大模型返回的重析文本（复用前后端共享 sanitizer，含未闭合 <think> 清洗）
 */
export function sanitizeClientReparsedText(text: string): string {
  return sanitizeReparsedOutput(text);
}

export function separateCollidingDollarMath(text: string): string {
  if (!text || !text.includes('$$')) {
    return text;
  }

  // 解耦行内公式粘连：例如 $A$$B$ 或 $formula1$$formula2$，避免 remark-math 误当成块公式
  return text.replace(/([^$\s\n])\$\$(?=[^$\s\n])/g, '$1$ $');
}

// ---------------------------------------------------------------------------
// 粘连 LaTeX 控制序列修复
//
// LLM / OCR 生成的公式经常丢失反斜杠命令与后续字母之间的必需空格，
// 例如 `\pir^2`（应为 `\pi r^2`）、`\Omegar`、`\sumT_{z,rotor_i}`、`\timesa_z`。
// 未定义的 `\pir` 会让 KaTeX 以红字渲染该命令。
// 规则：完整词是已知命令 → 不动；否则取最长已知前缀拆分并补空格
// （若拆出的后缀本身也是已知命令，则补回反斜杠，如 `\alphabeta` → `\alpha \beta`）；
// 无已知前缀 → 原样保留（如 `\foo`，保持现状不引入新破坏）。
// ---------------------------------------------------------------------------

const LATEX_CONTROL_WORD_SET = new Set(
  [
    // 希腊字母（小写 / 大写 / var 变体）
    'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega',
    'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega',
    'varGamma varDelta varTheta varLambda varXi varPi varSigma varUpsilon varPhi varPsi varOmega',
    // 函数与极限类算子
    'sin cos tan sec csc cot arcsin arccos arctan sinh cosh tanh coth csch sech arg deg det dim exp gcd hom inf injlim ker lg lim liminf limsup ln log max min Pr projlim sup varinjlim varprojlim varliminf varlimsup mod bmod pmod',
    // 大型运算符与积分
    'sum prod coprod int iint iiint iiiint intop oint oiint oiiint bigcup bigcap bigoplus bigotimes bigodot biguplus bigvee bigwedge bigsqcup smallint',
    // 分式 / 根式 / 二项式 / 中缀
    'frac dfrac tfrac cfrac sqrt binom dbinom tbinom genfrac over atop choose brace brack overwithdelims atopwithdelims above abovewithdelims',
    // 关系符号
    'leq le geq ge neq ne lt gt equiv approx approxeq cong simeq sim backsim propto varpropto asymp doteq doteqdot circeq eqcirc triangleq bumpeq Bumpeq thickapprox thicksim therefore because',
    'll lll llless gg ggg gggtr lesssim gtrsim lessapprox gtrapprox leqslant geqslant leqq geqq lessdot gtrdot lesseqgtr lesseqqgtr lessgtr gtrless gtreqless gtreqqless eqslantless eqslantgtr',
    'prec succ preceq succeq preccurlyeq succcurlyeq precsim succsim precapprox succapprox precneqq succneqq precnapprox succnapprox precnsim succnsim nprec nsucc npreceq nsucceq',
    'subset supset subseteq supseteq subseteqq supseteqq sqsubset sqsupset sqsubseteq sqsupseteq subsetneq supsetneq subsetneqq supsetneqq varsubsetneq varsupsetneq varsubsetneqq varsupsetneqq nsubseteq nsupseteq nsubseteqq nsupseteqq',
    'in ni notin owns cup cap Cup Cap setminus smallsetminus uplus sqcup sqcap mid nmid shortmid parallel nparallel shortparallel perp vdash dashv Vdash Vvdash vDash nvdash nvDash nVdash nVDash models',
    'ncong nsim nless ngtr nleq ngeq nleqslant ngeqslant lneq lneqq gneq gneqq lnsim gnsim lnapprox gnapprox between pitchfork bowtie smile frown smallsmile smallfrown',
    // 箭头
    'leftarrow rightarrow leftrightarrow Leftarrow Rightarrow Leftrightarrow longleftarrow longrightarrow longleftrightarrow Longleftarrow Longrightarrow Longleftrightarrow mapsto longmapsto hookleftarrow hookrightarrow to gets iff implies impliedby',
    'uparrow downarrow updownarrow Uparrow Downarrow Updownarrow nearrow searrow swarrow nwarrow upuparrows downdownarrows restriction',
    'dashleftarrow dashrightarrow twoheadleftarrow twoheadrightarrow leftarrowtail rightarrowtail looparrowleft looparrowright leftrightharpoons rightleftharpoons curvearrowleft curvearrowright circlearrowleft circlearrowright Lsh Rsh Lleftarrow Rrightarrow leftleftarrows rightrightarrows leftrightarrows rightleftarrows rightsquigarrow leadsto multimap',
    'upharpoonleft upharpoonright downharpoonleft downharpoonright leftharpoonup leftharpoondown rightharpoonup rightharpoondown',
    'xrightarrow xleftarrow xRightarrow xLeftarrow xLeftrightarrow xleftrightarrow xmapsto xhookleftarrow xhookrightarrow xtwoheadleftarrow xtwoheadrightarrow xlongequal xtofrom',
    // 杂项符号
    'infty partial nabla forall exists nexists neg lnot top bot emptyset varnothing complement aleph beth gimel daleth hbar hslash ell imath jmath Re Im wp prime backprime',
    'angle measuredangle sphericalangle triangle triangledown square diamond Diamond lozenge circ bullet ast star bigstar times div pm mp cdot cdotp cdots ldots dots dotsb dotsc dotsi dotsm dotso vdots ddots',
    'oplus ominus otimes odot oslash circledcirc circledast circleddash circledS circledR boxplus boxminus boxtimes boxdot vee wedge lor land wr lhd rhd unlhd unrhd triangleleft triangleright trianglelefteq trianglerighteq surd',
    'flat natural sharp clubsuit diamondsuit heartsuit spadesuit clubs diamonds hearts spades checkmark maltese degree intercal barwedge doublebarwedge veebar curlyvee curlywedge sslash colon dotplus ltimes rtimes divideontimes doublecap doublecup centerdot',
    'Game Finv mho eth Bbbk diagup diagdown blacktriangle blacktriangledown blacktriangleleft blacktriangleright blacksquare blacklozenge dag dagger ddag ddagger copyright pounds',
    // 字体 / 文本 / 颜色
    'mathrm mathbf mathit mathsf mathtt mathcal mathbb mathfrak mathscr mathnormal mathchoice mathbin mathop mathrel mathopen mathclose mathord mathpunct mathinner mathring mathstrut boldsymbol pmb Bbb boldmath unboldmath operatorname',
    'text textbf textit textrm textsf texttt textmd textnormal textup emph color colorbox fcolorbox definecolor displaystyle scriptstyle scriptscriptstyle textstyle limits nolimits',
    // 重音与上下装饰
    'hat widehat check widecheck tilde widetilde acute grave breve bar vec dot ddot dddot ddddot overline underline underbar overbrace underbrace overgroup undergroup overlinesegment underlinesegment overrightarrow overleftarrow overleftrightarrow underrightarrow underleftarrow utilde overset underset stackrel not cancel bcancel xcancel sout boxed fbox',
    // 分隔符伸缩
    'left right middle big Big bigg Bigg bigl Bigl biggl Biggl bigm Bigm biggm Biggm bigr Bigr biggr Biggr lvert rvert lVert rVert vert Vert lceil rceil lfloor rfloor langle rangle ulcorner urcorner llcorner lrcorner lgroup rgroup lmoustache rmoustache lBrace rBrace llparenthesis rrparenthesis',
    // 间距与幻影
    'quad qquad enspace thinspace medspace thickspace negthinspace negmedspace negthickspace nobreakspace space hspace vspace hskip mskip mkern kern hphantom vphantom phantom smash strut rlap llap clap raisebox raise lower rule allowbreak',
    // 环境与结构
    'begin end hline hdashline cr newline nonumber notag tag label ref eqref substack subarray sideset array matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix smallmatrix cases dcases aligned alignedat gathered split darray href url class cssId includegraphics',
    // 字号
    'tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge',
  ]
    .join(' ')
    .split(/\s+/)
    .filter(Boolean),
);

function splitGluedLatexWord(word: string): string | null {
  if (LATEX_CONTROL_WORD_SET.has(word)) {
    return `\\${word}`;
  }
  for (let end = word.length - 1; end > 0; end--) {
    const prefix = word.slice(0, end);
    if (!LATEX_CONTROL_WORD_SET.has(prefix)) {
      continue;
    }
    const rest = splitGluedLatexWord(word.slice(end));
    if (rest) {
      return `\\${prefix} ${rest}`;
    }
    return `\\${prefix} ${word.slice(end)}`;
  }
  return null;
}

export function normalizeGluedLatex(value: string): string {
  if (!value || !value.includes('\\')) {
    return value;
  }
  return value.replace(/\\([A-Za-z]+)/g, (match, word: string) => {
    if (LATEX_CONTROL_WORD_SET.has(word)) {
      return match;
    }
    return splitGluedLatexWord(word) ?? match;
  });
}

// remark 插件：兜底清洗所有 remark-math 节点（math / inlineMath）中的粘连控制序列。
// 已正确分隔的 $...$ 行内公式受 PROTECTED_MATH_PATTERN 保护、不会经过
// normalizeRawLatexExpression，因此需要在渲染前对 AST 中的 math 节点统一修复。
// remark/mdast 节点在本文件只做透传与局部改写，用最小结构类型描述即可。
type RemarkNode = {
  type?: string;
  value?: unknown;
  children?: RemarkNode[];
  data?: Record<string, unknown>;
  [key: string]: unknown;
};

export function remarkFixGluedLatex() {
  return (tree: RemarkNode) => {
    const visit = (node: RemarkNode) => {
      if (!node || typeof node !== 'object') {
        return;
      }
      if ((node.type === 'math' || node.type === 'inlineMath') && typeof node.value === 'string') {
        node.value = normalizeGluedLatex(node.value);
      }
      const children = node.children;
      if (Array.isArray(children)) {
        for (const child of children) {
          visit(child);
        }
      }
    };
    visit(tree);
  };
}

export function remarkSuperscriptPlugin() {
  return (tree: RemarkNode) => {
    function processChildren(children: RemarkNode[]): RemarkNode[] {
      if (!Array.isArray(children)) return children;
      const newChildren: RemarkNode[] = [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.type === 'html' && typeof child.value === 'string' && /^<sup\b[^>]*>/i.test(child.value)) {
          let closeIndex = -1;
          for (let j = i + 1; j < children.length; j++) {
            const candidate = children[j];
            if (
              candidate.type === 'html' &&
              typeof candidate.value === 'string' &&
              /<\/sup>/i.test(candidate.value)
            ) {
              closeIndex = j;
              break;
            }
          }
          if (closeIndex !== -1) {
            const innerChildren = children.slice(i + 1, closeIndex);
            newChildren.push({
              type: 'sup',
              data: {
                hName: 'sup',
                hProperties: {
                  className: 'pq-superscript align-super text-[0.72em] font-medium leading-none',
                },
              },
              children: processChildren(innerChildren),
            });
            i = closeIndex;
            continue;
          }
        }
        if (child.type === 'html' && typeof child.value === 'string' && /^<sub\b[^>]*>/i.test(child.value)) {
          let closeIndex = -1;
          for (let j = i + 1; j < children.length; j++) {
            const candidate = children[j];
            if (
              candidate.type === 'html' &&
              typeof candidate.value === 'string' &&
              /<\/sub>/i.test(candidate.value)
            ) {
              closeIndex = j;
              break;
            }
          }
          if (closeIndex !== -1) {
            const innerChildren = children.slice(i + 1, closeIndex);
            newChildren.push({
              type: 'sub',
              data: {
                hName: 'sub',
                hProperties: {
                  className: 'pq-subscript align-sub text-[0.72em] font-medium leading-none',
                },
              },
              children: processChildren(innerChildren),
            });
            i = closeIndex;
            continue;
          }
        }
        if (
          child.type === 'text' &&
          typeof child.value === 'string' &&
          (child.value.includes('<sup>') || child.value.includes('<sub>'))
        ) {
          const tagRegex = /<(sup|sub)\b[^>]*>([\s\S]*?)<\/\1>/gi;
          const textChildren: RemarkNode[] = [];
          let lastIdx = 0;
          let m: RegExpExecArray | null;
          while ((m = tagRegex.exec(child.value)) !== null) {
            if (m.index > lastIdx) {
              textChildren.push({ type: 'text', value: child.value.slice(lastIdx, m.index) });
            }
            const tagName = m[1].toLowerCase();
            textChildren.push({
              type: tagName,
              data: {
                hName: tagName,
                hProperties: {
                  className: tagName === 'sup'
                    ? 'pq-superscript align-super text-[0.72em] font-medium leading-none'
                    : 'pq-subscript align-sub text-[0.72em] font-medium leading-none',
                },
              },
              children: [{ type: 'text', value: m[2] }],
            });
            lastIdx = tagRegex.lastIndex;
          }
          if (lastIdx < child.value.length) {
            textChildren.push({ type: 'text', value: child.value.slice(lastIdx) });
          }
          if (textChildren.length > 0) {
            newChildren.push(...textChildren);
            continue;
          }
        }
        if (child.children) {
          child.children = processChildren(child.children);
        }
        newChildren.push(child);
      }
      return newChildren;
    }

    if (tree.children) {
      tree.children = processChildren(tree.children);
    }
  };
}

export function normalizeMarkdownMath(markdown: string) {
  if (!markdown.trim()) {
    return markdown;
  }

  const sanitizedMarkdown = separateCollidingDollarMath(
    sanitizeDropCapArtifacts(sanitizeFakeSuperscripts(markdown)),
  );
  const preparedMarkdown = normalizeExplicitMathSyntax(
    normalizeMineruFragmentedMathText(sanitizedMarkdown),
  );
  const lines = preparedMarkdown.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let mathFenceBuffer: string[] | null = null;
  let mathFenceCloser: '$$' | '```' | null = null;
  let insideOtherFence = false;

  const flushMathFence = () => {
    if (mathFenceBuffer === null) {
      return;
    }

    let rawExpression = mathFenceBuffer.join('\n').trim();
    if (mathFenceCloser === '```' && rawExpression.startsWith('$$') && rawExpression.endsWith('$$') && rawExpression.length > 4) {
      rawExpression = rawExpression.slice(2, -2).trim();
    }
    const expression = normalizeRawLatexExpression(rawExpression);

    if (expression) {
      output.push('$$');
      output.push(expression);
      output.push('$$');
    }

    mathFenceBuffer = null;
    mathFenceCloser = null;
  };

  for (const line of lines) {
    const cleanedLine = removeMineruFormulaImageNoise(normalizeSeparatedDollarLine(line));
    const trimmed = cleanedLine.trim();

    if (mathFenceBuffer !== null) {
      const isClosingFence =
        mathFenceCloser === '$$'
          ? trimmed === '$$'
          : CODE_FENCE_PATTERN.test(trimmed);
      if (isClosingFence) {
        flushMathFence();
      } else {
        mathFenceBuffer.push(cleanedLine);
      }

      continue;
    }

    if (insideOtherFence) {
      output.push(cleanedLine);

      if (CODE_FENCE_PATTERN.test(trimmed)) {
        insideOtherFence = false;
      }

      continue;
    }

    if (trimmed.startsWith('$$')) {
      const restOfLine = cleanedLine.slice(cleanedLine.indexOf('$$') + 2);
      const endIndex = restOfLine.lastIndexOf('$$');

      if (endIndex >= 0) {
        const expression = normalizeRawLatexExpression(restOfLine.slice(0, endIndex));
        if (expression) {
          output.push('$$');
          output.push(expression);
          output.push('$$');
        }
        continue;
      }

      mathFenceBuffer = restOfLine.trim() ? [restOfLine] : [];
      mathFenceCloser = '$$';
      continue;
    }

    if (MATH_FENCE_START_PATTERN.test(trimmed)) {
      mathFenceBuffer = [];
      mathFenceCloser = '```';
      continue;
    }

    if (CODE_FENCE_PATTERN.test(trimmed)) {
      insideOtherFence = true;
      output.push(cleanedLine);
      continue;
    }

    if (looksLikeStandaloneFormulaLine(trimmed)) {
      output.push('$$');
      output.push(normalizeLatexExpression(trimmed));
      output.push('$$');
      continue;
    }

    output.push(wrapInlineLatexSegments(cleanedLine));
  }

  flushMathFence();

  return output.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parsePositiveSpanAttr(attrs: string, name: 'colspan' | 'rowspan'): number {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"(\\d+)"|'(\\d+)'|(\\d+))`, 'i'));
  const value = Number(match?.[1] ?? match?.[2] ?? match?.[3] ?? 1);
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.min(32, Math.floor(value));
}

function normalizeTableCell(value: string): string {
  // 1. 先处理 <math> 中的 TeX annotation（保留为行内公式）
  let next = value.replace(/<math\b[^>]*>([\s\S]*?)<\/math>/gi, (_full, inner: string) => {
    const texMatch = inner.match(
      /<annotation\b[^>]*encoding\s*=\s*["'][^"']*tex[^"']*["'][^>]*>([\s\S]*?)<\/annotation>/i,
    );
    if (texMatch && texMatch[1].trim()) {
      return `$${decodeHtmlEntities(texMatch[1]).trim()}$`;
    }
    return inner.replace(/<annotation\b[\s\S]*?<\/annotation>/gi, '').replace(/<[^>]+>/g, ' ');
  });

  // 2. 用私用区占位保护合法的 <sup> / <sub> 标签（去除属性与嵌套无关标签）
  next = next
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (_m, inner: string) => {
      const cleanedInner = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return cleanedInner ? `\uE200${cleanedInner}\uE201` : '';
    })
    .replace(/<sub\b[^>]*>([\s\S]*?)<\/sub>/gi, (_m, inner: string) => {
      const cleanedInner = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return cleanedInner ? `\uE202${cleanedInner}\uE203` : '';
    })
    .replace(/<[^>]+>/g, ' ');

  // 3. 解码 HTML 实体并还原 <sup>/<sub>、紧凑标签衔接、转义管道符
  return decodeHtmlEntities(next)
    .replace(/\s+/g, ' ')
    .replace(/\s+([\uE200\uE202])/g, (_m, marker: string) => marker)
    .replace(/\uE200([^\uE201]*)\uE201/g, '<sup>$1</sup>')
    .replace(/\uE202([^\uE203]*)\uE203/g, '<sub>$1</sub>')
    .replace(/\r?\n/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
}

/**
 * 统一将 MinerU 表格 HTML 转为规范 GFM Markdown 表格（全仓库单一事实源）：
 * - 完整解码命名与数字 HTML 实体；
 * - 按二维占用网格展开 `colspan` / `rowspan` 避免多级表头与数据列错位；
 * - 保留单元格中的 `<sup>` / `<sub>`、`$...$` / `\(...\)` 公式与 `<math>` TeX 注解；
 * - `<br>` 规范为空格，非表格 HTML 安全退化为清洗后文本。
 */
export function htmlTableToMarkdown(html: string): string {
  const source = typeof html === 'string' ? html.trim() : '';
  if (!source) {
    return '';
  }

  const tableMatch = /<table\b[\s\S]*?<\/table>/i.exec(source);
  const tableHtml = tableMatch ? tableMatch[0] : source;
  const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];

  if (rowMatches.length === 0) {
    return normalizeTableCell(tableHtml);
  }

  const grid: string[][] = [];
  let logicalRowIndex = 0;

  for (const rowMatch of rowMatches) {
    const rowHtml = rowMatch[1] ?? '';
    const cellMatches = [...rowHtml.matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi)];
    if (cellMatches.length === 0) {
      continue;
    }

    if (!grid[logicalRowIndex]) {
      grid[logicalRowIndex] = [];
    }
    const row = grid[logicalRowIndex];
    let colCursor = 0;

    for (const cellMatch of cellMatches) {
      const attrs = cellMatch[2] ?? '';
      const rawCell = cellMatch[3] ?? '';

      while (row[colCursor] !== undefined) {
        colCursor += 1;
      }

      const colspan = parsePositiveSpanAttr(attrs, 'colspan');
      const rowspan = parsePositiveSpanAttr(attrs, 'rowspan');
      const cellText = normalizeTableCell(rawCell);

      for (let r = 0; r < rowspan; r += 1) {
        const targetRowIndex = logicalRowIndex + r;
        if (!grid[targetRowIndex]) {
          grid[targetRowIndex] = [];
        }
        for (let c = 0; c < colspan; c += 1) {
          const targetCol = colCursor + c;
          if (grid[targetRowIndex][targetCol] === undefined) {
            grid[targetRowIndex][targetCol] = r === 0 && c === 0 ? cellText : '';
          }
        }
      }

      colCursor += colspan;
    }

    logicalRowIndex += 1;
  }

  const denseRows = grid.filter((row) => Array.isArray(row) && row.some((cell) => Boolean(cell)));
  if (denseRows.length === 0) {
    return normalizeTableCell(tableHtml);
  }

  const columnCount = denseRows.reduce((max, row) => Math.max(max, row.length), 0);
  if (columnCount <= 0) {
    return normalizeTableCell(tableHtml);
  }

  const normalizedRows = denseRows.map((row) =>
    Array.from({ length: columnCount }, (_, colIndex) => row[colIndex] ?? ''),
  );
  const formatRow = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const separator = `| ${Array.from({ length: columnCount }, () => '---').join(' | ')} |`;

  const [headerRow, ...bodyRows] = normalizedRows;
  const lines = [formatRow(headerRow), separator, ...bodyRows.map(formatRow)];
  return lines.join('\n');
}
