import { useLayoutEffect, useRef } from 'react';
// B7.2: lightweight pointer tooltip (not the native title element).

import type {
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
} from '../../types/knowledgeGraph.ts';
import {
  graphEdgeSwatch,
  localizeGraphNodeType,
  localizeInstitutionKind,
  localizeNoteHealthIssue,
} from './graphPresentation.ts';
import type { GraphHoverPayload } from './graphEvents.ts';

export interface GraphTooltipProps {
  hover: GraphHoverPayload | null;
  nodeById: ReadonlyMap<string, KnowledgeGraphNode>;
  displayNodeLabel: (node: Pick<KnowledgeGraphNode, 'type' | 'label'>) => string;
  edgeTypeLabel: (type: KnowledgeGraphEdge['type']) => string;
  ragStatusLabel: (status: KnowledgeGraphNode['ragStatus']) => string;
  l: (zh: string, en: string) => string;
  containerWidth: number;
}

const TOOLTIP_WIDTH = 260;


export function GraphTooltip(props: GraphTooltipProps) {
  const { hover, l } = props;
  const tooltip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = tooltip.current;
    const canvas = element?.parentElement;
    if (!element || !canvas || !hover) return;
    const position = () => {
      const height = element.offsetHeight;
      const above = hover.y - height - 12;
      const preferredTop = above >= 8 ? above : hover.y + 12;
      element.style.top = `${Math.max(8, Math.min(preferredTop, canvas.clientHeight - height - 8))}px`;
      element.style.left = `${Math.max(8, Math.min(hover.x + 14, canvas.clientWidth - element.offsetWidth - 8))}px`;
    };
    position();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(position);
    observer.observe(element);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [hover]);
  if (!hover) return null;

  const left = Math.max(8, Math.min(hover.x + 14, Math.max(8, props.containerWidth - TOOLTIP_WIDTH - 8)));


  if (hover.kind === 'node' && hover.node) {
    const node = hover.node;
    return (
      <div
        className="pointer-events-none absolute z-30 w-[260px] rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2.5 py-2 text-[11px] leading-4 text-[var(--pq-text-muted)] shadow-[var(--pq-shadow-float)]"
        ref={tooltip}
        style={{ left, maxWidth: 'calc(100% - 16px)', maxHeight: 'calc(100% - 16px)', overflow: 'hidden' }}
      >
        <div className="mb-1 flex items-center gap-1.5">
          <span className="rounded bg-[var(--pq-bg-secondary)] px-1 py-0.5 text-[11px] text-[var(--pq-text-faint)]">
            {localizeGraphNodeType(node.type, l)}
          </span>
          <span className="min-w-0 flex-1 truncate font-semibold text-[var(--pq-text)]">{props.displayNodeLabel(node)}</span>
        </div>
        {node.subtitle ? <div className="line-clamp-2">{node.subtitle}</div> : null}
        {node.clusterLabel ? (
          <div className="mt-1 flex items-center gap-1 truncate text-[11px] text-[var(--pq-text-muted)]">
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: node.clusterColor || 'var(--pq-accent)' }}
            />
            <span className="truncate">{l('社区', 'Community')}: {node.clusterLabel}</span>
          </div>
        ) : null}
        {node.categoryNames?.length ? (
          <div className="mt-1 line-clamp-1 text-[11px] text-[var(--pq-text-muted)]">{node.categoryNames.join(' · ')}</div>
        ) : null}
        {node.tags?.length ? (
          <div className="mt-0.5 line-clamp-1 text-[11px] text-[var(--pq-text-faint)]">#{node.tags.slice(0, 5).join(' #')}</div>
        ) : null}
        {node.healthIssues?.length ? (
          <div className="mt-0.5 line-clamp-1 text-[11px] text-[var(--pq-warning)]">
            {node.healthIssues.map((issue) => localizeNoteHealthIssue(issue, l)).join(' · ')}
          </div>
        ) : null}
        {node.type === 'institution' ? (
          <>
            <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--pq-text-muted)]">
              <span>{localizeInstitutionKind(node.institutionKind, l)}</span>
              {node.rorId ? <span className="truncate">ROR: {node.rorId}</span> : null}
            </div>
            <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--pq-text-faint)]">
              <span>{l('论文', 'Papers')} {node.paperCount ?? node.paperIds?.length ?? 0}</span>
              <span>{l('作者', 'Authors')} {node.authorCount ?? 0}</span>
              <span>{l('度数', 'Degree')} {node.degree ?? 0}</span>
            </div>
          </>
        ) : (
          <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--pq-text-faint)]">
            {node.year ? <span>{node.year}</span> : null}
            <span>{l('度数', 'Degree')} {node.degree ?? 0}</span>
            {node.type === 'paper' ? <span>{l('阅读', 'Read')} {Math.round((node.readingProgress ?? 0) * 100)}%</span> : null}
            {node.ragStatus ? <span>RAG {props.ragStatusLabel(node.ragStatus)}</span> : null}
          </div>
        )}
      </div>
    );
  }

  if (hover.kind === 'edge' && hover.edge) {
    const edge = hover.edge;
    const source = props.nodeById.get(edge.source);
    const target = props.nodeById.get(edge.target);
    return (
      <div
        className="pointer-events-none absolute z-30 w-[260px] rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2.5 py-2 text-[11px] leading-4 text-[var(--pq-text-muted)] shadow-[var(--pq-shadow-float)]"
        ref={tooltip}
        style={{ left, maxWidth: 'calc(100% - 16px)', maxHeight: 'calc(100% - 16px)', overflow: 'hidden' }}
      >
        <div className="mb-1 flex items-center gap-1.5">
          <span className="h-0.5 w-5 rounded-full" style={{ backgroundColor: graphEdgeSwatch(edge.type) }} />
          <span className="min-w-0 flex-1 truncate font-semibold text-[var(--pq-text)]">{props.edgeTypeLabel(edge.type)}</span>
        </div>
        <div className="truncate">
          {source ? props.displayNodeLabel(source) : edge.source}
          {' → '}
          {target ? props.displayNodeLabel(target) : edge.target}
        </div>
        <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-[var(--pq-text-faint)]">
          {Number.isFinite(Number(edge.similarity)) ? (
            <span>{l('相似度', 'Similarity')} {Number(edge.similarity).toFixed(3)}{l('（中心化）', ' (centered)')}</span>
          ) : null}
          {Number.isFinite(Number(edge.weight)) ? <span>w {Number(edge.weight).toFixed(2)}</span> : null}
          {edge.isBridge ? <span className="text-[var(--pq-warning)]">{l('跨主题桥接', 'Bridge')}</span> : null}
          {edge.type === 'paper_cites_paper' ? <span>{l('引用，不代表相似', 'Citation, not similarity')}</span> : null}
          {edge.type === 'related_by_embedding' ? <span>{l('相似，不代表引用', 'Similarity, not citation')}</span> : null}
          {(edge.type === 'co_author_institution' || edge.type === 'cites_institution') && edge.label ? (
            <span>{edge.label}</span>
          ) : null}
        </div>
        {(edge.type === 'co_author_institution' || edge.type === 'cites_institution') && edge.description ? (
          <div className="mt-1 line-clamp-2 text-[11px] text-[var(--pq-text-muted)]">{edge.description}</div>
        ) : null}
        {edge.explanation && (
          edge.explanation.sharedTags?.length
          || edge.explanation.sharedCategories?.length
          || edge.explanation.sharedKeywords?.length
          || edge.explanation.sharedCitations?.length
        ) ? (
          <div className="mt-1 line-clamp-2 text-[11px] text-[var(--pq-text-muted)]">
            {[
              edge.explanation.sharedTags?.length
                ? `#${edge.explanation.sharedTags.slice(0, 2).join(' #')}`
                : '',
              edge.explanation.sharedCategories?.length
                ? edge.explanation.sharedCategories.slice(0, 2).join(' / ')
                : '',
              edge.explanation.sharedKeywords?.length
                ? edge.explanation.sharedKeywords.slice(0, 3).join(', ')
                : '',
              edge.explanation.sharedCitations?.length
                ? l(`共引 ${edge.explanation.sharedCitations.length} 篇`, `${edge.explanation.sharedCitations.length} shared citations`)
                : '',
            ].filter(Boolean).join(' · ')}
          </div>
        ) : null}
      </div>
    );
  }

  return null;
}
