import clsx from 'clsx';
import { useEffect, useMemo, useRef, useState, type ReactNode, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import {
  Archive,
  Bookmark,
  ChevronRight,
  Database,
  FileText,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useAppLocale, useLocaleText } from '../../../i18n/uiLanguage';
import { IconButton } from '../../../ui/button';
import { Menu, type MenuEntry } from '../../../ui/menu';
import type {
  LiteratureCategory,
  SavedLibraryView,
} from '../../../types/library';
import { useWheelScrollDelegate } from '../../../hooks/useWheelScrollDelegate';
import {
  categoryIcon,
  categoryDisplayName,
  type FlatLiteratureCategory,
} from '../literatureUi';
import { createDefaultSmartViewPresets, type BuiltInSmartView } from '../savedViewUtils';

interface LiteratureCategorySidebarProps {
  categories: FlatLiteratureCategory[];
  selectedCategoryId: string | null;
  onCreateCategory: (parentCategory?: LiteratureCategory | null) => void;
  onSelectCategory: (categoryId: string) => void;
  onRenameCategory: (category: LiteratureCategory) => void;
  onDeleteCategory: (category: LiteratureCategory) => void;
  onToggleCategoryDefaultRag?: (category: LiteratureCategory) => void;
  onSetCategoryRagMembership?: (category: LiteratureCategory, enabled: boolean) => void;
  onExportCategoryCitations?: (category: LiteratureCategory) => void;
  onCategoryMove: (categoryId: string, parentId: string | null) => void;
  builtInViews?: BuiltInSmartView[];
  savedViews?: SavedLibraryView[];
  smartViewCounts?: Record<string, number>;
  activeSavedViewId?: string | null;
  onSelectSavedView?: (view: SavedLibraryView) => void;
  onCreateSavedView?: () => void;
  onRenameSavedView?: (view: SavedLibraryView) => void;
  onUpdateSavedViewRules?: (view: SavedLibraryView) => void;
  onDeleteSavedView?: (view: SavedLibraryView) => void;
  externalDragOverCategoryId?: string | null;
  onCategoryDrop: (
    event: DragEvent<HTMLElement>,
    category: LiteratureCategory,
  ) => void;
}

interface CategoryContextMenuState {
  anchor?: HTMLButtonElement;
  x: number;
  y: number;
  category: FlatLiteratureCategory | null;
}

interface SavedViewContextMenuState {
  anchor?: HTMLButtonElement;
  x: number;
  y: number;
  view: SavedLibraryView;
}

export default function LiteratureCategorySidebar({
  categories,
  selectedCategoryId,
  onCreateCategory,
  onSelectCategory,
  onRenameCategory,
  onDeleteCategory,
  onToggleCategoryDefaultRag,
  onSetCategoryRagMembership,
  onExportCategoryCitations,
  onCategoryMove,
  builtInViews,
  savedViews = [],
  smartViewCounts = {},
  activeSavedViewId = null,
  onSelectSavedView,
  onCreateSavedView,
  onRenameSavedView,
  onUpdateSavedViewRules,
  onDeleteSavedView,
  externalDragOverCategoryId = null,
  onCategoryDrop,
}: LiteratureCategorySidebarProps) {
  const l = useLocaleText();
  const locale = useAppLocale();
  const rootRef = useRef<HTMLElement | null>(null);
  const handleWheelCapture = useWheelScrollDelegate({ rootRef });
  const [contextMenu, setContextMenu] = useState<CategoryContextMenuState | null>(null);
  const [savedViewContextMenu, setSavedViewContextMenu] = useState<SavedViewContextMenuState | null>(null);
  const [smartViewsCollapsed, setSmartViewsCollapsed] = useState(false);
  const [collapsedCategoryIds, setCollapsedCategoryIds] = useState<Set<string>>(() => new Set());
  const [dragOverCategoryId, setDragOverCategoryId] = useState<string | null>(null);
  const [isDraggingCategory, setIsDraggingCategory] = useState(false);

  useEffect(() => {
    if (!isDraggingCategory) return undefined;
    const handleGlobalDragEnd = () => {
      setIsDraggingCategory(false);
      setDragOverCategoryId(null);
    };
    window.addEventListener('dragend', handleGlobalDragEnd);
    return () => window.removeEventListener('dragend', handleGlobalDragEnd);
  }, [isDraggingCategory]);

  const resolvedBuiltInViews = useMemo(
    () => (builtInViews !== undefined ? builtInViews : (onSelectSavedView ? createDefaultSmartViewPresets(l) : [])),
    [builtInViews, l, onSelectSavedView],
  );
  const totalSmartViewsCount = resolvedBuiltInViews.length + savedViews.length;
  const showSmartViewsSection = Boolean(
    onSelectSavedView || onCreateSavedView || totalSmartViewsCount > 0,
  );

  const categoryIdsWithChildren = new Set(
    categories
      .filter((category) => !category.isSystem && category.parentId)
      .map((category) => category.parentId as string),
  );
  const expandableCategoryIds = Array.from(categoryIdsWithChildren);
  const allCategoriesCollapsed =
    expandableCategoryIds.length > 0
    && expandableCategoryIds.every((id) => collapsedCategoryIds.has(id));

  const toggleAllCategories = () => {
    if (allCategoriesCollapsed) {
      setCollapsedCategoryIds(new Set());
    } else {
      setCollapsedCategoryIds(new Set(expandableCategoryIds));
    }
  };
  const visibleCategories = (() => {
    let collapsedDepth: number | null = null;

    return categories.filter((category) => {
      if (collapsedDepth !== null) {
        if (category.depth > collapsedDepth) {
          return false;
        }

        collapsedDepth = null;
      }

      if (!category.isSystem && collapsedCategoryIds.has(category.id)) {
        collapsedDepth = category.depth;
      }

      return true;
    });
  })();
  const systemCategories = visibleCategories.filter(
    (category) => category.isSystem || category.systemKey,
  );
  const userCategories = visibleCategories.filter(
    (category) => !category.isSystem && !category.systemKey,
  );
  const contextMenuCategoryHasChildren =
    contextMenu?.category ? categoryIdsWithChildren.has(contextMenu.category.id) : false;

  const toggleCategoryCollapse = (categoryId: string) => {
    setCollapsedCategoryIds((current) => {
      const next = new Set(current);

      if (next.has(categoryId)) {
        next.delete(categoryId);
      } else {
        next.add(categoryId);
      }

      return next;
    });
  };

  const expandCategory = (categoryId: string) => {
    setCollapsedCategoryIds((current) => {
      if (!current.has(categoryId)) {
        return current;
      }

      const next = new Set(current);
      next.delete(categoryId);
      return next;
    });
  };

  const openContextMenu = (
    event: MouseEvent,
    category: FlatLiteratureCategory | null,
  ) => {
    event.preventDefault();
    setSavedViewContextMenu(null);
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      category,
    });
  };

  const closeContextMenu = () => {
    setContextMenu(null);
  };

  const contextMenuEntries = (): MenuEntry[] => {
    if (!contextMenu) {
      return [];
    }

    const category = contextMenu.category;

    if (!category || category.isSystem) {
      const entries: MenuEntry[] = [
        {
          id: 'new-root-category',
          label: l('新建顶层分类', 'New Root Category'),
          icon: <FolderPlus className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
          onSelect: () => onCreateCategory(null),
        },
      ];
      if (category && onExportCategoryCitations) {
        entries.push({
          id: 'export-category-citations',
          label: l('导出分类引文 / 同步 .bib…', 'Export Category Citations / Sync .bib…'),
          disabled: category.paperCount === 0,
          icon: <FileText className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
          onSelect: () => onExportCategoryCitations(category),
        });
      }
      return entries;
    }

    const collapsed = collapsedCategoryIds.has(category.id);
    const entries: MenuEntry[] = [
      {
        id: 'new-subcategory',
        label: l('新建子分类', 'New Subcategory'),
        icon: <FolderPlus className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
        onSelect: () => {
          expandCategory(category.id);
          onCreateCategory(category);
        },
      },
    ];

    if (contextMenuCategoryHasChildren) {
      entries.push({
        id: 'toggle-collapse',
        label: collapsed
          ? l('展开分类', 'Expand Category')
          : l('折叠分类', 'Collapse Category'),
        icon: (
          <ChevronRight
            className={clsx('h-4 w-4 transition-transform', !collapsed && 'rotate-90')}
            strokeWidth={1.9}
          />
        ),
        onSelect: () => toggleCategoryCollapse(category.id),
      });
    }

    entries.push(
      {
        id: 'rename-category',
        label: l('重命名分类', 'Rename Category'),
        icon: <Pencil className="h-4 w-4" strokeWidth={1.9} />,
        onSelect: () => onRenameCategory(category),
      },
    );

    if (onExportCategoryCitations) {
      entries.push({
        id: 'export-category-citations',
        label: l('导出分类引文 / 同步 .bib…', 'Export Category Citations / Sync .bib…'),
        disabled: category.paperCount === 0,
        icon: <FileText className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
        onSelect: () => onExportCategoryCitations(category),
      });
    }

    if (onToggleCategoryDefaultRag || onSetCategoryRagMembership) {
      entries.push({ type: 'separator', id: 'category-rag-separator' });
    }

    if (onToggleCategoryDefaultRag) {
      const archiveOnly = category.defaultRagEnabled === false;
      entries.push({
        id: 'toggle-category-default-rag',
        label: archiveOnly
          ? l('新导入文献默认加入本地知识库', 'Include new imports in the local KB by default')
          : l('新导入文献默认不入知识库', 'Exclude new imports from the local KB by default'),
        icon: archiveOnly
          ? <Database className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />
          : <Archive className="h-4 w-4 text-[var(--pq-text-muted)]" strokeWidth={1.9} />,
        onSelect: () => onToggleCategoryDefaultRag(category),
      });
    }

    if (onSetCategoryRagMembership) {
      entries.push(
        {
          id: 'exclude-category-rag',
          label: l('将该分类文献移出本地知识库', 'Remove category papers from the local KB'),
          disabled: category.paperCount === 0,
          icon: <Archive className="h-4 w-4 text-[var(--pq-text-muted)]" strokeWidth={1.9} />,
          onSelect: () => onSetCategoryRagMembership(category, false),
        },
        {
          id: 'include-category-rag',
          label: l('将该分类文献加入本地知识库', 'Add category papers to the local KB'),
          disabled: category.paperCount === 0,
          icon: <Database className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
          onSelect: () => onSetCategoryRagMembership(category, true),
        },
      );
    }

    entries.push(
      { type: 'separator', id: 'delete-category-separator' },
      {
        id: 'delete-category',
        label: l('删除分类', 'Delete Category'),
        tone: 'danger',
        icon: <Trash2 className="h-4 w-4" strokeWidth={1.9} />,
        onSelect: () => onDeleteCategory(category),
      },
    );

    return entries;
  };

  const handleCategoryDragStart = (
    event: DragEvent<HTMLElement>,
    category: LiteratureCategory,
  ) => {
    if (category.isSystem) {
      event.preventDefault();
      return;
    }

    event.dataTransfer.setData('application/x-paperquay-category-id', category.id);
    event.dataTransfer.effectAllowed = 'move';
    setIsDraggingCategory(true);
  };

  const handleCategoryDragEnd = () => {
    setIsDraggingCategory(false);
    setDragOverCategoryId(null);
  };

  const handleCategoryRowDrop = (
    event: DragEvent<HTMLElement>,
    category: LiteratureCategory,
  ) => {
    event.preventDefault();
    setDragOverCategoryId(null);
    setIsDraggingCategory(false);

    const draggedCategoryId = event.dataTransfer.getData('application/x-paperquay-category-id');

    if (draggedCategoryId) {
      if (!category.isSystem && draggedCategoryId !== category.id) {
        onCategoryMove(draggedCategoryId, category.id);
      }
      return;
    }

    onCategoryDrop(event, category);
  };

  const handleCategoryKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    category: FlatLiteratureCategory,
    hasChildren: boolean,
    collapsed: boolean,
  ) => {
    const focusSibling = (delta: number) => {
      const buttons = Array.from(
        rootRef.current?.querySelectorAll<HTMLButtonElement>('[data-category-select-button]') ?? [],
      );
      const currentIndex = buttons.indexOf(event.currentTarget);
      if (currentIndex < 0) return;
      const next = buttons[currentIndex + delta];
      if (next) {
        event.preventDefault();
        next.focus();
      }
    };

    if (event.key === 'ArrowDown') {
      focusSibling(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      focusSibling(-1);
      return;
    }
    if (event.key === 'Home') {
      const first = rootRef.current?.querySelector<HTMLButtonElement>('[data-category-select-button]');
      if (first) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.key === 'End') {
      const buttons = rootRef.current?.querySelectorAll<HTMLButtonElement>('[data-category-select-button]');
      const last = buttons?.[buttons.length - 1];
      if (last) {
        event.preventDefault();
        last.focus();
      }
      return;
    }
    if (event.key === 'ArrowRight' && hasChildren && !category.isSystem && collapsed) {
      event.preventDefault();
      toggleCategoryCollapse(category.id);
      return;
    }
    if (event.key === 'ArrowLeft') {
      if (hasChildren && !category.isSystem && !collapsed) {
        event.preventDefault();
        toggleCategoryCollapse(category.id);
        return;
      }
      if (category.parentId) {
        const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(category.parentId)
          : category.parentId.replace(/["\\]/g, '\\$&');
        const parentButton = rootRef.current?.querySelector<HTMLButtonElement>(
          `[data-category-select-button="${escapedId}"]`,
        );
        if (parentButton) {
          event.preventDefault();
          parentButton.focus();
        }
      }
    }
  };

  const handleRootDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOverCategoryId(null);
    setIsDraggingCategory(false);

    const draggedCategoryId = event.dataTransfer.getData('application/x-paperquay-category-id');

    if (draggedCategoryId) {
      onCategoryMove(draggedCategoryId, null);
    }
  };

  const hasDragType = (event: DragEvent, type: string) =>
    Array.from(event.dataTransfer.types).includes(type);

  const actionButton = (
    label: string, expanded: boolean, open: (anchor: HTMLButtonElement) => void,
  ) => (
    <IconButton size="sm" title={label} aria-label={label} aria-haspopup="menu" aria-expanded={expanded}
      className="[@media(hover:hover)]:opacity-0 group-hover:!opacity-100 group-focus-within:!opacity-100 aria-expanded:!opacity-100"
      onClick={(event) => open(event.currentTarget)}>
      <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
    </IconButton>
  );

  const renderCategoryRow = (category: FlatLiteratureCategory) => {
    const hasChildren = categoryIdsWithChildren.has(category.id);
    const collapsed = hasChildren && collapsedCategoryIds.has(category.id);
    const canDropOnCategory = !category.isSystem;
    const dragOver = dragOverCategoryId === category.id || externalDragOverCategoryId === category.id;
    const selected = !activeSavedViewId && selectedCategoryId === category.id;
    const displayName = categoryDisplayName(category, locale);

    return (
      <div
        data-paperquay-category-drop-id={!category.isSystem ? category.id : undefined}
        data-category-drop-name={!category.isSystem ? displayName : undefined}
        draggable={!category.isSystem}
        onDragStart={(event) => handleCategoryDragStart(event, category)}
        onDragEnd={handleCategoryDragEnd}
        onContextMenu={(event) => openContextMenu(event, category)}
        onDragOver={(event) => {
          if (
            canDropOnCategory &&
            (hasDragType(event, 'application/x-paperquay-category-id') ||
              hasDragType(event, 'application/x-paperquay-paper-id') ||
              hasDragType(event, 'text/plain'))
          ) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setDragOverCategoryId(category.id);
          }
        }}
        onDragLeave={(event) => {
          const nextTarget = event.relatedTarget;

          if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
            setDragOverCategoryId((current) => (current === category.id ? null : current));
          }
        }}
        onDrop={(event) => handleCategoryRowDrop(event, category)}
        className={clsx(
          'group flex min-w-0 items-center gap-1 rounded-xl pr-2.5 text-[13px] transition',
          dragOver
            ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)] ring-1 ring-[var(--pq-accent-ring)]'
            : selected
              ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)] shadow-[0_8px_20px_var(--pq-accent-shadow)] ring-1 ring-[var(--pq-accent-ring)]'
              : category.isSystem
                ? 'text-[var(--pq-text)] hover:bg-[var(--pq-hover)]'
                : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
        )}
        style={{ paddingLeft: `${8 + Math.min(category.depth, 3) * 8}px` }}
      >
        {hasChildren && !category.isSystem ? (
          <button
            type="button"
            data-category-collapse-button={category.id}
            onClick={(event) => {
              event.stopPropagation();
              toggleCategoryCollapse(category.id);
            }}
            aria-label={
              collapsed
                ? l(`展开分类「${displayName}」`, `Expand category "${displayName}"`)
                : l(`折叠分类「${displayName}」`, `Collapse category "${displayName}"`)
            }
            aria-expanded={!collapsed}
            title={collapsed ? l('展开分类', 'Expand category') : l('折叠分类', 'Collapse category')}
            className={clsx(
              'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg transition hover:bg-[var(--pq-hover)]',
              selected ? 'text-[var(--pq-accent)]' : 'text-[var(--pq-text-faint)]',
            )}
          >
            <ChevronRight
              aria-hidden="true"
              className={clsx('h-3.5 w-3.5 transition-transform', !collapsed && 'rotate-90')}
              strokeWidth={2}
            />
          </button>
        ) : (
          <span aria-hidden="true" className="h-6 w-6 shrink-0" />
        )}
        <button
          type="button"
          data-category-select-button={category.id}
          aria-current={selected ? 'page' : undefined}
          title={displayName}
          onClick={() => onSelectCategory(category.id)}
          onDoubleClick={() => {
            if (hasChildren && !category.isSystem) {
              toggleCategoryCollapse(category.id);
            }
          }}
          onKeyDown={(event) => handleCategoryKeyDown(event, category, hasChildren, collapsed)}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 py-2 text-left"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="shrink-0">{categoryIcon(category)}</span>
            <span className="truncate">{displayName}</span>
            {!category.isSystem && category.defaultRagEnabled === false ? (
              <span
                title={l('新导入该分类的文献默认不加入本地知识库', 'New papers imported here are excluded from the local KB by default')}
                className="shrink-0 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)]"
              >
                {l('默认不入知识库', 'Local KB off by default')}
              </span>
            ) : null}
          </span>
          <span
            className={clsx(
              'ml-2 shrink-0 rounded-full px-2 py-0.5 text-[11px]',
              selected
                ? 'bg-[var(--pq-surface-1)] text-[var(--pq-accent)]'
                : 'bg-[var(--pq-surface-2)] text-[var(--pq-text-faint)]',
            )}
          >
            {category.paperCount}
          </span>
        </button>
        {actionButton(l(`分类操作：${displayName}`, `Actions for category ${displayName}`),
          contextMenu?.category?.id === category.id, (anchor) => {
            const { left: x, bottom: y } = anchor.getBoundingClientRect();
            setSavedViewContextMenu(null);
            setContextMenu({ x, y, category, anchor });
          })}
      </div>
    );
  };

  const categoryItems = (rows: FlatLiteratureCategory[]) => {
    const ids = new Set(rows.map(row => row.id));
    const children = new Map<string | null, FlatLiteratureCategory[]>();
    for (const row of rows) {
      const parent = row.parentId && ids.has(row.parentId) ? row.parentId : null;
      const siblings = children.get(parent);
      if (siblings) siblings.push(row);
      else children.set(parent, [row]);
    }
    const items = (parent: string | null): ReactNode =>
      children.get(parent)?.map(row => (
        <li key={row.id}>
          {renderCategoryRow(row)}
          {children.has(row.id) && <ul className="mt-1 list-none space-y-1 p-0">{items(row.id)}</ul>}
        </li>
      ));
    return items(null);
  };

  return (
    <aside
      ref={rootRef}
      onWheelCapture={handleWheelCapture}
      className="pq-library-pane flex h-full min-h-0 flex-col overflow-hidden border-r"
    >
      <div className="pq-toolbar px-3.5 py-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)]">
              PaperQuay
            </div>
            <div className="mt-0.5 text-base font-semibold tracking-tight text-[var(--pq-text)]">
              {l('本地文库', 'Local Library')}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onCreateCategory(null)}
            className="pq-icon-button h-8 w-8 border border-[var(--pq-border)] bg-[var(--pq-surface-1)]"
            title={l('新建分类', 'New Category')}
            aria-label={l('新建分类', 'New Category')}
          >
            <FolderPlus className="h-4 w-4" strokeWidth={1.9} />
          </button>
        </div>
      </div>

      <div
        data-wheel-scroll-target
        className="h-0 min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 py-2.5"
      >
        <ul
          aria-label={systemCategories.length > 0 ? l('系统分类', 'System categories') : undefined}
          data-system-categories-tree
          className="mb-3 space-y-1"
        >
          {categoryItems(systemCategories)}
        </ul>

        {showSmartViewsSection ? (
          <section
            data-smart-views-section
            aria-label={l('智能视图', 'Smart Views')}
            className="mb-3 border-y border-[var(--pq-border-subtle)] py-2.5"
          >
            <div className="mb-1.5 flex items-center justify-between px-1">
              <button
                type="button"
                data-smart-views-toggle
                onClick={() => setSmartViewsCollapsed((current) => !current)}
                aria-expanded={!smartViewsCollapsed}
                className="flex min-w-0 items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]"
              >
                <ChevronRight
                  aria-hidden="true"
                  className={clsx('h-3.5 w-3.5 transition-transform', !smartViewsCollapsed && 'rotate-90')}
                  strokeWidth={2}
                />
                <span>{l('智能视图', 'Smart Views')}</span>
                <span className="ml-1 text-[11px] font-normal text-[var(--pq-text-faint)]">
                  ({totalSmartViewsCount})
                </span>
              </button>
              {onCreateSavedView ? (
                <button
                  type="button"
                  onClick={onCreateSavedView}
                  title={l('保存当前筛选为智能视图', 'Save current filters as Smart View')}
                  aria-label={l('保存当前筛选为智能视图', 'Save current filters as Smart View')}
                  className="pq-icon-button h-6 w-6"
                >
                  <Plus aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2} />
                </button>
              ) : null}
            </div>
            {!smartViewsCollapsed ? (
              <div className="space-y-1">
                {resolvedBuiltInViews.map((view) => {
                  const active = activeSavedViewId === view.id;
                  const count = smartViewCounts[view.id];
                  return (
                    <button
                      key={view.id}
                      type="button"
                      data-smart-view-item={view.id}
                      data-smart-view-preset={view.presetKey}
                      aria-current={active ? 'page' : undefined}
                      onClick={() => onSelectSavedView?.(view)}
                      className={clsx(
                        'flex w-full min-w-0 items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition',
                        active
                          ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)] ring-1 ring-[var(--pq-accent-ring)]'
                          : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Sparkles aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                        <span className="truncate">{view.name}</span>
                      </span>
                      {typeof count === 'number' ? (
                        <span
                          data-smart-view-count={view.id}
                          className={clsx(
                            'shrink-0 rounded-full px-2 py-0.5 text-[11px] tabular-nums',
                            active
                              ? 'bg-[var(--pq-surface-1)] text-[var(--pq-accent)]'
                              : 'bg-[var(--pq-surface-2)] text-[var(--pq-text-faint)]',
                          )}
                        >
                          {count}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
                {savedViews.map((view) => {
                  const active = activeSavedViewId === view.id;
                  const count = smartViewCounts[view.id];
                  return (
                    <div key={view.id} className="group flex min-w-0 items-center gap-1">
                      <button
                        type="button"
                        data-smart-view-item={view.id}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => onSelectSavedView?.(view)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          setContextMenu(null);
                          setSavedViewContextMenu({ x: event.clientX, y: event.clientY, view });
                        }}
                        className={clsx(
                          'flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition',
                          active
                            ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)] ring-1 ring-[var(--pq-accent-ring)]'
                            : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Bookmark aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                          <span className="truncate">{view.name}</span>
                        </span>
                        {typeof count === 'number' ? (
                          <span
                            data-smart-view-count={view.id}
                            className={clsx(
                              'shrink-0 rounded-full px-2 py-0.5 text-[11px] tabular-nums',
                              active
                                ? 'bg-[var(--pq-surface-1)] text-[var(--pq-accent)]'
                                : 'bg-[var(--pq-surface-2)] text-[var(--pq-text-faint)]',
                            )}
                          >
                            {count}
                          </span>
                        ) : null}
                      </button>
                      {(onRenameSavedView || onUpdateSavedViewRules || onDeleteSavedView) &&
                        actionButton(l(`视图操作：${view.name}`, `Actions for smart view ${view.name}`),
                          savedViewContextMenu?.view.id === view.id, (anchor) => {
                            const { left: x, bottom: y } = anchor.getBoundingClientRect();
                            setContextMenu(null);
                            setSavedViewContextMenu({ x, y, view, anchor });
                          })}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </section>
        ) : null}

        <div
          onContextMenu={(event) => openContextMenu(event, null)}
          className="mb-1.5 flex items-center justify-between px-1"
        >
          <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--pq-text-muted)]">
            {l('自定义分类', 'Categories')}
          </span>
          {expandableCategoryIds.length > 0 ? (
            <button
              type="button"
              data-category-toggle-all={allCategoriesCollapsed ? 'expand' : 'collapse'}
              onClick={toggleAllCategories}
              title={allCategoriesCollapsed ? l('展开全部分类', 'Expand all categories') : l('折叠全部分类', 'Collapse all categories')}
              className="rounded-[var(--pq-radius-sm)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
            >
              {allCategoriesCollapsed ? l('全部展开', 'Expand all') : l('全部折叠', 'Collapse all')}
            </button>
          ) : null}
        </div>

        {isDraggingCategory ? (
          <div
            data-category-root-drop-hint
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes('application/x-paperquay-category-id')) {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              }
            }}
            onDrop={handleRootDrop}
            onContextMenu={(event) => openContextMenu(event, null)}
            className="mb-2 rounded-xl border border-dashed border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2.5 py-2 text-xs text-[var(--pq-accent)] transition"
          >
            {l('拖动分类到这里可移到顶层', 'Drop a category here to move it to the root level')}
          </div>
        ) : null}

        <ul
          aria-label={userCategories.length > 0 ? l('自定义分类', 'User categories') : undefined}
          data-user-categories-tree
          className="space-y-1"
        >
          {categoryItems(userCategories)}
        </ul>
      </div>

      {contextMenu ? (
        <Menu
          keyboardAnchor={contextMenu.anchor}
          x={contextMenu.x}
          y={contextMenu.y}
          entries={contextMenuEntries()}
          onClose={closeContextMenu}
        />
      ) : null}

      {savedViewContextMenu ? (
        <Menu
          keyboardAnchor={savedViewContextMenu.anchor}
          x={savedViewContextMenu.x}
          y={savedViewContextMenu.y}
          entries={[
            ...(onUpdateSavedViewRules ? [{
              id: 'update-saved-view-rules',
              label: l('用当前筛选覆盖视图规则', 'Update View with Current Filters'),
              icon: <RefreshCw className="h-4 w-4" strokeWidth={1.9} />,
              onSelect: () => onUpdateSavedViewRules(savedViewContextMenu.view),
            }] : []),
            ...(onRenameSavedView ? [{
              id: 'rename-saved-view',
              label: l('重命名视图', 'Rename View'),
              icon: <Pencil className="h-4 w-4" strokeWidth={1.9} />,
              onSelect: () => onRenameSavedView(savedViewContextMenu.view),
            }] : []),
            ...(onDeleteSavedView ? [
              { type: 'separator' as const, id: 'delete-saved-view-sep' },
              {
                id: 'delete-saved-view',
                label: l('删除视图', 'Delete View'),
                tone: 'danger' as const,
                icon: <Trash2 className="h-4 w-4" strokeWidth={1.9} />,
                onSelect: () => onDeleteSavedView(savedViewContextMenu.view),
              },
            ] : []),
          ]}
          onClose={() => setSavedViewContextMenu(null)}
        />
      ) : null}
    </aside>
  );
}

