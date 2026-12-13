# PaperQuay 产品 / MCP / Skills 迭代建议逐条审查与实施计划

- 日期：2026-12-13
- 状态：**审查完成，待 `v0.6.6` 发布落地后按分期启动（目标版本 `v0.6.7+`）**
- 代码基线：`main` `981b1fa`（`v0.6.6` 发布中，由会话 `277c8b5e-a232-4e65-ac55-415c1486e2b6` 推进 `app-v0.6.6` 门禁与 Release）；已包含：
  - `v0.6.5`（`9087c03`）：MCP `update_paper.ragEnabled`、`noteAnchorBlock` 标签过滤、块头选区加固、图谱社区布局修复与 Notes Vault 授权解死锁；
  - `v0.6.6`（`981b1fa`）：「移出知识库」改为**无损暂停并保留已有 RAG 索引**（桌面 `library_set_rag_membership` 与 MCP `update_paper(ragEnabled: false)` 均不再删索引，前端单篇/批量移出改为无确认弹窗直接切换）、新增详情页带危险确认弹窗的手动「清除索引」（`library_clear_paper_rag_index` / `clearPaperRagIndex`），以及全链路（图谱语义边、侧栏工具箱、MCP `get_library_overview`/`pickVectorDimension`/`get_paper_brief`/`get_paper_outline`/`getChunkContext`）排除态过滤补齐。
- 实施前置提示：请等待会话 `277c8b5e-a232-4e65-ac55-415c1486e2b6` 完成 `v0.6.6` 版本提交、推送与 `app-v0.6.6` Release 后再启动本计划代码改动，避免与发版工作区文件（`package.json`、`README*.md`、`docs/`）产生冲突。
- 审查范围：来自 215 篇文献分档、RAG 净度治理、学术谱系挖掘与笔记维护实操反馈的 **13 项迭代建议**（产品交互层 A1–A5、MCP 工具层 B1–B5、Skills 工作流层 C1–C3）
- 核验原则：逐条对照仓库真实源码、SQLite 表结构、MCP 协议契约、前端编辑器/图谱实现、备份/恢复与 `tests/skillsContract.test.mjs` 门禁核查，区分「已闭合 / 部分已实现 / 确认缺口 / 需校正设计防回归」，不盲目照单全收。

---

## 0. 审查总览与事实核查矩阵

经逐行对照 `v0.6.6`（`981b1fa`）源码，13 项建议均对应真实科研治理痛点，但其中 **2 项已有部分能力落地或与提议口径存在基线差异**，另有 **5 项存在隐蔽实现陷阱或回归风险**（若直接按原始草图实现会破坏现有筛选、BibTeX 导出、同姓作者合著图谱或 MCP 只读契约）：

| 编号 | 建议项 | 提议级别 | 源码现状核查（基于 `v0.6.6`） | 审查裁定 | 规划阶段 | 关键校正 / 额外发现 |
| :--- | :--- | :---: | :--- | :--- | :---: | :--- |
| **A1** | 分类级默认 RAG 策略 + 右键一键开关 | P0 | `categories` 无 `default_rag_enabled`；导入默认 `rag_enabled = 1`；右键菜单无 RAG 操作；`v0.6.6` 已将单篇/批量移出改为无损直切 | **采纳** | Phase 1 | 明确“仅作导入默认值、多分类不静默切换”；右键批量移出/加入对齐 `v0.6.6` 无损直切 + toast 回显受影响篇数与跨分类提示（不把破坏性清索引混入切换动作）；同步补 MCP 分类策略透出 |
| **A2** | 一等公民 `tier`/`readingRole` + 保存式筛选视图 + RAG Scope | P0 | `papers` 无分级字段；`tagIds` 仅 OR 不支持 AND/NOT；筛选仅单份 `localStorage`；QA 范围无视图入口 | **拆分调整后采纳** | Phase 2 | 克制收敛为单一 `papers.tier` 枚举（不双轨加 `readingRole`/星级）；先补标签 AND/NOT；视图落 SQLite `saved_views` 纳入备份；QA 选用视图按当次解析并固化 `scopePaperIds`（对齐 `v0.6.6` 标注已暂停知识库篇数） |
| **A3** | 机构/课题组图谱层 + 作者别名合并 | P1 | `authors.affiliation` 列早已存在，但 `mapOpenAlexWork` **完全未提取** `authorDetails`/机构/ROR 且 `mergeMetadataResults` 未逐作者合并；`normalizeAuthorKey` 极简且在两处重复 | **分三步采纳** | Phase 3 | **首要止血**：修 `mapOpenAlexWork` + 存量批量回填；**防误合并红线**：禁止自动模糊合并常见姓氏，改用确定性规范化 + 人工/Agent 审核写入 `author_aliases`；图谱新增 `institution` 视角 |
| **A4** | 多行 Markdown 表格粘贴容错 | P1 | **双层缺口**：① `markdownToTiptap.cjs:159-183` 按单行列数硬断表且不支持 `<br>`/`\|`；② 桌面 `NoteEditor` 与右键粘贴**根本没有 Markdown 粘贴解析器** | **深化后采纳** | Phase 2 | 必须两层一起修：共享解析器做续行折叠/`<br>`/转义 `|`；桌面端新增克制型 Markdown 表格粘贴拦截器（仅纯文本含明确表格时触发，不误伤富文本与 `codeBlock`） |
| **A5** | 导入元数据卫生清洗（`year .0` / `titleZh` / `notes.paperId`） | P2 | **全部确认存在，且发现 1 个隐蔽 Bug 与 2 个回归点**：`year="2024.0"` 被 `libraryQuery.cjs:107` 过滤漏召回；`useReaderNotes.ts` 写 `native-library:` 而 MCP 写裸 ID | **提级采纳（→ P1）** | Phase 1 | 统一 `normalizePaperYear`；中文标题镜像 `titleZh` **必须同步修复** `SelectedPapersScopePopover` 与 BibTeX/CSL 重复展示/导出；`noteStore.cjs` 写边界统一规范化 `paperId` |
| **B1** | 暴露 RAG 开关：`set_papers_rag_enabled`（及 `update_paper.ragEnabled`） | P0 | **`update_paper.ragEnabled` 已在 v0.6.5 上线并在 v0.6.6 升级为保留索引的无损切换**；底层 `applyPaperChanges` 也已支持 `ragEnabled`；仅缺 MCP 批量入口 | **采纳剩余部分** | Phase 1 | 新增批量工具 `set_papers_rag_enabled`（复用 `applyPaperChanges`）；严守 `v0.6.6` 语义：**仅切 `rag_enabled` 标记、保留已有索引**；如需物理清索引另走独立破坏性入口，不混入开关 |
| **B2** | 批量增量改元数据 `batch_update_papers` | P0 | 完全缺失；当前 `update_paper` 仅单篇且 `tags`/`keywords` 整体替换 | **采纳并拓展对称性** | Phase 1 | 新增 `batch_update_papers`（上限 200、原子事务、`addTags`/`removeTags` 大小写不敏感去重、支持 `ragEnabled` 无损切换）；同步给单篇 `update_paper` 补 `addTags`/`removeTags` |
| **B3** | 增强 `search_papers` 返回字段与过滤维度 | P1 | 返回项缺 4 字段、`limit` 硬顶 50、缺 `itemType`/`missingFields`；**但 `ragEnabled` 过滤已存在**；`ORDER BY` 缺 `, p.id ASC` 稳定兜底 | **调整后采纳** | Phase 1 | 字段名对齐仓库口径用 `hasTranslatedPdf`（非 `hasTranslation`）；放宽 `limit` 至 200 + `nextOffset` + `, p.id ASC` 替代不透明游标；补 `itemType`/`missingFields`/多标签 AND·NOT |
| **B4** | 全局图谱分析与自定义边 `get_library_graph_summary` + `manage_graph_relation` | P1 | MCP 仅单篇邻域；后端 `knowledgeGraphCommands.cjs` 已有自定义关系 CRUD 与 JSON 存储，但无 MCP 暴露 | **调整后采纳** | Phase 3 | **拆清读写契约**：只读 `get_library_graph_summary` + 只读 `list_graph_relations`（不把 `list` 混进写工具以免破坏 `readOnlyHint`）；`manage_graph_relation` 支持 `create`/`batch_create`/`update`/`delete` + 节点校验 + 乐观锁 + 外部写刷新 |
| **B5** | `create_note` 支持 `fromQaSessionId` / 结构化 `anchors[]` | P2 | `noteStore` 已有 `anchors` 与 `ai_chat_id` 列；前端 `readerQaNote.ts` 有构造参考；MCP `create_note` 未暴露 | **采纳** | Phase 4 | 抽共享 `noteAnchorBlock` 构造器；服务端校验 MinerU `blockId` 防幻觉，同时允许无 MinerU 文献降级为 PDF 页级锚点；落盘 `ai_chat_id` 为 C3 巡检提供精确追踪 |
| **C1** | `paperquay-library-manage` 增加分档与 RAG 净度治理流程 | — | 当前 `SKILL.md` 仅 22 行，偏单条 CRUD | **采纳** | Phase 1 | 遵循渐进披露：入口保持精简，SOP 放 `references/tiering-and-rag-hygiene.md`；**在 B1/B2/B3 注册工具后**同步引入新工具名，满足 `tests/skillsContract.test.mjs` |
| **C2** | 新增「课题组与学术谱系建图」工作流 | — | `paperquay-research-workflow` 已有 6 路由路由器 + `manifest.yaml` | **裁定并入现有路由器** | Phase 3 | **不新建第 6 个顶层 Skill**，并入 `paperquay-research-workflow` 作为 `lineage-graph` 路由 + 新增 MCP Prompt `paperquay_lineage_graph` |
| **C3** | `paperquay-notes` 增加「QA 定期蒸馏与总览保鲜」流程 | — | `list_qa_sessions` 已返回 `messageCount` 与 `paperId`，但未关联是否已蒸馏 | **采纳（可分两步）** | Phase 4（初版可前置） | SOP 放 `references/qa-distill-and-overview-refresh.md`；随 B5 给 `list_qa_sessions` 补 `minMessageCount` 与 `distilledNoteIds`（查 `notes.ai_chat_id`），实现精准未蒸馏巡检 |

