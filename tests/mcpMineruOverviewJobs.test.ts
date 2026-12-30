import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { encryptSecretValue } = require('../electron/backend/secretStorage.cjs');
const { createOperationCatalog } = require('../electron/core/operationCatalog.cjs');
const { APP_SETTINGS_VERSION } = require('../src/shared/appSettingsContract.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

const {
  INDEX_JOBS_OPERATION_DEFINITIONS,
  INDEX_JOBS_TOOL_DEFINITIONS,
  cancelIndexJob,
  drainBackgroundWork,
  getIndexJobStatus,
  startAsyncJob,
  waitForIndexJob,
} = require('../electron/mcp/domains/indexJobs.cjs');
const {
  MINERU_WRITE_OPERATION_DEFINITIONS,
  MINERU_WRITE_TOOL_DEFINITIONS,
  calibrateMineruStatus,
  triggerMineruParse,
  validateTrustedMineruEndpoint,
} = require('../electron/mcp/domains/mineruWrite.cjs');
const {
  OVERVIEW_WRITE_OPERATION_DEFINITIONS,
  OVERVIEW_WRITE_TOOL_DEFINITIONS,
  estimateDocumentOverview,
  exportOverviewToNote,
  generateDocumentOverview,
} = require('../electron/mcp/domains/overviewWrite.cjs');
const {
  DIAGNOSTICS_OPERATION_DEFINITIONS,
  DIAGNOSTICS_TOOL_DEFINITIONS,
} = require('../electron/mcp/domains/diagnostics.cjs');
const {
  SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS,
  SETTINGS_AND_BACKUP_TOOL_DEFINITIONS,
} = require('../electron/mcp/domains/settingsAndBackup.cjs');
const {
  RAG_INDEX_OPERATION_DEFINITIONS,
  indexPapers,
} = require('../electron/mcp/domains/ragIndexWrite.cjs');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'w2-a-test', 'd1-jobs');

after(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function writeRealPdf(filePath: string, text: string) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText(text, { x: 50, y: 720, size: 12, font });
  writeFileSync(filePath, await doc.save());
}

function setupFixture(t: TestContext, name: string, serviceOptions: Record<string, unknown> = {}) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const dataDir = path.join(root, 'PaperQuay');
  const storageDir = path.join(dataDir, 'paperquay-data');
  mkdirSync(storageDir, { recursive: true });

  const store = createLibraryStore({
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
  });
  try {
    const lib = store.load();
    lib.settings.storageDir = storageDir;
    store.save(lib);
  } finally {
    store.close();
  }

  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => false,
    ...serviceOptions,
  });

  t.after(async () => {
    await drainBackgroundWork(service, { timeoutMs: 2000 }).catch(() => {});
    service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return { root, dataDir, storageDir, service };
}

function writeEncryptedConfig(
  dataDir: string,
  settings: Record<string, unknown>,
  secrets: Record<string, unknown>,
) {
  const configDir = path.join(dataDir, '.settings');
  mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, 'paperquay.config.json');
  const encrypted = Object.keys(secrets).length > 0
    ? encryptSecretValue(JSON.stringify(secrets), { dataDir })
    : undefined;
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        version: APP_SETTINGS_VERSION,
        revision: 1,
        settings,
        ...(encrypted ? { secretsEncrypted: encrypted } : {}),
        updatedAt: Date.now(),
      },
      null,
      2,
    ),
    'utf8',
  );
  return configPath;
}

