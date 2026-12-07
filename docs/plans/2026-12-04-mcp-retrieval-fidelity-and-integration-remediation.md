# PaperQuay MCP 检索准确度、文本质量与零摩擦接入修复计划

- 日期：2026-12-04（2026-12-04 按 `v0.5.2` 修订；**2026-12-07 按 `v0.5.5` / `4caddff` 基线对齐并实施完成**）
- 状态：**代码已实施（Batch 1–3 与 F11 全部落地并 FF 合并本地 `main`，未推送；`lint` / `build` / `mcp:bundle` / `test` / `mcp:doctor` 全绿；待执行 `npm run skills:sync`、Windows 打包实机验收与发版确认）**
- 变更记录：[2026-12-07 MCP 检索准确度、文本规范化与零摩擦接入修复落地](../changes/2026-12-07-mcp-retrieval-fidelity-and-integration-remediation.md)
- 代码基线：`main` `4caddff`（`v0.5.5` + 识别清洗优化 Batch 1–4；原复盘基于 `a34f932` / `v0.5.1` 及 `0ea9162` / `v0.5.2`）
- 关联文档（新增）：
  - [2026-12-07 识别结果规则清洗与正则化优化落地](../changes/2026-12-07-recognition-cleaning-and-normalization-optimization.md)（`4caddff`，已落地 `src/shared/typographyNormalize.cjs`、`summarySource.ts` `hasEOL` 几何拼接与 `rag_chunks_fts` 对称归一）
- 问题来源：外部 Agent 对 PaperQuay `v0.5.1` MCP 的实战复盘 + `v0.5.2`（`0ea9162`）逐文件源码与命令实测核验
- 关联文档：
  - [2026-12-04 设置窗口分组排版与表单层次重构（v0.5.2）](../changes/2026-12-04-settings-ui-hierarchy-refactor.md)
  - [PaperQuay UI 设计系统（v0.5.2）](../ui-design-system.md)
  - [2026-12-02 知识库检索、知识图谱、侧边会话与内置 Prompt 综合优化计划](2026-12-02-rag-graph-sidechat-prompts-optimization.md)
  - [2026-12-02 MinerU 解析归一化与学术排版优化计划](2026-12-02-mineru-parse-normalization-and-typography-optimization.md)
  - [2026-12-03 文档、Skills 与 MCP 优化记录](../changes/2026-12-03-docs-skills-mcp-optimization.md)
  - [PaperQuay 知识库 MCP 接入指南](../MCP_AGENT_INTEGRATION.md)
  - [MCP、Skills 与外部 Agent 调用流程](../architecture/mcp-agent-flow.md)

---

## 0. 结论与源码核验台账（先看这一页）

对照 `v0.5.2`（`0ea9162`）源码逐项核查外部 Agent 报告的 8 项问题及接入/使用痛点后，结论分为三类：**已源码实锤的真实 Bug/缺口**、**外部现象推论有偏但挖出深层隐患的项目**、以及**`v0.5.2` 推进后新暴露的文档/产物漂移与实测兼容性约束**。

### 0.1 问题分诊与验证边界台账

| 编号 | 外部反馈现象 | 核验状态 | 源码根因与补充发现 | 仍需实机/真实库确认的边界 |
| :--- | :--- | :--- | :--- | :--- |
| **F1** | `get_paper_brief` 报告某篇有 6 篇笔记，但该篇实际为 0 | **源码实锤（P0）** | `electron/mcp/knowledgeMcpService.cjs:1869` 无参调用 `this.getNotesStats().notes`；`getNotesStats()`（`L1135-L1153`）执行的是全库 `WHERE deleted_at IS NULL` 统计，并非单篇统计。 | 无需额外复现，单测夹具仅在 `p1` 建笔记掩盖了该 Bug（`tests/mcpResearchTools.test.ts:128-131`）。 |
| **F2** | `notes` 表 13 条而 `notes_fts` 仅 6 条；按 `paperId` 过滤漏返；无告警 | **现象疑为软删除误判，但源码实锤 3 项真缺陷（P0）** | ① 实跑 `npm run mcp:doctor` 显示本机活跃未删除笔记为 `notes 6`，与 `notes_fts` 同为 6 条，高度说明其余 7 条是软删除行（`noteStore.cjs:1239-1242`）；② **真 Bug 1**：`knowledgeMcpService.cjs:2443-2467`（`searchNotes`）在关键词模式下算完新版 `keywordNotes` 后**丢弃其结果，返回了旧版 `searchNotesKeyword`**；③ **真 Bug 2**：MCP 只读打开库（`L759-L761`），不触发 `rebuildNotesFtsIfStale`（`noteStore.cjs:212-229`），且 FTS 命中 ≥1 条时 LIKE 兜底不触发、无 `warning`；④ **真 Bug 3**：`noteSearch.cjs:69-73` 与 `knowledgeMcpService.cjs:1615-1626, 2535-2538` 只查 `paper_id`/`linked_paper_id`，**漏了 `note_paper_links` 多对多关联表**（且 `noteSearch.cjs:105-114` 用正则给顶层列补 `n.` 前缀，直接拼接子查询会误改子查询内 `paper_id`，须改为显式表别名）。 | 仍未读取用户私有笔记正文；实施 Batch 3 扩展版 `npm run mcp:doctor` 后对本机库做只读行数对比，确认 `notes_fts` 与有效行完全一致。 |
| **F3** | `read_paper_content` 同页返回 `pdf-text` + `mineru-markdown` 两份重复内容，无 source 过滤 | **源码实锤（P0）** | `knowledgeMcpService.cjs:2318-2378` 仅过滤 `source_type != 'note'` 且 `status = 'ready'`，未做同页主源去重（而 `search_knowledge_base` `L2269` 和 `rag/indexing.cjs:202-215` 均已实现 `mineru-markdown` 优先），也没有 `sourceType` 参数。 | 无额外未知项。 |
| **F4** | `read_paper_content` 的 `limit` 按块数、配 `pageIndex` 别扭；部分页仅返 1 个标题块或 MinerU 为空；页码 0/1-based 混用 | **源码实锤（P1）** | ① `readPaperContent` 仅支持单页 `pageIndex` + 块数 `limit`，无页范围/续读游标；② `buildMineruRagChunks`（`src/features/reader/readerRag.ts:670-724`）标题独立成块、跨页合并块挂在 `anchor.pageIndex` 上；③ **跨工具页码割裂**：`get_paper_outline` 只返 `pageIndex`（`L579-L585, L1203-L1210`），`list_annotations` 只收/返 `pageNumber`（`L1783-L1816`），`read_paper_content` 只收 `pageIndex`，`read_paper_figure`（`L3371-L3419`）只收/返 `pageIndex`。 | 无额外未知项。 |
| **F5** | 分块重叠断头（`"…s thesis considers"`）；连字丢失（`takeof`/`difer`/`eficiency`）与断行连字符（`eV-TOL`） | **源码实锤 2 处同类断词 Bug + 1 项清洗缺口（P0/P1）** | ① **两处断头实锤**：`src/features/reader/readerRag.ts:279-300`（`findNextChunkStart`）与 `electron/backend/noteSearch.cjs:352-355`（`splitLongSection`）均用 `text.slice(start).search(/\S/)`，起点落在单词中间时直接在词中腰斩；② `src/services/summarySource.ts:20-22, 67-71`（`normalizePdfPageText` / `extractPdfTextByPdfJs`，同时服务摘要与 `pdf-text` RAG）直接 `.join(' ')` 抹掉 `hasEOL` 换行并仅做 `\s+` 折叠，未做 Unicode 连字（`ﬁ/ﬂ/ﬀ`）展开与跨行连字符粘合。 | 需在真实 PDF 上确认 `takeof`/`eficiency` 属于 Unicode 连字码位/PDF CMap 问题，还是上游 MinerU OCR 已直接丢字为 ASCII；若为后者，客户端不做词典猜词改写（见 2.3 边界说明）。 |
| **F6** | `bundle-manifest.json` 写 `entry: "bin/paperquay-mcp.cjs"`，安装包无 `bin/`，`entrySha256` 无法在安装目录校验 | **字段命名误导 + 构建校验盲区 + `v0.5.2` 产物滞后实锤（P1）** | ① `electron/mcpBundleManifest.cjs:18-54` 的 `entry` 原意是构建源入口（供 `afterPack.cjs:125-133` 校验），随包发布后易与 `server.cjs` 混淆；② `entrySha256` 仅哈希 142 行薄壳 `bin/paperquay-mcp.cjs`，改 `knowledgeMcpService.cjs`/`mcpTools.cjs` 不会触发 stale 拦截；③ **`v0.5.2` 新暴露漂移**：`0ea9162` 仅升 `package.json` 至 `0.5.2` 未重跑 `npm run mcp:bundle`，当前 `packaging/mcp/bundle-manifest.json` 仍为 `0.5.1`（`auditMcpBundle()` 已报错），而 `npm run mcp:doctor` 未检查该漂移。 | 需在 `npm run mcp:bundle` 与 `electron-builder` 打包后校验安装包内 `resources/paperquay-mcp/bundle-manifest.json`。 |
| **F7** | `docs/MCP_AGENT_INTEGRATION.md` 写旧版 v0.4.36 / 28 工具 | **旧缺陷已修，但 `v0.5.2` 再次出现版本号漂移（P2）** | `docs/MCP_AGENT_INTEGRATION.md:18` 工具数已为 35 且由 `mcp-doctor.cjs:232-247` 校验，但 `docs/MCP_AGENT_INTEGRATION.md:3` 与 `docs/architecture/mcp-agent-flow.md:3` 在 `0ea9162` 升 `v0.5.2` 后仍停留在 `v0.5.1`；本机实跑 `mcp:doctor` 对该版本头及外部客户端仍指向 `installed bundle v0.5.1` 均未告警（仅对 `skills/` 报了 `version 5` WARN）。 | 随 Batch 3 补齐 `mcp:doctor` 版本一致性校验，并在发版前同步更新全部关联文档。 |
| **F8** | 未文档化参数 `outlineLimit` 传 200 拿到全部 52 节 | **外部误判，但暴露契约宽松（P1）** | 全库及 git 历史均无 `outlineLimit`。`getPaperBrief`（`L1875, L1899`）硬编码 `maxDepth: 2` 且 `slice(0, 30)`；对方大概率改调了不截断的 `get_paper_outline` 并附带 `outlineLimit`，而 `mcpTools.cjs:1158-1165` 静默忽略未声明参数，制造了“参数生效”幻觉。 | 无额外未知项。 |
| **F9** | 接入摩擦：`ELECTRON_RUN_AS_NODE=1` 被禁用 `env` 的客户端拦截；裸 `node` 随 fnm 失效；Skill 在而 MCP 未配时 Agent 绕道手写 JSON-RPC 客户端 | **源码实锤生态痛点 + Node 24 Windows `.cmd` 实测约束（P2）** | ① `electron/backend/mcpClientConfig.cjs:187-190` 安装态强依赖 `env: { ELECTRON_RUN_AS_NODE: '1' }`，开发态输出裸 `'node'`；`scripts/sync-mcp-config.cjs` 仅更新已有条目的 `description`；`skills/` 未约定无 MCP 工具时的正确止步行为；② **新增实测约束**：在 Windows Node `24.19.0` 下直接 `spawn('*.cmd', args, { shell: false })` 会因 CVE-2024-27980 报 `EINVAL`，因此 Windows 免 `env` 片段必须走原生 PE 入口 `cmd.exe /d /c <paperquay-mcp.cmd>`（或系统 Node >= 22.13 绝对路径直连 `server.cjs`），不可直接把 `.cmd` 写成 `command`；③ `0ea9162` 已重构 `McpSettingsSection.tsx` 与 `settingsPrimitives.tsx`，新增模式切换须复用 `v0.5.2` 原语并通过全部 UI 守卫。 | Windows 免 `env` 入口必须在真实打包环境 + Proma/Codex/Antigravity 下验证无 `EINVAL`、无黑框闪烁、无孤儿进程、不触发写护栏误报。 |
| **F10** | `aiSummary` 抹平论文自身数据矛盾（正文 `52-seat` vs 表 6.5 `56 Pax + 1 Pilot` 统一写成 `56 座`） | **源码实锤 Prompt 与规范缺口（P1/P2）** | `electron/backend/prompts/summaryPrompt.cjs:235-257` 未约束保留原文内部数值/口径矛盾；`get_paper_brief` 默认无条件返回完整 `aiSummary`（可超 5,000 字符）而把大纲砍至 30 节；`skills/` 未显式警示 `aiSummary` 仅作导航地图、不可作数值证据。 | 需对含矛盾数据的真实论文做摘要生成抽检确认 Prompt 生效。 |
| **F11** | *(2026-12-07 补入)* MCP `collectMineruOutline` 应用 `parse-edits` 时未校验原始块指纹 | **源码实锤（P2，Batch 2 并入）** | `4caddff` 在 `knowledgeMcpService.cjs:546-601` 接入了 `parse-edits` 覆盖与删除，但后端未复用 `src/services/parseEdits.ts:53-82` 的 `fnv1a64Hex` 指纹校验；若用户重新解析 PDF 导致块位偏移，旧编辑仍可能按 `blockId` 覆盖新标题。 | 需兼容 `blockHeadingText` 与渲染端 `extractTextFromMineruBlock` 对标题（含 `equation_inline`）的文本差异，避免误拒合法手改。 |

