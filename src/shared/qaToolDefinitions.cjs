'use strict';

const stringProperty = { type: 'string' };
const booleanProperty = { type: 'boolean' };
const paperRefProperty = { type: 'string', description: '文献短编号 P1 或真实 paperId。current 范围可省略。' };
const LONG_DOC_TOOL_NAMES = Object.freeze(['read_section', 'list_paper_figures_and_tables']);
const LONG_DOC_TOOL_SET = new Set(LONG_DOC_TOOL_NAMES);
/** @type {Array<[string, string, Record<string, any>, string[]]>} */
const TOOL_SPECS = [
  ['search_evidence', '检索文献证据，返回可引用的 [Sn]、页码、检索通道与文本；可选按页码区间或章节节点缩小检索范围。', {
    query: stringProperty, mode: { type: 'string', enum: ['hybrid', 'keyword'], default: 'hybrid' },
    paperRefs: { type: 'array', items: stringProperty }, limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
    pageStart: { type: 'integer', minimum: 1, description: '可选 1-based 起始页码过滤。' },
    pageEnd: { type: 'integer', minimum: 1, description: '可选 1-based 结束页码过滤。' },
    nodeId: { type: 'string', description: '可选大纲节点 nodeId，将检索限定在该章节节点范围内。' },
    sectionPathPrefix: { type: 'string', description: '可选章节路径前缀（如 "3. Methods > 3.2"）限定检索范围。' },
  }, ['query']],
  ['get_paper_outline', '分页读取文献章节目录树、页码区间与节点元信息。长文档建议先以 maxDepth: 2 浏览顶层结构，再按 parentNodeId/offset/query 展开。', {
    paperRef: paperRefProperty,
    maxDepth: { type: 'integer', minimum: 1, maximum: 6, default: 3 },
    parentNodeId: { type: 'string', description: '可选父节点 nodeId，仅列出该节点下的直接子节点。' },
    offset: { type: 'integer', minimum: 0, default: 0, description: '分页起始偏移量。' },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 40, description: '每页最多返回的节点数（1–100）。' },
    query: { type: 'string', description: '可选标题过滤词（不区分大小写，支持中文子串）。' },
  }, []],
  ['read_paper_pages', '按顺序读取正文，普通论文每次 1–3 页，长文档最多 5 页。', {
    paperRef: paperRefProperty, pageStart: { type: 'integer', minimum: 1 }, pageEnd: { type: 'integer', minimum: 1 },
    sourceType: { type: 'string', enum: ['auto', 'mineru-markdown', 'pdf-text'], default: 'auto' },
  }, ['pageStart']],
  ['read_section', '按大纲节点 nodeId 顺序分页读取完整章节内容，返回可引用的 [Sn] 证据句柄。', {
    paperRef: paperRefProperty,
    nodeId: { type: 'string', description: '目标章节大纲节点 nodeId（由 get_paper_outline 返回）。' },
    offsetChunks: { type: 'integer', minimum: 0, default: 0, description: '章节内分块分页起始偏移量。' },
    maxTokens: { type: 'integer', minimum: 500, maximum: 8000, default: 3600, description: '本次读取的最大 token 预算（500–8000）。' },
  }, ['nodeId']],
  ['list_paper_figures_and_tables', '列出文献中的图表与表格目录（含 blockId、页码、类型与图注），便于先定位目标再调用 read_paper_figure。', {
    paperRef: paperRefProperty,
    keyword: { type: 'string', description: '可选图注/标签过滤关键词（不区分大小写）。' },
    pageStart: { type: 'integer', minimum: 1, description: '可选 1-based 起始页码过滤。' },
    pageEnd: { type: 'integer', minimum: 1, description: '可选 1-based 结束页码过滤。' },
    kinds: { type: 'array', items: { type: 'string', enum: ['figure', 'table', 'chart', 'image'] }, description: '可选类型过滤列表。' },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '最多返回条目数（1–50）。' },
  }, []],
  ['expand_chunk_context', '通过 S2 等证据编号读取相邻切片。', {
    citationId: stringProperty, before: { type: 'integer', minimum: 0, maximum: 4, default: 2 },
    after: { type: 'integer', minimum: 0, maximum: 4, default: 2 },
  }, ['citationId']],
  ['lookup_references', '查阅文献参考条目及其文库、当前问答范围状态。', {
    paperRef: paperRefProperty, query: stringProperty, limit: { type: 'integer', minimum: 1, maximum: 15, default: 8 },
  }, []],
  ['list_scope_papers', '列出本次问答范围内允许检索的文献。', {
    query: stringProperty, author: stringProperty, yearFrom: { type: 'integer' }, yearTo: { type: 'integer' },
    categoryId: stringProperty, limit: { type: 'integer', minimum: 1, maximum: 15, default: 8 },
  }, []],
  ['read_paper_figure', '读取论文图表或表格的图注、解析表格正文与元信息；视觉模型按需附带图片（单问最多 2 张）。', {
    paperRef: paperRefProperty,
    blockId: { type: 'string', description: 'MinerU 块编号，如 page-3-block-2。' },
    pageNumber: { type: 'integer', minimum: 1, description: '1-based 页码，未提供 blockId 时按页定位首个图表/表格。' },
    includeImage: { type: 'boolean', default: false, description: '仅当需要看图且当前模型支持视觉时设为 true。' },
  }, []],
  ['search_notes_and_annotations', '检索当前允许范围内的用户笔记与 PDF 批注/高亮，返回独立标识 [N1]/[ANN1]（用户笔记不等同于论文原文结论）。', {
    query: stringProperty,
    paperRef: paperRefProperty,
    kind: { type: 'string', enum: ['all', 'notes', 'annotations'], default: 'all' },
    limit: { type: 'integer', minimum: 1, maximum: 15, default: 8 },
  }, []],
  ['get_paper_graph_neighbors', '在全库（library）范围内查询某篇文献的本地知识图谱邻域（引用、语义相似、自定义关系、合著者与关联笔记），纯只读无落盘。', {
    paperRef: paperRefProperty,
    includeCitations: { ...booleanProperty, default: true },
    includeSemantic: { ...booleanProperty, default: true },
    includeCustomRelations: { ...booleanProperty, default: true },
    includeCoAuthors: { ...booleanProperty, default: true },
    includeNotes: { ...booleanProperty, default: false },
    limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
  }, ['paperRef']],
];

