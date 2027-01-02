import { hasVisibleReaderLayer, readerFloatingLayers } from './readerEscape';
import { IconButton } from '../../ui/button';
import { useAttachmentZoom } from './hooks/useAttachmentZoom';
import { matchesAttachment } from './readerAttachments';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Minimize2 } from 'lucide-react';
import BlockViewer from '../blocks/BlockViewer';
import PdfViewer from '../pdf/PdfViewer';
import type { BlockReparseOverrideApi } from '../../services/blockReparseOverrides';
import { readLocalTextFileIfExists, readMineruRepairPatch } from '../../services/desktop';
import { useLocaleText } from '../../i18n/uiLanguage';
import type { LiteratureCategory, LiteraturePaper, LiteraturePaperTaskState } from '../../types/library';
import type { QaScopePaperOption } from './assistantSidebarChat';
import { ReaderWorkspaceOverview } from './readerWorkspaceOverview';
import { ReaderWorkspaceHeader } from './readerWorkspaceHeader';
import { MineruReparseDialog } from './MineruReparseDialog';
import { FloatingAssistantPanel, SelectionQuickActions } from './readerWorkspaceOverlays';
import TranslatedPdfPane from './TranslatedPdfPane';
import { registerCommands } from '../../ui/commands';
import { getFileNameFromPath } from '../../utils/text';
import { buildTranslatedPdfOptions, pdfOptionValue } from './documentReaderPdfOptions';
import { getPdfSourceSignature } from '../pdf/pdfDocumentSource';
import { isSameLocalPath } from './documentReaderPdfPaths';
import {
  formatReaderDocumentSource,
  type ReaderWorkspaceDocument,
} from './readerWorkspaceShared';
import type { MineruOutlineIndexItem } from './mineruSegments.ts';
import type { MineruParseQualitySummary } from './parseQuality';
import { subscribePdfjsRepairPatchApplied } from './pdfjsBlockRepair';
import { isMineruCacheManifest } from './documentReaderManifest';
import { useLongDocOverviewStore } from '../../stores/useLongDocOverviewStore';
import {
  buildReaderImmersiveCommand,
  getReaderImmersiveVisibility,
} from './readerImmersive';
import type { Note } from '../../types/notes';
import type {
  DocumentChatAttachment,
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatRenderMode,
  DocumentChatSession,
  MineruModelVersion,
  MineruOcrMode,
  MineruParseOverrides,
  ModelReasoningEffort,
  PaperAnnotation,
  PaperSummary,
  PdfAreaCaptureResult,
  PdfHighlightTarget,
  PdfBlockSelectContext,
  PdfReadingAppearance,
  PdfReadingHeatmap,
  PdfScrollPosition,
  PdfSource,
  PositionedMineruBlock,
  QaModelPreset,
  QaQuickPromptTemplate,
  QaSessionScopeType,
  QaSessionSearchHit,
  ReaderFontFamily,
  ReaderQaScopeMode,
  ReaderViewMode,
  SelectedExcerpt,
  TextSelectionPayload,
  UiLanguage,
  TextSelectionSource,
  TranslationDisplayMode,
  TranslationMap,
  WorkspaceStage,
} from '../../types/reader';

