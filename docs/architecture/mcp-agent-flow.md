# MCP、Skills 与外部 Agent 调用流程

> 核对基线：`0.18.1`，2027-01-02。对象是 PaperQuay 随安装包发布的单核心 Operation Catalog、`paperquay-knowledge-mcp` 服务、Agent-Native `pq` CLI v2、仓库 `skills/` 下的六个作业规范（含总控 `paperquay-cli`、科研路由器与参考包），以及 Antigravity / Claude Code / Codex / Cursor / Proma / Pi 等外部 Agent 的接入方式。
>
> 主要入口：传输无关单核心 `electron/core/operations/*`（纯静态 105 项操作单一事实源）+ `electron/core/schemaValidator.cjs` + `electron/core/operationCatalog.cjs` + `electron/core/buildUnifiedCatalog.cjs` 与共享错误提示引擎 `electron/core/errorHints.cjs` 同时驱动两套薄壳入口——① **MCP stdio**：`bin/paperquay-mcp.cjs`（传输、写串行调度与优雅停机）→ `electron/mcp/mcpTools.cjs`（从 SSOT 派生 105 工具注册、`full`/`core` Profile、严格校验、5 Resources / 7 Prompts 与 JSON-RPC 分发）；② **Agent-Native `pq` CLI v2**：`bin/paperquay-cli.cjs` → `electron/cli/cliAdapter.cjs` + `formatters.cjs` + `describe.cjs` + `sessionStore.cjs` + `repl.cjs` + `asyncWorker.cjs` + `setupShim.cjs`（105 命令、21 组、零后端加载静态自描述、多格式/字段投影、有状态会话、热进程 REPL、detached 跨进程 `--async` 作业、Windows PATH 遮蔽诊断与双垫片修复）→ 按 domain 惰性加载的共享领域服务 `electron/mcp/knowledgeMcpService.cjs` + `electron/mcp/domains/*.cjs`。客户端配置、分层健康探测（`mcp_run_health_probe`）、PATH/双垫片操作与桌面端一键同步由 `electron/backend/mcpClientConfig.cjs`、`electron/shared/mcpClientDiagnostics.cjs` 与 `electron/cli/setupShim.cjs` 驱动，设置页「Agent 集成」（内部键 `'mcp'`）在 `src/app/settings/McpSettingsSection.tsx` 及 `src/app/settings/mcp/*.tsx`。

## 图 2：单核心 Operation Catalog、MCP、`pq` CLI、Skills 与外部 Agent

```mermaid
flowchart TD
  subgraph CFG["应用内配置与一键同步"]
    S1["设置 → Agent 集成 ('mcp')"] --> S2["mcp_get_client_config / mcp_run_health_probe / 巡检漂移"]
    S2 --> S3{"安装版？"}
    PKG["发布打包<br/>npm run mcp:bundle → packaging/mcp<br/>(server.cjs + cli.cjs + ragWorker.cjs + launchers)<br/>electron-builder → resources/paperquay-mcp + paperquay-skills"] --> S3
    S3 -->|是| S4["标准模式：应用可执行文件 + server.cjs (ELECTRON_RUN_AS_NODE=1)<br/>免 env 模式：paperquay-mcp.cmd / .sh<br/>AppImage 自动刷新 dataDir/mcp-runtime"]
    S3 -->|否| S5["entry = bin/paperquay-mcp.cjs / bin/paperquay-cli.cjs<br/>command = 自动探测的系统 node 绝对路径（≥ 22.13）"]
    S4 --> S6["生成配置片段 / 并行写开关 (mcpAllowParallelWrite)<br/>PATH 遮蔽诊断与 mcp_update_cli_path 双垫片修复<br/>主动点击一键同步客户端配置与 6 套 Skills（写前留 .bak）"]
    S5 --> S6
  end
  S6 --> A1["外部 Agent<br/>Antigravity / Claude Code / Codex / Cursor / Proma / Pi"]
  A1 --> SK{"按任务选择 Skill（6 套）"}
  SK --> K0["paperquay-cli（总入口）<br/>CLI-First 路由 / pq describe / session / repl / --async / doctor env"]
  SK --> K1["paperquay-knowledge-search<br/>只读证据 / 矩阵 / 书签 / 诊断 + 5 Resources"]
  SK --> K2["paperquay-library-manage<br/>文库 / 批量索引 / MinerU / 存储治理 / 设置 / 备份 + 3 参考包"]
  SK --> K3["paperquay-notes<br/>笔记 / 回收站 / 修订 / 反链 / noteStore 批注 / 书签 / QA"]
  SK --> K4["paperquay-zotero-sync<br/>Zotero 分类 / 条目 / 关联笔记 / 预检 / 同步"]
  SK --> K5["paperquay-research-workflow<br/>路由器：7 路由 + 长文档导览生成导出 + 对比矩阵"]
  K0 --> ROUTE{"终端可用？"}
  K1 --> ROUTE
  K2 --> ROUTE
  K3 --> ROUTE
  K4 --> ROUTE
  K5 --> ROUTE
  ROUTE -->|"有终端（推荐批量/零 Schema）"| CLI["Agent-Native pq CLI v2 (bin/paperquay-cli.cjs / cli.cjs)<br/>21 组 / 105 命令 · pq describe · --format/--fields/--ids-only<br/>pq session(@alias) · pq repl · detached --async(cli_async_jobs)<br/>--from-preview last · --allow-parallel · pq doctor env / setup shim"]
  ROUTE -->|"无终端 / 需图块 / Resources / Prompts"| B1["MCP stdio (bin/paperquay-mcp.cjs / server.cjs)<br/>Node ≥ 22.13 · PAPERQUAY_MCP_PROFILE=full(105)|core(21)<br/>2025-06-18 / 2025-03-26(+structuredContent) / 2024-11-05<br/>5 Resources · 7 Prompts · 读并发 / 写 writeChain 串行"]
  CLI --> CAT["单核心 Operation Catalog<br/>electron/core/buildUnifiedCatalog.cjs (105 操作)"]
  B1 --> CAT
  CAT --> R1["只读操作（52 个）<br/>独立只读 SQLite + 公开设置投影（零密钥）"]
  CAT --> W1["写入操作（53 个）<br/>共享 Service + 跨进程 SQLite 租约 & fencing_token"]
  R1 --> R2["检索 / 诊断 / 审计<br/>search_knowledge_base(+rerank) / search_notes<br/>list_rag_index_statuses / audit_storage / inspect_runtime_diagnostics"]
  W1 --> G1{"assertWritable() + 两大硬底线"}
  G1 -->|"PAPERQUAY_MCP_WRITE=off"| G2["MCP_WRITE_DISABLED"]
  G1 -->|"备份恢复 pending"| G3["BACKUP_RESTORE_PENDING"]
  G1 -->|"触及密钥/带凭证端点/明文密码"| GSEC["SECRET_FIELD_FORBIDDEN / SECURE_CREDENTIAL_REQUIRED"]
  G1 -->|"默认严格档 + 应用运行/未知"| G4["APP_RUNNING_WRITE_BLOCKED<br/>（或 allowWhileAppRunning + 版本校验）"]
  G1 -->|"自主并行档 (ALLOW_PARALLEL=1)<br/>或确认应用未运行"| G7["按 Class A / B / C 协调提交<br/>UPSERT Only (ADR-0001) · noteStore 锚点保真 (ADR-0002)<br/>lstat/realpath 路径防逃逸"]
  G7 --> G8["写 external-writes 标记<br/>library / notes / graph / rag / settings"]
  R2 --> OUT["统一结果与结构化错误信封<br/>保留 locatorState · 绝不暴露 usedToken/密钥"]
  G7 --> OUT
  OUT --> A3["Agent 基于证据回答或推进工作流"]
  G8 --> WATCH["桌面应用 fs.watch 数据目录 + 焦点对账"]
  WATCH --> REFRESH["广播 paperquay://external-write<br/>热刷新各视图 · 脏草稿保护弹窗（绝不静默 closeTab）"]
```

> **两大不可逾越底线**：
> 1. **零明文密钥与防间接外泄（`electron/shared/mcpSecretGuard.cjs`）**：所有 MCP/CLI 工具、Resources、日志与诊断仅经独立公开投影暴露无敏三布尔（`configured`/`supported`/`migrationRequired`），严禁读取/写入/回显 API Key、掩码 Token（已移除 `usedToken`）或带凭证外部端点 URL；`export_backup` 强制 `excludeSecretsForAgent: true` 并使用加密 `.pqbackup` 容器（MCP 须 `credentialRef`、CLI 须 `--password-stdin` 或隐藏输入，绝不降级明文包）。
> 2. **数据库与资产物理安全**：核心实体严格 `UPSERT`（禁 `INSERT OR REPLACE`，ADR-0001）；所有笔记与批注经 `noteStore.cjs` 保真全部 `paperquay://anchor/<id>`、`noteAnchorBlock` 与 `noteAnchorLink`（ADR-0002）；跨进程写共享 `cross_process_job_leases` + `rag_index_intents` + 单调 `fencing_token`；触盘操作执行 `lstat`/`realpath` 校验拒绝软链/junction/路径逃逸；桌面端收到外部删除/修改时对未保存脏草稿实施保留与显式冲突弹窗。
>
> Skills 是仓库（及安装包 `resources/paperquay-skills`）里的 Markdown / YAML 作业规范，不会由 MCP 服务端执行；桌面端设置页提供主动触发的「一键同步内置 Skills（写前留 `.bak`）」。

## 1. 两条调用路径

MCP 有两条互相独立的路径，容易混淆：

| 路径 | 发起方 | 做什么 |
| :--- | :--- | :--- |
| 应用内“生成配置” | PaperQuay 设置页 | 调用 `mcp_get_client_config`，读取安装路径、数据目录、Node 版本，生成 Proma / Claude / Codex 三种配置片段，供用户复制。应用**不会**替外部 Agent 启动服务，也不会写客户端配置文件。 |
| 外部 Agent 调用 | Antigravity / Claude Code / Codex / Cursor / Proma / Pi | Agent 按自己的配置启动 `server.cjs` / `paperquay-mcp.cjs` 子进程，通过 stdin/stdout 收发 JSON-RPC。 |

### 1.1 安装版 vs 开发版

