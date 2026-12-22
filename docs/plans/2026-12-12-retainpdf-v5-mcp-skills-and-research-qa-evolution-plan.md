# PaperQuay × RetainPDF v5.0.7 对接升级、MCP/Skills 优化与科研技能融合计划

- 日期：2026-12-12
- 状态：**实施完成（待实机验收与用户确认提交）**
- 实施收口：
  - Batch 1A：RetainPDF 凭证/配置/轮询与取消竞态防线，已完成。
  - Batch 1B：RetainPDF 能力发现与旧版兼容接入，已完成。
  - Batch 2–4：MCP、Skills、侧边栏 QA、自适应检索与证据审计，已完成。
  - Batch 5：阶段重试、原地重渲染、部分导出、双栏 PDF 与幂等提交；多篇保溯源 Map-Reduce；自定义声明式科研技能及设置 UI，已完成。
- 代码基线：
  - `PaperQuay`：`main` `7f96339`（`app-v0.6.3`，许可协议：**AGPL-3.0**）
  - `retain-pdf`：`main` `2175b8b97`（`v5.0.7` + 1 个前端 CSS 同步提交，本地仓库 `C:\Users\yusen\Downloads\retain-pdf`）
- 外部对标仓库基线（2026-12-12 通过 GitHub API 实测拉取树与核心源码）：
  - `HKUSTDial/Supervisor-Skills`（13 个技能，14.6k Stars，最后推送 `2026-11-23`，许可协议：**CC BY-NC-SA 4.0**）
  - `Yuan1z0825/nature-skills`（25 个技能，56.9k Stars，最后推送 `2026-12-11`，许可协议：**Apache-2.0**）
  - `K-Dense-AI/scientific-agent-skills`（177 个技能，60.2k Stars，最后推送 `2026-12-07`，许可协议：**MIT**）
- 关联文档：
  - [2026-12-04 MCP 检索保真与集成修复计划](2026-12-04-mcp-retrieval-fidelity-and-integration-remediation.md)
  - [2026-12-08 侧边栏问答自适应多轮检索计划](2026-12-08-sidebar-qa-adaptive-multi-round-retrieval.md)
  - [2026-12-10 选块、划选复制与摘录提炼长度限制修复计划](2026-12-10-reader-selection-copy-and-distill-length-limit-plan.md)
  - [2026-12-11 综合缺陷修复、性能优化与架构提升计划](2026-12-11-comprehensive-remediation-and-elevation-plan.md)
- 调研与核验口径：
  - **执行方式**：3 路 Codex 只读并行审计（`pq-retainpdf-api-audit-01`、`pq-mcp-skills-retain-audit-02`、`pq-sidebar-qa-arch-audit-02`）+ 主控逐行独立交叉核验（`retainPdfIntegration.cjs` vs `retain-pdf` Rust DTO / `job_validation.rs` / `desktop-config.js` / `rules.ts`、`mcpTools.cjs` / `rag.cjs` / `mineru.cjs`、5 个内置 `SKILL.md` 及三大 GitHub 仓库 30 份核心 `SKILL.md` 与 `LICENSE`）。
  - **证据状态**：**源码核验**＝已读取具体行号确认；**实测复算**＝通过 `gh api` / `node scripts/sync-skills.cjs --check` 实时核实；**待实机复验**＝需在 Windows 打包态双应用联动或外部 Agent 会话中端到端验证。
  - **工程红线**：① 本文档仅作方案评审，当前未改动任何业务源码；② 实施阶段不得写入用户真实数据目录（`%APPDATA%\PaperQuay`、`%APPDATA%\retain-pdf-desktop` 等），测试全部使用隔离临时目录；③ 严格遵守开源协议边界，绝不从 `CC BY-NC-SA 4.0` 仓库复制原文/提示词/模板。

---

## 0. 执行摘要与关键决策点

### 0.1 三大核心结论

| 主题 | 核心结论 | 严重度 / 优先级 |
| --- | --- | --- |
| **1. `retain-pdf` v5.0.7 更新对 PaperQuay 接口的影响** | **存在 1 项 P0 破坏性阻断 + 6 项 P1 静默丢参/稳定性缺陷 + 4 项 P2 新能力缺口**。最关键破坏点：`retain-pdf` v5.0.5+ 已使用 Electron `safeStorage` 将 `desktop-config.json` 中的 `paddleToken`、`mineruToken`、`modelApiKey` 加密落盘为 `safe:v1:<base64>`，而 PaperQuay 直接读文件并把密文字面量发给 `POST /api/v1/jobs`，必然触发上游 401 鉴权失败。此外 `workers: 0` 被改写为 `100`、15 项 `renderConfig` 全量丢失、`GET /health` 将 `degraded` 误判为未运行、取消与创建存在竞态。 | **P0 阻断（必先修复）** |
| **2. PaperQuay 现有 Skills 与 MCP 的优化空间** | MCP Server（`v0.6.3`，35 个工具，21 只读 / 14 写入）基础扎实，但**缺协议新特性**（无 Resources/Prompts、无 `structuredContent`、错误为平铺字符串）、**缺写前严格参数校验**（未知参数写后才警告）、**缺多篇联合检索与块邻域/图表目录/QA 会话只读能力**（`search_knowledge_base` 仅支持单篇 `paperId`）。外部规范目录 `C:\Users\yusen\.agent-skills-canonical` 实测已失步（2 份内容过期 + 3 份版本过期），且技能文档隐式引用仓库相对路径 `docs/...`。 | **P1 高收益** |
| **3. 融合三大开源科研技能库精华的可行性** | **完全可行，但必须「分层落位 + 严格协议合规 + 能力诚实定界」**：① `Supervisor-Skills` 为 `CC BY-NC-SA 4.0`（与 AGPL-3.0 不兼容），须**洁净室方法论抽象与原创编写**；`nature-skills`（Apache-2.0）与 `scientific-agent-skills`（MIT）兼容，仍建议原创整合并保留来源致谢。② **侧边栏问答**定位为「轻量可插拔科研模式层（首批 6 个模式 + 程序计算定位器状态机 + 确定性后置审计）」，不引入 Python/Shell/生信垂直脚本，不挤占 408px 窄栏主行。③ **外部 Agent Skills** 定位为「本地知识库证据底座 + 重型多代理科研编排层 + 标准 `Evidence Packet` 上游供给接口」，与用户已装 `nature-*`/`scientific-*` 零冲突协作。 | **P1–P2 架构演进** |

### 0.2 待用户拍板的 4 个关键设计决策

在启动任何代码实施前，请确认以下 4 项取舍：

1. **决策 D1（`retain-pdf` `safe:v1:` 凭证加密修复路线）**：
   - **推荐（双轨并行）**：PaperQuay 立即实现 `safe:v1:` 检测防呆 + 本机 `safeStorage` 独立/复用凭证配置（止血，零跨仓依赖）；**同时**在 `retain-pdf` 侧增补轻量契约升级（允许通过 `X-API-Key` 认证的本地调用在 `POST /api/v1/jobs` 使用 `credential_ref: "env:..."` 复用 RetainPDF 桌面已解密注入的环境变量 + 暴露无明文 `GET /api/v1/config/summary`），实现用户「只在 RetainPDF 配一次 Key，PaperQuay 零重复配置」。
   - **备选（仅改 PaperQuay）**：不动 `retain-pdf`，统一在 PaperQuay 设置页单独维护 RetainPDF 翻译所需的 OCR Token / 模型 API Key（或复用 PaperQuay 自身已配好的 MinerU/LLM 密钥）。
2. **决策 D2（MCP 扩展节奏与 `manage_category` 兼容策略）**：
   - **推荐**：保持现有 35 工具名称与 JSON 文本返回**100% 向后兼容**；增量追加高价值只读工具（`search_knowledge_base` 增 `paperIds`、`read_paper_content` 增 `blockId`/`around`、新增 `list_paper_figures_and_tables`、`get_papers_brief`、`list_qa_sessions`、`get_qa_session`），同步开通 MCP Resources 与 Prompts；`manage_category` 保留兼容并仅在内部/文档细化安全提示，不破坏既有客户端调用。
   - **备选**：将 `manage_category` 拆分为 `create_category` / `update_category` / `delete_category` 并弃用旧名。
3. **决策 D3（侧边栏科研技能首批范围与自定义技能时机）**：
   - **推荐**：Phase 1 先交付 **6 个内置洁净室科研模式**（`/xray`、`/card`、`/audit`、`/synthesize`、`/idea`、`/polish`）+ 定位器状态机 + 一键沉淀带锚点笔记；Phase 3 再开放用户自定义声明式技能（JSON/YAML 导入导出），避免早期 Schema 变动造成用户资产迁移成本。
   - **备选**：Phase 1 同步开放自定义技能编辑 UI。
