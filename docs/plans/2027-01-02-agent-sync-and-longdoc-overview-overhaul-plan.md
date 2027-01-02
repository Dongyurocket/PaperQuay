# PaperQuay Agent 集成同步治理与长文档导览/章节划分重构实施方案（v2 · 红队审阅定稿版）

> **文档状态**：**v2 定稿版（已完成 5 路并行 Swarm 源码审计 + 本机 SQLite/NTFS/PDF 只读取证 + 12 篇真实文档多级原型基准实测 + 业界 SOTA 调研，并经独立只读红队复审，检出的 7 项 P0 盲区与 7 项 P1 精修建议已全部吸收闭环；尚未修改任何业务源码，待授权后按 5 波次实施）**
>
> **创建日期**：2027-01-02
>
> **适用基线**：PaperQuay `v0.17.0`（HEAD `6885db8`）
>
> **覆盖范围**：
> 1. **专题一（问题 1）**：Agent 集成（Skills 同步破坏外部硬链接与 `.bak` 目录污染、`paperquay-skill.json` 版本漂移、MCP 配置描述版本滞后、宿主发现缺口、无上限 `.bak` 堆积与 IPC 路径/符号链接安全收口）。
> 2. **专题二（问题 2）**：长文档章节划分从根重构（基于本机 318 篇索引库与 12 篇异构长书/论文实测 + PageIndex / Docling / MinerU-Popo / HiPS / FinTOC 业界方案，建立「五层混合级联」章节提取与区段分类引擎）。
> 3. **专题三（问题 3）**：长文档导览 / 章节卡片全链路缺陷根治与 UX 重塑（修复 65.3% 摘要截断裸 JSON 损坏、前言劫持全文摘要、`docType` 静默覆写与 `persistStructureTree` 漏更新、粒度切换缓存失效与计数矛盾、冷启动空白/切页与切文献丢暂停、导出 469 KB 损坏笔记等 10 组 P0–P2 缺陷，并升级为千页长书渐进式按需导览体验）。

---

## 零、Swarm 调研、红队复审与三大问题根因总表

### 0.1 两轮协作审校记录
1. **第 1 轮（5 路并行 Swarm 深挖）**：① Agent 集成与 NTFS/MCP 拓扑取证；② 本机 318 篇库与 12 篇真实文档五层章节原型实测；③ PageIndex / Docling / MinerU-Popo / HiPS / FinTOC 业界 SOTA 调研；④ `LongDocOverviewPanel` 与 `paper_my7hrgtp_5b1dbb51` SQLite 全链路缺陷取证；⑤ 依赖能力（`pdfjs-dist`）、ADR 与测试门禁测绘。
2. **第 2 轮（独立只读红队复审 → v2 全部吸纳）**：逐条核对源码、传输层、锁序与测试契约，补齐 **7 项 P0 盲区** 与 **7 项 P1 精修**：
   - **RT-P0-1**：修正硬链接原地写入顺序（**先全量预检可写性 → 从偏移 0 循环写满新缓冲 → 仅当旧文件更长时 `ftruncate(len)` → `fsync`**，杜绝先截断为 0 字节导致 27 个工作区同时空文件；回滚同样走原地写，避免回滚断硬链接；核正 `setupShim.cjs:632-698` 重试引用）。
   - **RT-P0-2**：修复 `mcpClientDiagnostics.cjs:2365` 既有目录目标的祖先符号链接校验盲区，使 `allowedRoots` 既防逃逸又完全兼容自定义磁盘（如 `D:\...`）的 `mcpCustomSkillDirs` 与开发态相邻仓库路径。
   - **RT-P0-3**：将 PDF.js 结构提取严格放在 `withPaperRagLock` **之前**（锁外 I/O + 锁内复核 `sourceRevision`）；在 `structurePolicy === 'reuse-if-current'` 且结构未过期时跳过重复 PDF.js 扫描；向 `refreshDocumentStructure` 传入原始 `pdfOutline` 以守住 `D21`（省略时仍返回 `preserved_native_outline`，传入垃圾书签时由 Tier 1 `IGNORE` 降级至 Tier 2/3）；保持 `stepDocumentStructureBackfill` 与只读 `estimate_document_overview` 100% 零 PDF.js I/O。
   - **RT-P0-4**：补上 `indexing.cjs:1654-1677`（`persistStructureTree`）`ON CONFLICT DO UPDATE` 漏掉 `doc_type` 的隐蔽缺陷，否则存量 60+ 篇误标书籍/学位论文永远无法自愈。
   - **RT-P0-5**：明确 `overview_json` 瘦身后的**三端统一水合契约**（守住 `D24`/`D27` 与 `paperBriefs.cjs`），并将导出笔记去重改为**章下内联 `noteAnchorBlock` 替代 `> 📎`**（既消除文末 61 块重复，又让 `r4OverviewMapReduce.test.ts:1038` 与 `mcpMineruOverviewJobs.test.ts:604` 100% 保持绿灯）。
   - **RT-P0-6**：为新表 `rag_node_summary_cache` 补齐 `indexing.cjs` 全部 3 条删除清理路径（`deleteDocumentSourceData` / `removeDocumentIndex` / `pruneOrphanRagIndexes`）、pre-v0.11 只读表存在性守卫 `hasSummaryCacheTable(db)` 及 `ragStore` 五处同频接线清单。
   - **RT-P0-7**：拆离「需更高输出预算的推理模型」与「支持 `reasoning_effort` 参数的模型」，并在 `electron/backend/openAiTransport.cjs` 增加 HTTP 400 `shouldDowngradeReasoningEffort` 自动降级重试（防止 DeepSeek/Qwen3/GLM 网关拒收 `reasoning_effort` 报错），同时尊重用户更低的预设输出上限避免触发 `max_tokens exceeds model limit`。

### 0.2 三大问题根因与优先级总表

| 专题 | 编号 | 级别 | 现象 / 痛点 | 核心根因（已实测坐实） | 影响规模 |
|---|---|---|---|---|---|
| **专题一：Agent 集成** | `AG-1` | **P0** | 点击「同步 Skills」破坏 26 个 Proma 工作区硬链接并污染 `~/.agent-skills-canonical` | `mcpClientDiagnostics.cjs:3191,3351,3381` 在目标目录内建 `.paperquay-skills.bak-*`/暂存目录并用整目录 `renameSync` 替换，打断 NTFS 硬链接（`nlink 27→1`）并误导外部扫描器 | 26 工作区硬链接全断 + 3 CLI Junction 瞬态断链窗口 |
| **专题一：Agent 集成** | `AG-2` | **P1** | `v0.16.1→v0.17.0` 技能零字节改动仍反复报「待同步」并重写全量技能；`scripts/sync-skills.cjs` 也断 `paperquay-skill.json` 硬链接 | `compareSkillsDirs` 将元数据版本号与内容同步强绑定；`scripts/sync-skills.cjs:248` 先 `rmSync` 删除 `paperquay-skill.json` 再重建；`McpSettingsSection` 默认勾选共享主仓 | 每次小版本发布均触发无意义重写与硬链接断裂 |
| **专题一：Agent 集成** | `AG-3` | **P1** | 23 个 Proma `mcp.json` 描述版本滞后；无上限 `.bak` 堆积；漏检 Trae CN / T3 Code；GUI 出现开发者 CLI 报错文案 | `buildPromaDescription` 固化 patch 版本；`createVerifiedFileBackup` 无轮转；`discoverExternalClientConfigPaths` 缺 Trae CN / T3 Code；`mcp-doctor.cjs` 重复实现且漏 Proma | 本机已堆积 **160 份** PaperQuay `.bak`（共 305 份） |
| **专题一：Agent 集成** | `AG-4` | **P1** | 生产 IPC 未传 `allowedRoots` 且既有目录校验漏查父目录符号链接；UI `launchMode` 误报漂移 | `electron/backend.cjs:679-758` 省略 `allowedRoots`；`mcpClientDiagnostics.cjs:2365` 对既有目录用 `resolvedPath` 替代 `dirname`；`McpSettingsSection.tsx:76` 写死 `'standard'` | 安全边界缺口 + `env-free` 用户误告警 |
| **专题二：章节划分** | `CH-1` | **P0** | 全库 **0/318 篇**使用 PDF 原生书签；《Stewart Calculus》出现 51 章前言/广告/目录碎章 + 两大 550 页巨无霸吞噬章 | 3 条链路丢弃 `pdfOutline`（桌面 `localRag.ts`、后端 `indexPipeline.cjs:1209` 在 MinerU 命中时跳过、刷新/回填未读 PDF）；MinerU 按行高折行导致 99% 标题退化为 `L2`，`ragChunker` 压栈把 Ch.1–7（558 页）与 Ch.12–16+附录（550 页）整体吞噬 | 本机 Top-30 长书中 **20/30（66.7%）** 本可直接由 PDF 书签秒级精准还原 |
| **专题二：章节划分** | `CH-2` | **P0** | 若无脑接入 PDF 书签，扫描版图书会遭遇灾难性退化 | 实测 `方宝瑞`（1002/1002 `hw000..hw999` 扫描码）与 `Raymer`（1097/1097 `.tif` 文件路径）直接通过现有 `conf>=0.55` 门禁，分别生成 2 个巨章与 1,015 个垃圾章 | 必须建立书签垃圾拒收与三级信任门禁 |
| **专题二：章节划分** | `CH-3` | **P0** | 无书签 / 垃圾书签长书（占 Top-30 的 33.3%）与学术论文缺少印刷目录解析和排版层级修复 | 丢弃 MinerU `block.bbox`；无印刷目录页检测与页码偏移校准；`longDocOutline.cjs` 盲信退化 `sectionPath` 深度、禁用块路径高频噪声过滤、漏配 `Appendixes`/`A144 INDEX`/连字符编号 | 影响 `方宝瑞`、`Raymer`、`程不时`、`Leishman`、`Felker`、`Farassat` 等全谱系文档 |
| **专题三：导览与卡片** | `OV-1` | **P0** | 「全文导览摘要」直接渲染裸 JSON 数组 `["以极限为基础...", ...]`，全书 **395/605（65.3%）** 章节卡片损坏（含 `[0,2]`、`[8]` 等裸数学区间） | v0.17.0 `buildNodeLlmConfig` 强行将 `maxOutputTokens` 截断为 `1600/2800` 且漏认 `deepseek-v4.1-flash`/`v3`/`qwen3` 推理模型，未检 `finish_reason==='length'`；最终调用白耗预算要求输出被抛弃的 `chapters[]`；解析器静默把截断 `{...` 与 `[...]` 数组写入 `summary_status='ready'` | Run 1（未截断）0% 损坏 → Run 2（v0.17.0）**65.3% 损坏** |
| **专题三：导览与卡片** | `OV-2` | **P0** | 1,421 页微积分教材的全文摘要完全在总结前言/WebAssign 广告特性 | `overviewPlanner.cjs:1264` 按**章节个数**平分 Group-and-Reduce，`doc-group-1..3`（75% 预算）全被 pp.1–22 前言/公式卡/广告占据，pp.23–1421（98.4% 全书）仅占 1/4 组且正文节点大多已截断 | 全书摘要完全失真 |
| **专题三：导览与卡片** | `OV-3` | **P0** | 1,421 页教材被判为 `学术论文 (Paper)`，且静默覆写原有 `textbook` 触发 300 万 Token 误重建 | `AssistantSidebar.tsx:509` 未传 `defaultDocType`，UI 默认 `'paper'` 发往后端覆盖 `rag_documents.doc_type`；桌面建索引与后台回填均未传 `itemType`；`indexing.cjs:1654` `persistStructureTree` 漏更新 `doc_type` | 全库 `>=100` 页中 **24/53 书、29/29 学位论文（0 篇正确）、7/14 报告**被误标为 `paper` |
| **专题三：导览与卡片** | `OV-4` | **P0** | 粒度切换（`标准→精简`）反而要求重跑 212 次调用 / ~945k Token，且 `章节/小节` 与 `待生成/已完成` 算术矛盾 | `overviewPlanner` 按不同打包规则重写 `unitFingerprint`，拒绝复用已有细粒度摘要且直接覆盖 `rag_nodes.summary_text`；`章节/小节` 重复计入 52 个无子节顶层章；底部硬显旧快照 `605/605` | 粒度切换高额重复计费 + 缓存互相踩踏 |
| **专题三：导览与卡片** | `OV-5` | **P1** | `刷新章节划分` 实为空操作；`详尽` 模式横幅文案错误；冷启动空白页；切侧栏/切文献卸载丢暂停按钮；3 个重复 `强制重新生成` 无确认直发；导出 469 KB 损坏笔记；`longDocOverride` 不回显 + 6 项 P2 一致性缺陷 | 详见第三部分逐项定位 | 严重影响长书阅读、成本控制与前后端一致性 |

