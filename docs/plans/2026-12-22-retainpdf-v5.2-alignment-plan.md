# PaperQuay × RetainPDF v5.0.8–v5.2.0 对齐评估与适配计划

- 日期：2026-12-22
- 状态：**实施完成（全部自动工程门禁通过，待 Windows 实机双应用联调验收与用户确认提交）**
- 实施收口（D1–D3 均按推荐方案落地）：
  - Batch 1（U1、U3–U7）+ Batch 3（U8）：`retainPdfIntegration.cjs` 与 3 套后端测试已完成（61/61 pass）。
  - Batch 2（U2）：`RetainPdfTranslationPanel.tsx`、`retainPdf.ts` 与 `retainPdfUi.test.ts` 已完成（33/33 pass）。
  - Batch 3（U9–U10）：`attach_translated_pdf` `variant`、Skills、MCP 文档与用户手册已完成（15/15 pass，`mcp:bundle` + `mcp-doctor --ci` 46 工具全绿）。
- 代码基线：
  - `PaperQuay`：`main` `b529e5c`（`v0.6.22`，上次 RetainPDF 对齐基线为 `2026-12-12` 的 `retain-pdf v5.0.7`）
  - `retain-pdf`：`https://github.com/Dongyurocket/retain-pdf` `main` `85a1dd0`（`v5.2.0`，相对上次基线 `2175b8b` `v5.0.7` 跨越 `v5.0.8`、`v5.0.9`、`v5.0.10`、`v5.0.11`、`v5.1.0`、`v5.2.0` 共 6 个版本）
- 关联文档：
  - [2026-12-12 RetainPDF v5.0.7 对接升级、MCP/Skills 优化与科研技能融合计划](2026-12-12-retainpdf-v5-mcp-skills-and-research-qa-evolution-plan.md)
  - [MCP 与 Agent 接入文档](../MCP_AGENT_INTEGRATION.md)
  - [用户手册（中文）](../USER_MANUAL.zh-CN.md)
- 核验口径与工程红线：
  - **证据来源**：全部结论均基于拉取 `Dongyurocket/retain-pdf`（`2175b8b..85a1dd0`）源码逐文件 diff 与 PaperQuay 现行源码逐行比对；标注为**源码核验**的项均附确切文件与行号。
  - **工程红线**：① 当前仅输出计划文档，未改动任何业务代码或测试；② 后续实施严禁读写用户真实数据目录（`%APPDATA%\PaperQuay`、`%APPDATA%\retain-pdf-desktop`），全部自动化测试须在隔离临时目录中运行；③ 保持对 RetainPDF `v5.0.7–v5.2.0` 的向后兼容。

---

## 0. 执行摘要与待拍板决策

### 0.1 核心结论

> **好消息（无 P0 断链）**：与上次 `v5.0.7` 存在 `safe:v1:` 凭证密文导致 100% 401 阻断不同，本次 `retain-pdf v5.0.8–v5.2.0` **没有破坏 PaperQuay 主链路的 P0 破坏性变更**：
> 1. `v5.0.8` 完整落地了双方约定的 `supports_desktop_credential_ref` + 白名单 `env:` 凭证引用 + `desktop_credentials` 脱敏摘要，与 PaperQuay 现行实现（`electron/backend/retainPdfIntegration.cjs:486-505`）**完全匹配**；
> 2. Rust `CreateJobInput` / `OcrInput` / `TranslationInput` / `RenderInput` / `RuntimeInput` 的 `#[serde(deny_unknown_fields)]` 白名单未移除任何 PaperQuay 当前发出的字段，常规任务不会触发 JSON 反序列化 HTTP 400。
>
> **需要调整（7 项 P1 真实缺陷/行为漂移 + 3 项 P2 新能力与双 MCP 协同）**：
> - **2 项 P1 真实功能缺陷**：① `probeRetainPdf` 仅给 `GET /api/v1/capabilities`（后端每次无缓存派生 Python+Node 子进程，上限 6s）分配 `1500ms` 超时，Windows 冷启动下易误判服务未运行；② 前端 `RetainPdfTranslationPanel` 对真实 `StageRetryActionView` 结构判断有误，导致**「原地重渲染」按钮在真实 RetainPDF 上永远不会显示**，且翻译完成（`ready`）态缺少重渲染/重跑入口。
> - **5 项 P1 参数与语义漂移**：`batch_size` 仍默认 `8`（静默覆盖 v5.1.0 统一单条直发 `1`）；空 `paddleApiUrl` 仍硬填官方 URL（破坏旧版自动分片与 `>100MB` 豁免）；`desktop-config.json` 双 schema `translationOptions` 合并优先级倒置 + 缺少 `reasoning_effort` / `rpr_font_weight` 白名单校验及淘汰配置归一化；阶段重试缺少 `bypass_cache` 与 `mode: "current_settings"`；默认 `runtime.timeout_seconds = 7200` 屏蔽了 v5.0.9 长文档自适应超时缩放（最高 14400s）。
> - **3 项 P2 能力与生态协同**：接入 v5.2.0 `capabilities.defaults` 与 `runtime-ports.json` 元信息实现无 `desktop-config.json` 零配置兜底；明确 **PaperQuay MCP 不再重复封装翻译工具**，改为在 PaperQuay Skills/文档中与 RetainPDF v5.2.0 原生 50 工具 MCP 双向打通；同步用户手册与旧计划收口口径。

