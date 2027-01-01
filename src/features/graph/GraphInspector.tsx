import { Button } from '../../ui/button';
import { confirmAction } from '../../ui/confirmHost';
// B7.3: right-side inspector with overview / connections / stats tabs.

import { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Crosshair,
  ExternalLink,
  Info,
  Link2,
  MessageSquare,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  GraphQuality,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
} from '../../types/knowledgeGraph.ts';
import {
  graphEdgeSwatch,
  localizeGraphNodeType,
  localizeInstitutionKind,
  localizeNoteHealthIssue,
} from './graphPresentation.ts';
import { cn } from '../../utils/cn';
import { isImeComposing } from '../../utils/ime';

export type GraphInspectorTab = 'overview' | 'connections' | 'stats';

export interface GraphEdgeEditState {
  label: string;
  description: string;
  weight: number;
  working: boolean;
}

export const GRAPH_INSPECTOR_CONNECTIONS_PAGE_SIZE = 32;

export interface GraphInspectorProps {
  node: KnowledgeGraphNode | null;
  edge: KnowledgeGraphEdge | null;
  nodeById: ReadonlyMap<string, KnowledgeGraphNode>;
  connections: Array<{ edge: KnowledgeGraphEdge; other: KnowledgeGraphNode | null; sharedTags?: string[] }>;
  totalConnectionsCount?: number;
  customEdges: KnowledgeGraphEdge[];
  edgeEdit: GraphEdgeEditState | null;
  graphQuality?: GraphQuality | null;
  displayNodeLabel: (node: Pick<KnowledgeGraphNode, 'type' | 'label'>) => string;
  edgeTypeLabel: (type: KnowledgeGraphEdge['type']) => string;
  ragStatusLabel: (status: KnowledgeGraphNode['ragStatus']) => string;
  l: (zh: string, en: string) => string;
  onClose: () => void;
  onOpenNode: (node: KnowledgeGraphNode) => void;
  onFocusLocal: (node: KnowledgeGraphNode) => void;
  onStartQuickRelation: (node: KnowledgeGraphNode) => void;
  onSelectEdge: (edge: KnowledgeGraphEdge) => void;
  onSelectNode: (node: KnowledgeGraphNode) => void;
  onDeleteRelation: (relationId: string) => void;
  onEdgeEditChange: (next: GraphEdgeEditState) => void;
  onSaveEdgeEdit: () => void;
  onFocusEdgeNode: (node: KnowledgeGraphNode) => void;
  onStartClusterQa?: (clusterId: string) => void;
  onCreateClusterReadingList?: (clusterId: string) => void;
}

function StatRow({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[11px] leading-5">
      <span className="text-[var(--pq-text-faint)]">{label}</span>
      <span className="min-w-0 truncate text-right text-[var(--pq-text)]">{value}</span>
    </div>
  );
}

function directionLabel(
  edge: KnowledgeGraphEdge,
  node: KnowledgeGraphNode,
  l: (zh: string, en: string) => string,
): string {
  if (edge.source === node.id && edge.target === node.id) return l('自环', 'self');
  return edge.source === node.id ? l('出', 'out') : l('入', 'in');
}

