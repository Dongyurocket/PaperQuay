# QA 定期蒸馏与总览保鲜 SOP

适用场景：巡检未沉淀的侧边栏问答会话，将其无损沉淀为带原文锚点的 `paper-card`/`qa` 笔记，并增量保鲜 `overview` 总览页与 `log` 日志页。有终端时优先用 `pq` CLI 执行读写并用 `@file` / `--input-json` 传递结构化 `contentJson`。

## 必需工具

- 会话读取：`list_qa_sessions`（`pq qa list --min-message-count 4 --undistilled-only --json`）、`get_qa_session`（`pq qa get <sessionId> --json`）
- 笔记读写：`search_notes`（`pq note search --page-kind overview --json`）、`get_note`（`pq note get <noteId> --json`）、`list_note_folders`（`pq note folders --json`）、`create_note`（`pq note create --input-json @note.json --json`）、`update_note`（`pq note update <noteId> --input-json @patch.json --json`）

## 四步标准流程

### 1. 轻量巡检未沉淀会话

1. 执行 `pq qa list --min-message-count 4 --undistilled-only --json`（MCP：`list_qa_sessions`，推荐 `minMessageCount: 4`、`undistilledOnly: true`）筛出高密度且 `distilledNoteIds` 为空的会话。
2. 检查 `paperHasCardNote`：核心文献已有深聊但为 `false` 时，优先建议沉淀为 `paper-card`。

### 2. 候选蒸馏清单确认（写前门禁）

汇总候选会话（`sessionId`、标题、`messageCount`、关联文献、拟用 `pageKind` 与目标文件夹），等待用户勾选确认；未经确认不批量新建笔记。

### 3. 无损溯源沉淀

1. 对选中会话执行 `pq qa get <sessionId> --json`（MCP：`get_qa_session`）读取完整讨论与每条 assistant 消息的 `citations`。
2. 按 Notes Charter 提炼正文，区分原文证据、问答结论与待验证缺口。
3. 执行 `pq note create --title "<title>" --content @card.md --from-qa-session-id <sessionId> --page-kind qa --json`（MCP：`create_note`）：
   - 传 `fromQaSessionId`（及按需 `qaMessageIds`）自动写入 `aiChatId`/`aiChatMessageIds`，并在省略 `anchors` 时自动带入选中消息的已定位引用作为 `noteAnchorBlock`；
   - 显式传 `anchors` 时必须使用真实 MinerU `blockId`（伪造 ID 会被服务端拒绝）；无 MinerU 解析的纯 PDF 文献提供 `pageNumber` 与非空 `excerpt` 走页级降级；
   - 行内跳转可用 `[P页码](paperquay://anchor/<id>)`。

### 4. 总览保鲜与完成判据

1. 通过 `pq note search --page-kind overview --json`（`search_notes`）找到已有 `overview` 与近期 `log` 笔记，更新前先 `pq note get <noteId> --json`（`get_note`）获取完整 `contentJson` 与 `updatedAt`。
2. 仅在 `contentJson` 上增量追加 `[[双链]]` 或关联项，完整保留既有 `paperquay://anchor/<id>` 与 `noteAnchorBlock`，带 `expectedUpdatedAt` 执行 `pq note update <noteId> --input-json @patch.json --json`（`update_note`）。
3. **完成判据**：重跑 `pq qa list --undistilled-only --json`（`list_qa_sessions`）核验已沉淀会话已移出待蒸馏清单，汇报新建笔记、更新总览与跳过项。
