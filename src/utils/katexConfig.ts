import katex, { type KatexOptions } from 'katex';

interface KatexMacroContext {
  consumeArgs(numArgs: number): unknown;
}

type KatexMacroValue = string | ((context: KatexMacroContext) => string);

/**
 * 全仓库统一维护的学术论文常用 KaTeX 宏集合。
 * 覆盖 `\bm`、`\label`、`\nonumber`、`\notag`、`\mbox`、`\degree`、`\celsius`、
 * `\mathbbm`、常用黑板粗体集合及优化算子。
 */
export const ACADEMIC_KATEX_MACROS: Readonly<Record<string, KatexMacroValue>> = Object.freeze({
  '\\bm': '\\boldsymbol{#1}',
  '\\mathbfit': '\\boldsymbol{#1}',
  '\\label': (context: KatexMacroContext) => {
    context.consumeArgs(1);
    return '';
  },
  '\\nonumber': '',
  '\\notag': '',
  '\\mbox': '\\text{#1}',
  '\\degree': '^{\\circ}',
  '\\textdegree': '^{\\circ}',
  '\\textmu': '\\mu',
  '\\framebox': '\\boxed{#1}',
  '\\eqref': '\\text{(#1)}',
  '\\ref': '\\text{#1}',
  '\\celsius': '^{\\circ}\\mathrm{C}',
  '\\mathbbm': '\\mathbb{#1}',
  '\\RR': '\\mathbb{R}',
  '\\NN': '\\mathbb{N}',
  '\\ZZ': '\\mathbb{Z}',
  '\\EE': '\\mathbb{E}',
  '\\PP': '\\mathbb{P}',
  '\\CC': '\\mathbb{C}',
  '\\QQ': '\\mathbb{Q}',
  '\\argmax': '\\operatorname*{arg\\,max}',
  '\\argmin': '\\operatorname*{arg\\,min}',
  '\\tr': '\\operatorname{tr}',
  '\\diag': '\\operatorname{diag}',
  '\\rank': '\\operatorname{rank}',
  '\\sign': '\\operatorname{sign}',
  '\\Var': '\\operatorname{Var}',
  '\\Cov': '\\operatorname{Cov}',
  '\\xspace': '',
  '\\emph': '\\textit{#1}',
  '\\cosine': '\\cos',
  '\\Breve': '\\breve{#1}',
  '\\astrosun': '\\odot',
  '\\itOmega': '\\mathit{\\Omega}',
  '\\dprime': "\\prime\\prime",
});

/**
 * KaTeX 渲染遇到 `\def` / `\newcommand` 时会原地修改传入的 `macros` 对象，
 * 每次调用必须提供浅拷贝副本以防跨公式污染。
 */
export function createAcademicKatexMacros(): Record<string, KatexMacroValue> {
  return { ...ACADEMIC_KATEX_MACROS };
}

export function createAcademicKatexOptions(
  overrides: Partial<KatexOptions> = {},
): KatexOptions {
  const extraMacros =
    overrides.macros && typeof overrides.macros === 'object'
      ? (overrides.macros as Record<string, KatexMacroValue>)
      : undefined;

  return {
    strict: 'ignore',
    throwOnError: false,
    trust: false,
    ...overrides,
    macros: extraMacros
      ? { ...ACADEMIC_KATEX_MACROS, ...extraMacros }
      : createAcademicKatexMacros(),
  };
}

/**
 * rehype-katex 插件配置工厂（返回独立选项对象与宏映射）。
 */
export function createRehypeKatexOptions(overrides: Partial<KatexOptions> = {}): KatexOptions {
  return createAcademicKatexOptions({
    strict: 'ignore',
    throwOnError: false,
    trust: false,
    ...overrides,
  });
}

function convertEqnarrayToAligned(latex: string): string {
  return latex.replace(
    /\\begin\{eqnarray\*?\}([\s\S]*?)\\end\{eqnarray\*?\}/g,
    (_full, body: string) => {
      // eqnarray 常使用 3 列 `lhs & = & rhs` 或续行 `& + & rhs`，转为 aligned 的 2 列
      const normalizedBody = body.replace(
        /&\s*([=<>+\-≤≥≈]|\\(?:leq|geq|neq|approx|equiv|sim|simeq|propto|in|notin|subset|subseteq|to|rightarrow|Rightarrow|pm|mp|times|cdot))\s*&/g,
        '&$1 ',
      );
      return `\\begin{aligned}${normalizedBody}\\end{aligned}`;
    },
  );
}

