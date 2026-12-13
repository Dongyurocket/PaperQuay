import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { JSONContent } from '@tiptap/core';
import {
  buildMarkdownTablePasteContent,
  composeEditorPasteProps,
  createMarkdownPasteHandler,
  isHighConfidenceMarkdownTable,
  isSelectionInCodeBlock,
} from '../src/features/notes/editor/markdownPaste.ts';

const require = createRequire(import.meta.url);
const { parseMarkdownToTiptap, splitTableCells } = require('../src/shared/markdownToTiptap.cjs');

function createClipboardEvent(
  values: Record<string, string>,
  extra: { shiftKey?: boolean } = {},
) {
  let prevented = false;
  const event = {
    clipboardData: {
      getData: (type: string) => values[type] ?? '',
    },
    preventDefault: () => {
      prevented = true;
    },
    ...extra,
  } as unknown as ClipboardEvent;
  return { event, wasPrevented: () => prevented };
}

function createTestTableSchema() {
  return new Schema({
    nodes: {
      doc: { content: 'block+' },
      paragraph: { content: 'inline*', group: 'block' },
      codeBlock: { content: 'text*', group: 'block', code: true },
      table: { content: 'tableRow+', group: 'block' },
      tableRow: { content: '(tableCell | tableHeader)+' },
      tableHeader: { content: 'block+' },
      tableCell: { content: 'block+' },
      hardBreak: { inline: true, group: 'inline', selectable: false },
      text: { group: 'inline' },
    },
    marks: {
      bold: {},
      italic: {},
      code: {},
    },
  });
}

function createMockView(
  state: EditorState,
  input?: { shiftKey?: boolean; lastKeyCode?: number },
) {
  let currentState = state;
  let dispatchCount = 0;
  const view = {
    get state() {
      return currentState;
    },
    input,
    dispatch(tr: any) {
      dispatchCount += 1;
      currentState = currentState.apply(tr);
    },
  } as unknown as EditorView;
  return {
    view,
    getState: () => currentState,
    getDispatchCount: () => dispatchCount,
  };
}

test('splitTableCells skips escaped pipes, inline code spans, and inline math while splitting real pipes', () => {
  assert.deepEqual(splitTableCells('| a \\| b | `c | d` | $|x| + |y|$ | \\(|z| + 1\\) |'), [
    'a | b',
    '`c | d`',
    '$|x| + |y|$',
    '\\(|z| + 1\\)',
  ]);
  assert.deepEqual(splitTableCells('| a | trailing \\|'), ['a', 'trailing |']);
  assert.deepEqual(splitTableCells('| a \\\\| b |'), ['a \\\\', 'b']);
  assert.deepEqual(splitTableCells('| ``x | `y` | z`` | $\\|v\\|_2$ |'), [
    '``x | `y` | z``',
    '$\\|v\\|_2$',
  ]);
  // Currency amounts in adjacent columns must not swallow the column separator.
  assert.deepEqual(splitTableCells('| Item | $100 | $200 |'), ['Item', '$100', '$200']);
  // Lines without top-level unescaped pipes are not table rows.
  assert.equal(splitTableCells('Use `a | b` in shell'), null);
  assert.equal(splitTableCells('Norm $|x|$ is positive'), null);
  assert.equal(splitTableCells('literal \\| pipe only'), null);
});

test('parseMarkdownToTiptap merges multi-line table cells with hard line breaks into hardBreak nodes', () => {
  const md = [
    '| Method | Description | Score |',
    '| --- | --- | --- |',
    '| Baseline | First line of description',
    'second line of description | 81.2% |',
    '| Proposed | Line A',
    'Line B',
    'Line C | 89.6% |',
  ].join('\n');

  const doc = parseMarkdownToTiptap(md);
  assert.deepEqual(doc.content.map((node: any) => node.type), ['table']);
  const table = doc.content[0];
  assert.equal(table.content.length, 3);

  const baselineDesc = table.content[1].content[1].content[0].content;
  assert.deepEqual(baselineDesc, [
    { type: 'text', text: 'First line of description' },
    { type: 'hardBreak' },
    { type: 'text', text: 'second line of description' },
  ]);

  const proposedDesc = table.content[2].content[1].content[0].content;
  assert.deepEqual(proposedDesc, [
    { type: 'text', text: 'Line A' },
    { type: 'hardBreak' },
    { type: 'text', text: 'Line B' },
    { type: 'hardBreak' },
    { type: 'text', text: 'Line C' },
  ]);
  assert.equal(table.content[2].content[2].content[0].content[0].text, '89.6%');
});

