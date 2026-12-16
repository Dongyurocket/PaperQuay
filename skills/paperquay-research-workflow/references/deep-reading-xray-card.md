# 深度精读与 Paper Card

对应 MCP Prompt：`paperquay_xray_paper` / `paperquay_build_paper_card`。

## 步骤

1. 用 `get_paper_brief` 检查元数据、索引与解析状态，再用 `get_paper_outline` 确定章节结构。
2. 用 `list_paper_figures_and_tables` 建立图表目录；围绕研究问题区分承重设计（决定识别、测量或因果解释）与装饰设计（仅呈现信息），禁止只凭图题下判断。
3. 用 `read_paper_content`（按 `blockId` 或 `around` 邻域）读核心段落，需视觉核验时调 `read_paper_figure`，并用 `list_annotations` 读取用户已有标记。
4. 核查关键公式的量纲与变量定义，构造一个微型数值例验证运算含义。
5. 如需沉淀 `paper-card` 笔记：先 `search_notes` 查重，按 `paperquay://notes/charter` 最低要求经 `create_note` 写入，再回读核验。

## 完成判据

- 完整覆盖：问题、方法、材料/数据、结果、局限、可复用点与「我的判断」。
- 每项结论标明原文页码/`blockId` 或显式标为 Agent 分析，严格分开原文陈述、用户笔记与分析。
- 若已保存笔记，已完成写后回读并确认关联 `paperId`。
