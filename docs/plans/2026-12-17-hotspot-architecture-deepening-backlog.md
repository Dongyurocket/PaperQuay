# PaperQuay 热点架构深化候选清单（按需立项 Backlog）

**Version 1.0.0**

- 日期：2026-12-17（Asia/Shanghai）
- 体检基线：`0e8f241`（`v0.6.15`）体检，归档同步至 `8720d85`（`v0.6.16`）
- 来源：`docs/plans/2026-12-17-engineering-rigor-and-verification-elevation-plan.md` Batch 2 热点架构巡检（已固化原临时 HTML 报告全部核心证据，不再依赖 `%TEMP%` 临时文件）
- 状态：⏸️ 暂缓立项 · 按需触发（仅当后续功能/修复触及对应热点或安排专项重构档期时，从中挑 1–2 项进入 `grilling` 对齐并派生独立实施计划）

---

## 1. 触发原则与硬约束（YAGNI）

1. **按需触发，不为拆而拆**：仅当后续需求或 Bug 修复即将触及某候选文件簇，或单独安排架构治理窗口时，挑 **1 个**（最多 2 个无交叉项）立项。
2. **先读单一事实源**：任何深化立项前必须先读 [GLOSSARY.md](../../GLOSSARY.md) 与 [docs/adr/](../adr/)（ADR-0001 ~ ADR-0006），严禁在未显式重开 ADR 的前提下破坏已定不可逆决策。
3. **统一设计词汇与测试纪律**：全程使用 `codebase-design` 词汇（`module` / `interface` / `implementation` / `depth` / `seam` / `adapter` / `leverage` / `locality`）与 **删除测试**；新测试直接覆盖深化后的单一 `interface`（replace, don't layer），同步清理穿透内部的旧浅测试。
4. **先 `grilling` 拍板再动代码**：选定候选后，先用 `grilling` 分轮扫清决策树并落盘独立 `docs/plans/YYYY-MM-DD-<topic>-plan.md`，确认后再实施。

---

## 2. 候选总览与推荐优先级

| # | 深化候选 | 推荐强度 | 依赖分类 | 涉及核心热点（基线行数 / 近期改动频次） | 核心收益 |
| :---: | :--- | :---: | :---: | :--- | :--- |
| **1** | **MCP 工具描述与 `Deny-Parallel Write Guard` 执行缝**（Top 推荐） | `Strong` | `local-substitutable` | `electron/mcp/mcpTools.cjs`（2,242L / 13×）、`knowledgeMcpService.cjs`（366L / 15×）、7 个 `domains/*.cjs` | 删 56+46 浅转发、收口 13/25 处手工写护栏、统一 28 个测试到协议 `interface` |
| **2** | **声明式 IPC 命令平面**（Top 推荐） | `Strong` | `in-process` | `electron/ipcAllowlist.cjs`（197 cmds / 14×）、`ipcCommandRegistry.cjs`（1,483L）、`backend.cjs`（391L / 32×）、`graphSnapshotCache.cjs`、`ragMembership.cjs` | 5 张手工字符串表与 2 轮 monkey-patch 合一、终结 114 命令静默跳过校验与 3 套图谱失效分裂 |
| **3** | **单一设置窗口 Section Seam 收口** | `Strong` | `local-substitutable` + `ports & adapters` | `src/features/reader/readerPreferencesContent.tsx`（2,776L / 7×）、`ReaderPreferencesWindow.tsx`、`readerPreferencesTypes.ts`（70 props）、`Reader.tsx` | 窗口 `interface` 从 70 props 缩至 `<10`、统一 10 个分区到 `{ active, l }` + `appSettingsCache` |
| **4** | **Paper Document Lifecycle & Parse Session 深化** | `Strong` | `ports & adapters` | `src/features/reader/hooks/useReaderDocument.ts`（2,172L / 6×）、`readerTabContext.ts`（243 字段）、`DocumentReaderTab.tsx`（186 props）+ 12 浅 helper | 6 套并发状态机收口为无 React 的深 TS 模块、消除 103 字段假状态测试 |
| **5** | **Knowledge Graph Canvas Controller 深化** | `Strong` | `ports & adapters` | `src/features/graph/KnowledgeGraphWorkspace.tsx`（2,453L / 40 state / 27 ref / 20 effect）、`GraphSidebar.tsx`（105 props） | 布局退化守卫与过期视角重排支持 headless 直测、告别 105-prop 浅侧栏 |
| **6** | **Paper SQL 查询统一缝与收口裸 `*FromDb` 旁路** | `Worth exploring` | `local-substitutable` | `electron/backend/libraryStore.cjs`、`libraryQuery.cjs`、`libraryDatabaseStore.cjs`（57 方法 + 4 `*FromDb`）、`mcp/domains/papersSearch.cjs` | 桌面 JS / 桌面 SQL / MCP SQL 三套筛选引擎合一、消除筛选语义漂移 |
| **7** | **Block 视觉批修会话与 `localStorage` Seam 泄漏收口** | `Worth exploring` | `ports & adapters` | `src/features/blocks/BlockViewer.tsx`（2,475L / 7×）、`aiRepairBatchRunner.ts` | 3 个绕过 `appSettingsCache` 的 `localStorage` 键回正、收口 520 行批修编排 |