interface ReaderWorkspaceProps {
  tabId?: string;
  onPdfPageCountChange?: (pageCount: number, source: PdfSource, data: Uint8Array | null) => void;
  onPdfDocumentErrorChange?: (error: string, source: PdfSource) => void;
  active: boolean;
  currentDocument: ReaderWorkspaceDocument;
  overviewPaper?: LiteraturePaper;
  libraryStorageDir?: string;
  mineruCacheDir: string;
  autoLoadSiblingJson: boolean;
  overviewOperation?: LiteraturePaperTaskState | null;
  selectedSectionTitle: string;
  currentPdfName: string;
  currentJsonName: string;
  mineruPath: string;
  translatedCount: number;
  translationProgressCompleted: number;
  translationProgressTotal: number;
  workspaceStage: WorkspaceStage;
  onStageChange: (stage: WorkspaceStage) => void;
  readingViewMode: ReaderViewMode;
  onReadingViewModeChange: (mode: ReaderViewMode) => void;
  loading: boolean;
  translating: boolean;
  translationCancelling: boolean;
  error: string;
  statusMessage: string;
  activeBlockSummary: string;
  currentPdfVariantLabel: string;
  canOpenOriginalPdf: boolean;
  onOpenOriginalPdf: () => void;
  currentPdfPath: string;
  availablePdfOptions: Array<{
    attachmentId?: string;
    path: string;
    label: string;
  }>;
  onCurrentPdfPathChange: (path: string, attachmentId?: string) => void;
  pdfAnnotationSaveDirectory: string;
  originalPdfPath: string;
  pdfSource: PdfSource;
  pdfData: Uint8Array | null;
  pdfScrollPosition: PdfScrollPosition | null;
  pdfScrollPositions?: Record<string, PdfScrollPosition>;
  pdfReadingHeatmap: PdfReadingHeatmap | null;
  onPdfScrollPositionChange: (position: PdfScrollPosition) => void;
  onPdfReadingHeatmapChange: (heatmap: PdfReadingHeatmap) => void;
  blocks: PositionedMineruBlock[];
  blockById?: ReadonlyMap<string, PositionedMineruBlock>;
  mineruOutlineIndex?: readonly MineruOutlineIndexItem[] | null;
  translations: TranslationMap;
  /** AI 重解析覆盖与翻译共享的唯一状态。 */
  blockReparse: BlockReparseOverrideApi;
  onBlockReparseApplied?: (block: PositionedMineruBlock) => void;
  onBlocksReparseApplied?: (blocks: PositionedMineruBlock[]) => void;
  translationDisplayMode: TranslationDisplayMode;
  translationLanguageLabel: string;
  activeBlockId: string | null;
  hoveredBlockId?: string | null;
  activePdfHighlight: PdfHighlightTarget | null;
  pdfHighlightSignal: number;
  blockScrollSignal: number;
  smoothScroll: boolean;
  enablePdfReadingHeatmap: boolean;
  softPageShadow: boolean;
  pdfReadingAppearance?: PdfReadingAppearance;
  onPdfReadingAppearanceChange?: (appearance: PdfReadingAppearance) => void;
  onCaptureAreaToQa?: (capture: PdfAreaCaptureResult) => void;
  onCaptureAreaToNote?: (capture: PdfAreaCaptureResult) => void;
  compactReading: boolean;
  readerFontFamily?: ReaderFontFamily;
  uiLanguage?: UiLanguage;
  mineruModelVersion?: MineruModelVersion;
  mineruLanguage?: string;
  mineruOcrMode?: MineruOcrMode;
  showBlockMeta: boolean;
  hidePageDecorationsInBlockView: boolean;
  leftPaneWidthRatio: number;
  layoutRef: RefObject<HTMLDivElement>;
  /** 旧调用方兼容字段；实际拖动状态由布局根 data-pane-resizing 驱动。 */
  resizingSplit?: boolean;
  onStartResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onResetLayout: () => void;
  onPdfBlockHover?: (block: PositionedMineruBlock | null) => void;
  onPdfBlockSelect: (block: PositionedMineruBlock, context?: PdfBlockSelectContext) => void;
  onBlockClick: (block: PositionedMineruBlock) => void;
  onAddBlockToNote: (block: PositionedMineruBlock, selection: TextSelectionPayload) => void;
  onAskBlockInQa?: (block: PositionedMineruBlock) => void;
  onDistillBlocks?: (options: { excerpt: SelectedExcerpt; appendToActiveCard?: boolean }) => void;
  onAddBlocksToNote?: (excerpt: SelectedExcerpt) => void;
  onAddBlocksToQa?: (excerpt: SelectedExcerpt) => void;
  onRetranslateBlock: (block: PositionedMineruBlock) => void;
  onTranslationDisplayModeChange: (mode: TranslationDisplayMode) => void;
  onReaderFontFamilyChange?: (fontFamily: ReaderFontFamily) => void;
  onTextSelect: (selection: TextSelectionPayload, source: TextSelectionSource) => void;
  onOpenStandalonePdf: () => void;
  onOpenMineruJson: () => void;
  onCloudParse: () => void;
  onForceReparse: (overrides?: MineruParseOverrides) => void;
  onTranslateDocument: () => void;
  onCancelTranslateDocument: () => void;
  onOpenPreferences: () => void;
  notes: Note[];
  onAddSelectionToNote: () => void;
  onDistillSelectionToNote: () => void;
  onDistillSelectionAppendToCard: () => void;
  activeExcerptCardTitle: string | null;
  selectionDistilling: boolean;
  annotations: PaperAnnotation[];
  selectedAnnotationId: string | null;
  onSelectAnnotation: (annotationId: string) => void;
  paperSummary: PaperSummary | null;
  paperSummaryLoading: boolean;
  summaryCacheLoading?: boolean;
  summarySourceReady?: boolean;
  paperSummaryError: string;
  onGenerateSummary: (options?: { force?: boolean }) => void;
  qaSessions: DocumentChatSession[];
  qaGlobalSessions?: DocumentChatSession[];
  activeQaSession?: DocumentChatSession | null;
  currentPaperWorkspaceId?: string;
  selectedQaSessionId: string;
  qaMessages: DocumentChatMessage[];
  qaInput: string;
  qaAttachments: DocumentChatAttachment[];
  qaModelPresets: QaModelPreset[];
  selectedQaPresetId: string;
  qaRagEnabled: boolean;
  qaRetrievalMode: import('../../types/reader').QaRetrievalMode;
  retrievalRound: number;
  retrievalMaxRounds: number;
  retrievalSteps: import('../../types/reader').QaRetrievalStep[];
  retrievalCitations: DocumentChatCitation[];
  retrievalTrace: import('../../types/reader').QaRetrievalTrace | null;
  qaScopeMode: ReaderQaScopeMode;
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  qaQuickTemplates?: QaQuickPromptTemplate[];
  qaCustomResearchSkills?: import('../../types/reader').QaResearchSkill[];
  activeResearchSkillId?: string | null;
  onSelectResearchSkill?: (id: string | null) => void;
  chatFocusSignal?: number;
  activeNoteTitle?: string | null;
  qaAnswerRenderMode: DocumentChatRenderMode;
  qaReasoningEffort: ModelReasoningEffort;
  screenshotLoading: boolean;
  qaRunningSessionIds?: string[];
  onQaInputChange: (value: string) => void;
  onQaSubmit: (inputOverride?: string, onAccepted?: () => void) => void;
  onQaStop?: () => void;
  onQaPresetChange: (presetId: string) => void;
  onQaRagEnabledChange: (value: boolean) => void;
  onQaRetrievalModeChange: (value: import('../../types/reader').QaRetrievalMode | null) => void;
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  onQaAnswerRenderModeChange: (mode: DocumentChatRenderMode) => void;
  onQaReasoningEffortChange: (reasoningEffort: ModelReasoningEffort) => void;
  onQaSessionCreate: (scopeType?: QaSessionScopeType) => void;
  onQaSessionSelect: (sessionId: string, session?: DocumentChatSession) => void;
  onQaSessionRename?: (sessionId: string, title: string) => void;
  onQaSessionDelete: (sessionId: string) => void;
  onQaSearchSessions?: (query: string, scope: 'paper' | 'global' | 'all') => Promise<QaSessionSearchHit[]>;
  onQaRefreshSessions?: () => void;
  resolvePaperTitleByWorkspaceId?: (workspaceId: string) => string | null;
  onQaExportSessionMarkdown?: (sessionId?: string) => void;
  onQaSaveSessionAsNote?: (sessionId?: string) => void;
  onQaRegenerateMessage?: (messageId: string) => void;
  onQaEditAndResendMessage?: (messageId: string, nextContent: string) => void;
  onQaDeleteMessage?: (messageId: string) => void;
  onSelectImageAttachments: () => void;
  onSelectFileAttachments: () => void;
  onAddAttachments?: (attachments: DocumentChatAttachment[]) => void;
  onCaptureScreenshot: () => void;
  onCancelCaptureScreenshot?: () => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onCitationClick: (citation: DocumentChatCitation) => void;
  onCitationOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onCitationContext?: (citation: DocumentChatCitation) => void;
  onSaveAssistantMessageAsNote: (message: DocumentChatMessage) => void;
  onAppendAssistantMessageToNote?: (message: DocumentChatMessage) => void;
  qaLoading: boolean;
  qaError: string;
  selectedExcerpt: SelectedExcerpt | null;
  selectedExcerptTranslation: string;
  selectedExcerptTranslating: boolean;
  selectedExcerptError: string;
  autoTranslateSelection: boolean;
  onAppendSelectedExcerptToQa: () => void;
  onTranslateSelectedExcerpt: () => void;
  onClearSelectedExcerpt: () => void;
  onPdfAnnotationSaveSuccess: (path: string) => void;
  /** 阅读器内生成翻译版 PDF（仅 native-library 文档提供） */
  onGenerateTranslatedPdf?: () => void;
  /** 阅读器内附加翻译版 PDF（仅 native-library 文档提供） */
  onAttachTranslatedPdf?: () => void;
  attachTranslatedPdfBusy?: boolean;
  aiConfigured: boolean;
  overviewConfigured: boolean;
  assistantDetached: boolean;
  leftSidebarCollapsed: boolean;
  onToggleLeftSidebar: () => void;
  onAttachAssistant: () => void;
  showLibraryToggle?: boolean;
  qualitySummary?: MineruParseQualitySummary | null;
  lastParseMeta?: {
    modelVersion?: MineruModelVersion;
    language?: string;
    usedOcr?: boolean;
    mineruOcrEnable?: boolean;
    mineruVersion?: string;
  } | null;
  pdfjsRecoveredSlots?: number;
  onResidualQualitySummaryChange?: (summary: MineruParseQualitySummary) => void;
  onForceOcrReparse?: () => void;
}

const NOOP_PDF_BLOCK_HOVER = () => undefined;
const PDF_COMPARE_SYNC_PENDING_TIMEOUT_MS = 2500;