### 0.2 `retain-pdf v5.0.8 → v5.2.0` 逐版本影响速览

| 版本 | 上游核心变更 | 对 PaperQuay 影响 | 对应调整项 |
| --- | --- | --- | --- |
| **`v5.0.8`** (`6e821d8`) | 落地 `credential_ref` 白名单解析、`safe:v1:` 返回 `400 encrypted_credential_rejected`、`/capabilities` 脱敏凭证摘要、保存凭证自动热重启 | **已对齐，正向收益**（此前 PaperQuay 已提前实现对应消费端） | 无需改动（保持覆盖测试） |
| **`v5.0.9`** (`e24b9df`) | 快队列双向窃取、工作量加权并发、**长文档默认进程超时自适应放宽**（`1800s → min(pages×45, 14400s)`） | **受 PaperQuay 覆盖影响**：PaperQuay 未配 `processTimeoutSeconds` 时硬传 `7200s`，触发显式超时锁定，>160 页文档无法放宽到 `14400s` | **U7** |
| **`v5.0.10`** (`08c4d89`) | Worker 产物契约加固、取消传播防复活、`POST /cancel` 返回真实落库状态、已取消任务阶段视图不再全标 `failed`、`queued` 孤儿回收 | **正向收益**；PaperQuay 取消后不自动挂回原译版属安全默认，无需强改 | 兼容验证 |
| **`v5.0.11`** (`e2f95ad`) | PaddleOCR-VL-1.8 跨页三开关默认改回 `false`；`retry-stage` 新增 **`mode: "current_settings"`** 支持按最新设置全量重跑；保存 `original_page_ranges` | **部分滞后**：VL-1.8 显式布尔透传已兼容；PaperQuay 彻底重跑尚未接入 `mode: "current_settings"` | **U6** |
| **`v5.1.0`** (`1646ff4`) | 纯 Pillow 扫描遮盖升级；**默认 `batch_size=1`**；空 `paddle_api_url` 不再填官方地址；`workers=0` 细化为 `64/16/4`；**`reasoning_effort` 严格白名单**；隔离顶层 `translationOptions` 与 `developerConfig.translationOptions` 双 schema；淘汰 5 项死配置（`precise`/`toc_context="rules"`/`extra_formats`/`compile_workers`/`classify_batch_size`）；`retry-stage` 新增 **`bypass_cache`** | **多项 P1 行为漂移**：PaperQuay 仍默认 `batch_size=8`、硬填官方 `paddle_api_url`、双 schema 合并顺序倒置、未做 `reasoning_effort`/`rpr_font_weight` 过滤、重翻未带 `bypass_cache` | **U3、U4、U5、U6** |
| **`v5.2.0`** (`85a1dd0`) | 发布 **50 工具全权 MCP v2**（Python + 单文件 Node `server.cjs` 随安装包分发）与 4 套 Agent Skills（内置 PaperQuay 联动流程）；`/capabilities` 新增 **`defaults`** 与 `ai_service`；`runtime-ports.json` 新增 `app_version`/`data_root`/`mcp_compatible` | **架构边界升级 + 零配置新能力**：PaperQuay Skills 尚未补充双向联动；可借助 `capabilities.defaults` 实现无 `desktop-config.json` 兜底；同时排查出 `/capabilities` 1500ms 超时缺陷与 `stage-actions` 前端契约缺陷 | **U1、U2、U8、U9、U10** |

### 0.3 待用户拍板的 3 个设计决策

在启动代码实施前，请确认以下 3 项取舍：

1. **决策 D1（默认 `runtime.timeout_seconds` 对齐策略 — 对应 U7）**：
   - **推荐（默认对齐 `1800` 触发自适应）**：当 `desktop-config.json` 未显式设置 `processTimeoutSeconds` 时，若检测到 RetainPDF 为 `v5.0.9+`（或 `capabilities.supports_desktop_credential_ref === true`，该字段自 v5.0.8 引入且所有现行/后续版本含 v5.0.9 自适应缩放），将默认 `runtime.timeout_seconds` 改为 **`1800`**（对齐 RetainPDF 自身默认值及 MCP `jobs.mjs:129`），让 >40 页文档自动按 `min(pages×45, 14400)` 放宽至最高 4 小时；仅对旧版（不支持 `supports_desktop_credential_ref`）维持 `7200` 回退；用户显式配置的 `processTimeoutSeconds` 始终原样透传。
   - **备选（保持 `7200` 不变）**：继续对未显式配置任务固定传 `7200`（保证 1–160 页固定 2 小时上限，放弃 160–320 页自动放宽到 4 小时）。
2. **决策 D2（`RetainPdfTranslationPanel` 完成态 `ready` 操作暴露 — 对应 U2）**：
   - **推荐（适度暴露高价值重渲染动作）**：修复 `stageAvailable` 契约 Bug 后，在 `ui.phase === 'ready'` 时除现有「下载双栏对照 PDF」外，补充紧凑次按钮**「原地重渲染」**（复用已有译文，按 RetainPDF 最新排版设置重新出 PDF 并自动覆盖/附加）与**「按当前设置重跑」**（仅当 `stageActions` 明确可用且服务运行中时出现，不挤占面板高度）。
   - **备选（仅修复失败/取消态）**：保持 `ready` 态仅显示「下载双栏对照 PDF」，仅修复 `failed`/`canceled` 态下「原地重渲染」按钮不可见的 Bug。
