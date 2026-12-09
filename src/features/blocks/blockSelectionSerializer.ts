import { htmlTableToMarkdown } from '../../utils/markdown.ts';
import { normalizeStructuredSelectionText } from '../../utils/text.ts';

const IGNORED = '[data-pq-selection-ignore="true"], button, [role="toolbar"]';
const DISPLAY_MATH = '[data-pq-math="display"], .katex-display';
const MATH = `${DISPLAY_MATH}, .katex`;
const INPUT = 'input, textarea, select';
const BLOCK = '[data-block-id], p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, tr, ul, ol, div, section';

export interface SerializedBlockSelection {
  text: string;
  blockIds: string[];
  hasFormula: boolean;
  hasTable: boolean;
  containsIgnoredControls: boolean;
}

function elementAt(node: Node): Element | null {
  return node.nodeType === 1 ? node as Element : node.parentElement;
}

function isEditableNode(node: Node): boolean {
  const element = elementAt(node);
  if (element?.closest(INPUT)) return true;
  // A non-editable note snapshot can live inside a contenteditable editor.
  const editable = element?.closest('[contenteditable]');
  return Boolean(editable && editable.getAttribute('contenteditable') !== 'false');
}

function formulaAt(node: Node, root?: HTMLElement | null): Element | null {
  const closest = elementAt(node)?.closest(MATH);
  if (!closest || (root && !root.contains(closest))) return null;
  let formula: Element = closest;
  // Prefer the outer display wrapper, which carries the original LaTeX.
  while (formula.parentElement) {
    const parent: Element | null = formula.parentElement.closest(MATH);
    if (!parent || (root && !root.contains(parent))) break;
    formula = parent;
  }
  return formula;
}

/** Clone and expand extraction boundaries without changing the live Selection. */
export function expandMathSelectionRange(range: Range, rootContainer?: HTMLElement | null): Range {
  const expanded = range.cloneRange();
  if (range.collapsed) return expanded;
  const startFormula = formulaAt(range.startContainer, rootContainer);
  const endFormula = formulaAt(range.endContainer, rootContainer);
  if (startFormula) expanded.setStartBefore(startFormula);
  if (endFormula) expanded.setEndAfter(endFormula);
  return expanded;
}

export function collectSelectedBlockIds(range: Range, container: HTMLElement): string[] {
  if (range.collapsed) return [];
  const elements = [
    ...(container.matches('[data-block-id]') ? [container] : []),
    ...container.querySelectorAll<HTMLElement>('[data-block-id]'),
  ];
  const ids = new Set<string>();
  for (const element of elements) {
    if (element.closest(IGNORED) || !range.intersectsNode(element)) continue;
    const id = element.getAttribute('data-block-id');
    if (id) ids.add(id);
  }
  return [...ids];
}

function readLatex(element: Element): string {
  return (
    element.getAttribute('data-pq-latex')
    ?? element.querySelector('annotation[encoding="application/x-tex"]')?.textContent
    ?? element.querySelector('.katex-mathml')?.textContent
    ?? element.textContent
    ?? ''
  ).trim();
}

function serializeNode(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  if (node.nodeType !== 1 && node.nodeType !== 11) return '';
  const element = node.nodeType === 1 ? node as Element : null;
  if (element?.matches(IGNORED)) return '';
  if (element?.tagName === 'BR') return '\n';
  const text = Array.from(node.childNodes, serializeNode).join('');
  if (!text) return '';
  if (element?.matches('li, tr')) return `\n${text}\n`;
  return element?.matches(BLOCK) ? `\n\n${text}\n\n` : text;
}