export function ReadingStage(props: ReaderWorkspaceProps & { immersiveReading: boolean; exitControl?: ReactNode }) {
  const l = useLocaleText();
  const {
    tabId,
    blocks,
    blockById,
    mineruOutlineIndex,
    translations,
    translatedCount,
    translationDisplayMode,
    readingViewMode,
    activeBlockId,
    hoveredBlockId,
    activePdfHighlight,
    pdfHighlightSignal,
    immersiveReading,
    blockScrollSignal,
    smoothScroll,
    enablePdfReadingHeatmap,
    softPageShadow,
    compactReading,
    showBlockMeta,
    hidePageDecorationsInBlockView,
    leftPaneWidthRatio,
    layoutRef,
    resizingSplit: _resizingSplit,
    pdfSource,
    pdfData,
    pdfScrollPosition,
    pdfReadingHeatmap,
    currentPdfName,
    mineruPath,
    translationProgressCompleted,
    translationProgressTotal,
    translating,
    currentDocument,
    pdfAnnotationSaveDirectory,
    originalPdfPath,
    onPdfScrollPositionChange,
    onPdfReadingHeatmapChange,
    onStartResize,
    onResetLayout,
    onPdfBlockHover,
    onPdfBlockSelect,
    onBlockClick,
    onAddBlockToNote,
    onAskBlockInQa,
    onRetranslateBlock,
    onTextSelect,
    selectedExcerpt,
    selectedExcerptTranslation,
    selectedExcerptTranslating,
    selectedExcerptError,
    notes,
    annotations,
    selectedAnnotationId,
    onAddSelectionToNote,
    onDistillSelectionToNote,
    onDistillSelectionAppendToCard,
    activeExcerptCardTitle,
    selectionDistilling,
    onAppendSelectedExcerptToQa,
    onTranslateSelectedExcerpt,
    onClearSelectedExcerpt,
    onPdfAnnotationSaveSuccess,
    onPdfPageCountChange,
    onPdfDocumentErrorChange,
    onSelectAnnotation,
    aiConfigured,
    active,
  } = props;
  const immersiveVisibility = getReaderImmersiveVisibility(immersiveReading);
  const effectiveBlockById = useMemo(
    () => blockById ?? new Map(blocks.map((block) => [block.blockId, block])),
    [blockById, blocks],
  );
  const zoom = useAttachmentZoom(currentDocument.workspaceId, currentDocument.activeAttachmentId);
  const pdfCompareMode = readingViewMode === 'pdf-compare';
  const showDualPane = readingViewMode === 'dual-pane' || pdfCompareMode;
  const [selectedTranslation, setSelectedTranslation] = useState<{ workspaceId: string; value: string }>();
  const translatedPdfVariants = useMemo(() => buildTranslatedPdfOptions(currentDocument, l), [currentDocument, l]);
  const selectedVariant = translatedPdfVariants.find(option =>
    selectedTranslation?.workspaceId === currentDocument.workspaceId && pdfOptionValue(option) === selectedTranslation.value)
    ?? translatedPdfVariants.find(option => option.attachmentId && option.attachmentId === currentDocument.activeAttachmentId)
    ?? translatedPdfVariants.find(option => option.attachmentId && option.attachmentId === currentDocument.translatedAttachmentId)
    ?? translatedPdfVariants.find(option => isSameLocalPath(option.path, currentDocument.translatedPdfPath ?? ''))
    ?? translatedPdfVariants[0];
  const translatedPdfPath = selectedVariant?.path ?? '';
  const translatedAttachmentId = selectedVariant?.attachmentId;
  const translatedContentHash = translatedAttachmentId
    ? currentDocument.pdfVariants?.find(entry => entry.attachmentId === translatedAttachmentId)?.contentHash : undefined;
  const compareOriginalSource = useMemo<PdfSource>(
    () => originalPdfPath.trim() ? { kind: 'local-path', path: originalPdfPath } : null,
    [originalPdfPath],
  );
  const originalUnavailable = pdfCompareMode && !compareOriginalSource &&
    (!pdfSource && !pdfData || Boolean(translatedPdfPath && pdfSource?.kind === 'local-path' &&
      isSameLocalPath(pdfSource.path, translatedPdfPath)));
  const leftPdfSource = originalUnavailable ? null : pdfCompareMode && compareOriginalSource ? compareOriginalSource : pdfSource;
  const leftUsesOriginal = pdfCompareMode && Boolean(compareOriginalSource);
  const leftPdfData = leftUsesOriginal || originalUnavailable ? null : pdfData;
  const handleLeftPageCountChange = useCallback((count: number) => {
    onPdfPageCountChange?.(count, leftPdfSource, leftPdfData);
  }, [leftPdfData, leftPdfSource, onPdfPageCountChange]);
  useEffect(() => {
    if (originalUnavailable) {
      onPdfPageCountChange?.(0, null, null);
      onPdfDocumentErrorChange?.('', null);
    }
  }, [originalUnavailable, onPdfPageCountChange, onPdfDocumentErrorChange]);
  const leftPageSyncContext = originalUnavailable ? '' : pdfCompareMode && originalPdfPath
    ? getPdfSourceSignature(leftPdfSource)
    : pdfScrollPosition?.sourceKey ?? '';
  const matchesCurrentDocument = useCallback(
    (paperId?: string | null) => {
      const value = paperId?.trim();

      if (!value) {
        return true;
      }

      return value === currentDocument.workspaceId || value === currentDocument.itemKey;
    },
    [currentDocument.itemKey, currentDocument.workspaceId],
  );
  const notePdfAnnotations = useMemo<PaperAnnotation[]>(() => {
    const output: PaperAnnotation[] = [];

    for (const note of notes) {
      for (const anchor of note.anchors) {
        if (!matchesCurrentDocument(anchor.paperId || note.paperId)) {
          continue;
        }

        const location = anchor.pdfLocation;
        if (!location?.bbox || !location.pageNumber || !matchesAttachment(currentDocument, location)) continue;

        output.push({
          id: `note-anchor:${note.id}:${anchor.id}`,
          blockId: `note-anchor:${note.id}:${anchor.id}`,
          blockType: 'note-anchor',
          pageIndex: Math.max(0, location.pageNumber - 1),
          bbox: location.bbox,
          bboxCoordinateSystem: location.bboxCoordinateSystem,
          bboxPageSize: location.bboxPageSize,
          note: anchor.label || note.title || note.content,
          quote: anchor.excerpt,
          createdAt: anchor.createdAt,
          updatedAt: note.updatedAt,
        });
      }
    }

    return output;
  }, [currentDocument, matchesCurrentDocument, notes]);
  const pdfAnnotations = useMemo(
    () => [...notePdfAnnotations, ...annotations],
    [annotations, notePdfAnnotations],
  );
  const activeNoteAnnotationId = null;
  const [annotationHost, setAnnotationHost] = useState<HTMLDivElement | null>(null);
  const handlePdfTextSelect = useCallback(
    (selection: TextSelectionPayload) => {
      onTextSelect(selection, 'pdf');
    },
    [onTextSelect],
  );
  const handleBlockTextSelect = useCallback(
    (selection: TextSelectionPayload) => {
      onTextSelect(selection, 'blocks');
    },
    [onTextSelect],
  );

  // PDF 对照模式：左右两栏按页码（1-based）及页内比例双向同步。
  // 规则：只有页码发生变化才向对方发送同步信号，且目标页与对端当前页相同则跳过，天然避免回环；
  // 同步令牌自带超时释放与错误清理，避免一侧几何未就绪或加载失败时长期锁死同步。
  const [pdfCompareSyncEnabled, setPdfCompareSyncEnabled] = useState(!currentDocument.activeAttachmentId);
  const [leftPageSyncSignal, setLeftPageSyncSignal] = useState<{ context: string; page: number; pageOffsetRatio?: number; token: number } | null>(null);
  const [rightPageSyncSignal, setRightPageSyncSignal] = useState<{ context: string; page: number; pageOffsetRatio?: number; token: number } | null>(null);
  const lastLeftPageRef = useRef<number | null>(null);
  const lastRightPageRef = useRef<number | null>(null);
  const lastLeftPageOffsetRatioRef = useRef<number | undefined>(pdfScrollPosition?.pageOffsetRatio);
  const lastRightPageOffsetRatioRef = useRef<number | undefined>(undefined);
  const pendingRightPageSyncTokenRef = useRef<number | null>(null);
  const pendingLeftPageSyncTokenRef = useRef<number | null>(null);
  const pendingRightPageSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingLeftPageSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pageSyncTokenRef = useRef(0);
  const pdfCompareContextRef = useRef('');
  const pdfCompareWorkspaceRef = useRef('');
  const pdfScrollPageRef = useRef(pdfScrollPosition?.page);
  pdfScrollPageRef.current = pdfScrollPosition?.page;
  const pdfScrollPageOffsetRatioRef = useRef(pdfScrollPosition?.pageOffsetRatio);
  pdfScrollPageOffsetRatioRef.current = pdfScrollPosition?.pageOffsetRatio;
  const pdfCompareContextKey = [
    currentDocument.workspaceId,
    leftPageSyncContext,
    translatedPdfPath,
  ].join('\u0000');
  const rightPageSyncContext = translatedPdfPath ? `local:${translatedPdfPath}` : '';

  const clearPendingRightSync = useCallback(() => {
    if (pendingRightPageSyncTimerRef.current !== null) {
      globalThis.clearTimeout(pendingRightPageSyncTimerRef.current);
      pendingRightPageSyncTimerRef.current = null;
    }
    pendingRightPageSyncTokenRef.current = null;
  }, []);

  const clearPendingLeftSync = useCallback(() => {
    if (pendingLeftPageSyncTimerRef.current !== null) {
      globalThis.clearTimeout(pendingLeftPageSyncTimerRef.current);
      pendingLeftPageSyncTimerRef.current = null;
    }
    pendingLeftPageSyncTokenRef.current = null;
  }, []);

  const armPendingRightSync = useCallback((token: number) => {
    if (pendingRightPageSyncTimerRef.current !== null) {
      globalThis.clearTimeout(pendingRightPageSyncTimerRef.current);
    }
    pendingRightPageSyncTokenRef.current = token;
    pendingRightPageSyncTimerRef.current = globalThis.setTimeout(() => {
      pendingRightPageSyncTimerRef.current = null;
      if (pendingRightPageSyncTokenRef.current === token) {
        pendingRightPageSyncTokenRef.current = null;
      }
    }, PDF_COMPARE_SYNC_PENDING_TIMEOUT_MS);
  }, []);

  const armPendingLeftSync = useCallback((token: number) => {
    if (pendingLeftPageSyncTimerRef.current !== null) {
      globalThis.clearTimeout(pendingLeftPageSyncTimerRef.current);
    }
    pendingLeftPageSyncTokenRef.current = token;
    pendingLeftPageSyncTimerRef.current = globalThis.setTimeout(() => {
      pendingLeftPageSyncTimerRef.current = null;
      if (pendingLeftPageSyncTokenRef.current === token) {
        pendingLeftPageSyncTokenRef.current = null;
      }
    }, PDF_COMPARE_SYNC_PENDING_TIMEOUT_MS);
  }, []);

  useEffect(() => () => {
    clearPendingRightSync();
    clearPendingLeftSync();
  }, [clearPendingLeftSync, clearPendingRightSync]);

  useEffect(() => {
    const workspaceChanged = pdfCompareWorkspaceRef.current !== currentDocument.workspaceId;
    pdfCompareWorkspaceRef.current = currentDocument.workspaceId;
    pdfCompareContextRef.current = pdfCompareContextKey;
    const initialPage = workspaceChanged
      ? pdfScrollPageRef.current ?? 1
      : lastLeftPageRef.current ?? pdfScrollPageRef.current ?? 1;
    const initialPageOffsetRatio = workspaceChanged
      ? pdfScrollPageOffsetRatioRef.current
      : lastLeftPageOffsetRatioRef.current ?? pdfScrollPageOffsetRatioRef.current;
    lastLeftPageRef.current = initialPage;
    lastLeftPageOffsetRatioRef.current = initialPageOffsetRatio;
    lastRightPageRef.current = null;
    lastRightPageOffsetRatioRef.current = undefined;

    setLeftPageSyncSignal(null);
    setRightPageSyncSignal(null);
    clearPendingLeftSync();

    if (pdfCompareMode && pdfCompareSyncEnabled && leftPageSyncContext && rightPageSyncContext) {
      pageSyncTokenRef.current += 1;
      const token = pageSyncTokenRef.current;
      armPendingRightSync(token);
      setRightPageSyncSignal({
        context: rightPageSyncContext,
        page: initialPage,
        ...(initialPageOffsetRatio !== undefined ? { pageOffsetRatio: initialPageOffsetRatio } : {}),
        token,
      });
    } else {
      clearPendingRightSync();
    }
  }, [
    armPendingRightSync,
    clearPendingLeftSync,
    clearPendingRightSync,
    currentDocument.workspaceId,
    pdfCompareMode,
    pdfCompareContextKey,
    pdfCompareSyncEnabled,
    leftPageSyncContext,
    rightPageSyncContext,
  ]);

  const handleLeftPdfPageChange = useCallback(
    (page: number, pageOffsetRatio?: number) => {
      const pageChanged = page !== lastLeftPageRef.current;
      lastLeftPageRef.current = page;
      if (pageOffsetRatio !== undefined) {
        lastLeftPageOffsetRatioRef.current = pageOffsetRatio;
      }

      if (!pdfCompareMode || !pdfCompareSyncEnabled || !pageChanged || !rightPageSyncContext || pendingLeftPageSyncTokenRef.current !== null) {
        return;
      }

      if (page === lastRightPageRef.current) {
        return;
      }

      pageSyncTokenRef.current += 1;
      const token = pageSyncTokenRef.current;
      const ratio = pageOffsetRatio ?? lastLeftPageOffsetRatioRef.current;
      armPendingRightSync(token);
      setRightPageSyncSignal({
        context: rightPageSyncContext,
        page,
        ...(ratio !== undefined ? { pageOffsetRatio: ratio } : {}),
        token,
      });
    },
    [armPendingRightSync, pdfCompareMode, pdfCompareSyncEnabled, rightPageSyncContext],
  );

  const handleLeftPdfScrollPositionChange = useCallback(
    (position: PdfScrollPosition) => {
      lastLeftPageOffsetRatioRef.current = position.pageOffsetRatio;
      onPdfScrollPositionChange(position);
    },
    [onPdfScrollPositionChange],
  );

  const handleTranslatedPdfScrollPositionChange = useCallback(
    (position: PdfScrollPosition) => {
      lastRightPageOffsetRatioRef.current = position.pageOffsetRatio;
      onPdfScrollPositionChange(position);
    },
    [onPdfScrollPositionChange],
  );

  const handleLeftDocumentErrorChange = useCallback((error: string) => {
    if (error.trim()) {
      clearPendingLeftSync();
    }
    onPdfDocumentErrorChange?.(error, leftPdfSource);
  }, [clearPendingLeftSync, leftPdfSource, onPdfDocumentErrorChange]);

  const handleTranslatedPdfDocumentErrorChange = useCallback(
    (error: string) => {
      if (error.trim()) {
        clearPendingRightSync();
      }
    },
    [clearPendingRightSync],
  );

  const handleTranslatedPdfPageSyncApplied = useCallback((page: number, token: number) => {
    if (pendingRightPageSyncTokenRef.current !== token) {
      return;
    }

    clearPendingRightSync();
    lastRightPageRef.current = page;
  }, [clearPendingRightSync]);

  const handleLeftPdfPageSyncApplied = useCallback((page: number, token: number) => {
    if (pendingLeftPageSyncTokenRef.current !== token) return;
    clearPendingLeftSync();
    lastLeftPageRef.current = page;
  }, [clearPendingLeftSync]);

  const handleTranslatedPdfPageChange = useCallback(
    (page: number, pageOffsetRatio?: number) => {
      if (pageOffsetRatio !== undefined) {
        lastRightPageOffsetRatioRef.current = pageOffsetRatio;
      }
      if (
        !pdfCompareMode ||
        !pdfCompareSyncEnabled ||
        !leftPageSyncContext ||
        pendingRightPageSyncTokenRef.current !== null
      ) {
        return;
      }

      if (page === lastRightPageRef.current) {
        return;
      }

      lastRightPageRef.current = page;

      if (page === lastLeftPageRef.current) {
        return;
      }

      pageSyncTokenRef.current += 1;
      const token = pageSyncTokenRef.current;
      const ratio = pageOffsetRatio ?? lastRightPageOffsetRatioRef.current;
      armPendingLeftSync(token);
      setLeftPageSyncSignal({
        context: leftPageSyncContext,
        page,
        ...(ratio !== undefined ? { pageOffsetRatio: ratio } : {}),
        token,
      });
    },
    [armPendingLeftSync, leftPageSyncContext, pdfCompareMode, pdfCompareSyncEnabled],
  );

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={layoutRef}
          data-reader-layout
          data-reader-layout-mode={showDualPane ? 'dual' : 'single'}
          className="reader-workspace-layout flex min-h-0 flex-1"
          style={{
            '--reader-left-ratio': `${(leftPaneWidthRatio * 100).toFixed(4)}%`,
          } as CSSProperties}
        >
          <section
            ref={zoom.setPane}
            className="reader-left-pane min-h-0 min-w-0 bg-[var(--pq-bg-secondary)]"
          >
            {originalUnavailable ? (
              <div className="flex h-full items-center justify-center p-8 text-center text-sm text-[var(--pq-text-muted)]" role="status">
                {props.exitControl}
                {l('原版 PDF 不可用', 'Original PDF unavailable')}
              </div>
            ) : <PdfViewer
              tabId={tabId}
              exitControl={props.exitControl}
              zoomControllerRef={zoom.controller}
              onZoomLabelChange={zoom.onZoomLabelChange}
              pane={pdfCompareMode ? 'compare-original' : 'reader'}
              onPageCountChange={handleLeftPageCountChange}
              onDocumentErrorChange={handleLeftDocumentErrorChange}
              source={leftPdfSource}
              pdfData={leftPdfData}
              scrollPosition={pdfScrollPosition}
              pageSyncSignal={leftPageSyncSignal}
              onPageSyncApplied={handleLeftPdfPageSyncApplied}
              readingHeatmap={pdfReadingHeatmap}
              currentPdfName={leftUsesOriginal ? getFileNameFromPath(originalPdfPath) : currentPdfName}
              defaultSaveDirectory={pdfAnnotationSaveDirectory}
              originalPdfPath={currentDocument.activeAttachmentId && leftPdfSource?.kind === 'local-path' ? leftPdfSource.path : originalPdfPath}
              translating={translating}
              translationProgressCompleted={translationProgressCompleted}
              translationProgressTotal={translationProgressTotal}
              hideToolbar={!immersiveVisibility.showPaneToolbars}
              blocks={blocks}
              blockById={effectiveBlockById}
              hiddenBlockIds={props.blockReparse?.hiddenBlockIds}
              getBlockOverrideMarkdown={props.blockReparse?.getOverrideMarkdown}
              mineruOutlineIndex={mineruOutlineIndex}
              activeBlockId={activeBlockId}
              hoveredBlockId={tabId ? null : (hoveredBlockId ?? null)}
              activeHighlight={activePdfHighlight}
              highlightScrollSignal={pdfHighlightSignal}
              smoothScroll={smoothScroll}
              active={active}
              enableReadingHeatmap={enablePdfReadingHeatmap}
              softPageShadow={softPageShadow}
              readingAppearance={props.pdfReadingAppearance}
              onReadingAppearanceChange={props.onPdfReadingAppearanceChange}
              onCaptureAreaToQa={props.onCaptureAreaToQa}
              onCaptureAreaToNote={props.onCaptureAreaToNote}
              annotations={pdfAnnotations}
              selectedAnnotationId={activeNoteAnnotationId ?? selectedAnnotationId}
              onBlockHover={onPdfBlockHover ?? NOOP_PDF_BLOCK_HOVER}
              onBlockSelect={onPdfBlockSelect}
              onOutlineNavigateBlock={onBlockClick}
              onAddBlockToNote={onAddBlockToNote}
              onAskBlockInQa={onAskBlockInQa}
              blockClickOpensQuickActions={readingViewMode === 'pdf-only'}
              onAnnotationSelect={onSelectAnnotation}
              annotationHost={annotationHost}
              onDismissAnnotation={onClearSelectedExcerpt}
              onTextSelect={handlePdfTextSelect}
              onPageChange={handleLeftPdfPageChange}
              onScrollPositionChange={handleLeftPdfScrollPositionChange}
              onReadingHeatmapChange={onPdfReadingHeatmapChange}
              onSaveSuccess={onPdfAnnotationSaveSuccess}
            />}
          </section>

          {showDualPane ? (
            <>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={l('调整阅读分栏', 'Resize reading split')}
                onDoubleClick={onResetLayout}
                onPointerDown={onStartResize}
                className="group relative z-20 w-2 shrink-0 cursor-col-resize bg-transparent transition-all duration-200"
              >
                <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[var(--pq-border-strong)] transition-all duration-200 group-hover:w-[3px] group-hover:bg-[var(--pq-accent-bg)]" />
                <div className="absolute left-1/2 top-1/2 h-14 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--pq-surface-3)] transition-all duration-200 group-hover:w-1.5 group-hover:bg-[var(--pq-accent)]" />
              </div>

              <section
                className="reader-right-pane min-h-0 min-w-0 flex-1 bg-[var(--pq-bg-secondary)]"
              >
                {pdfCompareMode ? (
                  <TranslatedPdfPane
                    key={JSON.stringify([translatedAttachmentId, translatedContentHash])}
                    attachmentId={translatedAttachmentId}
                    workspaceKey={currentDocument.workspaceId}
                    scrollPosition={props.pdfScrollPositions?.[rightPageSyncContext]}
                    onScrollPositionChange={handleTranslatedPdfScrollPositionChange}
                    onDocumentErrorChange={handleTranslatedPdfDocumentErrorChange}
                    translatedPdfPath={translatedPdfPath}
                    fileName={selectedVariant?.title}
                    variantLabel={selectedVariant?.label}
                    translatedPdfVariants={translatedPdfVariants}
                    onTranslatedPdfVariantChange={value => setSelectedTranslation({ workspaceId: currentDocument.workspaceId, value })}
                    pageSyncSignal={rightPageSyncSignal}
                    syncEnabled={pdfCompareSyncEnabled}
                    onSyncEnabledChange={setPdfCompareSyncEnabled}
                    onPageChange={handleTranslatedPdfPageChange}
                    onPageSyncApplied={handleTranslatedPdfPageSyncApplied}
                    onGenerateTranslatedPdf={props.onGenerateTranslatedPdf}
                    onAttachTranslatedPdf={props.onAttachTranslatedPdf}
                    attaching={props.attachTranslatedPdfBusy ?? false}
                    active={active}
                    smoothScroll={smoothScroll}
                    softPageShadow={softPageShadow}
                    hideToolbar={!immersiveVisibility.showPaneToolbars}
                  />
                ) : (
                  <BlockViewer
                  tabId={tabId}
                  paperId={currentDocument.itemKey}
                  workspaceId={currentDocument.workspaceId}
                  blocks={blocks}
                  blockById={effectiveBlockById}
                  mineruPath={mineruPath}
                  pdfSource={pdfSource}
                  translations={translations}
                  translatedCount={translatedCount}
                  translationDisplayMode={translationDisplayMode}
                  translationLanguageLabel={props.translationLanguageLabel}
                  activeBlockId={activeBlockId}
                  hoveredBlockId={tabId ? null : (hoveredBlockId ?? null)}
                  scrollSignal={blockScrollSignal}
                  compactMode={compactReading}
                  readerFontFamily={props.readerFontFamily}
                  onReaderFontFamilyChange={props.onReaderFontFamilyChange}
                  showBlockMeta={showBlockMeta}
                  hidePageDecorations={hidePageDecorationsInBlockView}
                  hideToolbar={!immersiveVisibility.showPaneToolbars}
                  smoothScroll={smoothScroll}
                  active={active}
                  translationBusy={translating}
                  onBlockClick={onBlockClick}
                  onAddBlockToNote={onAddBlockToNote}
                  onAskBlockInQa={onAskBlockInQa}
                  activeExcerptCardTitle={activeExcerptCardTitle}
                  onDistillBlocks={props.onDistillBlocks}
                  onAddBlocksToNote={props.onAddBlocksToNote}
                  onAddBlocksToQa={props.onAddBlocksToQa}
                  onRetranslateBlock={onRetranslateBlock}
                  blockReparse={props.blockReparse}
                  onBlockReparseApplied={props.onBlockReparseApplied}
                  onBlocksReparseApplied={props.onBlocksReparseApplied}
                  pdfjsRecoveredSlots={props.pdfjsRecoveredSlots ?? 0}
                  onResidualQualitySummaryChange={props.onResidualQualitySummaryChange}
                  onForceOcrReparse={props.onForceOcrReparse}
                  onCloudParse={props.onCloudParse}
                  onOpenMineruJson={props.onOpenMineruJson}
                  parseLoading={props.loading}
                  onTranslationDisplayModeChange={props.onTranslationDisplayModeChange}
                  onTextSelect={handleBlockTextSelect}
                  />
                )}
              </section>
            </>
          ) : (
            <section className="w-0 overflow-hidden opacity-0" />
          )}
        </div>
      </div>

      <SelectionQuickActions
        annotationHostRef={setAnnotationHost}
        blockType={selectedExcerpt?.blockId ? effectiveBlockById.get(selectedExcerpt.blockId)?.type : undefined}
        selectedExcerpt={active ? selectedExcerpt : null}
        selectedExcerptTranslation={selectedExcerptTranslation}
        selectedExcerptTranslating={selectedExcerptTranslating}
        selectedExcerptError={selectedExcerptError}
        aiConfigured={aiConfigured}
        autoTranslateSelection={props.autoTranslateSelection}
        onAppendSelectedExcerptToQa={onAppendSelectedExcerptToQa}
        onAskBlockInQa={
          onAskBlockInQa && selectedExcerpt?.blockId
            ? () => {
                const targetBlock = effectiveBlockById.get(selectedExcerpt.blockId!);
                if (targetBlock) {
                  onAskBlockInQa(targetBlock);
                  onClearSelectedExcerpt();
                }
              }
            : undefined
        }
        onAddSelectionToNote={onAddSelectionToNote}
        onDistillSelectionToNote={onDistillSelectionToNote}
        onDistillSelectionAppendToCard={onDistillSelectionAppendToCard}
        activeExcerptCardTitle={activeExcerptCardTitle}
        selectionDistilling={selectionDistilling}
        onTranslateSelectedExcerpt={onTranslateSelectedExcerpt}
        onClearSelectedExcerpt={onClearSelectedExcerpt}
      />
    </div>
  );
}

