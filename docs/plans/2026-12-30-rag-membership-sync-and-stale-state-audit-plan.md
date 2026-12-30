# PaperQuay 知识库成员资格同步缺陷修复与全栈陈旧状态/缓存审计治理方案

**版本 1.1（已实施、全量自动化验证及桌面端实机验收通过） · 2026-12-30 · 基线 `main` `cc03417`（`v0.14.1`）**

> **文档状态**：已实施、全量自动化验证及桌面端实机验收通过（初审 24 项全栈缺陷 + 桌面端实机验收衍生 1 项删除瞬态竞态共 **25 项** 全部闭环；`git diff --check`、`eslint`、`typecheck`、`build`、`mcp:bundle`、`mcp-doctor --ci`、`npm test` 3251 pass / 0 fail、4 组新增回归测试 24/24 pass，隔离环境实机验收 4/4 场景通过且删除竞态专项复测 0 警告）。
> **影响范围**：
> - **前端**：Reader 工作台、文献库（列表/详情/批量操作/分类/智能视图/引用导入/查重合并）、知识图谱、笔记外部同步桥、标签页状态存储（`useTabsStore`）；
> - **后端 / IPC**：Electron 命令调度、SQLite 文献存储、RAG 成员资格与索引管线、自适应 QA 检索工具箱、知识图谱快照缓存、RetainPDF 译版挂载、附件生命周期；
> - **MCP Server**：`search_papers`、`set_papers_rag_enabled`、`update_paper`、`batch_update_papers`、`clear_paper_rag_indexes`。

---

## 一、问题现象与核心结论

### 1.1 用户报告现象

在桌面端文献库中，将一篇此前曾被移出知识库（或以 `ragEnabled = false` 状态进入缓存）的文献重新点击**加入本地知识库**后，界面按钮随即变为可索引状态；但用户立即点击**建立/重建 RAG 索引**时，系统仍弹出拦截提示：

> `《<文献标题>》已移出本地知识库，请先加入后再建立索引。`

随后，若用户先**点开该文献进入阅读页，再返回文献库**，再次点击建立 RAG 索引则可以正常成功。

### 1.2 一句话根因结论

**该故障属于前端多副本状态同步断裂与陈旧缓存优先短路导致的逻辑误拦**：后端 SQLite `papers.rag_enabled` 与 `sourceBarrier` 在切换成员资格瞬间已同步更新为 `1`，但 `setLibraryRagMembership` / `setCategoryRagMembership` 未向 `Reader.tsx` 广播文献状态变更、`ragLibraryItems` 在设置弹窗关闭后冻结不刷新，且 `useReaderRagIndexActions` 在单篇/批量建索引前优先读取内存陈旧快照而非 SQLite 权威源，在发送任何 IPC 之前即被 `item.ragEnabled === false` 短路拦截；打开文献再返回时，阅读器重注册 `nativeLibraryItems` 覆盖了旧快照，从而“顺带”绕过了陈旧拦截。

---

## 二、主 Bug 根因深度剖析

### 2.1 完整调用链拆解

#### ① 切换知识库成员资格（`ragEnabled: false -> true`）

桌面端 6 个 UI 入口均汇聚到同一后端路径：
1. 列表行右键菜单（`LiteratureLibraryView.tsx`）→ `batch.applyRagMembership([paper.id], true)`
2. 列表行内嵌 RAG 角标下拉（`LiteraturePaperRow.tsx` → `LiteratureLibraryView.tsx` `handlePaperRagAction`）
3. 文献库多选批量栏（`LiteratureLibraryView.tsx` → `useBatchOperations.ts` `handleBatchIncludeRag`）
4. 详情页顶部状态栏（`PaperDetailsStatusBar.tsx` → `LiteratureLibraryView.tsx`）
5. 详情页 `PaperRagPanel`「参与检索」开关（`PaperRagPanel.tsx`）
6. 分类侧边栏菜单「将分类文献加入/移出知识库」（`LiteratureCategorySidebar.tsx` → `useCategoryActions.ts` `handleSetCategoryRagMembership`）

执行链路：
- `useBatchOperations.ts` / `useCategoryActions.ts` → `src/services/library.ts`（`setLibraryRagMembership` / `setCategoryRagMembership`）→ IPC `library_set_rag_membership` / `library_set_category_rag_membership`（`electron/backend.cjs`）→ `electron/backend/ragMembership.cjs` → `electron/backend/libraryDatabaseStore.cjs`（`setPapersRagEnabled`）。
- 后端 SQLite 在 `withPaperRagLock` 保护下同步写入 `papers.rag_enabled = 1`（修复前未推进 `updated_at`）。
- 前端 `src/services/library.ts` **仅派发 `RAG_INDEX_STATUS_UPDATED_EVENT`**，未派发跨视图成员资格/文献变更事件；调用方随后执行的 `await refreshAll()` 仅刷新 `LiteratureLibraryView` 局部的 `useLibraryCatalog`（因此列表与详情按钮立即恢复可点击），**`Reader.tsx` 持有的 `nativeLibraryItems`、`ragLibraryItems`、`latestPapers`、`resolvedLibraryPapers`、`notePaperCandidates` 全部保持旧值 `ragEnabled: false`**。

#### ② 立即触发单篇 / 批量 RAG 索引（被前端陈旧快照在 IPC 前短路拦截）

- 单篇触发入口（右键菜单、行角标、`PaperDetailsStatusBar`、`PaperRagPanel`）→ `Reader.tsx`（`handleLibraryIndexPaperRag`）→ `src/features/reader/useReaderRagIndexActions.ts`（`handleIndexPaperRag`）。
- `useReaderRagIndexActions` 将 `[...allKnownItems, ...(libraryItems ?? [])]` 合并为 `indexableItems`：
  - `allKnownItems` 来自 `Reader.tsx` 的 `nativeLibraryItems`（文献只要曾被打开、从持久化标签页恢复、或执行过 MinerU/翻译/概览，即常驻其中且关闭标签页不清除）；
  - `libraryItems` 来自 `Reader.tsx` 的 `ragLibraryItems`（只要打开过一次「设置」弹窗即被填充，关闭弹窗后继续作为参数传入 `useReaderRagIndexActions`）。
- 修复前，`handleIndexPaperRag` 先执行 `let entry = indexableItems.find(...)`，**仅在 `!entry` 时才调用 `resolveIndexableItem(documentKey)`（实时查询 SQLite `getLibraryPaper`）**。由于 `nativeLibraryItems` 或 `ragLibraryItems` 中已存在陈旧条目，`resolveIndexableItem` 被直接跳过。
- 随后 `indexOneItem` 立即命中前端短路守卫 `if (item.ragEnabled === false) return { outcome: 'excluded' }`（`libraryRagIndexing.ts` 的 `indexLibraryPaperMineruSource` 亦存在同构守卫），未发任何 IPC 即返回 `excluded`，由 `useReaderRagIndexActions.ts` 弹出 `《...》已移出本地知识库，请先加入后再建立索引。`。
- **批量 RAG 索引同源受灾**：`resolveBatchEntries` 同样优先信任 `indexableItems` 而跳过 `resolveIndexableItem`，导致 `previewBatchRagIndex` / `handleBatchRagIndex` 将刚重新加入知识库的文献归入 `skipped.excluded` 并拒绝索引。

#### ③ 为什么「打开文献再返回文献库」后索引成功

1. 文献库视图中的 `paper` 对象已由 `refreshAll()` 更新为最新快照（`ragEnabled: true`）。
2. 用户点击打开该文献时，触发 `Reader.tsx` `handleOpenLibraryPaperFromShelf(paper)` → `rememberPaper(paper)`（`newestPaperSnapshot` 在 `updatedAt` 相等时采纳新对象）→ `handleOpenNativeLibraryPaper(paper)` → `registerNativeLibraryWorkspace(paper)`。
3. `registerNativeLibraryWorkspace` 通过 `createNativeLibraryWorkspaceItem(paper, ...)` 用最新 `ragEnabled: true` 重建 `WorkspaceItem`，并替换写回 `nativeLibraryItems` 头部。
4. 在 `indexableItems` 合并顺序中 `allKnownItems` 优先级高于 `ragLibraryItems`，陈旧条目被新快照覆盖。返回文献库再次点击索引时顺利通过前端守卫，进入本已为 `rag_enabled = 1` 的 SQLite/RAG 管线并建索成功。

