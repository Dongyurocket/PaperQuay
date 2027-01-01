import { askAboutBlockLabel } from './blockTypeLabel';
import { hasVisibleReaderLayer, readerFloatingLayers } from '../reader/readerEscape';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  RESIZE_END_EVENT,
  isPaneResizeActive,
} from '../reader/usePointerDragResize';
import {
  getAiRepairBatchSizePreference,
  getAiRepairPreferences,
  saveAiRepairBatchSizePreference,
  saveAiRepairPreferences,
} from '../../app/settings/appSettingsCache';
import {
  AI_REPAIR_BATCH_SIZE_DEFAULT,
  AI_REPAIR_BATCH_SIZE_PRESETS,
  normalizeAiRepairBatchSize,
} from '../../shared/appSettingsContract.cjs';
import {
  AlertTriangle,
  ArrowDown,
  Bot,
  CheckSquare,
  FilePlus2,
  FileSearch,
  Info,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Scan,
  Sparkles,
  Trash2,
  Type,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

import EmptyState from '../../components/EmptyState';
import { ContextMenu, type ContextMenuEntry } from '../../components/ContextMenu';
import { useLocaleText } from '../../i18n/uiLanguage';
import { confirmAction } from '../../ui/confirmHost';
import { toast } from '../../ui/toast';
import { IconButton } from '../../ui/button';
import { Button } from '../../ui/button';
import { Dialog } from '../../ui/dialog';
import { Menu, type MenuEntry } from '../../ui/menu';
import {
  allocatePdfToolbarOverflow,
  type PdfToolbarOverflowItem,
} from '../pdf/toolbar/pdfToolbarLogic';
import * as mineruAssets from '../../services/assets';
import { hasActiveTextSelection } from '../../utils/domSelection';
import {
  DEFAULT_AI_CROP_QUALITY,
  getPdfBlockCropDataUrl,
  getPdfPageBlockCropDataUrls,
} from '../pdf/pdfBlockCrop';
import { getAvailableReparseModelPresets, reparseBlockWithAi } from '../../services/blockReparse';
import {
  buildRenderableBlocks,
  extractCaptionFromMineruBlock,
  extractPlainCaptionFromMineruBlock,
  extractMineruHeadingLevel,
  extractTableFootnoteFromMineruBlock,
  extractTableHtmlFromMineruBlock,
  extractTextFromMineruBlock,
  renderListMarkdownContent,
} from '../../services/mineru';
import { isPageDecorationBlockType } from '../../shared/typographyNormalize.cjs';
import { htmlTableToMarkdown } from '../../utils/markdown';
import type { BlockReparseOverrideApi } from '../../services/blockReparseOverrides';
import type {
  MineruParseQualityAssessment,
  MineruParseQualityIncrementalState,
  MineruParseQualitySummary,
} from '../reader/parseQuality';
import {
  assessMineruBlockListQuality,
  assessMineruParseQualityChunked,
  createEmptyParseQualitySummary,
  finalizeParseQualityIncrementalState,
  updateParseQualityIncrementalState,
} from '../reader/parseQuality';
import type {
  PdfSource,
  PositionedMineruBlock,
  QaModelPreset,
  ReaderFontFamily,
  SelectedExcerpt,
  TextSelectionPayload,
  TranslationDisplayMode,
  TranslationMap,
} from '../../types/reader';
import { isValidBBox } from '../../utils/bbox';
import { cn } from '../../utils/cn';
import {
  VirtualSizeIndex,
  areVirtualWindowsEqual,
  type VirtualWindow,
} from '../../utils/virtualWindow';
import { BlockItem } from './blockViewerContent';
import {
  extractStructuredBlocksPayload,
  type StructuredBlocksPayload,
} from './blockSourceExtractor';
import { MultiBlockSelectionBar } from './MultiBlockSelectionBar';
import {
  collectSelectedBlockIds,
  handleMathAwareCopy,
  serializeBlockSelectionRange,
} from './blockSelectionSerializer';
import { BlockReparseModal } from './BlockReparseModal';
import { ParseEditsDialog } from './ParseEditsDialog';
import {
  clampAiRepairConcurrency,
  createAiRepairPageCropScheduler,
  DEFAULT_AI_REPAIR_CONCURRENCY,
  DEFAULT_AI_REPAIR_CROP_MAX_BYTES,
  DEFAULT_AI_REPAIR_CROP_PAGE_WINDOW,
  runAiRepairBatch,
  type AiRepairBatchProgress,
} from './aiRepairBatchRunner';
import {
  BLOCK_ITEM_GAP_PX,
  BLOCK_WINDOW_OVERSCAN,
  BLOCK_WINDOW_VIEWPORT_FALLBACK_PX,
  DEFAULT_MAX_PINNED_SELECTION_SPAN,
  estimateBlockHeight,
  expandVirtualWindowForSelection,
  extractBlockTextMetrics,
  getBlockTextMetrics,
  resolveBlockListScrollTransition,
  resolvePageBlockIds,
  resolveSectionBlockIds,
  type BlockHeightEstimateInput,
  type BlockTextMetrics,
} from './blockViewerWindow';

export const BLOCK_TOOLBAR_COMPACT_MAX_WIDTH = 680;
const BLOCK_TOOLBAR_PADDING_AND_GAP_PX = 20;
const BLOCK_TOOLBAR_OVERFLOW_BUTTON_WIDTH = 38;

function estimateToolbarTextPx(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x7f ? 11.5 : 6.6;
  }
  return Math.ceil(width);
}

export function estimateBlockToolbarDisplayModeWidth(labels: readonly string[]): number {
  return labels.reduce((sum, label) => sum + estimateToolbarTextPx(label) + 20, 0) + 12;
}

export interface BlockToolbarOverflowInput {
  containerWidth: number;
  displayModeLabels: readonly string[];
  displayModeCompactLabels: readonly string[];
  hasEdits: boolean;
  hasFontToggle: boolean;
  multiSelectLabel: string;
  editsLabel: string;
  fontLabel: string;
}

export function allocateBlockToolbarOverflow(
  input: BlockToolbarOverflowInput,
): {
  compactLabels: boolean;
  visible: string[];
  overflow: string[];
} {
  const { containerWidth } = input;
  const compactLabels =
    Number.isFinite(containerWidth) &&
    containerWidth > 0 &&
    containerWidth <= BLOCK_TOOLBAR_COMPACT_MAX_WIDTH;
  const displayModeWidth = estimateBlockToolbarDisplayModeWidth(
    compactLabels ? input.displayModeCompactLabels : input.displayModeLabels,
  );

  const items: PdfToolbarOverflowItem[] = [
    { id: 'info', width: 34, priority: 30 },
    {
      id: 'multiSelect',
      width: estimateToolbarTextPx(input.multiSelectLabel) + 38,
      priority: 70,
    },
    ...(input.hasEdits
      ? [
          {
            id: 'edits',
            width: estimateToolbarTextPx(input.editsLabel) + 40,
            priority: 60,
          },
        ]
      : []),
    { id: 'displayMode', width: displayModeWidth, priority: 100 },
    ...(input.hasFontToggle
      ? [
          {
            id: 'font',
            width: estimateToolbarTextPx(input.fontLabel) + 38,
            priority: 50,
          },
        ]
      : []),
    { id: 'zoom', width: 112, priority: 90 },
  ];

  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      compactLabels: false,
      visible: items.map((item) => item.id),
      overflow: [],
    };
  }

  const usableWidth = Math.max(0, containerWidth - BLOCK_TOOLBAR_PADDING_AND_GAP_PX);
  const gapTotal = Math.max(0, items.length - 1) * 6;
  const totalWidth = items.reduce((sum, item) => sum + item.width, 0) + gapTotal;
  if (totalWidth <= usableWidth) {
    return {
      compactLabels,
      visible: items.map((item) => item.id),
      overflow: [],
    };
  }

  const itemsWithGap: PdfToolbarOverflowItem[] = items.map((item) => ({
    ...item,
    width: item.width + 6,
  }));
  const allocated = allocatePdfToolbarOverflow(
    itemsWithGap,
    usableWidth,
    BLOCK_TOOLBAR_OVERFLOW_BUTTON_WIDTH,
  );
  return {
    compactLabels,
    visible: allocated.visible,
    overflow: allocated.overflow,
  };
}

export interface BlockViewerLayoutParams {
  scale: number;
  compactMode: boolean;
  bilingual: boolean;
  translationDisplayMode: TranslationDisplayMode;
  readerFontFamily: ReaderFontFamily;
}

export function hasBlockViewerLayoutChanged(
  previous: BlockViewerLayoutParams,
  next: BlockViewerLayoutParams,
): boolean {
  return (
    previous.scale !== next.scale ||
    previous.compactMode !== next.compactMode ||
    previous.bilingual !== next.bilingual ||
    previous.translationDisplayMode !== next.translationDisplayMode ||
    previous.readerFontFamily !== next.readerFontFamily
  );
}

export function isOnlyBlockViewerScaleChanged(
  previous: BlockViewerLayoutParams,
  next: BlockViewerLayoutParams,
): boolean {
  return (
    previous.scale !== next.scale &&
    previous.compactMode === next.compactMode &&
    previous.bilingual === next.bilingual &&
    previous.translationDisplayMode === next.translationDisplayMode &&
    previous.readerFontFamily === next.readerFontFamily
  );
}

export interface BlockViewerProps {
  paperId?: string;
  workspaceId?: string;
  /** 传入后由各 BlockItem 局部订阅悬停状态，避免父组件因鼠标悬停全树重渲染。 */
  tabId?: string;
  blocks: PositionedMineruBlock[];
  /** 可选外部块索引 Map，传入时直接复用避免重复建表。 */
  blockById?: ReadonlyMap<string, PositionedMineruBlock>;
  mineruPath: string;
  parsePath?: string;
  pdfSource?: PdfSource;
  translations: TranslationMap;
  /** 可选 O(1) 译文计数，传入时直接复用而不再扫描 translations 对象。 */
  translatedCount?: number;
  translationDisplayMode: TranslationDisplayMode;
  translationLanguageLabel: string;
  activeBlockId: string | null;
  hoveredBlockId?: string | null;
  onBlockHover?: (blockId: string | null) => void;
  scrollSignal: number;
  compactMode: boolean;
  showBlockMeta: boolean;
  readerFontFamily?: ReaderFontFamily;
  onReaderFontFamilyChange?: (fontFamily: ReaderFontFamily) => void;
  hidePageDecorations?: boolean;
  hideToolbar?: boolean;
  smoothScroll: boolean;
  active?: boolean;
  translationBusy?: boolean;
  onBlockClick: (block: PositionedMineruBlock) => void;
  onAddBlockToNote?: (block: PositionedMineruBlock, selection: TextSelectionPayload) => void;
  onAskBlockInQa?: (block: PositionedMineruBlock) => void;
  activeExcerptCardTitle?: string | null;
  onDistillBlocks?: (options: { excerpt: SelectedExcerpt; appendToActiveCard?: boolean }) => void;
  onAddBlocksToNote?: (excerpt: SelectedExcerpt) => void;
  onAddBlocksToQa?: (excerpt: SelectedExcerpt) => void;
  onRetranslateBlock?: (block: PositionedMineruBlock) => void;
  /** AI 重解析覆盖：与翻译流程共享同一份状态。 */
  blockReparse: BlockReparseOverrideApi;
  /** 修复文本保存或恢复后触发（用于按新源文本重译该块）。 */
  onBlockReparseApplied?: (block: PositionedMineruBlock) => void;
  /** 批量修复完成后统一触发，传入批前已有译文且本次修复成功的块列表。 */
  onBlocksReparseApplied?: (blocks: PositionedMineruBlock[]) => void;
  onTranslationDisplayModeChange?: (mode: TranslationDisplayMode) => void;
  onTextSelect?: (selection: TextSelectionPayload) => void;
  pdfjsRecoveredSlots?: number;
  onResidualQualitySummaryChange?: (summary: MineruParseQualitySummary) => void;
  onForceOcrReparse?: () => void;
  onCloudParse?: () => void;
  onOpenMineruJson?: () => void;
  parseLoading?: boolean;
}

const CONTENT_MIN_SCALE = 0.85;
const CONTENT_MAX_SCALE = 1.45;
const CONTENT_SCALE_STEP = 0.05;
const AI_REPAIR_CONCURRENCY_OPTIONS = [1, 2, 3, 4, 6, 8, 12, 16] as const;
const ASYNC_PARSE_QUALITY_BLOCK_THRESHOLD = 500;
const VISUAL_RESIZE_INVARIANT_TYPES = new Set(['image', 'table', 'equation']);
const SCALAR_ESTIMATE_SKIP_KEYS = new Set([
  'type',
  'raw_type',
  'bbox',
  'path',
  'img_path',
  'image_path',
  'image_source',
  'table_type',
  'table_nest_level',
  'level',
  'text_level',
  'math_type',
  'list_type',
  'item_type',
  'bboxCoordinateSystem',
  'bboxPageSize',
]);
const BLOCK_SCALAR_METRICS_CACHE = new WeakMap<PositionedMineruBlock, BlockTextMetrics>();
const EMPTY_POSITIONED_BLOCKS: PositionedMineruBlock[] = [];
const EMPTY_SELECTED_ORDER_MAP = new Map<string, number>();
const EMPTY_STRUCTURED_BLOCKS_PAYLOAD: StructuredBlocksPayload = {
  text: '',
  totalChars: 0,
  blockIds: [],
  structuredBlocks: [],
  sectionPath: [],
  pageRange: undefined,
  pdfLocation: undefined,
  selectedBlockCount: 0,
  formulaCount: 0,
  tableCount: 0,
  truncated: false,
  truncatedReason: undefined,
  toSelectedExcerpt: () => ({
    text: '',
    source: 'blocks',
    origin: 'pdf-block',
    blockId: undefined,
    blockIds: [],
    structuredBlocks: [],
    sectionPath: [],
    pageRange: undefined,
    pdfLocation: undefined,
    createdAt: Date.now(),
  }),
};

interface FrozenTextSelection {
  startBlockId: string;
  startOffset: number;
  endBlockId: string;
  endOffset: number;
  activeRange: { minIndex: number; maxIndex: number } | null;
}

function resolveOptionalAssetUrlToDataUrl(url: string): Promise<string> {
  const resolver = (
    mineruAssets as { resolveAssetUrlToDataUrl?: (input: string) => Promise<string> }
  ).resolveAssetUrlToDataUrl;
  return typeof resolver === 'function' ? resolver(url) : Promise.resolve(url);
}

function accumulateRawContentMetrics(
  input: unknown,
  acc: { trimmedLength: number; effectiveChars: number; explicitLineBreaks: number; parts: number },
): void {
  if (input == null) return;
  if (typeof input === 'string') {
    if (!input) return;
    const metrics = extractBlockTextMetrics(input);
    if (metrics.trimmedLength > 0) {
      if (acc.parts > 0) {
        acc.trimmedLength += 1;
        acc.effectiveChars += 1;
      }
      acc.trimmedLength += metrics.trimmedLength;
      acc.effectiveChars += metrics.effectiveChars;
      acc.explicitLineBreaks += metrics.explicitLineBreaks;
      acc.parts += 1;
    }
    return;
  }
  if (typeof input === 'number' || typeof input === 'boolean') {
    const str = String(input);
    if (acc.parts > 0) {
      acc.trimmedLength += 1;
      acc.effectiveChars += 1;
    }
    acc.trimmedLength += str.length;
    acc.effectiveChars += str.length;
    acc.parts += 1;
    return;
  }
  if (Array.isArray(input)) {
    for (let index = 0; index < input.length; index += 1) {
      accumulateRawContentMetrics(input[index], acc);
    }
    return;
  }
  if (typeof input === 'object') {
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (SCALAR_ESTIMATE_SKIP_KEYS.has(key)) continue;
      accumulateRawContentMetrics(value, acc);
    }
  }
}