const LEGACY_TEX_FONT_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  rm: '\\mathrm',
  bf: '\\mathbf',
  it: '\\mathit',
  cal: '\\mathcal',
  sf: '\\mathsf',
  tt: '\\mathtt',
});

function buildMatchingBraceMap(value: string): Map<number, number> {
  const closeMap = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '{' && countPrecedingBackslashes(value, i) % 2 === 0) {
      stack.push(i);
    } else if (ch === '}' && countPrecedingBackslashes(value, i) % 2 === 0) {
      const open = stack.pop();
      if (open !== undefined) {
        closeMap.set(open, i);
      }
    }
  }
  return closeMap;
}

function hasContextualLegacyFontPrefix(source: string, braceIndex: number): boolean {
  let cursor = braceIndex - 1;
  while (cursor >= 0 && /\s/.test(source[cursor])) {
    cursor -= 1;
  }
  if (cursor < 0) return false;
  const ch = source[cursor];
  if (ch === '_' || ch === '^') {
    return countPrecedingBackslashes(source, cursor) % 2 === 0;
  }
  if (/[A-Za-z]/.test(ch)) {
    let start = cursor;
    while (start > 0 && /[A-Za-z]/.test(source[start - 1])) {
      start -= 1;
    }
    return start > 0 && source[start - 1] === '\\' && countPrecedingBackslashes(source, start - 1) % 2 === 0;
  }
  return false;
}

function normalizeLegacyTexFonts(latex: string): string {
  if (!latex.includes('{\\')) return latex;
  const closeMap = buildMatchingBraceMap(latex);

  const transformRange = (start: number, end: number): string => {
    let out = '';
    let i = start;
    while (i < end) {
      if (latex[i] === '{' && countPrecedingBackslashes(latex, i) % 2 === 0) {
        const closeIndex = closeMap.get(i);
        if (closeIndex !== undefined && closeIndex < end) {
          const innerRaw = latex.slice(i + 1, closeIndex);
          const legacyMatch = innerRaw.match(/^\\(rm|bf|it|cal|sf|tt)\s+([\s\S]+)$/);
          if (legacyMatch) {
            const command = LEGACY_TEX_FONT_COMMANDS[legacyMatch[1]];
            const bodyStart = i + 1 + (innerRaw.length - legacyMatch[2].length);
            const normalizedBody = transformRange(bodyStart, closeIndex);
            if (hasContextualLegacyFontPrefix(latex, i)) {
              out += `{{${command}{${normalizedBody}}}}`;
            } else {
              out += `${command}{${normalizedBody}}`;
            }
            i = closeIndex + 1;
            continue;
          }
        }
      }
      out += latex[i];
      i += 1;
    }
    return out;
  };

  return transformRange(0, latex.length);
}

const LEFT_RIGHT_TOKEN_PATTERN =
  /(?<!\\)((?:\\\\)*)\\(left|right)(?=\s*(?:[()[\]|/.<>]|\\(?:[{}|]|langle|rangle|lvert|rvert|lVert|rVert|lceil|rceil|lfloor|rfloor|lbrace|rbrace|lbrack|rbrack|lgroup|rgroup|lmoustache|rmoustache|vert|Vert|backslash|uparrow|downarrow|updownarrow|Uparrow|Downarrow|Updownarrow)))/g;

const BALANCED_MATH_ENVIRONMENTS = new Set([
  'aligned',
  'alignedat',
  'gathered',
  'split',
  'cases',
  'dcases',
  'array',
  'darray',
  'matrix',
  'pmatrix',
  'bmatrix',
  'Bmatrix',
  'vmatrix',
  'Vmatrix',
  'smallmatrix',
]);

const ENV_REQUIRED_ARG_COUNT: Record<string, number> = {
  array: 1,
  darray: 1,
  alignedat: 1,
};

function countPrecedingBackslashes(value: string, index: number): number {
  let count = 0;
  let cursor = index - 1;
  while (cursor >= 0 && value[cursor] === '\\') {
    count += 1;
    cursor -= 1;
  }
  return count;
}

