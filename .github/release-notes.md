# PaperQuay v{{VERSION}}

## 本版本更新（v0.11.0 — 长文档 RAG 优化 Phase 3 & Phase 4 收官）

- **确定性大纲节点树与长文档结构派生表**：新增纯 JS `longDocOutline.cjs`，按「PDF 原生目录置信度校验 > 去噪 MinerU 标题树 > 12–15 页合成节」构建统一节点树（标注 `front_matter`/`body`/`appendix`/`references`/`index` 并对超 12 页/15K tok 节点递归细分），持久化至 `rag_documents`、`rag_nodes`、`rag_nodes_fts`、`rag_chunks.node_id` 及 `paper_processing_status.page_count`；落地长文档自动阈值（`≥50` 页或 `≥180` 块，或书/论文/报告 `≥30` 页，大纲引导 `≥25` 页）与单篇手动开关。
- **按需可恢复两层章节总览与单篇按章 Map-Reduce**：新增 `electron/backend/rag/overview.cjs`，严禁入库自动触发，提供零 LLM 费用预估、分文体（`thesis`/`textbook`/`report`/`manual`/`paper`）自底向上并发生成、逐节点持久化、随时暂停与零重复计费续跑、`agent_runs` 记账，以及一键导出带 `paperquay://anchor` 合法 Tiptap JSON 的 PaperQuay 笔记（绝不自动改写 Obsidian Vault）；通用化 `qaSynthesisMapReduce.cjs` 支持单本长文档按章分组 Map-Reduce 并实时推送逐章进度。
- **Agentic 工具箱升级与防 Context Rot 动态预算**：`get_paper_outline` 支持分页与节点元数据彻底消灭 80 条硬截断、`search_evidence` 支持页码/章节/节点过滤、`read_paper_pages` 长文档放宽至 5 页/4,000 tok，新增 `read_section` 与异步缓存版 `list_paper_figures_and_tables`；长文档动态放大至 5–6 轮 / 18 次工具 / 32K 证据硬顶（含 64K 未配置窗口兜底、超 2 轮工具原文折叠、大纲引导防早停与 `adaptive` 多轮指代消解）。
- **阅读器 UX 闭环与 MCP 49 工具只读对齐**：`PdfOutlinePanel` 支持章节页码区间、摘要气泡与「围绕本节提问/加入范围」，`QaComposerBar` 新增章节范围胶囊、`@chapter` 指令与锁定单章（`≤20K` tok）Prompt Caching 前缀 + 跨章 RAG 去重，侧边栏新增按需 `LongDocOverviewPanel`；MCP 升级至 49 工具（新增 `get_document_overview` 并对齐分页大纲/范围检索/按节读正文），旧库全表/列降级兼容并通过 500 页合成教材端到端与 `.pqbackup` 导出恢复回归测试。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
