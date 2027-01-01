import { Check, Database, GitBranch, Sparkles, Star, Tag, Trash2 } from 'lucide-react';
import { emitOpenGraphFocus } from '../../app/appEvents';
import type { LiteratureCategory, LiteraturePaper, PaperTier } from '../../types/library';
import type { MenuEntry } from '../../ui/menu';
import { primaryPdf } from './attachmentChange';
import type { AttachmentIntent } from './components/PaperAttachments';
import type { LiteraturePaperRagStatus } from './components/LiteraturePaperList';
import { getPaperTierOptions } from './savedViewUtils';

type LocaleText = (zh: string, en: string) => string;

export interface BuildPaperContextMenuEntriesOptions {
  paper: LiteraturePaper;
  l: LocaleText;
  demoMode: boolean;
  paperSaving: boolean;
  batchWorking: boolean;
  selectedCount: number;
  userCategory: LiteratureCategory | null;
  ragIndexAvailable: boolean;
  ragBadgeByDocumentKey?: Record<string, LiteraturePaperRagStatus>;
  ragIndexingDocumentKey: string;
  paperFileLocationEntries: MenuEntry[];
  onCloseMenu: () => void;
  onShowDemoLockedMessage: () => void;
  onManageAttachments: (paper: LiteraturePaper, intent: AttachmentIntent) => void;
  onToggleFavorite: (paper: LiteraturePaper) => Promise<void> | void;
  onOpenTagDialog: (paper: LiteraturePaper) => void;
  onSetPaperTier: (paper: LiteraturePaper, tier: PaperTier | null) => Promise<void> | void;
  onOpenMetadataDialog: (paper: LiteraturePaper) => void;
  applyRagMembership: (paperIds: string[], enabled: boolean) => Promise<void> | void;
  onIndexPaperRag?: (paperId: string) => void;
  onRequestCategoryRemoval: (paperIds: string[]) => void;
  onDeletePaper: (paper: LiteraturePaper) => void;
}

/**
 * 组装单篇文献右键菜单项（附件、收藏、标签、分档、元数据、图谱、RAG 成员与索引、文件定位与删除）。
 */
