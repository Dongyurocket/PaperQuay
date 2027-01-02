# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

本版本围绕**长文档导览与章节卡片系统**完成 7 大模块全面升级，彻底解决历史旧索引缺大纲树报错与脏写入问题，推出最高 **32 并发自适应 DAG 调度引擎**与**三档粒度章节卡片规划器**：

- **历史旧索引大纲自愈与零脏写入守卫**：
  - 新增共享物理来源三级防遮蔽解析与纯只读内存大纲派生（`structureRecovery.cjs`），桌面端与 MCP 估算历史缺树旧索引时返回准确非零节点且**零写库、零迁移**；生成前通过 `barrier.writeDerived` + 事务内 CAS 自动物化一次并清理历史空错误占位，后台通过单飞代次守卫与复合游标零启动阻塞异步回填全库。
  - 修复 Phase 2 `finalizeDocumentIndex` 覆写降级 Phase 1 高精度 `pdf_outline`/`mineru_headings` 与摘要的缺陷；建立 `runningPersisted` 门禁与正文非空预检，阻断前置失败、取消与来源漂移污染导览状态；前端补齐 5 入口空节点防御、估算竞态防护与 IPC 错误信息净化。
- **最高 32 并发自适应 DAG 调度与批量落盘**：
  - `overviewConcurrency` 统一扩展至 **1–32**（默认 3），新增低推理强度开关（`overviewLowReasoning`）与节点/全文输出预算上限；调度器集成慢启动爬坡、429/503 同轮单次减半 AIMD 共享冷却、唯一有限重试、LPT 长任务优先与严格 `committed` 解锁五态 DAG（72 节点压测 `1 → 32` 并发墙钟提速约 `9.4×`）。
  - 新增同事务批量摘要落盘（`saveNodeSummariesBatch` 含 FTS、`agent_run_events` 与结构/来源指纹围栏）、修复 64 分块提前截断分页缺陷（`stoppedByTokenCap`）、封顶章节读取并发 `<= 6`（HTTP 前释放）与零 TTL 同批来源校验，MCP 多篇批量严格跨文献串行。
- **章节卡片规划器、大纲语法修复与全端一致读取**：
  - 增强 `longDocOutline.cjs` 大纲编号语法（IEEE/AIAA 罗马/字母/数字层级、中文多级与 `（1）` 嵌套、例题/习题/定理防漂浮、装饰标题清洗与非空无套娃分片）。
  - 新增 `overviewPlanner.cjs` 三档粒度（`精简 / 标准 / 详尽`）规划与确定性指纹（`rag_nodes.summary_input_fingerprint`），支持空节点跳过、预算门控同父微节合并（精确 `selected_nodes`/`direct_only` 读取防排除内容泄漏）、单子父节点直通、合成父节点有界直属正文读取，以及超长文档多层 Group-and-Reduce 分组检查点断点续跑（冷重启零重复计费）。
  - 新增显式零 Embedding 刷新命令 `rag_refresh_document_structure`（防降级原生 PDF 目录、按分块内容指纹继承未变摘要、隔离旧 `staleOverview` 直至新导览完成）；确认卡片新增可折叠章节划分预览、三档粒度切换、一键刷新、实时并发遥测与小节/合并标题跳转；桌面、MCP 与笔记导出全端读取一致。

> 验证说明：本次发布已完成 3 轮独立只读 Codex Medium 复审（最终结论 `PASS: 0 P0 / 0 P1 / 0 P2`）、新增 4 组专项回归套件（A01–A20 / B01–B18 / C01–C14 / D01–D27）与既有回归更新、`version:check`、`npm audit --omit=dev`、`git diff --check`、`eslint --max-warnings 0`、`build`（7 套 tsconfig + Vite）、`mcp:bundle`、`mcp-doctor --ci`、`release:preflight` 与全量默认并行 `npm test`。**待用户安装后核验项**：Windows 安装版 `PaperQuay.exe --user-data-dir=<空目录>` 启动、打开论文、导入 PDF、打开笔记、设置页与退出的实机核心回归。

## English

This release applies to Windows x64.

This release delivers a 7-module overhaul of the **Long-Document Overview & Chapter Card Engine**, eliminating legacy missing-outline errors and dirty writes, introducing an adaptive **up-to-32-concurrency DAG scheduler**, and adding a **3-tier chapter card planner** with pre-flight preview and zero-embedding structure refresh:

- **Legacy Index Outline Self-Healing & Zero-Dirty-Write Guards**:
  - Added shared 3-tier anti-shadowing physical source resolution and pure read-only in-memory outline derivation (`structureRecovery.cjs`) so both Desktop and MCP estimate legacy indices without `rag_nodes` accurately with zero DB writes or migrations. Generation materializes structures once via `barrier.writeDerived` + in-transaction CAS, while single-flight generation-guarded background cursor backfill heals existing libraries without blocking startup.
  - Fixed Phase 2 `finalizeDocumentIndex` downgrading Phase 1 `pdf_outline`/`mineru_headings` trees; added `runningPersisted` gating, non-empty body probes, 5-entry UI empty-node guards, estimate race protection, and IPC error prefix stripping.
- **Up to 32-Concurrency Adaptive DAG Scheduler & Batched Persistence**:
  - Expanded `overviewConcurrency` across settings, IPC, MCP, and UI to **1–32** (default 3) alongside `overviewLowReasoning` and capped per-call output budgets. Added slow-start ramp, single-halving-per-epoch 429/503 AIMD with shared cooldown, single-owner bounded retries, LPT scheduling, and commit-gated 5-state DAG unlocking (~9.4× wall-time speedup on 72-node benchmark from concurrency 1 to 32).
  - Added transactional `saveNodeSummariesBatch` (summaries + FTS + `agent_run_events` with source/structure fingerprint fencing), fixed 64-chunk premature pagination truncation (`stoppedByTokenCap`), capped section-read concurrency at `<= 6` (released prior to HTTP), coalesced zero-TTL per-batch source checks, and enforced strictly serial cross-paper execution for MCP batches.
- **Chapter Card Planner, Outline Grammar Fixes & Cross-Surface Read Consistency**:
  - Upgraded zero-dependency `longDocOutline.cjs` for IEEE/AIAA Roman/letter/numeric hierarchies, Chinese multi-level & `(1)` nesting, example/exercise/theorem anti-floating, spaced decorative heading cleanup, and non-empty non-nested leaf subdivision.
  - Added `overviewPlanner.cjs` with `compact` / `standard` / `detailed` granularities, `rag_nodes.summary_input_fingerprint` caching (including `docType` provenance tracking across retries and refreshes), empty-node skipping, budget-gated micro-leaf merging (`selected_nodes`/`direct_only` reading without leaking excluded descendants), single-child parent passthrough, bounded direct-text reading for synthesis parents, and checkpointed multi-level Group-and-Reduce with zero duplicate billing across cold pause/resume.
  - Added explicit zero-embedding `rag_refresh_document_structure` (with native `pdf_outline` anti-downgrade, chunk-fingerprint summary inheritance, and `staleOverview` isolation until regeneration commits), pre-flight chapter plan preview, granularity switcher, live scheduler telemetry, expandable subsections, and consistent chapter card reads across Desktop, MCP, and note export.
