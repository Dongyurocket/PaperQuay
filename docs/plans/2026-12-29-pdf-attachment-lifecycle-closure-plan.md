# PaperQuay PDF 附件生命周期收口与验收计划

**版本 2.1 · 2026-12-29 · 基于代码实态核查与依赖排雷的可直接执行工程收口与阶段签收计划**

## 1. 执行定位、范围边界与不可违背铁律

### 1.1 与原计划的关系

本计划承接 [原文 PDF 更换、移除、切换与版本管理实施计划](2026-12-28-pdf-attachment-lifecycle-plan.md)：

- **2026-12-28 原计划**：继续作为产品范围、用户交互语义与 B1–B10 业务验收的权威基准。
- **本 v2.1 收口计划**：基于当前 `C:\dev\PaperQuay` 代码实态审计结果，固化 **10 项已核实 P0 缺陷（P0-1..P0-10）**、P1/P2 剩余缺口、**5 项冻结共享契约**、**无文件冲突的双波次并行轨道（Wave 1 / Wave 2）**、确定性本地夹具、Windows CDP/打包实机手册及 Go/No-Go 签收机制，供新会话或 `/swarm` 团队零歧义端到端执行。

执行原则：**先完成 Gate 0 契约冻结与 Stage A（P0 安全、来源隔离与恢复收口），通过 P0 快速门禁后再推进 Stage B（桌面/MCP/打包实机验收）与 Stage C/D（P1/P2 缺口收口）**。

### 1.2 核心不变量与明确非目标（Hard Invariants & Non-Goals）

以下红线贯穿 B1–B10 全阶段，违反任意一条立即阻断签收：

1. **文献身份唯一**：所有附件操作始终沿用原 `paperId` 与文献级关系（分类、标签、收藏、引用、笔记、摘录、QA）。严禁将附件更换或删除映射为 `delete_papers`、删后重建或按 DOI 合并。
2. **数据库增量写守卫**：文献元数据写入仅允许增量 SQL 与 `ON CONFLICT (id) DO UPDATE`，**严禁 `INSERT OR REPLACE`**（会级联删除子表并破坏历史绑定与锚点）。
3. **笔记锚点保真（ADR-0002）**：任何笔记或定位迁移操作必须完整保留既有 `paperquay://anchor/<id>` 与 `noteAnchorBlock`；定位迁移仅追加新映射，绝不覆写历史锚点或原坐标。
4. **安全默认值与显式边界**：导入新附件默认复制（外链需显式选择）；移除默认解除关联并保留文件（`deleteFile=false`）；替换默认保留旧磁盘文件；解析与重建默认关闭（`rebuild=false`）；自动识别仅给建议。
5. **交互与文件保护禁止项**：
   - 角色互换与单向改角色**绝不隐式触发磁盘文件改名**。
   - 文献列表多选右键**禁止提供无预览的批量替换或批量删除**。
   - 普通译版**绝不自动提升为原文**。
   - 8 页含额外首页样本仅提示警告并支持核对末页，**禁止自动裁页**。
   - 阅读器存在未保存 PDF 批注时，更换/切换前必须拦截（先保存或由用户取消）。
6. **备份优先于日志恢复**：应用重启时若存在待恢复备份，**优先执行产品备份恢复流程**，再按恢复后库身份核对操作日志；待恢复备份期间一律拒绝 MCP 写入。
7. **真实数据零接触**：严禁读写 `%APPDATA%\PaperQuay`；所有桌面测试、CDP、MCP doctor、打包产物和备份测试全部隔离在 `.tmp-work/<runId>/`。
8. **外部零副作用**：不触发真实付费模型、云端 OCR、自动下载或自动换版；未经用户明确要求，不执行 `npm run skills:sync`、不改写仓库外配置、不执行任何 Git 写操作（`commit` / `checkout` / `reset` / `push`）。

---

## 2. 已核实工作区基线、完整风险矩阵与仓库工程棘轮

### 2.1 工作区实态基线（执行前必须复核）

| 检查项 | 已核实实态（2026-12-29） | 执行约束 |
|---|---|---|
| Git 状态 | 分支 `main`，`HEAD=95274d5`（`v0.11.0`，基线为 MCP 49 工具）。工作树存在 **138 项未提交变更（`96 M / 42 ??`）**，`git diff --check` 退出 `0`（~68 文件有 CRLF/LF 提示）。 | **禁止 reset、stash 或覆盖既有工作**；开始前记录 `git status --short` 快照。 |
| 残留临时目录 | 存在历史临时目录：`.tmp-work/`（`b5-details-9c2741`、`lifecycle`、`mcp-b67-79af1`）、`.tmp-test/`（`b6-eval-corpus-*`）、`.tmp-audit/`。 | 新运行统一隔离在 `.tmp-work/<runId>/`；最终交付前按 §7.3 彻底清理。 |
| 历史回归基线 | 既有日志曾通过 `lint` / `build` / `test`（3001 项：2987 通过、0 失败、14 跳过），Node 运行时为 `v24.22.3`（原生运行 `.ts`/`.mjs`）。 | 仅作历史参考；所有门禁必须在改动收口后重新执行并取新证据。 |
| MCP 注册表与包 | `electron/mcp/mcpTools.cjs` 注册 **65 工具（32 RO / 33 write）**、`v0.11.0`、4 Resources/Templates、7 Prompts。`packaging/mcp/bundle-manifest.json` 匹配（`schemaVersion: 2`，115 inputs，65 tools）。`node scripts/mcp-doctor.cjs --ci` 为 **9 pass / 0 warn / 0 fail**。 | 修改 MCP 工具或后端依赖后必须重新执行 `npm run mcp:bundle` 与 `--ci` 校验。 |
| 本地 `mcp:doctor` 风险 | `electron/mcp/domains/shared.cjs:139-174`（`resolveDefaultDataDir`）未设 `PAPERQUAY_DATA_DIR` 时直接读取 `%APPDATA%\PaperQuay`！隔离探针跑通为 `11 pass / 4 warn / 0 fail`。本机 Antigravity / Claude Code / Codex 客户端配置仍报告已安装 `v0.11.0 / 49 tools`。 | **严禁裸跑 `npm run mcp:doctor`**，必须显式传入 `$env:PAPERQUAY_DATA_DIR`。本机 49 工具客户端配置记为非阻断外部差异。 |
| `skills:check` 漂移 | 当前退出码 `1`。`scripts/sync-skills.cjs:258-308`（`hasPendingDocumentation`）仅豁免纯追加 `SKILL.md` 变更，而 `skills/paperquay-library-manage/SKILL.md` 有 `4+, 1-`；导致 `C:\dev\skills`（3 过期 + 2 版本差异）与 `C:\Users\yusen\.agent-skills-canonical`（1 过期 + 4 缺元数据）报漂移。 | 不静默改写外部目录；可用 `node scripts/sync-skills.cjs --check --target=.tmp-work/<runId>/skills-probe` 单独检验脚本健康度。 |

### 2.2 P0 阻断缺陷全清单（P0-1..P0-10）

原 v1.0 计划列出的 6 项 P0 均已按代码行号逐一核实（其中 P0-5 修正了桌面重建入口事实），并在深度审计中新发现 **4 项严重 P0（P0-7..P0-10）**：

