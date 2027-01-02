# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

本版本围绕 **Agent 集成同步治理**、**五层混合级联章节切分引擎**与**长文档导览全链路重构**完成全面升级：

- **Agent 集成：硬链接无损原地同步、外置有界备份与宿主扩展**：
  - Skills 与 MCP 配置备份全面外置至 `<数据目录>/backups/{skills-sync,mcp-config-sync}`（纯 CLI 缺省 `~/.paperquay/backups/skills-sync`，每目标自动保留最近 5 份），不再向 Skills 目录或外部工作区写入 `.bak`/暂存目录。
  - 推出全量可写性预检与「先写后截断」硬链接无损原地更新（失败回滚同样保硬链接），100% 保留 NTFS 硬链接 `ino`/`nlink` 且消除 CLI Junction 瞬态断链与 0-byte 风险；外部共享主仓默认不勾选并展示硬链接/软链拓扑徽标。
  - `paperquay-skill.json` 新增 `contentHash`，解耦技能内容一致性与 App 版本号漂移；扩展 Trae CN 与 T3 Code 宿主发现、多实例分组折叠 UI、语义路径比对防抖动，并补齐 IPC 白名单与既有目录全祖先符号链接防逃逸校验；统一 `scripts/sync-skills.cjs` 与 `scripts/mcp-doctor.cjs` 复用共享核心。
- **五层混合级联章节切分引擎**：
  - 新建锁外流式 `pdfStructureExtractor.cjs` 与 Tier 2 `printedTocParser.cjs`，全链路打通原生 PDF 书签、MinerU 归一化 `bbox`/折行校正单行高 `lineHeight`、`tableBboxes` 与书目 `itemType`。
  - 重构零依赖 `longDocOutline.cjs` 落地 Stage 0 奇偶页眉/水印去噪、Tier 1 垃圾书签门禁（拦截 `.tif` 路径与 `hw000..hw999` 扫描码，三级分级 `FULL / SKELETON / IGNORE` 并守住 `D21`）、Tier 2 印刷目录偏移校准与质量分仲裁、Tier 3 退化层级熔断/视觉聚类/全路径高频样板与表格区去噪/语法角色补全、可选 Tier 4 显式触发滑窗 AI 校准协议与 Tier 5 确定性 `classifySectionSubRole`。
  - 修补 `persistStructureTree` 漏更新 `doc_type` 的缺陷，配合纯 SQLite 后台回填自动修正存量图书与学位论文误标。
- **长文档导览防损坏、独立缓存表与千页长书渐进式体验**：
  - 分离推理预算与 `reasoning_effort` 能力判据，提升默认输出上限（普通 `4096/6144`、推理模型 `6144/8192` 并尊重用户更低预设上限），在 `openAiTransport.cjs` 增加 HTTP 400 `reasoning_effort` 自动降级重试；启用 `finish_reason === 'length'` 截断重试、严格 JSON 对象解析与拒写脏 `'ready'`，并移除最终汇总冗余 `chapters[]` 要求。
  - 落地抗前言劫持四槽预算（前言硬封顶 `<= 12%` / `<= 800 tok`）与按页/Token 均衡 Group-and-Reduce；新增独立缓存表 `rag_node_summary_cache`（支持跨粒度 `rollup_from_cached` 压缩归并、pre-v0.11 只读兼容与 3 条删除清理路径），瘦身 `overview_json` 并统一桌面、MCP 与笔记导出三端水合。
  - 新建 `useLongDocOverviewStore` 按 `documentKey` 托管进度与暂停（跨侧栏 Tab 与跨文献切换保活），修复冷启动空白、`docType` 静默覆写、`详尽` 横幅、重复重新生成入口与 `longDocOverride` 回显；上线 1-call 全书导览、单章/多选按需生成、损坏摘要防御清洗与一键「仅修复损坏项」、站内搜索筛选、显式「AI 校准目录」与章下内联 `noteAnchorBlock` 防重复导出。
- **Windows 并发与高负载加固（0.18.1 / 0.18.2）**：
  - `externalWriteMarker.cjs` 为新建 `.paperquay-external-writes.sqlite` 切换 `PRAGMA journal_mode = WAL` 与写事务增加 `15000 ms` `busy_timeout` 及有界 `SQLITE_BUSY` 退避重试，消除高并发双进程同时建库时的 `database is locked` 竞态。
  - `libraryAttachmentAvailability.cjs` 将 Windows 批量属性探测默认超时放宽至 `45000 ms`，避免高并发负载下冷启动 PowerShell 超过 15 秒导致可用本地 PDF 误降级为 `'checking'`。

