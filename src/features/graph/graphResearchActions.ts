import type { KnowledgeGraphEdge, KnowledgeGraphNode, KnowledgeGraphSnapshot } from '../../types/knowledgeGraph';
import type { DocumentChatSession } from '../../types/reader';

export const GRAPH_GLOBAL_QA_MAX_PAPERS = 50;

export function extractPaperIdFromNodeId(nodeId: string): string {
  const normalized = String(nodeId || '').trim();
  if (normalized.startsWith('paper:')) {
    return normalized.slice('paper:'.length).trim();
  }
  return normalized;
}

export function collectClusterPaperNodes(
  snapshot: KnowledgeGraphSnapshot | null | undefined,
  clusterId: string,
): KnowledgeGraphNode[] {
  if (!snapshot || !clusterId) return [];
  return snapshot.nodes.filter(
    (node) => node.type === 'paper' && !node.isAggregatedCluster && node.clusterId === clusterId,
  );
}

export function collectNeighborhoodPaperNodes(
  snapshot: KnowledgeGraphSnapshot | null | undefined,
  centerNodeId: string,
  edges?: KnowledgeGraphEdge[],
  maxDepth = 1,
): KnowledgeGraphNode[] {
  if (!snapshot || !centerNodeId) return [];
  const depthLimit = Math.max(1, Math.trunc(Number(maxDepth) || 1));
  const edgePool = edges ?? snapshot.edges;
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  if (!nodeById.has(centerNodeId)) return [];

  const adjacency = new Map<string, string[]>();
  for (const edge of edgePool) {
    if (!edge.source || !edge.target || edge.source === edge.target) continue;
    const fromSource = adjacency.get(edge.source) ?? [];
    fromSource.push(edge.target);
    adjacency.set(edge.source, fromSource);
    const fromTarget = adjacency.get(edge.target) ?? [];
    fromTarget.push(edge.source);
    adjacency.set(edge.target, fromTarget);
  }

  const visited = new Set<string>([centerNodeId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: centerNodeId, depth: 0 }];
  const paperNodesByPaperId = new Map<string, KnowledgeGraphNode>();

  const recordNodePapers = (node: KnowledgeGraphNode | undefined) => {
    if (!node) return;
    if (node.type === 'paper' && !node.isAggregatedCluster) {
      const rawPaperId = extractPaperIdFromNodeId(node.paperId || node.id);
      if (rawPaperId && !paperNodesByPaperId.has(rawPaperId)) {
        paperNodesByPaperId.set(rawPaperId, node);
      }
      return;
    }
    if (node.type === 'institution' && Array.isArray(node.paperIds)) {
      for (const candidateId of node.paperIds) {
        const rawPaperId = extractPaperIdFromNodeId(candidateId);
        if (!rawPaperId || paperNodesByPaperId.has(rawPaperId)) continue;
        const existingPaperNode = nodeById.get(`paper:${rawPaperId}`) ?? nodeById.get(rawPaperId);
        if (existingPaperNode && existingPaperNode.type === 'paper' && !existingPaperNode.isAggregatedCluster) {
          paperNodesByPaperId.set(rawPaperId, existingPaperNode);
        } else {
          paperNodesByPaperId.set(rawPaperId, {
            id: `paper:${rawPaperId}`,
            type: 'paper',
            paperId: rawPaperId,
            label: `${node.label} · ${rawPaperId}`,
            subtitle: node.label,
            degree: node.degree,
          });
        }
      }
    }
  };

  while (queue.length > 0) {
    const current = queue.shift() as { id: string; depth: number };
    recordNodePapers(nodeById.get(current.id));
    if (current.depth >= depthLimit) continue;
    for (const neighborId of adjacency.get(current.id) ?? []) {
      if (visited.has(neighborId)) continue;
      visited.add(neighborId);
      queue.push({ id: neighborId, depth: current.depth + 1 });
    }
  }

  return Array.from(paperNodesByPaperId.values());
}

export function buildGraphGlobalQaSession(params: {
  topicTitle: string;
  paperNodes: KnowledgeGraphNode[];
  isEnglish: boolean;
  presetId?: string | null;
}): {
  session: DocumentChatSession;
  paperIds: string[];
  initialPrompt: string;
  truncatedCount: number;
} | null {
  const uniquePaperIds: string[] = [];
  const seen = new Set<string>();
  for (const node of params.paperNodes) {
    if (node.type !== 'paper' || node.isAggregatedCluster) continue;
    const rawPaperId = extractPaperIdFromNodeId(node.id);
    if (!rawPaperId || seen.has(rawPaperId)) continue;
    seen.add(rawPaperId);
    uniquePaperIds.push(rawPaperId);
  }
  if (uniquePaperIds.length === 0) return null;

  const limitedIds = uniquePaperIds.slice(0, GRAPH_GLOBAL_QA_MAX_PAPERS);
  const truncatedCount = Math.max(0, uniquePaperIds.length - limitedIds.length);
  const title = params.isEnglish
    ? `${params.topicTitle} · Cross-Paper QA (${limitedIds.length})`
    : `${params.topicTitle} · 跨文献问答（${limitedIds.length}篇）`;
  const now = Date.now();
  const session: DocumentChatSession = {
    id: crypto.randomUUID(),
    title,
    createdAt: now,
    updatedAt: now,
    messages: [],
    scopeType: 'global',
    workspaceId: null,
    ragScopeMode: 'selected',
    ragScopePaperIds: limitedIds,
    presetId: params.presetId ?? null,
  };
  const initialPrompt = params.isEnglish
    ? `Synthesize the core research questions, methods, key findings, and open gaps across these ${limitedIds.length} papers on "${params.topicTitle}". Cite specific papers.`
    : `请基于「${params.topicTitle}」中的这 ${limitedIds.length} 篇文献，对比梳理核心研究问题、方法路线、关键结论与尚未解决的局限，并给出明确文献出处。`;
  return {
    session,
    paperIds: limitedIds,
    initialPrompt,
    truncatedCount,
  };
}

