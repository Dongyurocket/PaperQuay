import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { computeMineruBlockFingerprint } from '../src/services/parseEdits.ts';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');
const { createParseEditCommands, parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { computeBlockFingerprintFromParts } = require('../src/shared/parseEditFingerprint.cjs');
const { computeRepairBlockOrigHash, PDFJS_REPAIR_PATCH_FILENAME } = require('../src/shared/pdfjsBlockRepairCore.cjs');

test('outline cleans headings and honors parse edits from the application data directory', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-outline-test-'));
  try {
    const cacheRoot = path.join(dataDir, 'custom-cache');
    const service = new PaperQuayKnowledgeService({ dataDir });
    service.resolveMineruCacheDir = () => cacheRoot;
    service.getPaperDetails = () => ({ title: 'Test paper' });
    const cache = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: 'native-library:p1',
      itemKey: 'p1',
      title: 'Test paper',
    })[0];
    const jsonPath = getMineruJsonPathCandidates(cache)[0];
    mkdirSync(path.dirname(jsonPath), { recursive: true });
    writeFileSync(
      jsonPath,
      JSON.stringify([
        [
          {
            type: 'title',
            content: { title_content: ['ﬁnding ', { type: 'equation_inline', content: 'H<sub>2</sub>O' }] },
          },
          { type: 'title', content: { text: 'Deleted' } },
          { type: 'title', content: { text: 'Original' } },
        ],
      ]),
    );
    const editPath = parseEditFilePath({ dataDir }, path.dirname(jsonPath));
    mkdirSync(path.dirname(editPath), { recursive: true });
    writeFileSync(
      editPath,
      JSON.stringify({
        blocks: {
          'page-1-block-2': { hash: '12345678', deleted: true },
          'page-1-block-3': { hash: '12345678', text: '# ﬁ manually edited' },
        },
      }),
    );
    const result = service.getPaperOutline({ paperId: 'p1' });
    assert.deepEqual(
      result.sections.map((item: { title: string }) => item.title),
      ['finding H<sub>2</sub>O', 'ﬁ manually edited'],
    );
    writeFileSync(editPath, '{bad');
    assert.equal(service.getPaperOutline({ paperId: 'p1' }).sections.length, 3);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test('outline verifies 64-bit fingerprints and accepts renderer inline math joins', () => {
  const { computeBlockFingerprintFromParts: fingerprint } = require('../src/shared/parseEditFingerprint.cjs');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-outline-hash-'));
  try {
    const cacheRoot = path.join(dataDir, 'cache');
    const service = new PaperQuayKnowledgeService({ dataDir });
    service.resolveMineruCacheDir = () => cacheRoot;
    service.getPaperDetails = () => ({ title: 'Test paper' });
    const cache = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: 'native-library:p1', itemKey: 'p1', title: 'Test paper',
    })[0];
    const jsonPath = getMineruJsonPathCandidates(cache)[0];
    mkdirSync(path.dirname(jsonPath), { recursive: true });
    const blocks = [
      { type: 'title', text: 'Deleted' },
      { type: 'title', text: 'Original' },
      { type: 'title', text: 'Reparsed title' },
      { type: 'title', text: 'Keep original' },
      { type: 'title', text: 'ﬁnding' },
      ...Array.from({ length: 4 }, () => ({ type: 'title', content: {
        title_content: ['ﬁnding', { type: 'equation_inline', content: 'x' }],
      } })),
    ];
    writeFileSync(jsonPath, JSON.stringify([blocks]));
    const editPath = parseEditFilePath({ dataDir }, path.dirname(jsonPath));
    mkdirSync(path.dirname(editPath), { recursive: true });
    writeFileSync(editPath, JSON.stringify({ blocks: {
      'page-1-block-1': { hash: fingerprint('title', 'Deleted', ''), deleted: true },
      'page-1-block-2': { hash: fingerprint('title', 'Original', '').toUpperCase(), text: '# Edited' },
      'page-1-block-3': { hash: fingerprint('title', 'Old block', ''), deleted: true },
      'page-1-block-4': { hash: fingerprint('title', 'Old title', ''), text: '# Stale override' },
      'page-1-block-5': { hash: fingerprint('title', 'finding', ''), text: '# Sanitized' },
      ...Object.fromEntries(['ﬁnding$x$', 'finding$x$', 'ﬁnding $x$', 'finding $x$'].map((text, index) => [
        `page-1-block-${index + 6}`, { hash: fingerprint('title', text, ''), text: `# Math ${index}` },
      ])),
    } }));
    const result = service.getPaperOutline({ paperId: 'p1' });
    assert.deepEqual(result.sections.map((s: any) => s.title), [
      'Edited', 'Reparsed title', 'Keep original', 'Sanitized', 'Math 0', 'Math 1', 'Math 2', 'Math 3',
    ]);
    for (const section of result.sections) {
      assert.equal(section.pageIndex, 0);
      assert.equal(section.pageNumber, 1);
    }
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('MCP outline overlays only matching PDF.js patches and keeps parse edits on top', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-outline-pdfjs-'));
  try {
    const cacheRoot = path.join(dataDir, 'cache');
    const service = new PaperQuayKnowledgeService({ dataDir });
    service.resolveMineruCacheDir = () => cacheRoot;
    service.getPaperDetails = () => ({ title: 'Patch test' });
    const cache = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: 'native-library:p1', itemKey: 'p1', title: 'Patch test',
    })[0];
    const jsonPath = getMineruJsonPathCandidates(cache)[0];
    mkdirSync(path.dirname(jsonPath), { recursive: true });

    const blocks = [
      { type: 'title', content: { title_content: [{ type: 'text', content: 'Raw heading' }] } },
      { type: 'title', content: { title_content: [{ type: 'text', content: 'Raw override' }] } },
      { type: 'title', content: { title_content: [{ type: 'text', content: 'Hidden heading' }] } },
    ];
    writeFileSync(jsonPath, JSON.stringify([blocks]));
    const sourceStat = statSync(jsonPath);
    const sourceSignature = `${path.basename(jsonPath)}:${sourceStat.mtimeMs}:${sourceStat.size}`;
    const sidecarPath = path.join(path.dirname(jsonPath), PDFJS_REPAIR_PATCH_FILENAME);
    const repairEntry = (block: any, text: string) => ({
      origHash: computeRepairBlockOrigHash(block),
      spans: { 'title_content.0.content': text },
    });
    const makePatch = (signature: string) => ({
      schemaVersion: 1,
      sourceSignature: signature,
      blocks: {
        'page-1-block-1': repairEntry(blocks[0], 'PDF repaired heading'),
        'page-1-block-2': repairEntry(blocks[1], 'PDF repaired override'),
        'page-1-block-3': repairEntry(blocks[2], 'PDF repaired hidden'),
      },
    });
    writeFileSync(sidecarPath, JSON.stringify(makePatch(sourceSignature)));

    const editPath = parseEditFilePath({ dataDir }, path.dirname(jsonPath));
    mkdirSync(path.dirname(editPath), { recursive: true });
    writeFileSync(editPath, JSON.stringify({ blocks: {
      'page-1-block-2': {
        hash: computeBlockFingerprintFromParts('title', 'Raw override'),
        text: '# Manual override',
      },
      'page-1-block-3': {
        hash: computeBlockFingerprintFromParts('title', 'Hidden heading'),
        deleted: true,
      },
    } }));

    const matched = service.getPaperOutline({ paperId: 'p1' });
    assert.deepEqual(matched.sections.map((section: { title: string }) => section.title), [
      'PDF repaired heading',
      'Manual override',
    ]);

    writeFileSync(sidecarPath, JSON.stringify(makePatch('content_list_v2.json:stale:0')));
    const stale = service.getPaperOutline({ paperId: 'p1' });
    assert.deepEqual(stale.sections.map((section: { title: string }) => section.title), [
      'Raw heading',
      'Manual override',
    ]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('desktop write_parse_edits (cacheDir key) affects get_paper_outline, get_paper_brief, and read_paper_figure', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-outline-desktop-edits-'));
  try {
    const cacheRoot = path.join(dataDir, '.mineru-cache');
    const store = createLibraryStore({
      dataDir,
      libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    });
    const library = store.load();
    library.settings.storageDir = path.join(dataDir, 'storage');
    store.save(library);
    store.close();

    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const pdfPath = path.join(dataDir, 'aero.pdf');
    writeFileSync(pdfPath, '%PDF-1.4 fake');
    const paperId = service.importPdfs({ paths: [pdfPath] }).imported[0].id as string;
    const details = service.getPaperDetails({ paperId });
    const cache = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: `native-library:${paperId}`,
      itemKey: paperId,
      title: details.title,
    })[0];
    const jsonPath = getMineruJsonPathCandidates(cache)[0];
    const cacheDir = path.dirname(jsonPath);
    mkdirSync(path.join(cacheDir, 'images'), { recursive: true });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    writeFileSync(path.join(cacheDir, 'images', 'fig1.png'), png);
    writeFileSync(path.join(cacheDir, 'images', 'fig2.png'), png);

    const tableHtml = '<table><tr><th>Metric</th><th>Value</th></tr><tr><td>SPL</td><td>78 dB</td></tr></table>';
    writeFileSync(jsonPath, JSON.stringify([[
      { type: 'title', content: { text: '1 Introduction' } },
      { type: 'title', content: { text: 'Noise Header Artifact' } },
      {
        type: 'image',
        content: {
          image_source: { path: 'images/fig1.png' },
          image_caption: [{ content: 'Figure 1: Deleted artifact' }],
        },
      },
      {
        type: 'image',
        content: {
          image_source: { path: 'images/fig2.png' },
          image_caption: [{ content: 'Figure 2: Original caption' }],
        },
      },
      {
        type: 'table',
        content: {
          table_caption: [{ content: 'Table 1: Original table' }],
          table_body: tableHtml,
        },
      },
    ]]));

    // Write edits through the real desktop parse-edit command using cacheDir (path.dirname(jsonPath)).
    const parseEditCommands = createParseEditCommands({ appPaths: { dataDir } });
    const tableMarkdown = '| Metric | Value |\n| --- | --- |\n| SPL | 78 dB |';
    await parseEditCommands.write_parse_edits({
      parsePath: cacheDir,
      blocks: {
        'page-1-block-1': {
          hash: computeBlockFingerprintFromParts('title', '1 Introduction', ''),
          text: '# 1 Introduction (Edited)',
        },
        'page-1-block-2': {
          hash: computeBlockFingerprintFromParts('title', 'Noise Header Artifact', ''),
          deleted: true,
        },
        'page-1-block-3': {
          hash: computeBlockFingerprintFromParts('image', 'Figure 1: Deleted artifact', ''),
          deleted: true,
        },
        'page-1-block-4': {
          hash: computeBlockFingerprintFromParts('image', 'Figure 2: Original caption', ''),
          text: 'Figure 2: Corrected thrust-noise polar',
        },
        'page-1-block-5': {
          hash: computeBlockFingerprintFromParts('table', `Table 1: Original table\n\n${tableMarkdown}`, tableHtml),
          text: 'Table 1: Corrected levels\n\n| Metric | Value |\n| --- | --- |\n| SPL | 76 dB |',
        },
      },
    });

    // 1. get_paper_outline reflects edited + deleted headings.
    const outline = service.getPaperOutline({ paperId });
    assert.deepEqual(
      outline.sections.map((section: { title: string }) => section.title),
      ['1 Introduction (Edited)'],
    );

    // 2. get_paper_brief reflects the same edited outline.
    const brief = service.getPaperBrief({ paperId });
    assert.deepEqual(
      brief.outline.sections.map((section: { title: string }) => section.title),
      ['1 Introduction (Edited)'],
    );

    // 3. read_paper_figure skips deleted blockId and advances page fallback to block-4.
    const deletedDirect = service.readPaperFigure({ paperId, blockId: 'page-1-block-3' });
    assert.equal(deletedDirect.found, false);
    assert.match(deletedDirect.reason, /deleted/i);

    const byPage = service.readPaperFigure({ paperId, pageIndex: 0 });
    assert.equal(byPage.found, true);
    assert.equal(byPage.blockId, 'page-1-block-4');
    assert.equal(byPage.caption, 'Figure 2: Corrected thrust-noise polar');
    assert.equal(byPage.imageAvailable, true);

    // 4. read_paper_figure reflects edited table caption and tableText.
    const editedTable = service.readPaperFigure({ paperId, blockId: 'page-1-block-5' });
    assert.equal(editedTable.found, true);
    assert.equal(editedTable.caption, 'Table 1: Corrected levels');
    assert.match(editedTable.tableText, /76 dB/);

    // 5. Stale fingerprint edit on a figure block is ignored.
    await parseEditCommands.write_parse_edits({
      parsePath: cacheDir,
      blocks: {
        'page-1-block-3': {
          hash: computeBlockFingerprintFromParts('image', 'Stale mismatched caption', ''),
          deleted: true,
        },
        'page-1-block-4': {
          hash: computeBlockFingerprintFromParts('image', 'Stale mismatched caption', ''),
          text: 'Should be ignored',
        },
      },
    });
    const unhidden = service.readPaperFigure({ paperId, blockId: 'page-1-block-3' });
    assert.equal(unhidden.found, true);
    assert.equal(unhidden.caption, 'Figure 1: Deleted artifact');
    const unedited = service.readPaperFigure({ paperId, blockId: 'page-1-block-4' });
    assert.equal(unedited.found, true);
    assert.equal(unedited.caption, 'Figure 2: Original caption');

    service.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('outline falls back to legacy jsonPath parse-edit key only when cacheDir edit file does not exist', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-outline-legacy-key-'));
  try {
    const cacheRoot = path.join(dataDir, 'cache');
    const service = new PaperQuayKnowledgeService({ dataDir });
    service.resolveMineruCacheDir = () => cacheRoot;
    service.getPaperDetails = () => ({ title: 'Legacy key paper' });
    const cache = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: 'native-library:p1', itemKey: 'p1', title: 'Legacy key paper',
    })[0];
    const jsonPath = getMineruJsonPathCandidates(cache)[0];
    mkdirSync(path.dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, JSON.stringify([[
      { type: 'title', content: { text: 'Original' } },
    ]]));

    const legacyEditPath = parseEditFilePath({ dataDir }, jsonPath);
    mkdirSync(path.dirname(legacyEditPath), { recursive: true });
    writeFileSync(legacyEditPath, JSON.stringify({
      blocks: {
        'page-1-block-1': {
          hash: computeBlockFingerprintFromParts('title', 'Original', ''),
          text: '# From Legacy Key',
        },
      },
    }));
    assert.deepEqual(
      service.getPaperOutline({ paperId: 'p1' }).sections.map((s: any) => s.title),
      ['From Legacy Key'],
    );

    const cacheDirEditPath = parseEditFilePath({ dataDir }, path.dirname(jsonPath));
    writeFileSync(cacheDirEditPath, JSON.stringify({
      blocks: {
        'page-1-block-1': {
          hash: computeBlockFingerprintFromParts('title', 'Original', ''),
          text: '# From CacheDir Key',
        },
      },
    }));
    assert.deepEqual(
      service.getPaperOutline({ paperId: 'p1' }).sections.map((s: any) => s.title),
      ['From CacheDir Key'],
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('read_paper_figure matches real Desktop computeMineruBlockFingerprint for inline-math captions and colspan/rowspan tables, and never resurrects deleted page figures from secondary JSON', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-figure-desktop-fp-'));
  try {
    const cacheRoot = path.join(dataDir, '.mineru-cache');
    const store = createLibraryStore({
      dataDir,
      libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    });
    const library = store.load();
    library.settings.storageDir = path.join(dataDir, 'storage');
    store.save(library);
    store.close();

    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const pdfPath = path.join(dataDir, 'rotor-complex.pdf');
    writeFileSync(pdfPath, '%PDF-1.4 fake');
    const paperId = service.importPdfs({ paths: [pdfPath] }).imported[0].id as string;
    const details = service.getPaperDetails({ paperId });
    const cache = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: `native-library:${paperId}`,
      itemKey: paperId,
      title: details.title,
    })[0];
    const jsonCandidates = getMineruJsonPathCandidates(cache);
    const primaryJsonPath = jsonCandidates[0]; // content_list_v2.json
    const secondaryJsonPath = jsonCandidates[1]; // content_list.json
    const cacheDir = path.dirname(primaryJsonPath);
    mkdirSync(path.join(cacheDir, 'images'), { recursive: true });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    writeFileSync(path.join(cacheDir, 'images', 'math-fig.png'), png);
    writeFileSync(path.join(cacheDir, 'images', 'deleted-only.png'), png);

    const inlineMathImageBlock: any = {
      type: 'image',
      content: {
        image_source: { path: 'images/math-fig.png' },
        image_caption: [
          { type: 'text', content: 'Figure 3: Variation of ' },
          { type: 'equation_inline', content: 'C_T / \\sigma' },
          { type: 'text', content: ' vs tip Mach number' },
        ],
      },
    };
    const complexTableHtml = [
      '<table>',
      '<tr><th rowspan="2">Case</th><th colspan="2">Noise (dB)</th></tr>',
      '<tr><th>Hover</th><th>Cruise</th></tr>',
      '<tr><td>Baseline</td><td>82.5</td><td>74.1</td></tr>',
      '</table>',
    ].join('');
    const complexTableBlock: any = {
      type: 'table',
      content: {
        table_caption: [{ type: 'text', content: 'Table 2: Acoustic metrics' }],
        table_body: complexTableHtml,
      },
    };
    const page2DeletedFigureBlock: any = {
      type: 'image',
      content: {
        image_source: { path: 'images/deleted-only.png' },
        image_caption: [{ type: 'text', content: 'Figure 4: Artifact to delete' }],
      },
    };

    // Primary content_list_v2.json has page 0 (inline-math figure + colspan/rowspan table) and page 1 (single figure).
    writeFileSync(primaryJsonPath, JSON.stringify([
      [inlineMathImageBlock, complexTableBlock],
      [page2DeletedFigureBlock],
    ]));
    // Secondary content_list.json also contains page 1's figure — must NEVER resurrect it after deletion.
    writeFileSync(secondaryJsonPath, JSON.stringify([
      {
        type: 'image',
        page_idx: 1,
        img_path: 'images/deleted-only.png',
        image_caption: ['Figure 4: Secondary copy that must not resurrect'],
      },
    ]));

    // Compute fingerprints using Desktop's real `computeMineruBlockFingerprint` from src/services/parseEdits.ts.
    const mathImageHash = computeMineruBlockFingerprint(inlineMathImageBlock);
    const complexTableHash = computeMineruBlockFingerprint(complexTableBlock);
    const deletedPage2Hash = computeMineruBlockFingerprint(page2DeletedFigureBlock);

    const parseEditCommands = createParseEditCommands({ appPaths: { dataDir } });
    await parseEditCommands.write_parse_edits({
      parsePath: cacheDir,
      blocks: {
        'page-1-block-1': {
          hash: mathImageHash,
          text: 'Figure 3: Verified thrust loading $C_T / \\sigma$ curve',
        },
        'page-1-block-2': {
          hash: complexTableHash,
          text: 'Table 2: Verified acoustic metrics\n\n| Case | Hover | Cruise |\n| --- | --- | --- |\n| Baseline | 81.0 | 73.5 |',
        },
        'page-2-block-1': {
          hash: deletedPage2Hash,
          deleted: true,
        },
      },
    });

    const mathFigure = service.readPaperFigure({ paperId, blockId: 'page-1-block-1' });
    assert.equal(mathFigure.found, true);
    assert.equal(mathFigure.caption, 'Figure 3: Verified thrust loading $C_T / \\sigma$ curve');

    const tableFigure = service.readPaperFigure({ paperId, blockId: 'page-1-block-2' });
    assert.equal(tableFigure.found, true);
    assert.equal(tableFigure.caption, 'Table 2: Verified acoustic metrics');
    assert.match(tableFigure.tableText, /81\.0/);

    // Page 1 (pageIndex: 1) had its ONLY figure deleted in primary content_list_v2.json ->
    // page-only lookup MUST return found: false and NOT fall through to secondary content_list.json.
    const page2Lookup = service.readPaperFigure({ paperId, pageIndex: 1 });
    assert.equal(page2Lookup.found, false);
    assert.match(page2Lookup.reason, /deleted/i);

    service.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
