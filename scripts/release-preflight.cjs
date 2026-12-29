const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const stableTag = /^(?:app-)?v\d+\.\d+\.\d+$/;
const diagnostics = './tests/support/testDiagnostics.mjs';
/** @type {Array<[string, RegExp, string[]]>} */
const rules = [
  ['graph', /knowledge[-_]?graph|graph[-_]?relation|graphSnapshot|\/graph(?:\/|\.cjs)|electron\/backend\/utils\.cjs/i,
    ['knowledgeGraphCommands.test.mjs', 'graphRelationsConcurrency.test.mjs']],
  ['backup', /backup|restore/i, ['backupImport.test.ts', 'backupPackage.test.ts', 'backupRestorePaths.test.ts', 'backupPdfVersions.test.ts', 'batch6BackendBackupIpcCi.test.ts']],
  ['attachments', /attachment|pdfAsset|pdfNaming|pdfRename|fileLocation/i,
    ['pdfAssetRenameExecutor.test.mjs', 'pdfAttachmentLifecycle.test.mjs', 'pdfAttachmentMultiprocessRecovery.test.mjs', 'pdfRenameReaderSync.test.ts']],
  ['database', /database|migration|schema|sqlite|libraryStore|pdfLocator/i,
    ['libraryDatabaseStore.test.ts', 'pdfLocatorMigration.test.ts', 'graphRelationsConcurrency.test.mjs', 'backupDatabaseSnapshot.test.ts']],
  ['MCP', /mcp/i, []],
  ['skills', /skills/i, ['skillsContract.test.mjs', 'paperquaySkills.test.ts']],
  ['UI', /^src\/(?:ui|app|components|features)\/|\.tsx$|\.css$|reader|layout|uiContrast|uiDesignTokens|windowMinWidth/i,
    ['uiContrast.test.ts', 'uiDesignTokens.test.ts', 'windowMinWidth.test.mjs', 'dialogFocusTrap.test.mjs']],
  ['reader', /reader|src\/features\/pdf\//i, ['readerLayoutStore.test.ts', 'batch0ReaderUiFixes.test.ts']],
  ['graph UI', /src\/features\/graph\//i, ['batch4GraphUi.test.ts']],
  ['settings UI', /src\/app\/settings\//i, ['batch3SettingsPolish.test.ts']],
  ['library UI', /src\/features\/literature\//i, ['batch3LibraryFeatures.test.ts']],
  ['preflight', /release-preflight|releasePreflight|scripts\/Run-Checks\.ps1/, ['releasePreflight.test.ts']],
];
const installer = /installer|afterPack|electron\/build\.cjs|packagingDependencies|scripts\/Build-Local|^package\.json$/i;
const mandatoryCI = /^\.github\/workflows\/|^package-lock\.json$|preload|^electron\/backend\/utils\.cjs$/i;

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

async function publishedTags(publish, request = fetch) {
  const targets = Array.isArray(publish) ? publish : [publish];
  const target = targets.find(item => item?.provider === 'github');
  if (!target || ![target.owner, target.repo].every(part => typeof part === 'string' && /^[\w.-]+$/.test(part) && !/^\.+$/.test(part))) {
    throw new Error('Missing GitHub owner/repo in build.publish');
  }
  const endpoint = 'https://api.github.com/repos/' + target.owner + '/' + target.repo + '/releases';
  const tags = [];
  for (let page = 1; ; page++) {
    const response = await request(endpoint + '?per_page=100&page=' + page,
      { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('GitHub Releases HTTP ' + response.status);
    const releases = await response.json();
    if (!Array.isArray(releases)) throw new Error('Invalid GitHub Releases response');
    tags.push(...releases.filter(r => !r.draft && !r.prerelease && r.published_at && stableTag.test(r.tag_name)));
    if (releases.length < 100) break;
  }
  return tags.sort((a, b) => b.published_at.localeCompare(a.published_at)).map(r => r.tag_name);
}

async function changedPaths(readGit, releases, version) {
  const head = readGit('rev-parse', '--verify', 'HEAD').trim();
  // --no-renames reports a move as a deletion and an addition, including across domains.
  const diff = (...range) => readGit('diff', '--no-renames', '--name-only', '-z', ...range, '--').split('\0').filter(Boolean);
  const paths = new Set([...diff('--cached', head), ...diff(),
    ...readGit('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)]);
  const dirty = paths.size > 0;
  const merged = new Set(readGit('tag', '--merged', head).trim().split(/\r?\n/));
  const atHead = new Set(readGit('tag', '--points-at', head).trim().split(/\r?\n/));
  const candidateTags = [...atHead].filter(tag => stableTag.test(tag));
  if (!dirty && candidateTags.length && !candidateTags.some(tag => tag.replace(/^(?:app-)?v/, '') === version)) {
    throw new Error('Clean HEAD release tags ' + candidateTags.join(', ') + ' disagree with package.json v' + version);
  }
  let tags;
  try {
    tags = await releases();
  } catch (error) {
    return { head, dirty, paths, fallback: 'Published release lookup failed: ' + error.message };
  }
  const base = tags.find(tag => stableTag.test(tag) && merged.has(tag) && (dirty || !atHead.has(tag)));
  if (!base) return { head, dirty, paths, fallback: 'No reachable previous published release in local tags' };
  for (const file of diff('refs/tags/' + base, head)) paths.add(file);
  return { head, dirty, paths, base };
}

function notesBody(text) {
  return text.trim().split(/\r?\n/).slice(1).join(' ').replace(/\s+/g, ' ').trim();
}

function checkReleaseFiles(pkg, lock, notes, priorNotes = '') {
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
    throw new Error('package-lock.json version fields must both match package.json');
  }
  const [heading, ...body] = notes.replaceAll('{{VERSION}}', pkg.version).trim().split(/\r?\n/);
  if (heading !== '# PaperQuay v' + pkg.version || !body.some(line => line.trim() && !line.startsWith('#'))) {
    throw new Error('.github/release-notes.md must have the candidate version heading and release content');
  }
  if (priorNotes && notesBody(priorNotes) === notesBody(notes)) {
    throw new Error('.github/release-notes.md body is unchanged from the previous release');
  }
}

function planChecks(change, quickScript, fileExists = existsSync) {
  const [prefix, ...quick] = quickScript.split(' --test ');
  if (prefix !== 'node --import ' + diagnostics || quick.length !== 1) throw new Error('Unsupported test:quick command');
  const covered = new Set(quick[0].trim().split(/\s+/));
  if (![...covered].every(file => /^tests\/[\w.-]+\.test\.(?:ts|mjs)$/.test(file))) throw new Error('Expected explicit test:quick files');
  const domains = new Set();
  const tests = new Set();
  const reasons = [];
  for (const [domain, pattern, files] of rules) {
    if (change.fallback || [...change.paths].some(file => pattern.test(file))) {
      domains.add(domain);
      for (const file of files) if (!covered.has('tests/' + file)) tests.add('tests/' + file);
    }
  }
  const deferred = [];
  const electronTest = /^tests\/(?:axeAudit|mineruReaderLayout|lifecycleCdpSmoke)\.test\.mjs$/;
  function addExistingTest(file) {
    if (covered.has(file) || !fileExists(file)) return;
    if (electronTest.test(file)) deferred.push(file);
    else tests.add(file);
  }
  for (const file of change.paths) {
    if (/^tests\/.*\.test\.(?:ts|mjs|js|cjs)$/.test(file)) {
      addExistingTest(file);
    } else if (/^src\/.*\.(?:ts|tsx)$/.test(file)) {
      const component = path.posix.parse(file).name;
      for (const extension of ['ts', 'mjs']) addExistingTest('tests/' + component + '.test.' + extension);
    }
    if (installer.test(file) || mandatoryCI.test(file) || !rules.some(([, pattern]) => pattern.test(file))) reasons.push(file);
  }
  const pending = ['Full Build on the final candidate SHA or full Release verification fallback',
    'Actual Windows installer: afterPack, install, start, applicable prior-version upgrade and installed-app acceptance'];
  if (change.fallback || [...change.paths].some(file => installer.test(file))) pending.push('Installer/build configuration changed or unknown: verify install and upgrade with the candidate artifact');
  if (domains.has('backup')) pending.push('Export/import PDF and MinerU cache together; reopen restored files in the installed app');
  if (domains.has('UI')) pending.push('Built isolated Electron: axe, MinerU layout and desktop journey');
  if (deferred.length) pending.push('Run changed Electron tests with prerequisites and an isolated profile: ' + deferred.join(', '));
  if (change.fallback) pending.push('Review release notes against the previous published body; base unavailable');
  if (reasons.length) pending.push('Full CI required by changed paths: ' + reasons.join(', '));
  const commands = [['npm', 'run', 'version:check'], ['npm', 'run', 'test:quick']];
  if (tests.size) commands.push(['node', '--import', diagnostics, '--test', ...tests]);
  if (domains.has('MCP')) commands.push(['npm', 'run', 'mcp:bundle'], ['node', 'scripts/mcp-doctor.cjs', '--ci']);
  if (domains.has('skills')) commands.push(['npm', 'run', 'skills:check']);
  return { domains: [...domains], commands, pending };
}

function execute([program, ...args]) {
  if (program === 'npm' && process.platform === 'win32') {
    // Only fixed, internal npm script names reach cmd.exe.
    execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { stdio: 'inherit' });
  } else {
    execFileSync(program === 'node' ? process.execPath : program, args, { stdio: 'inherit' });
  }
}

function runPlan(plan, listOnly, run = execute, log = console.log) {
  log('Selected domains: ' + (plan.domains.join(', ') || 'no mapped domain'));
  for (const item of plan.pending) log('PENDING: ' + item);
  for (const command of plan.commands) log('SELECTED: ' + command.join(' '));
  if (listOnly) return;
  for (const command of plan.commands) {
    run(command);
    log('PASS: ' + command.join(' '));
  }
  log('Local release preflight passed.');
}

async function main() {
  try {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const change = await changedPaths(git, () => publishedTags(pkg.build?.publish), pkg.version);
    let priorNotes = '';
    if (change.base && change.base.replace(/^(?:app-)?v/, '') !== pkg.version) {
      const file = '.github/release-notes.md';
      const ref = 'refs/tags/' + change.base;
      if (git('ls-tree', '--name-only', ref, '--', file).trim()) priorNotes = git('show', ref + ':' + file);
      if (!priorNotes) console.log('PENDING: Previous release has no notes template; review the candidate body');
    }
    checkReleaseFiles(pkg, JSON.parse(readFileSync('package-lock.json', 'utf8')), readFileSync('.github/release-notes.md', 'utf8'), priorNotes);
    console.log('Candidate ' + change.head + (change.dirty ? ' + working changes' : ' (clean)'));
    console.log(change.base ? 'Published base: ' + change.base : 'Selecting all domains: ' + change.fallback);
    runPlan(planChecks(change, pkg.scripts['test:quick']), process.argv.includes('--list-only'));
  } catch (error) {
    console.error('Preflight failed: ' + error.message);
    process.exitCode = 1;
  }
}

if (require.main === module) void main();

module.exports = { publishedTags, changedPaths, checkReleaseFiles, planChecks, runPlan };
