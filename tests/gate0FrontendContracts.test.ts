import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LIBRARY_PAPERS_IMPORTED_EVENT,
  createImportedEventDeduper,
  emitLibraryPapersImported,
  type LibraryPapersImportedDetail,
} from '../src/features/literature/libraryEvents.ts';
import {
  DEFAULT_SETTINGS,
  EMPTY_BATCH_PROGRESS,
  getAutoParseAttemptKey,
  normalizeBatchProgress,
  normalizeReaderSettings,
  type BatchProgressState,
} from '../src/features/reader/readerShared.ts';
import {
  NOTE_EXTERNAL_DELETE_CONFLICT_EVENT,
  emitNoteExternalDeleteConflict,
  type ExternalDeleteResolutionAction,
  type ExternalDeletedDirtyNoteDraft,
  type NoteExternalDeleteConflictEventDetail,
} from '../src/features/notes/noteExternalDeleteContract.ts';
import {
  cancelMineruCloudParse,
  type MineruCloudParseOptions,
  type MineruCloudParseResult,
} from '../src/services/desktop.ts';

function withMockWindow<T>(
  fn: (ctx: {
    dispatched: Array<{ type: string; detail: unknown }>;
    invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }>;
  }) => Promise<T> | T,
  invokeImpl?: (cmd: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<T> {
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const previousWindow = (globalThis as Record<string, unknown>).window;
  const previousCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;

  class MockCustomEvent<D = unknown> {
    type: string;
    detail: D;
    constructor(type: string, init?: { detail?: D }) {
      this.type = type;
      this.detail = init?.detail as D;
    }
  }

  (globalThis as Record<string, unknown>).CustomEvent = MockCustomEvent;
  (globalThis as Record<string, unknown>).window = {
    dispatchEvent(event: { type: string; detail: unknown }) {
      dispatched.push({ type: event.type, detail: event.detail });
      return true;
    },
    paperquay: {
      async invoke(cmd: string, args: Record<string, unknown> = {}) {
        invokeCalls.push({ cmd, args });
        if (invokeImpl) {
          return invokeImpl(cmd, args);
        }
        return undefined;
      },
    },
  };

  return Promise.resolve()
    .then(() => fn({ dispatched, invokeCalls }))
    .finally(() => {
      if (previousWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = previousWindow;
      }
      if (previousCustomEvent === undefined) {
        delete (globalThis as Record<string, unknown>).CustomEvent;
      } else {
        (globalThis as Record<string, unknown>).CustomEvent = previousCustomEvent;
      }
    });
}

test('emitLibraryPapersImported generates unique eventIds, deduplicates paperIds, and skips empty batches', async () => {
  await withMockWindow(({ dispatched }) => {
    const empty = emitLibraryPapersImported({
      paperIds: ['', '   ', '\t'],
      source: 'local',
    });
    assert.equal(empty, null);
    assert.equal(dispatched.length, 0);

    const first = emitLibraryPapersImported({
      paperIds: [' p-1 ', 'p-2', 'p-1', '', ' p-2 ', 'p-3'],
      source: 'drop',
      timestamp: 1700000000000,
    });
    const second = emitLibraryPapersImported(['p-1', 'p-4', 'p-1'], 'zotero');

    assert.ok(first);
    assert.ok(second);
    assert.equal(LIBRARY_PAPERS_IMPORTED_EVENT, 'paperquay:library-papers-imported');
    assert.deepEqual(first.paperIds, ['p-1', 'p-2', 'p-3']);
    assert.equal(first.source, 'drop');
    assert.equal(first.timestamp, 1700000000000);
    assert.ok(first.eventId.length > 0);
    assert.notEqual(first.eventId, second.eventId);
    assert.deepEqual(second.paperIds, ['p-1', 'p-4']);
    assert.equal(second.source, 'zotero');

    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0].type, LIBRARY_PAPERS_IMPORTED_EVENT);
    assert.deepEqual(dispatched[0].detail as LibraryPapersImportedDetail, first);
    assert.equal(dispatched[1].type, LIBRARY_PAPERS_IMPORTED_EVENT);
    assert.deepEqual(dispatched[1].detail as LibraryPapersImportedDetail, second);
  });
});

test('createImportedEventDeduper deduplicates repeated eventIds with bounded FIFO eviction', () => {
  const deduper = createImportedEventDeduper(3);

  assert.equal(deduper.shouldProcess(''), false);
  assert.equal(deduper.shouldProcess('   '), false);
  assert.equal(deduper.shouldProcess(null), false);
  assert.equal(deduper.shouldProcess(undefined), false);

  assert.equal(deduper.shouldProcess('evt-1'), true);
  assert.equal(deduper.shouldProcess('evt-1'), false);
  assert.equal(deduper.shouldProcess(' evt-1 '), false);
  assert.equal(deduper.shouldProcess('evt-2'), true);
  assert.equal(deduper.shouldProcess('evt-3'), true);
  assert.equal(deduper.size, 3);
  assert.equal(deduper.has('evt-1'), true);

  // Adding evt-4 evicts the oldest entry (evt-1)
  assert.equal(deduper.shouldProcess('evt-4'), true);
  assert.equal(deduper.size, 3);
  assert.equal(deduper.has('evt-1'), false);
  assert.equal(deduper.has('evt-2'), true);
  assert.equal(deduper.has('evt-4'), true);

  deduper.clear();
  assert.equal(deduper.size, 0);
  assert.equal(deduper.shouldProcess('evt-4'), true);
});