| 编号 | 归属 | 代码实态与行号证据 | 风险影响 |
|---|---|---|---|
| **P0-1** | A1/B1 + A4/B4 | `electron/backend/pdfAttachmentStore.cjs:29-35`（`migratePdfSources`）用 `LIMIT 1` 静默挑出 1 份主原文，未持久化歧义状态；`createSourceWriter:71-90` 与 `createSnapshotGuard:100-114` 不拦截多 `kind='pdf'`；全部通用保存（`electron/backend/libraryDatabaseStore.cjs:2548,2593,2620,3102` 及 `electron/backend/libraryCommands.cjs` / `electron/backend/libraryCategories.cjs` / `electron/backend/libraryAttachments.cjs` / `electron/backend/libraryMetadata.cjs` / `electron/backend/retainPdfIntegration.cjs` / `electron/mcp/domains/papersWrite.cjs` / `electron/mcp/domains/papersBatchWrite.cjs` / `electron/mcp/domains/zotero.cjs`）与 RAG 屏障（`electron/backend/rag/sourceBarrier.cjs:10-44,115-186`、`electron/mcp/knowledgeMcpService.cjs:157-179`、`electron/mcp/domains/shared.cjs:405-419`）均不检查持久化歧义或 `>1 kind='pdf'`。 | 模糊多原文旧库被静默当作确定主来源写入与检索，B1/B4 不可签收。 |
| **P0-2** | A3/B3 | `electron/backend/pdfAttachmentLifecycle.cjs:411` 把含 `storedPath`/`originalPath` 的完整 `plan.attachments` 写入 `pdf_change_operations.result_json`；`:387` 幂等回放直接返回 `JSON.parse(prior.result_json)`；`:255-268,397-404` 在 `recovery_json` 写入本机绝对路径（`library`/`temp`/`destination`/`storedPath`）；`electron/backend/backupDatabaseWorker.cjs:65`（`VACUUM main INTO`）与 `electron/backend/backupImport.cjs:776-785`（`archivePendingPdfChanges`）把带原路径的行原样带入备份归档。 | 本机绝对路径长期滞留操作表、幂等回放和加密备份中，违反隐私与交付检查。 |
| **P0-3** | A3/B3 | `electron/backend/pdfAttachmentLifecycle.cjs:267-273` 在复制完成后才补记 `fileKey`，复制中途崩溃导致 `undoCopy:289` 永久跳过孤儿 `.part` 清理；`:276,330,339` 发布与隔离强依赖 `fsp.link` + `links === 2`。 | 中途崩溃残留 `.part`；FAT32/exFAT 移动盘、不支持硬链接的 SMB/网络盘及 Windows 占用文件（`EBUSY`/`EPERM`）直接失败。 |
| **P0-4** | A5/B6 | `electron/mcp/domains/translatedPdfs.cjs:17-22,46-127,134-146,179-208` 在无 `previewVersion` 时绕过 `electron/backend/pdfAttachmentLifecycle.cjs` 直接写库/删文件，且 `deleteFile` 默认 `true`；`electron/mcp/mcpTools.cjs:1686-1689,1889-1890` 与 `electron/mcp/domains/pdfAttachments.cjs:115-123` 维持该旁路（`tests/translatedPdfMcp.test.ts:56-184` 仍依赖旧旁路）。 | MCP 旧译版入口可绕过预览确认，且默认物理删除文件，直接违反安全守卫。 |
| **P0-5** | A5/B6 | `electron/backend/pdfAttachmentLifecycle.cjs:413-414` 无条件返回 `indexStatus: request.rebuild ? 'rebuild-requested' : 'paused'`；`electron/backend/libraryDatabaseStore.cjs:3461-3471` 忽略 `input.rebuild`。**核实修正**：`electron/main.cjs` 与 `electron/backend.cjs` 当前**并不存在**后端重建启动器，桌面端重建纯在渲染层执行（`src/features/literature/components/PaperAttachments.tsx:116` → `src/features/literature/hooks/useAttachmentRebuild.ts:15-37` → `src/features/literature/attachmentRebuild.ts:13-74`），且 `src/features/literature/components/PdfQualityPanel.tsx:295` 未接线。 | MCP 与桌面行为不等价，无执行器时虚报 `rebuild-requested`，误导调用方以为任务已启动。 |
| **P0-6** | A4/B4 | `electron/backend/ragStore.cjs:239-241` 的 `expandPostRerankContext` 仅在查询前取一次 `barrier.snapshot()`，未走 `barrier.read` 做查询后复核。 | 换版与 post-rerank 上下文扩展交错时，旧版文本片段可泄漏到当前检索结果。 |
| **P0-7（新增）** | A3/B3 | `electron/backend/pdfAssetRenameExecutor.cjs:16-47`（`withPdfAssetRenameLock`）仅使用进程内 `WeakSet`/`Set`，**零跨进程互斥**；`electron/backend/pdfAttachmentLifecycle.cjs:383-406` 在事务外读 `rowFor` → 异步 `validate()` → `INSERT INTO pdf_change_operations`。 | 桌面端与 MCP 或多进程并发提交发生 TOCTOU，抛出裸 `SQLITE_CONSTRAINT_PRIMARYKEY`，并竞争 `destination` 落位与共享文件删除。 |
| **P0-8（新增）** | A1/B1 | **歧义死锁**：`electron/backend/pdfAttachmentLifecycle.cjs:152`、`electron/backend/originalPdfAttachments.cjs:52,85`、`electron/backend/pdfAttachmentStore.cjs:159` 均拒绝 `>1 kind='pdf'`，且 `set-primary` 仅接受 `version-pdf`，无合法操作可解除歧义；**合库旁路**：`electron/backend/libraryMergeAndMissingRefs.cjs:289` 裸 `UPDATE attachments SET paper_id=?` 制造未受控多原文；**旧桌面 IPC 旁路**：`electron/backend/libraryAttachments.cjs:114-200`（`library_add_attachment` / `library_remove_attachment`）绕过生命周期直接 `savePaper`。 | 多原文旧库进入“既不能用又无法核定”的死锁；合库或旧 IPC 可重新制造不受控多原文状态。 |
| **P0-9（新增）** | A4/B4 | 1) `electron/backend/ragStore.cjs:213`（`listDocumentSimilarities`）缺查询后复核，连带影响 `electron/mcp/domains/graph.cjs:442,477`、`electron/mcp/domains/graphSummary.cjs:267`、`electron/backend/qaRetrievalToolbox.cjs:2383-2390`；2) `electron/backend/ragStore.cjs:185-190`（`getDocumentOutlineTree`）返回查前旧快照 `sourceRevision`；3) `electron/mcp/domains/rag.cjs:677-740`（`readPaperContent`）缺查询后屏障复核；4) `src/features/reader/useReaderLibraryPreview.ts:218-221` → `electron/backend/libraryCommands.cjs:716-737` `aiSummary` 写回无 `sourceRevision`/`expectedUpdatedAt`；5) `electron/backend/mineruCacheCommands.cjs:1906-1922` 与 `electron/backend/libraryDatabaseStore.cjs:2087-2177` `upsertPaperProcessingStatusInDb` 无 `sourceRevision` 护栏；6) `electron/backend/retainPdfIntegration.cjs:1375-1380,1422,1491` 事务外检查且漏检 `ambiguous`。 | 换版后迟到的摘要、MinerU 状态、RetainPDF 回调及图谱/相似文档/正文查询仍可污染或泄漏旧代次数据。 |
| **P0-10（新增）** | A2/B2 | `electron/backend/originalPdfAttachments.cjs:98` 的重复内容哈希比对（`item.contentHash === incoming.contentHash`）**大小写敏感**；`electron/backend/pdfAttachmentLifecycle.cjs:232-233` 的 `previewVersion` 摘要未纳入 `paper.sourcePaused` 与持久化歧义状态。 | 大写历史 SHA-256 绕过重复检测；暂停态或歧义态变化后旧预览令牌仍可通过校验。 |

### 2.3 P1 / P2 已核实缺口摘要

- **B5/B6（UI、Reader、i18n 与实机覆盖）**：
  1. 新建 6 个 UI 组件（`PaperAttachments`、`AttachmentChangeDialog`、`AttachmentImpact`、`AttachmentPreview`、`PdfLocatorPanel`、`PdfQualityPanel`）未加入 `tests/uiA11yI18n.test.ts:154` 的 `NOTES_I18N_GUARDED_FILES`。
  2. `electron/backend/libraryAttachmentAvailability.cjs` 仅计算布尔 `missing`，未给 `attachment.availability` 填充 `denied`/`cloud-only`/`encrypted`/`corrupt`/`checking` 详情。
  3. `src/features/reader/readerWorkspaceHeader.tsx:167,278` 在选项 `<= 1` 时隐藏版本控件且忽略 `_currentPdfVariantLabel`；`src/features/reader/documentReaderPdfOptions.ts:55-68` 仅识别 `Original`/`Annotated`；`buildAvailablePdfOptions:124` 路径去重丢弃主附件 `label`/`versionDate`。
  4. `backupPdfVersions.test.ts` 尚未断言 `pdf_reading_history` 与多版本 `pdfScrollPositions` 恢复；`axeAudit.test.mjs` 与 `installerSmoke.mjs` 尚未覆盖打开附件弹层/面板、`en-US`、`960×720`、`1.5x` 缩放及 29→7→8 页实机闭环。
- **B7（多版本与解绑历史）**：
  1. `pdf_attachment_history`（`pdfAttachmentStore.cjs:24-30`）无 `asset_id` 关联且为**只写不读**，缺少“重开解绑历史文件 / 无法定位时展示原摘录与重定位”链路。
  2. `AttachmentChangeDialog.tsx:50,187` 缺少版本预置标签（`preprint`/`accepted`/`published`/`revised`/`unknown`）、替换降级为 `version` 时无法编辑版本元数据、移除主原文时无“内联提升替代版本”入口。
  3. 非主版本阅读进度仅存渲染层 `localStorage`，未覆盖跨重启与备份恢复断言；`library_export_pdf_copy` 缺少真实文件系统字节、`EEXIST` 冲突与 `safeRealpathSync` 越权测试。
- **B8（定位迁移与页面几何）**：
  1. `pdfMetadataCommands.cjs:800-822`（`extractTextPages`）未提取 `page.view`（MediaBox/CropBox）、`page.rotate`、`width/height` 与 `getPageLabels()`，`pdfLocators.cjs` 无法比对 `anchor.pdfLocation.bboxPageSize`。
  2. `matchLocator`（`pdfLocators.cjs:24`）在首个出现重复匹配的页面提前 `return`，丢弃该页与后续页的所有候选；缺少 `pageLabel`/`matchCount`/`geometryDiff` 及结构化 `reasons[]`。
  3. `pdf_locator_mappings` 缺少证据列且懒建表；解绑旧附件时未回查 `pdf_attachment_history`；缺少 `PdfLocatorPanel` 单测及与真实 `noteStore.cjs` 的锚点不破坏联调测试。
- **B9/B10（PDF 身份检查与候选来源）**：
  1. `pdfQuality.cjs:41-84` 缺陷：`author` 从未发射冲突；`year`/`volume`/`issue` 冲突未被计入最终 `status`；`quick` 模式仅读第 1 页漏检封面页；未抽取电子文章号（如 `e1042`）；`samplePdf` 用 `fs.readFile` 整文件读入而非流式采样。
  2. 缺少 13 样本固定夹具矩阵与误报/漏报/耗时/内存预算断言。
  3. `PdfQualityPanel.tsx:282-298` 的 DOI/Crossref/CORE 仅打开浏览器链接，无后端结构化来源适配器、无标准化候选 DTO、无离线替身测试；批处理 `outcomes` 未持久化到检查点，断点恢复缺少轻量 `directoryFingerprint` 快速比对。

### 2.4 仓库工程棘轮（执行者必读，严禁触雷）

| 棘轮测试 | 强制约束 | 规避策略 |
|---|---|---|
| `tests/checkjsAllowlist.test.mjs`（Decision D6） | `electron/`、`bin/`、`src/shared/` 下**每个新增 `.cjs`** 必须 0-diagnostic 且加入 `tsconfig.checkjs.json`；**每个新增 `tests/**/*.mjs`** 必须加入 `tsconfig.tests.mjs.json`（并同步 `docs/typecheck-backlog.md`）。 | 所有 `tsconfig.*.json` 与 `docs/typecheck-backlog.md` 归 **Integrator 独占修改**；轨道新增 `.cjs`/`.mjs` 时必须通过 `npm run typecheck` 检查并在交付说明中列出新增路径。 |
| `tests/ipcMcpRatchet.test.ts` | `createBackend()`、`electron/ipcAllowlist.cjs`、`electron/ipcCommandManifest.cjs`（含 `args` 与 `ragLock`）、`TOOLS`/`TOOL_ANNOTATIONS`/`createToolHandlers`、全部写工具 `allowWhileAppRunning` 参数，以及 `docs/MCP_AGENT_INTEGRATION.md`、`docs/architecture/mcp-agent-flow.md` 必须严格同步。 | 所有清单、白名单和活文档归 **Integrator 独占维护**，合并每波次后立即执行该棘轮。 |
| `tests/testTempHygiene.test.mjs` | 任何测试若调用 `esbuild`，必须使用 `write: false` 或写入 `.tmp-test/`，**严禁写入 `os.tmpdir()`**。 | 所有测试临时目录统一使用 `.tmp-work/` 或 `.tmp-test/`。 |
| `tests/uiA11yI18n.test.ts` | 受护 UI 文件严禁出现硬编码未国际化中文/英文可见文案。 | Track E 将 6 个附件/定位/质量 UI 组件全部纳入 `NOTES_I18N_GUARDED_FILES` 并全量过检。 |

---

## 3. Gate 0 · 预检、环境隔离与共享契约冻结（并行前强制完成）

**任何并行轨道启动前，Integrator 必须先完成本节全部内容，确保 0 契约漂移、0 重复迁移、0 文件碰撞。**

### 3.1 Pre-Flight 检查、隔离会话环境变量与 Schema 前置落位（Gate 0.1–0.2）

#### Gate 0.1 · 基线快照与隔离环境变量

在 PowerShell 中执行以下初始化（选定本次唯一 `<runId>`，如 `lifecycle-20261229`）：

```powershell
$runId = "lifecycle-20261229"
$runRoot = "$PWD\.tmp-work\$runId"
New-Item -ItemType Directory -Force -Path $runRoot | Out-Null

# 1. 记录基线快照（严禁 reset/checkout）
git status --short | Out-File "$runRoot\git-status-baseline.txt" -Encoding utf8

# 2. 导出会话级隔离环境变量（杜绝触碰 %APPDATA%\PaperQuay 或写污染 .tmp-audit）
$env:PAPERQUAY_DATA_DIR   = "$runRoot\mcp-doctor-probe"
$env:PAPERQUAY_AUDIT_ROOT = "$runRoot\audit"
$env:PAPERQUAY_AXE_OUT_DIR = "$runRoot\axe"

# 3. 仅当 Windows esbuild 报 Access is denied 时启用（结束前删除 .tmp-build）
# New-Item -ItemType Directory -Force -Path "$PWD\.tmp-build" | Out-Null
# $env:TEMP = "$PWD\.tmp-build"; $env:TMP = "$PWD\.tmp-build"
```

