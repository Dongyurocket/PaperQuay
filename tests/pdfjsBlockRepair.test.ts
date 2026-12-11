import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';
import {
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
  applyPdfjsRepairPatchToPages,
  applyPdfjsRepairPatchToBlocks,
  computeRepairBlockOrigHash,
  normalizePdfJsTextItems,
  repairCoRepairText,
  mathAlphanumericToLatex,
  repairPageBlocksWithPdfItems,
} from '../src/shared/pdfjsBlockRepairCore.cjs';

test('math alphanumeric conversion folds representative Latin, Greek, digits and letterlike symbols', () => {
  assert.equal(mathAlphanumericToLatex('𝑥'), '$x$');
  assert.equal(mathAlphanumericToLatex('𝐀'), '$\\mathbf{A}$');
  assert.equal(mathAlphanumericToLatex('𝛽'), '$\\beta$');
  assert.equal(mathAlphanumericToLatex('𝟠'), '$\\mathbb{8}$');
  assert.equal(mathAlphanumericToLatex('ℎ'), '$h$');
  assert.equal(mathAlphanumericToLatex('𝑥', { inlineWrap: false }), 'x');
  assert.equal(mathAlphanumericToLatex('𝑥̄'), '$\\bar{x}$');
  assert.equal(mathAlphanumericToLatex('̄𝑥'), '$\\bar{x}$');
  assert.equal(mathAlphanumericToLatex('𝛿𝑟'), '$\\delta r$');
  assert.equal(mathAlphanumericToLatex('𝑥̃'), '$\\tilde{x}$');
  assert.equal(mathAlphanumericToLatex('𝑥̇'), '$\\dot{x}$');
  assert.equal(mathAlphanumericToLatex('𝛽̂'), '$\\hat{\\beta}$');
  assert.equal(mathAlphanumericToLatex('𝒜'), '$\\mathcal{A}$');
  assert.equal(mathAlphanumericToLatex('𝔄'), '$\\mathfrak{A}$');
  assert.equal(mathAlphanumericToLatex('𝔸'), '$\\mathbb{A}$');
  assert.equal(mathAlphanumericToLatex('𝖠'), '$\\mathsf{A}$');
  assert.equal(mathAlphanumericToLatex('𝙰'), '$\\mathtt{A}$');
  assert.equal(mathAlphanumericToLatex(String.fromCodePoint(0x1d455)), `$${String.fromCodePoint(0x1d455)}$`);
  for (const sample of ['𝑥', '𝐀', '𝑨', '𝒜', '𝓐', '𝔄', '𝔸', '𝖠', '𝘈', '𝘼', '𝙰', '𝛽', '𝛁', '𝟠', '𝚨']) {
    katex.renderToString(mathAlphanumericToLatex(sample).slice(1, -1), { strict: 'error' });
  }
});

test('repair patches validate original hashes and clone patched blocks', () => {
  const block = { type: 'paragraph', blockId: 'page-1-block-1', content: { text: 'left � right' } };
  const patch = {
    schemaVersion: PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
    blocks: { [block.blockId]: { origHash: computeRepairBlockOrigHash(block), spans: { 'content.text': 'left $x$ right' } } },
  };
  const output = applyPdfjsRepairPatchToBlocks([block], patch);
  assert.equal(output[0].content.text, 'left $x$ right');
  assert.equal(block.content.text, 'left � right');
  assert.notEqual(output[0], block);
  assert.equal(applyPdfjsRepairPatchToBlocks([block], { ...patch, schemaVersion: 2 })[0], block);
  assert.equal(applyPdfjsRepairPatchToBlocks([block], { ...patch, blocks: { [block.blockId]: { ...patch.blocks[block.blockId], origHash: 'stale' } } })[0], block);
});