test('parseMarkdownToTiptap merges hard line breaks inside the last column of a bordered table without swallowing prose', () => {
  const md = [
    '| Model | Notes |',
    '| :--- | ---: |',
    '| M1 | First note line',
    'second note line |',
    '| M2 | Missing trailing pipe',
    'Normal paragraph after table.',
  ].join('\n');

  const doc = parseMarkdownToTiptap(md);
  assert.deepEqual(doc.content.map((node: any) => node.type), ['table', 'paragraph']);

  const table = doc.content[0];
  assert.equal(table.content.length, 3);
  assert.deepEqual(table.content[1].content[1].content[0].content, [
    { type: 'text', text: 'First note line' },
    { type: 'hardBreak' },
    { type: 'text', text: 'second note line' },
  ]);
  assert.deepEqual(table.content[2].content[1].content[0].content, [
    { type: 'text', text: 'Missing trailing pipe' },
  ]);
  assert.equal(doc.content[1].content[0].text, 'Normal paragraph after table.');
});

test('parseMarkdownToTiptap converts <br>, <br/>, <br /> inside cells to hardBreak and leaves code spans intact', () => {
  const md = [
    '| Case | Rendered |',
    '| --- | --- |',
    '| Variants | A<br>B<br/>C<br />D<BR/>E |',
    '| Code | Keep `<br>` literal<br/>next line |',
  ].join('\n');

  const doc = parseMarkdownToTiptap(md);
  const table = doc.content[0];
  const variants = table.content[1].content[1].content[0].content;
  assert.deepEqual(
    variants.map((node: any) => (node.type === 'hardBreak' ? '<BR>' : node.text)),
    ['A', '<BR>', 'B', '<BR>', 'C', '<BR>', 'D', '<BR>', 'E'],
  );

  const codeCell = table.content[2].content[1].content[0].content;
  assert.deepEqual(codeCell, [
    { type: 'text', text: 'Keep ' },
    { type: 'text', text: '<br>', marks: [{ type: 'code' }] },
    { type: 'text', text: ' literal' },
    { type: 'hardBreak' },
    { type: 'text', text: 'next line' },
  ]);
});

test('parseMarkdownToTiptap preserves escaped pipes, inline code, math, bold, wiki links, and anchors inside cells', () => {
  const md = [
    '| Field | Content |',
    '| --- | --- |',
    '| Syntax | a \\| b, `x | y`, $|x| + |y|$, \\(|u|\\) |',
    '| Links | **Bold**<br/>[[Rotor Acoustics]] & [P4](paperquay://anchor/anc-1) |',
  ].join('\n');

  const doc = parseMarkdownToTiptap(md, {
    notes: [{ id: 'note-rotor', title: 'Rotor Acoustics' }],
    anchors: [{ id: 'anc-1' }],
  });
  const table = doc.content[0];
  assert.equal(table.content.length, 3);

  const syntaxContent = table.content[1].content[1].content[0].content;
  assert.ok(syntaxContent.some((n: any) => n.type === 'text' && n.text.includes('a | b')));
  assert.ok(syntaxContent.some((n: any) => n.type === 'text' && n.text === 'x | y' && n.marks?.[0]?.type === 'code'));
  assert.ok(syntaxContent.some((n: any) => n.type === 'inlineMath' && n.attrs?.latex === '|x| + |y|'));
  assert.ok(syntaxContent.some((n: any) => n.type === 'inlineMath' && n.attrs?.latex === '|u|'));

  const linksContent = table.content[2].content[1].content[0].content;
  assert.deepEqual(linksContent, [
    { type: 'text', text: 'Bold', marks: [{ type: 'bold' }] },
    { type: 'hardBreak' },
    { type: 'wikiLink', attrs: { noteId: 'note-rotor', id: 'note-rotor', label: 'Rotor Acoustics' } },
    { type: 'text', text: ' & ' },
    { type: 'noteAnchorLink', attrs: { anchorId: 'anc-1', label: 'P4' } },
  ]);
});

