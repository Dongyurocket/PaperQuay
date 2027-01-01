# 多视角 MECE 文献综合

对应 MCP Prompt：`paperquay_mece_synthesis`。有终端时优先用 `pq` CLI 批量检索与拉取精读上下文（长流程可在 `pq repl --json` 中复用热服务）。

## 步骤

1. **界定范围**：执行 `pq library overview --json`（`get_library_overview`）、`pq category list --json`（`list_categories`）、`pq paper search "<query>" --fields id,title,year --json`（`search_papers`）与 `pq paper briefs <paperId> --json`（`get_papers_brief`）圈定候选集；记录检索式、库范围、日期、纳入/排除与跳过原因。
2. **多视角取证**：围绕主流解释、反方/零结果、方法差异与相邻学科执行 `pq rag search "<query>" --limit 10 --json`（`search_knowledge_base`）定点取证，并结合 `pq graph neighbors <paperId> --json`（`get_paper_graph_neighbors`）与 `pq paper references <paperId> --json`（`list_paper_references`）追踪本地引文关系。
3. **MECE 对比**：按问题、方法、样本、工况、指标、结论与局限建立比较轴，指出定义重叠与覆盖缺口；工况或估计对象不可比时单列，禁止合并为单一效应。
4. **按需沉淀**：若用户要求保存，执行 `pq note create --title "<title>" --content @synthesis.md --page-kind synthesis --json`（`create_note`）沉淀 `synthesis` 笔记（至少关联两篇文献）并回读核验。

## 完成判据

- 每条综合判断直接附对应文献的页码或 `blockId`。
- 明确披露本地库覆盖边界、未索引或未读取材料，不将局部文库宣称为外部系统综述或 PRISMA 合规综述。
