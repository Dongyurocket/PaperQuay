---
name: paperquay-knowledge-search
description: PaperQuay 本地文献只读证据检索：查找与核对本地论文正文、图表目录、长文档导览、对比矩阵、PDF 书签、附件历史与候选、运行诊断与索引状态、书目引文、图谱邻域、批注或侧边栏问答记录。仅执行只读查询与资源读取；笔记写入、文库管理与建索引、Zotero 同步与多阶段科研工作流分别使用对应 Skill。
---

# PaperQuay 本地证据检索

本 Skill **仅执行只读查询与资源读取**；缺少工具时直接说明接入缺失，不猜测库内容，也不写临时脚本直连本地 SQLite 或磁盘文件。

## 调用入口优先级（`pq` CLI vs MCP）

- **有终端时优先使用 `pq` CLI**（如 `pq rag search --json`、`pq paper search --json`、`pq doctor runtime --json`）：零 MCP 工具 Schema 上下文开销、直接输出纯 UTF-8 JSON，便于管道筛选与批量查证。
- **无终端或需要回传图片块（`read_paper_figure`）及读取 MCP Resources 时**使用已连接的 `paperquay` MCP。

## 只读工具

- **正文与图表**：`search_knowledge_base`（混合检索单/多篇，支持 `pageStart`/`pageEnd`/`sectionIds`/`sectionPathPrefix`/`nodeId` 范围过滤及可选 `rerank: true` 重排，不可用时无敏降级为原 RRF 排序，保留 `pageNumber`、`blockId`、`channels`、`retrievalMode`）、`read_paper_content`（按页/页范围、`blockId`/`chunkId` 邻域或 `nodeId`/`sectionId` 章节读取）、`list_paper_figures_and_tables`、`read_paper_figure`。
- **书目、结构、矩阵与书签**：`get_library_overview`、`list_categories`、`search_papers`（支持 `ragIndexStatus`、`mineruStatus` 与 `includeProcessingStatus` 筛选/回显索引与解析状态）、`get_paper_details`、`get_paper_brief`、`get_papers_brief`、`get_document_overview`（只读读取已持久化长文档导览与章节卡片，零 LLM 调用）、`get_paper_outline`（支持 `maxDepth`/`parentNodeId`/`offset`/`limit`/`query` 分层分页）、`list_comparison_matrices`、`list_pdf_bookmarks`。
- **附件排查、索引状态与运行诊断**：`list_attachment_history`（查看解绑/变更记录与哈希校验）、`find_pdf_candidates`（只读扫描授权目录匹配缺失 PDF，零修改）、`list_rag_index_statuses`（全库索引状态与无敏三布尔就绪态）、`get_index_job_status`（查看后台解析/索引/概览任务进度）、`inspect_runtime_diagnostics`（检查 Node/SQLite/`sqlite-vec`/PDF.js/Embedding/MinerU/Rerank 就绪状态，零密钥暴露）。
- **引文、图谱与批注**：`list_paper_references`、`export_citations`（支持 BibTeX、RIS、CSL-JSON、GB/T 7714、APA 7、IEEE、LaTeX `\cite{}`）、`get_paper_graph_neighbors`、`get_library_graph_summary`、`list_graph_relations`、`list_author_aliases`、`list_annotations`。
- **笔记与侧边栏问答（只读）**：`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`、`list_qa_sessions`、`get_qa_session`。

## Resources（5 项）

可用 `resources/read` 读取静态资源 `paperquay://library/overview`、`paperquay://notes/charter`、`paperquay://server/capabilities`（运行版本、当前 Profile、工具数、并行写模式与能力标志），以及动态模板 `paperquay://paper/{paperId}/brief` 和 `paperquay://paper/{paperId}/outline`。

## 未索引文献处理与完成判据

1. **未索引文献引导**：遇到目标文献缺少索引（通过 `search_papers` 的 `ragIndexStatus` 或 `list_rag_index_statuses` 确认）时，如实披露检索缺口，并明确引导切换 `paperquay-library-manage` 调用 `index_papers`（或终端执行 `pq index run --json`）或由 PaperQuay 桌面端补建全文索引，切勿在本只读 Skill 内越权发起写入。
2. `aiSummary` 仅用于导航；关键数字、公式、图表和作者结论必须回查原文块或图块。
3. 每条引用证据保留 `paperId`、页码或 `blockId` 以及工具原样返回的 `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`），不得升级定位等级，也不得将多通道命中算作多篇独立来源。
4. 明确区分原文陈述、用户笔记与 Agent 分析，并披露降级检索通道、重排降级警告或信息缺口。
5. 需要定位状态定义与长文档渐进定位细则时，读取 `references/evidence-and-locator.md`。