#### 2026-12-07 基线对齐补记（`v0.5.2` → `v0.5.5` / `4caddff`）
- **行号偏移核实**：`knowledgeMcpService.cjs` 关键函数现位于 `collectMineruOutline:546`、`detectDesktopAppRunning:667`、`getNotesDb:774`、`getLibraryOverview:1025`、`getNotesStats:1150`、`getPaperOutline:1174`、`getPaperGraphNeighbors:1337`、`listAnnotations:1775`、`getPaperBrief:1847`（调用 `getNotesStats` 在 `1885`）、`readPaperContent:2334`、`searchNotes:2452`（`legacy` 在 `2459`）、`searchNotesKeyword:2511`、`readPaperFigure:3387`；`noteSearch.cjs` 位于 `noteConditions:61`、`keywordNotes:100`、`splitLongSection:318`；`readerRag.ts` 位于 `normalizeChunkText:132`、`findNextChunkStart:273`、`buildMineruRagChunks:587`。
- **F5 复用已有模块（不重复造轮子）**：`4caddff` 已新增零 `require` 的 `src/shared/typographyNormalize.cjs`（含 `.cjs.d.ts` 与 `tsconfig.checkjs.json` 登记）并在 `src/services/summarySource.ts:32-61` 落地 `joinPdfTextItems`（按 `hasEOL` 输出 `\n`）。Batch 2.3 改为**直接复用并扩展 `src/shared/typographyNormalize.cjs`**（补齐 `\begin{...}...\end{...}` 数学环境保护与 `eV-\nTOL` 等受控大小写缩写断行粘合），不再新建 `src/shared/academicTextNormalize.cjs`。
- **D3 单次递增合并**：Batch 2 将 `MINERU_RAG_EXTRACTOR_VERSION` 从 `mineru-chunks-v5` 一次性递增为 `mineru-chunks-v6`，合并覆盖 `4caddff`（`page_aside_text` 过滤 / 图脚注 / 排版清洗）与本计划（F5 重叠断词 / PDF.js 文本规范化）。当前单测硬编码断言仅在 `tests/ragRetrievalQuality.test.mjs:243`（`tests/readerRagContext.test.ts` 无此硬编码）；`SUMMARY_PROMPT_VERSION` 断言在 `tests/batch3PromptsAndSidechat.test.ts:118`。
- **`mcp:doctor` 现状（2026-12-07 实测）**：本机 Antigravity / Claude Code / Codex 客户端已指向 `installed bundle v0.5.5/35 tools`；仓库本地未跟踪 `packaging/mcp/bundle-manifest.json` 仍滞留在 `v0.5.1`（`schemaVersion: 1`）；4 份文档头（`MCP_AGENT_INTEGRATION.md`、`mcp-agent-flow.md`、`USER_MANUAL.zh-CN.md`、`sidebar-qa-flow.md`）仍停留在 `v0.5.1`；`skills/` 相对外部镜像存在 `version 5` 漂移。

### 0.2 分批次实施路线

不新增外部重量级依赖，不改 SQLite 既有表结构（保持向后兼容与 `.pqbackup` 兼容），拆为 **3 个高内聚批次**，每批独立分支推进，合入前均跑通 `npm run build && npm test && npm run mcp:doctor`（涉及前端 UI 改动时同步跑 `npm run lint`）：