3. **决策 D3（PaperQuay MCP × RetainPDF MCP v2 协同边界 — 对应 U9）**：
   - **推荐（职责正交 + 双向 Skill 指引 + 可选 `variant` 增强）**：正式收口不再在 PaperQuay MCP 内重复造轮子新增 `start_retainpdf_translation` 等代理工具；在 `skills/paperquay-library-manage/SKILL.md` 与 `docs/MCP_AGENT_INTEGRATION.md` 补充与 RetainPDF v5.2.0 MCP 的标准协作回路，并在 PaperQuay `attach_translated_pdf` MCP 工具中增加向后兼容的可选参数 `variant?: 'default' | 'sbs'`（允许外部 Agent 挂回 RetainPDF 双栏对照 PDF 时携带与桌面端一致的 `sbs` 命名变体）。
   - **备选（仅文档/Skill 对齐，不动 MCP Schema）**：完全不改 `attach_translated_pdf` 工具参数，只更新 Skill 与文档说明。

---

## 1. 接口、配置与行为逐项比对矩阵

### 1.1 需要调整的 10 项清单（U1–U10）

| 编号 | 级别 | 维度 | `retain-pdf v5.0.8–v5.2.0` 现状（源码核验） | `PaperQuay v0.6.22` 现状（源码核验） | 实际后果 |
| --- | :---: | --- | --- | --- | --- |
| **U1** | **P1（Bug）** | **`GET /api/v1/capabilities` 探针超时过短且无缓存** | `backend/rust_api/src/routes/capabilities.rs:7-12` + `services/capabilities.rs:100-117`：每次请求均**无缓存同步派生 Python 子进程**（`services.rendering.output.runtime_capabilities`，内部再以 3s 超时探 Node ≥22.8），Rust 侧超时上限 **6 秒**。 | `electron/backend/retainPdfIntegration.cjs:17, 361-383`：`probeRetainPdf` 对 `/health` 与 `/api/v1/capabilities` 共用 `RETAINPDF_HEALTH_TIMEOUT_MS = 1500` ms，且 `catch {}` 静默吞错导致 `isFullApi = false`、`running = false`。 | Windows 冷启动、杀软扫描或系统繁忙时，`/capabilities` 耗时 >1.5s 即误判 RetainPDF 未运行，触发重复 `spawn`、面板显示「未就绪」或启动等待误超时。 |
| **U2** | **P1（Bug）** | **`stage-actions` 契约失配导致「原地重渲染」恒不可见 + `ready` 态缺入口** | `backend/rust_api/src/services/jobs/facade/command/stage_retry_view.rs:57-67` & `models/view/job_types.rs:273-284`：`stages[]` 元素为 `{ stage, label, can_retry, reason, disabled_reason, action: { method, url, body: { stage } }, will_reuse, will_rerun, danger }`，**不含顶层 `create_new_job` 或 `mode`**。 | `src/features/literature/components/RetainPdfTranslationPanel.tsx:263-280`：`stageAvailable('render', false)` 在无 `create_new_job` 且无 `mode` 时返回 `false`（既有测试 `tests/retainPdfStageRetryFlow.test.mjs:81-83` 用手写 mock 掩盖了该问题）；且第 475 行仅在 `failed`/`canceled` 渲染阶段按钮，忽略了第 215 行已拉取的 `ready` 态。 | 连接真实 RetainPDF 服务时，「原地重渲染」按钮**永远不会渲染**；译版生成后也无法在面板直接原地重渲染或按新设置重跑。 |
| **U3** | **P1（漂移）** | **默认 `batch_size` 与 v5.1.0 失配** | `v5.1.0` `backend/rust_api/src/models/defaults.rs:31-34`、`frontend/src/js/config/workflow-defaults.ts:16-18`、`mcp/node/src/tools/jobs.mjs:127`：默认统一 **`batch_size = 1`**（单条直发协议最稳且 LLM 前缀缓存命中率最高）。 | `electron/backend/retainPdfIntegration.cjs:564`：`batch_size: positiveInteger(developer.batchSize, 8)` 仍默认 **`8`**。 | RetainPDF v5.1.0+ 默认配置用户经 PaperQuay 发起翻译时被静默切回旧批处理模式 `batch_size=8`，降低协议稳定性与前缀缓存命中率。 |
| **U4** | **P1（漂移）** | **空 `paddleApiUrl` 硬填官方 URL** | `v5.1.0` `frontend/src/js/features/workflow/payload.ts:140-142`、MCP `client.mjs:664-666`：留空时不填默认官方地址（传 `""` 或省略）；后端 `paddle.rs:97` 在 v5.1.0 虽补了 `is_default_or_empty_paddle_api_url`，但 v5.0.7–v5.0.11 后端见非空即视为自定义端点。 | `electron/backend/retainPdfIntegration.cjs:15, 518`：`paddle_api_url: cleanString(providerOptions.paddleApiUrl) || RETAINPDF_DEFAULT_PADDLE_API_URL`（硬填 `https://paddleocr.aistudio-app.com`）。 | 对接 RetainPDF v5.0.7–v5.0.11 时，空配置会被误判为自定义端点，**静默禁用本地 PDF 自动分片与 `>100MB` 上传豁免**。 |
| **U5** | **P1（漂移）** | **双 schema `translationOptions` 优先级倒置 + 严格白名单与死配置清理** | ① `v5.1.0` `desktop-config.js:469-476` & `desktop-persistence.ts:37-46, 98-103`：隔离顶层 `translationOptions`（camelCase 任务参数）与 `developerConfig.translationOptions`（snake_case 引擎/Agent 选项）；② `job_validation.rs:117, 186-194` 新增 `reasoning_effort` 严格白名单 `auto\|disabled\|none\|low\|medium\|high`；③ `job_validation.rs:206-211` 仅允许 `rpr_font_weight` 为 `300\|400`；④ v5.1.0 淘汰 `precise`、`toc_context="rules"`、MinerU `extra_formats`、`compile_workers`、`classify_batch_size`。 | ① `retainPdfIntegration.cjs:475-482` 以 `{ ...source.translationOptions, ...source.developerConfig }` 合并，旧 `developerConfig` 残留键会反盖最新顶层 `translationOptions`；② 第 610-613 行未校验 `reasoning_effort` 白名单；③ 第 645-647 行放行 `1..65535` 任意 `rpr_font_weight`；④ 仍原样透传已淘汰的 `precise`/`toc_context="rules"`/`extra_formats`。 | 用户在 RetainPDF v5.1.0+ 改了任务选项可能被旧 `developerConfig` 覆盖；配置含非标 `reasoning_effort`（如 `off`/`minimal`）或非常规 `rpr_font_weight` 时直接触发 HTTP 400。 |
| **U6** | **P1（漂移）** | **阶段重试缺少 `bypass_cache` 与 `mode: "current_settings"`** | ① `v5.0.11` `stage_retry.rs:61-68` & `stage_retry_request.rs:75-95`：新增 `mode: "current_settings"`（配合 `stage: "ocr", create_new_job: true, force_full_reprocess: true, overrides: { ocr, translation, render }`）按当前保存设置全量重跑并保留原页码范围；② `v5.1.0` `job_types.rs:302` & `stage_retry.rs:137`：新增顶层 `bypass_cache: bool`，前端重翻显式绕过翻译缓存（`StageRetryTools.tsx:122`）。 | `retainPdfIntegration.cjs:913-919, 1610-1618`：`retryRetainPdfStage` 写死 `mode: 'from_stage'`、未支持 `bypass_cache`，且「彻底重跑」只重跑旧任务快照，无法带当前最新配置重跑。 | 用户在 RetainPDF 改完模型/规则/术语后在 PaperQuay 点「仅重试翻译」易命中旧翻译缓存，点「彻底重跑」仍沿用失败前的旧快照参数。 |
| **U7** | **P1（漂移）** | **默认 `runtime.timeout_seconds = 7200` 屏蔽长文档自适应缩放** | `v5.0.9` `timeout_support.rs:35-42`：仅当 `runtime.timeout_seconds == 1800`（后端默认值）且 `workflow` 为 `book`/`translate` 且 `page_count > 40` 时，自动放宽至 `min(page_count × 45, 14400)`（最长 4 小时）；显式非 `1800` 值直接锁定不缩放。 | `retainPdfIntegration.cjs:676`：未配 `processTimeoutSeconds` 时硬填 `7200`。 | 对 >160 页长专著/长学位论文，2 小时上限反而低于 RetainPDF v5.0.9 自适应提供的最长 4 小时保护。 |
| **U8** | **P2（增强）** | **未利用 v5.2.0 `capabilities.defaults` 与 `runtime-ports.json` 元信息** | `v5.2.0` `services/capabilities.rs:30-36, 173` 新增 `defaults: { ocr_provider, translation_model, translation_base_url, render_engine }` 与 `ai_service`；`desktop/src/main/runtime-ports.js:81-83` 新增 `app_version`、`data_root`、`mcp_compatible`。 | `retainPdfIntegration.cjs:453-461, 1511-1537`：强依赖磁盘存在 `desktop-config.json`（缺失即抛错）；未解析 `runtime-ports.json` 的 `app_version`，也未从 `capabilities` 透出版本/`rpr_fit` 就绪状态。 | 独立运行 Rust API（仅靠环境变量）或自定义配置目录场景下无法启动翻译；状态面板缺少版本与引擎可用性诊断信息。 |
| **U9** | **P2（协同）** | **PaperQuay Skills 与 RetainPDF v5.2.0 全权 MCP v2 双向协同缺口** | `v5.2.0` 发布 50 工具 MCP v2（含安装包内置零依赖 `server.cjs`）及 4 套官方 Skills，并在 `skills/retainpdf-translate/references/integrations.md:5-24` 明确写了「PaperQuay ⇄ RetainPDF 联动闭环」。 | ① `skills/paperquay-library-manage/SKILL.md:17` 仅列工具名，未说明如何与 `retainpdf` MCP 协同（避免重复封装翻译工具，明确 `get_paper_details → retainpdf_translate_pdf → attach_translated_pdf` 含 `expectedUpdatedAt`/`language`）；② `attach_translated_pdf` MCP schema（`electron/mcp/mcpTools.cjs:1408-1427`）尚无可选 `variant`（如 `sbs`）。 | 外部 Agent 同时挂载 PaperQuay 与 RetainPDF MCP 时，缺少 PaperQuay 侧标准回挂与双栏对照变体约定；旧计划中预留的「在 PaperQuay MCP 封装 RetainPDF 工具」已过时应正式收口。 |
| **U10** | **P2（文档）** | **手册与计划文档版本口径滞后** | RetainPDF 已演进至 `v5.2.0`。 | `docs/USER_MANUAL.zh-CN.md:149` 仍写「支持 RetainPDF v5.0.7+」；`2026-12-12` 计划第 2.2 节仍保留「可选 P2 在 PaperQuay MCP 新增翻译工具」。 | 用户与维护者看到过时的兼容版本与 MCP 分工说明。 |

