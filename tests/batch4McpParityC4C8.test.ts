import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { flattenMineruPages, parseMineruPages } from '../src/services/mineru.ts';

const require = createRequire(import.meta.url);
const { PDFDocument } = require('pdf-lib');
const {
  PaperQuayKnowledgeService,
  detectDesktopAppRunning,
  resolveAppPaths,
} = require('../electron/mcp/knowledgeMcpService.cjs');
const {
  TOOLS,
  TOOL_ANNOTATIONS,
  handleMessage,
} = require('../electron/mcp/mcpTools.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createGraphSnapshotCache } = require('../electron/backend/graphSnapshotCache.cjs');
const { defaultAttachmentAvailabilityCache, invalidateAttachmentAvailability } = require('../electron/backend/libraryAttachmentAvailability.cjs');
const {
  computeRepairBlockOrigHash,
  PDFJS_REPAIR_PATCH_FILENAME,
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
} = require('../src/shared/pdfjsBlockRepairCore.cjs');
const { buildMineruCachePathCandidates } = require('../src/shared/mineruCachePaths.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Windows SQLite WAL handle release tolerance in temp dirs.
  }
}

function createTestAppPaths(dir: string) {
  return {
    ...resolveAppPaths(dir),
    libraryPath: path.join(dir, 'paperquay-library.json'),
    mineruCacheDir: path.join(dir, '.mineru-cache'),
  };
}

function writeMinimalPdf(filePath: string, body = 'sample') {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `%PDF-1.7\n% ${body}\n%%EOF\n`, 'utf8');
  return filePath;
}

async function writeRealPdf(filePath: string, width = 612) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const doc = await PDFDocument.create();
  doc.addPage([width, 792]);
  const bytes = Buffer.from(await doc.save());
  writeFileSync(filePath, bytes);
  return {
    filePath,
    fileSize: bytes.length,
    contentHash: createHash('sha256').update(bytes).digest('hex'),
  };
}

