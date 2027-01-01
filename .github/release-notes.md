# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

本版本带来全新学术严谨风视觉体系与品牌图标、设置中心「Agent 集成」重构、逐块 AI 视觉重析并发与预算升级、全栈数据安全与恢复状态机深度加固，以及 Phase 5 架构去债：

- **学术视觉重塑（牛津典藏蓝）与全新品牌图标**：
  - 全局浅/深双主题升级为**牛津典藏蓝（Oxford Archival Navy）**（冷宣纸 `#f8f9fb` + 牛津蓝 `#1e3a6e` + 典藏赭告警色 `#854d0e`；深色冷石板底色 + `#8ec2ff` 主色），阅读正文满足 WCAG AAA，其余语义与辅助文本满足 WCAG AA；同步升级 `HtmlAnswerFrame`、知识图谱与 PDF 批注色板。
  - 启用全新「典藏泊岸」品牌图标（矢量源 `public/icon.svg`、`512×512` `public/icon.png` 及 7 帧 16–256px `public/icon.ico`）。
- **设置中心「Agent 集成」重构与策略安全**：
  - 界面重组为顶部健康总览条（新增分层实时自检 `mcp_run_health_probe`：环境/Node、MCP 协议握手、数据库/向量可达性）+ 4 张设置卡片（写入安全与启动策略、外部 MCP 客户端批量同步与 diff 预览、pq CLI/PATH 治理、内置与自定义 Skills 目录）。
  - 已安装未接入客户端默认不勾选且空选零写入；预览与正式写入共享代次锁与指纹校验；`env-free` 模式严格收缩托管键并完整支持 Codex TOML 点号/引号/子表 env，保留 `PAPERQUAY_MCP_WRITE=off`、`enabled` 等用户字段；支持手动添加/移除自定义 Skills 目录。
- **窄窗工具栏防挤压 & 逐块 AI 视觉重析并发升级**：
  - 修复非最大化/窄窗工具栏图标挤压与容器查询断点偏移 24px 问题，通过隔离 Electron 24 组（2 语言 × 2 状态 × 6 断点 `479–800 px`）硬断言几何验收。
  - 逐块 AI 视觉重析放开批次档位（`20 / 50 / 100 / 200 / 全部`）与并发上限（`1..16`，默认 `3`），新增 1500 ms 独立定时落盘、结构化 429/`Retry-After` AIMD 退避与严格 24 MiB 裁剪预算调度；设置页开放 `ragEmbeddingConcurrency`、提升 `overviewConcurrency` 上限至 `6`；PDF 质量巡检升级为 3-worker 并发池与支持 >500 篇的三层断点续传。
- **全栈数据安全、Vault 保护、引用闭环与 Phase 5 架构去债**：
  - 备份恢复状态机全面加固（启动先于桌面运行标记、强退同步关库、`pending.json` 损坏/悬空符号链接/`ENOTDIR`/非目录父路径严格 fail-closed、`import`/`rollback` 双向身份强校验、发布后目录 `sync()` 失败原子撤回或保现场恢复）；统一三处 SQLite 事务化快照替换。
  - Obsidian Vault Stage 2/3 严格按 `ENOENT` 判缺失，拒绝删除符号链接/非文件，删除前复验内容哈希与 `noteId` 保护外部并发编辑，防护 Windows 大小写重命名自删。
  - 闭合笔记/批注附件来源身份与 `[N1]`/`[ANN1]` 引用跳转防错页；加固 RAG 写屏障超时隔离与关闭竞态、SSE 心跳组合帧、外壳滚动锁与 RetainPDF 集成边界。
  - 完成 Phase 5 架构去债：4 个超大前端文件零破坏拆解（门面 8,220→3,620 行）、105 工具纯静态 SSOT 操作目录重构、切断 `server.cjs`/`cli.cjs` 的 `backupImport.cjs` 与 `ragWorker.cjs` 的 `adm-zip` 死链及按 domain 懒加载。