---

## 第一部分（问题 1）：Agent 集成（Skills 同步 / MCP 配置 / 版本治理）

### 1.1 本机实测取证与完整时间线还原

通过对本机文件系统（只读 `lstatSync`/`statSync`）、Git 提交历史及 Proma 历史备份时间戳交叉核对，已完整还原用户截图中的故障链：

1. **本机 NTFS Skills 拓扑**：
   - 共享主仓 `C:\Users\yusen\.agent-skills-canonical`（真实目录，62 项技能）内 6 个 `paperquay-*` 目录中，所有 `SKILL.md` 与 `paperquay-skill.json` 均与 `C:\Users\yusen\.proma\agent-workspaces\*\skills\paperquay-*` 构成 **NTFS 硬链接**（实测同一 `ino = 1970324839572894`，**`nlink = 27`** = 1 主仓 + 26 个 Proma 工作区）。
   - 3 个 CLI 端通过 **NTFS 目录联接（Junction）** 指向主仓：`~/.codex/skills/paperquay-*`、`~/.trae-cn/skills/paperquay-*`、`~/.dsh/skills/paperquay-*`（`isSymbolicLink: true`）。
   - 因为 3 个 CLI 端都是符号链接，PaperQuay 的 `detectLocalSkillTargets()` 跳过它们，**最终唯一命中的目标就是 `~/.agent-skills-canonical`**。
2. **`1/1 16:14`、`1/2 06:16` 与 `0.16.1` 来源还原**：
   - `2027-01-02 06:00:06` 发布 `v0.16.1`（`0d9335e`）；`06:15:53` 用户同步 MCP，23 个 Proma `mcp.json` 描述升至 `0.16.1`；`06:16:08` 用户在 `v0.16.1` 安装版点击「同步 Skills」，向 `~/.agent-skills-canonical` 写入第 2 个 `.paperquay-skills.bak-*`、整目录替换切断 26 个工作区硬链接（`nlink 27→1`）并写入 `version: "0.16.1"` 的 `paperquay-skill.json`。
   - `09:13:46` 发布 `v0.17.0`（`6885db8`），`git diff 0d9335e..6885db8 -- skills/` 为空（零字节变更）；但 `09:30:12` 安装 `v0.17.0` 后，因 `paperquay-skill.json` 与 Proma `mcp.json` 描述仍为 `0.16.1`，立即全部标黄提示需同步。
   - 同时核实：PaperQuay 安装包仅含 `resources/paperquay-skills`（不含 `paperquay-skill.json`），截图中 `resources/skills` 属于 RetainPDF Lite 安装包。
3. **本机 MCP 宿主与 `.bak` 堆积实况**：
   - PaperQuay 当前识别 29 项（Antigravity 1、Codex 1、Cursor 未配置 1、Proma 工作区 26）；**漏检**本机真实存在的 **Trae CN（2 份：`%APPDATA%\Trae CN\User\mcp.json` 与 `~/.trae-cn/mcp.json`）** 和 **T3 Code（3 份 Antigravity profile：`~/.t3/userdata/providers/antigravity/*/config/mcp_config.json`）**。
   - `~/.proma/agent-workspaces/*` 下已堆积 **305 份** `mcp.json.bak*`，其中 **160 份**属于 PaperQuay 无轮转写入。

### 1.2 十三项精确根因清单（`file:line`）

| 编号 | 精确源码位置 | 缺陷机理 |
|---|---|---|
| `RC-1.1` | `electron/shared/mcpClientDiagnostics.cjs:3191-3222, 3351-3355, 3399` | `createVerifiedSkillsBackupDir` 将 `.paperquay-skills.bak-*` 直接建在 `targetDir` 内部且无保留上限；`stageDir`（`.paperquay-skills-stage-*`）也在 `targetDir` 内部且清理吞异常。外部工具枚举主仓子目录时将 `.bak-*` 当作缺失 `SKILL.md` 的异常技能，导致 26 个工作区全判「目录缺失」。 |
| `RC-1.2` | `electron/shared/mcpClientDiagnostics.cjs:3161-3180, 3320-3324, 3358-3395` | 同步时新建全新 inode 文件（`nlink=1`）并通过 `renameSync(livePath, displacedPath); renameSync(stagedPath, livePath)` 整目录替换，彻底切断所有 Proma 工作区 NTFS 硬链接；仅检查 `SKILL.md` 可写性未检查子文件；两次 `renameSync` 之间 `livePath` 瞬态消失致 3 个 CLI Junction 并发读触发 `ENOENT`，且缺少 Windows 瞬态锁退避重试。 |
| `RC-1.3` | `electron/shared/mcpClientDiagnostics.cjs:2103-2142, 3336-3337`; `BundledSkillsCard.tsx:99-104`; `AgentHealthStrip.tsx:76-82` | `strictInSync` 要求 `staleMeta.length === 0`，否则跳过捷径并**全量重写全部 6 个技能目录**；界面将纯版本号滞后渲染为「待同步」琥珀告警，诱发用户反复点击同步。 |
| `RC-1.4` | `electron/shared/mcpClientDiagnostics.cjs:2188-2228`; `McpSettingsSection.tsx:139-149` | `detectLocalSkillTargets` 硬编码探测 `~/.agent-skills-canonical`，`McpSettingsSection` 加载时无条件全选所有探测到的目录，缺少硬链接/共享主仓检测、风险提示与同步前预览。 |
| `RC-1.5` | `scripts/sync-skills.cjs:161, 230-237, 244-265` | 独立 CLI 脚本未复用 `mcpClientDiagnostics.cjs`：`copySkill` 第 248 行先 `fs.rmSync` 删除目标中不在源码列表的文件（把 `paperquay-skill.json` 删掉再重建，同样打断其硬链接）；排序用 `localeCompare`（与诊断模块的 `compareCodepoint` 分裂）；对目标执行 `realpathSync`（与 `SYMLINK_TARGET_FORBIDDEN` 矛盾）。 |
| `RC-1.6` | `package.json:158-165`; `electron/afterPack.cjs:222-278` | `resources/paperquay-skills` 不含内容哈希清单，`paperquay-skill.json` 仅在同步时临时生成且无 `contentHash`，既让外部工具多出未登记文件，又无法区分「技能真变了」与「仅 App 升级」。 |
| `RC-2.1` | `electron/shared/mcpClientDiagnostics.cjs:672-674, 1197-1207`; `McpClientsCard.tsx:128-131` | `buildPromaDescription` 把 patch 版本号写死到 23 个外部文件；`diagnoseMcpClientEntry` 用脆弱的 `.includes(expectedVersion)` 子串匹配（易误判 `10.17.0`），并向打包版 GUI 用户输出开发者命令 `run npm run mcp:sync-config`，同时卡片旁显示 `v0.17.0` 徽标自相矛盾。 |
| `RC-2.2` | `electron/backend/mcpClientConfig.cjs:674, 1832`; `electron/backend.cjs:749` | `resolveMcpClientSyncPlan` 仅读 `readAppPackageVersion()`，忽略 `app.getVersion()` 与 `bundle-manifest.json`，与 Skills/查询接口版本号解析口径不一致。 |
| `RC-2.3` | `electron/shared/mcpClientDiagnostics.cjs:847-938`; `scripts/mcp-doctor.cjs:120-516` | 缺少 Trae CN（双路径）与 T3 Code Antigravity profile 自动发现；`scripts/mcp-doctor.cjs` 重复实现了配置发现与诊断逻辑且完全漏掉 Proma 工作区。 |
| `RC-2.4` | `electron/shared/mcpClientDiagnostics.cjs:2478-2520` | `createVerifiedFileBackup` 在原配置同目录无限生成 `.bak-<timestamp>`，无保留上限，本机已堆积 160 份。 |
| `RC-3.1` | `electron/backend.cjs:679-758`; `mcpClientDiagnostics.cjs:2365, 2394-2432` | 生产 IPC 调用 `preview/sync` 时均未传 `allowedRoots` 与 `backupRootDir`；且 `assertSafeSyncTargetPath:2365` 对既有目录目标将 `parentDir` 设为 `resolvedPath` 本身，跳过直接父目录与外置自定义目录的祖先符号链接校验。 |
| `RC-3.2` | `electron/shared/mcpClientDiagnostics.cjs:960, 2895` | 诊断时做路径归一化，但写回比对用裸字符串 `existingRaw === nextContent`，导致正反斜杠（Trae CN `C:/...`）或大小写（`paperquay` vs `PaperQuay`）差异触发无意义重写与备份。 |
| `RC-3.3` | `McpSettingsSection.tsx:76, 176-188`; `McpClientsCard.tsx:180-210`; `src/app/settings/mcp/types.ts:76-87` | `launchMode` 固定初始化 `'standard'` 致 `env-free` 用户误报漂移；26 个 Proma 工作区平铺无分组折叠与批量筛选；`SkillsTargetStatus` 缺 `source` 字段声明。 |

### 1.3 完整技术解决方案（五大支柱）

#### S1-1：备份与暂存彻底迁出目标目录 + 有界保留策略
1. **Skills 备份与暂存外置**：
   - `createVerifiedSkillsBackupDir(targetDir, existingSkillNames, { now, backupRootDir, maxBackupsPerTarget = 5 })` **严禁**再往 `targetDir` 内写 `.paperquay-skills.bak-*` 或 `.paperquay-skills-stage-*`。
   - 桌面端（`electron/backend.cjs:742` & `electron/backend/mcpClientConfig.cjs:775, 820`）统一传入 `backupRootDir = path.join(appPaths.dataDir, 'backups', 'skills-sync')`；
   - 纯 CLI 缺省回退至**用户私有目录** `path.join(os.homedir(), '.paperquay', 'backups', 'skills-sync')`（支持 `--backup-dir` 覆写，避免共享 `os.tmpdir()` 的残留与跨用户预测风险）；单测一律显式传入测试隔离临时目录 `backupRootDir`。
   - 子目录命名：`<targetSlug>-<sha256(targetDir).slice(0,8)>/<stamp>/`，内置 `backup-manifest.json`（记录 `targetDir`、`createdAt`、`version`、`skills`、`writeStrategy`），同步成功后按时间裁剪，每个目标仅保留最近 `5` 份快照。
2. **MCP 配置备份外置与兼容**：
   - `createVerifiedFileBackup(targetPath, { now, backupRootDir, maxBackupsPerTarget = 5 })` 新增可选 `backupRootDir`：桌面端统一传入 `path.join(appPaths.dataDir, 'backups', 'mcp-config-sync')`，彻底停止向 `~/.proma/agent-workspaces/*`、`~/.codex`、`~/.gemini/config` 撒落 `.bak-*` 文件；未传 `backupRootDir` 时保持既有同目录兼容行为（保证既有单测 `tests/mcpClientDiagnostics.test.ts:118-151` 契约无回归）并施加同目录上限裁剪（默认保留最近 5 份）。