---

## 1. A 类：产品与交互层（桌面端核心体验）逐条审查

### A1（P0）：分类级默认 RAG 策略 + 右键一键开关

#### 1.1 源码现状核查
- **表结构**：`electron/backend/libraryDatabaseStore.cjs:37-46` 的 `categories` 表仅有 `id, name, parent_id, sort_order, is_system, system_key, created_at, updated_at`，没有 `default_rag_enabled`。
- **导入路径**：桌面导入 `electron/backend/libraryCommands.cjs:655-682`、MCP `electron/mcp/domains/papersWrite.cjs:166-184`、Zotero 同步均在构建记录后调用 `store.savePaper(paper)`，依靠 `papers.rag_enabled INTEGER NOT NULL DEFAULT 1`（`libraryDatabaseStore.cjs:270`）自动进入知识库。
- **分类菜单与 RAG 后端**：`src/features/literature/components/LiteratureCategorySidebar.tsx:135-200` 的右键菜单仅支持新建子分类、展开/折叠、重命名、删除；后端 `electron/backend/ragMembership.cjs:102-141` 的 `setLibraryRagMembership` 已具备按 `paperId` 串行锁与无损切换 `rag_enabled`（保留已有向量索引、重新加入立即可用）的完整实现。

#### 1.2 审查意见与设计校正
1. **严格限定 `default_rag_enabled` 的触发边界（避免多分类静默切换）**：
   - `categories.default_rag_enabled`（`INTEGER NOT NULL DEFAULT 1`）**仅在新建导入文献落入该目标分类时决定初始 `rag_enabled`**；用户事后将已有文献追加或拖拽到“仅存档”分类时，不静默自动修改其 RAG 成员状态（否则同时归属多个分类的文献会意外被移出知识库）。
   - 子分类创建时可在 UI 默认继承父分类的 `default_rag_enabled` 值并落盘到自身列，运行时直接读目标分类自身列，避免递归父链策略引起预期混淆。
   - **保护核心不变式**：不把 `rag_enabled` 加入 `PAPER_TABLE_COLUMNS`/`PAPER_UPSERT_ASSIGNMENTS`（保持 `tests/libraryDatabaseStore.test.ts:542-608` 的防覆盖保护）；导入目标分类为 `default_rag_enabled === false` 时，在新建事务内显式补写 `UPDATE papers SET rag_enabled = 0 WHERE id = ?`（且在导入结果中回传 `ragEnabled: false`）。
2. **分类右键一键移出/加入 RAG 的范围与交互（对齐 `v0.6.6` 无损直切）**：
   - 与左侧点击分类展示含子分类文献的口径保持一致（`libraryQuery.cjs:63-71` 递归 CTE），右键操作作用于该分类及全部后代分类下的去重文献集合。
   - 系统分类（`all`/`recent`/`uncategorized`/`favorites`）不可配置 `default_rag_enabled`，且不提供全库一键移出 RAG 入口以防误操作。
   - `v0.6.6`（`981b1fa`）已移除单篇与批量「移出知识库」的破坏性确认弹窗（`LiteratureLibraryView.tsx`、`LiteraturePaperDetails.tsx`），并将物理删索引拆为独立的带危险确认弹窗的 `library_clear_paper_rag_index`。因此分类右键「将该分类下全部文献移出/加入知识库」直接复用 `setLibraryRagMembership` 无损切换，通过状态栏/toast 清晰回显受影响篇数（含同时归属其他分类的共享篇数提示，并说明操作可逆、保留已有向量索引及 PDF/MinerU/笔记）；不把物理删索引混入分类切换动作。
3. **跨端一致性**：
   - `library_list_categories`、`library_create_category`、`library_update_category` 及 MCP `list_categories`、`manage_category`、`import_pdfs`、`paperquay_sync_from_zotero` 统一透出并尊重 `defaultRagEnabled`（导入接口允许显式传 `ragEnabled` 覆写）。
   - 左侧分类树中 `defaultRagEnabled === false` 的分类右侧/图标旁展示极简弱对比徽标（遵循 `--pq-*` 令牌，通过 WCAG AA 对比度门禁）。

---

### A2（P0）：一等公民 `tier` 字段 + 保存式筛选视图 + 选作 RAG Scope

#### 1.1 源码现状核查
- **质量分层缺失**：`papers` 表（`libraryDatabaseStore.cjs:48-78`）仅含 `is_favorite` 与扁平 `tags`，确实被迫把分类树当分级容器使用。
- **筛选能力短板（关键发现）**：
  - `electron/backend/libraryQuery.cjs:94-101` 与 `libraryStore.cjs:211` 对 `tagIds` 的筛选是 **OR 语义**（`t.id IN (...)`，匹配任一标签即通过），**尚不支持多标签 AND（同时满足 `题:噪声机理` 与 `组:PennState`）与 NOT（排除某标签）**。
  - `src/features/literature/libraryFilters.ts:3` 仅持久化单一当前筛选对象到 `localStorage['paperquay-literature-filters-v1']`，无法保存多套筛选组合，也不在 `.pqbackup` 备份覆盖范围内。
- **QA 范围入口**：`src/features/reader/chat/SelectedPapersScopePopover.tsx:12-222` 仅提供「全部分类下拉 + 标题搜索 + 手工勾选」，不支持按组合条件或视图一键选定。

#### 1.2 审查意见与设计校正
1. **收敛为单一一等公民字段 `papers.tier`，避免字段膨胀**：
   - 原始建议提出 `tier (T1/T2/T3/ref/archive) 或星级/角色标签`。为防止界面与数据模型出现“星级 + 档次 + 角色”三轨混乱，**统一只引入单一可空枚举字段 `papers.tier`**（`TEXT`，允许 `NULL` 表示未分档，白名单固定为 `'T1' | 'T2' | 'T3' | 'ref' | 'archive'`），同时承载阅读优先级（T1/T2/T3）与文献角色（工具参考 `ref` / 仅存档 `archive`）。
   - 全链路同步：`libraryDatabaseStore.cjs`（`ensureColumn` + `PAPER_TABLE_COLUMNS` + `CREATE INDEX idx_papers_tier`）、`paperMetadataFields.cjs`（同步更新 `tests/p3aMetadata.test.ts` 白名单断言）、`libraryDomain.cjs`（严格白名单校验，传 `""`/`null` 清空）、`libraryQuery.cjs`、`libraryStore.cjs`、`LiteraturePaperRow` 轻量档次角标与批量设置菜单、详情表单与 MCP 读写工具。