> 验证说明：本次发布已完成 `version:check`、`npm audit --omit=dev`、`git diff --check`、`eslint --max-warnings 0`、`build`（7 套 tsconfig + Vite）、`mcp:bundle`、`mcp-doctor --ci`（12/12）、`release:preflight`、全量默认并行 `npm test`（3,506 项通过 / 0 失败 / 14 跳过）、隔离 Electron 无障碍 48 视图 + 24 组硬断言 CDP 几何验收、`verify:desktop` 8/8 离线桌面旅程，以及连续 8 轮独立只读 Codex 红队复审（最终结论 `PASS：0 P0 / 0 P1 / 0 P2`）。**待用户安装后核验项**：Windows 安装版实机启动/打开论文/导入 PDF/打开笔记/设置页/退出核心回归、备份包导出导入实机 smoke，以及 16–256px 桌面/任务栏图标清晰度目视核验。

## English

This release applies to Windows x64.

This release introduces the Oxford Archival Navy academic visual system and refreshed brand icon, overhauls Settings into **Agent Integration**, upgrades block-level AI visual reparse concurrency and memory budgeting, hardens backup/Vault/SQLite data safety across 8 rounds of independent red-team review, and completes Phase 5 architectural debt cleanup:

- **Academic Visual Overhaul & Brand Icon**:
  - Updated light/dark themes to **Oxford Archival Navy** (WCAG AAA reading body, WCAG AA UI/secondary text, `>= 30.2°` hue separation across semantic accents), including `HtmlAnswerFrame`, knowledge graph, and PDF annotation palettes.
  - Added vector icon source `public/icon.svg` and `scripts/build-icons.cjs` generating `public/icon.png` (512×512) and 7-frame `public/icon.ico` (16–256px).
- **Settings "Agent Integration" & Policy Safety**:
  - Reorganized MCP/CLI/Skills into a top health strip (with layered `mcp_run_health_probe` checking runtime/Node, MCP handshake, and SQLite/sqlite-vec reachability) plus 4 structured cards, diff preview with generation/fingerprint locking, explicit empty-selection zero-write, custom Skills directories (`mcpCustomSkillDirs`), narrow managed env keys for `env-free`, and full Codex TOML dotted/quoted/sub-table env preservation.
- **Narrow-Window Toolbar Fix & Block Visual Reparse Concurrency**:
  - Fixed narrow-window toolbar icon squashing and 24px container-query padding offset (verified via 24 hard-asserted Electron CDP geometry checks across 2 locales × 2 states × 6 breakpoints).
  - Expanded block AI visual reparse batch sizes (`20 / 50 / 100 / 200 / all`) and concurrency (`1..16`, default `3`) with 1500 ms incremental flushes, structured 429/`Retry-After` AIMD backoff, strict 24 MiB page-crop budgeting, `ragEmbeddingConcurrency`, `overviewConcurrency` up to `6`, and 3-worker resumable PDF quality inspection for >500 papers.
- **Data Safety, Vault/Citation Hardening & Phase 5 Architecture Refactor**:
  - Hardened backup restore state machine (`applyStartupRestore` before desktop marker, synchronous force-quit DB close, strict fail-closed on unreadable/corrupt/dangling-symlink/`ENOTDIR`/non-directory `pending.json`, verified `import`/`rollback` directory identity, atomic publish-sync retraction, unified `sqliteSnapshotReplace.cjs`).
  - Hardened Obsidian Vault Stage 2/3 (strict `ENOENT`, symlink/non-file removal refusal, pre-unlink hash & `noteId` revalidation, Windows case-rename protection), note/annotation citation source identity, RAG write-barrier timeout & close isolation, and SSE keepalive frames.
  - Completed Phase 5: zero-breaking split of 4 oversized frontend files (8,220 → 3,620 facade lines), static 105-tool SSOT operations catalog (`electron/core/operations/*`), lazy-loaded MCP domains, and bundle dead-link removal (`backupImport.cjs` removed from MCP/CLI bundles; `adm-zip` removed from `ragWorker.cjs`).
