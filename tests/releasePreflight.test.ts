import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { changedPaths, checkReleaseFiles, planChecks, publishedTags, runPlan } from '../scripts/release-preflight.cjs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const quick = pkg.scripts['test:quick'];
const head = 'a'.repeat(40);
const diff = 'diff --no-renames --name-only -z';

function mockGit(outputs: Record<string, string>) {
  return (...args: string[]) => {
    const command = args.join(' ');
    assert.ok(Object.hasOwn(outputs, command), 'unexpected git ' + command);
    return outputs[command];
  };
}

function history(overrides = {}) {
  return mockGit({
    'rev-parse --verify HEAD': head,
    ['tag --merged ' + head]: 'v2.0.1\nv2.0.0\napp-v1.9.0\n',
    ['tag --points-at ' + head]: 'v2.0.1\n',
    [diff + ' --cached ' + head + ' --']: '',
    [diff + ' --']: '',
    'ls-files --others --exclude-standard -z': '',
    ...overrides,
  });
}

test('published release lookup paginates and ignores draft, prerelease, missing publication and non-stable tags', async () => {
  const record = { tag_name: 'app-v1.9.0', published_at: '2026-01-01', draft: false, prerelease: false };
  const pages = [Array(100).fill({ ...record, draft: true }), [record,
    { ...record, tag_name: 'v2.0.0', published_at: '2026-01-02' },
    { ...record, tag_name: 'v2.0.1', prerelease: true }, { ...record, published_at: null },
    { ...record, tag_name: 'v2.0.2-rc1' }]];
  let calls = 0;
  const tags = await publishedTags([{ provider: 'github', owner: 'example-fork', repo: 'renamed' }], async url => {
    assert.ok(url.startsWith('https://api.github.com/repos/example-fork/renamed/releases?'));
    assert.ok(url.endsWith('page=' + (calls + 1)));
    return { ok: true, json: async () => pages[calls++] };
  });
  assert.deepEqual(tags, ['v2.0.0', 'app-v1.9.0']);
});
test('unreleased candidate tags and unrelated releases cannot hide committed or local changes, including both sides of moves', async () => {
  const result = await changedPaths(history({
    [diff + ' refs/tags/app-v1.9.0 ' + head + ' --']: 'electron/backend/backupImport.cjs\0skills/name with space/SKILL.md\0',
    [diff + ' --cached ' + head + ' --']: 'electron/mcp/domains/graph.cjs\0',
    [diff + ' --']: 'src/features/reader/Reader.tsx\0',
    'ls-files --others --exclude-standard -z': 'unexpected/换行\n文件\0',
  }), async () => ['v3.0.0', 'app-v1.9.0'], '2.0.1');
  assert.equal(result.base, 'app-v1.9.0');
  assert.equal(result.dirty, true);
  assert.equal(result.paths.size, 5);
  const plan = planChecks(result, quick);
  for (const name of ['MCP', 'skills', 'graph', 'reader', 'UI', 'backup']) assert.ok(plan.domains.includes(name), name);
  assert.ok(plan.pending.join('\n').includes('unexpected/换行\n文件'));
});

test('clean release at HEAD compares with predecessor; dirty follow-up to a published HEAD uses that release', async () => {
  const tags = async () => ['v2.0.1', 'v2.0.0'];
  await assert.rejects(changedPaths(history(), tags, '1.0.0'), /disagree with package.json/);
  const clean = await changedPaths(history({ [diff + ' refs/tags/v2.0.0 ' + head + ' --']: 'a\0' }), tags, '2.0.1');
  assert.equal(clean.base, 'v2.0.0');
  const dirty = await changedPaths(history({
    [diff + ' refs/tags/v2.0.1 ' + head + ' --']: '',
    [diff + ' --']: 'b\0',
  }), tags, '2.0.1');
  assert.equal(dirty.base, 'v2.0.1');
  assert.deepEqual([...dirty.paths], ['b']);
});

test('missing reachable release or offline lookup selects all domains; git errors propagate', async () => {
  for (const releases of [async () => [], async () => { throw Error('offline'); }]) {
    const change = await changedPaths(history(), releases, '2.0.1');
    assert.ok(change.fallback);
    const plan = planChecks(change, quick);
    for (const domain of ['graph', 'backup', 'attachments', 'database', 'MCP', 'skills', 'reader', 'UI']) {
      assert.ok(plan.domains.includes(domain), domain);
    }
  }
  await assert.rejects(changedPaths(history(), async () => ['app-v1.9.0'], '2.0.1'), /unexpected git diff/);
});

