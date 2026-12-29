import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm, copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import {
  createB9QualityCorpus,
  B9_CORPUS_EXPECTATIONS,
} from './support/lifecycleFixtures.mjs';

const require = createRequire(import.meta.url);
const {
  RULE_VERSION,
  inspectPdfIdentity,
  findPdfCandidates,
  classifyPdf,
} = require('../electron/backend/pdfQuality.cjs');
const { handleToolCall } = require('../electron/mcp/mcpTools.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

const WORK_BASE = process.env.PAPERQUAY_PDF_TEST_DIR || path.resolve('.tmp-work', 'lifecycle-20261229');
const CANONICAL_STATUSES = new Set([
  'consistent',
  'translation',
  'mismatch',
  'page-anomaly',
  'duplicate',
  'insufficient',
]);

async function makeTempDir(prefix: string) {
  await mkdir(WORK_BASE, { recursive: true });
  return mkdtemp(path.join(WORK_BASE, prefix));
}

const paper = {
  id: 'a',
  title: 'Design of Optimum Propellers',
  doi: '10.2514/3.23779',
  year: '1994',
  volume: '10',
  issue: '5',
  pages: '676–682',
  authors: [{ familyName: 'Adkins', name: 'Charles N. Adkins' }],
  updatedAt: 1,
};
const heading = paper.title + ' Adkins 1994 DOI ' + paper.doi;

test('identity distinguishes publication, scan, references, extra article, translation, version, conflicts and article numbers', () => {
  function check(
    text: string,
    pageCount = 7,
    last = '',
    record: Record<string, unknown> = paper,
    extraSample: Record<string, unknown> = {},
  ) {
    return classifyPdf(record, {
      pageCount,
      pages: [{ pageNumber: 1, text }, { pageNumber: pageCount, text: last }],
      ...extraSample,
    });
  }
  assert.equal(check(heading).status, 'consistent');
  assert.equal(check(paper.title + ' 10.1111/xyz').status, 'mismatch');
  assert.equal(check(paper.title + ' References 10.1111/xyz').status, 'consistent');
  assert.equal(check('', 7, '', { ...paper, doi: '' }).status, 'insufficient');
  assert.equal(check('', 7, '', { ...paper, doi: '' }).reason, 'no-text');
  assert.equal(check(heading, 8, 'Another article DOI 10.1234/example Abstract').status, 'page-anomaly');
  assert.equal(check(heading, 29, '最佳螺旋桨设计方法与试验数据分析').status, 'translation');
  assert.equal(check(heading, 6).status, 'page-anomaly');
  assert.equal(check(heading, 8, 'Supplementary material').status, 'consistent');
  assert.equal(check(heading, 8, 'Abstract of a second paper DOI 10.1111/next').status, 'page-anomaly');
  const collected = check('Entire issue\nTable of Contents DOI 10.1234/issue', 120);
  assert.equal(collected.status, 'insufficient');
  assert.equal(collected.reason, 'collection');
  assert.equal(check(heading, 7, 'References\nSmith. DOI 10.1111/ref Abstract').status, 'consistent');
  assert.equal(check(heading, 7, '', { ...paper, doi: '' }).status, 'consistent');
  assert.equal(check(heading, 29, '', { ...paper, pages: 'e101' }).status, 'consistent');
  assert.ok(check('Preprint ' + heading).evidence.some((e: { field: string }) => e.field === 'version'));

  // Author, year, volume, issue conflicts MUST prevent 'consistent' and yield 'mismatch'.
  const authorHeadingConflict = check(
    `${paper.title}\nJane Doe and John Smith\nVol. 10, No. 5, 1994`,
    7,
    '',
    { ...paper, doi: '' },
  );
  assert.equal(authorHeadingConflict.status, 'mismatch');
  assert.ok(authorHeadingConflict.evidence.some((e: { field: string; conflict: boolean }) => e.field === 'author' && e.conflict));

  const authorMetaConflict = check(
    `${paper.title}\nVol. 10, No. 5, 1994`,
    7,
    '',
    { ...paper, doi: '' },
    { author: 'Jane Doe, John Smith' },
  );
  assert.equal(authorMetaConflict.status, 'mismatch');
  assert.ok(authorMetaConflict.evidence.some((e: { field: string; conflict: boolean }) => e.field === 'author' && e.conflict));

  const yearConflict = check(`${paper.title}\nAdkins\nVol. 10, No. 5, 2001`, 7, '', { ...paper, doi: '' });
  assert.equal(yearConflict.status, 'mismatch');
  assert.ok(yearConflict.evidence.some((e: { field: string; conflict: boolean }) => e.field === 'year' && e.conflict));

  const volumeConflict = check(`${paper.title}\nAdkins\nVol. 99, No. 5, 1994`, 7, '', { ...paper, doi: '' });
  assert.equal(volumeConflict.status, 'mismatch');
  assert.ok(volumeConflict.evidence.some((e: { field: string; conflict: boolean }) => e.field === 'volume' && e.conflict));

  const issueConflict = check(`${paper.title}\nAdkins\nVol. 10, No. 9, 1994`, 7, '', { ...paper, doi: '' });
  assert.equal(issueConflict.status, 'mismatch');
  assert.ok(issueConflict.evidence.some((e: { field: string; conflict: boolean }) => e.field === 'issue' && e.conflict));

  // Electronic article number extraction & conflict verification.
  const eMatch = check(`${paper.title}\nAdkins\nVol. 10, No. 5, 1994, Article e1042`, 9, '', { ...paper, doi: '', pages: 'e1042' });
  assert.equal(eMatch.status, 'consistent');
  assert.ok(eMatch.evidence.some((e: { field: string; actual: string; conflict: boolean }) =>
    e.field === 'article-number' && e.actual === 'e1042' && !e.conflict));

  const numericArticle = check(`${paper.title}\nAdkins\nVol. 10, No. 5, 1994, Article 104523`, 9, '', { ...paper, doi: '', pages: '104523' });
  assert.equal(numericArticle.status, 'consistent');
  assert.ok(numericArticle.evidence.some((e: { field: string; actual: string; conflict: boolean }) =>
    e.field === 'article-number' && e.actual === '104523' && !e.conflict));

  const eMismatch = check(`${paper.title}\nAdkins\nVol. 10, No. 5, 1994, Article e9999`, 9, '', { ...paper, doi: '', pages: 'e1042' });
  assert.equal(eMismatch.status, 'mismatch');
  assert.ok(eMismatch.evidence.some((e: { field: string; actual: string; conflict: boolean }) =>
    e.field === 'article-number' && e.actual === 'e9999' && e.conflict));
});

test('local PDFs, streamed range reads, quick cover-page sampling, directoryFingerprint, cursor, stale metadata and malformed files', async t => {
  // Guard: pdfQuality.cjs must not call whole-file fs.readFile.
  const qualitySource = await readFile(path.resolve('electron/backend/pdfQuality.cjs'), 'utf8');
  assert.equal(/\breadFile\s*\(/.test(qualitySource), false, 'pdfQuality.cjs must stream PDFs instead of fs.readFile');
  assert.ok(Number.isInteger(RULE_VERSION) && RULE_VERSION >= 2);

  const root = await makeTempDir('quality-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'storage');
  const sub = path.join(directory, 'ABCD');
  await mkdir(sub, { recursive: true });
  const storedPath = path.join(sub, 'article.pdf');
  const doc = await PDFDocument.create();
  for (let i = 0; i < 7; i++) doc.addPage().drawText(i ? 'Sample text' : heading, { size: 12, y: 700 });
  await writeFile(storedPath, await doc.save());
  await copyFile(storedPath, path.join(sub, 'copy.PDF'));
  const bad = path.join(sub, 'bad.pdf');
  await writeFile(bad, '%PDF-bad');

  // Cover page + 7-page article (8 pages total) to test quick-mode page 2 sampling.
  const coverPdf = await PDFDocument.create();
  coverPdf.addPage().drawText('Cover Page\nInstitutional wrapper', { size: 12, y: 700 });
  for (let i = 0; i < 7; i++) coverPdf.addPage().drawText(i ? 'Sample body' : heading, { size: 12, y: 700 });
  const coverPath = path.join(sub, 'cover-article.pdf');
  await writeFile(coverPath, await coverPdf.save());

  const attachment = { id: 'original', kind: 'pdf', storedPath };
  const record = { ...paper, attachments: [attachment], primaryAttachmentId: 'original' };
  const records = new Map([
    ['a', record],
    ['bad', { ...record, id: 'bad', attachments: [{ ...attachment, storedPath: bad }] }],
    ['empty', { ...record, id: 'empty', primaryAttachmentId: null, attachments: [] }],
    ['cover', { ...record, id: 'cover', attachments: [{ id: 'cover-att', kind: 'pdf', storedPath: coverPath }], primaryAttachmentId: 'cover-att' }],
  ]);
  let allowed = true;
  let rangeReadCount = 0;
  const context = {
    store: { getPaper: (id: string) => records.get(id) },
    pathPolicy: {
      assertReadAllowed(file: string) {
        if (!allowed || !file.startsWith(directory)) throw Error('denied');
      },
    },
    onRangeRead() {
      rangeReadCount += 1;
    },
  };

  // Quick mode must sample page 2 so a cover page followed by the real first page resolves as consistent.
  const quickCover = await inspectPdfIdentity(context, { paperIds: ['cover'], depth: 'quick' });
  assert.equal(quickCover.items[0].status, 'consistent');
  assert.ok(quickCover.items[0].evidence.some((e: { field: string; page: number | null }) => e.field === 'cover' && e.page === 1));
  assert.ok(quickCover.items[0].evidence.some((e: { field: string; page: number | null }) => e.field === 'doi' && e.page === 2));
  assert.ok(rangeReadCount > 0, 'samplePdf must read via PDFDataRangeTransport range requests');

  const request = { paperIds: ['a', 'empty', 'bad', 'unknown'], depth: 'deep', limit: 1 };
  const first = await inspectPdfIdentity(context, request);
  assert.equal(first.nextCursor, 1);
  assert.equal(first.items[0].status, 'consistent');
  assert.equal(first.items[0].pageCount, 7);
  assert.equal(first.items[0].contentHash.length, 64);
  const next = await inspectPdfIdentity(context, { ...request, cursor: 1, limit: 3 });
  assert.equal(next.nextCursor, null);
  assert.deepEqual(next.items.map((x: { reason: string }) => x.reason), ['missing', 'unreadable', 'unknown-paper']);
  record.doi = '10.1234/changed';
  record.updatedAt++;
  assert.equal((await inspectPdfIdentity(context, request)).items[0].status, 'mismatch');

  const search = { paperId: 'empty', directory, source: 'zotero' };
  const found = await findPdfCandidates(context, search);
  assert.equal(found.candidates.length, 2);
  assert.equal(found.candidates[0].doi, paper.doi);
  assert.equal(found.candidates[0].source, 'zotero');
  assert.match(found.directoryFingerprint, /^[a-f0-9]{64}$/);
  assert.ok(found.warnings.includes('unreadable'));
  assert.ok(found.warnings.includes('duplicate'));

  const start = await findPdfCandidates(context, { ...search, limit: 1 });
  assert.equal(start.nextCursor, 1);
  assert.equal(start.directoryFingerprint, found.directoryFingerprint);
  await copyFile(storedPath, path.join(sub, '000.pdf'));
  // Active cursor continuation preserves snapshot total; fresh cursor=0 detects new directoryFingerprint.
  const continuation = await findPdfCandidates(context, { ...search, cursor: 1, limit: 1 });
  assert.equal(continuation.total, start.total);
  const rescanned = await findPdfCandidates(context, { ...search, cursor: 0, limit: 1 });
  assert.notEqual(rescanned.directoryFingerprint, start.directoryFingerprint);

  const samples = path.join(directory, 'samples');
  await mkdir(samples);
  for (const [pages, status] of [[8, 'page-anomaly'], [29, 'translation'], [1, 'insufficient']] as const) {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < pages; i++) {
      const page = pdf.addPage();
      if (pages === 1) continue;
      if (!i) page.drawText(heading, { size: 12, y: 700 });
      if (pages === 8 && i === 7) page.drawText('Abstract of a second paper DOI 10.1111/next', { size: 12, y: 700 });
      if (pages === 29 && i % 2) {
        const text = Buffer.from('最佳螺旋桨设计方法与试验数据分析', 'utf16le').swap16().toString('hex');
        const unicode = pdf.context.stream('begincmap 1 begincodespacerange <00> <FF> endcodespacerange ' +
          '1 beginbfchar <41> <' + text + '> endbfchar endcmap');
        const font = pdf.context.obj({
          Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica',
          ToUnicode: pdf.context.register(unicode),
        });
        page.node.setFontDictionary(pdf.context.obj('F1'), pdf.context.register(font));
        page.node.addContentStream(pdf.context.register(pdf.context.stream('BT /F1 12 Tf 50 700 Td (A) Tj ET')));
      }
    }
    const file = path.join(samples, pages + '.pdf');
    await writeFile(file, await pdf.save());
    records.set(String(pages), { ...record, id: String(pages), doi: paper.doi, attachments: [{ ...attachment, storedPath: file }] });
    const result = await inspectPdfIdentity(context, { paperIds: [String(pages)], depth: 'deep' });
    assert.equal(result.items[0].status, status);
  }
  allowed = false;
  assert.equal((await inspectPdfIdentity(context, request)).items[0].reason, 'denied');
  await assert.rejects(findPdfCandidates(context, search));
  await assert.rejects(inspectPdfIdentity(context, { ...request, cursor: -1 }));
  await assert.rejects(inspectPdfIdentity(context, { ...request, limit: 51 }));
  assert.equal((await inspectPdfIdentity(context, { paperIds: Array(500).fill('unknown'), limit: 1 })).total, 500);
  await assert.rejects(inspectPdfIdentity(context, { ...request, extra: true }));
  await assert.rejects(findPdfCandidates(context, { ...search, source: 'web' }));
});

test('B9 14-sample fixed quality corpus passes with zero false positives/negatives, bounded runtime/RSS, and MCP inspect_pdf_identity parity', async t => {
  const workDir = await makeTempDir('b9-corpus-');
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const corpusDir = path.join(workDir, 'corpus');
  const corpus = await createB9QualityCorpus(corpusDir);
  const rssBeforeBytes = process.memoryUsage().rss;
  const startedAtMs = performance.now();

  const records = new Map<string, Record<string, unknown>>();
  const sampleKeys = Object.keys(B9_CORPUS_EXPECTATIONS) as Array<Extract<keyof typeof B9_CORPUS_EXPECTATIONS, string>>;
  assert.equal(sampleKeys.length, 14, 'B9 fixed corpus must cover all 14 samples');

  for (const key of sampleKeys) {
    if (key === 'duplicate_pair') {
      const dup = corpus.samples.duplicate_pair;
      records.set(key, {
        ...dup.paper,
        id: key,
        updatedAt: 1,
        sourceRevision: 1,
        primaryAttachmentId: 'att-dup-copy',
        attachments: [
          {
            id: 'att-dup-primary',
            kind: 'version-pdf',
            fileName: dup.primary.fileName,
            storedPath: dup.primary.path,
            contentHash: dup.primary.sha256,
          },
          {
            id: 'att-dup-copy',
            kind: 'pdf',
            fileName: dup.copy.fileName,
            storedPath: dup.copy.path,
            contentHash: dup.copy.sha256,
          },
        ],
      });
      continue;
    }
    const sample = corpus.samples[key];
    records.set(key, {
      ...sample.paper,
      id: key,
      updatedAt: 1,
      sourceRevision: 1,
      primaryAttachmentId: `att-${key}`,
      attachments: [
        {
          id: `att-${key}`,
          kind: 'pdf',
          fileName: sample.fileName,
          storedPath: sample.path,
          contentHash: sample.sha256,
        },
      ],
    });
  }

  let rangeReads = 0;
  const context = {
    store: { getPaper: (id: string) => records.get(id) },
    pathPolicy: {
      assertReadAllowed(file: string) {
        if (!path.resolve(file).startsWith(path.resolve(corpusDir))) throw Error('denied');
      },
    },
    onRangeRead() {
      rangeReads += 1;
    },
  };

  const result = await inspectPdfIdentity(context, { paperIds: sampleKeys, depth: 'deep', limit: 20 });
  const elapsedMs = performance.now() - startedAtMs;
  const rssAfterBytes = process.memoryUsage().rss;
  const rssDeltaMiB = (rssAfterBytes - rssBeforeBytes) / (1024 * 1024);

  assert.equal(result.items.length, 14);
  assert.ok(rangeReads > 0, 'B9 corpus run must use streamed range reads');

  let falsePositives = 0;
  let falseNegatives = 0;

  for (let i = 0; i < sampleKeys.length; i += 1) {
    const key = sampleKeys[i];
    const expected = B9_CORPUS_EXPECTATIONS[key];
    const item = result.items[i];

    // Canonical English enum contract (never raw Chinese strings).
    assert.ok(CANONICAL_STATUSES.has(item.status), `${key}: non-canonical status ${item.status}`);
    assert.equal(/[\u4e00-\u9fff]/.test(item.status), false, `${key}: status must not contain raw Chinese`);

    if (expected.status === 'consistent' && item.status !== 'consistent') falsePositives += 1;
    if (expected.status !== 'consistent' && item.status === 'consistent') falseNegatives += 1;

    assert.equal(item.status, expected.status, `${key}: expected status ${expected.status}, got ${item.status}`);
    assert.equal(item.reason, expected.reason, `${key}: expected reason ${expected.reason}, got ${item.reason}`);

    const actualConflictFields = [...new Set(
      item.evidence.filter((e: { conflict: boolean }) => e.conflict).map((e: { field: string }) => e.field),
    )].sort();
    const expectedConflictFields = [...expected.conflictFields].sort();
    assert.deepEqual(
      actualConflictFields,
      expectedConflictFields,
      `${key}: conflictFields mismatch (actual=${JSON.stringify(actualConflictFields)}, expected=${JSON.stringify(expectedConflictFields)})`,
    );

    const actualEvidencePages = new Set(
      item.evidence
        .map((e: { page: number | null }) => e.page)
        .filter((page: number | null): page is number => typeof page === 'number'),
    );
    for (const requiredPage of expected.evidencePages) {
      assert.ok(
        actualEvidencePages.has(requiredPage),
        `${key}: missing evidence page ${requiredPage}; got ${JSON.stringify([...actualEvidencePages])}`,
      );
    }
    if (expected.evidencePages.length === 0) {
      assert.equal(actualEvidencePages.size, 0, `${key}: expected empty evidencePages`);
    }

    if ('versionSignal' in expected && expected.versionSignal) {
      assert.ok(
        item.evidence.some((e: { field: string; actual: string }) =>
          e.field === 'version' && e.actual.toLowerCase() === expected.versionSignal.toLowerCase()),
        `${key}: expected versionSignal ${expected.versionSignal}`,
      );
    }
    if ('articleNumber' in expected && expected.articleNumber) {
      assert.ok(
        item.evidence.some((e: { field: string; actual: string; conflict: boolean }) =>
          e.field === 'article-number' && e.actual.toLowerCase() === expected.articleNumber.toLowerCase() && !e.conflict),
        `${key}: expected article-number evidence ${expected.articleNumber}`,
      );
    }
  }

  assert.equal(falsePositives, 0);
  assert.equal(falseNegatives, 0);
  assert.ok(elapsedMs < 30_000, `B9 14-sample corpus runtime exceeded budget: ${elapsedMs.toFixed(1)} ms`);
  assert.ok(rssDeltaMiB < 256, `B9 14-sample corpus RSS delta exceeded budget: ${rssDeltaMiB.toFixed(1)} MiB`);

  t.diagnostic(
    `B9 14-sample corpus: 14/14 matched, FP=${falsePositives}, FN=${falseNegatives}, elapsed=${elapsedMs.toFixed(1)}ms, rssDelta=${rssDeltaMiB.toFixed(1)}MiB, rangeReads=${rangeReads}`,
  );

  // Verify MCP inspect_pdf_identity parity against desktop inspectPdfIdentity on an isolated SQLite DB.
  const dataDir = path.join(workDir, 'mcp-data');
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  try {
    const store = service.getLibraryStore();
    const parityKeys = [
      'consistent_7p',
      'same_title_diff_doi',
      'preprint_vs_published',
      'electronic_article_number',
      'cover_and_supplement',
      'collected_issue',
      'pure_scan',
      'corrupt_truncated',
      'bilingual_29p',
      'extra_page_8p',
      'metadata_conflict',
    ] as const;

    const updatedBefore = new Map<string, number>();
    for (const key of parityKeys) {
      const sample = corpus.samples[key];
      const savedPaper = {
        id: `mcp-${key}`,
        title: sample.paper.title,
        authors: sample.paper.authors.map((a: { name: string; familyName: string; givenName: string }, idx: number) => ({
          id: `author-${key}-${idx}`,
          ...a,
        })),
        year: String(sample.paper.year),
        volume: sample.paper.volume,
        issue: sample.paper.issue,
        pages: sample.paper.pages,
        doi: sample.paper.doi,
        language: sample.paper.language,
        publication: sample.paper.journal,
        abstractText: '',
        keywords: [],
        tags: [],
        categories: [],
        attachments: [
          {
            id: `mcp-att-${key}`,
            kind: 'pdf',
            fileName: sample.fileName,
            storedPath: sample.path,
            contentHash: sample.sha256,
          },
        ],
        primaryAttachmentId: `mcp-att-${key}`,
        updatedAt: 1000,
      };
      store.savePaper(savedPaper);
      updatedBefore.set(savedPaper.id, store.getPaper(savedPaper.id).updatedAt);
    }
    service.close();

    const mcpIds = parityKeys.map((key) => `mcp-${key}`);
    const mcpResult = await handleToolCall(service, 'inspect_pdf_identity', {
      paperIds: mcpIds,
      depth: 'deep',
      limit: 20,
    });
    assert.equal(mcpResult.items.length, parityKeys.length);

    for (let i = 0; i < parityKeys.length; i += 1) {
      const key = parityKeys[i];
      const desktopItem = result.items[sampleKeys.indexOf(key)];
      const mcpItem = mcpResult.items[i];
      assert.equal(mcpItem.paperId, `mcp-${key}`);
      assert.equal(mcpItem.status, desktopItem.status, `MCP parity status mismatch on ${key}`);
      assert.equal(mcpItem.reason, desktopItem.reason, `MCP parity reason mismatch on ${key}`);
      assert.equal(mcpItem.pageCount, desktopItem.pageCount, `MCP parity pageCount mismatch on ${key}`);
      assert.equal(mcpItem.title, desktopItem.title, `MCP parity title mismatch on ${key}`);
      assert.equal(mcpItem.doi, desktopItem.doi, `MCP parity doi mismatch on ${key}`);
      assert.equal(mcpItem.contentHash, desktopItem.contentHash, `MCP parity contentHash mismatch on ${key}`);
      assert.deepEqual(mcpItem.evidence, desktopItem.evidence, `MCP parity evidence mismatch on ${key}`);
      // Read-only invariant: paper updatedAt untouched.
      assert.equal(service.getLibraryStore().getPaper(`mcp-${key}`).updatedAt, updatedBefore.get(`mcp-${key}`));
    }
    const desktopStore = service.getLibraryStore();
    const id = 'mcp-consistent_7p';
    const count = () => desktopStore.getDatabase().prepare('SELECT page_count FROM attachments WHERE paper_id=?').get(id).page_count;
    assert.equal(count(), null, 'MCP inspection leaves the attachment untouched');
    const desktop = require('../electron/backend/libraryAttachments.cjs').createLibraryAttachmentCommands({
      store: desktopStore, pathPolicy: context.pathPolicy,
    });
    const inspect = () => desktop.library_inspect_pdf_identity({ request: { paperIds: [id], depth: 'deep' } });
    assert.equal((await inspect()).items[0].pageCount, 7);
    assert.equal(count(), 7);
    const sourceRevision = desktopStore.getPaper(id).sourceRevision;
    desktopStore.upsertPaperProcessingStatus({ paperId: id, pageCount: 15, sourceRevision: sourceRevision + 1 });
    assert.equal(count(), 7);
    desktopStore.upsertPaperProcessingStatus({ paperId: id, pageCount: 8, sourceRevision });
    assert.equal(count(), 8);
    const stalePaper = desktopStore.getPaper(id);
    desktopStore.getDatabase().prepare('UPDATE paper_pdf_sources SET source_revision=source_revision+1 WHERE paper_id=?').run(id);
    await inspectPdfIdentity({ ...context, store: {
      getPaper: () => stalePaper, getDatabase: () => desktopStore.getDatabase(),
    } }, { paperIds: [id], depth: 'deep' }, { savePageCount: true });
    assert.equal(count(), 8, 'inspection of a stale source cannot overwrite the current attachment count');
  } finally {
    service.close();
  }
});
