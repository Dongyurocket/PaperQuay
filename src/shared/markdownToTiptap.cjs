// Shared by Vite and Electron. Markdown is an interchange format, not the note store.
const { noteAnchorBlockFromAnchor } = require('./noteAnchorBlocks.cjs');

const MAX_TABLE_ROW_CONTINUATIONS = 12;

function findClosingBackticks(text, start, tickCount) {
  let pos = start;
  while (pos < text.length && text[pos] !== '\n') {
    if (text[pos] === '`') {
      let run = 0;
      while (pos + run < text.length && text[pos + run] === '`') run += 1;
      if (run === tickCount) return pos;
      pos += run;
      continue;
    }
    pos += 1;
  }
  return -1;
}

function findClosingInlineDollarMath(text, openIndex) {
  if (openIndex + 1 >= text.length) return -1;
  const firstInner = text[openIndex + 1];
  if (firstInner === '$' || firstInner === '\n') return -1;
  let containsPipe = false;
  let pos = openIndex + 1;
  while (pos < text.length && text[pos] !== '\n') {
    if (text[pos] === '\\') {
      pos += 2;
      continue;
    }
    if (text[pos] === '|') {
      containsPipe = true;
      pos += 1;
      continue;
    }
    if (text[pos] === '$') {
      if (pos > openIndex + 1) {
        if (!containsPipe) return pos;
        const startsWithSpace = /\s/.test(firstInner);
        const endsWithSpace = /\s/.test(text[pos - 1]);
        const followedByDigit = /\d/.test(text[pos + 1] || '');
        if (!startsWithSpace && !endsWithSpace && !followedByDigit) return pos;
      }
      return -1;
    }
    pos += 1;
  }
  return -1;
}

function findClosingBracketMath(text, openIndex) {
  let pos = openIndex + 2;
  while (pos < text.length && text[pos] !== '\n') {
    if (text[pos] === '\\' && text[pos + 1] === ')') {
      return pos > openIndex + 2 ? pos : -1;
    }
    pos += 1;
  }
  return -1;
}

function normalizeTableCellText(rawCell) {
  return rawCell
    .split('\n')
    .map((segment) => segment.trim())
    .join('\n')
    .trim();
}