#### Gate 0.2 · 零破坏 Schema 补列前置落位（解除 Wave 1 跨轨道运行时阻塞）

> **为什么必须前置**：Wave 1 中 Track B（`lease_owner`/`lease_expires_at`）、Track C（查询 `paper_pdf_sources.source_status`）均在运行时读取契约 1 新增列；若未先落位增量补列，Track B/C 独立跑单测将报 `SQLITE_ERROR: no such column`。

在 Wave 1 并行派发前，由 Integrator（或先完成 Track A 的第 1 步）在 `electron/backend/pdfAttachmentStore.cjs` 与 `electron/backend/libraryDatabaseStore.cjs:385` 先落位**纯增量、向后兼容**的 `ensureColumn` 建列与无条件启动调用（不改动既有业务行为与旧测试断言），随后立即放行 Wave 1 四条轨道 100% 并行开发与单测。

### 3.2 五大冻结共享契约（含 P1 Schema 一次性预埋）

> **一次性迁移策略**：将 P0 所需字段与 P1 的 `pdf_attachment_history.asset_id` / `pdf_locator_mappings` 证据列在 Gate 0 / Track A 中**一次性通过 `ensureColumn` + 幂等迁移落位**，避免 Wave 1 与 Wave 2 之间发生二次 schema 迁移与重复回归。

#### 契约 1 · SQLite Schema 与幂等迁移（`electron/backend/pdfAttachmentStore.cjs`）

- **迁移策略**：保留 `user_version = 3` 并在 `electron/backend/pdfAttachmentStore.cjs` 的 `migratePdfSources` 中通过幂等 `ensureColumn` + 启动回填实现无缝自愈。**关键接线要求**：`electron/backend/libraryDatabaseStore.cjs:385` 当前把 `migratePdfSources` 门控在 `if (versionInTx < 3)` 内，Track A **必须**将幂等 `ensureColumn` 与回填自愈提取到 `if (versionInTx < 3)` 之外并在每次启动无条件执行，否则现有 v3 库会跳过补列（跨大版本迁移前仍保留可恢复升级前快照，阻止旧客户端有损回写）。
- `paper_pdf_sources` 新增列：
  - `source_status TEXT NOT NULL DEFAULT 'single'`，合法值：`'missing' | 'single' | 'ambiguous'`。
  - **幂等迁移规则**：按 `COUNT(*) FROM attachments WHERE paper_id = p.id AND kind = 'pdf'` 判定：
    - `count === 0` → `source_status = 'missing'`, `primary_attachment_id = NULL`, `content_hash = NULL`；
    - `count === 1` → `source_status = 'single'`, `primary_attachment_id = id`, `content_hash = lower(content_hash)`；
    - `count > 1` → **`source_status = 'ambiguous'`, `primary_attachment_id = NULL`, `source_revision = 0`, `source_paused = 1`, `content_hash = NULL`**。保留全部既有附件与可读候选清单 `candidateAttachmentIds`，绝不静默删文件或擅自确认主来源。
    - 同步更新 `tests/pdfAttachmentStore.test.ts:43-65`（从旧的 `primaryAttachmentId === 'b'` 改为断言 `sourceStatus === 'ambiguous'`、`primaryAttachmentId === null`、`candidateAttachmentIds` 含全部原附件，以及显式核定后 `sourceRevision === 1`）。
- `pdf_change_operations` 新增跨进程序列化列：
  - `lease_owner TEXT`、`lease_expires_at INTEGER`，配合 `BEGIN IMMEDIATE` 原子认领事务消除 TOCTOU。
- **P1 预埋列（一次性建齐）**：
  - `pdf_attachment_history` 新增 `asset_id TEXT`（外键指向/关联 `pdf_asset_locations`，供 B7 历史回看定位，绝不写入操作回执）。
  - `pdf_locator_mappings` 在 `migratePdfSources` 统一建表（取代懒建表），扩展证据列：`excerpt TEXT`、`candidate_context TEXT`、`page_label TEXT`、`match_type TEXT`、`geometry_json TEXT`、`original_attachment_id TEXT`、`original_page INTEGER`、`original_content_hash TEXT`。

#### 契约 2 · 歧义状态枚举、写守卫与合法核定动作（Tracks A / B / C / D）

- **统一来源对象形态**（`resolvePrimaryPdfState` / `readSources` / `getPaper` / `getPaperDetails`）：
  ```ts
  {
    sourceStatus: 'missing' | 'single' | 'ambiguous',
    state: 'missing' | 'single' | 'ambiguous', // 向后兼容别名，值始终等于 sourceStatus
    primaryAttachmentId: string | null,        // sourceStatus !== 'single' 时必为 null
    sourceRevision: number,                    // 非负整数；核定主原文或换版/互换/移除主原文时 +1
    sourcePaused: boolean,                     // ambiguous 或换版后保持 true，直至显式恢复/重建成功
    candidateAttachmentIds?: string[]          // 仅 ambiguous 时返回可读候选 ID 列表
  }
  ```
- **既有字段对齐（Track A 与 Track B 同步）**：`electron/backend/originalPdfAttachments.cjs:17-30`（`resolvePrimaryPdfState`）当前返回 `state`（由 `electron/backend/pdfAttachmentLifecycle.cjs:162` 以 `before.state === 'ambiguous'` 消费）且在歧义时返回非空 `primaryAttachmentId`。Track A 与 Track B 统一以 `sourceStatus` 为规范字段（保留 `state` 为等值别名），并强制在 `sourceStatus === 'ambiguous'` 时返回 `primaryAttachmentId: null`。
- **纵深防御**：任何写守卫与 RAG 屏障同时检查持久化 `source_status === 'ambiguous'` **以及** `attachments` 中 `kind === 'pdf'` 数量 `> 1`。
- **统一阻断错误码**：`MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW`（`retryable: false`，携带可执行 `recoveryHint` 指引调用 `set-primary` 核定主原文）。
- **合法核定动作（解除 P0-8 死锁）**：扩展 `set-primary`（同时兼容别名 `resolve-primary`）：当 `before.sourceStatus === 'ambiguous'` 时，允许目标为任意 `target.kind === 'pdf'`（传入 `originalAttachmentId: null`）；在**单次 SQLite 事务**内将其余 `kind='pdf'` 降级为 `kind='version-pdf'`（保留原 `attachmentId`、内容哈希和磁盘文件），更新 `source_status = 'single'`、`primary_attachment_id = target.id`、`source_revision = before.sourceRevision + 1`、`source_paused = 1`。

#### 契约 3 · 净化后的 `pdf_change_operations.result_json` 与回放/备份脱敏（Track B + 备份）

- 持久化到 `pdf_change_operations.result_json` 的 JSON **严禁包含 `storedPath`、`originalPath`、`real`、`library` 或任何本机绝对路径**，仅允许以下稳定字段：
  ```json
  {
    "operationId": "uuid",
    "paperId": "paper_...",
    "action": "replace",
    "updatedAt": 1735000000000,
    "primaryAttachmentId": "att_... | null",
    "sourceRevision": 1,
    "sourceStatus": "single | missing | ambiguous",
    "affectedAttachments": [
      {
        "attachmentId": "att_...",
        "role": "original | translated | version | supplementary",
        "kind": "pdf | translated-pdf | version-pdf | supplementary-pdf",
        "fileName": "adkins-1994.pdf",
        "contentHash": "sha256 | null",
        "pageCount": 7,
        "ownership": "managed | external",
        "disposition": "added | kept | demoted | detached | deleted | relocated | updated"
      }
    ],
    "deletedFile": false,
    "warnings": [],
    "reviewCount": 0,
    "indexStatus": "unchanged | excluded | paused | waiting-attachment | rebuild-queued | rebuild-running | rebuild-succeeded | rebuild-failed | rebuild-not-started",
    "rebuild": {
      "requested": false,
      "status": "not-requested | queued | running | succeeded | failed | not-started",
      "taskId": null,
      "reason": null
    }
  }
  ```
- **实时返回与幂等回放装配**：`commitLocked` / `finish` 在返回给调用方前，实时从当前数据库 `store.getPaper(paperId)?.attachments ?? []` 装配最新 `attachments` 视图；幂等回放绝不以旧回执覆盖后来版本，也绝不把含路径对象写回 `result_json`。
- **备份脱敏**：操作完成或回滚后立即清空 `recovery_json = '{}'`；`electron/backend/backupExport.cjs`、`electron/backend/backupDatabaseWorker.cjs` 与 `electron/backend/backupImport.cjs`（`archivePendingPdfChanges`）归档任何在途行前必须剥离所有绝对路径。

#### 契约 4 · 短期 `recovery_json` v2、原子占位与无硬链接降级（Track B）

- **复制前占位**：先以 `fsp.open(temp, 'wx')` 独占创建 `.pq-<operationId>.part`，立即 `fstat()` 记录 `stagingIno`/`stagingDev` 并写入 `recovery_json`，然后再流式写入字节；复制中途任何时刻崩溃均可按 `dev/ino` 精确识别并安全回收本次 `.part`，绝不误删并发新增或共享文件。
- **零绝对路径 `recovery_json` v2**（仅在 `status IN ('preparing', 'committed')` 短期存在，完成清空为 `'{}'`，回滚删除）：
  ```json
  {
    "schemaVersion": 2,
    "operationId": "uuid",
    "libraryId": "sha256(comparablePath(libraryDatabasePath))",
    "pid": 12345,
    "startedAt": 1735000000000,
    "copy": {
      "rootKind": "storage | translated",
      "tempName": ".pq-<opId>.part",
      "destName": "<basename>",
      "stagingIno": "<bigint-str>",
      "stagingDev": "<bigint-str>",
      "expectedSize": 12345,
      "contentHash": "<lowercase-sha256>",
      "phase": "allocating | copying | copied | published"
    },
    "removal": {
      "attachmentId": "att_...",
      "rootKind": "storage | translated",
      "relativePath": "sub/file.pdf",
      "quarantineName": ".pq-<opId>.removed",
      "fileKey": "<dev/ino/size/mtimeNs>",
      "contentHash": "<lowercase-sha256>",
      "quarantined": false
    }
  }
  ```
- **无硬链接降级与 Windows 占用处理**：
  - 发布阶段若 `fsp.link` 抛出 `EXDEV | EPERM | ENOSYS | ENOTSUP | EACCES`，降级为：`fsp.open(dest, 'wx')` 独占建目标 → 流式复制 → `fsync` → 复核字节数与 SHA-256 → 卸载 `.part`；任一步失败仅在目标 `dev/ino` 与本次新建句柄一致时清理目标，绝不覆盖既有同名文件。
  - 隔离删除阶段若不支持硬链接，先核验 `lstat`、`fileKey`、`nlink === 1`、全库无其他引用且数据库事务已提交，再执行 `fsp.rename(src, quarantine)`；若遇 Windows 文件占用（`EBUSY` / `EPERM`），返回确定状态 `CLEANUP_PENDING` 留在队列供重启恢复重试，已提交的新绑定保持有效。

