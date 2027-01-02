# PaperQuay 长文档导览旧索引结构树恢复与前置防御实施方案（方案 A / 方案 I）

> **文档状态**：**全量定稿（模块 1–5 Round 2 PASS + 模块 6（32 并发）Round 3/4 PASS + 模块 7 Round 4 PASS，待授权进入实施）**。尚未修改任何业务源码，待最终确认后按 7 批顺序实施。
>
> **创建日期**：2027-01-02
>
> **问题定位与目标**：
> 1. **功能缺陷修复（模块 1–5）**：已建好本地 RAG 索引的存量文献（如 `paper_mt4h6f7b_a873e978`）在右侧栏点击「生成长文档导览 / 章节卡片」时，估算卡片显示 `0 / 0`、Token `~0`、调用次数 `0` 却允许点击「确认并开始生成」，随后报错 `OVERVIEW_NO_OUTLINE_NODES` 并在 `rag_documents` 写入 `page_count=0, heading_count=0, overview_status='error'` 脏占位记录。
> 2. **更高并发与效率优化（模块 6）**：将并发上限开放至 **`1–32`**（默认 `3` 稳妥起步，配合慢启动平滑派发与 AIMD 自适应退避）、消除层级全局同步屏障、合并热路径 SQLite/Worker 写入并补齐低推理强度与 `maxOutputTokens` 预算控制。
> 3. **章节卡片划分准确度与有效性优化（模块 7）**：修复实测中发现的 IEEE/AIAA 论文编号层级倒挂（`III. > B. > 1. > C.`）、长书千级碎片节点（单书高达 2,676 节点 / 359 个 `<120 token` 微节）、空分片套娃标题（`chunk_count = 0`）及冗余单子父汇总问题，在保持底层 `rag_nodes` 精确目录导航的同时，引入导览卡片规划层、规划输入指纹与显式刷新命令，让每张章节卡片更准确、更凝练、更具阅读价值。
>
> **方案定位**：**已有索引的派生结构恢复 + 长文档导览前置防御 + 最高 32 并发流水线加速 + 章节卡片精准划分**。**结构恢复与费用估算全程零 Embedding 费用、零 LLM 费用、不修改既有分块正文/向量与知识库成员资格**（用户确认后实际生成章节摘要与全文导览仍按正常模型配置计费），将估算、生成、后台维护严格划分为「只读预览 / 受保护按需物化 / 有界后台补齐」三层职责。
>
> **协作评审记录**：
> - Round 1：Codex（`auto/gpt-6.3-astra`，`reasoningEffort: medium`）完成模块 1–5 源码与契约只读审阅，检出 5 项 P0 架构风险与若干边界问题，已全部吸收。
> - Round 2：Codex 对模块 1–5 给出有条件通过（2 项 P0 + 4 项 P1），均已定点合入达到 **Round 2 PASS**。
> - Round 3：Codex 对模块 6 给出有条件通过（4 项 P0 + 5 项 P1），均已逐条合入达到 **Round 3 PASS**。
> - Round 4：Codex 对 **32 并发升级 + 模块 7** 给出有条件通过（4 项 P0 + 5 项 P1 + D15–D24 验收标准），已全部逐条合入达到 **Round 4 PASS** 签收条件。

---

## 一、问题根因与本机库实测基线

### 1.1 四层串联根因

1. **历史存量索引缺少 `rag_documents` / `rag_nodes` 结构树（主根因）**
   - `ensureLongDocStructureSchema`（`electron/backend/rag/schema.cjs:300`）升级建表时仅创建空表，未像 `backfillDocumentVectors`（`electron/backend/rag/indexing.cjs:636`）那样回填存量 `rag_chunks`。
   - `upsertDocumentStructure`（`electron/backend/rag/indexing.cjs:1238`）只在重新建索引时调用；但 v0.11 未升级 `MINERU_RAG_EXTRACTOR_VERSION`（仍为 `'mineru-chunks-v7'`，`src/shared/ragIndexVersions.cjs:10`），`localRag.ts:925-951` 看到签名与状态匹配直接跳过重建，导致旧索引永不生成 `rag_nodes`。
2. **导览引擎只读持久化 `rag_nodes`，无只读回退与按需物化**
   - `estimateDocumentOverview`（`electron/backend/rag/overview.cjs:434`）与 `generateDocumentOverview`（`electron/backend/rag/overview.cjs:767`）均经 `getDocumentOutlineTree`（`electron/backend/rag/retrieval.cjs:2987`）只查 `rag_nodes`；当节点为空时直接抛出 `OVERVIEW_NO_OUTLINE_NODES`（`overview.cjs:933-938`）。
3. **前端估算确认与生成入口缺少空节点防御及错误清洗**
   - `LongDocOverviewPanel.tsx` 存在 5 个触发 `runGeneration` 的入口（`L620 / L632 / L721 / L735 / L819`），确认按钮（`L733`）未拦截 `totalNodes === 0`，未区分空节点原因，且直接展示原始 `Error invoking remote method 'paperquay:invoke': Error: ...` 文案；同时快速切换文档类型存在迟到估算覆写竞态（`L270-299`）。
4. **前置失败污染 `rag_documents` + Phase 2 覆盖高精度结构树（次生缺陷）**
   - `generateDocumentOverview` 在进入 `running` 之前的失败或取消分支（`overview.cjs:958, 1321, 1346`）无条件调用 `persistDocumentOverview('error' | 'paused', ...)` → `saveDocumentOverview`（`indexing.cjs:1686`），会向原本无记录的文献硬插 `page_count=0, heading_count=0, overview_status='error'` 脏行；此外 `setDocumentLongDocOverride`（`indexing.cjs:1480`）也会在无节点时插入 `heading_count=0` 的合法人工覆盖占位行。
   - `indexPipeline.cjs:1468` 在 Phase 2 调用 `finalizeDocumentIndex` 时未传 `pdfOutline` / `mineruHeadings` / `pageCount`，而 `indexing.cjs:2754` 无条件重调 `upsertDocumentStructure`，会将 Phase 1 建好的高精度目录降级覆盖，并可能通过 `matchPreservedNodeSummary`（`indexing.cjs:1139`）引起节点摘要错配。

### 1.2 本机 `paperquay-rag.sqlite` 只读实测数据（2027-01-02）

| 观测项 | 实测结果 |
| --- | --- |
| 全库非笔记 `rag_indexes` 文献数 | **318** 篇（已有 `rag_nodes` 130 篇，缺 `rag_nodes` **188** 篇） |
| 缺树文献分布 | 全部 188 篇为裸键 `paper_*` + `mineru-markdown` + `status='ready'`；累计 **37,656** 个分块，单篇最大 **1,068** 个分块；双源缺树 0 篇（设计仍完整支持双键与双源） |
| 脏占位记录 | `rag_documents` 中 `heading_count = 0` 共 **1** 条（即 `paper_mt4h6f7b_a873e978`，由报错写回产生） |
| 目标论文 `paper_mt4h6f7b_a873e978` 内存试构树（纯只读 `buildDocumentOutlineTree`） | 耗时 **5.46 ms**，`structureSource='mineru_headings'`，`structureConfidence=0.9403`，`pageCount=16`，恢复 **22** 个节点（`body: 19`、`front_matter: 2`、`references: 1`，可用节点 **21** 个），分块映射 **151 / 151（100%）**；但暴露出 IEEE/AIAA 编号层级倒挂：`1./2./3.` 被误升为 `depth=1`、`C. Aerostructural-Acoustic Optimization` 被误挂到 `3.` 之下 |
| 已有长书 `rag_nodes` 划分质量抽查（130 篇已建树文献） | 存在严重过度切碎与噪声：`paper_muc9cukm_bcdb1676`（1,146 页）达 **2,676 节点**（含 **231** 个 `<120 token` 微节、`O U T L I N E` 拉宽标题、`chunk_count=0` 的 `List of Variables (Pages 25–34) (Pages 25–29) (Pages 27–29)` 套娃空分片）；`paper_muc8y5s9_a5f29e12`（802 页）达 **2,034 节点**（**359** 个微节）；`paper_muc9cv4f_db3edd38`（1,350 页）出现 **438** 个漂浮顶层章节 |

---

## 二、核心架构裁决（已与 Codex Round 1 对齐）

| 决策项 | 最终裁决 | 关键依据 |
| --- | --- | --- |
| **桌面端估算** | **纯只读**（reader Worker 执行），缺树时在内存一次性构树预览，**零写入、零 LLM、零 Embedding** | 避免估算阻塞写锁、避免切换文档类型反复写库、与 MCP 语义完全一致 |
| **MCP 端估算** | **纯只读**，复用同一套物理来源解析 + 纯构树逻辑，加 `sourceSnapshot` 前后双检，**禁止触发 schema 迁移** | 守住 `estimate_document_overview` 只读契约与 ADR-0003 / source barrier |
| **按需物化时机** | **仅在 `generateDocumentOverview` 进入 `running` 前**由 writer Worker 执行 `ensureDocumentStructure`，成功后重读持久化树 | 消除“估算写库”副作用，同时确保后台回填未完成时点击生成立即可用 |
| **派生写入保护** | 新增 **`barrier.writeDerived(db, request, operation)`**（基于 `backfill` 语义扩展），**严禁复用 `barrier.write`** | `barrier.write` 含 `removeDocumentIndex` / 写 `rag_pdf_sources` / 解除 `source_paused` 权限，派生恢复绝不可拥有 |
| **并发防降级** | `ensureDocumentStructure` 在 SQLite 写事务内做 **compare-and-set 二次检查**（锁序严格遵循 `library 事务 → RAG 事务 → SAVEPOINT`） | 防止检查与写入之间被新索引写入的高精度树被回填覆盖 |
| **后台回填策略** | **启动同步额度 = 0**；单飞 `setImmediate` 异步按篇数/分块/CPU 软预算让步；大文档进延期单篇队列 | 零启动阻塞；可安全纳入 `close()` 与 `replaceWithSnapshot()` 生命周期 |
| **扫描入口与游标** | 以 `rag_indexes` 复合主键 `(document_key, source_type)` 为扫描源 + JSON 双字段游标；区分 `scanComplete` 与永久完成 | 支持裸键/前缀键与双源并存，不漏扫暂停后重新启用的文献，不给孤儿/未完成分块建空壳 |
| **前置失败隔离** | `generateDocumentOverview` 引入 `runningPersisted` 门禁；未真正落盘 `running` 前的任何失败/取消均**不通过 `saveDocumentOverview` 写导览状态、不创建 `error`/`paused` 占位**（允许已提交的合法结构恢复记录存在） | 彻底杜绝 `error` / `paused` 空占位污染，且与生成前物化步骤不冲突 |
| **历史脏行清理** | 仅在缺树修复上下文（修复前无 `rag_nodes`、修复后 `heading_count > 0`）且 `heading_count=0 AND overview_status='error' AND overview_json IS NULL` 时复位为 `'none'` 并清无效 `overview_model_key` | 不吞真实业务错误，不破坏合法 `long_doc_override` / `doc_type` / 既有导览 |
| **Phase 2 防降级** | `finalizeDocumentIndex` 采用统一结构一致性判据 + `structurePolicy: 'reuse-if-current'`，仅在缺树/删块/映射不全/显式非空刷新时重建 | 既保留 Phase 1 `pdf_outline`/`mineru_headings`，又保证删块/换块后不留陈旧映射 |
| **本次边界** | 修复缺树旧索引与未来 Phase 2 降级；**不重算已有非空低精度树、不重跑 Embedding、不新建桌面 PDF 原生目录提取链路** | 控制变更半径，风险可测可控 |