### 2.2 三层叠加缺陷模型

| 层级 | 缺陷定性 | 精确位置 | 影响机理 |
| :---: | :--- | :--- | :--- |
| **第一层** | **跨视图广播缺失** | `src/services/library.ts`、`useBatchOperations.ts`、`useCategoryActions.ts` | 切换 RAG 成员资格仅发 `RAG_INDEX_STATUS_UPDATED_EVENT`，`Reader.tsx` 五份内存缓存全部失步。 |
| **第二层** | **`ragLibraryItems` 关窗冻结** | `src/features/reader/Reader.tsx`（`scheduleDirtyRefresh`、`subscribeNativePaperSnapshots`） | 设置弹窗关闭时 `scheduleDirtyRefresh` 提前 `return`，且 `subscribeNativePaperSnapshots` 不修补 `ragLibraryItems`，而该冻结数组仍持续喂给 `useReaderRagIndexActions`。 |
| **第三层** | **陈旧缓存优先于 SQLite 权威源** | `src/features/reader/useReaderRagIndexActions.ts`（`handleIndexPaperRag`、`resolveBatchEntries`） | 命中内存陈旧项即跳过 `resolveIndexableItem`，并在陈旧对象上执行 `ragEnabled === false` 阻断判定。 |

### 2.3 修复前后链路对比图

```mermaid
flowchart TD
    subgraph Before["修复前：陈旧缓存短路链路"]
        B1["文献库切换 ragEnabled 为 true"] --> B2["IPC 写入 SQLite papers.rag_enabled = 1"]
        B2 --> B3["仅派发 RAG_INDEX_STATUS_UPDATED_EVENT"]
        B3 --> B4["LiteratureLibraryView 局部 refreshAll 刷新按钮"]
        B3 -. "无跨视图广播且设置关窗冻结 ragLibraryItems" .-> B5["Reader 内存 nativeLibraryItems 与 ragLibraryItems 保持 ragEnabled = false"]
        B4 --> B6["立即点击单篇或批量建立 RAG 索引"]
        B6 --> B7["useReaderRagIndexActions 优先命中陈旧 indexableItems 跳过 SQLite 查询"]
        B5 --> B7
        B7 --> B8["indexOneItem 命中 item.ragEnabled === false 直接短路拦截并报错"]
        B4 -. "绕行路径：打开文献触发 registerNativeLibraryWorkspace 覆写快照" .-> B9["再次返回点击索引才得以通过"]
    end

    subgraph After["修复后：事件闭环与权威源双重保障"]
        A1["文献库切换 ragEnabled 为 true"] --> A2["SQLite 更新 rag_enabled = 1 并推进 updated_at 同时失效 ragStatusCache"]
        A2 --> A3["派发 LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT 携带 paperId enabled updatedAt"]
        A3 --> A4["Reader 原地同步 latestPapers resolvedLibraryPapers nativeLibraryItems ragLibraryItems notePaperCandidates"]
        A3 --> A5["开放标签页 hotSync 与 QA 作用域缓存以及智能视图计数与图谱同步失效刷新"]
        A1 --> A6["立即点击单篇或批量建立 RAG 索引"]
        A6 --> A7["resolveFreshIndexableEntry 与 resolveFreshBatchEntries 优先实时读取 SQLite 权威快照"]
        A4 --> A7
        A7 --> A8["校验最新 ragEnabled = true 通过并进入后端 RAG 索引管线成功建索"]
    end
```

---

## 三、全栈同类隐患审计与修复方案（共 25 项：初审 24 项 + 实机验收衍生 1 项）

围绕主 Bug 暴露的「多副本陈旧状态、跨视图广播缺口、TTL 缓存无失效钩子、前端快照覆盖权威源、并发版本推进不一致」五类同源模式，团队对前端 `src/` 与后端/MCP `electron/` 进行了全量静态与调用链审计，定位并修复 24 项初审缺陷（前端 12 项 + 后端/MCP 12 项）；在随后的真实 Electron 桌面端隔离验收中又捕获并闭环修复 1 项删除过渡瞬态 `PAPER_NOT_FOUND` 竞态（FE-L4），累计**全部修复落地 25 项缺陷**（前端 13 项 + 后端/MCP 12 项）。

### 3.1 前端状态同步与陈旧缓存问题（13 项：FE-H1~H5、FE-M1~M4、FE-L1~L4）

#### 总览表

| 编号 | 严重级 | 问题摘要 | 涉及文件 | 落地状态 |
| :---: | :---: | :--- | :--- | :---: |
| **FE-H1** | 高 | RAG 成员资格切换无跨视图同步、`ragLibraryItems` 关窗冻结、`useReaderRagIndexActions` 优先信内存缓存（主 Bug 根因） | `src/features/literature/libraryEvents.ts`, `src/services/library.ts`, `src/features/reader/Reader.tsx`, `src/features/reader/useReaderRagIndexActions.ts` | 已修复 |
| **FE-H2** | 高 | 已打开阅读标签页 `computeReaderPathHotSync` 忽略非路径元数据变更（`ragEnabled`/`title`/`creators`/`year`/`sourcePaused`） | `src/features/reader/readerPdfPathSync.ts` | 已修复 |
| **FE-H3** | 高 | `Reader.tsx` 中 `notePaperCandidates` 与 `libraryCategories` 仅会话首次加载一次，后续永久陈旧 | `src/features/reader/Reader.tsx` | 已修复 |
| **FE-H4** | 高 | `loadScopedRagDocuments` 缓存键缺失 `ragEnabled`/`sourceRevision`/`sourcePaused`/`mineruStatus`，且 `qaScopeDocumentsRef` 仅随文档切换清理 | `src/features/reader/readerQaScope.ts`, `src/features/reader/hooks/useQaSessions.ts` | 已修复 |
| **FE-H5** | 高 | `useExternalNoteSyncBridge` 过滤判定漏检 `pageKind`，外部写笔记时误将其他类型笔记判为已删并关闭标签页 | `src/features/notes/useExternalNoteSyncBridge.ts` | 已修复 |
| **FE-M1** | 中 | 7 条文献库变更路径遗漏跨视图事件广播（元数据弹窗、批量补全、批量移分类、单篇指派分类、查重合并、引用导入、单篇/批量删除） | `useMetadataJobs.ts`, `useBatchOperations.ts`, `useCategoryActions.ts`, `CitationImportModal.tsx`, `library.ts`, `libraryResearch.ts`, `Reader.tsx`, `useTabsStore.ts` | 已修复 |
| **FE-M2** | 中 | `KnowledgeGraphWorkspace` 隐藏态脏标记监听遗漏导入、成员资格、删除与分类变更事件 | `src/features/graph/KnowledgeGraphWorkspace.tsx` | 已修复 |
| **FE-M3** | 中 | `runStorageReclaim` 执行非试运行 RAG 回收后未派发 `RAG_INDEX_STATUS_UPDATED_EVENT` | `src/services/storageGovernance.ts` | 已修复 |
| **FE-M4** | 中 | `useSavedLibraryViews` 智能视图计数刷新依赖缺失成员资格、非选中项批量编辑与阅读进度事件 | `src/features/literature/hooks/useSavedLibraryViews.ts` | 已修复 |
| **FE-L1** | 低 | `useLibraryCatalog.ts` `acceptFullQuery` 反转了 `reconcilePaperQuery` 参数顺序，导致 `updatedAt` 相等时旧行覆盖新行 | `src/features/literature/hooks/useLibraryCatalog.ts` | 已修复 |
| **FE-L2** | 低 | `useTabsStore` 缺少 `updateReaderTabTitle`，编辑文献标题后已打开阅读标签页标题不同步 | `src/stores/useTabsStore.ts`, `src/features/reader/Reader.tsx` | 已修复 |
| **FE-L3** | 低 | `paperHistory.ts` 订阅的 `paperquay:paper-deleted` / `paperquay:papers-deleted` 为死监听器，全仓无派发点 | `src/features/literature/libraryEvents.ts`, `src/services/library.ts`, `src/services/libraryResearch.ts` | 已修复 |
| **FE-L4（实机验收衍生）** | 低 | 删除文献瞬态 `LiteraturePaperDetails` / `PaperAttachments` 父子 `useEffect` 时序差触发 `library_attachment_tool_summary` `PAPER_NOT_FOUND` 主进程警告 | `src/features/literature/components/LiteraturePaperDetails.tsx`, `src/features/literature/components/PaperAttachments.tsx`, `tests/pdfAttachmentDialog.test.ts` | 已修复 |