function consumeBalancedBraceGroup(value: string, start: number): number {
  let cursor = start;
  while (cursor < value.length && /\s/.test(value[cursor])) {
    cursor += 1;
  }
  if (value[cursor] !== '{') {
    return start;
  }
  let depth = 0;
  for (let i = cursor; i < value.length; i += 1) {
    if (value[i] === '{' && countPrecedingBackslashes(value, i) % 2 === 0) {
      depth += 1;
    } else if (value[i] === '}' && countPrecedingBackslashes(value, i) % 2 === 0) {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return start;
}

function findMatchingEnvEnd(value: string, envName: string, bodyStart: number): { endStart: number; endAfter: number } | null {
  const tokenRe = /\\(begin|end)\s*\{([A-Za-z*]+)\}/g;
  tokenRe.lastIndex = bodyStart;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(value)) !== null) {
    if (countPrecedingBackslashes(value, match.index) % 2 === 1) {
      continue;
    }
    if (match[2] !== envName) {
      continue;
    }
    if (match[1] === 'begin') {
      depth += 1;
    } else {
      depth -= 1;
      if (depth === 0) {
        return { endStart: match.index, endAfter: tokenRe.lastIndex };
      }
    }
  }
  return null;
}

function balanceLeftRightUnit(unit: string, allowTrailingTag: boolean): string {
  const tokens: Array<{ kind: 'left' | 'right' }> = [];
  let cursor = 0;
  let rebuilt = '';

  while (cursor < unit.length) {
    if (unit[cursor] === '\\' && countPrecedingBackslashes(unit, cursor) % 2 === 0) {
      const beginMatch = unit.slice(cursor).match(/^\\begin\s*\{([A-Za-z*]+)\}/);
      if (beginMatch) {
        const envName = beginMatch[1];
        const afterBegin = cursor + beginMatch[0].length;
        const matched = findMatchingEnvEnd(unit, envName, afterBegin);
        if (matched) {
          if (BALANCED_MATH_ENVIRONMENTS.has(envName)) {
            let bodyStart = afterBegin;
            // 可选对齐参数（如 \begin{array}[t]{r l}）
            const optMatch = unit.slice(bodyStart).match(/^\s*\[[^\]]*\]/);
            if (optMatch) {
              bodyStart += optMatch[0].length;
            }
            const reqArgs = ENV_REQUIRED_ARG_COUNT[envName] ?? 0;
            for (let a = 0; a < reqArgs; a += 1) {
              bodyStart = consumeBalancedBraceGroup(unit, bodyStart);
            }
            const header = unit.slice(cursor, bodyStart);
            const innerBody = unit.slice(bodyStart, matched.endStart);
            const closer = unit.slice(matched.endStart, matched.endAfter);
            rebuilt += `${header}${balanceLeftRightEnvBody(innerBody)}${closer}`;
          } else {
            rebuilt += unit.slice(cursor, matched.endAfter);
          }
          cursor = matched.endAfter;
          continue;
        }
      }

      LEFT_RIGHT_TOKEN_PATTERN.lastIndex = cursor;
      const lrMatch = LEFT_RIGHT_TOKEN_PATTERN.exec(unit);
      if (lrMatch && lrMatch.index === cursor) {
        tokens.push({ kind: lrMatch[2] === 'left' ? 'left' : 'right' });
        rebuilt += lrMatch[0];
        cursor += lrMatch[0].length;
        continue;
      }
    }
    rebuilt += unit[cursor];
    cursor += 1;
  }

  let depth = 0;
  let missingLeft = 0;
  for (const token of tokens) {
    if (token.kind === 'left') {
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
    } else {
      missingLeft += 1;
    }
  }
  const missingRight = depth;

  if (missingLeft === 0 && missingRight === 0) {
    return rebuilt;
  }

  let output = rebuilt;
  if (missingLeft > 0) {
    output = `${'\\left. '.repeat(missingLeft)}${output}`;
  }
  if (missingRight > 0) {
    const closing = ' \\right.'.repeat(missingRight);
    const trailingTagMatch = allowTrailingTag ? output.match(/(\s*\\tag\*?\{[^{}]*\}\s*)$/) : null;
    if (trailingTagMatch && trailingTagMatch.index !== undefined) {
      output = `${output.slice(0, trailingTagMatch.index)}${closing}${trailingTagMatch[1]}`;
    } else {
      output = `${output}${closing}`;
    }
  }

  return output;
}