#### 契约 5 · 统一重建分发契约（`context.dispatchRebuild`，Tracks B / D + 集成者）

- 在 `commitAttachmentChange(context, input)` 注入可选 `context.dispatchRebuild?.({ paperId, primaryAttachmentId, sourceRevision, operationId })`，**仅在** SQLite 事务提交成功、且 `request.rebuild === true && changed && after.primaryAttachmentId && paper.ragEnabled !== false` 时调用。
- 统一返回：
  - 成功入队/运行/完成：`rebuild.status = 'queued' | 'running' | 'succeeded'`，同步 `indexStatus = 'rebuild-queued' | 'rebuild-running' | 'rebuild-succeeded'`，解除 `source_paused`。
  - 失败：`rebuild.status = 'failed'`、`indexStatus = 'rebuild-failed'`，返回可重试原因（仅重试失败任务，不重做附件写入）。
  - **无可用重建执行器（如无头 MCP）或执行器拒绝**：返回 `rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' | errorCode }`、`indexStatus: 'rebuild-not-started'`，且**必须保持 `paper_pdf_sources.source_paused = 1`**。**严禁在未启动任何任务时返回 `'rebuild-requested'`**。
- 桌面端通过统一分发入口（或带确定 ACK 的主进程/渲染层桥接）复用同一状态机，确保桌面端与 MCP 对同一请求返回等价的附件状态、来源代次与重建状态。

### 3.3 集成者独占锁表（Integrator-Exclusive Lock List）

以下共享棘轮、清单、类型和活文档文件**仅允许 Integrator 在 Gate 0 与波次合并阶段修改**，任何并行轨道严禁触碰：

- `electron/ipcCommandManifest.cjs`
- `electron/ipcAllowlist.cjs`
- `electron/backend.cjs`
- `electron/preload.bundle.cjs`
- `src/types/library.ts`
- `tsconfig.checkjs.json`、`tsconfig.tests.mjs.json`、`docs/typecheck-backlog.md`
- `docs/MCP_AGENT_INTEGRATION.md`、`docs/architecture/mcp-agent-flow.md`
- `docs/USER_MANUAL.zh-CN.md`、`docs/notes-charter.md`、`docs/ui-design-system.md`

---

## 4. 阶段 A · P0 数据安全与来源隔离收口（A1–A5）与 Wave 1 并行矩阵

### 4.1 A1–A5 逐项实施规范与退出判据

#### A1 · B1 旧库歧义状态、合法核定与写旁路封堵（覆盖 P0-1、P0-8）

- **范围**：
  - 在 `electron/backend/pdfAttachmentStore.cjs` 与 `electron/backend/libraryDatabaseStore.cjs:385` 实现契约 1 与契约 2（将幂等 `ensureColumn` + 回填自愈移出 `if (versionInTx < 3)` 门控以自动修复现有 v3 库；持久化 `source_status`、保留升级前快照并阻止旧客户端有损回写、空哈希在可读时延迟补算、云端占位符保持待核、缺可靠来源的历史引用标注 `"旧版来源待确认"`）。
  - 在 `electron/backend/originalPdfAttachments.cjs` 与 `electron/backend/pdfAttachmentStore.cjs` 落地歧义核定动作（`set-primary` / `resolve-primary` 解除 P0-8 死锁），并统一 `sourceStatus`（含 `state` 别名）且歧义时返回 `primaryAttachmentId: null`。
  - 在 `electron/backend/libraryDatabaseStore.cjs`（`savePaperToDb`、`applyPaperChangeToDb`、`applyPaperChanges`、`saveLibraryToDb`）、`electron/backend/libraryMergeAndMissingRefs.cjs:289`（`movePaper` 合库禁止直接合并多 `kind='pdf'` 而不设歧义/降级）、`electron/backend/libraryAttachments.cjs:114-200`（`library_add_attachment`/`library_remove_attachment` 禁止绕过生命周期或触碰歧义文献）、`electron/backend/retainPdfIntegration.cjs:1375-1491` 全链路接入统一歧义守卫。
- **隔离必测**：零原文、一原文、两份原文、缺失路径、未知角色、空哈希延迟补算、云端占位符旧库；首次升级 + 二次重启 + 备份恢复幂等；未核定时通用保存/批量保存/合库/旧桌面 IPC/MCP/RAG 一律返回 `MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW`；显式核定主原文后 `source_revision` 精确 `+1`，其余原文降为 `version-pdf` 且原 ID/哈希/文件不变。

#### A2 · B2 只读预览影响集、身份校验与确认令牌（覆盖 P0-10）

- **范围**：
  - 核实 `electron/backend/pdfAttachmentLifecycle.cjs` 的 `planChange` 与 `electron/backend/originalPdfAttachments.cjs`：重复哈希检查统一 `.toLowerCase()`（修复 P0-10）；`previewVersion` 哈希纳入 `paper.sourcePaused` 与持久化 `sourceStatus`。
  - 预览明确列出受影响附件、定位、缓存、索引与运行任务，**未知必须表达为未知，严禁把未知转成 `0`**。
  - 覆盖同名异内容、空哈希、外链、共享附件、路径别名、跨文献附件 ID、译版语言/版式冲突、预览后源文件或文献版本变化等全部阻断/警告场景；取消预览零持久化副作用。

#### A3 · B3 操作日志净化、原子暂存、跨进程锁与故障恢复（覆盖 P0-2、P0-3、P0-7）

- **范围**：
  - 落地契约 3（净化 `result_json`、实时与回放重装配、`electron/backend/backupExport.cjs` / `electron/backend/backupDatabaseWorker.cjs` / `electron/backend/backupImport.cjs` 备份归档路径脱敏）与契约 4（`fsp.open('wx')` 原子占位、`recovery_json` v2 零绝对路径、无硬链接降级、Windows `EBUSY` `CLEANUP_PENDING`）。
  - 在 `electron/backend/pdfAttachmentLifecycle.cjs` 用 SQLite `BEGIN IMMEDIATE` 原子认领 + `lease_owner`/`lease_expires_at` 替代进程内锁的 TOCTOU 窗口（修复 P0-7），并发同文献或同 `requestId` 稳定返回 `OPERATION_IN_PROGRESS` / `REQUEST_ID_CONFLICT` 而非 `SQLITE_CONSTRAINT_PRIMARYKEY`。
  - 验证与文件名治理（`electron/backend/pdfAssetRenameExecutor.cjs`）互操作：换版后旧的改名预览或撤销不得覆盖新换入的 PDF。
- **10 项故障注入与真实子进程测试矩阵**（真实子进程 `SIGKILL`/`TerminateProcess` 重启 + 单进程快速回归）：
  1. 暂存创建前退出。
  2. 暂存复制中途退出（验证 `stagingIno`/`stagingDev` 安全回收 `.part`）。
  3. 暂存复制完成、发布前退出。
  4. 文件发布后、SQLite 提交前退出（核实无引用后仅回收本次新文件，绝不删同名旧文件）。
  5. SQLite 已提交、通知或清理前退出（新绑定生效、恢复清理并回执）。
  6. 删除进入隔离区后退出（含 Windows 占用 `CLEANUP_PENDING` 重试）。
  7. 同 `requestId` 同参数幂等重试（重装配且不覆写后来版本）与不同参数复用冲突。
  8. 两独立进程并发提交同一文献与共享物理文件（验证跨进程互斥与共享文件零误删）。
  9. **重启时存在待恢复备份**：优先完成备份恢复，再按恢复后库身份对账日志。
  10. **路径别名/链接探测**：旧路径经 junction、符号链接、硬链接或大小写别名指向另一对象时，仅允许解除关联，禁止物理删除。

#### A4 · B4 跨模块来源隔离、双快照复核与异步写回护栏（覆盖 P0-1、P0-6、P0-9）

- **范围与双轨道分工**（避免文件冲突）：
  - **Track C（RAG/MCP 检索与索引围栏）**：
    - `electron/backend/rag/sourceBarrier.cjs`、`electron/mcp/knowledgeMcpService.cjs`、`electron/mcp/domains/shared.cjs` 统一把 `source_status === 'ambiguous'` 与 `pdfCount > 1` 纳入排除/阻断集合。
    - 补齐所有查询前+查询后双快照复核：`electron/backend/ragStore.cjs` 的 `expandPostRerankContext`（P0-6）与 `listDocumentSimilarities`（P0-9）、`electron/mcp/domains/rag.cjs` 的 `readPaperContent`、`electron/mcp/domains/graph.cjs`、`electron/mcp/domains/graphSummary.cjs`、`electron/backend/qaRetrievalToolbox.cjs`；修正 `electron/backend/ragStore.cjs:185-190`（`getDocumentOutlineTree`）返回复核后最新 `sourceRevision`。
    - 在 `electron/backend/rag/indexing.cjs` 核验分块、词法、向量与状态提交的 `sourceRevision`、附件成员资格、暂停态与 `ragEnabled` 复核。
  - **Track A（文库/MinerU/RetainPDF 异步写回围栏）**：
    - `electron/backend/libraryCommands.cjs:716-737`（`aiSummary` 写回校验 `sourceRevision` + `expectedUpdatedAt`）、`electron/backend/mineruCacheCommands.cjs:1906-1922` 与 `electron/backend/libraryDatabaseStore.cjs:2087-2177`（`upsertPaperProcessingStatusInDb` / 批量状态写回 `sourceRevision` 护栏）、`electron/backend/retainPdfIntegration.cjs`（事务内复核来源代次与非歧义状态，保留既有译版并提示来源已变化）。
  - 核验 `parse-edits` 隔离（旧版人工校正独立保留，绝不套用到新页）及图表/长文档导览在阅读器、导出、MCP 三端按 `sourceRevision` 门控一致；验证暂停意图跨重启、打开文献、侧栏提问与后台补建持续有效；RAG 已排除继续排除，未选重建零解析/模型请求。
- **退出判据**：人为阻塞旧任务并在换版后释放，旧版独有测试词在 lexical、vector、hybrid、post-rerank、similarities、图谱派生及 MCP 正文/图表入口**全部零命中**，其他文献检索正常。

#### A5 · B6 MCP 旧入口封堵、协议校验与重建一致性（覆盖 P0-4、P0-5）

