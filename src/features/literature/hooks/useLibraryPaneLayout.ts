import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react';
import {
  CATEGORY_SIDEBAR_WIDTH_STORAGE_KEY,
  DETAILS_PANEL_WIDTH_STORAGE_KEY,
  clampCategorySidebarWidth,
  clampDetailsPanelWidth,
  loadCategorySidebarWidth,
  loadDetailsPanelWidth,
  resolveLibraryResponsiveLayout,
  type LibraryResponsiveLayout,
} from '../literatureLibraryUtils';
import type { PaperSelection } from '../paperSelection';
import { confirmAction } from '../../../ui/confirmHost';
import { usePaneResizeSession } from '../../../ui/paneResizeSession';
import { useDetailsDrawerFocus } from './useDetailsDrawerFocus';

type LocaleText = (zh: string, en: string) => string;

export interface PaperRowSelectModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  checkbox?: boolean;
}

export interface UseLibraryPaneLayoutOptions {
  l: LocaleText;
  selectedPaperId: string | null;
  papersTotal: number;
  selectAllState: 'none' | 'partial' | 'all';
  paperSelectionRef: MutableRefObject<PaperSelection>;
  handleSelectPaperWithModifiers: (paperId: string, modifiers?: PaperRowSelectModifiers) => void;
  handleToggleSelectAll: () => Promise<void>;
}

