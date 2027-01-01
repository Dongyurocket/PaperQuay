# 深度精读与 Paper Card

对应 MCP Prompt：`paperquay_xray_paper` / `paperquay_build_paper_card`。有终端时优先用 `pq` CLI（连续精读可先 `pq session use paper <paperId> --json` 后以 `@paper` 复用上下文）。

## 步骤

1. 执行 `pq paper brief <paperId> --json`（`get_paper_brief`）检查元数据、索引与解析状态；若为长文档（专著/学位论文/长报告），先执行 `pq overview get <paperId> --json`（`get_document_overview`）读取已持久化的导览与章节卡片，再执行 `pq paper outline <paperId> --max-depth 2 --json`（`get_paper_outline`，支持 `maxDepth`/`parentNodeId`/`offset`/`limit`/`query`）钻取目标章节并记录 `nodeId` 与页码范围。
2. 执行 `pq mineru figures <paperId> --json`（`list_paper_figures_and_tables`）建立图表目录；围绕研究问题区分承重设计（决定识别、测量或因果解释）与装饰设计（仅呈现信息），禁止只凭图题下判断。
3. 需定位特定概念或公式时，执行 `pq rag search "<query>" --paper-id <paperId> --node-id <nodeId> --json`（`search_knowledge_base`，支持 `pageStart`/`pageEnd`/`sectionIds`/`sectionPathPrefix`/`nodeId`）做范围限定检索；需精读整节或核心段落时，执行 `pq paper read <paperId> --node-id <nodeId> --json`（`read_paper_content`，按 `nodeId`/`sectionId` 或 `blockId`/`around` 读取），需视觉核验时执行 `pq mineru figure <paperId> --out <filePath> --json`（或 MCP `read_paper_figure`），并用 `pq annotation list <paperId> --json`（`list_annotations`）读取用户已有标记。
4. 核查关键公式的量纲与变量定义，构造一个微型数值例验证运算含义。
5. 如需沉淀 `paper-card` 笔记：先 `pq note search --paper-id <paperId> --json`（`search_notes`）查重，按 `paperquay://notes/charter` 最低要求执行 `pq note create --title "<title>" --content @card.md --paper-id <paperId> --page-kind paper-card --json`（`create_note`）写入，再回读核验。

## 完成判据

- 完整覆盖：问题、方法、材料/数据、结果、局限、可复用点与「我的判断」。
- 每项结论标明原文页码/`blockId` 或显式标为 Agent 分析，严格分开原文陈述、用户笔记与分析。
- 若已保存笔记，已完成写后回读并确认关联 `paperId`。
