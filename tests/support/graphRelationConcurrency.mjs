import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import relationStore from '../../electron/backend/graphRelationStore.cjs';
import { recordTestDiagnostic } from './testDiagnostics.mjs';

const writerScript = fileURLToPath(new URL('./graphRelationWriter.mjs', import.meta.url));

function checkSnapshot(text) {
  const snapshot = JSON.parse(text);
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.relations.length, 1);
  const [{ id, blob }] = snapshot.relations;
  assert.match(id, /^[ab]-\d+$/);
  assert.equal(blob, id[0].repeat(48000));
}

// Capture the state while both writers can still run. The original read error
// always fails the test, even when this independent open finds valid data.
function inspectAfterReadFailure(file) {
  const started = performance.now();
  let fileState;
  try {
    const text = readFileSync(file, 'utf8');
    checkSnapshot(text);
    fileState = { complete: true, bytes: Buffer.byteLength(text) };
  } catch (error) {
    fileState = { complete: false, code: error.code, syscall: error.syscall, message: error.message };
  }
  let directory;
  try {
    directory = { entries: readdirSync(path.dirname(file)) };
  } catch (error) {
    directory = { code: error.code, syscall: error.syscall, message: error.message };
  }
  return { fileState, directory, elapsedMs: performance.now() - started };
}

function childFailure(stderr, code, signal) {
  const lastLine = stderr.trimEnd().split('\n').at(-1);
  try {
    const details = JSON.parse(lastLine);
    return Object.assign(new Error(details.message), details);
  } catch {
    return new Error(`writer exited with code ${code}, signal ${signal}: ${stderr}`);
  }
}

/**
 * @param {string} test
 * @param {string} file
 * @param {{ modes?: Record<string, string>, read?: (file: string) => string | Promise<string>,
 *   remove?: typeof rm, timeoutMs?: number, observe?: (name: string, details: object) => void }} options
 */
export async function exerciseRelationWriters(test, file, {
  modes = {}, read, remove = rm, timeoutMs = 60_000, observe = () => {},
} = {}) {
  const active = new Map();
  const errors = [];
  let reads = 0;
  let published = false;
  let finished = false;
  function event(name, details = {}) {
    const entry = { test, relationPath: file, ...details };
    recordTestDiagnostic(name, entry);
    observe(name, entry);
  }
  function writerStates() {
    return [...active].map(([writer, child]) => ({
      writer, writerPid: child.pid, exitCode: child.exitCode, signal: child.signalCode,
    }));
  }
  // Both child processes write independently while the parent samples the same
  // open/read path as the legacy relation store and checks every byte of the blob.
  const readSnapshot = read ?? (target => relationStore.readLegacyRelationText(target, ({ error, attempt, delayMs }) => {
    event('graph-read-retry', {
      attempt, delayMs, code: error.code, syscall: error.syscall, path: error.path, stack: error.stack,
      published, reads, writers: writerStates(),
    });
  }));
  function fail(stage, error, details = {}) {
    const entry = {
      stage, message: error.message, stack: error.stack, code: error.code,
      syscall: error.syscall, path: error.path ?? file, dest: error.dest, ...details,
    };
    errors.push(Object.assign(new Error(`${stage}: ${error.message}`, { cause: error }), { context: entry }));
    event('graph-error', entry);
  }
  function stopWriters() {
    for (const child of active.values()) {
      if (child.pid && child.exitCode === null && child.signalCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    }
  }

  async function writer(tag) {
    const mode = modes[tag];
    let child;
    try {
      const executable = mode === 'missing-executable' ? file + '.missing-exe' : process.execPath;
      child = spawn(executable, [writerScript, file, tag, mode ?? 'normal'], {
        stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      fail('writer-start', error, { writer: tag });
      throw error;
    }
    active.set(tag, child);
    const identity = { writer: tag, writerPid: child.pid ?? null };
    let processError;
    let stderr = '';
    const closed = new Promise((resolve) => {
      child.on('error', error => {
        processError = error;
        fail(child.pid ? 'writer-error' : 'writer-start', error, identity);
        stopWriters();
      });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.once('close', (exitCode, signal) => {
        active.delete(tag);
        const details = { ...identity, exitCode, signal, stderr };
        event('graph-writer-close', details);
        if (!processError && (exitCode !== 0 || signal)) {
          processError = childFailure(stderr, exitCode, signal);
          if (!child.killed || !errors.length) fail('writer-exit', processError, details);
          stopWriters();
        }
        resolve();
      });
    });
    event('graph-writer-start', identity);
    await closed;
    if (processError) throw processError;
  }

  let readerDone = false;
  async function reader() {
    try {
      while (!finished && !errors.length) {
        let content;
        try {
          content = await readSnapshot(file);
        } catch (error) {
          if (error.code !== 'ENOENT' || published) {
            fail('read', error, { published, reads, writers: writerStates(), observation: inspectAfterReadFailure(file) });
            break;
          }
        }
        if (content !== undefined) {
          published = true;
          try {
            checkSnapshot(content);
          } catch (error) {
            fail(error instanceof SyntaxError ? 'parse' : 'snapshot', error, { snapshotText: content });
            break;
          }
          if ([...active.values()].some(child => child.pid && child.exitCode === null && child.signalCode === null)) reads++;
        }
        await yieldIO();
      }
    } finally {
      if (errors.length) stopWriters();
      readerDone = true;
      event('graph-reader-end', { reads });
    }
  }

  const writers = Promise.allSettled(['a', 'b'].map(writer)).then(results => {
    finished = true;
    return results;
  });
  if (errors.length) stopWriters();
  const reading = reader();
  const deadline = setTimeout(() => {
    fail('timeout', Object.assign(new Error('graph writers exceeded deadline'), { code: 'ETIMEDOUT' }),
      { writers: [...active].map(([writer, child]) => ({ writer, writerPid: child.pid })) });
    stopWriters();
  }, timeoutMs);
  // A stuck OS handle must fail the run without racing directory deletion.
  let drainDeadline;
  try {
    const [results] = await Promise.race([
      Promise.all([writers, reading]),
      new Promise((_, reject) => {
        drainDeadline = setTimeout(() => reject(new Error('graph fixture failed to drain')), timeoutMs + 5000);
      }),
    ]);
    for (const result of results) {
      if (result.status === 'rejected' && !errors.length) fail('writer', result.reason);
    }
    if (!errors.length) {
      assert.ok(reads > 0, 'reader must observe a complete snapshot during writer activity');
      let content;
      try {
        content = await readFile(file, 'utf8');
      } catch (error) {
        fail('read', error, { published });
      }
      if (content !== undefined) {
        try { checkSnapshot(content); }
        catch (error) { fail(error instanceof SyntaxError ? 'parse' : 'snapshot', error, { snapshotText: content }); }
      }
      assert.deepEqual((await readdir(path.dirname(file))).filter(name => name.endsWith('.tmp')), []);
    }
  } catch (error) {
    fail('verify', error);
  } finally {
    clearTimeout(deadline);
    clearTimeout(drainDeadline);
  }
  if (finished && !active.size && readerDone) {
    try {
      await remove(path.dirname(file), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      event('graph-cleanup');
    } catch (error) {
      fail('cleanup', error);
    }
  }
  if (errors.length) {
    throw new AggregateError(errors, errors.map(e => JSON.stringify({ test, pid: process.pid, ...e.context })).join('\n'));
  }
}
