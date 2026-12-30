# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

- **修复 PDF 自动解析与批量解析失效**：全库自动解析、设置页批量解析与批量概览不再局限于已打开阅读标签页；打通本地导入、拖拽与 Zotero 同步的自动解析队列及在途续扫；在文献库多选栏新增「批量 MinerU 解析」并支持即时取消在途解析；修复长文档（>200 页或 >2 MiB）`deliveredByPath: true` 必败与二次 OCR 重试问题；补齐错误与完成状态反馈，后台解析热刷新不切走正在阅读的 RetainPDF 译版。
- **全仓同类缺陷治理**：修复缓存图片全库修复假成功、设置页 RAG 候选快照冻结、`ragAutoIndexAfterParse` 双向漂移、附件变更预览 4 重缺陷、替换重建漏传 `extractDir`、`mineruReferenceExtractor` `ENOENT`（连带修复对比矩阵抽取）、`preserveOriginalPath` 死开关、笔记 Vault 自动同步被懒挂载阻断，以及外部删除笔记保护未保存脏草稿（支持另存为新笔记/导出草稿/丢弃）。
- **MCP 全面补齐至 105 工具 + 新增 `pq` CLI 单核心双入口**：抽出共享纯 Node 双阶段全文索引引擎（支持 `auto` 词法+向量、纯本地零费用 `lexical` 与 `hybrid`），MCP 从 65 升级至 **105 工具（52 只读 / 53 写入）** 与 **5 个 Resources/Templates**，覆盖批量全文索引、MinerU 解析、长文档概览、笔记治理/批注/QA 写入、对比矩阵、PDF 书签、存储审计回收、查重合并、引文提取、非密钥设置读写与零密钥加密备份导出；新增共享同一核心的 **`pq` CLI**（`--json` / `--jsonl` 流式进度 / Windows `pq.cmd` 可选加入当前用户 PATH）。
- **自主并行写开关与两大安全底线**：新增可选 `PAPERQUAY_MCP_ALLOW_PARALLEL=1` / 设置页「允许外部 Agent 直接并行写入」开关与跨进程 SQLite 租约+fencing；全程经 `mcpSecretGuard` 严守零明文密钥读取/暴露/端点外泄与数据库物理安全底线。
- **安装包内置 Skills 与设置页一键同步**：安装包随附 `resources/paperquay-skills` 与 `pq.cmd`；设置页支持巡检外部客户端配置与 Skills 版本漂移，并提供逐目标原子一键同步（写前自动生成 `.bak` 备份）。

> 验证说明：源码与打包门禁（`Run-Checks.ps1`、`mcp-doctor --ci`、3,226 项单测、打包态 `ELECTRON_RUN_AS_NODE=1` 中文 PDF 词法索引与检索冒烟、`verify:desktop` 离线桌面旅程、Windows `win-unpacked` `afterPack` 与 GitHub Actions 安装/升级检查）均已纳入发布验证；安装版交互式真机验收可由用户安装后核对。

## English

This release applies to Windows x64.

- **Fixed PDF Auto-Parse & Batch Parse**: Full-library auto-parse, settings batch MinerU parse, and batch overview generation no longer scan only open reader tabs; wired local/drag-drop/Zotero import events with in-flight continuation, added multi-select Batch MinerU Parse with real in-flight cancellation, fixed `deliveredByPath: true` for long PDFs (>200 pages or >2 MiB) to stop failed double OCR retries, restored toast/progress error visibility, and preserved active RetainPDF translated views during background cache refresh.
- **Sibling Defect Sweep**: Fixed cache image repair false success, frozen Settings RAG snapshot, bidirectional `ragAutoIndexAfterParse` drift, 4 stacked bugs in `pdfAttachmentLifecycle` impact preview, missing `extractDir` in attachment rebuild, `mineruReferenceExtractor` `ENOENT` (unblocking Comparison Matrix extraction), dead `preserveOriginalPath` toggle, lazy-mounted Vault auto-sync, and dirty-draft protection when an open note is deleted externally.
- **105 MCP Tools + Unified `pq` CLI (Single Core, Dual Frontends)**: Extracted a shared pure-Node two-stage indexing engine (`auto` lexical+vector, local zero-cost `lexical`, and `hybrid`), expanded MCP from 65 to **105 tools (52 read-only / 53 write)** and **5 Resources/Templates**, and added the shared-core **`pq` CLI** (`--json`, streaming `--jsonl`, Windows `pq.cmd` with opt-in HKCU PATH).
- **Opt-In Autonomous Parallel Writes & Dual Safety Floor**: Added `PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite` with cross-process SQLite leases and fencing tokens while strictly enforcing zero plaintext secret access/exfiltration (`mcpSecretGuard`) and database/filesystem physical integrity.
- **Bundled Skills & One-Click Sync**: Bundled `skills/` and CLI wrappers in the installer, upgraded the MCP settings panel with client/skills drift diagnostics and per-target atomic one-click sync (with `.bak` backups).