---

## 三、详细技术方案

### 模块 1：共享物理来源解析与纯只读构树预览（`structureRecovery.cjs`）

#### 1.1 新建内部模块：`electron/backend/rag/structureRecovery.cjs`
保持 `src/shared/longDocOutline.cjs` **零 `require()` 契约**（`tests/r4OutlineTreeDb.test.ts:81`），将数据库相关的来源解析与输入读取集中在 `electron/backend/rag/structureRecovery.cjs`，供 `retrieval.cjs`、`indexing.cjs`、`overviewWrite.cjs` 共同调用：

1. **`resolveOverviewSource(db, request, options = {})`**
   - 区分两种显式解析模式（`options.exactPhysicalKey?: boolean`，默认 `false`）：
     - **精确物理键模式（`exactPhysicalKey: true`）**：用于后台扫描候选与生成阶段已锁定物理源后的自愈/重读/章节读取/摘要保存。严格只查询传入的精确 `(documentKey, sourceType)`，**禁止**展开别名跨键择优（避免 `paper_x` 已有节点遮蔽同来源但缺节点的 `native-library:paper_x`）。
     - **别名择优模式（`exactPhysicalKey: false`）**：用于用户估算与首次生成入口。展开 `paperIdCandidates(documentKey)`（兼容 `paper_xxx` 与 `native-library:paper_xxx`），保留规范化 `canonicalPaperId` 用于 ADR-0003 排除与锁。若指定明确 `sourceType`（非 `'auto'`），仅在该来源内检索；若为 `'auto'` 或未指定，按既有优先级 `mineru-markdown` > `pdf-text`（排除 `'note'`）选择。
   - **关键防遮蔽规则（自动优选仅在实际可用候选间进行）**：
     - 第 1 优先级：已有 `rag_nodes` 行**且**存在有效非空正文分块的候选 `(documentKey, sourceType)`（已有节点却完全没有正文的孤立结构，**不得**遮蔽另一个拥有有效分块的候选）；
     - 第 2 优先级：在 `rag_indexes`（`status='ready'` 或 `lexical_ready_at IS NOT NULL`）且在 `rag_chunks` 中存在至少 1 条非空白文本分块的候选（若旧测试 fixture 无 `rag_indexes` 行但存在合法 `rag_chunks` 且非孤儿，仅在未发现任何 `rag_indexes` 行时兼容回退）；
     - 第 3 优先级：已有 `rag_nodes` 但无正文分块，或仅有 `rag_documents` 行的占位候选（**绝不遮蔽前两级真实可用候选**）。
   - 返回统一物理定位对象：
     ```js
     {
       documentKey,      // 实际命中表的物理 document_key（裸键或 native-library: 前缀键）
       sourceType,       // 'mineru-markdown' | 'pdf-text'
       sourceSignature,  // 来自 rag_indexes.source_signature（可为 null）
       title,            // 来自 rag_indexes.title 或 rag_documents
       hasNodes,         // boolean
       hasChunks,        // boolean
       hasNonEmptyText,  // boolean（至少存在一条 trim(text) != '' 的分块）
       hasDocumentMeta,  // boolean
       document,         // 已解析的 rag_documents 元数据（可为 null）
     }
     ```
2. **`readStructureBuildInputs(db, { documentKey, sourceType, title })`**
   - 使用列探测（`PRAGMA table_info(rag_chunks)`），兼容缺少 `section_path` / `node_id` 列的旧 schema，**绝不调用 `ensureLongDocStructureSchema`**。
   - 仅读取构树所需字段：`chunk_id`、`chunk_index`、`page_index`、`text`、`section_path`（缺列则 `NULL` 别名），以及已有 `rag_documents` 的 `doc_type`、`long_doc_override`。
3. **`buildDerivedOverviewOutline(db, request)`**
   - 若 `hasNodes === true`：直接读取持久化 `rag_nodes`（带 `MAX_OUTLINE_NODES = 5000` 上限与 `truncated` 标记），返回 `origin: 'persisted'`。
   - 若 `hasNodes === false && hasChunks === true && hasNonEmptyText === true`：
     - 一次性调用 `buildDocumentOutlineTree({ chunks, title, docType, longDocOverride })` 在内存构树；
     - 将结果映射为与 `getDocumentOutlineTree` 兼容的节点结构（0-based `pageStart`/`pageEnd` + `pageNumber` + `chunkCount` + `tokenEstimate`），返回 `origin: 'derived'`；
     - 若树节点数超过 `MAX_OUTLINE_NODES`，截断并设置 `truncated: true`。
   - 否则返回 `origin: 'unavailable'` 并给出精确 `unavailableReason`：
     - `!hasChunks` → `'not_indexed'`
     - `hasChunks && !hasNonEmptyText` → `'no_text'`

#### 1.2 桌面端估算纯只读接口：`getDocumentOverviewOutlinePreview(request)`
- 在 `retrieval.cjs` 导出 `getDocumentOverviewOutlinePreview(db, request)`：
  - 经过 `barrier.readWithSnapshot` 包装，严格执行 ADR-0003 与 `sourceBarrier` 排除检查；
  - 单次调用完成预览（避免 `loadFullDocumentOutline` 分页循环对 5,000 节点重复构树 10 次）；
  - 返回 `{ origin, documentKey, sourceType, sourceRevision, sourceSignature, document, nodes, totalCount, truncated, structureSource, structureConfidence, isLongDocument, outlinePreferred, pageCount, docType, unavailableReason }`。
- **不污染 `loadFullDocumentOutline`**：`getDocumentOverview` 与 `exportOverviewToNote` 仍只读持久化 `rag_nodes`，绝不返回未物化的虚拟节点或触发写库。
- `estimateDocumentOverview`（`overview.cjs:434`）：
  - 优先调用 `ragStore.getDocumentOverviewOutlinePreview`（当其存在时；保留对旧 partial mock store 的 `getDocumentOutlineTree` 回退）；
  - 在原有字段基础上透传可选字段：`sourceRevision`、`sourceSignature`、`outlineOrigin`、`truncated`、`unavailableReason`（当 `origin === 'unavailable'` 透传后端原因；当 `nodes.length > 0 && tree.eligible.length === 0 && tree.excludedNoiseNodeCount > 0` 设为 `'all_nodes_filtered'`；当 `tree.eligible.length === 0` 设为 `'no_eligible_nodes'`）。

#### 1.3 MCP 端只读估算一致性（`electron/mcp/domains/overviewWrite.cjs`）
- `estimateDocumentOverviewTool`（`overviewWrite.cjs:381`）保持严格只读连接 `service.getRagDb({ withVec: false })`，不建 writable store、不跑迁移。
- 复用 `sourceSnapshot(service, ragDb, request)`（`electron/mcp/domains/shared.cjs:441`）做 **构树前 + 构树后双重来源快照校验**，防止 PDF 替换后读取旧分块或版本漂移。
- 在 `createReadOnlyOverviewRagAdapter(ragDb)` 中实现 `getDocumentOverviewOutlinePreview`，直接委托 `structureRecovery.buildDerivedOverviewOutline`，确保 MCP 与桌面端对同一旧索引给出完全一致的章节数、Token 与调用次数预估。

---

### 模块 2：受保护派生写屏障 + 按需物化 + 后台游标回填

#### 2.1 专用派生写屏障：`barrier.writeDerived(db, request, operation)`
在 `electron/backend/rag/sourceBarrier.cjs` 新增 `writeDerived(db, request, operation)`（与 `backfill` 共享内部校验逻辑，不破坏 `barrier.backfill` 既有调用方）：
- 严格遵循锁序：**先打开 library 写事务（串行化附件变更/成员变更），再进入 RAG 写事务**。
- 分支与空值判定严格按序执行（禁止提前解引用空 `row`）：
  1. 若无 `libraryDatabasePath` 或 `:memory:`：直接放行执行 `operation()`；
  2. 若 `libraryDatabasePath` 文件不存在：若 RAG 库存在 `rag_pdf_sources` 表则 fail-closed 返回 `{ status: 'blocked', reason: 'library_unavailable' }`，否则按纯本地旧库放行；
  3. 在 library 写事务内检查 `hasSources = hasTable(library, 'paper_pdf_sources')` 与 `hasAttachments = hasTable(library, 'attachments')`；若两表均不存在，放行 `operation()`；
  4. 实时重读 `row = currentSource(library, canonicalId)` 与 `stamp = rag_pdf_sources` 对应行：
     - 若 `!row`：若属于受管键（`canonicalId.startsWith('paper_')` 或 `documentKey.startsWith('native-library:')` 或传入了 `sourceRevision` 或 `stamp != null`）→ 返回 `{ status: 'blocked', reason: 'paper_missing' }`；否则按非受管文档放行；
     - 若 `row.ambiguous`（多原始 PDF / `sourceStatus === 'ambiguous'`）→ 返回 `{ status: 'blocked', reason: 'ambiguous' }`；
     - 若 `row.ragEnabled === false` → 返回 `{ status: 'blocked', reason: 'excluded' }`；
     - 若 `!hasSources`（旧 schema 仅含 `papers`/`attachments`）→ 放行 `operation()`；
     - 若 `row.sourceRevision == null` → 返回 `{ status: 'blocked', reason: 'source_missing' }`；
     - 若 `row.sourcePaused === true` → 返回 `{ status: 'blocked', reason: 'paused' }`；
     - **附件缺失规则**（对齐 `sourceBarrier.cjs:61-69`）：若 `!row.primaryAttachmentId && (row.sourceRevision > 0 || stamp != null)` → 返回 `{ status: 'blocked', reason: 'source_missing' }`（仅允许未盖章且 `sourceRevision === 0` 的合法历史纯文本索引通过）；
     - 若显式传入 `request.sourceRevision !== undefined` 且 `row.sourceRevision !== request.sourceRevision`，或显式传入 `request.primaryAttachmentId != null` 且 `row.primaryAttachmentId !== request.primaryAttachmentId` → 返回 `{ status: 'stale', reason: 'source_changed' }`；
     - 若 `(stamp?.source_revision ?? 0) !== row.sourceRevision` → 返回 `{ status: 'stale', reason: 'revision_mismatch' }`。
- **硬安全红线（与 `barrier.write` 的本质差异）**：
  - **绝不**调用 `removeDocumentIndex`；
  - **绝不**创建或更新 `rag_pdf_sources`；
  - **绝不**解除 `paper_pdf_sources.source_paused`；
  - 向上透传 `operation()` 的结构化返回值（修复 `barrier.backfill` 吞返回值问题）。

