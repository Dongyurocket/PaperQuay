import clsx from 'clsx';
import { useRef, useState, type DragEvent, type MouseEvent } from 'react';
import {
  Archive,
  Bookmark,
  ChevronRight,
  Database,
  FolderPlus,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useAppLocale, useLocaleText } from '../../../i18n/uiLanguage';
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

interface LiteratureCategorySidebarProps {
  categories: FlatLiteratureCategory[];
  selectedCategoryId: string | null;
  onCreateCategory: (parentCategory?: LiteratureCategory | null) => void;
  onSelectCategory: (categoryId: string) => void;
  onRenameCategory: (category: LiteratureCategory) => void;
  onDeleteCategory: (category: LiteratureCategory) => void;
  onToggleCategoryDefaultRag?: (category: LiteratureCategory) => void;
  onSetCategoryRagMembership?: (category: LiteratureCategory, enabled: boolean) => void;
  onCategoryMove: (categoryId: string, parentId: string | null) => void;
  savedViews?: SavedLibraryView[];
  activeSavedViewId?: string | null;
  onSelectSavedView?: (view: SavedLibraryView) => void;
  onCreateSavedView?: () => void;
  onRenameSavedView?: (view: SavedLibraryView) => void;
  onUpdateSavedViewRules?: (view: SavedLibraryView) => void;
  onDeleteSavedView?: (view: SavedLibraryView) => void;
  externalDragOverCategoryId?: string | null;
  onCategoryDrop: (
    event: DragEvent<HTMLButtonElement>,
    category: LiteratureCategory,
  ) => void;
}

interface CategoryContextMenuState {
  x: number;
  y: number;
  category: FlatLiteratureCategory | null;
}

interface SavedViewContextMenuState {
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
  onCategoryMove,
  savedViews = [],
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
  const categoryIdsWithChildren = new Set(
    categories
      .filter((category) => category.parentId)
      .map((category) => category.parentId as string),
  );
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
      return [
        {
          id: 'new-root-category',
          label: l('新建顶层分类', 'New Root Category'),
          icon: <FolderPlus className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
          onSelect: () => onCreateCategory(null),
        },
      ];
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

    if (onToggleCategoryDefaultRag || onSetCategoryRagMembership) {
      entries.push({ type: 'separator', id: 'category-rag-separator' });
    }

