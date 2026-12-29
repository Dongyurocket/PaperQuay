import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VERSION_TAG_PRESETS,
  rebuildRequested,
  resolveEffectiveIndexStatus,
  runRebuildSteps,
  attachmentDraft,
  confirmedChange,
  primaryPdf,
} from '../src/features/literature/attachmentChange.ts';
import type { AttachmentChangePreview, LiteratureAttachment, LiteraturePaper } from '../src/types/library.ts';

const original = { id: 'o', kind: 'pdf', paperId: 'p' } as LiteratureAttachment;
const translation = { ...original, id: 't', kind: 'translated-pdf', language: 'en', variant: 'default' };
const paper = { id: 'p', attachments: [translation, original], updatedAt: 5 } as LiteraturePaper;

test('explicit null primary wins over legacy order and swap only promotes the selected translation', () => {
  assert.equal(primaryPdf(paper), original);
  const paused = { ...paper, primaryAttachmentId: null };
  assert.equal(primaryPdf(paused), undefined);
  assert.deepEqual(attachmentDraft(paused, 'swap', translation), {
    paperId: 'p', action: 'swap', attachmentId: 't', originalAttachmentId: null,
  });
  assert.equal(attachmentDraft(paper, 'swap', translation).originalAttachmentId, 'o');
});

test('replacement copies and detaches by default, removal never implies deletion', () => {
  assert.deepEqual(attachmentDraft(paper, 'replace', original), {
    paperId: 'p', action: 'replace', attachmentId: 'o', importMode: 'copy', oldDisposition: 'detach',
  });
  for (const kind of ['pdf', 'translated-pdf', 'version-pdf', 'supplementary-pdf']) {
    assert.deepEqual(attachmentDraft(paper, 'remove', { ...original, kind }), {
      action: 'remove', attachmentId: 'o', paperId: 'p', deleteFile: false,
    });
  }
  assert.equal(attachmentDraft(paper, 'demote', original).attachmentId, 'o');
  const version = { ...original, id: 'v', kind: 'version-pdf' };
  assert.equal(attachmentDraft(paper, 'set-primary', version).originalAttachmentId, 'o');
  assert.equal(attachmentDraft({ ...paper, primaryAttachmentId: null }, 'set-primary', version).originalAttachmentId, null);
  assert.equal(attachmentDraft(paper, 'replace-translation', translation).variant, 'standard');
  assert.equal(attachmentDraft(paper, 'update-translation', translation).language, 'en');
  assert.equal(attachmentDraft(paper, 'attach-version').importMode, 'copy');
  assert.equal(attachmentDraft(paper, 'attach-supplementary').importMode, 'copy');
  assert.equal(attachmentDraft(paper, 'relocate', original).importMode, undefined);
  assert.deepEqual([...VERSION_TAG_PRESETS], ['preprint', 'accepted', 'published', 'revised', 'unknown']);
});

test('confirmation binds the reviewed input, rejects blocks and stale previews, and reuses its request ID', () => {
  const request = attachmentDraft(paper, 'remove', original);
  const preview = { paperId: 'p', action: 'remove', blockedReasons: [], expectedUpdatedAt: 5, previewVersion: 'v1' } as unknown as AttachmentChangePreview;
  const commit = confirmedChange(request, preview, paper.updatedAt);
  assert.ok(commit?.requestId);
  assert.equal(commit.previewVersion, 'v1');
  assert.equal(commit.deleteFile, false);
  request.deleteFile = true;
  assert.equal(commit.deleteFile, false);
  assert.equal(confirmedChange(request, preview, 6), null);
  assert.equal(confirmedChange(request, { ...preview, blockedReasons: ['shared'] }, 5), null);
  assert.equal(confirmedChange(request, { ...preview, paperId: 'other' }, 5), null);
  assert.equal(confirmedChange(request, { ...preview, action: 'swap' }, 5), null);
});

test('Contract 5 rebuild needs explicit consent and rebuild-not-started receipt, never legacy rebuild-requested', async () => {
  assert.equal(rebuildRequested(undefined, 'rebuild-not-started'), false);
  assert.equal(rebuildRequested(false, 'rebuild-not-started'), false);
  assert.equal(rebuildRequested(true, 'rebuild-requested'), false);
  assert.equal(rebuildRequested(true, 'excluded'), false);
  assert.equal(rebuildRequested(true, 'paused'), false);
  assert.equal(rebuildRequested(true, 'rebuild-queued'), false);
  assert.equal(rebuildRequested(true, 'rebuild-running'), false);
  assert.equal(rebuildRequested(true, 'rebuild-succeeded'), false);
  assert.equal(rebuildRequested(true, 'rebuild-failed'), false);
  assert.equal(rebuildRequested(true, 'rebuild-not-started'), true);
  assert.equal(
    rebuildRequested(true, {
      indexStatus: 'rebuild-not-started',
      rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' },
    }),
    true,
  );
  assert.equal(
    rebuildRequested(true, {
      indexStatus: 'rebuild-not-started',
      rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'RUNNER_REJECTED' },
    }),
    false,
  );
  assert.equal(
    rebuildRequested(true, {
      indexStatus: 'rebuild-queued',
      rebuild: { requested: true, status: 'queued', taskId: 'task-1', reason: null },
    }),
    false,
  );

  assert.equal(
    resolveEffectiveIndexStatus({
      operationId: 'op-1',
      indexStatus: 'rebuild-not-started',
      rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' },
    }),
    'rebuild-not-started',
  );
  assert.equal(
    resolveEffectiveIndexStatus(
      {
        operationId: 'op-1',
        indexStatus: 'rebuild-not-started',
        rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' },
      },
      { running: true, status: 'running', operationId: 'op-1' },
    ),
    'rebuild-running',
  );
  assert.equal(
    resolveEffectiveIndexStatus(
      {
        operationId: 'op-1',
        indexStatus: 'rebuild-not-started',
        rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' },
      },
      { running: false, status: 'succeeded', operationId: 'op-1' },
    ),
    'rebuild-succeeded',
  );
  assert.equal(
    resolveEffectiveIndexStatus({
      operationId: 'op-2',
      indexStatus: 'rebuild-failed',
      rebuild: { requested: true, status: 'failed', taskId: 'task-2', reason: 'MINERU_TIMEOUT' },
    }),
    'rebuild-failed',
  );

  const calls: string[] = [];
  const steps = [
    async () => { calls.push('parse'); },
    async () => {
      calls.push('index');
      if (calls.length === 2) throw new Error('offline');
    },
  ];
  await assert.rejects(runRebuildSteps(steps), /offline/);
  await runRebuildSteps(steps);
  await runRebuildSteps(steps);
  assert.deepEqual(calls, ['parse', 'index', 'index']);
});
