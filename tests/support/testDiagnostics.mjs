import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

// Each node:test file has its own process. Write locally because the parent
// buffers stdout from later files while waiting for an earlier one to exit.
let writeRecord;
export function recordTestDiagnostic(event, details) {
  writeRecord?.(event, undefined, details);
}

const filename = process.argv[1];
if (process.env.PAPERQUAY_TEST_DIAGNOSTICS === '1' && /\.test\.(?:ts|mjs)$/.test(filename ?? '')) {
  const directory = path.resolve(process.env.PAPERQUAY_TEST_DIAGNOSTICS_DIR || '.tmp-work/test-diagnostics');
  mkdirSync(directory, { recursive: true });
  const file = path.basename(filename);
  const log = path.join(directory, `${file}-${process.pid}.jsonl`);
  const started = Date.now();
  function record(event, exitCode = undefined, details = {}) {
    const resources = {};
    for (const name of process.getActiveResourcesInfo()) {
      resources[name] = (resources[name] ?? 0) + 1;
    }
    const entry = {
      exitCode, ...details, file, pid: process.pid, event, time: new Date().toISOString(),
      elapsedMs: Date.now() - started, resources,
    };
    appendFileSync(log, JSON.stringify(entry) + '\n');
  }
  writeRecord = record;
  record('start');
  setInterval(() => record('still-running'), 60_000).unref();
  process.once('beforeExit', () => record('beforeExit'));
  process.once('exit', code => record('exit', code));
}