test('block repair uses bbox-limited unique anchors while keeping UTF-16 source slices intact', () => {
  const block = {
    type: 'paragraph',
    blockId: 'page-1-block-1',
    bbox: [100, 100, 400, 200] as [number, number, number, number],
    content: { paragraph_content: [{ type: 'text', content: 'The 𝛿𝑟 spacing is �.' }] },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'The 𝛿𝑟 spacing is 𝑐.', x0: 105, y0: 110, x1: 300, y1: 130 },
    { str: 'The 𝛿𝑟 spacing is 𝑑.', x0: 700, y0: 700, x1: 900, y1: 730 },
  ]);
  assert.equal(result.stats.recoveredSlots, 1);
  assert.equal(result.blocks[block.blockId].spans['paragraph_content.0.content'], 'The 𝛿𝑟 spacing is $c$.');
});

test('anchors cross adjacent text spans and keep multiple ff-folded words index-stable', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-8', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { paragraph_content: [
      { type: 'text', content: 'preceding context ' },
      { type: 'text', content: '𝛿𝑟 affected efficiency �.' },
    ] },
  };
  const result = repairPageBlocksWithPdfItems([block], [{
    str: 'preceding context 𝛿𝑟 affected efficiency 𝑐.', x0: 0, y0: 0, x1: 900, y1: 100,
  }], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans['paragraph_content.1.content'], '𝛿𝑟 affected efficiency $c$.');
});

test('cross-span recovery stops at equation_inline and keeps the equation node untouched', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-10', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { paragraph_content: [
      { type: 'text', content: 'A robust anchor before ' },
      { type: 'equation_inline', content: '\\Delta \\beta' },
      { type: 'text', content: ' � after a long boundary anchor' },
    ] },
  };
  const result = repairPageBlocksWithPdfItems([block], [{
    str: 'A robust anchor before Δβ 𝑅 after a long boundary anchor', x0: 0, y0: 0, x1: 900, y1: 100,
  }], { coRepair: false });
  const patched = applyPdfjsRepairPatchToBlocks([block], { schemaVersion: 1, blocks: result.blocks })[0];
  assert.equal(patched.content.paragraph_content[1].content, '\\Delta \\beta');
  assert.match(patched.content.paragraph_content[2].content, /\$R\$/);
});

test('ambiguous PDF.js anchor matches leave replacement characters untouched', () => {
  const block = {
    type: 'paragraph',
    blockId: 'page-1-block-2',
    bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { paragraph_content: [{ type: 'text', content: 'left � right' }] },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'left 𝑥 right and left 𝑦 right', x0: 0, y0: 0, x1: 900, y1: 100 },
  ]);
  assert.equal(result.stats.recoveredSlots, 0);
  assert.deepEqual(result.blocks, {});
});

test('PDF.js replacement characters and private-use glyphs are rejected as recovered values', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-9', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { text: 'left anchor � right anchor' },
  };
  for (const str of ['left anchor � right anchor', 'left anchor \uE100 right anchor']) {
    const result = repairPageBlocksWithPdfItems([block], [{ str, x0: 0, y0: 0, x1: 900, y1: 100 }], { coRepair: false });
    assert.deepEqual(result.blocks, {});
  }
});

test('raw page blocks use flattened block ids and page-aware sidecar application', () => {
  const raw = { type: 'paragraph', bbox: [0, 0, 1000, 1000] as [number, number, number, number], content: { text: 'left � right' } };
  const result = repairPageBlocksWithPdfItems([raw], [{ str: 'left 𝑐 right', x0: 0, y0: 0, x1: 900, y1: 100 }], { pageIndex: 1, coRepair: false });
  const id = 'page-2-block-1';
  assert.ok(result.blocks[id]);
  const pages = [[{ type: 'paragraph', content: { text: 'untouched' } }], [raw]];
  const patched = applyPdfjsRepairPatchToPages(pages, { schemaVersion: 1, blocks: result.blocks });
  assert.equal(patched[1][0].content.text, 'left $c$ right');
  assert.equal(raw.content.text, 'left � right');
});

