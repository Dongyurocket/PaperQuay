'use strict';

const stringProperty = { type: 'string' };
const booleanProperty = { type: 'boolean' };
const paperRefProperty = { type: 'string', description: '文献短编号 P1 或真实 paperId。current 范围可省略。' };
const TOOL_SPECS = [
  ['search_evidence', '检索文献证据，返回可引用的 [Sn]、页码、检索通道与文本。', {
    query: stringProperty, mode: { type: 'string', enum: ['hybrid', 'keyword'], default: 'hybrid' },
    paperRefs: { type: 'array', items: stringProperty }, limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
  }, ['query']],
  ['get_paper_outline', '读取文献章节目录和页码。', {
    paperRef: paperRefProperty, maxDepth: { type: 'integer', minimum: 1, maximum: 4, default: 3 },
  }, []],
  ['read_paper_pages', '按顺序读取正文，每次最多 3 页。', {
    paperRef: paperRefProperty, pageStart: { type: 'integer', minimum: 1 }, pageEnd: { type: 'integer', minimum: 1 },
    sourceType: { type: 'string', enum: ['auto', 'mineru-markdown', 'pdf-text'], default: 'auto' },
  }, ['pageStart']],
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

function getToolDefinitions({
  scopeMode = 'current',
  includeNotes = true,
  includeFigure = true,
  includeGraph = true,
} = {}) {
  return TOOL_SPECS.filter(([name]) => {
    if (scopeMode === 'current' && name === 'list_scope_papers') return false;
    if (name === 'get_paper_graph_neighbors' && (scopeMode !== 'library' || includeGraph === false)) return false;
    if (name === 'search_notes_and_annotations' && includeNotes === false) return false;
    if (name === 'read_paper_figure' && includeFigure === false) return false;
    return true;
  }).map(([name, description, properties, required]) => ({
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
  }));
}

function isQaRetrievalToolName(name) {
  return TOOL_SPECS.some(([toolName]) => toolName === name);
}

module.exports = { getToolDefinitions, isQaRetrievalToolName };