- **范围**：
  - `electron/mcp/domains/translatedPdfs.cjs`、`electron/mcp/domains/pdfAttachments.cjs`、`electron/mcp/mcpTools.cjs`：所有译版增删改统一走 `electron/backend/pdfAttachmentLifecycle.cjs` 预览确认；无预览令牌一律返回可操作的 `PREVIEW_REQUIRED` 错误与预览参数指引；`remove_translated_pdf` 默认 `deleteFile = false`，且物理删除必须由预览绑定到具体受管独占附件。
  - 严格校验未知字段、互斥参数与显式 `false`；旧 `relocate` 接口对能证明同内容的请求保持兼容，内容变化返回需预览的结构化结果；待恢复备份时拒绝所有 MCP 写入。
  - 统一 8 类结构化拒绝码（版本冲突、文件变化、无权限、文件被占用、共享删除、版式冲突、无主原文、来源过期）与部分成功阶段说明；`get_paper_details` 及单篇/批量 `brief` 增量暴露主附件、角色、可用性与来源状态，且不重复计入历史附件。
  - 新建/接线统一重建分发器（契约 5：`electron/backend/pdfRebuildDispatcher.cjs`），同步更新 `tests/translatedPdfMcp.test.ts`（走完整预览→提交路径）与 **`tests/mcpContract.test.ts:139`**（该行当前硬编码断言 `schemaDefault('remove_translated_pdf', 'deleteFile') === true`，必须改为 `false`）；无头模式下 `rebuild=true` 必须返回 `rebuild.status='not-started'`、`indexStatus='rebuild-not-started'` 且保持 `source_paused=1`。

### 4.2 Wave 1 无冲突文件所有权矩阵（Track A–D）

> **隐藏碰撞消除**：`originalPdfAttachments.cjs` 与 `libraryDatabaseStore.cjs` 独占归 Track A；`pdfAttachmentLifecycle.cjs` 独占归 Track B；棘轮/清单/渲染层消费端归 Integrator 在 Post-Wave-1 统一收口。四条轨道写入集完全互不相交，可 100% 并行。

| 轨道 | 独占写入范围（仓库相对路径） | 严禁触碰 |
|---|---|---|
| **Track A · 迁移、歧义核定与写守卫** | `electron/backend/pdfAttachmentStore.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/originalPdfAttachments.cjs`、`electron/backend/libraryMergeAndMissingRefs.cjs`、`electron/backend/libraryAttachments.cjs`（仅封堵旧 add/remove 旁路）、`electron/backend/libraryCommands.cjs`（`aiSummary` 代次护栏）、`electron/backend/mineruCacheCommands.cjs`（处理状态代次护栏）、`electron/backend/retainPdfIntegration.cjs`、`tests/pdfAttachmentStore.test.ts` | `electron/backend/pdfAttachmentLifecycle.cjs`、`electron/backend/rag/*`、`electron/mcp/*`、Integrator 锁表文件 |
| **Track B · 生命周期、回执净化、暂存与多进程恢复** | `electron/backend/pdfAttachmentLifecycle.cjs`、`electron/backend/pdfAssetRenameExecutor.cjs`（如需将跨进程锁扩展至改名与换版互操作）、`electron/backend/backupExport.cjs`（导出路径脱敏）、`electron/backend/backupDatabaseWorker.cjs`（快照归档脱敏）、`electron/backend/backupImport.cjs`（`archivePendingPdfChanges` 脱敏）、`electron/backend/backupSources.cjs`（如需）、`tests/pdfAttachmentLifecycle.test.mjs`、`tests/backupPdfVersions.test.ts`、新增 `tests/pdfAttachmentMultiprocessRecovery.test.mjs` | `electron/backend/pdfAttachmentStore.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/originalPdfAttachments.cjs`、`electron/backend/rag/*`、`electron/mcp/*`、Integrator 锁表文件 |
| **Track C · RAG 屏障与全异步读/写隔离** | `electron/backend/rag/sourceBarrier.cjs`、`electron/backend/rag/indexing.cjs`、`electron/backend/ragStore.cjs`、`electron/backend/qaRetrievalToolbox.cjs`、`electron/mcp/domains/shared.cjs`、`electron/mcp/domains/rag.cjs`、`electron/mcp/domains/graph.cjs`、`electron/mcp/domains/graphSummary.cjs`、`electron/mcp/knowledgeMcpService.cjs`、`tests/ragPdfSourceBarrier.test.ts`、`tests/mcpMineruSourceRevision.test.ts` | `electron/backend/pdfAttachmentStore.cjs`、`electron/backend/pdfAttachmentLifecycle.cjs`、`electron/mcp/mcpTools.cjs`、`electron/mcp/domains/translatedPdfs.cjs`、`electron/mcp/domains/pdfAttachments.cjs`、Integrator 锁表文件 |
| **Track D · MCP 旧译版收口、协议校验与重建对齐** | `electron/mcp/domains/translatedPdfs.cjs`、`electron/mcp/domains/pdfAttachments.cjs`、`electron/mcp/mcpTools.cjs`、新增 `electron/backend/pdfRebuildDispatcher.cjs`、`tests/mcpAttachmentLifecycle.test.ts`、`tests/translatedPdfMcp.test.ts`、`tests/mcpContract.test.ts`（同步 L139 `deleteFile=false` 契约断言） | `electron/backend/pdfAttachmentStore.cjs`、`electron/backend/pdfAttachmentLifecycle.cjs`、`electron/backend/rag/*`、`electron/mcp/domains/shared.cjs`、Integrator 锁表文件 |

### 4.3 Wave 1 每轨道快速验证命令与 Post-Wave-1 集成者门禁

```powershell
# Track A 快速验证
node --test tests/pdfAttachmentStore.test.ts tests/libraryTranslatedPdfAttachments.test.ts tests/libraryBatchCommands.test.mjs tests/retainPdfIntegration.test.mjs tests/mineruCommands.test.ts

# Track B 快速验证
node --test tests/pdfAttachmentLifecycle.test.mjs tests/backupPdfVersions.test.ts tests/pdfAssetGovernance.test.mjs tests/pdfAssetRenameExecutor.test.mjs tests/pdfAttachmentMultiprocessRecovery.test.mjs

# Track C 快速验证
node --test tests/ragPdfSourceBarrier.test.ts tests/ragStore.test.ts tests/ragWorkerHost.test.ts tests/mcpMineruSourceRevision.test.ts tests/mcpHybridRetrieval.test.ts tests/mcpGraphTool.test.ts

# Track D 快速验证
node --test tests/mcpAttachmentLifecycle.test.ts tests/translatedPdfMcp.test.ts tests/mcpContract.test.ts tests/ipcMcpRatchet.test.ts tests/knowledgeMcpWrite.test.ts tests/knowledgeMcpRuntimeWrite.test.ts
```

> **跨轨道联调说明**：若 Track B/C/D 在独立工作树并行开发，各轨道先跑本轨道独立单测（Track D 对 `pdfRebuildDispatcher` 与旧入口阻断做独立验证）；涉及跨轨道协同的断言（Track B 依赖 Track A 的歧义核定事务、Track C 依赖 Track A 持久化 `ambiguous` 写回、Track D 依赖 Track B 的 `pdfAttachmentLifecycle` 重建回执）统一在 **Post-Wave-1 集成者合并后**执行上方全套定向回归。

**Post-Wave-1 集成者收口与 Pre-Wave-2 准备（进入 Wave 2 前必须绿灯）**：

1. 登记 Wave 1 新增的 `electron/backend/pdfRebuildDispatcher.cjs` 到 `tsconfig.checkjs.json`，登记 `tests/pdfAttachmentMultiprocessRecovery.test.mjs` 到 `tsconfig.tests.mjs.json`（及 `docs/typecheck-backlog.md`）。
2. 对齐受影响的渲染层消费端及旧测试断言：`src/features/reader/useReaderLibraryPreview.ts`（`aiSummary` 回写传入 `sourceRevision`/`expectedUpdatedAt`）、`src/features/literature/{attachmentChange.ts, components/PaperAttachments.tsx, hooks/useAttachmentRebuild.ts}`（消费统一 `rebuild`/`indexStatus` 回执并接线 `dispatchRebuild`），并同步更新 **`tests/pdfAttachmentDetails.test.ts:56-59`**（当前硬编码旧 `'rebuild-requested'` 断言，需对齐契约 5）。
3. **预建 Wave 2 共享夹具库**：由 Integrator 在进入 Wave 2 前落地 `tests/support/lifecycleFixtures.mjs`（见 §5.5）并登记到 `tsconfig.tests.mjs.json` 与 `docs/typecheck-backlog.md`，使 Wave 2 的 Track E / F / G / H 均以只读方式共享该夹具，实现 100% 真并行而无需 Track G/H 等待 Track E。
4. 同步更新 `electron/ipcCommandManifest.cjs`、`electron/ipcAllowlist.cjs`、`src/types/library.ts` 及 MCP 活文档计数/参数，运行 P0 快速门禁（含 Track A–D 联调复跑与受影响 UI 单测）：
   ```powershell
   npm run typecheck; node --test tests/checkjsAllowlist.test.mjs tests/ipcMcpRatchet.test.ts tests/testTempHygiene.test.mjs tests/pdfAttachmentDetails.test.ts tests/pdfAttachmentDialog.test.ts tests/readerAttachmentLifecycle.test.ts; npm run mcp:bundle; node scripts/mcp-doctor.cjs --ci
   ```

---

## 5. 阶段 B / C / D 详细实施规范与 Wave 2 并行矩阵

### 5.1 阶段 B · B5–B6 桌面 UI、阅读器、MCP 与打包版实机验收

- **UI 与可用性收口**：
  - `electron/backend/libraryAttachmentAvailability.cjs` 扩展可选探测，输出与 `src/features/literature/components/PaperAttachments.tsx:61-66` 完全一致的 6 种代码枚举状态：`missing`（缺失）、`denied`（无权限）、`cloud-only`（云端未下载）、`encrypted`（加密）、`corrupt`（损坏）、`checking`（检查中）。
  - 验证详情侧栏长中文路径省略 + 一键复制完整路径；空状态显示「未附加全文 / No full text attached」且题录/笔记/QA 持续可读；危险操作明确列出对象与数量且默认焦点在「取消」；更换对话框展示首末页预览、RAG 已排除时禁用重建并说明原因、勾选重建时展示解析/嵌入提供方及外部调用提示；校验错误保留已填选项、防重复提交；键盘导航（`Enter`/`ArrowDown`/`Esc`）与焦点归还。
  - `src/features/reader/readerWorkspaceHeader.tsx:167,278` 与 `src/features/reader/documentReaderPdfOptions.ts`：单选项时亦展示当前版本角色徽章；`resolveCurrentPdfVariantLabel` 完整覆盖 `Original`/`Translated`/`Version`/`Supplementary`；修复 `buildAvailablePdfOptions:124` 路径去重保留主附件 `label`/`versionDate`。
  - 将 6 个新 UI 组件全部加入 `tests/uiA11yI18n.test.ts` 的 `NOTES_I18N_GUARDED_FILES`。
