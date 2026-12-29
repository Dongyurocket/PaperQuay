import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const { collectReleaseMetrics } = createRequire(import.meta.url)('../scripts/release-run-metrics.cjs');

test('release measurements count executed test steps and Windows time across applicable attempts', async () => {
  const repo = { owner: 'example', repo: 'PaperQuay' };
  const sha = 'a'.repeat(40);
  const first = '2026-12-29T12:00:00Z';
  const last = '2026-12-29T12:01:10Z';
  const build = {
    id: 31, run_attempt: 2, status: 'completed', head_sha: sha, head_branch: 'main',
    path: '.github/workflows/build.yml', event: 'push', repository: { full_name: 'example/PaperQuay' },
    head_repository: { full_name: 'example/PaperQuay' },
  };
  const job = {
    id: 91, labels: ['windows-latest'], name: 'Build and test', conclusion: 'success',
    started_at: first, completed_at: last, html_url: 'https://example.com/91',
    steps: [{ number: 12, name: 'Run tests', conclusion: 'success', started_at: first }],
  };
  const listRuns = () => {};
  const listJobs = () => {};
  const queries: string[] = [];
  const github = {
    rest: {
      actions: { listWorkflowRuns: listRuns, listJobsForWorkflowRunAttempt: listJobs,
        getWorkflowRun: async () => ({ data: { id: 32, run_attempt: 1, created_at: first } }) },
      repos: { getReleaseByTag: async () => ({ data: { draft: false, published_at: last } }) },
    },
    async paginate(method: unknown, params: { run_id: number; attempt_number: number; head_sha: string }) {
      if (method === listRuns) {
        assert.equal(params.head_sha, sha);
        return [build, { ...build, id: 34, event: 'pull_request' }, { ...build, id: 35, head_sha: 'b'.repeat(40) }];
      }
      assert.equal(method, listJobs);
      queries.push(params.run_id + '/' + params.attempt_number);
      if (params.run_id === 32) return [
        { ...job, id: 93, steps: [{ name: 'Run tests', conclusion: 'skipped' }] },
        { ...job, id: 94, labels: ['ubuntu-latest'], steps: [] },
      ];
      if (params.attempt_number === 2) return [{ ...job, id: 92 }];
      return [{ ...job, conclusion: 'failure', steps: [{ ...job.steps[0], conclusion: 'failure', completed_at: last }] }];
    },
  };
  const args = { github, context: { repo, runId: 32 }, sha, tag: 'v1.0.0', published: true };
  const result = await collectReleaseMetrics(args);
  assert.deepEqual(queries, ['31/1', '31/2', '32/1']);
  assert.equal(result.fullTests, 2);
  assert.equal(result.windowsSeconds, 210);
  assert.equal(result.unfinishedWindowsJobs, 0);
  assert.equal(result.publishSeconds, 70);
  assert.deepEqual(result.pendingBuilds, []);
  assert.deepEqual(result.firstFailure, { time: last, name: 'Build and test / Run tests', url: 'https://example.com/91#step:12:1' });
  assert.equal((await collectReleaseMetrics({ ...args, published: false })).publishSeconds, null);
});

test('an attempt that failed before creating a job is still the first failed stage', async () => {
  const run = { id: 32, run_attempt: 2, html_url: 'https://example.com/runs/32', conclusion: null };
  const listRuns = () => {};
  const github = { rest: { actions: {
    listWorkflowRuns: listRuns, listJobsForWorkflowRunAttempt() {},
    getWorkflowRun: async () => ({ data: run }),
    getWorkflowRunAttempt: async ({ attempt_number }: { attempt_number: number }) => {
      assert.equal(attempt_number, 1);
      return { data: { name: 'Release', conclusion: 'startup_failure', updated_at: '2026-12-29T12:01:00Z' } };
    },
  } }, paginate: async () => [] };
  const metrics = await collectReleaseMetrics({ github, context: { repo: { owner: 'example', repo: 'PaperQuay' }, runId: 32 },
    sha: 'a'.repeat(40), tag: '', published: false });
  assert.equal(metrics.firstFailure.name, 'Release / startup_failure');
  assert.equal(metrics.firstFailure.url, run.html_url + '/attempts/1');
  assert.equal(metrics.fullTests, 0);
});
