# 2026-12-03 - Batch 3B（3.3）：侧边会话持久化迁入 SQLite、无损迁移与跨文献检索

- 分支：`feat/qa-sessions-sqlite-storage`（基于含 Batch 3A 的 `main` `131e9d8`）
- 关联计划：[docs/plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md](../plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md)（Batch 3.3 / 决策 D4；Batch 4 知识图谱留待后续批次）

## 现象

1. **侧边会话受限于 `localStorage` 配额与静默淘汰**：`src/utils/paperHistory.ts` 将完整 `qaSessions` 写入浏览器 `localStorage` 并截断单会话为最近 40 条消息；满配额时 `evictOldestHistoryEntries` 会静默淘汰 50% 最旧论文的历史记录（连带阅读进度与问答记录）。
2. **缺少跨文献全局会话与跨会话关键词搜索**：会话严格绑定在单篇论文 `workspaceId` 下，用户在 `selected` / `library` 多文献范围发起对话后难以跨已打开论文续聊，历史弹窗也无法按会话标题或消息正文检索过往讨论。

## 根因

见上述计划文档 §3.3 分析：浏览器 `localStorage` 不适合承载不断增长的多轮对话与引用/思考过程数据，且缺乏结构化索引与统一 `.pqbackup` 数据库快照支持。

## 修改

1. **SQLite 主库 Schema、存储层与 IPC 注册**
   - `electron/backend/qaSessionStore.cjs`（新增，已纳入 `tsconfig.checkjs.json`）：
     - 在现有主库 `paperquay-library.sqlite`（复用 `libraryDatabaseStore.cjs` 连接，并在 `createSchema` 中自动建表，且 `clearData` 不清空会话表）新增 `qa_sessions`（`id`、`scope_type`、`workspace_id`、`title`、`rag_scope_mode`、`scope_paper_ids_json`、`preset_id`、`created_at`、`updated_at`）、`qa_messages`（`id`、`session_id`、`seq`、`role`、`content`、`thinking`、`thinking_duration_ms`、`model_id`、`model_label`、`render_mode`、`qa_context_json`、`citations_json`、`attachments_meta_json`、`created_at`，外键 `ON DELETE CASCADE`）、组合索引及 FTS5 `qa_search_fts`（`tokenize='trigram'`，标题行与消息行分离索引以保证 `matchedIn`/`matchedSnippet` 精确度，配合 `<3` 字符中文双字词/英文缩写 `LIKE` 兜底与跨字段多词 `AND` 匹配）。
     - 严格遵守 `AGENTS.md` 红线：全量写入使用 `INSERT ... ON CONFLICT(id) DO UPDATE SET ...`（UPSERT），禁止 `INSERT OR REPLACE`；不限制单会话消息条数；持久化附件元信息时自动剥离 `dataUrl`/`textContent` 大字段；提供 `remapQaSessionPathsInDb` 供 `.pqbackup` 恢复阶段调用。
   - `electron/backend/qaSessionCommands.cjs`（新增，已纳入 `tsconfig.checkjs.json`）、`electron/backend.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs`、`src/services/ipcCommands.ts`、`src/types/reader.ts`：
     - 注册并校验 7 个类型化 IPC 命令：`qa_sessions_list`、`qa_sessions_get`、`qa_sessions_upsert`、`qa_sessions_rename`、`qa_sessions_delete`、`qa_sessions_search`、`qa_sessions_import_batch`。

2. **一次性 `localStorage → SQLite` 无损静默迁移与存储减负**
   - `src/utils/paperHistory.ts` & `src/services/qaSessions.ts`（新增）& `src/app/App.tsx`：
     - 新增 `collectLegacyLocalStorageQaSessions()` 全量扫描 `paper-reader-paper-history-v1` 及所有 `paper-reader-paper-history-v2:*` 分片（含未登记在 `index-v2` 中的分片），跳过空白默认会话、剥离空 assistant 占位并按最新 `updatedAt` 去重。
     - 应用启动及阅读器首次加载会话时，经单飞 `ensureQaSessionsMigratedToSqlite()` 按 50 条分批、以 `conflictStrategy: 'keep-newer'` 幂等导入 SQLite（绝不覆盖 SQLite 中更新的会话），完成后写入 `paperquay:qa-sessions-sqlite-migrated:v1` 标记，并保留原 `localStorage` 分片一个版本的只读兜底。
     - 迁移完成后，`savePaperHistory` 仅在 `localStorage` 保留阅读位置、热力图、批注与 `selectedQaSessionId` 等轻态字段，不再写入 `qaSessions` 正文，根治满额淘汰隐患。