test('EMPTY_BATCH_PROGRESS preserves legacy fields and supplies new default counters', () => {
  const legacyConsumer: BatchProgressState = EMPTY_BATCH_PROGRESS;
  assert.equal(legacyConsumer.running, false);
  assert.equal(legacyConsumer.paused, false);
  assert.equal(legacyConsumer.cancelRequested, false);
  assert.equal(legacyConsumer.total, 0);
  assert.equal(legacyConsumer.completed, 0);
  assert.equal(legacyConsumer.succeeded, 0);
  assert.equal(legacyConsumer.skipped, 0);
  assert.equal(legacyConsumer.failed, 0);
  assert.equal(legacyConsumer.currentLabel, '');
  assert.equal(EMPTY_BATCH_PROGRESS.queued, 0);
  assert.equal(EMPTY_BATCH_PROGRESS.inFlight, 0);
  assert.equal(EMPTY_BATCH_PROGRESS.cancelled, 0);
  assert.equal(EMPTY_BATCH_PROGRESS.lastError, undefined);

  // Existing callers constructing BatchProgressState without the new optional fields still type-check
  const legacyLiteral: BatchProgressState = {
    running: true,
    paused: false,
    cancelRequested: false,
    total: 5,
    completed: 2,
    succeeded: 1,
    skipped: 1,
    failed: 0,
    currentLabel: '2/5 Paper B',
  };
  const normalizedRunning = normalizeBatchProgress(legacyLiteral);
  assert.equal(normalizedRunning.queued, 3);
  assert.equal(normalizedRunning.inFlight, 0);
  assert.equal(normalizedRunning.cancelled, 0);
  assert.equal(
    normalizedRunning.succeeded +
      normalizedRunning.skipped +
      normalizedRunning.failed +
      normalizedRunning.cancelled +
      normalizedRunning.inFlight +
      normalizedRunning.queued,
    normalizedRunning.total,
  );
});

test('normalizeBatchProgress enforces terminal count conservation total === succeeded + skipped + failed + cancelled', () => {
  // Cancelled mid-batch without explicit cancelled count
  const cancelledMidBatch = normalizeBatchProgress({
    running: false,
    paused: true,
    cancelRequested: true,
    total: 10,
    completed: 4,
    succeeded: 2,
    skipped: 1,
    failed: 1,
    queued: 5,
    inFlight: 1,
    currentLabel: '4/10 Paper D',
    lastError: '  network timeout  ',
  });
  assert.equal(cancelledMidBatch.running, false);
  assert.equal(cancelledMidBatch.paused, false);
  assert.equal(cancelledMidBatch.queued, 0);
  assert.equal(cancelledMidBatch.inFlight, 0);
  assert.equal(cancelledMidBatch.cancelled, 6);
  assert.equal(
    cancelledMidBatch.succeeded +
      cancelledMidBatch.skipped +
      cancelledMidBatch.failed +
      cancelledMidBatch.cancelled,
    cancelledMidBatch.total,
  );
  assert.equal(cancelledMidBatch.lastError, 'network timeout');

  // Completed normally
  const finished = normalizeBatchProgress({
    running: false,
    paused: false,
    cancelRequested: false,
    total: 4,
    completed: 4,
    succeeded: 3,
    skipped: 1,
    failed: 0,
    currentLabel: '',
    lastError: '   ',
  });
  assert.equal(finished.cancelled, 0);
  assert.equal(
    finished.succeeded + finished.skipped + finished.failed + finished.cancelled,
    finished.total,
  );
  assert.equal(finished.lastError, undefined);

  // Explicit outcomes exceeding raw total expand total so conservation still holds
  const overflow = normalizeBatchProgress({
    running: false,
    total: 2,
    succeeded: 2,
    skipped: 1,
    failed: 1,
    cancelled: 1,
  });
  assert.equal(overflow.total, 5);
  assert.equal(overflow.cancelled, 1);
  assert.equal(
    overflow.succeeded + overflow.skipped + overflow.failed + overflow.cancelled,
    overflow.total,
  );

  // Active state with inFlight workers
  const active = normalizeBatchProgress({
    running: true,
    paused: false,
    cancelRequested: false,
    total: 8,
    completed: 2,
    succeeded: 2,
    skipped: 0,
    failed: 0,
    inFlight: 2,
    currentLabel: '3/8 Paper C',
  });
  assert.equal(active.inFlight, 2);
  assert.equal(active.queued, 4);
  assert.equal(active.cancelled, 0);
  assert.equal(
    active.succeeded + active.skipped + active.failed + active.cancelled + active.inFlight + active.queued,
    active.total,
  );
});