- **贯穿业务实机场景（Adkins & Liebeck 1994，DOI `10.2514/3.23779`，pp. 676–682）**：
  1. 准备含 2 个分类入口、标签、收藏、**引用关系**、笔记锚点、批注与 QA 会话的文献，初始误挂 29 页双语 PDF；分别覆盖 RAG 开启、有历史索引但已排除、从未建索引三种状态。
  2. 预览 8 页含额外首页样本：确认触发 `POSSIBLE_EXTRA_PAGES` 警告、允许核对末页且**不自动裁页**；改选 7 页英文原刊并设定旧文件「保留为译版」（中英交替重排选 `standard`，并排对照才选 `sbs`），关闭立即解析与重建，确认一次。
  3. 核验 `paperId` 与两处分类不变、旧附件 ID 随 29 页文件保留、7 页新原文获得独立附件 ID；**按附件独立记录与恢复阅读进度**（原文第 7 页 vs 译版第 29 页，严禁按页号强行同步）；旧批注可跳回 29 页文件，历史引用标出来源版本。
  4. **双窗口同文献同步与迟到写隔离**：在两窗口打开同一文献，一窗口换版后另一窗口标题/页数/内容同步更新，且旧标签迟到的进度保存仅更新旧附件、不覆盖新主原文进度。
  5. 重启应用（及在隔离 Windows x64 打包版恢复加密备份后重复一次附件操作，覆盖 1 处外链缺失与 1 份补充件）：验证题录、分类、标签、收藏、引用关系、笔记锚点、批注、QA、版本角色、哈希与进度全部一致。
  6. 另一组含两份 PDF 的样本执行「互换原文与译版」：验证两附件 ID、文件内容、磁盘路径与文件数量零变化。
  7. 同一隔离库执行 MCP 全工具预览→提交→桌面详情回读，覆盖同/异参数 `requestId`、应用运行中拒写与 `allowWhileAppRunning` 乐观版本冲突。
  8. 视觉与无障碍矩阵：在**深浅双主题**、`zh-CN` / `en-US`、`960×720` 最窄窗口、`1.5x` 高缩放下逐项验收，并对**打开态**的附件菜单、`AttachmentChangeDialog`、`PdfLocatorPanel`、`PdfQualityPanel` 运行 axe 审计，逐条核查 `violation` 与 `incomplete`。

### 5.2 阶段 C · B7–B8 多版本与定位迁移

#### B7 · 多版本共存、独立导出、进度隔离与解绑历史回看

- **多版本组合与元数据**：验证 2 份原文版本（`pdf` + `version-pdf`）+ 普通译版 + 双栏译版（`sbs`）+ 补充 PDF 共存；在 `AttachmentChangeDialog.tsx` 补齐版本标签预置枚举（`preprint`/`accepted`/`published`/`revised`/`unknown`）、替换旧原文降级为 `version` 时的元数据编辑，以及移除主原文时「内联提升替代版本或留空」选项。
- **临时切换与兼容性**：验证临时阅读非主版本只更新该附件进度、**绝不触发任何全文解析/翻译/RAG 任务**；旧读取入口仍仅见唯一活动 `pdf`。
- **真实导出与备份恢复**：对 `library_export_pdf_copy` 增补 `safeRealpathSync` 校验，并编写非 mock 的真实文件系统测试覆盖 `supplementary-pdf`/`version-pdf`/`translated-pdf` 导出字节一致、`EEXIST` 冲突处理与 `PATH_NOT_AUTHORIZED`；在 `backupPdfVersions.test.ts` 补全 `pdf_reading_history`、多版本 `pdfScrollPositions` 与跨设备外链缺失（`NOT_IN_PACKAGE`）断言。
- **解绑历史回看链路**：新建 `electron/backend/pdfAttachmentHistory.cjs`，通过 `pdf_attachment_history.asset_id` 联查 `pdf_asset_locations`（**绝不从 `pdf_change_operations.result_json` 读路径**），经 `pathPolicy` 与 SHA-256 校验后对外提供 `library_list_attachment_history` 与 `library_reopen_historical_attachment`（返回 `{ status: 'available' | 'unlocatable' | 'hash-mismatch', ... }`）；无法定位时界面展示原始摘录、待复核状态及「重新定位 / 重新附加」入口。

#### B8 · 页面几何/旋转/裁剪检查与可验证定位迁移

- **页面几何与边界约定**：为 `pdfMetadataCommands.cjs` 的 `extractTextPages` 新增可选 `includeGeometry: true`，返回 `{ width, height, rotation, mediaBox, cropBox, pageLabel }`。全链路严格遵守 **0-based `pageIndex` 与 1-based `pageNumber` 仅在边界转换**。
- **修复匹配缺陷与丰富证据**：修复 `pdfLocators.cjs:24`（`matchLocator`）首页重复匹配提前 `return` 的 bug，改为扫描全页全部候选；将匹配分为精确同内容、唯一文本匹配、多候选、无法定位四类；比对 `anchor.pdfLocation.bboxPageSize`、旋转角与裁剪框，输出结构化 `reasons[]`（`cross-page`、`repeated-text`、`formula`、`short-excerpt`、`scan-no-text`、`bilingual-reflow`、`geometry-mismatch`、`source-detached`）；无法可靠迁移时一律转人工选页，**严禁按总页数比例推算**。
- **持久证据与历史保真**：完整写入 `pdf_locator_mappings` 证据列；解绑旧附件时回查 `pdf_attachment_history` 补齐 `originalName`/`contentHash`；补齐 `PdfLocatorPanel` JSDOM 测试及基于真实 `noteStore.cjs` 的端到端测试，覆盖跨页、重复文本、公式、扫描页、裁剪/旋转、双语重排、接受/改选/跳过/撤销/过期令牌，并断言 `paperquay://anchor/<id>` 与 `noteAnchorBlock` 原样无损。

### 5.3 阶段 D · B9–B10 本地身份检查与缺件补齐

#### B9 · 规则修正、流式采样与 13 样本固定矩阵

- 修复 `electron/backend/pdfQuality.cjs:41-84`：
  1. 抽取 PDF 作者信息并在不匹配时发射 `author` 冲突。
  2. 将 `author`/`year`/`volume`/`issue` 冲突纳入最终 `status` 判定，不再被静默归为 `consistent`。
  3. `depth === 'quick'` 增读第 2 页以识别封面页与实际正文首页。
  4. 增加电子文章号（如 `e1042`、`104523`）抽取与证据核验。
  5. `samplePdf` 改用 `withStreamedPdfDocument` 范围流式读取替代 `fs.readFile` 全量读入。
- **契约与结果标签**：缓存键固定为 `(fileFingerprint, metadataVersion, ruleVersion)`；`electron/backend/pdfQuality.cjs`（`classifyPdf`）必须继续输出 6 个规范英文枚举值（`consistent` / `translation` / `mismatch` / `page-anomaly` / `duplicate` / `insufficient`），由 `src/features/literature/components/PdfQualityPanel.tsx:27-32` 一一映射为 6 个精确中文界面标签（`一致`、`疑似译版`、`疑似错配`、`疑似页数异常`、`重复候选`、`证据不足`）——**严禁在 `classifyPdf` 直接返回中文字符串**以免破坏 UI 映射与现有单测；确认 MCP 只读工具 `inspect_pdf_identity` 与桌面结果等价；全过程零文库写入、零外部调用、零自动下载。
- **13+ 固定样本矩阵**：对全部样本固化 `{ status, reason, conflictFields, evidencePages }` 预期断言，并记录真实误报、漏报、耗时与 RSS 内存占用。

#### B10 · 结构化候选来源适配器与可恢复批处理台账

- 新建 `electron/backend/pdfCandidateSources.cjs`（支持注入 `fetchJson` 以便离线单测，生产默认走 `electron/backend/httpIO.cjs`）：
  - **隐私边界**：仅在用户显式勾选目标来源（DOI / Crossref / CORE 等）后发起查询，且**仅发送必要公开标识（DOI / 题名）**，绝不自动下载、绝不自动换版。
  - 返回统一结构化 DTO `ExternalPdfCandidate`：`{ source, versionDescription, publicUrl, fileSize, pageCount, evidence, conflicts }`，经新 IPC `library_query_external_pdf_candidates` 供 `PdfQualityPanel.tsx` 展示；本地目录与 Zotero 继续执行 `pathPolicy` 目录授权与文件数/体积上限。
  - 人工选定的本地或获授权 PDF 逐项进入 B2 预览确认流程。
- **断点恢复与批处理台账**：`findPdfCandidates` 计算轻量 `directoryFingerprint`（排序后相对路径 + 大小 + mtime 哈希），恢复时优先比对指纹，目录变更即提示重新搜索；`PdfQualityCheckpoint.ts` 持久化逐文献状态台账（`success` / `conflict` / `skipped` / `failed`），支持暂停、继续、取消与多窗口冲突保护。

### 5.4 Wave 2 无冲突文件所有权矩阵（Track E–H）与 Post-Wave-2 集成者收口

> **前置条件与防碰撞约定**：
> 1. Wave 1 已合并、Post-Wave-1 集成者门禁全绿，且共享夹具 `tests/support/lifecycleFixtures.mjs` 已由 Integrator 预建并入库；四条轨道均只读消费该夹具。
> 2. **内联双语零词典碰撞**：PaperQuay 采用内联 `l('中文', 'English')` / `pickLocaleText(...)`（无共享 locale 词典文件碰撞）；Track F / G / H 新增的每一处用户可见文案**必须**内联双语包裹，避免合并后触发 Track E 的 `NOTES_I18N_GUARDED_FILES` 失败。
> 3. **新 IPC 纯工厂解耦**：Wave 2 期间，Track F（`pdfAttachmentHistory.cjs`）与 Track H（`pdfCandidateSources.cjs`）仅导出纯命令处理工厂并做直接/Mock 单测，**不提前写入 `electron/backend.cjs`**（避免暂态破坏 `ipcMcpRatchet`）；由 Post-Wave-2 Integrator 统一接线四表与重打 `preload.bundle.cjs`。
> 4. **CDP/axe/打包实机执行时机**：Wave 2 中 Track E 完成静态/单测验证并编写 `axeAudit.test.mjs` / `installerSmoke.mjs` / `lifecycleCdpSmoke.test.mjs` 脚本；面向完整合并态 UI 与新 IPC 的实机 `uiA11yI18n` 全检、`axeAudit`、`installerSmoke` 与 `lifecycleCdpSmoke` 统一在 **Post-Wave-2（完成 `npm run build` / `preload:bundle` 后）**执行。