2. **先补齐组合筛选原语（AND / NOT / `tiers`）**：
   - 在 `libraryQuery.cjs`、`libraryStore.cjs`、`libraryFilters.ts` 及 `LiteratureFilterPopover.tsx` 增加：
     - `tiers: PaperTier[]`（含 `'unassigned'` 选项便于查待分档文献）；
     - `tagMatchMode: 'any' | 'all'`（`'all'` 在 SQL 中用 `COUNT(DISTINCT t.id) = ?` 或逐个 `EXISTS` 下推）；
     - `excludeTagIds: string[]`（`NOT EXISTS` 下推）。
3. **保存式动态视图（Smart Views）落盘 SQLite `saved_views` 表而非 `localStorage`**：
   - 新增表 `saved_views (id TEXT PRIMARY KEY, name TEXT NOT NULL, filter_json TEXT NOT NULL, sort_by TEXT, sort_direction TEXT, pinned INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`；
   - 落盘 `paperquay-library.sqlite` 可**零额外代码接入加密全量备份**（`backupSources.cjs:344` 直接快照整库），并可无缝被 MCP 只读查询与跨设备迁移；
   - UI 在左侧分类栏下方增加紧凑折叠区「智能视图 / Smart Views」，支持从当前筛选条一键「保存为视图」、重命名、更新规则、删除。
4. **智能视图接入侧边栏 QA RAG Scope 的稳健设计**：
   - 在 `SelectedPapersScopePopover.tsx` 顶部（分类下拉同级或 Tab）增加「智能视图」快捷入口，支持直接选用某个视图作为本轮问答范围；
   - **语义决策（动态求值 + 会话冻结）**：点击选用视图或发送消息前，实时按 `saved_views.filter_json` 叠加 `rag_enabled != 0` 查询当前命中篇目列表，填入现有 `qaScopeMode = 'selected'` + `qaScopePaperIds` 管线（同时在 `qa_sessions` 可选记录 `scope_view_id` 展示来源标签）；若视图内包含被 `v0.6.6` 暂停知识库参与的文献（`rag_enabled = 0`），在范围角标/提示中如实标出「命中 M 篇 · N 篇在知识库可用（M−N 篇已移出知识库）」，超出跨文献检索上限时给出明确提示并允许按 `tier`/年份截断或切为“全库”。如此既免去手工勾选，又保证历史 QA 会话的证据范围可复现、不随未来视图改规则漂移。

---

### A3（P1）：机构/课题组图谱层 + 作者别名合并

#### 1.1 源码现状核查（关键根因定位）
- **为何 215 篇中有 212 篇 `authors.affiliation` 为空？** 经核查数据库和元数据模块，发现 `authors` 表（`libraryDatabaseStore.cjs:94, 268`）、编辑页（`PaperEditForm.tsx:237`）和识别弹窗（`MetadataRecognitionDialog.tsx:30`）**早已支持 `affiliation` 与 `orcid`**，真正断点在 `electron/backend/libraryMetadata.cjs`：
  1. **`mapOpenAlexWork`（`libraryMetadata.cjs:220-244`）完全丢弃了作者机构与 ORCID**：只映射了扁平 `authors: string[]`，彻底忽略了 OpenAlex API 已经返回的 `authorship.institutions`（含 `display_name`、`ror`、`country_code`、`type`）、`authorship.raw_affiliation_strings` 与 `authorship.author.orcid`；
  2. **`mergeMetadataResults`（`libraryMetadata.cjs:315-325`）存在整组覆盖缺陷**：`lookup_literature_metadata` 并发调用 OpenAlex 与 Crossref 后合并，但 `if (merged.authorDetails.length === 0)` 只保留第一个非空 `authorDetails` 数组；一旦 Crossref 返回了大量 `affiliation: null` 的 `authorDetails`，后续结果无法补全缺失的机构字段；
  3. **缺少存量回填通道**：已入库文献没有批量按 DOI/标题从 OpenAlex 回填机构与 ROR 的命令。
- **作者名分裂根因**：
  - `knowledgeGraphCommands.cjs:179-185` 的 `normalizeAuthorKey` 仅做 `.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()`，无法处理重音符号（`José` vs `Jose`）、`Last, First` 倒序或中间名缩写（`Juan J. Alonso` vs `Juan Jose Alonso` vs `Juan Alonso`）；
  - `electron/mcp/domains/graph.cjs:318-319` 另有一份重复拷贝。
- **图谱视角现状**：`src/features/graph/graphPresentation.ts:25-31` 定义了 `paper`/`note`/`tag`/`category`/`reference` 五类节点，暂无 `institution` 聚合节点与视图。

#### 1.2 审查意见与设计校正（分三步、守住误合并红线）
1. **第一步（P1 首波，立竿见影）：修复 OpenAlex 机构回填 + ROR 持久化 + 存量批量补全**
   - 升级 `mapOpenAlexWork`：产出完整 `authorDetails`（`name`、`affiliation` 优先取 `institutions[].display_name` 拼接并回退 `raw_affiliation_strings`、`rorId` 取主机构 ROR ID、`orcid` 经 `safeNormalizeOrcid` 校验）；
   - 升级 `mergeMetadataResults`：改为**逐作者字段级合并**（先按 ORCID 对齐，再按规范化姓名/序位对齐，逐字段保留非空 `givenName`/`familyName`/`affiliation`/`rorId`/`orcid`）；
   - `authors` 表增加 `ror_id TEXT`（`ensureColumn`），支持规范化跨拼写机构聚合（如 `Stanford University` 与 `Dept. of Aeronautics and Astronautics, Stanford Univ.` 共享同一 ROR）；
   - 新增「批量补全作者机构/ROR」能力（桌面端复用现有 `runWithConcurrency` + 进度事件，跳过已有机构字段或支持强制刷新，写库走增量单篇更新不触碰 `rag_enabled`）。
2. **第二步（P1 核心，严防误合并陷阱）：确定性作者归一化 + 审核制 `author_aliases` 表**
   - **高风险警告**：严禁在 `normalizeAuthorKey` 中对缺少中间名/单字母首字母的姓名执行无条件模糊合并！对于高频中文拼音姓氏（如 `J. Wang` / `Jun Wang` / `Jian Wang`、`Y. Li` / `Yang Li`），自动按缩写合并会制造大量虚假跨课题组合著边，污染整张图谱。
   - **稳妥设计**：
     - 抽出共享模块 `src/shared/authorIdentity.cjs`（消除 `knowledgeGraphCommands.cjs` 与 `graph.cjs` 重复实现）：
       - **自动确定性层**：仅做 Unicode NFKD 去变音符（`José`→`Jose`）、连字符/标点清洗、`Last, First`→`First Last` 语序归一，以及**同 ORCID 强绑定合并**；
       - **候选建议层**：基于“同姓 + 首字母/中间名兼容 +（共享合作者或共享 ROR/机构加分）”产出疑似变体组（供桌面端弹窗或 MCP `get_library_graph_summary` 审阅）；
     - 新增 `author_aliases (alias_key TEXT PRIMARY KEY, canonical_key TEXT NOT NULL, canonical_name TEXT NOT NULL, canonical_orcid TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)` 表，只把**人工或 Agent 经用户确认**的别名映射落库，并在 `addCoAuthorEdges` 与 `get_paper_graph_neighbors` 中统一查询解析。
3. **第三步（P1/P2，依赖前两步数据就绪）：知识图谱「机构 / 课题组聚合视图」**
   - 在 `knowledgeGraphCommands.cjs` 与前端图谱新增 `perspective: 'institution'`（或独立聚合快照请求）：
     - 节点 = 机构/课题组（优先按 `authors.ror_id` 聚合，无 ROR 时按规范化机构名聚合；同时可选将用户 `组:<名称>` 标签识别为自定义课题组超节点）；
     - 边 = 跨机构合著论文数（`co_author_institution`）+ 跨机构内部互引权重（`cites_institution`），边说明列出代表性跨校合作论文与学者；
     - 严格复用 v0.6.5 已加固的 `graphLayoutHeadless.ts`（`layout: { name: 'preset' }`）、`isDegenerateGraphLayout` 防共线检测与范围切换重排策略；当库内绝大多数文献缺少机构信息时，在画布空态提供一键「通过 OpenAlex 回填作者机构」入口。

---

### A4（P1）：多行 Markdown 表格粘贴容错