#### 2.2 事务内 CAS 按需物化：`ensureDocumentStructure(db, request)`
在 `electron/backend/rag/indexing.cjs` 新增 `ensureDocumentStructure(db, request)`，由 `ragStore.cjs` 包装在 `barrier.writeDerived` 内执行。事务前可做只读预解析，但**所有提交判据必须在 RAG 写事务内复核**，严格按以下顺序执行：
```text
writeDerived 获取 library 事务并校验来源
  → BEGIN IMMEDIATE（RAG 写事务）
  → 事务内精确确认（exactPhysicalKey: true）或重解析物理 (documentKey, sourceType)
  → 事务内复核当前 sourceSignature（比对 expectedSourceSignature）、rag_pdf_sources stamp 与索引有效状态
  → 二次检查（CAS）：SELECT 1 FROM rag_nodes WHERE document_key = ? AND source_type = ? LIMIT 1
  → 检查有效非空分块是否仍然存在
  → upsertDocumentStructure（内部 SAVEPOINT，传入 _fromMissingNodesRecovery: true）
  → COMMIT
```
- **分支返回语义**：
  - 事务内已存在任意 `rag_nodes` → 立即返回 `{ status: 'already_present', documentKey, sourceType, sourceSignature }`（绝不覆写并发写入的高精度树）；
  - 事务内 `expectedSourceSignature` 与当前 `rag_indexes.source_signature` 不一致 → 返回 `{ status: 'stale', reason: 'source_signature_mismatch', documentKey, sourceType }`；
  - 事务内无有效非空分块 → 返回 `{ status: 'no_chunks', documentKey, sourceType }`；
  - 成功提交 → 返回 `{ status: 'written', documentKey, sourceType, sourceSignature, nodeCount, structureSource }`。
- **受限的历史空错误占位清理**（在 `upsertDocumentStructure` SQL `ON CONFLICT` 中）：
  - 仅当 `_fromMissingNodesRecovery === true`（确认修复前 `rag_nodes` 为 0 行）且满足：
    `rag_documents.heading_count = 0 AND excluded.heading_count > 0 AND rag_documents.overview_status = 'error' AND rag_documents.overview_json IS NULL`
    时，将 `overview_status` 复位为 `'none'` 并清空无效 `overview_model_key = NULL`；
  - 原样保留 `long_doc_override`（`true/false/null`）、`doc_type`、非空 `overview_json` 及真实的 `running/paused/ready` 状态。

#### 2.3 生成阶段调用顺序与全流程一致性（`overview.cjs`）
1. 参数与 ADR-0003 排除校验。
2. 统一来源参数命名：`sourceRevision?: number`（保留合法值 `0`）与 `expectedSourceSignature?: string`。若传入二者，在物化前与重读持久化树后均做核验；发生漂移立即抛出 `OVERVIEW_SOURCE_CHANGED`。
3. 首次进入生成时按别名择优模式锁定物理 `(documentKey, sourceType)`；一旦锁定，**后续所有步骤（自愈、重读、章节读取、摘要保存、导览保存）全部使用精确物理键（`exactPhysicalKey: true`）**，杜绝裸键/前缀键分裂写入。
4. 若持久化 `rag_nodes` 为空且 `typeof ragStore?.ensureDocumentStructure === 'function'`：
   - 调用 `ensureDocumentStructure({ documentKey: resolvedKey, sourceType: resolvedSourceType, sourceRevision, expectedSourceSignature, exactPhysicalKey: true })`；
   - 根据结果分支：`written` / `already_present` → 以同一精确物理 `(documentKey, sourceType)` 重新读取持久化树并再次核对 `sourceRevision` 与 `sourceSignature`；`blocked` / `stale` → 抛出对应错误码（不写导览状态）；`no_chunks` → 抛出 `OVERVIEW_NO_OUTLINE_NODES`（不写导览状态）。
5. 执行 `partitionOutlineNodes`，校验 `tree.eligible.length > 0`；并增加**文档级非空正文保护**（确认待处理分块映射存在可读正文，避免空读取只拿标题调用 LLM）。
6. 调用 `persistDocumentOverview('running', ...)`，该方法仅在 `typeof ragStore?.saveDocumentOverview === 'function'` 且实际落盘成功时返回 `true`；仅当返回 `true` 时才置 `runningPersisted = true`。
7. 后续章节读取 `readDocumentSection` 补传 `sourceRevision`；在写回节点摘要（`saveNodeSummary`）与最终导览（`saveDocumentOverview`）前复核 `sourceRevision` 与 `sourceSignature` 未漂移（弥补 `ragStore.cjs:157-161` 写屏障不校验 `source_signature` 的缺口）。

#### 2.4 后台有界结构回填：`stepDocumentStructureBackfill`
- **Schema Meta 键**（`electron/backend/rag/schema.cjs`）：
  - `STRUCTURE_BACKFILL_CURSOR_KEY = 'structure_backfill_cursor_v1'`（JSON：`{"documentKey":"...","sourceType":"..."}`）
  - **不再使用永久禁止重扫的完成锁**：每次进程启动在非 `readOnly` 且非 `deferStructureBackfill` 模式下开启一轮有界扫描，游标用于进程中断恢复，扫描穷尽后清空游标并在本进程内停止（下次启动、`replaceWithSnapshot`、或用户显式生成时自然捕获新解禁/新恢复的缺树文献；已修复的文献由 `NOT EXISTS` 毫秒跳过）。
- **候选查询 SQL**（以 `rag_indexes` 复合主键有序扫描，避免全表扫 `rag_chunks` 与污染孤儿分块）：
  ```sql
  SELECT
    i.document_key AS documentKey,
    i.source_type AS sourceType,
    i.title,
    i.source_signature AS sourceSignature,
    i.chunk_count AS chunkCount
  FROM rag_indexes i
  WHERE i.source_type IN ('mineru-markdown', 'pdf-text')
    AND (i.document_key > ? OR (i.document_key = ? AND i.source_type > ?))
    AND (i.status = 'ready' OR i.lexical_ready_at IS NOT NULL)
    AND EXISTS (
      SELECT 1 FROM rag_chunks c
      WHERE c.document_key = i.document_key AND c.source_type = i.source_type
    )
    AND NOT EXISTS (
      SELECT 1 FROM rag_nodes n
      WHERE n.document_key = i.document_key AND n.source_type = i.source_type
    )
  ORDER BY i.document_key ASC, i.source_type ASC
  LIMIT ?;
  ```
- **调度参数与预算（初值，将在隔离压测中校准）**：
  - 启动同步额度：**0 篇**（完全不阻塞应用启动）；
  - 每轮候选预取：`8` 篇；常规每轮篇数上限：`1–2` 篇；
  - 软预算让步条件：当本轮处理达到篇数上限，**或**累计处理分块达到 `1,500`，**或**累计耗时达到 `35 ms` 时立即让步（若单篇本身超过软预算，仍完整提交该篇后立即让步，绝不截断分块生成半棵树）；**游标仅推进到最后一个实际处理或明确延期的候选**，绝不跳过预算截断后未处理的候选；
  - 每条后台候选调用 `ensureDocumentStructure` 时**强制传入 `exactPhysicalKey: true`**，严格只物化 SQL 命中的精确 `(document_key, source_type)`；
  - 单篇超长文档（`chunkCount > 3,500`）：加入进程内延期队列，在常规扫描结束后每次单独处理 1 篇；
  - 锁忙/临时失败：记录有限重试计数并指数退避，不陷入忙循环。
- **Worker 生命周期与短命进程隔离**：
  - `const deferStructureBackfill = readOnly || (options.deferStructureBackfill ?? options.deferVectorBackfill ?? false);`（自动覆盖 `indexPipeline.cjs`、`overviewWrite.cjs` 等全部 8 处短命 `createRagStore` 入口）；
  - 单实例维护 `structureBackfillGeneration` 与单飞 timer 句柄：`close()` 与 `replaceWithSnapshot()` 立即递增 generation 并取消待执行 timer，防止旧回调写入已关闭或已替换的 DB；`replaceWithSnapshot` 的 `onReopened` 在新 DB 上重新启动扫描。
- **公共 Store / Worker / Unavailable 契约同步**：
  | 方法名 | `ragStore.cjs` | `backend.cjs` (unavailable) | `ragWorkerHost.cjs` | `ragWorker.cjs` |
  | --- | --- | --- | --- | --- |
  | `getDocumentOverviewOutlinePreview` | 暴露（读屏障） | 返回 `origin:'unavailable'` | `RAG_WORKER_METHODS` + `READ_ONLY_METHODS` | `READ_PRIORITY_METHODS` |
  | `ensureDocumentStructure` | 暴露（`writeDerived`） | 抛出 unavailable 错误 | `RAG_WORKER_METHODS` + `LONG_RUNNING_METHODS` | writer 队列 |
  | `stepStructureBackfill` | 暴露（有界步进） | `{ scanComplete: true, scanned: 0, written: 0, ... }` | `RAG_WORKER_METHODS` + `LONG_RUNNING_METHODS` | writer 队列 |
  | `structureBackfillStatus` | 暴露（读取 writer 完整状态） | `{ scanComplete: false, cursor: null, ... }` | `RAG_WORKER_METHODS`（**不**加入 `READ_ONLY_METHODS`，走 writer 获取内存 `scanComplete`/延期队列/计数） | `READ_PRIORITY_METHODS`（在 writer 内优先读） |
  | `saveNodeSummariesBatch` | 暴露（模块 6：受 `barrier.writeDerived` 保护的批量节点摘要 + FTS + 同事务 `agent_run_events`） | 抛出 unavailable 错误 | `RAG_WORKER_METHODS` + `LONG_RUNNING_METHODS` | writer 队列 |
  | `refreshDocumentStructure` | 暴露（模块 7：受 `barrier.writeDerived` 保护的显式结构刷新，与 `ensureDocumentStructure` 解耦） | 抛出 unavailable 错误 | `RAG_WORKER_METHODS` + `LONG_RUNNING_METHODS` | writer 队列 |

  > 注：以上 6 个新增公共方法严格满足 `tests/batch3RagAndMineruD2D5.test.ts:594` 对 `createRagStore()` 与 `createUnavailableRagStore()` 键集 100% 一致的硬断言。

---

### 模块 3：阻断 `generateDocumentOverview` 前置污染

在 `electron/backend/rag/overview.cjs` 中将持久化状态门禁收口为 `let runningPersisted = false;`：
- `persistDocumentOverview(...)` 仅在 `typeof ragStore?.saveDocumentOverview === 'function'` 且实际调用落盘成功后返回 `true`（方法缺失时返回 `false`，绝不误置 `runningPersisted = true`）；
- `runningPersisted = await persistDocumentOverview('running', ...)`；
- 全部分支落盘矩阵（仅约束 `saveDocumentOverview` 导览状态写入，不影响已提交的合法结构恢复记录与人工 `long_doc_override` 占位行）：

| 场景 | 是否通过 `saveDocumentOverview` 写导览状态 | 是否收尾 `agent_runs` & 清理监听 |
| --- | --- | --- |
| 参数无效 / ADR-0003 排除 / `OVERVIEW_SOURCE_CHANGED` | **否** | 是（若已建 run） |
| 无分块 / `OVERVIEW_NO_OUTLINE_NODES` / 自愈失败 / 无有效正文 | **否** | 是 |
| `running` 写库前已 abort（`L958`） | **否**（不再写脏 `paused`） | 是 |
| `persistDocumentOverview('running')` 自身抛错或保存方法缺失 | **否**（不补写 `error`） | 是 |
| `runningPersisted === true` 后用户暂停 / abort | 写 `'paused'` | 是 |
| `runningPersisted === true` 后 LLM 或 IO 失败 | 写 `'error'` | 是 |
| 运行中途检测到 `rag_source_revision_mismatch` / `sourceSignature` 漂移 | **否**（禁止向新版本写旧状态） | 是 |

