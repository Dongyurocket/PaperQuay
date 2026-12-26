import type { Range } from '@tiptap/core';
import { mergeAttributes, Node, nodePasteRule } from '@tiptap/core';
import type { DOMOutputSpec } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { SuggestionOptions, Trigger } from '@tiptap/suggestion';
import { Suggestion } from '@tiptap/suggestion';
import { createSuggestionMenu, type NoteSuggestionItem } from './suggestionMenu';

export interface WikiLinkOptions {
  HTMLAttributes: Record<string, unknown>;
  resolveTitleById: (id: string) => string | undefined;
  items: (query: string) => NoteSuggestionItem[];
  onClick: (noteId: string, label: string, heading?: string) => void;
}

function findWikiLinkSuggestionMatch(config: Trigger) {
  const text = config.$position.nodeBefore?.isText && config.$position.nodeBefore.text;
  if (!text) return null;

  const textFrom = config.$position.pos - text.length;
  const match = Array.from(text.matchAll(/\[\[([^\]\n]{0,160})$/g)).pop();
  if (!match || match.index === undefined) return null;

  const from = textFrom + match.index;
  const to = config.$position.pos;

  if (from < config.$position.pos && to >= config.$position.pos) {
    return {
      range: { from, to },
      query: match[1] ?? '',
      text: match[0],
    };
  }

  return null;
}

function normalizeLookupValue(value: string) {
  return value.trim().toLocaleLowerCase();
}

function findExactWikiLinkItem(items: NoteSuggestionItem[], label: string) {
  const normalized = normalizeLookupValue(label);
  if (!normalized) return null;

  return (
    items.find((item) => normalizeLookupValue(item.label) === normalized) ??
    items.find((item) => normalizeLookupValue(item.id) === normalized) ??
    null
  );
}

function parseWikiLabel(raw: string) {
  const [destination, ...parts] = raw.split('|');
  const [target, ...sections] = destination.split('#');
  return {
    label: target.trim(),
    heading: sections.join('#').trim() || null,
    alias: parts.join('|').trim() || null,
  };
}

function wikiAttributes(raw: string, options: WikiLinkOptions) {
  const attrs = parseWikiLabel(raw);
  const item = findExactWikiLinkItem(options.items(attrs.label), attrs.label);
  return { ...attrs, label: item?.label || attrs.label, id: item?.id ?? null, noteId: item?.id ?? null };
}

function presentation(attrs: Record<string, string>, options: WikiLinkOptions) {
  const id = attrs.noteId || attrs.id;
  const parsed = parseWikiLabel(attrs.label || id || '');
  const label = options.resolveTitleById(id) || parsed.label;
  const heading = attrs.heading || parsed.heading || '';
  const alias = attrs.alias || parsed.alias;
  const destination = heading ? `${label}#${heading}` : label;
  return {
    label,
    heading,
    display: alias || (heading ? destination : `[[${label}]]`),
    raw: alias ? `${destination}|${alias}` : destination,
  };
}

export const WikiLink = Node.create<WikiLinkOptions>({
  name: 'wikiLink',
  priority: 101,
  group: 'inline',
  inline: true,
  selectable: false,
  atom: true,

  addOptions() {
    return {
      HTMLAttributes: {},
      resolveTitleById: () => undefined,
      items: () => [],
      onClick: () => undefined,
    };
  },

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-id'),
        renderHTML: (attributes) => attributes.id ? { 'data-id': attributes.id } : {},
      },
      noteId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-note-id'),
        renderHTML: (attributes) => attributes.noteId ? { 'data-note-id': attributes.noteId } : {},
      },
      alias: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-alias'),
        renderHTML: ({ alias }) => alias ? { 'data-alias': alias } : {},
      },
      heading: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-heading'),
        renderHTML: ({ heading }) => heading ? { 'data-heading': heading } : {},
      },
      label: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-label'),
        renderHTML: (attributes) => attributes.label ? { 'data-label': attributes.label } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: `span[data-type="${this.name}"]` }];
  },

  renderHTML({ node, HTMLAttributes }): DOMOutputSpec {
    const { label, display } = presentation(node.attrs, this.options);
    return [
      'span',
      mergeAttributes(
        { 'data-type': this.name, 'data-note-id': node.attrs.noteId || node.attrs.id, 'data-note-label': label },
        this.options.HTMLAttributes,
        HTMLAttributes,
      ),
      display,
    ];
  },

  renderText({ node }) {
    return `[[${presentation(node.attrs, this.options).raw}]]`;
  },

  addPasteRules() {
    return [nodePasteRule({
      type: this.type,
      find: /\[\[([^[\]\n]{1,160})\]\]/g,
      getAttributes: (match) => wikiAttributes(match[1], this.options),
    })];
  },

  addNodeView() {
    return ({ node, view }) => {
      const dom = document.createElement('span');
      const id = node.attrs.noteId || node.attrs.id;
      dom.className = String(this.options.HTMLAttributes.class || '');
      dom.dataset.type = this.name;
      if (id) dom.dataset.noteId = id;
      const refresh = () => {
        const { label, heading, display } = presentation(node.attrs, this.options);
        dom.dataset.noteLabel = label;
        dom.dataset.heading = heading;
        dom.textContent = display;
      };
      refresh();
      view.dom.addEventListener('noteTitlesChanged', refresh);
      return { dom, destroy: () => view.dom.removeEventListener('noteTitlesChanged', refresh) };
    };
  },

  addProseMirrorPlugins() {
    const suggestion: SuggestionOptions<NoteSuggestionItem, NoteSuggestionItem> = {
      editor: this.editor,
      char: '[[',
      pluginKey: new PluginKey('wikiLinkSuggestion'),
      allowSpaces: true,
      allowedPrefixes: null,
      findSuggestionMatch: findWikiLinkSuggestionMatch,
      items: ({ query }) => this.options.items(parseWikiLabel(query).label),
      command: ({ editor, range, props }) => {
        const raw = editor.state.doc.textBetween(range.from + 2, range.to);
        const { heading, alias } = parseWikiLabel(raw);
        editor
          .chain()
          .focus()
          .insertContentAt(range as Range, [
            {
              type: this.name,
              attrs: {
                id: props.id,
                noteId: props.id,
                label: props.label,
                heading,
                alias,
              },
            },
            { type: 'text', text: ' ' },
          ])
          .run();
      },
      render: createSuggestionMenu,
    };

    return [
      Suggestion(suggestion),
      new Plugin({
        key: new PluginKey('wikiLinkInputAndClick'),
        props: {
          handleTextInput: (view, from, to, text) => {
            if (!text.endsWith(']]') && text !== ']') return false;

            const $from = view.state.doc.resolve(from);
            if ($from.parent.type.spec.code || $from.marks().some((mark) => mark.type.spec.code)) return false;
            const textBefore = $from.nodeBefore?.isText ? $from.nodeBefore.text : '';
            const match = `${textBefore}${text}`.match(/\[\[([^\]\n]{1,160})\]\]$/);
            const label = match?.[1]?.trim();
            if (!match || !label) return false;

            const attrs = wikiAttributes(label, this.options);
            if (!attrs.label || match[0].length < text.length) return false;

            const replaceFrom = from - (match[0].length - text.length);
            this.editor
              .chain()
              .focus()
              .insertContentAt({ from: replaceFrom, to }, [
                {
                  type: this.name,
                  attrs,
                },
                { type: 'text', text: ' ' },
              ])
              .run();

            return true;
          },
          handleClick: (_view, _pos, event) => {
            const target = event.target as HTMLElement | null;
            const element = target?.closest?.('span[data-type="wikiLink"]') as HTMLElement | null;
            const noteId = element?.getAttribute('data-note-id') || element?.getAttribute('data-id');
            const label = element?.getAttribute('data-note-label') || element?.getAttribute('data-label') || '';

            if (!element || !label) return false;
            const resolved = noteId && this.options.resolveTitleById(noteId)
              ? noteId
              : wikiAttributes(label, this.options).noteId || noteId;
            if (!resolved) return false;
            this.options.onClick(resolved, label, element.dataset.heading);
            return true;
          },
        },
      }),
    ];
  },
});
