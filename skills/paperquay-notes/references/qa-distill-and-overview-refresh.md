# QA 定期蒸馏与总览保鲜流程

适用场景：定期巡检 PaperQuay 侧边栏问答会话，将高价值讨论无损沉淀为带原文锚点的 `paper-card` 或 `qa` 笔记，并增量保鲜 `overview` 总览页与 `log` 日志页。

## 必需工具

- 会话巡检与读取：`list_qa_sessions`、`get_qa_session`
- 笔记查重与读取：`search_notes`、`get_note`
- 无损锚点写入与刷新：`create_note`、`update_note`

## 四步标准流程

### 1. 轻量巡检未沉淀会话

1. 调用 `list_qa_sessions(minMessageCount, undistilledOnly, limit)`（推荐 `minMessageCount: 4`、`undistilledOnly: true`）筛出高密度且尚无关联沉淀笔记（`distilledNoteIds` 为空）的问答会话；
2. 同时关注返回字段 `paperHasCardNote`：若某篇核心文献已有深聊但 `paperHasCardNote` 为 `false`，优先标记为「建议沉淀为 `paper-card`」。

### 2. 候选蒸馏清单确认（写入门禁）

1. 按文献或研究主题汇总候选会话列表（包含 `sessionId`、标题、`messageCount`、关联文献与拟用 `pageKind`：`paper-card` 或 `qa`）；
2. 将候选清单交由用户勾选确认，明确目标文件夹（可配合 `list_note_folders`）及是否同步回链总览页，未经确认不批量新建笔记。

### 3. 无损溯源沉淀

1. 对用户选中的每条会话，调用 `get_qa_session(sessionId)` 读取完整讨论内容与每条 assistant 消息的 `citations`；
2. 按 Notes Charter 提炼结构化 Markdown（区分原文证据、问答结论与待验证缺口，不把 `aiSummary` 冒充原文依据）；
3. 调用 `create_note(title, content, paperId, pageKind, fromQaSessionId, qaMessageIds, anchors, allowWhileAppRunning)`：
   - 传入 `fromQaSessionId` 自动写入 `aiChatId` / `aiChatMessageIds`，并在省略 `anchors` 时自动带入选中消息的已定位引用作为 `noteAnchorBlock`；
   - 如需显式指定或补充 `anchors`，必须使用真实存在的 MinerU `blockId`（伪造或不存在的 `blockId` 会被服务端拒绝）；无 MinerU 解析的纯 PDF 文献提供 `pageNumber` 与非空 `excerpt` 走页级锚点降级；
   - 正文中可使用 `[P页码](paperquay://anchor/<id>)` 绑定行内跳转链接。

### 4. 总览与日志增量保鲜

1. 通过 `search_notes(query)` 查找已有 `overview` 与近期 `log` 笔记；
2. 更新任何已有笔记前，先调用 `get_note(noteId)` 获取完整 `contentJson` 与 `updatedAt`；
3. 仅在 `contentJson` 上做增量回链（新增 `[[双链]]` 条目或灵感关联），**严禁覆盖或丢弃任何既有 `paperquay://anchor/<id>` 与 `noteAnchorBlock`**，再携带 `expectedUpdatedAt` 调用 `update_note`；
4. 完成后重调用 `list_qa_sessions(minMessageCount, undistilledOnly)` 核验已沉淀会话已移出待蒸馏清单，并向用户汇报结果。
