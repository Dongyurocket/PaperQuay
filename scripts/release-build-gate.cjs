'use strict';

const { execFileSync } = require('node:child_process');

const workflowPath = '.github/workflows/build.yml';
const failures = new Set(['failure', 'timed_out', 'startup_failure']);
const requiredSteps = [
  'Checkout',
  'Setup Node',
  'Install dependencies',
  'Audit production dependencies (high/critical)',
  'Ensure Electron binary',
  'Run ESLint',
  'Typecheck (renderer, configs, electron, tests)',
  'Bundle preload',
  'Build frontend',
  'Bundle MCP runtime',
  'Verify MCP runtime (CI doctor)',
  'Verify living doc versions',
  'Run tests',
  'Headless UI and axe accessibility smoke',
  'MinerU reader layout',
  'Offline desktop journeys',
  'Packaging smoke (afterPack assertions)',
];

function resolveTarget({ ref, eventSha, version, git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8' }).trim() }) {
  const sha = git('rev-parse', '--verify', 'HEAD^{commit}');
  if (!/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(eventSha) ||
      git('rev-parse', '--verify', eventSha + '^{commit}') !== sha) {
    throw new Error('Checkout does not match the release event commit');
  }
  const tagged = ref.startsWith('refs/tags/');
  const tag = tagged ? ref.slice(10) : 'v' + version;
  if (tag !== 'v' + version && tag !== 'app-v' + version) throw new Error('Tag version mismatch');
  const tagRef = 'refs/tags/' + tag;
  git('check-ref-format', tagRef);
  const refs = new Map(git('ls-remote', 'origin', tagRef, tagRef + '^{}')
    .split(/\r?\n/).filter(Boolean).map(line => {
      const [oid, name] = line.split('\t');
      return [name, oid];
    }));
  const target = refs.get(tagRef + '^{}') ?? refs.get(tagRef);
  if ((tagged || refs.size) && target !== sha) throw new Error('Remote tag does not identify the release commit: ' + tag);
  return sha;
}

function latestRun({ repository, sha, workflowId, runs }) {
  return runs.filter(run =>
    run.repository?.full_name?.toLowerCase() === repository.toLowerCase() &&
    run.head_repository?.full_name?.toLowerCase() === repository.toLowerCase() &&
    Number.isSafeInteger(workflowId) && run.workflow_id === workflowId &&
    run.path === workflowPath && run.event === 'push' &&
    run.head_branch === 'main' && run.head_sha === sha
  ).sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt)[0];
}

function selectBuild(input) {
  const { sha, jobs = [] } = input;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Expected a full commit SHA');
  const run = latestRun(input);
  const result = {
    sha, runId: run?.id ?? null, attempt: run?.run_attempt ?? null,
    buildUrl: run?.html_url ?? null, failureUrl: null,
  };
  const decide = (mode, reason) => ({ ...result, mode, reason });
  if (!run) return decide('full', 'No matching Build');
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return decide('full', 'Missing attempt');
  if (['queued', 'in_progress', 'waiting', 'requested', 'pending'].includes(run.status)) return decide('wait', run.status);
  if (run.status !== 'completed') return decide('full', 'Unknown Build status');
  const current = jobs.filter(job => job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_sha === sha);
  const matches = current.filter(job => job.name === 'Build and test');
  const reportedFailure = matches.some(job => failures.has(job.conclusion) ||
    job.steps?.some(step => requiredSteps.includes(step.name) && failures.has(step.conclusion)));
  if (failures.has(run.conclusion) || (run.conclusion === 'success' && reportedFailure)) {
    const failed = current.flatMap(job => (job.steps ?? [])
      .filter(step => failures.has(step.conclusion)).map(step => ({ job, step })))
      .sort((a, b) => String(a.step.completed_at).localeCompare(String(b.step.completed_at)) || a.step.number - b.step.number)[0];
    result.failureUrl = failed ? failed.job.html_url + '#step:' + failed.step.number + ':1' : run.html_url + '/attempts/' + run.run_attempt;
    return decide('block', failed ? 'Failed: ' + failed.step.name : 'Build failed');
  }
  if (run.conclusion !== 'success') return decide('full', 'Build conclusion: ' + run.conclusion);
  if (matches.length !== 1 || matches[0].status !== 'completed' || matches[0].conclusion !== 'success') {
    return decide('full', 'Missing successful Build and test job for this attempt');
  }
  for (const name of requiredSteps) {
    const steps = (matches[0].steps ?? []).filter(step => step.name === name);
    if (steps.length !== 1 || steps[0].status !== 'completed' || steps[0].conclusion !== 'success') {
      return decide('full', 'Missing successful step: ' + name);
    }
  }
  return decide('reuse', 'All required steps passed');
}

