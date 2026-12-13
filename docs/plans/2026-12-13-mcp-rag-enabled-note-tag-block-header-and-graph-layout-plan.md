# MCP `update_paper`、笔记标签与块头选区、知识图谱社区布局及 Vault 授权死锁根因分析与修复计划

- 日期：2026-12-13
- 状态：**已实施并通过全量门禁验证（v0.6.5）**
- 代码基线：`main` `a208e52`（`v0.6.4`）
- 关联来源：含会话 `0966333f-71cf-46af-ae5a-7cf785e6a83e` 实测发现的 MCP `ragEnabled`、`noteAnchorBlock` 标签污染、块头工具栏选区与 v0.6.4 Vault 同步授权死锁问题
- 关联代码：
  - **问题 1（MCP `update_paper` 暴露 `ragEnabled`）**：`electron/mcp/mcpTools.cjs`、`electron/mcp/domains/papersWrite.cjs`、`electron/mcp/knowledgeMcpService.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/ragMembership.cjs`、`electron/backend/paperMetadataFields.cjs`、`docs/MCP_AGENT_INTEGRATION.md`、`packaging/mcp/`
  - **问题 2-①（笔记标签提取跳过 `noteAnchorBlock`）**：`electron/backend/noteStore.cjs`、`electron/backend/noteSearch.cjs`、`src/features/notes/notesTiptap.ts`、`src/features/notes/NoteEditor.tsx`
  - **问题 2-②（块头工具栏 `user-select: none` 核查与加固）**：`src/features/blocks/blockViewerContent.tsx`、`src/features/blocks/BlockViewer.tsx`、`src/features/blocks/blockSelectionSerializer.ts`、`src/app/index.css`、`src/features/notes/editor/extensions.tsx`、`src/features/notes/NoteDistillPreviewPanel.tsx`、`src/features/reader/RagChunkContextPreview.tsx`
  - **问题 3（知识图谱选主题社区后退化为 45° 斜线）**：`src/features/graph/graphLayout.worker.ts`、`src/features/graph/graphLayoutFallback.ts`、`src/features/graph/graphLayout.ts`、`src/features/graph/graphLayoutMessages.ts`、`src/features/graph/KnowledgeGraphWorkspace.tsx`、`src/features/graph/GraphSidebar.tsx`
  - **问题 4（笔记 Vault 同步 `pathPolicy` 升级授权死锁）**：`electron/backend/noteVault.cjs`、`electron/backend/noteCommands.cjs`、`electron/backend/pathPolicy.cjs`、`electron/backend/mineruCacheCommands.cjs`、`src/services/notes.ts`、`src/services/desktop.ts`、`src/features/notes/notesText.ts`、`src/features/notes/NotesWorkspace.tsx`、`src/features/reader/readerPreferencesContent.tsx`

---

## 0. 执行摘要与问题总览

经逐行核查当前代码基线（`a208e52`）并结合实测复现，5 项问题（4 大类）的现状与根因汇总如下：

| 编号 | 问题现象 / 需求 | 当前 `main` 核查状态 | 精确根因定位 | 核心解决策略 |
| :--- | :--- | :--- | :--- | :--- |
| **1** | MCP `update_paper` 白名单未暴露 `ragEnabled` 字段 | **确认缺失（多层缺口 + 落库静默丢弃陷阱）** | ① `mcpTools.cjs:1038-1084` 与 `papersWrite.cjs:247-256` 未收录 `ragEnabled`；② `libraryDatabaseStore.cjs:971-1015` 刻意将 `rag_enabled` 排除在 `PAPER_TABLE_COLUMNS` / `PAPER_UPSERT_ASSIGNMENTS` 之外以防旧快照覆盖；③ 仅改库标志而未清理 `paperquay-rag.sqlite` 会使 `get_paper_brief`/`get_library_overview` 统计失真 | MCP Schema + `papersWrite.cjs` 白名单放行 `ragEnabled: boolean`；在 `applyPaperChangeToDb` 事务内**显式**执行 `UPDATE papers SET rag_enabled = ?`（不破坏 `savePaper` 防覆盖不变式）；置 `false` 时调用 `service.removeRagIndexes`；返回体补 `ragEnabled` 并重建 `packaging/mcp/` |
| **2-①** | 笔记标签提取误把 `noteAnchorBlock` 内部快照文本（如 `#4`）提取为笔记标签 | **确认存在（且存量污染标签无法手动删除）** | `noteStore.cjs:672` 直接对扁平化 `contentText` 执行 `extractTagsFromText`（正则匹配 `#` + 数字/字母）；前端 `collectText`（`notesTiptap.ts:227-234`）与后端 `textFromJsonContent`（`noteStore.cjs:446-452`）均把 `noteAnchorBlock.attrs.excerpt` 等快照字段拼进 `contentText` | 保留 `contentText` 供 FTS/摘要使用；在 `noteStore.cjs` 新增基于 `contentJson` 的专用标签提取函数，**整块跳过 `noteAnchorBlock`**（含 `attrs` 与嵌套 `content` 子节点）及 `noteAnchorLink`/`paperReference`，仅在无 `contentJson` 时回退纯文本 |
| **2-②** | 块头工具栏（`PARAGRAPH P17 · #4 编辑 AI 重析 原 PDF 切片`）加上 `user-select: none` | **基础已在 `d230374` 实现，但存在 4 处边界缺口与组件回归测试缺失** | `blockViewerContent.tsx:1407-1530` 已在 `[data-block-meta-badge]` 与 `[data-block-action-bar]` 加了 `select-none` + `data-pq-selection-ignore="true"`，`src/app/index.css:5-8` 已设 `user-select: none`，`blockSelectionSerializer.ts` 已做 DOM 剥离。但 CSS 未显式覆盖后代 `*`、`collectSelectedBlockIds` 擦碰相邻块浮动头会误收 `blockId`、`onPointerDown` 忽略选择器漏项、周边摘录卡/预览头未设 `select-none`，且缺少真实 `BlockItem` 渲染测试 | 加固 `[data-pq-selection-ignore="true"], [data-pq-selection-ignore="true"] *`；修复 `collectSelectedBlockIds` 边界误计与 `onPointerDown` 忽略选择器；补齐 `NoteAnchorBlockView` 元信息栏等非正文头 `select-none`；补充渲染真实 `BlockItem` 的回归测试 |
| **3** | 知识图谱选择主题社区（如 `air · mobility`，26 节点 · 55 关系）后节点挤成左上到右下的 45° 对角斜线，点击「重新布局」后正常 | **确认存在（已实测精确复现 `y === x`、`minor = 0`）** | ① **数学主因**：`graphLayout.worker.ts:72` 与 `graphLayoutFallback.ts:56` 调用 `cytoscape({ headless: true, elements, styleEnabled: true })` 时漏传 `layout: { name: 'preset' }`，默认 `NullLayout` 将全部初始坐标（含黄金角螺旋）清零为 `(0, 0)`；② **触发链路**：`KnowledgeGraphWorkspace.tsx:812-863` 将社区/分面/视图切换统统走 `incremental: true, fit: false`（`randomize: false` 跳过谱初始化），CoSE 对 `(0, 0)` 重合正方形节点按 `slope = 1.0`、`directions = [1, 1]` 推开，600 次迭代全部锁死在 `y === x`；③ **缓存投毒**：退化斜线被写入 `localStorage['paperquay-graph-positions-v2']` | ① 无头 `cytoscape` 显式传入 `layout: { name: 'preset' }`（抽共用构图函数）；② 社区/分面/视角/低重合切换走「校验缓存 → 否则全量布局 + `fit: true`」，仅同上下文小幅刷新走增量布局；③ 增加 `isDegenerateGraphLayout` 共线检测，读写缓存拒绝退化坐标并自愈已投毒缓存，增量结果退化时自动回退全量布局 |
| **4** | 升级到 v0.6.4 后点击「同步笔记 vault」报错「同步笔记 vault 失败」，且界面无入口重新选择/授权目录（死锁） | **确认存在（已隔离复现三环死锁）** | ① **升级未迁授权**：`noteVault.cjs:984-986, 1353` 与 `noteCommands.cjs:148-153` 通过 `pathPolicy.isWriteAllowed(path.join(dir, '.paperquay-vault.json'))` 校验，`pathPolicy.cjs:237-248` 的 `writeRoots()` 不含旧配置 `notesVaultDir`；② **错误被吞**：两处后端报错均无稳定错误码前缀，`notes.ts:282` 回落为笼统 `NOTE_VAULT_SYNC_FAILED`；③ **UI 死锁**：`NotesWorkspace.tsx:1060` 仅在 `!settings.dir` 时弹目录选择框，设置页 `readerPreferencesContent.tsx:661-722` 缺少 Vault 目录展示/重选按钮，且 `mineruCacheCommands.cjs:552-607` 的 `path_authorization_status` 漏掉了 `notesVaultDir` | ① `noteVault.cjs` 与 `noteCommands.cjs` 统一抛出 `NOTE_VAULT_UNAUTHORIZED:` 稳定码并在 `notesText.ts` 补中英文文案；② `path_authorization_status` 补齐 `notesVaultDir`（按 `.paperquay-vault.json` 写权限对齐校验，不用 `probe.pdf` 误放行）；③ 双入口破死锁：`NotesWorkspace.tsx` 捕到未授权自动拉起目录框重新授权并续跑同步，设置页「通用 → 笔记与 Vault」展示路径、复用 `<PathAuthorizationWarning>` 并提供「选择/更换目录」按钮 |

