# 批判审计与盲审

对应 MCP Prompt：`paperquay_forensic_audit`。有终端时优先用 `pq` CLI 核查正文与图表（需直传图像块时回退 MCP `read_paper_figure`）。

## 步骤

1. **前置边界**：记录稿件版本、待审主张清单与证据范围；未发表手稿仅在获准环境处理，不向未经用户许可的外部服务上传。
2. **明确审阅模式**：仅在多个真实隔离、互不读取彼此意见的子代理各自独立提交结论时称为盲审；否则开头标明“单代理审阅，未进行盲审”，禁止模拟多个声音。
3. **逐项取证核查**：用 `pq paper brief <paperId> --json`（`get_paper_brief`）、`pq paper read <paperId> --page-number 1 --json`（`read_paper_content`）、`pq mineru figures <paperId> --json`（`list_paper_figures_and_tables`）与 `pq mineru figure <paperId> --out <filePath> --json`（`read_paper_figure`）回查原文、图表与方法，逐一检查：
   - 算术、样本计数、量纲与单位；
   - 正文与图表的排序/方向一致性；
   - 相关性是否被写成因果、不显著是否被误写为等价；
   - 缺失数据与竞争性替代解释。
4. **法医重算**：事后审计须基于源数据或论文明确报告的数值重算；来源不足时标为“无法验证”。

## 完成判据

- 每条发现包含：严重度、原文位置（页码/`blockId`）、原文摘录、问题性质（明确区分错误、歧义与解释分歧）、潜在影响及可验证的修正建议。
- 审计结论不替代作者判断。
