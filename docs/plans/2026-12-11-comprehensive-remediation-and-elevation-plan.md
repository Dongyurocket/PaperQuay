# PaperQuay v0.6.2 综合缺陷修复、性能优化与架构提升计划

- 日期：2026-12-11
- 状态：**拟评审 / 待确认后分批实施**
- 代码基线：`main` `fab765a`（`package.json` 版本 `0.6.2`，2026-12-10 发布）
- 关联文档：
  - [2026-11-22 代码、架构与 UI 专项审计](2026-11-22-code-architecture-ui-audit.md) / [剩余工作清单](2026-11-23-audit-remaining.md)
  - [2026-12-08 侧边栏问答自适应多轮检索计划](2026-12-08-sidebar-qa-adaptive-multi-round-retrieval.md)
  - [2026-12-08 U+FFFD 恢复与清洗二期计划](2026-12-08-fffd-recovery-inline-spacing-and-cleaning-v2.md)
  - [2026-12-10 选块、划选复制与摘录提炼长度限制修复计划](2026-12-10-reader-selection-copy-and-distill-length-limit-plan.md)
  - [checkJs 类型检查待清理清单](../typecheck-backlog.md) / [UI 设计系统](../ui-design-system.md) / [MCP Agent 接入指南](../MCP_AGENT_INTEGRATION.md)
- 审计与核验口径：
  - **执行方式**：4 路并行只读代码审计（主进程/存储/安全、MCP/打包/脚本、阅读器/QA/解析、文库/笔记/图谱/设置/UI/CI）+ 主控逐行独立源码复核 + 内存态脚本实时复算（ESLint、TypeScript Compiler API `checkJs`、文件行数、WCAG 2.1 对比度、`mcp:doctor`、`skills:check`）。
  - **证据状态**：**源码核验**＝已在 `fab765a` 直接读取对应行号确认；**实测复算**＝通过只读命令或数学脚本实时计算得到；**待实机复现**＝需在打包后的 Windows 安装版窗口人工/自动化复核交互表现。
  - **工程红线**：全周期实施须遵守——① 除经显式批准的增量迁移外，不破坏既有 SQLite Schema 与 `user_version` 兼容性；② 严禁写入用户真实数据目录（`%APPDATA%\PaperQuay`、个人同步盘等），所有新增测试使用隔离临时目录；③ 严格保护未跟踪个人脚本与临时验证资产。

---

## 0. 执行摘要与量化基线

### 0.1 核心诊断结论

2026-11 专项审计的 92/93 项已于 `v0.4.39` 前后收口，当前基础门禁全绿（`npm run typecheck` 六项目 0 诊断、`npm run lint` 0 错误）。然而，**`v0.5.6–v0.6.2` 密集交付五大新能力**（自适应多轮 QA、500k 无上限选区与 Map-Reduce 提炼、本地 PDF.js `U+FFFD` 修复、SQLite QA 会话存储、MCP 35 工具与零 `env` 启动器）的同时，积累了 **44 项明确、可复现、有源码证据支撑的治理事项**（**6 项 P0 / 27 项 P1 / 11 项 P2**）：

1. **P0 阻断与安全风险（6 项）**：自适应多轮 QA 在「选定文献」范围 100% 失效；Desktop ↔ MCP 存在 `native-library:` 前缀与 `parse-edits` 哈希键两处硬断层；`pathPolicy` 开放 `dataDir` 写入与 Notes Vault 越权形成沙箱逃逸与任意删文件链；Notes Vault 双向冲突触发 `2^N` 文件风暴；MCP 进程退出强杀在途请求/Worker 且打开 `createRagStore()` 误删桌面端活跃 RAG staging 行。
2. **P1 高频回归、竞态与性能瓶颈（27 项）**：多轮 QA 流式拼错与状态串台、500k 选区击穿 Embedding/QA/预览与 `localStorage`、Map-Reduce 无取消与僵尸付费请求、`BlockViewer` 滚动重渲染雪崩、Local RAG 中止误写 60s 失败冷却、表格 MathML `$2` 正则破坏公式、密钥保存后缓存立即回退旧值、`noteStore` 字数冻结与中文斜杠检索失效、图谱筛选值失配与保存锁死、Zotero 授权漏 `await`、RetainPDF `spawn` 缺 `error` 监听致主进程崩溃、浅色语义字色大面积不达 WCAG AA `4.5:1`，以及 `sync-mcp-config`/`mcp-doctor` 脚本自相矛盾。
3. **P2 架构与工程门禁债务（11 项）**：15+ 个文件超 1,400 行（`knowledgeMcpService.cjs` 4,388 行是 Desktop↔MCP 持续漂移根因）；`electron/bin` 仍有 58.5% 未入 `checkJs` 且新代码导致全量诊断回潮至 344；ESLint 184 条 `react-hooks/exhaustive-deps` 告警未清；`sql.js` 死依赖仍双端打包；`v0.5.7–v0.6.2` 积压实机验收且自适应 QA Batch 4 尚未启动。

### 0.2 量化基线（2026-12-11 `fab765a` 实时复算）

| 维度 | 当前实测基线 | 说明与风险 |
| --- | --- | --- |
| 代码规模 | `src/` 384 文件、`electron/` 106 文件、`scripts/` 11 文件、`bin/` 1 文件、`tests/` 302 文件（含 234 `.test.ts` + 61 `.test.mjs` = 295 个测试文件） | 20 个最大源码文件均在 1,489–4,388 行之间（按 `wc -l` / 编辑器行号口径） |
| Top 10 超大文件 | `knowledgeMcpService.cjs` 4,388、`assistantSidebarChat.tsx` 3,541、`useReaderQa.ts` 2,651、`readerPreferencesContent.tsx` 2,456、`readerRag.ts` 2,096、`markdown.ts` 2,052、`libraryDatabaseStore.cjs` 2,019、`BlockViewer.tsx` 2,006、`KnowledgeGraphWorkspace.tsx` 1,998、`utils.cjs` 1,991 | 另含 `NotesWorkspace.tsx` 1,972、`mineru.ts` 1,917、`useReaderDocument.ts` 1,890、`knowledgeGraphCommands.cjs` 1,816、`index.css` 1,791、`blockViewerContent.tsx` 1,727、`useReaderLibraryActions.ts` 1,708、`backupImport.cjs` 1,644、`rag/indexing.cjs` 1,630、`useDocumentTranslation.ts` 1,489 |
| ESLint 状态 | `0` error / **`184` warning**（`package.json` 阈值 `--max-warnings 206`） | **100%（184/184）** 为 `react-hooks/exhaustive-deps`，集中在 `useReaderDocument.ts`（32）、`DocumentReaderTab.tsx`（29）、`useReaderNotes.ts`（19）、`usePdfScrollRestore.ts`（16） |
| `checkJs` 覆盖与回潮 | `electron+bin`（除 `preload.bundle.cjs`）：106 文件中仅 **44** 纳入 `tsconfig.checkjs.json`，**62（58.5%）未覆盖**；`tests/**/*.mjs`：66 文件中仅 **24** 纳入，**42 未覆盖** | 内存态 TS API 全量复算：`electron+bin` 已有 **43 文件 / 344 诊断**（高于 `docs/typecheck-backlog.md` 记载的 39 文件 / 308 诊断）；`tests/**/*.mjs` 含依赖链共 **52 文件 / 359 诊断**；基础 `tsconfig.electron.json` 仍为 `strict: false` |
| 浅色模式 WCAG 对比度 | `--pq-success` on `--pq-success-bg`/white **`2.95:1`**（`/surface-2` **`2.72:1`**）；`--pq-info` **`3.27:1`**（`/surface-2` **`3.01:1`**）；`--pq-danger` **`4.14:1`**（`/surface-2` **`3.81:1`**）；`--pq-text-faint` on `--pq-surface-3` **`4.31:1`**；`--pq-accent` on `--pq-accent-bg`/`surface-2` **`4.48:1`** | 均低于 WCAG 2.1 AA 正文 `4.5:1` 标准 |
| MCP 与本地同步卫生 | `npm run mcp:doctor`：**10 pass / 3 warn / 0 fail**；`npm run skills:check`：两处目标失步 | 本地 `packaging/mcp` 停留在 `v0.6.1`；`C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical` 均失步；仓库遗留 8 个孤儿 detached worktree |
| 代码气味与死代码 | `TODO/FIXME` 0、`@ts-ignore` 0、`eslint-disable` 35、空 `catch {}` 77、同步 `fs.*Sync` 150、`dangerouslySetInnerHTML` 5、死生产模块 4、死打包依赖 `sql.js`（660 KB WASM） | 死模块：`noteSystemPages.ts`、`noteAggregation.ts`、`readerConfig.ts`、`ipcCommands.ts` |

### 0.3 全量问题统计矩阵（44 项）

| 领域 | 编号范围 | P0 | P1 | P2 | 小计 |
| --- | --- | ---: | ---: | ---: | ---: |
| A. 安全边界、数据保护与主进程韧性 | `A1–A7` | 2 | 4 | 1 | 7 |
| B. 自适应多轮 QA、选区与 Map-Reduce 提炼 | `B1–B6` | 1 | 4 | 1 | 6 |
| C. Desktop ↔ MCP 一致性、多进程并发与工具链 | `C1–C10` | 3 | 6 | 1 | 10 |
| D. 阅读器、RAG、解析/翻译管道与后端存储性能 | `D1–D7` | 0 | 5 | 2 | 7 |
| E. 设置、笔记、知识图谱、文库与 Design System / A11y / i18n | `E1–E8` | 0 | 7 | 1 | 8 |
| F. 架构拆分、工程门禁、测试 CI 与打包发布卫生 | `F1–F6` | 0 | 1 | 5 | 6 |
| **合计** | **44 项** | **6** | **27** | **11** | **44** |

---

## 1. 总体路线图与关键设计决策

### 1.1 分批实施拓扑（6 批次全覆盖 44 项）

```mermaid
flowchart TD
  B1["Batch 1（P0 止血）\nA1 A2 B1 C1 C2 C3\n安全边界 · 多轮QA选定范围 · MCP/Desktop对齐 · 并发止血"]
  B2["Batch 2（v0.6.x 核心回归）\nB2 B3 B4 B5\n多轮QA流式/状态/协议 · 500k选区分流 · Map-Reduce取消与稳健性"]
  B3["Batch 3（阅读器性能 · 解析/RAG · 主进程加固）\nA3 A4 A5 A6 D1 D2 D3 D4 D5\nBlockViewer缓存 · RAG中止/并发 · MathML/PDF.js · Zotero/ZIP/RetainPDF"]
  B4["Batch 4（MCP 契约 · 多进程并发 · CI 门禁）\nC4 C5 C6 C7 C8 C9 F4\n真只读 · 多译版 · 图谱对齐 · Doctor/Sync修复 · CI自动化门禁"]
  B5["Batch 5（四工作区 UX · 对比度 · A11y/i18n）\nE1 E2 E3 E4 E5 E6 E7 E8\n密钥缓存 · 笔记字数/斜杠/引用 · 图谱筛选/保存 · 文库状态 · AA对比度"]
  B6["Batch 6（架构拆分 · 类型/Lint清零 · 终验收口）\nA7 B6 C10 D6 D7 F1 F2 F3 F5 F6\nGod Module拆解 · checkJs/exhaustive-deps清债 · 打包瘦身 · QA Batch4与实机验收"]

  B1 --> B2
  B1 --> B3
  B1 --> B4
  B2 --> B5
  B3 --> B5
  B4 --> B6
  B5 --> B6
```

### 1.2 需评审确认的关键设计决策（D1–D8）

以下 8 项涉及行为口径或长期架构选择，**已给出推荐默认方案**，实施前可整体确认或逐条调整：

| 编号 | 决策主题 | 推荐方案（默认） | 备选方案 / 权衡说明 |
| --- | --- | --- | --- |
| **D1** | `paper_id` / `document_key` 前缀兼容口径（`C1`） | 保持现有落库格式不迁移存量表；新增 `src/shared/paperIdentity.cjs` 提供 `canonicalPaperId()` 与 `paperIdCandidates(id)`（同时覆盖裸 `id` 与 `native-library:<id>`），读路径双匹配、写路径统一规范化，阅读器跳转按 `canonicalPaperId` 比较 | 备选：一次性 SQLite 数据迁移全部剥离 `native-library:`；风险在于旧版备份还原与外部同步兼容复杂，故默认双兼容策略 |
| **D2** | `pathPolicy` `dataDir` 写边界收窄（`A1`） | 将 `appPaths.dataDir` 移出通用 `writeRoots()`，改为仅放行明确的子目录白名单（`mineruCacheDir`、`parseEditsDir`、`remotePdfDownloadDir` 及经主进程授权的导出/缓存目录）；将全部 `*.sqlite*`、`.settings/**`、`.paperquay-*` 纳入 `isProtectedMainFile` 强拒绝列表 | 备选：保持 `dataDir` 在 `writeRoots()` 仅靠黑名单拦截；黑名单易随新文件增加再次漏防，默认改白名单 |
| **D3** | 500k 选区下游消费分流（`B4`） | 保持采集/复制/原文快照 500k 无损；各下游按物理上限独立护栏：① RAG 检索 Query 抽取首尾+关键句压至 `<= 1,500` 字符；② QA Prompt 的 `excerptText` 纳入 token 预算（默认上限 4,000 tokens 并标明截断与引导走多轮读取）；③ 选区单次翻译超 6,000 字符改分块或提示；④ `SelectionQuickActions` / 胶囊预览仅对前 `1,200` 字符做 Markdown 渲染，余量折叠展示字数；⑤ 批注/历史摘要落 `localStorage` 限制单条预览 `<= 2,000` 字符（完整原文走 SQLite 笔记锚点） | 备选：在源头重新加回 12k 截断；违背 v0.6.2 解除截断目标，否决 |
| **D4** | 双设置窗口收敛（`E1`） | 统一使用 `ReaderPreferencesWindow` 作为全应用唯一设置窗口，移除分裂的 `AppSettingsWindow` 表单重复（保留快捷键 `Ctrl+,` 与默认定位分区参数 `initialSection`，从笔记工作区打开默认定位到「常规/笔记与同步」）；清理 `useReaderSettings` 外部同步引起的重复写回 | 备选：在 `AppSettingsWindow` 复制一份笔记/Vault 表单；会继续制造双份维护漂移，不推荐 |
| **D5** | 浅色模式语义字色 AA 达标方案（`E6`） | 调整浅色 `:root` 文字语义令牌至实算 `>= 4.5:1`（`--pq-success: #15803d` 配浅底、或新增独立文字令牌 `--pq-success-text: #15803d`、`--pq-info-text: #0e7490`、`--pq-danger-text: #b91c1c`，同时 `--pq-text-faint` 深调至 `#5f5e5a`、`--pq-accent` 压深至 `#0d6860`），同步扩展 `tests/uiContrast.test.ts` 对全部浅/深语义组合做强制断言 | 备选：全部改用中性字色 + 图标（如 v0.5.7 `StatusChip`）；对内联 `#tag` 与错误文字提示区分度偏弱，推荐“加深文字色令牌 + 测试守卫” |
| **D6** | `checkJs` 防回潮门禁（`F2`） | 在 `tests/checkjsAllowlist.test.mjs` 新增“**新文件强制入闸**”规则：除显式登记在 `docs/typecheck-backlog.md` 存量债名单的旧文件外，任何新增 `.cjs` 或 `.mjs` 测试文件必须纳入 `tsconfig.checkjs.json` / `tsconfig.tests.mjs.json`，杜绝再次出现 v0.6.1 式的静默回潮 | 备选：仅靠人工提醒更新清单；已被 v0.6.1 证明无效 |
| **D7** | `mineru-chunks-v6` 升迁策略（`F6`） | 保持不自动触发静默全库重算（避免消耗用户远程 Embedding 额度）；在 Batch 4/6 补齐单篇/批量“检查并重建受 `U+FFFD`/清洗更新影响的索引”显式入口，仅在确认需要全局标红提示时再将版本递升为 `v7` | 备选：直接升级 `mineru-chunks-v7`；会让所有既有 188+ 篇就绪文献一次性标为「待更新」 |
| **D8** | 零调用 `sql.js` 移除（`F5`） | 彻底从 `package.json`、`packagingDependencies.cjs`、`bundle-mcp.cjs`、`afterPack.cjs`、`mcpBundleManifest.cjs` 移除 `sql.js` 与 `sql-wasm.wasm`（全仓已迁至 Node 22+ 原生 `node:sqlite`，双端合计减重 ~1.3 MB） | 无明显风险；由 `tests/zoteroLocal.test.ts` 与 `tests/packagingDependencies.test.mjs` 守卫 |

