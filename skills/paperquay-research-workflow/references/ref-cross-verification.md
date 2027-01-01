# 参考文献交叉核验

结构化核验结果对外交接时可复用 MCP Prompt `paperquay_prepare_evidence_packet`。有终端时优先用 `pq` CLI 导出书目与回读核验。

## 步骤

1. 执行 `pq paper references <paperId> --json`（`list_paper_references`）与 `pq paper export-citations <paperId> --json -- --format csl-json`（`export_citations`）读取并导出待核查书目；仅在当前会话具备真实外部检索工具时执行多源交叉核验，否则明确列出待核项，不声称已查证。
2. 逐条比对 DOI、标题、作者、年份、卷、期、页码或文章号，优先采用 DOI 注册机构、出版者页面与独立学术索引等多源交叉，记录来源、访问时间与原始字段；仅凭相似标题禁止自动合并。
3. 按严重度分级并汇报：
   - **Critical**：DOI/作品错配或核心书目错误；
   - **Warning**：字段冲突、缺项或来源不一致；
   - **Info**：格式与非关键补全。
4. 仅在取得用户确认后回写：先执行 `pq paper get <paperId> --json`（`get_paper_details`）读取当前元数据与 `updatedAt`，再携带 `expectedUpdatedAt` 执行 `pq paper update <paperId> --input-json @patch.json --json`（`update_paper`）；遇冲突重读合并，写后回读核验。

## 完成判据

- 每条核验项均列出原值、候选修正、来源与置信依据（或标明待外部核验）。
- 所有已确认回写均完成写后回读确认。
