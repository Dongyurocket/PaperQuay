import { Extension, type Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { confirmAction } from '../../../ui/confirmHost';
import { pickDocumentLocaleText as l } from '../../../i18n/documentLocale';

function cardCounts(doc: Node) {
  const counts = new Map<string, number>();
  doc.descendants((node) => {
    if (node.type.name !== 'noteAnchorBlock' && node.type.name !== 'noteAnchorLink') return;
    const id = node.attrs.anchorId;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  });
  return counts;
}

export function confirmAnchorRemoval() {
  return confirmAction({
    title: l('移除摘录定位？', 'Remove source location?'),
    description: l('这会移除所选摘录卡及其原文定位。', 'This removes the selected excerpt cards and their source locations.'),
    danger: true,
  });
}

export const anchorDeletionGuard = Extension.create({
  name: 'anchorDeletionGuard',
  addProseMirrorPlugins() {
    const editor = this.editor;
    let confirming = false;
    return [new Plugin({
      filterTransaction(tr, state) {
        if (!tr.docChanged || tr.getMeta('preventUpdate') || tr.getMeta('anchorRemovalConfirmed')) return true;
        const before = cardCounts(state.doc);
        if (!before.size) return true;
        const after = cardCounts(tr.doc);
        if (![...before].some(([id, count]) => (after.get(id) ?? 0) < count)) return true;
        if (!confirming) {
          confirming = true;
          void confirmAnchorRemoval().then((confirmed) => {
            confirming = false;
            if (confirmed && !editor.isDestroyed && editor.state.doc === state.doc) {
              editor.view.dispatch(tr.setMeta('anchorRemovalConfirmed', true));
            }
          });
        }
        return false;
      },
    })];
  },
});

export function removeAnchorCards(editor: Editor, id: string) {
  const tr = editor.state.tr;
  const ranges: Array<[number, number]> = [];
  tr.doc.descendants((node, pos) => {
    if (['noteAnchorBlock', 'noteAnchorLink'].includes(node.type.name) && node.attrs.anchorId === id) {
      ranges.push([pos, pos + node.nodeSize]);
    }
  });
  for (const [from, to] of ranges.reverse()) tr.delete(from, to);
  if (tr.docChanged) editor.view.dispatch(tr.setMeta('anchorRemovalConfirmed', true));
}