#### 1.1 源码现状核查（发现双层缺口）
1. **共享 Markdown 解析器缺口（`src/shared/markdownToTiptap.cjs:159-183`）**：
   - `splitTableRow` 仅简单 `body.split('|')`，遇到转义管道符 `\|`、行内代码 `` `a | b` `` 或数学公式 `$|x|$` 会错误多切列；
   - 第 177 行 `if (!cells || cells.length !== tableHeader.length) break;` 要求**每一物理行独立凑齐全部列数**——一旦单元格内含硬换行（从聊天窗口/PDF 复制常见），该行因列数不足立刻触发 `break`，整张表从该行起全部退化为散落段落；
   - `inline()`（第 23–114 行）未处理 `<br>` / `<br/>` / `<br />`，单元格内换行标签会原样渲染成丑陋的字面字符 `<br>`。
2. **桌面编辑器粘贴层根本未接管 Markdown（关键发现！）**：
   - `package.json` 未引入 `@tiptap/markdown`；
   - `src/features/notes/NoteEditor.tsx:337-347` 的 `editorProps` 仅展开 `createTableCellEditorProps()` 与 `createImageEditorProps()`，其中 `src/features/notes/editor/images.ts:64-68` 的 `handlePaste` 只处理图片；
   - `src/features/notes/editor/toolbar.tsx:147-159` 的右键「粘贴」直接调用 `editor.commands.insertContent(text)`，也不会将 Markdown 表格解析为 Tiptap `table` 节点。

#### 1.2 审查意见与设计校正（两层联合修复）
1. **第一层：加固 `src/shared/markdownToTiptap.cjs`（一举覆盖 MCP 写入、Vault 导入与编辑器粘贴）**
   - 实现词法安全的 `splitTableCells(rowText)`：在扫描 `|` 时跳过转义 `\|`、反引号行内代码 `` `...` `` 与 `$...$` 行内公式；
   - 新增表格行预合并逻辑（仅在识别到合法“表头行 + `|---|---|` 分隔行”之后激活）：
     - 若当前行包含未闭合单元格（列数 `< headerCols`，且下一行非空、非标题/围栏代码/引用/分隔线、且合并后列数不超过 `headerCols`），则将续行以换行符折叠拼入当前缓冲行，直到凑齐 `headerCols` 或遇到闭合管道符；
     - 设置单行最大续行上限（如 12 行），防止缺少闭合符的损坏文本吞掉后续整段正文；
     - 对齐不严格的行做宽容补齐（缺列补空单元格；若某单元格文本里误含多余 `|` 导致超列，将超出部分安全并回末列或按规则容错，不直接断表）；
   - 单元格内容支持 `<br>` / `<br/>` / `<br />` 与续行折叠换行，转为合法 Tiptap `hardBreak`（或多 `paragraph`），同时保留粗体、公式、双链与锚点解析。
2. **第二层：新增桌面端克制型 Markdown 粘贴拦截器（`src/features/notes/editor/markdownPaste.ts`）**
   - 接入 `NoteEditor.tsx` 的 `editorProps.handlePaste`（排在图片粘贴之后）以及 `toolbar.tsx` 的 `pasteClipboardText`：
   - **严格防误伤守则**：
     - 剪贴板含 `data-pm-slice=`（编辑器内部复制）直接放行；
     - 剪贴板含有效 `text/html` 且其中已有 `<table>`（从网页/Excel/Word 复制的富文本表格）直接放行给 ProseMirror 原生表格解析；
     - 当前光标位于 `codeBlock` 内直接放行，绝不破坏代码粘贴；
     - 仅当纯文本 `text/plain` 命中**高置信度 Markdown 表格**（或后续可扩展的明确 GFM 块，首期建议先精准聚焦含表格分隔行的 Markdown 片段）时，调用 `parseMarkdownToTiptap` 生成 Tiptap JSON 内容并通过事务插入；保留 `Ctrl/Cmd + Shift + V` 纯文本粘贴绕过路径。

---

### A5（P2 → 建议提级 P1）：导入元数据卫生清洗

#### 1.1 源码现状核查（验证全部 3 项 + 发现 1 个线上筛选 Bug 与 2 处回归隐患）
1. **`year` 带 `.0`（确认且引发筛选 Bug）**：
   - `electron/shared/libraryDomain.cjs:210`（`year: meta.year ?? null`）、`applyPaperMetadataPatch:135`、`src/shared/zoteroItemMetadata.cjs:87, 104` 均未清洗浮点/日期型年份；
   - **`electron/backend/libraryQuery.cjs:107` 写法为 `p.year GLOB '[0-9][0-9][0-9][0-9]'`**，而 `libraryStore.cjs:215` 为 `/^\d{4}$/.test(paper.year)`。因此所有存为 `"2024.0"` 的文献在按年份范围筛选时**会被直接漏掉**！
2. **中文论文缺 `titleZh`（确认，但发现 2 处重复输出陷阱！）**：
   - `src/features/reader/useReaderLibraryActions.ts:1222-1251` 批量翻译标题时已将中文主标题镜像写入 `titleZh`，`src/features/literature/titleDisplay.ts:64` 也检查了 `translated && translated !== original`；
   - **但有 3 处代码未做 `titleZh !== title` 去重**：
     - `src/features/reader/chat/SelectedPapersScopePopover.tsx:193-200` 会把相同的中文 `title` 和 `titleZh` 上下**渲染两遍**；
     - `src/utils/bibtex.ts:313-318` 与 `electron/mcp/citationFormat.cjs:203-206` 会把相同的中文标题重复塞进 BibTeX 的 `note` / `titleaddon` 字段！
3. **`notes.paperId` 混用 `native-library:paper_...` 与裸 `paper_...`（确认根因）**：
   - 桌面阅读器 `src/features/reader/hooks/useReaderNotes.ts`（L311、348、411、686、864、929、975）写入的是 `currentDocument.workspaceId`（即 `native-library:<paperId>`），而 MCP `electron/mcp/domains/notes.cjs:322, 415` 写入的是 `canonicalPaperId`（裸 `<paperId>`）；`electron/backend/noteStore.cjs:747-755` 原样落库未归一。
   - 核查所有读取端（`noteSearch.cjs:69`、`useReaderNotes.ts:174, 293, 1142`、`documentReaderNotes.ts:32`、`NotesWorkspace.tsx:597`、`knowledgeGraphCommands.cjs:1335`）均已使用 `isSamePaperId` / `paperIdCandidates` / `normalizeNotePaperTarget` 兼容裸 ID。

#### 1.2 审查意见与落地方案
改动集中、确定性高、收益辐射 A2/B3/C1/C3，**建议从 P2 提级至 Phase 1 优先清理**：
1. **统一 `normalizePaperYear(value)`**：放入 `electron/backend/metadataValidation.cjs`（并在 `src/shared/zoteroItemMetadata.cjs` 对齐）：
   - 处理数字 `2024` / `2024.0`、字符串 `"2024.0"` / `"2024-05-01"` / `"2024年"` → 严格归一为 4 位整型年份串 `"2024"`（范围 `1000–2199`）；非法/空值归一为 `null`；
   - 接入 `buildImportedPaperRecord`、`applyPaperMetadataPatch`、`buildZoteroItemMetadata`；
   - 在 `libraryDatabaseStore.cjs` 增加一次幂等存量清洗（修正形如 `GLOB '[0-9][0-9][0-9][0-9].0'` 或带首尾空白的年份行）。
2. **中文标题安全镜像 `titleZh`（连带修补 3 处去重缺陷）**：
   - 在 `buildImportedPaperRecord` 中，当 `title` 判定为中文主标题（可复用与 `src/utils/languageDetect.ts` 一致的 CJK 比例规则）且未显式提供 `titleZh` 时，自动镜像 `titleZh = title`；
   - **必须同批次修补**：
     - `SelectedPapersScopePopover.tsx:196` 改为 `paper.titleZh && paper.titleZh.trim() !== paper.title.trim()`；
     - `src/utils/bibtex.ts:315` 与 `electron/mcp/citationFormat.cjs:204` 改为 `if (titleZh && titleZh !== text(paper.title))`。
3. **统一 `notes.paperId` / `linkedPaperId` / `anchors[].paperId` 为规范裸 ID**：
   - 在 `electron/backend/noteStore.cjs` 写入入口统一对 `paperId`、`linkedPaperId`、`linkedPaperIds` 与 `anchors[].paperId` 调用 `canonicalPaperId`（仅剥离 `native-library:` 前缀，原样保留 `standalone:`、`onboarding:`、`zotero-local:`、`global-notes`）；
   - 在 `noteStore.cjs` 启动维护中增加一次性幂等 SQL 迁移，清洗 `notes.paper_id`、`notes.linked_paper_id`、`note_paper_links.paper_id` 中的 `native-library:` 前缀（同时按 `paperId` 去重防主键冲突）；
   - 同步排查单测中对 `paperId === 'native-library:...'` 的旧断言并更新至规范口径。

