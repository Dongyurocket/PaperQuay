import type {
  StructuredTableCellBinding,
  StructuredTableSlot,
  StructuredTableTranslationPayload,
  StructuredTableWrapperTag,
} from '../types/reader';
import { decodeHtmlEntities } from '../shared/htmlEntities.cjs';
import { htmlTableToMarkdown } from './markdown.ts';

export type {
  StructuredTableCellBinding,
  StructuredTableSlot,
  StructuredTableTranslationPayload,
  StructuredTableWrapperTag,
};

export const TRANSLATED_TABLE_PAYLOAD_VERSION = 1 as const;

export interface TranslatedTableContent {
  caption: string;
  tableHtml: string;
  footnote: string;
}

interface TranslatedTableEnvelope extends TranslatedTableContent {
  __paperquayTableTranslation: typeof TRANSLATED_TABLE_PAYLOAD_VERSION;
}

interface ScannedLeafCell {
  tag: 'td' | 'th' | 'caption';
  start: number;
  end: number;
  inHeaderSection: boolean;
  rowIndex: number;
}

const DANGEROUS_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'template',
  'noscript',
  'svg',
]);

const PEELABLE_WRAPPER_TAGS = new Set(['strong', 'b', 'em', 'i', 'p', 'span']);
const SAFE_INLINE_TAGS = new Set(['sup', 'sub', 'strong', 'em', 'b', 'i']);

// 非歧义纯科学/工程单位（不含 min/bar/in 等与英文常用词重合的缩写）
const STANDALONE_UNIT_PATTERN =
  /^(?:kg|mg|ug|μg|lb|lbs|mm|cm|km|um|μm|nm|ft|nmi|ms|us|μs|ns|Hz|kHz|MHz|GHz|kN|MN|Pa|kPa|MPa|GPa|psi|mW|kW|MW|GW|kJ|MJ|Wh|kWh|mV|kV|mA|uA|μA|Ohm|dB|dBA|rad|rpm|RPM|kts|mph|kmh|mol|mL|KB|MB|GB|TB|FLOPs|MFLOPs|GFLOPs|MACs|FPS|ppm|ppb|dpi|px)$/i;

