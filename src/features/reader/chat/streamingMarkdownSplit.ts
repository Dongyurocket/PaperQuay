export interface StreamingMarkdownSegments {
  stable: string[];
  tail: string;
}

const STREAMING_HTML_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'dialog',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'script',
  'section',
  'style',
  'svg',
  'table',
  'tbody',
  'td',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

const STREAMING_HTML_RAW_TEXT_TAGS = new Set(['pre', 'script', 'style', 'textarea']);

interface StreamingMarkdownState {
  fenceChar: string;
  fenceLength: number;
  dollarOpen: boolean;
  latexBracketDepth: number;
  latexParenDepth: number;
  envStack: string[];
  htmlStack: string[];
  htmlCommentOpen: boolean;
  rawTextTag: string;
  indentedCode: boolean;
  inlineCodeTicks: number;
}

function countBacktickRun(line: string, start: number): number {
  let cursor = start;
  while (line[cursor] === '`') cursor += 1;
  return cursor - start;
}

function isEscapedAt(line: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && line[cursor] === '\\'; cursor -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function hasOpenMath(state: StreamingMarkdownState): boolean {
  return (
    state.dollarOpen ||
    state.latexBracketDepth > 0 ||
    state.latexParenDepth > 0 ||
    state.envStack.length > 0
  );
}

function scanInlineContent(
  line: string,
  state: StreamingMarkdownState,
): string {
  const length = line.length;
  let cursor = 0;
  let visible = '';
  const appendBoundary = () => {
    if (visible && !/\s$/.test(visible)) visible += ' ';
  };

  while (cursor < length) {
    if (state.htmlCommentOpen) {
      const commentEnd = line.indexOf('-->', cursor);
      if (commentEnd < 0) return visible;
      state.htmlCommentOpen = false;
      cursor = commentEnd + 3;
      appendBoundary();
      continue;
    }

    if (state.inlineCodeTicks > 0) {
      const ticks = state.inlineCodeTicks;
      let closing = -1;
      while (cursor < length) {
        const backtick = line.indexOf('`', cursor);
        if (backtick < 0) break;
        const run = countBacktickRun(line, backtick);
        if (run === ticks) {
          closing = backtick;
          break;
        }
        cursor = backtick + run;
      }
      if (closing < 0) return visible;
      cursor = closing + ticks;
      state.inlineCodeTicks = 0;
      appendBoundary();
      continue;
    }

    const ch = line[cursor];
    if (!hasOpenMath(state)) {
      if (ch === '`' && !isEscapedAt(line, cursor)) {
        const ticks = countBacktickRun(line, cursor);
        state.inlineCodeTicks = ticks;
        cursor += ticks;
        appendBoundary();
        continue;
      }

      if (ch === '<' && line.startsWith('<!--', cursor)) {
        const commentEnd = line.indexOf('-->', cursor + 4);
        if (commentEnd < 0) {
          state.htmlCommentOpen = true;
          return visible;
        }
        cursor = commentEnd + 3;
        appendBoundary();
        continue;
      }
    }

    if (ch === '$' && line[cursor + 1] === '$' && !isEscapedAt(line, cursor)) {
      state.dollarOpen = !state.dollarOpen;
      cursor += 2;
      appendBoundary();
      continue;
    }

    if (ch === '\\' && !isEscapedAt(line, cursor)) {
      const next = line[cursor + 1];
      if (next === '[') {
        state.latexBracketDepth += 1;
        cursor += 2;
        appendBoundary();
        continue;
      }
      if (next === ']') {
        state.latexBracketDepth = Math.max(0, state.latexBracketDepth - 1);
        cursor += 2;
        appendBoundary();
        continue;
      }
      if (next === '(') {
        state.latexParenDepth += 1;
        cursor += 2;
        appendBoundary();
        continue;
      }
      if (next === ')') {
        state.latexParenDepth = Math.max(0, state.latexParenDepth - 1);
        cursor += 2;
        appendBoundary();
        continue;
      }
      if (line.startsWith('\\begin{', cursor)) {
        const nameEnd = line.indexOf('}', cursor + 7);
        if (nameEnd > cursor + 7) {
          state.envStack.push(line.slice(cursor + 7, nameEnd));
          cursor = nameEnd + 1;
          appendBoundary();
          continue;
        }
      }
      if (line.startsWith('\\end{', cursor)) {
        const nameEnd = line.indexOf('}', cursor + 5);
        if (nameEnd > cursor + 5) {
          const environment = line.slice(cursor + 5, nameEnd);
          const index = state.envStack.lastIndexOf(environment);
          if (index >= 0) state.envStack.splice(index, 1);
          cursor = nameEnd + 1;
          appendBoundary();
          continue;
        }
      }
    }

    if (hasOpenMath(state)) {
      cursor += 1;
      continue;
    }

    visible += ch;
    cursor += 1;
  }
  return visible;
}

function updateHtmlTagStack(line: string, state: StreamingMarkdownState): void {
  const tagPattern = /<(\/?)([A-Za-z][\w:-]*)\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(line))) {
    const tag = match[2].toLowerCase();
    if (!STREAMING_HTML_BLOCK_TAGS.has(tag)) continue;
    if (match[1]) {
      const index = state.htmlStack.lastIndexOf(tag);
      if (index >= 0) state.htmlStack.splice(index, 1);
      continue;
    }
    if (match[0].endsWith('/>')) continue;
    if (STREAMING_HTML_RAW_TEXT_TAGS.has(tag)) {
      const closingTag = new RegExp(`</${tag}\\s*>`, 'ig');
      closingTag.lastIndex = tagPattern.lastIndex;
      const closing = closingTag.exec(line);
      if (!closing) {
        state.rawTextTag = tag;
        return;
      }
      tagPattern.lastIndex = closing.index + closing[0].length;
      continue;
    }
    state.htmlStack.push(tag);
  }
}

