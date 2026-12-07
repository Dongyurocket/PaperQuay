import test from 'node:test';
import assert from 'node:assert/strict';

import {
  flattenMineruPages,
  isLikelyParagraphContinuation,
  resolveMineruBlockContentSource,
  extractMineruAssetPathFromBlock,
  extractTextFromMineruBlock,
} from '../src/services/mineru.ts';
import { splitMineruPagesIntoParts } from '../src/features/reader/mineruSegments.ts';
import { buildMineruRagChunks } from '../src/features/reader/readerRag.ts';
import { buildBlockTranslationInputs } from '../src/features/reader/translationSource.ts';
import { chunkTranslationBlocks } from '../src/features/reader/readerTranslation.ts';
import type { MineruPage } from '../src/types/reader.ts';
import { shouldCreateHotspot } from '../src/utils/bbox.ts';

test('titles and page gaps prevent empty shells from linking to stale predecessors', () => {
  for (const type of ['paragraph', 'table']) {
    const source = { type, content: type === 'table' ? { html: '<table><tr><td>A</td></tr></table>' } : { text: 'Source content' } };
    const empty = { type, content: {}, bbox: [100, 50, 900, 150] as [number, number, number, number] };
    const afterTitle = flattenMineruPages([[source, { type: 'title', content: { text: 'Section' } }, empty]]);
    assert.equal(afterTitle[2].contentSourceBlockId, undefined);
    const distant = flattenMineruPages([[source], [], [], [empty]]);
    assert.equal(distant[1].contentSourceBlockId, undefined);
    const nearby = flattenMineruPages([[source], [], [empty]]);
    assert.equal(nearby[1].contentSourceBlockId, nearby[0].blockId);
  }
});

test('cross-page geometry rejects upper-page fragments while missing boxes retain textual continuation', () => {
  const [prev, next] = flattenMineruPages([
    [{ type: 'paragraph', content: { text: 'An unfinished fragment' }, bbox: [100, 100, 900, 300], bboxCoordinateSystem: 'normalized-1000' }],
    [{ type: 'paragraph', content: { text: 'continues here' }, bbox: [100, 400, 900, 500], bboxCoordinateSystem: 'normalized-1000' }],
  ]);
  assert.equal(next.continuationOfBlockId, undefined);
  assert.equal(isLikelyParagraphContinuation(prev, 'An unfinished fragment', { ...next, bbox: [100, 50, 900, 150] }, 'continues here'), false);
  assert.equal(isLikelyParagraphContinuation({ ...prev, bbox: undefined }, 'An unfinished fragment', { ...next, bbox: undefined }, 'continues here'), true);
  assert.equal(isLikelyParagraphContinuation({ ...prev, bbox: [100, 600, 900, 950] }, 'An unfinished fragment', { ...next, bbox: [100, 50, 900, 150] }, 'continues here'), true);
});

test('page aside text is excluded from hotspots and preserves the paragraph continuation chain', () => {
  const blocks = flattenMineruPages([
    [{ type: 'paragraph', content: { text: 'An unfinished fragment' } }],
    [{ type: 'page_aside_text', content: { text: 'Aside' }, bbox: [0, 0, 100, 100] },
      { type: 'paragraph', content: { text: 'continues here' } }],
  ]);
  assert.equal(shouldCreateHotspot(blocks[1]), false);
  assert.equal(blocks[2].continuationOfBlockId, blocks[0].blockId);
});