function balanceLeftRightEnvBody(body: string): string {
  const parts: string[] = [];
  let cellStart = 0;
  let cursor = 0;
  let braceDepth = 0;

  while (cursor < body.length) {
    const ch = body[cursor];
    if (ch === '\\' && countPrecedingBackslashes(body, cursor) % 2 === 0) {
      const beginMatch = body.slice(cursor).match(/^\\begin\s*\{([A-Za-z*]+)\}/);
      if (beginMatch) {
        const matched = findMatchingEnvEnd(body, beginMatch[1], cursor + beginMatch[0].length);
        if (matched) {
          cursor = matched.endAfter;
          continue;
        }
      }
      if (braceDepth === 0 && body[cursor + 1] === '\\') {
        parts.push(balanceLeftRightUnit(body.slice(cellStart, cursor), false));
        const rowBreakMatch = body.slice(cursor).match(/^\\\\\*?(?:\s*\[[^\]]*\])?/);
        const delim = rowBreakMatch ? rowBreakMatch[0] : '\\\\';
        parts.push(delim);
        cursor += delim.length;
        cellStart = cursor;
        continue;
      }
      cursor += 2;
      continue;
    }

    if (ch === '{' && countPrecedingBackslashes(body, cursor) % 2 === 0) {
      braceDepth += 1;
    } else if (ch === '}' && countPrecedingBackslashes(body, cursor) % 2 === 0) {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === '&' && braceDepth === 0 && countPrecedingBackslashes(body, cursor) % 2 === 0) {
      parts.push(balanceLeftRightUnit(body.slice(cellStart, cursor), false));
      parts.push('&');
      cursor += 1;
      cellStart = cursor;
      continue;
    }

    cursor += 1;
  }

  parts.push(balanceLeftRightUnit(body.slice(cellStart), false));
  return parts.join('');
}

function balanceLeftRightDelimiters(latex: string): string {
  if (!latex.includes('\\left') && !latex.includes('\\right')) {
    return latex;
  }

  return balanceLeftRightUnit(latex, true);
}

function normalizeTagPlacement(latex: string, displayMode: boolean): string {
  if (!latex.includes('\\tag')) {
    return latex;
  }

  // 行内模式 KaTeX 不支持 \tag{...}，安全降级为括号编号以免报错
  if (!displayMode) {
    return replaceTags(latex, false);
  }

  if (countTags(latex) >= 2) return replaceTags(latex, true);

  // 把位于 aligned / gathered / split 等内部末尾的 \tag{...} 提到环境外部
  return latex.replace(
    /(\\tag\s*\*?\s*\{[^{}]*\})\s*(\\end\{(?:aligned|alignedat|gathered|split|cases|dcases|array)\})\s*$/,
    '$2 $1',
  );
}

function normalizeRepeatedScripts(latex: string): string {
  return latex.replace(
    /((?:\\[A-Za-z]+(?:\{[^{}]*\})?|[A-Za-z0-9])_(?:\{(?:\\[A-Za-z]+\{[^{}]*\}|[^{}])*\}|\\[A-Za-z]+(?:\{[^{}]*\})?|[A-Za-z0-9]))_(\{(?:[^{}]|\{[^{}]*\})*\}|\\[A-Za-z]+(?:\{[^{}]*\})?|[A-Za-z0-9])|((?:\\[A-Za-z]+(?:\{[^{}]*\})?|[A-Za-z0-9])\^(?:\{[^{}]*\}|[A-Za-z0-9]))\^(\{(?:[^{}]|\{[^{}]*\})*\}|\\[A-Za-z]+(?:\{[^{}]*\})?|[A-Za-z0-9])/g,
    (_match, subBase: string | undefined, subScript: string | undefined, supBase: string | undefined, supScript: string | undefined) => {
      if (subBase) return `{${subBase}}_${subScript!.startsWith('{') ? subScript : `{${subScript}}`}`;
      return `{${supBase}}^${supScript!.startsWith('{') ? supScript : `{${supScript}}`}`;
    },
  );
}

