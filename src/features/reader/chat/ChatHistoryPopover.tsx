import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Download,
  Globe,
  Loader2,
  MessageSquareText,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useWheelScrollDelegate } from '../../../hooks/useWheelScrollDelegate';
import type {
  DocumentChatSession,
  QaSessionScopeType,
  QaSessionSearchHit,
} from '../../../types/reader';
import { confirmAction } from '../../../ui/confirmHost';
import { cn } from '../../../utils/cn';
import {
  formatChatSessionTime,
  useDebouncedValue,
  type ReaderChatLocaleText,
} from './chatHelpers';

export interface ChatHistoryPopoverProps {
  popoverRef: RefObject<HTMLDivElement>;
  l: ReaderChatLocaleText;
  locale: 'zh-CN' | 'en-US';
  historyScopeTab: 'paper' | 'global' | 'all';
  onHistoryScopeTabChange: (tab: 'paper' | 'global' | 'all') => void;
  orderedPaperSessions: DocumentChatSession[];
  orderedGlobalSessions: DocumentChatSession[];
  selectedSessionId: string;
  currentPaperWorkspaceId: string;
  runningSessionIdSet: ReadonlySet<string>;
  onClose: () => void;
  onCreateSession: (scopeType?: QaSessionScopeType) => void;
  onSessionSelect: (sessionId: string, session?: DocumentChatSession) => void;
  onSessionRename?: (sessionId: string, nextTitle: string) => void;
  onSessionDelete: (sessionId: string) => void;
  onSearchSessions?: (query: string, scope: 'paper' | 'global' | 'all') => Promise<QaSessionSearchHit[]>;
  onRefreshSessions?: () => void;
  resolvePaperTitleByWorkspaceId?: (workspaceId: string) => string | null;
  onExportSessionMarkdown?: (sessionId?: string) => void;
}

