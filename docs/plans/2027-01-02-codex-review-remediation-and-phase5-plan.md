# PaperQuay Codex 红队审阅返工修复与 Phase 5 架构去债完整计划方案

> **文档状态**：**已全部收口并通过 Codex Round 8 最终只读红队复审签收（PASS · 0 P0 / 0 P1 / 0 P2）**。已完成本计划全部 18 项交付及 Round 3–Round 7 红队复审检出的全部边界与并发修复，本地全量门禁（`git diff --check` / `npm run lint` / `npm run build` / `npm run mcp:bundle` / `mcp-doctor --ci` / `npm test` 3,506 pass / 隔离 Electron 48 视图 + 24 组硬断言 CDP / `verify:desktop` 8/8）全绿。发布候选安装版实机验收与 16–256px 图标清晰度人工核验保留至发布阶段按 `docs/RELEASE.md` 执行。
>
> **创建 / 收口日期**：2027-01-02
>
> **适用基线**：PaperQuay `v0.15.1`（HEAD `34fa9a6`，叠加首轮未提交工作区改动 135 处 + 新增 24 个文件）
>
> **上游文档**：
> - 总体优化计划书（v2）：[`docs/plans/2027-01-01-comprehensive-ux-visual-architecture-overhaul-plan.md`](2027-01-01-comprehensive-ux-visual-architecture-overhaul-plan.md)
> - 首轮实施记录：[`docs/changes/2027-01-02-ux-visual-architecture-overhaul.md`](../changes/2027-01-02-ux-visual-architecture-overhaul.md)
>
> **覆盖范围**：全面吸收 Codex（`auto/gpt-6.3-astra`，`high`）独立只读红队审阅检出的 **3 项 P0 阻断缺陷、9 项 P1 发布前必修项、3 项 P2 验收/功能缺口**，并补全原计划 **Phase 5 全部架构去债**（4 个超大前端文件零破坏拆解、105 工具统一操作目录单一事实源重构、MCP/CLI/Worker 打包死链切断与按需加载），最终通过全量门禁与 Codex 复审。

---

## 零、问题总览与既有声明校准

### 0.1 本计划覆盖的 18 项明确交付条目

| 分类 | 编号 | 摘要 | 核心文件 |
| --- | --- | --- | --- |
| **P0 阻断（3 项）** | **P0-01** | 回滚恢复原目录后二次中断误搬原库并擦除 `secrets` | `electron/backend/backupImport.cjs` |
| | **P0-02** | 恢复目录身份校验失败后回滚误报成功并删除 `pending.json` | `electron/backend/backupImport.cjs` |
| | **P0-03** | `env-free` 同步误删用户显式只读/档位/目录策略（`PAPERQUAY_MCP_WRITE=off` 等） | `electron/shared/mcpClientDiagnostics.cjs`, `electron/backend/mcpClientConfig.cjs` |
| **P1 必修（9 项）** | **P1-01** | Vault Stage 2 吞掉非 `ENOENT` 读错、Windows 大小写重命名误删自身、写前未复核基线 | `electron/backend/noteVault.cjs` |
| | **P1-02** | SQLite 快照替换 3 处实现候选删除失败时误认候选库为已恢复原库并删真备份 | 新建 `electron/backend/sqliteSnapshotReplace.cjs` + 三处 Store 收口 |
| | **P1-03** | T3 24 MiB 页裁剪预算无在途预留与页内分块，实测峰值冲高至 40 MiB | `src/features/blocks/aiRepairBatchRunner.ts`, `BlockViewer.tsx`, `pdfBlockCrop.ts` |
| | **P1-04** | 耗尽重试的最后一次 429 忽略 `Retry-After` 且不更新共享冷却 | `src/features/blocks/aiRepairBatchRunner.ts` |
| | **P1-05** | PDF 质量巡检 >500 篇时 `validOutcomes` 拒绝保存，501 篇起断点停滞 | `src/features/literature/components/PdfQualityCheckpoint.ts`, `PdfQualityPanel.tsx` |
| | **P1-06** | RAG 写屏障超时后 `finally` 提前递减 `activeBarriers` 放行读 Worker | `electron/backend/ragWorkerHost.cjs` |
| | **P1-07** | 强退同步关库调用了生产 `createBackend()` 未导出的 `closeDatabasesSync` | `electron/backend.cjs`, `electron/main.cjs` |
| | **P1-08** | 笔记/批注历史引用丢失附件来源并在替换 PDF 后误跳新文档同页 | `noteStore.cjs`, `qaRetrievalToolbox.cjs`, `qaCitationJump.ts`, `papers.cjs` |
| | **P1-09** | MCP 预览异步过期覆写、预览期未禁用同步、后端对缺失指纹跳过校验 | `McpSettingsSection.tsx`, `McpClientsCard.tsx`, `mcpClientDiagnostics.cjs` |
| **P2 与 T1 补齐（3 项）** | **P2-01** | T2 六档容器断点（`479/480/639/640/799/800 px`）真实 Electron CDP 几何验收 | `tests/axeAudit.test.mjs` |
| | **P2-02** | SSE 组合帧 `event: ping` + `data: [KEEPALIVE]` 误抛 `invalid SSE JSON` | `electron/backend/sseStreamParser.cjs` |
| | **T1-EXT** | `BundledSkillsCard` 补齐计划要求的手动添加/移除自定义 Skills 目录入口 | `BundledSkillsCard.tsx`, `McpSettingsSection.tsx`, `appSettingsContract.cjs(.d.ts)`, `mcpClientConfig.cjs` |
| **Phase 5 架构去债（3 大项）** | **P5-FE** | 拆解 4 个超大前端文件（HEAD 基线 8,220 行 / 拆解前工作树 8,347 行 → 当前门面合计 3,620 行） | `useReaderDocument.ts`, `Reader.tsx`, `LiteratureLibraryView.tsx`, `useLibraryCatalog.ts` |
| | **P5-CAT** | 105 工具统一操作目录单一事实源（SSOT）重构 | 新建 `electron/core/operations/*`, `schemaValidator.cjs`; 瘦身 `buildUnifiedCatalog.cjs`, `mcpTools.cjs` |
| | **P5-BND** | 切断 `backupImport.cjs` 与 `adm-zip` 死链 + `knowledgeMcpService` 按 domain 懒加载 | `backupSources.cjs`, `utils.cjs`, `knowledgeMcpService.cjs`, `scripts/bundleMcpConfig.cjs` |

### 0.2 验收文档诚实度校准

本轮已同步收紧 [`docs/plans/2027-01-01-comprehensive-ux-visual-architecture-overhaul-plan.md`](2027-01-01-comprehensive-ux-visual-architecture-overhaul-plan.md) 与 [`docs/changes/2027-01-02-ux-visual-architecture-overhaul.md`](../changes/2027-01-02-ux-visual-architecture-overhaul.md) 的状态与口径：
- 撤回「已全部实施并通过全量门禁验收」的提前定论，改为「首轮实施已落盘，待按本计划完成 Codex 审阅返工与 Phase 5 架构去债后复审收口」；
- 明确标注对比度范围：`--pq-reader-body` 阅读正文通过 WCAG AAA（`>= 7:1`），其他主要语义与辅助文本通过 WCAG AA（`>= 4.5:1`），焦点环与非文本元素 `>= 3:1`；
- 明确标注 `T4` 图标已由 Codex 通过内存重算与 `public/icon.png`、`public/icon.ico`（8 档尺寸 16–512px）逐字节比对一致，安装版实机清晰度待发布候选阶段人工核验。

---

## 一、P0 阻断缺陷修复方案（3 项）

### P0-01 & P0-02：备份恢复回滚状态机二次中断与拓扑不明 fail-closed

- **目标文件**：`electron/backend/backupImport.cjs`（核心区间 `L27, L191-210, L232-315, L1828-1865, L2066-2320`）
- **根因**：
  1. **二次中断误搬原库（P0-01）**：在 `runRollbackStep('dataDir', ...)`（`L2206-2223`）中，若 `oldDataDir` 已搬回 `base.dataDir` 但在持久化 `rollbackProgress.dataDir = true` 前进程退出，重启重入 `rolling-back` 时 `completedSwaps.dataDir === true`、`rollbackProgress.dataDir === false`，代码无条件对 `base.dataDir` 调用 `scrubPlaintextSecretsInDir(base.dataDir)` 并将其移至 `.failed-*`，随后因 `oldDataDir` 已不存在而彻底丢失生产目录。
  2. **未落盘 `completedSwaps` 与身份不明误报成功（P0-02）**：当 `oldDataDir` 存在、当前 `base.dataDir` 非空且未通过 `hasExpectedRestoredDataIdentity()` 校验，而 `completedSwaps.dataDir` 尚未落盘时，`dataPartiallyDisplaced`（`L2070-2071`）要求 `!(await exists(base.dataDir))`，因而 `dataWasSwapped` 被误判为 `false`，回滚直接跳过 `dataDir` 恢复并清理 `pending.json` 返回 `rolled-back`。
