import type { DocumentChatCitation } from '../../types/reader';

export function buildCitationHref(label: string): string {
  return `#cite-${label}`;
}

export function formatCitationDisplayId(label: string): string {
  const cleaned = label.trim().replace(/^\[|\]$/g, '').trim();
  if (!cleaned) return '';
  const numericMatch = cleaned.match(/^[sS]?(\d+)$/);
  if (numericMatch) return `S${numericMatch[1]}`;
  const noteMatch = cleaned.match(/^[nN](\d+)$/);
  if (noteMatch) return `N${noteMatch[1]}`;
  const annMatch = cleaned.match(/^(?:ann|ANN)(\d+)$/);
  if (annMatch) return `ANN${annMatch[1]}`;
  return cleaned;
}

export function formatCitationBracketLabel(label: string): string {
  const id = formatCitationDisplayId(label);
  return id ? `[${id}]` : '';
}

export function selectCitationCapsules<T extends Pick<DocumentChatCitation, 'label'>>(
  citations: T[],
  answerText: string,
): { visible: T[]; hiddenCount: number } {
  const isReferenced = (label: string) => {
    const bracket = formatCitationBracketLabel(label);
    const normalized = normalizeCitationLabel(label);
    return (
      (bracket ? answerText.includes(bracket) : false) ||
      answerText.includes(`[${label}]`) ||
      (normalized ? answerText.includes(`[${normalized}]`) : false)
    );
  };
  const referenced = citations.filter(({ label }) => isReferenced(label));
  const unreferenced = citations.filter(({ label }) => !isReferenced(label));
  if (citations.length <= 12) return { visible: citations, hiddenCount: 0 };
  const unreferencedVisibleCount = Math.max(0, 12 - referenced.length);
  return {
    visible: [...referenced, ...unreferenced.slice(0, unreferencedVisibleCount)],
    hiddenCount: Math.max(0, unreferenced.length - unreferencedVisibleCount),
  };
}

/**
 * Splits Markdown into protected segments (fenced code, inline code, display/inline LaTeX)
 * and plain prose segments so citation injection never corrupts code or math like `$a[1]$` or `arr[1]`.
 */