| 批次 | 主题 | 建议分支 | 预估工作量 | 核心交付 |
| :--- | :--- | :--- | :--- | :--- |
| **Batch 1（P0）** | 数据正确性与检索止血 | `fix/mcp-notes-brief-read-chunking` | 1.5–2 人日 | 修复 `get_paper_brief` 笔记计数、清理 `search_notes` 双路径与 `note_paper_links` 缺口（同步消除 `noteSearch.cjs` 表别名正则陷阱）、增加只读 `notes_fts` 滞后检测、`read_paper_content` 默认单源优先去重、修复 `readerRag.ts` 与 `noteSearch.cjs` 两处词中腰斩 |
| **Batch 2（P1）** | MCP 契约统一、文本规范化与构建校验闭环 | `feat/mcp-contract-text-norm-and-manifest` | 2–3 人日 | 跨工具页码 `pageNumber`+`pageIndex` 统一、`read_paper_content` 页范围/续读、`get_paper_brief` 可配大纲与未知参数告警、学术文本连字/断行规范化（含 `.cjs.d.ts` 与 `hasEOL` 保留）、`summaryPrompt` 保真矛盾数值、`bundle-manifest` 语义与全依赖图哈希闭环 |
| **Batch 3（P2）** | 零摩擦接入、Skills 加固与长文档端到端回归 | `feat/mcp-zero-env-launcher-and-skills` | 1.5–2 人日 | 安装版免 `env` 启动器（Windows 经 `cmd.exe /d /c` 防 `EINVAL` + 可选系统 Node 直连提示）、`McpSettingsSection.tsx` 按 `v0.5.2` 设置原语改造、开发态 Node 绝对路径、`mcp:doctor` 全量漂移与 FTS 检查、`skills/` 与全部文档同步、百页长文档端到端回归套件 |

### 0.3 已确认决定（D1–D5，2026-12-04 确认全部采用推荐方案）

| 编号 | 决定项 | 已确认方案 | 未采用备选 |
| :--- | :--- | :--- | :--- |
| **D1** | 单篇论文关联笔记的统一口径（`get_paper_brief`、`search_notes({ paperId })`、`get_paper_graph_neighbors`） | **三路并集去重**：`paper_id = ? OR linked_paper_id = ? OR id IN (SELECT npl.note_id FROM note_paper_links npl WHERE npl.paper_id = ?)`，在 `get_paper_brief.notes` 同时给去重 `total`、`byType` 与 `directCount`/`linkedCount` | 仅统计 `paper_id = ? OR linked_paper_id = ?`（忽略 `note_paper_links` 多论文引用） |
| **D2** | MCP 工具遇到未声明参数（如误传的 `outlineLimit`）时的边界行为 | **非破坏性软告警**：保持 `update_paper` 严格拒绝未知字段；其他工具在 `handleToolCall` 检出未声明参数后照常执行，但在响应顶层附加 `ignoredParameters` 与 `warning`（既不打断已有客户端，又立刻打破 Agent 幻觉） | 全部 35 个工具一刀切报错拒绝未知参数（破坏性变更，可能影响老 Prompt） |
| **D3** | 修复 `findNextChunkStart` 断词与学术文本规范化后，是否递增 `MINERU_RAG_EXTRACTOR_VERSION` | **递增为 `mineru-chunks-v6`**（`src/shared/ragIndexVersions.cjs`）：旧索引在文库页标记「待更新」，走现有暂存重建按需升级，不影响正常阅读与检索 | 暂不递增，仅对新解析或用户手动强制重建的论文生效 |
| **D4** | `bundle-manifest.json` 的 schema 升级方式 | **升至 `schemaVersion: 2`**：明确拆分为 `sourceEntry`、`runtimeEntry: "server.cjs"`、`workerFile: "ragWorker.cjs"`、`sourceGraphSha256`、`sourceFiles`、`inputFileCount`，同步更新 `afterPack.cjs`、`mcp-doctor.cjs` 与 `tests/mcpBundleManifest.test.ts` | 停留在 `schemaVersion: 1`，仅追加 `runtimeEntry` 与 `sourceGraphSha256` 字段并保留旧 `entry` 名（字段歧义仍在） |
| **D5** | 免 `env` 启动包装器（`paperquay-mcp.cmd` / `.sh`）在设置页片段中的默认展示策略 | **保留标准模式 + 新增“免 env 兼容模式”切换（复用 `v0.5.2` `SettingsOptionGroup` 原语）**：Windows 免 `env` 片段输出 `cmd.exe /d /c <paperquay-mcp.cmd>` 规避 Node 22/24 `spawn EINVAL`，macOS/Linux 普通安装包输出 `paperquay-mcp.sh`；AppImage 仍固定使用 `APPIMAGE` + `ELECTRON_RUN_AS_NODE=1`（防止相对路径指向临时挂载点） | 所有普通安装包一律改为默认输出包装器路径，完全隐藏 `ELECTRON_RUN_AS_NODE` |

---

## 1. Batch 1（P0）：数据正确性与检索止血

**目标**：在不破坏现有 35 个工具名称与既有调用契约的前提下，彻底修复会导致“笔记数说谎、笔记漏检、正文翻倍重复、分块开头腰斩单词”的 4 类高危缺陷。

### 1.1 修复 `get_paper_brief` 单篇笔记计数与三路关联口径统一
- **现状与根因**：
  - `electron/mcp/knowledgeMcpService.cjs:1869` 直接执行 `const notesStats = this.getNotesStats().notes;`。
  - `getNotesStats()`（`L1135-L1153`）只接受 0 个参数，查询的是全库 `SELECT type, COUNT(*) AS n FROM notes WHERE deleted_at IS NULL GROUP BY type`，与 `get_library_overview`（`L1103`）共享了同一个全库统计函数。
  - `get_paper_graph_neighbors`（`L1615-L1626`）、`searchNotesKeyword`（`L2535-L2538`）和 `electron/backend/noteSearch.cjs:69-73` 仅按 `paper_id` 与 `linked_paper_id` 过滤，忽略了 `noteStore.cjs:91-96, 894-904` 维护的 `note_paper_links` 关联表。
  - **额外发现的 SQL 陷阱**：`electron/backend/noteSearch.cjs:105-114` 在 FTS `JOIN notes n` 查询前用正则给 `conditions` 补 `n.` 前缀，仅豁免了 `FROM note_tags` 与 `SELECT value`。若直接拼入 `SELECT note_id FROM note_paper_links WHERE paper_id = ?`，该正则会把子查询内的 `paper_id` 误改写成 `n.paper_id`，静默破坏多对多关联查询。
- **改动方案**：
  1. 在 `electron/backend/noteSearch.cjs` 抽离并导出统一辅助函数 `buildPaperNotesPredicate(db, paperId, { tableAlias = '', paperIdOnly = false })`，同时让 `noteConditions(db, request, { tableAlias = '' })` 原生支持显式表别名，**移除 `L105-L114` 的脆弱正则重写**：
     - 自动检测 `notes` 表是否含 `linked_paper_id` 列以及是否存在 `note_paper_links` 表（兼容最简测试夹具与老库）；
     - 显式构造带前缀的列名（`const col = (name) => (tableAlias ? `${tableAlias}.${name}` : name)`）；
     - `paperIdOnly: true` 时仅查 `${col('paper_id')} = ?`；
     - 默认按决策 **D1** 生成三路去重条件：`(${col('paper_id')} = ? OR ${col('linked_paper_id')} = ? OR ${col('id')} IN (SELECT npl.note_id FROM note_paper_links npl WHERE npl.paper_id = ?))`。
  2. 扩展 `knowledgeMcpService.cjs` 的 `getNotesStats({ paperId = '' } = {})`：
     - 不传 `paperId` 时保持全库统计（供 `get_library_overview` 使用）；
     - 传入 `paperId` 时使用 `buildPaperNotesPredicate` 仅统计该篇论文的未删除笔记，返回 `{ available: true, scope: 'paper', paperId, total, byType, directCount, linkedCount }`（无关联笔记时返回 `total: 0, byType: {}`）。
  3. `getPaperBrief`（`L1869`）改为 `const notesStats = this.getNotesStats({ paperId: id }).notes;`。
  4. `getPaperGraphNeighbors`（`L1615-L1626`）与 `noteSearch.cjs:69-73` 的 `noteConditions` 同步复用 `buildPaperNotesPredicate`，确保三处工具对同一篇论文的关联笔记完全一致。

### 1.2 修复 `search_notes` 双路径丢弃新结果与只读态 FTS 健康告警
- **现状与根因**：
  - `knowledgeMcpService.cjs:2436-2467` 中，`searchNotes` 先调用旧实现 `const legacy = this.searchNotesKeyword(...)`，又打开 `notesDb` 调用新版 `keywordNotes(db, ...)`，当 `!query || !embedding`（关键词模式）时竟然丢弃 `keyword.rows` 而返回 `legacy.notes`，并错误地将 `keyword.channel` 贴到旧结果上。这不仅让改造好的 BM25 排序、中英混合切词、短词 LIKE 补全在 MCP 关键词模式下全部失效，还白跑了一次重复 SQL 查询。
  - `noteStore.cjs:212-229` 的 `rebuildNotesFtsIfStale(db)` 只在可写 `createNoteStore()` 启动时执行；MCP 读工具使用只读连接 `getNotesDb()`（`knowledgeMcpService.cjs:759-761`）。如果数据库来自旧备份或未启动过新版桌面端导致 `notes_fts` 缺失部分有效笔记行，且本次 FTS 查询命中了 ≥1 条已索引笔记，则 `noteSearch.cjs:192` 的 `ftsRows.length === 0` LIKE 兜底不会触发，未索引笔记被静默漏检且无任何 `warning`。
