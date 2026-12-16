import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeReaderPathHotSync,
  remapPaperHistoryRecordPaths,
  resolveTranslatedPanePageState,
} from '../src/features/reader/readerPdfPathSync.ts';
import type { PaperHistoryRecord, WorkspaceItem } from '../src/types/reader';

function makeWorkspaceItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    workspaceId: 'native-library:paper-1',
    itemKey: 'paper-1',
    source: 'native-library',
    title: 'Aeroacoustic Optimization',
    year: '2026',
    itemType: 'journalArticle',
    groupKey: 'native-library:paper-1',
    creators: '',
    localPdfPath: 'C:\\Papers\\messy_orig.pdf',
    translatedPdfPath: 'C:\\Papers\\translated-pdfs\\retainpdf-123456.pdf',
    attachmentFilename: 'messy_orig.pdf',
    ...overrides,
  };
}

function makeHistoryRecord(): PaperHistoryRecord {
  const doc = makeWorkspaceItem();
  return {
    version: 6,
    workspaceId: doc.workspaceId,
    document: doc,
    lastOpenedAt: 1000,
    lastUpdatedAt: 2000,
    lastPdfPath: 'C:\\Papers\\messy_orig.pdf',
    pdfScrollPositions: {
      'local:C:\\Papers\\messy_orig.pdf': {
        sourceKey: 'local:C:\\Papers\\messy_orig.pdf',
        page: 7,
        top: 420,
        left: 0,
        pageOffsetTop: 0,
        updatedAt: 2000,
      },
    },
    pdfReadingHeatmaps: {
      'local:C:\\Papers\\messy_orig.pdf': {
        sourceKey: 'local:C:\\Papers\\messy_orig.pdf',
        bins: [10, 20, 30],
        totalMs: 60000,
        updatedAt: 2000,
      },
    },
    lastMineruPath: 'C:\\Mineru\\doc-1\\content_list_v2.json',
    lastActiveBlockId: 'b-1',
    workspaceStage: 'reading',
    readingViewMode: 'pdf-compare',
    selectedQaPresetId: 'default',
    selectedQaSessionId: 's-1',
    paperSummary: null,
    paperSummarySourceKey: 'native-library:paper-1::pdf-text::local:C:\\Papers\\messy_orig.pdf',
    workspaceNoteMarkdown: '',
    annotations: [],
    qaSessions: [
      {
        id: 's-1',
        title: 'Chat',
        createdAt: 1000,
        updatedAt: 2000,
        messages: [
          {
            id: 'm-1',
            role: 'user',
            content: 'Explain Fig 3',
            createdAt: 1000,
            attachments: [
              {
                id: 'a-1',
                kind: 'file',
                name: 'messy_orig.pdf',
                mimeType: 'application/pdf',
                size: 1024,
                filePath: 'C:\\Papers\\messy_orig.pdf',
              },
            ],
          },
        ],
      },
    ],
  };
}

