import { sanitizeReparsedOutput } from '../shared/blockReparseSanitizer.cjs';
import { decodeHtmlEntities } from '../shared/htmlEntities.cjs';
import { syncRemarkMathNodeValue } from './katexConfig.ts';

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
const STANDALONE_MARKDOWN_IMAGE_LINE_PATTERN = /^!\[[^\]]*\]\(images\/[A-Za-z0-9._/-]+\.(?:png|jpe?g|webp)\)$/i;

export function isLikelyCurrencySpan(expression: string): boolean {
  if (!expression || !expression.includes('$')) return false;
  const value = expression.replace(/\\\$/g, '');
  if (/(?:nm|km)\s*\/\$/.test(value)) return true;
  return /\$\s*\d[\d,.]*(?:\s*(?:billion|million|thousand))?\s*(?:and|to|至|到|或|[-–—/,;&])\s*\$\s*\d/.test(value)
    || /\$\s*\d[\d,.]*\s*\[[^\]]*\]\s*\([^)]*\bat\s+\$/.test(value)
    || /\$\s*\d[\d,.]*\s*\/\s*(?:km|mi|kg|h)?\s*\(\s*\$/.test(value);
}

function countPrecedingBackslashes(value: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && value[i] === '\\'; i -= 1) count += 1;
  return count;
}