---

## 2. B 类：MCP 工具层（面向 AI Agent 批量治理与深度研究）逐条审查

### B1（P0）：暴露 RAG 开关 `set_papers_rag_enabled`（及 `update_paper.ragEnabled`）

#### 2.1 源码现状核查（重要基线校正）
- **已完成部分**：
  - 在 `v0.6.5`（提交 `9087c03`）中，单篇 `update_paper.ragEnabled` 与底层批量事务方法 `applyPaperChanges`（`libraryDatabaseStore.cjs:1220-1235`）均已上线；
  - 在 `v0.6.6`（提交 `981b1fa`）中，`update_paper(ragEnabled: false)` 与桌面端 `library_set_rag_membership` 已统一升级为**无损暂停（保留已有向量索引、重新设为 `true` 立即恢复检索，并同步在图谱语义边/`get_library_overview`/`get_paper_brief`/`get_paper_outline`/`search_knowledge_base` 等全链路排除 `rag_enabled = 0` 文献）**，而物理删除单篇索引已独立拆为桌面端 `library_clear_paper_rag_index`（`ragMembership.cjs` `clearPaperRagIndex`）。
- **真正剩余缺口**：缺少批量切换成员资格的 MCP 工具 `set_papers_rag_enabled`（若后续 Agent 确有“批量物理清除已排除文献的磁盘向量索引”需求，应单独作为破坏性工具规划，绝不混入 `set_papers_rag_enabled`）。

#### 2.2 落地方案
- 新增 MCP 写入工具 `set_papers_rag_enabled`（`annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }`）：
  - Schema 对齐 `set_paper_categories`：`{ paperIds: string[] (1–200), ragEnabled: boolean, expectedUpdatedAt?: number | Record<string, number>, allowWhileAppRunning?: boolean }`；
  - 复用 `readExpectedVersions(expectedUpdatedAt, ids)` 与 `store.applyPaperChanges`（单事务原子提交，任一版本不匹配整批回滚返回 `PAPER_CONFLICT`）；
  - 严格对齐 `v0.6.6` 语义：**不调用 `removeRagIndexes`**（仅切换 `papers.rag_enabled` 暂停/恢复检索参与，保留已有索引与 PDF/MinerU/笔记），事务提交后发一次 `service.markExternalWrite('library')`；
  - 返回 `{ updated: [{ id, title, ragEnabled, updatedAt }], total }`。

---

### B2（P0）：批量增量改元数据 `batch_update_papers`

#### 2.1 源码现状核查
- `electron/mcp/domains/papersWrite.cjs` 仅有单篇 `updatePaper`（L244）和批量分类 `setPaperCategories`（L305），无批量元数据工具；
- `electron/shared/libraryDomain.cjs:155-158` 中 `tags` 仅支持整体数组替换，每次给文献加 1 个标签必须先 `get_paper_details` 再全量拼回，215 篇需要 430 次串行读/写交互。

#### 2.2 审查意见与落地方案
- **新增 `batch_update_papers`**（`annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }`）：
  - Schema：
    ```json
    {
      "items": [
        {
          "paperId": "string (required)",
          "expectedUpdatedAt": "number (required when allowWhileAppRunning=true)",
          "addTags": ["string"],
          "removeTags": ["string"],
          "patch": { "...同 update_paper 白名单（含 ragEnabled 及 A2 的 tier）..." }
        }
      ],
      "allowWhileAppRunning": false
    }
    ```
  - **容量与合法性约束**：
    - `items` 限制 1–200 条，且同批内 `paperId` 经 `canonicalPaperId` 去重后不允许重复（防同篇二次覆盖版本语义混乱）；
    - 每条至少包含 `addTags`、`removeTags` 或非空 `patch` 之一；
    - 同一条目中 `addTags`/`removeTags` 与 `patch.tags` **互斥**（显式报错拒绝，避免歧义）；
    - `addTags` / `removeTags` 统一按 `name.trim().toLowerCase()` 大小写不敏感去重/移除（对齐 `libraryStore.cjs:160-166` 的 `normalizeTag` 哈希口径），保留已有标签原始大小写；
  - **原子事务与副作用收敛**：
    - 前置验证全部 item 的字段白名单与类型（BCP 47 `language`、ORCID、year、`tier` 等），全部通过后再进入 `store.applyPaperChanges` 单一 SQLite 事务；任一 `PAPER_CONFLICT` 或未知文献整批回滚并指出冲突 `paperId` 与最新 `updatedAt`；
    - 批内 `patch.ragEnabled` 统一在 `applyPaperChanges` 事务内更新（保留已有索引不删除），提交后仅发一次 `service.markExternalWrite('library')`。
- **对称增强单篇 `update_paper`**：顺带在 `update_paper` 中也支持可选 `addTags` / `removeTags`（同样与 `tags` 互斥），保证单篇与批量接口语义完全一致。

---

### B3（P1）：增强 `search_papers` 返回字段与过滤维度

#### 2.1 源码现状核查（重要事实核查）
逐行核对 `electron/mcp/domains/papers.cjs:20-228`：
- **已实现（原建议误判为缺失）**：`ragEnabled` 过滤参数已在 `papers.cjs:29, 108-114` 与 `mcpTools.cjs` 完整支持。
- **确认缺失**：
  1. 返回字段（L200–216）确实缺少 `categoryIds`、`affiliations`、`referenceCount`、译版状态（以及 A2 新增的 `tier`）；
  2. `limit`（L44）硬上限仅 50（默认 10）；
  3. 过滤条件缺少 `itemType`、`missingFields`、多标签 AND / NOT、`tier`；
  4. `ORDER BY`（L138–144）缺少 `, p.id ASC` 确定性次级排序，跨页翻页遇到同年份/同 `sort_order` 时可能出现重复或漏项；返回体也缺少 `nextOffset`（与 `list_qa_sessions` 不统一）。

#### 2.2 审查意见与落地方案
1. **返回项补全与命名对齐**：
   - 每篇补上：`categoryIds: string[]`（从 `paper_categories` 批量 IN 查询）、`affiliations: string[]`（从 `authors.affiliation` 去重提取，保持响应紧凑）、`referenceCount: number`（从 `paper_references` 批量 `GROUP BY paper_id` 计数）、`hasTranslatedPdf: boolean`（查 `attachments` 中 `kind = 'translated-pdf' AND missing = 0`，**命名对齐 `libraryQuery.cjs:121`，避免用歧义的 `hasTranslation`**），A2 落地后同步返回 `tier`；
   - 所有批量子查询仅针对当前分页命中的 `paperIds`（最多 200 篇），无 N+1 查询开销。
2. **过滤维度补全**：
   - 新增 `itemType`（支持单个字符串或字符串数组，过滤 `p.item_type`）；
   - 新增 `tags: string[]`、`tagMatchMode: 'any' | 'all'`（默认 `'all'` 或兼容单 `tag`）与 `excludeTags: string[]`；
   - 新增 `tier` / `tiers`（与 A2 联动）；
   - 新增 `missingFields: Array<'doi' | 'abstract' | 'year' | 'publication' | 'authors' | 'affiliation' | 'titleZh' | 'category' | 'references' | 'pdf'>` + `missingMode?: 'any' | 'all'`（默认 `'any'`，任一字段缺失即命中，直接服务批量元数据审计）。
3. **分页策略校正**：
   - 将 `limit` 上限从 50 放宽至 **200**（默认保持 10 兼容旧调用）；
   - 在 `ORDER BY` 全部 4 个排序分支统一追加 `, p.id ASC` 保证分页稳定；
   - 返回体补齐 `nextOffset: hasMore ? safeOffset + papers.length : null`（统一与 `list_qa_sessions` / `list_paper_references` 一致），无需另造不透明 cursor 增加协议负担。

---

### B4（P1）：全局图谱分析与自定义边 `get_library_graph_summary` + `manage_graph_relation`