| | 安装版（标准 / 免 `env` 兼容） | 开发版 |
| :--- | :--- | :--- |
| 服务入口 | `resources/paperquay-mcp/server.cjs`（免 `env`：`paperquay-mcp.cmd` / `paperquay-mcp.sh`） | `bin/paperquay-mcp.cjs` |
| 启动命令 | 标准：应用可执行文件（如 `PaperQuay.exe`）；免 `env`：Windows 为 `cmd.exe`，macOS/Linux 为 `paperquay-mcp.sh` | 自动探测的系统 Node 绝对路径（未检测到时回退 `node`） |
| 参数 | 标准：`[entry, '--data-dir', <数据目录>]`；Windows 免 `env`：`['/d', '/c', '<cmd>', '--data-dir', <数据目录>]` | `[<仓库>/bin/paperquay-mcp.cjs, '--data-dir', <数据目录>]` |
| 环境变量 | 标准：`ELECTRON_RUN_AS_NODE=1`；免 `env`：无（由包装脚本设置） | 无 |
| Node 要求 | 用应用内嵌 Electron 作为 Node，不需要另装（也可直连系统 Node ≥ 22.13） | 系统 Node ≥ 22.13（`package.json` engines 要求 ≥ 22.18） |

AppImage 特例：`mcp_get_client_config` 会把 `resources/paperquay-mcp` 复制到 `<数据目录>/mcp-runtime`，让配置指向稳定路径（AppImage 保持 `APPIMAGE` 与 `ELECTRON_RUN_AS_NODE=1`）；如果准备失败，会回退到挂载目录并在设置页显示 `stable` / `appdir` / `mount` 状态提示。

### 1.2 生成的片段

| 客户端 | 格式 |
| :--- | :--- |
| Proma | `{"servers":{"paperquay":{"type":"stdio","command":...,"args":[...],"env":{...},"enabled":true}}}` |
| Claude / Cursor / Antigravity (`mcpServers`) | `{"mcpServers":{"paperquay":{"command":...,"args":[...],"env":{...}}}}`（亦适用于 Claude Desktop / Pi） |
| Codex (TOML) | `[mcp_servers.paperquay]` TOML，`command`、`args`、`env = { ... }` |

设置页同时显示：安装版 / 开发版、入口路径、入口是否存在、内嵌 Node 版本、系统 Node 版本、启动模式切换（`SettingsOptionGroup`：标准模式 / 免环境变量兼容模式）、`--data-dir` 说明、客户端下拉框、复制按钮和只读文本框。

## 2. 启动与协议

| 步骤 | 实际行为 | 代码位置 |
| :--- | :--- | :--- |
| Node 检查 | 低于 22.13 直接退出，并提示用应用内嵌 Electron 或升级 Node（依赖 `node:sqlite`）。 | `bin/paperquay-mcp.cjs` (`assertSupportedNodeVersion`) |
| 进程标题 | 改为 `paperquay-mcp`，避免 `pgrep -x PaperQuay` 把 MCP 自身误判为桌面应用。 | `bin/paperquay-mcp.cjs` (`main`) |
| 参数 | 解析 `--data-dir <path>` 和 `--data-dir=<path>`。 | `bin/paperquay-mcp.cjs` (`parseArgs`) |
| 数据目录 | 优先级：`--data-dir` → `PAPERQUAY_DATA_DIR` → 平台候选目录中第一个含 `paperquay-library.sqlite` 或 `paperquay-rag.sqlite` 的目录。 | `electron/mcp/domains/shared.cjs` (`resolveDefaultDataDir` / `resolveAppPaths`) |
| 传输与 Batch | `readline` 逐行读 stdin；每行一个 JSON-RPC 2.0 对象或批量数组（空 batch、非字符串/数字 `id`、空 `method` 均返回 `-32600`）；stdout 每行一个响应；stderr 打日志；无 `Content-Length` 帧。 | `bin/paperquay-mcp.cjs`；`electron/mcp/mcpTools.cjs` (`handleMessage` / `handleSingleMessage`) |
| 并发与优雅停机 | `createMessageDispatcher` 追踪所有在途请求：只读请求并发执行，写入请求（`readOnlyHint === false`）进入进程级 `writeChain` 串行执行避免互相踩踏。stdin 关闭（30s 超时）或 `SIGINT`/`SIGTERM`（5s 超时，二次信号强退）时先排空在途请求与后台笔记向量队列（`service.drainBackgroundWork`，5s），关闭 `libraryStore` 并 flush stdout 后退出。 | `bin/paperquay-mcp.cjs` (`createMessageDispatcher` / `shutdown`)；`electron/mcp/knowledgeMcpService.cjs` (`drainBackgroundWork` / `close`) |
| 协议方法 | 实现 `initialize`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/templates/list`、`resources/read`、`prompts/list`、`prompts/get`；通知处理 `notifications/initialized`。 | `electron/mcp/mcpTools.cjs` (`handleSingleMessage`) |
| `initialize` | 支持 `2025-06-18`、`2025-03-26`、`2024-11-05` 协商（其余回退 `2024-11-05`）；返回 `capabilities.tools.listChanged = false`、`capabilities.resources = { subscribe: false, listChanged: false }`、`capabilities.prompts.listChanged = false`；`serverInfo.name = 'paperquay-knowledge-mcp'`，版本取 `package.json`。 | `electron/mcp/mcpTools.cjs` (`resolveProtocolVersion` / `handleSingleMessage`) |
| `tools/list` | 按 `PAPERQUAY_MCP_PROFILE` 返回完整 105 个工具（`full`，默认：52 只读 + 53 写入）或 21 个核心工具（`core`：14 只读 + 7 写入），含 `name` / `description` / `inputSchema` 与标准 `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）；不含 `outputSchema` 和分页。 | `electron/mcp/mcpTools.cjs` (`TOOLS` / `getToolsForProfile`) |
| `tools/call` 严格校验 | 调用前先经 `validateToolArguments` 校验全部 105 个工具：拒绝非对象参数、未声明参数、缺失必填项，以及类型、`enum`、`minimum`/`maximum`、数组元素校验错误。失败抛 `INVALID_ARGUMENTS`，`details` 含 `unknownKeys`、`allowedKeys`、`suggestions`（基于大小写/子串/字母重排/编辑距离，每键最多 3 条拼写建议）与 `issues`。校验通过后再由 `applySchemaDefaults` 补顶层默认值并派发 handler。 | `electron/mcp/mcpTools.cjs` (`validateToolArguments` / `applySchemaDefaults` / `handleToolCall`) |
| 成功结果 | `content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]`，`isError: false`；`read_paper_figure` 在 8 MiB 内额外附加 `image` content block。协商到 `2025-03-26` 或 `2025-06-18` 且返回值为普通对象时，额外返回 `structuredContent`（`read_paper_figure` 为不含 `base64`/`mimeType` 的元数据对象）。 | `electron/mcp/mcpTools.cjs` (`supportsStructuredContent` / `handleSingleMessage`) |
| 错误结果与信封 | `isError: true`，由 `createErrorEnvelope` 生成 `{ ok: false, errorCode, tool, message, retryable, details, recoveryHint }`：`NOTE_CONFLICT` / `PAPER_CONFLICT` / `BACKUP_RESTORE_PENDING` / `APP_RUNNING_WRITE_BLOCKED` 标为 `retryable: true`。文本为 `Error executing <tool>: [CODE: ]<message>[\n<details>]\n<信封 JSON>`；协商到 `2025-03-26` / `2025-06-18` 时同时作为 `structuredContent` 返回。 | `electron/mcp/mcpTools.cjs` (`createErrorEnvelope` / `errorCodeFor` / `errorRetryable` / `errorRecoveryHint`) |

## 3. 工具、Resources 与 Prompts 目录

### 3.1 只读工具（52 个）

