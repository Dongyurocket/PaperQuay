import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeLibraryWorkspaceItem } from '../src/features/reader/readerShared.ts';
import { computeReaderPathHotSync } from '../src/features/reader/readerPdfPathSync.ts';
import { createLibraryReadingWriter } from '../src/features/reader/libraryReadingProgress.ts';
import { isSideBySideTranslatedAttachment, resolvePaperPdfAttachment } from '../src/utils/libraryPaper.ts';
import type { LiteraturePaper } from '../src/types/library.ts';
import type { PaperHistoryRecord, WorkspaceItem } from '../src/types/reader.ts';
import {
  mapAnchorJump, attachmentHistory, canUseOriginal, matchesAttachment, selectReaderAttachment,
} from '../src/features/reader/readerAttachments.ts';

test('mapping selects the destination page and retains geometry only for exact matches', () => {
  const detail = { noteId: 'n', anchorId: 'a', blockId: 'old-block', pageIndex: 28,
    pdfLocation: { pageNumber: 29, boundingRect: { x: 1, y: 2, width: 3, height: 4 } } };
  const target = { attachmentId: 'new', pageNumber: 7, contentHash: 'hash', exact: false };
  const mapped = mapAnchorJump(detail, target);
  assert.equal(mapped.pageIndex, 6);
  assert.equal(mapped.blockId, null);
  assert.deepEqual(mapped.pdfLocation, { attachmentId: 'new', pageNumber: 7, contentHash: 'hash' });
  assert.deepEqual(mapAnchorJump(detail, { ...target, exact: true }).pdfLocation?.boundingRect, detail.pdfLocation.boundingRect);
  assert.equal(mapAnchorJump(detail, null), detail);
  assert.equal(detail.pageIndex, 28);
});

const attachments = ['old', 'new'].map(id => ({ id, kind: 'pdf', storedPath: id + '.pdf' }));
test('stored layout wins over the file name and only legacy basenames infer side by side', () => {
  const edition = { kind: 'translated-pdf', fileName: 'paper.pdf', storedPath: 'C:/library_sbs_files/paper.pdf', originalPath: null };
  assert.equal(isSideBySideTranslatedAttachment(edition), false);
  assert.equal(isSideBySideTranslatedAttachment({ ...edition, variant: ' Side-by-side ' }), true);
  assert.equal(isSideBySideTranslatedAttachment({ ...edition, fileName: 'paper_sbs.pdf' }), true);
  assert.equal(isSideBySideTranslatedAttachment({ ...edition, variant: 'default', fileName: 'paper_sbs.pdf' }), false);
});
test('explicit primary wins and null or dangling primary cannot open a historical file', () => {
  for (const id of ['new', null, 'gone']) {
    const paper = { attachments, primaryAttachmentId: id } as unknown as LiteraturePaper;
    assert.equal(resolvePaperPdfAttachment(paper)?.attachment.id, id === 'new' ? id : undefined);
  }
  assert.equal(resolvePaperPdfAttachment({ attachments } as LiteraturePaper)?.attachment.id, 'old');
});

const item = {
  source: 'native-library', workspaceId: 'native-library:p', itemKey: 'p',
  primaryAttachmentId: 'new', sourceRevision: 2, localPdfPath: 'new.pdf',
  pdfVariants: [
    { attachmentId: 'old', path: 'translated.pdf', role: 'Translated', name: 'old' },
    { attachmentId: 'new', path: 'new.pdf', role: 'Original', name: 'new' },
    { attachmentId: 'other', path: 'version.pdf', role: 'Version', name: 'other' },
    { attachmentId: 'extra', path: 'extra.pdf', role: 'Supplementary', name: 'extra' },
  ],
} as WorkspaceItem;

test('workspace keeps a translation readable with no primary and handles final removal', () => {
  const paper = {
    id: 'p', title: 'Test', authors: [], primaryAttachmentId: null, sourceRevision: 3,
    attachments: [{ id: 'old', fileName: 'translation.pdf', kind: 'translated-pdf', storedPath: 'translation.pdf' }],
  } as unknown as LiteraturePaper;
  const view = createNativeLibraryWorkspaceItem(paper)!;
  assert.equal(view.activeAttachmentId, 'old');
  assert.equal(view.primaryAttachmentId, null);
  assert.equal(canUseOriginal(view), false);
  assert.equal(createNativeLibraryWorkspaceItem({ ...paper, attachments: [] }), null);
});