#### 分项说明

1. **FE-H1（高 · 主 Bug 根因）**
   - **根因与复现**：切换 `ragEnabled` 不发文献更新事件；设置弹窗关闭后 `ragLibraryItems` 不刷新不清理；`handleIndexPaperRag` 与 `resolveBatchEntries` 命中内存旧项即跳过 `resolveIndexableItem`，触发前端 `excluded` 短路。
   - **修复方案**：在 `libraryEvents.ts` 新增 `LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT`，由 `setLibraryRagMembership` / `setCategoryRagMembership` 携带 `{ updates: [{ paperId, enabled, updatedAt? }] }` 派发；`Reader.tsx` 订阅后原地同步 `latestPapers`、`resolvedLibraryPapers`、`nativeLibraryItems`、`ragLibraryItems`、`notePaperCandidates` 并置位 `ragLibraryDirtyRef`，同时在 `subscribeNativePaperSnapshots` 中同步修补 `ragLibraryItems`；在 `useReaderRagIndexActions.ts` 抽取 `resolveFreshIndexableEntry` 与 `resolveFreshBatchEntries`，显式单篇/批量建索一律优先经 `resolveIndexableItem` 读 SQLite 权威状态。
2. **FE-H2（高 · 已开阅读标签页元数据失步）**
   - **根因与复现**：保持文献 A 在阅读标签页打开，去文献库切换 `ragEnabled` 或改标题/作者/年份，返回该标签页后，`ReaderDocumentSession` 不重建且 `computeReaderPathHotSync` 仅在附件/路径变化时返回 `changed: true`，导致当前页 QA 与 MinerU 自动建索沿用旧 `ragEnabled`。
   - **修复方案**：扩展 `computeReaderPathHotSync` 在 `activeAttachmentId` 与兼容分支中均对比并合入 `title`、`creators`、`year`、`ragEnabled`、`sourcePaused`，在无文件路径变更时完全保留 `pdfSource`、滚动位置与阅读热图状态。
3. **FE-H3（高 · `notePaperCandidates` 与 `libraryCategories` 永久陈旧）**
   - **根因与复现**：侧边栏首次打开后 `notePaperCandidatesRequestedRef.current = true` 永不复位；新导入、删除/合并、外部写入、分类变更或成员资格切换后，QA 范围选择器（`SelectedPapersScopePopover`）用陈旧候选列表与 SQLite 结果求交，静默丢弃新文献并误报 `excludedCount`。
   - **修复方案**：将一次性请求标志改为 `notePaperCandidatesDirtyRef` + 代次守卫 `notePaperCandidatesRefreshVersion`，订阅导入、删除、分类、外部写入与成员资格事件并在侧边栏可见时按需重拉。
4. **FE-H4（高 · QA 作用域文档缓存失效缺失）**
   - **根因与复现**：`loadScopedRagDocuments` 的 `cacheKey` 仅含 `workspaceId`、`updatedAt`、`localPdfPath`，且 `qaScopeDocumentsRef` 仅在切换当前阅读文档时清空，导致成员资格切换、源码版本推进、暂停或 MinerU 完成后仍复用旧 `ScopedRagDocument`。
   - **修复方案**：在 `readerQaScope.ts` 中将 `item.ragEnabled`、`item.sourceRevision`、`item.sourcePaused`、`paper.mineruStatus` 纳入 `cacheKey`；在 `useQaSessions.ts` 中监听 `NATIVE_PAPER_UPDATED_EVENT`、`LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT`、`LIBRARY_PAPERS_DELETED_EVENT` 与 `paperquay:native-mineru-status-updated` 及时清空 `qaScopeDocumentsRef`。
5. **FE-H5（高 · 笔记 `pageKind` 过滤误判外部删除）**
   - **根因与复现**：笔记区按 `pageKind` 筛选（搜索词和标签为空）且后台标签页打开了其他 `pageKind` 的笔记时，触发外部/MCP 写入笔记，桥接层因仅检查 `Boolean(search || tag)` 而把过滤子集当成全库快照，对其他笔记误触发 `handleExternallyDeletedNote` 并关闭标签或弹冲突提示。
   - **修复方案**：在 `useExternalNoteSyncBridge.ts` 中将 `pageKind` 纳入 `hadWorkspaceFilter` 与 `filterActiveAfter` 判定。
6. **FE-M1（中 · 7 条文献库变更路径缺跨视图广播）**
   - **根因与复现**：元数据弹窗提交、批量元数据补全、批量移动分类、单篇指派分类、查重合并、引用导入与单篇/批量删文仅刷文献库局部状态，导致 Reader、图谱、笔记与标签页失步，删文后已打开阅读标签页残留。
   - **修复方案**：统一补齐 `emitNativePaperUpdated`、`emitLibraryPapersImported`、`emitLibraryPapersDeleted`、`emitLibraryCategoriesUpdated` 与 `emitRagIndexStatusUpdated`；在 `Reader.tsx` 订阅删除事件，同步清理全部缓存集合并调用 `useTabsStore.closeReaderTabsByDocumentIds` 关闭已删文献的阅读标签页。
7. **FE-M2（中 · 知识图谱隐藏态漏监听）**
   - **根因与复现**：图谱标签页隐藏期间导入 PDF、切换成员资格、删文或改分类，切回图谱时不触发刷新。
   - **修复方案**：在 `KnowledgeGraphWorkspace.tsx` 脏刷新监听数组中补全 `LIBRARY_PAPERS_IMPORTED_EVENT`、`LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT`、`LIBRARY_PAPERS_DELETED_EVENT` 与 `LIBRARY_CATEGORIES_UPDATED_EVENT`。
8. **FE-M3（中 · 存储治理回收 RAG 后状态陈旧）**
   - **根因与复现**：非试运行执行 `orphanRag`/`supersededPdfText`/`compactRag`/`quantizeInt8` 后未通知前端 RAG 状态缓存，`PaperRagPanel` 与存储统计继续显示已回收源。
   - **修复方案**：在 `storageGovernance.ts` `runStorageReclaim` 中，当 `!dryRun` 且执行了任意 RAG 回收动作时派发 `emitRagIndexStatusUpdated({})`。
9. **FE-M4（中 · 智能视图计数漏刷新）**
   - **根因与复现**：`useSavedLibraryViews` 仅监听分类签名、总量与当前选中项 `updatedAt`，切换成员资格、批量编辑非选中项或阅读进度更新后侧栏智能视图计数不变。
   - **修复方案**：引入防抖单调计数器 `mutationVersion`，订阅成员资格、文献更新/导入/删除、分类、阅读、外部写入与 RAG 状态事件触发重算。
10. **FE-L1（低 · `acceptFullQuery` 反转合并顺序）**
    - **根因与复现**：`reconcilePaperQuery(full, current)` 将旧快照 `current` 作为 `incoming`，在 `updatedAt` 相同时用旧字段反盖刚查回的 `full` 行。
    - **修复方案**：改为在保留 `current` 排序的同时以 `newestPaperSnapshot(paper, fresh)` 合并行内容，确保最新查询结果在相等时间戳下胜出。
11. **FE-L2（低 · 阅读标签页标题不同步）**
    - **根因与复现**：修改文献标题后，已打开阅读器标签页仍显示旧标题。
    - **修复方案**：在 `useTabsStore.ts` 新增 `updateReaderTabTitle(documentId, title)`，并在 `Reader.tsx` `subscribeNativePaperSnapshots` 中联动更新。
12. **FE-L3（低 · 删文历史清理死监听器）**
    - **根因与复现**：`paperHistory.ts` 监听 `paperquay:paper-deleted` 与 `paperquay:papers-deleted`，但全仓无代码派发，查重合并或首刷前删文无法清理历史记录。
    - **修复方案**：由 `deleteLibraryPaper`、`batchDeleteLibraryPapers` 与 `mergeDuplicatePapers` 统一派发 `{ paperIds, workspaceIds }` 删除事件（且不反向引入 `paperHistory.ts` 避免循环副作用）。