---

### 模块 4：前端 `LongDocOverviewPanel` 与错误交互加固

涉及文件：`src/types/reader.ts`、`src/services/desktop.ts`、`electron/ipcCommandManifest.cjs`、`electron/backend/aiCommands.cjs`、`src/features/reader/LongDocOverviewPanel.tsx`（及新建小辅助 `src/features/reader/overviewErrorHelpers.ts`）。

1. **类型与 IPC 透传（向后兼容）**：
   - `RagOverviewEstimate` 新增可选字段：`unavailableReason?: RagOverviewUnavailableReason`、`sourceRevision?: number`、`sourceSignature?: string`、`outlineOrigin?: 'persisted' | 'derived' | 'unavailable'`、`truncated?: boolean`。
   - `rag_estimate_document_overview` 与 `rag_generate_document_overview` 统一透传可选 `sourceRevision?: number`（含合法 `0`）与 `expectedSourceSignature?: string`；**同步更新 `ipcCommandManifest.cjs:601,668` 的顶层 `args` 与嵌套 `request` 两处 schema**（因顶层 `objectSchema` 默认 `additionalProperties: false`），并同步更新 `desktop.ts:888,900`、`aiCommands.cjs:2331,2394`、`LongDocOverviewPanel.tsx:277,332`。
2. **统一保护全部 5 个生成入口**：
   - 统一计算 `estimateUnavailable`（按 `excluded → unavailableReason → totalNodes === 0 && excludedNoiseNodeCount > 0 → totalNodes === 0` 顺序判定；注意 `alreadyReady === true && estimatedCalls === 0` 属于正常缓存命中，**不**视为不可用）。
   - 同时作用于确认卡片「确认并开始生成」（`L721`）、「强制重新生成」（`L735`）、顶部「强制重新生成」（`L620`）、已生成态「强制重新生成」（`L819`）及 `runGeneration` 函数入口守卫；保留已有暂停任务的「继续生成」（`L632`）断点续跑语义（兼容 `tests/r4ReaderUx.test.ts:1168`）。
3. **空状态分级提示与操作**：
   - 在确认卡片内按 `unavailableReason` 展示中英文（`l()` + `--pq-*` token）明确提示（区分：尚未建立本地索引 / 索引中无可用正文 / 全部节点为参考文献或索引被过滤 / 来源暂停或已变更 / 未识别出有效章节），并保留「重新估算」与「取消」按钮。
   - 若 `estimate.truncated === true`，显示温和提示说明大纲节点已达上限（5,000），当前费用估算仅覆盖已纳入节点。
4. **消除估算请求竞态**：
   - 新增 `estimateRequestSeqRef`：仅采纳最新序号的返回；开始新估算时使旧 `estimate` 不可确认；重新估算失败时清空过期 `estimate`；`sourceType` / `modelKey` / `sourceRevision` 变化时自动清除过期估算（不自动触发估算或 LLM）。
5. **导览边界局部错误格式化**：
   - 新建 `formatOverviewErrorMessage(error, l)`：剥离 `Error invoking remote method 'paperquay:invoke': Error:` 包装前缀，映射 `OVERVIEW_NO_OUTLINE_NODES`、`OVERVIEW_SOURCE_CHANGED`、`RAG_DOCUMENT_EXCLUDED`、`rag_index_excluded`、`rag_source_paused`、`rag_source_missing`、`rag_source_revision_mismatch`、`rag_source_attachment_mismatch`、`MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW` 为清晰的双语文案；不修改 `desktop.ts` 全局 IPC 报错契约。

---

### 模块 5：修复 Phase 2 `finalizeDocumentIndex` 降级覆盖高精度结构树

涉及文件：`electron/backend/rag/indexing.cjs`、`electron/backend/rag/indexPipeline.cjs`。

1. **统一重建判据（`indexing.cjs:2754`）与分块变更不变量**：
   - 在 `finalizeDocumentIndex` 事务内计算：
     ```js
     const hasExplicitNonEmptyStructure =
       (Array.isArray(request?.pdfOutline) && request.pdfOutline.length > 0)
       || (Array.isArray(request?.mineruHeadings) && request.mineruHeadings.length > 0);
     const reuseIfCurrent = request?.structurePolicy === 'reuse-if-current';
     const shouldRebuildStructure =
       !hasNodes
       || !hasDocumentMeta
       || chunksRemoved > 0
       || structureChunkCountMismatch
       || hasUnmappedChunks
       || request?.structureInputsChanged === true
       || request?.structurePolicy === 'force-rebuild'
       || (hasExplicitNonEmptyStructure && !reuseIfCurrent);
     ```
   - **同数量换块不变量**：凡修改分块正文、顺序或 `section_path` 的写路径（即使总分块数相同且 `chunksRemoved === 0`），必须在同一事务内将受影响分块的 `rag_chunks.node_id` 置空（由 `hasUnmappedChunks` 触发重建）或直接重建结构，避免复用陈旧映射，并由单元测试锁定该不变量。
   - 空数组 `pdfOutline: []` / `mineruHeadings: []` 绝不触发结构刷新；仅有 `pageCount`/`docType` 也不无条件降级已有高精度树。
   - **避免“透传 + 有参必重建”互相抵消**：`indexPipeline.cjs:1468` 在透传 `pdfOutline`、`mineruHeadings`、`pageCount`、`itemType`、`docType` 的同时显式传入 `structurePolicy: 'reuse-if-current'`——正常 Phase 2 直接复用 Phase 1 树，仅当删块/缺映射/缺树等条件命中时才使用透传的高精度输入重建。
   - 桌面端三条 `finalize` 路径（`localRag.ts:1048, 1084, 1248`）由统一 `finalize` 判据保护；`commitStagedRebuild`（`indexing.cjs:3381`，由 `ragStagedRebuild.ts:237` 调用）使用独立的原子换块与结构重建路径，继续保持换块后完整重建。
2. **明确不纳入本次的后续事项**：
   - 桌面端独立 PDF 原生目录提取链路 & MinerU 分块前完整标题提取；
   - 已存在非空低精度 `rag_nodes` 的全库质量重算升级；
   - 跨版本章节摘要复用策略（`matchPreservedNodeSummary`）重构。

---

### 模块 6：高并发与执行效率优化（AIMD + DAG 零屏障 + 批量落盘 + 低推理控制）

#### 6.1 现网效率瓶颈诊断
1. **并发上限过低且四端不一致**：`appSettingsContract.cjs:25-27` 与 `ipcCommandManifest.cjs:677,701` 将并发硬限制在 `1–6`（默认 `3`），MCP/CLI（`ragAndMineruOps.cjs:1049-1053`）甚至进一步收紧到 `1–4`（对比同类批量视觉修复已开放到 `AI_REPAIR_CONCURRENCY_MAX = 16`）。
2. **脆弱的固定队列无法承受高并发限流**：`runBoundedQueue`（`overview.cjs:718-750`）仅做静态并行，且 `openAiChat` 仅 `maxRetries: 1`；高并发下任一节点遇到瞬时 429/503 即触发 `fatalError` 中断整篇任务，无法像 `aiRepairBatchRunner.ts` 那样动态降速续跑。
3. **层级全局同步屏障引发严重长尾空转**：`overview.cjs:1005-1185` 先 `await` 完所有叶子节点才开始任意父章节，再按 `depth` 逐层 `await`；只要某一章出现 1 个慢响应叶子，其余 `concurrency - 1` 个槽位全部闲置等待。
4. **单节点热路径 SQLite / Worker RPC 过于零碎**：每个节点依次触发 `readDocumentSection`（每页仅 24 chunks）→ `checkSource` → `saveNodeSummary`（单行写库 + 打开 library 屏障）→ `appendAgentRunEvent`（又一次写库事务），在 8–16 并发下造成单 writer Worker 排队与频繁同步开库。
5. **思考模型高推理耗时未受控**：`AssistantSidebar.tsx:306-318` 构造 `overviewLlmConfig` 时丢失了预设的 `reasoningEffort` / `maxOutputTokens`，且缺少类似 `aiRepairLowReasoning` 的低推理开关，导致推理型模型在简单 JSON 章节摘要上耗费大量 `<think>` 延迟。

#### 6.2 五项定向加速设计

1. **统一拉齐并发上限至 `1–32`（保留默认 `3` 稳妥起步，兼容高吞吐网关与既有默认设置）**：
   - 经核查 `electron/backend/openAiTransport.cjs:413` 使用 Node 24 原生 `fetch`（Undici，默认单源连接池不限并发连接数），无 6 连接硬瓶颈，可原生支撑最高 **32** 路并发请求。
   - `src/shared/appSettingsContract.cjs:25-27`：`OVERVIEW_CONCURRENCY_MIN = 1`，`OVERVIEW_CONCURRENCY_DEFAULT = 3`，**`OVERVIEW_CONCURRENCY_MAX = 32`**。
   - 同步放宽四处上限校验与文案：`electron/ipcCommandManifest.cjs:677,701`（顶层 `args` 与嵌套 `request` 均 `maximum: 32`）、`electron/core/operations/ragAndMineruOps.cjs:1049-1057`（`maximum: 32`，同步将英文 `description` 从 `1-4` 更新为 `1-32`）、`electron/backend/rag/overview.cjs:46`（自动继承 `OVERVIEW_CONCURRENCY_MAX`）。
   - **明确入口越界语义区分**：设置归一化与 `overview` core 保持 clamp 至 `1–32`；IPC schema 与 MCP/CLI schema 保持拒绝越界值（抛出 `IPC_INVALID_ARGS` / schema 校验错误）。
   - 前端设置页 `src/features/reader/readerPreferencesModelsSection.tsx:785-820` 提供清晰档位选择（如 `1–8` 逐档 + `10, 12, 16, 20, 24, 32`，若用户历史保存了其他 `1–32` 整数则动态保留回显，避免下拉过长且不丢旧值），并更新范围提示；同时在 `LongDocOverviewPanel.tsx` 确认卡片增加轻量并发度显示/本次覆盖选择（默认读取全局 `overviewConcurrency`）。
   - 同步更新既有锁定旧上限的测试：`tests/phase1VisualReparseConcurrency.test.ts:73,90,400` 与 `tests/r4OverviewMapReduce.test.ts:1379`（改为验证 `9` / `16` / `32` 合法、`33` 在顶层与嵌套 `request` 均抛 `IPC_INVALID_ARGS`）。