| 轨道 | 独占写入范围（仓库相对路径） | 严禁触碰 | 快速验证命令 |
|---|---|---|---|
| **Track E · B5/B6 UI、Reader 状态与 CDP/a11y** | `src/features/reader/readerWorkspaceHeader.tsx`、`src/features/reader/documentReaderPdfOptions.ts`、`electron/backend/libraryAttachmentAvailability.cjs`、`tests/libraryAttachmentAvailability.test.mjs`、`tests/uiA11yI18n.test.ts`、`tests/axeAudit.test.mjs`、`tests/support/pdfFixtures.mjs`、`tests/support/installerSmoke.mjs`、新增 `tests/lifecycleCdpSmoke.test.mjs` | `src/features/literature/components/PaperAttachments.tsx`、`src/features/literature/components/AttachmentChangeDialog.tsx`、`electron/backend/pdfLocators.cjs`、`electron/backend/pdfQuality.cjs`、`tests/support/lifecycleFixtures.mjs`、Integrator 锁表文件 | `node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs tests/libraryAttachmentAvailability.test.mjs tests/readerAttachmentLifecycle.test.ts tests/readerVersionProgress.test.ts`（`uiA11yI18n`/CDP/axe 于 Post-Wave-2 合并后全跑） |
| **Track F · B7 多版本、真实导出与解绑历史** | 新增 `electron/backend/pdfAttachmentHistory.cjs`、`electron/backend/libraryAttachments.cjs`（导出 `safeRealpathSync` 与历史 handler 工厂）、`src/features/literature/components/PaperAttachments.tsx`、`src/features/literature/components/AttachmentChangeDialog.tsx`、`src/services/library.ts`、`tests/backupPdfVersions.test.ts`、`tests/pdfAttachmentDetails.test.ts`、`tests/pdfAttachmentDialog.test.ts`、新增 `tests/pdfAttachmentExportAndHistory.test.ts` | `src/features/reader/readerWorkspaceHeader.tsx`、`electron/backend/pdfLocators.cjs`、`electron/backend/pdfQuality.cjs`、`electron/backend/pdfAttachmentStore.cjs`、`tests/support/lifecycleFixtures.mjs`、Integrator 锁表文件 | `node --test tests/pdfAttachmentDetails.test.ts tests/pdfAttachmentDialog.test.ts tests/backupPdfVersions.test.ts tests/pdfAttachmentExportAndHistory.test.ts` |
| **Track G · B8 页面几何与定位迁移** | `electron/backend/pdfMetadataCommands.cjs`（仅 `extractTextPages` 几何/页标签扩展）、`electron/backend/pdfLocators.cjs`、`src/services/pdfLocators.ts`、`src/features/literature/components/PdfLocatorPanel.tsx`、`tests/pdfLocatorMigration.test.ts`、新增 `tests/pdfLocatorPanel.test.ts` | `electron/backend/pdfQuality.cjs`、`src/features/literature/components/PaperAttachments.tsx`、`src/features/literature/components/AttachmentChangeDialog.tsx`、`tests/support/lifecycleFixtures.mjs`、Integrator 锁表文件 | `node --test tests/pdfLocatorMigration.test.ts tests/pdfLocatorPanel.test.ts` |
| **Track H · B9 身份规则与 B10 候选适配器** | `electron/backend/pdfQuality.cjs`、新增 `electron/backend/pdfCandidateSources.cjs`、`src/services/pdfQuality.ts`、`src/features/literature/components/PdfQualityPanel.tsx`、`src/features/literature/components/PdfQualityCheckpoint.ts`、`tests/pdfQuality.test.ts`、`tests/pdfQualityPanel.test.ts`、新增 `tests/pdfCandidateSources.test.ts` | `electron/backend/pdfLocators.cjs`、`src/features/literature/components/PaperAttachments.tsx`、`src/features/literature/components/AttachmentChangeDialog.tsx`、`tests/support/lifecycleFixtures.mjs`、Integrator 锁表文件 | `node --test tests/pdfQuality.test.ts tests/pdfQualityPanel.test.ts tests/pdfCandidateSources.test.ts` |

**Post-Wave-2 集成者登记与收口步骤（运行 §7.1 全量门禁前必须完成）**：

1. 登记新增后端 `.cjs` 至 `tsconfig.checkjs.json`：`electron/backend/pdfAttachmentHistory.cjs`、`electron/backend/pdfCandidateSources.cjs`。
2. 登记新增 `.mjs` 测试至 `tsconfig.tests.mjs.json` 与 `docs/typecheck-backlog.md`：`tests/lifecycleCdpSmoke.test.mjs`（`tests/support/lifecycleFixtures.mjs` 已在 Post-Wave-1 登记）。
3. 将新 IPC 命令 `library_list_attachment_history`、`library_reopen_historical_attachment`、`library_query_external_pdf_candidates` 同步注册至四表：`electron/backend.cjs`、`electron/ipcAllowlist.cjs`、`electron/ipcCommandManifest.cjs`（含 `args` 校验；因三者均不写 RAG 索引或图谱，无需写入 `RAG_INDEX_WRITE_COMMANDS`/`GRAPH_INVALIDATING_COMMANDS`，若后续增加写命令须同步核对）及 `src/types/library.ts`。
4. **重打 preload 包**：在执行任何 Electron CDP / axe / 打包实机前，务必运行 `npm run preload:bundle`（或完整 `npm run build`），确保 `electron/preload.bundle.cjs` 包含新注册的 3 个 IPC 白名单项。
5. 同步 §7.2 全部 5 份活文档，先跑快速棘轮与 i18n 复检（`npm run preload:bundle; npm run typecheck; node --test tests/checkjsAllowlist.test.mjs tests/ipcMcpRatchet.test.ts tests/testTempHygiene.test.mjs tests/uiA11yI18n.test.ts`），绿灯后再执行 §7.1 全量发布门禁与 CDP/打包实机验收。

### 5.5 确定性本地夹具与离线替身策略

统一由 `tests/support/lifecycleFixtures.mjs`（基于 `pdf-lib` + 原始 PDF 对象构造，零真实外网）提供：

1. **Stage B/C 核心三件套（Adkins & Liebeck 1994，`10.2514/3.23779`，pp. 676–682）**：
   - 7 页英文原文（含可检索唯一测试词）；
   - 8 页候选（前 7 页相同 + 第 8 页混入下一篇摘要及另一 DOI `10.2514/3.23780`）；
   - 29 页中英交错双语 PDF（Type0/CID ToUnicode 流，复用 `pdfQuality.test.ts:95-103` 技术）。
2. **Stage C · B8 复杂版面夹具**：`/Rotate 90` 旋转页、自定义 `/MediaBox` + `/CropBox` 裁剪页、罗马/阿拉伯 `/PageLabels`、同页多处重复段落、跨页摘录、公式符号（`∫`/`∑`/`$E=mc^2$`）、纯图像零文本扫描页。
3. **Stage D · B9 13 样本全集**：① 一致 7p、② 同题不同 DOI、③ 预印本 vs 出版版、④ 缺失 DOI、⑤ 参考文献区 DOI 干扰、⑥ 刊物合订本、⑦ 电子文章号（`e1042`）、⑧ 封面 + 补充页、⑨ 纯扫描无文本、⑩ 截断/损坏字节（`%PDF-bad`）、⑪ 29p 中英交错、⑫ 8p 含额外首页、⑬ 作者/年份/卷期题录冲突（另附重复 SHA-256 样本）。
4. **Stage D · B10 离线替身**：通过注入 `fetchJson` 覆盖 Crossref/DOI/CORE 正常结构化返回、重复 DOI/URL 去重、HTTP 401/403 权限错误、HTTP 404 空结果、HTTP 500/超时错误，并断言测试期间未打开任何真实外网套接字。

### 5.6 Windows / CDP / 打包版 / Axe 实机操作手册与避坑清单

1. **隔离构建 Windows x64 未安装打包版（严禁污染 `release/` 或运行 NSIS `/S`）**：
   ```powershell
   # 先构建前端资源，再打包 unpacked 目录到 .tmp-work（electron/build.cjs 不自动跑 vite build）
   npm run build
   node electron/build.cjs --win --x64 --publish never --dir --config.directories.output=".tmp-work/$runId/package"
   ```
   - **严禁运行 `scripts/Run-Checks.ps1` 或静默安装 NSIS `/S`**：前者硬编码输出到 `release/`，后者因共享 `appId: dev.paperquay.app` 会卸载用户本机已安装的 PaperQuay。
2. **运行打包版 Smoke 与全链路 CDP 验收**：
   ```powershell
   node tests/support/installerSmoke.mjs --app-dir ".tmp-work/$runId/package/win-unpacked"
   node --test tests/lifecycleCdpSmoke.test.mjs
   ```
   - 启动打包版 `.exe` 时，`launchPaperQuay()` 必须同时传入 `electronBinaryPath` 与 **`appPath: null`**。
3. **Windows / CDP 必避 6 大坑点**：
   - **绝不把 `--user-data-dir` 放进 `%TEMP%`**：Windows Defender/安全策略会锁死 `%TEMP%` ACL 导致 `Error code 5` 单例锁崩溃，一律放 `.tmp-work/<runId>/user-data-*`。
   - **必传抗遮挡与沙箱参数**：`--no-sandbox --disable-gpu --disable-crash-reporter --disable-breakpad --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion`（否则后台窗口暂停 rAF/PDF.js 渲染且 `Page.captureScreenshot` 超时）。
   - **axe 扫描前等待 ≥700ms**：等待弹层/视图入场动画结束再调 `axe.run()`，避免透明度过渡导致 `color-contrast` 误报；同时确保扫描打开态的附件菜单、`AttachmentChangeDialog`、`PdfLocatorPanel`、`PdfQualityPanel`，逐条审查 `axe-report.json`（注意 `axeAudit.test.mjs:517` 仅豁免画布合成背景的 `color-contrast` serious incomplete，对 `label-content-name-mismatch` 及其他 serious/critical incomplete 零容忍）。
   - **原生文件对话框处理**：`library_select_pdf_files` / `backup_select_*` 在 CDP 中通过预置 `.paperquay-approved-roots.json` 覆盖授权 IPC 路径，并保留至少 1 次 `tests/support/windowsDialog.mjs`（`fillWindowsFileDialog`）真实原生框交互验证。
   - **直接 IPC 导入后刷新 UI**：直接调 `window.paperquay.invoke('library_import_pdfs', ...)` 不会自动广播渲染层刷新，断言 DOM 前先调用 `app.reload()`。
   - **高缩放与窄屏验收**：通过 CDP `Emulation.setDeviceMetricsOverride` 显式验证 `960×720` 与 `deviceScaleFactor: 1.5`，并切换 `zh-CN`/`en-US` 与深浅双主题。

---

## 6. 全局执行拓扑与关键路径（Critical Path）

```text
[Gate 0 · Integrator]
  Gate 0.1 基线快照与隔离环境 + 冻结 5 大契约 + Gate 0.2 增量 Schema 补列前置落位
        │
        ▼
[Wave 1 · P0 并行收口]
  ┌─────────────┬─────────────┬─────────────┬─────────────┐
  │  Track A    │  Track B    │  Track C    │  Track D    │
  │ 迁移/歧义/  │ 生命周期/   │ RAG屏障/    │ MCP旧入口/  │
  │ 写守卫      │ 净化/恢复   │ 异步围栏    │ 重建分发    │
  └──────┬──────┴──────┬──────┴──────┬──────┴──────┬──────┘
         └─────────────┴──────┬──────┴─────────────┘
                              ▼
[Integrator Merge 1 · P0 联调门禁 & Pre-Wave-2 夹具预建]
  登记 tsconfig + 对齐渲染层 aiSummary/rebuild 接线与 pdfAttachmentDetails 断言
  + 同步清单/类型 + 预建 tests/support/lifecycleFixtures.mjs（供 Wave 2 只读共享）
  → Track A–D 联调复跑 + typecheck + 棘轮 + UI 单测 + mcp:bundle + mcp-doctor --ci
                              │
                              ▼
[Wave 2 · Stage B/C/D 真并行收口]
  ┌─────────────┬─────────────┬─────────────┬─────────────┐
  │  Track E    │  Track F    │  Track G    │  Track H    │
  │ B5/B6 UI/   │ B7 多版本/  │ B8 几何与   │ B9 规则修复/│
  │ Reader/脚本 │ 导出/历史   │ 定位迁移    │ B10 适配器  │
  └──────┬──────┴──────┬──────┴──────┬──────┴──────┬──────┘
         └─────────────┴──────┬──────┴─────────────┘
                              ▼
[Integrator Merge 2 · 登记新 IPC/preload/tsconfig、活文档同步 & 全量发布门禁]
  登记 pdfAttachmentHistory.cjs / pdfCandidateSources.cjs / lifecycleCdpSmoke.test.mjs
  + 注册 3 项新 IPC + npm run preload:bundle + 同步 5 份活文档
  + 全量 lint/build/test/i18n/mcp/ui/axe/打包版 CDP 实机验收
                              │
                              ▼
[Sign-Off & Hygiene Cleanup]
  填报 B1–B10 签收记分卡 → 清理 .tmp-* 临时产物 → 复核 mcp-doctor --ci → 呈报用户升级项
```