---

## 1. 问题 1：MCP `update_paper` 接口白名单未暴露 `ragEnabled` 字段

### 1.1 现状与全链路根因分析

MCP 全部**只读工具**已支持 `ragEnabled`（`search_papers` 支持按 `ragEnabled` 过滤并返回该字段；`get_paper_details` / `get_paper_brief` / `get_papers_brief` / `get_paper_graph_neighbors` 返回 `ragEnabled`；`get_library_overview` 返回 `ragDisabledPapers`；`search_knowledge_base` / `read_paper_content` 自动排除 `rag_enabled = 0` 的文献）。但**写入入口 `update_paper` 存在四层断点**：

1. **MCP Schema 边界拦截**（`electron/mcp/mcpTools.cjs:1038-1084, 1355-1452`）
   - `update_paper.inputSchema.properties` 仅声明了 26 个元数据字段及 `paperId`、`expectedUpdatedAt`、`allowWhileAppRunning`，没有 `ragEnabled`。
   - `handleToolCall` 在分发前先执行 `validateToolArguments`，传入 `ragEnabled` 直接在协议边界报错 `INVALID_ARGUMENTS`（`Unknown argument(s): ragEnabled`）。
2. **MCP 领域写入白名单拦截**（`electron/mcp/domains/papersWrite.cjs:244-257`）
   - 白名单由 `UPDATABLE_PAPER_FIELDS`（22 个书目/笔记文本字段，定义于 `electron/backend/paperMetadataFields.cjs:1-24`，且被 `tests/p3aMetadata.test.ts:357-361` 严格 `deepEqual` 断言锁定）与 `specialFields = ['keywords', 'authors', 'tags', 'isFavorite']` 组成，共 26 个字段，不含 `ragEnabled`。
   - 即使绕过 Schema 直接调用 `service.updatePaper({ paperId, ragEnabled: false })`，也会抛出 `Unsupported update fields: ragEnabled`。
3. **底层 SQLite UPSERT 刻意忽略 `rag_enabled`（关键隐藏陷阱）**（`electron/backend/libraryDatabaseStore.cjs:971-1049, 1189-1202`）
   - `PAPER_TABLE_COLUMNS`（第 971–1001 行）与 `PAPER_UPSERT_ASSIGNMENTS`（第 1003–1015 行）**刻意不包含 `rag_enabled`**；`tests/libraryDatabaseStore.test.ts:542-608` 明确断言 `store.savePaper({ ...excluded, ragEnabled: true })` 与 `store.save(snapshot)` **不得覆盖** `papers.rag_enabled`（防止内存中旧的文献对象误把已排除文献重新启用）。
   - 当前唯一写 `rag_enabled` 的路径是桌面专用方法 `setPapersRagEnabled(db, paperIds, enabled)`（`libraryDatabaseStore.cjs:920-936`，不检查 `expectedUpdatedAt`，也不推进 `updated_at`）。
   - **风险点**：若仅在 `specialFields` 与 `applyPaperMetadataPatch` 中设置 `paper.ragEnabled = patch.ragEnabled`，`applyPaperChangeToDb` 调用 `writePaperRowAndRelations(db, current)` 时会**静默丢弃 `ragEnabled` 变更**，调用看似成功实则数据库未更新。
4. **禁用 RAG 时的索引清理语义缺口**（`electron/backend/ragMembership.cjs:102-141`、`electron/mcp/domains/papersWrite.cjs:619-640`）
   - 桌面端 `library_set_rag_membership` 将 `enabled` 设为 `false` 时，不仅更新 `papers.rag_enabled = 0`，还会调用 `ragStore.removeDocumentIndex({ documentKey: paperId })` 删除该文献的 `mineru-markdown` 与 `pdf-text` 索引（同时保留 `source_type = 'note'`、PDF 原件、MinerU 缓存与笔记）；设为 `true` 时只改开关、不自动触发向量化。
   - 若 MCP 将 `ragEnabled` 置为 `false` 却不清 `paperquay-rag.sqlite`，虽然 `search_knowledge_base` / `read_paper_content` 会按 `papers.rag_enabled = 0` 过滤，但 `get_paper_brief`（`electron/mcp/domains/papers.cjs:525-565`）、`get_library_overview`（`electron/mcp/domains/rag.cjs:28-52`）及 `get_paper_outline` 的 `rag_chunks` 回退分支（`electron/mcp/domains/mineru.cjs:362-375`）仍会读到残留的 `rag_indexes`/`rag_chunks`，导致状态不一致。
   - `papersWrite.cjs:619-640` 已经具备 `removeRagIndexes(service, paperIds)`（目前供 `deletePapers` 复用），可直接复用并补充 `deferVectorBackfill: true` 降低打开 RAG 库的开销。

### 1.2 解决方案

采用**“保持 `savePaper` 防覆盖不变式 + `applyPaperChange` 事务内显式持久化 + 与桌面一致的禁用清索引语义”**方案：

1. **MCP Schema 与文档说明（`electron/mcp/mcpTools.cjs:1038-1084`）**
   - 在 `update_paper.inputSchema.properties` 中新增：
     ```js
     ragEnabled: {
       type: 'boolean',
       description: 'Whether the paper participates in the RAG knowledge base. Setting false removes existing paper RAG chunks/indexes while preserving PDFs, MinerU cache, and notes; setting true re-enables membership without auto-indexing.',
     },
     ```
   - 同步更新 `update_paper.description`，将 `ragEnabled` 列入白名单字段说明并简述禁用清索引行为。
2. **SQLite 事务层显式支持（`electron/backend/libraryDatabaseStore.cjs:1189-1202`）**
   - **不修改** `PAPER_TABLE_COLUMNS` / `PAPER_UPSERT_ASSIGNMENTS`（保持 `savePaper` / `store.save` 的防覆盖安全约束与 `tests/libraryDatabaseStore.test.ts:542-608` 100% 绿灯）。
   - 扩展 `applyPaperChangeToDb(db, { paperId, expectedUpdatedAt, requireVersion, ragEnabled, change })`：
     - 保持 `assertRecordVersion('paper', idValue, expectedUpdatedAt, current.updatedAt, requireVersion)` 版本校验不变；
     - 允许 `change` 可选（当仅修改 `ragEnabled` 且无其他书目字段变更时，不强制调用空 `change`）；
     - 在同一事务内：若 `typeof ragEnabled === 'boolean'`，在 `writePaperRowAndRelations(db, current)` 写入 `updated_at` 后立即执行：
       ```js
       db.prepare('UPDATE papers SET rag_enabled = ? WHERE id = ?').run(ragEnabled ? 1 : 0, idValue);
       ```
     - 若仅传 `ragEnabled` 且 `current.ragEnabled === ragEnabled` 且无其他字段变更，仍按需明确语义：建议与现有 `update_paper` 幂等更新保持一致（推进 `updatedAt` 或允许变更后通过 `getPaperFromDb(db, idValue)` 返回最新 `ragEnabled` 与 `updatedAt`）。
3. **MCP 写入领域逻辑（`electron/mcp/domains/papersWrite.cjs:244-285, 619-640`）**
   - 将 `specialFields` 扩展为 `['keywords', 'authors', 'tags', 'isFavorite', 'ragEnabled']`（**不改动** `UPDATABLE_PAPER_FIELDS` 的 22 项，保持 `tests/p3aMetadata.test.ts` 与书目字段语义洁净）。
   - 显式强类型校验：若 `Object.prototype.hasOwnProperty.call(patch, 'ragEnabled') && typeof patch.ragEnabled !== 'boolean'`，抛出 `new Error('ragEnabled must be a boolean')`（防止直接调 `service.updatePaper` 时非布尔值被隐式强转）。
   - 拆出 `const hasRagEnabled = Object.prototype.hasOwnProperty.call(patch, 'ragEnabled');` 与其余 `metadataPatch`；调用 `store.applyPaperChange({ paperId: targetId, expectedUpdatedAt, requireVersion: isVersionRequiredWrite(guard), ragEnabled: hasRagEnabled ? patch.ragEnabled : undefined, change(paper) { if (Object.keys(metadataPatch).length > 0) applyPaperMetadataPatch(paper, metadataPatch); } })`。
   - **禁用清索引副作用**：事务提交后，若 `hasRagEnabled && patch.ragEnabled === false`，调用 `service.removeRagIndexes([targetId])`。同时给 `removeRagIndexes` 中的 `createRagStore(service.appPaths, { skipOrphanStagingCleanup: true, deferVectorBackfill: true })` 补上 `deferVectorBackfill: true`，避免为一次删除操作触发向量回填。
   - **返回值补全**：在 `updatePaper` 返回的 `paper` 摘要对象中增加 `ragEnabled: updated.ragEnabled`，使调用方当场确认生效结果。
   - 保留 `service.markExternalWrite('library')`，通知运行中的桌面端刷新文献目录与图谱缓存。