test('widened recovery edits are applied by original offset across multiple table-caption slots', () => {
  const block = {
    type: 'table', blockId: 'page-154-block-1', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { table_caption: [{ type: 'text', content: '(a) �<sub>�</sub> - High-Speed' }] },
  };
  const result = repairPageBlocksWithPdfItems([block], [{
    str: '(a) 𝑪 𝑻 - High-Speed', x0: 0, y0: 0, x1: 900, y1: 100,
  }], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans['table_caption.0.content'], '(a) $\\boldsymbol{C}$<sub>T</sub> - High-Speed');
});

test('same-block co-repair only joins words corroborated by the PDF text layer', () => {
  const block = {
    type: 'paragraph',
    blockId: 'page-1-block-3',
    bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { text: 'we in tentionally set an afected area with low eficiency' },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'we in-tentionally set an affected area with low efficiency', x0: 0, y0: 0, x1: 900, y1: 100 },
  ]);
  assert.equal(result.blocks[block.blockId].spans['text'], 'we intentionally set an affected area with low efficiency');
  assert.equal(result.stats.splitWordsFixed, 1);
  assert.equal(result.stats.fDropFixed, 2);
});

test('ff-drop co-repair preserves valid single-f words when PDF text does not show doubled f', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-11', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { text: 'the flight is of interest and if needed' },
  };
  const result = repairPageBlocksWithPdfItems([block], [{ str: 'the flight is of interest and if needed', x0: 0, y0: 0, x1: 900, y1: 100 }]);
  assert.deepEqual(result.blocks, {});
  assert.equal(result.stats.fDropFixed, 0);
});

test('overlapping co-repair candidates expose only applied edits and matching statistics', () => {
  const direct = repairCoRepairText('foo eficient', 'foo-eficient foo efficient');
  assert.equal(direct.text, 'foo efficient');
  assert.deepEqual(direct.edits, [
    { start: 4, end: 12, replacement: 'efficient', kind: 'fdrop' },
  ]);
  assert.equal(direct.splitWordsFixed, 0);
  assert.equal(direct.fDropFixed, 1);

  const block = {
    type: 'paragraph',
    blockId: 'page-1-block-12',
    bbox: [0, 0, 1000, 500] as [number, number, number, number],
    content: { text: 'foo eficient' },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'foo-eficient foo efficient', x0: 0, y0: 0, x1: 900, y1: 100 },
  ]);
  assert.equal(result.blocks[block.blockId].spans.text, 'foo efficient');
  assert.equal(result.stats.splitWordsFixed, 0);
  assert.equal(result.stats.fDropFixed, 1);
});

test('table HTML repair changes text content only and leaves tag attributes intact', () => {
  const block = {
    type: 'table',
    blockId: 'page-1-block-4',
    bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { html: '<table><tr><td rowspan="2">left � right</td></tr></table>' },
  };
  const result = repairPageBlocksWithPdfItems([block], [{ str: 'left 𝛽 right', x0: 0, y0: 0, x1: 900, y1: 100 }], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans.html, '<table><tr><td rowspan="2">left $\\beta$ right</td></tr></table>');
});

test('single-sided math anchors recover only mathematical symbols at span boundaries', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-5', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { paragraph_content: [{ type: 'text', content: '� parameters are fixed' }] },
  };
  const items = [{ str: '𝛽 parameters are fixed', x0: 0, y0: 0, x1: 900, y1: 100 }];
  const recovered = repairPageBlocksWithPdfItems([block], items, { coRepair: false });
  assert.equal(recovered.blocks[block.blockId].spans['paragraph_content.0.content'], '$\\beta$ parameters are fixed');

  const ordinary = { ...block, content: { paragraph_content: [{ type: 'text', content: '� parameters are fixed' }] } };
  const rejected = repairPageBlocksWithPdfItems([ordinary], [{ ...items[0], str: 'x parameters are fixed' }], { coRepair: false });
  assert.deepEqual(rejected.blocks, {});
});