function updateStreamingMarkdownState(line: string, state: StreamingMarkdownState) {
  if (state.rawTextTag) {
    const closing = new RegExp(`</${state.rawTextTag}\\s*>`, 'i').exec(line);
    if (!closing) return;
    state.rawTextTag = '';
    state.inlineCodeTicks = 0;
    line = line.slice(closing.index + closing[0].length);
    if (!line.trim()) return;
  }

  if (state.fenceChar) {
    const closing = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
    if (closing && closing[1][0] === state.fenceChar && closing[1].length >= state.fenceLength) {
      state.fenceChar = '';
      state.fenceLength = 0;
      state.inlineCodeTicks = 0;
    }
    return;
  }

  const openingFence = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
  if (openingFence) {
    state.fenceChar = openingFence[1][0];
    state.fenceLength = openingFence[1].length;
    state.inlineCodeTicks = 0;
    return;
  }

  line = scanInlineContent(line, state);
  if (!line.trim()) return;
  if (hasOpenMath(state)) return;
  updateHtmlTagStack(line, state);
}

function startsWithMarkdownList(block: string): boolean {
  return /^[ \t]{0,3}(?:[-+*]|\d+[.)])[ \t]+\S/.test(block);
}

function containsMarkdownList(block: string): boolean {
  return /^[ \t]{0,3}(?:[-+*]|\d+[.)])[ \t]+\S/m.test(block);
}

function skipReferenceContainerPrefix(line: string): number {
  const length = line.length;
  let cursor = 0;

  while (cursor < length) {
    const ch = line[cursor];
    if (ch === ' ' || ch === '\t') {
      cursor += 1;
      continue;
    }
    if (ch === '>') {
      cursor += 1;
      if (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1;
      continue;
    }
    if (ch === '-' || ch === '+' || ch === '*') {
      let afterMarker = cursor + 1;
      while (line[afterMarker] === ' ' || line[afterMarker] === '\t') afterMarker += 1;
      if (afterMarker === cursor + 1) break;
      cursor = afterMarker;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let afterDigits = cursor + 1;
      while (afterDigits < length && line[afterDigits] >= '0' && line[afterDigits] <= '9') {
        afterDigits += 1;
      }
      if (line[afterDigits] !== '.' && line[afterDigits] !== ')') break;
      let afterMarker = afterDigits + 1;
      while (line[afterMarker] === ' ' || line[afterMarker] === '\t') afterMarker += 1;
      if (afterMarker === afterDigits + 1) break;
      cursor = afterMarker;
      continue;
    }
    break;
  }
  return cursor;
}

function hasDocumentReferenceDefinitions(source: string): boolean {
  const lines = source.split('\n');

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const cursor = skipReferenceContainerPrefix(line);
    if (line[cursor] !== '[') continue;

    let labelCharacters = 0;
    let hasLabelContent = false;
    let scannedLine = lineIndex;
    let scannedCursor = cursor + 1;
    let labelEnd = -1;

    while (scannedLine < lines.length && labelCharacters <= 1000) {
      const scanned = lines[scannedLine];
      if (scannedLine > lineIndex) {
        if (!scanned.trim()) break;
        scannedCursor = skipReferenceContainerPrefix(scanned);
      }
      while (scannedCursor < scanned.length) {
        const ch = scanned[scannedCursor];
        if (ch === '\\') {
          labelCharacters += 2;
          hasLabelContent = true;
          scannedCursor += 2;
          continue;
        }
        if (ch === ']') {
          labelEnd = scannedCursor;
          break;
        }
        if (!/\s/.test(ch)) hasLabelContent = true;
        labelCharacters += 1;
        scannedCursor += 1;
      }
      if (labelEnd >= 0) break;
      labelCharacters += 1;
      scannedLine += 1;
    }

    if (labelEnd < 0 || !hasLabelContent) continue;
    const labelLine = lines[scannedLine];
    if (labelLine[labelEnd + 1] !== ':') continue;
    let destination = labelEnd + 2;
    while (
      destination < labelLine.length &&
      (labelLine[destination] === ' ' || labelLine[destination] === '\t')
    ) {
      destination += 1;
    }
    if (destination < labelLine.length) {
      return true;
    }
    for (let nextIndex = scannedLine + 1; nextIndex < lines.length; nextIndex += 1) {
      const nextLine = lines[nextIndex];
      if (!nextLine.trim()) break;
      if (nextLine.trimStart().length > 0) return true;
    }
  }

  return false;
}