4. **文档、技能与 MCP 打包产物同步**
   - 更新 `docs/MCP_AGENT_INTEGRATION.md:70` 的 `update_paper` 字段清单与注意事项。
   - 核查 `skills/paperquay-library-manage/SKILL.md`（当前未硬编码字段列表，仅确认行数与契约通过 `tests/skillsContract.test.mjs`）。
   - 重新执行 `npm run mcp:bundle` 更新 `packaging/mcp/server.cjs` 与 `packaging/mcp/bundle-manifest.json`，并通过 `node scripts/mcp-doctor.cjs --ci` 验收（工具总数仍为 39 个）。

---

## 2. 问题 2-①：笔记标签提取跳过 `noteAnchorBlock` 内部快照文本

### 2.1 现状与全链路根因分析

经排查全仓库，**`electron/backend/noteStore.cjs:467-478` 是唯一将笔记正文中的 `#tag` 提取并写入 `note_tags` 表的入口**；界面标签栏、标签筛选、`#` 自动补全、知识图谱 `#tag` 节点以及 MCP `get_note` / `list_note_tags` / `search_notes` 全部下游消费 `note_tags`。

产生误提取的完整链路如下：

1. **快照文本被扁平化拼入 `contentText`**
   - 前端 `collectText()`（`src/features/notes/notesTiptap.ts:202-245`，特别是第 227–234 行）与后端 `textFromJsonContent()`（`electron/backend/noteStore.cjs:426-465`，特别是第 446–452 行）都会把 `noteAnchorBlock` 节点的 `attrs.sourceTitle`、`attrs.sourceLabel`、`attrs.label`、`attrs.excerpt`（以及任何嵌套 `node.content` 子节点）拼进纯文本 `contentText`。（注：`noteStore.cjs:451-452` 甚至把 `excerpt` 重复拼了两遍。）
2. **标签提取直接扫描扁平化 `contentText`，无结构过滤**（`electron/backend/noteStore.cjs:467-478, 671-672, 724`）
   - 正则：`/(^|[\s([{"'，。；、])#([\p{L}\p{N}_-]{1,48})/gu`。
   - 该正则匹配纯数字（`\p{N}`）及任意代码/符号前缀：无论是历史摘录混入的块头 `PARAGRAPH P17 · #4`，还是论文原文摘录中正常的 `Case #4`、`Blade #2`、`Specimen #1`、`#include`、`#FF0000`，只要落在 `noteAnchorBlock.attrs.excerpt` 内，保存笔记时都会被提取为正式笔记标签写入 `note_tags`，并同步污染标签侧栏、`list_note_tags` 与知识图谱标签节点。
3. **两个常见误改陷阱（必须规避）**
   - **陷阱 A（只改后端 `textFromJsonContent` 无效）**：桌面端所有保存路径（`NoteEditor.tsx:915, 938`、`noteDistill.ts:99, 177`、`noteUtils.ts:185`、`readerQaNote.ts:102`）都会显式传入前端 `collectText(contentJson)` 算出的 `input.contentText`；而 `noteStore.cjs:631-635` 优先采用 `input.contentText`，完全不会走到 `textFromJsonContent`。
   - **陷阱 B（直接删掉 `collectText` 里的 `noteAnchorBlock` 会破坏搜索与测试）**：`notes_fts` 全文检索与笔记摘要预览依赖 `contentText` 包含摘录信息，且 `tests/documentReaderNotes.test.ts:76, 96` 明确断言 `collectText` 包含 `noteAnchorBlock` 标签文本。
4. **存量污染标签的“删除后复活”锁死现象**
   - `noteStore.cjs:671-672` 在每次 `updateNote`（包括仅更新 `tags` 元数据的调用）都会从 `contentText` 重新执行 `extractTagsFromText` 并与 `explicitTags` 取并集。
   - 结果：一旦旧笔记的 `noteAnchorBlock` 含 `#4`，用户无论在编辑器删除还是通过 MCP `update_note({ tags: [...] })` 移除，**保存瞬间 `#4` 都会立刻复活**。
5. **仓库已有先例**：`electron/backend/noteSearch.cjs:297-337` 的 `noteProse()` 在语义检索分块时已明确跳过 `['noteAnchorBlock', 'noteAnchorLink', 'paperReference']` 节点（见 `tests/noteSemanticSearch.test.ts:52-71`）。

### 2.2 解决方案

采用**“保留 `contentText` 供全文检索/摘要不变，标签提取改为面向 `contentJson` 的结构化遍历”**方案：

1. **在 `electron/backend/noteStore.cjs` 新增结构化标签提取函数 `extractTagsFromJsonContent(value)`**
   - 遍历 `contentJson` AST：
     - 遇到 `node.type === 'noteAnchorBlock'` 时**直接 `return`**——同时跳过其 `attrs`（`excerpt`、`sourceTitle`、`sourceLabel`、`label`）以及可能存在的嵌套 `node.content` 子节点（覆盖 MCP `update_note({ contentJson })` 与测试夹具中的带子节点结构）。
     - 同步跳过 `noteAnchorLink` 与 `paperReference`（非正文元数据引用节点，与 `noteSearch.cjs:301` 保持口径一致）。
     - 建议同时跳过 `codeBlock` 节点以及带有 `code` mark 的行内代码文本节点（避免代码块中的 `#include`、`#define`、`#4` 被误提为标签；可通过配置或默认规则清晰测试覆盖）。
     - 遇到 `node.type === 'hashTag'` 时，直接收集 `cleanString(node.attrs?.tag || node.attrs?.label)`（去掉前导 `#`）。
     - 遇到普通 `text` 节点（且不带 `code` mark）时，按所属段落/文本块拼接后执行 `extractTagsFromText`（注意：同一段落内相邻文本节点直接拼接，跨块节点用空格/换行分隔，防止跨 inline mark 被错误切词或合并）。
2. **在 `normalizeNoteInput`（`electron/backend/noteStore.cjs:671-672`）切换提取源**
   ```js
   const explicitTags = normalizeTags(input?.tags ?? existing?.tags);
   const extractedTags = normalizeTags(
     contentJson ? extractTagsFromJsonContent(contentJson) : extractTagsFromText(contentText),
   );
   ```
   - 无论桌面端是否传入 `input.contentText`，只要 `contentJson` 存在（涵盖桌面编辑器保存、提炼摘录、划选加笔记、侧栏问答入笔记、MCP `create_note`/`update_note`（Markdown 与 JSON 双路径）、Vault 导入、仅改元数据的 `updateNote`），一律以 `contentJson` 为真源提取标签并跳过 `noteAnchorBlock`。
   - 仅在纯文本历史/回退场景（`contentJson === null`）才回退 `extractTagsFromText(contentText)`；在纯文本回退路径中也可先剔除 Markdown 锚点引用行（如 `> 📎 [...](paperquay://anchor/...)`）避免误提。
   - **顺带清理小瑕疵**：修复 `noteStore.cjs:451-452` 中 `textFromJsonContent` 将 `excerpt` 重复拼接两次的冗余（改为与前端 `collectText` 一致：`引用 ${sourceTitle || sourceLabel} ${label}` + `if (excerpt) chunks.push(excerpt)`）。
3. **存量已被污染笔记的处理策略（需确认 D2）**
   - 修复上述提取逻辑后，**立即可解除“删不掉/保存复活”锁死**：用户在界面或通过 MCP `update_note({ tags })` 删除 `#4` 即可永久生效。
   - 但对从未重新编辑标签栏的存量笔记，由于 `note_tags` 表不区分“用户手工录入”与“历史自动提取”，`NoteEditor` 打开时仍会把旧 `note.tags` 载入 `tagText` 并在下次保存时作为 `explicitTags` 回传。
   - 方案对比：
     - **D2-A（推荐默认）**：不做静默破坏性全库删标签；仅确保新/改笔记不再提取快照标签且手工/MCP 删除不再复活，保持用户已有显式标签零误删风险。
     - **D2-B（可选增量清理）**：在 `noteStore.cjs` 启动维护中增加一次幂等窄口径清理——仅移除满足全部三个条件的存量 `note_tags` 行：① 纯数字标签（`/^\d+$/`）；② 存在于该笔记某条 `noteAnchorBlock.attrs.excerpt`（或 `label`）中以 `#<tag>` 形式出现；③ 未出现在该笔记非锚点正文提取结果中。

---

## 3. 问题 2-②：块头工具栏（`PARAGRAPH P17 · #4 编辑 AI 重析 原 PDF 切片`）`user-select: none`

### 3.1 当前 `main`（`a208e52`）源码核查结论

逐行核查 `src/features/blocks/blockViewerContent.tsx`、`src/app/index.css` 与 `src/features/blocks/blockSelectionSerializer.ts` 后确认：**主体防护已于 `d230374`（2026-12-10，`v0.6.1`）落地**，具体现状如下：

