import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import type { MineruPage, PositionedMineruBlock } from '../src/types/reader.ts';
import { VirtualSizeIndex, resolveVirtualWindow } from '../src/utils/virtualWindow.ts';
import { estimateBlockHeight, getBlockTextMetrics } from '../src/features/blocks/blockViewerWindow.ts';
import {
  applyMineruBlockEdits,
  computeMineruBlockFingerprint,
  resolveMineruBlockEdits,
} from '../src/services/parseEdits.ts';
import { hasLegacyBlockReparseStorageEntries } from '../src/services/blockReparseOverrides.ts';
import { clearKatexRenderCache, renderAcademicKatex } from '../src/utils/katexConfig.ts';
import { clearMarkdownNormalizeCache, normalizeMarkdownMath } from '../src/utils/markdown.ts';
import {
  ByteBudgetLruCache,
  DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
  chooseMountedReaderTabIds,
  estimateMineruParseBytes,
  estimatePdfDocumentBytes,
} from '../src/features/reader/readerResourceBudget.ts';
import { createThrottledTranslationCacheWriter } from '../src/features/reader/readerTranslationCache.ts';
import parseEditFingerprint from '../src/shared/parseEditFingerprint.cjs';
import typographyNormalize from '../src/shared/typographyNormalize.cjs';

const { fnv1a64Hex } = parseEditFingerprint;
const { dehyphenateAndNormalizeTypography, dehyphenateLineBreaks, normalizeDisplayTypography } = typographyNormalize;

function buildSyntheticLongBook(pageCount = 1100, blocksPerPage = 18): {
  pages: MineruPage[];
  blocks: PositionedMineruBlock[];
  blockById: Map<string, PositionedMineruBlock>;
} {
  const pages: MineruPage[] = [];
  const blocks: PositionedMineruBlock[] = [];
  const blockById = new Map<string, PositionedMineruBlock>();
  const sampleParagraph =
    'Consider an inviscid, incompressible irrotational flow over a thin airfoil at angle of attack $\\alpha$, '
    + 'where the velocity potential satisfies Laplace equation $\\nabla^2 \\phi = 0$ and the circulation '
    + 'around the lifting section determines lift per unit span $L\' = \\rho_\\infty V_\\infty \\Gamma$.';
  const sampleEquation =
    '\\frac{\\partial \\rho}{\\partial t} + \\nabla \\cdot (\\rho \\mathbf{V}) = 0, \\quad '
    + 'p + \\frac{1}{2}\\rho V^2 = p_0';

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const pageBlocks: MineruPage = [];
    for (let blockIndex = 0; blockIndex < blocksPerPage; blockIndex += 1) {
      const id = `p${pageIndex}_b${blockIndex}`;
      const isHeading = blockIndex === 0 && pageIndex % 10 === 0;
      const isEquation = blockIndex % 6 === 3;
      const type = isHeading ? 'title' : isEquation ? 'equation' : 'paragraph';
      const text = isHeading
        ? `Chapter ${Math.floor(pageIndex / 10) + 1}. Aerodynamic Theory Section ${pageIndex + 1}`
        : isEquation
          ? sampleEquation
          : `${sampleParagraph} (Page ${pageIndex + 1}, Block ${blockIndex + 1})`;
      const baseBlock = {
        type,
        bbox: [80, 60 + blockIndex * 48, 920, 102 + blockIndex * 48] as [number, number, number, number],
        content: isEquation
          ? { math_content: text }
          : { text },
      };
      pageBlocks.push(baseBlock);
      const positioned: PositionedMineruBlock = {
        ...baseBlock,
        blockId: id,
        pageIndex,
        blockIndex,
      };
      blocks.push(positioned);
      blockById.set(id, positioned);
    }
    pages.push(pageBlocks);
  }

  return { pages, blocks, blockById };
}