### 1.2 已核验完全兼容、无需改动的项（防误改清单）

| 核验点 | `retain-pdf v5.2.0` 源码位置 | `PaperQuay v0.6.22` 源码位置 | 结论 |
| --- | --- | --- | --- |
| 白名单 `credential_ref` 契约 | `job_validation.rs:22-86`、`capabilities.rs:59-71` | `retainPdfIntegration.cjs:486-505, 530, 572` | **完全一致**：`env:RETAIN_PADDLE_API_TOKEN`、`env:RETAIN_MINERU_API_TOKEN`、`env:RETAIN_TRANSLATION_API_KEY` 与 `supports_desktop_credential_ref` 100% 对齐。 |
| `safe:v1:` 密文拦截 | `job_validation.rs:88-112`、`error.rs:61-67` | `retainPdfIntegration.cjs:64-78, 705-709`、`retainPdfUiState.ts:46, 133-136` | **完全一致**：错误码 `encrypted_credential_rejected` 双向对齐。 |
| `#[serde(deny_unknown_fields)]` 顶层字段 | `models/input/{request,ocr,translation,render,runtime}.rs` | `retainPdfIntegration.cjs:718-725` | **完全兼容**：PaperQuay 发出的全部字段均仍在 Rust 结构体白名单内。 |
| PaddleOCR-VL-1.8 跨页默认回切 `false` | `models/input/ocr.rs:56-66`、`paddle_payload.rs:57-61` | `retainPdfIntegration.cjs:540-546` | **天然兼容**：PaperQuay 仅透传用户在 `ocrOptions.paddle` 显式保存的键，不强行注入默认值，由 RetainPDF 后端按版本决定。 |
| `POST /api/v1/uploads` 与 `GET /pdf` / `/pdf/side-by-side` | `routes/uploads.rs`、`services/jobs/downloads/*.rs` | `retainPdfIntegration.cjs:850-867, 924-1021` | **完全兼容**：仅服务端做了流式防超限、原子写入与 `spawn_blocking` 异步化，HTTP 契约不变。 |
| `409 derived_job_active` 与 `Idempotency-Key` | `error.rs:110-135`、`stage_retry.rs` | `retainPdfIntegration.cjs:869-884, 1638-1673` | **完全兼容**。 |
| `POST /cancel` 返回真实落库状态（v5.0.10） | `services/jobs/facade/command/control.rs:24` | `retainPdfIntegration.cjs:1490-1509` | **安全兼容**：用户显式取消后 PaperQuay 维持 `canceled` 且不再自动附加译版，符合用户取消意图。 |

