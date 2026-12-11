# PaperQuay v{{VERSION}}

本版本完成 **RetainPDF v5.0.7+ 全链路兼容与阶段重试升级、PaperQuay MCP 协议加固（39 工具 + 4 Resources + 6 Prompts）、外部 Agent Skills 自包含路由器体系与侧边栏问答科研技能层（内置 6 模式 + 定位审计 + 多篇保溯源 Map-Reduce + 自定义声明式技能）**（演进计划与决策记录见 `docs/plans/2026-12-12-retainpdf-v5-mcp-skills-and-research-qa-evolution-plan.md`）。

## 核心更新

- **RetainPDF v5.0.7+ 兼容修复与阶段级重试（Batch 1A & 5）**：
  - 修复 `safe:v1:` 加密凭证被原样提交导致 401 的阻断问题：新增 `safe:v1:` 检测与 payload 递归防线，优先通过 `GET /api/v1/capabilities` 与白名单 `credential_ref`（`env:RETAIN_*`，无明文）复用新版 RetainPDF 桌面凭证，同时提供 PaperQuay 加密覆盖密钥与一键复用设置兜底。
  - 修复 `workers=0`/`compile_workers=0` 被改写为 `100`/`8` 的并发回归，完整映射 `RenderInput` 15+ 白名单字段、`ocr.options`（剔除服务端保留键并保留显式 `false`）、`translation.options`（含 `agent_structure`/`toc_context`）、`none/full -> off/all` 枚举归一化与 300s 遗留超时拆分。
  - 区分 `GET /health` `degraded` 状态与 42000 简易口避免重复拉起；修复创建期取消竞态与 5 次瞬断指数退避轮询；新增 `stage-actions`、`retry-stage`（仅重试翻译 / 原地重渲染 / 彻底重跑 / `allow_partial_export`）、`Idempotency-Key`、`409 derived_job_active` 后台接管与双栏对照 PDF 下载。
- **MCP 协议加固与高价值检索补齐（Batch 2）**：
  - 协议协商支持 `2025-06-18`、`2025-03-26`、`2024-11-05` 及会话级 `structuredContent`；全工具调用前严格参数校验（`INVALID_ARGUMENTS` 附带拼写建议）与统一结构化错误信封（含 `retryable` 与 `recoveryHint`）。
  - 保持既有 35 个工具 100% 向后兼容，增量新增 4 个只读工具（总计 **39 工具：25 只读 / 14 写入**）：`list_paper_figures_and_tables`、`get_papers_brief`、`list_qa_sessions`、`get_qa_session`；增强 `search_knowledge_base(paperIds)` 多篇范围检索、`read_paper_content(blockId/chunkId, around, maxChars)` 与程序化 `locatorState`。
  - 新增 4 个 MCP Resources（`paperquay://library/overview`、`paperquay://notes/charter`、`paperquay://paper/{paperId}/brief`、`paperquay://paper/{paperId}/outline`）与 6 个原生 MCP Prompts（`paperquay_xray_paper`、`paperquay_build_paper_card`、`paperquay_mece_synthesis`、`paperquay_forensic_audit`、`paperquay_idea_stress_test`、`paperquay_prepare_evidence_packet`）。
- **外部 Agent Skills 渐进披露路由器与契约门禁（Batch 3）**：
  - 保持 5 个 `paperquay-*` 技能名称稳定，清除全部运行态不可达的 `docs/...` 裸相对路径；`paperquay-research-workflow` 升级为 `SKILL.md` 路由器 + `manifest.yaml` + 6 份洁净室原创 `references/*.md`（含标准 `Evidence Packet` 交接契约与 `THIRD_PARTY_NOTICES.md`）。
  - 加固 `scripts/sync-skills.cjs` 递归哈希与同步，新增 `tests/skillsContract.test.mjs` 自动拦截工具/参数/资源/Prompt 漂移、行数超限与外泄路径。
- **侧边栏问答科研技能层、定位审计与多篇保溯源 Map-Reduce（Batch 4 & 5）**：
  - 新增声明式技能注册表与首批 6 个内置模式（`/xray`、`/card`、`/audit`、`/synthesize`、`/idea`、`/polish`，单模式 `<= 450` tokens，普通问答 **0 额外 Token**）、L1 > L2 > L3 不可覆盖提示词链与真实 Token 预算联合核算。
  - 新增基于可信元数据计算的 `locatorState` 状态机与 `< 5ms` 本地确定性审计器（悬空引用、笔记冒充原文、未锚定数值、单轮降级与语义人工核对分离标注），接入窄栏友好入口（`/` 分区、`+` 溢出菜单、默认隐藏可换行状态条、主操作行零新增常驻控件）、SQLite/MCP 双向持久化与按模式映射的笔记 `pageKind`。
  - 落地多篇 `/synthesize` 保溯源 Map-Reduce（跨篇非法 `[Sn]` 过滤、捏造告警、遗漏来源回填与 `AbortSignal` 取消）及用户自定义声明式科研技能（450 token / 脚本 / 路径 / 命令冲突防线、JSON/YAML 导入导出与设置页管理）。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig + Vite 构建）：通过。
- `npm run mcp:bundle` 与 `npm run mcp:doctor -- --ci`（8 pass / 0 warn / 0 fail；39 工具与文档/打包一致）：通过。
- `node scripts/sync-skills.cjs --check --all`（本机双目标 5/5 零漂移）：通过。
- `npm test`：2,265 项回归（2,253 通过、0 失败、12 项 opt-in 跳过）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` 与 24 场景窄栏 Electron 布局校验：通过。