**并行排障提示**：若全量测试在 Windows 出现并发争抢或挂起，启用 `$env:PAPERQUAY_TEST_DIAGNOSTICS='1'`（日志输出至 `.tmp-work/test-diagnostics/`）并用 `node --test --test-concurrency=1 <file>` 定位具体用例；禁止跳过失败断言。

---

## 7. 全量验证命令矩阵、活文档同步与收尾卫生

### 7.1 全量隔离验证命令（PowerShell 可直接执行）

确认已在当前会话设置 §3.1 的 `$runId`、`$runRoot`、`PAPERQUAY_DATA_DIR`、`PAPERQUAY_AUDIT_ROOT`、`PAPERQUAY_AXE_OUT_DIR`：

```powershell
# 0. 独立执行前置安全守卫（防止单独复制本段脚本时漏设隔离环境而触碰 %APPDATA%\PaperQuay）
if (-not $runId) { $runId = "lifecycle-20261229" }
if (-not $runRoot) { $runRoot = "$PWD\.tmp-work\$runId" }
New-Item -ItemType Directory -Force -Path $runRoot | Out-Null
if (-not $env:PAPERQUAY_DATA_DIR -or $env:PAPERQUAY_DATA_DIR -like "*AppData*") {
  throw "PAPERQUAY_DATA_DIR must be set to an isolated path such as $runRoot\mcp-doctor-probe"
}
if (-not $env:PAPERQUAY_AUDIT_ROOT) { $env:PAPERQUAY_AUDIT_ROOT = "$runRoot\audit" }
if (-not $env:PAPERQUAY_AXE_OUT_DIR) { $env:PAPERQUAY_AXE_OUT_DIR = "$runRoot\axe" }

# 1. 代码、类型、棘轮、构建与全量单测
npm run version:check
npm run lint
npm run build
npm test
node --test tests/checkjsAllowlist.test.mjs tests/ipcMcpRatchet.test.ts tests/testTempHygiene.test.mjs
git diff --check

# 2. MCP 打包与隔离 doctor（严禁省略 PAPERQUAY_DATA_DIR）
npm run mcp:bundle
node scripts/mcp-doctor.cjs --ci
npm run mcp:doctor

# 3. 技能合约与隔离漂移探测（不触碰外部目录）
node --test tests/skillsContract.test.mjs tests/paperquaySkills.test.ts
node scripts/sync-skills.cjs --check --target="$runRoot\skills-probe"
npm run skills:check   # 记录退出码与外部漂移差异，不自动 sync

# 4. UI 令牌、对比度、i18n 与实时 axe 无障碍审计
node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs tests/uiA11yI18n.test.ts
$env:PAPERQUAY_AXE = '1'
node --test tests/axeAudit.test.mjs

# 5. Windows x64 隔离打包版与全链路 CDP 验收
node electron/build.cjs --win --x64 --publish never --dir --config.directories.output=".tmp-work/$runId/package"
node tests/support/installerSmoke.mjs --app-dir ".tmp-work/$runId/package/win-unpacked"
node --test tests/lifecycleCdpSmoke.test.mjs
```

### 7.2 活文档与技能同步清单

Integrator 在最终合并时同步更新以下文件，确保工具数、参数契约、操作流程与“先预览→再提交→回读验证”示例与代码一致：

- `docs/USER_MANUAL.zh-CN.md`（桌面附件管理、换版/互换/解绑历史、定位迁移、质量检查与缺件补齐说明）
- `docs/MCP_AGENT_INTEGRATION.md`（65 工具清单、预览确认契约、错误码、旧译版兼容变化与 `inspect_pdf_identity` 示例）
- `docs/architecture/mcp-agent-flow.md`（附件生命周期读写流、跨进程锁与重建分发契约）
- `docs/notes-charter.md`（`pdf_locator_mappings` 证据列与锚点只读不覆写约束）
- `docs/ui-design-system.md`（附件区 6 态可用性、版本徽章、危险确认焦点与无障碍规范）

### 7.3 收尾工作区卫生清单（遵循 `AGENTS.md`）

1. **必须删除**：`.tmp-work/`、`.tmp-build/`、`.tmp-audit/`、`.tmp-test/`、会话生成的 `*.log` 与 `*.tsbuildinfo`，以及不再需要查验的本地 `release/` 产物。
2. **必须保留**：`node_modules/`、`packaging/mcp/`、`dist/`、`electron/preload.bundle.cjs`，以及用户既有未追踪资产（`scripts/`、`.claude/`、`.verification-*`、`.codex-temp`）。
3. **清理后终检**：执行 `node scripts/mcp-doctor.cjs --ci` 确认仍为 `9 pass / 0 warn / 0 fail`，并执行 `git diff --check` 确认零空白/冲突标记错误。

---

## 8. Go/No-Go 签收记分卡、止损回退协议与用户升级清单

### 8.1 B1–B10 签收记分卡模板

最终签收报告必须逐项填报以下表格（严禁以单测总数替代实机流程证据）：

| Batch | 核心退出判据 | 自动化测试证据 | 实机 / CDP / 打包版证据 | 退出码 | 已知说明 | 结论 |
|---|---|---|---|---|---|---|
| **B1** | 零/一/多原文幂等迁移、歧义持久化、合法核定、全写旁路封堵 | `pdfAttachmentStore.test.ts` 等 | 升级+重启+备份恢复记录 | | | PASS / BLOCKED |
| **B2** | 只读预览、未知≠零、大小写无关哈希、完整令牌校验 | `pdfAttachmentLifecycle.test.mjs` | 8p 警告+首末页预览截图 | | | PASS / BLOCKED |
| **B3** | 回执零绝对路径、原子 `.part`、无硬链接降级、跨进程互斥、10 故障点 | `pdfAttachmentMultiprocessRecovery.test.mjs` + `backupPdfVersions.test.ts` | 备份归档零路径核查 | | | PASS / BLOCKED |
| **B4** | 双快照复核、全异步写回代次护栏、`parse-edits`/图表隔离、暂停持续 | `ragPdfSourceBarrier.test.ts` + `mcpMineruSourceRevision.test.ts` | 旧词零命中日志 | | | PASS / BLOCKED |
| **B5** | 6 态可用性、空态、长路径、双窗口同步、独立进度、深浅/双语/窄屏/缩放 | `uiA11yI18n.test.ts` + `axeAudit.test.mjs` | 7/8/29p CDP 实机 + axe 报告 | | | PASS / BLOCKED |
| **B6** | 旧译版强预览+默认留文件、重建状态真实表达、MCP↔桌面等价 | `mcpAttachmentLifecycle.test.ts` + `translatedPdfMcp.test.ts` + `ipcMcpRatchet.test.ts` | 打包版备份恢复+重复操作 | | | PASS / BLOCKED |
| **B7** | 多版本共存、预置标签、临时读零任务、真实导出、解绑历史回看 | `pdfAttachmentExportAndHistory.test.ts` + `backupPdfVersions.test.ts` | 多版本恢复+外链缺失记录 | | | PASS / BLOCKED / DEFERRED |
| **B8** | 几何/旋转/裁剪/页标签、全候选匹配、证据落库、锚点零破坏 | `pdfLocatorMigration.test.ts` + `pdfLocatorPanel.test.ts` | 复杂版面人工复核记录 | | | PASS / BLOCKED / DEFERRED |
| **B9** | 作者/年/卷/期冲突、流式采样、6 精确标签、MCP 等价、13 样本矩阵 | `pdfQuality.test.ts` | 误报/漏报/耗时/RSS 表 | | | PASS / BLOCKED / DEFERRED |
| **B10** | 结构化外部适配器、隐私边界、批处理台账与指纹断点恢复 | `pdfCandidateSources.test.ts` + `pdfQualityPanel.test.ts` | 选定候选→B2 预览闭环 | | | PASS / BLOCKED / DEFERRED |

### 8.2 Hard Stop-Ship 触发条件与止损回退协议

**任一以下情况触发立即 NO-GO（阻断发布）**：

- 发生任何文献/附件/笔记/锚点数据丢失或 `paperId` 漂移；
- 换版后旧版内容在任意当前检索、图谱、正文或摘要通道泄漏；
- 共享文件、外链或非受管磁盘文件被误删或覆盖；
- 任意桌面 IPC 或 MCP 入口绕过预览令牌、乐观版本锁、只读模式或待恢复备份门禁；
- 持久化 `pdf_change_operations.result_json`、清空后 `recovery_json` 或 `.pqbackup` 归档中检出本机绝对路径；
- P0-1..P0-10 中任一项未闭环或打包版 Windows x64 实机验证未通过。

**止损与回退流程（承接原计划 §11.3）**：

1. 立即关闭受影响的附件写入口，保留只读诊断、附件列表查看与恢复能力。
2. 按 `pdf_change_operations` 逆序核查本次增量记录并逐项比对当前绑定；若其间存在人工后续修改，停止自动回滚并转人工处理。
3. 若涉及数据库结构不兼容，先在同版本隔离环境验证升级前快照与加密备份恢复流程，确认无损后再决定回退版本。

### 8.3 非阻断外部环境记录与用户决策升级清单

以下外部机器状态**不阻断仓库内阶段签收**，但必须如实写入签收记录并交由用户决策，执行者严禁自行改写：

1. **外部技能目录同步**：若 `npm run skills:check` 因 `C:\dev\skills` 或 `C:\Users\yusen\.agent-skills-canonical` 外部内容漂移退出 `1`，记录目标路径、差异与退出码，待用户明确批准后再执行 `npm run skills:sync`。
2. **本机 MCP 客户端配置升级**：当前机器外部客户端配置仍指向 49 工具旧包；待仓库内 65 工具包签收后，询问用户是否重新安装/同步本机客户端配置。
3. **Git 提交与推送**：全部未提交变更保留在工作区，待用户审阅签收证据后明确指定暂存路径、提交信息与推送时机。