---

## 2. 集成架构与双 MCP 协同总图

```mermaid
flowchart LR
    subgraph PQ["PaperQuay Desktop (Electron + Vite)"]
        UI["RetainPdfTranslationPanel<br/>(详情面板 / 阶段重试 / 双栏对照)"]
        INT["retainPdfIntegration.cjs<br/>• /health (1.5s) + /capabilities (8s + 30s缓存)<br/>• desktop-config.json (双schema隔离)<br/>• capabilities.defaults 零配置兜底<br/>• batch_size=1 / 空paddleUrl / 白名单校验<br/>• retry-stage (bypass_cache + current_settings)"]
        PQ_MCP["PaperQuay MCP Server<br/>• get_paper_details (提供 storedPath)<br/>• attach_translated_pdf (挂回译版/sbs)<br/>• 专注文库/RAG/笔记/图谱，不封装翻译"]
        UI --> INT
    end

    subgraph RPDF["RetainPDF v5.2.0 (Windows Desktop / Rust API)"]
        API["Rust API (127.0.0.1:41000 / 动态端口)<br/>• /health, /api/v1/capabilities (defaults + creds)<br/>• /api/v1/uploads, /api/v1/jobs (credential_ref)<br/>• /stage-actions, /retry-stage (bypass_cache/current_settings)<br/>• /pdf, /pdf/side-by-side"]
        FILES["%APPDATA%/retain-pdf-desktop/<br/>• runtime-ports.json (app_version, mcp_compatible)<br/>• desktop-config.json (safe:v1: 加密凭证)"]
        RPDF_MCP["RetainPDF MCP v2 (50工具 / server.cjs)<br/>• 术语表 CRUD / 批量翻译 / 逐块诊断<br/>• 页级预览 / 原地重渲染 / OCR-only"]
    end

    subgraph AGENT["外部 AI Agent (Antigravity / Codex / Claude Code)"]
        SKILLS["双向 Skills 路由<br/>paperquay-library-manage ⇄ retainpdf-translate"]
    end

    INT -- "HTTP + X-API-Key + env: credential_ref" --> API
    INT -. "只读探测(缺文件可回落capabilities.defaults)" .-> FILES
    AGENT --> SKILLS
    SKILLS -- "1.查PDF路径 / 4.attach_translated_pdf" --> PQ_MCP
    SKILLS -- "2.翻译+术语表+预览+重渲染 / 3.下载PDF" --> RPDF_MCP
    RPDF_MCP --> API
```