4. **决策 D4（外部 Agent Skills 组织形态）**：
   - **推荐**：保留现有 5 个基础/入口 Skill 名称稳定，将 `paperquay-research-workflow` 升级为 **Router + 按需 `references/` 渐进披露架构**（内置精读 X-Ray/Paper Card、多视角 MECE 调研、证据门控写作/盲审、引文交叉核验四大方法论包 + 标准 `Evidence Packet` 交接协议），**同时镜像为 MCP Prompts**，不让客户端的 Skill 列表膨胀到 10+ 个。
   - **备选**：在现有 5 个 Skill 之外，拆出 3 个独立新 Skill（`paperquay-deep-reading`、`paperquay-literature-synthesis`、`paperquay-evidence-writing-review`）。

---

## 1. 议题一：`retain-pdf` 更新对 PaperQuay 接口的影响与优化方案

### 1.1 接口逐项比对矩阵（`PaperQuay v0.6.3` vs `retain-pdf v5.0.7`）

经交叉核验 `PaperQuay`（`electron/backend/retainPdfIntegration.cjs`）与 `retain-pdf`（`backend/rust_api/src/models/input/*.rs`、`services/job_validation.rs`、`db/rows.rs`、`desktop/src/main/desktop-config.js`、`frontend/src/js/features/workflow/rules.ts`、`config/capability-options.ts`），结果如下：

> **好消息（顶层结构未断）**：`retain-pdf` 的 `CreateJobInput` / `OcrInput` / `TranslationInput` / `RenderInput` / `RuntimeInput` 均声明了 `#[serde(deny_unknown_fields)]`（`request.rs:9`、`ocr.rs:8`、`translation.rs:23`、`render.rs:16`、`runtime.rs:6`）。经逐字段核对，PaperQuay 当前 `buildRetainPdfJobPayload()`（`retainPdfIntegration.cjs:451-468`）发出的所有字段名均仍在白名单内（使用的是 `render` 而非前端别名 `renderOptions`，使用全功能口 `127.0.0.1:41000` 而非简易口 `42000`），因此 **不会触发 JSON 反序列化 400 报错**。
>
> **坏消息（运行时阻断与严重漂移）**：存在 **1 项必然触发上游 401 的 P0 破坏性变更** 与多项 P1 行为错配/竞态缺陷。

| 编号 | 级别 | 影响维度 | `retain-pdf v5.0.5–v5.0.7` 现状（源码核验） | `PaperQuay v0.6.3` 当前实现（源码核验） | 实际后果 |
| --- | :---: | --- | --- | --- | --- |
| **R1** | **P0** | **`desktop-config.json` 凭证加密（破坏性变更）** | `desktop/src/main/desktop-config.js:9-31, 163-252`：v5.0.5+ 使用 Electron `safeStorage` 将 `paddleToken`、`mineruToken`、`modelApiKey` 加密存储为 **`safe:v1:<base64>`**（并在启动时自动把历史明文迁移为密文）；桌面端解密后通过 `RETAIN_PADDLE_API_TOKEN`、`RETAIN_MINERU_API_TOKEN`、`RETAIN_TRANSLATION_API_KEY` 注入后端进程。但 `job_validation.rs:16-54` 在 `POST /api/v1/jobs` 创建阶段**要求非空 `api_key` 且未回退到环境变量**（环境变量回退仅存在于持久化重试恢复路径 `db/rows.rs:182-259`）。 | `retainPdfIntegration.cjs:305-365`：直接从磁盘读取 `desktop-config.json`，无 `safe:v1:` 检测，直接把 `"safe:v1:..."` 当作非空明文通过 `config.ready === true` 校验，并原样作为 `ocr.paddle_token`/`mineru_token` 与 `translation.api_key` 提交给 `POST /api/v1/jobs`。且跨 Electron 应用在 Windows 上无法用 PaperQuay 的 `safeStorage` 解密 RetainPDF 的密文。 | **翻译 100% 失败**：创建任务看似通过校验，随即因向 PaddleOCR / MinerU / DeepSeek 发送 `"safe:v1:..."` 密文串而在上游触发 401/无效 Token 报错。 |
| **R2** | **P1** | **`workers=0` / `compile_workers=0` 自动并发被破坏** | `translation.rs:86, 121`、`CHANGELOG.md:50, 140`：v5.0.1 默认 `workers: 0`（自动解析），v5.0.5 起对本地/内网端点将 `0` 解析为 **4**（避免打爆本地 Ollama/vLLM/限流中转站）；`render.rs:29, 72` 默认 `compile_workers: 0`。 | `retainPdfIntegration.cjs:365, 400`：`positiveInteger(developer.workers, 100)` 把 `0` 强制改写为 **`100`**；`positiveInteger(developer.compileWorkers, 8)` 把 `0` 改写为 `8`。 | 用户在 RetainPDF 配置的自动并发或本地模型端点被 PaperQuay 强行打到 100 并发，导致 OOM、限流 429 或大量超时失败。 |
| **R3** | **P1** | **`renderConfig` 全量 15 项渲染参数被静默丢弃** | `desktop-config.js:95, 367`、`capability-options.ts:2-24`、`render.rs:17-52`：v5.0.0–v5.0.7 新增/提升 15 项渲染配置（含 `engine: "typst" \| "rpr_fit"`、`render_mode`、`source_cleanup_strategy`、`typst_font_family`、`font_unify_mode`、`body_font_size_factor`、`body_leading_factor`、`pdf_compress_dpi`、`toc_mode`、`symbol_replace`、`rpr_font_weight`、`inner_bbox_shrink_*`）。 | `retainPdfIntegration.cjs:398-401`：完全不读 `source.renderConfig`（或 `renderOptions`），硬编码 `{ render_mode: 'auto', compile_workers: 8 }`。 | 用户在 RetainPDF 设置中心精心调整的 `rpr_fit` 引擎、字号行距、目录模式、清理策略等在 PaperQuay 发起翻译时**全部失效**。 |
| **R4** | **P1** | **`ocr.options` 与 `translation.options` / 枚举 / 超时拆分未同步** | ① `paddle_payload.rs:55-90`：v5.0.7 VL-1.8 跨页三开关（`restructure_pages`、`merge_tables`、`relevel_titles`）默认 `true`，并支持 `use_layout_deform`、`layout_split_formula` 与 `scan_ocr`；② `job_validation.rs:205-220`：拒绝客户端传入 `server_owned_ocr_option_keys`；③ `capability-options.ts:52-74`、`rules.ts:31-84`：新增 `translation.options`（`engine: classic/agent`、`read_first`、`review`、`tables`、`toc`、`repair_profile`、`stream`、`allow_partial_export`）、`context_mode`/`glossary_mode`（`none/full` 已迁移为 `off/all`）、`memory_mode`、`rule_profile_name`，并将旧 `timeoutSeconds` 拆分为 `translationTimeoutSeconds` 与 `processTimeoutSeconds`。 | `retainPdfIntegration.cjs:341-396`：① Paddle 分支丢弃全部 `ocr.options`（包括显式设为 `false` 的开关），MinerU 丢弃 `is_ocr`/`no_cache`/`ocr.options`；② `translation` 写死 `rule_profile_name: 'general_sci'`，丢弃 `translation.options`、`context_mode`/`glossary_mode`/`memory_mode`；③ 未做 `none/full -> off/all` 归一化；④ 混用旧 `timeoutSeconds` 且写死 `runtime.timeout_seconds: 7200`。 | RetainPDF v5.0.x 的 Agent 翻译引擎、表格翻译、质量修复档位、术语上下文模式、VL-1.8 自定义选项均无法生效；若未来透传 `ocr.options` 而不剔除服务端保留键则会触发 400。 |
| **R5** | **P1** | **`GET /health` 将 `degraded` 误判为未运行** | `routes/health.rs:11`：数据库/子组件降级时仍返回 HTTP 200 JSON，但 `data.status` 为 `"degraded"`（同时返回 `db`、`queue_depth`、`running_jobs`、`provider_backends`）。 | `retainPdfIntegration.cjs:229-236`：`return health?.status === 'up'`，将 `degraded` 与连接失败一概视为 `running: false`。 | 可能导致 PaperQuay 重复拉起已运行的 `RetainPDF.exe`，或错误提示「未启动」而掩盖真正的降级原因。 |
| **R6** | **P1** | **取消任务与创建任务竞态（孤儿远端任务）** | `POST /api/v1/jobs` 返回 `job_id` 后任务已在后台排队执行。 | `retainPdfIntegration.cjs:864-879, 1024-1043`：若用户在 `POST /api/v1/jobs` 在途期间点击取消，此时 `record.jobId` 为空无法调远端 `/cancel`；响应返回后 `executeJob` 未再次检查 `record.cancelRequested`，直接将 `record.status` 覆写为 `'running'` 并写入 `jobId`，随后 `pollJob` 因 `cancelRequested` 退出循环。 | 本地记录卡死在 `'running'`，远端 RetainPDF 任务继续白跑消耗配额且未被取消。 |
| **R7** | **P1** | **轮询零容错 + 结构化失败诊断丢失** | `models/job/failure.rs:4`、`CHANGELOG.md:54`：v5.0.5 提供结构化 `failure`（`failed_stage`、`failure_code` 如 `translation_unresolved_items`、`failure_category`、`retryable`、`suggestion`），并支持 `translation.options.allow_partial_export: true`。注：`GET /api/v1/jobs/{id}/events` 为分页 JSON，**不是 SSE**（SSE 仅用于 `POST /api/v1/ai/ask`）。 | `retainPdfIntegration.cjs:470-499, 787-833`：`pollJob` 单次 HTTP 瞬断/超时即抛出并永久标记任务失败；`extractRetainPdfProgress` 仅抽取纯文本 `summary`/`root_cause`，丢失 `failure_code`/`failed_stage`/`retryable`/`suggestion`。 | 长文档 6 小时翻译因一次本机端口抖动功亏一篑；出现少量未译项（`translation_unresolved_items`）时 UI 无法引导用户选择「部分导出」或「仅重试翻译阶段」。 |
| **R8** | **P2** | **未接入能力发现、阶段重试、原地重渲染与独立部署鉴权** | v5.0.0–v5.0.7 提供 `GET /api/v1/capabilities`、`GET /api/v1/providers/ocr`、`GET /api/v1/runtime-assets`、`GET /api/v1/jobs/{id}/stage-actions`、`POST /api/v1/jobs/{id}/retry-stage`（支持 `force_full_reprocess`、`create_new_job: false` 原地重渲染、`overrides`，响应 `job_id` 可能变化，冲突返回 `409 derived_job_active`）、`Idempotency-Key`、`GET /api/v1/jobs/{id}/pdf/side-by-side`。独立部署时从 `auth.local.json` 读取自定义 `api_keys`。 | PaperQuay 完全未调用上述 4 个发现端点；重试按钮只能整篇重新上传重跑；未读取 `auth.local.json` 且设置页无 RetainPDF Endpoint/API Key 配置。 | 无法复用 OCR 产物做快速重译/原地重渲染；无法检测目标端口是否为 full API（41000）而非 simple service（42000）；独立部署用户只能靠环境变量配 `RETAINPDF_API_KEY`。 |

