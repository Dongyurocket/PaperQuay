import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

import {
  buildPendingNoteAnchorInsert,
  buildNoteAnchorJumpDetail,
  buildNoteAnchorPdfHighlightTarget,
  buildNotePdfHighlightTarget,
  buildReaderNotesEditorSourceId,
  buildSelectedExcerptNoteCreateRequest,
  isNoteEventRecord,
  resolveNoteAnchorJumpTarget,
  resolveAgentCitationJumpTarget,
  resolveReaderNoteAnchorTarget,
  resolveNotePdfLocation,
  resolveNoteAnchorWorkspaceId,
  sortReaderNotes,
} from '../src/features/reader/documentReaderNotes.ts';
import type { Note, NoteAnchor } from '../src/types/notes.ts';
import type { SelectedExcerpt } from '../src/types/reader.ts';
import { createNoteAnchorFromSelection, noteAnchorBlockFromAnchor } from '../src/features/notes/noteUtils.ts';
import { normalizeAnchorPageLabel } from '../src/features/notes/noteEditorUtils.ts';
import { collectText, noteContentToTiptap } from '../src/features/notes/notesTiptap.ts';

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: overrides.id ?? 'note-1',
    paperId: overrides.paperId ?? 'paper-1',
    type: overrides.type ?? 'standalone',
    pageKind: overrides.pageKind ?? null,
    title: overrides.title ?? 'Reader Note',
    content: overrides.content ?? '',
    aiChatMessageIds: overrides.aiChatMessageIds ?? [],
    anchors: overrides.anchors ?? [],
    tags: overrides.tags ?? [],
    color: overrides.color ?? '#fef3c7',
    createdAt: overrides.createdAt ?? 1,
    updatedAt: overrides.updatedAt ?? 1,
    linkedNoteIds: overrides.linkedNoteIds ?? [],
    linkedPaperIds: overrides.linkedPaperIds ?? [],
    ...overrides,
  };
}

function anchor(overrides: Partial<NoteAnchor> = {}): NoteAnchor {
  return {
    id: overrides.id ?? 'anchor-1',
    label: overrides.label ?? 'P3',
    excerpt: overrides.excerpt ?? 'quoted text',
    createdAt: overrides.createdAt ?? 1,
    ...overrides,
  };
}

test('multi-block anchors retain full provenance and jump to the first block', () => {
  const excerpt: SelectedExcerpt = {
    text: 'Context\n\n$$\nx=1\n$$\n\nExplanation\n\nTable',
    source: 'blocks', createdAt: 1,
    blockId: 'stale-clicked-last',
    blockIds: ['a', 'b', 'c', 'd'],
    pageRange: { startPage: 3, endPage: 4 },
    pdfLocation: { pageNumber: 3, bbox: [10, 20, 30, 40] },
  };
  const result = createNoteAnchorFromSelection(excerpt, 'paper-1', 'Source');
  assert.equal(result.blockId, 'a');
  assert.deepEqual(result.blockIds, ['a', 'b', 'c', 'd']);
  assert.equal(result.pageIndex, 2);
  assert.equal(result.pageEndIndex, 3);
  assert.equal(result.label, 'P3–P4 · 4块');
  const node = noteAnchorBlockFromAnchor(result);
  assert.equal(node.attrs?.label, 'P3–P4 · 4块');
  assert.deepEqual(node.attrs?.blockIds, ['a', 'b', 'c', 'd']);
  assert.equal(node.attrs?.pageEndIndex, 3);
  assert.match(collectText({ type: 'doc', content: [node] }), /P3–P4 · 4块/);
  const detail = buildNoteAnchorJumpDetail(note(), result);
  const target = resolveNoteAnchorJumpTarget(detail, [
    { blockId: 'd', pageIndex: 3 }, { blockId: 'a', pageIndex: 2 },
  ]);
  assert.equal(target.block?.blockId, 'a');
  assert.equal(target.pageIndex, 2);
  assert.equal(buildNoteAnchorPdfHighlightTarget(detail)?.pageIndex, 2);
});