function parseTableRow(rowText) {
  const trimmed = String(rowText || '').replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return null;

  /** @type {string[]} */
  const rawCells = [];
  let current = '';
  let sawPipe = false;
  let lastPipeIndex = -1;

  for (let i = 0; i < trimmed.length;) {
    const ch = trimmed[i];
    if (ch === '\\') {
      if (trimmed[i + 1] === '(') {
        const closeIdx = findClosingBracketMath(trimmed, i);
        if (closeIdx >= 0) {
          current += trimmed.slice(i, closeIdx + 2);
          i = closeIdx + 2;
          continue;
        }
        current += '\\(';
        i += 2;
        continue;
      }
      if (trimmed[i + 1] === '|') {
        current += '|';
        i += 2;
        continue;
      }
      if (trimmed[i + 1] === '\\') {
        current += '\\\\';
        i += 2;
        continue;
      }
      if (i + 1 < trimmed.length) {
        current += trimmed.slice(i, i + 2);
        i += 2;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      let tickCount = 0;
      while (i + tickCount < trimmed.length && trimmed[i + tickCount] === '`') tickCount += 1;
      const closeIdx = findClosingBackticks(trimmed, i + tickCount, tickCount);
      if (closeIdx >= 0) {
        current += trimmed.slice(i, closeIdx + tickCount);
        i = closeIdx + tickCount;
        continue;
      }
      current += trimmed.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }
    if (ch === '$') {
      if (trimmed[i + 1] === '$') {
        current += '$$';
        i += 2;
        continue;
      }
      const closeIdx = findClosingInlineDollarMath(trimmed, i);
      if (closeIdx >= 0) {
        current += trimmed.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (ch === '|') {
      sawPipe = true;
      lastPipeIndex = i;
      rawCells.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  if (!sawPipe) return null;
  rawCells.push(current);

  const hasLeadingPipe = trimmed[0] === '|';
  const hasTrailingPipe = lastPipeIndex === trimmed.length - 1;
  if (hasLeadingPipe) rawCells.shift();
  if (hasTrailingPipe && rawCells.length > 0) rawCells.pop();
  if (rawCells.length === 0) return null;

  return {
    cells: rawCells.map(normalizeTableCellText),
    hasLeadingPipe,
    hasTrailingPipe,
  };
}

function splitTableCells(rowText) {
  const parsed = parseTableRow(rowText);
  return parsed ? parsed.cells : null;
}

function isTableDividerRow(headerRow, dividerRow) {
  if (!headerRow || !dividerRow) return false;
  if (headerRow.cells.length === 0 || dividerRow.cells.length !== headerRow.cells.length) return false;
  const bordered =
    headerRow.hasLeadingPipe &&
    headerRow.hasTrailingPipe &&
    dividerRow.hasLeadingPipe &&
    dividerRow.hasTrailingPipe;
  if (headerRow.cells.length === 1) {
    return bordered && /^:?-{3,}:?$/.test(dividerRow.cells[0]);
  }
  const cellPattern = bordered ? /^:?-{1,}:?$/ : /^:?-{2,}:?$/;
  return dividerRow.cells.every((cell) => cellPattern.test(cell));
}

function isTableStopLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return true;
  if (/^#{1,6}\s/.test(trimmed)) return true;
  if (/^(?:```|~~~)/.test(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^(?:---+|___+|\*\*\*+)\s*$/.test(trimmed)) return true;
  if (/^\$\$/.test(trimmed)) return true;
  if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) return true;
  return false;
}

function parseMarkdownToTiptap(markdown, options = {}) {
  const anchorsById = new Map();
  for (const anchor of Array.isArray(options.anchors) ? options.anchors : []) {
    if (anchor && typeof anchor.id === 'string' && anchor.id) {
      anchorsById.set(anchor.id, anchor);
    }
  }
  const anchors = new Set(anchorsById.keys());
  const papers = options.papers || [];
  const notes = options.notes || [];
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const refs = new Map();
  const refHeading = lines.findIndex((line) => /^#{1,6}\s+(?:参考文献|References)\s*$/i.test(line));
  if (refHeading >= 0) {
    for (const line of lines.slice(refHeading + 1)) {
      if (!line.trim()) continue;
      const match = line.match(/^\s*(?:(\d+)\.|[-*+]\s+\[(\d+)\])\s+(.+)$/);
      if (!match) continue;
      const number = Number(match[1] || match[2]);
      const entry = match[3].trim();
      const matching = papers.filter((paper) =>
        (paper.doi && entry.toLowerCase().includes(`doi: ${paper.doi}`.toLowerCase())) ||
        (paper.title && entry.includes(paper.title)));
      if (matching.length === 1) refs.set(number, matching[0]);
    }
  }

  function inline(source, breakOnNewline = false) {
    const result = [];
    function text(value, marks) {
      if (!value) return;
      const last = result[result.length - 1];
      if (last?.type === 'text' && JSON.stringify(last.marks || []) === JSON.stringify(marks || [])) {
        last.text += value;
      } else result.push({ type: 'text', text: value, ...(marks?.length ? { marks } : {}) });
    }
    function append(nodes, marks) {
      for (const node of nodes) {
        if (node.type === 'text') text(node.text, [...(node.marks || []), ...marks]);
        else result.push(node);
      }
    }
    let i = 0;
    while (i < source.length) {
      const rest = source.slice(i);
      const htmlBreak = rest.match(breakOnNewline ? /^<br\s*\/?>\n?/i : /^<br\s*\/?>/i);
      if (htmlBreak) {
        result.push({ type: 'hardBreak' });
        i += htmlBreak[0].length;
        continue;
      }
      if (breakOnNewline && source[i] === '\n') {
        result.push({ type: 'hardBreak' });
        i += 1;
        continue;
      }
      const bracketMath = rest.match(/^\\\(([^\n]+?)\\\)/);
      if (bracketMath) {
        result.push({ type: 'inlineMath', attrs: { latex: bracketMath[1].trim() } });
        i += bracketMath[0].length;
        continue;
      }
      const dollarMath = rest.match(/^\$([^$\n]+)\$/);
      if (dollarMath) {
        result.push({ type: 'inlineMath', attrs: { latex: dollarMath[1].trim() } });
        i += dollarMath[0].length;
        continue;
      }
      const escaped = rest.match(/^\\([\\`*_[\]#~])/);
      if (escaped) { text(escaped[1]); i += escaped[0].length; continue; }
      const anchor = rest.match(/^\[([^\]\n]+)\]\(paperquay:\/\/anchor\/([^)]+)\)/);
      if (anchor) {
        if (anchors.has(anchor[2])) result.push({ type: 'noteAnchorLink', attrs: { anchorId: anchor[2], label: anchor[1] } });
        else text(anchor[0]);
        i += anchor[0].length; continue;
      }
      const wiki = rest.match(/^\[\[([^\]\n]{1,160})\]\]/);
      if (wiki) {
        const label = wiki[1].trim();
        const targets = notes.filter((note) => note.title?.toLocaleLowerCase() === label.toLocaleLowerCase());
        const target = targets.length === 1 ? targets[0] : null;
        result.push({
          type: 'wikiLink',
          attrs: {
            noteId: target?.id || null,
            id: target?.id || label,
            label,
          },
        });
        i += wiki[0].length; continue;
      }
      const ref = rest.match(/^\[(\d+)\](?!\()/);
      if (ref) {
        const paper = refs.get(Number(ref[1]));
        if (paper) result.push({ type: 'paperReference', attrs: { paperId: paper.id, label: paper.title || paper.id } });
        else text(ref[0]);
        i += ref[0].length; continue;
      }
      const prevChar = i > 0 ? source[i - 1] : '';
      const canStartTag = i === 0 || /[\s([{"'，。；、]/.test(prevChar) || result[result.length - 1]?.type === 'hardBreak';
      const tag = canStartTag && rest.match(/^#([\p{L}\p{N}_-]+)/u);
      if (tag) {
        result.push({ type: 'hashTag', attrs: { tag: tag[1] } });
        i += tag[0].length; continue;
      }
      const link = rest.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)/);
      if (link) {
        append(inline(link[1], breakOnNewline), [{ type: 'link', attrs: { href: link[2] } }]);
        i += link[0].length; continue;
      }
      const marked = [
        ['**', 'bold'], ['~~', 'strike'], ['*', 'italic'], ['_', 'italic'], ['`', 'code'],
      ].find(([delimiter]) => {
        if (!rest.startsWith(delimiter)) return false;
        const end = rest.indexOf(delimiter, delimiter.length);
        if (end <= delimiter.length) return false;
        if (delimiter === '_' && (/[\p{L}\p{N}]/u.test(source[i - 1] || '') ||
          /[\p{L}\p{N}]/u.test(rest[end + 1] || ''))) return false;
        return true;
      });
      if (marked) {
        const [delimiter, type] = marked;
        const end = rest.indexOf(delimiter, delimiter.length);
        const body = rest.slice(delimiter.length, end);
        if (type === 'code') text(body, [{ type }]);
        else append(inline(body, breakOnNewline), [{ type }]);
        i += end + delimiter.length; continue;
      }
      text(source[i]); i += 1;
    }
    return result;
  }

  function makeTableCell(cellType, cellText) {
    const content = inline(cellText, true);
    const paragraph = content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
    return { type: cellType, content: [paragraph] };
  }

  function blocks(input) {
    const result = [];
    const isSpecial = (line) => /^(?:!\[|#{1,6}\s|>\s?|```|~~~|[-*+]\s|\d+\.\s|---\s*$)/.test(line);
    const isTableStartAt = (index) => {
      if (index + 1 >= input.length) return false;
      const headerRow = parseTableRow(input[index]);
      if (!headerRow) return false;
      const dividerRow = parseTableRow(input[index + 1]);
      return isTableDividerRow(headerRow, dividerRow);
    };
    for (let i = 0; i < input.length;) {
      const line = input[i];
      if (!line.trim()) { i += 1; continue; }
      const fence = line.match(/^(```|~~~)(.*)$/);
      if (fence) {
        const code = [];
        i += 1;
        while (i < input.length && !input[i].startsWith(fence[1])) code.push(input[i++]);
        if (i < input.length) i += 1;
        result.push({ type: 'codeBlock', attrs: { language: fence[2].trim() || null }, content: code.length ? [{ type: 'text', text: code.join('\n') }] : [] });
        continue;
      }
      const blockMath = line.match(/^\$\$\s*(.*?)\s*\$\$\s*$/);
      if (blockMath) {
        result.push({ type: 'blockMath', attrs: { latex: blockMath[1].trim() } });
        i += 1;
        continue;
      }
      const image = line.trim().match(/^!\[((?:\\.|[^\]\\])*)\]\((?:<([^<>]+)>|([^\s<>]+))(?:\s+"((?:\\.|[^"\\])*)")?\)$/);
      if (image) {
        const src = (image[2] || image[3]).trim();
        const hasControlCharacter = Array.from(src).some(character => character.charCodeAt(0) < 32);
        const safe = /^(?:data:image\/[\w.+-]+[;,]|https?:\/\/)/i.test(src) ||
          (src && !/^[a-z][a-z\d+.-]*:|^[/\\]{2}/i.test(src) && !hasControlCharacter);
        if (safe) result.push({ type: 'image', attrs: {
          src, alt: image[1].replace(/\\([\\\]])/g, '$1') || null,
          title: image[4]?.replace(/\\([\\"])/g, '$1') || null,
        } });
        else result.push({ type: 'paragraph', content: [{ type: 'text', text: line }] });
        i += 1;
        continue;
      }
      if (/^\$\$\s*$/.test(line)) {
        const math = [];
        i += 1;
        while (i < input.length && !/^\s*\$\$\s*$/.test(input[i])) math.push(input[i++]);
        if (i < input.length) i += 1;
        result.push({ type: 'blockMath', attrs: { latex: math.join('\n').trim() } });
        continue;
      }
      const headerRow = parseTableRow(line);
      const dividerRow = i + 1 < input.length ? parseTableRow(input[i + 1]) : null;
      if (headerRow && isTableDividerRow(headerRow, dividerRow)) {
        const headerCols = headerRow.cells.length;
        const tableExpectsClosingPipe = headerRow.hasLeadingPipe && headerRow.hasTrailingPipe;
        const rows = [
          { type: 'tableRow', content: headerRow.cells.map((cell) => makeTableCell('tableHeader', cell)) },
        ];
        i += 2;
        while (i < input.length) {
          const rowStartLine = input[i];
          if (!rowStartLine.trim() || isTableStopLine(rowStartLine)) break;
          const initialRow = parseTableRow(rowStartLine);
          if (!initialRow) break;

          let buffer = rowStartLine;
          let currentRow = initialRow;
          let continuations = 0;
          i += 1;

          while (
            continuations < MAX_TABLE_ROW_CONTINUATIONS &&
            i < input.length &&
            currentRow.cells.length < headerCols &&
            !currentRow.hasTrailingPipe
          ) {
            const nextLine = input[i];
            if (isTableStopLine(nextLine)) break;
            const candidateText = `${buffer}\n${nextLine}`;
            const candidateRow = parseTableRow(candidateText);
            if (!candidateRow || candidateRow.cells.length > headerCols) break;
            buffer = candidateText;
            currentRow = candidateRow;
            continuations += 1;
            i += 1;
          }

          if (
            tableExpectsClosingPipe &&
            currentRow.cells.length === headerCols &&
            !currentRow.hasTrailingPipe &&
            continuations < MAX_TABLE_ROW_CONTINUATIONS
          ) {
            const maxExtra = MAX_TABLE_ROW_CONTINUATIONS - continuations;
            let probeText = buffer;
            for (let step = 0; step < maxExtra && i + step < input.length; step += 1) {
              const nextLine = input[i + step];
              if (isTableStopLine(nextLine)) break;
              const nextTrimmed = nextLine.trim();
              if (nextTrimmed.startsWith('|') && nextTrimmed !== '|') break;
              probeText = `${probeText}\n${nextLine}`;
              const probeRow = parseTableRow(probeText);
              if (!probeRow || probeRow.cells.length > headerCols) break;
              if (probeRow.hasTrailingPipe) {
                buffer = probeText;
                currentRow = probeRow;
                i += step + 1;
                break;
              }
            }
          }

          const normalizedCells = currentRow.cells.length > headerCols
            ? [
                ...currentRow.cells.slice(0, headerCols - 1),
                currentRow.cells.slice(headerCols - 1).join(' | '),
              ]
            : [
                ...currentRow.cells,
                ...Array(headerCols - currentRow.cells.length).fill(''),
              ];

          rows.push({
            type: 'tableRow',
            content: normalizedCells.map((cell) => makeTableCell('tableCell', cell)),
          });
        }
        result.push({ type: 'table', content: rows });
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        result.push({ type: 'heading', attrs: { level: heading[1].length }, content: inline(heading[2]) });
        i += 1; continue;
      }
      if (/^---\s*$/.test(line)) { result.push({ type: 'horizontalRule' }); i += 1; continue; }
      if (/^>\s?/.test(line)) {
        const quoted = [];
        while (i < input.length && /^>\s?/.test(input[i])) quoted.push(input[i++].replace(/^>\s?/, ''));
        const anchorBlockMatch = quoted[0]?.trim().match(/^📎\s*\[([^\]\n]+)\]\(paperquay:\/\/anchor\/([^)]+)\)\s*$/);
        if (anchorBlockMatch && anchorsById.has(anchorBlockMatch[2])) {
          const anchorLabel = anchorBlockMatch[1].trim();
          const anchorRecord = anchorsById.get(anchorBlockMatch[2]);
          const needsFallbackLabel =
            !anchorRecord.label &&
            !anchorRecord.pdfLocation?.pageNumber &&
            typeof anchorRecord.pageIndex !== 'number' &&
            anchorLabel;
          result.push(
            noteAnchorBlockFromAnchor(
              needsFallbackLabel ? { ...anchorRecord, label: anchorLabel } : anchorRecord,
            ),
          );
          // 紧随 paperquay://anchor/<id> 的同引用块续行是 Vault 导出的只读原文摘录预览；
          // 回导时始终以 canonical anchors[] 为唯一事实源（ADR-0002），不额外生成重复 blockquote。
          continue;
        }
        const parsed = blocks(quoted);
        result.push({ type: 'blockquote', content: parsed.length ? parsed : [{ type: 'paragraph' }] });
        continue;
      }
      const taskItemMatch = line.match(/^(\s*)[-*+]\s+\[([ xX])\](?:\s+(.*)|\s*)$/);
      if (taskItemMatch) {
        const items = [];
        const indent = taskItemMatch[1].length;
        while (i < input.length) {
          const item = input[i].match(/^(\s*)[-*+]\s+\[([ xX])\](?:\s+(.*)|\s*)$/);
          if (!item || item[1].length !== indent) break;
          const checked = item[2].toLowerCase() === 'x';
          const firstLine = item[3] ?? '';
          i += 1;
          const body = firstLine ? [firstLine] : [];
          while (i < input.length && input[i].startsWith(' '.repeat(indent + 2)) && input[i].trim()) {
            body.push(input[i++].slice(indent + 2));
          }
          const parsedBody = blocks(body);
          items.push({
            type: 'taskItem',
            attrs: { checked },
            content: parsedBody.length ? parsedBody : [{ type: 'paragraph' }],
          });
        }
        result.push({ type: 'taskList', content: items });
        continue;
      }
      const list = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
      if (list) {
        const ordered = /^\d/.test(list[2]);
        const items = [];
        const indent = list[1].length;
        while (i < input.length) {
          if (!ordered && /^(\s*)[-*+]\s+\[([ xX])\](?:\s|$)/.test(input[i])) break;
          const item = input[i].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
          if (!item || item[1].length !== indent || /^\d/.test(item[2]) !== ordered) break;
          i += 1;
          const body = [item[3]];
          while (i < input.length && input[i].startsWith(' '.repeat(indent + 2)) && input[i].trim()) {
            body.push(input[i++].slice(indent + 2));
          }
          items.push({ type: 'listItem', content: blocks(body) });
        }
        result.push({ type: ordered ? 'orderedList' : 'bulletList', ...(ordered ? { attrs: { start: Number(list[2].slice(0, -1)) } } : {}), content: items });
        continue;
      }
      const paragraph = [line];
      i += 1;
      while (i < input.length && input[i].trim() && !isSpecial(input[i]) && !isTableStartAt(i)) paragraph.push(input[i++]);
      result.push({ type: 'paragraph', content: inline(paragraph.join('\n')) });
    }
    return result;
  }
  const content = blocks(lines);
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

module.exports = { parseMarkdownToTiptap, splitTableCells };
