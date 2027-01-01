---
name: paperquay-notes
description: PaperQuay 笔记、批注、书签与侧边栏 QA 维护（支持 pq CLI 优先与 MCP 双轨）：搜索、创建、修改或恢复笔记与文件夹、管理笔记索引/回收站/修订/反链、经 noteStore 维护 PDF 批注与书签、管理并蒸馏侧边栏 QA 会话，并增量刷新 overview/log 导航。CLI 总纲见 paperquay-cli，文库管理用 paperquay-library-manage，Zotero 同步用 paperquay-zotero-sync，只读检索用 paperquay-knowledge-search。
---

# PaperQuay 笔记、批注与 QA 维护

`aiSummary` 仅作导航材料；缺少工具时直接说明接入缺失，不以脚本直连 SQLite 绕过 `noteStore`。

## 调用入口优先级（`pq` CLI 优先 vs MCP）

- **有终端时优先使用 `pq` CLI**（总控规范见 `paperquay-cli`）：
  - 笔记检索与维护：`pq note search "<query>" --fields id,title,updatedAt --json`、`pq note create --title "<title>" --content @card.md --json`、`pq note index-status --json`、`pq note rebuild-index --jsonl`
  - 批注、书签与 QA 快捷子命令：`pq annotation create --paper-id <paperId> --excerpt "<text>" --page-number 1 --json`、`pq bookmark upsert --paper-id <paperId> --page-number 1 --title "<title>" --json`、`pq qa rename --session-id <sessionId> --title "<title>" --json`
  - 零 MCP Schema 开销，支持 `@file` / `--input-json -` 传入完整 `contentJson`；桌面端运行中按授权附 `--allow-parallel`。
- **无终端或需读取 MCP Resource `paperquay://notes/charter` 时**回退已连接的 `paperquay` MCP。

## 工具清单

- **只读**：`search_notes`（`pq note search --json`）、`get_note`（`pq note get <noteId> --json`）、`list_note_tags`（`pq note tags --json`）、`list_note_folders`（`pq note folders --json`）、`get_notes_index_status`（`pq note index-status --json`，检查 FTS5/向量覆盖与滞后）、`list_note_trash`（`pq note trash --json`，可恢复软删笔记）、`list_note_revisions`（`pq note revisions <noteId> --json`，修订历史或按 `revisionId` 读快照）、`get_note_backlinks`（`pq note backlinks <noteId> --json`，入向 `[[双链]]` 及未链接提及）、`list_qa_sessions`（`pq qa list --json`）、`get_qa_session`（`pq qa get <sessionId> --json`）、`list_annotations`（`pq annotation list <paperId> --json`）、`list_pdf_bookmarks`（`pq bookmark list <paperId> --json`）。
- **写入（笔记与文件夹）**：`create_note`（`pq note create --title "<title>" --content @card.md --json`）、`update_note`（`pq note update <noteId> --input-json @patch.json --json`）、`delete_note`（`pq note delete <noteId> --json`）、`restore_note`（`pq note restore <noteId> --json`，无损恢复软删笔记及全部锚点与 `contentJson`）、`rebuild_notes_index`（`pq note rebuild-index --jsonl`，`mode` 支持 `"auto"`/`"fts"`/`"hybrid"`）、`create_note_folder`（`pq note create-folder "<name>" --json`）、`rename_note_folder`（`pq note rename-folder --folder-id <folderId> --name "<name>" --json`）、`delete_note_folder`（`pq note delete-folder <folderId> --json`）。
- **写入（批注、书签与 QA 会话）**：`manage_annotations`（`pq annotation create --paper-id <paperId> --excerpt "<text>" --page-number 1 --json`，**全程经 `noteStore` 读写**，严格保真 Tiptap `contentJson` 与 `noteAnchorBlock`/`paperquay://anchor/<id>` 锚点，支持软删恢复与笔记索引同步）、`manage_qa_sessions`（`pq qa rename --session-id <sessionId> --title "<title>" --json`，严守 `UPSERT` 禁 `INSERT OR REPLACE`，支持创建、重命名、调范围、版本校验覆盖与事务级级联删消息）、`manage_pdf_bookmarks`（`pq bookmark upsert --paper-id <paperId> --page-number 1 --title "<title>" --json`，新增/更新或删除 PDF 书签）。

## 按需参考

- **笔记宪章（页面类型、命名、双链与摘录红线）**：优先读取 MCP Resource `paperquay://notes/charter`，或同目录 `references/notes-charter-summary.md`。
- **QA 定期蒸馏与总览保鲜**：排查未沉淀侧边栏问答、转为带原文锚点的 `paper-card`/`qa` 笔记或刷新 `overview`/`log` 时，先读 `references/qa-distill-and-overview-refresh.md`。

## 写入护栏与完成判据

1. **先读后写**：修改/删除前先读目标与版本号；发生 `NOTE_CONFLICT` 时重读并合并意图，绝不盲目覆盖。
2. **双写档位与不可绕过底线**：默认严格档下桌面端运行中拒写，须经用户要求传 `allowWhileAppRunning: true`（CLI 传 `--allow-parallel`）并携带 `expectedUpdatedAt` / `expectedFolderVersions`；显式开启自主并行写后按 Class A/B/C 协调（全文覆盖类属 Class C，仍严守版本校验与脏草稿保护）。`PAPERQUAY_MCP_WRITE=off` 与 `BACKUP_RESTORE_PENDING` 永不可绕过。
3. **锚点保真红线**：修改含锚点笔记或批注正文时，基于 `get_note` 返回的 `contentJson` 精确编辑，完整保留每个 `paperquay://anchor/<id>` 与 `noteAnchorBlock`（丢失将触发 `NOTE_ANCHOR_MISSING`）。
4. **删除确认**：删除笔记、批注、QA 会话或文件夹前说明影响范围（及软删可经 `list_note_trash`/`restore_note` 恢复的边界）并取得确认。
5. **完成判据**：写入后回读目标笔记/批注/书签/会话或索引状态，报告实际落地结果与版本。