2. **AIMD 自适应并发、高并发慢启动平滑派发、唯一重试归属与显式 `StopReason`**：
   - 参照 `src/features/blocks/aiRepairBatchRunner.ts` 实现 `runAdaptiveDagOverviewQueue`（纯 Node 通用调度器，支持可注入 `sleep` 便于单测）：
     - **高并发慢启动与平滑派发（`targetConcurrency > 8`）**：避免 `t = 0` 同一毫秒内瞬间打满 32 个 HTTPS 请求触发上游每秒突发限流（RPS burst / WAF）。当 `targetConcurrency > 8` 时，首波并发以 `initialWave = Math.min(targetConcurrency, 8)` 起步，仅在**初始爬坡阶段**以 `launchStaggerMs = 50ms` 平滑递增窗口至 `targetConcurrency`（进入稳态后不再附加 50ms 延迟）；慢启动窗口独立于 AIMD 上限，**一旦发生首次 429/503 限流立即取消尚未完成的慢启动爬坡，后续恢复完全交由 AIMD 接管**；调度器支持注入 `now()`、`sleep()`、随机抖动与可取消 timer，单测全程走虚拟时钟零抖动。
     - **唯一重试责任**：所有由 DAG 调度器管理的模型调用（含叶子、父节点与最终全文汇总）统一向传输层传 **`maxRetries: 0`**（保留传输层既有 JSON 格式兼容降级），由调度器唯一掌控 429/503 与瞬态网络重试，消除双层重试叠加与延迟感知限流。
     - **乘性降速（429 / 503）**：识别 `openAiTransport.cjs:192` 的结构化 `httpStatus`（429/503）与 `retryAfterMs`（优先遵循服务端 `Retry-After`；若超过 `30s` 不截短抢跑，选择完整等待或按阈值暂停并提示；无头信息时采用指数退避 + 随机抖动）。同一轮并发突发多个 429/503 时，**同一 `rateLimitEpoch` 内只执行一次乘性减半**（`effectiveConcurrency = Math.max(1, Math.floor(effectiveConcurrency / 2))`），同 epoch 其余 429 响应仅延长共享冷却 `cooldownUntil = Math.max(cooldownUntil, proposed)`；单节点最多限流重试 **3** 次，超出重试预算显式失败，不无限重入队。
     - **瞬态网络/5xx 重试**：500/502/504/超时/网络抖动最多重试 2 次后显式失败；最终全文导览合成同样受限流冷却、有限重试与取消控制。
     - **封顶加性恢复（适配 32 并发）**：仅同 `rateLimitEpoch` 派发并成功的节点（旧 epoch 迟到成功不计入）累计满 **`recoveryThreshold = Math.min(12, Math.max(4, effectiveConcurrency))`** 次后，`effectiveConcurrency = Math.min(targetConcurrency, effectiveConcurrency + 1)`（避免沿用 `effectiveConcurrency * 2` 在 16–32 并发时恢复阈值高达 32–64 次而几乎无法回升）。
     - **独立终止原因 `StopReason`（严禁将致命错误误判为正常暂停）**：
       ```ts
       type StopReason =
         | 'user_pause'
         | 'external_cancel'
         | 'fatal_error'
         | 'source_changed'
         | 'flush_failed';
       ```
       - 致命错误（401/403 鉴权、`rag_source_revision_mismatch`、`OVERVIEW_SOURCE_CHANGED`、`RAG_DOCUMENT_EXCLUDED`）设置对应 `StopReason` 后中止在途 HTTP，**绝不**因 `controller.signal.aborted` 被误报为 `'paused'`。
       - **统一收尾顺序**：`停止新派发 → 取消冷却/重试定时器 → 取消在途 HTTP → 等待所有已启动任务 settled → 按 StopReason 处理写缓冲 → 持久化终态并收尾 agent_run → 清理 listener/timer/activeController → generateDocumentOverview 返回`。
       - **不同 `StopReason` 缓冲处置**：`user_pause` 提交已成功且来源仍有效的缓冲；`fatal_error` 尽力提交仍有效的既有成功结果但保留并抛出原始错误；`source_changed` / 排除禁止向新来源写旧摘要、丢弃失效缓冲；`flush_failed` 错误向上传播、禁止伪报正常暂停或完成。
       - 保留 `pauseDocumentOverview()` 的同步确认语义（兼容 `tests/r4OverviewMapReduce.test.ts:691`），同时保证 `generateDocumentOverview()` 返回后绝无任何迟到异步写回。
     - 扩展 `OVERVIEW_PROGRESS_EVENT`（可选字段向后兼容）：增加 `effectiveConcurrency`、`targetConcurrency`、`inFlight`、`rateLimited`。

3. **DAG 依赖就绪调度 + LPT 排序（严格以 `committed` 解除依赖）**：
   - 明确节点五态状态机：`pending → running → buffered → committed`（或 `failed`）。
   - **严格依赖解除规则**：父节点 `pendingChildrenCount` **仅在子节点进入 `committed`（实际写入 `rag_nodes` 成功）或已确认可复用的持久化缓存时递减一次**，消除“排队即解除依赖”的冲突。
   - **关键边界收口**：
     - 初始化时若某父节点的全部子节点已命中持久化缓存而父节点自身未就绪，该父节点直接进入就绪队列；
     - 若某父节点虽有旧缓存，但其任一子节点（或后代）需要重新生成，则该父节点及其全部祖先的缓存复用资格同步失效并纳入待生成集合（估算与生成共用同一套祖先失效判据）；
     - 所有初始就绪叶子按 `tokenEstimate`（兜底 `chunkCount`）**降序（LPT）**派发；父节点就绪后插至就绪队列头部优先派发；
     - **防死锁立即刷新**：当没有 HTTP 在途请求且就绪队列为空、但写缓冲中仍有 `buffered` 节点时，立即触发刷新（不傻等 400ms 定时器）；
     - **稳定输入顺序**：父节点汇总时，`childSummaries` 严格按子节点原始 `ordinal` 升序排列，绝不按并发完成顺序排列。
   - 仅当所有顶层章节均达到 `committed` / 已复用状态后，才发起最后 1 次全文导览合成。

4. **热路径减负：派生保护自适应批量落盘 + 受控预读 + 零 TTL 同批合并检查**：
   - **受保护批量写入 `saveNodeSummariesBatch(request)`**：
     - 在 `electron/backend/rag/indexing.cjs`、`electron/backend/rag/runs.cjs` 与 `ragStore.cjs` 新增 `saveNodeSummariesBatch`（保留 `saveNodeSummary` 向后兼容旧 mock）：
       - **严禁走普通 `barrier.write`**（避免触发 `removeDocumentIndex` / 更新 `rag_pdf_sources` / 解除暂停），改走模块 2 设计的 **`barrier.writeDerived`（或等价摘要专用受保护写屏障）**，在写事务内严格复核 `sourceRevision`、stamp 与 `sourceSignature`；
       - 在 `runs.cjs` 提取可在既有事务内调用的 `appendAgentRunEventInTx(db, event)`（避免 `runs.cjs:181` 内部 `withTransaction` 与外层 `BEGIN IMMEDIATE` 冲突，完整保留脱敏、token 累计与 turns 更新语义）；
       - 单次事务内校验：全部节点同属同一物理 `(documentKey, sourceType)`、无重复 `nodeId`、每条 `UPDATE` 均命中 1 行（否则整体回滚），同步刷新 `rag_nodes_fts` 与 `agent_run_events`；单节点回退与最终 `saveDocumentOverview` 亦补齐等价版本与签名保护；
       - **自适应批大小（适配 1–32 并发）**：`flushBatchSize = effectiveConcurrency <= 1 ? 1 : Math.min(8, Math.max(2, Math.ceil(effectiveConcurrency / 4)))`、`flushIntervalMs = 400`，确保单并发不无谓等待、32 并发突发回包时单 writer Worker 写入平滑不积压；
       - `flushPendingSummaries()` 必须单飞、可等待，且定时器触发刷新失败时必须路由到主任务 `StopReason = 'flush_failed'` 错误通道，绝不产生未处理 Promise rejection。
     - **断点续跑诚实口径**：正常暂停并完成收尾后，恢复任务跳过全部已成功持久化且满足复用条件的节点；极端异常崩溃/断电/服务端已处理但客户端超时的场景下，优先复用已提交结果，未确认提交或结果未知的节点可能需要重新调用。
   - **章节读取单页提速 + 修复现有分页截断 Bug + 有界读预取**：
     - **顺手修复既有分页提前截断 Bug**：当前 `retrieval.cjs:3309` 将 `truncated = stoppedByTokenCap || hasMore`，而 `overview.cjs:672` 在 `result.truncated` 为真时直接 `break`，导致任意超过单页分块数的章节都在第 1 页就退出循环！新增显式 `stoppedByTokenCap` 布尔字段区分“还有下一页”与“已达 token 上限”，`overview.cjs` 仅在 `!hasMore || stoppedByTokenCap || accumulatedTokens >= maxTokens` 时停止分页；
     - `readNodeSectionText`（`overview.cjs:630`）单页 `limitChunks` 从 `24` 提高至 `64`（在 `retrieval.cjs:3127` 的 `200` 上限内）；
     - 当并发较高（`> 8`）时，对 `readDocumentSection` SQLite 读请求加轻度并发上限（`maxSectionReadConcurrency = 6`）并限制已读待派发正文缓存上限为 `2 × maxSectionReadConcurrency`；**读操作完成后立即释放读槽位**（绝不持有读槽位等待 HTTP、冷却或 SQLite 提交）。
   - **零 TTL 同批合并 `checkSource()`（严禁成功结果时间缓存）**：
     - **TTL = 0**，绝不缓存已完成的成功结果；
     - 仅在调度器同一轮准备同时派发多个就绪节点时，先执行 1 次绑定 `(documentKey, sourceType, sourceRevision, sourceSignature, structureFingerprint, requestId)` 的 `checkSource()` 后立即派发本批节点；**真实 50ms 慢启动跨批派发时，每个实际派发批次都必须重新校验来源**（仅当注入 `launchStaggerMs = 0` 同轮齐发时合并为 1 次）；冷却恢复、重试、父节点与全文汇总均执行新的检查；写入落盘时仍独立执行事务内校验。

5. **低推理强度与 `maxOutputTokens` 预算控制（待压测优化单节点延迟）**：
   - **修补 `AssistantSidebar.tsx:306-318`**：构建 `overviewLlmConfig` 时透传当前预设的 `reasoningEffort` 与 `maxOutputTokens`。
   - **新增可选设置 `overviewLowReasoning`（默认 `false`，显式开启）**：
     - 完整同步设置契约：`appSettingsContract.cjs:118`（注册 `SETTING_KEYS`）→ `readerShared.ts:481,1353`（默认值 `false` 与布尔归一化）→ `src/types/reader.ts:1506`（`ReaderSettings`）→ `appSettingsCache.ts` → 设置页与 `LongDocOverviewPanel.tsx` 确认卡片开关；若支持单次生成覆盖，同步在 `ipcCommandManifest.cjs:668` 顶层与嵌套 `request` 显式声明布尔字段；
     - **严格能力守门**：`openAiRequestBuilder.cjs:23-35` 不会对非推理模型自动忽略 `'low'`，而是会注入 `reasoning_effort` 并省略 `temperature`；因此仅当用户显式开启 `overviewLowReasoning` **且**目标模型/网关被确认为支持推理强度参数的模型（复用 `isOpenAiReasoningModel` / 已知推理模型适配规则）时才注入 `reasoningEffort: 'low'`，未知第三方非推理网关保持不注入。
   - **使用正确参数名 `maxOutputTokens` + 不可变克隆**：
     - `openAiRequestBuilder.cjs:197,394` 读取的是 `options.maxOutputTokens`（非 `maxTokens`）；每次节点调用基于 `{ ...llmConfig }` 克隆构造独立请求配置（严禁修改并发共享的 `llmConfig`），设置 `maxOutputTokens = Math.min(validPresetMaxOutputTokens ?? 1600, 1600)`（全文总导览上限 `2800`）。
   - **MCP 端对齐**：将 `electron/mcp/domains/overviewWrite.cjs:242-320` 纳入 Batch 5，明确 MCP 端是否读取桌面 `overviewLowReasoning` 及 `maxOutputTokens` 预算优先级；批量多篇 `paperIds` 保持按篇串行（单篇内 `1–32` 并发），避免跨篇乘法叠加打爆 RPM。