async function pollBuild({ query, force = false, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const start = now();
  for (;;) {
    const result = await query();
    if (result.mode === 'block') return result;
    if (force) return { ...result, mode: 'full', reason: 'Forced full verification' };
    const missing = result.reason === 'No matching Build';
    if (!missing && result.mode !== 'wait') return result;
    const remaining = start + (missing ? 60000 : 25 * 60000) - now();
    if (remaining <= 0) return { ...result, mode: 'full', reason: missing ? result.reason : 'Build wait expired' };
    await sleep(Math.min(remaining, 15000));
  }
}

async function checkBuild({ github, context, sha, force = false }) {
  const { owner, repo } = context.repo;
  const repository = owner + '/' + repo;
  const actions = github.rest.actions;
  const params = { owner, repo, request: { timeout: 10000 } };
  const deadline = Date.now() + 25 * 60000;
  let workflowId;
  async function query() {
    const input = { sha, repository, workflowId, runs: [], jobs: [] };
    try {
      workflowId ??= (await actions.getWorkflow({ ...params, workflow_id: 'build.yml' })).data.id;
      input.workflowId = workflowId;
      const list = () => github.paginate(actions.listWorkflowRuns, {
        ...params, workflow_id: workflowId, event: 'push', branch: 'main', head_sha: sha, per_page: 100,
      });
      input.runs = await list();
      let run = latestRun(input);
      while (run?.status === 'completed' && (run.conclusion === 'success' || failures.has(run.conclusion))) {
        input.jobs = await github.paginate(actions.listJobsForWorkflowRunAttempt, {
          ...params, run_id: run.id, attempt_number: run.run_attempt, per_page: 100,
        });
        // A rerun can start while its predecessor's jobs are being read.
        input.runs = await list();
        const latest = latestRun(input);
        if (latest?.id === run.id && latest.run_attempt === run.run_attempt) break;
        input.jobs = [];
        if (Date.now() >= deadline) break;
        run = latest;
      }
      return selectBuild(input);
    } catch (error) {
      const result = selectBuild(input);
      if (result.mode === 'block') return result;
      return { ...result, mode: 'full', reason: 'Build query unavailable: ' + error.message };
    }
  }
  return pollBuild({ query, force });
}

async function previousReleases({ github, context, version }) {
  const { compareVersions } = require('../electron/backend/updateCommands.cjs');
  const releases = await github.paginate(github.rest.repos.listReleases, { ...context.repo, per_page: 100 });
  return releases.filter(release => !release.draft && !release.prerelease && release.published_at &&
    /^(?:app-)?v\d+\.\d+\.\d+$/.test(release.tag_name) &&
    compareVersions(release.tag_name, version.split('+')[0]) < 0
  ).sort((a, b) => b.published_at.localeCompare(a.published_at));
}

function upgradeSource(previous, requestedTag) {
  const candidates = requestedTag ? previous.filter(r => r.tag_name === requestedTag) : previous;
  const missingDigest = [];
  for (const release of candidates) {
    const tag = release.tag_name;
    const version = tag.replace(/^(?:app-)?v/, '');
    const asset = release.assets.find(item => item.name === 'PaperQuay-' + version + '-win-x64.exe');
    if (asset) {
      if (!/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
        missingDigest.push(tag);
        continue;
      }
      return { tag, version, digest: asset.digest };
    }
  }
  if (missingDigest.length) throw new Error('Missing installer digest at ' + missingDigest.join(', '));
  if (requestedTag || previous.length) throw new Error('No earlier Windows x64 installer available for upgrade: ' +
    (requestedTag || previous.map(r => r.tag_name).join(', ')));
  return null;
}

module.exports = { checkBuild, selectBuild, resolveTarget, requiredSteps, pollBuild, previousReleases, upgradeSource };