13. **FE-L4（低 · 实机验收衍生 · 删除文献瞬态 `PAPER_NOT_FOUND` 竞态）**
    - **根因与复现**：`LiteraturePaperDetails` 通过父级 `useEffect([selectedPaper])` 将 `selectedPaper` 镜像到本地 `paper` 状态；执行 `deletePaperAfterConfirm` 时，`setPaperSaving(true)` 先将 `PaperAttachments` 置为 `disabled=true`，随后删除 SQLite 记录，接着 `refreshAll()` 更新 `selectedPaper`（变为 `null` 或下一篇文献）与 `finally { setPaperSaving(false) }` 落入同一 React 18 批量提交。在该过渡帧中本地 `paper` 仍指向已删文献而 `disabled` 已由 `true` 翻回 `false`，且 React 先执行子组件 `useEffect` 再执行父组件 `useEffect`，导致 `PaperAttachments` 在卸载前发出一笔陈旧的 `getAttachmentToolSummary(deletedPaper.id)`（`library_attachment_tool_summary`）IPC 调用，触发 Electron 主进程 `PAPER_NOT_FOUND` 警告（未阻塞 UI）。
    - **修复方案**：完整保留后端 `electron/backend/pdfLocators.cjs` 的 `PAPER_NOT_FOUND` 错误契约，纯前端收口竞态：① `LiteraturePaperDetails.tsx` 将 `PaperAttachments` 的 `disabled` 调整为 `Boolean(demoMode || saving || selectedPaper?.id !== paper.id)`，确保选中切换与删除过渡帧内陈旧 `paper` 保持禁用；② `PaperAttachments.tsx` 订阅 `LIBRARY_PAPERS_DELETED_EVENT`（`paperquay:papers-deleted`）阻断已删文献摘要请求，并按 `(paper.id, paper.updatedAt, summaryVersion)` 去重，避免 `disabled` 翻转触发冗余查询；③ 在 `tests/pdfAttachmentDialog.test.ts` 新增真实挂载 `LiteraturePaperDetails` + `PaperAttachments` 的删除过渡（`selectedPaper -> null`、`selectedPaper -> paperB` 叠加 `saving: true -> false`）、删除事件阻断与 `disabled` 翻转去重回归测试。

---

### 3.2 后端 / IPC / MCP 缓存失效、守卫一致性与并发控制问题（12 项：BE-H1~H4、BE-M1~M5、BE-L1~L3）

#### 总览表

| 编号 | 严重级 | 问题摘要 | 涉及文件 | 落地状态 |
| :---: | :---: | :--- | :--- | :---: |
| **BE-H1** | 高 | `qaRetrievalToolbox.cjs` 信任渲染层传入的陈旧 `knownPapers`/`registry` 标记并覆盖 SQLite 实时真值，导致自适应 QA 误报 `SCOPE_DENIED` | `electron/backend/qaRetrievalToolbox.cjs` | 已修复 |
| **BE-H2** | 高 | `indexing.removeDocumentIndex` 忽略 `sourceType` 参数，MCP 指定按源清理时误删该文献全部 RAG 源与概览节点 | `electron/backend/rag/indexing.cjs` | 已修复 |
| **BE-H3** | 高 | `libraryCommands.cjs` 中 2 秒 TTL 的 `ragStatusCache` 无任何失效钩子，变更后 2 秒内筛选返回陈旧索引状态 | `electron/backend/libraryCommands.cjs`, `electron/backend.cjs` | 已修复 |
| **BE-H4** | 高 | 桌面端 `library_merge_duplicate_papers` 未清理被合并重复文献的 RAG 索引，且迁移笔记绕过 `noteIndexer` | `electron/backend/libraryMergeAndMissingRefs.cjs` | 已修复 |
| **BE-M1** | 中 | `setPapersRagEnabled` 不推进 `papers.updated_at`，破坏 ADR-0006 桌面端与 MCP 间乐观并发校验 | `electron/backend/libraryDatabaseStore.cjs`, `electron/backend/ragMembership.cjs` | 已修复 |
| **BE-M2** | 中 | `libraryRagStatusFilter.cjs` 未归一化 `native-library:` 前缀键，桌面端筛选将带前缀索引误判为 `none` | `electron/backend/libraryRagStatusFilter.cjs` | 已修复 |
| **BE-M3** | 中 | MCP `search_papers({ ragIndexStatuses })` 忽略 `paper_pdf_sources` 暂停/歧义/多原文/修订滞后状态，与 `sourceBarrier` 不一致 | `electron/mcp/domains/papersSearch.cjs` | 已修复 |
| **BE-M4** | 中 | `indexPipeline.cjs` 在前置校验与租约获取之前过早翻转 `papers.rag_enabled = 1`，跳过任务仍留下脏状态 | `electron/backend/rag/indexPipeline.cjs` | 已修复 |
| **BE-M5** | 中 | `retainPdfIntegration.cjs` 挂载译版/双语 PDF 后未调用 `invalidateAttachmentAvailability()` | `electron/backend/retainPdfIntegration.cjs` | 已修复 |
| **BE-L1** | 低 | `storage_reclaim` 缺失于 `GRAPH_INVALIDATING_COMMANDS`，回收后图谱快照最多滞后 15 秒 | `electron/backend/graphSnapshotCache.cjs` | 已修复 |
| **BE-L2** | 低 | `library_remove_attachment` 直接返回异步删文件前的旧 `paper` 对象而非重读 SQLite | `electron/backend/libraryAttachments.cjs` | 已修复 |
| **BE-L3** | 低 | MCP `set_papers_rag_enabled` / `update_paper` / `batch_update_papers` 移出知识库时漏调 `discardStagedRebuild` | `electron/mcp/domains/papersBatchWrite.cjs`, `electron/mcp/domains/papersWrite.cjs` | 已修复 |

#### 分项说明

1. **BE-H1（高 · QA 检索工具箱陈旧快照覆盖 SQLite）**
   - **根因与复现**：尽管 `exclusions()` 与 `sourceSnapshot()` 通过 `PRAGMA data_version` 读取实时 SQLite，但函数随后无条件叠加渲染层传入的 `knownPapers`/`registry` 标记（`ragEnabled === false`、`sourcePaused`、`primaryAttachmentId === null`、`sourceStatus === 'ambiguous'`），导致刚恢复知识库或重建后的文献仍被自适应 QA 拒绝。
   - **修复方案**：新增 `hasLiveLibraryDb()`、`hasAuthoritativeRagExclusions()` 与 `hasAuthoritativePdfSources()` 守卫；存在实时 SQLite 时，`exclusions()`、`visible()`、`guarded()`、`listPapers()` 与 `list_scope_papers` 严格以 SQLite 为唯一真值，仅在无库单测/独立模式下回退至 `knownPapers`。
2. **BE-H2（高 · `removeDocumentIndex` 忽略 `sourceType` 导致跨源误删）**
   - **根因与复现**：MCP `clear_paper_rag_indexes({ paperIds, sourceType: 'pdf-text' })` 将 `sourceType` 传至 `ragStore.removeDocumentIndex`，但 `indexing.cjs` 未解构该参数，直接清空了同一文献的 `mineru-markdown`、`pdf-text`、概览节点及全部暂存表。
   - **修复方案**：`removeDocumentIndex(db, { documentKey, sourceType = null })` 全面支持可选 `sourceType`（`'mineru-markdown' | 'pdf-text'`），所有计数查询、`deleteDocumentSourceData` 与暂存表删除均限定于指定源，保留兄弟源、概览节点与笔记索引，并重建 `rag_document_vectors`。
3. **BE-H3（高 · `ragStatusCache` 缺失效钩子）**
   - **根因与复现**：`libraryCommands.cjs` 局部闭包缓存 2000ms 内不失效，切换成员资格、建索/清索、改附件、删文、回收或外部 MCP 写入后，列表与筛选接口立即返回错误 RAG 状态。
   - **修复方案**：在 `context` 暴露 `ragStatusCache` 与 `invalidateRagStatusCache()`，定义 `RAG_STATUS_INVALIDATING_COMMANDS`，在 `electron/backend.cjs` 的 `createCommandInvoker`（`finally` 阶段）、`handleExternalWrite`（`library`/`rag`/`settings` 作用域）以及导入/删文路径统一触发失效。
