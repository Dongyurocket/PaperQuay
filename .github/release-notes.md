# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

本版本参考 `HKUDS/CLI-Anything` 架构范式，将 `pq` CLI 全面升级为 **Agent-Native CLI v2**，同时保持与 105 个 MCP 工具单核心零漂移：

- **P0 缺陷清零与单核心收口**：
  - 修复 `pq paper import` 位置参数（`filePaths` -> `paths`）并补齐 `zotero notes <itemKey>`、`mineru figure <paperId> [blockId]` 等 13 项位置参数；修复数组参数逗号切分破坏含逗号学术 PDF 路径的问题；支持可空参数 `null` / `--clear-*`。
  - 修复 `pq mineru figure` 默认倾倒多 MB Base64 的问题：CLI 默认返回受管 `assetPath` 并剥离 Base64，新增 `--out <file>` 导出图片与 `--include-base64`。
  - 收口全部 16 份领域 `*_OPERATION_DEFINITIONS` 零漂移，统一经 `guardWriteOperation` 执行写护栏。
- **冷启动瘦身、12/12 真流式进度与跨进程 `--async`**：
  - `mineruCommands.cjs` 懒加载 `pdfSplitter.cjs`（解除 `pdf-lib` 启动预载），`pq --version` 冷启动降至 ~35ms；全部 12 个 `supportsJsonl` 领域处理器接通真实 `onProgress` 与 `AbortSignal`。
  - 新增 SQLite 持久化作业表 `cli_async_jobs` + detached 子进程 Worker，彻底打通独立 CLI 下的 `--async` 后台执行与 `pq job status / cancel / logs` 跨进程管理。
- **自描述、紧凑输出、有状态 `pq session` 与热进程 `pq repl`**：
  - 新增 100% 静态 `pq describe / schema --json` 并清洗全部 61 处 `--help` MCP 工具名泄漏；支持 `--format table|compact|json|jsonl|raw`、`PQ_DEFAULT_FORMAT`、`--fields`、`--ids-only`、`--raw`、`--input-json -`、`@file`、`--stdin-ids` 及共享错误自愈提示与拼写建议。
  - 新增原子持久化会话 `pq session`（`@paper` / `@note` / `@cat` / `@matrix` 上下文别名）、常驻热进程 `pq repl`（交互 + 管道 NDJSON 批处理）与 `--from-preview last` 预览令牌无缝续接。
- **Windows PATH 遮蔽根治与 CLI-First Skills 生态**：
  - 新增 `pq doctor env --json`、`pq setup path|shim` 与设置页一键按钮，自动检测并修复前置目录无扩展名 `pq` 垫片在 PowerShell/pwsh 7 下遮蔽 `pq.cmd` 的问题，成对维护受管 `pq.cmd` + POSIX `pq`；`afterPack` 强制校验 `cli.cjs` 与包装器。
  - 新增总控 `skills/paperquay-cli/SKILL.md`，升级 5 个领域 Skill + 13 份参考文档与 `manifest.yaml`，落地全量 `pq` 文档命令自动真解析门禁与 4 层真后端测试矩阵。

> 验证说明：本次发布已完成 `version:check`、`npm audit --omit=dev`、`lint`、`build`（7 套 tsconfig + Vite）、`mcp:bundle`、`mcp-doctor --ci`、`release:preflight`、全仓默认并发 `npm test`（3292 项测试 0 失败，含 4 层 CLI 真后端 E2E 与打包 `cli.cjs` 跨目录子进程测试），以及 GitHub Actions 构建与 Windows 升级校验；安装版交互式真机验收由用户安装后核对。

## English

This release applies to Windows x64.

Inspired by `HKUDS/CLI-Anything`, this release upgrades `pq` into an **Agent-Native CLI v2** sharing a single zero-drift Operation Catalog with all 105 MCP tools:

- **P0 Fixes & Single-Core Consolidation**:
  - Fixed `pq paper import` positional binding (`filePaths` -> `paths`) and added 13 intuitive positionals (`zotero notes <itemKey>`, `mineru figure <paperId> [blockId]`, etc.); prevented comma-splitting from corrupting file paths containing commas (`Smith, 2024.pdf`); added `null` / `--clear-*` nullable coercion.
  - Fixed `pq mineru figure` raw base64 dumps: CLI now returns managed `assetPath` with base64 omitted by default, plus `--out <file>` export and opt-in `--include-base64`.
  - Reconciled all 16 domain `*_OPERATION_DEFINITIONS` to zero `operationId`/path drift and unified write-guard enforcement across all write operations.
- **Lazy Cold Start, 12/12 Real Streaming & Cross-Process `--async`**:
  - Lazy-loaded `pdfSplitter.cjs`/`pdf-lib` and `PaperQuayKnowledgeService`, cutting cold start to ~35ms; wired real `onProgress` and `AbortSignal` across all 12 `supportsJsonl` domain handlers.
  - Added persistent SQLite `cli_async_jobs` + detached background worker so standalone CLI `--async` jobs and `pq job status / cancel / logs` work reliably across processes.
- **Static Introspection, Output Ergonomics, Stateful `pq session` & Warm `pq repl`**:
  - Added 100% static `pq describe / schema --json`, scrubbed all 61 MCP tool-name leaks from CLI `--help`, added `--format`, `PQ_DEFAULT_FORMAT`, `--fields`, `--ids-only`, `--raw`, `--input-json -`, `@file`, `--stdin-ids`, and shared recovery hints with Levenshtein suggestions.
  - Added atomic `.cli-sessions/` context pointers (`@paper`, `@note`, `@cat`, `@matrix`), warm-process `pq repl` (interactive + piped NDJSON batch), and `--from-preview last` token continuation.
- **Windows PATH Shadowing Fix & CLI-First Skills Ecosystem**:
  - Added `pq doctor env --json`, `pq setup path|shim`, and one-click Desktop Settings controls to detect and repair Windows PATH shadowing (e.g., extensionless POSIX `pq` shims shadowing `pq.cmd` in PowerShell/pwsh 7) with paired managed shims; enforced `cli.cjs` and wrapper checks in `afterPack`.
  - Added `skills/paperquay-cli/SKILL.md`, upgraded all 5 domain skills + 13 reference docs + `manifest.yaml` with automated CLI command parser contract tests, and added a 4-layer zero-mock real-backend E2E & bundled subprocess test suite.
