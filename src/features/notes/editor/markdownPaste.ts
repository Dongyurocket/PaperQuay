import type { Editor, JSONContent } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { MarkdownParseOptions } from '../../../shared/markdownToTiptap.cjs';
import { parseMarkdownToTiptap } from '../../../shared/markdownToTiptap.cjs';

export interface MarkdownPasteContext {
  anchors?: Array<{ id: string }>;
  papers?: Array<{ id: string; title?: string | null; doi?: string | null }>;
  notes?: Array<{ id: string; title?: string | null }>;
}

function toMarkdownParseOptions(context?: MarkdownPasteContext): MarkdownParseOptions | undefined {
  if (!context) return undefined;
  return {
    anchors: context.anchors,
    papers: context.papers?.map((paper) => ({
      id: paper.id,
      title: paper.title ?? undefined,
      doi: paper.doi ?? undefined,
    })),
    notes: context.notes?.map((note) => ({
      id: note.id,
      title: note.title ?? '',
    })),
  };
}

export interface MarkdownPasteHandlerOptions {
  getEditor?: () => Pick<Editor, 'isDestroyed' | 'commands'> | null;
  getContext?: () => MarkdownPasteContext | undefined;
  insertContent?: (nodes: JSONContent[], view: EditorView) => boolean;
}

type PasteHandler = (view: EditorView, event: ClipboardEvent, slice: Slice) => boolean | void;

type ViewWithInput = EditorView & {
  input?: {
    shiftKey?: boolean;
    lastKeyCode?: number;
  };
};

type ClipboardEventWithShift = ClipboardEvent & {
  shiftKey?: boolean;
};

const TABLE_DIVIDER_HINT_RE = /^\s*(?:>\s*)*(?:\|\s*:?-{3,}:?\s*\|\s*$|\|?\s*:?-{1,}:?\s*\|)/m;

function containsTableNode(nodes: JSONContent[] | undefined): boolean {
  if (!Array.isArray(nodes)) return false;
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'table') return true;
    if (containsTableNode(node.content)) return true;
  }
  return false;
}

export function isSelectionInCodeBlock(state: Pick<EditorState, 'selection'>): boolean {
  const { $from, $to } = state.selection;
  for (let depth = $from.depth; depth >= 0; depth -= 1) {
    const node = $from.node(depth);
    if (node.type.name === 'codeBlock' || node.type.spec.code) return true;
  }
  if ($to && $to !== $from) {
    for (let depth = $to.depth; depth >= 0; depth -= 1) {
      const node = $to.node(depth);
      if (node.type.name === 'codeBlock' || node.type.spec.code) return true;
    }
  }
  return false;
}

function isPlainTextPasteRequested(view: EditorView, event: ClipboardEvent): boolean {
  if ((event as ClipboardEventWithShift).shiftKey === true) return true;
  const input = (view as ViewWithInput).input;
  // ProseMirror marks Ctrl/Cmd+Shift+V via view.input.shiftKey while keeping Shift+Insert (keyCode 45) as normal paste.
  return Boolean(input?.shiftKey && input.lastKeyCode !== 45);
}

export function buildMarkdownTablePasteContent(
  text: string,
  options?: MarkdownPasteContext,
): JSONContent[] | null {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized.trim() || !normalized.includes('\n')) return null;
  if (!TABLE_DIVIDER_HINT_RE.test(normalized)) return null;

  const doc = parseMarkdownToTiptap(normalized, toMarkdownParseOptions(options));
  const content = Array.isArray(doc?.content) ? doc.content : [];
  if (!containsTableNode(content)) return null;
  return content;
}

export function isHighConfidenceMarkdownTable(text: string): boolean {
  return buildMarkdownTablePasteContent(text) !== null;
}

export function createMarkdownPasteHandler(options: MarkdownPasteHandlerOptions = {}) {
  return (view: EditorView, event: ClipboardEvent, _slice?: Slice): boolean => {
    const clipboardData = event.clipboardData;
    if (!clipboardData) return false;
    if (isPlainTextPasteRequested(view, event)) return false;

    const html = clipboardData.getData('text/html') || '';
    if (html.includes('data-pm-slice=')) return false;
    if (/<table\b/i.test(html)) return false;
    if (isSelectionInCodeBlock(view.state)) return false;

    const plainText = clipboardData.getData('text/plain') || '';
    const content = buildMarkdownTablePasteContent(plainText, options.getContext?.());
    if (!content || content.length === 0) return false;

    let inserted = false;
    try {
      if (options.insertContent) {
        inserted = options.insertContent(content, view);
      } else {
        const editor = options.getEditor?.();
        if (editor && !editor.isDestroyed) {
          inserted = editor.commands.insertContent(content);
        } else {
          const docNode = view.state.schema.nodeFromJSON({ type: 'doc', content });
          const tr = view.state.tr
            .replaceSelection(new Slice(docNode.content, 0, 0))
            .scrollIntoView()
            .setMeta('paste', true)
            .setMeta('uiEvent', 'paste');
          view.dispatch(tr);
          inserted = true;
        }
      }
    } catch {
      return false;
    }

    if (!inserted) return false;
    event.preventDefault();
    return true;
  };
}

export function composeEditorPasteProps<T extends { handlePaste?: PasteHandler }>(
  props: T,
  fallbackPasteHandler: (view: EditorView, event: ClipboardEvent, slice?: Slice) => boolean | void,
): Omit<T, 'handlePaste'> & {
  handlePaste: (view: EditorView, event: ClipboardEvent, slice?: Slice) => boolean;
} {
  const primaryHandlePaste = props.handlePaste;
  return {
    ...props,
    handlePaste(view: EditorView, event: ClipboardEvent, slice?: Slice) {
      if (primaryHandlePaste?.(view, event, slice as Slice)) return true;
      return Boolean(fallbackPasteHandler(view, event, slice));
    },
  };
}