/** Mutates only a cloned fragment; works with any DOM Document, including jsdom. */
export function serializeBlockSelectionFragment(
  fragment: DocumentFragment,
): Omit<SerializedBlockSelection, 'blockIds'> {
  const containsIgnoredControls = Boolean(fragment.querySelector(IGNORED));
  fragment.querySelectorAll(IGNORED).forEach((element) => element.remove());
  const hasFormula = Boolean(fragment.querySelector(MATH));
  const hasTable = Boolean(fragment.querySelector('table'));
  const document = fragment.ownerDocument;

  for (const element of fragment.querySelectorAll(DISPLAY_MATH)) {
    if (!fragment.contains(element)) continue;
    element.replaceWith(document.createTextNode(`\n\n$$\n${readLatex(element)}\n$$\n\n`));
  }
  for (const element of fragment.querySelectorAll('.katex')) {
    if (!fragment.contains(element)) continue;
    element.replaceWith(document.createTextNode(`$${readLatex(element)}$`));
  }
  for (const table of fragment.querySelectorAll('table')) {
    if (!fragment.contains(table)) continue;
    table.replaceWith(document.createTextNode(`\n\n${htmlTableToMarkdown(table.outerHTML)}\n\n`));
  }
  return {
    text: normalizeStructuredSelectionText(serializeNode(fragment)),
    hasFormula,
    hasTable,
    containsIgnoredControls,
  };
}

export function serializeBlockSelectionRange(
  range: Range,
  rootContainer?: HTMLElement | null,
): SerializedBlockSelection {
  const empty: SerializedBlockSelection = {
    text: '', blockIds: [], hasFormula: false, hasTable: false, containsIgnoredControls: false,
  };
  if (range.collapsed || (rootContainer && (
    !rootContainer.contains(range.startContainer) || !rootContainer.contains(range.endContainer)
  ))) return empty;
  if (elementAt(range.commonAncestorContainer)?.closest(IGNORED)) {
    return { ...empty, containsIgnoredControls: true };
  }

  const expanded = expandMathSelectionRange(range, rootContainer);
  let fragment = expanded.cloneContents();
  // cloneContents omits the common ancestor. Restore a partial table's wrappers.
  let ancestor = elementAt(expanded.commonAncestorContainer);
  if (ancestor?.closest('table')) {
    while (ancestor) {
      const shell = ancestor.cloneNode(false) as Element;
      shell.append(fragment);
      fragment = fragment.ownerDocument.createDocumentFragment();
      fragment.append(shell);
      if (ancestor.tagName === 'TABLE') break;
      ancestor = ancestor.parentElement;
    }
  }
  const ancestorElement = elementAt(expanded.commonAncestorContainer);
  const container = rootContainer
    ?? ancestorElement?.closest<HTMLElement>('[data-block-viewer-content]')
    ?? ancestorElement?.closest<HTMLElement>('[data-block-id]')
    ?? ancestorElement as HTMLElement | null;
  return {
    ...serializeBlockSelectionFragment(fragment),
    blockIds: container ? collectSelectedBlockIds(expanded, container) : [],
  };
}

/** null means keep the browser's native copy behavior. */
export function buildMathAwareCopyText(
  selection: Selection | null,
  container: HTMLElement,
): string | null {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null;
  if ([range.startContainer, range.endContainer].some(isEditableNode)) {
    return null;
  }
  if (container.ownerDocument.activeElement?.matches(INPUT)) return null;
  const serialized = serializeBlockSelectionRange(range, container);
  return serialized.hasFormula || serialized.hasTable || serialized.containsIgnoredControls
    || serialized.blockIds.length > 1 ? serialized.text : null;
}

/** A structural event type keeps this shared handler independent of React. */
export function handleMathAwareCopy(event: {
  currentTarget: HTMLElement;
  target: EventTarget | null;
  clipboardData: Pick<DataTransfer, 'setData'>;
  defaultPrevented: boolean;
  preventDefault(): void;
}): void {
  if (event.defaultPrevented) return;
  const target = event.target as Node | null;
  if (target?.nodeType && elementAt(target)?.closest(INPUT)) return;
  const container = event.currentTarget;
  const text = buildMathAwareCopyText(container.ownerDocument.getSelection(), container);
  if (text === null) return;
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
}
