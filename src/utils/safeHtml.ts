import { renderAcademicKatex } from './katexConfig.ts';
import { isLikelyCurrencySpan, normalizeRawLatexExpression } from './markdown.ts';

const TABLE_HTML_CACHE_MAX_ENTRIES = 200;
const TABLE_HTML_CACHE_MAX_INPUT_LENGTH = 512 * 1024;
const tableHtmlCache = new Map<string, string>();

let sharedDomParser: DOMParser | null = null;
let sharedDomParserCtor: typeof DOMParser | null = null;

function getSharedDomParser(): DOMParser | null {
  if (typeof DOMParser === 'undefined') {
    return null;
  }
  if (sharedDomParser && sharedDomParserCtor === DOMParser) {
    return sharedDomParser;
  }
  sharedDomParserCtor = DOMParser;
  sharedDomParser = new DOMParser();
  return sharedDomParser;
}

export function clearTableHtmlCache(): void {
  tableHtmlCache.clear();
}

const ALLOWED_TABLE_TAGS = new Set([
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
  'p',
  'span',
  'strong',
  'em',
  'b',
  'i',
  'sup',
  'sub',
  'br',
]);

const ALLOWED_ATTRIBUTES = new Set(['rowspan', 'colspan', 'scope']);

/**
 * 这些标签连同子树一起丢弃。只做 unwrap 会把 `<script>` 的文本搬进可见内容，
 * 也会让 `<iframe srcdoc>` 等嵌入式内容以子节点形式存活。
 * `<math>` 在下方按受控文本提取规则单独处理（提取 TeX annotation 或纯文本节点）。
 */
const DROP_WITH_SUBTREE = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'link',
  'meta',
  'base',
  'template',
  'noscript',
  'svg',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'video',
  'audio',
  'source',
  'track',
  'canvas',
]);

function formatMathMl(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const element = node as Element;
  const children = Array.from(element.childNodes, formatMathMl);
  const parts = children.map((child) => child.trim()).filter(Boolean);
  const [base = '', second = '', third = ''] = parts;
  switch (element.localName) {
    case 'mfrac': {
      const group = (part: string) => /[\s+−*/^=<>×÷-]/u.test(part) ? '(' + part + ')' : part;
      return group(base) + '/' + group(second);
    }
    case 'msup': return base + '^{' + second + '}';
    case 'msub': return base + '_{' + second + '}';
    case 'msubsup': return base + '_{' + second + '}^{' + third + '}';
    case 'msqrt': return '√(' + children.join('').trim() + ')';
    case 'mroot': return 'root(' + second + ', ' + base + ')';
    case 'mfenced': {
      const separators = Array.from((element.getAttribute('separators') ?? ',').replace(/\s/g, ''));
      const inner = parts.map((part, i) => i === 0 ? part :
        (separators[Math.min(i - 1, separators.length - 1)] ?? '') + part).join('');
      return (element.getAttribute('open') ?? '(') + inner + (element.getAttribute('close') ?? ')');
    }
    case 'annotation-xml': return '';
    default: return children.join('');
  }
}

function extractSafeMathReplacementText(mathElement: Element): string {
  // 先剔除任何可能藏在 <math> 内部的危险子树
  for (const dangerous of Array.from(mathElement.querySelectorAll('script, style, iframe, object, embed, svg'))) {
    dangerous.remove();
  }

  const annotations = Array.from(mathElement.querySelectorAll('annotation'));
  const texAnnotation = annotations.find((node) => {
    const encoding = (node.getAttribute('encoding') ?? '').toLowerCase();
    return encoding.includes('tex');
  });

  if (texAnnotation) {
    const tex = (texAnnotation.textContent ?? '').trim();
    if (tex) {
      const isBlock = (mathElement.getAttribute('display') ?? '').toLowerCase() === 'block';
      return isBlock ? `$$${tex}$$` : `$${tex}$`;
    }
  }

  for (const annotation of annotations) {
    annotation.remove();
  }

  return formatMathMl(mathElement).replace(/\s+/g, ' ').trim();
}

