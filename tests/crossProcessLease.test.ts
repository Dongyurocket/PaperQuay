import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { openSqliteWithTimeout } = require('../electron/backend/nodeSqlite.cjs');
const {
  ALLOWED_INTENT_TRANSITIONS,
  acquireJobLease,
  assertFencingToken,
  createIndexIntent,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  reconcileStaleIntents,
  releaseJobLease,
  renewJobLease,
  transitionIndexIntent,
} = require('../electron/shared/crossProcessLease.cjs');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'gate0-core-test');

function createTestDb(name: string) {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TEST_ROOT, `${name}-`));
  const dbPath = path.join(dir, 'library.sqlite');
  const db = openSqliteWithTimeout(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  return {
    db,
    dbPath,
    cleanup: () => {
      try {
        db.close();
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test.after(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('ensureCrossProcessLeaseSchema is idempotent and createProcessOwnerId matches pid:uuid:bootMarker', () => {
  const { db, cleanup } = createTestDb('schema');
  try {
    ensureCrossProcessLeaseSchema(db);
    ensureCrossProcessLeaseSchema(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('cross_process_job_leases', 'rag_index_intents') ORDER BY name")
      .all()
      .map((row: any) => row.name);
    assert.deepEqual(tables, ['cross_process_job_leases', 'rag_index_intents']);

    const ownerA = createProcessOwnerId();
    const ownerB = createProcessOwnerId();
    assert.notEqual(ownerA, ownerB);
    const parts = ownerA.split(':');
    assert.equal(parts.length, 3);
    assert.equal(Number(parts[0]), process.pid);
    assert.match(parts[1], /^[0-9a-f-]{36}$/i);
    assert.ok(parts[2].length > 0);
  } finally {
    cleanup();
  }
});

test('job leases enforce mutual exclusion, renewal, release, and strictly monotonic fencing tokens', () => {
  const { db, cleanup } = createTestDb('leases');
  try {
    const ownerA = createProcessOwnerId({ pid: 1001, bootMarker: 'boot-1' });
    const ownerB = createProcessOwnerId({ pid: 1002, bootMarker: 'boot-1' });

    // Owner A acquires lease -> fencing_token = 1
    const acq1 = acquireJobLease(db, {
      leaseKey: 'rag:paper_1',
      jobKind: 'rag_index',
      ownerId: ownerA,
      ttlMs: 10_000,
      nowMs: 1_000,
    });
    assert.equal(acq1.acquired, true);
    assert.equal(acq1.fencingToken, 1);
    assert.equal(acq1.expiresAt, 11_000);

    // Owner B is blocked while A's lease is active
    const blocked = acquireJobLease(db, {
      leaseKey: 'rag:paper_1',
      jobKind: 'rag_index',
      ownerId: ownerB,
      ttlMs: 10_000,
      nowMs: 2_000,
    });
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.code, 'LEASE_HELD');
    assert.equal(blocked.holder.ownerId, ownerA);
    assert.equal(blocked.holder.fencingToken, 1);

    // Owner A renews lease
    const renewed = renewJobLease(db, {
      leaseKey: 'rag:paper_1',
      ownerId: ownerA,
      fencingToken: 1,
      ttlMs: 10_000,
      nowMs: 5_000,
    });
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.expiresAt, 15_000);

    // assertFencingToken succeeds for Owner A
    const verifiedA = assertFencingToken(db, {
      leaseKey: 'rag:paper_1',
      ownerId: ownerA,
      fencingToken: 1,
      nowMs: 6_000,
    });
    assert.equal(verifiedA.ok, true);
    assert.equal(verifiedA.fencingToken, 1);

    // Owner B cannot release Owner A's lease
    const badRelease = releaseJobLease(db, {
      leaseKey: 'rag:paper_1',
      ownerId: ownerB,
      fencingToken: 1,
      nowMs: 6_500,
    });
    assert.equal(badRelease.released, false);
    assert.equal(badRelease.code, 'LEASE_OWNER_MISMATCH');

    // Owner A releases lease -> row retained, fencing_token preserved
    const released = releaseJobLease(db, {
      leaseKey: 'rag:paper_1',
      ownerId: ownerA,
      fencingToken: 1,
      nowMs: 7_000,
    });
    assert.equal(released.released, true);

    // assertFencingToken now fails with LEASE_RELEASED
    assert.throws(
      () => assertFencingToken(db, { leaseKey: 'rag:paper_1', fencingToken: 1, nowMs: 7_100 }),
      (err: any) => err?.code === 'LEASE_RELEASED',
    );

    // Owner B acquires lease -> fencing_token monotonically increments to 2
    const acq2 = acquireJobLease(db, {
      leaseKey: 'rag:paper_1',
      jobKind: 'rag_index',
      ownerId: ownerB,
      ttlMs: 5_000,
      nowMs: 8_000,
    });
    assert.equal(acq2.acquired, true);
    assert.equal(acq2.fencingToken, 2);
    assert.equal(acq2.recoveredExpired, false);

    // Owner A's stale token 1 is rejected with FENCING_TOKEN_STALE
    assert.throws(
      () => assertFencingToken(db, { leaseKey: 'rag:paper_1', ownerId: ownerA, fencingToken: 1, nowMs: 9_000 }),
      (err: any) => err?.code === 'FENCING_TOKEN_STALE',
    );

    // Owner B's lease expires at 13_000; Owner A takes over at 14_000 -> fencing_token = 3
    assert.throws(
      () => assertFencingToken(db, { leaseKey: 'rag:paper_1', ownerId: ownerB, fencingToken: 2, nowMs: 14_000 }),
      (err: any) => err?.code === 'LEASE_EXPIRED',
    );

    const acq3 = acquireJobLease(db, {
      leaseKey: 'rag:paper_1',
      jobKind: 'rag_index',
      ownerId: ownerA,
      ttlMs: 10_000,
      nowMs: 14_000,
    });
    assert.equal(acq3.acquired, true);
    assert.equal(acq3.recoveredExpired, true);
    assert.equal(acq3.fencingToken, 3);

    // Stale Owner B cannot renew or release after Owner A took token 3
    const staleRenew = renewJobLease(db, {
      leaseKey: 'rag:paper_1',
      ownerId: ownerB,
      fencingToken: 2,
      nowMs: 14_500,
    });
    assert.equal(staleRenew.renewed, false);
    assert.equal(staleRenew.code, 'FENCING_TOKEN_STALE');

    const staleRelease = releaseJobLease(db, {
      leaseKey: 'rag:paper_1',
      ownerId: ownerB,
      fencingToken: 2,
      nowMs: 14_500,
    });
    assert.equal(staleRelease.released, false);
    assert.equal(staleRelease.code, 'FENCING_TOKEN_STALE');
  } finally {
    cleanup();
  }
});

test('index intent state machine allows valid path and forbids illegal jumps and terminal transitions', () => {
  const { db, cleanup } = createTestDb('intents');
  try {
    assert.deepEqual([...ALLOWED_INTENT_TRANSITIONS.completed], []);
    assert.deepEqual([...ALLOWED_INTENT_TRANSITIONS.failed], []);
    assert.deepEqual([...ALLOWED_INTENT_TRANSITIONS.cancelled], []);
    assert.deepEqual([...ALLOWED_INTENT_TRANSITIONS.expired], []);
    assert.deepEqual([...ALLOWED_INTENT_TRANSITIONS.needs_attention], []);

    const owner = createProcessOwnerId({ pid: 2001, bootMarker: 'boot-2' });
    const lease = acquireJobLease(db, {
      leaseKey: 'rag:paper_42',
      jobKind: 'rag_index',
      ownerId: owner,
      ttlMs: 60_000,
      nowMs: 10_000,
    });
    assert.equal(lease.acquired, true);

    const intent = createIndexIntent(db, {
      leaseKey: 'rag:paper_42',
      paperId: 'paper_42',
      ownerId: owner,
      fencingToken: lease.fencingToken,
      sourceRevision: 3,
      primaryAttachmentId: 'att_1',
      indexMode: 'auto',
      dedupeKey: 'paper_42:rev3:auto',
      ttlMs: 60_000,
      nowMs: 10_100,
    });
    assert.equal(intent.status, 'reserved');
    assert.equal(intent.sourceRevision, 3);
    assert.equal(intent.completedAt, null);

    // Illegal skip: reserved -> rag_committed
    assert.throws(
      () =>
        transitionIndexIntent(db, {
          intentId: intent.intentId,
          nextStatus: 'rag_committed',
          nowMs: 10_200,
        }),
      (err: any) => err?.code === 'INVALID_INTENT_TRANSITION',
    );

    // Illegal skip: reserved -> completed
    assert.throws(
      () =>
        transitionIndexIntent(db, {
          intentId: intent.intentId,
          nextStatus: 'completed',
          nowMs: 10_200,
        }),
      (err: any) => err?.code === 'INVALID_INTENT_TRANSITION',
    );

    // Valid: reserved -> prepared
    const prepared = transitionIndexIntent(db, {
      intentId: intent.intentId,
      nextStatus: 'prepared',
      nowMs: 10_300,
      payload: { chunkCount: 48 },
    });
    assert.equal(prepared.status, 'prepared');
    assert.deepEqual(prepared.payload, { chunkCount: 48 });

    // Illegal skip: prepared -> completed
    assert.throws(
      () =>
        transitionIndexIntent(db, {
          intentId: intent.intentId,
          nextStatus: 'completed',
          nowMs: 10_400,
        }),
      (err: any) => err?.code === 'INVALID_INTENT_TRANSITION',
    );

    // Valid: prepared -> rag_committed -> completed
    const committed = transitionIndexIntent(db, {
      intentId: intent.intentId,
      nextStatus: 'rag_committed',
      nowMs: 10_500,
    });
    assert.equal(committed.status, 'rag_committed');

    // Illegal backward transition: rag_committed -> prepared
    assert.throws(
      () =>
        transitionIndexIntent(db, {
          intentId: intent.intentId,
          nextStatus: 'prepared',
          nowMs: 10_600,
        }),
      (err: any) => err?.code === 'INVALID_INTENT_TRANSITION',
    );

    const completed = transitionIndexIntent(db, {
      intentId: intent.intentId,
      nextStatus: 'completed',
      nowMs: 10_700,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.completedAt, 10_700);

    // Terminal state rejects any further transitions
    assert.throws(
      () =>
        transitionIndexIntent(db, {
          intentId: intent.intentId,
          nextStatus: 'failed',
          nowMs: 10_800,
        }),
      (err: any) => err?.code === 'INVALID_INTENT_TRANSITION',
    );
  } finally {
    cleanup();
  }
});

test('reconcileStaleIntents idempotently marks abandoned pre-commit intents expired and post-rag_committed intents needs_attention', () => {
  const { db, cleanup } = createTestDb('reconcile');
  try {
    const owner = createProcessOwnerId({ pid: 3001, bootMarker: 'boot-3' });

    const lease1 = acquireJobLease(db, {
      leaseKey: 'rag:paper_a',
      jobKind: 'rag_index',
      ownerId: owner,
      ttlMs: 5_000,
      nowMs: 1_000,
    });
    const intentPre = createIndexIntent(db, {
      leaseKey: 'rag:paper_a',
      paperId: 'paper_a',
      ownerId: owner,
      fencingToken: lease1.fencingToken,
      ttlMs: 5_000,
      nowMs: 1_000,
    });
    transitionIndexIntent(db, {
      intentId: intentPre.intentId,
      nextStatus: 'prepared',
      nowMs: 1_500,
    });

    const lease2 = acquireJobLease(db, {
      leaseKey: 'rag:paper_b',
      jobKind: 'rag_index',
      ownerId: owner,
      ttlMs: 5_000,
      nowMs: 1_000,
    });
    const intentPostRag = createIndexIntent(db, {
      leaseKey: 'rag:paper_b',
      paperId: 'paper_b',
      ownerId: owner,
      fencingToken: lease2.fencingToken,
      ttlMs: 5_000,
      nowMs: 1_000,
    });
    transitionIndexIntent(db, {
      intentId: intentPostRag.intentId,
      nextStatus: 'prepared',
      nowMs: 1_200,
    });
    transitionIndexIntent(db, {
      intentId: intentPostRag.intentId,
      nextStatus: 'rag_committed',
      nowMs: 1_800,
    });

    // Active healthy intent should remain untouched
    const lease3 = acquireJobLease(db, {
      leaseKey: 'rag:paper_c',
      jobKind: 'rag_index',
      ownerId: owner,
      ttlMs: 60_000,
      nowMs: 1_000,
    });
    const intentHealthy = createIndexIntent(db, {
      leaseKey: 'rag:paper_c',
      paperId: 'paper_c',
      ownerId: owner,
      fencingToken: lease3.fencingToken,
      ttlMs: 60_000,
      nowMs: 1_000,
    });

    // Reconcile at t = 10_000 (lease1 & lease2 expired at 6_000; lease3 still alive until 61_000)
    const first = reconcileStaleIntents(db, 10_000);
    assert.equal(first.totalReconciled, 2);
    assert.equal(first.expiredCount, 1);
    assert.equal(first.needsAttentionCount, 1);

    const rowA = db.prepare('SELECT status, error_code FROM rag_index_intents WHERE intent_id = ?').get(intentPre.intentId);
    const rowB = db.prepare('SELECT status, error_code FROM rag_index_intents WHERE intent_id = ?').get(intentPostRag.intentId);
    const rowC = db.prepare('SELECT status FROM rag_index_intents WHERE intent_id = ?').get(intentHealthy.intentId);
    assert.equal(rowA.status, 'expired');
    assert.equal(rowA.error_code, 'INTENT_STALE_EXPIRED');
    assert.equal(rowB.status, 'needs_attention');
    assert.equal(rowB.error_code, 'INTENT_STALE_AFTER_RAG_COMMIT');
    assert.equal(rowC.status, 'reserved');

    // Second call is idempotent
    const second = reconcileStaleIntents(db, 10_500);
    assert.equal(second.totalReconciled, 0);
    assert.equal(second.expiredCount, 0);
    assert.equal(second.needsAttentionCount, 0);
  } finally {
    cleanup();
  }
});

test('works cleanly across two separate SQLite connections to the same database file', () => {
  const { db, dbPath, cleanup } = createTestDb('multiprocess');
  const db2 = openSqliteWithTimeout(dbPath);
  try {
    const owner1 = createProcessOwnerId({ pid: 4001, bootMarker: 'boot-4' });
    const owner2 = createProcessOwnerId({ pid: 4002, bootMarker: 'boot-4' });

    const acq1 = acquireJobLease(db, {
      leaseKey: 'mineru:paper_9',
      jobKind: 'mineru_parse',
      ownerId: owner1,
      ttlMs: 10_000,
      nowMs: 1_000,
    });
    assert.equal(acq1.acquired, true);

    const blocked2 = acquireJobLease(db2, {
      leaseKey: 'mineru:paper_9',
      jobKind: 'mineru_parse',
      ownerId: owner2,
      ttlMs: 10_000,
      nowMs: 2_000,
    });
    assert.equal(blocked2.acquired, false);
    assert.equal(blocked2.holder.ownerId, owner1);

    releaseJobLease(db, {
      leaseKey: 'mineru:paper_9',
      ownerId: owner1,
      fencingToken: acq1.fencingToken,
      nowMs: 3_000,
    });

    const acq2 = acquireJobLease(db2, {
      leaseKey: 'mineru:paper_9',
      jobKind: 'mineru_parse',
      ownerId: owner2,
      ttlMs: 10_000,
      nowMs: 3_100,
    });
    assert.equal(acq2.acquired, true);
    assert.equal(acq2.fencingToken, 2);
  } finally {
    try {
      db2.close();
    } catch {}
    cleanup();
  }
});
