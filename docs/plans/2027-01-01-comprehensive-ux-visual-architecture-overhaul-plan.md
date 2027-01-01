# PaperQuay 全栈深度审计、视觉重塑与架构优化总体计划方案（v2 · Codex 审阅修订版）

> **文档状态**：**已完成全量实施并通过 Codex Round 8 最终只读红队复审签收（PASS · 0 P0 / 0 P1 / 0 P2）**（方案 A 牛津典藏蓝 + 方案 I 典藏泊岸图标 + T1–T4 + Phase 0–4 + 多轮红队返工与深度边界加固 + Phase 5 全部前端拆解、105 工具 SSOT 与 Bundle 瘦身）；全量自动化/CDP/桌面门禁均已全绿。详细返工方案见 [`docs/plans/2027-01-02-codex-review-remediation-and-phase5-plan.md`](2027-01-02-codex-review-remediation-and-phase5-plan.md)，完整变更与实测记录见 [`docs/changes/2027-01-02-ux-visual-architecture-overhaul.md`](../changes/2027-01-02-ux-visual-architecture-overhaul.md)。
>
> **创建 / 修订日期**：2027-01-01 / 2027-01-02
>
> **适用基线**：PaperQuay `v0.15.1`（HEAD `34fa9a6`，设计规范基线 [`docs/ui-design-system.md`](../ui-design-system.md)）
>
> **覆盖范围**：用户明确反馈的 **4 大核心专题**（MCP/CLI/Skills 设置重构、非最大化工具栏图标缩小 Bug、逐块 AI 视觉重析并发与批次上限升级、学术严谨风全局配色与品牌图标重设计），以及全仓 **Electron 主进程/SQLite/备份恢复/并发锁、AI 侧边栏/长文档概览/RAG/LLM 传输、阅读器/PDF/块视图/翻译/RetainPDF、应用外壳/文库/笔记/知识图谱** 的系统性问题清单、架构设计与门禁方案。

---

## 零、三轮协同审查记录与统计校准

本方案历经三轮交叉审查形成：

1. **第 1 轮（5 路并行专科深挖）**：覆盖设置/MCP/工具栏/品牌规范、前端外壳/文库/笔记/图谱、阅读器/PDF/块视图/翻译、AI 问答/RAG/传输、Electron 主进程/存储/备份/MCP/CLI。
2. **第 2 轮（2 路内部对抗复审）**：回读核查首轮发现，剔除 2 项误报（`heatmapsByPaperId` 单例缓存未破坏 `memo`；`NoteEditor` 输入中自动保存微任务先于 Effect）。
3. **第 3 轮（Codex 独立只读红队审阅）**：由 Codex 对 v1 计划逐条对照源码与测试契约复核，做出 **「修订后采纳」** 评级，并推动本 v2 版本完成 5 项关键升级：
   - **补入 2 项重大盲区 P0**：① 启动时 `writeDesktopRunMarker` 在 `applyStartupRestore()` 之前创建空 `dataDir` 导致中断恢复误判成功（**A-P0-0**）；② `noteAnchorBlocks.cjs:76-103` 的 `Number(null) === 0` 把无页码引用伪造成 `P1` 锚点（**B-P0-1b**）。
   - **剔除 3 项已证伪条目**：① `PaperAttachments` 已在 `LiteraturePaperDetails.tsx:852` 绑定 `key`；② `useMetadataJobs.ts:791` 实为单篇更新而非第二处批量循环；③ `PdfViewer.tsx:805` 发出的输入查找已由 `pdfjs-dist` 内部提供 250ms 防抖。
   - **校准严重度与可达性**：将未见生产恢复主链直接调用的 `replaceWithSnapshot`（同时补入遗漏的 `ragStore.cjs:316-344`）校准为潜在高危存储缺陷；将 `D-P0-1` 降为 P1 纳入 Phase 1；将 `A-P1-1` 备份回滚状态机与 `A-P1-2` Vault 外部编辑保护提级至 Phase 0。
   - **修正 10+ 项既有测试契约与架构边界冲突**（如 `libraryAttachmentAvailability.test.mjs`、`readerAttachmentLifecycle.test.ts`、`noteVaultCancel.test.ts`、`ragWorkerHost.test.ts`、`r4ReaderUx.test.ts`、`qaSynthesisMapReduce.test.ts`、`retainPdfStageRetryFlow.test.mjs`、`aiRepairBatchRunner.test.ts`、`mcpRuntimeNotice.test.ts`）。
   - **撤回所有未经实测的定量承诺**（删去“零误报 / 100% 实证 / 三倍提速 / 包体减少 50% / 0% 缓存命中 / 断电不丢”等绝对表述），改为按可验收退出条件逐阶段推进；同时对全部 3 套学术配色补齐完整浅/深令牌表，并将所有语义色对的最小色相差全部校准至 `>= 30°`。

### 校准后独立编号总表（1-to-1 可复核计数）

| 归属领域 | P0（数据/恢复/来源一致性高危） | P1（高优 Bug / 核心体验 / 性能） | P2（边角缺陷 / 架构债务） | 合计 |
|---|---:|---:|---:|---:|
| **用户专项 1–4（含 UI/配置/并发/视觉）** | 0 | 4（T1–T4） | 0 | **4 专题** |
| **域 A：主进程、SQLite、恢复、并发锁与 MCP/CLI** | 2（A-P0-0, A-P0-1） | 8（A-P1-1 ~ A-P1-8） | 7（A-P2-1 ~ A-P2-7） | **17** |
| **域 B：AI 侧边栏、长文档概览、RAG 与传输层** | 3（B-P0-1a, B-P0-1b, B-P0-2） | 8（B-P1-1 ~ B-P1-8） | 3（B-P2-1 ~ B-P2-3） | **14** |
| **域 C：阅读器、PDF、块视图、解析修订与翻译** | 2（C-P0-1, C-P0-2） | 8（C-P1-1 ~ C-P1-8） | 7（C-P2-1 ~ C-P2-7） | **17** |
| **域 D：应用外壳、文库、笔记与知识图谱** | 0 | 10（D-P1-1 ~ D-P1-10） | 8（D-P2-1 ~ D-P2-8） | **18** |
| **独立审计条目合计（不含 4 专题汇总项）** | **7** | **34** | **25** | **66** |

---

## 一、用户反馈 4 大核心专题的修订版实施方案

---

### 专题 T1：设置中心「MCP 服务」整合与重构（Agent 集成）