test('combined domain commands cover regression files once, retain strict doctor, deferred desktop and installer gates', () => {
  const paths = ['electron/backend/utils.cjs', 'electron/backend/pdfAssetRenameExecutor.cjs',
    'electron/backend/libraryDatabaseStore.cjs', 'src/app/settings/BackupTransferSection.tsx',
    'electron/mcp/domains/graphRelations.cjs', 'src/features/reader/Reader.tsx', 'skills/test/SKILL.md',
    'installer.nsh', 'electron/preload.cjs', 'package-lock.json', '.github/workflows/build.yml', 'new/unknown'];
  const plan = planChecks({ paths: new Set(paths) }, quick);
  const commands: string[][] = [];
  runPlan(plan, false, cmd => commands.push(cmd), () => {});
  assert.deepEqual(commands.slice(0, 2), [['npm', 'run', 'version:check'], ['npm', 'run', 'test:quick']]);
  assert.deepEqual(commands.slice(3), [['npm', 'run', 'mcp:bundle'], ['node', 'scripts/mcp-doctor.cjs', '--ci'], ['npm', 'run', 'skills:check']]);
  const files = [...quick.split(' --test ')[1].split(' '), ...commands[2].slice(4)];
  assert.equal(new Set(files).size, files.length);
  for (const file of files) assert.ok(existsSync(file), file);
  for (const file of ['knowledgeGraphCommands.test.mjs', 'graphRelationsConcurrency.test.mjs', 'backupRestorePaths.test.ts',
    'backupPackage.test.ts', 'batch6BackendBackupIpcCi.test.ts', 'backupImport.test.ts', 'pdfAssetRenameExecutor.test.mjs', 'pdfRenameReaderSync.test.ts',
    'libraryDatabaseStore.test.ts', 'pdfLocatorMigration.test.ts', 'skillsContract.test.mjs', 'paperquaySkills.test.ts',
    'uiContrast.test.ts', 'uiDesignTokens.test.ts', 'windowMinWidth.test.mjs', 'readerLayoutStore.test.ts', 'batch3SettingsPolish.test.ts']) {
    assert.ok(files.includes('tests/' + file), file);
  }
  const pending = plan.pending.join('\n');
  for (const item of ['utils.cjs', ...paths.slice(-5), 'PDF and MinerU', 'axe', 'upgrade', 'final candidate SHA']) assert.ok(pending.includes(item), item);
  assert.throws(() => planChecks({ paths: [] }, 'node --test tests/*'), /Unsupported/);
});

test('changed test files from every domain are included once, with deleted paths and built Electron tests handled explicitly', () => {
  const paths = new Set(['tests/brandNew.test.ts', 'tests/future/name with space.test.mjs',
    'tests/gone.test.ts', 'tests/backupImport.test.ts', 'tests/backupPackage.test.ts', 'tests/readerLayoutStore.test.ts',
    'tests/axeAudit.test.mjs', 'tests/lifecycleCdpSmoke.test.mjs', 'tests/mineruReaderLayout.test.mjs']);
  const plan = planChecks({ paths }, quick, file => file !== 'tests/gone.test.ts');
  const selected = plan.commands.find(command => command.includes('--test')).slice(4);
  for (const name of ['tests/brandNew.test.ts', 'tests/future/name with space.test.mjs', 'tests/backupPackage.test.ts', 'tests/readerLayoutStore.test.ts']) {
    assert.equal(selected.filter(file => file === name).length, 1, name);
  }
  assert.ok(!selected.includes('tests/backupImport.test.ts'));
  assert.ok(!selected.includes('tests/gone.test.ts'));
  const component = planChecks({ paths: ['src/features/reader/readerPdfViewState.ts'] }, quick);
  assert.ok(component.commands.flat().includes('tests/readerPdfViewState.test.ts'));
  for (const file of [...paths].slice(-3)) {
    assert.ok(!selected.includes(file));
    assert.ok(plan.pending.some(line => line.includes(file)));
  }
});

test('preview executes nothing; a failed selected command stops execution and never reports a pass', () => {
  const plan = planChecks({ paths: new Set(['skills/demo/SKILL.md']) }, quick);
  runPlan(plan, true, () => assert.fail('preview ran a command'), () => {});
  const logs: string[] = [];
  let calls = 0;
  assert.throws(() => runPlan(plan, false, () => { if (++calls === 2) throw Error('quick failed'); }, line => logs.push(line)), /quick failed/);
  assert.equal(calls, 2);
  assert.deepEqual(logs.filter(line => line.startsWith('PASS')), ['PASS: npm run version:check']);
});

test('release notes and both lock versions must describe the candidate', () => {
  const pkg = { version: '1.2.3' };
  const lock = { version: pkg.version, packages: { '': pkg } };
  checkReleaseFiles(pkg, lock, '# PaperQuay v{{VERSION}}\r\n\r\n- Release content');
  assert.throws(() => checkReleaseFiles(pkg, lock, '# PaperQuay v{{VERSION}}\n\nOld release  content\r\n',
    '# PaperQuay v1.2.2\nOld release content'), /unchanged/);
  checkReleaseFiles(pkg, lock, '# PaperQuay v1.2.3\nNew content', '# PaperQuay v1.2.2\nOld content');
  for (const notes of ['', '# PaperQuay v1.2.2\n- text', '# PaperQuay v{{VERSION}}\n## 中文']) {
    assert.throws(() => checkReleaseFiles(pkg, lock, notes), /release-notes/);
  }
  for (const invalid of [{ ...lock, version: '0' }, { version: pkg.version }]) {
    assert.throws(() => checkReleaseFiles(pkg, invalid, 'unused'), /package-lock/);
  }
});