function sanitizeNode(node: Node): void {
  if (node.nodeType === Node.COMMENT_NODE) {
    node.parentNode?.removeChild(node);
    return;
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return;
  }

  const element = node as Element;
  const tagName = element.tagName.toLowerCase();

  if (tagName === 'math') {
    const parent = element.parentNode;
    if (!parent) {
      return;
    }
    const replacementText = extractSafeMathReplacementText(element);
    if (replacementText && element.ownerDocument) {
      parent.replaceChild(element.ownerDocument.createTextNode(replacementText), element);
    } else {
      element.remove();
    }
    return;
  }

  if (DROP_WITH_SUBTREE.has(tagName)) {
    element.remove();
    return;
  }

  if (!ALLOWED_TABLE_TAGS.has(tagName)) {
    const parent = element.parentNode;

    if (!parent) {
      return;
    }

    // 先把子节点搬出，再对每一个搬出的节点递归清洗。旧实现只搬出就结束，
    // 被不允许标签包裹的 `<img onerror>` 会原样保留。
    const movedChildren = Array.from(element.childNodes);
    for (const child of movedChildren) {
      parent.insertBefore(child, element);
    }
    parent.removeChild(element);

    for (const child of movedChildren) {
      sanitizeNode(child);
    }
    return;
  }

  for (const attribute of [...element.attributes]) {
    const attributeName = attribute.name.toLowerCase();
    const attributeValue = attribute.value.trim().toLowerCase();

    if (attributeName.startsWith('on')) {
      element.removeAttribute(attribute.name);
      continue;
    }

    if (!ALLOWED_ATTRIBUTES.has(attributeName)) {
      element.removeAttribute(attribute.name);
      continue;
    }

    if (attributeValue.startsWith('javascript:')) {
      element.removeAttribute(attribute.name);
    }
  }

  // 快照遍历：子节点可能在递归中被搬走或删除。
  for (const child of Array.from(element.childNodes)) {
    sanitizeNode(child);
  }
}

export function sanitizeMineruTableHtml(html: string): string {
  if (!html.trim() || typeof window === 'undefined') {
    return '';
  }

  const parser = getSharedDomParser();
  if (!parser) {
    return '';
  }

  const documentNode = parser.parseFromString(escapeCellMathComparisons(html), 'text/html');

  for (const child of Array.from(documentNode.body.childNodes)) {
    sanitizeNode(child);
  }

  return documentNode.body.innerHTML;
}

export function isEscapedDelimiter(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && text[start - 1] === '\\') start--;
  return (index - start) % 2 === 1;
}

