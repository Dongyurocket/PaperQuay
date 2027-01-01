# PaperQuay 全栈审计整改、学术视觉重塑与 Phase 5 架构去债实施记录

> **当前状态**：**已全部完成并通过最终独立复审签收（Codex Round 8 最终结论：PASS · 0 P0 / 0 P1 / 0 P2）**。已完成首轮实施、Phase 5 全部架构去债以及 Round 2–Round 8 连续独立红队复审检出的全部问题修复与加固，并通过全仓静态/构建/打包/体检/测试门禁、隔离 Electron 48 视图 + 24 组硬断言 CDP 几何验收与 `verify:desktop` 8/8 冒烟。详细返工计划见 [`docs/plans/2027-01-02-codex-review-remediation-and-phase5-plan.md`](../plans/2027-01-02-codex-review-remediation-and-phase5-plan.md)。

本次改动依据审阅定稿的[总体计划方案](../plans/2027-01-01-comprehensive-ux-visual-architecture-overhaul-plan.md)（v2）与[返工及 Phase 5 计划](../plans/2027-01-02-codex-review-remediation-and-phase5-plan.md)，按零文件冲突多波次并行实施了用户反馈 4 大专题（T1–T4）、Phase 0–4 全栈治理、15 项红队返工修复与 Phase 5 架构去债。

## 主要行为变化

### 一、用户反馈 4 大专题（T1–T4）

| 专题 | 变更内容与现在的行为 |
| --- | --- |
| **T1：设置中心「Agent 集成」重构** | 保留内部路由键 `'mcp'`，界面展示升级为「Agent 集成」；重组为顶部健康状态条（支持分层实时自检 `mcp_run_health_probe`）+ 4 张 `SettingsGroup` 卡片（写入安全与启动策略、外部 MCP 客户端批量同步与 diff 预览、pq CLI 状态与 PATH 治理、内置 Skills 同步）。已安装但未配置客户端纳入引导列表且默认不勾选，空勾选确认时零写入；切换至 `env-free` 模式时自动剥离旧托管环境变量并保留用户自定义变量。 |
| **T2：非最大化 / 窄窗工具栏图标防挤压修复** | 为 `LiteratureToolbar.tsx` 等窄图标 `<Button>` 显式补充基础 `px-0` 与 SVG `shrink-0`，消除桌面窄窗/非最大化下的水平内边距挤压与图标缩成小点的问题；修复拆分主按钮（Combo Split Button）窄态排版与焦点环表现。 |
| **T3：逐块 AI 视觉重析并发与批次上限升级** | 放开逐块 AI 视觉重析批次档位（`20 / 50 / 100 / 200 / 全部`，保持 `0` 表示全部）与并发上限（`1..16`，默认保持 `3`）；引入独立 1500ms 定时落盘器、按页窗口 + 24MB 字节预算裁剪调度、结构化 HTTP 429/`Retry-After` AIMD 退避与单 sender 共享 `destroyed` 监听；同步在设置页暴露 `ragEmbeddingConcurrency`、将 `overviewConcurrency` 上限提升至 `6`，并将 PDF 质量检测升级为 3-worker 有序并发池 + 断点续传。 |
| **T4：学术严谨风配色（牛津典藏蓝）与品牌图标（典藏泊岸）** | 全局双主题切换为**方案 A（Oxford Archival Navy · 牛津典藏蓝）**：浅色冷宣纸底色 `#f8f9fb` + 牛津蓝主色 `#1e3a6e` + 典藏赭告警色 `#854d0e`；深色冷石板底色 + `#8ec2ff` 主色；5 组语义色相最小间隔 `>= 30.2°`，阅读正文（`--pq-reader-body`）满足 WCAG AAA，其余语义/辅助文本满足 WCAG AA。同步更新 `docs/ui-design-system.md`、`HtmlAnswerFrame`、图谱与批注色板。新建矢量源 [public/icon.svg](../../public/icon.svg) 与构建脚本 [scripts/build-icons.cjs](../../scripts/build-icons.cjs)（`npm run icons:build`），生成 512×512 [public/icon.png](../../public/icon.png) 及 7 帧 PNG-in-ICO（16–256px）[public/icon.ico](../../public/icon.ico)（8 档尺寸已经 Codex 内存重算逐字节比对一致；安装版实机清晰度待发布候选核验）。 |

### 二、全栈审计整改（Phase 0–Phase 5）

