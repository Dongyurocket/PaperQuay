import { getLibraryPaper, type UpdateLibraryPaperRequest } from '../../../services/library';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  BookOpenText, Check, X, ChevronDown, Copy, ExternalLink, FileText, Languages,
  MoreHorizontal, Pencil, Star, Trash2,
} from 'lucide-react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { useWheelScrollDelegate } from '../../../hooks/useWheelScrollDelegate';
import type {
  LibraryTagCount, LiteratureCategory, LiteraturePaper, LiteraturePaperTaskState,
  PaperTier,
} from '../../../types/library';
import type { PdfReadingHeatmap } from '../../../types/reader';
import { loadPaperHistory, PAPER_READING_HEATMAP_UPDATED_EVENT } from '../../../utils/paperHistory';
import { copyTextToClipboard } from '../../../utils/clipboard';
import { isImeComposing } from '../../../utils/ime';
import { paperToBibtexEntry } from '../../../utils/bibtex';
import {
  formatApa7Entry,
  formatGbt7714Entry,
  formatIeeeEntry,
} from '../../../shared/citationFormat.cjs';
import { ATTACHMENT_KIND_TRANSLATED_PDF } from '../../../utils/libraryPaper';
import CitationExportModal from './CitationExportModal';
import { normalizeOrcid } from '../metadataValidation';
import { itemTypeLabel, PAPER_TIERS, paperTierLabel } from '../libraryFilters';
import { paperPdfPath, paperTranslatedPdfAttachment } from '../literatureUi';
import { resolvePaperTitleDisplay, type PaperTitleDisplayMode } from '../titleDisplay';
import type { LiteraturePaperListStatus, LiteraturePaperRagStatus } from './LiteraturePaperList';
import type { RagDocumentIndexStatus } from '../../../types/reader';
import PaperRagPanel from '../details/PaperRagPanel';
import type { RagPaperAction } from '../ragActions';
import { loadPaperDetailsSections, persistPaperDetailsSections, type PaperDetailsSectionKey, type PaperDetailsSectionState } from '../details/paperDetailsSections';
import { parsePaperOverviewForDisplay } from '../details/paperOverviewPresentation';
import { buildPaperDraftUpdateRequest, createPaperDetailsDraft, hasDuplicateCitationKey, paperDraftChanged, validatePaperDraft, translatedError, normalizeDoi, type PaperDetailsDraft, type PaperDraftErrors } from '../details/paperDetailsDraft';
import PaperEditForm from '../details/PaperEditForm';
import PaperDetailsStatusBar from '../details/PaperDetailsStatusBar';
import MetadataRecognitionDialog from '../details/MetadataRecognitionDialog';
import { usePaperFileLocationMenu } from '../usePaperFileLocationMenu';
import LiteratureReadingTimeChart from './LiteratureReadingTimeChart';
import RetainPdfTranslationPanel from './RetainPdfTranslationPanel';
import type { AttachmentRebuild } from '../hooks/useAttachmentRebuild';
import PaperAttachments, { type AttachmentIntent } from './PaperAttachments';
import type { ParagraphTranslationLookup } from '../paragraphTranslationStatus';
import { primaryPdf } from '../attachmentChange';
import { Button, IconButton } from '../../../ui/button';
import { Dialog } from '../../../ui/dialog';
import { Menu, type MenuEntry } from '../../../ui/menu';
import { toast } from '../../../ui/toast';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';

interface LiteraturePaperDetailsProps {
  active?: boolean;
  selectedPaper: LiteraturePaper | null;
  titleDisplayMode: PaperTitleDisplayMode;
  saving: boolean;
  categories: LiteratureCategory[];
  libraryTags: LibraryTagCount[];
  citationKeys: Array<{ id: string; citationKey?: string | null }>;
  paperStatus?: LiteraturePaperListStatus;
  storageDir?: string | null;
  mineruCacheDir?: string;
  autoLoadSiblingJson?: boolean;
  onOpenPaper: (paper: LiteraturePaper) => void;
  onSavePaper: (request: UpdateLibraryPaperRequest, categoryIds?: string[]) => Promise<LiteraturePaper | void>;
  onRestorePaperSelection: (paperId: string | null) => void;
  actionState?: LiteraturePaperTaskState | null;
  onRunMineruParse?: (paper: LiteraturePaper) => void;
  lookupParagraphTranslation?: ParagraphTranslationLookup;
  onTranslatePaper?: (paper: LiteraturePaper) => void;
  onTranslatePaperTitle?: (paper: LiteraturePaper) => Promise<string | null>;
  onGenerateTranslatedPdf?: (paper: LiteraturePaper) => void;
  attachmentRebuild: AttachmentRebuild;
  attachmentIntent?: AttachmentIntent;
  onAttachmentIntent: (intent?: AttachmentIntent) => void;
  onLanguageChanged?: (paperId: string) => void;
  onAttachmentRefresh: () => Promise<void>;
  demoMode?: boolean;
  onRetainPdfChanged?: () => void;
  onGenerateSummary?: (paper: LiteraturePaper) => void;
  ragStatus?: LiteraturePaperRagStatus;
  ragStatusEntries?: RagDocumentIndexStatus[];
  ragIndexAvailable?: boolean;
  ragIndexing?: boolean;
  ragMembershipBusy?: boolean;
  /** 批量 RAG 索引运行中。 */
  ragIndexRunning?: boolean;
  onRagAction?: (paper: LiteraturePaper, action: RagPaperAction) => void;
  onSetRagMembership?: (paper: LiteraturePaper, enabled: boolean) => void;
  onIndexPaperRag?: (paper: LiteraturePaper) => void;
  onDeletePaper?: (paper: LiteraturePaper) => void;
  onNormalizePdfNames?: (paper: LiteraturePaper) => void;
  onNormalizeTranslatedPdfNames?: (paper: LiteraturePaper) => void;
  onDirtyStateChange?: (dirty: boolean) => void;
}

type InlineFieldKey = 'title' | 'titleZh' | 'year' | 'doi';
interface MenuPosition { x: number; y: number; anchor: HTMLButtonElement; entries: MenuEntry[] }

// 详情面板快捷键的可测试 DOM 视图：只依赖 hidden/布局/包含关系，
// 不要求完整 HTMLElement，测试可用普通对象驱动。
type DetailsPanelElement = {
  hidden?: boolean;
  offsetParent?: unknown;
  parentElement?: DetailsPanelElement | null;
  style?: { display?: string } | null;
  getClientRects?(): { length: number };
  contains?(other: unknown): boolean;
};

type DetailsPanelKeyEvent = {
  target?: unknown;
  composedPath?(): readonly unknown[];
};