test('Long-book 1,100-page (~20,000 blocks) end-to-end performance benchmark', async () => {
  const { pages, blocks, blockById } = buildSyntheticLongBook(1100, 18); // 19,800 blocks
  const plainTexts = blocks.map((block) =>
    typeof block.content === 'object' && block.content && 'text' in block.content
      ? String((block.content as { text?: unknown }).text ?? '')
      : String((block.content as { math_content?: unknown })?.math_content ?? ''),
  );

  // 1. VirtualSizeIndex vs legacy O(N) resolveVirtualWindow across 60 scroll frames + 20 resize updates
  const estimateInputs = blocks.map((block, index) => ({
    type: block.type,
    plainText: plainTexts[index],
  }));
  const estimateOptions = { scale: 1, compactMode: false, bilingual: false };
  const tBuildStart = performance.now();
  const sizeIndex = new VirtualSizeIndex(blocks.length, (i) => {
    const metrics = getBlockTextMetrics(estimateInputs[i]);
    return estimateBlockHeight(
      {
        type: estimateInputs[i].type,
        plainText: estimateInputs[i].plainText,
        effectiveChars: metrics?.effectiveChars,
        explicitLineBreaks: metrics?.explicitLineBreaks,
      },
      estimateOptions,
    );
  });
  const buildIndexMs = performance.now() - tBuildStart;

  const tScrollStart = performance.now();
  for (let frame = 0; frame < 60; frame += 1) {
    const scrollOffset = frame * 18000;
    const win = sizeIndex.resolveWindow({ scrollOffset, viewportSize: 900, overscan: 8 });
    assert.ok(win.endIndex >= win.startIndex);
  }
  const scroll60FramesMs = performance.now() - tScrollStart;

  const tJumpStart = performance.now();
  const offsetAt18000 = sizeIndex.getOffset(18000);
  sizeIndex.setSize(18000, 240);
  const resolvedJump = sizeIndex.resolveWindow({ scrollOffset: offsetAt18000, viewportSize: 900, overscan: 8 });
  const jumpAndResizeMs = performance.now() - tJumpStart;
  assert.ok(resolvedJump.startIndex <= 18000 && resolvedJump.endIndex >= 18000);

  // Compare one legacy O(N) resolveVirtualWindow call
  const tLegacyStart = performance.now();
  const legacyWin = resolveVirtualWindow({
    itemCount: blocks.length,
    getItemSize: (i) => estimateBlockHeight(
      { type: estimateInputs[i].type, plainText: estimateInputs[i].plainText },
      estimateOptions,
    ),
    scrollOffset: offsetAt18000,
    viewportSize: 900,
    overscan: 8,
  });
  const legacySingleFrameMs = performance.now() - tLegacyStart;
  assert.ok(legacyWin.endIndex > legacyWin.startIndex);

  // 2. parseEdits O(1) zero-edit short-circuit & O(K) 5-edit resolution
  const tZeroEditsStart = performance.now();
  const zeroResolved = resolveMineruBlockEdits(blocks, {}, blockById);
  const zeroApplied = applyMineruBlockEdits(blocks, {});
  const zeroEditsMs = performance.now() - tZeroEditsStart;
  assert.equal(zeroApplied.blocks, blocks);
  assert.equal(Object.keys(zeroResolved.edits).length, 0);

  const sampleEdits = Object.fromEntries(
    [0, 5000, 10000, 15000, 19000].map((idx) => [
      blocks[idx].blockId,
      { hash: computeMineruBlockFingerprint(blocks[idx]), text: `Edited block ${idx}` },
    ]),
  );
  const tFiveEditsStart = performance.now();
  const fiveResolved = resolveMineruBlockEdits(blocks, sampleEdits, blockById);
  const fiveEditsMs = performance.now() - tFiveEditsStart;
  assert.equal(Object.keys(fiveResolved.edits).length, 5);

  // 3. Dual-32bit FNV-1a across all 19,800 blocks
  const tHashStart = performance.now();
  let lastHash = '';
  for (let i = 0; i < plainTexts.length; i += 1) {
    lastHash = fnv1a64Hex(plainTexts[i]);
  }
  const hash20kMs = performance.now() - tHashStart;
  assert.equal(lastHash.length, 16);

  // 4. Legacy localStorage migration prefix check
  const fakeStorage = {
    length: 25,
    key: (idx: number) => `paperquay:setting:${idx}`,
    getItem: () => null,
  };
  const tLegacyCheckStart = performance.now();
  const hasLegacy = hasLegacyBlockReparseStorageEntries(fakeStorage);
  const legacyCheckMs = performance.now() - tLegacyCheckStart;
  assert.equal(hasLegacy, false);

  // 5. Single-pass typography vs composed pass parity & speed
  const sampleHyphenated = 'Aerody-\nnamic ef-\nfects on incompres-\nsible flow around airfoils.';
  assert.equal(
    dehyphenateAndNormalizeTypography(sampleHyphenated),
    normalizeDisplayTypography(dehyphenateLineBreaks(sampleHyphenated)),
  );

  // 6. KaTeX & Markdown LRU cache speedup on scroll-back
  clearKatexRenderCache();
  clearMarkdownNormalizeCache();
  const equations = Array.from({ length: 120 }, (_, i) => `\\int_0^{${i + 1}} \\rho V^2 \\, dx = C_L^{(${i})}`);
  const tKatexColdStart = performance.now();
  for (const eq of equations) renderAcademicKatex(eq, { displayMode: true });
  const katexColdMs = performance.now() - tKatexColdStart;
  const tKatexWarmStart = performance.now();
  for (const eq of equations) renderAcademicKatex(eq, { displayMode: true });
  const katexWarmMs = performance.now() - tKatexWarmStart;

  const mdSamples = Array.from({ length: 120 }, (_, i) => `Section ${i}: lift $L = \\frac{1}{2} \\rho V^2 S C_L$ holds.`);
  const tMdColdStart = performance.now();
  for (const md of mdSamples) normalizeMarkdownMath(md);
  const mdColdMs = performance.now() - tMdColdStart;
  const tMdWarmStart = performance.now();
  for (const md of mdSamples) normalizeMarkdownMath(md);
  const mdWarmMs = performance.now() - tMdWarmStart;

  // 7. Resource budget: 1,100-page MineruPage[] bytes + 256MB tab cap + pdfDocCache keepAtLeastOne
  const mineruBytes = estimateMineruParseBytes(pages);
  const pdfBytes = estimatePdfDocumentBytes({ numPages: 1100 });
  assert.ok(mineruBytes > 10 * 1024 * 1024, `expected >10MB MineruPage[] estimate, got ${mineruBytes}`);
  assert.ok(pdfBytes > DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES, '1100-page PDF exceeds 96MB budget');

  const mounted = chooseMountedReaderTabIds({
    readerTabIds: ['tab-book-1', 'tab-book-2'],
    activeTabId: 'tab-book-2',
    recentTabIds: ['tab-book-2', 'tab-book-1'],
    tabByteEstimates: {
      'tab-book-1': pdfBytes + mineruBytes,
      'tab-book-2': pdfBytes + mineruBytes,
    },
  });
  assert.deepEqual(mounted, ['tab-book-2']);

  const docCache = new ByteBudgetLruCache<{ id: string }>({
    maxBytes: DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
    computeBytes: () => pdfBytes,
    keepAtLeastOne: true,
  });
  docCache.set('aero-1100', { id: 'aero-1100' });
  docCache.pinKey('aero-1100');
  assert.ok(docCache.get('aero-1100'), '1,100-page active PDF stays cached with keepAtLeastOne + pinKey');

  // 8. Translation cache throttled flush write-amplification reduction across 500 batches (5,000 blocks)
  let diskWrites = 0;
  let totalWrittenBytes = 0;
  let stored = '';
  const writer = createThrottledTranslationCacheWriter({
    item: {
      itemKey: 'aero-1100',
      title: 'Fundamentals of Aerodynamics',
      creators: 'John D. Anderson Jr.',
      year: '2024',
      itemType: 'book',
      source: 'native-library',
      workspaceId: 'native-library:aero-1100',
      groupKey: 'native-library:aero-1100',
      localPdfPath: 'C:/tmp/aero.pdf',
    },
    mineruCacheDir: 'C:/tmp/mineru-cache',
    sourceLanguage: 'en',
    targetLanguage: 'zh-CN',
    flushIntervalMs: 60_000,
    flushBlockThreshold: 100,
    readText: async () => stored || null,
    writeText: async (_path, content) => {
      diskWrites += 1;
      totalWrittenBytes += content.length;
      stored = content;
    },
  });
  for (let batch = 0; batch < 500; batch += 1) {
    const delta: Record<string, string> = {};
    for (let k = 0; k < 10; k += 1) {
      const idx = batch * 10 + k;
      delta[`p${Math.floor(idx / 18)}_b${idx % 18}`] = `翻译块 ${idx}`;
    }
    await writer.enqueue(delta);
  }
  await writer.flush();
  writer.dispose();
  assert.ok(diskWrites <= 55, `expected <=55 coalesced writes for 500 batches, got ${diskWrites}`);

  // Assertions ensuring performance regressions fail CI
  assert.ok(scroll60FramesMs < 25, `60 scroll frames took ${scroll60FramesMs.toFixed(2)}ms (expected <25ms)`);
  assert.ok(jumpAndResizeMs < 5, `jump+resize took ${jumpAndResizeMs.toFixed(2)}ms (expected <5ms)`);
  assert.ok(zeroEditsMs < 2, `zero-edit resolve took ${zeroEditsMs.toFixed(2)}ms (expected <2ms)`);
  assert.ok(fiveEditsMs < 5, `5-edit resolve took ${fiveEditsMs.toFixed(2)}ms (expected <5ms)`);
  assert.ok(legacyCheckMs < 2, `legacy key check took ${legacyCheckMs.toFixed(2)}ms (expected <2ms)`);
  assert.ok(katexWarmMs < katexColdMs, `KaTeX LRU warm (${katexWarmMs.toFixed(2)}ms) should beat cold (${katexColdMs.toFixed(2)}ms)`);
  assert.ok(mdWarmMs < mdColdMs, `Markdown LRU warm (${mdWarmMs.toFixed(2)}ms) should beat cold (${mdColdMs.toFixed(2)}ms)`);

  console.log(JSON.stringify({
    blocks: blocks.length,
    buildIndexMs: Number(buildIndexMs.toFixed(2)),
    scroll60FramesMs: Number(scroll60FramesMs.toFixed(3)),
    scrollPerFrameMs: Number((scroll60FramesMs / 60).toFixed(4)),
    legacySingleFrameMs: Number(legacySingleFrameMs.toFixed(2)),
    jumpAndResizeMs: Number(jumpAndResizeMs.toFixed(3)),
    zeroEditsMs: Number(zeroEditsMs.toFixed(4)),
    fiveEditsMs: Number(fiveEditsMs.toFixed(3)),
    hash20kMs: Number(hash20kMs.toFixed(2)),
    legacyCheckMs: Number(legacyCheckMs.toFixed(4)),
    katexColdMs: Number(katexColdMs.toFixed(2)),
    katexWarmMs: Number(katexWarmMs.toFixed(3)),
    mdColdMs: Number(mdColdMs.toFixed(2)),
    mdWarmMs: Number(mdWarmMs.toFixed(3)),
    mineruEstimateMB: Number((mineruBytes / (1024 * 1024)).toFixed(1)),
    pdfEstimateMB: Number((pdfBytes / (1024 * 1024)).toFixed(1)),
    translationBatches: 500,
    translationDiskWrites: diskWrites,
    translationTotalWrittenKB: Number((totalWrittenBytes / 1024).toFixed(1)),
  }));
});
