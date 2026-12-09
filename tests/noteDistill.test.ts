import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDistilledExcerptAppendPatch, buildDistilledExcerptNoteCreateRequest, buildDistilledExcerptSource, isExcerptCard } from '../src/features/notes/noteDistill.ts';
import type { Note } from '../src/types/notes.ts';
import type { SelectedExcerpt } from '../src/types/reader.ts';

function selectedExcerpt(): SelectedExcerpt {
  return {
    text: 'We propose a gated KV store that improves retrieval by 12.4%.',
    source: 'pdf',
    createdAt: 1_700_000_000_000,
    pdfLocation: { pageNumber: 3 } as SelectedExcerpt['pdfLocation'],
  } as SelectedExcerpt;
}

test('distilled excerpt card keeps anchor fidelity and puts distilled text after the anchor block', () => {
  const request = buildDistilledExcerptNoteCreateRequest({
    paperId: 'paper-1',
    selectedExcerpt: selectedExcerpt(),
    sourceTitle: 'KVNet: A Study',
    distilledTitle: '门控 KV 存储提升检索',
    distilledText: '## 要点\n\n- 检索指标提升 12.4%',
  });

  // 锚点保真：原文 excerpt 与定位信息完整进入 anchors 与锚点块
  assert.equal(request.anchors?.length, 1);
  const anchor = request.anchors![0];
  assert.equal(anchor.excerpt, 'We propose a gated KV store that improves retrieval by 12.4%.');
  assert.equal(anchor.paperId, 'paper-1');
  assert.equal(anchor.sourceTitle, 'KVNet: A Study');
  assert.equal(anchor.label, 'P3');

  const blocks = request.contentJson?.content ?? [];
  assert.equal(blocks[0]?.type, 'noteAnchorBlock');
  assert.equal(blocks[0]?.attrs?.anchorId, anchor.id);
  assert.equal(blocks[0]?.attrs?.excerpt, anchor.excerpt);

  // 提炼正文可编辑（普通段落/列表节点），不含第二份锚点块
  const rest = blocks.slice(1);
  assert.equal(rest.some((node) => node?.type === 'noteAnchorBlock'), false);
  assert.equal(rest.some((node) => node?.type === 'heading'), true);
  assert.match(request.contentText ?? '', /12\.4%/);

  assert.equal(request.title, '门控 KV 存储提升检索');
  assert.deepEqual(request.tags, ['摘录卡']);
  assert.equal(request.type, 'highlight');
});

test('distilled excerpt card falls back to excerpt-derived title when model title is empty', () => {
  const request = buildDistilledExcerptNoteCreateRequest({
    paperId: 'paper-1',
    selectedExcerpt: selectedExcerpt(),
    distilledTitle: '   ',
    distilledText: '正文',
  });
  assert.match(request.title, /gated KV store/);
});

test('append patch keeps existing anchors immutable and inserts new distill before the thoughts section', () => {
  const base = buildDistilledExcerptNoteCreateRequest({
    paperId: 'paper-1',
    selectedExcerpt: selectedExcerpt(),
    sourceTitle: 'KVNet: A Study',
    distilledTitle: '门控 KV 存储提升检索',
    distilledText: '第一段提炼。',
  });
  const note = {
    id: 'note-1',
    paperId: 'paper-1',
    type: 'highlight',
    title: base.title,
    content: base.content ?? '',
    contentJson: base.contentJson,
    contentText: base.contentText,
    anchors: base.anchors ?? [],
    tags: ['摘录卡'],
    color: '#dbeafe',
    createdAt: 1,
    updatedAt: 1,
    aiChatMessageIds: [],
  } as const;

  const secondExcerpt: SelectedExcerpt = {
    text: 'Ablation shows the gate is the key factor.',
    source: 'pdf',
    createdAt: 1_700_000_100_000,
    pdfLocation: { pageNumber: 5 } as SelectedExcerpt['pdfLocation'],
  } as SelectedExcerpt;

  const { patch, anchor } = buildDistilledExcerptAppendPatch({
    note: note as never,
    paperId: 'paper-1',
    selectedExcerpt: secondExcerpt,
    sourceTitle: 'KVNet: A Study',
    distilledText: '消融实验表明门控是关键。',
  });

  // 已有锚点原样保留，新锚点追加（一卡多锚点）
  assert.equal(patch.anchors?.length, 2);
  assert.equal(patch.anchors?.[0], note.anchors[0]);
  assert.equal(patch.anchors?.[1], anchor);
  assert.equal(anchor.excerpt, 'Ablation shows the gate is the key factor.');
  assert.equal(anchor.label, 'P5');

  const blocks = patch.contentJson?.content ?? [];
  const anchorBlocks = blocks.filter((node) => node?.type === 'noteAnchorBlock');
  assert.equal(anchorBlocks.length, 2);
  assert.equal(anchorBlocks[0]?.attrs?.anchorId, note.anchors[0]?.id);
  assert.equal(anchorBlocks[1]?.attrs?.anchorId, anchor.id);

  // 「我的想法」区仍在末尾，新提炼插入到它之前
  const last = blocks[blocks.length - 1];
  assert.equal(last?.type, 'paragraph');
  assert.match(String(last?.content?.[0]?.text ?? ''), /^💭 我的想法：/);
  const thoughtsIndex = blocks.indexOf(last);
  assert.equal(blocks.indexOf(anchorBlocks[1]) < thoughtsIndex, true);
  assert.match(patch.contentText ?? '', /消融实验表明门控是关键/);
});