| 工具 | 数据 / 能力 | 关键默认值与上限 | 覆盖 Skill |
| :--- | :--- | :--- | :--- |
| `search_papers` | 文献元数据与索引/解析状态：标题、中文标题、作者、期刊、DOI、标签、关键词、`tier`、`itemType`、`ragIndexStatus`、`mineruStatus` | `limit` 默认 10，最大 200；支持 `tag`/`tags`/`tagMatchMode`/`excludeTags`、`tier`/`tiers`、`itemType`、`missingFields`/`missingMode`、`categoryId`、`author`、`yearFrom`/`yearTo`、`ragEnabled`、`ragIndexStatus`、`mineruStatus`、`includeProcessingStatus`、`sort`、`offset` | knowledge-search、library-manage、research-workflow |
| `get_library_overview` | 文库汇总：文献 / 收藏 / 未分类 / 附件、分类分布、最近入库、RAG 就绪与失败、笔记统计 | `recentLimit` 默认 5；`topCategories` 默认 10；`includeTags` 默认 false | knowledge-search、library-manage、research-workflow |
| `get_paper_brief` | 单篇精读聚合：元数据、附件与多译版状态、索引状态、大纲前 30 节、最近批注、笔记统计、参考文献 | `outlineLimit` 默认 30（1–200）、`outlineMaxDepth` 默认 2（1–6）、`includeAiSummary` 默认 true；返回 `aiSummaryMeta` 与大纲截断标记 | knowledge-search、research-workflow |
| `get_papers_brief` | 批量获取 1–20 篇文献轻量精读上下文，去重保序并返回 `missingPaperIds` | `paperIds` 1–20；`outlineLimit` 默认 15（上限 50）；`includeAiSummary`/`includeAnnotations` 默认 false | knowledge-search、research-workflow |
| `get_document_overview` | 读取已持久化的长文档总览（`rag_documents`）与章节摘要卡片（`rag_nodes`），零 LLM 调用，严格遵循 ADR-0003 与旧库降级 | `paperId` 必填；`includeNodeSummaries` 默认 true；`maxDepth` 1–4 默认 2；`offset` 默认 0；`limit` 1–100 默认 50 | knowledge-search、research-workflow |
| `estimate_document_overview` | 确定性预估生成两层长文档导览的 Token 与 LLM 调用次数（零 LLM 调用，遵循 ADR-0003） | `paperId` 必填；`sourceType`（`mineru-markdown`/`pdf-text`）；`includeCompleted` 默认 false；`excludeRoles` | research-workflow |
| `get_paper_outline` | 分层分页章节大纲：优先 `rag_nodes`（含 `rag_documents` 元信息），缺失或排除时回退 MinerU 标题（PDF.js 补丁 + `parse-edits`）与 `rag_chunks` | `maxDepth` 1–6（长文档缺省 2，其余缺省 3）；支持 `parentNodeId`、`offset`、`limit`（默认 80，最大 200）、`query`；返回 `nodeId`/`pageStart`/`pageEnd`/`locatorState` | knowledge-search、research-workflow |
| `list_paper_references` | 参考文献列表，按 DOI / 标题标记库内匹配 | `limit` 默认 50，最大 200；`resolveInLibrary` 默认 true | knowledge-search、research-workflow |
| `list_missing_cited_papers` | 统计本地库内高频被引用但尚未导入的候选文献 | `minCitations` 默认 2；`limit` 默认 50；`offset` 默认 0 | library-manage |
| `export_citations` | 多格式引用导出（与桌面端统一引用引擎字节一致） | `paperIds` 1–50；`format` 支持 `bibtex`/`ris`/`csl-json`/`gbt7714`/`apa7`/`ieee`/`latex-cite`（默认 `bibtex`）；`includeAbstract` 默认 true | knowledge-search、research-workflow |
| `list_annotations` | PDF 高亮 / 区域批注，按页码排序 | `type` 默认 `all`；`limit` 默认 50，最大 100；双标 `pageIndex` / `pageNumber` | knowledge-search、notes、research-workflow |
| `list_pdf_bookmarks` | 列出单篇文献的 PDF 书签（页码、标题、颜色、备注、时间戳） | `paperId` 必填 | knowledge-search、notes、library-manage |
| `list_comparison_matrices` | 列出文献对比矩阵，或按 `matrixId` 读取完整列定义与单元格 | `matrixId` 可选；`limit` 默认 50；`offset` 默认 0 | knowledge-search、research-workflow、library-manage |
| `get_paper_details` | 单篇完整元数据、摘要、笔记、引用、附件（含 `language` BCP 47 与多译版）、`updatedAt`、`ragEnabled` | `paperId` 必填 | knowledge-search、library-manage、research-workflow |
| `get_paper_graph_neighbors` | 单篇知识图谱邻域：本地互引、ABTT mutual-kNN 语义近邻与桥接、自定义关系、共同作者、关联笔记 | `paperId` 必填；`semanticNeighbors` 默认 8、`minCenteredCosine` 默认 0.15、`bridge` 默认 true、`limit` 默认 20 | knowledge-search、research-workflow |
| `get_library_graph_summary` | 全局知识图谱分析：引文枢纽、作者变体（常见姓氏守卫）、标签共现、机构与跨校合著、孤立节点与可选社区 | `topN` 默认 15（1–50）；`includeCommunities` 默认 false | knowledge-search、research-workflow |
| `list_graph_relations` | 列出自定义图谱关系边，支持按节点或标签筛选分页 | `limit` 默认 50（1–200） | knowledge-search、research-workflow |
| `list_author_aliases` | 列出已存作者别名规则与疑似作者变体簇（含东亚连写/连字符变体、论文数、机构、ORCID） | `includeVariantCandidates` 默认 true；`limit` 默认 30（1–100） | knowledge-search、library-manage、research-workflow |
| `list_categories` | 文库分类树、父级、排序、文献数与 `updatedAt`（通过 `openReadOnlyDb` 只读连接查询） | 无参数 | knowledge-search、library-manage、zotero-sync、research-workflow |
| `list_saved_views` | 列出已保存的文献筛选视图 | 无参数 | library-manage |
| `search_knowledge_base` | RAG 证据：支持单篇 `paperId` 或多篇 `paperIds`（1–30 互斥）、`maxChunksPerPaper`、页码/章节/节点范围过滤、可选 `rerank` 重排、通道与 `locatorState` | `limit` 默认 8，最大 30；`mode` = `auto`/`hybrid`/`keyword`；`rerank` 默认 false | knowledge-search、research-workflow |
| `read_paper_content` | 文献正文分块：支持按页/页范围（≤ 20 页）、`blockId`/`chunkId` + `around`（0–10）邻域，或 `nodeId`/`sectionId` 章节读取，带 `maxChars` 字符预算与 `locatorState` | `sourceType` 默认 `auto`；`limit` 默认 20（最大 100）；`around` 默认 2；`maxChars` 默认 24000（500–80000） | knowledge-search、research-workflow |
| `read_paper_figure` | MinerU 图表/表格块（叠加 PDF.js 修复补丁与 parse-edits）；表格返回结构化文本，图片 8 MiB 内返回 image block | `paperId` 必填；以 `blockId` 或 `pageIndex` / `pageNumber` 定位 | knowledge-search、research-workflow |
| `list_paper_figures_and_tables` | 列出规范化后的 MinerU `image`/`table`/`equation`/`chart` 块目录与 `countsByKind`、`locatorState` | `paperId` 必填；`kinds` 默认四类（传 `["image"]` 不混入 `chart`）；`limit` 默认 50（上限 200） | knowledge-search、research-workflow |
| `list_qa_sessions` | 只读列出已保存的侧边栏 QA 会话与蒸馏状态（缺 QA 表时静默返回空页，不触发迁移） | `paperId`、`scopeType`（`all`/`paper`/`global`）、`query`、`minMessageCount`、`undistilledOnly`、`limit` 默认 20（上限 50）、`offset` | knowledge-search、notes、research-workflow |
| `get_qa_session` | 只读读取单条 QA 会话与按 `seq` 排序消息，解析 `citations`/`retrievalTrace`/`qaContext`/`attachmentsMeta` 及 `skill_meta_json` | `sessionId` 必填；`includeRetrievalTrace` 默认 true；`includeThinking` 默认 false；`maxChars` 默认 40000（1000–120000） | knowledge-search、notes、research-workflow |
| `search_notes` | 笔记检索：关键词 / 混合（支持 `paperId`/`linkedPaperId`/`pageKind`/`tag`/`type`/`noteIds`） | `limit` 默认 10，最大 50；`mode` 默认 `auto` | knowledge-search、notes、research-workflow |
| `get_note` | 笔记正文、标签、文件夹、双链、锚点、`contentJson`（`tiptap-json`，超 2 MB 省略）与分页 `contentText`、`updatedAt` | `offset` 默认 0；`limit` 默认 12000，最大 20000；锚点/双链各最多 100 条 | knowledge-search、notes、research-workflow |
| `list_note_tags` | 笔记标签与使用次数 | 可按 `paperId` 过滤 | knowledge-search、notes |
| `list_note_folders` | 笔记文件夹树与 `updatedAt` | 无参数 | knowledge-search、notes |
| `get_notes_index_status` | 笔记 FTS5 全文与向量索引覆盖、滞后、孤儿条目及无敏 Embedding 就绪态 | 无参数 | notes |
| `list_note_trash` | 列出回收站中可恢复的软删除笔记 | `paperId` 可选；`limit` 默认 50；`offset` 默认 0 | notes |
| `list_note_revisions` | 查询笔记修订历史或按 `revisionId` 读取修订快照正文 | `noteId` 必填；`includeContent` 默认 false；`limit` 默认 20 | notes |
| `get_note_backlinks` | 查询指向笔记的入向 `[[双链]]` 反链与可选未链接提及 | `noteId` 必填；`includeUnlinkedMentions` 默认 false；`limit` 默认 50 | notes |
| `list_rag_index_statuses` | 全库 RAG 索引状态（含 `lexical-only`/`ready`/`stale`/`pending`/`failed`/`none`/`excluded`/`paused`/`ambiguous`）、MinerU 状态与三布尔就绪态 | `cursor` 默认 0；`limit` 默认 100；支持 `paperIds`/`categoryId`/`status`/`mineruStatus`/`ragEnabled` | library-manage、knowledge-search |
| `preview_batch_index_papers` | 批量建索引前可选只读预估（非强制门禁）：候选数、跳过原因、预估分块与 `resolvedIndexMode` | `indexMode` 默认 `auto`；`force`/`enableBeforeIndex`/`resumePaused` 默认 false；`limit` 默认 200 | library-manage |
| `get_index_job_status` | 查询异步索引/MinerU/概览作业实时进度或列出近期作业 | `jobId`/`kind`/`phase` 可选；`limit` 默认 20 | library-manage、knowledge-search、research-workflow |
| `inspect_runtime_diagnostics` | 运行时只读诊断：Node/SQLite/`sqlite-vec`/PDF.js/Embedding/MinerU/Rerank/密钥存储三布尔就绪态（零密钥、零敏感路径） | 无参数 | library-manage、knowledge-search |
| `get_app_settings` | 通过独立公开投影读取白名单非敏感设置、`revision` 与无敏 `secretStatus`（不读/不解密密钥） | `keys` 可选 | library-manage |
| `audit_storage` | 存储占用诊断：RAG SQLite、孤儿索引、单列 `lexicalOnlyCount`、冗余 MinerU 缓存、向量碎片与 `planHash` | `topN` 默认 10；`includeTopPapers` 默认 true | library-manage |
| `find_duplicate_papers` | 按 PDF SHA-256、归一化 DOI 或标题相似度识别重复文献簇 | `titleThreshold` 默认 0.9；`limit` 默认 50；`offset` 默认 0 | library-manage |
| `estimate_backup` | 估算无密钥加密 `.pqbackup` 备份体积与条目数 | `preset` 默认 `migration`；`includeVault`/`includePdfs` 默认 true | library-manage |
| `preview_delete_papers` | 删除预览（只读）：`updatedAt`、附件、将删文件、共享 / 非受管文件、`previewVersion` | `paperIds` 必填；`deleteFiles` 默认 false | library-manage |
| `preview_attachment_change` | 只读预览附件变更 | `paperId`、`action` 及下表同一操作参数 | library-manage |
| `list_attachment_history` | 列出文献历史与解绑 PDF 附件记录、哈希校验与待复核定位数 | `paperId` 必填；`detachedOnly` 默认 false；`limit` 默认 50 | library-manage、knowledge-search |
| `find_pdf_candidates` | 只读扫描授权本地目录或 Zotero 目录匹配缺失 PDF（拒路径逃逸、零磁盘写入） | `paperId` 必填；`source` 默认 `local`；`cursor` 默认 0；`limit` 默认 10 | library-manage、knowledge-search |
| `inspect_pdf_identity` | 本地检查 PDF 身份 | `paperId` 或 `paperIds`（1–500 篇），`depth`（`quick`/`deep`）、`cursor`、`limit`（1–50） | library-manage |
| `preview_pdf_filename_normalization` | 预览 PDF（含译版）文件名规范化方案：列出可改名项、冲突/跳过/外链原因与 `planHash` | 可按 `paperIds` / `attachmentIds` / `roles` / `overrideConfig` 筛选 | library-manage |
| `zotero_list_collections` | 本地 Zotero 分类树与条目数 | `dataDir` 可覆盖自动探测 | zotero-sync |
| `zotero_search_items` | 本地 Zotero 条目检索 | `limit` 默认 50，最大 200 | zotero-sync |
| `zotero_list_related_notes` | 本地 Zotero 条目子笔记与关联 Markdown/文本附件笔记 | `itemKey` 必填；`includeContent` 默认 true；`maxContentChars` 默认 20000 | zotero-sync |
| `zotero_preview_sync` | 同步预检：`ready` / `alreadyExists` / `missingPdf` | `itemKeys` 或 `collectionKey` | zotero-sync |