- **精确修复设计**：
  1. **强化 `dataWasSwapped` 判定（`L2070-2073`）**：
     - 只要满足以下任一条件，即认定已进入数据目录切换阶段（`dataWasSwapped = true`）：
       - `swaps.dataDir === true`
       - `pending.rollbackDataWasSwapped === true`
       - `Boolean(pending.oldDataDir && await exists(pending.oldDataDir))`（无论当前 `base.dataDir` 是否为空或是否存在！）
       - `pending.mode === 'import' && pending.restoreStageMarker === true && await hasExpectedRestoredDataIdentity(base.dataDir, pending)`
  2. **拓扑 + 身份四象限判重（`runRollbackStep('dataDir', ...)`，`L2206-2244`）**：
     在执行任何 `scrubPlaintextSecretsInDir` 或 `moveDir` 前，实时探测 `liveExists`、`liveEmptyOrMarkerOnly`、`oldExists`、`liveIsThisImportStaging = (pending.mode === 'import' && await hasExpectedRestoredDataIdentity(base.dataDir, pending))`：
     - **象限 1（原库已归位，二次中断幂等收敛）**：`!oldExists && liveExists && !liveEmptyOrMarkerOnly`：
       - 若 `pending.mode === 'import'` 且 `!liveIsThisImportStaging`：确认原库已归位，`base.dataDir` **严禁** `scrubPlaintextSecretsInDir` 或搬移，仅清理残留的 `PRE_IMPORT_MARKER_FILE` 并标记 `rollbackProgress.dataDir = true`；
       - 若 `pending.mode === 'rollback'` 且 `originalSelectedDir` 存在：同理确认原库已归位并标记完成。
       - 若 `!oldExists && liveIsThisImportStaging`（原库缺失但 live 仍是本次导入产物）：fail-closed 抛 `ROLLBACK_FAILED`（保留 `pending.json`）。
     - **象限 2（标准回滚：原库仍在 `oldDataDir`，live 为空/仅 marker 或明确属于本次导入/回滚目标）**：
       - 仅当 `liveExists && !liveEmptyOrMarkerOnly` 且（import 模式命中 `liveIsThisImportStaging`，或 rollback 模式验证可安全迁回 `originalSelectedDir`）时：
         - import 模式才允许先 `scrubPlaintextSecretsInDir(base.dataDir)` 再 `moveDir(base.dataDir, targetFailedDir)`；
         - rollback 模式遵守 `tests/backupImport.test.ts:396-485`（S4），绝不生成 `.failed-*`，迁回 `originalSelectedDir`；
       - 若 `liveEmptyOrMarkerOnly`，清理空/marker-only 目录后把 `oldDataDir` 搬回 `base.dataDir`。
     - **象限 3（拓扑冲突 / live 身份不明，P0-02）**：`oldExists && liveExists && !liveEmptyOrMarkerOnly && !liveIsThisImportStaging`（import 模式）：
       - 立即 **fail-closed 抛 `ROLLBACK_FAILED`**（明确诊断消息：live 目录身份与本次 `restoreId` 不匹配且 `oldDataDir` 仍存在）；
       - **严禁**调用 `scrubPlaintextSecretsInDir(base.dataDir)`、**严禁**搬移 `base.dataDir`、**严禁**删除 `pending.json` 与 `oldDataDir`，最终步态保持 `rollback-failed`。
     - **象限 4（仅存在 `oldDataDir`，`base.dataDir` 不存在）**：直接 `moveDir(pending.oldDataDir, base.dataDir)`。
  3. **清理门禁（`L2309-2312`）**：只有当 `rollbackErrors.length === 0` 且确认 `!oldExists`（或从未发生目录迁移）时，才允许进入 `rolled-back` 并清理 `pending.json`；否则强制落 `rollback-failed` 保留 `pending.json`。
- **回归测试（`tests/phase0StorageSafety.test.ts`）**：
  - 故障注入 1：`moveDir(oldDataDir, dataDir)` 成功后立即中断持久化 `rollbackProgress.dataDir = true`，重启复跑回滚 -> 验证原库 `secrets` 完好留存、未被移入 `.failed-*`、无空目录；
  - 故障注入 2：`oldDataDir` 存在 + `base.dataDir` 非空且 marker 不匹配 + `completedSwaps.dataDir === false`（含无 staging 与有 staging 两种拓扑）-> 验证返回 `ROLLBACK_FAILED`、`pending.json` 留存、原库与 live 均未被破坏。
  - 既有测试回归：`tests/backupImport.test.ts`（S3/S4）、`tests/backupPackage.test.ts`。

### P0-03：`env-free` 同步严守用户只读与策略键边界

- **目标文件**：`electron/shared/mcpClientDiagnostics.cjs`（`L34-40, L2534-2553, L2830-2910`）、`electron/backend/mcpClientConfig.cjs`（`L487-493`）、`tests/phase1McpSettings.test.ts`（`L40-67`）
- **根因**：应用在标准模式仅注入 `ELECTRON_RUN_AS_NODE` 与 `PAPERQUAY_MCP_ALLOW_PARALLEL`（`dataDir` 始终经 `--data-dir` 传参），但 `PAPERQUAY_MANAGED_ENV_KEYS` 误纳入了用户策略键 `PAPERQUAY_MCP_WRITE`、`PAPERQUAY_MCP_PROFILE`、`PAPERQUAY_DATA_DIR`，导致切到 `env-free` 时把用户显式 `PAPERQUAY_MCP_WRITE=off` 删掉并重新开放写权限。
- **精确修复设计**：
  1. 将 `PAPERQUAY_MANAGED_ENV_KEYS` 收缩为应用自身托管的启动/并行写键：
     `Object.freeze(['ELECTRON_RUN_AS_NODE', 'PAPERQUAY_MCP_ALLOW_PARALLEL'])`。
  2. 明确单独定义 `PAPERQUAY_USER_POLICY_ENV_KEYS = Object.freeze(['PAPERQUAY_MCP_WRITE', 'PAPERQUAY_MCP_PROFILE', 'PAPERQUAY_DATA_DIR'])`：
     - `resolveTargetEnv(..., { envFree: true })` **只删除 `PAPERQUAY_MANAGED_ENV_KEYS`**，完整保留全部 `PAPERQUAY_USER_POLICY_ENV_KEYS` 与其他用户自定义环境变量。
     - 当目标客户端在 `env-free` 模式下写入时，若 `existingEnv` 存在 `PAPERQUAY_USER_POLICY_ENV_KEYS`：
       - 对于支持保留用户 `env` 的标准客户端（JSON `mcpServers` / Codex TOML）：保留原有用户策略键，**仅剥离 `PAPERQUAY_MANAGED_ENV_KEYS`**（因此 `PAPERQUAY_MCP_WRITE=off` 与 `PAPERQUAY_MCP_PROFILE=core` 保持生效，不会被静默解除！）；
       - 若某一目标格式/模式要求彻底删除整个 `env` 块而原配置含有 `PAPERQUAY_USER_POLICY_ENV_KEYS`，必须在预览（`previewMcpClientSync`）与同步（`syncMcpClientConfigsAtomic`）阶段显式报告策略冲突并拒绝静默丢弃。
  3. 同步修正 `tests/phase1McpSettings.test.ts:40-67` 的错误预期，并新增行为测试：构造含 `PAPERQUAY_MCP_WRITE=off` + `PAPERQUAY_MCP_PROFILE=core` + 自定义变量的 TOML/JSON，经 `env-free` 同步后再用实际解析函数与 MCP 写权限/profile 判定逻辑（`knowledgeMcpService` / `mcpTools`）验证仍处于只读与 `core` 档位。

---

## 二、P1 发布前必修方案（9 项）

### P1-01：Vault Stage 2 读错保护、Windows 大小写同文件判定与写前基线复核

- **目标文件**：`electron/backend/noteVault.cjs`（`L447-555, L1660-1835`）
- **精确修复设计**：
  1. **严格区分不存在与 IO 错误**：新增辅助函数 `isNotFoundFsError(error)`，仅 `error?.code === 'ENOENT' || error?.code === 'ENOTDIR'` 返回 `true`；在目标文件读取（`L1677-1686`）、后缀冲突文件读取（`L1707-1715`）及旧路径清理读取（`L1794-1798`）中，凡非 `ENOENT`/`ENOTDIR` 错误（`EPERM`/`EACCES`/`EBUSY`/`EIO` 等）一律阻断本次写入（`stats.skipped += 1; continue`）或置 `canRemovePrevious = false`，严禁视作文件不存在继续覆盖或删除。
  2. **Windows 大小写重命名同文件防护（`L1788-1826`）**：新增 `isSamePhysicalVaultPath(pathA, pathB, statFn)` —— 在 `win32` 下先比对 `path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()`，跨平台再辅以 `lstat` 的 `dev && ino` 相等判定；命中同文件时跳过旧路径冲突副本生成与 `remove(previousAbs)`，仅更新 `manifest.files[note.id] = rel`。
  3. **最终 `writeFile` 前二次基线哈希复核（`L1759-1772`）**：在 `yield { type: 'writeFile', ... }` 之前重新读取目标文件：若遇非 `ENOENT`/`ENOTDIR` 错则跳过写入；若文件出现新的外部偏离（与初读哈希不同且偏离基线哈希），先写出 `STAGE2_CONCURRENT_EDIT` 冲突副本（冲突副本写出失败则放弃覆盖并 `skipManifestUpdate = true`）；全程严守取消后零盘写契约（`tests/noteVaultCancel.test.ts`）。