test('英文界面生成 Excerpt card 标签与 My thoughts 标题', () => {
  const request = buildDistilledExcerptNoteCreateRequest({
    paperId: 'paper-1',
    selectedExcerpt: selectedExcerpt(),
    sourceTitle: 'KVNet: A Study',
    distilledTitle: 'Gated KV store',
    distilledText: 'A short summary.',
    locale: 'en-US',
  });
  assert.deepEqual(request.tags, ['Excerpt card']);
  const blocks = request.contentJson?.content ?? [];
  const last = blocks[blocks.length - 1];
  assert.equal(last?.type, 'paragraph');
  assert.match(String(last?.content?.[0]?.text ?? ''), /^💭 My thoughts:/);
  assert.doesNotMatch(JSON.stringify(blocks), /我的想法|摘录卡/);
});

test('向英文摘录卡追加时识别 My thoughts 标题并保持其语言', () => {
  const base = buildDistilledExcerptNoteCreateRequest({
    paperId: 'paper-1',
    selectedExcerpt: selectedExcerpt(),
    sourceTitle: 'KVNet: A Study',
    distilledTitle: 'Gated KV store',
    distilledText: 'First distilled paragraph.',
    locale: 'en-US',
  });
  const note = {
    id: 'note-1',
    paperId: 'paper-1',
    type: 'highlight',
    title: base.title,
    content: base.content ?? '',
    contentJson: base.contentJson,
    contentText: base.contentText,
    anchors: base.anchors ?? [],
    tags: base.tags,
    color: '#dbeafe',
    createdAt: 1,
    updatedAt: 1,
    aiChatMessageIds: [],
  } as const;

  const { patch } = buildDistilledExcerptAppendPatch({
    note: note as never,
    paperId: 'paper-1',
    selectedExcerpt: {
      ...selectedExcerpt(),
      text: 'Ablation shows the gate is the key factor.',
      createdAt: 1_700_000_100_000,
      pdfLocation: { pageNumber: 5 } as SelectedExcerpt['pdfLocation'],
    },
    sourceTitle: 'KVNet: A Study',
    distilledText: 'Second distilled paragraph.',
  });

  const blocks = patch.contentJson?.content ?? [];
  const last = blocks[blocks.length - 1];
  assert.match(String(last?.content?.[0]?.text ?? ''), /^💭 My thoughts:/);
  const secondAnchor = blocks.filter((node) => node?.type === 'noteAnchorBlock').at(-1);
  assert.ok(blocks.indexOf(secondAnchor) < blocks.indexOf(last), '新内容必须插在英文「My thoughts」之前');
});

test('isExcerptCard requires at least one anchor', () => {
  assert.equal(isExcerptCard(null), false);
  assert.equal(isExcerptCard({ anchors: [] } as never), false);
  assert.equal(isExcerptCard({ anchors: [{ id: 'a1' }] } as never), true);
});