### 3.2 写入工具（53 个）

| 工具 | 数据 / 能力 | 关键默认值、写级别与版本要求 | 覆盖 Skill |
| :--- | :--- | :--- | :--- |
| `paperquay_sync_from_zotero` | 从 Zotero 导入选定条目或分类，复制 PDF、建分类，继承分类 `defaultRagEnabled` | Class A；需先预览；`createCollectionCategory` 默认 true | zotero-sync |
| `import_pdfs` | 批量导入本地 PDF，按内容哈希 / DOI / 标题查重，继承分类 `defaultRagEnabled`（不自动解析/建索引） | Class A；`paths` 必填；`importMode` 取显式值 → 文库设置 → `copy` | library-manage |
| `manage_category` | 建、更新、改名、移动、删除分类（含 `defaultRagEnabled`） | Class B；更新 / 改名 / 移动 / 级联删除严格档需 `expectedUpdatedAt` 或 `expectedCategoryVersions`；系统分类不可改 | library-manage |
| `set_paper_categories` | 批量加 / 减 / 替换分类 | Class B；整批事务；任一版本冲突整批不写 | library-manage |
| `set_papers_rag_enabled` | 批量无损切换 1–200 篇文献的 RAG 知识库参与状态（保留索引） | Class B；单事务原子更新；冲突整批回滚 `PAPER_CONFLICT` | library-manage |
| `set_category_rag_enabled` | 按非系统分类及全部后代无损批量切换 `ragEnabled`（保留索引并返回 `sharedPaperCount`） | Class B；`categoryId`、`ragEnabled` 必填；单事务原子提交 | library-manage |
| `index_papers` | 批量/全库建立或刷新两阶段 RAG 索引（无 50 篇上限，受跨进程租约与 fencing 保护） | Class A；`indexMode` 默认 `auto`（支持 `lexical`/`hybrid`）；`timeBudgetMs` 默认 45000；支持 `enableBeforeIndex`/`resumePaused`/`async` | library-manage |
| `clear_paper_rag_indexes` | 清除指定文献 RAG 分块与向量（保留 `ragEnabled`/PDF/MinerU/笔记） | Class A；`paperIds` 必填；`sourceType` 默认 `all` | library-manage |
| `trigger_mineru_parse` | 触发单篇/多篇/分类/全库 MinerU 解析（仅受信任端点与凭证，脱敏不返 `usedToken`） | Class A；`autoIndex` 默认 `none`（可选 `auto`/`lexical`/`hybrid`）；支持 `async` | library-manage |
| `calibrate_mineru_status` | 纯本地扫描 MinerU 缓存校准 `paper_processing_status`（幂等、零网络） | Class A；`force` 默认 false；`limit` 默认 500 | library-manage |
| `cancel_index_job` | 经 `AbortController` 即时中止异步索引/MinerU/概览作业并释放租约 | Class A；`jobId` 必填；保留已完成文献结果 | library-manage、research-workflow |
| `generate_document_overview` | 使用桌面配置 LLM 生成或续跑两层长文档章节与全文导览（不重复计费） | Class A；`concurrency` 1–32（默认 3），支持 `granularity`、`overviewLowReasoning`、`async: true` 与取消续跑 | research-workflow |
| `export_overview_to_note` | 将持久化长文档导览经 `noteStore.cjs` 导出为带锚点内部笔记（不动 Obsidian Vault） | Class A；`paperId` 必填；严格遵循 ADR-0002 | research-workflow |
| `manage_comparison_matrix` | 创建、更新单元格、删除或导出（Markdown/CSV/LaTeX）文献对比矩阵 | Class B；`action` 必填；更新/删除可传 `expectedUpdatedAt` | research-workflow、library-manage |
| `manage_saved_views` | 创建、更新或删除文献库保存视图 | Class B；`action` 必填；更新/删除可传 `expectedUpdatedAt` | library-manage |
| `extract_paper_references` | 从本地 MinerU 缓存和/或 Crossref 提取并入库文献参考文献 | Class A；`source` 默认 `auto`（`auto`/`mineru`/`crossref`） | library-manage |
| `reclaim_storage` | 预览（`dryRun: true`）或执行孤儿索引/冗余缓存/向量压缩回收 | Class C；锁内重算计划、拒活跃作业/软链/硬链/越界路径，默认跳过 `ragEnabled: false` 且保留纯词法索引 | library-manage |
| `merge_duplicate_papers` | 预览（`dryRun: true`）或合并重复文献并迁移附件/笔记/QA/图谱边 | Class C；跨进程锁内复核版本、附件指纹与受管归属，保证唯一主原文；`deleteMergedFiles` 默认 false | library-manage |
| `update_app_settings` | 局部更新白名单非敏感应用设置并通知桌面端热同步 | Class B；`patch` 必填；携 `expectedRevision`；严禁 `SECRET_KEYS`/带凭证端点 URL/`qaModelPresets`（`SECRET_FIELD_FORBIDDEN`） | library-manage |
| `export_backup` | 导出无密钥（`excludeSecretsForAgent: true`）加密 `.pqbackup` 至受管目录 | Class C；MCP 须 `credentialRef`（CLI 用 `--password-stdin` 或隐藏输入），绝不降级明文包；`verifyAfterExport` 默认 true | library-manage |
| `update_paper` | 白名单元数据更新（含 `tier`、`ragEnabled` 与增量 `addTags`/`removeTags`） | Class B；`expectedUpdatedAt`；未知字段由边界校验与领域层双重拒绝；冲突返回 `PAPER_CONFLICT` | library-manage、research-workflow |
| `batch_update_papers` | 批量原子增量更新 1–200 篇文献元数据与标签 | Class B；单事务全成功或全回滚；`addTags`/`removeTags` 大小写不敏感去重且与 `patch.tags` 互斥 | library-manage、research-workflow |
| `manage_graph_relation` | 创建、批量创建、更新或删除自定义图谱关系边并触发桌面图谱热刷新 | Class B；校验两端节点存在（`NODE_NOT_FOUND`）；`update`/`delete` 校验 `expectedUpdatedAt`（`GRAPH_RELATION_CONFLICT`） | research-workflow |
| `manage_author_alias` | 创建/更新（`upsert`）或删除（`delete`）作者别名归并规则并触发桌面库/图谱热刷新 | Class B；更新/删除已有规则在严格档并行写时校验 `expectedUpdatedAt`（`PAPER_CONFLICT`） | library-manage、research-workflow |
| `delete_papers` | 批量删除文献；同事务级联清理目标文献的单篇 QA 会话，提交后清理 RAG 索引并可选删受管未共享文件 | Class C；应用运行 / 状态未知时需 `previewVersion`；文件删除失败返回 `partialFailure` + `fileErrors` | library-manage |
| `attach_translated_pdf` | 追加翻译版 PDF 附件（`attach-translation`，强制预览确认，支持多语种/多版本共存） | Class A；`paperId` + `sourcePath` + `previewVersion`/`expectedUpdatedAt`/`requestId`（缺 `previewVersion` 抛 `PREVIEW_REQUIRED`） | library-manage |
| `attach_original_pdf` | 添加原文（`attach-original`） | Class A；`sourcePath`、`importMode`、预览令牌 | library-manage |
| `replace_original_pdf` | 更换原文（`replace`） | Class C；`attachmentId`、`sourcePath`、`importMode`、`oldDisposition`、预览令牌 | library-manage |
| `remove_original_pdf` | 移除原文（`remove`） | Class C；`attachmentId`、`deleteFile`、预览令牌 | library-manage |
| `relocate_attachment` | 重新定位同内容文件（`relocate`） | Class B；`attachmentId`、`newPath`、预览令牌 | library-manage |
| `swap_pdf_roles` | 提升译版并将已有原文转为译版（`swap`） | Class C；`attachmentId`（译版）、`originalAttachmentId`、`language`、`variant`、预览令牌 | library-manage |
| `demote_original_pdf` | 将主原文转为译版（`demote`） | Class B；`attachmentId`、`language`、`variant`、预览令牌 | library-manage |
| `set_primary_pdf` | 设为主原文并保留旧版 / 核定多原文歧义（`set-primary`） | Class B；`attachmentId`、`originalAttachmentId`、预览令牌 | library-manage |
| `attach_version_pdf` | 添加其他版本（`attach-version`） | Class A；`sourcePath`、`importMode`、`label`、`source`、`versionDate`、预览令牌 | library-manage |
| `update_version_pdf` | 编辑版本或补充材料信息（`update-version`） | Class B；`attachmentId`、`label`、`source`、`versionDate`、预览令牌 | library-manage |
| `remove_version_pdf` | 移除其他版本（`remove`） | Class B；`attachmentId`、`deleteFile`、预览令牌 | library-manage |
| `attach_supplementary_pdf` | 添加补充材料（`attach-supplementary`） | Class A；`sourcePath`、`importMode`、`label`、`source`、`versionDate`、预览令牌 | library-manage |
| `remove_supplementary_pdf` | 移除补充材料（`remove`） | Class B；`attachmentId`、`deleteFile`、预览令牌 | library-manage |
| `update_translated_pdf` | 修改译版信息（`update-translation`） | Class B；`attachmentId`、`language`、`variant`、预览令牌 | library-manage |
| `replace_translated_pdf` | 更换译版（`replace-translation`） | Class C；`attachmentId`、`sourcePath`、`importMode`、`language`、`variant`、预览令牌 | library-manage |
| `remove_translated_pdf` | 移除指定翻译版 PDF 附件（`remove`，强制预览确认） | Class B；必填 `attachmentId` 与预览令牌；`deleteFile` 默认 `false` | library-manage |
| `normalize_pdf_filenames` | 执行或撤销受管目录 PDF（含译版）原地两阶段原子改名，记录路径别名并热同步阅读器 | Class C；执行需 `planHash`，撤销需 `rollbackOperationId`；严格档并行写需 `expectedPaperVersions` | library-manage |
| `create_note` | 新建笔记，自动解析 `[[双链]]` 与 `#标签`，支持验真 `anchors[]`（≤50）与 `fromQaSessionId` 直转 | Class A；`title` / `content` 至少一个非空；MinerU `blockId` 强制验真（`INVALID_ANCHOR_BLOCK`）；`tags` 最多 30 | notes、research-workflow |
| `update_note` | 局部更新标题、正文（`content` 或结构化 `contentJson`）、标签、`pageKind`、`folderId`、`paperId` | Class C；`content` 与 `contentJson` 互斥；含锚点笔记须保留全部 `paperquay://anchor/<id>` 或 `noteAnchorBlock`，否则 `NOTE_ANCHOR_MISSING` | notes、research-workflow |
| `delete_note` | 软删除并移出全文索引 | Class B；可传 `expectedUpdatedAt` | notes |
| `restore_note` | 从回收站无损恢复软删除笔记（保留锚点、`contentJson`、标签与文件夹并同步 FTS） | Class A；`noteId` 必填 | notes |
| `rebuild_notes_index` | 重建笔记 FTS5 全文与可选向量索引并记录 `notes` 外部写 | Class A；`mode` 默认 `auto`（`auto`/`fts`/`hybrid`）；`force` 默认 true | notes |
| `create_note_folder` | 新建文件夹，可嵌套 | Class A；`name` 必填 | notes |
| `rename_note_folder` | 重命名文件夹 | Class B；严格档并行写需 `expectedUpdatedAt` | notes |
| `delete_note_folder` | 删除文件夹及子文件夹，笔记移到未分类 | Class B；目标版本 + `expectedFolderVersions`；任一变化整批拒绝 `NOTE_CONFLICT` | notes |
| `manage_annotations` | 经 `noteStore` 创建、更新或软删 PDF 高亮/区域批注（严格保真 `contentJson` 与 ADR-0002 锚点） | Class C；`action` 必填；支持软删回收站恢复与 FTS/向量同步 | notes |
| `manage_pdf_bookmarks` | 经 `pdfBookmarkStore` 新增/更新（`upsert`）或删除 PDF 书签 | Class B；`action` 必填；记录 `library` 外部写 | notes、library-manage |
| `manage_qa_sessions` | 经 `qaSessionStore`（严守 `UPSERT` 禁 `INSERT OR REPLACE`）创建/重命名/调范围/覆盖/删除 QA 会话 | Class C；`action` 必填；删除在事务内统计 `deletedMessageCount` 并同步 FTS | notes |