4. **BE-H4（高 · 桌面端查重合并遗留孤儿 RAG 索引与陈旧笔记向量）**
   - **根因与复现**：桌面端 `library_merge_duplicate_papers` 删除重复文献后未调用 `ragStore.removeDocumentIndex`，且直接以 `ATTACH` SQL 更新笔记外键绕过了 `noteStore` 监听器。
   - **修复方案**：在 `withPaperRagLocks` 内逐个清理被合并重复文献的 RAG 索引，提交后将迁移的 `noteIds` 入队 `context.noteIndexer` 重建索引，并失效 `ragStatusCache`（保持严格 IPC 返回结构不变）。
5. **BE-M1（中 · `setPapersRagEnabled` 不推进 `updated_at`）**
   - **根因与复现**：桌面端或 `indexPipeline` 切换 `rag_enabled` 不更新 `updated_at`，MCP 携带旧 `expectedUpdatedAt` 的并行写入得以绕过 `PAPER_CONFLICT` 校验并静默覆盖用户操作。
   - **修复方案**：`setPapersRagEnabled` 在 `rag_enabled` 确实变化时执行 `updated_at = MAX(updated_at + 1, ?)`（幂等无变化时保持不变），并由 `setLibraryRagMembership` 在每条返回项中回传最新 `updatedAt`。
6. **BE-M2（中 · 桌面端 RAG 状态筛选漏识 `native-library:` 键）**
   - **根因与复现**：`libraryRagStatusFilter.cjs` 仅按裸 `paper.id` 查找 `rag_indexes`，以 `native-library:<id>` 入库的文献被误判为 `none`。
   - **修复方案**：在 `applyRagStatusFilter` 分组前统一以 `canonicalPaperId` 归一化 `entry.documentKey` 并过滤 `sourceType === 'note'` 记录。
7. **BE-M3（中 · MCP `search_papers` 忽略 PDF 源健康状态）**
   - **根因与复现**：`papersSearch.cjs` 仅看 `rag_enabled` 与原始 `rag_indexes`，对 `source_paused = 1`、`source_status = 'ambiguous'`、多原文 PDF、删主原文或 `source_revision` 超前于已建索引版本的文献仍误返 `ready`。
   - **修复方案**：新增 `readPdfSourceStateForSearch` 与 `resolvePaperEffectiveRagStatus`（同步读取 `rag_pdf_sources` 修订版本），统一服务于 `ragIndexStatus` 过滤与 `includeProcessingStatus` 投影，与 `sourceBarrier` / `listRagIndexStatuses` 语义完全对齐。
8. **BE-M4（中 · `indexPipeline` 预检前过早启用 `rag_enabled`）**
   - **根因与复现**：`index_papers({ enableBeforeIndex: true })` 在校验 `expectedSourceRevision`、`expectedPrimaryAttachmentId`、`sourcePaused`、PDF 可用性与租约之前就将 `rag_enabled` 置为 `1`，任务被跳过后仍永久污染成员资格。
   - **修复方案**：将 `libraryStore.setPapersRagEnabled([paperId], true)` 延迟至全部前置校验、租约获取与二次修订复核全部通过后执行。
9. **BE-M5（中 · RetainPDF 挂载附件漏清可用性缓存）**
   - **根因与复现**：下载并挂载译版或双语对照 PDF 后未清理 `defaultAttachmentAvailabilityCache`，紧随其后的 `hasTranslatedPdf`/`missingFile` 查询在 TTL 内陈旧。
   - **修复方案**：在 `persistTranslationWithFence` 持久化成功后统一调用 `invalidateAttachmentAvailability()`。
10. **BE-L1（低 · `storage_reclaim` 未失效图谱缓存）**
    - **根因与复现**：`storage_reclaim` 修改/压缩 `rag.sqlite` 后未加入 `GRAPH_INVALIDATING_COMMANDS`，Windows NTFS 下图谱快照可能滞后。
    - **修复方案**：将 `'storage_reclaim'` 同时纳入 `GRAPH_INVALIDATING_COMMANDS` 与 `RAG_STATUS_INVALIDATING_COMMANDS`。
11. **BE-L2（低 · `library_remove_attachment` 返回异步前陈旧对象）**
    - **根因与复现**：删除附件文件期间若并发切换 `rag_enabled`，直接返回内存旧对象会向渲染层回传错误状态。
    - **修复方案**：改经 `store.applyPaperChange`（携带 `expectedUpdatedAt` 与 `expectedSourceRevision`）落库，并返回实时 `store.getPaper(paper.id)`。
12. **BE-L3（低 · MCP 移出知识库漏清暂存重建）**
    - **根因与复现**：MCP 侧三条路径将 `ragEnabled` 设为 `false` 时未调用 `discardStagedRebuild`，残留半成品暂存表。
    - **修复方案**：抽取共享辅助函数 `discardStagedRebuildsForExcludedPapers`，统一接入 `setPapersRagEnabled`、`batchUpdatePapers`、`updatePaper` 与 `setCategoryRagEnabled`（严格遵循 ADR-0003，仅丢弃暂存重建、保留已提交索引）。

---

## 四、架构级治理原则与统一契约

### 4.1 前端事件总线契约（轻负载、无副作用、跨视图全覆盖）

统一在 `src/features/literature/libraryEvents.ts` 声明并规范以下事件契约：

| 事件常量 | 负载结构 | 派发源 | 关键消费方 |
| :--- | :--- | :--- | :--- |
| `LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT` | `{ updates: Array<{ paperId: string; enabled: boolean; updatedAt?: number }> }` | `setLibraryRagMembership`、`setCategoryRagMembership` | `Reader.tsx`（原地修补 5 份缓存 + 标脏）、`useQaSessions`、`KnowledgeGraphWorkspace`、`useSavedLibraryViews` |
| `LIBRARY_PAPERS_DELETED_EVENT` / `LIBRARY_PAPER_DELETED_EVENT` | `{ paperIds: string[]; workspaceIds: string[] }` | `deleteLibraryPaper`、`batchDeleteLibraryPapers`、`mergeDuplicatePapers` | `Reader.tsx`（清缓存 + 关阅读标签页）、`paperHistory.ts`、`useQaSessions`、`KnowledgeGraphWorkspace`、`useSavedLibraryViews` |
| `LIBRARY_CATEGORIES_UPDATED_EVENT` | `{ action?: string; categoryId?: string }` | `useCategoryActions`（增/改/删/默认知识库/移动/指派） | `Reader.tsx`（标脏刷新 `libraryCategories`）、`KnowledgeGraphWorkspace`、`useSavedLibraryViews` |
| `NATIVE_PAPER_UPDATED_EVENT` | `{ paper }` 或 `{ paperId }` | 元数据弹窗、批量补全、批量/单篇分类、查重合并、引用导入等 | `subscribeNativePaperSnapshots`（无 `paper` 时按 `paperId` 实时反查 SQLite，同步修补 `ragLibraryItems` 与标签页标题） |

- **无副作用派发约束**：所有派发器均内置 `typeof window !== 'undefined' && typeof window.dispatchEvent === 'function'` 守卫，且 `library.ts` / `libraryResearch.ts` 不反向导入 `paperHistory.ts`，避免 Node 单测环境与模块初始化副作用。

### 4.2 权威数据源优先原则（SQLite / `sourceBarrier` 单一事实源）

1. **前端 RAG 索引入口**：显式单篇建索（`handleIndexPaperRag`）与显式 `paperIds` 批量预览/建索（`resolveBatchEntries`）统一走 `resolveFreshIndexableEntry` / `resolveFreshBatchEntries` 先查 SQLite，再回退内存缓存。
2. **后端 QA 检索工具箱**：凡接入实时 SQLite 的运行态，一律以 SQLite 与 `sourceBarrier` 推导 `ragEnabled`、`sourcePaused`、`primaryAttachmentId` 与 `sourceStatus`，禁止渲染层传入快照覆盖库内真值。
3. **MCP 检索投影**：`search_papers` 复用 `rag_pdf_sources` 修订版本与 `paper_pdf_sources` 健康态判定，与 `list_rag_index_statuses` 及 `sourceBarrier` 保持零偏差。

### 4.3 后端缓存失效统一矩阵