test('C4: MinerU v1 content_list.json (with pdfjs sidecar, table_body, chart) and middle.json align blockIds and text between Desktop and MCP', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-c4-mineru-'));
  const cacheRoot = path.join(dir, '.mineru-cache');
  const storageDir = path.join(dir, 'paperquay-data');
  try {
    const appPaths = createTestAppPaths(dir);
    const store = createLibraryStore(appPaths);
    const paperV1Id = 'paper-c4-v1';
    const paperMidId = 'paper-c4-mid';
    const pdf1 = writeMinimalPdf(path.join(storageDir, 'v1.pdf'), 'v1');
    const pdf2 = writeMinimalPdf(path.join(storageDir, 'mid.pdf'), 'mid');
    store.savePaper({
      id: paperV1Id,
      title: 'V1 Mineru Paper',
      year: '2025',
      authors: [],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [{
        id: 'att-1',
        paperId: paperV1Id,
        kind: 'pdf',
        storedPath: pdf1,
        fileName: 'v1.pdf',
        mimeType: 'application/pdf',
        fileSize: 24,
        createdAt: 1,
        missing: false,
      }],
      importedAt: 1,
      updatedAt: 1,
    });
    store.savePaper({
      id: paperMidId,
      title: 'Middle Json Paper',
      year: '2025',
      authors: [],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [{
        id: 'att-2',
        paperId: paperMidId,
        kind: 'pdf',
        storedPath: pdf2,
        fileName: 'mid.pdf',
        mimeType: 'application/pdf',
        fileSize: 24,
        createdAt: 1,
        missing: false,
      }],
      importedAt: 1,
      updatedAt: 1,
    });
    store.close();

    // 1. MinerU v1 flat content_list.json with heading + pdfjs repair sidecar + table_body + chart
    const v1CacheDir = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: `native-library:${paperV1Id}`,
      itemKey: paperV1Id,
      title: 'V1 Mineru Paper',
    })[0].directory;
    mkdirSync(path.join(v1CacheDir, 'images'), { recursive: true });
    writeFileSync(path.join(v1CacheDir, 'images', 'chart1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

    const v1Raw = [
      { type: 'text', text: '1. \uFFFDerodynamic Setup', text_level: 1, page_idx: 0, bbox: [10, 10, 500, 50] },
      {
        type: 'table',
        table_caption: ['Table 1. Rotor summary'],
        table_body: '<table><tr><th>Metric</th><th>Value</th></tr><tr><td>Thrust</td><td>42 N</td></tr></table>',
        page_idx: 0,
        bbox: [10, 100, 900, 300],
      },
      {
        type: 'chart',
        chart_caption: ['Figure 2. Torque curve'],
        img_path: 'images/chart1.png',
        page_idx: 1,
        bbox: [10, 50, 900, 450],
      },
    ];
    const v1JsonPath = path.join(v1CacheDir, 'content_list.json');
    writeFileSync(v1JsonPath, JSON.stringify(v1Raw), 'utf8');
    const v1Stat = statSync(v1JsonPath);
    const sourceSignature = `content_list.json:${v1Stat.mtimeMs}:${v1Stat.size}`;
    // Desktop blockIds & normalized block for real origHash
    const desktopV1Blocks = flattenMineruPages(parseMineruPages(v1Raw));
    assert.deepEqual(
      desktopV1Blocks.map((b) => b.blockId),
      ['page-1-block-1', 'page-1-block-2', 'page-2-block-1'],
    );
    writeFileSync(path.join(v1CacheDir, PDFJS_REPAIR_PATCH_FILENAME), JSON.stringify({
      schemaVersion: PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
      sourceSignature,
      pdfFingerprint: 'fp-v1',
      blocks: {
        'page-1-block-1': {
          origHash: computeRepairBlockOrigHash(desktopV1Blocks[0]),
          spans: {
            text: '1. Aerodynamic Setup',
          },
        },
      },
    }), 'utf8');

    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    const v1Outline = service.getPaperOutline({ paperId: paperV1Id });
    assert.equal(v1Outline.sections.length, 1);
    assert.equal(v1Outline.sections[0].blockId, desktopV1Blocks[0].blockId);
    assert.equal(v1Outline.sections[0].title, '1. Aerodynamic Setup', 'v1 pdfjs repair patch must apply');

    const v1Table = service.readPaperFigure({ paperId: paperV1Id, blockId: desktopV1Blocks[1].blockId });
    assert.equal(v1Table.found, true);
    assert.equal(v1Table.type, 'table');
    assert.match(v1Table.tableText, /Thrust/);
    assert.match(v1Table.tableText, /42 N/);

    // Page-level figure fallback on page 1 must find normalized chart block!
    const v1Chart = service.readPaperFigure({ paperId: paperV1Id, pageIndex: 1 });
    assert.equal(v1Chart.found, true);
    assert.equal(v1Chart.blockId, desktopV1Blocks[2].blockId);
    assert.equal(v1Chart.imageAvailable, true);
    assert.match(v1Chart.caption, /Torque curve/);

    // 2. middle.json with para_blocks[].lines[].spans[] and nested blocks
    const midCacheDir = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: `native-library:${paperMidId}`,
      itemKey: paperMidId,
      title: 'Middle Json Paper',
    })[0].directory;
    mkdirSync(path.join(midCacheDir, 'images'), { recursive: true });
    writeFileSync(path.join(midCacheDir, 'images', 'fig_mid.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1]));

    const middleRaw = {
      pdf_info: [
        {
          page_idx: 0,
          page_size: [600, 800],
          para_blocks: [
            {
              type: 'title',
              bbox: [50, 50, 400, 80],
              lines: [
                {
                  spans: [
                    { type: 'text', content: '2. Governing ' },
                    { type: 'inline_equation', content: 'C_T' },
                    { type: 'text', content: ' Model' },
                  ],
                },
              ],
            },
            {
              type: 'image',
              bbox: [50, 120, 500, 400],
              blocks: [
                {
                  type: 'image_body',
                  lines: [{ spans: [{ type: 'image', image_path: 'images/fig_mid.jpg' }] }],
                },
                {
                  type: 'image_caption',
                  lines: [{ spans: [{ type: 'text', content: 'Fig. 1 Rotor wake layout' }] }],
                },
              ],
            },
          ],
        },
      ],
    };
    writeFileSync(path.join(midCacheDir, 'middle.json'), JSON.stringify(middleRaw), 'utf8');

    const desktopMidBlocks = flattenMineruPages(parseMineruPages(middleRaw));
    const midOutline = service.getPaperOutline({ paperId: paperMidId });
    assert.equal(midOutline.sections.length, 1);
    assert.equal(midOutline.sections[0].blockId, desktopMidBlocks[0].blockId);
    assert.match(midOutline.sections[0].title, /2\. Governing/);
    assert.match(midOutline.sections[0].title, /Model/);

    const midFig = service.readPaperFigure({ paperId: paperMidId, pageIndex: 0 });
    assert.equal(midFig.found, true);
    assert.equal(midFig.blockId, desktopMidBlocks[1].blockId);
    assert.equal(midFig.imageAvailable, true);
    assert.match(midFig.caption, /Rotor wake layout/);

    service.close();
  } finally {
    cleanupDir(dir);
  }
});

