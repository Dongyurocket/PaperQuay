import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function fnv1aHex(value: string) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-figure-'));
  const store = createLibraryStore({ dataDir: dir, libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite') });
  const library = store.load();
  library.settings.storageDir = path.join(dir, 'storage');
  store.save(library);
  store.close();

  const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
  const pdf = path.join(dir, 'paper.pdf');
  writeFileSync(pdf, '%PDF-1.4 fake');
  const paperId = service.importPdfs({ paths: [pdf] }).imported[0].id as string;

  const cacheDir = path.join(dir, '.mineru-cache', `document-${fnv1aHex(paperId)}`);
  mkdirSync(path.join(cacheDir, 'images'), { recursive: true });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  writeFileSync(path.join(cacheDir, 'images', 'fig1.png'), png);
  writeFileSync(path.join(cacheDir, 'content_list_v2.json'), JSON.stringify([[
    {
      type: 'image',
      content: {
        image_source: { path: 'images/fig1.png' },
        image_caption: [{ content: 'Figure 1: Rotor noise directivity' }],
      },
    },
    {
      type: 'table',
      content: {
        table_caption: [{ content: 'Table 1: Levels' }],
        table_body: '<table><tr><td>Baseline</td><td>82 dB</td></tr></table>',
      },
    },
  ]]));

  return { dir, service, paperId, cacheDir, png };
}

test('read_paper_figure returns image metadata and base64 for an image block', () => {
  const { dir, service, paperId, png } = setup();
  try {
    const figure = service.readPaperFigure({ paperId, blockId: 'page-1-block-1' });
    assert.equal(figure.found, true);
    assert.equal(figure.evidenceKind, 'image');
    assert.equal(figure.pageIndex, 0);
    assert.equal(figure.pageNumber, 1);
    assert.equal(figure.caption, 'Figure 1: Rotor noise directivity');
    assert.equal(figure.imageAvailable, true);
    assert.equal(figure.mimeType, 'image/png');
    assert.equal(Buffer.from(figure.base64, 'base64').toString('hex'), png.toString('hex'));
  } finally {
    cleanupDir(dir);
  }
});

test('read_paper_figure returns table text and resolves page fallback', () => {
  const { dir, service, paperId } = setup();
  try {
    const table = service.readPaperFigure({ paperId, blockId: 'page-1-block-2' });
    assert.equal(table.evidenceKind, 'table');
    assert.match(table.tableText, /Baseline/);
    assert.match(table.tableText, /82 dB/);
    assert.equal(table.imageAvailable, false);

    const byPage = service.readPaperFigure({ paperId, pageIndex: 0 });
    assert.equal(byPage.blockId, 'page-1-block-1');
    assert.deepEqual(service.readPaperFigure({ paperId, pageNumber: 1 }), byPage);
    assert.deepEqual(service.readPaperFigure({ paperId, pageIndex: 0, pageNumber: 1 }), byPage);
    assert.throws(() => service.readPaperFigure({ paperId, pageIndex: 0, pageNumber: 2 }), /pageNumber must equal pageIndex/);
    assert.throws(() => service.readPaperFigure({ paperId, pageNumber: 0 }), /positive integer/);
  } finally {
    cleanupDir(dir);
  }
});

test('read_paper_figure reports missing blocks without throwing', () => {
  const { dir, service, paperId } = setup();
  try {
    const missing = service.readPaperFigure({ paperId, blockId: 'page-9-block-9' });
    assert.equal(missing.found, false);
    assert.ok(missing.reason);
    assert.equal(missing.pageIndex, null);
    assert.equal(missing.pageNumber, null);
    const missingPage = service.readPaperFigure({ paperId, pageNumber: 9 });
    assert.equal(missingPage.found, false);
    assert.equal(missingPage.pageIndex, 8);
    assert.equal(missingPage.pageNumber, 9);
    assert.throws(() => service.readPaperFigure({ paperId }), /read_paper_figure requires blockId, pageIndex, or pageNumber/);
  } finally {
    cleanupDir(dir);
  }
});
