---
name: paperquay-knowledge-search
description: PaperQuay 本地文献库、RAG 证据、图表、批注、知识图谱邻域与阅读笔记检索。当用户要查文献库里有没有某篇论文、根据已入库论文回答、按页码或段落找证据、先看论文大纲再精读、查看论文插图或表格、查看论文的局部图谱关联（互引/语义相似/自定义关系/共同作者）、查看自己对某篇论文的高亮批注时使用。只读工具为 search_papers、get_library_overview、get_paper_details、get_paper_graph_neighbors、get_paper_brief、get_paper_outline、list_categories、search_knowledge_base、read_paper_content、read_paper_figure、list_paper_references、export_citations、list_annotations、search_notes、get_note、list_note_tags、list_note_folders。写文库改用 paperquay-library-manage；Zotero 同步改用 paperquay-zotero-sync；笔记维护改用 paperquay-notes。
---

# PaperQuay 知识库检索

只调用已配置的 `paperquay` MCP 只读工具。入口由用户配置决定（安装版是 `PaperQuay.exe` + `resources/paperquay-mcp/server.cjs` 或免 `env` 包装器 `paperquay-mcp.cmd` / `paperquay-mcp.sh`，开发版是 `bin/paperquay-mcp.cjs`），不要擅自改配置入口。参数以 MCP `tools/list` 和仓库 `docs/MCP_AGENT_INTEGRATION.md` 为准，不要在这里复制整份 schema。

## 工具分组

- 家底与文献：`get_library_overview`、`search_papers`、`get_paper_details`、`list_categories`
- 单篇上下文与图谱：`get_paper_brief`、`get_paper_outline`、`list_annotations`、`get_paper_graph_neighbors`
- 知识库：`search_knowledge_base`、`read_paper_content`、`read_paper_figure`
- 引用：`list_paper_references`、`export_citations`
- 笔记：`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`

`ragEnabled: false` 的文献已移出本地知识库，不会出现在 `search_knowledge_base` 结果里，`read_paper_content` 对其返回空。

## 检索顺序

1. 范围不清楚时先用 `get_library_overview` 看总量、分类分布和索引健康，避免盲搜；只在需要标签时传 `includeTags`。
2. 用 `search_papers` 找论文 ID。除 `query`、`tag`、`categoryId` 外，可按 `author`、`yearFrom`/`yearTo`、`ragEnabled` 过滤，用 `sort`（`recent`/`year`/`title`）和 `offset` 分页；响应里的 `matchedTotal` 与 `hasMore` 用来判断是否继续翻页。
3. 要读某篇时，先调 `get_paper_brief` 一次拿齐元数据、附件/翻译状态、索引状态、大纲、批注、笔记统计和参考文献；只有需要完整字段或 `updatedAt` 时才单独调 `get_paper_details`。
4. 长文先用 `get_paper_outline` 看章节骨架，再决定读哪几页。`blockId` 与 `read_paper_figure` 同一规则，可直接复用。
5. 用 `search_knowledge_base` 取证据。保留每条结果的 `paperId`、`paperTitle`、`pageNumber`、`blockId`、`snippet`、`score`、`channels`，以及响应的 `retrievalMode` 和 `warning`。
6. 解释命中片段前，用 `read_paper_content` 读取相邻正文。默认 `sourceType: "auto"` 按页优先 MinerU，缺页回退 PDF 文本并去重。支持 1-based `pageNumber`、闭区间 `pageStart`/`pageEnd`（最多 20 页）、`offset` 和 `limit`（上限 100），查看 `matchedTotal`、`hasMore`、`nextOffset` 与 `pageNotice`。
7. 涉及插图或表格时，用 `read_paper_figure` 按 `blockId` 精确取块（`pageIndex` 或 `pageNumber` 作回退）。图片块在 8 MiB 内返回 MCP image content block；表格返回结构化文本；超限、缺失或客户端不支持看图时，只能依赖图注与表格文本，并明确说明没有真正查看图片。
8. 需要查看单篇文献的局部知识网络时，用 `get_paper_graph_neighbors` 一次拉取本地互引（`cites`/`citedBy`）、ABTT 互近邻语义相似论文、自定义关系、共同作者与关联笔记；缺 RAG 或笔记库时会在 `warnings` 中提示降级。
9. 需要了解某篇论文完整参考文献时用 `list_paper_references`；`inLibrary: true` 的条目可以直接转成 `paperId` 继续精读。需要导出参考文献时用 `export_citations`（`bibtex`/`ris`/`csl-json`，单次最多 50 篇），不要凭记忆手写书目。
10. `list_annotations` 读取用户自己标的高亮与区域批注（页码、原文、批注、颜色、bbox），适合回答「我在这篇里标记了什么」。它只读，不创建批注。
11. `search_notes` 只检索用户笔记，可按 `paperId`、`linkedPaperId`、`pageKind`、`tag`、`type`、`noteIds` 过滤。`get_note` 读正文与结构化 `contentJson`，被截断时按 `nextOffset` 继续。