- **回归测试（`tests/phase0StorageSafety.test.ts`）**：注入 `EBUSY`/`EACCES` 读错确认零覆盖/零删旧文件；测试 Windows 仅改大小写重命名保留目标文件；测试 Stage 2 初读与终写间隙外部修改触发冲突副本。

### P1-02：统一三处 SQLite 快照替换并杜绝候选误认原库

- **目标文件**：新建 `electron/backend/sqliteSnapshotReplace.cjs`（登记 `tsconfig.checkjs.json`），改造 `electron/backend/libraryDatabaseStore.cjs`（`L3957-4106`）、`electron/backend/noteStore.cjs`（`L2382-2525`）、`electron/backend/rag/snapshotReplace.cjs`（保留 `replaceRagDatabaseWithSnapshot` 导出壳转发至共享 helper，保持 `ragStore.cjs <= 400 行` 门禁）
- **精确修复设计**：
  1. 共享 helper 参数化：`dbPath`, `snapshotPath`, `validateCandidate(probe)`, `backupLiveDb(backupPath)`, `closeLiveDb()`, `reopenLiveDb()`, `replaceOptions`（完整支持 `retryDelaysMs`/`sleepFn`/`renameFn`/`rmFn`/`copyFileFn`）。
  2. 回滚状态机明确区分 `candidateCleared = !installedCandidate`：
     - 当 `installedCandidate === true` 发生重开/后处理错误时，删除候选 `dbPath`（及 `-wal`/`-shm`）后**必须验证 `!fs.existsSync(dbPath)`** 才置 `candidateCleared = true`（严禁 `.catch(() => {})` 后假装清理成功）；
     - 若 `!candidateCleared`，直接跳过 `reopenLiveDb()` 的“已恢复”认定，保持 `liveRestored = false`，**完整保留 `backupPath` 与 `displacedPath`**，并抛出包含原始错误与候选删除失败详情的 `SNAPSHOT_ROLLBACK_FAILED` 错误；
     - 仅当 `candidateCleared === true` 且确认恢复原活库（未发生位移，或已成功把 `displacedPath`/`backupPath` 搬回 `dbPath`）并 `reopenLiveDb()` 成功时，才允许置 `liveRestored = true` 并在 `finally` 清理临时备份文件。
- **回归测试（`tests/phase0StorageSafety.test.ts`）**：三处 Store 均补“候选已安装 -> 重开失败 -> 候选 `rm` 持续失败”组合测试，断言 `liveRestored` 未触发、`backupPath`/`displacedPath` 均未被删除。

### P1-03 & P1-04：T3 视觉重析严格 24 MiB 字节预算与最终 429 冷却

- **目标文件**：`src/features/blocks/aiRepairBatchRunner.ts`（`L552-577, L686-946`）、`src/features/blocks/BlockViewer.tsx`（`L1303-1324`）、`src/features/pdf/pdfBlockCrop.ts`（`L552-705`）
- **精确修复设计**：
  1. **P1-04 最终 429 冷却（`aiRepairBatchRunner.ts:552-577`）**：
     - 将 `retryAfterMs = extractAiRepairRetryAfterMs(error)`、`delayMs` 计算与 `cooldownUntil = Math.max(cooldownUntil, Date.now() + delayMs)` **上移至 `if (item.retryCount < effectiveMaxRateLimitRetries)` 之前**；
     - 这样无论当前块是否还有重试次数，都会立刻更新全局共享 `cooldownUntil`（多个并发 429 返回不同 `Retry-After` 时取 `Math.max`），主循环在派发下一个块前强制等待冷却期结束。
     - 同步更新 `tests/aiRepairBatchRunner.test.ts:482`（`sleepCalls.length` 由 3 更新为 4，真实反映第 4 次 429 对后续块的冷却）并新增“耗尽重试最终 429 尊重 `Retry-After`”与“并发不同 `Retry-After` 取最大值”用例。
  2. **P1-03 严格 24 MiB 预算调度（`aiRepairBatchRunner.ts:686-946`）**：
     - **零破坏回调签名**：复用现有 `loadPageCrops(pageIndex, pageBlocks, signal)`，增加可选参数 `estimatedBytesPerBlock?: number`（默认 `512 * 1024`，并按已观察到的真实 `estimateCropBytes` 动态滚动更新安全上界）。
     - **同步在途预留 + 页内分块**：
       - 调度器维护 `totalRetainedBytes`（已驻留未消费切片）与 `reservedInFlightBytes`（正在解码中的预留字节），定义 `effectiveUsedBytes = totalRetainedBytes + reservedInFlightBytes`；
       - 加载某页块前，计算 `available = maxBytes - effectiveUsedBytes`。若 `available < estimatedBlockBytes` 且仍有其他在途加载或已驻留块（`activePages > 0 || reservedInFlightBytes > 0 || totalRetainedBytes > 0`），必须挂起等待消费释放；仅当完全空载（`effectiveUsedBytes === 0`）时放行最小 1 块，防止单块自身超预算死锁；
       - 按 `chunkSize = Math.max(1, Math.min(unloadedPageBlocks.length, Math.floor(available / estimatedBlockBytes)))` 切出**页内子集**（确保当前请求块在子集首位），同步叠加 `reservedInFlightBytes += chunkBlocks.length * estimatedBlockBytes` 再异步调用 `loadPageCrops(pageIndex, chunkBlocks, signal)`；
       - `finally` 归还预留字节；resolve 后若 `totalRetainedBytes > maxBytes`，保留当前已认领块并立即驱逐同页未认领切片放回待加载队列，使常驻内存严格收敛于 `<= maxBytes`；
       - 取消/结束时清空所有预留与暂存映射并唤醒全部等待队列，防悬挂 Promise。
     - **消除双份驻留与借用页泄漏**：
       - `pdfBlockCrop.ts` 为 `getPdfPageBlockCropDataUrls` 增加可选 `skipCache?: boolean`（批量重析传 `true`，避免切片同时进入全局 `cropDataUrlCache` 导致双倍内存）；
       - `BlockViewer.tsx:1310` 传入当前 `activePageNumber`，让 `pdfBlockCrop.ts:427` 对远离当前页（`>5` 页）的借用页及时执行 `cleanup()`。
     - **回归测试（`tests/phase1VisualReparseConcurrency.test.ts`）**：
       - 将原“同页共享解码”用例预算校准为覆盖两块（如 `1200 B`）避免自相矛盾；
       - 新增严格峰值测试：单页 40 块 × 1 MiB（24 MiB 预算）、多页同时解码 16 并发、以及取消中途释放，严格断言 `peakRetainedBytes <= maxBytes`（且 `peakInFlightPlusRetained <= maxBytes` 或单块兜底边界）。

### P1-05：PDF 质量巡检 >500 篇大库断点续传

- **目标文件**：`src/features/literature/components/PdfQualityCheckpoint.ts`（全文）、`src/features/literature/components/PdfQualityPanel.tsx`（`L271-415, L583-586, L680-687`）
- **精确修复设计（保持 `version: 1` 向后兼容）**：
  1. `InspectionPlan` 新增可选字段 `outcomeSummary?: { success: number; conflict: number; skipped: number; failed: number; total: number }`。
  2. **三层解耦存储**：
     - **完整完成集合**：`completedPaperIds: string[]` 解除 500 条限制（校验元素去重、非空字符串且全部属于 `plan.papers`，数量 `<= plan.papers.length`），作为恢复跳过与进度统计的唯一真源；
     - **全量计数摘要**：`outcomeSummary` 精确累计全部已完成文献的 4 类结果数与总数（单篇重跑覆盖旧状态时先减旧类再加新类），`validPlan` 校验非负整数且 `total === success + conflict + skipped + failed`；
     - **有界展示账本**：落盘前将 `outcomes` 经 `trimRecentOutcomes(outcomes, 500)` 按 `updatedAt`（同时间按 `paperId` 稳定序）截断保留最近 500 条，`validOutcomes` 继续维持 `<= 500` 上限防护（5000 篇总持久化约 0.75–1.15 MiB，远低于 Chromium `localStorage` 5 MiB 上限）。
  3. **一致性校验与 UI 进度**：
     - `validPlan` 校验 `completedPaperIds`、`completed` 与 `outcomeSummary` 互相一致（禁止伪造未在 `papers` 内的 ID）；
     - `PdfQualityPanel.tsx:585` 横幅进度改为 `Math.max(saved.completedPaperIds?.length ?? 0, saved.completed.length) + ' / ' + saved.papers.length`；
     - **静态守卫红线**：严格遵守 `tests/pdfQualityPanel.test.ts:500-526`，`PdfQualityPanel.tsx` 内所有汉字（含注释）均放在 `l(...)` 内，代码注释使用英文。
