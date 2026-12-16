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
