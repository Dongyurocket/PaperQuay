import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { createRequire } from 'node:module';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);

const { CLI_EXIT_CODES } = require('../electron/core/operationCatalog.cjs');
const { buildUnifiedCatalog } = require('../electron/core/buildUnifiedCatalog.cjs');
const { runCli } = require('../electron/cli/cliAdapter.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const {
  desktopRunMarkerState,
  writeDesktopRunMarker,
  removeDesktopRunMarker,
} = require('../electron/backend/desktopRunMarker.cjs');
const { extractBackupPackage } = require('../electron/backend/backupContainer.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

const TMP_ROOT = path.resolve('.tmp-work', 'cli-e2e-test');
const CLI_ENTRY = path.resolve('bin', 'paperquay-cli.cjs');
const SHARED_CATALOG = buildUnifiedCatalog();

// Minimal valid 1x1 transparent PNG (67 bytes, starts with 89 50 4E 47 0D 0A 1A 0A)
const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function createTempDir(label: string): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${label}-`));
}

function createMemoryStream() {
  const chunks: Buffer[] = [];
  return {
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      return true;
    },
    toBuffer() {
      return Buffer.concat(chunks);
    },
    toString() {
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}

async function createSamplePdf(filePath: string, title: string, bodyLines: string[]): Promise<string> {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setAuthor('Smith, J.');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  let y = 720;
  for (const line of bodyLines) {
    page.drawText(line, { x: 50, y, size: 12, font });
    y -= 20;
  }
  const bytes = await doc.save();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from(bytes));
  return filePath;
}

async function invokeRealCli(
  argv: string[],
  options: {
    stdin?: PassThrough;
    env?: NodeJS.ProcessEnv;
    useDesktopMarkerOnly?: boolean;
  } = {},
) {
  const stdout = createMemoryStream();
  const stderr = createMemoryStream();
  const res = await runCli(argv, {
    catalog: SHARED_CATALOG,
    entryPath: CLI_ENTRY,
    // Instantiate the real PaperQuayKnowledgeService against the isolated temp dataDir,
    // decoupled from any unrelated PaperQuay desktop instance running on the host machine.
    serviceFactory: ({ dataDir, allowParallelWrite }: { dataDir: string; allowParallelWrite?: boolean }) =>
      new PaperQuayKnowledgeService({
        dataDir,
        ...(typeof allowParallelWrite === 'boolean' ? { allowParallelWrite } : {}),
        isAppRunning: options.useDesktopMarkerOnly
          ? () => desktopRunMarkerState(dataDir)
          : () => false,
      }),
    stdout,
    stderr,
    ...(options.stdin ? { stdin: options.stdin as any } : {}),
    ...(options.env ? { env: options.env } : {}),
    signalTarget: null,
  });
  return {
    exitCode: res.exitCode,
    outputMode: res.outputMode,
    stdout: stdout.toString(),
    stderr: stderr.toString(),
  };
}

function extractImportedPaperId(importPayload: any): string {
  const data = importPayload?.data || importPayload;
  const candidate =
    data?.imported?.[0]?.paperId ||
    data?.imported?.[0]?.id ||
    data?.papers?.[0]?.id ||
    data?.results?.[0]?.paperId ||
    data?.results?.[0]?.id ||
    data?.paperId ||
    data?.id;
  assert.ok(typeof candidate === 'string' && candidate.length > 0, `Could not extract imported paperId from: ${JSON.stringify(importPayload)}`);
  return candidate;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch {
    // Best-effort cleanup
  }
});

test('E2E Scenario 1: comma-filename PDF import -> paper search --fields -> paper update -> lexical index --jsonl -> rag search', async () => {
  const workDir = createTempDir('sc1-import-index-rag');
  const dataDir = path.join(workDir, 'data');
  const pdfPath = await createSamplePdf(
    path.join(workDir, 'inbox', 'Smith, 2024.pdf'),
    'Rotor Aeroacoustics Benchmark',
    [
      'Rotor Aeroacoustics Benchmark by Smith 2024.',
      'Distinctive experimental finding: quadrotor tip vortex modulation decreases broadband noise.',
      'Acoustic pressure spectra measured in anechoic chamber.',
    ],
  );

  // 1. Import PDF whose filename contains a comma (must NOT split on ',')
  const importRes = await invokeRealCli(['paper', 'import', pdfPath, '--data-dir', dataDir, '--json']);
  assert.equal(importRes.exitCode, CLI_EXIT_CODES.OK, `paper import failed: ${importRes.stdout} ${importRes.stderr}`);
  const importJson = JSON.parse(importRes.stdout);
  assert.equal(importJson.ok, true);
  const paperId = extractImportedPaperId(importJson);

  // 2. Search papers with --fields id,title
  const searchRes = await invokeRealCli(['paper', 'search', '--fields', 'id,title', '--data-dir', dataDir, '--json']);
  assert.equal(searchRes.exitCode, CLI_EXIT_CODES.OK, searchRes.stderr);
  const searchJson = JSON.parse(searchRes.stdout);
  assert.equal(searchJson.ok, true);
  assert.ok(Array.isArray(searchJson.data.papers) && searchJson.data.papers.length === 1);
  assert.deepEqual(Object.keys(searchJson.data.papers[0]).sort(), ['id', 'title']);
  assert.equal(searchJson.data.papers[0].id, paperId);

  // 3. Update paper title
  const updateRes = await invokeRealCli([
    'paper', 'update', paperId, '--title', 'Updated Title', '--data-dir', dataDir, '--json',
  ]);
  assert.equal(updateRes.exitCode, CLI_EXIT_CODES.OK, `${updateRes.stdout} ${updateRes.stderr}`);
  const updateJson = JSON.parse(updateRes.stdout);
  assert.equal(updateJson.ok, true);

  // 4. Lexical RAG index with --jsonl streaming
  const indexRes = await invokeRealCli([
    'index', 'run', paperId, '--index-mode', 'lexical', '--data-dir', dataDir, '--jsonl',
  ]);
  assert.equal(indexRes.exitCode, CLI_EXIT_CODES.OK, `${indexRes.stdout} ${indexRes.stderr}`);
  const lines = indexRes.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 3, `Expected started + >=1 progress + result NDJSON events, got ${lines.length}: ${indexRes.stdout}`);
  const events = lines.map((line) => JSON.parse(line));
  assert.equal(events[0].type, 'started');
  assert.ok(events.some((ev) => ev.type === 'progress'), `Expected at least one progress event: ${JSON.stringify(events)}`);
  const terminal = events[events.length - 1];
  assert.equal(terminal.type, 'result');
  assert.equal(terminal.payload.ok, true);

  // 5. RAG search finds indexed text from the PDF
  const ragRes = await invokeRealCli(['rag', 'search', 'quadrotor tip vortex', '--data-dir', dataDir, '--json']);
  assert.equal(ragRes.exitCode, CLI_EXIT_CODES.OK, `${ragRes.stdout} ${ragRes.stderr}`);
  const ragJson = JSON.parse(ragRes.stdout);
  assert.equal(ragJson.ok, true);
  const hits = ragJson.data.results || ragJson.data.chunks || [];
  assert.ok(Array.isArray(hits) && hits.length >= 1, `Expected RAG hits for indexed PDF text, got: ${JSON.stringify(ragJson.data)}`);
  assert.equal(hits[0].paperId, paperId);
});

test('E2E Scenario 2: note create --content @file -> note get -> ADR-0002 NOTE_ANCHOR_MISSING -> delete -> trash -> restore', async () => {
  const workDir = createTempDir('sc2-notes-lifecycle');
  const dataDir = path.join(workDir, 'data');

  // Seed one real paper so we can attach a validated PDF excerpt anchor
  const pdfPath = await createSamplePdf(
    path.join(workDir, 'anchor-source.pdf'),
    'Anchor Source Paper',
    ['Page one experimental evidence text for anchor validation.'],
  );
  const importRes = await invokeRealCli(['paper', 'import', pdfPath, '--data-dir', dataDir, '--json']);
  assert.equal(importRes.exitCode, CLI_EXIT_CODES.OK, importRes.stdout);
  const paperId = extractImportedPaperId(JSON.parse(importRes.stdout));

  // 1. Write draft.md and create note with `--content @draft.md`
  const draftPath = path.join(workDir, 'draft.md');
  fs.writeFileSync(draftPath, '# E2E Draft\n\nKey takeaway loaded directly via @file syntax.\n', 'utf8');

  const createRes = await invokeRealCli([
    'note', 'create', '--title', 'E2E Note', '--content', `@${draftPath}`, '--data-dir', dataDir, '--json',
  ]);
  assert.equal(createRes.exitCode, CLI_EXIT_CODES.OK, `${createRes.stdout} ${createRes.stderr}`);
  const createJson = JSON.parse(createRes.stdout);
  assert.equal(createJson.ok, true);
  const noteId = createJson.data.noteId || createJson.data.note?.id;
  assert.ok(typeof noteId === 'string' && noteId.length > 0);

  // 2. Get note and verify @draft.md content was materialized
  const getRes = await invokeRealCli(['note', 'get', noteId, '--data-dir', dataDir, '--json']);
  assert.equal(getRes.exitCode, CLI_EXIT_CODES.OK, getRes.stderr);
  const getJson = JSON.parse(getRes.stdout);
  assert.equal(getJson.ok, true);
  assert.equal(getJson.data.note.title, 'E2E Note');
  assert.match(getJson.data.note.contentText, /Key takeaway loaded directly via @file syntax/);

  // 3. Create an anchored note and verify dropping the anchor fails with NOTE_ANCHOR_MISSING (ADR-0002)
  const anchorSpec = JSON.stringify([
    {
      paperId,
      pageNumber: 1,
      excerpt: 'Page one experimental evidence text',
      label: 'P1',
    },
  ]);
  const anchoredCreateRes = await invokeRealCli([
    'note', 'create',
    '--title', 'Anchored Note',
    '--paper-id', paperId,
    '--content', 'Summary with verified anchor.',
    '--anchors', anchorSpec,
    '--data-dir', dataDir,
    '--json',
  ]);
  assert.equal(anchoredCreateRes.exitCode, CLI_EXIT_CODES.OK, `${anchoredCreateRes.stdout} ${anchoredCreateRes.stderr}`);
  const anchoredNoteId = JSON.parse(anchoredCreateRes.stdout).data.noteId;
  assert.ok(anchoredNoteId);

  const dropAnchorRes = await invokeRealCli([
    'note', 'update', anchoredNoteId,
    '--content', 'Overwriting body without preserving anchor link.',
    '--data-dir', dataDir,
    '--json',
  ]);
  assert.notEqual(dropAnchorRes.exitCode, CLI_EXIT_CODES.OK);
  const dropAnchorJson = JSON.parse(dropAnchorRes.stdout);
  assert.equal(dropAnchorJson.ok, false);
  assert.equal(dropAnchorJson.error.code, 'NOTE_ANCHOR_MISSING');

  // 4. Delete note -> verify in trash -> restore -> verify accessible again
  const deleteRes = await invokeRealCli(['note', 'delete', noteId, '--data-dir', dataDir, '--json']);
  assert.equal(deleteRes.exitCode, CLI_EXIT_CODES.OK, `${deleteRes.stdout} ${deleteRes.stderr}`);

  const trashRes = await invokeRealCli(['note', 'trash', '--data-dir', dataDir, '--json']);
  assert.equal(trashRes.exitCode, CLI_EXIT_CODES.OK, `${trashRes.stdout} ${trashRes.stderr}`);
  const trashJson = JSON.parse(trashRes.stdout);
  const trashedItems = trashJson.data.notes || trashJson.data.items || [];
  assert.ok(trashedItems.some((item: any) => (item.id || item.noteId) === noteId), `Expected ${noteId} in trash: ${trashRes.stdout}`);

  const restoreRes = await invokeRealCli(['note', 'restore', noteId, '--data-dir', dataDir, '--json']);
  assert.equal(restoreRes.exitCode, CLI_EXIT_CODES.OK, `${restoreRes.stdout} ${restoreRes.stderr}`);

  const afterRestoreRes = await invokeRealCli(['note', 'get', noteId, '--data-dir', dataDir, '--json']);
  assert.equal(afterRestoreRes.exitCode, CLI_EXIT_CODES.OK);
  assert.equal(JSON.parse(afterRestoreRes.stdout).data.note.id, noteId);
});

test('E2E Scenario 3: attachment preview (attach-translated alias + session save) -> attach-translated --from-preview last -> attachment history', async () => {
  const workDir = createTempDir('sc3-attachment-preview');
  const dataDir = path.join(workDir, 'data');
  const sessionName = 'att-e2e';

  const origPdf = await createSamplePdf(
    path.join(workDir, 'original.pdf'),
    'Original Aero Paper',
    ['English original PDF page content.'],
  );
  const translatedPdf = await createSamplePdf(
    path.join(dataDir, 'inbox', 'translated-zh.pdf'),
    'Translated Aero Paper ZH',
    ['Translated PDF version content for attachment workflow.'],
  );

  const importRes = await invokeRealCli(['paper', 'import', origPdf, '--data-dir', dataDir, '--json']);
  assert.equal(importRes.exitCode, CLI_EXIT_CODES.OK, importRes.stdout);
  const paperId = extractImportedPaperId(JSON.parse(importRes.stdout));

  // 1. Preview using CLI alias `attach-translated` (normalizes to `attach-translation`)
  const previewRes = await invokeRealCli([
    'attachment', 'preview',
    '--paper-id', paperId,
    '--action', 'attach-translated',
    '--source-path', translatedPdf,
    '--language', 'zh-CN',
    '--data-dir', dataDir,
    '--session', sessionName,
    '--json',
  ]);
  assert.equal(previewRes.exitCode, CLI_EXIT_CODES.OK, `${previewRes.stdout} ${previewRes.stderr}`);
  const previewJson = JSON.parse(previewRes.stdout);
  assert.equal(previewJson.ok, true);
  assert.ok(previewJson.data.previewVersion, 'Expected previewVersion in preview response');

  // Verify session auto-recorded `lastPreview`
  const sessRes = await invokeRealCli([
    'session', 'status', '--data-dir', dataDir, '--session', sessionName, '--json',
  ]);
  assert.equal(sessRes.exitCode, CLI_EXIT_CODES.OK);
  const sessJson = JSON.parse(sessRes.stdout);
  assert.ok(sessJson.data.lastPreview, 'Expected lastPreview to be auto-saved in session');
  assert.equal(sessJson.data.lastPreview.kind, 'attachment');
  assert.equal(sessJson.data.lastPreview.previewVersion, previewJson.data.previewVersion);

  // 2. Commit via `--from-preview last` without retyping previewVersion/expectedUpdatedAt/requestId
  const commitRes = await invokeRealCli([
    'attachment', 'attach-translated',
    '--from-preview', 'last',
    '--data-dir', dataDir,
    '--session', sessionName,
    '--json',
  ]);
  assert.equal(commitRes.exitCode, CLI_EXIT_CODES.OK, `${commitRes.stdout} ${commitRes.stderr}`);
  const commitJson = JSON.parse(commitRes.stdout);
  assert.equal(commitJson.ok, true);

  // 3. Verify paper details include the attached zh-CN translated PDF and `attachment history <id>` succeeds
  const detailsRes = await invokeRealCli([
    'paper', 'get', paperId, '--data-dir', dataDir, '--json',
  ]);
  assert.equal(detailsRes.exitCode, CLI_EXIT_CODES.OK, `${detailsRes.stdout} ${detailsRes.stderr}`);
  const detailsJson = JSON.parse(detailsRes.stdout);
  const paperRecord = detailsJson.data.paper || detailsJson.data;
  const attachments = paperRecord.attachments || [];
  assert.ok(
    attachments.some((att: any) => att.kind === 'translated-pdf' && att.language === 'zh-CN'),
    `Expected translated-pdf zh-CN attachment on paper, got: ${detailsRes.stdout}`,
  );

  const historyRes = await invokeRealCli([
    'attachment', 'history', paperId, '--data-dir', dataDir, '--json',
  ]);
  assert.equal(historyRes.exitCode, CLI_EXIT_CODES.OK, `${historyRes.stdout} ${historyRes.stderr}`);
  const historyJson = JSON.parse(historyRes.stdout);
  assert.equal(historyJson.ok, true);
  assert.equal(historyJson.data.available, true);
  assert.equal(historyJson.data.paperId, paperId);
  assert.ok(Array.isArray(historyJson.data.entries));
});

test('E2E Scenario 4: MinerU figure strips base64 by default, exports PNG magic bytes via --out, and returns base64 via --include-base64', async () => {
  const workDir = createTempDir('sc4-mineru-figure');
  const dataDir = path.join(workDir, 'data');

  const pdfPath = await createSamplePdf(
    path.join(workDir, 'figure-paper.pdf'),
    'Figure Verification Paper',
    ['Paper with seeded MinerU figure asset.'],
  );
  const importRes = await invokeRealCli(['paper', 'import', pdfPath, '--data-dir', dataDir, '--json']);
  assert.equal(importRes.exitCode, CLI_EXIT_CODES.OK, importRes.stdout);
  const paperId = extractImportedPaperId(JSON.parse(importRes.stdout));

  // Seed real MinerU cache directory + content_list_v2.json + valid PNG image
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const cachePaths = buildMineruCachePaths(cacheRoot, {
    workspaceId: `native-library:${paperId}`,
    itemKey: paperId,
    title: 'Figure Verification Paper',
    sourceRevision: 0,
  });
  const imgDir = path.join(cachePaths.directory, 'images');
  fs.mkdirSync(imgDir, { recursive: true });
  const seededPngPath = path.join(imgDir, 'fig-1.png');
  fs.writeFileSync(seededPngPath, VALID_PNG_BYTES);

  // Page 0, Block 0 -> `page-1-block-1`
  fs.writeFileSync(
    cachePaths.contentJsonPath,
    JSON.stringify([
      [
        {
          type: 'image',
          content: {
            image_source: { path: 'images/fig-1.png' },
            image_caption: ['Figure 1: Rotor tip vortex visualization'],
          },
        },
      ],
    ]),
    'utf8',
  );

  // 1. Default `pq mineru figure <id> page-1-block-1 --json` omits base64 and returns assetPath
  const defaultRes = await invokeRealCli([
    'mineru', 'figure', paperId, 'page-1-block-1', '--data-dir', dataDir, '--json',
  ]);
  assert.equal(defaultRes.exitCode, CLI_EXIT_CODES.OK, `${defaultRes.stdout} ${defaultRes.stderr}`);
  const defaultJson = JSON.parse(defaultRes.stdout);
  assert.equal(defaultJson.ok, true);
  assert.equal(defaultJson.data.found, true);
  assert.equal(defaultJson.data.imageAvailable, true);
  assert.ok(typeof defaultJson.data.assetPath === 'string' && fs.existsSync(defaultJson.data.assetPath));
  assert.equal(defaultJson.data.base64, undefined, 'base64 must be omitted by default in CLI mode');
  assert.equal(defaultJson.data.base64Omitted, true);

  // 2. `--out <dest.png>` writes real PNG bytes (magic 89 50 4E 47)
  const destPng = path.join(workDir, 'exported', 'fig-out.png');
  const outRes = await invokeRealCli([
    'mineru', 'figure', paperId, 'page-1-block-1', '--out', destPng, '--data-dir', dataDir, '--json',
  ]);
  assert.equal(outRes.exitCode, CLI_EXIT_CODES.OK, `${outRes.stdout} ${outRes.stderr}`);
  const outJson = JSON.parse(outRes.stdout);
  assert.equal(outJson.ok, true);
  assert.equal(outJson.data.exportedPath, path.resolve(destPng));
  assert.equal(outJson.data.base64, undefined);
  assert.equal(fs.existsSync(destPng), true);
  const exportedBytes = fs.readFileSync(destPng);
  assert.deepEqual([...exportedBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'Exported file must start with PNG magic bytes');

  // 3. `--include-base64 --json` returns valid base64 matching PNG bytes
  const b64Res = await invokeRealCli([
    'mineru', 'figure', paperId, 'page-1-block-1', '--include-base64', '--data-dir', dataDir, '--json',
  ]);
  assert.equal(b64Res.exitCode, CLI_EXIT_CODES.OK, `${b64Res.stdout} ${b64Res.stderr}`);
  const b64Json = JSON.parse(b64Res.stdout);
  assert.equal(b64Json.ok, true);
  assert.equal(typeof b64Json.data.base64, 'string');
  assert.equal(b64Json.data.base64Omitted, undefined);
  assert.deepEqual(Buffer.from(b64Json.data.base64, 'base64'), VALID_PNG_BYTES);
});

test('E2E Scenario 5: write guard blocks when .paperquay-desktop-running.json is live (exit 3) and succeeds with --allow-parallel (exit 0)', async () => {
  const workDir = createTempDir('sc5-write-guard');
  const dataDir = path.join(workDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  // Create live desktop run marker with current PID
  writeDesktopRunMarker(dataDir, process.pid);

  try {
    // 1. Without --allow-parallel -> exit code 3 (APP_RUNNING_WRITE_BLOCKED)
    const blockedRes = await invokeRealCli(
      ['note', 'create', '--title', 'Blocked', '--content', 'x', '--data-dir', dataDir, '--json'],
      { useDesktopMarkerOnly: true },
    );
    assert.equal(blockedRes.exitCode, CLI_EXIT_CODES.CONFLICT_OR_LOCK);
    const blockedJson = JSON.parse(blockedRes.stdout);
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.error.code, 'APP_RUNNING_WRITE_BLOCKED');
    assert.equal(blockedJson.error.retryable, true);
    assert.ok(blockedJson.error.hint && blockedJson.error.hint.includes('--allow-parallel'));

    // 2. Retry with --allow-parallel -> exit code 0
    const allowedRes = await invokeRealCli(
      ['note', 'create', '--title', 'Allowed', '--content', 'x', '--allow-parallel', '--data-dir', dataDir, '--json'],
      { useDesktopMarkerOnly: true },
    );
    assert.equal(allowedRes.exitCode, CLI_EXIT_CODES.OK, `${allowedRes.stdout} ${allowedRes.stderr}`);
    const allowedJson = JSON.parse(allowedRes.stdout);
    assert.equal(allowedJson.ok, true);
    assert.ok(allowedJson.data.noteId);
  } finally {
    removeDesktopRunMarker(dataDir, process.pid);
  }
});

test('E2E Scenario 6: backup export --preset daily --password-stdin produces real encrypted secret-free .pqbackup verified via extractBackupPackage', async () => {
  const workDir = createTempDir('sc6-backup-export');
  const dataDir = path.join(workDir, 'data');
  const extractDir = path.join(workDir, 'extracted');
  const password = 'E2E-Backup!Passphrase#2027';
  const sentinelSecret = 'sk-SENTINEL_BACKUP_SECRET_MUST_NOT_EXPORT_12345';

  // Seed config with a secret + a real note so archive contains real data
  const settingsDir = path.join(dataDir, '.settings');
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'paperquay.config.json'),
    JSON.stringify({
      version: 2,
      revision: 1,
      settings: {
        embeddingModel: 'text-embedding-3-small',
        mineruApiToken: sentinelSecret,
      },
      secrets: {
        openaiApiKey: sentinelSecret,
      },
    }),
    'utf8',
  );

  const noteRes = await invokeRealCli([
    'note', 'create', '--title', 'Backup Test Note', '--content', 'Persisted before backup', '--data-dir', dataDir, '--json',
  ]);
  assert.equal(noteRes.exitCode, CLI_EXIT_CODES.OK, noteRes.stdout);

  // Pipe password via stdin
  const stdin = new PassThrough();
  stdin.end(`${password}\n`);

  const backupRes = await invokeRealCli(
    ['backup', 'export', '--preset', 'daily', '--password-stdin', '--data-dir', dataDir, '--json'],
    { stdin },
  );
  assert.equal(backupRes.exitCode, CLI_EXIT_CODES.OK, `${backupRes.stdout} ${backupRes.stderr}`);
  assert.equal(backupRes.stdout.includes(password), false, 'stdout must never leak backup password');
  assert.equal(backupRes.stderr.includes(password), false, 'stderr must never leak backup password');

  const backupJson = JSON.parse(backupRes.stdout);
  assert.equal(backupJson.ok, true);
  const archivePath = backupJson.data.packagePath || backupJson.data.destinationPath || backupJson.data.archivePath;
  assert.ok(typeof archivePath === 'string' && fs.existsSync(archivePath), `Expected real .pqbackup file at ${archivePath}`);
  assert.equal(path.extname(archivePath).toLowerCase(), '.pqbackup');

  // Decrypt and extract with real backupContainer.extractBackupPackage
  fs.mkdirSync(extractDir, { recursive: true });
  const extracted = await extractBackupPackage({
    packagePath: archivePath,
    password,
    destinationDir: extractDir,
  });
  assert.ok(Array.isArray(extracted.extractedFiles) && extracted.extractedFiles.length >= 1);

  // Verify zero secret leakage inside extracted files
  for (const filePath of extracted.extractedFiles) {
    if (filePath.endsWith('.json') || filePath.endsWith('.md') || filePath.endsWith('.txt')) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(content.includes(sentinelSecret), false, `Extracted backup file ${filePath} leaked secret`);
    }
  }
});

test('E2E Scenario 7: D-CLI-1 cross-process async job spawn -> poll job status until completed -> verify job logs', async () => {
  const workDir = createTempDir('sc7-detached-async-job');
  const dataDir = path.join(workDir, 'data');

  // Seed a real PDF paper first
  const pdfPath = await createSamplePdf(
    path.join(workDir, 'async-paper.pdf'),
    'Detached Async Indexing Paper',
    ['Cross-process detached worker indexing verification text for D-CLI-1.'],
  );
  const importRes = await invokeRealCli(['paper', 'import', pdfPath, '--data-dir', dataDir, '--json']);
  assert.equal(importRes.exitCode, CLI_EXIT_CODES.OK, importRes.stdout);

  // 1. Spawn `node bin/paperquay-cli.cjs index run --all --index-mode lexical --async --data-dir <dir> --json`
  // Enable autonomous parallel write on the isolated temp dataDir so host desktop PaperQuay.exe does not interfere.
  const childEnv = { ...process.env, PAPERQUAY_MCP_ALLOW_PARALLEL: '1' };
  const spawnOut = execFileSync(
    process.execPath,
    [CLI_ENTRY, 'index', 'run', '--all', '--index-mode', 'lexical', '--async', '--data-dir', dataDir, '--json'],
    { encoding: 'utf8', timeout: 30_000, env: childEnv },
  );
  const spawnJson = JSON.parse(spawnOut);
  assert.equal(spawnJson.ok, true);
  assert.equal(spawnJson.data.async, true);
  assert.ok(typeof spawnJson.data.jobId === 'string' && spawnJson.data.jobId.length > 0);
  assert.ok(typeof spawnJson.data.pid === 'number' && spawnJson.data.pid > 0);
  const { jobId } = spawnJson.data;

  // 2. Poll `node bin/paperquay-cli.cjs job status <jobId> --data-dir <dir> --json` until terminal
  let finalStatus: any = null;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const statusOut = execFileSync(
      process.execPath,
      [CLI_ENTRY, 'job', 'status', jobId, '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', timeout: 15_000 },
    );
    const statusJson = JSON.parse(statusOut);
    assert.equal(statusJson.ok, true);
    const phase = statusJson.data.phase || statusJson.data.status;
    if (phase === 'completed' || phase === 'failed' || phase === 'cancelled') {
      finalStatus = statusJson.data;
      break;
    }
    await sleep(250);
  }

  assert.ok(finalStatus, `Async job ${jobId} did not reach terminal state before timeout`);
  assert.equal(finalStatus.phase || finalStatus.status, 'completed', `Expected completed job, got: ${JSON.stringify(finalStatus)}`);

  // 3. Verify `pq job logs <jobId> --json` returns logged JSONL events
  const logsOut = execFileSync(
    process.execPath,
    [CLI_ENTRY, 'job', 'logs', jobId, '--data-dir', dataDir, '--json'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  const logsJson = JSON.parse(logsOut);
  assert.equal(logsJson.ok, true);
  assert.equal(logsJson.data.exists, true);
  assert.ok(Array.isArray(logsJson.data.entries) && logsJson.data.entries.length >= 2, `Expected JSONL log entries: ${logsOut}`);
  const logTypes = logsJson.data.entries.map((entry: any) => entry.type);
  assert.ok(logTypes.includes('started') || logTypes.includes('queued'), `Expected started/queued event in logs: ${JSON.stringify(logTypes)}`);
  assert.ok(logTypes.includes('result') || logTypes.includes('completed'), `Expected terminal event in logs: ${JSON.stringify(logTypes)}`);
});

test('E2E Scenario 8: pq repl --json piped multi-line script expands @paper, survives error line, and outputs valid NDJSON per line', async () => {
  const workDir = createTempDir('sc8-repl-piped');
  const dataDir = path.join(workDir, 'data');

  const pdfPath = await createSamplePdf(
    path.join(workDir, 'repl-paper.pdf'),
    'REPL Warm Service Paper',
    ['Warm process REPL session verification content.'],
  );
  const importRes = await invokeRealCli(['paper', 'import', pdfPath, '--data-dir', dataDir, '--json']);
  assert.equal(importRes.exitCode, CLI_EXIT_CODES.OK, importRes.stdout);
  const paperId = extractImportedPaperId(JSON.parse(importRes.stdout));

  const stdin = new PassThrough();
  stdin.end(
    [
      `use paper ${paperId}`,
      'paper get @paper',
      'unknown-group bad-cmd',
      'exit',
      '',
    ].join('\n'),
  );

  const replRes = await invokeRealCli(['repl', '--data-dir', dataDir, '--json'], { stdin });
  assert.equal(replRes.exitCode, CLI_EXIT_CODES.OK, `${replRes.stdout} ${replRes.stderr}`);

  const lines = replRes.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 3, `Expected 3 NDJSON lines (use, paper get, unknown-group), got ${lines.length}: ${replRes.stdout}`);
  const records = lines.map((line) => JSON.parse(line));

  // Line 1: `use paper <id>`
  assert.equal(records[0].ok, true);
  assert.equal(records[0].exitCode, 0);
  assert.equal(records[0].data.activePaperId, paperId);

  // Line 2: `paper get @paper` expanded to imported paper
  assert.equal(records[1].ok, true);
  assert.equal(records[1].exitCode, 0);
  const returnedPaper = records[1].data.paper || records[1].data;
  assert.equal(returnedPaper.id || returnedPaper.paperId, paperId);

  // Line 3: `unknown-group bad-cmd` returned structured error without killing REPL
  assert.equal(records[2].ok, false);
  assert.equal(records[2].exitCode, CLI_EXIT_CODES.INVALID_ARGS);
  assert.equal(records[2].error.code, 'UNKNOWN_GROUP');
});