---

### 模块 7：章节卡片划分准确度与有效性优化（大纲语法修复 + 导览卡片规划层）

#### 7.1 现网真实库抽查暴露的四类划分缺陷
基于本机 `paperquay-rag.sqlite` 真实学术论文与教材样本（零修改只读抽查）：
1. **编号层级错乱 / 倒挂（学术论文高频重灾区）**：`longDocOutline.cjs:505` 将罗马数字 `I./II./III.` 与阿拉伯数字 `1./2./3.` 同判为 `depth = 1`，且未识别大写字母小节 `A./B./C.`。在 `paper_mt4h6f7b_a873e978` 中，`III. Results and Discussion > B. Aerostructural Optimization` 下属的 `1. / 2. / 3.` 被错误抬升为顶层章，`C. Aerostructural-Acoustic Optimization` 反而被倒挂成 `3.` 的子节点；在 1,350 页长书 `paper_muc9cv4f_db3edd38` 中甚至产生 **438 个漂浮顶层章节**。
2. **过度切碎与空分片套娃（长书 Token 与卡片质量灾难）**：`paper_muc9cukm_bcdb1676`（1,146 页）切出 **2,676 个节点**（含 **231** 个 `<120 token` 微节点），`paper_muc8y5s9_a5f29e12`（802 页）含 **359** 个微节点；`subdivideOversizedLeaves`（`longDocOutline.cjs:1066`）在页段拆分时产生 `chunk_count = 0` 且标题套娃的空节点（如 `List of Variables (Pages 25–34) (Pages 25–29) (Pages 27–29)`）。
3. **非正文噪声与装饰标题混入正文卡片**：拉宽字母装饰标题（如 `O U T L I N E`、`C O N T E N T S`）、论文主标题包装块（`n-1` 正文实为 Title/Abstract）、极短致谢/基金/符号表（如 `Acknowledgments` 仅 132 tokens）全部各占一张独立 `body` 卡片与一次 LLM 调用。
4. **导航大纲树与导览卡片 1:1 硬绑定，缺少粒度规划与生成前预览**：
   - `overview.cjs` 无条件对每个 `rag_nodes` 节点（哪怕 60 tokens、深至 `depth = 5`、或唯一子节点与其父节点重复汇总）逐一调用 LLM；
   - `LongDocOverviewPanel.tsx` 生成前只给 `章节 / 小节` 两个数字，用户看不到具体将划分出哪些章节卡片，生成后也仅平铺顶层 `chapters` 而看不到有价值的二级小节脉络。

#### 7.2 两层解耦优化设计（修准底层树 + 增设导览规划层，不破坏精确目录导航）

**第一层：确定性大纲树提准（升级 `src/shared/longDocOutline.cjs`，保持零 `require()` 契约与既有 5 个 `NODE_ROLES`）**
1. **文档级编号语法识别与冲突优先级（Document-Level Numbering Grammar）**：
   - 明确 5 级冲突解决优先级：**① 有效 PDF 原生目录层级 > ② 可靠的显式嵌套结构 > ③ 具备多项连续证据的文档级编号语法 > ④ 当前父节点与相邻标题上下文 > ⑤ 原有保守推断**。
   - 在 `extractDenoisedMineruHeadings` 分配深度前，对去噪后的标题流做单遍扫描，基于**连续多条证据**识别文档编号体系：
     - **IEEE / AIAA / ASME 罗马体系**（连续出现 `I./II./III.` 等罗马一级章 + `A./B./C.` 大写字母二级节）：锁定层级 `I. → depth 1`，`A. → depth 2`，`1. → depth 3`，`a) / (1) → depth 4`（彻底修复 `III. > B. > 1. > C.` 倒挂）；**负例防护**：`I.`/`V.`/`X.`/`C.` 兼具罗马数字与大写字母歧义，严禁凭单个标题正则强判层级，须结合连续序号与上下文判断；
     - **标准多级小数体系**（`Chapter N / 第X章` 或 `1. / 2.` + `1.1 / 1.1.1`）：不得被 IEEE 规则覆盖，`A.1` 在附录上下文保留 `appendix` 语义；限制孤立例题/习题/定理标号（`Example 1.2`, `Problem 3.4`, `Exercise 2`, `Theorem 4.1`, `Box 1`）不漂浮为 `depth = 1` 顶层章（修复 438 个漂浮顶层章）；
     - **中文公文/学位论文体系**（`第X章 > 第X节` 或 `一、 > （一） > 1. > （1）`）：映射连续层级，避免 `1.` 越级打断 `（一）`。
2. **标题去噪、保持 5 个锁定角色与论文标题根安全归一**：
   - **严格保留既有 5 个 `NODE_ROLES`**（`front_matter / body / appendix / references / index`，严禁新增 `back_matter`，守住 `tests/r4OutlineTreeDb.test.ts:91` 与 `longDocOutline.cjs.d.ts:13` 精确契约）；
   - 归一化单字母拉宽装饰标题（如 `O U T L I N E` → `OUTLINE`、`C O N T E N T S` → `CONTENTS`），仅整串匹配装饰性小标（**负例防护**：`Outline of the Proposed Method`、`Data Availability in Distributed Systems`、`Funding Models for Research` 等正常正文标题绝不误删）；
   - **论文标题根节点安全归一**：仅当首部 `n-1` 同时满足**首部位置 + 足够长标题（短标题仅严格相等）+ 与文档 `title` 高度归一化相似 + 后续存在独立正文章节 + 且 `n-1` 自身不承载正常正文章节子树**时，才将 `n-1` 标为 `front_matter`（并注意 `longDocOutline.cjs:1230` 会向后代继承非 `body` 角色，防止把正文子节点误标为 `front_matter`）。
3. **修复 `subdivideOversizedLeaves` 空分片与套娃标题 Bug**：
   - 先构造候选非空分块分组，**确认存在至少 2 个非空分组且取得实际进展后**再清空父节点 `directChunks` 并挂接子节点（修复 `longDocOutline.cjs:1074-1119` 先清空后失败丢映射或单组死循环风险），严禁创建 `chunkCount === 0` 的空分片节点；
   - 递归切分命名时仅对 `isSyntheticSubdivision === true` 派生出的尾部 `(Pages X–Y)` / `(Page X)` / `(Part N)` 去后缀再拼接（**负例防护**：绝不误剥用户原文正常的 `Part 1`、`Chapter 2 (Part 1)` 标题）；
   - **既有稀疏测试契约调整（写入 Batch 6）**：`tests/r4OutlineTreeDb.test.ts:178-208` 的 32 页 Chapter 2 原 fixture 仅有 2 个分块却断言产出 `>= 3` 个 `-p` 分片；在中间页段补 1 个真实分块（`pageIndex = 34`）以保留原“3 个非空分片且每片 ≤12 页”测试意图，同时由 D06 独立验证原稀疏 2 分块跳过空段的正确行为。

**第二层：导览卡片智能规划层（新建纯函数模块 `electron/backend/rag/overviewPlanner.cjs`，不破坏 `rag_nodes` 底层导航树）**
将「导航大纲节点（`rag_nodes`）」与「待生成摘要的章节卡片计划（`OverviewSynthesisPlan`）」解耦，`estimateDocumentOverview` 与 `generateDocumentOverview` **共用同一份确定性规划结果**（在无重试/无中断/无来源变化的确定性执行下，估算调用数 === 实际调用数 === 卡片数）：
1. **三档单次请求粒度参数 `granularity`（默认 `'standard'`，不新增全局设置键；兼容历史测试）**：
   - `'compact'`（精简概览）：以顶层章为目标单元，**按上下文预算递归下钻（不限于二级，可递归至三级及更深）**；
   - `'standard'`（标准，默认）：保留清晰的一二级章节结构；自动过滤零分块节点、按预算合并过碎微节、消除单子冗余父汇总，并对超长书按上下文预算自适应控制下钻深度（对千级节点长书 fixture 的评估目标是收敛到 ~60–180 张高密度章节卡片、显著压缩碎片调用，具体压缩比以 Batch 7 实测为准，不作硬性数字承诺）；
   - `'detailed'`（详尽模式）：保留完整合法深层结构（仅跳过 `chunkCount === 0` 空节点）；现有 `tests/r4OverviewMapReduce.test.ts:439,581` 等依赖小树完整多层展开的回归用例显式传入 `granularity: 'detailed'`，并新增独立 `'standard'` 合并测试（避免维护隐式 `legacy` 长期分叉）。
2. **内部细分类 `OverviewContentKind`（不粗暴过滤所有 `front_matter`）**：
   - 在 `overviewPlanner.cjs` 内定义 `OverviewContentKind = 'abstract' | 'acknowledgments' | 'funding' | 'declaration' | 'nomenclature' | 'decorative_outline' | 'normal'`；
   - 保留 `abstract`、有实质内容的教材符号表/术语说明等高价值前置内容；仅在 `'compact'`/`'standard'` 下默认折叠/跳过极短 `acknowledgments` / `funding` / `declaration` / `decorative_outline`，并在确认卡片明确标注过滤数量，允许切至 `'detailed'` 保留。
3. **严格的四条合并/读取规则与规划单元模型（杜绝大章截断与过滤内容泄漏）**：
   - **父节点累计字段防重复累加**：`longDocOutline.cjs:1252-1282` 的父节点 `tokenEstimate` / `chunkCount` 已累计全部后代；规划器计算父直属 token 时严格用 `parent.tokenEstimate - sum(directChildren.tokenEstimate)`，绝不重复累加。
   - **严格预算守门的子树折叠条件**：
     ```js
     const canCollapseWholeSubtree =
       subtreeWithinBudget // <= 4,500 tokens（留足 6,000 上下文余量）
       && hasEligibleText
       && !containsExcludedContent
       && (containsMicroLeaf || granularity === 'compact' || shouldCollapseStandardSubtree);
     ```
     - 若大章总 token 超出预算（如 30,000 tokens 中夹带 1 个 120-token 微节），**严禁整体折叠整章**，仅允许将微节与同父、相邻、语义连续且合并后仍在预算内的兄弟分组；
     - 单子节点冗余父汇总直通：父节点仅有 1 个有效子节点且父直属正文 `< 120 tokens` 时，直接提升/透传该子节点。
   - **精确正文读取契约（杜绝 `readDocumentSection` 递归 CTE 泄漏已排除后代）**：
     - 每个规划单元显式携带：
       ```ts
       {
         primaryNodeId: string;
         includedNodeIds: string[];
         absorbedNodeIds: string[];
         readMode: 'subtree' | 'selected_nodes' | 'direct_only';
         estimatedInputTokens: number;
       }
       ```
     - 完整合法子树复用既有 `readDocumentSection({ nodeId })`（`subtree`）；部分合并或含已排除后代的单元在 `retrieval.cjs` 新增受保护的精确节点集合读取（`selected_nodes` / `direct_only`，严格限定同一物理 `(documentKey, sourceType)`，按 `chunk_index, id` 排序并按 `chunkId` 去重）。
   - **最终全文汇总上下文预算保护**：不仅约束叶子与父章节输入，同样约束顶层章节进入全文总导览的输入总量（防止 180 张卡片 × 300 tokens ≈ 54,000 tokens 撑爆上下文）；超预算时自动插入确定性中间分组归并（Group-and-Reduce）或章节摘要压缩，且将额外归并调用一并计入估算、DAG、进度与暂停恢复逻辑。