### 1.2 `retain-pdf` 接入修复与升级方案

#### 阶段 1A（P0 阻断修复 + 稳定性止血，PaperQuay 单仓可立即落地）

1. **`safe:v1:` 凭证防呆与 PaperQuay 凭证兜底**（`electron/backend/retainPdfIntegration.cjs`、`src/shared/appSettingsContract.cjs`、`src/features/literature/components/RetainPdfTranslationPanel.tsx`）：
   - 新增 `isEncryptedRetainPdfCredential(value)` 检测 `^safe:v1:` 前缀。
   - **硬性禁令**：遇到 `safe:v1:` 时**严禁**把密文串作为明文写入 `ocr.*_token` 或 `translation.api_key`！
   - 若远端 `GET /api/v1/capabilities` 声明支持 `desktop_credential_ref`（见阶段 1B），则发送 `ocr.credential_ref = "env:RETAIN_PADDLE_API_TOKEN" | "env:RETAIN_MINERU_API_TOKEN"` 与空 inline token（翻译同理）；
   - 否则按优先级回退取明文凭证：① PaperQuay 自身通过 `secretStorage.cjs` 加密保存的 RetainPDF 覆盖凭证（新增可选设置项，支持「一键复用 PaperQuay 现有 MinerU Token / LLM API Key」）；② 环境变量 `RETAINPDF_OCR_TOKEN` / `RETAINPDF_TRANSLATION_API_KEY`；③ 若仍缺失，则将 `config.ready` 置为 `false`，并返回结构化状态 `credentialEncryptedInRetainPdf: true`，在翻译面板给出清晰指引而非静默发请求报 401。
2. **修复并发、渲染、选项透传与枚举对齐**（`electron/backend/retainPdfIntegration.cjs`）：
   - 将 `workers`、`compile_workers` 改为 `nonNegativeInteger`（保留 `0`，默认 `0`），对齐 RetainPDF v5.0.5 本地端点自动解析为 `4` 的保护策略。
   - 完整映射 `desktop-config.json` 的 `renderConfig`（回退兼容 `developerConfig.renderConfig` / `renderOptions`），使用与 `capability-options.ts` 一致的字段白名单映射至 `render`（含 `rpr -> rpr_fit` 归一化、保留 `toc_mode`/`symbol_replace`/`rpr_font_weight` 的缺省语义）。
   - 完整映射 `ocrOptions[provider]`（严格剔除 `command`、`raw_provider`、`credential`、`token`、`api_key` 等服务端保留键，显式保留布尔 `false` 值以覆盖 v5.0.7 VL-1.8 默认 `true`）与 `translationOptions`（透传 `engine`/`review`/`tables`/`repair_profile`/`stream`/`allow_partial_export` 等）以及 `context_mode`/`glossary_mode`（含 `none -> off`、`full -> all` 归一化）、`memory_mode`、`rule_profile_name`、`translationTimeoutSeconds` / `processTimeoutSeconds`。
3. **修复 `health degraded`、取消竞态与轮询韧性**（`electron/backend/retainPdfIntegration.cjs`）：
   - `probeRetainPdf` 返回结构化状态 `{ reachable, healthy, degraded, status, db, queueDepth, runningJobs, isFullApi }`，并用 `GET /api/v1/capabilities`（404 则非 full API）验证不是 42000 simple service；`degraded` 时不再误判为未运行或重复 `spawn`，而是向 UI 透传降级提示。
   - `executeJob` 在 `createRetainPdfJob` 返回 `jobId` 后**立即二次检查 `record.cancelRequested`**：若已取消，立刻调用 `cancelRetainPdfJob(apiBase, jobId)` 并保持 `canceled` 状态，绝不覆写为 `running`。
   - `pollJob` 引入连续瞬断容错（如连续失败 ≤ 5 次时指数退避 2.5s → 5s → 10s → 15s，HTTP 401/404 直接快失败不空等），并在状态对象中保留完整 `failure` 诊断字段（`failureCode`、`failedStage`、`retryable`、`suggestion`）。

#### 阶段 1B（可选跨仓协作：`retain-pdf` v5.0.8 最小契约补齐，需决策 D1 确认）

在 `C:\Users\yusen\Downloads\retain-pdf` 仅做 3 处极小、零破坏的增强，彻底消除「用户配两份 Key」的割裂体验：
1. `backend/rust_api/src/services/job_validation.rs` + `creation/prepare.rs`：当 `POST /api/v1/jobs` 的 `ocr.credential_ref` 为白名单 `env:RETAIN_*` 或 `translation.api_key` 为空且携带显式 `use_desktop_credentials`（或在 `ResolvedJobSpec` 构造前调用与 `db/rows.rs:182-259` 相同的环境凭证回填函数）时，从 RetainPDF 后端进程已持有的桌面环境变量安全解析凭证；同时直接拒绝明显误传的 `safe:v1:` 字符串并返回明确 400 错误码 `encrypted_credential_rejected`。
2. `GET /api/v1/capabilities` 返回 `supports_desktop_credential_ref: true` 与脱敏配置就绪摘要（`{ ocr_provider, has_ocr_token, has_translation_api_key, model, base_url }`，绝不返回明文密钥）。
3. `desktop/main.js`：在 `saveDesktopConfig` 更新凭证时同步通知/热刷新（或标记需重启）Rust 后端环境变量，保证不重启也能生效。

#### 阶段 1C（P2 新能力体验升级，按需开启）

1. **阶段级重试与原地重渲染**：对已有 `jobId` 的失败/已完成任务，先查 `GET /api/v1/jobs/{id}/stage-actions`，在 `RetainPdfTranslationPanel` 按可用动作提供：
   - **仅重试翻译阶段** / **原地重渲染（`create_new_job: false`）** / **彻底重跑（`force_full_reprocess: true`）**；
   - 严格使用响应返回的新/旧 `job_id` 更新本地记录，并优雅处理 `409 derived_job_active`（跳转到活跃派生任务而非报错）。
2. **`translation_unresolved_items` 专项引导**：当 `failureCode === 'translation_unresolved_items'` 时，面板展示「存在少量未成功翻译段落」并提供一键「允许部分导出并重试（`translation.options.allow_partial_export: true`）」。
3. **双栏对照 PDF（`side-by-side`）可选下载**与 **`Idempotency-Key`** 提交防重。

---

## 2. 议题二：PaperQuay 现有 Skills 与 MCP 深度体检与优化方案

### 2.1 实测基线与诊断清单

经核验 `electron/mcp/`（13 个模块，共 7,344 行，其中 `mcpTools.cjs` 1,438 行、`papers.cjs` 733 行、`papersWrite.cjs` 718 行、`notes.cjs` 649 行、`rag.cjs` 594 行、`mineru.cjs` 568 行）、`skills/`（5 个 `SKILL.md`，共 283 行）与 `node scripts/sync-skills.cjs --check`：