test('same-page multi-block labels and both normalizers keep range and block count', () => {
  const result = createNoteAnchorFromSelection({
    text: 'three blocks', source: 'blocks', createdAt: 1,
    blockIds: ['a', 'b', 'c'], pageRange: { startPage: 3, endPage: 3 },
  });
  assert.equal(result.label, 'P3 · 3块');
  assert.equal(result.pageIndex, 2);
  assert.equal(result.pageEndIndex, 2);
  for (const label of ['P3–P4 · 4块', 'P3 · 3块', 'P3–P4', 'P3']) {
    assert.equal(normalizeAnchorPageLabel(label), label);
    assert.match(collectText({ type: 'noteAnchorBlock', attrs: { label } }), new RegExp(label));
  }
  assert.equal(normalizeAnchorPageLabel(' PDF P 3 - P 4 · 4 块 '), 'P3–P4 · 4块');
});

test('legacy single-block anchors retain P3 with optional multi-block fields absent', () => {
  const result = createNoteAnchorFromSelection({
    text: 'legacy', source: 'pdf', blockId: 'single', createdAt: 1,
    pdfLocation: { pageNumber: 3 },
  });
  assert.equal(result.label, 'P3');
  assert.equal(result.pageIndex, 2);
  assert.equal(result.blockId, 'single');
  assert.equal(result.blockIds, undefined);
  assert.equal(result.pageEndIndex, undefined);
  assert.equal(noteAnchorBlockFromAnchor(result).attrs?.label, 'P3');
});

test('legacy anchor upgrade preserves aggregate labels, block IDs and last page', () => {
  const sourceAnchor = anchor({
    blockId: 'a', blockIds: ['a', 'b'], pageIndex: 2, pageEndIndex: 3,
    label: 'P3–P4 · 2块',
  });
  const content = noteContentToTiptap(note({
    anchors: [sourceAnchor],
    contentJson: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'noteAnchorLink', attrs: { anchorId: sourceAnchor.id, label: 'P3' } }] },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'original' }] }] },
    ] },
  }));
  const upgraded = content.content?.find((node) => node.type === 'noteAnchorBlock');
  assert.equal(upgraded?.attrs?.label, 'P3–P4 · 2块');
  assert.deepEqual(upgraded?.attrs?.blockIds, ['a', 'b']);
  assert.equal(upgraded?.attrs?.pageEndIndex, 3);
});

test('QA override inserts complete structured Markdown and page range, opens chat and leaves prior selection intact', () => {
  const url = new URL('../src/features/reader/hooks/useReaderAnnotations.ts', import.meta.url);
  const source = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true);
  const hook = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'useReaderAnnotations');
  assert.ok(hook);
  const code = ts.transpileModule(
    hook.getText(source).replace(/^export /, '') + '\nreturn useReaderAnnotations;',
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText;
  const getHandlers = new Function('useCallback', 'useEffect', code)(
    (callback: unknown) => callback,
    () => {},
  );
  let qaInput = 'Existing question';
  let activePanel = 'notes';
  let focusCount = 0;
  const previous: SelectedExcerpt = { text: 'Previous text selection', source: 'pdf', createdAt: 1 };
  const state = {
    selectedExcerpt: previous,
    assistantDetached: true,
    settings: { enableSelectionTranslation: false },
    lRef: { current: (zh: string) => zh },
    setQaInput: (update: (current: string) => string) => { qaInput = update(qaInput); },
    setAssistantActivePanel: (panel: string) => { activePanel = panel; },
    bumpChatFocusSignal: () => { focusCount += 1; },
    setStatusMessage() {},
  };
  const handlers = getHandlers(state, { blockById: new Map() }, {});
  const text = 'Structured paragraph. '.repeat(130) + '\n\n$$\n\\theta = \\frac{x}{y}\n$$\n\n| x |\n| --- |\n| 2 |';
  handlers.handleAppendSelectedExcerptToQa({
    text, source: 'blocks', createdAt: 2, blockId: 'a', blockIds: ['a', 'b'],
    pageRange: { startPage: 3, endPage: 4 },
  });
  assert.match(qaInput, /^Existing question\n\n/);
  assert.match(qaInput, /第 3–4 页/);
  assert.match(qaInput, /a, b/);
  assert.ok(qaInput.includes(text));
  assert.equal(activePanel, 'chat');
  assert.equal(focusCount, 1);
  assert.equal(state.selectedExcerpt, previous);
  handlers.handleAppendSelectedExcerptToQa();
  assert.match(qaInput, /Previous text selection/);
});

