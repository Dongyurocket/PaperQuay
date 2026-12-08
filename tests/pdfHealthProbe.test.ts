import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import { evaluatePdfTextHealth, probePdfForMineruParse, selectProbePageIndices } from '../src/features/reader/pdfHealthProbe.ts';
import { assessMineruParseQuality } from '../src/features/reader/parseQuality.ts';
import { isMineruCacheManifest } from '../src/features/reader/documentReaderManifest.ts';
import type { MineruPage } from '../src/types/reader.ts';

const require = createRequire(import.meta.url);
const { extractLayoutTailMetadata } = require('../electron/backend/utils.cjs') as {
  extractLayoutTailMetadata: (bufferOrTailString: Buffer | string) => {
    mineruBackend?: string;
    mineruOcrEnable?: boolean;
    mineruVersion?: string;
  };
};

test('selectProbePageIndices samples all short PDFs and at most five spread-out pages', () => {
  assert.deepEqual(selectProbePageIndices(0), []);
  assert.deepEqual(selectProbePageIndices(3), [0, 1, 2]);
  assert.deepEqual(selectProbePageIndices(5), [0, 1, 2, 3, 4]);
  assert.deepEqual(selectProbePageIndices(20), [0, 1, 7, 13, 18]);
  assert.deepEqual(selectProbePageIndices(100), [0, 1, 35, 65, 98]);
});

test('probePdfForMineruParse safely returns null when PDF loading fails', async () => {
  assert.equal(await probePdfForMineruParse(new Uint8Array([1, 2, 3])), null);
});

test('evaluatePdfTextHealth distinguishes healthy English and Chinese text from scanned and damaged text layers', () => {
  const english = evaluatePdfTextHealth([`A healthy scientific paper contains enough extracted words and punctuation. ${'Methods and results remain readable. '.repeat(4)}`]);
  assert.equal(english.recommendedOcr, false);
  assert.equal(english.reasons.length, 0);

  const chineseWithEnglishCover = evaluatePdfTextHealth([
    'A long English cover page with title, authors, affiliations, abstract, and keywords.',
    `中文正文包含充分的研究背景、方法、实验结果与结论。${'本文采用实验方法验证模型性能。'.repeat(8)}`,
  ]);
  assert.equal(chineseWithEnglishCover.recommendedOcr, false);
  assert.ok(chineseWithEnglishCover.sampleText.includes('中文正文'));

  assert.deepEqual(evaluatePdfTextHealth(['tiny scanned text']).reasons, ['low-text-density']);

  const fffd = evaluatePdfTextHealth([`${'Reliable text '.repeat(8)}���`]);
  assert.equal(fffd.fffdCount, 3);
  assert.equal(fffd.recommendedOcr, true);
  assert.ok(fffd.reasons.includes('fffd-corrupted'));
});

test('evaluatePdfTextHealth detects exotic CMaps and dense PUA but leaves math alphabets in auto mode', () => {
  const latin = 'Normal Latin text remains readable. '.repeat(8);
  const exotic = evaluatePdfTextHealth([`${latin}\u0D80\u0900\u1200`]);
  assert.equal(exotic.exoticCmapCount, 3);
  assert.ok(exotic.reasons.includes('exotic-cmap'));

  const pua = evaluatePdfTextHealth([`${'A'.repeat(1000)}\uE001\uE002\uE003\uE004`]);
  assert.equal(pua.puaCount, 4);
  assert.ok(pua.puaRate >= 0.003);
  assert.ok(pua.reasons.includes('pua-heavy'));

  const mathAlpha = evaluatePdfTextHealth([`${'Readable academic prose. '.repeat(30)}𝑥𝑦𝛼𝛽𝜆`]);
  assert.equal(mathAlpha.mathAlphaCount, 5);
  assert.equal(mathAlpha.recommendedOcr, false);
});

test('assessMineruParseQuality compares raw and repaired non-decoration blocks', () => {
  const rawPages: MineruPage[] = [[
    { type: 'paragraph', content: { text: 'bad �\uF020 휂' } },
    { type: 'page_footer', content: { text: 'decoration �' } },
  ]];
  const currentPages: MineruPage[] = [[
    { type: 'paragraph', content: { text: 'bad � \u0D80\u0900\u1200 diferent' } },
    { type: 'page_footer', content: { text: 'decoration �' } },
  ]];
  const summary = assessMineruParseQuality(currentPages, {
    rawPages,
    pdfjsRecoveredSlots: 2,
  });
  assert.equal(summary.fffdRaw, 1);
  assert.equal(summary.fffdRemaining, 1);
  assert.equal(summary.fffdBlocks, 1);
  assert.equal(summary.puaRaw, 1);
  assert.equal(summary.puaRemaining, 0);
  assert.equal(summary.ucs2TruncFixed, 1);
  assert.equal(summary.exoticCmapCount, 3);
  assert.equal(summary.fDropCount, 1);
  assert.equal(summary.pdfjsRecoveredSlots, 2);
  assert.ok(Number.isFinite(Date.parse(summary.assessedAt)));
  assert.equal(assessMineruParseQuality([[
    { type: 'paragraph', content: { text: 'takeoff tradeoff effect efficiency' } },
  ]]).fDropCount, 0);
});

test('equation diagnostics prefer math_content and count a top-level equation once', () => {
  const summary = assessMineruParseQuality([[
    { type: 'equation', content: { type: 'equation', math_content: String.raw`\notACommand`, content: 'x' } },
    {
      type: 'paragraph',
      content: [{ type: 'equation_inline', math_content: String.raw`\notACommand`, content: 'x' }],
    },
  ]], { checkKatex: true });
  assert.equal(summary.katexDegradedCount, 2);
});

test('MinerU manifests accept legacy fields and additive parse quality metadata', () => {
  const legacy = { version: 1, documentKey: 'paper-1', pdfPath: 'D:/paper.pdf' };
  const enriched = {
    ...legacy,
    modelVersion: 'vlm',
    language: 'en',
    usedOcr: true,
    mineruBackend: 'hybrid',
    mineruOcrEnable: true,
    mineruVersion: '3.4.4',
    qualitySummary: {
      fffdRaw: 3,
      fffdRemaining: 1,
      fffdBlocks: 1,
      puaRaw: 2,
      puaRemaining: 0,
      ucs2TruncFixed: 1,
      exoticCmapCount: 0,
      fDropCount: 0,
      katexDegradedCount: 0,
      pdfjsRecoveredSlots: 2,
      assessedAt: new Date(0).toISOString(),
    },
  };
  assert.equal(isMineruCacheManifest(legacy), true);
  assert.equal(isMineruCacheManifest(enriched), true);
});

test('extractLayoutTailMetadata reads backend flags from only the final 512 bytes', () => {
  const layout = Buffer.from(`${'x'.repeat(900)}"_backend":"hybrid","_ocr_enable":false,"_version_name":"3.4.4"`);
  assert.deepEqual(extractLayoutTailMetadata(layout), {
    mineruBackend: 'hybrid',
    mineruOcrEnable: false,
    mineruVersion: '3.4.4',
  });
  assert.deepEqual(extractLayoutTailMetadata('{"_backend":"pipeline","_ocr_enable":true,"_version_name":"3.5.0"}'), {
    mineruBackend: 'pipeline',
    mineruOcrEnable: true,
    mineruVersion: '3.5.0',
  });
});