test('getAutoParseAttemptKey remains backward compatible and incorporates sourceRevision and primaryAttachmentId', () => {
  const baseKey = getAutoParseAttemptKey({
    workspaceId: 'native-library:paper-1',
    localPdfPath: 'C:\\vault\\paper-1.pdf',
  });
  const rev1Key = getAutoParseAttemptKey({
    workspaceId: 'native-library:paper-1',
    localPdfPath: 'C:\\vault\\paper-1.pdf',
    sourceRevision: 1,
    primaryAttachmentId: 'att-1',
  });
  const rev2Key = getAutoParseAttemptKey({
    workspaceId: 'native-library:paper-1',
    localPdfPath: 'C:\\vault\\paper-1.pdf',
    sourceRevision: 2,
    primaryAttachmentId: 'att-1',
  });
  const replacedAttachmentKey = getAutoParseAttemptKey(
    {
      workspaceId: 'native-library:paper-1',
      localPdfPath: 'C:\\vault\\paper-1.pdf',
      sourceRevision: 2,
      primaryAttachmentId: 'att-1',
    },
    { primaryAttachmentId: 'att-2' },
  );

  assert.notEqual(baseKey, rev1Key);
  assert.notEqual(rev1Key, rev2Key);
  assert.notEqual(rev2Key, replacedAttachmentKey);
});

test('ReaderSettings defaults and normalization include mcpAllowParallelWrite', () => {
  assert.equal(DEFAULT_SETTINGS.mcpAllowParallelWrite, false);
  assert.equal(normalizeReaderSettings({}).mcpAllowParallelWrite, false);
  assert.equal(normalizeReaderSettings({ mcpAllowParallelWrite: true }).mcpAllowParallelWrite, true);
  assert.equal(normalizeReaderSettings({ mcpAllowParallelWrite: false }).mcpAllowParallelWrite, false);
});

test('cancelMineruCloudParse wraps IPC invoke and desktop Mineru types include delivery/cancel fields', async () => {
  const sampleOptions: MineruCloudParseOptions = {
    pdfPath: 'paper.pdf',
    requestId: 'req-42',
  };
  const sampleResult: MineruCloudParseResult = {
    requestId: sampleOptions.requestId,
    batchId: 'b-1',
    dataId: 'd-1',
    fileName: 'paper.pdf',
    state: 'done',
    fullZipUrl: 'https://example.invalid/out.zip',
    contentJsonText: null,
    middleJsonText: null,
    markdownText: null,
    assetRootDir: 'C:\\cache\\paper',
    contentJsonPath: 'C:\\cache\\paper\\content_list_v2.json',
    middleJsonPath: null,
    markdownPath: null,
    layoutJsonPath: null,
    zipEntries: [],
    deliveredByPath: true,
    mergedContentBytes: 3_145_728,
    pageCount: 240,
    blockCount: 1820,
  };
  assert.equal(sampleResult.deliveredByPath, true);
  assert.equal(sampleResult.pageCount, 240);

  await withMockWindow(
    async ({ invokeCalls }) => {
      const emptyRes = await cancelMineruCloudParse('   ');
      assert.deepEqual(emptyRes, { ok: false, cancelled: false, requestId: '' });
      assert.equal(invokeCalls.length, 0);

      const res = await cancelMineruCloudParse(' req-42 ');
      assert.deepEqual(res, { ok: true, cancelled: true, requestId: 'req-42' });
      assert.deepEqual(invokeCalls, [
        { cmd: 'cancel_mineru_cloud_parse', args: { requestId: 'req-42' } },
      ]);
    },
    async (_cmd, args) => ({
      ok: true,
      cancelled: true,
      requestId: String(args.requestId),
    }),
  );
});

test('noteExternalDeleteContract exports event constant, resolution actions, and emits conflict drafts', async () => {
  const actions: ExternalDeleteResolutionAction[] = ['save-as-new', 'export-draft', 'discard'];
  assert.equal(actions.length, 3);
  assert.equal(NOTE_EXTERNAL_DELETE_CONFLICT_EVENT, 'paperquay:note-external-delete-conflict');

  const draft: ExternalDeletedDirtyNoteDraft = {
    noteId: 'note-1',
    title: 'Unsaved Draft',
    contentJson: { type: 'doc', content: [] },
    deletedAt: 1700000001234,
  };

  await withMockWindow(({ dispatched }) => {
    const emitted = emitNoteExternalDeleteConflict(draft, { sourceId: 'external-sync' });
    assert.deepEqual(emitted, { draft, sourceId: 'external-sync' });
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, NOTE_EXTERNAL_DELETE_CONFLICT_EVENT);
    assert.deepEqual(dispatched[0].detail as NoteExternalDeleteConflictEventDetail, emitted);
  });
});