---

## 3. 详细候选卡片

### 候选 #1（Top 推荐）：Collapse the MCP tool registration and `Deny-Parallel Write Guard` seam

- **推荐强度**：`Strong` ｜ **依赖分类**：`local-substitutable`（临时 SQLite + 内存态，仅 `embedFn` / `isAppRunning` / Zotero 读走内部 adapter）
- **何时触发**：下次新增 2+ 个 MCP 工具，或修改 MCP 写护栏 / 错误信封 / 结构化响应协议时。
- **涉及文件与证据**：
  - `electron/mcp/mcpTools.cjs`（2,242L，近 40 次提交改 13×）：`TOOL_ANNOTATIONS`（L67–116）、`RAW_TOOLS`（1,408L 孤立 Schema 数组）、`createToolHandlers`（46 条单行转发 lambda，每次 `handleToolCall` 重建）。
  - `electron/mcp/knowledgeMcpService.cjs`（366L，近 40 次提交改 15×，后端最高 churn）：L235–356 含 **56 个单行浅转发方法**。
  - `electron/mcp/domains/{papersWrite,papersBatchWrite,notes,graphRelations,pdfNaming,translatedPdfs,zotero}.cjs`：18 个写工具手工重复调用 `.assertWritable(` **13 次**、`.markExternalWrite(` **25 次**并各自拼接 `guard.warning`。
  - **测试面失真**：28 个测试（609 处直接调用）绕过 `handleToolCall` 直调 `service.xxx()`；`mcpContract.test.ts` 被迫用 `Proxy` 假对象测协议壳。
- **目标深化形态**：
  - 将工具 `{ name, description, inputSchema, annotations, writePolicy, execute(runtime, args, guard) }` 收敛为领域侧自描述 descriptor（配对 `domains/*Tools.cjs`），由单一深模块 `mcpToolDispatcher` 在执行 `seam` 上自动串联 `validateArgs → defaults → Read-Only Lockdown / Pending Restore Lock / Deny-Parallel Write Guard → execute → warning envelope + markExternalWrite`。
  - `McpRuntimeContext` 仅保留共享 DB / Store / Lock / Embed / Zotero 适配器；删除 56+46 条浅转发；所有测试统一跨 `executeTool` / `handleMessage` `interface` 验证。
- **约束与红线**：
  - 强化 **ADR-0004**（纯 Node / `ELECTRON_RUN_AS_NODE=1`）与 **ADR-0006**（将 `Deny-Parallel Write Guard` 变为结构不变量，保留处理器内 `Checked Concurrent Write` 乐观锁核对）。
  - 遵守 `tests/batch6BackendSplitF1.test.ts` 的单文件 `<= 800 行` 门禁（`rag.cjs` 793L、`papersWrite.cjs` 744L 等接近上限，需用配对 descriptor 文件或同步维护门禁）；保持 `electron/mcpBundleManifest.cjs` 可读取 `TOOLS.length`。