- **改动方案**：
  1. **消除 `searchNotesKeyword` 双套实现**：在 `knowledgeMcpService.cjs` 中移除关键词检索分支对 `legacy = this.searchNotesKeyword(...)` 的依赖，统一以 `electron/backend/noteSearch.cjs` 的 `keywordNotes(db, ...)` 作为唯一词法检索源，统一将数据库行映射为 MCP 输出 DTO（复用公共 mapper，字段与既有返回完全一致，保持同步返回特性不破坏现有调用方）。
  2. **增加轻量只读 FTS 健康探测（口径对齐 `noteStore.cjs:212-227`）**：在 `electron/backend/noteSearch.cjs` 新增 `checkNotesFtsHealth(db)`（严格只读）：
     - 若存在 `notes_fts` 表，统计 `liveCount = COUNT(*) FROM notes WHERE deleted_at IS NULL` 与 `ftsCount = COUNT(*) FROM notes_fts`；
     - 当 `ftsCount === liveCount` 时，进一步执行轻量反连检查 `SELECT COUNT(*) FROM notes n LEFT JOIN notes_fts f ON f.note_id = n.id WHERE n.deleted_at IS NULL AND f.note_id IS NULL` 获取 `missingCount`（防止已删残留行与漏建行数量互相抵消）；
     - 若 `ftsCount !== liveCount || missingCount > 0`，标记 `stale: true`：
       - 即使 `ftsRows.length > 0`，也**强制补跑有界 LIKE 通道并去重合并**，避免未进索引的笔记被静默漏检；
       - 在结果中附带可读 `warning`（如 `"notes_fts 索引与有效笔记数不一致（索引 X / 有效 Y），已启用 LIKE 补全；建议打开 PaperQuay 桌面端自动重建笔记全文索引。"`）。
  3. 将 `searchNotes` 返回的 `warning` 支持多条告警拼接（例如“Embedding 未配置降级”与“FTS 索引滞后”同时存在时不互相覆盖）。
  4. `get_library_overview` 的 `notes` 统计块中同步可选暴露 `ftsIndexed` / `ftsStale`（仅当 `notes_fts` 存在且滞后时标 `ftsStale: true`），提升可观测性。

### 1.3 修复 `read_paper_content` 双源重复与补充 `sourceType` 过滤
- **现状与根因**：
  - `knowledgeMcpService.cjs:2318-2378` 查询 `rag_chunks` 时只限定 `c.document_key = ?` 和 `c.source_type != 'note'`，按 `ORDER BY chunk_index LIMIT ?` 输出。
  - 当论文同时存在 `mineru-markdown` 与 `pdf-text` 两条 `ready` 索引（`hybrid` 模式常见）时，两套来源各自的 `chunk_index` 均从 `0` 起步，导致 `chunk_index = 0` 的 MinerU 块与 `chunk_index = 0` 的 pdf-text 块交替混排返回，正文翻倍重复且浪费 50% Token。
- **改动方案**：
  1. 在 `mcpTools.cjs` 为 `read_paper_content` 新增可选参数 `sourceType`：
     - `enum: ['auto', 'mineru-markdown', 'pdf-text', 'all']`，`default: 'auto'`。
     - 描述明确说明：`auto` 默认按页优先返回 `mineru-markdown`，若某页无 `mineru-markdown` 块（如纯图页/MinerU 漏页）则自动回退到该页的 `pdf-text`；传具体源名则只读该源；传 `all` 保留原始双源全部块。
  2. 在 `knowledgeMcpService.cjs` 的 `readPaperContent` 实现 `sourceType` 路由：
     - 先查该文档在 `rag_indexes` 中可用的 `ready` 来源集合 `availableSources`（无 `status` 列的旧夹具直接按 `rag_chunks` 已有 `source_type` 探测）；
     - 指定 `mineru-markdown` 或 `pdf-text` 时，直接在 SQL 加 `AND c.source_type = ?`；
     - `sourceType === 'auto'` 时：
       - 若只有单一可用源，直接按该源查询（零额外开销）；
       - 若同时存在 `mineru-markdown` 与 `pdf-text`：
         - **指定单页时**：先查该页的 `mineru-markdown`，有块则返回；为空时自动回退查该页的 `pdf-text`，并在响应中标明 `effectiveSource: 'pdf-text'` 与 `fallbackUsed: true`；
         - **未指定单页（整篇/页范围顺序读取）时**：以 `mineru-markdown` 为主序列，对“仅 `pdf-text` 有内容、而 `mineru-markdown` 缺失该 `page_index`”的页面按页序补入 `pdf-text` 块，并在响应返回 `availableSources`、`effectiveSource`（`'mineru-markdown' | 'pdf-text' | 'mixed'`）与 `fallbackPages`（回退的 1-based 页码列表）。
     - `sourceType === 'all'` 时按 `ORDER BY source_type, chunk_index`（避免双源 `chunk_index` 交错穿插）。

### 1.4 修复 `readerRag.ts` 与 `noteSearch.cjs` 两处分块重叠词中截断 Bug
- **现状与根因**：
  - `src/features/reader/readerRag.ts:279-300`（`findNextChunkStart`）与 `electron/backend/noteSearch.cjs:352-355`（`splitLongSection`）**已源码实锤存在完全相同的重叠起点计算缺陷**：
    ```ts
    let overlapStart = Math.max(previousStart + 1, previousEnd - overlapChars);
    ...
    const nextWhitespace = text.slice(overlapStart).search(/\S/);
    return nextWhitespace < 0 ? previousEnd : overlapStart + nextWhitespace;
    ```
  - 当 `overlapStart` 落在英文单词或数字中间（如 `"This thesis"` 的 `'s'` 处），`text[overlapStart]` 本身匹配 `\S`，`search(/\S/)` 返回 `0`，于是直接从 `'s'` 开始切片，产生 `"s thesis considers the Chicago..."` 的断头残词。
- **改动方案**：
  1. 重写 `findNextChunkStart`（`src/features/reader/readerRag.ts`）的边界对齐逻辑：
     - 优先在 `[overlapStart, previousEnd)` 内向后查找最近的**句边界**（`/[.!?。！？；\n]\s*/` 之后，且距 `previousEnd` 至少保留 `>= 24` 字符的重叠上下文）；
     - 若无合适句边界，再检查 `overlapStart` 是否处于单词内部（`overlapStart > previousStart && /[A-Za-z0-9_]/.test(text[overlapStart - 1]) && /[A-Za-z0-9_]/.test(text[overlapStart])`）：若是，先向后跳到下一个空白/标点分隔符后的首个非空白字符（`/\s+\S/`），确保绝不切在 ASCII 词/数字/缩写的中间；
     - 若整个重叠窗内无词边界（如超长无空格串/公式），仍遵守 `protectedSpans` 保护并兜底返回 `previousEnd` 避免死循环。
  2. 同步修复 `electron/backend/noteSearch.cjs:352-355`（`splitLongSection`）的重叠起点对齐逻辑，与 `readerRag.ts` 保持一致（可直接抽离轻量共享边界对齐辅助函数，避免两处再次漂移）。

### 1.5 Batch 1 验收清单
- 新增/补充单测：
  - `tests/mcpResearchTools.test.ts`：在 `p2`、`global-notes`、软删除记录以及 `note_paper_links` 上增加笔记夹具；验证 `get_paper_brief({ paperId: 'p1' })` 只计 `p1` 关联笔记、`get_paper_brief({ paperId: 'p2' })` 在无笔记时返回 `total: 0`。
  - `tests/knowledgeMcp.test.ts` & `tests/noteStoreSearchFts.test.ts`：
    - 验证 `search_notes({ mode: 'keyword' })` 走 `keywordNotes` 的 BM25 排序与短词补全（不再走废弃旧路径）；
    - 验证 `note_paper_links` 关联的笔记在**带 `query` 的 FTS `JOIN notes n` 路径**与**无 `query` 过滤路径**下均可被 `search_notes({ paperId })` 命中，且 `get_paper_graph_neighbors` 返回一致；
    - 故意删除 `notes_fts` 中 2 条匹配笔记里的 1 条（以及额外覆盖“1 条残留脏行 + 1 条漏行导致总行数相等”的边界），验证只读 MCP `search_notes` 仍能通过 LIKE 补全返回全部 2 条，并带回 `warning`。
  - `tests/knowledgeMcp.test.ts`：`read_paper_content` 双源并发 ready 夹具验证 `sourceType: 'auto'` 不重复、单页 MinerU 为空自动回退 `pdf-text` 并标记 `fallbackUsed: true`、`sourceType: 'pdf-text'` / `'all'` 符合预期。
  - `tests/readerRagContext.test.ts`（或新增聚焦分块单测）与 `tests/noteStoreSearchFts.test.ts`：构造多段长英文与中英混排文本触发 overlap，断言 `readerRag` 与 `splitLongSection` 生成的任意非首 chunk 开头绝不是残缺英文词尾（如 `"s thesis"`）。
