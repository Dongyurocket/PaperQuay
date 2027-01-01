---
name: paperquay-cli
description: PaperQuay 单核心 pq CLI 总控入口：在具备终端执行能力的 Agent 或 Shell 中优先使用 pq 命令进行文献检索、批量建索引、MinerU 解析、有状态会话（pq session）、热进程 REPL（pq repl）、管道脚本编排、静态 Schema 自检（pq describe）与 Windows PATH 遮蔽/垫片排障。领域作业规范与写前确认门禁分别委托 5 个领域 Skill（paperquay-knowledge-search、paperquay-library-manage、paperquay-notes、paperquay-zotero-sync、paperquay-research-workflow）。
---

# PaperQuay `pq` CLI 总控指南

`pq` CLI 与 `paperquay` MCP 共用同一传输无关的 Operation Catalog（105 项统一操作，21 个命令组）。

## 入口选择决策树

- **优先 `pq` CLI**：具备终端执行能力时，检索、批处理、流式索引/解析、长文档导览、存储治理与脚本管道一律优先用 `pq`——零 MCP 工具 Schema 上下文开销、无 MCP 超时限制、支持 `--fields`/`--ids-only` 瘦身、支持 `--jsonl` 流式进度与 `SIGINT` 优雅取消。
- **回退 `paperquay` MCP**：无终端环境、需要直接回传图像内容块（`read_paper_figure`）、读取 MCP Resources（如 `paperquay://library/overview`、`paperquay://notes/charter`）或调用内置 MCP Prompts 时改用 MCP。

## 静态自检与发现栈（零配置 / 零密钥读取）

1. `pq --help`：列出全部命令组与全局选项（无参 `pq` 默认静态帮助，绝不卡死在交互流）。
2. `pq list-commands --read-only --json` / `pq list-commands --search "index" --json`：按权限、命令组或关键词过滤操作目录（可加 `--with-schema`）。
3. `pq describe paper search --json`：获取单条命令的机器可读位置参数、标志类型、默认值、前置条件与可执行示例。
4. `pq capabilities --json`：查询当前版本、Profile、工具哈希、并行写模式与 PDF.js/重建执行器就绪状态。

## 21 个命令组速查

| 命令组 | 职责 | 可运行代表命令 |
|---|---|---|
| `library` | 文库家底汇总 | `pq library overview --json` |
| `paper` | 文献检索、详情、大纲、正文、引用、导入与治理 | `pq paper search "<query>" --fields id,title,year --json` |
| `category` | 分类树、分类维护与分类 RAG 开关 | `pq category list --json` |
| `rag` | 混合/关键词知识库证据检索 | `pq rag search "<query>" --limit 8 --json` |
| `index` | 全库 RAG 状态盘点、预估、批量建索引与清理 | `pq index run --all --index-mode auto --jsonl` |
| `mineru` | 图表目录、图块读取/导出、解析触发与状态校准 | `pq mineru figure <paperId> --out <filePath> --json` |
| `overview` | 长文档导览查询、预估、生成与导出笔记 | `pq overview get <paperId> --json` |
| `job` | 跨进程异步作业状态、日志与取消 | `pq job status <jobId> --json` |
| `note` | 笔记、文件夹、回收站、修订、反链与索引 | `pq note search "<query>" --fields id,title,updatedAt --json` |
| `annotation` | PDF 高亮/区域批注读写（经 `noteStore`） | `pq annotation list <paperId> --json` |
| `qa` | 侧边栏 QA 会话查询与维护 | `pq qa list --undistilled-only --json` |
| `matrix` | 文献对比矩阵查询、维护与导出 | `pq matrix list --json` |
| `bookmark` | PDF 书签查询与维护 | `pq bookmark list <paperId> --json` |
| `graph` | 引文邻域、图谱汇总、自定义边与作者别名 | `pq graph summary --json` |
| `zotero` | 本机 Zotero 分类/条目/笔记查询与同步 | `pq zotero collections --json` |
| `attachment` | 附件预览/提交、身份排查、历史、候选与改名 | `pq attachment preview --paper-id <paperId> --action attach-translation --source-path <pdfPath> --json` |
| `storage` | 存储占用审计与安全回收 | `pq storage audit --json` |
| `doctor` | 运行时诊断与 PATH/垫片环境体检 | `pq doctor --json` |
| `settings` | 白名单非敏感公开设置读写 | `pq settings get --json` |
| `backup` | 备份估算与无密钥加密备份导出 | `pq backup export --preset daily --password-stdin --json` |
| `view` | 保存视图查询与维护 | `pq view list --json` |