#### S1-2：NTFS 硬链接无损原地写入 + 共享主仓保护机制（已吸纳 RT-P0-1）
1. **目标拓扑探测（`inspectSkillsSyncStatus` 扩展）**：
   - 扫描目标目录内既有 `paperquay-*` 下的 `SKILL.md`、`references/*`、`paperquay-skill.json`，采集：
     - `maxHardlinkCount`（最大 `stat.nlink`）与 `hasHardlinks: maxHardlinkCount > 1`；
     - `referencedByLinks`：扫描本机标准 CLI Skills 目录（`~/.codex/skills`、`~/.trae-cn/skills`、`~/.dsh/skills`、`~/.claude/skills`、`~/.agents/skills`）中指向 `targetDir` 的符号链接/Junction；
     - `managementKind: 'canonical-shared' | 'standalone'`（命中 `.agent-skills-canonical` 命名、`hasHardlinks === true` 或 `referencedByLinks.length > 0` 均判为 `canonical-shared`）。
2. **安全原地写入协议（替代整目录 `renameSync` 替换，零 0-byte 风险）**：
   - **全量可写性预检**：写入任何字节前，递归校验待更新技能下**每一个**既有目标文件（`SKILL.md`、`references/*`、`paperquay-skill.json`）均非符号链接且具备写权限（`assertFileWritable`），杜绝半途遇到只读子文件失败并误走 `EPERM` 重试。
   - **按技能精确差异更新**：仅处理 `missing ∪ changed ∪ missingMeta ∪ staleMeta ∪ orphaned`，未变化技能零 I/O。
   - **元数据单改快路径**：当 `contentInSync === true` 且仅 `staleMeta`/`missingMeta` 需要刷新时，完全不触碰 `SKILL.md` 与 `references/*`，仅原地覆写 `paperquay-skill.json`。
   - **硬链接无损原地写入（`writeFileInPlacePreservingHardlink`）**：
     1. 先在外部 `backupRootDir` 完成全量字节校验备份（跨盘符安全，绝不跨盘 `renameSync`）；
     2. 逐文件字节比对：内容一致直接跳过（保留 `mtime` 与 `ino`）；内容有变更且目标已存在时：
        - 确认 `stat.mode` 写权限位正常后，以 `fs.openSync(dst, 'r+')` 打开（仅在确认非只读文件时对 Windows `EBUSY/EPERM/EACCES` 启用退避重试，参考 `electron/cli/setupShim.cjs:632-698`）；
        - **先写后截断（杜绝 0-byte 窗口）**：从偏移 `0` 循环调用 `fs.writeSync(fd, buf, offset, buf.length - offset, offset)` 直至写满全部字节；仅当原文件长度 `oldSize > buf.length` 时再调用 `fs.ftruncateSync(fd, buf.length)`；最后 `fs.fsyncSync(fd)` 并关闭句柄。此顺序 100% 保留 NTFS/POSIX `ino` 与 `nlink`，变更即时生效于全部 26 个硬链接工作区，3 个 CLI Junction 零 `ENOENT` 窗口，且遇 `ENOSPC` / 杀毒拦截绝不会把 27 份工作区文件同时截成 0 字节；
     3. **同策略原地回滚**：若某技能写至中途失败，使用同一个 `writeFileInPlacePreservingHardlink` 从外部校验备份逐文件原地恢复（严禁回滚时用 `copyFileSync`/`renameSync` 打断硬链接）；
     4. **严禁**先删除再重建 `paperquay-skill.json`（同步根治 `scripts/sync-skills.cjs:248`）；
     5. **结构变更显式回报**：若在 `hasHardlinks === true` 目标内**新增了新文件名**或**删除了废弃子文件**（删除仅解除主仓入口，不会删除工作区旧硬链接），结果结构显式返回 `newFilesCreatedInHardlinkedTarget: string[]` 与 `removedFilesInHardlinkedTarget: string[]`，UI 提示运行外部工作区分发器对齐文件集合。
3. **共享主仓 UI 默认保护**：
   - `McpSettingsSection.tsx` 初始勾选逻辑改为：**仅默认勾选 `managementKind === 'standalone' && !contentInSync` 的目标**；`canonical-shared` 目标（如 `~/.agent-skills-canonical`）默认**不勾选**，展示清晰徽标（`外部共享主仓 · 27 处硬链接 · 3 个 CLI 软链引用`）与安全说明（`同步采用硬链接原地更新，备份存至 PaperQuay 数据目录，绝不写入 Skills 目录`）。

#### S1-3：版本 SSOT、内容与元数据解耦、统一 `sync-skills.cjs`
1. **统一版本解析函数**：在 `electron/backend/mcpClientConfig.cjs` 提取 `resolveCurrentAppVersion({ app, bundleManifestPath, packageJsonPath })`，`mcp_get_client_config`、`resolveMcpClientSyncPlan`、`mcp_sync_bundled_skills`、`updateCliPathRegistration` 四处统一调用。
2. **解耦内容一致性与 App 版本号（兼容现有单测 mock）**：
   - `paperquay-skill.json` 增加 `contentHash`（即 `hashSkillDirectory` SHA-256）：`{ name, version, contentHash, source, syncedAt }`。
   - `compareSkillsDirs` 明确返回：
     - `inSync`（保持既有字段名）与 `contentInSync`（同义显式字段：`missing.length === 0 && changed.length === 0 && orphaned.length === 0`）；
     - `metadataOnlyDrift = contentInSync && (staleMeta.length > 0 || missingMeta.length > 0)`（覆盖版本滞后与缺失标记文件两种场景）；
     - `strictInSync = contentInSync && missingMeta.length === 0 && staleMeta.length === 0`（供 `scripts/sync-skills.cjs --check --strict-version` CI 门禁继续使用）。
   - `AgentHealthStrip` 与 `BundledSkillsCard` 读取 `target.contentInSync ?? target.inSync ?? target.strictInSync`（100% 兼容 `tests/phase1McpSettings.test.ts:768,1252` 既有 mock），以内容一致作为绿灯健康态；若仅 `metadataOnlyDrift === true`，以低打扰信息条提示「内容已是最新（元数据版本待刷新）」，不再拉响琥珀告警。
3. **消除 `scripts/sync-skills.cjs` 重复逻辑**：直接导入 `electron/shared/mcpClientDiagnostics.cjs` 的 `hashSkillDirectory`、`compareSkillsDirs`、`detectLocalSkillTargets` 与硬链接无损同步引擎，彻底消除 `localeCompare` 哈希漂移、`realpathSync` 策略冲突与 `paperquay-skill.json` 删后重建问题。

#### S1-4：MCP 描述治理、宿主发现扩展与职责边界
1. **描述版本校验与分级健康态（兼顾既有测试契约）**：
   - 修复 `diagnoseMcpClientEntry`（`mcpClientDiagnostics.cjs:1197-1207`）：改用精确正则 `/\bPaperQuay\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/` 与 `/(?:（|\()(\d+)\s*(?:工具|tools)(?:）|\))/` 替代脆弱 `.includes()`。
   - 引入 `metadataOnlyDrift: boolean`（当 `command`、`args`、`env` 与 `toolCount` 均正常，仅 `description` 版本号落后时为 `true`）：保留 `descriptionStale: true`（满足 `tests/mcpClientDiagnostics.test.ts:598` 契约），健康分级设为 `info`（非告警 `warning`），并将打包态文案改为操作导向（`描述版本待刷新，可按需一键同步`），**严禁在 GUI 中输出 `run npm run mcp:sync-config`**。