test('single-sided anchors recover math tokens adjacent to a neighboring replacement slot', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-13', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { text: 'harmonic, ���(�), is calculated' },
  };
  const result = repairPageBlocksWithPdfItems([block], [{
    str: 'harmonic, 𝑆𝑃𝐿 ( 𝑚 ) , is calculated', x0: 0, y0: 0, x1: 900, y1: 100,
  }], { coRepair: false });
  assert.equal(result.stats.recoveredSlots, 2);
  assert.equal(result.blocks[block.blockId].spans.text, 'harmonic, $SPL$($m$), is calculated');
});

test('leading combining accent is co-recovered with a math base', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-6', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { text: 'abc ̄� xyz' },
  };
  const result = repairPageBlocksWithPdfItems([block], [{ str: 'abc 𝑥 xyz', x0: 0, y0: 0, x1: 900, y1: 100 }], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans.text, 'abc $\\bar{x}$ xyz');
});

test('multiple detached combining marks are consumed with one recovered base', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-12', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { text: 'estimate �̂̂ today' },
  };
  const result = repairPageBlocksWithPdfItems([block], [{ str: 'estimate y today', x0: 0, y0: 0, x1: 900, y1: 100 }], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans.text, 'estimate $\\hat{\\hat{y}}$ today');
  katex.renderToString('\\hat{\\hat{y}}', { strict: 'error' });
});

test('bbox widening retries an unrecovered slot when the tight box contains some text', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-7', bbox: [100, 100, 200, 200] as [number, number, number, number],
    content: { text: 'left anchor � right anchor' },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'left anchor', x0: 110, y0: 110, x1: 180, y1: 130 },
    { str: '𝑥 right anchor', x0: 230, y0: 110, x1: 300, y1: 130 },
  ], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans.text, 'left anchor $x$ right anchor');
});

test('wider bbox is used when the tight bbox has no PDF text', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-8', bbox: [100, 100, 200, 200] as [number, number, number, number],
    content: { text: 'left anchor � right anchor' },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'left anchor', x0: 20, y0: 110, x1: 90, y1: 130 },
    { str: '𝑥 right anchor', x0: 230, y0: 110, x1: 300, y1: 130 },
  ], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans.text, 'left anchor $x$ right anchor');
});

test('unrecovered replacement characters do not create a partial table HTML patch', () => {
  const html = '<table><tr><td>Value �</td></tr></table>';
  const block = {
    type: 'table', blockId: 'page-1-block-9', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { html },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'Value �', x0: 0, y0: 0, x1: 900, y1: 100 },
  ], { coRepair: false });
  assert.equal(result.blocks[block.blockId], undefined);
  assert.equal(block.content.html, html);
});

test('overlapping split and ff-drop co-repair edits are applied only once', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-10', bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: { text: 'diferent word' },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'diferent-word different word', x0: 0, y0: 0, x1: 900, y1: 100 },
  ]);
  assert.equal(result.blocks[block.blockId].spans.text, 'diferentword');
});

test('second-pass recovery maps offsets after the first pass changes sequence lengths', () => {
  const block = {
    type: 'paragraph', blockId: 'page-1-block-14', bbox: [100, 100, 200, 200] as [number, number, number, number],
    content: {
      paragraph_content: [
        { type: 'text', content: 'alpha targetstart � targetmiddle ' },
        { type: 'text', content: 'betaprefix � betasuffix' },
      ],
    },
  };
  const result = repairPageBlocksWithPdfItems([block], [
    { str: 'alpha targetstart 𝑥 targetmiddle', x0: 110, y0: 110, x1: 190, y1: 130 },
    { str: 'betaprefix 𝑦 betasuffix', x0: 230, y0: 110, x1: 300, y1: 130 },
  ], { coRepair: false });
  assert.equal(result.blocks[block.blockId].spans['paragraph_content.0.content'], 'alpha targetstart $x$ targetmiddle ');
  assert.equal(result.blocks[block.blockId].spans['paragraph_content.1.content'], 'betaprefix $y$ betasuffix');
});

