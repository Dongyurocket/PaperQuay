---
name: paperquay-research-workflow
description: 以 PaperQuay 本地文献库为主线的科研工作流：从方向摸底、检索筛选、单篇精读、论文卡与批注沉淀，到参考文献扩展、综述对比和写作素材导出。当用户说「帮我梳理这个方向」「把这个主题的文献过一遍」「精读这几篇并做卡片」「写一段综述/对比」「从库里找证据写论文」时使用；工具细节分别由 paperquay-knowledge-search、paperquay-notes、paperquay-library-manage 提供。
---

# PaperQuay 科研工作流

这是任务级编排技能，不重复工具 schema。每一步都先调用专用 skill 的工具约定；本技能只决定顺序、输入输出和证据边界。

## 适用与不适用

- 适用：一个研究问题需要跨多篇文献完成「摸底 → 选读 → 沉淀 → 串联 → 输出」。
- 不适用：只查一条书目、只改一条笔记、只导入 PDF。这些直接调用对应工具或 skill。
- 写作成稿交给 `nature-writing`、`nature-polishing`、`nature-paper2word` 等技能；本技能负责把证据准备好。

## 五步流程

### 1. 摸底（不猜）

1. `get_library_overview`：看文献总量、分类分布、`ragDisabledPapers`、`readyIndexes`/`failedIndexes`、笔记数。数据缺失时先说明，不要假设库是完整的。
2. `list_categories`：确认用户已有哪些主题分类，优先复用 `categoryId`，不要为一次检索新建分类。
3. `search_papers`：用 `query` 加 `author`、`yearFrom`/`yearTo`、`ragEnabled: true` 缩小范围；需要按时间或标题排序时用 `sort`，结果多时用 `offset` 翻页并读 `matchedTotal`/`hasMore`。
4. 输出一份候选清单：`paperId`、标题、年份、来源、是否有 PDF/翻译版、是否已索引。候选超过 20 篇时先让用户选范围，不要自行全读。

### 2. 选读（先骨架后正文）

1. 对每篇候选先 `get_paper_brief`：一次拿到元数据、附件、索引状态、大纲、批注、笔记和参考文献；不要连续调用四五个单点工具。
2. 长文用 `get_paper_outline` 定章节，再 `read_paper_content` 读对应页；`blockId` 可直接交给 `read_paper_figure` 取图或表。
3. 需要原文证据时用 `search_knowledge_base`（可传 `paperId` 限定单篇；双字术语、专有缩写或公式编号会自动走 `exact` 精确通道），保留 `pageNumber`、`blockId`、`snippet`、`channels` 与 `retrievalMode`；有 `warning` 时在结论里说明。
4. 用户在这篇上做过标记时，用 `list_annotations` 读高亮与批注，优先回应用户已关注的点。
5. 只读用户明确要求精读的篇目；其余做摘要级阅读，并标明「未精读」。

### 3. 沉淀（可追溯）

1. 一篇一张 `paper-card`：用 `create_note`（`pageKind: "paper-card"`，`paperId` 关联）写研究问题、方法、数据、结论、局限、可复用点。
2. 引用原文时保留页码/`blockId`；需要贴原文时用摘录卡（`excerpt`），不要把长段原文塞进卡片正文。
3. 写笔记前先 `search_notes` 查重，已有卡片用 `update_note` 增量修改（修改含复杂富文本或锚点的笔记时遵守 `paperquay-notes` 的 `contentJson` 与锚点保真边界），不重复建卡。
4. 卡片之间用 `[[双链]]` 连接到概念、方法或综述页；遵守 `docs/notes-charter.md` 的页面类型与锚点红线。

### 4. 串联（顺着引用与图谱走）

1. `list_paper_references` 读某篇的参考文献；`inLibrary: true` 的条目直接拿 `paperId` 继续第 2 步，形成引用链。需要一次查看某篇论文的本地互引、ABTT 语义近邻、自定义关系、共同作者与关联笔记时，直接调用 `get_paper_graph_neighbors`。
2. 需要补文献时，先看库里是否已有（DOI/标题匹配），再决定是否走 `paperquay-zotero-sync` 或外部检索；不要重复下载。
3. 需要给用户一份可粘贴的书目时用 `export_citations`（`bibtex`/`ris`/`csl-json`），并按返回的 `missingPaperIds` 报告缺失项。
4. 发现某篇没有索引时报告为「跳过」，不要把它当作「没有相关研究」。

### 5. 输出（证据先于文采）

1. 综述/对比先给结构化矩阵：文献 × 研究问题/方法/数据/结论/局限；每格能回指 `paperId` 与页码。
2. 结论句只写证据支持的强度；样本、工况、指标不一致时直接说明不可比，不要合并成单一结论。
3. 交给写作技能时，同时交付：候选清单、精读卡片、引用导出文本、未解决问题清单。
4. 用户要求「写成论文段落」时，段落里的每条断言都要能对应到上述证据；没有证据的句子删掉或标注为待补。

## 质量检查（交付前自查）

- 每个关键结论都有 `paperId` + 页码/`blockId` 或笔记 ID。
- 区分「论文原文」「用户笔记」「我的综合」三种来源。
- 没有编造标题、作者、年份、DOI、页码或检索结果。
- 明确列出：未索引、未精读、图片未真正查看、`warning` 降级的部分。
- 不把整库检索当成系统综述；需要穷尽性时说明检索式与覆盖范围。

## 接入与证据边界

- 当前会话工具列表没有 `paperquay` MCP 工具时，提示用户按 PaperQuay 设置页或 `npm run mcp:doctor` 完成接入并开启下一轮。禁止手写临时 JSON-RPC 脚本绕过客户端权限与审计层。
- `aiSummary` 仅作阅读导航地图，不得直接作为精确数字或结论依据。关键数值、表格与原文内部矛盾必须回查原文页码或图表。
- `search_notes` 出现 FTS 滞后 `warning` 时，已自动通过 LIKE 补全。提示用户打开 PaperQuay 桌面端自动重建索引。