test('selected tags merge with the localized base tag without duplicates or empty tags', () => {
  for (const [locale, baseTag] of [['zh-CN', '摘录卡'], ['en-US', 'Excerpt card']] as const) {
    const selectedTags = [baseTag, ' Gate ', 'Gate', '', 'Retrieval'];
    const request = buildDistilledExcerptNoteCreateRequest({
      paperId: 'paper-1', selectedExcerpt: selectedExcerpt(),
      distilledTitle: 'Gate', distilledText: 'Summary.', locale, selectedTags,
    });
    assert.deepEqual(request.tags, [baseTag, 'Gate', 'Retrieval']);
    assert.deepEqual(selectedTags, [baseTag, ' Gate ', 'Gate', '', 'Retrieval']);

    const note = { ...request, id: 'card', tags: [baseTag, 'Existing', 'Gate'] } as Note;
    const { patch } = buildDistilledExcerptAppendPatch({
      note, paperId: 'paper-1', selectedExcerpt: selectedExcerpt(),
      distilledText: 'Increment.', locale, selectedTags,
    });
    assert.deepEqual(patch.tags, [baseTag, 'Existing', 'Gate', 'Retrieval']);
    assert.deepEqual(note.tags, [baseTag, 'Existing', 'Gate']);
  }
});

test('multi-block distill creates one aggregate immutable snapshot with range and full IDs', () => {
  const excerpt: SelectedExcerpt = {
    ...selectedExcerpt(), source: 'blocks', blockId: 'a', blockIds: ['a', 'b', 'c', 'd'],
    pageRange: { startPage: 3, endPage: 4 },
    sectionPath: ['Methods', 'Model'],
    structuredBlocks: [
      { blockId: 'a', blockType: 'paragraph', pageIndex: 2, text: 'Original' },
      { blockId: 'b', blockType: 'equation', pageIndex: 2, text: '$$\nx=1\n$$' },
      { blockId: 'c', blockType: 'paragraph', pageIndex: 3, text: 'Symbols' },
      { blockId: 'd', blockType: 'table', pageIndex: 3, text: '| x |\n| --- |\n| 1 |' },
    ],
    text: 'Original\n\n$$\nx=1\n$$\n\nSymbols\n\n| x |\n| --- |\n| 1 |',
  };
  const request = buildDistilledExcerptNoteCreateRequest({
    paperId: 'paper-1', selectedExcerpt: excerpt,
    distilledTitle: 'Model', distilledText: 'Summary with $x$.', sourceText: excerpt.text,
  });
  assert.equal(request.anchors?.length, 1);
  assert.equal(request.anchors?.[0].label, 'P3–P4 · 4块');
  assert.equal(request.anchors?.[0].excerpt, excerpt.text);
  assert.deepEqual(request.anchors?.[0].blockIds, excerpt.blockIds);
  assert.equal(request.anchors?.[0].pageEndIndex, 3);
  const snapshots = request.contentJson?.content?.filter((node) => node.type === 'noteAnchorBlock');
  assert.equal(snapshots?.length, 1);
  assert.equal(snapshots?.[0].attrs?.label, 'P3–P4 · 4块');
  assert.deepEqual(snapshots?.[0].attrs?.blockIds, excerpt.blockIds);
  assert.match(request.contentText ?? '', /P3–P4 · 4块/);

  const source = buildDistilledExcerptSource(excerpt);
  source.blockIds!.push('mutated');
  source.structuredBlocks![0].text = 'changed';
  source.pageRange!.endPage = 9;
  assert.deepEqual(excerpt.blockIds, ['a', 'b', 'c', 'd']);
  assert.equal(excerpt.structuredBlocks![0].text, 'Original');
  assert.equal(excerpt.pageRange!.endPage, 4);

  const existing = { ...request, id: 'note-1', createdAt: 1, updatedAt: 1 } as Note;
  const before = JSON.stringify(existing);
  const { patch, anchor } = buildDistilledExcerptAppendPatch({
    note: existing, paperId: 'paper-1', selectedExcerpt: excerpt, distilledText: 'Increment.',
  });
  assert.equal(JSON.stringify(existing), before);
  assert.equal(patch.anchors?.length, 2);
  assert.equal(anchor.label, 'P3–P4 · 4块');
  assert.deepEqual(anchor.blockIds, excerpt.blockIds);
  assert.equal(patch.contentJson?.content?.filter((node) => node.type === 'noteAnchorBlock').length, 2);
  assert.match(String(patch.contentJson?.content?.at(-1)?.content?.[0]?.text), /我的想法/);
});