test('buildReaderNotesEditorSourceId namespaces source ids by tab', () => {
  assert.equal(
    buildReaderNotesEditorSourceId('tab-1'),
    'paperquay:reader-notes-sidebar:tab-1',
  );
});

test('resolveNoteAnchorWorkspaceId preserves workspace ids and wraps library ids', () => {
  assert.equal(resolveNoteAnchorWorkspaceId(note({ paperId: 'paper-1' })), 'native-library:paper-1');
  assert.equal(resolveNoteAnchorWorkspaceId(note({ paperId: 'standalone:abc' })), 'standalone:abc');
  assert.equal(
    resolveNoteAnchorWorkspaceId(note({ paperId: 'paper-1' }), anchor({ paperId: 'paper-2' })),
    'native-library:paper-2',
  );
});

test('buildNoteAnchorJumpDetail carries note and anchor targeting fields', () => {
  const targetNote = note({ id: 'n1', paperId: 'paper-1', title: 'Title' });
  const targetAnchor = anchor({
    id: 'a1',
    paperId: 'paper-2',
    label: 'P8',
    blockId: 'block-8',
    pageIndex: 7,
    pdfLocation: { pageNumber: 8 },
  });
  const detail = buildNoteAnchorJumpDetail(targetNote, targetAnchor);

  assert.match(detail.requestId ?? '', /^note-anchor-/);
  assert.equal(detail.targetPaperId, 'native-library:paper-2');
  assert.equal(detail.noteId, 'n1');
  assert.equal(detail.noteTitle, 'Title');
  assert.equal(detail.anchorId, 'a1');
  assert.equal(detail.blockId, 'block-8');
  assert.equal(detail.pageIndex, 7);
  assert.equal(detail.previewText, 'quoted text');
  assert.deepEqual(detail.pdfLocation, { pageNumber: 8 });
});

test('note PDF highlight helpers prefer note location and fall back to anchor location', () => {
  const primary = note({
    id: 'n1',
    pdfLocation: {
      pageNumber: 3,
      bbox: [1, 2, 3, 4],
      bboxCoordinateSystem: 'pdf',
      bboxPageSize: [600, 800],
    },
    anchors: [
      anchor({
        pdfLocation: {
          pageNumber: 5,
          bbox: [5, 6, 7, 8],
        },
      }),
    ],
  });
  const fallback = note({
    id: 'n2',
    anchors: [
      anchor({
        pdfLocation: {
          pageNumber: 5,
          bbox: [5, 6, 7, 8],
        },
      }),
    ],
  });

  assert.equal(resolveNotePdfLocation(primary)?.pageNumber, 3);
  assert.deepEqual(buildNotePdfHighlightTarget(primary), {
    blockId: 'note:n1',
    pageIndex: 2,
    bbox: [1, 2, 3, 4],
    bboxCoordinateSystem: 'pdf',
    bboxPageSize: [600, 800],
  });
  assert.deepEqual(buildNotePdfHighlightTarget(fallback), {
    blockId: 'note:n2',
    pageIndex: 4,
    bbox: [5, 6, 7, 8],
    bboxCoordinateSystem: 'normalized-1000',
    bboxPageSize: [1000, 1000],
  });
  assert.equal(buildNotePdfHighlightTarget(note({ pdfLocation: { pageNumber: 1 } })), null);
});