- **回归测试（`tests/phase3LibraryAndPerf.test.ts` + `tests/pdfQualityPanel.test.ts`）**：新增 501 篇、1000 篇、5000 篇及乱序并发完成后重开续跑测试，断言每次 `checkpoint.save()` 返回 `true` 且重启不重扫前 501+ 篇。

### P1-06：RAG 写屏障超时后彻底隔离读 Worker

- **目标文件**：`electron/backend/ragWorkerHost.cjs`（`L116-120, L349-376, L437-515`）
- **精确修复设计**：
  1. 仅针对 `BARRIER_METHODS`（`compactStorage` / `migrateVectorQuantization` / `replaceWithSnapshot`）的执行路径：
     - 当 `postCallToWorker(writer, 'writer', method, args)` 抛出 `RAG_WORKER_TIMEOUT`（或任意未确认写线程已结束的超时错误）时，在 `finally` 递减 `activeBarriers` **之前**：
       - 立即置 `writerReady = false`，从活跃句柄摘除该卡死 `writer`；
       - 调用 `await closeSingleWorker(writer, 'writer', { timeoutMs: 0 })` 强制终止该卡死写线程并拒绝其挂起请求；
       - 等待旧写线程 `terminate()` 彻底结束后，才在 `finally` 中递减 `activeBarriers`。
     - 由此保证：在卡死写线程完全退出之前，`ensureReadWorker()` 因 `activeBarriers > 0 || !writerReady` 绝不会拉起读 Worker 访问正在替换的 SQLite 文件。
  2. 普通非 barrier 读/写调用超时仍维持原有“仅拒绝当前 Promise、不杀 Worker”语义，100% 兼容 `tests/ragWorkerHost.test.ts:82`。
- **回归测试（`tests/phase3RagAndBackendHardening.test.ts`）**：新增“受控写 Worker 挂起 `replaceWithSnapshot` 触发 `RAG_WORKER_TIMEOUT` 同时并发发起 `getChunkContext`”测试，断言在旧写 Worker 终止前绝无读 Worker 启动，终止后可干净重建并继续服务。

### P1-07：暴露真实 `backend.closeDatabasesSync()` 闭环强退同步关库

- **目标文件**：`electron/backend.cjs`（`L452-495, L710-735`）、`electron/main.cjs`（`L981-1030`）、`tests/phase3MainAndConcurrency.test.ts`（`L1030-1052`）
- **精确修复设计**：
  1. 在 `createBackend()` 闭包内定义幂等 `closeDatabasesSync()`：
     - 独立 `try/catch` 清理 `calibrationTimer`、调用 `context.noteIndexer?.close?.()`、`noteStore.close()`、`store.close()`，任一步异常不阻断其余库关闭；
     - `closeBackend()` 内部直接复用 `closeDatabasesSync()`，避免逻辑分叉；
     - 在 `createBackend()` 返回对象（`backend.cjs:729`）中显式导出 `closeDatabasesSync`。
  2. `electron/main.cjs:984-1004` 强退定时器直接调用 `backend.closeDatabasesSync()`（保留兜底防御）。
  3. 修正 `tests/phase3MainAndConcurrency.test.ts:1030-1052`：新增对真实 `createBackend()` 返回对象接口形状的断言（必须具备 `typeof backend.closeDatabasesSync === 'function'`）以及 `comparisonMatrixStore.close()` 排空 Promise 永不 resolve 时的强退同步关库实测。

### P1-08：笔记与批注历史引用全链路附件身份持久化与跳转守卫

- **目标文件**：
  - `electron/backend/noteStore.cjs`（`L53-81, L110-130, L349-378, L1260-1274, L1500-1590`）
  - `src/types/notes.ts`（`L29-36`）
  - `electron/mcp/domains/papers.cjs`（`L271-333`）
  - `electron/backend/qaRetrievalToolbox.cjs`（`L2060-2090`）
  - `src/features/reader/hooks/qaCitationJump.ts`（`L90-195`）
  - `tests/phase0QaCitations.test.ts`（`L305-378`）
- **精确修复设计**：
  1. **SQLite 落库与读取（`noteStore.cjs` & `papers.cjs` & `notes.ts`）**：
     - 通过幂等 `ensureColumn` 为 `notes` 表新增 `pdf_attachment_id TEXT`、`pdf_content_hash TEXT`、`pdf_source_revision INTEGER` 三列；
     - `saveNote` 写入 `pdfLocation.{attachmentId, contentHash, sourceRevision}`，`rowToNote` 读回至 `pdfLocation`（向后兼容旧行，三列均为 `null` 时不伪造）；
     - `src/types/notes.ts` 的 `NotePdfLocation` 补齐三字段类型；`electron/mcp/domains/papers.cjs` 的 `listAnnotations` SQL 同步 SELECT 并返回三字段。
  2. **检索候选保真提取（`qaRetrievalToolbox.cjs:2063-2090`）**：
     - `normalizeNoteCandidate(row)` 按优先级从 5 类来源（`row.attachmentId` / `row.pdf_attachment_id` / `row.pdfLocation?.attachmentId` / 同页匹配锚点 `anchors` JSON）提取 `attachmentId`、`contentHash`、`sourceRevision`；**严禁**从当前文献 `primaryAttachmentId` 回填！
  3. **跳转守卫去绕过（`qaCitationJump.ts:96-104, 176-190`）**：
     - **批注分支**：当需要定位 PDF（有效页码或命中批注块）时，去掉 `citation.attachmentId &&` 绕过，按 `effectiveSource = hasSourceIdentity(citation) ? citation : (matchedAnnotationSource ?? {})` 统一经 `matchesAttachment(currentDocument, effectiveSource)` 校验；在 `sourceRevision >= 1` 或非主附件下，缺失来源的历史 `[ANN*]` 严格返回 `mismatch-attachment`；
     - **笔记分支**：去掉 `!citation.attachmentId ||` 绕过；来源不匹配或旧版无来源（`sourceRevision >= 1`）时，仍返回 `kind: 'open-note'` 打开笔记正文，但强制 `pageIndex: null, highlightTarget: null` 并附带来源核对提示，绝不误跳至替换后的新 PDF。
  4. **回归测试（`tests/phase0QaCitations.test.ts`）**：修正 `L305/366` 为“当前版 `ANN1` 携带完整来源”并通过，新增从真实 `normalizeNoteCandidate` → `registerNoteEvidence` → `resolveQaCitationJumpAction` 端到端链路测试（覆盖 `sourceRevision === 0` 兼容、`sourceRevision >= 1` 历史无来源拦截、及换版附件拦截）。

### P1-09：MCP 配置预览代次防过期与指纹强校验闭环

- **目标文件**：`src/app/settings/McpSettingsSection.tsx`（`L230-325`）、`src/app/settings/mcp/McpClientsCard.tsx`（`L103-185`）、`electron/shared/mcpClientDiagnostics.cjs`（`L2884-2893`）
- **精确修复设计**：
  1. **前端预览代次 + 签名锁（`McpSettingsSection.tsx` & `McpClientsCard.tsx`）**：
     - 维护 `previewRequestGenRef` 与当前状态签名 `currentSyncSignature = JSON.stringify({ paths: [...selectedClientPaths].sort(), launchMode: selectedLaunchMode, allowParallelWrite })`；
     - 发起 `previewMcpClientSync` 前递增代次并记录请求签名；返回时若代次或签名已变化直接丢弃旧结果，不覆写 `previewReport` 与 `previewFingerprints`；
     - `McpClientsCard.tsx` 在 `previewing === true` 时禁用“一键写入/更新选中项”按钮；
     - 若用户直接点击“一键写入”或策略横幅“同步至已接入客户端”而当前无有效匹配指纹，前端先自动静默调用一次 `previewMcpClientSync` 获取最新完整指纹映射，再带完整 `expectedFingerprints` 提交写入。
  2. **后端严格指纹校验（`mcpClientDiagnostics.cjs:2884-2893`）**：
     - 保留 `expectedFingerprints === undefined`（未传对象）的兼容直调能力；
     - 一旦调用方传入了 `expectedFingerprints` 对象（`expectedFingerprints != null`），对 `targets` 中每一个目标路径，都必须查到非空字符串 `expectedFp` 且 `expectedFp === mutation.fingerprint`；**缺失键或空串一律抛 `CONFIG_CONFLICT`**，杜绝静默跳过。
