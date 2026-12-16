# PaperQuay 工程严谨度、架构防熵增与桌面验收体系提升计划

**Version 1.0.0**

- 日期：2026-12-17（Asia/Shanghai）
- 源码基线：`0e8f241`（PaperQuay `0.6.15`）
- 状态：已完成（Batch 0 已在 `v0.6.15` 发布；Batch 1–4 已于 2026-12-17 逐批交付并完成验收，其中 Batch 2 按用户拍板保留 HTML 体检报告暂不展开重构）
- 目标环境：Windows x64 · Antigravity + 本地 `pstack`（v0.15.51）与 Matt Pocock skills 协同开发

---

## 1. 目标、前置已完成项与边界

### 1.1 解决什么问题

PaperQuay 在 `0.6.x` 阶段高频迭代，已建立 2,495 项自动化测试、7 套 `tsconfig`（含 `electron/` + `bin/` + `src/shared/` + 受跟踪 `scripts/*.cjs` 100% `checkJs`）、`eslint --max-warnings 0`、`mcp:doctor`、`skills:check` 与无头 `axe` 门禁。但对标 `pstack` 与 `mattpocock/skills` 的工程实践，当前仍有四类结构性摩擦亟待补齐：

1. **缺少领域单一事实源（术语与不可逆决策）**：仓库有 50+ 份 `docs/plans/` 与 `docs/changes/`，却缺少 `GLOSSARY.md` 和 `docs/adr/`。新会话与子代理反复重新推导 `paper`/`attachment`/`pdf_asset`/`pdfVariant`、`blockId`/`excerpt anchor`/`noteAnchorBlock`、`notes.type`/`page_kind`、无损 RAG 开关等边界，易引发术语漂移或重复提出已被否决的方案。
2. **高频改动热点与超大模块重叠**：近 35 次提交的最高频文件（`readerPreferencesContent.tsx`、`BlockViewer.tsx`、`useReaderDocument.ts`、`libraryDatabaseStore.cjs`、`mcpTools.cjs`）同时也是全仓 2,000+ 行最大文件，继续堆叠特性会加速浅包装与跨层耦合（divergent change）。
3. **重复人工对齐仍未完全机械化**：发版 12 文件版本头、活文档工具读写数统计（如 `mcp-agent-flow.md` 曾在 `0.6.14` 滞后于 46 工具）、IPC/MCP 多点登记与剩余 22 个 `tests/*.mjs`（61 处 `checkJs` 诊断）仍依赖人工留心。
4. **桌面端实机回归缺乏固化可复跑资产**：每次大版本发版前常需临时编写一次性 Electron 隔离烟测脚本，缺少冷启动可复跑的桌面验收规范与 Top 5 核心路径 Feature Map。

### 1.2 前置已完成项（Batch 0，`v0.6.15`）

- 已按 `writing-for-agents`（含 `SKILL-MECHANICS.md`）完成 `skills/paperquay-*` 全部 17 个文件、`AGENTS.md` 与 `tests/paperquaySkills.test.ts` 的整改与验证（补齐 3 个顶层触发分支、消除三重重复工具墙与两跳路由、锁定 46 个 MCP 工具 100% 覆盖棘轮），并已同步本机双目录且发布 `app-v0.6.15`。

### 1.3 明确非目标与纪律红线

- **不整套照搬自动化发版/合并流**：禁用 `pstack` 的 `shipping` / `autopilot-*` / `babysit` / `opening-a-pr` 与 `never-block-on-the-human`，严守 `AGENTS.md`「仅在明确授权时 commit/切分支/push」。
- **不全局硬套 Cursor 专属模式**：不启用 `poteto-mode` 全局接管，也不在 Codex/Claude 重复安装与 `~/.agent-skills-canonical` 冲突的同名插件，一律按批次显式点名加载所需叶 skill。
- **不触碰真实用户数据**：任何桌面启动、测试与验收脚本一律使用 `.tmp-work/` 下独立 `--user-data-dir`，严禁写入 `%APPDATA%\PaperQuay`。
- **不做无依据的“为拆而拆”**：Batch 2 先只读巡检出可视化报告，经人工拍板后再形成实施计划，不在体检阶段偷改业务代码。

---

## 2. 现状量化基线（`0e8f241`）

### 2.1 高频改动热点与大模块重叠基线