#### 2.1 源码现状核查
- `electron/mcp/domains/graph.cjs` 仅提供 `list_paper_references` 与 `get_paper_graph_neighbors`；
- 桌面后端 `electron/backend/knowledgeGraphCommands.cjs:1725-1812` 已完整实现自定义关系 JSON 存储（`paperquay-knowledge-graph-relations.json`）、长度校验（`label <= 80`, `description <= 2000`）、防重复校验与防 `ai_suggested` 守卫；`backupSources.cjs:448` 已备份该文件，`graphSnapshotCache.cjs:130` 已将其 mtime/size 纳入缓存失效键。

#### 2.2 审查意见与落地方案（关键架构拆解）
1. **读写工具严格分离（遵守 MCP `readOnlyHint` 契约）**：
   - **只读工具 1：`get_library_graph_summary`**（`readOnlyHint: true`）：
     - 参数：`topN`（默认 15，上限 50）、`includeCitationHubs`（默认 true）、`includeAuthorVariants`（默认 true）、`includeTagCooccurrence`（默认 true）、`includeInstitutions`（默认 true）、`includeCommunities`（默认 false，按需计算降耗时）、`includeIsolated`（默认 true）；
     - 复用 `knowledgeGraphCommands.cjs` 的 `buildLocalPaperReferenceIndex` + `findReferencedPaper` 计算全库内部引文入度/出度 Top-N 枢纽（如高被引奠基文献）；
     - 复用 A3 的共享 `authorIdentity.cjs` 候选聚类输出疑似同一作者变体组（含每变体的论文数与样本 `paperId`）；
     - 输出热门共现标签对、机构频次与跨校合著对、孤立论文列表、自定义关系总数与按 `label` 分布统计；若附带语义覆盖统计，严格沿用 `v0.6.6`（`981b1fa`）口径，仅统计 `rag_enabled != 0` 的有效检索覆盖率（引文/合著/机构图谱仍覆盖全库文献）。
   - **只读工具 2：`list_graph_relations`**（`readOnlyHint: true`）：
     - 参数：`nodeId?`（按单节点过滤）、`label?`、`limit`（默认 50，上限 200）、`offset`；
     - 复用 `listCustomRelations(appPaths, { readOnly: true })` 返回现有自定义边列表及每条的 `id`、`source`、`target`、`label`、`description`、`weight`、`updatedAt`（供写前拿版本令牌）。
   - **写入工具：`manage_graph_relation`**（`readOnlyHint: false`）：
     - 支持 `action: 'create' | 'batch_create' | 'update' | 'delete'`（**支持 `batch_create` 一次最多 100 条**，避免学术谱系建图重演逐条调用瓶颈）；
     - **节点 ID 标准化与存在性校验**：接受 `paper:<id>`、`note:<id>` 或裸 `paper_xxx`（自动补齐 `paper:`），并在写前分别查 `libraryDb`/`notesDb` 确认两端节点真实存在（防止悬空边）；
     - **并发与乐观锁护栏**：
       - 走标准 `service.assertWritable(allowWhileAppRunning)` 与进程内写串行队列；
       - `update` / `delete` 在并行写模式下强制校验 `expectedUpdatedAt === existing.updatedAt`，不匹配返回 `GRAPH_RELATION_CONFLICT`；
       - `writeRelationStore` 确认走临时文件 + 原子替换写入，防止半写损坏 JSON；
       - 写入后触发 `service.markExternalWrite('library')`（或扩展 `externalWriteWatch.cjs` 支持 `'graph'` scope），使运行中的桌面端收到外部写事件并刷新 `KnowledgeGraphWorkspace`（缓存层 `graphSnapshotCache.cjs:130` 已监控该文件 mtime/size，会自动失效重算）。

---

### B5（P2）：问答沉淀直通车 `create_note` 支持 `fromQaSessionId` / 结构化 `anchors[]`

#### 2.1 源码现状核查
- `electron/mcp/domains/notes.cjs:295-352` 的 `createNote` 仅接受纯文本/Markdown `content`，不支持 `anchors`、`fromQaSessionId` 或 `contentJson`；
- 底层 `electron/backend/noteStore.cjs:348-411, 765-767, 813-817` **已经支持**持久化 `anchors`、`ai_chat_id`、`ai_chat_message_ids`；
- 前端 `src/features/reader/readerQaNote.ts:10-68` 已实现完整的 `buildQaNoteContent`（将 QA `citations` 转为 `NoteAnchor` + `noteAnchorBlock` + 行内 `noteAnchorLink`）。

#### 2.2 审查意见与落地方案
1. **抽取共享锚点块构造模块**：将 `noteAnchorBlockFromAnchor`（现位于 `src/features/notes/noteUtils.ts:246`）与 citation-to-anchor 转换逻辑抽至 `src/shared/noteAnchorBlocks.cjs`，让桌面端与 MCP 共用同一套 Tiptap `noteAnchorBlock` JSON 结构，避免前后端字段漂移。
2. **扩展 `create_note` 参数与服务端防幻觉校验**：
   - 新增可选入参：
     - `anchors?: Array<{ paperId: string; blockId?: string; pageNumber?: number; pageIndex?: number; excerpt?: string; label?: string }>`（最多 50 条）；
     - `fromQaSessionId?: string`（与可选 `qaMessageIds?: string[]` 配合使用，未传 `qaMessageIds` 时取该会话全部含引用的 assistant 消息）。
   - **严格 `blockId` 校验与非 MinerU 降级策略**：
     - 对每条传入的 `anchor`，先校验 `paperId` 存在于文库；
     - 若携带 `blockId`：通过 `electron/mcp/domains/mineru.cjs` 的 `loadNormalizedMineruBlocks`（以及 `rag_chunks` 回退查询）验证该 `blockId` 在目标文献中真实存在，并用真实块元信息校准 `pageIndex`、`sourceTitle` 与兜底 `excerpt`；若 `blockId` 不存在，**拒绝写入并返回 `INVALID_ANCHOR_BLOCK`**，杜绝 Agent 幻觉伪造锚点；
     - 若文献尚未经 MinerU 解析且未传 `blockId`，要求至少提供合法 `pageNumber >= 1`（或 `pageIndex >= 0`）与非空 `excerpt`，生成 `source: 'pdf'` 的页级锚点，不卡死纯 PDF 文献沉淀。
   - **`fromQaSessionId` 联动行为**：
     - 校验 QA 会话存在后，自动把 `aiChatId = fromQaSessionId` 与实际引用的 `aiChatMessageIds` 写入 `notes` 表；
     - 若调用方未显式传 `anchors`，自动从选定 QA 消息的 `citations_json` 提取已定位引用作为 `anchors`；
     - 将 `content`（Agent 提炼的 `paper-card`/`qa` Markdown）经 `parseMarkdownToTiptap` 解析后，把已校验的 `anchors` 渲染为合法 `noteAnchorBlock` 节点追加至证据锚点区（若正文中已含 `[label](paperquay://anchor/<id>)` 则自动绑定对应 `noteAnchorLink`），严格遵守 Notes Charter「提炼自由、原文锚点快照保真」红线。
3. **协同增强 `list_qa_sessions`（直接服务 C3）**：
   - 在 `electron/mcp/domains/qaSessions.cjs` 中增加只读过滤 `minMessageCount?: number` 与 `undistilledOnly?: boolean`；
   - 返回项补齐 `distilledNoteIds: string[]`（关联查询 `notes` 表中 `deleted_at IS NULL AND ai_chat_id = session.id`）以及 `paperHasCardNote: boolean`（查 `paper_id = session.paperId AND page_kind = 'paper-card'`）。

---

## 3. C 类：Skills 工作流层逐条审查

> **全局硬约束（源自 `tests/skillsContract.test.mjs`）**：
> 1. `skills/paperquay-*` 下任何 `.md`/`.yaml` 中用反引号引用的工具名、参数名、Resource URI、Prompt 名必须**已在 `electron/mcp/mcpTools.cjs` 注册**，否则合同单测直接失败；
> 2. `SKILL.md` 入口须遵守行数上限（`paperquay-research-workflow` ≤ 95 行，其余 ≤ 120 行），详尽规则与模板必须下沉至 `references/*.md`（渐进披露），禁止泄漏 `docs/...md` 仓内相对路径；
> 3. **硬依赖顺序**：引用新 MCP 工具名的 Skill 更新必须与对应 B 类工具**同批或滞后落地**，并在变更后通过 `node --test tests/skillsContract.test.mjs` 与 `npm run skills:check`。