### 3.3 MCP Resources（5 项：3 静态 + 2 动态模板）

通过 `resources/list`、`resources/templates/list`、`resources/read` 暴露（`electron/mcp/mcpTools.cjs`）：

| URI / 模板 | 类型 | MIME | 数据源与打包行为 |
| :--- | :--- | :--- | :--- |
| `paperquay://library/overview` | 静态资源 | `application/json` | 调用 `service.getLibraryOverview()` |
| `paperquay://notes/charter` | 静态资源 | `text/markdown` | `electron/mcp/notesCharter.cjs` 静态导出，随 `server.cjs` 打包，离线直接可读 |
| `paperquay://server/capabilities` | 静态资源 | `application/json` | `electron/mcp/domains/diagnostics.cjs` (`buildServerCapabilitiesResource`)，返回版本、当前 Profile、工具数、`toolNamesHash`、`parallelWriteMode`、`supportsBatchIndex`、`rebuildRunnerAvailable` 与 `pdfjsAvailable`（零密钥） |
| `paperquay://paper/{paperId}/brief` | 动态模板 | `application/json` | 解码 `paperId` 后调用 `service.getPaperBrief({ paperId })` |
| `paperquay://paper/{paperId}/outline` | 动态模板 | `application/json` | 解码 `paperId` 后调用 `service.getPaperOutline({ paperId })` |

未知 URI 或不存在的 `paperId` 返回 JSON-RPC `-32002`（`RESOURCE_NOT_FOUND`）；空 URI 返回 `-32602`。

### 3.4 MCP Prompts（7 个内置提示）

通过 `prompts/list` 与 `prompts/get` 暴露（`electron/mcp/prompts.cjs`）：

| Prompt 名称 | 用途 | 必填参数 | 可选参数 |
| :--- | :--- | :--- | :--- |
| `paperquay_xray_paper` | 单篇带锚点结构化精读 | `paperId` | `focus` |
| `paperquay_build_paper_card` | 构建并可选保存 `paper-card` | `paperId` | `saveToNote` |
| `paperquay_mece_synthesis` | 多篇文献主题综合与证据矩阵 | `topic` | `paperIds`、`categoryId` |
| `paperquay_forensic_audit` | 主张、数值与图表一致性审计 | `paperId` | `focusClaims` |
| `paperquay_idea_stress_test` | 基于本地库反例与竞争解释压测想法 | `ideaSummary` | `categoryId` |
| `paperquay_prepare_evidence_packet` | 生成带定位、证据等级（L1/L2/L3）与缺口的 Evidence Packet | `researchQuestion` | `paperIds`、`citationStyle` |
| `paperquay_lineage_graph` | 围绕课题组、引文枢纽、作者变体与方法继承构建学术谱系图谱 | `topic` | `categoryId`、`focusAuthors` |

`prompts/get` 严格拒绝未知 Prompt 名称、未知参数、缺失必填参数或任意空字符串/空数组参数，统一返回 JSON-RPC `-32602`。

## 4. 检索流程

### 4.1 `search_knowledge_base`

```text
校验 paperId / paperIds 互斥（paperIds 1–30 去重保序）→ 归一化 mode → 读 Embedding 开关 → 打开只读 RAG 库
→ FTS5 关键词召回（停用词过滤 + 中文重叠切词）＋ 有界 exact 短词/精确信号预扫
→ 解析 Embedding 配置、选维度 / 模型键（过滤 source_type != 'note'）、向量化查询
→ 预过滤 eligibleDocumentKeys（排除 ragEnabled: false 与 native-library: 前缀兼容）→ sqlite-vec KNN（余弦距离，knnLimit 受控过采样 ≤ 256）
→ 异步等待后重新校验排除项、chunk 文本、ready 状态
→ 双通道 RRF（保留 vectorDistance / ftsRank / termCoverage）→ 同页 MinerU 优先去重 & 单篇多样性配额（支持 maxChunksPerPaper）
→ 融合结果为空才走 LIKE
→ 邻接片段扩展（含 section_id 分组）+ 计算每条 locatorState
→ 返回 paperId / paperTitle / pageNumber / blockId / snippet / score / channels / locatorState（多篇附 scopePaperIds）
```

关键规则：

| 步骤 | 规则 |
| :--- | :--- |
| `mode` | `auto`：有可用配置走混合，否则静默关键词；`hybrid`：强制尝试向量，不可用或失败时降级并给 `warning`；`keyword`：只走关键词，不发网络请求。 |
| 范围与多样性 | `paperId` 与 `paperIds` 互斥；`paperIds` 接受 1–30 个有效 ID，去重保序并在响应返回 `scopePaperIds`。单篇直接截断至 `limit`，多篇/全库执行 `applyPerPaperDiversityQuota`（可传 `maxChunksPerPaper` 1–20）。 |
| 向量开关 | `PAPERQUAY_MCP_EMBEDDING=off` 时关闭向量通道。 |
| 排除文献 | `ragEnabled: false` 仅暂停参与检索并保留已有索引（重新设为 `true` 立即恢复）；`search_knowledge_base` 与 `read_paper_content` 按 `excludedKeys`（兼容 `native-library:` 前缀）过滤，异步等待后会再次读取排除集合并过滤。 |
| FTS 与 `exact` | 复用 `buildFtsMatchQuery()`，剔除中英文停用词、为 4–6 字中文词追加 3 字重叠切分；另走有界 SQL `LIKE` + 词边界精确通道支持 `<3` 字符中文双字词、双字英文缩写与公式/文献编号，命中通道标为 `'exact'`。`limit` 默认 8，最大 30；`candidateLimit = min(100, max(limit * 3, 24))`。 |
| 向量与 KNN | `resolveEmbeddingConfig()` 要求 `baseUrl` / `model`，`apiKey` 可为空（本地端点不发空 `Authorization`）；模型键为 `<baseUrl>::<model>::<dimensions 或 default>`；`knnLimit = min(256, max(candidateLimit * 8, 48))`；新库/整理后 `vec0` 使用 `distance_metric=cosine`（兼容旧 L2 表）。 |
| 融合与 LIKE 降级 | 双通道都有结果时 `rrfFuse(k=60)`，再做 `dedupeCrossSourceByPage` 与多样性配额；只有融合结果为空时才执行 `LIKE`（并标 `channels: ['like']`）。 |
| 邻接片段与定位 | `assembleNeighborSnippets()` 按 `(document_key, source_type, section_id)` 扩展邻接片段；每条结果由 `computeLocatorState` 计算 `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`）。 |

### 4.2 `search_notes`