基于近 35 次提交（排除 `docs/`、`tests/`、`CHANGELOG.md`、`README*`、`package-lock.json`、`.github/`）及 `src/`、`electron/` 行数统计：

| 模块路径 | 行数 | 近 35 次改动次数 | 归属域 | 架构风险信号 |
| --- | ---: | ---: | --- | --- |
| `src/features/reader/readerPreferencesContent.tsx` | 2,776 | 7 | 设置/阅读器偏好 | 全仓第 1 大 + 最高频热点，易发生 Divergent Change |
| `electron/backend/libraryDatabaseStore.cjs` | 2,706 | 5 | SQLite 文库存储 | 跨功能 schema/query 持续汇聚，需防状态与写入契约外泄 |
| `src/features/blocks/BlockViewer.tsx` | 2,475 | 7 | 结构块阅读与选区 | 与 `blockViewerContent.tsx`（1,750 行）共同承担高频交互 |
| `src/features/graph/KnowledgeGraphWorkspace.tsx` | 2,453 | — | 知识图谱工作区 | 视角、布局退化守卫与交互状态集中 |
| `electron/backend/backupImport.cjs` | 2,291 | — | 加密备份导入恢复 | 高危状态机与磁盘/DB 回滚核心 |
| `electron/mcp/mcpTools.cjs` | 2,242 | 7 | MCP 协议注册与校验 | 46 工具 Schema 与分发集中，与 `knowledgeMcpService.cjs`（改 7 次）强联动 |
| `src/features/reader/readerRag.ts` | 2,229 | — | 阅读器本地 RAG | 检索与上下文拼装复杂 |
| `src/features/reader/hooks/useReaderDocument.ts` | 2,172 | 6 | 阅读器文档生命周期 | 标签页、热同步、译版与缓存交汇处 |
| `electron/ipcAllowlist.cjs` / `ipcCommandRegistry.cjs` | — | 7 / 6 | Electron IPC 边界 | 每次加功能高频同步点 |

### 2.2 现有工程门禁与缺口对照

| 维度 | 当前已有资产 | 剩余缺口 | 对应批次 |
| --- | --- | --- | --- |
| 领域语言与决策 | `docs/notes-charter.md`、`docs/plans/*`、`docs/changes/*` | 无 `GLOSSARY.md`、无 `docs/adr/` | Batch 1 |
| 架构健康监控 | `tests/backendModuleStructure.test.mjs`、`appSettingsModuleStructure.test.mjs` | 无面向高频热点的浅模块/深化巡检基线 | Batch 2 |
| 机械门禁与棘轮 | `checkjsAllowlist.test.mjs`、`skillsContract.test.mjs`、`paperquaySkills.test.ts`（46 工具） | 发版 12 文件版本头/活文档工具读写数无统一校验；22 个 `tests/*.mjs`（61 处诊断）未入 `checkJs` | Batch 3 |
| 桌面端实机验收 | `tests/axeAudit.test.mjs`、`scripts/verify-qa-research-layout.mjs` | 缺冷启动可复跑的桌面核心链路验收技能与 Feature Map | Batch 4 |

---

## 3. 总体推进路线与状态看板

```mermaid
flowchart LR
  B0["Batch 0 (已完成 v0.6.15)<br/>writing-for-agents 治理<br/>skills/ + AGENTS.md"] --> B1["Batch 1<br/>domain-modeling<br/>GLOSSARY.md + docs/adr/"]
  B1 --> B2["Batch 2<br/>improve-codebase-architecture<br/>热点 HTML 体检 + grilling 计划"]
  B1 --> B3["Batch 3<br/>pstack/correct + build-the-lever<br/>高频摩擦机械门禁 + tests checkJs"]
  B1 --> B4["Batch 4<br/>create-verification-skill<br/>verify-paperquay 桌面验收闭环"]
  B2 -. "拍板后按需派生业务重构计划" .-> IMPL["后续具体深化重构批次<br/>(tdd + code-review + blast-radius)"]
```