3. **侧边会话 UI、跨文献全局会话与搜索接入**
   - `src/stores/useReaderQaStore.ts`、`src/features/reader/hooks/readerTabContext.ts`、`src/features/reader/documentReaderShared.ts`、`src/features/reader/Reader.tsx`、`src/features/reader/hooks/useReaderDocument.ts`、`src/features/reader/hooks/useReaderQa.ts`、`src/features/reader/hooks/useReaderNotes.ts`、`src/features/reader/assistantSidebarChat.tsx`、`src/features/reader/AssistantSidebar.tsx`、`src/features/reader/readerAssistantSidebarProps.ts`、`src/features/reader/ReaderWorkspace.tsx`、`src/features/reader/DocumentReaderTab.tsx`：
     - 读写切换至 SQLite，保留后台 Tab 流式回答完成后立即落盘、切会话保留草稿、重试/编辑/删除、整段导出 Markdown 与存为笔记（支持全局与跨文献会话）及 Web 兜底模式不回退；通过 `subscribeQaSessionMutations` 保持多标签页全局/共享会话实时同步。
     - 会话历史弹窗新增**跨会话防抖关键词搜索**（按标题与消息正文过滤，展示命中片段与位置）、**「当前文献 / 跨文献全局 / 全部会话」三态视图切换**、跨文献来源徽章及「新建全局会话」入口；在 `selected` / `library` 范围发起新会话或在空白会话切换范围时自动归属为全局跨文献会话，可在任意打开论文的标签页继续查看与追问。

4. **`.pqbackup` 备份导出与导入恢复适配**
   - `electron/backend/backupDatabaseWorker.cjs`、`electron/backend/backupSources.cjs`、`electron/backend/backupImport.cjs`、`src/app/settings/BackupTransferSection.tsx`：
     - 备份快照（`VACUUM main INTO`）自动包含 `qa_sessions` / `qa_messages` / `qa_search_fts`，并在表存在时统计 `qaSessions` / `qaMessages` 计数写入 `manifest.counts` 与恢复校验（兼容旧备份无表场景）及设置页中文/英文计数标签。
     - 恢复阶段在 `updateLibraryPaths` 同一事务内调用 `remapQaSessionPathsInDb`，优先使用附件最终改绑路径再回退到包内路径映射与按根映射，一致重映射 `standalone:<path>` `workspace_id`、附件 `filePath` 与引用 `documentKey`，同时保持 `native-library:<paperId>` 与 `scope_paper_ids_json` 文献 ID 映射一致。

## 验证

- **构建与类型检查**：`npm run build`（`bundle-preload.cjs` + 6 套 `tsconfig` `tsc --noEmit`（含新增 `.cjs` 的 `checkJs`）+ `vite build`）通过（0 errors）。
- **新增与更新单测**：
  - 新增 `tests/qaSessionStore.test.ts`（5 项：无 `INSERT OR REPLACE` 静态守护、UPSERT 幂等/不误删子消息/120 条超长会话/附件脱敏/主库 `save` 保活、单篇 vs 全局隔离与跨会话标题/正文/中文双字词/英文缩写/跨字段多词搜索、`localStorage → SQLite` 迁移幂等与冲突保护及减负、真实 `.pqbackup` 导出→检视→暂存→恢复往返与路径/ID 重映射），全部 **5/5 通过**。
  - 更新 `tests/ipcCommandRegistry.test.ts` 补齐 7 个 `qa_sessions_*` 命令的合法与非法参数校验，全部通过。
- **全量单测**：`npm test` 共 **1,652 项**，**1,641 通过、10 跳过、1 项环境受限失败**（`tests/mcpClientLaunch.test.mjs` 在 Agent 沙盒内拉起 `electron.exe` 退出码 `2147483651`，属 `memory/paperquay-local-env.md` 已知沙盒限制，与本次改动无关）。