function strictKatexPasses(latex: string, displayMode: boolean): boolean {
  try {
    katex.renderToString(latex, createAcademicKatexOptions({ displayMode, throwOnError: true }));
    return true;
  } catch { return false; }
}

const MATH_RELATION_COMMAND_PATTERN = /\\(?:leq|geq|leqslant|geqslant|neq|approx|equiv|times|cdot|pm|mp|in|notin|subset|subseteq|propto|to|rightarrow|leftarrow|Rightarrow)\b/;
const MATH_SYMBOL_COMMAND_PATTERN = /\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega|Delta|Gamma|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega|sqrt|frac|left)\b/;
function hasUnescapedDollar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '$' && countPrecedingBackslashes(value, index) % 2 === 0) return true;
  }
  return false;
}

function readMathAtomEnd(value: string, start: number): number {
  let cursor = start;
  if (value[cursor] === '\\') {
    const control = value.slice(cursor).match(/^\\[A-Za-z]+/);
    if (!control) return cursor + 1;
    const command = control[0];
    cursor += command.length;
    if (command === '\\sqrt' || command === '\\frac') {
      const argumentCount = command === '\\frac' ? 2 : 1;
      for (let index = 0; index < argumentCount; index += 1) {
        const groupEnd = consumeBalancedBraceGroup(value, cursor);
        if (groupEnd > cursor) cursor = groupEnd;
      }
      return cursor;
    }
    if (command === '\\left') {
      const right = value.indexOf('\\right', cursor);
      if (right >= 0) {
        const delimiter = value.slice(right).match(/^\\right\s*(?:\\[A-Za-z]+|.)/);
        if (delimiter) return right + delimiter[0].length;
      }
    }
  } else {
    const token = value.slice(cursor).match(/^(?:\d+(?:\.\d+)?|[A-Za-z0-9]+)/);
    if (!token) return cursor;
    cursor += token[0].length;
  }

  while (cursor < value.length) {
    const scriptStart = cursor;
    while (/[ \t]/.test(value[cursor] ?? '')) cursor += 1;
    if (value[cursor] !== '_' && value[cursor] !== '^') {
      cursor = scriptStart;
      break;
    }
    cursor += 1;
    while (/[ \t]/.test(value[cursor] ?? '')) cursor += 1;
    if (value[cursor] === '{') {
      const groupEnd = consumeBalancedBraceGroup(value, cursor);
      if (groupEnd === cursor) break;
      cursor = groupEnd;
    } else {
      const operandEnd = readMathAtomEnd(value, cursor);
      if (operandEnd === cursor) break;
      cursor = operandEnd;
    }
  }
  return cursor;
}

function findMathExpressionEnd(value: string, start: number): number {
  let end = readMathAtomEnd(value, start);
  if (end === start) return start;
  while (end < value.length) {
    const gapStart = end;
    while (/[ \t]/.test(value[end] ?? '')) end += 1;
    const relation = value.slice(end).match(/^(?:\\(?:leq|geq|leqslant|geqslant|neq|approx|equiv|times|cdot|pm|mp|in|notin|subset|subseteq|propto|to|rightarrow|leftarrow|Rightarrow)\b|[=<>+×≤≥≈])/);
    if (relation) {
      end += relation[0].length;
      while (/[ \t]/.test(value[end] ?? '')) end += 1;
      const operandEnd = readMathAtomEnd(value, end);
      if (operandEnd === end) return gapStart === end ? end : gapStart;
      end = operandEnd;
      continue;
    }
    if (value[end] === '/') {
      end += 1;
      while (/[ \t]/.test(value[end] ?? '')) end += 1;
      const operandEnd = readMathAtomEnd(value, end);
      if (operandEnd === end) return gapStart;
      end = operandEnd;
      continue;
    }
    const adjacentCommand = value.slice(end).match(/^\\[A-Za-z]+/);
    if (adjacentCommand && MATH_SYMBOL_COMMAND_PATTERN.test(adjacentCommand[0])) {
      const atomEnd = readMathAtomEnd(value, end);
      if (atomEnd > end) {
        end = atomEnd;
        continue;
      }
    }
    const unit = value.slice(end).match(/^[A-Za-z]+(?=\s*[_^])/);
    if (unit) {
      const unitEnd = readMathAtomEnd(value, end);
      if (unitEnd > end) {
        end = unitEnd;
        continue;
      }
    }
    return gapStart === end ? end : gapStart;
  }
  return end;
}

