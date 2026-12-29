import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';
import preflight from '../scripts/release-preflight.cjs';
import gate from '../scripts/release-build-gate.cjs';

const build = yaml.load(fs.readFileSync(new URL('../.github/workflows/build.yml', import.meta.url), 'utf8'));
const release = yaml.load(fs.readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const sha = 'a'.repeat(40);
const repository = 'owner/project';
const workflowId = 42;
const run = {
  id: 100, run_attempt: 2, repository: { full_name: repository }, head_repository: { full_name: repository },
  path: '.github/workflows/build.yml', workflow_id: workflowId, head_sha: sha, event: 'push', head_branch: 'main',
  status: 'completed', conclusion: 'success', html_url: 'https://github.com/owner/project/actions/runs/100',
};
const job = {
  run_id: 100, run_attempt: 2, head_sha: sha, name: 'Build and test', status: 'completed', conclusion: 'success',
  html_url: run.html_url + '/job/200',
  steps: build.jobs.build.steps.filter(s => !s.if).map((s, i) => ({
    name: s.name, number: i + 1, status: 'completed', conclusion: 'success',
  })),
};
function select(overrides) {
  return gate.selectBuild({ sha, repository, workflowId, runs: [run], jobs: [job], ...overrides });
}

test('every unconditional Build step has to succeed in the same completed job and attempt', () => {
  assert.equal(select().mode, 'reuse');
  for (const step of job.steps) {
    const other = job.steps.filter(s => s !== step);
    for (const steps of [other, [...other, { ...step, conclusion: 'skipped' }], [...other, step, step]]) {
      assert.equal(select({ jobs: [{ ...job, steps }] }).mode, 'full', step.name);
    }
  }
  for (const change of [{ run_attempt: 1 }, { run_id: 99 }, { head_sha: 'b'.repeat(40) }, { conclusion: 'skipped' }]) {
    assert.equal(select({ jobs: [{ ...job, ...change }] }).mode, 'full');
  }
  assert.equal(select({ jobs: [{ ...job, conclusion: 'failure' }] }).mode, 'block');
  for (const conclusion of ['timed_out', 'startup_failure']) {
    assert.equal(select({ runs: [{ ...run, conclusion }] }).mode, 'block');
  }
  assert.equal(select({ jobs: [{ ...job, steps: [{ ...job.steps[0], conclusion: 'failure' }] }] }).mode, 'block');
  assert.throws(() => select({ sha: 'abc123' }), /full commit SHA/);
});

test('trusted Build and full Release verification enable the actual desktop and accessibility checks', () => {
  for (const steps of [build.jobs.build.steps, release.jobs.verify.steps]) {
    const axe = steps.find(step => step.name === 'Headless UI and axe accessibility smoke');
    assert.equal(axe.run, 'node --test tests/axeAudit.test.mjs');
    assert.equal(axe.env.PAPERQUAY_AXE, '1');
    const layout = steps.find(step => step.name === 'MinerU reader layout');
    assert.equal(layout.run, 'node --test tests/mineruReaderLayout.test.mjs');
    assert.equal(layout.env.PAPERQUAY_READER_LAYOUT, '1');
    assert.equal(steps.find(step => step.name === 'Offline desktop journeys').run, 'npm run verify:desktop');
    assert.equal(steps.find(step => step.name === 'Run tests').run, 'npm test');
    assert.equal(steps.find(step => step.name === 'Verify MCP runtime (CI doctor)').run, 'node scripts/mcp-doctor.cjs --ci');
  }
});

test('only this workflow, repository, push, branch and full commit qualify', () => {
  for (const change of [{ repository: { full_name: 'fork/project' } }, { head_repository: { full_name: 'fork/project' } },
    { workflow_id: 99 }, { path: '.github/workflows/quick.yml' }, { event: 'pull_request' },
    { event: 'workflow_dispatch' }, { head_branch: 'master' }, { head_sha: 'b'.repeat(40) }]) {
    assert.equal(select({ runs: [{ ...run, ...change }] }).mode, 'full');
  }
});

test('latest applicable run and attempt take precedence over older successes', () => {
  for (const newer of [{ id: 101, run_attempt: 1 }, { run_attempt: 3 }]) {
    for (const conclusion of ['cancelled', 'stale', 'neutral', 'skipped']) {
      assert.equal(select({ runs: [{ ...run, ...newer, conclusion }, run] }).mode, 'full');
    }
    assert.equal(select({ runs: [run, { ...run, ...newer, status: 'queued', conclusion: null }] }).mode, 'wait');
  }
  const result = select({ runs: [{ ...run, conclusion: 'failure' }], jobs: [{ ...job, steps: [
    { name: 'Later', conclusion: 'failure', number: 11 }, { name: 'First', conclusion: 'failure', number: 3 },
  ] }] });
  assert.equal(result.mode, 'block');
  assert.match(result.reason, /First/);
  assert.equal(result.failureUrl, job.html_url + '#step:3:1');
});

test('poll with a virtual clock through missing, running, timeout, completion and force', async () => {
  async function poll(results, force = false) {
    let ms = 0;
    let index = 0;
    const decision = await gate.pollBuild({
      force, now: () => ms, sleep: async delay => { ms += delay; },
      query: async () => results[Math.min(index++, results.length - 1)],
    });
    return [decision.mode, ms];
  }
  const missing = select({ runs: [] });
  const waiting = select({ runs: [{ ...run, status: 'in_progress' }] });
  assert.deepEqual(await poll([missing]), ['full', 60000]);
  assert.deepEqual(await poll([waiting]), ['full', 25 * 60000]);
  assert.deepEqual(await poll([missing, waiting, select()]), ['reuse', 30000]);
  assert.deepEqual(await poll([select()], true), ['full', 0]);
  assert.deepEqual(await poll([select({ runs: [{ ...run, conclusion: 'failure' }] })], true), ['block', 0]);
});

test('Actions adapter queries the named workflow and exact attempt, handles outages and superseded results', async () => {
  async function simulate({ conclusion = 'success', failAt = '', supersede = false } = {}) {
    let lists = 0;
    const context = { repo: { owner: 'owner', repo: 'project' } };
    const actions = {
      async getWorkflow(params) {
        assert.equal(params.workflow_id, 'build.yml');
        if (failAt === 'workflow') throw Error('offline');
        return { data: { id: workflowId } };
      },
      listWorkflowRuns() {}, listJobsForWorkflowRunAttempt() {},
    };
    const github = {
      rest: { actions },
      async paginate(method, params) {
        if (method === actions.listWorkflowRuns) {
          assert.equal(params.workflow_id, workflowId);
          assert.equal(params.head_sha, sha);
          assert.equal(params.event, 'push');
          assert.equal(params.branch, 'main');
          if (failAt === 'runs') throw Error('offline');
          return [{ ...run, conclusion: ++lists === 2 && supersede ? 'cancelled' : conclusion }];
        }
        assert.equal(method, actions.listJobsForWorkflowRunAttempt);
        assert.equal(params.run_id, run.id);
        assert.equal(params.attempt_number, run.run_attempt);
        if (failAt === 'jobs') throw Error('offline');
        return [job];
      },
    };
    return gate.checkBuild({ github, context, sha });
  }
  assert.equal((await simulate()).mode, 'reuse');
  for (const failAt of ['workflow', 'runs', 'jobs']) assert.equal((await simulate({ failAt })).mode, 'full');
  assert.equal((await simulate({ failAt: 'jobs', conclusion: 'failure' })).mode, 'block');
  assert.equal((await simulate({ supersede: true })).mode, 'full');
});

test('manual, lightweight and peeled annotated tags must target the checked out commit', () => {
  const object = 'b'.repeat(40);
  const tag = 'refs/tags/v1.2.3';
  function resolve(ref, refs, head = sha) {
    return gate.resolveTarget({ ref, eventSha: object, version: '1.2.3',
      git(command, ...args) {
        if (command === 'ls-remote') return refs;
        if (command === 'check-ref-format') return '';
        return args.includes('HEAD^{commit}') ? head : sha;
      },
    });
  }
  for (const ref of [tag, 'refs/heads/main']) {
    assert.equal(resolve(ref, sha + '\t' + tag), sha);
    assert.equal(resolve(ref, object + '\t' + tag + '\n' + sha + '\t' + tag + '^{}'), sha);
    assert.throws(() => resolve(ref, object + '\t' + tag), /Remote tag/);
  }
  assert.equal(resolve('refs/heads/main', ''), sha);
  assert.throws(() => resolve(tag, ''), /Remote tag/);
  assert.throws(() => resolve('refs/tags/v2.0.0', ''), /version mismatch/);
  assert.throws(() => resolve(tag, '', object), /Checkout/);
});

test('a newer completed attempt appearing during job lookup uses its own jobs and failure link', async () => {
  const actions = { getWorkflow: async () => ({ data: { id: workflowId } }), listWorkflowRuns() {}, listJobsForWorkflowRunAttempt() {} };
  for (const conclusion of ['success', 'failure']) {
    let lists = 0;
    const attempts = [];
    const github = { rest: { actions }, paginate: async (method, params) => {
      if (method === actions.listWorkflowRuns) return [++lists === 1 ? run : { ...run, run_attempt: 3, conclusion }];
      attempts.push(params.attempt_number);
      const failed = [{ ...job.steps[0], number: 4, conclusion }];
      return [{ ...job, run_attempt: params.attempt_number, steps: conclusion === 'success' ? job.steps : failed }];
    } };
    const result = await gate.checkBuild({ github, context: { repo: { owner: 'owner', repo: 'project' } }, sha });
    assert.deepEqual(attempts, [2, 3]);
    assert.equal(result.mode, conclusion === 'success' ? 'reuse' : 'block');
    if (conclusion === 'failure') assert.equal(result.failureUrl, job.html_url + '#step:4:1');
  }
});

test('an installer must exist before upgrade or upload, including manual releases without upgrade', async () => {
  const steps = release.jobs['build-electron'].steps;
  const installer = steps.find(s => s.id === 'installer');
  assert.ok(installer);
  assert.equal(installer.if, undefined);
  assert.ok(steps.indexOf(installer) > steps.findIndex(s => s.id === 'package'));
  assert.ok(steps.indexOf(installer) < steps.findIndex(s => s.id === 'upgrade'));
  const summary = steps.find(s => s.name === 'Summarize candidate installer acceptance');
  assert.equal(summary.env.INSTALLER, '${{ steps.installer.outputs.filename }}');
  const execute = new Function('core', 'require', 'return (async () => {' + installer.with.script + '})()');
  for (const size of [undefined, 0, 137]) {
    const outputs = [];
    const runCheck = () => execute({ setOutput: (...args) => outputs.push(args) }, id => {
      if (id === './package.json') return { version: '1.2.3' };
      return { statSync(path) {
        assert.equal(path, 'release/PaperQuay-1.2.3-win-x64.exe');
        return size === undefined ? undefined : { size, isFile: () => true };
      } };
    });
    if (size) await runCheck();
    else await assert.rejects(runCheck, /installer/i);
    assert.deepEqual(outputs, size ? [['filename', 'PaperQuay-1.2.3-win-x64.exe']] : []);
  }
});

test('installer summary uses the real packaging outcome and distinguishes inapplicable upgrades', () => {
  const steps = release.jobs['build-electron'].steps;
  const upgrade = steps.find(s => s.id === 'upgrade');
  const summary = steps.find(s => s.name === 'Summarize candidate installer acceptance');
  assert.equal(summary.if, 'always()');
  assert.match(summary.env.PACKAGE_OUTCOME, /steps\.package\.outcome/);
  assert.match(summary.env.UPGRADE_OUTCOME, /steps\.upgrade\.outcome/);
  assert.match(summary.env.UPGRADE_STATUS, /steps\.upgrade\.outputs\.status/);
  const source = steps.find(s => s.id === 'upgrade_source');
  assert.equal(source.if, "${{ github.event_name == 'push' || inputs.upgrade_from != '' }}");
  assert.equal(upgrade.if, "steps.upgrade_source.outputs.tag != ''");
  assert.match(upgrade.run, /Get-FileHash.*INSTALLER_DIGEST/);
  assert.match(summary.with.script, /Failed to select an earlier installer/);
  assert.match(summary.with.script, /manual dispatch without upgrade_from/);
  assert.ok(upgrade.run.indexOf('status=Passed') > upgrade.run.indexOf('Install-AndCheck $newInstaller.Path'));
  assert.match(summary.with.script, /'Installed app startup', 'PDF import', 'Notes', 'Settings'/);
  assert.match(summary.with.script, /Not tested on installed executable/);
});

test('the Release selector publishes the checked commit and blocks a failed Build even on forced dispatch', async () => {
  const selector = release.jobs['select-build'];
  for (const name of ['sha', 'mode', 'build_id', 'build_attempt', 'reason']) {
    assert.equal(selector.outputs[name], '${{ steps.gate.outputs.' + name + ' }}');
  }
  const step = selector.steps.find(s => s.id === 'gate');
  const execute = new Function('github', 'context', 'core', 'require', 'return (async () => {' + step.with.script + '})()');
  for (const [eventName, input, conclusion, mode, reason] of [
    ['push', 'true', 'success', 'reuse', 'All required steps passed'],
    ['workflow_dispatch', 'true', 'success', 'full', 'Forced full verification'],
    ['workflow_dispatch', 'true', 'failure', 'block', 'Failed: Run tests'],
    ['push', '', 'cancelled', 'full', 'Build conclusion: cancelled'],
  ]) {
    const outputs = {};
    const failures = [];
    const links = [];
    const tables = [];
    const summary = {
      addHeading() { return this; }, addTable(rows) { tables.push(rows); return this; }, addEOL() { return this; },
      addLink(label, href) { links.push(href); return this; }, async write() {},
    };
    const core = { summary, setFailed: message => failures.push(message), setOutput: (k, v) => { outputs[k] = v; } };
    const context = { ref: 'refs/tags/v1.0.0', sha, eventName, repo: { owner: 'owner', repo: 'project' },
      payload: { inputs: { force_full_verify: input } } };
    const actions = { getWorkflow: async () => ({ data: { id: workflowId } }), listWorkflowRuns() {}, listJobsForWorkflowRunAttempt() {} };
    const steps = [{ name: 'Run tests', conclusion: 'failure', number: 13 }];
    const github = { rest: { actions }, paginate: async method => method === actions.listWorkflowRuns
      ? [{ ...run, conclusion }] : [conclusion === 'failure' ? { ...job, steps } : job] };
    await execute(github, context, core, id => {
      if (id === './package.json') return { version: '1.0.0' };
      assert.equal(id, './scripts/release-build-gate.cjs');
      return { ...gate, resolveTarget: ({ eventSha }) => eventSha };
    });
    assert.equal(tables[0][1][2], reason);
    assert.deepEqual(outputs, { sha, mode, reason, build_id: String(run.id), build_attempt: String(run.run_attempt) });
    assert.ok(links.includes(run.html_url));
    if (mode === 'block') {
      assert.match(failures[0], /Run tests/);
      assert.ok(links.includes(job.html_url + '#step:13:1'));
    } else assert.deepEqual(failures, []);
  }
});

test('verify checks candidate notes against the earlier stable template on both verification paths', async () => {
  const step = release.jobs.verify.steps.find(s => s.name === 'Verify candidate release notes');
  assert.equal(step.if, undefined);
  const execute = new Function('require', 'context', 'github', 'return (async () => {' + step.with.script + '})()');
  const version = '1.0.0';
  const prior = '# PaperQuay v{{VERSION}}\nOld change';
  const github = { rest: { repos: { getContent: async () => ({ data: { content: Buffer.from(prior).toString('base64') } }) } } };
  for (const [notes, pass] of [
    ['# PaperQuay v{{VERSION}}\n\n## English\nA change', true],
    ['# PaperQuay v0.9.9\nA change', false],
    ['# PaperQuay v{{VERSION}}\n## English', false],
    ['# PaperQuay v1.0.0\nOld   change', false],
  ]) {
    const imports = { fs: { readFileSync: () => notes }, './package.json': { version },
      './package-lock.json': { version, packages: { '': { version } } },
      './scripts/release-preflight.cjs': preflight,
      './scripts/release-build-gate.cjs': { previousReleases: async () => [{ tag_name: 'v0.9.9' }] } };
    const check = () => execute(id => imports[id], { repo: {} }, github);
    if (pass) await check();
    else await assert.rejects(check, /release-notes/);
  }
});

test('tag upgrades use the latest published earlier installer, explicit manual requests stay exact', async () => {
  const digest = 'sha256:' + 'c'.repeat(64);
  const older = { tag_name: 'app-v1.8.0', draft: false, prerelease: false, published_at: '2026-11-10',
    assets: [{ name: 'PaperQuay-1.8.0-win-x64.exe', digest }] };
  const recent = { ...older, tag_name: 'v1.9.0', published_at: '2026-12-12', assets: [] };
  const github = { rest: { repos: { listReleases() {} } }, paginate: async () => [
    recent, { ...older, tag_name: 'v2.0.0' }, { ...older, draft: true },
    { ...older, prerelease: true }, older, { ...older, tag_name: 'v1.10.0' },
  ] };
  const eligible = await gate.previousReleases({ github, context: { repo: {} }, version: '1.10.0' });
  assert.deepEqual(eligible, [recent, older]);
  const expected = { tag: 'app-v1.8.0', version: '1.8.0', digest };
  assert.deepEqual(gate.upgradeSource(eligible, ''), expected);
  assert.deepEqual(gate.upgradeSource(eligible, older.tag_name), expected);
  const noDigest = { ...recent, assets: [{ name: 'PaperQuay-1.9.0-win-x64.exe', digest: null }] };
  assert.deepEqual(gate.upgradeSource([noDigest, older], ''), expected);
  assert.throws(() => gate.upgradeSource([noDigest, older], recent.tag_name), /digest/);
  assert.throws(() => gate.upgradeSource(eligible, recent.tag_name), /No earlier Windows/);
  assert.throws(() => gate.upgradeSource([recent], ''), /No earlier Windows/);
  assert.throws(() => gate.upgradeSource([], 'v1.9.0'), /No earlier Windows/);
  assert.equal(gate.upgradeSource([], ''), null);
  assert.throws(() => gate.upgradeSource([{ ...older, assets: [{ ...older.assets[0], digest: null }] }], ''), /digest/);
});

test('publish rechecks the live tag after packaging and only a new publication counts towards elapsed time', async () => {
  const publish = release.jobs['publish-release'];
  const recheck = publish.steps.findIndex(s => s.name === 'Recheck release tag before writing');
  assert.ok(recheck >= 0 && recheck < publish.steps.findIndex(s => s.id === 'publish'));
  assert.equal(publish.steps[recheck].env.RELEASE_SHA, '${{ needs.verify.outputs.sha }}');
  assert.match(publish.steps[recheck].with.script, /resolveTarget/);
  const action = publish.steps.find(s => s.id === 'publish');
  const execute = new Function('github', 'context', 'core', 'return (async () => {' + action.with.script + '})()');
  const tag = '${{ needs.create-release.outputs.tag_name }}';
  for (const draft of [true, false]) {
    const outputs = [];
    let updates = 0;
    await execute({ rest: { repos: {
      getRelease: async () => ({ data: { draft, tag_name: tag } }),
      updateRelease: async () => { updates++; },
    } } }, { repo: {} }, { info() {}, setOutput: (...args) => outputs.push(args) });
    assert.equal(updates, draft ? 1 : 0);
    assert.deepEqual(outputs, draft ? [['published_now', 'true']] : []);
  }
  assert.equal(release.jobs['release-metrics'].steps[1].env.PUBLISHED_NOW, '${{ needs.publish-release.outputs.published_now }}');
});
