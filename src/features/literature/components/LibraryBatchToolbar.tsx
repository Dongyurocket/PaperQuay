import type { MouseEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import type { LiteratureCategory } from '../../../types/library';
import { Button } from '../../../ui/button';

type LocaleText = (zh: string, en: string) => string;

export interface LibraryBatchToolbarProps {
  l: LocaleText;
  selectedCount: number;
  batchWorking: boolean;
  batchMineruRunning: boolean;
  demoMode: boolean;
  flatCategories: Array<LiteratureCategory & { depth: number }>;
  userCategory: LiteratureCategory | null;
  batchMoreMenuOpen: boolean;
  onMoveToCategory: (categoryId: string) => void;
  onIncludeRag: () => void;
  onExcludeRag: () => void;
  onBatchMineruParse?: () => void;
  onOpenCompareMatrix: () => void;
  onOpenBatchCitationExport: () => void;
  onToggleBatchMoreMenu: (event: MouseEvent<HTMLButtonElement>) => void;
  onRemoveOrDelete: () => void;
  onClearSelection: () => void;
}

export function LibraryBatchToolbar({
  l,
  selectedCount,
  batchWorking,
  batchMineruRunning,
  demoMode,
  flatCategories,
  userCategory,
  batchMoreMenuOpen,
  onMoveToCategory,
  onIncludeRag,
  onExcludeRag,
  onBatchMineruParse,
  onOpenCompareMatrix,
  onOpenBatchCitationExport,
  onToggleBatchMoreMenu,
  onRemoveOrDelete,
  onClearSelection,
}: LibraryBatchToolbarProps) {
  return (
    <div
      data-library-batch-bar
      className="flex flex-nowrap items-center gap-1.5 overflow-hidden border-b border-[var(--pq-border)] bg-[var(--pq-accent-soft)] px-3 py-1.5"
    >
      <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-[var(--pq-accent)]">
        {l(`已选 ${selectedCount} 篇`, `${selectedCount} selected`)}
      </span>
      <div className="mx-0.5 h-4 w-px shrink-0 bg-[var(--pq-border)]" />
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
        <select
          value=""
          disabled={batchWorking}
          onChange={(event) => {
            const categoryId = event.target.value;
            event.target.value = '';
            if (categoryId) {
              onMoveToCategory(categoryId);
            }
          }}
          aria-label={l('添加到分类', 'Add to category')}
          className="pq-input h-7 max-w-[112px] shrink-0 px-2 text-xs disabled:opacity-50"
          title={l('添加到分类', 'Add to category')}
        >
          <option value="">{l('添加到分类…', 'Add to…')}</option>
          {flatCategories
            .filter((category) => !category.isSystem)
            .map((category) => (
              <option key={category.id} value={category.id}>
                {'\u00a0\u00a0'.repeat(Math.min(category.depth, 6))}{category.name}
              </option>
            ))}
        </select>
        <Button size="sm"
          type="button"
          disabled={batchWorking || demoMode}
          onClick={onIncludeRag}
        >
          {l('加入本地知识库', 'Include in KB')}
        </Button>
        <Button size="sm"
          type="button"
          disabled={batchWorking || demoMode}
          onClick={onExcludeRag}
        >
          {l('移出本地知识库', 'Exclude from KB')}
        </Button>
        {onBatchMineruParse ? (
          <Button size="sm"
            type="button"
            data-batch-mineru-parse
            disabled={batchWorking || batchMineruRunning || demoMode || selectedCount === 0}
            onClick={onBatchMineruParse}
          >
            {batchMineruRunning
              ? l('MinerU 解析中…', 'Parsing with MinerU…')
              : l(`批量 MinerU 解析（选中 ${selectedCount} 篇）`, `Batch MinerU Parse (${selectedCount} selected)`)}
          </Button>
        ) : null}
        <Button size="sm" disabled={batchWorking || demoMode} onClick={onOpenCompareMatrix}>
          {l('对比矩阵', 'Compare')}
        </Button>
        <Button size="sm" type="button" data-batch-export-citations disabled={batchWorking} onClick={onOpenBatchCitationExport}>
          {l('导出引文', 'Cite')}
        </Button>
        <Button size="sm"
          type="button"
          data-batch-more-actions
          disabled={batchWorking}
          aria-haspopup="menu"
          aria-expanded={batchMoreMenuOpen}
          onClick={onToggleBatchMoreMenu}
        >
          <span>{l('更多批量操作', 'More batch actions')}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-75" strokeWidth={2} />
        </Button>
      </div>
      <Button size="sm"
        type="button"
        disabled={batchWorking || demoMode}
        onClick={onRemoveOrDelete}
        className="text-[var(--pq-danger)]"
      >
        {userCategory ? l('移出分类', 'Remove') : l('删除', 'Delete')}
      </Button>
      <Button size="sm"
        type="button"
        disabled={batchWorking}
        onClick={onClearSelection}
      >
        {l('取消选择', 'Clear')}
      </Button>
    </div>
  );
}