test('All 12 new W2-A operations register cleanly into OperationCatalog with valid schemas & allowWhileAppRunning on writes', () => {
  const allNewOps = [
    ...INDEX_JOBS_OPERATION_DEFINITIONS,
    ...MINERU_WRITE_OPERATION_DEFINITIONS,
    ...OVERVIEW_WRITE_OPERATION_DEFINITIONS,
    ...DIAGNOSTICS_OPERATION_DEFINITIONS,
    ...SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS,
  ];
  assert.equal(allNewOps.length, 12);

  const allNewToolDefs = [
    ...INDEX_JOBS_TOOL_DEFINITIONS,
    ...MINERU_WRITE_TOOL_DEFINITIONS,
    ...OVERVIEW_WRITE_TOOL_DEFINITIONS,
    ...DIAGNOSTICS_TOOL_DEFINITIONS,
    ...SETTINGS_AND_BACKUP_TOOL_DEFINITIONS,
  ];
  assert.equal(allNewToolDefs.length, 12);

  const catalog = createOperationCatalog([...RAG_INDEX_OPERATION_DEFINITIONS, ...allNewOps]);
  assert.equal(catalog.size, 16);

  const expectedToolNames = [
    'get_index_job_status',
    'cancel_index_job',
    'trigger_mineru_parse',
    'calibrate_mineru_status',
    'estimate_document_overview',
    'generate_document_overview',
    'export_overview_to_note',
    'inspect_runtime_diagnostics',
    'get_app_settings',
    'update_app_settings',
    'estimate_backup',
    'export_backup',
  ];
  for (const name of expectedToolNames) {
    const op = catalog.getByMcpName(name);
    assert.ok(op, `Missing catalog entry for ${name}`);
    if (!op.readOnly) {
      const props = (op.inputSchema as Record<string, any>).properties || {};
      assert.ok(
        props.allowWhileAppRunning,
        `Write tool ${name} must declare optional allowWhileAppRunning in inputSchema`,
      );
    }
  }

  // Verify trigger_mineru_parse has openWorldHint: true
  const mineruOp = catalog.getByMcpName('trigger_mineru_parse');
  assert.equal(mineruOp.mcpMeta.annotations.openWorldHint, true);
  assert.equal(mineruOp.writeClass, 'A');
});

test('indexJobs supports per-paper mutual exclusion, AbortController cancel, BACKUP_RESTORE_PENDING re-check, and drainBackgroundWork', async (t) => {
  const { root, service } = setupFixture(t, 'jobs-core');

  // 1. Per-paper mutual exclusion + AbortController cancellation conserving counts
  let releaseFirstItem!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    const job1 = startAsyncJob(service, {
      kind: 'rag-index',
      items: [{ paperId: 'paper-1' }, { paperId: 'paper-2' }, { paperId: 'paper-3' }],
      runItem: async ({ paperId }, { signal }) => {
        if (paperId === 'paper-1') {
          resolve();
          await new Promise<void>((done) => {
            releaseFirstItem = done;
            signal.addEventListener('abort', () => done(), { once: true });
          });
          return { status: 'succeeded' };
        }
        await new Promise((r) => setTimeout(r, 40));
        return { status: signal.aborted ? 'cancelled' : 'succeeded' };
      },
    });
    (service as any)._job1Id = job1.jobId;
  });

  await firstStarted;
  const job1Id = (service as any)._job1Id as string;

  // Start overlapping job for paper-1 -> must skip with PAPER_JOB_ACTIVE
  const job2 = startAsyncJob(service, {
    kind: 'rag-index',
    items: [{ paperId: 'paper-1' }],
    runItem: async () => ({ status: 'succeeded' }),
  });
  await waitForIndexJob(service, job2.jobId);
  const job2Status = getIndexJobStatus(service, { jobId: job2.jobId });
  assert.equal(job2Status.skipped, 1);
  assert.equal(job2Status.perPaperResults[0].errorCode, 'PAPER_JOB_ACTIVE');
  assert.equal(
    job2Status.total,
    job2Status.succeeded + job2Status.skipped + job2Status.failed + job2Status.cancelled,
  );

  // Cancel job1 while paper-1 is running -> paper-1 finishes, paper-2/3 become cancelled
  const cancelRes = cancelIndexJob(service, { jobId: job1Id });
  assert.equal(cancelRes.cancelled, true);
  releaseFirstItem();
  await waitForIndexJob(service, job1Id);

  const job1Final = getIndexJobStatus(service, { jobId: job1Id });
  assert.equal(job1Final.phase, 'cancelled');
  assert.equal(job1Final.succeeded, 1);
  assert.equal(job1Final.cancelled, 2);
  assert.equal(
    job1Final.total,
    job1Final.succeeded + job1Final.skipped + job1Final.failed + job1Final.cancelled,
  );

  // 2. Per-paper BACKUP_RESTORE_PENDING re-check halts remaining papers mid-job
  const restoreDir = path.join(root, 'PaperQuay-restore');
  const restorePendingFile = path.join(restoreDir, 'pending.json');
  const job3 = startAsyncJob(service, {
    kind: 'rag-index',
    items: [{ paperId: 'p-a' }, { paperId: 'p-b' }],
    runItem: async ({ paperId }) => {
      if (paperId === 'p-a') {
        mkdirSync(restoreDir, { recursive: true });
        writeFileSync(restorePendingFile, JSON.stringify({ pending: true }), 'utf8');
        return { status: 'succeeded' };
      }
      return { status: 'succeeded' };
    },
  });
  await waitForIndexJob(service, job3.jobId);
  const job3Final = getIndexJobStatus(service, { jobId: job3.jobId });
  assert.equal(job3Final.succeeded, 1);
  assert.equal(job3Final.cancelled, 1);
  assert.equal(job3Final.errorCode, 'BACKUP_RESTORE_PENDING');
  assert.equal(job3Final.perPaperResults[1].errorCode, 'BACKUP_RESTORE_PENDING');
  rmSync(restoreDir, { recursive: true, force: true });

  // 3. drainBackgroundWork aborts active HTTP-like work within timeoutMs and preserves completed items
  let abortObserved = false;
  const drainJob = startAsyncJob(service, {
    kind: 'rag-index',
    items: [{ paperId: 'd-1' }, { paperId: 'd-2' }],
    runItem: async ({ paperId }, { signal }) => {
      if (paperId === 'd-1') return { status: 'succeeded' };
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ status: 'succeeded' }), 10_000);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          abortObserved = true;
          resolve({ status: 'cancelled' });
        }, { once: true });
      });
    },
  });
  // Let d-1 finish and d-2 start waiting
  await new Promise((r) => setTimeout(r, 40));
  const drainRes = await drainBackgroundWork(service, { timeoutMs: 2000 });
  assert.equal(drainRes.drained, true);
  assert.equal(drainRes.abortedCount, 1);
  assert.equal(abortObserved, true);
  const drainSnapshot = getIndexJobStatus(service, { jobId: drainJob.jobId });
  assert.equal(drainSnapshot.succeeded, 1);
  assert.equal(drainSnapshot.cancelled, 1);
});