4. **确定性规划指纹与跨粒度缓存一致性（杜绝切粒度误复用旧摘要）**：
   - 为每个规划单元计算确定性指纹：`unitFingerprint = hash({ plannerVersion, granularity, sourceSignature, structureFingerprint, inputKind: 'leaf' | 'merged' | 'synthesis' | 'passthrough', includedNodeIds, excludedRoles })`，为整篇导览计算 `planFingerprint`；
   - 在 `schema.cjs` 为 `rag_nodes` 增加可空列 `summary_input_fingerprint TEXT`（安全向后兼容迁移），将版本化规划元数据（含 `planFingerprint` 与 `plannedChapters`）存入 `overview_json`；
   - **复用规则**：节点摘要必须同时匹配 `modelKey` 与 `unitFingerprint`（切粒度后若某叶节点输入未变，可继续复用！旧无指纹摘要仅在原始单节点语义下兼容复用）；全文导览必须匹配 `planFingerprint`；切换粒度绝不删除被吸收子节点的已有摘要；断点续跑完全基于持久化指纹判定，不依赖内存态；
   - **全端读取一致**：更新 `getDocumentOverview`（`overview.cjs:1462`）与 MCP `paperBriefs.cjs:137` 优先识别已持久化在 `overview_json` 中的规划章节结构，确保桌面、MCP 与笔记导出读到完全一致的章节卡片。

**第三层：生成前可视化预览、卡片内容升级与独立显式刷新命令**
1. **生成前章节清单预览（Pre-flight Chapter Plan Preview）**：
   - `estimateDocumentOverview` 返回轻量 `plannedChapters`（含 `nodeId`、`title`、`pageRange`、`tokenEstimate`、`subSectionCount`、`absorbedCount`、`role`、`contentKind`）与 `planFingerprint`；确认卡片内提供可折叠的「查看将生成的章节划分（N 章）」列表 + `精简 / 标准 / 详尽` 粒度切换器。
2. **章节卡片内容与层级呈现升级**：
   - `summaryPrompt.cjs` 按 `docType` 细化输出聚焦，要求 `keyPoints` 严格引用实际提供的页码、节号或分块定位（**无页码或页码不可靠时严禁强制编造虚假页码**，改用真实节号/块定位）；
   - `LongDocOverviewPanel.tsx` 展开顶层章节卡片时，支持以紧凑子列表展示下属二级小节摘要（或已合并涵盖的小节标题与页码跳转）。
3. **独立显式刷新命令：`rag_refresh_document_structure` / `refreshDocumentStructure(request)`**（解决历史已有 2,676 节点等低质量存量树）：
   - **独立于 `ensureDocumentStructure`**（绝不复用缺树 CAS），新增完整 5 层契约：
     - **IPC & 锁**：注册 `rag_refresh_document_structure`（`ipcCommandManifest.cjs` 顶层 + 嵌套 schema，`ragMembership.cjs` 文献级索引锁与来源校验）；
     - **权限与路由**：复用严格 `barrier.writeDerived`（禁止删索引/改 `rag_pdf_sources`/解除暂停），writer Worker 路由 + 长超时 + `createUnavailableRagStore` 同名抛错；
     - **防反向降级保护**：若旧树为 `pdf_outline` 而本次仅持有 `rag_chunks`（无高精度原生目录输入），**禁止**用分块推断树反向降级原生目录，保留原树并提示仅切换卡片规划；
     - **安全摘要继承与失效**：事务内复核 `sourceRevision`、`expectedSourceSignature`、`expectedStructureFingerprint`；仅当新旧节点的**输入分块集合与内容指纹完全一致**时才继承 `summary_text`（放弃仅靠位置 `nodeId` + 标题/页码模糊继承），变化节点与受影响祖先的摘要标记过期；旧 `overview_json` 保留为旧版可查看结果但不作为新树 `ready` 导览复用；结构无实质变化时原样保留全部摘要；事务失败整体回滚；保留 `long_doc_override`、`docType`、分块、Embedding 与已导出笔记锚点（不隐式重写已导出笔记）；
     - **并发生成隔离**：刷新提交后 `structureFingerprint` 变更，任何使用旧结构在途的生成任务在落盘前因 `structureFingerprint` 不匹配被拒绝写回；UI 在刷新成功后自动废弃旧估算并重新估算，禁止生成与刷新并行触发。

---

## 四、分批实施计划（共 7 批，低风险递进）

| 批次 | 目标 | 核心改动文件 | 阶段验收重点 |
| --- | --- | --- | --- |
| **Batch 1** | 阻断前置脏写入 + 前端空节点防御与竞态修复 | `overview.cjs`, `LongDocOverviewPanel.tsx`, `overviewErrorHelpers.ts`, `src/types/reader.ts`, `desktop.ts`, `ipcCommandManifest.cjs`, `aiCommands.cjs` | `OVERVIEW_NO_OUTLINE_NODES`/前取消零导览占位写入；5 个入口禁用态 + 竞态单测全绿 |
| **Batch 2** | 共享物理来源解析 + 桌面/MCP 纯只读内存估算 | 新建 `electron/backend/rag/structureRecovery.cjs`, `retrieval.cjs`, `overview.cjs`, `overviewWrite.cjs`, `ragStore.cjs`, `backend.cjs`, `ragWorkerHost.cjs`, `ragWorker.cjs` | 缺树旧索引在桌面与 MCP 只读估算均返回准确非零节点且零写库；`unavailable` 键集 1:1 测试全绿 |
| **Batch 3** | `barrier.writeDerived` + 事务 CAS 按需物化 + 后台游标回填 + 历史脏行自愈 | `sourceBarrier.cjs`, `schema.cjs`, `indexing.cjs`, `ragStore.cjs`, `overview.cjs`, `ragWorkerHost.cjs`, `ragWorker.cjs`, `backend.cjs` | 生成前自动物化一次即可跑通；后台零启动阻塞异步补齐；暂停/排除/漂移/快照替换全边界绿 |
| **Batch 4** | 修复 Phase 2 `finalizeDocumentIndex` 降级覆盖 | `indexing.cjs`, `indexPipeline.cjs` | Phase 1 高精度 `pdf_outline`/`mineru_headings` 与摘要经 Phase 2 完整保留；删块/staged 仍正确重建 |
| **Batch 5** | 最高 32 并发与效率优化（慢启动 + AIMD + DAG 调度 + 批量落盘 + 修复分页截断 + 低推理/输出预算） | `appSettingsContract.cjs(.d.ts)`, `overview.cjs`, `indexing.cjs`, `retrieval.cjs`, `runs.cjs`, `ragStore.cjs`, `backend.cjs`, `ragWorkerHost.cjs`, `ragWorker.cjs`, `ipcCommandManifest.cjs`, `ragAndMineruOps.cjs`, `overviewWrite.cjs`, `aiCommands.cjs`, `AssistantSidebar.tsx`, `LongDocOverviewPanel.tsx`, `readerPreferencesModelsSection.tsx`, `readerShared.ts`, `appSettingsCache.ts`, `src/types/reader.ts` | 并发 1–32 四端契约一致；慢启动与 AIMD 唯一重试不崩；DAG 仅 `committed` 解锁无死锁；`writeDerived` 批量落盘同事务 + 暂停/致命错误零误判零迟到写；分页 `stoppedByTokenCap` 完整读取 |
| **Batch 6** | 章节卡片划分准确度与有效性优化（大纲语法修复 + 卡片规划与指纹 + 独立刷新命令 + 全端读取与预览 UI） | `src/shared/longDocOutline.cjs(.d.ts)`, 新建 `electron/backend/rag/overviewPlanner.cjs`, `overview.cjs`, `summaryPrompt.cjs`, `indexing.cjs`, `retrieval.cjs`, `schema.cjs`, `ragStore.cjs`, `backend.cjs`, `ragWorkerHost.cjs`, `ragWorker.cjs`, `ragMembership.cjs`, `aiCommands.cjs`, `ipcCommandManifest.cjs`, `ragAndMineruOps.cjs`, `overviewWrite.cjs`, `paperBriefs.cjs`, `LongDocOverviewPanel.tsx`, `src/types/reader.ts`, `desktop.ts` | IEEE/AIAA 层级与负例全对；空分片与套娃标题归零；精确节点集合读取无泄漏；跨粒度指纹缓存一致；独立刷新不降级 `pdf_outline`、不错配旧摘要；桌面/MCP/导出读一致 |
| **Batch 7** | 隔离集成验收、32 并发对照压测与全量门禁收口 | 新增 `tests/ragStructureBackfill.test.ts`、`tests/ragOverviewLegacyOutline.test.ts`、`tests/ragOverviewConcurrencyAndDag.test.ts`、`tests/ragOverviewCardPartitioning.test.ts` + 补充既有测试 | 隔离 `--user-data-dir` 实机复现 + 可控本地 mock 并发 `1/3/6/12/16/24/32` 对照压测 + `Run-Checks.ps1` / `mcp:bundle` / `mcp-doctor --ci` 全绿 |

---

## 五、测试矩阵与验收门禁

### 5.1 新增专项回归测试
- **`tests/ragStructureBackfill.test.ts`**（21 组用例 A01–A20 + A07b）：
  - 旧 ready 索引（151 chunks / 16 页 / 22 路径）恢复；历史 `error` 空占位复位为 `none`；`long_doc_override` `true/false/null` 保留；已有高精度树不覆写；同键双源（`limit=1`）全覆盖；裸键与 `native-library:` 混存不混合、空占位不遮蔽真实分块；**A07b：双别名同来源（`paper_x` 已有树、`native-library:paper_x` 缺树）后台精确模式必补齐后者、不被前者误判 `already_present` 跳过**；无分块/`note`/孤儿/未完成索引不建壳；排除/暂停/歧义/附件缺失不写库、恢复启用后可补齐；来源替换不删旧索引不改 `rag_pdf_sources`；并发建树事务内 CAS 返回 `already_present`；事务回滚一致性；游标中断/损坏/全 blocked 退出；大文档延期不产半树；`close`/`replaceWithSnapshot` 取消旧回调；`readOnly`/`defer` 不自动扫；缺 `section_path`/`node_id` 旧 schema 兼容；Embedding 向量与分块正文零改动。
- **`tests/ragOverviewLegacyOutline.test.ts`**（16 组用例 B01–B16）：
  - 桌面与 MCP 只读估算一致性（零写库、零 LLM、零迁移）；估算后立即生成先物化后生成；后台已物化后生成不重复构树；无分块/全过滤/`running` 写入失败/`running` 前取消均不写脏 `rag_documents`；`running` 后失败与暂停/恢复零重复计费；估算后 `sourceRevision` 或 `sourceSignature` 漂移拦截；读章节期间来源切换保护；多页虚拟树不重复构树；无正文仅标题防计费调用。