- **回归测试（`tests/phase1McpSettings.test.ts`）**：新增慢预览返回被后发切换丢弃测试、预览中同步按钮禁用测试、以及传入不完整 `expectedFingerprints` 后端拒绝写入测试。

---

## 三、P2 验收缺口与 T1 扩展补齐方案（3 项）

### P2-01：T2 工具栏六档容器断点真实 Electron CDP 几何验收

- **目标文件**：`tests/axeAudit.test.mjs`（约 `L820` 后新增专门检查块，复用已启动的隔离 Electron 实例与 `setDeviceMetrics` / `clearDeviceMetrics`）
- **精确验收设计**：
  1. 固定文库三栏分栏宽度 `paperquay-literature-category-sidebar-width-v1 = '220'`、`paperquay-literature-details-width-v1 = '360'`（3 栏下非中栏开销恒定，视口宽 `~1115..1440px` 即可无缝覆盖全部 6 档工具栏宽度而不跨 `1040px` 抽屉跳变）。
  2. 针对 `targetWidth ∈ [479, 480, 639, 640, 799, 800]`（同时覆盖 `zh-CN` 与 `en-US` 及筛选计数/多文献数量场景）：
     - 通过 `setDeviceMetrics` + 双 `requestAnimationFrame` + 1 次误差闭环校正，将 `header.pq-toolbar` 实测宽度收敛至 `Math.abs(actualWidth - targetWidth) <= 1`；
     - 断言 1：工具栏无横向溢出（`row.scrollWidth <= row.clientWidth + 1` 且 `header.scrollWidth <= header.clientWidth + 1`）；
     - 断言 2：遍历每个可见按钮（`width > 0 && height > 0`），验证按钮不越出 `headerRect`（容差 `1px`）；
     - 断言 3：按钮内 `svg` 实际尺寸 `width >= 13.5 && height >= 13.5`（对应 `h-3.5`/`h-4` 图标，杜绝被挤压成小点）且 SVG 四边不越出按钮边界；
     - 断言 4：纯图标态按钮的 SVG 水平/垂直居中偏差 `<= 1.5px`；
     - 断言 5：逐档校验断点显隐（`479` 隐藏视图与全部按钮文案 → `480` 显示视图与全选文案 → `639` 筛选/导入仍纯图标 → `640` 筛选/导入显文案 → `799` 排序仍纯图标 → `800` 排序显文案）。

### P2-02：SSE 组合帧 `event: ping` + `data: [KEEPALIVE]` 修复

- **目标文件**：`electron/backend/sseStreamParser.cjs`（`L443-478`）
- **精确修复**：在 `isIgnorableSseKeepaliveFrame(data, eventName = '')` 中，保持 `normalizedEvent === 'error'` 优先返回 `false`（绝不吞错误帧），将明确允许的心跳文本白名单（`lower === '[keepalive]' || lower === 'keepalive' || lower === 'keep-alive' || lower === 'ping' || lower === 'heartbeat'`）判断**前置到 `normalizedEvent === 'ping' | ...` 分支之前**。
- **回归测试（`tests/phase2AiLongDocAndStreaming.test.ts`）**：补 `event: ping\ndata: [KEEPALIVE]`、`event: heartbeat\ndata: [KEEPALIVE]` 被正常忽略，同时 `event: error\ndata: [KEEPALIVE]` 与 `event: ping\ndata: {broken` 仍严格抛错。

### T1-EXT：补齐 `BundledSkillsCard` 手动添加/移除自定义 Skills 目录入口

- **目标文件**：`src/shared/appSettingsContract.cjs` & `.d.ts`、`electron/backend/mcpClientConfig.cjs`（`L1876-1881`）、`electron/shared/mcpClientDiagnostics.cjs`（`L2086-2126`）、`src/app/settings/McpSettingsSection.tsx`、`src/app/settings/mcp/BundledSkillsCard.tsx`
- **精确设计**：
  1. 在 `appSettingsContract` 新增持久化设置 `mcpCustomSkillDirs: string[]`（默认 `[]`，白名单规范化去重、最多 16 项、剔除空串）。
  2. `mcp_get_client_config` 将 `settings.mcpCustomSkillDirs` 传入 `inspectSkillsSyncStatus({ ..., extraTargetDirs })`，与自动探测目录合并去重并标记 `source: 'custom'`，使自定义目录同样展示实时版本/漂移状态并在刷新后保留。
  3. `BundledSkillsCard.tsx` 底部新增「添加自定义目录」按钮（调用既有 `selectDirectory(...)`），每条自定义目录提供「移除」操作（只从列表移除，不删除磁盘目录）；同步仍走既有 `mcp_sync_bundled_skills`（复用 `assertSafeSyncTargetPath` 符号链接/路径安全校验，拒绝根目录与非法路径）。
- **回归测试（`tests/phase1McpSettings.test.ts`）**：覆盖自定义目录持久化、合并探测状态展示、同步落盘及符号链接目录拒绝。

---

## 四、Phase 5 全量架构去债方案

### 4.1 四个超大前端文件零破坏拆解蓝图

> 拆解总原则：**薄门面零破坏**（保留原文件路径、原导出符号与 props/return 签名不变；绝不改变现有挂载测试通过 esbuild mock 的 7 个文库核心 Hook 路径；所有强源码切片测试按需精准对齐目标文件，且新增模块严守无 `eslint-disable`、无循环依赖）。

#### (1) `src/features/reader/hooks/useReaderDocument.ts`（2,781 行 → 目标 ~550–650 行）

| 目标文件 | 预估行数 | 承接职责 | 需同步对齐的测试与红线 |
| --- | ---: | --- | --- |
| `src/features/reader/hooks/useReaderMineruLifecycle.ts` | ~600 | `triggerBackgroundPdfjsRepair`、`applyMineruPages`、`saveMineruParseCache`、`tryLoadSavedMineruPages`、`tryResolveSavedPdfPath`、`handleOpenMineruJson`、后台 MinerU 状态热加载 `useEffect`、`activeMineruAssetDirRefs` Blob 引用计数 | 严守无 `useState<`、无 `eslint-disable`、不引入 Notes/Annotations/QA API |
| `src/features/reader/hooks/useReaderDocumentOpen.ts` | ~580 | `resetDocumentState`、`openWorkspaceDocument`（含延迟 MinerU/同目录 JSON/MD 恢复）、`openDocumentItem`（含 Zotero 远程回退）、`switchCurrentPdfFile`、`handleOpenOriginalPdf`、`handleSelectProjectPdf`、`handlePdfAnnotationSaveSuccess`、`loadCachedPdfDocumentText` | 同上 |
| `src/features/reader/hooks/useReaderCloudParse.ts` | ~380 | `runDocumentParse`、`handleCloudParse`、`handleForceReparse` | 同步更新 `tests/documentOpenGeneration.test.ts:265` 读取 `useReaderCloudParse.ts`（验证相同的 generation 令牌不变量） |
| `src/features/reader/hooks/useReaderHistoryAndLayout.ts` | ~420 | `writeCurrentPaperHistoryNow` / `flushCurrentPaperHistory` / `saveCurrentPaperHistory`、滚动/热力图回调、历史恢复/QA 落盘/卸载冲刷 `useEffect`、`handleSplitResizeStart`、`persistPaneWidthRatio`、`resetLayout` | 同步更新 `tests/batch1P0Fixes.test.ts:833`、`tests/readerBusyTabs.test.ts:169`、`tests/readerQaPerTab.test.ts:127` 扫描 `useReaderHistoryAndLayout.ts` |
| `src/features/reader/hooks/useReaderDocument.ts`（门面） | ~580 | 保留 `export function useReaderDocument`、`export type ReaderDocumentApi`、`from './readerTabContext'`、hotSync、译版附加/生成、块索引 + `useBlockReparseOverrides` + `useDocumentTranslation` 桥接、`handlePdfBlockSelect`（保留 `blockReparse.getOverrideMarkdown`）及组合 4 个子 Hook | 满足 `tests/documentReaderHooks.test.ts`、`tests/phase2ReaderPdfBlocks.test.ts:741` 及所有 esbuild 挂载测试零修改通过 |

#### (2) `src/features/reader/Reader.tsx`（2,346 行 → 目标 ~750–900 行）