---

## 3. 分批次实施方案

遵循「小批次、按依赖串行推进、每批独立门禁验收」原则，拆分为 3 个批次：

### Batch 1：后端集成契约对齐与稳定性修复（P1：U1、U3、U4、U5、U6、U7）

- **目标**：消除 `capabilities` 1500ms 误超时，全面对齐 `retain-pdf v5.0.9–v5.1.0` 的默认参数、双 schema 隔离、严格白名单校验与阶段重试新语义。
- **改动文件白名单**：
  - `electron/backend/retainPdfIntegration.cjs`
  - `tests/retainPdfIntegration.test.mjs`
  - `tests/retainPdfIntegrationFlow.test.mjs`
  - `tests/retainPdfStageRetryFlow.test.mjs`
- **关键改动要点**：
  1. **U1（探针超时与缓存）**：
     - 新增 `RETAINPDF_CAPABILITIES_TIMEOUT_MS = 8000`（保留 `RETAINPDF_HEALTH_TIMEOUT_MS = 1500` 专用于 `/health`）。
     - 为同 `apiBase` 增加有界内存缓存（30s TTL，进程内 `Map`，可由 `probeRetainPdf(apiBase, { bypassCache })` 在单测和启动后强刷时跳过）；当 `/health` 200 但 `/capabilities` 仅发生超时（而非 HTTP 404/405）时，记录诊断标记并在 `detectRetainPdf` / `waitForRetainPdf` 避免把慢冷启动直接误判为 42000 simple service。
  2. **U3（`batch_size` 默认对齐 `1`）**：
     - `retainPdfIntegration.cjs:564`：`batch_size: positiveInteger(taskOptions.batchSize, 1)`。
  3. **U4（空 `paddleApiUrl` 不再强填官方地址）**：
     - 识别空值与官方默认地址（`https://paddleocr.aistudio-app.com` 及其尾斜杠/大小写变体），仅当用户配置了自定义地址时写入 `ocr.paddle_api_url`，否则传 `""`（或不填非空官方 URL），同时兼容 `v5.0.7–v5.0.11` 与 `v5.1.0+`。
  4. **U5（双 schema 隔离 + 校验加固 + 淘汰项清理）**：
     - 拆分两类来源：
       - `taskOptions`（camelCase 任务参数）：`{ ...developerBase, ...topLevelTranslationOptions }`（顶层 `source.translationOptions` 优先于历史 `source.developerConfig` 顶层残留）；
       - `engineOptions`（snake_case `translation.options`）：`source.developerConfig.translationOptions` 优先于 `source.translationOptions.options` / 顶层兼容键。
     - `translation.reasoning_effort`：仅当清洗后小写值属于 `['disabled', 'none', 'low', 'medium', 'high']` 时写入（`auto`、空值或非白名单值直接省略）。
     - `render.rpr_font_weight`：严格收敛到 `weight === 300 || weight === 400`。
     - 淘汰配置归一化：`translationMode === 'precise'` → `'sci'`；`translation.options.toc_context === 'rules'` → `'off'`；MinerU 停止透传已淘汰的 `extra_formats`（不再从前端旧残留带入）。
  5. **U6（阶段重试新能力）**：
     - `retryRetainPdfStage` 支持 `mode`（默认 `'from_stage'`，支持 `'current_settings'`）与 `bypass_cache: Boolean(request?.bypass_cache)`。
     - `retryStage` 扩展参数：`bypassCache?: boolean`、`useCurrentSettings?: boolean`。
       - `stage === 'translation'` 时默认 `bypassCache = true`（确保「仅重试翻译」真正重翻而非秒返旧缓存）；
       - `stage === 'ocr'` 且 `forceFullReprocess === true && useCurrentSettings === true` 时，读取最新 `desktop-config.json` 并通过 `normalizeRetainPdfDesktopConfig` 生成 `{ ocr, translation, render }`（含 `safe:v1:` 防护与 `credential_ref`），发送 `mode: 'current_settings'` + `overrides: { ocr, translation, render }`；若目标 RetainPDF 为旧版不支持 `current_settings` 返回 400 `unsupported retry mode`，自动回退一次 `mode: 'from_stage'` + `force_full_reprocess: true` 保证零回归。
  6. **U7（长文档超时缩放）**：按 **决策 D1** 落地（推荐：支持 `supports_desktop_credential_ref` 时默认 `runtime.timeout_seconds = 1800`，旧版回退 `7200`，用户显式 `processTimeoutSeconds` 始终优先）。
- **测试与验收标准**：
  - 新增/更新单测覆盖：① `/capabilities` 耗时 2.5s 时仍正确探测 `running: true, isFullApi: true`，且 30s 内命中缓存仅调用 1 次；② `batch_size` 默认为 `1`；③ 空 `paddleApiUrl` 不再发出官方 URL；④ 双 schema 冲突时顶层 `translationOptions` 胜过 `developerConfig` 旧键；⑤ 非法 `reasoning_effort`/`rpr_font_weight` 被安全过滤不触发 400；⑥ `retryStage` 透传 `bypass_cache: true` 与 `mode: 'current_settings'` 及旧版 400 自动回退；⑦ 长文档默认超时按 D1 断言通过。
  - 运行命令：`node --test tests/retainPdfIntegration.test.mjs tests/retainPdfIntegrationFlow.test.mjs tests/retainPdfStageRetryFlow.test.mjs tests/retainPdfRecovery.test.mjs`。