### C1：`paperquay-library-manage` 增加「质量分档与 RAG 净度治理」标准流程
- **审查结论**：**采纳（Phase 1 收口同步落地）**。
- **具体落地设计**：
  - 保持 `skills/paperquay-library-manage/SKILL.md` 精炼（约 30–45 行），新增一条默认分工护栏：**Zotero 负责全量学科归档，PaperQuay 负责工作台质量分层与 RAG 净度**；并在流程节增加 `references/tiering-and-rag-hygiene.md` 渐进披露入口与新工具名（`set_papers_rag_enabled`、`batch_update_papers`）；
  - 新建 `skills/paperquay-library-manage/references/tiering-and-rag-hygiene.md`，固化四步治理 SOP：
    1. **全库盘点**：用 `get_library_overview`、`list_categories`、`search_papers` 摸清存量体裁、缺字段项与当前 RAG 占比；
    2. **半自动分档启发式**：结合期刊/会议级别 + **库内引文枢纽豁免**（普通期刊但被库内多篇核心论文引用的关键文献豁免降档）+ 体裁规则（教材/专著/样刊/标准手册默认移出 RAG，归 `ref`/`archive`）；
    3. **预览拍板门禁**：输出分档建议表（含 RAG 移出清单、枢纽豁免理由与例外项），必须等用户确认拍板后再写库；
    4. **批量闭环与回读核验**：经 `batch_update_papers` 与 `set_papers_rag_enabled` 一次落地，回读统计前后 RAG 篇数变化并报告跳过/冲突项。

### C2：新增「课题组与学术谱系建图」工作流
- **审查结论**：**采纳，且裁定并入 `paperquay-research-workflow` 作为第 7 条路由 `lineage-graph`（不新建独立顶层 Skill）**。
- **架构裁定依据**：
  - `paperquay-research-workflow` 已经是多阶段科研路由器（`manifest.yaml` + `references/*.md` + 6 个 MCP Prompts），新增路由只给主入口多加 1 行表格，不增加每个对话的常驻 Skill 描述负担，并自动受 `tests/skillsContract.test.mjs` 路由完整性检查保护。
- **具体落地设计（Phase 3 随 B4 同步落地）**：
  - 在 `electron/mcp/prompts.cjs` 注册新 Prompt `paperquay_lineage_graph`；
  - 在 `skills/paperquay-research-workflow/manifest.yaml` 新增 `lineage-graph` 路由（关联 `get_library_graph_summary`、`list_graph_relations`、`manage_graph_relation`、`get_paper_graph_neighbors`、`batch_update_papers`、`search_notes`、`create_note`、`update_note` 等工具）；
  - 新建 `skills/paperquay-research-workflow/references/lineage-graph-workflow.md`，固化已验证的四步法：
    1. **枢纽与社区挖掘**：调用 `get_library_graph_summary` 获取内部引文 Top-N 枢纽、机构/合著团簇与孤立点；
    2. **作者变体审计**：核对疑似作者变体（严禁未确认合并常见姓氏），形成归并清单交用户确认；
    3. **谱系结构化落库**：批量补齐 `组:/题:` 标签（`batch_update_papers`）并写入「方法继承」「实验验证」「同课题组」等带证据说明的自定义图谱边（`manage_graph_relation`）；
    4. **索引页与总览回链**：生成或刷新 `pageKind: "index"` 的学术谱系笔记，仅用 `[[双链]]` 组织脉络并增量回链至 `overview`（严守 Notes Charter 锚点保真）。

### C3：`paperquay-notes` 增加「QA 定期蒸馏与总览保鲜」流程
- **审查结论**：**采纳（Phase 4 随 B5 落地完整版；若需提前使用，也可在 Phase 1 先发布仅用现有 `list_qa_sessions`/`get_qa_session`/`search_notes` 的初版 SOP）**。
- **具体落地设计**：
  - 在 `skills/paperquay-notes/SKILL.md` 补充 `list_qa_sessions`、`get_qa_session` 与「QA 蒸馏巡检」触发入口，指向 `references/qa-distill-and-overview-refresh.md`；
  - 新建 `skills/paperquay-notes/references/qa-distill-and-overview-refresh.md`，固化四步保鲜 SOP：
    1. **轻量巡检**：调用 `list_qa_sessions` 筛出 `messageCount >= 4` 且尚无 `paper-card` / `distilledNoteIds` 为空的高密度会话；
    2. **候选蒸馏清单确认**：按文献/主题汇总讨论核心与消息轮次，由用户勾选要沉淀的会话；
    3. **无损溯源沉淀**：通过 `get_qa_session` 读出完整讨论与 `citations`，提炼成符合 Notes Charter 的 `paper-card` 或 `qa` 笔记，并通过 `create_note(fromQaSessionId, anchors)` 自动带入经校验的 `noteAnchorBlock` 原文锚点；
    4. **总览与日志保鲜**：基于 `get_note` 的 `contentJson` 增量更新 `overview` 导航与 `log` 灵感关联（不覆盖已有锚点，不破坏手工编辑）。

---

## 4. 分阶段实施路线图与依赖关系

按「先清数据与批量写卡点 → 再建工作台分级视图与编辑器容错 → 再补学术谱系/机构图谱 → 最后闭合 QA 无损沉淀」顺序分为 4 个清晰可独立验收的阶段：

```mermaid
flowchart LR
  P1["Phase 1 (P0/P1)\nA5 元数据卫生 + A1 分类默认 RAG\nB1 批量 RAG + B2 批量更新 + B3 增强检索\nC1 分档与净度治理 Skill"]
  P2["Phase 2 (P0/P1)\nA2 一等公民 tier + AND/NOT 筛选\nA2 保存式动态视图 + QA RAG Scope\nA4 多行 Markdown 表格粘贴容错"]
  P3["Phase 3 (P1)\nA3 OpenAlex 机构/ROR 回填\nA3 确定性作者归一 + author_aliases\nB4 全局图谱汇总 + 自定义边 MCP\nC2 学术谱系路由 + A3 机构图谱视图"]
  P4["Phase 4 (P2)\nB5 create_note 锚点与 QA 直转\nlist_qa_sessions 未蒸馏追踪\nC3 QA 定期蒸馏与总览保鲜 Skill"]

  P1 --> P2
  P1 --> P3
  P2 --> P4
  P3 --> P4
```

### Phase 1：基础卫生与批量治理闭环（最高 ROI，优先交付）
- **范围**：**A5**（提级）+ **A1** + **B1（批量 `set_papers_rag_enabled`）** + **B2** + **B3** + **C1**。
- **核心改动模块**：
  - 数据层与校验：`electron/backend/metadataValidation.cjs`、`electron/shared/libraryDomain.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/libraryCategories.cjs`、`electron/backend/libraryCommands.cjs`、`electron/backend/noteStore.cjs`、`src/shared/zoteroItemMetadata.cjs`；
  - 桌面端 UI：`src/features/literature/components/LiteratureCategorySidebar.tsx`、`src/features/literature/LiteratureLibraryView.tsx`、`src/features/reader/chat/SelectedPapersScopePopover.tsx`、`src/utils/bibtex.ts`；
  - MCP 与打包：`electron/mcp/mcpTools.cjs`、`electron/mcp/domains/papers.cjs`、`electron/mcp/domains/papersWrite.cjs`、`electron/mcp/citationFormat.cjs`、`docs/MCP_AGENT_INTEGRATION.md`、`packaging/mcp/`；
  - Skills：`skills/paperquay-library-manage/SKILL.md` + `references/tiering-and-rag-hygiene.md`。
- **可观测验收标准**：
  1. 导入 `"2024.0"` 年份被规范为 `"2024"` 且能被 `yearFrom`/`yearTo` 命中；存量 `.0` 年份与 `notes.paper_id` 的 `native-library:` 前缀在启动迁移中幂等清零；
  2. 中文标题自动镜像 `titleZh`，且 `SelectedPapersScopePopover` 与 BibTeX 导出不出现双份重复中文标题；
  3. 右键分类可设「仅存档不入 RAG」并一键递归移出/加入该分类文献 RAG；向该分类导入新 PDF 默认 `rag_enabled = 0`；
  4. MCP 单次调用 `set_papers_rag_enabled` / `batch_update_papers` 可无损批量更新 100+ 篇标签（`addTags`/`removeTags`）与 RAG 状态；`search_papers` 返回 `categoryIds`/`affiliations`/`referenceCount`/`hasTranslatedPdf` 并支持 `itemType`/`missingFields`/`limit <= 200`；
  5. `npm run lint`、`npm run build`、`npm test`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`node --test tests/skillsContract.test.mjs`、`npm run skills:check` 全绿。

