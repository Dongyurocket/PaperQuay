import type { MutableRefObject } from 'react';
import { Sparkles } from 'lucide-react';
import type { LiteratureCategory, LiteraturePaper, PaperTier } from '../../types/library';
import type { RagBatchMode, RagBatchRequest, RagBatchSelection } from '../../services/ragIndexStatus';
import type { MenuEntry } from '../../ui/menu';

type LocaleText = (zh: string, en: string) => string;

export interface BuildBatchMoreMenuEntriesOptions {
  l: LocaleText;
  demoMode: boolean;
  batchWorking: boolean;
  batchMineruRunning: boolean;
  batchTitleTranslationRunning: boolean;
  ragIndexRunning: boolean;
  selectedCount: number;
  userCategory: LiteratureCategory | null;
  paperSelectionRef: MutableRefObject<{ ids: string[] }>;
  resolveSelectedPapers: (ids: string[]) => Promise<LiteraturePaper[]>;
  setError: (message: string) => void;
  setStatusMessage: (message: string) => void;
  onBatchDeletePapers: () => void;
  onBatchSetFavorite: (isFavorite: boolean) => Promise<void>;
  onOpenBatchCitationExport: () => void;
  onBatchMineruParse?: (paperIds: string[]) => void;
  onBatchTranslatePaperTitles?: (papers: LiteraturePaper[]) => void;
  onBatchExportBib?: (papers: LiteraturePaper[], mode: 'merged' | 'separate') => void;
  onBatchSetTier: (tier: PaperTier | null) => Promise<void>;
  onPreviewBatchRagIndex?: (request: RagBatchRequest) => Promise<RagBatchSelection | null>;
  onOpenBatchRagIndexConfirm: (mode: RagBatchMode) => Promise<void>;
  onBeginBatchTranslatedPdfLanguage: () => Promise<void>;
  onOpenBatchPdfQuality: (ids: string[]) => void;
  onOpenBatchPdfNormalizeDialog: () => Promise<void>;
}

