# Evidence Packet 交接契约

对应 MCP Prompt：`paperquay_prepare_evidence_packet`。有终端时优先用 `pq` CLI 批量提取定位与引用元数据。

## 必需字段（每条证据一个对象）

- `evidenceId`：本次交接内稳定且唯一的标识。
- `paperId`、`citationKey`、`bibtexEntry`：本地文献与可复核引文（配合 `pq paper get <paperId> --json` / `get_paper_details`、`pq paper export-citations <paperId> --json -- --format bibtex` / `export_citations`）。
- `pageNumber`、`blockId`、`locatorState`：定位信息；未知值留空，不推测。`page-grounded` 可附页码，`structure-grounded` 只附结构块，`source-limited` 仅作线索。
- `evidenceLevel`：`L1` 全文原文、`L2` 摘要、`L3` 仅元数据。
- `verbatimExcerpt`：必要的短原文片段；禁止改写后冒充原文引文。
- `authorClaim` 与 `agentNote`：作者原文主张与 Agent 分析严格分栏。
- `openGaps`：未读上下文、定位限制、冲突或待核项。

## 承接侧边栏与完成判据

1. 承接桌面侧边栏讨论时，先 `pq qa list --json`（`list_qa_sessions`）查找相关会话，再用 `pq qa get <sessionId> --json`（`get_qa_session`）读取问答与引用位置，随后经 `pq rag search "<query>" --paper-id <paperId> --json`（`search_knowledge_base`）与 `pq paper read <paperId> --page-number 1 --json`（`read_paper_content`）回查关键原文，不把 AI 回答升级为原文证据。
2. 包级元数据随附 `researchQuestion`、检索范围、排除/跳过记录与引用样式；标记同一 `paperId` 的多条证据，不把多通道命中计为多篇来源。
3. **完成判据**：交付下游时同步呈现证据缺口与定位限制。
