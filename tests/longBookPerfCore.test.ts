import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import {
  estimateBlockHeight,
  expandVirtualWindowForSelection,
  extractBlockTextMetrics,
  getBlockTextMetrics,
  type BlockHeightEstimateInput,
  type BlockHeightEstimateOptions,
} from '../src/features/blocks/blockViewerWindow.ts';
import {
  LEGACY_MIGRATION_DONE_KEY,
  hasLegacyBlockReparseStorageEntries,
  markLegacyBlockReparseMigrationChecked,
} from '../src/services/blockReparseOverrides.ts';
import {
  EMPTY_MINERU_BLOCK_EDITS,
  applyMineruBlockEdits,
  applyMineruOutlineEdits,
  computeMineruBlockFingerprint,
  resolveMineruBlockEdits,
} from '../src/services/parseEdits.ts';
import {
  computeBlockFingerprintFromParts,
  fnv1a64Hex,
} from '../src/shared/parseEditFingerprint.cjs';
import {
  dehyphenateAndNormalizeTypography,
  dehyphenateLineBreaks,
  normalizeDisplayTypography,
  normalizeTextForSearch,
} from '../src/shared/typographyNormalize.cjs';
import type { PositionedMineruBlock } from '../src/types/reader.ts';
import {
  VirtualSizeIndex,
  areVirtualWindowsEqual,
  getVirtualOffset,
  resolveVirtualWindow,
} from '../src/utils/virtualWindow.ts';
import { transformSharedCjsForDev } from '../vite.sharedCjs.ts';

function referenceFnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;

  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * prime) & mask;
  }

  return hash.toString(16).padStart(16, '0');
}

function referenceEstimateBlockHeight(
  block: BlockHeightEstimateInput,
  options: BlockHeightEstimateOptions,
): number {
  const BASE_HEIGHTS: Record<string, number> = {
    title: 72,
    heading: 48,
    image: 280,
    table: 240,
    equation: 88,
    list: 96,
    caption: 44,
    code: 140,
    algorithm: 180,
    page_header: 36,
    page_footer: 36,
    page_number: 32,
    page_footnote: 40,
    page_aside_text: 40,
  };
  const VISUAL_BLOCK_TYPES = new Set(['image', 'table', 'equation']);
  const WIDE_CHAR_PATTERN = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

  const scale = Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 1;
  const compact = options.compactMode ? 0.86 : 1;
  const bilingual = options.bilingual && !VISUAL_BLOCK_TYPES.has(block.type) ? 1.65 : 1;

  let textAwareBase: number | null = null;
  const hasPlainText = typeof block.plainText === 'string';
  const hasTextLength = typeof block.textLength === 'number' && Number.isFinite(block.textLength);
  if (hasPlainText || hasTextLength) {
    let effectiveChars = 0;
    let explicitLineBreaks = 0;
    let valid = true;
    if (hasPlainText) {
      const trimmed = block.plainText!.trim();
      if (!trimmed) {
        valid = false;
      } else {
        const wideMatches = trimmed.match(WIDE_CHAR_PATTERN);
        const wideCount = wideMatches ? wideMatches.length : 0;
        effectiveChars = trimmed.length + wideCount * 0.85;
        explicitLineBreaks = (trimmed.match(/\n/g) ?? []).length;
      }
    } else {
      const len = Math.max(0, block.textLength!);
      if (len === 0) {
        valid = false;
      } else {
        effectiveChars = len;
      }
    }

    if (valid) {
      switch (block.type) {
        case 'paragraph':
        case 'list':
        case 'caption': {
          const charsPerLine = block.type === 'list' ? 56 : 64;
          const wrappedLines = Math.max(1, Math.ceil(effectiveChars / charsPerLine));
          const totalLines = Math.max(wrappedLines, explicitLineBreaks + 1);
          textAwareBase = Math.min(1200, Math.max(48, 24 + totalLines * 26.25));
          break;
        }
        case 'code':
        case 'algorithm': {
          const wrappedLines = Math.max(3, Math.ceil(effectiveChars / 66), explicitLineBreaks + 1);
          textAwareBase = Math.min(900, 44 + wrappedLines * 22);
          break;
        }
        case 'title':
        case 'heading': {
          const wrappedLines = Math.max(1, Math.ceil(effectiveChars / 42));
          textAwareBase = Math.min(240, 36 + wrappedLines * 32);
          break;
        }
        default:
          textAwareBase = null;
      }
    }
  }

  const base = textAwareBase ?? BASE_HEIGHTS[block.type] ?? 80;
  return Math.max(36, Math.round(base * scale * compact * bilingual));
}