| 目标文件 | 预估行数 | 承接职责 | 需同步对齐的测试与红线 |
| --- | ---: | --- | --- |
| `src/features/reader/ActiveAssistantSidebar.tsx` | ~240 | 迁出独立 memo 组件 `ActiveAssistantSidebar`（侧栏宽 CSS 变量、窗口 resize 重钳位、GPU 预览拖宽） | 同步更新 `tests/readerLayoutStore.test.ts:111` 指向 `ActiveAssistantSidebar.tsx` |
| `src/features/reader/hooks/useReaderToastFeedback.ts` | ~160 | `isTransientReaderStatusMessage`、`resolveReaderStatusToastTone`、全局 `statusMessage/error` → toast 桥接与去重 | 无冲突 |
| `src/features/reader/hooks/useReaderRagCatalog.ts` | ~320 | `ragLibraryItems` / `ragLibraryMineruParsed` 置脏与懒刷新、`ragStorageInfo` / `handleCompactRagStorage`、全库 MinerU 图片修复 `handleRepairMineruCacheImages`、`useReaderRagIndexActions` 编排 | 无冲突 |
| `src/features/reader/hooks/useReaderNavigationAndAttach.ts` | ~330 | `openNoteAnchorJump`、`handleNotePaperClick`（含 `notePaperClickGenerationRef`）、`handleReaderAttachTranslatedPdf`、`handleConfirmReaderTranslatedPdfLanguage`、窗口导航事件监听 | 同步更新 `tests/phase2ReaderPdfBlocks.test.ts:895` 扫描 `Reader.tsx` + `useReaderNavigationAndAttach.ts` |
| `src/features/reader/hooks/useReaderLibrarySync.ts` | ~360 | `resolvedLibraryPapers` / `rememberPaper` / `readPaperById`、持久化标签懒解析、文库全量事件同步（snapshot / RAG membership / papers deleted / external write）、`notePaperCandidates` 置脏刷新 | 同步更新 `tests/ragMembershipReaderSync.test.ts:387` 与 `tests/readerWorkspaceItems.test.ts:9` 联合扫描 `Reader.tsx` + `useReaderLibrarySync.ts` |
| `src/features/reader/Reader.tsx`（门面） | ~820 | 保留 `export default Reader`、标签页生命周期与内存预算（`chooseMountedReaderTabIds` / `tabByteEstimates` / `collectBusyReaderTabIds` / `areReaderTabBridgeStatesEqual`）、`readerCallbacks` memo、各工作区与 `ReaderPreferencesWindow` JSX 装配 | 满足 `tests/longBookReaderSession.test.ts`、`tests/readerBusyTabs.test.ts`、`tests/readerAndGraphRenderPerf.test.ts`、`tests/appSettingsModuleStructure.test.mjs` |

#### (3) `src/features/literature/LiteratureLibraryView.tsx`（1,775 行 → 目标 ~850–950 行）

| 目标文件 | 预估行数 | 承接职责 | 需同步对齐的测试与红线 |
| --- | ---: | --- | --- |
| `src/features/literature/hooks/useLibraryPaneLayout.ts` | ~260 | `containerWidth` ResizeObserver、`responsiveLayout`、`detailsDrawerOpen`、脏稿离开确认 `confirmDiscardDetailsDraft`、`useDetailsDrawerFocus`、双/三栏拖拽缩放及持久化 | 不触碰 `tests/literatureHooks.test.ts` 的 7 个核心 hook 约束 |
| `src/features/literature/libraryPaperContextMenu.tsx` | ~210 | 纯工厂函数 `buildPaperContextMenuEntries(...)`，封装单篇文献右键菜单项组装 | 同步更新 `tests/paperRagPanelAndMembershipUi.test.ts:431-456` 联合检查 `LiteratureLibraryView.tsx` + `libraryPaperContextMenu.tsx` + `LibraryWorkspaceConfirmDialog.tsx` |
| `src/features/literature/dialogs/LibraryWorkspaceConfirmDialog.tsx` | ~160 | 封装 7 分支 `LibraryConfirmDialogState` 弹窗文案与分派逻辑 | 同上 |
| `src/features/literature/dialogs/LibraryTextInputDialogs.tsx` | ~160 | 封装分类新建/重命名、智能视图命名、添加标签 3 个 `LibraryTextInputDialog` 实例与重名校验 | 无冲突 |
| `src/features/literature/LiteratureLibraryView.tsx`（门面） | ~900 | 保留 7 个核心 Hook 直接调用、`<MetadataParseDialog>` 与 `<PdfAssetAuditDialog>` 直接渲染、`export default memo(LiteratureLibraryView)` | 远低于 `tests/literatureHooks.test.ts` 的 `<= 1800` 行红线，所有 esbuild 挂载测试（`batch2LibraryUiFixes`、`batch3LibraryFeatures`、`libraryPaneResize`、`phase3LibraryAndPerf`）零修改通过 |

#### (4) `src/features/literature/hooks/useLibraryCatalog.ts`（1,447 行 → 目标 ~550–650 行）

| 目标文件 | 预估行数 | 承接职责 | 需同步对齐的测试与红线 |
| --- | ---: | --- | --- |
| `src/features/literature/hooks/libraryCatalogMutations.ts` | ~110 | 纯函数与类型：`SqlMineruStatus`、`resolveSqlMineruStatus`、`patchPaperSqlMineruStatus`、`applyNativePaperMutation`、`getNativePaperContentRevision`、`loadPaperSortState`、`PAPER_PAGE_SIZE`、`fetchAllLibraryPapers` | 在 `useLibraryCatalog.ts` 原样 `export { ... }` re-export，确保 `useMetadataJobs.ts:37` 等外部导入零破坏 |
| `src/features/literature/hooks/useLibraryMineruStatus.ts` | ~320 | `paperStatuses`、`mineruDiscoveryVersion`、resize 门控上报、400 条/批 `refreshMineruStatusesForPapers` 探测引擎、MinerU 自动探测 `useEffect` | 无冲突 |
| `src/features/literature/hooks/useLibraryNativeEvents.ts` | ~230 | 原生跨模块事件订阅（`native-summary-updated`、`native-mineru-status-updated`、`subscribeNativePaperSnapshots`）、resize 暂存与 `RESIZE_END_EVENT` 冲刷、`EXTERNAL_LIBRARY_WRITE_EVENT` 监听 | 无冲突 |
| `src/features/literature/hooks/useLibraryCatalog.ts`（门面） | ~600 | 保留核心查询/分页（`refreshPapers`、`useLibraryQueryRefresh`、`loadMorePapers`、`refreshAll`、`refreshCurrentPageAndCategories`、`reloadAfterPaperUpdate`）、首屏初始化 `loadLibraryFirstScreen`、`markCategoryQueryHandled`、`handleSelectCategory`、`acceptFullQuery` | `libraryFirstScreen`、`libraryIncrementalRefresh`、`libraryQueryPolicy`、`librarySyncEvents`、`phase3LibraryAndPerf` 全部既有源码切片测试 **零修改直接通过** |

---

### 4.2 105 工具统一操作目录单一事实源（SSOT）重构