export function buildBatchMoreMenuEntries(options: BuildBatchMoreMenuEntriesOptions): MenuEntry[] {
  const {
    l,
    demoMode,
    batchWorking,
    batchMineruRunning,
    batchTitleTranslationRunning,
    ragIndexRunning,
    selectedCount,
    userCategory,
    paperSelectionRef,
    resolveSelectedPapers,
    setError,
    setStatusMessage,
    onBatchDeletePapers,
    onBatchSetFavorite,
    onOpenBatchCitationExport,
    onBatchMineruParse,
    onBatchTranslatePaperTitles,
    onBatchExportBib,
    onBatchSetTier,
    onPreviewBatchRagIndex,
    onOpenBatchRagIndexConfirm,
    onBeginBatchTranslatedPdfLanguage,
    onOpenBatchPdfQuality,
    onOpenBatchPdfNormalizeDialog,
  } = options;

  const runWithSelected = (action: (resolved: LiteraturePaper[]) => void) => {
    void resolveSelectedPapers(paperSelectionRef.current.ids)
      .then(action)
      .catch((nextError) => {
        const message = nextError instanceof Error ? nextError.message : l('读取选中文献失败', 'Failed to load the selected papers');
        setError(message);
        setStatusMessage(message);
      });
  };

  const tierOptions: Array<[PaperTier | null, string]> = [
    ['T1', l('设为分档：T1 核心精读', 'Set Tier: T1 Core')],
    ['T2', l('设为分档：T2 重点参考', 'Set Tier: T2 Important')],
    ['T3', l('设为分档：T3 一般了解', 'Set Tier: T3 Background')],
    ['ref', l('设为分档：ref 工具参考', 'Set Tier: ref Reference')],
    ['archive', l('设为分档：archive 仅存档', 'Set Tier: archive Archive')],
    [null, l('清除分档', 'Clear Tier')],
  ];

  const ragModes: Array<[RagBatchMode, string]> = [
    ['missing', l('本地知识库：补建未建立', 'Local knowledge base: Build missing')],
    ['failed', l('本地知识库：重试失败', 'Local knowledge base: Retry failed')],
    ['stale', l('本地知识库：更新过期', 'Local knowledge base: Update stale')],
    ['parse-updated', l('本地知识库：检查解析更新并刷新', 'Local knowledge base: Refresh parse-updated')],
    ['rebuild', l('本地知识库：重建全部', 'Local knowledge base: Rebuild all')],
  ];

  return [
    ...(userCategory ? [{
      id: 'batch-delete-permanently',
      label: l('永久删除选中文献…', 'Permanently delete selected papers…'),
      disabled: demoMode || batchWorking,
      onSelect: onBatchDeletePapers,
    }] : []),
    {
      id: 'batch-favorite',
      label: l('收藏', 'Favorite'),
      disabled: batchWorking,
      onSelect: () => { void onBatchSetFavorite(true); },
    },
    {
      id: 'batch-export-citations',
      label: l('导出多格式引文…', 'Export Citations…'),
      disabled: batchWorking,
      onSelect: onOpenBatchCitationExport,
    },
    ...(onBatchMineruParse ? [{
      id: 'batch-mineru-parse',
      label: l(
        `批量 MinerU 解析（选中 ${selectedCount} 篇）`,
        `Batch MinerU Parse (${selectedCount} selected)`,
      ),
      disabled: batchWorking || batchMineruRunning || demoMode || selectedCount === 0,
      icon: <Sparkles className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
      onSelect: () => {
        const ids = [...paperSelectionRef.current.ids];
        if (ids.length > 0) {
          onBatchMineruParse(ids);
        }
      },
    }] : []),
    ...(onBatchTranslatePaperTitles ? [{
      id: 'batch-translate-titles',
      label: l('翻译标题', 'Translate Titles'),
      disabled: batchWorking || batchTitleTranslationRunning || demoMode,
      onSelect: () => runWithSelected((resolved) => onBatchTranslatePaperTitles(resolved)),
    }] : []),
    ...(onBatchExportBib ? [
      {
        id: 'export-bib-merged',
        label: l('导出 Bib（合并单文件）', 'Export Bib (Merge into one .bib)'),
        disabled: batchWorking,
        onSelect: () => runWithSelected((resolved) => onBatchExportBib(resolved, 'merged')),
      },
      {
        id: 'export-bib-separate',
        label: l('导出 Bib（每篇一个）', 'Export Bib (One .bib per paper)'),
        disabled: batchWorking,
        onSelect: () => runWithSelected((resolved) => onBatchExportBib(resolved, 'separate')),
      },
    ] : []),
    { type: 'separator', id: 'batch-tier-separator' },
    ...tierOptions.map(([tier, label]) => ({
      id: `batch-tier-${tier ?? 'clear'}`,
      label,
      disabled: batchWorking || demoMode,
      onSelect: () => { void onBatchSetTier(tier); },
    })),
    ...(onPreviewBatchRagIndex ? [
      { type: 'separator' as const, id: 'batch-rag-separator' },
      ...ragModes.map(([mode, label]) => ({
        id: `batch-rag-${mode}`,
        label,
        disabled: batchWorking || ragIndexRunning || demoMode,
        onSelect: () => { void onOpenBatchRagIndexConfirm(mode); },
      })),
    ] : []),
    { type: 'separator', id: 'batch-files-separator' },
    {
      id: 'batch-translated-pdf-language',
      label: l('设置译版语言', 'Set translated PDF language'),
      disabled: batchWorking || demoMode,
      onSelect: () => { void onBeginBatchTranslatedPdfLanguage(); },
    },
    {
      id: 'batch-check-pdfs',
      label: l('PDF 批量校验…', 'Batch PDF check…'),
      disabled: batchWorking || demoMode,
      onSelect: () => onOpenBatchPdfQuality([...paperSelectionRef.current.ids]),
    },
    {
      id: 'batch-normalize-filenames',
      label: l('规范化文件名…', 'Normalize Filenames…'),
      disabled: batchWorking || demoMode,
      onSelect: () => { void onOpenBatchPdfNormalizeDialog(); },
    },
  ];
}

interface BatchSelectionDetailsSummaryProps {
  l: LocaleText;
  selectedCount: number;
  multiSelectedPapers: LiteraturePaper[];
}

export function BatchSelectionDetailsSummary({
  l,
  selectedCount,
  multiSelectedPapers,
}: BatchSelectionDetailsSummaryProps) {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4">
      <div className="rounded-[22px] border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] p-4">
        <div className="text-xs font-semibold uppercase tracking-[0.18em] text-[var(--pq-text-faint)]">
          {l('批量操作', 'Batch Operations')}
        </div>
        <div className="mt-2 text-base font-semibold">
          {l(`已选择 ${selectedCount} 篇文献`, `${selectedCount} papers selected`)}
        </div>
        <p className="mt-2 text-sm leading-6 text-[var(--pq-text-muted)]">
          {l(
            '使用列表顶部的批量工具栏执行移动分类、知识库成员切换、更多批量操作或删除。再次普通点击任一篇文献可退出多选。',
            'Use the batch toolbar above the list to move categories, update KB membership, open more batch actions, or delete. Click any paper normally to exit multi-select.',
          )}
        </p>
        <ul className="mt-3 max-h-72 space-y-1.5 overflow-y-auto text-sm text-[var(--pq-text-muted)]">
          {multiSelectedPapers.slice(0, 12).map((paper) => (
            <li key={paper.id} className="truncate">
              · {paper.title}
            </li>
          ))}
          {selectedCount > multiSelectedPapers.slice(0, 12).length ? (
            <li className="text-[var(--pq-text-faint)]">
              {l(`… 等 ${selectedCount} 篇`, `… and ${selectedCount} papers`)}
            </li>
          ) : null}
        </ul>
      </div>
    </div>
  );
}