    if (onToggleCategoryDefaultRag) {
      const archiveOnly = category.defaultRagEnabled === false;
      entries.push({
        id: 'toggle-category-default-rag',
        label: archiveOnly
          ? l('新导入默认加入知识库', 'Default New Imports to KB')
          : l('设为仅存档（新导入不入知识库）', 'Archive Only (Skip RAG on Import)'),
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
          label: l('将该分类文献移出知识库', 'Exclude Category Papers from KB'),
          disabled: category.paperCount === 0,
          icon: <Archive className="h-4 w-4 text-[var(--pq-text-muted)]" strokeWidth={1.9} />,
          onSelect: () => onSetCategoryRagMembership(category, false),
        },
        {
          id: 'include-category-rag',
          label: l('将该分类文献加入知识库', 'Include Category Papers in KB'),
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
    event: DragEvent<HTMLButtonElement>,
    category: LiteratureCategory,
  ) => {
    if (category.isSystem) {
      event.preventDefault();
      return;
    }

    event.dataTransfer.setData('application/x-paperquay-category-id', category.id);
    event.dataTransfer.effectAllowed = 'move';
  };

  const handleCategoryRowDrop = (
    event: DragEvent<HTMLButtonElement>,
    category: LiteratureCategory,
  ) => {
    event.preventDefault();
    setDragOverCategoryId(null);

    const draggedCategoryId = event.dataTransfer.getData('application/x-paperquay-category-id');

    if (draggedCategoryId) {
      if (!category.isSystem && draggedCategoryId !== category.id) {
        onCategoryMove(draggedCategoryId, category.id);
      }
      return;
    }

    onCategoryDrop(event, category);
  };

  const handleRootDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOverCategoryId(null);

    const draggedCategoryId = event.dataTransfer.getData('application/x-paperquay-category-id');

    if (draggedCategoryId) {
      onCategoryMove(draggedCategoryId, null);
    }
  };

  const hasDragType = (event: DragEvent, type: string) =>
    Array.from(event.dataTransfer.types).includes(type);

  const renderCategoryRow = (category: FlatLiteratureCategory) => {
    const hasChildren = categoryIdsWithChildren.has(category.id);
    const collapsed = hasChildren && collapsedCategoryIds.has(category.id);
    const canDropOnCategory = !category.isSystem;
    const dragOver = dragOverCategoryId === category.id || externalDragOverCategoryId === category.id;

    return (
      <div key={category.id} className="group flex items-center gap-1">
        <button
          type="button"
          data-paperquay-category-drop-id={!category.isSystem ? category.id : undefined}
          draggable={!category.isSystem}
          onDragStart={(event) => handleCategoryDragStart(event, category)}
          onClick={() => onSelectCategory(category.id)}
          onContextMenu={(event) => openContextMenu(event, category)}
          onDoubleClick={() => {
            if (hasChildren && !category.isSystem) {
              toggleCategoryCollapse(category.id);
            }
          }}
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
            'flex min-w-0 flex-1 items-center justify-between rounded-xl px-2.5 py-2 text-left text-[13px] transition',
            dragOver
              ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)] ring-1 ring-[var(--pq-accent-ring)]'
              : selectedCategoryId === category.id
              ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)] shadow-[0_8px_20px_var(--pq-accent-shadow)] ring-1 ring-[var(--pq-accent-ring)]'
              : category.isSystem
                ? 'text-[var(--pq-text)] hover:bg-[var(--pq-hover)]'
                : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
          )}
          style={{ paddingLeft: `${12 + category.depth * 18}px` }}
          aria-expanded={hasChildren ? !collapsed : undefined}
        >
          <span className="flex min-w-0 items-center gap-2">
            {hasChildren && !category.isSystem ? (
              <span
                role="button"
                tabIndex={0}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleCategoryCollapse(category.id);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleCategoryCollapse(category.id);
                  }
                }}
                title={collapsed ? l('展开分类', 'Expand category') : l('折叠分类', 'Collapse category')}
                className={clsx(
                  'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition hover:bg-[var(--pq-hover)]',
                  selectedCategoryId === category.id ? 'text-[var(--pq-accent)]' : 'text-[var(--pq-text-faint)]',
                )}
              >
                <ChevronRight
                  className={clsx('h-3.5 w-3.5 transition-transform', !collapsed && 'rotate-90')}
                  strokeWidth={2}
                />
              </span>
            ) : (
              <span className="h-5 w-5 shrink-0" />
            )}
            <span className="shrink-0">{categoryIcon(category)}</span>
            <span className="truncate">{categoryDisplayName(category, locale)}</span>
            {!category.isSystem && category.defaultRagEnabled === false ? (
              <span
                title={l('仅存档：导入该分类的新文献默认不加入本地知识库', 'Archive only: new papers imported here default to excluded from the local KB')}
                className="shrink-0 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--pq-text-muted)]"
              >
                {l('不入库', 'No RAG')}
              </span>
            ) : null}
          </span>
          <span
            className={clsx(
              'ml-2 shrink-0 rounded-full px-2 py-0.5 text-[11px]',
              selectedCategoryId === category.id
                ? 'bg-[var(--pq-surface-1)] text-[var(--pq-accent)]'
                : 'bg-[var(--pq-surface-2)] text-[var(--pq-text-faint)]',
            )}
          >
            {category.paperCount}
          </span>
        </button>
      </div>
    );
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
          >
            <FolderPlus className="h-4 w-4" strokeWidth={1.9} />
          </button>
        </div>
      </div>

      <div
        data-wheel-scroll-target
        className="h-0 min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 py-2.5"
      >
        <div className="mb-3 space-y-1">
          {systemCategories.map(renderCategoryRow)}
        </div>

        <div
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('application/x-paperquay-category-id')) {
              event.preventDefault();
            }
          }}
          onDrop={handleRootDrop}
          onContextMenu={(event) => openContextMenu(event, null)}
          className="mb-2 rounded-xl border border-dashed border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-2 text-xs text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent-border-strong)] hover:bg-[var(--pq-accent-soft)] hover:text-[var(--pq-accent)]"
        >
          {l('拖动分类到这里可移到顶层；右键可新建顶层分类。', 'Drop a category here to move it to the root level. Right-click to create a root category.')}
        </div>

        <div className="space-y-1">
          {userCategories.map(renderCategoryRow)}
        </div>

        {(onSelectSavedView || onCreateSavedView || savedViews.length > 0) ? (
          <div className="mt-4 border-t border-[var(--pq-border)] pt-3">
            <div className="mb-1.5 flex items-center justify-between px-1">
              <button
                type="button"
                onClick={() => setSmartViewsCollapsed((current) => !current)}
                aria-expanded={!smartViewsCollapsed}
                className="flex min-w-0 items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]"
              >
                <ChevronRight
                  className={clsx('h-3.5 w-3.5 transition-transform', !smartViewsCollapsed && 'rotate-90')}
                  strokeWidth={2}
                />
                <span>{l('智能视图', 'Smart Views')}</span>
                <span className="ml-1 text-[10px] font-normal text-[var(--pq-text-faint)]">
                  ({savedViews.length})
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
                  <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                </button>
              ) : null}
            </div>
            {!smartViewsCollapsed ? (
              savedViews.length === 0 ? (
                <div className="px-2 py-1.5 text-[11px] text-[var(--pq-text-faint)]">
                  {l('筛选后点击「保存为视图」可快速复用组合条件。', 'Apply filters and save a Smart View for one-click reuse.')}
                </div>
              ) : (
                <div className="space-y-1">
                  {savedViews.map((view) => (
                    <button
                      key={view.id}
                      type="button"
                      onClick={() => onSelectSavedView?.(view)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setContextMenu(null);
                        setSavedViewContextMenu({ x: event.clientX, y: event.clientY, view });
                      }}
                      className={clsx(
                        'flex w-full min-w-0 items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition',
                        activeSavedViewId === view.id
                          ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)] ring-1 ring-[var(--pq-accent-ring)]'
                          : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                      )}
                    >
                      <Bookmark className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span className="min-w-0 flex-1 truncate">{view.name}</span>
                    </button>
                  ))}
                </div>
              )
            ) : null}
          </div>
        ) : null}
      </div>

      {contextMenu ? (
        <Menu
          x={contextMenu.x}
          y={contextMenu.y}
          entries={contextMenuEntries()}
          onClose={closeContextMenu}
        />
      ) : null}

      {savedViewContextMenu ? (
        <Menu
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