| 阶段与域 | 核心变更摘要 |
| --- | --- |
| **Phase 0：数据安全、恢复状态机与引用闭环** | 修正 `electron/main.cjs` 启动顺序，使 `applyStartupRestore` 先于 `writeDesktopRunMarker` 执行；为 `backupImport.cjs` 增加 `.settings/.paperquay-restore-stage.json` 身份校验与显式回滚状态机（`rolling-back` / `rollback-failed` / `rolled-back`）；为 `libraryDatabaseStore` / `noteStore` / `ragStore`（抽离 `electron/backend/rag/snapshotReplace.cjs`）落地安全事务化快照替换；为 `noteVault.cjs` Stage 2 增加外部编辑基线哈希保护与冲突副本生成；为 `libraryAttachmentAvailability.cjs` 接入 Windows 批量异步文件属性探测与两级深度缓存；修复翻译缓存 prune 落盘、重开空闲哈希校验与 RetainPDF 运行隔离/冲突重试；闭合 `[N1]`/`[ANN1]` 7 链路引用解析并消除 `Number(null) === 0` 伪造 `P1` 锚点缺陷。 |
| **Phase 1：外壳层级、拖拽与并发基础** | 修复 PDF 拖拽解析与导入流边界、`TaskCenter` 层级提升至 `z-[90]`、多弹窗 `body` 滚动锁引用计数、命令面板打开重置、后台任务按 `sourceType` 区分防误覆盖，以及传输层结构化 `TimeoutError` 与 429 限流元数据透传。 |
| **Phase 2：AI 长文档、阅读器/PDF/块视图、笔记与图谱** | 完善长文档概览与问答联动、Map-Reduce 证据聚合、SSE 流式解析与中断竞态收敛；修复 PDF 滚动恢复、双语对照同步、划词坐标与块覆盖层同步、MinerU 解析 Worker 生命周期与块选区序列化；加固笔记外部同步竞态、标签页切换稳定性与知识图谱事件/检视器交互。 |
| **Phase 3 & 5：RAG 解耦、主进程加固与文库性能** | 完成 RAG 3 步 Rerank 解耦、写屏障超时先强杀卡死写 Worker 再放行读 Worker（P1-06）、导出幂等 `backend.closeDatabasesSync()` 闭环强退同步关库（P1-07）、SSE 组合心跳帧 `event: ping` + `data: [KEEPALIVE]` 放行（P2-02）；优化文库目录查询、PDF 质量巡检 >500 篇三层断点续传（P1-05）及 PDF 缩略图/裁剪资源预算（P1-03/P1-04 并发严格 24 MiB 预算 + 独立取消无死锁 + 最终 429 冷却）。 |
| **Phase 5：前端拆解、105 工具 SSOT 与 Bundle 瘦身** | 零破坏拆解 4 个超大前端文件，门面合计由 **8,220 行（HEAD `34fa9a6` 基线）/ 8,347 行（拆解前首轮工作树）** 降至 **3,620 行**（`useReaderDocument.ts` 2,778/2,781→644、`Reader.tsx` 2,325/2,346→884、`LiteratureLibraryView.tsx` 1,692/1,774→1,205、`useLibraryCatalog.ts` 1,425/1,446→887；注：Literature 两门面略高于初估区间，属非阻断偏差，功能与测试零回归）；新建纯静态 `electron/core/operations/*`（105 条单一事实源）与 `schemaValidator.cjs`，`mcpTools.cjs` 2,805→732 行、`buildUnifiedCatalog.cjs` 1,338→381 行、15 个 domain 统一绑定且 15,050 次前后对照零漂移；抽出 `backupRestoreMarker.cjs` 与 `textUtils.cjs` 彻底切断 `server.cjs`/`cli.cjs` 的 `backupImport.cjs` 死链与 `ragWorker.cjs` 的 `adm-zip` 死链（`server.cjs`/`cli.cjs` 经 `zipExtractor.cjs` 保留正当 `adm-zip` 依赖），`knowledgeMcpService.cjs` 改为按 domain 惰性加载；3 份 bundle 最终体积 `server.cjs` **3,883,763 B**、`cli.cjs` **4,163,299 B**、`ragWorker.cjs` **735,131 B**（`ragStore.cjs` 保持 389 行 <= 400 行门禁），CLI 冷启动中位数 `--help` 109.48 ms、`describe paper search` 111.86 ms。 |
| **多轮独立红队返工（Round 2–8 全部归零）** | `backupImport.cjs`/`backupRestoreMarker.cjs`/`main.cjs` 补齐 `pending.json` 损坏/不可读/悬空符号链接/`ENOTDIR`/Windows 非目录父路径严格 fail-closed、重入 `swapping`/`rebinding`/`done` 对 `import` 与 `rollback`（staged 与 legacy）双向重验现场身份、空原库中断识别、四象限回滚判重、`prepareRollback` 异源 stage marker 防覆盖以及 `stageBackupImport`/`prepareRollback` 发布 `pending.json` 后目录 `sync()` 失败的原子撤回或保现场恢复；`mcpClientDiagnostics.cjs` 收缩 `PAPERQUAY_MANAGED_ENV_KEYS`、完整解析 Codex TOML 点号/引号/子表 env 并保留 `enabled` 等未托管字段、不可解析拒绝覆写；`noteVault.cjs` Stage 2/3 全链路仅将 `ENOENT` 视作缺失、拒绝删除符号链接/非文件、在 `remove` 内复验内容哈希与 `noteId` 阻断普通文件并发替换、防护 Windows 大小写重命名与外部编辑删除保护；新建 `sqliteSnapshotReplace.cjs` 收口三处快照替换并校验候选删除；`aiRepairBatchRunner.ts` 修复并发低估、独立取消死锁及空 `Map` 重入竞态；`ragWorkerHost.cjs` 修复屏障超时杀 writer 与关读线程期间 `close()` 竞态；`qaRetrievalToolbox.cjs`/`readerAttachments.ts`/`qaCitationJump.ts`/`useQaCitations.ts` 修复 `null + 1` 页号与跨 revision 拼接并优先拦截 `contentHash` 冲突；`McpSettingsSection.tsx`/`McpClientsCard.tsx`/`BundledSkillsCard.tsx` 补齐预览代次锁、后端指纹强校验与自定义 Skills 目录；`useReaderLibrarySync.ts` 修复候选列表取消丢失 dirty；`PdfQualityCheckpoint.ts` 强制 `outcomeSummary.total === completedCount`；`LiteratureToolbar.tsx` 内移 `px-3 py-2` 并通过 `axeAudit.test.mjs` 24 组硬断言实机 CDP 验收。 |