## 检索范围

桌面阅读器的三档范围由 `paperId` 控制：

- 当前文献：给 `search_knowledge_base` 传单个 `paperId`。
- 选定文献：逐篇分别调用，各自保留本篇章的命中，不合并掉论文身份。
- 全库：省略 `paperId`，用一个全局 `limit`。只有已建索引且 `ragEnabled` 的文献参与。

文献没有可用索引时报告为「跳过」，不要把它当成没有相关证据，也不要为了检索触发整库重建索引。

## 检索模式

`search_knowledge_base` 与 `search_notes` 都支持 `mode`：`auto`（默认，有可用 Embedding 才混合检索）、`hybrid`（强制尝试混合，不可用时降级并返回 `warning`）、`keyword`（只用关键词，不发起网络请求）。`channels` 标明命中通道：`vector`、`fts`、`exact`、`like`；`vector` + `fts` / `exact` 多通道命中可信度最高，`exact` 覆盖双字中文术语、双字英文缩写及公式/文献编号精确信号，仅 `vector` 时防语义跑题，`like` 属于分词失败或零命中后的模糊回退。环境变量 `PAPERQUAY_MCP_EMBEDDING=off`（不区分大小写）时强制关键词检索。

## 证据规则

- 区分原文和你的综合。
- 能定位时引用论文标题、页码和块，格式 `[n] (《标题》, 第 P 页)`；有图注时一并给出。
- 跨文献引用只说明来源身份（标题、页码、块），不要声称阅读器已切换文献或打开了原文。
- 不编造来源、页码、块或检索结果。
- 关键词检索、索引缺失、图片超限或出现 `warning` 而限制把握时，直接说明。
- 这些工具只读。文库修改、翻译版 PDF 和笔记写入分别属于另外三个技能。

## 接入与证据边界

- 当前会话工具列表没有 `paperquay` MCP 工具时，提示用户按 PaperQuay 设置页或 `npm run mcp:doctor` 完成接入并开启下一轮。禁止手写临时 JSON-RPC 脚本绕过客户端权限与审计层。
- `aiSummary` 仅作阅读导航地图，不得直接作为精确数字或结论依据。关键数值、表格与原文内部矛盾必须回查原文页码或图表。
- `search_notes` 出现 FTS 滞后 `warning` 时，已自动通过 LIKE 补全。提示用户打开 PaperQuay 桌面端自动重建索引。

`get_paper_brief.notes` 仅统计当前论文关联笔记，按 `paper_id`、`linked_paper_id`、`note_paper_links` 三路并集去重。`outlineLimit` 范围 1–200、默认 30，`outlineMaxDepth` 范围 1–6、默认 2，`includeAiSummary` 默认 true。检查 `outline.truncated`、`outline.returned` 和 `aiSummaryMeta`。

`get_paper_outline`、`get_paper_brief.outline.sections`、`list_annotations` 和 `read_paper_figure` 双标 0-based `pageIndex` 与 1-based `pageNumber`。对外引用统一使用 `pageNumber`，勿混用两种页码。