test('empty paragraph blocks point to the previous paragraph content source', () => {
  const pages: MineruPage[] = [
    [
      {
        type: 'paragraph',
        content: { text: 'The paragraph starts on the previous page and continues after the break.' },
        bbox: [100, 100, 900, 940],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'paragraph',
        content: { text: '' },
        bbox: [100, 50, 900, 90],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      {
        type: 'paragraph',
        content: { text: '' },
        bbox: [100, 60, 900, 180],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'paragraph',
        content: { text: 'A separate paragraph follows.' },
        bbox: [100, 220, 900, 360],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
  ];

  const blocks = flattenMineruPages(pages);
  const blockById = new Map(blocks.map((block) => [block.blockId, block]));
  const samePageContinuation = blocks[1];
  const crossPageContinuation = blocks[2];
  const samePageSource = resolveMineruBlockContentSource(samePageContinuation, blockById);
  const crossPageSource = resolveMineruBlockContentSource(crossPageContinuation, blockById);

  assert.equal(samePageContinuation.contentSourceBlockId, blocks[0].blockId);
  assert.equal(crossPageContinuation.contentSourceBlockId, blocks[0].blockId);
  assert.equal(samePageSource.blockId, blocks[0].blockId);
  assert.equal(crossPageSource.blockId, blocks[0].blockId);
  assert.equal(
    extractTextFromMineruBlock(crossPageSource),
    'The paragraph starts on the previous page and continues after the break.',
  );
  assert.equal(blocks[3].contentSourceBlockId, undefined);
});

test('merged cross-page table stubs point to the first merged table fragment', () => {
  const pages: MineruPage[] = [
    [
      {
        type: 'table',
        content: {
          html: '<table><tr><td>Symbol</td><td>Meaning</td></tr></table>',
          image_source: { path: 'images/merged-table.jpg' },
        },
        bbox: [100, 100, 900, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      {
        type: 'table',
        content: { image_source: { path: 'images/' } },
        bbox: [100, 60, 900, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      {
        type: 'table',
        content: { image_source: { path: '' } },
        bbox: [100, 60, 900, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
  ];

  const blocks = flattenMineruPages(pages);
  const blockById = new Map(blocks.map((block) => [block.blockId, block]));

  assert.equal(blocks[0].contentSourceBlockId, undefined);
  assert.equal(blocks[1].contentSourceBlockId, blocks[0].blockId);
  assert.equal(blocks[2].contentSourceBlockId, blocks[0].blockId);
  assert.equal(resolveMineruBlockContentSource(blocks[1], blockById).blockId, blocks[0].blockId);
  assert.equal(resolveMineruBlockContentSource(blocks[2], blockById).blockId, blocks[0].blockId);
});

test('directory-only asset paths are rejected instead of resolving to a directory', () => {
  const pages: MineruPage[] = [
    [
      {
        type: 'table',
        content: { image_source: { path: 'images/' } },
        bbox: [100, 60, 900, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'table',
        content: {
          html: '<table><tr><td>cell</td></tr></table>',
          image_source: { path: 'images/table-a.jpg' },
        },
        bbox: [100, 60, 900, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'table',
        content: { img_path: 'images\\' },
        bbox: [100, 60, 900, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
  ];

  const blocks = flattenMineruPages(pages);

  assert.equal(extractMineruAssetPathFromBlock(blocks[0]), undefined);
  assert.equal(extractMineruAssetPathFromBlock(blocks[1]), 'images/table-a.jpg');
  assert.equal(extractMineruAssetPathFromBlock(blocks[2]), undefined);
  // 首个 stub 之前不存在可续接的表格时保持原样；后续 stub 续接到最近的有内容表格。
  assert.equal(blocks[0].contentSourceBlockId, undefined);
  assert.equal(blocks[2].contentSourceBlockId, blocks[1].blockId);
});

test('tables with html but without screenshots are not treated as stubs', () => {
  const pages: MineruPage[] = [
    [
      {
        type: 'table',
        content: {
          html: '<table><tr><td>first</td></tr></table>',
          image_source: { path: 'images/table-first.jpg' },
        },
        bbox: [100, 100, 900, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'table',
        content: { html: '<table><tr><td>second</td></tr></table>' },
        bbox: [100, 100, 900, 500],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
  ];

  const blocks = flattenMineruPages(pages);

  assert.equal(blocks[1].contentSourceBlockId, undefined);
});

test('D3: marks high-confidence cross-page, cross-column, and Chinese paragraph continuations without changing blockId or bbox', () => {
  const pages: MineruPage[] = [
    [
      // 左栏末尾（连字符断词跨栏）
      {
        type: 'paragraph',
        content: { text: 'The encoder projects tokens into a high-dimen-' },
        bbox: [80, 620, 470, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
      // 同页右栏顶部（承接左栏连字符续段）
      {
        type: 'paragraph',
        content: { text: 'sional latent manifold before attention pooling' },
        bbox: [520, 120, 920, 400],
        bboxCoordinateSystem: 'normalized-1000',
      },
      // 页脚和页码不应打断跨页续段
      {
        type: 'page_footer',
        content: { text: 'Proceedings of ICML 2026' },
        bbox: [80, 940, 920, 970],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'page_number',
        content: { text: '1' },
        bbox: [480, 972, 520, 990],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      {
        type: 'page_header',
        content: { text: 'Neural Layout Parsing' },
        bbox: [80, 20, 920, 50],
        bboxCoordinateSystem: 'normalized-1000',
      },
      // 跨页小写承接
      {
        type: 'paragraph',
        content: { text: 'which yields consistent gains across all benchmarks.' },
        bbox: [80, 80, 920, 220],
        bboxCoordinateSystem: 'normalized-1000',
      },
      // 中文跨页前段（无句末标点）
      {
        type: 'paragraph',
        content: { text: '实验结果表明，本文提出的层次化多尺度注意力模块能够有效捕获' },
        bbox: [80, 740, 920, 920],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      // 中文跨页续段
      {
        type: 'paragraph',
        content: { text: '复杂双栏文档中的局部语义依赖与公式上下文关系。' },
        bbox: [80, 80, 920, 220],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
  ];

  const blocks = flattenMineruPages(pages);
  const colLeft = blocks[0];
  const colRight = blocks[1];
  const page2Cont = blocks[5];
  const zhPrev = blocks[6];
  const zhNext = blocks[7];

  assert.equal(colLeft.blockId, 'page-1-block-1');
  assert.equal(colRight.blockId, 'page-1-block-2');
  assert.deepEqual(colRight.bbox, [520, 120, 920, 400]);
  assert.equal(colRight.continuationOfBlockId, colLeft.blockId);
  assert.equal(colRight.contentSourceBlockId, undefined);

  assert.equal(page2Cont.blockId, 'page-2-block-2');
  assert.equal(page2Cont.continuationOfBlockId, colRight.blockId);

  assert.equal(zhNext.blockId, 'page-3-block-1');
  assert.equal(zhNext.continuationOfBlockId, zhPrev.blockId);
});

test('D3: rejects negative continuation cases (terminal punctuation, intervening title/table, list/figure starts, same-column next paragraph)', () => {
  const pages: MineruPage[] = [
    [
      // 句号结尾：不续接
      {
        type: 'paragraph',
        content: { text: 'This sentence finishes cleanly with a period.' },
        bbox: [80, 700, 920, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      {
        type: 'paragraph',
        content: { text: 'lowercase start after a period should not attach.' },
        bbox: [80, 80, 920, 180],
        bboxCoordinateSystem: 'normalized-1000',
      },
      // 同页同栏下方段落（即使无句号也不是跨栏/跨页）
      {
        type: 'paragraph',
        content: { text: 'same column line without period' },
        bbox: [80, 200, 920, 320],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'paragraph',
        content: { text: 'and another block directly underneath in same column.' },
        bbox: [80, 350, 920, 470],
        bboxCoordinateSystem: 'normalized-1000',
      },
      // 中间夹标题：必须打断
      {
        type: 'paragraph',
        content: { text: 'Paragraph before a heading without ending punctuation' },
        bbox: [80, 700, 920, 860],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'title',
        content: { text: '2. Method', level: 1 },
        bbox: [80, 880, 920, 940],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      {
        type: 'paragraph',
        content: { text: 'lowercase paragraph after a heading.' },
        bbox: [80, 80, 920, 180],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'paragraph',
        content: { text: 'Paragraph ending without punctuation before figure caption' },
        bbox: [80, 740, 920, 900],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
    [
      {
        type: 'paragraph',
        content: { text: 'Figure 2: Overview of the training pipeline.' },
        bbox: [80, 80, 920, 160],
        bboxCoordinateSystem: 'normalized-1000',
      },
      {
        type: 'paragraph',
        content: { text: '- Bullet item should never be merged as continuation.' },
        bbox: [80, 200, 920, 280],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ],
  ];

  const blocks = flattenMineruPages(pages);
  for (const block of blocks) {
    assert.equal(
      block.continuationOfBlockId,
      undefined,
      `block ${block.blockId} ("${extractTextFromMineruBlock(block)}") should NOT be linked as continuation`,
    );
  }

  assert.equal(
    isLikelyParagraphContinuation(
      { blockId: 'p1', pageIndex: 0, blockIndex: 0, type: 'paragraph', content: null },
      '中文句子以句号结束。',
      { blockId: 'p2', pageIndex: 1, blockIndex: 0, type: 'paragraph', content: null },
      '下一段开头也是中文。',
    ),
    false,
  );
});

test('D3: carries logical continuation across 25-page segment boundaries and merges in RAG & translation batches', () => {
  const longLead =
    'This intentionally long first half of a cross-page paragraph exceeds the soft merge threshold of 260 characters so that normal non-continuation prose chunks would stay separate, while our D3 continuation rule still merges the split sentence cleanly across the page boundary with high-dimen-';
  assert.ok(longLead.length > 260);

  const pages: MineruPage[] = Array.from({ length: 26 }, (_, pageIdx) => {
    if (pageIdx === 24) {
      return [
        {
          type: 'paragraph',
          content: { text: longLead },
          bbox: [80, 700, 920, 920],
          bboxCoordinateSystem: 'normalized-1000',
        },
      ];
    }
    if (pageIdx === 25) {
      return [
        {
          type: 'paragraph',
          content: { text: 'sional representations evaluated on three benchmarks.' },
          bbox: [80, 80, 920, 200],
          bboxCoordinateSystem: 'normalized-1000',
        },
      ];
    }
    return [
      {
        type: 'paragraph',
        content: { text: `Standalone page ${pageIdx + 1} summary.` },
        bbox: [80, 80, 920, 200],
        bboxCoordinateSystem: 'normalized-1000',
      },
    ];
  });

  const parts = splitMineruPagesIntoParts(pages, 25);
  assert.equal(parts.segments.length, 2);
  const seg0Last = parts.segments[0].blocks[parts.segments[0].blocks.length - 1];
  const seg1First = parts.segments[1].blocks[0];
  assert.equal(seg0Last.blockId, 'page-25-block-1');
  assert.equal(seg1First.blockId, 'page-26-block-1');
  assert.equal(seg1First.continuationOfBlockId, 'page-25-block-1');

  // RAG 合并：即便前段 > 260 字，续段仍应并入同一 chunk 且连字符自动去连字拼接
  const ragChunks = buildMineruRagChunks([seg0Last, seg1First]);
  assert.equal(ragChunks.length, 1);
  assert.match(ragChunks[0].text, /high-dimensional representations evaluated on three benchmarks\./);

  // 翻译批次协同：batchSize = 2 且续段刚好落在第 3 块时，拉入同一批保持语义连贯
  const allFlat = parts.segments.flatMap((seg) => seg.blocks);
  const translationInputs = buildBlockTranslationInputs([
    allFlat[23],
    seg0Last,
    seg1First,
  ]);
  assert.equal(translationInputs[2].continuationOfBlockId, 'page-25-block-1');
  const batches = chunkTranslationBlocks(translationInputs, 2);
  assert.equal(batches.length, 1);
  assert.deepEqual(
    batches[0].map((item) => item.blockId),
    ['page-24-block-1', 'page-25-block-1', 'page-26-block-1'],
  );
});