## 验收结果

所有验证均在隔离临时构建目录（`.tmp-build`）和隔离 Electron 用户数据目录中执行，未触碰本机 `%APPDATA%\PaperQuay` 生产数据，任务结束已清空全部 `.tmp-*` 临时目录。

| 集成门禁 | 结果 |
| --- | --- |
| `git diff --check` | 通过（0 空白/冲突错误）。 |
| `npm run lint` | ESLint 零警告、零错误（`--max-warnings 0`）。 |
| `npm run build` | 全量 7 份 TypeScript 配置（前端、Electron、checkJs、脚本、测试）、预加载包（121,006 B）与 Vite 生产构建全部通过。 |
| `npm run mcp:bundle` & `node scripts/mcp-doctor.cjs --ci` | 3 份 bundle 重建通过（`server.cjs` 3,883,763 B、`cli.cjs` 4,163,299 B、`ragWorker.cjs` 735,131 B；`server.cjs`/`cli.cjs` 已清零 `backupImport.cjs`，`ragWorker.cjs` 已清零 `adm-zip`），CI doctor **12 pass, 0 warn, 0 fail**。 |
| `npm run mcp:doctor`（本地检查） | **15 pass, 2 warn, 0 fail**（2 条 warn 为个人外部 skills 目录待按需手动执行 `npm run skills:sync`）。 |
| `npm run skills:check` & Skills/UI 契约守卫 | 仓库内 6 个 Skills 自洽与 105 工具矩阵 + UI 令牌/对比度/窄窗 **42/42 全通过**；个人外部目录 `C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical` 依规未擅自同步。 |
| 全量并行 `npm test` | **3,520 项测试：3,506 项通过、0 项失败、14 项跳过**（备份/存储/Vault 定向套件 106/106 全绿，含 1 项 perf 跳过）。 |
| `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` | **48 个隔离 Electron 视图 0 违规** + **P2-01 T2 工具栏 24 组硬断言（2 语言 × 2 状态 × 6 断点 `479/480/639/640/799/800 px`，确认筛选徽标 > 0）实机 CDP 几何与显隐验收全通过**。 |
| `npm run verify:desktop` | **8 条桌面主链路全通过，0 渲染器异常**（`library-naming`、`reader-compare`、`sidebar-qa`、`notes-vault`、`knowledge-graph`、`block-viewer`、`retainpdf-stub`、`notes-anchor-mcp`）。 |
| Codex 独立只读红队复审（Round 2–Round 8） | **PASS（0 P0, 0 P1, 0 P2）**：经连续 8 轮独立只读红队审查与纯内存确定性故障注入复现，全部阻断、高优与边界缺陷清零；安装版实机与 16–256px 图标清晰度人工核验保留至发布候选阶段按 `docs/RELEASE.md` 执行。 |

## 新增专项回归测试入口

- [tests/phase0StorageSafety.test.ts](../../tests/phase0StorageSafety.test.ts)
- [tests/phase0TranslationAndRetainPdf.test.ts](../../tests/phase0TranslationAndRetainPdf.test.ts)
- [tests/phase0QaCitations.test.ts](../../tests/phase0QaCitations.test.ts)
- [tests/phase1ToolbarAndShell.test.ts](../../tests/phase1ToolbarAndShell.test.ts)
- [tests/phase1McpSettings.test.ts](../../tests/phase1McpSettings.test.ts)
- [tests/phase1VisualReparseConcurrency.test.ts](../../tests/phase1VisualReparseConcurrency.test.ts)
- [tests/phase2AiLongDocAndStreaming.test.ts](../../tests/phase2AiLongDocAndStreaming.test.ts)
- [tests/phase2ReaderPdfBlocks.test.ts](../../tests/phase2ReaderPdfBlocks.test.ts)
- [tests/phase2NotesAndGraph.test.ts](../../tests/phase2NotesAndGraph.test.ts)
- [tests/phase3RagAndBackendHardening.test.ts](../../tests/phase3RagAndBackendHardening.test.ts)
- [tests/phase3MainAndConcurrency.test.ts](../../tests/phase3MainAndConcurrency.test.ts)
- [tests/phase3LibraryAndPerf.test.ts](../../tests/phase3LibraryAndPerf.test.ts)