- 命令门槛：`npm run build && npm test` 全绿。

---

## 2. Batch 2（P1）：MCP 契约统一、学术文本清洗与构建校验闭环

**目标**：消灭 Agent 在真实长论文精读中遇到的页码换算错乱、大纲截断与参数幻觉、PDF 连字影响检索召回、AI 概览抹平数据矛盾，以及安装包 manifest 校验盲区。

### 2.1 统一跨工具页码口径 & 增强 `read_paper_content` 长文阅读体验
- **现状与根因**：
  - 页码字段分裂：`get_paper_outline` 仅返回 `pageIndex`（0-based）；`list_annotations` 仅收/返 `pageNumber`（1-based）；`read_paper_content` 只收 `pageIndex`（0-based）；`read_paper_figure`（`L3371-L3419`）仅收/返 `pageIndex`（`found: true/false` 两条返回分支均缺 `pageNumber`）。
  - `read_paper_content` 每次只能传单个 `pageIndex` 或无过滤从头拉取，遇到跨页段或某页只有 1 个标题块时，Agent 必须多次往返试探页码。
- **改动方案**：
  1. **输出字段全线双标（零破坏）**：
     - `get_paper_outline`（MinerU 路径 `L579-L585` 与 RAG 回退路径 `L1200-L1211`）和 `get_paper_brief.outline.sections` 的每一节同时返回 `pageIndex`（0-based）与 `pageNumber`（`pageIndex !== null ? pageIndex + 1 : null`，1-based）。
     - `list_annotations`（`L1805-L1816`）在保留 `pageNumber` 的同时补充 `pageIndex`（`pageNumber !== null ? pageNumber - 1 : null`）。
     - `read_paper_figure`（`L3396-L3419`）无论 `found: true` 或 `found: false` 均同时返回 `pageIndex` 与 `pageNumber`。
  2. **输入参数兼容 1-based `pageNumber` 与页范围**：
     - `read_paper_content` 新增可选参数：
       - `pageNumber`（integer, >= 1）：与 `pageIndex` 互斥，同时传入时报错提示二选一；
       - `pageStart`、`pageEnd`（integer, >= 1，闭区间，如 `pageStart: 11, pageEnd: 15`，单次跨度上限 20 页，与 `pageIndex`/`pageNumber` 互斥）；
       - `offset`（integer, >= 0, default 0）：对匹配块集合分页，并在响应中返回 `matchedTotal`、`offset`、`hasMore`、`nextOffset`（与 `search_papers` 分页协议完全对齐）。
     - `read_paper_figure` 新增可选 `pageNumber`（1-based，作为 `pageIndex` 的直观别名，两者同时传入且不一致时报错；缺参报错同步更新为 `read_paper_figure requires blockId, pageIndex, or pageNumber`）。
  3. **单页稀疏/跨页提示**：当 `read_paper_content` 按单页请求仅命中标题块或总字符数极少（例如仅 `title` 块）时，不改变原始正文，但在返回对象附加 `pageNotice`（如提示当前页仅有标题块，正文可能位于下一页或由前一页跨页延续），降低 Agent 反复试错成本。

### 2.2 `get_paper_brief` 长文控制与 MCP 未知参数可观测告警
- **现状与根因**：
  - `get_paper_brief`（`knowledgeMcpService.cjs:1831-1903`）硬编码 `maxDepth: 2` 与 `outline.sections.slice(0, 30)`，不告诉调用方大纲是否被截断；同时无条件塞入完整的 `aiSummary`（实测达 5,368 字符）。
  - `mcpTools.cjs:1158-1165`（`handleToolCall`）不检查 `args` 中是否包含未在 `inputSchema.properties` 声明的键，导致 Agent 传了不存在的 `outlineLimit` 却得到正常返回。
- **改动方案**：
  1. `get_paper_brief` 扩展 schema 与实现（完全向后兼容）：
     - 新增 `outlineLimit`（integer, default `30`, min `1`, max `200`）；
     - 新增 `outlineMaxDepth`（integer, default `2`, min `1`, max `6`）；
     - 新增 `includeAiSummary`（boolean, default `true`），且在返回中附带 `aiSummaryMeta: { generatedByAi: true, charCount }`（或在 `paper.aiSummary` 旁明确提示其为 AI 派生摘要，非一级原文证据）；
     - `outline` 对象新增 `truncated: outline.sections.length > safeOutlineLimit` 与 `returned: sliced.length`。
  2. **未知参数校验（按决策 D2）**：
     - 在 `electron/mcp/mcpTools.cjs` 新增 `detectUnknownArguments(toolName, args)`，对比 `tool.inputSchema.properties`；
     - `update_paper` 继续保持原有硬拒绝逻辑（`unknown field` 抛错）；
     - 其他工具若收到未声明参数，在 `handleMessage` 封装返回结果（且结果是纯对象）时自动注入 `ignoredParameters: string[]` 并在 `warning` 中明确提示（例如 `"Ignored unsupported parameter(s): foo. Check tools/list for supported arguments."`），同时向 `stderr` 输出诊断日志。

### 2.3 学术文本入库规范化（连字/断行）与 `summaryPrompt` 防抹平矛盾
- **现状与根因**：
  - `src/services/summarySource.ts:20-22, 67-71`（`extractPdfTextByPdfJs` / `normalizePdfPageText`，同时服务摘要与 `useReaderQa.ts`/`readerQaScope.ts` 的 `pdf-text` RAG 分块）直接 `.map(item => item.str).join(' ')` 抹掉换行，仅折叠空白；`src/services/mineru.ts:1592-1637` 与 `src/features/reader/readerRag.ts:138-143` 同样未处理 Unicode 连字码位和断行连字符，导致 PDF 提取文本中的 `ﬁ/ﬂ/ﬀ/ﬃ/ﬄ`、软连字符 `U+00AD` 与跨行拆词 `eV-\nTOL` 直接进入 `rag_chunks` 和 `rag_chunks_fts`，拉低英文术语召回率。
  - `electron/backend/prompts/summaryPrompt.cjs:235-257` 未约束原文内部矛盾数据的处理方式，模型倾向把正文与表格里不一致的指标“圆滑统一”成单一数值。