---

### 候选 #2（Top 推荐）：Unify the declarative IPC command plane

- **推荐强度**：`Strong` ｜ **依赖分类**：`in-process`（命令调度、校验、锁与失效编排纯内存；集成测试用 `local-substitutable` 临时 SQLite）
- **何时触发**：下次新增批量 IPC 命令、调整图谱缓存失效策略，或计划将剩余 114 个无 Schema IPC 命令逐步补齐校验时。
- **涉及文件与证据**：
  - `electron/ipcAllowlist.cjs`（197 命令，改 14×）与 `electron/ipcCommandRegistry.cjs`（1,483L，仅 83/197 有 Schema，114 个已放行命令在 `validateIpcArgs` 静默跳过校验，其中含 43+ 写/变更命令）。
  - `electron/backend.cjs`（391L，改 32×）：展开 16 个命令工厂 + 4 个零散命令后，再做 **2 轮字符串名 monkey-patch**（`guardRagIndexCommands` 9 项 + `wrapGraphInvalidatingCommands` 48 项）。
  - **策略分裂**：`notes_*` 同时被 `GRAPH_INVALIDATING_COMMANDS` 与 `noteStore.setMutationListener` 双重失效，而 `knowledge_graph_*_relation` 又走第 3 套手工 `snapshotCache.invalidate()`。
- **目标深化形态**：
  ```mermaid
  flowchart TD
    MAN["ipcCommandManifest<br/>纯元数据 · 零 backend 依赖"] --> PRE["preload & main allowlist（派生）"]
    MAN --> PLANE["Deep module: createCommandPlane<br/>allowlist · validateArgs · ragPaperLock<br/>handler · invalidateGraph · validateResult"]
    H["Domain command handlers"] --> PLANE
  ```
- **约束与红线**：
  - 强化 **ADR-0003**（所有 `Staged Rebuild` / 索引写命令强制声明 per-Paper 锁与排除护栏）。
  - `ipcCommandManifest` 必须保持零 `electron/backend/*` 依赖以满足 `preload.bundle.cjs` 渲染沙箱隔离；保留 `createLibraryCommands` 48 键导出以兼容 `tests/backendModuleStructure.test.mjs`。

---

### 候选 #3：Consolidate the single Settings Window section seam

- **推荐强度**：`Strong` ｜ **依赖分类**：`local-substitutable`（`appSettingsCache`）+ `ports & adapters`（目录授权/Vault/MinerU 清理/批量任务控制）
- **何时触发**：下次在设置窗口新增 2+ 个配置项或改动 `readerPreferencesContent.tsx` 多个分区时。
- **涉及文件与证据**：
  - `src/features/reader/readerPreferencesTypes.ts:32-103`（70 props）、`Reader.tsx:1471-1542`（汇总 5 个 hook 传入 70 props）、`ReaderPreferencesWindow.tsx`（65 props 原样 `{...contentProps}` 透传）、`readerPreferencesContent.tsx`（2,776L，近 35 次提交改 7×）。
  - 4 个较新分区（`BackupTransferSection`、`McpSettingsSection`、`UpdateSettingsSection`、`PdfNamingSettingsSection`）已验证仅需 `{ active, l }` 2 props 自治，但其余 6 个分区仍内联并混杂 6 处直接宿主 IPC 调用；授权测试 `tests/readerPreferencesAuthorization.test.ts` 被迫构造 65 字段假 props + 4 个全局钩子。
- **目标深化形态**：
  - 将剩余 6 个分区迁到 `{ active, l }` + `appSettingsCache` 统一写入 `seam`，抽离共享 `PathAuthorization` 模块，窗口顶层 `interface` 从 70 props 缩至 `<10`（仅留 `open`/`onClose`/`preferredSection` 与活跃批量任务句柄）。