/**
 * 工作区切换后文献库面板仍以 [hidden] 保持挂载，草稿与选中态也保留。
 * 快捷键只在面板真实可见时生效：任意祖先 hidden / display:none 都拒绝，
 * 并用客户端矩形（或缺省时的 offsetParent）确认元素参与布局。
 */
export function isDetailsPanelVisible(root: DetailsPanelElement | null | undefined): boolean {
  if (!root) return false;
  for (let node: DetailsPanelElement | null = root; node; node = node.parentElement ?? null) {
    if (node.hidden === true) return false;
    if (node.style?.display === 'none') return false;
  }
  const rects = root.getClientRects?.();
  if (rects) return rects.length > 0;
  return root.offsetParent != null;
}

/**
 * Ctrl/Cmd+S 与 Esc 只作用于焦点（事件目标）位于详情面板内的事件，
 * 避免 Notes/Graph 等其他工作区的按键误保存或丢弃这份草稿。
 */
export function isEventInsideDetails(
  root: DetailsPanelElement | null | undefined,
  event: DetailsPanelKeyEvent | null | undefined,
): boolean {
  if (!root || !event) return false;
  const path = event.composedPath?.();
  if (path?.length) return path.includes(root);
  const target = event.target;
  if (!target) return false;
  if (target === root) return true;
  return root.contains?.(target) === true;
}

function getLatestHeatmap(paperId: string): PdfReadingHeatmap | null {
  const history = loadPaperHistory(`native-library:${paperId}`);
  return Object.values(history?.pdfReadingHeatmaps ?? {})
    .filter((heatmap) => heatmap.totalMs > 0)
    .sort((left, right) => right.updatedAt - left.updatedAt)[0] ?? null;
}

function DetailsSection({
  title, collapsed, onToggle, children,
}: { title: string; collapsed: boolean; onToggle: () => void; children: ReactNode }) {
  const l = useLocaleText();
  return (
    <section className="border-b border-[var(--pq-border-subtle)] py-2 last:border-b-0">
      <button type="button" aria-expanded={!collapsed} onClick={onToggle} className="flex w-full items-center justify-between gap-3 py-1 text-left text-sm font-semibold text-[var(--pq-text)]">
        <span>{title}</span>
        <ChevronDown className={['h-4 w-4 shrink-0 text-[var(--pq-text-faint)] transition-transform', collapsed ? '-rotate-90' : ''].join(' ')} />
        <span className="sr-only">{collapsed ? l('展开', 'Expand') : l('折叠', 'Collapse')}</span>
      </button>
      {!collapsed ? <div className="pb-2 pt-2">{children}</div> : null}
    </section>
  );
}

function sameCategoryIds(left: string[], right: string[]) {
  const ids = new Set(left);
  return ids.size === right.length && right.every(id => ids.has(id));
}

function InlineEditor({
  label, value, active, draftValue, disabled, error, onBegin, onChange, onCommit, onCancel,
}: {
  label: string;
  value: string;
  active: boolean;
  draftValue: string;
  disabled: boolean;
  error?: string;
  onBegin: () => void;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const l = useLocaleText();
  if (active) {
    return (
      <span className="inline-flex w-full min-w-0 flex-wrap items-center gap-1" onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget) && draftValue === value) onCancel();
      }}>
        <span className="sr-only">{label}</span>
        <input autoFocus aria-label={label} disabled={disabled} value={draftValue} aria-invalid={Boolean(error)} onChange={(event) => onChange(event.target.value)} onKeyDown={(event) => {
          if (event.key === 'Enter' && !isImeComposing(event)) { event.preventDefault(); onCommit(); }
          if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
        }} className="pq-input h-8 min-w-12 flex-1 px-2 text-sm" />
        <IconButton size="sm" disabled={disabled} aria-label={l('保存', 'Save')} onClick={onCommit}><Check className="h-4 w-4" /></IconButton>
        <IconButton size="sm" disabled={disabled} aria-label={l('取消', 'Cancel')} onClick={onCancel}><X className="h-4 w-4" /></IconButton>
        {error ? <span role="alert" className="mt-1 block text-xs text-[var(--pq-danger)]">{error}</span> : null}
        <span className="sr-only">{l('按 Enter 保存，按 Esc 取消', 'Press Enter to save or Esc to cancel')}</span>
      </span>
    );
  }
  const displayValue = value.trim() || l('未设置', 'Not set');
  return (
    <button type="button" disabled={disabled} onClick={onBegin} aria-label={l(`编辑${label}，${displayValue}`, `Edit ${label}, ${displayValue}`)} title={l(`编辑${label}`, `Edit ${label}`)} className="group inline-flex max-w-full items-center gap-1 text-left hover:text-[var(--pq-accent)]">
      <span title={displayValue} className="line-clamp-3 [overflow-wrap:anywhere]">{displayValue}</span>
      <Pencil className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-70" />
    </button>
  );
}

