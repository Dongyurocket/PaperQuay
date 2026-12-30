# PaperQuay PDF 解析修复、同类缺陷治理与单核心 MCP + CLI 全量能力实施计划

**版本 3.0（Codex 两轮联合评审收敛定稿） · 2026-12-30 · 基线 `main` `f7801ae`（`v0.13.7`）**

> **当前状态**：已完成实施并随 `v0.14.0` 验收发布。
> **评审与核验来源**：
> 1. Swarm 4 路并行只读审阅 + 1 路独立交叉核验（对照 `v0.13.7` 源码、`AGENTS.md` 与 `docs/adr/ADR-0001~0006`）；
> 2. 桌面端 `localRag.ts` / `libraryRagIndexing.ts` / `useReaderRagIndexActions.ts`、`appSettingsContract.cjs`、`backupSources.cjs` 源码实核；
> 3. **Codex（`hualong-ai/gpt-6.3-astra`）两轮深度只读对抗审阅与逐项讨论收敛**（`plan-review-pdf-mcp-r1`、`plan-review-pdf-mcp-r2`），所有 P0/P1/P2 阻断项与剩余 10 项定稿边界均已闭环纳入本版本。

---

## 一、执行定位、已拍板决策与两大硬底线

### 1.1 核心问题总判定

| 审阅议题 | 判定结论 | 决定性代码证据 |
| :--- | :---: | :--- |
| **1. PDF 自动解析不好使** | **确认严重失效** | `v0.4.38`（`415ce9b`）懒加载重构后 `allKnownItems` 仅含已打开阅读标签页；启动扫描全库、本地导入、拖拽导入、Zotero 同步均不触发自动解析；仅手动打开标签页时顺带触发，且解析完不回刷已开阅读器与文库角标。 |
| **2. PDF 批量解析不好使** | **确认严重失效** | ① 设置页「启动 MinerU 批量解析」只扫 `allKnownItems`，未开标签页时静默空跑；② `Reader.tsx:384-385` 丢弃 `statusMessage`/`error`，缺 Token/空候选/报错零提示；③ 文献库多选批量栏无「批量 MinerU 解析」入口；④ `v0.10.0`（`4468314`）起 >200 页或合并产物 >2 MiB 的长文档返回 `deliveredByPath: true` 导致渲染层误判空结果并二次 OCR 重试必败。 |
| **3. 全仓是否存在同类问题** | **确认存在（10 项实锤 + 6 项隐患）** | 同源故障波及批量/自动生成概览、修复解析缓存图片引用（假成功）、设置页 RAG 候选快照一次性冻结、`ragAutoIndexAfterParse` 开关双向漂移、附件变更预览 4 重叠加缺陷、`mineruReferenceExtractor` `ENOENT`（连带破坏对比矩阵）、`preserveOriginalPath` 100% 死开关、笔记 Vault 自动同步被懒挂载阻断，以及**外部删除笔记直接 `closeTab()` 丢失未保存脏草稿**（Codex 复审新发现 `useExternalNoteSyncBridge.ts:252-260`）。 |
| **4. MCP 不能批量建立全文索引：代码缺失还是未更新？** | **代码本身缺失（主因）+ 存在升级分发断链（次因）** | ① **主因**：`v0.13.7` 注册的 **65 个 MCP 工具（32 RO + 33 W）**对比 App **256 条 IPC 命令**，完全没有建索引或解析工具；`set_papers_rag_enabled` 仅切标记、`import_pdfs` 仅入库文件、附件 `rebuild: true` 在无头 MCP 下因未注入 `pdfRebuildRunner` 恒返 `REBUILD_RUNNER_UNAVAILABLE`。② 仓库内打包产物一致（`mcp:doctor --ci` 9/9 PASS）。③ **次因/未来必现隐患**：`skills/` 未随安装包发布、AppImage 启动不刷新 `mcp-runtime`、设置页无版本/客户端巡检与一键同步。 |

### 1.2 桌面端当前默认索引行为核实（对齐基准）