- **约束与红线**：
  - 严格遵守 `tests/appSettingsModuleStructure.test.mjs`：保持单一 `ReaderPreferencesWindow`（禁止重建 `AppSettingsWindow.tsx` / `useAppSettingsStore.ts`）；保留 4 个既有 section/primitives 导入；所有设置写入必须经 `patchAppSettingsAndSync` / `patchZoteroLocalDataDirAndSync`。
  - 遵守 **ADR-0003** 与 **ADR-0005**。

---

### 候选 #4：Deepen the Paper Document Lifecycle & Parse Session module

- **推荐强度**：`Strong` ｜ **依赖分类**：`ports & adapters`（storage / parse / PDF.js repair / history 通过可注入 `DocumentHostPorts` 解耦）
- **何时触发**：下次排查阅读器切页/切 PDF Variant 竞态、改动 MinerU 解析降级链或扩展 PDF 路径热同步时。
- **涉及文件与证据**：
  - `src/features/reader/hooks/readerTabContext.ts`（`ReaderTabState` 摊平 **243 字段**）、`useReaderDocument.ts`（2,172L，解构 96 入 / 返回 81 出，混编 6 套并发异步状态机）、`DocumentReaderTab.tsx`（透传 186 props）、周边 12 个 10–395L 浅纯函数微模块。
  - `tests/readerDocumentAndQaStoreRace.test.ts` 为测一个竞态被迫现场 esbuild 打包并手拼 103 字段假 `state`。
- **目标深化形态**：
  - 将文档打开代次、三级缓存降级、PDF.js U+FFFD sidecar 修复、云端解析回滚、Parse Edit Overlay 重同步与改名热同步合并为一个无 React 依赖的深 `PaperDocumentSession` 模块（小 `interface`：`openPaper` / `switchPdfVariant` / `runParse` / `applyPathHotSync` / `getSnapshot` / `subscribe` / `dispose`），`useReaderDocument` 退化为基于 `useSyncExternalStore` 的薄 React adapter。
- **约束与红线**：
  - 保留 **ADR-0005** 改名热同步语义；遵守 `tests/documentReaderHooks.test.ts`（保留 `export function useReaderDocument`、`ReaderDocumentApi` 与零 `useState<`，或协同调整结构测试）。

---

### 候选 #5：Deepen the Knowledge Graph Canvas Controller

- **推荐强度**：`Strong` ｜ **依赖分类**：`ports & adapters`（`Cytoscape` 实例与 `graphLayoutRunner` Worker 作为可替换 adapter）
- **何时触发**：下次修改知识图谱视角切换、布局防退化、LOD 迟滞或自定义关系边交互时。
- **涉及文件与证据**：
  - `src/features/graph/KnowledgeGraphWorkspace.tsx`（2,453L，含 **40 `useState` / 27 `useRef` / 20 `useEffect`**）、`GraphSidebar.tsx`（1,294L，**105 props** 浅视图）、`GraphInspector`（23 props）。
  - 过期视角重排与 45° 退化保护逻辑零运行时单测（仅靠 `readFileSync` 正则扫描源码），导致同类回归曾反复漏测（`9087c03`、`fd5b1b6`）。
- **目标深化形态**：
  - 抽离独立深模块 `GraphCanvasController`（`mount` / `syncSnapshot` / `setHighlight` / `focusNode` / `rerunLayout` / `setWorkspaceActive` / `exportPng` / `dispose`）统一接管 Cytoscape 生命周期、增量放点、LOD/标签迟滞与 `ResizeObserver`，支持 headless Cytoscape 直测；过滤/视角/`Graph Relation` 状态收敛为结构化状态模块，大幅收窄 `GraphSidebar` `interface`。
- **约束与红线**：
  - 严格遵守 `tests/initialChunks.test.mjs`：`KnowledgeGraphWorkspace` 必须保持懒加载且主 chunk 禁止同步静态引入 `fcose`。

---

### 候选 #6（次级）：Unify the Paper SQL query seam and close raw `*FromDb` bypasses

