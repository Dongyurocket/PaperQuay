import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const paths = require('../src/shared/mineruCachePaths.cjs');
const paperId = 'p1';
const title = 'Same title';

test('all MCP MinerU reads pass the current revision to both cache identities', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'mineru-revision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const build = paths.buildMineruCachePathCandidates;
  const mineru = require('../electron/mcp/domains/mineru.cjs');
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const service = new PaperQuayKnowledgeService({ dataDir: root });
  const details = { id: paperId, title, primaryAttachmentId: 'a', sourceRevision: 4, sourcePaused: false, ragEnabled: false };
  service.getPaperDetails = () => details;
  service.getRagDb = () => null;
  service.getNotesStats = () => ({ notes: {} });
  service.listPaperReferences = () => ({ total: 0, references: [] });
  function seedCache(workspaceId: string, sourceRevision: number, marker: string) {
    const caches = build(service.resolveMineruCacheDir(), { workspaceId, itemKey: paperId, title, sourceRevision });
    for (const cache of caches) {
      mkdirSync(cache.directory, { recursive: true });
      writeFileSync(cache.contentListJsonPath, JSON.stringify([
        { type: 'title', text: marker + ' Methods', text_level: 1, page_idx: 0 },
        { type: 'text', text: marker + ' body', page_idx: 0 },
        { type: 'table', table_body: '<table><tr><td>' + marker + ' table</td></tr></table>', page_idx: 0 },
      ]));
    }
  }
  seedCache('native-library:p1', 0, 'Legacy');
  seedCache(paperId, 0, 'Legacy');
  seedCache(paperId, 4, 'Current');
  seedCache('native-library:p1', 5, 'Next');
  const section = () => mineru.readMineruSectionBlocks(service, { paperId, paperTitle: title, nodeId: 'mineru-n-1' });
  const anchor = () => mineru.findMineruBlockForPaper(service, paperId, 'page-1-block-2', title);
  const readers = [
    () => service.readPaperFigure({ paperId, pageNumber: 1 }).tableText,
    () => service.listPaperFiguresAndTables({ paperId }).items[0]?.previewText,
    () => service.getPaperOutline({ paperId }).sections[0]?.title,
    () => service.getPapersBrief({ paperIds: [paperId] }).papers[0]?.outline?.sections[0]?.title,
    () => section()?.chunks.at(-1)?.text,
    () => anchor().excerpt,
  ];
  for (const [revision, expected] of [[4, /Current/], [5, /Next/], [0, /Legacy/]] as const) {
    details.sourceRevision = revision;
    for (const read of readers) assert.match(read(), expected, String(read));
  }
  details.sourceRevision = 6;
  for (const read of readers) assert.equal(read(), undefined, String(read));
  details.sourceRevision = 4;
  details.sourcePaused = true;
  service.resolveMineruCacheDir = () => assert.fail('accessed paused cache');
  assert.equal(section(), null);
  assert.equal(anchor().found, false);
  assert.equal(mineru.listPaperFiguresAndTables(service, { paperId }).total, 0);
  assert.equal(mineru.readPaperFigure(service, { paperId, pageNumber: 1 }).found, false);
});

test('a removed revised source suppresses section, anchor and overview fallbacks', () => {
  const mineru = require('../electron/mcp/domains/mineru.cjs');
  const { getDocumentOverview } = require('../electron/mcp/domains/paperBriefs.cjs');
  const service = {
    getPaperDetails: () => ({ title, sourceRevision: 3, sourcePaused: false, primaryAttachmentId: null, ragEnabled: true }),
    resolveMineruCacheDir: () => assert.fail('accessed removed source cache'),
    getRagDb: () => assert.fail('accessed removed source index'),
  };
  assert.equal(mineru.readMineruSectionBlocks(service, { paperId, nodeId: 'mineru-n-1' }), null);
  assert.equal(mineru.findMineruBlockForPaper(service, paperId, 'page-1-block-1', title).found, false);
  const overview = getDocumentOverview(service, { paperId });
  assert.equal(overview.sourceRevision, 3);
  assert.equal(overview.ragPaused, true);
  assert.equal(overview.ragEnabled, true);
});