function currencyDollarPositions(value: string): Set<number> {
  const positions = new Set<number>();
  const pairs = /\$\s*\d[\d,.]*(?:\s*(?:billion|million|thousand))?\s*(?:(?:and|to|至|到|或|[-–—/,;&])\s*|\[[^\]\n]*\]\s*\([^\n$]*?\bat\s+|\/\s*[A-Za-z]+\s*\(\s*)\$\s*\d[\d,.]*/gi;
  let match: RegExpExecArray | null;
  while ((match = pairs.exec(value)) !== null) {
    for (let i = match.index; i < pairs.lastIndex; i += 1) {
      if (value[i] === '$' && countPrecedingBackslashes(value, i) % 2 === 0) positions.add(i);
    }
    pairs.lastIndex = value.indexOf('$', match.index + 1);
  }
  for (const unit of value.matchAll(/(?:nm|km)\s*\/\$/g)) positions.add(unit.index! + unit[0].length - 1);
  return positions;
}

function scanProtectedSegments(value: string, includeHtml = false, codeOnly = false): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const currency = currencyDollarPositions(value);
  const findClose = (start: number, delimiter: string, allowNewline: boolean) => {
    if (countPrecedingBackslashes(value, start) % 2 === 1) return -1;
    for (let i = start + delimiter.length; i <= value.length - delimiter.length; i += 1) {
      if (value.startsWith(delimiter, i) && countPrecedingBackslashes(value, i) % 2 === 0) {
        if (currency.has(i) || (delimiter === '$' && (value[i - 1] === '$' || value[i + 1] === '$'))) continue;
        if (allowNewline || !value.slice(start, i + delimiter.length).includes('\n')) return i + delimiter.length;
      }
    }
    return -1;
  };
  let index = 0;
  while (index < value.length) {
    if (index === 0 || value[index - 1] === '\n') {
      const fence = value.slice(index).match(/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/);
      if (fence) {
        const close = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',}[ \\t]*(?:\\n|$)', 'gm');
        close.lastIndex = index + fence[0].length;
        const end = close.exec(value);
        const stop = end ? close.lastIndex : value.length;
        ranges.push([index, stop]); index = stop; continue;
      }
      const indent = value.slice(index).match(/^(?: {4}|\t)[^\n]*(?:\n|$)/);
      if (indent) { ranges.push([index, index + indent[0].length]); index += indent[0].length; continue; }
    }
    if (value[index] === '`') {
      const delimiter = value.slice(index).match(/^`+/)![0];
      const end = value.indexOf(delimiter, index + delimiter.length);
      if (end >= 0) { ranges.push([index, end + delimiter.length]); index = end + delimiter.length; continue; }
    }
    if (!codeOnly && value.startsWith('\\(', index) && countPrecedingBackslashes(value, index) % 2 === 0) {
      let end = value.indexOf('\\)', index + 2);
      while (end >= 0 && countPrecedingBackslashes(value, end) % 2 === 1) end = value.indexOf('\\)', end + 2);
      if (end >= 0) { ranges.push([index, end + 2]); index = end + 2; continue; }
    }
    if (!codeOnly && value.startsWith('\\[', index) && countPrecedingBackslashes(value, index) % 2 === 0) {
      let end = value.indexOf('\\]', index + 2);
      while (end >= 0 && countPrecedingBackslashes(value, end) % 2 === 1) end = value.indexOf('\\]', end + 2);
      if (end >= 0) { ranges.push([index, end + 2]); index = end + 2; continue; }
    }
    if (!codeOnly && value[index] === '$' && countPrecedingBackslashes(value, index) % 2 === 0) {
      if (!currency.has(index)) {
        const delimiter = value.startsWith('$$', index) ? '$$' : '$';
        const end = findClose(index, delimiter, delimiter === '$$');
        if (end >= 0) { ranges.push([index, end]); index = end; continue; }
      }
    }
    if (includeHtml && value[index] === '<') {
      const html = value.slice(index).match(/^<\/?[A-Za-z][^>]*>/);
      if (html) { ranges.push([index, index + html[0].length]); index += html[0].length; continue; }
    }
    index += 1;
  }
  return ranges;
}

function replaceProtectedSegments(value: string, transform: (segment: string) => string, includeHtml = false) {
  const ranges = scanProtectedSegments(value, includeHtml);
  if (ranges.length === 0) return transform(value);
  let output = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    output += transform(value.slice(cursor, start)) + value.slice(start, end);
    cursor = end;
  }
  return output + transform(value.slice(cursor));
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
  const protect = (segment: string) => {
    const token = `\uE102${codeSegments.length}\uE103`;
    codeSegments.push(segment);
    return token;
  };
  let protectedMarkdown = '';
  let cursor = 0;
  for (const [start, end] of scanProtectedSegments(markdown)) {
    const segment = markdown.slice(start, end);
    protectedMarkdown += markdown.slice(cursor, start);
    protectedMarkdown += segment.startsWith('\\(') || segment.startsWith('\\[') ? segment : protect(segment);
    cursor = end;
  }
  protectedMarkdown += markdown.slice(cursor);

  return protectedMarkdown
    .replace(/(?<!\\)((?:\\\\)*)\\\[([\s\S]*?)(?<!\\)\\\]/g, (_, pairs: string, expression: string) => `${pairs}\n$$\n${normalizeLatexExpression(expression)}\n$$\n`)
    .replace(/(?<!\\)((?:\\\\)*)\\\(([\s\S]*?)(?<!\\)\\\)/g, (_, pairs: string, expression: string) => `${pairs}$${normalizeLatexExpression(expression)}$`)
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
  // 独立的 Markdown 图片行（如 full.md 中的 ![](images/fig1.jpg)）保留给图片块识别，仅清理混在正文里的公式切片噪声。
  if (STANDALONE_MARKDOWN_IMAGE_LINE_PATTERN.test(line.trim())) {
    return line;
  }

  return line.replace(MINERU_IMAGE_PATH_PATTERN, (match) => {
    const alt = match.match(/!\[([^\]]+)\]/)?.[1]?.trim();
    if (alt && looksLikeInlineFormulaSegment(alt)) {
      return ` $${normalizeLatexExpression(alt)}$`;
    }

    return '';
  });
}

function transformOutsideCodeAndMath(value: string, transform: (segment: string) => string) {
  return replaceProtectedSegments(value, transform);
}

function transformOutsideProtectedMath(value: string, transform: (segment: string) => string) {
  return replaceProtectedSegments(value, transform, true);
}

function mergeSpacedLatexControlWords(value: string): string {
  return value.replace(/(?<!\\)((?:\\\\)*)\\[ \t]+([A-Za-z]+)/g, (match, pairs: string, word: string) =>
    SPACED_MERGEABLE_LATEX_WORD_SET.has(word) ? `${pairs}\\${word}` : match,
  );
}

function normalizeTranslatedInlineLatex(value: string) {
  return mergeSpacedLatexControlWords(
    value.replace(/(?<!\\)((?:\\\\)*)\\[ \t]+\\(?=[A-Za-z])/g, '$1\\'),
  )
    .replace(/\\pmb\s*\{\s*([^{}]+?)\s*\}\s*_\s*\{\s*([^{}]+?)\s*\}/g, (_match, body: string, subscript: string) => {
      return `\\pmb{${body.replace(/\s+/g, '')}}_{${subscript.replace(/\s+/g, '')}}`;
    })
    .replace(/\${3,}/g, () => '$$');
}

function normalizeMineruFragmentedMathText(value: string) {
  let nextValue = transformOutsideProtectedMath(value, (segment) => {
    let next = normalizeTranslatedInlineLatex(segment);
    next = next.replace(/(-?\d+(?:\.\d+)?)[ \t]*[°∘][ \t]*F/g, (_m, degree: string) => `$${degree}^{\\circ}\\mathrm{F}$`)
      .replace(/(\d)∘(?![ \t\n]*C)/g, '$1°');

    // 仅在受保护数学区之外包裹裸露的 LaTeX 温度，避免把已有的 $0.1^{\circ}\mathrm{C}.$ 重复套壳成 $$...$.$
    next = next.replace(
      /(-?\d+(?:\.\d+)?)\s*\^\{\\circ\}\s*\\mathrm\{([CF])\}/g,
      (_match, degree: string, unit: string) => `$${degree}^{\\circ}\\mathrm{${unit}}$`,
    );

    // MinerU/translation can split temperatures into one token per line, e.g.
    // 20 \n \u2218 \n C \n 20 \u2218 C. Collapse the duplicate into one inline formula.
    next = next.replace(
      new RegExp(
        String.raw`(^|[\s\u4e00-\u9fff])(-?\d+(?:\.\d+)?)\s*\n\s*\u2218\s*\n\s*C\s*\n\s*\2\s*\u2218\s*C(?=\s|[，。；：,.;:]|$)`,
        'g',
      ),
      (_match, prefix: string, degree: string) => `${prefix}$${degree}^{\\circ}\\mathrm{C}$`,
    );
    next = next.replace(
      new RegExp(
        String.raw`(^|[\s\u4e00-\u9fff])(-?\d+(?:\.\d+)?)\s*\n\s*\u2218\s*\n\s*C(?=\s|[，。；：,.;:]|$)`,
        'g',
      ),
      (_match, prefix: string, degree: string) => `${prefix}$${degree}^{\\circ}\\mathrm{C}$`,
    );
    next = next.replace(
      new RegExp(String.raw`(-?\d+(?:\.\d+)?)\s*\u2218\s*C`, 'g'),
      (_match, degree: string) => `$${degree}^{\\circ}\\mathrm{C}$`,
    );

    // 仅合并同一行、非小数后且非 "Table 1 5%" 类编号后的单个拆位百分比，禁止跨换行吞并不同数值（如 "85.1 \n7%"）
    next = next.replace(
      /(?<!(?:Table|Tab\.|Figure|Fig\.|Case|Step|Section|Sec\.|Part|Eq\.|No\.|#)\s)(?<![.\d\w])(\d)[ \t]+(\d%)/gi,
      '$1$2',
    );

    return next;
  });

  nextValue = nextValue.replace(/(\$-?\d+(?:\.\d+)?\^\{\\circ\}\\mathrm\{C\}\$)(?:\s*\n\s*|\s+)\1/g, '$1');

  return nextValue;
}

function normalizeSeparatedDollarLine(line: string) {
  const trimmed = line.trim();
  // 仅修复起止定界符被空格拆开的 `$ $ ... $ $`（不得删光表达式内部空白，以免破坏 \text{...} 或拼接多条同行公式）
  const hasSeparatedOpen = /^\$[ \t]+\$/.test(trimmed);
  const hasSeparatedClose = /\$[ \t]+\$$/.test(trimmed);
  if (!hasSeparatedOpen && !hasSeparatedClose) {
    return line;
  }

  const separatedMatch = trimmed.match(/^\$[ \t]*\$[ \t]*(.+?)[ \t]*\$[ \t]*\$$/);
  if (!separatedMatch) {
    return line;
  }

  const expression = separatedMatch[1]?.trim() ?? '';
  if (!expression || expression.includes('$$')) {
    return line;
  }

  if (!looksLikeInlineFormulaSegment(expression) && !looksLikeStandaloneFormulaLine(expression)) {
    return line;
  }

  const leadingIndent = line.match(/^[ \t]*/)?.[0] ?? '';
  return `${leadingIndent}$$${normalizeLatexExpression(expression)}$$`;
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

const LATEX_TEXT_COMMAND_NAME_PATTERN = /\\(?:text|textrm|textbf|textit|textsf|texttt|textnormal|mathrm|mbox|hbox|operatorname\*?|intertext|tag\*?|label|href|url)\s*\{/g;

function scanLatexTextCommands(value: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  LATEX_TEXT_COMMAND_NAME_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LATEX_TEXT_COMMAND_NAME_PATTERN.exec(value)) !== null) {
    const open = value.indexOf('{', match.index);
    let depth = 0;
    for (let i = open; i < value.length; i += 1) {
      if (value[i] === '{' && countPrecedingBackslashes(value, i) % 2 === 0) depth += 1;
      if (value[i] === '}' && countPrecedingBackslashes(value, i) % 2 === 0) {
        depth -= 1;
        if (depth === 0) { ranges.push([match.index, i + 1]); LATEX_TEXT_COMMAND_NAME_PATTERN.lastIndex = i + 1; break; }
      }
    }
  }
  return ranges;
}

function protectLatexTextCommands(value: string, transform: (segment: string) => string): string {
  const ranges = scanLatexTextCommands(value);
  if (ranges.length === 0) return transform(value);
  let output = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    output += transform(value.slice(cursor, start)) + value.slice(start, end);
    cursor = end;
  }
  return output + transform(value.slice(cursor));
}

function compactOcrMathSpaces(value: string) {
  return protectLatexTextCommands(value, (segment) => {
    const next = segment
      .replace(/([A-Za-z0-9)\]}])[ \t]+([_^])/g, '$1$2')
      .replace(/([_^])\{([A-Za-z0-9](?:[ \t]+[A-Za-z0-9])+)\}/g, (_match, op: string, body: string) => {
        return op + '{' + body.replace(/[ \t]+/g, '') + '}';
      })
      .replace(/(?<![\d.])(\d+)[ \t]*\.[ \t]*(\d(?:[ \t]+\d(?!\d|[ \t]*\/))*)(?!\d)/g, (match, whole: string, fraction: string) => {
        if (!/[ \t]/.test(match) || !/[ \t]/.test(fraction)) return match.replace(/[ \t]*\.[ \t]*/, '.');
        return whole + '.' + fraction.replace(/[ \t]+/g, '');
      });

    return next;
  });
}

export function normalizeRawLatexExpression(value: string) {
  const normalized = protectLatexTextCommands(
    stripTrailingLatexLabel(value).replace(/\r\n?/g, '\n'),
    (segment) =>
      mergeSpacedLatexControlWords(
        segment
          // 仅修复单反斜杠误识的 \r，避免把换行 `\\` 后紧跟变量 r（`\\r`）破坏成非法 `\r`
          .replace(/(?<!\\)((?:\\\\)*)\\r(?=\s*(?:\\leq|\\geq|\\in|[<>=+\-*/),;]|$))/g, '$1r')
          .replace(/\\([A-Za-z]+)[ \t]+\{/g, '\\$1{')
          .replace(/([_^])[ \t]+\{/g, '$1{')
          // 仅清理非反斜杠后的水平空格+标点，保护 `\ ,` / `\ .` 控制空格与跨行标点
          .replace(/(?<!\\)[ \t]+([,.;:])/g, '$1')
          .replace(/\{\s+/g, '{')
          .replace(/[ \t]+(?=\})/g, (match, offset: number, source: string) => {
            let slashCount = 0;
            for (let i = offset - 1; i >= 0 && source[i] === String.fromCharCode(92); i -= 1) slashCount += 1;
            return slashCount % 2 === 1 ? match : '';
          })
          .replace(/(?<!\\)((?:\\\\)*)\\[ \t]*end\{array\}/g, '$1\\end{array}')
          .replace(/(?<!\\)\\\\end\{array\}/g, '\\end{array}')
          .replace(/(?<!\\)((?:\\\\)*)\\[ \t]+(?=\\(?:sum|boldsymbol|forall))/g, '$1 \\ ')
          .replace(/(?<!\\)((?:\\\\)*)\\[ \t]+(?=\\tag)/g, '$1 '),
      )
        .replace(/[ \t]{2,}/g, ' ')
        ,
  );

  return normalizeGluedLatex(compactOcrMathSpaces(normalized));
}
export function normalizeLatexExpression(value: string) {
  return normalizeTranslatedInlineLatex(normalizeRawLatexExpression(value));
}

function isInlineFormulaStartBoundary(value: string | undefined) {
  return (
    value == null ||
    value === '' ||
    /[\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef"'`([{<,;:]/.test(value)
  );
}

function isInlineFormulaEndBoundary(value: string | undefined) {
  return (
    value == null ||
    value === '' ||
    /[\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef`"'.,;:!?()[\]{}<>]/.test(value)
  );
}

function hasBalancedInlineDelimiters(value: string): boolean {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const isHalfOpenInterval =
    (value.startsWith('[') && value.endsWith(')')) ||
    (value.startsWith('(') && value.endsWith(']'));

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    if (brace < 0) return false;
    if (!isHalfOpenInterval && (paren < 0 || bracket < 0)) return false;
  }

  if (brace !== 0) return false;
  // 允许半开数学区间 [a, b) / (a, b]
  if (paren !== 0 || bracket !== 0) {
    return isHalfOpenInterval && paren + bracket === 0;
  }
  return true;
}

function trimInlineFormulaCandidate(raw: string): { leading: string; core: string; trailing: string } {
  const leading = raw.match(/^\s*/)?.[0] ?? '';
  let core = raw.slice(leading.length);
  let trailing = '';

  const trailingSpace = core.match(/\s*$/)?.[0] ?? '';
  if (trailingSpace) {
    core = core.slice(0, core.length - trailingSpace.length);
    trailing = trailingSpace + trailing;
  }

  // 剥离句末标点与不配平的尾部闭括号，避免把普通英文句子标点吞进 `$...$`
  while (core.length > 0) {
    const last = core[core.length - 1];
    if (/[.,;:!?]/.test(last)) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const openCount = (core.match(/\(/g) ?? []).length;
      const closeCount = (core.match(/\)/g) ?? []).length;
      if (closeCount > openCount) {
        trailing = last + trailing;
        core = core.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const openCount = (core.match(/\[/g) ?? []).length;
      const closeCount = (core.match(/\]/g) ?? []).length;
      if (closeCount > openCount) {
        trailing = last + trailing;
        core = core.slice(0, -1);
        continue;
      }
    }
    const extraSpace = core.match(/[ \t]+$/)?.[0] ?? '';
    if (extraSpace) {
      trailing = extraSpace + trailing;
      core = core.slice(0, core.length - extraSpace.length);
      continue;
    }
    break;
  }

  return { leading, core, trailing };
}

function canStartInlineFormulaCandidate(value: string, index: number) {
  const tail = value.slice(index);

  if (tail.startsWith('\\')) {
    return /^\\[A-Za-z]+/.test(tail);
  }

  if (/^[\u0370-\u03FF\u1F00-\u1FFF]/.test(tail)) {
    return true;
  }

  if (!/^[A-Za-z0-9]/.test(tail)) {
    return false;
  }

  // 多字母普通英文词不能作为裸公式起点，除非该词本身紧跟 `(`、`[_^]` 或数学关系符
  const leadingWord = tail.match(/^[A-Za-z]{2,}\b/);
  if (leadingWord) {
    const rest = tail.slice(leadingWord[0].length);
    if (/^[ \t]*(?:=|<|>|\\(?:in|notin|leq|geq|neq|approx|to|rightarrow|subset|supset)\b)/.test(rest)) {
      return true;
    }
    if (/^\([^)\n]*\)[ \t]*(?:=|<|>)/.test(rest)) {
      return true;
    }
    if (/^\^\{[^{}]+\}|^_\{[^{}]+\}/.test(rest)) {
      return true;
    }
    return false;
  }

  return /[_^]/.test(tail) || /[=<>]/.test(tail) || INLINE_MATH_COMMAND_PATTERN.test(tail);
}

const URL_OR_PATH_FRAGMENT_PATTERN =
  /(?:https?:\/\/|www\.|\.(?:org|com|gov|net|edu|pdf|html?|jsp|php|xml|json)\b|\/[A-Za-z0-9_-]{3,}\/[A-Za-z0-9_-]{3,})/i;
const SNAKE_CASE_IDENTIFIER_PATTERN = /(?<![A-Za-z0-9_])[A-Za-z]{2,}(?:_[A-Za-z0-9]+)+(?![A-Za-z0-9_])/;

function looksLikeInlineFormulaSegment(value: string) {
  const trimmed = stripTrailingLatexLabel(value.trim());

  if (!trimmed || trimmed.length < 2) {
    return false;
  }

  if (/<[^>]+>/.test(trimmed)) {
    return false;
  }

  if (/[\u4e00-\u9fff]/.test(trimmed) || URL_OR_PATH_FRAGMENT_PATTERN.test(trimmed)) {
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

  // 拒绝悬空二元运算符结尾的半截公式（如 `W =`、`σ =`、`b = c/`）、目录引导点（`N=0....95`）与未配平括号
  if (/[=<>+\-*/]$/.test(trimmed) || /\.{4,}/.test(trimmed) || !hasBalancedInlineDelimiters(trimmed)) {
    return false;
  }

  // 排除代码/常量/文件名中的 snake_case 标识符（如 `CONTRACT_GRANT`、`max_iter`、`Harrier_Jump_Jet`）
  if (!/\\[A-Za-z]+/.test(trimmed) && SNAKE_CASE_IDENTIFIER_PATTERN.test(trimmed)) {
    return false;
  }

  const hasLatexCommand = /\\[A-Za-z]+/.test(trimmed);
  // 下标 `_` 仅认单 ASCII 字母或闭合括号为底（或带 `{...}` 的显式下标），拒绝 `1_1` / `foo_bar`；上标 `^` 允许数字底（如 `10^6`）
  if (!hasLatexCommand && (/\b[A-Za-z]_(?!(?:max|min|ref|tot|eff|avg|req|inf)\b)[a-z]{3,}\b/.test(trimmed) || /\d+[ \t]+[A-Za-z]_\d/.test(trimmed))) return false;
  const hasExplicitBraceScript = /(?:[A-Za-z0-9)}\]])\s*[_^]\s*\{[^{}]+\}/.test(trimmed);
  const hasSimpleSub = /(?:^|[^A-Za-z0-9_/-])(?:[A-Za-z]|[)}\]])_[A-Za-z0-9\\][A-Za-z0-9]{0,3}(?![A-Za-z0-9_])/.test(trimmed);
  const hasSimpleSup = /(?:^|[^A-Za-z0-9_/-])(?:[A-Za-z0-9]+|[)}\]])\^(?:\{[^{}]+\}|-?[A-Za-z0-9\\]{1,4})(?![A-Za-z0-9^])/.test(trimmed);
  const hasSubOrSup = hasExplicitBraceScript || hasSimpleSub || hasSimpleSup;
  const hasMathOperator =
    /[=<>]/.test(trimmed) || INLINE_MATH_COMMAND_PATTERN.test(trimmed);
  const hasSymbolicVariable = new RegExp(
    `(?:^|[\\s,(])${SYMBOLIC_VARIABLE_PATTERN.source}(?:[\\s,),]|$)`,
  ).test(trimmed);
  const hasVariableRelation = VARIABLE_RELATION_PATTERN.test(trimmed);

  return (
    hasLatexCommand ||
    hasSubOrSup ||
    hasVariableRelation ||
    (hasMathOperator && hasSymbolicVariable)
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
      !isInlineFormulaStartBoundary(value[index - 1]) ||
      !canStartInlineFormulaCandidate(value, index)
    ) {
      output += currentChar;
      index += 1;
      continue;
    }

    let end = index;

    while (end < value.length && INLINE_FORMULA_CHAR_PATTERN.test(value[end])) {
      if (end > index) {
        const remaining = value.slice(end);
        // 遇到普通多字母英文词（如 ` and `, ` where `, ` is `）或句号/冒号后接空格即停扫描
        if (/^[ \t]+[A-Za-z]{2,}\b/.test(remaining) || /^[.;:][ \t]+/.test(remaining)) {
          break;
        }
      }

      end += 1;
    }

    const rawCandidate = value.slice(index, end);
    const { leading, core, trailing } = trimInlineFormulaCandidate(rawCandidate);
    const coreEndIndex = end - trailing.length;

    if (
      core &&
      looksLikeInlineFormulaSegment(core) &&
      isInlineFormulaStartBoundary(value[index - 1]) &&
      isInlineFormulaEndBoundary(value[coreEndIndex]) &&
      !(/\d+[ \t]+$/.test(value.slice(0, index)) && /^[A-Za-z]_\d/.test(core) && !/\\[A-Za-z]+/.test(core))
    ) {
      const normalized = protectLatexTextCommands(normalizeLatexExpression(core), (fragment) => fragment
        .replace(/([_^])(-?[A-Za-z0-9]{2,}|-\d+)/g, '$1{$2}')
        .replace(/([\dA-Za-z])~(?=\d)/g, '$1\\sim '));

      output += `${leading}$${normalized}$${trailing}`;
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
  const protect = (segment: string) => {
    const token = `\uE000${protectedSegments.length}\uE001`;
    protectedSegments.push(segment);
    return token;
  };
  let protectedLine = '';
  let cursor = 0;
  for (const [start, end] of scanProtectedSegments(line, true)) {
    protectedLine += line.slice(cursor, start) + protect(line.slice(start, end));
    cursor = end;
  }
  protectedLine += line.slice(cursor);
  protectedLine = protectedLine.replace(/https?:\/\/[^\s<>()]+|www\.[^\s<>]+|\bdoi:\s*10\.\d{4,9}\/\S+|\b10\.\d{4,9}\/[^\s,;)'"<>]+|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi, protect);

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

const CROSS_REF_SUB_SUFFIX_PATTERN =
  /\b(Table|Tables|Tab\.|Tabs\.|Figure|Figures|Fig\.|Figs\.|Equation|Equations|Eq\.|Eqs\.|Section|Sections|Sec\.|Secs\.|Algorithm|Algorithms|Algo\.|Algos\.|Appendix|Appendices|App\.)(\s+\d+)<sub\b[^>]*>([a-z](?:[,.;:]|\s+[a-z]{1,4})?)<\/sub>/gi;

const MATH_SUBSCRIPT_OPERATOR_STEMS = new Set([
  'log',
  'lim',
  'min',
  'max',
  'inf',
  'sup',
  'sin',
  'cos',
  'tan',
  'exp',
  'det',
  'dim',
  'arg',
  'mod',
  'ker',
  'Var',
  'Cov',
]);

const JITTER_TWO_LETTER_PROSE_WORDS = new Set([
  'We',
  'To',
  'On',
  'By',
  'In',
  'Of',
  'At',
  'As',
  'It',
  'Is',
  'If',
  'An',
  'So',
  'No',
  'Or',
  'Be',
  'He',
  'Do',
  'Go',
  'Up',
]);

// 匹配 ASCII 字母与 Unicode 数学斜体/粗体拉丁字母（如 SUAVE 术语表中的 𝐴<sub>𝑜</sub>𝐴）
const LATIN_OR_MATH_LETTER = '[A-Za-z\\u{1D400}-\\u{1D6A5}]';
const IN_WORD_SUB_SUP_PATTERN = new RegExp(
  `(${LATIN_OR_MATH_LETTER}|-)<(sub|sup)\\b[^>]*>(${LATIN_OR_MATH_LETTER}(?:${LATIN_OR_MATH_LETTER}|-)*|-(?:${LATIN_OR_MATH_LETTER}|-)*|\\.[a-z]+)<\\/\\2>(?=${LATIN_OR_MATH_LETTER})`,
  'giu',
);

function isShortAffiliationOrCitationList(inner: string): boolean {
  const trimmed = inner.trim();
  return /^(?:(?:\d+(?:[–-]\d+)?|\[[\d,\s–-]+\]|[a-zA-Z]|[∗*†‡§¶#])(?:\s*[,，]\s*(?:\d+(?:[–-]\d+)?|\[[\d,\s–-]+\]|[a-zA-Z]|[∗*†‡§¶#]))*)$/.test(
    trimmed,
  );
}

function isLikelyProseScriptContent(
  inner: string,
  tag: 'sub' | 'sup',
  leftContext = '',
  rightContext = '',
): boolean {
  const trimmed = inner.trim();
  if (!trimmed) {
    return true;
  }
  if (tag === 'sup' && isShortAffiliationOrCitationList(trimmed)) {
    return false;
  }
  // 含有空格的短语/跨词碎片（如 <sub>s me</sub>、<sub>Emilio Botero</sub>、twist<sub>s, a</sub>nd、<sup>d t</sup>）
  if (/\s/.test(inner)) {
    const embeddedInProseWord = /[a-z]{2,}$/.test(leftContext) || /^[a-z]/.test(rightContext);
    // 仅在非正文词嵌入时保留极短的逗号分隔下标（如 C<sub>i, j</sub>），排除 twist<sub>s, a</sub>nd / experiment<sub>s, a</sub>
    if (tag === 'sub' && !embeddedInProseWord && /^[A-Za-z0-9](?:\s*,\s*[A-Za-z0-9]){1,2}$/.test(trimmed)) {
      return false;
    }
    return /[A-Za-z\u4e00-\u9fff]{2,}|[.,;:!?=]|^[a-z]\s+[a-z]/i.test(inner) || embeddedInProseWord;
  }
  return false;
}

function sanitizeFakeSubSuperscriptsOutsideMath(text: string): string {
  let result = text;
  let fakeSubCount = 0;
  let fakeSupCount = 0;

  // 1. 还原 Table / Figure / Equation 等学术交叉引用后被误判的上标/下标编号（如 Table <sup>8</sup> -> Table 8、Figure 2<sub>a</sub> -> Figure 2a）
  result = result
    .replace(CROSS_REF_SUPERSCRIPT_PATTERN, '$1 $2')
    .replace(CROSS_REF_SUB_SUFFIX_PATTERN, (_m, prefix: string, num: string, suffix: string) => {
      fakeSubCount += 1;
      return `${prefix}${num}${suffix}`;
    })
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

  // 5. 清除 MinerU 偶尔把不可见控制字符（\x01-\x05）包进 <sup>/<sub> 的噪声
  result = result.replace(
    // eslint-disable-next-line no-control-regex -- 清理 MinerU 解析 PDF 字体映射泄漏的不可见控制字符伪标签
    /<(sub|sup)\b[^>]*>[\x00-\x08\x0b\x0c\x0e-\x1f\s]+<\/\1>/gi,
    (_m, tag: string) => {
      if (tag.toLowerCase() === 'sub') fakeSubCount += 1;
      else fakeSupCount += 1;
      return ' ';
    },
  );

  // 6. 连续逐词伪上下标串（如 <sub>already</sub> <sub>in</sub> <sub>the</sub> 或 <sup>Figure</sup> <sup>3.</sup>）
  result = result.replace(
    /<(sub|sup)\b[^>]*>[^<]+<\/\1>(?:[ \t]*<\1\b[^>]*>[^<]+<\/\1>)+/gi,
    (full, rawTag: string) => {
      const tag = rawTag.toLowerCase() as 'sub' | 'sup';
      const itemRegex = new RegExp(`<${tag}\\b[^>]*>([^<]+)<\\/${tag}>`, 'gi');
      const items: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = itemRegex.exec(full)) !== null) {
        items.push(m[1]);
      }
      if (items.length < 2) {
        return full;
      }
      const hasWord3 = items.some((item) => /[A-Za-z]{3,}/.test(item));
      const word2Count = items.filter((item) => /[A-Za-z]{2,}/.test(item)).length;
      const isProseRun = hasWord3 || word2Count >= 2 || (items.length >= 3 && items.some((item) => /[a-z]{2,}/.test(item)));
      if (!isProseRun) {
        return full;
      }
      if (tag === 'sub') fakeSubCount += items.length;
      else fakeSupCount += items.length;
      return full.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi'), '');
    },
  );

  // 7. Layer 1 循环清洗：跨词空格碎片、孤立标点/运算符、词中/词首/词尾伪上下标与浮空普通词伪标签
  for (let pass = 0; pass < 10; pass += 1) {
    const beforePass = result;

    // 7a. 含空格的正文碎片或长短语（如 <sub>s me</sub>、<sub>Emilio Botero</sub>、twist<sub>s, a</sub>nd、oppose<sup>d t</sup>o）
    result = result.replace(
      /<(sub|sup)\b[^>]*>([\s\S]*?)<\/\1>/gi,
      (full, rawTag: string, inner: string, offset: number, source: string) => {
        const tag = rawTag.toLowerCase() as 'sub' | 'sup';
        const leftContext = source.slice(Math.max(0, offset - 8), offset);
        const rightContext = source.slice(offset + full.length, offset + full.length + 8);
        if (!isLikelyProseScriptContent(inner, tag, leftContext, rightContext)) {
          return full;
        }
        if (tag === 'sub') fakeSubCount += 1;
        else fakeSupCount += 1;
        return inner;
      },
    );

    // 7b. 孤立标点、等号、所有格撇号后伪下标与连字符伪上下标（保留合法离子/极限符号如 Na<sup>+</sup>、0<sup>-</sup>）
    result = result.replace(/<sup\b[^>]*>([–—'’"“”=,.;:/\\])<\/sup>/gi, (_m, ch: string) => {
      fakeSupCount += 1;
      return ch;
    });
    result = result.replace(/(\d)<sup\b[^>]*>(-)<\/sup>(?=\d)/gi, (_m, left: string, ch: string) => {
      fakeSupCount += 1;
      return `${left}${ch}`;
    });
    result = result.replace(/<sub\b[^>]*>([–—'’"“”=,.;:!?/\\、，。；： \t]{1,8})<\/sub>/gi, (_m, ch: string) => {
      fakeSubCount += 1;
      return ch;
    });
    // 连字符位于词/编号中间被拆成 <sub>-</sub>（如 self<sub>-</sub>interaction、WS004<sub>-</sub>9、X<sub>-</sub>57、6.2018<sub>-</sub> 3849）
    result = result.replace(/([A-Za-z0-9])<sub\b[^>]*>(-)<\/sub>(?=[A-Za-z0-9 \t])/g, (_m, left: string, ch: string) => {
      fakeSubCount += 1;
      return `${left}${ch}`;
    });
    // 所有格/缩写撇号后紧跟伪下标（如 SUAVE’<sub>s</sub>、CRM’<sub>s</sub>、NASA’<sub>s</sub>）
    result = result.replace(/(['’])<sub\b[^>]*>(s|t|re|ve|ll|d|m)<\/sub>(?=[^A-Za-z]|$)/gi, (_m, quote: string, suffix: string) => {
      fakeSubCount += 1;
      return `${quote}${suffix}`;
    });

    // 7c. 词中伪上下标（使用 lookahead 避免 `sepa<sup>r</sup>a<sup>t</sup>e` / `A<sub>a</sub>r<sub>o</sub>n` 重叠漏洗）
    // 注意：仅匹配字母/连字符/URL 点碎片，绝不误伤 H<sub>2</sub>O、CO<sub>2</sub>、Al<sub>2</sub>O<sub>3</sub>
    result = result.replace(IN_WORD_SUB_SUP_PATTERN, (full, left: string, rawTag: string, inner: string, offset: number, source: string) => {
      const stem = source.slice(0, offset + left.length).match(/[A-Za-z]+$/)?.[0] ?? '';
      if (fakeSubCount < 2 && fakeSupCount === 0 && /^[A-Za-z]$/.test(inner) && /^[A-Z]/.test(source.slice(offset + full.length)) && /^(?:[A-Z]|[A-Z][a-z])$/.test(stem)) return full;
      if (rawTag.toLowerCase() === 'sub') fakeSubCount += 1;
      else fakeSupCount += 1;
      return `${left}${inner}`;
    });

    // 7d. 词首伪下标（任何合法下标都不会位于小写英文词开头，如 <sub>p</sub>orted、<sub>coe</sub>ficient、<sub>non-</sub>lifting、www.<sub>g</sub>rc）
    result = result.replace(/(^|[\s"'([—–$.“‘-])<sub\b[^>]*>([A-Za-z][A-Za-z.-]{0,13})<\/sub>(?=[a-z])/gi, (_m, lead: string, inner: string) => {
      fakeSubCount += 1;
      return `${lead}${inner}`;
    });

    // 7e. 词首伪上标（连字 fi/fl/ff/ffi/ffl 及普通英文词首断裂如 <sup>B</sup>est、<sup>b</sup>etween、<sup>F</sup>requency）
    result = result.replace(
      /(^|[\s"'([—–=-])<sup\b[^>]*>(fi|fl|ff|ffi|ffl|Fi|Fl|Ff|Ffi|Ffl)<\/sup>(?=[a-zA-Z])/g,
      (_m, lead: string, inner: string) => {
        fakeSupCount += 1;
        return `${lead}${inner}`;
      },
    );
    result = result.replace(
      /(^|[\s"'([—–=-])<sup\b[^>]*>([A-Za-z]{1,4})<\/sup>(?=[a-z]{2,})/g,
      (_m, lead: string, inner: string) => {
        fakeSupCount += 1;
        return `${lead}${inner}`;
      },
    );

    // 7f. 词尾伪下标：附着在 >=2 个小写字母普通词干后的小写/连字符下标（如 Liftin<sub>g</sub>、thi<sub>s</sub>、build<sub>-up</sub>），排除数学算子与化学/单符号下标
    result = result.replace(
      /\b([A-Za-z]*[a-z]{2,})<sub\b[^>]*>(-?[a-z]{1,8}-?[,.;:]?)<\/sub>(?=[^A-Za-z]|$)/g,
      (full, stem: string, inner: string) => {
        if (inner.length === 1 && (MATH_SUBSCRIPT_OPERATOR_STEMS.has(stem) || (MATH_SUBSCRIPT_OPERATOR_STEMS.has(stem.toLowerCase()) && stem !== 'var' && stem !== 'cov'))) {
          return full;
        }
        // 保留单位缩写 lb<sub>f</sub>（磅力）
        if (/^(?:lb_[fm]|kg_[fm]|mm_Hg|in_Hg)$/.test(`${stem}_${inner}`)) {
          return full;
        }
        if (fakeSubCount === 0 && fakeSupCount === 0 && (/^(?:fraction|max|min|ref|tot|eff|crit|tip|root|val|opt|avg|req|init|inf|cruise|hover|sub|sup)$/.test(inner) || (/^min/.test(stem) && inner.length === 1))) return full;
        fakeSubCount += 1;
        return `${stem}${inner}`;
      },
    );

    // 7g. 词尾连字伪上标（fi, fl, ff, ffi, ffl）
    result = result.replace(
      /([a-zA-Z])<sup\b[^>]*>(fi|fl|ff|ffi|ffl)<\/sup>(?=[^a-zA-Z]|$)/gi,
      (_m, left: string, inner: string) => {
        fakeSupCount += 1;
        return `${left}${inner}`;
      },
    );

    // 7h. 浮空无底符号的普通词伪下标/伪上标（前面是空白/行首/标点，且内容是 >=2 字母小写英文词或长英文词，绝非合法下标或作者角标）
    result = result.replace(
      /(^|[\s"'([—–+-])<sub\b[^>]*>([a-z]{2,16}[,.;:]?|[A-Z][a-z]{2,15}[,.;:]?)<\/sub>(?=[\s,.;:!?)\]]|$)/g,
      (_m, lead: string, inner: string) => {
        fakeSubCount += 1;
        return `${lead}${inner}`;
      },
    );
    result = result.replace(
      /(^|[\s"'([—–+-])<sup\b[^>]*>([A-Za-z]{3,16}[,.;:]?)<\/sup>(?=[\s,.;:!?)\]]|$)/g,
      (full, lead: string, inner: string) => {
        // 保留极少数可能单独出现的序数或罗马数字
        if (/^(?:st|nd|rd|th|[IVXLCDM]{1,4})$/i.test(inner)) {
          return full;
        }
        fakeSupCount += 1;
        return `${lead}${inner}`;
      },
    );

    if (result === beforePass) {
      break;
    }
  }

  // 8. Layer 2 段落级基线抖动兜底：若同段已确认出现多处伪 <sub>（如 SUAVE/AIAA PDF 基线漂移），
  // 进一步还原残留的单字母+小写碎片（如 i<sub>s</sub>、t<sub>o</sub>、d<sub>rag</sub>、f<sub>orce</sub>、H<sub>z</sub>、W<sub>e</sub>、T<sub>o</sub>、O<sub>n</sub>、B<sub>y</sub>、S<sub>c</sub>iP<sub>y.</sub>），
  // 同时严格保留数字/化学式/全大写变量下标（H<sub>2</sub>O、LH<sub>2</sub>、C<sub>L</sub>、P<sub>0</sub>、V<sub>∞</sub>、NACA 64<sub>2</sub>）。
  const beforeLayer2 = result;
  if (fakeSubCount >= 2) {
    result = result.replace(
      /([A-Za-z])<sub\b[^>]*>([a-z]{1,12}-?[,.;:]?)<\/sub>(?=[^A-Za-z]|$)/g,
      (full, base: string, inner: string, offset: number, source: string) => {
        if (inner.length === 1 && /[A-Z]/.test(base) && !['H', 'I', 'A'].includes(base)) {
          const combined = `${base}${inner}`;
          const after = source.slice(offset + full.length);
          // 仅对后跟小写英文正文词的常见二字母句首词（We/To/On/By/Of/So/No/Or/Be/Do/Go/Up）还原，
          // 仍保留 C<sub>l</sub>、R<sub>v</sub>、K<sub>c</sub> 等大写单字母数学变量下标
          if (!(JITTER_TWO_LETTER_PROSE_WORDS.has(combined) && /^[ \t]+[a-z]{2,}/.test(after))) {
            return full;
          }
        }
        return `${base}${inner}`;
      },
    );
    // 清理抖动段里残留的单字母浮空伪下标（如 ` <sub>a</sub> `、` <sub>o</sub> `）
    result = result.replace(/(^|[\s"'([ ])<sub\b[^>]*>([a-z][,.;:]?)<\/sub>(?=[\s,.;:!?)\]]|$)/g, '$1$2');
  }

  if (fakeSupCount >= 1 || fakeSubCount >= 2) {
    // 抖动段中残留的词尾小写伪上标（如 spa<sup>n</sup>、presente<sup>d</sup>），避开首字母大写的作者姓氏角标（如 Smith<sup>a</sup>）
    result = result.replace(
      /\b([a-z]{2,})<sup\b[^>]*>([a-z]{1,6})<\/sup>(?=[^A-Za-z]|$)/g,
      (full, stem: string, inner: string) => {
        if (/^(?:st|nd|rd|th)$/.test(inner)) {
          return full;
        }
        return `${stem}${inner}`;
      },
    );
  }

  if (fakeSubCount > 0 || fakeSupCount > 0 || result !== beforeLayer2) {
    result = result
      .replace(CROSS_REF_SUPERSCRIPT_PATTERN, (_match, prefix: string, digits: string) => `${prefix} ${digits.replace(/\s+/g, '')}`)
      .replace(CROSS_REF_SUB_SUFFIX_PATTERN, '$1$2$3');
    let previous = '';
    while (result !== previous) {
      previous = result;
      result = result
        .replace(CONSECUTIVE_CROSS_REF_SUPERSCRIPT_PATTERN, '$1$2')
        .replace(CROSS_REF_COMMA_SPACING_PATTERN, '$1, $2');
    }
    if (result !== beforeLayer2) {
      result = result.replace(
        /(^|[\s"'([—–=-])<sup\b[^>]*>([A-Za-z]{1,4})<\/sup>(?=[a-z]{2,})/g,
        '$1$2',
      );
    }
  }

  return result;
}

export function sanitizeFakeSuperscripts(text: string): string {
  if (!text || (!/<(?:sup|sub)\b/i.test(text) && !/[⁰¹²³⁴⁵⁶⁷⁸⁹]/.test(text))) {
    return text;
  }

  return transformOutsideCodeAndMath(text, sanitizeFakeSubSuperscriptsOutsideMath);
  // Drop Cap 清洗由调用方显式执行（markdown.ts 渲染管线与 mineru 文本各自调用
  // sanitizeDropCapArtifacts），不在伪上下标通用清洗里隐式改写作者缩写。
}

const DROP_CAP_MATH_SUPERSCRIPT_BLOCKLIST = new Set([
  'MAX',
  'MIN',
  'OPT',
  'AVG',
  'REF',
  'TOT',
  'EFF',
  'NET',
  'REQ',
  'STD',
  'RMS',
  'EXP',
  'SIM',
  'EST',
  'OBS',
  'INIT',
  'OUT',
  'NEW',
  'OLD',
  'ALL',
  'SUM',
  'ABS',
  'REL',
  'ERR',
  'DEV',
  'VAR',
  'COV',
  'NOM',
  'CRIT',
  'SAT',
  'LIM',
  'BND',
  'LOW',
  'HIGH',
  'TOP',
  'BOT',
  'SUB',
  'SUP',
  'EXT',
  'INT',
  'LOC',
  'SYS',
  'MOD',
]);

// 冠词 A / 人称代词 I 后面紧跟全大写词时，绝大多数是正常缩写（如 A VTOL / A HEPS / A CFD / A SUAVE / A NASA），
// 仅在剩余词干明显是截断词根（>=6 字母，或以不可能作为独立缩写起头的双辅音/断根集群开头）时才视为 Drop Cap。
const TRUNCATED_DROP_CAP_STEM_PATTERN =
  /^(?:CC|DD|FF|GG|LL|MM|NN|PP|RR|SS|TT|LT|MP|NC|ND|NG|NK|NT|NV|RB|RC|RD|RF|RG|RK|RL|RM|RN|RP|RS|RT|RV|CT|FT|PT|XT)[A-Z]{2,}$/;

// 常见缩写、机构与单字母术语组合（避免术语表 "J ESDU empirical..." 或 "K MEANS clustering..." 被误合为 Drop Cap）
const DROP_CAP_ACRONYM_BLOCKLIST = new Set([
  'ESDU', 'NASA', 'AIAA', 'VTOL', 'EVTOL', 'STOL', 'CTOL', 'CFD', 'RANS', 'URANS', 'LES', 'DNS', 'DES',
  'FEM', 'FEA', 'BEM', 'BEMT', 'FWH', 'UAM', 'AAM', 'UAV', 'UAS', 'FAA', 'EASA', 'ICAO', 'IEEE', 'ASME',
  'NATO', 'AGARD', 'NACA', 'ONERA', 'DLR', 'JAXA', 'SUAVE', 'HEPS', 'RAY', 'AXIS', 'SPLINE', 'TEST',
  'MEANS', 'NET', 'SCORE', 'VALUE', 'RING', 'STEP', 'BODY', 'CODE', 'CURVE', 'FORCE', 'BFGS', 'ALPHA',
  'BETA', 'SQUARED', 'MODEL', 'TABLE', 'MATRIX',
]);

// 冠词 A / 人称代词 I 仅在剩余词干明确为截断词根时视为 Drop Cap（绝不误杀 "A ALGORITHM"、"A FRAMEWORK"、"A VTOL"）
const TRUNCATED_AI_DROP_CAP_PREFIX_PATTERN =
  /^(?:BSTRACT|CCORDING|DDITION|DVANCE|ERODYNAMIC|IRCRAFT|LTERNAT|LTHOUGH|NALYS|PPLICAT|PPROACH|RTIFICIAL|SSEMBL|SSESS|SSUM|TTENT|UTOMAT|UTONOM|VAILAB|VIAT|MPLEMENT|MPORTAN|MPROV|NCLUD|NCREAS|NDIVID|NDUSTR|NFORMAT|NITIAL|NNOVAT|NPUT|NSPECT|NSTEAD|NTEGR|NTEREST|NTERNAL|NTRODUC|NVESTIG|SOLAT|TERAT)[A-Z]*$/;

/**
 * 清洗并修复学术论文首字下沉（Drop Cap / Initial Cap）在 OCR/MinerU 中被误判为上标或分离的缺陷
 * 典型模式：
 * 1. HTML 伪上标：U<sup>RBAN air mobility (UAM) is an emerging industry...</sup> 或 U<sup>RBAN</sup> air mobility
 * 2. Markdown/LaTeX 伪上标：U^{RBAN air mobility ...} 或 U^{RBAN} air mobility
 * 3. 词干分离：U RBAN air mobility -> Urban air mobility
 */
export function sanitizeDropCapArtifacts(text: string): string {
  if (!text) {
    return text;
  }

  return transformOutsideCodeAndMath(text, (segment) => {
    let result = segment;

    // 1. 修复 HTML <sup> 形式包裹的首字下沉（要求全大写词干 >= 2 且伴随小写英文正文承接，绝不误杀 A<sup>T</sup> / R<sup>max</sup> / X<sup>n</sup>）
    result = result.replace(
      /(^|[\n\r])\b([A-Z])[ \t]*<sup>([A-Z]{2,12})\b([\s\S]*?)<\/sup>/g,
      (full, prefix: string, firstChar: string, restWord: string, tail: string, offset: number, source: string) => {
        const hasInnerProse = /^[ \t]+[a-z]{2,}\b/.test(tail);
        const afterMatch = source.slice(offset + full.length);
        const hasFollowingProse =
          !tail.trim() &&
          !DROP_CAP_MATH_SUPERSCRIPT_BLOCKLIST.has(restWord) &&
          /^[ \t]+(?:<sup>)?[a-z]{2,}\b/.test(afterMatch);
        if (DROP_CAP_MATH_SUPERSCRIPT_BLOCKLIST.has(restWord) || (!hasInnerProse && !hasFollowingProse)) {
          return full;
        }
        const normalizedWord = firstChar + restWord.toLowerCase();
        return `${prefix}${normalizedWord}${tail}`;
      },
    );

    // 2. 修复 Markdown/LaTeX 形式的伪上标（严格位于数学区外，要求全大写词干 >= 2 且伴随小写正文承接）
    result = result.replace(
      /(^|[\n\r])\b([A-Z])[ \t]*\^\{([A-Z]{2,12})([\s\S]*?)\}/g,
      (full, prefix: string, firstChar: string, restWord: string, tail: string, offset: number, source: string) => {
        const hasInnerProse = /^[ \t]+[a-z]{2,}\b/.test(tail);
        const afterMatch = source.slice(offset + full.length);
        const hasFollowingProse =
          !tail.trim() &&
          !DROP_CAP_MATH_SUPERSCRIPT_BLOCKLIST.has(restWord) &&
          /^[ \t]+[a-z]{2,}\b/.test(afterMatch);
        if (DROP_CAP_MATH_SUPERSCRIPT_BLOCKLIST.has(restWord) || (!hasInnerProse && !hasFollowingProse)) {
          return full;
        }
        const normalizedWord = firstChar + restWord.toLowerCase();
        return `${prefix}${normalizedWord}${tail}`;
      },
    );

    // 3. 修复单字符与大写词干之间因排版分块产生的水平断裂空格（例如 "U RBAN air mobility" -> "Urban air mobility"）
    // 严格要求：仅水平空格（禁跨换行）、紧接小写英文正文词（排除全大写标题/封面、Fortran 注释、W SR = 符号定义与术语表缩写），
    // 且对冠词 A / 代词 I 仅在明显为截断词干时触发（绝不误杀 "A VTOL"、"A ALGORITHM"、"A NASA"）。
    result = result.replace(
      /(^|[\n\r])\b([B-HJ-Z])[ \t]+([A-Z]{2,12})(?=[ \t]+[a-z]{2,}\b)/g,
      (full, prefix: string, firstChar: string, restWord: string) => {
        if (DROP_CAP_ACRONYM_BLOCKLIST.has(restWord) || DROP_CAP_MATH_SUPERSCRIPT_BLOCKLIST.has(restWord)) {
          return full;
        }
        return `${prefix}${firstChar}${restWord.toLowerCase()}`;
      },
    );

    result = result.replace(
      /(^|[\n\r])\b([AI])[ \t]+([A-Z]{4,12})(?=[ \t]+[a-z]{2,}\b)/g,
      (full, prefix: string, firstChar: string, restWord: string) => {
        if (DROP_CAP_ACRONYM_BLOCKLIST.has(restWord) || DROP_CAP_MATH_SUPERSCRIPT_BLOCKLIST.has(restWord)) {
          return full;
        }
        if (
          !TRUNCATED_DROP_CAP_STEM_PATTERN.test(restWord) &&
          !TRUNCATED_AI_DROP_CAP_PREFIX_PATTERN.test(restWord)
        ) {
          return full;
        }
        return `${prefix}${firstChar}${restWord.toLowerCase()}`;
      },
    );

    return result;
  });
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

  // 保护代码块与行内代码，并仅在处于已打开的单 `$` 行内公式上下文中把 `$A$$B$` 拆分为 `$A$ $B$`，
  // 绝不误伤中/英文紧贴的合法块公式（如 `根据$$E=mc^2$$可知`、`如下：$$a+b=c$$。`）。
  const codeSegments: string[] = [];
  let masked = '';
  let codeCursor = 0;
  for (const [start, end] of scanProtectedSegments(text, false, true)) {
    const segment = text.slice(start, end);
    masked += text.slice(codeCursor, start);
    const token = `\uE108${codeSegments.length}\uE109`;
    codeSegments.push(segment);
    masked += token;
    codeCursor = end;
  }
  masked += text.slice(codeCursor);

  const processed = masked
    .split('\n')
    .map((line) => {
      if (!line.includes('$$')) {
        return line;
      }
      const currency = currencyDollarPositions(line);
      let out = '';
      let inInline = false;
      let inDisplay = false;
      let i = 0;

      while (i < line.length) {
        if (line[i] === '$' && (countPrecedingBackslashes(line, i) % 2 === 1 || currency.has(i))) {
          out += '$';
          i += 1;
          continue;
        }

        if (line[i] === '$' && line[i + 1] === '$') {
          const prev = i > 0 ? line[i - 1] : '';
          const next = i + 2 < line.length ? line[i + 2] : '';
          if (
            inInline &&
            !inDisplay &&
            prev &&
            next &&
            !/[\s$]/.test(prev) &&
            !/[\s$]/.test(next)
          ) {
            // 正在单 `$` 行内公式内，遇到紧邻的 `$$` -> 闭合前式并打开后式
            out += '$ $';
            i += 2;
            continue;
          }
          out += '$$';
          if (!inInline) {
            inDisplay = !inDisplay;
          }
          i += 2;
          continue;
        }

        if (line[i] === '$' && !inDisplay) {
          inInline = !inInline;
          out += '$';
          i += 1;
          continue;
        }

        out += line[i];
        i += 1;
      }

      return out;
    })
    .join('\n');

  return processed.replace(
    /\uE108(\d+)\uE109/g,
    (_match, rawIndex) => codeSegments[Number(rawIndex)] ?? '',
  );
}

// ---------------------------------------------------------------------------
// 粘连 LaTeX 控制序列修复
//
// LLM / OCR 生成的公式经常丢失反斜杠命令与后续字母之间的必需空格，
// 例如 `\pir^2`（应为 `\pi r^2`）、`\Omegar`、`\sumT_{z,rotor_i}`、`\timesa_z`。
// 规则：
// 1. 完整词属于已知 KaTeX / 学术宏 / LaTeX 命令 → 原样保留；
// 2. 仅允许由“独立无参数学符号/算子/间距命令”前缀拆分出单字符变量（如 `\pi` + `r`）
//    或完整双命令拼接（如 `\alpha` + `\beta`）；
// 3. 禁止从 `\text`、`\mathbf`、`\mathsf`、`\over`、`\big`、`\col` 等宏族前缀强行切碎未知长命令
//    （如 `\textregistered`、`\textcircled`、`\overrightharpoon`、`\mathbfit`、`\cosine` 等）。
// ---------------------------------------------------------------------------

const LATEX_CONTROL_WORD_SET = new Set(
  [
    // 希腊字母（小写 / 大写 / var 变体）
    'mathbfit textdegree textmu framebox eqref ref cosine Breve astrosun itOmega dprime alpha beta gamma delta epsilon zeta eta theta vartheta iota kappa lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega digamma varkappa varcoppa',
    'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho Sigma Tau Upsilon Phi Chi Psi Omega',
    'varGamma varDelta varTheta varLambda varXi varPi varSigma varUpsilon varPhi varPsi varOmega',
    // 函数与极限类算子（含 KaTeX 与 ACADEMIC_KATEX_MACROS）
    'sin cos tan sec csc cot cosec tg ctg ch sh arcsin arccos arctan arctg arcctg sinh cosh tanh coth cth csch sech arg argmax argmin deg det dim exp gcd hom inf injlim ker lg lim liminf limsup ln log max min Pr plim projlim sup varinjlim varprojlim varliminf varlimsup mod bmod pmod pod tr diag rank sign Var Cov',
    // 大型运算符与积分
    'sum prod coprod int iint iiint iiiint idotsint intop oint oiint oiiint bigcup bigcap bigoplus bigotimes bigodot biguplus bigvee bigwedge bigsqcup smallint',
    // 分式 / 根式 / 二项式 / 中缀
    'frac dfrac tfrac cfrac sqrt binom dbinom tbinom genfrac over atop choose brace brack overwithdelims atopwithdelims above abovewithdelims',
    // 关系符号（含 coloneqq 等 KaTeX 扩展关系符）
    'leq le geq ge neq ne lt gt equiv approx approxeq cong simeq sim backsim backsimeq propto varpropto asymp doteq doteqdot Doteq circeq eqcirc eqsim triangleq bumpeq Bumpeq thickapprox thicksim therefore because',
    'll lll llless gg ggg gggtr lesssim gtrsim lessapprox gtrapprox leqslant geqslant leqq geqq lessdot gtrdot lesseqgtr lesseqqgtr lessgtr gtrless gtreqless gtreqqless eqslantless eqslantgtr',
    'prec succ preceq succeq preccurlyeq succcurlyeq precsim succsim precapprox succapprox precneqq succneqq precnapprox succnapprox precnsim succnsim nprec nsucc npreceq nsucceq',
    'subset supset subseteq supseteq subseteqq supseteqq Subset Supset sqsubset sqsupset sqsubseteq sqsupseteq subsetneq supsetneq subsetneqq supsetneqq varsubsetneq varsupsetneq varsubsetneqq varsupsetneqq nsubseteq nsupseteq nsubseteqq nsupseteqq sub sube supe',
    'in isin ni notin notni owns cup cap Cup Cap setminus smallsetminus uplus sqcup sqcap mid nmid shortmid parallel nparallel shortparallel perp vdash dashv Vdash Vvdash vDash nvdash nvDash nVdash nVDash models',
    'ncong nsim nless ngtr nleq ngeq nleqslant ngeqslant nleqq ngeqq lneq lneqq gneq gneqq lnsim gnsim lnapprox gnapprox lvertneqq gvertneqq between pitchfork bowtie Join smile frown smallsmile smallfrown',
    'coloneq coloneqq colonequals colonapprox colonsim colonminus coloncolon coloncolonapprox coloncolonequals coloncolonminus coloncolonsim Coloneq Coloneqq Colonapprox Colonsim dblcolon vcentcolon ordinarycolon ratio eqcolon eqqcolon Eqcolon Eqqcolon equalscolon equalscoloncolon approxcolon approxcoloncolon simcolon simcoloncolon minuscolon minuscoloncolon fallingdotseq risingdotseq imageof origof',
    // 箭头
    'leftarrow rightarrow leftrightarrow Leftarrow Rightarrow Leftrightarrow longleftarrow longrightarrow longleftrightarrow Longleftarrow Longrightarrow Longleftrightarrow mapsto longmapsto hookleftarrow hookrightarrow to gets iff implies impliedby larr rarr harr lrarr Larr Rarr Harr Lrarr lArr rArr hArr lrArr',
    'uparrow downarrow updownarrow Uparrow Downarrow Updownarrow uarr darr uArr dArr Uarr Darr nearrow searrow swarrow nwarrow upuparrows downdownarrows restriction',
    'dashleftarrow dashrightarrow twoheadleftarrow twoheadrightarrow leftarrowtail rightarrowtail looparrowleft looparrowright leftrightharpoons rightleftharpoons curvearrowleft curvearrowright circlearrowleft circlearrowright Lsh Rsh Lleftarrow Rrightarrow leftleftarrows rightrightarrows leftrightarrows rightleftarrows rightsquigarrow leftrightsquigarrow leadsto multimap',
    'nleftarrow nrightarrow nleftrightarrow nLeftarrow nRightarrow nLeftrightarrow relbar Relbar cdleftarrow cdrightarrow cdlongequal',
    'upharpoonleft upharpoonright downharpoonleft downharpoonright leftharpoonup leftharpoondown rightharpoonup rightharpoondown',
    'xrightarrow xleftarrow xRightarrow xLeftarrow xLeftrightarrow xleftrightarrow xmapsto xhookleftarrow xhookrightarrow xtwoheadleftarrow xtwoheadrightarrow xlongequal xtofrom xleftharpoonup xleftharpoondown xrightharpoonup xrightharpoondown xleftrightharpoons xrightleftharpoons xleftequilibrium xrightequilibrium',
    // 杂项符号
    'infty infin partial nabla forall exists exist nexists neg lnot top bot empty emptyset varnothing complement aleph alef alefsym beth gimel daleth hbar hslash ell imath jmath Re Im real reals Reals Complex cnums natnums wp weierp prime backprime backepsilon',
    'angle angl angln measuredangle sphericalangle triangle vartriangle triangledown square Box diamond Diamond lozenge circ bigcirc bullet bull ast star bigstar times div pm mp plusmn cdot cdotp sdot cdots ldots ldotp dots dotsb dotsc dotsi dotsm dotso dotsx vdots varvdots ddots iddots adots hdots DOTSB DOTSI DOTSX',
    'oplus ominus otimes odot oslash circledcirc circledast circleddash circledS circledR boxplus boxminus boxtimes boxdot vee wedge lor land wr amalg lhd rhd unlhd unrhd triangleleft triangleright trianglelefteq trianglerighteq vartriangleleft vartriangleright surd bigtriangleup bigtriangledown',
    'flat natural sharp clubsuit diamondsuit heartsuit spadesuit clubs diamonds hearts spades checkmark maltese degree celsius intercal barwedge doublebarwedge veebar curlyvee curlywedge curlyeqprec curlyeqsucc sslash colon dotplus ltimes rtimes leftthreetimes rightthreetimes divideontimes doublecap doublecup centerdot minuso',
    'Game Finv mho eth Bbbk diagup diagdown blacktriangle blacktriangledown blacktriangleleft blacktriangleright blacksquare blacklozenge dag dagger Dagger ddag ddagger copyright pounds yen sect S P AA AE OE aa ae oe O o ss i j H c d u v t lq rq',
    // 字体 / 文本 / 颜色（含 KaTeX 完整文本与字体命令、ACADEMIC_KATEX_MACROS 与常见 LaTeX 宏）
    'mathrm mathbf mathit mathsf mathtt mathcal mathbb mathbbm mathds mathfrak mathscr mathnormal mathbfit mathsfit mathchoice mathbin mathop mathrel mathopen mathclose mathord mathpunct mathinner mathring mathstrut mathllap mathrlap mathclap mathellipsis mathsterling boldsymbol pmb bm Bbb bold rm bf it sf tt cal frak sl sc boldmath unboldmath operatorname operatornamewithlimits',
    'RR NN ZZ EE PP CC QQ N R Z',
    'text textbf textit textrm textsf texttt textmd textnormal textup textsl textsc textcolor textdegree textregistered textcircled textcopyright textmu textdagger textdaggerdbl textdollar textellipsis textemdash textendash textgreater textless textbackslash textbar textbardbl textbraceleft textbraceright textasciicircum textasciitilde textunderscore textquotedblleft textquotedblright textquoteleft textquoteright textsterling textyen textvisiblespace TextOrMath emph mbox hbox color colorbox fcolorbox pagecolor definecolor displaystyle scriptstyle scriptscriptstyle textstyle sixptsize limits nolimits xspace',
    'blue red green gray orange pink purple maroonA maroonB maroonC maroonD maroonE blueA blueB blueC blueD blueE greenA greenB greenC greenD greenE goldA goldB goldC goldD goldE grayA grayB grayC grayD grayE grayF grayG grayH grayI mintA mintB mintC purpleA purpleB purpleC purpleD purpleE redA redB redC redD redE tealA tealB tealC tealD tealE kaBlue kaGreen',
    // 重音与上下装饰
    'hat widehat check widecheck tilde widetilde acute grave breve bar vec dot ddot dddot ddddot overline underline underbar overbrace underbrace overbracket underbracket overgroup undergroup overlinesegment underlinesegment overrightarrow Overrightarrow overleftarrow overleftrightarrow overleftharpoon overrightharpoon underrightarrow underleftarrow underleftrightarrow utilde overset underset stackrel not cancel bcancel xcancel sout boxed fbox phase',
    // 分隔符伸缩
    'left right middle big Big bigg Bigg bigl Bigl biggl Biggl bigm Bigm biggm Biggm bigr Bigr biggr Biggr lvert rvert lVert rVert vert Vert lceil rceil lfloor rfloor langle rangle lang rang lbrace rbrace lbrack rbrack lparen rparen llbracket rrbracket ulcorner urcorner llcorner lrcorner lgroup rgroup lmoustache rmoustache lBrace rBrace llparenthesis rrparenthesis backslash bra ket braket Bra Ket Braket set Set',
    // 间距与幻影
    'quad qquad enspace enskip thinspace medspace thickspace negthinspace negmedspace negthickspace tmspace nobreakspace nobreak space hspace vspace hskip mskip mkern kern hphantom vphantom phantom smash strut rlap llap clap raisebox raise lower rule allowbreak vcenter hfill vfill',
    // 环境、宏定义与结构
    'begin end begingroup endgroup bgroup egroup hline hdashline cr newline nonumber notag tag label ref eqref substack subarray sideset array arraystretch matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix smallmatrix cases dcases aligned alignedat gathered split darray multline multicolumn intertext href url class cssId htmlClass htmlData htmlId htmlStyle includegraphics def gdef edef xdef let futurelet newcommand renewcommand providecommand global noexpand expandafter relax show message errmessage verb char TeX LaTeX KaTeX And sp',
    // 字号
    'tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge',
  ]
    .join(' ')
    .split(/\s+/)
    .filter(Boolean),
);

const SPACED_MERGEABLE_LATEX_WORD_SET = new Set(
  [
    'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega',
    'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega',
    'sum prod coprod int iint iiint oint bigcup bigcap frac dfrac tfrac cfrac sqrt binom',
    'leq geq neq approx equiv simeq cong propto subset supset subseteq supseteq notin leftarrow rightarrow leftrightarrow Leftarrow Rightarrow Leftrightarrow mapsto',
    'times cdot pm mp div infty partial nabla forall exists emptyset cdots ldots vdots ddots circ degree',
    'mathrm mathbf mathit mathsf mathtt mathcal mathbb boldsymbol pmb bm operatorname quad qquad',
  ].join(' ').split(/\s+/).filter((word) => word.length >= 2),
);

// 仅允许由真正“独立无参数学符号/算子/间距命令”作为粘连拆分前缀（如 \pir -> \pi r、\Omegar -> \Omega r、\sumT -> \sum T），
// 严禁把 \text、\mathbf、\mathsf、\over、\big、\col、\not、\cos 等宏族前缀错拆未知命令。
const GLUED_SPLITTABLE_PREFIX_SET = new Set(
  [
    // 希腊字母
    'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega',
    'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega',
    'varGamma varDelta varTheta varLambda varXi varPi varSigma varUpsilon varPhi varPsi varOmega',
    // 大型算子、二元运算、常用关系与间距
    'sum prod coprod int iint iiint oint bigcup bigcap bigoplus bigotimes times cdot div pm mp partial nabla infty forall exists',
    'leq geq neq approx equiv sim simeq cong propto subset supset subseteq supseteq notin',
    'leftarrow rightarrow leftrightarrow Leftarrow Rightarrow Leftrightarrow mapsto',
    'quad qquad',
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
    if (!GLUED_SPLITTABLE_PREFIX_SET.has(prefix)) {
      continue;
    }
    const suffix = word.slice(end);
    // 情形 A：命令粘连单个数学变量字母（如 \pir -> \pi r、\Omegar -> \Omega r、\DeltaX -> \Delta X、\cdotu -> \cdot u）
    if (suffix.length === 1) {
      return `\\${prefix} ${suffix}`;
    }
    // 情形 B：两个已知独立数学符号/算子命令直接粘连（如 \alphabeta -> \alpha \beta、\pirho -> \pi \rho）
    if (GLUED_SPLITTABLE_PREFIX_SET.has(suffix)) {
      return `\\${prefix} \\${suffix}`;
    }
  }
  return null;
}

export function normalizeGluedLatex(value: string): string {
  if (!value || !value.includes('\\')) {
    return value;
  }
  return value.replace(/(?<!\\)((?:\\\\)*)\\([A-Za-z]+)/g, (match, pairs: string, word: string) => {
    if (LATEX_CONTROL_WORD_SET.has(word)) {
      return match;
    }
    const split = splitGluedLatexWord(word);
    return split ? `${pairs}${split}` : match;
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
        syncRemarkMathNodeValue(node, normalizeGluedLatex(node.value));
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
    function findMatchingCloseTagIndex(children: RemarkNode[], startIndex: number, tagName: 'sup' | 'sub'): number {
      const tags = new RegExp(`<(/?)${tagName}\\b[^>]*>`, 'gi');
      let depth = 1;
      for (let j = startIndex + 1; j < children.length; j++) {
        const candidate = children[j];
        if (candidate.type !== 'html' || typeof candidate.value !== 'string') {
          continue;
        }
        for (const match of candidate.value.matchAll(tags)) {
          depth += match[1] ? -1 : 1;
          if (depth === 0) return j;
        }
      }
      return -1;
    }

    function processChildren(children: RemarkNode[]): RemarkNode[] {
      if (!Array.isArray(children)) return children;
      const newChildren: RemarkNode[] = [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.type === 'html' && typeof child.value === 'string' && /<(sup|sub)\b[^>]*>[\s\S]*?<\/\1>/i.test(child.value)) {
          newChildren.push(...processChildren([{ ...child, type: 'text' }]));
          continue;
        }
        if (child.type === 'html' && typeof child.value === 'string' && /^<sup\b[^>]*>/i.test(child.value)) {
          const closeIndex = findMatchingCloseTagIndex(children, i, 'sup');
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
          const closeIndex = findMatchingCloseTagIndex(children, i, 'sub');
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
          /<(?:sup|sub)\b/i.test(child.value)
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

function measureLeadingIndent(line: string): { width: number; raw: string } {
  let width = 0;
  let idx = 0;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch === ' ') {
      width += 1;
      idx += 1;
    } else if (ch === '\t') {
      width += 4 - (width % 4);
      idx += 1;
    } else {
      break;
    }
  }
  return { width, raw: line.slice(0, idx) };
}

function stripLeadingIndentByWidth(value: string, targetWidth: number): string {
  if (targetWidth <= 0) {
    return value;
  }
  let col = 0;
  let idx = 0;
  while (idx < value.length && col < targetWidth) {
    const ch = value[idx];
    if (ch === ' ') {
      col += 1;
      idx += 1;
    } else if (ch === '\t') {
      const nextCol = col + (4 - (col % 4));
      if (nextCol > targetWidth) {
        return ' '.repeat(nextCol - targetWidth) + value.slice(idx + 1);
      }
      col = nextCol;
      idx += 1;
    } else {
      break;
    }
  }
  return value.slice(idx);
}

function isThematicBreakLine(trimmed: string): boolean {
  return /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(trimmed);
}

function isNonParagraphBlockLine(trimmed: string): boolean {
  return (
    /^#{1,6}(?:[ \t]|$)/.test(trimmed) ||
    isThematicBreakLine(trimmed) ||
    trimmed.startsWith('>')
  );
}

function parseListMarkerContentIndent(
  line: string,
  lineIndent: number,
): { contentIndent: number; hasContent: boolean; isNonParagraphStart: boolean } | null {
  const rest = line.replace(/^[ \t]*/, '');
  if (isThematicBreakLine(rest)) {
    return null;
  }
  const match = rest.match(/^([-*+]|\d{1,9}[.)])([ \t]*)(.*)$/);
  if (!match) {
    return null;
  }
  const marker = match[1];
  const afterMarkerSpaces = match[2];
  const content = match[3];
  if (afterMarkerSpaces.length === 0 && content.length > 0) {
    return null;
  }
  const afterMarkerCol = lineIndent + marker.length;
  let spaceWidth = 0;
  let col = afterMarkerCol;
  for (const ch of afterMarkerSpaces) {
    const delta = ch === '\t' ? 4 - (col % 4) : 1;
    spaceWidth += delta;
    col += delta;
  }
  const trimmedContent = content.trim();
  const effectiveGap = !trimmedContent || spaceWidth >= 5 ? 1 : Math.max(1, spaceWidth);
  return {
    contentIndent: afterMarkerCol + effectiveGap,
    hasContent: trimmedContent.length > 0,
    isNonParagraphStart: trimmedContent.length > 0 && isNonParagraphBlockLine(trimmedContent),
  };
}

const MARKDOWN_NORMALIZE_CACHE_MAX_ENTRIES = 1000;
const MARKDOWN_NORMALIZE_CACHE_MAX_INPUT_LENGTH = 64 * 1024;
const markdownNormalizeCache = new Map<string, string>();

export function clearMarkdownNormalizeCache(): void {
  markdownNormalizeCache.clear();
}

export function normalizeMarkdownMath(markdown: string, options?: { skipOcrHeuristics?: boolean }) {
  if (!markdown.trim()) {
    return markdown;
  }

  const skipOcrHeuristics = Boolean(options?.skipOcrHeuristics);
  const canCache = markdown.length <= MARKDOWN_NORMALIZE_CACHE_MAX_INPUT_LENGTH;
  const cacheKey = canCache ? `${skipOcrHeuristics ? '1' : '0'}\0${markdown}` : '';

  if (canCache) {
    const cached = markdownNormalizeCache.get(cacheKey);
    if (cached !== undefined) {
      markdownNormalizeCache.delete(cacheKey);
      markdownNormalizeCache.set(cacheKey, cached);
      return cached;
    }
  }

  let sanitizedMarkdown = separateCollidingDollarMath(markdown);
  if (!skipOcrHeuristics) sanitizedMarkdown = sanitizeDropCapArtifacts(sanitizeFakeSuperscripts(sanitizedMarkdown));
  const preparedMarkdown = normalizeExplicitMathSyntax(
    normalizeMineruFragmentedMathText(sanitizedMarkdown),
  );
  const lines = preparedMarkdown.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let mathFenceBuffer: string[] | null = null;
  let mathFenceCloser: '$$' | '```' | null = null;
  let insideOtherFence = false;
  let fenceCharacter = '`';
  let fenceLength = 3;
  let otherFenceIndent = 0;
  let mathFenceIndent = 0;
  let mathPrefix = '';
  let mathBodyPrefix = '';
  const listIndentStack: number[] = [];
  let inParagraph = false;

  const pushDisplayFormulaBlock = (expression: string, openPrefix: string, bodyPrefix: string) => {
    output.push(openPrefix + '$$');
    for (const exprLine of expression.split('\n')) {
      output.push(exprLine.trim() ? bodyPrefix + exprLine : '');
    }
    output.push(bodyPrefix + '$$');
  };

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
      pushDisplayFormulaBlock(expression, mathPrefix, mathBodyPrefix);
    }

    mathFenceBuffer = null;
    mathFenceCloser = null;
    mathFenceIndent = 0;
    mathPrefix = '';
    mathBodyPrefix = '';
  };

  for (const line of lines) {
    const rawTrimmed = line.trim();
    const { width: lineIndent, raw: rawLeadingIndent } = measureLeadingIndent(line);
    const rawFenceMatch = line.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
    const isMatchingClosingFence = (baseIndent: number) =>
      Boolean(
        rawFenceMatch &&
        lineIndent <= baseIndent + 3 &&
        rawFenceMatch[2][0] === fenceCharacter &&
        rawFenceMatch[2].length >= fenceLength &&
        !rawFenceMatch[3].trim(),
      );

    if (insideOtherFence) {
      output.push(line);

      if (isMatchingClosingFence(otherFenceIndent)) {
        insideOtherFence = false;
        otherFenceIndent = 0;
        inParagraph = false;
      }

      continue;
    }

    if (mathFenceBuffer !== null) {
      const isClosingFence =
        mathFenceCloser === '$$'
          ? /^(?:>\s*)?\$\$/.test(rawTrimmed)
          : isMatchingClosingFence(mathFenceIndent);
      if (isClosingFence) {
        const dollarFence = mathFenceCloser === '$$';
        const tailPrefix = mathBodyPrefix;
        flushMathFence();
        inParagraph = false;
        if (dollarFence) {
          const tail = rawTrimmed.replace(/^(?:>\s*)?\$\$/, '').trim();
          if (tail) {
            output.push(tailPrefix + wrapInlineLatexSegments(tail));
            inParagraph = true;
          }
        }
      } else {
        const strippedLine = mathPrefix.includes('>')
          ? line.replace(/^\s*> ?/, '')
          : stripLeadingIndentByWidth(line, measureLeadingIndent(mathBodyPrefix).width);
        mathFenceBuffer.push(removeMineruFormulaImageNoise(strippedLine));
      }

      continue;
    }

    // 空行不立即清空列表缩进栈，留给下一非空行的缩进决定是否仍在列表内
    if (!rawTrimmed) {
      inParagraph = false;
      output.push(line);
      continue;
    }

    while (listIndentStack.length > 0 && listIndentStack[listIndentStack.length - 1] > lineIndent) {
      listIndentStack.pop();
    }
    const activeListIndent = listIndentStack.length > 0 ? listIndentStack[listIndentStack.length - 1] : 0;
    const relativeIndent = lineIndent - activeListIndent;

    // 仅在真正属于缩进代码块（相对当前活动列表正文缩进 >= 4 且非紧随无空行段落续行）时跳过
    if (relativeIndent >= 4 && !inParagraph) {
      output.push(line);
      continue;
    }

    const fenceMatch =
      rawFenceMatch &&
      relativeIndent <= 3 &&
      !(rawFenceMatch[2][0] === '`' && rawFenceMatch[3].includes('`'))
        ? rawFenceMatch
        : null;

    if (fenceMatch) {
      fenceCharacter = fenceMatch[2][0];
      fenceLength = fenceMatch[2].length;
    }
    if (fenceMatch && /^(?:latex|tex|math|katex)\s*$/i.test(fenceMatch[3].trim())) {
      mathFenceBuffer = [];
      mathFenceCloser = '```';
      mathFenceIndent = lineIndent;
      mathPrefix = rawLeadingIndent;
      mathBodyPrefix = rawLeadingIndent;
      inParagraph = false;
      continue;
    }

    if (fenceMatch) {
      insideOtherFence = true;
      otherFenceIndent = lineIndent;
      inParagraph = false;
      output.push(line);
      continue;
    }

    const listItem = relativeIndent <= 3 ? parseListMarkerContentIndent(line, lineIndent) : null;
    if (listItem) {
      listIndentStack.push(listItem.contentIndent);
    }
    const nextInParagraph = listItem
      ? listItem.hasContent && !listItem.isNonParagraphStart
      : !isNonParagraphBlockLine(rawTrimmed);

    const cleanedLine = removeMineruFormulaImageNoise(
      normalizeSeparatedDollarLine(
        line.replace(/^([ \t]*)\${3,}(.*?)\${3,}$/, (_m, indent: string, inner: string) => `${indent}$$${inner}$$`),
      ),
    );
    const trimmed = cleanedLine.trim();
    const blockIndent = relativeIndent <= 3 ? rawLeadingIndent : ' '.repeat(activeListIndent);

    const prefixedDisplay = cleanedLine.match(/^([ \t]*(?:[-*+] |>[ \t]*))\$\$(.*)$/);
    if (prefixedDisplay && !prefixedDisplay[2].includes('$$')) {
      mathPrefix = prefixedDisplay[1];
      mathBodyPrefix = mathPrefix.replace(/[-*+] /g, '  ');
      mathFenceBuffer = prefixedDisplay[2].trim() ? [prefixedDisplay[2]] : [];
      mathFenceCloser = '$$';
      inParagraph = false;
      continue;
    }

    if (!trimmed.startsWith('$$') || (trimmed.match(/\$\$/g)?.length ?? 0) > 2) {
      let normalizedLine = '';
      let cursor = 0;
      for (const [start, end] of scanProtectedSegments(cleanedLine)) {
        const segment = cleanedLine.slice(start, end);
        normalizedLine += cleanedLine.slice(cursor, start) + (segment.startsWith('$$') ? '$$' + normalizeRawLatexExpression(segment.slice(2, -2)) + '$$' : segment);
        cursor = end;
      }
      if (cursor) {
        output.push(wrapInlineLatexSegments(normalizedLine + cleanedLine.slice(cursor)));
        inParagraph = nextInParagraph;
        continue;
      }
    }

    if (trimmed.startsWith('$$')) {
      const restOfLine = cleanedLine.slice(cleanedLine.indexOf('$$') + 2);
      const endIndex = restOfLine.indexOf('$$');

      if (endIndex >= 0) {
        const expression = normalizeRawLatexExpression(restOfLine.slice(0, endIndex));
        const trailingAfterClose = restOfLine.slice(endIndex + 2);
        if (expression) {
          pushDisplayFormulaBlock(expression, blockIndent, blockIndent);
        }
        if (trailingAfterClose.trim()) {
          output.push(blockIndent + wrapInlineLatexSegments(trailingAfterClose.trim()));
          inParagraph = true;
        } else {
          inParagraph = false;
        }
        continue;
      }

      mathPrefix = blockIndent;
      mathBodyPrefix = blockIndent;
      mathFenceBuffer = restOfLine.trim() ? [restOfLine] : [];
      mathFenceCloser = '$$';
      inParagraph = false;
      continue;
    }

    if (looksLikeStandaloneFormulaLine(trimmed)) {
      pushDisplayFormulaBlock(normalizeLatexExpression(trimmed), blockIndent, blockIndent);
      inParagraph = false;
      continue;
    }

    output.push(wrapInlineLatexSegments(cleanedLine));
    inParagraph = nextInParagraph;
  }

  flushMathFence();

  const normalized = output.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();

  if (canCache) {
    if (markdownNormalizeCache.size >= MARKDOWN_NORMALIZE_CACHE_MAX_ENTRIES) {
      const oldestKey = markdownNormalizeCache.keys().next().value;
      if (oldestKey !== undefined) {
        markdownNormalizeCache.delete(oldestKey);
      }
    }
    markdownNormalizeCache.set(cacheKey, normalized);
  }

  return normalized;
}

function parsePositiveSpanAttr(attrs: string, name: 'colspan' | 'rowspan'): number {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"(\\d+)"|'(\\d+)'|(\\d+))`, 'i'));
  const value = Number(match?.[1] ?? match?.[2] ?? match?.[3] ?? 1);
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.min(32, Math.floor(value));
}

function flattenMathMl(value: string): string {
  const stack: Array<{ tag: string; children: string[] }> = [{ tag: '', children: [] }];
  for (const token of value.match(/<[^>]+>|[^<]+/g) ?? []) {
    const tag = token.match(/^<(\/?)([\w:-]+)/);
    if (!tag) {
      stack[stack.length - 1].children.push(decodeHtmlEntities(token).trim());
    } else if (!tag[1] && !token.endsWith('/>')) {
      stack.push({ tag: tag[2].toLowerCase(), children: [] });
    } else if (tag[1] && stack.length > 1) {
      const node = stack.pop()!;
      const parts = node.children.filter(Boolean);
      let text = parts.join('');
      if (node.tag === 'mfrac') text = parts.join('/');
      if (node.tag === 'msup') text = `${parts[0] ?? ''}^{${parts[1] ?? ''}}`;
      if (node.tag === 'msub') text = `${parts[0] ?? ''}_{${parts[1] ?? ''}}`;
      if (node.tag === 'msubsup') text = `${parts[0] ?? ''}_{${parts[1] ?? ''}}^{${parts[2] ?? ''}}`;
      if (node.tag === 'msqrt') text = `√(${text})`;
      if (node.tag === 'annotation') text = '';
      stack[stack.length - 1].children.push(text);
    }
  }
  return stack[0].children.join('');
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
    return flattenMathMl(inner);
  });

  const mathSegments: string[] = [];
  let cursor = 0;
  let masked = '';
  for (const [start, end] of scanProtectedSegments(next)) {
    masked += next.slice(cursor, start) + `\uE204${mathSegments.length}\uE205`;
    mathSegments.push(next.slice(start, end));
    cursor = end;
  }
  next = masked + next.slice(cursor);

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
    .replace(/\uE204(\d+)\uE205/g, (_match, index: string) => decodeHtmlEntities(mathSegments[Number(index)]))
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

  const tables: string[] = [];
  const tableStack: number[] = [];
  for (const match of source.matchAll(/<\/?table\b[^>]*>/gi)) {
    if (!/^<\//.test(match[0])) tableStack.push(match.index!);
    else if (tableStack.length) {
      const start = tableStack.pop()!;
      if (!tableStack.length) tables.push(source.slice(start, match.index! + match[0].length));
    }
  }
  if (tables.length > 1) return tables.map(htmlTableToMarkdown).join('\n\n');
  const tableHtml = tables[0] ?? source;
  const rowMatches: Array<Array<{ attrs: string; content: string }>> = [];
  let tableDepth = 0;
  let rowCells: Array<{ attrs: string; content: string }> | null = null;
  let cell: { attrs: string; content: string } | null = null;
  let cellStart = 0;
  for (const match of tableHtml.matchAll(/<\/?(?:table|tr|th|td)\b[^>]*>/gi)) {
    const tag = match[0].match(/^<(\/?)(\w+)/)!;
    const closing = Boolean(tag[1]);
    const name = tag[2].toLowerCase();
    if (name === 'table') {
      tableDepth += closing ? -1 : 1;
      continue;
    }
    if (tableDepth !== (tables.length ? 1 : 0)) continue;
    if (name === 'tr') {
      if (!closing) { rowCells = []; rowMatches.push(rowCells); }
      else rowCells = null;
    } else if (!closing && rowCells) {
      cell = { attrs: match[0], content: '' };
      rowCells.push(cell);
      cellStart = match.index! + match[0].length;
    } else if (closing && cell) {
      cell.content = tableHtml.slice(cellStart, match.index!);
      cell = null;
    }
  }

  if (rowMatches.length === 0) {
    return normalizeTableCell(tableHtml);
  }

  const grid: string[][] = [];
  let logicalRowIndex = 0;

  for (const cellMatches of rowMatches) {

    if (!grid[logicalRowIndex]) {
      grid[logicalRowIndex] = [];
    }
    const row = grid[logicalRowIndex];
    let colCursor = 0;

    for (const cellMatch of cellMatches) {
      const attrs = cellMatch.attrs;
      let rawCell = cellMatch.content;
      const nestedStack: number[] = [];
      const nestedRanges: Array<[number, number]> = [];
      for (const nested of rawCell.matchAll(/<\/?table\b[^>]*>/gi)) {
        if (!/^<\//.test(nested[0])) nestedStack.push(nested.index!);
        else if (nestedStack.length) {
          const start = nestedStack.pop()!;
          if (!nestedStack.length) nestedRanges.push([start, nested.index! + nested[0].length]);
        }
      }
      for (const [start, end] of nestedRanges.reverse()) {
        const compact = htmlTableToMarkdown(rawCell.slice(start, end)).split('\n')
          .filter((line) => !/^\|[\s|:-]+\|$/.test(line))
          .map((line) => line.replace(/^\|\s*|\s*\|$/g, '').replace(/ \| /g, ', ')).join(' / ');
        rawCell = rawCell.slice(0, start) + ' ' + compact + ' ' + rawCell.slice(end);
      }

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

  const denseRows = grid.slice(0, rowMatches.length);
  if (denseRows.length === 0) {
    return normalizeTableCell(tableHtml);
  }

  const columnCount = denseRows.reduce((max, row) => Math.max(max, row.length), 1);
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