| 后端缓存 | 原 TTL | 统一失效入口 | 触发命令 / 事件作用域 |
| :--- | :---: | :--- | :--- |
| `ragStatusCache` | 2,000 ms | `context.invalidateRagStatusCache()` | `RAG_STATUS_INVALIDATING_COMMANDS`（成员资格、建索/清索/提交、附件变更、删文、合并、导入、`storage_reclaim`）+ `handleExternalWrite`（`library`/`rag`/`settings`） |
| `graphSnapshotCache` | 15,000 ms | `graphSnapshotCache.invalidate()` | `GRAPH_INVALIDATING_COMMANDS`（补齐 `storage_reclaim`）+ 外部写事件 |
| `defaultAttachmentAvailabilityCache` | 1,500–5,000 ms | `invalidateAttachmentAvailability()` | 附件增删换 + RetainPDF `persistTranslationWithFence` 落盘后 |

### 4.4 ADR-0006 乐观并发版本推进与跨切片接缝审验

- **版本单调递增**：`setPapersRagEnabled` 仅在目标 `rag_enabled` 实际变更时执行 `updated_at = MAX(updated_at + 1, ?)`，既保证 ADR-0006 跨进程并发写入（桌面端 ↔ MCP）能准确触发 `PAPER_CONFLICT`，又避免幂等重复调用无故扰动排序。
- **跨切片接缝审验（Seams A–E 全部通过）**：
  - **Seam A**：`mergeDuplicatePapers` 仅发 `{ paperId }` 事件，由 `subscribeNativePaperSnapshots` 自动反查最新 SQLite 而不增多余 IPC；
  - **Seam B**：`ragMembership.cjs` 回传 `updatedAt` → `library.ts` 透传 → `Reader.tsx` 以 `Math.max(existing.updatedAt, update.updatedAt)` 合并；
  - **Seam C**：MCP `clear_paper_rag_indexes({ sourceType })` 经 `ragStore` 精准穿透至 `indexing.removeDocumentIndex` 并具备完整 JSDoc 类型契约；
  - **Seam D**：`Reader.tsx` 与 `useTabsStore` 在 `native-library:<id>` 与裸 ID 归一化上双向一致；
  - **Seam E**：严格遵守 `AGENTS.md` 安全红线（零 `INSERT OR REPLACE` 写 `papers`、零访问真实 `%APPDATA%\PaperQuay`、零临时目录残留）。

---

## 五、变更文件清单与测试覆盖

### 5.1 修改文件清单（共 39 个既有文件 + 4 个新增回归测试文件）