1. **左块头角标**（`PARAGRAPH P17 · #4` + `已编辑`，`blockViewerContent.tsx:1407-1431`）：
   - 已有 `data-block-meta-badge`、`data-pq-selection-ignore="true"`、Tailwind `select-none pointer-events-none`。
2. **右块头操作条**（`问 AI 此图/表/式` · `编辑` · `AI 重析` · `原 PDF 切片` / `显示排版`，`blockViewerContent.tsx:1433-1530`）：
   - 已有 `data-block-action-bar`、`data-pq-selection-ignore="true"`、Tailwind `select-none`。
3. **全局 CSS 规则**（`src/app/index.css:5-8`）：
   ```css
   [data-pq-selection-ignore="true"] {
     user-select: none;
     -webkit-user-select: none;
   }
   ```
4. **选区复制与摘录的 DOM 级清洗**（`src/features/blocks/blockSelectionSerializer.ts:4, 92-96, 131-133, 161-193`）：
   - 因为浏览器跨块拖选时 `Range.cloneContents()` 仍会带入处于 DOM 树中间的 `user-select: none` 节点，所以 `serializeBlockSelectionFragment` 会先执行 `fragment.querySelectorAll('[data-pq-selection-ignore="true"], button, [role="toolbar"]').forEach(el => el.remove())`，`BlockViewer.tsx:180`（划选摘录）与 `1904`（`onCopy`）均走该清洗链路。

**为何仍会观察到 `PARAGRAPH P17 · #4 编辑 AI 重析原 PDF 切片`**：
- ① **`v0.6.0` 及以前版本创建的历史笔记**在 `d230374` 之前直接将原始 `selection.toString()` 写入了 `noteAnchorBlock.attrs.excerpt`，与问题 2-① 叠加后持续在标签中暴露 `#4`；
- ② 当前 `main` 上仍存在 **4 处具体边界缺口与 1 处测试盲区**，需在本计划中一并加固收口。

### 3.2 剩余缺口与加固方案

| 缺口项 | 精确代码位置 | 风险说明 | 修复方案 |
| :--- | :--- | :--- | :--- |
| **G1. CSS 未显式覆盖后代元素** | `src/app/index.css:5-8` | 按 CSS UI 4 规范 `user-select` 非继承属性；目前仅依赖 Blink 下子元素 `auto` 跟随父级 `none`，若子 `<span>`/`<button>` 后续叠加样式或落在原生 `Ctrl+A`/三击边界，存在穿透隐患 | 改为 `[data-pq-selection-ignore="true"], [data-pq-selection-ignore="true"] * { user-select: none; -webkit-user-select: none; }`；给 `[data-block-action-bar]` 内按钮及 `[data-block-meta-badge]` 保持显式 `select-none`（不影响点击、`Tab` 聚焦、`Enter`/`Space` 激活和 `aria-label` 读屏） |
| **G2. `collectSelectedBlockIds` 擦碰相邻块头误计 `blockId`** | `src/features/blocks/blockSelectionSerializer.ts:54-67` | 块头角标/操作条使用 `-top-2.5` / `-top-3` 悬挑在块间隙；若拖选端点仅擦到相邻块的浮动块头而未选中该块任何正文，`range.intersectsNode(blockEl)` 仍返回 `true`，导致 `blockIds` 多带入一个空块 | 判定某 `[data-block-id]` 是否被选中时，验证该块在选区交集内存在**至少一个非 `IGNORED` 子节点**与 `range` 相交（或克隆裁剪后仍有非空内容/媒体/公式节点） |
| **G3. `onPointerDown` 忽略选择器不一致** | `src/features/blocks/blockViewerContent.tsx:1354`、`src/features/blocks/BlockViewer.tsx:1911` | 多处事件已忽略 `[data-pq-selection-ignore="true"]`，但这两处仅列 `'button, input, textarea, select, a, [contenteditable="true"]'`，点击非按钮忽略区（如角标/残余告警条）行为不一致 | 统一补上 `[data-pq-selection-ignore="true"]` 到忽略选择器 |
| **G4. 周边卡片非正文头部漏标 `select-none`** | `src/features/notes/editor/extensions.tsx:194-219`（`NoteAnchorBlockView` `<figcaption className="pq-note-anchor-card-meta">`）；`src/features/notes/NoteDistillPreviewPanel.tsx:51-74`（`#1 P17 段落` 头栏）；`src/features/reader/RagChunkContextPreview.tsx:157-179` | 用户在笔记摘录卡或预览弹窗中复制正文快照时，拖选容易连带选中卡片元信息头（来源标题、`AI 提炼` 徽章、`#1 P17 段落`） | 给上述只读卡片/预览元信息头部补齐 `select-none` 与 `data-pq-selection-ignore="true"`（保留正文 `<blockquote>`/内容区可选） |
| **G5. 缺少真实 `BlockItem` 渲染回归测试** | `tests/blockSelectionSerializer.test.ts:92-115`、`tests/readerMarkdownComponents.test.ts:15-80` | 现有 `blockSelectionSerializer.test.ts` 全用手工静态 HTML 字符串，未渲染真实 `BlockItem`，若将来有人误删 `blockViewerContent.tsx` 上的 `select-none` 或 `data-pq-selection-ignore="true"`，现有测试完全不会报错 | 在 `tests/readerMarkdownComponents.test.ts`（或新增专项测试）渲染真实 `BlockItem`（`active: true` + `showBlockMeta: true` + `onOpenReparse` + `hasCropAction`），断言 `[data-block-meta-badge]` 与 `[data-block-action-bar]` 均含 `select-none` 和 `data-pq-selection-ignore="true"`，校验 `src/app/index.css` 规则，并将真实渲染 HTML 喂入 `serializeBlockSelectionRange` 验证跨块选区输出不含 `PARAGRAPH`、`P17`、`#4`、`编辑`、`AI 重析`、`原 PDF 切片` |

---

## 4. 问题 3：知识图谱选择主题社区后节点退化为 45° 对角斜线（点「重新布局」恢复）

### 4.1 现象与逐行源码根因（已实测精确复现）

用户在知识图谱「主题群落」视图（单论文视角 / 主分类着色）点击左侧「主题社区」中的 `air · mobility`（26 节点 · 55 关系）后，26 个节点全部紧密排布在一条**左上到右下的 45° 对角直线上**，标签严重重叠；点击左下角「重新布局」按钮后，图谱立即恢复正常二维展开。

排查与实测证实，该缺陷由 **两层代码根因叠加 + 一项缓存投毒次生缺陷**共同导致：

#### 根因 A（决定性数学根因）：无头 `cytoscape` 未传 `layout: { name: 'preset' }`，导致 `NullLayout` 将所有初始坐标清零为 `(0, 0)`

- **代码证据**：`src/features/graph/graphLayout.worker.ts:38-72` 与 `src/features/graph/graphLayoutFallback.ts:25-56`（两处逻辑完全镜像重复）：
  ```ts
  // graphLayout.worker.ts:41-59
  // 没有历史坐标时按黄金角螺旋给出确定性初始位置：全量布局由 fcose 的谱
  // 初始化覆盖，增量布局（randomize:false）则拿它当松弛起点，避免共线退化。
  position: hasPosition
    ? { x: Number(node.x), y: Number(node.y) }
    : { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius },
  style: { width: size, height: size },
  ...
  // graphLayout.worker.ts:72（graphLayoutFallback.ts:56 同）
  const cy = cytoscape({ headless: true, elements, styleEnabled: true });
  ```
- **底层物理链路**：
  1. 在 `headless: true` 且未显式指定 `layout` 时，Cytoscape（`node_modules/cytoscape/src/core/index.mjs:46-49, 151-155`）默认实例化并立刻运行 `{ name: 'null' }`（`NullLayout`）。
  2. `NullLayout.prototype.run`（`node_modules/cytoscape/src/extensions/layout/null.mjs:28-35`）把**所有节点坐标强制改写为 `{ x: 0, y: 0 }`**——无论调用方传入了历史坐标，还是计算了黄金角螺旋，**在进入 `fcose` 前全部被归零**！
  3. 当本次布局带 `incremental: true` 时，`buildFcoseLayoutOptions`（`src/features/graph/graphLayoutMessages.ts:176-183`）设置 `randomize: false`、`numIter: Math.min(budget.numIter, 600)`。
  4. `cytoscape-fcose` 在 `randomize: false` 下跳过 `spectralLayout`，以纯增量 CoSE（`PURE_INCREMENTAL = true`）从全员 `(0, 0)` 起步。
  5. `layout-base/src/util/IGeometry.js:110-115, 141-160` 处理中心点完全重合的节点对时硬编码 **`slope = 1.0`（45°）** 与 **`directions = [1, 1]`**；由于无头节点宽高均为正方形（`width: size, height: size`），所有斥力、弹簧力与重力在全部 600 轮迭代中严格满足 `fx === fy`，**26 个节点被数学锁死在 `y === x` 斜线上**。