function getBlockHeightEstimateInput(
  block: PositionedMineruBlock,
  overrideMarkdown?: string,
): BlockHeightEstimateInput {
  if (overrideMarkdown?.trim()) {
    const metrics = getBlockTextMetrics({ type: block.type, plainText: overrideMarkdown });
    return metrics
      ? {
          type: block.type,
          effectiveChars: metrics.effectiveChars,
          explicitLineBreaks: metrics.explicitLineBreaks,
        }
      : { type: block.type, plainText: overrideMarkdown };
  }
  if (block.type === 'image' || block.type === 'table' || block.type === 'equation') {
    return { type: block.type };
  }
  let cached = BLOCK_SCALAR_METRICS_CACHE.get(block);
  if (!cached) {
    if (block.textOverride?.trim()) {
      cached = extractBlockTextMetrics(block.textOverride);
    } else {
      const acc = { trimmedLength: 0, effectiveChars: 0, explicitLineBreaks: 0, parts: 0 };
      accumulateRawContentMetrics(block.content, acc);
      cached = {
        trimmedLength: acc.trimmedLength,
        effectiveChars: acc.effectiveChars,
        explicitLineBreaks: acc.explicitLineBreaks,
      };
    }
    BLOCK_SCALAR_METRICS_CACHE.set(block, cached);
  }
  return {
    type: block.type,
    effectiveChars: cached.effectiveChars,
    explicitLineBreaks: cached.explicitLineBreaks,
  };
}

function computeBlockRowSize(
  blocks: readonly PositionedMineruBlock[],
  index: number,
  heightMap: Record<string, number>,
  blockOverrides: Record<string, string>,
  scale: number,
  compactMode: boolean,
  bilingual: boolean,
): number {
  const block = blocks[index];
  if (!block) {
    return 0;
  }
  const measured = heightMap[block.blockId];
  const content =
    measured ??
    estimateBlockHeight(getBlockHeightEstimateInput(block, blockOverrides[block.blockId]), {
      scale,
      compactMode,
      bilingual,
    });
  return content + (index < blocks.length - 1 ? BLOCK_ITEM_GAP_PX : 0);
}

function resolveSelectionBlockElement(
  content: HTMLElement,
  node: Node,
): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE
    ? node as Element
    : node.parentElement;
  const block = element?.closest('[data-block-id]');
  return block instanceof HTMLElement && content.contains(block) ? block : null;
}

function resolveTextOffsetWithinElement(
  element: HTMLElement,
  node: Node,
  offset: number,
): number | null {
  if (!element.contains(node)) {
    return null;
  }
  try {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.setEnd(node, offset);
    return range.toString().length;
  } catch {
    return null;
  }
}

function resolveElementPointAtTextOffset(
  element: HTMLElement,
  textOffset: number,
): { node: Node; offset: number } {
  let remaining = Math.max(0, textOffset);
  let lastTextNode: Text | null = null;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();

  while (current) {
    const textNode = current as Text;
    const length = textNode.length;
    lastTextNode = textNode;
    if (remaining <= length) {
      return { node: textNode, offset: remaining };
    }
    remaining -= length;
    current = walker.nextNode();
  }

  if (lastTextNode) {
    return { node: lastTextNode, offset: lastTextNode.length };
  }
  return { node: element, offset: element.childNodes.length };
}

function clampContentScale(nextScale: number) {
  return Math.min(CONTENT_MAX_SCALE, Math.max(CONTENT_MIN_SCALE, Number(nextScale.toFixed(2))));
}

function getScopedSelectionPayload(
  container: HTMLElement | null,
  blockRefs: Record<string, HTMLDivElement | null>,
  blocks: PositionedMineruBlock[],
  blockIndexById?: ReadonlyMap<string, number>,
): TextSelectionPayload | null {
  const selection = window.getSelection();

  if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }

  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }

  const { text, blockIds: serializedBlockIds } = serializeBlockSelectionRange(range, container);
  if (!text) return null;
  const blockIds = serializedBlockIds.filter((blockId) => Boolean(blockRefs[blockId]));
  const selectedBlocks: PositionedMineruBlock[] = [];
  if (blockIndexById) {
    for (const id of blockIds) {
      const index = blockIndexById.get(id);
      if (index !== undefined && blocks[index]) {
        selectedBlocks.push(blocks[index]);
      }
    }
  } else {
    const blocksById = new Map(blocks.map((block) => [block.blockId, block]));
    for (const id of blockIds) {
      const block = blocksById.get(id);
      if (block) selectedBlocks.push(block);
    }
  }
  const firstLocatedBlock = selectedBlocks.find((block) => isValidBBox(block.bbox));
  let startPage = Infinity;
  let endPage = -Infinity;
  for (let index = 0; index < selectedBlocks.length; index += 1) {
    const page = selectedBlocks[index].pageIndex + 1;
    if (page < startPage) startPage = page;
    if (page > endPage) endPage = page;
  }
  const rangeRect = range.getBoundingClientRect();
  const anchorClientX =
    rangeRect.width > 0 ? rangeRect.left + rangeRect.width / 2 : rangeRect.left;
  const anchorClientY = rangeRect.bottom;
  const anchorClientRect =
    rangeRect.width > 0 && rangeRect.height > 0
      ? {
          left: rangeRect.left,
          top: rangeRect.top,
          width: rangeRect.width,
          height: rangeRect.height,
        }
      : undefined;

  return {
    text,
    anchorClientX,
    anchorClientY,
    anchorClientRect,
    placement: 'bottom',
    blockId: blockIds[0],
    blockIds,
    pdfLocation: firstLocatedBlock
      ? {
          pageNumber: firstLocatedBlock.pageIndex + 1,
          bbox: firstLocatedBlock.bbox,
          bboxCoordinateSystem: firstLocatedBlock.bboxCoordinateSystem,
          bboxPageSize: firstLocatedBlock.bboxPageSize,
        }
      : undefined,
    pageRange: selectedBlocks.length
      ? { startPage, endPage }
      : undefined,
  };
}

function createBlockSelectionPayload(
  block: PositionedMineruBlock,
  text: string,
  point: { clientX: number; clientY: number },
): TextSelectionPayload {
  return {
    text,
    anchorClientX: point.clientX,
    anchorClientY: point.clientY,
    placement: 'bottom',
    blockId: block.blockId,
    pdfLocation: block.bbox
      ? {
          pageNumber: block.pageIndex + 1,
          bbox: block.bbox,
          bboxCoordinateSystem: block.bboxCoordinateSystem,
          bboxPageSize: block.bboxPageSize,
        }
      : undefined,
  };
}

function selectionBelongsToContainer(container: HTMLElement | null) {
  const selection = window.getSelection();

  if (!container || !selection) {
    return false;
  }

  if (
    (selection.anchorNode && container.contains(selection.anchorNode)) ||
    (selection.focusNode && container.contains(selection.focusNode))
  ) {
    return true;
  }

  if (selection.rangeCount === 0) {
    return false;
  }

  return container.contains(selection.getRangeAt(0).commonAncestorContainer);
}

