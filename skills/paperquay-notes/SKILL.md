---
name: paperquay-notes
description: 当用户要在 PaperQuay 搜索、创建、修改或整理笔记与文件夹时使用。涵盖页面类型、双链、锚点保真和写入版本护栏；文献库管理、Zotero 同步与只读正文检索交给各自 Skill。
---

# PaperQuay 笔记维护

通过已配置的 `paperquay` MCP 操作。工具和参数以 `tools/list` 为准；宪章按需读取 MCP Resource `paperquay://notes/charter` 或同目录 `references/notes-charter-summary.md`。批注用 `list_annotations` 读取，不把批注覆盖成普通笔记。

## 主要工具

只读：`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`、`list_qa_sessions`、`get_qa_session`。写入：`create_note`、`update_note`、`delete_note`、`create_note_folder`、`rename_note_folder`、`delete_note_folder`。

## 专项流程

- **QA 定期蒸馏与总览保鲜**：当用户要求排查未沉淀的侧边栏问答、将问答转为带原文锚点的 `paper-card`/`qa` 笔记或刷新 `overview`/`log` 导航时，先读取 `references/qa-distill-and-overview-refresh.md`。

## 写入护栏

1. 先读目标与版本，再只提交用户要求的字段；冲突后重新读取并合并意图。
2. 应用运行中默认拒绝写入；并行写须由用户明确要求并携带 `expectedUpdatedAt` 或级联 `expectedFolderVersions`。
3. `PAPERQUAY_MCP_WRITE=off` 与待恢复备份护栏不可覆盖。删除笔记前说明目标并取得明确确认。
4. 含锚点笔记改正文时优先从 `get_note` 精确修改 `contentJson`。不能丢失任何锚点链接或 `noteAnchorBlock`；纯 Markdown 无法表达摘录原文快照。
5. 写入后回读并报告实际结果。

笔记宪章坚持结构化 JSON 为事实源、锚点保真、提炼与证据分离。`aiSummary` 只是导航材料。