2. **扩展外部宿主发现 + 严守归属边界**：
   - 在 `discoverExternalClientConfigPaths` 新增只读发现与可选写入（默认未配置不勾选）：
     - `trae-cn`：`%APPDATA%\Trae CN\User\mcp.json` 与 `~/.trae-cn/mcp.json`（`mcpServers-json`）；
     - `t3-antigravity`：`~/.t3/userdata/providers/antigravity/*/config/mcp_config.json`（`mcpServers-json`，以 profile 短哈希标注）。
   - **明确归属边界**：PaperQuay 仅管理各客户端直接读取的 MCP 配置文件，不猜测也不改动外部工具链模板注册表（例如用户自定义 `stack` / Proma 模板注册表）。
   - **语义等价防样式抖动**：在 `computeMcpClientConfigMutation` 比较既有配置与目标配置前，对路径参数执行 `normalizeComparablePath` 语义比对；若 `command`/`args`/`env`/`description` 语义一致，返回 `action: 'up-to-date'`，避免仅因 `/` vs `\` 或路径大小写重写配置。
3. **统一 `scripts/mcp-doctor.cjs`**：移除重复的配置发现与 TOML 解析代码，直接复用 `electron/shared/mcpClientDiagnostics.cjs`，使 CLI doctor 与桌面端对 Proma、Trae CN、T3 Code 保持 100% 诊断一致。

#### S1-5：IPC 路径/符号链接安全收口与设置界面易用性升级（已吸纳 RT-P0-2）
- **修复 `assertSafeSyncTargetPath` 既有目录父链校验漏洞（`mcpClientDiagnostics.cjs:2365, 2419-2431`）**：
  - 将 `parentDir` 统一固定为 `path.dirname(resolvedPath)`（不再把 `resolvedPath` 本身当成 `parentDir`）；
  - 无论目标位于 `homeDir` 还是用户自定义盘符（如 `D:\my-skills`），均从磁盘根/盘符开始逐级走查全部已存在祖先目录，拦截任何中间符号链接逃逸（修复 `allowedRoots = [customDir]` 时 `relFromRoot === ''` 跳过检查的漏洞）。
- **IPC 授权白名单与外置备份绑定（`electron/backend.cjs:679-758`）**：
  - `mcp_sync_bundled_skills`：按 `normalizeComparablePath` 核验入参 `targetDirs` 必须属于 `detectLocalSkillTargets({ env, repoRoot }) ∪ appSettings.mcpCustomSkillDirs`（兼容 `D:\...`、`PAPERQUAY_SKILLS_DIR` 与开发态 `../skills`），传入对应授权根作为 `allowedRoots`，并传入 `backupRootDir = path.join(appPaths.dataDir, 'backups', 'skills-sync')`；
  - `mcp_preview_client_sync` / `mcp_sync_client_configs`：核验目标属于 `discoverExternalClientConfigPaths()` 发现集合，传入 `[homeDir, env.APPDATA, appPaths.dataDir, ...(isPackaged ? [] : [path.dirname(appPath)])]` 作为 `allowedRoots`（兼容开发态 `../mcp.json`），并传入 `backupRootDir = path.join(appPaths.dataDir, 'backups', 'mcp-config-sync')`。
- **UI/UX 改进**：
  - `McpSettingsSection.tsx`：依据已配置客户端实际状态反推初始 `launchMode`（全部为 `env-free` 时默认选中 `env-free`）；
  - `McpClientsCard.tsx`：按宿主家族聚合折叠多实例条目（如 `Proma 工作区 (23/26)`、`T3 Code (3)`、`Trae CN (2)`），提供「全选待更新 / 取消全选」快捷栏；
  - `src/app/settings/mcp/types.ts`：补全 `SkillsTargetStatus.source` 及共享主仓/硬链接字段。
  - **测试门禁提醒**：新增任何 Lucide 图标到 `McpSettingsSection.tsx` 时，必须同步登记到 `tests/batch2A11yAndContrast.test.ts:65-110` 的 `LUCIDE_ICONS` 数组。

---

## 第二部分（问题 2）：长文档章节划分重构（实机取证 + 业界 SOTA + 12 文档实测 + 五层混合级联架构）

### 2.1 本机全库与《Stewart Calculus》五步因果链铁证

#### （A）全库 0% 使用 PDF 原生书签（3 条断链路径）
本机 318 篇已索引文献中，`structure_source = 'pdf_outline'` 为 **0 篇（0.0%）**（317 篇 `mineru_headings`，1 篇 `synthetic`）。但对库中最长的 Top-30 图书（573–1,421 页）实测 `pdfjs-dist` `extractOutline()` 后发现：
- **20 / 30（66.7%）** 拥有高质量内嵌 PDF 书签，用 PaperQuay 已内置的 `FileHandleRangeTransport` 流式读取每本仅需 **18–184 ms**！
- **2 / 30（6.7%）** 含扫描仪垃圾书签（`方宝瑞` `hw000..hw999`、`Raymer` 1,097 条 `.tif` 路径）。
- **8 / 30（26.7%）** 无内嵌书签（中文工程手册、Leishman、Padfield、NASA 报告等）。

3 条断链路径：
1. **桌面渲染进程建索引**：`src/services/rag.ts:50-60` 未声明 `pdfOutline`/`mineruHeadings`/`pageCount`/`itemType`；`src/services/localRag.ts:1010,1048,1084,1248` 与 `src/features/reader/ragStagedRebuild.ts:212` 均未传递；`src/services/desktop.ts:478` 虽导出了 `extractPdfOutline`，全 `src/` **0 处调用**！
2. **纯 Node / MCP / CLI 管线**：`electron/backend/rag/indexPipeline.cjs:1209-1217` 写为 `needPdfExtraction = wantPdf && (sourcePreference !== 'mineru-preferred' || !mineruData)`，默认 `mineru-preferred` 只要命中 MinerU 缓存就跳过整个 PDF 读取，`structureInputs.pdfOutline` 恒为 `undefined`！
3. **存量回填与「刷新章节划分」**：`indexing.cjs:1149,1353` 与 `aiCommands.cjs:2356-2371` 仅从 `rag_chunks.section_path` 重建，从不读取原始 PDF 书签或 MinerU `content_list_v2.json`。

#### （B）《Stewart Calculus》出现 51 碎章 + 两大 550 页吞噬章的五步因果链
1. **MinerU `content_list_v2.json` 标题层级严重退化**：41,357 块中 1,260 个 `title` 块的 `level` 分布为 **`{ L1: 13, L2: 1247 }`（99.0% 全为 L2！）**。实测 PDF 真实字号显示全部 16 个章标题均为精准 **`30.0 pt`**（小节 `14.0 pt`、子节 `11.5 pt`、正文 `10.0 pt`）；但 MinerU 仅凭标题框高度判级，单行章标题（Ch.1–7、9、13–16、`Appendixes`）在 1000 归一化坐标下 `bboxH = 39–45` 全被判为 `L2`，只有**两行折行**的章标题（Ch.8/10/11/12，`bboxH = 84–89`）超过阈值拿到 `L1`！
2. **`src/shared/ragChunker.cjs:1349-1359` 将坏层级焊死进 `chunk.sectionPath`**：
   - 第 1–26 页尚无 `L1` 入栈，每个 `L2` 弹出前一个 `L2`，产生 **50 个单层伪顶层章**（封面、WebAssign 广告、公式速查卡、作者名、版权、p.9–14 印刷目录条目、前言 `n Conceptual Exercises` 项目符号等）。
   - 第 36 页 `A Preview of Calculus`（`L1`）入栈后，接下来 **558 页（pp. 36–593，完整 Ch.1–7）** 全部章标题都是 `L2`，`while (stack.top.level >= 2)` 永不弹出该 `L1`，导致 393 个子节点全部挂入 `["A Preview of Calculus", ...]`！
   - 同理，`Further Applications of Integration`（p.594 `L1`）吞噬 Ch.9，`Vectors and the Geometry of Space`（p.864 最后正文的 `L1`）吞噬 Ch.13–16 + 附录 + 答案 + 索引（**459 个子节点，pp. 864–1413 共 550 页**）！
3. **`src/shared/longDocOutline.cjs:595-601, 765` 盲信坏深度并绕过编号推演**：因为同时存在 `{1, 2}` 两级且不是单根包裹，`grammar.hasHierarchy` 判为 `true`，第 765 行直接采用坏深度，完全跳过 `inferDepthFromNumbering()`。
4. **`src/shared/longDocOutline.cjs:685, 706` 对分块路径禁用高频重复标题去噪**：因 `fromExplicitHeadings: false`，直接 `continue` 跳过重复标题过滤，致使大量 `SOLUTION`、`EXAMPLE`、`CONCEPT CHECK`、`PROOF` 残留在树中。
5. **丢弃视觉几何 + 角色/语法漏网**：`ragChunker.cjs:1608` 与 `mineruSegments.ts:116` 丢弃 `block.bbox`；`APPENDIX_ROLE_RE`（`longDocOutline.cjs:45`）漏配 `"Appendixes"`；`INDEX_EN_ROLE_RE`（L51）因 `^...$` 锚点漏配 `"A144 INDEX"`（21 页、18,546 token 索引被当正文）；`TOP_NUMBER_RE`（L519）在已有 `第X章` 的书中仍把 `1. xxx` 升格为第 1 章（导致《程不时》第 8 章被窃走 45 页）。

> **全库同源验证**：《深度学习花书》（738 页）MinerU 输出 `{L1:1, L2:391}` → 数据库仅剩 2 章（第 1 章吞 441 页）；《卫 硕士论文》（116 页）答辩委员会名单拿 `L1` 吞噬全部 7 章（pp.6–116）；《方宝瑞》（1350 页）`{L1:2, L2:1351}` 产生 438 个漂浮顶层章且 Ch.7 吞噬 Ch.7–18。

### 2.2 关键陷阱实测：为什么不能直接把 `extractOutline()` 接入现有引擎？

| 实测图书 | 直接喂入现有引擎结果 | 规划器输出 | 结论 |
|---|---|---|---|
| **Stewart Calculus (1421p)** | `pdf_outline`, `conf=0.9886`, `depth1=27` | 25 章（Ch.1–16 全对，仅 `Appendixes` 和 5 个前言项角色待修） | 显著改善 |
| **方宝瑞 飞机气动布局设计 (1350p)** | **误通过**（`conf=0.7849 >= 0.55`），`depth1=2` | 仅剩 2 巨章：`1114`（pp.1–1000）与 `未标题.PDF.pdf`（pp.1001–1350） | **灾难性回归** |
| **Raymer Aircraft Design (1096p)** | **误通过**（`conf=1.0000`），`depth1=1097` | 生成 **1,015 章**，标题全为 `J:\Raymer AD\out\raymer1 - 0002_2R.tif` | **灾难性回归** |

**裁决**：PDF 原生书签必须经过严格的**垃圾书签拒收门禁 + 三级信任分类（`FULL / SKELETON / IGNORE`）**，绝不允许无校验直接采纳。

### 2.3 业界 SOTA 方案横向对比与选型裁决

| 业界方案 | 核心机制与代表实现 | 优势 | 局限 | 对 PaperQuay 的可移植价值 |
|---|---|---|---|---|
| **VectifyAI PageIndex**（Classic + 2026 Flash + `tree_optimize`） | Flash 12 阶段零 LLM 布局引擎 + **三级书签融合（`FULL`/`SKELETON`/`IGNORE`）** + Classic 印刷目录偏移校准与 `verify_toc` 自愈 + `tree_optimize` 成本模型合并/展开 + `SummaryScheduler` 自底向上调度 | 业界长文档结构化标杆；明确拦截垃圾书签；支持在粗书签（`SKELETON`）内部嫁接子节；视图合并/展开不破坏主树 | 原生为 Python/PDFium；Classic 无目录时 LLM 成本高；缺少教材公式卡/习题/索引细分 | **核心架构蓝图**：三级书签信任门禁、印刷目录偏移众数校准+回验、主树与视图解耦、`SummaryScheduler` 全部可纯 JS 移植 |
| **IBM Docling + `docling-hierarchical-pdf`** | 三阶段后处理：`PyMuPDF 书签对齐` → `编号树`（罗马/阿拉伯/字母）→ `cleanup_non_headings`（垂直 `std(y)` 去页眉）+ 1D 字号密度聚类 + 粗斜体破平局 | 零 LLM、确定性强，专治布局模型平铺 L1 标题 | 编号重置（如附录 `A.1`）会整段抛异常放弃；不处理印刷目录页；ASCII 清洗伤及 CJK | **直接吸收**：引入 Unicode/CJK 安全标准化 + 分段编号容错 + 轻量 1D 字号/框高密度聚类（~40 行 JS，零 sklearn 依赖） |
| **MinerU `title_leveling.py` & MinerU-Popo**（`arXiv:2605.24973`） | 仅向 LLM 发送 `{idx: title}`（防提示注入、严格索引覆写校验）；Popo 用**标题密度锚点重叠滑窗 + 跨窗平均层级偏差同步（$\Delta_L$）**解决超长书全局一致 | 彻底解决超长书单次送审溢出与跨窗口层级错位（+4.8pp TEDS） | 原生 `title_leveling` 忽略 `middle.json` 框高/字号；Popo 需本地 4B VLM | **吸收算法模式**：作为可选低成本 Tier 4 LLM 裁判核心协议（仅发紧凑标题+框高/字号，超 150 标题启用重叠滑窗层级同步） |
| **ICDAR / FinTOC / HiPS / Marker / HP Labs** | 右对齐单调页码印刷目录检测、奇偶页 `WIN=8` 页眉页脚检测（HP Labs）、连续条带与频次去噪（Marker `IgnoreTextProcessor`）、书籍功能分区（GROBID / EMNLP `D17-1077`） | 专攻无书签扫描/数字化教材与期刊页眉去噪，零 LLM | 原实现分散于 Java/Python 工具链 | **算法收割**：全部以纯 JS 集成进 Stage 0 去噪、Tier 2 印刷目录解析与 Tier 5 区段分类 |
| **PyMuPDF4LLM `IdentifyHeaders`** | 统计全文字号众数做正文基准，按字号降序映射 `H1..H6` | 极快、简单 | 硬编码 `body_limit=12pt` 破坏 9–10pt 双栏论文；封面大字抢占 H1 | 仅借鉴动态正文众数字号思想（移除 12pt 下限并排除封面页异常值） |

### 2.4 本机 12 篇真实文档多级原型实测基准

使用 PaperQuay 自身依赖 `pdfjs-dist@4.8.69` + 既有 MinerU 缓存对 12 篇真实异构文档（英文教材、中文译著、扫描中文专著、工程设计手册、硕士论文、NASA 报告、双栏中文期刊）执行只读原型实测：

| # | 真实文档（页数 / 分块） | 现状 DB `source / d1` | Tier 1：校验后 PDF 书签 | Tier 2：印刷目录 + 偏移校准 | Tier 3：排版（Bbox/字号）+ 语法 | 最终胜出层与实测结果 | Tier 4 可选 LLM 载荷（估算） |
|---|---|---|---:|---:|---:|---|---|
| 1 | **Stewart Calculus**（1421p / 8488） | `mineru` / **63**（51碎章+两巨章） | **通过**：16章+附录+索引（148ms） | **盲测通过**：17/17 零页误差（434ms, 偏移`+35`） | **纯 bbox 行高 `>=38`**：19/19 全对（12ms） | **Tier 1**：16/16 章精准还原 | 284行 / 3,057 tok（~$0.0022） |
| 2 | **Gudmundsson 通用飞机设计**（1146p / 7508） | `mineru` / **68**（Ch.3被吞） | **通过**：26章+4附录（69ms, 790节点） | — | 71章（23ms） | **Tier 1**：26/26 章精准还原 | 330行 / 4,342 tok（~$0.0025） |
| 3 | **Anderson 空气动力学基础**（1165p / 4766） | `mineru` / 26 | **通过**：4篇/29章+5附录（139ms, 4层） | — | 16章（4ms） | **Tier 1**：4 篇完整树 | 234行 / 2,884 tok（~$0.0021） |
| 4 | **Goodfellow 深度学习花书**（738p / 2344） | `mineru` / **2**（前441页被吞） | **通过**：3篇/20章（51ms, 192节点） | — | **20/20 章**（3ms） | **Tier 1**：20/20 章精准还原 | 226行 / 3,152 tok（~$0.0022） |
| 5 | **卫 消防无人机 [中文硕士论文]**（116p / 272） | `mineru` / **5**（全7章被吞） | **通过**：7/7章 `第1-7章`（19ms） | — | **7/7 章**（1ms） | **Tier 1**：7/7 章精准还原 | 108行 / 1,700 tok（~$0.0018） |
| 6 | **方宝瑞 飞机气动布局设计 [扫描]**（1350p / 4243） | `mineru` / **438**（漂浮碎片） | **拦截**：扫描码 `1002/1002`（201ms） | **通过**：19/19章 `第1-19章`（338ms, 偏移`+24`） | **通过**：19/19章精准页码（9ms） | **Tier 2/3**：438 → **19/19 章** | 297行 / 4,101 tok（~$0.0024） |
| 7 | **Raymer Aircraft Design**（1096p / 4459） | `mineru` / **90**（15个Introduction） | **拦截**：`.tif`路径 `1097/1097`（117ms） | **通过**：23/24章+6附录=29（865ms, 偏移`+30`） | 12章（5ms） | **Tier 2**：90 → **29 章+附录** | 269行 / 3,091 tok（~$0.0022） |
| 8 | **程不时 飞机设计手册第5册**（802p / 3415） | `mineru` / 32（子编号抢章） | **无书签**（9ms） | 拒绝（MinerU目录断行） | **通过**：19/19章 `第1-19章` + Ref（17ms） | **Tier 3**：19/19 章精准还原 | 304行 / 4,881 tok（~$0.0026） |
| 9 | **Leishman 直升机空气动力学**（870p / 4195） | `mineru` / 31（14个Bib拆裂） | **无书签**（18ms） | 部分：12/14章（242ms, 仅8/12=66.7%核验） | **通过**：**14/14章全对**（pp.42–870, 3ms） | **Tier 3 胜出**（质量分仲裁） | 270行 / 3,595 tok（~$0.0023） |
| 10 | **Felker XV-15 悬停试验 [NASA]**（99p / 231） | **`synthetic`** / 9 | **无书签**（10ms） | 无目录 | **通过**：9/9 节（SUMMARY..APPENDIX A, 1ms） | **Tier 3**：摆脱伪切分，9/9 精准 | 20行 / 554 tok（~$0.0015） |
| 11 | **Farassat 公式 1/1A [NASA]**（25p / 130） | `mineru` / 4（`2-`吞20页） | **无书签**（4ms） | 无目录 | **通过**：6/6 节（`Ack, Summary, 1-..4-`, <1ms） | **Tier 3**：6/6 精准还原 | 16行 / 573 tok（~$0.0015） |
| 12 | **尤少春 eVTOL [5p双栏中文论文]**（5p / 43） | `mineru` / 8（页眉与`[23]`误切） | **无书签**（3ms） | 无目录 | 朴素行扫误抓表格数字行 → 需表格/双栏过滤或 Tier 4 | **Tier 3(表格过滤)/Tier 4** | 12行 / 880 tok（~$0.0016） |

**实测得出的 3 条关键工程洞见**：
1. **Leishman 仲裁启示**：Tier 2（12/14 章，核验率 66.7%）弱于 Tier 3（14/14 章全对），因此 **Tier 2 不能无条件覆盖 Tier 3**，必须通过统一质量分（章节号连续度、页码核验率 `>= 80%`、最大空白跨度比）对比择优。
2. **Stewart 盲测验证**：即便完全屏蔽 PDF 书签，仅靠保留 MinerU `block.bbox` 单行行高（`lineH >= 38`）即可在 **12 ms** 内 **19/19（100% 精度/召回）** 还原全书所有章边界。
3. **短双栏论文防表格误判**：对 `尤少春` 等无书签 5 页双栏期刊，必须引入数字/单位占比过滤与 MinerU `table` bbox 排除，防止把表格行当成字号标题。

### 2.5 新架构设计：五层混合级联章节切分引擎（已吸纳 RT-P0-3 & P1-3/P1-4）

> **架构与锁序红线**：
> 1. 保持 `src/shared/longDocOutline.cjs` **零 `require()`**（`tests/r4OutlineTreeDb.test.ts:81`），**绝不**在 `longDocOutline.cjs` 中 `require('printedTocParser.cjs')`；
> 2. 所有 `pdfjs-dist` 流式读取集中在 `electron/backend/pdfStructureExtractor.cjs`（经 `electron/pdfJsAssets.cjs` 动态 `import(pathToFileURL(...))`，代码中连注释/报错文本都**严禁**出现 `FORBIDDEN_MCP_BUNDLE_MARKERS` 字面量，每页后立即 `page.cleanup()`）；
> 3. **锁外提取原则**：所有 PDF.js 提取必须在 `withPaperRagLock` 和 SQLite 事务**之外**完成（在 `electron/backend.cjs` 命令前置预提取阶段执行，入锁后再复核 `sourceRevision`）；`stepDocumentStructureBackfill`（Worker 线程）与只读 `estimate_document_overview` 保持 **100% 零 PDF.js I/O**。

```text
[主进程 / 纯Node: pdfStructureExtractor.cjs (withPaperRagLock 之外, 零静态内联)]
  ├─ 1. 流式提取 PDF 原始书签 (getOutline, 5~200ms) + getPageLabels()
  ├─ 2. 仅当书签缺/触发垃圾预判且 pageCount >= 40: 流式提取前 min(35, pageCount) 页视觉行 (x/y/fontSize)
  └─ 3. 从 MinerU content_list_v2.json / middle.json 读取保留 bbox 的 mineruHeadings + tableBboxes
                          │ (纯 JSON 数据入参)
                          ▼
