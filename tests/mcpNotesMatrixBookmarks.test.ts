import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');
const { createOperationCatalog } = require('../electron/core/operationCatalog.cjs');
const {
  NOTES_GOVERNANCE_OPERATION_DEFINITIONS,
  NOTES_GOVERNANCE_TOOL_DEFINITIONS,
  getNoteBacklinks,
  getNotesIndexStatus,
  listNoteRevisions,
  listNoteTrash,
  rebuildNotesIndex,
  restoreNote,
} = require('../electron/mcp/domains/notesGovernance.cjs');
const {
  COMPARISON_MATRIX_OPERATION_DEFINITIONS,
  COMPARISON_MATRIX_TOOL_DEFINITIONS,
  listComparisonMatrices,
  manageComparisonMatrix,
} = require('../electron/mcp/domains/comparisonMatrix.cjs');
const {
  PDF_BOOKMARKS_OPERATION_DEFINITIONS,
  PDF_BOOKMARKS_TOOL_DEFINITIONS,
  listPdfBookmarks,
  managePdfBookmarks,
} = require('../electron/mcp/domains/pdfBookmarks.cjs');
const {
  ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS,
  ANNOTATIONS_AND_QA_WRITE_TOOL_DEFINITIONS,
  manageAnnotations,
  manageQaSessions,
} = require('../electron/mcp/domains/annotationsAndQaWrite.cjs');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'w2-b-test');