#### 后端核心（12 个修改文件）
- [electron/backend.cjs](file:///c:/dev/PaperQuay/electron/backend.cjs)：在命令调用包装器与外部写桥接统一触发 `invalidateRagStatusCache()`。
- [electron/backend/graphSnapshotCache.cjs](file:///c:/dev/PaperQuay/electron/backend/graphSnapshotCache.cjs)：将 `storage_reclaim` 加入图谱与 RAG 状态失效命令表。
- [electron/backend/libraryAttachments.cjs](file:///c:/dev/PaperQuay/electron/backend/libraryAttachments.cjs)：`library_remove_attachment` 改走 `applyPaperChange` 并重读最新 `paper`。
- [electron/backend/libraryCommands.cjs](file:///c:/dev/PaperQuay/electron/backend/libraryCommands.cjs)：暴露 `ragStatusCache` 与 `invalidateRagStatusCache()` 并收口失效路径（控制在 791 行 `<= 800`）。
- [electron/backend/libraryDatabaseStore.cjs](file:///c:/dev/PaperQuay/electron/backend/libraryDatabaseStore.cjs)：`setPapersRagEnabled` 实际变更时推进 `updated_at`。
- [electron/backend/libraryMergeAndMissingRefs.cjs](file:///c:/dev/PaperQuay/electron/backend/libraryMergeAndMissingRefs.cjs)：查重合并清理重复文献 RAG 索引、入队迁移笔记索引并失效缓存。
- [electron/backend/libraryRagStatusFilter.cjs](file:///c:/dev/PaperQuay/electron/backend/libraryRagStatusFilter.cjs)：归一化 `native-library:` 键并过滤 `note` 源。
- [electron/backend/qaRetrievalToolbox.cjs](file:///c:/dev/PaperQuay/electron/backend/qaRetrievalToolbox.cjs)：有实时 SQLite 时禁用陈旧渲染快照覆盖权威状态。
- [electron/backend/rag/indexPipeline.cjs](file:///c:/dev/PaperQuay/electron/backend/rag/indexPipeline.cjs)：将 `enableBeforeIndex` 写入延迟至全部预检与租约成功后。
- [electron/backend/rag/indexing.cjs](file:///c:/dev/PaperQuay/electron/backend/rag/indexing.cjs)：`removeDocumentIndex` 按可选 `sourceType` 精准清理并补齐 JSDoc 契约。
- [electron/backend/ragMembership.cjs](file:///c:/dev/PaperQuay/electron/backend/ragMembership.cjs)：回传 `updatedAt` 支持前端与并发同步。
- [electron/backend/retainPdfIntegration.cjs](file:///c:/dev/PaperQuay/electron/backend/retainPdfIntegration.cjs)：译版/双语 PDF 持久化后调用 `invalidateAttachmentAvailability()`。

#### MCP 领域层（3 个修改文件）
- [electron/mcp/domains/papersSearch.cjs](file:///c:/dev/PaperQuay/electron/mcp/domains/papersSearch.cjs)：`search_papers` 接入 `paper_pdf_sources` 与 `rag_pdf_sources` 修订一致性判定。
- [electron/mcp/domains/papersBatchWrite.cjs](file:///c:/dev/PaperQuay/electron/mcp/domains/papersBatchWrite.cjs)：抽取并接入 `discardStagedRebuildsForExcludedPapers`。
- [electron/mcp/domains/papersWrite.cjs](file:///c:/dev/PaperQuay/electron/mcp/domains/papersWrite.cjs)：`update_paper({ ragEnabled: false })` 联动清理暂存重建。

#### 前端 Reader 与标签页（6 个修改文件）
- [src/features/reader/Reader.tsx](file:///c:/dev/PaperQuay/src/features/reader/Reader.tsx)：接入成员资格与删文事件同步 5 份缓存、同步修补 `ragLibraryItems`、刷新 `notePaperCandidates`/`libraryCategories`、联动标签页标题与关闭。
- [src/features/reader/useReaderRagIndexActions.ts](file:///c:/dev/PaperQuay/src/features/reader/useReaderRagIndexActions.ts)：抽取 `resolveFreshIndexableEntry` 与 `resolveFreshBatchEntries` 优先读取 SQLite 权威源。
- [src/features/reader/readerPdfPathSync.ts](file:///c:/dev/PaperQuay/src/features/reader/readerPdfPathSync.ts)：热同步合入 `title`/`creators`/`year`/`ragEnabled`/`sourcePaused`。
- [src/features/reader/readerQaScope.ts](file:///c:/dev/PaperQuay/src/features/reader/readerQaScope.ts)：扩展 `loadScopedRagDocuments` 缓存键维度。
- [src/features/reader/hooks/useQaSessions.ts](file:///c:/dev/PaperQuay/src/features/reader/hooks/useQaSessions.ts)：监听变更事件清空 `qaScopeDocumentsRef`（控制在 790 行 `<= 800`）。
- [src/stores/useTabsStore.ts](file:///c:/dev/PaperQuay/src/stores/useTabsStore.ts)：新增 `updateReaderTabTitle` 与 `closeReaderTabsByDocumentIds`。

#### 前端文献库、图谱、笔记与服务层（14 个修改文件）
- [src/features/literature/libraryEvents.ts](file:///c:/dev/PaperQuay/src/features/literature/libraryEvents.ts)：新增成员资格、删除、分类更新事件与安全派发守卫。
- [src/services/library.ts](file:///c:/dev/PaperQuay/src/services/library.ts)：切换成员资格与删文路径统一派发同步事件。
- [src/services/libraryResearch.ts](file:///c:/dev/PaperQuay/src/services/libraryResearch.ts)：`mergeDuplicatePapers` 派发删文、RAG 状态与主文献更新事件。
- [src/services/storageGovernance.ts](file:///c:/dev/PaperQuay/src/services/storageGovernance.ts)：非试运行 RAG 回收后派发 `RAG_INDEX_STATUS_UPDATED_EVENT`。
- [src/features/literature/components/LiteraturePaperDetails.tsx](file:///c:/dev/PaperQuay/src/features/literature/components/LiteraturePaperDetails.tsx)：选中切换与删除过渡帧内（`selectedPaper?.id !== paper.id`）保持 `PaperAttachments` 禁用，阻止瞬态陈旧请求。
- [src/features/literature/components/PaperAttachments.tsx](file:///c:/dev/PaperQuay/src/features/literature/components/PaperAttachments.tsx)：订阅 `LIBRARY_PAPERS_DELETED_EVENT` 阻断已删文献摘要请求，并按 `(paper.id, paper.updatedAt, summaryVersion)` 去重查询。
- [src/features/literature/hooks/useMetadataJobs.ts](file:///c:/dev/PaperQuay/src/features/literature/hooks/useMetadataJobs.ts)：元数据弹窗与批量补全补发 `emitNativePaperUpdated`。
- [src/features/literature/hooks/useBatchOperations.ts](file:///c:/dev/PaperQuay/src/features/literature/hooks/useBatchOperations.ts)：批量移动分类补发 `emitNativePaperUpdated`。
- [src/features/literature/hooks/useCategoryActions.ts](file:///c:/dev/PaperQuay/src/features/literature/hooks/useCategoryActions.ts)：指派分类与分类增删改补发对应事件。
- [src/features/literature/components/CitationImportModal.tsx](file:///c:/dev/PaperQuay/src/features/literature/components/CitationImportModal.tsx)：引用导入补发文献更新与导入事件。
- [src/features/literature/hooks/useSavedLibraryViews.ts](file:///c:/dev/PaperQuay/src/features/literature/hooks/useSavedLibraryViews.ts)：引入防抖 `mutationVersion` 驱动智能视图计数刷新。
- [src/features/literature/hooks/useLibraryCatalog.ts](file:///c:/dev/PaperQuay/src/features/literature/hooks/useLibraryCatalog.ts)：修正 `acceptFullQuery` 合并顺序。
- [src/features/graph/KnowledgeGraphWorkspace.tsx](file:///c:/dev/PaperQuay/src/features/graph/KnowledgeGraphWorkspace.tsx)：补全隐藏态脏刷新事件监听。
- [src/features/notes/useExternalNoteSyncBridge.ts](file:///c:/dev/PaperQuay/src/features/notes/useExternalNoteSyncBridge.ts)：`pageKind` 纳入过滤判定防止误判外部删文。

#### 测试更新（4 个既有测试更新 + 4 个新增回归测试）
- **既有测试更新（4 个）**：
  - [tests/batch4GraphUi.test.ts](file:///c:/dev/PaperQuay/tests/batch4GraphUi.test.ts)：补充 `libraryEvents` 虚拟 Mock 导出。
  - [tests/graphPreferencePersistence.test.ts](file:///c:/dev/PaperQuay/tests/graphPreferencePersistence.test.ts)：补充 esbuild 夹具中 4 个新增事件常量导出。
  - [tests/pdfAttachmentDialog.test.ts](file:///c:/dev/PaperQuay/tests/pdfAttachmentDialog.test.ts)：新增 `LiteraturePaperDetails` + `PaperAttachments` 删除过渡竞态、删除事件阻断与 `disabled` 翻转去重回归测试。
  - [tests/readerWorkspaceItems.test.ts](file:///c:/dev/PaperQuay/tests/readerWorkspaceItems.test.ts)：更新按需加载守卫断言以匹配 `notePaperCandidatesDirtyRef`。
- **新增回归测试（4 个 `.test.ts`，共 24 条用例）**：
  - [tests/ragMembershipReaderSync.test.ts](file:///c:/dev/PaperQuay/tests/ragMembershipReaderSync.test.ts)：覆盖 FE-H1（单篇/批量实时权威源解析）、FE-H2（双分支热同步）、FE-H4（QA 缓存键与事件失效）及 Reader 同步契约。
  - [tests/librarySyncEvents.test.ts](file:///c:/dev/PaperQuay/tests/librarySyncEvents.test.ts)：覆盖 FE-H5、FE-M1~M4、FE-L1~L3 及全部新增前端事件总线与 `useTabsStore` 行为。
  - [tests/backendStateSyncAudit.test.ts](file:///c:/dev/PaperQuay/tests/backendStateSyncAudit.test.ts)：覆盖 BE-H1~H4、BE-M1/M2/M4/M5、BE-L1/L2 全量后端与 SQLite 回归验证。
  - [tests/mcpRagStateSync.test.ts](file:///c:/dev/PaperQuay/tests/mcpRagStateSync.test.ts)：覆盖 BE-M3（`search_papers` 暂停/歧义/多原文/移出/删主原文/修订滞后）与 BE-L3（MCP 各写路径暂存重建清理）。

### 5.2 Pass 1 校验发现的 4 类门禁问题与闭环修复

在全量合流的首轮门禁验证（#18）中，自动化检查拦截了 4 类合规与类型问题，均已立即修复并回归复验通过（#19~#22）：

| 类别 | Pass 1 拦截详情 | 闭环修复动作 |
| :---: | :--- | :--- |
| **1. `checkJs` 类型门禁** | `tsconfig.checkjs.json` 在 `electron/backend/rag/indexing.cjs` 与 `sourceBarrier.cjs` 报告 `TS2339`/`TS2353`（`removeDocumentIndex` 参数对象缺少 `documentKey` 与可选 `sourceType` 类型声明）。 | 为 `removeDocumentIndex` 补齐 `@param {any} db` 与 `@param {{ documentKey?: string; sourceType?: string \| null }} [request]` JSDoc 注释。 |
| **2. 单文件 800 行结构门禁** | `tests/backendModuleStructure.test.mjs` 拦截 `libraryCommands.cjs` 达 806 行；`tests/batch6BackendSplitF1.test.ts` 与 `tests/documentReaderHooks.test.ts` 拦截 `useQaSessions.ts` 达 813 行。 | 精简 `libraryCommands.cjs` 缓存初始化与导入失效逻辑至 **791 行**；收紧 `useQaSessions.ts` 事件监听与返回块至 **790 行**。 |
| **3. 测试发现范围门禁** | `npm test` 仅匹配 `tests/*.test.ts` 与 `tests/*.test.mjs`，最初新建的 `backendStateSyncAudit.test.cjs` 与 `mcpRagStateSync.test.cjs` 会被 CI 跳过。 | 将两个测试文件统一迁移为 `.test.ts` 并删除原 `.cjs` 文件，确保纳入 `tsconfig.tests.json` 与 `npm test` 全量执行。 |
| **4. 测试夹具与源码断言漂移** | `tests/librarySyncEvents.test.ts` 存在 `LiteraturePaper`/`NotePageKind` 夹具类型不匹配；`tests/graphPreferencePersistence.test.ts` 虚拟 Mock 缺 4 个新事件导出；`tests/readerWorkspaceItems.test.ts` 源码断言仍匹配旧 `notePaperCandidatesRequestedRef`。 | 修正夹具字段与合法 `NotePageKind`（`'concept'`）、补齐虚拟 Mock 导出，并更新源码断言验证新的 `notePaperCandidatesDirtyRef` 守卫。 |

---

## 六、全量验证结果与实机验收清单

### 6.1 最终自动化验证结果（8/8 全部通过，含 FE-L4 落地后全量复验）

| 序号 | 验证命令 | 退出码 | 实测结果摘要 |
| :---: | :--- | :---: | :--- |
| 1 | `git diff --check` | `0` | 零尾随空格与冲突标记 |
| 2 | `npm run lint`（`eslint . --max-warnings 0`） | `0` | 0 errors，0 warnings |
| 3 | `npm run typecheck`（全部 7 个 `tsconfig*.json` 工程） | `0` | 零类型诊断错误 |
| 4 | `npm run build`（`bundle-preload.cjs` + `typecheck` + `vite build`） | `0` | 预加载打包、类型检查与 Vite 构建全部通过（FE-L4 合入后已重构建复验） |
| 5 | `npm run mcp:bundle` | `0` | 成功产出 `packaging/mcp/server.cjs` 与 `packaging/mcp/cli.cjs` |
| 6 | `node scripts/mcp-doctor.cjs --ci` | `0` | `10 pass, 0 warn, 0 fail`（105 工具，bundle hash `c190fb99e585`） |
| 7 | `npm test` | `0` | **3251 pass，0 fail，14 skipped（共 3265 用例）**（含 4 个新增 `.test.ts` 与 FE-L4 回归用例） |
| 8 | `node --test tests/backendStateSyncAudit.test.ts tests/mcpRagStateSync.test.ts tests/librarySyncEvents.test.ts tests/ragMembershipReaderSync.test.ts` | `0` | **24/24 pass，0 fail** |

### 6.2 桌面端实机手工验收步骤

> **数据隔离提醒**：手工验收务必通过 `--user-data-dir=<空临时目录>` 启动隔离实例（例如 `.tmp-work/smoke-rag-sync`），严禁直接操作生产目录 `%APPDATA%\PaperQuay`；验收完毕后清理该临时目录。

1. **主 Bug 核心回归（单篇 + 批量）**
   - 导入一篇测试 PDF，先点开阅读一次（使其进入 `nativeLibraryItems`），再打开并关闭一次「设置」弹窗（使其进入 `ragLibraryItems`）。
   - 返回文献库，将这篇文献**移出本地知识库**，确认状态变为已移出。
   - 再将该文献重新**加入本地知识库**，**不要打开阅读页**，立即点击单篇「建立/重建 RAG 索引」：预期直接启动并完成建索，不再提示「已移出本地知识库」。
   - 重复移出 → 重新加入后，立即在多选批量栏点击「批量建立 RAG 索引」预览：预期该文献计入待建索目标而非 `excluded` 跳过项。
2. **已开阅读页热同步与 QA 作用域验收**
   - 保持文献 A 在阅读标签页打开，切回文献库修改文献 A 的标题并切换一次知识库状态（移出 → 重新加入），切回阅读标签页：预期标签页标题立即更新，侧栏针对当前文献发起问答不报范围拒绝。
   - 在文献库新导入一篇 PDF 后，直接切到阅读侧栏 QA 范围选择器：预期新文献立即可见且可被选中。
3. **筛选、智能视图、查重合并与图谱联动验收**
   - 在文献库按「已建索 / 未建索」筛选，切换某文献知识库成员资格后 1 秒内刷新列表：预期筛选结果立即准确反映最新状态（无 2 秒滞后）。
   - 在设置页执行非试运行存储回收（清理旧 `pdf-text` 索引）后，切回详情页 `PaperRagPanel` 与知识图谱：预期已回收源立即消失、图谱切回自动刷新。
   - 选中已打开阅读标签页的文献执行删除：预期对应阅读标签页自动关闭且侧栏候选列表不再残留该文献。

### 6.3 桌面端实机验收实测记录（2026-12-30 隔离环境）

#### 测试环境与数据隔离说明
- **运行形态**：基于构建产物 `dist/` + `electron/main.cjs` 启动真实 Electron 桌面应用，连接真实 SQLite 数据库（`paperquay-library.sqlite` 与 `paperquay-rag.sqlite`）及本地 `127.0.0.1` OpenAI 兼容 stub Embedding 服务（4 场景共接收 4 次 Embedding 请求、向量化 14 段文本）。
- **隔离与卫生**：主验收使用 `--user-data-dir=.tmp-work/smoke-rag-sync`，删除竞态专项复测使用 `--user-data-dir=.tmp-work/smoke-delete-race`，全程**零接触**生产数据目录 `%APPDATA%\PaperQuay`；验收结束后均已正常退出 Electron 并彻底清理上述临时目录（`Test-Path` 均为 `False`，工作区无残留文件）。
- **截图留档说明**：实机验收截图保存在本地隔离评审会话目录中，为保证仓库文档跨机可移植性，本文档不嵌入本机绝对路径图片链接。

#### 主验收结果（4/4 场景全部通过）

| 验收场景 | 结果 | 实测 UI 状态、Toast、SQLite 与耗时证据 |
| :--- | :---: | :--- |
| **1. 单篇移出 → 重新加入 → 立即建索（不重开阅读页）** | **PASS** | 先打开并关闭文献 A、B 阅读标签页（写入 `nativeLibraryItems`）并开关一次设置弹窗（写入 `ragLibraryItems`）。移出文献 A → 角标 `已暂停检索`、SQLite `rag_enabled = 0`；重新加入 A → 角标 `未索引`、SQLite `rag_enabled = 1`。未重开阅读页立即点击 `建立索引`：**172 ms** 完成，角标变为 `已索引`，弹出 `《Alpha Aerodynamics Control》索引完成。`，**0** 条移出拦截或错误提示；`paperquay-rag.sqlite` 落库 `mineru-markdown` `ready`（1 chunk）+ `pdf-text` `ready`（6 chunks）= **7 chunks**。 |
| **2. 批量移出 → 重新加入 → 立即批量预览与建索（不重开阅读页）** | **PASS** | 多选文献 A+B（`已选 2 篇`）→ 批量移出（`rag_enabled = 0`，均显示 `已暂停检索`）→ 批量重新加入（`rag_enabled = 1`）。未重开任一文献立即触发 `本地知识库：重建全部`：预览弹窗显示 `将处理 2 篇文献并调用 Embedding 服务。跳过：未解析 0、已排除 0、已就绪 0、待索引 0、其他 0。` 执行批量建索 **1465 ms** 完成，双文献角标均为 `已索引`，**0** 条移出拦截或错误提示；文献 B 在 `paperquay-rag.sqlite` 落库 `mineru-markdown` `ready`（1 chunk）+ `pdf-text` `ready`（6 chunks）= **7 chunks**。 |
| **3. 已开阅读页热同步与 QA 作用域实时可见** | **PASS** | 保持文献 A 在阅读标签页打开，于文献库将标题修改为 `Alpha Aerodynamics Control Revised` 并执行移出 → 重新加入：阅读标签页标题与顶部标题栏立即热同步为 `Alpha Aerodynamics Control Revised`（FE-L2），无移出拦截横幅（FE-H2）。通过真实 UI 导入弹窗导入文献 C（`Gamma Wing Flutter Analysis`）后，无需重启即可在阅读侧栏 QA `选定文献` 范围选择器中立即看到文献 C（`共 3 篇`，FE-H3）。 |
| **4. RAG 状态筛选即时一致性与删文自动关阅读标签** | **PASS** | 文献库按 `RAG 已索引` 筛选（`显示 2 / 3`，文献 A、B）。移出文献 B 后于 **38 ms** 内（`< 1000 ms`）从筛选列表移除（BE-H3）。保持文献 A 阅读标签页打开（`["我的文库", "Alpha Aerodynamics Control Revised"]`），于文献库 UI 删除文献 A：文献库列表与 SQLite 同步删除，且对应阅读标签页自动关闭（回退至 `["我的文库"]`，FE-M1 / FE-L2）。 |

#### 删除瞬态 `PAPER_NOT_FOUND` 竞态发现与专项实机复测（FE-L4 闭环）

- **首轮日志审计发现**：首轮 4/4 场景中渲染进程 `console.error = 0`、未捕获异常 `= 0`，但 Electron 主进程 `stderr` 在场景 4 删除文献 A 瞬间记录到 1 条非阻塞警告：`Error occurred in handler for 'paperquay:invoke': Error: PAPER_NOT_FOUND`（触发点 `library_attachment_tool_summary` / `electron/backend/pdfLocators.cjs:739`）。
- **专项复测过程与结论（`.tmp-work/smoke-delete-race`）**：落地 FE-L4 修复并重构建后，于隔离目录导入 2 篇测试 PDF，连续执行两次真实删除流程：
  1. 保持文献 A 在阅读标签页打开，经文献库 UI 删除文献 A（选中态过渡 `A -> B`，SQLite 剩余 `1` 篇，阅读标签页自动关闭）；
  2. 保持文献 B 在阅读标签页打开，经文献库 UI 删除文献 B（选中态过渡 `B -> null`，SQLite 剩余 `0` 篇，阅读标签页自动关闭）。
- **最终错误计数**：Electron 主进程 `stderr`：**0 条 `PAPER_NOT_FOUND`、0 条 `paperquay:invoke` 错误**；渲染进程 `console.error`：**0 条**；渲染进程未捕获异常：**0 条**。