test('buildNoteAnchorPdfHighlightTarget converts jump details into highlight targets', () => {
  const detail = buildNoteAnchorJumpDetail(
    note({ id: 'n1' }),
    anchor({
      id: 'a1',
      pdfLocation: {
        pageNumber: 1,
        bbox: [10, 20, 30, 40],
      },
    }),
  );

  assert.deepEqual(buildNoteAnchorPdfHighlightTarget(detail), {
    blockId: 'note-anchor:n1:a1',
    pageIndex: 0,
    bbox: [10, 20, 30, 40],
    bboxCoordinateSystem: 'normalized-1000',
    bboxPageSize: [1000, 1000],
  });
  assert.equal(
    buildNoteAnchorPdfHighlightTarget({ ...detail, pdfLocation: { pageNumber: 1 } }),
    null,
  );
});

test('buildNoteAnchorJumpDetail recovers location for anchors that lost blockId/pageIndex', () => {
  // 润色锚点的历史数据：位置只留在 id 与页码标签里（blockId/pageIndex 曾被持久化层丢掉）。
  const detail = buildNoteAnchorJumpDetail(
    note({ id: 'n1', paperId: 'paper-1' }),
    anchor({
      id: 'note-polish:paper-1:mineru:page-20-block-3:0',
      label: 'P20',
      blockId: null,
      pageIndex: null,
    }),
  );

  assert.equal(detail.blockId, 'page-20-block-3');
  assert.equal(detail.pageIndex, 19);
  assert.equal(detail.anchorLabel, 'P20');
});

test('buildNoteAnchorJumpDetail falls back to the page label when only id and label survive', () => {
  const detail = buildNoteAnchorJumpDetail(
    note({ id: 'n1' }),
    anchor({ id: 'paper-ref:paper-1', label: 'P20', blockId: null, pageIndex: null }),
  );

  assert.equal(detail.blockId, null);
  assert.equal(detail.pageIndex, 19);
});

function jumpBlock(blockId: string, pageIndex: number, type = 'text') {
  return { blockId, pageIndex, type };
}

test('Agent references require the exact block on the cited page', () => {
  const detail = { noteId: 'n1', anchorId: 'a1', blockId: 'original', pageIndex: 2 };
  const exact = jumpBlock('original', 2);
  assert.equal(resolveAgentCitationJumpTarget(detail, [jumpBlock('other', 2), exact], 4).block, exact);
  for (const blocks of [[], [jumpBlock('other', 2)], [jumpBlock('original', 3)]]) {
    const target = resolveAgentCitationJumpTarget(detail, blocks, 4);
    assert.equal(target.block, null);
    assert.equal(target.pageIndex, 2);
    assert.deepEqual(target.highlightTarget?.bbox, [0, 0, 1000, 1000]);
    assert.equal(target.shouldWaitForBlocks, false);
  }
});

test('Agent references reject invalid pages without clamping or guessing a block', () => {
  for (const pageIndex of [-1, 4, 200, 1.5, NaN, Infinity]) {
    const target = resolveAgentCitationJumpTarget({ noteId: 'n1', anchorId: 'a1', blockId: 'original', pageIndex }, [jumpBlock('original', 2)], 4);
    assert.equal(target.invalidPage, true);
    assert.equal(target.block, null);
    assert.equal(target.highlightTarget, null);
  }
});

test('Agent references without a page only locate an available exact block', () => {
  const detail = { noteId: 'n1', anchorId: 'a1', blockId: 'original', pageIndex: null };
  const exact = jumpBlock('original', 2);
  assert.equal(resolveAgentCitationJumpTarget(detail, [exact], 4).block, exact);
  assert.equal(resolveAgentCitationJumpTarget(detail, [exact], 4).highlightTarget?.pageIndex, 2);
  for (const blocks of [[], [jumpBlock('other', 2)], [jumpBlock('original', 4)]]) {
    const target = resolveAgentCitationJumpTarget(detail, blocks, 4);
    assert.equal(target.block, null);
    assert.equal(target.highlightTarget, null);
    assert.equal(target.shouldWaitForBlocks, false);
  }
});

