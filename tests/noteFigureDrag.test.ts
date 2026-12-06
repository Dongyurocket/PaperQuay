import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { Fragment, Schema } from '@tiptap/pm/model';
import { imageInsertionPoint } from '../src/features/notes/editor/images.ts';
import { extractDroppedImages, PAPERQUAY_FIGURE_DRAG_MIME, writeFigureDragPayload } from '../src/features/notes/editor/figureDrag.ts';

function transfer(values: Record<string, string>, files: File[] = []) {
  return {
    getData: (type: string) => values[type] ?? '',
    setData: (type: string, value: string) => { values[type] = value; },
    files,
    items: [],
    effectAllowed: 'all',
  } as unknown as DataTransfer;
}

test('figure drag writes a compact structured payload and clean image HTML', () => {
  const dom = new JSDOM();
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  const data = transfer({});
  writeFigureDragPayload(data, { src: 'data:image/png;base64,AAAA', alt: 'Figure 1', paperId: 'paper-a', pageIndex: 2 });
  assert.deepEqual(JSON.parse(data.getData(PAPERQUAY_FIGURE_DRAG_MIME)), {
    src: 'data:image/png;base64,AAAA', alt: 'Figure 1', paperId: 'paper-a', pageIndex: 2,
  });
  assert.equal(data.getData('text/html'), '<img src="data:image/png;base64,AAAA" alt="Figure 1">');
  assert.equal(data.getData('text/plain'), 'Figure 1');
  dom.window.close();
});

test('figure extraction prefers the custom payload and rejects unsafe HTML image URLs', () => {
  const dom = new JSDOM();
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  const custom = transfer({
    [PAPERQUAY_FIGURE_DRAG_MIME]: JSON.stringify({ src: 'https://example.test/figure.png', alt: 'Preferred' }),
    'text/html': '<img src="javascript:alert(1)">',
  });
  assert.deepEqual(extractDroppedImages(custom), [{ src: 'https://example.test/figure.png', alt: 'Preferred' }]);
  assert.deepEqual(extractDroppedImages(transfer({ 'text/html': '<img src="javascript:alert(1)">' })), []);
  dom.window.close();
});

test('block image insertion snaps past a paragraph instead of splitting its text', () => {
  const schema = new Schema({ nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'text*', group: 'block' },
    codeBlock: { content: 'text*', group: 'block', code: true },
    image: { group: 'block', atom: true, attrs: { src: {} } },
    text: { group: 'inline' },
  } });
  const doc = schema.node('doc', null, [
    schema.node('paragraph', null, [schema.text('hello world')]),
    schema.node('codeBlock', null, [schema.text('const x = 1;')]),
  ]);
  const image = schema.node('image', { src: 'data:image/png;base64,AAAA' });
  const textPosition = 4;
  const codePosition = 17;
  const paragraphInsertion = imageInsertionPoint(doc, textPosition, Fragment.from(image));
  const codeInsertion = imageInsertionPoint(doc, codePosition, Fragment.from(image));

  assert.ok([0, 13].includes(paragraphInsertion));
  assert.ok([13, 28].includes(codeInsertion));
  assert.equal(doc.textContent, 'hello worldconst x = 1;');
});
