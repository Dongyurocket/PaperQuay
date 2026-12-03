import katex from 'katex';

import { createAcademicKatexOptions, preprocessLatexForKatex } from './katexConfig.ts';
import { normalizeRawLatexExpression } from './markdown.ts';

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

  return (mathElement.textContent ?? '').replace(/\s+/g, ' ').trim();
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
  if (!html.trim() || typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    return '';
  }

  const parser = new DOMParser();
  const documentNode = parser.parseFromString(html, 'text/html');

  for (const child of Array.from(documentNode.body.childNodes)) {
    sanitizeNode(child);
  }

  return documentNode.body.innerHTML;
}

const TABLE_TEXT_MATH_PATTERN =
  /(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$(?!\$)/g;

function isLikelyCurrencySpan(expression: string): boolean {
  // 例如 "$5 to $10" 中的 "5 to " 或 "$5.00 in Q1 and $10.00" 中的 "5.00 in Q1 and "：
  // 以数字起头、不含任何 LaTeX 命令或数学关系/脚本符，且后接英文词并留尾随空格
  if (/[\\_^=<>~{}[\]]/.test(expression)) {
    return false;
  }
  return /^\d[\d,.]*(?:\s*(?:k|m|b|bn|million|billion|thousand|usd|eur|gbp|cad|cny|rmb))?(?:\s+[A-Za-z–-][A-Za-z0-9,./–-]*)*\s+$/i.test(
    expression,
  );
}

function renderSingleTableMathExpression(expression: string, displayMode: boolean): string {
  const cleaned = preprocessLatexForKatex(normalizeRawLatexExpression(expression), { displayMode });
  if (!cleaned) {
    return '';
  }
  return katex.renderToString(
    cleaned,
    createAcademicKatexOptions({
      displayMode,
      throwOnError: false,
      trust: false,
    }),
  );
}

function transformTextNodeMath(textNode: Text, parser: DOMParser): void {
  const rawText = textNode.nodeValue ?? '';
  if (!rawText || (!rawText.includes('$') && !rawText.includes('\\(') && !rawText.includes('\\['))) {
    return;
  }

  const parent = textNode.parentNode;
  const ownerDocument = textNode.ownerDocument;
  if (!parent || !ownerDocument) {
    return;
  }

  TABLE_TEXT_MATH_PATTERN.lastIndex = 0;
  const matches = Array.from(rawText.matchAll(TABLE_TEXT_MATH_PATTERN));
  if (matches.length === 0) {
    return;
  }

  const fragment = ownerDocument.createDocumentFragment();
  let cursor = 0;
  let mutated = false;

  for (const match of matches) {
    const start = match.index ?? 0;
    const full = match[0];
    const displayExpr = match[1] ?? match[2];
    const inlineParenExpr = match[3];
    const inlineDollarExpr = match[4];

    if (inlineDollarExpr !== undefined && isLikelyCurrencySpan(inlineDollarExpr)) {
      continue;
    }

    const expression = displayExpr ?? inlineParenExpr ?? inlineDollarExpr ?? '';
    const displayMode = displayExpr !== undefined;
    if (!expression.trim()) {
      continue;
    }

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

    const parsedMath = parser.parseFromString(renderedHtml, 'text/html');
    for (const mathChild of Array.from(parsedMath.body.childNodes)) {
      fragment.appendChild(ownerDocument.importNode(mathChild, true));
    }

    cursor = start + full.length;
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
  if (!sanitizedHtml.trim() || typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    return sanitizedHtml;
  }

  if (!sanitizedHtml.includes('$') && !sanitizedHtml.includes('\\(') && !sanitizedHtml.includes('\\[')) {
    return sanitizedHtml;
  }

  const parser = new DOMParser();
  const documentNode = parser.parseFromString(sanitizedHtml, 'text/html');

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
    transformTextNodeMath(textNode, parser);
  }

  return documentNode.body.innerHTML;
}

/**
 * 严格遵循「先白名单 DOM 清洗 → 再仅对纯文本节点注入可信 KaTeX（trust: false）」顺序。
 */
export function sanitizeAndRenderMineruTableHtml(rawHtml: string): string {
  const sanitized = sanitizeMineruTableHtml(rawHtml);
  if (!sanitized) {
    return '';
  }
  return renderMathInSanitizedTableHtml(sanitized);
}