test('Agent references with ambiguous block IDs fall back to the page or no location', () => {
  const blocks = [jumpBlock('duplicated', 2), jumpBlock('duplicated', 2)];
  const detail = { noteId: 'n1', anchorId: 'a1', blockId: 'duplicated', pageIndex: 2 };
  const target = resolveAgentCitationJumpTarget(detail, blocks, 4);
  assert.equal(target.block, null);
  assert.equal(target.highlightTarget?.pageIndex, 2);
  const missingPage = resolveAgentCitationJumpTarget({ ...detail, pageIndex: null }, blocks, 4);
  assert.equal(missingPage.block, null);
  assert.equal(missingPage.highlightTarget, null);
});

test('Agent PDF text fallback uses the reliable page and never an unmeasured bbox', () => {
  const detail = { noteId: 'n1', anchorId: 'a1', pageIndex: 2, pdfLocation: { pageNumber: 200, bbox: [1, 2, 3, 4] as [number, number, number, number] } };
  const target = resolveAgentCitationJumpTarget(detail, [jumpBlock('other', 2)], 4);
  assert.equal(target.block, null);
  assert.equal(target.highlightTarget?.pageIndex, 2);
  assert.deepEqual(target.highlightTarget?.bbox, [0, 0, 1000, 1000]);
  assert.equal(resolveAgentCitationJumpTarget({ ...detail, pageIndex: null }, [], 4).highlightTarget, null);
});

test('resolveNoteAnchorJumpTarget prefers the exact structural block', () => {
  const detail = buildNoteAnchorJumpDetail(
    note({ id: 'n1' }),
    anchor({ id: 'a1', label: 'P20', blockId: 'page-20-block-3', pageIndex: 19 }),
  );
  const target = resolveNoteAnchorJumpTarget(detail, [
    jumpBlock('page-20-block-1', 19, 'title'),
    jumpBlock('page-20-block-3', 19),
  ]);

  assert.equal(target.block?.blockId, 'page-20-block-3');
  assert.equal(target.shouldWaitForBlocks, false);
});

test('resolveNoteAnchorJumpTarget falls back to the referenced page body block', () => {
  const detail = buildNoteAnchorJumpDetail(
    note({ id: 'n1' }),
    anchor({ id: 'a1', label: 'P20', blockId: 'page-20-block-9', pageIndex: 19 }),
  );
  const target = resolveNoteAnchorJumpTarget(detail, [
    jumpBlock('page-20-block-1', 19, 'title'),
    jumpBlock('page-20-block-2', 19),
    jumpBlock('page-21-block-1', 20),
  ]);

  // 块 id 变了（重新解析）时退到同页正文块，而不是停在原地。
  assert.equal(target.block?.blockId, 'page-20-block-2');
  assert.equal(target.shouldWaitForBlocks, false);
});

test('resolveNoteAnchorJumpTarget highlights the whole page when no structural blocks exist', () => {
  const detail = buildNoteAnchorJumpDetail(
    note({ id: 'n1' }),
    anchor({ id: 'a1', label: 'P20', blockId: 'page-20-block-3', pageIndex: 19 }),
  );
  const target = resolveNoteAnchorJumpTarget(detail, []);

  assert.equal(target.block, null);
  assert.equal(target.pageIndex, 19);
  assert.equal(target.highlightTarget?.pageIndex, 19);
  assert.deepEqual(target.highlightTarget?.bbox, [0, 0, 1000, 1000]);
  // 有页码兜底就不再挂起等待，否则用户会看到「打开了文献但没跳过去」。
  assert.equal(target.shouldWaitForBlocks, false);
});

