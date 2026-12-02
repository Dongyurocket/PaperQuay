import type { JSONContent } from '@tiptap/core';
import { parseMarkdownToTiptap } from '../../shared/markdownToTiptap.cjs';
import { paragraphNode } from './noteEditorUtils.ts';

/**
 * Converts Markdown (bold, italic, inline/display LaTeX, blockquotes, tables, lists, headings)
 * into Tiptap editor nodes via the shared parser without executing raw HTML.
 */
export function notePolishTextToNodes(text: string): JSONContent[] {
  const normalized = String(text ?? '').trim();
  if (!normalized) {
    return [paragraphNode('')];
  }

  const doc = parseMarkdownToTiptap(normalized) as JSONContent;
  const content = Array.isArray(doc?.content) ? doc.content : [];
  return content.length > 0 ? content : [paragraphNode(normalized)];
}
