import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import katex from 'katex';
import { useId, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { createAcademicKatexMacros } from '../../../utils/katexConfig';

export interface MathTarget {
  node: Node;
  pos: number;
}

export function MathEditor({ target, editor, close }: { target: MathTarget; editor: Editor; close: () => void }) {
  const l = useLocaleText();
  const heading = useId();
  const [latex, setLatex] = useState(String(target.node.attrs.latex));
  const block = target.node.type.name === 'blockMath';
  let preview = '';
  try {
    preview = katex.renderToString(latex, {
      displayMode: block, trust: false, strict: 'ignore', macros: createAcademicKatexMacros(),
    });
  } catch {
    preview = '';
  }
  const apply = () => {
    if (editor.isDestroyed || !editor.state.doc.nodeAt(target.pos)?.eq(target.node)) return close();
    editor.view.dispatch(editor.state.tr.setNodeMarkup(target.pos, undefined, {
      ...target.node.attrs, latex: latex.trim(),
    }));
    close();
    editor.commands.focus();
  };
  return (
    <Dialog open onClose={close} labelledBy={heading} className="p-4">
      <h2 id={heading} className="mb-3 font-semibold">{l('编辑公式', 'Edit math')}</h2>
      <textarea aria-label="LaTeX" className="pq-input w-full font-mono" rows={block ? 5 : 2}
        value={latex} onChange={(event) => setLatex(event.target.value)} />
      {preview ? <div className="my-3 overflow-auto p-2" dangerouslySetInnerHTML={{ __html: preview }} />
        : <p role="status">{l('请检查 LaTeX 语法。', 'Check the LaTeX syntax.')}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="pq-button" onClick={close}>{l('取消', 'Cancel')}</button>
        <button type="button" className="pq-button-primary" disabled={!preview || !latex.trim()} onClick={apply}>
          {l('应用', 'Apply')}
        </button>
      </div>
    </Dialog>
  );
}