test('Windows wrapper dispatches isolated preflight and keeps the no-argument full gate sequence', {
  skip: process.platform !== 'win32',
}, () => {
  assert.match(pkg.scripts['release:preflight'], /-File scripts\/Run-Checks\.ps1 -Preflight$/);
  const parent = path.resolve('.tmp-work');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(path.join(parent, 'gates-preflight-contract-'));
  try {
    mkdirSync(path.join(dir, 'scripts'));
    copyFileSync('scripts/Run-Checks.ps1', path.join(dir, 'scripts', 'Run-Checks.ps1'));
    const run = (args: string, failCommand = '', initialPerf = 'caller-value') => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', [
      "$ErrorActionPreference='Stop'",
      "$env:PAPERQUAY_PERF = $env:REVIEW_INITIAL_PERF",
      "$callerCache = $env:PSModuleAnalysisCachePath",
      "$callerData = $env:LOCALAPPDATA",
      'function Record($name,$arguments) {',
      "$strict = \"$name $arguments\" -eq 'node --test tests/graphSimilarityScale.test.mjs'",
      "$expectedPerf = if ($strict) {'1'} else {$env:REVIEW_INITIAL_PERF}",
      "if ($env:PAPERQUAY_PERF -cne $expectedPerf) {throw 'unexpected PERF scope'}",
      "if ($env:PSModuleAnalysisCachePath -ne [IO.Path]::Combine($env:LOCALAPPDATA, 'ModuleAnalysisCache')) {throw 'cache isolation'}",
      "if ($env:APPDATA -notlike \"$PWD\\.tmp-work\\*\" -or $env:LOCALAPPDATA -ne $env:APPDATA -or $env:TEMP -ne $env:APPDATA -or $env:TMP -ne $env:APPDATA -or $env:PYTHONNOUSERSITE -ne '1') {throw 'isolation'}",
      'Write-Output "$name $arguments"; $global:LASTEXITCODE = if ("$name $arguments" -eq $env:REVIEW_FAIL_COMMAND) {73} else {0} }',
      "function npm { Record 'npm' $args }; function node { Record 'node' $args }; function git { Record 'git' $args }",
      'try { & ./scripts/Run-Checks.ps1 ' + args + ' } catch {',
      "if (!$env:REVIEW_FAIL_COMMAND -or $_.Exception.Message -notlike '*failed with exit code 73') {throw}",
      "Write-Output 'injected failure observed' } finally {",
      "if ($env:PAPERQUAY_PERF -cne $env:REVIEW_INITIAL_PERF -or $env:PSModuleAnalysisCachePath -cne $callerCache -or $env:LOCALAPPDATA -cne $callerData) {throw 'caller environment leaked'} }",
    ].join('\n')], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, PSModuleAnalysisCachePath: path.join(dir, 'caller-cache'),
        REVIEW_FAIL_COMMAND: failCommand, REVIEW_INITIAL_PERF: initialPerf || undefined },
    }).trim().split(/\r?\n/);
    assert.deepEqual(run('-Preflight -ListOnly'), ['node scripts/release-preflight.cjs --list-only']);
    assert.deepEqual(run('-Preflight'), ['node scripts/release-preflight.cjs']);
    assert.deepEqual(run(''), ['npm audit --omit=dev --audit-level=high', 'npm run lint', 'npm run build', 'npm run mcp:bundle',
      'node scripts/mcp-doctor.cjs --ci', 'npm run version:check', 'npm test', 'node --test tests/graphSimilarityScale.test.mjs', 'node --test tests/axeAudit.test.mjs',
      'node --test tests/mineruReaderLayout.test.mjs', 'npm run verify:desktop', 'node electron/build.cjs --win --x64 --publish never --dir',
      'git diff --check', 'All checks passed.']);
    const strictCommand = 'node --test tests/graphSimilarityScale.test.mjs';
    assert.deepEqual(run('', strictCommand, '').slice(-2), [strictCommand, 'injected failure observed']);
    const preflightCommand = 'node scripts/release-preflight.cjs';
    assert.deepEqual(run('-Preflight', preflightCommand), [preflightCommand, 'injected failure observed']);
    assert.equal(existsSync(path.join(dir, 'Microsoft')), false);
    assert.deepEqual(readdirSync(path.join(dir, '.tmp-work')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
