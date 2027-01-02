import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, PDFHexString, PDFName, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const {
  createPaperRagLock,
  guardRagIndexCommands,
  isInsidePaperRagLock,
} = require('../electron/backend/ragMembership.cjs');
const {
  DOC_TYPES,
  MAX_OUTLINE_NODES,
  NODE_ROLES,
  NODE_SUB_ROLES,
  buildDocumentOutlineTree,
  chunkTitlesForTier4Arbitration,
  classifySectionSubRole,
  evaluatePdfOutlineTrust,
  formatCompactTitleList,
  inferDocTypeFromEvidence,
  mergeTier4WindowResults,
  normalizeDocType,
  verifyTier4TocEntries,
} = require('../src/shared/longDocOutline.cjs');
const {
  buildMineruHeadings,
  buildMineruTableBboxes,
} = require('../src/shared/ragChunker.cjs');
const {
  detectTocPageRanges,
  parseAndAlignPrintedToc,
  parsePrintedTocEntries,
} = require('../electron/backend/rag/printedTocParser.cjs');
const {
  extractFrontPagesVisualLines,
  extractPdfOutlineAndLabels,
  extractStructureInputsForDocument,
} = require('../electron/backend/pdfStructureExtractor.cjs');

function makeTempDir(prefix: string): string {
  const root = path.resolve(import.meta.dirname, '../.tmp-work');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(path.join(root, `hybrid-outline-${prefix}-`));
}

function cleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch {
    // Windows SQLite handle release grace.
  }
}

async function createTestPdf(
  filePath: string,
  pageLines: string[][],
  options: { withNestedOutline?: boolean } = {},
): Promise<void> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  for (const lines of pageLines) {
    const page = doc.addPage([595, 842]);
    lines.forEach((line, idx) => {
      page.drawText(line, { x: 54, y: 780 - idx * 18, size: 11, font });
    });
  }

  if (options.withNestedOutline && pageLines.length >= 6) {
    const pages = doc.getPages();
    const ctx = doc.context;
    const outlinesRef = ctx.nextRef();
    const ch1Ref = ctx.nextRef();
    const sec11Ref = ctx.nextRef();
    const sec12Ref = ctx.nextRef();
    const ch2Ref = ctx.nextRef();
    const sec21Ref = ctx.nextRef();
    const ch3Ref = ctx.nextRef();

    ctx.assign(sec11Ref, ctx.obj({
      Title: PDFHexString.fromText('1.1 Momentum Theory'),
      Parent: ch1Ref,
      Next: sec12Ref,
      Dest: ctx.obj([pages[0].ref, PDFName.of('Fit')]),
    }));
    ctx.assign(sec12Ref, ctx.obj({
      Title: PDFHexString.fromText('1.2 Blade Element Model'),
      Parent: ch1Ref,
      Prev: sec11Ref,
      Dest: ctx.obj([pages[1].ref, PDFName.of('Fit')]),
    }));
    ctx.assign(ch1Ref, ctx.obj({
      Title: PDFHexString.fromText('Chapter 1: Rotor Aerodynamics'),
      Parent: outlinesRef,
      Next: ch2Ref,
      First: sec11Ref,
      Last: sec12Ref,
      Count: 2,
      Dest: ctx.obj([pages[0].ref, PDFName.of('Fit')]),
    }));
    ctx.assign(sec21Ref, ctx.obj({
      Title: PDFHexString.fromText('2.1 FWH Integral'),
      Parent: ch2Ref,
      Dest: ctx.obj([pages[2].ref, PDFName.of('Fit')]),
    }));
    ctx.assign(ch2Ref, ctx.obj({
      Title: PDFHexString.fromText('Chapter 2: Aeroacoustics'),
      Parent: outlinesRef,
      Prev: ch1Ref,
      Next: ch3Ref,
      First: sec21Ref,
      Last: sec21Ref,
      Count: 1,
      Dest: ctx.obj([pages[2].ref, PDFName.of('Fit')]),
    }));
    ctx.assign(ch3Ref, ctx.obj({
      Title: PDFHexString.fromText('Chapter 3: Validation'),
      Parent: outlinesRef,
      Prev: ch2Ref,
      Dest: ctx.obj([pages[4].ref, PDFName.of('Fit')]),
    }));
    ctx.assign(outlinesRef, ctx.obj({
      Type: PDFName.of('Outlines'),
      First: ch1Ref,
      Last: ch3Ref,
      Count: 6,
    }));
    doc.catalog.set(PDFName.of('Outlines'), outlinesRef);
  }

  writeFileSync(filePath, await doc.save());
}

// ===========================================================================
// Architectural Red Lines
// ===========================================================================

