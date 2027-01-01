# 定位状态与检索通道参考

## 定位器状态（`locatorState`）

- `page-grounded`：证据可定位到具体页；报告页码，并在可用时附 `blockId`。
- `structure-grounded`：证据来自解析结构块但无可靠页码；报告 `blockId` 并明示页码限制，不推测页码。
- `source-limited`：来源或解析质量不足以定位原文；仅作线索，不得宣称已核实全文。

`locatorState` 描述定位强度而非主张为真；引用时逐条保留原值，禁止升级定位等级。

## 检索通道（`channels`）

- `vector`：语义向量召回。
- `fts`：全文关键词检索。
- `exact`：精确短语或公式信号。
- `like`：字面匹配补充。

多通道命中反映召回路径，不代表多篇独立来源，也不自动证明结论。记录 `channels`、`retrievalMode` 与降级警告；无向量结果不等于无相关文献。

## 长文档渐进定位顺序（`pq` CLI 优先 · 附 MCP 等价工具）

1. 先执行 `pq overview get <paperId> --json`（MCP：`get_document_overview`）读取已持久化的全文导览与章节卡片（零 LLM 调用；旧库无结构表返回 `overviewStatus: "none"`；已移出知识库文献返回 `ragPaused: true` 且不泄露 RAG 内容；节点带页码范围时 `locatorState` 为 `page-grounded`，否则为 `source-limited`）。
2. 再执行 `pq paper outline <paperId> --max-depth 2 --json`（MCP：`get_paper_outline`）浏览结构树：用 `--parent-node-id`（`parentNodeId`）向下钻取子节、`--query`（`query`）筛选节点、`--offset`/`--limit` 分页，获取 `nodeId`、`pageStart`/`pageEnd`、`chunkCount`、`tokenEstimate` 与 `summaryPreview`。
3. 锁定章节后，执行 `pq rag search "<query>" --paper-id <paperId> --node-id <nodeId> --json`（或传 `--page-start 1 --page-end 10`；MCP：`search_knowledge_base` 的 `pageStart`/`pageEnd`/`sectionIds`/`sectionPathPrefix`/`nodeId`）做范围限定检索，避免跨章噪音。
4. 需按节连续精读时，执行 `pq paper read <paperId> --node-id <nodeId> --json`（MCP：`read_paper_content` 的 `nodeId`/`sectionId`）读取有序章节分块并按 `offset`/`nextOffset` 翻页；关键图表用 `pq mineru figures <paperId> --json`（`list_paper_figures_and_tables`）与 `pq mineru figure <paperId> --out <filePath> --json`（或 MCP `read_paper_figure` 直传图片块）核验。