function wrapTightMathFragments(body: string): string {
  if (hasUnescapedDollar(body)) return body;
  const starts = /\\(?:sqrt|frac|left|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega|Delta|Gamma|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega)\b|[A-Za-z0-9]+(?=\s*[_^]|\s*\\(?:leq|geq|leqslant|geqslant|neq|approx|equiv|times|cdot|pm|mp|in|notin|subset|subseteq|propto)\b)/g;
  let output = '';
  let sourceCursor = 0;
  let lastWrappedEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = starts.exec(body)) !== null) {
    const start = match.index;
    if (start < lastWrappedEnd) continue;
    const end = findMathExpressionEnd(body, start);
    if (end <= start) continue;
    output += body.slice(sourceCursor, start) + `$${body.slice(start, end).trim()}$`;
    sourceCursor = end;
    lastWrappedEnd = end;
    starts.lastIndex = end;
  }
  return lastWrappedEnd < 0 ? body : output + body.slice(sourceCursor);
}

function repairMathInsideTextCommands(latex: string): string {
  let cursor = 0;
  let output = '';
  const commandPattern = /\\(text|textit|textbf)\s*\{/g;
  while (commandPattern.exec(latex) !== null) {
    const open = commandPattern.lastIndex - 1;
    const end = consumeBalancedBraceGroup(latex, open);
    if (end === open) continue;
    output += latex.slice(cursor, open + 1);
    output += wrapTightMathFragments(latex.slice(open + 1, end - 1)) + '}';
    cursor = end;
    commandPattern.lastIndex = end;
  }
  return output + latex.slice(cursor);
}

function hasSuspiciousTextMath(latex: string): boolean {
  const commandPattern = /\\(text|textit|textbf)\s*\{/g;
  while (commandPattern.exec(latex) !== null) {
    const open = commandPattern.lastIndex - 1;
    const end = consumeBalancedBraceGroup(latex, open);
    if (end === open) continue;
    const body = latex.slice(open + 1, end - 1);
    if (!hasUnescapedDollar(body) && (/[_^]/.test(body) || MATH_SYMBOL_COMMAND_PATTERN.test(body) || MATH_RELATION_COMMAND_PATTERN.test(body))) return true;
    commandPattern.lastIndex = end;
  }
  return false;
}

function escapeAmpersandsInsideTextGroups(latex: string): string {
  let cursor = 0;
  let output = '';
  const commandPattern = /\\(text|textit|textbf|mathrm)\s*\{/g;
  while (commandPattern.exec(latex) !== null) {
    const open = commandPattern.lastIndex - 1;
    const end = consumeBalancedBraceGroup(latex, open);
    if (end === open) continue;
    output += latex.slice(cursor, open + 1);
    const body = latex.slice(open + 1, end - 1).replace(/(?<!\\)&/g, '\\&');
    output += body + '}';
    cursor = end;
    commandPattern.lastIndex = end;
  }
  return cursor ? output + latex.slice(cursor) : latex;
}

function repairSuspiciousLatex(latex: string, displayMode: boolean): string {
  let candidate = latex.replace(/(?<!\\)(\\+)[ \t]*$/g, (run) => run.length % 2 ? run.slice(0, -1) : run.trimEnd());
  candidate = candidate.replace(/(?<!\\)\\sp(?![A-Za-z])/g, '^');
  candidate = candidate.replace(/(?:\^\{\\prime(?:\\prime)*\}){2,}/g, (groups) => `^{${groups.match(/\\prime/g)?.join('') ?? ''}}`);
  candidate = candidate.replace(/(?<!\\)([_^])\s*$/g, '');
  candidate = escapeAmpersandsInsideTextGroups(candidate);

  const suspiciousText = hasSuspiciousTextMath(candidate);
  const suspiciousCurrency = /(?<!\\)\\\d+(?:\.\d{1,2})?(?=\s*\/)/.test(candidate);
  if (candidate === latex && !suspiciousText && !suspiciousCurrency) return latex;
  if (strictKatexPasses(latex, displayMode)) return latex;

  if (suspiciousText) candidate = repairMathInsideTextCommands(candidate);
  if (suspiciousCurrency) candidate = candidate.replace(/(?<!\\)\\(\d+(?:\.\d{1,2})?)(?=\s*\/)/g, '\\$$$1');
  return candidate !== latex && strictKatexPasses(candidate, displayMode) ? candidate : latex;
}

function findTagEnds(latex: string): Array<{ start: number; end: number; body: string; starred: boolean }> {
  const tags: Array<{ start: number; end: number; body: string; starred: boolean }> = [];
  const startPattern = /\\tag\s*(\*)?\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = startPattern.exec(latex)) !== null) {
    let depth = 1;
    let end = startPattern.lastIndex;
    for (; end < latex.length && depth > 0; end += 1) {
      if (latex[end] === '{') depth += 1;
      else if (latex[end] === '}') depth -= 1;
    }
    if (depth === 0) tags.push({ start: match.index, end, body: latex.slice(startPattern.lastIndex, end - 1), starred: Boolean(match[1]) });
    startPattern.lastIndex = end;
  }
  return tags;
}

function countTags(latex: string): number { return findTagEnds(latex).length; }

function replaceTags(latex: string, displayMode: boolean): string {
  const tags = findTagEnds(latex);
  for (let index = tags.length - 1; index >= 0; index -= 1) {
    const tag = tags[index];
    const label = tag.starred ? tag.body : `(${tag.body})`;
    const replacement = displayMode ? ` \\quad ${label}` : ` \\quad ${label}`;
    latex = `${latex.slice(0, tag.start)}${replacement}${latex.slice(tag.end)}`;
  }
  return latex;
}

/**
 * KaTeX 渲染前的轻量容错预处理：
 * 1. 将 `\begin{eqnarray*}` / `\begin{eqnarray}` 转换为 `\begin{aligned}`；
 * 2. 规范老式 TeX 字体切换 `{\rm ...}` / `{\bf ...}` 等；
 * 3. 配平缺失的 `\left` / `\right`（自动补 `\left.` / `\right.`）；
 * 4. 规范尾部 `\tag{...}` 位置与行内降级。
 */
export function preprocessLatexForKatex(
  latex: string,
  options: { displayMode?: boolean } = {},
): string {
  if (!latex) {
    return '';
  }

  const displayMode = options.displayMode !== false;
  let next = latex.replace(/[ \t]+$/g, '');
  const trailingBackslashes = next.match(/\\+$/)?.[0] ?? '';
  if (trailingBackslashes.length % 2 === 1) next = next.slice(0, -1);
  next = next.trim();
  next = convertEqnarrayToAligned(next);
  next = normalizeLegacyTexFonts(next);
  next = normalizeTagPlacement(next, displayMode);
  next = normalizeRepeatedScripts(next);
  next = balanceLeftRightDelimiters(next);
  next = repairSuspiciousLatex(next, displayMode);
  return next;
}

export interface AcademicKatexRenderResult {
  html: string;
  degraded: boolean;
  error: string;
}

const KATEX_RENDER_CACHE_MAX_ENTRIES = 1500;
const KATEX_RENDER_CACHE_MAX_LATEX_LENGTH = 32 * 1024;
const KATEX_MACRO_MUTATION_PATTERN =
  /(?<!\\)(?:\\\\)*\\(?:g?def|edef|xdef|newcommand|renewcommand|providecommand|global)\b/;
const katexRenderCache = new Map<string, AcademicKatexRenderResult>();

export function clearKatexRenderCache(): void {
  katexRenderCache.clear();
}

/**
 * 按 D4 策略渲染独立/行内公式：
 * - 首次启用 `throwOnError: true` + 统一学术宏 + 预处理；
 * - 若抛错，记录错误摘要并回退 `throwOnError: false` 尽量渲染可读部分（标注 `degraded: true`）；
 * - 仅在彻底无法解析时返回空 `html`；
 * - 对无自定义宏且不含宏定义指令的公式启用有界 LRU 缓存（上限 1,500 条）。
 */
export function renderAcademicKatex(
  latex: string,
  options: {
    displayMode?: boolean;
    output?: KatexOptions['output'];
    macros?: KatexOptions['macros'];
  } = {},
): AcademicKatexRenderResult {
  if (!latex || !latex.trim()) {
    return { html: '', degraded: false, error: '' };
  }

  const displayMode = options.displayMode !== false;
  const hasCustomMacros = options.macros !== undefined;
  const canCache =
    !hasCustomMacros &&
    latex.length <= KATEX_RENDER_CACHE_MAX_LATEX_LENGTH &&
    !KATEX_MACRO_MUTATION_PATTERN.test(latex);
  const cacheKey = canCache
    ? `${displayMode ? '1' : '0'}\0${options.output ?? ''}\0${latex}`
    : '';

  if (canCache) {
    const cached = katexRenderCache.get(cacheKey);
    if (cached !== undefined) {
      katexRenderCache.delete(cacheKey);
      katexRenderCache.set(cacheKey, cached);
      return cached;
    }
  }

  const prepared = preprocessLatexForKatex(latex, { displayMode });
  let result: AcademicKatexRenderResult;
  if (!prepared) {
    result = { html: '', degraded: false, error: '' };
  } else {
    try {
      const html = katex.renderToString(
        prepared,
        createAcademicKatexOptions({
          displayMode,
          output: options.output,
          macros: options.macros,
          throwOnError: true,
        }),
      );
      result = { html, degraded: false, error: '' };
    } catch (strictError) {
      const errorMessage =
        strictError instanceof Error ? strictError.message : 'KaTeX render failed';
      try {
        const fallbackHtml = katex.renderToString(
          prepared,
          createAcademicKatexOptions({
            displayMode,
            output: options.output,
            macros: options.macros,
            throwOnError: false,
          }),
        );
        result = {
          html: fallbackHtml,
          degraded: true,
          error: errorMessage,
        };
      } catch {
        result = { html: '', degraded: true, error: errorMessage };
      }
    }
  }

  if (canCache) {
    if (katexRenderCache.size >= KATEX_RENDER_CACHE_MAX_ENTRIES) {
      const oldestKey = katexRenderCache.keys().next().value;
      if (oldestKey !== undefined) {
        katexRenderCache.delete(oldestKey);
      }
    }
    const frozenResult = Object.freeze(result);
    katexRenderCache.set(cacheKey, frozenResult);
    return frozenResult;
  }

  return result;
}

type RemarkMathHastNode = {
  type?: string;
  tagName?: string;
  value?: unknown;
  properties?: Record<string, unknown>;
  children?: RemarkMathHastNode[];
};

export type RemarkMathNode = {
  type?: string;
  value?: unknown;
  children?: RemarkMathNode[];
  data?: {
    hName?: unknown;
    hProperties?: unknown;
    hChildren?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

function syncHastMathChildren(children: RemarkMathHastNode[], nextValue: string): boolean {
  for (const child of children) {
    if (!child || typeof child !== 'object') {
      continue;
    }
    if (child.type === 'element' && Array.isArray(child.children)) {
      if (syncHastMathChildren(child.children, nextValue)) {
        return true;
      }
      child.children = [{ type: 'text', value: nextValue }];
      return true;
    }
  }
  return false;
}

/**
 * 同步更新 `remark-math` AST 节点的 `value` 与 `data.hChildren`。
 * `mdast-util-to-hast` 转换时优先读取 `data.hChildren` 并忽略 `node.value`，
 * 所有改写 `math` / `inlineMath` 节点的 remark 插件都需经由本函数同步两端。
 */
export function syncRemarkMathNodeValue(node: RemarkMathNode, nextValue: string): void {
  node.value = nextValue;
  const data = node.data;
  if (!data || !Array.isArray(data.hChildren)) {
    return;
  }
  if (!syncHastMathChildren(data.hChildren as RemarkMathHastNode[], nextValue)) {
    data.hChildren = [{ type: 'text', value: nextValue }];
  }
}

/**
 * remark 插件：在 rehype-katex 之前对所有 math / inlineMath 节点执行统一预处理。
 */
export function remarkPreprocessKatex() {
  return (tree: RemarkMathNode) => {
    const visit = (node: RemarkMathNode) => {
      if (!node || typeof node !== 'object') {
        return;
      }
      if ((node.type === 'math' || node.type === 'inlineMath') && typeof node.value === 'string') {
        const nextValue = preprocessLatexForKatex(node.value, {
          displayMode: node.type === 'math',
        });
        syncRemarkMathNodeValue(node, nextValue);
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          visit(child);
        }
      }
    };
    visit(tree);
  };
}
