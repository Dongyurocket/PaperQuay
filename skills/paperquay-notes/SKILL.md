---
name: paperquay-notes
description: PaperQuay 笔记维护与侧边栏 QA 蒸馏：搜索、创建、修改或整理笔记与文件夹，将未沉淀的侧边栏问答蒸馏为带锚点笔记，并增量刷新 overview/log 导航。涵盖页面类型、双链、锚点保真与写入版本护栏；文库管理、Zotero 同步与只读正文检索使用对应 Skill。
---

# PaperQuay 笔记维护

通过已连接的 `paperquay` MCP 操作；缺少工具时直接说明接入缺失。`aiSummary` 仅作导航材料。

## 工具

- **只读**：`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`、`list_qa_sessions`、`get_qa_session`、`list_annotations`（批注只读，不覆盖成普通笔记）。
- **写入**：`create_note`、`update_note`、`delete_note`、`create_note_folder`、`rename_note_folder`、`delete_note_folder`。

## 按需参考

- **笔记宪章（页面类型、命名、双链与摘录红线）**：优先读取 MCP Resource `paperquay://notes/charter`，或同目录 `references/notes-charter-summary.md`。
- **QA 定期蒸馏与总览保鲜**：排查未沉淀的侧边栏问答、转为带原文锚点的 `paper-card`/`qa` 笔记或刷新 `overview`/`log` 时，先读 `references/qa-distill-and-overview-refresh.md`。

## 写入护栏与完成判据

1. 先读目标与版本号，只提交用户要求的字段；发生冲突时重新读取并合并意图。
2. 应用运行中默认拒绝写入；受检并行写仅在用户明确要求时开启，并携带 `expectedUpdatedAt` 或级联 `expectedFolderVersions`。`PAPERQUAY_MCP_WRITE=off` 与待恢复备份护栏不可绕过。
3. 删除笔记或文件夹前说明目标与级联影响并取得明确确认。
4. 修改含锚点笔记的正文时，基于 `get_note` 返回的 `contentJson` 精确编辑，完整保留所有 `paperquay://anchor/<id>` 链接与 `noteAnchorBlock`（纯 Markdown 无法表达摘录原文快照）。
5. **完成判据**：写入后回读目标笔记/文件夹，报告实际落地状态与版本结果。
