---
name: paperquay-knowledge-search
description: PaperQuay 本地文献只读证据检索：查找与核对本地论文正文、图表目录、书目引文、图谱邻域、批注或侧边栏问答记录。仅执行只读查询与资源读取；笔记写入、文库管理、Zotero 同步与多阶段科研工作流分别使用对应 Skill。
---

# PaperQuay 本地证据检索

通过当前会话已连接的 `paperquay` MCP 只读查询；缺少 `paperquay` 工具时直接说明接入缺失，不猜测库内容，也不写临时脚本直连本地数据库或文件。

## 只读工具

- **正文与图表**：`search_knowledge_base`（混合检索单/多篇，支持 `pageStart`/`pageEnd`/`sectionIds`/`sectionPathPrefix`/`nodeId` 范围过滤，保留 `pageNumber`、`blockId`、`channels`、`retrievalMode`）、`read_paper_content`（按页/页范围、`blockId`/`chunkId` 邻域或 `nodeId`/`sectionId` 章节读取）、`list_paper_figures_and_tables`、`read_paper_figure`。
- **书目与结构**：`get_library_overview`、`list_categories`、`search_papers`、`get_paper_details`、`get_paper_brief`、`get_papers_brief`、`get_document_overview`（只读读取已持久化的长文档导览与章节卡片，零 LLM 调用）、`get_paper_outline`（支持 `maxDepth`/`parentNodeId`/`offset`/`limit`/`query` 分层分页与节点元数据）。
- **引文、图谱与批注**：`list_paper_references`、`export_citations`、`get_paper_graph_neighbors`、`list_annotations`。
- **全库图谱**：用 `get_library_graph_summary` 查看引文枢纽、孤立论文与标签共现，可用 `topN` 限制结果数。用 `list_graph_relations` 按 `nodeId` 或 `label` 查询人工建立的关系，保留来源节点、目标节点和关系标签，区分人工关系与论文引文。用 `list_author_aliases` 查看已确认的作者别名规则及疑似同名变体簇（含论文数、机构与 ORCID）。
- **笔记与侧边栏问答（只读）**：`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`、`list_qa_sessions`、`get_qa_session`。

## Resources

可用 `resources/read` 读取 `paperquay://library/overview`、`paperquay://notes/charter`，以及动态模板 `paperquay://paper/{paperId}/brief` 和 `paperquay://paper/{paperId}/outline`。

## 输出与完成判据

1. `aiSummary` 仅用于导航；关键数字、公式、图表和作者结论必须回查原文块或图块。
2. 每条引用证据保留 `paperId`、页码或 `blockId` 以及工具原样返回的 `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`），不得将低等级定位升级为页级证据，也不得将多通道命中算作多篇来源。
3. 明确区分原文陈述、用户笔记与 Agent 分析，并披露未索引文献、降级检索通道或信息缺口。
4. 需要定位状态定义与检索通道细则时，读取 `references/evidence-and-locator.md`。
