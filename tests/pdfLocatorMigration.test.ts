import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  ADKINS_METADATA,
  createAdkinsLifecycleTrio,
  createB8LocatorFixtures,
} from './support/lifecycleFixtures.mjs';

const require = createRequire(import.meta.url);
const { createPdfReader } = require('../electron/backend/pdfMetadataCommands.cjs');
const {
  comparePageGeometry,
  createPdfLocatorCommands,
  matchLocator,
} = require('../electron/backend/pdfLocators.cjs');
const { ensurePdfLifecycleSchema } = require('../electron/backend/pdfAttachmentStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');

const WORK_ROOT = path.resolve('.tmp-work/lifecycle-20261229/b8-locator-tests');

function allowAllPathPolicy() {
  return {
    isReadAllowed: () => true,
    assertReadAllowed: () => {},
  };
}

function createMemoryLibraryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE papers (
      id TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL
    );
  `);
  ensurePdfLifecycleSchema(db);
  return db;
}

test('extractTextPages opt-in includeGeometry returns rotation, cropBox, dimensions, and pageLabels with strict 0/1-based boundaries', async (t) => {
  const dir = path.join(WORK_ROOT, `geometry-${Date.now()}`);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const fixtures = await createB8LocatorFixtures(dir);
  const reader = createPdfReader({ pathPolicy: allowAllPathPolicy() });

  // Default call (includeGeometry omitted) keeps the compact IPC shape.
  const defaultResult = await reader.extractTextPages({ path: fixtures.pageLabels.path });
  assert.equal(defaultResult.pageCount, 5);
  assert.deepEqual(Object.keys(defaultResult.pages[0]).sort(), ['charCount', 'pageNumber', 'text']);

  // Opt-in includeGeometry: true on /PageLabels fixture.
  const labeledResult = await reader.extractTextPages({ path: fixtures.pageLabels.path, includeGeometry: true });
  assert.equal(labeledResult.pageCount, 5);
  assert.deepEqual(
    labeledResult.pages.map((p: { pageNumber: number }) => p.pageNumber),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    labeledResult.pages.map((p: { pageLabel: string | null }) => p.pageLabel),
    fixtures.pageLabels.expectedLabels,
  );

  // Partial page window still maps 1-based pageNumber -> 0-based pageLabel index accurately.
  const sliceResult = await reader.extractTextPages({
    path: fixtures.pageLabels.path,
    startPage: 3,
    endPage: 5,
    includeGeometry: true,
  });
  assert.deepEqual(
    sliceResult.pages.map((p: { pageNumber: number; pageLabel: string | null }) => [p.pageNumber, p.pageLabel]),
    [[3, '1'], [4, '2'], [5, 'A-1']],
  );

  // /Rotate 90 fixture.
  const rotatedResult = await reader.extractTextPages({ path: fixtures.rotated90.path, includeGeometry: true });
  assert.equal(rotatedResult.pages[0].rotation, 90);
  assert.equal(rotatedResult.pages[0].width, 792);
  assert.equal(rotatedResult.pages[0].height, 612);
  assert.equal(rotatedResult.pages[1].rotation, 0);
  assert.equal(rotatedResult.pages[1].width, 612);
  assert.equal(rotatedResult.pages[1].height, 792);

  // /CropBox fixture.
  const croppedResult = await reader.extractTextPages({ path: fixtures.croppedBox.path, includeGeometry: true });
  assert.deepEqual(croppedResult.pages[0].cropBox, fixtures.croppedBox.expectedCropBox);
  assert.equal(croppedResult.pages[0].width, 540);
  assert.equal(croppedResult.pages[0].height, 696);
  assert.equal(croppedResult.pages[1].width, 595);
  assert.equal(croppedResult.pages[1].height, 842);
});

test('matchLocator scans ALL duplicate occurrences across ALL pages (regression for early-return bug) and classifies complex layouts', async (t) => {
  const dir = path.join(WORK_ROOT, `matcher-${Date.now()}`);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const fixtures = await createB8LocatorFixtures(dir);
  const trio = await createAdkinsLifecycleTrio(path.join(dir, 'trio'));
  const reader = createPdfReader({ pathPolicy: allowAllPathPolicy() });

  // 1. Repeated paragraph: 2 occurrences on p1, 1 on p2, 2 on p3 -> all 5 found!
  const repeatedDoc = await reader.extractTextPages({ path: fixtures.repeatedParagraph.path, includeGeometry: true });
  const repeatedMatch = matchLocator(
    { excerpt: fixtures.repeatedParagraph.repeatedText, pageIndex: 0 },
    repeatedDoc.pages,
    false,
  );
  assert.equal(repeatedMatch.match, 'candidate');
  assert.equal(repeatedMatch.matchCount, 5);
  assert.equal(repeatedMatch.choices.length, 5);
  assert.deepEqual(
    repeatedMatch.choices.map((c: { pageNumber: number }) => c.pageNumber),
    [1, 1, 2, 3, 3],
  );
  assert.ok(repeatedMatch.reasons.includes('repeated-text'));
  // Distinct surrounding context for the two occurrences on page 1.
  assert.notEqual(repeatedMatch.choices[0].context, repeatedMatch.choices[1].context);

  // 2. Cross-page excerpt (detected by text boundary AND by pageEndIndex metadata).
  const crossDoc = await reader.extractTextPages({ path: fixtures.crossPageExcerpt.path, includeGeometry: true });
  const crossBoundaryMatch = matchLocator(
    { excerpt: fixtures.crossPageExcerpt.excerpt, pageIndex: 0 },
    crossDoc.pages,
    false,
  );
  assert.equal(crossBoundaryMatch.match, 'candidate');
  assert.ok(crossBoundaryMatch.reasons.includes('cross-page'));
  assert.equal(crossBoundaryMatch.choices.length, 1);
  assert.equal(crossBoundaryMatch.choices[0].pageNumber, 1);

  const crossMetaMatch = matchLocator(
    { excerpt: 'A unique test paragraph across pages', pageIndex: 28, pageEndIndex: 29 },
    [{ pageNumber: 3, text: 'A unique test paragraph across pages' }],
    false,
  );
  assert.equal(crossMetaMatch.match, 'candidate');
  assert.ok(crossMetaMatch.reasons.includes('cross-page'));

  // 3. Formula symbols (∫, ∑, $E=mc^2$).
  const formulaDoc = await reader.extractTextPages({ path: fixtures.formulaSymbols.path, includeGeometry: true });
  const formulaMatch = matchLocator(
    { excerpt: fixtures.formulaSymbols.excerpt, pageIndex: 0 },
    formulaDoc.pages,
    false,
  );
  assert.equal(formulaMatch.match, 'candidate');
  assert.ok(formulaMatch.reasons.includes('formula'));

  // 4. Short excerpt (< 12 chars).
  const shortMatch = matchLocator(
    { excerpt: 'short note', pageIndex: 0 },
    [{ pageNumber: 1, text: 'This page has a short note inside.' }],
    false,
  );
  assert.equal(shortMatch.match, 'candidate');
  assert.ok(shortMatch.reasons.includes('short-excerpt'));

  // 5. Pure scan zero-text PDF -> unresolved, never interpolates by page ratio.
  const scanDoc = await reader.extractTextPages({ path: fixtures.scannedImageOnly.path, includeGeometry: true });
  const scanMatch = matchLocator(
    { excerpt: 'A unique paragraph from page 10 of 20', pageIndex: 9 },
    scanDoc.pages,
    false,
  );
  assert.equal(scanMatch.match, 'unresolved');
  assert.equal(scanMatch.matchCount, 0);
  assert.deepEqual(scanMatch.choices, []);
  assert.ok(scanMatch.reasons.includes('scan-no-text'));

  // 6. /Rotate 90 + /CropBox geometry mismatch downgrade unique -> candidate.
  const rotatedDoc = await reader.extractTextPages({ path: fixtures.rotated90.path, includeGeometry: true });
  const rotatedMatch = matchLocator(
    {
      excerpt: fixtures.rotated90.excerpt,
      pageIndex: 0,
      pdfLocation: { pageNumber: 1, bboxPageSize: [612, 792] },
    },
    rotatedDoc.pages,
    false,
  );
  assert.equal(rotatedMatch.match, 'candidate');
  assert.ok(rotatedMatch.reasons.includes('geometry-mismatch'));
  assert.equal(rotatedMatch.geometryDiff.mismatch, true);
  assert.equal(rotatedMatch.geometryDiff.rotationMismatch, true);
  assert.equal(rotatedMatch.geometryDiff.sizeMismatch, true);
  assert.equal(rotatedMatch.geometryDiff.targetRotation, 90);

  const croppedDoc = await reader.extractTextPages({ path: fixtures.croppedBox.path, includeGeometry: true });
  const croppedMatch = matchLocator(
    {
      excerpt: fixtures.croppedBox.excerpt,
      pageIndex: 0,
      pdfLocation: { pageNumber: 1, bboxPageSize: [612, 792] },
    },
    croppedDoc.pages,
    false,
  );
  assert.equal(croppedMatch.match, 'candidate');
  assert.ok(croppedMatch.reasons.includes('geometry-mismatch'));
  assert.equal(croppedMatch.geometryDiff.mismatch, true);
  assert.equal(croppedMatch.geometryDiff.cropBoxMismatch, true);
  assert.equal(croppedMatch.geometryDiff.sizeMismatch, true);
  assert.deepEqual(croppedMatch.geometryDiff.targetCropBox, fixtures.croppedBox.expectedCropBox);

  // Matching geometry does NOT trigger geometry-mismatch.
  const exactGeom = comparePageGeometry(
    { pdfLocation: { pageNumber: 2, bboxPageSize: [612, 792] } },
    rotatedDoc.pages[1],
  );
  assert.equal(exactGeom.mismatch, false);

  // 7. Custom /PageLabels unique match preserves pageLabel 'A-1'.
  const labeledDoc = await reader.extractTextPages({ path: fixtures.pageLabels.path, includeGeometry: true });
  const labeledMatch = matchLocator(
    {
      excerpt: 'Appendix page A-1: Supplementary airfoil polar tables.',
      pageIndex: 0,
      pdfLocation: { pageNumber: 1, bboxPageSize: [612, 792] },
    },
    labeledDoc.pages,
    false,
  );
  assert.equal(labeledMatch.match, 'unique');
  assert.equal(labeledMatch.pageLabel, 'A-1');
  assert.equal(labeledMatch.choices[0].pageNumber, 5);
  assert.equal(labeledMatch.choices[0].pageLabel, 'A-1');

  // 8. Bilingual reflow (29p CJK-Latin bilingual -> 7p English original): never interpolates page ratio!
  const orig7Doc = await reader.extractTextPages({ path: trio.original7p.path, includeGeometry: true });
  const bilingual29Doc = await reader.extractTextPages({ path: trio.bilingual29p.path, includeGeometry: true });

  const cjkToEnglish = matchLocator(
    {
      excerpt: '摘要：本文基于涡流理论提出高效率螺旋桨径向环量分布优化迭代算法。',
      pageIndex: 14, // page 15 of 29
    },
    orig7Doc.pages,
    false,
  );
  assert.equal(cjkToEnglish.match, 'unresolved');
  assert.deepEqual(cjkToEnglish.choices, []);
  assert.ok(cjkToEnglish.reasons.includes('bilingual-reflow'));

  const englishToBilingual = matchLocator(
    {
      excerpt: ADKINS_METADATA.title,
      pageIndex: 0,
    },
    bilingual29Doc.pages,
    false,
    { targetKind: 'translated-pdf' },
  );
  assert.equal(englishToBilingual.match, 'candidate');
  assert.ok(englishToBilingual.reasons.includes('bilingual-reflow'));

  // 9. Exact same-content match.
  const exactMatch = matchLocator(
    {
      excerpt: 'Abstract: A rigorous design method for optimum propellers is formulated using vortex theory.',
      pageIndex: 0,
      pdfLocation: { pageNumber: 1, bboxPageSize: [612, 792] },
    },
    orig7Doc.pages,
    true,
  );
  assert.equal(exactMatch.match, 'exact');
  assert.equal(exactMatch.choices[0].pageNumber, 1);

  // Exact match where originalPage does not exist in target -> unresolved.
  assert.equal(
    matchLocator({ excerpt: 'A unique test paragraph', pageIndex: 28 }, orig7Doc.pages, true).match,
    'unresolved',
  );
});

test('detached old attachment falls back to pdf_attachment_history and persists all 8 evidence columns', async (t) => {
  const dir = path.join(WORK_ROOT, `history-${Date.now()}`);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const fixtures = await createB8LocatorFixtures(dir);
  const db = createMemoryLibraryDb();
  t.after(() => db.close());

  const paperId = 'paper-history-1';
  db.prepare('INSERT INTO papers (id, updated_at) VALUES (?, ?)').run(paperId, 42);
  db.prepare(`
    INSERT INTO pdf_attachment_history
      (paper_id, attachment_id, source_revision, operation_id, kind, file_name, page_count, content_hash, created_at, asset_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    paperId,
    'att-detached-old',
    0,
    'op-1',
    'pdf',
    'adkins-legacy-29p.pdf',
    29,
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    1000,
    'asset-old-1',
  );

  const anchor = {
    id: 'anc-detached',
    excerpt: 'Appendix page A-1: Supplementary airfoil polar tables.',
    pageIndex: 20, // 0-based -> originalPage 21
    pdfLocation: {
      pageNumber: 21,
      attachmentId: 'att-detached-old',
      bboxPageSize: [612, 792],
    },
  };

  const paper = {
    id: paperId,
    sourceRevision: 1,
    updatedAt: 42,
    primaryAttachmentId: 'att-new-labeled',
    attachments: [
      {
        id: 'att-new-labeled',
        kind: 'pdf',
        fileName: fixtures.pageLabels.fileName,
        contentHash: fixtures.pageLabels.sha256,
        storedPath: fixtures.pageLabels.path,
      },
    ],
  };

  const commands = createPdfLocatorCommands({
    store: { getDatabase: () => db, getPaper: () => paper },
    pathPolicy: allowAllPathPolicy(),
    readAnchors: () => [{ noteId: 'note-1', anchor }],
  });

  const [preview] = await commands.library_preview_pdf_locators({
    request: { paperId, attachmentId: 'att-new-labeled' },
  });

  assert.equal(preview.originalAttachmentId, 'att-detached-old');
  assert.equal(preview.originalName, 'adkins-legacy-29p.pdf');
  assert.equal(
    preview.originalContentHash,
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  );
  assert.equal(preview.originalPage, 21);
  assert.equal(preview.match, 'unique');
  assert.equal(preview.pageLabel, 'A-1');
  assert.ok(preview.reasons.includes('source-detached'));

  // Accept candidate page 5 (label A-1) and verify all 8 evidence columns persisted in SQLite.
  const acceptReq = {
    paperId,
    attachmentId: 'att-new-labeled',
    noteId: 'note-1',
    anchorId: 'anc-detached',
    action: 'accept',
    pageNumber: 5,
    token: preview.token,
  };
  const saved = await commands.library_save_pdf_locator({ request: acceptReq });
  assert.equal(saved.mappedPage, 5);
  assert.equal(saved.mappedPageLabel, 'A-1');

  const resolved = commands.library_resolve_pdf_locator({
    request: { paperId, noteId: 'note-1', anchorId: 'anc-detached' },
  });
  assert.equal(resolved.pageNumber, 5);
  assert.equal(resolved.pageLabel, 'A-1');
  assert.equal(resolved.matchType, 'unique');

  const dbRow = db.prepare('SELECT * FROM pdf_locator_mappings WHERE anchor_id = ?').get('anc-detached');
  assert.equal(dbRow.excerpt, anchor.excerpt);
  assert.ok(String(dbRow.candidate_context).includes('appendix page a-1'));
  assert.equal(dbRow.page_label, 'A-1');
  assert.equal(dbRow.match_type, 'unique');
  assert.equal(dbRow.original_attachment_id, 'att-detached-old');
  assert.equal(dbRow.original_page, 21);
  assert.equal(
    dbRow.original_content_hash,
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  );
  const geometry = JSON.parse(String(dbRow.geometry_json));
  assert.equal(geometry.matchCount, 1);
  assert.ok(geometry.reasons.includes('source-detached'));
  assert.equal(geometry.targetGeometry.pageLabel, 'A-1');

  // Stale token rejected.
  await assert.rejects(
    commands.library_save_pdf_locator({ request: acceptReq }),
    /LOCATOR_CONFLICT/,
  );

  // Page out of range rejected.
  await assert.rejects(
    commands.library_save_pdf_locator({
      request: { ...acceptReq, pageNumber: 99, token: saved.token },
    }),
    /PAGE_OUT_OF_RANGE/,
  );

  // Skip -> Undo -> verify resolved is null.
  const skipped = await commands.library_save_pdf_locator({
    request: {
      paperId,
      attachmentId: 'att-new-labeled',
      noteId: 'note-1',
      anchorId: 'anc-detached',
      action: 'skip',
      token: saved.token,
    },
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.mappedPage, null);
  assert.equal(
    commands.library_resolve_pdf_locator({
      request: { paperId, noteId: 'note-1', anchorId: 'anc-detached' },
    }),
    null,
  );

  const undone = await commands.library_save_pdf_locator({
    request: {
      paperId,
      attachmentId: 'att-new-labeled',
      noteId: 'note-1',
      anchorId: 'anc-detached',
      action: 'undo',
      token: skipped.token,
    },
  });
  assert.equal(undone.skipped, false);
  assert.equal(undone.mappedPage, null);

  // Second undo rejected with LOCATOR_CONFLICT.
  await assert.rejects(
    commands.library_save_pdf_locator({
      request: {
        paperId,
        attachmentId: 'att-new-labeled',
        noteId: 'note-1',
        anchorId: 'anc-detached',
        action: 'undo',
        token: undone.token,
      },
    }),
    /LOCATOR_CONFLICT/,
  );
});

