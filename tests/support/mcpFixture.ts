import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

export function cleanupDir(dir: string) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

export function fixtureDir(t: TestContext, prefix: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => cleanupDir(dir));
  return dir;
}