- **实测复现验证**（使用本仓库 `runMainThreadGraphLayout` + 26 节点 55 边真实结构）：
  - 现状 `incremental: true`：长轴 `major = 283.82`、**短轴 `minor = 0`**、**`max |x - y| = 0`**（所有节点严格共线，如 `(116.32, 116.32)`、`(211.96, 211.96)`）。
  - 现状全量布局（即「重新布局」）：`major = 169.90`、`minor = 150.14`（正常二维展开）。
  - 仅在无头初始化加上 `layout: { name: 'preset' }` 后，`incremental: true`：`major = 155.97`、`minor = 144.11`（短长轴比 `0.924`，健康二维分布）；即便从黄金角螺旋起步也达 `major = 132.95`、`minor = 110.91`（比值 `0.834`）。

#### 根因 B（触发链路与视口策略失配）：`KnowledgeGraphWorkspace.tsx` 将所有社区/分面/视角切换误判为“小幅增量刷新”

- **代码证据**：`src/features/graph/KnowledgeGraphWorkspace.tsx:785-881`
  - 点击「主题社区」（`GraphSidebar.tsx:536-545`）只更新本地 `facets.communityId`，`layoutMode` 仍保持 `'global'`（`layoutModeChanged === false`），而画布上已有先前渲染的节点（`previousPositions.size > 0`）。
  - 代码因此进入第 812 行分支 `if (previousPositions.size > 0 && !layoutModeChanged)`，通过 `window.setTimeout(..., 0)` 调用 `runGraphLayout(current, { ..., incremental: true, fit: false })`：
    1. 直接触发根因 A 的 `incremental: true`（`randomize: false`）→ 节点压成 `y === x` 45° 斜线；
    2. 即使修复根因 A，切换社区/分面/视图时仍存在 **3 个体验缺陷**：
       - `fit: false` 不重新适配视口——从 196 节点全局图切到 26 节点社区，或从社区 A 切到不相交的社区 B 后，相机停留在旧缩放/旧偏移处，新子图偏离视野或过小；
       - 第 805 行 `applyStoredPositions(cy, graphSignature)` 仅在 `previousPositions.size === 0` 时查询，切换社区时完全不会命中已有合法缓存；
       - 从社区 A 切到完全不相交的社区 B（节点重合率 0%）时，`previousPositions.size > 0` 仍强行走 600 步螺旋松弛而非完整谱布局；且第 848 行 `window.setTimeout(..., 0)` 未在 effect cleanup 中取消、也未检查 `graphContainerHasSize(containerRef.current)`。

#### 「选择主题社区」与「点击重新布局」逐行对比

| 对比维度 | 选择主题社区（`KnowledgeGraphWorkspace.tsx:851-859`） | 点击「重新布局」（`KnowledgeGraphWorkspace.tsx:1053-1059`） |
| :--- | :--- | :--- |
| `incremental` | `true` | `undefined`（全量布局） |
| `fcose.randomize` | **`false`**（跳过 `spectralLayout`，读到被 `NullLayout` 清零的 `(0, 0)` → `y === x`） | **`true`**（执行 `spectralLayout`，覆盖掉 `(0, 0)` → 正常 2D） |
| `fcose.numIter` | `Math.min(2500, 600) = 600` | `2500` |
| `fit` | `false`（不适配视口） | `undefined` → `true`（自动缩放居中适配视口） |
| `userAdjustedViewRef` | 保持不变 | 重置为 `false` |
| `localStorage` 落盘 | 将 **45° 退化坐标**写入 `paperquay-graph-positions-v2` | 以 **正常 2D 坐标**覆盖缓存 |

#### 次生缺陷：`localStorage` 坐标缓存投毒（`src/features/graph/graphLayout.ts:65-109, 154-156`）

- 每次布局完成后 `applyPresetLayout` 都会调用 `persistGraphPositions(cy, options.signature)` 将坐标写入 `localStorage['paperquay-graph-positions-v2']`（按 `graphSignature` 保留最近 3 组）。
- `readStoredGraphPositions` 与 `persistGraphPositions` 均**无共线/退化校验**。凡是之前踩中过本 Bug 的签名，其退化的 `y === x` 坐标已被持久化到本机 `localStorage`，后续哪怕进入全新画布恢复缓存也会再次重放斜线。

#### 受同一缺陷波及的全部交互入口（共 9 类）

除选择/切换/取消「主题社区」外，以下所有在 `cy.nodes().length > 0` 且不改变 `layoutMode` 的交互均走同一路径并会触发相同的 45° 斜线退化：
1. 选择 / 切换 / 取消 **主题社区**（`facets.communityId`）
2. 全部 **分面筛选**（`分类筛选`、`起始/结束年份`、`标签`、`阅读进度`、`RAG 状态`、`清空筛选`）
3. `global` 模式下切换 **视图模式**（`主题总览` ↔ `混合` ↔ `自定义`）
4. 切换 **视角**（`paper` / `mixed` / `note` / `reference` / `semantic` / `custom` 导致可见节点变化时）
5. 勾选 / 取消 **节点类型** 复选框或图例过滤按钮
6. 双击聚合 **分类超节点** 展开子类
7. 搜索栏在 **仅显示匹配**（`searchMode === 'filter'`）模式下输入筛选
8. `局部` 模式（默认力导向）下调整 **局部深度**（1–4）或切换 **局部中心节点**
9. 后台/手动 **刷新图谱** 或切换工作区返回时节点集合发生变化

### 4.2 解决方案（三层闭环修复）

1. **第一层（治本）：无头 Cytoscape 显式声明 `layout: { name: 'preset' }` 并消除重复代码**
   - 新增共享辅助函数（如置于 `src/features/graph/graphLayoutMessages.ts` 或新建 `src/features/graph/graphLayoutHeadless.ts`）统一构建无头 `elements` 与 `cytoscape({ headless: true, elements, styleEnabled: true, layout: { name: 'preset' } })`，由 `graphLayout.worker.ts:38-72` 与 `graphLayoutFallback.ts:25-56` 共同调用，杜绝两处实现再次漂移。
   - 如此一来，`elements` 中传入的历史坐标或黄金角螺旋坐标将被完整保留到 `fcose` 启动，彻底根除 `(0, 0)` 归零和 `y === x` 对角塌缩。
2. **第二层（体验与策略）：区分「子图上下文切换」与「同视图小幅增量刷新」**
   - 在 `KnowledgeGraphWorkspace.tsx` 中计算“视图筛选上下文键” `graphScopeKey`（覆盖 `layoutMode`、`localNodeId`、`localDepth`、`viewMode`、`perspective`、`facets.communityId`、`facets.categoryId`、`facets.yearMin`、`facets.yearMax`、`facets.tag`、`facets.readingProgress`、`facets.ragStatus`、`searchMode === 'filter' ? searchQuery : ''`、`nodeTypes` 集合及 `expandedCategoryIds`），并引入纯函数决策器（便于单测覆盖），如 `resolveGraphUpdateLayoutStrategy({ previousNodeIds, nextNodeIds, scopeChanged, layoutModeChanged })`：
     - **触发「子图全量重排 / 缓存恢复 + `fit: true`」的条件**（满足任一）：
       - `previousPositions.size === 0`（首次渲染）
       - `layoutModeChanged === true`（全局 ↔ 局部切换）
       - `scopeChanged === true`（用户主动切换主题社区、分面筛选、视图模式、视角、节点类型、局部中心/深度、过滤搜索或展开分类超节点）
       - 节点重合度过低（例如 `overlapCount === 0` 或 `overlapCount / Math.max(previousPositions.size, nextNodeIds.size) < 0.5`）
     - 该分支执行顺序：
       1. 先尝试 `applyStoredPositions(cy, graphSignature)`（经第三层防退化校验）；若全部节点命中且坐标有效，直接 `if (graphContainerHasSize(containerRef.current)) cy.fit(undefined, 36);` 并返回；
       2. 否则重置 `userAdjustedViewRef.current = false`，检查 `graphContainerHasSize(containerRef.current)`（不可见时置 `pendingLayoutRef.current = true`），运行**全量布局**（`incremental: false`，`fit: true`）。
     - **保留「原地增量松弛（`incremental: true, fit: false`）」的条件**：
       - 同一 `graphScopeKey` 下后台自动刷新或新增/删除少量文献/笔记且高重合度（保住用户当前缩放视角与空间记忆）。
       - 修复该分支的 `window.setTimeout(..., 0)` 生命周期：改由 `useEffect` cleanup `window.clearTimeout(timer)` 取消过期调度，并在回调内校验 `graphContainerHasSize(containerRef.current)`。