- **推荐强度**：`Worth exploring` ｜ **依赖分类**：`local-substitutable`
- **何时触发**：下次为 `Paper` 新增筛选/排序字段（如新元数据属性或筛选条件）时。
- **核心问题与方向**：
  - `libraryStore.cjs`（JS 内存版 `paperMatches` + `sortPapers`，全库 `store.load()` 仅被遗留 `library_list_papers` 用一次）、`libraryQuery.cjs`（桌面 SQL 递归 CTE + 4 位年份校验）与 `mcp/domains/papersSearch.cjs`（MCP SQL 另起一套，JS 求分类子树且无年份 `GLOB` 校验）三重实现；同时 `libraryDatabaseStore.cjs` 暴露 57 个扁平方法及 4 个裸 `*FromDb` 旁路。
  - 删除冗余 JS 筛选路径，将 `libraryQuery` 深化为桌面与 MCP 共用的单一只读/读写 SQL 查询模块（严守 **ADR-0001** / **ADR-0003** / **ADR-0005**）。

---

### 候选 #7（次级）：Deepen Block visual repair session and close `localStorage` seam leak

- **推荐强度**：`Worth exploring` ｜ **依赖分类**：`ports & adapters`
- **何时触发**：下次迭代 `BlockViewer` AI 视觉修复或结构块编辑功能时。
- **核心问题与方向**：
  - `src/features/blocks/BlockViewer.tsx:153-175, 564-569, 686-700` 直接向 `window.localStorage` 读写 3 个 AI 视觉修复偏好键（绕过 `appSettingsCache`），并内联 520 行视觉批修编排与弹窗；`tests/blockSourceExtractor.test.ts` 被迫切片源码测试。
  - 抽深 `BlockVisualRepairSession` 并将 3 个偏好键迁入 `appSettings`。

---

## 4. 已审计且刻意保持不拆的深模块（防未来误拆）

| 模块 | 行数 | 架构定性 | 处置建议 |
| :--- | ---: | :--- | :--- |
| `electron/backend/backupImport.cjs` | 2,291 | 已是深模块（生产仅 `main.cjs` 与 `backupCommands.cjs` 2 个调用方） | **不拆**；仅在后续清理测试时逐步收回 8 个仅测试使用的泄漏导出，让测试经外部 `seam` 验证 |
| `src/features/reader/readerRag.ts` | 2,229 | 纯计算深模块（零 React/DOM/IPC/可变状态，小导出面） | **不拆**；机械拆分只会破坏 Chunk 构建与上下文装配的 `locality` |
| `src/features/blocks/blockViewerContent.tsx` | 1,750 | 单一记忆化 `BlockItem` 渲染 `seam` | **不拆**；继续将公式/Markdown/表格/切片渲染隐藏在单一接口之后 |

---

## 5. 按需立项可复制 Prompt 模板

下次抽时间准备做上述某一个候选（例如 `#1`、`#2` 或 `#3`）时，直接开新会话复制以下 Prompt：

```text
请先读取以下文件作为本轮上下文，不要直接修改业务代码：
- `GLOSSARY.md`
- `docs/adr/` 下的相关 ADR
- `docs/plans/2026-12-17-hotspot-architecture-deepening-backlog.md`
- `C:\Users\yusen\.agent-skills-canonical\codebase-design\SKILL.md`（含 `DEEPENING.md`）
- `C:\Users\yusen\.agent-skills-canonical\grilling\SKILL.md`

我决定立项推进候选 #<填编号，如 1 / 2 / 3>。
请先核实该候选涉及文件的最新代码状态（确认自 v0.6.16 以来是否有变动），然后严格按 `grilling` 的分轮 frontier 问答模式与我对齐决策树（每题给出你的推荐答案并说明理由）。
全部决策收敛后，将拍板方案落盘为独立的 `docs/plans/YYYY-MM-DD-<topic>-plan.md`；等我确认计划后再按 `tdd` 推进实施，并在合入前跑 `blast-radius` + `code-review` 双轴核验。
```