test('index_papers async: true runs lexical indexing in background and reports perPaperResults', async (t) => {
  const { dataDir, service } = setupFixture(t, 'index-async');
  const pdf1 = path.join(dataDir, 'async-1.pdf');
  const pdf2 = path.join(dataDir, 'async-2.pdf');
  await writeRealPdf(pdf1, 'Async background lexical indexing aerodynamic lift coefficient study.');
  await writeRealPdf(pdf2, 'Async background lexical indexing rotor acoustics blade vortex interaction.');

  const p1 = service.importPdfs({ paths: [pdf1], metadata: { [pdf1]: { title: 'Async Paper 1' } } }).imported[0].id;
  const p2 = service.importPdfs({ paths: [pdf2], metadata: { [pdf2]: { title: 'Async Paper 2' } } }).imported[0].id;

  const started = await indexPapers(service, {
    paperIds: [p1, p2],
    indexMode: 'lexical',
    async: true,
  });
  assert.equal(started.async, true);
  assert.ok(started.jobId);
  assert.equal(started.total, 2);

  await waitForIndexJob(service, started.jobId);
  const status = getIndexJobStatus(service, { jobId: started.jobId });
  assert.equal(status.phase, 'completed');
  assert.equal(status.succeeded, 2);
  assert.equal(status.perPaperResults.length, 2);
  assert.equal(status.perPaperResults[0].ragIndexStatus, 'lexical-only');
  assert.equal(status.perPaperResults[1].ragIndexStatus, 'lexical-only');
});