after(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function setupFixture(t: TestContext, name: string, serviceOptions: Record<string, unknown> = {}) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const dataDir = path.join(root, 'PaperQuay');
  const storageDir = path.join(dataDir, 'paperquay-data');
  mkdirSync(storageDir, { recursive: true });

  const libraryStore = createLibraryStore({
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
  });
  const now = Date.now();
  try {
    const lib = libraryStore.load();
    lib.settings.storageDir = storageDir;
    lib.papers.push(
      {
        id: 'paper-alpha',
        title: 'Coaxial Rotor Hover Aerodynamics',
        authors: [{ id: 'a1', name: 'Alice Zhang', sortOrder: 0 }],
        year: '2025',
        tags: [],
        categoryIds: [],
        attachments: [],
        keywords: [],
        importedAt: now,
        updatedAt: now,
        readingProgress: 0,
        isFavorite: false,
        source: 'manual',
        sortOrder: 0,
        ragEnabled: true,
      },
      {
        id: 'paper-beta',
        title: 'Tiltrotor Aeroacoustic Noise Modeling',
        authors: [{ id: 'a2', name: 'Bob Li', sortOrder: 0 }],
        year: '2026',
        tags: [],
        categoryIds: [],
        attachments: [],
        keywords: [],
        importedAt: now + 1,
        updatedAt: now + 1,
        readingProgress: 0,
        isFavorite: false,
        source: 'manual',
        sortOrder: 1,
        ragEnabled: true,
      },
    );
    libraryStore.save(lib);
  } finally {
    libraryStore.close();
  }

  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => false,
    ...serviceOptions,
  });

  t.after(async () => {
    try {
      await service.drainBackgroundWork({ timeoutMs: 3000 });
    } catch {}
    service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return { root, dataDir, service };
}

test('all 12 Batch D2 tools register cleanly in Operation Catalog with strict RO/W split and schema contracts', () => {
  const allOps = [
    ...NOTES_GOVERNANCE_OPERATION_DEFINITIONS,
    ...COMPARISON_MATRIX_OPERATION_DEFINITIONS,
    ...PDF_BOOKMARKS_OPERATION_DEFINITIONS,
    ...ANNOTATIONS_AND_QA_WRITE_OPERATION_DEFINITIONS,
  ];
  const allTools = [
    ...NOTES_GOVERNANCE_TOOL_DEFINITIONS,
    ...COMPARISON_MATRIX_TOOL_DEFINITIONS,
    ...PDF_BOOKMARKS_TOOL_DEFINITIONS,
    ...ANNOTATIONS_AND_QA_WRITE_TOOL_DEFINITIONS,
  ];

  assert.equal(allOps.length, 12);
  assert.equal(allTools.length, 12);

  const catalog = createOperationCatalog(allOps);
  assert.equal(catalog.size, 12);
  assert.equal(catalog.listReadOnly().length, 6);
  assert.equal(catalog.listWrite().length, 6);

  const expectedMcpNames = [
    'get_notes_index_status',
    'rebuild_notes_index',
    'list_note_trash',
    'restore_note',
    'list_note_revisions',
    'get_note_backlinks',
    'list_comparison_matrices',
    'manage_comparison_matrix',
    'list_pdf_bookmarks',
    'manage_pdf_bookmarks',
    'manage_annotations',
    'manage_qa_sessions',
  ];
  for (const name of expectedMcpNames) {
    assert.ok(catalog.getByMcpName(name), `Missing MCP tool in catalog: ${name}`);
  }

  for (const tool of allTools) {
    const isMutating = !tool.annotations.readOnlyHint;
    const hasAllowParallel = Object.prototype.hasOwnProperty.call(
      tool.inputSchema.properties,
      'allowWhileAppRunning',
    );
    assert.equal(
      hasAllowParallel,
      isMutating,
      `Tool ${tool.name} allowWhileAppRunning presence (${hasAllowParallel}) must match mutating (${isMutating})`,
    );
    if (isMutating) {
      assert.equal(tool.conditional, true, `Mutating tool ${tool.name} must declare conditional: true`);
    }
  }
});

test('strict RO/W permission enforcement: RO tools work under PAPERQUAY_MCP_WRITE=off while W tools block', async (t) => {
  const { dataDir, service } = setupFixture(t, 'ro-w-guard');

  // Seed one note so list_note_revisions / get_note_backlinks have a live target.
  const created = service.createNote({ title: 'Guard Target', content: 'Initial text' });
  service.close();

  const prevWriteEnv = process.env.PAPERQUAY_MCP_WRITE;
  process.env.PAPERQUAY_MCP_WRITE = 'off';
  const roService = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => true,
    libraryStoreFactory: () => {
      throw new Error('READ_ONLY_VIOLATION: RO tool attempted to open writable library store');
    },
  });

  try {
    // All 6 RO tools succeed cleanly under PAPERQUAY_MCP_WRITE=off & running app.
    const status = getNotesIndexStatus(roService);
    assert.equal(status.available, true);
    assert.equal(status.totalLiveNotes, 1);

    const trash = listNoteTrash(roService, {});
    assert.equal(trash.total, 0);

    const revs = listNoteRevisions(roService, { noteId: created.noteId });
    assert.equal(revs.noteId, created.noteId);

    const bl = getNoteBacklinks(roService, { noteId: created.noteId, includeUnlinkedMentions: true });
    assert.equal(bl.total, 0);
    assert.deepEqual(bl.unlinkedMentions, []);

    const mats = listComparisonMatrices(roService, {});
    assert.equal(mats.total, 0);

    const bms = listPdfBookmarks(roService, { paperId: 'paper-alpha' });
    assert.equal(bms.total, 0);

    // All 6 W tools reject with MCP_WRITE_DISABLED.
    await assert.rejects(
      () => rebuildNotesIndex(roService, { mode: 'fts' }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );
    assert.throws(
      () => restoreNote(roService, { noteId: created.noteId }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );
    assert.throws(
      () => manageComparisonMatrix(roService, {
        action: 'create',
        title: 'Blocked',
        paperIds: ['paper-alpha'],
        columns: [{ id: 'c1', label: 'Method' }],
      }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );
    assert.throws(
      () => managePdfBookmarks(roService, {
        action: 'upsert',
        paperId: 'paper-alpha',
        pageNumber: 1,
        title: 'Blocked',
      }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );
    assert.throws(
      () => manageAnnotations(roService, {
        action: 'create',
        paperId: 'paper-alpha',
        excerpt: 'Blocked',
      }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );
    assert.throws(
      () => manageQaSessions(roService, {
        action: 'create',
        scopeType: 'global',
        title: 'Blocked',
      }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );

    // With PAPERQUAY_MCP_WRITE enabled but desktop running and allowWhileAppRunning=false -> APP_RUNNING_WRITE_BLOCKED.
    delete process.env.PAPERQUAY_MCP_WRITE;
    await assert.rejects(
      () => rebuildNotesIndex(roService, { mode: 'fts' }),
      (err: any) => err?.code === 'APP_RUNNING_WRITE_BLOCKED',
    );
    assert.throws(
      () => managePdfBookmarks(roService, {
        action: 'upsert',
        paperId: 'paper-alpha',
        pageNumber: 2,
        title: 'Blocked While Running',
      }),
      (err: any) => err?.code === 'APP_RUNNING_WRITE_BLOCKED',
    );
  } finally {
    roService.close();
    if (prevWriteEnv === undefined) delete process.env.PAPERQUAY_MCP_WRITE;
    else process.env.PAPERQUAY_MCP_WRITE = prevWriteEnv;
  }
});

test('notes governance: FTS/vector index status & rebuild, trash/restore preserving anchors & folder, revisions, and backlinks + unlinked mentions', async (t) => {
  let embedCalls = 0;
  const mockEmbedBatch = async (texts: string[]) => {
    embedCalls += 1;
    return texts.map((text, idx) => [
      Number(((text.length % 17) / 17).toFixed(4)),
      Number((((idx + 1) % 7) / 7).toFixed(4)),
      0.5,
      0.25,
    ]);
  };
  const { dataDir, service } = setupFixture(t, 'notes-gov', { embedBatchFn: mockEmbedBatch });

  // Create folder and notes with anchors, wiki-links, and unlinked mention.
  const folder = service.createNoteFolder({ name: 'Aero Synthesis' }).folder;
  const target = service.createNote({
    title: 'Vortex Ring State',
    content: 'Core definition of vortex ring state boundary.',
    paperId: 'paper-alpha',
    folderId: folder.id,
    anchors: [{
      id: 'anc-vrs-1',
      paperId: 'paper-alpha',
      pageNumber: 3,
      excerpt: 'Descent velocity triggers vortex ring instability.',
      label: 'P3',
    }],
  });

  // Update target to generate a revision snapshot (preserving the anchor!).
  const v1Text = 'Updated VRS analysis with [P3](paperquay://anchor/anc-vrs-1) and extra details.';
  const updatedTarget = service.updateNote({
    noteId: target.noteId,
    content: v1Text,
    expectedUpdatedAt: target.updatedAt,
  });
  assert.ok(updatedTarget.updatedAt > target.updatedAt);

  // Create one linked note and one unlinked mention note + one code-only note (must NOT count as unlinked mention).
  const linkedSource = service.createNote({
    title: 'Hover Descent Notes',
    content: 'See [[Vortex Ring State]] for the descent criterion.',
    paperId: 'paper-alpha',
  });
  const unlinkedSource = service.createNote({
    title: 'Flight Envelope Review',
    content: 'During steep descent, Vortex Ring State reduces thrust efficiency.',
    paperId: 'paper-beta',
  });
  service.createNote({
    title: 'Code Only Note',
    content: '```\nconst topic = "Vortex Ring State";\n```',
  });

  // 1. Backlinks + unlinked mentions
  const backlinksOnly = getNoteBacklinks(service, { noteId: target.noteId });
  assert.equal(backlinksOnly.total, 1);
  assert.equal(backlinksOnly.backlinks[0].sourceNoteId, linkedSource.noteId);
  assert.equal(backlinksOnly.unlinkedMentions, undefined);

  const backlinksWithUnlinked = getNoteBacklinks(service, {
    noteId: target.noteId,
    includeUnlinkedMentions: true,
  });
  assert.equal(backlinksWithUnlinked.total, 1);
  assert.equal(backlinksWithUnlinked.unlinkedMentionTotal, 1);
  assert.equal(backlinksWithUnlinked.unlinkedMentions[0].noteId, unlinkedSource.noteId);
  assert.match(backlinksWithUnlinked.unlinkedMentions[0].matched, /vortex ring state/i);

  // 2. Revisions list & reading a specific revision snapshot
  const revList = listNoteRevisions(service, { noteId: target.noteId });
  assert.ok(revList.total >= 1);
  const firstRevId = revList.revisions[0].id;
  const revDetail = listNoteRevisions(service, { noteId: target.noteId, revisionId: firstRevId });
  assert.equal(revDetail.revision.id, firstRevId);
  assert.match(revDetail.revision.contentText, /Core definition of vortex ring state/i);
  assert.ok(revDetail.revision.contentJson);

  // 3. Corrupt notes_fts to simulate lag, inspect status, then rebuild FTS-only and hybrid.
  const rawNotesDb = new DatabaseSync(service.appPaths.notesDatabasePath);
  try {
    rawNotesDb.prepare('DELETE FROM notes_fts').run();
  } finally {
    rawNotesDb.close();
  }

  const staleStatus = getNotesIndexStatus(service);
  assert.equal(staleStatus.fts.stale, true);
  assert.equal(staleStatus.fts.ftsCount, 0);
  assert.equal(staleStatus.fts.lagCount, 4);
  assert.equal(staleStatus.vector.readyCount, 0);
  assert.equal(staleStatus.vector.unindexedCount, 4);

  const ftsRebuild = await rebuildNotesIndex(service, { mode: 'fts' });
  assert.equal(ftsRebuild.resolvedMode, 'fts');
  assert.equal(ftsRebuild.fts.rebuilt, true);
  assert.equal(ftsRebuild.fts.indexedCount, 4);
  assert.equal(ftsRebuild.vector.skipped, true);
  assert.equal(embedCalls, 0);
  assert.ok(readExternalWriteMarker(dataDir).state.notes.revision >= 1);

  const afterFts = getNotesIndexStatus(service);
  assert.equal(afterFts.fts.stale, false);
  assert.equal(afterFts.fts.coverageRatio, 1);

  // Hybrid rebuild using injected embedBatchFn
  const hybridRebuild = await rebuildNotesIndex(service, { mode: 'hybrid' });
  assert.equal(hybridRebuild.resolvedMode, 'hybrid');
  assert.equal(hybridRebuild.vector.skipped, false);
  assert.equal(hybridRebuild.vector.indexedCount, 4);
  assert.equal(hybridRebuild.vector.failedCount, 0);
  assert.ok(embedCalls > 0);

  const afterHybrid = getNotesIndexStatus(service);
  assert.equal(afterHybrid.vector.readyCount, 4);
  assert.equal(afterHybrid.vector.lagCount, 0);
  assert.equal(afterHybrid.vector.coverageRatio, 1);

  // Hybrid rebuild without embedding configured fails fast with EMBEDDING_NOT_CONFIGURED
  const noEmbedService = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  try {
    await assert.rejects(
      () => rebuildNotesIndex(noEmbedService, { mode: 'hybrid' }),
      (err: any) => err?.code === 'EMBEDDING_NOT_CONFIGURED',
    );
    const autoNoEmbed = await rebuildNotesIndex(noEmbedService, { mode: 'auto' });
    assert.equal(autoNoEmbed.resolvedMode, 'fts');
    assert.equal(autoNoEmbed.vector.skipped, true);
    assert.equal(autoNoEmbed.vector.reason, 'EMBEDDING_NOT_CONFIGURED');
  } finally {
    noEmbedService.close();
  }

  // 4. Trash & restore preserving folder and all anchors
  service.deleteNote({ noteId: target.noteId });
  const trash = listNoteTrash(service, {});
  assert.equal(trash.total, 1);
  assert.equal(trash.notes[0].id, target.noteId);
  assert.equal(trash.notes[0].folderId, folder.id);
  assert.equal(trash.notes[0].folderExists, true);
  assert.equal(trash.notes[0].anchorCount, 1);

  const notesRevBeforeRestore = readExternalWriteMarker(dataDir).state.notes.revision;
  const restored = restoreNote(service, { noteId: target.noteId });
  assert.equal(restored.restored, true);
  assert.equal(restored.alreadyActive, false);
  assert.equal(restored.folderId, folder.id);
  assert.equal(restored.anchorCount, 1);
  assert.equal(restored.note.anchors[0].id, 'anc-vrs-1');
  assert.ok(readExternalWriteMarker(dataDir).state.notes.revision > notesRevBeforeRestore);

  // Trash is now empty and note is readable via get_note
  assert.equal(listNoteTrash(service, {}).total, 0);
  const fullRestored = service.getNote({ noteId: target.noteId });
  assert.equal(fullRestored.note.folderId, folder.id);
  assert.equal(fullRestored.note.anchors.length, 1);
  assert.equal(fullRestored.note.anchors[0].id, 'anc-vrs-1');
});

test('comparison matrix CRUD + export (Markdown & CSV) + external write marker + version check', (t) => {
  const { dataDir, service } = setupFixture(t, 'matrix-crud');

  const created = manageComparisonMatrix(service, {
    action: 'create',
    title: 'eVTOL Acoustic Benchmark',
    paperIds: ['paper-alpha', 'paper-beta'],
    columns: [
      { id: 'method', label: 'Method', prompt: 'Aerodynamic solver' },
      { id: 'noise', label: 'Noise Metric' },
    ],
  });
  assert.equal(created.action, 'create');
  assert.equal(created.cells.length, 4);
  const matrixId = created.matrixId;
  const revAfterCreate = readExternalWriteMarker(dataDir).state.library.revision;
  assert.ok(revAfterCreate >= 1);

  // List all matrices (RO)
  const listed = listComparisonMatrices(service, {});
  assert.equal(listed.total, 1);
  assert.equal(listed.matrices[0].id, matrixId);
  assert.equal(listed.matrices[0].cellCount, 4);
  assert.equal(listed.matrices[0].completedCellCount, 0);

  // Update a cell with provenance
  const cellUpd = manageComparisonMatrix(service, {
    action: 'update_cell',
    matrixId,
    paperId: 'paper-alpha',
    columnId: 'method',
    value: 'STAR-CCM+ DES + FWH',
    quote: 'Detached Eddy Simulation coupled with Ffowcs Williams-Hawkings.',
    pageIndex: 4,
    blockId: 'b-401',
  });
  assert.equal(cellUpd.cell.value, 'STAR-CCM+ DES + FWH');
  assert.equal(cellUpd.cell.status, 'done');
  assert.equal(cellUpd.cell.pageIndex, 4);
  assert.equal(cellUpd.cell.blockId, 'b-401');
  const revAfterUpdate = readExternalWriteMarker(dataDir).state.library.revision;
  assert.ok(revAfterUpdate > revAfterCreate);

  // Fetch single matrix with full columns & cells (RO)
  const detail = listComparisonMatrices(service, { matrixId });
  assert.equal(detail.matrix.id, matrixId);
  assert.equal(detail.matrix.columns.length, 2);
  assert.equal(detail.cells.length, 4);
  assert.equal(
    detail.cells.find((c: any) => c.paperId === 'paper-alpha' && c.columnId === 'method').value,
    'STAR-CCM+ DES + FWH',
  );

  // Export Markdown & CSV without mutating external write revision
  const mdExport = manageComparisonMatrix(service, {
    action: 'export',
    matrixId,
    format: 'markdown',
  });
  assert.equal(mdExport.format, 'markdown');
  assert.match(mdExport.content, /\| Paper \| Method \| Noise Metric \|/);
  assert.match(mdExport.content, /STAR-CCM\+ DES \+ FWH/);

  const csvExport = manageComparisonMatrix(service, {
    action: 'export',
    matrixId,
    format: 'csv',
  });
  assert.equal(csvExport.format, 'csv');
  assert.match(csvExport.content, /^Paper,Method,Noise Metric/m);
  assert.equal(readExternalWriteMarker(dataDir).state.library.revision, revAfterUpdate);

  // Stale expectedUpdatedAt rejected on delete
  assert.throws(
    () => manageComparisonMatrix(service, {
      action: 'delete',
      matrixId,
      expectedUpdatedAt: 1,
    }),
    (err: any) => err?.code === 'PAPER_CONFLICT',
  );

  // Delete matrix
  const deleted = manageComparisonMatrix(service, {
    action: 'delete',
    matrixId,
    expectedUpdatedAt: cellUpd.updatedAt,
  });
  assert.equal(deleted.deleted, true);
  assert.ok(readExternalWriteMarker(dataDir).state.library.revision > revAfterUpdate);
  assert.equal(listComparisonMatrices(service, {}).total, 0);
});

test('PDF bookmarks CRUD via pdfBookmarkStore + ownership & version checks', (t) => {
  const { dataDir, service } = setupFixture(t, 'bookmarks-crud');

  const bm1 = managePdfBookmarks(service, {
    action: 'upsert',
    paperId: 'paper-alpha',
    pageNumber: 7,
    title: 'Key Hover Thrust Equation',
    color: '#f59e0b',
    note: 'Compare with Fig. 4',
  });
  assert.equal(bm1.created, true);
  assert.equal(bm1.bookmark.pageNumber, 7);
  const rev1 = readExternalWriteMarker(dataDir).state.library.revision;
  assert.ok(rev1 >= 1);

  const bm2 = managePdfBookmarks(service, {
    action: 'upsert',
    paperId: 'paper-alpha',
    pageNumber: 2,
    title: 'Introduction Setup',
  });
  assert.equal(bm2.created, true);

  // List bookmarks sorted by pageNumber ASC
  const listed = listPdfBookmarks(service, { paperId: 'paper-alpha' });
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.bookmarks.map((b: any) => b.pageNumber), [2, 7]);

  // Update existing bookmark
  const updated = managePdfBookmarks(service, {
    action: 'upsert',
    bookmarkId: bm1.bookmarkId,
    paperId: 'paper-alpha',
    pageNumber: 8,
    title: 'Updated Thrust Equation',
    expectedUpdatedAt: bm1.updatedAt,
  });
  assert.equal(updated.created, false);
  assert.equal(updated.bookmark.pageNumber, 8);
  assert.equal(updated.bookmark.title, 'Updated Thrust Equation');

  // Cross-paper reassignment rejected
  assert.throws(
    () => managePdfBookmarks(service, {
      action: 'upsert',
      bookmarkId: bm1.bookmarkId,
      paperId: 'paper-beta',
      pageNumber: 1,
      title: 'Wrong Paper',
    }),
    (err: any) => err?.code === 'BOOKMARK_PAPER_MISMATCH',
  );

  // Stale version conflict on delete
  assert.throws(
    () => managePdfBookmarks(service, {
      action: 'delete',
      bookmarkId: bm1.bookmarkId,
      expectedUpdatedAt: 1,
    }),
    (err: any) => err?.code === 'PAPER_CONFLICT',
  );

  // Delete bookmark
  const deleted = managePdfBookmarks(service, {
    action: 'delete',
    bookmarkId: bm1.bookmarkId,
    expectedUpdatedAt: updated.updatedAt,
  });
  assert.equal(deleted.deleted, true);
  assert.equal(listPdfBookmarks(service, { paperId: 'paper-alpha' }).total, 1);
  assert.ok(readExternalWriteMarker(dataDir).state.library.revision > rev1);
});

test('manage_annotations routes exclusively via noteStore: ADR-0002 anchor fidelity, version conflict, type guard, and soft-delete recovery', (t) => {
  const { dataDir, service } = setupFixture(t, 'annotations-adr0002');

  // Create highlight annotation with verified PDF anchor
  const created = manageAnnotations(service, {
    action: 'create',
    paperId: 'paper-alpha',
    annotationType: 'highlight',
    title: 'Blade-Vortex Interaction Highlight',
    excerpt: 'Tip vortex impingement causes impulsive acoustic peaks.',
    content: 'Important BVI mechanism note.',
    pageNumber: 5,
    highlightColor: '#fef08a',
    tags: ['bvi', 'acoustics'],
    anchors: [{
      id: 'anc-bvi-1',
      paperId: 'paper-alpha',
      pageNumber: 5,
      excerpt: 'Tip vortex impingement causes impulsive acoustic peaks.',
      label: 'P5',
    }],
  });
  assert.equal(created.action, 'create');
  assert.equal(created.annotation.type, 'highlight');
  assert.equal(created.annotation.pageNumber, 5);
  assert.equal(created.annotation.highlightColor, '#fef08a');
  assert.equal(created.annotation.anchors.length, 1);
  assert.equal(created.annotation.anchors[0].id, 'anc-bvi-1');
  assert.equal(created.annotation.contentFormat, 'tiptap-json');
  const notesRev1 = readExternalWriteMarker(dataDir).state.notes.revision;
  assert.ok(notesRev1 >= 1);

  // ADR-0002: Body update dropping anchor MUST be rejected with NOTE_ANCHOR_MISSING
  assert.throws(
    () => manageAnnotations(service, {
      action: 'update',
      annotationId: created.annotationId,
      content: 'Rewritten body that accidentally dropped the anchor.',
      expectedUpdatedAt: created.updatedAt,
    }),
    (err: any) => err?.code === 'NOTE_ANCHOR_MISSING',
  );

  // ADR-0002: contentJson update tampering with noteAnchorBlock excerpt restores canonical verbatim excerpt
  const tamperedDoc = structuredClone(created.annotation.contentJson);
  const anchorBlock = tamperedDoc.content.find((n: any) => n.type === 'noteAnchorBlock');
  assert.ok(anchorBlock, 'Expected noteAnchorBlock in created annotation contentJson');
  anchorBlock.attrs.excerpt = 'FABRICATED EXCERPT';
  tamperedDoc.content.unshift({
    type: 'paragraph',
    content: [{ type: 'text', text: 'Verified analytical comment.' }],
  });

  const updatedBody = manageAnnotations(service, {
    action: 'update',
    annotationId: created.annotationId,
    contentJson: tamperedDoc,
    expectedUpdatedAt: created.updatedAt,
  });
  const storedBlock = updatedBody.annotation.contentJson.content.find((n: any) => n.type === 'noteAnchorBlock');
  assert.equal(storedBlock.attrs.excerpt, 'Tip vortex impingement causes impulsive acoustic peaks.');

  // Metadata-only update preserves contentJson & anchors
  const updatedMeta = manageAnnotations(service, {
    action: 'update',
    annotationId: created.annotationId,
    highlightColor: '#bbf7d0',
    tags: ['bvi', 'verified'],
    expectedUpdatedAt: updatedBody.updatedAt,
  });
  assert.equal(updatedMeta.annotation.highlightColor, '#bbf7d0');
  assert.equal(updatedMeta.annotation.pageNumber, 5);
  assert.equal(updatedMeta.annotation.anchors.length, 1);

  // Stale expectedUpdatedAt rejected with NOTE_CONFLICT
  assert.throws(
    () => manageAnnotations(service, {
      action: 'update',
      annotationId: created.annotationId,
      title: 'Stale Write',
      expectedUpdatedAt: created.updatedAt,
    }),
    (err: any) => err?.code === 'NOTE_CONFLICT',
  );

  // Standalone note cannot be mutated via manage_annotations
  const standalone = service.createNote({ title: 'Regular Note', content: 'Not an annotation.' });
  assert.throws(
    () => manageAnnotations(service, {
      action: 'update',
      annotationId: standalone.noteId,
      title: 'Should Reject',
    }),
    (err: any) => err?.code === 'INVALID_ANNOTATION_TYPE',
  );

  // Delete is soft-delete into trash, recoverable via restore_note with anchors intact
  const deleted = manageAnnotations(service, {
    action: 'delete',
    annotationId: created.annotationId,
    expectedUpdatedAt: updatedMeta.updatedAt,
  });
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.softDeleted, true);

  const trash = listNoteTrash(service, {});
  assert.equal(trash.total, 1);
  assert.equal(trash.notes[0].id, created.annotationId);
  assert.equal(trash.notes[0].type, 'highlight');
  assert.equal(trash.notes[0].anchorCount, 1);

  const recovered = restoreNote(service, { noteId: created.annotationId });
  assert.equal(recovered.restored, true);
  assert.equal(recovered.anchorCount, 1);

  // Verify FTS search finds the restored annotation
  const noteStore = createNoteStore(service.appPaths);
  try {
    const search = noteStore.searchNotes({ query: 'Verified analytical comment' });
    assert.ok(search.rows.some((r: any) => r.id === created.annotationId));
  } finally {
    noteStore.close();
  }
});

test('manage_qa_sessions: create, rename, update_scope (preserves messages), checked upsert (create vs overwrite), and transactional delete returning deletedMessageCount', (t) => {
  const { dataDir, service } = setupFixture(t, 'qa-sessions-write');

  // 1. Create a paper-scoped QA session with 2 messages
  const created = manageQaSessions(service, {
    action: 'create',
    sessionId: 'qa-hover-1',
    scopeType: 'paper',
    paperId: 'paper-alpha',
    title: 'Hover Efficiency Discussion',
    ragScopeMode: 'current',
    messages: [
      { id: 'm1', role: 'user', content: 'What is the figure of merit?' },
      { id: 'm2', role: 'assistant', content: 'The figure of merit reaches 0.78 in hover.' },
    ],
  });
  assert.equal(created.action, 'create');
  assert.equal(created.created, true);
  assert.equal(created.messageCount, 2);
  const libRev1 = readExternalWriteMarker(dataDir).state.library.revision;
  assert.ok(libRev1 >= 1);

  // Duplicate create rejected
  assert.throws(
    () => manageQaSessions(service, {
      action: 'create',
      sessionId: 'qa-hover-1',
      scopeType: 'paper',
      paperId: 'paper-alpha',
      title: 'Duplicate',
    }),
    (err: any) => err?.code === 'QA_SESSION_ALREADY_EXISTS',
  );

  // 2. Rename updates title & syncs FTS
  const renamed = manageQaSessions(service, {
    action: 'rename',
    sessionId: 'qa-hover-1',
    title: 'Hover Figure of Merit Deep Dive',
  });
  assert.equal(renamed.title, 'Hover Figure of Merit Deep Dive');
  const libDbCheck = service.getLibraryDb();
  try {
    const ftsHit = libDbCheck.prepare(
      "SELECT session_id FROM qa_search_fts WHERE qa_search_fts MATCH '\"Figure of Merit\"'",
    ).all();
    assert.ok(ftsHit.some((r: any) => r.session_id === 'qa-hover-1'));
  } finally {
    libDbCheck.close();
  }

  // 3. update_scope changes scope WITHOUT cascading/dropping existing qa_messages
  const rescoped = manageQaSessions(service, {
    action: 'update_scope',
    sessionId: 'qa-hover-1',
    ragScopeMode: 'selected',
    scopePaperIds: ['paper-alpha', 'paper-beta'],
  });
  assert.equal(rescoped.session.ragScopeMode, 'selected');
  assert.deepEqual(rescoped.session.ragScopePaperIds, ['paper-alpha', 'paper-beta']);
  assert.equal(rescoped.session.messageCount, 2);
  assert.equal(rescoped.session.messages.length, 2);

  // 4. upsert create branch (brand-new session)
  const upsertedNew = manageQaSessions(service, {
    action: 'upsert',
    sessionId: 'qa-global-2',
    scopeType: 'global',
    title: 'Global Synthesis',
    messages: [{ id: 'g1', role: 'user', content: 'Compare rotorcraft noise across library.' }],
  });
  assert.equal(upsertedNew.mode, 'created');
  assert.equal(upsertedNew.created, true);
  assert.equal(upsertedNew.overwritten, false);

  // 5. upsert overwrite branch MUST require matching expectedUpdatedAt
  assert.throws(
    () => manageQaSessions(service, {
      action: 'upsert',
      sessionId: 'qa-hover-1',
      title: 'Missing Version Overwrite',
    }),
    (err: any) => err?.code === 'QA_SESSION_CONFLICT',
  );
  assert.throws(
    () => manageQaSessions(service, {
      action: 'upsert',
      sessionId: 'qa-hover-1',
      title: 'Stale Version Overwrite',
      expectedUpdatedAt: 1,
    }),
    (err: any) => err?.code === 'QA_SESSION_CONFLICT',
  );

  // Valid upsert overwrite appending a 3rd message (pruneRemovedMessages: false)
  const upsertedOverwrite = manageQaSessions(service, {
    action: 'upsert',
    sessionId: 'qa-hover-1',
    title: 'Hover Figure of Merit Deep Dive v2',
    expectedUpdatedAt: rescoped.updatedAt,
    pruneRemovedMessages: false,
    messages: [
      { id: 'm3', role: 'user', content: 'How does tip Mach number affect noise?' },
    ],
  });
  assert.equal(upsertedOverwrite.mode, 'overwritten');
  assert.equal(upsertedOverwrite.created, false);
  assert.equal(upsertedOverwrite.overwritten, true);
  assert.equal(upsertedOverwrite.messageCount, 3);
  assert.equal(upsertedOverwrite.session.messages.length, 3);

  // 6. Transactional delete counts linked qa_messages (3) before deleting and cleans FTS
  const libRevBeforeDelete = readExternalWriteMarker(dataDir).state.library.revision;
  const deleted = manageQaSessions(service, {
    action: 'delete',
    sessionId: 'qa-hover-1',
    expectedUpdatedAt: upsertedOverwrite.updatedAt,
  });
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.deletedMessageCount, 3);
  assert.ok(readExternalWriteMarker(dataDir).state.library.revision > libRevBeforeDelete);

  // Verify DB rows & FTS rows are completely removed
  const verifyDb = service.getLibraryDb();
  try {
    const remainingMsgs = Number(
      verifyDb.prepare('SELECT COUNT(*) AS n FROM qa_messages WHERE session_id = ?').get('qa-hover-1')?.n,
    );
    const remainingFts = Number(
      verifyDb.prepare('SELECT COUNT(*) AS n FROM qa_search_fts WHERE session_id = ?').get('qa-hover-1')?.n,
    );
    assert.equal(remainingMsgs, 0);
    assert.equal(remainingFts, 0);
  } finally {
    verifyDb.close();
  }
});