### Phase 2：质量分层、保存式动态视图与 Markdown 表格粘贴
- **范围**：**A2（`papers.tier` + 多标签 AND/NOT + `saved_views` 表 + QA RAG Scope 接入）** + **A4（共享解析器 + 桌面端表格粘贴拦截）**。
- **核心改动模块**：
  - 分层与视图：`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/paperMetadataFields.cjs`、`electron/backend/libraryQuery.cjs`、`electron/backend/libraryStore.cjs`、`electron/backend/libraryCommands.cjs`、`electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs`、`electron/mcp/domains/papers.cjs`、`electron/mcp/domains/papersWrite.cjs`；
  - 文库与 QA 范围 UI：`src/features/literature/libraryFilters.ts`、`src/features/literature/components/LiteratureFilterPopover.tsx`、`src/features/literature/components/LiteratureCategorySidebar.tsx`、`src/features/literature/components/LiteraturePaperRow.tsx`、`src/features/literature/details/PaperEditForm.tsx`、`src/features/reader/chat/SelectedPapersScopePopover.tsx`；
  - 表格解析与粘贴：`src/shared/markdownToTiptap.cjs`、`src/features/notes/editor/markdownPaste.ts`、`src/features/notes/NoteEditor.tsx`、`src/features/notes/editor/toolbar.tsx`。
- **可观测验收标准**：
  1. `tier`（`T1`/`T2`/`T3`/`ref`/`archive`/`null`）前后端与 MCP 全链路可读写、可筛选、可与 `tags` AND/NOT 组合；
  2. 保存动态视图重启与 `.pqbackup` 备份恢复后完整保留；在侧边栏 QA 选择该视图后自动载入其当前命中且 `rag_enabled = 1` 的文献集合；
  3. 粘贴含跨行单元格、`<br>`、转义 `\|` 与行内代码 `` `a|b` `` 的 Markdown 表格到桌面笔记或经 MCP `create_note` 写入，均完整还原为单一 Tiptap 表格；在 `codeBlock` 中粘贴或粘贴普通纯文本/富文本表格均不被误拦截；
  4. 新增 UI 同步通过 `tests/uiContrast.test.ts`、`tests/uiDesignTokens.test.ts`、`tests/windowMinWidth.test.mjs` 与 `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`。

### Phase 3：机构/ROR 回填、作者别名、全局图谱 MCP 与机构图谱视图
- **范围**：**A3（全三步）** + **B4** + **C2**。
- **核心改动模块**：
  - 元数据与作者归一：`electron/backend/libraryMetadata.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`src/shared/authorIdentity.cjs`；
  - 图谱引擎与缓存：`electron/backend/knowledgeGraphCommands.cjs`、`electron/backend/externalWriteWatch.cjs`、`src/features/graph/KnowledgeGraphWorkspace.tsx`、`src/features/graph/GraphSidebar.tsx`、`src/features/graph/graphPresentation.ts`；
  - MCP 与 Prompt：`electron/mcp/domains/graph.cjs`、`electron/mcp/mcpTools.cjs`、`electron/mcp/prompts.cjs`、`packaging/mcp/`；
  - Skills：`skills/paperquay-research-workflow/SKILL.md`、`manifest.yaml`、`references/lineage-graph-workflow.md`。
- **可观测验收标准**：
  1. `lookup_literature_metadata` 通过 OpenAlex 成功提取并逐作者合并 `affiliation`、`rorId`、`orcid`，批处理命令可为存量缺机构文献无损回填；
  2. 确定性作者归一化合并重音/语序变体，但不误合并 `J. Wang` 类常见姓氏缩写；经确认写入 `author_aliases` 后，合著边与 `get_paper_graph_neighbors` 自动连通；
  3. MCP `get_library_graph_summary` 正确返回库内 Top-N 引文枢纽、疑似作者变体、机构统计与孤立节点；`list_graph_relations` / `manage_graph_relation`（含 `batch_create`）遵守写护栏与乐观锁，写后桌面图谱热刷新可见新边；
  4. 桌面知识图谱切换至「机构 / 课题组视角」正常二维展开（通过 `isDegenerateGraphLayout` 回归测试），展示跨校合著与互引边。

### Phase 4：QA 无损锚点沉淀与定期巡检保鲜
- **范围**：**B5** + **C3**。
- **核心改动模块**：
  - 共享锚点构造：`src/shared/noteAnchorBlocks.cjs`、`src/features/notes/noteUtils.ts`、`src/features/reader/readerQaNote.ts`；
  - MCP 笔记与 QA：`electron/mcp/domains/notes.cjs`、`electron/mcp/domains/qaSessions.cjs`、`electron/mcp/mcpTools.cjs`、`packaging/mcp/`；
  - Skills：`skills/paperquay-notes/SKILL.md`、`references/qa-distill-and-overview-refresh.md`。
- **可观测验收标准**：
  1. `create_note` 传真实 MinerU `blockId` 生成可点击跳转原块的 `noteAnchorBlock`；传不存在的 `blockId` 返回 `INVALID_ANCHOR_BLOCK` 拒绝写入；无 MinerU 解析的文献支持合法页级锚点降级；
  2. `create_note` 传 `fromQaSessionId` 自动写入 `ai_chat_id` 并带入会话引用锚点；
  3. `list_qa_sessions({ minMessageCount: 4, undistilledOnly: true })` 准确识别未沉淀的高密度会话，沉淀后即刻从待蒸馏清单消失；
  4. 全量门禁（`lint`、`build`、`test`、`mcp:bundle`、`mcp-doctor --ci`、`skillsContract`、`skills:check`、`git diff --check`）绿灯通过。

---

## 5. 共性约束、风险清单与待拍板决策

### 5.1 仓库级工程不变式（各阶段均须遵守）
1. **数据不变式**：所有文献写入维持 `UPSERT`（禁用 `INSERT OR REPLACE`）；保持 `savePaper`/`store.save` 不覆盖 `papers.rag_enabled`；所有含 `paperquay://anchor/<id>` 的笔记写入必须保真锚点。
2. **类型检查**：`electron/` + `bin/` + `src/shared/` 必须保持 100% `checkJs` 覆盖（`tests/checkjsAllowlist.test.mjs`），新增 `.cjs` 模块须自带完整 JSDoc 类型标注。
3. **备份与恢复兼容**：新增表（`saved_views`、`author_aliases`）与新增列（`categories.default_rag_enabled`、`papers.tier`、`authors.ror_id`）全部位于 `paperquay-library.sqlite`，随整库快照自动进入 `.pqbackup`；恢复旧版备份后打开库时由幂等 `CREATE TABLE IF NOT EXISTS` 与 `ensureColumn` 自动升级。
4. **文档与工具包同步**：凡新增/变更 MCP 工具，必须同步更新 `docs/MCP_AGENT_INTEGRATION.md`、重建 `packaging/mcp/` 并通过 `node scripts/mcp-doctor.cjs --ci`；所有本地测试与桌面烟测严格使用隔离 `--user-data-dir`，不触碰 `%APPDATA%\PaperQuay`。

### 5.2 待你确认的 4 项产品决策（开工前拍板即可）

| 决策项 | 默认推荐方案 | 备选方案 | 影响范围 |
| :--- | :--- | :--- | :--- |
| **D1. `papers.tier` 枚举集合** | 固定 5 档：`T1` / `T2` / `T3` / `ref` / `archive`（可为 `null` 未分档） | 仅 3 档 `T1`/`T2`/`T3`，用标签承载 `ref`/`archive` | Phase 2（A2 / B2 / B3 / C1） |
| **D2. 分类右键一键移出/加入 RAG 的范围与反馈** | 含当前分类及其全部子分类；对齐 `v0.6.6` 无损直切 + toast 回显受影响篇数及跨分类共享提示 | 仅作用于直接挂在当前分类下的文献（不含子分类），或对跨分类文献强制弹窗二次确认 | Phase 1（A1） |
| **D3. C2 学术谱系工作流归属** | 并入 `paperquay-research-workflow` 作为 `lineage-graph` 路由 + MCP Prompt | 独立新建第 6 个顶层 Skill `paperquay-lineage-graph` | Phase 3（C2） |
| **D4. `batch_update_papers` 冲突处理策略** | 默认整批原子事务（任一 `PAPER_CONFLICT` 整批回滚并列出冲突 ID 与最新版本号） | 逐篇尽力提交，返回 `succeeded[]` + `failed[]` 部分成功报告 | Phase 1（B2） |