---

### Batch 2：前端 `stage-actions` 契约修复与重渲染闭环（P1：U2）

- **目标**：修复真实 RetainPDF 服务上「原地重渲染」按钮永远不显示的契约缺陷，补齐 `ready` 态重渲染/重跑体验与前端 IPC 参数透传。
- **改动文件白名单**：
  - `src/services/retainPdf.ts`
  - `src/features/literature/components/RetainPdfTranslationPanel.tsx`
  - `tests/retainPdfUi.test.ts`
  - `tests/retainPdfStageRetryFlow.test.mjs`
- **关键改动要点**：
  1. **对齐真实 `StageRetryActionView` 契约**（`RetainPdfTranslationPanel.tsx:263-280`）：
     - 正确解析 RetainPDF 真实结构：`{ stage, can_retry, label, disabled_reason, action, danger }`；
     - 保留对旧 mock 字段（`create_new_job`、`available`、`enabled`）的兼容，当 `action.stage === 'render' && action.can_retry !== false` 且未显式声明 `create_new_job === true` 时，`stageAvailable('render', false)` 返回 **`true`**。
  2. **补齐完成态 (`ready`) 阶段操作与「按当前设置重跑」**（按 **决策 D2**）：
     - 扩展 `retryRetainPdfStage` 类型增加可选 `bypassCache?: boolean`、`useCurrentSettings?: boolean`；
     - 在 `failed`/`canceled` 态，「彻底重跑」支持传入 `useCurrentSettings: true`（复用 RetainPDF 当前最新配置）；
     - 若 D2 采纳推荐方案，在 `ui.phase === 'ready'` 且 `status?.running && job?.jobId` 时，在「下载双栏对照 PDF」旁按 `stageAvailable` 动态展示「原地重渲染」（`stage: 'render', createNewJob: false`）与「按当前设置重跑」（`stage: 'ocr', createNewJob: true, forceFullReprocess: true, useCurrentSettings: true`），全部遵守 `l(zh, en)` 双语规范与 `Button size="sm" variant="secondary"` 样式原语。
  3. **真实契约单测替换**：
     - 在 `tests/retainPdfUi.test.ts` 与 `tests/retainPdfStageRetryFlow.test.mjs` 增加完全按 `stage_retry_view.rs:57-67` 真实 JSON 形状构造的测试用例（不含 `create_new_job`/`mode` 顶层字段），断言「原地重渲染」按钮真实可见并能发出 `create_new_job: false`。
- **测试与验收标准**：
  - 运行命令：`node --test tests/retainPdfUi.test.ts tests/retainPdfStageRetryFlow.test.mjs`、`npm run typecheck`、`npm run lint`。

---

### Batch 3：零配置兜底、双 MCP 协同与文档收口（P2：U8、U9、U10）

- **目标**：吸收 RetainPDF v5.2.0 新增的 `capabilities.defaults` / `runtime-ports.json` 元信息与全权 MCP v2 生态变化，理顺外部 Agent 跨工具边界并更新文档。
- **改动文件白名单**：
  - `electron/backend/retainPdfIntegration.cjs`（U8：`runtime-ports.json` `app_version` 解析 + 缺 `desktop-config.json` 时的 `capabilities.defaults` 兜底）
  - `src/services/retainPdf.ts`（`RetainPdfStatus` 可选 `appVersion?: string`、`rprFitAvailable?: boolean`）
  - `electron/mcp/mcpTools.cjs` & `electron/mcp/papersWrite.cjs`（仅在 **决策 D3 推荐方案**确认时为 `attach_translated_pdf` 增补可选 `variant?: 'default' | 'sbs'`）
  - `skills/paperquay-library-manage/SKILL.md`
  - `docs/MCP_AGENT_INTEGRATION.md`
  - `docs/USER_MANUAL.zh-CN.md`
  - `docs/plans/2026-12-12-retainpdf-v5-mcp-skills-and-research-qa-evolution-plan.md`（仅在 2.2 节末尾加注收口说明，不改历史正文）
  - 对应契约测试：`tests/retainPdfIntegration.test.mjs`、`tests/skillsContract.test.mjs`、`tests/paperquaySkills.test.ts`、`tests/libraryTranslatedPdfAttachments.test.ts`
