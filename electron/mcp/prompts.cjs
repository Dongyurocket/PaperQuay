'use strict';

const PROMPTS = Object.freeze([
  { name: 'paperquay_xray_paper', description: '对本地论文做有锚点的结构化精读。', arguments: [{ name: 'paperId', description: '本地论文 ID', required: true }, { name: 'focus', description: '可选关注问题', required: false }] },
  { name: 'paperquay_build_paper_card', description: '基于原文证据整理并可选择保存论文卡。', arguments: [{ name: 'paperId', description: '本地论文 ID', required: true }, { name: 'saveToNote', description: '是否保存为笔记', required: false }] },
  { name: 'paperquay_mece_synthesis', description: '围绕主题比较本地多篇文献。', arguments: [{ name: 'topic', description: '综合主题', required: true }, { name: 'paperIds', description: '可选论文 ID 列表', required: false }, { name: 'categoryId', description: '可选分类 ID', required: false }] },
  { name: 'paperquay_forensic_audit', description: '对论文主张和图表进行一致性审计。', arguments: [{ name: 'paperId', description: '本地论文 ID', required: true }, { name: 'focusClaims', description: '可选待审主张', required: false }] },
  { name: 'paperquay_idea_stress_test', description: '用本地库反例与替代解释压力测试研究想法。', arguments: [{ name: 'ideaSummary', description: '想法摘要', required: true }, { name: 'categoryId', description: '可选分类 ID', required: false }] },
  { name: 'paperquay_prepare_evidence_packet', description: '整理带定位、证据等级和缺口的证据交接包。', arguments: [{ name: 'researchQuestion', description: '研究问题', required: true }, { name: 'paperIds', description: '可选论文 ID 列表', required: false }, { name: 'citationStyle', description: '可选引文样式', required: false }] },
  { name: 'paperquay_lineage_graph', description: '围绕课题组、引文枢纽与方法继承构建学术谱系图谱。', arguments: [{ name: 'topic', description: '聚焦主题、学科方向或“全库”', required: true }, { name: 'categoryId', description: '可选限定分类 ID', required: false }, { name: 'focusAuthors', description: '可选重点关注的学者或课题组名称', required: false }] },
]);