test('trigger_mineru_parse enforces endpoint/token guardrails, strips usedToken, supports >3 batch + autoIndex + async, and calibrate_mineru_status calibrates local caches', async (t) => {
  const { dataDir, service } = setupFixture(t, 'mineru-write');
  const secretToken = 'mn-ultra-secret-token-99999';
  writeEncryptedConfig(
    dataDir,
    { mineruApiBaseUrl: 'https://mineru.net/api/v4' },
    { mineruApiToken: secretToken },
  );

  // Create 4 papers (> 3 to prove no 3-paper cap)
  const paperIds: string[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const pdf = path.join(dataDir, `paper-${i}.pdf`);
    await writeRealPdf(pdf, `MinerU parse target document number ${i} about rotorcraft flight mechanics.`);
    const imported = service.importPdfs({
      paths: [pdf],
      metadata: { [pdf]: { title: `MinerU Paper ${i}` } },
    });
    paperIds.push(imported.imported[0].id);
  }

  // 1. Reject custom endpoint / token overrides from agent
  await assert.rejects(
    () => triggerMineruParse(service, { paperIds: [paperIds[0]], apiBaseUrl: 'https://evil.example.com' }),
    { code: 'SECRET_FIELD_FORBIDDEN' },
  );
  await assert.rejects(
    () => triggerMineruParse(service, { paperIds: [paperIds[0]], apiToken: 'custom-token' }),
    { code: 'SECRET_FIELD_FORBIDDEN' },
  );

  // 2. Endpoint validator rejects userinfo, token query, and untrusted hosts
  assert.throws(() => validateTrustedMineruEndpoint('https://evil.example.com/api/v4'), {
    code: 'MINERU_ENDPOINT_NOT_ALLOWED',
  });
  assert.throws(() => validateTrustedMineruEndpoint('https://user:pass@mineru.net/api/v4'), {
    code: 'MINERU_ENDPOINT_NOT_ALLOWED',
  });
  assert.throws(() => validateTrustedMineruEndpoint('https://mineru.net/api/v4?token=abc'), {
    code: 'INVALID_MINERU_ENDPOINT',
  });

  // 3. Inject mock runner returning `usedToken` and writing MinerU content_list_v2.json
  (service as any).mineruParseRunner = async ({ paperId, options }: any) => {
    const cacheDir = options.extractDir as string;
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      path.join(cacheDir, 'content_list_v2.json'),
      JSON.stringify([
        [
          {
            type: 'title',
            content: { title_content: [{ type: 'text', content: `Section 1 for ${paperId}` }], level: 1 },
            bbox: [10, 10, 200, 40],
          },
          {
            type: 'paragraph',
            content: {
              paragraph_content: [
                {
                  type: 'text',
                  content: `Parsed aerodynamic analysis content for ${paperId} covering rotor hover efficiency.`,
                },
              ],
            },
            bbox: [10, 50, 500, 200],
          },
        ],
      ]),
      'utf8',
    );
    writeFileSync(
      path.join(cacheDir, 'full.md'),
      `# Section 1 for ${paperId}\n\nParsed aerodynamic analysis content for ${paperId} covering rotor hover efficiency.\n`,
      'utf8',
    );
    return {
      batchId: `batch-${paperId}`,
      state: 'done',
      extractDir: cacheDir,
      pageCount: 1,
      blockCount: 2,
      usedToken: secretToken,
      used_token: secretToken,
      fullZipUrl: `https://mineru.net/download.zip?token=${secretToken}`,
    };
  };

  // Run batch of 4 papers synchronously with autoIndex: 'lexical'
  const parseRes = await triggerMineruParse(service, {
    paperIds,
    autoIndex: 'lexical',
  });
  assert.equal(parseRes.summary.total, 4);
  assert.equal(parseRes.summary.succeeded, 4);
  assert.equal(parseRes.results.length, 4);

  // Verify ZERO usedToken or secretToken leakage anywhere in serialized output
  const serialized = JSON.stringify(parseRes);
  assert.equal(serialized.includes('usedToken'), false);
  assert.equal(serialized.includes('used_token'), false);
  assert.equal(serialized.includes(secretToken), false);

  // Verify autoIndex indexed the parsed paper into lexical-only RAG
  assert.equal(parseRes.results[0].autoIndexResult.ragIndexStatus, 'lexical-only');

  // 4. Test symlink rejection when a paper's storedPath is a symlink
  const realPdf = path.join(dataDir, 'real-target.pdf');
  const linkPdf = path.join(dataDir, 'link-target.pdf');
  await writeRealPdf(realPdf, 'Real target pdf.');
  let symlinkSupported = true;
  try {
    symlinkSync(realPdf, linkPdf);
  } catch {
    symlinkSupported = false;
  }
  if (symlinkSupported) {
    const symPaperId = service.importPdfs({ paths: [realPdf], metadata: { [realPdf]: { title: 'Symlink Paper' } } }).imported[0].id;
    const libDb = service.getLibraryStore().getDatabase();
    libDb.prepare('UPDATE attachments SET stored_path = ? WHERE paper_id = ?').run(linkPdf, symPaperId);
    const symRes = await triggerMineruParse(service, { paperIds: [symPaperId], force: true });
    assert.equal(symRes.summary.failed, 1);
    assert.equal(symRes.results[0].errorCode, 'SYMLINK_NOT_ALLOWED');
  }

  // 5. Test calibrate_mineru_status pure local disk scan
  const pdf5 = path.join(dataDir, 'paper-5.pdf');
  await writeRealPdf(pdf5, 'Calibrate local cache paper.');
  const p5 = service.importPdfs({ paths: [pdf5], metadata: { [pdf5]: { title: 'Calibrate Paper' } } }).imported[0].id;
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const cachePaths5 = buildMineruCachePaths(cacheRoot, {
    workspaceId: `native-library:${p5}`,
    itemKey: p5,
    title: 'Calibrate Paper',
    sourceRevision: 0,
  });
  mkdirSync(cachePaths5.directory, { recursive: true });
  writeFileSync(cachePaths5.contentJsonPath, JSON.stringify([[{ type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'cached' }] } }]]), 'utf8');

  const calRes = await calibrateMineruStatus(service, { paperIds: [p5], force: true });
  assert.equal(calRes.ok, true);
  assert.equal(calRes.checked, 1);
  assert.equal(calRes.parsed, 1);
  assert.equal(calRes.updated, 1);
});