test('parseMarkdownToTiptap pads short rows without empty paragraph content arrays and merges overflow columns', () => {
  const md = [
    '| A | B | C |',
    '| --- | --- | --- |',
    '| only-a |',
    '| a1 | b1 | c1 | d1 | e1 |',
    '| | b2 | |',
  ].join('\n');

  const doc = parseMarkdownToTiptap(md);
  assert.deepEqual(doc.content.map((node: any) => node.type), ['table']);
  const rows = doc.content[0].content;
  assert.equal(rows.length, 4);

  // Short closed row padded to 3 cells with valid empty paragraphs (no content: []).
  assert.equal(rows[1].content.length, 3);
  assert.deepEqual(rows[1].content[1], { type: 'tableCell', content: [{ type: 'paragraph' }] });
  assert.deepEqual(rows[1].content[2], { type: 'tableCell', content: [{ type: 'paragraph' }] });
  assert.equal('content' in rows[1].content[1].content[0], false);

  // Overflow row safely merges extra columns into the last cell joined with ' | '.
  assert.equal(rows[2].content.length, 3);
  assert.equal(rows[2].content[2].content[0].content[0].text, 'c1 | d1 | e1');

  // Empty cells omit content array on paragraph.
  assert.deepEqual(rows[3].content[0], { type: 'tableCell', content: [{ type: 'paragraph' }] });
  assert.deepEqual(rows[3].content[2], { type: 'tableCell', content: [{ type: 'paragraph' }] });
});

test('parseMarkdownToTiptap enforces max 12 continuation lines and stops at block boundaries', () => {
  const continuations = Array.from({ length: 15 }, (_, idx) => `cont-${idx + 1}`);
  const md = [
    '| A | B | C |',
    '| --- | --- | --- |',
    '| a1 | start',
    ...continuations,
  ].join('\n');

  const doc = parseMarkdownToTiptap(md);
  assert.deepEqual(doc.content.map((node: any) => node.type), ['table', 'paragraph']);

  const row1CellB = doc.content[0].content[1].content[1].content[0].content;
  const textParts = row1CellB.filter((n: any) => n.type === 'text').map((n: any) => n.text);
  assert.equal(textParts[0], 'start');
  assert.equal(textParts[textParts.length - 1], 'cont-12');
  assert.equal(textParts.length, 13);

  const trailingText = doc.content[1].content[0].text;
  assert.match(trailingText, /cont-13/);
  assert.match(trailingText, /cont-15/);

  // Block boundary stops folding immediately.
  const stoppedMd = [
    '| A | B | C |',
    '| --- | --- | --- |',
    '| a1 | incomplete',
    '## Next Heading',
  ].join('\n');
  const stoppedDoc = parseMarkdownToTiptap(stoppedMd);
  assert.deepEqual(stoppedDoc.content.map((node: any) => node.type), ['table', 'heading']);
});

test('isHighConfidenceMarkdownTable and buildMarkdownTablePasteContent distinguish tables from non-tables', () => {
  assert.equal(isHighConfidenceMarkdownTable('| A | B |\n| --- | --- |\n| 1 | 2 |'), true);
  assert.equal(isHighConfidenceMarkdownTable('| A | B |\n| :--- | ---: |'), true);
  assert.equal(isHighConfidenceMarkdownTable('| Single |\n| --- |\n| value |'), true);
  assert.equal(isHighConfidenceMarkdownTable('A | B\n--- | ---\n1 | 2'), true);
  assert.equal(isHighConfidenceMarkdownTable('### Summary\n\n| A | B |\n| --- | --- |\n| 1 | line 1\nline 2 |'), true);

  assert.equal(isHighConfidenceMarkdownTable('Plain paragraph\nSecond line'), false);
  assert.equal(isHighConfidenceMarkdownTable('| A | B |'), false);
  assert.equal(isHighConfidenceMarkdownTable('cat foo | grep bar\n---'), false);
  assert.equal(isHighConfidenceMarkdownTable('| Single |\n| - |\n| value |'), false);
  assert.equal(isHighConfidenceMarkdownTable('A | B\n- | -\n1 | 2'), false);
  assert.equal(isHighConfidenceMarkdownTable('| A | B | C |\n| --- | --- |\n| 1 | 2 | 3 |'), false);
  assert.equal(
    isHighConfidenceMarkdownTable('```markdown\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```'),
    false,
  );

  const built = buildMarkdownTablePasteContent(
    '| Note | Ref |\n| --- | --- |\n| [[Target]] | [P1](paperquay://anchor/a1) |',
    {
      notes: [{ id: 'n1', title: 'Target' }],
      anchors: [{ id: 'a1' }],
    },
  );
  assert.ok(built && built.length === 1 && built[0].type === 'table');
  assert.equal(buildMarkdownTablePasteContent('not a table'), null);
});

