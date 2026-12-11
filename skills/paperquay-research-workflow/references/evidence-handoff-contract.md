# Evidence Packet 交接契约

每条证据记录一个对象，字段如下：

- `evidenceId`：本次交接中稳定且唯一的标识。
- `paperId`、`citationKey`、`bibtexEntry`：本地文献及可复核引文。
- `pageNumber`、`blockId`、`locatorState`：定位信息；未知值留空，不推测。
- `evidenceLevel`：`L1` 全文原文、`L2` 摘要、`L3` 仅元数据。
- `verbatimExcerpt`：必要的短原文片段；不得改写后冒充引文。
- `authorClaim`：作者在来源中的主张；`agentNote`：分析或解释，二者分开。
- `openGaps`：未读上下文、定位限制、冲突或待核项。

可选 `researchQuestion`、检索范围、排除/跳过记录和引用样式应随包附上。标记同一 `paperId` 的多条证据，不把多通道命中算作多篇来源。`page-grounded` 可附页码，`structure-grounded` 只能附结构块，`source-limited` 只作线索。

承接桌面侧边栏：先 `list_qa_sessions` 查找相关会话，再用 `get_qa_session` 读取用户问题、回答与证据位置；将其视作用户讨论背景，重新核验关键证据，不把 AI 回答升级为原文证据。交接给下游写作技能时一并给出空缺与限制。
