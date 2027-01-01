import { useCallback, useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { attachmentHistory, attachmentSource, canUseOriginal, matchesAttachment } from '../readerAttachments';
import { useLibraryReadingTracking } from '../useLibraryReadingTracking';
import type { PdfReadingHeatmap, PdfScrollPosition, PdfSource, PositionedMineruBlock } from '../../../types/reader';
import {
  isQaSessionsMigratedToSqlite,
  loadPaperHistory,
  PAPER_READING_HEATMAP_UPDATED_EVENT,
  savePaperHistory,
} from '../../../utils/paperHistory';
import { PERF_TRACE_NAMES, perfMark } from '../../../utils/perfTrace';
import { getPdfSourceSignature } from '../../pdf/pdfDocumentSource';
import { clampPaneRatio, PANE_RATIO_STORAGE_KEY } from '../documentReaderShared';
import { stripEmptyAssistantMessages } from '../documentReaderQaSessions';
import {
  restorePdfSourceHistory,
  upsertRecentPdfReadingHeatmap,
  upsertRecentPdfScrollPosition,
} from '../documentReaderHistory';
import type { ReaderTabState } from './readerTabContext';

const HISTORY_SAVE_DEBOUNCE_MS = 800;

type HistoryAndLayoutOptions = {
  pdfScrollSourceKey: string;
  pdfPageCount: number;
  pdfScrollPosition: PdfScrollPosition | null;
  effectiveReadingHeatmaps: Record<string, PdfReadingHeatmap>;
  blockById: Map<string, PositionedMineruBlock>;
};

export function useReaderHistoryAndLayout(state: ReaderTabState, options: HistoryAndLayoutOptions) {
  const {
    currentDocument, document, isActive, pdfSource, annotations, pdfScrollPositionsRef,
    pdfReadingHeatmapsRef, qaHistoryReadyWorkspaceRef, paperOpenedAtRef, pdfPath, mineruPath,
    activeBlockId, workspaceStage, readingViewMode, selectedQaPresetIdRef, selectedQaSessionIdRef,
    paperSummary, paperSummarySourceKey, qaSessionsRef, forceSaveCurrentPaperHistoryRef, layoutRef,
    latestPaneWidthRatioRef, setLeftPaneWidthRatio, setStatusMessage, lRef, restoredHistoryRef,
    pendingHistoryActiveBlockIdRef, setAnnotations, setReadingViewMode, setWorkspaceStage,
    setPaperSummary, setPaperSummarySourceKey, flatBlocks, setActiveBlockId, setBlockScrollSignal,
    qaSessions, selectedQaPresetId, selectedQaSessionId, startSplitResize, setIsDraggingSplitter,
  } = state;
  const {
    pdfScrollSourceKey, pdfPageCount, pdfScrollPosition, effectiveReadingHeatmaps, blockById,
  } = options;
  const recordLibraryReadingPosition = useLibraryReadingTracking({
      document: currentDocument,
      expectedWorkspaceId: document.workspaceId,
      active: isActive && Boolean(pdfSource),
      sourceKey: pdfScrollSourceKey,
      pageCount: pdfPageCount,
      position: pdfScrollPosition,
    });
  const pdfReadingHeatmap = pdfScrollSourceKey
      ? effectiveReadingHeatmaps[pdfScrollSourceKey] ?? null
      : null;
  const sessionClosed = useRef(false);
  const hiddenAnnotations = useRef<typeof annotations>([]);
  const restoredAnnotations = useRef(false);
  const historySaveTimerRef = useRef<number | null>(null);
  const pendingHistorySaveRef = useRef<{
    pdfScrollPositions: Record<string, PdfScrollPosition>;
    pdfReadingHeatmaps: Record<string, PdfReadingHeatmap>;
  } | null>(null);
  const writePaperHistorySnapshotRef = useRef<
    (
      nextPdfScrollPositions?: Record<string, PdfScrollPosition>,
      nextPdfReadingHeatmaps?: Record<string, PdfReadingHeatmap>,
      force?: boolean,
    ) => void
  >(() => undefined);
  const writeCurrentPaperHistoryNow = useCallback(
      (
        nextPdfScrollPositions = pdfScrollPositionsRef.current,
        nextPdfReadingHeatmaps = pdfReadingHeatmapsRef.current,
        force = false,
      ) => {
        if (
          sessionClosed.current ||
          (!isActive && !force) ||
          (currentDocument.activeAttachmentId && !restoredAnnotations.current) ||
          !currentDocument.workspaceId ||
          !pdfSource ||
          qaHistoryReadyWorkspaceRef.current !== currentDocument.workspaceId
        ) {
          return;
        }

        // 迁移到 SQLite 后，savePaperHistory 会自动剥离 qaSessions，仅在 localStorage 保留阅读位置/批注/选中 ID 等轻态状态。
        perfMark(PERF_TRACE_NAMES.HISTORY_SAVE_FLUSH);
        savePaperHistory({
          version: 6,
          workspaceId: currentDocument.workspaceId,
          document: currentDocument,
          lastOpenedAt: paperOpenedAtRef.current,
          lastUpdatedAt: Date.now(),
          lastPdfPath:
            pdfPath || (pdfSource.kind === 'local-path' ? pdfSource.path : ''),
          pdfScrollPositions: nextPdfScrollPositions,
          pdfReadingHeatmaps: nextPdfReadingHeatmaps,
          lastMineruPath: mineruPath,
          lastActiveBlockId: activeBlockId,
          workspaceStage,
          readingViewMode,
          selectedQaPresetId: selectedQaPresetIdRef.current,
          selectedQaSessionId: selectedQaSessionIdRef.current || null,
          paperSummary,
          paperSummarySourceKey,
          workspaceNoteMarkdown: '',
          annotations: [...hiddenAnnotations.current, ...annotations],
          qaSessions: stripEmptyAssistantMessages(qaSessionsRef.current),
        }, {
          persistQaSessions: !isQaSessionsMigratedToSqlite(),
        });
      },
      [
        activeBlockId,
        annotations,
        currentDocument,
        isActive,
        mineruPath,
        paperOpenedAtRef,
        paperSummary,
        paperSummarySourceKey,
        pdfPath,
        pdfReadingHeatmapsRef,
        pdfScrollPositionsRef,
        pdfSource,
        qaHistoryReadyWorkspaceRef,
        qaSessionsRef,
        readingViewMode,
        selectedQaPresetIdRef,
        selectedQaSessionIdRef,
        workspaceStage,
      ],
    );
  writePaperHistorySnapshotRef.current = writeCurrentPaperHistoryNow;
  const flushCurrentPaperHistory = useCallback(
      (force = true) => {
        if (historySaveTimerRef.current !== null) {
          window.clearTimeout(historySaveTimerRef.current);
          historySaveTimerRef.current = null;
        }
        const pending = pendingHistorySaveRef.current;
        pendingHistorySaveRef.current = null;
        writePaperHistorySnapshotRef.current(
          pending?.pdfScrollPositions ?? pdfScrollPositionsRef.current,
          pending?.pdfReadingHeatmaps ?? pdfReadingHeatmapsRef.current,
          force,
        );
      },
      [pdfReadingHeatmapsRef, pdfScrollPositionsRef],
    );
  const saveCurrentPaperHistory = useCallback(
      (
        nextPdfScrollPositions = pdfScrollPositionsRef.current,
        nextPdfReadingHeatmaps = pdfReadingHeatmapsRef.current,
        force = false,
      ) => {
        if (force) {
          if (historySaveTimerRef.current !== null) {
            window.clearTimeout(historySaveTimerRef.current);
            historySaveTimerRef.current = null;
          }
          pendingHistorySaveRef.current = null;
          writeCurrentPaperHistoryNow(nextPdfScrollPositions, nextPdfReadingHeatmaps, true);
          return;
        }

        // 高频滚动与块点击合并为 800 ms 尾随防抖落盘，避免每次交互同步 JSON.stringify 300 条索引。
        pendingHistorySaveRef.current = {
          pdfScrollPositions: nextPdfScrollPositions,
          pdfReadingHeatmaps: nextPdfReadingHeatmaps,
        };
        if (historySaveTimerRef.current !== null) {
          window.clearTimeout(historySaveTimerRef.current);
        }
        historySaveTimerRef.current = window.setTimeout(() => {
          historySaveTimerRef.current = null;
          const pending = pendingHistorySaveRef.current;
          pendingHistorySaveRef.current = null;
          writePaperHistorySnapshotRef.current(
            pending?.pdfScrollPositions ?? pdfScrollPositionsRef.current,
            pending?.pdfReadingHeatmaps ?? pdfReadingHeatmapsRef.current,
            false,
          );
        }, HISTORY_SAVE_DEBOUNCE_MS);
      },
      [pdfReadingHeatmapsRef, pdfScrollPositionsRef, writeCurrentPaperHistoryNow],
    );
  forceSaveCurrentPaperHistoryRef.current = () => {
      flushCurrentPaperHistory(true);
    };
  const handlePdfScrollPositionChange = useCallback((position: PdfScrollPosition) => {
      if (sessionClosed.current) return;
      recordLibraryReadingPosition(position);
      const next = upsertRecentPdfScrollPosition(pdfScrollPositionsRef.current, position);

      if (!next) {
        return;
      }

      pdfScrollPositionsRef.current = next;
      saveCurrentPaperHistory(next, pdfReadingHeatmapsRef.current);
    }, [pdfReadingHeatmapsRef, pdfScrollPositionsRef, recordLibraryReadingPosition, saveCurrentPaperHistory]);
  const handlePdfReadingHeatmapChange = useCallback((heatmap: PdfReadingHeatmap) => {
      if (sessionClosed.current) return;
      const next = upsertRecentPdfReadingHeatmap(pdfReadingHeatmapsRef.current, heatmap);

      if (!next) {
        return;
      }

      pdfReadingHeatmapsRef.current = next;
      saveCurrentPaperHistory(pdfScrollPositionsRef.current, next);
      window.dispatchEvent(
        new CustomEvent(PAPER_READING_HEATMAP_UPDATED_EVENT, {
          detail: {
            workspaceId: currentDocument.workspaceId,
            sourceKey: heatmap.sourceKey,
          },
        }),
      );
    }, [currentDocument.workspaceId, pdfReadingHeatmapsRef, pdfScrollPositionsRef, saveCurrentPaperHistory]);
  const persistPaneWidthRatio = useCallback((ratio: number) => {
      const layoutRoot = layoutRef.current;
      layoutRoot?.style.setProperty(
        '--reader-left-ratio',
        `${(ratio * 100).toFixed(4)}%`,
      );
      layoutRoot?.style.removeProperty('--reader-left-preview');
      layoutRoot?.querySelector<HTMLElement>('.reader-left-pane')
        ?.style.removeProperty('--reader-left-preview');
      latestPaneWidthRatioRef.current = ratio;
      setLeftPaneWidthRatio(ratio);
      // 只在比例确定时写一次，避免拖动过程中每帧同步写 localStorage。
      try {
        localStorage.setItem(PANE_RATIO_STORAGE_KEY, String(ratio));
      } catch {
      }
    }, [latestPaneWidthRatioRef, layoutRef, setLeftPaneWidthRatio]);
  const resetLayout = useCallback(() => {
      persistPaneWidthRatio(0.5);
      setStatusMessage(lRef.current('已重置为默认布局', 'Restored the default layout'));
    }, [lRef, persistPaneWidthRatio, setStatusMessage]);
  const restorePdfScrollPositionsForSource = useCallback(
      (workspaceId: string, source: Exclude<PdfSource, null>, fallback: string) => {
        const history = loadPaperHistory(workspaceId);
        const sourceKey = getPdfSourceSignature(source, fallback || workspaceId);
        const nextHistory = document.activeAttachmentId
          ? attachmentHistory(history, document)
          : restorePdfSourceHistory(history, sourceKey);

        pdfScrollPositionsRef.current = nextHistory.pdfScrollPositions;
        pdfReadingHeatmapsRef.current = nextHistory.pdfReadingHeatmaps;
      },
      [document, pdfReadingHeatmapsRef, pdfScrollPositionsRef],
    );
  useEffect(() => {
    if (!currentDocument.workspaceId || !pdfSource) {
      return;
    }

    if (restoredHistoryRef.current === currentDocument.workspaceId) {
      return;
    }

    restoredHistoryRef.current = currentDocument.workspaceId;
    const history = loadPaperHistory(currentDocument.workspaceId);

    paperOpenedAtRef.current = history?.lastOpenedAt ?? Date.now();
    const sameSource = canUseOriginal(currentDocument) &&
      (!currentDocument.activeAttachmentId ||
        ((history?.document?.sourceRevision ?? 0) === (currentDocument.sourceRevision ?? 0) &&
         (!history?.document?.activeAttachmentId || history.document.activeAttachmentId === currentDocument.activeAttachmentId)));
    pendingHistoryActiveBlockIdRef.current = sameSource ? history?.lastActiveBlockId ?? null : null;
    const saved = (history?.annotations ?? []).map(annotation => {
      if (annotation.attachmentId || !currentDocument.activeAttachmentId) return annotation;
      const source = history?.document?.activeAttachmentId ? history.document : currentDocument;
      if (!matchesAttachment(source, annotation)) return annotation;
      return { ...annotation, ...attachmentSource(source) };
    });
    hiddenAnnotations.current = saved.filter(annotation => !matchesAttachment(currentDocument, annotation));
    setAnnotations(saved.filter(annotation => matchesAttachment(currentDocument, annotation)));
    if (hiddenAnnotations.current.length) {
      setStatusMessage(lRef.current('其他版本的批注已保留，请切换至来源文件查看', 'Switch to the source PDF to view annotations from other versions'));
    }
    if (!sameSource || !history) {
      setReadingViewMode(currentDocument.activeAttachmentId && !sameSource ? 'pdf-only' : 'dual-pane');
      return;
    }

    setWorkspaceStage(history.workspaceStage);
    setReadingViewMode(history.readingViewMode);
    setPaperSummary(history.paperSummary);
    setPaperSummarySourceKey(history.paperSummarySourceKey);

    if (history.paperSummary || history.annotations.length > 0) {
      setStatusMessage(lRef.current('已恢复上次阅读记录', 'Restored the last reading history'));
    }
  }, [
    currentDocument,
    lRef,
    paperOpenedAtRef,
    pdfSource,
    pendingHistoryActiveBlockIdRef,
    restoredHistoryRef,
    setAnnotations,
    setPaperSummary,
    setPaperSummarySourceKey,
    setReadingViewMode,
    setStatusMessage,
    setWorkspaceStage,
  ]);
  useEffect(() => {
    const pendingBlockId = pendingHistoryActiveBlockIdRef.current;

    if (!pendingBlockId || flatBlocks.length === 0) {
      return;
    }

    const targetBlock = blockById.get(pendingBlockId);
    pendingHistoryActiveBlockIdRef.current = null;

    if (!targetBlock) {
      return;
    }

    setActiveBlockId(targetBlock.blockId);
    setBlockScrollSignal((current) => current + 1);
  }, [blockById, flatBlocks.length, pendingHistoryActiveBlockIdRef, setActiveBlockId, setBlockScrollSignal]);
  useEffect(() => {
    saveCurrentPaperHistory();
    if (pdfSource) restoredAnnotations.current = true;
  }, [pdfSource, saveCurrentPaperHistory]);
  useEffect(() => {
    if (
      qaHistoryReadyWorkspaceRef.current !== currentDocument.workspaceId
    ) {
      return undefined;
    }

    void qaSessions;
    void saveCurrentPaperHistory;
    void selectedQaPresetId;
    void selectedQaSessionId;
    // 任意挂载 Tab（含后台 Tab）的 QA 会话变更都应落盘，不再受 isActive 门控。
    const timer = window.setTimeout(() => forceSaveCurrentPaperHistoryRef.current(), 300);
    return () => window.clearTimeout(timer);
  }, [
    currentDocument.workspaceId,
    forceSaveCurrentPaperHistoryRef,
    qaHistoryReadyWorkspaceRef,
    qaSessions,
    saveCurrentPaperHistory,
    selectedQaPresetId,
    selectedQaSessionId,
  ]);
  useEffect(() => {
    void currentDocument.workspaceId;
    // Flush active and background reader tabs on unload or workspace switch.
    sessionClosed.current = false;
    const handleBeforeUnload = () => forceSaveCurrentPaperHistoryRef.current();
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      forceSaveCurrentPaperHistoryRef.current();
      sessionClosed.current = true;
    };
  }, [currentDocument.workspaceId, forceSaveCurrentPaperHistoryRef]);
  const handleSplitResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const layoutRoot = layoutRef.current;
      const layoutRect = layoutRoot?.getBoundingClientRect();
      if (!layoutRoot || !layoutRect || layoutRect.width <= 0) return;
      const initialRatio = latestPaneWidthRatioRef.current;
      let guideElement: HTMLDivElement | null = null;
      const positionGuide = (ratio: number) => {
        if (!guideElement) return;
        const x = Math.round(ratio * layoutRect.width);
        guideElement.style.transform = `translate3d(${x}px, 0, 0)`;
        guideElement.dataset.previewRatio = ratio.toFixed(4);
      };
      const removeGuide = () => {
        if (guideElement) {
          guideElement.remove();
          guideElement = null;
        }
      };
      startSplitResize.begin<number>(event, {
        kind: 'reading',
        root: layoutRoot,
        initial: initialRatio,
        onStart: () => {
          // 拖动期间仅通过纯 GPU translate3d 分隔参考线预览目标位置，
          // 不修改双栏宽度也不冻结子容器宽度，避免布局抖动与右侧文本硬裁切。
          if (typeof globalThis.document?.createElement === 'function') {
            const guide = globalThis.document.createElement('div');
            guide.setAttribute('data-reader-split-guide', 'true');
            guide.setAttribute('aria-hidden', 'true');
            guide.style.position = 'absolute';
            guide.style.top = '0';
            guide.style.bottom = '0';
            guide.style.left = '0';
            guide.style.pointerEvents = 'none';
            layoutRoot.appendChild(guide);
            guideElement = guide;
            positionGuide(initialRatio);
          }
        },
        resolve: (moveEvent) =>
          clampPaneRatio((moveEvent.clientX - layoutRect.left) / layoutRect.width),
        preview: (nextRatio) => {
          positionGuide(nextRatio);
        },
        commit: (nextRatio) => {
          removeGuide();
          persistPaneWidthRatio(nextRatio);
        },
        cancel: () => {
          removeGuide();
        },
        onEnd: () => {
          removeGuide();
          setIsDraggingSplitter(false);
        },
      });
    },
    [latestPaneWidthRatioRef, layoutRef, persistPaneWidthRatio, setIsDraggingSplitter, startSplitResize],
  );

  return {
    restorePdfScrollPositionsForSource, flushCurrentPaperHistory, handlePdfReadingHeatmapChange,
    handlePdfScrollPositionChange, handleSplitResizeStart, pdfReadingHeatmap, persistPaneWidthRatio,
    recordLibraryReadingPosition, resetLayout, saveCurrentPaperHistory,
  };
}