const TEX_MACRO_DEFINITION_PATTERN =
  /\\(?:(?:g|e|x)?def|let|(?:re)?newcommand|providecommand|DeclareMathOperator|newenvironment|renewenvironment)(?![A-Za-z])/;

function hasDocumentScopedTexMacroDefinition(source: string): boolean {
  return TEX_MACRO_DEFINITION_PATTERN.test(source);
}

export function splitStreamingMarkdownBlocks(content: string): StreamingMarkdownSegments {
  const source = content.replace(/\r\n?/g, '\n');
  if (!source.trim()) return { stable: [], tail: source };
  // Document-scoped Markdown references and TeX macros need a single parse context.
  if (
    hasDocumentScopedTexMacroDefinition(source) ||
    hasDocumentReferenceDefinitions(source)
  ) {
    return { stable: [], tail: source };
  }

  const state: StreamingMarkdownState = {
    fenceChar: '',
    fenceLength: 0,
    dollarOpen: false,
    latexBracketDepth: 0,
    latexParenDepth: 0,
    envStack: [] as string[],
    htmlStack: [] as string[],
    htmlCommentOpen: false,
    rawTextTag: '',
    indentedCode: false,
    inlineCodeTicks: 0,
  };
  const blocks: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const value = current
      .join('\n')
      .replace(/^(?:[ \t]*\n)+/, '')
      .replace(/(?:\n[ \t]*)+$/, '');
    if (value.trim()) blocks.push(value);
    current = [];
    state.indentedCode = false;
    state.inlineCodeTicks = 0;
  };
  const isProtected = () =>
    Boolean(state.fenceChar) ||
    state.dollarOpen ||
    state.latexBracketDepth > 0 ||
    state.latexParenDepth > 0 ||
    state.envStack.length > 0 ||
    state.htmlStack.length > 0 ||
    state.htmlCommentOpen ||
    Boolean(state.rawTextTag);

  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!isProtected()) {
      if (/^[ \t]*$/.test(line)) {
        if (state.indentedCode) {
          let nextIndex = index + 1;
          while (nextIndex < lines.length && /^[ \t]*$/.test(lines[nextIndex])) {
            nextIndex += 1;
          }
          if (nextIndex < lines.length && /^(?: {4}|\t)\S/.test(lines[nextIndex])) {
            current.push(line);
            continue;
          }
          state.indentedCode = false;
        }
        flush();
        continue;
      }
      const indented = /^(?: {4}|\t)\S/.test(line);
      if (state.indentedCode || (current.length === 0 && indented)) {
        if (indented) {
          state.indentedCode = true;
          current.push(line);
          continue;
        }
        state.indentedCode = false;
      }
    }
    current.push(line);
    updateStreamingMarkdownState(line, state);
  }
  flush();

  const merged: string[] = [];
  for (const block of blocks) {
    const previous = merged[merged.length - 1];
    if (
      previous &&
      containsMarkdownList(previous) &&
      (startsWithMarkdownList(block) || /^(?: {2,}|\t)\S/.test(block))
    ) {
      merged[merged.length - 1] = `${previous}\n\n${block}`;
    } else {
      merged.push(block);
    }
  }

  const tail = merged.pop() ?? '';
  return { stable: merged, tail };
}
