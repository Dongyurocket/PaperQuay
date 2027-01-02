# 更新日志

本文档记录 PaperQuay 各版本的主要变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

Windows 安装包见 [GitHub Releases](https://github.com/Dongyurocket/PaperQuay/releases)。自 0.4.24 起仅发布、维护和测试 Windows x64；其他平台由用户自行打包，作者不承担维护和测试。

## [0.18.3] - 2027-01-02

本版本修复两项在 `v0.18.2` 实机使用长文档 1-call 快速全书导览时发现的缺陷：

- **修复长文档导览完成后进度条永久转圈与阻塞后续生成**：`src/stores/useLongDocOverviewStore.ts` 新增有界 `settledRequestIds`（上限 200）并在 `startGeneration` / `pauseGeneration` / `reconcilePersistedOverview` 结算时清空 `progress`；`applyProgressEvent` 忽略已结算 `requestId` 及闲置文档上非活跃本地 Promise 的迟到 IPC 尾帧进度事件，彻底消除 `invoke` 返回先于 `1/1` 进度推送抵达时把 `running` 复活为 `true` 并卡死「生成本章」按钮的竞态。
- **修复 1-call 快速全书导览漏读带子节父章正文**：`electron/backend/rag/overview.cjs` 在 `synthesisMode: 'executive_only'` 抽样正文与前言时显式以 `readMode: 'subtree'` 读取整章子树分块，避免 `II. Methods` / `III. Results and Discussion` 等带二级小节的父章按 `direct_only` 读到空分块并退化为裸标题。

## [0.18.2] - 2027-01-02

本版是 0.18 系列首个 Windows x64 正式版（完整 0.18 功能更新见下方 0.18.0 与 0.18.1 条目）。额外放宽 Windows 高负载下的附件属性探测超时：

- **Windows 批量 Win32 属性探测超时放宽**：`electron/backend/libraryAttachmentAvailability.cjs` 将 `DEFAULT_WINDOWS_ATTRIBUTES_TIMEOUT_MS` 由 `15000 ms` 提升至 `45000 ms`（正常 <300 ms 即返回并清除定时器），避免多进程高并发负载下冷启动 PowerShell 超过 15 秒导致本地可用 PDF 误降级为 `'checking'`。

## [0.18.1] - 2027-01-02

本版是 0.18 系列首个 Windows x64 正式版（完整 0.18 功能更新见下方 0.18.0 条目）。额外修复一项在 Windows 高并发 CI 下暴露的 SQLite WAL 初始化锁竞争：

- **外部写标记并发 WAL 初始化重试修复**：`electron/backend/externalWriteMarker.cjs` 将 `DatabaseSync` 超时提升至 `15000 ms`，并在 `PRAGMA journal_mode = WAL` 与写事务外层增加有界退避 `SQLITE_BUSY` 重试，避免两个进程在新建 `.paperquay-external-writes.sqlite` 的同一毫秒切换 WAL 时抛出 `database is locked`。

## [0.18.0] - 2027-01-02

本版本围绕 **Agent 集成同步治理**、**五层混合级联章节切分引擎**与**长文档导览全链路重构**完成全面升级：根治 Skills 同步破坏外部硬链接与 `.bak` 污染，彻底解决千页教材书签丢失/垃圾书签退化与 65.3% 摘要截断损坏，并上线千页长书四阶段渐进式按需导览体验。

### Agent 集成：硬链接无损原地同步、外置有界备份与宿主扩展

- **外置有界备份与硬链接无损原地更新**：`createVerifiedSkillsBackupDir` 与 `createVerifiedFileBackup` 在桌面端将全部备份迁至 `<dataDir>/backups/{skills-sync,mcp-config-sync}`（纯 CLI 缺省 `~/.paperquay/backups/skills-sync`，每目标自动裁剪保留最近 5 份），严禁再向 Skills 目录或外部工作区写入 `.bak`/暂存目录。新增全量可写性预检与「先写后截断」原地更新（`writeFileInPlacePreservingHardlink`），同步与失败回滚均 100% 保留 NTFS 硬链接 `ino`/`nlink`，彻底消除 CLI Junction 瞬态断链与 0-byte 风险，并在结构增删文件时显式回报。
- **共享主仓保护与内容/元数据解耦**：`inspectSkillsSyncStatus` 自动探测目标硬链接计数及标准 CLI 目录软链引用，将外部共享主仓（如 `~/.agent-skills-canonical`）标记为 `canonical-shared` 并默认不勾选；`paperquay-skill.json` 新增整目录 `contentHash`，`compareSkillsDirs` 解耦 `contentInSync` 与 `metadataOnlyDrift`，纯小版本升级不再触发无意义全量重写与琥珀告警。
- **宿主发现扩展、安全收口与 CLI 统一**：`discoverExternalClientConfigPaths` 新增 Trae CN（双路径）与 T3 Code Antigravity profile 自动发现，设置页支持同类多实例宿主分组折叠与快捷批量勾选，按已配置客户端自动推断 `env-free` 初始模式，以语义路径比对防斜杠/大小写抖动；修复 `diagnoseMcpClientEntry` 正则校验并移除打包态 GUI 中的 CLI 命令提示；修复 `assertSafeSyncTargetPath` 对既有目录的逐级祖先符号链接校验盲区并在主进程 IPC 强制接入 `allowedRoots` 白名单；统一 `scripts/sync-skills.cjs` 与 `scripts/mcp-doctor.cjs` 复用共享诊断与同步核心。

### 五层混合级联章节切分引擎

- **全链路锁外打通 PDF 书签、MinerU `bbox` 与 `itemType`**：新建 `electron/backend/pdfStructureExtractor.cjs`（基于 `pdfJsAssets.cjs` 动态加载 + `FileHandleRangeTransport` 流式读取 + 逐页 `page.cleanup()`，严格位于 `withPaperRagLock` 之外执行且在 `reuse-if-current` 有效时跳过多余扫描）与 `electron/backend/rag/printedTocParser.cjs`；`indexPipeline.cjs` 在 `mineru-preferred` 模式下同步提取原生书签；`ragChunker.cjs` 与 `mineruSegments.ts` 保留归一化 `bbox`、折行校正单行高 `lineHeight` 与 `tableBboxes`。
- **Stage 0–Tier 5 混合级联重构**：零依赖 `src/shared/longDocOutline.cjs` 落地奇偶页眉/水印去噪（HP Labs `WIN=8`）、Tier 1 垃圾书签拒收门禁与三级信任分级（`FULL / SKELETON / IGNORE`，拦截 `.tif` 路径、`hw000..hw999` 扫描码、逐页扁平与单根包裹，同时严守 `D21` 原生书签保护）、Tier 2 印刷目录分段众数偏移校准与质量分仲裁、Tier 3 退化 MinerU `level` 熔断 + 1D 单行高聚类 + `k.1` 章首配对 + 全路径高频样板去噪 + 表格/目录区排除 + `Appendixes`/`A144 INDEX`/`2- Title` 语法角色补全、Tier 4 显式触发滑窗 AI 校准协议（跨窗 $\Delta_L$ 同步 + `verify_toc` 回验）与 Tier 5 确定性 `classifySectionSubRole`（零 Schema 迁移）。
- **`doc_type` 自愈修复**：修补 `persistStructureTree` `ON CONFLICT DO UPDATE` 漏更新 `doc_type` 的缺陷，后台 `structureBackfill.cjs` 保持零 PDF.js 并经 `library.sqlite` 补齐 `item_type`/`isbn`/`publisher`，自动修复存量图书与学位论文误标。

### 长文档导览全链路防损坏、独立缓存表与渐进式体验

- **根治摘要截断裸 JSON 损坏**：拆分 `isReasoningBudgetModel` 与 `supportsReasoningEffortParam`，将默认输出预算提升至普通 `4096/6144`、推理模型 `6144/8192` 并严格尊重用户更低预设上限；`openAiTransport.cjs` 新增 HTTP 400 `reasoning_effort` 自动降级重试；`overview.cjs` 接入 `isChatOutputTruncated` 截断重试与 `parseStrictJsonObject` / `isCorruptedSummaryText` 严格校验，永不将残缺 `{...` 或裸数组写入 `'ready'`；移除最终汇总冗余 `chapters[]` 输出要求。
- **抗前言劫持四槽预算与独立缓存表 `rag_node_summary_cache`**：全文导览硬排除目录/公式卡/习题/广告/参考文献/索引，采用四槽定额预算（前言硬封顶 `<= 12%` / `<= 800 tok`）与按页/Token 均衡 Group-and-Reduce；新增独立表 `rag_node_summary_cache`（`summaryCache.cjs`，含 pre-v0.11 只读表存在性守卫、3 条删除清理路径与跨粒度 `rollup_from_cached` 低成本归并，不踩踏细粒度缓存），瘦身 `overview_json` 并统一桌面端、MCP `paperBriefs.cjs` 与笔记导出三端水合。
- **四阶段渐进式导览、Store 托管状态与智能导出**：新建 `src/stores/useLongDocOverviewStore.ts` 按 `documentKey` 托管全局进度监听与按 `documentKey` 暂停（跨侧栏 Tab 与跨文献切换保活，同文献 `sourceRevision` 变化自动清除旧快照）；修复冷启动空白、`docType` 静默覆写（`docTypeTouchedRef`）、`详尽` 横幅文案、3 处重复 `强制重新生成` 收敛为单入口必经确认、`longDocOverride` 回显、`overviewWrite.cjs` 列名拼写错误及异常退出遗留 `'running'` 清理；上线损坏摘要防御清洗与一键「仅修复损坏项」、1-call「快速生成全书导览」、单章与多选批量生成、站内搜索筛选、显式「AI 校准目录」与章下内联 `noteAnchorBlock` 防重复导出。

## [0.17.0] - 2027-01-02

本版本围绕**长文档导览与章节卡片引擎**完成 7 大模块重构：彻底消除历史旧索引无大纲节点的 `OVERVIEW_NO_OUTLINE_NODES` 报错与前置脏写入，上线最高 **32 并发自适应 DAG 调度引擎**，并推出**章节卡片语义规划器**、大纲编号语法修复、生成前章节清单预览与零 Embedding 结构显式刷新。

### 历史旧索引大纲自愈、纯只读预览与零脏写入守卫

- **共享三级物理来源解析与纯只读内存估算**：新增 `electron/backend/rag/structureRecovery.cjs`，统一桌面端与 MCP 的别名/物理键三级防遮蔽解析（可用树 > 就绪分块 > 孤儿占位）、异常页码边界过滤与完整树 `structureFingerprint` 计算；`getDocumentOverviewOutlinePreview` 对缺少持久化 `rag_nodes` 的历史旧索引在内存中纯只读派生估算，零数据库写入、零表迁移，桌面端与 MCP 估算结果与双来源快照校验完全一致。
- **严格 `barrier.writeDerived`、事务 CAS 按需物化与后台游标回填**：在 `sourceBarrier.cjs` 新增衍生写入屏障（严守先库后 RAG 锁序，绝不删索引、不改 `rag_pdf_sources`、不解除暂停）；抽离 `electron/backend/rag/structureBackfill.cjs` 实现单飞代次守卫、复合主键游标、软预算与大文档延期队列的零启动阻塞后台补齐；生成前通过 `ensureDocumentStructure` 事务内 CAS 自动物化一次并清理历史零标题 `error` 空占位。
- **Phase 2 防降级与前置失败零污染守卫**：修复 `finalizeDocumentIndex` 复用 Phase 1 高精度 `pdf_outline`/`mineru_headings` 与摘要（并在同数量换块时失效旧 `node_id` 映射）；`overview.cjs` 建立 `runningPersisted` 门禁与正文非空预检，任何前置缺节点、取消或来源漂移均零导览状态写入；前端 `LongDocOverviewPanel.tsx` 与 `overviewErrorHelpers.ts` 补齐 5 入口空节点禁用态、估算请求序号防竞态与 IPC 错误前缀剥离。

### 最高 32 并发自适应 DAG 调度、批量落盘与低推理预算优化

- **1–32 并发慢启动 + AIMD + 提交解锁 DAG**：设置契约、IPC、MCP 与前端统一放开 `overviewConcurrency` 至 `1–32`（默认 `3`），新增 `overviewLowReasoning` 低推理强度开关与每次调用不可变克隆的 `maxOutputTokens` 上限（节点 1,600 / 全文 2,800）；调度器实现慢启动爬坡、429/503 同轮单次减半 AIMD 与共享冷却、唯一有限重试（`maxRetries: 0`）、LPT 长任务优先及严格 `committed` 解锁的五态 DAG，并发度 `1 → 32` 基准实测墙钟加速约 `9.4×`。
- **同事务批量落盘、分页截断修复与有界并发读取**：新增 `saveNodeSummariesBatch` 将批量节点摘要、FTS 与 `agent_run_events` 纳入同一 `barrier.writeDerived` 事务（结合 `structureFingerprint` / `sourceSignature` 围栏与自适应批冲刷）；修复 `retrieval.cjs` 超过 64 分块被误判截断的 `stoppedByTokenCap` 缺陷；读取并发严格封顶 `<= 6` 且在进入模型 HTTP 请求前释放，配合零 TTL 同批 `checkSource()` 合并；MCP 多篇批量 `paperIds` 保持跨文献严格串行。

### 章节卡片规划器、大纲语法修复与全端一致读取

- **大纲层级语法修复与空分片消除**：增强零依赖 `src/shared/longDocOutline.cjs`（严守 5 种 `NODE_ROLES`），支持 IEEE/AIAA 罗马/字母/数字层级、单根包裹展平、中文编号与 `（1）` 嵌套、例题/习题/定理防漂浮、拉宽装饰标题清洗、安全标题根归一，以及 `subdivideOversizedLeaves` 跳过空段且杜绝套娃 `(Pages ...)` 标题。
- **三档粒度卡片规划器、跨粒度指纹与超长文档分组归并**：新建 `electron/backend/rag/overviewPlanner.cjs`，支持 `compact` / `standard` / `detailed` 三档粒度，自动跳过空节点、在预算门限内合并同父微节（配合 `retrieval.cjs` 精确 `selected_nodes`/`direct_only` 读取防排除后代泄漏）、直通单子父节点，并为含直属正文的合成父节点补充有界直属正文读取；为 `rag_nodes` 增加可空列 `summary_input_fingerprint`，按 `unitFingerprint`（含 `docType`）与 `planFingerprint` 精准复用缓存，并在旧无指纹缓存切换 `docType` 或跨失败/暂停重试时通过 `_legacyNodeDocType` 独立保留类型归属；超预算全文汇总自动执行多层 Group-and-Reduce 并持久化分组检查点实现冷重启零重复计费。
- **独立显式结构刷新与全端一致视图**：新增 `rag_refresh_document_structure` IPC 与 `refreshDocumentStructure`（受 `barrier.writeDerived` 与文献索引锁保护，防反向降级 `pdf_outline`、按分块内容指纹继承未变摘要、失效受影响节点与祖先并隔离旧 `staleOverview` 直至新导览提交）；桌面端确认卡片新增可折叠「将生成的章节划分」预览、三档粒度切换、一键刷新章节结构、实时并发/限流遥测与展开二级小节/合并标题页码跳转；桌面 `getDocumentOverview`、MCP `paperBriefs.cjs` 与 `exportOverviewToNote` 读到完全一致的规划章节结果。

## [0.16.1] - 2027-01-02

本版是 0.16 系列首个 Windows x64 正式版（完整 0.16 功能更新见下方 0.16.0 条目）。额外修复两项在 Windows 高并发 CI 下暴露的竞态与超时边界：

- **RetainPDF 取消在途创建竞态修复**：`electron/backend/retainPdfIntegration.cjs` 在 `createRetainPdfJob` 返回远端 `jobId` 后、调用 `cancelRetainPdfJob` 之前即刻写入 `record.jobId`，消除远端取消请求在途时查询任务短暂读到空 `jobId` 的竞态。
- **Windows 附件属性探测超时放宽**：`electron/backend/libraryAttachmentAvailability.cjs` 将批量 Win32 属性探测默认超时由 `4000 ms` 提升至 `15000 ms`，避免高负载环境下冷启动 PowerShell 超过 4 秒导致本地可用 PDF 误降级为 `'checking'`。

## [0.16.0] - 2027-01-02

本版本完成全栈深度审计整改、学术视觉重塑（牛津典藏蓝双主题 + 全新「典藏泊岸」品牌图标）、设置中心「Agent 集成」重构、逐块 AI 视觉重析并发与预算升级，以及 Phase 5 架构去债（4 个超大前端文件零破坏拆解、105 工具单一事实源目录与打包死链清理）。

### 学术视觉重塑、设置中心「Agent 集成」与交互体验升级

- **学术严谨风配色（Oxford Archival Navy · 牛津典藏蓝）与全新品牌图标**：全局双主题切换为方案 A（浅色冷宣纸 `#f8f9fb` + 牛津蓝 `#1e3a6e` + 典藏赭告警色 `#854d0e`；深色冷石板底色 + `#8ec2ff` 主色），5 组语义色相最小间隔 `>= 30.2°`，阅读正文满足 WCAG AAA，其余语义/辅助文本满足 WCAG AA；同步升级 `HtmlAnswerFrame`、图谱与批注色板及 `docs/ui-design-system.md`。新建矢量源 `public/icon.svg` 与 `scripts/build-icons.cjs`（`npm run icons:build`），生成 512×512 `public/icon.png` 与 7 帧 16–256px `public/icon.ico`。
- **设置中心「Agent 集成」重构**：保留内部路由键 `'mcp'`，界面重组为顶部健康总览条（新增分层实时自检 `mcp_run_health_probe`：环境/Node、MCP 握手、SQLite/sqlite-vec 可达性）+ 4 张 `SettingsGroup` 卡片（写入安全与启动策略、外部 MCP 客户端批量同步与 diff 预览、pq CLI 与 PATH 治理、内置与自定义 Skills 目录）。已安装未接入客户端默认不勾选且空选零写入；预览与正式写入共享代次锁与内容指纹校验；`env-free` 模式严格收缩托管键至 `ELECTRON_RUN_AS_NODE` 与 `PAPERQUAY_MCP_ALLOW_PARALLEL`，完整解析 Codex TOML 点号/引号/子表 env 并保留 `PAPERQUAY_MCP_WRITE=off`、`enabled` 等用户策略字段；支持持久化 `mcpCustomSkillDirs` 手动增删自定义 Skills 目录。
- **非最大化 / 窄窗工具栏防挤压与容器查询修复**：为 `LiteratureToolbar` 等窄图标 `<Button>` 补齐基础 `px-0` 与 SVG `shrink-0`，并将 `px-3 py-2` 内移至 `[container-type:inline-size]` 内层消除断点晚触发 24px 缺陷，在真实隔离 Electron CDP 下通过 24 组（2 语言 × 2 状态 × 6 断点 `479/480/639/640/799/800 px`）硬断言几何验收。
- **逐块 AI 视觉重析并发与预算升级**：放开批次档位（`20 / 50 / 100 / 200 / 全部`）与并发上限（`1..16`，默认 `3`），接入独立 1500 ms 定时落盘器、结构化 429/`Retry-After` AIMD 退避（含耗尽重试最终 429 共享冷却）、严格 24 MiB 页裁剪预算调度（同步在途预留、页内分块、未标定首块上限与独立取消防死锁）；设置页同步暴露 `ragEmbeddingConcurrency`、提升 `overviewConcurrency` 上限至 `6`，PDF 质量巡检升级为 3-worker 有序并发池与支持 >500 篇的三层断点续传。

### 数据安全、恢复状态机、RAG/Vault 加固与引用闭环

- **备份恢复与 SQLite 快照替换加固**：`electron/main.cjs` 调整为 `applyStartupRestore` 先于 `writeDesktopRunMarker` 执行并导出幂等 `backend.closeDatabasesSync()` 闭环强退关库；`backupImport.cjs` / `backupRestoreMarker.cjs` 实现 `pending.json` 损坏/不可读/悬空符号链接/`ENOTDIR`/Windows 非目录父路径严格 fail-closed、`import`/`rollback` 双向重入身份强校验、空原库中断识别、四象限回滚判重、`prepareRollback` 异源 marker 保护以及发布后目录 `sync()` 失败的原子撤回/保现场恢复；抽离 `electron/backend/sqliteSnapshotReplace.cjs` 收口三处 SQLite 快照替换。
- **Obsidian Vault Stage 2/3 并发与安全保护**：Stage 2/3 严格仅将 `ENOENT` 视作缺失，防护 Windows 大小写重命名自删，写前与 `remove` 内 `lstat` 后复验内容哈希与 `noteId`，拒绝删除符号链接/非文件与外部并发替换的新内容并保留 manifest。
- **引用来源一致性、RAG 屏障与传输层修复**：笔记/批注持久化附件来源身份（`sourceRevision` / `contentHash` / 附件 ID），闭合 `[N1]`/`[ANN1]` 7 链路引用解析，消除 `Number(null) === 0` 伪造 `P1` 锚点并优先拦截 `contentHash` 冲突；`ragWorkerHost.cjs` 修复写屏障超时先强杀写 Worker 再放行读 Worker 及关读线程期间 `close()` 竞态；`sseStreamParser.cjs` 兼容 `event: ping`/`heartbeat` + `data: [KEEPALIVE]` 组合心跳帧；修复 `TaskCenter` 层级、多弹窗滚动锁引用计数、PDF/块视图/翻译缓存/RetainPDF 并发与取消边界。

### Phase 5 架构去债与 Bundle 瘦身

- **4 个超大前端文件零破坏拆解**：门面合计由 HEAD 基线 8,220 行（拆解前工作树 8,347 行）降至 3,620 行（`useReaderDocument.ts` 644 行、`Reader.tsx` 884 行、`LiteratureLibraryView.tsx` 1,205 行、`useLibraryCatalog.ts` 887 行），零循环依赖、零导出破坏。
- **105 工具单一事实源（SSOT）与 Bundle 死链切断**：新建纯静态 `electron/core/operations/*` 与 `schemaValidator.cjs`，瘦身 `mcpTools.cjs`（2,805→732 行）与 `buildUnifiedCatalog.cjs`（1,338→381 行），15 个 domain 统一绑定且 15,050 次参数对照零漂移；抽出 `backupRestoreMarker.cjs` 与 `textUtils.cjs` 切断 `server.cjs`/`cli.cjs` 的 `backupImport.cjs` 死链与 `ragWorker.cjs` 的 `adm-zip` 死链，`knowledgeMcpService.cjs` 改为按 domain 惰性加载。

## [0.15.1] - 2027-01-01

本版本聚焦超长书籍/教材（如千页以上专著、~20,000 个 MinerU 结构块）解析后的阅读性能与内存治理，分三阶段全面消除主线程同步扫描风暴、交互热路径掉帧、图片/PDF 缓存泄漏与后台写放大争抢。

### 打开水合、虚拟滚动与高频交互性能优化

- **消除解析后打开/编辑瞬间的同步风暴**：`parseEdits.ts` 对空编辑表 O(1) 短路并保持原数组引用，有编辑时按 `blockById` O(K) 计算指纹；`parseEditFingerprint.cjs` 的 `fnv1a64Hex` 改写为双 32 位 `Math.imul` 零 `BigInt` 比特等价实现；`useBlockReparseOverrides.ts` 前置探测 `localStorage` 旧迁移键，跳过 40 MB `JSON.stringify` + SHA-256；概览输入与全文签名改为 `WeakMap` 惰性计算；`hasExistingMineruOutput` 改用单次批量 `localPathsExist`，不再整包读取数十 MB JSON 仅判存在性。
- **O(log N) 虚拟滚动与窗口懒构建**：`src/utils/virtualWindow.ts` 新增 Fenwick Tree `VirtualSizeIndex`，配合 `blockViewerWindow.ts` 单趟 `charCodeAt` 标量 `WeakMap` 缓存，19,800 块虚拟滚动由单帧 ~15.75 ms 降至 ~0.008 ms；`BlockViewer` 改为仅对活跃虚拟窗口懒构建 `buildRenderableBlocks`、异步分片执行质量评估、`residualTargetBlocks` 改用 `Set`、空选区短路、O(1) 跳转，并修复文档路径切换时清空已挂载 `blockRefs` 导致的释放重测漏计问题。
- **悬停局部订阅、4 处 `memo` 修复与点击/拖动防抖**：新建 `src/stores/useReaderHoverStore.ts` 将 `hoveredBlockId` 移出顶层 React state，仅悬停涉及的 1–2 个块与对应页局部更新；修复 `PdfViewer` 内 `PdfViewerToolbar`、`PdfReadingHeatmapBar`、`PdfAnnotationLayer`、`PdfThumbnailSidebar` 与 `PdfPageOverlay` 的 `memo` 击穿；切断 `activateBlock` 瞬态 `statusMessage` 对顶层与侧边栏的穿透；阅读历史保存接入 800 ms 尾随防抖合并；`useSavedLibraryViews` 在分栏拖动期间延后刷新。

### 渲染缓存、内存止漏与千页 PDF 专项治理

- **KaTeX / Markdown / Table LRU 缓存与零 AST 重建缩放**：为 `renderAcademicKatex`（1,500 条，含宏污染隔离）、`normalizeMarkdownMath`（1,000 条）与 `sanitizeAndRenderMineruTableHtml`（200 条 + 复用 `<template>` 替代每公式 `DOMParser`）增加有界 LRU 缓存；`MarkdownContent` 将缩放与行距抽离为 `--reader-block-scale` / `--reader-line-height-base` CSS 变量，缩放与切换字体零 AST 重解析；公式与块标签共享单个 `SharedResizeObserverHub`。
- **图片 Blob URL 有界 LRU 与千页 PDF 切片/大纲治理**：`assets.ts` 消除 Base64 往返编解码，改用 Blob URL + 64 MB/80 条 `ByteBudgetLruCache` 并在驱逐/卸载时 `URL.revokeObjectURL`（拖拽插图按需转 data URL）；`pdfBlockCrop.ts` 优先借用主阅读器活跃 `PDFDocumentProxy`，回退缓存开启 `keepAtLeastOne` + `pinKey` 消除 >736 页 PDF 每次切片重开销毁的抖动；`PdfOutlinePanel` 接入虚拟滚动与二分查找、`usePdfBlockOverlay` 移出 `pageHosts` 依赖并 rAF 合并 hit-test、Ctrl+Wheel 缩放锚点 O(1) 化、修复 `estimateMineruParseBytes` 数组页结构并在 `Reader.tsx` 接通 256 MB 跨标签字节预算。

### Worker 流式首段与翻译 / RAG / QA 后台降压

- **Worker 一步产出与缓存自愈提速**：`mineruParse.worker.ts` 支持 Transferable `Uint8Array` 并直接回传 `seg.blocks` 与无 `JSON.stringify` 的 `\uFFFD` 标记；`documentReaderCache.ts` 与 `useReaderDocument.ts` 接入首段 25 页流式出屏，消除主线程二次展平与 `deliveredByPath` 双解析；`typographyNormalize.cjs` 合并单趟 `dehyphenateAndNormalizeTypography`；主进程 `repairMineruCacheImages` 预建目录 `Set` 替代千次 `fs.existsSync` 并写紧凑 JSON。
- **翻译增量落盘、RAG 分批事务与 QA IPC 瘦身**：全文翻译改为增量 `deltaTranslations` + 内存基线复用 + `createThrottledTranslationCacheWriter` 节流合并紧凑写盘与差量对账；RAG Phase 1 按 500 chunk 分批提交事务、Phase 2 局部增量 patch 进度、主线程分块每 500 块让出事件循环；侧边栏 QA 在 SQLite RAG 就绪时跳过整书 `full.md` 加载与 20,000 块 IPC 克隆。

## [0.15.0] - 2027-01-01

本版本参考 `HKUDS/CLI-Anything` 范式，将 PaperQuay `pq` CLI 全面升级为 **Agent-Native CLI v2**，在严守 D7 单核心双全量与 ADR-0001..0006 安全底线的前提下，一次性清零 P0 契约缺陷，补齐懒加载冷启动、跨进程异步作业、自描述与错误自愈、有状态会话/REPL、Windows PATH 防遮蔽修复与 CLI-First Skills 生态。

### 单核心收口、P0 修复与流式/异步闭环

- **修复高频 P0 契约与媒体输出缺陷**：修正 `pq paper import` 位置参数错绑（`filePaths` -> `paths`）并补齐 `zotero notes <itemKey>`、`mineru figure <paperId> [blockId]` 等 13 项位置参数；禁止对路径数组按逗号 `,` 切割（保真 `Smith, 2024.pdf` 等文件名）；支持可空参数 `null` / `--clear-*`；`pq mineru figure` 默认返回受管 `assetPath` 并剥离原始 Base64（支持 `--out <file>` 导出图片与 `--include-base64`）；收口全部 16 份领域 `*_OPERATION_DEFINITIONS` 零漂移并统一经 `guardWriteOperation` 执行写护栏。
- **冷启动懒加载瘦身与 12/12 真流式进度**：`electron/backend/mineruCommands.cjs` 改为按需懒加载 `pdfSplitter.cjs`（解除 `pdf-lib` 启动预载），`bin/paperquay-cli.cjs` 增加 `--version` 快速路径与 `PaperQuayKnowledgeService` 懒加载；全部 12 个 `supportsJsonl: true` 领域处理器接通真实 `ctx.onProgress` 与 `ctx.signal`，并修复 `cliAdapter.cjs` JSONL 子事件映射。
- **跨进程 `--async` 后台作业闭环**：新增 SQLite 持久化作业表 `cli_async_jobs`（严守 ADR-0001 `UPSERT`）与独立 detached 子进程 Worker（`electron/cli/asyncWorker.cjs`），使独立 CLI 下的 `pq index run / mineru parse / overview generate --async` 与 `pq job status / cancel / logs` 真正跨进程可用。

### Agent-Native 自描述、有状态会话与热进程 REPL

- **静态自描述、输出控制与错误自愈**：新增 100% 静态 `pq describe / schema <group> <action> --json`，彻底清洗全 105 命令 `--help` 中 61 处 MCP 工具名泄漏；支持 `--format table|compact|json|jsonl|raw`、`--output-format`、`PQ_DEFAULT_FORMAT`、`--fields`、`--ids-only` / `-Q`、`--raw`、`--input-json -`（stdin）、`@file`、`--stdin-ids`、`--max-output-bytes` 与操作级 `--format` 无缝透传；抽出共享 `electron/core/errorHints.cjs`，为 CLI 错误补充 `retryable`、`hint`、`suggestedCommand` 与 Levenshtein 拼写建议。
- **有状态 `pq session`、热进程 `pq repl` 与预览令牌续接**：新增原子落盘 `.cli-sessions/<name>.json`（`pq session status|use|clear|history`）与 `@paper` / `@note` / `@cat` / `@matrix` 上下文别名；新增常驻热 Service 的 `pq repl`（支持 TTY 交互皮肤与非 TTY 管道 NDJSON 批处理）；支持 `--from-preview last` 自动续接预览令牌与 `attachment preview --action` 别名兼容。

### Windows PATH 防遮蔽修复、打包门禁与 CLI-First Skills 生态

- **Windows PATH 遮蔽诊断与双垫片一键修复**：`inspectCliEnvironment()` 与 `pq doctor env --json`、`scripts/mcp-doctor.cjs` 全量扫描 PATH 遮蔽（精准识别前置 `~/.local/bin/pq` 无扩展名 POSIX 垫片在 PowerShell/pwsh 7 下遮蔽后置 `pq.cmd` 的故障）；新增 `pq setup path|shim` 与桌面端设置页一键「加入/移出当前用户 PATH」及「一键修复桥接双垫片（成对维护 `pq.cmd` + POSIX `pq`）」；补齐 `package.json` `pq` bin、`packaging/wrappers/pq` macOS 路径与 `afterPack.cjs` 强制 `cli.cjs`/包装器断言。
- **CLI-First Skills 与 4 层真后端测试门禁**：新增总控 `skills/paperquay-cli/SKILL.md`，升级 5 个领域 Skill + 13 份参考文档 + `manifest.yaml`（`cliCommands`）与 `scripts/sync-skills.cjs --init`；`tests/skillsContract.test.mjs` 新增全量 `pq` 文档命令自动解析合约测试；新增零 Mock 真后端 E2E（`tests/paperquayCliE2E.test.ts`）、打包 `cli.cjs` 跨目录真子进程测试（`tests/paperquayCliBundledSubprocess.test.ts`）与测试矩阵活文档 `docs/verification/cli-test-matrix.md`。

## [0.14.3] - 2027-01-01

- **支持 `RetainPDF Lite` 独立纯翻译版自动发现与拉起**：在 `electron/backend/retainPdfIntegration.cjs` 的用户数据目录与可执行程序探测中新增 `retain-pdf-lite-desktop` / `RetainPDF Lite` 候选路径，100% 向下兼容老版 `RetainPDF`（Classic `v5.2.x`），优先连接当前正在运行的服务实例。
- **修复 RetainPDF 桌面集成 5 项可靠性缺陷**：
  - **消除重译 `TRANSLATION_CONFLICT` 回归**：重新发起翻译并回写 `zh-CN` 标准译版或双栏对照 PDF 时，自动匹配同语言/同变体的既有译版附件执行替换，不再因记录 ID 重置触发冲突。
  - **补齐正文流超时与原子下载保护**：`fetchWithTimeout` 截止时间覆盖 JSON/PDF 响应体读取并自动清理 `.part` 临时文件；下载落盘前校验 `%PDF-` 文件头与完整性，失败时保留已有译版文件不受损。
  - **加固取消与能力/阶段状态守卫**：在下载完成、附加前及乐观锁写回内复核取消意图防止迟到译版误挂回；对 `/api/v1/capabilities` 非对象响应拒绝误判为完整 API；`RetainPdfTranslationPanel` 按 `(paperId, jobId)` 绑定阶段动作响应，显式空 `stages: []` 不再误展示重试按钮。
- **文档与 MCP Schema 同步**：修正 `attach_translated_pdf.language` 的 MCP schema 描述为默认 `zh-CN`（与 `v0.13.5+` 运行时行为一致），并更新用户手册与 MCP 联动指引中的 `RetainPDF Lite`、预览确认及 `pq` CLI 说明。

## [0.14.2] - 2026-12-30

- **修复重加入知识库后立即建索误报问题**：修复文献移出本地知识库并重新加入后，立即触发单篇或批量建索仍误报“已移出本地知识库”的缺陷；打通知识库成员变更事件总线广播、`Reader` 全集合原地同步，并在索引入口优先以 SQLite 权威状态为准。
- **全栈 25 项状态同步、陈旧缓存与并发一致性修复**：
  - **前端与桌面交互（13 项）**：补齐已打开阅读页元数据/路径/知识库状态热同步、QA 作用域与会话缓存失效、`pageKind` 笔记标签防误关、7 处跨视图广播事件（分类、批量操作、元数据作业、引用导入、附件、存储治理与已保存视图）、智能视图与知识图谱自动刷新，以及删除文献与标签关闭之间的 `PAPER_NOT_FOUND` 竞态修复。
  - **后端与 MCP（12 项）**：QA 检索工具箱改为以 SQLite 权威源为准、`removeDocumentIndex` 按 `sourceType` 精准清理、`ragStatusCache`/`graphSnapshotCache`/附件可用性缓存精准失效、查重合并同步清理旧索引并重排笔记、`setPapersRagEnabled` 推进 `updated_at` 补齐 ADR-0006 乐观锁校验、`search_papers` 对齐 `sourceBarrier` 来源屏障，以及移出知识库时同步清理 staged rebuild。
- **测试与实机验证**：补充 4 组回归测试（`tests/ragMembershipReaderSync.test.ts`、`tests/librarySyncEvents.test.ts`、`tests/backendStateSyncAudit.test.ts`、`tests/mcpRagStateSync.test.ts`），并完成真实隔离 Electron 桌面端 4/4 实机验收（含单篇/批量重加入即建索与删文主进程 0 报错复验）。

## [0.14.1] - 2026-12-30

本版是 0.14 系列首个 Windows x64 正式版（完整 0.14 功能更新见下方 0.14.0 条目）。新增 `.gitattributes` 强制锁定 `packaging/wrappers/pq` 为 LF、`packaging/wrappers/pq.cmd` 为 CRLF，修复 Windows CI 检出换行符导致包装脚本测试失败的问题。

## [0.14.0] - 2026-12-30

本版本全面修复 PDF 自动解析与批量解析失效及其全仓同类缺陷，抽出共享纯 Node 全文索引引擎，将外部 Agent 接入升级为**单核心、双全量入口（105 项 MCP 工具 + `pq` CLI）**，并随安装包内置 Skills 与设置页一键同步机制。

### PDF 自动解析、批量解析与全仓同类缺陷修复

- **修复全库自动/批量解析与概览失效**：解除 `Reader.tsx` 与 `useReaderLibraryBatchActions.ts` 对已打开阅读标签页（`allKnownItems`）的依赖，改为按需枚举全库文献并逐篇绑定 `(paperId, sourceRevision, primaryAttachmentId)` 校验；贯通本地导入、拖拽导入与 Zotero 同步的 `LIBRARY_PAPERS_IMPORTED_EVENT` 及批进行中增量续扫。
- **修复反馈黑洞、长文档交付与取消控制**：打通 `Reader.tsx` 的状态/错误反馈至 `toast` 与升级后的 `BatchProgressCard`（展示 `lastError` 与终态守恒计数）；在文献库多选栏新增「批量 MinerU 解析」入口；新增 `cancel_mineru_cloud_parse` IPC 即时中止在途云端/本地解析；修复 >200 页或 >2 MiB 长文档 `deliveredByPath: true` 契约断裂（不再误判空结果并二次 OCR 重试），并统一单卷云端与本地 MinerU 大产物交付策略；后台热刷新缓存时保护 RetainPDF 译版阅读态不被强切回原文。
- **全仓同类缺陷与隐患清扫**：修复设置页“修复解析缓存图片引用”只扫已开标签假成功、`ragLibraryItems` 快照一次性冻结、`ragAutoIndexAfterParse` 开关双向漂移、`pdfAttachmentLifecycle.cjs` `jobAndCacheImpacts` 4 重叠加缺陷、`attachmentRebuild.ts` 漏传 `extractDir`、`mineruReferenceExtractor.cjs` `ENOENT`（连带修复对比矩阵抽取）、`preserveOriginalPath` 死开关、笔记 Vault 定时自动同步被懒挂载阻断，以及外部删除笔记直接 `closeTab()` 丢失未保存脏草稿（新增冲突横幅支持另存为新笔记/导出草稿/丢弃）；补齐批量元数据/参考文献/作者机构取消与单飞锁、删文/附件提交后 RAG 状态事件派发与跨组件设置同步。

### 共享纯 Node 索引引擎、MCP 105 工具与 `pq` CLI 单核心双入口

- **共享纯 Node 全文索引引擎与 `'lexical-only'` 状态**：抽离零 I/O 纯 CJS 分块核 `src/shared/ragChunker.cjs` 与共享双阶段引擎 `electron/backend/rag/indexPipeline.cjs`，支持默认 `'auto'`（已配 Embedding 完整跑词法 + 向量，对齐桌面端）、纯本地零费用 `'lexical'`（`LEXICAL_ONLY_MODEL_KEY`）与 `'hybrid'`；贯穿跨进程 SQLite 租约 + Intent 状态机 + RAG 写事务 `fencing_token` 核验；统一 `resolvePdfJsRuntime()` 修复打包态 `ELECTRON_RUN_AS_NODE=1` CMap/字形寻址；注入 `pdfRebuildRunner` 打通无头 `rebuild: true`。
- **MCP 65 → 105 工具（52 只读 / 53 写入）与自主并行档**：新增批量全文索引、MinerU 解析与状态校准、长文档章节概览生成/导出、异步作业查询与取消、笔记治理（索引/回收站/修订/反链）、经 `noteStore.cjs` 的批注与 QA 写入、对比矩阵、PDF 书签、存储审计与安全回收、重复文献查重合并、参考文献提取与缺失被引、附件历史与候选检索、Zotero 关联笔记、已保存视图、`search_knowledge_base` `rerank`、运行诊断、非密钥公开设置读写与零密钥加密 `.pqbackup` 导出，并新增第 5 个资源 `paperquay://server/capabilities` 与 `PAPERQUAY_MCP_PROFILE=full|core`；按 ADR-0006 修订新增可选 `PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite` 自主并行档，同时经 `electron/shared/mcpSecretGuard.cjs` 严守零明文密钥暴露/外泄与数据库物理安全两大底线。
- **新增 `pq` CLI 薄壳**：通过传输无关 `OperationCatalog`（`electron/core/operationCatalog.cjs` / `buildUnifiedCatalog.cjs`）共享全部 105 项能力，产出独立 `packaging/mcp/cli.cjs`、Windows `pq.cmd`（支持 NSIS opt-in HKCU PATH 与精确卸载清理）与 Linux `pq` wrapper，支持人类可读、`--json`、`--jsonl` 流式进度、`--password-stdin` 与 `SIGINT` 优雅收尾。

### 分发防漂移、内置 Skills 与设置页一键同步

- 桌面安装包 `extraResources` 内置 `skills/`（`resources/paperquay-skills`）与 CLI wrappers；Linux AppImage 启动期自动刷新 `<dataDir>/mcp-runtime`（含 `server.cjs`/`cli.cjs`/`ragWorker.cjs`/`pdfjs`）。
- 升级「MCP 接入」与更新设置页：展示打包 MCP 版本/工具集哈希、CLI 状态与外部客户端/Skills 漂移诊断，提供并行写总开关及逐目标原子「一键同步（写前自动留 `.bak` 备份）」；全量同步 5 套内置 Skills、3 份活文档、`mcp-doctor --ci` 与 Catalog ↔ MCP ↔ CLI 三方契约棘轮。

## [0.13.7] - 2026-12-30

- Windows 下知识图谱关系文件遇到短暂打开冲突时会有限重试，降低并发更新期间的图谱读取失败，并保留持续错误的诊断信息。
- 新增本地发版预检，按候选变更选择回归专项。Release 可复用同一提交已通过的 `main` Build，缺少完整匹配结果时执行全量验证，可信 Build 失败时阻断发布。
- 增加 Release 运行测量摘要，改进图谱并发测试的子进程收尾，并缩短 Zotero 附件夹具的数据库准备时间。

## [0.13.6] - 2026-12-29

- 延长 Windows 备份恢复目录切换的暂态句柄重试窗口，避免 Electron 或 SQLite 关闭稍慢时恢复立即失败。目录切换仍保持原子重命名，持续占用时保留原有回滚路径。
- 新增 `npm run test:quick`，覆盖日常开发相关的后端、MCP、文库、阅读器和备份回归。完整 `npm test` 继续作为发布门禁。

## [0.13.5] - 2026-12-29

- 新增译版 PDF 的默认语言规则。附加译版时未提供语言会记录为 `zh-CN`，显式提供有效的 BCP 47 语言标签时以该标签为准。
- 替换已有译版时省略语言会继承原附件的语言，包括已清除语言的状态。需要清除语言时请显式清除或传入 `null`，附件会显示“语言待确认”；之后再次省略语言替换仍保留该状态。

## [0.13.4] - 2026-12-29

- 修复译版语言已确认、打开的阅读器仍显示“语言待确认”的问题。修改后，对照栏和附件菜单会显示所选附件的语言和版式，PDF 表单中尚未保存的输入也会保留。
- 用相同文件替换同一译版且未指定语言时，保留已确认的语言。若旧版已将语言记为 `und`，请在文献详情选中对应译版附件，点“更改语言或版式”，确认实际语言后保存。
- 批量修改会检查每篇文献最终的语言与版式组合，冲突时整批回滚。替换成功后，即使清理旧文件时出错，也会保留已保存的新 PDF。

## [0.13.3] - 2026-12-29

- 修复 Windows 自动更新器的依赖安全告警。安装包中的 `electron-updater` 使用已修复版本范围解析拒绝服务问题的 `semver 7.8.6`。[上游安全公告](https://github.com/npm/node-semver/security/advisories/GHSA-rfgr-cjwv-66j6)

## [0.13.2] - 2026-12-29

本版是 0.13 系列首个 Windows x64 正式版。相对 0.12.1 的文库、阅读器、笔记和知识图谱更新见下方 0.13.0 条目。

窄窗中选中文献后可点“查看详情”。文件名整理支持从单篇详情预览和执行改名，从“设置 → 文库与 Zotero”撤销最近一批改名。在窄栏 PDF 对照视图中，“更多译版工具”提供滚动同步。

## [0.13.1] - 2026-12-29

桌面回归加入窄窗详情与译版工具菜单的操作路径。GitHub 发布前测试在读取改名结果时超时，此标签仅用于验证。

## [0.13.0] - 2026-12-29

- **文献详情**优先展示摘要、AI 概览和题录。单击附件名即可打开文件，校验与定位复核集中在附件工具中。返回文献后可以查看已保存的段落翻译进度。
- **文库数据保护**。删除记录默认保留本地 PDF，从分类移出只解除该分类关系。题录与分类在同一事务中保存；两处同时编辑时可核对最新版本后重试。
- **阅读与科研问答**。PDF 划词操作合并到一个浮层，双 PDF 对照支持窄窗。科研模式标明输入要求和适用范围，可直接运行的模式支持预览默认指令。
- **设置、笔记与知识图谱**。数值输入在失焦或回车时提交，自定义语言可直接输入。窄栏笔记工具、图谱侧栏及键盘焦点行为已更新，并覆盖中英文和浅深主题。

## [0.12.1] - 2026-12-29

- **修复非受管附件物理删除前置校验顺序**：在 `electron/backend/pdfAttachmentLifecycle.cjs` 中，当移除请求指定 `deleteFile=true` 时，先于 `inspectFile` 校验 `ownership === 'managed'` 与受管存储目录归属，确保任何外部未授权目录路径均稳定返回 `NOT_MANAGED` 而不依赖平台临时目录授权策略。

## [0.12.0] - 2026-12-29

本版本完整交付 PDF 附件全生命周期治理与版本管理方案（B1–B10）：在不改变文献 `paperId` 及既有分类、标签、收藏、引用、笔记锚点（ADR-0002）与 QA 会话的前提下，打通原文/译版/历史版本/补充件四角色共存、只读预览确认与原子恢复、跨进程互斥、全通道 RAG/MCP 来源屏障、解绑历史安全回看、页面几何感知定位迁移、本地 PDF 身份质量检查与结构化候选来源补齐，并将 MCP 服务升级至 65 工具（32 只读 / 33 写入）。

### 附件来源治理、只读预览确认与跨进程原子恢复（B1–B3）

- **旧库多原文歧义持久化与合法核定**：`electron/backend/pdfAttachmentStore.cjs` 与 `electron/backend/libraryDatabaseStore.cjs` 落地无条件启动自愈与 `paper_pdf_sources.source_status`（`'missing' | 'single' | 'ambiguous'`）；多原文旧库持久化为 `ambiguous`（`primary_attachment_id = NULL`、`source_paused = 1`），全写入口（通用保存、批量保存、文献合并、旧桌面附件 IPC、RetainPDF 与 MCP）统一返回 `MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW`；扩展 `set-primary` / `resolve-primary` 在单事务内安全核定主原文并将同文献其余原文降为 `version-pdf`。
- **只读预览影响集与安全默认值**：`electron/backend/pdfAttachmentLifecycle.cjs` 与 `electron/backend/originalPdfAttachments.cjs` 强化大小写无关 SHA-256 去重、`previewVersion` 纳入 `sourcePaused` 与持久化歧义状态、未知影响项保持 `null` 不转 `0`；严格坚守导入默认复制、移除默认仅解除关联（`deleteFile=false`）、角色互换绝不隐式改名、8 页含额外首页仅警告绝不自动裁页、未保存批注拦截与待恢复备份优先于日志恢复。
- **零本机路径回执与跨进程故障恢复**：`pdf_change_operations.result_json` 与 `recovery_json` v2 及 `.pqbackup` 归档彻底剥离本机绝对路径（实时与幂等回放均从当前库重装配附件）；暂存文件以 `fsp.open(temp, 'wx')` 预占位记录 `stagingIno`/`stagingDev` 防止中途崩溃残留孤儿 `.part`；新增无硬链接降级复制/隔离与 Windows 占用 `CLEANUP_PENDING` 重试、junction/符号链接/硬链接/大小写别名只解绑不物理删除守卫，以及 SQLite `BEGIN IMMEDIATE` 跨进程租约锁（`lease_owner`/`lease_expires_at`）消除 TOCTOU 与改名/换版竞态。

### 全通道 RAG / 异步写回隔离与 MCP 65 工具对齐（B4–B6）

- **双快照来源屏障与异步写回护栏**：`electron/backend/rag/sourceBarrier.cjs`、`electron/backend/rag/indexing.cjs`、`electron/backend/ragStore.cjs`、`electron/backend/qaRetrievalToolbox.cjs` 及 MCP `rag`/`graph`/`graphSummary`/`knowledgeMcpService` 统一拦截 `source_status = 'ambiguous'` 与多 `kind='pdf'` 状态，补齐 `expandPostRerankContext`、`listDocumentSimilarities`、`getDocumentOutlineTree` 与 `readPaperContent` 查询后双快照复核，并为 `aiSummary`、MinerU 处理状态、RetainPDF 与 `parse-edits` 补齐 `sourceRevision` 写回围栏。
- **MCP 65 工具与统一重建分发契约**：新增 `electron/backend/pdfRebuildDispatcher.cjs` 统一桌面端与 MCP 重建语义（无头无执行器时诚实返回 `rebuild-not-started` 且保持 `source_paused = 1`）；封堵 `attach_translated_pdf` / `remove_translated_pdf` 无预览旁路（强制返回 `PREVIEW_REQUIRED` 且 `remove_translated_pdf.deleteFile` 默认改为 `false`）；新增完整附件生命周期工具、只读 `inspect_pdf_identity` 与 8 类结构化拒绝码，全量同步 `electron/mcp/mcpTools.cjs`、`packaging/mcp/` 与 5 份活文档。
- **桌面 UI、Reader 角色徽章与无障碍**：`electron/backend/libraryAttachmentAvailability.cjs` 支持 6 种可用性状态（`missing`/`denied`/`cloud-only`/`encrypted`/`corrupt`/`checking`）；`readerWorkspaceHeader.tsx` 与 `documentReaderPdfOptions.ts` 在单选项时亦展示角色徽章并保留主附件版本元数据；新增 6 个附件/定位/质量 UI 组件全量纳入 `tests/uiA11yI18n.test.ts` 双语守卫与 `axeAudit.test.mjs`（45 视图 0 违规）。

### 多版本管理、几何感知定位迁移与质量检查/候选补齐（B7–B10）

- **多版本与解绑历史回看（B7）**：支持原文/历史版本/标准译版/双栏译版/补充件共存、5 种预置版本标签（`preprint`/`accepted`/`published`/`revised`/`unknown`）、替换降级编辑与移除主原文内联提升；新增 `electron/backend/pdfAttachmentHistory.cjs` 与 `library_list_attachment_history`/`library_reopen_historical_attachment` IPC（仅经 `pdf_attachment_history.asset_id` 联查 `pdf_asset_locations` 并校验 `pathPolicy`/`safeRealpathSync`/SHA-256，绝不从 `result_json` 读路径）；加固 `library_export_pdf_copy` 实机导出与多版本阅读进度加密备份恢复。
- **页面几何感知定位迁移（B8）**：`extractTextPages` 新增可选 `includeGeometry` 提取 `width`/`height`/`rotation`/`mediaBox`/`cropBox`/`pageLabel`；修复 `matchLocator` 提前返回漏候选缺陷，输出 4 类匹配态与 8 类结构化 `reasons[]`，并将完整证据落盘至 `pdf_locator_mappings` 扩展列，经真实 `noteStore.cjs` 联调验证 `paperquay://anchor/<id>` 与 `noteAnchorBlock` 原样无损。
- **本地 PDF 身份检查与结构化候选来源（B9–B10）**：`electron/backend/pdfQuality.cjs` 升级至流式范围读取与 `RULE_VERSION = 2`（修复作者/年/卷/期/电子文章号冲突判定与 `quick` 第 2 页封面检测，14 样本固定矩阵 14/14 命中、`FP=0`/`FN=0`）；新增 `electron/backend/pdfCandidateSources.cjs` 与 `library_query_external_pdf_candidates` IPC（仅在用户显式勾选 `DOI`/`Crossref`/`CORE` 后查询且仅传公开标识，零自动下载/换版），并在 `PdfQualityCheckpoint.ts` 持久化逐文献批处理台账与 `directoryFingerprint` 断点复核。

### 验证

- 新增并扩充全链路测试与共享夹具库（`tests/support/lifecycleFixtures.mjs`、`tests/pdfAttachmentMultiprocessRecovery.test.mjs`、`tests/pdfAttachmentExportAndHistory.test.ts`、`tests/pdfLocatorPanel.test.ts`、`tests/pdfCandidateSources.test.ts`、`tests/lifecycleCdpSmoke.test.mjs` 等）；`npm run version:check`、`npm run lint`（0 warning）、`npm run build`（7/7 `tsconfig` 0 诊断，`checkJs` 191/191 = 100%，`tests/*.mjs` 89/89 = 100%）、`npm test`（3,022 通过 / 0 失败）、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（9 pass / 0 warn / 0 fail）、`tests/skillsContract.test.mjs`、`tests/paperquaySkills.test.ts`、`PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（45 视图 0 违规）、Windows x64 隔离打包版 `installerSmoke.mjs`（13/13）与开发版/打包版 `lifecycleCdpSmoke.test.mjs` 双实机验证全部通过。

## [0.11.0] - 2026-12-27

本版本完成长文档 RAG 优化方案收官交付（Phase 3 & Phase 4）：落地确定性大纲节点树与派生结构表、按需可恢复两层章节总览引擎与带锚点笔记导出、长文档自适应 Agentic 问答升级（11 工具 + 32K 动态预算防 Context Rot）、单篇按章 Map-Reduce、阅读器长文档交互闭环（`@chapter` / 章节范围胶囊 / 前缀缓存精读去重）以及 MCP 49 工具只读对齐与 500 页长文档端到端基准固化。

### 确定性大纲节点树与长文档结构派生表

- **纯共享确定性建树（`src/shared/longDocOutline.cjs`）**：零 `require()` 实现三级建树优先级（PDF 原生目录置信度校验 `≥ 0.55` > 去噪 MinerU 标题树与编号层级纠偏 > 12–15 页合成节），自动标注章节角色（`front_matter`/`body`/`appendix`/`references`/`index`）并对超 12 页或超 15,000 tok 叶子节点递归细分；落地长文档自动阈值判定（`page_count ≥ 50` 或 `total_chunk_count ≥ 180`，或 `book/thesis/report && page_count ≥ 30`；大纲优先引导 `≥ 25` 页）与单篇手动开关 `long_doc_override`。
- **派生表持久化与治理**：`electron/backend/rag/schema.cjs` 幂等新增 `rag_documents`、`rag_nodes`、`rag_nodes_fts` 及 `rag_chunks.node_id`（`electron/backend/libraryDatabaseStore.cjs` 幂等持久化 `paper_processing_status.page_count`）；支持按 `nodeId` 子树范围检索与 `readDocumentSection` 分页读节；全部纳入 `removeDocumentIndex` / `pruneOrphanRagIndexes` 原子级联清理、`storageGovernanceCommands.cjs` 统计与 `.pqbackup` 可重建保障（严守 ADR-0001 UPSERT 与 ADR-0003 `excludedDocumentKeys`）。

### 按需可恢复章节总览与单篇按章 Map-Reduce

- **两层章节总览引擎（`electron/backend/rag/overview.cjs`）**：严禁入库自动触发；执行前返回零 LLM 调用的确定性 Token/章数估算（`rag_estimate_document_overview`）；按 `thesis`/`textbook`/`report`/`manual`/`paper` 模板自底向上逐叶/逐章并发生成并逐节点落盘 `rag_nodes.summary_text` + `rag_nodes_fts`；支持随时暂停（`rag_pause_document_overview`）、断点续跑零重复计费及 `agent_runs` 记账；支持一键导出为带 `paperquay://anchor/<id>` 合法 Tiptap JSON 的 PaperQuay 笔记（`rag_export_overview_to_note`，遵守 ADR-0002，绝不自动同步或改动 Obsidian Vault）。
- **单篇长文档按章 Map-Reduce**：通用化 `src/shared/qaSynthesisMapReduce.cjs`（新增 `groupSynthesisSourcesByNode` 与 `shouldUseSynthesisMapReduce`），放开 `current` 范围限制支持单本长文档按章分组 Map-Reduce、`[Sn]` 严格溯源校验，并向 `RetrievalTraceBlock` 实时推送逐章进度事件（`synthesis_chapter_progress`）。

### Agentic 工具箱与长文档动态预算升级

- **11 工具长文档增强（`qaToolDefinitions.cjs` / `qaRetrievalToolbox.cjs`）**：升级 `get_paper_outline` 支持分页（`offset`/`limit`/`hasMore`/`nextOffset`）、`maxDepth`（长书默认 `2`）、`parentNodeId`、`query` 与丰富节点元数据，彻底消灭 80 条硬截断；`search_evidence` 透传 `pageStart`/`pageEnd`/`nodeId`/`sectionPathPrefix`；`read_paper_pages` 长文档弹性放宽至 `5` 页 / `4,000` tok；新增 `read_section` 顺序读节与异步缓存版 `list_paper_figures_and_tables`。
- **循环护栏与防 Context Rot（`qaAgenticLoop.cjs` / `qaEvidenceRegistry.cjs`）**：长文档且 `contextWindow ≥ 64k` 时动态放宽 `maxRounds`（5–6）、`maxToolCalls = maxRounds * 3`（最高 18）、`maxEvidenceTokens = min(32,000, floor(remaining * 0.6))`（32K 硬顶防 Context Rot），未配 `contextWindow` 时应用 `64,000` 安全兜底；新增超 2 轮工具原文紧凑折叠（`foldStaleToolMessages`）、未查大纲前 `zeroRounds` 一次性大纲引导防早停；恢复 `adaptive` 模式多轮指代消解；`qaPromptSystem.cjs` 透传 `pageCount`/`docType`/`structureConfidence` 且短论文提示词保持零变动。

### 阅读器交互闭环、MCP 49 工具对齐与长文档基准

- **阅读器长文档 UX**：`PdfOutlinePanel` 展示章节页码区间、章节摘要气泡与「围绕本节提问 / 加入范围」快捷按钮；`QaComposerBar` 新增可移除章节范围胶囊与前缀缓存精读提示；`readerQaCommands.ts` 新增 `@chapter`/`@section`/`@章` 指令并按模型窗口弹性放宽 `@page` 页数上限；`adaptiveQaPayload.ts` 解绑硬编码上限；锁定单个中等章节（`≤ 20K` tok）时启用 Prompt Caching 友好固定前缀并在跨章 RAG 检索时自动去重重叠分块；新增显式按需 `LongDocOverviewPanel`（费用预估确认 → 实时进度/暂停/续跑 → 导出锚点笔记 → 单篇长文档模式开关），全端 `--pq-*` 令牌与 `l()` 双语合规。
- **MCP 只读对齐与 Skills 契约**：`electron/mcp/` 升级至 **49 个工具（30 只读 / 19 写入）**——新增只读 `get_document_overview`，扩展 `get_paper_outline` 分页与节点元数据、`search_knowledge_base` 范围过滤、`read_paper_content` 支持 `sectionId`/`nodeId`；所有新表/新列均加 `sqlite_master` / `getTableColumns()` 旧库降级守卫，严守 ADR-0003 三点排除与 `locatorState` 契约；同步更新 `skills/` 契约与 MCP 文档。

### 验证

- 新增 5 套完整自动化与端到端回归测试：`tests/r4OutlineTreeDb.test.ts`、`tests/r4OverviewMapReduce.test.ts`、`tests/r4AgenticQa.test.ts`、`tests/r4ReaderUx.test.ts`、`tests/r4McpLongDoc.test.ts`（含 500 页 / 2,250 块合成教材端到端基准与 `.pqbackup` 导出/恢复及派生表重建冒烟）。
- 独立只读 `r4-verifier` 复核全量 diff、ADR-0001..0006、普通短论文零回归、500 页基准与 `.pqbackup` 冒烟通过；全量 `npm run lint`（0 warning）、`npm run typecheck`（7 套 tsconfig 0 诊断）、`npm run build`、`npm test`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run version:check`、`tests/skillsContract.test.mjs`、`tests/paperquaySkills.test.ts`、UI 对比度/令牌/窄屏、`PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（30 视图 0 违规）与 `git diff --check` 全部通过。

## [0.10.0] - 2026-12-27

本版本落地长文档 RAG 优化方案 Phase 2（CJK 双列 FTS5 升级、结构化范围检索、分层重排器、交叉引用 1-hop 补全与重排后有界 Auto-Merge），在零额外 Embedding API 费用与不阻塞冷启动的前提下，显著提升中英混排长文档的 2 字术语召回、指定页/章节精准检索与公式/图表推导完整性。

### 双列 `app_bigram_edge` FTS5 升级与确定性交叉引用图

- **纯 JS CJK 分词器与双列加权倒排索引**：新增零 `require()` 的 `src/shared/cjkFtsTokenizer.cjs`（+ `.cjs.d.ts`）实现 `app_bigram_edge`（连续 CJK 输出相邻二元组 + 首尾单字，英文/数字/公式符号原样交 `unicode61 remove_diacritics 2`）；`rag_chunks_fts` 迁至双列 `fts5(body, section_path)`，写入时剥离 `[Paper | Section]` 头部并按正文 `1.0` / 章节路径 `0.35` 执行双列 `bm25(rag_chunks_fts, 1.0, 0.35)` 加权；`src/shared/ragQueryUtils.cjs` 新增分层 `AND → OR` 匹配（>4 核心词先严后宽），彻底淘汰无序 `LIKE ... LIMIT 120` 截断长书后半部的缺陷。
- **后台无损分批 FTS 迁移**：`electron/backend/rag/schema.cjs` 通过 `fts_norm_version`（`v3-dual-bigram-edge-1`）在 WAL Writer 线程按 500 块/批让出事件循环异步重建 FTS 索引，零 Embedding API 费用、不阻塞应用冷启动且零触碰 `float32` 向量表。
- **确定性 1-hop 交叉引用表与治理**：新增 `rag_chunk_xrefs` 表及 Phase 1 确定性正则抽取（支持 `Eq./式/Table/表/Fig./图/Sec./节` 及 `(3.2.1)` / `(12.104)` / `(A.12)` / `式(B-4)` 等编号），并在 `removeDocumentIndex` / `pruneOrphanRagIndexes` 中原子级联清理、纳入 `storageGovernanceCommands.cjs` 存储统计。

### 分层重排器（Reranker）、范围检索与重排后上下文增强

- **原生 `/rerank` HTTP + 零依赖 LLM Listwise 降级**：新增纯 Node 可用的 `electron/backend/rag/rerank.cjs`，支持 SiliconFlow（`Qwen3-Reranker`）、DashScope（原生及兼容格式 `qwen3-rerank`）、Cohere v2、Jina 与自定义兼容端点；未配置重排 API 时可选启用 LLM Listwise 列表重排（仅传 `[id] 章节路径 + 前 220 字预览`，严格防 ID 幻觉校验），超时/HTTP 异常/解析失败一律无缝回退 RRF 排序。
- **加密设置契约与双语设置页**：`src/shared/appSettingsContract.cjs` 与 `ReaderSettings`/`ReaderSecrets` 扩展 `rerankEnabled`、`rerankProvider`、`rerankBaseUrl`、`rerankModel`、`rerankLlmFallbackEnabled`、`rerankTopN` 及独立密文密钥 `rerankApiKey`（强制经 `enc:v2:` AES-256-GCM 持久化，绝不明文落库）；注册 `rag_test_rerank_endpoint` 与 `rag_rerank_chunks` 两个严格校验 IPC 命令；设置页新增「检索重排（Reranker）」分组（全量 `--pq-*` 令牌与 `l()` 双语，30 视图 `axe-core` 0 违规）。
- **范围检索、强 BM25 短路与重排后增强**：`electron/shared/ragSearch.cjs` 与 `electron/backend/rag/retrieval.cjs` 全链路支持 `pageStart` / `pageEnd` / `sectionIds` / `sectionPathPrefix` 范围过滤（向量路范围精准计算，消除长书后半部全局 top-K 稀释空窗）；单篇 RRF 融合池扩至 Top-35..40 → 分层精排 → **重排后执行** 1-hop `rag_chunk_xrefs` 公式/表/图补全（每问 ≤4 条 / 1,200 tok）与同子节有界 Auto-Merge（≥2 块且占比 >50% 或 ≤1,200 tok），全路径严守 ADR-0003 `excludedDocumentKeys`。
- **前端检索连线与强信号短路**：`src/services/rag.ts` 暴露 `boundary: 'section' | 'document'` 与范围/重排参数；`localRag.ts`、`readerRag.ts` 与 `useQaStreaming.ts` 透传重排与 1-hop/Auto-Merge 元数据，并在明确公式/图表/章节结构信号或强 BM25 领先（首分 ≥0.85 且领先 ≥0.15）时短路跳过多余的 `rewriteQaQueryIfNeeded` 调用。

### 验证

- 新增 5 套端到端与负向回归测试：`tests/r3FtsXrefDb.test.ts`、`tests/r3RerankBackend.test.ts`、`tests/r3RerankSettingsUi.test.ts`、`tests/r3SearchPipeline.test.ts`、`tests/r3FeRetrievalWire.test.ts`。
- 独立只读 `r3-verifier` 复核全量 diff、ADR-0001..0006 与 12 项负向实证探针（500 页末章 2 字中文召回、三级/附录公式号、跨页表、页码/章节范围向量不空窗、真实 HTTP 超时/500/LLM 幻觉 ID 回退 RRF、1,250 块旧库无损 FTS 迁移零向量变动）通过；全量 `npm run lint`（0 warning）、`npm run typecheck`（7 套 tsconfig 0 诊断）、`npm run build`、`npm test`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run version:check`、UI 对比度/令牌/窄屏、`PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（30 视图 0 违规）与 `git diff --check` 全部通过。

## [0.9.0] - 2026-12-27

本版本落地长文档 RAG 优化方案 Phase 1（索引提速、大文件解限与两阶段渐进就绪），让 300–500 页教材与学位论文在导入后秒级进入关键词可检索状态，后台按当前阅读章节优先并发补齐全精度 `float32` 向量，彻底突破 64 MiB PDF 提取上限，并补齐 MinerU 长文档分片断点续传与全端实时进度/取消闭环。

### 两阶段渐进索引与 SQLite 引擎

- **增量 Schema 与零破坏迁移**：`electron/backend/rag/schema.cjs` 幂等新增 `rag_indexes.lexical_ready_at` 与 `rag_chunks.content_hash`（含复合索引 `idx_rag_chunks_content_hash` 与暂存表对齐索引），不改动既有 `status` 枚举，并对旧库与 MCP 只读连接全面施加 `getTableColumns()` 兼容守卫。
- **Phase 1 秒级词法就绪 + Phase 2 增量挂向量**：`electron/backend/rag/indexing.cjs` 拆出 `indexDocumentLexical` 与 `attachChunkVectors` 并打通 `ragStore` / `ragWorkerHost` / `ragMembership`（`rag_index_document_lexical`、`rag_attach_chunk_vectors`，受文献成员锁保护并失效图谱快照缓存）；Phase 1 落盘 `rag_chunks` + `rag_chunks_fts` 并置 `lexical_ready_at` 后，`electron/shared/ragSearch.cjs` 与 `electron/backend/rag/retrieval.cjs` 立即开放 FTS/精确/读页/上下文检索（同时严格维持 ADR-0003 `rag_enabled = 0` 拦截与未就绪失败态隐藏）；按 `content_hash` 自动复用同模型既有 `float32` 向量跳过重复嵌入。
- **分批暂存重建提交**：`commitStagedRebuild` 改为键集分页分批提交（每批 200 块），显著降低长书 4096 维切换时的单事务 WAL 锁阻塞与内存尖峰。

### Provider 感知并发嵌入、AIMD 限速与跨 IPC 真取消

- **动态批打包与有限并发**：`src/shared/embeddingConfig.cjs`（零 `require()` + `.cjs.d.ts`）新增 Provider 画像（OpenAI 64 条/32K tok、SiliconFlow 32 条/16K tok、DashScope 10 条/8K tok、通用回退 24 条/16K tok，支持用户覆盖）、Token 感知动态分批 `packEmbeddingBatches`、默认并发 `3`（可配上限 `6`，同步接入 `appSettingsContract` 与 `ReaderSettings.ragEmbeddingConcurrency`）、AIMD 429 自适应降速退避（遇 429 自动减半降至 `1` 并连续成功渐进恢复）与滑动窗口并发执行器 `runConcurrentEmbeddingBatches`（异常安全无未捕获拒绝）。
- **跨 IPC 即时中止**：`electron/backend/openAiTransport.cjs` 与 `electron/backend/aiCommands.cjs` 落地 `ai_embed_texts` / `ai_cancel_embedding` 及 `rag_embed_chunks` / `rag_embed_text` 的 `requestId` → `AbortController` 绑定，点击取消后立即中止主进程在途 HTTP 请求与重试等待定时器。

### 大 PDF 主进程流式解析与 MinerU 分片续传

- **突破 64 MiB base64 IPC 上限**：`electron/backend/pdfMetadataCommands.cjs` 复用随包打包的 `loadPdfJs()` 与 `fs.promises.open` + `PDFDataRangeTransport`（64 KiB 分片按需读），新增 `pdf_extract_text_pages`、`pdf_extract_outline` 与 `pdf_health_probe`（受 `pathPolicy` 与 `safeRealpathSync` 保护、支持至 512 MiB，全部注册进声明式 `ipcCommandManifest.cjs` 实现 0 未校验命令）；阅读器健康探测（`pdfHealthProbe.ts`）与单篇/文库 `pdf-text` 索引均优先走主进程流式提取。
- **MinerU 分片级断点续传与离线程解析**：`electron/backend/mineruCommands.cjs` 与 `electron/backend/mineruMerge.cjs` 将拆片状态持久化至受控目录 `.split-checkpoints/` 的 `split_manifest.json`，单片失败保留已完成分片、重跑自动跳过已验证分片并在最终合并成功后清理（超 7 天孤儿自动回收）；超过 2 MiB 的合并结果改按落盘路径与轻量摘要交付，避免巨型 JSON 跨 IPC 拷贝；`libraryRagIndexing.ts` 与 `useReaderRagIndexActions.ts` 复用 `mineruParseWorker.ts` 离线程解析 MinerU JSON。

### 前端状态机、章节优先回填与实时进度 UI

- **当前阅读章优先与逐批进度**：`src/services/localRag.ts`、`src/features/reader/ragStagedRebuild.ts` 与 `src/features/reader/useReaderRagIndexActions.ts` 贯通两阶段状态机：Phase 1 落盘即推送 `RAG_INDEX_STATUS_UPDATED_EVENT` 并立即开放词法检索；Phase 2 通过 `prioritizeChunksForEmbedding` 优先嵌入当前阅读页/章节，逐批挂载向量并刷新实时进度，完整透传取消信号与并发设置。
- **聊天区与文库进度/取消体验**：新增 `src/features/reader/chat/RagIndexProgressBanner.tsx` 并接入 `QaComposerBar` 与 `PaperRagPanel`，以 `--pq-*` 设计令牌与 `l()` 双语展示逐批进度条、Phase 1「关键词已就绪」徽章、后台索引文献标题及可立即中止后端嵌入的取消按钮。

### 验证

- 新增 5 套端到端与负向回归测试：`tests/r2TwoPhaseDb.test.ts`、`tests/r2EmbedEngine.test.ts`、`tests/r2PdfStream.test.ts`、`tests/r2MineruResume.test.ts`、`tests/r2ClientUi.test.ts`。
- 独立只读 `r2-verifier` 复核全量 diff、ADR-0001..0006 与负向用例（429 降速、断网续传零重复嵌入、>64 MiB 流式解析、Phase 1 词法可搜且 `rag_enabled=0` 仍严格拦截）通过；全量 `npm run lint`（0 warning）、`npm run typecheck`（7 套 tsconfig 0 诊断）、`npm run build`、`npm test`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run version:check`、UI 对比度/令牌/窄屏测试、`PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（30/30 视图 0 违规）与 `git diff --check` 全部通过。

## [0.8.2] - 2026-12-27

本补丁版本落地长文档 RAG 优化方案 Phase 0（止血修复与零成本提质），在不改动外部配置与既有核心数据结构的前提下，消除长文档索引遇错清零、多篇检索单书挤占、纯 `pdf-text` 引用跳页失败及高频重复分块等关键缺陷。

### 修复与优化

- **索引失败断点保留与重试增强**：改造 `electron/backend/rag/indexing.cjs` 中 `reportFailure` 不再调用 `deleteDocumentSourceData()`，失败时保留已入库分块、FTS 与向量并记录错误与冷却期，配合 `src/services/localRag.ts` 在 `status === 'failed'` 且 `embeddingDimension > 0` 时按 `listIndexedChunkIds` 差集续传（切模型/切签名连续预批失败仍严格防误计旧进度）；暂存表孤儿清理窗口放宽至 24 小时并保护记录了 `rebuild_error` 的任务（7 天）；`electron/backend/openAiTransport.cjs` 提升 Embedding 重试至 `maxRetries = 5`、指数退避 `1s → 2s → 4s → 8s → 16s` 与 `Retry-After` 上限 `30s`；`rag_chunks` 补建 `idx_rag_chunks_doc_page` 与 `idx_rag_chunks_doc_section` 复合索引。
- **向量检索结构元数据、多篇配额与公式/MCP 修复**：`electron/shared/ragSearch.cjs` 的 `searchVectorChunks` 回表补选 `section_id` / `section_path`（带 `getTableColumns()` 旧库兼容守卫），并在多篇/全库检索 `prunedVecRows` 阶段加入单篇向量配额预保护（支持空位回填、不限制单篇/别名查询，严守 ADR-0003 `excludedDocumentKeys`）；修复 `src/shared/ragQueryUtils.cjs` `extractFormulaNumbers` 正则，支持三级公式号 `(3.2.1)`、三位数 `(12.104)` 及附录字母公式 `(A.12)` / `式(B-4)` 并拒绝年份误匹配；修复 `electron/mcp/domains/mineru.cjs` 的 `get_paper_outline` RAG 回退对 JSON 数组 `section_path` 先 `JSON.parse()` 再回退 `split('>')`。
- **阅读器引用跳页、分块缓存与摘要模型隔离**：修复 `src/features/reader/hooks/useQaCitations.ts` 中 `handleSelectQaCitation`（及上下文定位），当 `flatBlocks` 无匹配块但 `citation.pageIndex` 有效时自动切回阅读视图并跳转 `PdfViewer` 至目标页（对齐 `page-grounded`）；`src/services/localRag.ts` 新增按 `(documentKey, sourceSignature, extractorVersion)` 键控的 24 条 LRU `PreparedRagDocument` 缓存，消除每次问答重复同步分块；`buildPaperSummarySourceKey` 及 3 处调用方补齐 `modelKey` 避免切换模型命中旧摘要缓存；`RagRetrievalResult` 补齐可选 `sectionId` / `sectionPath`。
- **回归测试**：新增 `tests/r1RagBackendPhase0.test.ts`、`tests/r1SearchMcpPhase0.test.mjs` 与 `tests/r1ReaderFePhase0.test.ts`，并同步更新 `tests/ragStore.test.ts` 与 `tsconfig.tests.mjs.json`。

### 验证

- 独立只读 `r1-verifier` 复核全量 diff 与 ADR-0001..0006 合规性，定向回归 71/71 通过；全量 `npm run lint`、`npm run typecheck`（7 套 tsconfig）、`npm run build`、`npm test`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run version:check` 与 `git diff --check` 全部通过。

## [0.8.1] - 2026-12-26

本补丁版本修复实机升级后发现的「MinerU 已解析」智能视图默认计数误报为 `0` 的根因，并将文库 `mineruParsed` 筛选统一接入 SQLite 原生 `paper_processing_status` 查询。

### 修复

- **智能视图「MinerU 已解析」计数与列表筛选**：`ListPapersRequest` 补齐 `mineruParsed` / `mineruStatus` 字段声明，`buildPaperQuery` 在省略局部 `mineruPaperIds` 时直接输出 SQL 原生 `mineruParsed: true`（走 `paper_processing_status` 权威索引），`buildSavedViewCountQuery` 与 `useLibraryCatalog` / `usePaperSelection` 统一改用 SQL 筛选；同时在 `useSavedLibraryViews` 中订阅 `mineruDiscoveryVersion`，确保未开启「MinerU 已解析」筛选时侧边栏计数也能准确反映全库已解析数量，点击视图后直接覆盖分页全库。
- **回归测试**：在 `tests/libraryFilters.test.ts`、`tests/batch3LibraryFeatures.test.ts` 与 `tests/libraryQueryPolicy.test.ts` 中补齐空 `mineruPaperIds` 场景与 SQL 原生 `mineruParsed` 过滤契约测试。

## [0.8.0] - 2026-12-26

本版本完成 v0.6.23 全栈审阅整改与 v0.7–v0.8 演进路线图全部 8 个批次（Batch 0–7）：封堵核心安全与平台阻断缺陷，落地 5.0 GB 级本地库存储与 RAG 治理中心，全面优化阅读器拖拽性能、暗色对比度、960px 窄屏与无障碍（30 屏 0 违规），闭环 RetainPDF v5.2.0 / Zotero 单快照 / PDF 资产全生命周期，并上线笔记回收站与版本历史、图谱可读性重构与作者消歧工作台、阅读器生产力四件套、统一多格式引文引擎、非破坏性 PDF 批注书签、多文献对比矩阵与快速分拣看板。

### 安全、IPC 与核心底座（Batch 0 / 3 / 6）

- **安全与 Windows 兼容性**：为 `zoteroLocalDataDir` / `mineruCacheDir` / `remotePdfDownloadDir` 补齐 `pathPolicy` 准入校验并阻断落入可写根；修复 Windows 小写盘符导致 `isTrustedRendererUrl` 误拦整站 IPC 的问题；将 `openAlexApiKey` 迁入 `enc:v2:` 密文区并自动迁移清空 SQLite 明文；单文件选择与拖拽改用 `approveReadFilesOnly`（补 `event.isTrusted`）并隔离持久化根与临时文件队列，移除废弃 `reader_secret_*` IPC；修复系统截图异步 `mkdir` 竞态并新增可取消 IPC `capture_system_screenshot_cancel`。
- **声明式 IPC 与 MCP 护栏**：落地声明式 `electron/ipcCommandManifest.cjs`（228 个已放行命令实现 **0 未校验**）；重构 MCP 工具描述符平面与自动写护栏中间件（48 工具：29 只读 / 19 写）。
- **PDF 资产与更新器安全**：`pdf_assets` / `pdf_attachment_bindings` 全生命周期事务同步与存量对账（`COUNT(attachments) === COUNT(pdf_attachment_bindings)`），补齐改名互斥锁、交换环回滚补偿与符号链接防护；`app_update_install` 先等待 `shutdownBackend` 再执行 `quitAndInstall`，`installer.nsh` 通过环境变量传递 `$INSTDIR` 兼容含单引号安装路径。
- **多 GB 备份与已授权目录**：修正跨卷磁盘空间核算，补打包 `parse-edits/` 与 `.screenshots/`，启用 `.json`/`.md`/`.txt`/`.sqlite` `deflate-raw` 压缩采样（合成压测降容 87%–96%）、目录级原子恢复与启动恢复进度窗；拆细 MinerU 文本（默认开）与页面图片（默认关）备份范围，支持选择性恢复及「已授权文件夹」查看与单条撤销。

### 存储治理与 RAG 检索提纯（Batch 1）

- **智能单源与检索去重**：默认 `ragSourceMode` 升级为 `mineru-preferred`（MinerU 就绪后自动淘汰冗余 `pdf-text`，保留 `hybrid` 为高级选项）；向量召回与自适应检索在 Top-K 截断前执行跨页去重；切片治理过滤纯数字噪声并合并过短片段，剥离 `[Paper:...]` 头部避免污染 FTS5。
- **向量压实与离线量化**：`vec0` `chunk_size` 降至 32 并优化分区，移除一次性压缩跳过标记改为按实时空洞率触发，提供零 API 费用可选离线 `int8` 标量量化与高维 Embedding 维度建议。
- **`.mineru-cache` 与 `paper_processing_status`**：新解压跳过 `*_origin.pdf` / `*_layout.pdf` / `*_spans.pdf` / `*_model.json` 及冗余中间 JSON；激活 `paper_processing_status` SQL 状态表（含旧版 `CHECK` 约束与废弃触发器自动迁移），省去冷启动数千次磁盘探测；新增「存储治理中心」设置页并严格保护 ADR-0003 暂停文献（`rag_enabled=0`）；MCP 过滤已删论文孤儿索引。

### 阅读器、对比度、窄屏与无障碍（Batch 2 / 5）

- **阅读器交互与性能**：修复 `BlockViewer` 工具栏折行压正文与侧栏 QA `/xray` 斜杠菜单回弹叠压；分栏拖拽改用 GPU `translate3d` 细线预览与分帧松手，移除 `flushSync` 并收敛单协调器；双 PDF 对照补齐独立缩放、多译版选择器与窄屏防重叠；单块视觉重析支持 `AbortController` 取消并抽离 `BlockVisualRepairSession`。
- **阅读器生产力四件套**：新增 PDF 四档护眼滤镜（原色 / 柔和暗淡 / 护眼暖黄 / 暗色反色，不反色高亮层）、PDF.js `PDFFindController` 页内搜索（`Ctrl+F`）、自由拖框区域截图进问答/笔记，以及未解析中栏一键解析按钮。
- **暗色对比度、960px 窄屏与全端 `axe-core` 0 违规**：修复暗色 `HtmlAnswerFrame` 与 TipTap `<mark>` 对比度、模态框拦截全局快捷键、文献库 `PaperRagPanel` 紧凑卡片化、英文批量栏 `Include/Exclude in KB` 与单行收口、`960px` 抽屉详情、分类树 `nested-interactive`、笔记标签角标 `label-content-name-mismatch` 与废弃 `aria-grabbed` 属性，并将 `ReaderPreferencesWindow` 收敛至 9 个顶层 Props；移除 `createCategoryFolders` / `folderWatchEnabled` 两个未接线假开关并优化设置层级。

### 文献库、笔记与知识图谱升级（Batch 3 / 4 / 5 / 7）

- **文献库、RetainPDF 与 Zotero**：修复 Crossref 盲取 `rows=1` 污染与 PDF 首页 DOI 提取；修复 RetainPDF v5.2.0 连续重渲染 `attachAttempts` 上限、`sbs` 双栏槽位分离与状态刷新；全链路保留 `author.rorId`；桌面 Zotero 本地同步收敛为单次 `VACUUM INTO` 快照并完整水合书目与标签；新增一键 Tier 分档、前置 Smart Views、键盘 `1–5/0` 快速分拣与全局阅读分析看板；抽离 Desktop/MCP 字节一致的 7 格式引文引擎（GB/T 7714 / APA 7 / IEEE / BibTeX / RIS / CSL-JSON / `\cite{}`）及 `.bib`/`.ris`/DOI 列表导入。
- **笔记全生命周期**：新增回收站（预览 / 还原 / 彻底删除 / 30 天策略）与 `note_revisions` 20 版本历史抽屉；支持 1.5s 空闲防抖自动保存与 `>4 MiB` 超限提示；修复 TipTap 公式点击实时编辑、`$50 to $100` 非货币误转、Obsidian 多行 YAML / `taskList` / 只读锚点摘录往返与工作区混合向量搜索；新增单篇/文件夹导出（MD / HTML / PDF 含参考文献与图片抽离）、`[[Note|Alias]]`/`[[Note#Heading]]` 跳转与右栏「未链接提及」。
- **知识图谱与作者消歧**：优化 258 篇图谱 LOD 标签防重叠与孤立节点聚类，消除切回缓存穿透并抽离 headless `GraphCanvasController`；引文匹配支持多年度与教材改版放宽及 Crossref 空引文负缓存；新增东亚连写变体检测、「作者变体与别名」工作台弹窗及 MCP `list_author_aliases` / `manage_author_alias`。
- **深度研究能力（v0.8.0）**：新增非破坏性 SQLite PDF 多色高亮/便签/书签侧栏（不修改原 PDF SHA-256，与 MCP `list_annotations` 互通，显式 `pdf-lib` 压平导出）；新增 arXiv 元数据解析、OpenAlex 前向引用、离线 MinerU 参考文献提取、「高频缺失核心文献」发现与事务级重复文献安全合并；新增多文献结构化对比矩阵（记入 `agent_runs` 的有界并发抽取/取消/单格重试、手工修订、单元格直跳 PDF/Block 及 CSV / Markdown / LaTeX `booktabs` / ADR-0002 锚点综合笔记导出）。

### 验证

- **5.0 GB 真实库隔离实测（258 篇论文，零修改 `%APPDATA%\PaperQuay`）**：纯 float32 瘦身 31.7s 释放 **2.40 GiB（49.2%）**，叠加可选离线 `int8` 量化共释放 **2.95 GiB（60.5%，RAG 2,149.75 MB → 407.94 MB）**；29 篇暂停文献分块 0 漂移；`pdf_assets` 334/334 守恒；实机小写盘符启动 0 渲染异常。
- **全量自动化与离线 E2E**：`npm run verify:desktop`（8/8 旅程）、`npm run lint`、`npm run typecheck`（7 套 tsconfig）、`npm run build`、`npm audit --omit=dev --audit-level=high`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（48 工具）、`npm run skills:sync -- --all` + `npm run skills:check`、`npm run version:check`、实机 Electron `axe-core`（30/30 视图 0 违规）、`mineruReaderLayout`、全量 `npm test` 与 `git diff --check` 全部通过。
- 完整 Windows NSIS 安装包覆盖升级与线上云端 API 实扣费场景留待安装发布包后复核。

## [0.6.23] - 2026-12-22

本版本完成与 RetainPDF `v5.0.8–v5.2.0` 的全面对接升级：修复探测超时误判与前端「原地重渲染」契约缺陷，对齐 `v5.1.0` 翻译默认参数与阶段重试语义，并打通 PaperQuay 与 RetainPDF `v5.2.0` 全权 MCP v2 的双 MCP 协同闭环。

### RetainPDF 集成与可靠性

- **探针超时拆分与缓存**：`GET /health` 维持 `1500ms` 快速探活，`GET /api/v1/capabilities` 独立放宽至 `8000ms` 并增加 30 秒内存缓存；明确区分简易服务（HTTP 404/405）与冷启动超时，避免误判服务未运行或重复拉起进程。
- **对齐 v5.1.0 默认参数与严格校验**：默认 `translation.batch_size` 由 `8` 切换为 `1`；`paddleApiUrl` 为空或官方默认地址时不再硬填 `https://paddleocr.aistudio-app.com`（保持本地自动分片与 `>100MB` 豁免）；修复顶层 `translationOptions` 与 `developerConfig.translationOptions` 双 schema 优先级；补齐 `reasoning_effort`（`disabled|none|low|medium|high`）与 `rpr_font_weight`（`300|400`）严格白名单，并归一化已淘汰项（`precise → sci`、`toc_context="rules" → "off"`，不再透传 MinerU `extra_formats`）。
- **阶段重试与长文档超时升级**：阶段重试支持 `bypass_cache`（翻译阶段默认绕过旧缓存）与 `mode: "current_settings"`（彻底重跑复用当前最新配置，旧版返回 400 自动回退 `from_stage`）；支持 `supports_desktop_credential_ref` 时默认 `runtime.timeout_seconds` 对齐 `1800s` 以启用 RetainPDF `v5.0.9+` 长文档自适应超时放宽（最高 4 小时），旧版保持 `7200s` 回退。
- **v5.2.0 零配置兜底与元信息**：读取 `runtime-ports.json` 的 `app_version`/`mcp_compatible` 并在状态接口透出 `appVersion`、`mcpCompatible`、`rprFitAvailable`；缺少 `desktop-config.json` 但服务支持 `credential_ref` 时，自动按 `capabilities.defaults` 构造内存配置兜底。

### 详情面板与重渲染体验

- 修复 `RetainPdfTranslationPanel` 对真实 RetainPDF `StageRetryActionView`（无顶层 `create_new_job`/`mode` 字段）的匹配缺陷，恢复「原地重渲染」按钮真实可见。
- 在翻译完成（`ready`）态补充紧凑「原地重渲染」与「按当前设置重跑」按钮，并在失败/取消态的「彻底重跑」透传 `useCurrentSettings: true`。

### MCP 与 Skills 协同

- PaperQuay MCP 的 `attach_translated_pdf` 新增向后兼容可选参数 `variant`（`'default' | 'sbs'`），支持外部 Agent 挂回 RetainPDF 双栏对照 PDF 时沿用桌面端一致的 `_sbs` 命名变体。
- 更新 `paperquay-library-manage` Skill、`docs/MCP_AGENT_INTEGRATION.md` 与 `docs/USER_MANUAL.zh-CN.md`，明确 PaperQuay MCP 与 RetainPDF v5.2.0 原生 50 工具 MCP 的正交分工与双向协同流程。

### 验证

- 本机实机联动 RetainPDF `v5.2.0` 只读探针与 `retainpdf_get_status` 干跑通过（`running: true`、`appVersion: "5.2.0"`、`mcpCompatible: true`、`supports_desktop_credential_ref: true`、`rprFitAvailable: true`、`config.ready: true`）。
- `npm run lint`、`npm run typecheck`、`npm run build`、`npm run version:check`、`npm audit --omit=dev --audit-level=high`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run skills:check`、`PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`、`npm test` 与 `git diff --check` 全部通过。
- 真实 PDF 端到端翻译/原地重渲染提交与安装版交互回归留待 Windows 安装包发布后人工复核。

## [0.6.22] - 2026-12-19

本版本完成阅读器三栏拖动与高频交互性能治理，把拖动预览与最终提交拆开，并同步收敛文库、浮动问答、图谱滑杆、PDF/结构块和聊天流式渲染路径。

### 阅读器与共享拖动

- 新增共享 `PaneResizeSession`：按动画帧合并指针移动，复用 Pointer Capture，并统一处理 `pointercancel`、`blur`、`lostpointercapture`、`buttons === 0` 与 Escape 取消；拖动期只写 CSS 变量或合成层 transform，释放时一次提交。
- 阅读分栏拖动期冻结 PDF/结构块窗格内容宽度并裁剪预览，不再逐帧触发 `DocumentReaderTab` 状态更新；释放后一次提交比例、写入存储并完成 PDF/块适配。
- 问答侧栏拖动改用不透明原生窗格背景、固定内容宽度及轻量填充/分隔条位移预览，聊天消息和输入区不再跟随每个指针事件重渲染；释放后一次提交宽度和持久化，窗口缩放与拖动取消会按当前主区域宽度重新夹取。
- 移除阅读分栏、问答侧栏与空分栏的 300ms 重型宽度过渡，保留分隔条局部悬停反馈。
- PDF 与翻译对照窗格拖动期不调用 PDF.js 最终 fit 或页面重绘：fit 预设使用 CSS transform 预览、数字缩放保持冻结裁剪；`ResizeObserver`/`MutationObserver` 只标记失效，释放后每个窗格最多提交一次最终适配与 host 同步，`pagesinit` 与释放时缩放合并为一次最终操作并保留用户缩放优先。
- 结构块视图拖动期冻结高度测量、公式溢出/编号宽度观察器与多选虚拟窗口扩张；释放后恢复选区、锚点、滚动位置并统一重测。
- 阅读热力图采样在拖动期间暂停，释放后从新布局继续计时。

### 文库、浮窗与图谱

- 文库分类栏、主列表与详情栏迁入共享拖动会话，拖动期通过未注册的 CSS 变量移动边界，未拖动轴保留已提交兜底宽度，不重渲染列表、不写 `localStorage`；释放时一次提交栏宽并各持久化一次。
- 文库后台分类/查询刷新、首屏/全库快照、阅读进度、摘要、MinerU 状态、原生文献更新和文件位置探针合并查询期间到达的原生 revision，并在拖动结束后提交，避免慢响应覆盖新状态或在拖动期触发 React 提交。
- 浮动问答面板标题栏拖动改用 `translate3d` 合成层预览，不逐帧重渲染 `ChatWorkspacePanel`；释放与取消都按当前视口重新夹取位置尺寸，拖动中窗口缩放不写存储，CSS resize 回调继续 150ms 合并。
- 图谱参数滑杆拖动只更新本地草稿，释放/失焦时提交；图谱偏好持久化改为 280ms 尾随合并，并在页面隐藏、卸载或组件释放时刷新。

### 问答渲染与流式回答

- 流式 Markdown 按已完成块与增长尾段分段渲染，稳定块缓存解析结果且不污染流式前缀的归一化 LRU；引用块、列表和缩进中的引用定义保持在完整文档上下文。
- 流式 HTML 回答阶段显示有界源码预览，收流后只挂载一次沙盒 iframe；iframe 高度测量限定容器与 `body`，拖动期间暂停并在释放后收口。
- 已完成问答行启用 `content-visibility: auto` 与固有高度记忆，排除流式行、悬停/焦点行、展开的检索轨迹或 `aria-expanded` 区域；自动贴底提取为独立 hook，在拖动期暂停并合并释放后的校正。

### 验证

- `npm run lint`、`npm run typecheck`、`npm run build`、`npm run version:check`、`git diff --check` 通过。
- `npm test` 2,587 项通过（2,573 通过、14 项可选跳过）；Electron 布局测试、UI 对比度/设计令牌/最小宽度检查、浅深主题 axe 扫描、MCP bundle 与 CI doctor 9/9、技能契约 9/9 通过。
- 隔离 Electron 三轮基准（30 页 PDF、480 个结构块、48 条问答消息、20 个 HTML iframe）：阅读分栏拖动 P95 中位数 `18.8ms`（轮内 `12.6–18.8ms`）、主线程任务中位数 `301.2ms`（轮内 `228.2–332.3ms`）、布局 `20.1ms / 92` 次；问答拖动 P95 `25ms`、任务中位数 `234.6ms`、布局 `1.7ms / 6` 次。拖动期无 React 提交、PDF canvas 重绘、iframe 重载、块测量或宽度存储写入，无 `> 50ms` 长帧。
- 上述性能数据来自 `--disable-gpu` 的隔离离屏环境，并显式禁用后台/遮挡节流；真实 GPU 60/120/144Hz 与高 DPI 桌面体感仍需安装后人工复核。

## [0.6.21] - 2026-12-19

### 阅读器

- 隐藏 MinerU 正文行内公式多余的横向和纵向滚动条，超长公式仍可横向滚动。
- 拖动 PDF、结构化正文和问答侧栏之间的分隔线时，实时调整栏宽，松手后集中测量正文块高度并校正阅读位置。

## [0.6.20] - 2026-12-19

### 构建与测试

- 为 Build 和 Release 验证作业设置 25 分钟上限，其中全量测试最多运行 15 分钟。
- 补齐重解析翻译、模拟浏览器、esbuild、MCP、Worker 及桌面测试的退出清理，移除两处无限轮询。
- 测试进程独立记录文件名、运行时长、活动资源类型与退出码，便于排查用例通过后进程仍在运行的问题。

## [0.6.19] - 2026-12-19

本版本修复 MinerU 阅读器在宽屏、长公式和公式编号场景下的显示问题。

### 修复与改进

- 阅读正文和独立公式根据实际阅读窗格宽度自适应，正文宽度上限为 1120px，独立公式可使用完整窗格宽度。
- 为 KaTeX 顶层公式编号动态预留空间，修复长公式末尾与编号重叠的问题。
- 长公式和超长行内公式支持局部横向滚动，长链接和连续英文内容支持合理换行。
- 调整阅读窗格宽度时重新计算虚拟列表高度，并保持当前可见块和块内阅读位置。
- 新增 Electron 布局回归测试，覆盖宽窄窗口、公式编号、长文定位、复制、PDF 切片切换和多选。

### 验证

- \`npm run lint\`、\`npm run build\`、\`npm test\` 和 \`git diff --check\` 通过。
- 全量测试 2527 项通过 2516 项，失败 0 项，跳过 11 项可选性能或模型基准。
- Electron 布局专项测试通过，浅色和深色主题 axe 扫描均为 0 项违规。

## [0.6.18] - 2026-12-17

本版本完成全仓 UI 字体、字号与按钮原语一致性修复，根治未手写字号/内边距的 `<Button>` 继承 16px 粗体与挤压折行问题，补齐缺失的 `.pq-button-danger` 样式，统一中文字体回退栈与字重，并将全仓 47 处低于设计规范的 `text-[10px]` 升档至 `text-[11px]`，同时新增机械回归守卫测试。

### 修复与改进

- **按钮原语与全局按钮样式基线（`src/ui/button.tsx`、`src/app/index.css`、`src/ui/dialog.tsx`）**：
  - 为 `Button` 补充默认基础类（`inline-flex shrink-0 items-center justify-center whitespace-nowrap font-semibold`）及 `sm`（`px-2.5 text-xs gap-1.5`）/ `md`（`px-3 text-xs gap-1.5`）标尺，修复 `ghost`/`danger` 变体图标纵向换行与裸调用继承 16px 粗体的问题；`IconButton` 默认补 `shrink-0`；
  - 将 `.pq-icon-button`、`.pq-button`、`.pq-button-secondary`、`.pq-button-primary` 与新增的 `.pq-button-danger` 归入 `@layer components`，统一补 `white-space: nowrap`、`flex-shrink: 0` 与 `gap: 0.375rem`，修复备份迁移与进度面板 3 处高危按钮无样式问题；
  - `ConfirmDialog` 危险确认按钮改为 `.pq-button-danger`，与取消按钮圆角（`--pq-radius-sm` 8px）对齐。
- **字体栈与字重统一（`src/app/index.css`、`tailwind.config.ts`、`src/features/graph/graphStyles.ts`、`src/features/reader/chat/HtmlAnswerFrame.tsx`）**：
  - 在无衬线字体栈补齐 Windows `'Microsoft YaHei UI'` 并同步到 `tailwind.config.ts`、知识图谱样式与 HTML 回答沙箱，移除未内置的 `Inter` 依赖；
  - 将 `index.css`（3 处）与 `HtmlAnswerFrame.tsx`（1 处）中的非标准字重 `font-weight: 650` 归一化为 `600`。
- **设置页、弹窗与同行排版修复**：
  - 修复「文档解析」设置页 RetainPDF 凭证行输入框挤压按钮折行（补 `min-w-0 flex-1`），并将 MinerU 缓存目录同行 4 按钮统一收敛为 `<Button size="sm" variant="secondary">`；
  - 修复备份恢复目录行「跳过」按钮与笔记工具栏浮层按钮的挤压风险；
  - 为 3 个译版语言对话框内 6 处裸 `.pq-input` 控件补齐 `px-3 py-2 text-[13px]`，为 `LiteratureFilterPopover` 底部按钮补 `px-3 py-1.5`，并清理 7 个文件中与 `gap` 叠加的多余图标 `mr-*` / `ml-*`。
- **全仓最小字号规范收口（`text-[10px]` → `text-[11px]`）**：
  - 按 `docs/ui-design-system.md` §3 将 10 个文件共 47 处 `text-[10px]` 统一升级为 `text-[11px]`（覆盖图谱侧栏/悬浮提示/检查器、问答科研模式栏、文库分类栏/行徽标与块标牌）。
- **新增自动化 UI 回归守卫（`tests/uiPrimitives.test.ts`、`tests/uiDesignTokens.test.ts`、`tests/uiA11yI18n.test.ts`）**：
  - 锁死 `Button`/`IconButton` 默认排版与防挤压契约、全仓 `.pq-button-*` 定义完整性以及禁止小于 11px 字号回潮。

## [0.6.17] - 2026-12-17

本版本完成对上游 `v0.1.26` 近期提交的定向评估与 8 项高价值改动借鉴，涵盖 PDF 缩放防闪烁、阅读器防跳动、Qwen-MT 与自建 MinerU 兼容、免 API Key 微软免费翻译引擎以及文库分类校验与排序拖拽体验优化，同时保持本项目既有 `--pq-*` UI 体系、安全边界与测试契约完整不变。

### 新增

- **内置微软免费翻译引擎（免 API Key，`electron/backend/microsoftTranslate.cjs`）**：
  - 接入微软 Edge 免费批量翻译接口，内置 LaTeX 公式（`$...$`、`$$...$$`、`\[...\]`、`\(...)`）与行内/代码块占位保护、按字符与条数分批重试及 `AbortSignal` 取消控制；
  - 注册 `translate_text_microsoft_free` 与 `translate_blocks_microsoft_free` IPC 通道并同步纳入持久化设置契约与 `tsconfig.checkjs.json`；
  - 接入全文块翻译、单块重译、划词翻译、文献库批量翻译及单篇/批量标题翻译（复用本地 `titleZh`）；默认引擎保持 `openai` 无感兼容已有配置，可在 **设置 → 翻译** 独立切换全文/标题与划词引擎并一键测试连通性。
- **自建本地/局域网 MinerU `/file_parse` 免 Token 兼容**：
  - 在严格保留既有 `isAllowedMineruEndpoint` SSRF 边界（仅放行官方云端 HTTPS 及回环/RFC1918/`.local` 地址）与 `pathPolicy` 读取白名单的前提下，非官方云端端点支持留空 API Token 并直连 `POST /file_parse` multipart 上传与 ZIP 限额解包；
  - 前端新增 `mineruApiRequiresToken(apiBaseUrl)`，同步放行阅读器、文献库单篇/批量解析与设置页状态提示。
- **文献拖拽排序/归类悬浮预览卡片**：在 `LiteraturePaperList` 指针拖拽排序与拖放归类时通过 Portal 渲染基于 `--pq-*` 令牌的跟随光标预览卡片，实时展示论文标题与目标分类名称。
- **新增 4 组专项回归测试**：`tests/microsoftTranslate.test.mjs`、`tests/qwenMtCompatibility.test.mjs`、`tests/mineruLocalCompatibility.test.mjs`、`tests/upstreamLibraryAdoption.test.mjs`（全部纳入 `tsconfig.tests.mjs.json`）。

### 修复与改进

- **PDF 滚轮缩放锚定与重绘防闪烁**：将 `.pdf-annotation-scroll` 调整为 `scroll-behavior: auto` 以配合 PDF.js 同步锚定，`Ctrl+滚轮` 传入光标 `origin` 与 `drawingDelay: 60` 并补偿页盒几何偏移；通过 `pagerender` / `pagerendered` 配合 `.pq-pdf-render-pending` 在重绘完成前保留旧缩放层。
- **阅读器划词译文高亮防跳动**：`activateBlock` 新增 `scrollPdfHighlight?: boolean`，划词译文返回并高亮原文时不再强行滚动 PDF 或双栏视口。
- **Qwen-MT 翻译模型兼容**：在 `openAiRequestBuilder.cjs` 与 `aiCommands.cjs` 自动识别 `qwen-mt*` 模型，强制 `chat_completions`、剥离 `system` 消息与 `temperature`/`reasoning_effort`，改用单条 `user` 消息并附带 `translation_options: { source_lang, target_lang }`，保留本地取消控制、限流与超时机制。
- **分类同级防重名校验与未读文献置后排序**：后端 `libraryCategories.cjs` 在新建/重命名/移动分类时拒绝同级忽略大小写重名，前端 `TextInputDialog` 支持 `validate` 实时行内报错；`libraryQuery.cjs` 与 `libraryStore.cjs` 按 `lastReadAt` 升降序排序时均保持未读文献（`last_read_at IS NULL`）位于已读文献之后。

## [0.6.16] - 2026-12-17

本版本围绕工程严谨度、机械门禁防回归、纯 Node/Windows 鲁棒性与可复跑桌面实机验收体系完成系统加固，并补齐领域词汇表与关键架构决策记录（ADR）。

### 新增

- **领域单一事实源与不可逆架构决策（`GLOSSARY.md`、`docs/adr/0001`–`0006`）**：
  - 沉淀覆盖文库/PDF 资产、组织与图谱、解析检索定位、笔记摘录锚点与 Vault 同步、Agent 并发护栏及备份恢复的 32 项统一领域词汇；
  - 沉淀 6 份高承重 ADR：SQLite `UPSERT` 禁 `INSERT OR REPLACE`、Tiptap JSON 事实源与锚点保真、`ragEnabled: false` 无损暂停、Electron `runAsNode` Fuse 权衡、受管目录原地原子改名、MCP 默认拒绝并行写与乐观锁。
- **工程摩擦机械门禁与版本同步工具（`scripts/bump-version.cjs`、`scripts/mcp-doctor.cjs`、`tests/`）**：
  - 新增幂等版本同步与校验脚本 `scripts/bump-version.cjs`（`npm run version:check`），并接入 `scripts/mcp-doctor.cjs --ci` 与 `.github/workflows/build.yml`，覆盖全部 11 份版本/活文档同步及 MCP 46 工具读写表（28 只读 / 18 写入）、Resources(4)/Prompts(7) 校验；
  - 新增 `tests/ipcMcpRatchet.test.ts`（197 个 IPC 命令 `allowlist ↔ createBackend() + main.cjs` 双向一致、`GRAPH_INVALIDATING_COMMANDS` / `RAG_INDEX_WRITE_COMMANDS` 存在性、MCP 三表严格对齐）并在 `tests/ipcCommandRegistry.test.ts` 冻结无 Schema 存量上限；
  - 新增 `electron/shared/electronRuntime.cjs`（`getElectronModule()`）统一 8 处 `require('electron')` 守卫，补齐 `updateCommands.cjs` 纯 Node `autoUpdater` 安全回退，并新增 `tests/pureNodeElectronGuard.test.ts`（静态 + 纯 Node/`ELECTRON_RUN_AS_NODE=1` 全量导入守卫）；
  - 新增 `tests/windowsHygieneGuard.test.ts` 拦截裸 `fs.realpathSync(` 与未归一化 CRLF 的源码断言测试。
- **可复跑 Electron 桌面实机验收套件（`docs/verification/verify-paperquay/`、`npm run verify:desktop`）**：
  - 交付 `SKILL.md`、零外部依赖纯 Node 24 CDP 驱动脚本 `scripts/verify-paperquay.mjs` 与 Top 5 核心用户链路 Feature Map（严格隔离 `.tmp-work/verify-<runId>/user-data`，按 PID 树精准清理并保留证据截图与操作日志）。

### 改进

- **全仓 `tests/**/*.mjs` 达成 100% `checkJs` 零诊断清零**：清零剩余 22 个测试文件共 57 处诊断，全部 76/76 纳入 `tsconfig.tests.mjs.json` 并清空 `LEGACY_UNCHECKED_TESTS_MJS` 单向棘轮；同步校准 `docs/typecheck-backlog.md` 与 `docs/DEVELOPMENT.zh-CN.md`（`electron/bin` 138/138、`src/shared` 27/27、`scripts/*.cjs` 7/7、`tests/**/*.mjs` 76/76 全量 100% 覆盖）。
- **Windows 路径与文件锁鲁棒性**：在 `electron/shared/pathUtils.cjs` 收口 `safeRealpathSync`（`.native` 优先）与 `isWithinRealRoot`，替换 `pdfAssetGovernance.cjs`、`mcp/domains/shared.cjs`、`backupImport.cjs` 裸 `fs.realpathSync` 调用，并为 `backupImport.cjs` 旧数据目录删除补齐 Windows `maxRetries`/`retryDelay`。
- **只读 MCP 工具连接收口与活文档校准**：`preview_pdf_filename_normalization` 改为严格使用只读 SQLite 连接（`getLibraryDb()`），避免在空目录或只读预览时打开可写 store；同步修正 `docs/architecture/mcp-agent-flow.md`、`docs/MCP_AGENT_INTEGRATION.md`、`docs/notes-charter.md` 与 `electron/mcp/mcpTools.cjs` 计数/存储口径，并令 `tests/mcpClientLaunch.test.mjs` 复用共享 `createMcpBundleOptions`。

## [0.6.15] - 2026-12-17

本版本围绕外部 Agent 发现率、上下文负载与契约一致性全面优化 **5 个配套 Agent Skills（`skills/paperquay-*`）与测试门禁**，并同步校准 MCP 架构文档中的工具计数。

### 改进

- **补齐顶层 Skill 触发分支并前置关键触发词（`skills/paperquay-*/SKILL.md`）**：
  - `paperquay-research-workflow` 顶层描述补齐 `lineage-graph`（课题组与学术谱系建图）分支；
  - `paperquay-library-manage` 顶层描述补齐 PDF 文件名规范化/批量重命名分支；
  - `paperquay-notes` 顶层描述补齐侧边栏 QA 蒸馏与 `overview`/`log` 刷新分支，消除与只读检索 Skill 的误路由风险；
  - 5 个 Skill 统一将核心领域与动作关键词前置，提升自动触发准确度。
- **消除重复堆砌、两跳路由与三源漂移（`skills/paperquay-knowledge-search/`、`skills/paperquay-research-workflow/`、`skills/paperquay-library-manage/`、`skills/paperquay-notes/`、`skills/paperquay-zotero-sync/`）**：
  - 删除 `paperquay-knowledge-search/SKILL.md` 中三重复写的工具名墙，并将必守证据输出判据（`paperId`、页码/`blockId`、原样保留 `locatorState` 与缺口披露）提回顶层；
  - `paperquay-research-workflow/SKILL.md` 路由表改为直指 `references/*.md` 与 MCP Prompt（消除每次必读 `manifest.yaml` 的两跳开销），补齐 `manifest.yaml` `lineage-graph` 漏列的 `search_papers` / `get_note` 与 `mece-synthesis` 盘点工具，移除对个人外部技能名（`nature-writing` / `nature-figure`）的硬编码，并统一全部 7 份参考包的「步骤 + 完成判据」结构；
  - 精简 `library-manage`、`notes`、`zotero-sync` 及配套参考包中与 `SKILL.md` / `tools/list` 重复的规则与参数缓存。
- **升级 Skills 契约测试棘轮与架构文档对齐（`tests/paperquaySkills.test.ts`、`docs/architecture/mcp-agent-flow.md`）**：
  - `tests/paperquaySkills.test.ts` 改为扫描每个 Skill 目录下全部 `*.md` / `*.yaml`（兼容 `` `tool` ``、`` `tool(...)` `` 与 `manifest.yaml` 列表），不再倒逼顶层 `SKILL.md` 堆砌裸工具名，并新增棘轮断言确保 5 个 Skill 100% 覆盖 `electron/mcp/mcpTools.cjs` 注册的全部 **46 个 MCP 工具**；
  - 校准 `docs/architecture/mcp-agent-flow.md` 流程图中只读/写入工具统计（28 只读 / 18 写入，`paperquay-library-manage` 6 读 + 10 写）。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 含 100% `checkJs` 与 `tsconfig.scripts.json` + `vite@8.4.4`）：通过。
- `npm test`：2,495 项（2,483 通过、0 失败、12 项 opt-in 跳过），含 `tests/skillsContract.test.mjs` 与升级后的 `tests/paperquaySkills.test.ts`。
- `npm run skills:sync`、`npm run skills:check`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run mcp:doctor` 与 `npm audit --omit=dev --audit-level=high`：全部通过（46 工具、4 Resources、7 Prompts、5 Skills 与 `v0.6.15` 活文档一致，0 高危/严重生产漏洞）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（Electron `42.11.18`）：全部明暗视图 0 违规通过。

## [0.6.14] - 2026-12-16

本版本完整上线 **PDF（含翻译版 PDF）文件名规范化与正则清洗全链路（Batch 1–5）**，涵盖统一双模板与安全正则清洗引擎、受管目录原子改名与一键撤销、阅读器对照双栏无缝热同步、多入口桌面交互及 MCP 46 工具扩展。详细设计见 `docs/plans/2026-12-16-pdf-filename-normalization-plan.md`。

### 新增与改进

- **统一命名与安全正则引擎（`electron/shared/pdfNamingEngine.cjs`、`electron/backend/pdfAssetGovernance.cjs`、`electron/backend/translatedPdfAttachments.cjs`、`electron/shared/libraryDomain.cjs`、`electron/backend/libraryCommands.cjs`）**：
  - 支持原版（默认 `{year}_{authorLast}_{title}`）与译版（默认 `{originalStem}_{language}`）独立双模板、15 个占位符、3 套内置预设（`clean-academic` / `legacy-stable-hash` / `citation-key`）及中文译版优先使用中文标题选项；统一作者按 `sortOrder` 排序与中西文姓氏提取，并将规范化后的 `storedName` 同步写入 `attachment.fileName`（消除 UI 显示 `retainpdf-<24hex>.pdf` 临时名）。
  - 内置下载噪声剥离（`1-s2.0-...`、arXiv 编号、`(1)` 副本尾缀及旧版稳定后缀残留）+ 最多 30 条有序自定义正则规则（`pattern`、`flags` 白名单 `g/i/u`、`replacement`、`scope`、`applyTo`），配备嵌套量词静态 ReDoS 拦截、512 字符切片上限与目录/扩展名隔离；结合父目录长度实施 Windows 240 字符完整路径预算裁剪（优先裁标题、严格保留年份/作者/译版语言与冲突 `__<shortId8>` 后缀）。
  - 修复 `isRealManagedFilePath` 默认目录回退，`buildPdfAssetNamePlan` 生成 `planHash` 与完整执行状态（`rename`、`unchanged`、`skipped-external`、`skipped-unauthorized`、`skipped-missing`、`blocked-active-job`、`skipped-shared`），并在保存设置时强制校验配置合法性。
- **原子物理改名、锁隔离与一键撤销（`electron/backend/pdfAssetRenameExecutor.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/libraryAttachments.cjs`、`electron/backend/retainPdfIntegration.cjs`、`electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs`）**：
  - 实施五重前置安全守卫（外链/`keep`、符号链接/Junction 逃逸、目录未授权、RetainPDF 活跃翻译任务、多附件共享物理文件硬性跳过），采用两阶段 `.pq-rename-*.tmp.pdf` 中转安全处理 Windows NTFS 仅大小写变更与链/环状改名依赖。
  - 单条落盘后在同一 SQLite 事务中原子更新 `attachments`、`papers.updated_at`、`pdf_assets` / `pdf_asset_locations` / `pdf_attachment_bindings` 与 `pdf_path_aliases`（DB 异常即时磁盘补偿回滚）；外部程序占用（`EBUSY`/`EPERM`/`EACCES`）单条隔离跳过且不影响其余文件，支持按批次一键撤销（不覆盖被占用旧路径）与崩溃中断批次恢复。
- **阅读器无缝热同步与历史缓存保活（`src/features/reader/readerPdfPathSync.ts`、`src/utils/paperHistory.ts`、`src/features/literature/libraryEvents.ts`、`src/features/reader/hooks/useReaderDocument.ts`、`src/features/reader/ReaderWorkspace.tsx`、`src/features/reader/TranslatedPdfPane.tsx`、`src/features/pdf/hooks/usePdfDocumentLifecycle.ts`、`src/features/pdf/hooks/usePdfScrollRestore.ts`、`src/features/pdf/hooks/usePdfBlockOverlay.tsx`）**：
  - 改名与撤销后经 `pathMap` 重映射 `paperHistory` 分片（`localPdfPath`、`translatedPdfPath`、`lastPdfPath`、`pdfVariants`、`pdfScrollPositions`、`pdfReadingHeatmaps` 与 `paperSummarySourceKey`），并原地热更新已打开的阅读器标签页（含后台隐藏标签与 PDF 对照双栏）。
  - 修复隐藏标签页重载时 `PDF.js` 误发 `pagechanging(1)`、`getSavedScrollPage` 未读取同源 `pageSyncSignal` 及 `pageSyncSignal` 过早短路导致双栏页码回退第 1 页的竞态，确保改名与撤销前后原版/译版双栏稳固停留在原阅读页码。
- **设置页与多入口交互闭环（`src/features/reader/PdfNamingSettingsSection.tsx`、`src/features/literature/dialogs/PdfFilenameNormalizeDialog.tsx`、`src/features/literature/dialogs/PdfAssetAuditDialog.tsx`、`src/features/literature/pdfFilenameNormalizeUi.ts`、`src/features/literature/LiteratureLibraryView.tsx`、`src/features/literature/components/LiteraturePaperDetails.tsx`、`src/features/literature/details/PaperDetailsStatusBar.tsx`）**：
  - 设置中心「文库与 Zotero」上线命名预设、占位符快捷芯片、可折叠自定义正则规则（含去重行内报错与高危正则拦截）、实时三样本试算卡片及元数据/译版语言更新联动策略（`off` / `prompt` / `auto`，默认 `prompt` 非阻塞提示条）。
  - 升级「PDF 存储体检」支持勾选执行规范化、一键撤销上次整理与崩溃恢复横幅；在多选批量工具栏、单篇详情更多菜单与译版胶囊菜单新增「规范化文件名…」预览-勾选-执行弹窗。
- **MCP 46 工具与配套 Skill 同步（`electron/mcp/domains/pdfNaming.cjs`、`electron/mcp/mcpTools.cjs`、`electron/mcp/knowledgeMcpService.cjs`、`skills/paperquay-library-manage/SKILL.md`、`docs/MCP_AGENT_INTEGRATION.md`、`docs/USER_MANUAL.zh-CN.md`）**：
  - 新增只读工具 `preview_pdf_filename_normalization` 与受控写工具 `normalize_pdf_filenames`（支持 `planHash` 绑定、`overrideConfig`、`rollbackOperationId` 与 `allowWhileAppRunning` + `expectedPaperVersions` 乐观锁），MCP 工具总数增至 **46 个（28 只读 / 18 写入）**，同步更新 `paperquay-library-manage` Skill、用户手册与架构文档。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 含 100% `checkJs` 与 `tsconfig.scripts.json` + `vite@8.4.4`）：通过。
- `npm test`：2,495 项（2,483 通过、0 失败、12 项 opt-in 跳过），含 5 组新增单测套件（`pdfNamingEngine`、`pdfAssetRenameExecutor`、`pdfRenameReaderSync`、`pdfFilenameNormalizeUi`、`pdfNamingMcp`）。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run mcp:doctor`、`npm run skills:check` 与 `npm audit --omit=dev --audit-level=high`：全部通过（46 工具、5 Skills 与 `v0.6.14` 活文档一致，0 高危/严重生产漏洞）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（Electron `42.11.18`）：16 个明暗视图全部 0 违规通过。
- Windows 桌面端实机隔离验收（独立 `.tmp-work` `--user-data-dir`，不触碰 `%APPDATA%\PaperQuay`）：全部 6 项核心场景（乱名+3 译版冲突消解、ReDoS 拦截与合法正则实时试算落库、对照双栏第 3/6 页热同步、Windows `EBUSY` 外部文件锁隔离、一键撤销磁盘/DB/阅读器全链路回退、外链 `keep` 只读保护）及新建笔记回归均实机截图核验通过，0 运行时异常。

## [0.6.13] - 2026-12-16

本版本正式发布 **v0.6.10 全面审查 6 批次 / 30 项整改**（`app-v0.6.12` 在 Windows CI 中捕获到 Electron 42 并行懒下载解压竞态与 `1024×768` 窄容器下工具栏全选按钮无障碍未决告警且未创建 Release，遵循发布规范修复后递增至 `0.6.13` 正式发布）。

### 修复

- **后端运行态 `require('electron')` 守卫与 CI 串行预装（`fileCommands.cjs`、`localPdfProtocol.cjs`、`pdfMetadataCommands.cjs`、`backupCommands.cjs`、`updateCommands.cjs`、`retainPdfIntegration.cjs`、`.github/workflows/build.yml`、`.github/workflows/release.yml`）**：在纯 Node / `ELECTRON_RUN_AS_NODE=1` 环境下跳过 `require('electron')`，避免触发 Electron 42 懒下载；CI 在 `npm test` 与打包前显式串行执行 `node node_modules/electron/install.js`，根除并行测试同时解压 `node_modules/electron/dist` 的 `os error 183` 竞态。
- **窄视口工具栏全选按钮无障碍一致性（`src/features/literature/components/LiteratureToolbar.tsx`）**：将 Unicode 符号 `☑`/`◩`/`□` 替换为 `lucide-react` 的 `SquareCheck`/`SquareMinus`/`Square` SVG 图标，消除 `< 480px` 窄容器下的 axe `label-content-name-mismatch` 未决告警（在 `1024×768` 与默认视口 16 个明暗视图均 0 违规通过）。

## [0.6.12] - 2026-12-16

本版本正式发布 v0.6.11 的 **v0.6.10 全面审查 6 批次 / 30 项整改**（`app-v0.6.11` 在 GitHub Actions `verify` 阶段拦截了 2 项仅在 Windows CI 触发的测试问题且未创建正式 Release，遵循发布规范递增至 `0.6.12` 重新发布）。

### 修复

- **Windows 8.3 短路径单测一致性（`tests/zoteroPathPolicySecurity.test.mjs`）**：使用 `realpathSync.native` 对齐 `RUNNER~1` 与长路径比较，与仓库其余安全测试保持一致。
- **MinerU 单元测试零外网 DNS 依赖与确定性同步（`tests/batch3RagAndMineruD2D5.test.ts`、`tests/mineruCommands.test.ts`）**：为 mock `fetchImpl` 的 MinerU 测试注入确定性 `dnsLookup`，并将分卷并发中止测试中的固定延时（`40 ms` / `30 ms`）替换为 Promise 同步屏障，消除 CI 下的真实外网 DNS 竞态。

## [0.6.11] - 2026-12-16

本版本完成 **v0.6.10 全面审查 6 批次 / 30 项整改（5 P0 / 21 P1 / 4 P2）**，系统性加固安全边界、备份恢复、MCP 打包与存储并发、笔记与 Vault 完整性、AI/RAG/KaTeX、前端生命周期与渲染性能、Electron Fuses、依赖漏洞与 CI/Release 供应链。

### 安全与备份

- **Zotero 与 `pathPolicy` 边界加固（`pathPolicy.cjs`、`zoteroCommands.cjs`、`zoteroLocal.cjs`、`fileCommands.cjs`）**：将 `PaperQuay-secrets.key` 纳入受保护文件；Zotero 改为仅授予单文件只读 PDF 权限并校验授权目录，拦截 UNC/ADS、渲染层可写目录伪造 `zotero.sqlite` 及裸绝对路径附件，限制关联文件笔记白名单扩展名与 2 MB 上限。
- **主进程上下文与外部服务防注入/防 SSRF（`qaAgenticLoop.cjs`、`qaRetrievalToolbox.cjs`、`retainPdfIntegration.cjs`、`mineruCommands.cjs`）**：`qaAgenticLoop` 对渲染入参实施白名单过滤并隔离 `trustedContext`；RetainPDF 增加 `jobId` 强校验、哈希文件令牌、唯一 `.part` 与下载/JSON 上限；MinerU 移除 `169.254.0.0/16` 私网放行并对上传/下载跳转实施逐跳校验。
- **备份密钥重加密与一致性回滚（`appSettingsContract.cjs`、`backupImport.cjs`、`backupCommands.cjs`、`main.cjs`、`libraryCommands.cjs`、`secretStorage.cjs`）**：恢复后立即将明文密钥重加密为 `enc:v2:` 并提供读取侧兜底迁移；重启前等待 `shutdownBackend` 与释放单实例锁，`moveDirectory` 仅在 `EXDEV` 使用原子拷贝并配合 `.paperquay-pre-import.json` 完整回滚；`library_delete_paper` 改为先删库后删文件；密钥文件使用 `wx` 互斥创建且损坏时 fail-closed。
- **Electron Fuses 与高危 IPC Schema 棘轮（`package.json`、`afterPack.cjs`、`ipcCommandRegistry.cjs`、`tests/ipcCommandRegistry.test.ts`）**：启用 6 项受控 Electron Fuses（禁用 `NODE_OPTIONS` 与 `--inspect`、启用 Cookie 加密与 ASAR 完整性校验，保持 `runAsNode: true` 兼容安装版 MCP）并在 `afterPack` 异步/同步双兼容强制校验；为全部高危边界 IPC 补齐运行时 Schema 并建立覆盖率棘轮（≥70 条）。

### 修复与可靠性

- **安装版 MCP 零污染与开发态共享 CJS（`bundleMcpConfig.cjs`、`secretStorage.cjs`、`mcpBundleManifest.cjs`、`vite.sharedCjs.ts`）**：MCP bundle 外部化 `electron` 且 `getSafeStorage` 跳过 `ELECTRON_RUN_AS_NODE=1`，消除读取旧 `enc:v1:` 密文时的 `stdout` 污染与子进程拉起；`vite.sharedCjs.ts` 升级为 TypeScript AST 转换顶层 `require()` 并 fail-fast。
- **笔记编辑器、Vault 同步与外部变更桥接（`draftRestore.ts`、`NoteEditor.tsx`、`noteVault.cjs`、`markdownToTiptap.cjs`、`noteStore.cjs`、`useExternalNoteSyncBridge.ts`、`NotesWorkspace.tsx`）**：修复草稿恢复后正文与摘录锚点静默丢失；Vault 缺失 manifest 基线时保护较新 DB 并于 `NOTE_CONFLICT` 转冲突副本；补齐 GFM 表格序列化、`noteAnchorBlock` 往返还原、Stage 1/MCP 结构化锚点守卫、单文件容错、非法 `pageKind` 降级与 Stage 1 `id:` 立即回写；正文变更重建链接与内联标签，新增顶层外部同步桥接并修复列表拖拽 MIME 判断。
- **AI/RAG、块修复、SSE 与 KaTeX（`qaSynthesisMapReduce.cjs`、`useBlockReparseOverrides.ts`、`BlockViewer.tsx`、`pdfBlockCrop.ts`、`sseStreamParser.cjs`、`katexConfig.ts`、`retrieval.cjs`、`indexing.cjs`、`ragMembership.cjs`、`ragStagedRebuild.ts`、`aiCommands.cjs`）**：修复多篇 `/synthesize` Map-Reduce 引文 ID 归一化（`cite:N` → `SN`）、去重提示词与空记录熔断；AI 批量修复解耦 `storageScope`、按 `parsePath` 串行落盘并支持切文取消；SSE 增量/终态去重且思考流仅消费 `.delta`；`katexConfig` 改为线性括号映射消除 ReDoS；RAG 显式空 `documentKeys: []` 严格返回 0 命中，补齐窗关 `destroyed` 中止与移出重建清理。
- **前端生命周期与竞态防护（`useReaderLibraryPreview.ts`、`documentTranslationManager.ts`、`useDocumentTranslation.ts`、`backgroundTasks.ts`、`taskCenter.tsx`、`useReaderDocument.ts`、`useQaStreaming.ts`、`useReaderQaStore.ts`）**：无概览模型切回文库不再误弹设置页；全文翻译托管至模块级管理器，支持在 `TaskCenter` 跨页取消及 `beforeunload` 全部中止；补齐文档打开代次守卫与 `updateExistingTabField` 防止已关流式 QA 标签复活僵尸分片。

### 性能、并发与工程供应链

- **图谱存储迁入 SQLite 与互近邻/Zotero 加速（`graphRelationStore.cjs`、`libraryDatabaseStore.cjs`、`retrieval.cjs`、`qaRetrievalToolbox.cjs`、`zoteroLocal.cjs`、`mcp/domains/*`）**：自定义图谱关系迁入 SQLite `graph_custom_relations`（`LIBRARY_SCHEMA_VERSION = 2` + `BEGIN IMMEDIATE` + 乐观锁）；互近邻新增跨连接缓存、上三角有界计算、桥接矩阵复用、`paper_references` SQL 预筛与桌面侧栏 QA Worker 卸载；Zotero 升级 500 条分批水合、SQL 搜索下推与多集合单快照。
- **阅读器与图谱渲染热路径解耦（`useReaderQaBridgeStore.ts`、`useReaderQa.ts`、`DocumentReaderTab.tsx`、`blockViewerContent.tsx`、`usePdfBlockOverlay.tsx`、`GraphHoverTooltip.tsx`、`GraphSidebar.tsx`、`KnowledgeGraphWorkspace.tsx`）**：通过选择性 QA Bridge Store、memo 化列表项与 rAF 悬停层消除高频打字与 200+ 节点图谱悬停卡顿，并隔离非激活工作区 `Escape` 事件。
- **依赖安全升级与 CI/Release 卫生（`package.json`、`package-lock.json`、`updateCommands.cjs`、`build.cjs`、`.github/workflows/*`、`tsconfig.scripts.json`、`installerSmoke.mjs`、`axeAudit.test.mjs`、`packagingDependencies.cjs`）**：升级 `electron@42.11.18`、`adm-zip@0.6.1`、`@tiptap/*@3.35.2`、`prosemirror-view@1.44.4`、`electron-updater@6.8.12`、`builder-util-runtime@9.7.0`、`vite@8.4.4`、`postcss@8.5.35`、`electron-builder@26.18.1` 并接入 `npm audit --omit=dev --audit-level=high` CI 门禁；修复 `updateCommands` 仅用 `isUpdateAvailable` 判可下载；`build.cjs` 在 CI 下跳过默认 `npmmirror`；`release.yml` 调整为 `verify → create-release → build-electron → publish-release` 并新增版本一致性与防静默覆盖检查；补齐 `tsconfig.scripts.json`、`js-yaml` 登记、动态 `TOOLS.length`、`.tmp-audit/` 默认审计输出及 3 个 Reader Action Hook 单测。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 含 100% `checkJs` 与 `tsconfig.scripts.json` + `vite@8.4.4`）：通过。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具与 `v0.6.11` 文档一致）与 `npm audit --omit=dev --audit-level=high`（0 高危/严重漏洞）：通过。
- `npm test`：2,466 项（2,454 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（Electron `42.11.18`）：16 个明暗视图全部 0 违规通过；Windows `win-unpacked` 打包与隔离目录实测（6 项 Fuse、`NODE_OPTIONS` 阻断、MCP `enc:v1:` 兼容）通过。

## [0.6.10] - 2026-12-15

本版本修复 **问答 Markdown 嵌套列表公式渲染报红（`remark-math` 节点 `data.hChildren` 未同步 + 列表内缩进 `$$...$$` 块级公式降级）**，并全面升级 **侧边栏科研模式易用性与提问引导（零输入一键直跑、动态占位符与示例骨架、检索友好的默认任务句及全宽度发现入口）**。

### 修复

- **全局修复 `remark-math` AST 预处理在 `ReactMarkdown + rehype-katex` 中静默失效（`src/utils/katexConfig.ts`、`src/utils/markdown.ts`）**：
  - 新增并导出 `syncRemarkMathNodeValue`，在 `remarkPreprocessKatex` 与 `remarkFixGluedLatex` 改写 `math` / `inlineMath` 节点的 `value` 时同步更新 `node.data.hChildren` 文本叶子节点（保留块级公式的 `<code class="language-math math-display">` 结构），解决 `mdast-util-to-hast` 优先读取 `data.hChildren` 导致全仓 3 处 `ReactMarkdown` 管线（侧边栏问答/概览/翻译、阅读器结构块、块重析弹窗）中行内 `\tag{...}` 降级、`eqnarray` 转 `aligned`、旧字体、定界符配平及粘连控制序列修复全部失效的根因。
- **修复嵌套列表内缩进 `$$...$$` 公式退化为行内公式报红与打断列表（`src/utils/markdown.ts`）**：
  - `normalizeMarkdownMath` 新增活动列表内容缩进栈与 CommonMark 4 列制表符宽度计算，仅在相对当前活动列表正文缩进 `>= 4` 且非段落续行时才按缩进代码块跳过；
  - 展开独立单行/多行 `$$...$$` 时保留原行前导缩进，使二级嵌套列表（缩进 4–6 空格）中的公式正常按居中块级公式渲染、保留右侧 `\tag{1}` 编号且不拆裂外层 `<ol>/<ul>/<li>`，同时保持顶层空行后 4 空格代码块与列表内围栏代码块不受误伤。

### 新增与改进

- **侧边栏科研模式输入分层与零输入一键直跑（`qaResearchSkills.cjs`、`qaResearchSkills.cjs.d.ts`、`reader.ts`、`useQaStreaming.ts`）**：
  - 为 6 个内置科研模式补全双语 `summary`、`inputPolicy`（`optional` / `required`）、动态 `inputPlaceholder`、检索友好的 `defaultPrompt` 与 2 个 `starterPrompts`；自定义技能校验与 JSON/YAML 导入导出完整支持并向后兼容上述可选字段，不增加普通问答或 L1/L2/L3 系统提示词 Token 负担。
  - `/card`、`/xray`、`/audit`、`/synthesize` 在范围与选定文献就绪时放开空输入直接运行（`Enter` 或点「运行」），提交时自动采用面向论文结构的 `defaultPrompt` 替代原先无学科语义的 `请执行<模式名>。`，改善 Round-0 RAG 初检质量；`/idea`、`/polish` 维持非空素材门控，提供带 `【...】` 填空骨架的示例芯片并自动选中首个占位段便于直接改写。
- **模式状态条、斜杠菜单、空会话与宽栏入口补齐（`QaResearchModeBar.tsx`、`QaComposerBar.tsx`、`assistantSidebarChat.tsx`、`readerPreferencesContent.tsx`）**：
  - 模式状态条展示用途说明、输入类型标签、`selected` 0 篇文献提示、「当前为单轮 · 切至多轮」一键按钮以及空输入框下显示的 2 个快捷示例芯片。
  - `/` 菜单与窄栏 `+` 菜单补齐用途与输入类型徽标，支持按 `summary` 关键词过滤；空会话欢迎页主区上线科研模式卡片网格（旧 5 个快捷模板收拢至次级胶囊行）；宽栏/独立浮窗（`>540px`）新增「科研模式」弹出按钮，严守 `360 / 408 / 540px` 主操作行控件密度不变；设置页自定义科研模式新增可折叠「交互与引导设置（可选）」区。
- **回归测试补强**：
  - 在 `tests/katexConfig.test.ts`、`tests/markdownGluedLatex.test.ts`、`tests/cleaningRegexAudit.test.ts` 补齐真实 `ReactMarkdown + remark-math + rehype-katex` 端到端公式与嵌套列表回归测试，在 `tests/qaResearchSkills.test.ts` 与 `tests/qaComposerBarResearch.test.ts` 补齐直跑门控、示例骨架、单轮切多轮与宽栏入口测试。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v0.6.10` 文档/打包一致）与 `node --test tests/skillsContract.test.mjs`（4/4 通过）：通过。
- `npm test`：2,361 项（2,349 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过（全工作区明暗主题 0 违规）。

## [0.6.9] - 2026-12-14

本版本大幅加速并加固阅读器 **「逐块 AI 视觉重析」全链路（受控并发 + 批量安全落盘 + 模型选择 + 请求级真取消 + WebP 分级同页批切）**，同时修复运行中提示计数漂移与已译文档批量修复漏重译两项现存缺陷。

### 新增与改进

- **受控并发调度引擎（`src/features/blocks/aiRepairBatchRunner.ts`）**：
  - 将原 `for ... await` 单线程串行重析重构为事件驱动的受控并发调度器（默认并发 `3`，支持弹窗内 `1–4` 调节并持久化偏好），按 `pageIndex` / `blockIndex` 升序派发任务提升同页局部性。
  - 遇 HTTP `429` 限流时自动标记限流状态、将并发降至 `1` 并冷却退避后对该块重试一次（再次失败记为单块失败，不死循环）；遇 `401`/`403`/模型不支持视觉/存储未就绪等不可恢复错误触发快速熔断，立即停止派发后续块并中止在途请求，继续严守「视觉错误绝不静默降级为纯文本」契约。
  - 支持增量序列化落盘（默认每完成 `3` 块或每 `1500ms` 以及批次结束/取消时触发），且仅在落盘成功后才计入 `succeeded` / `savedCount`，避免中途停止丢失已完成成果或误报未落盘条目。
- **串行写锁队列与批量原子落盘（`useBlockReparseOverrides.ts`、`blockReparseOverrides.ts`）**：
  - 新增 `saveOverridesBatch` 单次原子批量写盘，并在 `useBlockReparseOverrides` 内引入串行 `writeQueueRef` 写锁链与 `scopeRef` 文档切换守卫，根除并发修改 `editsRef` 时的写覆盖竞态，同时将多块修复产生的全文档 `parse-edits` 写盘与诊断重算合并为少量批次。
- **视觉重析弹窗升级与计数漂移修复（`BlockViewer.tsx`）**：
  - 弹窗内新增**可用视觉模型下拉选择器**（每次打开弹窗自动刷新 `supportsVision === true` 且配置完整的预设，记住上次选择，不再硬绑列表首位模型）、**并发数选择**（`1 / 2 / 3 / 4`）、实时进度统计（进行中 / 已落盘 / 失败 / 429 降速提示）与**仅重试失败块**按钮。
  - 启动时冻结初始目标块快照总数，彻底修复运行期间因增量落盘导致 `residualBlockIds` 缩水而出现的“提示待处理数与进度条总数矛盾”的计数漂移问题。
- **已译文档批后统一重译（`useDocumentTranslation.ts`、`useReaderDocument.ts`、`DocumentReaderTab.tsx`、`ReaderWorkspace.tsx`）**：
  - 新增 `handleRetranslateBlocks` 与 `onBlocksReparseApplied`；批量修复启动前快照批前已有译文的 `blockId` 集合，修复期间不逐块抢占翻译锁，整批结束后将成功修复且原本有译文的块一次性提交批量重译，解决原先第 1 块锁住 `translating` 导致后续修复块静默漏译及争抢接口 RPM 的问题。
- **主进程请求级真取消与可选低思考提速（`aiCommands.cjs`、`ipcAllowlist.cjs`、`ipcCommandRegistry.cjs`、`blockReparse.ts`）**：
  - 新增 `reparse_block_cancel` IPC（按 `${senderId}:${requestId}` 隔离并随窗口销毁自动清理，同步登记白名单与参数 schema 并更新 `electron/preload.bundle.cjs`），点击「停止修复」可立即中止所有在途 HTTP 请求而非等待单次 120s 超时。
  - 新增可选「低思考提速」勾选框（默认关闭以保证所有第三方 OpenAI 兼容网关零 400 回归；开启后透传 `reasoningEffort: 'low'`，适合 Gemini 2.5 / GPT-5 等默认深度思考的视觉模型）；批量调用时传 `maxRetries: 0` 将 429 退避权统一交由并发调度器管理。
- **WebP 切片压缩、块类型分级倍率与同页批切复用（`pdfBlockCrop.ts`）**：
  - 保留 `computeDirectCropCanvasPlan(..., { mode: 'ai' })` 默认 `2.75x` 行为不变；批量视觉修复启用 `WebP (quality 0.90)` 编码（不支持环境自动回退 `JPEG` → `PNG`）及块类型倍率分级（公式/表格/图片/图注维持 `2.75x`，普通正文/标题/列表降为 `2.0x`）。
  - 新增 `getPdfPageBlockCropDataUrls` 同页批切入口，同页多个残缺块共享单次 `pdfDoc.getPage` 解码与统一 `page.cleanup()`，缓存键纳入格式、质量与倍率严格防串缓存。
- **回归测试补强**：
  - 新增 `tests/aiRepairBatchRunner.test.ts`（15 项）与 `tests/useBlockReparseOverridesQueue.test.ts`，扩展 `tests/reparseTranslationSync.test.ts`、`tests/blockReparseVision.test.ts` 与 `tests/pdfBlockCrop.test.ts`（累计 36 项视觉重析与批切专项回归全通过），同步更新 `tests/readerMarkdownComponents.test.ts` 与 `tests/batch3BlockViewerAndPdfjs.test.ts` 的 `pdfBlockCrop` 测试 stub。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v0.6.9` 文档/打包一致）与 `node --test tests/skillsContract.test.mjs`（4/4 通过）：通过。
- `npm test`：2,353 项（2,341 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。

## [0.6.8] - 2026-12-13

本版本根治 **全新打开全局 / 多连通分量知识图谱时仍出现 45° 斜线塌缩、历史 `v2` 缓存投毒、增量重合非零坐标共线，以及切换视角/边类型时的陈旧快照冻结与漏重排问题**。

### 修复与改进

- **多连通分量退化检测盲区与确定性 2D 兜底（`graphLayoutMessages.ts`）**：
  - 新增 `isDegenerateGraphTopologyLayout(positions, edges)`，在全局坐标协方差判定之外，对每个 `>= 4` 节点的连通分量独立执行共线检测；消除孤立节点被 `packDisconnectedComponents` 围排后将全局纵横比拉高（如 `0.027 → 0.8387`）而掩盖主分量 45° 退化的盲区。
  - 新增 `buildDeterministic2DFallbackPositions(nodes, edges, options)` 作为随机重试仍退化时的确定性 2D 螺旋兜底；`resolveGraphUpdateLayoutStrategy` 新增 `previousPositionsDegenerate` 入参，发现内存态布局已退化时强制切回全量重排而非增量松弛。
- **无头布局防共线与排布前退化拦截（`graphLayoutHeadless.ts`）**：
  - `buildHeadlessGraphElements` 升级初始坐标净化：除 `(0, 0)` 外，同步丢弃退化/共线的有限非零输入，并对落入同一坐标桶的重合非零节点施加黄金角偏移（`14 * Math.sqrt(count)`），避免 `fcose`（`randomize: false`）触发 `layout-base` 的 `IGeometry.calcSeparationAmount`（`slope = 1.0`）精确锁死在 `y === x` 斜线。
  - `runHeadlessGraphLayout` 将 `isDegenerateGraphTopologyLayout` 校验提前至 `packDisconnectedComponents` 之前；命中退化时剥离初始坐标并以 `randomize: true` + 全量预算重试一次，仍退化则回落至 `buildDeterministic2DFallbackPositions` 再分块排布；保持显式 `layout: { name: 'preset' }`。
- **位置缓存升级至 `v3` 并自动清除历史 `v2` 投毒（`graphLayout.ts`）**：
  - `GRAPH_POSITIONS_STORAGE_KEY` 升级为 `paperquay-graph-positions-v3`，新增 `LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY` 并在 `cleanupLegacyGraphPositions()` 中一并清理 `v1` 与 `v2` 历史缓存，防止早期版本落盘的多分量 45° 缓存跨版本残留。
  - `readStoredGraphPositions`、`applyStoredPositions`、`persistGraphPositions` 与 `runGraphLayout` 统一改用带边拓扑的 `isDegenerateGraphTopologyLayout`，且 `runGraphLayout` 不再仅限 `incremental: true` 才执行退化重试与兜底。
- **视角/边类型切换陈旧快照守卫与布局触发补齐（`KnowledgeGraphWorkspace.tsx`）**：
  - 引入 `loadRequestKey` 与 `{ requestKey, snapshot }` 绑定守卫，杜绝切换视角（如 `note → reference`、`paper → semantic`、`global ↔ local`）时先用旧快照按新过滤规则跑出伪 0 边网格并提前吞掉重排触发。
  - 将 `activeEdgeTypes`、`facets.minSimilarity`、`debouncedEmbeddingNeighbors` 与 `preferences.embeddingBridge` 纳入 `graphScopeKey`，并将重排触发条件扩展为 `nodesChanged || layoutModeChanged || scopeChanged`，修复切换边类型（如 `共同作者`）或语义阈值后不重排的问题。
  - 传入 `previousPositionsDegenerate` 到布局策略决策，为增量新节点增加占格防碰撞分散，并在 `ResizeObserver` 中排空挂载期 `0×0` 容器积压的 `pendingLayoutRef`。
- **回归测试补强**：
  - 扩充 `tests/graphLayout.test.ts`、`tests/graphLayoutDegenerate.test.ts` 与 `tests/batch5GraphAndLibraryE4E5E7.test.ts`，覆盖多连通分量退化检测、重合非零坐标防 45° 塌缩、`v2 → v3` 缓存清理、陈旧快照守卫与视角/边类型切换重排（50 项图谱专项单测全通过）。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v0.6.8` 文档/打包一致）与 `node --test tests/skillsContract.test.mjs`（4/4 通过）：通过。
- `npm test`：2,329 项（2,317 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。
- 隔离副本桌面实测（215 篇文献文库副本 + 注入历史 `v2` 45° 投毒缓存）：自动清除 `paperquay-graph-positions-v2` 并生成正常 2D `v3` 全局图谱，`paper → institution → note → reference → semantic → paper` 及「共同作者」切换全部正常展开（0 控制台错误、0 未捕获异常）。

## [0.6.7] - 2026-12-13

本版本完成 **文库质量分档与治理、MCP 44 工具批量写与谱系图谱升级、机构视角知识图谱与热刷新、Markdown 表格稳健粘贴及 QA 验真锚点直转笔记**（完整四阶段方案见 `docs/plans/2026-12-13-library-governance-mcp-graph-and-skills-iteration-plan.md`）。

### 新增与改进

- **Phase 1：元数据卫生、分类 RAG 策略与 MCP 批量治理（A5 + A1 + B1–B3 + C1）**：
  - **元数据与笔记关联卫生（A5）**：新增 `normalizePaperYear`（清洗 `YYYY` / `YYYY-MM-DD` / 异常年份）、`titleZh` 中文主标题镜像与 3 处重复展示去重修复；`noteStore.cjs` 统一规范化 `paperId`（兼容 `native-library:` 前缀）并执行启动一次性迁移，修复笔记与文献三路关联统计漂移。
  - **分类默认 RAG 策略与整类批量切换（A1）**：SQLite `categories` 表新增 `default_rag_enabled`（默认 `1`，新建/导入文献与 Zotero 同步未显式指定时自动继承目标分类策略）；新增 `library_set_category_rag_membership` IPC，支持按分类递归后代无损批量暂停/恢复 RAG 成员资格（保留已有索引），并接入分类树右键菜单与详情状态同步。
  - **MCP 检索与批量写入升级（B1–B3）**：新增 `set_papers_rag_enabled`（1–200 篇单事务无损切换，乐观锁冲突整批回滚）与 `batch_update_papers`（1–200 篇原子批量更新，支持大小写不敏感增量 `addTags`/`removeTags`）；`update_paper` 同步新增增量 `addTags`/`removeTags` 与 `tier` 字段；增强 `search_papers`（`limit <= 200`、`itemType`、`tags` + `tagMatchMode: all|any`、`excludeTags`、`tier`/`tiers`、`missingFields`/`missingMode`、`nextOffset` 与稳定 `, p.id ASC` 排序）。
  - **Skill 升级（C1）**：更新 `skills/paperquay-library-manage/`（新增 `references/tiering-and-rag-hygiene.md`），规范文库质量分档、缺项排查与批量 RAG 净度治理作业流程。
- **Phase 2：文献分级 Tier、智能视图、动态 RAG 范围与表格粘贴（A2 + A4）**：
  - **Tier 分档、多标签布尔筛选与智能视图（A2）**：SQLite `papers` 表新增 `tier`（`T1`/`T2`/`T3`/`ref`/`archive`/`null`），文库列表/筛选/详情/批量操作及 BibTeX 导出全面接入；新增多标签 `AND`/`OR` 与排除标签（`NOT`）组合筛选；新增 `saved_views` 表与桌面侧栏「智能视图」管理，并打通阅读器 `SelectedPapersScopePopover` 将智能视图直接选为动态 RAG 问答范围。
  - **Markdown 表格稳健粘贴（A4）**：增强 `src/shared/markdownToTiptap.cjs` 容错多行续行单元格与对齐分隔行；新增桌面端 `src/features/notes/editor/markdownPaste.ts` 粘贴拦截器并接入 `NoteEditor.tsx` 与工具栏，解决直接粘贴学术 Markdown 表格碎裂成纯文本或错列的问题。
- **Phase 3：作者单位/ROR、机构视角知识图谱与 MCP 谱系工具（A3 + B4 + C2）**：
  - **作者单位与 ROR 身份沉淀（A3）**：SQLite 新增 `authors.ror_id` 与 `author_aliases` 表，升级 `mapOpenAlexWork` 与逐作者 `mergeMetadataResults` 保留单位/ORCID/ROR，提供 `library_backfill_author_affiliations` 批量补全；抽出共享模块 `src/shared/authorIdentity.cjs` 统一确定性姓名归一与常见姓氏防误合并守卫。
  - **知识图谱机构视角与外部写热刷新（A3）**：前后端知识图谱新增 `perspective: 'institution'`（`knowledgeGraphCommands.cjs`、`KnowledgeGraphWorkspace.tsx`、`GraphSidebar.tsx`、`GraphInspector.tsx`、`GraphTooltip.tsx`、`GraphToolbar.tsx`、`graphPresentation.ts`、`graphStyles.ts`、`graphLayout*.ts`），支持课题组/机构节点聚合与跨机构合作网络展示；新增 `graph` 外部写标记与 `EXTERNAL_GRAPH_WRITE_EVENT` 热刷新。
  - **MCP 谱系图谱工具与第 7 个内置 Prompt（B4 + C2）**：新增 3 个图谱工具（总计 **44 工具：27 只读 / 17 写入**）：`get_library_graph_summary`（引文枢纽、作者变体、机构统计、社区与孤立节点）、`list_graph_relations`、`manage_graph_relation`（校验 `NODE_NOT_FOUND` 与 `GRAPH_RELATION_CONFLICT` 乐观锁并触发桌面图谱热刷新）；新增第 7 个内置 Prompt `paperquay_lineage_graph`；`skills/paperquay-research-workflow` 新增第 7 条路由 `lineage-graph` 与 `references/lineage-graph-workflow.md`。
- **Phase 4：QA 验真锚点直转笔记与未蒸馏队列（B5 + C3）**：
  - **验真锚点与 QA 会话直转（B5）**：抽出共享模块 `src/shared/noteAnchorBlocks.cjs`，MCP `create_note` 新增 `anchors[]`（最多 50 条；MinerU `blockId` 强制在原文块/RAG 分块中验真，伪造 ID 返回 `INVALID_ANCHOR_BLOCK`；非 MinerU 纯 PDF 支持 `pageNumber`+`excerpt` 降级）与 `fromQaSessionId`/`qaMessageIds`（自动落库 `aiChatId`/`aiChatMessageIds` 并附带 `noteAnchorBlock`）；`list_qa_sessions` 新增 `minMessageCount`、`undistilledOnly` 筛选及 `distilledNoteIds`/`paperHasCardNote` 衍生字段。
  - **Skill 升级（C3）**：更新 `skills/paperquay-notes/`（新增 `references/qa-distill-and-overview-refresh.md`），规范定期蒸馏高价值 QA 会话与刷新综述笔记的端到端流程。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v0.6.7` 文档/打包一致）、本机 `npm run mcp:doctor` 与 `npm run skills:check`：通过。
- `npm test`：2,324 项（2,312 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。

## [0.6.6] - 2026-12-13

本版本将 **「移出知识库」改为无损暂停检索并保留已有 RAG 索引，重新「加入知识库」即刻恢复检索，同时在文献详情页提供带二次确认的手动「清除索引」入口**。

### 新增与改进

- **移出知识库保留 RAG 索引，重新加入即刻恢复**：
  - `electron/backend/ragMembership.cjs` 中 `library_set_rag_membership(..., false)` 仅在 `paperId` 串行锁内将 `papers.rag_enabled` 置为 `0`，不再物理删除 `rag_chunks`、`rag_indexes` 与 `rag_document_vectors`；移除 `electron/backend.cjs` 启动时的 `scheduleExcludedRagIndexReconciliation` 自动清索引任务；保留 `guardRagIndexCommands` 写锁拦截，移出期间仍拒绝后台自动索引或未完成任务写入；删除文献（`library_delete_paper` / `delete_papers`）继续清理对应 RAG 索引。
  - MCP `update_paper({ ragEnabled: false })`（`electron/mcp/domains/papersWrite.cjs`）同步改为只切换 `rag_enabled` 并保留索引，`ragEnabled: true` 立即恢复已有索引的可检索性（更新 `electron/mcp/mcpTools.cjs` 描述与活文档）。
- **新增详情页手动「清除索引」能力**：
  - 新增 `library_clear_paper_rag_index` IPC（同步注册到 `electron/backend.cjs`、`electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs` 与 `electron/backend/graphSnapshotCache.cjs`），在 `paperId` 锁内清理该文献的非笔记 RAG 索引，不改 `rag_enabled`、PDF 附件、MinerU 缓存及独立笔记索引。
  - 详情页「本地知识库」面板（`PaperRagPanel.tsx`）在存在已存索引记录时（含已移出状态）显示「清除索引」按钮，点击后弹出危险确认对话框，确认后清除索引并实时广播刷新状态。
- **单篇 / 批量移出与加入知识库改为直接切换**：
  - 移除 `LiteratureLibraryView.tsx`、`useBatchOperations.ts`、`LiteraturePaperDetails.tsx`、`PaperDetailsStatusBar.tsx` 与 `LiteraturePaperRow.tsx` 中移出知识库的破坏性确认弹窗与危险色调，改为点击即切换并展示保留/恢复状态提示。
- **全链路补齐排除文献过滤防泄漏**：
  - 桌面知识图谱（`electron/backend/knowledgeGraphCommands.cjs`）构建语义相似边时过滤 `paper.ragEnabled !== false` 并做双向兜底，避免已移出文献的保留向量连出 `related_by_embedding` 边。
  - 图谱邻居（`electron/mcp/domains/graph.cjs`）与侧边栏问答工具箱（`electron/backend/qaRetrievalToolbox.cjs`）选择活跃 `embedding_model_key` 时限定在已加入文献集合内，防止被大量已移出旧向量带偏；同步收口 `get_paper_outline` 的 `rag_chunks` 回退（`electron/mcp/domains/mineru.cjs`、`qaRetrievalToolbox.cjs`）与 `getChunkContext` 的 `excludedDocumentKeys` 校验（`electron/backend/rag/retrieval.cjs`）。
  - MCP `get_library_overview`（`getKnowledgeBaseStats`）与 `pickVectorDimension`（`electron/mcp/domains/rag.cjs`）剔除 `rag_enabled = 0` 的文献；`get_paper_brief`（`electron/mcp/domains/papers.cjs`）对已移出文献返回 `indexed: false`、`status: 'excluded'` 及 `preservedIndex` / `preservedStatus` 元数据。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；39 工具与 `v0.6.6` 文档/打包一致）与 `npm run skills:check`：通过。
- `npm test`：2,298 项（2,286 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。

## [0.6.5] - 2026-12-13

本版本完成 **MCP `update_paper` `ragEnabled` 成员管理、笔记标签提取与块头选区加固、知识图谱主题社区 45° 对角退化修复与缓存自愈，以及 v0.6.4 笔记 Vault 同步 `pathPolicy` 升级授权死锁修复**（完整分析与实施方案见 `docs/plans/2026-12-13-mcp-rag-enabled-note-tag-block-header-and-graph-layout-plan.md`）。

### 新增与修复

- **MCP `update_paper` 暴露 `ragEnabled` 并补齐禁用清索引语义（Batch 1）**：
  - 在 `electron/mcp/mcpTools.cjs` Schema 与 `electron/mcp/domains/papersWrite.cjs` 白名单开放布尔字段 `ragEnabled`，并在 `libraryDatabaseStore.cjs` 的 `applyPaperChangeToDb` 事务内显式持久化 `papers.rag_enabled`（保留 `savePaper`/`store.save` 防止旧快照误覆盖 `rag_enabled` 的不变式与 `expectedUpdatedAt` 乐观并发检查）。
  - 置 `ragEnabled: false` 后自动清理 `paperquay-rag.sqlite` 中对应文献的正文 RAG 分块与索引（启用 `deferVectorBackfill: true`），同时保留 PDF 原件、MinerU 缓存及笔记索引；置 `true` 仅重新启用成员资格而不自动向量化；返回摘要新增 `ragEnabled` 字段并同步重建 `packaging/mcp/`。
- **笔记标签提取跳过 `noteAnchorBlock` 与代码节点（Batch 2）**：
  - 在 `electron/backend/noteStore.cjs` 新增基于 Tiptap `contentJson` 的结构化标签提取 `extractTagsFromJsonContent`，整块跳过 `noteAnchorBlock`（含 `attrs` 与嵌套 `content` 子节点）、`noteAnchorLink`、`paperReference`、`codeBlock` 及行内 `code` mark，解除历史快照污染标签（如 `#4`）手动或经 MCP 删除后立即复活的锁死；同步保留 `contentText` 供 FTS/摘要检索，并修复 `textFromJsonContent` 重复拼接 `excerpt` 的冗余。
- **块头工具栏 `user-select: none` 加固与真实组件回归测试（Batch 3）**：
  - 扩展 `src/app/index.css` 中 `[data-pq-selection-ignore="true"], [data-pq-selection-ignore="true"] *` 显式覆盖全部后代；修复 `blockSelectionSerializer.ts` 中 `collectSelectedBlockIds` 擦碰相邻块浮动块头误计 `blockId` 的边界缺陷；统一 `BlockViewer`/`BlockItem` 指针忽略选择器；补齐 `NoteAnchorBlockView`、`NoteDistillPreviewPanel` 与 `RagChunkContextPreview` 元信息头 `select-none` + `data-pq-selection-ignore="true"`，并新增真实 `BlockItem` 渲染端到端清洗回归测试。
- **知识图谱选择主题社区 45° 斜线退化修复与缓存自愈（Batch 4）**：
  - 抽出共享无头构建器 `src/features/graph/graphLayoutHeadless.ts` 供 Worker 与主线程 Fallback 共用，无头 `cytoscape` 显式传入 `layout: { name: 'preset' }` 根除默认 `NullLayout` 将全部初始坐标归零为 `(0, 0)` 进而被 CoSE 锁死在 `y === x` 斜线的数学根因。
  - 引入 `graphScopeKey` 与 `resolveGraphUpdateLayoutStrategy`，将社区/分面/视图模式/视角/节点类型/过滤搜索/低重合切换改为「校验合法缓存 → 否则全量布局 + `fit: true`」，仅同作用域高重合刷新保留增量松弛并修复定时器 cleanup 与容器尺寸守卫。
  - 新增 `isDegenerateGraphLayout` 协方差共线检测：落盘缓存拒绝退化坐标，读取缓存自动清除既有投毒签名且保留其余合法 2D 缓存，增量结果若仍退化则自动回退全量布局。
- **笔记 Vault 同步 `pathPolicy` 升级授权死锁修复（Batch 5）**：
  - `noteVault.cjs` 与 `noteCommands.cjs` 统一抛出 `NOTE_VAULT_UNAUTHORIZED:`、`NOTE_VAULT_DIR_UNSAFE:`、`NOTE_VAULT_DIR_NOT_CONFIGURED:` 稳定错误码并在 `notesText.ts` 补齐中英文文案，不再被吞成笼统「同步笔记 vault 失败」。
  - `pathPolicy.getAuthorizationStatus` 新增可选 `probeFileName`，`buildPathAuthorizationStatus` 将 `notesVaultDir` 纳入授权检查并按 `.paperquay-vault.json` 与 `assertVaultDirAllowed` 严格同口径校验（不走 `.pdf` 附件写例外）。
  - 打通双入口解死锁：笔记页点击同步遇 `NOTE_VAULT_UNAUTHORIZED` / `VAULT_DIR_NOT_FOUND` 自动拉起目录选择框重新授权并续跑同步（保留删除熔断确认），后台自动同步遇未授权暂停同版本无效重试；设置页「通用 → 笔记与 Vault」新增路径展示、「选择/更换目录」、「解绑目录」按钮及 `<PathAuthorizationWarning>` 告警条。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；39 工具与 `v0.6.5` 文档/打包一致）、本机 `npm run mcp:doctor` 与 `npm run skills:check`：通过。
- `npm test`：2,287 项（2,275 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` 与 `uiContrast` / `uiDesignTokens` / `windowMinWidth` / `skillsContract`：通过。

## [0.6.4] - 2026-12-12

本版本完成 **RetainPDF v5.0.7+ 全链路兼容与阶段重试升级、PaperQuay MCP 协议加固与高价值检索补齐（39 工具 / 4 Resources / 6 Prompts）、外部 Agent Skills 自包含路由器体系及侧边栏问答科研技能层**（计划与决策记录见 `docs/plans/2026-12-12-retainpdf-v5-mcp-skills-and-research-qa-evolution-plan.md`）。

### 新增与改进

- **RetainPDF v5.0.7+ 兼容修复与阶段级重试（Batch 1A & 5）**：
  - 新增 `safe:v1:` 密文检测与最终 payload 递归拦截防线，优先经 `GET /api/v1/capabilities` 与白名单 `credential_ref`（`env:RETAIN_*`）无明文复用 RetainPDF 桌面凭证，并在设置页提供 PaperQuay 加密覆盖密钥与一键复用兜底。
  - 修复 `workers=0`/`compile_workers=0` 并发回归，完整映射 `RenderInput` 15+ 白名单、`ocr.options`（剔除服务端保留键并保留 `false`）、`translation.options`（含 `agent_structure`/`toc_context`）、`none/full -> off/all` 归一化与 300s 遗留超时拆分。
  - 区分 `GET /health` `degraded` 状态与 42000 简易口，修复创建期取消竞态与 5 次指数退避轮询；新增 `stage-actions`、`retry-stage`（仅重试翻译 / 原地重渲染 / 彻底重跑 / `allow_partial_export`）、`Idempotency-Key`、`409 derived_job_active` 后台接管与双栏对照 PDF 下载。
- **MCP 协议加固、Resources/Prompts 与只读检索补齐（Batch 2 & 3）**：
  - 支持 `2025-06-18`、`2025-03-26`、`2024-11-05` 协议协商与会话级 `structuredContent`；全工具调用前严格参数校验（`INVALID_ARGUMENTS` 附拼写建议）与结构化错误信封（含 `retryable`/`recoveryHint`）。
  - 保持既有 35 工具 100% 向后兼容，新增 4 个只读工具（总计 **39 工具：25 只读 / 14 写入**）：`list_paper_figures_and_tables`、`get_papers_brief`、`list_qa_sessions`、`get_qa_session`；增强 `search_knowledge_base(paperIds)`、`read_paper_content(blockId/chunkId, around, maxChars)` 与共享 `locatorState`。
  - 新增 4 个 MCP Resources（`library/overview`、打包离线可用的 `notes/charter`、`paper/{paperId}/brief`、`paper/{paperId}/outline`）及 6 个原生 MCP Prompts（`paperquay_xray_paper`、`paperquay_build_paper_card`、`paperquay_mece_synthesis`、`paperquay_forensic_audit`、`paperquay_idea_stress_test`、`paperquay_prepare_evidence_packet`）。
- **外部 Agent Skills 渐进披露与契约门禁（Batch 3）**：
  - 保持 5 个 `paperquay-*` 技能名称稳定并移除裸 `docs/...` 相对路径；`paperquay-research-workflow` 升级为路由器 + `manifest.yaml` + 6 份原创 `references/*.md`（含标准 `Evidence Packet` 交接契约与 `THIRD_PARTY_NOTICES.md`）；新增 `tests/skillsContract.test.mjs` 契约门禁并同步本机双目标目录零漂移。
- **侧边栏问答科研技能层、定位审计、保溯源 Map-Reduce 与自定义技能（Batch 4 & 5）**：
  - 新增 `src/shared/qaResearchSkills.cjs` 与首批 6 个洁净室内置模式（`/xray` `/card` `/audit` `/synthesize` `/idea` `/polish`，单模式 `<= 450` tokens，默认问答 **0 额外 Token**）、L1 > L2 > L3 不可覆盖提示词链与真实 Token 预算联合核算。
  - 新增程序化 `locatorState` 与 `< 5ms` 确定性审计器 `readerQaEvidenceAudit.ts`（悬空引用、笔记冒充原文、未锚定数值、单轮降级与定位/语义分离标注）、窄栏友好无侵入入口（`/` 分区、`+` 溢出菜单、默认隐藏可换行状态条）、SQLite/MCP 双向兼容持久化与按模式映射的笔记 `pageKind`。
  - 落地多篇 `/synthesize` 保溯源 Map-Reduce（跨篇非法 `[Sn]` 过滤、捏造告警、遗漏回填与 `AbortSignal` 取消）及用户自定义声明式科研技能（450 token / 脚本 / 路径 / 命令冲突防线、JSON/YAML 导入导出与设置页管理）。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig + Vite 构建）：通过。
- `npm run mcp:bundle`、`npm run mcp:doctor -- --ci`（8 pass / 0 warn / 0 fail）与 `node scripts/sync-skills.cjs --check --all`（5/5 同步）：通过。
- `npm test`：2,265 项（2,253 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` 与 24 场景窄栏 Electron 布局校验：通过。

## [0.6.3] - 2026-12-11

本版本完成 **6 批次 / 44 项全链路综合缺陷修复、性能优化、架构拆解与工程门禁清零**（详细记录与 Windows 打包版实机验收报告见 `docs/changes/2026-12-11-comprehensive-remediation-and-acceptance.md`）。

### 修复与安全加固

- **安全边界与主进程韧性（A1–A7）**：`pathPolicy` 移除通用 `dataDir` 写根并封堵 `restore-summary.json` 删目录链路；Notes Vault 接入 `pathPolicy`、防 `.paperquay-vault.json` 路径穿越、修 `2^N` 冲突风暴并加互斥锁；修复 `zoteroCommands` 漏 `await`、`readZipWithAdm` 真实解压字节校验与远程下载 SSRF 防护、RetainPDF `spawn` `error` 监听与并发锁、`localPdfProtocol` 416/`URIError` 与 `HtmlAnswerFrame` 净化清理。
- **自适应多轮 QA、选区护栏与 Map-Reduce（B1–B6）**：修复自适应 QA `selected` 范围失效、`draft_text_to_step` 缓冲串台、收尾轮越界与双协议 `tool_calls` 合并；为 500k 选区建立 Embedding / QA / 翻译 / 预览 / `localStorage` 独立护栏；Map-Reduce 补取消 IPC 并消除僵尸请求与双击重存；落地自适应 QA Batch 4 只读工具（`read_paper_figure` 含视觉附件与 `supportsVision` 透传、`search_notes_and_annotations` 独立 `[N*]`/`[ANN*]` 标注、`get_paper_graph_neighbors`）；修复 `qaSessionStore` 边界缺陷并在桌面与 MCP 删文事务内原子级联清理 QA 会话。
- **Desktop ↔ MCP 一致性与工具链（C1–C10）**：共享 `paperIdentity.cjs` 与 `mineruBlockAdapter.cjs` 打通 `native-library:` 前缀、MinerU v1/v2/`middle.json` 与 `parse-edits` 哈希键；MCP 进程优雅退出并禁用误删桌面活跃 RAG staging；消除伪只读写盘并落实 `PAPERQUAY_MCP_EMBEDDING=off`；对齐多译版 `language`/`attachmentId`/`deletedFile`、图谱/参考文献归一化与 JSON-RPC 2.0/Schema 校验；修复 `sync-mcp-config --env-free`、`mcp-doctor` 存在性校验、`citationFormat`/`bibtex.ts` 显式键碰撞、`search_notes(auto)`、`yearTo` 与 `sync-skills` 递归哈希。
- **阅读器、RAG 与后端存储性能（D1–D7）**：缓存 `BlockViewer` `renderableBlocks` 恢复 `memo` 并修拖拽选区卡死；修复 Local RAG 中止误写 60s 冷却、`ragWorker` 串行队列与 `ragSearch` 排除短路；修复 MathML `<msup>`/`<msub>` 损坏公式、PDF.js 计数条刷新、`page.cleanup()`/Canvas 释放与旋转几何、云端解析 `documentOpenGenerationRef` 守卫与 MinerU 重解析回滚备份；统一 SQLite `busy_timeout: 5000`、事务内 `compactVectorTable` 与保留快照 `user_version`；消除轻量命令全库 `store.load()`、异步化 Node 探测、外网超时/Crossref 并发上限与批量删共享 PDF 清理。
- **四工作区 UX、对比度与无障碍（E1–E8）**：修复 `appSettingsCache` 密钥保存缓存回退并收敛单设置窗口；修复 `noteStore.updateNote` 冻结 `wordCount` 与 `notes_fts` 失同步、笔记工具栏/中文斜杠/删笔记确认、图谱 `pending`/`excluded` 筛选与保存锁死、文库状态栏与排除确认；浅色语义字色全量升至 WCAG AA `>= 4.5:1`（含修复阅读器快捷模板标签对比度）并清零 `bg-white/*` 逃逸；补齐双语/ARIA、全局 IME 守卫与 `Dialog` 焦点陷阱。

### 架构、门禁与发布卫生（F1–F6）

- **God Modules 拆分与工具收敛**：拆解 `knowledgeMcpService.cjs`（11 模块）、`assistantSidebarChat.tsx`（9 模块）、`useReaderQa.ts`（5 模块）、`utils.cjs`（5 模块），全部单文件 `<= 800` 行；收敛 6 组重复工具为单一真源。
- **类型与 Lint 门禁清零**：`electron/` + `bin/`（123/123）与 `src/shared/`（19/19）达成 100% `checkJs` 覆盖并由单向棘轮锁定；184 条 `react-hooks/exhaustive-deps` 告警全部修复清零，`npm run lint` 收紧为 `--max-warnings 0`。
- **打包瘦身与显式索引刷新入口**：移除零调用死依赖 `sql.js`/`sql-wasm.wasm` 与 4 个死 `src/services/*` 模块，`afterPack.cjs` 在 `app.asar` 缺失或损坏时硬失败；保持 `MINERU_RAG_EXTRACTOR_VERSION = 'mineru-chunks-v6'`，在设置页与文库批量栏提供纯本地比对 + 二次确认的「检查受解析更新影响的索引」入口；补齐 CI `mcp:doctor --ci` 与无头 `axe` 门禁。

### 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `electron+bin` / `src/shared` `checkJs` + Vite 构建）：通过。
- `npm test`：2,176 项（2,164 通过、0 失败、12 项 opt-in 跳过）。
- `npm run mcp:doctor`（14 pass / 0 warn / 0 fail）、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail）、`npm run skills:check`（5/5 同步）与 `git diff --check`：全部通过。
- 隔离 `--user-data-dir` Windows 打包版实机验收与 `PAPERQUAY_AXE=1` 双主题扫描：全部通过（0 `axe` violations、0 渲染异常）。

## [0.6.2] - 2026-12-10

本版本彻底解除**阅读器选块、跨屏划选复制与摘录提炼笔记的内容长度截断限制**（Batch 1–4），将「全量无损采集/复制/存原文」与「模型单次上下文预算」解耦，并支持超长选区自动分段归约提炼（Map-Reduce，`note-distill-prompt-v4`）。

### 新增与改进

- **解除选块与划选硬截断（Batch 1）**：
  - `src/features/blocks/blockSourceExtractor.ts` 取消默认 15 块 / 12,000 字符硬上限（默认不限块数，改用 `500,000` 字符防 OOM 上限并输出 `totalChars`），修复首块超限时整批变空导致按钮全灰的边界缺陷；`MultiBlockSelectionBar.tsx` 展示块数、页码与字数规模，并取消硬截断阻断提示。
  - `documentReaderShared.ts` / `useReaderDocument.ts` 移除 PDF 划词 2,000 字符、纯 PDF 点击单块 4,000 字符及正文划选 12,000 字符静默截断；`useReaderAnnotations.ts` 与 `readerSelectionQuickActions.tsx` 将自动划词翻译保护独立为 `AUTO_TRANSLATE_SELECTION_MAX_CHARS = 3,000`（超长仅跳过自动翻译并展示完整字数徽标与手动翻译引导）。
- **跨屏划选虚拟窗口包络与快捷选块（Batch 2）**：
  - `src/features/blocks/blockViewerWindow.ts` 与 `BlockViewer.tsx` 实现 `expandVirtualWindowForSelection`（`DEFAULT_MAX_PINNED_SELECTION_SPAN = 120`，精确守恒上下 padding），在拖选及选区存活期间固定锚点块防止 DOM 卸载导致跨屏划选 / `Ctrl+C` 丢前段；右键菜单新增「选中本节全部块」与「选中当前页全部块」。
  - `src/features/pdf/pdfPageDomUtils.ts` 检测 PDF 跨页划选未渲染 `.textLayer` 缺口并在划词浮层提示右侧多选块。
- **后端提炼去冗余、动态上下文预算与自动 Map-Reduce（Batch 3）**：
  - 新增 `electron/backend/prompts/tokenBudget.cjs`（复用于 `summaryPrompt.cjs`）与 `noteDistillChunking.cjs`（按块/段落/句子边界切分，保护 `$$...$$`、`$...$` 与 GFM 表格行不劈断），两者纳入 `tsconfig.checkjs.json`。
  - `src/shared/promptVersions.cjs` 与 `noteDistillPrompt.cjs` 升级至 `note-distill-prompt-v4`（`notePolishText` 提至 500k 防御线，补充长文首尾全覆盖规则及 Map/Reduce 提示词）；`aiCommands.cjs` 消除多块请求重复发送 `excerpt`（省约 50% 输入 Token），超预算自动执行 2 并发 Map-Reduce 并剥离 `<think>` 块，精准映射 Chat/Responses 输出截断为 `NOTE_DISTILL_OUTPUT_TRUNCATED`。
- **多块锚点持久化与长原文稳态化（Batch 4）**：
  - `electron/backend/noteStore.cjs` 的 `normalizeAnchors()` 完整保留去重 `blockIds` 与 `pageEndIndex`（SQLite 与 Vault Markdown 30,000 字符含公式往返无损）。
  - `NoteDistillPreviewPanel.tsx` / `noteDistillPreview.ts` 新增源文本规模徽标、>10 块单块限高滚动与「已自动分 K 段整合」徽章；`src/features/notes/editor/extensions.tsx` 为 `NoteAnchorBlockView` 补齐展开按钮块数/字数提示与展开态 `max-h-[480px] overflow-y-auto`。

### 验证

- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 `checkJs` + `vite build`）：通过。
- `npm run lint`：0 错误、184 条警告（阈值 206）。
- `npm test`：2,035 项回归（新增及改动测试 48/48 + 35/35 + 19/19 全部通过；`noteVaultPerf.test.ts` 单跑 2/2 通过，最大停顿 4.48ms < 16ms）。
- `git diff --check`：通过。

## [0.6.1] - 2026-12-10

本版本完成**阅读器跨块划词净化、公式高保真复制与多选块提炼（`note-distill-prompt-v3`）**以及**侧边栏问答自适应多轮检索（Adaptive Multi-Round Retrieval）**两项核心能力升级。

### 新增与改进

- **阅读器划词净化、公式高保真复制与跨块溯源（Plan 2 / Batch 1）**：
  - 为全部 10 类非正文控件（悬浮操作栏、元信息徽章、公式复制按钮、解析降级条、表格视图切换栏、双语译文标题、残余 `U+FFFD` 警告条、图片放大占位、切片顶栏、工具栏/页脚）统一标注 `data-pq-selection-ignore="true"` 与 `select-none`，划词边界容器收窄至正文 `<article data-block-viewer-content>`。
  - 新增 `src/features/blocks/blockSelectionSerializer.ts` 与 `normalizeStructuredSelectionText()`，跨块提取时自动剔除控件文字、扩展截断的 `.katex` / `.katex-display` 边界、从 `data-pq-latex` / `annotation[encoding="application/x-tex"]` 还原标准 `$...$` / `$$...$$`、将表格还原为 GFM Markdown 并保留有序 `blockIds[]` 与 `pageRange`；绑定 `onCopy` 拦截器支持原生 `Ctrl+C` 高保真复制。
- **块级多选与块真源提炼工作流（Plan 2 / Batch 2）**：
  - 新增 `blockSourceExtractor.ts` 与 `MultiBlockSelectionBar.tsx`，在 `BlockViewer` 支持工具栏多选开关、`Ctrl/Cmd+单击`、`Shift+连选`、`Esc` 退出及右键菜单入口，底部悬浮动作条一键提炼/追加摘录卡、合并加笔记、加入问答与复制 Markdown，并保留不可篡改的聚合 `noteAnchorBlock`（支持跨页溯源与长原文折叠）。
- **提炼 Prompt v3 与 `NoteDistillPreviewPanel` 重构（Plan 2 / Batch 3–4）**：
  - `src/shared/promptVersions.cjs` 升级 `noteDistill` 至 `note-distill-prompt-v3`，扩展 `jsonHelpers.cjs` 覆盖 `\t` / `\r` 误吞 LaTeX 命令修复；`NoteDistillPreviewPanel.tsx` 支持打开后自动生成（D5）、5 档 `distillMode` 芯片（`auto` / `concise` / `equation` / `method` / `result`）、可选 `userFocus` 输入、多块取消勾选与单块视觉重识别、“编辑源码 / KaTeX 渲染预览”双视图、可勾选 `suggestedTags` 合并（D6），并移除冗余“直接保存”按钮。
- **侧边栏问答自适应多轮检索（Plan 1 / Batch 0–3）**：
  - 加固 `electron/backend/utils.cjs` 双协议 `tool_calls`（`reasoning_content` / Responses `reasoning` 延续、分片函数名拼接、`shouldDowngradeToolCalling` 400 自动降级单轮）。
  - 新增 `qaEvidenceRegistry.cjs`（单调递增 `[Sn]` 编号与 16,000 tokens 证据上限）、`qaRetrievalToolbox.cjs`（6 个严格只读工具与范围白名单权限校验）与 `qaAgenticLoop.cjs`（`maxRounds = 4`、总调用 `≤ 10`、连续零新增早停、`qa-prompt-v3` 与 `AbortSignal` 全链路穿透）。
  - 前端 `useReaderQa` / `useReaderQaStore` / `assistantSidebarChat.tsx` 接入增量 SSE 事件（`round_start`、`tool_step`、`citations_snapshot`、`draft_text_to_step`、`done`）、可折叠 `RetrievalTraceBlock`、单轮/多轮一键切换、超 12 条引用折叠（`+N 条已检索`），并在 `appSettingsContract.cjs` 与偏好设置新增默认检索模式、最大轮数与模型 `supportsTools` 选项。

### 验证

- `npm run check`（`preload:bundle` + 6 套 tsconfig 含 `checkJs` + `vite build` + `npm test`）：2,005 项，1,995 通过、10 跳过、0 失败。
- `npm run lint`：0 错误、184 条警告（阈值 206）。
- `git diff --check`：通过。

## [0.6.0] - 2026-12-08

本版本为**识别质量提升、本地 `PDF.js` 无损恢复 `U+FFFD` 与规则清洗/正则化二期治理里程碑（Batch 1–4）**。在 209 篇真实 MinerU 缓存（24,597 页 / 310,669 块 / 126,989 条公式）只读重放中，零云端额度恢复 `93.8%` 代表文献缺失数学字母（目标原文献 `30/30` 全部还原），补齐行内公式边界空格与图/表注 `$...$` 定界符，将 KaTeX 严格模式失败降至 `37` 次 / `31` 条唯一（`0` 自伤），清零目标 PUA、UCS-2 截断假韩文、非常规空白/非字符与闭合词表 `ff` 掉字，并补齐前置多页健康探针、质量摘要持久化、残余 `U+FFFD` 诊断闭环、ZIP 解包瘦身与冗余缓存手动清理。

详细记录见 `docs/changes/2026-12-08-batch4-pdfjs-cache-and-typography-cleanup.md`。

### 新增与改进

- **本地 `PDF.js` 无损恢复 `U+FFFD`（Batch 2 / R1）**：
  - 新增零 `require()` 共享核心 `src/shared/pdfjsBlockRepairCore.cjs` 与渲染层驱动 `src/features/reader/pdfjsBlockRepair.ts`，支持完整 `U+1D400–U+1D7FF`、`U+210E` 与组合重音行内 LaTeX 映射（按 D1 转 `$c$` / `$\beta$` / `$R$` / `$\bar{x}$`，保留 `<sub>`/`<sup>`/`$...$` 防双包与 `\delta r` 命令间距）。
  - 实现 UTF-16 码元对齐 `normalizeWithRawRanges`（兼容代理对与 `ff`/连字/HTML 标签）、跨 span 块级锚点、L1–L4 四级恢复（双侧唯一锚点、单侧强锚点+码点类守卫、组合重音协同、无连字符断词 `in tentionally → intentionally` 与同块 `ff` 掉字回填）、表格 HTML 文本节点安全修补与放宽 bbox 重试。
  - 按 D2 原子读写独立派生 sidecar `<cacheDir>/pdfjs_repair_patch.json`（原始 `content_list_v2.json` 只读不变；外部绝对 `pdfPath` 经 `pathPolicy` 校验计算指纹），阅读器后台异步刷新且不重置滚动条、支持 `AbortController` 切文取消与 `fallbackOriginPdfPath` 回退；`parseEdits.ts` 通过 `WeakMap` 始终对原始未修补块计算指纹，保持既有 `parse-edits` 不失效且优先级最高。
- **行内公式空格、图注定界符与 KaTeX 残余修复（Batch 1 / C1–C3）**：
  - `src/services/mineru.ts` 引入单遍 O(n) `renderInlineMarkdownPart`，按 D4 补齐行内公式与正文边界空格（`20,602 → 0`，保留 CJK 紧排与标点/`'s`/`-axis`/上标脚注 `$^{a}$`/货币 `$5`）。
  - 新增 `extractTypedInlineMarkdown`、`extractPlainCaptionFromMineruBlock` 与货币/转义安全的 `stripMathDelimitersForPlainText`，恢复图/表/代码/算法题注与脚注的 `$...$`（`0 / 3,254` 缺失），同时保持图片 `alt`/`title` 为去 `$` 纯文本。
  - `src/utils/katexConfig.ts` 与 `src/utils/markdown.ts` 修复尾随奇数 `\` / `\ ` 误裁、`\text|\textit|\textbf{...}` 内嵌裸数学紧致包裹（含前导变量与小数原子 `1.5`，不吞并尾部英文句子）、`(?<!\\)&` 全量转义、缺失宏（`\cosine` / `\Breve` / `\astrosun` / `\itOmega` / `\dprime` / `\sp`）、嵌套花括号双上下标、连续撇号、尾随悬空 `_`/`^` 与 `(\2.50/\text{gal})` 货币数字；快路径跳过合法公式重复校验（全库预处理 `12,882 ms → 1,369 ms`，严格失败 `37` 次 / `31` 条唯一，`0` 自伤）。
- **字体编码、空白与连字掉字归一（Batch 2 & 4 / C4–C7）**：
  - `src/shared/typographyNormalize.cjs` 完成上下文感知 Symbol / Wingdings / Adobe PUA 映射（行首项目符号 `•` 与流程箭头 `→` 优先分流，`U+F020–U+F0FF` 按官方 `SYMBOL.TXT` 对齐，`U+F8EB–U+F8FE` 按 Unicode 3.2 非连续映射，`2,513 → 0`；保留 `U+E000–U+EFFF` 防撞内部占位符）。
  - 新增 UCS-2 16 位截断数学字母恢复 `restoreTruncatedMathAlphanumerics`（`130 → 0`，真韩文 `3/3` 保留）、非常规空白与非字符归一（`NBSP` `6,355` + 特殊空格 `134` + 非字符 `4` 全部归零，幂等违例 `0`）。
  - 新增经 209 篇语料审计的零歧义闭合 `ff` 掉字词表 `repairClosedLigatureFDrop`（`8,115 → 0`，48 篇；跳过代码/数学/URL/DOI/Email 与 `$数字/单位` 货币，剔除 `bufet`/`trafic`/`oficial`/`afixed` 潜在冲突项并同步 `ragQueryUtils.cjs`）及受控行内 `word- word` 复合词空格收敛（`14 / 737` 收敛，保护 `Luft- und` / `X- and Y-` / `optimiza- cited` / `example- battery`）。
- **源头健康探针、质量摘要与残余 `U+FFFD` 交互闭环（Batch 3 / R2–R5 / P4）**：
  - 新增 `src/features/reader/pdfHealthProbe.ts`（最多抽样 5 页），按 D3 接入 `mineruOcrFallback.ts`（仅扫描件/坏 CMap 首次直切 `is_ocr: true`，正常 PDF 不浪费双倍云端额度）；补齐文献库单篇/批量 `detectHealthProbe` 与阅读器 `onRetry`。
  - 新增 `src/features/reader/parseQuality.ts`（`assessMineruParseQuality`），扩展 `MineruCacheManifest` 可选向后兼容字段，并在 `electron/backend/utils.cjs` 仅读 `layout.json` 尾部 512 字节提取 `_backend` / `_ocr_enable` / `_version_name`。
  - 阅读器新增可按文档关闭的残余 `U+FFFD` 诊断提示条（「下一处」循环跳转、受控 `Dialog` 逐块 AI 视觉重析与中途取消、「强制 OCR 重新识别」）、单块警示微标与 `MineruReparseDialog` 推荐强制 OCR 提示；`blockReparsePrompt.cjs` 强化缺字/连字/断词修复条款并升至 `block-reparse-v3`。
- **缓存卫生与跨端 sidecar 一致性（Batch 4 / P1–P3）**：
  - `readZipWithAdm` 跳过 `.pdf`/图片等二进制 UTF-8 解码，识别 `layoutJsonPath` 并在主 JSON 缺失/损坏时次级回退，按 D6 支持外部原 PDF 已可读时跳过重复写入 `*_origin.pdf`。
  - `prepareMineruCacheForReparse` 备份旧 `layout.json`、`pdfjs_repair_patch.json` 与历史 UUID 产物（成功清理、失败保留回退）；新增 `prune_mineru_cache_orphans` 与设置页「扫描并清理冗余缓存」（先 `dryRun` 预览、后确认，仅清理同目录较旧重复 UUID 副本，本机 209 篇样本可释放 `374,718,042 bytes` / `357.4 MiB`）。
  - 新增 `src/features/reader/pdfjsRepairPatch.ts`，预览、摘要/翻译、RAG 索引与 MCP（`knowledgeMcpService.cjs` 大纲与图块定位）统一叠合 `sourceSignature` 匹配的 sidecar；全仓 `src/shared/*.cjs` 清零 `require()` 调用（含 `ragIndexStatus.cjs` 与 `rendererStorageRestore.cjs` 调用侧注入）。

### 升级提示

- **RAG 索引版本保持 `mineru-chunks-v6`**：为避免静默触发既有 `ready` 索引的后台分阶段重建与远程 Embedding 重算，本版本暂不递增 `MINERU_RAG_EXTRACTOR_VERSION`。
- **翻译缓存指纹预期变化**：行内公式补空格、题注/脚注保留 `$...$`、`U+FFFD` 恢复、PUA/UCS-2 还原及 `ff` 掉字修复会改变对应受损块的源文本指纹，属修正性重译预期。

### 验证

- `npm run lint`：0 错误、187 条警告（阈值 206）。
- `npm run build`（preload + 6 套 tsconfig 含 `checkJs` + Vite 构建）：通过。
- 全量串行测试 `node --test --test-concurrency=1 "tests/*.test.ts" "tests/*.test.mjs"`：1,867 项，1,857 通过、10 跳过、0 失败（默认并发下偶发命中 `tests/noteVaultPerf.test.ts` `< 16 ms` 停顿阈值，隔离复跑 2/2 通过，`maxEventLoopDelay ≈ 4.0–4.1 ms`）。
- `npm run mcp:bundle` / `npm run mcp:doctor`：通过（8 pass / 5 warn / 0 fail，`v0.6.0` / 35 tools / 活文档版本头一致）。
- 209 篇真实 `.mineru-cache` 只读重放：通过（写入/删除 `0` 字节）。
- **验收边界**：尚未在打包后的 Windows 安装版窗口对代表文献（含 `U+FFFD` 恢复、PUA/UCS-2、残余坏 CMap 提示条、中文混排图注公式及设置页冗余缓存清理）执行手工目视抽检。

## [0.5.7] - 2026-12-07

本版本对**文库文献卡片**实施减噪与信息层级重构，将分散的浮卡收敛为统一的堆叠列表（Stacked List），按 `badge-chip-pill` 语义明确区分只读状态胶囊、可交互 RAG 碎片、分类标签与溢出计数，并同步修复右侧详情状态栏 `StatusChip` 浅色对比度与文献行 `nested-interactive` 无障碍缺陷（浅色、浅色多选、深色三组实机 `axe` 均清零）。

### 修复与改进

- **文库堆叠列表与容器查询（`LiteraturePaperList.tsx`、`src/app/index.css`）**：将逐行带阴影与 `mb-2` 间距的 `.pq-card` 浮卡收敛为单一 `pq-paper-list-stack` 边框容器与 `1px` 细分隔线（`role="list"` 直接子元素保持仅 `listitem` / `presentation`）；虚拟行高估算收敛为 `ROW_GAP = 0`、`DEFAULT_ROW_HEIGHT = 92`、`COMPACT_ROW_HEIGHT = 56`（`contain-intrinsic-size: auto 92px`）；按 `@container paperlist` 重配 `<480px` / `≥480px` / `≥560px` / `≥720px` 级联列宽，窄屏在作者行内联显示年份；不折行规则扩展至 `.pq-card-badges > button`；行内缩焦点环使用 `outline-offset: -2px` 避免被 `overflow-hidden` 裁切。
- **文献行三层信息层级与 `badge-chip-pill` 减噪（`LiteraturePaperRow.tsx`）**：
  - 第 1 层为主标题（唯一视觉锚点，配 `role="img"` 收藏星标）与双语副标题；第 2 层补入 `paper.publication` 合并为 `作者 · 出版物`；第 3 层合并状态与分类标签为单行，无内容时整行折叠；右侧将年份与导入日期合并为单一右对齐 `tabular-nums` 堆叠列，选中行使用左侧 `3px` `--pq-accent` 指示条。
  - 移除默认负态噪音胶囊（`MinerU 未解析` 橙色警示、`概览未生成` 灰框）与每行底部的原始磁盘 PDF 路径；正态 `已解析` / `概览` 与 `检测中` 改用全圆角细框 **Pill** + 6px 语义色点（配 `--pq-text-muted` 满足 WCAG AA+）；缺 PDF 附件提升为 `--pq-error-bg` 异常 **Pill**（`缺少 PDF`）。
  - RAG 状态改为 `rounded-[6px]` + `ChevronDown` 的可交互 **Chip**（补 `aria-expanded`、双语 `aria-label` 与 Label-in-Name 顺序，拦截 `Enter` / `Space` / 双击冒泡）；`paper.tags` 改为平涂中性微圆角 **Tag**（`rounded`，消除与 `概览` 同用 `--pq-info` 青色的冲突），最多 3 个 + 等宽 `+N` 溢出 **Badge**（`title` 列出折叠标签）。
  - 自动排序下隐藏无效 `GripVertical` 拖拽手柄释放标题宽度，仅在多选或手动排序时保留左侧 `24px` 槽位；紧凑密度收敛为严格 2 行，标题行右侧用无框 `色点 + 短词`（`已解析` / `RAG` / `概览`）替代孤立圆点，异常状态保持高亮。
- **阅读热力列减噪（`LiteratureReadingHeatmapPreview.tsx`）**：去掉每行重复的 `阅读热力` 标题；移除未读文献的亮蓝横线（`getReadingHeatColor(0)`）与厚边框空盒，改为右对齐静默 `未读`（紧凑模式为 `—`），与标题/年份对齐首行基线；已读文献保留紧凑迷你折线图与 `tabular-nums` 时长。
- **文库无障碍清零（`PaperDetailsStatusBar.tsx`、`LiteraturePaperRow.tsx`、`LiteraturePaperList.tsx`）**：
  - 右侧详情状态栏 `StatusChip` 的 `done` / `error` / `running` 三态统一改为语义色图标 + 柔和语义底/边框 + `--pq-text` 高对比中性字色，修复浅色下 `--pq-success`（`2.95:1`）与 `--pq-danger`（`4.13:1`）对比度不足问题。
  - 将 `[data-paper-row-id]`（`role="button"`、`tabIndex={0}`）拆为 `absolute inset-0 z-0` 的空同级覆盖层 `.pq-paper-row-trigger`（通过 `aria-labelledby` / `aria-describedby` 关联标题与题录），多选复选框升级为独立可聚焦 `<button role="checkbox">`，彻底消除 `nested-interactive`；`findPointerDropTarget` 增加 `[data-paper-drop-id]` 命中兜底。
- **回归测试（`tests/literaturePaperListA11y.test.ts`）**：新增用例覆盖负态胶囊与磁盘路径抑制、期刊名展示、`缺少 PDF` 异常 Pill、Pill / RAG Chip / Tag 与 `+N` 溢出分层、RAG 按钮键盘与双击防冒泡、无嵌套交互节点结构断言、多选 `<button role="checkbox">` 独立性及自动/手动排序手柄显隐。

### 验证

- `npm run lint`：0 错误、187 条警告（阈值 206）。
- `npm run build`（preload + 6 套 tsconfig 含 `checkJs` + Vite 构建）：通过。
- `npm test`：1,817 项，1,807 通过、10 跳过、0 失败。
- `npm run mcp:bundle`：通过（`v0.5.7`）。
- `npm run mcp:doctor`：8 pass、5 warn（外部 Skill 镜像与本机旧版客户端已装 bundle 待更新）、0 fail（仓库 `packaging/mcp` 与文档版本头 `v0.5.7` 一致）。
- 隔离 Electron 实机 `axe` 扫描与双主题截图（5 篇合成 PDF，覆盖双语标题、收藏、多标签 `+2` 溢出、已排除 RAG 交互 Chip、舒适/紧凑密度、自动/手动排序与多选态）：浅色 `0 violations`、浅色多选 `0 violations`、深色 `0 violations`。
- **验收边界**：尚未在打包后的 Windows 安装版窗口执行真实文库大数据量滚动与拖拽排序手工抽检；仓库外非文库模块存量 `--pq-success` 浅底标签保持原样，未在本轮越界改动。

## [0.5.6] - 2026-12-07

本版本整合两轮深度治理：**识别结果规则清洗与正则化优化（Batch 1–4）** 与 **MCP 检索准确度、文本规范化与零摩擦接入修复（Batch 1–3 + F11）**，在 197 篇真实论文缓存（301,643 块 / 118,391 条公式 / 217,059 单元格）只读重放中将公式 KaTeX 严格模式总失败从 `231` 降至 `85`（−63.2%，清洗自伤回归 `40 → 0`），表格 `<`/`>` 截断与非幂等块全部归零，同时补齐 MCP 笔记统计、双源去重、页码双标、全源码图 `bundle-manifest`（`schemaVersion: 2`）与免 `env` 启动器。

详细记录见 `docs/changes/2026-12-07-recognition-cleaning-and-normalization-optimization.md` 与 `docs/changes/2026-12-07-mcp-retrieval-fidelity-and-integration-remediation.md`。

### 修复与改进

- **公式清洗与 KaTeX 预处理止伤（`src/utils/markdown.ts`、`src/utils/katexConfig.ts`）**：收窄 `mergeSpacedLatexControlWords` 至无歧义多字母命令白名单，消除对合法 `\ ` 控制空格与 `\ ref` 的误合并；保护尾随 `\ }`；`normalizeLegacyTexFonts` 在前导宏/上下标场景保留外层 `{}`（修复 `\bar{\bf f}` 等重音公式）；扩充 6 个学术宏（`\mathbfit`/`\textdegree`/`\textmu`/`\framebox`/`\eqref`/`\ref`）；多 `\tag` 独立公式转为行内编号标签；用递归嵌套环境栈扫描器重写 `balanceLeftRightDelimiters`；修复嵌套花括号 `\text{...}`、同行货币/奇偶 `\$`、3+ 段 `snake_case`、中文区间 `~`、小数后独立单位数字、多行 `$$` 边界与 `normalizeMarkdownMath` 全部非幂等块（`8 → 0`）。
- **表格 `<`/`>` 防截断、安全 HTML 与手改保护**：`src/utils/tableTranslation.ts` 与 `htmlTableToMarkdown` 修复公式内未转义 `<`/`>` 导致的截断（`27 → 0` / `2 → 0`），支持嵌套 `<table>` 外层正文抽取回写与 MathML `<mfrac>` 降级；`safeHtml.ts` 与 `NoteMathText.tsx` 补齐奇偶反斜杠、货币识别与尾随正文保留；人工编辑/AI 重析覆盖块透传 `skipOcrHeuristics: true`，避免二次启发式误伤。
- **双层排版归一、MinerU 产物与次级模块收敛**：新增零 `require` 共享模块 `src/shared/typographyNormalize.cjs`（展示层展开 Unicode 连字、剥离 `\u00AD`/零宽/控制符并保留数学字母外观，检索层 `rag_chunks_fts` 独立内容表自动迁移并对称折叠数学字母）；保守断词保留复合词前缀（`aero-structural`、`Multi-fidelity`）同时正确闭合 `aerodynamics` 与跨行 `eV-\nTOL`；统一过滤 `page_aside_text`（`869/869`）；图片块同时保留图注与图脚注（`250/250`）；收敛列表过滤、分卷资产路径改写、译文/重析思考块剥离、PDF 元数据、划词合并与问答引用边界。
- **MCP 检索数据正确性与分块重叠修复（Batch 1）**：`get_paper_brief`、`search_notes({ paperId })` 与 `get_paper_graph_neighbors` 统一按 `paper_id` / `linked_paper_id` / `note_paper_links` 三路去重并集统计，消除软删除与跨篇串库及 `noteSearch.cjs` 正则表别名陷阱；移除 `search_notes` 丢弃新结果的旧路径并新增严格只读 `checkNotesFtsHealth`（含等行数反连缺行检查、LIKE 补全与 `warning`）；`read_paper_content` 新增 `sourceType`（默认 `'auto'` 按页优先 `mineru-markdown`、缺页回退 `pdf-text`）；修复 `readerRag.ts` 与 `noteSearch.cjs` 重叠切片腰斩英文词尾问题。
- **MCP 契约统一、F11 大纲指纹校验与 `v6` 版本递增（Batch 2）**：`get_paper_outline`、`get_paper_brief`、`list_annotations`、`read_paper_figure` 全线双标 `pageIndex`（0-based）与 `pageNumber`（1-based）；`read_paper_content` 支持 `pageNumber`、`pageStart`/`pageEnd`（最多 20 页）、`offset` 分页与仅标题页 `pageNotice`；`get_paper_brief` 支持 `outlineLimit` / `outlineMaxDepth` / `includeAiSummary` 与 `aiSummaryMeta`；非 `update_paper` 工具对未声明参数返回 `ignoredParameters` 与软 `warning`（工具总数保持 35）；新增 `src/shared/parseEditFingerprint.cjs` 供渲染端与 MCP 大纲共用 FNV-1a-64 指纹跳过过期编辑；`summarySource.ts` 接入 `dehyphenateLineBreaks`；`MINERU_RAG_EXTRACTOR_VERSION` 递增为 `mineru-chunks-v6`（旧库标记「RAG 待更新」，按需重建不静默重算远程 Embedding）；`summaryPrompt.cjs` 新增保留原文内部数值矛盾硬约束并升至 `summary-prompt-v6`。
- **Manifest v2、免 `env` 启动器与自检工具增强（Batch 3）**：`bundle-manifest.json` 升级 `schemaVersion: 2`（含全依赖图 `sourceGraphSha256`、`sourceFiles`、`inputFileCount` 与不依赖源码目录的 `verifyInstalledMcpBundle`）；随包生成 `paperquay-mcp.cmd`（Windows 经 `cmd.exe /d /c` 规避 Node 22/24 `shell: false` `EINVAL`）与 `paperquay-mcp.sh`（AppImage 保持 `APPIMAGE` + `ELECTRON_RUN_AS_NODE=1`），并在 `McpSettingsSection.tsx` 复用 `SettingsOptionGroup` 提供双语切换与开发态系统 Node 绝对路径探测；增强 `mcp-doctor.cjs`（免 `env` 入口、源码图、文档版本头、只读 `notes_fts` 健康检查）与 `sync-mcp-config.cjs`（`--init-proma` / `--env-free` + `.bak` 备份）；同步仓库 `skills/` 与项目文档，新增 120 页长文档回归套件。

### 升级提示

- **RAG 索引**：因 `mineru-chunks-v5 → v6`，既有已索引文献将在文库页显示「RAG 待更新」角标，可按需/手动重建（`rag_chunks_fts` 会在打开数据库时自动迁移回填，不影响正常阅读与检索）。
- **翻译缓存**：含 Unicode 连字的文献（`22 / 197` 篇样本）在展示层展开连字与剥离零宽字符后，对应块源指纹会更新并触发修正性重译。

### 验证

- `npm run lint`：0 错误、187 条警告（阈值 206）。
- `npm run build`（含 preload 打包、6 套 tsconfig 含 `checkJs` 与 Vite 构建）：通过。
- `npm run mcp:bundle`：通过（`schemaVersion: 2` / `v0.5.6`，`auditMcpBundle` 与 `verifyInstalledMcpBundle` 均返回空问题列表）。
- `npm test`：1,816 项，1,806 通过、10 跳过、0 失败。
- `npm run mcp:doctor`：8 pass、5 warn（2 处外部 Skill 镜像待执行 `npm run skills:sync` + 3 处本机客户端已装 bundle 为 `v0.5.5` 待覆盖安装 `v0.5.6`）、0 fail（本机 `Notes FTS index` 7/7 健康，仓库 `packaging/mcp` 与文档版本头 `v0.5.6` 均一致）。
- 197 篇真实论文缓存只读重放：公式失败 `231 → 85`（自伤 `40 → 0`）、表格 `<`/`>` 截断 `27 → 0`、非幂等块 `8 → 0`、连字/软连字符/零宽/控制符残留全部归零、`page_aside_text` `869/869` 过滤、图片脚注 `250/250` 保留、MCP 标题连字与伪上下标残留归零。
- **验收边界**：本轮未在最终 Windows 安装包桌面窗口逐页手工抽检，未执行外部目录 `npm run skills:sync`，由发布后用户安装抽检。

## [0.5.5] - 2026-12-07

本版本修复阅读器侧边问答输入偶发失灵，并完善从论文结构块和 PDF 切片拖拽、快捷插入图片到笔记的流程。

详细记录见 `docs/changes/2026-12-07-sidechat-input-lock-and-figure-drag-to-note.md`。

### 修复与改进

- **隔离 PDF.js 批注全局事件**：编辑焦点位于 PDF 容器外时，PDF.js 不再拦截问答框、笔记和其他可编辑控件的键盘与剪贴板事件；隐藏文献标签退出批注模式，图片拖放不会意外触发印章批注，高亮操作在异常路径也会复位模式。
- **加固侧边问答输入**：处理输入法组合态失步、快捷提示与模板同步、发送后清空和消息编辑框；发送清空仅在请求被接受后执行。
- **完善文献图片入笔记**：结构块图片与原 PDF 切片均支持携带图注和来源信息拖入笔记，PDF/结构块菜单提供图片插入入口，笔记空白区域可接收图片。
- **安全插入与持久化**：图片拖放使用结构化载荷并提供多格式兜底，按块边界插入且不拆分正文/代码；大图按尺寸和体积优化，超限时提示；Vault Markdown 图片往返保留 `src`、`alt` 和 `title`，并拒绝危险协议。
- **保持首屏懒加载**：将编辑器图片操作从共享工具入口分离，防止首屏静态依赖加载笔记编辑器。

### 验证

- `npm run build`（含类型检查与 Vite 构建）：通过。
- `npm test`：1,734 项，1,724 通过、10 跳过、0 失败。
- `npm run lint`：0 错误、187 条警告（阈值 206）。
- **实机验收**：本轮没有打开的 PaperQuay 窗口，未执行桌面端和 Windows 中文输入法手工回归。

## [0.5.4] - 2026-12-04

本版本解决 MinerU 表格识别完成后执行「翻译全文」无法完整翻译且排版丢失的问题，实现结构化 HTML 表格的槽位级保排版翻译、大表无截断分批翻译以及纯译文/双语/Markdown 表格的三线表渲染。

详细记录见 `docs/changes/2026-12-04-structured-table-layout-translation.md`。

### 修复

- **结构化 HTML 表格槽位抽取与原位回填**：新增 `src/utils/tableTranslation.ts`，直接扫描 MinerU 表格 HTML 的叶子单元格（`<caption>`/`<th>`/`<td>`，支持嵌套表与畸形标签容错），仅抽取表标题、去重后的自然语言单元格与表注送模型翻译，智能跳过纯数字、纯单位量值、纯公式与 `C<sub>L</sub>`/`H<sub>2</sub>O` 等符号，译完后按原 DOM 骨架原位回填，完整保留 `rowspan`/`colspan`、多级 `<thead>`/`<tfoot>`、外层粗斜体、`<br>` 换行与单元格公式。
- **取消 32 行大表截断并隔离分批调度**：移除 `src/services/mineru.ts` 中超过 32 行 / 3,500 字符砍掉表体的截断逻辑；在 `src/features/reader/readerTranslation.ts` 中独立调度表格块，大表按 `≤ 20 槽位 / ≤ 4,000 字符` 拆分子批次并向 `electron/backend/prompts/translationPrompt.cjs` 透传表标题与列头上下文（`tableContext`），纯数值表 0 请求原位保留，子批次异常不静默落盘残缺译文。
- **纯译文/双语三线表排版与 GFM 表格样式修复**：`src/features/blocks/blockViewerContent.tsx` 的 `TableContentComponent` 在纯译文与双语模式下直接通过 `sanitizeAndRenderMineruTableHtml`（白名单清洗 + 单元格 KaTeX 渲染）输出 `.mineru-table-scroll` / `.mineru-table` 结构化译文表，保留表标题、表注与「渲染表格 / 原表截图 / 上下对照」切换；`MarkdownContentComponent` 补齐 `table` 三线表与横向滚动包装，修复手改/AI 重析与历史 Markdown 表格裸表渲染；`.mineru-table table` 字号随阅读器缩放联动。
- **统一阅读器、文库页与 PDF 气泡链路**：抽出 `computeBlockTranslationSourceHash` 使旧版拍扁/截断表格缓存自动定向失效（正文段落译文继续复用）；文库页 `useReaderLibraryActions.ts` 改为复用 `buildBlockTranslationInputs` 与 `reconcileTranslations`；PDF 单栏点击气泡通过 `formatTranslationForMarkdownDisplay` 干净展示译文表。

### 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 含 `checkJs` 类型检查与 `vite build`）：通过。
- `npm test`：1,728 项，1,718 通过、10 跳过、0 失败（含新增 `tests/tableTranslation.test.ts` 10 项回归测试）。
- **验证边界**：未在最终打包后的 Windows 安装版窗口执行实机联网翻译与手工逐页目视验收，发布后由用户安装抽检。

## [0.5.3] - 2026-12-04

本版本聚焦 MinerU 文本清洗与全仓正则边界收敛，解决 PDF 文本层基线抖动造成的正文/术语表假 `<sub>`/`<sup>` 畸变，并系统清除首字下沉、粘连 LaTeX、行内公式包裹、列表拆行与次级清洗模块中的过激误伤。

详细记录见 `docs/changes/2026-12-04-text-cleaning-and-regex-hardening.md`。

### 修复

- **MinerU 假 `<sub>` / `<sup>` 两层清洗与全链路接入**：重构 `src/utils/markdown.ts` 的 `sanitizeFakeSuperscripts`（在代码块与数学区外执行形态还原 + 块级基线抖动兜底），彻底清理 PDF 基线抖动产生的碎下标/碎上标（含词中/词首/词尾、连续词串、跨引用后缀、所有格与 Unicode 数学斜体），同时保留化学式、物理量、翼型型号、引用上标、单位、作者脚注与商标符号；接入 `src/services/mineru.ts` 的正文、图注、脚注、列表与 RAG 分块抽取路径，并修复 `remarkSuperscriptPlugin` 大写标签与嵌套标签匹配缺陷。
- **首字下沉与粘连 LaTeX 误杀清零**：收紧 `sanitizeDropCapArtifacts` 为仅水平空格 + 小写正文承接 + 数学上标黑名单 + `A`/`I` 截断词干门槛，消除跨换行合并与 `A VTOL` → `Avtol` 等误杀；扩充 `normalizeGluedLatex` 的 KaTeX 与学术宏白名单、限制拆分前缀为独立无参数学符号/算子，并统一将反斜杠控制序列匹配改为零宽负向回顾 `(?<!\\)((?:\\\\)*)` 修复相邻命令（如 `\nabla\cdotu`）漏拆。
- **行内裸公式包裹与列表拆行边界收敛**：`wrapInlineLatexSegments` 保护 URL/DOI/邮箱并拦截 `snake_case`、悬空运算符、错序括号与目录点线，拆分左右边界并修剪前导词与句末标点；`splitListItems` 停止盲目按行中数字、编号、度数 `◦` 与 `\ufffd` 切分，仅在打包单条列表中按严格递增序号拆分。
- **原始 LaTeX、分隔 `$`、温度/百分比与次级清洗模块加固**：`normalizeRawLatexExpression` 保护 `\text{...}` 内部空格与 `\\r`/`\\\end{array}`/`\\ \tag{1}`/`\ .`；`normalizeMineruFragmentedMathText` 避免重复包裹已有温度公式与跨行合并小数百分比；`separateCollidingDollarMath` 与 `normalizeMarkdownMath` 保护紧贴块公式、代码围栏、单行 `$$...$$` 尾随文本与独立图片行；同步收敛 `katexConfig.ts`、`safeHtml.ts`、`readerQaCitations.ts`、`text.ts`、`pdfMetadata.ts`、`aiCommands.cjs` 与 `blockReparseSanitizer.cjs` 中的过激正则。

### 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 类型检查与 `vite build`）：通过。
- `npm test`：1,718 项，1,708 通过、10 跳过、0 失败（含新增 `tests/cleaningRegexAudit.test.ts` 14 项回归测试）。
- 197 篇本地真实论文 MinerU 缓存（302,146 块）只读重放验证：SUAVE 论文假 `<sub>` 5,441 → 0，全库 `<sub>` 12,181 → 634，`sanitizeDropCapArtifacts` 60+ → 4，`normalizeGluedLatex` 误拆 10/14 → 0/4，`\text{...}` 空格误删 25+ → 0，`splitListItems` 行中误拆 3,281 → 16，`wrapInlineLatexSegments` 7,104 → 2,756。
- **验证边界**：未修改本地 `.mineru-cache`，未在最终打包后的 Windows 安装版窗口执行手工逐页目视验收，发布后由用户安装抽检。

## [0.5.2] - 2026-12-04

本版本聚焦应用级与阅读器设置窗口的分组排版、表单层次与无障碍交互重构，统一两处设置入口的视觉语言并补齐多处双语细节。

详细记录见 `docs/changes/2026-12-04-settings-ui-hierarchy-refactor.md`。

### 改进

- **设置窗口分组导航与壳层统一**：在 `src/app/settings/settingsPrimitives.tsx` 抽出共享 `SettingsSidebarNav` 与 `SettingsSectionHeader`，统一 `ReaderPreferencesWindow` 与 `AppSettingsWindow` 的 `w-56` 紧凑侧栏、主标题优先顶栏与 `Button` 关闭控件；将阅读器设置的 10 个分区按「常规与文库」「解析与 AI」「数据与系统」三组重排并分配独立图标，一屏可见不再裁切底部入口。
- **三层表单层次体系（去嵌套阴影）**：新增 `SettingsGroup`、`SettingsRow`（支持 `inline` 左右对照与 `stacked` 堆叠）与 `SettingsOptionGroup` 原语，重构 `SettingsField` 与 `ToggleRow`（支持 `embedded` 嵌入行模式），采用「画布分组标题 + `--pq-surface-1` 卡片 + `divide-y` 细分隔线」消除三层卡片嵌套投影；重组通用、文库与 Zotero、阅读显示、文档解析、Embedding、翻译、概览与问答、AI 模型、MCP 与软件更新的分组结构。
- **无障碍语义与控件交互对齐**：`ToggleRow` 补齐 `role="switch"` / `aria-checked`，概览/问答/RAG 三处模式选择迁至 `SettingsOptionGroup`（`role="radiogroup"` / `role="radio"` + 高对比度指示点）；`SettingsInput` / `SettingsSelect` / `SettingsTextarea` 统一复用 `.pq-input` 与 `8px` 圆角及高对比度焦点环。

### 修复

- **文库与解析表单排版缺陷**：将误插在 Zotero 本地与 Zotero Web 之间的「文库显示阅读热力」归回「导入规则与文库显示」分组；为文件命名规则补齐标签；修复 MinerU 批处理并发数“左卡片 + 右裸输入框”高度错位及多处次级按钮 `hover:bg-[var(--pq-surface-2)]` 悬停无变化问题；清理通用设置 Vault 重复说明。
- **AI 模型分区漏翻双语**：修复 `readerPreferencesModelsSection.tsx` 中十余处 `l(zh, en)` 传入双份英文导致中文界面露出英文的问题。

### 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 类型检查与 `vite build`）：通过。
- `npm test`：1,704 项，1,694 通过、10 跳过、0 失败（含全部 UI 令牌、对比度、原语与设置结构守卫）。
- **验证边界**：本轮未在 Windows 安装包窗口执行浅/深双主题逐页人工目视验收，发布后由用户安装实测。

## [0.5.1] - 2026-12-03

本版本合入 MinerU 解析链路、后处理正则化、数学/表格保真与学术级阅读排版三个批次升级（Batch 1–3），并完成全仓库项目文档、Skills 与 MCP 协议/配置工具的审阅优化。

详细设计与实现见 `docs/changes/`：

- Batch 1（P0）：`docs/changes/2026-12-03-batch1-p0-mineru-api-regex-outline.md`
- Batch 2（P1）：`docs/changes/2026-12-03-batch2-mineru-math-table-fidelity.md`
- Batch 3（P2）：`docs/changes/2026-12-03-batch3-reader-typography-and-mineru-controls.md`
- 文档 / Skills / MCP 收口：`docs/changes/2026-12-03-docs-skills-mcp-optimization.md`

### 新增

- **全仓库统一 KaTeX 学术宏与优雅降级（Batch 2）**：新增 `src/utils/katexConfig.ts`，全仓库 6+ 处渲染点统一接入 `\bm`、`\label`、`\nonumber`、`\notag`、`\mbox`、`\degree`、`\celsius`、`\mathbbm` 等常用学术宏及 `eqnarray` → `aligned`、`{\rm}`/`{\bf}`、不配平 `\left`/`\right` 预处理；独立公式解析异常时先优雅降级并附「查看原 PDF 切片 / AI 重析」提示条，右下角支持悬停一键「复制 LaTeX」与超宽滚动渐变。
- **HTML 表格单元格/表注 KaTeX 与视图切换（Batch 2 & 3）**：严格遵循「先白名单 DOM 清洗 → 再对纯文本节点注入可信 KaTeX（`trust: false`）」，支持单元格与表注内 `$...$`、`\(...\)` 与 `<math>` TeX 注解渲染；有可用渲染 HTML 时默认仅展示渲染表格，顶部支持「渲染表格 / 原表截图 / 上下对照」一键切换，下方独立呈现表注。
- **学术级阅读排版与零位移交互（Batch 3）**：新增浅/深主题 WCAG AAA 阅读主色 `--pq-reader-body`、无衬线/学术衬线（`.pq-reader-serif`）一键切换、默认 `1.75` 行高与 `max-w-[76ch]` 居中阅读列（表格/图片/代码/算法与切片全宽展开）、学术三线表（`--pq-table-rule-strong`/`-mid`、`tabular-nums`）；块操作条升级为顶部绝对定位悬浮胶囊（实测垂直位移 `0px`），隐藏/删除单块或切换页眉页脚不再回顶。
- **MinerU 全局与单篇识别参数控制（Batch 3）**：新增持久化设置 `readerFontFamily`、`mineruModelVersion`（`vlm`/`pipeline`）、`mineruLanguage`（`auto`/`ch`/`en` 等）与 `mineruOcrMode`（`auto`/`force`）；新增 `MineruReparseDialog.tsx` 支持单篇「重新识别…」临时覆盖三项参数；区分官方云端（>200 页或 >200 MB 自动分卷、多 Key 受控并发 `min(tokens, 2)`）与本地/局域网自建端点（不强行拆分）。
- **局部高倍 PDF 直渲与跨页逻辑续段（Batch 3）**：`pdfBlockCrop.ts` 改为 PDF.js `transform` 矩阵直渲裁切区域（预览 `2.0x`、AI 视觉重析/带图提问 `2.75x`，400 万像素封顶）；`mineru.ts` 识别跨页/跨栏高置信度逻辑续段（不改动原始 `blockId` 与 `bbox`），阅读收紧段距、翻译不断批、RAG 合并续段并将 `MINERU_RAG_EXTRACTOR_VERSION` 升级至 `mineru-chunks-v5`。
- **MCP 标准工具 `annotations` 与协议协商**：`electron/mcp/mcpTools.cjs` 支持 `2025-03-26` / `2024-11-05` 协议协商，为全部 35 个工具声明 `readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`（21 只读 / 14 写入与护栏强校验一致）。

### 改进

- **文档语义结构保真与表格转换收口（Batch 2）**：标题按层级与编号映射 H1–H4；`code` 与 `algorithm` 保留原始缩进并分别用 fenced code block 与伪代码卡片渲染；有序列表保留编号；收口统一 `htmlTableToMarkdown` 至 `src/utils/markdown.ts`（保留 `colspan`/`rowspan`、`<sup>`/`<sub>` 与公式），清理死代码与单篇论文特化硬编码；结构化表格翻译同时覆盖表题、GFM 表体与表注。
- **Skills 与 MCP 运维脚本升级**：修复 `scripts/sync-skills.cjs` 的 `staleMeta` 版本漏检缺陷并支持自动探测多目标目录（保留跨客户端软链）；升级 `scripts/mcp-doctor.cjs` 自动检测 Antigravity / Claude Code / Claude Desktop / Codex / Cursor / Proma 客户端配置及安装版 `bundle-manifest.json`；`scripts/sync-mcp-config.cjs` 新增 `--proma-all` 批量更新；更新全部 5 个仓库 Skill 与全套项目文档。

### 修复

- **MinerU API v4 契约与分卷健壮性（Batch 1）**：去除 `/file-urls/batch` query string，按 v4 规范将 `enable_formula`/`enable_table`/`language`/`model_version` 与 `files[0].is_ocr` 写入 JSON body；为请求增加超时与轮询指数退避重试（401/403 快速失败）；分卷异常 `try ... finally` 清理临时目录；`mineruMerge.cjs` 精确重写 `middle.json` 与 `full.md` 图片路径。
- **后处理正则误杀清零与 v2 标题统一（Batch 1）**：清除 Drop Cap 误杀 `$A^{T}$`/`$W^{Q}$`、`\ ` 误转 ` \\ `、`\ Omega` 删反斜杠、`$$$` 误替为单 `$`、损坏温度正则、内嵌括号公式与行内代码未保护、多行数学围栏串台及相邻行内公式被插 `\n\n`；抽出 `extractMineruHeadingLevel`/`extractMineruHeadingText` 兼容 `content_list_v2`，修复跨 25 页分段边界空壳表格挂钩。
- **MCP 设置页与环境变量一致性**：统一 `McpSettingsSection.tsx` 的 Node 最低版本提示（`22.5` → `22.13`）与 `searchNotes` 的 `PAPERQUAY_MCP_EMBEDDING=off` 大小写/空白处理。

### 升级说明

- **平滑无损升级**：`MINERU_RAG_EXTRACTOR_VERSION` 升级至 `mineru-chunks-v5` 后，已建索引的文献会显示「RAG 待更新」，打开或提问时继续使用旧索引并在后台平滑暂存重建。
- **验证边界**：Batch 3 已完成隔离用户目录的 Electron 浅/深双主题实机 CDP 抽检（零位移、不回顶、三线表/公式/衬线/MinerU 参数控件）；最终发布包未在安装版窗口重跑全量手工点选验收。

### 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run typecheck`：六套 tsconfig（含 `checkJs`）全部通过。
- `npm run build`：通过（`bundle-preload.cjs` + `typecheck` + `vite build`）。
- `npm test`：1,704 项，1,694 通过、10 跳过、0 失败。
- `npm run skills:check` / `npm run mcp:bundle` / `npm run mcp:doctor`：5 个 Skills（v0.5.1）在 `C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical` 均同步；`mcp:doctor` **10 pass / 0 warn / 0 fail**。

## [0.5.0] - 2026-12-03

本版本是继 0.4.46 后的次版本号里程碑迭代，合入 Batch 1 至 Batch 4 五个批次的核心能力升级与底层修复（141 个文件改动），覆盖本地 RAG 提质、统一 Prompt 注册表与侧边会话 UX、SQLite 会话持久化、知识图谱 v2 语义/引用重构与 Louvain 社区发现，以及第 35 个 MCP 工具。

详细设计与实现见 `docs/changes/`：

- Batch 1（P0）：`docs/changes/2026-12-02-batch1-p0-rag-llm-sidechat-fixes.md`
- Batch 2（RAG v2）：`docs/changes/2026-12-02-batch2-rag-retrieval-quality-v2.md`
- Batch 3A（Prompt 与侧边 UX）：`docs/changes/2026-12-02-batch3a-prompts-and-sidechat-ux.md`
- Batch 3B（SQLite 会话）：`docs/changes/2026-12-03-batch3b-qa-sessions-sqlite-storage.md`
- Batch 4（知识图谱 v2）：`docs/changes/2026-12-03-batch4-knowledge-graph-v2.md`

### 新增

- **SQLite 问答会话与跨文献全局会话（Batch 3B）**：主库 `paperquay-library.sqlite` 新增 `qa_sessions`、`qa_messages` 与 `qa_search_fts`（7 个 `qa_sessions_*` IPC 命令）；解除单会话 40 条消息截断与 `localStorage` 满额淘汰；支持跨已打开文献续聊的「跨文献全局会话」、历史弹窗「当前文献 / 跨文献全局 / 全部会话」三态切换及防抖关键词检索；`.pqbackup` 自动备份问答表并在恢复时重映射路径与文献 ID。
- **侧边会话多模态、思考折叠与快捷指令（Batch 3A）**：支持流式思考过程折叠与耗时统计；支持重试、编辑重发、删除单轮、代码块复制、会话重命名、整段导出 Markdown 与 `[S1]` 转为可点击锚点后存为/追加到当前笔记；支持 `Ctrl+V` 贴图/拖拽附件及 MinerU/PDF 图表公式块「向 AI 提问此图/表/公式」；新增 `@page N` / `@page N-M` / `@refs` / `@notes` / `@annotations` 指令与 `/` 快捷模板；选定文献范围弹窗支持搜索、分类筛选与 RAG 徽章；HTML 视觉模式支持沙盒内 KaTeX MathML 与 `[S1]` 点击定位。
- **统一 Prompt 注册表与安全扩展口（Batch 3A）**：`electron/backend/prompts/` 统一管理 7 类内置版本化 Prompt（`SUMMARY_PROMPT_VERSION = 'summary-prompt-v5'`）；新增翻译术语表/领域风格规则、QA/摘要补充指令、笔记提炼语言偏好与侧边快捷模板设置；新增独立标题翻译 Prompt 与单段翻译 RPM 限速。
- **RAG 分块 `mineru-chunks-v4` 与多轮 Query 改写（Batch 2）**：中文断句不再要求空格，引入 `420` token 上限保护（避开公式块内部）；HTML 表格转结构化 Markdown 并为跨片表格重复表注与表头；分块附带 `[Paper: <Title> | Section: <SectionPath>]` 检索头；新增多轮追问条件触发式 Query 改写（默认开启，可在设置关闭）。
- **知识图谱 Louvain 主题社区、分面筛选与科研联动（Batch 4）**：`src/shared/graphCommunities.cjs` 实现多层次加权 Louvain 社区发现并自动命名；侧栏新增「主题社区」、多维「分面筛选」与「笔记体检」联动过滤；Inspector 支持邻接点、自定义关系与共同引文一键跳转；支持对社区或局部邻域一键发起「跨文献问答」或「生成主题阅读清单笔记」。
- **MCP 第 35 工具 `get_paper_graph_neighbors`（Batch 4）**：暴露单篇文献的本地互引、语义近邻、自定义关系、共同作者与关联笔记，总工具数升至 35（21 只读 / 14 写入）。

### 改进

- **RAG 与笔记混合检索核（Batch 2）**：新增中英文停用词过滤、中文重叠切分与面向双字中文/双字英文缩写/公式编号的 `'exact'` 有界精确通道；`vec0` 向量表改用 `distance_metric=cosine`（兼容探测旧 L2 表）并采用受控过采样（`knnLimit <= 256`）与合法对预过滤；`library` 与 MCP 统一启用同页 `mineru-markdown` 优先去重与单篇多样性配额；`selected` 范围循环外复用单次查询嵌入；`noteVectors.cjs` 改为单次批量 KNN，`noteSearch.cjs` 改用 `bm25` 排序，`noteHybridSearch.cjs` 消除重复 SHA-256。
- **知识图谱向量池化、ABTT 几何与全量互引（Batch 4）**：文档向量迁至 `rag_document_vectors_v2`（仅主来源 `mineru-markdown` 优先并按章节加权池化）；ABTT 升级 `abtt-adaptive-mutual-knn-v2`（按样本量自适应主成分数，移除 1,200 篇截断，设最低余弦 `0.15` 与 Prim 桥接保护 `rankWeight >= 0.25`）并展示边可解释性；本地互引移除 48 条截断、修复含括号 DOI 解析，建立倒排索引并接入写入命令自动失效快照缓存。

### 修复

- **多文献上下文归属与权限护栏（Batch 1）**：`usedChunkIds` 改为 `${documentKey}::${sourceType}::${chunkId}` 防止跨文献同位置块互相覆盖；多文献 `# Source [S1]` 注入文献标题/作者/年份，仅单篇 `current` 输出 `Paper:`；6 个分阶段重建 IPC 命令全部纳入 `ragMembership` 锁并校验证实 chunk 集合与 `(document_key, source_type)` 联合清理。
- **LLM 参数透传、UTF-16 清洗与 SSE 流（Batch 1）**：修复 `extra.temperature` 被忽略与前端 `maxOutputTokens` 漏透传；`openAiChat()` 清洗孤立 UTF-16 代理项、空 `apiKey` 不发空头、补齐超时/重试/400 JSON 降级与 `o1`/`o3`/`o4`/`gpt-5` 参数适配；QA 流复用 `readOpenAiStreamResponse` 透传错误与尾帧并移除后台标签 `!isActive` 落盘门控；收窄 `qaOutput.ts` 与 `cleanTranslationText` 防止误截断正常正文；修复原生态文库上下文预览、批量翻译漏块补翻与浮窗卸载右侧栏问题。
- **知识图谱 8 项 Bug 清零（Batch 4）**：补全节点 `doi` 与搜索、超长历史自定义关系容错截断、全量加载笔记、`includePapers: false` 隔离孤儿标签、`note_link` 自环防卫、聚合超节点双击展开与真实边类型、图例计数与切回刷新防自锁、`note_paper` 方向箭头、Spotlight/滑块避免全量重拉与 `cy.fit()` 复位、局部 BFS 同心径向布局与深度上限 `1–4`、清理 legacy v1 位置缓存。

### 升级说明

- **平滑无损升级**：首次启动或打开阅读器时自动将旧 `localStorage` 问答会话幂等迁移至 SQLite 主库；`mineru-chunks-v4` 与 `rag_document_vectors_v2` 均按需在后台/首次使用时平滑重建，旧索引在重建完成前保持可用。
- **已知验证边界**：本轮未在安装包桌面窗口执行手工点选验收（仅运行完整自动化构建、类型检查、Lint、单测与 MCP/Skill 自检）。

### 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run typecheck`：六套 tsconfig（`tsconfig.json`、`tsconfig.node.json`、`tsconfig.electron.json`、`tsconfig.checkjs.json`、`tsconfig.tests.json`、`tsconfig.tests.mjs.json`）全部通过。
- `npm run build`：通过（`bundle-preload.cjs` + `typecheck` + `vite build`）。
- `npm test`：1,665 项，1,655 通过、10 跳过（环境/条件跳过如 `PAPERQUAY_AXE=1`）、0 失败。
- `npm run skills:check` / `npm run mcp:doctor`：5 个 Skills 同步通过；`mcp:doctor` 6 pass / 1 warn / 0 fail（版本 0.5.0、35 工具、文档计数一致；仅本机未配置 `C:\dev\mcp.json`）。

## [0.4.46] - 2026-11-30

本版本把 MCP 从「能查能写」补齐到「能先摸底、再精读、能导出引用」，并把配套 Skill 收敛为仓库单一事实源，减少版本更新后的手工同步。

### 新增

- **MCP 只读工具 6 个**：`get_library_overview`（文库家底）、`get_paper_brief`（单篇精读上下文，一次替代多次往返）、`get_paper_outline`（MinerU 标题优先，缺失时回退 RAG `section_path`）、`list_paper_references`（参考文献并标记库内匹配）、`export_citations`（BibTeX / RIS / CSL-JSON，单次 50 篇）、`list_annotations`（PDF 高亮与区域批注）。
- **`search_papers` 过滤与分页**：新增 `author`、`yearFrom`/`yearTo`、`ragEnabled`、`sort`（default/recent/year/title）、`offset`，响应增加 `matchedTotal` 与 `hasMore`。
- **`npm run mcp:doctor`**：检查 Node 版本、服务版本、工具数、文档计数、数据目录与索引、Skill 同步状态、MCP 配置描述。
- **`npm run skills:sync` / `skills:check`**：把 `skills/` 同步到 Agent 工作区并写入版本元数据，`--check` 用于发布前校验。
- **`npm run mcp:sync-config`**：只更新 MCP 配置里 `paperquay` 的 description（版本 + 工具数），写前自动备份。
- **Skill**：新增 `paperquay-research-workflow`（摸底 → 选读 → 卡片 → 引用链 → 输出）；原有四个 Skill 更新工具清单与入口说明。

### 改进

- `skills/` 改为唯一事实源，仓库内容由中文详细版统一；Agent 工作区通过同步脚本更新，不再手工维护两份。
- `tests/paperquaySkills.test.ts` 校验 Skill 中引用的每个工具都已注册、文档覆盖全部工具；`mcpContract` 工具数改为 34。

### 验证

- `npm run typecheck`：六套 tsconfig 通过。
- `tsc --noEmit -p tsconfig.checkjs.json`：通过（新增 `electron/mcp/citationFormat.cjs` 纳入检查）。
- `npm test`：1,606 项，1,596 通过、10 跳过、0 失败。
- `npm run mcp:doctor`：PASS 版本 0.4.46 / 34 工具；数据目录 `%APPDATA%\PaperQuay\PaperQuay` 可读。

## [0.4.45] - 2026-11-27

本版本新增识别结果手动编辑：可以修正 MinerU 的识别文本，也可以把页眉页脚、切片边界碎片、跨页重复块等多余内容从正文、翻译、摘要和检索中删除。

此前 AI 重析只能整段接受或放弃，修复值存在渲染进程的 `localStorage` 里，摘要、RAG 索引和文库预览都看不到修正后的文本。本版本把编辑提升为按解析路径归档的「解析编辑」层，原始 `content_list` 与 `full.md` 不改写。

### 新增

- **编辑识别结果**：每个块的悬浮工具条和右键菜单新增「编辑」；对话框支持 Markdown 编辑与预览、恢复原始识别、删除此块。
- **AI 结果可继续修改**：「AI 重析」并入同一对话框，结果自动填入编辑区，可继续删改后保存。
- **删除多余块**：删除记录为可恢复的隐藏项，不移动原始解析文件；工具行「识别结果 N」可逐条恢复或全部恢复。
- **统一生效范围**：编辑文本与隐藏状态应用到正文、目录、翻译、摘要、当前文献问答、文库页预览和 RAG 索引；表格块进入编辑器前转为 GFM Markdown 表格。
- **持久化与指纹失效**：编辑按解析路径保存到应用数据目录的 `parse-edits/`，由主进程原子写入并随 `.pqbackup` 备份；每条编辑带原始内容指纹，重新解析后内容变化会自动失效，不会错贴到新段落。旧版 `localStorage` AI 修复在首次加载时一次性迁移。

### 验证

- `npm run lint`：0 error / 206 warning（与基线一致）。
- `npm run typecheck`：六套 tsconfig 通过。
- `npm run build`：通过。
- `npm test`：1,599 项，1,589 通过、10 跳过、0 失败。
- 新增 `tests/parseEdits.test.ts`、`tests/parseEditsStore.test.mjs`、`tests/htmlTableToMarkdown.test.ts`；更新 `tests/blockReparseOverrides.test.ts` 与 `tests/readerMarkdownComponents.test.ts`。
- 未做安装版点选验收：当前自动化会话启动 Electron 开发实例时无窗口静默退出（最小 Electron 脚本同样无输出）。建议安装后按发布说明中的步骤确认编辑、删除、恢复与重新索引。

## [0.4.44] - 2026-11-27

本版本修复 AI 重解析区块后译文不同步的问题，并让译文缓存按块记录源文本指纹。

对某一区块执行 AI 重析并保存后，双语视图仍显示基于原始 OCR 的译文；右键「重新翻译此块」也仍把原始文本送去翻译。根因是重析结果只写入本地视图覆盖表，翻译输入与译文缓存都只认 blockId，无法感知源文本变化。

### 修复

- **重解析后译文同步**：重解析覆盖提升为阅读器级唯一状态，翻译输入改用修复后的有效源文本；保存或恢复修复且该块原本有译文时自动重译，未配置翻译模型时明确提示待重译。
- **译文缓存 v2**：缓存增加块级 `sourceHashes`；读取时逐块校验，源文本不匹配的旧译文不再参与续译或恢复。旧版缓存没有指纹时，未修复块继续有效，修复过的块判为过期。
- **旧译文不再复活**：磁盘缓存、文库页快照和内存合并统一经过同一套校验；覆盖变化后立即剪掉过期译文。
- **文库页译文**：文库页翻译与快照同步携带指纹，和阅读器共用一份缓存判定。

### 验证

- `npm run lint` 0 error / 204 warning；`npm run typecheck` 六套 tsconfig 通过；`npm run build` 通过。
- `npm test` 1,587 项：1,577 通过、10 跳过、0 失败。
- 新增 `tests/translationSource.test.ts`、`tests/blockReparseOverrides.test.ts`、`tests/reparseTranslationSync.test.ts`；`tests/readerTranslationCache.test.ts` 增加 v2 指纹往返与 v1 兼容用例。
- 未使用真实 AI 模型与真实论文做安装版实机验收，未消耗 API 额度；安装后建议验证一次「翻译 → 重析一块 → 自动重译 → 重启不复活」。

## [0.4.43] - 2026-11-26

本版本修复 0.4.42 安装版实机验收发现的知识图谱布局退化，并把 0.4.42 的 7 项缺陷在安装版上逐条复验。

0.4.42 修掉了图谱的空白画布与 `null.value` 崩溃，但节点和边虽然全部画出，坐标却全部共线：196 个节点满足 x === y，主连通分量 180 个节点的次轴标准差为 0，整张图被压成一条 45° 斜线，标签互相重叠。根因在布局参数而不是渲染——`buildFcoseLayoutOptions` 固定 `randomize: false`，fcose 在该取值下走 pure-incremental 分支，只沿既有弹簧松弛、不做谱初始化，起始位置共线（全零或黄金角螺旋退化）时结果保持一维。同一张 60 节点/150 边图在 Node 中复现：`randomize:false` 主轴/次轴比为 0.000，`randomize:true` 为 0.927。

### 修复

- **知识图谱布局退化（P1-03）**：全量布局改为 `randomize: true`，让 fcose 自己做谱初始化；增量刷新仍保持 `randomize: false`，新增节点不会把已有节点整体重排。局部图谱与主线程回退路径共用同一构造函数，一并恢复二维铺开。
- **初始位置语义澄清**：worker 的黄金角螺旋初始位置现在只作为增量布局的松弛起点（全量布局由谱初始化覆盖），注释与实现一致。

### 验证

- `npm run typecheck` 六个项目 0 诊断；`npm run lint` 0 error / 205 warning；`npm run build` 通过。
- `npm test` 1,573 项：1,563 通过、10 跳过、0 失败。新增 `tests/graphLayoutDegenerate.test.ts` 用真实 fcose 跑一次全量布局并断言二维铺开（次轴/主轴 > 0.05），在 0.4.42 的取值下必失败；`tests/graphLayout.test.ts` 同步断言全量 `randomize: true`、增量 `randomize: false`。
- 0.4.42 安装版实机验收（隔离 profile 副本 `%TEMP%\pq-accept-042` + DevTools 协议 + Cua 窗口操作）：图谱崩溃不再出现，196 节点/845 边全部绘制，canvas 非透明像素 0 → 2,056，首帧 124ms；设置侧栏滚轮可达底部（scrollTop 349/349）、「AI 模型」可打开；笔记任务列表在普通段落与引用摘录块内均可用；筛选空态显示「没有符合条件的文献 + 清除筛选」；保存后「未保存」消失；术语统一为「RAG 未建立」。
- 同轮通过的交互项：着色切年份、语义邻居数 10→6（边 845→569）、搜索高亮（11 匹配/185 淡化）、节点 inspector、hover 卡片、LOD（zoom 1.2 隐藏 0 条、0.4 隐藏 223 条）、位置持久化（reload 后逐点一致）、暗色主题、局部图谱（15 节点/41 边）。性能：快照 1134ms · 元素 124ms · 布局 1015ms · 首帧 124ms · 交互帧 p50 6.3ms / p95 6.5ms。
- 未覆盖项见发布说明：真实 Embedding 建索引、原生文件选择器导入、索引库不可用状态。

## [0.4.42] - 2026-11-26

本版本修复 0.4.41 桌面验收发现的 2 个 P1 与 2 个 P2 缺陷，并统一 RAG 状态术语、加固笔记保存的脏标记判定。知识图谱的空白画布与 `null.value` 崩溃是同一个根因：进度不足 2.5% 的论文节点被标记为「有阅读外环」但外环图片为空串。

### 修复

- **知识图谱空白 + 崩溃（P1-01）**：`buildGraphElements` 改为按「外环图片是否真的存在」决定 `hasProgress`。此前进度小于 2.5% 的论文节点会带着空 `progressImage` 命中 `node[hasProgress = 1]`，cytoscape 解析空 `background-image` 时抛 `Cannot read properties of null (reading 'value')`，第一个元素绘制即中断，整张图画不出任何节点与边（Canvas 与 WebGL 同样空白）；同一异常在 `cy.fit()` 中上抛时被错误边界接住，显示 `Graph workspace failed to load`。本机 196 篇副本中恰好有 1 篇进度 0.523% 的论文触发了该问题。
- **设置弹窗「AI 模型」不可达（P1-02）**：`useWheelScrollDelegate` 新增 `enabled`，弹窗打开后重新挂载滚轮委托（此前首次挂载时 `rootRef` 为空，之后再打开也不会重挂）；设置侧栏列表改用固定滚动条沟槽与更明显的滑块，并补足底部留白，窗口较矮时仍可滚动到最后一个分页。
- **笔记「任务列表」点击无反应（P2-01）**：新增 `toggleTaskListAtSelection`。光标在引用摘录块等不可转换位置时，`toggleTaskList` 会静默返回 false；现在改为插入一个新的任务项，工具栏与块菜单共用同一入口，失败时给出提示。
- **筛选无结果沿用空库文案（P2-02）**：文献库空态按「是否有筛选/搜索」分流，筛选后为空显示「没有符合条件的文献」并提供「清除筛选」，不再误报「还没有文献」。
- **笔记保存后仍显示「未保存」（OBS-02）**：正文签名与数据层统一归一化（`contentText` 先 trim、标签按 `normalizeTagInput` 归一），避免回读签名与本地签名永远不相等导致脏标记不消失。
- **术语统一（OBS-03）**：行内徽标由「RAG 未索引」改为「RAG 未建立」，与详情面板、筛选与批量索引入口保持一致。

### 验证

- `npm run typecheck` 六个项目 0 诊断；`npm run lint` 0 error / 205 warning；`npm run build` 通过。
- `npm test` 1,572 项：1,562 通过、10 跳过、0 失败。新增图谱进度环空值回归（含 headless cytoscape 逐节点解析 `background-image`，该用例在 0.4.41 的取值下会抛 `null.value`）与筛选空态用例。
- 0.4.41 实机诊断证据（隔离 profile 副本 + DevTools 协议）：196 节点/845 边在 cy 内正常，三个 canvas 非透明像素为 0；仅挂载 `node[hasProgress = 1]` 规则即复现同一异常；`hasProgress=1 && progressImage===''` 的节点恰好 1 个。
- 安装包实机验收本轮未执行（按用户要求暂缓），未覆盖项见发布说明。

## [0.4.41] - 2026-11-26

本版本完成 2026-11-25 的「文献级 RAG 索引管理与知识图谱显示优化」计划：RAG 状态可从文献库直接管理与筛选，图谱改为以论文为中心的语义网络，并补上规模/性能与无障碍收口。

### 新增

- **RAG 状态管理**：行内角标可点击建立/重试/更新/重建/查看详情/移出；详情页新增「本地知识库」面板，按来源显示状态、分块、模型、抽取器版本、索引时间、错误分类与冷却时间。文献库新增「RAG 索引状态」筛选（已索引/待更新/待索引/失败/未建立）。
- **选中批量索引**：按缺失/失败/过期/重建四种模式处理选中文献，确认框显示候选与跳过原因，执行中可暂停、继续、取消；批量期间单篇动作禁用。
- **自动重试**：默认关闭；可设最多次数与间隔，认证/余额错误不重试，换 Embedding Key/模型或手动重试清零。MinerU 解析后自动建索引保留为显式开关。
- **图谱视图模式**：主题总览（默认）/聚焦/混合/自定义；文献库、阅读器、笔记新增「在知识图谱中查看」。
- **语义边**：文档向量去均值 + 去前 2 主成分后用互近邻 kNN 选边（K=3–20，默认 10），跨分量自动桥接；图质量元数据（语义覆盖、度数、分量、孤立、Hubness）。
- **图谱交互**：按主分类/类型/年份/聚类着色；节点形状与阅读进度外环；hover tooltip、点击锁定、inspector 三标签页、图例计数、聚光搜索、显式刷新、位置持久化、力参数滑杆。
- **规模与性能**：默认 3,000 节点/每节点 60 条边；50,000 总边预算；三档 LOD；主进程快照缓存；大图按主分类折叠并展开；超过 1,200 节点且未聚合时使用确定性网格布局，避免 5k 力导向阻塞（5k/25k headless fixture 实测约 389s，记录为 MIGRATE 证据）；实验性 WebGL 开关（软件渲染自动回落 Canvas）；快照/布局/首帧/交互帧 p50/p95 埋点。

### 修复

- 图谱默认视角不再把标签/分类作为普通节点；分类/标签不参与论文度数、节点大小与 Hubness。
- 语义边不再被全局前 120 条近重复对占满；图谱质量统计排除注释层。
- 批量索引与单篇索引互斥，避免两条路径同时写同一文献。
- RAG 索引库不可用时筛选控件保留并提示结果降级。
- 详情面板分别展示 `lastError` 与 `rebuildError`，未解析文献提供可执行的 MinerU 入口。

### 验证

- `npm run typecheck` 六个项目 0 诊断；`npm run lint` 0 error / 205 warning；`npm run build` 通过。
- `npm test` 1,570 项：1,560 通过、10 跳过、0 失败。
- 图谱语义边在本机 196 篇库副本上：170 篇有效向量、K=10 得到 620 条边、最大度数 10、1 个连通分量；修复前为 9,209 对 ≥0.82 且只渲染 120 条。
- Electron 实机验收（hover/inspector/位置恢复/WebGL/LOD/5k 帧率）待应用内逐项执行，范围见计划 B11.2 与 A8.2。

## [0.4.40] - 2026-11-25

本版本修复 0.4.38/0.4.39 引入的 RAG 角标与侧栏问答回归，并把过期索引重建改为「旧索引继续可用、后台暂存重建」的流程。`rag_indexes` 新增 `extractor_version`、`rebuild_error`、`rebuild_attempted_at` 三列；新增 `rag_index_staging` / `rag_index_staging_meta` 两张暂存表；向量表新维度改用 `chunk_size=128`。

### 修复

- **角标覆盖全库**：文献库的「RAG 已索引/未索引」角标改为直接由索引状态列表生成，不再依赖文献是否打开过。启动后未打开的文献不再误显示「RAG 未索引」；设置页统计与「为未索引文献建立索引」候选也改为全库口径，并在打开设置时按需加载全库文献与 MinerU 解析状态。
- **侧栏问答无回复**：修复新开标签时父组件用空会话覆盖已恢复历史、导致问答就绪标记永远不成立、回答被静默丢弃的问题。恢复判定改为比较标签 slice 的 `workspaceId`；请求失效时会移除空占位并提示重新发送，不再没有任何反馈。
- **重建不再先删旧索引**：签名、模型或抽取器版本变化时，新分块先写入暂存表，完整后在一个事务里替换旧索引。重建期间旧索引仍可检索；中途失败（如 embedding 余额不足）保留旧索引，只记录 `rebuild_error`；中断后可从暂存续跑；文本完全相同的分块直接复用旧向量（本机抽样约 68% 免调用 embedding）。
- **过期索引可见**：角标新增「RAG 待更新」，设置页新增「更新过期索引」批量操作；遇到 HTTP 401/402/403 立即整体暂停，不会把剩余文献逐篇标失败。签名一致但缺少版本号的旧索引只补写版本，不重新嵌入。
- **懒重建**：打开文献或提问时若旧索引已过期，先用旧索引回答，状态栏提示「本轮使用旧版索引，新版索引后台更新中」；后台按暂存流程重建，同一文献同一来源并发去重。
- **整理索引存储**：设置页新增「整理索引存储」，把向量表重建为 `chunk_size=128` 并执行 `VACUUM`，回收删除后的空闲页与小文献的槽位浪费；显示当前库体积与可回收空间。

### 验证

- `npm run typecheck` 六个项目 0 诊断；`npm run lint` 0 error / 206 warning；`npm run build` 通过。
- `npm test` 1,500 项：1,491 通过、9 跳过、0 失败。新增暂存重建与问答恢复生命周期测试，扩展角标聚合测试。
- 真实 RAG 库副本上的索引状态读取、存储整理与检索回归结果见 `docs/changes/2026-11-25-rag-stale-rebuild-and-qa-silent-drop.md`。

## [0.4.39] - 2026-11-25

本版本收口 2026-11-22 开始的代码、架构与 UI 专项审计（第 1–12 批）及第 12R 批复核阻塞项。审计范围覆盖数据耐久与备份、IPC 安全、PDF/笔记正确性、启动与设计系统、性能热点、MCP 契约、打包完整性与 i18n/a11y。未修改 SQLite schema 或 `user_version`。

0.4.38 标签因 GitHub Windows runner 的 8.3 短路径（`RUNNER~1`）与 CI 性能预算导致 Release verify 失败，未发布；0.4.39 修复后发布，内容包含原 0.4.38 的全部改动。

### 修复

- **CI 短路径（0.4.39）**：路径策略的内置根（含 MinerU 默认缓存根）与测试夹具在比较前统一做 realpath canonicalization，Windows 8.3 短路径与长路径不再判为不同目录；两项真实文件系统计时断言在共享 CI runner 上跳过，本地仍执行。
- **数据与启动**：文献元数据写入统一 UPSERT，关联表保留 `ON DELETE CASCADE`；修复导入/删除/备份恢复中的丢数据路径，MinerU 缓存与译版目录在升级后需要用户重新授权。
- **目录授权（B1）**：目录对话框只授权所选目录自身，不再把父目录加入读根；`select_directory` 与 `prepare_mineru_cache_dir` 使用同一入口。自定义 `translatedPdfDir` 的授权状态与 `isReadAllowed`/`isWriteAllowed` 统一；旧 MinerU 目录未授权或 OS 拒绝列举时跳过迁移并提示，而不是让整次目录选择失败；写模式状态用写权限探测，渲染层附加译版前校验目标目录，未授权路径的状态查询不返回 realpath；不存在的中间目录沿最近存在的祖先做 realpath，堵住 junction 写出。
- **笔记与 Vault（E5）**：Vault 导出识别并剔除已有的 `参考文献`/`References` 小节及其紧邻列表，回导再导出不再增长；无内联引用时保留手写列表。围栏按 CommonMark 跟踪字符/长度和 info string，列表项内代码块、嵌套围栏、后续另一份列表与多行续行不再误删；标题后是正文时保留正文且不追加第二份列表。提炼摘录卡的「我的想法」区与 `摘录卡` 标签按界面语言生成，追加时中英标题都能识别；系统页的多行操作摘要不再截断。
- **图谱与可访问性（E4/E1）**：Graph 节点标签改用浅/深两套不透明 6 位 hex（`#1f2937`/`#e5e7eb`，对画布 ≥14:1），不再把深色 `rgba()` 传给 Cytoscape；MCP 配置 textarea 与笔记编辑器补充本地化 `aria-label`，编辑器显式声明 `textbox` 角色；文献全选按钮的可见文字进入可访问名称。
- **axe 验收**：报告保留 incomplete 的 target/html/nodes，扫描扩展到笔记编辑器/列表与设置备份/MCP/更新页；16 个视图/主题 0 violations、0 serious/critical violations、0 `label-content-name-mismatch`，报告与 16 张截图重新生成；截图与报告把整个盘符路径替换为占位符。
- **RetainPDF（A6）**：文献详情面板以 `key={paper.id}` 重挂载，切换文献不会串台；`translatedAttachmentId` 识别已移除/替换的译版；附加完成后由 TaskCenter 的 native-paper-updated 事件刷新文库；阅读器入口也使用并发去重的 `startRetainPdfTranslationOnce`；加载中的旧快照不会覆盖已到达的 attached 事件。
- **工程与发布（F4/F2）**：`release.yml` 的 verify 在 typecheck 前执行 `npm run lint`；typecheck 待清理清单复算为 250；NSIS 残留进程检测改为 `$INSTDIR` 目录边界匹配，避免误杀 `PaperQuay Beta` 等同前缀目录；安装包冒烟报告记录 installer/app.asar 的 SHA-256 并对路径与测试口令脱敏。
- **性能（S1）**：以审计前 `1283d82` 为基线重新测量，交替执行基线/当前各 3 次并记录 `--no-sandbox --disable-gpu --disable-crash-reporter --disable-breakpad`、dist/preload 哈希、端点定义与样本方差；冷启动为 100ms 轮询、59ms 差值仅作方向性参考。结论见 `docs/changes/2026-11-24-audit-batch12r-release-blockers.md`。

### 已知限制

- 代码签名/公证与发布流水线尚未在本机验证；Windows 安装包未签名，`--no-sandbox` 仅用于本机验收（渲染器仍由 `webPreferences.sandbox` 限制），未验证篡改 `app.asar` 后的拒绝加载失败模式。
- NSIS 注册式安装/卸载与安装版备份导入未执行（本机已有同 appId 安装且其 MCP 进程占用文件）；安装包 payload 冒烟覆盖启动、导入、中文 CID PDF、笔记、Vault、导出与 MCP 读图。
- axe 对 PDF canvas 文本层、canvas 图形与动画中间态无法给出确定结论；这些 incomplete 保留在报告中，不等同于 violation。
- Notes 首次打开相比基线的变化按实测记录：审计前工作区在启动时即挂载，点击只是显示；0.4.39 改为惰性加载，首次打开 Notes/Graph 分别为 100ms/60ms（基线 19ms/26ms），启动与 Library 首屏则相应下降。Electron 实际 fps 与安装版首屏未测量。
- macOS/Linux 打包与 Windows arm64 未验证。

### 验证

- `npm run typecheck` 六个项目 0 诊断；`npm test` 全量 0 失败；`npm run lint` 0 error / 206 warning；`npm run build`、`npm run mcp:bundle` 通过。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：16 视图/主题 0 violations。
- `node tests/support/perfAudit.mjs --baseline-ref 1283d82`：3+3 次交替测量，数据与方差见变更记录。
- 干净检出（0.4.39 提交 `ad4b7b0`，tree `1aaaf87`，`git -c core.autocrlf=false archive`）执行 `npm ci && npm run typecheck && npm run lint && npm run build && npm test` 通过（1,489 项：1,480 通过、9 跳过、0 失败；排除未提交的 `tests/knowledgeMcpFigure.test.ts` 3 项）。
- NSIS 0.4.39 构建与 afterPack/fuse/ELECTRONASAR 断言通过；payload 冒烟结果见 `docs/assets/audit-2026-11-24/installer-smoke/`。

## [0.4.38] - 2026-11-24（未发布）

`app-v0.4.38` 标签的 Release verify 失败，未发布安装包；全部改动并入 0.4.39。

## [0.4.37] - 2026-11-22

### 修复

- 修复阅读器问答与本地知识库检索无法识别论文公式块的问题：中文混合提问（如「公式(6)，cm的计算公式是哪里来的」）在关键词通道长期 0 命中，模型只能看到公式的引用句而看不到公式本体。
- 关键词检索按中英边界切分查询，并对公式编号（`公式(6)`、`Eqs. 5-7`）、参考文献编号（`[18]`）和短物理量（`cm`）自动扩展为 `\tag{6}`、`(6)`、`C _{m}` 等等价写法；单篇范围额外补充精确公式/文献通道，命中不再依赖 trigram 对 1~2 字符词元的限制。
- 上下文邻域扩展不再固定前后各 1 片：遇到 `(a)/(b)` 等子图题注碎片或连续公式组时继续向后桥接，解决公式被插图题注挡断的问题。
- 新增交叉引用补全：提问或命中段引用 `Eqs. 5–7`、`公式(6)`、`[18]` 且对应公式块或参考文献条目不在上下文中时，直接从本篇补齐；token 预算不足时优先保留这些补全段。
- 修复混合检索跨来源分数混排：`mineru-markdown` 与 `pdf-text` 分别在来源内过滤后再统一排序融合，`fts` 精确命中不再被向量阈值误杀。
- MinerU 分块升级为 `mineru-chunks-v3`：同小节内合并连续图注碎片、连续公式组与变量说明段，公式块包裹 `$$...$$` 并附带小节锚点；旧索引保持可用，按打开文献懒建或手动重建升级。
- LaTeX 清洗补充 MinerU OCR 空格修复：`C _ {m}`、`0. 5`、`0. 1 1`、`1. 1 7 5` 等下标与小数断字自动归一。
- 问答提示词要求在上下文中核对 `$$...$$` / `\tag{n}` 公式与参考文献条目；引用证据类型新增 `equation`，预览截断不再从公式中间腰斩。MCP `search_knowledge_base` 同步获得公式/短编号检索与跨图注邻域能力。

### 验证

- `npx tsc --noEmit`、`npm run build` 通过；`npm test` 816 项中 815 通过、1 项可选基准跳过、0 失败。构建与测试使用仓库内临时目录，规避 `%TEMP%` 写入锁。
- 使用本机真实论文《Conceptual Design of an AAM Tiltrotor via Aircraft-Level Weight-Performance Feedback》的只读副本验证：沿用旧索引时提问即可同时取到式 (6) 本体与参考文献 `[18]`；按 `mineru-chunks-v3` 重分块后该篇索引块由 175 降至 133，式 (5)–(7) 合并为一个带小节锚点的公式块。
- 未在发布前执行安装版逐页界面问答验收。

## [0.4.36] - 2026-11-21

### 新增

- 文献详情「译版 PDF」菜单和阅读器未附加译版的空状态新增「用 RetainPDF 生成译版」。PaperQuay 直接调用本机已安装的 RetainPDF 桌面端完成整本 PDF 翻译，结束后自动下载并附加译版 PDF。
- 自动从 RetainPDF 的 `runtime-ports.json` 发现实际端口，未运行时自动启动；复用 RetainPDF 自己的 OCR Provider、Paddle/MinerU Token、翻译模型与接口配置，PaperQuay 不保存这些凭据。
- 翻译进度进入左下角全局任务条；完成后文献库和已打开阅读器即时刷新。任务状态持久化到 `.retainpdf-jobs.json`，应用重启后会继续轮询或续做附加。

### 说明

- 仅支持 Windows；需要本机安装并配置好 RetainPDF 的 OCR Token 与翻译模型。
- RetainPDF 当前输出目标为简体中文，自动附加的附件语言记为 `zh-CN`。
- 同一文献同时只允许一个 RetainPDF 翻译任务。取消命令已提供，但菜单暂未增加取消入口；MCP 本轮未新增工具。

### 验证

- `npm run build` 通过；`npm test` 808 项中 807 通过、1 项跳过、0 失败。构建与测试使用独立临时目录规避本机 `%TEMP%` 写入锁。
- 新增 5 项测试：Paddle / MinerU 配置映射、缺失凭据提示、任务阶段与失败信息提取、loopback 地址限制，以及本地桩服务下的上传、建任务、轮询、下载、自动附加完整链路。
- 已验证真实 RetainPDF 的安装路径、`41000` 健康检查与当前 Paddle / 翻译模型配置可用；未执行真实整本翻译以避免消耗额度，安装版逐页界面点击验收未在发布前执行。

## [0.4.35] - 2026-11-20

### 修复

- 修复全文翻译完成后偶发「译文缓存写入失败，本次结果仅保留在当前窗口」并把任务误判为失败的问题。
- 译文缓存写入不再依赖文库数据库校验：应用数据目录和已批准缓存目录直接放行，避免 MCP、备份或导入占用文库时阻塞译文缓存落盘。
- 缓存写入遇到 `EPERM` / `EBUSY` / `EACCES` 等瞬时错误时自动重试、清除只读属性，并退化为直接覆盖；主目录不可用且缓存不完整时写入默认缓存目录。
- 写入失败后读回缓存，已有完整译文时按成功处理，不重复重写；读取时比较主缓存与备用缓存，选择更完整的一份。
- 进度写入或最终写入成功后清空之前的缓存错误，避免「前面失败、最终成功」仍显示任务失败。

### 说明

- 只影响译文缓存的持久化与任务状态，不改变翻译模型、提示词或已有译文内容；正常路径的翻译与缓存读取保持不变。

### 验证

- `npx tsc --noEmit`、`npm run build` 通过；`npm test` 803 项中 802 通过、1 项跳过、0 失败。
- 新增定向测试：文库数据库不可用时缓存目录仍可写入、只读文件可恢复写入、主目录失败回退默认目录、已有完整缓存时重写失败按成功处理、读取时选择更完整的缓存。

## [0.4.34] - 2026-11-19

### 修复

- 批量 MinerU 解析复用已有缓存时，不再因抽取器签名升级（`mineru-chunks-v2`）对整库触发 RAG 重嵌入。批量扫描只跳过签名变化的旧索引，重建留给打开文献、问答懒建或手动重建。
- 避免自动/批量解析一次扫描把全部文献同时排入索引队列，减少无谓的 embedding 调用与任务列表噪声。

### 说明

- 这是 `mineru-chunks-v2` 表格抽取升级带来的一次性索引签名变化：旧索引仍可读取，但会按需重建。已经启动的旧版批量索引任务在重启后消失，不会续跑。

### 验证

- `npm run build` 与 `npm test` 通过；793 项测试中 792 通过、1 项跳过、0 失败。
- 新增定向测试：自动批处理遇到 ready 但签名不同的旧索引时返回 skipped，且不调用 `rag_index_document`。

## [0.4.33] - 2026-11-19

### 修复

- 修正设置页「笔记与 Vault」说明：同步只在手动触发或用户开启定时任务时执行，不再描述为打开笔记工作区时静默同步（0.4.32 已移除该行为）。
- 修正「AI 模型」角色说明中仍提到 Agent 默认模型的文案；Agent 角色已移除，只保留翻译、选区翻译、论文概览和问答。
- 修正备份与迁移页的范围说明：新备份不再包含 Agent 记忆、运行记录或 Agent 历史；RAG 数据库与阅读器状态说明按当前实际导出范围更新。
- 修正推理档位说明中仍提到 Agent 工具选择的文案。

### 验证

- `npm run build` 与 `npm test` 通过；793 项测试中 792 通过、1 项跳过、0 失败。
- 在已安装的 0.4.32 上使用 Computer Use 验证：启动与文库加载、设置页（文档解析 / AI 模型 / Vault 文案）、知识图谱自定义关系新增→编辑→删除、笔记工作区与编辑器工具栏（无 AI 润色）、阅读器问答侧栏（当前文献 / 选定文献 / 全库三档可见）。测试关系已删除，未保留测试数据。

## [0.4.32] - 2026-11-19

### 变更

- 退役 PaddleOCR-VL：删除其运行代码、配置、IPC 与专用任务状态；MinerU 的 OCR 重试成为唯一解析/OCR 降级入口。旧解析缓存继续按 MinerU 契约读取，旧备份中的 Paddle 字段在恢复时清理。
- 移除独立 Agent 工作区、Agent 运行入口与记忆，以及笔记编辑器的 AI 润色；保留阅读器问答、摘要、翻译、选区翻译、块重解析和选区摘录。首次升级会幂等清理旧 Agent 本地记录，之后的新备份不再包含 Agent 历史。
- MCP 写入改为目标记录写与版本检查：`update_paper`、分类、附件、删除和笔记写入在应用运行时必须携带 `expectedUpdatedAt` / 预览版本，冲突返回 `PAPER_CONFLICT`、`CATEGORY_CONFLICT` 或 `NOTE_CONFLICT`，不再静默覆盖。新增 `preview_delete_papers` 与 `deleteFilePaperIds`，只删除受管且未被共用的文件。
- 外部写入后桌面应用自动刷新文库与笔记列表；正在编辑的详情表单或笔记显示「外部更新」，由用户选择重载或继续。
- 阅读器问答支持当前文献 / 选定文献 / 全库范围，引用携带文献身份与文字/图片/表格类型；表格索引包含图注与正文；按 QA 模型上下文窗口装箱并报告被预算截去或索引未就绪而跳过的文献。
- 笔记 MCP 写入要求版本；含锚点的正文更新必须保留 `paperquay://anchor/<id>`，否则拒绝。文件夹级联删除校验所有受影响版本并返回受影响笔记。Vault 同步只由手动操作或用户显式开启的定时同步触发。
- 知识图谱支持编辑人工关系的标签、说明和权重；修复自定义关系表单中「添加关系」按钮不可用的问题。移除 `ai_suggested` 类型，存量关系在备份后一次性幂等清理。
- MCP 新增 `read_paper_figure`（按块读取 MinerU 图片/表格，图片单次上限 8 MB）与 `preview_delete_papers`；工具总数为 28 个（14 只读、14 写入）。仓库 Skills、集成指南和用户手册已同步。

### 修复

- 修复 MCP 全量文库重写可能覆盖并发修改的问题；导入和 Zotero 同步改为逐篇写入，重复文献只返回 `existingPaperId`，不自动追加分类。
- 修复表格命中时只索引图注、正文进不了知识库的问题；MinerU 索引签名加入抽取器版本，旧索引按懒建流程定向重建。
- 修复自定义关系「添加关系」按钮因未选终点而长期置灰的交互问题。
- 修复笔记 Vault 在打开笔记页时隐式同步、可能造成意外磁盘写入的问题。

### 验证

- `npm run build` 与 `npm test` 通过；793 项测试中 792 通过、1 项跳过、0 失败。
- 隔离 MCP 冒烟：`initialize`、`tools/list` 返回 28 个工具；`read_paper_figure` 返回文本 + 图片内容块；`preview_delete_papers` 返回预览版本。
- 隔离 `--user-data-dir` 的 Windows 打包启动冒烟通过（15 秒稳定运行，后端数据库与清理标记正常创建）。安装包的逐页界面点击验收未执行，发布说明已注明。

## [0.4.31] - 2026-11-18

### 变更

- 移除独立的综述写作工作区和 Agent 专项综述流程；跨文献问答与综合归纳改由普通 Agent、证据检索和 `synthesis` 笔记完成，历史综合笔记与旧设置保留。
- 移除知识图谱的 AI 关系候选生成；已有 AI 关系继续展示并允许删除，人工创建的关系不受影响。
- 阅读器问答可停止底层请求，检索固定使用本次提交的问题，保存回答为笔记时保留可转换的引用定位。
- Agent 与阅读器检索显示范围、检索通道和降级情况；已排除文献即使残留旧索引也不会进入候选。
- MCP 新增有返回上限的只读 `get_note`，配套 Skills 与集成指南同步更新。

### 修复

- 改善笔记草稿的冲突处理与搜索筛选。

### 验证

- 生产构建通过；隔离全量测试 1087 项通过，1 项可选真实模型基准跳过。
- 使用隔离数据和模拟服务检查了阅读器与 Agent 流程；真实生成模型检查时服务返回 HTTP 402，安装版未在发布前验收。

## [0.4.30] - 2026-11-17

### 变更

- 阅读器顶栏压缩为一行（40px）：去掉面包屑和作者行，作者、年份、文件、状态和操作提示收进标题旁的 ⓘ；解析或翻译进行中时 ⓘ 显示进度图标。「概览 / 阅读」和 PDF 视图改为图标分段，PDF 版本下拉只在有多个版本时出现，低频操作进入「⋯」。删除「收起状态栏」按钮和底栏。
- PDF 工具行改为不换行的 36px 单行：四个色块合并为「当前颜色」弹层；页码可输入跳转（Enter 跳转、Esc 还原、越界自动夹取）；缩放可选适合宽度、适合页面、100%；「删除所选」只在选中批注时出现。阅读热力图和「导出批注 PDF」在「⋯」里；窗口变窄时，放不下的工具、翻页和缩放也收进「⋯」，菜单中有完整对应项。
- 结构化阅读工具行去掉常驻的说明标签，块数和联动说明收进 ⓘ，与 PDF 工具行同高。
- 新增沉浸阅读：点顶栏图标或按 `Ctrl+Shift+F`（macOS 为 `Command+Shift+F`）进入，顶栏和所有工具行隐藏，只留退出按钮；再按一次或按 `Esc` 退出。
- 新手引导已整体移除。旧欢迎文档上的笔记仍能正常打开。

### 修复

- 中文界面下，文库详情「AI 概览」的小标题显示为英文（Background、Key Findings 等）。现在按界面语言显示，切换语言立即生效，旧数据无需重新生成；概览的存储格式不变，MCP 和 Agent 读到的内容不受影响。AI 关键词只在全部已出现在文献关键词中时才在概览里省略。
- 翻译进度提示改为单独的 toast 加工具行底部细进度线，不再占用一行；「不自动关闭」的 toast 不会再一出现就消失。

### 验证

- `npx tsc --noEmit`、`npm run build` 通过；`npm test` 全部 1103 项通过（删除引导锚点测试 2 项，新增工具栏溢出与页码、沉浸模式、概览标题本地化、旧笔记目标兼容等 11 项）。
- 发版前经三方向独立审查与反驳复核，修复 9 类问题，详见[变更与验收记录](docs/changes/2026-11-17-p5-reader-toolbar.md)。本机无法启动开发版 Electron，阅读器新界面的桌面视觉验收待安装此版本后完成。

## [0.4.29] - 2026-11-17

### 变更

- 论文概览页重做：标题占整行（最多三行，悬停显示全文），下方显示作者、年份、期刊和所在文库；「进入阅读」是唯一主按钮。MinerU 解析、全文翻译和生成概览收进「处理」菜单，逐项显示完成、进行中或失败，翻译运行时可取消。
- 「AI 概览」卡片去掉重复的「概览」字样和说明文字，状态、关键词数、发现数和刷新按钮并入标题行。概览按背景、问题、方法、实验、发现、结论、局限分节显示，没有内容的节不显示；发现以列表呈现；分节标签支持方向键、Home 和 End。
- 文件卡改为紧凑列表，显示原始 PDF、译版 PDF、MinerU 结果和结构块数，每项可「在文件夹中显示」，缺失的项置灰。窗口宽 1200px 起文件卡在右侧，更窄时排在概览下方。
- 概览页和助手栏共用的概览组件改用主题令牌，深浅主题一致。

### 修复

- 没有概览缓存时显示模型配置状态：未配置概览模型时给出「模型设置」入口，不再无提示地失败；PDF 文本模式不再要求先有 MinerU 结构块才能生成。
- 「重新生成概览」先确认额度消耗，生成失败时保留原概览；确认期间关闭或切换文档，不会再执行旧操作。
- 旧概览缓存迁移与新结果保存改为串行写入，迟到的旧缓存不会覆盖新生成的概览。
- 阅读选区的 AI 提炼不再因概览模型未配置而被隐藏。
- 文库详情和概览页的引导锚点改用不同名称，避免指错位置。

### 验证

- `npx tsc --noEmit`、`npm run build` 通过；`npm test` 全部 1094 项通过，比 0.4.28 新增 46 项（分节解析、空状态、处理菜单状态与确认、缓存写入顺序、引导锚点、文件定位等）。
- 组件浏览器验收覆盖 1040×720 与 1920×1080、浅深主题、中英文及特殊状态。安装版桌面验收待安装此版本后完成：缓存重启恢复、真实模型生成与额度确认、MinerU 与翻译状态同步、文件夹定位。
- 详见[变更与验收记录](docs/changes/2026-11-17-p4-overview.md)。

## [0.4.28] - 2026-11-17

### 修复

- 已完整翻译的文献刚打开时，翻译卡显示「已加载缓存全文翻译 N 条」且进度条只到一半，要点一下「全文翻译」才显示 N/N。现在从缓存恢复时同时记录总数，直接显示完成；运行中且总数未知的任务才显示不确定进度，失败任务保留已完成部分。
- 「设置译版语言」弹窗背景透明（引用了未定义的主题变量）。现改用共享弹窗组件，深浅主题下都不透明，支持 `Esc` 和焦点管理；批量设置译版语言弹窗的表头一并修正。新增测试，扫描界面代码中所有 `--pq-*` 主题变量，确保都已定义。

### 新增

- 论文新增「论文语言」（BCP 47）和「引用键」字段；作者新增「单位」和 ORCID（含校验位校验，显示为 orcid.org 链接，悬停显示单位）。旧文库启动时自动补列，原有数据不变。
- BibTeX 导出优先使用填写的引用键，并导出论文语言；引用键为空时仍自动生成。CrossRef 识别和 Zotero 导入会补充论文语言、作者单位、ORCID 与 Citation Key，不覆盖已手填的内容。
- MCP `update_paper` 支持 `language`、`citationKey` 和 `authorDetails`（含单位和 ORCID），`authorDetails` 优先于 `authors`。

### 变更

- 文献详情面板重做：去掉装饰标题栏，标题旁放收藏和「⋯」菜单（在文件夹中显示、复制 DOI、复制引用 GB/T 7714／APA、复制 BibTeX、按 DOI 重新识别、加入或移出知识库、删除）；知识库、文档处理和进度三张卡合并为一条可点击的状态条，译版 PDF 操作并入其菜单；各分区可折叠，折叠状态重启后保留。
- 元数据编辑按文献类型分组显示字段；作者可逐行增删、拖拽排序、粘贴整串自动拆分；关键词和标签改为 chip 输入，标签可补全，分类支持多选。
- 保存前校验 DOI、年份、ISSN、URL、ORCID 和引用键，错误就地提示。
- 「按 DOI 重新识别」先显示逐字段差异，勾选的字段才会应用。标题、年份和 DOI 支持行内编辑。
- `Ctrl+S` 保存、`Esc` 取消；切换文献时若有未保存的修改，可选择保存、放弃或取消切换；不会重复提交保存。

### 验证

- `npx tsc --noEmit`、`npm run build` 通过；`npm test` 全部 1048 项通过，比 0.4.27 新增 30 项（翻译进度、主题变量、新字段迁移与往返、白名单一致、BibTeX 引用键、元数据校验、备份恢复、编辑草稿与差异预览等）。
- 安装版桌面验收待安装此版本后完成：深浅主题下的详情面板与弹窗、翻译进度、作者元数据编辑、未保存切换、重新识别差异预览、保存后重启持久化。
- 详见[变更与验收记录](docs/changes/2026-11-17-p3-details-metadata.md)。

## [0.4.27] - 2026-11-16

### 修复

- 右键菜单「打开 MinerU 结果文件夹」在解析结果保存在 PDF 同目录时显示「未找到」（0.4.26 引入）。现与 Markdown 项合并为「在文件夹中显示 MinerU 结果」：优先定位 `full.md`，没有时定位 `content_list_v2.json`、`content_list.json` 或 `middle.json`；同时检查 MinerU 缓存目录和 PDF 同目录（后者需启用「自动加载同目录 JSON」）。
- 阅读进度和最近阅读时间写回文库，不再只存在本机浏览器存储；保存文库时不会用旧值覆盖更新的阅读记录。
- 桌面端从 Zotero 导入的文献保留来源为 Zotero，不再标记为本地导入。

### 新增

- 文库顶栏重做为单行：全选计数、带清除按钮的搜索（`Ctrl+F` 聚焦）、带数量角标的「筛选」、排序（新增「最近阅读」）、视图菜单（标题语言、阅读热力列、舒适／紧凑密度）、唯一主按钮「导入 PDF」和「⋯」（存储体检、刷新）。文库面板窄于 480px 时，视图选项并入「⋯」。
- 筛选弹层可组合：收藏、最近 30 天阅读、阅读状态（未读／在读／已读完）、出版年份范围、文献类型、标签（多选，任一匹配）、有 PDF、有译版 PDF、文件缺失、有概览、MinerU 已解析、来源。生效条件在第二行显示为可单独移除的标签，附「清除全部」和匹配数；筛选条件在重启后保留。
- 后端查询的 SQL 与 JS 对照实现同步支持上述条件，分页、总数和跨页全选与筛选结果一致；新增 `library_list_tags` 返回标签及文献数。附件相关筛选按需检查真实文件是否存在。

### 变更

- 「文献库已就绪」等状态文字改为 toast 提示，不再常驻占行。
- 共享菜单支持方向键、`Escape` 和焦点恢复；筛选弹层支持键盘操作并显示焦点样式。

### 验证

- `npx tsc --noEmit`、`npm run build` 通过；`npm test` 全部 1018 项通过，比 0.4.26 新增 21 项（筛选状态、SQL／JS 对照、附件检查、阅读进度写回、MinerU 结果定位等）。
- 安装版桌面验收待安装此版本后完成：资源管理器定位 MinerU 结果、组合筛选与跨页全选、重启后筛选恢复、阅读状态与最近阅读排序、浅深主题下的顶栏与弹层。
- 详见[变更与验收记录](docs/changes/2026-11-16-ui-p2-library-toolbar-filters.md)。

## [0.4.26] - 2026-11-16

### 修复

- 打开论文时自动从本地缓存显示已有概览，不再需要点「生成概览」。读取缓存不调用模型，不依赖「自动生成概览」开关或 API Key；正文尚未加载时，先显示文库侧已有的概览。
- 点击生成概览时先读缓存再检查模型配置；缺少配置时只提示，不再清空已显示的概览。
- 打开阅读器不再用空值覆盖文库详情里已缓存的概览。
- 「全选 + 批量操作」按当前知识库筛选解析文献，不再使用旧的筛选条件。

### 新增

- 文献右键菜单增加「打开所在位置」：在资源管理器中显示原始 PDF、译版 PDF、Markdown，打开 MinerU 结果文件夹，以及复制 PDF 路径。找不到的文件置灰。后端新增 `reveal_path`，只允许文库相关目录内的路径，且只定位、不执行文件。

### 变更

- 助手栏「新建会话 +」由实心黑块改为与相邻按钮一致的透明按钮，图标为主题色；发送按钮禁用态、推理强度按钮改用设计令牌。
- 其余 10 处黑底按钮（导出批注 PDF、进入阅读、加入问答、设置页操作等）统一为主题主按钮；结构化阅读显示模式选中态改为浅主题色。

### 验证

- `npm run build` 通过；`npm test` 全部 997 项通过，新增概览自动加载、文件位置解析和 `reveal_path` 越界拒绝等 20 项测试。
- 安装版桌面验收待安装此版本后完成：缓存概览直接显示、右键定位四类文件、日夜主题下的按钮观感。
- 详见[变更与验收记录](docs/changes/2026-11-16-ui-p0-p1-overview-cache-and-reveal.md)。

## [0.4.25] - 2026-11-12

### 新增

- 增加译版 PDF 单项语言设置、修改和清除入口；语言更新以附件 ID 定位，在数据库事务中校验预览原值，并同步已存在的资产绑定语言，不重写 PDF 或附件关系。
- 增加批量译版语言预览和事务保存；新增译版时可确认语言，翻译目标语言只作为有效的默认候选，重复附件不会借附加动作修改既有语言。
- 增加语言标签规范化及事务回滚、附件路径与哈希保持的自动化回归；更新中英文 Release Notes 和用户手册。升级不会自动推断或回填已有译版语言。

### 验证

- `npm run build`：TypeScript 与 Vite 生产构建通过（使用仓库内隔离临时目录规避默认 Windows 临时目录权限错误）。
- `npm test`：977 项通过。译版附件专项测试覆盖事务原子性、预览冲突、非法语言标签和文件不变量。
- Windows 安装版和真实文库隔离验收仍需在 Release 安装后完成；现有数据不会被本次升级自动改写。

## [0.4.24] - 2026-11-12

### 修复

- 调整 PDF 分栏、窗口尺寸及重新激活页签后，重新计算适合宽度等适配比例；手动数字缩放保持不变，不重新加载文档。
- 对照初始同步等待 PDF.js 的 `pagesinit` 完成，避免页节点提前出现时消耗同步 token，随后被初始化恢复到第一页。

### 变更

- Release 仅构建和上传 Windows x64 安装包及更新元数据。macOS、Linux 等其他平台由用户自行从源码打包；作者精力有限，不承担维护和测试。保留历史资产和自行构建配置。
- 自动更新仅支持 Windows，设置页、中英文 README、用户手册与贡献指南同步维护范围。

### 验证

- `npm run check` 构建和全部 976 项测试通过；新增回归在修复前复现失败，修复后通过。
- 安装版 0.4.23 的译版直接对照已验证原文和译文可读，各 47 页；本次发现的两项缺陷已修复并纳入回归。0.4.24 安装后的桌面复验待用户更新后进行。
- 详见[变更与验收记录](docs/changes/2026-11-12-pdf-compare-resize-and-initial-sync.md)。

## [0.4.23] - 2026-11-12

### 修复

- PDF 对照的原版来源保持稳定，从译版进入对照、父组件重复渲染和调整分栏时不再反复重启同一原版加载任务。
- 两栏文件名、页数、错误和阅读状态按实际来源处理；缺少原版时明确显示不可用。
- 区分文档加载和页面绘制，页数未知时不显示虚假的 1/1；失败时展示文件名、错误和人工重试。
- 修复内存数据型 PDF 被空来源状态挡住，以及远页同步目标未挂载、不同页数文档同步越界及反馈循环问题。

### 验证

- 0.4.23 的 `npm run check` 类型检查、前端构建及全部 973 项测试通过。
- 真实组件链回归覆盖来源稳定、取消与迟到结果、左右失败隔离、人工重试、47/3 页文档双向同步、语言和长文件名。
- 最终安装版桌面验收待用户更新后继续；本地解包版启动在窗口出现前退出，中间诊断包截图不作为本版本通过证明。详见[变更记录](docs/changes/2026-11-12-pdf-compare-loading-and-source-state.md)。

## [0.4.20] - 2026-11-07

### 修复

- **备份恢复后 MinerU 解析结果读不出**：导入时去掉包内 `default/`、`custom-xxxxxxxx/` 这一级目录，缓存直接装到阅读器查找的位置；源机生效的缓存根优先，同名缓存目录整目录跳过。
- **备份恢复后部分 PDF 找不到**：在源机打开过的文献，原文和译文曾被绑到不存在的原文件名。现在按附件 ID 改绑到包内文件，阅读历史同步改写；`stored_path` 含正斜杠或大小写不同也能匹配。
- **已用 0.4.19 恢复的数据自动修复**：升级后首次启动时一次性上移 MinerU 缓存目录，并找回标记为缺失的附件文件；只执行一次，不影响未导入过备份的数据。0.4.19 导出的 `.pqbackup` 无需重新导出，可直接重新导入。
- 恢复目录父级确有 junction 或符号链接（如 `Documents\BaiduSyncdisk`）时才解析为真实路径，不再直接拒绝；没有链接时保持用户所选路径文本，避免 Windows 8.3 短名被展开后附件路径与目录不一致。
- 不安全目录提示改为中文说明。
- 恢复摘要记录附件已恢复、未找回和包内缺失的数量；备份预览中附件类警告优先显示并附中文说明。
- 恢复后保留附件原文件名显示。

### 验证

- `npm run check` 构建通过，全部 944 项自动化测试通过；新增 8 项跨目录恢复回归测试。
- 用修复前的真实导出复现脚本重跑：全部附件可找回，MinerU 结果位于正确目录。
- 2026-11-07 桌面实测：0.4.20 导出的完整包导入同机另一库目录（`BaiduSyncdisk\paperq` → `Downloads\paperquay_pdf1`），恢复 225 个附件，0 未找回、0 包内缺失、无警告；RAG 数据库 8.6 GB 与 MinerU 缓存随包恢复。
- 未覆盖：MinerU 缓存内 `paper_reader_manifest.json` 的 `pdfPath` 未改写；跨机器迁移、低磁盘和断电强杀演练未做。

## [0.4.19] - 2026-11-06

### 变更

- **备份改为加密单文件**：支持导出和导入密码保护的 `.pqbackup`。
- **完整迁移包范围**：
  - 包含应用配置、API Key、文献库/笔记/RAG 数据库和 PDF；
  - 包含 Agent 记忆、Agent 会话历史、综述草稿和知识图谱关系；
  - 包含阅读器状态与批注、笔记 vault 和 MinerU 派生缓存。
- 按当前样本估算，完整包约 12.2 GiB。日常备份约 2.3 GiB，不含 RAG 数据库和 MinerU 缓存。密码无法找回。
- **WebDAV 迁移兼容性变更**：新版移除 WebDAV，不能读取旧远端备份。
- 如需保留旧 WebDAV 数据，升级前先用 PaperQuay 0.4.x 恢复到本地，再升级并导出 `.pqbackup`。
- 新版不会自动删除远端旧文件。确认无需保留后，请自行清理。

### 验证

- `npm run build` 与全部自动化测试通过；Windows x64 Electron 隔离构建及 MCP bundle 检查通过。
- 隔离 userData 桌面导出与密码解密预览通过；完整 stage/restart 与大包断电演练未在本次覆盖，详见 `docs/changes/2026-11-06-encrypted-backup-package.md`。

## [0.4.18] - 2026-11-05

### 修复

- 阅读器问答在首个有效回答前失败时保留用户问题、消息附件与历史，只移除本次空助手占位；不覆盖请求期间的新草稿、附件或会话选择。切换文档再返回后，旧请求不能修改新状态。
- 共用剪贴板按 Electron、浏览器 API、textarea 依次回退；写入全部失败会反馈错误，回退后恢复焦点与可恢复选区，笔记复制保持原有默认 trim 行为。

### 新增

- 阅读器侧栏与浮动问答支持逐条复制用户消息和助手原始内容；助手复制清理后的 Markdown / HTML 源码，保留公式、代码及原引用编号。流式复制取点击时快照，复制成功/失败提供中英文行内反馈，并隔离过期异步结果。

### 发行平台

- 自 0.4.18 起，正式 Release 只构建 Windows x64、Linux x64 和 macOS x64；停止发布 macOS arm64 安装包。历史版本资产保留。

### 验证

- 本地构建与全部 916 项测试通过；隔离 Electron 下 11 项失败场景、12 项复制交互、3 项真实 DOM 剪贴板回退通过，六张浅色/深色/窄栏/键盘/浮窗截图已审阅；最终桌面包隔离启动通过。
- 未覆写实测系统原生剪贴板，四个笔记界面未逐个点击；兼容入口行为与四个调用模块的构建类型检查通过。详见[失败修复记录](docs/changes/2026-11-05-reader-failed-answer-retains-message.md)及[复制功能记录](docs/changes/2026-11-05-reader-chat-copy-message.md)。

## [0.4.17] - 2026-11-03

### 修复

- **文库卡片在窄容器下标题消失**：卡片列原本用固定宽度，降级断点写成了 `max-[900px]` 视口媒体查询；而该区域宽度由三栏拖拽决定、与视口无关，把侧栏拉宽后断点永不命中，固定列吃掉 372~404px，445px 宽的列表里标题列只剩 41~73px，标题/作者/路径全部截断不可见、徽标被挤成竖排、卡片被撑到约 300px 高。改为容器查询按实际可用宽度四级降级，并禁止徽标内部折行；标题列恢复到 354px，卡片高度降到 165px。窗口缩到最小宽 1040 时原本必定塌陷并横向溢出，一并修好。详见[变更记录](docs/changes/2026-11-02-library-card-container-query.md)。
- **知识图谱标签在大图下不可读、窗口变化后不重排**：节点标签固定 9px 且全量绘制，191 个节点时互相重叠成噪声。改用数据驱动抽稀：总览只标注前 20% 的 hub（节点 ≤40 时全标），选中节点强制标注，放大到 1.15 倍后恢复全部标签；同时用 `ResizeObserver` 在容器尺寸变化时同步画布并在用户未手动缩放时重新适配，画布内补上缩放/适配按钮与节点类型图例。
- **笔记工作区标题被遮挡与中英混排**：「图谱」切换按钮原为绝对定位浮层，直接压住笔记标题首行，改为文档流内工具条；编辑器里混着未翻译英文（`Saved`、`Backlinks`、`No backlinks`、`Template`、`Search`）改为按界面语言取值；中文正文底部原本显示「67 words」，改为按字数报「N 字」。同时合并了常驻的「已保存」与「保存」双入口。
- **设置面板结构问题**：「设置」作为眉标与大标题重复出现；同步间隔的输入框与「分钟」单位分处两列且原生上下箭头夹在中间；引用格式下拉框没有任何标签。已删除重复标题、把单位内嵌为后缀并隐藏原生 spinner、补齐标签并改为两列栅格。
- **阅读器「双栏对照」同名不同义**：顶部 PDF 布局与右侧文本区各有一个「双栏对照」，控制的是完全不同的东西。文本区改为「原文 + 译文」，PDF 布局改为「单栏 PDF / PDF 双栏」。
- **Agent 破坏性操作没有确认**：「清空历史记录」原本点击即删除全部会话、「删除单个会话」同样无确认，误点即丢数据。现均走确认框，清空后给出提示。
- **深色模式四处文字不可读**：阅读视图高亮、`BlockViewer` 两处计数徽标、`ToggleRow` 与 4 处亮色实心按钮（对比度原为 1.48~1.86:1）在深色下无法辨认，已随令牌迁移修正。

### 变更

- **设计令牌落地**：把 1181 处硬编码 Tailwind 调色板（`border-slate-200` 单独就有 197 处）替换为语义令牌，令牌引用由 902 处增至 2850 处；同时删除了 `index.css` 里用属性选择器强行把硬编码类改回令牌的 `.pq-saas-scope` 补丁层（86 行、40 条规则）——它让样式漂移在代码审查中完全不可见。实心按钮与深底浅字这类需要「亮底深字 / 深底浅字」反转的场景按兵不动，另建 9 个按钮级令牌处理。详见[变更记录](docs/changes/2026-11-02-ui-design-tokens.md)。
- **品牌色与语义色可区分了**：深色主题的品牌色原是 `#86a89f`（饱和度 16% 的灰绿），与浅色 `#0d9488` 不同色相也不同性格，现改为同色相的 `#2dd4bf`。更重要的是浅色下品牌色与「成功」色相只差 13°、亮度饱和度几乎相同，导致文库卡片上「MinerU 已解析」与「RAG 已索引」两个徽标看起来是同一种绿；成功色已移到纯绿（142°），与品牌色拉开 30° 以上。
- **共享 UI 原语**：新增 `src/ui/` 下的反馈层与浮层原语——toast（含读屏播报）、全局长任务条、Dialog/ConfirmDialog、命令式确认宿主、右键菜单、命令面板。此前 11 个文件各自实现遮罩、6 处直接调 `window.confirm`、右键菜单有两套复制实现。现已统一：`window.confirm` 归零，菜单实现收口为 `src/ui/menu.tsx` 一处（图谱节点菜单因使用画布容器坐标系，登记为有意例外）。详见[变更记录](docs/changes/2026-11-02-ui-interaction-infrastructure.md)。
- **翻译与 RAG 索引接入任务条**：这两类长任务原本只在各自面板可见，切走标签页就看不到进度。翻译显示真实百分比并按 200ms 或 2% 变化节流写入；RAG 索引只有状态级事件，因此只显示不确定进度，不伪造百分比。
- **Agent 会话列表可辨识度**：会话标题原为单行截断，多条共享长前缀时无法区分。现支持搜索、按「今天/昨天/最近 7 天/更早」分组、标题两行显示，用量单位由 `tok` 改为「用量」。
- **阅读器状态收敛**：把布局与面板、QA 会话、笔记三组状态从 `Reader.tsx` 移入独立 store，`DocumentReaderTab` 的 props 由 62 个降到 11 个。bridge 注册表保留原实现未迁移——抽取后在真实桌面会触发 React #185 最大更新深度错误，按强耦合护栏保留现状语义。详见[变更记录](docs/changes/2026-11-03-reader-store-t8-report.md)。
- **键盘焦点可见**：此前 `focus-visible` 只在 3 个文件零散出现、CSS 中没有任何规则，用 Tab 走过控件没有视觉反馈。现补全局焦点环（accent 色 2px）。
- **删除死代码**：`LibrarySettingsDialog`（无任何引用，其 13 个设置字段已全部迁入统一设置面板）与 `PdfAnnotationWorkspace`（806 行，功能已由阅读器的行内批注取代）。

### 新增

- **命令面板**：`Ctrl/Cmd+K` 打开，可搜索并执行导航、标签、设置、主题、打开 PDF 等操作；同时建立快捷键注册表，支持 `Ctrl/Cmd+W` 关闭标签、`Ctrl/Cmd+,` 打开设置。
- **设计规范**：新增 `docs/ui-design-system.md`，记录令牌表（浅/深两套取值）、组件约定、浮层与菜单清单、六条禁止项与已知对比度约束，后续新增界面按此审查。

### 验证

- 前端构建通过；全部 901 项测试通过（较 0.4.16 新增 36 项，覆盖命令注册表、确认宿主、背景任务与阅读器各 store）。
- 已实机验证：文库卡片三档容器宽度、图谱抽稀与放大后全标、笔记与设置的改动、三个模态的 Esc/焦点陷阱/滚动锁、三处右键菜单、翻译接入任务条、命令面板与焦点环的键盘操作。
- **未逐项手工回归阅读器四项核心流程**（RAG 问答、笔记保存、译文切换、侧栏拖动）——本次阅读器 store 重构直接涉及前三项的状态归属；已确认构建后能打开文献、PDF 与结构化正文、问答侧栏渲染正常。打标签前没有在干净安装版上完成完整桌面手工回归，安装包由 `app-v0.4.17` Release 工作流构建。

## [0.4.16] - 2026-11-01

### 修复

- **阅读界面拖拽松手后宽度仍跟随鼠标**：问答侧栏的 HTML 回答渲染在 `iframe` 内，拖动中把鼠标移到 `iframe` 上松开时父窗口收不到 `pointerup`，侧栏宽度会一直跟随鼠标，无法固定。分隔条改用 Pointer Capture 让 `pointerup` 必定送达，并补上 `pointercancel`、`lostpointercapture`、窗口失焦与「左键已松开」四路兜底；拖动期间关闭宽度过渡，松手后不再滑动。PDF / 翻译分栏与浮动问答面板同样处理。详见[变更记录](docs/changes/2026-11-01-reader-drag-resize-stuck.md)。

### 变更

- **拖拽尺寸只在松手后写盘**：助手侧栏宽度与 PDF 分栏比例不再在拖动过程中每帧写 `localStorage`，改为拖拽结束写一次；双击分隔条重置布局仍会持久化。

### 验证

- 前端构建通过；全部 865 项测试通过（含 4 项新增的分隔条拖拽用例）。打标签前没有在干净安装版上完成桌面手工回归。安装包由 `app-v0.4.16` Release 工作流构建。

## [0.4.15] - 2026-10-27

### 修复

- **hybrid 文献卡停在「RAG 待索引」**：MinerU 索引已经完成时，中断的 `pdf-text` 半成品仍会让整篇显示待索引。文献库重建此前只补 MinerU，角标不会变。手动和批量重建现在会读取 PDF 文本并补齐 `pdf-text`。详见[变更记录](docs/changes/2026-10-27-rag-pending-pdf-text.md)。

### 验证

- 已用本机库核对：该文献 MinerU 为 ready，`pdf-text` 停在 pending 48/178，全库仅此一篇。打标签前没有重跑完整测试，也没有在干净安装版上完成桌面手工回归。安装包由 `app-v0.4.15` Release 工作流构建。

## [0.4.14] - 2026-10-26

### 新增

- **文献级 RAG 索引开关**：详情、右键和批量栏可以把单篇或一批文献移出本地知识库。移出删除该文献已有索引，保留 PDF、解析结果和笔记；重新加入后不自动重建，需要再手动或批量建立索引。阅读器问答和 Agent 单篇上下文仍回退全文。列表可按全部 / 已加入 / 已排除筛选。MCP `search_papers` 与 `get_paper_details` 返回 `ragEnabled`。详见[变更记录](docs/changes/2026-10-26-paper-rag-index-opt-out.md)。

### 验证

- 前端构建通过；全部 861 项测试通过。打标签前没有在干净安装版上完成桌面手工回归。安装包由 `app-v0.4.14` Release 工作流构建。

## [0.4.13] - 2026-10-13

### 修复

- **MCP `update_note` 契约对齐**：描述与文档不再称「清空富文本 JSON、由编辑器重建」，改为写入边界重建 `contentJson`（已知锚点与唯一匹配的引用恢复为专用节点），风险提示收窄到无法从 Markdown 重建的摘录卡锚点块与需保留格式的引用/表格；同时补回未声明的 `pageKind` 参数（8 值白名单，与 `create_note` 及内置 Agent 对齐），并新增契约测试。详见[变更记录](docs/changes/2026-10-13-mcp-update-note-contract-alignment.md)。

## [0.4.12] - 2026-10-13

### 修复

- **MCP 写护栏把自身误判为桌面端**：以官方推荐方式（`PaperQuay.exe` + `ELECTRON_RUN_AS_NODE=1`）启动的 MCP 服务进程映像名同为 `PaperQuay.exe`；桌面端关闭后运行标记被移除，护栏回退到 `tasklist` 映像名匹配时会命中 MCP 进程自身，导致全部写工具恒被拒绝。现在 Windows 下按 CSV 输出解析 PID、排除自身，并对剩余同名进程用命令行区分（入口含 `paperquay-mcp` 的 MCP 进程不视为桌面端）；Linux/macOS 的 `pgrep` 结果同样排除自身 PID，且 MCP 入口启动时改写 `process.title` 使 `pgrep -x PaperQuay` 天然不匹配。桌面端运行中的拒绝语义、检测失败时的保守拒绝方向均不变。

### 验证

- 前端构建通过；全部 854 项测试通过（含 8 项新增的护栏进程过滤注入式测试，覆盖仅自身进程、自身+真桌面端、自身+其他 MCP 客户端、无进程、检测失败及 pgrep 各分支）。本机真实调用 `detectDesktopAppRunning()` 在桌面端关闭时返回 `false`。详见[变更记录](docs/changes/2026-10-13-mcp-write-guard-self-match.md)。

## [0.4.11] - 2026-10-12

### 修复

- **安装版 MCP 缺少 sqlite-vec**：0.4.10 的 `resources/paperquay-mcp/` 只有 `server.cjs` 和 wasm，官方入口启动时报 `Cannot find module 'sqlite-vec'`。electron-builder 会丢弃 extraResources 源目录下名为 `node_modules` 的子目录；现改为单独复制该目录，并在打包后检查当前平台的 `vec0` 扩展。覆盖升级不再需要手工补目录。

### 验证

- 前端构建通过；全部 846 项测试通过。Windows x64 目录包的 `resources/paperquay-mcp/node_modules` 含 `sqlite-vec` 与 `sqlite-vec-windows-x64/vec0.dll`，打包后检查通过。正式安装包由 `app-v0.4.11` Release 工作流构建。详见[变更记录](docs/changes/2026-10-12-mcp-sqlite-vec-packaging.md)。

## [0.4.10] - 2026-10-12

### 新增

- **MCP 随安装包发布**：构建时把知识库服务打成 asar 外的 `resources/paperquay-mcp/`。安装版用应用自带的 Electron 加 `ELECTRON_RUN_AS_NODE=1` 启动，不需要另装 Node.js。设置页「MCP 服务」可复制 Proma、Claude 和 Codex 配置，并带上当前 `--data-dir`。
- **附加与移除翻译版 PDF**：MCP 新增 `attach_translated_pdf` 和 `remove_translated_pdf`，与桌面端共用同一套附件实现。同一文献只保留一份翻译版；页数与原版不一致时返回警告，不拒绝附加。

### 修复

- **设置页数字无法连续输入**：「上下文窗口」「最大输出」和「温度」改为本地草稿，失焦或回车后才归一化保存。切换预设会丢弃未提交的草稿。
- **Responses 完成态与工具调用 ID**：`completed` 映射为 `stop`，输出被 `max_output_tokens` 或 `max_tool_calls` 截断时映射为 `length`；`failed` / `cancelled` 会报出可诊断错误。非流式 function call 优先使用 `call_id`。

### 验证

- 前端构建通过；全部 844 项测试通过。打标签前没有在干净安装版上完成桌面手工回归。安装包由 Release 工作流构建。

## [0.4.9] - 2026-10-10

### 新增

- **综述覆盖与继续**：分别记录候选、摘要筛选、正文检索、重点摘段、引用及未解决问题；取消保留已完成工作和 checkpoint，继续沿用原范围，按实际 token 与耗时控制预算。
- **交付质量检查**：检查章节、正式段落与未完成输出；主动内容检查优先核验数字、比较、因果、条件及强研究空白，无效响应保持未知。
- **正文预算续取**：工具结果保持合法 JSON 与完整引用 token；长正文支持版本和 offset 绑定续取。RAG 采用确定性 topK 批次与来源去重，没有游标分页。

### 修复

- **范围与来源不一致**：统一有效文献范围，拒绝越界 ID；本地身份校验和引用注册先于结果交付，不隐式扩大所选范围。
- **回答渲染与流式终态**：四个 Markdown 入口保留单波浪号数值范围，公式内引用正确呈现；按 turn 隔离草稿，阻止排队更新覆盖终态，恢复入口不再展示工具前草稿。
- **阅读器连续引用定位**：页数绑定当前 PDF 生命周期，缓存激活同步页数，稳定同篇不同页的连续来源跳转。

### 验证

- 构建及全部 828 项测试通过；隔离桌面完成单篇问答、同篇不同页引用，以及 13 篇四节综述取消后继续，详见[变更记录](docs/changes/2026-10-09-agent-retrieval-rendering-delivery-quality.md)。
- 原 176 篇任务未原样复现，fixture 仅验证调度契约；摘段阅读不代表全文通读，交付检查不保证学术结论正确。

## [0.4.8] - 2026-10-09

### 调整

- **引用可直接查看来源**：正文编号及文末片段列表按本地来源身份生成，不再等待 AI 内容核验。支撑不足、冲突或核验不可用仍可查看有效来源；未知、歧义、伪造及未完成引用继续不可点击。
- **可选内容检查**：正常生成不调用核验模型；「检查内容」由用户主动触发，结果仅作为提示。来源可定位不等于事实已核实，笔记写入证据门禁保持独立。
- **推荐文献更易辨认**：共享提示要求给出实际题名、可用年份及具体相关性；片段列表补充本地作者、年份和刊物。内容明细与执行轨迹默认折叠。

### 验证

- 构建、全部 695 项测试及生产消息组件浏览器交互检查通过；Windows x64、Linux x64、macOS x64 / arm64 安装包构建与正式发布完成。
- 2026-10-09 用户提供实际回答截图并确认人工验证通过。截图显示正文与 13 条片段参考文献对应、文献元数据和展开片段，以及默认折叠的检查明细与执行轨迹；具体范围见[变更记录](docs/changes/2026-10-09-agent-local-citation-navigation.md)。

## [0.4.7] - 2026-10-09

### 新增

- **Agent 正文顺序编号与片段级参考文献**：每条回答按正文首次有效引用顺序显示连续编号，重复引用同一片段复用编号；文末完整列出已核验片段，同篇同页的不同片段保留各自条目，并支持展开长预览。

### 修复

- **正文、核验明细与跳转编号不一致**：三处共享回答级显示模型，原始引用身份和逐次核验门禁不变；未核验、失败和流式半 token 不生成可信数字链接。
- **片段定位降级不明确**：只定位唯一原结构块，失效或重复 block ID 明确降级为 PDF 页定位；缺失位置、越界页码和 PDF 不可用均提示原因，解析错误不妨碍可靠页定位。
- **引用核验运行事件保存失败**：补齐后端 `citation_verification` 事件类型，后续运行事件可正常保存。

### 验证

- 构建与全部 690 项测试通过；生产消息组件的编号、8 个同页片段回调、键盘及窄窗口交互检查通过。真实模型核验未产生成功绑定，后续桌面自动化受阻；完整桌面矩阵由用户在发布后继续测试，详见 `docs/changes/2026-10-09-agent-ordered-fragment-references.md`。

## [0.4.6] - 2026-10-09

### 修复

- **Agent 句子与引用证据不匹配**：模型改为复制本轮结构化引用 token，显示编号由 canonical citation 生成；逐个引用核验所在句子与来源，仅通过核验的引用可跳转。未知、歧义、元数据冲突及未验证引用保留原文并显示状态。
- **核验结果与会话恢复**：核验状态、原因和模型随消息保存，分叉及 checkpoint 恢复保留完整证据；支持使用当前模型重新核验，并记录运行和 token 用量。
- **检索材料与回答证据混淆**：底部已核验证据仅列正文实际通过的来源，其他检索材料单独折叠；历史数字引用保持未验证。

### 验证

- `npm run build` 与全部 678 项测试通过；2026-10-09 用户确认人工核验通过。默认二次模型核验会增加延迟和费用，模型判断仍须以原文为准。

## [0.4.5] - 2026-10-02

### 修复

- **Agent 引用文字与跳转目标不一致**：正文 `[n]` 旁模型手写的题名/页码可能与实际引用记录不符。现在每次运行经统一注册表分配全局唯一编号，重复编号不再静默取第一条，显式题名/页码冲突标记为引用不匹配并进入笔记门禁；正文提示词改为只写 `[n]`，不再手写引用元数据。
- **Agent 网络错误只显示 fetch failed 且重复出现**：模型连接失败现在保留安全诊断分类（网络/超时/取消及底层错误码，不含密钥），界面显示可操作的中文提示；同一失败在执行轨迹中只出现一条错误卡片。
- **首次打开 Agent 时思考强度被裁切**：Composer 工具栏改为按实际宽度换行的两组布局，模型选择、思考强度与发送按钮不再被横向滚动区域裁切；思考强度改用共享紧凑控件，支持方向键、Home/End、Esc 与视口内菜单定位。

### 维护

- **MCP 契约对齐**：服务版本随应用版本发布；移除 `get_paper_details` 未实现的 `pageKind` 参数，修复 `create_note` 重复 schema 字段；`paperquay_sync_from_zotero` 补充写入覆盖参数。
- **开发模式写入护栏**：桌面应用启动后维护运行标记（多实例感知），MCP 写入在开发模式下同样默认拒绝；状态无法确认时保守拒绝，`allowWhileAppRunning` 覆盖时返回明确警示。
- **仓库技能包**：新增知识检索、Zotero 选择性同步与文库管理三个 Agent 作业规范，笔记 skill 同步最新护栏说明；工具契约由测试与接入文档保持一致。

### 验证

- `npm run build` 与全部 658 项测试通过；Composer 响应式与引用跳转的桌面实测及 deepseek-flash 回归列为后续复验项，详见 `docs/changes/2026-10-02-agent-citation-network-ui-mcp-skills.md`。

## [0.4.4] - 2026-10-02

### 修复

- **笔记 Markdown 同步丢失公式**：vault 导出现在保留 Tiptap 行内公式和块级公式，并以 `$...$` / `$$...$$` 写入 Markdown，避免同步后公式内容消失。

## [0.4.3] - 2026-10-01

### 修复

- **笔记摘录卡和列表公式渲染**：引用摘录卡现在使用 KaTeX 渲染行内、块级及常见括号公式；旧笔记中嵌套在列表、引用块和组件内的公式会递归升级为 Tiptap 数学节点，并兼容部分 OCR 缺少结束 `$` 的公式文本。

## [0.4.2] - 2026-10-01

### 修复

- **笔记块公式编号渲染失败**：块级公式启用 KaTeX display mode，包含 `\\tag{}` 的 `$$...$$` 公式不再回退显示为红色 LaTeX 原文；行内公式继续保持行内布局。

## [0.4.1] - 2026-10-01

### 修复

- **切换工作区后笔记操作浮层残留**：仅在笔记工作区激活时挂载块操作控件，避免刚打开应用或切换到阅读等模块时笔记功能选项出现在左上角。
- **笔记表格和公式显示为普通文本**：Markdown 解析器现在将表格、行内公式和块级公式转换为 Tiptap 节点，并兼容升级旧笔记中的纯文本 Markdown 内容。

## [0.4.0] - 2026-10-01

### 新增

- **Agent 能力路由与阶段卡**：支持自动路由及手动钉选引用核对、笔记蒸馏、图谱探索等能力；能力阶段、运行事件与 token 用量在工作区可见。
- **引用核对**：按抽取主张、检索证据、判定、报告四阶段核对，区分支持、部分支持、库内无证据和证据相反；否定项须经审批才写入工作记忆。
- **笔记蒸馏与图谱只读查询**：依据文献和笔记证据生成待审批草稿，限制无锚点摘录与证据不足的综述；Agent 可查询图谱邻域与关系建议。
- **回答证据与工作记忆契约**：本地绑定回答引用、按文献分组展示；L2/L3 写入上限 4,000 字符，提示词注入上限 1,200 字符。

### 修复

- 修复能力运行事件、执行轨迹终态、引用核对范围和无关引用、内部文献 ID 标题跳转、笔记切页标题状态与富文本引用保真。
- 修复笔记草稿的页面类型重试、来源截断和审批反馈，以及工作记忆容量满时的误报；优化普通问答的分类器调用条件。
- 修复开发模式下共享 Markdown 解析器的加载和图谱样式警告。

### 验证

- 当前仓库 Electron 开发版使用 `deepseek-flash` 完成问答、引用核对、笔记批准/拒绝落库、工作记忆及综述证据门回归；638 项测试通过。真正零检索片段和七篇以上引用展开尚无桌面 UI 实测，详见 `docs/changes/2026-10-01-agent-desktop-e2e-acceptance.md`。

## [0.3.3] - 2026-09-28

### 修复

- **Agent 模型菜单在回答开始后被窗口裁切**：会话开始后输入框贴在窗口底部，模型下拉仍向下展开，只露出标题，列表落到视口外。现在按按钮上下剩余空间决定展开方向，高度不超过该侧可用空间。
- **整理记忆与思考强度难以区分**：两者不再都是大脑方形图标。整理记忆改为档案盒图标加「整理记忆」文字按钮；思考强度改为仪表图标，并直接显示当前档位。

## [0.3.2] - 2026-09-27

### 修复

- **覆盖安装被误判「正在运行」**：electron-builder NSIS 安装器的 `CHECK_APP_RUNNING` 会检测安装目录下的所有进程，上次异常退出残留的无窗口子进程（renderer / gpu / utility / crashpad-handler，均为 PaperQuay.exe）会让安装器反复提示「正在运行」且无法自动关闭，只能借助第三方卸载工具。新增 `installer.nsh` 自定义 `customCheckAppRunning` 宏：检测到残留进程时自动强制结束并重试，均失败才提示手动处理；同时移除 `msi` 构建目标（与 NSIS 双体系混装会导致覆盖安装异常），Windows 仅发布 NSIS 安装包。
- **退出兜底加固**：`before-quit` 增加 3 秒强制退出兜底，避免后端资源（如 RAG worker 线程）关闭卡住时留下无窗口驻留进程。

## [0.3.1] - 2026-09-27

### 修复

- **安装版启动崩溃（打包漏掉共享解析器）**：electron-builder 的 `build.files` 未包含 `src/shared`，0.3.0 安装包的 `app.asar` 内缺少 `src/shared/markdownToTiptap.cjs`，主进程启动时 `electron/backend/noteVault.cjs` require 失败并抛出未捕获异常，窗口无法打开。白名单补入 `src/shared/**/*` 后重新打包，`app.asar` 内已包含该解析器；开发模式不受影响。

## [0.3.0] - 2026-09-26

### 新增

- **笔记语义检索（向量 + FTS5 + RRF 混合）**：复用阅读器 Embedding 配置与 RAG 基础设施，笔记在保存、导入、vault 回导后异步增量索引，软删除立即失效；内置 Agent 与外部 MCP 的笔记检索同时支持语义与关键词召回，返回 `retrievalMode` / `channels` 标明命中通道，未配置或服务异常时自动降级为关键词检索并给出提示。笔记工作区工具栏新增「重建笔记语义索引」入口，排队、完成、失败与最后错误可见。锚点、文献引用节点与原文快照属证据内容，不进入向量语料。
- **摘录提炼并排预览与多模态重识别**：提炼不再直接落库，先打开左右对照面板——左侧原始识别文本、右侧可编辑的标题与提炼正文，确认才写入，可随时取消；追加到已有摘录卡同样先预览，新锚点与新段落插入「💭 我的想法：」之前，已有锚点保持不变。预览内可用视觉模型重识别公式 / 表格区域（裁切原 PDF 区域图送入），模型不支持或调用、切片失败时自动回退纯文本；采用重识别结果的锚点标记 `aiEnhanced`，编辑器显示「AI 重识别」来源。
- **笔记聚合配方与系统页自动维护**：Agent 可按配方把摘录卡聚合为精读卡 / 概念页，要点逐条回链来源摘录卡，正文引用经 `[n]` 还原为真实文献引用节点；每次成功写入追加 `log` 记录日期、操作与涉及笔记，每累计 5 次成功写操作刷新 `index` / `overview` 导航页。系统页按内容标记判定归属，用户手改过的页面自动维护直接跳过，不覆盖手写内容。
- **体检报告接入 Agent 修复**：体检卡新增「让 Agent 修复」入口，一键打开 Agent 并预填修复指令；删除类问题默认只列清单，断链优先按已有 `noteId` 重挂，锚点与原文快照只可保真不可改写。
- **八种页面类型（page_kind）贯通全链路**：`notes.page_kind` 独立于来源语义 `type`，旧数据在打开数据库时幂等回填（`highlight → excerpt`、`ai-chat → qa`）；页面类型可在编辑器模板、笔记侧栏过滤、内置 Agent、MCP 写入 / 检索与 vault frontmatter 中传递，非法值直接被拒绝。
- **笔记 vault 自动同步**：已配置 vault 目录时，笔记工作区打开即静默同步一次；设置中提供默认关闭、15–60 分钟可调的定时同步（默认 30 分钟）。
- **笔记列表排序与批量整理**：列表支持按更新时间、创建时间、标题排序；选中多篇后可批量追加标签或移动文件夹，只组装 `tags` / `folderId` 补丁，正文、锚点与摘录快照不受影响。

### 优化

- **Markdown 往返保真**：新增共享 Markdown → Tiptap 解析器（`src/shared/markdownToTiptap.cjs`），vault 回导、MCP 笔记写入与编辑器兜底统一走该解析器，标题、段落、有序 / 无序列表、粗体、斜体、删除线、行内代码、代码块、引用块、`[[双链]]`、`#标签` 与锚点链接均可在往返中保留；只有 frontmatter / 上下文能确认的锚点 ID，以及唯一匹配本地文献的参考文献条目，才重建锚点与文献引用节点，未知值保留原文，不伪造锚点或 `paperId`。
- **双链按 ID 稳定解析**：`wikiLink` 节点同时保存 `noteId` 与标题快照，关系解析以 ID 优先、标题兜底；目标笔记改名后引用方无需重写正文也不会丢失链接，vault 导出仍写 Obsidian 兼容的 `[[标题]]` 并跟随新标题。
- **MCP 笔记检索提速**：`search_notes` 在 `notes_fts` 可用时改用 FTS5 trigram 查询（关键词按空白分组、AND 组合），保留 `paperId` / `pageKind` 过滤与稳定排序，短词、FTS 缺失或查询异常自动回退四字段 LIKE，旧数据库无需迁移。
- **引用样式进入设置体系**：笔记引用样式（GB/T 7714-2015 / APA 7 / IEEE）从独立 localStorage 键迁入阅读器设置，旧值一次性迁移后不再回读，异常时可保留恢复。

### 修复

- **vault 双侧修改不再静默覆盖**：同步以 frontmatter `updatedAt` 为主时钟（缺失时回退 mtime）；若文件内容与数据库在上次导出后都发生变化，原文件不再被覆盖，冲突内容写成 `--conflict-YYYYMMDD-HHmmss.md` 副本，数据库保留应用侧版本，同步结果显示冲突数量。
- **笔记双链改名不再丢关系**：目标笔记改名后，引用方再次保存不会再因旧标题匹配失败而丢失 `note_links` 关系；旧标题快照与按标题回退的解析行为保持不变。
- **摘录提炼不再污染原文快照**：公式、表格等区域的识别错误不再直接进入摘录卡——重识别失败时回退原始纯文本且不写入 `aiEnhanced`，已有锚点快照不被静默改写。

## [0.2.1] - 2026-09-25

### 修复

- **Markdown 表格内行内公式退化为字面 `$`**：表格单元格里写裸 LaTeX（如 `仅 T_i`）时，行内公式补全的候选串会跨过 `|` 单元格分隔符把相邻格内容一起吞下，补出的 `$` 因此分别落在两格里（`仅 $T_i | τ$ 预调度`）；remark-math 不会跨单元格配对，整行公式只剩字面 `$`，KaTeX 一个节点也不产出。`wrapInlineLatexSegments` 现在对表格行按单元格分别处理，`$` 不再跨格；非表格中含 `|` 的表达式（`A = |x| < 1`、`P(A | B) = 0.5`）行为不变。新增 `tests/markdownTableMath.test.ts` 7 例回归。

### 文档

- **新增中文用户手册 `docs/USER_MANUAL.zh-CN.md`**：面向使用者的完整手册，覆盖安装与首次启动、文献库、阅读器、笔记使用与维护（页面类型与模板、摘录卡、学术化引用、图谱与体检、vault 双向同步）、Agent 工作区、知识图谱、综述写作、本地 RAG、MCP 与外部 Agent 接入、数据备份与隐私、设置参考、更新与排障，附快捷键与常见问题两个附录。
- **README 与 MCP 接入指南同步笔记能力**：README 快速导航加入用户手册入口，笔记工作区 / 编辑器 / 摘录维护特性表补齐 v0.2.0 引入的页面类型模板、分类入库持久化、内联引用自动编号与 GB/T 7714-2015 / APA 7 / IEEE 样式、笔记写入工具与 Obsidian 兼容 vault 同步；`docs/MCP_AGENT_INTEGRATION.md` 补入 `list_note_tags` / `list_note_folders` 与「笔记维护工具（带运行护栏）」小节，说明写入语义约定与批量删除前的清单确认要求。

## [0.2.0] - 2026-09-24

### 笔记系统重构

- **内置 Agent 可直接读写笔记**：新增笔记只读工具与 `write_notes` 写工具，配独立审批卡——增删改经 diff 审批后才落库；论文、笔记、记忆写操作强制分轮进行。
- **MCP 笔记工具（供 Codex / DSH 等外部 Agent）**：Knowledge MCP 新增 `create_note` / `update_note` / `delete_note` / `list_note_tags` 及文件夹管理工具，复用写护栏（`PAPERQUAY_MCP_WRITE`、应用运行保护）；附 `skills/paperquay-notes/SKILL.md` Agent Skill 包，一键接入。
- **文件夹入库**：文件夹树从 `localStorage` 迁入 `note_folders` SQLite 表——重装不丢、可随 WebDAV 同步、MCP 可见。
- **Markdown vault 双向同步（兼容 Obsidian）**：指定目录后笔记导出为带 YAML frontmatter（`id` / `type` / `paperId` / `folder` / `tags` / `sources` / `anchors`）的 `.md`；在 Obsidian / VS Code 中编辑可回写，锚点 ID 往返不丢。Tiptap JSON 仍是唯一事实源。
- **学术化引用**：`paperReference` 内联节点以顺序编码 `[n]` 呈现（同一文献同号，编号实时派生不落盘），vault 导出自动附 GB/T 7714 参考文献列表。
- **提炼式摘录卡**：划词后点「AI 提炼为摘录卡」，两步 CoT 先清洗 OCR / 排版再忠实改写（不逐字）；来源锚点保真可跳回 PDF 原位；「追加到当前摘录卡」支持跨页多段累加，一卡多锚点。
- **笔记图谱 + 体检**：新图谱视图按文件夹 / 论文分组、展示 `[[双链]]` 边；体检 badge 汇总孤立笔记、断链、无标题 / 无标签、30 天未更新，点击高亮定位。
- **笔记宪章与模板**：`docs/notes-charter.md` 定义三条红线（Tiptap JSON 唯一事实源；锚点 ID 不可丢；提炼可自由、证据须保真）与 8 种页面类型；编辑器内置 11 个模板（含摘录卡）。

### 清理

- **移除旧版一次性 Agent 路径**：`runLegacyConversationalLibraryAgent` 及其计划生成链（约 800 行）、孤儿 IPC 命令、`agentLegacyMode` 设置键与 UI 开关全部删除；多轮 ReAct 循环成为唯一路径，保留并重命名了论文上下文路由器与取消机制。

## [0.1.55] - 2026-09-24

### 修复

- **公式红字（LaTeX 控制序列粘连）**：模型/OCR 生成的公式丢失反斜杠命令与后续字母之间的必需空格（如 `\pir^2`、`\Omegar`、`\sumT_{z,rotor_i}`、`\timesa_z`），未定义命令被 KaTeX 标红。新增 `normalizeGluedLatex` 清洗——按最长已知 LaTeX 控制词前缀拆分并补空格（双命令粘连如 `\alphabeta` 自动补回反斜杠），未知命令原样保留；新增 `remarkFixGluedLatex` 插件在 KaTeX 渲染前修复所有 math/inlineMath 节点，接入 Agent 回答、助手侧栏、MinerU 块渲染、重解析预览共四处渲染入口，同时接入 `normalizeRawLatexExpression` 覆盖公式直渲路径；Agent 系统提示补充 LaTeX 书写规则从源头约束。

## [0.1.54] - 2026-09-23

### 修复

- **Agent 回复被流式残影覆盖**：修复每次运行结束时 `finally` 无条件提交跨轮累积流式缓冲的 bug，最终答案不再被中间轮输出替换，取消标记与耗时 meta 恢复正确展示。
- **批量计划切换会话后“复活”重复写入**：执行/取消后的计划现在回写终态（已执行/已取消），会话恢复时不再重新激活；计划项从仅渲染前 4 项改为全量可见，消除“看不见却被执行”的审批盲区。
- **记忆审批卡可重复提交**：记忆写入成功后卡片锁定并显示终态，新增“拒绝”按钮，杜绝旧内容覆盖新记忆。
- **取消运行的双 run 竞态**：移除 500ms 强制清态，改为 controller 身份校验收尾，取消中按钮显示“正在取消”；legacy 执行路径接入 requestId 取消支持，取消按钮对所有执行模式生效。
- **后台运行被误判为“中断”**：切换会话后仍在运行的 run 不再触发虚假的中断恢复提示与脏写。
- **中断恢复对长运行必然失败**：流式 delta 不再逐 token 落库，恢复读取改为最新事件窗口；恢复消息序列双向清理孤儿 tool 消息，修复恢复后首发请求被 provider 拒绝的问题。

### 优化

- **Agent 流式性能**：消除每个 token 一次的 IPC + SQLite 写入 + trace 全量读回 + localStorage 全量序列化链路，长回答流式明显更流畅，运行事件表不再膨胀。
- **上下文压缩更可靠**：token 估算计入工具调用参数与附件 base64；视觉附件伪消息不再被误判为压缩边界；压缩后仍超限时自动强制压缩并重试一次；压缩请求支持取消。
- **工具错误自愈**：写工具失败与混合写（论文+记忆）不再硬终止运行，错误回喂模型由其分拆或解释；模型判断“无需变更”时返回空计划审批卡而非报错。
- **模型调用默认超时**：非流式 Agent 调用增加默认超时（决策 120s、计划生成 300s），provider 挂起不再只能手动取消。
- **对比调研上下文预算**：每篇论文正文配额按模型上下文窗口动态分配，分批加载消除大范围调研的内存峰值。
- **界面细节**：图表预览遮罩改为 portal 全屏覆盖；长 URL/代码/表格不再横向溢出；折叠侧栏可滚动访问全部会话；思考强度菜单限高。

## [0.1.53] - 2026-09-23

### 修复

- **文库选择“所有文献”分类时文献列表为空（0篇）**：修复文库底层 SQL 查询筛选 `buildLibraryFilter` 对系统分类 `system-all`（`systemKey === 'all'`）未独立处理、误入自定义多级分类导致在 `paper_categories` 过滤为空的 bug；同时支持系统分类 ID 与别名兼容匹配，恢复“所有文献”视图及全选操作下的全库文献正确展示。

## [0.1.52] - 2026-09-23

### 新增

- **PDF 目录侧栏与章节快速导航**：PDF 阅读器新增原生目录侧栏，支持树状折叠、关键词筛选及当前阅读页章节自动高亮；文档缺少原生 PDF 目录时，自动基于轻量 MinerU 章节索引即时生成层级目录树。
- **RAG 原生切片上下文与证据抽屉**：RAG 检索证据卡片新增「查看切片上下文」，在抽屉中直观浏览同文档同来源的前后邻居切片、原文章节路径与完整正文；底层 RAG 存储与服务直接支持按切片 ID 扩展前后上下文窗口。
- **文库跨页全选当前筛选结果**：文献列表支持一键全选当前筛选条件下的全部文献（即使跨越多页），冻结操作快照并支持批量移动分类、批量打标签或导出。

### 优化

- **超长解析文档分段与渐进可用**：Worker 中 MinerU JSON 解析重构为「元数据、章节索引、正文分段」分离；章节索引到达后目录立即可用，首批分段（前 25 页）到达即刻渲染正文，极大缩短超长大文件阅读等待时间。
- **全局内存预算按字节计量与对象生命周期管理**：新增 `ByteBudgetLruCache`，对 PDF.js 文档对象、MinerU 解析结构块、切片图像与缩略图按预估字节统一管控；支持引用借用保护，超额淘汰时安全销毁闲置对象并释放底册内存。
- **文库 SQL 级分页与增量更新**：文库查询从全量内存过滤迁移为底层 SQL 级多条件筛选、排序与分页，大幅降低万级文献下的内存占用与首屏加载延迟；单篇文献元数据保存改为单行精准更新，消除大事务重写风险。
- **RAG 独立 Worker 执行隔离**：RAG 切片提取、向量检索与耗时计算移入后台独立 Worker 执行，保障 Electron 主进程及 UI 交互流畅响应，并原生接入取消信号支持。

### 修复

- **嵌入向量孤立代理字符（Surrogates）被拒**：清理文本分块中的孤立代理字符（UTF-16 Unpaired Surrogates），防止 OpenAI / 兼容端点报错 `400 Invalid UTF-8` 导致索引中断。
- **文库 RAG 状态角标误报**：解绑文献列表中 RAG 状态徽标与 MinerU 检测状态的错误联动，真实反映知识库切片就绪情况。


## [0.1.51] - 2026-09-21

### 修复

- **笔记引用点击后无法跳转到原文位置**：笔记摘录卡片的页码按钮（如 `P20`）与参考文献位置芯片点击后只能打开文献、不滚动到对应位置。根因是锚点的 `blockId` / `pageIndex` 在持久化时被字段白名单丢弃（润色生成的锚点只带这两个位置字段、不带 `pdfLocation`），跳转时位置信息为空，阅读器只能提示「该引用没有绑定 PDF 位置」。现落库保留位置字段，并为历史笔记补上实时还原：显式字段 → 锚点 id 编码（`note-polish:<paperId>:mineru:page-20-block-3:0`）→ 页码标签 `P20`，旧笔记无需迁移。
- **无结构块文献的跳转挂起**：文献没有 MinerU 结构块时，跳转请求会一直等待而永不执行；现按「精确块 → 同页正文块 → 整页高亮」逐级降级，确实没有位置时才给出提示。

## [0.1.50] - 2026-09-21

### 新增

- **笔记参考文献**：工具栏、斜杠命令和 `@` 均可插入文献引用；点击打开对应论文，带页/块位置时可跳到原文。右侧栏与文末列表从笔记内容实时派生编号列表，不落库。

### 修复

- **笔记 AI 润色检索键不一致**：索引使用裸 `paper.id`，查询却带 `native-library:` 前缀，导致已索引文献也检索为空。现同时查询两种键，证据按全局相关度取 top 8；embedding 维度不匹配或模型未返回引用时给出明确提示。润色范围默认改为「笔记关联文献」。

### 优化

- **长文档阅读窗口化**：学位论文、教材和长篇报告的双栏阅读不再把全部结构块、缩略图按钮和 PDF 页 overlay 主机挂进 DOM。右侧 MinerU 块按视口窗口化并卸载离屏 Markdown/KaTeX，缩略图列表虚拟化，PDF.js 关闭 eager `getPage`，仅观察当前页附近的 overlay 主机。

## [0.1.49] - 2026-09-21

### 新增

- **知识库 MCP 文库写入与分类管理工具（6 项）**：MCP 服务由 9 个只读/同步工具扩展为 15 个工具。新增 `import_pdfs`（批量导入本地 PDF，内容哈希查重，支持 copy/move/keep 与按名称自动建分类）、`list_categories`（分类树与文献计数）、`manage_category`（分类创建/重命名/移动/删除，含环检测与级联解绑）、`set_paper_categories`（批量调整分类归属，全量校验原子写入）、`update_paper`（元数据白名单更新）、`delete_papers`（批量删除，可选同时删除库内文件）。写入语义与桌面端 `libraryCommands` 完全一致。
- **写入安全护栏**：所有 MCP 写工具执行前自动检测 PaperQuay 桌面应用进程——桌面端以内存态整体落盘，运行中的外部写入会被静默覆盖，因此检测到运行时显式拒绝并提示关闭应用；可传 `allowWhileAppRunning: true` 强制覆盖；设环境变量 `PAPERQUAY_MCP_WRITE=off` 可将服务切换为全局只读。Zotero 同步纳入同一护栏。
- **MCP 读取增强**：`search_papers` 支持 `categoryId` 过滤（非系统分类含全部后代，支持系统分类语义）；`get_paper_details` 返回文献所属分类 ID 列表。

## [0.1.48] - 2026-09-17

### 修复

- **正文误变符号表**：普通 Markdown 与 OCR 正文不再自动重建符号表，保留段落、行内公式与原有表格结构。
- **PaddleOCR 任务状态不收敛**：由后端统一维护文献级任务与阶段进度，结果落盘后才发布成功；关闭再打开阅读标签页可恢复当前状态。补充响应正文下载超时、任务互斥和过期回调隔离，保留文献库已解析标记与自动索引。

### 优化

- **统一 AI 区块重析**：以原 PDF 对应区域的图片为主要依据，OCR 文本作为辅助；移除结构模式选择，显示实际切片与明确的仅文本回退。支持预览、保存和恢复原文，修复内容按解析版本隔离，仅影响本地阅读视图，不改写 OCR/RAG 源数据。

## [0.1.47] - 2026-09-16

### 修复

- **PaddleOCR-VL 提交成功却被误判为失败（报 `errorCode=undefined`）**：异步 Jobs API 的错误信封实际使用 `code` / `msg`（实测 401 返回 `{"traceId":"…","code":401,"msg":"Unauthorized"}`），而实现按官方**同步服务**文档的 `errorCode` / `errorMsg` 判定，`envelope.errorCode !== 0` 恒为真 —— 即使提交成功也会抛错并丢弃已经拿到的 `jobId`，导致该引擎完全不可用。现改为**以 `data.jobId` 是否存在判定成功**，不再依赖任何信封字段名；轮询与结果下载同步改造。
- **PaddleOCR-VL 错误信息改为可操作**：失败时输出 HTTP 状态、真实 `code`/`msg`、`traceId` 与原始响应片段，并按状态码给出定向提示（401 → Token 失效、404 → 地址填错、429 → 限流、5xx → 服务端），不再出现 `errorCode=undefined：unknown error` 这类无法定位的提示。
- **容忍从百度控制台整段粘贴 API URL**：控制台给出的是完整作业地址（`…/api/v2/ocr/jobs`），此前粘进 Base URL 会拼成双路径并返回 404；现自动剥离该后缀。

## [0.1.46] - 2026-09-16

### 新增

- **PaddleOCR-VL 1.6 结构识别引擎**：设置 →「文档解析」新增引擎选择器，可在 MinerU 与 PaddleOCR-VL 1.6（百度 AI Studio 云端异步 Jobs API）之间切换，阅读器、文献库与批量解析三条链路统一生效。适配层把 PaddleOCR-VL 输出**归一化成现有 MinerU 缓存契约**（`content_list_v2.json` + `images/` + `full.md`），因此结构阅读、图片渲染、PDF↔块几何联动、翻译、RAG 与缓存自愈全部零改动复用；`prunedResult` 的布局坐标与页尺寸映射为 `pdf` 坐标系 bbox，图注/表注并入紧邻视觉块，资产同时支持 Base64 与预签名 URL 并做图片魔数校验；超过 100 页自动切分合并，返回页数不足时显式报错而非静默丢页。
- **强制重新识别（忽略缓存）**：阅读器工具栏新增「重新解析（忽略缓存）」，概览页新增「重新识别」按钮，文献库解析动作不再无条件复用已有结果。重新识别前会把 `translations` / `summaries` / `images` 备份为 `*.bak-<时间戳>` 并清理上一次解析产物，成功后清理备份代、失败则保留以便回退 —— 译文按 `page-N-block-M` 索引，重新识别后顺序会变，不隔离会静默错配到别的段落。
- **解析缓存图片引用自愈**：新增后端命令 `repair_mineru_cache_images`，把所有指向不存在文件的图片引用重新指向实际存在的 `part_<N>_` 文件；幂等、按 mtime+size 记忆化、多候选或真缺失时不猜测。阅读器打开文档时自动自愈，设置 →「文档解析」另提供「修复图片引用」按钮可对全库执行一次扫描。

### 修复

- **超页文档拆分合并后全部图片失效（大量「没有找到对应的图片资源」）**：`mergeMineruParseResults` 假定 `content_list_v2.json` 是扁平 block 数组，但 MinerU v2（`vlm`）返回的是「页数组 + 每页块字典」（`[{ "0": block, … }, …]`），导致循环拿到一整页字典、图片改写从未执行；同时该逻辑只在块顶层查找 `img_path` / `image_source`，而实测 8955 条资产引用 100% 位于嵌套的 `content.image_source.path`，对 v2 产物从未生效。由于图片复制与 `full.md` 改写基于字符串、不依赖 JSON 形状，最终表现为图片被改名为 `part_N_`、Markdown 正确，唯独 JSON 引用未改。现改为结构保持地识别 flat / pages / dict 三种形状并递归改写任意深度的资源路径。全库对账：9 份超页文档共 **2859 条缺失引用 → 0**，其余 53 份未拆分文档不受影响。

## [0.1.45] - 2026-09-16

### 优化

- **知识库 MCP 服务重构为单次全局原生 KNN 检索**：`knowledgeMcpService.cjs` 彻底移除了原先 60 篇来源硬截断限制（`MAX_VECTOR_FANOUT_SOURCES = 60`）与基于 Node.js 内存循环的 60 次串行 SQL 查询；全面升级为单条 SQL 跨全库已就绪索引执行原生全局 KNN 向量相似度检索与 FTS5 BM25 融合召回，耗时由几十毫秒压缩至数毫秒，彻底消除了大规模知识库检索时的来源截断风险与 `truncated` 警告。
- **知识库检索相关 Skills 与集成文档全面对齐**：更新 `paperquay-knowledge-search` Skill 至 1.1.0，优化 Agent 问答工作流引导（泛化学术概念与方法问题可直接发起全库正文检索，无需强迫前置检索元数据）；向所有配置了 `paperquay` MCP 的 Proma 工作区（`ai`、`personal-web`、`aris-op` 等）同步最新版 Skill，并同步更新了各领域工作区（`cad-mcp`、`cair-thesis-template`、`ppt`、`proj-evtol-design-4` 等）中检索增强 Skill 的参数与能力说明。

## [0.1.44] - 2026-09-16

### 新增

- **全库单次原生 KNN 向量与 FTS5 混合检索**：底层 `ragStore` 移除单篇文献硬编码限制，单次 SQL 跨全库执行 KNN 距离计算与 FTS5 BM25 检索并由 RRF 融合排序，支持可选多文档范围过滤（`documentKeys`）；智能体 `rag_search` 工具全面升级为原生全局混合检索，当未指定 `paperIds` 时自动针对全库文献毫秒级召回证据切片并挂载学术引用。
- **检索与建库解耦异步化**：在智能体问答与检索链路中，未就绪文献调度后台异步索引，当前轮次立即可用已就绪切片或 FTS 关键词秒级返回，彻底杜绝 JIT 同步切块与 embedding 造成的交互卡死。

### 修复

- **智能体 Responses 协议流式工具调用解析缺失**：修复 `mergeResponsesChunks` 未拼装 `function_call` 事件流导致 Responses 模式下工具调用被吞的缺陷；补齐 `messagesToResponseInput` 中的 `type: 'message'` 规范契约字段，解决官方标准端点 400 校验错误。
- **Responses 协议智能自愈降级**：对不支持 `/v1/responses` 的上游端点（返回 404/405/400 等），自动优雅降级为 `/v1/chat/completions` 协议重试，避免将端点协议错误误判为“模型不支持工具”而盲目剥离 tools。
- **全链路中断信号（AbortSignal）打通与取消兜底**：在 Agent 工具执行上下文与底层 RAG、批量 Embedding 循环中全面接入 `signal` 中断检查，用户点击取消时立即停止计算与网络请求；前端增加 500ms 防御性超时恢复，彻底杜绝取消按钮无法生效与 UI 锁死问题。

## [0.1.43] - 2026-09-13

### 修复

- **文献库启动时全部文献卡在「MinerU 检测中」**：后端批量检查 IPC `paths_exist` 此前直接返回 `.map(pathExists)`，因 `pathExists` 为异步函数，返回值为未等待的 Promise 数组；Electron 结构化克隆无法序列化 Promise 导致响应挂起，渲染层调用永久等待，使全库文献永久显示检测中。现已改为 `Promise.all` 等待全部异步结果后返回真正的布尔数组，同时在前端取消分支补充状态回滚，确保任何退出路径状态收敛。
- **RAG 索引断续续跑陷入不动点死循环**：`ensurePreparedSourceIndexed` 此前采用「按已索引条数进行位置切片（`chunks.slice`）」假设前 N 个分块按序入库；若历史中断缺失的是低位分块，切片会导致重发已存在分块，数据库条数无法达到总数而永远停留在 `pending`，但向上返回完成。现新增 `listIndexedChunkIds` 与 `finalizeDocumentIndex`，改用分块 ID 差集精准计算真实缺口并补齐，循环结束后自动执行状态收敛与陈旧分块清理。
- **RAG 单篇与批量索引错误透传**：单篇右键索引入口增加异常捕获，在发生底层 IPC 异常时及时在状态栏反馈错误原因，消除“点击无反应”感知；批量索引记录首个失败原因并在汇总中提示。
- **文库全量文献接入 RAG 索引与状态池**：修复阅读器层此前仅将已打开 Tab 纳入索引候选，导致在文库主页时文献全量条目未注入、RAG 状态角标全部回退为“未索引”、设置面板统计显示为 0 且右键与批量索引无候选的问题。现已将文库全量文献注入条目池并实时同步 MinerU 解析状态。
- **超页大文件 MinerU 合并产物解析兼容**：超长学位论文（200~300+ 页）在 MinerU 多卷拆分合并后，`content_list_v2.json` 采用页面字典对象（`Array<Record<string, Block>>`）组织；原解析器误作为扁平单块处理导致文本提取全空（切块数为 0）并被静默跳过。现增加页面字典解包，完全恢复各页结构块与向量切块提取。
- **已就绪文献自动清理历史陈旧空壳失败记录**：部分文献主来源 `mineru-markdown` 已 100% 就绪，但因历史遗留的无数据 `pdf-text:failed` 记录未清除而被聚合状态误判为整体失败，且无法通过重建清除。现已增加数据库启动与索引就绪时的孤儿失败记录自愈清理。

## [0.1.42] - 2026-09-13

### 新增

- **知识库 MCP 服务升级为向量混合检索**：`search_knowledge_base` 在阅读器设置中配置了 Embedding API 时，自动将查询向量化，与 FTS5 全文检索双通道召回并经 RRF（Reciprocal Rank Fusion）融合排序，与桌面端应用内检索语义完全一致；新增 `mode` 参数（`auto` 默认 / `hybrid` / `keyword`），响应新增 `retrievalMode`、`embeddingModel` 与每条结果的 `channels` 命中来源标记；embedding 未配置、接口异常或维度不匹配时自动降级为关键词检索并在 `warning` 中说明，设 `PAPERQUAY_MCP_EMBEDDING=off` 可全局禁用向量通道。
- **RAG 手动索引触发与索引进度显示**：
  - 设置面板「本地 RAG 检索」新增知识库索引管理卡片：已索引 / 待索引 / 失败统计一目了然，支持「为未索引文献建立索引」「仅重建失败索引」两种批量强制索引，运行中带进度条并支持暂停 / 继续 / 取消；
  - 文献列表在 MinerU 角标旁新增 RAG 状态角标（已索引 / 索引中 / 未索引 / 失败），任何索引路径完成后自动刷新；
  - 文献右键菜单新增「建立/重建 RAG 索引」，单篇强制重试失败或未完成的索引（绕过失败冷却期，保留分块级断点续传，不重复消耗 embedding 额度）。

### 修复

- **Windows 下 MCP 知识库测试临时目录清理偶发 EPERM**：杀毒软件可能短暂持有句柄，清理逻辑改为重试后容忍失败，不再阻塞测试结果。

## [0.1.41] - 2026-09-09

### 修复

- **跨页合并表格后续分片渲染空错误卡片**：MinerU 云端会自动把跨页表格（如学位论文的多页注释表/符号表）合并进第一个分片，后续分片只留下没有表格内容与截图文件名的空壳块（资源路径退化为 `images/` 目录）。前端此前会把该目录当作图片文件请求后端读取，抛出 `Path is not a file` 并渲染为「没有找到对应的表格截图」错误卡片。现在资源路径提取会拒绝无文件名的目录路径，并将空壳表格块标记为首个合并分片的续块自动隐藏；PDF 侧点击后续页表格区域仍会正确定位到合并表格块。

## [0.1.40] - 2026-09-09

### 新增

- **MinerU 多 Key 自动轮换与故障切换调度**：
  - 设置界面升级：MinerU API Token 输入框升级为多行文本域，支持同时录入多个 Key（换行或逗号分隔），配备明文显隐切换按钮（眼睛图标）与实时识别状态徽章（如 `已识别 3 个 Key（轮换使用）`）；
  - Round-Robin 均衡调度：单篇与批量并发解析时自动按顺序轮流使用不同的 Key，均匀分摊并发限额与每日免费额度；
  - 自动故障切换（Failover）：当前 Key 遇到 401/403 鉴权失效、429 限流或额度/点数耗尽时，后台自动切换至下一个可用 Key 发起重试，最大化保障批量解析成功率。
- **超页大文件全自动无损拆分与产物精准合并**：
  - 智能页数预检：集成轻量纯 JS `pdf-lib`，解析前自动检测文档总页数；常规文档（<= 200 页）保持单卷直传解析，零额外开销；
  - 本地自动切片：当文档超过 200 页（如 300~500 页学位论文或专著）时，按每卷 150 页安全余量自动在后台切分成符合云端上限的分卷；
  - 精准多卷合并：自动合并各分卷的 `content_list_v2.json` 并校准 `page_idx` 偏移行重写，合并 `middle.json` 里的 `pdf_info`，按顺序拼接 `full.md`，对 `images/` 图片资源分配隔离命名空间并同步重映射图片相对路径；
  - 自动清理：合并完成后自动写入最终目标缓存，并静默删除临时切片 PDF 与中间解压文件，全流程对用户与前端完全透明。

### 优化

- **200 页限制友好拦截与错误转译**：主进程捕获云端 200 页超限报错时转译为清晰的中文说明与解决建议；批量解析单篇超限不阻塞批次中其他正常论文。
- **OCR Fallback 规避无效重试**：当发生 200 页限制时，直接终止重试，避免耗费时间进行无意义的 OCR 模式二次尝试。

## [0.1.39] - 2026-09-08

### 新增

- **Zotero 本地文献库选择性同步能力**：打破过去只能整体无差别导入全部分类与条目的限制；底层支持按分类精准提取、多字段条件检索（标题、作者、年份、DOI）与按指定 itemKey 挑选入库。
- **PaperQuay MCP 服务端 Zotero 工具链扩展**：在 `bin/paperquay-mcp.cjs` 与 `electron/mcp/knowledgeMcpService.cjs` 中新增 4 个标准 MCP 工具：
  - `zotero_list_collections`：支持自动探测本地 Zotero 数据目录并列出完整分类树与条目数；
  - `zotero_search_items`：支持条件模糊检索待同步文献并标明本地 PDF 附件状态；
  - `zotero_preview_sync`：导入前安全预检与差量比对，精确区分「可同步就绪」、「已存在自动去重跳过」与「缺少本地 PDF 附件」；
  - `paperquay_sync_from_zotero`：精准入库执行工具，支持自动同名分类创建/归属，本地 PDF 复制与 SQLite 并发安全事务写入。
- **Proma 专属联动技能与全工作区部署**：定制发布 `paperquay-zotero-sync` 专属技能，确立了「意图解析 ➔ 检索预检 ➔ Markdown 差量清单确认 ➔ 批准后精准入库」的高可靠人机交互 SOP；已同步覆盖部署至全部 31 个 Proma 生产工作区，并在 10 个既有学术检索技能中全面补全 Zotero 工具协作指南。

### 优化

- **Zotero 元数据解析深度补全**：扩充本地 SQLite 解析管线，完整提取并结构化 `authors` 列表、`doi`、`publication`、`abstractNote` 与 `url` 等学术字段，确保同步入库后的文献具备完备的检索与引用能力。
- **三层防重与文件哈希安全校验**：在比对与入库过程中严格执行 DOI 精确匹配、标题标准化比对与 PDF 内容 SHA-256 哈希校验，坚决杜绝重复文献入库。

## [0.1.38] - 2026-09-08

### 新增

- **不满意区块 AI 大模型重新识别与重构**：在 BlockViewer 结构块悬浮操作栏（「✨ AI 重析」）和右键菜单中支持对任意识别不满意的区块调用大模型进行二次重构与排版修复；支持下拉自由选择用户配置的任意大模型，并提供「智能排版纠错」、「表格/术语表结构化」、「数学公式提取」三种模式及补充指令输入。
- **无多余内容严格约束与双重防御剥离**：设计了极端严密的负向约束系统提示词（强制禁止任何问候、开场白、解释废话或代码块包裹），并在 Node.js 后端与渲染层配备双层防御性清洗机制，自动剔除思考标签（`<think>...</think>`）、外层代码块定界符与可能逃逸的前置/后置废话，确保输出 100% 纯净学术 Markdown。
- **重析结果实时对比与覆盖还原**：在交互式弹窗中提供 KaTeX 渲染预览与 Markdown 源码对比，确认后一键应用到当前区块，并在区块头部标示「AI 已修复」徽标；支持一键撤销并恢复原始 MinerU 识别。

### 修复

- **首字下沉（Drop Cap）伪上标与断裂自动修复**：针对学术论文常见的首字下沉排版（如段首大号 `U` 跨两行高度导致右侧文本被判定为偏高上标 `U<sup>RBAN ...</sup>` 或 `U^{RBAN ...}`），自动规约并还原为标准大小写词汇（如 `Urban`），同时修复单字母与大写词干之间空格截断缺陷，消除异常留白与错位换行。
- **术语表（Nomenclature）无框表格自动重构**：彻底解决学术论文无框术语表被版面分析误判为普通文本段落、因“去除软换行”而压平坍缩为整团乱码的问题；智能解耦变量符号与描述之间的字符粘连（如 `Bnumber` $\to$ `$B$` 与 `number`、`C_Bbattery` $\to$ `$C_B$` 与 `battery`、`mmass` $\to$ `$m$` 与 `mass`、`cchord` $\to$ `$c$` 与 `chord`），自动将其重构为排版优雅的两列 Markdown 变量定义表，数学符号自动以 KaTeX 矢量公式呈现。

## [0.1.37] - 2026-09-08

### 修复

- **交叉引用误判伪上标智能清洗**：解决 MinerU 及 OCR 版面模型在遇到紧随标点的交叉引用（如 `Table 8,`、`Fig. 2,`、`Eq. 3,`）时误触发文献引用先验而将正文编号打上 `<sup>` 的问题；全面覆盖 `Table`、`Figure`、`Equation`、`Section`、`Algorithm` 等科技文献交叉引用实体，自动将 `Table <sup>8</sup>` 或 Unicode 上标 `Table ⁸` 还原为标准正文编号 `Table 8`。
- **连续引用与标点空格自动修复**：支持串联交叉引用（如 `Table 8 and 9`、`Figure 2, 3, and 4`）的连续上标还原，并自动修复剥离上标后遗留的逗号与后续单词粘连缺失空格缺陷（如 `Table 8,while` 自动修正为 `Table 8, while`）。
- **全链路一致性保障**：清洗逻辑在 BlockViewer 渲染、全文检索、RAG 向量切片、AI 摘要与翻译管道中全局生效，保障学术论文阅读排版与检索质量。

## [0.1.36] - 2026-09-08

### 新增

- **PDF 原始区域切片（BBox Crop）回退机制**：BlockViewer 结构块（段落、公式、算法、表格等）在悬浮或激活时提供「原 PDF 切片」操作按钮，支持在识别排版与原版 PDF 高保真矢量切片之间一键自由切换，便于随时对照原版排版与细微常数。
- **公式解析失败原切片兜底**：当公式因 OCR 识别缺陷或语法错误导致 KaTeX 无法解析时，红色错误卡片中直接提供「查看原 PDF 切片」操作，并在下方内联展开高清原图，科研阅读与公式核对 100% 准确不中断。
- **右键上下文菜单集成**：在任意结构块上右键，菜单中新增「切换为原 PDF 切片 / 显示排版文本」快捷操作。
- **Retina 2x 高清离屏渲染与缓存**：基于 PDF.js 矢量画布实现 2.0x 高清离屏裁剪与轻量 LRU 内存缓存，小字号上下标清晰可见，且支持点击大图预览。

## [0.1.35] - 2026-09-08

### 修复

- **连字与伪上标自动清洗**：消除 MinerU 解析结果中因西文连字（`fi`、`fl`、`ff`、`ffi`、`ffl`）及标点误判产生的 `<sup>fi</sup>`、`<sup>fl</sup>`、`<sup>–</sup>`、`<sup>’</sup>` 等伪上标乱码，自动还原为完整英文单词与正规标点；在结构化展示、全文搜索、RAG 向量切片与 AI 翻译主链路统一生效，彻底避免词汇碎裂。
- **正规学术上标优雅渲染**：新增零依赖 `remarkSuperscriptPlugin` 插件，将 Markdown AST 中的 `<sup>` 与 `<sub>` 转换为标准的上标/下标语义节点，并配置自适应排版样式；彻底解决单位（如 $kg/m^2$）、引用标号（如 $^{[1-3]}$）、作者注记等无法渲染或直接暴露 HTML 原始标签的问题。
- **公式检测 HTML 标签保护**：行内公式扫描器增加对 HTML 标签的识别保护，杜绝因将 `<`、`>` 误判为数学操作符而将普通文本误包装为 LaTeX 公式（避免渲染出怪异的 `< sup > 2 < / sup >`）。
- **公式定界符防撞与多行排版**：修复相邻行内公式拼接时缺少分隔符导致粘连生成非法 `$$` 并引发 KaTeX 语法报错变红的问题；优化被识别为 `algorithm` 块的公式与代码注释按行分段排版，保持清晰的上下结构层次。

## [0.1.34] - 2026-09-08

### 新增

- AI 笔记润色：Tiptap 笔记编辑器支持润色选中文本或生成整篇笔记的结构化版本；结果先预览，用户确认后才替换或插入。
- 润色可选择仅优化文字、仅使用笔记关联文献或使用整个本地知识库。检索证据写入为可点击的文献锚点，可跳转到对应论文的页码或结构块。

### 修复

- 模型只能返回服务器分配的检索证据编号，无法伪造引用文献、页码或结构块位置；Embedding 未配置、索引缺失或检索失败时明确提示并降级为纯文本润色。
- 修复独立笔记工作区跳转 RAG 引用时遗漏结构块和页码定位字段的问题。

## [0.1.33] - 2026-09-07

### 新增

- 中文文献支持：中文文献免翻译——全文翻译在检测到正文以中文为主且目标语言为中文时自动跳过；标题翻译对中文标题直接采用原标题，不再占用翻译接口；语言检测排除日文假名，避免日文文献误入中文流程。
- 中文全文检索：本地 RAG 知识库的全文检索分词器从 unicode61 迁移到 trigram，中文关键词可按子串命中正文切片（旧版把整段中文当成单个词，中文检索完全失效）；旧版数据库启动时自动重建索引，环境不支持时安全回退；英文检索在 trigram 下退化为子串匹配，召回能力更高。
- 解析后自动入库：MinerU 解析完成（单篇/批量、新解析/缓存复用）后，自动将文献的 markdown 源后台纳入本地 RAG 索引，文献无需打开阅读器即可被知识库检索；未启用本地 RAG 或未配置 Embedding 服务时静默跳过。
- 中文文献元数据智能补全：Crossref/OpenAlex 对中文论文覆盖有限，新增 LLM 兑底提取——从文献首页文本抽取标题、作者、年份、期刊、DOI、摘要、关键词、卷号、期号、页码、ISSN 等字段，复用「论文概览」模型预设；导入对话框（手动点「自动补全」时）、批量「解析元数据」与单篇「解析元数据」对话框均在远程检索未命中时自动兑底，英文文献不会触发模型调用。

### 修复

- 批量标题翻译增加中文直填失败计数；LLM 元数据提取增加 60 秒超时与条目类型白名单校验；提取结果无任何有效字段时不再计入「已匹配」。

## [0.1.32] - 2026-09-06

### 新增

- 知识库 MCP stdio 服务：内置独立的标准 MCP stdio 知识库服务（`bin/paperquay-mcp.cjs`），提供给 Proma、Pi、Codex、Claude Code 等外部 Agent 免侵入直连调用。基于 `node:sqlite` 原生只读模式直连本地 SQLite 数据库（文献库、RAG 分块、笔记），无锁且无需桌面端持续运行即可查询；支持文献检索（`search_papers`）、单篇详情（`get_paper_details`）、RAG 知识库切片证据检索（`search_knowledge_base`，含页码与段落定位）、正文切片阅读（`read_paper_content`）与笔记搜索（`search_notes`）；在旧版数据库上具备动态列自适应与平滑向下兼容。
- 译文 PDF 统一文件夹管理：文库偏好设置新增「统一译文 PDF 存放文件夹」（默认存放在 `<storageDir>/translated-pdfs`，亦支持自定义外部独立路径）。附加 retainpdf 对照 PDF 时自动复制到统一目录集中管理；修改存储目录时自动平滑迁移已有译文，且安全策略保证不误删共享或外部文件，向前兼容旧版根目录文件。
- 学术元数据与常用引用扩展：文献数据模型扩展支持书籍（Book）、书籍章节（Book Section）、学位论文（Thesis / Dissertation）、研究报告（Report）、会议论文（Conference Paper）、预印本（Preprint）等常用学术类型；新增出版社、授予单位/高校、报告号、卷号、期号、页码、ISBN、ISSN 等标准引用字段；SQLite 数据库自动无损列迁移；详情面板支持类型选择与动态字段编辑及卡片展示；BibTeX 导出支持生成标准的 `@book`、`@techreport`、`@phdthesis`、`@incollection` 条目。

### 优化

- 安全写路径白名单自动将自定义译文 PDF 存储目录纳入允许范围，防止跨盘符写入被拦截。
- Zotero 导入自动继承并规范化原始条目类型（书籍、学位论文、报告等）。

## [0.1.31] - 2026-08-27

### 修复

- 修复应用启动卡顿数秒的问题：知识图谱在隐藏挂载时不再立即构建，改为切换到图谱工作区时才首次加载；图谱语义相似边不再全量读取 chunk 向量（实测 7550 条 × 4096 维阻塞主进程 6.4 秒），改为文档级平均向量缓存表 + 两两余弦，相似边计算降至毫秒级；旧库首次启动一次性回填缓存（约数秒，仅一次）。
- 修复语义相似边一直静默为空的隐藏 bug：node:sqlite 下 sqlite-vec 返回 float32 原始字节，旧解码逻辑永不成立导致相似边恒为空，现已正确解码为 Float32Array。
- 修复启动性能次要因素：`library_init` 不再每次启动全库 DELETE + 重插；MinerU 产物状态检查由每篇文献一次 IPC 改为单次批量 `paths_exist` 检查，并复用启动快照避免重复全量拉取。
- 修复 Agent 运行 token 统计：对比调研 Capability 的模型调用用量现在计入运行总量，且不再重复计数。

### 新增

- Agent 中断恢复交互改进：检测到中断运行后，恢复内容（含完整工具调用参数）回填到输入框，由你确认发送后继续，不再未经确认自动重跑；放弃恢复时中断运行明确标记为已取消。

### 优化

- Agent 后端加固：单轮消息限制 80 条 / 80 万字符，图片附件限制 4 张 / 8MB；后端 Agent 轮次支持取消；流式响应正确合并 token 用量；请求超时与手动取消信号正确组合。
- Agent 记忆 trace 日志按字节数（而非字符数）执行大小限制，多语言内容计量更准确。
- Agent 输入框工具栏中「整理 Agent 记忆」按钮改用 BrainCog 图标，与思考强度选择器的 Brain 图标区分开。

## [0.1.30] - 2026-08-27

### 新增

- Agent 升级为 ReAct 多轮工具调用循环：模型可自主多轮调用只读工具（文库搜索、单篇元数据、概览、RAG 检索、请求上下文、读图、读记忆）后综合回答；写操作仍生成计划走既有审批流程；单轮上限 8 轮防失控，工具报错可自我修正；设置页保留「旧版 Agent 模式」开关可临时切回。
- Agent 消息新增可折叠执行轨迹：逐轮展示工具调用、结果摘要与耗时，运行中实时显示当前轮次与正在执行的工具。
- 本地 RAG 混合检索：在向量检索之外新增 FTS5 关键词通道，两路结果按 RRF 融合，显著改善专有名词、型号、缩写等向量不敏感查询的命中；FTS5 不可用的环境自动降级为纯向量检索。
- Agent 长会话上下文压缩：接近模型上下文上限时自动在用户轮边界压缩历史为结构化进度摘要，已读论文、引用页码等产物轨迹跨压缩保留。
- Agent 三层记忆：运行事件自动写入本地 `agent-memory/trace` 日志（L1），主题事实（L2）与跨主题综合（L3）为人类可读可编辑的 Markdown；Agent 每轮自动携带 L2/L3 摘要，并可通过审批后的写记忆工具更新；设置页新增「Agent 记忆」管理区。
- Agent 运行可观测：每次运行的轮次、工具调用与 token 用量落库（agent_runs/agent_run_events）；输入框旁实时显示本次运行累计 token，会话列表显示各会话总用量。
- 会话恢复与分支：运行中断（关窗/崩溃）后重开会话可提示从最近完整轮次恢复；任意消息可「从此处分支」复制出新会话。
- 对比调研 Capability：对选中的多篇论文执行「改写问题 → 分解子题 → 逐题检索 → 综合成文」四阶段流水线，UI 显示阶段进度，可取消、可续跑。
- Agent 视觉上下文：RAG 命中论文图片/表格块时自动将图片（压缩至最长边 1568、单轮最多 4 张、共 8MB）随行人模型请求，引用区显示缩略图可放大；模型 preset 新增「支持视觉」开关，未开启时跳过并明确提示。

## [0.1.29] - 2026-08-26

### 修复

- 结构阅读器不再漏显 MinerU 图表：`chart` / `figure` 块统一按图片块渲染，本地截图正常加载，图注取自 `chart_caption`。
- 修复空图注表格把 `<table>` HTML 源码显示为文本的问题：图注提取改为严格字段提取，无图注时不再回退到完整表格内容，结构化表格仍正常渲染。
- 修复全文翻译输入被图片路径与表格 HTML 污染的问题：结构性资源字段不再进入文本提取与 Markdown 回退；无图注且无 OCR 正文的视觉块不再提交翻译。
- 历史翻译缓存中以 `images/` 资源路径开头的污染译文自动失效，下次全文翻译重新生成，无需手动清理缓存。

## [0.1.28] - 2026-08-26

### 新增

- 文库页支持多选文献：Ctrl/Cmd 点选、Shift 范围选择、行首复选框；多选时列表顶部出现批量工具栏，支持批量删除、移动分类、收藏，详情面板切换为批量摘要视图。
- 批量标题翻译：对多选文献按批量并发设置逐篇调用翻译模型，中文标题直接写入文献信息，默认跳过已有中文标题。
- 批量导出 Bib：多选文献可导出为合并的单个 .bib 文件，或每篇文献一个 .bib 文件；自动生成去重的 citation key，按期刊/会议/预印本启发式推断条目类型。
- 思考强度新增「最高（max）」档，阅读器侧栏问答的思考强度选择器在窄宽度下不再消失，菜单项显示当前档位。
- 设置页新增「测试 Embedding 连接」，成功显示向量维度与耗时，404 时明确提示该服务缺少 embeddings 端点。

### 修复

- 修复概览缓存在文库预览与阅读器之间不互通的问题：两处此前使用不同的缓存键算法，导致已生成的概览在打开文献时重复生成；现已统一缓存键并自动迁移旧缓存。
- Agent 问答在本地 RAG 检索失败时不再静默回退：与侧栏问答一致，回答下方会显示未命中提示与错误原因。

## [0.1.27] - 2026-08-26

### 新增

- 文献支持中英双语标题：可手工编辑或调用翻译模型一键生成中文标题，列表与详情页支持“中英 / 中文 / 原文”三种显示模式并持久化，中文标题可搜索。
- 本地文献可附加 retainpdf 翻译版 PDF，阅读器新增“PDF 对照”模式：左侧原版、右侧翻译版，按页码双向同步，可随时关闭联动；文献库和阅读器内均可附加、替换、移除。
- 翻译版 PDF 随 WebDAV 备份上传，跨设备恢复后自动修正存储路径。

## [0.1.26] - 2026-08-25

### 修复

- 修复知识图谱节点全部聚集在中心重叠的问题：布局此前在图谱页仍隐藏（容器尺寸为 0）时就已执行完毕，所有节点被压缩在极小区域且不再重算；现在布局会等图谱页可见后才执行，切换到图谱页时自动补算。
- 修复在"自定义关系"面板输入文字时图谱被销毁重建、画布变空白的问题。

### 变更

- 全局图谱布局引擎从内置 cose 更换为 fcose，参数经基准实验标定，密集图谱分布更均匀，大图布局速度提升约 20 倍。

## [0.1.25] - 2026-08-11

### 修复与增强

- 文献问答会话按论文持久化保存，重启后可恢复当前会话、历史对话和预设；切换标签页或退出时及时落盘，不再被空白"新对话"覆盖。
- 全文翻译结果在重启后可靠恢复，包括使用自定义 MinerU 缓存目录的场景；缓存改为串行原子写入，读写失败明确提示，不再静默丢失。
- WebDAV 备份可靠性显著提升：针对坚果云限制进行请求节流，支持 `Retry-After`、瞬时错误重试、流式上传、自适应超时、失败对象与服务端响应明细、进度反馈，以及异常后的临时快照清理。
- 综述 Word 导出支持可编辑 OMML 公式、中英文节标题、正确首行缩进、更完整的参考文献信息、缺图容错，并可把图片插入模型生成的相关正文位置。
- 综述生成任务不再因单项失败而中止队列；已完成章节保留，失败任务单独上报，全部排队任务处理后仍可继续生成。

## [0.1.24] - 2026-07-09

### 新增与增强

- 综述 Word 导出支持可编辑 OMML 公式、缺失图片容错、本地化节标题、480 twip 首行缩进、更完整参考文献信息，以及根据模型输出在正文中插图。
- 综述生成更稳健：单个写作任务失败不会中止整个队列，更多检索论文可参与深度 RAG 上下文。
- 知识图谱支持同步 Crossref 参考文献数据，只为文库内论文生成引用关系，并补充共同作者关系、边颜色图例、图谱导出、关系目标搜索和节点右键交互。
- MinerU 解析支持配置 API Base URL，便于使用本地部署的 MinerU；未配置时仍默认使用官方地址。
- 修改默认文献存储目录时，会迁移已有目录结构和附件路径到新位置。
- 阅读与笔记流程新增划词翻译高亮、本地文库导航栏拖动调整宽度、文献列表排序，并修复本地保存后误提示外部更新的问题。

## [0.1.23] - 2026-06-13

### 优化

- macOS 下使用系统左上角三色窗口按钮，并隐藏重复的自定义窗口控制按钮。
- 优化 PDF.js 生命周期清理，减少切换、关闭或重新打开 PDF 时的旧 worker / 渲染任务报错。
- Agent RAG 回答的引用标签支持点击跳转到对应论文的结构块或页面。
- 增加并明确 RAG Top-K 设置，用于控制发送给模型的最相近上下文块数量。
- 优化划词翻译和 PDF 段落翻译浮层，支持独立开关，并改进浮层位置以减少遮挡。
- 优化侧边栏问答输入、多会话问答和 Agent 交互体验。

## [0.1.22] - 2026-06-11

### 优化

- 优化 PDF 阅读体验，包括更轻的启动行为、论文阅读 tab 常驻，以及老旧 PDF 和解析段落交互的兼容处理。
- 划词翻译浮层和 PDF 段落译文浮层提供独立开关，并优化浮层位置以避让当前选区或点击段落。
- 优化 Agent 对话体验，包括流式回复滚动、计划操作按钮颜色，文献范围入口改为更直观的"选择文献"。
- 强化 Agent 的论文上下文能力，可根据论文 ID 加载 MinerU 解析内容或 PDF 文本，用于全文分析、对比和总结。
- 继续整理笔记和阅读器工作流，包括全局侧栏笔记行为，以及笔记锚点、划词和 PDF 翻译之间的交互。

## [0.1.21] - 2026-06-08

### 新增

- PDF 阅读模式下的段落译文浮层：点击 MinerU 解析后的段落时优先显示对应缓存译文，无缓存时可单独翻译该段。
- 段落译文和划词翻译浮层根据段落或选区的屏幕矩形避让，尽量不遮挡选中内容。
- 翻译工作流交互优化。

### 修复

- 修复 PDF 中加入笔记后的锚点高亮阻塞问题：保存到笔记的段落仍保留高亮提示，但不再影响后续划词、点击段落或触发翻译。
- PDF 左侧缩略图侧栏首次进入时默认收起，降低首屏加载压力。

## [0.1.8] - 2026-06-06

### 新增

- 文献详情面板新增阅读时间图，基于 PDF 阅读热力数据展示总阅读时长、活跃阅读区段和最后阅读时间。
- 文献列表阅读热力预览、阅读器热力进度和详情面板阅读时间图统一数据来源。

### 修复

- 修复发布说明中的中文乱码，中文 release notes 可正常阅读。

## [0.1.7] - 2026-06-06

### 变更（大规模重构）

- 项目围绕新的 Electron 桌面运行时、共享平台服务和更清晰的功能模块重新组织。
- 新增笔记工作区：文件夹组织、笔记元信息、标签、反向链接、大纲、右键菜单和更完整的编辑器控制。
- 笔记支持内联知识链接：wiki 风格笔记链接、论文引用、标签和笔记定位链接，可在相关内容之间快速跳转。
- 笔记与阅读器联动：笔记保留 PDF 来源定位，并可跳回对应阅读位置。
- 编辑体验升级：斜杠菜单、模板、组件块、图片粘贴/拖放、数学公式、表格、任务列表和类 Notion 的块控制。
- 同步刷新 Agent、Reader、Library、PDF 和共享 UI 流程，改进桌面集成和状态管理。

## [0.1.6] - 2026-05-19

### 新增

- 独立本地文库：PDF 导入、存储目录配置、自定义分类、标签、搜索、排序、收藏和阅读进度记录。
- 可选 Zotero 兼容：导入已有的分类、标签、元数据和本地 PDF 附件。
- 内置 PDF 阅读工作流：MinerU 结构化解析、块级联动定位、全文翻译、笔记和 AI 论文概览。
- 独立 Agent 工作区：对话历史、执行轨迹、工具调用卡片，以及元数据补全、打标签、分类、重命名等批量文献操作。
- 可配置 OpenAI 兼容模型，用于翻译、概览生成、问答和 Agent 任务；提供 Windows、macOS、Linux 桌面安装包。
- WebDAV 手动远程备份与增量恢复：SQLite 在线备份生成本地暂存副本，远端对象临时上传后原子切换，支持 latest 备份查看与设置页入口。

---

更早版本（0.1.1 ~ 0.1.5）的变更未单独成文，可从 [提交历史](https://github.com/Dongyurocket/PaperQuay/commits/main) 追溯。