- **现状痛点**：全部 105 个工具（52 只读 + 53 写入；`core` profile = 21 个）的静态元数据目前分散在 4 处重复手写：`electron/mcp/mcpTools.cjs`（2,805 行，含 1,745 行内联定义 + `CORE_PROFILE_TOOL_NAMES` + `BASELINE_WRITE_CLASSES`）、`electron/core/buildUnifiedCatalog.cjs`（1,338 行，含 712 行 `CANONICAL_TOOL_MAPPINGS`）以及 15 个 `electron/mcp/domains/*.cjs`（每个文件同时手写 `*_OPERATION_DEFINITIONS` 和 `*_TOOL_DEFINITIONS`）。且 `buildUnifiedCatalog.cjs` 顶层 `require('../mcp/mcpTools.cjs')` 牵连加载 139 个后端模块（源码冷启动实测 180.2 ms）。
- **零破坏单一真源架构**：
  1. **新建纯静态元数据目录 `electron/core/operations/`（零数据库、零后端、零 `fs`/网络 `require`）**：
     - `electron/core/operations/schemaHelpers.cjs`（~80 行）：集中共享 `ANNOTATIONS_*`、`ALLOW_WHILE_APP_RUNNING_SCHEMA`、`EXPECTED_UPDATED_AT_SCHEMA`、`MCP_ONLY_PARAM_NAMES`、`PATH_ARRAY_PARAM_NAMES`、`resolveWriteScope`。
     - 按 5 个领域拆分为纯声明式数组（合计精确 **105 条**）：
       - `papersOps.cjs`（24 条：papers 7 + paperBriefs 2 + papersWrite 9 + libraryGovernance 6）
       - `ragAndMineruOps.cjs`（16 条：rag 2 + ragIndexWrite 4 + indexJobs 2 + mineru 3 + mineruWrite 2 + overviewWrite 3）
       - `notesAndQaOps.cjs`（24 条：notes 10 + notesGovernance 6 + qaSessions 2 + annotationsAndQaWrite 2 + comparisonMatrix 2 + pdfBookmarks 2）
       - `attachmentsAndNamingOps.cjs`（22 条：pdfAttachments 16 + translatedPdfs 2 + pdfNaming 2 + attachmentExtras 2）
       - `graphZoteroSystemOps.cjs`（19 条：graph 7 + zotero 5 + storageGovernance 2 + diagnostics 1 + settingsAndBackup 4）
     - `electron/core/operations/index.cjs`（~120 行）：汇总 `ALL_OPERATION_SPECS`（105 条）并派生：
       - `projectMcpToolDefinition(spec)`（供 `mcpTools.cjs`）
       - `deriveCoreProfileToolNames(specs)`（消除 `mcpTools.cjs:112-134` 与 `BASELINE_WRITE_CLASSES`）
       - `deriveCanonicalToolMappings(specs)`（消除 `buildUnifiedCatalog.cjs:64-775` 的 712 行手写表）
       - `bindDomainOperations(domainKey, handlersMap)`（供 15 个 domain 模块一行生成兼容导出的 `*_OPERATION_DEFINITIONS` 与 `*_TOOL_DEFINITIONS`，零重复定义，且保证 `tests/paperquayCli.test.ts:927` 的 `filesWithDefs >= 15` / `domainOpCount >= 35` 与 `tests/phase3RagAndBackendHardening.test.ts:766-808` 零漂移校验 100% 通过）
  2. **抽取纯静态校验器 `electron/core/schemaValidator.cjs`**（从 `mcpTools.cjs:2195-2320` 迁出，仅依赖 `errorHints.cjs` 与可选 `pdfAttachments.validate` 懒加载）。
  3. **`electron/core/buildUnifiedCatalog.cjs` 瘦身（1,338 行 → ~350 行）**：直接消费 `electron/core/operations/index.cjs` 与 `schemaValidator.cjs`，移除顶层 `require('../mcp/mcpTools.cjs')` 与 `require('../mcp/domains/ragIndexWrite.cjs')`，保持原样导出 `buildUnifiedCatalog`、`CANONICAL_TOOL_MAPPINGS`、`MCP_ONLY_PARAM_NAMES`。
  4. **`electron/mcp/mcpTools.cjs` 瘦身（2,805 行 → ~650 行）**：移除 1,745 行内联 definitions、移除 `CORE_PROFILE_TOOL_NAMES`/`BASELINE_WRITE_CLASSES` 硬编码及 15 个 domain 顶层 `require`，从 `electron/core/operations/index.cjs` 一行投影 `TOOL_DESCRIPTORS` / `TOOL_ANNOTATIONS` / `TOOLS` / `CORE_PROFILE_TOOL_NAMES`，全部 25 个导出符号签名与 `toolNamesHash`、`profiles.{full,core}` 100% 保持不变。
  5. **`tsconfig.checkjs.json` 登记清单**：新增登记 `electron/core/operations/{schemaHelpers,papersOps,ragAndMineruOps,notesAndQaOps,attachmentsAndNamingOps,graphZoteroSystemOps,index}.cjs`、`electron/core/schemaValidator.cjs`、`electron/backend/sqliteSnapshotReplace.cjs`、`electron/backend/backupRestoreMarker.cjs`（及可选 `electron/backend/textUtils.cjs`）。

---

### 4.3 MCP / CLI / Worker Bundle 死链切断与按需加载

| 优化项 | 当前死链与实测体积 | 改造方案 | 预期效果（实施后实测回填） |
| --- | --- | --- | --- |
| **切断 `backupImport.cjs` 死链** | `pdfAttachmentLifecycle.cjs:17` 仅借用 11 行 `hasPendingBackupRestore`，把整个 `backupImport.cjs`（**102.7 KB** + 传递依赖）拉进 `server.cjs` 和 `cli.cjs` | 抽出 `pendingBackupPath` + `hasPendingBackupRestore` 到 `electron/backend/backupRestoreMarker.cjs`（由 `backupImport.cjs`、`pdfAttachmentLifecycle.cjs`、`knowledgeMcpService.cjs` 共同复用） | `server.cjs` 与 `cli.cjs` 各削减 ~103 KB+ |
| **切断 `ragWorker.cjs` 中 `adm-zip` 死链** | `rag/schema.cjs:4` / `rag/indexing.cjs:19` → `utils.cjs:33` 顶层 `require('./zipExtractor.cjs')` → `adm-zip`（**58.5 KB**，占 Worker 7.4%） | 将 `utils.cjs:33` 改为函数内按需 `require('./zipExtractor.cjs')`，并为 `rag/schema.cjs`、`rag/indexing.cjs`、`noteStore.cjs` 提供轻量 `electron/backend/textUtils.cjs`（仅 `cleanString`/`toError`） | `ragWorker.cjs` 削减 ~65 KB；`server.cjs`/`cli.cjs` 启动不再预初始化 `adm-zip` |
| **`knowledgeMcpService.cjs` 按 domain 懒加载** | 顶层一次性 `require` 25 个 domain（拖入 139 个后端模块，源码冷启动实测 211.7 ms） | 改为按需 `getDomain(domainName)`（静态字面量 `switch` `require('./domains/xxx.cjs')`，100% 兼容 esbuild 静态打包）；配合纯静态 `operations/`，CLI `--help`/`describe` 零后端加载，单命令只加载目标 domain | 显著降低 CLI/MCP 冷启动耗时与单次调用内存占用 |
| **`pdf-lib`（842.1 KB × 2）处理策略** | 已被 `translatedPdfAttachments.cjs:165` 与 `mineruCommands.cjs:37` 运行时懒加载，但因 `bundle: true` 仍被内联进 `server.cjs` 和 `cli.cjs` | **本计划默认保持单文件打包拓扑（低风险）**：不改动 `bundle-manifest.json`（`schemaVersion === 2`）结构，保留现有运行时懒加载并在 `translatedPdfAttachments.cjs` 优先复用轻量页数元数据；仅当用户明确要求进一步压缩安装包 ~1.68 MB 时，再单独评估外置 `packaging/mcp/chunks/pdfLib.cjs` 并同步升级 manifest 与 doctor 校验 | 零打包/doctor 契约回归风险 |

---

## 五、零文件冲突并行 Wave 实施编排

全部工作划分为 **4 个零文件冲突波次**，每波结束均执行对应定向测试门禁，通过后再进入下一波：

```mermaid
flowchart LR
  W1["Wave R1（3 路并行）<br/>R1-A: P0-01/02 + P1-01/02<br/>R1-B: P0-03 + P1-09 + T1-EXT<br/>R1-C: P1-06 + P1-07 + P2-02"]
  W2["Wave R2（3 路并行）<br/>R2-A: P1-03 + P1-04 (T3)<br/>R2-B: P1-05 (PDF Quality)<br/>R2-C: P1-08 (Note/Ann Citations)"]
  W3["Wave R3（3 路并行 · Phase 5）<br/>R3-A: P5-CAT + P5-BND (后端 SSOT & Bundle)<br/>R3-B: P5-FE Literature (2 大文件拆解)<br/>R3-C: P5-FE Reader (2 大文件拆解)"]
  W4["Wave R4（全量门禁 + 复审）<br/>P2-01 六档 CDP 几何验收<br/>全仓门禁 + 实测数据回填<br/>Codex 独立只读复审"]
  W1 --> W2 --> W3 --> W4
```

### 各波次文件所有权隔离表（零重叠）