export function buildPaperContextMenuEntries({
  paper,
  l,
  demoMode,
  paperSaving,
  batchWorking,
  selectedCount,
  userCategory,
  ragIndexAvailable,
  ragBadgeByDocumentKey,
  ragIndexingDocumentKey,
  paperFileLocationEntries,
  onCloseMenu,
  onShowDemoLockedMessage,
  onManageAttachments,
  onToggleFavorite,
  onOpenTagDialog,
  onSetPaperTier,
  onOpenMetadataDialog,
  applyRagMembership,
  onIndexPaperRag,
  onRequestCategoryRemoval,
  onDeletePaper,
}: BuildPaperContextMenuEntriesOptions): MenuEntry[] {
  const runDemoGuardedAction = (action: () => void) => {
    onCloseMenu();
    if (demoMode) {
      onShowDemoLockedMessage();
      return;
    }
    action();
  };

  const original = primaryPdf(paper);
  const entries: MenuEntry[] = [
    ...(selectedCount < 2 ? [{
      id: 'manage-attachments',
      label: !original ? l('添加原文 PDF', 'Add original PDF')
        : original.missing ? l('重新定位原文 PDF', 'Relocate original PDF') : l('管理附件', 'Manage attachments'),
      disabled: demoMode || paperSaving,
      onSelect: () => {
        onManageAttachments(paper, {
          paperId: paper.id,
          action: !original ? 'attach-original' : original.missing ? 'relocate' : undefined,
          attachmentId: original?.id,
        });
      },
    }] : []),
    {
      id: 'toggle-favorite',
      label: paper.isFavorite
        ? l('取消收藏', 'Remove from Favorites')
        : l('加入收藏', 'Add to Favorites'),
      disabled: paperSaving,
      icon: (
        <Star
          className="h-4 w-4 text-[var(--pq-warning)]"
          fill={paper.isFavorite ? 'currentColor' : 'none'}
          strokeWidth={1.9}
        />
      ),
      onSelect: () => runDemoGuardedAction(() => {
        void onToggleFavorite(paper);
      }),
    },
    {
      id: 'add-tag',
      label: l('添加自定义标签', 'Add Custom Tag'),
      icon: <Tag className="h-4 w-4 text-[var(--pq-info)]" strokeWidth={1.9} />,
      onSelect: () => runDemoGuardedAction(() => onOpenTagDialog(paper)),
    },
    { type: 'separator', id: 'paper-tier-separator' },
    ...getPaperTierOptions(l).map(({ tier, label }): MenuEntry => ({
      id: `set-tier-${tier}`,
      label: l(`分档：${label}`, `Tier: ${label}`),
      checked: paper.tier === tier,
      disabled: paperSaving || demoMode,
      icon: paper.tier === tier ? <Check className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={2} /> : undefined,
      onSelect: () => {
        onCloseMenu();
        void onSetPaperTier(paper, paper.tier === tier ? null : tier);
      },
    })),
    ...(paper.tier ? [{
      id: 'clear-tier',
      label: l('清除分档', 'Clear Tier'),
      disabled: paperSaving || demoMode,
      onSelect: () => {
        onCloseMenu();
        void onSetPaperTier(paper, null);
      },
    }] : []),
    { type: 'separator', id: 'paper-tier-end-separator' },
    {
      id: 'parse-metadata',
      label: l('解析元数据', 'Parse Metadata'),
      icon: <Sparkles className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
      onSelect: () => runDemoGuardedAction(() => onOpenMetadataDialog(paper)),
    },
    {
      id: 'open-in-graph',
      label: l('在知识图谱中查看', 'View in Knowledge Graph'),
      icon: <GitBranch className="h-4 w-4 text-[var(--pq-text-muted)]" strokeWidth={1.9} />,
      onSelect: () => {
        onCloseMenu();
        emitOpenGraphFocus({ paperId: paper.id });
      },
    },
    {
      id: 'rag-membership',
      label: paper.ragEnabled === false
        ? l('加入本地知识库', 'Include in Local Knowledge Base')
        : l('移出本地知识库', 'Exclude from Local Knowledge Base'),
      disabled: paperSaving || batchWorking,
      icon: (
        <Database
          className="h-4 w-4 text-[var(--pq-text-muted)] dark:text-[var(--pq-text-faint)]"
          strokeWidth={1.9}
        />
      ),
      onSelect: () => {
        onCloseMenu();
        void applyRagMembership([paper.id], paper.ragEnabled === false);
      },
    },
  ];

  if (ragIndexAvailable && onIndexPaperRag) {
    const ragStatus = ragBadgeByDocumentKey?.[paper.id] ?? 'none';
    entries.push({
      id: 'rag-index',
      label: ragIndexingDocumentKey === paper.id
        ? l('RAG 索引中…', 'Indexing…')
        : ragStatus === 'failed'
          ? l('重试 RAG 索引', 'Retry RAG indexing')
          : ragStatus === 'stale'
            ? l('更新 RAG 索引', 'Update RAG index')
            : ragStatus === 'none'
              ? l('建立 RAG 索引', 'Build RAG index')
              : l('重建 RAG 索引', 'Rebuild RAG index'),
      disabled: ragIndexingDocumentKey === paper.id || paper.ragEnabled === false,
      icon: <Database className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
      onSelect: () => runDemoGuardedAction(() => onIndexPaperRag(paper.id)),
    });
  }

  entries.push(...paperFileLocationEntries);

  entries.push(
    { type: 'separator', id: 'delete-paper-separator' },
    ...(userCategory ? [{
      id: 'remove-paper-from-category',
      label: l('从当前分类移出', 'Remove from this category'),
      disabled: demoMode || paperSaving || batchWorking || !paper.categoryIds.includes(userCategory.id),
      onSelect: () => onRequestCategoryRemoval([paper.id]),
    }] : []),
    {
      id: 'delete-paper',
      label: l('永久删除文献…', 'Permanently delete paper…'),
      tone: 'danger',
      icon: <Trash2 className="h-4 w-4" strokeWidth={1.9} />,
      onSelect: () => {
        onCloseMenu();
        onDeletePaper(paper);
      },
    },
  );

  return entries;
}