## 省 Token 输出与管道范式

- **结构化格式**：显式传 `--json`（BOM-free 单对象信封）、`--raw`（解包 `data`）、`--jsonl`（流式 `started`/`progress`/`result`/`error`）或 `--format compact`；Agent 环境可设 `PQ_DEFAULT_FORMAT=json` 全局启用结构化输出。
- **字段与 ID 瘦身**：`--fields id,title,year` 投影白名单字段；`--ids-only`（或 `-Q`）仅输出换行 ID，可经管道直连 `--stdin-ids`：
  ```bash
  pq paper search --rag-index-status none --ids-only | pq index run --stdin-ids --jsonl
  ```
- **复杂载荷与媒体安全**：大文本/嵌套对象用 `--input-json @plan.json`、`--input-json -` 或 `--content @card.md`（如 `pq note create --title "<title>" --content @card.md --json`）；`pq mineru figure <paperId> --out <filePath> --json` 默认剥离 Base64 返回 `assetPath` 并写出图片，避免撑爆上下文。

## 会话、热进程 REPL、Preview 续接与异步作业

- **有状态会话**：`pq session use paper <paperId> --json` 绑定上下文指针，后续直接用 `@paper` / `@note` / `@cat` / `@matrix`（如 `pq paper brief @paper --json`、`pq session status --json`）；多 Agent 并行时传 `--session <name>` 隔离会话文件。
- **热进程 REPL**：`pq repl --json` 单次初始化服务复用整段会话，支持非 TTY 管道批处理与 `--fail-fast`。
- **Preview 续接**：先执行 `pq attachment preview --paper-id <paperId> --action attach-translation --source-path <pdfPath> --json`（或 `pq paper preview-delete <paperId> --json`），确认后直接 `pq attachment attach-translated --from-preview last --json` 自动续填令牌与 `requestId`。
- **持久化后台作业**：长耗时任务传 `--async` 落盘 SQLite 并分离执行，跨进程跟进：
  - `pq index run --all --index-mode lexical --async --json`
  - `pq job status <jobId> --json` / `pq job logs <jobId> --tail 50 --json` / `pq job cancel <jobId> --json`

## 退出码与环境排障

| 退出码 | 含义 | 处理建议 |
|---|---|---|
| `0` | 成功 | 读取 `data` |
| `1` | 运行错误 | 查看 `error.code` 与 `error.hint` |
| `2` | 参数或路由错误 | 按 `error.suggestions` 修正或跑 `pq describe paper search --json` |
| `3` | 锁冲突或写保护 | 桌面端运行中按用户授权附 `--allow-parallel`；遇版本冲突先回读重试 |
| `4` | 凭证或密钥受限 | 核查桌面端配置或改用 `--password-stdin` |
| `130` | `SIGINT`/`SIGTERM` 中止 | 已释放租约并清理暂存，可安全续跑 |

- **Windows PATH 遮蔽与双垫片自检**：先跑 `pq doctor env --json` 排查前置无扩展名 `pq` 遮蔽或版本漂移，再查 `pq setup path --status --json` 或执行 `pq setup shim --fix --json` 成对修复 `pq.cmd` + POSIX `pq`（仅操作用户级目录/HKCU）。

## 领域路由与安全红线

- 只读证据核查 → `paperquay-knowledge-search`；文库/索引/附件/存储/备份治理 → `paperquay-library-manage`；笔记/批注/书签/QA → `paperquay-notes`；Zotero 同步 → `paperquay-zotero-sync`；多阶段科研工作流 → `paperquay-research-workflow`。
- **硬底线**：严禁命令行明文 `--password`（加密备份仅用 `--password-stdin` 或 TTY 隐藏输入）；严禁传纯 MCP 参数 `--allow-while-app-running`；始终遵守 `PAPERQUAY_MCP_WRITE=off`、`BACKUP_RESTORE_PENDING`、零明文密钥隔离与写前确认门禁。