test('C5: list_categories and get_paper_graph_neighbors perform zero disk writes, and PAPERQUAY_MCP_EMBEDDING=off blocks write-path embeddings', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-c5-readonly-'));
  const previousEmbeddingEnv = process.env.PAPERQUAY_MCP_EMBEDDING;
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;

  try {
    // 1. Seed a library DB + retired ai_suggested graph relation file, then snapshot all filenames & mtimes.
    const appPaths = createTestAppPaths(dir);
    const store = createLibraryStore(appPaths);
    store.savePaper({
      id: 'p-ro-1',
      title: 'Read Only Paper',
      year: '2025',
      authors: [],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [],
      importedAt: 1,
      updatedAt: 1,
    });
    store.savePaper({
      id: 'p-other',
      title: 'Target Paper',
      year: '2025',
      authors: [],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [],
      importedAt: 1,
      updatedAt: 1,
    });
    store.close();

    const relFile = path.join(dir, 'paperquay-knowledge-graph-relations.json');
    const relContent = JSON.stringify({
      version: 1,
      relations: [
        { id: 'r-retired', source: 'paper:p-ro-1', target: 'paper:p-other', type: 'ai_suggested', label: 'old' },
        { id: 'r-user', source: 'paper:p-ro-1', target: 'paper:p-other', type: 'custom_relation', label: 'extends' },
      ],
    });
    writeFileSync(relFile, relContent, 'utf8');
    const relMtimeBefore = statSync(relFile).mtimeMs;
    const dbStatBefore = statSync(appPaths.libraryDatabasePath);

    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    const cats = service.listCategories();
    assert.ok(cats.total >= 1);
    assert.equal(service.libraryStore, null, 'list_categories must NOT open RW libraryStore');

    const neighbors = service.getPaperGraphNeighbors({ paperId: 'p-ro-1' });
    assert.equal(neighbors.customRelations.length, 1, 'ai_suggested must be filtered in memory');
    assert.equal(neighbors.customRelations[0].id, 'r-user');

    const filesAfter = readdirSync(dir);
    assert.equal(
      filesAfter.some((name) => name.includes('ai-suggested-backup') || name.includes('corrupt')),
      false,
      'read-only get_paper_graph_neighbors must not create migration/corrupt backups',
    );
    assert.equal(statSync(relFile).mtimeMs, relMtimeBefore, 'relation store must not be rewritten on read');
    assert.equal(statSync(appPaths.libraryDatabasePath).mtimeMs, dbStatBefore.mtimeMs, 'library DB must not be modified');
    assert.equal(statSync(appPaths.libraryDatabasePath).size, dbStatBefore.size);
    service.close();

    // Missing library DB: list_categories must create ZERO files (never instantiate DB).
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'paperquay-c5-empty-'));
    try {
      const emptySvc = new PaperQuayKnowledgeService({ dataDir: emptyDir, isAppRunning: () => false });
      const emptyCats = emptySvc.listCategories();
      assert.equal(emptyCats.total, 0);
      assert.deepEqual(readdirSync(emptyDir), [], 'list_categories on missing DB must create zero files');
      emptySvc.close();
    } finally {
      cleanupDir(emptyDir);
    }

    // 2. create_note / update_note on a fresh dir without library DB must NOT create paperquay-library.sqlite,
    //    and with PAPERQUAY_MCP_EMBEDDING=' off ' must trigger 0 external embedding HTTP requests.
    const noteOnlyDir = mkdtempSync(path.join(tmpdir(), 'paperquay-c5-note-embed-'));
    try {
      mkdirSync(path.join(noteOnlyDir, '.settings'), { recursive: true });
      writeFileSync(
        path.join(noteOnlyDir, '.settings', 'paperquay.config.json'),
        JSON.stringify({
          settings: {
            embeddingBaseUrl: 'https://embed.example/v1',
            embeddingModel: 'text-embedding-3-small',
          },
          secrets: { embeddingApiKey: 'sk-test' },
        }),
        'utf8',
      );
      process.env.PAPERQUAY_MCP_EMBEDDING = '  OfF ';
      globalThis.fetch = async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 });
      };

      const noteSvc = new PaperQuayKnowledgeService({ dataDir: noteOnlyDir, isAppRunning: () => false });
      const created = noteSvc.createNote({ title: 'No Embed Note', content: 'Hello world' });
      noteSvc.updateNote({ noteId: created.noteId, content: 'Updated content' });
      await noteSvc.drainBackgroundWork({ timeoutMs: 2000 });
      noteSvc.close();

      assert.equal(
        existsSync(path.join(noteOnlyDir, 'paperquay-library.sqlite')),
        false,
        'create_note/update_note must not instantiate paperquay-library.sqlite',
      );
      assert.equal(fetchCalls, 0, 'PAPERQUAY_MCP_EMBEDDING=off must suppress external note embedding requests');
    } finally {
      cleanupDir(noteOnlyDir);
    }
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEmbeddingEnv === undefined) delete process.env.PAPERQUAY_MCP_EMBEDDING;
    else process.env.PAPERQUAY_MCP_EMBEDDING = previousEmbeddingEnv;
    cleanupDir(dir);
  }
});