test('parse-edits from old revision cache directory never bleed into new revision MinerU figures, tables, or outline', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'mineru-parse-edits-rev-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const build = paths.buildMineruCachePathCandidates;
  const mineru = require('../electron/mcp/domains/mineru.cjs');
  const { parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');
  const { computeBlockFingerprintFromParts } = require('../src/shared/parseEditFingerprint.cjs');
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const service = new PaperQuayKnowledgeService({ dataDir: root });
  const details = { id: paperId, title, primaryAttachmentId: 'att-1', sourceRevision: 0, sourcePaused: false, ragEnabled: true };
  service.getPaperDetails = () => details;
  service.getRagDb = () => null;
  service.getExcludedPaperIds = () => new Set();

  const rev0Cache = build(service.resolveMineruCacheDir(), { workspaceId: paperId, itemKey: paperId, title, sourceRevision: 0 })[0];
  const rev1Cache = build(service.resolveMineruCacheDir(), { workspaceId: paperId, itemKey: paperId, title, sourceRevision: 1 })[0];
  assert.notEqual(rev0Cache.directory, rev1Cache.directory);

  for (const [cache, marker] of [[rev0Cache, 'OldRev0'], [rev1Cache, 'NewRev1']] as const) {
    mkdirSync(cache.directory, { recursive: true });
    writeFileSync(cache.contentListJsonPath, JSON.stringify([
      { type: 'title', text: `${marker} Methods`, text_level: 1, page_idx: 0 },
      { type: 'table', table_body: `<table><tr><td>${marker} table</td></tr></table>`, page_idx: 0 },
    ]));
  }

  // Persist a user parse-edit specifically for revision 0's cache directory with real fingerprints.
  const rev0TitleHash = computeBlockFingerprintFromParts('title', 'OldRev0 Methods', '');
  const rev0TableHash = computeBlockFingerprintFromParts('table', '', '<table><tr><td>OldRev0 table</td></tr></table>');
  const rev0EditPath = parseEditFilePath({ dataDir: root }, rev0Cache.directory);
  mkdirSync(path.dirname(rev0EditPath), { recursive: true });
  writeFileSync(rev0EditPath, JSON.stringify({
    version: 1,
    blocks: {
      'page-1-block-1': { text: 'EditedRev0OnlyHeading', deleted: false, hash: rev0TitleHash },
      'page-1-block-2': { text: 'EditedRev0OnlyTable', deleted: false, hash: rev0TableHash },
    },
  }));

  // On revision 0, the revision-0 parse edits apply.
  details.sourceRevision = 0;
  assert.equal(mineru.getPaperOutline(service, { paperId }).sections[0]?.title, 'EditedRev0OnlyHeading');
  assert.match(mineru.readPaperFigure(service, { paperId, pageNumber: 1 }).tableText, /EditedRev0OnlyTable/);

  // On revision 1, revision-0 parse edits MUST NOT bleed into outline, figure list, or table reads.
  details.sourceRevision = 1;
  const rev1Outline = mineru.getPaperOutline(service, { paperId });
  assert.equal(rev1Outline.sections[0]?.title, 'NewRev1 Methods');
  assert.ok(!JSON.stringify(rev1Outline).includes('EditedRev0Only'));
  const rev1Fig = mineru.readPaperFigure(service, { paperId, pageNumber: 1 });
  assert.match(rev1Fig.tableText, /NewRev1 table/);
  assert.ok(!rev1Fig.tableText.includes('EditedRev0Only'));
  const rev1List = mineru.listPaperFiguresAndTables(service, { paperId });
  assert.equal(rev1List.total, 1);
  assert.ok(!JSON.stringify(rev1List).includes('EditedRev0Only'));
});

test('ambiguous sourceStatus or multiple kind=pdf attachments suppress all MinerU figure/table/outline/overview reads', () => {
  const mineru = require('../electron/mcp/domains/mineru.cjs');
  const { getDocumentOverview } = require('../electron/mcp/domains/paperBriefs.cjs');

  for (const details of [
    { id: paperId, title, sourceRevision: 0, sourcePaused: false, primaryAttachmentId: null, sourceStatus: 'ambiguous', ragEnabled: true },
    {
      id: paperId,
      title,
      sourceRevision: 0,
      sourcePaused: false,
      primaryAttachmentId: 'a1',
      sourceStatus: 'single',
      attachments: [{ id: 'a1', kind: 'pdf' }, { id: 'a2', kind: 'pdf' }],
      ragEnabled: true,
    },
  ]) {
    const service = {
      appPaths: { dataDir: '' },
      getPaperDetails: () => details,
      resolveMineruCacheDir: () => assert.fail('accessed ambiguous source cache'),
      getRagDb: () => assert.fail('accessed ambiguous source index'),
      getExcludedPaperIds: () => new Set(),
    };
    assert.equal(mineru.readMineruSectionBlocks(service, { paperId, nodeId: 'mineru-n-1' }), null);
    assert.equal(mineru.findMineruBlockForPaper(service, paperId, 'page-1-block-1', title).found, false);
    assert.equal(mineru.listPaperFiguresAndTables(service, { paperId }).total, 0);
    assert.equal(mineru.readPaperFigure(service, { paperId, pageNumber: 1 }).found, false);
    const overview = getDocumentOverview(service, { paperId });
    assert.equal(overview.ragPaused, true);
    assert.equal(overview.locatorState, 'source-limited');
    assert.deepEqual(overview.nodes, []);
  }
});
