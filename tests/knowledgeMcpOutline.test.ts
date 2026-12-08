import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');
const { parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');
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
    const editPath = parseEditFilePath({ dataDir }, jsonPath);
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
    const editPath = parseEditFilePath({ dataDir }, jsonPath);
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

    const editPath = parseEditFilePath({ dataDir }, jsonPath);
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