export function GraphInspector(props: GraphInspectorProps) {
  const [tab, setTab] = useState<GraphInspectorTab>('overview');
  const [visibleConnectionLimit, setVisibleConnectionLimit] = useState(GRAPH_INSPECTOR_CONNECTIONS_PAGE_SIZE);
  const [connectionFilter, setConnectionFilter] = useState('');
  const { node, edge, nodeById, displayNodeLabel, edgeTypeLabel } = props;
  const totalConnectionsCount = props.totalConnectionsCount ?? props.connections.length;

  useEffect(() => {
    setVisibleConnectionLimit(GRAPH_INSPECTOR_CONNECTIONS_PAGE_SIZE);
    setConnectionFilter('');
  }, [node?.id]);

  const normalizedFilter = connectionFilter.trim().toLowerCase();
  const filteredConnections = useMemo(() => {
    if (!normalizedFilter) return props.connections;
    return props.connections.filter(({ edge: connection, other, sharedTags }) => {
      const targetText = other
        ? displayNodeLabel(other)
        : (node && connection.source === node.id ? connection.target : connection.source);
      const haystack = [
        targetText,
        connection.label,
        connection.description,
        edgeTypeLabel(connection.type),
        ...(sharedTags ?? []),
      ]
        .filter(Boolean)
        .join('\n')
        .toLowerCase();
      return haystack.includes(normalizedFilter);
    });
  }, [displayNodeLabel, edgeTypeLabel, node, normalizedFilter, props.connections]);

  const visibleConnections = useMemo(
    () => filteredConnections.slice(0, visibleConnectionLimit),
    [filteredConnections, visibleConnectionLimit],
  );
  const remainingConnectionsCount = Math.max(0, filteredConnections.length - visibleConnections.length);

  const groupedConnections = useMemo(() => {
    const groups = new Map<string, GraphInspectorProps['connections']>();
    for (const connection of visibleConnections) {
      const list = groups.get(connection.edge.type) ?? [];
      list.push(connection);
      groups.set(connection.edge.type, list);
    }
    return [...groups.entries()].sort((left, right) => right[1].length - left[1].length);
  }, [visibleConnections]);

  const deleteRelation = async (relation: KnowledgeGraphEdge) => {
    const source = nodeById.get(relation.source);
    const target = nodeById.get(relation.target);
    if (await confirmAction({
      title: props.l('删除这条关系？', 'Delete this relation?'),
      description: [source && displayNodeLabel(source), relation.label, target && displayNodeLabel(target)].filter(Boolean).join(' → '),
      danger: true,
    })) props.onDeleteRelation(relation.id);
  };

  if (!node && !edge) return null;

  return (
    <aside className="absolute bottom-4 right-4 top-16 z-10 flex w-[344px] max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface)] shadow-[var(--pq-shadow-float)]">
      <div className="flex items-center gap-2 border-b border-[var(--pq-border)] px-3 py-2">
        <span className="rounded-md bg-[var(--pq-accent-bg)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--pq-accent)]">
          {node ? localizeGraphNodeType(node.type, props.l) : edge ? edgeTypeLabel(edge.type) : ''}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--pq-text)]">
          {node ? displayNodeLabel(node) : (edge?.label || edge?.type || '')}
        </span>
        <button
          type="button"
          className="pq-icon-button h-6 w-6 shrink-0"
          title={props.l('关闭详情', 'Close details')}
          aria-label={props.l('关闭详情', 'Close details')}
          onClick={props.onClose}
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.8} />
        </button>
      </div>

      {node ? (
        <>
          <div
            role="tablist"
            aria-label={props.l('节点详情页签', 'Node details tabs')}
            className="flex shrink-0 gap-1 border-b border-[var(--pq-border)] px-2 py-1.5"
          >
            {([
              ['overview', props.l('概览', 'Overview')],
              ['connections', props.l(`连接 ${totalConnectionsCount}`, `Links ${totalConnectionsCount}`)],
              ['stats', props.l('统计', 'Stats')],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                id={`graph-inspector-tab-${id}`}
                type="button"
                role="tab"
                aria-selected={tab === id}
                tabIndex={tab === id ? 0 : -1}
                onKeyDown={(event) => {
                  const tabs = Array.from(event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                  const index = tabs.indexOf(event.currentTarget);
                  const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                    : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                    : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
                  if (next < 0) return;
                  event.preventDefault();
                  tabs[next].click();
                  tabs[next].focus();
                }}
                aria-controls={`graph-inspector-panel-${id}`}
                onClick={() => setTab(id)}
                className={cn(
                  'h-7 rounded-[var(--pq-radius-sm)] px-2 text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]',
                  tab === id
                    ? 'bg-[var(--pq-bg-secondary)] text-[var(--pq-text)]'
                    : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div
            role="tabpanel"
            id={`graph-inspector-panel-${tab}`}
            aria-labelledby={`graph-inspector-tab-${tab}`}
            className="min-h-0 flex-1 overflow-y-auto p-3"
          >
            {tab === 'overview' ? (
              <>
                {node.subtitle ? (
                  <p className="line-clamp-3 text-xs leading-5 text-[var(--pq-text-muted)]">
                    {node.subtitle}
                  </p>
                ) : null}
                <div className="mt-3 space-y-1 rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-2)] p-2">
                  {node.type === 'institution' ? (
                    <>
                      <StatRow label={props.l('类别', 'Kind')} value={localizeInstitutionKind(node.institutionKind, props.l)} />
                      <StatRow label={props.l('论文数', 'Papers')} value={node.paperCount ?? node.paperIds?.length ?? 0} />
                      <StatRow label={props.l('作者数', 'Authors')} value={node.authorCount ?? 0} />
                      <StatRow label={props.l('度数', 'Degree')} value={node.degree ?? 0} />
                    </>
                  ) : (
                    <>
                      <StatRow label={props.l('度数', 'Degree')} value={node.degree ?? 0} />
                      <StatRow label={props.l('年份', 'Year')} value={node.year || '—'} />
                      <StatRow label={props.l('阅读进度', 'Reading')} value={`${Math.round((node.readingProgress ?? 0) * 100)}%`} />
                      {node.ragStatus ? <StatRow label={props.l('RAG 状态', 'RAG')} value={props.ragStatusLabel(node.ragStatus)} /> : null}
                      {node.categoryIds?.length ? <StatRow label={props.l('分类数', 'Collections')} value={String(node.categoryIds.length)} /> : null}
                    </>
                  )}
                </div>
                {node.rorId ? (
                  <div
                    className="mt-2 truncate rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)] px-2 py-1 text-[11px] text-[var(--pq-text-muted)]"
                    title={node.rorId}
                  >
                    ROR: {node.rorId}
                  </div>
                ) : null}
                {node.categoryNames?.length ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {node.categoryNames.slice(0, 6).map((name) => (
                      <span key={name} className="rounded bg-[var(--pq-accent-bg)] px-1.5 py-0.5 text-[11px] text-[var(--pq-accent)]">{name}</span>
                    ))}
                  </div>
                ) : null}
                {node.tags?.length ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {node.tags.slice(0, 8).map((tag) => (
                      <span key={tag} className="rounded bg-[var(--pq-bg-secondary)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">#{tag}</span>
                    ))}
                  </div>
                ) : null}
                {node.doi ? (
                  <div className="mt-2 truncate rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)] px-2 py-1 text-[11px] text-[var(--pq-text-muted)]">
                    DOI: {node.doi}
                  </div>
                ) : null}
                {node.clusterLabel ? (
                  <div className="mt-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-2 py-1.5">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--pq-text)]">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: node.clusterColor || 'var(--pq-accent)' }}
                      />
                      <span className="truncate">{props.l('主题社区', 'Community')}: {node.clusterLabel}</span>
                    </div>
                    {node.clusterId && (props.onStartClusterQa || props.onCreateClusterReadingList) ? (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {props.onStartClusterQa ? (
                          <Button
                            onClick={() => props.onStartClusterQa?.(node.clusterId as string)}
                            size="sm"
                          >
                            <MessageSquare className="mr-1 h-3 w-3" /> {props.l('社区跨文献问答', 'Cluster QA')}
                          </Button>
                        ) : null}
                        {props.onCreateClusterReadingList ? (
                          <Button
                            onClick={() => props.onCreateClusterReadingList?.(node.clusterId as string)}
                            size="sm"
                          >
                            <BookOpen className="mr-1 h-3 w-3" /> {props.l('生成阅读清单', 'Reading list')}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {node.healthIssues?.length ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {node.healthIssues.map((issue) => (
                      <span
                        key={issue}
                        className="rounded bg-[color-mix(in_srgb,var(--pq-warning)_16%,transparent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]"
                      >
                        {localizeNoteHealthIssue(issue, props.l)}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    disabled={!(node.paperId || node.noteId)}
                    onClick={() => props.onOpenNode(node)}
                    className="disabled:opacity-40"
                  >
                    <ExternalLink className="mr-1 h-3.5 w-3.5" /> {props.l('打开', 'Open')}
                  </Button>
                  <Button
                    onClick={() => props.onFocusLocal(node)}
                  >
                    <Crosshair className="mr-1 h-3.5 w-3.5" /> {props.l('局部图谱', 'Local')}
                  </Button>
                  <Button
                    disabled={!(node.type === 'paper' || node.type === 'note') || Boolean(node.isAggregatedCluster)}
                    onClick={() => props.onStartQuickRelation(node)}
                    className="disabled:opacity-40"
                  >
                    <Link2 className="mr-1 h-3.5 w-3.5" /> {props.l('连线', 'Link')}
                  </Button>
                </div>
                {props.customEdges.length > 0 ? (
                  <div className="mt-3 border-t border-[var(--pq-border)] pt-2">
                    <div className="mb-1.5 text-[11px] font-semibold text-[var(--pq-text)]">
                      {props.l('自定义关系', 'Custom relations')}
                    </div>
                    <div className="space-y-1">
                      {props.customEdges.map((customEdge) => {
                        const other = nodeById.get(customEdge.source === node.id ? customEdge.target : customEdge.source);
                        return (
                          <div key={customEdge.id} className="flex items-center gap-2 rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)] px-2 py-1.5">
                            <div className="min-w-0 flex-1">
                              <button
                                type="button"
                                disabled={!other}
                                onClick={() => { if (other) props.onSelectNode(other); }}
                                className="block max-w-full truncate text-left text-[11px] font-medium text-[var(--pq-text)] hover:text-[var(--pq-accent)] disabled:hover:text-[var(--pq-text)]"
                              >
                                {customEdge.label} → {other ? displayNodeLabel(other) : customEdge.target}
                              </button>
                              {customEdge.description ? (
                                <div className="truncate text-[11px] text-[var(--pq-text-faint)]">{customEdge.description}</div>
                              ) : null}
                            </div>
                            <button
                              type="button"
                              onClick={() => void deleteRelation(customEdge)}
                              className="pq-icon-button h-6 w-6"
                              title={props.l('删除关系', 'Delete relation')}
                              aria-label={props.l('删除关系', 'Delete relation')}
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}

            {tab === 'connections' ? (
              <div className="space-y-3">
                {props.connections.length > GRAPH_INSPECTOR_CONNECTIONS_PAGE_SIZE ? (
                  <label className="pq-input flex h-8 items-center gap-1.5 rounded-[var(--pq-radius-sm)] px-2">
                    <Search className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
                    <input
                      value={connectionFilter}
                      onChange={(event) => {
                        setConnectionFilter(event.target.value);
                        setVisibleConnectionLimit(GRAPH_INSPECTOR_CONNECTIONS_PAGE_SIZE);
                      }}
                      placeholder={props.l('筛选连接...', 'Filter connections...')}
                      aria-label={props.l('筛选连接', 'Filter connections')}
                      className="min-w-0 flex-1 bg-transparent text-xs text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
                    />
                    {connectionFilter ? (
                      <button
                        type="button"
                        onClick={() => {
                          setConnectionFilter('');
                          setVisibleConnectionLimit(GRAPH_INSPECTOR_CONNECTIONS_PAGE_SIZE);
                        }}
                        aria-label={props.l('清除连接筛选', 'Clear connection filter')}
                        title={props.l('清除筛选', 'Clear filter')}
                        className="shrink-0 text-[var(--pq-text-faint)] hover:text-[var(--pq-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
                      >
                        <X className="h-3 w-3" strokeWidth={1.8} />
                      </button>
                    ) : null}
                  </label>
                ) : null}
                {groupedConnections.length === 0 ? (
                  <div className="text-[11px] text-[var(--pq-text-faint)]">
                    {normalizedFilter
                      ? props.l('没有匹配的连接。', 'No matching connections.')
                      : props.l('没有可见连接。', 'No visible connections.')}
                  </div>
                ) : (
                  <>
                    {groupedConnections.map(([type, list]) => (
                      <section key={type}>
                        <div className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--pq-text)]">
                          <span className="h-1.5 w-4 rounded-full" style={{ backgroundColor: graphEdgeSwatch(type as KnowledgeGraphEdge['type']) }} />
                          {edgeTypeLabel(type as KnowledgeGraphEdge['type'])}
                          <span className="font-normal text-[var(--pq-text-faint)]">{list.length}</span>
                        </div>
                        <div className="space-y-1">
                          {list.map(({ edge: connection, other, sharedTags }) => (
                            <div
                              key={connection.id}
                              className="rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)] px-2 py-1.5 text-left text-[11px]"
                            >
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (other) {
                                      props.onSelectNode(other);
                                    } else {
                                      props.onSelectEdge(connection);
                                    }
                                  }}
                                  className="min-w-0 flex-1 truncate text-left font-medium text-[var(--pq-text)] hover:text-[var(--pq-accent)]"
                                >
                                  {other ? displayNodeLabel(other) : (connection.source === node.id ? connection.target : connection.source)}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => props.onSelectEdge(connection)}
                                  title={props.l('查看关系详情', 'Inspect relation')}
                                  aria-label={props.l('查看关系详情', 'Inspect relation')}
                                  className="shrink-0 rounded px-1 py-0.5 text-[11px] text-[var(--pq-text-faint)] hover:bg-[var(--pq-surface)] hover:text-[var(--pq-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
                                >
                                  {directionLabel(connection, node, props.l)}
                                </button>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--pq-text-faint)]">
                                {connection.type === 'related_by_embedding' && Number.isFinite(Number(connection.similarity))
                                  ? <span>{props.l('相似度', 'Similarity')} {Number(connection.similarity).toFixed(3)}</span>
                                  : null}
                                {connection.isBridge ? (
                                  <span className="text-[var(--pq-warning)]">{props.l('桥接', 'Bridge')}</span>
                                ) : null}
                                {connection.description && connection.type !== 'related_by_embedding'
                                  ? <span className="min-w-0 truncate">{connection.description}</span>
                                  : null}
                                {sharedTags?.length ? <span className="min-w-0 truncate">#{sharedTags.slice(0, 3).join(' #')}</span> : null}
                                {Number.isFinite(Number(connection.weight))
                                  ? <span className="ml-auto shrink-0">w {Number(connection.weight).toFixed(2)}</span>
                                  : null}
                              </div>
                            </div>
                          ))}
                        </div>
                      </section>
                    ))}
                    {remainingConnectionsCount > 0 ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pq-border)] pt-2">
                        <span className="text-[11px] text-[var(--pq-text-faint)]">
                          {props.l(
                            `已显示 ${visibleConnections.length} / ${filteredConnections.length}`,
                            `Showing ${visibleConnections.length} of ${filteredConnections.length}`,
                          )}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            onClick={() => setVisibleConnectionLimit((limit) => limit + GRAPH_INSPECTOR_CONNECTIONS_PAGE_SIZE)}
                          >
                            {props.l('显示更多', 'Show more')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setVisibleConnectionLimit(filteredConnections.length)}
                          >
                            {props.l('显示全部', 'Show all')}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}

            {tab === 'stats' ? (
              <div className="space-y-2">
                <div className="rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-2)] p-2">
                  <StatRow label={props.l('度数', 'Degree')} value={node.degree ?? 0} />
                  <StatRow label={props.l('可见连接', 'Visible links')} value={totalConnectionsCount} />
                  <StatRow label={props.l('类型', 'Type')} value={localizeGraphNodeType(node.type, props.l)} />
                  {node.type === 'institution' ? (
                    <>
                      <StatRow label={props.l('类别', 'Kind')} value={localizeInstitutionKind(node.institutionKind, props.l)} />
                      <StatRow label={props.l('论文数', 'Papers')} value={node.paperCount ?? node.paperIds?.length ?? 0} />
                      <StatRow label={props.l('作者数', 'Authors')} value={node.authorCount ?? 0} />
                      {node.rorId ? <StatRow label="ROR ID" value={node.rorId} /> : null}
                    </>
                  ) : null}
                </div>
                {props.graphQuality ? (
                  <div className="rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-2)] p-2">
                    <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-[var(--pq-text)]">
                      <Info className="h-3.5 w-3.5" /> {props.l('图谱质量', 'Graph quality')}
                    </div>
                    <StatRow label={props.l('节点 / 边', 'Nodes / edges')} value={`${props.graphQuality.nodeCount} / ${props.graphQuality.edgeCount}`} />
                    <StatRow label={props.l('分量', 'Components')} value={props.graphQuality.componentCount} />
                    <StatRow label={props.l('最大度数', 'Max degree')} value={props.graphQuality.degreeMax} />
                    <StatRow label={props.l('孤立节点', 'Isolated')} value={props.graphQuality.isolatedCount} />
                    <StatRow
                      label={props.l('语义覆盖', 'Semantic coverage')}
                      value={`${props.graphQuality.semanticCoverage.indexed}/${props.graphQuality.semanticCoverage.total}`}
                    />
                    <StatRow label={props.l('Hubness (S10)', 'Hubness (S10)')} value={props.graphQuality.hubnessSkew.toFixed(2)} />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {edge ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <div className="space-y-1.5 text-xs text-[var(--pq-text-muted)]">
            <div className="flex items-center gap-2">
              <span className="w-10 shrink-0 text-[var(--pq-text-faint)]">{props.l('起点', 'From')}</span>
              {nodeById.get(edge.source) ? (
                <button
                  type="button"
                  onClick={() => props.onSelectNode(nodeById.get(edge.source) as KnowledgeGraphNode)}
                  className="min-w-0 truncate text-left text-[var(--pq-text)] hover:text-[var(--pq-accent)]"
                >
                  {displayNodeLabel(nodeById.get(edge.source) as KnowledgeGraphNode)}
                </button>
              ) : (
                <span className="min-w-0 truncate text-[var(--pq-text)]">{edge.source}</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className="w-10 shrink-0 text-[var(--pq-text-faint)]">{props.l('终点', 'To')}</span>
              {nodeById.get(edge.target) ? (
                <button
                  type="button"
                  onClick={() => props.onSelectNode(nodeById.get(edge.target) as KnowledgeGraphNode)}
                  className="min-w-0 truncate text-left text-[var(--pq-text)] hover:text-[var(--pq-accent)]"
                >
                  {displayNodeLabel(nodeById.get(edge.target) as KnowledgeGraphNode)}
                </button>
              ) : (
                <span className="min-w-0 truncate text-[var(--pq-text)]">{edge.target}</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className="w-10 shrink-0 text-[var(--pq-text-faint)]">{props.l('类型', 'Type')}</span>
              <span className="min-w-0 truncate text-[var(--pq-text)]">{edgeTypeLabel(edge.type)}</span>
            </div>
            {Number.isFinite(Number(edge.similarity)) ? (
              <div className="flex items-center gap-2">
                <span className="w-10 shrink-0 text-[var(--pq-text-faint)]">{props.l('相似度', 'Similarity')}</span>
                <span className="min-w-0 truncate text-[var(--pq-text)]">
                  {Number(edge.similarity).toFixed(4)}{props.l('（中心化）', ' (centered)')}
                </span>
              </div>
            ) : null}
            {Number.isFinite(Number(edge.weight)) ? (
              <div className="flex items-center gap-2">
                <span className="w-10 shrink-0 text-[var(--pq-text-faint)]">{props.l('权重', 'Weight')}</span>
                <span className="min-w-0 truncate text-[var(--pq-text)]">{Number(edge.weight).toFixed(2)}</span>
              </div>
            ) : null}
          </div>

          {edge.isBridge || edge.explanation ? (
            <div className="mt-3 space-y-1.5 rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-2)] p-2 text-[11px]">
              <div className="flex items-center justify-between font-semibold text-[var(--pq-text)]">
                <span>{props.l('关联解释', 'Relation evidence')}</span>
                {edge.isBridge ? (
                  <span className="rounded bg-[color-mix(in_srgb,var(--pq-warning)_16%,transparent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]">
                    {props.l('跨主题桥接', 'Cross-topic bridge')}
                  </span>
                ) : null}
              </div>
              {edge.explanation?.sharedCategories?.length ? (
                <div className="text-[var(--pq-text-muted)]">
                  <span className="text-[var(--pq-text-faint)]">{props.l('共享分类：', 'Shared collections: ')}</span>
                  {edge.explanation.sharedCategories.join(' · ')}
                </div>
              ) : null}
              {edge.explanation?.sharedTags?.length ? (
                <div className="flex flex-wrap items-center gap-1">
                  <span className="text-[var(--pq-text-faint)]">{props.l('共享标签：', 'Shared tags: ')}</span>
                  {edge.explanation.sharedTags.map((tag) => (
                    <span key={tag} className="rounded bg-[var(--pq-bg-secondary)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">#{tag}</span>
                  ))}
                </div>
              ) : null}
              {edge.explanation?.sharedKeywords?.length ? (
                <div className="text-[var(--pq-text-muted)]">
                  <span className="text-[var(--pq-text-faint)]">{props.l('共同主题词：', 'Shared keywords: ')}</span>
                  {edge.explanation.sharedKeywords.join(', ')}
                </div>
              ) : null}
              {edge.explanation?.sharedCitations?.length ? (
                <div>
                  <div className="mb-1 text-[var(--pq-text-faint)]">{props.l('共同引文：', 'Shared citations:')}</div>
                  <div className="space-y-1">
                    {edge.explanation.sharedCitations.map((citation) => {
                      const citedNode = nodeById.get(`paper:${citation.paperId}`) ?? nodeById.get(citation.paperId);
                      return (
                        <button
                          key={citation.paperId}
                          type="button"
                          disabled={!citedNode}
                          onClick={() => { if (citedNode) props.onSelectNode(citedNode); }}
                          className="block w-full truncate rounded bg-[var(--pq-bg-secondary)] px-2 py-1 text-left text-[11px] text-[var(--pq-text)] hover:text-[var(--pq-accent)] disabled:opacity-60"
                        >
                          {citation.title}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {props.edgeEdit ? (
            <div className="mt-3 space-y-2">
              <input
                value={props.edgeEdit.label}
                maxLength={80}
                aria-label={props.l('关系名', 'Relation label')}
                onChange={(event) => props.onEdgeEditChange({ ...props.edgeEdit as GraphEdgeEditState, label: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !isImeComposing(event)) {
                    event.preventDefault();
                    if (!props.edgeEdit?.working && props.edgeEdit?.label.trim()) {
                      props.onSaveEdgeEdit();
                    }
                  }
                }}
                placeholder={props.l('关系名（最多 80 字）', 'Relation label (max 80 chars)')}
                className="h-8 w-full rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2 text-xs text-[var(--pq-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
              />
              <textarea
                value={props.edgeEdit.description}
                maxLength={2000}
                aria-label={props.l('关系说明', 'Relation description')}
                onChange={(event) => props.onEdgeEditChange({ ...props.edgeEdit as GraphEdgeEditState, description: event.target.value })}
                placeholder={props.l('说明（最多 2000 字）', 'Description (max 2000 chars)')}
                className="min-h-14 w-full resize-none rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2 py-2 text-xs leading-5 text-[var(--pq-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
              />
              <label className="flex items-center gap-2 text-xs text-[var(--pq-text-muted)]">
                {props.l('权重', 'Weight')}
                <input
                  type="range"
                  min={0.1}
                  max={1}
                  step={0.01}
                  aria-label={props.l('关系权重', 'Relation weight')}
                  value={props.edgeEdit.weight}
                  onChange={(event) => props.onEdgeEditChange({ ...props.edgeEdit as GraphEdgeEditState, weight: Number(event.target.value) })}
                  className="flex-1 accent-[var(--pq-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
                />
                <span className="w-10 text-right tabular-nums text-[var(--pq-text)]">{props.edgeEdit.weight.toFixed(2)}</span>
              </label>
              <Button
                disabled={props.edgeEdit.working || !props.edgeEdit.label.trim()}
                onClick={props.onSaveEdgeEdit}
                className="w-full justify-center disabled:opacity-40"
              >
                {props.edgeEdit.working ? props.l('保存中...', 'Saving...') : props.l('保存关系修改', 'Save relation changes')}
              </Button>
            </div>
          ) : edge.description ? (
            <p className="mt-3 line-clamp-4 rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)] px-2 py-2 text-xs leading-5 text-[var(--pq-text-muted)]">
              {edge.description}
            </p>
          ) : null}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {nodeById.get(edge.source) ? (
              <Button onClick={() => props.onFocusEdgeNode(nodeById.get(edge.source) as KnowledgeGraphNode)}>
                {props.l('定位起点', 'Focus From')}
              </Button>
            ) : null}
            {nodeById.get(edge.target) ? (
              <Button onClick={() => props.onFocusEdgeNode(nodeById.get(edge.target) as KnowledgeGraphNode)}>
                {props.l('定位终点', 'Focus To')}
              </Button>
            ) : null}
            {edge.type === 'custom_relation' ? (
              <Button
                onClick={() => void deleteRelation(edge)}
                className="text-[var(--pq-danger)]"
              >
                {props.l('删除', 'Delete')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </aside>
  );
}