export function buildTopicReadingListNote(params: {
  topicTitle: string;
  paperNodes: KnowledgeGraphNode[];
  isEnglish: boolean;
  summaryText?: string;
}): {
  title: string;
  content: string;
  tags: string[];
  linkedPaperIds: string[];
} | null {
  const uniqueNodes: KnowledgeGraphNode[] = [];
  const seen = new Set<string>();
  for (const node of params.paperNodes) {
    if (node.type !== 'paper' || node.isAggregatedCluster) continue;
    const paperId = extractPaperIdFromNodeId(node.id);
    if (!paperId || seen.has(paperId)) continue;
    seen.add(paperId);
    uniqueNodes.push(node);
  }
  if (uniqueNodes.length === 0) return null;

  const normalizeProgressPercent = (value: unknown): number => {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    const pct = raw <= 1 ? Math.round(raw * 100) : Math.round(raw);
    return Math.max(0, Math.min(100, pct));
  };

  // Order recommended reading list: unread/lower progress high-degree foundational or recent papers first
  const sorted = [...uniqueNodes].sort((a, b) => {
    const progA = normalizeProgressPercent(a.readingProgress);
    const progB = normalizeProgressPercent(b.readingProgress);
    if ((progA < 95) !== (progB < 95)) return progA < 95 ? -1 : 1;
    const degDiff = (b.degree ?? 0) - (a.degree ?? 0);
    if (degDiff !== 0) return degDiff;
    return (Number(b.year) || 0) - (Number(a.year) || 0);
  });

  const tagCounts = new Map<string, number>();
  for (const node of sorted) {
    for (const tag of node.tags ?? []) {
      const clean = String(tag || '').trim();
      if (!clean) continue;
      tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 1);
    }
  }
  const topTags = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([tag]) => tag);

  const noteTitle = params.isEnglish
    ? `Reading List: ${params.topicTitle}`
    : `主题阅读清单：${params.topicTitle}`;

  const lines: string[] = [`# ${noteTitle}`, ''];
  if (params.summaryText) {
    lines.push(params.summaryText, '');
  }
  lines.push(
    params.isEnglish
      ? `Total papers: **${sorted.length}**`
      : `共纳入文献：**${sorted.length}** 篇`,
    '',
  );
  if (topTags.length > 0) {
    lines.push(
      params.isEnglish
        ? `Core keywords/tags: ${topTags.map((tag) => `\`${tag}\``).join(', ')}`
        : `高频主题标签：${topTags.map((tag) => `\`${tag}\``).join('、')}`,
      '',
    );
  }
  lines.push(params.isEnglish ? '## Recommended Reading Order' : '## 建议阅读清单');

  sorted.forEach((node, index) => {
    const progress = normalizeProgressPercent(node.readingProgress);
    const checked = progress >= 95 ? 'x' : ' ';
    const yearLabel = node.year ? String(node.year) : params.isEnglish ? 'n.d.' : '年份未知';
    const ragBadge = node.ragStatus === 'ready'
      ? (params.isEnglish ? 'RAG Ready' : 'RAG 就绪')
      : (params.isEnglish ? 'Unindexed' : '未索引');
    const doiPart = node.doi ? ` | DOI: \`${node.doi}\`` : '';
    const subtitlePart = node.subtitle ? ` — ${node.subtitle}` : '';
    lines.push(
      `- [${checked}] **${index + 1}. ${node.label}** (${yearLabel}${subtitlePart}) — ${progress}% | ${ragBadge}${doiPart}`,
    );
  });

  lines.push(
    '',
    params.isEnglish ? '## Cross-Paper Synthesis Notes' : '## 跨文献综述与对比笔记',
    params.isEnglish
      ? '- Research gap & shared methodology:\n- Contradictory findings / open questions:'
      : '- 共同研究主线与方法对比：\n- 关键分歧与待验证问题：',
  );

  return {
    title: noteTitle,
    content: lines.join('\n'),
    tags: Array.from(new Set([params.isEnglish ? 'reading-list' : '阅读清单', ...topTags])),
    linkedPaperIds: sorted.map((node) => extractPaperIdFromNodeId(node.id)),
  };
}