> 验证说明：本次发布已完成全量 `.\scripts\Run-Checks.ps1`（`npm audit --omit=dev` 0 漏洞、`eslint --max-warnings 0`、`build` 全 7 套 tsconfig + Vite、`mcp:bundle`、`mcp-doctor --ci` 12/12、`version:check`、默认并行全量 `npm test` 3,625 pass / 0 fail、`graphSimilarityScale` 13/13、`PAPERQUAY_AXE=1 axeAudit` 0 violations、`mineruReaderLayout`、`verify:desktop`、Windows 未压缩打包 `afterPack` 全检、`git diff --check`）、`npm run release:preflight` 及本机真实千页教材只读基准实测。**待用户安装后核验项**：Windows 安装版 `PaperQuay.exe --user-data-dir=<空目录>` 启动、打开论文、导入 PDF、打开笔记、设置页与退出的实机核心回归。

## English

This release applies to Windows x64.

This release delivers a comprehensive overhaul across **Agent Integration Sync Governance**, a **Five-Tier Hybrid Cascade Document Outline Engine**, and **Long-Document Overview Reliability & Progressive UX**:

- **Agent Integration: Hardlink-Preserving In-Place Sync, External Bounded Backups & Host Discovery**:
  - Moved Skills and MCP config backups out of target directories into `<dataDir>/backups/{skills-sync,mcp-config-sync}` (CLI default `~/.paperquay/backups/skills-sync`, bounded to 5 snapshots per target) so `.bak` / staging folders never pollute Skills repos or external workspaces.
  - Replaced directory swaps with full recursive writability pre-checks and write-before-truncate in-place updates (`writeFileInPlacePreservingHardlink`, including in-place rollback), preserving NTFS hardlink `ino`/`nlink` with zero 0-byte or junction `ENOENT` windows. Shared canonical repos default unchecked with topology badges.
  - Added `contentHash` to `paperquay-skill.json` decoupling content sync from app version bumps; added Trae CN and T3 Code host discovery, collapsible family grouping, semantic path equivalence, ancestor symlink escape protection with IPC `allowedRoots`, and unified `sync-skills.cjs` / `mcp-doctor.cjs` onto shared diagnostics.
- **Five-Tier Hybrid Cascade Document Outline Engine**:
  - Added pre-lock streaming `pdfStructureExtractor.cjs` and Tier 2 `printedTocParser.cjs`, plumbing native PDF bookmarks, MinerU normalized `bbox`/wrap-corrected `lineHeight`, `tableBboxes`, and bibliographic `itemType` end to end outside `withPaperRagLock`.
  - Upgraded zero-dependency `longDocOutline.cjs` with Stage 0 running-header/watermark denoising, Tier 1 junk-bookmark gate (`FULL / SKELETON / IGNORE` blocking `.tif` paths and `hw*` scan codes while preserving `D21`), Tier 2 printed TOC offset calibration & quality-score arbitration, Tier 3 degenerate-level breaker / 1D line-height clustering / full-path denoising / table & TOC exclusion / grammar-role fixes, optional Tier 4 sliding-window AI calibration helpers, Tier 5 deterministic `classifySectionSubRole`, and `persistStructureTree` `doc_type` self-healing.
- **Long-Document Overview Corruption Prevention, Summary Cache & Progressive UX**:
  - Split reasoning output budget vs `reasoning_effort` predicates (`4096/6144` normal, `6144/8192` reasoning, clamping to lower user presets), added HTTP 400 `reasoning_effort` auto-downgrade in `openAiTransport.cjs`, enforced `finish_reason === 'length'` retries + strict JSON object parsing (never writing broken `{...` / bare arrays as `'ready'`), and dropped redundant `chapters[]` from document-level synthesis.
  - Introduced a 4-slot anti-front-matter document synthesis budget (`<= 12%` / `<= 800 tok` preface cap), page/token-weighted Group-and-Reduce, independent `rag_node_summary_cache` table (cross-granularity `rollup_from_cached`, pre-v0.11 RO safety, 3 delete cleanup paths), slim `overview_json` with unified 3-way hydration, and deduplicated inline `noteAnchorBlock` exports.
  - Lifted overview progress & pause state into `useLongDocOverviewStore` (surviving tab & paper switches while clearing stale revision snapshots), fixed cold-start auto-load, `docType` overwrite (`docTypeTouchedRef`), `detailed` banner, deduplicated confirm-gated regenerate, and added 1-call executive overview, per-chapter/batch synthesis, defensive corruption rendering + one-click surgical repair, search/filter, and opt-in AI TOC calibration.
- **Windows Concurrency & High-Load Hardening (0.18.1 / 0.18.2)**:
  - Raised `externalWriteMarker.cjs` `busy_timeout` to `15000 ms` and added bounded jittered `SQLITE_BUSY` retries around `PRAGMA journal_mode = WAL` and write transactions so simultaneous child writers on a brand-new marker database never fail with `database is locked`.
  - Raised `libraryAttachmentAvailability.cjs` default Win32 attribute batch probe timeout to `45000 ms` so cold PowerShell startup under heavy multi-process load never misclassifies available local PDFs as `'checking'`.
