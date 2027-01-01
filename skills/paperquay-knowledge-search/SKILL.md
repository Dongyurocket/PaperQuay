---
name: paperquay-knowledge-search
description: PaperQuay 本地文献只读证据检索（支持 pq CLI 优先与 MCP 双轨）：查找与核对本地论文正文、图表目录、长文档导览、对比矩阵、PDF 书签、附件历史与候选、运行诊断与索引状态、书目引文、图谱邻域、批注或侧边栏问答记录。仅执行只读查询与资源读取；CLI 总纲见 paperquay-cli，笔记写入、文库管理与建索引、Zotero 同步与多阶段科研工作流分别使用对应 Skill。
---

# PaperQuay 本地证据检索

本 Skill **仅执行只读查询与资源读取**；缺少工具时直接说明接入缺失，不猜测库内容，也不写临时脚本直连本地 SQLite 或磁盘文件。

## 调用入口优先级（`pq` CLI 优先 vs MCP）

- **有终端时优先使用 `pq` CLI**（总控规范见 `paperquay-cli`）：
  - 检索与大纲：`pq paper search "<query>" --fields id,title,year --json`、`pq rag search "<query>" --limit 8 --json`、`pq paper outline <paperId> --json`、`pq paper read <paperId> --page-number 1 --json`
  - 图表与导览：`pq mineru figures <paperId> --json`、`pq mineru figure <paperId> --out <filePath> --json`（默认剥离 Base64 防上下文膨胀）、`pq overview get <paperId> --json`
  - 诊断与状态：`pq index status --json`、`pq job status --json`、`pq doctor runtime --json`；连续深读单篇可先 `pq session use paper <paperId> --json` 后用 `@paper`
- **无终端或需直接回传图片块（`read_paper_figure`）及读取 MCP Resources 时**回退已连接的 `paperquay` MCP。

## 只读工具

- **正文与图表**：`search_knowledge_base`（`pq rag search "<query>" --json`，混合检索单/多篇，支持 `pageStart`/`pageEnd`/`sectionIds`/`sectionPathPrefix`/`nodeId` 范围过滤及可选 `rerank: true` 重排，不可用时无敏降级为原 RRF 排序，保留 `pageNumber`、`blockId`、`channels`、`retrievalMode`）、`read_paper_content`（`pq paper read <paperId> --json`，按页/页范围、`blockId`/`chunkId` 邻域或 `nodeId`/`sectionId` 章节读取）、`list_paper_figures_and_tables`（`pq mineru figures <paperId> --json`）、`read_paper_figure`（`pq mineru figure <paperId> --out <filePath> --json`）。
- **书目、结构、矩阵与书签**：`get_library_overview`（`pq library overview --json`）、`list_categories`（`pq category list --json`）、`search_papers`（`pq paper search "<query>" --include-processing-status --json`，支持 `ragIndexStatus`/`mineruStatus`）、`get_paper_details`（`pq paper get <paperId> --json`）、`get_paper_brief`（`pq paper brief <paperId> --json`）、`get_papers_brief`（`pq paper briefs <paperId> --json`）、`get_document_overview`（`pq overview get <paperId> --json`，只读持久化导览，零 LLM 调用）、`get_paper_outline`（`pq paper outline <paperId> --json`，分层分页）、`list_comparison_matrices`（`pq matrix list --json`）、`list_pdf_bookmarks`（`pq bookmark list <paperId> --json`）。
- **附件排查、索引状态与运行诊断**：`list_attachment_history`（`pq attachment history <paperId> --json`）、`find_pdf_candidates`（`pq attachment candidates <paperId> --json`，只读扫描零写入）、`list_rag_index_statuses`（`pq index status --json`）、`get_index_job_status`（`pq job status --json`）、`inspect_runtime_diagnostics`（`pq doctor runtime --json`，零密钥暴露）。
- **引文、图谱与批注**：`list_paper_references`（`pq paper references <paperId> --json`）、`export_citations`（`pq paper export-citations <paperId> --json -- --format bibtex`，支持 BibTeX/RIS/CSL-JSON/GB/T 7714/APA 7/IEEE/LaTeX）、`get_paper_graph_neighbors`（`pq graph neighbors <paperId> --json`）、`get_library_graph_summary`（`pq graph summary --json`）、`list_graph_relations`（`pq graph relations --json`）、`list_author_aliases`（`pq graph author-aliases --json`）、`list_annotations`（`pq annotation list <paperId> --json`）。
- **笔记与侧边栏问答（只读）**：`search_notes`（`pq note search "<query>" --json`）、`get_note`（`pq note get <noteId> --json`）、`list_note_tags`（`pq note tags --json`）、`list_note_folders`（`pq note folders --json`）、`list_qa_sessions`（`pq qa list --json`）、`get_qa_session`（`pq qa get <sessionId> --json`）。

## Resources（5 项）

可用 MCP `resources/read` 读取静态资源 `paperquay://library/overview`、`paperquay://notes/charter`、`paperquay://server/capabilities`（运行版本、Profile、工具数、并行写模式与能力标志；CLI 等价 `pq capabilities --json`），以及动态模板 `paperquay://paper/{paperId}/brief` 和 `paperquay://paper/{paperId}/outline`。

## 未索引文献处理与完成判据

1. **未索引文献引导**：遇到目标文献缺少索引（经 `pq index status --json` / `list_rag_index_statuses` 或 `search_papers` 的 `ragIndexStatus` 确认）时，如实披露检索缺口，并明确引导切换 `paperquay-library-manage` 调用 `index_papers`（或终端执行 `pq index run <paperId> --json`）或由 PaperQuay 桌面端补建全文索引，切勿在本只读 Skill 内越权发起写入。
2. `aiSummary` 仅用于导航；关键数字、公式、图表和作者结论必须回查原文块或图块。
3. 每条引用证据保留 `paperId`、页码或 `blockId` 以及工具原样返回的 `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`），不得升级定位等级，也不得将多通道命中算作多篇独立来源。
4. 明确区分原文陈述、用户笔记与 Agent 分析，并披露降级检索通道、重排降级警告或信息缺口。
5. 需要定位状态定义与长文档渐进定位细则时，读取 `references/evidence-and-locator.md`。