实核 [localRag.ts](file:///c:/dev/PaperQuay/src/services/localRag.ts#L735-L1250)、[libraryRagIndexing.ts](file:///c:/dev/PaperQuay/src/features/reader/libraryRagIndexing.ts#L27-L92) 与 [useReaderRagIndexActions.ts](file:///c:/dev/PaperQuay/src/features/reader/useReaderRagIndexActions.ts#L118-L270)，**桌面端默认建索引仍会完整建立向量，采用两阶段渐进式流水线**：
1. **前提**：`localRagEnabled === true`、`ragSourceMode !== 'off'` 且已配置 `embeddingBaseUrl + embeddingModel + embeddingApiKey`。
2. **Phase 1（1–3 秒立即可搜）**：`ragIndexDocumentLexical` 写入 `rag_chunks` + CJK FTS5 词法索引并标记 `lexical_ready_at`，同时按 `content_hash` 复用已有向量（状态 `pending` / `lexical-ready`，关键词检索立即可用）。
3. **Phase 2（自动续跑向量嵌入至 `ready`）**：对剩余 `pendingChunks` 按 Provider 动态打包 + AIMD 并发调 Embedding API（`embedRagChunks` → `ragAttachChunkVectors` → `ragFinalizeDocumentIndex`）直至 `ready`；已有旧索引重算走 `rebuildSourceStaged`（暂存重建，不中断旧索引）。

### 1.3 已拍板决策（D1–D7，执行期严格遵循）

| 决策 | 确认结论 |
| :---: | :--- |
| **D1 · 实施范围与并行拓扑** | 全部 5 批次（Batch A/B/C/E/D）+ D7 CLI 全部落地；实际执行采用 **Gate 0（12 项契约冻结）→ Wave 1（4 轨并行）→ Merge 1（3 个微门禁）→ Wave 2（4 轨并行：D1~D4 + `pq` CLI）→ 渐进 Domain 合流 + Wave 3（Skills/文档/契约门禁）→ Final Gate**。 |
| **D2 · 批量建索引默认模式** | 对齐桌面端行为，`index_papers` / `pq index run` 默认 **`indexMode: 'auto'`**（不阉割向量）：已配可用 Embedding 时默认完整执行 Phase 1 FTS5 + Phase 2 向量嵌入；未配 Embedding（或旧 `enc:v1:` 不可解密）时返回清晰诊断，不静默降级，支持显式传 `'lexical'` 零费用仅建 FTS5 或 `'hybrid'` 强约束必须完成向量。 |
| **D3 · 安装包分发 `skills/` 与一键同步** | 随安装包打包 `skills/` → `resources/paperquay-skills`；外部客户端配置修改与 Skills 同步**仅在用户主动点击设置页「一键同步」时逐目标原子写入，且写前生成唯一 `.bak` 备份、失败不污损其他客户端**；Linux AppImage 启动期自动刷新 `<dataDir>/mcp-runtime`（含 `server.cjs`、`cli.cjs`、`ragWorker.cjs`、`pdfjs`）。 |
| **D4 · 全量能力补齐（零尾巴）** | P0 + P1 + 轻量 P2 + 放开的 3 项高权限能力（非密钥设置读写、批注/QA 写入、安全加密备份估算/导出）全部落地：基线 65 → 净增 40 → **最终 105 项统一操作（52 只读 + 53 写入）**，5 Resources/Templates，7 Prompts；仅保留 3 项明确非目标（见 §1.5）。 |
| **D5 · 归档与执行时机** | 终版计划归档至 `docs/plans/2026-12-30-pdf-parsing-similar-defects-and-mcp-parity-plan.md`，**当前仅归档不改源码**，待确认启动开发后再按 Gate 0 开始执行。 |
| **D6 · 外部 Agent 最大放权 + 两大底线** | 对外部 Agent 仅保留**两项不可逾越底线**（① 零明文密钥暴露/外泄；② 数据库与资产物理不损坏），在严格保留默认档兼容性的前提下，新增**自主并行档**（`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite: true`）并正式修订 ADR-0006，按三类写语义精细化放开并行写、一键启用/解冻与多余确认闸门。 |
| **D7 · 单核心、双全量入口（`pq` CLI + 全量 MCP）** | 抽取传输无关的 **Operation Catalog** + 共享核心服务，同时驱动**全量 MCP Server（105 工具，默认 `full`，可选 `core` profile）**与**全量 `pq` CLI（105 命令，`--json`/`--jsonl` 流式进度、无 MCP 超时、`SIGINT` 优雅取消）**；本轮必验平台为 **Windows（`pq.cmd` + 可选 HKCU PATH）+ Linux/AppImage（`pq` wrapper）**，macOS 单列为后续支持项。 |

### 1.4 两大硬底线与精确安全边界（Codex 复审闭环版）

#### 底线 1 · 零明文密钥读取/写入/暴露与防间接外泄
> 严格区分**可观察边界**与**执行路径边界**：

1. **可观察边界（100% 硬保证）**：任何 MCP 工具、CLI 命令、Resource、错误堆栈、日志、诊断输出或导出备份，**绝不返回或包含**明文密钥、密钥长度、前缀/末尾字符、掩码 Token（**必须彻底移除 `mineruCommands.cjs:1355-1362` 成功回包中的 `usedToken: maskToken(activeToken)`**）、`PaperQuay-secrets.key` 内容或任何可逆编码。运行状态仅允许暴露无敏三布尔：`configured`、`supported`、`migrationRequired`。
2. **执行路径边界（独立公开投影 + 端点防外泄）**：
   - 新增 `electron/shared/mcpSecretGuard.cjs`，提供**独立只读公开投影**与**版本化 `MCP_PUBLIC_SETTINGS_ALLOWLIST`**：不调用 `appSettings.cjs` 的 `getSecrets()`，不触发旧版密钥迁移（`appSettings.cjs:107-125`）；递归拒绝全部 `SECRET_KEYS`（`appSettingsContract.cjs:112-125`，含 `qaModelPresets`、`zoteroUserId` 等非 `*Key/*Token` 键，对 `qaModelPresets` 整字段拒绝而非试图删子键）；注：若旧版单文件 JSON 中仍混存历史明文，彻底物理零读取以桌面端已有的加密迁移为前提，计划明确该分层边界。
   - **防间接 Token 外泄**：`update_app_settings` 除拒绝全部 `SECRET_KEYS` 外，**同样禁止外部 Agent 改写任何携带凭证的外部服务端点 URL**（`*BaseUrl`、`*ApiUrl`、`*Endpoint`、`qaModelPresets`），防止篡改端点后诱发后台携带已存 Key/Token 外发；同时校验已存端点不含 userinfo / token query / fragment，执行 DNS/重定向/SSRF 校验，禁止向非官方端点发送云端 `mineruApiToken`。
3. **备份导出零密钥与加密容器底线**：
   - `export_backup` 在调用 `resolveReaderConfigSecrets()` **之前**分叉 `excludeSecretsForAgent: true`，彻底剔除 `normalizedConfig.secrets`、`secretsEncrypted`、全部 `SECRET_KEYS` 及 `renderer/local-storage.json`（含旧版 `paper-reader-secrets-v1`）。
   - **不降级为无密码明文包**：保留现有加密 `.pqbackup` 容器（`backupExport.cjs:245-255`），保护论文/笔记/批注/QA 等个人数据。密码传递严禁走明文 argv 或普通 MCP 参数：
     - **`pq backup export`（CLI）**：交互终端隐藏输入密码，或经 `--password-stdin` / 操作系统凭证引用传入；
     - **MCP `export_backup`**：仅接受操作系统凭证库中的 opaque `credentialRef`；若未配置安全凭证引用，明确返回 `SECURE_CREDENTIAL_REQUIRED`（引导通过 `pq backup export --password-stdin` 或桌面端执行），绝不降级为无密码归档；密码永不写日志/错误/历史。

#### 底线 2 · 数据库与文件系统物理不损坏
1. **SQLite 实体安全**：核心实体（文献、QA 会话等）写入仅允许 `UPSERT`（`ON CONFLICT (id) DO UPDATE`），严禁 `INSERT OR REPLACE`（防外键级联误删子表，ADR-0001）；所有笔记与批注（`notes.sqlite` `type IN ('highlight','area')`）统一走 `noteStore.cjs` 写服务，强制保留全部 `paperquay://anchor/<id>`、`noteAnchorBlock` 与 `noteAnchorLink`（ADR-0002）。
2. **冷恢复瞬间禁写与物理歧义保护**：`BACKUP_RESTORE_PENDING` 期间暂停全部 MCP/CLI 写入；`source_status = 'ambiguous'`（同篇多份未定主次原文）跳过并提示，防止盲写错误原文。
3. **文件系统原子性与跨库崩溃恢复**：
   - 所有触盘破坏性操作（`reclaim_storage`、`merge_duplicate_papers`、`export_backup`、`trigger_mineru_parse`）执行前均做 `lstat` + `realpath`（拒符号链接/Windows junction/路径逃逸/未登记外链/运行中任务）与受管归属核验；目标写入采用临时文件 + `wx` 防覆盖 + 原子替换；仅在确认 `.part` 归属本次作业时清理；分阶段记录完成项并逐项回报，可中断重放。
   - 跨 `library.sqlite` 与 `rag.sqlite` 的写流程采用**持久化跨进程租约 + Intent 状态机 + RAG 事务内 `fencing_token` 强制核验**（详见 §3.1），彻底消除双库非原子提交与过期进程晚到覆盖风险。

### 1.5 非权限工程约定、明确非目标与工程棘轮

- **非权限工程约定**（不限制 Agent 权限）：① 严格读写分离（`readOnlyHint: true` 并发直查，不阻塞只读客户端）；② 开发期测试/冒烟/doctor 隔离于 `.tmp-work/<runId>/` 与显式 `PAPERQUAY_DATA_DIR`（注：既有 `tests/ipcMcpRatchet.test.ts:25-26` 使用 `os.tmpdir()` 属历史单测边界，本计划所有新增测试统一落 `.tmp-work/` 并明确清理失败上报规则）；③ 后台解析完成热刷新 `DocumentReaderTab` 时严禁覆写译版 `activeAttachmentId`。
- **明确非目标（仅 3 项，无模糊尾巴）**：
  1. **RetainPDF 翻译操作**：维持与独立 `retainpdf` MCP 架构正交；
  2. **加密备份冷恢复/回滚与明文密钥配置**：冷恢复涉进程重启替换整库文件、明文密钥涉底线 1，维持桌面端独占；
  3. **Zotero 云端 API 写操作 & 本轮 macOS CLI 打包安装器**：本地 Zotero 同步与关联笔记已全覆盖；macOS CLI wrapper 因涉签名/公证/app bundle 路径单列为后续平台支持项。
- **仓库工程棘轮（Integrator 独占登记文件：`tsconfig.checkjs.json`、`tsconfig.tests.mjs.json`、`docs/typecheck-backlog.md`、`ipcAllowlist.cjs`、`ipcCommandManifest.cjs`、`ipcCommandRegistry.cjs`、`mcpTools.cjs`、`package.json`）**：
  - `tests/checkjsAllowlist.test.mjs`：所有新增 `.cjs` / `tests/**/*.mjs` 0-diagnostic 入表；
  - `tests/ipcMcpRatchet.test.ts`：保留默认档 `allowWhileAppRunning` 声明校验，扩展为 **Operation Catalog ↔ MCP ↔ CLI 三方 `operationId` 集合一致性校验**，并覆盖默认档与自主并行档双档行为；
  - `tests/skillsContract.test.mjs` & `tests/paperquaySkills.test.ts`：由工具名/Schema/读写分类全量核对替代弱前缀正则；
  - `tests/uiA11yI18n.test.ts` / `uiContrast.test.ts` / `uiDesignTokens.test.ts` / `windowMinWidth.test.mjs`。

---

## 二、问题全景根因清单（R1–R7 + S1–S10 + H1–H6）

### 2.1 PDF 自动解析与批量解析根因（R1–R7）

| 编号 | 级别 | 根因摘要 | 精确代码证据 | 完整修复设计（含 Codex 复审补强） |
| :---: | :---: | :--- | :--- | :--- |
| **R1** | **P0** | **`allKnownItems` 收缩回归**（`v0.4.38` `415ce9b`）：仅含已开阅读标签页，设置页批量解析与自动解析遗漏全库文献；`isCurrent()` 查 `currentItems.current` 存在修复陷阱 | `Reader.tsx:690-721`、`useReaderLibraryBatchActions.ts:116-131, 207-213, 786-801` | `handleBatchMineruParse` 支持显式 `paperIds?: string[]` 或按需 `listAllLibraryPapers` 构造全库候选；**每项任务绑定 `(paperId, sourceRevision, primaryAttachmentId)`**，开始前与落盘前各向库复核一次（替代脆弱的 `currentItems.current`），确保未开标签文献不被跳过且换附件/删文时安全中止该项。 |
| **R2** | **P0** | **导入路径未接入 `autoMineruParse` + 批进行中丢增量 + 退出丢队列** | `useImportFlow.ts:451-520, 696-775`、`Reader.tsx:1422-1425`、`useReaderLibraryBatchActions.ts:786-801` | 新增 `LIBRARY_PAPERS_IMPORTED_EVENT`（含 `{ eventId, paperIds, source }`，支持去重）；明确导入/合并/替换/删除/暂停/取消对队列的更新规则；应用启动与开关打开时始终基于数据库 `mineru_status !== 'parsed'` 重新扫描（弥补内存队列退出丢失），批进行中新增入 `pendingAutoPaperIdsRef` 于 `finally` 自动续跑。 |
| **R3** | **P0** | **`Reader.tsx` 丢弃 `statusMessage` 与 `error`**，界面“点了没反应” | `Reader.tsx:384-385`、`useReaderLibraryBatchActions.ts:106-143, 386-403`、`settingsPrimitives.tsx:459-461` | **以稳定任务状态为单一事实源**：`BatchProgressCard` 持久展示状态、错误、取消、重试与完成数；`Toast` 仅作短暂通知（解耦设置弹窗/路由切换生命周期）；缺 Token 时直接提示并引导定位 MinerU 设置分区。 |
| **R4** | **P0** | **长文档 `deliveredByPath: true` 契约断裂**（`v0.10.0` `4468314`）+ 单卷/本地未统一策略 | `mineruMerge.cjs:11, 38-73, 479`、`desktop.ts:548-568`、`mineruOcrFallback.ts:81-151`、`mineruCommands.cjs:1330-1455` | ① `MineruCloudParseResult` 补全 `deliveredByPath` / `mergedContentBytes` / `pageCount` / `blockCount`；② `mineruOcrFallback.ts` 校验交付路径**必须位于本次 operation 已授权缓存根内（拒符号链接/路径逃逸，核验任务 ID、文件大小/哈希与 revision）**后读取，**产物缺失直接报 `DELIVERED_ARTIFACT_MISSING`，严禁触发第二次付费 OCR**；③ `writeMineruParseCache` 命中同目录已落盘产物时跳过巨型 JSON 二次 IPC 写盘；④ 单卷云端与本地自建 MinerU >2 MiB 统一接入 `applyMineruIpcDeliveryPolicy`。 |
| **R5** | **P1** | **状态同步断裂、缺跨进程互斥锁与多选栏缺入口** | `useReaderLibraryBatchActions.ts:231-249, 325-343`、`Reader.tsx:1615-1635`、`LiteratureLibraryView.tsx:988-1055, 1197-1275` | ① 解析完成/复用后派发 `paperquay:native-mineru-status-updated` 并刷新 `ragLibraryMineruParsed`；② **Desktop 与 MCP/CLI 统一使用跨进程共享 SQLite 租约 + fencing token**（替代仅单进程模块级 Set），防重复提交云端与缓存竞写；③ 已开 `DocumentReaderTab` 热加载缓存时严禁覆写译版 `activeAttachmentId`；④ 文献库多选栏新增「批量 MinerU 解析（选中 N 篇）」。 |
| **R6** | **P1** | **取消不可中断、无视 `ragAutoIndexAfterParse === false`、去重键缺修订、终态计数不守恒** | `useReaderLibraryBatchActions.ts:183, 207-249, 315, 678-706`、`readerShared.ts:927-929`、`mineruCommands.cjs:1089, 1370, 1770` | ① `run_mineru_cloud_parse` 增 `requestId` + 新增 `cancel_mineru_cloud_parse({ requestId })` IPC 透传 `AbortSignal`；② 批量解析严格校验 `settings.ragAutoIndexAfterParse !== false`；③ `getAutoParseAttemptKey` 纳入 `sourceRevision` + `primaryAttachmentId`，瞬时网络错改用有限冷却；④ **进度状态拆分为 `total / queued / running / succeeded / skipped / failed / cancelled`**，明确取消后未开始项归入 `cancelled`，终态满足 `total === succeeded + skipped + failed + cancelled`。 |
| **R7** | **P2** | **附件替换自动重建漏传 `extractDir`**，图片全丢且缓存目录分裂 | `src/features/literature/attachmentRebuild.ts:38-55`、`electron/backend.cjs:508-524` | 传入 `buildMineruCachePaths(settings.mineruCacheDir.trim(), item).directory` 作为 `extractDir`，并在 `cache()`/`index()` 兼容 `deliveredByPath` 与 `qualitySummary`。 |

### 2.2 同类问题横向审阅清单（S1–S10 已证实缺陷 + H1–H6 隐患，全部清零）

| 编号 | 类型 | 缺陷/隐患描述 | 精确证据 | 修复方案 |
| :---: | :---: | :--- | :--- | :--- |
| **S1** | 已证实 | 批量/自动生成概览同受 `allKnownItems` 收缩影响 | `useReaderLibraryBatchActions.ts:419-480, 803-824` | 复用全库按需候选器、`(paperId, sourceRevision, primaryAttachmentId)` 锁与导入事件队列；补全外层及单篇 `try/catch`。 |
| **S2** | 已证实 | 设置页“修复解析缓存图片引用”只扫 `allKnownItems`，未开标签假成功 | `Reader.tsx:876-925`（第 896 行） | 改用 `listAllLibraryPapers()` 全库扫描并汇报实际扫描文献数/修复数。 |
| **S3** | 已证实 | `Reader.tsx` 反馈黑洞波及批量/单篇 RAG、批量译标题、导 Bib、RAG 存储整理、Zotero 同步 | `Reader.tsx:384-385`、`useReaderRagIndexActions.ts:790-802`、`useReaderLibraryActions.ts:1388-1600`、`useReaderZoteroSync.ts:40-185` | 与 R3 统一：稳定任务状态作为单一事实源，Toast 负责短暂提示，消除静默失败。 |
| **S4** | 已证实 | 设置页 `ragLibraryItems` 快照一次性冻结，同会话后续变更永久陈旧 | `Reader.tsx:490, 532-598`、`useReaderRagIndexActions.ts:183-210` | 每次打开设置或收到导入/文库/MinerU/外部写事件时刷新；改查 SQLite `paper_processing_status` 替代逐篇磁盘探针。 |
| **S5** | 已证实 | `ragAutoIndexAfterParse` 开关双向漂移（批量无视 `false`；阅读器单篇解析不触发） | `useReaderLibraryBatchActions.ts:238-250, 328-336`、`useReaderDocument.ts:1740-1940` | 抽取共享 `scheduleLibraryItemRagIndexing` helper 统一判定并双端接入。 |
| **S6** | 已证实 | 附件变更影响预览 `jobAndCacheImpacts` 4 重叠加缺陷（查错列 `status`、同步未 `await` 异步 `ragWorkerStore`、传字符串与 `'indexed'` 枚举、未注入活跃任务探测） | `pdfAttachmentLifecycle.cjs:419-456, 672`、`electron/backend.cjs`、`rag/indexing.cjs:2494` | `jobAndCacheImpacts` 改 `async` + `planChange` `await`；修正 SQL 列名 `mineru_status`；按对象 `{ documentKey: paperId, sourceType }` + `'ready'` 枚举查询；在 `backend.cjs` 注入活跃 RAG/MinerU 任务探测（直接复用跨进程租约表）。 |
| **S7** | 已证实 | `mineruReferenceExtractor.readMineru` 未捕 `ENOENT` 且硬编码 `autoLoadSiblingJson: false`，连带破坏对比矩阵抽取 | `mineruReferenceExtractor.cjs:28-50`、`comparisonMatrixStore.cjs:79` | `read(name)` 捕获 `ENOENT`/`ENOTDIR` 返回 `''`；读取 `appSettings.autoLoadSiblingJson` 与 `storageDir`。 |
| **S8** | 已证实 | 设置项 `preserveOriginalPath` 为 100% 死开关 | `readerPreferencesContent.tsx:1241-1242`、`libraryCommands.cjs:660`、`papersWrite.cjs` | 桌面端与 MCP/CLI 导入均按 `library.settings.preserveOriginalPath !== false` 决定写入 `originalPath` 或 `null`。 |
| **S9** | 已证实 | 笔记 Vault 定时自动同步挂在懒加载 `NotesWorkspace` 内，未进“笔记”工作区永不触发 | `App.tsx:207`、`NotesWorkspace.tsx:790-862, 1112-1117` | 将 `useVaultAutoSyncSchedule` 提升至 `App.tsx` 与 `mountNotes` 解耦。 |
| **S10** | **已证实（Codex 新发现）** | **外部删除笔记直接 `closeTab()`，可能静默丢失桌面编辑器未保存脏草稿** | `src/features/notes/useExternalNoteSyncBridge.ts:252-260` | 外部删除事件到达时先检查目标 Tab 是否 dirty：若存在未保存草稿，保留 Tab 与草稿内容并弹出明确冲突提示（允许另存为新笔记 / 导出草稿 / 丢弃），严禁直接 `closeTab()`；窗口聚焦继续通过 `src/services/externalWrite.ts:50-83` 对账兜底。 |
| **H1** | 隐患 | 批量元数据补全缺取消、吞单篇异常、回写无乐观锁 | `useMetadataJobs.ts:188-266` | 增 `AbortController` 取消、收集前 N 条失败回显、回写前重读合并或带 `expectedUpdatedAt`。 |
| **H2** | 隐患 | 批量抓参考文献 & 作者机构回填无单飞锁与取消 IPC | `libraryMetadata.cjs:949-1020, 1076-1190` | 增跨任务单飞互斥锁与取消命令，改轻投影查询避免全库水合。 |
| **H3** | 隐患 | 批量解析/概览计数不守恒与 `Promise.all` 未捕异常 | `useReaderLibraryBatchActions.ts:183, 229, 296, 315, 446-591` | 并入 R6 + S1 统一修复。 |
| **H4** | 隐患 | 删文与附件提交漏派 `RAG_INDEX_STATUS_UPDATED_EVENT` | `src/services/library.ts:286-294, 515-522, 583-590` | 成功后派发 `emitRagIndexStatusUpdated` 清理陈旧状态缓存。 |
| **H5** | 隐患 | 半接线/残留配置键（`ragVectorQuantization`、`folderWatchEnabled`、`createCategoryFolders`）与 `subscribeAppSettings` 仅同步 3 键 | `appSettingsContract.cjs:38`、`libraryStore.cjs:49-50`、`useReaderSettings.ts:624-678` | 清理废弃字段/明确 `ragVectorQuantization` 语义；`subscribeAppSettings` 改为按 `SETTING_KEYS` 通用差分合并并监听外部设置更新事件。 |
| **H6** | 隐患 | 导入路径缺统一后置通知事件 | `useImportFlow.ts:466-517, 742-780` | 通过 R2 的 `LIBRARY_PAPERS_IMPORTED_EVENT`（带 `eventId` 去重）统一驱动。 |

---

## 三、单核心 + 双全量入口架构（`pq` CLI + 全量 MCP，105 项操作）

### 3.1 核心架构：Transport-Neutral Operation Catalog + 双薄壳适配器

```mermaid
flowchart TB
  subgraph Frontends["Dual Thin Adapters (Zero Duplicated Business Logic)"]
    MCP["MCP Adapter (bin/paperquay-mcp.cjs -> server.cjs)\n105 Tools (full default / optional core profile)\nJSON-RPC + MCP annotations + allowWhileAppRunning"]
    CLI["CLI Adapter (bin/paperquay-cli.cjs -> cli.cjs)\n105 Commands via pq.cmd / pq wrapper\nHuman / --json / --jsonl + SIGINT Abort + Exit Codes"]
  end

  Catalog["Transport-Neutral Operation Catalog (electron/core/operationCatalog.cjs)\noperationId | inputSchema | cliMeta | mcpMeta | writeClass (A/B/C) | validator | handler"]
  Guard["Security & Concurrency Layer\n1. mcpSecretGuard.cjs (Public Projection + Endpoint Denylist)\n2. Cross-Process SQLite Lease + Fencing Token + Intent State Machine"]
  Core["Shared Domain Services & Pure CJS Core\nPaperQuayKnowledgeService + domains/*.cjs + ragChunker.cjs + indexPipeline.cjs + resolvePdfJsRuntime()"]
  Storage["SQLite WAL (library.sqlite / notes.sqlite / rag.sqlite) + Managed Storage + externalWriteMarker ('rag','settings')"]

  MCP --> Catalog
  CLI --> Catalog
  Catalog --> Guard
  Guard --> Core
  Core --> Storage
```

> **核心原则（Codex 复审采纳）**：**绝不让 CLI 直接消费 MCP handler 或 MCP annotations 包装**！所有 105 项操作注册在传输无关的 **Operation Catalog** 中，MCP Adapter 与 CLI Adapter 各自只做协议/参数/输出映射，共同调用同一核心 handler 与安全层。

#### 关键底座设计（已全部闭环）

1. **并行写分层协调与 ADR-0006 正式修订（Amendment）**：
   - **默认档（兼容基线）**：未开启自主并行开关时 100% 保持既有 ADR-0006 行为（保障 `tests/knowledgeMcpWrite.test.ts:42-64` 与 `tests/ipcMcpRatchet.test.ts:120-129` 零破坏；所有 MCP 写工具 schema 继续声明 `allowWhileAppRunning` 字段）。
   - **自主并行档（`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite: true` / CLI `--allow-parallel`）**按 3 类写语义精细协调，绝不笼统承诺“全局原子合并”：
     - **Class A（幂等衍生与追加创建）**：建索引、MinerU 解析、概览生成、状态校准、抓参考文献、重建笔记索引、导入 PDF、新建笔记/批注/书签/矩阵/视图 → 靠跨进程租约 + fencing token + 幂等键**免 preview、免版本令牌直接执行**；
     - **Class B（白名单字段级 Patch）**：改论文字段、改笔记标题/标签、重命名 QA、改非敏感设置 → 省略版本时在 `BEGIN IMMEDIATE` 事务内读最新行应用白名单字段 patch（传版本时仍严校验），同步触发 `externalWriteMarker` 并由桌面端脏草稿保护（S10 + 既有 `NoteEditor`/`LiteraturePaperDetails` 保护）兜底；
     - **Class C（全文/结构替换与破坏性合并）**：替换整篇笔记正文 Tiptap JSON、覆盖整份 QA 会话、`merge_duplicate_papers`、`reclaim_storage` → **锁内/事务内重算当前计划与前置条件**（不依赖可选 `planHash` 作为唯一安全控制）；整篇正文/QA 覆盖支持携带版本校验或显式新建修订/追加语义，避免静默丢内容。
2. **跨库 Intent 状态机 + 跨进程租约 + RAG 事务 Fencing 核验（Desktop 与 MCP/CLI 共用）**：
   - 在 `library.sqlite` 建持久化 `cross_process_job_leases` 与 `rag_index_intents` 表：
     - `owner_id` = `${pid}:${processNonce}:${bootMarker}`（杜绝 PID 复用误判），配心跳续租与过期时间；
     - Intent 完整状态机：`reserved → prepared → rag_committed → completed`，终态含 `failed` / `cancelled` / `expired` / `needs_attention`，每阶段定义重放与去重键；
     - **Fencing Token 硬校验**：`fencing_token` 随租约单调递增并在每次 `rag.sqlite` 写事务内实际核验（拒过期持有者晚到提交）；
     - 跨库锁序固定为 **`library.sqlite (BEGIN IMMEDIATE)` → `rag.sqlite`**，PDF.js 提字与 HTTP Embedding 全部在事务外执行；MCP/CLI 可写 `ragStore` 必传 `{ skipOrphanStagingCleanup: true, deferVectorBackfill: true }`；重启/下次扫描时自动对过期 intent 执行幂等 reconciliation。
3. **共享纯 CJS 计算核与 `lexical-only` 全链路状态机**：
   - **纯函数解耦（非整文件搬迁）**：先梳理静态依赖图，仅将**零 I/O 纯计算**（文本归一化、块修复、分块、签名计算、状态判定）下沉至 `src/shared/ragChunker.cjs`；Node 侧（FS/PDF.js/HTTP/SQLite）装入 `electron/backend/rag/indexPipeline.cjs`，Renderer 侧（IPC/Web Worker）保持薄适配层；每个导出函数配纯 Node `require()` + `ELECTRON_RUN_AS_NODE=1` 实测。
   - **`lexical-only` 全链路贯通**：`electron/backend/rag/indexing.cjs:2016` 导出 `LEXICAL_ONLY_MODEL_KEY = 'lexical-only'`（`embeddingDimension === 0` 时放行）；同步扩展 `src/shared/ragIndexStatus.cjs:10-52`、UI 角标、设置页汇总、搜索诊断、`rag_storage_stats` 与 `storage_reclaim`（确保 `lexical-only` 不被误判为 `stale`/未索引/可回收向量），补齐 `none → lexical-only → pending → ready` 及模型切换/删除重建全路径测试。
   - **注入 `pdfRebuildRunner`**：将 `indexPipeline.cjs` 注入 `PaperQuayKnowledgeService.prototype.pdfRebuildRunner`，彻底打通现有附件写工具的 `rebuild: true`。
4. **统一 `resolvePdfJsRuntime()` 契约**：
   - 收口 `electron/pdfJsAssets.cjs:27`、`pdfMetadataCommands.cjs:52-108`、`pdfQuality.cjs:325-336` 为单一 `resolvePdfJsRuntime()`，同时返回 `pdfModulePath`、`cmapsDir`、`standardFontsDir`、`imageDecodersDir`，支持开发态、Windows 安装态（`../pdfjs`）、Linux AppImage 外置 `<dataDir>/mcp-runtime/pdfjs` 与 `PAPERQUAY_PDFJS_ROOT` 覆写；esbuild 严禁内联 `pdf.mjs`；`afterPack.cjs` + `mcp-doctor.cjs` 以 `ELECTRON_RUN_AS_NODE=1` 实测动态加载、中文字形（CMap）与标准字体。
5. **外部写通知扩展**：
   - `externalWriteMarker.cjs:21` 扩展 `WRITE_SCOPES = ['library', 'notes', 'graph', 'rag', 'settings']`（含旧版 JSON 迁移）；桌面端 `backend.cjs` 监听 `'rag'` 刷新索引状态、监听 `'settings'` 广播渲染层刷新非敏感设置缓存并处理 revision 冲突。

### 3.2 `pq` CLI 专属契约与平台打包范围（D7）

1. **打包与运行入口**：
   - `scripts/bundleMcpConfig.cjs` 新增独立 CLI 入口配置：`bin/paperquay-cli.cjs` → `packaging/mcp/cli.cjs`（与 `server.cjs`、`ragWorker.cjs` 共享同一 `node_modules/sqlite-vec` 与 `resources/pdfjs`，绝不塞进 ASAR）；同步更新 `scripts/bundle-mcp.cjs`、`bundle-manifest.json`（含各 profile 工具名集合与 SHA-256 哈希）、`afterPack.cjs`、`mcp-doctor.cjs` 与 `release.yml`。
2. **本轮必验平台（Windows + Linux/AppImage；macOS 单列后续）**：
   - **Windows**：安装目录生成 `pq.cmd`，以绝对安装路径调用 `PaperQuay.exe` + `resources\paperquay-mcp\cli.cjs`（临时设子进程 `ELECTRON_RUN_AS_NODE=1`，不污染全局环境、不执行 `chcp` 改用户 codepage）；验证路径含空格/括号/中文、`%*` 无 shell 二次解释、退出码完整透传、PowerShell/Windows Terminal/传统 cmd 下 UTF-8 字节输出；NSIS 安装器提供 **opt-in 勾选「将 `pq` 加入当前用户 PATH（仅 HKCU）」**，卸载时精确删除自身条目且不覆写用户后续新增 PATH，设置页动态加 PATH 提示新终端生效并广播 `WM_SETTINGCHANGE`。
   - **Linux/AppImage**：生成 `pq` shell wrapper，AppImage 启动期 `prepareMcpRuntimeDirectory` 同步 `server.cjs`、`cli.cjs`、`ragWorker.cjs`、`bundle-manifest.json` 与 `pdfjs/` 到 `<dataDir>/mcp-runtime`。
3. **输出流、参数帮助与取消协议**：
   - **输出模式**：默认适合终端人类阅读；`--json` 输出单个合法 UTF-8（无 BOM）JSON envelope 到 stdout；`--jsonl` 输出 `started / progress / result / error` 事件流到 stdout（诊断信息一律走 stderr）；`--help` 由 Operation Catalog 的 `cliMeta` + `inputSchema` 生成，**绝不输出任何动态设置值或密钥状态**。
   - **取消与退出码**：`SIGINT`/`SIGTERM` 触发 `AbortController` 请求取消，定义不可中断短事务边界，按固定次序收尾：**完结当前短事务 → 写作业状态 → 清理本次暂存 → 释放跨进程租约 → 返回规范退出码**（`0` 成功、`2` 参数/校验错、`3` 冲突/锁错、`4` 认证/密钥前置错、`130` 用户中断、`1` 其他运行错）。
4. **MCP Profile 契约**：
   - 默认 `PAPERQUAY_MCP_PROFILE=full`（全部 105 工具），可选 `core`（高频核心子集）；profile 在启动注册前确定，运行中不变；`tools/list`、`paperquay://server/capabilities`、`initialize.instructions` 与 `bundle-manifest.json` 均按实际启用 profile 准确报告名称集合与哈希。

### 3.3 全量新增/增强 40 项操作清单（65 → 105，严格读写分离，MCP + CLI 同源）

> **基线**：65 操作（32 RO + 33 W），4 Resources/Templates，7 Prompts
> **Batch C 新增**：+5（2 RO + 3 W），+1 增强 → **70 操作（34 RO + 36 W）**
> **Batch D 新增**：+35（18 RO + 17 W），+2 增强，+1 Resource → **最终 105 操作（52 RO + 53 W），5 Resources/Templates，7 Prompts**

#### Batch C（P0 · 批量全文索引与 RAG 治理核心，+5 新增 / +1 增强）

| # | MCP 工具名 / CLI 命令 | 读写 & 写类 | 核心契约与安全护栏 | 模块 |
| :---: | :--- | :---: | :--- | :--- |
| 1 | `list_rag_index_statuses` / `pq index status` | **RO** | 按 `paperIds`/`categoryId`/`status`（含 `lexical-only`）/`mineruStatus` 盘点索引与解析状态，附脱敏运行态三布尔（`configured`/`supported`/`migrationRequired`）。 | `domains/ragIndexWrite.cjs` |
| 2 | `preview_batch_index_papers` / `pq index preview` | **RO** | 可选干跑评估候选集、跳过原因、分块估算与 `resolvedIndexMode`（**非 `index_papers` 前置硬门槛**）。 | `domains/ragIndexWrite.cjs` |
| 3 | `index_papers` / `pq index run` | **W · Class A** | 统一单篇/批量建索引：`indexMode: 'auto'\|'lexical'\|'hybrid'`（**默认 `'auto'`**）、`sourcePreference`、`selectionMode`、`force`、**`enableBeforeIndex`**（原 `includeDisabled`，显式启用 `rag_enabled=1` 并在逐篇结果明示变更与失败终态）、`resumePaused`（仅恢复可验证的暂停源并在提交前核验 fencing/revision/primaryAttachmentId）；无 50 篇硬顶，MCP 按 `timeBudgetMs` 自适应分页，CLI 流式 `--jsonl` 直跑整库；401/402/403 立即止损；写后 `markExternalWrite('rag')`。 | `domains/ragIndexWrite.cjs` + `indexPipeline.cjs` |
| 4 | `clear_paper_rag_indexes` / `pq index clear` | **W · Class A（破坏）** | 清除指定文献分块与向量而不改 `ragEnabled`，核验跨进程租约，写后触发 `markExternalWrite('rag')`。 | `domains/ragIndexWrite.cjs` |
| 5 | `set_category_rag_enabled` / `pq category rag` | **W · Class B** | 按分类含子分类单事务切换 RAG 成员资格，回传 `sharedPaperCount`。 | `domains/papersBatchWrite.cjs` |
| *增强* | `search_papers` / `pq paper search` | **RO** | 增 `ragIndexStatus`（含 `lexical-only`）与 `mineruStatus` 筛选及返回字段。 | `domains/papersSearch.cjs` |

#### Batch D1（P1 · MinerU 解析、长文档概览与异步作业框架，+7 新增 / +1 增强）

| # | MCP 工具名 / CLI 命令 | 读写 & 写类 | 核心契约与安全护栏 | 模块 |
| :---: | :--- | :---: | :--- | :--- |
| 6 | `trigger_mineru_parse` / `pq mineru parse` | **W · Class A** | 单篇/批量直接触发 MinerU 解析（免 `confirmExternalUpload`，无 3 篇硬顶，支持 `async: true` 与 CLI 流式进度），可选 `autoIndex: 'none'\|'auto'\|'lexical'\|'hybrid'`。**护栏**：仅使用桌面已信任端点（禁 Agent 传端点/Token）；执行 DNS/重定向/SSRF 校验；`lstat`/`realpath`/当前 `primaryAttachmentId` 校验；**彻底移除回包 `usedToken` 掩码字段**与异常中的 URL/凭证。 | `domains/mineruWrite.cjs` |
| 7 | `calibrate_mineru_status` / `pq mineru calibrate` | **W · Class A** | 纯本地扫描磁盘 MinerU 缓存校准 `paper_processing_status`。 | `domains/mineruWrite.cjs` |
| 8 | `estimate_document_overview` / `pq overview estimate` | **RO** | 复用 `rag/overview.cjs` 估算章节摘要 token 与调用数（零外网）。 | `domains/overviewWrite.cjs` |
| 9 | `generate_document_overview` / `pq overview generate` | **W · Class A** | 断点续跑生成长文档概览，支持单篇/批量、`async: true` 与取消。 | `domains/overviewWrite.cjs` |
| 10 | `export_overview_to_note` / `pq overview export-note` | **W · Class A** | 导出为带 `paperquay://anchor/<id>` 的 Tiptap 笔记（严格遵守 ADR-0002）。 | `domains/overviewWrite.cjs` |
| 11 | `get_index_job_status` / `pq job status` | **RO** | 查询异步作业实时进度（`jobId`, `kind`, `phase`, `total/queued/running/succeeded/skipped/failed/cancelled`, `perPaperResults[]`）。 | `domains/indexJobs.cjs` |
| 12 | `cancel_index_job` / `pq job cancel` | **W · Class A** | 触发 `AbortController` 立即中止在途请求，按固定次序完结短事务、落盘已完成单篇并释放租约。 | `domains/indexJobs.cjs` |
| *增强* | `index_papers` / `pq index run` | **W · Class A** | 接入 `indexJobs.cjs` 支持 `async?: boolean` 与 `drainBackgroundWork` 优雅中止。 | `domains/ragIndexWrite.cjs` |

#### Batch D2（P1 · 笔记治理、批注/QA 写入、对比矩阵与 PDF 书签，+12 新增）

| # | MCP 工具名 / CLI 命令 | 读写 & 写类 | 核心契约与安全护栏 | 模块 |
| :---: | :--- | :---: | :--- | :--- |
| 13 | `get_notes_index_status` / `pq note index-status` | **RO** | 对齐 `notes_index_status` 查看笔记 FTS/向量覆盖率。 | `domains/notesGovernance.cjs` |
| 14 | `rebuild_notes_index` / `pq note rebuild-index` | **W · Class A** | 重建笔记 FTS5 及可选向量（`mode: 'auto'\|'fts'\|'hybrid'`）。 | `domains/notesGovernance.cjs` |
| 15 | `list_note_trash` / `pq note trash` | **RO** | 列出回收站中可恢复的已删除笔记。 | `domains/notesGovernance.cjs` |
| 16 | `restore_note` / `pq note restore` | **W · Class A** | 从回收站恢复指定笔记（保留全部锚点与文件夹）。 | `domains/notesGovernance.cjs` |
| 17 | `list_note_revisions` / `pq note revisions` | **RO** | 查询笔记修订历史列表（支持按 `revisionId` 读快照）。 | `domains/notesGovernance.cjs` |
| 18 | `get_note_backlinks` / `pq note backlinks` | **RO** | 查询双链反链，支持 `includeUnlinkedMentions?: boolean`。 | `domains/notesGovernance.cjs` |
| 19 | `list_comparison_matrices` / `pq matrix list` | **RO** | 列出全部对比矩阵；传 `matrixId` 返回列定义与单元格。 | `domains/comparisonMatrix.cjs` |
| 20 | `manage_comparison_matrix` / `pq matrix <action>` | **W · Class A/B** | `action: 'create'\|'update_cell'\|'delete'\|'export'`（Markdown/CSV）。 | `domains/comparisonMatrix.cjs` |
| 21 | `list_pdf_bookmarks` / `pq bookmark list` | **RO** | 查询文献 PDF 书签列表。 | `domains/pdfBookmarks.cjs` |
| 22 | `manage_pdf_bookmarks` / `pq bookmark <action>` | **W · Class A/B** | `action: 'upsert'\|'delete'`，复用 `pdfBookmarkStore.cjs`。 | `domains/pdfBookmarks.cjs` |
| 23 | `manage_annotations` / `pq annotation <action>` | **W · Class A/B/C** | **经 `noteStore.cjs` 统一操作 `notes.sqlite`（`type IN ('highlight','area')`）**：`create` / `update` / `delete`（软删进回收站），强制保留 Tiptap `content_json`、`noteAnchorBlock`/`noteAnchorLink`（ADR-0002）、版本校验与笔记索引同步，严禁裸 SQL 旁路。 | `domains/annotationsAndQaWrite.cjs` |
| 24 | `manage_qa_sessions` / `pq qa <action>` | **W · Class B/C** | 严格拆分 `rename`、`update_scope`、`create`、`upsert`（区分新建与覆盖，严禁 `INSERT OR REPLACE`，覆盖须校验 `updated_at`）、`delete`（事务内统计并回传级联删除的 `qa_messages` 数），同步更新 FTS、路径引用与 `externalWriteMarker('library')`。 | `domains/annotationsAndQaWrite.cjs` |

#### Batch D3（P1 · 存储治理、重复文献与引文补全，+6 新增）

| # | MCP 工具名 / CLI 命令 | 读写 & 写类 | 核心契约与安全护栏 | 模块 |
| :---: | :--- | :---: | :--- | :--- |
| 25 | `audit_storage` / `pq storage audit` | **RO** | 诊断库体积、孤儿 RAG、`lexical-only` 数量（不误标为可回收向量）、旧 `pdf-text`、MinerU 冗余与向量碎片。 | `domains/storageGovernance.cjs` |
| 26 | `reclaim_storage` / `pq storage reclaim` | **W · Class C（破坏）** | 支持 `dryRun` 或直接执行（`planHash` 可选）；**执行时必须在锁/事务内重算当前计划并做 `lstat`/`realpath`/归属核验**，拒符号链接/hardlink/外链/运行中任务，逐文件记录回滚与完成结果；默认跳过 `rag_enabled=0`。 | `domains/storageGovernance.cjs` |
| 27 | `find_duplicate_papers` / `pq paper duplicates` | **RO** | 按 SHA-256 / DOI / 标题相似度检测重复组。 | `domains/libraryGovernance.cjs` |
| 28 | `merge_duplicate_papers` / `pq paper merge` | **W · Class C（破坏）** | `planHash` 可选，执行时锁内重验来源 revision、附件指纹与文件归属，分阶段合并附件、笔记、QA 与图谱边并记录完成项（保证合并后单一主原文、可崩溃恢复不重复删除）。 | `domains/libraryGovernance.cjs` |
| 29 | `extract_paper_references` / `pq paper extract-refs` | **W · Class A** | 复用 `mineruReferenceExtractor.cjs`（已修 `ENOENT`）与 Crossref 单篇/批量提取参考文献。 | `domains/libraryGovernance.cjs` |
| 30 | `list_missing_cited_papers` / `pq paper missing-cited` | **RO** | 统计库内高频被引但未入库候选论文排行。 | `domains/libraryGovernance.cjs` |

#### Batch D4（P2 全收口 + 非密钥设置 + 加密备份导出 + Rerank + 能力资源，+10 新增 / +1 增强 / +1 Resource）

| # | MCP 工具名 / CLI 命令 | 读写 & 写类 | 核心契约与安全护栏 | 模块 |
| :---: | :--- | :---: | :--- | :--- |
| 31 | `inspect_runtime_diagnostics` / `pq doctor runtime` | **RO** | 汇总 Node/SQLite/sqlite-vec/pdfjs/CMap/Embedding/MinerU/Rerank 可用性与无敏三布尔（`configured`/`supported`/`migrationRequired`），绝不返密钥或掩码。 | `domains/diagnostics.cjs` |
| 32 | `get_app_settings` / `pq settings get` | **RO** | 经 `mcpSecretGuard.cjs` **独立公开投影 + 版本化 `MCP_PUBLIC_SETTINGS_ALLOWLIST`** 读取非敏感设置及 `revision`，绝不调 `getSecrets()` 或旧迁移，附无敏 `secretStatus` 布尔表。 | `domains/settingsAndBackup.cjs` |
| 33 | `update_app_settings` / `pq settings set` | **W · Class B** | 严格白名单 + 类型/范围校验 + `expectedRevision` 冲突检测；**禁止全部 `SECRET_KEYS`、全部带凭证端点 URL 与 `qaModelPresets`**（返 `SECRET_FIELD_FORBIDDEN`）；提交后发独立设置变更事件与 `externalWriteMarker('settings')` 刷新桌面缓存。 | `domains/settingsAndBackup.cjs` |
| 34 | `estimate_backup` / `pq backup estimate` | **RO** | 估算文库/笔记/RAG/附件体积与预计归档大小。 | `domains/settingsAndBackup.cjs` |
| 35 | `export_backup` / `pq backup export` | **W · Class C** | `excludeSecretsForAgent: true`（在 `resolveReaderConfigSecrets` 前分叉，剥离全部密钥与 `renderer-local-storage.json`），**保留加密 `.pqbackup` 容器**：CLI 经隐藏交互输入/`--password-stdin`/凭证引用传入密码（禁 argv）；MCP 仅接受 opaque `credentialRef`（缺失返 `SECURE_CREDENTIAL_REQUIRED`，不退化为明文包）；限定受管/预配导出目录、原子 `wx` 创建禁覆盖与符号链接/hardlink、支持取消与归属 `.part` 清理。 | `domains/settingsAndBackup.cjs` |
| 36 | `list_attachment_history` / `pq attachment history` | **RO** | 查询文献已解绑/历史附件变更记录。 | `domains/attachmentExtras.cjs` |
| 37 | `find_pdf_candidates` / `pq attachment candidates` | **RO** | 在已配置目录只读检索匹配文献的本地 PDF 候选文件。 | `domains/attachmentExtras.cjs` |
| 38 | `zotero_list_related_notes` / `pq zotero notes` | **RO** | 读取本地 Zotero 条目关联笔记。 | `domains/zotero.cjs` |
| 39 | `list_saved_views` / `pq view list` | **RO** | 列出文献库已保存筛选视图。 | `domains/libraryGovernance.cjs` |
| 40 | `manage_saved_views` / `pq view <action>` | **W · Class A/B** | `action: 'create'\|'update'\|'delete'` 管理已保存视图。 | `domains/libraryGovernance.cjs` |
| *增强* | `search_knowledge_base` / `pq rag search` | **RO** | 增加可选 `rerank?: boolean` 参数，复用 `electron/backend/rag/rerank.cjs`。 | `domains/rag.cjs` |
| *资源* | `paperquay://server/capabilities` / `pq capabilities` | **RO Resource** | 报告 `version`、当前启用 `profile`、`toolCount`、`toolNamesHash`、`parallelWriteMode`、`supportsBatchIndex`、`rebuildRunnerAvailable`、`pdfjsAvailable`。 | `domains/diagnostics.cjs` |

### 3.4 用户任务 ↔ App IPC ↔ MCP ↔ CLI 覆盖映射矩阵（不唯数量论）

| 用户高频科研/运维任务 | 对应 App IPC 域 | 既有 MCP | 新增 MCP + `pq` CLI | 端到端验收重点 |
| :--- | :--- | :---: | :--- | :--- |
| 全库/选中批量建全文与向量索引 | `rag_index_document_*`, `rag_list_index_statuses` | 无 | `list_rag_index_statuses` / `preview_batch_index_papers` / `index_papers` / `clear_paper_rag_indexes` / `set_category_rag_enabled`（`pq index ...`） | 词法+向量两阶段、`lexical-only` 升级、跨进程租约+fencing、`SIGINT`/取消 |
| 全库/批量 MinerU 解析与状态校准 | `run_mineru_cloud_parse`, `library_calibrate_mineru_status` | 仅只读查块/图/大纲 | `trigger_mineru_parse` / `calibrate_mineru_status`（`pq mineru ...`） | 端点信任+去 `usedToken`+长文档 `deliveredByPath`+取消 |
| 长文档章节概览生成与入笔记 | `rag_estimate/generate/export_overview_*` | 仅只读 `get_document_overview` | `estimate/generate_document_overview` / `export_overview_to_note`（`pq overview ...`） | 断点续跑、ADR-0002 锚点保真 |
| 笔记全生命周期治理与批注/QA 写入 | `notes_*`（回收站/修订/反链/索引）, `qa_*` | 笔记基础 CRUD、只读批注/QA | 笔记治理 6 工具 + `manage_annotations` + `manage_qa_sessions`（`pq note/annotation/qa ...`） | `noteStore` 锚点保真、外部删笔记保脏草稿、QA UPSERT 防级联误伤 |
| 对比矩阵、书签、附件历史与视图 | `matrix_*`, `pdf_bookmarks_*`, `library_*_saved_view` | 无 | 对比矩阵/书签/附件历史/PDF 候选/Zotero 笔记/保存视图 10 工具 | 严格读写分离、只读客户端可用 |
| 存储审计回收、查重合并、引文补全 | `storage_*`, `library_find/merge_duplicate*`, `library_fetch_*` | 无 | `audit/reclaim_storage`、`find/merge_duplicate_papers`、`extract_paper_references`、`list_missing_cited_papers` | 锁内重算计划、逐文件安全回滚、合并保单一主原文 |
| 运行诊断、非密钥业务设置、加密备份导出 | `app_settings_*`, `backup_export_*` | 无 | `inspect_runtime_diagnostics`、`get/update_app_settings`、`estimate/export_backup` | 零明文密钥、端点禁改、`excludeSecretsForAgent` 加密包与凭证引用 |

---

## 四、MCP + CLI 分发防漂移、Skills 同步与契约门禁（Batch E）

1. **打包与启动自同步**：
   - `package.json` `extraResources` 增加 `skills -> resources/paperquay-skills`；`scripts/bundleMcpConfig.cjs` 并行输出 `packaging/mcp/server.cjs`、`cli.cjs`、`ragWorker.cjs` 与 `bundle-manifest.json`（记录 schemaVersion、各 profile 工具名集合与 SHA-256 哈希、源码哈希）。
   - `electron/afterPack.cjs` 校验 `resources/paperquay-skills`、`resources/paperquay-mcp/{server.cjs,cli.cjs,ragWorker.cjs}`、`resources/pdfjs` 完整性与版本一致，并执行 `ELECTRON_RUN_AS_NODE=1` 中文 PDF 提字 + CLI `--json` 冒烟。
   - `electron/main.cjs` 在 Linux AppImage 启动期自动调用 `prepareMcpRuntimeDirectory` 同步全部运行文件与 `pdfjs/`。
2. **桌面端 MCP & CLI 设置页巡检与「逐目标原子一键同步」**：
   - 下沉 `mcp-doctor.cjs` 与 `sync-skills.cjs` 核心至 `electron/shared/mcpClientDiagnostics.cjs`；
   - `McpSettingsSection.tsx` 展示版本、当前 profile/工具集合哈希、CLI `pq` 安装与 PATH 状态、已探测外部客户端（Antigravity/Claude/Codex/Cursor/Proma）与本地 Skills 漂移状态；提供：
     - 「**允许外部 Agent 在桌面端运行时直接写入**」开关（对应 `PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite`）；
     - 「**将 `pq` CLI 加入当前用户 PATH**」显式按钮（Windows 仅改 HKCU 并广播环境变量，提示新终端生效）；
     - 「**一键更新选中客户端配置**」与「**一键同步内置 Skills**」：**逐目标校验真实路径与版本 → 生成唯一时间戳 `.bak` 并验证可恢复 → 原子替换，单个目标失败不回滚/不污损其他客户端，完整汇报成功与失败明细**。
   - `UpdateSettingsSection.tsx` + `lastSeenAppVersion`：版本跃迁且检测到外部 MCP 客户端或旧 Skills 时给出首次启动轻量提醒。
3. **Skills 更新与强契约测试**：
   - 5 套 `skills/paperquay-*` 同步更新（保持入口 `SKILL.md <= 120` 行），并增加 **`pq` CLI 优先使用指引**（有终端环境优先 `pq <group> <cmd> --json/--jsonl` 零 Schema 开销；无终端或需直接传图时用 MCP）；新增 `references/indexing-and-parsing.md` 与 `references/governance-and-matrix.md`。
   - `tests/skillsContract.test.mjs` 升级为**按 Operation Catalog 工具名 + schema 参数 + 读写分类全量核对**（不再仅靠弱动词前缀正则）；`scripts/mcp-doctor.cjs` 校验工具名集合与哈希（非单一硬编码 105 常量）；`scripts/sync-skills.cjs --check` 增 `--strict-version`；`.github/workflows/release.yml` 升级验收校验升级前后文件哈希、`bundle-manifest.json`、CLI `pq.cmd` 与 `resources/paperquay-skills`。

---

## 五、无文件冲突的并行开发编排（Gate 0 → Wave 1 → 微门禁 → Wave 2 → Wave 3 → Final Gate）

```mermaid
flowchart TD
  G0["Wave 0 / Gate 0: 12 Shared Contracts Freeze (Integrator)"]
  W1A["W1-A: Batch A PDF Auto/Batch Parse"]
  W1B["W1-B: Batch B Similar Defects S1-S10 & H1-H6"]
  W1C["W1-C: Batch C Pure CJS Core & MCP P0 Indexing"]
  W1D["W1-D: Batch E Diagnostics, Packaging & Settings UI"]
  M1A["Merge 1a: UI/Import Gate"]
  M1B["Merge 1b: MCP/RAG Gate"]
  M1C["Merge 1c: Packaging/Runtime Gate"]
  W2A["W2-A: Batch D1 MinerU/Overview/Jobs + D4 Diag/Settings/Backup"]
  W2B["W2-B: Batch D2 Notes Gov/Annotations/QA/Matrix/Bookmarks"]
  W2C["W2-C: Batch D3 Storage/Dup/Refs + D4 Extras/Rerank"]
  W2D["W2-D: D7 pq CLI Adapter, cli.cjs Bundle & Wrappers"]
  INC["Incremental Domain Merge (Catalog -> Contract Test -> Bundle -> Doctor)"]
  W3["Wave 3: 5 Skills, Live Docs & Full Ratchet Tests"]
  FG["Final Gate: Full Checks, Multi-Env Smoke & Cleanup"]

  G0 --> W1A & W1B & W1C & W1D
  W1A & W1B --> M1A
  W1C --> M1B
  W1D --> M1C
  M1A & M1B & M1C --> W2A & W2B & W2C & W2D
  W2A & W2B & W2C & W2D --> INC
  INC --> W3 --> FG
```

### 5.1 Gate 0（Wave 0 · 12 项跨轨契约前置冻结，Integrator 单线完成）

并行启动前必须先冻结以下全部 12 项共享契约（0 漂移进入 Wave 1/2）：
1. **Operation Catalog 与双适配器契约**（`electron/core/operationCatalog.cjs` 骨架：`operationId`、`inputSchema`、`cliMeta`、`mcpMeta`、`writeClass`、统一错误 DTO、`ctx.signal`/`ctx.onProgress`）；
2. **CLI 输出流与退出码契约**（`--json` / `--jsonl` `started|progress|result|error` DTO、stdout/stderr 分离、退出码枚举、`SIGINT` 收尾顺序）；
3. **并行写双档契约与 ADR-0006 Amendment**（默认严格档 vs `PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite` 自主档、Class A/B/C 写语义与读取 API）；
4. **密钥隔离守卫契约**（`electron/shared/mcpSecretGuard.cjs`：公开投影、版本化 `MCP_PUBLIC_SETTINGS_ALLOWLIST`、无敏三布尔枚举、端点 URL 禁写表、单测）；
5. **Agent 备份安全契约**（`excludeSecretsForAgent: true` 入口分叉、安全导出目录与 `credentialRef` / `--password-stdin` 规范）；
6. **跨进程租约 + Fencing + Intent 状态机契约**（`library.sqlite` 表 Schema、`owner_id`、续租/过期、RAG 写事务 fencing 核验函数与 reconciliation 接口）；
7. **`lexical-only` 全链路状态机契约**（`LEXICAL_ONLY_MODEL_KEY = 'lexical-only'`、`src/shared/ragIndexStatus.cjs` 新分支与升级规则）；
8. **统一 `resolvePdfJsRuntime()` 契约**（模块 + CMap + `standard_fonts` + `image_decoders` 三环境寻址）；
9. **导入事件与任务状态 DTO 契约**（`LIBRARY_PAPERS_IMPORTED_EVENT` 含 `eventId` 去重、`MineruCloudParseResult` `deliveredByPath`、`BatchProgressState` 含 `queued/running/succeeded/skipped/failed/cancelled/lastError`）；
10. **笔记外部删除脏草稿保护事件契约**（`useExternalNoteSyncBridge` dirty 检查与冲突交互 DTO）；
11. **外部写标记扩展契约**（`externalWriteMarker.cjs` 增 `'rag'` 与 `'settings'` scope + 旧 JSON 迁移）；
12. **MCP Profile 与 Manifest Hash 契约**（`full`/`core` 工具名集合、SHA-256 哈希、能力资源 DTO）+ 隔离运行基线快照（`.tmp-work/<runId>/`）。

### 5.2 Wave 1（4 条无文件冲突并行轨道）→ 3 个微门禁合流

| 轨道 | 负责范围 | 独占可写文件（严格互不重叠） | 微门禁归属 |
| :--- | :--- | :--- | :---: |
| **W1-A** | Batch A（R1–R6 + S1/S3/S5 核心） | `useReaderLibraryBatchActions.ts`、`mineruOcrFallback.ts`、`useReaderDocument.ts`、`libraryRagIndexing.ts`、`useImportFlow.ts`、`LiteratureLibraryView.tsx`、`settingsPrimitives.tsx`、`mineruCommands.cjs`（含删 `usedToken` + 取消 + `deliveredByPath` 统一）及对应 4 个单测 | **M1-a（UI/Import）** |
| **W1-B** | Batch B（R7 + S2/S4/S6–S10 + H1–H5） | `attachmentRebuild.ts`、`pdfAttachmentLifecycle.cjs`、`mineruReferenceExtractor.cjs`、`libraryCommands.cjs`、`libraryMetadata.cjs`、`App.tsx`、`NotesWorkspace.tsx`、`useExternalNoteSyncBridge.ts`（S10 脏草稿保护）、`useMetadataJobs.ts`、`src/services/library.ts`、`useReaderSettings.ts`、`libraryStore.cjs`、`src/types/library.ts` 及对应单测 | **M1-a（UI/Import）** |
| **W1-C** | Batch C（纯 CJS 核 + 共享引擎 + P0 5 工具 + 1 增强 + `pdfRebuildRunner`） | `src/shared/ragChunker.cjs`（零 I/O 纯函数）、`electron/backend/rag/indexPipeline.cjs`、`electron/backend/rag/indexing.cjs`（fencing + `LEXICAL_ONLY_MODEL_KEY`）、`electron/mcp/domains/ragIndexWrite.cjs`、`papersBatchWrite.cjs`、`papersSearch.cjs`、`papersWrite.cjs`、`knowledgeMcpService.cjs` 及纯 Node/`ELECTRON_RUN_AS_NODE=1` 单测 | **M1-b（MCP/RAG）** |
| **W1-D** | Batch E 基础（巡检、逐目标原子同步、AppImage、设置页） | `electron/shared/mcpClientDiagnostics.cjs`、`electron/backend/mcpClientConfig.cjs`、`electron/main.cjs`、`McpSettingsSection.tsx`、`UpdateSettingsSection.tsx`、`scripts/mcp-doctor.cjs`、`scripts/sync-mcp-config.cjs`、`scripts/sync-skills.cjs`、`electron/afterPack.cjs`、`.github/workflows/release.yml` 及原子同步失败回滚单测 | **M1-c（Packaging/Runtime）** |

**Merge 1 分三步微门禁合流（避免大爆炸合并）**：
- **M1-a（UI/Import 合流）**：合流 `Reader.tsx` + UI/Import IPC 注册 → 跑前端解析/概览/附件/脏草稿全套单测；
- **M1-b（MCP/RAG 合流）**：合流 `electron/backend.cjs` + P0 5 工具进 Operation Catalog / `mcpTools.cjs` + `tsconfig.*.json` → 跑 `ragIndexPipeline` + `mcpBatchIndex` + `ipcMcpRatchet`；
- **M1-c（Packaging/Runtime 合流）**：合流 `package.json` + `scripts/bundleMcpConfig.cjs` → 跑 `npm run mcp:bundle` + `mcp-doctor --ci` + `ELECTRON_RUN_AS_NODE=1` 中文 PDF 提字冒烟。

### 5.3 Wave 2（4 条无文件冲突并行轨道）→ 渐进 Domain 合流 + Wave 3

| 轨道 | 负责范围 | 独占可写文件 | 合流验收策略 |
| :--- | :--- | :--- | :--- |
| **W2-A** | D1（7 工具 + `index_papers` `async`）+ D4 诊断/非密钥设置/备份导出与能力资源（5 工具 + 1 Resource） | `domains/mineruWrite.cjs`、`domains/overviewWrite.cjs`、`domains/indexJobs.cjs`、`domains/diagnostics.cjs`、`domains/settingsAndBackup.cjs`、`domains/ragIndexWrite.cjs`（`async`）、`backupSources.cjs`（`excludeSecretsForAgent` 分叉）、`bin/paperquay-mcp.cjs`（`drainBackgroundWork`）及对应单测 | 先合流 D1+D4，立即跑 `Catalog → Contract Test → Bundle → Doctor` |
| **W2-B** | D2（12 工具：笔记治理 6 + 对比矩阵 2 + 书签 2 + 批注/QA 写入 2） | `domains/notesGovernance.cjs`、`domains/comparisonMatrix.cjs`、`domains/pdfBookmarks.cjs`、`domains/annotationsAndQaWrite.cjs` 及对应单测 | 独立合流 D2，立即跑 `noteStore` 锚点/QA 级联单测 + Ratchet |
| **W2-C** | D3（6 工具：存储 2 + 查重合并 2 + 引文 2）+ D4 其余（5 工具 + `rerank`） | `domains/storageGovernance.cjs`、`domains/libraryGovernance.cjs`、`domains/attachmentExtras.cjs`、`domains/zotero.cjs`、`domains/rag.cjs` 及失败注入/原子回滚单测 | 独立合流 D3+D4，立即跑失败注入测试 + Ratchet |
| **W2-D** | **D7 `pq` CLI 薄壳、独立打包、Windows/Linux Wrappers 与 PATH 集成** | `bin/paperquay-cli.cjs`、`electron/cli/cliAdapter.cjs`、`electron/cli/formatters.cjs`、`packaging/wrappers/pq.cmd`（模板）、`packaging/wrappers/pq`（Linux wrapper）、NSIS opt-in PATH 脚本片段、`tests/paperquayCli.test.ts`（新） | 独立合流 CLI，实测 `cli.cjs` + `pq.cmd` + UTF-8 + `SIGINT` + 退出码 |

**Wave 3（Skills、活文档与全量契约门禁，文档与测试可并行）**：
- 更新全部 5 套 `skills/paperquay-*`（含 `pq` CLI 优先指引与 `references/indexing-and-parsing.md`、`references/governance-and-matrix.md`）；
- 更新 `docs/MCP_AGENT_INTEGRATION.md`、`docs/architecture/mcp-agent-flow.md`、`docs/USER_MANUAL.zh-CN.md` 及 `docs/adr/0006-mcp-deny-parallel-writes-with-optimistic-locking.md`（追加自主并行档 Amendment）；
- 跑通全量契约测试（Catalog ↔ MCP ↔ CLI 三方 Ratchet、双 profile 工具集校验、Skills 全量工具/参数核对）。

---

## 六、最终验证门禁与端到端验收清单（Final Gate）

### 6.1 自动化全量质量门禁
1. **代码与构建全检**：`git diff --check` + `.\scripts\Run-Checks.ps1`（lint、typecheck、checkJs、build、并行全量单测）。
2. **双入口打包与三环境冒烟**：
   - `npm run mcp:bundle`（同时产出 `server.cjs`、`cli.cjs`、`ragWorker.cjs`、`bundle-manifest.json`）
   - `node scripts/mcp-doctor.cjs --ci` + 隔离 `$env:PAPERQUAY_DATA_DIR` 跑 `npm run mcp:doctor`（验证工具名集合与哈希、全量 `pdfjs` 动态加载与 CMap/标准字体）
   - `ELECTRON_RUN_AS_NODE=1` 实测 `server.cjs` 与 `cli.cjs` 对中文 PDF 执行 `lexical` 与 `auto` 建索引并命中中文检索（无乱码、无 `usedToken`、无密钥泄露）
3. **安全与失败注入专项测试**：
   - `mcpSecretGuard` 零明文/零端点改写/零 `usedToken` 回归；
   - `export_backup` 解包校验绝对不含 `secrets`/`SECRET_KEYS`/`renderer-local-storage.json`，MCP 缺 `credentialRef` 必返 `SECURE_CREDENTIAL_REQUIRED`；
   - 跨进程租约 fencing 拦截过期进程晚到提交 + 崩溃后 intent reconciliation；
   - `reclaim_storage` / `merge_duplicate_papers` 锁内重算与中途失败注入回滚；
   - 设置页一键同步：缺目录、只读文件、备份重名、单目标失败不污损其他客户端。
4. **Skills、Ratchet 与 UI 可访问性**：
   - `node --test tests/skillsContract.test.mjs tests/paperquaySkills.test.ts tests/ipcMcpRatchet.test.ts tests/checkjsAllowlist.test.mjs`
   - `node scripts/sync-skills.cjs --check --strict-version --target=.tmp-work\<runId>\skills-probe`
   - `node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs tests/uiA11yI18n.test.ts` + `$env:PAPERQUAY_AXE="1"; node --test tests/axeAudit.test.mjs`

### 6.2 隔离实机验收清单（`--user-data-dir=.tmp-work/<runId>/app-profile`）
- [ ] **未开任何阅读标签页**点击「启动 MinerU 批量解析」能完整解析全库；缺 Token/空候选/失败在进度卡与 Toast 均清晰可见。
- [ ] 文献库多选批量发起「批量 MinerU 解析」并中途取消，在途请求立即中止，计数符合 `total === succeeded + skipped + failed + cancelled`。
- [ ] 开启 `autoMineruParse` 后本地导入、拖拽导入、Zotero 同步（含批进行中新增）均自动解析；译版阅读中后台解析不强切回原文；`deliveredByPath: true` 长文档不二次重试 OCR。
- [ ] 桌面端有未保存笔记脏草稿时由外部 Agent 删除/修改该笔记，编辑器保留本地草稿并弹窗供选择（绝不静默 `closeTab()` 丢稿）。
- [ ] 设置页「MCP & CLI」面板准确展示版本、105 工具集合状态、外部客户端/Skills 漂移及「允许外部 Agent 直接并行写入」开关；「一键同步」仅写目标并留唯一 `.bak`。
- [ ] **Windows `pq.cmd` 实机验收**：带空格/括号/中文路径下调用 `pq index run --all --jsonl`、`pq rag search "中文" --json`、`pq backup export --password-stdin`、中途 `Ctrl+C` 优雅中断与租约释放、NSIS HKCU PATH opt-in 安装与卸载精确清理、PowerShell/Windows Terminal/传统 cmd 下 UTF-8 无 BOM 校验。
- [ ] **收尾清理**：清空 `.tmp-work/<runId>/`、`.tmp-build/`、`*.log`、`*.tsbuildinfo`（清理失败须显式报错不静默残留），保留 `packaging/mcp/`、`dist/`、`electron/preload.bundle.cjs`。