test('resolveNoteAnchorJumpTarget waits for blocks only when no page fallback exists', () => {
  const pageOnly = {
    noteId: 'n1',
    anchorId: 'a1',
    blockId: null,
    pageIndex: 19,
    pdfLocation: null,
  };
  assert.equal(resolveNoteAnchorJumpTarget(pageOnly, []).shouldWaitForBlocks, false);
  assert.equal(resolveNoteAnchorJumpTarget(pageOnly, []).highlightTarget?.pageIndex, 19);

  const noLocation = {
    noteId: 'n1',
    anchorId: 'a2',
    blockId: 'page-20-block-3',
    pageIndex: null,
    pdfLocation: null,
  };
  const waiting = resolveNoteAnchorJumpTarget(noLocation, []);
  assert.equal(waiting.highlightTarget, null);
  assert.equal(waiting.block, null);
  assert.equal(waiting.shouldWaitForBlocks, true);

  // 块加载完成后同一 detail 能精确定位。
  const resolved = resolveNoteAnchorJumpTarget(noLocation, [jumpBlock('page-20-block-3', 19)]);
  assert.equal(resolved.block?.blockId, 'page-20-block-3');
  assert.equal(resolved.shouldWaitForBlocks, false);
});

test('isNoteEventRecord validates note-like event payloads', () => {
  assert.equal(isNoteEventRecord(note({ id: 'n1', updatedAt: 5 })), true);
  assert.equal(isNoteEventRecord({ id: 'n1' }), false);
  assert.equal(isNoteEventRecord(null), false);
});

test('sortReaderNotes orders notes by newest update first without mutating input', () => {
  const older = note({ id: 'old', updatedAt: 1 });
  const newer = note({ id: 'new', updatedAt: 3 });
  const notes = [older, newer];
  const sorted = sortReaderNotes(notes);

  assert.deepEqual(sorted.map((item) => item.id), ['new', 'old']);
  assert.deepEqual(notes.map((item) => item.id), ['old', 'new']);
});

test('reader note anchor helpers choose targets and build insert requests', () => {
  const first = note({ id: 'first' });
  const active = note({ id: 'active' });
  const targetAnchor = anchor({ id: 'anchor-1' });

  assert.equal(resolveReaderNoteAnchorTarget([first, active], 'active')?.id, 'active');
  assert.equal(resolveReaderNoteAnchorTarget([first, active], 'missing')?.id, 'first');
  assert.equal(resolveReaderNoteAnchorTarget([], null), null);

  assert.deepEqual(buildPendingNoteAnchorInsert('active', targetAnchor, 'request-1'), {
    requestId: 'request-1',
    noteId: 'active',
    anchor: targetAnchor,
  });
});

test('buildSelectedExcerptNoteCreateRequest derives note type from excerpt source', () => {
  const pdfExcerpt: SelectedExcerpt = {
    text: 'Important quote',
    source: 'pdf',
    createdAt: 1,
  };
  const blockExcerpt: SelectedExcerpt = {
    text: 'Structured block quote',
    source: 'blocks',
    createdAt: 1,
  };
  const locatedBlockExcerpt: SelectedExcerpt = {
    text: 'Located structured block quote',
    source: 'blocks',
    blockId: 'block-1',
    createdAt: 1,
  };

  assert.deepEqual(
    buildSelectedExcerptNoteCreateRequest({
      paperId: 'paper-1',
      selectedExcerpt: pdfExcerpt,
      title: 'Important quote',
    }),
    {
      paperId: 'paper-1',
      type: 'highlight',
      title: 'Important quote',
      content: '',
      tags: [],
      color: '#fef3c7',
    },
  );
  assert.equal(
    buildSelectedExcerptNoteCreateRequest({
      paperId: 'paper-1',
      selectedExcerpt: blockExcerpt,
      title: 'Structured block quote',
    }).type,
    'standalone',
  );
  assert.equal(
    buildSelectedExcerptNoteCreateRequest({
      paperId: 'paper-1',
      selectedExcerpt: locatedBlockExcerpt,
      title: 'Located structured block quote',
    }).type,
    'highlight',
  );
});