test('C6 & C7: unmanaged translated PDF remove reports deletedFile=false, concurrent Zotero/category/Linux detection and externalWrite cache invalidation work cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-c6c7-'));
  const externalDir = mkdtempSync(path.join(tmpdir(), 'paperquay-c6c7-ext-'));
  try {
    const appPaths = createTestAppPaths(dir);
    const store = createLibraryStore(appPaths);
    const unmanagedPdfInfo = await writeRealPdf(path.join(externalDir, 'unmanaged-zh.pdf'), 620);
    const unmanagedPdf = unmanagedPdfInfo.filePath;
    store.savePaper({
      id: 'p-c6',
      title: 'Original Title',
      userNote: 'Initial note',
      year: '2025',
      authors: [],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [{
        id: 'att-unmanaged-tr',
        paperId: 'p-c6',
        kind: 'translated-pdf',
        language: 'zh-CN',
        originalPath: unmanagedPdf,
        storedPath: unmanagedPdf,
        relativePath: null,
        fileName: 'unmanaged-zh.pdf',
        mimeType: 'application/pdf',
        fileSize: unmanagedPdfInfo.fileSize,
        contentHash: unmanagedPdfInfo.contentHash,
        ownership: 'external',
        createdAt: 10,
        missing: false,
      }],
      importedAt: 1,
      updatedAt: 100,
    });
    const parentCat = store.saveCategory({
      id: 'cat-parent',
      name: 'Parent',
      parentId: null,
      sortOrder: 0,
      isSystem: false,
      systemKey: null,
      createdAt: 1,
      updatedAt: 10,
    });
    store.close();

    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    const details = service.getPaperDetails({ paperId: 'p-c6' });
    assert.equal(details.attachments[0].language, 'zh-CN');

    // C6: Removing unmanaged translated PDF requires preview confirmation, blocks physical
    // deletion of external files (NOT_MANAGED), and detaches with deletedFile=false.
    await assert.rejects(
      () => service.removeTranslatedPdf({
        paperId: 'p-c6',
        attachmentId: 'att-unmanaged-tr',
        deleteFile: true,
      }),
      (err: any) => err?.code === 'PREVIEW_REQUIRED',
    );
    const blockedPreview = await service.previewAttachmentChange({
      paperId: 'p-c6',
      action: 'remove',
      attachmentId: 'att-unmanaged-tr',
      deleteFile: true,
    });
    assert.equal(
      blockedPreview.blockedReasons.includes('NOT_MANAGED'),
      true,
      `unmanaged file deletion must be blocked as NOT_MANAGED, got: ${JSON.stringify(blockedPreview.blockedReasons)}`,
    );
    await assert.rejects(
      () => service.removeTranslatedPdf({
        paperId: 'p-c6',
        attachmentId: 'att-unmanaged-tr',
        deleteFile: true,
        previewVersion: blockedPreview.previewVersion,
        expectedUpdatedAt: blockedPreview.expectedUpdatedAt,
        requestId: 'c6-remove-delete-blocked',
      }),
      (err: any) => err?.code === 'NOT_MANAGED',
    );
    assert.equal(existsSync(unmanagedPdf), true);

    const detachPreview = await service.previewAttachmentChange({
      paperId: 'p-c6',
      action: 'remove',
      attachmentId: 'att-unmanaged-tr',
      deleteFile: false,
    });
    assert.deepEqual(detachPreview.blockedReasons, []);
    const removed = await service.removeTranslatedPdf({
      paperId: 'p-c6',
      attachmentId: 'att-unmanaged-tr',
      deleteFile: false,
      previewVersion: detachPreview.previewVersion,
      expectedUpdatedAt: detachPreview.expectedUpdatedAt,
      requestId: 'c6-remove-detach',
    });
    assert.equal(removed.deletedFile, false, 'unmanaged file outside storageDir must report deletedFile=false');
    assert.equal(existsSync(unmanagedPdf), true);
    assert.equal(service.getPaperDetails({ paperId: 'p-c6' }).attachments.length, 0);

    // C7: Concurrent child category added under cat-parent must be caught EVEN when only expectedUpdatedAt is supplied!
    const concurrentStore = createLibraryStore(appPaths);
    const childCat = concurrentStore.saveCategory({
      id: 'cat-child-concurrent',
      name: 'Child Added Concurrently',
      parentId: parentCat.id,
      sortOrder: 0,
      isSystem: false,
      systemKey: null,
      createdAt: 2,
      updatedAt: 20,
    });
    concurrentStore.close();

    assert.throws(
      () => service.manageCategory({
        action: 'delete',
        categoryId: parentCat.id,
        expectedUpdatedAt: parentCat.updatedAt,
      }),
      (err: any) => err?.code === 'CATEGORY_CONFLICT',
      'expectedUpdatedAt-only delete must still reject concurrently added child category',
    );
    assert.throws(
      () => service.manageCategory({
        action: 'delete',
        categoryId: parentCat.id,
        expectedUpdatedAt: parentCat.updatedAt,
        expectedCategoryVersions: { [parentCat.id]: parentCat.updatedAt },
      }),
      (err: any) => err?.code === 'CATEGORY_CONFLICT',
      'concurrently added child category missing from expectedCategoryVersions must trigger CATEGORY_CONFLICT',
    );

    // Passing both parent + child versions succeeds and deletes both inside the transaction!
    const delOk = service.manageCategory({
      action: 'delete',
      categoryId: parentCat.id,
      expectedUpdatedAt: parentCat.updatedAt,
      expectedCategoryVersions: {
        [parentCat.id]: parentCat.updatedAt,
        [childCat.id]: childCat.updatedAt,
      },
    });
    assert.equal(delOk.deletedCategoryIds.includes(parentCat.id), true);
    assert.equal(delOk.deletedCategoryIds.includes(childCat.id), true);

    // C7: Zotero duplicate sync preserves concurrent title/userNote edits via applyPaperChange & skips no-op updatedAt bump.
    const zoteroPdf = writeMinimalPdf(path.join(externalDir, 'zotero-dup.pdf'), 'zotero-dup-body');
    const extraCat = service.manageCategory({ action: 'create', name: 'Zotero Target' }).category;
    let simulatedConcurrentEdit = false;
    const zoteroSvc = new PaperQuayKnowledgeService({
      dataDir: dir,
      isAppRunning: () => false,
      zotero: {
        getLocalItemsByKeys: async () => {
          if (!simulatedConcurrentEdit) {
            simulatedConcurrentEdit = true;
            // Simulate concurrent desktop edit to p-c6 before duplicate category attach commits.
            const sideStore = createLibraryStore(appPaths);
            sideStore.applyPaperChange({
              paperId: 'p-c6',
              requireVersion: false,
              change(current: any) {
                current.userNote = 'Concurrent Desktop Note';
              },
            });
            sideStore.close();
          }
          return [{
            itemKey: 'ZKEY1',
            title: 'Original Title',
            localPdfPath: zoteroPdf,
            attachmentFilename: 'zotero-dup.pdf',
          }];
        },
        listLocalCollections: async () => [],
      },
    });
    const firstSync = await zoteroSvc.paperquaySyncFromZotero({
      itemKeys: ['ZKEY1'],
      targetCategoryId: extraCat.id,
      createCollectionCategory: false,
    });
    assert.equal(firstSync.duplicates.length, 1);
    const afterFirstSync = zoteroSvc.getPaperDetails({ paperId: 'p-c6' });
    assert.equal(afterFirstSync.userNote, 'Concurrent Desktop Note', 'concurrent edit must not be overwritten');
    assert.equal(afterFirstSync.categoryIds.includes(extraCat.id), true);
    const updatedAtAfterFirst = afterFirstSync.updatedAt;
    // Second identical duplicate sync is a no-op and must not bump updatedAt.
    await zoteroSvc.paperquaySyncFromZotero({
      itemKeys: ['ZKEY1'],
      targetCategoryId: extraCat.id,
      createCollectionCategory: false,
    });
    assert.equal(zoteroSvc.getPaperDetails({ paperId: 'p-c6' }).updatedAt, updatedAtAfterFirst);
    zoteroSvc.close();

    // C7: Linux lowercase `paperquay` binary detection when `PaperQuay` exits 1
    const linuxCalls: string[] = [];
    const linuxRunning = detectDesktopAppRunning({
      platform: 'linux',
      selfPid: '100',
      execFileSync: (_cmd: string, args: string[]) => {
        linuxCalls.push(args.join(' '));
        if (args[1] === 'PaperQuay') {
          throw Object.assign(new Error('not found'), { status: 1 });
        }
        return '200\n';
      },
    });
    assert.equal(linuxRunning, true);
    assert.deepEqual(linuxCalls, ['-x PaperQuay', '-x paperquay']);

    // C7: Cache invalidation helpers clear graphSnapshotCache and attachment availability cache
    const graphCache = createGraphSnapshotCache();
    graphCache.set({ scope: 'all' }, 'rev-1', { nodes: ['a'] });
    assert.deepEqual(graphCache.get({ scope: 'all' }, 'rev-1'), { nodes: ['a'] });
    graphCache.invalidate();
    assert.equal(graphCache.get({ scope: 'all' }, 'rev-1'), null);

    await defaultAttachmentAvailabilityCache.read(unmanagedPdf);
    assert.ok(defaultAttachmentAvailabilityCache.size >= 1);
    invalidateAttachmentAvailability();
    assert.equal(defaultAttachmentAvailabilityCache.size, 0);

    service.close();
  } finally {
    cleanupDir(dir);
    cleanupDir(externalDir);
  }
});