test('createMarkdownPasteHandler intercepts plain Markdown tables and enforces all non-interference guards', () => {
  const schema = createTestTableSchema();
  const paragraphDoc = schema.node('doc', null, [
    schema.node('paragraph', null, [schema.text('before')]),
  ]);
  const codeDoc = schema.node('doc', null, [
    schema.node('codeBlock', null, [schema.text('const x = 1;')]),
  ]);
  const tableMarkdown = '| Method | Notes |\n| --- | --- |\n| A | line 1\nline 2 |';

  // 1. Plain-text Markdown table paste succeeds via insertContent callback.
  let inserted: JSONContent[] | null = null;
  const handler = createMarkdownPasteHandler({
    insertContent: (nodes) => {
      inserted = nodes;
      return true;
    },
  });

  const normalState = EditorState.create({
    schema,
    doc: paragraphDoc,
    selection: TextSelection.create(paragraphDoc, 7),
  });
  const normalView = createMockView(normalState);
  const plainPaste = createClipboardEvent({ 'text/plain': tableMarkdown });
  assert.equal(handler(normalView.view, plainPaste.event), true);
  assert.equal(plainPaste.wasPrevented(), true);
  assert.ok(inserted && inserted[0].type === 'table');

  // 2. Non-table HTML wrapper with plain-text Markdown table still intercepts.
  inserted = null;
  const wrappedPaste = createClipboardEvent({
    'text/plain': tableMarkdown,
    'text/html': '<div>| Method | Notes |</div>',
  });
  assert.equal(handler(normalView.view, wrappedPaste.event), true);
  assert.equal(wrappedPaste.wasPrevented(), true);
  assert.ok(inserted && inserted[0].type === 'table');

  // 3. Internal ProseMirror slice (data-pm-slice=) is skipped.
  inserted = null;
  const pmSlicePaste = createClipboardEvent({
    'text/plain': tableMarkdown,
    'text/html': '<p data-pm-slice="1 1 []">| Method | Notes |</p>',
  });
  assert.equal(handler(normalView.view, pmSlicePaste.event), false);
  assert.equal(pmSlicePaste.wasPrevented(), false);
  assert.equal(inserted, null);

  // 4. Rich HTML <table> (case-insensitive) is skipped.
  for (const html of ['<table><tr><td>A</td></tr></table>', '<TABLE border="1"><tr><td>A</td></tr></TABLE>']) {
    inserted = null;
    const htmlTablePaste = createClipboardEvent({
      'text/plain': tableMarkdown,
      'text/html': html,
    });
    assert.equal(handler(normalView.view, htmlTablePaste.event), false);
    assert.equal(htmlTablePaste.wasPrevented(), false);
    assert.equal(inserted, null);
  }

  // 5. Cursor inside codeBlock is skipped.
  const codeState = EditorState.create({
    schema,
    doc: codeDoc,
    selection: TextSelection.create(codeDoc, 5),
  });
  assert.equal(isSelectionInCodeBlock(codeState), true);
  const codeView = createMockView(codeState);
  const codePaste = createClipboardEvent({ 'text/plain': tableMarkdown });
  assert.equal(handler(codeView.view, codePaste.event), false);
  assert.equal(codePaste.wasPrevented(), false);

  // 6. Plain-text paste bypass (Ctrl/Cmd+Shift+V) is skipped; Shift+Insert (keyCode 45) still intercepts.
  const shiftView = createMockView(normalState, { shiftKey: true, lastKeyCode: 86 });
  const shiftPaste = createClipboardEvent({ 'text/plain': tableMarkdown });
  assert.equal(handler(shiftView.view, shiftPaste.event), false);
  assert.equal(shiftPaste.wasPrevented(), false);

  const eventShiftPaste = createClipboardEvent({ 'text/plain': tableMarkdown }, { shiftKey: true });
  assert.equal(handler(normalView.view, eventShiftPaste.event), false);
  assert.equal(eventShiftPaste.wasPrevented(), false);

  const shiftInsertView = createMockView(normalState, { shiftKey: true, lastKeyCode: 45 });
  const shiftInsertPaste = createClipboardEvent({ 'text/plain': tableMarkdown });
  assert.equal(handler(shiftInsertView.view, shiftInsertPaste.event), true);
  assert.equal(shiftInsertPaste.wasPrevented(), true);

  // 7. Non-table plain text is skipped.
  const prosePaste = createClipboardEvent({ 'text/plain': 'Just ordinary text.\nLine two.' });
  assert.equal(handler(normalView.view, prosePaste.event), false);
  assert.equal(prosePaste.wasPrevented(), false);
});

