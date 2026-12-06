// Shared by Vite and Electron. Markdown is an interchange format, not the note store.
function parseMarkdownToTiptap(markdown, options = {}) {
  const anchors = new Set((options.anchors || []).map((anchor) => anchor.id));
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

  function inline(source) {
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
      const tag = (i === 0 || /[\s([{"'，。；、]/.test(source[i - 1])) && rest.match(/^#([\p{L}\p{N}_-]+)/u);
      if (tag) {
        result.push({ type: 'hashTag', attrs: { tag: tag[1] } });
        i += tag[0].length; continue;
      }
      const link = rest.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)/);
      if (link) {
        append(inline(link[1]), [{ type: 'link', attrs: { href: link[2] } }]);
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
        else append(inline(body), [{ type }]);
        i += end + delimiter.length; continue;
      }
      text(source[i]); i += 1;
    }
    return result;
  }

  function blocks(input) {
    const result = [];
    const isSpecial = (line) => /^(?:!\[|#{1,6}\s|>\s?|```|~~~|[-*+]\s|\d+\.\s|---\s*$)/.test(line);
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
      const splitTableRow = (value) => {
        const trimmed = value.trim();
        if (!trimmed.includes('|')) return null;
        const body = trimmed.replace(/^\|/, '').replace(/\|$/, '');
        const cells = body.split('|').map((cell) => cell.trim());
        return cells.length > 0 ? cells : null;
      };
      const tableHeader = splitTableRow(line);
      const tableDivider = i + 1 < input.length ? splitTableRow(input[i + 1]) : null;
      const isTableDivider = tableDivider && tableDivider.length === tableHeader?.length &&
        tableDivider.every((cell) => /^:?-{3,}:?$/.test(cell));
      if (tableHeader && isTableDivider) {
        const rows = [
          { type: 'tableRow', content: tableHeader.map((cell) => ({ type: 'tableHeader', content: [{ type: 'paragraph', content: inline(cell) }] })) },
        ];
        i += 2;
        while (i < input.length) {
          const cells = splitTableRow(input[i]);
          if (!cells || cells.length !== tableHeader.length) break;
          rows.push({ type: 'tableRow', content: cells.map((cell) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: inline(cell) }] })) });
          i += 1;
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
        const parsed = blocks(quoted);
        result.push({ type: 'blockquote', content: parsed.length ? parsed : [{ type: 'paragraph' }] });
        continue;
      }
      const list = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
      if (list) {
        const ordered = /^\d/.test(list[2]);
        const items = [];
        const indent = list[1].length;
        while (i < input.length) {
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
      while (i < input.length && input[i].trim() && !isSpecial(input[i])) paragraph.push(input[i++]);
      result.push({ type: 'paragraph', content: inline(paragraph.join('\n')) });
    }
    return result;
  }
  const content = blocks(lines);
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

module.exports = { parseMarkdownToTiptap };