// Keep offsets in the original text so even backslash runs survive replacement.
export function* findTextMathSpans(text: string) {
  const openings = /\$\$?|\\[([]/g;
  const nextClosing = new Map<string, number>();
  for (let match; (match = openings.exec(text));) {
    const start = match.index;
    const delimiter = match[0];
    if (isEscapedDelimiter(text, start)) continue;
    if (delimiter === '$' && /(?:nm|km)\/$/i.test(text.slice(Math.max(0, start - 3), start))) continue;
    const close = delimiter === '\\(' ? '\\)' : delimiter === '\\[' ? '\\]' : delimiter;
    const contentStart = openings.lastIndex;
    let closing = nextClosing.get(close);
    if (closing === undefined || closing < contentStart) {
      closing = text.indexOf(close, contentStart);
      while (closing >= 0 && isEscapedDelimiter(text, closing)) {
        closing = text.indexOf(close, closing + 1);
      }
      nextClosing.set(close, closing < 0 ? Infinity : closing);
    }
    if (closing < 0 || !Number.isFinite(closing)) continue;
    const expression = text.slice(contentStart, closing);
    const end = closing + close.length;
    if (!expression.trim()) continue;
    if (delimiter === '$') {
      if (expression.includes('\n')) continue;
      const currency = isLikelyCurrencySpan(text.slice(start, end + 1)) ||
        /^\d[\d,.]*(?:\s+[a-z][\w,./-]*)*\s+$/i.test(expression);
      if (currency) {
        if (/\d/.test(text.charAt(end))) openings.lastIndex = end;
        continue;
      }
    }
    yield { start, end, expression, displayMode: delimiter === '$$' || delimiter === '\\[' };
    openings.lastIndex = end;
  }
}

function escapeCellMathComparisons(html: string): string {
  return html.replace(/(<t[dh](?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(?=<\/?(?:td|th|tr|table)\b|$)/gi,
    (_cell, tag: string, body: string) => {
      let result = tag;
      let cursor = 0;
      for (const { start, end } of findTextMathSpans(body)) {
        result += body.slice(cursor, start);
        result += body.slice(start, end).replace(/<([a-z][a-z0-9:-]*)(?=\s*(?:\/?>)|\s+[a-z_:][^<>$]*>)|<(?=[a-z])/gi,
          (match, name?: string) => name && (ALLOWED_TABLE_TAGS.has(name.toLowerCase()) ||
            DROP_WITH_SUBTREE.has(name.toLowerCase()) || name.toLowerCase() === 'math')
            ? match : '&lt;' + match.slice(1));
        cursor = end;
      }
      return result + body.slice(cursor);
    });
}

function renderSingleTableMathExpression(expression: string, displayMode: boolean): string {
  const normalized = normalizeRawLatexExpression(expression);
  if (!normalized) {
    return '';
  }
  return renderAcademicKatex(normalized, { displayMode }).html;
}

function transformTextNodeMath(textNode: Text, mathTemplate: HTMLTemplateElement): void {
  const rawText = textNode.nodeValue ?? '';
  if (!rawText || (!rawText.includes('$') && !rawText.includes('\\(') && !rawText.includes('\\['))) {
    return;
  }

  const parent = textNode.parentNode;
  const ownerDocument = textNode.ownerDocument;
  if (!parent || !ownerDocument) {
    return;
  }

  const fragment = ownerDocument.createDocumentFragment();
  let cursor = 0;
  let mutated = false;

  for (const { start, end, expression, displayMode } of findTextMathSpans(rawText)) {
    let renderedHtml = '';
    try {
      renderedHtml = renderSingleTableMathExpression(expression, displayMode);
    } catch {
      continue;
    }

    if (!renderedHtml) {
      continue;
    }

    if (start > cursor) {
      fragment.appendChild(ownerDocument.createTextNode(rawText.slice(cursor, start)));
    }

    mathTemplate.innerHTML = renderedHtml;
    fragment.appendChild(ownerDocument.importNode(mathTemplate.content, true));

    cursor = end;
    mutated = true;
  }

  if (!mutated) {
    return;
  }

  if (cursor < rawText.length) {
    fragment.appendChild(ownerDocument.createTextNode(rawText.slice(cursor)));
  }

  parent.replaceChild(fragment, textNode);
}

/**
 * 对已完成白名单清洗的表格 HTML 做 KaTeX 数学公式后处理：
 * 仅遍历 DOM 文本节点并跳过已渲染的 `.katex` 子树，避免 XSS 风险。
 */
export function renderMathInSanitizedTableHtml(sanitizedHtml: string): string {
  if (!sanitizedHtml.trim() || typeof window === 'undefined') {
    return sanitizedHtml;
  }

  if (!sanitizedHtml.includes('$') && !sanitizedHtml.includes('\\(') && !sanitizedHtml.includes('\\[')) {
    return sanitizedHtml;
  }

  const parser = getSharedDomParser();
  if (!parser) {
    return sanitizedHtml;
  }

  const documentNode = parser.parseFromString(sanitizedHtml, 'text/html');
  const mathTemplate = documentNode.createElement('template');

  const textNodes: Text[] = [];
  const collectTextNodes = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      textNodes.push(node as Text);
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (el.classList?.contains('katex')) {
        return;
      }
      for (const child of Array.from(el.childNodes)) {
        collectTextNodes(child);
      }
    }
  };

  collectTextNodes(documentNode.body);

  for (const textNode of textNodes) {
    transformTextNodeMath(textNode, mathTemplate);
  }

  return documentNode.body.innerHTML;
}

/**
 * 严格遵循「先白名单 DOM 清洗 → 再仅对纯文本节点注入可信 KaTeX（trust: false）」顺序。
 * 对清洗+公式渲染结果启用有界 LRU 缓存（上限 200 条）。
 */
export function sanitizeAndRenderMineruTableHtml(rawHtml: string): string {
  if (!rawHtml || !rawHtml.trim() || typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    return '';
  }

  const canCache = rawHtml.length <= TABLE_HTML_CACHE_MAX_INPUT_LENGTH;
  if (canCache) {
    const cached = tableHtmlCache.get(rawHtml);
    if (cached !== undefined) {
      tableHtmlCache.delete(rawHtml);
      tableHtmlCache.set(rawHtml, cached);
      return cached;
    }
  }

  const sanitized = sanitizeMineruTableHtml(rawHtml);
  const rendered = sanitized ? renderMathInSanitizedTableHtml(sanitized) : '';

  if (canCache) {
    if (tableHtmlCache.size >= TABLE_HTML_CACHE_MAX_ENTRIES) {
      const oldestKey = tableHtmlCache.keys().next().value;
      if (oldestKey !== undefined) {
        tableHtmlCache.delete(oldestKey);
      }
    }
    tableHtmlCache.set(rawHtml, rendered);
  }

  return rendered;
}

const SANDBOX_FORBIDDEN_WITH_SUBTREE = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'noscript',
  'template',
  'foreignobject',
]);