| 类别 | 编号 | 现状问题（源码/实测核验） | 影响 |
| --- | :---: | --- | --- |
| **MCP 协议能力** | **M1** | `mcpTools.cjs:1267-1280` 仅协商 `2025-03-26` / `2024-11-05`（默认旧版），`capabilities` 仅声明 `tools: { listChanged: false }`；**未支持 `resources`、`prompts`、`structuredContent` / `outputSchema`**。 | 外部 Agent 无法通过原生 MCP Resources 读取静态规则/文库概览，也无法直接调用标准科研 Prompts，且所有工具结果都必须从 `content[0].text` 反序列化。 |
| **MCP 校验与错误** | **M2** | `mcpTools.cjs:1305-1312` 先执行 `handleToolCall` 再调用 `detectUnknownArguments` 并事后追加 `ignoredParameters` 警告（且 `update_paper` 例外）；错误以平铺字符串 `Error executing <name>: ...` 返回（`mcpTools.cjs:1333-1350`）。 | **写操作存在静默误写风险**（如 Agent 拼错可选过滤/更新字段名，数据已落库后才看到警告）；客户端/Agent 难以程序化识别 `NOTE_CONFLICT`、`PAPER_CONFLICT`、`BACKUP_RESTORE_PENDING` 等错误码与重试策略。 |
| **MCP 注解粒度** | **M3** | `mcpTools.cjs:97` 将 `manage_category` 所有动作（含无害的 `create`、`rename`、`move`）统一标注 `destructiveHint: true`。 | 许多外部客户端（Claude/Codex/Cursor）对 `destructiveHint: true` 强制弹窗人工审批，降低正常分类整理体验。 |
| **MCP 检索与阅读痛点** | **M4** | ① `search_knowledge_base`（`rag.cjs`）仅支持单个 `paperId` 或全库，**不支持 `paperIds: string[]`（选定多篇范围）**，导致跨 5–10 篇文献综述需要发起 5–10 次串行/并行往返；② `read_paper_content`（`rag.cjs:436-584`）仅支持按页/偏移分页，**不支持按 `blockId`/`chunkId` 读取邻域上下文**（而桌面端 `qaRetrievalToolbox.cjs` 已有 `get_adjacent_chunks`）；③ 无「列出全篇图表与公式清单」工具，Agent 难以获知有哪些图/表的 `blockId` 可传给 `read_paper_figure`；④ 无批量 `get_papers_brief` 聚合接口。 | 外部 Agent 做精读和跨文对比时调用次数偏多、Token 浪费明显、定位图表存在盲搜。 |
| **MCP 与 App v0.6.3 能力差** | **M5** | 桌面端已上线且高价值的 **SQLite QA 问答会话历史**（`qaSessionStore.cjs`，含完整引文锚点与检索轨迹）对 MCP 不可见；长页/大表格返回缺少调用方可控的 `maxChars` 预算上限；所有检索/阅读结果尚未显式携带程序化 `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`）。 | 桌面侧边栏读到一半的上下文无法无缝交接给外部 Agent 继续写论文；超大单页可能打爆外部分析上下文。 |
| **Skills 同步漂移** | **S1** | 实测 `node scripts/sync-skills.cjs --check`：`C:\dev\skills` 5/5 同步正常，但 **`C:\Users\yusen\.agent-skills-canonical` 全部 5 个失步**（`paperquay-library-manage` 与 `paperquay-zotero-sync` 内容陈旧，其余 3 个版本元数据陈旧）。 | 本机 Antigravity / Codex / Claude 等通过 canonical 目录加载的 PaperQuay Skills 与 `v0.6.3` 工具不一致。 |
| **Skills 结构与外链依赖** | **S2** | ① 5 个 `SKILL.md` 直接引用仓库内相对路径 `docs/MCP_AGENT_INTEGRATION.md`、`docs/notes-charter.md`（安装到 `~/.agent-skills-canonical` 后外部 Agent 工作目录通常不在 `C:\dev\PaperQuay`，无法打开）；② 3 个长 Skill 末尾重复粘贴相同的 3 条「接入与证据边界」；③ `paperquay-knowledge-search`、`paperquay-notes`、`paperquay-research-workflow` 触发词存在交叉；④ 缺少自动化契约测试校验 `SKILL.md` 提及的工具/参数名与 `mcpTools.cjs` `TOOLS` 保持零漂移。 | 跨项目目录调用时丢失笔记宪章与参数细节；触发边界模糊；后续改 MCP 工具易再次造成文档漂移。 |

### 2.2 MCP Server 升级方案（向后兼容增量演进）

#### 1. 协议层与契约加固（`electron/mcp/mcpTools.cjs`）
- **写前严格参数校验**：将 `detectUnknownArguments` 与必填/类型/枚举基础校验前移到 `handleToolCall` 之前：
  - 对所有**写工具（14 个）**：出现未知参数或类型不匹配时**直接拒绝执行**，返回结构化 `INVALID_ARGUMENTS`（列出未知键与合法键名），杜绝写后警告；
  - 对只读工具：默认可继续宽容或提供严格校验（推荐统一拒绝拼错参数并给出拼写建议，避免 Agent 误以为过滤条件已生效，例如把 `yearFrom` 误拼为 `fromYear` 却拿到未过滤全量结果！）。
- **结构化错误信封 + `structuredContent`**：
  - 协议协商支持 `2025-06-18`、`2025-03-26`、`2024-11-05`；当客户端协商版本 ≥ `2025-03-26` 时，工具响应同时提供 `structuredContent` 与向后兼容的 `content[0].text` JSON。
  - 工具异常在保留人类可读文本的同时，输出结构化 JSON 错误载荷 `{ ok: false, errorCode, tool, message, retryable, details, recoveryHint }`（例如 `NOTE_CONFLICT` 自动附带 `recoveryHint: "Call get_note to read latest updatedAt and retry"`）。
- **新增 MCP Resources（只读静态/动态 URI）**：
  - `paperquay://library/overview` — 文库家底与索引健康快照
  - `paperquay://notes/charter` — 笔记宪章（页面类型、Tiptap JSON 红线、锚点规则），彻底解决跨目录外部 Agent 读不到 `docs/notes-charter.md` 的问题
  - `paperquay://paper/{paperId}/brief` — 单篇论文骨架
  - `paperquay://paper/{paperId}/outline` — 单篇章节与图表目录
- **新增 MCP Prompts**（与第 3 节科研技能体系联动，见 3.4 节）。

#### 2. 高价值工具增强与补齐（全部只读优先，零破坏）

| 工具（新增 / 增强） | 关键参数变化 | 解决的痛点 |
| --- | --- | --- |
| **增强 `search_knowledge_base`** | 新增 `paperIds?: string[]`（与 `paperId` 互斥，上限 30 篇）+ `maxChunksPerPaper` 在多篇模式生效；每条结果显式增加 `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`） | 一次调用完成「选定文献」多篇联合检索，与桌面阅读器三档范围 100% 对齐，减少 5–10 倍往返。 |
| **增强 `read_paper_content`** | 新增 `blockId?: string` / `chunkId?: string` + `around?: integer`（默认 2，上限 10，读取锚定块前后相邻块）；新增 `maxChars?: integer`（默认 24,000，上限 80,000）并返回 `truncated` / `returnedChars` / `locatorState` | 对齐桌面 `get_adjacent_chunks`，防止大页/大表撑爆上下文，强化公式与表格邻域阅读精度。 |
| **新增 `list_paper_figures_and_tables`** | 输入 `paperId*`, `kinds?: ("image"\|"table"\|"equation"\|"chart")[]`, `pageStart?`, `pageEnd?`；输出全篇图/表/关键公式的 `blockId`, `pageNumber`, `type`, `caption`, `hasImageAsset`, `previewText` | Agent 一眼看清全篇所有图表和公式清单，精准按 `blockId` 调用 `read_paper_figure` 或校验正文-图表一致性。 |
| **新增 `get_papers_brief`** | 输入 `paperIds*`（上限 20 篇），复用 `get_paper_brief` 轻量裁剪视图（元数据、附件/译版状态、索引状态、核心大纲、批注与笔记数、引用数） | 多篇文献筛选/综述建矩阵阶段，1 次往返替代 10–20 次单篇查询。 |
| **新增 `list_qa_sessions` & `get_qa_session`** | 只读访问桌面端 `qaSessionStore.cjs`（按 `paperId` 或全局列出，读取消息正文、所选科研模式、引用列表 `[Sn]` 与检索轨迹） | 打通「桌面侧边栏精读讨论 → 外部 Agent 接力写论文/做深度综述」的上下文断点！ |
| **可选 P2 `get_retainpdf_status` / `start_retainpdf_translation`** | 只读查看某篇译版翻译任务进度；写操作受 `PAPERQUAY_MCP_WRITE` 与用户确认护栏约束（待议题一稳定后再开放） | 允许外部 Agent 在缺中文译版或需批量处理时按授权触发/查询翻译。 |

> **2026-12-22 收口注记**：上述可选 P2 设想（`get_retainpdf_status` / `start_retainpdf_translation`）已正式退役，不再在 PaperQuay MCP 内重复封装 PDF 翻译工具；相关场景统一由 RetainPDF v5.2.0 原生 MCP v2 承接，并与 PaperQuay `get_paper_details` / `attach_translated_pdf`（含可选 `variant: "sbs"`）双向协同（详见 [2026-12-22 RetainPDF v5.0.8–v5.2.0 对齐计划](2026-12-22-retainpdf-v5.2-alignment-plan.md) 决策 D3 / U9）。