| 批次 | 主题 | 核心依赖 Skill | 前置依赖 | 预计变更面 | 当前状态 |
| --- | --- | --- | --- | --- | --- |
| **Batch 0** | Skills 与 `AGENTS.md` 审计重构 | `writing-for-agents` | 无 | `skills/`、`tests/paperquaySkills.test.ts`、`AGENTS.md` | ✅ 已完成（`v0.6.15`） |
| **Batch 1** | 领域词汇表与关键 ADR 奠基 | `domain-modeling` | Batch 0 | `GLOSSARY.md`、`docs/adr/*.md`、`AGENTS.md` | ✅ 已完成（2026-12-17，`GLOSSARY.md` + ADR 0001–0006） |
| **Batch 2** | 热点架构深化体检与方案对齐 | `improve-codebase-architecture` + `codebase-design` + `grilling` | Batch 1 | 临时 HTML 报告 + 拍板后 `docs/plans/*.md`（只读不改业务代码） | ✅ 已完成（2026-12-17，HTML 报告已交付；按用户决策暂不选型深化） |
| **Batch 3** | 重复失误机械门禁与测试 `checkJs` 收尾 | `pstack/correct` + `build-the-lever` + `typescript-best-practices` | Batch 1（可与 Batch 4 互换） | `scripts/`、`tests/`、`tsconfig.tests.mjs.json`、`docs/typecheck-backlog.md` | ✅ 已完成（2026-12-17，A–E 全部红转绿验收、`tests/**/*.mjs` 76/76 100% `checkJs`） |
| **Batch 4** | Electron 桌面实机验收技能与 Feature Map | `pstack/create-verification-skill` | Batch 1（可与 Batch 3 互换） | 桌面验收技能文档 + 隔离驱动脚本 + 实跑证据 | ✅ 已完成（2026-12-17，`docs/verification/verify-paperquay/` + `smoke-all` 实跑留证） |

> 推进纪律：每轮仅开启一个批次；上一批未完成验收签字不进入下一批。每批执行前可直接使用 §4 对应的单块复制 Prompt 开新会话。

---

## 4. 分批详细设计与可执行 Prompt

### Batch 1：领域词汇表（`GLOSSARY.md`）与关键架构决策（`docs/adr/`）

#### 1. 目标与范围
- 提炼 PaperQuay 跨子系统的统一领域词汇，严格剥离实现细节（函数名/文件名/SQL 字段不塞进 `GLOSSARY.md` 解释），确保人和 Agent 对同一概念只用同一个词。
- 按 `domain-modeling` 三门槛（**难逆转 + 缺上下文易困惑 + 存在真实权衡**）沉淀 4–6 份短 ADR 至 `docs/adr/0001-*.md`：
  - `0001`：文献元数据写入强制 `UPSERT` 禁 `INSERT OR REPLACE`（防外键级联删除）
  - `0002`：笔记以 Tiptap `contentJson` 为结构化事实源并硬守摘录锚点保真
  - `0003`：移出知识库（`ragEnabled: false`）采用无损暂停保留向量索引
  - `0004`：Electron Fuses 保持 `runAsNode: true` 以兼容安装版内置 MCP 运行时
  - `0005`（按核实决定）：受管目录原地原子改名 vs 外链 `keep` 只读不碰（或 `checkJs` 单向棘轮）
- 在 `AGENTS.md` 的 `Context Pointers` 增加 `GLOSSARY.md` 与 `docs/adr/` 入口。

#### 2. 验收标准
- `GLOSSARY.md` 覆盖全部 6 组核心易混概念且不含实现细节；每一术语均有源码/现存活文档核实依据。
- 每份 ADR 均显式满足三条门槛，且无冗余流水账；`git diff --check` 0 警告；未改动任何业务代码。

#### 3. 批次 Prompt（整块复制发给新会话）