---

## 2. 全量问题详尽台账与修复方案

### 域 A：安全边界、数据保护与主进程韧性（A1–A7）

#### A1. `pathPolicy` 开放整个 `appPaths.dataDir` 写入导致沙箱提权与任意目录 `rm -rf`
- **级别**：`P0` ｜ **批次**：Batch 1 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/pathPolicy.cjs:147-150, 177-180, 186-206`、`electron/backend/fileCommands.cjs:577-625`、`electron/backend/backupImport.cjs:1572-1595`
- **根因**：`writeRoots()` 无条件包含 `appPaths.dataDir`，但 `isProtectedMainFile()` 仅保护 `.paperquay-approved-roots.json`。渲染进程可通过通用文件写 IPC 覆写 `paperquay-library.sqlite`（改 `storageDir` 为任意盘符）或 `.settings/restore-summary.json`（改 `oldLibraryDir` 后调 `backup_delete_old_data`，`deleteOldData` 仅验 `pathInside(realParent, realTarget)` 随后递归删除）。
- **修复方案**：
  1. 按 D2 将 `appPaths.dataDir` 移出通用 `writeRoots()`，仅开放渲染层确需访问的受控子目录（`mineruCacheDir`、`parseEditsDir`、`remotePdfDownloadDir`）。
  2. 扩展 `isProtectedMainFile` 为受保护路径前缀/后缀集合，硬拒绝任意 `*.sqlite` / `*-wal` / `*-shm`、`.settings/**`、`.paperquay-*`、`paperquay.config.json` 与 `.retainpdf-jobs.json` 的通用文件读写。
  3. `backupImport.cjs:deleteOldData` 增加主进程生成的只读白名单校验（仅允许删除位于 `dataDir` 同级/既定备份前缀且带 PaperQuay 标记文件的迁移残留目录，禁止从渲染可写位置读取路径）。
- **验收标准**：新增 `tests/pathPolicySandboxEscape.test.mjs`，断言通用写 IPC 写入 `paperquay-library.sqlite`、`.settings/restore-summary.json`、`paperquay.config.json` 均返回拒绝错误码；伪造 `restore-summary.json` 指向外部临时目录时 `backup_delete_old_data` 拒绝删除。

#### A2. Notes Vault 绕过 `pathPolicy`、清单路径穿越任意删文件、双向冲突 `2^N` 文件风暴与 `syncNow` 缺互斥锁
- **级别**：`P0` ｜ **批次**：Batch 1 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/noteVault.cjs:202-206, 768-781, 889-896, 957-958, 997-1004, 1030-1039, 1055-1090`、`electron/backend/noteCommands.cjs:136-155`
- **根因**：
  1. `notes_vault_update_settings({ settings: { dir } })` 不校验目录是否经系统对话框授权/`pathPolicy` 放行；扫描 Markdown（`listMarkdownFilesFlow:202-206`）未用 `entry.isFile()` 拒绝符号链接。
  2. 重命名清理（`:1000`）与删除清理（`:1032`）直接 `path.join(vaultDir, rel)` 交 `fs.rmSync`，未校验 `rel` 解析后的 `realpath` 位于 `vaultDir` 内。
  3. 双向冲突（`:889-896`）把带原 `id: <noteId>` 的 `raw` 原样写入 `--conflict-<stamp>.md` 且跳过阶段 2 写回，`manifest.metadata[noteId]` 永不更新，导致后续每次同步所有冲突副本再次匹配同 `noteId` 产生 `2^N` 指数爆炸。
  4. `syncNow()` 对手动触发与后台调度（`background: true`）无互斥锁，并发执行产生重复笔记与清单覆盖。
- **修复方案**：
  1. `notes_vault_update_settings` 设置非空 `dir` 时，强制要求该目录已通过 `pathPolicy.isWriteAllowed`（经目录选择器授权）；`listMarkdownFilesFlow` 跳过符号链接（`entry.isSymbolicLink()`）并校验目标文件 `realpath` 仍在 `vaultDir` 内。
  2. 新增 `resolveVaultChildPath(vaultDir, rel)`：拒绝绝对路径、`..`、驱动器前缀、UNC/ADS，并对父目录/目标执行 `realpath` 包含校验后再允许读写或删除。
  3. 修复双向冲突语义：冲突副本文件写入时**剥离 frontmatter 中的 `id`**（改记为 `conflictOf: <noteId>`）并跳过导入为同一笔记（扫描时识别 `--conflict-` 或 `conflictOf`）；同时更新原文件与 `manifest.metadata[noteId]` 为本轮基线，彻底终止重复冲突循环。
  4. 在 `noteVault` 内部引入串行化互斥锁（`activeSyncPromise`），手动 `syncNow` 等待或取消在跑后台同步后再执行，杜绝并发重入。
- **验收标准**：扩展 `tests/noteVault.test.ts` 与 `tests/noteVaultCancel.test.ts`：① 未授权 Vault 目录被拒；② 清单含 `"../../outside.md"` 时被拦截且外部文件完好；③ 双向冲突连续同步 3 次仅产生 1 份冲突副本，不翻倍；④ 并发触发手动+后台同步不产生重复笔记。

#### A3. 本地 Zotero PDF 读授权对未 `await` Promise 调用导致授权永久失效
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/zoteroCommands.cjs:21-29, 56-62`、`electron/backend/zoteroLocal.cjs:606, 636`
- **根因**：`listLocalLibraryItems` 与 `listLocalCollectionItems` 是 `async` 函数，调用方未 `await` 就传给同步 `approveLocalPdfs(items)`，第 22 行 `if (!Array.isArray(items)) return items` 恒成立直接返回原 Promise，`pathPolicy.approveReadPaths` 从未调用。
- **修复方案**：将 `zotero_list_local_library_items` 与 `zotero_list_local_collection_items` 改为 `async` 函数，先 `await` 结果数组再传入 `approveLocalPdfs(items)`。
- **验收标准**：在 `tests/zoteroLocal.test.ts` 新增断言：通过 `createZoteroCommands` 调用两命令后，返回条目中的 `localPdfPath` 均已登记至 `pathPolicy` 读授权集合。

#### A4. MinerU ZIP 炸弹绕过总量校验 + 备份导出与远程下载边界缺失
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/utils.cjs:1853-1876`、`electron/backend/mineruCommands.cjs:404`、`electron/backend/backupCommands.cjs:160-170, 257-259`、`electron/backend/fileCommands.cjs:627-639`
- **根因**：
  1. `readZipWithAdm` 的 `totalBytes` 只累加 ZIP 头声明的 `entry.header?.size`（可伪造为 0），从未累加 `entry.getData()` 真实字节数 `data.length`；且 `mineruCommands.cjs:404` 用 `arrayBuffer()` 无上限整包载入内存。
  2. `backup_select_destination` 未登记已授权输出路径，`backup_export_start` 可向任意磁盘/UNC 路径写 `.pqbackup`。
  3. `download_remote_file_to_path` 接受任意 `http(s)://`（含 `127.0.0.1`、`169.254.169.254`、内网 IP）与自定义请求头。
- **修复方案**：
  1. `readZipWithAdm` 同时校验声明字节与**实际解压后累加的 `actualTotalBytes += data.length`**，超 `MAX_ZIP_TOTAL_BYTES` 立即中止并清理；远程 MinerU ZIP 改用 `httpIO.downloadToTempFile` 流式限额下载后再解包。
  2. `backup_select_destination` 返回路径登记到会话 `authorizedExportDestinations` Set，`backup_export_start` 拒绝未登记路径与 UNC/ADS/设备路径。
  3. `download_remote_file_to_path` 增加 SSRF 防护（拒绝 loopback / link-local / RFC1918 / IPv6 ULA 私有网段、重解析重定向目标 IP，仅开放必要的安全请求头白名单）。
- **验收标准**：新增测试覆盖伪造 `header.size = 0` 的超限 ZIP 被拒、未登记导出目标被拒、`127.0.0.1`/`169.254.169.254` 远程下载被拒。

#### A5. 主进程崩溃与启动/任务竞态（RetainPDF `spawn`、恢复锁中止、翻译双击竞态）
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/retainPdfIntegration.cjs:269-274, 933-986`、`electron/main.cjs:105-115, 472-481`
- **根因**：
  1. `retainPdfIntegration.cjs:269` 的 `spawn()` 未绑 `'error'` 事件监听，执行路径损坏或被杀软拦截会抛未捕获异常导致 Electron 主进程崩溃。
  2. `startTranslation` 在检查 `jobs.get(targetPaperId)` 与 `jobs.set(...)` 间跨越 3 次 `await`，并发触发启动两个付费翻译任务。
  3. `main.cjs:108-112` 在 `acquireRestoreResumeLock()` 失败后仅异步调 `app.quit()` 而未置中止标志，若此时拿到单实例锁，`whenReady` 仍继续执行恢复流程。
- **修复方案**：
  1. 为 `spawn()` 绑定 `child.on('error', ...)` 并转为受控可恢复错误返回；
  2. `startTranslation` 入口立即同步占位 `startingInFlight.add(targetPaperId)`（`finally` 释放），消除 TOCTOU；
  3. `main.cjs` 新增 `let abortStartup = false;` 标志，锁失败时置 `true` 并在 `whenReady` 入口立即短路返回。
- **验收标准**：扩展 `tests/retainPdfIntegrationFlow.test.mjs` 与 `tests/appLifecycle.test.mjs`：模拟 `spawn` 发 `ENOENT`/`EACCES` 主进程不崩溃、并发两次 `startTranslation` 只启 1 个任务、恢复锁失败不进入恢复流程。

#### A6. 路径策略各入口实现漂移（`reveal_path`、`mineruCacheCommands`、`mineruCommands`、`approve-read-paths`）
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/fileCommands.cjs:215-240`、`electron/backend/mineruCacheCommands.cjs:295-312`、`electron/backend/mineruCommands.cjs:78-92`、`electron/main.cjs:428-443`
- **根因**：多处自写路径检查绕过 `pathPolicy` 统一语义：`isRevealAllowed` 缺少 UNC/ADS/`realpath` 校验且直信 `settings.translatedPdfDir`；`createCacheDirectoryGuard` 未做 `realpath`/8.3 短路径归一化且接受任意写授权目录（非 MinerU 缓存目录）；`resolveExtractDir` 允许解压至 `dataDir`；`paperquay:approve-read-paths` 漏掉 `assertTrustedIpcSender` 且循环最多 100 次同步写盘。
- **修复方案**：收敛所有路径校验至 `pathPolicy` 导出原语（统一拒绝 UNC/ADS/设备路径并归一化 `realpath`）；`mineruCacheCommands` 仅放行已确认的 MinerU 缓存根或其子目录；`resolveExtractDir` 禁止指向 `dataDir` 根或数据库目录；`paperquay:approve-read-paths` 补 `assertTrustedIpcSender` 并改调批量 `approveReadPaths(paths)` 一次原子写盘。
- **验收标准**：扩展 `tests/pathPolicyAuthorization.test.mjs` 与 `tests/ipcSecurity.test.mjs`，覆盖 UNC 路径 reveal 被拒、非 MinerU 目录重解析被拒、批量授权只触发 1 次写盘且拒绝非法来源帧。

#### A7. `localPdfProtocol` Range 越界与 `HtmlAnswerFrame` 纵深防御
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：源码核验
- **源码证据**：`electron/localPdfProtocol.cjs:111-114, 212`、`src/features/reader/assistantSidebarChat.tsx:564, 586-601, 649-652`
- **根因**：`localPdfProtocol.cjs:111` 先把 `start` 钳位到 `fileSize - 1`，导致第 114 行 `start >= fileSize` 永远为假，越界 Range 返回 `206` 而非 `416`，且第 212 行 `decodeURIComponent` 在 `try/catch` 之外抛未捕获 `URIError`；`HtmlAnswerFrame` 丢弃 `attachCitationBridge()` 返回的清理函数，且未对 LLM HTML 做标签净化（允许 `<meta http-equiv="refresh">`）。
- **修复方案**：先校验原始 `start >= fileSize` 与空范围返回 `416` 再钳位 `end`，将 `decodeURIComponent` 移入 `try/catch` 返回 `400`；`HtmlAnswerFrame` 保存并在卸载/重加载时调用 cleanup，同时用统一 `safeHtml` 剔除 `<meta>`/`<base>`/`<script>` 等危险标签。
- **验收标准**：新增 Range 越界 `416`、非法 `%` 编码 `400` 与 `HtmlAnswerFrame` 卸载清理/净化单测。

---

### 域 B：自适应多轮 QA、选区与 Map-Reduce 提炼（B1–B6）

#### B1. 自适应多轮 QA 在 `selected` 模式下 100% 失效（漏传 `allowedPaperIds`）
- **级别**：`P0` ｜ **批次**：Batch 1 ｜ **证据口径**：源码核验（双子代理独立证实 + 主控逐行确认）
- **源码证据**：`src/features/reader/hooks/useReaderQa.ts:1731-1748`、`src/types/reader.ts:786-797`、`electron/backend/aiCommands.cjs:977-980`、`electron/backend/qaAgenticLoop.cjs:31`、`electron/backend/qaRetrievalToolbox.cjs:108, 157-162`
- **根因**：渲染层 `adaptiveRetrieval` 载荷及 TS 类型均缺失 `allowedPaperIds`，导致后端 `selected` 为空集合，`scopeMode === 'selected'` 下全部 6 个工具恒返 `SCOPE_DENIED` 或空集。
- **修复方案**：在 `OpenAICompatibleQaOptions['adaptiveRetrieval']` 类型与 `useReaderQa.ts:1731-1748` 补传 `allowedPaperIds: qaScopePaperIds`，且 `scopeMode === 'selected'` 时先将 `scopePapers` 过滤为选定文献子集；后端 `qaRetrievalToolbox` 同步做 canonical ID 对齐。
- **验收标准**：新增端到端回归测试覆盖 `scopeMode: 'selected'` 选定 2 篇文献：`list_scope_papers` 仅返回这 2 篇、对选中文献调用 `search_evidence`/`read_paper_pages` 正常命中、对未选中文献返回 `SCOPE_DENIED`。

#### B2. 自适应 QA 流式缓冲污染与 Tab 单例检索状态串台
- **级别**：`P1` ｜ **批次**：Batch 2 ｜ **证据口径**：源码核验
- **源码证据**：`src/services/qa.ts:86, 104-105, 136-139`、`src/stores/useReaderQaStore.ts:40-44`、`src/features/reader/hooks/useReaderQa.ts:669-702, 1681-1697, 1754-1799`、`src/features/reader/assistantSidebarChat.tsx:1073, 1115, 1203-1214, 2808-2835`、`src/features/reader/readerAssistantSidebarProps.ts:283-303`
- **根因**：
  1. `qa.ts:136-139` 收到 `draft_text_to_step` 未清空 `answer = ''`，导致第 2 轮起流式把第 1 轮草稿拼在答案前，中途点停止时将损坏文本持久化到 SQLite。
  2. `retrievalRound`/`MaxRounds`/`Steps`/`Trace`/`Citations` 为 tab 全局字段，回调缺 `isRequestCurrent()` 守卫且切会话/删会话/切文不清空；`ChatMessageRow` 优先读 tab 全局值会覆盖历史消息自己的溯源/引用，同时破坏 `memo(ChatMessageRow)` 引发整列表重渲染。
  3. `updateStreamingCitations` 覆盖 `qaContextPatch`；`mergeReaderQaStreamMeta` 漏合并 5 个 `retrieval*` 字段；`assistantSidebarChat.tsx:1073` 缺少 `?.`（`trace?.roundNotes.map`）。
- **修复方案**：
  1. `qa.ts:137` 在 `draft_text_to_step` 分支立即重置 `answer = ''`。
  2. 将实时检索状态按 `(sessionId, messageId)` 收纳进瞬态 `readerQaStreamStore`（与流式 `answer`/`thinking` 同构），全部回调补 `isRequestCurrent()` 守卫，仅目标流式消息行订阅自身分片，历史行严格只读自身 `message.retrievalTrace` / `message.citations`。
  3. `updateStreamingCitations` 合并到当前 `streamAssistantMessage.qaContext` 而非初始请求上下文，补全 `mergeReaderQaStreamMeta` 与 `trace?.roundNotes?.map`。
- **验收标准**：扩展 `tests/readerStreaming.test.ts` 与 `tests/readerQaPerTab.test.ts`：覆盖 `draft_text_to_step` 后增量与中止落库无第 1 轮残影、同 tab 切会话不串台、流式事件期间历史 `ChatMessageRow` 渲染次数为 0。

#### B3. `qaAgenticLoop`、`qaRetrievalToolbox` 与双协议 `tool_calls` 协议边界修复
- **级别**：`P1` ｜ **批次**：Batch 2 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/qaAgenticLoop.cjs:8, 28-29, 51, 57-59, 63-87, 92-102, 145`、`electron/backend/qaRetrievalToolbox.cjs:151, 254-260`、`electron/backend/utils.cjs:287, 450-456, 1256`
- **根因**：
  1. 达到 `maxRounds` 后再进收尾轮令 `round > maxRounds`，且仍携带 `tools` + `tool_choice: 'none'`（兼容端易 400 且不再降级）。
  2. 收到伪工具分片置 `hasTools = true` 但最终 `pickToolCalls` 为空时，第 86 行跳过 `flush()` 吞掉整个流式回答。
  3. 总超时抛出与用户取消同名的 `AbortError`；`unsupportedEndpoints` 永不过期（瞬时 400 永久禁用）；每轮空算 `fallbackMessages`；`downgrade` 重复发 `round_start`。
  4. `qaRetrievalToolbox` 剩余预算极小时丢弃内容却未设 `truncated = true`；只读库未传 `timeout: 5000`。
  5. `utils.cjs:287` 流式缺 `index` 时拆分同一工具参数；`utils.cjs:450-456` Responses API 先到 delta 时 `item_id` 占死 `call_id`；`utils.cjs:1256` 合成 ID 跨轮重复。
- **修复方案**：
  1. 收尾轮记为 `synthesizing` 或将最后一轮（`round === maxRounds`）直接设为终结轮，且强制总结时移除 `tools`/`toolChoice` 改为纯文本生成，避免兼容端 400；
  2. `!calls.length` 时若 `pending` 非空无条件补发剩余文本（取消 `!hasTools` 限制）；
  3. 区分 `QA_TOTAL_TIMEOUT` 与用户 `AbortError`；`unsupportedEndpoints` 改为带 TTL（如 30 分钟）的 `Map`；惰性构造 `fallbackMessages`；
  4. 证据预算不足跳过条目时明确标记 `truncated = true`；`readDb` 传 `{ readOnly: true, timeout: 5000 }`；
  5. `utils.cjs` 对缺 `index` 的分片归并至最后活跃 tool call，Responses API 在 `output_item.added/done` 到达真实 `call_id` 时覆盖占位 `item_id`，合成 ID 附加递增全局序号或 `round`。
- **验收标准**：扩展 `tests/qaAgenticLoop.test.mjs`、`tests/qaRetrievalToolbox.test.mjs`、`tests/openAiToolCallingCompat.test.mjs`，逐条覆盖上述 5 类协议与状态边界。

#### B4. v0.6.2 500k 选区击穿下游消费端（Embedding / QA / 翻译 / 预览 / localStorage）
- **级别**：`P1` ｜ **批次**：Batch 2 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/reader/hooks/useReaderQa.ts:525, 571, 1725`、`src/features/reader/readerRag.ts:933-940`、`src/services/localRag.ts:663, 1018`、`electron/backend/prompts/qaPrompt.cjs:121-124`、`src/features/reader/useDocumentTranslation.ts:1376`、`src/features/reader/readerSelectionQuickActions.tsx:414-419`、`src/features/reader/assistantSidebarPrimitives.tsx:530`、`src/features/notes/NoteDistillPreviewPanel.tsx:168-211`、`src/features/reader/hooks/useReaderAnnotations.ts:127-138`
- **根因**：v0.6.2 解除源头截断至 500k 后，下游仍按小片段假设直接透传全文，触发 Embedding HTTP 400、QA 上下文超限、单次超长翻译超时、80px 预览框渲染 500k Markdown 卡死、以及批注撑爆 `localStorage`。
- **修复方案**：按 **D3** 对 5 条下游消费路径分别建立显式预算与渲染护栏：
  1. `buildRagRetrievalQuery` 将选区 query 文本压缩至 `<= 1,500` 字符；
  2. `qaPrompt.cjs` 对 `excerptText` 纳入 token 预算（默认上限 4,000 tokens，超限保留首尾并附提示引导模型调工具精读）；
  3. `handleTranslateSelectedExcerpt` 对超 6,000 字符选区按段落分批翻译或给明确字数提示；
  4. `readerSelectionQuickActions.tsx` 与 `assistantSidebarPrimitives.tsx` 预览区只把前 `1,200` 字符送入 `<MarkdownPreview>`；`NoteDistillPreviewPanel.tsx` 将多块列表改为 `Set` 查找（消除 $O(N^2)$）并折叠超过 8 块的明细为按需展开；
  5. 落入 `localStorage` paperHistory 的批注摘要截取前 `2,000` 字符预览。
- **验收标准**：新增大选区（100k 字符 / 50 块）回归测试：验证 RAG query 长度 `<= 1,500`、QA prompt 受预算约束、预览组件渲染仅消费截断片段、`NoteDistillPreviewPanel` 无 $O(N^2)$ 扫描且键入表单时不重渲染未变块。

#### B5. Map-Reduce 笔记提炼取消缺失、僵尸付费请求与预览弹窗竞态
- **级别**：`P1` ｜ **批次**：Batch 2 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/aiCommands.cjs:151-167, 816-925`、`electron/backend/prompts/tokenBudget.cjs:44-52, 103-109`、`src/services/noteDistill.ts:84-130`、`src/features/reader/hooks/useReaderNotes.ts:478-518, 572-604`、`src/features/notes/NoteDistillPreviewPanel.tsx:230-234, 366`
- **根因**：
  1. 无取消 IPC，用户点取消后后端 Map-Reduce 继续执行所有剩余分片调用；`mapWithConcurrency` 任一 worker 失败后未设共享 `aborted` 标志，其他并发 worker 继续发付费请求。
  2. `commitDistillPreview` 检查但从未设置 `distillOperationRef.current`，确认按钮未禁用，双击重复建笔记。
  3. `handleReidentifyDistillPreview` 在 `onStateChange` 同 tick 调用导致读取过期 `distillPreview` 闭包，覆写用户期间修改。
  4. Reduce 仅单层 `if`（非有界 `while`）且未计入 `basePayload`/`existingSummary` 开销；Map 阶段冗余携带未使用的 `appendContext`。
  5. `tokenBudget.cjs:47` 遇未闭合 `$$` 时跨段落错误吞并保护区，令分片退化或截断为空串。
- **修复方案**：
  1. 为 `notes_distill_excerpt_openai_compatible` 新增 `requestId` + `notes_distill_cancel` IPC，将 `AbortController.signal` 贯穿 `mapWithConcurrency` 与每次 `openAiChat`；worker 抛错立即 `controller.abort()`。
  2. `commitDistillPreview` 获取并释放并发锁，提交中禁用确认按钮。
  3. `handleReidentifyDistillPreview` 改用函数式更新与最新 ref 读取，避免过期闭包回写。
  4. Reduce 改为最多 3 轮的有界分层归约循环，预算计入 `basePayload` + `existingSummary` + JSON 开销；Map 阶段剥离 `appendContext`。
  5. `tokenBudget.cjs` 忽略跨越多段落或孤立奇数个的 `$$`，限定公式保护块最大跨度。
- **验收标准**：新增测试覆盖：取消蒸馏立即中止后续 Map 分片、worker 1 报错后 worker 2 零后续调用、双击确认只写 1 条笔记、未闭合 `$$` 长文可正常切分且不返回空串、极端超长输入完成多轮归约不超预算。

#### B6. `qaSessionStore` 边缘缺陷治理与自适应 QA Batch 4 能力收口
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：源码核验 + 既有计划文档
- **源码证据**：`electron/backend/qaSessionStore.cjs:548, 582-632, 1155, 1166-1217, 1326`、`docs/plans/2026-12-08-sidebar-qa-adaptive-multi-round-retrieval.md:521-528, 593`
- **根因**：
  1. `preset_id = COALESCE(excluded.preset_id, qa_sessions.preset_id)` 令 `presetId` 无法清空为 `null`；批次合并（`keep-newer`）使用循环下标 `index` 写 `seq` 致乱序，且全局 `qa_messages.id` 冲突可跨会话夺走消息；中文查询因 `shortTerms` 总触发全表 `LIKE` 且 OR 权重（12/8）压过 FTS 多词 AND 命中；删除文献时未级联清理孤儿 `qa_sessions`。
  2. 原自适应 QA 计划 Batch 4（`read_paper_figure`、`search_notes_and_annotations`、`get_paper_graph_neighbors` 3 个工具、16–20 题离线评测集与默认模式切为 `adaptive`）尚未启动。
- **修复方案**：允许显式 `null` 清空 `preset_id`；`seq` 合并按单调递增分配且仅更新同 `session_id` 消息；将 LIKE 降级严格限制为 FTS 零命中或短词无分词场景并降低其分数权重；删文献时同步清理关联 `qa_sessions`；在 Batch 1–3 稳定后按原计划落地 Batch 4 三工具与离线评测集，达标后再决定切换默认模式。
- **验收标准**：补齐 `qaSessionStore` 清空 preset、合并乱序、跨会话冲突隔离、中文 FTS 优先与级联删除测试；Batch 4 通过 16–20 题离线基准。

---

### 域 C：Desktop ↔ MCP 一致性、多进程并发与工具链（C1–C10）

#### C1. `native-library:<paperId>` 前缀错配击穿 MCP↔Desktop 批注/笔记/Brief/RAG 全链路
- **级别**：`P0` ｜ **批次**：Batch 1 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/reader/hooks/useReaderNotes.ts:135, 246`、`electron/mcp/knowledgeMcpService.cjs:842-853, 1218-1231, 1279, 1861-1862, 1938, 1957-1960, 2218-2236, 2456-2460, 2560, 3465, 4183`、`electron/backend/noteSearch.cjs:61-74`、`electron/backend/noteStore.cjs:1055-1057`
- **根因**：桌面阅读器以 `native-library:<id>` 写 `notes.paper_id` 与旧版 `rag_indexes.document_key`，而 MCP 及 `noteSearch`/`noteStore.queryNoteTags`/`removeRagIndexes` 多处按裸 `id` 精确匹配，造成两套世界互不相认。
- **修复方案**：按 **D1** 新增零 `require()` 的 `src/shared/paperIdentity.cjs`，统一 `canonicalPaperId(raw)` 与 `paperIdCandidates(raw)`；改造 `buildPaperNotesPredicate`、`queryNoteTags`、`listAnnotations`、`paperExists`、`readPaperContent`、`getPaperOutline`、`getPaperBrief`、`searchKnowledgeBase`、`removeRagIndexes` 全部支持候选双匹配；桌面阅读器 `handleJumpToNote` 按 `canonicalPaperId` 判定归属。
- **验收标准**：新增跨端互通测试：用 `native-library:<id>` 写入高亮/批注/笔记/旧 RAG 后，MCP 传入裸 `<id>` 的 `list_annotations`、`search_notes`、`list_note_tags`、`get_paper_brief`、`read_paper_content`、`delete_papers` 全部命中；MCP 创建笔记后桌面阅读器可正常跳转。

#### C2. MCP `parse-edits` SHA-256 键错配屏蔽全部桌面手改
- **级别**：`P0` ｜ **批次**：Batch 1 ｜ **证据口径**：源码核验
- **源码证据**：`electron/mcp/knowledgeMcpService.cjs:295-335, 612, 3329-3458`、`src/features/reader/hooks/useReaderDocument.ts:141-158`、`electron/backend/parseEditCommands.cjs:47-50`、`tests/knowledgeMcpOutline.test.ts:42, 90, 150`
- **根因**：桌面端按 `cacheDir` 算哈希，MCP 在 `collectMineruOutline:612` 误传 `jsonPath`（具体 JSON 文件路径），导致桌面所有标题/块编辑与删除对 MCP 隐身；原有单测也用了错误键 `jsonPath` 掩盖了此缺陷；`read_paper_figure` 未读 `parse-edits`。
- **修复方案**：`knowledgeMcpService.cjs:612` 改为 `parseEditFilePath({ dataDir }, path.dirname(jsonPath))`（可选兜底读旧 `jsonPath` 键），并同步接入 `read_paper_figure`（跳过已被用户删除的图块并采用编辑后的图注）；修正 `tests/knowledgeMcpOutline.test.ts` 夹具以真实 `cacheDir` 落盘验证。
- **验收标准**：用桌面 `save_parse_edits` 流程写入标题修改与图块删除后，MCP `get_paper_outline`、`get_paper_brief`、`read_paper_figure` 均反映最新编辑。

#### C3. `paperquay-mcp` 退出即杀在途请求/Worker + MCP 打开 `createRagStore()` 误删 Desktop 活跃 staging
- **级别**：`P0` ｜ **批次**：Batch 1 ｜ **证据口径**：源码核验
- **源码证据**：`bin/paperquay-mcp.cjs:79-83, 116-133`、`electron/mcp/knowledgeMcpService.cjs:818-827, 3117-3119, 4181`、`electron/backend/noteEmbedding.cjs:185-225`、`electron/backend/ragStore.cjs:17-48`、`electron/backend/rag/indexing.cjs:1503-1522`
- **根因**：
  1. `bin/paperquay-mcp.cjs` 对 `handleMessage` 不追踪 Promise，`rl.on('close')` 立即 `closeService(); process.exit(0)`，直接截断管道/一次性客户端的异步回复并强杀 `enqueueExternalNote` 后台线程。
  2. MCP 调用 `createRagStore()` 时默认执行 `indexing.cleanupOrphanStaging(db)`，可删掉 Desktop 正在进行中的首次分阶段建库 `rag_index_staging` 数据。
- **修复方案**：
  1. `bin/paperquay-mcp.cjs` 维护 `inFlight = new Set()` 与写操作串行队列；`rl.on('close')` 先 `await Promise.allSettled(inFlight)` 并调用 `await service.drainBackgroundWork({ timeoutMs: 5000 })`（`noteEmbedding` 暴露 `drainExternalQueues()`）再关闭释放退出。
  2. `createRagStore` 新增 `skipOrphanStagingCleanup: true`（仅桌面主进程启动恢复时执行清理，MCP 与短生命周期 Worker 跳过），且 `cleanupOrphanStaging` 增加时间窗口保护（仅清理 `updated_at` 超过 1 小时无心跳的孤儿 staging）。
- **验收标准**：新增测试覆盖：① 管道送入异步 MCP 请求后立即关闭 stdin，服务端必须完整写出 JSON-RPC 响应再退出；② Desktop 写入 `rag_index_staging` 进行中时，MCP 打开 `createRagStore` 执行 `delete_papers` 或笔记写入不得删除该 staging 行。

#### C4. MCP 对 MinerU v1 / `middle.json` / `chart` 块解析与 PDF.js sidecar 叠加失效
- **级别**：`P1` ｜ **批次**：Batch 4 ｜ **证据口径**：源码核验
- **源码证据**：`electron/mcp/knowledgeMcpService.cjs:211-216, 245-255, 278-288, 324-325, 368-384, 564-579, 677-700, 3383-3385`
- **根因**：v1 `content_list.json` 无 `block.content` 字段导致 `applyMatchingPdfjsRepairPatch` 与 `read_paper_figure` 表格抽取失效；页级图块回退漏掉 `'chart'`；`middle.json` 未遍历 `para_blocks[].lines[].spans[]`；`flattenContentListBlocks` 与 `collectMineruOutline` 展开策略不一致导致 `blockId` 错位。
- **修复方案**：将 MinerU v1/v2/`middle.json` 的块标准化与 `blockId` 编址抽到零 `require()` 的 `src/shared/mineruBlockAdapter.cjs` 供桌面 `mineru.ts` 与 MCP 共用，修复 v1 sidecar 叠加、v1 表格正文抽取与 `chart` 类型匹配。
- **验收标准**：新增 v1 `content_list.json`（含 `pdfjs_repair_patch.json`、表格、`chart`）与 `middle.json` 回归用例，断言 MCP 与桌面产出的 `blockId`、修复后文本及表格文本一致。

#### C5. `readOnlyHint: true` 伪只读工具落盘与 `PAPERQUAY_MCP_EMBEDDING=off` 写路径绕过
- **级别**：`P1` ｜ **批次**：Batch 4 ｜ **证据口径**：源码核验
- **源码证据**：`electron/mcp/mcpTools.cjs:68, 88`、`electron/mcp/knowledgeMcpService.cjs:1665-1667, 3117-3119, 3152, 3274, 3564-3588`、`electron/backend/knowledgeGraphCommands.cjs:193-201, 312-351`、`electron/backend/noteEmbedding.cjs:185-225`
- **根因**：`list_categories` 走 RW `getLibraryStore()` 触发 WAL/迁移；`get_paper_graph_neighbors` 调 `listCustomRelations` 触发退休关系迁移写盘；`create_note`/`update_note` 调 `getLibraryStore()` 读标题且未检查 `PAPERQUAY_MCP_EMBEDDING=off` 直接外发 Embedding 请求。
- **修复方案**：`list_categories` 改走 `openReadOnlyDb` 只读查询；`listCustomRelations` 新增 `{ readOnly: true }` 模式禁止文件写入；`create_note`/`update_note` 查文献信息走只读查询；`noteEmbedding.enqueueExternalNote` 在入口检查 `PAPERQUAY_MCP_EMBEDDING`（忽略大小写与空白）。
- **验收标准**：对只读权限临时目录（或校验 mtime/文件列表）调用 `list_categories` 与 `get_paper_graph_neighbors`，断言 0 字节写入且不建库；设 `PAPERQUAY_MCP_EMBEDDING=off` 后调用 `create_note`/`update_note` 断言 0 次外部 Embedding 请求。

#### C6. 多译版 PDF 的 MCP Schema、行为、文档与 Skill 漂移
- **级别**：`P1` ｜ **批次**：Batch 4 ｜ **证据口径**：源码核验
- **源码证据**：`electron/mcp/knowledgeMcpService.cjs:2039-2046, 4266-4374`、`electron/backend/translatedPdfAttachments.cjs:113, 197, 248-255`、`electron/mcp/mcpTools.cjs:175, 1054, 1070-1089`、`docs/MCP_AGENT_INTEGRATION.md:31, 63-64`、`skills/paperquay-library-manage/SKILL.md:50-51`
- **根因**：`get_paper_details` 漏选 `attachments.language`；`attach_translated_pdf` 缺 `language` 参数、实际 append 却报 `replaced: true`、吞掉 `duplicate`；`remove_translated_pdf` 缺 `attachmentId` 且 `deletedFile` 无视实际删除结果硬返 `deleteFile !== false`。
- **修复方案**：补齐 `attachments.language` 返回、`attach_translated_pdf` 支持可选 `language` 并如实返回 `{ attached, duplicate, replaced: false }`、`remove_translated_pdf` 支持可选 `attachmentId` 并由 `translatedPdfAttachments.cjs` 返回真实的 `deletedFile` 布尔值；同步更新 `mcpTools.cjs` annotations/schema、`docs/MCP_AGENT_INTEGRATION.md` 与 `skills/paperquay-library-manage/SKILL.md`。
- **验收标准**：在 `tests/knowledgeMcp.test.ts` 与 `tests/mcpContract.test.ts` 增加多语种译版挂接、重复挂接、按 `attachmentId` 移除、非托管文件 `deletedFile: false` 断言。

#### C7. 多进程并发 TOCTOU、Linux 进程检测漏报与桌面端主进程缓存失步
- **级别**：`P1` ｜ **批次**：Batch 4 ｜ **证据口径**：源码核验
- **源码证据**：`electron/mcp/knowledgeMcpService.cjs:759, 2950-2959, 3619-3730, 3997-4026, 4280-4361`、`electron/backend/libraryDatabaseStore.cjs:1376-1384`、`electron/main.cjs:536-546`、`electron/backend/graphSnapshotCache.cjs:19, 66-90`、`electron/backend/libraryAttachmentAvailability.cjs:19-21`
- **根因**：`paperquay_sync_from_zotero` 重复文献分类更新用旧快照整行 `savePaper` 覆盖并发修改；`attach/removeTranslatedPdf` 在异步文件拷贝后覆写整数组 `attachments`；`manage_category(delete)` 在事务外算 `removeIds` 留孤儿子类；Linux `pgrep -x PaperQuay` 漏检小写 `paperquay`；Desktop `externalWriteWatcher` 未失效主进程 `graphSnapshotCache` 与 `attachmentAvailabilityCache`，且未通知阅读器/图谱工作区。
- **修复方案**：重复文献分类挂载与译版增删全部改走 `applyPaperChange` 原子读取并合入最新记录；`deleteCategoriesFromDb` 在事务内实时递归收集后代并校验全部版本；Linux 检测同时匹配 `paperquay` 与 `PaperQuay`；`externalWriteWatcher` 触发时同步调用 `invalidateAttachmentAvailability()` 与 `graphSnapshotCache.invalidate()`，并让图谱工作区订阅外部写入刷新。
- **验收标准**：新增并发编辑不丢字段、事务内新增子分类删父分类被冲突拦截、`externalWriteWatcher` 触发后主进程缓存立即失效的集成测试。

#### C8. 知识图谱/参考文献匹配双端漂移与 `mcpTools.cjs` Schema/JSON-RPC 缺陷
- **级别**：`P1` ｜ **批次**：Batch 4 ｜ **证据口径**：源码核验
- **源码证据**：`electron/mcp/knowledgeMcpService.cjs:1346-1377, 1516-1663, 2169, 2367`、`electron/mcp/mcpTools.cjs:65-103, 257-282, 963, 1218-1230, 1259-1313`
- **根因**：
  1. `get_paper_graph_neighbors` SQL 漏查 `unstructured` 列、`matchedByDoi` 误判、且调用 `listDocumentSimilarities` 未传活跃 `documentKeys` 导致已删/排除文献污染 ABTT 与 mutual-kNN；`list_paper_references` 用裸 `lower(doi)`/`lower(title)` 漏匹带前缀 DOI 与标点差异标题。
  2. `update_paper.year` 缺 `type`（严格校验器拒收）；`search_knowledge_base` 服务接受 `maxChunksPerPaper` 但 Schema 漏声明导致误报 `ignoredParameters`；JSON-RPC 批处理数组静默丢弃、`id: null` 误当通知、`params.arguments` 非普通对象未校验。
- **修复方案**：共享桌面端 `knowledgeGraphCommands` 的参考文献归一化与活跃 `documentKeys` 过滤逻辑；为 `update_paper.year` 补 `type: ['string', 'integer', 'null']`（或 `'string'` 兼容声明）、声明 `maxChunksPerPaper`；按 JSON-RPC 2.0 规范处理数组批请求、显式 `id: null` 报错 `-32600` 及非对象 `arguments` 返回 `-32602`；修正 `TOOL_ANNOTATIONS` 准确反映读写/破坏性语义。
- **验收标准**：扩展 `tests/mcpContract.test.ts` 与 `tests/knowledgeMcp.test.ts` 覆盖全量工具 Schema `type` 合法性、`maxChunksPerPaper` 无误报、JSON-RPC 边界用例及图谱排除文献不污染相似度。

#### C9. `sync-mcp-config.cjs --env-free` 生成死路径与 `mcp-doctor.cjs` 跳过存在性校验误报 `PASS`
- **级别**：`P1` ｜ **批次**：Batch 4 ｜ **证据口径**：源码核验 + 实测
- **源码证据**：`scripts/sync-mcp-config.cjs:48-91, 150-199`、`scripts/mcp-doctor.cjs:55, 68-122, 194-241`
- **根因**：`sync-mcp-config.cjs` 的 `--env-free` 生成 `<repoRoot>/paperquay-mcp.cmd|.sh`（仓库根不存在该文件，且该包装器仅适用于安装版布局）；`mcp-doctor.cjs:205` 在 `envFreeLauncher` 为真时直接跳过 `fs.existsSync`，把指向死路径的配置误判为 `PASS (source entry)`；另 `mcp-doctor` 的 TOML 解析破坏含 `#` 路径、不支持单引号字符串，且 SQLite 查询未传 `timeout`。
- **修复方案**：
  1. `sync-mcp-config.cjs --env-free` 必须定位真实安装版 `resources/paperquay-mcp/paperquay-mcp.cmd|.sh`（或接收 `--bundle-dir` 并校验文件存在，缺失则明确报错），同时为 Proma 配置补齐 `type: 'stdio'`、`enabled: true`、`--data-dir`。
  2. `mcp-doctor.cjs:205` 恢复对 `envFreeLauncher` 实际脚本路径的 `fs.existsSync` 校验（缺失标 `FAIL`），修复 TOML 单引号与路径内 `#` 解析，SQLite 打开加 `{ readOnly: true, timeout: 5000 }`。
- **验收标准**：更新 `tests/mcpDoctorAndSync.test.ts`：不存在的 `paperquay-mcp.cmd` 必须被 `mcp-doctor` 判 `FAIL`；`--init-proma --env-free` 无有效安装目录时拒绝写出死配置。

#### C10. MCP 次级查询、引用格式化与脚本细节偏差
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：源码核验
- **源码证据**：`electron/mcp/citationFormat.cjs:64-72, 116, 337-338`、`electron/mcp/knowledgeMcpService.cjs:961-965, 2452, 2480, 2575`、`scripts/sync-skills.cjs:151-173`、`scripts/bundle-mcp.cjs:75-81`
- **根因**：`citationFormat.cjs` 重名键从 `'c'` 起跳（漏 `'b'`）且超 24 个溢出成 `{`/`|`，显式 `citationKey` 未入 `usedKeys`，CSL-JSON 的 `institution` 覆盖 `publisher`；`search_notes(mode: 'auto')` 误发降级警告（与文档矛盾）；`search_papers(yearTo)` 将空串 `year=''` 转 `0` 误匹配；`read_paper_content` 检查不存在的 `rag_chunks.block_type` 列；`sync-skills.cjs` 仅哈希 `SKILL.md` 忽略子目录文件。
- **修复方案**：修复 `citationFormat.cjs` 采用 `a/b/c..z/aa..` 后缀并与 `src/utils/bibtex.ts` 共用逻辑；`search_notes` 仅在 `mode === 'hybrid'` 发降级警告；`yearTo` 增加 `TRIM(p.year) != '' AND CAST(p.year AS INTEGER) > 0`；移除无效 `block_type` 判空；`sync-skills.cjs` 递归哈希整个技能目录。
- **验收标准**：补齐对应单元测试并验证全部通过。

---

### 域 D：阅读器、RAG、解析/翻译管道与后端存储性能（D1–D7）

#### D1. `BlockViewer` 滚动重渲染雪崩、拖拽窗口单调扩张与高频计算抖动
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/blocks/BlockViewer.tsx:186-187, 400-402, 411-414, 462-469, 1506-1620`、`src/services/mineru.ts:1859-1902`、`src/features/blocks/blockViewerContent.tsx:1700-1702`、`src/features/reader/parseQuality.ts:38-40, 111-128`
- **根因**：
  1. `renderableBlocks` 在 `blockWindow` 每次滑动时重新调 `buildRenderableBlocks(windowedVisibleBlocks, mineruPath)` 分配全新对象，击穿 `areBlockItemPropsEqual` 的引用判等，滚过 1 块就重渲染全屏 30–120 块。
  2. 拖拽选区 `activeSelectionBlockRangeRef` 只做 `min/max` 扩张从不收缩；`isPointerSelectingRef` 重复注册 `pointerdown`/`mousedown` 却只监听 `mouseup`，`pointercancel`/窗外松手后永久卡死；`selectionchange` 逐像素跑 $O(\text{selected}\times\text{total})$ 的 `findIndex`。
  3. `assessMineruParseQuality` 同步执行全局 `matchAll` 数组展开（200k 字符创建 ~320k 对象）且二次调排版归一；`multiSelectPayload` 在 `original` 模式下随流式译文更新重复重算。
- **修复方案**：
  1. 用 `WeakMap<PositionedMineruBlock, Map<string, RenderableMineruBlock>>` 缓存单块渲染对象，保证同块同路径对象引用稳定，恢复 `memo(BlockItem)` 生效；
  2. 以当前实时选区首尾块更新 pinned 范围（而非单调并集），补监听 `pointercancel`/`blur` 解锁 `isPointerSelectingRef`，用 `blockId -> index` `Map` 将 `selectionchange` 降至 $O(\text{selected})$ 并用 `rAF` 节流；移除 `BlockViewer.tsx:186-187` 重复扫描；
  3. `parseQuality.ts` 改为计数循环（零 `matchAll` 数组分配），`multiSelectPayload` 按 `multiSelectSource` 决定是否依赖 `translations`。
- **验收标准**：新增 `BlockViewer` 虚拟窗口滚动渲染计数测试（滚过 1 块只挂载新增 1 块、既有块 0 重渲染）+ 选区收缩与 `pointercancel` 解锁测试 + `parseQuality` 基准用例。

#### D2. Local RAG 中止误写 60s 失败冷却、Worker 异步重入崩溃与 `appendScopeFilter` 排除反转
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`src/services/localRag.ts:306-313, 375-420`、`electron/backend/ragWorker.cjs:10-37`、`electron/shared/ragSearch.cjs:212-221`、`electron/backend/rag/retrieval.cjs:1048, 1110`、`electron/backend.cjs:64-107`
- **根因**：
  1. `ensurePreparedSourceIndexed` 抛出 `AbortError` 后被 `catch` 捕获，写入 SQLite `status='failed'` + 60s 冷却锁死，且 `embedRagChunks` 未透传 `signal`。
  2. `ragWorker.cjs` 的 `parentPort.on('message', async ...)` 无串行队列，`replaceWithSnapshot` 关库期间新消息重入报 `database is not open`。
  3. `ragSearch.cjs:212-221` 当 `documentKey` 在排除集且传 `sourceType` 时直接跳过排除；未传 `sourceType` 且 `excludeNotes=true` 时反拼 `c.source_type = 'note'`。
  4. `createUnavailableRagStore` 缺 `retrieveKeywordChunks`、`readDocumentPages` 等 6 个方法。
- **修复方案**：
  1. `localRag.ts:375` 优先判断 `error.name === 'AbortError' || input.signal?.aborted`，直接重抛不记失败缓存与冷却，并将 `signal` 透传给 `embedRagChunks`；
  2. `ragWorker.cjs` 引入 Promise 链串行队列保证单 Worker 内消息严格顺序执行；
  3. 重写 `appendScopeFilter` 的 `scopedKey` 排除逻辑：若 `scopedKey` 被排除且非笔记源则直接短路 `1 = 0`；在 `retrieval.cjs` 覆盖统计中对 `excludedDocumentKeys` 做 `native-library:` 别名展开；
  4. 补全 `createUnavailableRagStore` 与 `ragStore` 方法集合并加契约测试锁定一致。
- **验收标准**：新增测试验证：① 中止索引不写 `failed`/冷却；② Worker 并发调用 `replaceWithSnapshot` + 检索零崩溃；③ 排除文献在单篇检索返回 0 条且不泄漏笔记；④ `createUnavailableRagStore` 键集合与 `createRagStore` 100% 匹配。

#### D3. 表格翻译 MathML 正则不存在 `$2` 捕获组导致公式损坏
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`src/utils/tableTranslation.ts:546-547`
- **根因**：`<msup>`/`<msub>` 降级正则仅含 1 个捕获组 `([\s\S]*?)`，替换串写成 `'$1^$2'` / `'$1_$2'`，直接把字面 `$2` 输出进数学内容并提前截断 `$...$`。
- **修复方案**：改用结构化子元素提取（匹配两个直接 MathML 子节点 `<m...>`，类似紧邻第 540 行的 `<mfrac>` 处理器），提取为 `${base}^{${sup}}` / `${base}_{${sub}}`，无法解析时安全回退纯文本且绝不产生孤立 `$`。
- **验收标准**：在 `tests/tableTranslation.test.ts` 增加无 `<annotation>` 的 MathML `<msup>`/`<msub>` 表格翻译回归用例，断言输出无字面 `$2` 且 KaTeX 严格模式解析通过。

#### D4. 本地 PDF.js `U+FFFD` 修复与块裁剪缺陷（计数条不更新、内存泄漏、统计负值、误合并连字符）
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/reader/ReaderWorkspace.tsx:749-796`、`src/features/reader/hooks/useReaderDocument.ts:1013, 1609`、`src/features/reader/pdfjsBlockRepair.ts:59-106`、`src/shared/pdfjsBlockRepairCore.cjs:194-201, 351-372, 467-510`、`src/features/pdf/pdfBlockCrop.ts:202-248`
- **根因**：
  1. 后台 `pdfjs` 修复完成后未触发 `ReaderWorkspace` 刷新 `pdfjsRecoveredSlots`，提示条在会话内始终为 0。
  2. `pdfjsBlockRepair.ts` 与 `pdfBlockCrop.ts` 均漏调 `page.cleanup()`，后者还遗漏 `canvas.width = 0; canvas.height = 0`（每张高达 16 MB RGBA）；`pdfjsBlockRepair.ts` 中途取消仍发射局部补丁，且 `Promise.race` 败者缺 `.catch`。
  3. `pdfjsBlockRepairCore.cjs:467-510` 在 `if (owner < 0) continue` 之前累加 `recoveredSlots`，可双计并致 `unrecoveredSlots < 0`；坐标把基线 `py` 误作上界且 90° 旋转页字体高度混合矩阵列；`repairCoRepairText` 会把 `real time`、`two dimensional` 等常规词误合并为 `realtime`。
- **修复方案**：后台修复完成递增 `repairPatchRevision` 触发提示条重读；两处 PDF.js 用例在 `finally` 严格释放 `page.cleanup()` 与离屏 Canvas，取消后不发射半成品补丁并静默捕获超时残余 Promise；将统计递增移至 `owner >= 0` 确认生效后、修正 PDF 视口基线与旋转矩阵向量模长、收窄 `repairCoRepairText` 仅在原文确实存在行尾断词（非完整合法双词）时合并。
- **验收标准**：扩展 `tests/pdfjsBlockRepair.test.ts` 与新增裁剪清理测试，覆盖旋转页、跨 span 不出现负统计、`real time` 不误合并、以及 `page.cleanup()` / canvas 归零调用断言。

#### D5. 云端解析缺 `documentOpenGenerationRef` 守卫与 MinerU 重解析/分卷竞态
- **级别**：`P1` ｜ **批次**：Batch 3 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/reader/hooks/useReaderDocument.ts:1433-1633`、`src/features/reader/useReaderLibraryActions.ts:474, 503`、`electron/backend/mineruCacheCommands.cjs:107, 124-132, 344-410`、`electron/backend/mineruCommands.cjs:515, 556-594`
- **根因**：`runDocumentParse` 等待长达数分钟的云端解析后未复核 `documentOpenGenerationRef`，同标签切 PDF 后旧解析结果会覆盖新文档；`useReaderLibraryActions` 主线程重复 `JSON.parse` 两次；`prepareMineruCacheForReparse` 删 `content_list*.json` 前未备份，且 `repairedContentListSignatures` 无界缓存导致图片恢复后跳过修复；分卷工作目录仅用 `Date.now()` 同毫秒冲突且单卷失败不中止其余卷轮询。
- **修复方案**：`runDocumentParse` 入口捕获 `generation` 并在每次状态写回及 `applyMineruPages` 前校验一致；消除重复 JSON 解析；重解析前将所有将被删除文件纳入回滚备份目录并加 Windows `EBUSY/EPERM` 有界重试；`repairedContentListSignatures` 改有界 LRU 并把 `images/` 存在性纳入签名；分卷目录加随机 UUID 且接入共享 `AbortController` 任一分卷失败即停其余轮询。
- **验收标准**：扩展 `tests/documentOpenGeneration.test.ts` 覆盖云端解析完成前切 PDF 不覆盖新文档；新增分卷失败中止与重解析失败完整回滚测试。

#### D6. SQLite 并发 `busy_timeout`、向量表压缩事务安全与备份版本号/体积预估一致
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/backupImport.cjs:557`、`electron/backend/backupSources.cjs:197, 364, 387, 414`、`electron/backend/rag/schema.cjs:462-545`、`electron/backend/backupDatabaseWorker.cjs:80`
- **根因**：多处 `DatabaseSync` 缺 `timeout: 5000`；`compactVectorTable` 在事务外拷贝向量再切表，并发写入静默丢失且 `ROLLBACK` 缺异常保护；`backupDatabaseWorker` 对快照硬写 `PRAGMA user_version = 1`；`backupSources` 预估阶段要求 `ragStore.execution === 'worker'` 而导出不要求，进程内模式下预估为 0 字节导致磁盘预检失准。
- **修复方案**：所有 `DatabaseSync` 统一走 `openSqliteWithTimeout`（默认 `timeout: 5000`）；`compactVectorTable` 全过程包裹在 `BEGIN IMMEDIATE` 事务与安全 `try/rollback` 内；`backupDatabaseWorker` 保留源库原始 `user_version`；统一预估与导出的 RAG 快照能力判定条件。
- **验收标准**：新增 `compactVectorTable` 原子性、`user_version > 1` 备份往返保留与进程内 RAG 预估一致性单测。

#### D7. 主线程阻塞 I/O、无超时网络请求、无界缓存与批量删除共享文件残留
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/libraryCommands.cjs:323, 494, 549, 665-680`、`electron/backend/libraryCategories.cjs:36, 62, 93, 133`、`electron/backend/libraryMetadata.cjs:410, 496`、`electron/backend/mcpClientConfig.cjs:20-38, 66, 229, 236`、`electron/backend/utils.cjs:1150-1163`、`electron/backend/updateCommands.cjs:109`、`electron/backend/zoteroApi.cjs:57, 72, 91`、`electron/backend/fileCommands.cjs:284-316`、`electron/backend/aiCommands.cjs:450, 515`、`electron/backend/rag/indexing.cjs:677`
- **根因**：9+ 个轻量命令同步调用整库 `store.load()`；`mcp_get_client_config` 多次同步 `execFileSync` 卡主线程；`listOpenAiModels`/`fetchLatestRelease`/`zoteroApi` 无超时和响应体上限；批量导入 Crossref 无并发限制且回写未失效图谱缓存；`capture_system_screenshot` 同步轮询无并发锁；翻译限流忽略 `AbortSignal`；`staleTextIndexCache` 无界泄漏；`library_batch_delete_papers` 检查共享附件未剔除同批待删 ID 导致托管 PDF 孤儿残留。
- **修复方案**：轻量命令改为按需读 `loadSettings()` / 单条 `getPaper()` / 分类表；`mcpClientConfig` 探测异步化并缓存（打包态跳过开发期 Node 探测）；所有外网调用统一走 `httpIO` 超时与体积上限；Crossref 批量补全加并发池（并发 3）与图谱缓存失效；截图轮询加单实例锁与可取消；限流等待支持 `AbortSignal`；`staleTextIndexCache` 改 `WeakMap<DatabaseSync, Map>`；`library_batch_delete_papers` 排除同批 `paperIds` 再判共享附件。
- **验收标准**：补齐批量删共享附件清理测试、限流信号即时取消测试、网络超时单测及单命令不再触发全库 `load()` 断言。

---

### 域 E：设置、笔记、知识图谱、文库与 Design System / A11y / i18n（E1–E8）

#### E1. 密钥保存后缓存立即回退旧值 + 双设置窗口分裂与重复 IPC 写回
- **级别**：`P1` ｜ **批次**：Batch 5 ｜ **证据口径**：源码核验
- **源码证据**：`src/app/settings/appSettingsCache.ts:110-114, 264-304`、`src/services/modelPresets.ts:36-45`、`src/app/App.tsx:284-293`、`src/app/settings/AppSettingsWindow.tsx:21-58, 138-167`、`src/features/reader/readerPreferencesContent.tsx:564, 584-645, 1479-1492`、`src/features/reader/useReaderSettings.ts:540-582`
- **根因**：
  1. `runSecretsPatch()` 成功持久化后只更新 `canonical`，从未更新 `canonicalSecrets`，`finally` 移除 `pendingSecrets` 后 `recompute()` 用启动旧密钥覆盖内存缓存，导致 `noteDistill` / `blockReparse` 读到旧 Key 直至重启。
  2. Notes/Graph 打开缺笔记设置的 `AppSettingsWindow`，Library/Reader 打开超集 `ReaderPreferencesWindow`，且文案不一致；`useReaderSettings` 订阅外部变更未更新 `persistedSettingsRef`，随即触发冗余 IPC 写回。
- **修复方案**：
  1. `runSecretsPatch()` 成功落盘时将已确认的 `patch` 同步合入 `canonicalSecrets`（或由主进程返回受掩码版本并仅在 `result.ok` 合并），保证 `getAppSettingsSecretsSnapshot()` 实时反映新 Key；
  2. 按 **D4** 收敛双设置窗口为单一入口并支持按来源工作区定位初始分栏；同步外部变更时先更新 `persistedSettingsRef.current` 消除循环写回。
- **验收标准**：新增 `tests/appSettingsSingleStore.test.ts` 回归用例：保存新 API Key 后 `noteDistill` / `blockReparse` 立即读到新 Key 无需重启；外部 patch 设置后触发 0 次回声写回。

#### E2. `noteStore.updateNote` 永久冻结 `wordCount` 且部分更新致 `contentText` / FTS 失同步
- **级别**：`P1` ｜ **批次**：Batch 5 ｜ **证据口径**：源码核验
- **源码证据**：`electron/backend/noteStore.cjs:595-598, 647-650, 671-674, 1220`
- **根因**：`updateNote` 以 `{ ...existing, ...patch }` 调用 `normalizeNoteInput`，致使 `existing.wordCount`、`existing.contentText`、`existing.excerpt` 永远覆盖派生逻辑，未显式传入这三个字段的更新（含 Vault 导入和 MCP 局部更新）均停留在旧值并造成 `notes_fts` 失同步。
- **修复方案**：区分“本轮 `patch` 实际包含的字段”与 `existing`；当 `patch` 修改了 `content` / `contentJson` / `contentHtml` 而未显式传 `contentText` / `excerpt` / `wordCount` 时，强制由新正文重新派生三者并同步更新 `notes_fts`。
- **验收标准**：新增测试覆盖：① 仅 patch `contentJson` 更新正文后，`contentText`、`excerpt`、`wordCount` 与 `notes_fts` 搜索全部同步更新；② Vault 同步导入修改后字数准确变化。

#### E3. 笔记编辑器与侧栏高频交互及状态缺陷
- **级别**：`P1` ｜ **批次**：Batch 5 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/notes/NoteEditorToolbar.tsx:297-306`、`src/features/notes/noteEditorUtils.ts:777-799, 820-835`、`src/features/notes/NotesWorkspace.tsx:511, 916, 1192-1206, 1208-1255, 1521-1526, 1671-1676, 1939`、`src/features/notes/editor/extensions.tsx:514, 538`、`src/features/notes/NoteEditor.tsx:312, 353, 906`、`src/stores/useNotesStore.ts:97-101, 148, 158, 171`
- **根因**：工具栏「插入/更新参考文献列表」漏传 `note.anchors`；中文斜杠检索漏搜 `labelZh`/`descriptionZh` 导致 12 个内置命令中文搜不到；搜索命中被藏在折叠文件夹中且无激活 `#tag` 清除条；`papers` 只在首次激活加载一次永不随文库更新；右键删笔记无确认框；`[[` 空查询无上限全量渲染；保存完成无条件清 `liveDirty` 覆盖在途新输入；`useEditor` 切语言不刷新；`loadNotes` 瞬时失败清空列表；新建笔记排在置顶笔记上方；自身保存忽略 `sourceId` 触发重复全量拉取。
- **修复方案**：向 `NoteEditorToolbar` 透传 `anchors` 并传入 `extractNoteReferences`；`slashCommandItems` 纳入 `labelZh`/`descriptionZh`；搜索或标签过滤激活时自动切换平铺命中列表（或展开命中目录）并展示可点击清除的 `#tag` 徽标；订阅文库变更事件刷新 `papers`；右键删笔记统一经 `confirmAction` 二次确认；`[[` 建议截断前 12 条（补本地化 `${count}` 计数）；`NoteEditor` 用保存前 revision 比对后再清 `liveDirty` 并响应 locale 变更；`useNotesStore` 失败保留旧列表、修正置顶排序、用引用计数替代布尔 `saving`，过滤自身 `sourceId` 回声刷新。
- **验收标准**：补齐摘录卡工具栏插参考文献、中文 `/表格`/`/公式` 命中、搜索展开、删笔记确认、保存期继续打字保留 dirty 与 `papers` 联动刷新单测。

#### E4. 知识图谱筛选失配、保存按钮锁死、交互阻断与布局队列积压
- **级别**：`P1` ｜ **批次**：Batch 5 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/graph/GraphSidebar.tsx:567, 669-674`、`src/features/graph/graphPresentation.ts:632`、`electron/backend/knowledgeGraphCommands.cjs:1230-1238, 1692-1700`、`src/features/graph/KnowledgeGraphWorkspace.tsx:842-857, 1159, 1351-1384, 1632-1646, 1846, 1925-1941`、`src/features/graph/graphLayoutRunner.ts:185-208`
- **根因**：RAG 筛选选项写了 `value="indexing"`（后端为 `'pending'`）且缺 `'excluded'`（后端亦未按 `ragEnabled === false` 输出 `'excluded'`）；保存未改动自定义边后 `working: true` 永不复位；Facet 激活时面板锁死无法折叠；错误提示条无法关闭且与快捷关系条叠盖；外部跳「在图谱中查看」未清筛选可能落入空白画布；并发布局请求在单线程 Worker 排队叠加触发 30s 超时回退主线程；`graphSnapshotCache` 异步回填缺 generation 校验。
- **修复方案**：将选项值改为 `pending` 并补 `excluded`（同步后端映射 `ragEnabled === false -> 'excluded'`）；`saveEdgeEdit` 在 `finally` 复位 `working: false`；解除 Facet 强制展开锁；为错误条加关闭按钮并改为纵向堆叠不重叠；`OPEN_GRAPH_FOCUS_EVENT` 重置阻塞目标节点可见的 `facets`/`search`；Worker 布局在有新请求时终止或丢弃排队旧任务，清理 `setTimeout`；`graphSnapshotCache.set` 校验 `generation` 防止旧请求回填覆盖失效缓存。
- **验收标准**：补齐图谱 `pending`/`excluded` 筛选、无改动保存解锁、错误条关闭、外部跳转清筛选与缓存 generation 竞态单测。

#### E5. 文库降级提示断连、状态栏语义误导与批量/列表交互缺陷
- **级别**：`P1` ｜ **批次**：Batch 5 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/literature/LiteratureLibraryView.tsx:638, 728-780, 889-936, 1033-1035`、`src/features/literature/components/LiteraturePaperRow.tsx:261, 455-494`、`src/ui/menu.tsx:21-29, 144-171`、`src/features/literature/details/PaperDetailsStatusBar.tsx:66-67, 80, 144, 157, 205`、`src/features/literature/hooks/useBatchOperations.ts:188-191`、`src/features/literature/components/LiteraturePaperList.tsx:261-346`、`electron/backend/libraryCategories.cjs:114-121`
- **根因**：`ragStatusUnavailable` 未透传到 `LiteraturePaperList`；`Menu` 静默丢弃 `MenuItem.hint`；`PaperDetailsStatusBar` 把 `excluded`/`stale` 判为绿色成功态并绕过删索引确认对话框；`useBatchOperations` 批量排除计数漏掉 `'stale'`；切换分类/搜索/排序不重置虚拟列表 `scrollTop`；紧凑模式隐藏 `'excluded'` 指示；导出 Bib 菜单手写；`library_assign_paper_category` 未校验目标分类合法性。
- **修复方案**：透传 `ragStatusUnavailable`；`src/ui/menu.tsx` 支持渲染 `hint` 副文案；`PaperDetailsStatusBar` 将 `excluded` 改为中性灰态、`stale` 改为警示色态，并将排除操作路由到统一的二次确认回调；批量排除计数补入 `'stale'`；列表条件变化时将滚动容器归零；导出 Bib 改用 `src/ui/menu.tsx`；`library_assign_paper_category` 复用 `library_set_paper_categories` 分类存在性与系统分类校验。
- **验收标准**：新增状态栏排除确认、批量排除含 `stale` 计数、切换分类滚动归零、`Menu.hint` 渲染及非法分类 ID 拒绝单测。

#### E6. 全站浅色模式语义字色 WCAG AA 对比度达标与硬编码色彩清理
- **级别**：`P1` ｜ **批次**：Batch 5 ｜ **证据口径**：实测复算 + 源码核验
- **源码证据**：`src/app/index.css:12-64, 1576-1579`（实算 5 组 `< 4.5:1`）、25+ 处业务组件调用点、`LiteratureLibraryView.tsx:961, 969, 1063`、`LiteraturePaperList.tsx:842, 874`、`LiteratureCategorySidebar.tsx:368`、`LiteratureReadingTimeChart.tsx:54, 80, 88, 99`
- **根因**：浅色主题下 `--pq-success`（2.95:1）、`--pq-info`（3.27:1，用于全部笔记 `#tag`）、`--pq-danger`（4.14:1）、`--pq-text-faint` on `--pq-surface-3`（4.31:1）、`--pq-accent` on `--pq-accent-bg`/`surface-2`（4.48:1）均不满足 WCAG 2.1 AA；另有多处 `bg-white/*` / `dark:bg-white/*` 逃逸令牌守卫。
- **修复方案**：按 **D5** 升级浅色语义文字令牌至实算 `>= 4.5:1`（确保深色主题同样 `>= 4.5:1`），将零散 `bg-white/*` 替换为 `--pq-surface*` 语义令牌；扩展 `tests/uiContrast.test.ts` 与 `tests/uiDesignTokens.test.ts` 覆盖全部语义字色组合与 `bg-white/` 守卫。
- **验收标准**：`tests/uiContrast.test.ts` 实算全部浅/深语义字色对各背景表面 `>= 4.5:1` 且 `tests/uiDesignTokens.test.ts` 0 违规。

#### E7. 核心无障碍与双语缺失修复（双译版弹窗、图谱控件、v0.6.1 QA 控件）
- **级别**：`P1` ｜ **批次**：Batch 5 ｜ **证据口径**：源码核验
- **源码证据**：`src/features/literature/components/TranslatedPdfLanguageBatchDialog.tsx:40-79`、`src/features/literature/components/TranslatedPdfLanguageConfirmDialog.tsx:35-50`、`src/features/graph/GraphSidebar.tsx:226, 243-276, 327, 342, 366, 510, 714, 948-984, 1096-1128`、`src/features/graph/GraphInspector.tsx:113-133, 478-490`、`src/features/graph/KnowledgeGraphWorkspace.tsx:1861-1914`、`src/features/reader/assistantSidebarChat.tsx:1063, 3152-3194`
- **根因**：两个译版语言弹窗全硬编码中文、表单缺 label 且 `ConfirmDialog` 吞异常；Graph 8 个滑块无 `<label>`/`aria-label`、7 个图标按钮无 `aria-label`、多处 `outline-none` 移除键盘焦点环、右键菜单手写未复用 `Menu` 且未禁用非文献节点的加关系项；v0.6.1 多轮/范围切换组缺 `role="group"`/`aria-pressed` 且 `{step.hitCount} hits` 硬编码英文。
- **修复方案**：为两个译版弹窗接入 `useLocaleText`、补表单可访问名与错误提示，纳入 i18n 守卫；为 Graph 全部滑块/输入框/图标按钮/Tab 补齐 ARIA 语义，去掉裸 `outline-none` 改用 `.pq-input` / `focus-visible` 焦点环，右键菜单改走 `src/ui/menu.tsx` 并按节点类型禁用不合法动作；为 QA 检索切换组补齐 ARIA 与双语文案。
- **验收标准**：扩展 `tests/uiA11yI18n.test.ts` 与 `axe` 扫描（展开 Graph 折叠面板 + 双语切换 `en-US`）达到 0 violations。

#### E8. 全局中文 IME 守卫、UI 原语细节与次级文案/导航收敛
- **级别**：`P2` ｜ **批次**：Batch 5 ｜ **证据口径**：源码核验
- **源码证据**：`src/ui/commandPalette.tsx:90-97, 130`、`src/ui/textInputDialog.tsx:96-101`、`src/ui/dialog.tsx:45-52, 159`、`src/ui/commands.ts:151-178`、`src/app/App.tsx:117-128, 309`、`src/features/literature/components/LiteraturePaperDetails.tsx:167-170`、`src/features/notes/NoteEditorToolbar.tsx:73-89, 266, 402-500`、`src/features/notes/NotesWorkspace.tsx:286, 628-642, 1879`、`src/features/notes/NotesGraphView.tsx:185-209`、`src/features/notes/noteEditorUtils.ts:425-428`、`src/features/blocks/BlockViewer.tsx:1735`、`src/features/pdf/PdfViewer.tsx:379, 389`、`src/features/pdf/hooks/usePdfAnnotations.ts:182, 190-191, 334`、`src/features/pdf/hooks/usePdfDocumentLifecycle.ts:222`
- **根因**：5 处 `Enter` 处理缺 `e.nativeEvent.isComposing` 守卫（中文输入法回车误提交）；`Dialog` 焦点陷阱未排除非 button 的 `tabindex="-1"` 与隐藏元素；`CommandPalette` 占位符过度承诺搜索文献/笔记且含拼写错误 `'bijij'`；`useGlobalShortcuts` 硬编码仅分派 3 个键；`WorkspaceErrorBoundary` 与若干 reader/pdf/blocks 提示残余单语硬编码；`NotesWorkspace` 嵌套 `<main>`、工具栏缺 `aria-label`/点外关闭、大纲条目不可点击、笔记图谱 SVG 节点不可键盘聚焦。
- **修复方案**：抽出公共 `isImeComposing(event)` 应用于 5 处输入框；修复 `Dialog` 可聚焦选择器与隐藏元素过滤；修正 `CommandPalette` 占位符与拼写、让 `useGlobalShortcuts` 动态分派注册命令；清理残余单语文案与嵌套 `<main>`；为笔记工具栏弹窗补 click-outside/Escape、大纲补滚动定位跳转、笔记图谱补键盘焦点支持。
- **验收标准**：新增 IME `isComposing: true` 阻断提交单测、残余单语守卫断言与 `Dialog` 焦点陷阱边界测试。

---

### 域 F：架构拆分、工程门禁、测试 CI 与打包发布卫生（F1–F6）

#### F1. 核心 God Modules 按领域拆分与双端重复代码收敛
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：实测复算 + 源码核验
- **源码证据**：`electron/mcp/knowledgeMcpService.cjs`（4,388 行）、`src/features/reader/assistantSidebarChat.tsx`（3,541 行）、`src/features/reader/hooks/useReaderQa.ts`（2,651 行）、`src/features/reader/readerPreferencesContent.tsx`（2,456 行）、`src/features/reader/readerRag.ts`（2,096 行）、`src/utils/markdown.ts`（2,052 行）、`src/features/blocks/BlockViewer.tsx`（2,006 行）、`electron/backend/utils.cjs`（1,991 行）；重复代码：`typographyNormalize.cjs` vs `ragQueryUtils.cjs:39-179`（~140 行）、HTML/MathML 解码三处重复、`hasActiveTextSelection` 三处重复、`formatCompactCharCount` 两处重复、`assertRecordVersion`/`loadSqliteVec`/`comparablePath` 多处重复。
- **修复方案**（严格保持外部导出与行为兼容，配结构回归测试）：
  1. `knowledgeMcpService.cjs` 拆分为 `electron/mcp/domains/{papers,notes,rag,graph,zotero,mineru}.cjs` + 薄协调门面（≤500 行），同时让 MCP 直接复用 `electron/backend` 与 `src/shared` 域模块，从根源消灭双端漂移；
  2. `assistantSidebarChat.tsx` 拆出 `RetrievalTraceBlock`、`ChatMessageRow`、`HtmlAnswerFrame`、`QaComposerBar`；`useReaderQa.ts` 拆出 `useQaSessions`、`useQaStreaming`、`useQaCitations`；
  3. `electron/backend/utils.cjs` 拆出 `openAiTransport.cjs`、`sseStreamParser.cjs`、`zipExtractor.cjs`；
  4. 收敛上述 6 组重复工具至 `src/shared/` 与 `electron/shared/` 单一真源。
- **验收标准**：目标文件单文件控制在 800 行以内，所有既有单测与新增结构守卫全绿，行为零回退。

#### F2. `checkJs` 类型门禁清债与防回潮机制
- **级别**：`P2` ｜ **批次**：Batch 6（防回潮门禁前置随 Batch 4 落地） ｜ **证据口径**：实测复算
- **源码证据**：`tsconfig.checkjs.json`（44/106 `electron+bin`）、`tsconfig.tests.mjs.json`（24/66 `tests/**/*.mjs`）、`tsconfig.electron.json`（`strict: false`）、`docs/typecheck-backlog.md`（已滞后：记录 308 实测 344；误将 `qaAgenticLoop.cjs` 19、`qaRetrievalToolbox.cjs` 7、`qaRetrievalToolbox.test.mjs` 34 标为 0 诊断）
- **修复方案**：
  1. 立即重扫并刷新 `docs/typecheck-backlog.md`，按 **D6** 在 `tests/checkjsAllowlist.test.mjs` 强制要求任何新增 `.cjs`/`.mjs` 必须进入对应 tsconfig（禁止扩大存量债）；
  2. 先清零 v0.6.1 回潮文件（`qaAgenticLoop.cjs`、`qaRetrievalToolbox.cjs`、`qaRetrievalToolbox.test.mjs`、`openAiToolCallingCompat.test.mjs`）纳入白名单；
  3. 分批按诊断数从少到多清零剩余 1–10 诊断文件（约 30 个），并在 `F1` 拆分 `knowledgeMcpService.cjs` 时直接做到拆分后子模块 0 诊断全量入闸；
  4. 清零后评估分模块开启 `strictNullChecks: true`。
- **验收标准**：`electron+bin` `checkJs` 覆盖率从 41.5% 提升至 ≥90%（核心路径 100%），`docs/typecheck-backlog.md` 与内存态 TS API 复算 100% 吻合。

#### F3. 清零 184 条 `react-hooks/exhaustive-deps` 告警并收紧 ESLint 门禁
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：实测复算
- **源码证据**：`package.json:30`（`--max-warnings 206`）、`src/features/reader/hooks/useReaderDocument.ts`（32）、`src/features/reader/DocumentReaderTab.tsx`（29）、`src/features/reader/hooks/useReaderNotes.ts`（19）、`src/features/pdf/hooks/usePdfScrollRestore.ts`（16）、`src/features/reader/hooks/useReaderSummary.ts`（10）、`src/ui/menu.tsx`（1）等共 184 条。
- **修复方案**：
  1. 改造 Batch 6 遗留的 `useEffect(hook.effect_xxx, [...])` 壳内转调模式（ESLint 无法静态分析具名函数属性依赖，直接产生 29 条告警），将 effect 正常归位至各自领域 hook 并用稳定 ref / `useStableCallback` 显式管理顺序与依赖；
  2. 逐文件审计并修复其余 155 条依赖遗漏（顺带清除真实闭包陈旧隐患，如 `src/ui/menu.tsx:105`、`NotesWorkspace.tsx` 缺 `l`），每清一批即同步下调 `package.json` 的 `--max-warnings` 棘轮阈值直至 `0`。
- **验收标准**：`npm run lint` 在 `--max-warnings 0` 下 0 error / 0 warning 通过，且 `tests/documentReaderHooks.test.ts` 与全套回归通过。

#### F4. 测试稳定性、CI 质量门禁补齐与本地产物/Skills 同步
- **级别**：`P1` ｜ **批次**：Batch 4 ｜ **证据口径**：实测 + 源码核验
- **源码证据**：`tests/noteVaultPerf.test.ts:98-121, 152-172`、`tests/mcpContract.test.ts:442-448`、`.github/workflows/build.yml:33-48`、`.github/workflows/release.yml:128-208`、`tests/axeAudit.test.mjs:156`、`tests/support/installerSmoke.mjs`、`packaging/mcp/bundle-manifest.json`（停留在 `v0.6.1`）
- **根因**：`noteVaultPerf.test.ts` 16ms/24ms 硬时间阈值在默认并行 `npm test` 下持续抖动；`mcpContract.test.ts:446` 仍含条件 `t.skip`；CI 缺少 `mcp:doctor`、文档版本/工具数头校验、`axe` 与 Electron UI 冒烟；`npm run build` 在 CI 中于 `npm run typecheck` 后重复执行第二遍 `typecheck`；本机 `packaging/mcp` 与两处 agent skills 失步。
- **修复方案**：
  1. `noteVaultPerf.test.ts` 默认并行模式改为验证结构性让出指标（`setImmediate` 切片次数与单切片处理文件数上限），真实事件循环毫秒延迟断言归入 `PAPERQUAY_PERF=1` 独立串行基准，根治默认 `npm test` 随机抖动；
  2. 验证并移除 `tests/mcpContract.test.ts:446` 过时 `t.skip`，改为无条件硬断言；
  3. 在 `build.yml` 与 `release.yml` 增加：`npm run mcp:bundle` + `node scripts/mcp-doctor.cjs --ci`（校验源码图、文档版本头与工具数，忽略本机用户配置）、基于隔离目录的 Electron headless 冒烟（含双语 `axe` 扫描）；去除重复 `typecheck` 调用（拆 `vite:build` 供 CI 复用）；
  4. 同步重打 `packaging/mcp` 至 `v0.6.2` 并执行 `npm run skills:sync`。
- **验收标准**：`npm test` 连续 3 次默认并发 0 失败 0 偶发；CI 新增门禁在本地与 GitHub Actions 绿灯通过；`npm run mcp:doctor` 与 `npm run skills:check` 零 warn。

#### F5. 打包瘦身、死模块清理与仓库卫生
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：源码核验 + 实测
- **源码证据**：`package.json:43`（`sql.js`）、`electron/packagingDependencies.cjs:21, 30, 282-299`、`scripts/bundle-mcp.cjs:47-50`、`electron/afterPack.cjs:118, 170-179`、`electron/mcpBundleManifest.cjs:177`；死模块：`src/services/noteSystemPages.ts`、`src/services/noteAggregation.ts`、`src/services/readerConfig.ts`、`src/services/ipcCommands.ts`；8 个残留 detached worktree 与已合并本地分支。
- **修复方案**：
  1. 按 **D8** 彻底移除 `sql.js` 及 `sql-wasm.wasm` 打包配置；
  2. `electron/afterPack.cjs:170-179` 在 `asar: true` 且 `app.asar` 读取失败时改为硬抛错终止打包，不再静默回退 `resources/app`；
  3. 确认无外部依赖后删除 4 个仅测试引用的死生产模块（或其测试迁至实际现役模块，并将 `tests/rendererDeadModules.test.mjs` 扫描范围扩展至 `src/services/`）；
  4. 在独立清理步骤中提示/清理 8 个孤儿 worktree 与已合并旧分支（遵循 git 操作授权纪律）。
- **验收标准**：`electron:build` 与 `mcp:bundle` 产物体积下降且 `tests/packagingDependencies.test.mjs`、`tests/afterPackIntegrity.test.mjs` 全绿；`src/services/` 0 孤立死模块。

#### F6. 既定未闭环实机验收与 `mineru-chunks` 升级决策收口
- **级别**：`P2` ｜ **批次**：Batch 6 ｜ **证据口径**：变更记录与计划文档核验
- **源码证据**：`CHANGELOG.md:88, 98, 126`、`docs/changes/2026-12-04-settings-ui-hierarchy-refactor.md:35`、`docs/changes/2026-12-07-sidechat-input-lock-and-figure-drag-to-note.md:23`、`docs/changes/2026-12-08-batch4-pdfjs-cache-and-typography-cleanup.md:68`、`docs/plans/2026-12-10-reader-selection-copy-and-distill-length-limit-plan.md:383`
- **现状**：`v0.5.7–v0.6.2` 连续 5 个版本均记录“尚未在打包后的 Windows 安装版窗口完成实机目视/交互抽检”；同时 `v0.6.0` 修复后 `MINERU_RAG_EXTRACTOR_VERSION` 暂留在 `v6`，已就绪旧索引未刷新。
- **修复方案**：
  1. 在 Batch 1–5 落地并打包安装版后，基于隔离用户数据目录（`--user-data-dir`）执行一次完整的 Windows 打包实机验收清单（见第 4 节），覆盖 8 项核心交互场景与浅/深主题截图抽检；
  2. 按 **D7** 在文库/设置提供显式的「按解析更新批量刷新受影响 RAG 索引」入口，不静默触发远程重算。
- **验收标准**：产出带版本 SHA-256、隔离目录实测日志与脱敏截图的《Windows 打包版综合验收报告》，归档至 `docs/changes/`。

---

## 3. 分批实施排期与验收矩阵

| 批次 | 包含编号（共 44 项） | 预估工作量 | 主要改动边界 | 退出门禁（Exit Gate） |
| --- | --- | --- | --- | --- |
| **Batch 1**（P0 止血） | `A1, A2, B1, C1, C2, C3`（6 项） | 1–2 天 | `pathPolicy.cjs`、`backupImport.cjs`、`noteVault.cjs`、`noteCommands.cjs`、`useReaderQa.ts`、`qaRetrievalToolbox.cjs`、`paperIdentity.cjs`、`noteSearch.cjs`、`noteStore.cjs`、`knowledgeMcpService.cjs`、`bin/paperquay-mcp.cjs`、`ragStore.cjs` | 新增 6 组 P0 专项回归用例全绿 + 负向安全测试全拒 + `npm run check` 全绿 |
| **Batch 2**（v0.6.x 核心回归） | `B2, B3, B4, B5`（4 项） | 2 天 | `qa.ts`、`useReaderQa.ts`、`useReaderQaStore.ts`、`assistantSidebarChat.tsx`、`qaAgenticLoop.cjs`、`utils.cjs`、`qaPrompt.cjs`、`readerRag.ts`、`aiCommands.cjs`、`tokenBudget.cjs`、`noteDistill.ts`、`useReaderNotes.ts`、`NoteDistillPreviewPanel.tsx` | 多轮 QA 流式/中止/协议测试、100k 选区预算测试、Map-Reduce 取消与僵尸请求测试全绿 |
| **Batch 3**（阅读器性能 · 解析/RAG · 主进程加固） | `A3, A4, A5, A6, D1, D2, D3, D4, D5`（9 项） | 2–3 天 | `zoteroCommands.cjs`、`fileCommands.cjs`、`mineruCacheCommands.cjs`、`mineruCommands.cjs`、`backupCommands.cjs`、`retainPdfIntegration.cjs`、`main.cjs`、`BlockViewer.tsx`、`localRag.ts`、`ragWorker.cjs`、`ragSearch.cjs`、`tableTranslation.ts`、`pdfjsBlockRepair*`、`pdfBlockCrop.ts`、`useReaderDocument.ts` | `BlockViewer` 滚动 0 冗余重渲染测试、RAG 中止/并发测试、ZIP 炸弹/SSRF/Zotero/RetainPDF 单测全绿 |
| **Batch 4**（MCP 契约 · 并发 · CI 门禁） | `C4, C5, C6, C7, C8, C9, F4`（7 项） | 2 天 | `mineruBlockAdapter.cjs`、`knowledgeMcpService.cjs`、`mcpTools.cjs`、`translatedPdfAttachments.cjs`、`noteEmbedding.cjs`、`externalWriteWatch.cjs`、`scripts/{sync-mcp-config,mcp-doctor}.cjs`、`.github/workflows/{build,release}.yml`、`tests/noteVaultPerf.test.ts`、`skills/` | `mcp:doctor` / `skills:check` 0 warn、只读工具 0 写入、JSON-RPC/Schema 合规、CI 新门禁全绿、`npm test` 连续 3 轮 0 抖动 |
| **Batch 5**（四工作区 UX · 对比度 · A11y/i18n） | `E1, E2, E3, E4, E5, E6, E7, E8`（8 项） | 2–3 天 | `appSettingsCache.ts`、`App.tsx`、`useReaderSettings.ts`、`noteStore.cjs`、`src/features/{notes,graph,literature}/**`、`src/ui/**`、`src/app/index.css` | 浅/深全套语义令牌对比度 `>= 4.5:1`、中英双语 `axe` 0 violations（含展开面板与弹窗）、密钥即改即效、字数/FTS/图谱/状态栏回归全绿 |
| **Batch 6**（架构拆分 · 类型/Lint 清债 · 终验） | `A7, B6, C10, D6, D7, F1, F2, F3, F5, F6`（10 项） | 3–5 天 | `knowledgeMcpService.cjs` 与前端巨文件拆分、`tsconfig.checkjs.json`、`eslint.config.js`、`package.json`、`afterPack.cjs`、`qaSessionStore.cjs`、`localPdfProtocol.cjs`、自适应 QA Batch 4 | `npm run lint`（`--max-warnings 0`）全绿、`checkJs` 核心 100% 覆盖、移出 `sql.js`、4 死模块清理、完成 Windows 打包安装版综合实机验收报告 |

---

## 4. 综合验证与实机验收协议

### 4.1 自动化回归标准（每批必跑）
1. **单测真实性校验**：每条 P0/P1 修复必须包含“在修复前代码上必然失败、修复后稳定通过”的针对性回归测试，禁止用弱断言凑通过率。
2. **全量机械门禁**：每批收口依次执行 `npm run lint` → `npm run typecheck` → `npm run build` → `npm test` → `npm run mcp:bundle` → `npm run mcp:doctor` → `npm run skills:check` → `git diff --check`。
3. **只读独立复核**：每批实现结束后安排独立只读 verifier 逐条核对源码证据、边界条件与测试真实性，并留存变更记录至 `docs/changes/`。

### 4.2 Windows 打包安装版实机验收清单（解决 `F6` 积压）
在全新隔离 `--user-data-dir` 与合成测试文库下启动打包后的 `PaperQuay` 安装版窗口，逐项目视与交互验收并留存脱敏截图：
1. **安全与设置**：首次保存新 API Key 后立即触发摘录提炼与块重析验证即时生效；单设置窗口从 4 个工作区 `Ctrl+,` 均可打开并定位正确分栏。
2. **阅读器解析与修复**：打开含 `U+FFFD`/PUA/UCS-2/`ff` 掉字的代表文献，验证后台 PDF.js 修复后提示条恢复计数即时刷新、残余坏 CMap 逐块重析可取消、设置页冗余缓存清理 `dryRun` 与执行闭环正常。
3. **跨屏划选与提炼**：在长篇论文跨 3 屏向下拖选再回缩、按 `Ctrl+C` 校验公式/表格无损、选中 30 块执行 Map-Reduce 提炼中途取消（确认后台停止发请求）及完整保存后检查锚点展开滚动与字数统计。
4. **自适应多轮 QA**：选定 2 篇文献开启多轮检索验证工具命中与范围隔离；触发 `draft_text_to_step` 后中途停止验证落库无第 1 轮残影；切会话验证历史消息溯源不被覆盖。
5. **文库与图谱**：大文库舒适/紧凑切换滚动与拖拽排序；详情状态栏排除 RAG 触发确认框；图谱筛选 `pending`/`excluded`、无改动保存自定义边不锁死、右键菜单键盘操作正常。
6. **笔记与 Vault**：中文 `/表格`/`/公式` 命中、摘录卡工具栏插参考文献列表、Vault 双向冲突连续同步 3 次无翻倍、删笔记弹确认框。
7. **MCP 并发与跨端互通**：桌面运行态同时由外部 Agent 调用 `list_annotations`、`get_paper_outline`（含桌面手改）、`list_categories`（0 写入）、`create_note`（`EMBEDDING=off` 0 外发）与管道短连接退出验证响应完整。
8. **浅/深双主题与中/英双语目视**：核对 `#tag`、错误条、成功/警示提示、双译版弹窗与图谱折叠面板在浅/深主题下的可读性与对比度。

---

## 5. 附录：44 项治理清单速查表

| 编号 | 级别 | 域 | 一句话摘要 | 目标批次 |
| --- | :---: | :---: | --- | :---: |
| `A1` | P0 | 安全 | `pathPolicy` 移出 `dataDir` 写根并封堵 `restore-summary.json` 删目录提权链 | Batch 1 |
| `A2` | P0 | 安全/数据 | Notes Vault 接入 `pathPolicy`、防 `.paperquay-vault.json` 路径穿越、修 `2^N` 冲突风暴与加互斥锁 | Batch 1 |
| `A3` | P1 | 安全/功能 | `zoteroCommands` `await` 本地条目后再执行 `approveLocalPdfs` | Batch 3 |
| `A4` | P1 | 安全 | `readZipWithAdm` 校验真实解压字节 + 备份导出授权 + 远程下载防 SSRF | Batch 3 |
| `A5` | P1 | 稳定 | RetainPDF `spawn` 补 `error` 监听与 `startTranslation` 锁 + 恢复锁失败中止 `whenReady` | Batch 3 |
| `A6` | P1 | 安全 | 统一 `reveal_path`/`mineruCacheCommands`/`mineruCommands`/`approve-read-paths` 路径校验 | Batch 3 |
| `A7` | P2 | 安全/协议 | `localPdfProtocol` Range 越界 `416` 与 `URIError` 捕获 + `HtmlAnswerFrame` 清理与净化 | Batch 6 |
| `B1` | P0 | QA | 补传 `allowedPaperIds` 修复自适应多轮 QA `selected` 模式 100% 失效 | Batch 1 |
| `B2` | P1 | QA | 修 `qa.ts` `draft_text_to_step` 缓冲未清 + Tab 检索态按会话/消息分片隔离 | Batch 2 |
| `B3` | P1 | QA/协议 | 修 `qaAgenticLoop` 收尾轮越界/400/吞回答 + `qaRetrievalToolbox` + 双协议 `tool_calls` 合并 | Batch 2 |
| `B4` | P1 | 选区/性能 | 为 500k 选区的 Embedding/QA/翻译/预览/`localStorage` 下游建立独立护栏 | Batch 2 |
| `B5` | P1 | 提炼 | Map-Reduce 补取消 IPC、修并发僵尸请求/双击重存/过期闭包/多轮 Reduce/孤立 `$$` | Batch 2 |
| `B6` | P2 | QA/路线 | 修 `qaSessionStore` 边缘缺陷与删文孤儿会话 + 落地自适应 QA Batch 4 | Batch 6 |
| `C1` | P0 | MCP | 统一 `native-library:` 前缀双匹配，打通桌面与 MCP 批注/笔记/Brief/RAG | Batch 1 |
| `C2` | P0 | MCP | 修正 MCP `parse-edits` 哈希键为 `cacheDir` 并接入 `read_paper_figure` | Batch 1 |
| `C3` | P0 | MCP/并发 | `paperquay-mcp` 优雅等待在途请求/Worker 退出 + MCP 禁用误删活跃 RAG staging | Batch 1 |
| `C4` | P1 | MCP | 共享 MinerU v1/v2/`middle.json` 适配层，修复 MCP sidecar 叠加与表格/`chart` 解析 | Batch 4 |
| `C5` | P1 | MCP | 消除 `list_categories`/`get_paper_graph_neighbors` 伪只读落盘 + 写路径遵守 `EMBEDDING=off` | Batch 4 |
| `C6` | P1 | MCP | 对齐多译版 PDF 的 `language`/`attachmentId`/真实 `replaced` 与 `deletedFile` 返回 | Batch 4 |
| `C7` | P1 | MCP/并发 | 修 Zotero/导入/删分类/译版 TOCTOU、Linux 进程检测与桌面主进程缓存外部失效 | Batch 4 |
| `C8` | P1 | MCP | 对齐图谱/参考文献匹配逻辑并修复 `mcpTools.cjs` Schema 与 JSON-RPC 2.0 边界 | Batch 4 |
| `C9` | P1 | MCP/运维 | 修复 `sync-mcp-config --env-free` 死路径与 `mcp-doctor` 跳过存在性误报 `PASS` | Batch 4 |
| `C10` | P2 | MCP | 修 `citationFormat` 键碰撞/CSL 字段、`search_notes(auto)`、`yearTo` 与 `sync-skills` 哈希 | Batch 6 |
| `D1` | P1 | 性能 | 缓存 `BlockViewer` `renderableBlocks` 恢复 `memo` + 修拖拽窗口/卡死与 `parseQuality` 分配 | Batch 3 |
| `D2` | P1 | RAG | 修 `localRag` 中止误判冷却、`ragWorker` 串行队列、`ragSearch` 排除反转与降级桩方法 | Batch 3 |
| `D3` | P1 | 解析/翻译 | 修 `tableTranslation.ts` MathML `<msup>`/`<msub>` 不存在 `$2` 破坏公式 | Batch 3 |
| `D4` | P1 | 解析/内存 | 修 PDF.js 计数条刷新、`page.cleanup()`/Canvas 泄漏、负统计、旋转几何与误合并连字符 | Batch 3 |
| `D5` | P1 | 阅读器/解析 | 云端解析补 `documentOpenGenerationRef` 守卫 + MinerU 重解析回滚备份与分卷并发 | Batch 3 |
| `D6` | P2 | 存储/备份 | 统一 SQLite `busy_timeout`、事务内向量表压缩、保留 `user_version` 与对齐 RAG 预估 | Batch 6 |
| `D7` | P2 | 性能/资源 | 消除轻量命令整库 `store.load()`、异步化探测、补外网超时/并发上限与清孤儿共享 PDF | Batch 6 |
| `E1` | P1 | 设置 | 修 `appSettingsCache` 密钥缓存回退 + 收敛双设置窗口与消除循环写回 | Batch 5 |
| `E2` | P1 | 笔记 | 修 `noteStore.updateNote` 冻结 `wordCount` 与部分更新 `contentText`/FTS 失同步 | Batch 5 |
| `E3` | P1 | 笔记 | 修工具栏漏 `anchors`、中文斜杠检索、折叠藏命中、删笔记确认、`[[` 截断与文库刷新 | Batch 5 |
| `E4` | P1 | 图谱 | 修 `indexing`/`pending` 失配与缺 `excluded`、保存锁死、Facet 折叠、错误条与 Worker 队列 | Batch 5 |
| `E5` | P1 | 文库 | 透传 `ragStatusUnavailable`、渲染 `Menu.hint`、修状态栏绿态与绕过排除确认、滚动归零 | Batch 5 |
| `E6` | P1 | UI/对比度 | 浅色语义字色令牌全面升至 WCAG AA `>= 4.5:1` 并清零逃逸 `bg-white/*` | Batch 5 |
| `E7` | P1 | A11y/i18n | 双译版弹窗双语化、Graph 滑块/焦点环/菜单组件化、v0.6.1 QA 控件 ARIA 与双语补齐 | Batch 5 |
| `E8` | P2 | UX/原语 | 全局 5 处中文 IME 守卫、`Dialog` 焦点陷阱、命令面板与残余单语/嵌套 `<main>` 清理 | Batch 5 |
| `F1` | P2 | 架构 | 拆分 `knowledgeMcpService.cjs` 等超大 God Modules 并收敛 6 组重复工具 | Batch 6 |
| `F2` | P2 | 类型安全 | 刷新 `typecheck-backlog.md`、立新文件入闸守卫、分批提升 `checkJs` 至 ≥90% | Batch 6 |
| `F3` | P2 | 代码质量 | 清零 184 条 `react-hooks/exhaustive-deps` 告警并收紧 `--max-warnings 0` | Batch 6 |
| `F4` | P1 | 测试/CI | 治本 `noteVaultPerf` 抖动、清 `mcpContract` skip、CI 接入 `mcp:doctor`/冒烟/`axe`、同步本地产物 | Batch 4 |
| `F5` | P2 | 打包/卫生 | 移除零调用 `sql.js`/`sql-wasm.wasm`、`afterPack` 硬失败、删 4 死模块与清 worktree | Batch 6 |
| `F6` | P2 | 验收 | 完成 `v0.5.7–v0.6.2` Windows 安装版综合实机验收与 `mineru-chunks` 刷新入口 | Batch 6 |