### 2.3 Skills 卫生与自动化门禁方案

1. **立即同步并清理漂移**：执行 `node scripts/sync-skills.cjs` 修复 `C:\Users\yusen\.agent-skills-canonical` 的 5 个过期技能，并审查 `sync-skills.cjs` 是否支持同步子目录 `references/`（确保自包含，不依赖外部相对路径）。
2. **新增 `tests/skillsContract.test.mjs` 自动化门禁**：
   - 自动解析 `skills/*/SKILL.md` 与 `references/*.md` 中反引号提及的所有 PaperQuay MCP 工具名与参数名，与 `electron/mcp/mcpTools.cjs` 导出的 `TOOLS` 做集合差集校验——**任何新增/重命名工具或过期参数立即红灯阻断**；
   - 自动校验 `SKILL.md` 行数上限（入口路由建议 ≤ 120 行）与零仓库外泄相对路径（禁止引用运行时不可达的 `docs/...` 裸路径）；
   - 在 CI / 发布前清单加入 `npm run skills:check` 与 `npm run mcp:doctor`。
3. **收敛触发词与自包含参考层**：将重复的 3 条「接入与证据边界」和笔记宪章摘要抽取到统一的 `references/` 模板，由 `sync-skills.cjs` 同步至各技能目录（或引导读取 MCP Resource `paperquay://notes/charter`），并在 5 个 Skill 的 `description` 中建立清晰互斥的路由边界。

---

## 3. 议题三：融合三大开源科研技能库精华的架构方案

### 3.1 开源协议合规矩阵与精华提炼表

> **硬性合规红线（源码核验）**：
> - `PaperQuay` 采用 **GNU AGPL-3.0**（`C:\dev\PaperQuay\LICENSE`）。
> - `HKUSTDial/Supervisor-Skills` 采用 **CC BY-NC-SA 4.0**（包含 NonCommercial 非商业限制与 ShareAlike 同协议传染），**与 AGPL-3.0 法律上不兼容**。因此对 `Supervisor-Skills` **严禁直接拷贝、翻译或改写其任何 `SKILL.md` / `references/` / `handbook/` 原文与具体禁用词表/模板**；只能做**洁净室方法论抽象**（吸收公开学术界通用的结构化思考模式，由团队从零独立撰写原创中文/英文提示词与规范）。
> - `Yuan1z0825/nature-skills` 采用 **Apache-2.0**（FSF 明确认定与 GPLv3/AGPLv3 单向兼容）；`K-Dense-AI/scientific-agent-skills` 采用 **MIT**（与 AGPLv3 完全兼容）。两者仍建议以原创重构融入 PaperQuay 架构为主，并在 `THIRD_PARTY_NOTICES.md` / 文档致谢中标注方法论灵感来源及对应许可/引用信息。

| 开源项目 | 规模与定位 | 许可与融入方式 | 可融入的核心方法论精华 | 明确**不融入**的部分（边界） |
| --- | --- | --- | --- | --- |
| **`HKUSTDial/Supervisor-Skills`** | 13 个技能，博导科研全流程（选题→调研→写引文/正文→润色→预审→Rebuttal） | **CC BY-NC-SA 4.0**<br>→ **仅洁净室吸收理念，100% 原创重写** | ① **证据等级约束与写时门控**（主张强度不超过证据等级，无来源宁删不编）；② **致命缺陷前置短路**（早停止损，不给有硬伤的 Idea 做装饰性打分）；③ **方法论驱动的学科范式路由**（按实验/因果/实证/人文方法而非院系名切标尺）；④ **多视角对抗检索 + MECE 分类 + 句内交叉对比**；⑤ **静默质检门与可验证性分层**（程序可检 / 模型自述 / 人工确认分离，不把自检仪式污染交付正文）；⑥ **保守润色与触义修改标红原则**；⑦ **审稿人画像与先定策略再回复**。 | 任何原文模板、禁用词列表、案例剖析、以及 `drawio-reconstruction` 等专用画图工具。 |
| **`Yuan1z0825/nature-skills`** | 25 个技能，Nature/高水平期刊精读、卡片、写作、润色、盲审、返修、引文核验、统计、绘图 | **Apache-2.0**<br>→ **协议兼容；架构级借鉴 + 适配本地库** | ① **Router + Manifest + 多轴按需加载**（避免 System Prompt 膨胀）；② **定位器状态机**（`page-grounded` / `structure-grounded` / `source-limited`）——与 PaperQuay 的 MinerU `blockId` + PDF 页码高度同构；③ **白板精读 X-Ray 思维**（还原研究起点与作者赌注、区分承重设计 vs 装饰设计、图表寻反证、公式数值微例、正文/附录矛盾）；④ **结构化 Paper Card + 作者陈述/AI 分析分离 + 语境模式标定**；⑤ **盲审上下文隔离 + 事后法医级一致性审计**（算术/量纲/正文-表格排序/误差棒重叠）；⑥ **参考文献多源字段级交叉核验**（DOI 错指、漏作者、Early Access 漂移）。 | 强依赖 Python 渲染/转换的 `nature-figure`、`nature-paper2ppt`、`nature-paper2word`、`nature-paper-trans`、`nature-downloader`（交由外部 Agent 直接调用用户已装原版技能，PaperQuay 只负责供给结构化证据）。 |
| **`K-Dense-AI/scientific-agent-skills`** | 177 个技能（~145+ 为生信/化学/临床垂直工具库 + ~12 个跨学科方法论） | **MIT**<br>→ **协议兼容；精选跨学科通用方法论** | ① **科学概念对象严格分离**（观察 / 研究问题 / 假设 / 机制 / 因果估计量 / 预测 / 竞争性替代解释 / 阴性对照 / 证据，严禁混用）；② **强推论法（Strong Inference）**（先独立列出竞争性替代解释再设计判别实验）；③ **系统批判性思维标尺**（区分相关与因果、统计显著与实际重要、不显著≠等价、缺失报告≠未执行、报告完整性≠低偏倚风险）；④ **非打分型核查与 Claim–Evidence 矩阵绑定**；⑤ **PRISMA 记录/报告/研究三级区分与检索边界诚实披露**；⑥ **未发表稿件/审稿材料的隐私与人类问责边界提醒**。 | 约 145+ 个垂直学科工具脚本（RDKit、Scanpy、DiffDock、BioPython、PyTorch Lightning、临床诊断数据库等）及依赖 `screenpipe` 的 `autoskill`——完全不属于通用文献阅读器范畴。 |

### 3.2 能力分层总图：侧边栏问答 vs 外部 Agent Skills 边界划分

```mermaid
flowchart TD
    subgraph CORE["PaperQuay 本地知识与证据底座（唯一事实源）"]
        DB["SQLite 文献库 + 笔记库(Tiptap JSON + Anchor)"]
        RAG["本地 RAG (Hybrid/FTS/Exact) + MinerU AST(blockId/表格/图/公式)"]
        GRAPH["本地互引 + ABTT 语义图谱 + QA 会话历史"]
    end

    subgraph SIDEBAR["场景 A：阅读器侧边栏问答（轻量、即时、有界只读）"]
        direction TB
        S_UI["可换行紧凑技能状态条 + /斜杠技能菜单 + +溢出菜单"]
        S_REG["版本化声明式技能注册表 (qaResearchSkills.cjs)<br/>首批 6 模式: /xray /card /audit /synthesize /idea /polish"]
        S_LOOP["复用 qaAgenticLoop (2-6轮只读) + 真实 Token 预算核算"]
        S_GATE["程序计算定位器状态机 + 本地确定性后置审计 + 一键存锚点笔记"]
        S_UI --> S_REG --> S_LOOP --> S_GATE
    end

    subgraph AGENT["场景 B：外部 Agent + PaperQuay MCP（重型、多代理、跨库、写文件）"]
        direction TB
        A_MCP["PaperQuay MCP Server (Tools + Resources + Prompts)"]
        A_SKILLS["PaperQuay Skills 体系<br/>基础操作 4 Skill + 升级版 research-workflow 路由器(references/)"]
        A_HEAVY["外部重型编排能力<br/>真多子代理盲审 / 跨库联网补查(Crossref/arXiv) / 批量生成稿件与 BibTeX"]
        A_HANDOFF["标准 Evidence Packet 交接契约<br/>无缝供给外部 nature-writing / nature-figure / scientific-writing 等"]
        A_MCP --> A_SKILLS --> A_HEAVY --> A_HANDOFF
    end

    CORE --> S_LOOP
    CORE --> A_MCP
    S_GATE -. "沉淀带锚点笔记 / QA 会话" .-> CORE
    A_HEAVY -. "先读后写 / 乐观锁回写笔记与元数据" .-> CORE
```