function transformOutsideCodeAndMath(
  content: string,
  transformProse: (segment: string) => string,
): string {
  const result: string[] = [];
  let cursor = 0;
  let proseStart = 0;

  const flushProse = (end: number) => {
    if (end > proseStart) {
      result.push(transformProse(content.slice(proseStart, end)));
    }
  };

  while (cursor < content.length) {
    const ch = content[cursor];

    // 1. Fenced code block (``` or ~~~) at line start (or optional <=3 leading spaces)
    if (
      (ch === '`' || ch === '~') &&
      (cursor === 0 || content[cursor - 1] === '\n') &&
      (content.startsWith('```', cursor) || content.startsWith('~~~', cursor))
    ) {
      const fenceChar = ch;
      let fenceLen = 0;
      while (content[cursor + fenceLen] === fenceChar) fenceLen += 1;
      const newlineIdx = content.indexOf('\n', cursor + fenceLen);
      let endIdx = content.length;
      if (newlineIdx >= 0) {
        const closePattern = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`, 'gm');
        closePattern.lastIndex = newlineIdx + 1;
        const closeMatch = closePattern.exec(content);
        if (closeMatch) {
          endIdx = closeMatch.index + closeMatch[0].length;
        }
      }
      flushProse(cursor);
      result.push(content.slice(cursor, endIdx));
      cursor = endIdx;
      proseStart = cursor;
      continue;
    }

    // 2. Inline code span (`...`)
    if (ch === '`') {
      let tickLen = 0;
      while (content[cursor + tickLen] === '`') tickLen += 1;
      const closer = '`'.repeat(tickLen);
      const closeIdx = content.indexOf(closer, cursor + tickLen);
      if (closeIdx >= 0) {
        flushProse(cursor);
        result.push(content.slice(cursor, closeIdx + tickLen));
        cursor = closeIdx + tickLen;
        proseStart = cursor;
        continue;
      }
      cursor += tickLen;
      continue;
    }

    // 3. Display math ($$...$$)
    if (ch === '$' && content[cursor + 1] === '$' && content[cursor - 1] !== '\\') {
      let searchFrom = cursor + 2;
      let closeIdx = -1;
      while (searchFrom < content.length) {
        const candidate = content.indexOf('$$', searchFrom);
        if (candidate < 0) break;
        if (content[candidate - 1] !== '\\') {
          closeIdx = candidate;
          break;
        }
        searchFrom = candidate + 2;
      }
      if (closeIdx >= 0) {
        flushProse(cursor);
        result.push(content.slice(cursor, closeIdx + 2));
        cursor = closeIdx + 2;
        proseStart = cursor;
        continue;
      }
      cursor += 2;
      continue;
    }

    // 4. Inline math ($...$, single-line, non-empty, not escaped)
    if (
      ch === '$' &&
      content[cursor - 1] !== '\\' &&
      content[cursor + 1] !== '$' &&
      content[cursor + 1] !== ' ' &&
      content[cursor + 1] !== '\n' &&
      content[cursor + 1] !== undefined
    ) {
      let searchFrom = cursor + 1;
      let closeIdx = -1;
      while (searchFrom < content.length) {
        const nextChar = content[searchFrom];
        if (nextChar === '\n') break;
        if (nextChar === '$' && content[searchFrom - 1] !== '\\' && content[searchFrom - 1] !== ' ') {
          closeIdx = searchFrom;
          break;
        }
        searchFrom += 1;
      }
      if (closeIdx > cursor) {
        flushProse(cursor);
        result.push(content.slice(cursor, closeIdx + 1));
        cursor = closeIdx + 1;
        proseStart = cursor;
        continue;
      }
    }

    // 5. LaTeX \(...\) and \[...\]
    if (ch === '\\' && (content[cursor + 1] === '(' || content[cursor + 1] === '[')) {
      const closer = content[cursor + 1] === '(' ? '\\)' : '\\]';
      const closeIdx = content.indexOf(closer, cursor + 2);
      if (closeIdx >= 0) {
        flushProse(cursor);
        result.push(content.slice(cursor, closeIdx + 2));
        cursor = closeIdx + 2;
        proseStart = cursor;
        continue;
      }
    }

    cursor += 1;
  }

  flushProse(content.length);
  return result.join('');
}

function normalizeCitationLabel(raw: string): string {
  const trimmed = raw.trim().replace(/^\[|\]$/g, '').trim();
  const noteMatch = trimmed.match(/^[nN](\d+)$/);
  if (noteMatch) return `N${noteMatch[1]}`;
  const annMatch = trimmed.match(/^(?:ann|ANN)(\d+)$/);
  if (annMatch) return `ANN${annMatch[1]}`;
  return trimmed.replace(/^[sS]/, '');
}

function canExpandCitationGroup(
  items: string[],
  knownLabel: (label: string) => boolean,
  precedingText: string,
): boolean {
  if (items.some((item) => /^(?:[sS]|[nN]|ann|ANN)\d+$/.test(item))) {
    return items.some((item) => knownLabel(normalizeCitationLabel(item)));
  }
  return items.every(knownLabel)
    && !/(?:(?:向量|数组|矩阵|区间|列表|坐标|取值|\b(?:vector|array|matrix|interval|range|tuple|set))\s*(?:为|是|=|:|：)?\s*|=\s*)$/i.test(precedingText);
}

/**
 * Injects Markdown citation links for `[S1]` / `[N1]` / `[ANN1]` (preferred) and legacy `[1]`
 * (backward compat), expanding grouped brackets like `[S1, S2]`, `[S1, N1]` or `[1，2]` while
 * strictly skipping code blocks, inline code, `$...$`, `$$...$$`, `\(...\)`, and `\[...\]`.
 */
export function injectCitationLinks(
  content: string,
  citations: DocumentChatCitation[] | undefined,
): string {
  if (!content.trim() || !citations || citations.length === 0) {
    return content;
  }

  const labels = new Set(citations.map((citation) => normalizeCitationLabel(citation.label)));

  return transformOutsideCodeAndMath(content, (prose) => {
    // Expand grouped markers: [S1, S2], [S1, N1], [N1, ANN1], [1, 2], [1、2]
    const expanded = prose
      .replace(/\[((?:(?:[sS]|[nN]|ann|ANN)?\d+)(?:\s*[,，、]\s*(?:[sS]|[nN]|ann|ANN)?\d+)+)\](?!\()/g, (match, group: string, offset: number) => {
        const items = group.split(/\s*[,，、]\s*/).map((item) => item.trim());
        if (!canExpandCitationGroup(items, (label) => labels.has(label), prose.slice(0, offset))) {
          return match;
        }
        return items.map((item) => `[${item}]`).join(' ');
      })
      .replace(/\](?=\[(?:[sS]|[nN]|ann|ANN)?\d+\])/g, '] ');

    // Link [S1], [N1], [ANN1], or [1] (not already followed by a markdown link target `(...)`)
    return expanded.replace(/\[((?:[sS]|[nN]|ann|ANN)?)(\d+)\](?!\()/g, (match, prefix: string, number: string) => {
      const normalized = normalizeCitationLabel(`${prefix}${number}`);
      if (!labels.has(normalized)) {
        return match;
      }
      return `[${normalized}](${buildCitationHref(normalized)})`;
    });
  });
}

/**
 * Replaces `[S1]` / `[1]` / `[N1]` / `[ANN1]` outside code/math with `paperquay://anchor/<id>` links for note saving.
 */
export function replaceCitationsWithNoteAnchorLinks(
  content: string,
  anchorByLabel: Map<string, { id: string; label: string }>,
): string {
  if (!content.trim() || anchorByLabel.size === 0) {
    return content;
  }

  return transformOutsideCodeAndMath(content, (prose) => {
    const expanded = prose
      .replace(/\[((?:(?:[sS]|[nN]|ann|ANN)?\d+)(?:\s*[,，、]\s*(?:[sS]|[nN]|ann|ANN)?\d+)+)\](?!\()/g, (match, group: string, offset: number) => {
        const items = group.split(/\s*[,，、]\s*/).map((item) => item.trim());
        if (!canExpandCitationGroup(items, (label) => anchorByLabel.has(label), prose.slice(0, offset))) {
          return match;
        }
        return items.map((item) => `[${item}]`).join(' ');
      });

    return expanded.replace(/\[((?:[sS]|[nN]|ann|ANN)?)(\d+)\](?!\()/g, (match, prefix: string, number: string) => {
      const normalized = normalizeCitationLabel(`${prefix}${number}`);
      const target = anchorByLabel.get(normalized);
      if (!target) {
        return match;
      }
      return `[${target.label}](paperquay://anchor/${target.id})`;
    });
  });
}

export function normalizeCitationHref(href: string): string {
  const trimmed = href.trim();

  if (trimmed.startsWith('#cite-')) {
    return `#cite-${normalizeCitationLabel(trimmed.slice('#cite-'.length))}`;
  }

  if (trimmed.startsWith('cite:')) {
    return `#cite-${normalizeCitationLabel(trimmed.slice('cite:'.length))}`;
  }

  if (trimmed.startsWith('%23cite-')) {
    return `#cite-${normalizeCitationLabel(decodeURIComponent(trimmed).slice('#cite-'.length))}`;
  }

  if (trimmed.startsWith('cite%3A')) {
    return `#cite-${normalizeCitationLabel(decodeURIComponent(trimmed).slice('cite:'.length))}`;
  }

  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export function findCitationByHref(
  href: string,
  citations: DocumentChatCitation[] | undefined,
): DocumentChatCitation | null {
  if (!citations || citations.length === 0) {
    return null;
  }

  const normalizedHref = normalizeCitationHref(href);
  const labelMatch = normalizedHref.match(/^#cite-((?:N|ANN)?\d+)$/);

  if (!labelMatch) {
    return null;
  }

  const label = labelMatch[1];

  return (
    citations.find((citation) => normalizeCitationLabel(citation.label) === label) ??
    citations.find((citation) => citation.id === `cite:${label}`) ??
    citations.find((citation) => citation.citationId && normalizeCitationLabel(citation.citationId) === label) ??
    null
  );
}

/**
 * Safely transforms text nodes inside an HTML fragment (skipping tags, `<pre>`, `<code>`, `<style>`, `<script>`)
 * to render inline `[S1]` / `[1]` citation buttons and optional KaTeX formulas.
 */
export function enhanceHtmlFragmentForSandbox(
  html: string,
  options: {
    citations?: DocumentChatCitation[];
    renderMath?: (latex: string, displayMode: boolean) => string;
  } = {},
): string {
  const validLabels = new Set(
    (options.citations ?? []).map((citation) => normalizeCitationLabel(citation.label)),
  );
  const tokenPattern = /(<\/?(?:script|style|pre|code|svg)\b[^>]*>|<[^>]+>)/gi;
  const parts = html.split(tokenPattern);
  let skipDepth = 0;

  return parts
    .map((part) => {
      if (!part) return part;

      if (part.startsWith('<')) {
        const openSkip = /^<(?:script|style|pre|code|svg)\b(?![^>]*\/\s*>)/i.test(part);
        const closeSkip = /^<\/(?:script|style|pre|code|svg)\s*>/i.test(part);
        if (openSkip) skipDepth += 1;
        else if (closeSkip) skipDepth = Math.max(0, skipDepth - 1);
        return part;
      }

      if (skipDepth > 0) {
        return part;
      }

      let next = part;

      // Render math blocks/spans safely via caller-provided KaTeX renderer (no script execution in iframe).
      if (options.renderMath) {
        const render = options.renderMath;
        next = next.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => {
          const trimmed = expr.trim();
          return trimmed ? render(trimmed, true) : _m;
        });
        next = next.replace(/(^|[^\\$])\$([^$\n]+?)\$/g, (match, prefix: string, expr: string) => {
          const trimmed = expr.trim();
          if (!trimmed || /^\d+(?:\.\d+)?$/.test(trimmed)) return match;
          // 排除货币区间（如 `$5 million to $10 million` 里的 `5 million to `）
          if (
            !/[\\_^=<>~{}[\]]/.test(expr) &&
            /^\d[\d,.]*(?:\s*(?:k|m|b|bn|million|billion|thousand|usd|eur|gbp|cad|cny|rmb))?(?:\s+[A-Za-z–-][A-Za-z0-9,./–-]*)*\s+$/i.test(
              expr,
            )
          ) {
            return match;
          }
          return `${prefix}${render(trimmed, false)}`;
        });
      }

      if (validLabels.size > 0) {
        // Transform [S1, S2] / [S1] / [1] / [N1] / [ANN1] outside rendered math HTML tags
        const subParts = next.split(/(<[^>]+>)/g);
        next = subParts
          .map((sub) => {
            if (!sub || sub.startsWith('<')) return sub;
            const expanded = sub.replace(
              /\[((?:(?:[sS]|[nN]|ann|ANN)?\d+)(?:\s*[,，、]\s*(?:[sS]|[nN]|ann|ANN)?\d+)+)\]/g,
              (match, group: string) => {
                const items = group.split(/\s*[,，、]\s*/).map((item) => item.trim());
                if (!items.some((item) => validLabels.has(normalizeCitationLabel(item)))) {
                  return match;
                }
                return items.map((item) => `[${item}]`).join(' ');
              },
            );
            return expanded.replace(/\[((?:[sS]|[nN]|ann|ANN)?)(\d+)\]/g, (match, prefix: string, number: string) => {
              const normalized = normalizeCitationLabel(`${prefix}${number}`);
              if (!validLabels.has(normalized)) return match;
              const displayId = formatCitationDisplayId(normalized);
              return `<button type="button" class="pq-cite-badge" data-pq-cite="${normalized}" title="Source ${displayId}">${normalized}</button>`;
            });
          })
          .join('');
      }

      return next;
    })
    .join('');
}
