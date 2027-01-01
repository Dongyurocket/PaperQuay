# PaperQuay Agent-Native `pq` CLI 升级方案（参考 HKUDS/CLI-Anything）

> 日期：2027-01-01
> 基线版本：`v0.14.3`（提交 `2c901f3`）
> 状态：**已完成全部 4 波次（Batch 0–5）实施与全仓终验门禁（详见 `docs/verification/cli-test-matrix.md`）**
> 参考标杆：[HKUDS/CLI-Anything](https://github.com/HKUDS/CLI-Anything)（对标其 `HARNESS.md` 7 阶段方法论、Zotero 桌面库会话模型、`repl_skin.py`、4 层发现栈与 4 层真后端测试规范）

---

## 1. 已拍板核心决策（Final Decisions）

以下 5 项设计决策已全部确认并定稿，贯穿全文所有契约、代码清单与验收门禁，实施阶段严格按此执行：

| 决策号 | 决策主题 | 最终定稿方案 |
|---|---|---|
| **D-CLI-1** | 独立 CLI 的 `--async` 后台作业架构 | **SQLite 持久化作业表 + Detached 子进程**：`pq index run` / `pq mineru parse` / `pq overview generate` 传 `--async` 时，把作业记录持久化到共享 SQLite，并以真正 detached 子进程运行（自持跨进程租约、心跳与日志）；父进程返回 `{ async: true, jobId, pid, logPath, phase }` 后退出且不中止已分离作业；`pq job status` / `pq job cancel` / `pq job logs` 跨进程可读可停。 |
| **D-CLI-2** | 无参数运行 `pq` 的默认行为 | **安全显式模式**：无参数执行 `pq` 始终输出静态 `--help`（0 配置读取、0 密钥读取）并在末尾提示 `Run "pq repl" for interactive stateful session`，避免 Agent 或脚本误调无参 `pq` 卡死在交互输入流中。 |
| **D-CLI-3** | 非 TTY（管道 / Agent Shell）默认输出格式 | **显式 `--json` + 环境变量全局开关**：保留显式 `--json` / `--jsonl` / `--format <mode>` 向后兼容契约，并新增 `PQ_DEFAULT_FORMAT=json\|compact\|table\|raw` 环境变量，方便 Agent 环境零侵入启用全局结构化 JSON 而不破坏既有脚本。 |
| **D-CLI-4** | CLI Skill 生态组织形态 | **1 个总控 CLI Skill + 5 个领域 Skill CLI-First 双轨升级**：新增 `skills/paperquay-cli/SKILL.md`（总入口路由、REPL/Session、管道与排障总纲），同步将现有 5 个领域 Skill（及 13 份 `references/*.md`、`manifest.yaml`）升级为“有终端优先 `pq`、无终端/多模态直传回退 MCP”，并把 `skills/` 内全部 `pq` 命令纳入自动化解析与必填参数合约测试。 |
| **D-CLI-5** | Windows 安装与 PATH 遮蔽根治方案 | **HKCU-Only 安全边界 + 双垫片成对管理 + Doctor 诊断 + 设置页一键修复**：NSIS 保持仅操作 `HKCU\Environment\Path`；`pq doctor env --json` 与 `scripts/mcp-doctor.cjs` 全量检测 `PATH` 前置无扩展名 `pq` 遮蔽与多版本冲突；提供 `pq setup shim` 与桌面端设置页一键“加入/移出 PATH”及“修复桥接双垫片（成对维护 `pq.cmd` + POSIX `pq`）”。 |

---

## 2. 背景、现状审计与对标分析

### 2.1 现有 `pq` CLI（D7 首版）为何体验不佳

v0.14.0–v0.14.3 已基于决策 **D7（单核心、双全量入口）** 将 105 个 MCP 工具投影到 `pq` CLI，但在真实 Agent（Antigravity / Codex / Claude Code / DSH）与 Windows 终端中存在 5 层结构性短板：

1. **P0 级硬伤导致高频命令开箱即崩**（6 项）：
   - **`P0-1` `pq paper import <pdf...>` 必崩**：[buildUnifiedCatalog.cjs:112](file:///C:/dev/PaperQuay/electron/core/buildUnifiedCatalog.cjs#L112) 绑定位置参数 `filePaths`，而 [mcpTools.cjs:1135,1164](file:///C:/dev/PaperQuay/electron/mcp/mcpTools.cjs#L1135-L1164) 要求 `paths`，直接报 `INVALID_ARGUMENTS: Unknown argument(s): filePaths. paths is required`。
   - **`P0-2` 独立 CLI 下 `--async` 与 `pq job status/cancel` 死亡**：[indexJobs.cjs:61,567](file:///C:/dev/PaperQuay/electron/mcp/domains/indexJobs.cjs#L61) 仅将作业存在进程内存 `Map`；[cliAdapter.cjs:797,1293](file:///C:/dev/PaperQuay/electron/cli/cliAdapter.cjs#L797) 退出前调 `drainBackgroundWork()` 立即 `abort()` 刚入队的作业，下一次 `pq job status` 必报 `JOB_NOT_FOUND`。
   - **`P0-3` `pq mineru figure` 倾倒最高 10.7 MB 原始 Base64 到 stdout**：[mineru.cjs:428-446](file:///C:/dev/PaperQuay/electron/mcp/domains/mineru.cjs#L428-L446) 读取最高 8 MiB 图片转 Base64 并丢弃 `absolutePath`，CLI 无剥离或 `--out` 机制，直接撑爆 Agent 上下文。
   - **`P0-4` 位置参数缺失与文档自相矛盾**：[skills/paperquay-zotero-sync/SKILL.md:12](file:///C:/dev/PaperQuay/skills/paperquay-zotero-sync/SKILL.md#L12) 写的 `pq zotero notes <itemKey> --json` 实测退出码 2（[buildUnifiedCatalog.cjs:566](file:///C:/dev/PaperQuay/electron/core/buildUnifiedCatalog.cjs#L566) 无 `positionals`）；另有 11 个高频单实体/ID 命令缺位置参数。
   - **`P0-5` 数组参数逗号 `,` 硬切破坏学术文件名**：[cliAdapter.cjs:256-265](file:///C:/dev/PaperQuay/electron/cli/cliAdapter.cjs#L256-L265) 对所有 `array` 参数做 `split(',')`，导致 `Smith, 2024.pdf` 被截成两条坏路径。
   - **`P0-6` Windows `PATH` 遮蔽与无扩展名 POSIX 垫片冲突（一线实测）**：当 `PATH` 中 `~/.local/bin` 等目录排在 `Programs\PaperQuay` 之前且仅有无扩展名 `pq` 垫片时，PowerShell / pwsh 7 解析 `pq` 会遮蔽 `Programs\PaperQuay\pq.cmd`；且 `installer.nsh` 将 `$INSTDIR` 追到 `HKCU\Path` 末尾、`package.json` 缺 `pq` bin、设置页卡片只读、`scripts/mcp-doctor.cjs` 对 `pq` 完全失明。
2. **P1 级流式空转、护栏旁路与定义漂移**（6 项）：
   - **`P1-1` 流式进度与取消大面积空转**：12 个 `supportsJsonl: true` 处理器中 **10 个**忽略 `ctx.onProgress`、**7 个**忽略 `ctx.signal`。
   - **`P1-2` `index run --jsonl` 事件类型被揉扁**：[cliAdapter.cjs:1244-1250](file:///C:/dev/PaperQuay/electron/cli/cliAdapter.cjs#L1244-L1250) 将 `indexPipeline` 发出的 `started`/`error`/`result` 全部二次包装为 `type: "progress"`。
   - **`P1-3` `ragIndexWrite` 旁路 `guardWriteOperation`**：[buildUnifiedCatalog.cjs:971,1106](file:///C:/dev/PaperQuay/electron/core/buildUnifiedCatalog.cjs#L971) 直接调 `explicitOp.handler`，跳过 `descriptor.handler`，丢失 `guard.warning` 与 `service.recordMutation`。
   - **`P1-4` 14/15 份领域 `*_OPERATION_DEFINITIONS`（35 ops）孤儿化并发生 `operationId` 漂移**：仅 `ragIndexWrite.cjs` 被加载，其余 14 份未接入且 `operationId` 与 `CANONICAL_TOOL_MAPPINGS` 不一致（如 `mineru.trigger_parse` vs `mineru.parse`、`settings.update` vs `settings.set`、`jobs.get_status` vs `job.status`）。
   - **`P1-5` `backup export` 口令读取与写护栏时序倒置**：[cliAdapter.cjs:1179-1215](file:///C:/dev/PaperQuay/electron/cli/cliAdapter.cjs#L1179-L1215) 在 `assertWritable` 与目标路径校验前就读 stdin/TTY 密码；同时 `createToolHandlers`/`handleToolCall` 丢弃 `ctx`。
   - **`P1-6` `manage_*` 快捷路由不完整**：`graph manage-relation` / `graph manage-author-alias` 不生效；`pq category create --help` 仍打印 `pq category manage` 且把 `--action` 标为必填；`list-commands` 与组 `--help` 对快捷动作隐身。
3. **P2 级 Agent 体验（AX）、冷启动与生态缺口**（6 项）：
   - **`P2-1` 零机器可读 Schema 自检 + 46/105 命令（61 处）`--help` 泄漏 MCP 蛇形名**（如 `preview_attachment_change`、`get_paper_outline`、`list_categories`）。
   - **`P2-2` 输出形态单一耗 Token**：[formatters.cjs:156-166](file:///C:/dev/PaperQuay/electron/cli/formatters.cjs#L156-L166) 默认人类输出即 `JSON.stringify(data, null, 2)`，无表格/紧凑视图、无 `--fields`/`--ids-only`/`--quiet`/`--raw`、无大载荷体积警告。
   - **`P2-3` 错误恢复能力倒退**：未复用 [mcpTools.cjs:2425-2486](file:///C:/dev/PaperQuay/electron/mcp/mcpTools.cjs#L2425-L2486) 的 35 条 `errorRecoveryHint` + `retryable` 和 [mcpTools.cjs:2114-2146](file:///C:/dev/PaperQuay/electron/mcp/mcpTools.cjs#L2114-L2146) 的 Levenshtein 拼写纠错，且人类错误双前缀 `CODE: CODE:`。
   - **`P2-4` Windows 复杂参数与多步流程痛点**：23 个标志需要嵌套 JSON 对象/数组却不支持 `--input-json -`（stdin）或 `@file`；`--language null` 被解析成字面量 `"null"`；附件 `preview -> commit` 需手抄 `previewVersion`/`expectedUpdatedAt`/`requestId` 和全部 6+ 业务参数且动作名不对称（`attach-translated` vs `attach-translation`）。
   - **`P2-5` 冷启动 ~300ms / 346 模块**：每次调用（包括 `--version` / `--help`）都在顶层 eager require `mcpTools.cjs`（281.6ms），其中 **171.1ms（57%）** 耗在 `mineruWrite -> pdfSplitter -> pdf-lib`。
   - **`P2-6` Skills 87% MCP 化且 CLI 端到端测试为 0**：19 个 `skills/` 文件中 MCP 引用 **337 次** vs 实际 `pq` 命令 **51 次**（10 个文件为 0），多条示例不可运行；[paperquayCli.test.ts](file:///C:/dev/PaperQuay/tests/paperquayCli.test.ts) 对 105 个真实命令的子进程 E2E 覆盖率为 **0/105**，打包 `packaging/mcp/cli.cjs` 从未被实测执行。

### 2.2 对标 `HKUDS/CLI-Anything` 的借鉴与取舍矩阵

| 维度 | `HKUDS/CLI-Anything` 标杆机制 | PaperQuay 定稿融合方式 |
|---|---|---|
| **单核心直连真实引擎** | `HARNESS.md` 铁律：直连真实后端，绝不模拟业务逻辑 | 坚守 D7 Node/SQLite 单核心（零 Python 依赖），收口全部 15 份领域定义与统一写护栏 |
| **双模交互（One-Shot + REPL）** | 单次子命令 + `ReplSkin` 交互式 REPL | 保留单次子命令默认安全行为（D-CLI-2），新增 **`pq repl`** 热进程交互/管道批处理壳 |
| **有状态会话** | 借鉴 **Zotero 桌面库 `session.json` 指针模型**（而非 GIMP 文件深拷贝 `MAX_UNDO`） | 持久化轻量 `.cli-session.json`（`activePaper`/`activeNote`/`activeCategory`/`activeMatrix`/`lastPreview`/`history`）+ `@paper`/`@note`/`@cat` 别名展开；变更审计继续走 SQLite 事务与历史表 |
| **跨平台会话文件锁** | 摒弃其 Windows 上静默无锁的 `fcntl.flock` | 严格采用**同目录临时文件 + 原子 `rename`** 写会话状态，数据库写入坚守 ADR-0006 跨进程 SQLite 租约 |
| **自描述与发现栈** | 4 层发现（PATH → `--help` → `SKILL.md` → REPL Banner 指路），摒弃脆弱 AST 抓取 | 由 `OperationCatalog` 直接驱动 `pq describe --json`、零 MCP 泄漏 `--help`、`skills/paperquay-cli/SKILL.md` 与 `skillsContract` 自动命令解析测试 |
| **4 层真后端测试与 `TEST.md`** | Unit → Intermediate → Real Backend E2E（禁止 mock/静默 skip）→ Installed Subprocess（不设仓库 `cwd`）+ `TEST.md` | 落地 4 层测试套件（含 `packaging/mcp/cli.cjs` 跨目录真子进程 E2E）+ `docs/verification/cli-test-matrix.md` |

---

## 3. 目标系统架构

```mermaid
flowchart TB
    subgraph Clients["调用方"]
        A1["Coding Agents\n(Antigravity / Codex / Claude Code / DSH)"]
        A2["终端用户 & Shell 管道\n(PowerShell / pwsh / cmd / bash)"]
        A3["纯 MCP 客户端\n(Claude Desktop / 无终端)"]
    end

    subgraph Dist["零遮蔽分发与自检层 (D-CLI-5)"]
        E1["成对 Shim / Wrapper\nWin: pq.cmd + POSIX pq\nmacOS/Linux: pq (含 MacOS/PaperQuay)"]
        E2["pq doctor env / pq setup shim\n+ 桌面端设置页一键 PATH/垫片修复"]
    end

    subgraph Frontends["薄壳前端层 (D-CLI-2/3)"]
        F1["One-Shot CLI\n(--format / --fields / --ids-only\n--input-json - / --jsonl)"]
        F2["Stateful REPL & Session\n(pq repl 热 Service + .cli-session.json\n@paper @note @cat + --from-preview)"]
        F3["Static Introspection (<50ms)\n(pq --help / list-commands / describe --json\n零 MCP 泄漏 + Levenshtein 纠错)"]
        F4["MCP Server\n(full 105 / core 21 + 图片块 + Resources/Prompts)"]
    end

    subgraph Core["单核心懒加载层 (D7 + D-CLI-1)"]
        C1["Static Catalog Registry\n(元数据 / Schema / Positionals / ErrorHints\n不预加载 pdf-lib 或 Service)"]
        C2["Unified Execution Pipeline\n(校验 -> ADR-0006 写护栏 -> 进度/信号透传 -> 脱敏)"]
        C3["Persistent SQLite Job Store\n+ Detached CLI Async Worker\n(pq job status / cancel / logs 跨进程可用)"]
        C4["PaperQuayKnowledgeService + 15 Domain Loaders\n(按需 require pdf-lib / sqlite-vec / noteStore)"]
    end

    subgraph Eco["CLI-First 生态与 4 层验收 (D-CLI-4)"]
        S1["skills/paperquay-cli/SKILL.md\n+ 5 领域 Skill CLI-First 双轨\n+ manifest.yaml cli 字段"]
        T1["4-Layer Test Suite\n+ docs/verification/cli-test-matrix.md"]
    end

    A1 --> E1
    A2 --> E1
    A3 --> F4
    E1 --> F1
    E1 --> F2
    E1 --> F3
    E2 -.检测/修复遮蔽.-> E1
    F1 --> C1
    F2 --> C1
    F3 --> C1
    F4 --> C1
    C1 --> C2
    C2 --> C3
    C2 --> C4
    S1 -.引导优先调用.-> F1
    S1 -.连续工作流.-> F2
    T1 -.门禁校验.-> Frontends
    T1 -.门禁校验.-> Core
    T1 -.命令真解析校验.-> S1
```

---

## 4. 详细技术规格与契约（Implementation-Ready Specs）

### 4.1 单核心收口、位置参数与媒体输出规格（Batch 0）

1. **位置参数补齐与修正清单**（全部以 `inputSchema.properties` 为唯一校验基准，并由单测锁死 100% 匹配）：

| CLI 命令 | MCP 工具 | 修正/新增 `positionals` | 备注 |
|---|---|---|---|
| `paper import` | `import_pdfs` | `[{ name: 'paths', required: false, variadic: true }]` | 修复 `filePaths` -> `paths` P0 崩溃 |
| `zotero notes` | `zotero_list_related_notes` | `[{ name: 'itemKey', required: true }]` | 修复 Skill 示例必崩 |
| `mineru figure` | `read_paper_figure` | `[{ name: 'paperId', required: true }, { name: 'blockId', required: false }]` | 支持 `pq mineru figure <paperId> [blockId]` |
| `annotation list` | `list_annotations` | `[{ name: 'paperId', required: false }]` | 与 `paper get` 风格统一 |
| `bookmark list` | `list_pdf_bookmarks` | `[{ name: 'paperId', required: true }]` | 必填 ID 位置化 |
| `attachment history` | `list_attachment_history` | `[{ name: 'paperId', required: true }]` | 必填 ID 位置化 |
| `attachment candidates` | `find_pdf_candidates` | `[{ name: 'paperId', required: true }]` | 必填 ID 位置化 |
| `overview generate` | `generate_document_overview` | `[{ name: 'paperId', required: false }]` | 单篇直传，多篇走 `--paper-ids` |
| `paper export-citations` | `export_citations` | `[{ name: 'paperIds', required: false, variadic: true }]` | 批量位置参数 |
| `paper preview-delete` | `preview_delete_papers` | `[{ name: 'paperIds', required: false, variadic: true }]` | 批量位置参数 |
| `paper delete` | `delete_papers` | `[{ name: 'paperIds', required: false, variadic: true }]` | 批量位置参数 |
| `note create-folder` | `create_note_folder` | `[{ name: 'name', required: true }]` | 直观建夹 |
| `note delete-folder` | `delete_note_folder` | `[{ name: 'folderId', required: true }]` | 直观删夹 |

2. **数组与可空类型解析规则（[cliAdapter.cjs](file:///C:/dev/PaperQuay/electron/cli/cliAdapter.cjs)）**：
   - 文件路径语义字段（`paths`、`filePaths`、`sourcePaths`）及包含路径分隔符/引号的字符串数组：**严禁按 `,` 切分**，支持重复标志（`--paths a.pdf --paths "Smith, 2024.pdf"`）、位置变长参数与 JSON 数组（`--paths '[...]'` / `@file` / `-`）。
   - 非路径枚举/纯 ID 数组保留逗号兼容，但同时支持重复标志与 JSON 数组。
   - 对 `type: ['string', 'null']`（及 `['number', 'null']` 等）属性：显式传 `--<flag> null` 或 `--clear-<flag>` 时正确转换为 JavaScript `null`（不再保留字符串 `"null"`）。
3. **`pq mineru figure` CLI 媒体输出契约**：
   - 在 `readPaperFigure`（[mineru.cjs](file:///C:/dev/PaperQuay/electron/mcp/domains/mineru.cjs)）中返回经过 `pathPolicy` 校验的本地受管资产路径 `assetPath`（仍不暴露任何敏感配置目录或外部越界路径）；
   - **MCP 通道**：保持现有行为不变（剥离 `base64` 为独立 MCP `image` content block）；
   - **CLI 通道**：
     - 默认剥离 `base64`（stdout 体积从 ~10.7 MB 降至 <2 KB），返回 `{ paperId, blockId, pageIndex, pageNumber, type, kind, caption, locatorState, imageAvailable, mimeType, imageBytes, assetPath, base64Omitted: true }`；
     - 支持 CLI 专属标志 `--out <filePath>`：将图片字节安全复制到目标路径（自动建父目录、禁止写空路径）并在返回结果附带 `exportedPath`；
     - 仅在用户显式传 `--include-base64` 时才在 JSON 中包含 `base64`。
4. **15 份领域 `*_OPERATION_DEFINITIONS` 与写护栏统一收口**：
   - 清理全部 14 份孤儿领域定义中的 `operationId` 漂移，使全部 15 份领域模块与 `CANONICAL_TOOL_MAPPINGS` 100% 对齐，并通过 `buildUnifiedCatalog.cjs` 统一注册与单测断言；
   - 取消 `ragIndexWrite` 绕过 `descriptor.handler` 的特例分支：所有写操作（含 `index run`、`index clear`）统一经过 `guardWriteOperation`（透传 `guard.warning`、`recordMutation`、`ctx.signal`、`ctx.onProgress`、`ctx.passwordProvider`）；
   - 修复 `backup export` 时序：在消费 `--password-stdin` 或交互读取隐藏口令之前，先执行参数校验、目标目录检查与 `assertWritable` 预检；并修补 `createToolHandlers` / `handleToolCall` 透传 `ctx`。

---

### 4.2 冷启动懒加载、真实流式进度与持久化 `--async` 规格（Batch 1）

1. **懒加载冷启动瘦身（目标：`pq --version` / `--help` / `describe` `< 80ms`，不加载 `pdf-lib`）**：
   - 新增静态元数据模块 `electron/core/staticCatalog.cjs`（或在 `operationCatalog` 拆出轻量化元数据导出），使 `bin/paperquay-cli.cjs` 在解析 `--version` / `--help` / `list-commands` / `describe` 时**完全不 `require` `knowledgeMcpService.cjs`、`mineruWrite.cjs`、`pdfSplitter.cjs`、`pdf-lib` 或 `sqlite-vec`**。
   - 对 `mineruWrite.cjs` / `mineruCommands.cjs` 内部对 `pdfSplitter.cjs`（进而 `pdf-lib`）的引用改为函数内按需 `require()`，确保普通检索/笔记命令也不承担 171ms 的 `pdf-lib` 装载成本。
   - 所有 lazy require 均保持静态字面量路径，确保 `esbuild` 打包 `packaging/mcp/cli.cjs` 正常且继续严守 `assertNoPdfJsInlined`。
2. **12/12 `supportsJsonl` 真实进度与取消链路**：
   - 在 [cliAdapter.cjs:1244](file:///C:/dev/PaperQuay/electron/cli/cliAdapter.cjs#L1244) 修复 `onProgress` 转发逻辑：
     - 保留真实进度载荷为 `type: "progress"`；
     - 子任务内部若发来 `started`/`result` 摘要，映射为 `progress`（带 `stage` 字段）而不与外层顶层 `started`/`result` 重复；
     - 单篇失败发为 `progress` 事件内 `{ itemStatus: 'failed', paperId, error: sanitizeCliError(err) }`，保留错误码且不污染外层终态事件。
   - 逐一接通剩余 10 个 `supportsJsonl: true` 领域处理器（`mineruWrite`、`overviewWrite`、`notesGovernance`、`papersWrite`、`papersBatchWrite`、`zotero`、`pdfNaming`、`storageGovernance`、`libraryGovernance` 的 `merge`/`extract-refs`）：每个循环迭代前检查 `ctx?.signal?.aborted` 并按项调用 `ctx?.onProgress?.({ completed, total, currentId, stage, status })`。
3. **D-CLI-1 持久化 SQLite 作业表 + Detached CLI Worker 协议**：
   - **存储表**（复用/扩展跨进程 SQLite 状态库，遵循 ADR-0001 `UPSERT` 禁 `INSERT OR REPLACE`）：
     - `cli_async_jobs(job_id PRIMARY KEY, kind, operation_id, pid, status, phase, created_at, updated_at, heartbeat_at, total, completed, succeeded, skipped, failed, cancelled, cancel_requested, log_path, result_json, error_json)`。
   - **启动流程**（`pq index run ... --async` / `pq mineru parse ... --async` / `pq overview generate ... --async`）：
     1. 父进程先完成参数校验、`assertWritable` 与前置检查；
     2. 生成 `jobId`，在 SQLite 写入初始 `queued` 记录（`UPSERT`），日志文件落到 `<dataDir>/logs/cli-jobs/<jobId>.jsonl`（严格脱敏、无明文密钥）；
     3. 通过 `child_process.spawn(process.execPath, [entry, '__internal-job-worker', '--job-id', jobId, ...], { detached: true, stdio: 'ignore', env: ... })` 拉起独立后台 Worker 并 `child.unref()`（Windows 下加 `windowsHide: true`）；
     4. Worker 启动后写入自身 `pid`、每 5s 刷 `heartbeat_at`、申请跨进程租约、轮询 `cancel_requested` 标志触发 `AbortController`，完成后更新终态并释放租约；
     5. 父进程**仅输出 `{ async: true, jobId, pid, phase: 'queued', logPath }` 后直接退出**，不调用 `drainBackgroundWork()` 杀掉已分离作业。
   - **查询与取消流程**：
     - `pq job status [jobId] [--json]`：合并读取进程内作业与 SQLite 持久化作业；对 `running` 作业探测 `pid` 存活（`process.kill(pid, 0)`）与心跳超时（>30s 判为 `orphaned/failed` 并提示可重试）；
     - `pq job cancel <jobId>`：原子置位 SQLite `cancel_requested = 1`；若属于外部 `pid` 且存活，先等 Worker 自检优雅中止（最多 3s），必要时温和发 `SIGTERM`；
     - 新增只读子命令 `pq job logs <jobId> [--tail 50]` 读取脱敏 JSONL 进度日志尾部。

---

### 4.3 自描述、格式化、输入管道与错误自愈规格（Batch 2）

1. **新增 `pq describe <group> <action> [--json]`（别名 `pq schema`）**：
   - 100% 静态（零服务启动、零配置/密钥读取），返回：
     ```json
     {
       "ok": true,
       "command": "describe",
       "data": {
         "command": "paper search",
         "operationId": "paper.search",
         "aliases": [],
         "domain": "papers",
         "readOnly": true,
         "writeClass": "read",
         "supportsJsonl": false,
         "positionals": [{ "name": "query", "required": false, "description": "..." }],
         "flags": [{ "name": "limit", "alias": "l", "paramName": "limit", "type": "number", "default": 10, "description": "..." }],
         "inputSchema": { "type": "object", "properties": {} },
         "prerequisites": [],
         "examples": [
           "pq paper search \"rotor aeroacoustics\" --fields id,title,year --json"
         ]
       }
     }
     ```
   - `pq list-commands --json` 新增可选参数 `--with-schema`、`--search <keyword>`，并显式列出 `manage_*` 展开的快捷子动作。
2. **全量清洗 `--help` 中的 MCP 工具名泄漏**：
   - 构建静态映射表（MCP `tool_name` -> `pq <group> <action>`），在 CLI 描述生成层自动重写全部 46 命令 / 61 处 MCP 蛇形名（如 `preview_attachment_change` -> `pq attachment preview`、`get_paper_outline` -> `pq paper outline`、`list_categories` -> `pq category list`），并增加单测断言 **0 处未转换 MCP 工具名泄漏**。
   - 修复 `manage_*` 快捷路由与帮助：
     - 将 `graph manage-relation` / `graph manage-author-alias` 的子动作（`relation-create`/`relation-delete` 等或显式 `aliases`）纳入统一路由；
     - `pq category create --help` 正确展示 `Usage: pq category create [options]`、隐藏已预设的 `--action` 并标注该动作相关字段。
3. **输出格式化体系（D-CLI-3）**：
   - 支持 `--format <auto|table|compact|json|jsonl|raw>`，优先级：`--jsonl` / `--json` / `--format` > `PQ_DEFAULT_FORMAT` > 默认 `auto`（TTY 下高频命令渲染对齐 `table`/键值摘要，其余紧凑展示）。
   - 支持 Token 瘦身参数：
     - `--fields <f1,f2,...>`：对单对象或结果集合（`papers`、`items`、`notes`、`results`、`chunks`、`commands`、`entries`）做白名单投影；
     - `--ids-only` / `-q, --quiet`：仅输出换行 ID 列表（适用于 `paper search`、`note search`、`category list`、`index status`、`qa list` 等）；
     - `--raw`：解包 `{ ok, command, data }` 直接输出 `data` JSON；
     - `--max-output-bytes <n>`（默认软提示阈值 128 KB）：超阈值在 `meta.warnings`（JSON）或 stderr 给出裁剪建议（如 `--fields`、`--no-content-json`、`--limit`）。
4. **复杂参数输入管道**：
   - `--input-json -` 从 stdin 读取完整 UTF-8 JSON 对象（去 BOM）；
   - 字符串/JSON 类型标志支持 `@file` 与 `-`（当同一命令只消费一次 stdin 时），例如 `pq note create --title "精读笔记" --content @card.md --anchors @anchors.json --json`；
   - 支持 `--stdin-ids`：从 stdin 按行读取 ID 列表注入 `paperIds` / `noteIds`（支持管道 `pq paper search --rag-index-status none --ids-only | pq index run --stdin-ids --jsonl`）；
   - 高频短参数（无冲突安全集）：`-q`（`--quiet` / `--query` 按上下文不冲突分配：统一 `-Q/--quiet`、`-l/--limit`、`-o/--out`、`-f/--fields`）。
5. **共享错误自愈与拼写纠错**：
   - 抽取 `electron/core/errorHints.cjs`，统一维护全部 35+ 错误码的 `retryable` 与双端模板（`mcpHint` / `cliHint` / `suggestedCommandTemplate`）；
   - CLI 错误 JSON 信封升级为：
     `{ ok: false, operationId?, command?, error: { code, message, exitCode, retryable, hint?, suggestedCommand?, suggestions?, details? } }`；
   - 复用 Levenshtein 距离算法，为未知组名、未知子命令、未知 flag 返回 top-3 `suggestions` 与 `Did you mean ...?`；
   - 清理 `formatHumanError` 中 `CODE: CODE:` 双前缀。

---

### 4.4 有状态 `pq session`、热进程 `pq repl` 与 Preview 续接规格（Batch 3）

1. **会话状态持久化（`electron/cli/sessionStore.cjs`）**：
   - 默认路径：`<dataDir>/.cli-sessions/<sessionName>.json`（`sessionName` 默认 `default`，支持全局标志 `--session <name>` 或 `PQ_SESSION=<name>` 实现多 Agent 并行隔离，互不串上下文）；
   - 写入机制：同目录临时文件 + `fs.renameSync` 原子替换（Windows/POSIX 通用，绝不用 `fcntl`）；
   - Schema（严格零密钥）：
     ```json
     {
       "version": 1,
       "sessionName": "default",
       "updatedAt": "2027-01-01T06:00:00.000Z",
       "activePaperId": "paper_xxx",
       "activePaperTitle": "...",
       "activeNoteId": "note_yyy",
       "activeNoteTitle": "...",
       "activeCategoryId": "cat_zzz",
       "activeMatrixId": null,
       "lastPreview": {
         "id": "prv_01",
         "kind": "attachment|delete|normalize",
         "command": "attachment preview",
         "paperId": "paper_xxx",
         "action": "attach-translation",
         "previewVersion": "...",
         "planHash": "...",
         "expectedUpdatedAt": 1735689600000,
         "params": {},
         "createdAt": 1735689600000,
         "expiresAt": 1735690200000
       },
       "history": []
     }
     ```
   - 命令集：
     - `pq session status [--json]`
     - `pq session use paper <paperId>` / `use note <noteId>` / `use category <categoryId>` / `use matrix <matrixId>`
     - `pq session clear [paper|note|category|matrix|preview|all]`
     - `pq session history [--limit 20] [--json]`
   - **全局上下文别名展开**：任何位置参数或标志值等于 `@paper` / `@note` / `@cat` / `@matrix` 时自动从当前 session 展开为对应 ID；若未绑定则报错 `SESSION_CONTEXT_EMPTY`（退出码 2）并给出 `hint: Run "pq session use paper <paperId>" first.`。
2. **热进程交互式与批处理 REPL（`electron/cli/repl.cjs` -> `pq repl`）**：
   - 仅初始化一次 `PaperQuayKnowledgeService` 并复用于整个会话周期，消除每步冷启动；
   - **TTY 模式**（借鉴 `ReplSkin`）：
     - 启动 Banner 打印版本号、数据目录、当前会话名、活跃 `@paper` 以及**本地 `skills/paperquay-cli/SKILL.md` 路径**；
     - 严格遵循 `NO_COLOR` / `PQ_NO_COLOR` / `!isTTY` / Windows 非 UTF-8 控制台降级为纯 ASCII；
     - 支持内置命令：`help [group] [action]`、`use <type> <id>`、`status`、`history`、`format <mode>`、`clear`、`exit`/`quit`；
     - 单条命令报错仅打印错误并继续下一行，绝不崩会话；`Ctrl+C` 仅取消当前在途命令而非强杀整个 REPL（连续两次或在空闲态退出并优雅 `service.close()`）。
   - **非 TTY 管道批处理模式**（`Get-Content batch.txt | pq repl --json`）：
     - 按行解析执行，每行输出一条 NDJSON 结果事件（含 `line`、`command`、`ok`、`exitCode`、`data`/`error`），出错默认继续（支持 `--fail-fast` 遇错即停），结束时统一清理服务连接。
3. **Preview -> Commit 令牌无缝续接**：
   - 运行 `pq attachment preview` / `pq paper preview-delete` / `pq attachment preview-normalize` 成功时，自动在当前 session 记录 `lastPreview`（有效期 10 分钟，不覆盖或绕过后端任何校验）；
   - 提交命令支持 **`--from-preview last`**（或 `--from-preview <previewId>`）：自动填入 `previewVersion` / `planHash` / `expectedUpdatedAt` / 原始参数并生成 UUID `requestId`；仍支持命令行显式传参覆盖且不降低 ADR-0006 乐观锁要求；
   - `pq attachment preview --action` 兼容 CLI 子命令命名别名（如 `attach-translated` 自动规范化为 `attach-translation`、`replace-translated` -> `replace-translation`、`update-translated` -> `update-translation`）。

---

### 4.5 Windows PATH 防遮蔽、Doctor、设置页与打包收口规格（Batch 4）

1. **PATH 遮蔽专项诊断（`electron/shared/mcpClientDiagnostics.cjs` + `scripts/mcp-doctor.cjs` + `pq doctor env`）**：
   - 统一导出 `inspectCliEnvironment()`：
     1. 枚举 `PATH` 中全部目录，扫描匹配 `pq`、`pq.cmd`、`pq.bat`、`pq.ps1`、`pq.exe` 的全部候选文件并按优先级排序；
     2. 明确检测并标记以下异常状态：
        - `SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM`：前置目录（如 `~/.local/bin`）存在无扩展名 `pq` 文件且缺少同目录 `pq.cmd`，导致 PowerShell / pwsh 7 解析遮蔽后置 `Programs\PaperQuay\pq.cmd`；
        - `SHADOWED_BY_OTHER_PQ`：前置目录存在其他工具或旧版本 `pq.cmd`/`pq.exe`；
        - `NOT_ON_PATH`：所有 `PATH` 目录均未找到 `pq`；
        - `BUNDLE_STALE`：`packaging/mcp/cli.cjs` 与源码清单 hash 不一致（补齐 `auditMcpBundle` 对 `sourceCliEntry` 的校验）；
        - `VERSION_DRIFT`：命中的 `pq --version` 与当前桌面版不一致。
   - `pq doctor`（顶层快捷命令）默认聚合执行 `doctor runtime` + `doctor env`，输出一份完整脱敏诊断 JSON 或可读体检表；
   - `scripts/mcp-doctor.cjs`（及 `--ci`）正式纳入 `cli.cjs`、`pq.cmd`/`pq` 包装器与 `inspectCliEnvironment()` 校验。
2. **成对双垫片一键修复（`pq setup shim` & 桌面端设置页）**：
   - 新增 `pq setup path [--add | --remove | --status]` 与 `pq setup shim [--dir <dir>] [--fix]`：
     - 仅操作当前用户 `HKCU\Environment\Path` 或用户指定用户级 bin 目录（如 `~/.local/bin`），绝不碰 `HKLM`；
     - 在桥接目录**成对写入** `pq.cmd`（调用安装版 `Programs\PaperQuay\pq.cmd`）与 POSIX `pq`（LF 行尾，调用安装版 `pq` / `cli.cjs`），同时兼容 PowerShell 5.1 / pwsh 7 / cmd.exe / Git Bash；
     - 写入前检查原文件是否属于 PaperQuay（识别 `# paperquay-managed-shim` / `:: paperquay-managed-shim` 标记），非 PaperQuay 第三方二进制绝不盲目覆盖，改为报错提示。
   - 升级桌面端 [McpSettingsSection.tsx](file:///C:/dev/PaperQuay/src/app/settings/McpSettingsSection.tsx) 与 [mcpClientConfig.cjs](file:///C:/dev/PaperQuay/electron/backend/mcpClientConfig.cjs)：
     - 展示命中的 `pq` 真实路径、版本与 PATH 遮蔽告警详情；
     - 新增 **“加入 / 移出当前用户 PATH”** 与 **“一键修复桥接垫片”** 按钮（走 IPC + `WM_SETTINGCHANGE` 广播，符合 `docs/ui-design-system.md` 按钮与对比度规范）。
3. **开发者与跨平台打包补齐**：
   - [package.json](file:///C:/dev/PaperQuay/package.json)：`"bin"` 新增 `"pq": "./bin/paperquay-cli.cjs"`，`"scripts"` 新增 `"pq": "node bin/paperquay-cli.cjs"`；
   - [packaging/wrappers/pq](file:///C:/dev/PaperQuay/packaging/wrappers/pq)：补充 macOS bundle 路径 `$SCRIPT_DIR/../../MacOS/PaperQuay`；
   - [installer.nsh](file:///C:/dev/PaperQuay/installer.nsh)：PowerShell 返回非零时记录诊断提示不再静默吞错；更新安装页文案说明双垫片与设置页随时开关；
   - [electron/afterPack.cjs](file:///C:/dev/PaperQuay/electron/afterPack.cjs)：将 `resources/paperquay-mcp/cli.cjs` 及平台对应 `pq.cmd` / `pq` 升级为**强制打包门禁断言**（缺一即失败）。

---

### 4.6 CLI-First Skills 生态与 4 层真后端测试门禁规格（Batch 5）

1. **Skill 体系升级（D-CLI-4）**：
   - **新建总控 Skill `skills/paperquay-cli/SKILL.md`**：
     - YAML frontmatter 聚焦 `pq` CLI、终端文献检索、批量索引/MinerU、会话 REPL、脚本管道与 PATH/环境排障触发词；
     - 内含：入口选择决策树（终端优先 `pq` → 无终端/图片块/MCP Resources 回退 MCP）、21 命令组速查表、`pq describe --json` 发现法、`--fields`/`--ids-only`/`--input-json -` 省 Token 范式、`pq session` & `pq repl` 工作流、退出码 `0/1/2/3/4/130` 异常处理表、安全红线。
   - **升级现有 5 个领域 Skill + 13 份 `references/*.md` + `manifest.yaml`**：
     - 5 个 `SKILL.md` 的 frontmatter 显式加入 `pq` CLI 能力标识；
     - 正文与 `references/*.md` 采用“**标准 `pq` 命令示例（附 MCP 等价工具名）**”双轨表达，彻底替换全部报错的旧示例（如 `pq zotero notes <itemKey>`、`pq overview estimate/generate/export-note`、缺必填项示例）；
     - `skills/paperquay-research-workflow/manifest.yaml` 每条阶段路由补充 `cliCommands: [...]` 字段；
     - `scripts/sync-skills.cjs` 同步支持第 6 个 Skill `paperquay-cli` 及 `--init` 面向空目录的初始化同步；
     - 更新 `tests/paperquaySkills.test.ts` 的官方 Skill 目录清单为 6 个（`paperquay-cli` + 现有 5 个）。
   - **自动化文档命令合约门禁（升级 [tests/skillsContract.test.mjs](file:///C:/dev/PaperQuay/tests/skillsContract.test.mjs)）**：
     - 自动扫描 `skills/` 下全部 `.md` 文件中的 `` `pq ...` `` 与 ```bash/sh/powershell 代码块里的 `pq` 命令行；
     - 占位符（`<paperId>`、`<dir>` 等）替换为合法测试值后，直接通过 `extractGlobalOptions` + `resolveOperationRoute` + `parseOperationArgs` + 必填参数校验；
     - 任一条文档命令出现拼写错、路由不存在、未知标志、非法位置参数或漏必填项即判定测试失败！
2. **4 层测试金字塔 + `docs/verification/cli-test-matrix.md`（对标 CLI-Anything `TEST.md`）**：
   - **Layer 1 — Unit & Parser Contract（[tests/paperquayCli.test.ts](file:///C:/dev/PaperQuay/tests/paperquayCli.test.ts)）**：
     - 105 命令全覆盖唯一性、零孤儿 `*_OPERATION_DEFINITIONS`、零 `operationId` 漂移、零位置参数失配、零 `--help` MCP 名称泄漏；
     - 含逗号路径、`null` 转换、`--input-json -`、`--fields`/`--ids-only`/`--raw`、`describe --json`、`errorHints` + Levenshtein 纠错、`sessionStore` 原子写与 `@paper` 展开、`manage_*` 快捷路由与 `--help`、PATH 遮蔽检测单元测试。
   - **Layer 2 — Skill & Manifest Contract（[tests/skillsContract.test.mjs](file:///C:/dev/PaperQuay/tests/skillsContract.test.mjs) + [tests/paperquaySkills.test.ts](file:///C:/dev/PaperQuay/tests/paperquaySkills.test.ts)）**：
     - 全部 6 个 Skill 与 13 份参考文档中的每一条 `pq` 命令真解析通过；`manifest.yaml` `cliCommands` 全量存在于 `OperationCatalog`。
   - **Layer 3 — Real Backend E2E（新建 `tests/paperquayCliE2E.test.ts`，零 Mock，隔离 `--data-dir` 真实 SQLite/FTS/NoteStore/Attachments/Backup）**：
     1. 含逗号文件名真实 PDF 导入 → `paper search --fields` → `paper update` → `index run --index-mode lexical --jsonl`（校验真实 `started -> progress -> result`）→ `rag search`；
     2. `note create --content @file` → `note get` → 含锚点 `note update`（验证 ADR-0002 `NOTE_ANCHOR_MISSING`）→ `note delete` → `note trash` → `note restore`；
     3. `attachment preview` → `attachment attach-translated --from-preview last` → `attachment history`；
     4. `mineru figure` 默认 `assetPath` + 零 Base64 洪流 + `--out <file>` 写出真实图像魔数验证；
     5. 写护栏真实进程冲突验证（`.paperquay-desktop-running.json` → 退出码 `3` + `--allow-parallel` hint → 附 `--allow-parallel` 退出码 `0`）；
     6. `backup export --password-stdin --json` 产出真实加密 `.pqbackup` 并校验零密钥与完整性；
     7. `pq index run --all --index-mode lexical --async` → `pq job status <jobId>` → `pq job logs <jobId>` → `pq job cancel <jobId>` 跨进程真闭环；
     8. `pq repl` 非交互多行管道脚本（`use paper` → `@paper` 展开 → 错误行不终止会话 → 正常退出）。
   - **Layer 4 — Bundled Subprocess CLI & Cross-Cwd Smoke（新建 `tests/paperquayCliBundledSubprocess.test.ts`）**：
     - 直接运行 `packaging/mcp/cli.cjs`（Windows 同时经 `packaging/wrappers/pq.cmd` 包装执行），**强制将 `cwd` 设为仓库外独立临时目录**；
     - 实测冷启动加载模块断言（`--version` / `--help` / `describe` 不加载 `pdf-lib`）；
     - 实测真实 OS 信号中断（`SIGINT`/`SIGTERM`）与清理退场；
     - 实测 `pq doctor env --json` 在构造的前置无扩展名 `pq` + 后置 `pq.cmd` 临时 `PATH` 中精准检出遮蔽并经 `pq setup shim --fix` 修复通过。
   - **活文档 `docs/verification/cli-test-matrix.md`**：前半部分固定测试矩阵与覆盖边界，后半部分每次验收后追加真实命令与通过统计（失败不覆盖）。

---

## 5. 并行执行波次与批次编排（Wave Execution Plan）

为最大化研发并行效率且严格避免文件写冲突，将 6 个批次组织为 **4 个执行波次（Waves）**：

```mermaid
flowchart LR
    W1["Wave 1（串行基座）\nBatch 0: P0 止血与单核心收口"] --> W2A["Wave 2 并行轨 A\nBatch 1: 懒加载 + 12 流式进度\n+ SQLite/Detached --async"]
    W1 --> W2B["Wave 2 并行轨 B\nBatch 2: describe + 格式化\n+ 输入管道 + 错误自愈"]
    W1 --> W2C["Wave 2 并行轨 C\nBatch 4: PATH 遮蔽诊断\n+ 双垫片 + 设置页 + 打包"]
    W2A --> W3["Wave 3（依赖 W2A+W2B）\nBatch 3: pq session + pq repl\n+ --from-preview 续接"]
    W2B --> W3
    W3 --> W4["Wave 4（收口验收）\nBatch 5: CLI-First Skills\n+ 4 层真后端测试 + 矩阵文档"]
    W2C --> W4
```

### 各批次详细文件边界、门禁与分工

| 批次 / 波次 | 独占/主要文件范围（并行轨互不重叠） | 核心验收门禁命令 | 分工建议 |
|---|---|---|---|
| **Batch 0**（Wave 1） | `electron/core/buildUnifiedCatalog.cjs`、`electron/cli/cliAdapter.cjs`（解析与调用主干）、`electron/mcp/domains/mineru.cjs`、`electron/mcp/domains/settingsAndBackup.cjs`、`electron/mcp/mcpTools.cjs`、14 份领域 `*_OPERATION_DEFINITIONS` | `npm run typecheck`；`node --test tests/paperquayCli.test.ts tests/ipcMcpRatchet.test.ts tests/mcpSecretGuard.test.ts` | Codex 实施 + 主代理 Diff 审阅与实测 |
| **Batch 1**（Wave 2-A） | `bin/paperquay-cli.cjs`、`electron/core/staticCatalog.cjs`（新建）、`electron/mcp/domains/indexJobs.cjs`、`electron/cli/asyncWorker.cjs`（新建）、10 个 `supportsJsonl` 领域文件 | `npm run typecheck`；冷启动不加载 `pdf-lib` 实测；`--jsonl` 与跨进程 `--async` 单测全绿 | Codex（worktree 隔离）+ 主代理合入与实测 |
| **Batch 2**（Wave 2-B） | `electron/core/errorHints.cjs`（新建）、`electron/cli/formatters.cjs`、`electron/cli/describe.cjs`（新建）、`electron/cli/cliAdapter.cjs`（输出/错误/输入管道段） | `npm run typecheck`；零 MCP 名称泄漏断言；`describe --json`、`--fields`/`--input-json -`/拼写纠错全绿 | Codex（worktree 隔离）+ 主代理 AX 抽查 |
| **Batch 4**（Wave 2-C） | `package.json`、`installer.nsh`、`packaging/wrappers/pq`、`packaging/wrappers/pq.cmd`、`electron/afterPack.cjs`、`electron/shared/mcpClientDiagnostics.cjs`、`electron/mcpBundleManifest.cjs`、`scripts/mcp-doctor.cjs`、`electron/backend/mcpClientConfig.cjs`、`src/app/settings/McpSettingsSection.tsx`、`electron/cli/setupShim.cjs`（新建） | `npm run typecheck`；`npm run mcp:bundle && node scripts/mcp-doctor.cjs --ci`；`node --test tests/mcpPackaging.test.ts tests/mcpDoctorAndSync.test.ts tests/uiContrast.test.ts tests/uiDesignTokens.test.ts` | Codex（worktree 隔离）+ 主代理隔离环境验证 PATH 遮蔽与设置页 UI |
| **Batch 3**（Wave 3） | `electron/cli/sessionStore.cjs`（新建）、`electron/cli/repl.cjs`（新建）、`electron/cli/cliAdapter.cjs`（session/repl/from-preview 接入）、`electron/mcp/domains/pdfAttachments.cjs`（action 别名兼容） | `npm run typecheck`；`session`/`repl`/`@paper`/`--from-preview` 单测与工作流实跑全绿 | Codex 实施 + 主代理交互与管道验收 |
| **Batch 5**（Wave 4） | `skills/paperquay-cli/SKILL.md`（新建）、现有 5 个 `SKILL.md` + 13 份 `references/*.md` + `manifest.yaml`、`scripts/sync-skills.cjs`、`docs/MCP_AGENT_INTEGRATION.md`、`tests/skillsContract.test.mjs`、`tests/paperquaySkills.test.ts`、`tests/paperquayCliE2E.test.ts`（新建）、`tests/paperquayCliBundledSubprocess.test.ts`（新建）、`docs/verification/cli-test-matrix.md`（新建） | `git diff --check`；`npm run lint`；`npm run check`；`npm run skills:check`；`npm run mcp:bundle && node scripts/mcp-doctor.cjs --ci`；4 层测试 100% 通过 | 主代理主导 Skill 编写与 4 层验收，Codex 辅助编写 E2E/子进程测试 |

> 注：Wave 2 三条并行轨中，仅 `electron/cli/cliAdapter.cjs` 存在少量共享接线点；Wave 2 并行开发时，Batch 1 把 worker/progress 逻辑独立在 `asyncWorker.cjs`、Batch 2 把格式化/自描述独立在 `formatters.cjs` + `describe.cjs` + `errorHints.cjs`、Batch 4 把诊断修复独立在 `setupShim.cjs` + `mcpClientDiagnostics.cjs`，由主代理合入后在 `cliAdapter.cjs` 做一次干净接线，最大限度避免合并冲突。

---

## 6. 不可逾越的架构底线核对表

每一批次合入前必须核验以下红线零退化：

1. **D7 单核心双全量**：MCP 105 工具（`full`/`core`）与 `pq` CLI 共用同一 `OperationCatalog`；CLI 永不暴露 `allowWhileAppRunning`；`--help`/`describe` 100% 静态零配置/零密钥读取。
2. **零明文密钥隔离**：stdout/stderr/session/job logs/error details 严禁出现 API Key、Token、`usedToken` 或带凭证 URL；`backup export` 严禁 argv/`--input-json` 明文密码，绝不降级明文包。
3. **ADR-0001**：核心 SQLite 实体及新增持久化作业表仅允许 `INSERT ... ON CONFLICT DO UPDATE`，禁用 `INSERT OR REPLACE`。
4. **ADR-0002**：笔记/批注写操作必须经 `noteStore.cjs`，完整保留 `contentJson` 与每个 `paperquay://anchor/<id>` / `noteAnchorBlock`。
5. **ADR-0003**：`ragEnabled=false` 无损暂停语义不变，不混同 `index clear`。
6. **ADR-0004**：保留 Electron `RunAsNode=ENABLE` 与全部安全 Fuse；`pdfjs-dist` 永不静态打入 `cli.cjs`/`server.cjs`/`ragWorker.cjs`；`pq.cmd` 永不调用 `chcp` 且不泄漏 `ELECTRON_RUN_AS_NODE`。
7. **ADR-0005**：PDF 改名仅限受管存储，外部路径/软链/共享文件只读跳过。
8. **ADR-0006**：默认严格档拒写（退出码 `3`）+ 显式 `--allow-parallel` 分级并行写 + 乐观锁版本校验；`PAPERQUAY_MCP_WRITE=off` 与 `BACKUP_RESTORE_PENDING` 永不可绕过。
9. **测试与运行隔离**：所有测试与烟测强制使用 `.tmp-work/` 下隔离 `--data-dir`，严禁读写 `%APPDATA%\PaperQuay`，任务结束后清理全部临时文件。