const TEMPLATES = Object.freeze({
  paperquay_xray_paper: (a) => `请对论文 ${a.paperId} 做结构化精读。${a.focus ? `优先关注：${a.focus}。` : ''}先调用 get_paper_brief 与 get_paper_outline，再调用 list_paper_figures_and_tables、read_paper_content(blockId/around)、read_paper_figure 和 list_annotations。区分原文、用户笔记与分析；每条关键证据记录页码/blockId 和 locatorState（page-grounded、structure-grounded 或 source-limited）。aiSummary 仅作导航。`,
  paperquay_build_paper_card: (a) => `为论文 ${a.paperId} 构建 paper-card：先 get_paper_brief/get_paper_outline，再围绕关键证据读取正文与图表。填写问题、方法、结果、局限和我的判断，逐项保留页码/blockId、locatorState，区分原文与分析；aiSummary 不能充当证据。${String(a.saveToNote).toLowerCase() === 'true' ? '查重后用 create_note 创建 pageKind=paper-card，写后回读。' : '仅返回草稿，不写入笔记。'}`,
  paperquay_mece_synthesis: (a) => `围绕“${a.topic}”综合本地文献。${a.paperIds ? `候选范围：${a.paperIds}。` : ''}${a.categoryId ? `分类：${a.categoryId}。` : ''}使用 get_papers_brief、search_knowledge_base(paperIds)、get_paper_graph_neighbors、list_paper_references 建矩阵。披露检索/跳过范围，标明不可比工况；结论逐项保留 locatorState 与页码/blockId，不宣称本地检索穷尽外部文献。`,
  paperquay_forensic_audit: (a) => `审计论文 ${a.paperId}。${a.focusClaims ? `重点主张：${a.focusClaims}。` : ''}用 get_paper_brief、read_paper_content、list_paper_figures_and_tables、read_paper_figure 回查上下文。核算术、量纲、正文图表一致性、相关与因果、不显著与等价及替代解释。逐项给位置、严重度与限制，标 locatorState；没有独立隔离子代理时明确写“未进行盲审”。`,
  paperquay_idea_stress_test: (a) => `压力测试研究想法：${a.ideaSummary}。${a.categoryId ? `本地分类范围：${a.categoryId}。` : ''}先检查致命缺陷，再用 search_knowledge_base 与 get_papers_brief 查本地反例和相近研究。区分观察、问题、假设、机制、估计量、预测、替代解释、阴性对照和证据。列出可反驳预测、竞争解释与缺口；本地查重不能证明全球首创。`,
  paperquay_prepare_evidence_packet: (a) => `为研究问题“${a.researchQuestion}”准备 Evidence Packet。${a.paperIds ? `候选论文：${a.paperIds}。` : ''}${a.citationStyle ? `引用样式：${a.citationStyle}。` : ''}用 search_knowledge_base、read_paper_content、get_paper_details 与 export_citations 获取证据；可用 list_qa_sessions/get_qa_session 承接侧边栏讨论并重新核验。每条包含 evidenceId、paperId、citationKey、bibtexEntry、pageNumber、blockId、locatorState、evidenceLevel（L1全文/L2摘要/L3元数据）、verbatimExcerpt、authorClaim、agentNote、openGaps。未知定位留空，不升级证据等级。`,
  paperquay_lineage_graph: (a) => `围绕本地文献库构建学术谱系与课题组关系图谱。${a.topic ? `聚焦主题：${a.topic}。` : ''}${a.categoryId ? `分类范围：${a.categoryId}。` : ''}${a.focusAuthors ? `重点学者/课题组：${a.focusAuthors}。` : ''}按四步推进：1）调用 get_library_graph_summary（必要时辅以 get_paper_graph_neighbors）挖掘内部引文 Top-N 枢纽、机构/合著团簇与孤立文献；2）调用 list_author_aliases 审计已存别名规则与疑似作者变体（含东亚连写/连字符变体，严禁未确认合并常见姓氏缩写），形成归并清单交用户确认；3）用户确认后通过 manage_author_alias 持久化作者归并规则，用 batch_update_papers 批量补齐 组:/题: 标签，先调用 list_graph_relations 检查已有边再通过 manage_graph_relation 写入带证据说明的方法继承/实验验证/同课题组关系边；4）用 search_notes 查重后通过 create_note 或 update_note 维护 pageKind=index 谱系索引页并增量回链至 overview，严格保留全部 paperquay://anchor/<id> 锚点。`,
});

function promptArgumentError(message) { return Object.assign(new Error(message), { code: -32602 }); }

function getPrompt(name, args = {}) {
  const prompt = PROMPTS.find((item) => item.name === name);
  if (!prompt) { throw promptArgumentError(`Unknown prompt: ${name}`); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) { throw promptArgumentError('Prompt arguments must be a JSON object'); }
  const allowed = new Set(prompt.arguments.map((item) => item.name));
  const unknown = Object.keys(args).filter((key) => !allowed.has(key));
  if (unknown.length) { throw promptArgumentError(`Unknown arguments for ${name}: ${unknown.join(', ')}`); }
  for (const item of prompt.arguments) {
    const value = args[item.name];
    if (item.required && (typeof value !== 'string' || !value.trim())) { throw promptArgumentError(`Required prompt argument is missing or empty: ${item.name}`); }
    if (value !== undefined && ((typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0))) { throw promptArgumentError(`Prompt argument must not be empty: ${item.name}`); }
  }
  return { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text: TEMPLATES[name](args) } }] };
}

module.exports = { PROMPTS, getPrompt };