export default function LiteraturePaperDetails({
  active = true,
  selectedPaper,
  titleDisplayMode,
  saving,
  categories,
  libraryTags,
  citationKeys,
  paperStatus,
  storageDir,
  mineruCacheDir = '',
  autoLoadSiblingJson = true,
  onOpenPaper,
  onSavePaper,
  onRestorePaperSelection,
  actionState = null,
  onRunMineruParse,
  lookupParagraphTranslation,
  onTranslatePaper,
  onTranslatePaperTitle,
  onGenerateTranslatedPdf,
  attachmentRebuild,
  attachmentIntent,
  onAttachmentIntent,
  onLanguageChanged,
  onAttachmentRefresh,
  demoMode,
  onRetainPdfChanged,
  onGenerateSummary,
  ragStatus = 'none',
  ragStatusEntries = [],
  ragIndexAvailable = false,
  ragIndexing = false,
  ragMembershipBusy = false,
  ragIndexRunning = false,
  onRagAction,
  onSetRagMembership,
  onIndexPaperRag,
  onDeletePaper,
  onNormalizePdfNames,
  onNormalizeTranslatedPdfNames,
  onDirtyStateChange,
}: LiteraturePaperDetailsProps) {
  const l = useLocaleText();
  const rootRef = useRef<HTMLElement | null>(null);
  const editFormContainerRef = useRef<HTMLDivElement | null>(null);
  const handleWheelCapture = useWheelScrollDelegate({ rootRef });
  const [paper, setPaper] = useState(selectedPaper);
  const [draft, setDraft] = useState<PaperDetailsDraft | null>(() => selectedPaper ? createPaperDetailsDraft(selectedPaper) : null);
  const [draftErrors, setDraftErrors] = useState<PaperDraftErrors>({});
  const [editing, setEditing] = useState(false);
  const [pendingPaper, setPendingPaper] = useState<LiteraturePaper | null>(null);
  const [switchDialogOpen, setSwitchDialogOpen] = useState(false);
  const [recognitionOpen, setRecognitionOpen] = useState(false);
  const [citationExportOpen, setCitationExportOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<MenuPosition | null>(null);
  const [inlineField, setInlineField] = useState<InlineFieldKey | null>(null);
  const [externalNotice, setExternalNotice] = useState<'changed' | 'conflict' | null>(null);
  const [conflictRetry, setConflictRetry] = useState<{
    request: UpdateLibraryPaperRequest;
  } | null>(null);
  const [conflictSnapshot, setConflictSnapshot] = useState<LiteraturePaper | null>(null);
  const [reloadingSnapshot, setReloadingSnapshot] = useState(false);
  const [inlineValue, setInlineValue] = useState('');
  const [inlineError, setInlineError] = useState('');
  const [sections, setSections] = useState<PaperDetailsSectionState>(loadPaperDetailsSections);
  const [readingHeatmap, setReadingHeatmap] = useState<PdfReadingHeatmap | null>(() => selectedPaper ? getLatestHeatmap(selectedPaper.id) : null);
  const pendingHeatmapRefreshRef = useRef(false);
  const paperRef = useRef(paper);
  const draftRef = useRef(draft);
  const overviewRef = useRef<HTMLDivElement>(null);
  const inlineFieldRef = useRef(inlineField);
  inlineFieldRef.current = inlineField;
  const inlineValueRef = useRef(inlineValue);
  inlineValueRef.current = inlineValue;
  const editingRef = useRef(editing);
  paperRef.current = paper;
  draftRef.current = draft;
  editingRef.current = editing;

  useEffect(() => persistPaperDetailsSections(sections), [sections]);
  useEffect(() => {
    const currentPaper = paperRef.current;
    const currentDraft = draftRef.current;

    if (selectedPaper?.id === currentPaper?.id) {
      if (selectedPaper && currentPaper && currentPaper !== selectedPaper) {
        if (editingRef.current || inlineFieldRef.current) {
          if (selectedPaper.updatedAt !== currentPaper?.updatedAt || !sameCategoryIds(selectedPaper.categoryIds, currentPaper.categoryIds)) {
            setExternalNotice((notice) => notice ?? 'changed');
          }
          return;
        }
        setPaper(selectedPaper);
        setDraft(createPaperDetailsDraft(selectedPaper));
        setDraftErrors({});
        setExternalNotice(null);
      }
      return;
    }

    const field = inlineFieldRef.current;
    const inlineDirty = field && inlineValueRef.current !== (currentPaper?.[field] ?? '');
    if (currentPaper && currentDraft && (inlineDirty || (editingRef.current && paperDraftChanged(currentPaper, currentDraft)))) {
      setPendingPaper(selectedPaper);
      setSwitchDialogOpen(true);
      return;
    }
    setExternalNotice(null);
    setConflictRetry(null);
    setConflictSnapshot(null);
    setReloadingSnapshot(false);
    setOpenMenu(null);
    setRecognitionOpen(false);
    setCitationExportOpen(false);
    setPaper(selectedPaper);
    setDraft(selectedPaper ? createPaperDetailsDraft(selectedPaper) : null);
    setDraftErrors({});
    setEditing(false);
    setPendingPaper(null);
    setInlineField(null);
    setReadingHeatmap(selectedPaper ? getLatestHeatmap(selectedPaper.id) : null);
  }, [selectedPaper]);

  const currentPaperId = paper?.id ?? null;
  const currentPaperAiSummary = paper?.aiSummary ?? '';
  const currentPaperKeywords = paper?.keywords;

  useEffect(() => {
    const refreshHeatmap = () => {
      if (currentPaperId) setReadingHeatmap(getLatestHeatmap(currentPaperId));
    };
    const handleHeatmap = () => {
      if (!active || isPaneResizeActive()) {
        pendingHeatmapRefreshRef.current = true;
        return;
      }
      refreshHeatmap();
    };
    const finishPaneResize = () => {
      if (!pendingHeatmapRefreshRef.current || !active || isPaneResizeActive()) return;
      pendingHeatmapRefreshRef.current = false;
      refreshHeatmap();
    };
    window.addEventListener(PAPER_READING_HEATMAP_UPDATED_EVENT, handleHeatmap);
    window.addEventListener(RESIZE_END_EVENT, finishPaneResize);
    return () => {
      window.removeEventListener(PAPER_READING_HEATMAP_UPDATED_EVENT, handleHeatmap);
      window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
    };
  }, [active, currentPaperId]);

  useEffect(() => {
    if (!active || !pendingHeatmapRefreshRef.current || isPaneResizeActive()) return;
    pendingHeatmapRefreshRef.current = false;
    if (currentPaperId) setReadingHeatmap(getLatestHeatmap(currentPaperId));
  }, [active, currentPaperId]);

  const toggleSection = (key: PaperDetailsSectionKey) => setSections((current) => ({ ...current, [key]: !current[key] }));
  const translatedPdf = paper ? paperTranslatedPdfAttachment(paper, storageDir) : null;
  const activeTranslatedAttachmentIds = useMemo(
    () => (paper?.attachments ?? [])
      .filter((attachment) => attachment.kind === ATTACHMENT_KIND_TRANSLATED_PDF && !attachment.missing)
      .map((attachment) => attachment.id),
    [paper?.attachments],
  );
  const fileLocationEntries = usePaperFileLocationMenu({
    active,
    paper,
    storageDir,
    mineruCacheDir,
    autoLoadSiblingJson,
    l,
  });
  const overviewSections = useMemo(
    () => (currentPaperId ? parsePaperOverviewForDisplay(currentPaperAiSummary, l, currentPaperKeywords ?? []) : []),
    [currentPaperAiSummary, currentPaperId, currentPaperKeywords, l],
  );
  const titleDisplay = paper ? resolvePaperTitleDisplay(paper, titleDisplayMode) : null;

  const isInlineDirty = Boolean(
    paper && inlineField && inlineValue !== (paper[inlineField] ?? ''),
  );
  const isEditFormDirty = Boolean(
    paper && draft && editing && paperDraftChanged(paper, draft),
  );
  const hasUnsavedChanges = isInlineDirty || isEditFormDirty;
  const onDirtyStateChangeRef = useRef(onDirtyStateChange);
  onDirtyStateChangeRef.current = onDirtyStateChange;
  useEffect(() => {
    onDirtyStateChangeRef.current?.(hasUnsavedChanges);
  }, [hasUnsavedChanges]);
  useEffect(() => () => {
    onDirtyStateChangeRef.current?.(false);
  }, []);

  const latestExternalPaper = useMemo(() => {
    if (!paper) return null;
    const candidates = [
      selectedPaper?.id === paper.id ? selectedPaper : null,
      conflictSnapshot?.id === paper.id ? conflictSnapshot : null,
    ].filter((item): item is LiteraturePaper => Boolean(item));
    if (candidates.length === 0) return null;
    return candidates.reduce((best, item) => (
      item.updatedAt > best.updatedAt
      || (item.updatedAt === best.updatedAt && (item.sourceRevision ?? 0) > (best.sourceRevision ?? 0))
        ? item
        : best
    ));
  }, [conflictSnapshot, paper, selectedPaper]);

  const closeEdit = () => {
    const latest = selectedPaper?.id === paper?.id ? selectedPaper : paper;
    setPaper(latest);
    if (latest) setDraft(createPaperDetailsDraft(latest));
    setExternalNotice(null);
    setConflictRetry(null);
    setConflictSnapshot(null);
    setReloadingSnapshot(false);
    setEditing(false);
    setInlineField(null);
    setInlineError('');
    setDraftErrors({});
  };

  const saveRequest = async (request: UpdateLibraryPaperRequest, categoryIds?: string[]) => {
    if (!paper) throw new Error(l('没有选中的文献。', 'No paper is selected.'));
    const update: UpdateLibraryPaperRequest = categoryIds === undefined ? request : {
      ...request,
      expectedCategoryIds: [...paper.categoryIds],
      ...(!sameCategoryIds(categoryIds, paper.categoryIds) && { categoryIds }),
    };
    try {
      const saved = await onSavePaper(update, update.categoryIds);
      if (paperRef.current?.id !== request.paperId) return saved;
      if (saved) {
        setPaper(saved);
        setDraft(createPaperDetailsDraft(saved));
      }
      setDraftErrors({});
      setEditing(false);
      setInlineField(null);
      setExternalNotice(null);
      setConflictRetry(null);
      setConflictSnapshot(null);
      toast({ tone: 'success', message: l('文献信息已保存', 'Paper metadata saved') });
      return saved;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? '');
      if (paperRef.current?.id === request.paperId && message.includes('PAPER_CONFLICT')) {
        setConflictRetry({ request: update });
        setConflictSnapshot(null);
        setExternalNotice('conflict');
        void getLibraryPaper(request.paperId)
          .then((fresh) => {
            if (fresh && paperRef.current?.id === request.paperId) {
              setConflictSnapshot(fresh);
            }
          })
          .catch(() => {});
      }
      throw error;
    }
  };

  const applyReloadedPaper = (nextPaper: LiteraturePaper) => {
    setPaper(nextPaper);
    setDraft(createPaperDetailsDraft(nextPaper));
    setDraftErrors({});
    setExternalNotice(null);
    setConflictRetry(null);
    setConflictSnapshot(null);
    setEditing(false);
    setInlineField(null);
    setInlineError('');
  };

  const reloadExternalPaper = async () => {
    if (!paper || saving || reloadingSnapshot) return;
    const retryBaseSnapshot = conflictRetry?.request;
    const snapshotIsFresh = Boolean(
      latestExternalPaper && (
        latestExternalPaper.updatedAt !== (retryBaseSnapshot?.expectedUpdatedAt ?? paper.updatedAt) ||
        !sameCategoryIds(latestExternalPaper.categoryIds, retryBaseSnapshot?.expectedCategoryIds ?? paper.categoryIds)
      ),
    );
    if (snapshotIsFresh && latestExternalPaper) {
      applyReloadedPaper(latestExternalPaper);
      return;
    }
    const targetPaperId = paper.id;
    setReloadingSnapshot(true);
    try {
      const fresh = await getLibraryPaper(targetPaperId);
      if (paperRef.current?.id !== targetPaperId) return;
      if (!fresh) {
        toast({ tone: 'error', message: l('未找到这篇文献，可能已被删除。', 'This paper could not be found and may have been deleted.') });
        return;
      }
      applyReloadedPaper(fresh);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', { detail: { paper: fresh } }));
      }
    } catch (error) {
      if (paperRef.current?.id !== targetPaperId) return;
      const message = error instanceof Error ? error.message : l('重新加载文献失败', 'Failed to reload paper');
      toast({ tone: 'error', message });
    } finally {
      if (paperRef.current?.id === targetPaperId) {
        setReloadingSnapshot(false);
      }
    }
  };

  const overwriteExternalPaper = async () => {
    if (!conflictRetry || conflictRetry.request.paperId !== paper?.id || saving) return;
    const target = latestExternalPaper;
    if (!target || target.id !== paper.id) return;
    const { request } = conflictRetry;
    const retry = { ...request, expectedUpdatedAt: target.updatedAt };
    if (request.expectedCategoryIds) {
      retry.expectedCategoryIds = [...target.categoryIds];
      if (request.categoryIds) {
        const original = new Set(request.expectedCategoryIds);
        const desired = new Set(request.categoryIds);
        retry.categoryIds = [...new Set([
          ...target.categoryIds.filter(id => !original.has(id) || desired.has(id)),
          ...request.categoryIds.filter(id => !original.has(id)),
        ])];
      }
    }
    await saveRequest(retry);
  };

  const switchToPending = () => {
    const target = pendingPaper;
    setConflictRetry(null);
    setConflictSnapshot(null);
    setReloadingSnapshot(false);
    setExternalNotice(null);
    setOpenMenu(null);
    setPaper(target);
    setDraft(target ? createPaperDetailsDraft(target) : null);
    setDraftErrors({});
    setEditing(false);
    setPendingPaper(null);
    setSwitchDialogOpen(false);
    setInlineField(null);
    setReadingHeatmap(target ? getLatestHeatmap(target.id) : null);
    onRestorePaperSelection(target?.id ?? null);
  };

  const cancelPendingSwitch = () => {
    setSwitchDialogOpen(false);
    setPendingPaper(null);
    onRestorePaperSelection(paper?.id ?? null);
  };

  const saveThenSwitch = async () => {
    if (saving || !paper || !draft) return;
    if (inlineField) {
      if (await commitInlineEdit()) switchToPending();
      else cancelPendingSwitch();
      return;
    }
    const errors = validatePaperDraft(draft);
    if (Object.keys(errors).length) {
      setDraftErrors(errors);
      setSwitchDialogOpen(false);
      setPendingPaper(null);
      setEditing(true);
      onRestorePaperSelection(paper.id);
      return;
    }
    try {
      await saveRequest(buildPaperDraftUpdateRequest(paper, draft), draft.categories);
      switchToPending();
    } catch {
      setSwitchDialogOpen(false);
      setPendingPaper(null);
      setEditing(true);
      onRestorePaperSelection(paper.id);
    }
  };

  const startInlineEdit = (key: InlineFieldKey, value: string) => {
    setConflictRetry(null);
    setInlineField(key);
    setInlineValue(value);
    setInlineError('');
  };

  const commitInlineEdit = async () => {
    if (saving || !paper || !draft || !inlineField) return;
    const next = { ...draft, [inlineField]: inlineValue };
    const errors = validatePaperDraft(next);
    const error = errors[inlineField];
    if (error) {
      setInlineError(translatedError(error, l));
      return;
    }
    const trimmed = inlineValue.trim();
    let value: string | null = trimmed || null;
    if (inlineField === 'doi' && trimmed) value = normalizeDoi(trimmed);
    if (inlineField === 'title' && !trimmed) value = paper.title;
    try {
      await saveRequest({ paperId: paper.id, expectedUpdatedAt: paper.updatedAt, [inlineField]: value });
      return true;
    } catch {
      // Parent reports the failure in its shared error channel.
    }
  };

  const closeEditRef = useRef(closeEdit);
  closeEditRef.current = closeEdit;
  const saveRequestRef = useRef(saveRequest);
  saveRequestRef.current = saveRequest;

  useEffect(() => {
    if (!editing) return undefined;
    const scrollToForm = () => {
      editFormContainerRef.current?.scrollIntoView?.({
        behavior: 'smooth',
        block: 'nearest',
      });
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(scrollToForm);
      return () => window.cancelAnimationFrame(frame);
    }
    scrollToForm();
    return undefined;
  }, [editing]);

  useEffect(() => {
    if (!editing || !paper || !draft) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      // 库工作区在 Notes/Graph 下以 hidden 保持挂载：快捷键只作用于可见且
      // 焦点位于面板内的详情表单；被忽略时不保存、不关闭，也不改草稿。
      const root = rootRef.current;
      if (!isDetailsPanelVisible(root) || !isEventInsideDetails(root, event)) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!saving && !recognitionOpen && !switchDialogOpen) {
          const errors = validatePaperDraft(draft);
          setDraftErrors(errors);
          if (Object.keys(errors).length === 0) {
            void saveRequestRef.current(buildPaperDraftUpdateRequest(paper, draft), draft.categories).catch(() => {});
          }
        }
      } else if (event.key === 'Escape' && !saving && !recognitionOpen && !switchDialogOpen) {
        event.preventDefault();
        closeEditRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [draft, editing, paper, recognitionOpen, saving, switchDialogOpen]);

  const updateInlineValue = (value: string) => {
    setInlineValue(value);
    setInlineError('');
    setConflictRetry(null);
  };

  const original = paper && primaryPdf(paper);
  const canProcess = Boolean(original && !original.missing);
  const translatedAction = (action: AttachmentIntent['action'], attachmentId?: string) => {
    if (!paper || demoMode || saving) return;
    onAttachmentIntent({ paperId: paper.id, action, attachmentId });
  };

  const toggleFavorite = async () => {
    if (!paper || saving) return;
    try {
      const updated = await onSavePaper(
        { paperId: paper.id, expectedUpdatedAt: paper.updatedAt, isFavorite: !paper.isFavorite },
      );
      if (!updated || paperRef.current?.id !== updated.id) return;
      setPaper(updated);
      toast({
        tone: 'success',
        message: updated.isFavorite
          ? l('已加入收藏', 'Added to favorites')
          : l('已取消收藏', 'Removed from favorites'),
      });
    } catch {
      // Parent reports the failure in its shared error channel.
    }
  };

  const selectTier = async (tier: PaperTier | null) => {
    if (!paper || saving) return;
    const nextTier = tier;
    try {
      const updated = await onSavePaper(
        { paperId: paper.id, expectedUpdatedAt: paper.updatedAt, tier: nextTier },
      );
      if (!updated || paperRef.current?.id !== updated.id) return;
      setPaper(updated);
      setDraft((current) => (current ? { ...current, tier: updated.tier ?? '' } : current));
      toast({
        tone: 'success',
        message: nextTier
          ? l(`已将分档设为 ${paperTierLabel(nextTier, l)}`, `Set tier to ${paperTierLabel(nextTier, l)}`)
          : l('已清除文献分档', 'Cleared paper tier'),
      });
    } catch {
      // Parent reports the failure in its shared error channel.
    }
  };

  const showMoreMenu = (anchor: HTMLButtonElement) => {
    if (!paper) return;
    const rect = anchor.getBoundingClientRect();
    const copy = async (text: string, label: string) => {
      const ok = await copyTextToClipboard(text);
      toast(ok ? { tone: 'success', message: l(`已复制${label}`, `${label} copied`) } : { tone: 'error', message: l('复制失败', 'Copy failed') });
    };
    const entries: MenuEntry[] = [
      { id: 'export-citations', label: l('导出 / 复制引文…', 'Export / Copy Citation…'), icon: <FileText className="h-4 w-4 text-[var(--pq-accent)]" />, onSelect: () => setCitationExportOpen(true) },
      { id: 'copy-doi', label: l('复制 DOI', 'Copy DOI'), icon: <Copy className="h-4 w-4" />, disabled: !paper.doi, onSelect: () => paper.doi ? copy(paper.doi, 'DOI') : undefined },
      { id: 'copy-gbt', label: l('复制引用（GB/T 7714）', 'Copy Citation (GB/T 7714)'), icon: <Copy className="h-4 w-4" />, onSelect: () => copy(formatGbt7714Entry(paper, paper.title), l('引用', 'Citation')) },
      { id: 'copy-apa', label: l('复制引用（APA 7）', 'Copy Citation (APA 7)'), icon: <Copy className="h-4 w-4" />, onSelect: () => copy(formatApa7Entry(paper, paper.title), l('引用', 'Citation')) },
      { id: 'copy-ieee', label: l('复制引用（IEEE）', 'Copy Citation (IEEE)'), icon: <Copy className="h-4 w-4" />, onSelect: () => copy(formatIeeeEntry(paper, paper.title), l('引用', 'Citation')) },
      { id: 'copy-bibtex', label: l('复制 BibTeX', 'Copy BibTeX'), icon: <Copy className="h-4 w-4" />, onSelect: () => copy(paperToBibtexEntry(paper), 'BibTeX') },
      { id: 'reidentify', label: l('按 DOI 重新识别…', 'Re-identify by DOI…'), icon: <Languages className="h-4 w-4" />, disabled: saving || editing || inlineField !== null, onSelect: () => setRecognitionOpen(true) },
      ...fileLocationEntries,
      { id: 'normalize-pdf-filenames', label: l('规范化 PDF 文件名…', 'Normalize PDF Filenames…'), icon: <FileText className="h-4 w-4" />, disabled: !onNormalizePdfNames, onSelect: () => onNormalizePdfNames?.(paper) },
      { type: 'separator', id: 'paper-menu-delete-separator' },
      { id: 'delete-paper', label: l('删除文献…', 'Delete Paper…'), tone: 'danger', icon: <Trash2 className="h-4 w-4" />, disabled: !onDeletePaper, onSelect: () => onDeletePaper?.(paper) },
    ];
    setOpenMenu({ x: rect.left, y: rect.bottom + 4, anchor, entries });
  };

  if (!paper || !draft) {
    return (
      <aside ref={rootRef} onWheelCapture={handleWheelCapture} className="pq-library-pane flex h-full min-h-0 flex-col overflow-hidden border-l">
        <div className="m-4 rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border)] p-6 text-center text-sm text-[var(--pq-text-muted)]">{l('选择一篇文献查看详情。', 'Select a paper to view its details.')}</div>
      </aside>
    );
  }

  const retryBase = conflictRetry?.request;
  const hasFreshSnapshot = Boolean(
    latestExternalPaper && (
      latestExternalPaper.updatedAt !== (retryBase?.expectedUpdatedAt ?? paper.updatedAt) ||
      !sameCategoryIds(latestExternalPaper.categoryIds, retryBase?.expectedCategoryIds ?? paper.categoryIds)
    ),
  );
  const authors = paper.authors.length ? paper.authors : [];
  const titleField = titleDisplayMode !== 'original' && paper.titleZh?.trim() ? 'titleZh' : 'title';
  const inlineEditor = (field: InlineFieldKey, label: string, value: string) => (
    <InlineEditor
      label={label} value={value} active={inlineField === field}
      disabled={saving || editing || (inlineField !== null && inlineField !== field)}
      draftValue={inlineValue} error={inlineError} onChange={updateInlineValue}
      onBegin={() => startInlineEdit(field, value)}
      onCommit={() => void commitInlineEdit()} onCancel={closeEdit}
    />
  );
  const duplicateCitationKey = hasDuplicateCitationKey(draft.citationKey, citationKeys, paper.id);

  return (
    <aside ref={rootRef} onWheelCapture={handleWheelCapture} className="pq-library-pane [container-type:inline-size] [overflow-wrap:anywhere] relative flex h-full min-h-0 flex-col overflow-hidden border-l">
      <div data-wheel-scroll-target className="h-0 min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-3">
        <div className="space-y-3">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-base font-semibold leading-6 text-[var(--pq-text)]">
                {inlineEditor(titleField, l('标题', 'Title'), titleDisplay?.primary ?? paper.title)}
              </div>
              {titleDisplay?.secondary ? <div className="mt-0.5 text-sm leading-5 text-[var(--pq-text-muted)]">{titleDisplay.secondary}</div> : null}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--pq-text-muted)]">
                <div className="min-w-0">
                  {authors.length ? authors.map((author, index) => {
                    const orcid = normalizeOrcid(author.orcid);
                    return <span key={author.id} className="inline" title={author.affiliation ?? undefined}>
                      {author.name}
                      {orcid ? <a href={`https://orcid.org/${orcid}`} target="_blank" rel="noreferrer" title={author.affiliation || l('打开 ORCID', 'Open ORCID')} aria-label={l(`${author.name} 的 ORCID`, `${author.name}'s ORCID`)} className="text-[var(--pq-accent)]"><ExternalLink className="ml-0.5 inline h-3 w-3" /></a> : null}
                      {index < authors.length - 1 ? ', ' : ''}
                    </span>;
                  }) : <span>{l('未知作者', 'Unknown Authors')}</span>}
                </div>
                <span className="min-w-0 max-w-full"><span aria-hidden="true" className="mr-1">·</span>{inlineEditor('year', l('年份', 'Year'), paper.year ?? '')}</span>
                {paper.publication?.trim() ? <span title={paper.publication} className="max-w-48 truncate">· {paper.publication}</span> : null}
                {paper.doi?.trim() || inlineField === 'doi' ? <span className="min-w-0 max-w-full"><span aria-hidden="true" className="mr-1">·</span>{inlineEditor('doi', 'DOI', paper.doi ?? '')}</span> : <button type="button" disabled={saving || editing || Boolean(inlineField)} className="text-[var(--pq-accent)] hover:underline" onClick={() => startInlineEdit('doi', '')}>{l('添加 DOI', 'Add DOI')}</button>}
              </div>
            </div>
            <IconButton size="sm" disabled={saving || editing || Boolean(inlineField)} onClick={toggleFavorite} aria-label={paper.isFavorite ? l('取消收藏', 'Remove from favorites') : l('加入收藏', 'Add to favorites')} title={paper.isFavorite ? l('取消收藏', 'Remove from favorites') : l('加入收藏', 'Add to favorites')} className={paper.isFavorite ? '!text-[var(--pq-warning)]' : ''}>
              <Star className="h-4 w-4" fill={paper.isFavorite ? 'currentColor' : 'none'} />
            </IconButton>
            <IconButton size="sm" disabled={saving || Boolean(inlineField) || editing} onClick={(event) => showMoreMenu(event.currentTarget)} aria-label={l('更多文献操作', 'More paper actions')} title={l('更多', 'More')}><MoreHorizontal className="h-4 w-4" /></IconButton>
          </div>

          {!editing && <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="primary" disabled={!paperPdfPath(paper, storageDir)} onClick={() => onOpenPaper(paper)}><BookOpenText className="h-3.5 w-3.5" />{l('打开阅读', 'Open Reader')}</Button>
            <Button size="sm" disabled={saving || Boolean(inlineField)} onClick={() => { setDraft(createPaperDetailsDraft(paper)); setEditing(true); }}><Pencil className="h-3.5 w-3.5" />{l('编辑', 'Edit')}</Button>
            <Button size="sm" data-paper-cite-button onClick={() => setCitationExportOpen(true)}><Copy className="h-3.5 w-3.5" />{l('引用', 'Cite')}</Button>
            <select aria-label={l('文献分档', 'Paper tier')} data-paper-tier-selector className="pq-input h-[var(--pq-control-sm)] max-w-full px-1 text-xs" disabled={saving || Boolean(inlineField)} value={paper.tier ?? ''} onChange={(event) => void selectTier(event.target.value ? event.target.value as PaperTier : null)}>
              <option value="">{l('未分档', 'Untiered')}</option>
              {PAPER_TIERS.map((tier) => <option key={tier} value={tier}>{tier === 'ref' ? l('工具参考', 'Reference') : tier === 'archive' ? l('仅存档', 'Archive') : paperTierLabel(tier, l)}</option>)}
            </select>
          </div>}

          {externalNotice ? (
            <div role="status" className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-warning)] bg-[color-mix(in_srgb,var(--pq-warning)_12%,var(--pq-surface))] px-3 py-2 text-xs text-[var(--pq-text)]">
              <div className="font-medium">
                {externalNotice === 'conflict'
                  ? l('这篇文献已在外部被修改，本次保存被拒绝。', 'This paper changed outside the app. The save was rejected.')
                  : l('这篇文献已由外部工具或其他窗口更新。', 'This paper was updated by an external tool or another window.')}
              </div>
              <div className="mt-1 text-[var(--pq-text-muted)]">
                {externalNotice === 'conflict'
                  ? l('请选择重新加载最新版本，或确认覆盖外部修改。', 'Reload the latest version, or explicitly overwrite the external change.')
                  : l('重新加载会丢弃当前未保存的编辑。', 'Reloading discards the current unsaved edits.')}
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" disabled={saving || reloadingSnapshot} onClick={() => void reloadExternalPaper()}>
                  {reloadingSnapshot ? l('正在重新加载…', 'Reloading…') : l('重新加载', 'Reload')}
                </Button>
                {externalNotice === 'conflict' && conflictRetry ? (
                  <Button size="sm" disabled={saving || reloadingSnapshot || !hasFreshSnapshot} onClick={() => void overwriteExternalPaper().catch(() => undefined)}>
                    {l('覆盖保存', 'Overwrite')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {!editing && <PaperDetailsStatusBar
            key={`status:${paper.id}`}
            paper={paper}
            actionState={actionState}
            paperStatus={paperStatus}
            ragStatus={ragStatus}
            ragIndexRunning={ragIndexRunning || ragMembershipBusy || ragIndexing}
            storageDir={storageDir}
            onOpenPaper={onOpenPaper}
            onRunMineruParse={canProcess ? onRunMineruParse : undefined}
            lookupParagraphTranslation={lookupParagraphTranslation}
            onTranslatePaper={canProcess ? onTranslatePaper : undefined}
            onViewOverview={() => {
              setSections((current) => ({ ...current, overview: false }));
              overviewRef.current?.scrollIntoView?.({ block: 'start' });
              overviewRef.current?.focus();
            }}
            onGenerateSummary={onGenerateSummary}
            onSetRagMembership={onSetRagMembership}
            onIndexPaperRag={canProcess ? onIndexPaperRag : undefined}
            onGenerateTranslatedPdf={canProcess ? onGenerateTranslatedPdf : undefined}
            onAttachTranslatedPdf={(_paper, id) => translatedAction(id ? 'replace-translation' : 'attach-translation', id)}
            onRemoveTranslatedPdf={(_paper, id) => translatedAction('remove', id)}
            onSetTranslatedPdfLanguage={id => translatedAction('update-translation', id)}
            onNormalizeTranslatedPdfNames={onNormalizeTranslatedPdfNames}
          />}

          {editing ? (
            <div ref={editFormContainerRef} data-paper-edit-form>
              <PaperEditForm
                key={paper.id}
                paper={paper}
                draft={draft}
                categories={categories}
                libraryTags={libraryTags}
                saving={saving}
                duplicateCitationKey={duplicateCitationKey}
                errors={draftErrors}
                onValidationErrors={setDraftErrors}
                onDraftChange={(nextDraft) => { setConflictRetry(null); setDraft(nextDraft); setDraftErrors(validatePaperDraft(nextDraft)); }}
                onSave={saveRequest}
                onCancel={closeEdit}
                onTranslateTitle={onTranslatePaperTitle}
              />
            </div>
          ) : (
            <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3">
              {paper.abstractText ? <DetailsSection title={l('摘要', 'Abstract')} collapsed={sections.abstract} onToggle={() => toggleSection('abstract')}><p className="whitespace-pre-wrap text-xs leading-5 text-[var(--pq-text-muted)]">{paper.abstractText}</p></DetailsSection> : null}

              <div ref={overviewRef} tabIndex={-1}>{overviewSections.length > 0 ? <DetailsSection title={l('AI 概览', 'AI Overview')} collapsed={sections.overview} onToggle={() => toggleSection('overview')}>
                <div className="space-y-3">{overviewSections.map((section, index) => <div key={`${index}:${section.key ?? section.title}`}><h4 className="text-xs font-semibold text-[var(--pq-text)]">{section.title}</h4><p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-[var(--pq-text-muted)]">{section.content}</p></div>)}</div>
              </DetailsSection> : <Button size="sm" variant="ghost" disabled={!onGenerateSummary || actionState?.status === 'running'} onClick={() => onGenerateSummary?.(paper)}><FileText className="h-3.5 w-3.5" />{l('生成 AI 概览', 'Generate AI overview')}</Button>}
              </div>
              <DetailsSection title={l('题录信息', 'Information')} collapsed={sections.information} onToggle={() => toggleSection('information')}>
                <dl className="grid gap-x-4 gap-y-2 text-xs [@container(min-width:400px)]:grid-cols-2">
                  <div><dt className="text-[var(--pq-text-faint)]">{l('类型', 'Type')}</dt><dd className="mt-0.5 text-[var(--pq-text)]">{itemTypeLabel(paper.itemType || 'journalArticle', l)}</dd></div>
                  <div><dt className="text-[var(--pq-text-faint)]">{l('出版物 / 机构', 'Publication / Institution')}</dt><dd className="mt-0.5 text-[var(--pq-text)]">{paper.institution || paper.publisher || paper.publication || l('未设置', 'Not set')}</dd></div>
                  {paper.volume || paper.issue || paper.pages ? <div className="[@container(min-width:400px)]:col-span-2"><dt className="text-[var(--pq-text-faint)]">{l('卷期页', 'Volume, Issue, Pages')}</dt><dd className="mt-0.5 text-[var(--pq-text)]">{[paper.volume && `${l('卷', 'Vol.')} ${paper.volume}`, paper.issue && `${l('期', 'Issue')} ${paper.issue}`, paper.pages && `${l('页', 'pp.')} ${paper.pages}`].filter(Boolean).join(' · ')}</dd></div> : null}
                  {paper.issn || paper.isbn ? <div className="[@container(min-width:400px)]:col-span-2 text-[var(--pq-text-muted)]">{paper.issn ? `ISSN ${paper.issn}` : ''}{paper.issn && paper.isbn ? ' · ' : ''}{paper.isbn ? `ISBN ${paper.isbn}` : ''}</div> : null}
                  {paper.language ? <div><dt className="text-[var(--pq-text-faint)]">{l('论文语言', 'Paper Language')}</dt><dd className="mt-0.5 text-[var(--pq-text)]">{paper.language}</dd></div> : null}
                  {paper.citationKey ? <div><dt className="text-[var(--pq-text-faint)]">{l('引用键', 'Citation Key')}</dt><dd className="mt-0.5 font-mono text-[var(--pq-text)]">{paper.citationKey}</dd></div> : null}
                  {paper.doi ? <div className="[@container(min-width:400px)]:col-span-2"><dt className="text-[var(--pq-text-faint)]">DOI</dt><dd className="mt-0.5 break-all"><a href={`https://doi.org/${normalizeDoi(paper.doi) ?? paper.doi}`} target="_blank" rel="noreferrer" className="text-[var(--pq-accent)] hover:underline">{paper.doi}</a></dd></div> : null}
                  {paper.url ? <div className="[@container(min-width:400px)]:col-span-2"><dt className="text-[var(--pq-text-faint)]">URL</dt><dd className="mt-0.5 break-all"><a href={paper.url} target="_blank" rel="noreferrer" className="text-[var(--pq-accent)] hover:underline">{paper.url}</a></dd></div> : null}
                </dl>
              </DetailsSection>

              {paper.keywords.length || paper.tags.length ? <DetailsSection title={l('关键词与标签', 'Keywords & Tags')} collapsed={sections.keywords} onToggle={() => toggleSection('keywords')}>
                <div className="flex flex-wrap gap-1.5">
                  {paper.keywords.map((keyword) => (
                    <span key={keyword} data-paper-detail-keyword className="pq-chip inline-flex items-center px-2 py-0.5 text-xs leading-normal">
                      {keyword}
                    </span>
                  ))}
                  {paper.tags.map((tag) => (
                    <span key={tag.id} data-paper-detail-tag className="inline-flex items-center rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-xs leading-normal text-[var(--pq-accent)]">
                      {tag.name}
                    </span>
                  ))}
                </div>
              </DetailsSection> : null}

              {paper.userNote || paper.citation ? <DetailsSection title={paper.userNote && paper.citation ? l('备注与引文', 'Notes and citation') : paper.userNote ? l('文献备注', 'Paper notes') : l('引用格式', 'Citation')} collapsed={sections.notes} onToggle={() => toggleSection('notes')}>
                {paper.userNote ? <p className="whitespace-pre-wrap text-xs leading-5 text-[var(--pq-text-muted)]">{paper.userNote}</p> : null}
                {paper.citation ? <div><Button size="sm" onClick={async () => {
                  const ok = await copyTextToClipboard(paper.citation!);
                  toast({ tone: ok ? 'success' : 'error', message: ok ? l('已复制引文', 'Citation copied') : l('复制失败', 'Copy failed') });
                }}>{l('复制引文', 'Copy citation')}</Button><p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-[var(--pq-text-muted)]">{paper.citation}</p></div> : null}
              </DetailsSection> : null}

              <DetailsSection title={l('阅读统计', 'Reading statistics')} collapsed={sections.readingTime} onToggle={() => toggleSection('readingTime')}>
                <LiteratureReadingTimeChart heatmap={readingHeatmap} />
              </DetailsSection>
            </div>
          )}
          <PaperAttachments
            key={`attachments:${paper.id}`}
            paper={paper}
            storageDir={storageDir}
            disabled={Boolean(demoMode || saving || selectedPaper?.id !== paper.id)}
            rebuild={attachmentRebuild}
            canRebuild={Boolean(ragIndexAvailable && !ragIndexRunning && !ragIndexing && actionState?.status !== 'running')}
            intent={attachmentIntent}
            onHandled={() => onAttachmentIntent(undefined)}
            onLanguageChanged={onLanguageChanged}
            onRefresh={onAttachmentRefresh}
          />

          <PaperRagPanel
            paper={paper}
            status={ragStatus}
            entries={ragStatusEntries}
            ragIndexAvailable={ragIndexAvailable}
            indexing={ragIndexing}
            busy={ragMembershipBusy || ragIndexRunning || actionState?.status === 'running'}
            mineruParsed={Boolean(paperStatus?.mineruParsed)}
            onAction={(action) => {
              if (!canProcess && ['build', 'retry', 'update', 'rebuild', 'parse-mineru'].includes(action)) {
                onAttachmentIntent({ paperId: paper.id, action: original ? 'relocate' : 'attach-original', attachmentId: original?.id });
              } else {
                onRagAction?.(paper, action);
              }
            }}
          />

          <RetainPdfTranslationPanel
            key={paper.id}
            paperId={paper.id}
            hasPdf={canProcess && Boolean(paperPdfPath(paper, storageDir))}
            translatedAttachmentId={translatedPdf?.attachment.id ?? null}
            translatedAttachmentIds={activeTranslatedAttachmentIds}
            onChanged={onRetainPdfChanged}
          />

        </div>
      </div>

      {openMenu ? <Menu x={openMenu.x} y={openMenu.y} entries={openMenu.entries} onClose={() => { setOpenMenu(null); openMenu.anchor.focus(); }} keyboardAnchor={openMenu.anchor} width={260} /> : null}
      <CitationExportModal open={citationExportOpen} papers={[paper]} onClose={() => setCitationExportOpen(false)} />
      {recognitionOpen ? <MetadataRecognitionDialog open paper={paper} pdfPath={paperPdfPath(paper, storageDir)} onClose={() => setRecognitionOpen(false)} onApply={(request) => saveRequest(request).then(() => {})} /> : null}
      <Dialog
        open={switchDialogOpen}
        onClose={() => {
          if (!saving) cancelPendingSwitch();
        }}
        dismissOnBackdrop={!saving}
        labelledBy="paper-details-switch-title"
        describedBy="paper-details-switch-description"
      >
        <div className="p-5">
          <h2 id="paper-details-switch-title" className="text-base font-semibold text-[var(--pq-text)]">
            {l('草稿尚未保存', 'Unsaved Changes')}
          </h2>
          <p id="paper-details-switch-description" className="mt-2 text-sm leading-6 text-[var(--pq-text-muted)]">
            {l('切换文献前要如何处理当前草稿？', 'What should happen to this draft before switching papers?')}
          </p>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Button disabled={saving} onClick={cancelPendingSwitch} className="disabled:opacity-60">
              {l('取消切换', 'Cancel Switch')}
            </Button>
            <Button disabled={saving} onClick={() => void saveThenSwitch()} variant="primary" className="disabled:opacity-60">
              {saving ? l('正在保存…', 'Saving…') : l('保存并切换', 'Save and Switch')}
            </Button>
            <Button disabled={saving} onClick={switchToPending} className="disabled:opacity-60">
              {l('放弃并切换', 'Discard and Switch')}
            </Button>
          </div>
        </div>
      </Dialog>
    </aside>
  );
}