| 步骤 | 规则 |
| :--- | :--- |
| 关键词 | 先算关键词结果；`notes_fts` 按 `bm25(notes_fts, 0.0, 4.0, 1.0, 1.5)` 相关性排序并复用 `ragQueryUtils` 中英切词与短词兜底，通道标记 `fts` / `like`。 |
| 混合条件 | `mode ≠ keyword`、`PAPERQUAY_MCP_EMBEDDING ≠ off`，且 `resolveNoteEmbedding()` 成功（笔记向量要求 API key）。 |
| 笔记向量 | 通过 `noteVectors.cjs` 单次分区 `vec0 MATCH` 批量检索并按笔记聚合回表 `chunk_id`；只覆盖标题和可编辑正文，不含锚点证据与原文快照。 |
| 融合 | 笔记向量与关键词结果 RRF；检索后再次确认笔记未删除、正文签名未变。 |
| 空查询 | 按置顶 / 更新时间列出笔记。 |
| 降级 | 笔记库缺失、未配置 Embedding、没有匹配向量或向量调用失败均返回 `keyword` + 中文 `warning`（若 FTS 滞后则合并 `ftsHealth` 与滞后告警）。 |

### 4.3 其他只读工具

- `search_papers`：按标题、中文标题、作者、期刊、DOI、标签、关键词检索元数据；`limit` 默认 10，最大 200；支持多标签 `AND`/`OR`/`NOT`、`tier`/`tiers`、`itemType`、`missingFields`、分类（非系统分类含后代）、年份、作者、`ragEnabled` 与确定性排序分页（含 `nextOffset`）。
- `get_paper_details` / `get_paper_brief` / `get_papers_brief`：单篇完整元数据、单篇聚合上下文与 1–20 篇批量精读上下文；附件区分 `pdf` 与多语种/多版本 `translated-pdf`。
- `read_paper_content`：默认 `sourceType: "auto"` 按页优先 `mineru-markdown`、缺页回退 `pdf-text`；支持页定位（`pageIndex` / `pageNumber` / 闭区间 `pageStart`–`pageEnd` 最多 20 页）或锚点邻域模式（`blockId` / `chunkId` 互斥，且与页参数互斥；`around` 0–10 默认 2，锚点块带 `isAnchor: true`）；支持 `maxChars`（500–80000，默认 24000）字符预算与 `locatorState`（逐块 + 顶层聚合）。
- `list_paper_figures_and_tables` / `read_paper_figure`：均叠加 PDF.js 修复补丁与 FNV-1a-64 校验后的 `parse-edits`；目录区分 `image`/`table`/`equation`/`chart`（传 `kinds: ["image"]` 不混入 `chart`）；图片 8 MiB 内返回 image content block，表格返回结构化文本。
- `list_qa_sessions` / `get_qa_session`：只读查询主库 `qa_sessions` / `qa_messages`（缺表静默返回空页/null，不触发迁移）；`get_qa_session` 额外解析 `skill_meta_json` 中的 `researchSkill`、`locatorState` 与 `evidenceAudit`，并按 `maxChars`（默认 40000）控制字符预算。
- `get_note`：分页读正文（`offset` / `limit`），返回标签、文件夹、双链、锚点、`contentJson`（超过 2 MB 省略并置 `contentJsonTruncated`）、`contentFormat`、`updatedAt`、`nextOffset`。
- `list_categories`：已统一通过 `service.getLibraryDb()`（`openReadOnlyDb` 只读连接）调用 `listCategoriesWithCountsFromDb` 读取分类树与文献计数。

## 5. 写入与护栏

所有写入工具（`readOnlyHint === false`）先在传输层进入 `writeChain` 串行排队，再在服务层走 `assertWritable()`，顺序固定：

```text
1. PAPERQUAY_MCP_WRITE=off                      → MCP_WRITE_DISABLED
2. <数据目录上级>/PaperQuay-restore/pending.json → BACKUP_RESTORE_PENDING
3. 判断桌面应用是否运行
   ├─ 运行标记：缺失 = 未运行；损坏 / 不可读 = 未知；PID 存活 = 运行
   └─ 进程检测：Windows 用 tasklist + PowerShell 排除 paperquay-mcp 命令行；
      其他平台用 pgrep -x PaperQuay（Linux 含 paperquay）；排除自身 PID
4. 默认 allowWhileAppRunning = false
   ├─ 运行 = true  → APP_RUNNING_WRITE_BLOCKED
   ├─ 运行 = null  → APP_RUNNING_WRITE_BLOCKED（保守拒绝）
   └─ 运行 = false → 允许
5. allowWhileAppRunning = true
   ├─ 运行或未知 → requireVersion = true
   └─ 确认未运行 → requireVersion = false（兼容旧客户端）
6. 执行目标记录写（delete_papers 同事务级联删单篇 QA 会话，提交后删 RAG 索引再删文件）
   → 更新 external-writes 标记
```

版本与冲突（均通过结构化错误信封返回 `errorCode`、`retryable`、`details` 与 `recoveryHint`）：

| 场景 | 返回错误码 | `retryable` |
| :--- | :--- | :--- |
| 文献版本缺失 / 过期 | `PAPER_CONFLICT`（`details.reason = missing-version` 或当前 `updatedAt`） | `true` |
| 分类版本缺失 / 过期 | `CATEGORY_CONFLICT` | `false`（由详情提示重读） |
| 笔记 / 文件夹版本缺失 / 过期 | `NOTE_CONFLICT` | `true` |
| 删除文献需要预览版本但未带 / 过期 | `PAPER_CONFLICT`（`missing-preview-version` / `stale-preview`） | `true` |
| 删除文件夹缺 `expectedFolderVersions` 或版本过期 | `NOTE_CONFLICT` | `true` |
| 更新含锚点笔记丢失 `paperquay://anchor/<id>` 或 `noteAnchorBlock` | `NOTE_ANCHOR_MISSING` | `false` |
| 备份恢复待应用 | `BACKUP_RESTORE_PENDING`（`allowWhileAppRunning` 不能覆盖） | `true` |
| 桌面端运行中未开启受检并行写 | `APP_RUNNING_WRITE_BLOCKED` | `true` |
| `PAPERQUAY_MCP_WRITE=off` | `MCP_WRITE_DISABLED` | `false` |

写入提交后：

1. `markExternalWrite('library' | 'notes' | 'graph')` 在 `.paperquay-external-writes.sqlite` 中原子递增 revision；失败只记日志，不回滚写入。
2. 桌面应用 `fs.watch` 数据目录，发现标记变化后广播 `paperquay://external-write`。
3. 文献库刷新列表 / 分类 / 快照；正在编辑的详情表单显示“外部更新”提示，保存冲突时显示冲突横幅。
4. 笔记工作区刷新列表；打开中的编辑器显示外部更新横幅，用户可刷新；知识图谱收到 `graph` 标记后自动热刷新自定义关系边与图谱快照。

### 5.1 附件生命周期读写流、跨进程租约、来源屏障与重建分发

1. **预览与强确认门禁（含旧译版入口）**：
   - `preview_attachment_change` 通过 `openReadOnlyDb` 只读库执行 `planChange`，校验 `pathPolicy`、PDF 魔数、大小写无关 SHA-256 重复检查、受影响文件/定位/缓存/索引/运行任务（未知记为 `null` 而非 `0`），并将 `paper.sourcePaused` 与持久化 `sourceStatus` 纳入 `previewVersion`（`timestamp.digest`，10 分钟有效）。
   - 全部附件写工具（含 `attach_translated_pdf` / `remove_translated_pdf`）统一走 `electron/backend/pdfAttachmentLifecycle.cjs`；无 `previewVersion` 一律返回 `PREVIEW_REQUIRED`，默认 `importMode: "copy"`、`oldDisposition: "detach"`、`deleteFile: false`、`rebuild: false`。
   - 存在多份 `kind = 'pdf'` 原文或持久化 `source_status = 'ambiguous'` 时，通用保存与常规附件写均被阻断并返回 `MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW`，仅允许通过 `set_primary_pdf`（`action: "set-primary"` / 兼容别名 `resolve-primary`，`originalAttachmentId: null`）在单事务内核定主原文并将其余原文无损降级为 `version-pdf`。

2. **SQLite `BEGIN IMMEDIATE` 跨进程租约与故障恢复**：
   - `pdf_change_operations` 维护 `lease_owner` 与 `lease_expires_at`（TTL 60s），在 `commitLocked` 中通过 SQLite `BEGIN IMMEDIATE` 事务执行原子认领（`claimOperation`）并与 `withPdfAssetRenameLock` 协作，消除桌面端与 MCP 或多进程并发提交的 TOCTOU 竞态（并发稳定返回 `OPERATION_IN_PROGRESS` / `REQUEST_ID_CONFLICT`，不抛裸 `SQLITE_CONSTRAINT_PRIMARYKEY`）。
   - 暂存复制先以 `fsp.open(temp, 'wx')` 独占创建 `.pq-<operationId>.part` 并落库 `stagingIno`/`stagingDev`；发布阶段遇 `EXDEV`/`EPERM`/`ENOSYS`/`ENOTSUP`/`EACCES` 时自动降级为独占建目标 + 流式复制 + `fsync` + 哈希核验；Windows 文件占用（`EBUSY`/`EPERM`）进入 `CLEANUP_PENDING` 队列待重启重试，已提交的新绑定保持有效。
   - **备份优先恢复**：`recoverAttachmentChanges` 检测到待恢复 `.pqbackup` 时优先等待/执行备份恢复，期间所有 MCP 与附件写入返回 `BACKUP_RESTORE_PENDING`。

3. **零本机路径 `result_json` 与 `recovery_json` v2**：
   - 持久化到 `pdf_change_operations.result_json` 的回执经净化，**严禁写入 `storedPath`/`originalPath` 或任何本机绝对路径**；实时返回与同 `requestId` 幂等回放均从当前数据库实时装配最新 `attachments` 视图。
   - 短期在途状态使用 `recovery_json` v2（`schemaVersion: 2`、`libraryId = sha256(comparablePath(libraryDatabasePath))`、`copy.rootKind`/`tempName`/`destName`/`stagingIno`/`stagingDev`、`removal.rootKind`/`relativePath`/`quarantineName`/`fileKey`），不含绝对路径并在操作完成或回滚后立即清空为 `'{}'`；备份导出/导入归档（`backupExport.cjs` / `backupDatabaseWorker.cjs` / `backupImport.cjs`）同步剥离在途行中的任何路径字段。