- **改动方案**：
  1. **复用并扩展 `src/shared/typographyNormalize.cjs`**（`4caddff` 已引入零 `require` 共享模块、`.cjs.d.ts` 与 `tsconfig.checkjs.json` 登记，不再重复新建 `academicTextNormalize.cjs`）：
     - **保护区间补齐**：在 `transformProse` 中补充识别 `\begin{env}...\end{env}`（与现有 `` `...` ``、`$...$`、`$$...$$`、`\[...\]`、`\(...\)` 一致），绝不改动公式符号与代码字面量；
     - **确定性连字与控制符清洗**（已内置 `normalizeDisplayTypography` / `cleanTypography`）：展开 `ﬀ/ﬁ/ﬂ/ﬃ/ﬄ/ﬅ/ﬆ`，剥离软连字符 `U+00AD`、零宽字符（`U+200B–200D`/`U+FEFF`/`U+2060`）与非空白控制符（不做全文盲目 NFKC）；
     - **受控断行连字符粘合扩展**（`dehyphenateLineBreaks`）：保留既有复合词前缀与闭合复合词规则，额外支持明确跨行缩写断词（如 `eV-\nTOL` → `eVTOL`），仅处理真实换行处连字符，绝不误删同行合法复合词（如 `well-known`、`tilt-rotor`、`multi-GPU`）；
     - **明确能力边界（不越界）**：若上游 OCR 或损坏 CMap 已将 `ff` 不可逆丢失为 ASCII 单 `f`（如原文流已是 `takeof`/`difer`），**不做词典拼写猜词改写**，避免破坏专有名词、变量名与缩写。
  2. 接入位置：
     - `src/services/summarySource.ts` 的 `normalizePdfPageText`（`L20-22`）：`joinPdfTextItems` 已在 `4caddff` 按 `TextItem.hasEOL` 输出 `\n`，在折叠空白前先调用 `dehyphenateLineBreaks`（内置连字与软连字符清洗），单点接入同时惠及摘要与 `pdf-text` RAG 分块；
     - `src/features/reader/readerRag.ts` 的 `normalizeChunkText`（`L132-137`）：对非公式/非代码普通文本应用 `normalizeDisplayTypography`（`dehyphenateLineBreaks` 已在 MinerU 块提取阶段应用，避免重复误伤）。
  3. 按决策 **D3** 将 `src/shared/ragIndexVersions.cjs` 的 `MINERU_RAG_EXTRACTOR_VERSION` 一次性递增为 `'mineru-chunks-v6'`（合并 `4caddff` 与本计划分块变更），使已有索引自然标记为「待更新」并可平滑暂存重建；同步更新版本断言 `tests/ragRetrievalQuality.test.mjs:243` 及文档 `docs/USER_MANUAL.zh-CN.md:497`、`docs/architecture/sidebar-qa-flow.md`。
  4. **补齐 F11（MCP 大纲 `parse-edits` 指纹校验）**：抽出零 `require` 的 `fnv1a64Hex` 到 `src/shared/typographyNormalize.cjs`（或独立 `src/shared/parseEditFingerprint.cjs` + `.cjs.d.ts`），供 `src/services/parseEdits.ts` 与 `electron/mcp/knowledgeMcpService.cjs` 的 `collectMineruOutline` 共同复用；当 `edit.hash` 为 16 位十六进制指纹时，核对 `[block.type, candidateText, '']`（候选包含原始 `blockHeadingText`、`sanitizeHeadingTextLite` 及行内公式 `$...$` 变体），不匹配则视为重析后过期编辑并跳过（8–15 位旧测试短哈希或匹配任一候选时放行，同时更新 `tests/knowledgeMcpOutline.test.ts` 覆盖匹配与过期跳过两条路径）。
  5. 更新 `electron/backend/prompts/summaryPrompt.cjs`：
     - 在 `buildPaperSummaryPrompt` 的 `Field depth and evidence requirements` 增加硬约束：
       > "If the paper contains internal numerical discrepancies or differing definitions across sections, tables, or figures (e.g. prose vs. table values), report both values with their context/location instead of silently reconciling them into a single figure."
     - 同步将 `src/shared/promptVersions.cjs` 的 `SUMMARY_PROMPT_VERSION` 从 `'summary-prompt-v5'` 递增为 `'summary-prompt-v6'`（使需要最新摘要的论文刷新缓存，不强制清空已有用户摘要），并同步更新 `tests/batch3PromptsAndSidechat.test.ts:118` 的版本断言。

### 2.4 `bundle-manifest.json` 语义清晰化与全依赖图哈希闭环
- **现状与根因**：
  - `electron/mcpBundleManifest.cjs:16-54` 写出 `"entry": "bin/paperquay-mcp.cjs"`，随包落盘到 `resources/paperquay-mcp/bundle-manifest.json` 后与同目录实际文件 `server.cjs` 产生严重命名歧义。
  - 更严重的是 `entrySha256` 仅计算 `bin/paperquay-mcp.cjs`（142 行传输壳），`electron/mcp/knowledgeMcpService.cjs`、`electron/mcp/mcpTools.cjs`、`electron/shared/*` 改动后若未改工具数和版本号，`auditMcpBundle` 不会拦截过期 `server.cjs`。
  - 此外，`electron/build.cjs:52-53` 仅在执行桌面打包时自动跑 `bundleMcp()`，日常版本升级（如 `v0.5.2` / `0ea9162`）若忘记执行 `npm run mcp:bundle`，仓库内 `packaging/mcp/bundle-manifest.json` 就会与 `package.json` 脱节。
- **改动方案**：
  1. 在 `scripts/bundleMcpConfig.cjs` 为主 bundle 与 worker bundle 启用 `metafile: true`（不改变产物内容）。
  2. 在 `scripts/bundle-mcp.cjs` 收集主 bundle 与 worker bundle `metafile.inputs` 中属于仓库内的全部源码路径（排除 `node_modules/`），按 POSIX 相对路径排序后计算规范化汇总哈希 `sourceGraphSha256`（对每个文件的 `relPath + '\0' + sha256(content)` 再做 SHA-256），同时记录 `sourceFiles` 与 `inputFileCount` 供 `auditMcpBundle` 复算。
  3. 按决策 **D4** 升级 `electron/mcpBundleManifest.cjs` 为 `schemaVersion: 2`：
     ```json
     {
       "schemaVersion": 2,
       "name": "paperquay-mcp",
       "version": "0.5.x",
       "runtimeEntry": "server.cjs",
       "workerFile": "ragWorker.cjs",
       "sourceEntry": "bin/paperquay-mcp.cjs",
       "sourceWorkerEntry": "electron/backend/ragWorker.cjs",
       "entrySha256": "...",
       "sourceGraphSha256": "...",
       "inputFileCount": 42,
       "sourceFiles": ["bin/paperquay-mcp.cjs", "electron/mcp/knowledgeMcpService.cjs", "..."],
       "serverSha256": "...",
       "workerSha256": "...",
       "toolCount": 35
     }
     ```
  4. 更新 `auditMcpBundle({ root, outDir })`：
     - **构建期模式（默认，仓库根目录存在 `sourceEntry`）**：校验 `runtimeEntry`/`workerFile` 存在与 `serverSha256`/`workerSha256` 一致，**并重算 `manifest.sourceFiles` 集合的 `sourceGraphSha256`**；任何被打包进来的 `electron/mcp/**`、`electron/backend/**`、`src/shared/**` 源码变更未重新 `npm run mcp:bundle` 都会被 `afterPack` 精准拦下；
     - **安装态自检模式（新增 `verifyInstalledMcpBundle({ bundleDir })`）**：仅依赖 `bundleDir` 内文件，校验 `runtimeEntry`（`server.cjs`）存在且 `serverSha256` 匹配、`workerFile`（`ragWorker.cjs`）存在且 `workerSha256` 匹配、以及 `sql-wasm.wasm` 与 `node_modules/sqlite-vec` 就绪——让外部审计者和 `mcp:doctor` 在没有源码目录的安装机上也能真正完成完整性自校验。
  5. Batch 2 收尾执行 `npm run mcp:bundle`，将仓库内滞留在 `0.5.1` 的 `packaging/mcp/` 同步刷新为 `schemaVersion: 2` 最新产物。

### 2.5 Batch 2 验收清单
- 自动化单测：
  - `tests/mcpResearchTools.test.ts` & `tests/knowledgeMcpFigure.test.ts`：`get_paper_outline` / `get_paper_brief` / `list_annotations` / `read_paper_figure` / `read_paper_content` 页码双字段断言；`read_paper_content` 的 `pageNumber`、`pageStart`/`pageEnd`、`offset`/`hasMore`/`nextOffset` 与互斥参数报错测试；`get_paper_brief` 的 `outlineLimit`、`outlineMaxDepth`、`outline.truncated`、`includeAiSummary: false` 测试。
  - `tests/mcpContract.test.ts`：未知参数触发 `ignoredParameters` + `warning`（而 `update_paper` 仍严格抛错）。
  - 扩展 `tests/typographyNormalize.test.ts`（并覆盖 `summarySource.ts` 规范化）：覆盖 `ﬁ/ﬂ/ﬀ/ﬃ/ﬄ` 展开、软连字符清除、跨行连词 `eV-\nTOL` 粘合、同行复合词 `tilt-rotor` 保留、`$a - b$` / `$$\text{eff}$$` / `\begin{equation}...\end{equation}` 公式与代码块零误伤，以及 `hasEOL` 换行还原。
  - 更新 `tests/knowledgeMcpOutline.test.ts`：覆盖 `parse-edits` 16 位 FNV-1a-64 指纹匹配生效与重析后指纹不匹配自动跳过。
  - 更新 `tests/mcpBundleManifest.test.ts`：新增测试验证“修改 `electron/mcp/knowledgeMcpService.cjs` 而不改 `bin/paperquay-mcp.cjs` 时 `auditMcpBundle` 必须拦截”，以及无源码目录时 `verifyInstalledMcpBundle` 仅校验 `server.cjs`/`ragWorker.cjs` 完整通过、篡改后立即报错。
  - 更新 `tests/batch3PromptsAndSidechat.test.ts`：断言 `SUMMARY_PROMPT_VERSION === 'summary-prompt-v6'` 且 `buildPaperSummaryPrompt` 包含不抹平矛盾数值的条款。
  - 更新 `tests/ragRetrievalQuality.test.mjs:243`：`MINERU_RAG_EXTRACTOR_VERSION` 同步至 `mineru-chunks-v6`。
- 命令门槛：`npm run build && npm test && npm run mcp:bundle` 全绿。