test('Red Lines: zero require() in longDocOutline.cjs, zero forbidden markers in pdfStructureExtractor.cjs, locked enums', () => {
  const outlineSrc = readFileSync(path.resolve('src/shared/longDocOutline.cjs'), 'utf8');
  assert.doesNotMatch(outlineSrc, /\brequire\s*\(/, 'longDocOutline.cjs must have ZERO require() calls');

  const extractorSrc = readFileSync(path.resolve('electron/backend/pdfStructureExtractor.cjs'), 'utf8');
  const forbiddenMarkers = [
    ['node_modules', 'electron', 'index.js'].join('/'),
    ['Downloading', 'Electron', 'binary'].join(' '),
    ['node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs'].join('/'),
    ['node_modules', 'pdfjs-dist', 'build', 'pdf.mjs'].join('/'),
  ];
  for (const marker of forbiddenMarkers) {
    assert.equal(
      extractorSrc.includes(marker),
      false,
      `pdfStructureExtractor.cjs must NEVER contain forbidden marker "${marker}"`,
    );
  }

  const tocSrc = readFileSync(path.resolve('electron/backend/rag/printedTocParser.cjs'), 'utf8');
  assert.doesNotMatch(tocSrc, /pdfjs|pdfStructureExtractor/i, 'printedTocParser.cjs must have zero PDF.js dependency');

  assert.deepEqual([...DOC_TYPES], ['paper', 'thesis', 'textbook', 'report', 'manual']);
  assert.deepEqual([...NODE_ROLES], ['front_matter', 'body', 'appendix', 'references', 'index']);
  assert.equal(MAX_OUTLINE_NODES, 5000);
  assert.deepEqual(
    [...NODE_SUB_ROLES],
    ['cover_copyright', 'marketing_front', 'formula_sheet', 'preface_abstract', 'toc_echo', 'exercises', 'standard_body'],
  );
});

// ===========================================================================
// T2-1: Tier 1 Garbage Bookmark Gate + FULL / SKELETON / IGNORE + D21
// ===========================================================================

test('T2-1: evaluatePdfOutlineTrust blocks scanner codes, .tif paths, wrapper roots, flat per-page, and classifies FULL vs SKELETON', () => {
  // 1. Raymer .tif paths -> IGNORE
  const raymerOutline = Array.from({ length: 120 }, (_, i) => ({
    title: `J:\\Raymer AD\\out\\raymer1 - ${String(i + 1).padStart(4, '0')}_2R.tif`,
    pageNumber: i + 1,
    items: [],
  }));
  const raymerTrust = evaluatePdfOutlineTrust(raymerOutline, 1096);
  assert.equal(raymerTrust.trust, 'IGNORE');
  assert.equal(raymerTrust.rejectionReason, 'file_path_bookmarks');

  // 2. 方宝瑞 hw000..hw999 scanner codes -> IGNORE
  const fangOutline = [
    {
      title: '1114',
      pageNumber: 1,
      items: Array.from({ length: 80 }, (_, i) => ({
        title: `hw${String(i).padStart(3, '0')}`,
        pageNumber: i + 1,
        items: [],
      })),
    },
    { title: '未标题.PDF.pdf', pageNumber: 1001, items: [] },
  ];
  const fangTrust = evaluatePdfOutlineTrust(fangOutline, 1350);
  assert.equal(fangTrust.trust, 'IGNORE');
  assert.equal(fangTrust.rejectionReason, 'scan_code_bookmarks');

  // 3. Filename wrapper roots holding >50 meaningful child nodes -> IGNORE
  const wrapperOutline = [
    {
      title: 'book_export_final.pdf',
      pageNumber: 1,
      items: Array.from({ length: 60 }, (_, i) => ({
        title: `Topic Segment ${i + 1} Aerodynamics`,
        pageNumber: i * 5 + 1,
        items: [],
      })),
    },
  ];
  const wrapperTrust = evaluatePdfOutlineTrust(wrapperOutline, 350);
  assert.equal(wrapperTrust.trust, 'IGNORE');
  assert.equal(wrapperTrust.rejectionReason, 'filename_wrapper_roots');

  // 3b. Single-template convergence on non-structural word (>= 50%) -> IGNORE
  const converged = Array.from({ length: 12 }, (_, i) => ({
    title: `Record Alpha ${i + 1}`,
    pageNumber: i * 4 + 1,
    items: [],
  }));
  assert.equal(evaluatePdfOutlineTrust(converged, 60).trust, 'IGNORE');
  assert.equal(evaluatePdfOutlineTrust(converged, 60).rejectionReason, 'single_template_convergence');

  // 4. Flat per-page bookmarks (>= 85% of pageCount at depth 1) with distinct titles -> IGNORE
  const topics = ['Momentum', 'Vortex', 'Acoustics', 'Aeroelastic', 'Hover', 'Cruise', 'Transition', 'Propulsion', 'Battery', 'Thermal'];
  const subtopics = ['Analysis', 'Formulation', 'Experiment', 'Validation', 'Optimization'];
  const flatPerPage = Array.from({ length: 46 }, (_, i) => ({
    title: `${topics[i % topics.length]} ${subtopics[Math.floor(i / topics.length) % subtopics.length]} Overview ${i + 1}`,
    pageNumber: i + 1,
    items: [],
  }));
  const flatTrust = evaluatePdfOutlineTrust(flatPerPage, 50);
  assert.equal(flatTrust.trust, 'IGNORE');
  assert.equal(flatTrust.rejectionReason, 'flat_per_page_bookmarks');

  // 5. Out-of-order > 20% -> IGNORE
  const scrambled = [
    { title: 'Chapter 1: Intro', pageNumber: 50, items: [] },
    { title: 'Chapter 2: Methods', pageNumber: 10, items: [] },
    { title: 'Chapter 3: Results', pageNumber: 40, items: [] },
    { title: 'Chapter 4: Discussion', pageNumber: 5, items: [] },
    { title: 'Chapter 5: Conclusion', pageNumber: 60, items: [] },
  ];
  assert.equal(evaluatePdfOutlineTrust(scrambled, 70).trust, 'IGNORE');
  assert.equal(evaluatePdfOutlineTrust(scrambled, 70).rejectionReason, 'out_of_order_pages');

  // 6. < 3 entries -> IGNORE (`too_few_entries`)
  const tooFew = evaluatePdfOutlineTrust([
    { title: 'Chapter 1: One', pageNumber: 1, items: [] },
    { title: 'Chapter 2: Two', pageNumber: 20, items: [] },
  ], 40);
  assert.equal(tooFew.trust, 'IGNORE');
  assert.equal(tooFew.rejectionReason, 'too_few_entries');

  // 7. Clean multi-level textbook bookmarks -> FULL
  const cleanTextbook = Array.from({ length: 8 }, (_, ch) => ({
    title: `Chapter ${ch + 1}: Core Subject ${ch + 1}`,
    pageNumber: ch * 20 + 1,
    items: [
      { title: `${ch + 1}.1 Foundations`, pageNumber: ch * 20 + 1, items: [] },
      { title: `${ch + 1}.2 Applications`, pageNumber: ch * 20 + 10, items: [] },
    ],
  }));
  const fullTrust = evaluatePdfOutlineTrust(cleanTextbook, 160);
  assert.equal(fullTrust.trust, 'FULL');
  assert.equal(fullTrust.rejectionReason, null);

  // 8. Coarse single-level chapters -> SKELETON grafts MinerU subsections inside chapter bounds!
  const skeletonOutline = [
    { title: 'Chapter 1: Momentum Theory', pageNumber: 1, items: [] },
    { title: 'Chapter 2: Blade Element Theory', pageNumber: 21, items: [] },
    { title: 'Chapter 3: Aeroacoustics', pageNumber: 41, items: [] },
    { title: 'Chapter 4: Flight Testing', pageNumber: 61, items: [] },
  ];
  assert.equal(evaluatePdfOutlineTrust(skeletonOutline, 80).trust, 'SKELETON');

  const graftedTree = buildDocumentOutlineTree({
    pageCount: 80,
    pdfOutline: skeletonOutline,
    mineruHeadings: [
      { title: '1.1 Actuator Disk', pageIndex: 2, level: 2 },
      { title: '1.2 Hover Power', pageIndex: 10, level: 2 },
      { title: '2.1 Airfoil Polars', pageIndex: 24, level: 2 },
      { title: '3.1 FWH Analogy', pageIndex: 45, level: 2 },
    ],
  });
  assert.equal(graftedTree.structureSource, 'pdf_outline');
  assert.equal(graftedTree.structureTier, 'tier1_pdf_outline_skeleton');
  const ch1 = graftedTree.nodes.find((n: any) => n.title === 'Chapter 1: Momentum Theory');
  const sec11 = graftedTree.nodes.find((n: any) => n.title === '1.1 Actuator Disk');
  const sec21 = graftedTree.nodes.find((n: any) => n.title === '2.1 Airfoil Polars');
  assert.ok(ch1 && sec11 && sec21);
  assert.equal(sec11.parentNodeId, ch1.nodeId);
  assert.equal(sec11.depth, 2);
  assert.equal(sec21.parentNodeId, graftedTree.nodes.find((n: any) => n.title === 'Chapter 2: Blade Element Theory')?.nodeId);
});

test('T2-1 (D21): omitting pdfOutline preserves native outline, while passing real garbage bookmarks safely upgrades to Tier 2/3', (t) => {
  const dir = makeTempDir('d21');
  t.after(() => cleanupDir(dir));

  const ragStore = createRagStore(
    { ragDatabasePath: path.join(dir, 'rag.db') },
    { deferVectorBackfill: true, deferStructureBackfill: true },
  );
  t.after(() => ragStore.close());

  const documentKey = 'paper_d21_upgrade';
  const sourceType = 'mineru-markdown';
  const chunks = [
    { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, sectionPath: ['Chapter 1: Introduction'], text: 'Intro body.', embedding: [1, 0, 0, 0] },
    { chunkId: 'c1', chunkIndex: 1, pageIndex: 10, sectionPath: ['Chapter 2: Aerodynamics'], text: 'Aero body.', embedding: [0, 1, 0, 0] },
    { chunkId: 'c2', chunkIndex: 2, pageIndex: 20, sectionPath: ['Chapter 3: Acoustics'], text: 'Acoustics body.', embedding: [0, 0, 1, 0] },
    { chunkId: 'c3', chunkIndex: 3, pageIndex: 30, sectionPath: ['Chapter 4: Experiments'], text: 'Exp body.', embedding: [0, 0, 0, 1] },
  ];

  ragStore.indexDocument({
    documentKey,
    title: 'Rotorcraft Design',
    sourceType,
    sourceSignature: 'sig-d21',
    embeddingModelKey: 'test-4d',
    totalChunkCount: chunks.length,
    pageCount: 40,
    pdfOutline: [
      { title: 'Chapter 1: Native Intro', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Native Aero', pageNumber: 11, items: [] },
      { title: 'Chapter 3: Native Acoustics', pageNumber: 21, items: [] },
      { title: 'Chapter 4: Native Exp', pageNumber: 31, items: [] },
    ],
    chunks,
  });

  // 1. Omitting pdfOutline -> D21 strictly returns `preserved_native_outline`
  const preserved = ragStore.refreshDocumentStructure({ documentKey, sourceType, pageCount: 40 });
  assert.equal(preserved.status, 'preserved_native_outline');

  // 2. Passing raw garbage scanner bookmarks (hw000..hw039) + clean MinerU headings -> Tier 1 IGNORE -> upgrades cleanly!
  const garbageBookmarks = Array.from({ length: 40 }, (_, i) => ({
    title: `hw${String(i).padStart(3, '0')}`,
    pageNumber: i + 1,
    items: [],
  }));
  const upgraded = ragStore.refreshDocumentStructure({
    documentKey,
    sourceType,
    pageCount: 40,
    pdfOutline: garbageBookmarks,
    mineruHeadings: [
      { title: 'Chapter 1: Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: 'Chapter 2: Aerodynamics', pageIndex: 10, chunkIndex: 1, level: 1 },
      { title: 'Chapter 3: Acoustics', pageIndex: 20, chunkIndex: 2, level: 1 },
      { title: 'Chapter 4: Experiments', pageIndex: 30, chunkIndex: 3, level: 1 },
    ],
  });
  assert.equal(upgraded.status, 'refreshed');
  assert.equal(upgraded.structureSource, 'mineru_headings');
});

// ===========================================================================
// T2-2: Tier 2 Printed TOC Parser + Offset Calibration + Quality Arbitration
// ===========================================================================

test('T2-2: printedTocParser handles Roman+Arabic+piecewise offset jump+Brief/Detailed dual TOC and excludes List of Figures/Tables', () => {
  const frontPages = [
    {
      pageIndex: 2,
      lines: [
        { text: 'Brief Contents', x: 60 },
        { text: 'Chapter 1 Introduction .......... 1', x: 60 },
        { text: 'Chapter 2 Momentum Theory ....... 25', x: 60 },
        { text: 'Chapter 3 Blade Element ......... 55', x: 60 },
        { text: 'Chapter 4 Hover Acoustics ....... 85', x: 60 },
      ],
    },
    {
      pageIndex: 4,
      lines: [
        { text: 'Detailed Contents', x: 60 },
        { text: 'Preface ........................ vii', x: 60 },
        { text: 'Chapter 1 Introduction .......... 1', x: 60 },
        { text: '1.1 Overview .................... 2', x: 80 },
        { text: 'Chapter 2 Momentum Theory ....... 25', x: 60 },
        { text: '2.1 Actuator Disk ............... 28', x: 80 },
        { text: 'Chapter 3 Blade Element ......... 55', x: 60 },
        { text: 'Chapter 4 Hover Acoustics ....... 85', x: 60 },
        { text: 'Chapter 5 Flight Dynamics ....... 115', x: 60 },
        { text: 'Chapter 6 Rotor Noise Control ... 145', x: 60 },
        { text: 'Chapter 7 Wind Tunnel Tests ..... 175', x: 60 },
        { text: 'Chapter 8 Conclusions ........... 205', x: 60 },
        { text: 'Appendix A Notation ............. A1', x: 60 },
      ],
    },
    {
      pageIndex: 5,
      lines: [
        { text: 'List of Figures', x: 60 },
        { text: 'Fig. 1.1 Tiltrotor layout ....... 4', x: 60 },
        { text: 'Fig. 2.1 Inflow distribution .... 30', x: 60 },
      ],
    },
  ];

  // Simulate piecewise offset jump: chapters 1-4 have offset +20, unnumbered color plates
  // inserted before Chapter 5 shift offset to +26 for chapters 5-8!
  const bodyHeadings = [
    { title: 'Preface', pageIndex: 6 },
    { title: 'Chapter 1 Introduction', pageIndex: 20 },
    { title: '1.1 Overview', pageIndex: 21 },
    { title: 'Chapter 2 Momentum Theory', pageIndex: 44 },
    { title: '2.1 Actuator Disk', pageIndex: 47 },
    { title: 'Chapter 3 Blade Element', pageIndex: 74 },
    { title: 'Chapter 4 Hover Acoustics', pageIndex: 104 },
    { title: 'Chapter 5 Flight Dynamics', pageIndex: 140 }, // printed 115 -> 114 + 26 = 140!
    { title: 'Chapter 6 Rotor Noise Control', pageIndex: 170 }, // printed 145 -> 144 + 26 = 170!
    { title: 'Chapter 7 Wind Tunnel Tests', pageIndex: 200 }, // printed 175 -> 174 + 26 = 200!
    { title: 'Chapter 8 Conclusions', pageIndex: 230 }, // printed 205 -> 204 + 26 = 230!
    { title: 'Appendix A Notation', pageIndex: 255 },
  ];

  const detected = detectTocPageRanges(frontPages);
  // Both Brief (p.2) and Detailed (p.4) recorded; List of Figures (p.5) strictly excluded!
  assert.equal(detected.tocPageRanges.some((r: any) => r.startPage <= 2 && r.endPage >= 2), true);
  assert.equal(detected.tocPageRanges.some((r: any) => r.startPage <= 4 && r.endPage >= 4), true);
  assert.equal(detected.tocPageRanges.some((r: any) => r.startPage <= 5 && r.endPage >= 5), false);

  const parsed = parsePrintedTocEntries(frontPages);
  assert.equal(parsed.entries.some((e: any) => e.title.includes('1.1 Overview')), true, 'must select Detailed TOC over Brief TOC');

  const aligned = parseAndAlignPrintedToc({
    frontPages,
    bodyHeadings,
    pageCount: 270,
  });
  assert.equal(aligned.method, 'piecewise_modal_offset');
  assert.ok(aligned.verificationRate >= 0.9, `expected >= 0.90 verificationRate, got ${aligned.verificationRate}`);
  assert.equal(aligned.entries.find((e: any) => e.title === 'Chapter 1 Introduction')?.pageIndex, 20);
  assert.equal(aligned.entries.find((e: any) => e.title === 'Chapter 5 Flight Dynamics')?.pageIndex, 140);
  assert.equal(aligned.entries.find((e: any) => e.title === 'Appendix A Notation')?.pageIndex, 255);

  // Leishman arbitration: partial Tier 2 TOC (66.7% verified) MUST lose to clean Tier 3 (14/14 chapters)!
  const leishmanBodyHeadings = Array.from({ length: 14 }, (_, i) => ({
    title: `Chapter ${i + 1}: Helicopter Aerodynamics Part ${i + 1}`,
    pageIndex: 40 + i * 58,
    level: 1,
  }));
  const partialTier2 = {
    entries: leishmanBodyHeadings.slice(0, 12).map((h, i) => ({
      title: h.title,
      depth: 1,
      pageIndex: h.pageIndex,
      verified: i < 8, // 8/12 = 66.7% < 80% threshold
    })),
    tocPageRanges: [{ startPage: 4, endPage: 8 }],
    verificationRate: 8 / 12,
    chapterContinuity: 0.85,
    maxGapRatio: 0.15,
  };
  const arbitrated = buildDocumentOutlineTree({
    pageCount: 870,
    printedToc: partialTier2,
    mineruHeadings: leishmanBodyHeadings,
  });
  assert.equal(arbitrated.structureTier, 'tier3_layout_headings');
  assert.equal(arbitrated.outlineDiagnostics.tier2Eligible, false);
  assert.equal(arbitrated.nodes.filter((n: any) => n.depth === 1).length, 14);
});

// ===========================================================================
// T2-3: Tier 3 All 6 Deterministic Fixes + persistStructureTree Self-Healing
// ===========================================================================

test('T2-3: Tier 3 fixes degenerate MinerU levels with bbox clustering, full-path denoising, TOC/table exclusion, grammar/roles', () => {
  // 1. Degenerate Stewart-like MinerU output: 1-line chapters (bboxH=42, L2), 2-line wrapped chapter (bboxH=86, L1),
  //    subsections (bboxH=22, L2), plus SOLUTION / EXAMPLE 1 / CONCEPT CHECK / Wingdings `n ` noise.
  const blocks: any[] = [];
  let blockSeq = 0;
  const pushTitle = (pageIndex: number, text: string, level: number, bbox: [number, number, number, number]) => {
    blockSeq += 1;
    blocks.push({
      blockId: `page-${pageIndex + 1}-block-${blockSeq}`,
      pageIndex,
      type: 'title',
      level,
      bbox,
      content: { title: text, level },
    });
  };

  // TOC echo on page 3 (to be excluded by tocPageRanges)
  pushTitle(3, 'Chapter 1 Functions and Models', 2, [80, 120, 620, 142]);
  // Running headers on odd pages 11, 13, 15, 17
  for (const p of [11, 13, 15, 17]) {
    pushTitle(p, 'STEWART CALCULUS RUNNING HEADER', 2, [80, 30, 500, 52]);
  }
  // Real chapters & subsections + noise
  pushTitle(10, '1 Functions and Models', 2, [80, 120, 560, 162]); // 1-line chapter bboxH=42
  pushTitle(11, '1.1 Four Ways to Represent a Function', 2, [80, 200, 580, 222]); // sub bboxH=22
  pushTitle(11, 'SOLUTION', 2, [80, 300, 220, 320]);
  pushTitle(11, 'EXAMPLE 1', 2, [80, 350, 240, 370]);
  pushTitle(11, 'CONCEPT CHECK', 2, [80, 400, 300, 420]);
  pushTitle(11, 'TRUE-FALSE QUIZ', 2, [80, 440, 300, 460]);
  pushTitle(11, 'PROOF', 2, [80, 480, 200, 500]);
  pushTitle(11, 'n Conceptual Exercises', 2, [80, 520, 420, 540]);
  pushTitle(11, '■ Visual Exploration', 2, [80, 560, 420, 580]);
  pushTitle(15, 'Functions1.4', 2, [80, 200, 380, 222]); // glued trailing section number
  pushTitle(25, '2 Limits and Derivatives', 2, [80, 120, 580, 162]); // 1-line chapter bboxH=42
  pushTitle(26, '2.1 The Tangent and Velocity Problems', 2, [80, 200, 620, 222]);
  pushTitle(29, 'Bibliography', 2, [80, 200, 300, 222]); // per-chapter local Bibliography -> must nest under Ch.2!
  pushTitle(40, '3 Further Applications of Integration in Engineering', 1, [80, 120, 520, 206]); // 2-line wrapped chapter bboxH=86 -> lineHeight ~43!
  pushTitle(41, '3.1 Arc Length', 2, [80, 200, 360, 222]);
  pushTitle(60, 'Appendixes', 2, [80, 120, 400, 162]);
  pushTitle(75, 'A144 INDEX', 2, [80, 120, 360, 162]);

  // Add a table block + a false heading inside the table + a numeric table row
  blocks.push({
    blockId: 'page-42-block-table',
    pageIndex: 41,
    type: 'table',
    bbox: [60, 400, 920, 720],
    content: { html: '<table><tr><td>12.5</td></tr></table>' },
  });
  pushTitle(41, 'Table Internal False Heading', 2, [100, 450, 500, 480]);
  pushTitle(41, '12.5 34.2 kN 0.85 m/s 102.4 dBA', 2, [100, 760, 700, 782]);

  const headings = buildMineruHeadings(blocks);
  const tableBboxes = buildMineruTableBboxes(blocks);
  const wrappedCh3 = headings.find((h: any) => h.title.startsWith('3 Further Applications'));
  const singleCh1 = headings.find((h: any) => h.title === '1 Functions and Models');
  assert.ok(wrappedCh3?.lineHeight && singleCh1?.lineHeight);
  assert.ok(
    Math.abs(wrappedCh3.lineHeight - singleCh1.lineHeight) <= 10,
    `2-line wrapped chapter (${wrappedCh3.lineHeight}) should collapse near 1-line chapter (${singleCh1.lineHeight})`,
  );

  const tree = buildDocumentOutlineTree({
    pageCount: 85,
    mineruHeadings: headings,
    tableBboxes,
    tocPageRanges: [{ startPage: 2, endPage: 4 }],
  });

  const titles = tree.nodes.map((n: any) => n.title);
  assert.equal(titles.includes('SOLUTION'), false);
  assert.equal(titles.includes('EXAMPLE 1'), false);
  assert.equal(titles.includes('CONCEPT CHECK'), false);
  assert.equal(titles.includes('TRUE-FALSE QUIZ'), false);
  assert.equal(titles.includes('PROOF'), false);
  assert.equal(titles.includes('n Conceptual Exercises'), false);
  assert.equal(titles.includes('■ Visual Exploration'), false);
  assert.equal(titles.includes('STEWART CALCULUS RUNNING HEADER'), false);
  assert.equal(titles.includes('Table Internal False Heading'), false);
  assert.equal(titles.includes('12.5 34.2 kN 0.85 m/s 102.4 dBA'), false);
  assert.equal(titles.includes('Chapter 1 Functions and Models'), false, 'TOC page echo must be excluded');

  const nCh1 = tree.nodes.find((n: any) => n.title === '1 Functions and Models');
  const nGlued = tree.nodes.find((n: any) => n.title === 'Functions1.4');
  const nCh2 = tree.nodes.find((n: any) => n.title === '2 Limits and Derivatives');
  const nLocalBib = tree.nodes.find((n: any) => n.title === 'Bibliography');
  const nCh3 = tree.nodes.find((n: any) => n.title.startsWith('3 Further Applications'));
  const nApp = tree.nodes.find((n: any) => n.title === 'Appendixes');
  const nIdx = tree.nodes.find((n: any) => n.title === 'A144 INDEX');
  assert.equal(nCh1?.depth, 1);
  assert.equal(nGlued?.depth, 2);
  assert.equal(nCh2?.depth, 1);
  assert.equal(nLocalBib?.depth, 2, 'per-chapter Bibliography must nest under Chapter 2');
  assert.equal(nLocalBib?.parentNodeId, nCh2?.nodeId);
  assert.equal(nCh3?.depth, 1);
  assert.equal(nApp?.role, 'appendix');
  assert.equal(nIdx?.role, 'index');

  // 2. 程不时 fix: when 第X章 exists, `1. xxx` and `（1）` MUST stay deeper than chapter level!
  const chengTree = buildDocumentOutlineTree({
    pageCount: 60,
    mineruHeadings: [
      { title: '第1章 气动布局基础', pageIndex: 0, level: 2 },
      { title: '1.1 翼型选择', pageIndex: 2, level: 2 },
      { title: '1. 亚音速翼型特点', pageIndex: 3, level: 2 },
      { title: '（1）升阻比优化', pageIndex: 4, level: 2 },
      { title: '第2章 机翼设计', pageIndex: 25, level: 2 },
    ],
  });
  assert.equal(chengTree.nodes.find((n: any) => n.title === '第1章 气动布局基础')?.depth, 1);
  assert.ok((chengTree.nodes.find((n: any) => n.title === '1. 亚音速翼型特点')?.depth ?? 0) > 1);
  assert.ok((chengTree.nodes.find((n: any) => n.title === '（1）升阻比优化')?.depth ?? 0) > 1);

  // 3. Farassat hyphenated numbering `1-..4-` + Felker large-appendix report (no synthetic degradation)
  const farassatTree = buildDocumentOutlineTree({
    pageCount: 25,
    mineruHeadings: [
      { title: 'Summary', pageIndex: 0, level: 1 },
      { title: '1- Introduction', pageIndex: 1, level: 1 },
      { title: '2- Governing Wave Equation', pageIndex: 5, level: 1 },
      { title: '3- Formulation 1A', pageIndex: 12, level: 1 },
      { title: '4- Concluding Remarks', pageIndex: 20, level: 1 },
    ],
  });
  assert.equal(farassatTree.structureSource, 'mineru_headings');
  assert.equal(farassatTree.nodes.filter((n: any) => n.depth === 1).length, 5);

  const felkerTree = buildDocumentOutlineTree({
    pageCount: 99,
    mineruHeadings: [
      { title: 'SUMMARY', pageIndex: 0, level: 1 },
      { title: 'INTRODUCTION', pageIndex: 2, level: 1 },
      { title: 'APPARATUS AND PROCEDURE', pageIndex: 8, level: 1 },
      { title: 'RESULTS AND DISCUSSION', pageIndex: 18, level: 1 },
      { title: 'CONCLUSIONS', pageIndex: 35, level: 1 },
      { title: 'APPENDIX A', pageIndex: 42, level: 1 },
    ],
  });
  assert.equal(felkerTree.structureSource, 'mineru_headings', 'large-appendix NASA report must NOT degrade to synthetic');
  assert.equal(felkerTree.nodes.find((n: any) => n.title === 'APPENDIX A')?.role, 'appendix');
});

test('T2-3 (RT-P0-4): persistStructureTree self-heals misclassified doc_type and structureBackfill reads item_type/isbn from library.sqlite with zero PDF.js', (t) => {
  const dir = makeTempDir('rt-p0-4');
  t.after(() => cleanupDir(dir));

  const libDbPath = path.join(dir, 'paperquay-library.sqlite');
  const ragDbPath = path.join(dir, 'paperquay-rag.sqlite');
  const libStore = createLibraryStore({ dataDir: dir, libraryDatabasePath: libDbPath });
  t.after(() => libStore.close());

  libStore.savePaper({
    id: 'paper_thesis_1',
    title: '倾转旋翼气动声学优化硕士学位论文',
    itemType: 'thesis',
    ragEnabled: true,
    authors: [],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });
  libStore.savePaper({
    id: 'paper_book_1',
    title: 'Aircraft Aerodynamics',
    itemType: 'book',
    isbn: '978-0-123456-78-9',
    publisher: 'AIAA Press',
    ragEnabled: true,
    authors: [],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  const ragStore = createRagStore(
    { ragDatabasePath: ragDbPath, libraryDatabasePath: libDbPath },
    { deferVectorBackfill: true, deferStructureBackfill: true },
  );
  t.after(() => ragStore.close());

  // Seed legacy pre-outline chunks + misclassified `rag_documents.doc_type = 'paper'` with `overview_status = 'none'`.
  const rawDb = new DatabaseSync(ragDbPath);
  t.after(() => { if (rawDb.isOpen) rawDb.close(); });
  for (const id of ['paper_thesis_1', 'paper_book_1']) {
    rawDb.prepare(`INSERT INTO rag_indexes
      (document_key, source_type, title, source_signature, embedding_model_key, embedding_dimension,
       total_chunk_count, chunk_count, indexed_chunk_count, indexed_at, status)
      VALUES (?, 'mineru-markdown', ?, ?, 'legacy', 0, 3, 3, 3, 1, 'ready')`)
      .run(id, id, `sig-${id}`);
    for (let i = 0; i < 3; i += 1) {
      rawDb.prepare(`INSERT INTO rag_chunks
        (document_key, source_type, chunk_id, chunk_index, page_index, section_path, text)
        VALUES (?, 'mineru-markdown', ?, ?, ?, ?, ?)`)
        .run(id, `c-${i}`, i, i * 15, JSON.stringify([`Chapter ${i + 1}: Core`]), `Substantive content ${i}.`);
    }
    rawDb.prepare(`INSERT INTO rag_documents
      (document_key, source_type, page_count, heading_count, total_chunk_count, doc_type, overview_status, updated_at)
      VALUES (?, 'mineru-markdown', 45, 0, 3, 'paper', 'none', 1)`)
      .run(id);
  }

  // Run background structure backfill -> MUST read item_type/isbn from library.sqlite (zero PDF.js) and self-heal doc_type!
  const step = ragStore.stepStructureBackfill({ maxDocs: 10, maxDurationMs: 5000 });
  assert.equal(step.written, 2);

  const thesisDoc = rawDb.prepare("SELECT doc_type FROM rag_documents WHERE document_key = 'paper_thesis_1'").get();
  const bookDoc = rawDb.prepare("SELECT doc_type FROM rag_documents WHERE document_key = 'paper_book_1'").get();
  assert.equal(thesisDoc?.doc_type, 'thesis', 'misclassified thesis must self-heal from paper -> thesis');
  assert.equal(bookDoc?.doc_type, 'textbook', 'misclassified book must self-heal from paper -> textbook');

  // Verify inferDocTypeFromEvidence heuristics
  assert.equal(normalizeDocType(null, null, { isbn: '978-1-234' }), 'textbook');
  assert.equal(normalizeDocType(null, null, { pageCount: 200, chapterCount: 8 }), 'textbook');
  assert.equal(normalizeDocType(null, null, { title: 'NASA TR-2026 Rotor Hover Report' }), 'report');
  assert.equal(normalizeDocType(null, null, { title: '飞机设计手册第5册' }), 'manual');
  assert.equal(inferDocTypeFromEvidence({ title: 'Master Thesis on Tiltrotors' }), 'thesis');
});

// ===========================================================================
// T2-4: Tier 4 Sliding-Window ΔL Sync + Tier 5 subRole + Pre-Lock Ordering + Real PDF.js
// ===========================================================================

test('T2-4: Tier 4 sliding-window ΔL sync, verify_toc gate, and Tier 5 classifySectionSubRole', () => {
  // 260 candidate titles -> overlapping sliding windows (>150 threshold)
  const candidates = Array.from({ length: 260 }, (_, idx) => {
    const ch = Math.floor(idx / 13) + 1;
    const sub = idx % 13;
    return {
      title: sub === 0 ? `Chapter ${ch}: Aero Topic ${ch}` : `${ch}.${sub} Subtopic ${sub}`,
      pageIndex: idx * 2,
      lineHeight: sub === 0 ? 42 : 22,
      fontSize: sub === 0 ? 24 : 12,
    };
  });

  const compactSample = formatCompactTitleList(candidates.slice(0, 3));
  assert.equal(compactSample.split('\n').length, 3);
  assert.match(compactSample.split('\n')[0], /^0\|1\|42\|24\|Chapter 1:/);

  const chunked = chunkTitlesForTier4Arbitration(candidates, { threshold: 150, windowSize: 120, overlap: 18 });
  assert.equal(chunked.chunked, true);
  assert.ok(chunked.windows.length >= 3, `expected >= 3 windows for 260 titles, got ${chunked.windows.length}`);

  // Simulate Window 0 assigning depth 1/2, Window 1 drifting by -1 (assigning 2/3 -> ΔL = -1), Window 2 drifting by +1!
  const windowOutputs = chunked.windows.map((win: any, wIdx: number) => {
    const drift = wIdx === 1 ? 1 : 0; // Window 1 shifted +1 deeper, so ΔL should be -1 to pull it back!
    return win.items.map((item: any, localIdx: number) => {
      const globalIdx = win.startIdx + localIdx;
      const trueDepth = globalIdx % 13 === 0 ? 1 : 2;
      return { idx: globalIdx, level: Math.min(6, trueDepth + drift) };
    });
  });
  // Inject a hallucinated out-of-range index to verify strict rejection.
  windowOutputs[0].push({ idx: 9999, level: 1 });

  const merged = mergeTier4WindowResults(windowOutputs, candidates);
  assert.equal(merged.rejectedInvalidIndices, 1);
  assert.equal(merged.windowDeltas[1], -1, 'Window 1 ΔL must synchronize back by -1');
  assert.equal(merged.entries.length, 260);
  // Every chapter across all windows must be synchronized back to depth 1!
  for (const entry of merged.entries) {
    assert.equal(entry.depth, entry.idx % 13 === 0 ? 1 : 2);
  }

  const verified = verifyTier4TocEntries(merged.entries, candidates, 600);
  assert.equal(verified.ok, true);
  assert.equal(verified.verificationRate, 1);

  // Verify Tier 5 deterministic subRole classification (all 7 subRoles)
  assert.equal(classifySectionSubRole({ title: 'Copyright and Imprint', role: 'front_matter', pageStart: 1 }), 'cover_copyright');
  assert.equal(classifySectionSubRole({ title: 'Enhanced WebAssign Digital Resources', role: 'front_matter', pageStart: 2 }), 'marketing_front');
  assert.equal(classifySectionSubRole({ title: 'Reference Pages: Table of Integrals', role: 'front_matter', pageStart: 3 }), 'formula_sheet');
  assert.equal(classifySectionSubRole({ title: 'Preface to the Eighth Edition', role: 'front_matter', pageStart: 8 }), 'preface_abstract');
  assert.equal(classifySectionSubRole({ title: 'Brief Contents', role: 'front_matter', pageStart: 5 }), 'toc_echo');
  assert.equal(classifySectionSubRole({ title: 'Review Exercises', role: 'body', pageStart: 95 }), 'exercises');
  assert.equal(classifySectionSubRole({ title: 'Chapter 3: Blade Element Momentum Theory', role: 'body', pageStart: 40 }), 'standard_body');
});

test('T2-4 (RT-P0-3): aiCommands runs pdfStructureExtractor strictly OUTSIDE withPaperRagLock, skips reuse-if-current, and re-verifies sourceRevision inside lock', async (t) => {
  const dir = makeTempDir('prelock');
  t.after(() => cleanupDir(dir));

  const pdfPath = path.join(dir, 'sample.pdf');
  await createTestPdf(pdfPath, [
    ['Chapter 1: Rotor Aerodynamics', '1.1 Momentum Theory'],
    ['1.2 Blade Element Model'],
    ['Chapter 2: Aeroacoustics', '2.1 FWH Integral'],
    ['More acoustics content'],
    ['Chapter 3: Validation'],
    ['Final validation remarks'],
  ], { withNestedOutline: true });

  const appPaths = {
    dataDir: dir,
    configPath: path.join(dir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dir, '.mineru-cache'),
  };
  const libStore = createLibraryStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true, deferStructureBackfill: true });
  t.after(() => {
    ragStore.close();
    libStore.close();
  });

  libStore.savePaper({
    id: 'paper_lock_test',
    title: 'Rotorcraft Monograph',
    itemType: 'book',
    isbn: '978-0-999',
    ragEnabled: true,
    authors: [],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [{ id: 'att-1', kind: 'pdf', storedPath: pdfPath, fileName: 'sample.pdf' }],
    primaryAttachmentId: 'att-1',
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  const events: string[] = [];
  let extractCalls = 0;
  const baseLock = createPaperRagLock();
  const instrumentedLock = (paperId: string, task: () => any) => {
    return baseLock.withPaperRagLock(paperId, async () => {
      events.push(`lock_enter:${paperId}`);
      try {
        return await task();
      } finally {
        events.push(`lock_exit:${paperId}`);
      }
    });
  };

  const commands = createAiCommands({
    appPaths,
    store: libStore,
    ragStore,
    withPaperRagLock: instrumentedLock,
    extractStructureInputsFn: async (opts: any) => {
      extractCalls += 1;
      assert.equal(isInsidePaperRagLock('paper_lock_test'), false, 'PDF.js extraction MUST run OUTSIDE withPaperRagLock');
      events.push('extract_start');
      const res = await extractStructureInputsForDocument(opts);
      events.push('extract_end');
      return res;
    },
  });

  // 1. Direct call to rag_index_document_lexical: extract -> lock -> write
  const chunks = [
    { chunkId: 'c-0', chunkIndex: 0, pageIndex: 0, text: 'Momentum theory body.' },
    { chunkId: 'c-1', chunkIndex: 1, pageIndex: 2, text: 'Aeroacoustics body.' },
    { chunkId: 'c-2', chunkIndex: 2, pageIndex: 4, text: 'Validation body.' },
  ];
  await commands.rag_index_document_lexical({
    request: {
      documentKey: 'paper_lock_test',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-lock-1',
      embeddingModelKey: 'lexical-only',
      totalChunkCount: chunks.length,
      chunks,
    },
  });
  assert.deepEqual(events, [
    'extract_start',
    'extract_end',
    'lock_enter:paper_lock_test',
    'lock_exit:paper_lock_test',
  ]);
  assert.equal(extractCalls, 1);

  const outline = ragStore.getDocumentOutlineTree({ documentKey: 'paper_lock_test', sourceType: 'mineru-markdown' });
  assert.equal(outline.structureSource, 'pdf_outline');
  assert.equal(outline.docType, 'textbook');

  // 2. rag_finalize_document_index with `structurePolicy: 'reuse-if-current'` -> MUST SKIP PDF.js extraction!
  events.length = 0;
  await commands.rag_finalize_document_index({
    request: {
      documentKey: 'paper_lock_test',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-lock-1',
      embeddingModelKey: 'lexical-only',
      totalChunkCount: chunks.length,
      structurePolicy: 'reuse-if-current',
      expectedChunkIds: chunks.map((c) => c.chunkId),
    },
  });
  assert.equal(extractCalls, 1, 'reuse-if-current with valid rag_nodes MUST skip PDF.js extraction');
  assert.deepEqual(events, ['lock_enter:paper_lock_test', 'lock_exit:paper_lock_test']);

  // 3. guardRagIndexCommands also invokes `.prepareBeforeLock` strictly BEFORE acquiring lock!
  events.length = 0;
  const guarded = guardRagIndexCommands(
    { rag_refresh_document_structure: commands.rag_refresh_document_structure },
    { store: libStore, withPaperRagLock: instrumentedLock },
  );
  const refreshRes = await guarded.rag_refresh_document_structure({
    request: { documentKey: 'paper_lock_test', sourceType: 'mineru-markdown' },
  });
  assert.equal(extractCalls, 2);
  assert.deepEqual(events, [
    'extract_start',
    'extract_end',
    'lock_enter:paper_lock_test',
    'lock_exit:paper_lock_test',
  ]);
  assert.equal(refreshRes.status, 'unchanged');

  // 4. Real streaming PDF.js extraction of printed TOC on a 45-page bookmark-less PDF!
  const noBookmarkPdf = path.join(dir, 'printed-toc-45p.pdf');
  const pages45: string[][] = Array.from({ length: 45 }, (_, i) => [`Body text on page ${i + 1}.`]);
  pages45[1] = [
    'Table of Contents',
    'Chapter 1 Introduction .......... 1',
    'Chapter 2 Aerodynamics .......... 10',
    'Chapter 3 Acoustics ............. 20',
    'Chapter 4 Experiments ........... 30',
  ];
  pages45[5] = ['Chapter 1 Introduction', 'Body text of chapter 1.'];
  pages45[14] = ['Chapter 2 Aerodynamics', 'Body text of chapter 2.'];
  pages45[24] = ['Chapter 3 Acoustics', 'Body text of chapter 3.'];
  pages45[34] = ['Chapter 4 Experiments', 'Body text of chapter 4.'];
  await createTestPdf(noBookmarkPdf, pages45, { withNestedOutline: false });

  const visualFront = await extractFrontPagesVisualLines(noBookmarkPdf, { maxPages: 6 });
  assert.equal(visualFront.pageCount, 45);
  assert.equal(visualFront.pages.length, 6);

  const outlineAndLabels = await extractPdfOutlineAndLabels(noBookmarkPdf);
  assert.equal(outlineAndLabels.pageCount, 45);
  assert.equal(outlineAndLabels.outline.length, 0);

  const extracted45 = await extractStructureInputsForDocument({
    pdfPath: noBookmarkPdf,
    mineruHeadings: [
      { title: 'Chapter 1 Introduction', pageIndex: 5, level: 2 },
      { title: 'Chapter 2 Aerodynamics', pageIndex: 14, level: 2 },
      { title: 'Chapter 3 Acoustics', pageIndex: 24, level: 2 },
      { title: 'Chapter 4 Experiments', pageIndex: 34, level: 2 },
    ],
  });
  assert.equal(extracted45.pageCount, 45);
  assert.ok(extracted45.printedToc, 'printedToc must be parsed for >=40p bookmark-less PDF');
  assert.equal(extracted45.printedToc.entries.length, 4);
  assert.equal(extracted45.printedToc.entries[0].pageIndex, 5);
  assert.equal(extracted45.printedToc.entries[3].pageIndex, 34);
  assert.equal(extracted45.printedToc.verificationRate, 1);

  const built45 = buildDocumentOutlineTree({
    pageCount: extracted45.pageCount,
    printedToc: extracted45.printedToc,
    tocPageRanges: extracted45.tocPageRanges,
    mineruHeadings: extracted45.mineruHeadings,
  });
  assert.equal(built45.structureTier, 'tier2_printed_toc');
  assert.equal(built45.nodes.filter((n: any) => n.depth === 1).length, 4);
});