test('C8: graph/ref matching parity (unstructured, matchedByDoi, active documentKeys, normalized DOI/title) and mcpTools Schema + JSON-RPC 2.0 boundaries', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-c8-'));
  try {
    const appPaths = createTestAppPaths(dir);
    const store = createLibraryStore(appPaths);
    store.savePaper({
      id: 'p-src',
      title: 'Source Aerodynamics Study',
      doi: '10.1000/src-1',
      year: '2025',
      ragEnabled: true,
      authors: [{ id: 'a1', name: 'Alice Smith', sortOrder: 0 }],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [],
      importedAt: 1,
      updatedAt: 1,
    });
    store.savePaper({
      id: 'p-target-doi',
      title: 'Prefixed DOI Target Paper',
      doi: '10.1000/Target.ABC',
      year: '2023',
      ragEnabled: true,
      authors: [{ id: 'a2', name: 'Bob Jones', sortOrder: 0 }],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [],
      importedAt: 2,
      updatedAt: 2,
    });
    store.savePaper({
      id: 'p-target-title',
      title: 'Rotor-Wake: High-Order Simulation',
      doi: '10.1000/real-doi-999',
      year: '2022',
      ragEnabled: true,
      authors: [{ id: 'a3', name: 'Carol Lee', sortOrder: 0 }],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [],
      importedAt: 3,
      updatedAt: 3,
    });
    store.savePaper({
      id: 'p-excluded',
      title: 'Excluded RAG Paper',
      year: '2024',
      ragEnabled: false,
      authors: [],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: [],
      importedAt: 4,
      updatedAt: 4,
    });

    const db = store.getDatabase();
    db.prepare("UPDATE papers SET rag_enabled = 0 WHERE id = 'p-excluded'").run();
    db.prepare(`
      INSERT INTO paper_references (paper_id, seq, doi, title, authors, year, unstructured, fetched_at)
      VALUES
        ('p-src', 1, 'https://doi.org/10.1000/target.abc', NULL, 'Bob Jones', '2023', NULL, 100),
        ('p-src', 2, '10.1000/wrong-doi-in-ref', 'Rotor Wake High Order Simulation', 'Carol Lee', '2022', NULL, 100),
        ('p-src', 3, NULL, NULL, NULL, NULL, 'Jones, B. (2023). Prefixed DOI Target Paper. doi:10.1000/target.abc', 100)
    `).run();
    store.close();

    // Seed RAG document vectors including excluded + deleted papers to verify active documentKeys filtering.
    const ragStore = createRagStore(appPaths, { skipOrphanStagingCleanup: true });
    ragStore.close();
    const ragDb = new DatabaseSync(appPaths.ragDatabasePath);
    const vecBuf = (vals: number[]) => Buffer.from(new Float32Array(vals).buffer);
    const insertDocVec = ragDb.prepare(`
      INSERT INTO rag_document_vectors (document_key, dimension, embedding_model_key, embedding, chunk_count, source_types_json, updated_at)
      VALUES (?, 4, 'model-a', ?, 5, '["mineru-markdown"]', 100)
    `);
    insertDocVec.run('p-src', vecBuf([1, 0, 0, 0]));
    insertDocVec.run('p-target-doi', vecBuf([0.95, 0.31, 0, 0]));
    insertDocVec.run('p-target-title', vecBuf([0.2, 0.98, 0, 0]));
    insertDocVec.run('p-excluded', vecBuf([0.99, 0.05, 0, 0]));
    insertDocVec.run('p-deleted-ghost', vecBuf([0.99, 0.01, 0, 0]));
    ragDb.close();

    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });

    // 1. list_paper_references resolves prefixed DOI and punctuation-variant title
    const refs = service.listPaperReferences({ paperId: 'p-src', resolveInLibrary: true });
    assert.equal(refs.references[0].paperId, 'p-target-doi', 'prefixed https://doi.org/ must match');
    assert.equal(refs.references[1].paperId, 'p-target-title', 'punctuation-variant title must match');
    assert.equal(refs.references[2].paperId, 'p-target-doi', 'unstructured reference DOI must match');

    // 2. get_paper_graph_neighbors sets accurate matchedByDoi & filters excluded/deleted from semanticNeighbors
    const graph = service.getPaperGraphNeighbors({
      paperId: 'p-src',
      minCenteredCosine: -1,
    });
    const citeDoi = graph.citations.cites.find((c: any) => c.paperId === 'p-target-doi');
    const citeTitle = graph.citations.cites.find((c: any) => c.paperId === 'p-target-title');
    assert.ok(citeDoi);
    assert.equal(citeDoi.matchedByDoi, true);
    assert.ok(citeTitle);
    assert.equal(citeTitle.matchedByDoi, false, 'title match with non-matching ref DOI must have matchedByDoi=false');
    assert.equal(
      graph.semanticNeighbors.some((n: any) => n.paperId === 'p-excluded' || n.paperId === 'p-deleted-ghost'),
      false,
      'excluded and deleted papers must never appear in semanticNeighbors',
    );
    service.close();

    // 3. Schema validity & TOOL_ANNOTATIONS
    for (const tool of TOOLS) {
      assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema must be object`);
      for (const [propName, propSchema] of Object.entries(tool.inputSchema.properties || {})) {
        const schemaObj = propSchema as Record<string, unknown>;
        assert.ok(
          schemaObj.type || schemaObj.oneOf || schemaObj.anyOf || schemaObj.enum,
          `${tool.name}.properties.${propName} must declare a valid JSON Schema type`,
        );
      }
    }
    const updatePaperTool = TOOLS.find((t: any) => t.name === 'update_paper');
    assert.deepEqual(updatePaperTool.inputSchema.properties.year.type, ['string', 'integer', 'null']);
    const searchKbTool = TOOLS.find((t: any) => t.name === 'search_knowledge_base');
    assert.equal(searchKbTool.inputSchema.properties.maxChunksPerPaper.type, 'integer');
    assert.equal(TOOL_ANNOTATIONS.attach_translated_pdf.destructiveHint, false);

    // 4. JSON-RPC 2.0 boundaries: batch arrays, empty batch, id: null, non-object arguments, maxChunksPerPaper no warning
    const fakeService = {
      searchKnowledgeBase: async () => ({ results: [], total: 0 }),
    };
    const errors: Array<{ id: unknown; code: number; message: string }> = [];
    const results: Array<{ id: unknown; result: unknown }> = [];
    const raws: unknown[] = [];

    // Empty batch -> -32600
    await handleMessage({
      service: fakeService,
      message: [],
      sendResult: (id: unknown, result: unknown) => results.push({ id, result }),
      sendError: (id: unknown, code: number, message: string) => errors.push({ id, code, message }),
      sendRaw: (raw: unknown) => raws.push(raw),
    });
    assert.equal(errors[0].code, -32600);
    assert.equal(errors[0].id, null);

    // Explicit id: null -> -32600 (not swallowed as notification)
    errors.length = 0;
    await handleMessage({
      service: fakeService,
      message: { jsonrpc: '2.0', id: null, method: 'ping' },
      sendResult: (id: unknown, result: unknown) => results.push({ id, result }),
      sendError: (id: unknown, code: number, message: string) => errors.push({ id, code, message }),
    });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, -32600);

    // Non-object params.arguments -> -32602
    errors.length = 0;
    for (const badArgs of ['string', [1, 2], 42, null]) {
      await handleMessage({
        service: fakeService,
        message: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search_knowledge_base', arguments: badArgs } },
        sendResult: (id: unknown, result: unknown) => results.push({ id, result }),
        sendError: (id: unknown, code: number, message: string) => errors.push({ id, code, message }),
      });
    }
    assert.equal(errors.length, 4);
    assert.ok(errors.every((e) => e.code === -32602));

    // Batch array with notification + invalid object `{}` + 2 requests -> 3-element array via sendRaw
    raws.length = 0;
    await handleMessage({
      service: fakeService,
      message: [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {},
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'search_knowledge_base', arguments: { query: 'rotor', maxChunksPerPaper: 3 } },
        },
      ],
      sendResult: () => {},
      sendError: () => {},
      sendRaw: (raw: unknown) => raws.push(raw),
    });
    assert.equal(raws.length, 1);
    const batchOut = raws[0] as Array<any>;
    assert.equal(batchOut.length, 3);
    assert.equal(batchOut[0].id, null);
    assert.equal(batchOut[0].error.code, -32600, 'invalid object `{}` without id/method must emit -32600');
    assert.equal(batchOut[1].id, 1);
    assert.equal(batchOut[2].id, 2);
    const callPayload = JSON.parse(batchOut[2].result.content[0].text);
    assert.equal(callPayload.ignoredParameters, undefined, 'maxChunksPerPaper must not trigger ignoredParameters');
  } finally {
    cleanupDir(dir);
  }
});