test('real noteStore.cjs end-to-end: locator migration preserves paperquay://anchor/<id>, noteAnchorBlock, and historical coordinates verbatim', async (t) => {
  const dir = path.join(WORK_ROOT, `notestore-e2e-${Date.now()}`);
  const trio = await createAdkinsLifecycleTrio(path.join(dir, 'pdfs'));
  const notesDatabasePath = path.join(dir, 'notes.db');
  const noteStore = createNoteStore({ notesDatabasePath });
  const libraryDb = createMemoryLibraryDb();
  t.after(async () => {
    try { noteStore.close(); } catch { /* ignore */ }
    try { libraryDb.close(); } catch { /* ignore */ }
    await fs.rm(dir, { recursive: true, force: true });
  });

  const paperId = ADKINS_METADATA.id;
  const anchorId = 'anc-adkins-e2e-1';
  const originalExcerpt = 'Abstract: A rigorous design method for optimum propellers is formulated using vortex theory.';

  const contentJson = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'See key theorem ' },
          {
            type: 'text',
            text: '[p.15]',
            marks: [
              {
                type: 'link',
                attrs: {
                  href: `paperquay://anchor/${anchorId}`,
                },
              },
            ],
          },
        ],
      },
      {
        type: 'noteAnchorBlock',
        attrs: {
          anchorId,
          label: 'Optimum propeller abstract',
          sourceLabel: 'PDF',
          excerpt: originalExcerpt,
        },
      },
    ],
  };

  const createdNote = noteStore.createNote({
    paperId,
    type: 'highlight',
    title: 'Adkins 1994 Excerpt Note',
    content: `See key theorem [p.15](paperquay://anchor/${anchorId})`,
    contentJson,
    anchors: [
      {
        id: anchorId,
        paperId,
        label: 'Optimum propeller abstract',
        sourceTitle: ADKINS_METADATA.title,
        excerpt: originalExcerpt,
        source: 'pdf',
        pageIndex: 14, // historical 0-based page index on old 29p PDF
        pdfLocation: {
          pageNumber: 15,
          attachmentId: 'att-bilingual-29p',
          contentHash: trio.bilingual29p.sha256,
          sourceRevision: 0,
          bbox: [72, 120, 540, 210],
          bboxCoordinateSystem: 'pdf',
          bboxPageSize: [612, 792],
          boundingRect: { x: 72, y: 120, width: 468, height: 90 },
          highlightColor: '#ffe066',
        },
        createdAt: 1700000000000,
      },
    ],
  });

  // Snapshot the exact note state before any locator migration runs.
  const beforeNote = noteStore.getNote({ id: createdNote.id });
  const beforeRaw = (() => {
    const rawDb = new DatabaseSync(notesDatabasePath, { readOnly: true });
    try {
      return rawDb.prepare('SELECT content, content_json, anchors, updated_at FROM notes WHERE id = ?').get(createdNote.id);
    } finally {
      rawDb.close();
    }
  })();

  libraryDb.prepare('INSERT INTO papers (id, updated_at) VALUES (?, ?)').run(paperId, 99);
  const paper = {
    id: paperId,
    sourceRevision: 1,
    updatedAt: 99,
    primaryAttachmentId: 'att-orig-7p',
    attachments: [
      {
        id: 'att-orig-7p',
        kind: 'pdf',
        fileName: trio.original7p.fileName,
        contentHash: trio.original7p.sha256,
        storedPath: trio.original7p.path,
        pageCount: 7,
      },
      {
        id: 'att-bilingual-29p',
        kind: 'translated-pdf',
        fileName: trio.bilingual29p.fileName,
        contentHash: trio.bilingual29p.sha256,
        storedPath: trio.bilingual29p.path,
        pageCount: 29,
      },
    ],
  };

  // Run locator preview + accept + resolve using REAL readAnchors(notesDatabasePath) and REAL pdf.js extraction.
  const commands = createPdfLocatorCommands({
    appPaths: { notesDatabasePath },
    pathPolicy: allowAllPathPolicy(),
    store: { getDatabase: () => libraryDb, getPaper: () => paper },
  });

  const rows = await commands.library_preview_pdf_locators({
    request: { paperId, attachmentId: 'att-orig-7p' },
  });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.noteId, createdNote.id);
  assert.equal(row.anchorId, anchorId);
  assert.equal(row.originalName, trio.bilingual29p.fileName);
  assert.equal(row.originalPage, 15);
  // Old attachment is translated-pdf -> bilingual-reflow routes to manual review candidate on page 1.
  assert.equal(row.match, 'candidate');
  assert.ok(row.reasons.includes('bilingual-reflow'));
  assert.equal(row.choices[0].pageNumber, 1);

  const saved = await commands.library_save_pdf_locator({
    request: {
      paperId,
      attachmentId: 'att-orig-7p',
      noteId: createdNote.id,
      anchorId,
      action: 'accept',
      pageNumber: 1,
      token: row.token,
    },
  });
  assert.equal(saved.mappedPage, 1);

  const resolved = commands.library_resolve_pdf_locator({
    request: { paperId, noteId: createdNote.id, anchorId },
  });
  assert.equal(resolved.pageNumber, 1);
  assert.equal(resolved.attachmentId, 'att-orig-7p');

  // Verify notes.db was 100% untouched: anchor href, noteAnchorBlock, historical coordinates, and updatedAt are identical.
  const afterNote = noteStore.getNote({ id: createdNote.id });
  const afterRaw = (() => {
    const rawDb = new DatabaseSync(notesDatabasePath, { readOnly: true });
    try {
      return rawDb.prepare('SELECT content, content_json, anchors, updated_at FROM notes WHERE id = ?').get(createdNote.id);
    } finally {
      rawDb.close();
    }
  })();

  assert.deepEqual(afterNote, beforeNote);
  assert.deepEqual(afterRaw, beforeRaw);
  assert.match(String(afterRaw.content_json), new RegExp(`paperquay://anchor/${anchorId}`));
  assert.match(String(afterRaw.content_json), /"type":"noteAnchorBlock"/);
  assert.equal(afterNote.anchors[0].pageIndex, 14);
  assert.equal(afterNote.anchors[0].pdfLocation.pageNumber, 15);
  assert.deepEqual(afterNote.anchors[0].pdfLocation.bbox, [72, 120, 540, 210]);
  assert.deepEqual(afterNote.anchors[0].pdfLocation.bboxPageSize, [612, 792]);
  assert.equal(afterNote.anchors[0].pdfLocation.attachmentId, 'att-bilingual-29p');
});