const SANDBOX_FORBIDDEN_VOID_OR_HEAD = new Set([
  'meta',
  'base',
  'link',
]);

const URL_ATTR_NAMES = new Set([
  'href',
  'src',
  'xlink:href',
  'action',
  'formaction',
  'poster',
  'background',
]);

function isUnsafeAnswerUrl(rawValue: string): boolean {
  let compact = '';
  for (let i = 0; i < rawValue.length; i += 1) {
    if (rawValue.charCodeAt(i) > 0x20) {
      compact += rawValue[i].toLowerCase();
    }
  }
  return (
    compact.startsWith('javascript:') ||
    compact.startsWith('vbscript:') ||
    compact.startsWith('data:text/html') ||
    compact.startsWith('data:application/xhtml')
  );
}

function sanitizeAnswerTree(root: Element): void {
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 8) {
      child.parentNode?.removeChild(child);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const tag = el.tagName.toLowerCase();
    if (SANDBOX_FORBIDDEN_WITH_SUBTREE.has(tag) || SANDBOX_FORBIDDEN_VOID_OR_HEAD.has(tag)) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (URL_ATTR_NAMES.has(name) && isUnsafeAnswerUrl(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
    sanitizeAnswerTree(el);
  }
}

/**
 * A7：对沙箱 iframe 内的 LLM HTML 回答做纵深净化，剔除 `<meta http-equiv="refresh">`、
 * `<base>`、`<script>`、`<iframe>`、`<object>`、`<embed>`、`<link>`、内联事件属性与
 * `javascript:`/`data:text/html` URL，同时保留排版 HTML、内联样式、KaTeX/MathML、SVG 与引用徽标。
 */
export function sanitizeHtmlAnswerFragment(rawHtml: string): string {
  if (!rawHtml || !rawHtml.trim()) {
    return '';
  }

  const parser = getSharedDomParser();
  if (parser) {
    const doc = parser.parseFromString(`<!doctype html><html><body>${rawHtml}</body></html>`, 'text/html');
    sanitizeAnswerTree(doc.body);
    return doc.body.innerHTML;
  }

  // 无 DOMParser 环境（如 Node 单测）下的保守静态净化回退
  return rawHtml
    .replace(/<(script|iframe|frame|frameset|object|embed|applet|noscript|template|foreignobject)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(meta|base|link|script|iframe|frame|frameset|object|embed|applet|template|foreignobject)\b[^>]*\/?>/gi, '')
    .replace(/\s+(?:on[a-z]+|srcdoc)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\s+(?:href|src|xlink:href|action|formaction|poster|background)\s*=\s*(?:"\s*(?:javascript|vbscript|data:\s*(?:text\/html|application\/xhtml))[^"]*"|'\s*(?:javascript|vbscript|data:\s*(?:text\/html|application\/xhtml))[^']*'|(?:\s*(?:javascript|vbscript|data:\s*(?:text\/html|application\/xhtml))[^\s>]*))/gi,
      '',
    );
}