export interface LibraryPaneLayoutState {
  libraryRootRef: MutableRefObject<HTMLDivElement | null>;
  detailsDrawerRef: MutableRefObject<HTMLDivElement | null>;
  responsiveLayout: LibraryResponsiveLayout;
  detailsDrawerOpen: boolean;
  setDetailsDrawerOpen: Dispatch<SetStateAction<boolean>>;
  handleDetailsDirtyChange: (dirty: boolean) => void;
  handleRequestDetailsDrawerOpenChange: (nextOpen: boolean) => void;
  handleSelectPaperRow: (paperId: string, modifiers?: PaperRowSelectModifiers) => void;
  handleGuardedToggleSelectAll: () => Promise<void>;
  commitCategorySidebarWidth: (width: number) => void;
  commitDetailsPanelWidth: (width: number) => void;
  handleStartCategorySidebarResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handleStartDetailsPanelResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

/**
 * 文献库响应式分栏、详情抽屉焦点管理、脏稿离开确认与拖拽改宽持久化。
 */
export function useLibraryPaneLayout({
  l,
  selectedPaperId,
  papersTotal,
  selectAllState,
  paperSelectionRef,
  handleSelectPaperWithModifiers,
  handleToggleSelectAll,
}: UseLibraryPaneLayoutOptions): LibraryPaneLayoutState {
  const [categorySidebarWidth, setCategorySidebarWidth] = useState(loadCategorySidebarWidth);
  const [detailsPanelWidth, setDetailsPanelWidth] = useState(loadDetailsPanelWidth);
  const [containerWidth, setContainerWidth] = useState(0);
  const [detailsDrawerOpen, setDetailsDrawerOpen] = useState(false);

  const libraryRootRef = useRef<HTMLDivElement | null>(null);
  const detailsDrawerRef = useRef<HTMLDivElement | null>(null);
  const prevDetailsAsDrawerRef = useRef(false);
  const detailsDirtyRef = useRef(false);
  const dirtyConfirmInFlightRef = useRef(false);

  const handleDetailsDirtyChange = useCallback((dirty: boolean) => {
    detailsDirtyRef.current = dirty;
  }, []);

  const paneResizeSession = usePaneResizeSession();

  useEffect(() => {
    const element = libraryRootRef.current;
    if (!element) return undefined;
    const measure = () => {
      const width = Math.round(element.getBoundingClientRect().width || element.clientWidth || 0);
      setContainerWidth((current) => (current === width ? current : width));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect?.width;
      const width = Math.round(
        typeof entryWidth === 'number' && entryWidth > 0
          ? entryWidth
          : element.getBoundingClientRect().width || element.clientWidth || 0,
      );
      setContainerWidth((current) => (current === width ? current : width));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const responsiveLayout = useMemo(
    () => resolveLibraryResponsiveLayout(containerWidth, categorySidebarWidth, detailsPanelWidth),
    [categorySidebarWidth, containerWidth, detailsPanelWidth],
  );

  const confirmDiscardDetailsDraft = useCallback(async (): Promise<boolean> => {
    if (!detailsDirtyRef.current) return true;
    if (dirtyConfirmInFlightRef.current) return false;
    dirtyConfirmInFlightRef.current = true;
    try {
      const confirmed = await confirmAction({
        title: l('放弃未保存的编辑？', 'Discard unsaved changes?'),
        description: l(
          '当前文献详情有尚未保存的修改，继续操作将丢失这些更改。',
          'The paper details panel has unsaved edits. Continuing will discard those changes.',
        ),
        confirmLabel: l('放弃修改', 'Discard changes'),
        cancelLabel: l('继续编辑', 'Keep editing'),
        danger: true,
      });
      if (confirmed) {
        detailsDirtyRef.current = false;
      }
      return confirmed;
    } finally {
      dirtyConfirmInFlightRef.current = false;
    }
  }, [l]);

  const handleRequestDetailsDrawerOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      setDetailsDrawerOpen(true);
      return;
    }
    if (!detailsDirtyRef.current) {
      setDetailsDrawerOpen(false);
      return;
    }
    void confirmDiscardDetailsDraft().then((confirmed) => {
      if (confirmed) {
        setDetailsDrawerOpen(false);
      }
    });
  }, [confirmDiscardDetailsDraft]);

  useEffect(() => {
    if (responsiveLayout.detailsAsDrawer !== prevDetailsAsDrawerRef.current) {
      prevDetailsAsDrawerRef.current = responsiveLayout.detailsAsDrawer;
      setDetailsDrawerOpen(responsiveLayout.detailsAsDrawer && detailsDirtyRef.current);
    }
  }, [responsiveLayout.detailsAsDrawer]);

  useDetailsDrawerFocus(
    responsiveLayout.detailsAsDrawer && detailsDrawerOpen,
    handleRequestDetailsDrawerOpenChange,
    libraryRootRef,
    detailsDrawerRef,
  );

  const handleSelectPaperRow = useCallback((
    paperId: string,
    modifiers?: PaperRowSelectModifiers,
  ) => {
    const isMultiSelectGesture = Boolean(
      modifiers?.ctrlKey || modifiers?.metaKey || modifiers?.shiftKey || modifiers?.checkbox,
    );
    if (detailsDirtyRef.current && isMultiSelectGesture) {
      const currentIds = paperSelectionRef.current.ids;
      const alreadySelected = currentIds.includes(paperId);
      const wouldReachMulti = modifiers?.shiftKey
        ? true
        : !alreadySelected && (
          currentIds.length >= 1
          || (Boolean(selectedPaperId) && selectedPaperId !== paperId)
        );
      if (wouldReachMulti) {
        void confirmDiscardDetailsDraft().then((confirmed) => {
          if (confirmed) {
            handleSelectPaperWithModifiers(paperId, modifiers);
          }
        });
        return;
      }
    }
    handleSelectPaperWithModifiers(paperId, modifiers);
  }, [confirmDiscardDetailsDraft, handleSelectPaperWithModifiers, paperSelectionRef, selectedPaperId]);

  const handleGuardedToggleSelectAll = useCallback(async () => {
    if (detailsDirtyRef.current && selectAllState !== 'all' && papersTotal >= 2) {
      const confirmed = await confirmDiscardDetailsDraft();
      if (!confirmed) return;
    }
    await handleToggleSelectAll();
  }, [confirmDiscardDetailsDraft, handleToggleSelectAll, papersTotal, selectAllState]);

  const persistCategorySidebarWidth = useCallback((width: number) => {
    try {
      localStorage.setItem(CATEGORY_SIDEBAR_WIDTH_STORAGE_KEY, String(width));
    } catch {
    }
  }, []);

  const persistDetailsPanelWidth = useCallback((width: number) => {
    try {
      localStorage.setItem(DETAILS_PANEL_WIDTH_STORAGE_KEY, String(width));
    } catch {
    }
  }, []);

  const commitCategorySidebarWidth = useCallback((width: number) => {
    const nextWidth = clampCategorySidebarWidth(width);
    const root = libraryRootRef.current;
    root?.style.setProperty('--library-category-width', `${nextWidth}px`);
    root?.style.removeProperty('--library-category-live');
    root?.querySelector<HTMLElement>('[data-library-resize-handle="category"]')
      ?.style.removeProperty('--library-category-live');
    root?.removeAttribute('data-pane-resizing-axis');
    persistCategorySidebarWidth(nextWidth);
    setCategorySidebarWidth(nextWidth);
  }, [persistCategorySidebarWidth]);

  const commitDetailsPanelWidth = useCallback((width: number) => {
    const nextWidth = clampDetailsPanelWidth(width);
    const root = libraryRootRef.current;
    root?.style.setProperty('--library-details-width', `${nextWidth}px`);
    root?.style.removeProperty('--library-details-live');
    root?.querySelector<HTMLElement>('[data-library-resize-handle="details"]')
      ?.style.removeProperty('--library-details-live');
    root?.removeAttribute('data-pane-resizing-axis');
    persistDetailsPanelWidth(nextWidth);
    setDetailsPanelWidth(nextWidth);
  }, [persistDetailsPanelWidth]);

  const handleStartCategorySidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const root = libraryRootRef.current;
    if (!root) return;
    const startClientX = event.clientX;
    const startWidth = responsiveLayout.categoryWidth;
    const maxWidth = responsiveLayout.maxCategoryWidth;
    const isDrawerMode = responsiveLayout.detailsAsDrawer;
    const categoryHandle = root.querySelector<HTMLElement>(
      '[data-library-resize-handle="category"]',
    );
    paneResizeSession.begin<number>(event, {
      kind: isDrawerMode ? 'legacy' : 'library',
      root: isDrawerMode ? null : root,
      initial: startWidth,
      cursor: 'col-resize',
      onStart: () => {
        root.setAttribute('data-pane-resizing-axis', 'category');
        if (isDrawerMode) {
          root.style.setProperty('--library-category-width', `${startWidth}px`);
        } else {
          root.style.setProperty('--library-category-live', `${startWidth}px`);
          categoryHandle?.style.setProperty('--library-category-live', `${startWidth}px`);
        }
      },
      resolve: (moveEvent) => startWidth + moveEvent.clientX - startClientX,
      clamp: (width) => Math.min(clampCategorySidebarWidth(width), maxWidth),
      preview: (width) => {
        if (isDrawerMode) {
          root.style.setProperty('--library-category-width', `${width}px`);
        } else {
          root.style.setProperty('--library-category-live', `${width}px`);
          categoryHandle?.style.setProperty('--library-category-live', `${width}px`);
        }
      },
      commit: commitCategorySidebarWidth,
      cancel: () => {
        if (isDrawerMode) {
          root.style.setProperty('--library-category-width', `${startWidth}px`);
        } else {
          root.style.removeProperty('--library-category-live');
          categoryHandle?.style.removeProperty('--library-category-live');
        }
        root.removeAttribute('data-pane-resizing-axis');
      },
    });
  }, [
    commitCategorySidebarWidth,
    paneResizeSession,
    responsiveLayout.categoryWidth,
    responsiveLayout.detailsAsDrawer,
    responsiveLayout.maxCategoryWidth,
  ]);

  const handleStartDetailsPanelResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const root = libraryRootRef.current;
    if (!root || responsiveLayout.detailsAsDrawer) return;
    const startClientX = event.clientX;
    const startWidth = responsiveLayout.detailsWidth;
    const maxWidth = responsiveLayout.maxDetailsWidth;
    const detailsHandle = root.querySelector<HTMLElement>(
      '[data-library-resize-handle="details"]',
    );
    paneResizeSession.begin<number>(event, {
      kind: 'library',
      root,
      initial: startWidth,
      cursor: 'col-resize',
      onStart: () => {
        root.setAttribute('data-pane-resizing-axis', 'details');
        root.style.setProperty('--library-details-live', `${startWidth}px`);
        detailsHandle?.style.setProperty('--library-details-live', `${startWidth}px`);
      },
      resolve: (moveEvent) => startWidth + startClientX - moveEvent.clientX,
      clamp: (width) => Math.min(clampDetailsPanelWidth(width), maxWidth),
      preview: (width) => {
        root.style.setProperty('--library-details-live', `${width}px`);
        detailsHandle?.style.setProperty('--library-details-live', `${width}px`);
      },
      commit: commitDetailsPanelWidth,
      cancel: () => {
        root.style.removeProperty('--library-details-live');
        detailsHandle?.style.removeProperty('--library-details-live');
        root.removeAttribute('data-pane-resizing-axis');
      },
    });
  }, [
    commitDetailsPanelWidth,
    paneResizeSession,
    responsiveLayout.detailsAsDrawer,
    responsiveLayout.detailsWidth,
    responsiveLayout.maxDetailsWidth,
  ]);

  return {
    libraryRootRef,
    detailsDrawerRef,
    responsiveLayout,
    detailsDrawerOpen,
    setDetailsDrawerOpen,
    handleDetailsDirtyChange,
    handleRequestDetailsDrawerOpenChange,
    handleSelectPaperRow,
    handleGuardedToggleSelectAll,
    commitCategorySidebarWidth,
    commitDetailsPanelWidth,
    handleStartCategorySidebarResize,
    handleStartDetailsPanelResize,
  };
}