function BlockViewer({
  paperId, workspaceId,
  tabId,
  blocks,
  blockById: _externalBlockById,
  mineruPath,
  parsePath,
  pdfSource,
  translations,
  translatedCount: translatedCountProp,
  translationDisplayMode,
  translationLanguageLabel,
  activeBlockId,
  hoveredBlockId = null,
  onBlockHover,
  scrollSignal,
  compactMode,
  showBlockMeta,
  readerFontFamily = 'sans',
  onReaderFontFamilyChange,
  hidePageDecorations = false,
  hideToolbar = false,
  smoothScroll,
  active = true,
  translationBusy = false,
  onBlockClick,
  onAddBlockToNote,
  onAskBlockInQa,
  activeExcerptCardTitle,
  onDistillBlocks,
  onAddBlocksToNote,
  onAddBlocksToQa,
  onRetranslateBlock,
  blockReparse,
  onBlockReparseApplied,
  onBlocksReparseApplied,
  onTranslationDisplayModeChange,
  onTextSelect,
  pdfjsRecoveredSlots = 0,
  onResidualQualitySummaryChange,
  onForceOcrReparse,
  onCloudParse,
  onOpenMineruJson,
  parseLoading = false,
}: BlockViewerProps) {
  const l = useLocaleText();
  const {
    edits,
    editCount,
    staleCount,
    hiddenBlockIds,
    overrides: blockOverrides,
    storageReady,
    storageError,
  } = blockReparse;
  const blockReparseRef = useRef(blockReparse);
  blockReparseRef.current = blockReparse;
  const aiRepairScopeRef = useRef({ mineruPath, parsePath });
  aiRepairScopeRef.current = { mineruPath, parsePath };
  const visibleBlocks = useMemo(
    () => {
      const pageContentBlocks = blocks.filter(
        (block) => !block.contentSourceBlockId && !hiddenBlockIds.has(block.blockId),
      );

      return hidePageDecorations
        ? pageContentBlocks.filter((block) => !isPageDecorationBlockType(block.type))
        : pageContentBlocks;
    },
    [blocks, hiddenBlockIds, hidePageDecorations],
  );
  const visibleBlockIndexById = useMemo(
    () => new Map(visibleBlocks.map((block, index) => [block.blockId, index])),
    [visibleBlocks],
  );
  const hasVisibleBlocks = visibleBlocks.length > 0;
  const [contentScale, setContentScale] = useState(1);
  const bilingualReading = translationDisplayMode === 'bilingual';
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedBlockIds, setSelectedBlockIds] = useState<Set<string>>(() => new Set());
  const [lastSelectedAnchorId, setLastSelectedAnchorId] = useState<string | null>(null);
  const [multiSelectSource, setMultiSelectSource] = useState<'original' | 'translated'>('original');
  const toolbarHostRef = useRef<HTMLDivElement | null>(null);
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const [toolbarOverflowMenu, setToolbarOverflowMenu] = useState<{
    x: number;
    y: number;
    anchor: HTMLButtonElement;
  } | null>(null);
  const selectionStateRef = useRef({
    multiSelectMode,
    lastSelectedAnchorId,
    visibleBlocks,
    visibleBlockIndexById,
  });
  selectionStateRef.current = {
    multiSelectMode,
    lastSelectedAnchorId,
    visibleBlocks,
    visibleBlockIndexById,
  };
  const exitMultiSelect = useCallback(() => {
    setMultiSelectMode(false);
    setSelectedBlockIds(new Set());
    setLastSelectedAnchorId(null);
    setMultiSelectSource('original');
  }, []);
  useEffect(() => {
    exitMultiSelect();
    selectionAnchorBlockIndexRef.current = null;
    activeSelectionBlockRangeRef.current = null;
    isPointerSelectingRef.current = false;
    spanCappedToastShownRef.current = false;
  }, [mineruPath, exitMultiSelect]);
  useEffect(() => {
    setSelectedBlockIds((current) => {
      if (current.size === 0) return current;
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (visibleBlockIndexById.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
    setLastSelectedAnchorId((current) =>
      current && visibleBlockIndexById.has(current) ? current : null,
    );
  }, [visibleBlockIndexById]);
  const handleMultiSelectBlock = useCallback((block: PositionedMineruBlock, event: ReactMouseEvent): boolean => {
    const state = selectionStateRef.current;
    const anchorIndex = state.lastSelectedAnchorId
      ? (state.visibleBlockIndexById
          ? (state.visibleBlockIndexById.get(state.lastSelectedAnchorId) ?? -1)
          : state.visibleBlocks.findIndex((item) => item.blockId === state.lastSelectedAnchorId))
      : -1;
    const rangeSelect = event.shiftKey && anchorIndex >= 0;
    if (!state.multiSelectMode && !event.ctrlKey && !event.metaKey && !rangeSelect) return false;
    event.preventDefault();
    setMultiSelectMode(true);
    if (rangeSelect) {
      const endIndex = state.visibleBlockIndexById
        ? (state.visibleBlockIndexById.get(block.blockId) ?? -1)
        : state.visibleBlocks.findIndex((item) => item.blockId === block.blockId);
      if (endIndex >= 0) {
        const ids = state.visibleBlocks.slice(Math.min(anchorIndex, endIndex), Math.max(anchorIndex, endIndex) + 1)
          .map((item) => item.blockId);
        setSelectedBlockIds((current) => new Set([...current, ...ids]));
      }
    } else {
      setSelectedBlockIds((current) => {
        const next = new Set(current);
        if (next.has(block.blockId)) next.delete(block.blockId);
        else next.add(block.blockId);
        return next;
      });
      setLastSelectedAnchorId(block.blockId);
    }
    return true;
  }, []);
  const removeSelectedBlock = useCallback((blockId: string) => {
    setSelectedBlockIds((current) => {
      const next = new Set(current);
      next.delete(blockId);
      return next;
    });
    setLastSelectedAnchorId((current) => current === blockId ? null : current);
  }, []);
  const selectedBlocks = useMemo(
    () => (
      selectedBlockIds.size === 0
        ? EMPTY_POSITIONED_BLOCKS
        : visibleBlocks.filter((block) => selectedBlockIds.has(block.blockId))
    ),
    [selectedBlockIds, visibleBlocks],
  );
  const selectedOrderById = useMemo(
    () => (
      selectedBlocks.length === 0
        ? EMPTY_SELECTED_ORDER_MAP
        : new Map(selectedBlocks.map((block, index) => [block.blockId, index + 1]))
    ),
    [selectedBlocks],
  );
  const multiSelectTranslations =
    multiSelectSource === 'original' ? undefined : translations;
  const multiSelectPayload = useMemo(() => {
    if (selectedBlockIds.size === 0) {
      return EMPTY_STRUCTURED_BLOCKS_PAYLOAD;
    }
    return extractStructuredBlocksPayload({
      visibleBlocks,
      selectedBlockIds,
      blockOverrides,
      translations: multiSelectTranslations,
      preferredSource: multiSelectSource,
    });
  }, [visibleBlocks, selectedBlockIds, blockOverrides, multiSelectTranslations, multiSelectSource]);
  const hasSelectedTranslations =
    selectedBlocks.length > 0 && selectedBlocks.some((block) => Boolean(translations[block.blockId]?.trim()));

  const syncQualityAssessment = useMemo<MineruParseQualityAssessment | null>(() => {
    if (visibleBlocks.length > ASYNC_PARSE_QUALITY_BLOCK_THRESHOLD) {
      return null;
    }
    return assessMineruBlockListQuality(visibleBlocks, {
      blockOverrides,
      pdfjsRecoveredSlots,
      blockIndexById: visibleBlockIndexById,
    });
  }, [blockOverrides, pdfjsRecoveredSlots, visibleBlockIndexById, visibleBlocks]);

  const [asyncQualityState, setAsyncQualityState] = useState<{
    summary: MineruParseQualitySummary;
    residualBlockIds: string[];
    ready: boolean;
  }>(() => ({
    summary: createEmptyParseQualitySummary(pdfjsRecoveredSlots),
    residualBlockIds: [],
    ready: false,
  }));
  const incrementalQualityRef = useRef<{
    visibleBlocks: PositionedMineruBlock[];
    blockOverrides: Record<string, string>;
    state: MineruParseQualityIncrementalState;
  } | null>(null);

  useEffect(() => {
    if (visibleBlocks.length <= ASYNC_PARSE_QUALITY_BLOCK_THRESHOLD) {
      incrementalQualityRef.current = null;
      return undefined;
    }

    const existing = incrementalQualityRef.current;
    if (existing && existing.visibleBlocks === visibleBlocks) {
      const prevOverrides = existing.blockOverrides;
      if (prevOverrides !== blockOverrides) {
        const changedIds = new Set<string>();
        for (const id of Object.keys(prevOverrides)) {
          if (prevOverrides[id] !== blockOverrides[id]) changedIds.add(id);
        }
        for (const id of Object.keys(blockOverrides)) {
          if (prevOverrides[id] !== blockOverrides[id]) changedIds.add(id);
        }
        for (const id of changedIds) {
          const index = visibleBlockIndexById.get(id);
          if (index !== undefined) {
            updateParseQualityIncrementalState(existing.state, visibleBlocks[index], blockOverrides[id]);
          }
        }
        existing.blockOverrides = blockOverrides;
      }
      const finalized = finalizeParseQualityIncrementalState(existing.state, {
        pdfjsRecoveredSlots,
        blockIndexById: visibleBlockIndexById,
      });
      setAsyncQualityState({
        summary: finalized.summary,
        residualBlockIds: finalized.residualBlockIds,
        ready: true,
      });
      return undefined;
    }

    incrementalQualityRef.current = null;
    const controller = new AbortController();
    void assessMineruParseQualityChunked(visibleBlocks, {
      blockOverrides,
      pdfjsRecoveredSlots,
      signal: controller.signal,
    }).then((assessment) => {
      if (!assessment || controller.signal.aborted) {
        return;
      }
      incrementalQualityRef.current = {
        visibleBlocks,
        blockOverrides,
        state: assessment.state,
      };
      setAsyncQualityState({
        summary: assessment.summary,
        residualBlockIds: assessment.residualBlockIds,
        ready: true,
      });
    });

    return () => {
      controller.abort();
    };
  }, [blockOverrides, pdfjsRecoveredSlots, visibleBlockIndexById, visibleBlocks]);

  const diagnosticQuality = syncQualityAssessment
    ? syncQualityAssessment.summary
    : asyncQualityState.summary;
  const residualBlockIds = syncQualityAssessment
    ? syncQualityAssessment.residualBlockIds
    : asyncQualityState.residualBlockIds;
  const qualityReady = syncQualityAssessment !== null || asyncQualityState.ready;
  useEffect(() => {
    if (!qualityReady) return;
    onResidualQualitySummaryChange?.(diagnosticQuality);
  }, [diagnosticQuality, onResidualQualitySummaryChange, qualityReady]);

  const heightMapRef = useRef<Record<string, number>>({});
  const sizeIndexRef = useRef<VirtualSizeIndex | null>(null);
  const [blockWindow, setBlockWindow] = useState<VirtualWindow>(() => {
    const initialIndex = new VirtualSizeIndex(visibleBlocks.length, (index) =>
      computeBlockRowSize(
        visibleBlocks,
        index,
        heightMapRef.current,
        blockOverrides,
        contentScale,
        compactMode,
        bilingualReading,
      ),
    );
    sizeIndexRef.current = initialIndex;
    return initialIndex.resolveWindow({
      scrollOffset: 0,
      viewportSize: BLOCK_WINDOW_VIEWPORT_FALLBACK_PX,
      overscan: BLOCK_WINDOW_OVERSCAN,
    });
  });
  const renderableBlocks = useMemo(
    () =>
      buildRenderableBlocks(
        visibleBlocks.slice(blockWindow.startIndex, blockWindow.endIndex),
        mineruPath,
      ),
    [blockWindow.endIndex, blockWindow.startIndex, mineruPath, visibleBlocks],
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const itemResizeObserverRef = useRef<ResizeObserver | null>(null);
  const windowRafRef = useRef(0);
  const selectionChangeRafRef = useRef(0);
  const visibleBlocksIdentityRef = useRef(visibleBlocks);
  const documentKeyRef = useRef(mineruPath);
  const lastScrolledRequestRef = useRef<string | null>(null);
  const lastSelectionRef = useRef<{ text: string; emittedAt: number } | null>(null);
  const selectionStartedInsideRef = useRef(false);
  const selectionAnchorBlockIndexRef = useRef<number | null>(null);
  const isPointerSelectingRef = useRef(false);
  const activeSelectionBlockRangeRef = useRef<{ minIndex: number; maxIndex: number } | null>(null);
  const selectionCollapsedDuringResizeRef = useRef(false);
  const pendingFrozenSelectionRef = useRef<FrozenTextSelection | null>(null);
  const spanCappedToastShownRef = useRef(false);
  const selectionCommitTimerRef = useRef<number | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    block: PositionedMineruBlock;
    x: number;
    y: number;
  } | null>(null);
  const [flashBlockId, setFlashBlockId] = useState<string | null>(null);
  const [cropBlockIds, setCropBlockIds] = useState<Set<string>>(() => new Set());
  const [reparseTarget, setReparseTarget] = useState<{
    block: PositionedMineruBlock;
    initialText: string;
    currentText: string;
    mode: 'manual' | 'ai';
  } | null>(null);
  const [editsDialogOpen, setEditsDialogOpen] = useState(false);
  const [dismissedDiagnosticPaths, setDismissedDiagnosticPaths] = useState<Set<string>>(() => new Set());
  const [residualCursor, setResidualCursor] = useState(0);
  const [visionPresets, setVisionPresets] = useState<QaModelPreset[]>([]);
  const [visionPresetId, setVisionPresetId] = useState('');
  const [aiRepairConcurrency, setAiRepairConcurrency] = useState<number>(() =>
    clampAiRepairConcurrency(getAiRepairPreferences().aiRepairConcurrency, DEFAULT_AI_REPAIR_CONCURRENCY),
  );
  const [aiRepairBatchSize, setAiRepairBatchSize] = useState<number>(() =>
    normalizeAiRepairBatchSize(getAiRepairBatchSizePreference()),
  );
  const [aiRepairLowReasoning, setAiRepairLowReasoning] = useState<boolean>(() =>
    getAiRepairPreferences().aiRepairLowReasoning,
  );
  const [aiRepairDialogOpen, setAiRepairDialogOpen] = useState(false);
  const [aiRepairRunning, setAiRepairRunning] = useState(false);
  const [aiRepairSnapshotTotal, setAiRepairSnapshotTotal] = useState(0);
  const [aiRepairProgress, setAiRepairProgress] = useState<AiRepairBatchProgress>({
    completed: 0,
    succeeded: 0,
    failed: 0,
    inFlight: 0,
    total: 0,
    savedCount: 0,
    rateLimited: false,
  });
  const [aiRepairFailedBlocks, setAiRepairFailedBlocks] = useState<PositionedMineruBlock[]>([]);
  const [aiRepairSummary, setAiRepairSummary] = useState('');
  const [aiRepairError, setAiRepairError] = useState('');
  const aiRepairAbortControllerRef = useRef<AbortController | null>(null);
  const aiRepairBatchGenerationRef = useRef(0);
  useEffect(() => {
    if (!active || !multiSelectMode) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || contextMenu || reparseTarget
        || editsDialogOpen || aiRepairDialogOpen
        || hasVisibleReaderLayer(readerFloatingLayers)) return;
      event.preventDefault();
      exitMultiSelect();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [active, multiSelectMode, contextMenu, reparseTarget, editsDialogOpen, aiRepairDialogOpen, exitMultiSelect]);

  const refreshVisionPresets = useCallback(() => {
    let disposed = false;
    void getAvailableReparseModelPresets().then((presets) => {
      if (disposed) return;
      const availableVisionPresets = presets.filter((preset) =>
        preset.supportsVision === true
        && Boolean(preset.apiKey.trim() && preset.baseUrl.trim() && preset.model.trim()),
      );
      setVisionPresets(availableVisionPresets);
      setVisionPresetId((current) => {
        if (current && availableVisionPresets.some((preset) => preset.id === current)) {
          return current;
        }
        const savedPresetId = getAiRepairPreferences().aiRepairPresetId;
        if (savedPresetId && availableVisionPresets.some((preset) => preset.id === savedPresetId)) {
          return savedPresetId;
        }
        return availableVisionPresets[0]?.id ?? '';
      });
    }).catch(() => {
      if (!disposed) {
        setVisionPresets([]);
        setVisionPresetId('');
      }
    });
    return () => { disposed = true; };
  }, []);

  useEffect(() => refreshVisionPresets(), [refreshVisionPresets]);

  useEffect(() => {
    if (!aiRepairDialogOpen) return undefined;
    return refreshVisionPresets();
  }, [aiRepairDialogOpen, refreshVisionPresets]);

  useEffect(() => {
    setAiRepairRunning(false);
    return () => {
      aiRepairBatchGenerationRef.current += 1;
      aiRepairAbortControllerRef.current?.abort();
      aiRepairAbortControllerRef.current = null;
    };
  }, [mineruPath, parsePath]);

  const resolveOriginalText = useCallback((block: PositionedMineruBlock) => {
    if (block.type === 'table') {
      // 表格以 GFM Markdown 作为编辑格式：原始 HTML 既不可直接编辑，
      // Markdown 渲染器也不会把它当表格显示。
      const caption = extractCaptionFromMineruBlock(block).trim();
      const table = htmlTableToMarkdown(extractTableHtmlFromMineruBlock(block) ?? '').trim();
      const footnote = extractTableFootnoteFromMineruBlock(block).trim();

      if (!table) {
        return extractTextFromMineruBlock(block);
      }

      return [caption, table, footnote].filter(Boolean).join('\n\n');
    }

    if (block.type === 'list') {
      return renderListMarkdownContent(block.content).trim() || extractTextFromMineruBlock(block);
    }

    if (block.type === 'title') {
      const title = extractTextFromMineruBlock(block).trim();
      if (!title) return '';
      if (/^#{1,6}\s+/.test(title)) return title;
      const level = Math.max(1, Math.min(4, extractMineruHeadingLevel(block) ?? 2));
      return `${'#'.repeat(level)} ${title}`;
    }

    if (block.type === 'equation') {
      const math = extractTextFromMineruBlock(block).trim();

      return math && !math.startsWith('$$') ? `$$\n${math}\n$$` : math;
    }

    return extractTextFromMineruBlock(block);
  }, []);
  const residualBlockIdSet = useMemo(
    () => new Set(residualBlockIds),
    [residualBlockIds],
  );
  const residualTargetBlocks = useMemo(() => {
    if (!pdfSource || residualBlockIdSet.size === 0) {
      return EMPTY_POSITIONED_BLOCKS;
    }
    const targets: PositionedMineruBlock[] = [];
    for (const blockId of residualBlockIds) {
      if (!residualBlockIdSet.has(blockId)) continue;
      const index = visibleBlockIndexById.get(blockId);
      if (index === undefined) continue;
      const block = visibleBlocks[index];
      if (block && isValidBBox(block.bbox)) {
        targets.push(block);
      }
    }
    return targets;
  }, [pdfSource, residualBlockIdSet, residualBlockIds, visibleBlockIndexById, visibleBlocks]);
  const aiRepairBatchTargets = useMemo(() => {
    if (aiRepairBatchSize === 0) {
      return residualTargetBlocks;
    }
    return residualTargetBlocks.slice(0, aiRepairBatchSize);
  }, [aiRepairBatchSize, residualTargetBlocks]);
  const diagnosticDismissed = dismissedDiagnosticPaths.has(mineruPath);

  const handleSelectVisionPreset = useCallback((nextPresetId: string) => {
    setVisionPresetId(nextPresetId);
    void saveAiRepairPreferences({ aiRepairPresetId: nextPresetId });
  }, []);

  const handleSelectAiRepairConcurrency = useCallback((nextConcurrency: number) => {
    const clamped = clampAiRepairConcurrency(nextConcurrency, DEFAULT_AI_REPAIR_CONCURRENCY);
    setAiRepairConcurrency(clamped);
    void saveAiRepairPreferences({ aiRepairConcurrency: clamped });
  }, []);

  const handleSelectAiRepairBatchSize = useCallback((nextBatchSize: number) => {
    const normalized = normalizeAiRepairBatchSize(nextBatchSize);
    setAiRepairBatchSize(normalized);
    void saveAiRepairBatchSizePreference(normalized);
  }, []);

  const handleToggleAiRepairLowReasoning = useCallback((enabled: boolean) => {
    setAiRepairLowReasoning(enabled);
    void saveAiRepairPreferences({ aiRepairLowReasoning: enabled });
  }, []);

  const handleStartAiRepairBatch = useCallback(async (overrideTargets?: PositionedMineruBlock[]) => {
    const batchTargets = overrideTargets ?? aiRepairBatchTargets;
    if (aiRepairRunning || !visionPresetId || !pdfSource || !batchTargets.length) return;

    // 锁定本批快照与批前已有译文集合：运行期间增量落盘会导致 residualBlockIds 与
    // blockTranslations 实时更新，不能直接读取变化后的列表。
    const snapshotTargets = [...batchTargets];
    const previouslyTranslatedIds = new Set(
      snapshotTargets
        .filter((block) => Boolean(translations[block.blockId]?.trim()))
        .map((block) => block.blockId),
    );
    const batchGeneration = ++aiRepairBatchGenerationRef.current;
    const abortController = new AbortController();
    aiRepairAbortControllerRef.current = abortController;
    const runScopeMineruPath = mineruPath;
    const runScopeParsePath = parsePath;

    setAiRepairError('');
    setAiRepairSummary('');
    setAiRepairFailedBlocks([]);
    setAiRepairSnapshotTotal(snapshotTargets.length);
    setAiRepairRunning(true);
    setAiRepairProgress({
      completed: 0,
      succeeded: 0,
      failed: 0,
      inFlight: 0,
      total: snapshotTargets.length,
      savedCount: 0,
      rateLimited: false,
      effectiveConcurrency: aiRepairConcurrency,
    });

    const isStaleBatch = () =>
      aiRepairBatchGenerationRef.current !== batchGeneration ||
      aiRepairAbortControllerRef.current !== abortController ||
      aiRepairScopeRef.current.mineruPath !== runScopeMineruPath ||
      aiRepairScopeRef.current.parsePath !== runScopeParsePath;

    const persistBatch = async (entries: Array<{ block: PositionedMineruBlock; reparsedText: string }>) => {
      if (isStaleBatch()) {
        const abortErr = new Error('BLOCK_REPARSE_CANCELLED');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const payload = entries.map((entry) => ({
        blockId: entry.block.blockId,
        markdown: entry.reparsedText.trim(),
      }));
      const currentBlockReparse = blockReparseRef.current;
      if (currentBlockReparse.saveOverridesBatch) {
        await currentBlockReparse.saveOverridesBatch(payload);
        return;
      }
      for (const item of payload) {
        await currentBlockReparse.saveOverride(item.blockId, item.markdown);
      }
    };

    // 页窗口 + 24MB 字节预算 + 按页引用计数驱逐：同页多块共享一次 PDF getPage 解码，
    // 消费后立即释放 base64 字符串与整页条目，防止 100-500 块批量任务内存无限增长。
    const activePageNumber = (blocks.find((block) => block.blockId === activeBlockId)?.pageIndex ?? 0) + 1;
    const cropScheduler = createAiRepairPageCropScheduler({
      targets: snapshotTargets,
      maxBytes: DEFAULT_AI_REPAIR_CROP_MAX_BYTES,
      maxActivePages: DEFAULT_AI_REPAIR_CROP_PAGE_WINDOW,
      signal: abortController.signal,
      loadPageCrops: (pageIndex, pageBlocks, cropSignal) =>
        getPdfPageBlockCropDataUrls(pdfSource, pageIndex, [...pageBlocks], {
          mode: 'ai',
          format: 'webp',
          quality: DEFAULT_AI_CROP_QUALITY,
          scaleByBlockType: true,
          signal: cropSignal,
          skipCache: true,
          activePageNumber,
        }),
      loadFallbackCrop: (block, cropSignal) =>
        getPdfBlockCropDataUrl(pdfSource, block, {
          mode: 'ai',
          format: 'webp',
          quality: DEFAULT_AI_CROP_QUALITY,
          blockType: block.type,
          scaleByBlockType: true,
          signal: cropSignal,
          skipCache: true,
          activePageNumber,
        }),
    });

    try {
      const result = await runAiRepairBatch({
        targets: snapshotTargets,
        concurrency: aiRepairConcurrency,
        signal: abortController.signal,
        repairBlock: async (block, signal) => {
          if (signal.aborted || isStaleBatch()) {
            const abortErr = new Error('BLOCK_REPARSE_CANCELLED');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const imageDataUrl = await cropScheduler.resolveCrop(block, signal);
          if (abortController.signal.aborted || signal.aborted || isStaleBatch()) {
            const abortErr = new Error('BLOCK_REPARSE_CANCELLED');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          if (!imageDataUrl) throw new Error(l('未能生成 PDF 切片', 'Could not create the PDF crop'));
          const response = await reparseBlockWithAi({
            text: resolveOriginalText(block),
            blockType: block.type,
            imageDataUrl,
            preferredPresetId: visionPresetId,
            signal,
            reasoningEffort: aiRepairLowReasoning ? 'low' : undefined,
            maxRetries: 0,
          });
          if (!response.reparsedText.trim()) {
            throw new Error(l('AI 未返回可保存的文本', 'AI returned no text to save'));
          }
          return response.reparsedText.trim();
        },
        flushOverrides: persistBatch,
        onProgress: (progress) => {
          if (isStaleBatch()) return;
          setAiRepairProgress(progress);
        },
      });

      if (isStaleBatch()) {
        return;
      }

      const repairedPreviouslyTranslated = result.succeeded
        .map((entry) => entry.block)
        .filter((block) => previouslyTranslatedIds.has(block.blockId));

      if (repairedPreviouslyTranslated.length > 0) {
        if (onBlocksReparseApplied) {
          onBlocksReparseApplied(repairedPreviouslyTranslated);
        } else if (repairedPreviouslyTranslated.length === 1) {
          onBlockReparseApplied?.(repairedPreviouslyTranslated[0]);
        }
      }

      setAiRepairFailedBlocks(result.failed.map((entry) => entry.block));

      if (result.succeeded.length > 0) {
        setAiRepairSummary(
          l(
            `已保存 ${result.succeeded.length}/${result.total} 个块的视觉重析结果${repairedPreviouslyTranslated.length > 0 ? `，已触发 ${repairedPreviouslyTranslated.length} 个已有译文块的统一重译` : ''}。`,
            `Saved visual repairs for ${result.succeeded.length}/${result.total} blocks${repairedPreviouslyTranslated.length > 0 ? ` and queued batch retranslation for ${repairedPreviouslyTranslated.length} translated blocks` : ''}.`,
          ),
        );
      }

      if (result.abortedFatalReason) {
        setAiRepairError(
          l(
            `已中止批量修复：${result.abortedFatalReason}`,
            `Batch repair aborted: ${result.abortedFatalReason}`,
          ),
        );
      } else if (result.failed.length > 0) {
        const firstFailure = result.failed[0]?.message ?? '';
        setAiRepairError(
          l(
            `${result.failed.length} 个块未能完成修复：${firstFailure}`,
            `${result.failed.length} block${result.failed.length === 1 ? '' : 's'} could not be repaired: ${firstFailure}`,
          ),
        );
      } else if (result.cancelled) {
        setAiRepairError(
          l(
            '已停止后续块的修复，已完成块已保存。',
            'Remaining block repairs were stopped; completed blocks have been saved.',
          ),
        );
      }
    } finally {
      cropScheduler.dispose();
      if (
        aiRepairBatchGenerationRef.current === batchGeneration &&
        aiRepairAbortControllerRef.current === abortController
      ) {
        aiRepairAbortControllerRef.current = null;
        setAiRepairRunning(false);
      }
    }
  }, [
    aiRepairBatchTargets,
    activeBlockId,
    blocks,
    aiRepairConcurrency,
    aiRepairLowReasoning,
    aiRepairRunning,
    l,
    mineruPath,
    onBlockReparseApplied,
    onBlocksReparseApplied,
    parsePath,
    pdfSource,
    resolveOriginalText,
    translations,
    visionPresetId,
  ]);

  const closeResidualDiagnostics = useCallback(() => {
    setDismissedDiagnosticPaths((current) => new Set(current).add(mineruPath));
  }, [mineruPath]);

  const handleOpenReparse = useCallback((
    block: PositionedMineruBlock,
    mode: 'manual' | 'ai' = 'manual',
  ) => {
    // AI 重析始终引用原始 OCR（含表格标记）；手动编辑则从当前生效文本开始。
    const originalText = resolveOriginalText(block);
    const currentText = blockOverrides[block.blockId] || block.textOverride || originalText;

    setReparseTarget({
      block,
      initialText: originalText || currentText,
      currentText: currentText || originalText,
      mode,
    });
  }, [blockOverrides, resolveOriginalText]);

  const handleDeleteBlock = useCallback(async (block: PositionedMineruBlock) => {
    const confirmed = await confirmAction({
      title: l('删除这个识别块？', 'Delete this recognized block?'),
      description: l(
        '该块会从阅读、翻译和重新索引中排除，原始解析文件不会被修改，可以在工具栏的「识别结果」列表里恢复。',
        'The block will be excluded from reading, translation and re-indexing. The original parse file is not modified, and it can be restored from the "Recognition results" list in the toolbar.',
      ),
      confirmLabel: l('删除此块', 'Delete Block'),
      danger: true,
    });

    if (!confirmed) return;

    try {
      await blockReparse.deleteBlock(block.blockId);
      toast({
        tone: 'success',
        message: l('已从正文隐藏该识别块，可在「识别结果」中恢复。', 'Block hidden from the reading view; restore it from "Recognition results".'),
      });
    } catch (reason) {
      toast({
        tone: 'error',
        message: l('删除识别块失败：', 'Could not delete the block: ') + (reason instanceof Error ? reason.message : String(reason)),
      });
    }
  }, [blockReparse, l]);

  const handleToggleBlockCrop = useCallback((blockId: string) => {
    setCropBlockIds((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) {
        next.delete(blockId);
      } else {
        next.add(blockId);
      }
      return next;
    });
  }, []);
  const windowParamsRef = useRef({
    visibleBlocks,
    visibleBlockIndexById,
    blockOverrides,
    contentScale,
    compactMode,
    bilingual: bilingualReading,
  });
  windowParamsRef.current = {
    visibleBlocks,
    visibleBlockIndexById,
    blockOverrides,
    contentScale,
    compactMode,
    bilingual: bilingualReading,
  };

  const getSizeIndex = useCallback((): VirtualSizeIndex => {
    if (!sizeIndexRef.current) {
      const params = windowParamsRef.current;
      sizeIndexRef.current = new VirtualSizeIndex(params.visibleBlocks.length, (index) =>
        computeBlockRowSize(
          params.visibleBlocks,
          index,
          heightMapRef.current,
          params.blockOverrides,
          params.contentScale,
          params.compactMode,
          params.bilingual,
        ),
      );
    }
    return sizeIndexRef.current;
  }, []);

  const captureTextSelectionForResize = useCallback((): boolean => {
    if (pendingFrozenSelectionRef.current) {
      return true;
    }
    const content = contentRef.current;
    const selection = window.getSelection();
    if (
      !content ||
      !selection ||
      selection.isCollapsed ||
      selection.rangeCount === 0 ||
      !selection.toString().trim()
    ) {
      return false;
    }

    const range = selection.getRangeAt(0);
    const startBlock = resolveSelectionBlockElement(content, range.startContainer);
    const endBlock = resolveSelectionBlockElement(content, range.endContainer);
    const startBlockId = startBlock?.dataset.blockId;
    const endBlockId = endBlock?.dataset.blockId;
    if (!startBlock || !endBlock || !startBlockId || !endBlockId) {
      return false;
    }

    const startOffset = resolveTextOffsetWithinElement(
      startBlock,
      range.startContainer,
      range.startOffset,
    );
    const endOffset = resolveTextOffsetWithinElement(
      endBlock,
      range.endContainer,
      range.endOffset,
    );
    if (startOffset === null || endOffset === null) {
      return false;
    }

    const indexById = windowParamsRef.current.visibleBlockIndexById;
    const startIndex = indexById.get(startBlockId);
    const endIndex = indexById.get(endBlockId);
    const currentRange = activeSelectionBlockRangeRef.current;
    const activeRange = currentRange
      ? { ...currentRange }
      : startIndex !== undefined && endIndex !== undefined
        ? { minIndex: Math.min(startIndex, endIndex), maxIndex: Math.max(startIndex, endIndex) }
        : null;

    pendingFrozenSelectionRef.current = {
      startBlockId,
      startOffset,
      endBlockId,
      endOffset,
      activeRange,
    };
    return true;
  }, []);

  const restoreTextSelectionAfterResize = useCallback(() => {
    const frozen = pendingFrozenSelectionRef.current;
    pendingFrozenSelectionRef.current = null;
    if (!frozen) {
      return;
    }

    const content = contentRef.current;
    const selection = window.getSelection();
    if (!content || !selection) {
      return;
    }

    let startBlock: HTMLElement | null = null;
    let endBlock: HTMLElement | null = null;
    for (const element of content.querySelectorAll<HTMLElement>('[data-block-id]')) {
      const blockId = element.dataset.blockId;
      if (blockId === frozen.startBlockId) {
        startBlock = element;
      }
      if (blockId === frozen.endBlockId) {
        endBlock = element;
      }
    }
    if (!startBlock || !endBlock) {
      return;
    }

    const startPoint = resolveElementPointAtTextOffset(startBlock, frozen.startOffset);
    const endPoint = resolveElementPointAtTextOffset(endBlock, frozen.endOffset);
    try {
      const range = document.createRange();
      range.setStart(startPoint.node, startPoint.offset);
      range.setEnd(endPoint.node, endPoint.offset);
      selection.removeAllRanges();
      selection.addRange(range);
      if (frozen.activeRange) {
        activeSelectionBlockRangeRef.current = { ...frozen.activeRange };
      }
    } catch {
      // DOM selection boundaries can disappear if a block is replaced concurrently.
    }
  }, []);

  const getItemSize = useCallback((index: number) => {
    const sizeIndex = sizeIndexRef.current;
    if (sizeIndex && index >= 0 && index < sizeIndex.length) {
      return sizeIndex.getSize(index);
    }
    const params = windowParamsRef.current;
    return computeBlockRowSize(
      params.visibleBlocks,
      index,
      heightMapRef.current,
      params.blockOverrides,
      params.contentScale,
      params.compactMode,
      params.bilingual,
    );
  }, []);

  const updateListWindow = useCallback((scrollOffset?: number) => {
    const scroller = listRef.current;
    const sizeIndex = getSizeIndex();
    const baseWindow = sizeIndex.resolveWindow({
      scrollOffset: scrollOffset ?? scroller?.scrollTop ?? 0,
      viewportSize: scroller?.clientHeight || BLOCK_WINDOW_VIEWPORT_FALLBACK_PX,
      overscan: BLOCK_WINDOW_OVERSCAN,
    });
    const anchorIndex = selectionAnchorBlockIndexRef.current;
    const activeRange = activeSelectionBlockRangeRef.current;
    let anchorRange = activeRange;

    if (isPointerSelectingRef.current && anchorIndex !== null) {
      anchorRange = {
        minIndex: activeRange ? Math.min(anchorIndex, activeRange.minIndex) : anchorIndex,
        maxIndex: activeRange ? Math.max(anchorIndex, activeRange.maxIndex) : anchorIndex,
      };
    }

    const resizing = isPaneResizeActive();
    if (
      resizing &&
      !selectionCollapsedDuringResizeRef.current &&
      captureTextSelectionForResize()
    ) {
      selectionCollapsedDuringResizeRef.current = true;
    }

    const expanded = anchorRange && !resizing
      ? expandVirtualWindowForSelection({
          window: baseWindow,
          itemCount: windowParamsRef.current.visibleBlocks.length,
          getItemSize,
          sizeIndex,
          anchorRange,
        })
      : { window: baseWindow, spanCapped: false };

    if (expanded.spanCapped && !spanCappedToastShownRef.current) {
      spanCappedToastShownRef.current = true;
      toast({
        tone: 'info',
        key: 'block-selection-span-capped',
        message: l(
          `本次选区超过 ${DEFAULT_MAX_PINNED_SELECTION_SPAN} 块的固定渲染上限，远端块可能无法参与划选；请改用右侧「多选块」+ Shift 连选获取超长选区。`,
          `This selection exceeds the ${DEFAULT_MAX_PINNED_SELECTION_SPAN}-block pinned-rendering limit, so distant blocks may not stay mounted. Use Multi-Block Selection with Shift range for ultra-long selections.`,
        ),
      });
    }

    setBlockWindow((current) =>
      areVirtualWindowsEqual(current, expanded.window) ? current : expanded.window);
  }, [captureTextSelectionForResize, getItemSize, getSizeIndex, l]);
  const locateEditedBlock = useCallback((block: PositionedMineruBlock) => {
    const blockId = block.blockId;
    onBlockClick(block);
    const index = visibleBlockIndexById.get(blockId);
    const scroller = listRef.current;
    if (scroller && index !== undefined) {
      scroller.scrollTo({
        top: getSizeIndex().getOffset(index),
        behavior: smoothScroll ? 'smooth' : 'auto',
      });
      updateListWindow();
      window.requestAnimationFrame(() => {
        updateListWindow();
        window.requestAnimationFrame(() => {
          const element = blockRefs.current[blockId];
          element?.scrollIntoView({ behavior: smoothScroll ? 'smooth' : 'auto', block: 'center' });
        });
      });
    }
    setFlashBlockId(blockId);
  }, [onBlockClick, visibleBlockIndexById, getSizeIndex, smoothScroll, updateListWindow]);

  const handleNextResidualBlock = useCallback(() => {
    if (!residualBlockIds.length) return;
    const nextIndex = residualCursor % residualBlockIds.length;
    const blockId = residualBlockIds[nextIndex];
    const visibleIndex = visibleBlockIndexById.get(blockId);
    const block = visibleIndex !== undefined ? visibleBlocks[visibleIndex] : undefined;
    setResidualCursor((nextIndex + 1) % residualBlockIds.length);
    if (!block) return;
    locateEditedBlock(block);
  }, [residualBlockIds, residualCursor, visibleBlockIndexById, visibleBlocks, locateEditedBlock]);

  const scheduleListWindowUpdate = useCallback(() => {
    if (windowRafRef.current) {
      return;
    }

    windowRafRef.current = window.requestAnimationFrame(() => {
      windowRafRef.current = 0;
      updateListWindow();
    });
  }, [updateListWindow]);

  const prevLayoutParamsRef = useRef<BlockViewerLayoutParams>({
    scale: contentScale,
    compactMode,
    bilingual: bilingualReading,
    translationDisplayMode,
    readerFontFamily,
  });
  const prevOverridesRef = useRef(blockOverrides);

  useLayoutEffect(() => {
    const documentChanged = documentKeyRef.current !== mineruPath;
    const blocksChanged = visibleBlocksIdentityRef.current !== visibleBlocks;
    const prevLayout = prevLayoutParamsRef.current;
    const nextLayout: BlockViewerLayoutParams = {
      scale: contentScale,
      compactMode,
      bilingual: bilingualReading,
      translationDisplayMode,
      readerFontFamily,
    };
    const layoutChanged = hasBlockViewerLayoutChanged(prevLayout, nextLayout);
    const overridesChanged = prevOverridesRef.current !== blockOverrides;
    const sizeIndex = getSizeIndex();

    if (documentChanged || blocksChanged) {
      const scroller = listRef.current;
      const transition = resolveBlockListScrollTransition({
        previousDocumentKey: documentKeyRef.current,
        nextDocumentKey: mineruPath,
        previousBlocks: visibleBlocksIdentityRef.current,
        nextBlocks: visibleBlocks,
        currentScrollTop: scroller?.scrollTop ?? 0,
        heightMap: heightMapRef.current,
        estimateHeight: (block) =>
          estimateBlockHeight(
            getBlockHeightEstimateInput(block, blockOverrides[block.blockId]),
            {
              scale: contentScale,
              compactMode,
              bilingual: bilingualReading,
            },
          ),
      });

      heightMapRef.current = transition.nextHeightMap;
      if (transition.reset) {
        const liveRefs: Record<string, HTMLDivElement | null> = {};
        for (const [id, el] of Object.entries(blockRefs.current)) {
          if (el && el.isConnected && visibleBlockIndexById.has(id)) {
            liveRefs[id] = el;
          }
        }
        blockRefs.current = liveRefs;
        lastScrolledRequestRef.current = null;
      }
      documentKeyRef.current = mineruPath;
      visibleBlocksIdentityRef.current = visibleBlocks;
      prevLayoutParamsRef.current = nextLayout;
      prevOverridesRef.current = blockOverrides;

      sizeIndex.reset(visibleBlocks.length, (index) =>
        computeBlockRowSize(
          visibleBlocks,
          index,
          heightMapRef.current,
          blockOverrides,
          contentScale,
          compactMode,
          bilingualReading,
        ),
      );

      if (scroller && Math.abs(scroller.scrollTop - transition.nextScrollTop) > 0.5) {
        scroller.scrollTop = transition.nextScrollTop;
      }
    } else if (layoutChanged) {
      const scroller = listRef.current;
      let anchorIndex = -1;
      let anchorWithinRatio = 0;
      if (
        scroller &&
        visibleBlocks.length > 0 &&
        sizeIndex.length === visibleBlocks.length &&
        scroller.scrollTop > 0
      ) {
        anchorIndex = sizeIndex.findIndexAtOffset(scroller.scrollTop);
        const anchorStart = sizeIndex.getOffset(anchorIndex);
        const anchorHeight = sizeIndex.getSize(anchorIndex);
        anchorWithinRatio =
          anchorHeight > 0
            ? Math.min(1, Math.max(0, (scroller.scrollTop - anchorStart) / anchorHeight))
            : 0;
      }

      const onlyScaleChanged = isOnlyBlockViewerScaleChanged(prevLayout, nextLayout);
      if (onlyScaleChanged && prevLayout.scale > 0 && contentScale > 0) {
        const scaleRatio = contentScale / prevLayout.scale;
        const scaledHeightMap: Record<string, number> = {};
        for (const [id, measured] of Object.entries(heightMapRef.current)) {
          scaledHeightMap[id] = Math.max(36, Math.round(measured * scaleRatio));
        }
        heightMapRef.current = scaledHeightMap;
      } else {
        heightMapRef.current = {};
      }
      prevLayoutParamsRef.current = nextLayout;
      prevOverridesRef.current = blockOverrides;
      sizeIndex.reset(visibleBlocks.length, (index) =>
        computeBlockRowSize(
          visibleBlocks,
          index,
          heightMapRef.current,
          blockOverrides,
          contentScale,
          compactMode,
          bilingualReading,
        ),
      );
      if (scroller && anchorIndex >= 0 && anchorIndex < sizeIndex.length) {
        const nextAnchorTop =
          sizeIndex.getOffset(anchorIndex) + anchorWithinRatio * sizeIndex.getSize(anchorIndex);
        if (Math.abs(scroller.scrollTop - nextAnchorTop) > 0.5) {
          scroller.scrollTop = nextAnchorTop;
        }
      }
    } else if (overridesChanged) {
      const prevOverrides = prevOverridesRef.current;
      prevOverridesRef.current = blockOverrides;
      const changedIds = new Set<string>();
      for (const id of Object.keys(prevOverrides)) {
        if (prevOverrides[id] !== blockOverrides[id]) changedIds.add(id);
      }
      for (const id of Object.keys(blockOverrides)) {
        if (prevOverrides[id] !== blockOverrides[id]) changedIds.add(id);
      }
      for (const id of changedIds) {
        const index = visibleBlockIndexById.get(id);
        if (index === undefined) continue;
        delete heightMapRef.current[id];
        sizeIndex.setSize(
          index,
          computeBlockRowSize(
            visibleBlocks,
            index,
            heightMapRef.current,
            blockOverrides,
            contentScale,
            compactMode,
            bilingualReading,
          ),
        );
      }
    }

    updateListWindow();
  }, [
    bilingualReading,
    blockOverrides,
    compactMode,
    contentScale,
    getSizeIndex,
    mineruPath,
    readerFontFamily,
    translationDisplayMode,
    updateListWindow,
    visibleBlockIndexById,
    visibleBlocks,
  ]);

  const pendingPostWindowCommitRef = useRef<{
    scrollTop: number | null;
    restoreSelection: boolean;
  } | null>(null);
  const postCommitFallbackRafRef = useRef(0);
  const deferringPostResizeRef = useRef(false);
  const resizeCoordinatorCallbacksRef = useRef<Set<() => void>>(new Set());

  const flushPendingPostWindowCommit = useCallback(() => {
    if (postCommitFallbackRafRef.current) {
      window.cancelAnimationFrame(postCommitFallbackRafRef.current);
      postCommitFallbackRafRef.current = 0;
    }
    const pending = pendingPostWindowCommitRef.current;
    if (!pending) {
      return;
    }
    pendingPostWindowCommitRef.current = null;
    const scroller = listRef.current;
    if (scroller && pending.scrollTop !== null && Math.abs(pending.scrollTop - scroller.scrollTop) >= 0.5) {
      scroller.scrollTop = pending.scrollTop;
    }
    if (pending.restoreSelection) {
      restoreTextSelectionAfterResize();
      selectionCollapsedDuringResizeRef.current = false;
    }
  }, [restoreTextSelectionAfterResize]);

  useLayoutEffect(() => {
    flushPendingPostWindowCommit();
  }, [blockWindow, flushPendingPostWindowCommit]);

  useEffect(() => {
    let frame1 = 0;
    let frame2 = 0;
    const handleResizeEnd = () => {
      if (frame1) {
        window.cancelAnimationFrame(frame1);
        frame1 = 0;
      }
      if (frame2) {
        window.cancelAnimationFrame(frame2);
        frame2 = 0;
      }
      // Frame 1 lets split ratio CSS commit; Frame 2 runs virtualized block
      // measurements and toolbar layout asynchronously without flushSync.
      deferringPostResizeRef.current = true;
      frame1 = window.requestAnimationFrame(() => {
        frame1 = 0;
        frame2 = window.requestAnimationFrame(() => {
          frame2 = 0;
          deferringPostResizeRef.current = false;
          if (isPaneResizeActive()) {
            return;
          }
          for (const callback of [...resizeCoordinatorCallbacksRef.current]) {
            callback();
          }
        });
      });
    };
    window.addEventListener(RESIZE_END_EVENT, handleResizeEnd);
    return () => {
      window.removeEventListener(RESIZE_END_EVENT, handleResizeEnd);
      if (frame1) window.cancelAnimationFrame(frame1);
      if (frame2) window.cancelAnimationFrame(frame2);
      deferringPostResizeRef.current = false;
    };
  }, []);

  useEffect(() => {
    const scroller = listRef.current;
    if (!scroller) return;
    const article = contentRef.current;
    if (!article) return;
    let previousWidth = article.clientWidth;
    let pendingResize = false;
    const scheduleAsyncWindowCommit = (
      scrollTopTarget: number | null,
      restoreSelection: boolean,
    ) => {
      pendingPostWindowCommitRef.current = {
        scrollTop: scrollTopTarget,
        restoreSelection,
      };
      updateListWindow(scrollTopTarget ?? undefined);
      if (postCommitFallbackRafRef.current) {
        window.cancelAnimationFrame(postCommitFallbackRafRef.current);
      }
      postCommitFallbackRafRef.current = window.requestAnimationFrame(() => {
        postCommitFallbackRafRef.current = 0;
        flushPendingPostWindowCommit();
      });
    };
    const measure = (entries: ResizeObserverEntry[]) => {
      if (isPaneResizeActive() || deferringPostResizeRef.current) {
        pendingResize = true;
        if (
          isPaneResizeActive() &&
          !selectionCollapsedDuringResizeRef.current &&
          captureTextSelectionForResize()
        ) {
          selectionCollapsedDuringResizeRef.current = true;
          scheduleListWindowUpdate();
        }
        return;
      }
      const restoreSelectionWindow = selectionCollapsedDuringResizeRef.current;
      // The final width can equal the starting width even when a block
      // changed height during the drag. Reconcile all mounted blocks once.
      const measureAll = pendingResize;
      pendingResize = false;
      const { visibleBlocks: items, visibleBlockIndexById: currentIndexById } = windowParamsRef.current;
      const width = article.clientWidth;
      if (!width) return;
      const prevWidth = previousWidth;
      const resized = width !== prevWidth;
      previousWidth = width;
      const measurements: Record<string, number> = {};
      const elements = resized || measureAll
        ? Object.values(blockRefs.current)
        : entries.map((entry) => entry.target as HTMLElement);
      for (const element of elements) {
        const id = element?.dataset.blockId;
        if (!element || !id || !currentIndexById.has(id)) continue;
        const height = element.getBoundingClientRect().height;
        const previous = heightMapRef.current[id];
        if (height > 0 && (resized || previous == null || Math.abs(previous - height) >= 0.5)) {
          measurements[id] = height;
        }
      }

      if (!resized && !Object.keys(measurements).length) {
        if (restoreSelectionWindow) {
          scheduleAsyncWindowCommit(null, true);
        } else if (entries.some((entry) => entry.target === scroller)) {
          scheduleListWindowUpdate();
        }
        return;
      }

      // Find the first visible block before changing any heights in this batch (O(log N)).
      const sizeIndex = getSizeIndex();
      const scrollTop = scroller.scrollTop;
      const padding = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
      const index = sizeIndex.findIndexAtOffset(Math.max(0, scrollTop - padding));
      const top = padding + sizeIndex.getOffset(index);

      if (resized) {
        // Scale existing offscreen measured heights linearly by column width ratio
        // instead of discarding the whole map; freshly measured mounted blocks override.
        const rawRatio = prevWidth > 0 && width > 0 ? prevWidth / width : 1;
        const widthRatio = Math.min(2.5, Math.max(0.4, rawRatio));
        const nextHeightMap: Record<string, number> = {};
        for (const [id, prevHeight] of Object.entries(heightMapRef.current)) {
          if (id in measurements) continue;
          const blockIndex = currentIndexById.get(id);
          if (blockIndex === undefined) continue;
          const block = items[blockIndex];
          const scaledHeight =
            block && !VISUAL_RESIZE_INVARIANT_TYPES.has(block.type)
              ? Math.max(36, Math.round(prevHeight * widthRatio))
              : prevHeight;
          nextHeightMap[id] = scaledHeight;
          sizeIndex.setSize(
            blockIndex,
            scaledHeight + (blockIndex < items.length - 1 ? BLOCK_ITEM_GAP_PX : 0),
          );
        }
        for (const [id, measuredHeight] of Object.entries(measurements)) {
          nextHeightMap[id] = measuredHeight;
          const blockIndex = currentIndexById.get(id);
          if (blockIndex !== undefined) {
            sizeIndex.setSize(
              blockIndex,
              measuredHeight + (blockIndex < items.length - 1 ? BLOCK_ITEM_GAP_PX : 0),
            );
          }
        }
        heightMapRef.current = nextHeightMap;
      } else {
        for (const [id, measuredHeight] of Object.entries(measurements)) {
          heightMapRef.current[id] = measuredHeight;
          const blockIndex = currentIndexById.get(id);
          if (blockIndex !== undefined) {
            sizeIndex.setSize(
              blockIndex,
              measuredHeight + (blockIndex < items.length - 1 ? BLOCK_ITEM_GAP_PX : 0),
            );
          }
        }
      }
      const lastPixel = Math.max(0, sizeIndex.getSize(index) - BLOCK_ITEM_GAP_PX - 1);
      const withinBlock = Math.min(scrollTop - top, lastPixel);
      const target = padding + sizeIndex.getOffset(index) + withinBlock;
      if (resized || restoreSelectionWindow) {
        // Commit spacers asynchronously in React + flush scroll/selection in useLayoutEffect
        // (zero flushSync synchronous reflow on drag release).
        scheduleAsyncWindowCommit(
          Math.abs(target - scrollTop) >= 0.5 ? target : null,
          restoreSelectionWindow,
        );
      } else {
        if (Math.abs(target - scrollTop) >= 0.5) scroller.scrollTop = target;
        scheduleListWindowUpdate();
      }
    };
    const observer = new ResizeObserver(measure);
    const finishResize = () => {
      const widthChanged = article.clientWidth > 0 && article.clientWidth !== previousWidth;
      if (pendingResize || selectionCollapsedDuringResizeRef.current || widthChanged) {
        measure([]);
      }
    };
    const callbacks = resizeCoordinatorCallbacksRef.current;
    callbacks.add(finishResize);

    observer.observe(scroller);
    itemResizeObserverRef.current = observer;

    for (const element of Object.values(blockRefs.current)) {
      if (element) {
        observer.observe(element);
      }
    }

    return () => {
      callbacks.delete(finishResize);
      if (postCommitFallbackRafRef.current) {
        window.cancelAnimationFrame(postCommitFallbackRafRef.current);
        postCommitFallbackRafRef.current = 0;
      }
      pendingPostWindowCommitRef.current = null;
      observer.disconnect();
      itemResizeObserverRef.current = null;
      selectionCollapsedDuringResizeRef.current = false;
      pendingFrozenSelectionRef.current = null;
    };
  }, [
    captureTextSelectionForResize,
    flushPendingPostWindowCommit,
    getSizeIndex,
    hasVisibleBlocks,
    scheduleListWindowUpdate,
    updateListWindow,
  ]);

  useEffect(() => {
    return () => {
      if (windowRafRef.current) {
        window.cancelAnimationFrame(windowRafRef.current);
        windowRafRef.current = 0;
      }
    };
  }, []);

  const translatedCount = useMemo(() => {
    if (typeof translatedCountProp === 'number' && Number.isFinite(translatedCountProp)) {
      return Math.max(0, Math.floor(translatedCountProp));
    }
    let count = 0;
    for (const value of Object.values(translations)) {
      if (value.trim()) count += 1;
    }
    return count;
  }, [translatedCountProp, translations]);
  const hasAnyTranslations = translatedCount > 0;
  const activeDisplayMode = hasAnyTranslations ? translationDisplayMode : 'original';
  const displayModeOptions: Array<{
    mode: TranslationDisplayMode;
    label: string;
    compactLabel: string;
    disabled?: boolean;
  }> = [
    {
      mode: 'original',
      label: l('原文 MinerU', 'Original MinerU'),
      compactLabel: l('原文', 'Original'),
    },
    {
      mode: 'translated',
      label: l(
        `译文 · ${translationLanguageLabel}`,
        `Translation · ${translationLanguageLabel}`,
      ),
      compactLabel: l('译文', 'Translated'),
      disabled: !hasAnyTranslations,
    },
    {
      mode: 'bilingual',
      label: l('原文 + 译文', 'Original + Translation'),
      compactLabel: l('双语', 'Bilingual'),
      disabled: !hasAnyTranslations,
    },
  ];

  const updateContentScale = useCallback((delta: number) => {
    setContentScale((current) => clampContentScale(current + delta));
  }, []);

  useEffect(() => {
    const element = toolbarHostRef.current;
    if (hideToolbar || !element) {
      return undefined;
    }

    let pendingWidth: number | null = null;
    const applyWidth = (width: number) => {
      const normalized = Math.round(width);
      setToolbarWidth((current) => (current === normalized ? current : normalized));
    };

    if (element.clientWidth > 0) {
      applyWidth(element.clientWidth - 24);
    }

    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }

    const observer = new ResizeObserver(([entry]) => {
      const nextWidth = entry.contentRect.width;
      if (isPaneResizeActive() || deferringPostResizeRef.current) {
        pendingWidth = nextWidth;
        return;
      }
      pendingWidth = null;
      applyWidth(nextWidth);
    });
    const finishPaneResize = () => {
      if (isPaneResizeActive()) return;
      const nextWidth = pendingWidth ?? (element.clientWidth > 0 ? element.clientWidth - 24 : null);
      pendingWidth = null;
      if (nextWidth !== null) {
        applyWidth(nextWidth);
      }
    };
    const callbacks = resizeCoordinatorCallbacksRef.current;
    observer.observe(element);
    callbacks.add(finishPaneResize);

    return () => {
      observer.disconnect();
      callbacks.delete(finishPaneResize);
    };
  }, [hideToolbar, hasVisibleBlocks]);

  const multiSelectLabel = l('多选块', 'Select blocks');
  const fontLabel = readerFontFamily === 'serif' ? l('衬线', 'Serif') : l('无衬线', 'Sans');
  const editsBadgeLabel = `${l(`识别结果 ${editCount}`, `Edits ${editCount}`)}${
    staleCount > 0 ? ` ${l(`· ${staleCount} 失效`, `· ${staleCount} stale`)}` : ''
  }`;
  const toolbarAllocation = allocateBlockToolbarOverflow({
    containerWidth: toolbarWidth,
    displayModeLabels: displayModeOptions.map((option) => option.label),
    displayModeCompactLabels: displayModeOptions.map((option) => option.compactLabel),
    hasEdits: editCount > 0,
    hasFontToggle: Boolean(onReaderFontFamilyChange),
    multiSelectLabel,
    editsLabel: editsBadgeLabel,
    fontLabel,
  });
  const toolbarOverflowIds = new Set(toolbarAllocation.overflow);
  const blockInfoSummary = l(
    `${visibleBlocks.length} 个块，${translatedCount} 个译文块。点击块可反向定位到 PDF 几何区域。`,
    `${visibleBlocks.length} blocks, ${translatedCount} translated blocks. Click a block to jump back to the PDF geometry region.`,
  );
  const toolbarOverflowEntries: MenuEntry[] = [
    ...(toolbarOverflowIds.has('multiSelect')
      ? [
          {
            id: 'overflow-multi-select',
            label: multiSelectLabel,
            icon: <CheckSquare className="h-4 w-4" strokeWidth={1.8} />,
            checked: multiSelectMode,
            onSelect: () => (multiSelectMode ? exitMultiSelect() : setMultiSelectMode(true)),
          },
        ]
      : []),
    ...(toolbarOverflowIds.has('edits') && editCount > 0
      ? [
          {
            id: 'overflow-edits',
            label: editsBadgeLabel,
            icon: <Pencil className="h-4 w-4" strokeWidth={1.8} />,
            tone: 'accent' as const,
            onSelect: () => setEditsDialogOpen(true),
          },
        ]
      : []),
    ...(toolbarOverflowIds.has('font') && onReaderFontFamilyChange
      ? [
          {
            id: 'overflow-font',
            label:
              readerFontFamily === 'serif'
                ? l('阅读字体：衬线（切换无衬线）', 'Font: Serif (switch to Sans)')
                : l('阅读字体：无衬线（切换衬线）', 'Font: Sans (switch to Serif)'),
            icon: <Type className="h-4 w-4" strokeWidth={1.8} />,
            onSelect: () =>
              onReaderFontFamilyChange(readerFontFamily === 'serif' ? 'sans' : 'serif'),
          },
        ]
      : []),
    ...(toolbarOverflowIds.has('zoom')
      ? [
          {
            id: 'overflow-zoom-out',
            label: l('缩小正文', 'Zoom out content'),
            icon: <ZoomOut className="h-4 w-4" strokeWidth={1.8} />,
            onSelect: () => updateContentScale(-CONTENT_SCALE_STEP),
          },
          {
            id: 'overflow-zoom-in',
            label: `${l('放大正文', 'Zoom in content')} (${Math.round(contentScale * 100)}%)`,
            icon: <ZoomIn className="h-4 w-4" strokeWidth={1.8} />,
            onSelect: () => updateContentScale(CONTENT_SCALE_STEP),
          },
        ]
      : []),
    ...(toolbarOverflowIds.has('info')
      ? [
          ...(toolbarOverflowIds.size > 1
            ? [{ type: 'separator' as const, id: 'overflow-info-separator' }]
            : []),
          {
            id: 'overflow-info',
            label: l(
              `${visibleBlocks.length} 个块 · ${translatedCount} 个译文块`,
              `${visibleBlocks.length} blocks · ${translatedCount} translated`,
            ),
            hint: l(
              '点击块可反向定位到 PDF 几何区域',
              'Click a block to jump back to the PDF region',
            ),
            icon: <Info className="h-4 w-4" strokeWidth={1.8} />,
            onSelect: () => {
              toast({ tone: 'info', key: 'block-viewer-info', message: blockInfoSummary });
            },
          },
        ]
      : []),
  ];

  useEffect(() => {
    if (toolbarOverflowEntries.length === 0 && toolbarOverflowMenu) {
      setToolbarOverflowMenu(null);
    }
  }, [toolbarOverflowEntries.length, toolbarOverflowMenu]);

  const registerBlockRef = useCallback((blockId: string, element: HTMLDivElement | null) => {
    const observer = itemResizeObserverRef.current;
    const previous = blockRefs.current[blockId];

    if (previous && previous !== element) {
      observer?.unobserve(previous);
    }

    if (element) {
      blockRefs.current[blockId] = element;
      observer?.observe(element);
      return;
    }

    delete blockRefs.current[blockId];
  }, []);

  const handleBlockContextMenu = useCallback(
    (block: PositionedMineruBlock, event: ReactMouseEvent<HTMLDivElement>) => {
      if (hasActiveTextSelection()) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      setContextMenu({
        block,
        x: event.clientX,
        y: event.clientY,
      });
    },
    [],
  );

  const contextMenuEntries = useMemo<ContextMenuEntry[]>(() => {
    if (!contextMenu) {
      return [];
    }

    const entries: ContextMenuEntry[] = [];
    const blockExcerpt = extractStructuredBlocksPayload({
      visibleBlocks,
      selectedBlockIds: [contextMenu.block.blockId],
      blockOverrides,
    }).toSelectedExcerpt();
    entries.push({
      id: 'start-multi-select',
      label: l('从此块开始多选提炼', 'Start selecting blocks here'),
      icon: <CheckSquare className="h-4 w-4" />,
      onSelect: () => {
        setMultiSelectMode(true);
        setSelectedBlockIds(new Set([contextMenu.block.blockId]));
        setLastSelectedAnchorId(contextMenu.block.blockId);
        setMultiSelectSource('original');
      },
    });

    const selectBlockIds = (blockIds: string[]) => {
      if (!blockIds.length) {
        return;
      }

      setMultiSelectMode(true);
      setSelectedBlockIds(new Set(blockIds));
      setLastSelectedAnchorId(blockIds[blockIds.length - 1] ?? null);
      setMultiSelectSource('original');
    };

    if (contextMenu.block.type === 'title') {
      const sectionBlockIds = resolveSectionBlockIds(
        visibleBlocks,
        contextMenu.block.blockId,
        (block) => extractMineruHeadingLevel(block) ?? 2,
      );
      entries.push({
        id: 'select-section-blocks',
        label: l('选中本节全部块', 'Select all blocks in section'),
        onSelect: () => selectBlockIds(sectionBlockIds),
      });
    }

    const pageBlockIds = resolvePageBlockIds(visibleBlocks, contextMenu.block.pageIndex);
    entries.push({
      id: 'select-page-blocks',
      label: l('选中当前页全部块', 'Select all blocks on page'),

      onSelect: () => selectBlockIds(pageBlockIds),
    });

    const resolveContextMarkdown = (block: PositionedMineruBlock) => {
      const fromWindow = renderableBlocks
        .find((item) => item.block.blockId === block.blockId)
        ?.markdown.trim();

      if (fromWindow) {
        return fromWindow;
      }

      return buildRenderableBlocks([block], mineruPath)[0]?.markdown.trim() ?? '';
    };

    entries.push({ type: 'separator', id: 'selection-end' });
    if (onDistillBlocks) {
      entries.push({
        id: 'distill-block',
        label: l('AI 提炼此块为摘录卡', 'AI distill this block to an excerpt card'),
        disabled: !blockExcerpt.text.trim(),
        onSelect: () => onDistillBlocks({ excerpt: blockExcerpt }),
      });
      if (activeExcerptCardTitle) entries.push({
        id: 'distill-block-append',
        label: l('AI 提炼并追加到当前摘录卡', 'AI distill and append to current excerpt card'),
        disabled: !blockExcerpt.text.trim(),
        onSelect: () => onDistillBlocks({ excerpt: blockExcerpt, appendToActiveCard: true }),
      });
    }
    if (onAskBlockInQa) {
      entries.push({
        id: 'ask-block-in-qa',
        label: askAboutBlockLabel(contextMenu.block.type, l),
        icon: <MessageSquare className="h-4 w-4" strokeWidth={1.9} />,
        tone: 'accent',
        onSelect: () => onAskBlockInQa(contextMenu.block),
      });
    }

    if (onAddBlockToNote) {
      const blockText = resolveContextMarkdown(contextMenu.block);
      const figure = ['image', 'table'].includes(contextMenu.block.type);

      entries.push({
        id: 'add-block-to-note',
        label: figure ? l('插入图片到笔记', 'Insert image into note') : l('整块加入笔记', 'Add Whole Block to Note'),
        icon: <FilePlus2 className="h-4 w-4" strokeWidth={1.9} />,
        tone: 'accent',
        disabled: !blockText && !figure,
        onSelect: async () => {
          if (!blockText && !figure) {
            return;
          }
          const selection = createBlockSelectionPayload(contextMenu.block, blockText, {
            clientX: contextMenu.x,
            clientY: contextMenu.y,
          });
          if (figure) {
            try {
              const renderable = buildRenderableBlocks([contextMenu.block], mineruPath)[0];
              let src = renderable?.assetCacheDir && renderable.assetReference
                ? await mineruAssets.loadMineruAssetDataUrl(renderable.assetCacheDir, renderable.assetReference)
                : '';
              if (src && src.startsWith('blob:')) {
                src = await resolveOptionalAssetUrlToDataUrl(src);
              }
              if (!src && pdfSource) src = await getPdfBlockCropDataUrl(pdfSource, contextMenu.block) || '';
              if (!src) {
                toast.error(l('无法读取图片资源', 'Unable to load the figure image'));
                return;
              }
              const caption = extractCaptionFromMineruBlock(contextMenu.block) || blockText || l('图片', 'Figure');
              const plainCaption = extractPlainCaptionFromMineruBlock(contextMenu.block) || blockText || l('图片', 'Figure');
              selection.text = caption;
              selection.image = {
                src, alt: plainCaption, title: plainCaption, caption,
                paperId, workspaceId, pageIndex: contextMenu.block.pageIndex,
                blockId: contextMenu.block.blockId, bbox: contextMenu.block.bbox,
              };
            } catch (error) {
              toast.error(error instanceof Error ? error.message : l('无法读取图片资源', 'Unable to load the figure image'));
              return;
            }
          }
          onAddBlockToNote(
            contextMenu.block,
            selection,
          );
        },
      });
    }

    if (onRetranslateBlock) {
      entries.push({
        id: 'retranslate-block',
        label: translationBusy
          ? l('翻译进行中', 'Translation in progress')
          : l('重新翻译此块', 'Retranslate This Block'),
        icon: <RefreshCw className="h-4 w-4" strokeWidth={1.9} />,
        disabled: translationBusy,
        tone: entries.length > 0 ? 'default' : 'accent',
        onSelect: () => onRetranslateBlock(contextMenu.block),
      });
    }

    if (pdfSource && isValidBBox(contextMenu.block.bbox)) {
      const isCropActive = cropBlockIds.has(contextMenu.block.blockId);
      entries.push({
        id: 'toggle-pdf-crop',
        label: isCropActive
          ? l('切换回排版文本', 'Show Parsed Text')
          : l('切换为原 PDF 切片', 'View Original PDF Crop'),
        icon: <Scan className="h-4 w-4" strokeWidth={1.9} />,
        tone: 'default',
        onSelect: () => handleToggleBlockCrop(contextMenu.block.blockId),
      });
    }

    entries.push({ type: 'separator', id: 'repair-actions' });
    const blockTextForReparse =
      blockOverrides[contextMenu.block.blockId] || resolveContextMarkdown(contextMenu.block);

    entries.push({
      id: 'edit-block',
      label: l('编辑识别结果', 'Edit Recognized Content'),
      icon: <Pencil className="h-4 w-4" strokeWidth={1.9} />,
      tone: 'accent',
      onSelect: () => {
        handleOpenReparse(contextMenu.block, 'manual');
      },
    });

    entries.push({
      id: 'reparse-block-ai',
      label: l('AI 重新识别此块', 'AI Re-parse This Block'),
      icon: <Sparkles className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
      tone: 'default',
      disabled: !blockTextForReparse && !(pdfSource && isValidBBox(contextMenu.block.bbox)),
      onSelect: () => {
        handleOpenReparse(contextMenu.block, 'ai');
      },
    });

    entries.push({
      id: 'delete-block',
      label: l('删除此块（隐藏）', 'Delete This Block'),
      icon: <Trash2 className="h-4 w-4" strokeWidth={1.9} />,
      tone: 'danger',
      onSelect: () => handleDeleteBlock(contextMenu.block),
    });

    return entries;
  }, [
    blockOverrides,
    visibleBlocks,
    activeExcerptCardTitle,
    onDistillBlocks,
    contextMenu,
    cropBlockIds,
    handleDeleteBlock,
    handleOpenReparse,
    handleToggleBlockCrop,
    l,
    mineruPath,
    onAddBlockToNote,
    onAskBlockInQa,
    onRetranslateBlock,
    paperId,
    pdfSource,
    renderableBlocks,
    translationBusy,
    workspaceId,
  ]);

  const emitSelectedText = useCallback(() => {
    if (!onTextSelect || selectionStateRef.current.multiSelectMode) {
      return;
    }

    window.requestAnimationFrame(() => {
      if (selectionStateRef.current.multiSelectMode) return;
      const selection = getScopedSelectionPayload(
        contentRef.current,
        blockRefs.current,
        windowParamsRef.current.visibleBlocks,
        windowParamsRef.current.visibleBlockIndexById,
      );

      if (!selection) {
        lastSelectionRef.current = null;
        return;
      }

      const now = Date.now();

      if (
        lastSelectionRef.current &&
        lastSelectionRef.current.text === selection.text &&
        now - lastSelectionRef.current.emittedAt < 250
      ) {
        return;
      }

      lastSelectionRef.current = {
        text: selection.text,
        emittedAt: now,
      };
      onTextSelect(selection);
    });
  }, [onTextSelect]);

  const clearSelectionCommitTimer = useCallback(() => {
    if (selectionCommitTimerRef.current !== null) {
      window.clearTimeout(selectionCommitTimerRef.current);
      selectionCommitTimerRef.current = null;
    }
  }, []);

  const scheduleSelectionCommit = useCallback((delay = 48) => {
    if (!active || !onTextSelect) {
      return;
    }

    clearSelectionCommitTimer();
    selectionCommitTimerRef.current = window.setTimeout(() => {
      selectionCommitTimerRef.current = null;
      emitSelectedText();
    }, delay);
  }, [active, clearSelectionCommitTimer, emitSelectedText, onTextSelect]);

  const hasActiveBlockInVisible = activeBlockId ? visibleBlockIndexById.has(activeBlockId) : false;

  useLayoutEffect(() => {
    if (!active || !activeBlockId) {
      if (!activeBlockId) {
        lastScrolledRequestRef.current = null;
      }
      return undefined;
    }

    // 同一 (activeBlockId, scrollSignal) 仅定位一次：隐藏页眉或删除块导致
    // visibleBlocks 变化时，绝不能把用户拽回很久之前点击过的 activeBlockId。
    const scrollRequestKey = `${mineruPath}::${activeBlockId}::${scrollSignal}`;
    if (lastScrolledRequestRef.current === scrollRequestKey) {
      return undefined;
    }

    const index = windowParamsRef.current.visibleBlockIndexById.get(activeBlockId);

    if (index === undefined) {
      return undefined;
    }

    lastScrolledRequestRef.current = scrollRequestKey;

    const scroller = listRef.current;

    if (scroller) {
      const offset = getSizeIndex().getOffset(index);
      const target = Math.max(0, offset - scroller.clientHeight / 3);

      if (Math.abs(scroller.scrollTop - target) > 2) {
        scroller.scrollTop = target;
      }
    }

    updateListWindow();

    const scrollToActiveBlock = (behavior: ScrollBehavior) => {
      const element = blockRefs.current[activeBlockId];

      if (!element) {
        return false;
      }

      element.scrollIntoView({
        behavior,
        block: 'center',
      });
      return true;
    };

    const mounted = Boolean(blockRefs.current[activeBlockId]);
    const didScroll = scrollToActiveBlock(mounted && smoothScroll ? 'smooth' : 'auto');
    const retryFrame = window.requestAnimationFrame(() => {
      updateListWindow();
      window.requestAnimationFrame(() => {
        scrollToActiveBlock('auto');
      });
    });
    const retryTimer = didScroll
      ? 0
      : window.setTimeout(() => {
          updateListWindow();
          scrollToActiveBlock('auto');
        }, 80);

    setFlashBlockId(activeBlockId);

    const timer = window.setTimeout(() => {
      setFlashBlockId((current) => (current === activeBlockId ? null : current));
    }, 1200);

    return () => {
      window.cancelAnimationFrame(retryFrame);
      if (retryTimer) {
        window.clearTimeout(retryTimer);
      }
      window.clearTimeout(timer);
    };
  }, [active, activeBlockId, getSizeIndex, hasActiveBlockInVisible, mineruPath, scrollSignal, smoothScroll, updateListWindow]);

  useEffect(() => {
    const container = containerRef.current;

    if (!active || !container) {
      return undefined;
    }

    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) {
        return;
      }

      event.preventDefault();
      updateContentScale(event.deltaY < 0 ? CONTENT_SCALE_STEP : -CONTENT_SCALE_STEP);
    };

    container.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      container.removeEventListener('wheel', handleWheel);
    };
  }, [active, updateContentScale]);

  useEffect(() => {
    if (!active || !onTextSelect) {
      return undefined;
    }

    const isEventInsideContainer = (event: Event) => {
      const container = contentRef.current;
      const target = event.target;

      return Boolean(container && target instanceof Node && container.contains(target)
        && !(target instanceof Element && target.closest(
          '[data-pq-selection-ignore="true"], button, input, textarea, [contenteditable="true"]',
        )));
    };

    const getBlockIndexForTarget = (target: EventTarget | null): number | null => {
      const container = contentRef.current;

      if (!container || !(target instanceof Element)) {
        return null;
      }

      const blockElement = target.closest<HTMLElement>('[data-block-id]');

      if (!blockElement || !container.contains(blockElement)) {
        return null;
      }

      const blockId = blockElement.dataset.blockId;
      const index = blockId
        ? windowParamsRef.current.visibleBlockIndexById.get(blockId)
        : undefined;

      return index !== undefined ? index : null;
    };

    const cancelSelectionChangeFrame = () => {
      if (selectionChangeRafRef.current) {
        window.cancelAnimationFrame(selectionChangeRafRef.current);
        selectionChangeRafRef.current = 0;
      }
    };

    const clearPinnedSelectionIfCollapsed = () => {
      if (selectionCollapsedDuringResizeRef.current) {
        return;
      }
      const selection = window.getSelection();
      const hasActiveSelectionInside = Boolean(
        selection
        && !selection.isCollapsed
        && selection.toString().trim()
        && selectionBelongsToContainer(contentRef.current),
      );

      if (
        !hasActiveSelectionInside
        && (selectionAnchorBlockIndexRef.current !== null
          || activeSelectionBlockRangeRef.current !== null)
      ) {
        selectionAnchorBlockIndexRef.current = null;
        activeSelectionBlockRangeRef.current = null;
        scheduleListWindowUpdate();
      }
    };

    const handleSelectionStart = (event: MouseEvent | PointerEvent) => {
      if (typeof event.button === 'number' && event.button !== 0) {
        return;
      }
      if (event.type === 'mousedown' && isPointerSelectingRef.current) {
        return;
      }

      const selectionInside = isEventInsideContainer(event);
      selectionStartedInsideRef.current = selectionInside;

      if (!selectionInside) {
        return;
      }

      cancelSelectionChangeFrame();
      isPointerSelectingRef.current = true;
      spanCappedToastShownRef.current = false;
      activeSelectionBlockRangeRef.current = null;
      selectionAnchorBlockIndexRef.current = getBlockIndexForTarget(event.target);
    };

    const handlePointerSelectionCommit = (event: MouseEvent | PointerEvent) => {
      const wasSelecting = isPointerSelectingRef.current;
      const shouldReadSelection =
        selectionStartedInsideRef.current || wasSelecting || isEventInsideContainer(event);

      selectionStartedInsideRef.current = false;
      isPointerSelectingRef.current = false;

      if (shouldReadSelection) {
        scheduleSelectionCommit();
      }

      clearPinnedSelectionIfCollapsed();
    };

    const handleSelectionInterrupt = () => {
      if (selectionCollapsedDuringResizeRef.current) {
        return;
      }
      if (!isPointerSelectingRef.current && !selectionStartedInsideRef.current) {
        return;
      }

      cancelSelectionChangeFrame();
      selectionStartedInsideRef.current = false;
      isPointerSelectingRef.current = false;
      clearPinnedSelectionIfCollapsed();
    };

    const handleKeyboardSelectionCommit = (event: KeyboardEvent) => {
      if (!isEventInsideContainer(event)) {
        return;
      }

      scheduleSelectionCommit();
    };

    const processSelectionChange = () => {
      if (selectionCollapsedDuringResizeRef.current) {
        return;
      }
      const container = contentRef.current;
      const selection = window.getSelection();
      const activeSelectionInside = Boolean(
        container
        && selection
        && !selection.isCollapsed
        && selection.rangeCount > 0
        && selection.toString().trim()
        && selectionBelongsToContainer(container),
      );

      if (activeSelectionInside && container && selection) {
        const selectedBlockIds = collectSelectedBlockIds(selection.getRangeAt(0), container);
        const indexById = windowParamsRef.current.visibleBlockIndexById;
        let minIndex = Infinity;
        let maxIndex = -1;

        for (const blockId of selectedBlockIds) {
          const index = indexById.get(blockId);
          if (index !== undefined) {
            if (index < minIndex) minIndex = index;
            if (index > maxIndex) maxIndex = index;
          }
        }

        if (isPointerSelectingRef.current && selectionAnchorBlockIndexRef.current !== null) {
          const anchorIndex = selectionAnchorBlockIndexRef.current;
          if (anchorIndex < minIndex) minIndex = anchorIndex;
          if (anchorIndex > maxIndex) maxIndex = anchorIndex;
        }

        if (maxIndex >= 0 && minIndex <= maxIndex) {
          const currentRange = activeSelectionBlockRangeRef.current;
          if (
            !currentRange
            || currentRange.minIndex !== minIndex
            || currentRange.maxIndex !== maxIndex
          ) {
            activeSelectionBlockRangeRef.current = { minIndex, maxIndex };
            scheduleListWindowUpdate();
          }
        }

        return;
      }

      if (isPointerSelectingRef.current) {
        if (selection?.isCollapsed && activeSelectionBlockRangeRef.current !== null) {
          activeSelectionBlockRangeRef.current = null;
          scheduleListWindowUpdate();
        }
        return;
      }

      if (
        selectionAnchorBlockIndexRef.current !== null
        || activeSelectionBlockRangeRef.current !== null
      ) {
        selectionAnchorBlockIndexRef.current = null;
        activeSelectionBlockRangeRef.current = null;
        scheduleListWindowUpdate();
      }
    };

    const handleSelectionChange = () => {
      if (selectionChangeRafRef.current) {
        return;
      }
      selectionChangeRafRef.current = window.requestAnimationFrame(() => {
        selectionChangeRafRef.current = 0;
        processSelectionChange();
      });
    };

    document.addEventListener('pointerdown', handleSelectionStart);
    document.addEventListener('mousedown', handleSelectionStart);
    document.addEventListener('pointerup', handlePointerSelectionCommit);
    document.addEventListener('mouseup', handlePointerSelectionCommit);
    document.addEventListener('pointercancel', handleSelectionInterrupt);
    document.addEventListener('keyup', handleKeyboardSelectionCommit);
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('blur', handleSelectionInterrupt);

    return () => {
      clearSelectionCommitTimer();
      cancelSelectionChangeFrame();
      selectionAnchorBlockIndexRef.current = null;
      activeSelectionBlockRangeRef.current = null;
      isPointerSelectingRef.current = false;
      selectionStartedInsideRef.current = false;
      spanCappedToastShownRef.current = false;
      document.removeEventListener('pointerdown', handleSelectionStart);
      document.removeEventListener('mousedown', handleSelectionStart);
      document.removeEventListener('pointerup', handlePointerSelectionCommit);
      document.removeEventListener('mouseup', handlePointerSelectionCommit);
      document.removeEventListener('pointercancel', handleSelectionInterrupt);
      document.removeEventListener('keyup', handleKeyboardSelectionCommit);
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('blur', handleSelectionInterrupt);
    };
  }, [active, clearSelectionCommitTimer, onTextSelect, scheduleListWindowUpdate, scheduleSelectionCommit]);

  if (visibleBlocks.length === 0) {
    const showQuickParseActions = blocks.length === 0 && Boolean(onCloudParse || onOpenMineruJson);
    if (showQuickParseActions) {
      return (
        <div
          className="flex h-full min-h-0 items-center justify-center px-6 py-8"
          data-testid="block-viewer-unparsed-empty"
        >
          <div className="pq-card max-w-md px-8 py-10 text-center">
            <div className="mx-auto mb-4 flex h-11 w-11 items-center justify-center rounded-[var(--pq-radius-md)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]">
              <FileSearch className="h-5 w-5" strokeWidth={1.9} />
            </div>
            <h3 className="text-lg font-semibold text-[var(--pq-text)]">
              {l('等待结构化内容', 'Waiting for structured content')}
            </h3>
            <p className="mt-3 text-sm leading-7 text-[var(--pq-text-muted)]">
              {l(
                '打开或加载 MinerU JSON 文件后，这里会按块显示论文内容，并与左侧 PDF 保持几何联动。',
                'After opening or loading a MinerU JSON file, this panel will show the paper block by block and stay geometrically linked to the PDF on the left.',
              )}
            </p>
            <div
              className="mt-6 flex flex-wrap items-center justify-center gap-2.5"
              data-testid="block-viewer-empty-actions"
            >
              {onCloudParse ? (
                <Button
                  variant="primary"
                  size="md"
                  disabled={parseLoading}
                  onClick={onCloudParse}
                  data-testid="block-viewer-run-mineru-parse"
                >
                  {parseLoading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.9} />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" strokeWidth={1.9} />
                  )}
                  {parseLoading
                    ? l('正在解析…', 'Parsing…')
                    : l('运行 MinerU 解析', 'Run MinerU Parse')}
                </Button>
              ) : null}
              {onOpenMineruJson ? (
                <Button
                  variant="secondary"
                  size="md"
                  disabled={parseLoading}
                  onClick={onOpenMineruJson}
                  data-testid="block-viewer-load-local-json"
                >
                  <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                  {l('加载本地 JSON', 'Load Local JSON')}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      );
    }

    return (
      <EmptyState
        title={l('等待结构化内容', 'Waiting for structured content')}
        description={l(
          '打开或加载 MinerU JSON 文件后，这里会按块显示论文内容，并与左侧 PDF 保持几何联动。',
          'After opening or loading a MinerU JSON file, this panel will show the paper block by block and stay geometrically linked to the PDF on the left.',
        )}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative flex h-full min-h-0 flex-col bg-[var(--pq-bg-primary)] text-[var(--pq-text)]"
    >
      {!hideToolbar ? (
        <div
          ref={toolbarHostRef}
          data-pq-selection-ignore="true"
          className="pq-block-toolbar-host select-none sticky top-0 z-40 shrink-0"
        >
          <div className="pq-toolbar flex h-9 w-full min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden whitespace-nowrap border-b border-[var(--pq-border)] px-2">
            {!toolbarOverflowIds.has('info') ? (
              <IconButton
                className="shrink-0"
                title={blockInfoSummary}
                aria-label={l('结构化阅读信息', 'Structured reading information')}
              >
                <Info className="h-4 w-4" strokeWidth={1.8} />
              </IconButton>
            ) : null}

            {!toolbarOverflowIds.has('multiSelect') ? (
              <Button
                data-pq-selection-ignore="true"
                size="md"
                variant="ghost"
                aria-pressed={multiSelectMode}
                title={l('多选块（Ctrl/Cmd 单击，Shift 连选）', 'Select blocks (Ctrl/Cmd click, Shift range)')}
                className={cn('select-none shrink-0 whitespace-nowrap px-2 text-[11px]', multiSelectMode && 'bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]')}
                onClick={() => multiSelectMode ? exitMultiSelect() : setMultiSelectMode(true)}
              >
                <CheckSquare className="h-3.5 w-3.5 shrink-0" />
                {multiSelectLabel}
              </Button>
            ) : null}

            {editCount > 0 && !toolbarOverflowIds.has('edits') ? (
              <Button variant="ghost"
                onClick={() => setEditsDialogOpen(true)}
                title={l(
                  '查看并恢复手动调整过的识别结果',
                  'Review and restore manually adjusted recognized content',
                )}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-2 py-1 text-[11px] font-medium text-[var(--pq-accent)]"
              >
                <Pencil className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                {l(`识别结果 ${editCount}`, `Edits ${editCount}`)}
                {staleCount > 0 ? (
                  <span className="text-[var(--pq-text-faint)]">
                    {l(`· ${staleCount} 失效`, `· ${staleCount} stale`)}
                  </span>
                ) : null}
              </Button>
            ) : null}

            <div
              role="group"
              aria-label={l('阅读视图模式', 'Reading view mode')}
              className="flex shrink-0 flex-nowrap items-center gap-1 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-0.5 text-[11px] text-[var(--pq-text-muted)]"
            >
              {displayModeOptions.map((option) => {
                const selected = option.mode === activeDisplayMode;

                return (
                  <Button variant="ghost"
                    key={option.mode}
                    disabled={option.disabled}
                    title={option.label}
                    aria-pressed={selected}
                    onClick={() => onTranslationDisplayModeChange?.(option.mode)}
                    className={cn(
                      'pq-nav-item shrink-0 whitespace-nowrap px-2 text-[11px] font-medium',
                      selected && 'active !text-[var(--pq-accent)]',
                      option.disabled && 'cursor-not-allowed opacity-45',
                    )}
                  >
                    <span className="pq-block-toolbar-label-full">{option.label}</span>
                    <span className="pq-block-toolbar-label-compact">{option.compactLabel}</span>
                  </Button>
                );
              })}
            </div>

            {onReaderFontFamilyChange && !toolbarOverflowIds.has('font') ? (
              <Button variant="ghost"
                onClick={() =>
                  onReaderFontFamilyChange(readerFontFamily === 'serif' ? 'sans' : 'serif')
                }
                title={l(
                  '切换阅读字体（无衬线 / 学术衬线）',
                  'Switch reading font (Sans / Academic Serif)',
                )}
                aria-label={l('切换阅读字体', 'Switch reading font')}
                className={cn(
                  'inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 text-[11px] font-medium transition-colors',
                  readerFontFamily === 'serif'
                    ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]'
                    : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                )}
              >
                <Type className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                <span>{fontLabel}</span>
              </Button>
            ) : null}

            {!toolbarOverflowIds.has('zoom') ? (
              <div className="flex shrink-0 flex-nowrap items-center gap-1 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-1 text-[11px] text-[var(--pq-text-muted)]">
                <IconButton
                  size="md"
                  onClick={() => updateContentScale(-CONTENT_SCALE_STEP)}
                  aria-label={l('缩小正文', 'Zoom out content')}
                >
                  <ZoomOut className="h-3.5 w-3.5" strokeWidth={1.9} />
                </IconButton>
                <span className="min-w-10 text-center font-medium text-[var(--pq-text-muted)]">
                  {Math.round(contentScale * 100)}%
                </span>
                <IconButton
                  size="md"
                  onClick={() => updateContentScale(CONTENT_SCALE_STEP)}
                  aria-label={l('放大正文', 'Zoom in content')}
                >
                  <ZoomIn className="h-3.5 w-3.5" strokeWidth={1.9} />
                </IconButton>
              </div>
            ) : null}

            {toolbarOverflowEntries.length > 0 ? (
              <IconButton
                size="md"
                className="shrink-0"
                title={l('更多工具', 'More toolbar actions')}
                aria-label={l('更多工具', 'More toolbar actions')}
                aria-haspopup="menu"
                aria-expanded={Boolean(toolbarOverflowMenu)}
                onClick={(event) => {
                  const anchor = event.currentTarget;
                  const rect = anchor.getBoundingClientRect();
                  setToolbarOverflowMenu((current) =>
                    current ? null : { x: rect.right - 224, y: rect.bottom + 4, anchor },
                  );
                }}
              >
                <MoreHorizontal className="h-4 w-4" strokeWidth={1.9} />
              </IconButton>
            ) : null}
          </div>
          {toolbarOverflowMenu && toolbarOverflowEntries.length > 0 ? (
            <Menu
              x={toolbarOverflowMenu.x}
              y={toolbarOverflowMenu.y}
              entries={toolbarOverflowEntries}
              keyboardAnchor={toolbarOverflowMenu.anchor}
              onClose={() => setToolbarOverflowMenu(null)}
            />
          ) : null}
        </div>
      ) : null}

      {residualBlockIds.length > 0 && !diagnosticDismissed ? (
        <div data-pq-selection-ignore="true" role="status" className="select-none mx-4 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color-mix(in_srgb,var(--pq-warning)_30%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs text-[var(--pq-warning)]">
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="leading-5">
              {pdfjsRecoveredSlots > 0
                ? l(
                    `已自动还原 ${pdfjsRecoveredSlots} 处缺失符号，仍余 ${diagnosticQuality.fffdRemaining || diagnosticQuality.exoticCmapCount} 处（涉及 ${residualBlockIds.length} 个块）`,
                    `Automatically restored ${pdfjsRecoveredSlots} missing symbols; ${diagnosticQuality.fffdRemaining || diagnosticQuality.exoticCmapCount} remain across ${residualBlockIds.length} blocks.`,
                  )
                : diagnosticQuality.fffdRemaining > 0
                  ? l(
                      `检测到 ${diagnosticQuality.fffdRemaining} 处未还原符号（涉及 ${residualBlockIds.length} 个块）`,
                      `Found ${diagnosticQuality.fffdRemaining} unrecovered symbols across ${residualBlockIds.length} blocks.`,
                    )
                  : l(
                      `检测到 ${diagnosticQuality.exoticCmapCount} 处异常字体字符（涉及 ${residualBlockIds.length} 个块）`,
                      `Found ${diagnosticQuality.exoticCmapCount} mis-mapped font characters across ${residualBlockIds.length} blocks.`,
                    )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="secondary" onClick={handleNextResidualBlock}>
              <ArrowDown className="h-3.5 w-3.5" />
              {l('下一处乱码', 'Next unreadable character')}
            </Button>
            {visionPresetId && pdfSource && aiRepairBatchTargets.length > 0 ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setAiRepairError('');
                  setAiRepairSummary('');
                  setAiRepairFailedBlocks([]);
                  setAiRepairSnapshotTotal(aiRepairBatchTargets.length);
                  setAiRepairProgress({
                    completed: 0,
                    succeeded: 0,
                    failed: 0,
                    inFlight: 0,
                    total: aiRepairBatchTargets.length,
                    savedCount: 0,
                    rateLimited: false,
                  });
                  setAiRepairDialogOpen(true);
                }}
              >
                <Sparkles className="h-3.5 w-3.5" />
                {l('逐块 AI 视觉重析', 'AI Repair Blocks')}
              </Button>
            ) : null}
            {onForceOcrReparse ? (
              <Button size="sm" variant="secondary" onClick={onForceOcrReparse}>
                <RefreshCw className="h-3.5 w-3.5" />
                {l('强制 OCR 重新识别', 'Force OCR Re-parse')}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="w-[var(--pq-control-sm)] justify-center px-0"
              aria-label={l('关闭诊断提示', 'Dismiss diagnostics')}
              title={l('关闭此文档的提示', 'Dismiss for this document')}
              onClick={closeResidualDiagnostics}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      ) : null}

      <div
        ref={listRef}
        data-block-viewer-scroll
        className={cn('min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]', compactMode ? 'px-6 py-6' : 'px-8 py-8')}
        onScroll={scheduleListWindowUpdate}
      >
        <article
          ref={contentRef}
          data-block-viewer-content
          onCopy={handleMathAwareCopy}
          onPointerDownCapture={(event) => {
            const state = selectionStateRef.current;
            if (event.shiftKey && state.lastSelectedAnchorId
              && !(event.target as Element).closest('button, input, textarea, select, a, [contenteditable="true"], [data-pq-selection-ignore="true"]')) {
              event.preventDefault();
            }
          }}
          className={cn('w-full', selectedBlockIds.size ? 'pb-60' : compactMode ? 'pb-12' : 'pb-16')}
        >
          <div
            style={{
              paddingTop: blockWindow.paddingStart,
              paddingBottom: blockWindow.paddingEnd,
            }}
          >
            <div className="space-y-1">
              {renderableBlocks.map((renderable) => (
                <BlockItem
                  key={renderable.block.blockId}
                  renderable={renderable}
                  tabId={tabId}
                  paperId={paperId}
                  workspaceId={workspaceId}
                  pdfSource={pdfSource}
                  showPdfCrop={cropBlockIds.has(renderable.block.blockId)}
                  onTogglePdfCrop={() => handleToggleBlockCrop(renderable.block.blockId)}
                  active={renderable.block.blockId === activeBlockId}
                  hovered={tabId ? false : renderable.block.blockId === hoveredBlockId}
                  onBlockHover={tabId ? undefined : onBlockHover}
                  flashing={renderable.block.blockId === flashBlockId}
                  multiSelectMode={multiSelectMode}
                  selectedOrder={selectedOrderById.get(renderable.block.blockId) ?? null}
                  onMultiSelectBlock={handleMultiSelectBlock}
                  scale={contentScale}
                  showBlockMeta={showBlockMeta}
                  compactMode={compactMode}
                  readerFontFamily={readerFontFamily}
                  translatedText={translations[renderable.block.blockId]}
                  translationDisplayMode={translationDisplayMode}
                  customOverrideMarkdown={blockOverrides[renderable.block.blockId]}
                  onOpenReparse={handleOpenReparse}
                  onAskBlockInQa={onAskBlockInQa}
                  onClick={onBlockClick}
                  onContextMenu={handleBlockContextMenu}
                  registerRef={registerBlockRef}
                />
              ))}
            </div>
          </div>
        </article>
        <div data-pq-selection-ignore="true" className="select-none mt-8 flex justify-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-1.5 text-xs text-[var(--pq-text-faint)] shadow-[var(--pq-shadow-soft)]">
            <Sparkles className="h-3.5 w-3.5" strokeWidth={1.9} />
            {l(
              '左侧 PDF 与右侧结构块保持几何联动',
              'The PDF on the left stays geometrically linked with the structured blocks on the right',
            )}
          </div>
        </div>
      </div>

      {selectedBlocks.length > 0 ? (
        <MultiBlockSelectionBar
          payload={multiSelectPayload}
          selectedBlocks={selectedBlocks}
          source={multiSelectSource}
          hasTranslations={hasSelectedTranslations}
          activeExcerptCardTitle={activeExcerptCardTitle}
          onSourceChange={setMultiSelectSource}
          onRemove={removeSelectedBlock}
          onExit={exitMultiSelect}
          onDistill={onDistillBlocks}
          onAddToNote={onAddBlocksToNote}
          onAddToQa={onAddBlocksToQa}
        />
      ) : null}

      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          title={l(
            `第 ${contextMenu.block.pageIndex + 1} 页 · 块 ${contextMenu.block.blockIndex + 1}`,
            `Page ${contextMenu.block.pageIndex + 1} · Block ${contextMenu.block.blockIndex + 1}`,
          )}
          entries={contextMenuEntries}
          onClose={() => setContextMenu(null)}
        />
      ) : null}

      {reparseTarget ? (
        <BlockReparseModal
          key={`${reparseTarget.block.blockId}:${reparseTarget.mode}`}
          block={reparseTarget.block}
          pdfSource={pdfSource}
          storageReady={storageReady}
          storageError={storageError}
          initialText={reparseTarget.initialText}
          currentText={reparseTarget.currentText}
          initialTab={reparseTarget.mode}
          hasCustomOverride={Boolean(blockOverrides[reparseTarget.block.blockId])}
          onApply={async (markdown) => {
            await blockReparse.saveOverride(reparseTarget.block.blockId, markdown);
            onBlockReparseApplied?.(reparseTarget.block);
          }}
          onReset={async () => {
            await blockReparse.restoreBlock(reparseTarget.block.blockId);
            onBlockReparseApplied?.(reparseTarget.block);
          }}
          onDelete={() => blockReparse.deleteBlock(reparseTarget.block.blockId)}
          onClose={() => setReparseTarget(null)}
        />
      ) : null}

      {editsDialogOpen ? (
        <ParseEditsDialog
          blocks={blocks}
          edits={edits}
          staleCount={staleCount}
          onLocate={locateEditedBlock}
          onRestoreBlock={blockReparse.restoreBlock}
          onRestoreAll={blockReparse.restoreAll}
          onClose={() => setEditsDialogOpen(false)}
        />
      ) : null}

      {aiRepairDialogOpen ? (
        <Dialog
          open
          onClose={() => {
            if (!aiRepairRunning) setAiRepairDialogOpen(false);
          }}
          size="md"
          dismissOnBackdrop={!aiRepairRunning}
          labelledBy="pq-residual-ai-repair-title"
        >
          <div className="space-y-4 p-5">
            <div>
              <h2 id="pq-residual-ai-repair-title" className="text-sm font-semibold text-[var(--pq-text)]">
                {l('逐块 AI 视觉重析', 'AI visual block repair')}
              </h2>
              <p className="mt-1 text-xs leading-5 text-[var(--pq-text-muted)]">
                {aiRepairRunning
                  ? l(
                      `正在并发处理本批 ${aiRepairSnapshotTotal} 个带 PDF 切片的目标块（最大并发 ${aiRepairConcurrency}）。结果将分批保存为局部修正记录。`,
                      `Processing ${aiRepairSnapshotTotal} blocks with PDF crops in parallel (max concurrency ${aiRepairConcurrency}). Results are saved in batches as local corrections.`,
                    )
                  : l(
                      `将并发处理 ${aiRepairBatchTargets.length} 个带 PDF 切片的目标块${residualTargetBlocks.length > aiRepairBatchTargets.length ? `（本批最多 ${aiRepairBatchSize} 个，共 ${residualTargetBlocks.length} 个）` : `（共 ${residualTargetBlocks.length} 个）`}。每块调用一次选定的视觉模型，结果分批保存为局部修正记录。`,
                      `This will process ${aiRepairBatchTargets.length} blocks with PDF crops${residualTargetBlocks.length > aiRepairBatchTargets.length ? ` (up to ${aiRepairBatchSize} in this batch, ${residualTargetBlocks.length} total)` : ` (${residualTargetBlocks.length} total)`}. Each block uses one vision-model request, saved in batches as local corrections.`,
                    )}
              </p>
            </div>
            <div className="space-y-3">
              <label className="block space-y-1.5 text-xs font-medium text-[var(--pq-text-muted)]">
                <span className="flex items-center gap-1.5">
                  <Bot className="h-3.5 w-3.5" />
                  {l('视觉模型', 'Vision model')}
                </span>
                <select
                  value={visionPresetId}
                  disabled={aiRepairRunning || visionPresets.length === 0}
                  onChange={(event) => handleSelectVisionPreset(event.target.value)}
                  className="w-full rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 text-xs text-[var(--pq-text)] outline-none focus:border-[color-mix(in_srgb,var(--pq-accent)_45%,transparent)] disabled:opacity-60"
                >
                  {visionPresets.length === 0 ? (
                    <option value="">{l('请先在设置中启用支持视觉的模型', 'Enable a vision model in Settings')}</option>
                  ) : null}
                  {visionPresets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label || preset.model}{preset.label && preset.label !== preset.model ? ` (${preset.model})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1.5 text-xs font-medium text-[var(--pq-text-muted)]">
                  <span>{l('本批数量', 'Batch size')}</span>
                  <select
                    aria-label={l('本批数量', 'Batch size')}
                    value={aiRepairBatchSize}
                    disabled={aiRepairRunning}
                    onChange={(event) => handleSelectAiRepairBatchSize(Number(event.target.value))}
                    className="w-full rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 text-xs text-[var(--pq-text)] outline-none focus:border-[color-mix(in_srgb,var(--pq-accent)_45%,transparent)] disabled:opacity-60"
                  >
                    {AI_REPAIR_BATCH_SIZE_PRESETS.map((size) => (
                      <option key={size} value={size}>
                        {size === 0
                          ? l(`全部 (${residualTargetBlocks.length})`, `All (${residualTargetBlocks.length})`)
                          : size === AI_REPAIR_BATCH_SIZE_DEFAULT
                            ? l(`${size}（默认）`, `${size} (Default)`)
                            : String(size)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1.5 text-xs font-medium text-[var(--pq-text-muted)]">
                  <span>{l('并发数', 'Concurrency')}</span>
                  <select
                    aria-label={l('并发数', 'Concurrency')}
                    value={aiRepairConcurrency}
                    disabled={aiRepairRunning}
                    onChange={(event) => handleSelectAiRepairConcurrency(Number(event.target.value))}
                    className="w-full rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 text-xs text-[var(--pq-text)] outline-none focus:border-[color-mix(in_srgb,var(--pq-accent)_45%,transparent)] disabled:opacity-60"
                  >
                    {AI_REPAIR_CONCURRENCY_OPTIONS.map((count) => (
                      <option key={count} value={count}>
                        {count === 1
                          ? l('1（串行）', '1 (Serial)')
                          : count === DEFAULT_AI_REPAIR_CONCURRENCY
                            ? l(`${count}（推荐）`, `${count} (Recommended)`)
                            : String(count)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {aiRepairConcurrency >= 8 ? (
                <p className="rounded-xl border border-[color-mix(in_srgb,var(--pq-info)_28%,transparent)] bg-[var(--pq-info-bg)] px-3 py-2 text-[11px] leading-5 text-[var(--pq-info)]">
                  {l(
                    '高并发（≥8）适合高配额网关；若触发 HTTP 429 限流将自动减半降速（AIMD）并在连续成功后逐步恢复。',
                    'High concurrency (≥8) suits high-quota gateways; HTTP 429 automatically halves concurrency (AIMD) and recovers after sustained successes.',
                  )}
                </p>
              ) : null}
            </div>
            <label className="flex items-start gap-2 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs text-[var(--pq-text-muted)]">
              <input
                type="checkbox"
                checked={aiRepairLowReasoning}
                disabled={aiRepairRunning}
                onChange={(event) => handleToggleAiRepairLowReasoning(event.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--pq-accent)]"
              />
              <span className="leading-5">
                <span className="font-medium text-[var(--pq-text)]">
                  {l('低思考提速（可选）', 'Low-reasoning fast mode (optional)')}
                </span>
                <span className="block text-[11px] text-[var(--pq-text-faint)]">
                  {l(
                    '降低视觉模型的推理强度以缩短识别时间。仅在模型支持时启用。',
                    'Use less reasoning to shorten recognition time. Enable this for models that support adjustable reasoning.',
                  )}
                </span>
              </span>
            </label>
            {aiRepairRunning ? (
              <div className="space-y-2" role="status" aria-live="polite">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--pq-text-muted)]">
                  <span>
                    {l(
                      `正在并发修复（进行中 ${aiRepairProgress.inFlight}，已保存 ${aiRepairProgress.savedCount}${aiRepairProgress.failed > 0 ? `，失败 ${aiRepairProgress.failed}` : ''}）`,
                      `Repairing (${aiRepairProgress.inFlight} in flight, ${aiRepairProgress.savedCount} saved${aiRepairProgress.failed > 0 ? `, ${aiRepairProgress.failed} failed` : ''})`,
                    )}
                  </span>
                  <span className="tabular-nums">{aiRepairProgress.completed}/{aiRepairProgress.total}</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-[var(--pq-surface-3)]">
                  <div
                    className="h-full rounded-full bg-[var(--pq-accent)] transition-[width]"
                    style={{ width: `${aiRepairProgress.total ? (aiRepairProgress.completed / aiRepairProgress.total) * 100 : 0}%` }}
                  />
                </div>
                {aiRepairProgress.rateLimited ? (
                  <p className="text-[11px] text-[var(--pq-warning)]">
                    {l(
                      `检测到接口限流（429），已自动 AIMD 降速（当前并发 ${aiRepairProgress.effectiveConcurrency ?? 1}）并退避重试。`,
                      `Rate limit (429) detected; throttled via AIMD (current concurrency ${aiRepairProgress.effectiveConcurrency ?? 1}) with backoff retry.`,
                    )}
                  </p>
                ) : null}
              </div>
            ) : null}
            {aiRepairSummary ? (
              <p role="status" className="rounded-lg bg-[var(--pq-success-bg)] px-3 py-2 text-xs text-[var(--pq-success)]">
                {aiRepairSummary}
              </p>
            ) : null}
            {aiRepairError ? (
              <p role="status" className="rounded-lg bg-[var(--pq-warning-bg)] px-3 py-2 text-xs text-[var(--pq-warning)]">
                {aiRepairError}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              {aiRepairRunning ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => { aiRepairAbortControllerRef.current?.abort(); }}
                >
                  {l('停止修复', 'Stop repair')}
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="secondary" onClick={() => setAiRepairDialogOpen(false)}>
                    {l('关闭', 'Close')}
                  </Button>
                  {aiRepairFailedBlocks.length > 0 ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!visionPresetId || !storageReady}
                      onClick={() => void handleStartAiRepairBatch(aiRepairFailedBlocks)}
                    >
                      {l(`重试失败块 (${aiRepairFailedBlocks.length})`, `Retry failed (${aiRepairFailedBlocks.length})`)}
                    </Button>
                  ) : null}
                  {aiRepairBatchTargets.length > 0 ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!visionPresetId || !storageReady}
                      onClick={() => void handleStartAiRepairBatch()}
                    >
                      {l('开始修复', 'Start repair')}
                    </Button>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

export default memo(BlockViewer);