4. **双快照 RAG / MCP 来源屏障**：
   - `electron/backend/rag/sourceBarrier.cjs`（`readSourceBarrier` / `blockedSince` / `assertSource`）、`electron/mcp/knowledgeMcpService.cjs` 与 `electron/mcp/domains/shared.cjs` 对持久化 `paper_pdf_sources.source_status === 'ambiguous'` 与 `COUNT(kind='pdf') > 1` 实施纵深拦截，暂停态或代次不匹配文献一律排除出检索。
   - 所有检索、上下文扩展与派生读入口在查询前、后执行双快照复核：覆盖 `search_knowledge_base`、`electron/backend/ragStore.cjs`（`expandPostRerankContext`、`listDocumentSimilarities` 及返回复核后代次的 `getDocumentOutlineTree`）、`electron/mcp/domains/rag.cjs`（`readPaperContent`）、`graph.cjs`、`graphSummary.cjs` 与 `qaRetrievalToolbox.cjs`；`rag/indexing.cjs` 写回与 `libraryCommands.cjs`（`aiSummary`）、`mineruCacheCommands.cjs`、`retainPdfIntegration.cjs` 均校验 `sourceRevision` 与非歧义状态，杜绝换版后旧代次数据回灌。

5. **统一 `context.dispatchRebuild`（`electron/backend/pdfRebuildDispatcher.cjs`）**：
   - 仅在 SQLite 事务提交成功且 `request.rebuild === true && changed && after.primaryAttachmentId && paper.ragEnabled !== false` 时调用 `context.dispatchRebuild`。
   - 返回统一状态 `{ rebuild: { requested, status, taskId, reason }, indexStatus }`：有执行器时映射为 `queued`/`running`/`succeeded`/`failed` 及对应 `rebuild-*`；**无头 MCP 未挂接执行器或执行器拒绝时**，返回 `rebuild: { requested: true, status: "not-started", taskId: null, reason: "REBUILD_RUNNER_UNAVAILABLE" }`、`indexStatus: "rebuild-not-started"`，并保持 `paper_pdf_sources.source_paused = 1`。

6. **标准调用步骤（预览 → 提交 → 回读）**：
   1. 调用 `get_paper_details` 核对 `primaryAttachmentId`、`sourceStatus` 与 `updatedAt`。
   2. 调用 `preview_attachment_change`（带 `action` 与目标参数，省略确认字段），核对 `blockedReasons`、`affectedFiles`、`affectedLocators`、`affectedJobs` 与警告。
   3. 确认后调用对应写工具（如 `replace_original_pdf`、`attach_translated_pdf`、`set_primary_pdf` 等），附带原参数及 `previewVersion`、`expectedUpdatedAt`、`requestId`。
   4. 回读 `get_paper_details`（及单篇/批量 `brief`），核对 `operationId`、`sourceStatus`、`primaryAttachmentId`、`sourceRevision`、`sourcePaused`、`indexStatus`、`rebuild`、`deletedFile` 与附件可用性。

## 6. Skills

仓库 `skills/` 下维护六个 Skill（唯一事实源），均为 Markdown 作业规范（`paperquay-research-workflow` 额外包含 `manifest.yaml` 路由清单并含 `cliCommands` 字段，四个 Skill 含 `references/` 子目录）。`npm run skills:sync`（`scripts/sync-skills.cjs`，支持 `--init` 首次安装）递归同步整个技能目录（含 `manifest.yaml` 与 `references/*.md`），按整目录 SHA-256 哈希比对变更（单字节变化即可检出），遇软链写向真实目录，并写入 `paperquay-skill.json` 版本元信息；`npm run mcp:doctor` 校验各目标目录同步状态与 PATH 遮蔽状态。

| Skill | 触发 | 声明的工具 / 资源 | 规定顺序与附属参考包 |
| :--- | :--- | :--- | :--- |
| `paperquay-cli` | 外部 Agent 通过终端调用 PaperQuay，或排查 `pq` PATH 遮蔽、使用 `pq describe`/`session`/`repl`/`--async` | 全量 21 组 105 项 `pq` CLI 命令与环境诊断子命令（`doctor env`、`setup path|shim`） | CLI-First 总控路由：优先 `pq` CLI + `pq describe --json` 自描述；大批量用 `--jsonl`/`--async`/`pq repl`；需图块或 MCP Resources/Prompts 时切换 MCP；PATH 异常先跑 `pq doctor env --json` |
| `paperquay-knowledge-search` | 从本地文献正文、书目、图表目录、长文档导览、对比矩阵、书签、附件排查、索引/运行诊断或侧边栏问答中查证 | 32 个只读工具（原有 25 只读 + `list_comparison_matrices`、`list_pdf_bookmarks`、`list_attachment_history`、`find_pdf_candidates`、`list_rag_index_statuses`、`get_index_job_status`、`inspect_runtime_diagnostics`）+ 5 项 MCP Resources/模板（含 `paperquay://server/capabilities`） | 优先 `pq` CLI 查证（图块/Resources 走 MCP）；按导览/大纲 → 范围检索（可选 `rerank`）→ 按节/块/图表核验；未索引文献引导切 `paperquay-library-manage` 调 `index_papers`；定位细则见 `references/evidence-and-locator.md` |
| `paperquay-library-manage` | 导入 PDF、批量建索引与 MinerU 解析、作业管理、改元数据/分类/保存视图、RAG 净度治理、存储审计回收、查重合并、参考文献提取、非密钥公开设置、无密钥加密备份、附件全生命周期、PDF 改名与删文献 | 覆盖全部文库读/写工具（含批量索引/解析/作业 9 工具、存储/查重/引文/视图/设置/备份/诊断 13 工具及全部附件/元数据/分类/别名工具） | 优先 `pq` CLI（大批量 `--jsonl` / `--async`）；先读现状与版本 → 预览并确认（支持 `--from-preview last`）→ 最小批次写入 → 回读核验；含 3 份参考包：`references/tiering-and-rag-hygiene.md`、`references/indexing-and-parsing.md`、`references/governance-and-matrix.md` |
| `paperquay-notes` | 搜索、创建、修改、恢复笔记与文件夹，维护笔记索引/回收站/修订/反链，`noteStore` 批注与书签，管理并蒸馏侧边栏 QA | 12 读 + 11 写：原有笔记/QA/批注工具 + `get_notes_index_status`、`rebuild_notes_index`、`list_note_trash`、`restore_note`、`list_note_revisions`、`get_note_backlinks`、`manage_annotations`、`manage_qa_sessions`、`list_pdf_bookmarks`、`manage_pdf_bookmarks`；加 `paperquay://notes/charter` | 先读版本后局部更新；含锚点笔记与批注经 `noteStore` 与 `contentJson` 严格保真锚点；附 `references/notes-charter-summary.md` 与 `references/qa-distill-and-overview-refresh.md` |
| `paperquay-zotero-sync` | 从本机 Zotero 查找分类/条目/关联笔记、预检并选择性导入，导入后衔接建立全文索引 | `zotero_list_collections`、`zotero_search_items`、`zotero_list_related_notes`、`zotero_preview_sync`、`list_categories`、`search_papers`、`get_paper_details`；写：`paperquay_sync_from_zotero` | 浏览/检索/查关联笔记 → 写前 `zotero_preview_sync` → 确认并同步 → 回读 → 按需衔接 `index_papers` / `pq index run` 建立全文索引 |
| `paperquay-research-workflow` | 多阶段科研工作流路由器、长文档两层导览生成/导出与文献对比矩阵维护 | 入口 `SKILL.md` 与 `manifest.yaml` 7 条路由（含 `cliCommands`）+ `estimate_document_overview`、`generate_document_overview`、`export_overview_to_note`、`list_comparison_matrices`、`manage_comparison_matrix`、`get_index_job_status`、`cancel_index_job` 及全部 7 个内置 MCP Prompt | 大批量优先 `pq` CLI；按阶段读取 `manifest.yaml` 对应参考包；长文档先估算再生成后导出带锚点笔记；保留 `locatorState` 边界，不代写论文/不制图 |

双重契约测试覆盖：
- `tests/paperquaySkills.test.ts`：断言 6 个 Skill 目录覆盖全部 105 个已注册工具（52 只读 + 53 写入），`docs/MCP_AGENT_INTEGRATION.md` 完整列出全部 105 个工具与 6 个 Skill，且 `docs/USER_MANUAL.zh-CN.md` 工具总数与 `TOOLS.length`（105）一致。
- `tests/skillsContract.test.mjs`：扫描全部 `skills/paperquay-*/**/*.{md,yaml}`，覆盖全部动宾前缀严格校验工具名、参数签名、读写分类（对照 `TOOL_ANNOTATIONS.readOnlyHint`）、Resource URI 与 Prompt 名，自动解析并校验文档中出现的 `pq <group> <action>` 命令示例与选项名，禁止泄露仓库相对路径（`docs/*.md`），断言 `manifest.yaml` 路由与入口 `SKILL.md` 行数上限（`<= 120` 行），并验证 `sync-skills.cjs` 递归复制与单字符变更检测。

## 7. 打包与发布

```text
npm run mcp:bundle
  → scripts/bundle-mcp.cjs
  → packaging/mcp/server.cjs（esbuild 打包 bin/paperquay-mcp.cjs）
  → packaging/mcp/cli.cjs（esbuild 打包 bin/paperquay-cli.cjs）
  → packaging/mcp/ragWorker.cjs（esbuild 打包 electron/backend/ragWorker.cjs）
  → packaging/mcp/paperquay-mcp.cmd（Windows CRLF 免 env 包装器）
  → packaging/mcp/paperquay-mcp.sh（macOS/Linux LF 免 env 包装器，非 win32 设 0755）
  → packaging/wrappers/pq.cmd（Windows CRLF）与 packaging/wrappers/pq（macOS/Linux LF）CLI 启动包装器
  → packaging/mcp/node_modules/sqlite-vec*（sqlite-vec 与各平台原生包；基于 node:sqlite，无 WASM SQLite 文件）
  → packaging/mcp/bundle-manifest.json（schemaVersion: 2，含 entrySha256 / serverSha256 / cliSha256 / workerSha256 / sourceGraphSha256 / inputFileCount / sourceFiles / toolCount / toolNamesHash / profiles）

electron-builder
  → extraResources: packaging/mcp → resources/paperquay-mcp；skills → resources/paperquay-skills；packaging/wrappers → 安装根 / resources

afterPack（electron/afterPack.cjs）
  → assertMcpSqliteVec：断言 server.cjs / cli.cjs / ragWorker.cjs / sqlite-vec package.json / 平台原生扩展 vec0.(dll|dylib|so) 存在（Windows 仅支持 x64，arm64 显式拒绝）
  → assertMcpBundle：调用 auditMcpBundle 审计 schemaVersion、版本、运行文件 hash、源码图 hash、工具数，并断言当前平台免 env 启动器（.cmd / .sh）与 pq CLI 包装器存在
```