**明确分工原则（什么放侧边栏，什么放外部 Agent）**：
- **放侧边栏问答**：需要「边看 PDF 边即时追问」「点击 `[Sn]` 毫秒级跳回原文高亮」「一键存为带 `paperquay://anchor` 摘录/论文卡」的交互式任务——单篇白板精读、单篇论文卡、已检片段法医体检、3–10 篇库内对比综述、选题压力测试、基于本地证据的段落起草与保守润色。
- **放外部 Agent + MCP Skills**：需要「真正上下文隔离的 3 盲审子代理」「全库 30+ 篇多视角并行深度调研并联动外部 Crossref/Semantic Scholar/arXiv/CNKI 查缺」「批量参考文献多源交叉验真并回写 Zotero/PaperQuay」「整篇论文/LaTeX/Word/PPT/Python 科研绘图多文件工程化生产」的重型工作流。

---

### 3.3 融入方案 A：侧边栏问答（Sidechat Q&A）科研技能层详细设计

所有接入点均已对齐 `PaperQuay v0.6.3` 实测代码架构（`qaPrompt.cjs`、`qaAgenticLoop.cjs`、`qaEvidenceRegistry.cjs`、`useQaStreaming.ts`、`qaHookHelpers.ts`、`QaComposerBar.tsx`、`ChatMessageRow.tsx`、`readerQaCommands.ts`、`readerQaNote.ts`、`qaSessionStore.cjs`）。

#### 1. 声明式技能注册表与提示词优先级（零膨胀默认问答）
- 新增共享模块 `src/shared/qaResearchSkills.cjs`（渲染进程与 Electron 主进程共用，独立于 `promptVersions.cjs`），**默认普通问答不加载任何技能指令（0 额外 Token）**。
- 每个技能定义采用严格声明式结构（不含任何可执行代码/文件路径）：
  ```ts
  interface QaResearchSkillSpec {
    id: string;                     // 如 'xray' | 'paper-card' | 'forensic-audit' | 'mece-synthesis' | 'idea-stress' | 'evidence-polish'
    version: string;                // 如 '1.0.0'，随每轮助手消息写入 SQLite，保证历史会话可复现
    slashCommand: string;           // 如 '/xray' | '/card' | '/audit' | '/synthesize' | '/idea' | '/polish'
    label: string;                  // 中文短标签（4–6字）
    summary: string;                // 一句话用途与边界说明
    allowedScopes: ('current' | 'selected' | 'library')[];
    recommendedRetrievalMode: 'single' | 'adaptive';
    minLocatorLevel: 'page-grounded' | 'structure-grounded' | 'source-limited';
    promptDelta: string;            // 严格控制在 220–450 token 内的精炼方法论指令
    outputMode: 'structured-card' | 'markdown';
    cardSchemaId?: string;          // 可选结构化卡片渲染器 ID（失败自动降级 Markdown）
    noteExportPageKind?: 'paper-card' | 'synthesis' | 'qa' | 'concept';
    retrievalHints?: {
      preferOutlineFirst?: boolean;
      preferFiguresAndTables?: boolean;
      preferAnnotations?: boolean;
    };
  }
  ```
- **不可覆盖的提示词优先级链**（在 `electron/backend/prompts/qaPrompt.cjs` 强制拼接）：
  1. **L1 核心事实与引用铁律（最高优先级，不可被技能或用户指令削弱）**：禁止编造 `[Sn]`、禁止把用户笔记 `N`/`ANN` 冒充论文原文 `S`、禁止凭模型记忆编造数值/引用；
  2. **L2 当前激活科研技能的 `promptDelta`**（仅本轮加载）；
  3. **L3 用户全局 `qaAdditionalInstructions`**（显式声明：若与 L1 证据铁律冲突，以 L1 为准）。
- **真实 Token 预算联合核算**（修复 `qaHookHelpers.ts:530` 固定 800-token 估算盲区）：
  - 在发起检索前，按实际 `coreSystemTokens + activeSkillDeltaTokens + recentHistoryTokens + selectionTokens + directiveTokens + toolSchemaAllowance + reservedOutputTokens` 实时计算剩余检索预算；当上下文窗口紧张时，自动下调种子检索块数与自适应证据预算上限，避免小窗口本地模型溢出截断。

#### 2. 首批 6 个内置侧边栏科研技能（100% 洁净室原创）

| 命令 | 名称 | 适用范围 | 推荐检索 | 融合的方法论精华 | 交付形态与笔记联动 |
| --- | --- | --- | --- | --- | --- |
| **`/xray`** | 白板深度精读 | 单篇 (`current`) | `adaptive` | 融合 `nature-paper-xray` 精读思维：还原真实问题起点与作者核心赌注、逐项拆解**承重设计 vs 装饰性设计**（必须指明是否有消融对照，无则写「未报告」）、对核心公式做符号量纲解释+具体数值微例、检查正文/图表/附录张力。 | 结构化长读卡片 → 可一键保存为 `paper-card` 或 `qa` 笔记 |
| **`/card`** | 结构化论文卡 | 单篇 (`current`) | `adaptive` | 融合 `nature-paper-card` 骨架与作者/分析分离原则：固定 8 大区块（研究问题与定位、核心方法与假设、关键图表与数值证据、基线与消融验证、作者自述局限、独立审视局限、未报告/不可评估项、可复用点与延伸假设）；严格区分「原文陈述 `[Sn]`」与「AI 综合分析」。 | 论文卡结构化视图 → 一键沉淀为 `pageKind: "paper-card"`（自动转换 `[Sn]` 为 `paperquay://anchor`） |
| **`/audit`** | 法医级批判体检 | 单篇 / 选区 (`current`) | `adaptive` | 融合 `scientific-critical-thinking` + `nature-reviewer` 法医审计 + 致命缺陷前置意识：对已检索到的正文与表格执行主张–证据对齐检查、数值/量纲/样本量/正文-表图一致性核查、相关误作因果/不显著≠等价/消融归因缺失排查、列出竞争性替代解释；明确输出「仅基于已检片段，未覆盖范围标为未核查」。 | 按严重度分组（阻断级 / 重要 / 次要）的定位列表 → 可导出审阅清单笔记 |
| **`/synthesize`** | 多篇 MECE 对比综述 | 多篇 (`selected`) / 全库 (`library`) | `adaptive` | 融合多视角对抗综合 + PRISMA 范围披露 + 句内交叉对比：先生成「文献 × 维度（问题/方法/数据工况/核心结果/局限）」证据矩阵（每格必须携带 `paperId + [Sn]`），再按主题分枝做句内交叉对比与条件化矛盾分析（不同工况明确标注不可比）；文末诚实声明「检索覆盖范围、跳过未索引篇目与盲区」。超过单轮上下文时采用**保溯源结构化 Map-Reduce**（见第 4 点）。 | 对比矩阵 + 主题综述视图 → 一键保存为 `pageKind: "synthesis"` 笔记 |
| **`/idea`** | 选题与假设压测 | 单篇 / 多篇 / 全库 | `adaptive` | 融合致命缺陷前置短路 + 强推论法（`hypothesis-generation` 对象分离）：① 先查本地库内最相近的 3–5 篇工作并列出差异轴（若存在明显重叠或被已有基线证伪则直接前置预警）；② 将构思拆解为「观察 → 核心假设 → 竞争性替代解释 → 关键判别实验与阴性对照 → 资源/可行性风险」；③ 显式声明「仅核验本地文献库，库外新近发表仍需外部检索」。 | 压测结论卡 + 下一步验证实验清单 → 可存为 `concept` 笔记 |
| **`/polish`** | 证据受控写作与保守润色 | 选区 / 单篇 / 多篇 | `single` / `adaptive` | 融合写时证据门控 + 保守润色规则 + 去 AI 味：支持「基于库内证据起草段落（每条事实绑定 `[Sn]`，无证据不编造）」与「学术中/英润色（严格区分**纯语言流畅性修改**与**可能改变科学含义/主张强度的修改**，后者用原句/改句对照表显式交由作者拍板，同时去除浮夸词与机械连接词）」。 | 干净可用正文 + 触义修改对照块（零内部自检噪音污染正文） |

#### 3. 程序计算的定位器状态机 + 免费确定性后置审计
吸取 Codex 审计报告中最关键的工程洞察：**定位可靠性绝不能靠 LLM 自吹自擂，必须由应用代码基于可信元数据计算！**

1. **应用层自动计算 `locatorState`**（在 `qaEvidenceRegistry.cjs` 与 `useQaStreaming.ts` 完成）：
   - `page-grounded`：本轮有效引用的源记录均具备合法 `paperId` 与正整数 `pageNumber`（支持精准跳页/高亮块）；
   - `structure-grounded`：具备 `blockId` 或章节结构锚点但缺少可靠页码；
   - `source-limited`：命中了纯文本回退（无 citation 数组）、仅依赖 `aiSummary`、或用户选区未携带有效页码定位；UI 顶部明确挂出灰/琥珀色「证据受限」提示条，不承诺精准跳转。