function makeParagraphBlock(index: number, text?: string): PositionedMineruBlock {
  const pageIndex = Math.floor(index / 20);
  const blockIndex = index % 20;
  return {
    type: 'paragraph',
    content: {
      text:
        text ??
        `Section ${pageIndex + 1}.${blockIndex + 1}: Compressible inviscid flow obeys conservation of mass, momentum, and energy across oblique shock waves.`,
    },
    blockId: `page-${pageIndex + 1}-block-${blockIndex + 1}`,
    pageIndex,
    blockIndex,
  };
}

function createMemoryStorage(initialEntries: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initialEntries));
  let keyAccessCount = 0;
  return {
    get length() {
      return data.size;
    },
    get keyAccessCount() {
      return keyAccessCount;
    },
    key(index: number) {
      keyAccessCount += 1;
      const keys = Array.from(data.keys());
      return keys[index] ?? null;
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

test('VirtualSizeIndex matches resolveVirtualWindow and getVirtualOffset across edge cases and updates', () => {
  const empty = new VirtualSizeIndex(0);
  assert.equal(empty.getTotalSize(), 0);
  assert.equal(empty.getSize(0), 0);
  assert.equal(empty.getOffset(0), 0);
  assert.equal(empty.findIndexAtOffset(100), 0);
  assert.equal(empty.setSize(0, 50), false);
  assert.deepEqual(
    empty.resolveWindow({ scrollOffset: 0, viewportSize: 400, overscan: 4 }),
    { startIndex: 0, endIndex: 0, paddingStart: 0, paddingEnd: 0, totalSize: 0 },
  );

  // Include zero-sized items and varied heights.
  const sizes = [50, 0, 0, 80, 120, 0, 44, 300, 60, 0, 90, 50];
  const index = new VirtualSizeIndex(sizes.length, sizes);
  const getItemSize = (i: number) => sizes[i] ?? 0;

  assert.equal(index.length, sizes.length);
  assert.equal(index.getTotalSize(), sizes.reduce((sum, v) => sum + v, 0));

  for (let i = 0; i <= sizes.length; i += 1) {
    assert.equal(index.getOffset(i), getVirtualOffset(i, getItemSize));
  }

  // Exact findIndexAtOffset checks including zero-height runs and bounds.
  assert.equal(index.findIndexAtOffset(-10), 0);
  assert.equal(index.findIndexAtOffset(0), 0);
  assert.equal(index.findIndexAtOffset(49), 0);
  assert.equal(index.findIndexAtOffset(50), 3); // skips zero-sized indices 1 and 2
  assert.equal(index.findIndexAtOffset(129), 3);
  assert.equal(index.findIndexAtOffset(130), 4);
  assert.equal(index.findIndexAtOffset(99999), sizes.length - 1);

  const probeOffsets = [0, 1, 49, 50, 51, 130, 250, 500, 744, 794, 900];
  const probeViewports = [0, 1, 50, 200, 1000];
  const probeOverscans = [0, 2, 8];

  for (const scrollOffset of probeOffsets) {
    for (const viewportSize of probeViewports) {
      for (const overscan of probeOverscans) {
        const expected = resolveVirtualWindow({
          itemCount: sizes.length,
          getItemSize,
          scrollOffset,
          viewportSize,
          overscan,
        });
        const actual = index.resolveWindow({ scrollOffset, viewportSize, overscan });
        assert.equal(
          areVirtualWindowsEqual(actual, expected),
          true,
          `mismatch for scroll=${scrollOffset}, vp=${viewportSize}, overscan=${overscan}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
        );
      }
    }
  }

  // Mutate via setSize and verify O(log N) updates stay 100% consistent.
  assert.equal(index.setSize(3, 80), false); // unchanged
  assert.equal(index.setSize(-1, 100), false);
  assert.equal(index.setSize(sizes.length, 100), false);
  assert.equal(index.setSize(3, 180), true);
  sizes[3] = 180;
  assert.equal(index.setSize(1, 35), true);
  sizes[1] = 35;
  assert.equal(index.setSize(7, -20), true); // negative clamped to 0
  sizes[7] = 0;

  assert.equal(index.getTotalSize(), sizes.reduce((sum, v) => sum + v, 0));
  for (let i = 0; i <= sizes.length; i += 1) {
    assert.equal(index.getOffset(i), getVirtualOffset(i, getItemSize));
  }
  const mutatedExpected = resolveVirtualWindow({
    itemCount: sizes.length,
    getItemSize,
    scrollOffset: 200,
    viewportSize: 300,
    overscan: 3,
  });
  assert.deepEqual(
    index.resolveWindow({ scrollOffset: 200, viewportSize: 300, overscan: 3 }),
    mutatedExpected,
  );

  // Selection expansion using sizeIndex matches legacy getItemSize path.
  const expandedWithIndex = expandVirtualWindowForSelection({
    window: mutatedExpected,
    itemCount: sizes.length,
    getItemSize,
    sizeIndex: index,
    anchorRange: { minIndex: 0, maxIndex: 1 },
  });
  const expandedLegacy = expandVirtualWindowForSelection({
    window: mutatedExpected,
    itemCount: sizes.length,
    getItemSize,
    anchorRange: { minIndex: 0, maxIndex: 1 },
  });
  assert.deepEqual(expandedWithIndex, expandedLegacy);

  // Reset to a different size and verify.
  index.reset(5, (i) => (i + 1) * 20);
  assert.equal(index.length, 5);
  assert.equal(index.getTotalSize(), 300);
  assert.equal(index.getOffset(3), 120);
  assert.equal(index.findIndexAtOffset(120), 3);
});

test('VirtualSizeIndex resolves windows and updates 20,000 items in sub-millisecond per operation', () => {
  const count = 20_000;
  const t0 = performance.now();
  const index = new VirtualSizeIndex(count, (i) => 60 + ((i * 37) % 180));
  const buildMs = performance.now() - t0;

  const t1 = performance.now();
  let checksum = 0;
  for (let step = 0; step < 500; step += 1) {
    const scrollOffset = ((step * 7919) % Math.max(1, index.getTotalSize()));
    const win = index.resolveWindow({ scrollOffset, viewportSize: 900, overscan: 8 });
    checksum += win.startIndex + win.endIndex;
    index.setSize((step * 31) % count, 80 + (step % 120));
  }
  const opsMs = performance.now() - t1;

  assert.ok(checksum > 0);
  assert.ok(buildMs < 200, `expected 20k Fenwick build < 200ms, got ${buildMs.toFixed(2)}ms`);
  assert.ok(opsMs < 200, `expected 500 resolveWindow + 500 setSize < 200ms, got ${opsMs.toFixed(2)}ms`);
});

test('blockViewerWindow single-pass metrics and WeakMap cache match legacy heights across all block types', () => {
  const samples: BlockHeightEstimateInput[] = [
    { type: 'paragraph', plainText: 'Short English sentence.' },
    { type: 'paragraph', plainText: '   \t\u00a0\u3000\ufeff   ' },
    { type: 'paragraph', plainText: '\u3000中文段落包含全角标点（测试）与\n换行以及豈兼容汉字。\u00a0' },
    { type: 'list', plainText: '- Item 1\n- Item 2\n- Item 3\n- Item 4' },
    { type: 'caption', plainText: 'Figure 3.2: 机翼翼型升力系数随迎角变化曲线 (α = -5°..20°).' },
    { type: 'code', plainText: Array.from({ length: 18 }, (_, i) => `const v${i} = x[${i}] * 2;`).join('\n') },
    { type: 'algorithm', plainText: 'Input: mesh\nFor each cell:\n  update flux\nOutput: converged' },
    { type: 'title', plainText: 'Chapter 12: Compressible Flow Through Nozzles, Diffusers, and Wind Tunnels' },
    { type: 'heading', plainText: '3.4 亚音速与超音速边界层转捩分析' },
    { type: 'image', plainText: 'ignored visual caption text that must not affect image base height' },
    { type: 'table', plainText: 'col1 | col2\n1 | 2' },
    { type: 'equation', plainText: '$$\\nabla \\cdot (\\rho \\mathbf{u}) = 0$$' },
    { type: 'page_header', plainText: 'Fundamentals of Aerodynamics' },
    { type: 'paragraph', textLength: 420 },
    { type: 'paragraph', textLength: 0 },
    { type: 'paragraph' },
  ];

  const optionMatrix: BlockHeightEstimateOptions[] = [
    { scale: 1, compactMode: false, bilingual: false },
    { scale: 1.25, compactMode: true, bilingual: true },
    { scale: 0.9, compactMode: false, bilingual: true },
  ];

  for (const options of optionMatrix) {
    for (const sample of samples) {
      assert.equal(
        estimateBlockHeight(sample, options),
        referenceEstimateBlockHeight(sample, options),
        `height mismatch for type=${sample.type} options=${JSON.stringify(options)}`,
      );
    }
  }

  // Verify WeakMap caching and automatic invalidation on plainText replacement.
  const mutableBlock: BlockHeightEstimateInput = { type: 'paragraph', plainText: 'Short text.' };
  const firstMetrics = getBlockTextMetrics(mutableBlock);
  const secondMetrics = getBlockTextMetrics(mutableBlock);
  assert.equal(firstMetrics, secondMetrics, 'expected cached BlockTextMetrics reference');

  mutableBlock.plainText = '这是一个明显更长的中文段落，用来验证当同一块对象更新 plainText 时缓存能够自动失效并重新计算。';
  const updatedMetrics = getBlockTextMetrics(mutableBlock);
  assert.notEqual(updatedMetrics, firstMetrics);
  assert.equal(
    estimateBlockHeight(mutableBlock, optionMatrix[0]),
    referenceEstimateBlockHeight(mutableBlock, optionMatrix[0]),
  );

  // Verify precomputed scalar fields fast-path.
  const directText = 'Line one\nLine two 中文测试';
  const extracted = extractBlockTextMetrics(directText);
  assert.equal(
    estimateBlockHeight(
      {
        type: 'paragraph',
        effectiveChars: extracted.effectiveChars,
        explicitLineBreaks: extracted.explicitLineBreaks,
      },
      optionMatrix[0],
    ),
    estimateBlockHeight({ type: 'paragraph', plainText: directText }, optionMatrix[0]),
  );

  // 20,000-block benchmark: cached estimation completes very quickly.
  const blocks20k: BlockHeightEstimateInput[] = Array.from({ length: 20_000 }, (_, i) => ({
    type: i % 10 === 0 ? 'title' : i % 7 === 0 ? 'code' : 'paragraph',
    plainText:
      i % 2 === 0
        ? `Paragraph ${i}: Inviscid compressible flow around an airfoil at Mach 0.85 produces shock-induced separation.`
        : `第 ${i} 段：超临界翼型在跨声速来流条件下上表面激波位置随迎角显著变化。\n附注说明。`,
  }));

  const coldStart = performance.now();
  let sum1 = 0;
  for (let i = 0; i < blocks20k.length; i += 1) {
    sum1 += estimateBlockHeight(blocks20k[i], optionMatrix[0]);
  }
  const coldMs = performance.now() - coldStart;

  const warmStart = performance.now();
  let sum2 = 0;
  for (let i = 0; i < blocks20k.length; i += 1) {
    sum2 += estimateBlockHeight(blocks20k[i], optionMatrix[1]);
  }
  const warmMs = performance.now() - warmStart;

  assert.ok(sum1 > 0 && sum2 > 0);
  assert.ok(coldMs < 300, `expected 20k cold height estimate < 300ms, got ${coldMs.toFixed(2)}ms`);
  assert.ok(warmMs < 150, `expected 20k warm height estimate < 150ms, got ${warmMs.toFixed(2)}ms`);
});

test('fnv1a64Hex dual-32bit implementation is 100% bit-identical to BigInt reference and zero-require', () => {
  const code = readFileSync(new URL('../src/shared/parseEditFingerprint.cjs', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /\brequire\s*\(/);
  const transformed = transformSharedCjsForDev(code, '/src/shared/parseEditFingerprint.cjs');
  assert.ok(transformed?.includes('export {'));

  const vectors = [
    '',
    'a',
    'abc',
    '\u0000',
    '\u007f',
    '\u0080',
    '\uffff',
    '\u0000\uffff\u0000\uffff',
    'Hello, World! 1234567890',
    '空气动力学基础（John D. Anderson Jr.）第 12 章：跨声速与超声速流动',
    'Emoji & surrogates: 🚀🧪👨‍👩‍👧‍👦 𝛻⋅(𝜌𝒖)=0 𝐶𝐿',
    String.raw`$$\frac{\partial \rho}{\partial t} + \nabla \cdot (\rho \mathbf{V}) = 0$$`,
    'x'.repeat(65_536),
    '中文与ASCII混合_123_🚀_'.repeat(4_000),
  ];

  for (const input of vectors) {
    assert.equal(fnv1a64Hex(input), referenceFnv1a64Hex(input));
  }

  // Deterministic pseudo-random fuzz across full UTF-16 code unit range.
  let seed = 0x12345678;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let trial = 0; trial < 300; trial += 1) {
    const len = nextRand() % 256;
    let s = '';
    for (let i = 0; i < len; i += 1) {
      s += String.fromCharCode(nextRand() & 0xffff);
    }
    assert.equal(fnv1a64Hex(s), referenceFnv1a64Hex(s));
  }

  assert.equal(
    computeBlockFingerprintFromParts('table', 'Lift table', '<table><tr><td>1</td></tr></table>'),
    referenceFnv1a64Hex(['table', 'Lift table', '<table><tr><td>1</td></tr></table>'].join('\u0000')),
  );
});

test('typographyNormalize single-pass dehyphenateAndNormalizeTypography matches composed behavior and stays zero-require', () => {
  const code = readFileSync(new URL('../src/shared/typographyNormalize.cjs', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /\brequire\s*\(/);
  const transformed = transformSharedCjsForDev(code, '/src/shared/typographyNormalize.cjs');
  assert.ok(transformed?.includes('dehyphenateAndNormalizeTypography'));

  const cases = [
    'Plain English paragraph without special characters.',
    'aero-\ndynamics and coeficient with non- dimensionalization ﬁ ﬂ',
    'Cost is $100/kWh and diferent eficiency at $200/kWh with non- dimensionalization.',
    'Keep math $coeficient + aero-\ndynamics$ and code `non- dimensionalization` untouched.',
    'Link https://example.com/coeficient and DOI 10.1016/coeficient stay intact while eficiency fixes.',
    ' Bullet item\nshaft  thrust and K- SST with 휂 휎 and eV-\nTOL.',
    String.raw`\begin{equation}ﬁ aero-\ndynamics\end{equation} outside approxi-\nmation`,
  ];

  for (const input of cases) {
    const composed = normalizeDisplayTypography(dehyphenateLineBreaks(input));
    const singlePass = dehyphenateAndNormalizeTypography(input);
    assert.equal(singlePass, composed, `single-pass mismatch for input: ${input}`);
    assert.equal(normalizeDisplayTypography(singlePass), singlePass, 'output must be idempotent');
  }

  // Search normalization preserves math alphanumeric folding and noise stripping.
  assert.equal(normalizeTextForSearch('$𝐶ﬁ\u200B\u00AD\x01$ coeficient'), '$Cfi$ coefficient');
});

test('parseEdits short-circuits in O(1) for empty edits and fingerprints only K edited blocks when non-empty', () => {
  assert.equal(Object.isFrozen(EMPTY_MINERU_BLOCK_EDITS), true);
  assert.deepEqual(EMPTY_MINERU_BLOCK_EDITS, {});

  // Proxy that throws if ANY element of `blocks` is read — proves O(1) zero-iteration short-circuit.
  const throwingBlocks = new Proxy([] as PositionedMineruBlock[], {
    get(target, prop, receiver) {
      if (prop === 'length') return 20_000;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        throw new Error(`unexpected iteration of blocks[${prop}] on empty edits`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const resolvedEmpty = resolveMineruBlockEdits(throwingBlocks, {});
  assert.equal(resolvedEmpty.edits, EMPTY_MINERU_BLOCK_EDITS);
  assert.deepEqual(resolvedEmpty.staleBlockIds, []);

  const appliedEmpty = applyMineruBlockEdits(throwingBlocks, {});
  assert.equal(appliedEmpty.blocks, throwingBlocks, 'empty edits must preserve original blocks reference');
  assert.equal(appliedEmpty.appliedCount, 0);
  assert.equal(appliedEmpty.hiddenBlockIds.size, 0);
  assert.deepEqual(appliedEmpty.textOverrides, {});
  assert.deepEqual(appliedEmpty.staleBlockIds, []);

  const outlineItems = [
    { blockId: 'page-1-block-1', pageIndex: 0, level: 1, title: 'Intro' },
  ];
  assert.equal(applyMineruOutlineEdits(outlineItems, {}), outlineItems);

  // Non-empty edits with blockById: verify unedited blocks are never accessed or hashed.
  const blocks20k = Array.from({ length: 20_000 }, (_, i) => makeParagraphBlock(i));
  const targetA = blocks20k[500];
  const targetB = blocks20k[19_500];
  const blockById = new Map<string, PositionedMineruBlock>(blocks20k.map((b) => [b.blockId, b]));
  const edits = {
    [targetA.blockId]: { hash: computeMineruBlockFingerprint(targetA), text: 'Edited A' },
    [targetB.blockId]: { hash: '0'.repeat(16), deleted: true }, // stale
    'page-99999-block-1': { hash: 'a'.repeat(16), deleted: true }, // missing
  };

  const t0 = performance.now();
  const resolvedWithMap = resolveMineruBlockEdits(throwingBlocks, edits, blockById);
  const withMapMs = performance.now() - t0;

  assert.deepEqual(Object.keys(resolvedWithMap.edits), [targetA.blockId]);
  assert.deepEqual(resolvedWithMap.staleBlockIds.sort(), [targetB.blockId, 'page-99999-block-1'].sort());
  assert.ok(withMapMs < 50, `expected O(K) resolveMineruBlockEdits < 50ms, got ${withMapMs.toFixed(2)}ms`);

  // Without blockById: still produces identical result and only hashes matched blocks.
  const resolvedWithoutMap = resolveMineruBlockEdits(blocks20k, edits);
  assert.deepEqual(resolvedWithoutMap, resolvedWithMap);

  // When all edits are stale, returns frozen EMPTY_MINERU_BLOCK_EDITS.
  const allStale = resolveMineruBlockEdits(
    blocks20k,
    { [targetB.blockId]: { hash: '0'.repeat(16), deleted: true } },
    blockById,
  );
  assert.equal(allStale.edits, EMPTY_MINERU_BLOCK_EDITS);
  assert.deepEqual(allStale.staleBlockIds, [targetB.blockId]);
});

test('blockReparseOverrides legacy migration probe skips scanning after marker is set', () => {
  assert.equal(LEGACY_MIGRATION_DONE_KEY, 'paperquay:block-reparse:v1:migrated');

  assert.equal(hasLegacyBlockReparseStorageEntries(null), false);

  const emptyStorage = createMemoryStorage({ 'unrelated:key': '1' });
  assert.equal(hasLegacyBlockReparseStorageEntries(emptyStorage), false);
  assert.equal(emptyStorage.keyAccessCount, 1);

  const withLegacy = createMemoryStorage({
    'unrelated:key': '1',
    'paperquay:block-reparse:v1:deadbeef': '{"page-1-block-1":"fixed"}',
  });
  assert.equal(hasLegacyBlockReparseStorageEntries(withLegacy), true);

  // Mark checked -> subsequent checks short-circuit on LEGACY_MIGRATION_DONE_KEY without key() scan.
  markLegacyBlockReparseMigrationChecked(withLegacy);
  assert.equal(withLegacy.getItem(LEGACY_MIGRATION_DONE_KEY), '1');
  const keysBefore = withLegacy.keyAccessCount;
  assert.equal(hasLegacyBlockReparseStorageEntries(withLegacy), false);
  assert.equal(withLegacy.keyAccessCount, keysBefore, 'expected O(1) short-circuit via done key');

  // Done key alone is never mistaken for a legacy entry even if getItem returned null.
  const doneKeyOnly = createMemoryStorage({ [LEGACY_MIGRATION_DONE_KEY]: '' });
  assert.equal(hasLegacyBlockReparseStorageEntries(doneKeyOnly), false);

  // Throwing storage must fail safe without throwing.
  const brokenStorage = {
    get length(): number {
      throw new Error('storage disabled');
    },
    key(): string | null {
      throw new Error('storage disabled');
    },
    getItem(): string | null {
      throw new Error('storage disabled');
    },
    setItem(): void {
      throw new Error('quota exceeded');
    },
  };
  assert.equal(hasLegacyBlockReparseStorageEntries(brokenStorage), false);
  assert.doesNotThrow(() => markLegacyBlockReparseMigrationChecked(brokenStorage));
});
