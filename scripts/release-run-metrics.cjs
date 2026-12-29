const failedConclusions = new Set(['failure', 'timed_out', 'startup_failure', 'cancelled']);

function secondsBetween(start, end) {
  const elapsed = Date.parse(end) - Date.parse(start);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / 1000 : null;
}

function summarizeJobs(jobs, failures) {
  let fullTests = 0;
  let windowsSeconds = 0;
  let unfinishedWindowsJobs = 0;
  for (const job of jobs) {
    const steps = job.steps ?? [];
    fullTests += steps.filter(step => step.name === 'Run tests' && step.started_at &&
      (step.conclusion === 'success' || failedConclusions.has(step.conclusion) || step.status === 'in_progress')).length;
    if (job.labels?.some(label => /^windows(?:-|$)/i.test(label)) && job.conclusion !== 'skipped') {
      const seconds = secondsBetween(job.started_at, job.completed_at);
      if (seconds === null) unfinishedWindowsJobs++;
      else windowsSeconds += seconds;
    }
    if (failedConclusions.has(job.conclusion)) {
      const step = steps.find(item => failedConclusions.has(item.conclusion));
      failures.push({
        time: step?.completed_at ?? job.completed_at,
        name: step ? job.name + ' / ' + step.name : job.name,
        url: job.html_url + (step ? '#step:' + step.number + ':1' : ''),
      });
    }
  }
  failures.sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
  return { fullTests, windowsSeconds, unfinishedWindowsJobs, firstFailure: failures[0] };
}

async function collectReleaseMetrics({ github, context, sha, tag, published }) {
  const params = context.repo;
  const actions = github.rest.actions;
  const { data: releaseRun } = await actions.getWorkflowRun({ ...params, run_id: context.runId });
  const builds = await github.paginate(actions.listWorkflowRuns, {
    ...params, workflow_id: 'build.yml', head_sha: sha, branch: 'main', event: 'push', per_page: 100,
  });
  const repository = (params.owner + '/' + params.repo).toLowerCase();
  const runs = builds.filter(run => run.head_sha === sha && run.event === 'push' && run.head_branch === 'main' &&
    run.path === '.github/workflows/build.yml' && run.repository?.full_name?.toLowerCase() === repository &&
    run.head_repository?.full_name?.toLowerCase() === repository);
  const pendingBuilds = runs.filter(run => run.status !== 'completed').map(run => run.html_url);
  const jobs = new Map();
  const runFailures = [];
  for (const run of [...runs, releaseRun]) {
    for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
      const attemptJobs = await github.paginate(actions.listJobsForWorkflowRunAttempt, {
        ...params, run_id: run.id, attempt_number: attempt, per_page: 100,
      });
      for (const job of attemptJobs) jobs.set(job.id, job);
      if (!attemptJobs.some(job => failedConclusions.has(job.conclusion))) {
        let detail = run;
        if (attempt !== run.run_attempt) {
          if (attemptJobs.length) continue;
          ({ data: detail } = await actions.getWorkflowRunAttempt({ ...params, run_id: run.id, attempt_number: attempt }));
        }
        if (failedConclusions.has(detail.conclusion)) runFailures.push({
          time: detail.updated_at, name: detail.name + ' / ' + detail.conclusion,
          url: run.html_url + '/attempts/' + attempt,
        });
      }
    }
  }
  let publishSeconds = null;
  if (published && tag) {
    const { data: release } = await github.rest.repos.getReleaseByTag({ ...params, tag });
    if (!release.draft) publishSeconds = secondsBetween(releaseRun.created_at, release.published_at);
  }
  return { ...summarizeJobs(jobs.values(), runFailures), pendingBuilds, publishSeconds };
}

module.exports = { collectReleaseMetrics };