[后端纯逻辑: printedTocParser.cjs] ──► (生成纯数据 printedToc + tocPageRanges) ──┐
                                                                                    ▼
[零-require 核心: src/shared/longDocOutline.cjs::buildDocumentOutlineTree]
  ├─ Stage 0: 页眉/页脚/奇偶页同频条带 (HP Labs WIN=8) + 水印 + 印刷页码提取
  ├─ Tier 1 : PDF 书签垃圾门禁 + 三级信任分级 (FULL / SKELETON / IGNORE)
  ├─ Tier 2 : 接收已解析 printedToc + 抽样页码回验 + 严格完备度阈值
  ├─ Tier 3 : MinerU Bbox 单行高聚类 + 退化 L1/L2 熔断 + 强健编号树 (含连字符/尾置节号/中文章节)
  │           + k.1 章首配对 + 全路径高频噪声过滤 + tocPageRanges 与表格区排除
  ├─ 仲裁器 : 对比 Tier 1(非FULL) / Tier 2 / Tier 3 综合质量分 (覆盖率、单调性、核验率、最大空洞比)
  ├─ Tier 4 : [可选低成本 LLM 目录裁判] 仅在确定性置信度 < 0.70 或用户显式点击「AI 校准目录」时触发
  │           • 仅发紧凑候选标题清单 (p|h|f|title)，>150 条启用 MinerU-Popo 密度锚点滑窗 + ΔL 同步
  │           • 严格 JSON 索引校验 + 确定性页码回验门禁 (PageIndex verify_toc)
  └─ Tier 5 : 兼容 5 枚举 role + 确定性可重算 subRole (零 Schema 迁移、100% 兼容 pre-v0.11 只读库)