- **关键改动要点**：
  1. **U8（零配置兜底与版本感知）**：
     - 解析 `runtime-ports.json` 时同时保留 `app_version` 与 `mcp_compatible` 供 `getStatus()` 透出；
     - 在 `getStatus()` 与 `startTranslation()` / `executeJob()` 中，若磁盘未找到 `desktop-config.json`，但 `detected.running && detected.capabilities?.supports_desktop_credential_ref === true`，则依据 `capabilities.defaults`（`ocr_provider`、`translation_model`、`translation_base_url`、`render_engine`）+ `capabilities.desktop_credentials` 构造内存默认配置，消除独立服务/自定义数据目录启动报错。
  2. **U9（双 MCP 协同与 Skills 对齐）**：
     - 在 `skills/paperquay-library-manage/SKILL.md` 的「译版附件」小节补充与 RetainPDF MCP v2 的协作说明（1–2 行紧凑规则，控制 `SKILL.md` 入口简洁）：需要版面保留全文翻译时，先在 PaperQuay 查文献 `storedPath`（`get_paper_details`），再由 `retainpdf` MCP 完成翻译/预览/重渲染与导出，最后用 `attach_translated_pdf`（带 `language: "zh-CN"` 与应用运行时的 `expectedUpdatedAt`）挂回 PaperQuay；
     - 在 `docs/MCP_AGENT_INTEGRATION.md` 增补「与 RetainPDF MCP v2 联动」短节，明确分工（PaperQuay MCP 不重复实现 PDF 翻译工具）；
     - 若 D3 采纳推荐方案，为 `attach_translated_pdf` 增加向后兼容可选字段 `variant`（枚举 `['default', 'sbs']`，默认 `'default'`，`'sbs'` 透传给 `addTranslatedPdfAttachment` 保持与桌面端一致的文件命名）。
  3. **U10（文档口径同步）**：
     - 更新 `docs/USER_MANUAL.zh-CN.md:149-152` 版本兼容说明（支持 `RetainPDF v5.0.7–v5.2.0+`，推荐 `v5.1.0+` / `v5.2.0`）及原地重渲染/按当前设置重跑/双 MCP 协同说明。
- **测试与验收标准**：
  - `node --test tests/skillsContract.test.mjs tests/paperquaySkills.test.ts tests/libraryTranslatedPdfAttachments.test.ts tests/retainPdfIntegration.test.mjs`
  - `npm run skills:check`（注：仅在用户明确要求同步本机 `~/.agent-skills-canonical` 时再运行 `npm run skills:sync`）
  - 若改了 `electron/mcp/`：补跑 `npm run mcp:bundle` 与 `node scripts/mcp-doctor.cjs --ci`。

---

## 4. 兼容性矩阵与全量验收门禁

### 4.1 跨版本兼容矩阵（实施后预期）

| 能力 / 行为 | RetainPDF v5.0.7 | RetainPDF v5.0.8–v5.0.11 | RetainPDF v5.1.0 | RetainPDF v5.2.0 |
| --- | --- | --- | --- | --- |
| 凭证传递 | PaperQuay 覆盖密钥 / env | 白名单 `env:` `credential_ref`（零明文） | 白名单 `env:` `credential_ref` | 白名单 `env:` `credential_ref` + 无磁盘配置兜底 |
| Paddle 本地分片与 >100MB 豁免 | **修复生效**（留空不强填官方 URL） | **修复生效** | 双重保障 | 双重保障 |
| `batch_size` 默认值 | `1`（兼容） | `1`（兼容） | `1`（完全对齐） | `1`（完全对齐） |
| 长文档默认进程超时（按 D1 推荐） | `7200s` 回退 | `1800s`（v5.0.9+ 自动放宽至 14400s） | `1800s` 自动放宽 | `1800s` 自动放宽 |
| 原地重渲染按钮显示（U2） | **修复可见** | **修复可见** | **修复可见** | **修复可见** |
| 按当前设置重跑（`current_settings`） | 自动降级回 `from_stage` | v5.0.11 原生生效（v5.0.8–10 自动降级） | 原生生效 | 原生生效 |
| 翻译阶段重试绕过缓存（`bypass_cache`） | 后端静默忽略或保留兼容* | 后端静默忽略或保留兼容* | 原生生效 | 原生生效 |
| 外部 Agent 双 MCP 协同 | — | — | — | PaperQuay MCP ⇄ RetainPDF MCP v2 |

> *注：需在 Batch 1 核验 `RetryStageRequest` 在旧版 `v5.0.7–v5.0.11` 上是否带有 `#[serde(deny_unknown_fields)]`：经源码核验 `models/view/job_types.rs:292` 的 `RetryStageRequest` **未声明 `#[serde(deny_unknown_fields)]`**，因此向旧版发送 `bypass_cache: true` 会被 Serde 安全忽略，不会报 400！

### 4.2 全量工程门禁清单（全部批次完成后执行）

1. **代码与测试门禁**：
   - `npm run lint`
   - `npm run build`
   - `npm test`
   - `npm run typecheck`
   - `git diff --check`
2. **Skills 与 MCP 门禁**（Batch 3 后）：
   - `node --test tests/skillsContract.test.mjs tests/paperquaySkills.test.ts`
   - `npm run skills:check`
   - （若修改 `electron/mcp/`）`npm run mcp:bundle` && `node scripts/mcp-doctor.cjs --ci`
3. **实机双应用联调验收项（Windows，使用隔离 `--user-data-dir`）**：
   - 冷启动 RetainPDF v5.2.0 后，PaperQuay 状态面板 1 次探测即显示就绪（无 `/capabilities` 1.5s 误超时）；
   - 发起 1 篇真实 PDF 翻译，抓包/检查 RetainPDF 任务详情确认：`credential_ref` 生效、`batch_size=1`、`paddle_api_url=""`、`workers=0`；
   - 翻译完成后，在详情面板可见并实测**「原地重渲染」**与**「下载双栏对照 PDF」**；
   - 失败/取消态下实测**「仅重试翻译」**（确认 `bypass_cache: true`）与**「按当前设置重跑」**（确认 `mode: "current_settings"`）。
