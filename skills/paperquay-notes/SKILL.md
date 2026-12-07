---
name: paperquay-notes
description: 通过 PaperQuay MCP 维护笔记库：按版本读写笔记与文件夹、检索标签与文件夹树、保留锚点并遵循笔记宪章的页面类型与红线约定。当用户要整理论文卡、概念笔记、综述、摘录或笔记文件夹时使用。工具为 search_notes、get_note、list_note_tags、list_note_folders、create_note、update_note、delete_note、create_note_folder、rename_note_folder、delete_note_folder。
---

# PaperQuay 笔记维护

经已配置的 `paperquay` MCP 读写笔记库；入口由用户配置决定，不要擅自改。参数以 `tools/list` 和 `docs/MCP_AGENT_INTEGRATION.md` 为准。PDF 高亮与区域批注用 `list_annotations` 读取，不要把它们当普通笔记覆盖。

## 护栏（先读）

- 桌面应用运行中或运行状态无法确认时，写入工具默认拒绝。请用户先关闭 PaperQuay。
- 确需并行写入时传 `allowWhileAppRunning: true`，并携带读取到的 `expectedUpdatedAt` / `expectedFolderVersions`。这是受检并行写：版本缺失或变化返回 `NOTE_CONFLICT`，不会静默覆盖。
- 写入提交后桌面应用会刷新笔记列表；正在编辑的笔记显示「外部更新」横幅，由用户选择刷新或继续。
- `PAPERQUAY_MCP_WRITE=off` 时所有写入工具禁用，该开关优先于 `allowWhileAppRunning`。
- 存在待应用的 `.pqbackup` 恢复（`<数据目录上级>/PaperQuay-restore/pending.json`）时返回 `BACKUP_RESTORE_PENDING`，`allowWhileAppRunning` 无法覆盖，需先启动应用完成恢复。

## 笔记工具

| 工具 | 说明 |
| --- | --- |
| `search_notes` | 只读。批量向量 KNN + FTS5 BM25 + RRF 混合检索，可按 `paperId`、`linkedPaperId`、`pageKind`、`tag`、`type`、`noteIds` 过滤；返回 `retrievalMode`、`channels`（`vector`/`fts`/`exact`/`like`）、`warning`；空查询按置顶与更新时间排序返回 |
| `get_note` | 只读。按 ID 读取结构化 `contentJson`（`contentFormat: "tiptap-json"`，超 2 MB 省略并置 `contentJsonTruncated`）、分页 `contentText`、标签、文件夹、双链、锚点与 `updatedAt`；`nextOffset` 继续读取，单次 `limit` 上限 20000 字符，锚点最多返回 100 条 |
| `list_note_tags` / `list_note_folders` | 只读。标签与使用次数 / 文件夹树（含 `updatedAt`，写入前作为版本） |
| `create_note` | 新建；`title`、`content` 至少一个非空；`type` 为 `standalone`（默认）/`highlight`/`area`/`ai-chat`；`tags` 去 `#`、最多 30 个；可带 `paperId`、`pageKind`、`folderId` |
| `update_note` | 局部更新 `title`/`content`/`contentJson`/`tags`/`pageKind`/`folderId`/`paperId`（`content` 与 `contentJson` 互斥，至少传一项；`paperId` 传空串转为全局笔记）；需 `expectedUpdatedAt` |
| `delete_note` | 软删除并移出全文索引；需 `expectedUpdatedAt` |
| `create_note_folder` / `rename_note_folder` / `delete_note_folder` | 文件夹管理；改名需版本，删除需目标版本 + `expectedFolderVersions`，其中笔记移到未分类并返回受影响 ID 与新版本 |

正文中的 `[[笔记标题]]` 在目标已存在时解析为双链，`#标签` 合并进标签。

## 写入流程（先读后写）

1. `get_note` / `list_note_folders` 读取目标与版本。
2. 只传需要修改的字段；`tags` 是整体替换，`pageKind` / `folderId` / `paperId` 传空串分别表示清除页面类型、移到未分类、解除文献绑定。
3. 冲突（`NOTE_CONFLICT`）时重新读取、合并本地意图，再用最新版本重试，不要自动覆盖。
4. 写入后回读，核对标题、正文、标签、文件夹与 `updatedAt`，报告实际变更。

## 笔记宪章（红线）

1. **Tiptap JSON 是唯一事实源**：`update_note` 传 `content`（Markdown）时由共享解析器重建富文本 JSON 并清除 HTML 缓存，标题、列表、内联格式、代码块、引用块、表格、公式、双链与标签可重建，只有已知锚点 ID 和唯一匹配本地文献的 `[n]` 引用恢复为专用节点；如需在保留复杂富文本或摘录锚点块的前提下改写正文，优先基于 `get_note` 返回的 `contentJson` 精确修改并传 `contentJson`（不要与 `content` 同传）。
2. **锚点 ID 不可丢**：含锚点的笔记更新正文时，新 `content` 或 `contentJson` 必须保留每个 `paperquay://anchor/<id>` 链接或 `noteAnchorBlock`；缺少任一锚点时服务返回 `NOTE_ANCHOR_MISSING` 并拒绝正文更新，此时只改标题、标签、文件夹或页面类型。
3. **提炼可以自由，证据必须保真**：可以改写提炼正文，不得改写原文快照或伪造锚点。

摘录卡锚点块与原文快照无法从纯 Markdown 还原，不要用 Markdown `content` 覆盖这类笔记正文；含文献引用或表格的笔记用 `content` 覆盖时须保留 `[n]` + 文末参考文献列表和表格语法，否则改用 `contentJson` 或只改元数据字段，建议在应用内编辑。

## 文件夹与 Vault

- 级联删除先读 `list_note_folders`，把所有受影响父子文件夹的 `updatedAt` 作为 `expectedFolderVersions` 传入；任一变化整批拒绝并返回 `NOTE_CONFLICT`。
- 删除文件夹会把其中笔记移到未分类，不删除笔记。
- Vault 同步只由用户触发：手动同步，或用户在设置中显式开启定时同步。挂载笔记页不会隐式同步。冲突会保留 `--conflict-YYYYMMDD-HHmmss.md` 副本，不要删除冲突文件。

## 页面类型

`paper-card`（论文卡片）、`concept`（概念）、`synthesis`（综述）、`qa`（问答）、`excerpt`（摘录卡）、`index`（索引）、`log`（日志）、`overview`（总览）。详见 PaperQuay 仓库 `docs/notes-charter.md`。

## 整理流程

1. 用 `search_notes`、`list_note_folders`、`list_note_tags` 找到目标，必要时用 `get_note` 分页读取完整正文及锚点。
2. 列出待修改或删除的笔记、字段与版本；删除前取得用户明确确认，不批量删除。
3. 先建文件夹树，再用 `update_note` 改 `folderId` 移动笔记；仅传需要修改的字段。
4. 写入后重新读取目标，核对字段、锚点及操作结果，并报告失败或跳过的项目。

## 接入与证据边界

- 当前会话工具列表没有 `paperquay` MCP 工具时，提示用户按 PaperQuay 设置页或 `npm run mcp:doctor` 完成接入并开启下一轮。禁止手写临时 JSON-RPC 脚本绕过客户端权限与审计层。
- `aiSummary` 仅作阅读导航地图，不得直接作为精确数字或结论依据。关键数值、表格与原文内部矛盾必须回查原文页码或图表。
- `search_notes` 出现 FTS 滞后 `warning` 时，已自动通过 LIKE 补全。提示用户打开 PaperQuay 桌面端自动重建索引。