```

#### 各层关键实现规格

1. **全链路锁外打通 PDF 书签、MinerU `bbox` 与 `itemType`（已对齐 `D21` 与 `reuse-if-current`）**：
   - `electron/backend/rag/indexPipeline.cjs:1209-1217`：解耦轻量 `extractOutline()` 与整本全文提取 `needPdfExtraction`——只要 `primaryInfo.exists`，即便在 `mineru-preferred` 模式下也始终在事务外提取 `pdfOutline`。
   - **主进程锁前预提取（`electron/backend.cjs` 命令调用器）**：针对桌面端 `rag_index_document_lexical`、`rag_finalize_document_index`、`rag_commit_staged_rebuild`、`rag_refresh_document_structure`，在进入 `withPaperRagLock(key)` **之前**读取 `libraryStore` 获取 `primaryPdfPath`、`itemType`、`isbn`、`publisher` 与 MinerU 缓存，执行 `pdfStructureExtractor` 提取原始 `pdfOutline` / `printedToc` / 含 `bbox` 的 `mineruHeadings`；随后入锁并校验 `sourceRevision` 未漂移。
   - **Phase 2 零多余 I/O**：对 `rag_finalize_document_index`，若 `structurePolicy === 'reuse-if-current'` 且快速只读探测表明当前 `rag_nodes` 完整有效，直接跳过 PDF.js 预提取。
   - **`D21` 精准守约**：主进程向 `refreshDocumentStructure` 传入**原始提取到的 `pdfOutline`**（不提前剥空）：当调用方刻意省略或传入空 `pdfOutline` 且原树为 `pdf_outline` 时，仍严格返回 `status: 'preserved_native_outline'`（`D21` 全绿）；当传入了真实提取的垃圾书签（如 `方宝瑞`/`Raymer`）时，进入 `buildDocumentOutlineTree` 由 Tier 1 垃圾门禁判定 `IGNORE` 并安全升级为 Tier 2/3 高质量树！
   - **后台回填纯 SQLite 补齐 `itemType`**：`electron/backend/rag/structureBackfill.cjs` 保持零 PDF.js，仅经 `sourceBarrier` 已有 `library.sqlite` 连接读取 `papers.item_type` / `isbn` / `publisher`，配合 `persistStructureTree` 的 `doc_type` 自愈规则自动修正存量 29/29 学位论文与 24/53 图书误标。
   - `src/shared/ragChunker.cjs:1608-1628` 与 `src/features/reader/mineruSegments.ts:116-135`：完整保留 `bbox: [x0, y0, x1, y1]` 及折行校正后的单行高 `lineHeight`。

2. **Tier 1 垃圾书签拒收门禁 + 三级信任分类（`src/shared/longDocOutline.cjs`）**：
   - **`IGNORE`（拦截并记录 `rejectionReason`）**：条目 `< 3`；文件路径/扩展名占比 `> 0.25`（拦 `Raymer`）；扫描码/通用页码模板占比 `> 0.35` 或单模板收敛率 `>= 50%` 且非内容单位词（拦 `方宝瑞`）；1–2 个文件名式包裹根承载 `> 50` 节点；扁平逐页书签（`maxDepth === 1 && entries >= 0.85 * pageCount`）；独立标题占比 `<= 0.25` 或页码逆序率 `> 20%`。
   - **`FULL`**：通过门禁且 `maxDepth >= 2 && entries >= max(6, floor(pageCount / 20))` 且最大顶层跨度 `<= 0.65 * pageCount` → 采纳 `pdf_outline`。
   - **`SKELETON`**：通过门禁但仅单层粗章 → 锁定顶层章界，在各章内部用 Tier 2/3 挂接子节。

3. **Tier 2 印刷目录解析器（新建 `electron/backend/rag/printedTocParser.cjs`）**：
   - 仅当 Tier 1 缺失/`IGNORE` 且 `pageCount >= 40` 时在前 `min(35, max(12, floor(pageCount / 5)))` 页运行。
   - 识别显式目录头（排除 `List of Figures/Tables`/`图目录`/`表目录`）与右对齐单调页码行，记录全部 `tocPageRanges`（含 Brief + Detailed 双段目录）供 Tier 3 排除。
   - 优先使用 `getPageLabels()` / Stage 0 印刷页码；否则对分层抽样 `min(25, entries)` 做正文标题模糊对齐（支持 CJK + 拉丁 + 去公式），取分段众数偏移 $\Delta$ 并在 `±4` 页窗口吸附真实标题页。
   - **严格仲裁门槛**：抽样核验率 `>= 0.80`、章节序连续度 `>= 0.75` 且无 `> 0.45 * pageCount` 黑洞，方可与 Tier 3 竞争胜出（杜绝 Leishman 半残目录压过全对 Tier 3）。

4. **Tier 3 根治 `longDocOutline.cjs` 6 项确定性缺陷**：
   - **退化 MinerU `level` 熔断**：单一层级占比 `> 90%` 或 `L1 < 2%` 且 `Chapter N`/`第X章`/`N.1` 落在 `L2` 时，强制 `hasHierarchy = false`。
   - **单行高 1D 视觉聚类 + `k.1` 章首配对**：按折行修正后的 `estimatedLineHeight`（排除封面第 1 页）聚类，结合 `k.1` 节首边界向前 1–3 页配对大字号/大框高章标题。
   - **全路径高频与样板噪声过滤**：移除 `longDocOutline.cjs:685,706` 的 `if (!item.fromExplicitHeadings) continue;`；过滤 `SOLUTION`、`EXAMPLE \d+`、`CONCEPT CHECK`、`TRUE-FALSE QUIZ`、`PROOF`、`■/n` 装饰符号项与奇偶页眉；各章末局部 `Bibliography`/`References`/`Exercises` 嵌套于所属章下。
   - **目录页与表格区排除**：跳过 `tocPageRanges` 内候选标题；过滤数字/单位占比 `> 45%` 或落入 MinerU `table` bbox 内的行（解决 `尤少春` 双栏表行误判）。
   - **语法与角色补全**：`hasChapters === true` 时强制 `1. xxx`/`（1）` 深于章级（修复《程不时》）；支持连字符编号 `2- Title`（修复 `Farassat`）与粘连尾置节号 `Functions1.4`；`APPENDIX_ROLE_RE` 增补 `appendixes`；`INDEX_EN_ROLE_RE` 支持页码前缀 `A144 INDEX`；修复大附录报告覆盖率误罚（`Felker`）。

5. **Tier 4 可选低成本 LLM 目录裁判**：
   - 仅当 Tiers 1–3 综合质量分 `< 0.70` 或用户显式触发「AI 校准目录结构」时调用（绝不在估算或后台静默消费 Token）；
   - 仅发送紧凑候选标题清单（实测 12 篇全量仅需 **554–4,881 输入 Token / ~$0.0015–$0.0026**）；`> 150` 条启用 MinerU-Popo 密度锚点重叠滑窗（每窗 ~120 条，重叠 15–20 条）+ 跨窗平均层级偏差同步 $\Delta_L$ + `verify_toc` 确定性页码回验。

6. **Tier 5 结构化区段分类与 `subRole` 确定性重算（已吸纳 RT-P1-3）**：
   - `rag_nodes.role` 严格保持既有 5 枚举 `front_matter | body | appendix | references | index`（零破坏 `tests/r4OutlineTreeDb.test.ts`）；
   - 细粒度 `subRole`（`cover_copyright | marketing_front | formula_sheet | preface_abstract | toc_echo | exercises | standard_body`）由 `longDocOutline.cjs::classifySectionSubRole(node, context)` 基于 `(role, title, sectionPath, pageStart, pageEnd, chunkCount, tokenEstimate, firstBodyPage)` **确定性实时重算**——无需新增数据库列、零 Schema 迁移、100% 兼容 pre-v0.11 只读库与既有导览重载！

---

## 第三部分（问题 3）：长文档导览 / 章节卡片全链路缺陷根因与重构方案

### 3.1 四大 P0 缺陷深度根因与根治方案

#### [P0-1] 截断硬上限引发 65.3% 章节摘要与全文摘要裸 JSON 损坏（已吸纳 RT-P0-7）

- **精确根因链**：
  1. **硬上限饿死推理模型**：v0.17.0 `overview.cjs:835-847` 将 `maxOutputTokens` 截死在 `1600/2800`；`isReasoningEffortCapableModel` 漏掉 `deepseek-v4.1-flash-1214`/`v3`/`qwen3`/`glm-*` 且 `overviewLowReasoning` 默认 `false`，思考链耗完大部分配额导致 JSON 拦腰截断。
  2. **零截断校验**：虽然 `openAiChat`（`openAiTransport.cjs:471`）已返回完整原始响应且 `aiCommands.cjs:454-462` 已有 `isChatOutputTruncated(data)` 判据，但 `overview.cjs:1395-1409` 从未检查 `finish_reason === 'length'` / `status === 'incomplete'`。
  3. **最终汇总白耗输出预算**：启用 Group-and-Reduce 时（`overview.cjs:1369-1372`），`summaryPrompt.cjs:664` 仍要求输出 `"chapters": [...]`，但传入 `doc-group-1..4` 在 `summaryPrompt.cjs:919` 100% 失配被扔掉，直接将最终响应推过 2,800 截断悬崖。
  4. **解析器静默放行损坏文本并写入 `ready`**：`jsonHelpers.cjs:185-189` 的 `[...]` 切片回退 + `summaryPrompt.cjs:839-875, 909-977` 将残缺 `{...`、裸 `coreThemes`/`keyPoints` 数组甚至 `[0,2]`/`[8]` 数学区间直接写入 `summary_status = 'ready'`。
  - **SQLite 铁证**：Run 1（未截断）**0/186（0%）**损坏；Run 2（v0.17.0 截断）**287 残缺 `{...` + 108 裸 `[...]` 数组 = 395/605（65.3%）**损坏 + `executiveSummary` 裸数组。
- **根治方案**：
  1. **分离两类模型能力判据 + 尊重预设天花板 + HTTP 400 自动降级**：
     - 拆分为两个清晰谓词：`isReasoningBudgetModel(config)`（覆盖 `o1/o3/o4/gpt-5/claude-/gemini-2.5/3/deepseek-r1/reasoner/v3/v4/qwen3/qwq/glm-4`，用于放宽输出预算）与 `supportsReasoningEffortParam(config)`（支持 `reasoning_effort` 字段的端点/模型）；
     - 提高安全上限：普通模型默认节点 `4096` / 全文 `6144`，`isReasoningBudgetModel` 默认节点 `6144` / 全文 `8192`；**始终尊重用户显式配置的更低预设上限**（`presetMax ? Math.min(presetMax, cap) : cap`），绝不强行越过模型硬上限触发 HTTP 400 `max_tokens exceeds model limit`（同步更新 `tests/ragOverviewConcurrencyAndDag.test.ts` `C12`）；
     - 在 `electron/backend/openAiTransport.cjs` 新增 `shouldDowngradeReasoningEffort(status, errorText)`（对称于 `shouldDowngradeJsonObjectFormat` L313）：当某兼容网关对 `reasoning_effort` 返回 HTTP 400 时，自动剥离 `reasoningEffort` 重试一次，绝不因参数不兼容导致整批失败！
  2. **严格截断校验 + 结构化解析 + 拒写脏 `ready`**：
     - 复用 `isChatOutputTruncated(response)` 拦截 `finish_reason === 'length'` / `status === 'incomplete'`；
     - 独立严格对象解析 `parseStrictJsonObject`（不走 `[...]` 数组切片）；若截断、非对象、或归一化后 `summary`/`executiveSummary` 为空或以 `{`/`[` 开头，自动重试最多 2 次（第 1 次在预设上限允许范围内提额 + 附精简 JSON 提示；第 2 次降级无 `json_object` 严格模式）；重试仍失败记 `summary_status = 'error'`，**永不写入 `'ready'`**。
  3. **删去最终汇总冗余 `chapters[]`**：`buildLongDocDocumentOverviewPrompt` 移除 `"chapters"` 输出要求，把全部输出配额集中给 `executiveSummary`、`coreThemes`、`readingGuide`、`keyTakeaways`、`limitationsOrCaveats`。
  4. **前端防御渲染 + 存量损坏检测与外科修复**：渲染层只读防御清洗历史残缺 JSON/数组并标出异常徽标；挂载时自动计数异常节点（如 `检测到 395 条损坏摘要`），提供一键 **「仅修复损坏项」**（`synthesisMode: 'repair_corrupted'`）。

#### [P0-2] 前言/WebAssign 广告劫持全文导览摘要
- **根因**：底层目录 51/61 章是 pp.1–36 广告/前言；`overviewPlanner.cjs:1264-1350` 按**章节个数**均分 4 组，前 3 组（75% 预算）全是 pp.1–22，pp.23–1421（98.4% 全书）挤进第 4 组；`overview.cjs:1539-1548` `budgetCards` 对 1 页封面与 558 页大章均分字符配额。
- **根治方案**：
  1. 借助 Tier 5 `role`/`subRole` 硬排除 `printed_toc`/`formula_sheet`/`exercises`/`bibliography`/`index`/`cover_copyright`/`marketing_front`（仅输出 1 行全书结构清单元数据）；
  2. **四槽定额预算（总输入封顶 8k–12k Token）**：Slot A 元数据与结构清单（`<= 4%`）、Slot B `preface_abstract` 意图锚点（硬封顶 `<= 12%` / `<= 800 tok`）、Slot C 全部正文 Part/Chapter 骨架（`~25%`）、Slot D **按页数/Token 均衡装箱**的 Group-and-Reduce 与正文全章等权保底配额（`~60%`）。

#### [P0-3] `docType` 静默覆写与 `persistStructureTree` 漏更新 `doc_type`（已吸纳 RT-P0-4）
- **根因**：`AssistantSidebar.tsx:509` 漏传 `defaultDocType`、`LongDocOverviewPanel.tsx:214` 默认 `'paper'` 覆盖 DB 已有 `'textbook'`（浪费 300 万 Token）；桌面建索引与后台回填漏传 `itemType`；且 **`electron/backend/rag/indexing.cjs:1654-1677`（`persistStructureTree`）的 `ON CONFLICT DO UPDATE SET` 完全遗漏了 `doc_type` 列**！
- **根治方案**：
  1. 前端 `docTypeTouchedRef`：未手改下拉框时向后端传 `docType: undefined`；同时经 `ReaderWorkspace → DocumentReaderTab → ActiveAssistantSidebar → AssistantSidebar → LongDocOverviewPanel` 传递 `paper.itemType` 推导展示值，挂载自动加载后同步真实 `docType`。
  2. 主进程锁前预提取与后台 `structureBackfill.cjs` 统一从 `library.sqlite` 补齐 `itemType`/`isbn`/`publisher`，并在 `longDocOutline.cjs:normalizeDocType` 增加结构兜底推断（ISBN / `>=150p`+多章 → `textbook`；`dissertation|thesis|学位论文|硕士|博士` → `thesis`；`manual|handbook|手册` → `manual`；`NASA|TR-|technical report` → `report`）。
  3. **修复 `indexing.cjs:1654-1677`（`persistStructureTree`）**：在 `ON CONFLICT DO UPDATE SET` 中加入条件更新 `doc_type`——当调用显式传入非默认 `docType`，或原值为 `'paper'`、新推断值非 `'paper'` 且 `overview_status IN ('none', 'error')`（或显式刷新结构携带强 `itemType` 证据）时更新 `doc_type`，让存量 29/29 学位论文与 24/53 图书自动自愈！

#### [P0-4] 粒度切换破坏缓存复用与统计指标矛盾（已吸纳 RT-P0-6）
- **根因**：`standard (61/596, 605)` → `compact (61/415, 421)` 因 `unitFingerprint` 变化令 212 节点失配（重花 ~944.9k tok / 217 calls），直接写回 `rag_nodes.summary_text` 踩踏旧粒度缓存；`章节/小节` 重复计数 52 个无子节顶层章；底部硬显旧快照 `605/605`。
- **根治方案**：
  1. **新增独立缓存表 `rag_node_summary_cache`（`electron/backend/rag/schema.cjs` + `electron/backend/rag/summaryCache.cjs`）**：
     - 主键 `(document_key, source_type, unit_fingerprint, model_key)`，存 `summary_text` + 结构化 `summary_json`（完整保留 `keyPoints`、`keyEquationsOrTables`、`pageRange`、`docType`、`granularity`、`source_signature`、`updated_at`）；`rag_nodes.summary_text` 仅作为当前活跃粒度的检索投影列。
     - **完整生命周期与只读兼容守卫**：
       - 在 `indexing.cjs` 全部 3 条清理路径（`deleteDocumentSourceData` L1100、`removeDocumentIndex` L4070、`pruneOrphanRagIndexes` L4348）同步执行 `DELETE FROM rag_node_summary_cache WHERE ...`，并在重索引/刷新结构时清理失配 `source_signature` 的过期缓存；
       - 所有只读查询路径（`overviewWrite.cjs`、`paperBriefs.cjs`、`retrieval.cjs`）封装 `hasSummaryCacheTable(db)` 守卫，保证 pre-v0.11 旧只读库零报错（`.pqbackup` 经 `backupSources.cjs:495` 整库快照自动涵盖）。
  2. **跨粒度廉价压缩归并**：当 `compact` 合并单元的 `includedNodeIds` 被缓存中的更细粒度摘要 100% 覆盖时，标记 `reuseKind = 'rollup_from_cached'`，生成时仅基于已有摘要（~300–500 tok，零重读原始全文）轻量压缩，或单子节零 LLM 直接投影，将 `standard → compact` 成本大幅削减且不破坏 `standard` 缓存。
  3. **清晰指标文案**：卡片改为 `顶层章节 61` · `汇总任务总计 605（596 单元 + 9 章汇总）` · `待生成 / 可复用`；底部卡片区头显式标注 `已保存导览（标准粒度 · 605/605）`。

### 3.2 六组 P1 / P2 缺陷根治与契约守卫（已吸纳 RT-P0-5 & P1-5/P1-6）

| 编号 | 缺陷与源码位置 | 精确根治方案（含契约守卫） |
|---|---|---|
| **P1-1** | `详尽` 模式横幅错文案（`LongDocOverviewPanel.tsx:863, 1192-1210`） | 仅在 `granularity !== 'detailed' && filteredContentCount > 0` 时追加「切换至『详尽』可保留非核心节」；仅排除参考文献/索引噪声时只展示「已自动过滤 N 个参考文献/索引节点」。 |
| **P1-2** | 冷启动空白 + 切侧栏/切文献卸载丢暂停按钮与并发双跑风险（`LongDocOverviewPanel.tsx:217`; `AssistantSidebar.tsx:491-525`; `ActiveAssistantSidebar.tsx`） | ① `AssistantSidebar` 默认传 `loadPersistedOnMount={true}`（`<5ms` 纯 SQLite 只读）；② `info` 面板用 `hidden` 保活**并**新建按 `documentKey` 键控的 `src/stores/useLongDocOverviewStore.ts`，**将 `listenRagOverviewProgress` 订阅与在途任务状态全部提升到 Store 层**（同时扛住侧栏 Tab 切换**与** Paper A → Paper B 切换卸载！）；③ 扩展 `pauseDocumentOverview`（`overview.cjs:712`）与 `rag_pause_document_overview` 支持按 `documentKey` 暂停，并在 `getDocumentOverview` 返回 `activeRequestId`，确保切回或重载后随时可暂停且禁止同文档并发双跑。 |
| **P1-3** | 3 处重复 `强制重新生成`（重复 `data-testid`）无确认直发；`alreadyReady` 按钮文案误导；`刷新章节划分` 为空操作 | 收敛为单一「重新生成…」入口且强制经费用确认（同步更新 `r4ReaderUx.test.ts:1380-1447`）；`alreadyReady` 改中性「已是最新（关闭）」；`刷新章节划分` 经锁外 `pdfStructureExtractor` 真实重提书签/印刷目录/Bbox 并展示前后章数与来源变化。 |
| **P1-4** | `导出为带锚点笔记` 输出 469 KB / 282 处裸 JSON，51 前言锚点且文内引用与文末 61 块重复（`overview.cjs:1744-1997`; `noteAnchorBlocks.cjs:165-184`） | ① 导出前校验并拦截/清洗损坏摘要；② 大书提供导出范围（默认「全文总览 + 正文顶层章」，跳过前置碎节）；③ **章下直接内联输出 `noteAnchorBlock` 替代冗余 `> 📎` 引用块**——`appendNoteAnchorBlocks`（`noteAnchorBlocks.cjs:169-178`）已自带 `anchorId` 去重，自动消除文末 61 块重复且 **100% 保持 `r4OverviewMapReduce.test.ts:1038` 与 `mcpMineruOverviewJobs.test.ts:604` 绿灯**，严守 ADR-0002 不写 Obsidian Vault；④ 已有同文献导览笔记时提示更新或新建。 |
| **P1-5** | `longDocOverride` 刷新回退「自动」（`AssistantSidebar.tsx:509`; `overview.cjs:1696-1718`） | `getDocumentOverview` 补传 `longDocOverride` 与 `structureSource`，挂载自动加载后准确回显。 |
| **P2-1..6** | ① Token 估算低估推理模型 1.7x–4.1x；② 复用节点丢失 `keyPoints`/`keyEquationsOrTables`；③ `overview_json` 膨胀至 768 KB；④ 桌面（`selectedQaPresetId`）与 MCP（`summaryModelPresetId`）模型预设割裂 + 完成数口径不一（605 vs 791）；⑤ `overviewWrite.cjs:225` 列名 `section_path` 拼写错；⑥ 异常退出遗留 `'running'` `agent_runs` + React key | ① 推理模型估算按 `overviewLowReasoning` 状态加权区间展示；② 借 `rag_node_summary_cache.summary_json` 完整保留结构化字段；③ **`overview_json` 瘦身 + 三端统一水合**：`overview_json` 仅存文档导览与章骨架（含 `nodeId`/`title`/`pageRange`/`absorbedTitles`/`unitFingerprint`/子节骨架），`overview.cjs:getDocumentOverview`、`paperBriefs.cjs:getDocumentOverview`、`overview.cjs:exportOverviewToNote` 三端统一从 `rag_node_summary_cache` → `rag_nodes.summary_text` → 旧版内联字段三级水合，100% 保持 `D24`/`D27` 契约与 pre-v0.11 只读兼容；④ 桌面模型解析统一走 `[summaryModelPresetId, selectedQaPresetId, qaModelPresets[0]]`（含缺省回退），MCP 进度口径对齐当前计划；⑤ 修正 `overviewWrite.cjs:225` 为 `section_path_json`；⑥ `electron/backend/rag/runs.cjs` + 启动初始化清理陈旧 `'running'` 记录为 `'paused'`，React `key` 补索引前缀。 |

### 3.3 千页长书渐进式导览 UX 与 `synthesisMode` 状态机契约（已吸纳 RT-P1-5）

为避免局部按章生成或 1-call 全书导览破坏现有 `overview_status` 与 `alreadyReady` 语义，定义显式 **`synthesisMode`** 状态机契约：

| `synthesisMode` | 适用场景与触发方式 | 对 `rag_node_summary_cache` / `rag_nodes` 影响 | 对 `rag_documents.overview_status` 与 `overview_json` 影响 |
|---|---|---|---|
| `'full'`（默认，向后兼容） | 完整生成当前粒度下全部计划节点 + 全文导览 | 写入全部计划节点缓存与投影 | 全部完成后置 `overview_status = 'ready'`，`overview_json.completeness = 'full'`；中断置 `'paused'` |
| `'executive_only'`（Stage 1） | 1 次 LLM 调用（~8–12k tok）基于全书骨架 + 正文分层抽样生成全书导览 | 零写入节点摘要 | 写入 `overview_json`（标注 `completeness = 'executive_only'`），`overview_status = 'paused'`（若此前无全量完成）——**绝不误标为全量 `alreadyReady`**，前端展示「全书导览已就绪 · 章节卡片按需生成」 |
| `'selected_chapters'`（Stage 2） | 用户点击单章「生成本章」或勾选若干章批量生成（`targetChapterIds: string[]`） | 仅写入所选章及其子节缓存与投影 | **保留既有有效 `executiveSummary` 不回退**；若覆盖后当前计划全满则自然晋升 `ready` + `completeness = 'full'`，否则保持既有 `overview_status`（`'ready'` 维持或 `'paused'`）并递增完成计数 |
| `'repair_corrupted'`（外科修复） | 一键修复检测到截断/裸 JSON 的异常节点 | 仅重算异常节点并覆写缓存与投影；若 `executiveSummary` 也损坏则一并重算 | 保留全部健康节点零重跑；修复完成后按实际覆盖率更新状态 |

**渐进式四层界面**：
- **Stage 0（0 Token 即时骨架）**：打开即见校验后的正文章节树，顶部紧凑状态栏（`[文档类型 ▾]` `[结构来源徽标]` `[完成度 & 模型]` `[管理 ▾]`），前置内容与后置参考收纳进可折叠低权重条；
- **Stage 1（1 次调用全书导览）**：低成本生成抗前言劫持的全书总览；
- **Stage 2（按章按需 + 勾选批量）**：每章右侧行内「生成本章 (~3.5k tok)」+ 复选框多选局部生成；
- **Stage 3（站内筛选 + 外科修复）**：关键词搜索、状态筛选（`全部 / 已生成 / 未生成 / 异常`）、`隐藏前置与习题` 开关、异常卡片一键「仅修复损坏项」；以主树增量角标替代冗余的「查看将生成的章节划分」重复列表。

---

## 第四部分：架构红线、分波次实施路线图与验收门禁

### 4.1 不可突破的架构红线与契约约束

1. **`src/shared/longDocOutline.cjs` 零 `require()` 红线**（`tests/r4OutlineTreeDb.test.ts:81-83`）。
2. **`pdfjs-dist` 零静态内联 & 锁外执行红线**（`scripts/bundleMcpConfig.cjs:26-34`、`electron/mcpBundleManifest.cjs:234-239`、`electron/afterPack.cjs:184-191`）：动态加载、禁止出现 `FORBIDDEN_MCP_BUNDLE_MARKERS` 字面量、逐页 `page.cleanup()`、绝不在 `withPaperRagLock`/SQLite 事务/`ragWorker.cjs` 线程内执行 PDF.js I/O。
3. **`electron/backend/ragStore.cjs` 400 行与 3 导出上限**（`tests/backendModuleStructure.test.mjs:89-105`，当前 359/400 行）：缓存逻辑独立于 `electron/backend/rag/summaryCache.cjs`，新增方法严格 5 处同频接线（`ragStore.cjs`、`backend.cjs:createUnavailableRagStore`、`ragWorkerHost.cjs`、`ragWorker.cjs`、`overviewWrite.cjs:createReadOnlyOverviewRagAdapter`）。
4. **ADR-0001 / 0002 / 0003 / 0006 铁律**：禁 `INSERT OR REPLACE`；派生写走 `sourceBarrier.writeDerived`；严守 `library.sqlite → rag.sqlite` 锁序；导出笔记仅经 `noteStore.cjs` 且绝不写 Obsidian Vault；RO 工具对 pre-v0.11 库零迁移零崩表。
5. **MCP 105 工具稳态与 IPC 双向棘轮**：不增删重命名 MCP 工具名（保持 `105 = 52 RO + 53 W`、`Core = 21`）；新增 IPC 参数同步登记 `electron/ipcAllowlist.cjs`、`electron/ipcCommandManifest.cjs` 并重编 `preload.bundle.cjs` 与 `npm run mcp:bundle`。
6. **枚举与上限兼容**：保持 `DOC_TYPES` 5 枚举、`NODE_ROLES` 5 枚举、`MAX_OUTLINE_NODES = 5000`、`OVERVIEW_CONCURRENCY_MAX = 32`。

### 4.2 五波次实施顺序与完整文件边界（已吸纳 RT-P1-7）

**执行拓扑**：**`Wave 1 ∥ Wave 2`（仅 `electron/backend.cjs` 按函数段隔离：Wave 1 仅改 L679–758 MCP IPC 段，Wave 2 仅改命令调用器预提取钩子） → `Wave 3`（严格依赖 Wave 2 的 `indexing.cjs` 与 `aiCommands.cjs`） → `Wave 4` → `Wave 5`**。

| 波次 | 目标专题 | 完整允许修改文件清单 | 核心交付物 | 退出验收标准 |
|---|---|---|---|---|
| **Wave 1** | **专题一：Agent 集成与同步全面加固** | `electron/shared/mcpClientDiagnostics.cjs`, `electron/backend/mcpClientConfig.cjs`, `electron/backend.cjs`（仅 MCP/Skills IPC L679–758）, `scripts/sync-skills.cjs`, `scripts/mcp-doctor.cjs`, `src/app/settings/McpSettingsSection.tsx`, `src/app/settings/mcp/*` | 外置有界备份（桌面 `dataDir` / CLI `~/.paperquay/backups`）、先写后截断硬链接原地写入与原地回滚、共享主仓探测与默认不勾选、`contentInSync`/`inSync` 兼容解耦、Trae CN/T3 Code 发现、描述正则与去 CLI 提示、修复 `assertSafeSyncTargetPath` 祖先校验并接通 `allowedRoots`、Proma 分组折叠 UI | `mcpClientDiagnostics.test.ts`, `mcpDoctorAndSync.test.ts`, `phase1McpSettings.test.ts`, `paperquaySkills.test.ts`, `skillsContract.test.mjs`, `batch2A11yAndContrast.test.ts` 全绿；实机校验硬链接 `nlink` 不变且主仓零 `.bak` |
| **Wave 2** | **专题二：五层混合级联章节切分引擎** | `electron/backend/pdfStructureExtractor.cjs`（新）, `electron/backend/rag/printedTocParser.cjs`（新）, `src/shared/longDocOutline.cjs`, `src/shared/ragChunker.cjs`, `src/features/reader/mineruSegments.ts`, `src/services/rag.ts`, `src/services/localRag.ts`, `src/features/reader/ragStagedRebuild.ts`, `electron/backend/rag/indexPipeline.cjs`, `electron/backend/rag/indexing.cjs`, `electron/backend/rag/structureRecovery.cjs`, `electron/backend/rag/structureBackfill.cjs`, `electron/backend/ragMembership.cjs`, `electron/backend/aiCommands.cjs`（结构刷新段）, `electron/backend.cjs`（仅锁前预提取钩子） | Stage 0 去噪 + Tier 1 垃圾书签门禁/三级融合（守住 `D21`）+ Tier 2 印刷目录偏移校准与质量分仲裁 + Tier 3 保留 `bbox` 视觉聚类/退化熔断/6项语法修复 + Tier 5 确定性重算 `subRole`；锁外预提取 `pdfOutline`/`bbox`/`itemType`；`persistStructureTree` `doc_type` 自愈修复；`structureBackfill` 经 `sourceBarrier` 补齐 `itemType` | `r4OutlineTreeDb.test.ts`, `ragStructureBackfill.test.ts`, `r2PdfStream.test.ts`, `r4McpLongDoc.test.ts` 全绿；12 篇真实基准文档黄金回归全部达标（`方宝瑞`/`Raymer` 零回归、`Stewart` 16/16 章精准还原） |
| **Wave 3** | **专题三（后端）：防损坏、抗前言劫持、独立缓存表与三端一致** | `electron/backend/rag/schema.cjs`, `electron/backend/rag/summaryCache.cjs`（新）, `electron/backend/rag/overview.cjs`, `electron/backend/rag/overviewPlanner.cjs`, `electron/backend/rag/indexing.cjs`（3 条删除清理路径）, `electron/backend/rag/retrieval.cjs`, `electron/backend/rag/runs.cjs`, `electron/backend/prompts/summaryPrompt.cjs`, `electron/backend/prompts/jsonHelpers.cjs`, `electron/backend/openAiTransport.cjs`, `electron/backend/ragStore.cjs`（`<=400`行）, `electron/backend/ragWorker.cjs`, `electron/backend/ragWorkerHost.cjs`, `electron/backend.cjs`（`createUnavailableRagStore` + 启动清理陈旧 running）, `electron/backend/aiCommands.cjs`（导览与暂停段）, `electron/mcp/domains/overviewWrite.cjs`, `electron/mcp/domains/paperBriefs.cjs`, `electron/ipcAllowlist.cjs`, `electron/ipcCommandManifest.cjs` | 推理预算/参数分离 + `openAiTransport.cjs` HTTP 400 `reasoning_effort` 降级 + 截断校验重试 + 删冗余 `chapters[]` + `parseStrictJsonObject` + 拒写脏 `ready`；四槽抗前言预算 + 按 Token 加权 Group-and-Reduce；`rag_node_summary_cache` + `hasSummaryCacheTable` + 3 条删除清理 + 跨粒度压缩归并；`synthesisMode` 4 态状态机 + 按 `documentKey` 暂停；`overview_json` 瘦身与三端水合；内联 `noteAnchorBlock` 去重导出；修复 `section_path_json` 列名与模型/计数口径统一 | `ragOverviewConcurrencyAndDag.test.ts`（更新 `C12`）、`ragOverviewCardPartitioning.test.ts`（`D21/D24/D27` 全绿）、`ragOverviewLegacyOutline.test.ts`、`r4OverviewMapReduce.test.ts`、`mcpMineruOverviewJobs.test.ts`、`ipcMcpRatchet.test.ts`、`backendModuleStructure.test.mjs` 全绿 |
| **Wave 4** | **专题三（前端）：渐进式导览 UI、Store 状态提升与外科修复** | `src/stores/useLongDocOverviewStore.ts`（新）, `src/features/reader/LongDocOverviewPanel.tsx`, `src/features/reader/AssistantSidebar.tsx`, `src/features/reader/ActiveAssistantSidebar.tsx`, `src/features/reader/ReaderWorkspace.tsx`, `src/features/reader/DocumentReaderTab.tsx`, `src/features/reader/readerAssistantSidebarProps.ts`, `src/features/reader/overview/*`, `src/services/desktop.ts` | 冷启动自动加载 + `hidden` 保活 + Store 托管进度监听（扛住切侧栏与切文献双场景）；透传 `paper.itemType` 与 `summaryModelPresetId` + `docTypeTouchedRef`；修正 `详尽` 横幅与指标文案；合并 3 处重复 `强制重新生成` 为单入口带确认；损坏摘要防御渲染 + 一键「仅修复损坏项」；按章/勾选按需生成 + 1-call 全书导览 + 搜索/筛选 + 前置/后置默认折叠 + 可选 Tier 4「AI 校准目录」入口 | `r4ReaderUx.test.ts`（按单入口更新）、`uiDesignTokens.test.ts`、`uiContrast.test.ts`、`windowMinWidth.test.mjs`、`PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` 全绿 |
| **Wave 5** | **打包同步、文档更新与隔离真机端到端验收** | `packaging/mcp/*`（生成物）, `electron/preload.bundle.cjs`（生成物）, `docs/MCP_AGENT_INTEGRATION.md`, `docs/USER_MANUAL.zh-CN.md`, `docs/architecture/sidebar-qa-flow.md` | `npm run preload:bundle`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、全量 `.\scripts\Run-Checks.ps1`、隔离 `--user-data-dir` 桌面实机导入 Stewart Calculus 验证完整闭环 | 全部 CI/本地门禁零报错零警告；`git diff --check` 洁净；清理全部 `.tmp-*` |

### 4.3 既有测试契约迁移矩阵与新增必测用例

#### 必须有意识同步更新的既有测试断言（严禁静默删断言）
1. **`tests/ragOverviewConcurrencyAndDag.test.ts:2679-2757`（`C12`）**：将原 `1600 / 2800` 硬截断断言升级为新推理感知上限与用户预设天花板尊重断言，补入 `finish_reason: 'length'` 重试、HTTP 400 `reasoning_effort` 自动降级与拒写脏 `ready` 断言。
2. **`tests/r4ReaderUx.test.ts:1380-1447`**：收敛 3 个重复 `long-doc-overview-force-regenerate-btn` 后更新为单入口 + 必经确认流断言，其余 `data-testid` 全部保持不变。
3. **`tests/batch2A11yAndContrast.test.ts:65-110`**：新增任何 Lucide 图标至设置页时同步补充 `LUCIDE_ICONS`。
4. **保持 100% 绿灯无回归的重点契约**：`tests/paperquaySkills.test.ts:440-443`（`/22\.13/`）、`tests/mcpClientDiagnostics.test.ts:118-151, 598`（同目录备份兼容与 `descriptionStale`）、`tests/r4OutlineTreeDb.test.ts:81-83`（`longDocOutline.cjs` 零 `require(`）、`tests/ragOverviewCardPartitioning.test.ts`（`D21` 原生书签保护、`D24`/`D27` 三端一致）、`tests/r4OverviewMapReduce.test.ts:1038` & `tests/mcpMineruOverviewJobs.test.ts:604`（内联 `noteAnchorBlock`）、`tests/phase1McpSettings.test.ts:1070-1145`（自定义磁盘 `mcpCustomSkillDirs`）。

#### 新增核心自动化验收用例清单
- **Agent 同步（Wave 1）**：
  - `T1-1`：1 主仓 + 2 硬链接工作区（`nlink === 3`）+ 1 Windows Junction；验证先写后截断后三处 `ino` 一致、`nlink === 3`、写入失败时原地回滚亦保持 `nlink === 3`、主仓零 `.bak`/`.stage`、外置 `backupRootDir` 保留上限 5 份；模拟只读子文件预检失败零写盘、不陷入 `EPERM` 空重试。
  - `T1-2`：`scripts/sync-skills.cjs` 同步后 `paperquay-skill.json` 与 `SKILL.md` 均保持 `nlink === 3`；新增/删除文件时准确上报 `newFilesCreatedInHardlinkedTarget` / `removedFilesInHardlinkedTarget`。
  - `T1-3`：技能零字节变更仅版本 `0.16.1→0.17.0` 时，`contentInSync === true`、`SKILL.md` `mtime`/`ino` 不变、`--check --strict-version` 仍返回非零。
  - `T1-4`：多宿主模拟（Antigravity、Codex、Proma、Trae CN 双路径正斜杠、T3 Code 多 profile）验证发现一致、语义等价不重写、无 `npm run mcp:sync-config` GUI 报错、自定义盘符正常放行而经祖先符号链接逃逸被 `assertSafeSyncTargetPath` 拦截。
- **章节切分（Wave 2）**：
  - `T2-1`：垃圾书签门禁（`hw000..hw999`、`*.tif`、单根包裹、逐页扁平 → `IGNORE`；合规层次 → `FULL`；单层粗章 → `SKELETON`），并验证 `D21` 在省略 `pdfOutline` 时仍返回 `preserved_native_outline`、传入垃圾书签时安全升级至 Tier 2/3。
  - `T2-2`：印刷目录偏移校准（罗马+阿拉伯+插页偏移跳变+Brief/Detailed 双目录）与半残目录不压过更优 Tier 3 的质量分仲裁。
  - `T2-3`：退化 MinerU `{L1:2, L2:200}` + `bbox` 熔断修复、`SOLUTION`/`EXAMPLE` 全路径去噪、`Appendixes`/`A144 INDEX`/`2- Title`、`persistStructureTree` `doc_type` 自愈。
  - `T2-4`：Tier 4 260 标题滑窗 $\Delta_L$ 层级同步与页码回验单测；`pdfStructureExtractor` 在 `withPaperRagLock` 之外执行的调用顺序断言。
- **长文档导览与 UI（Wave 3–4）**：
  - `T3-1`：`finish_reason: 'length'` 截断重试 + `openAiTransport` HTTP 400 `reasoning_effort` 自动降级 + 永不将裸 `{...`/`[0,2]` 写入 `'ready'`；前端损坏清洗与「仅修复损坏项」闭环。
  - `T3-2`：50 节前置广告 + 10 章正文验证前置预算 `<= 12%` 与按页/Token 加权 Group-and-Reduce 全书覆盖。
  - `T3-3`：`rag_node_summary_cache` 跨粒度压缩归并、pre-v0.11 缺表只读降级、3 条删除清理路径无残留、`overview_json` 瘦身三端水合 parity（`D24`/`D27`）、`synthesisMode` 4 态不互相污染。
  - `T3-4`：UI 测试验证冷启动自动加载、切侧栏**与**切文献均保活进度与按 `documentKey` 暂停、`docTypeTouchedRef` 止覆写、`详尽` 横幅、`longDocOverride` 回显、内联 `noteAnchorBlock` 无重复导出。