- **`tests/ragOverviewConcurrencyAndDag.test.ts`**（14 组用例 C01–C14，覆盖模块 6）：
  - C01：`OVERVIEW_CONCURRENCY_MAX = 32` 四端一致，且按入口区分正确越界语义（设置/core clamp 至 `1–32`，IPC 顶层与嵌套 `request` 及 MCP/CLI schema 拒绝 `33`）；
  - C02：DAG 零屏障调度验证——Chapter 1 全部叶子 `committed` 后，在 Chapter 2 慢叶子尚未结束时即可并发启动 Chapter 1 父节点；同时覆盖“子节点全缓存父节点直接入队”、“缓存父节点遇待重算子节点时同步失效”以及父输入严格按 `ordinal` 排序；
  - C03：LPT 排序验证 + 高并发慢启动平滑派发（`targetConcurrency = 32` 首波受控、平滑爬坡，无 32 路同毫秒打爆）；
  - C04：父节点落盘顺序与防死锁不变量——仅 `committed` 节点解除依赖、批量提交只递减一次、剩余节点全在 `buffered` 且无 HTTP 在途时立即触发刷新（不等待 400ms）；
  - C05：AIMD 429 降速与恢复——传输层 `maxRetries: 0`，首次限流取消剩余慢启动爬坡，同批多个 429 仅减半一次并延长共享冷却、旧 epoch 成功不计入恢复、验证并发 `1 / 8 / 16 / 32` 的恢复阈值分别为 `4 / 8 / 12 / 12`、超预算显式失败、覆盖最终全文汇总限流；
  - C06：致命错误（401/403、`rag_source_revision_mismatch`）通过独立 `StopReason` 立即 fail-fast 中止在途请求，**绝不**被误判为 `paused`；
  - C07：批量落盘 `saveNodeSummariesBatch` 走严格派生写屏障（不删索引/不改 `rag_pdf_sources`），与 `appendAgentRunEventInTx` 同事务提交、并发 1 批大小为 1 且高并发自适应最高 8、无重复 `nodeId`、缺节点或 `sourceSignature` 漂移整体回滚；
  - C08：暂停/定时刷新/收尾竞态——覆盖暂停期间正在提交、定时器触发刷新失败进入主错误通道、正常暂停刷新已成功缓冲且恢复跳过已落盘节点、任务返回后零迟到异步写回；
  - C09：旧 mock `ragStore` 无 `saveNodeSummariesBatch` 时无损回退至 `saveNodeSummary`；
  - C10：零 TTL 同批合并 `checkSource`——注入 `launchStaggerMs = 0` 时同批启动仅检查 1 次，真实 50ms 慢启动每实际派发批次重新检查，且有界预读完成后立即释放读槽位；首次检查完成后立即切换来源，仅相隔 1 ms 的下一批**绝不得**发起 LLM 请求；
  - C11：`overviewLowReasoning`（默认 `false`）显式开启时仅对支持的推理模型在 Chat Completions 与 Responses 请求体注入低推理参数、非推理网关不强注，同时验证 `AssistantSidebar` 保留预设 `reasoningEffort` / `maxOutputTokens`；
  - C12：`maxOutputTokens` 独立克隆不污染共享 `llmConfig`，受预设上限约束，截断后 JSON 解析兜底正确；
  - C13：进度事件携带 `effectiveConcurrency` / `inFlight` / `rateLimited` 且不破坏既有消费方；
  - C14：MCP 批量多篇 `paperIds` 总并发封顶验证（不出现乘法打爆）。
- **`tests/ragOverviewCardPartitioning.test.ts`**（24 组用例 D01–D24，覆盖模块 7）：
  - D01–D05：IEEE/AIAA 编号语法（`paper_mt4h6f7b_a873e978` 的 `I. > II.(A..H) > III.(A, B > 1, 2, 3, C) > IV.`）、中文体系、例题/习题/定理不漂浮、拉宽装饰标题去噪、论文标题根安全归一（不级联误标正文章节）；
  - D06：`subdivideOversizedLeaves` 稀疏 2 分块跳过空段、完整覆盖实际分块且绝不产出套娃标题；
  - D07–D10：`overviewPlanner` 零分块跳过、同父微节合并与预算守门、单子父节点直通、三档粒度对模拟长书 fixture 的压缩；
  - D11：无重试/无中断/无来源变化的确定性执行下，估算调用数、节点集合与 `plannedChapters` 与实际执行 100% 吻合（网络重试另行统计）；
  - D12–D13：持久化规划断点续跑（不依赖内存 `absorbedNodeIds`）、确认卡片 `plannedChapters` 预览与粒度切换、展开卡片二级小节与页码跳转；
  - D14：`rag_refresh_document_structure` 六子用例（成功刷新、无变化原样保留、并发生成隔离、分块指纹安全摘要继承、原生目录防降级、事务回滚）；
  - **D15–D24（Round 4 核心新增）**：
    - D15：整章合并超过 64 个短分块且总预算充足时，修复 `stoppedByTokenCap` 后首尾正文完整进入提示词；
    - D16：30,000-token 大章包含 1 个微节严禁整体折叠，且 `compact` 模式允许递归下钻到三级及更深；
    - D17：合并阅读（`selected_nodes` / `direct_only`）不含被排除后代分块，有效分块无遗漏、无重复；
    - D18：跨粒度切换与重启后按 `unitFingerprint` / `planFingerprint` 复用摘要，叶节点输入未变可复用，不删除被吸收子节点旧摘要；
    - D19：刷新前后结构变化时，未变节点按分块指纹继承摘要，受影响节点及祖先失效，旧 `overview_json` 不误复用为新树 `ready`；
    - D20：刷新与生成并发时，旧结构任务因 `structureFingerprint` 不匹配被拒绝写回新树；
    - D21：缺少高精度输入时，显式刷新不降级已有 `pdf_outline` 原生目录；
    - D22：负例回归——`I./V./X./C.` 歧义、`A.1` 附录、`Outline of the Proposed Method` / `Funding Models`、`Chapter 2 (Part 1)` 与短文档标题均不被误伤；
    - D23：超长全文汇总超预算时分组归并/压缩，额外合成调用与估算/DAG/进度/暂停恢复完全一致；
    - D24：持久化后桌面（`getDocumentOverview`）、MCP（`paperBriefs.cjs`）与笔记导出读到一致的规划章节结果。
- **既有测试增补**：
  - `tests/phase1VisualReparseConcurrency.test.ts`（含 `L73, L90, L400`）与 `tests/r4OverviewMapReduce.test.ts`（含 `L1379` 越界 `33` 拒绝；以及 `L439, L581` 等显式指定 `granularity: 'detailed'` 保留多层 MapReduce 断言）；
  - `tests/r4OutlineTreeDb.test.ts`（`L178-208` 补中间真实分块保留 3 非空分片意图，并锁定 5 个 `NODE_ROLES` 与零 `require()` 契约）；
  - `tests/appSettingsStore.test.ts`：核对新增 `overviewLowReasoning` 键与 `DEFAULT_SETTINGS` 1:1 锁定；
  - `tests/r2TwoPhaseDb.test.ts` / `tests/ragIndexPipeline.test.ts`：Phase 2 保树、空数组不覆盖、`expectedChunkIds` 删块重建、同数换块置空 `node_id` 不变量、staged 替换、摘要继承校验；
  - `tests/r4ReaderUx.test.ts`：5 个入口禁用态、空状态分级文案、`alreadyReady + estimatedCalls=0` 放行、IPC 报错清洗、估算竞态与失效清理、确认卡片并发/低推理/粒度与章节预览交互。

### 5.2 必须全绿的既有契约与门禁
- 定向回归：`tests/r4OutlineTreeDb.test.ts`、`tests/r4OverviewMapReduce.test.ts`、`tests/r4ReaderUx.test.ts`、`tests/r4McpLongDoc.test.ts`、`tests/mcpMineruOverviewJobs.test.ts`、`tests/paperquayCli.test.ts`、`tests/ipcMcpRatchet.test.ts`、`tests/phase1VisualReparseConcurrency.test.ts`、`tests/appSettingsStore.test.ts`、`tests/batch3RagAndMineruD2D5.test.ts`、`tests/ragWorkerHost.test.ts`、`tests/ragPdfSourceBarrier.test.ts`、`tests/ragMembership.test.ts`、`tests/ragStore.test.ts`、`tests/r2TwoPhaseDb.test.ts`、`tests/ragIndexPipeline.test.ts`、`tests/ragStagedRebuild.test.ts`、`tests/lexicalOnlyStatus.test.ts`、`tests/phase3RagAndBackendHardening.test.ts`、`tests/backendStateSyncAudit.test.ts`。
- **Batch 7 并发档位对照压测（可控本地 mock 服务，零真实模型费用）**：在同一隔离数据集上对照并发 `1 / 3 / 6 / 12 / 16 / 24 / 32`，记录端到端耗时、HTTP 峰值在途数、429/503 与实际重试次数、节点写事务数与平均批大小、暂停收尾耗时、已落盘节点恢复重复调用数、最终导览完整率及 JSON 解析成功率（真实网关最佳并发度保留为待实测项）。
- 最终门禁：`git diff --check`、`npm run lint`、`npm run build`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（本地加跑 `npm run mcp:doctor`）、默认全量测试套件（`.\scripts\Run-Checks.ps1`），以及使用 `.tmp-work/` 隔离副本复现旧索引论文估算与生成走查（绝不直接操作 `%APPDATA%\PaperQuay`）。

---

## 六、关键风险与未验证项

1. **已核实但不外推**：`paper_mt4h6f7b_a873e978` 单篇内存构树实测 `5.46 ms`，但全库 188 篇（37,656 chunks）连续后台写库的总耗时、WAL 峰值增长与真实双 Worker 并发延迟，须在 Batch 7 隔离副本压测后校准每轮分块/时间预算。
2. **存量非空旧树升级方式**：历史上已按旧算法建好的低质量/过碎 `rag_nodes` 不会在后台自动覆写，改为由用户在确认卡片显式点击「刷新章节划分（零 Embedding）」按需触发，避免静默改变既有已生成的章节摘要与节点 ID。
3. **无页码/稀疏异常页码旧分块**：若存在极端异常 `page_index` 脏数据，需在 `structureRecovery.cjs` 中加页数上限护栏（参考合理最大页数上限或退化按 chunk 分段），防止合成海量空页段。
4. **32 并发与上游限流平衡**：将并发上限开放到 32 后，不同中转站/官方 API 的 RPM/TPM 与突发 RPS 差异极大；默认并发维持 `3` 不变，高于 `8` 启用慢启动平滑派发并依赖 AIMD 在 429/503 时自动降速、冷却与封顶恢复，真实网关最佳并发度须按服务商实测确定。
5. **低推理模式对不同服务商的兼容性**：`overviewLowReasoning` 默认关闭（`false`），显式开启后仅对已知支持推理强度的模型注入参数，不对未知第三方非推理网关强制注入，并在 UI 清晰标注可一键关闭。
6. **大纲语法升级与既有摘要缓存兼容性**：`longDocOutline.cjs` 修正编号层级后，新生成/显式刷新的树中部分节点的 `nodeId`（如原本错挂的 `n-5` 变为 `n-4-2-1`）会变化；须确保 `matchPreservedNodeSummary` 在刷新结构时优先按标题 + 页码区间安全匹配既有摘要，且绝不在用户未显式刷新时静默重算已有摘要的树。
