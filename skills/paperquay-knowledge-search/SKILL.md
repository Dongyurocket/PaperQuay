---
name: paperquay-knowledge-search
description: 仅当用户要从 PaperQuay 本地文献正文、书目、图表目录或侧边栏问答记录中查找与核对证据时使用。提供只读检索、按块读取及资源读取；笔记编辑、文献导入和 Zotero 同步分别交给对应 Skill。
---

# PaperQuay 本地证据检索

先检查当前会话已连接的 `paperquay` MCP；以 `tools/list` 与 `resources/list` 返回为准。没有工具时说明接入缺失，不猜测库内容，也不调用临时脚本绕过客户端。

## 只读工具

- `search_knowledge_base(query, paperIds)`：混合检索单篇或多篇正文；也可用 `paperId` 限定一篇。保留返回的 `pageNumber`、`blockId`、`channels` 与 `retrievalMode`。
- `read_paper_content(paperId, blockId)`：按 `blockId` 或 `chunkId` 读取邻域；`around` 控制邻居数，`maxChars` 控制字符预算。也可用页码范围读取。
- `list_paper_figures_and_tables(paperId)`：列出图表与表格目录，再按返回的块标识读取。
- `get_paper_brief(paperId)`、`get_paper_outline(paperId)`：先看摘要式书目、解析结构与索引情况，再决定读哪些正文。
- `get_papers_brief(paperIds)`：批量读取多篇文献概要。
- `list_qa_sessions`、`get_qa_session`：查找并承接桌面侧边栏问答。
- 需要关系或引文时使用 `get_paper_graph_neighbors`、`list_paper_references`、`list_annotations`。工具名索引：`search_knowledge_base`、`read_paper_content`、`list_paper_figures_and_tables`、`read_paper_figure`、`get_paper_brief`、`get_paper_outline`、`get_papers_brief`、`list_qa_sessions`、`get_qa_session`、`get_paper_graph_neighbors`、`list_paper_references`、`list_annotations`、`get_library_overview`、`search_papers`、`get_paper_details`、`list_categories`、`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`。其他相关只读工具：`get_library_overview`、`search_papers`、`get_paper_details`、`get_paper_graph_neighbors`、`get_paper_brief`、`get_paper_outline`、`list_categories`、`list_paper_references`、`export_citations`、`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`。笔记维护交由对应 Skill。

## Resources

可用 `resources/read` 读取 `paperquay://library/overview` 与 `paperquay://notes/charter`；动态模板 `paperquay://paper/{paperId}/brief` 和 `paperquay://paper/{paperId}/outline` 提供单篇概要及大纲。

## 证据边界

`aiSummary` 只用于导航。引用数字、结论、图表和原文矛盾必须回到正文证据。定位器状态、检索通道和证据等级见同目录 `references/evidence-and-locator.md`。
