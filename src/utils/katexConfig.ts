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
  '\\label': (context: KatexMacroContext) => {
    context.consumeArgs(1);
    return '';
  },
  '\\nonumber': '',
  '\\notag': '',
  '\\mbox': '\\text{#1}',
  '\\degree': '^{\\circ}',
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

function normalizeLegacyTexFonts(latex: string): string {
  return latex
    .replace(/\{\\rm\s+([^{}]+)\}/g, '\\mathrm{$1}')
    .replace(/\{\\bf\s+([^{}]+)\}/g, '\\mathbf{$1}')
    .replace(/\{\\it\s+([^{}]+)\}/g, '\\mathit{$1}')
    .replace(/\{\\cal\s+([^{}]+)\}/g, '\\mathcal{$1}')
    .replace(/\{\\sf\s+([^{}]+)\}/g, '\\mathsf{$1}')
    .replace(/\{\\tt\s+([^{}]+)\}/g, '\\mathtt{$1}');
}

const LEFT_RIGHT_TOKEN_PATTERN =
  /(?<!\\)((?:\\\\)*)\\(left|right)(?=\s*(?:[()[\]|/.<>]|\\(?:[{}|]|langle|rangle|lvert|rvert|lVert|rVert|lceil|rceil|lfloor|rfloor|lbrace|rbrace|lbrack|rbrack|lgroup|rgroup|lmoustache|rmoustache|vert|Vert|backslash|uparrow|downarrow|updownarrow|Uparrow|Downarrow|Updownarrow)))/g;

function balanceLeftRightDelimiters(latex: string): string {
  if (!latex.includes('\\left') && !latex.includes('\\right')) {
    return latex;
  }

  let depth = 0;
  let missingLeft = 0;
  LEFT_RIGHT_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LEFT_RIGHT_TOKEN_PATTERN.exec(latex)) !== null) {
    if (match[2] === 'left') {
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
    } else {
      missingLeft += 1;
    }
  }
  const missingRight = depth;

  if (missingLeft === 0 && missingRight === 0) {
    return latex;
  }

  let output = latex;
  if (missingLeft > 0) {
    output = `${'\\left. '.repeat(missingLeft)}${output}`;
  }
  if (missingRight > 0) {
    const closing = ' \\right.'.repeat(missingRight);
    const trailingTagMatch = output.match(/(\s*\\tag\*?\{[^{}]*\}\s*)$/);
    if (trailingTagMatch && trailingTagMatch.index !== undefined) {
      output = `${output.slice(0, trailingTagMatch.index)}${closing}${trailingTagMatch[1]}`;
    } else {
      output = `${output}${closing}`;
    }
  }

  return output;
}

function normalizeTagPlacement(latex: string, displayMode: boolean): string {
  if (!latex.includes('\\tag')) {
    return latex;
  }

  // 行内模式 KaTeX 不支持 \tag{...}，安全降级为括号编号以免报错
  if (!displayMode) {
    return latex.replace(/\\tag\*?\{([^{}]*)\}/g, ' \\quad ($1)');
  }

  // 把位于 aligned / gathered / split 等内部末尾的 \tag{...} 提到环境外部
  return latex.replace(
    /(\\tag\*?\{[^{}]*\})\s*(\\end\{(?:aligned|alignedat|gathered|split|cases|dcases|array)\})\s*$/,
    '$2 $1',
  );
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
  let next = latex.trim();
  next = convertEqnarrayToAligned(next);
  next = normalizeLegacyTexFonts(next);
  next = normalizeTagPlacement(next, displayMode);
  next = balanceLeftRightDelimiters(next);
  return next;
}

export interface AcademicKatexRenderResult {
  html: string;
  degraded: boolean;
  error: string;
}

/**
 * 按 D4 策略渲染独立/行内公式：
 * - 首次启用 `throwOnError: true` + 统一学术宏 + 预处理；
 * - 若抛错，记录错误摘要并回退 `throwOnError: false` 尽量渲染可读部分（标注 `degraded: true`）；
 * - 仅在彻底无法解析时返回空 `html`。
 */
export function renderAcademicKatex(
  latex: string,
  options: {
    displayMode?: boolean;
    output?: KatexOptions['output'];
  } = {},
): AcademicKatexRenderResult {
  const displayMode = options.displayMode !== false;
  const prepared = preprocessLatexForKatex(latex, { displayMode });
  if (!prepared) {
    return { html: '', degraded: false, error: '' };
  }

  try {
    const html = katex.renderToString(
      prepared,
      createAcademicKatexOptions({
        displayMode,
        output: options.output,
        throwOnError: true,
      }),
    );
    return { html, degraded: false, error: '' };
  } catch (strictError) {
    const errorMessage =
      strictError instanceof Error ? strictError.message : 'KaTeX render failed';
    try {
      const fallbackHtml = katex.renderToString(
        prepared,
        createAcademicKatexOptions({
          displayMode,
          output: options.output,
          throwOnError: false,
        }),
      );
      return {
        html: fallbackHtml,
        degraded: true,
        error: errorMessage,
      };
    } catch {
      return { html: '', degraded: true, error: errorMessage };
    }
  }
}

type RemarkMathNode = {
  type?: string;
  value?: unknown;
  children?: RemarkMathNode[];
};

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
        node.value = preprocessLatexForKatex(node.value, {
          displayMode: node.type === 'math',
        });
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