/**
 * @param {{
 *   scopeMode?: string;
 *   includeNotes?: boolean;
 *   includeFigure?: boolean;
 *   includeGraph?: boolean;
 *   includeLongDocTools?: boolean;
 *   isLongDocument?: boolean;
 *   outlinePreferred?: boolean;
 *   pageCount?: number | null;
 * }} [options]
 */
function getToolDefinitions({
  scopeMode = 'current',
  includeNotes = true,
  includeFigure = true,
  includeGraph = true,
  includeLongDocTools = undefined,
  isLongDocument = false,
  outlinePreferred = false,
  pageCount = null,
} = {}) {
  const numericPageCount = Number(pageCount);
  const showLongDocTools = includeLongDocTools === true
    || (includeLongDocTools !== false && (
      isLongDocument === true
      || outlinePreferred === true
      || (Number.isFinite(numericPageCount) && numericPageCount >= 25)
    ));
  return TOOL_SPECS.filter(([name]) => {
    if (scopeMode === 'current' && name === 'list_scope_papers') return false;
    if (name === 'get_paper_graph_neighbors' && (scopeMode !== 'library' || includeGraph === false)) return false;
    if (name === 'search_notes_and_annotations' && includeNotes === false) return false;
    if ((name === 'read_paper_figure' || name === 'list_paper_figures_and_tables') && includeFigure === false) return false;
    if (LONG_DOC_TOOL_SET.has(name) && !showLongDocTools) return false;
    return true;
  }).map(([name, description, properties, required]) => ({
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
  }));
}

function isQaRetrievalToolName(name) {
  return TOOL_SPECS.some(([toolName]) => toolName === name);
}

module.exports = { getToolDefinitions, isQaRetrievalToolName, LONG_DOC_TOOL_NAMES };