test('new translation reusing the old path must not inherit the previous page', () => {
  const currentDocument = { ...item, activeAttachmentId: 'new' };
  const incomingDocument = { ...currentDocument,
    pdfVariants: item.pdfVariants!.map(entry => entry.attachmentId === 'old'
      ? { ...entry, attachmentId: 'replacement' } : entry) };
  const key = 'local:translated.pdf';
  const synced = computeReaderPathHotSync({
    currentDocument, incomingDocument, currentPdfPath: 'new.pdf',
    currentPdfSource: { kind: 'local-path', path: 'new.pdf' }, currentSummarySourceKey: '',
    scrollPositions: { [key]: { sourceKey: key, page: 29, top: 0, left: 0, pageOffsetTop: 0, updatedAt: 1 } },
    readingHeatmaps: {},
  });
  assert.equal(synced.nextScrollPositions[key], undefined);
  assert.equal(synced.nextScrollPositions['attachment:old']?.page, 29);
});

test('pending primary progress can be invalidated before the next revision', () => {
  const sent: number[] = [];
  const writer = createLibraryReadingWriter(async update => { sent.push(update.readingProgress!); });
  writer.record({ paperId: 'p', attachmentId: 'old', sourceRevision: 1, lastReadAt: 1, readingProgress: 1 });
  writer.discard();
  writer.record({ paperId: 'p', attachmentId: 'new', sourceRevision: 2, lastReadAt: 2, readingProgress: 0.1 });
  writer.flush();
  assert.deepEqual(sent, [0.1]);
});

test('temporary versions stay local and pause original work', () => {
  for (const id of ['old', 'other', 'extra']) {
    const view = selectReaderAttachment(item, id);
    assert.equal(view.activeAttachmentId, id);
    assert.equal(view.primaryAttachmentId, 'new');
    assert.equal(canUseOriginal(view), false);
  }
  assert.equal(canUseOriginal(selectReaderAttachment(item, 'removed')), true);
  assert.equal(canUseOriginal({ ...item, sourcePaused: true }), false);
  assert.equal(item.localPdfPath, 'new.pdf');
});

test('29-page history follows attachment across role change and relocation, never path reuse', () => {
  const history = {
    document: { ...item, primaryAttachmentId: 'old', sourceRevision: 1,
      pdfVariants: [{ attachmentId: 'old', path: 'new.pdf' }] },
    pdfScrollPositions: { 'local:new.pdf': { page: 29, sourceKey: 'local:new.pdf' } },
    pdfReadingHeatmaps: { 'local:new.pdf': { totalMs: 900, sourceKey: 'local:new.pdf' } },
  } as unknown as PaperHistoryRecord;
  const restored = attachmentHistory(history, item);
  assert.equal(restored.pdfScrollPositions['local:new.pdf'], undefined);
  assert.equal(restored.pdfReadingHeatmaps['local:new.pdf'], undefined);
  assert.equal(restored.pdfScrollPositions['local:translated.pdf']?.page, 29);
  assert.equal(restored.pdfReadingHeatmaps['local:translated.pdf']?.totalMs, 900);
  assert.equal(matchesAttachment(item, { attachmentId: 'old' }), false);
  assert.equal(matchesAttachment(selectReaderAttachment(item, 'old'), { attachmentId: 'old' }), true);
  assert.equal(matchesAttachment(item, {}), false);
});

test('native projection refreshes metadata without replacing the PDF source or view state', () => {
  const paper = {
    id: 'p', title: 'Test', authors: [], primaryAttachmentId: 'primary',
    attachments: [
      { id: 'primary', kind: 'pdf', storedPath: 'original.pdf', fileName: 'original.pdf' },
      { id: 'translated', kind: 'translated-pdf', storedPath: 'copy.pdf', fileName: 'copy.pdf', language: 'und' },
    ],
  } as unknown as LiteraturePaper;
  const document = createNativeLibraryWorkspaceItem(paper)!;
  const incoming = createNativeLibraryWorkspaceItem({ ...paper, attachments: paper.attachments.map(attachment =>
    attachment.id === 'translated' ? { ...attachment, language: 'zh-CN', variant: 'sbs' } : attachment) })!;
  assert.equal(incoming.translatedAttachmentId, 'translated');
  for (const id of ['primary', 'translated']) {
    const currentDocument = selectReaderAttachment(document, id);
    const incomingDocument = selectReaderAttachment(incoming, id);
    const path = currentDocument.localPdfPath!;
    const source = { kind: 'local-path' as const, path };
    const scrollPositions = { ['local:' + path]: { sourceKey: 'local:' + path, page: 6, top: 12, left: 0, pageOffsetTop: 0, updatedAt: 1 } };
    const sync = computeReaderPathHotSync({ currentDocument, incomingDocument, currentPdfPath: path,
      currentPdfSource: source, currentSummarySourceKey: 'summary', scrollPositions, readingHeatmaps: {} });
    assert.ok(sync.changed);
    assert.equal(sync.nextDocument.pdfVariants?.find(v => v.attachmentId === 'translated')?.language, 'zh-CN');
    assert.equal(sync.nextPdfSource, source);
    assert.equal(sync.nextPdfPath, path);
    assert.equal(sync.nextScrollPositions, scrollPositions);
    assert.equal(sync.nextSummarySourceKey, 'summary');
    assert.deepEqual(sync.pathMap, {});
  }
});