// 仅在数字之后才按单位跳过的词（如 "30 min"、"45 deg"、"2.5 bar"），单独出现时保留翻译（如 "Min" -> "最小值"）
const NUMBER_ATTACHED_UNIT_PATTERN =
  /(?:^|[\s([,/–-])[-+]?\d[\d,.]*(?:[eE][-+]?\d+)?(?:\s*[–-]\s*[-+]?\d[\d,.]*(?:[eE][-+]?\d+)?)?\s*(?:kg|g|mg|ug|μg|t|lb|lbs|oz|m|mm|cm|km|um|μm|nm|in|ft|mi|nmi|s|ms|us|μs|ns|sec|min|h|hr|hrs|d|Hz|kHz|MHz|GHz|N|kN|MN|Pa|kPa|MPa|GPa|bar|atm|psi|W|mW|kW|MW|GW|J|kJ|MJ|Wh|kWh|V|mV|kV|A|mA|uA|μA|Ohm|Ω|dB|dBA|rad|deg|rpm|RPM|kt|kts|kn|mph|kmh|K|°C|°F|℃|℉|mol|L|mL|B|KB|MB|GB|TB|FLOPs|MFLOPs|GFLOPs|MACs|FPS|ppm|ppb|dpi|px)(?:(?:\s*[/·*]\s*(?:s|h|hr|min|m|mm|cm|km|kg|g|kW|W|N|Pa|Hz|rad|deg|L|mol|m2|m3|s2|s3))|(?:\^-?\d+))?(?=$|[\s),;/·*†‡§%])/gi;

const NON_TRANSLATABLE_STANDALONE_TOKENS = new Set([
  'n/a',
  'na',
  'nil',
  'nan',
  'inf',
  'i',
  'ii',
  'iii',
  'iv',
  'v',
  'vi',
  'vii',
  'viii',
  'ix',
  'x',
  'xi',
  'xii',
]);

const PROTECTED_MATH_SEGMENT_PATTERN =
  /(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<!\\)\$(?!\$)[^$\n]+?(?<!\\)\$(?!\$)/g;

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function findTagEnd(html: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex + 1; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function isPotentialTagStart(html: string, index: number): boolean {
  const next = html[index + 1] ?? '';
  if (/^[A-Za-z!]$/.test(next) || next === '?') {
    return true;
  }
  return next === '/' && /^[A-Za-z]$/.test(html[index + 2] ?? '');
}

function isTableHardBoundary(html: string, index: number): boolean {
  return /^<\/(?:td|th|tr|caption|thead|tbody|tfoot|table)\b/i.test(html.slice(index));
}

function consumeMathText(
  text: string,
  state: { mode: '$' | '$$' | '\\(' | '\\[' | null; slashRun: number },
): void {
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    const escaped = state.slashRun % 2 === 1;

    if (ch === '\\') {
      if (!escaped && state.mode === null && (text[index + 1] === '(' || text[index + 1] === '[')) {
        state.mode = text.slice(index, index + 2) as '\\(' | '\\[';
        state.slashRun = 0;
        index += 2;
        continue;
      }
      if (!escaped && state.mode && (text[index + 1] === ')' || text[index + 1] === ']')) {
        const expected = state.mode === '\\(' ? ')' : ']';
        if (text[index + 1] === expected) {
          state.mode = null;
          state.slashRun = 0;
          index += 2;
          continue;
        }
      }
      state.slashRun += 1;
      index += 1;
      continue;
    }

    if (ch === '$' && !escaped) {
      const isDouble = text[index + 1] === '$';
      if (state.mode === '$$' && isDouble) {
        state.mode = null;
        index += 2;
      } else if (state.mode === '$' && !isDouble) {
        state.mode = null;
        index += 1;
      } else if (state.mode === null) {
        state.mode = isDouble ? '$$' : '$';
        index += isDouble ? 2 : 1;
      } else {
        index += isDouble ? 2 : 1;
      }
      state.slashRun = 0;
      continue;
    }

    state.slashRun = 0;
    index += 1;
  }
}

/**
 * 扫描 HTML 表格中的叶子单元格（<caption> / <th> / <td>），严格记录原始起止字符偏移。
 * - 支持引号内含 `>` 的属性与 HTML 注释；
 * - 兼容 MinerU 偶发的未闭合 `<td>`/`<th>` 隐式闭合语义；
 * - 支持嵌套 `<table>`（只抽取最内层叶子单元格，不破坏外层结构）。
 */
function scanTableLeafCells(html: string): ScannedLeafCell[] {
  interface OpenCellFrame {
    tag: 'td' | 'th' | 'caption';
    openTagEnd: number;
    tableDepth: number;
    hasNestedTable: boolean;
    nestedTableRanges: Array<{ start: number; end: number }>;
    inHeaderSection: boolean;
    rowIndex: number;
  }

  const cells: ScannedLeafCell[] = [];
  const openCells: OpenCellFrame[] = [];
  const openTables: Array<{ start: number; parent: OpenCellFrame | null }> = [];
  let tableDepth = 0;
  let inThead = false;
  let rowIndex = -1;
  let index = 0;
  const mathState = { mode: null as '$' | '$$' | '\\(' | '\\[' | null, slashRun: 0 };

  const closeTopCell = (closeTagStart: number) => {
    const frame = openCells.pop();
    if (!frame) {
      return;
    }
    const segments = frame.nestedTableRanges.length > 0
      ? [frame.openTagEnd, ...frame.nestedTableRanges.flatMap((range) => [range.start, range.end]), closeTagStart]
      : [frame.openTagEnd, closeTagStart];
    for (let segment = 0; segment + 1 < segments.length; segment += 2) {
      const start = segments[segment];
      const end = segments[segment + 1];
      if (html.slice(start, end).trim()) {
        cells.push({
          tag: frame.tag,
          start,
          end,
          inHeaderSection: frame.inHeaderSection,
          rowIndex: frame.rowIndex,
        });
      }
    }
    mathState.mode = null;
    mathState.slashRun = 0;
  };

  const closeOpenCellsAtDepth = (depth: number, closeTagStart: number) => {
    while (openCells.length > 0 && openCells[openCells.length - 1].tableDepth === depth) {
      closeTopCell(closeTagStart);
    }
  };

  while (index < html.length) {
    const ltIndex = html.indexOf('<', index);
    if (ltIndex === -1) {
      break;
    }

    consumeMathText(html.slice(index, ltIndex), mathState);

    if (!isPotentialTagStart(html, ltIndex) || (mathState.mode !== null && !isTableHardBoundary(html, ltIndex))) {
      consumeMathText(html[ltIndex], mathState);
      index = ltIndex + 1;
      continue;
    }

    if (html.startsWith('<!--', ltIndex)) {
      const commentEnd = html.indexOf('-->', ltIndex + 4);
      index = commentEnd === -1 ? html.length : commentEnd + 3;
      mathState.slashRun = 0;
      continue;
    }

    const gtIndex = findTagEnd(html, ltIndex);
    if (gtIndex === -1) {
      break;
    }

    const rawTag = html.slice(ltIndex + 1, gtIndex).trim();
    index = gtIndex + 1;
    mathState.slashRun = 0;

    if (!rawTag || rawTag.startsWith('!') || rawTag.startsWith('?')) {
      continue;
    }

    const isClosing = rawTag.startsWith('/');
    const isSelfClosing = !isClosing && rawTag.endsWith('/');
    const nameMatch = (isClosing ? rawTag.slice(1) : rawTag).match(/^([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!nameMatch) {
      continue;
    }
    const tagName = nameMatch[1].toLowerCase();

    // 跳过 <script>/<style> 内容，避免其中出现伪 <td> 干扰扫描
    if (!isClosing && !isSelfClosing && (tagName === 'script' || tagName === 'style')) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'i');
      const rest = html.slice(index);
      const closeMatch = closeRe.exec(rest);
      index = closeMatch ? index + closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }

    if (tagName === 'table') {
      if (!isClosing && !isSelfClosing) {
        const parent = openCells[openCells.length - 1] ?? null;
        if (parent) {
          parent.hasNestedTable = true;
          parent.nestedTableRanges.push({ start: ltIndex, end: -1 });
        }
        openTables.push({ start: ltIndex, parent });
        tableDepth += 1;
      } else if (isClosing) {
        closeOpenCellsAtDepth(tableDepth, ltIndex);
        const table = openTables.pop();
        if (table?.parent) {
          const range = table.parent.nestedTableRanges.find((candidate) => candidate.start === table.start && candidate.end === -1);
          if (range) {
            range.end = gtIndex + 1;
          }
        }
        tableDepth = Math.max(0, tableDepth - 1);
        if (tableDepth === 0) {
          inThead = false;
        }
      }
      continue;
    }

    if (tableDepth === 0) {
      continue;
    }

    if (tagName === 'thead') {
      if (!isClosing && !isSelfClosing && tableDepth === 1) {
        inThead = true;
      } else if (isClosing && tableDepth === 1) {
        closeOpenCellsAtDepth(tableDepth, ltIndex);
        inThead = false;
      }
      continue;
    }

    if (tagName === 'tbody' || tagName === 'tfoot') {
      if (tableDepth === 1) {
        closeOpenCellsAtDepth(tableDepth, ltIndex);
        if (!isClosing) {
          inThead = false;
        }
      }
      continue;
    }

    if (tagName === 'tr') {
      closeOpenCellsAtDepth(tableDepth, ltIndex);
      if (!isClosing && !isSelfClosing && tableDepth === 1) {
        rowIndex += 1;
      }
      continue;
    }

    if (tagName === 'td' || tagName === 'th' || tagName === 'caption') {
      if (!isClosing) {
        const top = openCells[openCells.length - 1];
        if (top && top.tableDepth === tableDepth) {
          closeTopCell(ltIndex);
        }
        if (!isSelfClosing) {
          openCells.push({
            tag: tagName,
            openTagEnd: gtIndex + 1,
            tableDepth,
            hasNestedTable: false,
            nestedTableRanges: [],
            inHeaderSection: tableDepth === 1 && (inThead || tagName === 'th'),
            rowIndex: tableDepth === 1 ? rowIndex : -1,
          });
        }
      } else {
        for (let pos = openCells.length - 1; pos >= 0; pos -= 1) {
          if (openCells[pos].tableDepth === tableDepth && openCells[pos].tag === tagName) {
            while (openCells.length - 1 > pos) {
              closeTopCell(ltIndex);
            }
            closeTopCell(ltIndex);
            break;
          }
        }
      }
    }
  }

  closeOpenCellsAtDepth(tableDepth, html.length);
  return cells.sort((left, right) => left.start - right.start || left.end - right.end);
}

function stripDangerousSubtrees(html: string): string {
  let result = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of DANGEROUS_SUBTREE_TAGS) {
    result = result.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '');
    result = result.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi'), '');
  }
  return result;
}