| 波次 / Worker | 独占可写文件集 | 波次定向验证门禁 |
| --- | --- | --- |
| **Wave R1 · Worker R1-A**（存储与恢复安全） | `electron/backend/backupImport.cjs`、`electron/backend/noteVault.cjs`、新建 `electron/backend/sqliteSnapshotReplace.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/noteStore.cjs`（仅 `replaceWithSnapshot` 区段）、`electron/backend/rag/snapshotReplace.cjs`、`tests/phase0StorageSafety.test.ts` | `node --test tests/phase0StorageSafety.test.ts tests/backupImport.test.ts tests/backupPackage.test.ts tests/noteVaultCancel.test.ts tests/backendModuleStructure.test.mjs` |
| **Wave R1 · Worker R1-B**（MCP 策略、预览锁与自定义 Skills） | `electron/shared/mcpClientDiagnostics.cjs`、`electron/backend/mcpClientConfig.cjs`、`src/shared/appSettingsContract.cjs(.d.ts)`、`src/app/settings/McpSettingsSection.tsx`、`src/app/settings/mcp/McpClientsCard.tsx`、`src/app/settings/mcp/BundledSkillsCard.tsx`、`tests/phase1McpSettings.test.ts` | `node --test tests/phase1McpSettings.test.ts tests/batch2A11yAndContrast.test.ts tests/mcpDoctorAndSync.test.ts` |
| **Wave R1 · Worker R1-C**（RAG 屏障、强退关库、SSE 心跳） | `electron/backend/ragWorkerHost.cjs`、`electron/backend.cjs`、`electron/main.cjs`、`electron/backend/sseStreamParser.cjs`、`tests/phase3RagAndBackendHardening.test.ts`、`tests/phase3MainAndConcurrency.test.ts`、`tests/phase2AiLongDocAndStreaming.test.ts` | `node --test tests/ragWorkerHost.test.ts tests/phase3RagAndBackendHardening.test.ts tests/phase3MainAndConcurrency.test.ts tests/phase2AiLongDocAndStreaming.test.ts tests/windowMinWidth.test.mjs` |
| **Wave R2 · Worker R2-A**（T3 严格预算与最终 429 冷却） | `src/features/blocks/aiRepairBatchRunner.ts`、`src/features/blocks/BlockViewer.tsx`、`src/features/pdf/pdfBlockCrop.ts`、`tests/aiRepairBatchRunner.test.ts`、`tests/phase1VisualReparseConcurrency.test.ts` | `node --test tests/aiRepairBatchRunner.test.ts tests/phase1VisualReparseConcurrency.test.ts` |
| **Wave R2 · Worker R2-B**（PDF 质量巡检 >500 篇断点） | `src/features/literature/components/PdfQualityCheckpoint.ts`、`src/features/literature/components/PdfQualityPanel.tsx`、`tests/pdfQualityPanel.test.ts`、`tests/phase3LibraryAndPerf.test.ts` | `node --test tests/pdfQualityPanel.test.ts tests/phase3LibraryAndPerf.test.ts` |
| **Wave R2 · Worker R2-C**（历史笔记/批注来源身份闭环） | `electron/backend/noteStore.cjs`（Schema/saveNote/rowToNote 区段，Wave R1 结束后再改无冲突）、`src/types/notes.ts`、`electron/mcp/domains/papers.cjs`、`electron/backend/qaRetrievalToolbox.cjs`、`src/features/reader/hooks/qaCitationJump.ts`、`tests/phase0QaCitations.test.ts` | `node --test tests/phase0QaCitations.test.ts tests/r1ReaderFePhase0.test.ts tests/batch4McpParityC4C8.test.ts` |
| **Wave R3 · Worker R3-A**（Phase 5 后端 SSOT + Bundle 瘦身） | 新建 `electron/core/operations/*.cjs`、`electron/core/schemaValidator.cjs`、`electron/backend/backupRestoreMarker.cjs`、`electron/backend/textUtils.cjs`；修改 `electron/core/buildUnifiedCatalog.cjs`、`electron/mcp/mcpTools.cjs`、`electron/mcp/knowledgeMcpService.cjs`、15 个 `electron/mcp/domains/*.cjs`、`electron/backend/backupImport.cjs`（复用 marker）、`electron/backend/pdfAttachmentLifecycle.cjs`、`electron/backend/utils.cjs`、`electron/backend/rag/{schema,indexing}.cjs`、`tsconfig.checkjs.json` | `npm run mcp:bundle` + `node scripts/mcp-doctor.cjs --ci` + `npx tsc --noEmit -p tsconfig.checkjs.json` + `node --test tests/skillsContract.test.mjs tests/paperquaySkills.test.ts tests/paperquayCli.test.ts tests/ipcMcpRatchet.test.ts tests/mcpBundleConfig.test.ts tests/phase3RagAndBackendHardening.test.ts tests/batch4McpParityC4C8.test.ts tests/mcpBatchIndex.test.ts tests/mcpMineruOverviewJobs.test.ts tests/mcpNotesMatrixBookmarks.test.ts tests/mcpGovernanceAndExtras.test.ts` |
| **Wave R3 · Worker R3-B**（Phase 5 Literature 2 大文件拆解） | `src/features/literature/hooks/useLibraryCatalog.ts` + 3 个新子模块、`src/features/literature/LiteratureLibraryView.tsx` + 4 个新子模块、`tests/paperRagPanelAndMembershipUi.test.ts` | `node --test tests/literatureHooks.test.ts tests/libraryFirstScreen.test.ts tests/libraryIncrementalRefresh.test.ts tests/libraryQueryPolicy.test.ts tests/librarySyncEvents.test.ts tests/batch1StorageUi.test.ts tests/batch2LibraryUiFixes.test.ts tests/batch3LibraryFeatures.test.ts tests/libraryPaneResize.test.ts tests/paperRagPanelAndMembershipUi.test.ts tests/phase3LibraryAndPerf.test.ts` |
| **Wave R3 · Worker R3-C**（Phase 5 Reader 2 大文件拆解） | `src/features/reader/hooks/useReaderDocument.ts` + 4 个新子 Hook、`src/features/reader/Reader.tsx` + 1 个子组件 + 4 个新子 Hook、`tests/documentOpenGeneration.test.ts`、`tests/batch1P0Fixes.test.ts`、`tests/readerBusyTabs.test.ts`、`tests/readerQaPerTab.test.ts`、`tests/readerLayoutStore.test.ts`、`tests/ragMembershipReaderSync.test.ts`、`tests/readerWorkspaceItems.test.ts`、`tests/phase2ReaderPdfBlocks.test.ts` | `node --test tests/documentReaderHooks.test.ts tests/batch1P0Fixes.test.ts tests/batch2ReaderPerf.test.ts tests/documentOpenGeneration.test.ts tests/longBookReaderSession.test.ts tests/phase2ReaderPdfBlocks.test.ts tests/readerBusyTabs.test.ts tests/readerDocumentAndQaStoreRace.test.ts tests/readerQaPerTab.test.ts tests/ragMembershipReaderSync.test.ts tests/readerLayoutStore.test.ts tests/readerWorkspaceItems.test.ts tests/readerAndGraphRenderPerf.test.ts` |
| **Wave R4 · 主控收口** | `tests/axeAudit.test.mjs`（P2-01 六档几何验收）、`docs/changes/2027-01-02-ux-visual-architecture-overhaul.md`、`docs/plans/2027-01-01-comprehensive-ux-visual-architecture-overhaul-plan.md`、本计划状态更新 | 全量门禁 + 实测指标回填 + Codex 第二轮独立只读复审 |

---

## 六、最终全量验收门禁与退出条件

全部 Wave 完成后，在同一干净工作区（所有临时文件隔离至 `.tmp-build` / 隔离 `--user-data-dir`，不触碰 `%APPDATA%\PaperQuay`，结束时清空 `.tmp-*`）逐项执行并如实记录输出：

1. **格式与静态门禁**：
   - `git diff --check`（0 错误）
   - `npm run lint`（`--max-warnings 0`，0 警告 0 错误）
   - `npm run build`（全部 7 份 `tsconfig` 含 `tsconfig.checkjs.json`、`electron/preload.bundle.cjs` 与 Vite 生产构建全绿）
2. **打包与工具契约门禁**：
   - `npm run mcp:bundle`（实测并记录削减后的 3 份 bundle 字节体积与 CLI 冷启动毫秒数）
   - `node scripts/mcp-doctor.cjs --ci`（0 警告 0 失败）与 `npm run mcp:doctor`
   - `node --test tests/skillsContract.test.mjs tests/paperquaySkills.test.ts` 与 `npm run skills:check`（按实情区分仓库自洽与个人本机目录同步状态，不擅自执行 `npm run skills:sync`）
3. **全量自动化测试门禁**：
   - 默认并行 `npm test`（0 失败）
   - UI 令牌 / 对比度 / 窄窗 / 无障碍：`node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs`
4. **隔离 Electron 实机与几何门禁**：
   - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（48 视图 0 违规 + **T2 六档容器断点 `479/480/639/640/799/800 px` 实测 SVG 宽高、居中、无越界与显隐全部通过**）
   - `npm run verify:desktop`（隔离用户目录桌面主链路冒烟）
5. **独立复审收口**：
   - 将全部返工与 Phase 5 实现再次提交 Codex（严格只读）做逐条对照复审，确认 **0 个 P0、0 个未解 P1** 后，方可更新计划与变更记录为最终验收通过状态。
   - 发布候选阶段再按 [`docs/RELEASE.md`](../RELEASE.md) 执行 `npm run release:preflight` 与安装版 `PaperQuay.exe`（隔离配置）实测及 16–256px 图标清晰度人工核验。

---

## 七、需确认事项（请拍板后启动执行）

1. **是否按本计划一次性推进 Wave R1 → R2 → R3（含 Phase 5 全部拆解与 SSOT 重构）→ R4 全量门禁 + Codex 复审？**
2. **是否需要先把这份新计划书交给 Codex 快速审阅一遍，还是直接启动并行实施？**
3. **`pdf-lib`（842 KB × 2）打包取舍**：是否同意**默认采用低风险方案**（保持现有单文件 manifest 拓扑 + 切断 `backupImport.cjs` 103 KB 与 `adm-zip` 65 KB 死链 + 按 domain 懒加载），暂不拆分外部 `pdfLib.cjs` chunk？