2. **本地确定性后置校验器（`src/features/reader/readerQaEvidenceAudit.ts`，零额外 LLM 开销，< 5ms）**：
   - **未知引用号检查**：检测正文出现的 `[Sn]` 是否全部注册在当前轮 `citations` 中，标出悬空引用；
   - **来源类型混淆检查**：检测是否误把用户笔记/批注（`N`/`ANN`）写成论文原文结论；
   - **未锚定数值/强断言预警**：在 `/card`、`/audit`、`/synthesize` 模式下，统计不含任何 `[Sn]` 标记的关键数据段落或绝对化措辞，以温和的角标提示用户「点击原文核实」；
   - **语义支持诚实标注**：UI 清晰区分「定位已验证（可点击跳原文）」与「语义支持度（需人工点击核对）」，绝不把链接存在包装成事实已核验。

#### 4. 保溯源多篇 Map-Reduce（供 `/synthesize` 扩展，Phase 2）
当前 `aiCommands.cjs:963` 的摘录提炼 Map-Reduce 输出自由文本摘要，若直接照搬到多篇综述会导致 `[Sn]` 与论文身份在 Reduce 阶段丢失。改造要点：
- **Map 阶段**：每篇/每批输出受控 JSON 结构 `{ paperId, paperTitle, claims: [{ dimension, statement, sourceIds: ["S1","S3"], condition, limit }] }`，每个中间项强制携带可回查的 `paperId` 与已注册 `S` 编号；
- **Reduce 阶段**：只汇总结构化记录并保留完整 `sourceIds` 映射，若模型在 Reduce 阶段丢弃或捏造了未在 Map 中出现的 `sourceId`，本地校验器立即标红并回填来源列表。

#### 5. 窄栏友好交互设计与跨提供商降级
针对 `AssistantSidebar.tsx:174`（默认宽 **408px**）与 `QaComposerBar.tsx:490`（540px / 360px 紧凑阈值）的布局约束：
- **严禁在 `QaComposerBar` 主操作行新增固定宽度下拉框或常驻按钮**（避免重演小屏裁切问题）。
- **三处无侵入入口**：
  1. **斜杠菜单分区**（`readerQaCommands.ts`）：输入 `/` 时顶部列出 6 个「科研模式（切换本轮模式，不向输入框展开长模板）」，下方保留现有用户可编辑的 5 个「快捷模板」（`/methods`、`/limitations`、`/derive`、`/compare`、`/critique`），两者命令名无冲突；
  2. **复用现有 `+` 溢出菜单**：增加「科研模式」子项，键盘上下键可达；
  3. **可换行紧凑状态条**：位于输入框上方，**默认隐藏**；仅在激活科研模式时显示 `[模式徽章 · 范围提示 · × 退出]`，在 360px / 408px / 540px 与独立弹窗（`readerDetachedSidebar.ts`）中均可自动换行不截断。
- **跨模型提供商优雅降级**（对齐 `reader.ts:187, 430` 的 OpenAI-compatible 体系与工具开关 `auto`/`on`/`off`）：
  - 当所选模型不支持 Tool Calling 或用户关闭了自适应检索时，技能自动降级为单轮检索执行，并在卡片头部显示「单轮受限检索（覆盖范围小于多轮模式）」；
  - 当模型未输出合法结构化卡片 JSON 时，无缝回退为标准 Markdown + 现有 `ChatMessageRow` 引用徽章渲染；
  - SQLite 会话表（`qaSessionStore.cjs`）每条助手消息以向后兼容的可选 JSON 字段持久化 `{ skillId, skillVersion, locatorState, auditSummary }`，旧会话打开零迁移风险，中途切换模式不影响历史消息渲染。
- **未发表手稿隐私提醒**：若用户使用云端模型并对本地未发表草稿运行 `/audit` 或 `/polish`，在首次启用时展示一次轻量提示（遵循科研审稿/手稿保密伦理）。

---

### 3.4 融入方案 B：外部 Agent 调用知识库的 Skills 与 MCP Prompts 设计

外部 Agent（Codex / Claude Code / DSH / Cursor / Antigravity）与侧边栏的核心差异在于：**具备文件读写、代码运行、多子代理并行隔离、联网跨库检索以及与其他科研技能协作的能力**。

#### 1. PaperQuay Skills 升级后的整体结构（推荐方案 D4）

保持现有 5 个 Skill 名称完全稳定（零破坏用户已有习惯与自动化脚本），将 **`paperquay-research-workflow` 升级为带 `references/` 按需加载层的科研总控路由器**，并补强其余 4 个基础技能：

```text
skills/
├── paperquay-knowledge-search/
│   ├── SKILL.md                          # 精简路由与检索铁律（适配 paperIds/blockId/图表清单/QA会话）
│   └── references/
│       └── evidence-and-locator.md       # 定位器状态机、多通道可信度与引用格式细则
├── paperquay-notes/
│   ├── SKILL.md                          # 笔记写入护栏与流程
│   └── references/
│       └── notes-charter-summary.md      # 自包含笔记宪章摘要（不再依赖外部相对路径 docs/...）
├── paperquay-library-manage/
│   └── SKILL.md                          # 文库管理与乐观锁写入
├── paperquay-zotero-sync/
│   └── SKILL.md                          # Zotero 选择性同步
└── paperquay-research-workflow/
    ├── SKILL.md                          # 总控路由器（按研究阶段动态加载对应 reference，≤ 95 行）
    ├── manifest.yaml                     # 声明阶段/任务类型 → 按需加载文件与必需 MCP 工具映射
    └── references/
        ├── deep-reading-xray-card.md     # 白板精读 + 结构化 Paper Card（复用 MinerU AST 替代临时抽提）
        ├── mece-literature-synthesis.md  # 多视角对抗检索 + PRISMA 覆盖追踪 + MECE 句内交叉对比综述
        ├── critical-audit-and-review.md  # 批判性体检 + 真隔离多子代理盲审 + 事后法医一致性审计
        ├── idea-and-hypothesis-test.md   # 致命缺陷前置短路 + 强推论假设与竞争解释 + 库内查重
        ├── ref-cross-verification.md     # 结合 PaperQuay 引用/导出与外部 Crossref/Zotero 交叉验真回写
        └── evidence-handoff-contract.md  # 标准 Evidence Packet 契约（无缝对接 nature-*/scientific-* 技能）
```

> **同步机制要求**：扩展 `scripts/sync-skills.cjs`，使其在校验哈希与复制时**递归同步每个技能目录下的 `manifest.yaml` 与 `references/`**（而不仅限于根目录 `SKILL.md`），保证安装到 `~/.agent-skills-canonical`、`C:\dev\skills` 等任意客户端目录后完全自包含。

#### 2. 外部 Agent 独享的四大高阶编排能力（发挥侧边栏做不到的优势）

1. **利用 PaperQuay 原生 MinerU AST 替代笨重临时脚本**：
   - `nature-paper-card` 原本强制运行 `prepare_paper.py` 临时解析 PDF。在 `deep-reading-xray-card.md` 中，外部 Agent 直接调用 `get_paper_brief` → `get_paper_outline` → `list_paper_figures_and_tables` → `read_paper_content` → `read_paper_figure` → `list_annotations`，直接拿到经过人工修补（`parse-edits`）和 `U+FFFD` 恢复后的高质量块、表格、公式与原图，零额外环境依赖，并直接通过 `create_note` 沉淀为带 `paperquay://anchor` 的 `paper-card` 笔记。
2. **真上下文隔离的多盲审与多视角并行检索**：
   - 在支持子代理的外部 Agent（Antigravity / Codex / Claude Code / DSH）中：
     - **深度综述（`mece-literature-synthesis.md`）**：并行派出多视角检索（主流学派 / 批评反方 / 方法论审视 / 相邻学科），先在 PaperQuay 本地库结合 `search_knowledge_base(paperIds)` + `get_paper_graph_neighbors` + `list_paper_references` 深挖，再记录未入库高频引文交由外部文献工具补齐，最终产出带 PRISMA 覆盖声明与句内对比的 `synthesis` 笔记；
     - **模拟盲审（`critical-audit-and-review.md`）**：构建不可变评审数据包（含 PaperQuay 本地库对比基线证据），用独立子代理分别产出 3 份互盲审稿意见，冻结后再跑单独的法医一致性审计与交叉综合。无子代理环境时诚实降级并显式披露。
3. **本地引文核验闭环（`ref-cross-verification.md`）**：
   - 利用 `list_paper_references` + `export_citations` 导出待核查书目，在外部 Agent 中走多源交叉验证（DOI Crossref 200/404 与标题作者比对 → 外部学术库兜底），将查出的「DOI 张冠李戴、漏作者、Early Access 卷期漂移」按 Critical/Warning/Info 分级报告，并在用户确认后通过 `update_paper`（携带 `expectedUpdatedAt` 乐观锁）一键修正 PaperQuay 本地库元数据！