function ReaderWorkspace(props: ReaderWorkspaceProps) {
  const l = useLocaleText();
  const {
    currentDocument,
    selectedSectionTitle,
    currentPdfName,
    currentPdfVariantLabel,
    currentPdfPath,
    availablePdfOptions,
    workspaceStage,
    onStageChange,
    readingViewMode,
    onReadingViewModeChange,
    loading,
    translating,
    translationCancelling,
    error,
    statusMessage,
    activeBlockSummary,
    onOpenMineruJson,
    onCloudParse,
    onForceReparse,
    onTranslateDocument,
    onCancelTranslateDocument,
    onOpenPreferences,
    onCurrentPdfPathChange,
    assistantDetached,
    active,
  } = props;
  const sourceLabel =
    formatReaderDocumentSource(l, currentDocument, selectedSectionTitle);
  const pdfCompareAvailable = (!currentDocument.activeAttachmentId ||
    currentDocument.activeAttachmentId === currentDocument.primaryAttachmentId) && Boolean(
    currentDocument.translatedPdfPath?.trim() ||
    (currentDocument.source === 'native-library' && props.onAttachTranslatedPdf),
  );
  const [immersiveReading, setImmersiveReading] = useState(false);
  const [reparseDialogOpen, setReparseDialogOpen] = useState(false);
  const [dialogOcrMode, setDialogOcrMode] = useState<MineruOcrMode | null>(null);
  const [liveQualitySummary, setLiveQualitySummary] = useState<MineruParseQualitySummary | null>(null);
  const [persistedQualitySummary, setPersistedQualitySummary] = useState<MineruParseQualitySummary | null>(null);
  const [lastParseMeta, setLastParseMeta] = useState<ReaderWorkspaceProps['lastParseMeta']>(null);
  const [pdfjsRecoveredSlots, setPdfjsRecoveredSlots] = useState(0);
  const [repairPatchRevision, setRepairPatchRevision] = useState(0);

  useEffect(() => subscribePdfjsRepairPatchApplied(() => {
    setRepairPatchRevision((current) => current + 1);
  }), []);

  useEffect(() => {
    const docKey = (props.currentPaperWorkspaceId ?? currentDocument.itemKey ?? '')
      .replace(/^native-library:/, '')
      .trim();
    if (!docKey || props.overviewPaper?.itemType === undefined) return;
    useLongDocOverviewStore.getState().setDocMeta(docKey, {
      itemType: props.overviewPaper.itemType ?? null,
    });
  }, [currentDocument.itemKey, props.currentPaperWorkspaceId, props.overviewPaper?.itemType]);

  useEffect(() => {
    let cancelled = false;
    setLiveQualitySummary(null);
    setPersistedQualitySummary(null);
    setLastParseMeta(null);
    setPdfjsRecoveredSlots(0);
    const path = props.mineruPath.trim();
    if (!path || path.startsWith('cloud:')) return () => { cancelled = true; };
    const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    if (separator < 0) return () => { cancelled = true; };
    const directory = path.slice(0, separator + 1);
    const manifestPath = `${directory}paper_reader_manifest.json`;
    void readLocalTextFileIfExists(manifestPath).catch(() => null).then((manifestText) => {
      if (cancelled || !manifestText) return;
      try {
        const parsed: unknown = JSON.parse(manifestText);
        if (isMineruCacheManifest(parsed)) {
          setPersistedQualitySummary(parsed.qualitySummary ?? null);
          setLastParseMeta({
            modelVersion: parsed.modelVersion,
            language: parsed.language,
            usedOcr: parsed.usedOcr,
            mineruOcrEnable: parsed.mineruOcrEnable,
            mineruVersion: parsed.mineruVersion,
          });
        }
      } catch {
        // Older or incomplete manifests are optional diagnostics metadata.
      }
    });
    return () => { cancelled = true; };
  }, [props.mineruPath, props.pdfSource]);

  useEffect(() => {
    let cancelled = false;
    const path = props.mineruPath.trim();
    if (!path || path.startsWith('cloud:')) return () => { cancelled = true; };
    const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    if (separator < 0) return () => { cancelled = true; };
    const directory = path.slice(0, separator + 1);
    const sourcePdfPath = props.pdfSource?.kind === 'local-path' ? props.pdfSource.path : undefined;
    void (async () => {
      let repairState = await readMineruRepairPatch(directory, sourcePdfPath).catch(() => null);
      if (!repairState?.pdfFingerprint && repairState?.fallbackOriginPdfPath) {
        repairState = await readMineruRepairPatch(directory, repairState.fallbackOriginPdfPath).catch(() => repairState);
      }
      if (cancelled) return;
      const patch = repairState?.patch as {
        sourceSignature?: string;
        pdfFingerprint?: string;
        stats?: { recoveredSlots?: number };
      } | null | undefined;
      const patchMatches = Boolean(patch
        && patch.sourceSignature === repairState?.sourceSignature
        && (!patch.pdfFingerprint || patch.pdfFingerprint === repairState?.pdfFingerprint));
      setPdfjsRecoveredSlots(patchMatches ? Math.max(0, patch?.stats?.recoveredSlots ?? 0) : 0);
    })();
    return () => { cancelled = true; };
  }, [props.mineruPath, props.pdfSource, repairPatchRevision]);

  const handleResidualQualitySummaryChange = useCallback((summary: MineruParseQualitySummary) => {
    setLiveQualitySummary(summary);
  }, []);
  const openForceOcrReparse = useCallback(() => {
    setDialogOcrMode('force');
    setReparseDialogOpen(true);
  }, []);
  const openReparseDialog = useCallback(() => {
    setDialogOcrMode(null);
    setReparseDialogOpen(true);
  }, []);
  const floatingAssistantChatProps = {
    sessions: props.qaSessions,
    globalSessions: props.qaGlobalSessions,
    activeSession: props.activeQaSession,
    currentPaperWorkspaceId: props.currentPaperWorkspaceId,
    selectedSessionId: props.selectedQaSessionId,
    messages: props.qaMessages,
    input: props.qaInput,
    loading: props.qaLoading,
    error: props.qaError,
    hasBlocks: props.blocks.length > 0,
    selectedExcerpt: props.selectedExcerpt,
    attachments: props.qaAttachments,
    qaModelPresets: props.qaModelPresets,
    selectedQaPresetId: props.selectedQaPresetId,
    qaRagEnabled: props.qaRagEnabled,
    qaRetrievalMode: props.qaRetrievalMode,
    retrievalRound: props.retrievalRound,
    retrievalMaxRounds: props.retrievalMaxRounds,
    retrievalSteps: props.retrievalSteps,
    retrievalCitations: props.retrievalCitations,
    retrievalTrace: props.retrievalTrace,
    qaScopeMode: props.qaScopeMode,
    qaScopePaperIds: props.qaScopePaperIds,
    qaScopePaperOptions: props.qaScopePaperOptions,
    qaScopeCategories: props.qaScopeCategories,
    qaQuickTemplates: props.qaQuickTemplates,
    qaCustomResearchSkills: props.qaCustomResearchSkills,
    activeResearchSkillId: props.activeResearchSkillId,
    onSelectResearchSkill: props.onSelectResearchSkill,
    chatFocusSignal: props.chatFocusSignal,
    activeNoteTitle: props.activeNoteTitle,
    qaAnswerRenderMode: props.qaAnswerRenderMode,
    qaReasoningEffort: props.qaReasoningEffort,
    screenshotLoading: props.screenshotLoading,
    runningSessionIds: props.qaRunningSessionIds ?? [],
    onInputChange: props.onQaInputChange,
    onSubmit: props.onQaSubmit,
    onStop: props.onQaStop,
    onQaPresetChange: props.onQaPresetChange,
    onQaRagEnabledChange: props.onQaRagEnabledChange,
    onQaRetrievalModeChange: props.onQaRetrievalModeChange,
    onQaScopeChange: props.onQaScopeChange,
    onQaAnswerRenderModeChange: props.onQaAnswerRenderModeChange,
    onQaReasoningEffortChange: props.onQaReasoningEffortChange,
    onSessionCreate: props.onQaSessionCreate,
    onSessionSelect: props.onQaSessionSelect,
    onSessionRename: props.onQaSessionRename,
    onSessionDelete: props.onQaSessionDelete,
    onSearchSessions: props.onQaSearchSessions,
    onRefreshSessions: props.onQaRefreshSessions,
    resolvePaperTitleByWorkspaceId: props.resolvePaperTitleByWorkspaceId,
    onExportSessionMarkdown: props.onQaExportSessionMarkdown,
    onSaveSessionAsNote: props.onQaSaveSessionAsNote,
    onRegenerateMessage: props.onQaRegenerateMessage,
    onEditAndResendMessage: props.onQaEditAndResendMessage,
    onDeleteMessage: props.onQaDeleteMessage,
    onAppendSelectedExcerpt: props.onAppendSelectedExcerptToQa,
    onSelectImageAttachments: props.onSelectImageAttachments,
    onSelectFileAttachments: props.onSelectFileAttachments,
    onAddAttachments: props.onAddAttachments,
    onCaptureScreenshot: props.onCaptureScreenshot,
    onCancelCaptureScreenshot: props.onCancelCaptureScreenshot,
    onRemoveAttachment: props.onRemoveAttachment,
    onCitationClick: props.onCitationClick,
    onCitationOpenInNewTab: props.onCitationOpenInNewTab,
    onCitationContext: props.onCitationContext,
    onSaveAssistantMessageAsNote: props.onSaveAssistantMessageAsNote,
    onAppendAssistantMessageToNote: props.onAppendAssistantMessageToNote,
  };

  useEffect(() => {
    if (workspaceStage !== 'reading') {
      setImmersiveReading(false);
    }
  }, [workspaceStage]);

  useEffect(() => {
    if (!active || !immersiveReading) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented && !hasVisibleReaderLayer(readerFloatingLayers)) {
        event.preventDefault();
        setImmersiveReading(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, immersiveReading]);

  // 多个阅读标签同时挂载且共用同一命令 id：只由当前激活的标签注册，避免隐藏标签覆盖或删除它。
  useEffect(() => {
    if (!active) {
      return undefined;
    }

    return registerCommands([buildReaderImmersiveCommand({
      available: workspaceStage === 'reading',
      localize: l,
      onToggle: () => setImmersiveReading((current) => !current),
    })]);
  }, [active, l, workspaceStage]);

  const immersiveVisibility = getReaderImmersiveVisibility(immersiveReading);

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-[var(--pq-bg)]">
      {immersiveVisibility.showHeader ? (
        <ReaderWorkspaceHeader
          paperId={currentDocument.source === 'native-library' ? currentDocument.itemKey : undefined}
          sourceLabel={sourceLabel}
          documentTitle={currentDocument.title}
          documentCreators={currentDocument.creators}
          documentYear={currentDocument.year}
          currentPdfName={currentPdfName}
          currentPdfVariantLabel={currentPdfVariantLabel}
          activeAttachmentId={currentDocument.activeAttachmentId}
          currentPdfPath={currentPdfPath}
          availablePdfOptions={availablePdfOptions}
          workspaceStage={workspaceStage}
          readingViewMode={readingViewMode}
          pdfCompareAvailable={pdfCompareAvailable}
          loading={loading}
          translating={translating}
          translationCancelling={translationCancelling}
          statusMessage={statusMessage}
          activeBlockSummary={activeBlockSummary}
          onStageChange={onStageChange}
          onReadingViewModeChange={onReadingViewModeChange}
          onCurrentPdfPathChange={onCurrentPdfPathChange}
          onOpenMineruJson={onOpenMineruJson}
          onCloudParse={onCloudParse}
          onForceReparse={openReparseDialog}
          onTranslateDocument={onTranslateDocument}
          onCancelTranslateDocument={onCancelTranslateDocument}
          onOpenPreferences={onOpenPreferences}
          onEnterImmersive={() => setImmersiveReading(true)}
        />
      ) : null}

      {error ? (
        <div className="border-b border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-6 py-3 text-sm text-[var(--pq-danger)] ">
          {error}
        </div>
      ) : null}

      {workspaceStage === 'overview' ? (
        <ReaderWorkspaceOverview
          currentDocument={props.currentDocument}
          paper={props.overviewPaper}
          storageDir={props.libraryStorageDir}
          mineruCacheDir={props.mineruCacheDir}
          mineruPath={props.mineruPath}
          originalPdfPath={props.originalPdfPath}
          autoLoadSiblingJson={props.autoLoadSiblingJson}
          operation={props.overviewOperation}
          translatedCount={props.translatedCount}
          onOpenPreferences={props.onOpenPreferences}
          selectedSectionTitle={props.selectedSectionTitle}
          currentPdfName={props.currentPdfName}
          currentJsonName={props.currentJsonName}
          loading={props.loading}
          translating={props.translating}
          translationCancelling={props.translationCancelling}
          blocks={props.blocks}
          translationProgressCompleted={props.translationProgressCompleted}
          translationProgressTotal={props.translationProgressTotal}
          paperSummary={props.paperSummary}
          paperSummaryLoading={props.paperSummaryLoading}
          summaryCacheLoading={props.summaryCacheLoading}
          summarySourceReady={props.summarySourceReady}
          paperSummaryError={props.paperSummaryError}
          onGenerateSummary={props.onGenerateSummary}
          onEnterReading={() => props.onStageChange('reading')}
          onOpenMineruJson={props.onOpenMineruJson}
          onCloudParse={props.onCloudParse}
          onForceReparse={openReparseDialog}
          reparseOpensDialog
          onTranslateDocument={props.onTranslateDocument}
          onCancelTranslateDocument={props.onCancelTranslateDocument}
          aiConfigured={props.overviewConfigured}
        />
      ) : (
        <ReadingStage
          {...props}
          immersiveReading={immersiveReading}
          exitControl={immersiveVisibility.showExitControl && (
            <IconButton onClick={() => setImmersiveReading(false)}
              title={l('退出沉浸', 'Exit immersive reading')} aria-label={l('退出沉浸', 'Exit immersive reading')}>
              <Minimize2 className="h-4 w-4" strokeWidth={1.8} />
            </IconButton>
          )}
          pdfjsRecoveredSlots={pdfjsRecoveredSlots}
          onResidualQualitySummaryChange={handleResidualQualitySummaryChange}
          onForceOcrReparse={openForceOcrReparse}
        />
      )}

      {assistantDetached ? (
        <FloatingAssistantPanel
          title={currentDocument.title}
          onAttachAssistant={props.onAttachAssistant}
          chatProps={floatingAssistantChatProps}
        />
      ) : null}

      <MineruReparseDialog
        open={reparseDialogOpen}
        uiLanguage={props.uiLanguage}
        defaultModelVersion={props.mineruModelVersion}
        defaultLanguage={props.mineruLanguage}
        defaultOcrMode={dialogOcrMode ?? props.mineruOcrMode}
        qualitySummary={liveQualitySummary ?? persistedQualitySummary}
        lastParseMeta={lastParseMeta}
        onConfirm={(overrides) => onForceReparse(overrides)}
        onClose={() => {
          setReparseDialogOpen(false);
          setDialogOcrMode(null);
        }}
      />

    </div>
  );
}

export default ReaderWorkspace;