3. **第三层（防线与缓存自愈）：共线退化检测 + 缓存防投毒 + 增量兜底回退**
   - 在 `src/features/graph/graphLayoutMessages.ts`（或共享工具）中实现纯函数 `isDegenerateGraphLayout(positions)`：
     - 当 `positions.length < 4` 时返回 `false`（1–3 节点天然可能共线）；
     - 计算坐标质心及 2×2 协方差矩阵特征值 `lambdaMax`、`lambdaMin`，取 `major = Math.sqrt(Math.max(0, lambdaMax))`、`minor = Math.sqrt(Math.max(0, lambdaMin))`；
     - 当 `major < 1e-3`（全员叠在一点）或 `minor / major < 0.05`（严格共线/准一维退化，与现有 `tests/graphLayoutDegenerate.test.ts` 阈值口径一致）时判定为退化。
   - **写入防投毒**：`persistGraphPositions`（`graphLayout.ts:87`）在写入前检查 `isDegenerateGraphLayout`，退化结果绝不落盘。
   - **读取自愈**：`readStoredGraphPositions`（`graphLayout.ts:65`）读出缓存后检查 `isDegenerateGraphLayout`；若发现旧版本遗留的退化斜线条目，立即返回空 `Map` 并从 `localStorage['paperquay-graph-positions-v2']` 中删除该污染条目（不伤害其他合法 2D 签名缓存）。
   - **运行时兜底**：`runGraphLayout`（`graphLayout.ts:340`）若某次 `incremental: true` 计算返回的坐标经 `isDegenerateGraphLayout` 仍判为退化，自动以 `incremental: false`（`randomize: true`）重试一次全量布局，确保任何极端输入下都不会向画布渲染退化斜线。

---

## 5. 问题 4：笔记 Vault 同步在 v0.6.4 升级后因 `pathPolicy` 写路径授权陷入三环死锁

### 5.1 现象与三环死锁根因分析（已隔离复现证实）

用户在升级至 PaperQuay v0.6.4 后点击笔记页「同步笔记 vault」按钮，界面直接提示笼统的 **「同步笔记 vault 失败」**，且无论在笔记页还是设置页都找不到任何重新选择或重新授权 Vault 目录的入口，陷入死锁。

在真实 v0.6.4 后端代码（`app.asar` 与本仓 `main` `a208e52` 逐行一致）隔离复现 `noteVault.syncNow()` 得到的确切底层报错为：

```text
approvals file exists in real dataDir: false
configured vaultDir: C:\Users\yusen\Downloads\paperquay_note2
isWriteAllowed(probe): false
ERROR: 笔记 vault 目录未经授权，请通过目录选择框重新选择。
```

该故障由 **三个环节叠加** 构成闭环死锁：

1. **环节 1：升级引入 `pathPolicy` 写白名单拦截，旧版本已配 `notesVaultDir` 无持久化授权记录**
   - 用户的 `notesVaultDir` 早已写入 `paperquay-library.sqlite` 的 `library_settings` 表。
   - v0.6.4 在 `electron/backend/noteVault.cjs:978-988, 1353`（`assertVaultDirAllowed`）与 `electron/backend/noteCommands.cjs:148-153`（`notes_vault_update_settings`）均要求 `pathPolicy.isWriteAllowed(path.join(dir, '.paperquay-vault.json'))` 为真。
   - `electron/backend/pathPolicy.cjs:101, 237-248` 的 `writeRoots()` 仅包含受控子目录、`storageDir` 与经主进程 `select_directory` 对话框登记在 `.paperquay-approved-roots.json` 中的路径，**不包含**旧配置的 `notesVaultDir`。老用户升级后没有 `.paperquay-approved-roots.json`，因此每次同步必被拒绝。
   - 同时，`electron/backend/mineruCacheCommands.cjs:552-607` 的 `buildPathAuthorizationStatus`（专用于给升级用户检测“已配置但未授权目录”的只读状态接口）仅覆盖了 `storageDir`、`translatedPdfDir`、`mineruCacheDir` 三项，**漏掉了 `notesVaultDir`**。
2. **环节 2：后端错误缺少稳定错误码前缀，前端将其吞成笼统失败提示**
   - `noteVault.cjs:986` 与 `noteCommands.cjs:151` 抛出的都是纯中文错误 `'笔记 vault 目录未经授权，请通过目录选择框重新选择。'`（未带大写稳定错误码前缀；`noteVault.cjs:981` 路径不安全与 `:1351` 未配置同样未带前缀）。
   - `src/features/notes/notesText.ts:50` 依赖 `CODE_PREFIX = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/` 提取稳定错误码；解析不到时，`src/services/notes.ts:282` 用兜底码 `NOTE_VAULT_SYNC_FAILED` 包装，界面只渲染「同步笔记 vault 失败」，完全吞掉“目录未经授权，请通过目录选择框重新选择”的关键指引。
3. **环节 3：渲染层缺少重新选择/授权 Vault 目录的 UI 入口（构成死锁）**
   - **笔记页**：`src/features/notes/NotesWorkspace.tsx:1054-1088` 的 `handleVaultSync` **仅在 `!settings.dir`（目录为空）时**才调用 `selectDirectory(...)`（第 1060–1067 行）。一旦库里已有旧的 `notesVaultDir`，点击同步永远跳过选择框直接报错。
   - **设置页**：`src/features/reader/readerPreferencesContent.tsx:661-722` 的「通用 → 笔记与 Vault」区块只有「定时自动同步 Vault」开关、「同步间隔」和「引用格式」，**既不显示当前 `notesVaultDir`，也没有「选择 / 更换目录」按钮和 `<PathAuthorizationWarning>`**；同时第 443–445 行的 `refreshAuthorizationStatus` `useEffect` 仅在 `activeSection === 'library' || activeSection === 'mineru'` 时触发，不会在 `general` 分区加载授权状态。

**关键实现约束（防止引入新的策略/状态矛盾）**：
- `electron/backend/pathPolicy.cjs:365-368` 的 `getAuthorizationStatus(target, { mode: 'write' })` 会执行 `isWriteAllowed(absolute) || isWriteAllowed(path.join(absolute, 'probe.pdf'))`——这是为了兼容“已登记附件目录允许写回 `.pdf`”。
- 但 `noteVault.cjs:984-985` 特意探测 `path.join(dir, '.paperquay-vault.json')` 来防止借 `.pdf` 写例外绕过 Vault 写权限。因此将 `notesVaultDir` 纳入 `buildPathAuthorizationStatus` 时，**严禁走 `probe.pdf` 回退**，必须与 `assertVaultDirAllowed` 严格同口径校验 `isWriteAllowed(path.join(absolute, '.paperquay-vault.json'))`，避免再次出现“状态显示已授权、实际同步仍拒绝”的矛盾。
- 另外，`notesVaultDir` 为可选配置（未配置时为空串 `''`），`PathAuthorizationWarning` 仅在 `notesVaultDir` **非空**且未授权/不存在时提示告警，避免对从未启用 Vault 的用户误报红/黄警告。

### 5.2 解决方案（不绕过 `pathPolicy` 安全边界的完整闭环）

严格遵守“不伪造 `.paperquay-approved-roots.json`、不将渲染层可控设置自动加入 `writeRoots()`”的安全红线，按 4 步打通闭环：

1. **后端统一稳定错误码（`electron/backend/noteVault.cjs`、`electron/backend/noteCommands.cjs`）**
   - `noteVault.cjs:986` 与 `noteCommands.cjs:151` 统一抛出：
     ```js
     throw new Error('NOTE_VAULT_UNAUTHORIZED: 笔记 vault 目录未经授权，请通过目录选择框重新选择。');
     ```
     （保留“未经授权”中文片段，兼容现有 `tests/noteVault.test.ts:1058, 1066` 断言 `/未经授权/`。）
   - 同步规范化邻近两处错误前缀：`noteVault.cjs:981` 加上 `NOTE_VAULT_DIR_UNSAFE:`，`:1351` 加上 `NOTE_VAULT_DIR_NOT_CONFIGURED:`（或按 `INVALID_ARGUMENT` 映射）。
   - 在 `src/features/notes/notesText.ts:13-47` 新增中英文映射：
     - `NOTE_VAULT_UNAUTHORIZED`：`zh: '笔记 vault 目录尚未授权，请通过目录选择框重新选择目录以授权'` / `en: 'Notes vault folder is not authorized yet. Select the folder again to grant access.'`
     - `NOTE_VAULT_DIR_UNSAFE`：`zh: '笔记 vault 目录路径不安全，请选择本机普通目录'` / `en: 'Notes vault path is unsafe. Choose a standard local folder.'`
2. **扩展 `path_authorization_status` 纳入 `notesVaultDir`（`electron/backend/pathPolicy.cjs`、`electron/backend/mineruCacheCommands.cjs`、`src/services/desktop.ts`）**
   - 在 `pathPolicy.getAuthorizationStatus(target, options)` 中支持显式选项 `probeFileName?: string`（默认沿用现有 `probe.pdf` 行为，不影响 `storageDir`/`translatedPdfDir`/`mineruCacheDir`）；当传入 `probeFileName: '.paperquay-vault.json'` 时，`isWriteAllowed` 检查只针对 `path.join(absolute, '.paperquay-vault.json')`（不走 `probe.pdf` 附件写例外）。
   - 在 `buildPathAuthorizationStatus`（`mineruCacheCommands.cjs:552-607`）返回对象中新增第 4 项 `notesVaultDir`：
     - 当 `cleanString(librarySettings.notesVaultDir)` 为空时返回 `{ path: '', exists: false, authorized: false, reason: 'missing' }`；
     - 非空时调用 `pathPolicy.getAuthorizationStatus(notesVaultDir, { mode: 'write', defaultPaths: [], trustedRoots: [cleanString(librarySettings.storageDir) || defaultStorageDir].filter(Boolean), probeFileName: '.paperquay-vault.json' })`。
   - 更新 `src/services/desktop.ts:28-32` 的 `PathAuthorizationStatus` 类型定义，增加 `notesVaultDir?: PathAuthorizationStatusEntry`。
