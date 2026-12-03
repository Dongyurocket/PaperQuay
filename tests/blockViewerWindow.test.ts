import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BLOCK_ITEM_GAP_PX,
  estimateBlockHeight,
  resolveBlockListScrollTransition,
} from '../src/features/blocks/blockViewerWindow.ts';

test('estimateBlockHeight scales text blocks and leaves visual blocks bilingual-neutral', () => {
  const paragraph = estimateBlockHeight(
    { type: 'paragraph' },
    { scale: 1, compactMode: false, bilingual: false },
  );
  const bilingual = estimateBlockHeight(
    { type: 'paragraph' },
    { scale: 1, compactMode: false, bilingual: true },
  );
  const compactTitle = estimateBlockHeight(
    { type: 'title' },
    { scale: 1, compactMode: true, bilingual: false },
  );
  const image = estimateBlockHeight(
    { type: 'image' },
    { scale: 1, compactMode: false, bilingual: true },
  );
  const scaledImage = estimateBlockHeight(
    { type: 'image' },
    { scale: 1.2, compactMode: false, bilingual: false },
  );

  assert.equal(paragraph, 80);
  assert.equal(bilingual, 132);
  assert.equal(compactTitle, 62);
  assert.equal(image, 280);
  assert.equal(scaledImage, 336);
});

test('estimateBlockHeight differentiates short vs long paragraphs for Latin and CJK text', () => {
  const opts = { scale: 1, compactMode: false, bilingual: false };
  const shortEn = estimateBlockHeight(
    { type: 'paragraph', plainText: 'Short sentence.' },
    opts,
  );
  const longEn = estimateBlockHeight(
    {
      type: 'paragraph',
      plainText:
        'We propose a unified transformer architecture for multimodal scientific document understanding that jointly models layout coordinates, mathematical expressions, and tabular structures across heterogeneous journal formats without relying on hand-crafted post-processing rules or document-specific heuristics.',
    },
    opts,
  );
  const longZh = estimateBlockHeight(
    {
      type: 'paragraph',
      plainText:
        '本文提出了一种面向复杂学术论文的多模态文档版面与公式联合解析方法，能够在不依赖单篇启发式规则的前提下，同时建模双栏阅读顺序、跨页长表结构以及复杂行内与独立数学公式，并在多个中英文学术基准数据集上取得了显著提升。',
    },
    opts,
  );
  const multiLineCode = estimateBlockHeight(
    {
      type: 'code',
      plainText: Array.from({ length: 12 }, (_, idx) => `const line${idx} = compute(${idx});`).join('\n'),
    },
    opts,
  );

  assert.ok(longEn > shortEn * 2.2, `expected long English (${longEn}) >> short (${shortEn})`);
  assert.ok(longZh > shortEn * 2.5, `expected long CJK (${longZh}) >> short (${shortEn})`);
  assert.ok(multiLineCode > 260, `expected 12-line code height (${multiLineCode}) > 260`);
});

test('resolveBlockListScrollTransition keeps anchor scrollTop when hiding headers or deleting a block in the same document', () => {
  const blocks = [
    { blockId: 'p1-header', type: 'page_header' },
    { blockId: 'p1-b1', type: 'paragraph' },
    { blockId: 'p1-b2', type: 'paragraph' },
    { blockId: 'p2-header', type: 'page_header' },
    { blockId: 'p2-b1', type: 'paragraph' },
    { blockId: 'p2-b2', type: 'paragraph' },
  ];
  const heightMap: Record<string, number> = {
    'p1-header': 40,
    'p1-b1': 200,
    'p1-b2': 220,
    'p2-header': 40,
    'p2-b1': 180,
    'p2-b2': 160,
  };
  const estimate = () => 80;

  // 当前滚到 p2-b1 内部 30px 处：
  // 偏移 = (40+4) + (200+4) + (220+4) + (40+4) + 30 = 516 + 30 = 546
  const beforeScrollTop = 44 + 204 + 224 + 44 + 30;
  assert.equal(beforeScrollTop, 546);

  // 1) 开启隐藏页眉：移除了 p1-header (44px) 和 p2-header (44px)
  const withoutHeaders = blocks.filter((b) => b.type !== 'page_header');
  const toggleResult = resolveBlockListScrollTransition({
    previousDocumentKey: '/paper-a/content_list_v2.json',
    nextDocumentKey: '/paper-a/content_list_v2.json',
    previousBlocks: blocks,
    nextBlocks: withoutHeaders,
    currentScrollTop: beforeScrollTop,
    heightMap,
    estimateHeight: estimate,
  });

  assert.equal(toggleResult.reset, false);
  // p2-b1 仍在原屏幕位置：新偏移应为 (200+4) + (220+4) + 30 = 458（绝不回到 0！）
  assert.equal(toggleResult.nextScrollTop, 200 + BLOCK_ITEM_GAP_PX + 220 + BLOCK_ITEM_GAP_PX + 30);
  assert.equal(toggleResult.nextHeightMap['p2-b1'], 180);
  assert.equal('p1-header' in toggleResult.nextHeightMap, false);

  // 2) 删除当前锚点块 p2-b1 本身：应锚定到紧邻的存活兄弟块 p2-b2，而不是跳回 0
  const deletedAnchor = withoutHeaders.filter((b) => b.blockId !== 'p2-b1');
  const deleteResult = resolveBlockListScrollTransition({
    previousDocumentKey: '/paper-a/content_list_v2.json',
    nextDocumentKey: '/paper-a/content_list_v2.json',
    previousBlocks: withoutHeaders,
    nextBlocks: deletedAnchor,
    currentScrollTop: toggleResult.nextScrollTop,
    heightMap: toggleResult.nextHeightMap,
    estimateHeight: estimate,
  });

  assert.equal(deleteResult.reset, false);
  assert.equal(deleteResult.nextScrollTop, 204 + 224);
  assert.equal(deleteResult.nextHeightMap['p2-b2'], 160);

  // 3) 切换为另一篇文档：必须清空 heightMap 并重置 scrollTop = 0
  const switchDocResult = resolveBlockListScrollTransition({
    previousDocumentKey: '/paper-a/content_list_v2.json',
    nextDocumentKey: '/paper-b/content_list_v2.json',
    previousBlocks: deletedAnchor,
    nextBlocks: [{ blockId: 'b-p1-b1', type: 'paragraph' }],
    currentScrollTop: deleteResult.nextScrollTop,
    heightMap: deleteResult.nextHeightMap,
    estimateHeight: estimate,
  });

  assert.equal(switchDocResult.reset, true);
  assert.equal(switchDocResult.nextScrollTop, 0);
  assert.deepEqual(switchDocResult.nextHeightMap, {});
});