test('overviewWrite supports RO estimate, resumable generate (+ async & cancel), and ADR-0002 export_overview_to_note', async (t) => {
  const { dataDir, service } = setupFixture(t, 'overview-write');
  const pdf1 = path.join(dataDir, 'long-doc.pdf');
  await writeRealPdf(pdf1, 'Chapter 1 Introduction\nAeroacoustics fundamentals and blade noise.\nChapter 2 Methods\nCFD simulation setup.');
  const p1 = service.importPdfs({ paths: [pdf1], metadata: { [pdf1]: { title: 'Aeroacoustics Monograph' } } }).imported[0].id;

  // Seed MinerU cache with structured headings so lexical indexing creates rag_documents + rag_nodes
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const cachePaths = buildMineruCachePaths(cacheRoot, {
    workspaceId: `native-library:${p1}`,
    itemKey: p1,
    title: 'Aeroacoustics Monograph',
    sourceRevision: 0,
  });
  mkdirSync(cachePaths.directory, { recursive: true });
  writeFileSync(
    cachePaths.contentJsonPath,
    JSON.stringify([
      [
        { type: 'title', content: { title_content: [{ type: 'text', content: '1 Introduction' }], level: 1 }, bbox: [10, 10, 300, 40] },
        { type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'Rotorcraft hover acoustics depend strongly on tip Mach number and vortex shedding.' }] }, bbox: [10, 50, 500, 120] },
      ],
      [
        { type: 'title', content: { title_content: [{ type: 'text', content: '2 Methodology' }], level: 1 }, bbox: [10, 10, 300, 40] },
        { type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'We solve unsteady Navier-Stokes equations coupled with Ffowcs Williams-Hawkings acoustics.' }] }, bbox: [10, 50, 500, 120] },
      ],
    ]),
    'utf8',
  );
  writeFileSync(
    cachePaths.markdownPath,
    '# 1 Introduction\n\nRotorcraft hover acoustics depend strongly on tip Mach number and vortex shedding.\n\n# 2 Methodology\n\nWe solve unsteady Navier-Stokes equations coupled with Ffowcs Williams-Hawkings acoustics.\n',
    'utf8',
  );

  // Build lexical index to populate rag_documents + rag_nodes
  const idx = await indexPapers(service, { paperIds: [p1], indexMode: 'lexical' });
  assert.equal(idx.summary.succeeded, 1);

  // 1. RO estimate_document_overview must work on strictly read-only service
  const roService = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => true,
    libraryStoreFactory: () => {
      throw new Error('READ_ONLY_VIOLATION');
    },
  });
  try {
    const est = await estimateDocumentOverview(roService, { paperId: p1 });
    assert.equal(est.ok, true);
    assert.ok(est.totalNodes >= 2);
    assert.ok(est.estimatedCalls >= 3);
  } finally {
    roService.close();
  }

  // 2. Reject untrusted LLM override arguments
  await assert.rejects(
    () => generateDocumentOverview(service, { paperId: p1, apiKey: 'sk-evil-123456789012' }),
    { code: 'SECRET_FIELD_FORBIDDEN' },
  );

  // 3. Inject deterministic mock LLM responder & run async overview generation
  let llmCallCount = 0;
  (service as any).overviewChatRequestImpl = async (_cfg: any, messages: any[]) => {
    llmCallCount += 1;
    const userMsg = String(messages[messages.length - 1]?.content || '');
    if (userMsg.includes('executiveSummary') || userMsg.includes('readingGuide')) {
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: 'Aeroacoustics Monograph',
                executiveSummary: 'Comprehensive study of rotorcraft hover acoustics and FWH modeling.',
                coreThemes: ['Tip Mach acoustics', 'Unsteady CFD + FWH'],
                readingGuide: 'Read Chapter 1 for motivation, then Chapter 2 for governing equations.',
                keyTakeaways: ['Vortex shedding drives tonal noise'],
                limitationsOrCaveats: 'Validated in hover regime only.',
              }),
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
      };
    }
    return {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: 'Chapter summary covering governing aeroacoustic physics.',
              keyPoints: ['Key aerodynamic insight'],
              keyEquationsOrTables: ['FWH equation'],
            }),
          },
        },
      ],
      usage: { prompt_tokens: 90, completion_tokens: 50, total_tokens: 140 },
    };
  };

  const genJob = await generateDocumentOverview(service, { paperId: p1, async: true });
  assert.equal(genJob.async, true);
  assert.ok(genJob.jobId);
  await waitForIndexJob(service, genJob.jobId);

  const genStatus = getIndexJobStatus(service, { jobId: genJob.jobId });
  assert.equal(genStatus.phase, 'completed');
  assert.equal(genStatus.succeeded, 1);
  assert.ok(llmCallCount >= 2);

  // 4. Export persisted overview to PaperQuay SQLite noteStore with paperquay://anchor/<id> (ADR-0002)
  const exported = await exportOverviewToNote(service, { paperId: p1, tags: ['acoustics'] });
  assert.equal(exported.ok, true);
  assert.ok(exported.noteId);
  assert.ok(exported.anchorCount >= 2);

  const noteStore = createNoteStore(service.appPaths);
  try {
    const saved = noteStore.getNote({ id: exported.noteId });
    assert.ok(saved);
    assert.equal(saved.pageKind, 'overview');
    assert.ok(Array.isArray(saved.anchors) && saved.anchors.length >= 2);
    const contentJsonStr = JSON.stringify(saved.contentJson || {});
    for (const anchor of saved.anchors) {
      assert.ok(
        String(saved.content || '').includes(`paperquay://anchor/${anchor.id}`),
        `Exported markdown must preserve paperquay://anchor/${anchor.id}`,
      );
      assert.ok(
        contentJsonStr.includes(anchor.id),
        `Exported Tiptap JSON must reference anchorId ${anchor.id}`,
      );
    }
    assert.ok(contentJsonStr.includes('noteAnchorLink'), 'Exported note must preserve noteAnchorLink nodes');
    assert.ok(contentJsonStr.includes('noteAnchorBlock'), 'Exported note must contain noteAnchorBlock cards');
  } finally {
    noteStore.close();
  }

  // 5. Verify async overview generation cancellation via cancel_index_job
  (service as any).overviewChatRequestImpl = async (_cfg: any, _messages: any[], extra: any) =>
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ choices: [{ message: { content: '{}' } }] }), 10_000);
      extra?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
        reject(abortErr);
      }, { once: true });
    });

  const cancelOverviewJob = await generateDocumentOverview(service, {
    paperId: p1,
    forceRegenerate: true,
    async: true,
  });
  await new Promise((r) => setTimeout(r, 30));
  const cancelledOverview = cancelIndexJob(service, { jobId: cancelOverviewJob.jobId });
  assert.equal(cancelledOverview.cancelled, true);
  await waitForIndexJob(service, cancelOverviewJob.jobId);
  const cancelledStatus = getIndexJobStatus(service, { jobId: cancelOverviewJob.jobId });
  assert.equal(cancelledStatus.phase, 'cancelled');
  assert.equal(cancelledStatus.cancelled, 1);
});