test('normalizePdfJsTextItems treats py as baseline on upright pages and computes exact rotated 90/270 geometry', () => {
  // 0-degree upright PDF page (600x800): viewport transform [1, 0, 0, -1, 0, 800].
  // Baseline at PDF (100, 700) maps to viewport (100, 100); 12pt ascent extends UP to y=88.
  const upright = normalizePdfJsTextItems(
    [{ str: 'Alpha', transform: [12, 0, 0, 12, 100, 700], width: 60, hasEOL: false }],
    [1, 0, 0, -1, 0, 800],
    600,
    800,
  );
  assert.equal(upright.length, 1);
  assert.ok(Math.abs(upright[0].x0 - (100 / 600) * 1000) < 1e-6);
  assert.ok(Math.abs(upright[0].x1 - (160 / 600) * 1000) < 1e-6);
  assert.ok(Math.abs(upright[0].y0 - (88 / 800) * 1000) < 1e-6, 'y0 must be ascender top above baseline');
  assert.ok(Math.abs(upright[0].y1 - (100 / 800) * 1000) < 1e-6, 'y1 must sit on baseline py');

  // 90-degree rotated page (mediaBox 600x800 -> viewport 800x600, transform [0, 1, 1, 0, 0, 0]).
  // Landscape horizontal-on-screen text: PDF transform [0, 12, -12, 0, 100, 200], width 60 ->
  // viewport baseline (200, 100) to (260, 100), ascender top at y=88.
  const rotated90Horizontal = normalizePdfJsTextItems(
    [{ str: 'left 𝑐 right', transform: [0, 12, -12, 0, 100, 200], width: 120, hasEOL: true }],
    [0, 1, 1, 0, 0, 0],
    800,
    600,
  );
  assert.equal(rotated90Horizontal.length, 1);
  assert.ok(Math.abs(rotated90Horizontal[0].x0 - (200 / 800) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated90Horizontal[0].x1 - (320 / 800) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated90Horizontal[0].y0 - (88 / 600) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated90Horizontal[0].y1 - (100 / 600) * 1000) < 1e-6);

  // Upright PDF text on a 90-degree rotated page reads vertically downward in viewport:
  // advance vector (0, 12), ascent vector (12, 0) -> x in [200, 212], y in [100, 160].
  const rotated90Vertical = normalizePdfJsTextItems(
    [{ str: 'Axis', transform: [12, 0, 0, 12, 100, 200], width: 60, hasEOL: false }],
    [0, 1, 1, 0, 0, 0],
    800,
    600,
  );
  assert.equal(rotated90Vertical.length, 1);
  assert.ok(Math.abs(rotated90Vertical[0].x0 - (200 / 800) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated90Vertical[0].x1 - (212 / 800) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated90Vertical[0].y0 - (100 / 600) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated90Vertical[0].y1 - (160 / 600) * 1000) < 1e-6);

  // 270-degree rotated page (viewport 800x600, transform [0, -1, -1, 0, 800, 600]).
  const rotated270Horizontal = normalizePdfJsTextItems(
    [{ str: 'Beta', transform: [0, -14, 14, 0, 500, 600], width: 80, hasEOL: false }],
    [0, -1, -1, 0, 800, 600],
    800,
    600,
  );
  assert.equal(rotated270Horizontal.length, 1);
  assert.ok(Math.abs(rotated270Horizontal[0].x0 - (200 / 800) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated270Horizontal[0].x1 - (280 / 800) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated270Horizontal[0].y0 - (86 / 600) * 1000) < 1e-6);
  assert.ok(Math.abs(rotated270Horizontal[0].y1 - (100 / 600) * 1000) < 1e-6);

  // End-to-end recovery on the 90-degree rotated page matches the exact block bbox.
  const rotatedBlock = {
    type: 'paragraph',
    blockId: 'page-1-block-rot90',
    bbox: [245, 140, 410, 175] as [number, number, number, number],
    content: { text: 'left \uFFFD right' },
  };
  const repaired = repairPageBlocksWithPdfItems([rotatedBlock], rotated90Horizontal, {
    pageIndex: 0,
    pageSize: [800, 600],
    coRepair: false,
  });
  assert.equal(repaired.stats.recoveredSlots, 1);
  assert.equal(repaired.blocks[rotatedBlock.blockId].spans.text, 'left $c$ right');
});