```text
请在 `c:\dev\PaperQuay` 中读取并严格按 `C:\Users\yusen\.agent-skills-canonical\domain-modeling\SKILL.md`（含其同目录 `GLOSSARY-FORMAT.md` 与 `ADR-FORMAT.md`）执行 Batch 1，同时遵守仓库 `AGENTS.md` 与 `docs/plans/2026-12-17-engineering-rigor-and-verification-elevation-plan.md` 中的 Batch 1 边界。

目标：为 PaperQuay 沉淀一份克制、不含实现细节的 `GLOSSARY.md` 和 4–6 份高承重 `docs/adr/`，作为后续架构体检、代码审查与多 Agent 协作的统一术语和不可逆决策基线。

执行要求：
1. 先核实源码与现存活文档（`docs/notes-charter.md`、`docs/MCP_AGENT_INTEGRATION.md`、`docs/architecture/*.md`、`docs/ui-design-system.md`、`electron/shared/`、`electron/backend/`），不凭记忆假设；发现术语冲突或代码与文档不一致时先向我提问拍板，再落盘。
2. 优先覆盖这 6 组高频易混概念：
   - `paper` / `attachment` / `pdf_asset` / `pdfVariant`（原版、译版、受管目录 vs 外链 `keep`）
   - `blockId` / `chunkId` / `excerpt anchor`（`paperquay://anchor/<id>`） / `noteAnchorBlock`
   - `notes.type`（来源语义）vs `notes.page_kind`（结构语义）vs Obsidian Vault `.md`
   - `ragEnabled: false`（无损暂停并保留向量索引）vs 清除索引
   - MCP 并发与安全护栏（`PAPERQUAY_MCP_WRITE=off`、`allowWhileAppRunning` 乐观锁、`BACKUP_RESTORE_PENDING`）
   - `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`）
3. ADR 严格遵守「难逆转 + 缺上下文易困惑 + 存在真实权衡」三条门槛，只记录真正承重的 4–6 项决策。
4. 在 `AGENTS.md` 的 `Context Pointers` 中补入 `GLOSSARY.md` 与 `docs/adr/` 指针。
5. 自己主导执行，必要时可用只读子代理辅助核查源码；不要修改任何业务代码，不要自动 `git commit` / `git push`。

验收汇报要求：列出 `GLOSSARY.md` 术语清单、每份 ADR 标题与三条门槛依据、发现的任何代码/文档口径冲突，以及 `git diff --check` 结果。
```

---

### Batch 2：热点架构深化体检与方案对齐（只读报告 + `grilling` 拍板）

#### 1. 目标与范围
- 读取 Batch 1 产出的 `GLOSSARY.md` 与 `docs/adr/`，聚焦 §2.1 所列的近期高频改动热点与 2,000+ 行核心模块，用 `codebase-design` 的共享词汇（`module` / `interface` / `depth` / `seam` / `adapter` / `leverage` / `locality`）和**删除测试**识别真正的深化机会。
- 在临时目录（`%TEMP%` 或 `.tmp-work/`，不进入 git 工作树）生成自包含的可视化 HTML 架构巡检报告（含候选卡片、Before/After 结构图、推荐强度徽章与 Top 推荐）。
- 等用户选定 1–2 个候选后，用 `grilling` 分轮扫清决策树，将最终选定方案落盘为独立的 `docs/plans/YYYY-MM-DD-<topic>-plan.md`；对用户基于承重理由否决的候选，按需追加 ADR 避免后续重复建议。

#### 2. 验收标准
- HTML 报告已生成于临时目录且可在浏览器打开查看，所有候选均基于真实 `file:line` 与近期 `git log` 热点，无凭空猜测。
- 严格遵循先汇报选型、再 `grilling` 对齐、最后落盘计划文档的停顿点；本批不改动业务代码。

#### 3. 批次 Prompt（整块复制发给新会话）

```text
请在 `c:\dev\PaperQuay` 中读取并按以下三个 skill 协作执行 `docs/plans/2026-12-17-engineering-rigor-and-verification-elevation-plan.md` 的 Batch 2：
- `C:\Users\yusen\.agent-skills-canonical\improve-codebase-architecture\SKILL.md`（及其同目录 `HTML-REPORT.md`）
- `C:\Users\yusen\.agent-skills-canonical\codebase-design\SKILL.md`
- `C:\Users\yusen\.agent-skills-canonical\grilling\SKILL.md`

目标：以 YAGNI 原则聚焦 PaperQuay 近期高频改动热点与 2,000+ 行核心模块，找出真正值得「浅模块深化」的候选重构项，先产出可视化 HTML 报告让我挑选，再进入追问对齐。

重点热点参考（结合最新 `git log` 动态调整）：
- `src/features/reader/readerPreferencesContent.tsx`（~2,776 行）
- `src/features/blocks/BlockViewer.tsx`（~2,475 行）与 `blockViewerContent.tsx`（~1,750 行）
- `src/features/reader/hooks/useReaderDocument.ts`（~2,172 行）与 `readerRag.ts`（~2,229 行）
- `electron/backend/libraryDatabaseStore.cjs`（~2,706 行）与 `backupImport.cjs`（~2,291 行）
- `electron/mcp/mcpTools.cjs`（~2,242 行）
- `src/features/graph/KnowledgeGraphWorkspace.tsx`（~2,453 行）

执行要求：
1. 先读 `GLOSSARY.md` 与 `docs/adr/`，全程严格使用 `codebase-design` 词汇（`module` / `interface` / `depth` / `seam` / `adapter` / `leverage` / `locality`）与删除测试；尊重现有 `tests/backendModuleStructure.test.mjs`、`tests/appSettingsModuleStructure.test.mjs` 的结构约定。
2. 使用独立只读子代理走查热点，重点定位：理解单个概念需跨多层跳转、接口与实现同样复杂的浅包装、测试被迫耦合内部实现、以及跨层泄漏的缝。
3. 在 OS 临时目录输出自包含 HTML 报告（Tailwind + Mermaid + Before/After 对比图 + Top 推荐），并向我汇报绝对路径与候选摘要。
4. 报告输出后**暂停等待我选择 1–2 个候选**；我选定后再用 `grilling` 分轮扫清决策树，并将拍板方案整理为新的 `docs/plans/YYYY-MM-DD-<topic>-plan.md`（不直接修改业务代码；若某候选因承重理由被我否决，按 `domain-modeling` 评估是否补记 ADR）。
```

---

### Batch 3：高频人工摩擦机械化加固（`pstack/correct`）与 `tests/*.mjs` `checkJs` 清尾

#### 1. 目标与范围
- 阶段 A（只读审计 + 方案勾选）：挖掘近 40 次提交、revert、`docs/RELEASE.md` 与 `docs/typecheck-backlog.md`，归纳出现 ≥2 次的同类工程摩擦，按「架构/单一事实源 > 类型 > 带修复提示的 Lint/测试棘轮 > 文档」评级，重点审查四类候选：
  1. **发版多文件同步与活文档数字漂移**：将 6 份活文档版本头 + `docs/architecture/mcp-agent-flow.md` 工具读写数（28/18）纳入 `scripts/mcp-doctor.cjs --ci` 或单测棘轮，并评估新增幂等 `scripts/bump-version.cjs`。
  2. **IPC / MCP 多点登记一致性**：核查 `electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs`、`electron/mcp/mcpTools.cjs` 是否存在漏守卫的平行清单。
  3. **`tests/*.mjs` 剩余 `checkJs` 尾债**：`docs/typecheck-backlog.md` 剩余 22 个文件 / 61 处诊断，评估分批清零并把 `tsconfig.tests.mjs.json` 锁进单向棘轮。
  4. **Windows 路径 / 文件锁 / 纯 Node `require('electron')` 守卫**：检查全仓是否还有未受测试棘轮保护的同类盲区。
- 阶段 B（用户确认勾选后实施）：每新增一条机械门禁，必须**先在真实违规样本上证明其会失败（红灯）**，再恢复代码使全仓转绿。

#### 2. 验收标准
- 阶段 A 输出证据表（每类失误的 commit/文件证据、选定加固层级、为何不选更高层级），经用户勾选后才动代码。
- 阶段 B 全部改动通过 `npm run lint`、`npm run build`、`npm test`、`node scripts/mcp-doctor.cjs --ci`、`git diff --check`；若动了 `docs/typecheck-backlog.md` 需同步更新精确数字。

#### 3. 批次 Prompt（整块复制发给新会话）

```text
请在 `c:\dev\PaperQuay` 中读取并遵循以下 skill，执行 `docs/plans/2026-12-17-engineering-rigor-and-verification-elevation-plan.md` 的 Batch 3：
- `C:\Users\yusen\.agent-skills-canonical\pstack\skills\correct\SKILL.md`
- `C:\Users\yusen\.agent-skills-canonical\pstack\skills\principle-build-the-lever\SKILL.md`
- `C:\Users\yusen\.agent-skills-canonical\pstack\skills\typescript-best-practices\SKILL.md`

目标：从 PaperQuay 近 40 次提交与历史修复中识别「反复靠人工提醒或手工多点同步」的失误类型，按「架构/单一事实源 > 类型 > 带修复指引的 Lint/测试棘轮 > 文档」的最高可行层级落地加固。

阶段 A（先只读审计并停下来等我勾选，不要直接改代码）：
1. 盘点近 40 次 commit、revert、`docs/RELEASE.md` 与 `docs/typecheck-backlog.md`，归纳出现 ≥2 次的同类失误，重点核查：
   - 发版 12 文件版本头与活文档工具读写数（如 `docs/architecture/mcp-agent-flow.md`）能否收进 `scripts/mcp-doctor.cjs --ci` 或单测，并评估是否新增幂等 `scripts/bump-version.cjs`；
   - `electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs` 与 `electron/mcp/mcpTools.cjs` 是否存在缺单向棘轮的多点手写清单；
   - `docs/typecheck-backlog.md` 剩余 22 个 `tests/*.mjs`（61 处 `checkJs` 诊断）清零并加锁的工作量与拆分建议；
   - Windows 路径/文件锁/纯 Node `require('electron')` 守卫是否存在漏网同源点。
2. 输出「失误类型表（真实 commit/file:line 证据 + 推荐加固层级 + 为何更高层级不适用）」，等我拍板本批实施清单。

阶段 B（确认后实施，自己承担核心设计与关键加固，不整包外包）：
1. 每条新增校验必须先在真实违规样例上实跑证明能抓错（红灯），再恢复并通过全量门禁。
2. 跑齐 `npm run lint`、`npm run build`、`npm test`、`node scripts/mcp-doctor.cjs --ci`、`git diff --check`，汇报每项改动、红转绿证明与测试结果；不自动 commit/push。
```

---

### Batch 4：固化可复跑的 Electron 桌面端实机验收技能与 Feature Map

#### 1. 目标与范围
- 按 `pstack/create-verification-skill` 盘点 PaperQuay 桌面启动入口、Electron/CDP 驱动方式、稳定 ARIA/data-testid 选择器与隔离数据策略，生成一套冷启动可复跑的 `verify-paperquay` 验收规范与 Top 5 核心用户链路 Feature Map：
  1. **文库与 PDF 文件名规范化**：导入 PDF → 预览/勾选规范化 → 一键撤销；
  2. **阅读器与对照双栏**：打开论文 → 原/译版对照翻页 → 切页与重开保活；
  3. **侧边栏科研模式 QA**：打开侧边栏 → 触发 `/` 科研模式菜单与空输入直跑状态检查；
  4. **笔记与摘录锚点**：创建/打开笔记 → 摘录锚点跳转 → Vault 授权状态检查；
  5. **加密备份与恢复冒烟**：导出 `.pqbackup` → 在另一独立隔离 `--user-data-dir` 恢复并核验论文可读。
- **落盘位置先行确认**：不写 `.cursor/skills/`，开工前先与用户确认放仓库内（如 `docs/verification/verify-paperquay/` + 辅助脚本）还是本机规范目录（`C:\Users\yusen\.agent-skills-canonical\verify-paperquay\`）。
- **硬红线**：
  - 严禁触碰 `%APPDATA%\PaperQuay`，每次运行必须从 `.tmp-work/verify-<run>/` 空目录或种子副本启动；
  - 清理脚本只终止本次自启 PID（禁止按进程名杀 `electron.exe`），并保证证据截图与日志在清理后完好留存。

#### 2. 验收标准
- 生成的验收技能与 Feature Map 无占位符，全部选择器与命令均来自真实代码。
- **端到端实跑一次**：按生成的 `Launch → Doctor → Drive（完整跑通至少 1 条 Feature Map 核心链路）→ Evidence 截图留证 → Cleanup 清理进程与临时用户目录 → 复核证据仍存在`，把实跑日志、截图路径与清理确认写入最终汇报。

#### 3. 批次 Prompt（整块复制发给新会话）

```text
请在 `c:\dev\PaperQuay` 中读取并按 `C:\Users\yusen\.agent-skills-canonical\pstack\skills\create-verification-skill\SKILL.md` 执行 `docs/plans/2026-12-17-engineering-rigor-and-verification-elevation-plan.md` 的 Batch 4，严格遵守 `AGENTS.md` 的真实数据隔离与工作区清理红线。

目标：为 PaperQuay 构建一套冷启动可复跑的桌面实机验收规范（`verify-paperquay`）与 Top 5 核心链路 Feature Map，取代每次发版前临场手写一次性验收脚本。

执行要求：
1. **先确认落盘位置**：不要写进 `.cursor/skills/`；开始写文件前先问我：放仓库内（例如 `docs/verification/verify-paperquay/`）还是本机 skill 目录（`C:\Users\yusen\.agent-skills-canonical\verify-paperquay\`）。
2. **采访仓库而非问我**：自行从 `package.json`、`electron/dev.cjs`、`tests/axeAudit.test.mjs`、`scripts/verify-qa-research-layout.mjs` 与前端组件中确认启动命令、就绪信号、可用驱动方式（CDP / Electron / Playwright）与稳定选择器（优先 ARIA / data 属性，避免坐标硬编码）。
3. **隔离与清理红线**：
   - 严禁触碰 `%APPDATA%\PaperQuay`，必须从 `.tmp-work/verify-<run>/` 独立 `--user-data-dir` 启动；
   - 清理只终止本次自启 PID（绝不按 `electron.exe` 进程名群杀），且清理后必须保留证据截图与日志。
4. **Feature Map 覆盖 Top 5 核心用户路径**：
   - 文库导入 PDF + 文件名规范化预览/执行/撤销；
   - 阅读器打开论文 + 原/译版对照双栏；
   - 侧边栏科研模式问答（`/` 菜单与空输入直跑）；
   - 笔记创建、摘录锚点与 Vault 状态；
   - 加密 `.pqbackup` 导出与独立目录恢复冒烟。
5. **必须实跑证明后交付**：按生成的步骤端到端实跑一次（`Launch → Doctor → Drive 至少 1 条完整路径 → Capture Evidence → Cleanup → 确认证据留存且无残留临时目录/僵尸进程`）。汇报中附上实跑命令、输出摘要、证据截图路径及未覆盖的边界项；不自动 commit/push。
```

---

## 5. 日常开发即插即用专项 Prompt 模板

以下两段不属于串行主批次，在日常新功能、重构或性能调优时按需复用：

### 5.1 高危改动合入前压测（`blast-radius` + `code-review` + `interrogate`）

```text
请对当前分支/工作区改动（基准 `<填 commit/branch，默认 HEAD~1 或 main>`，对应计划 `<填 docs/plans/xxx.md>`）执行只读验收三联检，不要修改业务代码：
1. 按 `C:\Users\yusen\.agent-skills-canonical\pstack\skills\blast-radius\SKILL.md` 找出“本次改动安全所依赖的 1–2 个核心前提”，在 `.tmp-work/` 写临时脚本实跑证明（跑完清理脚本，保留命令与输出）。
2. 按 `C:\Users\yusen\.agent-skills-canonical\code-review\SKILL.md` 派两个独立只读子代理并行做 **Standards（对照 `AGENTS.md` + `GLOSSARY.md` + Fowler 坏味道）** 与 **Spec（逐行对照计划文档查漏项与 scope creep）** 双轴审查，分栏汇报不合并。
3. 如本次触及存储、备份恢复、并发锁、路径安全或 IPC，再按 `C:\Users\yusen\.agent-skills-canonical\pstack\skills\interrogate\SKILL.md` 做对抗试错，只保留能跑出真实失败复现的发现。
```

### 5.2 性能优化基准审校与迭代（`benchmark-checklist` + `hillclimb`）

```text
我要优化 PaperQuay 的 `<填目标，如：长文档 PDF.js 渲染 / RAG 混合检索延迟 / 知识图谱首次布局耗时>`。
1. 先按 `C:\Users\yusen\.agent-skills-canonical\pstack\skills\benchmark-checklist\SKILL.md` 审查并冻结可重复测速脚本（交替运行 ≥5 轮、定位真实瓶颈、校验错误计数与工作确实执行，绝不测缓存空跑）。
2. 基线确认后按 `C:\Users\yusen\.agent-skills-canonical\pstack\skills\poteto-mode\playbooks\hillclimb.md` 的实验纪律逐轮推进：单假设改动 → 实测对比 + 跑回归测试 → 收益过噪且测试全绿才保留，否则立即完整回滚；在 `.tmp-work/decision.tsv` 记录每轮尝试。
3. 严禁自动 commit/push，达到目标或遇到平台期时汇报完整前后数据表与 `decision.tsv` 摘要，并在收工前清理临时目录。
```

---

## 6. 统一收工与变更归档约定

- 每批验收通过后，按仓库惯例更新本文 §3 状态看板，必要时在 `docs/changes/` 补记对应变更记录。
- 涉及 `scripts/`、`tests/`、`tsconfig*.json` 改动时，按 `AGENTS.md` 跑齐对应门禁（Windows 遇 esbuild `Access is denied` 时将 `TEMP`/`TMP` 指向 `$PWD\.tmp-build` 并在结束后删除）。
- 发版迭代仍统一遵循 `docs/RELEASE.md`（仅在用户明确授权后执行 commit、tag 与 push）。
