import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseMarkdownToTiptap } = require('../src/shared/markdownToTiptap.cjs');

test('paperId 中的下划线保留为文本', () => {
  const paperId = 'paper_mufwwou2_5a014354';
  const doc = parseMarkdownToTiptap(`- [1] paperId: ${paperId}, page: 5`);
  const text = JSON.stringify(doc);
  assert.match(text, /paper_mufwwou2_5a014354/);
  assert.ok(!text.includes('"type":"italic"'));
});

test('Markdown 解析器重建基础 Tiptap 块和内联节点', () => {
  const doc = parseMarkdownToTiptap(
    '# 标题\n\n段落 **粗体** *斜体* ~~删除~~ `代码` [[双链]] #标签\n\n- 一\n- 二\n\n1. 甲\n2. 乙\n\n> 引用\n\n```js\nconst x = 1;\n```',
  );

  assert.deepEqual(doc.content.map((node: any) => node.type), [
    'heading',
    'paragraph',
    'bulletList',
    'orderedList',
    'blockquote',
    'codeBlock',
  ]);
  const paragraph = doc.content[1];
  assert.ok(paragraph.content.some((node: any) => node.type === 'wikiLink' && node.attrs.id === '双链' && node.attrs.noteId === null));
  assert.ok(paragraph.content.some((node: any) => node.type === 'hashTag' && node.attrs.tag === '标签'));
  assert.ok(paragraph.content.some((node: any) => node.marks?.[0]?.type === 'bold'));
  assert.ok(paragraph.content.some((node: any) => node.marks?.[0]?.type === 'italic'));
  assert.ok(paragraph.content.some((node: any) => node.marks?.[0]?.type === 'strike'));
  assert.ok(paragraph.content.some((node: any) => node.marks?.[0]?.type === 'code'));
});

test('Markdown 解析器为已知双链写入 noteId，未知双链保留标题快照', () => {
  const doc = parseMarkdownToTiptap('已知 [[新标题]]，未知 [[手写旧标题]]', {
    notes: [{ id: 'note-a', title: '新标题' }],
  });
  const links = doc.content[0].content.filter((node: any) => node.type === 'wikiLink');
  assert.deepEqual(links.map((node: any) => node.attrs), [
    { noteId: 'note-a', id: 'note-a', label: '新标题' },
    { noteId: null, id: '手写旧标题', label: '手写旧标题' },
  ]);
});

test('Markdown 解析器只为已知锚点和文献重建专用节点', () => {
  const doc = parseMarkdownToTiptap(
    '已知 [定位](paperquay://anchor/a1)，未知 [伪造](paperquay://anchor/nope)，引用 [1] [2]\n\n## 参考文献\n\n1. Author. Known Paper[J]. Journal, 2024.\n2. Unknown Paper[J]. Journal, 2024.',
    {
      anchors: [{ id: 'a1' }],
      papers: [{ id: 'p1', title: 'Known Paper' }],
    },
  );
  const paragraph = doc.content[0];
  const anchor = paragraph.content.find((node: any) => node.type === 'noteAnchorLink');
  const reference = paragraph.content.find((node: any) => node.type === 'paperReference');
  assert.deepEqual(anchor.attrs, { anchorId: 'a1', label: '定位' });
  assert.deepEqual(reference.attrs, { paperId: 'p1', label: 'Known Paper' });
  assert.ok(paragraph.content.some((node: any) => node.type === 'text' && node.text.includes('paperquay://anchor/nope')));
  assert.ok(paragraph.content.some((node: any) => node.type === 'text' && node.text.includes('[2]')));
  assert.deepEqual(doc.content.map((node: any) => node.type), ['paragraph', 'heading', 'orderedList']);
});

test('综述的短横线参考文献保留在富文本并解析正文引用', () => {
  const doc = parseMarkdownToTiptap(
    '第一篇事实 [1]。第二篇事实 [6]。\n\n## 参考文献\n- [1] Known Paper\n- [6] Second Paper',
    { papers: [{ id: 'p1', title: 'Known Paper' }, { id: 'p6', title: 'Second Paper' }] },
  );
  assert.deepEqual(doc.content.map((node: any) => node.type), ['paragraph', 'heading', 'bulletList']);
  assert.deepEqual(
    doc.content[0].content.filter((node: any) => node.type === 'paperReference').map((node: any) => node.attrs.paperId),
    ['p1', 'p6'],
  );
  assert.match(JSON.stringify(doc.content[2]), /Known Paper/);
  assert.match(JSON.stringify(doc.content[2]), /Second Paper/);
});

test('Markdown 解析器重建表格和块级公式', () => {
  const doc = parseMarkdownToTiptap('| 符号 | 含义 |\n| --- | --- |\n| $P$ | 功率 |\n\n$$P = \\rho V^3$$');
  assert.deepEqual(doc.content.map((node: any) => node.type), ['table', 'blockMath']);
  assert.equal(doc.content[0].content[0].content[0].type, 'tableHeader');
  assert.equal(doc.content[0].content[1].content[0].type, 'tableCell');
  assert.equal(doc.content[0].content[1].content[0].content[0].content[0].type, 'inlineMath');
  assert.equal(doc.content[1].attrs.latex, 'P = \\rho V^3');
});

test('Markdown 图片块保留 alt/title 并拒绝危险协议', () => {
  const doc = parseMarkdownToTiptap('![论文图注](data:image/png;base64,AAAA "Figure title")\n\n![危险](javascript:alert(1))');
  assert.deepEqual(doc.content[0], {
    type: 'image',
    attrs: { src: 'data:image/png;base64,AAAA', alt: '论文图注', title: 'Figure title' },
  });
  assert.equal(doc.content[1].type, 'paragraph');
});

test('英文 References 小节同样映射正文引用', () => {
  const doc = parseMarkdownToTiptap(
    'First fact [1].\n\n## References\n1. Known Paper',
    { papers: [{ id: 'p1', title: 'Known Paper' }] },
  );
  assert.deepEqual(doc.content.map((node: any) => node.type), ['paragraph', 'heading', 'orderedList']);
  assert.deepEqual(
    doc.content[0].content.filter((node: any) => node.type === 'paperReference').map((node: any) => node.attrs.paperId),
    ['p1'],
  );
});

test('N3: > 📎 [label](paperquay://anchor/id) 往返还原为 noteAnchorBlock 块级节点', () => {
  const anchors = [
    {
      id: 'anchor-block-1',
      paperId: 'paper-1',
      label: 'P4',
      sourceTitle: 'Tiltrotor Study',
      excerpt: 'Hover figure of merit improved by 8%.',
      source: 'blocks',
      pageIndex: 3,
    },
  ];
  const doc = parseMarkdownToTiptap(
    '> 📎 [P4](paperquay://anchor/anchor-block-1)\n\n正文结论。',
    { anchors },
  );
  assert.deepEqual(doc.content.map((node: any) => node.type), ['noteAnchorBlock', 'paragraph']);
  assert.equal(doc.content[0].attrs.anchorId, 'anchor-block-1');
  assert.equal(doc.content[0].attrs.label, 'P4');
  assert.equal(doc.content[0].attrs.sourceTitle, 'Tiltrotor Study');
  assert.equal(doc.content[0].attrs.excerpt, 'Hover figure of merit improved by 8%.');

  // 未知锚点 ID 仍作为普通引用块保留，不伪造 noteAnchorBlock。
  const unknown = parseMarkdownToTiptap('> 📎 [P4](paperquay://anchor/unknown-id)', { anchors });
  assert.equal(unknown.content[0].type, 'blockquote');
});