test('cross-span unapplied edits never double-count recoveredSlots or produce negative unrecoveredSlots', () => {
  // Leading combining macron in span 0 + replacement slot in span 1 makes the edit cross [7, 9]
  // across span boundary [0, 8) / [8, 16), so owner === -1 in both tight and wide passes.
  const crossAccentBlock = {
    type: 'paragraph',
    blockId: 'page-1-block-cross-accent',
    bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: {
      paragraph_content: [
        { type: 'text', content: 'prefix \u0304' },
        { type: 'text', content: '\uFFFD suffix' },
      ],
    },
  };
  const accentResult = repairPageBlocksWithPdfItems([crossAccentBlock], [
    { str: 'prefix 𝑥 suffix', x0: 0, y0: 0, x1: 900, y1: 100 },
  ], { coRepair: false });
  assert.equal(accentResult.stats.totalSlots, 1);
  assert.equal(accentResult.stats.recoveredSlots, 0);
  assert.equal(accentResult.stats.unrecoveredSlots, 1);
  assert.ok(accentResult.stats.unrecoveredSlots >= 0);
  assert.deepEqual(accentResult.blocks, {});

  // Cross-span co-repair split word must not count splitWordsFixed when owner < 0.
  const crossCoRepairBlock = {
    type: 'paragraph',
    blockId: 'page-1-block-cross-split',
    bbox: [0, 0, 1000, 1000] as [number, number, number, number],
    content: {
      paragraph_content: [
        { type: 'text', content: 'we compu ' },
        { type: 'text', content: 'tational work' },
      ],
    },
  };
  const coRepairResult = repairPageBlocksWithPdfItems([crossCoRepairBlock], [
    { str: 'we compu- tational work', x0: 0, y0: 0, x1: 900, y1: 100 },
  ]);
  assert.equal(coRepairResult.stats.splitWordsFixed, 0);
  assert.deepEqual(coRepairResult.blocks, {});
});

test('repairCoRepairText never fuses valid multi-word English phrases while still fixing genuine broken fragments', () => {
  const inlinePhrases = 'in real time for two dimensional high resolution full scale low speed open source steady state in flight tests';
  const inlinePdf = 'in real-time for two-dimensional high-resolution full-scale low-speed open-source steady-state in-flight tests';
  const inlineResult = repairCoRepairText(inlinePhrases, inlinePdf);
  assert.equal(inlineResult.text, inlinePhrases);
  assert.equal(inlineResult.splitWordsFixed, 0);
  assert.doesNotMatch(inlineResult.text, /\b(?:realtime|twodimensional|highresolution|fullscale|lowspeed|opensource|steadystate|inflight)\b/i);

  const lineBrokenPdf = 'in real- time for two- dimensional high- resolution full- scale models';
  const lineBrokenInput = 'in real time for two dimensional high resolution full scale models';
  const lineBrokenResult = repairCoRepairText(lineBrokenInput, lineBrokenPdf);
  assert.equal(lineBrokenResult.text, lineBrokenInput);
  assert.equal(lineBrokenResult.splitWordsFixed, 0);

  // Genuine broken word splits across line breaks still merge cleanly.
  const broken = repairCoRepairText(
    'the compu tational aero dynamic real ization was in tentionally checked',
    'the compu- tational aero- dynamic real- ization was in- tentionally checked',
  );
  assert.equal(broken.text, 'the computational aerodynamic realization was intentionally checked');
  assert.equal(broken.splitWordsFixed, 4);
});