3. **打破 UI 死锁——双入口恢复与常态目录管理**
   - **入口 A（笔记页一键恢复，`src/features/notes/NotesWorkspace.tsx:1054-1088`）**：
     - 在 `handleVaultSync` 中捕获 `syncNotesVaultNow()` 抛出的错误：若 `noteErrorCode(error) === 'NOTE_VAULT_UNAUTHORIZED'` 或 `'VAULT_DIR_NOT_FOUND'`，自动拉起 `selectDirectory(l('重新授权或更换笔记 vault 目录（可指向原目录或 Obsidian 库）', ...))`（`electron/backend/fileCommands.cjs:411-421` 会同时调用 `approveReadDirectory` 与 `approveWritePath` 并写入 `.paperquay-approved-roots.json`）：
       - 用户取消选择 → 显示 `noteErrorMessage(error, l)`（明确告知“目录尚未授权，请重新选择目录”）；
       - 用户选中目录 → 调用 `updateNotesVaultSettings({ dir })` 并自动续跑一次 `syncNotesVaultNow()`（完整保留后续 `removalConfirmationRequired` 熔断确认弹窗流程）。
     - 同步检查后台定时同步 `useVaultAutoSyncSchedule`（`NotesWorkspace.tsx:794-806`）：遇到 `NOTE_VAULT_UNAUTHORIZED` 时优雅记录提示或停止无意义高频重试（不抛未捕获异常），等用户手动重新授权后恢复。
   - **入口 B（设置页常态可见与可更换，`src/features/reader/readerPreferencesContent.tsx:443-453, 661-722`）**：
     - 在「通用 → 笔记与 Vault」分组顶部新增「**笔记 Vault 目录**」`SettingsRow`（风格与「存储目录」完全一致）：
       - 只读展示当前 `notesVaultDir`（从 `getNotesVaultSettings()` 读取，未配置时显示占位文案）；
       - 提供「**选择目录 / 更换目录**」按钮（调用 `selectDirectory` → `updateNotesVaultSettings({ dir })` → `refreshAuthorizationStatus()`）及已配置时的「**解绑目录**」（置空 `dir: ''`）按钮；
       - 当 `notesVaultDir` 非空时复用 `<PathAuthorizationWarning status={authorizationStatus?.notesVaultDir} ... />` 展示未授权/目录缺失告警并提供一键「重新选择目录」按钮。
     - 将 `readerPreferencesContent.tsx:444` 的守卫扩展为 `if (activeSection !== 'general' && activeSection !== 'library' && activeSection !== 'mineru') return;` 并将 `notesVaultDir` 加入依赖，确保切入「通用」页即自动检测并高亮未授权 Vault。

---

## 6. 分批实施计划与改动文件清单

全部改动可拆为 5 个低耦合、可独立验证与回退的批次：

| 批次 | 范围 | 涉及改动文件 | 预期产出 |
| :--- | :--- | :--- | :--- |
| **Batch 1** | 问题 1：MCP `update_paper` 暴露 `ragEnabled` | `electron/mcp/mcpTools.cjs`<br>`electron/mcp/domains/papersWrite.cjs`<br>`electron/backend/libraryDatabaseStore.cjs`<br>`docs/MCP_AGENT_INTEGRATION.md`<br>`packaging/mcp/*`（由 `npm run mcp:bundle` 生成）<br>新增/扩展：`tests/knowledgeMcpWrite.test.ts`、`tests/knowledgeMcpRuntimeWrite.test.ts`、`tests/mcpContract.test.ts`、`tests/libraryDatabaseStore.test.ts` | MCP `update_paper` 支持 `ragEnabled: boolean`、并发版本校验、禁用时清 RAG 索引、保留 `savePaper` 防覆盖不变式、`mcp:doctor` 全绿 |
| **Batch 2** | 问题 2-①：笔记标签提取跳过 `noteAnchorBlock` | `electron/backend/noteStore.cjs`<br>新增/扩展：`tests/noteStore.test.ts`、`tests/knowledgeMcpNotesWrite.test.ts`、`tests/knowledgeMcpNoteStructured.test.ts` | `contentJson` 标签提取完全跳过 `noteAnchorBlock` / `noteAnchorLink` / `paperReference` / 代码节点；`contentText` FTS 不受影响；手动/MCP 删污染标签不再复活 |
| **Batch 3** | 问题 2-②：块头工具栏选区加固与真实组件回归测试 | `src/app/index.css`<br>`src/features/blocks/blockSelectionSerializer.ts`<br>`src/features/blocks/blockViewerContent.tsx`<br>`src/features/blocks/BlockViewer.tsx`<br>`src/features/notes/editor/extensions.tsx`<br>`src/features/notes/NoteDistillPreviewPanel.tsx`<br>`src/features/reader/RagChunkContextPreview.tsx`<br>新增/扩展：`tests/readerMarkdownComponents.test.ts`、`tests/blockSelectionSerializer.test.ts` | CSS 显式覆盖忽略节点全部后代；消除相邻块浮动头 `blockId` 误计与指针忽略不一致；补齐摘录/预览卡片元信息头 `select-none`；补齐真实 `BlockItem` 端到端选区清洗回归测试 |
| **Batch 4** | 问题 3：知识图谱社区切换 45° 斜线修复与缓存自愈 | `src/features/graph/graphLayoutMessages.ts`（或新增 `graphLayoutHeadless.ts`）<br>`src/features/graph/graphLayout.worker.ts`<br>`src/features/graph/graphLayoutFallback.ts`<br>`src/features/graph/graphLayout.ts`<br>`src/features/graph/KnowledgeGraphWorkspace.tsx`<br>新增/扩展：`tests/graphLayoutDegenerate.test.ts`、`tests/graphLayout.test.ts`、`tests/batch5GraphAndLibraryE4E5E7.test.ts` | 无头 `cytoscape` 保留初始坐标（`layout: { name: 'preset' }`）；社区/分面/视角切换正常二维展开并自动 `fit`；退化缓存自动丢弃自愈；增量布局退化自动兜底 |
| **Batch 5** | 问题 4：笔记 Vault 同步 `pathPolicy` 升级授权死锁修复 | `electron/backend/noteVault.cjs`<br>`electron/backend/noteCommands.cjs`<br>`electron/backend/pathPolicy.cjs`<br>`electron/backend/mineruCacheCommands.cjs`<br>`src/services/desktop.ts`<br>`src/features/notes/notesText.ts`<br>`src/features/notes/NotesWorkspace.tsx`<br>`src/features/reader/readerPreferencesContent.tsx`<br>新增/扩展：`tests/noteVault.test.ts`、`tests/notesI18n.test.ts`、`tests/pathPolicyAuthorization.test.mjs`、`tests/readerPreferencesAuthorization.test.ts` | 稳定错误码 `NOTE_VAULT_UNAUTHORIZED` 透传；`path_authorization_status` 纳入 `notesVaultDir`（同口径 `.paperquay-vault.json`）；笔记页点击同步遇未授权自动弹框重新授权并续跑；设置页展示 Vault 目录与重选/授权告警 |

---

## 7. 测试计划、验证门禁与实机验收清单

### 7.1 自动化测试新增用例

1. **Batch 1（MCP `update_paper` + `ragEnabled`）**：
   - `tests/knowledgeMcpWrite.test.ts`：
     - `update_paper({ paperId, ragEnabled: false })` 单独更新生效、返回值含 `ragEnabled: false`、`get_paper_details` 返回 `false`、`search_knowledge_base` / `read_paper_content` 立即排除、且已存在的文献 RAG 索引被清除而笔记索引保留；
     - `update_paper({ paperId, ragEnabled: true })` 重新启用，不自动建索引；
     - `update_paper({ paperId, title, ragEnabled: false })` 组合更新在同事务提交；
     - 传入非法类型（如 `ragEnabled: 'false'` 或 `null`）在 Schema 与服务层均显式拒绝。
   - `tests/knowledgeMcpRuntimeWrite.test.ts`：
     - `allowWhileAppRunning: true` 时缺/过期 `expectedUpdatedAt` 返回 `PAPER_CONFLICT` 且不改动 `rag_enabled`；带正确 `expectedUpdatedAt` 成功提交并推进 `updatedAt`。
   - `tests/libraryDatabaseStore.test.ts`：
     - 验证现有 `savePaper`/`store.save` 不覆盖 `rag_enabled` 的测试仍通过，并新增 `applyPaperChange({ paperId, ragEnabled: false })` 事务原子写入用例。
   - `tests/mcpContract.test.ts`：校验 `update_paper` JSON-RPC `tools/call` 接受 `ragEnabled` 布尔值、拒绝非布尔值。
