import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { dropPoint } from '@tiptap/pm/transform';
import { Selection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { emitToast } from '../../../ui/toastBridge.ts';
import { extractDroppedImages, type NoteFigure } from './figureDrag.ts';
import { isImageFile, readFileAsDataUrl } from './imageFiles.ts';
import { optimizeNoteImage } from './imageOptimize.ts';

export { getImageFilesFromDataTransfer, isImageFile, readFileAsDataUrl } from './imageFiles.ts';

export function imageInsertionPoint(doc: ProseMirrorNode, position: number, content: Fragment) {
  const pos = Math.max(0, Math.min(position, doc.content.size));
  const resolved = doc.resolve(pos);
  return dropPoint(doc, pos, new Slice(content, 0, 0)) ?? (resolved.depth ? resolved.after(1) : doc.content.size);
}

export async function insertImagesIntoView(view: EditorView, inputs: (File | NoteFigure)[],
  position = view.state.selection.to, isCurrentSession?: () => boolean) {
  const noteId = view.dom.dataset.noteId;
  const alive = () => !view.isDestroyed && view.dom.isConnected && view.dom.dataset.noteId === noteId && (isCurrentSession?.() ?? true);
  try {
    const nodes = [];
    for (const input of inputs) {
      const attrs = 'src' in input ? input : { src: await readFileAsDataUrl(input), alt: input.name, title: input.name };
      if (!alive()) return;
      const src = await optimizeNoteImage(attrs.src);
      if (!alive()) return;
      nodes.push(view.state.schema.nodes.image.create({ ...attrs, src }));
    }
    if (!nodes.length) return;
    const fragment = Fragment.fromArray(nodes);
    const state = view.state;
    const at = imageInsertionPoint(state.doc, position, fragment);
    const tr = state.tr.insert(at, fragment);
    const end = at + fragment.size;
    if (end === tr.doc.content.size) tr.insert(end, state.schema.nodes.paragraph.create());
    tr.setSelection(Selection.near(tr.doc.resolve(end), 1));
    view.dispatch(tr.scrollIntoView());
  } catch (error) {
    if (alive()) emitToast({ tone: 'error', message: '插入图片失败 / Unable to insert image', description: String(error) });
  }
}

export function insertImageFilesIntoView(view: EditorView, files: File[], position?: number | null) {
  const images = files.filter(isImageFile);
  if (!view.state.schema.nodes.image || !images.length) return false;
  void insertImagesIntoView(view, images, position ?? view.state.selection.to);
  return true;
}

export function handleImageTransfer(view: EditorView, event: ClipboardEvent | DragEvent,
  data: DataTransfer | null, position: number, isCurrentSession?: () => boolean) {
  const inputs = extractDroppedImages(data);
  if (!inputs.length) return false;
  event.preventDefault();
  event.stopPropagation();
  void insertImagesIntoView(view, inputs, position, isCurrentSession);
  return true;
}

export function createImageEditorProps() {
  return {
    handlePaste(view: EditorView, event: ClipboardEvent) {
      // Preserve formatted selections copied from a ProseMirror document.
      if (event.clipboardData?.getData('text/html').includes('data-pm-slice=')) return false;
      return handleImageTransfer(view, event, event.clipboardData, view.state.selection.to);
    },
    handleDrop(view: EditorView, event: DragEvent, _slice: Slice, moved: boolean) {
      if (moved || view.dragging) return false;
      const position = view.posAtCoords({ left: event.clientX, top: event.clientY });
      return handleImageTransfer(view, event, event.dataTransfer, position?.pos ?? view.state.doc.content.size);
    },
  };
}