注意：

- `electron/build.cjs` 会先调用 `bundlePreload()` 与 `bundleMcp()`，所以 `npm run electron:build` 和 CI 打包都会刷新 MCP bundle；只跑 `npm run build` 不会，改过 `bin/` 或 `electron/mcp/` 后需要单独 `npm run mcp:bundle`。
- `verifyInstalledMcpBundle` 仅依赖安装目录内文件校验 `bundle-manifest.json`（`schemaVersion: 2`）、`server.cjs` / `ragWorker.cjs` SHA-256 及 `node_modules/sqlite-vec/package.json`。
- 安装版启动用应用可执行文件 + `ELECTRON_RUN_AS_NODE=1`（或免 `env` 包装脚本）；开发版用系统 `node`。`node:sqlite` 运行时门槛为 22.13，`package.json` engines 为 ≥ 22.18。

## 8. 已知差异与注意事项

> 2026-12-13（v0.6.4）：此前记录的「`list_categories` 打开可写连接」「暂不提供 `resources` / `prompts`」「无全局写串行锁」「仅 `update_paper` 严格拒参、其余忽略未声明参数」「打包清单残留旧 WASM SQLite 文件」均已修复并对齐实现。下面保留仍然存在的现状边界。

1. **混合检索的 `warning` 不覆盖所有降级**：`PAPERQUAY_MCP_EMBEDDING=off`、RAG 库缺失，或 `mode: "auto"` 下未配置 Embedding 时，`search_knowledge_base` 直接返回 `keyword` 而不返回 `warning`；`mode: "hybrid"` 未配置、无已完成向量索引、模型键不匹配、维度不一致或向量请求异常时才返回中文 `warning`。
2. **`LIKE` 降级条件**：`search_knowledge_base` 仅在 FTS + `exact` + 向量融合结果为空时才触发 `LIKE`；部分命中不会触发。`search_notes` 在短 token、FTS 失败或索引滞后时使用 `LIKE` 补全并给出 `ftsHealth` / `warning`。
3. **Zotero 同步重复文献补分类不校验版本**：`paperquay_sync_from_zotero` 在向已存在重复文献追加分类时仍固定传 `requireVersion: false`（`electron/mcp/domains/zotero.cjs`），不要求 `expectedUpdatedAt`；受检并行写的版本保护在这条路径上仍不完整。
4. **协议可选扩展面边界**：当前已支持 `tools`、`resources`（含模板）、`prompts`、`structuredContent` 与 JSON-RPC 2.0 batch，暂不提供 `outputSchema`、`resources/subscribe` 与 `tools/list` 分页。
5. **Skills 需通过脚本同步**：`npm run skills:sync` 会递归同步本机已探测的 Skills 目录并写入 `paperquay-skill.json`，桌面端不会自动向外部 Agent 写入 Skill 目录；实际生效副本取决于 Agent 自身配置。
6. **外部写入通知是 best-effort**：`markExternalWrite` 失败只记日志，写入仍返回成功；桌面端 `fs.watch` 失败会每 2 秒重试，无强一致保证。

## 9. 关键文件

| 文件 | 作用 |
| :--- | :--- |
| `bin/paperquay-mcp.cjs` | MCP stdio 传输、参数解析、Node ≥ 22.13 检查、写串行调度（`createMessageDispatcher`）与优雅停机排空。 |
| `bin/paperquay-cli.cjs`、`electron/cli/*.cjs` | Agent-Native `pq` CLI v2：`cliAdapter.cjs`、`formatters.cjs`、`describe.cjs`（静态自描述）、`sessionStore.cjs`（有状态会话与 `@` 别名）、`repl.cjs`（热进程 REPL）、`asyncWorker.cjs`（detached 跨进程作业与 `cli_async_jobs`）、`setupShim.cjs`（PATH 遮蔽诊断与双垫片修复）。 |
| `electron/core/operations/*.cjs`、`electron/core/schemaValidator.cjs`、`electron/core/operationCatalog.cjs`、`electron/core/buildUnifiedCatalog.cjs`、`electron/core/errorHints.cjs` | 传输无关的单核心 Operation Catalog（`operations/*` 纯静态 105 项单一事实源、共享 schema 校验、零后端加载 CLI 自描述）与 MCP/CLI 共享错误自愈提示引擎。 |
| `electron/shared/mcpSecretGuard.cjs`、`electron/shared/crossProcessLease.cjs` | 独立非密钥公开设置投影、防端点凭证外泄校验，以及桌面端/MCP/CLI 共享 SQLite 跨进程租约与 `fencing_token`。 |
| `electron/mcp/mcpTools.cjs` | 105 个工具 schema 与 `annotations`、`PAPERQUAY_MCP_PROFILE=full|core`、严格参数校验（`validateToolArguments`）、结构化错误信封（`createErrorEnvelope`）、5 Resources / 7 Prompts 与 JSON-RPC 分发。 |
| `electron/mcp/prompts.cjs` | 7 个内置 MCP Prompts 定义与严格参数校验。 |
| `electron/mcp/notesCharter.cjs` | 静态内嵌的笔记宪章 Markdown，供 `paperquay://notes/charter` 打包后离线读取。 |
| `electron/mcp/knowledgeMcpService.cjs` | 按 domain 惰性加载的服务入口门面：数据目录、只读/可写连接管理、ADR-0006 双档写护栏 `assertWritable`（复用轻量 `backupRestoreMarker.cjs` 切断 `backupImport.cjs` 死链）、无头 `pdfRebuildRunner`、外部写入标记与后台队列排空。 |
| `electron/mcp/domains/*.cjs` | 37 个领域模块：`annotationsAndQaWrite.cjs`、`attachmentExtras.cjs`、`comparisonMatrix.cjs`、`diagnostics.cjs`、`graph.cjs`、`graphRelations.cjs`、`graphSummary.cjs`、`indexJobs.cjs`、`libraryGovernance.cjs`、`mineru.cjs`、`mineruBlockLookup.cjs`、`mineruLongDocHelpers.cjs`、`mineruTableHelpers.cjs`、`mineruWrite.cjs`、`noteAnchors.cjs`、`notes.cjs`、`notesGovernance.cjs`、`overviewWrite.cjs`、`paperBriefs.cjs`、`papers.cjs`、`papersBatchWrite.cjs`、`papersSearch.cjs`、`papersWrite.cjs`、`pdfAttachments.cjs`、`pdfBookmarks.cjs`、`pdfNaming.cjs`、`qaSessions.cjs`、`rag.cjs`、`ragIndexWrite.cjs`、`ragLongDocHelpers.cjs`、`ragRerankHelper.cjs`、`settingsAndBackup.cjs`、`shared.cjs`、`storageGovernance.cjs`、`translatedPdfs.cjs`、`zotero.cjs`、`zoteroRelatedNotes.cjs`。 |
| `electron/backend/pdfAttachmentLifecycle.cjs` | 附件生命周期核心事务、跨进程 `BEGIN IMMEDIATE` 租约、零路径 `result_json` / `recovery_json` v2 与故障恢复。 |
| `electron/backend/pdfRebuildDispatcher.cjs` | 桌面端与 MCP 共用的统一重建分发器（`dispatchRebuild`），规范输出 `rebuild` 与 `indexStatus`。 |
| `electron/backend/rag/sourceBarrier.cjs` | 双快照 RAG/MCP 来源屏障（`readSourceBarrier` / `blockedSince` / `assertSource`），隔离歧义态、暂停态与旧代次数据。 |
| `electron/mcp/citationFormat.cjs` | BibTeX / RIS / CSL-JSON 格式化，与桌面端导出口径一致。 |
| `electron/shared/ragSearch.cjs` | 桌面端与 MCP 共用的 FTS / KNN / RRF / exact / LIKE / 邻接片段。 |
| `src/shared/locatorState.cjs` | 确定性定位强度计算（`page-grounded` / `structure-grounded` / `source-limited`）与聚合。 |
| `electron/backend/mcpClientConfig.cjs`、`electron/shared/mcpClientDiagnostics.cjs` | 安装版 / 开发版布局、分层健康自检（`mcp_run_health_probe`）、启动命令、Proma / Claude / Codex（完整 TOML 解析保留用户字段）片段、diff 预览与指纹锁、`env-free` 托管键保护、AppImage 运行时与系统 Node 异步探测。 |
| `src/app/settings/McpSettingsSection.tsx`、`src/app/settings/mcp/*.tsx` | 设置页「Agent 集成」（内部键 `'mcp'`）：顶部健康总览条、标准/免 `env` 模式切换、客户端差异预览与同步、pq CLI 与 PATH 治理、内置与自定义 Skills 目录（`mcpCustomSkillDirs`）。 |
| `skills/paperquay-*/SKILL.md`、`manifest.yaml`、`references/*.md` | 六个外部 Agent 作业规范（含总控 `paperquay-cli`）、科研路由器配置与参考包（仓库唯一源）。 |
| `scripts/sync-skills.cjs` / `scripts/mcp-doctor.cjs` / `scripts/sync-mcp-config.cjs` | Skill 递归同步（支持 `--init`）与目录哈希校验、MCP/CLI/PATH 全量自检与 Proma 配置同步/初始化。 |
| `tests/paperquaySkills.test.ts` / `tests/skillsContract.test.mjs` / `tests/paperquayCli*.test.ts` | Skills、MCP 工具/参数/Resources/Prompts/CLI 文档命令契约，以及 4 层真后端与打包 `cli.cjs` 跨目录子进程自动化测试（见 `docs/verification/cli-test-matrix.md`）。 |
| `electron/mcpBundleManifest.cjs` / `scripts/bundle-mcp.cjs` / `electron/afterPack.cjs` | `schemaVersion: 2` bundle 打包、源码图哈希审计、安装态校验与 `sqlite-vec` 平台资产断言。 |
| `docs/MCP_AGENT_INTEGRATION.md` | 用户向接入指南、工具表、Resources / Prompts 与参数边界说明。 |