test('remapPaperHistoryRecordPaths migrates original, translated, scroll, heatmap, summary and chat paths case-insensitively on Windows', () => {
  const original = makeHistoryRecord();
  const pathMap = {
    'c:/papers/messy_orig.pdf': 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf',
    'C:\\Papers\\translated-pdfs\\retainpdf-123456.pdf':
      'C:\\Papers\\translated-pdfs\\2026_Zhang_Aeroacoustic_Optimization_zh-CN.pdf',
  };

  const { record, changed } = remapPaperHistoryRecordPaths(original, pathMap);
  assert.equal(changed, true);
  assert.equal(record.document.localPdfPath, 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf');
  assert.equal(
    record.document.translatedPdfPath,
    'C:\\Papers\\translated-pdfs\\2026_Zhang_Aeroacoustic_Optimization_zh-CN.pdf',
  );
  assert.equal(record.lastPdfPath, 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf');
  assert.equal(
    record.pdfScrollPositions['local:C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf']?.page,
    7,
  );
  assert.equal(
    record.pdfScrollPositions['local:C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf']?.sourceKey,
    'local:C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf',
  );
  assert.equal(
    record.pdfReadingHeatmaps['local:C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf']?.totalMs,
    60000,
  );
  assert.equal(
    record.paperSummarySourceKey,
    'native-library:paper-1::pdf-text::local:C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf',
  );
  assert.equal(
    record.qaSessions[0].messages[0].attachments?.[0].filePath,
    'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf',
  );

  // 幂等性：再次应用相同映射不再产生变更
  const second = remapPaperHistoryRecordPaths(record, pathMap);
  assert.equal(second.changed, false);
});

test('computeReaderPathHotSync migrates active original and translated PDF paths without losing reading state', () => {
  const currentDocument = makeWorkspaceItem();
  const incomingDocument = makeWorkspaceItem({
    localPdfPath: 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf',
    translatedPdfPath: 'C:\\Papers\\translated-pdfs\\2026_Zhang_Aeroacoustic_Optimization_zh-CN.pdf',
    attachmentFilename: '2026_Zhang_Aeroacoustic_Optimization.pdf',
  });

  const synced = computeReaderPathHotSync({
    currentDocument,
    incomingDocument,
    currentPdfPath: 'C:\\Papers\\messy_orig.pdf',
    currentPdfSource: { kind: 'local-path', path: 'C:\\Papers\\messy_orig.pdf' },
    currentSummarySourceKey: 'native-library:paper-1::pdf-text::local:C:\\Papers\\messy_orig.pdf',
    scrollPositions: {
      'local:C:\\Papers\\messy_orig.pdf': {
        sourceKey: 'local:C:\\Papers\\messy_orig.pdf',
        page: 5,
        top: 180,
        left: 0,
        pageOffsetTop: 0,
        updatedAt: 5000,
      },
    },
    readingHeatmaps: {
      'local:C:\\Papers\\messy_orig.pdf': {
        sourceKey: 'local:C:\\Papers\\messy_orig.pdf',
        bins: [3, 4],
        totalMs: 7,
        updatedAt: 5000,
      },
    },
  });

  assert.equal(synced.changed, true);
  assert.equal(synced.nextDocument.localPdfPath, 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf');
  assert.equal(
    synced.nextDocument.translatedPdfPath,
    'C:\\Papers\\translated-pdfs\\2026_Zhang_Aeroacoustic_Optimization_zh-CN.pdf',
  );
  assert.equal(synced.nextPdfPath, 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf');
  assert.deepEqual(synced.nextPdfSource, {
    kind: 'local-path',
    path: 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf',
  });
  assert.equal(
    synced.nextScrollPositions['local:C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf']?.page,
    5,
  );
  assert.equal(
    synced.nextReadingHeatmaps['local:C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf']?.totalMs,
    7,
  );

  // 若用户正在查看批注副本 PDF（非原版路径），不强行切回原版，仅更新 document 指针
  const annotatedView = computeReaderPathHotSync({
    currentDocument,
    incomingDocument,
    currentPdfPath: 'C:\\Mineru\\doc-1\\annotated.pdf',
    currentPdfSource: { kind: 'local-path', path: 'C:\\Mineru\\doc-1\\annotated.pdf' },
    currentSummarySourceKey: '',
    scrollPositions: {},
    readingHeatmaps: {},
  });
  assert.equal(annotatedView.changed, true);
  assert.equal(annotatedView.nextPdfPath, 'C:\\Mineru\\doc-1\\annotated.pdf');
  assert.equal(annotatedView.nextDocument.localPdfPath, 'C:\\Papers\\2026_Zhang_Aeroacoustic_Optimization.pdf');
});

test('resolveTranslatedPanePageState preserves page on same-paper rename and resets on paper switch or detach', () => {
  // 同文献译版改名：保持第 4 页
  assert.equal(
    resolveTranslatedPanePageState({
      workspaceKey: 'native-library:paper-1',
      translatedPdfPath: 'C:\\Papers\\translated-pdfs\\new_zh-CN.pdf',
      snapshotWorkspaceKey: 'native-library:paper-1',
      snapshotPath: 'C:\\Papers\\translated-pdfs\\old_zh-CN.pdf',
      snapshotValue: 4,
      fallback: 1,
    }),
    4,
  );

  // 切换到另一篇文献：重置为第 1 页
  assert.equal(
    resolveTranslatedPanePageState({
      workspaceKey: 'native-library:paper-2',
      translatedPdfPath: 'C:\\Papers\\translated-pdfs\\paper2_zh-CN.pdf',
      snapshotWorkspaceKey: 'native-library:paper-1',
      snapshotPath: 'C:\\Papers\\translated-pdfs\\old_zh-CN.pdf',
      snapshotValue: 4,
      fallback: 1,
    }),
    1,
  );

  // 移除译版：重置
  assert.equal(
    resolveTranslatedPanePageState({
      workspaceKey: 'native-library:paper-1',
      translatedPdfPath: '',
      snapshotWorkspaceKey: 'native-library:paper-1',
      snapshotPath: 'C:\\Papers\\translated-pdfs\\old_zh-CN.pdf',
      snapshotValue: 4,
      fallback: 1,
    }),
    1,
  );
});

test('remapPaperHistoryRecordPaths and computeReaderPathHotSync remap pdfVariants paths and basenames', () => {
  const pathMap = {
    'C:\\Papers\\messy_orig.pdf': 'C:\\Papers\\2026_Zhang_Aero.pdf',
    'C:\\Papers\\translated-pdfs\\retainpdf-abc.pdf': 'C:\\Papers\\translated-pdfs\\2026_Zhang_Aero_zh-CN.pdf',
  };
  const doc = makeWorkspaceItem({
    pdfVariants: [
      { path: 'C:\\Papers\\messy_orig.pdf', name: 'messy_orig.pdf', role: 'Original' },
      { path: 'C:\\Papers\\translated-pdfs\\retainpdf-abc.pdf', name: 'retainpdf-abc.pdf', role: 'Translated · zh-CN' },
    ],
  });
  const record: PaperHistoryRecord = {
    version: 6,
    workspaceId: doc.workspaceId,
    document: doc,
    lastOpenedAt: 1000,
    lastUpdatedAt: 2000,
    lastPdfPath: 'C:\\Papers\\messy_orig.pdf',
    pdfScrollPositions: {},
    pdfReadingHeatmaps: {},
    lastMineruPath: '',
    lastActiveBlockId: null,
    workspaceStage: 'reading',
    readingViewMode: 'pdf-compare',
    selectedQaPresetId: 'default',
    selectedQaSessionId: '',
    paperSummary: null,
    paperSummarySourceKey: '',
    workspaceNoteMarkdown: '',
    annotations: [],
    qaSessions: [],
  };

  const remapped = remapPaperHistoryRecordPaths(record, pathMap);
  assert.equal(remapped.changed, true);
  assert.equal(remapped.record.document.attachmentFilename, '2026_Zhang_Aero.pdf');
  assert.deepEqual(remapped.record.document.pdfVariants, [
    { path: 'C:\\Papers\\2026_Zhang_Aero.pdf', name: '2026_Zhang_Aero.pdf', role: 'Original' },
    { path: 'C:\\Papers\\translated-pdfs\\2026_Zhang_Aero_zh-CN.pdf', name: '2026_Zhang_Aero_zh-CN.pdf', role: 'Translated · zh-CN' },
  ]);

  const synced = computeReaderPathHotSync({
    currentDocument: doc,
    incomingDocument: remapped.record.document,
    currentPdfPath: 'C:\\Papers\\messy_orig.pdf',
    currentPdfSource: { kind: 'local-path', path: 'C:\\Papers\\messy_orig.pdf' },
    currentSummarySourceKey: '',
    scrollPositions: {},
    readingHeatmaps: {},
  });
  assert.equal(synced.changed, true);
  assert.deepEqual(synced.nextDocument.pdfVariants, remapped.record.document.pdfVariants);
});
