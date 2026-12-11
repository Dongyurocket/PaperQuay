# 深度精读与 Paper Card

1. 先用 `get_paper_brief` 检查元数据、索引和解析状态，再用 `get_paper_outline` 确定章节结构。
2. 调用 `list_paper_figures_and_tables` 建立图表目录。围绕研究问题区分承重设计（决定识别、测量或因果解释）与装饰设计（呈现信息但不承担推论）；不得只凭图题判断。
3. 用 `read_paper_content` 的 `blockId` 或 `around` 读取目标段落及邻域；需要视觉信息时调用 `read_paper_figure`。用 `list_annotations` 查看用户已标记位置。
4. 检查关键公式的量纲、变量定义，并构造一个微型数值例验证运算含义。
5. 输出 Paper Card：问题、方法、材料/数据、结果、局限、可复用点和我的判断。每项标注原文证据页码/块，或明确写为分析。
6. 严格分开原文陈述、用户笔记与 Agent 分析；不把 `aiSummary` 当作证据。按 `paper-card` 最低要求沉淀，先查重，写后回读。