/**
 * 剥离包裹整个单元格内容的单层格式标签（如 `<strong>Baseline</strong>`），
 * 以便翻译时只传纯文本并去重，回填时再自动恢复原始粗体/斜体格式。
 */
function peelOuterFormattingWrappers(rawInnerHtml: string): {
  wrappers: StructuredTableWrapperTag[];
  innerHtml: string;
} {
  const wrappers: StructuredTableWrapperTag[] = [];
  let current = rawInnerHtml.trim();

  while (wrappers.length < 4 && current.startsWith('<')) {
    const gtIndex = findTagEnd(current, 0);
    if (gtIndex === -1) {
      break;
    }

    const openRaw = current.slice(1, gtIndex).trim();
    if (openRaw.startsWith('/') || openRaw.endsWith('/') || openRaw.startsWith('!')) {
      break;
    }

    const nameMatch = openRaw.match(/^([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!nameMatch) {
      break;
    }
    const tagName = nameMatch[1].toLowerCase();
    if (!PEELABLE_WRAPPER_TAGS.has(tagName)) {
      break;
    }

    const closePattern = new RegExp(`<\\/${tagName}\\s*>$`, 'i');
    const closeMatch = closePattern.exec(current);
    if (!closeMatch) {
      break;
    }

    // 确认第一个开标签与末尾闭标签是一对（避免把 `<b>A</b> and <b>B</b>` 误剥）
    let depth = 1;
    let cursor = gtIndex + 1;
    let matchedEndOffset = -1;
    const bodyEnd = closeMatch.index;

    while (cursor < current.length) {
      const nextLt = current.indexOf('<', cursor);
      if (nextLt === -1) {
        break;
      }
      const nextGt = findTagEnd(current, nextLt);
      if (nextGt === -1) {
        break;
      }
      const token = current.slice(nextLt + 1, nextGt).trim();
      const closing = token.startsWith('/');
      const selfClosing = !closing && token.endsWith('/');
      const tokName = (closing ? token.slice(1) : token).match(/^([a-zA-Z][a-zA-Z0-9:-]*)/)?.[1]?.toLowerCase();
      cursor = nextGt + 1;

      if (tokName === tagName && !selfClosing) {
        depth += closing ? -1 : 1;
        if (depth === 0) {
          matchedEndOffset = nextLt;
          break;
        }
      }
    }

    if (matchedEndOffset !== bodyEnd) {
      break;
    }

    // 只保留语义安全标签（strong/b/em/i）；p/span 仅作为无样式壳剥离即可
    if (tagName === 'strong' || tagName === 'b' || tagName === 'em' || tagName === 'i') {
      wrappers.push({ open: `<${tagName}>`, close: `</${tagName}>` });
    }
    current = current.slice(gtIndex + 1, bodyEnd).trim();
  }

  return { wrappers, innerHtml: current };
}

function extractMathmlDirectChildren(markup: string): string[] {
  const children: string[] = [];
  const source = markup.trim();
  let pos = 0;

  while (pos < source.length) {
    const openIdx = source.indexOf('<', pos);
    if (openIdx < 0) break;
    const tagMatch = source.slice(openIdx).match(/^<([a-zA-Z][\w:-]*)\b[^>]*?(\/?)>/);
    if (!tagMatch) {
      pos = openIdx + 1;
      continue;
    }
    const tagName = tagMatch[1].toLowerCase();
    const selfClosing = tagMatch[2] === '/';
    const afterOpen = openIdx + tagMatch[0].length;
    if (selfClosing) {
      children.push(source.slice(openIdx, afterOpen));
      pos = afterOpen;
      continue;
    }
    const tagRegex = new RegExp(`<(/?)${tagName}\\b[^>]*?(/?)>`, 'gi');
    tagRegex.lastIndex = afterOpen;
    let depth = 1;
    let endPos = source.length;
    let match: RegExpExecArray | null;
    while ((match = tagRegex.exec(source)) !== null) {
      const isClose = match[1] === '/';
      const isSelf = match[2] === '/';
      if (isClose) depth -= 1;
      else if (!isSelf) depth += 1;
      if (depth === 0) {
        endPos = tagRegex.lastIndex;
        break;
      }
    }
    children.push(source.slice(openIdx, endPos));
    pos = endPos;
  }

  return children;
}

function escapeMathmlLeafText(rawText: string): string {
  return decodeHtmlEntities(rawText)
    .replace(/\$/g, '\\$')
    .replace(/%/g, '\\%')
    .replace(/#/g, '\\#')
    .replace(/\s+/g, ' ')
    .trim();
}

function wrapMathmlScriptBase(base: string): string {
  return /[\^_]/.test(base) ? `{${base}}` : base;
}

function mathmlNodeToLatex(markup: string): string {
  const trimmed = markup.trim();
  if (!trimmed) return '';
  if (/^<[a-zA-Z][\w:-]*\b[^>]*?\/>$/.test(trimmed)) {
    return '';
  }
  const outer = trimmed.match(/^<([a-zA-Z][\w:-]*)\b[^>]*>([\s\S]*)<\/\1>$/i);
  if (!outer) {
    return escapeMathmlLeafText(trimmed.replace(/<[^>]+>/g, ' '));
  }
  const tag = outer[1].toLowerCase();
  const inner = outer[2];

  if (tag === 'mi' || tag === 'mn' || tag === 'mo' || tag === 'mtext' || tag === 'ms') {
    return escapeMathmlLeafText(inner.replace(/<[^>]+>/g, ''));
  }

  const children = extractMathmlDirectChildren(inner);
  if (tag === 'mfrac' && children.length >= 2) {
    const num = mathmlNodeToLatex(children[0]);
    const den = mathmlNodeToLatex(children[1]);
    return `${num}/${den}`;
  }
  if (tag === 'msup' && children.length >= 2) {
    const base = mathmlNodeToLatex(children[0]);
    const sup = mathmlNodeToLatex(children[1]);
    return base && sup ? `${wrapMathmlScriptBase(base)}^{${sup}}` : [base, sup].filter(Boolean).join('');
  }
  if (tag === 'msub' && children.length >= 2) {
    const base = mathmlNodeToLatex(children[0]);
    const sub = mathmlNodeToLatex(children[1]);
    return base && sub ? `${wrapMathmlScriptBase(base)}_{${sub}}` : [base, sub].filter(Boolean).join('');
  }
  if (tag === 'msubsup' && children.length >= 3) {
    const base = mathmlNodeToLatex(children[0]);
    const sub = mathmlNodeToLatex(children[1]);
    const sup = mathmlNodeToLatex(children[2]);
    return base ? `${wrapMathmlScriptBase(base)}_{${sub}}^{${sup}}` : [sub, sup].filter(Boolean).join('');
  }
  if (tag === 'msqrt') {
    const content = children.length > 0 ? children.map(mathmlNodeToLatex).filter(Boolean).join(' ') : mathmlNodeToLatex(inner);
    return content ? `\\sqrt{${content}}` : '';
  }
  if (children.length > 0) {
    return children.map(mathmlNodeToLatex).filter(Boolean).join(' ');
  }
  return escapeMathmlLeafText(inner.replace(/<[^>]+>/g, ' '));
}

function extractMathToInlineLatex(html: string): string {
  return html.replace(/<math\b[^>]*>([\s\S]*?)<\/math>/gi, (full, inner: string) => {
    const texMatch = inner.match(
      /<annotation\b[^>]*encoding\s*=\s*["'][^"']*tex[^"']*["'][^>]*>([\s\S]*?)<\/annotation>/i,
    );
    if (texMatch && texMatch[1].trim()) {
      const isBlock = /\bdisplay\s*=\s*["']?block["']?/i.test(full);
      const tex = decodeHtmlEntities(texMatch[1]).trim();
      return isBlock ? `$$${tex}$$` : `$${tex}$`;
    }
    const withoutAnnotations = inner.replace(/<annotation(?:-xml)?\b[\s\S]*?<\/annotation(?:-xml)?>/gi, '');
    const children = extractMathmlDirectChildren(withoutAnnotations);
    const fallback = (children.length > 0
      ? children.map(mathmlNodeToLatex).filter(Boolean).join(' ')
      : mathmlNodeToLatex(withoutAnnotations)
    )
      .replace(/\s+/g, ' ')
      .trim();
    if (!fallback) return '';
    const isBlock = /\bdisplay\s*=\s*["']?block["']?/i.test(full);
    return isBlock ? `$$${fallback}$$` : `$${fallback}$`;
  });
}

function extractTranslatableCellText(innerHtml: string): string {
  const cleaned = extractMathToInlineLatex(stripDangerousSubtrees(innerHtml));
  const mathPlaceholders: string[] = [];
  const inlinePlaceholders: string[] = [];
  const stashMath = (value: string) => {
    const token = `\uE210${mathPlaceholders.length}\uE211`;
    mathPlaceholders.push(value);
    return token;
  };
  const stashInline = (value: string) => {
    const token = `\uE220${inlinePlaceholders.length}\uE221`;
    inlinePlaceholders.push(value);
    return token;
  };

  let next = cleaned.replace(PROTECTED_MATH_SEGMENT_PATTERN, stashMath)
    .replace(/<\/p>\s*<p\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(sup|sub|strong|em|b|i)\b[^>]*>/gi, (_m, tag: string) => stashInline(`<${tag.toLowerCase()}>`))
    .replace(/<\/(sup|sub|strong|em|b|i)\s*>/gi, (_m, tag: string) => stashInline(`</${tag.toLowerCase()}>`))
    .replace(/<[^>]+>/g, ' ');

  next = decodeHtmlEntities(next)
    .replace(/\uE220(\d+)\uE221/g, (_m, idx: string) => inlinePlaceholders[Number(idx)] ?? '')
    .replace(/\uE210(\d+)\uE211/g, (_m, idx: string) => mathPlaceholders[Number(idx)] ?? '');

  return next
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * 判断单元格文本是否包含需要交给 LLM 翻译的自然语言内容。
 * 纯数字、纯公式、纯符号、纯单位量值、单字母/罗马数字标号以及类似 `C<sub>L</sub>` / `H<sub>2</sub>O`
 * 的变量/化学式跳过翻译以原位保留原始 HTML，避免浪费配额或误改数据。
 */
export function isTranslatableTableCellText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }

  // 去除所有公式定界区，检查公式外是否含有自然语言
  const withoutMath = trimmed.replace(PROTECTED_MATH_SEGMENT_PATTERN, ' ');

  // 含中文/日文/韩文/西里尔文/阿拉伯文等非拉丁文字时直接判定为可翻译
  if (/[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff]/.test(withoutMath)) {
    return true;
  }

  // 剔除 <sup>...</sup> / <sub>...</sub>（含内容）并留空格分隔，以保护 C<sub>L</sub>、10<sup>-3</sup>、H<sub>2</sub>O 不粘连成词
  // 同时剔除其余残留内联标签壳
  const withoutScripts = withoutMath
    .replace(/<(?:sup|sub)\b[^>]*>[\s\S]*?<\/(?:sup|sub)\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!withoutScripts) {
    return false;
  }

  const normalizedStandalone = withoutScripts
    .replace(/^[\s([{"'–—−+-]+|[\s)\]}"'.,;:!?*†‡§%]+$/g, '')
    .trim();

  if (!normalizedStandalone) {
    return false;
  }

  if (
    NON_TRANSLATABLE_STANDALONE_TOKENS.has(normalizedStandalone.toLowerCase()) ||
    STANDALONE_UNIT_PATTERN.test(normalizedStandalone)
  ) {
    return false;
  }

  // 检查纯组合单位（如 `m/s`、`N·m`、`kg/m`、`W/kg`、`deg/s`）
  if (
    /^[A-Za-zμΩ°%]{1,6}(?:\s*[/·*]\s*[A-Za-zμΩ°%]{1,6})+$/.test(normalizedStandalone) &&
    normalizedStandalone
      .split(/\s*[/·*]\s*/)
      .every((part) => part.length === 1 || STANDALONE_UNIT_PATTERN.test(part) || /^(?:deg|sec|min|hr|in|kt|kn|bar|atm)$/i.test(part))
  ) {
    return false;
  }

  // 移除“数字 + 单位”量值片段后，检查是否仍有 >= 2 字母的拉丁词
  const withoutMeasurements = withoutScripts.replace(NUMBER_ATTACHED_UNIT_PATTERN, ' ');
  const wordMatches = withoutMeasurements.match(/[A-Za-z]{2,}/g) ?? [];

  for (const word of wordMatches) {
    const lower = word.toLowerCase();
    if (NON_TRANSLATABLE_STANDALONE_TOKENS.has(lower)) {
      continue;
    }
    if (STANDALONE_UNIT_PATTERN.test(word)) {
      continue;
    }
    return true;
  }

  return false;
}

function buildTableContextSummary(
  caption: string,
  headerTexts: string[],
): string {
  const parts: string[] = [];
  if (caption.trim()) {
    parts.push(`Caption: ${caption.trim().replace(/\s+/g, ' ').slice(0, 220)}`);
  }
  const uniqueHeaders: string[] = [];
  for (const header of headerTexts) {
    const clean = header.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (clean && !uniqueHeaders.includes(clean)) {
      uniqueHeaders.push(clean);
    }
    if (uniqueHeaders.length >= 12) {
      break;
    }
  }
  if (uniqueHeaders.length > 0) {
    parts.push(`Columns/headers: ${uniqueHeaders.join(' | ').slice(0, 240)}`);
  }
  return parts.join(' ; ').slice(0, 460);
}

/**
 * 从 MinerU 表格块抽取结构化翻译载荷：
 * - 完整保留 `tableHtml` DOM 骨架与合并单元格属性；
 * - 仅抽取表标题、去重后的可翻译单元格文本与表注；
 * - 生成表级上下文摘要供多批次大表术语消歧。
 */
export function extractStructuredTableTranslationPayload({
  tableHtml,
  caption = '',
  footnote = '',
}: {
  tableHtml?: string;
  caption?: string;
  footnote?: string;
}): StructuredTableTranslationPayload | null {
  const rawHtml = typeof tableHtml === 'string' ? tableHtml.trim() : '';
  if (!rawHtml || !/<table\b/i.test(rawHtml)) {
    return null;
  }

  const leafCells = scanTableLeafCells(rawHtml);
  if (leafCells.length === 0) {
    return null;
  }

  const slots: StructuredTableSlot[] = [];
  const cellBindings: StructuredTableCellBinding[] = [];
  const cellTextToSlotId = new Map<string, string>();
  const headerTexts: string[] = [];

  const cleanCaption = caption.trim();
  const cleanFootnote = footnote.trim();

  if (cleanCaption) {
    slots.push({
      slotId: 'caption',
      text: cleanCaption,
      kind: 'caption',
    });
  }

  let nextCellSlotIndex = 0;

  for (const cell of leafCells) {
    const rawInner = rawHtml.slice(cell.start, cell.end);
    const { wrappers, innerHtml } = peelOuterFormattingWrappers(rawInner);
    const extractedText = extractTranslatableCellText(innerHtml);

    if (cell.inHeaderSection || cell.rowIndex === 0) {
      if (extractedText) {
        headerTexts.push(extractedText);
      }
    }

    if (!extractedText || !isTranslatableTableCellText(extractedText)) {
      continue;
    }

    let slotId = cellTextToSlotId.get(extractedText);
    if (!slotId) {
      slotId = `c${nextCellSlotIndex}`;
      nextCellSlotIndex += 1;
      cellTextToSlotId.set(extractedText, slotId);
      slots.push({
        slotId,
        text: extractedText,
        kind: 'cell',
      });
    }

    cellBindings.push({
      start: cell.start,
      end: cell.end,
      slotId,
      wrappers,
    });
  }

  if (cleanFootnote) {
    slots.push({
      slotId: 'footnote',
      text: cleanFootnote,
      kind: 'footnote',
    });
  }

  return {
    tableHtml: rawHtml,
    caption: cleanCaption,
    footnote: cleanFootnote,
    tableContext: buildTableContextSummary(cleanCaption, headerTexts),
    slots,
    cellBindings,
  };
}

/**
 * 计算结构化 HTML 表格翻译的源指纹输入。
 * 与旧版纯 Markdown 扁平化文本指纹不同，可自动令历史被截断/拍扁的表格译文失效重译，
 * 同时不影响普通正文段落的译文缓存。
 */
export function buildStructuredTableFingerprintSource(
  payload: Pick<StructuredTableTranslationPayload, 'tableHtml' | 'caption' | 'footnote'>,
): string {
  return [
    '__pq_structured_table_v1__',
    payload.caption.trim(),
    payload.tableHtml.trim(),
    payload.footnote.trim(),
  ].join('\u0000');
}

function convertMarkdownBoldOutsideMath(value: string): string {
  const mathTokens: string[] = [];
  const masked = value.replace(PROTECTED_MATH_SEGMENT_PATTERN, (segment) => {
    const token = `\uE220${mathTokens.length}\uE221`;
    mathTokens.push(segment);
    return token;
  });

  const converted = masked.replace(/\*\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*\*/g, '<strong>$1</strong>');

  return converted.replace(
    /\uE220(\d+)\uE221/g,
    (_m, idx: string) => mathTokens[Number(idx)] ?? '',
  );
}

/**
 * 将单个单元格译文安全序列化回 HTML：
 * - 转义所有非白名单的 `<` / `>` / `&`（保护 `$a<b$` 不会被 HTML 解析器吃掉）；
 * - 仅允许无属性白名单内联标签（sup/sub/strong/em/b/i/br）并自动配平未闭合标签；
 * - 将单元格内换行 `\n` 还原为 `<br>`，并套回原先剥离的外层格式标签。
 */
export function serializeTranslatedTableCellHtml(
  translatedText: string,
  wrappers: StructuredTableWrapperTag[] = [],
): string {
  const normalized = convertMarkdownBoldOutsideMath(
    translatedText.replace(/\r\n?/g, '\n').trim(),
  );
  if (!normalized) {
    return '';
  }

  // 先隔离数学公式区，确保 `$a<b>c$` / `$x<i>0$` 中的 `<` / `>` 始终按 HTML 实体转义而非误判为标签
  const mathSegments: string[] = [];
  const mathMasked = normalized.replace(PROTECTED_MATH_SEGMENT_PATTERN, (segment) => {
    const token = `\uE222${mathSegments.length}\uE223`;
    mathSegments.push(escapeHtmlText(segment));
    return token;
  });

  const tagTokenPattern = /<(\/?)(sup|sub|strong|em|b|i|br)\s*\/?>/gi;
  const openStack: string[] = [];
  let output = '';
  let lastIndex = 0;

  const appendEscapedSegment = (segment: string) => {
    if (!segment) return;
    output += escapeHtmlText(segment).replace(/\n+/g, '<br>');
  };

  let match: RegExpExecArray | null;
  while ((match = tagTokenPattern.exec(mathMasked)) !== null) {
    appendEscapedSegment(mathMasked.slice(lastIndex, match.index));
    lastIndex = match.index + match[0].length;

    const isClosing = match[1] === '/';
    const tagName = match[2].toLowerCase();

    if (tagName === 'br') {
      if (!isClosing) {
        output += '<br>';
      }
      continue;
    }

    if (!SAFE_INLINE_TAGS.has(tagName)) {
      continue;
    }

    if (!isClosing) {
      openStack.push(tagName);
      output += `<${tagName}>`;
    } else {
      const stackIdx = openStack.lastIndexOf(tagName);
      if (stackIdx !== -1) {
        while (openStack.length - 1 >= stackIdx) {
          const closingTag = openStack.pop();
          if (closingTag) {
            output += `</${closingTag}>`;
          }
        }
      }
    }
  }

  appendEscapedSegment(mathMasked.slice(lastIndex));

  while (openStack.length > 0) {
    const unclosed = openStack.pop();
    if (unclosed) {
      output += `</${unclosed}>`;
    }
  }

  output = output.replace(
    /\uE222(\d+)\uE223/g,
    (_m, idx: string) => mathSegments[Number(idx)] ?? '',
  );

  let wrapped = output;
  for (let i = wrappers.length - 1; i >= 0; i -= 1) {
    wrapped = `${wrappers[i].open}${wrapped}${wrappers[i].close}`;
  }
  return wrapped;
}

export function encodeTranslatedTablePayload(content: TranslatedTableContent): string {
  const envelope: TranslatedTableEnvelope = {
    __paperquayTableTranslation: TRANSLATED_TABLE_PAYLOAD_VERSION,
    caption: content.caption.trim(),
    tableHtml: content.tableHtml.trim(),
    footnote: content.footnote.trim(),
  };
  return JSON.stringify(envelope);
}

export function reconstructTranslatedTablePayload(
  payload: StructuredTableTranslationPayload,
  slotTranslations: ReadonlyMap<string, string>,
): string {
  let cursor = 0;
  const parts: string[] = [];

  for (const binding of payload.cellBindings) {
    if (binding.start < cursor) {
      continue;
    }
    const translated = slotTranslations.get(binding.slotId)?.trim();
    if (!translated) {
      continue;
    }
    parts.push(payload.tableHtml.slice(cursor, binding.start));
    parts.push(serializeTranslatedTableCellHtml(translated, binding.wrappers));
    cursor = binding.end;
  }

  parts.push(payload.tableHtml.slice(cursor));

  const translatedCaption = payload.caption
    ? (slotTranslations.get('caption')?.trim() || payload.caption)
    : '';
  const translatedFootnote = payload.footnote
    ? (slotTranslations.get('footnote')?.trim() || payload.footnote)
    : '';

  return encodeTranslatedTablePayload({
    caption: translatedCaption,
    tableHtml: parts.join(''),
    footnote: translatedFootnote,
  });
}

export function parseTranslatedTablePayload(
  rawText: string | null | undefined,
): TranslatedTableContent | null {
  if (typeof rawText !== 'string') {
    return null;
  }
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('"__paperquayTableTranslation"')) {
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed) as Partial<TranslatedTableEnvelope>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.__paperquayTableTranslation !== TRANSLATED_TABLE_PAYLOAD_VERSION ||
      typeof parsed.tableHtml !== 'string' ||
      !parsed.tableHtml.trim()
    ) {
      return null;
    }

    return {
      caption: typeof parsed.caption === 'string' ? parsed.caption.trim() : '',
      tableHtml: parsed.tableHtml.trim(),
      footnote: typeof parsed.footnote === 'string' ? parsed.footnote.trim() : '',
    };
  } catch {
    return null;
  }
}

export function formatTranslatedTableContentAsMarkdown(
  content: TranslatedTableContent,
): string {
  const tableMarkdown = htmlTableToMarkdown(content.tableHtml).trim();
  return [content.caption.trim(), tableMarkdown, content.footnote.trim()]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 将译文字符串转为可供 Markdown 预览器（如 PDF 单栏点击气泡、纯文本摘要）安全展示的 Markdown。
 * 若不是结构化表格译文载荷，原样返回。
 */
export function formatTranslationForMarkdownDisplay(
  rawText: string | null | undefined,
): string {
  if (typeof rawText !== 'string') {
    return '';
  }
  const parsed = parseTranslatedTablePayload(rawText);
  if (!parsed) {
    return rawText;
  }
  return formatTranslatedTableContentAsMarkdown(parsed);
}