2. **Batch 2（笔记标签提取跳过 `noteAnchorBlock`）**：
   - `tests/noteStore.test.ts`：
     - 笔记含 `noteAnchorBlock`（`attrs.excerpt` 含 `PARAGRAPH P17 · #4 编辑 AI 重析原 PDF 切片`、`Case #2`、`#secret`，且覆盖带嵌套 `content` 子节点的 `noteAnchorBlock`）时，创建/更新均**不提取**快照内的标签，而正文 `hashTag` 与正文普通 `#valid_tag` 正常提取；
     - `contentText` 仍保留摘录文本（不破坏 `notes_fts` 与 `documentReaderNotes.test.ts`）；
     - 已有污染标签 `#4` 的笔记执行 `updateNote({ id, patch: { tags: [] } })` 后 `#4` 彻底清除、不再复活；
     - 代码块（`codeBlock`）与行内 `code` mark 内的 `#include` / `#4` 不被提取（如采纳默认规则）；
     - 无 `contentJson` 的纯文本回退路径仍可正常提取正文 `#tag`。
   - `tests/knowledgeMcpNotesWrite.test.ts` / `tests/knowledgeMcpNoteStructured.test.ts`：
     - MCP `update_note({ contentJson })` 含 `noteAnchorBlock` 快照文本含 `#4` 时，`list_note_tags` / `get_note` 不含 `4`。
3. **Batch 3（块头工具栏 `user-select: none` 加固）**：
   - `tests/readerMarkdownComponents.test.ts`：渲染真实 `BlockItem`（`active: true, showBlockMeta: true, onOpenReparse, hasCropAction`），断言 `[data-block-meta-badge]` 与 `[data-block-action-bar]` 均含 `select-none` 和 `data-pq-selection-ignore="true"`；校验 `src/app/index.css` 包含 `[data-pq-selection-ignore="true"] *` 的 `user-select: none`；将真实渲染出的双块 HTML 送入 `serializeBlockSelectionRange`，断言跨块拖选结果不含 `PARAGRAPH`、`P17`、`#4`、`编辑`、`AI 重析`、`原 PDF 切片`。
   - `tests/blockSelectionSerializer.test.ts`：新增选区端点仅擦碰相邻块浮动块头时不将该相邻块计入 `blockIds` 的回归用例。
4. **Batch 4（知识图谱社区布局与防退化）**：
   - `tests/graphLayoutDegenerate.test.ts`：新增调用真实 `runMainThreadGraphLayout` + `incremental: true`（包含“全零坐标输入”、“有效 2D 输入”、“26 节点 55 边社区图输入”三种场景）的回归测试，断言 `minor / major > 0.15`（非共线）。
   - `tests/graphLayout.test.ts`：
     - `isDegenerateGraphLayout` 单测（45° 斜线、水平/垂直线、重合点、正常 2D、`<4` 节点豁免）；
     - `persistGraphPositions` 拒绝落盘退化坐标；`readStoredGraphPositions` 识别并自愈清除 `localStorage` 中既有退化斜线条目，且保留同存储中其他合法 2D 签名；
     - `resolveGraphUpdateLayoutStrategy` 单测（社区切换 / 分面切换 / 视图模式切换 / 零重合切换 → 全量 + `fit: true`；同作用域小幅增量刷新 → 增量 + `fit: false`）。
5. **Batch 5（笔记 Vault 授权死锁修复）**：
   - `tests/noteVault.test.ts`：断言未授权时 `syncNow()` 与 `updateSettings()` 抛出带 `NOTE_VAULT_UNAUTHORIZED:` 前缀（且保留 `未经授权` 文案）的错误；经 `pathPolicy.approveWritePath(vaultDir)` 后同步成功。
   - `tests/notesI18n.test.ts`：断言 `noteErrorCode` 与 `noteErrorMessage` 正确提取并本地化 `NOTE_VAULT_UNAUTHORIZED`（含 Electron IPC `Error invoking remote method ...: Error: NOTE_VAULT_UNAUTHORIZED: ...` 多层包裹格式）与 `NOTE_VAULT_DIR_UNSAFE`。
   - `tests/pathPolicyAuthorization.test.mjs`：
     - 升级后已有 `notesVaultDir` 但无 `.paperquay-approved-roots.json` 时，`path_authorization_status().notesVaultDir` 返回 `authorized: false, reason: 'missing-approval'`；
     - `approveWritePath(vaultDir)` 后变为 `authorized: true, reason: 'dialog-approved'`；
     - 若 `notesVaultDir` 指向仅含 `.pdf` 附件写例外的已知附件目录，状态仍返回 `authorized: false`（与 `assertVaultDirAllowed` 严格一致）；
     - 未配置 `notesVaultDir: ''` 时返回 `path: '', reason: 'missing'`。
   - `tests/readerPreferencesAuthorization.test.ts`：断言设置页「通用 → 笔记与 Vault」包含 `notesVaultDir` 授权状态检查与重选目录入口，且 `NotesWorkspace` 在捕获 `NOTE_VAULT_UNAUTHORIZED` 时触发重新选择与续跑同步。

### 7.2 仓库必跑验证门禁

实施完成后按以下顺序执行全部门禁（不触碰 `%APPDATA%\PaperQuay` 真实用户数据）：

```powershell
npm run typecheck
npm run lint
npm run build
npm test
npm run mcp:bundle
node scripts/mcp-doctor.cjs --ci
node --test tests/skillsContract.test.mjs
npm run skills:check
git diff --check
```

### 7.3 隔离实机验收清单（使用独立 `--user-data-dir` 临时目录或隔离副本）

1. **MCP `update_paper`**：通过 MCP 调用 `update_paper({ paperId, ragEnabled: false })` → 核对返回 `ragEnabled: false`、`get_paper_details` 为 `false`、`search_knowledge_base` 不命中该篇、桌面文献库角标显示已排除；再调用 `ragEnabled: true` 恢复。
2. **笔记标签与块头选区**：在阅读器正文中跨块拖选经过激活块头（含 `PARAGRAPH P17 · #4 编辑 AI 重析 原 PDF 切片`），执行 `Ctrl+C` 复制与「加入笔记」，核对剪贴板及 `noteAnchorBlock` 不含块头文字；手工新建含 `#4` 文本的摘录卡，确认标签栏与 `list_note_tags` 不出现 `#4`。
3. **知识图谱主题社区**：打开「知识图谱」→ 保持「主题群落」→ 依次点击多个「主题社区」（含 20–50 节点社区）、再切换「分类筛选」与清空筛选，确认每次切换后**无需点击「重新布局」**即自动呈二维展开并居中适配视口，刷新重进后不复现斜线。
4. **笔记 Vault 升级授权**：在隔离 `--user-data-dir` 副本中预置 `library_settings.notesVaultDir` 但删掉 `.paperquay-approved-roots.json`：① 打开「设置 → 通用 → 笔记与 Vault」确认显示当前路径与未授权警告条；② 直接在「笔记」页点击「同步笔记 vault」，确认自动弹出目录选择框，重选该目录后 `.paperquay-approved-roots.json` 落盘且同步自动续跑成功（含超熔断阈值时的删除确认弹窗正常弹出）；重启应用后再次同步无需重新授权。

---

## 8. 待确认的设计决策项（已预设推荐默认值）

| 决策号 | 问题 | 推荐默认方案 | 备选方案 |
| :--- | :--- | :--- | :--- |
| **D1** | 桌面 IPC `library_update_paper` 是否同步开放 `ragEnabled`？ | **暂不改动桌面 IPC**（桌面端已有带每文献锁 `withPaperRagLock` 和批量事务的专用接口 `library_set_rag_membership`），本计划仅补齐 MCP `update_paper` 缺口与共享存储层原子支持 | 同步开放 `library_update_paper` 与前端 `UpdatePaperRequest` 接受 `ragEnabled`（需额外复用 `withPaperRagLock` 与 `removeDocumentIndex`） |
| **D2** | 存量 SQLite 中已被旧快照污染的 `note_tags`（如 `#4`）如何处理？ | **D2-A（保守无损）**：修复提取使新/改笔记不再污染且手工/MCP 删除不再复活，不静默批量删旧标签 | **D2-B（窄口径自愈）**：启动时对“纯数字且仅出现在 `noteAnchorBlock` 内、未出现在非锚点正文”的 `note_tags` 做一次幂等清理 |
| **D3** | 笔记标签提取是否顺带跳过 `codeBlock` 与行内 `code` mark？ | **是（推荐）**：代码片段内的 `#include` / `#define` / `#4` 同样不是笔记标签，与 `noteAnchorBlock` 一并排除 | 仅跳过 `noteAnchorBlock`（及 `noteAnchorLink`/`paperReference`），保留代码内 `#xxx` 原行为 |
| **D4** | 笔记页点击「同步笔记 vault」遇到 `NOTE_VAULT_UNAUTHORIZED` 时如何交互？ | **自动弹目录选择框并续跑同步（推荐）**：一键解除死锁（取消则展示清晰的未授权提示），同时在设置页提供常驻路径展示与更换/解绑按钮 | 仅显示清晰错误提示与「前往设置授权」引导，不自动弹出目录选择框 |

如确认以上默认决策（D1 / D2-A / D3 / D4），即可按 Batch 1 → Batch 5 顺序推进实施与验证。