---

## 3. Batch 3（P2）：零摩擦客户端接入、Skills 加固与长文档回归

**目标**：解决“禁用 `env` 的客户端卡死官方入口”、“开发态裸 `node` 易随 fnm 断连”、“Skill 与 MCP 脱节诱导 Agent 绕道写脚本”以及“`v0.5.2` 暴露的版本/产物漂移未告警”四大生态痛点，并建立长文档端到端回归防线。

### 3.1 安装版免 `ELECTRON_RUN_AS_NODE` 启动器、Windows `EINVAL` 防护与 `v0.5.2` 设置页对齐
- **现状与根因**：
  - `electron/backend/mcpClientConfig.cjs:187-190` 安装态只输出 `PaperQuay.exe` + `env: { ELECTRON_RUN_AS_NODE: '1' }`，遇到禁用 `env` 的客户端配置接口（如 Proma 工作区工具）直接不可用。
  - 开发态硬编码 `command: 'node'`，在 `fnm`/`nvm` 切换版本后易因 PATH 漂移失效。
  - **Windows Node 22/24 关键实测约束**：在当前开发机 Node `24.19.0` 下直接执行 `spawn('*.cmd', args, { shell: false })` 会因 CVE-2024-27980 安全限制返回 **`EINVAL`**；绝大多数基于 `@modelcontextprotocol/sdk`、Electron 或 Rust 的客户端默认使用 `shell: false` 启动 stdio 子进程，因此 Windows 免 `env` 配置不能直接把 `paperquay-mcp.cmd` 写成 `command`。
  - **`v0.5.2`（`0ea9162`）设置页演进**：`src/app/settings/McpSettingsSection.tsx` 与 `src/app/settings/settingsPrimitives.tsx` 已统一至分组层次与可访问原语体系（`SettingsGroup`、`SettingsRow`、`SettingsOptionGroup`、`ToggleRow`、`Button`），并受 `uiDesignTokens`、`uiContrast`、`uiPrimitives`、`uiA11yI18n`、`appSettingsModuleStructure` 守卫约束。
- **改动方案**：
  1. 在 `scripts/bundle-mcp.cjs` 随包产出轻量启动包装器至 `packaging/mcp/`（自动由 `package.json` `extraResources` 打入 `resources/paperquay-mcp/`）：
     - **Windows**：`paperquay-mcp.cmd`
       ```bat
       @echo off
       setlocal
       set "ELECTRON_RUN_AS_NODE=1"
       "%~dp0..\..\PaperQuay.exe" "%~dp0server.cjs" %*
       ```
       - **免 `EINVAL` 的客户端片段格式**：`envFreeSnippets` 在 Windows 平台输出原生 PE 命令 `command: 'C:\\Windows\\System32\\cmd.exe'`（或 `cmd.exe`）、`args: ['/d', '/c', '<resources>\\paperquay-mcp\\paperquay-mcp.cmd', '--data-dir', dataDir]`、`env: {}`：
         - `cmd.exe` 是原生 PE，在 Node 22/24 `shell: false`、Rust、Python 客户端下均 100% 正常拉起；
         - `/d` 禁用 Windows AutoRun 注册表脚本，防止用户环境打印横幅污染 JSON-RPC stdout；
         - `%~dp0` 双引号包裹支持含空格安装路径；展开后的 `PaperQuay.exe` 命令行保留 `paperquay-mcp\server.cjs`，满足 `detectDesktopAppRunning`（`knowledgeMcpService.cjs:668-670`）的 `-notmatch 'paperquay-mcp'` 排除条件，避免写护栏自误报；
         - 须在实机验收验证 stdin 关闭时 `PaperQuay.exe` 与 `cmd.exe` 均干净退出，无僵尸进程残留。
       - **轻量免 `env` 补充路线**：当本机已探测到满足 `>= 22.13` 的系统 Node 绝对路径时，设置页与文档可说明同样支持直接以 `<系统 Node 绝对路径>` + `resources/paperquay-mcp/server.cjs` + `--data-dir <dataDir>`（`env: {}`）直连运行（零 `cmd.exe` 包装层，`mcp-doctor.cjs:189` 已原生认可该形态）。
     - **macOS / Linux（非 AppImage 普通安装）**：`paperquay-mcp.sh`（赋予 `0755` 权限），使用 `exec env ELECTRON_RUN_AS_NODE=1 "$APP_BIN" "$SCRIPT_DIR/server.cjs" "$@"`（`exec` 替换当前 shell 进程，零多余进程与完美信号透传），`envFreeSnippets` 可直接将 `paperquay-mcp.sh` 作为 `command`。
  2. **AppImage 特殊处理**：`prepareMcpRuntimeDirectory` 复制 bundle 到 `dataDir/mcp-runtime` 时无法通过相对路径找到稳定 `APPIMAGE`，因此在 `mcpClientConfig.cjs` 中，AppImage 模式保持 `APPIMAGE` + `env: { ELECTRON_RUN_AS_NODE: '1' }` 并标明 `envFreeSupported: false`。
  3. **更新 `electron/backend/mcpClientConfig.cjs` 与 `src/app/settings/McpSettingsSection.tsx`（严格对齐 `v0.5.2` 设计系统）**：
     - 除原有标准 `snippets` 外，新增 `envFreeLauncher` 元数据（`supported`、`command`、`args`、`launcherPath`、`exists`）与 `envFreeSnippets`；
     - 按决策 **D5** 在 `McpSettingsSection.tsx` 中复用 `src/app/settings/settingsPrimitives.tsx` 的 **`SettingsOptionGroup`**（`role="radiogroup"` / `role="radio"`，`columns={2}`）提供「标准模式（Electron + 环境变量）」/「免环境变量兼容模式（兼容禁用 `env` 的客户端）」切换；
     - 严格遵守 `docs/ui-design-system.md`（`v0.5.2`）：仅使用 `--pq-*` 语义令牌、`.pq-button` / `<Button>`、`.pq-input`，全部交互文案走 `l(zh, en)` 双语并具备 `aria-label`，不引入手写 `bg-white` / `dark:border-white/10` / 裸 `h-7`/`h-8`；
     - AppImage 环境下（`envFreeSupported: false`）隐藏或禁用免 env 选项并展示清晰双语说明（沿用 `mcpRuntimeNotice.ts` 模式，保持 `tests/mcpRuntimeNotice.test.ts` 与 `tests/paperquaySkills.test.ts` 通过）；
     - 开发模式中新增 `probeSystemNodePath()`（解析满足 `>= 22.13` 的 Node 绝对路径，Windows 用 `where node` / `process.execPath` 仅当非 Electron 时），探测成功且版本达标时输出绝对路径替代裸 `'node'`，失败时回退 `'node'` 并提示 `fnm`/`nvm` 风险。
  4. **更新 `electron/afterPack.cjs`**：打包校验确认对应平台的启动包装器文件（Windows `paperquay-mcp.cmd` / Unix `paperquay-mcp.sh`）存在。

### 3.2 `mcp-doctor.cjs` 与 `sync-mcp-config.cjs` 生态自检增强
- **改动方案**：
  1. `scripts/mcp-doctor.cjs`：
     - 识别 Windows `cmd.exe /d /c ...paperquay-mcp.cmd`（以及直接调用 `.cmd`）和 Unix `paperquay-mcp.sh` 为合法免 `env` 安装版入口，不再对其误报 `missing ELECTRON_RUN_AS_NODE=1`；
     - 对探测到的安装版 bundle 调用 `verifyInstalledMcpBundle` 校验 `serverSha256` / `workerSha256` 完整性，并检查安装版 `manifest.version` 是否落后于当前仓库 `package.json` 版本（区分“哈希损坏”与“已装版本落后”）；
     - **新增仓库产物一致性检查**（补齐 `v0.5.2` 暴露的盲区）：若 `packaging/mcp/` 存在，调用 `auditMcpBundle({ root })`，版本或源码图滞后时报 `WARN` 并提示运行 `npm run mcp:bundle`；
     - **新增文档版本头检查**：除检查 `共 N 个工具` 外，核对 `docs/MCP_AGENT_INTEGRATION.md` 的 `适用版本：vX.Y.Z` 与 `package.json` 是否一致，不一致时报 `WARN`；
     - **新增 `Notes FTS index` 检查项**：只读对比 `notes (deleted_at IS NULL)` 与 `notes_fts` 行数及缺失行，不一致时报 `WARN` 并给出修复指引；
     - 当客户端配置 `command` 为裸 `'node'` 时输出温和提示（建议改用绝对路径以防版本管理器切换失效）。
  2. `scripts/sync-mcp-config.cjs`：
     - 保持默认只更新已有 `servers.paperquay.description` 的安全策略；
     - 可选新增 `--init-proma=<workspace-dir>`（带 `--env-free` 选项与自动 `.bak` 备份），用于一键把已安装 PaperQuay MCP 接入新的 Proma 工作区，减少“Skill 已全局安装但新工作区没配 MCP”的割裂。