4. **标准 `Evidence Packet` 上游供给契约（与生态技能零冲突协作）**：
   - 明确分工：**PaperQuay Skills 专注「证据发现、锚定、验证、沉淀与供给」**，不与用户已安装的 `nature-writing`、`nature-polishing`、`nature-figure`、`nature-response`、`scientific-writing`、`scansci-pdf` 争抢下游写作/绘图/下载职责。
   - 定义标准交接文件结构 `evidence-packet.md`（或 JSON），每条证据包含：`evidenceId (E001)`、`paperId`、`citationKey`、`bibtexEntry`、`pageNumber`、`blockId`、`locatorState`、`evidenceLevel (L1全文本 / L2摘要 / L3仅元数据)`、`verbatimExcerpt`、`authorClaim`、`agentNote`、`openGaps`。
   - 外部写作/润色/返修技能拿到这份 `Evidence Packet` 后，直接满足其最严格的「每条断言绑定已核验本地来源」铁律，同时可以通过 `get_qa_session` 继承用户在 PaperQuay 侧边栏里已经做过的前期讨论！

#### 3. MCP Prompts 镜像（惠及无 `SKILL.md` 的纯 MCP 客户端）
在 `electron/mcp/mcpTools.cjs` 中实现标准 `prompts/list` 与 `prompts/get`（`capabilities.prompts = { listChanged: false }`），首批注册 6 个原生 Prompt（直接复用上述核心工作流约束）：
- `paperquay_xray_paper`（参数：`paperId`、`focus?`）
- `paperquay_build_paper_card`（参数：`paperId`、`saveToNote?`）
- `paperquay_mece_synthesis`（参数：`topic`、`paperIds?`、`categoryId?`）
- `paperquay_forensic_audit`（参数：`paperId`、`focusClaims?`）
- `paperquay_idea_stress_test`（参数：`ideaSummary`、`categoryId?`）
- `paperquay_prepare_evidence_packet`（参数：`researchQuestion`、`paperIds?`、`citationStyle?`）

---

## 4. 分阶段实施路线图与验收门禁

遵循「先止血阻断问题 → 再加固协议与技能同步 → 最后逐层垂直切片落地科研融合」的稳健顺序，划分为 5 个独立可验收批次：

| 批次 | 目标主题 | 主要改动范围 | 核心验收标准 |
| --- | --- | --- | --- |
| **Batch 1（P0–P1）** | **RetainPDF v5.0.7 兼容性止血与契约升级** | `electron/backend/retainPdfIntegration.cjs`、`src/shared/appSettingsContract.cjs`、`src/features/literature/retainPdfUiState.ts`、`RetainPdfTranslationPanel.tsx`、相关测试（及若 D1 批准：`retain-pdf` 的 `job_validation.rs` / `prepare.rs` / `capabilities` / `desktop/main.js`） | ① `safe:v1:` 密文绝不被原样发往 `POST /api/v1/jobs`，且回退凭证/凭证引用链路通过契约单测与双应用实机翻译验证；② `workers=0`/`compile_workers=0`、15 项 `renderConfig`、`ocr.options`（剔除 server-owned 键）、`translation.options`、枚举归一化全量有单测夹具覆盖；③ `health degraded`、取消-创建竞态、轮询瞬断退避、结构化 `failureCode` 全绿。 |
| **Batch 2（P1）** | **PaperQuay MCP 协议加固与高价值检索补齐** | `electron/mcp/mcpTools.cjs`、`domains/rag.cjs`、`domains/mineru.cjs`、`domains/papers.cjs`、新增 `domains/qaSessions.cjs`、`resources` / `prompts` 注册与契约测试 | ① 写工具写前严格参数校验 + 结构化错误信封 + `structuredContent` 协商测试全绿；② `search_knowledge_base(paperIds)`、`read_paper_content(blockId, around, maxChars)`、`list_paper_figures_and_tables`、`get_papers_brief`、`list_qa_sessions` / `get_qa_session` 与 4 个 MCP Resources 全部覆盖单测并保持既有 35 工具 100% 向后兼容；③ `npm run mcp:doctor` 0 fail。 |
| **Batch 3（P1）** | **Skills 同步修复、契约门禁与外部 Agent 科研工作流升级** | `skills/paperquay-*`、`scripts/sync-skills.cjs`、`tests/skillsContract.test.mjs`、`electron/mcp/mcpTools.cjs`（6 个 MCP Prompts） | ① `sync-skills.cjs` 支持递归同步 `manifest.yaml` 与 `references/`，且 `C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical` `skills:check` 全部 0 漂移；② `skillsContract.test.mjs` 校验全部工具/参数名零漂移、零仓库外泄相对路径；③ 6 个 MCP Prompts 与 `Evidence Packet` 模板经外部 Agent 实测端到端跑通。 |
| **Batch 4（P1–P2）** | **侧边栏问答科研技能层（底座 + 首批 6 模式 + 定位审计）** | `src/shared/qaResearchSkills.cjs`、`electron/backend/prompts/qaPrompt.cjs`、`src/features/reader/hooks/qaHookHelpers.ts`、`useQaStreaming.ts`、`readerQaCommands.ts`、`readerQaEvidenceAudit.ts`、`QaComposerBar.tsx`、`ChatMessageRow.tsx`、`readerQaNote.ts`、`qaSessionStore.cjs` | ① 普通问答 0 行为回归、0 额外系统提示词 Token；② 6 个内置模式（`/xray` `/card` `/audit` `/synthesize` `/idea` `/polish`）支持单轮/自适应降级、定位器状态机与免费确定性后置审计；③ 360px / 408px / 540px 与独立弹窗实机视觉复核无裁切无遮挡；④ 旧 SQLite 会话读取兼容、模式切换不污染历史轮次、一键保存带锚点笔记无回归。 |
| **Batch 5（P2）** | **高阶体验收口（按需启动）** | RetainPDF 阶段重试/原地重渲染/`allow_partial_export` UI；侧边栏多篇保溯源 Map-Reduce；用户自定义声明式技能设置与导入导出 | ① `retry-stage`（`create_new_job: false` / `force_full_reprocess`）与 `409 derived_job_active` 全链路测试通过；② 多篇 Map-Reduce 归约后 `[paperId, Sn]` 引用保真率 100% 通过校验；③ 自定义技能长度限制、禁用脚本/路径校验、命令冲突检测与重置默认全部通过测试。 |

### 4.1 全局风险与防线清单

| 风险项 | 应对防线 |
| --- | --- |
| **开源协议污染（CC BY-NC-SA 4.0）** | 设立洁净室开发纪律：所有侧边栏 `promptDelta` 与 `skills/*/references/*.md` 均以原创中文技术规范从零撰写，交付前做文本独立性复核；仅对 Apache-2.0 / MIT 来源在 `THIRD_PARTY_NOTICES.md` 记录方法论致谢。 |
| **侧边栏窄屏工具栏回归** | 严守 360px / 408px / 540px 响应式红线，不向 `QaComposerBar` 主行新增常驻控件；交付前强制用 Electron 窗口实测截图核验。 |
| **提示词膨胀拖慢小窗口/本地模型** | 严格控制单个内置模式 `promptDelta` ≤ 450 tokens，未激活模式时完全不注入；改造 `qaHookHelpers.ts` 按真实 Token 核算而非写死 800 tokens。 |
| **跨进程写入冲突或误伤真实用户库** | RetainPDF 与 MCP 测试 100% 运行在临时隔离目录；MCP 写操作维持 `allowWhileAppRunning` + 乐观锁版本校验 + 写前严格参数校验三道防线。 |
| **“定位可点击”被误解为“事实已验证”** | 在侧边栏卡片和外部 Agent 证据包中，严格分离「定位器状态（程序计算）」与「语义支持度（人工核对）」，杜绝虚假确定性。 |

---

## 5. 附：本轮调研核验文件索引

- **RetainPDF（`C:\Users\yusen\Downloads\retain-pdf`，`2175b8b97`）**：
  - `backend/rust_api/src/app/router.rs`、`config/auth.rs`、`routes/health.rs`、`routes/jobs/create.rs`
  - `backend/rust_api/src/models/input/{request,ocr,translation,render,runtime,source}.rs`
  - `backend/rust_api/src/services/job_validation.rs`、`services/jobs/creation/{prepare,submit}.rs`、`db/rows.rs`
  - `desktop/main.js`、`desktop/src/main/desktop-config.js`
  - `frontend/src/js/features/workflow/rules.ts`、`frontend/src/js/config/capability-options.ts`
- **PaperQuay（`C:\dev\PaperQuay`，`7f96339` / `app-v0.6.3`）**：
  - `electron/backend/retainPdfIntegration.cjs`、`src/services/retainPdf.ts`、`src/features/literature/retainPdfUiState.ts`、`RetainPdfTranslationPanel.tsx`
  - `electron/mcp/mcpTools.cjs`、`electron/mcp/domains/{rag,mineru,papers,notes,graph,translatedPdfs}.cjs`、`scripts/sync-skills.cjs`、`skills/paperquay-*/SKILL.md`
  - `electron/backend/prompts/qaPrompt.cjs`、`electron/backend/qaAgenticLoop.cjs`、`qaEvidenceRegistry.cjs`、`qaRetrievalToolbox.cjs`、`qaSessionStore.cjs`、`aiCommands.cjs`
  - `src/features/reader/hooks/{useQaStreaming,qaHookHelpers,useQaCitations}.ts`、`AssistantSidebar.tsx`、`QaComposerBar.tsx`、`readerQaCommands.ts`、`readerQaCitations.ts`、`readerQaNote.ts`