test('createMarkdownPasteHandler ProseMirror fallback transaction inserts a real table node with hardBreak', () => {
  const schema = createTestTableSchema();
  const doc = schema.node('doc', null, [schema.node('paragraph')]);
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 1) });
  const mock = createMockView(state);
  const handler = createMarkdownPasteHandler();
  const paste = createClipboardEvent({
    'text/plain': '| Col 1 | Col 2 |\n| --- | --- |\n| **Val** | Line 1\nLine 2 |',
  });

  assert.equal(handler(mock.view, paste.event), true);
  assert.equal(paste.wasPrevented(), true);
  assert.equal(mock.getDispatchCount(), 1);

  const json = mock.getState().doc.toJSON();
  const tableNode = json.content.find((node: any) => node.type === 'table');
  assert.ok(tableNode, 'inserted doc should contain a table node');
  assert.equal(tableNode.content.length, 2);
  assert.ok(
    tableNode.content[1].content[1].content[0].content.some((node: any) => node.type === 'hardBreak'),
    'multi-line cell should contain hardBreak node',
  );
});

test('composeEditorPasteProps runs image paste first and falls back to markdown paste', () => {
  const schema = createTestTableSchema();
  const doc = schema.node('doc', null, [schema.node('paragraph')]);
  const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 1) });
  const mock = createMockView(state);
  const order: string[] = [];

  const composedHandled = composeEditorPasteProps(
    {
      handleDrop: () => false,
      handlePaste: () => {
        order.push('image');
        return true;
      },
    },
    () => {
      order.push('markdown');
      return true;
    },
  );
  const pasteA = createClipboardEvent({ 'text/plain': '| A | B |\n| --- | --- |\n| 1 | 2 |' });
  assert.equal(composedHandled.handlePaste(mock.view, pasteA.event), true);
  assert.deepEqual(order, ['image']);
  assert.equal(typeof composedHandled.handleDrop, 'function');

  order.length = 0;
  const composedFallback = composeEditorPasteProps(
    {
      handlePaste: () => {
        order.push('image');
        return false;
      },
    },
    () => {
      order.push('markdown');
      return true;
    },
  );
  assert.equal(composedFallback.handlePaste(mock.view, pasteA.event), true);
  assert.deepEqual(order, ['image', 'markdown']);
});

test('NoteEditor and toolbar wire markdown table paste cleanly without overwriting image paste', () => {
  const noteEditorSrc = readFileSync(path.join(process.cwd(), 'src/features/notes/NoteEditor.tsx'), 'utf8');
  const toolbarSrc = readFileSync(path.join(process.cwd(), 'src/features/notes/editor/toolbar.tsx'), 'utf8');

  assert.match(noteEditorSrc, /composeEditorPasteProps\(\s*createImageEditorProps\(\)/);
  assert.match(noteEditorSrc, /createMarkdownPasteHandler\(/);
  assert.match(toolbarSrc, /buildMarkdownTablePasteContent\(/);
  assert.match(toolbarSrc, /editor\.isActive\('codeBlock'\)/);
});