#### 1.1 已核实现状痛点
- [McpSettingsSection.tsx:384-976](file:///C:/dev/PaperQuay/src/app/settings/McpSettingsSection.tsx#L384) 将 7 类关注点（包完整性、`pq` CLI PATH/垫片、并行写策略、外部客户端、内置 Skills、运行环境详情、手动片段）全部塞进单个 `<SettingsField>`，垂直滚动超长，违背 `docs/ui-design-system.md` 三层表单规范。
- 侧栏入口 [readerPreferencesContent.tsx:315-322](file:///C:/dev/PaperQuay/src/features/reader/readerPreferencesContent.tsx#L315-L322) 仍仅称「MCP 服务」，未反映 MCP + `pq` CLI + Skills 协同定位（**保留内部 section key `'mcp'` 以满足 `tests/appSettingsModuleStructure.test.mjs:10-61`**，仅优化界面文案）。
- `launchMode`（`standard` / `env-free`）放在页面最底部手动片段区（`:906`），却静默控制中部一键同步按钮（`:244-247, :317-327`）。
- **已确认配置残留 Bug**：[mcpClientConfig.cjs:677-685](file:///C:/dev/PaperQuay/electron/backend/mcpClientConfig.cjs#L677-L685) 在 `env-free` 模式下将 `allowParallelWrite` 传为 `undefined`，导致 [mcpClientDiagnostics.cjs:2337-2345](file:///C:/dev/PaperQuay/electron/shared/mcpClientDiagnostics.cjs#L2337-L2345) 原样保留 `existingEnv` 中旧的 `PAPERQUAY_MCP_ALLOW_PARALLEL=1`，而在 [knowledgeMcpService.cjs:288-303](file:///C:/dev/PaperQuay/electron/mcp/knowledgeMcpService.cjs#L288-L303) 环境变量优先级高于设置文件。
- [mcpClientDiagnostics.cjs:1041-1079](file:///C:/dev/PaperQuay/electron/shared/mcpClientDiagnostics.cjs#L1041-L1079) 仅探测已含 `paperquay` 的客户端配置；Skills 后端已支持 `targetDirs` 但前端未提供勾选能力。

#### 1.2 修订后的信息架构与安全契约
保持统一单设置窗口，将 `McpSettingsSection` 拆分为 **顶部状态总览条 + 4 张独立 `SettingsGroup` 卡片**（`AgentHealthStrip`、`McpClientsCard`、`PqCliCard`、`BundledSkillsCard`）：

1. **顶部健康总览条 + 分层自检**
   - 紧凑状态徽标：MCP 包版本与工具数 · `pq` CLI PATH 状态 · 客户端同步进度 · Skills 同步进度。
   - **分层自检按钮（修正 Codex 指出的混淆点）**：`pq doctor env`（[cliAdapter.cjs:1619](file:///C:/dev/PaperQuay/electron/cli/cliAdapter.cjs#L1619)）仅做不启服务的静态环境诊断，不能证明 SQLite / sqlite-vec / MCP 服务可用；因此新增 IPC `mcp_run_health_probe` 明确分三行返回：**① 环境与 Node 运行时（`pq doctor env --json`） ② MCP 协议握手（`initialize` + `tools/list`） ③ 数据库/向量扩展可达性**。
2. **卡片 1 · 写入安全与启动策略**
   - `ToggleRow` 控制 `mcpAllowParallelWrite`，旁边显示实时生效态徽标（桌面运行锁 / 只读锁状态）。
   - 将 `launchMode`（`standard` vs `env-free`）上提至此处，紧邻并行写开关；修改策略后内联出现「同步到已接入客户端」提示条。
   - **完整修复 `env-free` 环境变量管理**：明确界定 PaperQuay 托管的 env key 白名单（仅清理/更新 PaperQuay 自有键，**严禁删除用户自定义环境变量**）；同步更新 [mcpClientDiagnostics.cjs:904, 980-984](file:///C:/dev/PaperQuay/electron/shared/mcpClientDiagnostics.cjs#L980) 诊断逻辑，使其正确识别 `env-free` 配置不再反复误报“待同步”。
3. **卡片 2 · 外部 MCP 客户端接入（安全防误写契约）**
   - 区分展示「已接入（已同步 / 待更新）」与「已安装·未接入」（支持经由 `backend.cjs:591-626` 透传 `createMissing` 一键写入）。
   - **强约束（吸纳 Codex 防误写审查）**：
     - 「已安装·未接入」客户端默认**不勾选**；
     - 严格区分 `targets === undefined`（未传）与 `targets.length === 0`（用户显式全不选），**显式空数组必须执行零写入**（修复 [mcpClientConfig.cjs:652-675, 719-733](file:///C:/dev/PaperQuay/electron/backend/mcpClientConfig.cjs#L652-L675) 空数组回退探测全部目标的行为）；
     - 预览（`mcp_preview_client_sync`）与正式同步（`mcp_sync_client_configs`）共用同一份纯计算引擎，并携带原配置文件内容指纹（ETag/hash），提交前若检测到外部修改则拒绝静默覆盖并提示刷新；
     - 手动配置片段（Proma / JSON `mcpServers` / Codex TOML）折叠进 `<details>` 释放主屏空间。
4. **卡片 3 · `pq` 命令行工具（CLI 与 PATH 治理）**
   - PATH/垫片健康卡、同名遮蔽告警、`加入/移出用户 PATH`、`一键修复双垫片`、以及一键复制的验证命令条（`pq --version` / `pq doctor env` / `pq repl`）。
5. **卡片 4 · 内置科研 Skills 与运行环境详情**
   - Skills 目标目录支持逐项勾选（显式空选零写入）、可展开查看 6 个内置 Skill 清单与版本、支持手动添加自定义目录；运行环境详情（内置/系统 Node 22.13+、AppImage 提示、`dataDir`）放入折叠区。

#### 1.3 受影响测试迁移清单（保持原有保护语义，严禁删断言）
- [tests/appSettingsModuleStructure.test.mjs:10-61](file:///C:/dev/PaperQuay/tests/appSettingsModuleStructure.test.mjs#L10-L61)：保持单窗口与 `'mcp'` section 入口。
- [tests/mcpRuntimeNotice.test.ts:82-93](file:///C:/dev/PaperQuay/tests/mcpRuntimeNotice.test.ts#L82-L93) & [tests/paperquaySkills.test.ts:440-444](file:///C:/dev/PaperQuay/tests/paperquaySkills.test.ts#L440-L444)：拆分组件时将源码路径断言迁移至新子组件（或保持 `McpSettingsSection.tsx` 承载 `role="status"` 与 Node 22.13 提示）。
- [tests/batch2A11yAndContrast.test.ts:780-787](file:///C:/dev/PaperQuay/tests/batch2A11yAndContrast.test.ts#L780-L787)：确保所有新增复选框/按钮具备完整可访问名称。

---

### 专题 T2：非最大化 / 窄窗下工具栏图标缩小 Bug 修复

#### 2.1 静态根因定位
- [src/ui/button.tsx:20-27, 59-67](file:///C:/dev/PaperQuay/src/ui/button.tsx#L20-L27) 为 `size="md"` 默认施加 `px-3`（24px）且合并样式时响应式 `[@container(...)]:px-2` 不会剥离基础 `px-3`；`.pq-button` / `.pq-button-primary`（[index.css:506-557](file:///C:/dev/PaperQuay/src/app/index.css#L506)）再占 2px 边框。
- [LiteratureToolbar.tsx:181, 203, 204, 207, 208](file:///C:/dev/PaperQuay/src/features/literature/components/LiteratureToolbar.tsx#L181-L208) 在窄容器下给 5 个 `<Button>` 设置了固定窄宽（`w-8` = 32px 或 `w-6` = 24px），却全部漏写基础断点 `px-0`，其中 4 个子 SVG 图标漏写 `shrink-0`，导致 32px 按钮可用内容宽度被压至仅约 6px、24px 下拉按钮可用内容宽度被压至 0px。

#### 2.2 分层修复与真机几何验收（采纳 Codex 审慎策略）
1. **首批局部根治（低风险）**：
   - 修复 `LiteratureToolbar.tsx:181, 203, 204, 207, 208` 全部 5 处按钮，基础断点显式补 `px-0` 并给图标补 `shrink-0`；
   - 将导入主按钮与下拉箭头整合为规范 Combo Split Button（保留各自独立可访问名称与既有 `data-import-menu-trigger` 锚点）；
   - 将 [BlockReparseModal.tsx:191](file:///C:/dev/PaperQuay/src/features/blocks/BlockReparseModal.tsx#L191) 关闭按钮改用 `<IconButton size="sm">`。
2. **谨慎评估全局 `[&_svg]:shrink-0`**：作为独立改动在验证无嵌套 SVG / 长文本按钮溢出后再决定是否合入 `button.tsx`。
3. **真实 DOM 几何回归门禁**：由于 `tests/windowMinWidth.test.mjs` 是静态文本检查，真实几何测量须写入 [tests/axeAudit.test.mjs](file:///C:/dev/PaperQuay/tests/axeAudit.test.mjs#L486-L516)（Electron CDP），按**工具栏容器断点边界（479/480、639/640、799/800px）**测量所有可见按钮 SVG 的实际宽高、是否居中不越出按钮边界以及工具栏无横向溢出。

---

### 专题 T3：「逐块 AI 视觉重析」并发与批次上限升级 + 全仓并发治理

#### 3.1 现状定位
- 批次上限硬编码 `slice(0, 20)`（[BlockViewer.tsx:1164](file:///C:/dev/PaperQuay/src/features/blocks/BlockViewer.tsx#L1164)）。
- 并发上限 `4` 重复写死在 4 处（[aiRepairBatchRunner.ts:50-55](file:///C:/dev/PaperQuay/src/features/blocks/aiRepairBatchRunner.ts#L50)、[BlockViewer.tsx:304](file:///C:/dev/PaperQuay/src/features/blocks/BlockViewer.tsx#L304)、[appSettingsCache.ts:428-433](file:///C:/dev/PaperQuay/src/app/settings/appSettingsCache.ts#L428)、[readerShared.ts:1333-1336](file:///C:/dev/PaperQuay/src/features/reader/readerShared.ts#L1333)）。

#### 3.2 两步扩容方案（吸纳 Codex 全部 5 项高并发工程护栏）

**核心产品目标**：支持批次预设 **`20 / 50 / 100 / 200 / 全部`**（`0` 表示全部，序列化与反序列化严格用 `typeof v === 'number'` 而非 `|| default` 避免 `0` 被吞）与并发上限 **`1..16`**；**默认并发先维持 `3`**（将“上限扩展至 16”与“是否调整默认值”解耦为独立决策）。

**前置护栏（Step 1，先于放开 16 并发落地）**：
1. **真实独立落盘定时器**：[aiRepairBatchRunner.ts:371-389](file:///C:/dev/PaperQuay/src/features/blocks/aiRepairBatchRunner.ts#L371-L389) 当前仅在有块完成时比对时间差，若后续请求长期挂起则已完成的缓冲块不会及时落盘。新增独立 `setTimeout`（1500ms）定时 flush 并在停止/结束时清理，消除“假定时保存”。
2. **页窗口 + 字节预算切片调度**：仅靠引用计数无法控制单页 30+ 块或多页交错重析时的峰值内存（单图 IPC 上限 8MB，[aiCommands.cjs:1310-1317](file:///C:/dev/PaperQuay/electron/backend/aiCommands.cjs#L1310)）。在 `BlockViewer` 切片层增加**待发队列页窗口与总字节预算上限**（例如同时驻留未消费切片 ≤ 24MB）+ 每页完成后释放条目，并绑定批次元代次防旧批回调污染新批。
3. **结构化 429 / `Retry-After` 错误通道 + AIMD 退避**：打通 [openAiTransport.cjs:416-425](file:///C:/dev/PaperQuay/electron/backend/openAiTransport.cjs#L416) → `aiCommands.cjs` → `blockReparse.ts` 的结构化错误元数据（`httpStatus`、`retryable`、`retryAfterMs`），不再依赖错误文案正则猜测；`aiRepairBatchRunner` 升级为 AIMD 减半退避（`Math.max(1, Math.floor(cur / 2))` + 指数退避最多 3 次 + 连续成功恢复）。同步有依据地更新 [tests/aiRepairBatchRunner.test.ts:54-73, 374-464](file:///C:/dev/PaperQuay/tests/aiRepairBatchRunner.test.ts#L54)。
4. **按 `sender` 共享销毁监听**：重构 [aiCommands.cjs:1319-1328](file:///C:/dev/PaperQuay/electron/backend/aiCommands.cjs#L1319)，用每个 `senderId` 单个 `destroyed` 监听器统一维护该窗口所有在途 `reparse` 请求集合，避免 16 并发反复挂卸大量监听器触发 `MaxListenersExceededWarning`。
5. **设置契约全链路登记**：同步更新 `appSettingsContract.cjs`、`appSettingsContract.cjs.d.ts`、`appSettingsCache.ts`、`readerShared.ts` 与旧配置兼容迁移。

#### 3.3 全仓其余 4 处并发点审慎治理
- **全文翻译**：向用户清晰区分两层语义（前端批 `1..50` 用于任务编排与进度，后端单次 OpenAI 请求上限 `20` 块 / `8,000` 字符防输出截断，Qwen MT 另走逐块分支 [aiCommands.cjs:1079](file:///C:/dev/PaperQuay/electron/backend/aiCommands.cjs#L1079)）；避免盲目硬提到 40，先修正 UI 描述准确性并评估安全范围。
- **RAG 向量化并发**：先将后端已有且已过单测的 `ragEmbeddingConcurrency`（`1..6`，默认 `3`）暴露到设置 UI；如需扩至 `10`，另行评估并更新 [tests/r2EmbedEngine.test.ts:412-435](file:///C:/dev/PaperQuay/tests/r2EmbedEngine.test.ts#L412)。
- **文档概览并发**：将后端已支持的并发参数（[aiCommands.cjs:2251-2264](file:///C:/dev/PaperQuay/electron/backend/aiCommands.cjs#L2251)）暴露为设置项，保持默认 `3`、上限可审慎放宽至 `6–8`。
- **PDF 批量质量巡检（[PdfQualityPanel.tsx:283-315](file:///C:/dev/PaperQuay/src/features/literature/components/PdfQualityPanel.tsx#L283)）**：先将单游标状态机改造为支持“按原始索引归位 + 持久化已完成 ID 集合 + 可暂停/断点续跑”的 2–4 并发工作池，实际提速幅度以实测为准。

---

### 专题 T4：学术严谨风全局配色体系与品牌图标重构

#### 4.1 三套学术严谨风配色方案（全部核心对比度 & 全对语义色相差 `>= 30°` 均经独立数学复算通过）

> 针对 Codex 审阅指出的两处缺口已全部补齐：① 将浅色警告色由 `#92400e`（22.7°）校准为学术赭琥珀 `#854d0e`（31.8°），使 **A/B/C 三套方案中任意两个语义色（`accent`/`success`/`info`/`warning`/`danger`）之间的色相差全部达到 `≥ 30.2°`**（完全满足 `docs/ui-design-system.md:230`）；② 补全方案 B、C 的完整双主题令牌表供对等复核。

| 关键实测指标（按 `tests/uiContrast.test.ts` 公式） | 方案 A：牛津典藏蓝（主推荐） | 方案 B：普鲁士石板靛（备选 1） | 方案 C：剑桥典藏酒红（备选 2） | 守卫要求 |
|---|---|---|---|---|
| **浅 / 深主强调色** | `#1e3a6e` / `#8ec2ff` | `#2d3a8c` / `#aebcff` | `#6d1d4a` / `#efa4ce` | 跨主题同色相族 |
| **焦点环（浅 bg2 / 深 bg2 / 深 sf1）** | `10.11 / 8.79 / 9.66` | `8.86 / 9.17 / 9.92` | `9.67 / 8.96 / 9.58` | `≥ 5.0 / ≥ 8.1 / ≥ 9.3` |
| **Kicker（浅 / 深）** | `14.14 / 10.01` | `14.02 / 10.32` | `14.43 / 10.76` | `≥ 14.0 / ≥ 9.8` |
| **阅读正文 AAA（浅 / 深）** | `17.30 / 13.65` | `17.23 / 13.85` | `17.57 / 14.02` | `≥ 7.0` |
| **E6 全表面最低对比度（浅 / 深）** | `4.96 / 4.82` | `4.84 / 4.92` | `4.69 / 4.94` | `≥ 4.50` |
| **全部 5 语义色最小两两色相差（浅 / 深）** | `30.6° / 30.2°` | `34.1° / 39.8°` | `31.8° / 33.6°` | `≥ 30°` |

##### 三套方案完整双主题令牌对照表

| 令牌 | 方案 A 浅 / 深（牛津典藏蓝） | 方案 B 浅 / 深（普鲁士石板靛） | 方案 C 浅 / 深（剑桥典藏酒红） |
|---|---|---|---|
| `--pq-bg-primary` | `#f8f9fb` / `#0c0f14` | `#f7f8fa` / `#0b0d12` | `#faf9f7` / `#0d0c0d` |
| `--pq-bg-secondary` | `#f2f4f7` / `#1b202a` | `#eff1f5` / `#191d28` | `#f3f1ed` / `#1c1a1b` |
| `--pq-bg-tertiary` | `#e5e9f0` / `#242a37` | `#e2e6ee` / `#222736` | `#e6e2da` / `#262325` |
| `--pq-sidebar` | `#ffffff` / `#10141c` | `#ffffff` / `#0f121b` | `#ffffff` / `#121011` |
| `--pq-surface-1` | `#ffffff` / `#131720` | `#ffffff` / `#12151f` | `#ffffff` / `#151314` |
| `--pq-surface-2` | `#f2f4f7` / `#191e28` | `#eff1f5` / `#181c27` | `#f3f1ed` / `#1b191a` |
| `--pq-surface-3` | `#e5e9f0` / `#212734` | `#e2e6ee` / `#202534` | `#e6e2da` / `#232022` |
| `--pq-text` | `#0f172a` / `rgba(241,245,249,.93)` | `#111622` / `rgba(241,245,249,.93)` | `#141416` / `rgba(246,244,242,.93)` |
| `--pq-reader-body` | `#161b22` / `rgba(241,245,249,.91)` | `#161b26` / `rgba(241,245,249,.91)` | `#1a1917` / `rgba(246,244,242,.91)` |
| `--pq-text-muted` | `#475569` / `rgba(203,213,225,.72)` | `#475063` / `rgba(203,213,225,.72)` | `#4f4d4a` / `rgba(214,211,209,.72)` |
| `--pq-text-faint` | `#525f72` / `rgba(192,204,222,.66)` | `#515b6f` / `rgba(192,204,222,.66)` | `#575551` / `rgba(202,198,194,.66)` |
| `--pq-accent` | `#1e3a6e` / `#8ec2ff` | `#2d3a8c` / `#aebcff` | `#6d1d4a` / `#efa4ce` |
| `--pq-accent-hover` | `#162c56` / `#b3d6ff` | `#222d70` / `#c7d2fe` | `#561539` / `#f5c2de` |
| `--pq-accent-bg` | `rgba(30,58,110,.08)` / `rgba(142,194,255,.13)` | `rgba(45,58,140,.08)` / `rgba(174,188,255,.13)` | `rgba(109,29,74,.07)` / `rgba(239,164,206,.13)` |
| `--pq-accent-button-bg` | `#1e3a6e` / `#1e427c` | `#2d3a8c` / `#313f8e` | `#6d1d4a` / `#6d1d4a` |
| `--pq-accent-button-text` | `#ffffff` / `#f0f6ff` | `#ffffff` / `#eef2ff` | `#ffffff` / `#fff1f7` |
| `--pq-success` / `-bg` | `#15603a` (.09) / `#56d388` (.13) | `#15603a` (.09) / `#56d388` (.13) | `#15603a` (.09) / `#56d388` (.13) |
| `--pq-info` / `-bg` | `#0c6270` (.09) / `#5ce1e6` (.12) | `#0d6078` (.09) / `#67d8e8` (.12) | `#1b4d7a` (.09) / `#7cc4fa` (.12) |
| `--pq-warning` / `-bg` | `#854d0e` (.09) / `#f5bd4f` (.12) | `#854d0e` (.09) / `#f5bd4f` (.12) | `#854d0e` (.09) / `#f5bd4f` (.12) |
| `--pq-danger` / `--pq-error-bg` | `#9f1d22` (.09) / `#f87c7c` (.12) | `#9f1d22` (.09) / `#f87c7c` (.12) | `#a31616` (.08) / `#f87c7c` (.12) |

#### 4.2 完整耦合换色清单（含 Codex 补出的遗漏点）
1. `src/app/index.css`（`:root`、`.dark`、三线表、滚动条、图谱画布；可选紧凑圆角 `6/10/12px` 同步修订 `docs/ui-design-system.md` 并核验复合圆角与焦点环）。
2. `src/features/reader/chat/HtmlAnswerFrame.tsx:286-337`（同步替换硬编码青绿并过 `uiContrast.test.ts:324-386`）。
3. **`src/features/literature/LiteratureLibraryView.tsx:1296, 1319`**（Codex 补出：拖拽分隔线硬编码了 `rgba(45,212,191,0.16)`，改用 `var(--pq-accent-ring)`）。
4. `src/features/graph/graphStyles.ts:11-40` 与 `graphPresentation.ts:26-59`（同步图谱主题文字与机构/自定义边颜色）。
5. `src/features/pdf/annotationColors.ts:18-52`（仅调整新建批注预设色板，**保留既有持久化颜色键兼容，不重解释历史用户批注**）。
6. `electron/main.cjs:226`（窗口首帧 `backgroundColor` 对齐新主题底色）。
7. 品牌图标管线：新增 `public/icon.svg` 与 `scripts/build-icons.cjs`（`npm run icons:build`），一键无损生成 `public/icon.png`（512×512）及含 `16/24/32/48/64/128/256` 全尺寸帧的 `public/icon.ico`，对接 `src/app/appIcon.ts`、`electron/main.cjs:187`、`electron/afterPack.cjs` 与 `package.json`。

---

## 二、全仓审计校准后问题清单（66 项独立编号）

> 本章已按 Codex 独立红队审阅结果完成去伪、重分级与设计边界修正。

### 域 A：Electron 主进程、SQLite、恢复状态机、并发锁与 MCP/CLI（17 项）

- **[A-P0-0]（Codex 补出 · 最高优先）启动时 `writeDesktopRunMarker` 早于 `applyStartupRestore()` 预创建空 `dataDir`，可使中断恢复误判成功**
  - **位置**：[main.cjs:541-546](file:///C:/dev/PaperQuay/electron/main.cjs#L541-L546)、[desktopRunMarker.cjs:118-135](file:///C:/dev/PaperQuay/electron/backend/desktopRunMarker.cjs#L118-L135)、[backupImport.cjs:1704-1743](file:///C:/dev/PaperQuay/electron/backend/backupImport.cjs#L1704-L1743)
  - **方案**：恢复判定前严禁预创建 `appPaths.dataDir`；将恢复协调锁移至独立于数据目录交换的位置；通过恢复 ID、数据库清单与阶段校验验证目录真实身份而非仅靠 `exists(dataDir)`。
- **[A-P0-1] Windows 云端占位 PDF 探测未接入默认缓存，筛选路径可触发高并发云端下载**
  - **位置**：[libraryAttachmentAvailability.cjs:24-62, 197-253, 410, 450-505](file:///C:/dev/PaperQuay/electron/backend/libraryAttachmentAvailability.cjs#L197-L253)
  - **修订方案（保护 `tests/libraryAttachmentAvailability.test.mjs:216-233` 契约）**：① 实现异步批量 Windows 原生文件属性读取提供器（不逐文件拉起进程、不阻塞主线程、不把原始 `attrib` 整行直接喂给 `includes('O'/'U')`）；② 缓存按 `(filePath, depth: 'shallow' | 'deep')` 两级隔离（深结果可满足浅请求，反向禁止）；③ 判定为占位或属性不确定时返回待确认状态，不落入内容字节读取；普通本地可读文件仍保持加密/损坏检测能力。
- **[A-P1-1]（提级至 Phase 0）`rollbackFailedRestore()` 回滚失败仍删除 `pending.json` 且恢复状态机缺显式回滚态**
  - **位置**：[backupImport.cjs:104-112, 1617-1620, 1699-1823, 1904-2055](file:///C:/dev/PaperQuay/electron/backend/backupImport.cjs#L1904-L2055)
  - **修订方案**：设计显式回滚状态机（`rolling-back` / `rollback-failed` / `rolled-back`），逐项记录 `data` / `library` / `translated` 恢复进度，经 `persistStep()` 重新封装完整性校验；**未知步骤必须 fail-closed 停止启动**（修复 `:1823` 未知步骤误返 `restored: true`）；同时保留 `tests/backupImport.test.ts:443-477` 正常补偿完成后的可重试语义。
- **[A-P1-2]（提级至 Phase 0）Obsidian Vault Stage 2 覆写竞态与删除旧路径保护**
  - **位置**：[noteVault.cjs:178-179, 1516-1599, 1673-1676](file:///C:/dev/PaperQuay/electron/backend/noteVault.cjs#L1516-L1599)
  - **修订方案（严格遵循 `tests/noteVaultCancel.test.ts:52-69`）**：Stage 2 写盘及清理旧路径前比对 `contentHash(existingContent)` 与基线哈希，磁盘偏离则落冲突副本；仅在已提交边界保存 Manifest，**取消信号触发后严禁再在 `finally` 执行磁盘写操作**。
- **[A-P1-3]（原 A-P0-2 校准）三处 `replaceWithSnapshot()` 先删生产库再重命名（含遗漏的 `ragStore.cjs`）**
  - **位置**：[libraryDatabaseStore.cjs:3957-3973](file:///C:/dev/PaperQuay/electron/backend/libraryDatabaseStore.cjs#L3957-L3973)、[noteStore.cjs:2375-2390](file:///C:/dev/PaperQuay/electron/backend/noteStore.cjs#L2375-L2390)、[ragStore.cjs:316-344](file:///C:/dev/PaperQuay/electron/backend/ragStore.cjs#L316-L344)
  - **说明与修订方案**：先确认文库/笔记两方法是否仍有外部调用需求（当前启动恢复走目录交换，RAG 经 `ragWorkerHost.cjs:418-439` 屏障调用）；保留路径统一采用「替换屏障 → 校验候选快照可打开与 schema → 保留独立原库快照 → Windows 有界退避安装 → 校验内容后清理；失败严禁创建空库」方案，不做碎片化多文件 `.bak` 逐个改名。
- **[A-P1-4] `externalWriteWatch.cjs` 读锁失败归零重置、忽略空文件名与主线程 5s 同步阻塞**（[externalWriteWatch.cjs:20-54](file:///C:/dev/PaperQuay/electron/backend/externalWriteWatch.cjs#L20-L54)、[externalWriteMarker.cjs:109-120](file:///C:/dev/PaperQuay/electron/backend/externalWriteMarker.cjs#L109-L120)）：忽略 `status === 'unknown'`、`!filename` 触发校验、80ms 防抖、开启 WAL、缩短主线程读超时并异步重试。
- **[A-P1-5] `detectDesktopAppRunning()` 误判部分 `pq` CLI / 后台 Worker 且频繁同步拉起 PowerShell**（[shared.cjs:260-303](file:///C:/dev/PaperQuay/electron/mcp/domains/shared.cjs#L260-L303)）：扩展 Windows 与 POSIX 命令行排除模式；**严禁缓存“桌面未运行”的写授权结论**（防止放行并发写）。
- **[A-P1-6] `secretStorage.cjs` 首次并发建密钥 0 字节竞态**（[secretStorage.cjs:50-89](file:///C:/dev/PaperQuay/electron/backend/secretStorage.cjs#L50-L89)）：先写临时文件 + `fsync` + 原子发布（不支持硬链接的文件系统保留安全降级）。
- **[A-P1-7] PDF 附件删除与批量重命名缺 Windows `EBUSY`/`EPERM` 重试**（[pdfAttachmentLifecycle.cjs:1505-1539](file:///C:/dev/PaperQuay/electron/backend/pdfAttachmentLifecycle.cjs#L1505)、[pdfAssetRenameExecutor.cjs:537,586](file:///C:/dev/PaperQuay/electron/backend/pdfAssetRenameExecutor.cjs#L537)）：加有界退避重试；延迟补清 `CLEANUP_PENDING` 前必须重新核验文件身份与引用。
- **[A-P1-8] 启动与热路径主线程同步 I/O**（[noteVault.cjs:1126,1218](file:///C:/dev/PaperQuay/electron/backend/noteVault.cjs#L1126) 调 `store.load()`、[ipcCommandRegistry.cjs:260-275](file:///C:/dev/PaperQuay/electron/ipcCommandRegistry.cjs#L260) 逐调用重检静态 Schema、[pathPolicy.cjs:139-174](file:///C:/dev/PaperQuay/electron/backend/pathPolicy.cjs#L139) 同步 `realpathSync`、[main.cjs:595-617](file:///C:/dev/PaperQuay/electron/main.cjs#L595) 同步拷贝运行时）。
- **A-P2（7 项）**：`A-P2-1` MCP/CLI 包压缩与按需加载（[bundleMcpConfig.cjs:36-62](file:///C:/dev/PaperQuay/scripts/bundleMcpConfig.cjs#L36)，实测收益为准）；`A-P2-2` `noteStore.createFolder` 事务与 PRAGMA 对齐；`A-P2-3` 窗口几何持久化与强退同步关库；`A-P2-4` `buildUnifiedCatalog.cjs:455` 与领域定义静态元数据去重（当前运行时以领域描述符优先，先建一致性校验再删重复声明）；`A-P2-5` `ragWorkerHost` 屏障强杀读 Worker 挂起与重启配额扣减；`A-P2-6` `storageGovernanceCommands.cjs:149` 50k 上限保护；`A-P2-7` `setupShim.cjs:675` Windows 重命名退避重试。

---

### 域 B：AI 侧边栏问答、长文档概览、RAG 与 LLM 传输层（14 项）

- **[B-P0-1a] 自适应问答引用丢失附件身份 + 笔记/批注引用渲染为 `[SN1]`/`[SANN1]` 且七条链路未闭环**
  - **位置**：[qaEvidenceRegistry.cjs:136-190](file:///C:/dev/PaperQuay/electron/backend/qaEvidenceRegistry.cjs#L136-L190)、[useQaStreaming.ts:550-554, 646-650](file:///C:/dev/PaperQuay/src/features/reader/hooks/useQaStreaming.ts#L550)、[qaHookHelpers.ts:677-690](file:///C:/dev/PaperQuay/src/features/reader/hooks/qaHookHelpers.ts#L677)、[useQaCitations.ts:199-289](file:///C:/dev/PaperQuay/src/features/reader/hooks/useQaCitations.ts#L199)、[readerQaCitations.ts:227-243, 356-375](file:///C:/dev/PaperQuay/src/features/reader/readerQaCitations.ts#L227)、[reader.ts:920-949](file:///C:/dev/PaperQuay/src/types/reader.ts#L920)
  - **修订方案（保护 `tests/readerAttachmentLifecycle.test.ts:115-117`）**：**严禁放宽 `matchesAttachment()` 或盲目用当前附件回填全部引用**。以请求发起时的不可变来源快照为基准，仅对本次请求、同论文、同修订、无冲突字段的引用补齐来源身份（衔接 `qaRetrievalToolbox.cjs:898-926` 变更屏障）；一次打通展示标签、`DocumentChatCitation.noteId` 类型、Markdown、HTML 回答、跳转、持久化与保存笔记七条链路。
- **[B-P0-1b]（Codex 补出）`noteAnchorBlocks.cjs` 将 `pageIndex: null` 转为 `0`，保存笔记时伪造 `P1` 锚点**
  - **位置**：[noteAnchorBlocks.cjs:76-103](file:///C:/dev/PaperQuay/src/shared/noteAnchorBlocks.cjs#L76-L103)、[readerQaNote.ts:20-46](file:///C:/dev/PaperQuay/src/features/reader/readerQaNote.ts#L20-L46)
  - **方案**：先判 `citation.pageIndex !== null && citation.pageIndex !== undefined` 再转数值，无页码证据保留为无定位来源并补传 `attachmentId`/`contentHash`，同时严守 `paperquay://anchor/<id>` 与 `noteAnchorBlock` 不变量。
- **[B-P0-2] `LongDocOverviewPanel` 持续挂载切篇状态串篇（与章节交互、范围过滤、前缀去重合并为统一交付包）**
  - **位置**：[AssistantSidebar.tsx:469-496](file:///C:/dev/PaperQuay/src/features/reader/AssistantSidebar.tsx#L469-L496)、[LongDocOverviewPanel.tsx:120, 144-215, 587, 676](file:///C:/dev/PaperQuay/src/features/reader/LongDocOverviewPanel.tsx#L144-L169)
  - **修订方案**：隔离 `key` 绑定 `(documentKey, sourceRevision)`；明确切篇时后台生成任务的暂停/进度续接策略；保留原有按钮 `forceRegenerate: false`（保护 `tests/r4ReaderUx.test.ts:1108-1143`），另增独立次级按钮「强制重新生成」；将章节跳转/提问回调、`selectedChapters` 闭环与下述 `B-P1-1` / `B-P1-5` **绑定在同一 Phase 交付**，避免先开入口放大重复注入。
- **[B-P1-1] `nodeId`/`nodeIds` 在 `localRag.ts:312-325` 被静默过滤**：透传至后端并用不连续章节验证最终 SQLite 检索结果。
- **[B-P1-2] `skipFullTextWhenReady` 缺少对新 MinerU 解析与提取器版本的轻量失效校验**（[localRag.ts:1395-1419](file:///C:/dev/PaperQuay/src/services/localRag.ts#L1395)）：增加不读全书的轻量版本/mtime 失效探针，保留长书快速路径。
- **[B-P1-3] Map-Reduce 保真率展示误导**（[qaSynthesisMapReduce.cjs:644-684](file:///C:/dev/PaperQuay/src/shared/qaSynthesisMapReduce.cjs#L644)、[ChatMessageRow.tsx:256-264](file:///C:/dev/PaperQuay/src/features/reader/chat/ChatMessageRow.tsx#L256)）：保留兼容字段 `fidelityRate`（满足 `qaSynthesisMapReduce.test.ts` 与 `E2E` 断言），新增正文直接引用率、遗漏数与未知引用数并在 UI 分级告警。
- **[B-P1-4] Responses API 非 delta 完成事件丢失回答 + 非流式响应体超时泄露 `AbortError`**（[sseStreamParser.cjs:250-270](file:///C:/dev/PaperQuay/electron/backend/sseStreamParser.cjs#L250)、[aiCommands.cjs:1944-1968](file:///C:/dev/PaperQuay/electron/backend/aiCommands.cjs#L1944)、[openAiTransport.cjs:411-430](file:///C:/dev/PaperQuay/electron/backend/openAiTransport.cjs#L411)）：无 delta 且无工具调用时回退合并结果，防止重复输出；响应体读取超时转为 `TimeoutError`。
- **[B-P1-5] 锁定章节正文在长文档下被双重注入且位置无法复用前缀缓存**（[longDocQaHelpers.ts:21, 607-624](file:///C:/dev/PaperQuay/src/features/reader/longDocQaHelpers.ts#L607)、[qaPromptSystem.cjs:148-153](file:///C:/dev/PaperQuay/src/shared/qaPromptSystem.cjs#L148)、[qaPrompt.cjs:134-152](file:///C:/dev/PaperQuay/electron/backend/prompts/qaPrompt.cjs#L134)）：拆分 `lockedSectionTitle` 与 `lockedSectionContent`，正文严格仅置入一次、固定于 `historyMessages` 之前的用户上下文消息槽位（不提升到系统指令），同步迁移 `tests/r4ReaderUx.test.ts:408-415`。
- **[B-P1-6] 网络 Rerank 阻塞读 Worker 队列与 30s 超时错配**（[ragWorker.cjs:119-124](file:///C:/dev/PaperQuay/electron/backend/ragWorker.cjs#L119)、[ragWorkerHost.cjs:64-65, 128-137](file:///C:/dev/PaperQuay/electron/backend/ragWorkerHost.cjs#L64)、[rerank.cjs:25, 1060-1100](file:///C:/dev/PaperQuay/electron/backend/rag/rerank.cjs#L1060)）：
  - **修订架构（严禁单次超时直接杀 Worker，保护 `tests/ragWorkerHost.test.ts:82-102`）**：拆为三步「① Worker 本地检索返回候选池与来源版本快照 → ② 异步网络层统一超时/取消预算执行 Rerank → ③ Worker 基于同版本快照执行排除检查与引用扩展」，完整保留 `ragStore.cjs:32-37` 来源屏障、`retrieval.cjs:2436` 重排后扩展、`aiCommands.cjs:905` 动态排除与快照屏障。
- **[B-P1-7] 跨标签 `synthesis_chapter_progress` 缺 `requestId` 过滤 + 流完成覆盖新标题/复活已删会话**（[useQaStreaming.ts:470-483, 619-622](file:///C:/dev/PaperQuay/src/features/reader/hooks/useQaStreaming.ts#L619)）。
- **[B-P1-8] 多篇共享向量缺 `signal` 取消 + 多轮问答重试边界明晰化**（[localRag.ts:2342](file:///C:/dev/PaperQuay/src/services/localRag.ts#L2342)；若为 [qaAgenticLoop.cjs:442](file:///C:/dev/PaperQuay/electron/backend/qaAgenticLoop.cjs#L442) 引入有限重试，须同步定义最大尝试数、总截止时间与计费边界并更新 [tests/qaAgenticLoop.test.mjs:48](file:///C:/dev/PaperQuay/tests/qaAgenticLoop.test.mjs#L48)）。
- **B-P2（3 项）**：`B-P2-1` MCP/CLI `indexPipeline.cjs:1120` 换模型重索引失败保护与 staged 切换窗口；`B-P2-2` Agentic Loop 非证据大工具结果折叠与 LaTeX 估算统一；`B-P2-3` SSE 非 JSON 心跳帧兼容。

---

### 域 C：阅读器、PDF 渲染器、MinerU 块视图、解析修订与翻译/RetainPDF（17 项）

- **[C-P0-1] 还原解析修订后重开，`customOnly: true` 跳过哈希校验使旧译文复活**
  - **位置**：[useDocumentTranslation.ts:368-415, 658-717](file:///C:/dev/PaperQuay/src/features/reader/useDocumentTranslation.ts#L658-L717)、[readerTranslationCache.ts:549-562, 630-646](file:///C:/dev/PaperQuay/src/features/reader/readerTranslationCache.ts#L630-L646)
  - **修订方案**：因 `readerTranslationCache.ts:630-646` 写盘采用旧新合并，必须在缓存服务层新增**显式按块删除 API**（复用文档修订、语言、写入队列与 generation 机制，同步清理主/备缓存与基线）；重开后的异步校验携带恢复代次与源版本（不误删刚产生的新译文），对已知还原块校验前不先展示历史译文，保留无哈希旧缓存兼容。
- **[C-P0-2] RetainPDF `retryStage` 原地复用 `record` 双轮询、同 `jobId` 下载路径冲突与跨任务事件覆写**
  - **位置**：[retainPdfIntegration.cjs:1390-1407, 1455-1476, 1566-1577, 1640-1695, 2054-2114](file:///C:/dev/PaperQuay/electron/backend/retainPdfIntegration.cjs#L2054-L2114)
  - **修订方案**：每轮启动/重试创建新记录、独立 `AbortController`、**代次专属临时下载路径**（避免同 `jobId` 重试时旧取消分支删除新下载文件）；将任务代次校验放入 `applyPaperChange` 事务回调；过期任务妥善完成远端取消补偿但禁止向 UI 广播，完整保留 [tests/retainPdfStageRetryFlow.test.mjs:207-269](file:///C:/dev/PaperQuay/tests/retainPdfStageRetryFlow.test.mjs#L207) 全部契约。
- **[C-P1-1] `usePdfScrollRestore` 自回环滚动恢复竞态**（[usePdfScrollRestore.ts:209-218, 509-574](file:///C:/dev/PaperQuay/src/features/pdf/hooks/usePdfScrollRestore.ts#L550)）：**禁止简单把 `>` 改为 `>=`**（渲染阶段预写 ref 会导致合法外部跳转时间戳相等被跳过）；改为显式记录本组件发出键与外部命令代次。
- **[C-P1-2] 同附件改名时 `localPdfPath` 触发整棵 `ReaderDocumentSession` 重挂载**（[DocumentReaderTab.tsx:91-117](file:///C:/dev/PaperQuay/src/features/reader/DocumentReaderTab.tsx#L91-L117)）：仅在**同附件 ID、同内容哈希、同修订号**的路径变更时免重挂载走热同步，严格保留附件变体/替换/暂停的会话边界，过 `pdfRenameReaderSync` / `readerAttachmentLifecycle` / `dirtyReaderEditor` 全套单测。
- **[C-P1-3] 跨页 PDF 划词丢失位置 + 拖选 180ms 误提交**（[pdfPageDomUtils.ts:149-177](file:///C:/dev/PaperQuay/src/features/pdf/pdfPageDomUtils.ts#L149)、[usePdfSelection.ts:199-214](file:///C:/dev/PaperQuay/src/features/pdf/hooks/usePdfSelection.ts#L199)）：保留完整跨页文本与页范围（不以首页单矩形冒充跨页高亮）；指针拖拽期间暂缓自动提交。
- **[C-P1-4] 双栏对照同步等待未就绪几何卡住 + 页内位置漂移**（[ReaderWorkspace.tsx:490-511](file:///C:/dev/PaperQuay/src/features/reader/ReaderWorkspace.tsx#L490)、[usePdfScrollRestore.ts:684-697](file:///C:/dev/PaperQuay/src/features/pdf/hooks/usePdfScrollRestore.ts#L684)）：补充几何就绪重试/超时释放与 `pageOffsetRatio` 页内比例对齐。
- **[C-P1-5] `mineruParseWorker.ts` 崩溃仅 reject 且未 `terminate()`、缺取消/超时**（[mineruParseWorker.ts:93-99, 227-228, 335-340](file:///C:/dev/PaperQuay/src/features/reader/mineruParseWorker.ts#L93)）：注意 `:335-340` 存在 Transferable，崩溃后已转移缓冲区不可直接原地同步重试，需改由可重试输入源或重新读取后回退。
- **[C-P1-6] 解析修订未传播至 PDF 覆盖层、纯 PDF 译文浮窗与“向 AI 提问此块”**（[DocumentReaderTab.tsx:356-360](file:///C:/dev/PaperQuay/src/features/reader/DocumentReaderTab.tsx#L356)、[useQaCitations.ts:424](file:///C:/dev/PaperQuay/src/features/reader/hooks/useQaCitations.ts#L424)）：区分原始几何、有效文本与隐藏状态分层透传（不粗暴合并为单数组）。
- **[C-P1-7] `BlockViewer` 切显示模式或衬线字体未重置虚拟高度索引**（[BlockViewer.tsx:1709-1724](file:///C:/dev/PaperQuay/src/features/blocks/BlockViewer.tsx#L1709)）：重置高度同时保持当前阅读锚点稳定。
- **[C-P1-8] 划词翻译前端未接通既有后端取消能力**（[useDocumentTranslation.ts:1856-1905](file:///C:/dev/PaperQuay/src/features/reader/useDocumentTranslation.ts#L1856)、[aiCommands.cjs:998-1013, 1297](file:///C:/dev/PaperQuay/electron/backend/aiCommands.cjs#L998)）：透传 `AbortSignal` 与 `requestId` 复用现有后端取消通道，无需新增 IPC。
- **C-P2（7 项）**：`C-P2-1` `attachmentRequest` 消费后未清理；`C-P2-2` `restoredAnnotations` 极快开关竞态；`C-P2-3` `handleNotePaperClick` 缺代际防抖；`C-P2-4` `readerResourceBudget` `break` 改 `continue`、缩略图隐藏态停渲与远距裁剪页 `cleanup()`；`C-P2-5` 表格单格复制误转 Markdown 表；`C-P2-6` 编辑重译后文案仍写“基于原始识别”及重开翻译标签进度接续；`C-P2-7` RetainPDF 终步附加遇乐观锁冲突按 `RETAINPDF_MAX_ATTACH_ATTEMPTS` 重试。

*(注：原 C-P1-4「PDF 查找无防抖」经 Codex 核实已由 `pdfjs-dist` 内部 250ms 防抖覆盖，已移除。)*

---

### 域 D：应用外壳、文库主视图、笔记系统与知识图谱（18 项）

- **[D-P1-1]（原 D-P0-1 校准）非文库激活态未门控 `useDesktopPdfDrop`**（[useImportFlow.ts:446-456](file:///C:/dev/PaperQuay/src/features/literature/hooks/useImportFlow.ts#L446)）：按活动工作区门控，保留 `preload.cjs:95-120` 可信事件与导航拦截保护。
- **[D-P1-2] `TaskCenter`（`z-[190]`）层级压过模态 `Dialog`（`z-[120]`）**（[taskCenter.tsx:115](file:///C:/dev/PaperQuay/src/ui/taskCenter.tsx#L115)、[dialog.tsx:219](file:///C:/dev/PaperQuay/src/ui/dialog.tsx#L219)）：重排全局层级并核查模态期焦点与点击穿透。
- **[D-P1-3] `CommandPalette` 仅依赖 `revision` 不刷新动态 `isAvailable()`**（[commandPalette.tsx:54-58](file:///C:/dev/PaperQuay/src/ui/commandPalette.tsx#L54)）。
- **[D-P1-4] 嵌套 `Dialog` 乱序卸载锁死 `body.style.overflow`**（[dialog.tsx:192-209](file:///C:/dev/PaperQuay/src/ui/dialog.tsx#L192)）：改用栈引用计数。
- **[D-P1-5] `backgroundTasks.ts` 空 `sourceType` 永不摘除 `'default'`**（[backgroundTasks.ts:311-337](file:///C:/dev/PaperQuay/src/services/backgroundTasks.ts#L311)）。
- **[D-P1-6] 批量保存译版语言 N 次循环重载 + `refreshAll()` 增量/全量解耦**（[useBatchOperations.ts:477-489](file:///C:/dev/PaperQuay/src/features/literature/hooks/useBatchOperations.ts#L477)、[useLibraryCatalog.ts:839-884](file:///C:/dev/PaperQuay/src/features/literature/hooks/useLibraryCatalog.ts#L839)）：移除循环内重载；拆出增量更新与全量对账双路径，保留全量差异删除清理语义。
- **[D-P1-7] `LiteraturePaperDetails` 抽屉关闭/多选卸载丢脏稿 + 冲突刷新失败/翻页离屏恢复边界**（[LiteratureLibraryView.tsx:591-596, 1309-1340](file:///C:/dev/PaperQuay/src/features/literature/LiteratureLibraryView.tsx#L591)、[LiteraturePaperDetails.tsx:673-677, 746-751](file:///C:/dev/PaperQuay/src/features/literature/components/LiteraturePaperDetails.tsx#L673)）。
- **[D-P1-8] 笔记侧栏改元数据（置顶/收藏/移目录）触发脏编辑伪冲突并停用自动保存**（[externalSync.ts:95-134](file:///C:/dev/PaperQuay/src/features/notes/editor/externalSync.ts#L95)、[NoteEditor.tsx:684-697](file:///C:/dev/PaperQuay/src/features/notes/NoteEditor.tsx#L684)）：同时覆盖事件与 props 两条入口。
- **[D-P1-9] Vault 自动/手动同步绕过 `useExternalNoteSyncBridge` + 切笔记图谱卸载编辑器丢 Undo + `[[` 被筛选截断 + 文件夹错误吞没**（[App.tsx:230](file:///C:/dev/PaperQuay/src/app/App.tsx#L230)、[NotesWorkspace.tsx:1254-1545, 2280-2295](file:///C:/dev/PaperQuay/src/features/notes/NotesWorkspace.tsx#L2280)）：隐藏保活编辑器时停用其编辑快捷键并注意内存控制。
- **[D-P1-10] 知识图谱切页取消加载卡死 + `Escape` 误关检查器 + 定位孤立文献反被折叠 + 连接静默截断在 32 条**（[KnowledgeGraphWorkspace.tsx:615, 717-785, 1649-1668](file:///C:/dev/PaperQuay/src/features/graph/KnowledgeGraphWorkspace.tsx#L717)、[graphEvents.ts:174-180](file:///C:/dev/PaperQuay/src/features/graph/graphEvents.ts#L174)）。
- **D-P2（8 项）**：`D-P2-1` `handleJumpToReader` 闪回文库与图谱标签图标；`D-P2-2` `reloadAfterPaperUpdate` MinerU 查询口径与导入关闭取消在途任务；`D-P2-3` `LiteratureFilterPopover` 内部滚动重算；`D-P2-4` 右侧大纲双次解析与 `externalSync` 高频重绑；`D-P2-5` 手动 `Ctrl+S` 失败提示；`D-P2-6` 图谱 `fcose` 进度提示与深色填充残留；`D-P2-7` 巨型组件拆解（`useReaderDocument` 2778 行 / `Reader` 2325 行 / `LiteratureLibraryView` 1692 行 / `useLibraryCatalog` 1425 行）；`D-P2-8` `buildUnifiedCatalog.cjs`（1291 行）元数据单一事实源收敛。

*(注：原 D-P1-3 中 `PaperAttachments` 缺 `key` 与 `useMetadataJobs.ts:791` 批量循环经 Codex 核实为误报，已移除。)*

---

## 三、修订后的分阶段实施路线图（按退出条件门禁推进，不做拍脑袋工期估算）

> 视觉重塑（Phase 4）在用户选定配色与图标后可独立并行分支推进，与后端/功能变更保持边界隔离便于回归定位。

| 阶段 | 包含范围 | 阶段退出条件（全部通过方进入下一阶段） |
|---|---|---|
| **Phase 0：数据安全、恢复状态机与来源一致性** | `A-P0-0`（启动 marker 顺序）、`A-P1-1`（回滚状态机与未知步骤 fail-closed）、`A-P0-1`（云端浅深分级缓存与 Windows 批量属性探测）、`A-P1-2`（Vault 外部编辑基线保护且遵守取消零写盘）、`A-P1-3`（三处 `replaceWithSnapshot` 审计与安全化）、`C-P0-1`（翻译缓存显式按块删除）、`C-P0-2`（RetainPDF 代次与专属下载路径）、`B-P0-1a/b`（引用不可变快照、七链路 `N`/`ANN` 与禁止 `Number(null)===0` 伪造 P1） | 故障注入、中断重启恢复、云端占位零内容读、历史附件拒绝、并发取消与跨任务隔离回归测试全部通过 |
| **Phase 1：用户直观痛点优先交付（专题 T1 / T2 / T3 Step 1）** | `T2`（工具栏 5 处按钮与 Combo Split 修复）、`D-P1-1`（PDF 拖放门控）、`T1`（MCP/CLI/Skills 4 卡重构、`env-free` 清理、显式空选零写入、分层连接自检、Diff 预览）、`T3 Step 1`（批次预设 `20/50/100/200/全部`、默认并发暂保 `3`、独立落盘定时器、页窗口/字节预算、结构化 429 AIMD、按 sender 共享监听） | Electron CDP 实测 479/480/639/640/799/800 容器断点图标几何；MCP 双向切换与预览/同步一致性通过；视觉重析大批量与连续 429 压测达标 |
| **Phase 2：阅读器、长文档 AI 与笔记/图谱主链路闭环** | `B-P0-2` + `B-P1-1` + `B-P1-5`（长文档概览隔离 + 章节选择 + `nodeId` 透传 + 前缀去重打包交付）、`B-P1-2/3/4/7/8`、`C-P1-1/2/3/4/5/6/7/8`、`D-P1-2/3/4/5/8/9/10` | 标签切换、重开、来源替换、不连续章节检索、长文档多轮前缀去重、图谱取消重入、笔记元数据改写不触发伪冲突全部验收通过 |
| **Phase 3：高并发扩容与大库性能专项** | `T3 Step 2`（经压测开放最高 16 并发并评估默认值）、`B-P1-6`（三步解耦 Rerank 保留屏障与单超时不杀 Worker）、`PDF 质量巡检` 并发池化、`D-P1-6/7`（文库增量/全量双路径与脏稿保护）、`A-P1-4/5/6/7/8`（外部写入防风暴、启动异步化、Windows `EBUSY` 重试） | 16 并发峰值内存/429 恢复、Rerank 排队隔离、大库巡检断点续跑、主线程启动延迟实测通过 |
| **Phase 4：学术视觉系统与品牌图标全量换新（可确认后独立并行）** | 落地用户选定的配色方案（A/B/C）与图标方案（I/II/III），更新 `index.css`、`HtmlAnswerFrame`、`LiteratureLibraryView:1296,1319`、`graphStyles`、`annotationColors` 新建预设、`main.cjs`、`public/icon.svg` + `scripts/build-icons.cjs`、`docs/ui-design-system.md` | `uiContrast`、`uiDesignTokens`、`uiA11yI18n`、双主题/双语言/窄窗/1.5x DPI `PAPERQUAY_AXE=1` 及安装版 16–256px 图标清晰度人工核验通过 |
| **Phase 5：架构深化与长期去债** | 拆解 4 个巨型模块、收敛三端目录元数据单一事实源、MCP/CLI 压缩与懒加载、`A/B/C/D` 剩余 P2 项清理 | 行为契约零回归、重复来源消除、完整全量测试通过 |

---

## 四、补全后的全链路验收门禁矩阵（对齐 `AGENTS.md`）

| 专项领域 | 必测验收场景 |
|---|---|
| **数据恢复** | 原库移走后即退出、新库移入后即退出、WAL/SHM 占用、回滚二次失败、跨卷移动、未知步骤 fail-closed、启动 marker 不预创建空目录 |
| **云端文件** | 占位文件零字节读取、浅/深缓存隔离不互污染、权限拒绝、断连路径、加密与损坏文件契约保持 |
| **段落翻译** | 修订→翻译→还原→关闭→重开、新旧模型目录、按块删除与写入队列竞态、异步校验不误删新译文、无哈希旧缓存兼容 |
| **RetainPDF** | 原地重试、派生重试、取消后 2.5s 内立即重试、下载阶段取消、过期回调屏蔽与远端取消补偿、同 `jobId` 临时文件隔离 |
| **AI 问答与引用** | 原附件、替换附件（`sourceRevision >= 1`）、跨论文、历史引用拒绝、`N`/`ANN`、无页码不伪造 P1、HTML 回答、存笔记与锚点回跳 |
| **RAG 与长文档** | 排队期间文献退出、来源版本变化屏障、HTTP 超时回退且不误杀同 Worker 其他读请求、不连续章节节点子树过滤、前缀单次注入 |
| **视觉重析** | `20/50/100/200/全部`、并发 `1/4/8/16`、连续 429 与 `Retry-After`、独立 1500ms 定时落盘、单页密集块与跨页大批次字节预算 |
| **MCP / CLI / Skills** | JSON/TOML 同步、`env-free` 双向切换不残留且不删用户自定义 env、显式空选零写入、未接入默认不勾选、外部变更指纹保护、打包运行时自检 |
| **UI 与视觉** | 479/480/639/640/799/800px 容器断点图标几何、双主题/双语言/1.5x DPI、键盘焦点、模态 Z-Index、设置区可访问名称、16–256px 安装版图标 |

**最终合并与发布门禁**：`git diff --check` → `npm run lint` → `npm run typecheck` → `npm run build` → 默认并行全量 `npm test` → `npm run mcp:bundle` + `node scripts/mcp-doctor.cjs --ci` + `npm run mcp:doctor` → `npm run skills:check` → `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` → `npm run verify:desktop` → 发布候选运行一次 `npm run release:preflight` 与隔离配置安装版 `PaperQuay.exe` 实测。

---

## 五、面向用户的 4 项最终拍板决策

1. **是否认可 4 大用户专题**（MCP/CLI/Skills 重构、工具栏图标修复、视觉重析扩容、学术视觉与图标换新）？
2. **视觉重析扩容策略**：是否批准「支持全部块 + 最高 16 并发」的目标，并按 Codex 建议**先维持默认并发 `3`**，待内存/限流/定时落盘压测过关后再开放高并发与评估默认值？
3. **配色与图标选型**（参考上方已渲染的深浅双主题与多尺寸实寸预览）：
   - **配色**：**方案 A（牛津典藏蓝，双方共同主推，全项对比度与 ≥30° 色相间距已复算通过）** / 方案 B（普鲁士石板靛） / 方案 C（剑桥典藏酒红）？
   - **图标**：**方案 I（典藏泊岸）** / 方案 II（瑞士 PQ 标） / 方案 III（藏书票）？
4. **实施授权边界**：建议**先批准修订后的 Phase 0 + Phase 1（及若确认配色/图标可同步推进的 Phase 4）**，待数据恢复、引用来源、缓存一致性和并发控制实测过门禁后，再继续推进 Phase 2 → Phase 3 → Phase 5。