### 3.3 同步仓库 `skills/` 与项目文档
- **改动方案**：
  1. `skills/paperquay-knowledge-search/SKILL.md`：
     - 明确说明：`get_paper_brief` 的 `notes` 仅为当前论文关联笔记；`read_paper_content` 默认单源去重（`sourceType: "auto"`），支持 `pageNumber`、`pageStart`/`pageEnd`、`offset`；引用页码统一使用 `pageNumber`（1-based），勿与 `pageIndex` 混用；
     - 明确证据边界：**`aiSummary` 仅作阅读导航地图，不得直接作为精确数字或结论依据，关键数值与潜在矛盾必须回查原文页码/图表**；
     - 新增接入边界红线：**若当前会话工具列表中没有 `paperquay` MCP 工具，直接提示用户按 PaperQuay 设置页或 `npm run mcp:doctor` 完成接入并开启下一轮，禁止手写临时 JSON-RPC 脚本绕过客户端权限与审计层**。
  2. `skills/paperquay-research-workflow/SKILL.md` & `skills/paperquay-notes/SKILL.md`：
     - 同步 `aiSummary` 地图边界、`search_notes` 在 FTS 滞后时的 `warning` 处理指引、以及无 MCP 工具时的止步规则。
  3. 项目文档同步：
     - `docs/MCP_AGENT_INTEGRATION.md`：同步版本头至当前发布版本（消除 `v0.5.1` 漂移），更新工具参数表（`read_paper_content`、`get_paper_brief`、`read_paper_figure`、`get_paper_outline`、`list_annotations`），新增“免环境变量启动（兼容禁止 `env` 的客户端）”小节与 `bundle-manifest.json`（`schemaVersion: 2`）校验说明；
     - `docs/architecture/mcp-agent-flow.md`：同步基线版本（当前停留在 `0.5.1`），补齐免 `env` 启动器、`bundle-manifest` 源码图校验与未知参数软告警流程；
     - `docs/architecture/sidebar-qa-flow.md` & `docs/USER_MANUAL.zh-CN.md`：随 Batch 2 同步 `mineru-chunks-v6` 与学术连字/断行清洗说明。
  4. 运行 `npm run skills:sync`（消除当前 `C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical` 的 `version 5` 漂移）与 `npm run mcp:doctor` 复核。

### 3.4 长文档复杂形态端到端回归测试套件
- 新增 `tests/mcpLongDocumentRegression.test.ts`，专门覆盖小型合成单测容易漏掉的真实科研数据形态：
  1. **120 页学位论文夹具**：52 节 3 级 MinerU 大纲（验证 `get_paper_brief` 默认 30 节 + `truncated: true`，传 `outlineLimit: 200, outlineMaxDepth: 3` 拿全 52 节；每节均有 `pageIndex` + `pageNumber`）。
  2. **双源并发 ready**：同篇论文同时存在 `mineru-markdown` 与 `pdf-text`，其中第 19 页仅有标题块、第 117 页 MinerU 缺失而 `pdf-text` 有正文；验证 `read_paper_content({ sourceType: 'auto' })` 零重复、第 117 页自动回退 `pdf-text`、页范围 `pageStart: 116, pageEnd: 118` 顺序完整。
  3. **多论文 + 软删除 + 多对多笔记混合库**：论文 A 有 0 篇关联笔记、论文 B 有 1 篇直连 + 1 篇经 `note_paper_links` 关联 + 1 篇已软删除笔记、全局有 5 篇独立笔记，且故意制造 `notes_fts` 缺失 1 条有效记录；验证 `get_paper_brief` 计数零串库、`search_notes` 补漏返回并带 `warning`。
  4. **未知参数防御**：向 `get_paper_outline` 传未声明参数，验证响应带 `ignoredParameters` 告警而非静默误导。
  5. **打包免 `env` 启动冒烟测试**（`tests/mcpClientLaunch.test.mjs` 扩展）：验证通过生成的免 `env` 配置（Windows 经 `cmd.exe /d /c <paperquay-mcp.cmd>` 且 `shell: false`、`env: {}`；Unix 经 `paperquay-mcp.sh`）完成 `initialize` → `tools/list`（35 工具）→ `get_library_overview` → 关闭 stdin 后进程正常退出（exit code 0），且写护栏不误判自身为桌面应用。

### 3.5 Batch 3 验收清单（含实机验收项）
- 自动化检验：
  - `npm run lint`（0 error，warning 不超过阈值 206）
  - `npm run build && npm test`
  - `npm run mcp:bundle && npm run mcp:doctor`
  - 重点专项测试全绿：
    - MCP / Skills：`tests/paperquaySkills.test.ts`、`tests/mcpClientConfig.test.ts`、`tests/mcpClientConfigEnv.test.ts`、`tests/mcpClientLaunch.test.mjs`、`tests/mcpRuntimeNotice.test.ts`、`tests/mcpLongDocumentRegression.test.ts`
    - `v0.5.2` UI 守卫：`tests/uiDesignTokens.test.ts`、`tests/uiContrast.test.ts`、`tests/uiPrimitives.test.ts`、`tests/uiA11yI18n.test.ts`、`tests/appSettingsModuleStructure.test.mjs`
- Windows 打包实机验收（在最终发版前执行，不依赖合成假设）：
  1. 执行 `npm run electron:build` 确认 `afterPack` 通过 `assertMcpBundle` 与启动包装器检查；
  2. 在真实安装目录运行 `verifyInstalledMcpBundle`（脱离仓库源码目录），验证完整性校验通过；
  3. 在不传任何 `env` 且 `shell: false` 的客户端配置下，使用 `cmd.exe /d /c "<resources>\paperquay-mcp\paperquay-mcp.cmd" --data-dir <隔离测试目录>` 完成握手、读工具调用与写入护栏测试，确认无 `EINVAL`、无黑框闪烁、会话正常结束后无残留 `PaperQuay.exe` 与 `cmd.exe`；
  4. 用升级版 `npm run mcp:doctor` 只读体检本机真实数据目录，核实 `notes_fts` 计数状态、仓库 bundle manifest、文档版本头与外部客户端配置状态并记录结论。

---

## 4. 风险与兼容性约束

1. **零数据库破坏性迁移**：本计划不修改 `paperquay-library.sqlite`、`paperquay-notes.sqlite`、`paperquay-rag.sqlite` 的表结构，不破坏历史 `.pqbackup` 恢复流程。
2. **工具总数与既有必填参数不变**：仍保持 35 个工具（21 只读 / 14 写入），所有新增参数（`sourceType`、`pageNumber`、`pageStart`/`pageEnd`、`offset`、`outlineLimit`、`outlineMaxDepth`、`includeAiSummary`）均为可选并有安全默认值，现有外部 Agent / Skill 零迁移成本。
3. **写护栏安全底线不可放宽**：新增 Windows `.cmd` / Unix `.sh` 启动器时，必须确保拉起的 `PaperQuay.exe` 命令行保留 `paperquay-mcp` 特征并沿用 `bin/paperquay-mcp.cjs` 的 `process.title = 'paperquay-mcp'`，同时实测 `detectDesktopAppRunning` 既不自误报、也不漏报真实运行中的桌面端。
4. **Windows `spawn` 兼容性与进程收敛**：Node 22/24 在 Windows 下对 `.cmd`/`.bat` 禁用 `shell: false` 直接拉起（`EINVAL`），免 `env` 片段必须以原生 PE `cmd.exe /d /c`（或满足 `>= 22.13` 的系统 `node.exe` 绝对路径）作为 `command`；实机验收需覆盖正常关闭 stdin 时的子进程收敛。
5. **连字清洗宁缺毋滥**：只做确定性 Unicode 连字展开与换行处安全断词粘合，保护数学公式与代码段，避免任何可能篡改学术符号、变量名或专有名词的启发式拼写纠错。
6. **只读工具绝不写磁盘**：MCP 的 `notes_fts` 健康检查严格只读，发现滞后时通过“LIKE 补全 + 返回 `warning`”兜底，绝不在只读 MCP 进程里私自开启写事务破坏并发安全。
7. **遵循 `v0.5.2` 设置页原语与类型检查门禁**：`McpSettingsSection.tsx` 改动须沿用 `settingsPrimitives.tsx` 与 `--pq-*` 语义令牌，新增 `src/shared/*.cjs` 模块须同步提供 `.cjs.d.ts` 并纳入 `tsconfig.checkjs.json`。