export function ChatHistoryPopover({
  popoverRef,
  l,
  locale,
  historyScopeTab,
  onHistoryScopeTabChange,
  orderedPaperSessions,
  orderedGlobalSessions,
  selectedSessionId,
  currentPaperWorkspaceId,
  runningSessionIdSet,
  onClose,
  onCreateSession,
  onSessionSelect,
  onSessionRename,
  onSessionDelete,
  onSearchSessions,
  onRefreshSessions,
  resolvePaperTitleByWorkspaceId,
  onExportSessionMarkdown,
}: ChatHistoryPopoverProps) {
  const historyRootRef = useRef<HTMLDivElement | null>(null);
  const handleHistoryWheelCapture = useWheelScrollDelegate({ rootRef: historyRootRef });
  const [historySearchQuery, setHistorySearchQuery] = useState('');
  const [historySearchHits, setHistorySearchHits] = useState<QaSessionSearchHit[] | null>(null);
  const [historySearching, setHistorySearching] = useState(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const orderedSessions = useMemo(() => {
    if (historyScopeTab === 'global') return orderedGlobalSessions;
    if (historyScopeTab === 'all') {
      const merged = new Map<string, DocumentChatSession>();
      for (const item of orderedPaperSessions) merged.set(item.id, item);
      for (const item of orderedGlobalSessions) merged.set(item.id, item);
      return [...merged.values()].sort((left, right) => right.updatedAt - left.updatedAt);
    }
    return orderedPaperSessions;
  }, [historyScopeTab, orderedGlobalSessions, orderedPaperSessions]);

  const debouncedHistoryQuery = useDebouncedValue(historySearchQuery.trim(), 180);

  useEffect(() => {
    onRefreshSessions?.();
  }, [onRefreshSessions]);

  useEffect(() => {
    if (!debouncedHistoryQuery) {
      setHistorySearchHits(null);
      setHistorySearching(false);
      return undefined;
    }

    let cancelled = false;
    setHistorySearching(true);
    const run = onSearchSessions
      ? onSearchSessions(debouncedHistoryQuery, historyScopeTab)
      : Promise.resolve(
          orderedSessions
            .map((session): QaSessionSearchHit | null => {
              const lower = debouncedHistoryQuery.toLowerCase();
              const titleMatch = session.title.toLowerCase().includes(lower);
              const matchedMsg = session.messages.find((msg) => msg.content.toLowerCase().includes(lower));
              if (!titleMatch && !matchedMsg) return null;
              return {
                session,
                matchedIn: titleMatch && matchedMsg ? 'both' : titleMatch ? 'title' : 'message',
                matchedMessageId: matchedMsg?.id ?? null,
                matchedSnippet: matchedMsg ? matchedMsg.content.slice(0, 140) : null,
                messageCount: session.messageCount ?? session.messages.length,
              };
            })
            .filter((item): item is QaSessionSearchHit => Boolean(item)),
        );

    void run
      .then((hits) => {
        if (!cancelled) {
          setHistorySearchHits(hits);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHistorySearchHits([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setHistorySearching(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [debouncedHistoryQuery, historyScopeTab, onSearchSessions, orderedSessions]);

  const handleRequestDeleteSession = useCallback(
    async (session: DocumentChatSession) => {
      const msgCount = session.messageCount ?? session.messages.length;
      if (msgCount > 0) {
        const confirmed = await confirmAction({
          title: l('删除此对话？', 'Delete this chat?'),
          description: l(
            `将永久删除「${session.title || '未命名对话'}」中的 ${msgCount} 条消息，此操作无法撤销。`,
            `This permanently removes ${msgCount} message(s) in "${session.title || 'Untitled Chat'}".`,
          ),
          confirmLabel: l('删除', 'Delete'),
          cancelLabel: l('取消', 'Cancel'),
          danger: true,
        });
        if (!confirmed) return;
      }
      onSessionDelete(session.id);
      setHistorySearchHits((current) =>
        current ? current.filter((hit) => hit.session.id !== session.id) : current,
      );
    },
    [l, onSessionDelete],
  );

  const commitSessionRename = useCallback(
    (sessionId: string) => {
      const trimmed = renameDraft.trim();
      setRenamingSessionId(null);
      if (trimmed && onSessionRename) {
        onSessionRename(sessionId, trimmed);
        setHistorySearchHits((current) =>
          current
            ? current.map((hit) =>
                hit.session.id === sessionId
                  ? { ...hit, session: { ...hit.session, title: trimmed } }
                  : hit,
              )
            : current,
        );
      }
    },
    [onSessionRename, renameDraft],
  );

  const displayItems: Array<{
    session: DocumentChatSession;
    matchedSnippet?: string | null;
  }> = historySearchHits
    ? historySearchHits.map((hit) => ({
        session: hit.session,
        matchedSnippet: hit.matchedSnippet,
      }))
    : orderedSessions.map((session) => ({ session }));

  return (
    <div
      ref={popoverRef}
      className="pq-card pq-model-menu absolute right-3 top-[58px] z-50 flex max-h-[min(78%,540px)] w-[360px] max-w-[calc(100%-24px)] flex-col overflow-hidden p-0 shadow-[0_18px_48px_rgba(15,23,42,0.18)]"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--pq-border-subtle)] px-3.5 py-2.5">
        <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--pq-text)]">
          <MessageSquareText className="h-4 w-4 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.9} />
          <span>{l('对话历史', 'Chat History')}</span>
          <span className="text-xs font-normal text-[var(--pq-text-faint)]">
            ({historySearchHits ? historySearchHits.length : orderedSessions.length})
          </span>
        </div>
        <div className="flex items-center gap-1">
          {historyScopeTab === 'global' ? (
            <button
              type="button"
              onClick={() => onCreateSession('global')}
              title={l('新建跨文献全局会话', 'New cross-paper global chat')}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 text-[11px] font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
            >
              <Plus className="h-3 w-3" strokeWidth={2} />
              <span>{l('跨文献', 'Global')}</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            title={l('关闭', 'Close')}
            aria-label={l('关闭', 'Close')}
            className="pq-icon-button h-7 w-7"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.9} />
          </button>
        </div>
      </div>

      <div className="shrink-0 space-y-2 border-b border-[var(--pq-border-subtle)] bg-[var(--pq-surface-1)]/60 px-3 py-2">
        <div className="flex items-center gap-1.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2.5 py-1.5 focus-within:border-[var(--pq-accent)]">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
          <input
            type="text"
            value={historySearchQuery}
            onChange={(event) => {
              const next = event.target.value;
              setHistorySearchQuery(next);
              if (next.trim() && historyScopeTab === 'paper' && !historySearchQuery.trim()) {
                // 首次输入搜索词时默认保留当前视图，用户可一键切「全部」搜跨文献历史。
              }
            }}
            placeholder={l('搜索会话标题或问答正文…', 'Search titles or chat content...')}
            aria-label={l('搜索会话标题或问答正文', 'Search titles or chat content')}
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
          />
          {historySearching ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]" strokeWidth={1.8} />
          ) : historySearchQuery ? (
            <button
              type="button"
              onClick={() => {
                setHistorySearchQuery('');
                setHistorySearchHits(null);
              }}
              aria-label={l('清空搜索', 'Clear search')}
              className="text-[var(--pq-text-faint)] transition hover:text-[var(--pq-text)]"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.8} />
            </button>
          ) : null}
        </div>

        <div className="grid grid-cols-3 gap-1 rounded-lg bg-[var(--pq-surface-2)] p-0.5 text-[11px]">
          {([
            ['paper', l(`当前文献 (${orderedPaperSessions.length})`, `This Paper (${orderedPaperSessions.length})`)],
            ['global', l(`跨文献全局 (${orderedGlobalSessions.length})`, `Global (${orderedGlobalSessions.length})`)],
            ['all', l('全部会话', 'All Chats')],
          ] as const).map(([tabKey, tabLabel]) => (
            <button
              key={tabKey}
              type="button"
              onClick={() => onHistoryScopeTabChange(tabKey)}
              className={cn(
                'truncate rounded-md px-2 py-1 font-medium transition',
                historyScopeTab === tabKey
                  ? 'bg-[var(--pq-surface)] text-[var(--pq-accent)] shadow-xs'
                  : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
              )}
            >
              {tabLabel}
            </button>
          ))}
        </div>
      </div>

      <div
        ref={historyRootRef}
        onWheelCapture={handleHistoryWheelCapture}
        data-wheel-scroll-target
        className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-2"
      >
        {displayItems.length === 0 ? (
          <div className="rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border)] px-4 py-6 text-center text-sm leading-6 text-[var(--pq-text-muted)]">
            {debouncedHistoryQuery ? (
              <div className="space-y-2">
                <div>{l('未找到匹配的会话记录。', 'No matching chat sessions found.')}</div>
                {historyScopeTab !== 'all' ? (
                  <button
                    type="button"
                    onClick={() => onHistoryScopeTabChange('all')}
                    className="text-xs font-medium text-[var(--pq-accent)] hover:underline"
                  >
                    {l('在全部文献会话中搜索', 'Search across all papers')}
                  </button>
                ) : null}
              </div>
            ) : historyScopeTab === 'global' ? (
              <div className="space-y-2">
                <div>
                  {l(
                    '还没有跨文献全局会话。切换检索范围到「选定文献」或「全库」即可自动发起，或点击下方新建。',
                    'No cross-paper global chats yet. Switch scope to Selected or Whole Library, or create one below.',
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onCreateSession('global')}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-3 py-1 text-xs font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                >
                  <Globe className="h-3.5 w-3.5" strokeWidth={1.8} />
                  <span>{l('新建跨文献全局会话', 'New global chat')}</span>
                </button>
              </div>
            ) : (
              l('还没有问答历史。创建新对话后即可开始。', 'No chat history yet. Create a new chat to get started.')
            )}
          </div>
        ) : (
          <div className="space-y-0.5">
            {displayItems.map(({ session, matchedSnippet }) => {
              const active = session.id === selectedSessionId;
              const running = runningSessionIdSet.has(session.id);
              const isRenaming = renamingSessionId === session.id;
              const msgCount = session.messageCount ?? session.messages.length;
              const isGlobal = session.scopeType === 'global';
              const isOtherPaper =
                !isGlobal &&
                Boolean(session.workspaceId) &&
                Boolean(currentPaperWorkspaceId) &&
                session.workspaceId !== currentPaperWorkspaceId;
              const otherPaperTitle = isOtherPaper && session.workspaceId
                ? resolvePaperTitleByWorkspaceId?.(session.workspaceId) ?? session.workspaceId
                : null;

              return (
                <div
                  key={session.id}
                  className={cn(
                    'group flex items-center gap-1 rounded-[var(--pq-radius-sm)] px-2 py-1.5 transition',
                    active ? 'bg-[var(--pq-accent-soft)]' : 'hover:bg-[var(--pq-hover)]',
                  )}
                >
                  {isRenaming ? (
                    <input
                      type="text"
                      value={renameDraft}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onBlur={() => commitSessionRename(session.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          commitSessionRename(session.id);
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          setRenamingSessionId(null);
                        }
                      }}
                      className="min-w-0 flex-1 rounded border border-[var(--pq-accent)] bg-[var(--pq-surface)] px-2 py-1 text-xs text-[var(--pq-text)] outline-none"
                      autoFocus
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        onSessionSelect(session.id, session);
                        onClose();
                      }}
                      className="min-w-0 flex-1 rounded-lg px-1 py-0.5 text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        {isGlobal ? (
                          <span
                            className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-accent)]"
                            title={l('跨文献全局会话', 'Cross-paper global chat')}
                          >
                            <Globe className="h-2.5 w-2.5" strokeWidth={2} />
                            <span>{l('全局', 'Global')}</span>
                          </span>
                        ) : null}
                        <span
                          className={cn(
                            'truncate text-sm font-medium',
                            active ? 'text-[var(--pq-accent)]' : 'text-[var(--pq-text)]',
                          )}
                        >
                          {session.title || l('未命名对话', 'Untitled Chat')}
                        </span>
                      </div>
                      {otherPaperTitle ? (
                        <div className="mt-0.5 truncate text-[11px] text-[var(--pq-text-muted)]">
                          {l(`来源：${otherPaperTitle}`, `Paper: ${otherPaperTitle}`)}
                        </div>
                      ) : null}
                      {matchedSnippet ? (
                        <div className="mt-1 line-clamp-2 rounded-md bg-[var(--pq-surface-2)] px-2 py-1 text-[11px] leading-4 text-[var(--pq-text-muted)]">
                          {matchedSnippet}
                        </div>
                      ) : null}
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--pq-text-faint)]">
                        <span>{formatChatSessionTime(session.updatedAt || session.createdAt, locale)}</span>
                        <span>·</span>
                        <span>
                          {l(
                            `${msgCount} 条消息`,
                            `${msgCount} msg${msgCount === 1 ? '' : 's'}`,
                          )}
                        </span>
                      </div>
                    </button>
                  )}
                  {running ? (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]"
                      strokeWidth={1.8}
                    />
                  ) : null}
                  {!isRenaming && onSessionRename ? (
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingSessionId(session.id);
                        setRenameDraft(session.title || '');
                      }}
                      className="pq-icon-button h-7 w-7 shrink-0 rounded-lg border border-transparent bg-transparent text-[var(--pq-text-muted)] opacity-0 transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus:opacity-100 group-hover:opacity-100"
                      aria-label={l('重命名会话', 'Rename chat')}
                      title={l('重命名会话', 'Rename chat')}
                    >
                      <Pencil className="h-3.5 w-3.5" strokeWidth={1.8} />
                    </button>
                  ) : null}
                  {!isRenaming && msgCount > 0 && onExportSessionMarkdown ? (
                    <button
                      type="button"
                      onClick={() => onExportSessionMarkdown(session.id)}
                      className="pq-icon-button h-7 w-7 shrink-0 rounded-lg border border-transparent bg-transparent text-[var(--pq-text-muted)] opacity-0 transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus:opacity-100 group-hover:opacity-100"
                      aria-label={l('导出 Markdown', 'Export Markdown')}
                      title={l('导出为 Markdown', 'Export as Markdown')}
                    >
                      <Download className="h-3.5 w-3.5" strokeWidth={1.8} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => void handleRequestDeleteSession(session)}
                    className="pq-icon-button h-7 w-7 shrink-0 rounded-lg border border-transparent bg-transparent text-[var(--pq-danger)] opacity-0 transition hover:bg-[var(--pq-error-bg)] focus:opacity-100 disabled:cursor-not-allowed disabled:text-[var(--pq-text-faint)] disabled:opacity-40 group-hover:opacity-100"
                    aria-label={l('删除会话', 'Delete chat')}
                    title={l('删除会话', 'Delete chat')}
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
