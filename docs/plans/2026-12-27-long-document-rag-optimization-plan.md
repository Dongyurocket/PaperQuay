# PaperQuay 长文档（教材 / 长报告 / 学位论文）处理能力深度调研与优化方案

> **文档状态**：**全部 4 个版本已实施完成（`v0.8.2` → `v0.9.0` → `v0.10.0` → `v0.11.0`，2026-12-27）**
> - Release 1（`v0.8.2` / `app-v0.8.2`，Phase 0）：已发布（提交 `60a1ac6`）
> - Release 2（`v0.9.0` / `app-v0.9.0`，Phase 1）：已发布（提交 `a84ddd9`）
> - Release 3（`v0.10.0` / `app-v0.10.0`，Phase 2）：已发布（提交 `4468314`）
> - Release 4（`v0.11.0` / `app-v0.11.0`，Phase 3 & Phase 4）：随本次提交收官发布
> **调研基线**：PaperQuay `v0.8.1`（提交 `ed9ec2b`，Electron 42 + Node `node:sqlite` + `sqlite-vec` + FTS5 + MinerU + MCP 48 Tools → 演进至 `v0.11.0` MCP 49 Tools）
> **目标对象**：100–500+ 页教材、长篇技术报告、硕博学位论文与工程手册（典型规模 15 万–35 万 tokens，约 450–2,750 个分块）
> **历史参考**：接续并刷新 [2026-11-25-long-document-rag-and-overview.md](./2026-11-25-long-document-rag-and-overview.md)（已基于 `v0.8.1` 逐项核对落地状态与新架构契约）

---

## 目录

1. [项目现状分析](#1-项目现状分析)
2. [问题与瓶颈分析](#2-问题与瓶颈分析)
3. [外部技术与开源项目调研](#3-外部技术与开源项目调研)
4. [候选方案对比与选型](#4-候选方案对比与选型)
5. [推荐的整体方案](#5-推荐的整体方案)
6. [与现有项目的结合方式](#6-与现有项目的结合方式)
7. [分阶段实施计划](#7-分阶段实施计划)
8. [预期收益、风险与已拍板决策](#8-预期收益风险与已拍板决策)

---

## 1. 项目现状分析

### 1.1 现有长文档处理全链路

PaperQuay `v0.8.1` 是一套纯本地桌面优先的文献阅读与研究协作系统（无 Python/Docker/外部向量库依赖）。其从 PDF 导入到索引、检索与问答的真实链路如下：

```mermaid
flowchart TD
    A["PDF 导入 (libraryCommands.cjs)<br/>上限 512 MiB / 写入 library.sqlite"] --> B{"解析路径"}
    B -->|"主路径: MinerU Cloud / Local"| C["超 200 页或 200 MB 自动拆片<br/>(pdfSplitter.cjs, 150p/片)<br/>合并后整包 JSON 字符串回传 IPC"]
    B -->|"回退路径: pdf-text"| D["read_binary_file_base64 (64 MiB 上限)<br/>渲染主线程 pdf.js 逐页抽文本"]
    C --> E["渲染主线程分块 (readerRag.ts)<br/>900 字符 / 420 tokens / 120 重叠<br/>保护公式与跨行表头 / 加 Paper+Section 前缀"]
    D --> E
    E --> F["串行批量 Embedding (localRag.ts)<br/>batch=24 / 并发=1 / 重试=2<br/>无 RPM/TPM 限速"]
    F --> G["WAL Writer 线程入库 (rag/indexing.cjs)<br/>rag_chunks + rag_chunks_fts(trigram) + rag_vec_D(float32)<br/>仅全量完成才置 status=ready"]
    G --> H{"检索入口"}
    H -->|"单轮 / 自适应 Seed"| I["WAL Reader 线程混合检索<br/>vec0 KNN + FTS5 + exact -> RRF(k=60)<br/>渲染端近邻/公式/引用补全"]
    H -->|"自适应多轮 Agent"| J["qaAgenticLoop.cjs (默认4轮/10次工具/16k证据)<br/>9 个只读工具 (大纲截断80条/读页限3页)"]
    H -->|"外部 Agent / MCP"| K["electron/mcp (只读直连 rag.sqlite)<br/>48 Tools + 4 Resources + 7 Prompts"]
```

### 1.2 核心现网参数基线（代码实核）

| 环节 | 现网实现与精确参数 | 代码位置 |
| :--- | :--- | :--- |
| **文档导入与解析** | 导入上限 `512 MiB`；MinerU Cloud 超 `200 页`或 `200 MB` 拆为 `<=150 页/片`，并发 `min(tokens.length, 2)`；本地 MinerU 不拆分，超时 `900s`；二进制 IPC `read_binary_file_base64` 硬上限 `64 MiB` | [libraryCommands.cjs:35](../../electron/backend/libraryCommands.cjs#L35)、[mineruCommands.cjs:225-228](../../electron/backend/mineruCommands.cjs#L225-L228)、[fileCommands.cjs:194](../../electron/backend/fileCommands.cjs#L194) |
| **分块与元数据** | `mineru-chunks-v7`：`900` 字符 / `420` tokens（CJK=1, 非CJK=1/3）/ `120` 重叠；保护 `$$...$$` / `\begin{}` 公式；长表按行切分并重复表头；前置 `[Paper: ... \| Section: ...]`；MinerU 记录 `section_id`/`section_path`，`pdf-text` 仅记录 `["Page N"]` | [readerRag.ts:48-73](../../src/features/reader/readerRag.ts#L48-L73)、[ragIndexVersions.cjs:10](../../src/shared/ragIndexVersions.cjs#L10) |
| **嵌入与入库** | 默认 `batchSize = 24`（上限 `100`）；**严格串行 `concurrency = 1`**；`maxRetries = 2`，退避 `400ms / 800ms`，`Retry-After` 上限 `5s`；默认 `float32` 向量存储于 `vec0(source_type partition key, document_key, embedding, chunk_size=32)`；WAL 读写双线程隔离 | [embeddingConfig.cjs:14-16](../../src/shared/embeddingConfig.cjs#L14-L16)、[openAiTransport.cjs:14-16](../../electron/backend/openAiTransport.cjs#L14-L16)、[schema.cjs:419-439](../../electron/backend/rag/schema.cjs#L419-L439)、[ragWorkerHost.cjs:64-116](../../electron/backend/ragWorkerHost.cjs#L64-L116) |
| **检索与融合** | `rag_chunks_fts` 单列 `trigram`（回退 `unicode61`），入库前剥离整行 `[Paper \| Section]`；`vec0` 支持 `document_key IN json_each(...)` 预过滤；三路（Vector + FTS + Exact）用 RRF（`k = 60`）融合；**无重排器（Reranker）**；桌面默认 `topK = 6`（UI 上限 `12`） | [schema.cjs:346-384](../../electron/backend/rag/schema.cjs#L346-L384)、[ragSearch.cjs:20-119](../../electron/shared/ragSearch.cjs#L20-L119)、[readerShared.ts:294](../../src/features/reader/readerShared.ts#L294) |
| **问答与总览** | 默认 `qaRetrievalMode = 'single'`；自适应模式默认 `maxRounds = 4`（仅 3 轮调工具 + 1 轮强制合成）、前端硬编码 `maxToolCalls = 10`、总证据上限 `16,000` tokens；`get_paper_outline` 上限 `80` 条 / `2,500` tok；`read_paper_pages` 上限 `3` 页 / `2,700` tok；Map-Reduce 仅限多篇 `/synthesize`（`paperIds.size >= 2`）；全文概览 `summary-prompt-v6` 为单次 `32,000` tok 截断 | [qaAgenticLoop.cjs:95-99](../../electron/backend/qaAgenticLoop.cjs#L95-L99)、[adaptiveQaPayload.ts:36-38](../../src/features/reader/adaptiveQaPayload.ts#L36-L38)、[qaRetrievalToolbox.cjs:753-818](../../electron/backend/qaRetrievalToolbox.cjs#L753-L818)、[summaryPrompt.cjs:7-216](../../electron/backend/prompts/summaryPrompt.cjs#L7-L216) |

### 1.3 既有历史方案（`2026-11-25`）与 `v0.8.1` 现网状态对照

仓库内已存在一份早期规划 [2026-11-25-long-document-rag-and-overview.md](./2026-11-25-long-document-rag-and-overview.md)（基于 `v0.4.40` 编写）。经逐条核对 `v0.8.1` 源码，其落地状态分化明显——新方案必须**避免重复建设已上线能力，并修补早期规划未覆盖的新增交互链路**：

| 能力领域 | `v0.8.1` 现网状态 | 核验结论与对新方案的启示 |
| :--- | :--- | :--- |
| MinerU `content.level` 标题提取、上下文前缀 `[Paper \| Section]`、长表重复表头分块、短噪声合并、`pdfjs/legacy/build` 主进程打包、WAL 读写双线程、`mineru-preferred` 默认源 | **已落地** | 直接复用，勿推倒重来；其中主进程 `loadPdfJs()`（[pdfMetadataCommands.cjs:40-82](../../electron/backend/pdfMetadataCommands.cjs#L40-L82)）已可直接用于后台无头解析 PDF 原生目录与大文件文本 |
| 自适应多轮检索（`qaAgenticLoop.cjs`）、多篇保溯源 Map-Reduce（`qaSynthesisMapReduce.cjs`）、6 个内置科研技能与 MCP 48 工具 | **已上线但面向短论文设计** | 新方案应直接扩展 `qaRetrievalToolbox.cjs`、`qaSynthesisMapReduce.cjs` 与 `electron/mcp/`，而不是另起炉灶造第二套问答引擎 |
| `rag_chunks` 持久化 `section_id`/`section_path`、`rag_get_chunk_context` 支持 `boundary: 'section'` | **半成品/未贯通** | 底层字段已有，但 `searchVectorChunks` 未透出 `section_id`/`section_path`，前端 `src/services/rag.ts` 未暴露 `boundary`，且缺少 `page_index`/`section_id` 索引 |
| 两阶段渐进索引、并发分批嵌入、失败断点保留、CJK FTS 优化、Reranker、结构化节点树（`rag_documents`/`rag_nodes`）、章节级范围过滤、单篇长文档 Map-Reduce 与可恢复章节总览 | **仍为空白** | 本次优化方案的核心发力点 |

### 1.4 不可违背的架构不变量与 ADR 约束

任何面向 PaperQuay 的长文档优化方案都必须严守以下现网约束：

1. **纯本地零外部运行时（[ADR-0004](../adr/0004-keep-electron-run-as-node-fuse-enabled.md)）**：坚持 Electron + Node `node:sqlite` + `sqlite-vec` + FTS5，不引入 Python、Docker 或独立向量数据库；`src/shared/*.cjs` 保持零 `require()` 并配套 `.cjs.d.ts`。
2. **UPSERT 纪律（[ADR-0001](../adr/0001-upsert-for-core-sqlite-entities.md)）**：核心 SQLite 实体严禁 `INSERT OR REPLACE`，防止触发 `ON DELETE CASCADE` 级联误删引文、标签、附件与问答消息。
3. **无损 RAG 暂停语义（[ADR-0003](../adr/0003-lossless-rag-pause-separate-from-index-clearing.md)）**：`papers.rag_enabled = 0` 时保留已有分块、向量与任何派生结构表，不自动清库、不自动重启计费 API，且所有新增检索/路由/总览入口必须执行 `excludedDocumentKeys` 三点拦截。
4. **全精度 `float32` 向量偏好**：默认保持 `DEFAULT_VECTOR_QUANTIZATION = 'float32'`，不强制启用离线 `int8` 量化，避免触发非预期重嵌或精度损失。
5. **锚点保真与 MCP 只读兼容（[ADR-0002](../adr/0002-tiptap-json-source-of-truth-and-anchor-preservation.md)、[ADR-0006](../adr/0006-mcp-deny-parallel-writes-with-optimistic-locking.md)）**：沉淀到笔记的长文档总览/章节卡必须保留 `paperquay://anchor/<id>` 与 `locatorState` 契约；MCP 直连只读 `rag.sqlite` 时对新表/新列做 `getTableColumns()` 兼容降级。
6. **WAL 单写入者与可重建性**：主进程所有对 `paperquay-rag.sqlite` 的写入统一走 `ragWorkerHost.cjs`；新增节点树、交叉引用与章节摘要表均为可重建派生数据，并纳入 `.pqbackup` 与 `storageGovernanceCommands.cjs` 治理范围。

---

## 2. 问题与瓶颈分析

### 2.1 长文档规模量化基线（100p / 300p / 500p）

基于现网分块上限（`900` 字符 / `420` tokens / `120` 字符重叠，中文教材约 4.5–5.5 块/页、英文教材约 4.0 块/页，取 **4.5 块/页** 中位估算）：

| 规模指标 | 100 页报告 | 300 页学位论文 | 500 页专业教材 | 推导依据（现网源码） |
| :--- | ---: | ---: | ---: | :--- |
| 预估分块数 | ~450（400–550） | ~1,350（1,200–1,650） | ~2,250（2,000–2,750） | [readerRag.ts:48-73](../../src/features/reader/readerRag.ts#L48-L73) |
| 串行 Embedding 请求次数（`batch=24`） | 19 次 | 57 次 | 94 次（至多 115 次） | [localRag.ts:360](../../src/services/localRag.ts#L360) |
| 纯 Embedding 耗时（按 0.8–1.5s/批、无 429） | 15–29 s | 46–86 s | 75–141 s（遇限流 3–8+ min） | 严格 `concurrency = 1` 且无流水线重叠 |
| 首次索引 SQLite 写事务次数 | 20 次 | 58 次 | 95 次 | 每批 1 次 `BEGIN IMMEDIATE` + finalize |
| 原始 `float32` 向量体积（1536d / 4096d） | 2.8 / 7.4 MB | 8.3 / 22.1 MB | 13.8 / 36.9 MB | `chunks × dim × 4 B` |
| SQLite 预估总增量（含 trigram FTS） | ~4.5 / ~9.5 MB | ~14 / ~28 MB | ~23 / ~47 MB | trigram FTS 约为纯文本体积的 2.5–4× |
| 暂存重建峰值额外空间（4096d） | ~10 MB | ~30 MB | ~50–90 MB | `rag_index_staging` 全量拷贝 + WAL |
| MinerU Cloud 拆片数（`150p/片`） | 1 片 | 2 片 | 4 片 | 单 Key 时串行执行，单片超时 `900s` |

### 2.2 已确认的代码/实测瓶颈（Confirmed）

按严重度（P0–P2）与类型（`BUG` / `OPTIMIZE` / `FEATURE`）分类如下：

#### 一、索引构建效率瓶颈

| 编号 | 级别/类型 | 问题与根因 | 精确代码证据 | 对长文档的实际后果 |
| :--- | :--- | :--- | :--- | :--- |
| **I-1** | **P0 / BUG** | **首次索引遇错整篇清零（无失败断点保留）**：`ensurePreparedSourceIndexed` 捕获任何非手动中止错误后调用 `ragReportDocumentIndexFailure`，后端 `reportFailure` 直接执行 `deleteDocumentSourceData()` 清空该文档所有已入库分块、FTS 与向量。叠加 `openAiTransport.cjs` 仅 `maxRetries = 2`、退避 `400ms/800ms`、无 RPM/TPM 限流，极易在长书后半程触发 429 后前功尽弃。 | [localRag.ts:436-474](../../src/services/localRag.ts#L436-L474)、[indexing.cjs:979-1015](../../electron/backend/rag/indexing.cjs#L979-L1015)、[openAiTransport.cjs:14-16](../../electron/backend/openAiTransport.cjs#L14-L16) | 500 页教材跑到第 90/94 批遇限流或瞬时超时，前 2,136 块已付费向量全部被删，被迫从第 0 块重头计费重跑。 |
| **I-2** | **P0 / FEATURE** | **无两阶段渐进就绪（FTS/结构必须等 100% 向量完成才可用）**：`indexDocument` 强制每个分块必须携带合法向量；所有检索查询硬要求 `rag_indexes.status = 'ready'`。 | [indexing.cjs:814-820](../../electron/backend/rag/indexing.cjs#L814-L820)、[ragSearch.cjs:560-570](../../electron/shared/ragSearch.cjs#L560-L570) | 明明本地 1 秒内即可建好目录、页码索引与 FTS5 全文搜索，用户却必须苦等数分钟完成全部 94 批远程 Embedding 才能开始提问或检索。 |
| **I-3** | **P1 / OPTIMIZE** | **严格串行嵌入 + 无网络/写库流水线**：文档内批次串行 `for` 循环等待 `embedRagChunks` → `ragIndexDocument`；批量队列中多篇文档也严格串行。 | [localRag.ts:360-410](../../src/services/localRag.ts#L360-L410)、[ragStagedRebuild.ts:100-136](../../src/features/reader/ragStagedRebuild.ts#L100-L136) | 500 页长书耗时严格线性放大；若按 Provider 上限动态打包并开 3–4 并发 + 写库重叠，纯嵌入耗时可缩短 3–5 倍。 |
| **I-4** | **P1 / BUG** | **64 MiB 二进制 IPC 上限阻断大型教材的 `pdf-text` 提取与健康探测**：导入上限是 `512 MiB`，但 `read_binary_file_base64` 硬限制 `64 MiB`，且在渲染主线程逐字节解码 base64 后同步运行 `extractPdfTextByPdfJs`。 | [fileCommands.cjs:194](../../electron/backend/fileCommands.cjs#L194)、[desktop.ts:78-87](../../src/services/desktop.ts#L78-L87)、[pdfHealthProbe.ts:81-118](../../src/features/reader/pdfHealthProbe.ts#L81-L118) | 64–512 MiB 的扫描/多图教材直接无法建 `pdf-text` 索引，`probePdfForMineruParse` 静默返回 `null` 跳过 OCR 体检。 |
| **I-5** | **P1 / OPTIMIZE** | **渲染主线程同步重解析与重分块（甚至在每次 QA 提问时重复触发）**：`resolveLocalRag` 每次提问都同步调用 `prepareReaderRagDocument` 对整本 2,000+ 块重算分块、去重与签名；`buildRagContextText` 每次重排全部 `mineruBlocks`；索引路径也未复用已有的 `mineruParseWorker.ts`。 | [localRag.ts:593-599](../../src/services/localRag.ts#L593-L599)、[readerRag.ts:1765-1790](../../src/features/reader/readerRag.ts#L1765-L1790)、[useReaderRagIndexActions.ts:241](../../src/features/reader/hooks/useReaderRagIndexActions.ts#L241) | 打开 500 页教材后每次提问都在 UI 主线程同步重分块并卡顿；缺少按批进度条且跨 IPC 取消无法中止在途 180s 的 Embedding HTTP 请求。 |
| **I-6** | **P1 / OPTIMIZE** | **MinerU 长 PDF 拆片无分片级续传，且整包巨型 JSON 跨 IPC 回传**：单 Token 时串行拆片，第 4 片失败会在 `finally` 中清空 `splitWorkDir` 丢弃前 3 片结果；合并后 `JSON.stringify(..., null, 2)` 将几十 MB 字符串直接经 Electron IPC 传给渲染进程。 | [mineruCommands.cjs:1357-1466](../../electron/backend/mineruCommands.cjs#L1357-L1466)、[mineruMerge.cjs:234-264](../../electron/backend/mineruMerge.cjs#L234-L264) | 500 页教材 MinerU 解析失败重试成本极高，且主/渲染进程间序列化拷贝带来显著内存峰值。 |
| **I-7** | **P2 / OPTIMIZE** | **暂存提交单事务过重与表索引缺失**：`commitStagedRebuild` 在单个 `BEGIN IMMEDIATE` 内一次性 `.all()` 加载全部 2,250+ 行 `float32` BLOB 并逐行删旧 `vec0`、插 FTS、重建 `rag_document_vectors`；`rag_chunks` 缺少 `(document_key, source_type, page_index)` 与 `(document_key, source_type, section_id, chunk_index)` 索引。 | [indexing.cjs:1451-1569](../../electron/backend/rag/indexing.cjs#L1451-L1569)、[schema.cjs:175-322](../../electron/backend/rag/schema.cjs#L175-L322) | 暂存切换瞬间 WAL 膨胀并阻塞写通道；按页/按节读取被迫扫描整书全部分块。 |

#### 二、检索效果瓶颈

| 编号 | 级别/类型 | 问题与根因 | 精确代码证据 | 对长文档的实际后果 |
| :--- | :--- | :--- | :--- | :--- |
| **R-1** | **P0 / FEATURE** | **全书平铺竞争 + 极小候选池 + 无章节/页码范围过滤 + 无重排器**：`searchVectorChunks` / `searchFtsChunks` / `search_evidence` / `search_knowledge_base` 均不支持 `pageStart..pageEnd` 或 `sectionId`/`sectionPath` 过滤；500 页教材约 2,250 块在 `topK=6`（候选 `12`）或 Seed `topK=4` 下平铺竞争，且无任何 Reranker 精排。 | [ragSearch.cjs:287-726](../../electron/shared/ragSearch.cjs#L287-L726)、[qaToolDefinitions.cjs:7-11](../../src/shared/qaToolDefinitions.cjs#L7-L11)、[readerShared.ts:294](../../src/features/reader/readerShared.ts#L294) | 面对“比较第 3 章与第 8 章边界条件”或长书多处提及的同一术语，无法按章定向召回；RRF 粗排前 6 块仅覆盖全书 <0.4%，且缺乏交叉编码/列表重排把关。 |
| **R-2** | **P0 / BUG** | **`rag_chunks_fts` 剥离整行 `[Paper \| Section]` 导致章节名不可搜**：`stripChunkMetadataHeader` 把 `Section:` 路径连同 `Paper:` 一起删掉再写入单列 `rag_chunks_fts`，同时 `searchVectorChunks` 第二阶段回表 SQL 完全遗漏 `c.section_id` 与 `c.section_path`。 | [indexing.cjs:947-949](../../electron/backend/rag/indexing.cjs#L947-L949)、[schema.cjs:374](../../electron/backend/rag/schema.cjs#L374)、[ragSearch.cjs:714-745](../../electron/shared/ragSearch.cjs#L714-L745) | 查“悬停性能 涡环状态”时，正文块若只写“该工况下”，FTS5 因没有章节路径列而无法关联到该章节内的正文块；向量命中结果丢失章节坐标。 |
| **R-3** | **P0 / BUG** | **中文 2 字词与短缩写走无序 `LIKE ... LIMIT` 截断后半本书**：`rag_chunks_fts` 用 `trigram` 分词器，无法匹配 <3 字的中文核心词（如“湍流”“旋翼”“阻尼”“模型”，占中文词汇 ~85%）；回退到 `searchExactSignalChunks` 的 SQL `LIKE` 通道时，存在 `LIMIT 120..200` 且**无 `ORDER BY`**。实测 `buildFtsMatchQuery("第3章 边界层 湍流 模型 推导")` 仅产出 `"边界层"`；超 6 字中文滑窗 `i += 2` 跳格漏掉奇数位三元组。 | [ragSearch.cjs:463-485](../../electron/shared/ragSearch.cjs#L463-L485)、[ragQueryUtils.cjs:248-265](../../src/shared/ragQueryUtils.cjs#L248-L265) | 在 500 页中文教材/学位论文里，SQLite 扫满前 120–200 块（通常仅为第 1–2 章）即截断返回，第 3–20 章的全部匹配块连 JS 打分的机会都没有。 |
| **R-4** | **P0 / BUG** | **单本长书在多篇/全库检索中挤占全部向量候选槽位**：实测 `sqlite-vec@0.1.9` 的 `prunedVecRows` 在达到 `safeLimit + 4`（`library` 范围仅 `34` 条）时全局 `break`，**无每篇上限**；下游 `applyPerPaperDiversityQuota` 又把该长书压回 3 条。 | [ragSearch.cjs:677-696](../../electron/shared/ragSearch.cjs#L677-L696)、[localRag.ts:1265-1280](../../src/services/localRag.ts#L1265-L1280) | 只要一本 500 页教材有 34 块距离较近，就能独占整个 `vec0` 返回列表，经多样性截断后其余所有论文的向量召回直接归零。 |
| **R-5** | **P0 / BUG** | **大纲截断、PDF 原生目录失联与 MCP 大纲回退 JSON 解析缺陷**：QA `get_paper_outline` 硬截断 80 条 / 2,500 tokens 且无分页；PDF 原生 `getOutline()` 仅在渲染 UI 按需读取，`outlineSnapshot` 在 `src/` 中从未被任何调用方填充；非 MinerU 文档仅产出 `Page 1..Page 80` 假大纲；MCP `get_paper_outline` 的 RAG 回退路径对 JSON 数组字符串 `section_path` 错误使用 `.split('>')` 而未 `JSON.parse()`。 | [qaRetrievalToolbox.cjs:793-818](../../electron/backend/qaRetrievalToolbox.cjs#L793-L818)、[mineru.cjs:382](../../electron/mcp/domains/mineru.cjs#L382)、[pdfOutline.ts:36-78](../../src/features/pdf/pdfOutline.ts#L36-L78) | 300–500 页教材通常含 120–300+ 级标题，后半本书大纲对 Agent 完全隐身；纯 `pdf-text` 长书无章节导航；MCP 回退返回畸形 `level: 1` 字符串标题。 |
| **R-6** | **P1 / BUG** | **教材级公式编号正则截断与 FTS 全 `OR` 噪声稀释**：实测 `extractFormulaNumbers` 正则 `\d{1,3}(?:\.\d{1,2})?` 将 `(3.2.1)` 截成 `3.2`、将 `(12.104)` 截成 `12.10`、完全漏检附录公式 `(A.12)` / `(B-4)`；FTS 最多 32 词全用 `OR` 拼接，在长书中被高频泛词淹没。 | [ragQueryUtils.cjs:102-123](../../src/shared/ragQueryUtils.cjs#L102-L123)、[ragQueryUtils.cjs:420-425](../../src/shared/ragQueryUtils.cjs#L420-L425) | 教材与学位论文常见的三级公式号、三位数公式号与附录公式号无法触发精确通道加权。 |
| **R-7** | **P1 / FEATURE** | **图表/公式结构断层与全书单中心向量坍塌**：侧边栏 QA **缺少 `list_paper_figures_and_tables` 工具**（`read_paper_figure` 却要求先知道 `blockId`/`pageNumber`）；公式跨块回填仅在单轮渲染端有效，自适应 QA 与 MCP 均缺失；`rag_document_vectors` 把 15 章教材压成 1 个均值向量且按论文版块（Abstract/Conclusion）赋权。 | [qaToolDefinitions.cjs:6-49](../../src/shared/qaToolDefinitions.cjs#L6-L49)、[readerRag.ts:1873-1968](../../src/features/reader/readerRag.ts#L1873-L1968)、[indexing.cjs:222-375](../../electron/backend/rag/indexing.cjs#L222-L375) | 问“表 7.4 与图 12.2 结论差异”时 Agent 盲搜；跨篇知识图谱中长教材语义邻接关系失真。 |

#### 三、回答质量与交互体验瓶颈

| 编号 | 级别/类型 | 问题与根因 | 精确代码证据 | 对长文档的实际后果 |
| :--- | :--- | :--- | :--- | :--- |
| **A-1** | **P0 / FEATURE** | **长文档阅读与证据预算硬顶过低**：默认单轮模式仅 6 块；自适应模式默认 4 轮实为 **3 轮调工具**，前端硬编码 `maxToolCalls = 10`（即使用户把轮次调到 6 也不增长），`read_paper_pages` 硬限 `3 页/次`（`2,700` tok），`EvidenceRegistry` 硬限 `16,000` tokens（即便配置了 128k–1M 模型）。 | [adaptiveQaPayload.ts:36-38](../../src/features/reader/adaptiveQaPayload.ts#L36-L38)、[qaAgenticLoop.cjs:95-255](../../electron/backend/qaAgenticLoop.cjs#L95-L255)、[qaRetrievalToolbox.cjs:753-766](../../electron/backend/qaRetrievalToolbox.cjs#L753-L766) | 满打满算全调读页最多看 30 页（占 500 页书的 6%），跨章节对比、全书脉络梳理、复杂推导追踪极易证据不足或提前停机。 |
| **A-2** | **P0 / FEATURE** | **单篇长文档缺少章节级 Map-Reduce 与分层总览**：`runSynthesisMapReduce` 硬门控在 `effectiveScope !== 'current'` 且 `paperIds.size >= 2`；`summaryPrompt.cjs` 为单次 `32,000` tok 截断，按短论文关键词优先级从后往前丢弃正文且强制输出 12 个论文模板字段。 | [useQaStreaming.ts:535-538](../../src/features/reader/hooks/useQaStreaming.ts#L535-L538)、[aiCommands.cjs:663](../../electron/backend/aiCommands.cjs#L663)、[summaryPrompt.cjs:103-216](../../electron/backend/prompts/summaryPrompt.cjs#L103-L216) | 对单本 400 页学位论文/教材执行全书总结、`/xray` 或跨章 `/synthesize` 时，中间章节被静默裁掉或只看到零碎几块，回答以偏概全。 |
| **A-3** | **P0 / BUG** | **纯 `pdf-text` 长文档点击引用 `[S1]` 跳页失败（且与徽章承诺矛盾）**：`handleSelectQaCitation` 仅在 `flatBlocks`（MinerU 块）中查找目标，未做 MinerU 解析时 `flatBlocks` 为空直接报错“未找到引用对应的结构块”，不回退到 `PdfViewer` 按 `citation.pageIndex` 跳页；但 `locatorState` 却将该引用标为 `page-grounded`（定位已验证可跳原文）。 | [useQaCitations.ts:153-199](../../src/features/reader/hooks/useQaCitations.ts#L153-L199)、[locatorState.cjs:28-33](../../src/shared/locatorState.cjs#L28-L33) | 跳过昂贵 OCR、直接用 `pdf-text` 读 400 页教材的用户无法点击任何 `[S1]` 跳回原文页核验。 |
| **A-4** | **P1 / OPTIMIZE** | **多轮循环缺少上下文压缩与未配置 `contextWindow` 静默失控**：`qaAgenticLoop.cjs` 每轮将完整工具 JSON 和图片直接追加进 `messages` 无历史压缩；Preset 未填 `contextWindow` 时 `computeQaTokenBudget` 返回 `undefined`，跳过全部裁剪（RAG 回退时会把整本 400 页全文直接发给模型导致 400 溢出）；连续 2 轮宽泛搜索命中已见 Seed 块会触发 `zeroRounds >= 2` 提前退出，来不及转向大纲导航。 | [qaAgenticLoop.cjs:179-255](../../electron/backend/qaAgenticLoop.cjs#L179-L255)、[qaHookHelpers.ts:567-596](../../src/features/reader/hooks/qaHookHelpers.ts#L567-L596) | 容易出现长对话中途超窗、报错或过早停止收集证据。 |
| **A-5** | **P1 / FEATURE** | **缺少长文档交互入口与范围选择器**：`QaComposerBar` 仅支持 `当前文档 / 已选 / 全库`，不支持选定“第 3–4 章”提问；`PdfOutlinePanel` 仅能点击跳页，不能“围绕本节提问”；`@page` 硬限 5 页且无 `@chapter`/`@section` 指令；文献库无持久化 `pageCount` 字段；首次提问触发同步懒索引时聊天区无逐批进度条。 | [QaComposerBar.tsx:730-755](../../src/features/reader/chat/QaComposerBar.tsx#L730-L755)、[PdfOutlinePanel.tsx:1-185](../../src/features/pdf/PdfOutlinePanel.tsx#L1-L185)、[readerQaCommands.ts:57](../../src/features/reader/readerQaCommands.ts#L57) | 用户明明知道问题在第 5 章，却被迫让检索器在全书 500 页里大海捞针。 |

### 2.3 尚待实机压测验证的推测（Hypotheses）

以下问题具备明确机制风险，但静态审计无法给出精确量化数值，建议在 Phase 0/Phase 1 实施前以真实 300–500 页中文学位论文与英文教材做隔离基线测试确认：

1. **大库 `sqlite-vec` 暴力扫描延迟拐点**：当单库积累 10–20 本长教材（25,000–50,000 块 × 4096-d `float32` ≈ 400–800 MB）时，`vec0` 结合非分区元数据列 `document_key IN json_each(...)` 的实测 P50/P95 延迟。
2. **渲染主线程卡顿实测耗时**：500 页真实 `content_list_v2.json`（15–30 MB）在 `resolveLocalRag` 每次提问时同步执行 `prepareReaderRagDocument` 的实际毫秒级阻塞时长。
3. **单事务 `commitStagedRebuild` 与 `pdf-lib` 拆片内存峰值**：2,250 块 × 4096-d 暂存切换的 WAL 写入耗时，以及 150 MB 多图教材在 `pdfSplitter.cjs` 中 `PDFDocument.load + copyPages` 的峰值内存占用。
4. **不同基座模型的大纲多轮规划能力**：给 DeepSeek / Claude / GPT / Qwen 暴露分层大纲分页与章节范围检索后，在真实 300 页教材问题集上的 Recall@K 与事实忠实度提升幅度（特别是单向量召回稀释程度与 Reranker 的边际收益）。
5. **非流式章节 Map-Reduce 的体感延迟**：多批次章节 Map 并发执行时，是否需实时向 `RetrievalTraceBlock` 推送逐章进度事件以消除用户“卡死”错觉。

---

## 3. 外部技术与开源项目调研

### 3.1 2024–2026 前沿长文档 RAG 技术实证评估

| 技术方向 | 核心机制与实证数据（2024–2026） | 真实成本与失败边界 | 对 PaperQuay 的适用性判定 |
| :--- | :--- | :--- | :--- |
| **两阶段渐进式索引**（FTS+结构先行 → 后台向量补齐） | Anthropic *Effective Context Engineering*（2025.09）主张先以轻量结构标识符渐进披露；SQLite 单事务写入 1,500 块 FTS5 仅 ~50–200 ms，而远端 Embedding 需数秒至数分钟。 | 工程复杂度低–中；需确保阶段 1 检索能优雅降级为 FTS + 大纲树，且后台分批写库采用短事务避免阻塞读通道。 | **立即采用（P0）**——直击“索引慢、等待久”的第一痛点。 |
| **Token 感知动态打包 + 有限并发 + 内容哈希去重** | OpenAI `/embeddings` 支持单次 2,048 条 / 300K tok；DashScope `text-embedding-v4` 限 10 条/次（USD 0.07/1M tok）；SiliconFlow `Qwen3-Embedding-8B` 约 32–64 条/次（USD 0.04/1M tok）。400 页书（~250K tok）API 成本仅 **USD 0.005–0.02**，并发 4–6 路可在 **4–15 秒**完成。 | 必须按 Provider 差异配置条数与 Token 上限，且哈希须绑定 `(normalized_text, breadcrumb, model_key, dim)` 防止换模错位。 | **立即采用（P1）**——无新依赖、纯工程提速 3–10 倍。 |
| **`sqlite-vec` 扩展特性与 MRL 维度权衡** | 实测 `sqlite-vec@0.1.9` 在 10 万条 × 384-d 上达 54.7 ms P50、0.9999 Recall@10、43.5K/s 批量写入；10 万条 × 1536-d 磁盘扫描约 105 ms、3072-d 约 214 ms（[alexgarcia.xyz](https://alexgarcia.xyz/blog/2024/sqlite-vec-stable-release/index.html)、[nihardaily.com](https://nihardaily.com/posts/vector-search-benchmark-9-setups-006-ms-to-55-ms)）。支持 `float32` 全精度与 `Qwen3-Embedding` / `text-embedding-3` 的 MRL 1024-d 降维（同为 `float32` 精度，扫描快 1.5–3 倍）。 | 官方警告 `partition key` 每个取值应含数百条以上向量，故**不可**把 `document_key` 设为分区键（会拖慢千篇短论文库的全库检索）；PaperQuay 现网用 `source_type` 作分区键 + `document_key` 作元数据列是正确设计，只需修复多篇全局截断即可。 | **保持并调优（P1）**——坚持全精度 `float32`，在设置中推荐支持 MRL 的 1024–1536 维模型以平衡速度与精度。 |
| **本地嵌入（ONNX / `node-llama-cpp`）vs API 嵌入** | `Qwen3-Embedding-8B`（[arXiv:2506.05176](https://arxiv.org/html/2506.05176)）在 MTEB-Eng 75.22 / CMTEB 73.83 / Code 80.68 上全面领先；反观内嵌 `onnxruntime-node` 增加 40–80 MB 原生二进制 + 600 MB–1.2 GB 权重，CPU 跑 1,000 块需 2–6 分钟并引发内存/打包/杀软问题。 | 本机有独立 GPU 的高阶用户可通过 Ollama / LM Studio 暴露本地 OpenAI 兼容端点，无需打进 Electron 安装包。 | **坚持 API 优先 + 可选本地 OpenAI 兼容端点（不捆绑 ONNX）**。 |
| **纯 JS `app_bigram_edge` CJK FTS5 分词** | [cjk-fts-bench](https://github.com/Ray0907/cjk-fts-bench) 在 MIRACL 中/日/韩与 4.6 万条法条实测：`unicode61` 中文仅 **4.9% 召回 / 0.008 nDCG@10**；SQLite 内置 `trigram` 仅 **59.5% 召回 / 0.251 nDCG@10**；纯 JS 预处理 `app_bigram_edge` + 原生 `unicode61` 达 **100% 召回 / 0.429 nDCG@10**（高于 `jieba` 的 0.374 与 `Intl.Segmenter` 的 0.406），延迟 **5.02 ms P50**，零原生 C 扩展依赖。 | 索引体积与当前 `trigram` 接近或更紧凑，查询侧需经过同一套纯 JS `app_bigram_edge` 规范化函数。 | **立即采用（P0）**——零依赖根治 PaperQuay 中文 2 字词漏召与 `LIKE` 截断顽疾。 |
| **结构感知分块 + 确定性面包屑 vs Anthropic Contextual Retrieval** | Anthropic（2024.09）报告 LLM 上下文前缀+BM25+重排降错 67%；但 2026 两项独立复现（[arXiv:2610.10170](https://arxiv.org/html/2610.10170)、[AQUA TR-007](https://www.aquallc.jp/media/research/aqua-tr-007-contextual-retrieval-japanese-en.pdf)）证明：**对有标题结构的学术/技术文档，确定性标题面包屑在密集检索上优于 LLM 上下文（+0.070 nDCG@10），且重排后两者差异归零**；而 400 页书跑 LLM 上下文会增加 30–180 秒耗时与跨块事实泄漏风险。 | 确定性面包屑仅在无标题的纯扫描件/平铺长文中失效，且若直接拼进单列 BM25 会稀释高频章节词 IDF——应存入**独立低权重 FTS5 列**。 | **确定性面包屑+独立 FTS 列（P0）**；LLM 上下文仅作为无目录文档的可选开关（P2）。 |
| **Jina Late Chunking** | [arXiv:2409.04701](https://arxiv.org/abs/2409.04701)：在 BEIR 上平均仅提升 +1.5–1.9% 绝对 nDCG@10。 | 要求访问池化前 token 隐状态，**不兼容标准 `/v1/embeddings` API**，且硬上限 8K tokens 远小于 300 页教材。 | **拒绝（P3）**。 |
| **Hybrid + RRF + Reranker（API 与零依赖 LLM 列表重排）** | [Qwen3-Reranker](https://qwenlm.github.io/blog/qwen3-embedding) 在长文档多语 MLDR 上从 BGE-v2-m3 的 59.51 跃升至 **70.19**（4B/8B）、CMTEB-R 达 **77.45**；[AQUA TR-007](https://www.aquallc.jp/media/research/aqua-tr-007-contextual-retrieval-japanese-en.pdf) 与隆德大学（2026.06）均证实 **Reranker 是整个 RAG 链路性价比最高的单点精度杠杆**（Top-20 失败率减半）。 | 专用 `/rerank` API（SiliconFlow / DashScope / Cohere / Jina）仅增 200–500 ms、USD 0.001–0.002/次；未配置时可用现有快速模型做 Top-25 摘要列表重排（JSON ID 校验 + 失败无缝回退 RRF）。 | **立即采用分层重排（P0/P1）**。 |
| **PageIndex（无向量树导航）vs 混合导航** | 独立对照基准 [pageindex-vs-rag-benchmark](https://github.com/gabe-santana/pageindex-vs-rag-benchmark)（46 题 / 1,797 页）：PageIndex 准确率 **87.0%** 高于 Dense RAG（80.4%）与 Hybrid（78.3%），但每题耗时 **11.4 s vs 2.7 s**、输入 **165K tok vs 3.4K tok（48.7 倍）**、费用 **USD 0.334 vs USD 0.006（55 倍）**。 | 纯树导航在缺目录文档与百篇跨库检索上会失灵，且常规查事实太慢太贵。 | **混合吸收（P0）**：保留 SQLite 混合检索打底，用 MinerU+PDF 原生目录零成本建树赋能 Agentic 工具箱。 |
| **RAPTOR vs 两层 TOC 摘要金字塔** | RAPTOR（ICLR 2024）在 QuALITY 显著提分，但 [GraphRAG-Bench 成本实测](https://bardak.ai/posts/graphrag-cost)显示单本 5.6 万词书入库消耗 **116K LLM tokens**，且依赖 Python UMAP+GMM；VLDB 2026 [BookRAG](https://www.vldb.org/pvldb/vol19/p2358-wang.pdf) 证实利用书籍原生逻辑目录层级优于黑盒语义聚类。 | 按原生目录按需生成“节/章”两层摘要仅需纯 JS，400 页书一次性成本约 USD 0.02–0.05，且摘要必须绑定页码/子块 ID 防止丢失精确数值。 | **拒绝完整 RAPTOR；采用按需两层 TOC 摘要金字塔（P1）**。 |
| **GraphRAG / LightRAG / LazyGraphRAG** | [GraphRAG-Bench](https://bardak.ai/posts/graphrag-cost) 测得单本 5.6 万词书入库消耗 **474K–655K tokens**（推算 400 页教材达 2.1M–2.9M tokens），单次查询 **38K–331K tokens**；隆德大学（2026）与 URV（2026）均证实 LightRAG 在事实/公式类问题上弱于调优后的 Hybrid+Rerank。 | 三元组抽取会拍扁数学推导、边界条件与数值表格，且破坏 `blockId` 精确溯源。 | **单篇长书拒绝 GraphRAG/LightRAG（P3）**；保留 PaperQuay 现有跨篇文献图谱即可。 |
| **确定性交叉引用 1-hop 扩展 + 重排后有界 Auto-Merge** | 纯正则抽取 `Eq. (4.12)`、`式 (3.2.1)`、`Table 2.1`、`Sec. 3.2` 建立 `chunk_xrefs`；[HiChunk (ACL 2026)](https://aclanthology.org/2026.acl-long.1372.pdf) 证明重排后按子节命中占比做 Auto-Merge 显著提升长证据完整性，但 [arXiv:2610.10170](https://arxiv.org/html/2610.10170) 警示切忌在粗排前先做父节截断。 | 零 API 成本、<2 ms 查表；必须限定单文档作用域并设置严格 Token 上限（防上下文膨胀）。 | **采用（P1）**——直击工程教材/论文“详见式(x)/表(y)”断链痛点。 |
| **长上下文直塞 vs 选择性章节注入 + Prompt Caching + SELF-ROUTE** | Chroma *Context Rot*（2025.07）与 ICML 2025 *NoLiMa*（[arXiv:2502.05167](https://arxiv.org/abs/2502.05167)）证明：13 个标称 128K+ 模型中 11 个在 **32K tokens** 即跌破短上下文基线 50%，**同书其他章节作为高度相关干扰项会加速性能退化**。反观 **8K–32K 选择性章节注入 + 前缀缓存**（DeepSeek 命中仅 2–3.3% 价格，Claude/OpenAI 5–10%）既落在高精窗口又极省钱；EMNLP 2024 *SELF-ROUTE* 先走 RAG、不足再升级长读，省 39–65% 成本。 | 切忌把 400 页全书硬塞进上下文；应把“不可变大纲 + 用户当前聚焦章节”置于系统前缀吃满缓存，跨章信息按需由工具召回。 | **采用（P1）**。 |

### 3.2 GitHub 开源项目深度调研（11 个高信号参考项目）

| 项目（Repo / 协议 / 活跃度） | 技术栈 | 长文档核心机制 | 优势与局限 | 对 PaperQuay 适用性 |
| :--- | :--- | :--- | :--- | :--- |
| **[VectifyAI/PageIndex](https://github.com/VectifyAI/PageIndex)**（MIT，⭐41.4k） | Python | 树 JSON `{title, node_id, start_index, end_index, summary, nodes}`；>20 页强制树优先；超大节点（>10 页或 >20k tok）递归拆分；`get_document_structure` → `get_page_content` | **优**：跨页推导与大结构定位极准；**缺**：入库 LLM 建树贵且慢，纯树不适合大库跨篇与符号精确查 | **`直接借鉴思路`**（用 MinerU+PDF TOC 零成本建同构树，保留 `>20` 页阈值与超大节点细分） |
| **[Future-House/paper-qa](https://github.com/Future-House/paper-qa)**（Apache-2.0，⭐9.8k） | Python | `paper_search` → `gather_evidence` → **RCS（按问题对候选块打分+摘要过滤）** → `gen_answer`；显式状态计数驱动多轮 | **优**：学术问答与引用绑定 SOTA，强力滤噪；**缺**：默认逐块调 LLM 摘要极慢极费钱 | **`直接借鉴思路`**（借证据池状态反馈与**可开关的轻量 RCS 压缩过滤**，普通模式跳过） |
| **[tobi/qmd](https://github.com/tobi/qmd)**（MIT，⭐32.3k） | **Node/TS + SQLite + `sqlite-vec` + MCP** | 单 SQLite 承接 FTS5 + `vec0`；`normalizeCjkForFTS`；**强 BM25 短路（首分 ≥0.85 且领先 ≥0.15 跳过查询改写）**；`lex`/`vec`/`hyde` 类型化分流 + RRF(`k=60`) + Top-40 重排；树状上下文前缀 | **优**：与 PaperQuay 同源度最高，本地混合检索工程细节极佳；**缺**：面向 MD/代码，无 PDF 版面/公式/bbox，内嵌 GGUF 增重包体 | **`直接借鉴思路`**（直接迁移强 BM25 短路、Top-40 重排池、类型化子查询分流与 CJK FTS 工程模式） |
| **[asg017/sqlite-vec](https://github.com/asg017/sqlite-vec)**（MIT/Apache-2.0，⭐8.3k） | C 扩展（PaperQuay 已集成） | 单库同事务 `vec0`、`float32` SIMD KNN、分区键与元数据预过滤 | **优**：零外部服务、事务一致、保 `float32` 精度；**缺**：暴力扫描上限约数十万级，需控维度与单篇配额 | **`局部模式复用`**（调优现有 `vec0` 多篇配额与 MRL 维度配置） |
| **[Mintplex-Labs/anything-llm](https://github.com/Mintplex-Labs/anything-llm)**（MIT，⭐69.6k） | Electron + Node + LanceDB + SQLite | **Pin 文档全文与 RAG 检索自动去重**（不挤占 topK/重排槽位）；动态重排候选上限 `min(50, max(10, topN, 10%))` + 无感降级 | **优**：Electron 桌面交互成熟；**缺**：1000 字符平铺切片丢溯源，SQLite+LanceDB 双库割裂 | **`局部模式复用`**（复用“聚焦章节/已注入页与 RAG 去重”和动态重排降级） |
| **[infiniflow/ragflow](https://github.com/infiniflow/ragflow)**（Apache-2.0，⭐95.9k） | Go + Python + ES/Infinity | DeepDoc 版面解析 + **文档类型分块画像**（`paper` vs `book`/`manual`）+ 可选 RAPTOR/KG | **优**：不同文体切片策略成熟；**缺**：重型 Docker 栈（16GB+ RAM），800 页大书开 RAPTOR/KG 易 OOM 与 429 | **`局部模式复用`**（仅借 `paper` vs `book/thesis/manual` 轻量分块画像，拒微服务与默认 KG） |
| **[Cinnamon/kotaemon](https://github.com/Cinnamon/kotaemon)**（Apache-2.0，⭐26.0k） | Python + Gradio | 多策略推理（simple/react/rewoo）+ PDF 引用高亮相关性打分 + MindMap 结构视图 | **优**：长文档人机核验 UX 优秀；**缺**：Gradio 笨重、维护放缓、GraphRAG 延迟高 | **`局部模式复用`**（借鉴章节命中热力/结构视图与引用通道评分展示） |
| **[lfnovo/open-notebook](https://github.com/lfnovo/open-notebook)**（MIT，⭐43.3k） | Next.js + Python + SurrealDB | **按需 Transformations**（将长源文档提炼为持久化章节提纲/洞察）+ 源语境开关（仅摘要 vs 检索 vs 全文） | **优**：契合深度研究心智，反复提问不重复消化整本书；**缺**：SurrealDB 大书入库易 `bad_alloc` | **`局部模式复用`**（借鉴按需生成持久化章节卡片 + 侧边栏“仅大纲摘要 / 章节精读”切换） |
| **[HKUDS/LightRAG](https://github.com/HKUDS/LightRAG)**（MIT，⭐41.3k） | Python | 逐块 LLM 抽实体/关系 + Local/Global 双层检索 | **优**：增量建图比 GraphRAG 省、跨篇主题对比强；**缺**：单本长教材入库烧钱、实体别名爆炸、拍扁公式推导丢 `blockId` | **`仅作反面/边界参考`**（仅借查询意图 Local vs Global 二分路由） |
| **[MODSetter/SurfSense](https://github.com/MODSetter/SurfSense)**（Apache-2.0，⭐17.6k） | Electron + Python Sidecar | 离线多格式文档解析与编辑 Agent | **优**：离线隐私完整；**缺**：Electron 嵌 Python Sidecar 带来巨大安装包与跨平台维护泥潭 | **`仅作反面/边界参考`**（警示坚持纯 Node+SQLite 边界） |
| **[khoj-ai/khoj](https://github.com/khoj-ai/khoj)**（AGPL-3.0，⭐38.5k） | Python + Django | Bi-encoder + FTS + Cross-encoder | **优**：轻量个人库；**缺**：统一固定分块难兼顾短笔记与 300 页长 PDF，无 GPU 重排慢 | **`仅作反面/边界参考`**（印证平铺短块无结构前缀在长 PDF 的失效边界） |

---

## 4. 候选方案对比与选型

基于 PaperQuay `v0.8.1` 的现状与调研结论，围绕长文档优化有四条代表性路线可供选择：

| 评估维度 | 路线 A：仅修 Bug 与调大参数（Flat RAG 微调） | 路线 B：纯 PageIndex 无向量树替代 RAG | 路线 C：引入 GraphRAG / LightRAG 或独立 Python/向量库 Sidecar | **路线 D（推荐）：渐进式结构增强混合架构（两阶段索引 + 结构混合重排 + 树导航 Agent + 按需章节总览）** |
| :--- | :--- | :--- | :--- | :--- |
| **核心思路** | 修 `reportFailure`、开并发嵌入、调大 `topK` 与 `maxRounds` | 用 LLM 抽目录树，查询时全靠 Agent 读目录翻页，放弃向量 | 引入外部 Python/LightRAG/Qdrant/LanceDB 引擎重做检索底座 | 保留现有 SQLite+`vec0`+MinerU+Agentic 框架，叠加两阶段渐进就绪、`app_bigram_edge` FTS、可选 Rerank、确定性节点树、章节范围过滤、交叉引用 1-hop 与按需章节 Map-Reduce |
| **索引构建速度** | 中–高（提速 3–4×，但仍需全量嵌入后才可查） | **极慢且贵**（全书 LLM 建树+逐节摘要耗时数分钟且烧大量 Token） | **极慢且极贵**（单本 400 页书 2M+ LLM tokens，易 OOM/429） | **极快（阶段 1 仅 1–3 秒立即可搜；阶段 2 并发续传提速 3–5×）** |
| **精确/细节检索质量** | 中（仍缺重排、缺中文 2 字词 BM25、缺章节过滤与交叉引用） | 弱–中（摘要漏掉符号/小概念会剪枝跳过正确章节） | 弱–中（三元组拍扁公式推导与表格，丢失 `blockId`） | **高**（`app_bigram_edge` FTS + `float32` 向量 + 章节过滤 + 分层重排 + 公式/图表 1-hop 补全） |
| **全局/跨章回答质量** | **低**（平铺 top-12 仍无法覆盖 500 页全貌，缺章节总览） | **高**（但每题 5+ 轮、165K tok、USD 0.33、11s+） | 中–高（仅擅长实体主题汇总，不擅长严谨公式/章节推导） | **高且可控**（常规查事实 <3s；深度/跨章自动树导航 + 章节级 Map-Reduce + 按需两层摘要金字塔） |
| **多篇/全库扩展性** | 中（需修 `vec0` 单书挤占） | **极差**（无法跨百篇文献初筛） | 高（但双库同步与备份复杂） | **高**（修复单书挤占后，单本长书与千篇文献库共存无冲突） |
| **架构入侵与重构风险** | 极低 | 高（抛弃现网向量/跨篇检索投资） | **极高**（违背 ADR-0004，破坏打包、`.pqbackup` 与 MCP） | **低**（100% 增量扩展现有 SQLite/Worker/Toolbox/MCP，普通短论文零回归） |

### 选型结论

**明确选定路线 D**。理由有三：
1. **不破不立的边界清晰**：PaperQuay `v0.8.1` 已经具备 WAL 双线程 Worker、暂存重建、MinerU 学术分块、自适应多轮工具循环、保溯源 Map-Reduce 与 48 工具 MCP 等扎实资产；路线 B 和路线 C 都会推翻现有底座或违背纯本地零外部服务约束，且在成本、延迟与公式溯源上存在硬伤。
2. **精准对应三大痛点**：路线 A 只能缓解速度与显性 Bug，无法解决“平铺检索失焦、全局/跨章答不全”的结构性问题；路线 D 通过 **两阶段索引（解速度）+ 混合/CJK/重排/交叉引用（解检索）+ 确定性大纲树/章节 Map-Reduce/按需摘要金字塔（解回答）** 形成完整闭环。
3. **成本透明且按需支付**：所有入库增强（PDF 原生目录、去噪节点树、`app_bigram_edge` FTS、交叉引用表、表索引）均是 **零 LLM 成本**的纯本地确定性计算；高成本能力（Rerank、章节摘要金字塔、单篇 Map-Reduce）全部按需触发或受开关控制，绝不偷偷消耗用户 API 额度。

---

## 5. 推荐的整体方案

整体方案采用 **“三层渐进增强、单库零外部依赖、短论文无感兼容”** 架构：

```mermaid
flowchart LR
    subgraph P1["支柱一: 索引提速与韧性"]
        A1["Phase 1 秒级就绪<br/>PDF原生TOC/MinerU去噪树<br/>+ app_bigram_edge FTS5<br/>+ 确定性 xref 交叉引用表"]
        A2["Phase 2 后台并发向量化<br/>Provider动态打包 + 3-4并发<br/>+ 失败保留断点续传<br/>+ SHA-256内容哈希复用"]
        A3["主进程流式大PDF解析<br/>+ 渲染端零重复分块缓存<br/>+ MinerU分片断点续传"]
    end

    subgraph P2["支柱二: 结构感知检索与精排"]
        B1["三路检索修复<br/>双列FTS(正文+章节路径)<br/>+ 范围过滤(page/section)<br/>+ vec0多篇配额预保护"]
        B2["分层精排与短路<br/>强BM25信号短路<br/>+ Rerank API / LLM Listwise<br/>+ 失败无缝回退RRF"]
        B3["重排后上下文补全<br/>确定性1-hop xref补齐<br/>+ 同节有界Auto-Merge"]
    end

    subgraph P3["支柱三: 树导航问答与分层总览"]
        C1["升级Agentic工具箱<br/>分页大纲/范围检索/读节/列图表<br/>+ 长书动态轮次与证据预算<br/>+ 循环内上下文压缩"]
        C2["单篇长文档合成<br/>按章分组Map-Reduce<br/>+ 按需两层TOC摘要金字塔<br/>+ 聚焦章节前缀缓存"]
        C3["交互与溯源闭环<br/>pdf-text跳页修复<br/>+ 章节范围选择器/@chapter<br/>+ 聊天区逐批进度条"]
    end

    P1 --> P2 --> P3
```

### 5.1 自适应长文档触发阈值（保护短论文默认体验）

不改变普通 5–30 页科研论文的既有交互与开销。仅当文档满足以下任一条件时自动标记 `is_long_document = 1`（亦允许用户手动切换）：
- `page_count >= 50`（大纲优先提示阈值参考 PageIndex 设为 `page_count >= 25`）；
- 或有效分块数 `total_chunk_count >= 180`；
- 或文献元数据 `itemType IN ('book', 'thesis', 'report')` 且 `page_count >= 30`。

### 5.2 支柱一：索引构建提速与韧性设计

1. **两阶段渐进式索引状态机（消除“干等数分钟”）**
   - 在 `rag_indexes` 新增 `lexical_ready_at INTEGER` 兼容列（不破坏现有 `status` 枚举与 UI 判定）。
   - **Phase 1（本地同步，1–3 秒内完成）**：分块完成后一次性写入 `rag_chunks`、`rag_chunks_fts`、`rag_documents`、`rag_nodes`、`rag_chunk_xrefs`，立即标记 `lexical_ready_at = now`。此时文档立即可执行关键词检索、公式/图表精查、大纲树导航与逐页/逐节阅读，Sidebar 不再被阻塞。
   - **Phase 2（后台异步，优先级调度）**：若用户正在阅读某章，优先嵌入**当前阅读页所在章 + 前言/导论/总结章**，其余章节后台分批回填至 `rag_vec_<dim>`；每批提交即更新 `indexed_chunk_count` 并推送 `RAG_INDEX_STATUS_UPDATED_EVENT` 驱动聊天区与文库进度条。
2. **断点保留与并发限流嵌入引擎**
   - **根治 `reportFailure` 清零缺陷**：改造 [indexing.cjs:979-1015](../../electron/backend/rag/indexing.cjs#L979-L1015)，失败时**绝不调用 `deleteDocumentSourceData()`**；保留已入库分块与向量，仅记录 `last_error`、`failed_at`、`cooldown_until`，下次重试直接复用现网 `listIndexedChunkIds` 差集续传；同时将暂存表孤儿清理阈值从 1 小时放宽至 24 小时（且对记录了 `rebuild_error` 的暂存任务延长保护期）。
   - **Provider 感知动态打包 + 有限并发 + 自适应退避**：
     - 依据端点/模型画像自动设置单批条数与总 Token 上限（如 OpenAI 64–128 条 / ≤32K tok；SiliconFlow 32 条；DashScope 10 条），同时支持用户覆盖。
     - 文档内采用**滑动窗口并发池（默认 `concurrency = 3`，可配 `1..6`）**，网络嵌入与 SQLite WAL 写批流水线重叠；遇 HTTP 429 自动降速（AIMD：并发减半，指数退避 `1s → 2s → 4s → 8s → 16s`，尊重最高 `30s` 的 `Retry-After`，`maxRetries = 5`）。
   - **跨批次 SHA-256 内容哈希复用**：新增 `rag_chunks.content_hash`（`sha256(embeddingText + modelKey + dim)`），无论是断点重试、编辑单页 `parse-edits` 还是重解析，只对变化块发起远程 Embedding；同时允许跨 IPC 传入 `requestId` 绑定主进程 `AbortController`，实现真正的即时取消。
3. **主进程流式大 PDF 解析、渲染端零重复分块与 MinerU 分片续传**
   - **突破 64 MiB 二进制 IPC 上限**：新增主进程 IPC `pdf_extract_text_pages` 与 `pdf_extract_outline`（直接复用已打包的 [pdfMetadataCommands.cjs:loadPdfJs()](../../electron/backend/pdfMetadataCommands.cjs#L40-L82) 在主进程流式/分片读取本地 PDF，不再经 base64 IPC 搬运整本 200 MB PDF 到渲染进程），同时把 `pdfHealthProbe` 迁至主进程只读采样 5 页。
   - **消除每次 QA 的同步重分块**：在 `localRag.ts` 中缓存 `(documentKey, sourceSignature, extractorVersion) -> PreparedRagDocument`（或当 `status === 'ready'` 且签名一致时直接跳过渲染端 `prepareReaderRagDocument`，近邻上下文改由后台 WAL Reader 的 `rag_chunks` 直接提供）。
   - **MinerU 分片级断点续传与路径交付**：将拆片工作目录持久化到受控缓存目录并记录 `split_manifest.json`（每片完成后落盘状态，失败重跑跳过已完成分片）；合并完成后仅向渲染进程返回**落盘路径与轻量摘要**，大 JSON 由渲染端既有 `mineruParseWorker.ts` 后台线程异步加载。
   - **分块策略按文体微调**：普通短论文维持 `900 chars / 420 tok / 120 overlap`；长文档（`book/thesis/manual`）将冗余重叠从 `120` 降为语义句末最小重叠（`0–60` 字符，依据 Chroma 基准减少 ~12–15% 冗余块与重复命中），并保留已有的公式/表格原子保护。

### 5.3 支柱二：结构感知检索、CJK 强化与分层重排设计

1. **双列 FTS5 + 纯 JS `app_bigram_edge` CJK 分词（零原生依赖根治中文漏召）**
   - 将 `rag_chunks_fts` 升级为**两列 FTS5 虚表**：`CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(body, section_path, tokenize='unicode61 remove_diacritics 2')`（利用 `bm25(rag_chunks_fts, 1.0, 0.35)` 赋予正文 1.0、章节路径 0.35 权重——既让章节名可搜，又不会淹没正文 IDF）。
   - 写入与查询共用纯 JS `normalizeForCjkFts()`（采用实证最优的 **`app_bigram_edge`**：对连续 CJK 字符输出相邻二元组 + 首尾单字，英文/数字/公式符号原样交由 `unicode61` 分词）。
   - **直接效果**：2 字中文术语（“湍流”“旋翼”“阻尼”“模型”）与“第3章”全部进入高效 FTS5 倒排索引（100% 召回、~5 ms），彻底淘汰 `searchExactSignalChunks` 中无序 `LIKE ... LIMIT 120` 截断后半本书的缺陷。
   - 同步修复 `extractFormulaNumbers` 正则，支持 3 级公式号（`(3.2.1)`）、3 位数公式号（`(12.104)`）与字母附录公式号（`(A.12)`、`式(B-4)`）；并对超过 4 个核心词的 FTS 查询实施分层匹配（先尝试核心词 `AND` / 邻近匹配，命中不足再降级 `OR`）。
2. **补齐结构化范围过滤、SQLite 索引与多篇向量配额**
   - **SQLite 复合索引**：在 `rag_chunks` 新增 `idx_rag_chunks_doc_page(document_key, source_type, page_index, chunk_index)` 与 `idx_rag_chunks_doc_section(document_key, source_type, section_id, chunk_index)`（加表内 `node_id` 索引）。
   - **全路径透传结构字段与范围过滤**：
     - 在 [ragSearch.cjs:714-745](../../electron/shared/ragSearch.cjs#L714-L745) 第二阶段回表 SQL 中补选 `c.section_id AS sectionId` 与 `c.section_path AS sectionPath`；
     - 在 `searchVectorChunks`、`searchFtsChunks`、`searchExactSignalChunks` 统一新增可选参数 `pageStart`, `pageEnd`, `sectionIds`, `sectionPathPrefix`（向量路采用适度过采样 + 回表范围过滤，或在指定单节/单章较小时先查符合范围的 `rowid` 集再算精排余弦，确保范围检索 100% 精准不空窗）。
   - **修复多篇/全库 `vec0` 单书挤占**：在 `searchVectorChunks` 的 `prunedVecRows` 循环中，当跨多篇查询时引入按 `documentKey` 计数的软上限（`maxPerPaperInVecPool = max(4, ceil(safeLimit / min(docCount, 6)))`），防止单本 500 页教材在进入 RRF 前就挤干其他文献的向量槽位。
3. **强 BM25 短路 + 分层可插拔 Reranker**
   - **强信号短路（借鉴 `tobi/qmd`）**：若精确通道命中明确公式号/图号/表号，或 FTS 首条得分显著领先（如归一化首分 ≥ 0.85 且领先次条 ≥ 0.15），单轮模式直接跳过 LLM 查询改写，降低延迟。
   - **扩大 RRF 融合候选池至 Top 30–40**（长文档单篇检索 `candidateLimit = 40`），引入两级可选精排：
     - **一级（推荐）**：原生支持 OpenAI/Cohere 风格 `/rerank` HTTP 端点（兼容 SiliconFlow `Qwen3-Reranker-4B/8B`、DashScope `qwen3-rerank`、Cohere、Jina 及本地 Ollama/vLLM rerank 代理），重排 Top-35 → 取 Top-8~12，增加 ~250–500 ms。
     - **二级（零额外配置降级）**：未配置 Rerank API 时，在长文档深度/自适应模式下可选启用**轻量 LLM Listwise 重排**（仅传 `[id] 章节路径 + 前 220 字预览` 给快速模型输出 JSON 排序，严格校验 ID 并在超时/异常时无缝回退 RRF 序）。
4. **确定性交叉引用（1-hop Xref）与重排后有界父节 Auto-Merge**
   - 新增轻量表 `rag_chunk_xrefs(document_key, source_type, src_chunk_id, target_kind, target_label, target_chunk_id)`，Phase 1 纯正则建立公式/图/表/节定义锚点与引用边（零 LLM 成本）。
   - **重排后展开（严禁重排前展开）**：对进入最终上下文的 Top 命中块，① 自动附带其引用的未入选 `Eq./Table/Fig.` 目标块（1-hop，每问上限 4 条 / 1,200 tok）；② 若同一最小子节（`node_id`）内命中 ≥ 2 块且命中占比 > 50%（或总长 ≤ 1,200 tok），自动合并为连贯节段（`Auto-Merge`），恢复完整推导上下文。

### 5.4 支柱三：树导航增强问答、章节级 Map-Reduce 与分层总览

1. **统一结构节点树（`rag_documents` + `rag_nodes`）**
   - 在 `paperquay-rag.sqlite` 中新增两张纯可重建派生表：
     - `rag_documents`：`document_key`, `source_type`, `page_count`, `heading_count`, `doc_type`（`paper/thesis/textbook/report/manual`）, `is_long_document`, `structure_source`（`pdf_outline` / `mineru_headings` / `synthetic`）, `structure_confidence`, `overview_status`, `overview_json`, `overview_model_key`, `updated_at`。
     - `rag_nodes`：`node_id`, `document_key`, `source_type`, `parent_node_id`, `depth`, `ordinal`, `title`, `section_path_json`, `role`（`front_matter/body/appendix/references/index`）, `page_start`, `page_end`, `chunk_start`, `chunk_end`, `token_estimate`, `summary_text`, `summary_status`, `summary_model_key`。
   - **确定性建树优先级**（纯共享模块 `src/shared/longDocOutline.cjs`，零 `require()`）：
     1. **PDF 原生大纲优先**（主进程 `loadPdfJs().getOutline()` 一次性解析所有目标页码，校验页码单调性与覆盖率）；
     2. **去噪后的 MinerU 标题树**（过滤页眉页脚重复行、长句子误标标题与图表题注，基于编号 `1 / 1.1 / 1.1.1 / 第一章` 纠正全平 `level=1/2` 缺陷，并叠加 `parse-edits` 补丁）；
     3. **无目录兜底合成节点**（每 12–15 页合成逻辑分节，确保超长无目录扫描件也可导航与总览）；
     4. **超大节点递归细分**（借鉴 PageIndex：单叶节点 > 12 页或 > 15,000 tokens 自动按二级标题或页块拆分）。
   - 同步修复 [electron/mcp/domains/mineru.cjs:382](../../electron/mcp/domains/mineru.cjs#L382) 未 `JSON.parse(section_path)` 的现网 Bug，并让 QA 与 MCP 共享同一节点树数据源。
2. **升级自适应 Agentic 工具箱与长文档动态预算**
   - **扩展既有工具（零破坏兼容）**：
     - `get_paper_outline`：新增 `maxDepth`（默认对长书先返 `depth <= 1` 或 `2`）、`parentNodeId`、`offset`、`limit`、`query` 过滤，每项返回 `nodeId`, `title`, `depth`, `pageStart`, `pageEnd`, `chunkCount`, `tokenEstimate`, `hasSummary`, `summaryPreview`，彻底消灭 80 条盲截断。
     - `search_evidence`：新增可选 `pageStart`, `pageEnd`, `nodeId` / `sectionPathPrefix` 参数，支持按章精准检索。
     - `read_paper_pages`：长文档放宽至单次最多 `5` 页（Token 上限按模型窗口动态调整至 `4,000` tok），并新增 **`read_section(paperId, nodeId, offsetChunks?, maxTokens?)`** 支持连贯读完整一节。
     - **补齐 `list_paper_figures_and_tables` 到侧边栏 QA 工具箱**（带 `keyword` / `pageStart..pageEnd` 过滤，复用 SQLite 缓存或异步 MinerU 缓存，不再每次同步 `readFileSync`）。
   - **动态缩放长文档预算与循环护栏**：
     - 当 `is_long_document = 1` 且模型 `contextWindow >= 64k` 时，自动将 `maxRounds` 默认建议提升至 `5–6`、`maxToolCalls` 随 `maxRounds * 3` 动态缩放（解绑 `adaptiveQaPayload.ts:37` 硬编码 `10`）、`maxEvidenceTokens` 提升至 `min(32,000, floor(tokenBudget * 0.6))`（对 128k+ 模型，仍严控在 32K 高精甜蜜区内以规避 Context Rot）。
     - **循环内工具输出折叠**：对超过 2 轮的历史 `tool` 结果中已被 `EvidenceRegistry` 登记的重复原文进行紧凑句柄折叠，防止 `messages` 无节制膨胀；未配置 `contextWindow` 时应用安全默认兜底（如 `64,000`）防止 RAG 回退直接发整本 400 页文本。
     - **修订早停策略**：当 `zeroRounds` 触发但尚未调用 `get_paper_outline` 时，注入一次系统提示引导 Agent 改走大纲树路径而非直接认输。
     - **自适应模式恢复指代消解**：在 `adaptive` 模式的 Round-0 Seed 检索前也对含明确多轮指代词的追问执行轻量改写（遇精确公式/术语走强信号短路跳过）。
3. **单篇长文档章节级 Map-Reduce 与按需两层摘要金字塔**
   - **通用化 `qaSynthesisMapReduce.cjs`**：放开 `effectiveScope !== 'current'` 限制——当用户对单本长文档提出全局/跨章问题（如 `/xray`、`/synthesize`、“总结全书假设”“对比第 3/5/7 章实验设置”）时，按 `rag_nodes` 的目标章节分组（`groupSynthesisSourcesByNode`）执行并发 Map 抽取 + 严校 `[Sn]` 溯源 + Reduce 汇总，并实时向 `RetrievalTraceBlock` 发射每章进度事件。
   - **按需可恢复两层章节总览（`electron/backend/rag/overview.cjs`）**：
     - 绝不在导入时强制烧钱自动生成；提供显式「生成长文档导览 / 章节卡片」按钮与按需懒生成（并提前展示预估 Token/费用）。
     - 按 `doc_type`（`thesis` / `textbook` / `report` / `manual`）切换总览模板（例如教材侧重“核心概念—定理公式—章节依赖—习题方法”，学位论文侧重“研究问题—各章贡献—模型假设—实验/仿真验证—结论局限”），自底向上逐节/逐章并发生成并**逐节点落盘 `rag_nodes.summary_text`**（可随时暂停、断点续跑，并记账到现有 `agent_runs`）。
     - 生成后的章节摘要同步写入 `rag_nodes_fts` 供全局路由，并支持一键沉淀为带 `paperquay://anchor` 的持久化研究笔记（借鉴 Open-Notebook）。
     - 顺手修复 `buildPaperSummarySourceKey` 遗漏 `model_key` 的现网缓存键缺陷（[documentReaderSummarySource.ts:53-86](../../src/features/reader/documentReaderSummarySource.ts#L53-L86)）。
4. **选择性章节注入 + Prompt Caching 友好布局 + 关键 UX 修复**
   - **立即修复 `pdf-text` 引用跳页 Bug**：修改 [useQaCitations.ts:153-199](../../src/features/reader/hooks/useQaCitations.ts#L153-L199)，当 `flatBlocks` 中无匹配块但 `citation.pageIndex != null` 时，自动切至阅读视图并滚动 `PdfViewer` 到目标页，使行为与 `locatorState === 'page-grounded'` 一致。
   - **章节范围选择与 `@chapter` 指令**：在 `PdfOutlinePanel` 每节提供「针对本节提问 / 加入问答范围」快捷按钮；`QaComposerBar` 新增可选的当前文档章节范围胶囊；`readerQaCommands.ts` 新增 `@chapter` 指令并把 `@page` 范围上限按模型窗口弹性放宽。
   - **聚焦章节 Prompt Caching 布局 + RAG 去重（借鉴 AnythingLLM）**：当用户锁定单个中等章节（≤20K tokens）深度对话时，将该章不可变大纲与原文置于固定 System/Context 前缀吃满 90–98% 缓存折扣，并在触发跨章 RAG 检索时自动过滤已注入章节的重叠分块，把 Top-K 槽位全留给跨章参考。

---

## 6. 与现有项目的结合方式（避免大规模重构）

本方案严守 **“复用现网骨架、精准修补瓶颈、低耦合挂接增量模块”** 原则，不替换任何核心依赖或存储引擎：

### 6.1 直接复用的现有资产（不动骨架）

| 现有模块 | 复用方式 |
| :--- | :--- |
| [ragWorkerHost.cjs](../../electron/backend/ragWorkerHost.cjs) & [ragWorker.cjs](../../electron/backend/ragWorker.cjs) | 保持 WAL 读写双线程隔离与读优先调度；仅在 `RAG_WORKER_METHODS` 白名单中增量注册节点树/范围查询/总览方法 |
| [ragStagedRebuild.ts](../../src/features/reader/ragStagedRebuild.ts) & `rag_index_staging` | 复用已有暂存表与内容向量复用机制，仅扩展 `content_hash` 匹配与延长失败保留窗口 |
| [readerRag.ts](../../src/features/reader/readerRag.ts) 学术分块内核 | 保留公式保护、长表重复表头、跨页连字与排版归一化，仅按长文档画像调整重叠参数与缓存调用 |
| [pdfMetadataCommands.cjs](../../electron/backend/pdfMetadataCommands.cjs) (`loadPdfJs()`) | 复用已打包进 `extraResources` 的 `pdfjs/legacy/build`，直接承载主进程无头 `getOutline()` 与大 PDF 流式抽文本 |
| [mineruParseWorker.ts](../../src/features/reader/mineruParseWorker.ts) | 复用既有 Web Worker 承担索引链路的大 JSON 解析，不再阻塞 UI 主线程 |
| [qaAgenticLoop.cjs](../../electron/backend/qaAgenticLoop.cjs)、[qaEvidenceRegistry.cjs](../../electron/backend/qaEvidenceRegistry.cjs)、[qaResearchSkills.cjs](../../src/shared/qaResearchSkills.cjs) | 复用既有状态机、证据句柄注册表、`locatorState` 审计与 L1>L2>L3 提示词分层 |
| [qaSynthesisMapReduce.cjs](../../src/shared/qaSynthesisMapReduce.cjs) & `agent_runs` | 复用保溯源 Map-Reduce 验证回填引擎与 Token 记账表，扩展到单篇按章分组与章节总览任务 |
| [storageGovernanceCommands.cjs](../../electron/backend/storageGovernanceCommands.cjs) & [ragMembership.cjs](../../electron/backend/ragMembership.cjs) | 复用每篇串行写锁 `withPaperRagLock`、ADR-0003 暂停守卫与存储治理统计 |

### 6.2 需定向优化的现有模块（最小化改动点）

| 文件路径 | 定向改动内容 | 兼容性保障 |
| :--- | :--- | :--- |
| [electron/backend/rag/schema.cjs](../../electron/backend/rag/schema.cjs) | 增量迁移：`rag_chunks` 加 `page_index`/`section_id`/`node_id` 索引与 `content_hash` 列；`rag_indexes` 加 `lexical_ready_at`；`rag_chunks_fts` 迁至双列 `unicode61` + `app_bigram_edge`；新增 `rag_documents`/`rag_nodes`/`rag_nodes_fts`/`rag_chunk_xrefs` | 纯增量 `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE`，FTS 升级通过 `fts_norm_version` 触发后台无损本地重建（不重调 Embedding API） |
| [electron/backend/rag/indexing.cjs](../../electron/backend/rag/indexing.cjs) | `reportFailure` 不再删库；拆出 `indexDocumentLexical`（Phase 1）与 `attachChunkVectors`（Phase 2）；`commitStagedRebuild` 分批提交减 WAL 尖峰 | 保留旧 `indexDocument` 签名兼容现有单测与笔记嵌入 |
| [electron/backend/openAiTransport.cjs](../../electron/backend/openAiTransport.cjs) & [src/services/localRag.ts](../../src/services/localRag.ts) | 嵌入支持 Provider 动态批大小、有限并发（默认 3）、AIMD 429 退避、跨 IPC `AbortController`、逐批进度推送与 `PreparedRagDocument` 缓存 | 默认行为对短论文透明加速，不改外部设置结构破坏旧配置 |
| [electron/shared/ragSearch.cjs](../../electron/shared/ragSearch.cjs) & [src/shared/ragQueryUtils.cjs](../../src/shared/ragQueryUtils.cjs) | `app_bigram_edge` 查询规范化、双列 BM25 加权、修复公式号正则、淘汰无序 `LIKE` 截断、`searchVectorChunks` 补齐 `section_id`/`section_path` 与多篇配额预保护、统一增加 `pageRange`/`sectionIds` 过滤 | 所有新过滤参数默认 `null`，现有调用方零改动 |
| [electron/backend/qaRetrievalToolbox.cjs](../../electron/backend/qaRetrievalToolbox.cjs) & [src/shared/qaToolDefinitions.cjs](../../src/shared/qaToolDefinitions.cjs) | `get_paper_outline` 分页与摘要化、`search_evidence` 范围过滤、`read_paper_pages` 弹性页数、新增 `read_section` 与 `list_paper_figures_and_tables` | 保持既有工具名与必填参数完全向后兼容 |
| [src/features/reader/hooks/useQaCitations.ts](../../src/features/reader/hooks/useQaCitations.ts) & [electron/mcp/domains/mineru.cjs](../../electron/mcp/domains/mineru.cjs) | 修复纯 `pdf-text` 点击 `[S1]` 跳页回退；修复 MCP `get_paper_outline` `JSON.parse(section_path)`；补齐 `read_paper_content` 按 `sectionId` 读取 | 零破坏纯缺陷修复 + 可选参数扩展 |

### 6.3 建议低耦合扩展的新增模块

1. `src/shared/longDocOutline.cjs`（+ `.d.ts`）：纯函数大纲节点树构建器（PDF 原生大纲优先、MinerU 去噪纠偏、章节角色识别、超大节点细分、交叉引用正则抽取）。
2. `src/shared/cjkFtsTokenizer.cjs`（+ `.d.ts`）：纯 JS `app_bigram_edge` 索引/查询规范化器（Desktop / Worker / MCP 共用，零原生依赖）。
3. `electron/backend/rag/rerank.cjs`：分层重排适配器（原生 `/rerank` HTTP 客户端 + 零依赖 LLM Listwise 重排降级 + 超时回退 RRF）。
4. `electron/backend/rag/overview.cjs`：可恢复两层长文档章节总览引擎（按 `doc_type` 模板并发生成、逐节点持久化、Token 预算估算与 `agent_runs` 记账）。

---

## 7. 分阶段实施计划

五个阶段可独立分支开发、独立过全量门禁、独立合入发版，前置阶段立竿见影见效，不形成“长周期大爆炸合入”：

```mermaid
flowchart LR
    P0["Phase 0: 止血修复与零成本提质<br/>(约 3-4 人日)"] --> P1["Phase 1: 索引提速与两阶段就绪<br/>(约 5-7 人日)"]
    P0 --> P2["Phase 2: CJK FTS + 结构检索 + 重排<br/>(约 5-7 人日)"]
    P1 --> P3["Phase 3: 节点树 + Agentic 升级 + 章节总览<br/>(约 7-10 人日)"]
    P2 --> P3
    P3 --> P4["Phase 4: UX 闭环 + MCP 对齐 + 长文档基准<br/>(约 4-5 人日)"]
```

### Phase 0：止血修复与高 ROI 零成本提质（优先级：P0，约 3–4 人日）

- **目标**：消除最伤体验的已确认 Bug，不引入新表、不改用户配置即可立刻改善长文档可用性。
- **核心工作项**：
  1. 修复 [indexing.cjs:reportFailure](../../electron/backend/rag/indexing.cjs#L979-L1015)，失败保留已嵌入分块与向量，结合 `listIndexedChunkIds` 实现真断点续传；提升嵌入重试与退避上限（`maxRetries = 5`、`Retry-After` 上限 30s）。
  2. 修复 [useQaCitations.ts](../../src/features/reader/hooks/useQaCitations.ts#L153-L199)，纯 `pdf-text` 长文档点击 `[S1]` 回退滚动 `PdfViewer` 到 `pageIndex`。
  3. 修复 [mineru.cjs:382](../../electron/mcp/domains/mineru.cjs#L382) MCP `get_paper_outline` 的 `JSON.parse(section_path)` 缺陷。
  4. 修复 [ragSearch.cjs:677-745](../../electron/shared/ragSearch.cjs#L677-L745)：`searchVectorChunks` 回表补选 `section_id`/`section_path`，并为多篇/全库检索加上单篇向量配额预保护；`rag_chunks` 补建 `page_index` 与 `section_id` 索引。
  5. 修复 [ragQueryUtils.cjs:102-123](../../src/shared/ragQueryUtils.cjs#L102-L123) 公式号正则（支持 `(3.2.1)`、`(12.104)`、`(A.12)`）与 [documentReaderSummarySource.ts:53-86](../../src/features/reader/documentReaderSummarySource.ts#L53-L86) 摘要缓存键补齐 `model_key`。
  6. 在 `localRag.ts` 中缓存 `PreparedRagDocument`，消除每次 QA 提问时渲染主线程同步重分块。
- **验收标准**：定向单测全绿（模拟第 3 批失败重跑零重复计费、500p 单书不挤占多篇检索、纯 `pdf-text` 引用点击跳页成功、`npm run lint && npm run build && npm test` 全过）。

### Phase 1：索引提速、大文件解限与两阶段渐进就绪（优先级：P0，约 5–7 人日）

- **目标**：让 300–500 页教材导入后 **3 秒内可搜可读**，全量向量化耗时压缩 **3–5 倍**，彻底消除 64 MiB 大 PDF 失败与 UI 卡顿。
- **核心工作项**：
  1. 实现两阶段渐进索引（`lexical_ready_at`）：Phase 1 同步写 `rag_chunks` + `rag_chunks_fts` 立即可执行关键词/读页/大纲检索；Phase 2 后台优先队列（当前页所在章优先）并发向量化。
  2. 实现 Provider 感知动态批打包 + 有限并发池（默认 3，AIMD 429 自动降速）+ `content_hash` 增量复用 + 跨 IPC `AbortController` 真取消 + 聊天区/文库逐批进度反馈。
  3. 主进程新增流式 `pdf_extract_text_pages` / `pdf_extract_outline` / `pdf_health_probe`（复用 `loadPdfJs()`），解除 `64 MiB` base64 IPC 上限；索引路径切到 `mineruParseWorker.ts`。
  4. MinerU Cloud 拆片持久化 `split_manifest.json` 支持分片级续传，合并结果改按文件路径交付。
  5. `commitStagedRebuild` 分批提交，降低 4096-d 长书切换时的 WAL 锁阻塞。
- **验收标准**：实机隔离副本压测 1 份 300–500 页真实 PDF（含 >64 MiB 样例），记录并对比优化前后的 Phase 1 就绪时间、总嵌入时间、主线程长帧卡顿与中途断网续传耗费。

### Phase 2：CJK FTS5 升级、结构范围检索、分层重排与交叉引用（优先级：P0/P1，约 5–7 人日）

- **目标**：系统性提升长文档（尤其含大量中英混排、公式、表格的教材与学位论文）的 Recall@10 与 Top-6 精确度。
- **核心工作项**：
  1. 上线纯 JS `cjkFtsTokenizer.cjs`（`app_bigram_edge`）与双列 `rag_chunks_fts(body, section_path)`（加权 `1.0 / 0.35`），通过 `fts_norm_version` 后台平滑重建本地 FTS 索引（零 API 费用），淘汰无序 `LIKE` 截断。
  2. `ragSearch.cjs` 统一支持 `pageStart` / `pageEnd` / `sectionIds` / `sectionPathPrefix` 过滤；实现强 BM25 信号短路（借鉴 `tobi/qmd`）。
  3. 新增 `electron/backend/rag/rerank.cjs` 及设置项：支持专用 `/rerank` API（SiliconFlow / DashScope / Cohere / Jina，推荐 `Qwen3-Reranker`）与可选零依赖 LLM Listwise 重排降级，RRF 融合池扩至 Top-35 → 精排取 Top-8~12。
  4. 新增 `rag_chunk_xrefs` 表与 Phase 1 确定性正则抽取；实现重排后 1-hop 公式/表/图交叉引用补全与同子节有界 Auto-Merge（单段 ≤1,200 tok）。
- **验收标准**：在 20–30 道自建长文档测试题（覆盖中文 2 字词、三级公式号、跨页表、指定章查询）上对比优化前后的 Recall@10、精确引用命中率与查询延迟。

### Phase 3：确定性大纲节点树、长文档 Agentic 升级与章节级 Map-Reduce / 总览（优先级：P1，约 7–10 人日）

- **目标**：打通“先看全书目录树 → 定向查章读节 → 跨章严谨综合”的长文档深度问答与全局导览闭环。
- **核心工作项**：
  1. 落地 `src/shared/longDocOutline.cjs` 与 `rag_documents` / `rag_nodes` / `rag_nodes_fts`（PDF 原生目录优先 > 去噪 MinerU 标题 > 合成页块，支持角色标注与超大节点递归细分），补齐 `paper_processing_status` 持久化 `page_count`。
  2. 升级 `qaRetrievalToolbox.cjs` & `qaAgenticLoop.cjs`：分页/过滤版 `get_paper_outline`、范围版 `search_evidence`、新增 `read_section` 与 `list_paper_figures_and_tables`；长文档动态放大 `maxRounds`/`maxToolCalls`/`maxEvidenceTokens`（上限 32K 防 Context Rot）；加入循环内工具结果折叠、未配置 `contextWindow` 兜底与大纲引导防早停；恢复 `adaptive` 模式指代改写。
  3. 放开 `qaSynthesisMapReduce.cjs` 支持单篇长文档按章分组 Map-Reduce（带逐章流式进度事件）。
  4. 实现 `electron/backend/rag/overview.cjs` 按需可恢复两层章节总览引擎（区分 `thesis`/`textbook`/`report`/`manual` 模板，带预估成本提示、断点续跑、`agent_runs` 记账与一键沉淀为带锚点笔记）。
- **验收标准**：在 300–500 页教材/学位论文上验证：① 全书总览覆盖率（无静默丢失中后部章节）；② 跨章对比问答的引用准确率与 `locatorState` 通过率；③ 总览中途取消后零重复计费续跑。

### Phase 4：交互体验闭环、MCP 契约对齐与回归基准固化（优先级：P2，约 4–5 人日）

- **目标**：把长文档能力自然融入 Reader、Library 与外部 Agent（MCP）日常工作流。
- **核心工作项**：
  1. `PdfOutlinePanel` 新增章节页码区间显示、章节摘要气泡与「围绕本节提问 / 加入范围」入口；`QaComposerBar` 新增章节范围胶囊与 `@chapter` 指令；锁定单章时启用缓存友好前缀布局与 RAG 去重（借鉴 AnythingLLM）。
  2. MCP（`electron/mcp/`）对齐新增只读工具/参数：`get_paper_outline` 分页与节点元数据、`search_knowledge_base` 范围过滤、`read_paper_content` 支持 `sectionId`/`nodeId`、`get_document_overview`；同步更新 `skills/` 契约并跑通 `npm run mcp:bundle && node scripts/mcp-doctor.cjs --ci` 与 `npm run skills:check`。
  3. 将长文档合成基准（500 页 mock + 边界单测）固化入 `tests/`，完善 `storageGovernanceCommands.cjs` 与 `.pqbackup` 对新派生表的统计与重建测试。
- **验收标准**：全量门禁（`lint`、`build`、`test`、7 份 `tsconfig` 零诊断、`mcp-doctor --ci`、`skills:check`、UI 对比度/令牌/a11y 测试）全部通过。

---

## 8. 预期收益、风险与已拍板决策

### 8.1 预期收益量化表（区分机制确定收益与待实测目标）

| 指标维度 | 现状表现（300–500 页长文档） | 优化后预期 | 依据性质 |
| :--- | :--- | :--- | :--- |
| **导入到首次可搜索耗时** | 75–141 s+（需等全量 94 批 Embedding） | **1–3 秒**（Phase 1 FTS5 + 目录 + xref 立即可用） | **机制确定**（纯本地写入，零远端等待） |
| **全量向量化总耗时** | 75–141 s（串行 `concurrency=1`，遇 429 重头清零） | **~15–40 秒**（3–4 并发 + 动态打包 + 失败续传不清零） | **机制确定（理论提速 3–5×）**，具体受 API 限流配额影响 |
| **中文 2 字词 & 章节名检索召回** | 2 字词走无序 `LIKE LIMIT 120` 截断后半本书；章节名被剥离 | 全书 **100% 词项覆盖**，双列 BM25 精准加权（参考基准 nDCG 0.25 → 0.43） | **机制确定 + 外部基准实证**，待本库语料实测复核 |
| **Top-10 精准度与长证据完整性** | Flat RRF 无重排，公式/跨表常断链 | **预计 Top-20 失败率降 35–50%**（Rerank + 章节过滤 + 1-hop xref + Auto-Merge） | **待实测目标**（基于 2025–2026 多语长文档基准外推） |
| **跨章/全书问答覆盖度** | 单轮仅 6 块 / 自适应最多读 30 页 / 概览静默丢中间章节 | **全目录可遍历 + 按章 Map-Reduce + 按需章节摘要金字塔**，覆盖全部目标章节 | **机制确定**，模型综合质量待实测评估 |
| **大文件稳定性与引用核验** | >64 MiB PDF `pdf-text` 报错；无 MinerU 时点击 `[S1]` 失败 | 支持至 512 MiB 流式提取；纯 `pdf-text` 点击 `[S1]` 100% 可跳页 | **机制确定**（直接 Bug 修复） |

### 8.2 主要风险与应对措施

| 风险点 | 触发场景与后果 | 工程应对策略 |
| :--- | :--- | :--- |
| **FTS5 升级首次重建耗时** | 老用户库里已有数万条分块，从 `trigram` 迁到双列 `unicode61 + app_bigram_edge` 时同步建索引可能阻塞启动 | 通过 `fts_norm_version` 触发**后台低优先级分批重建**（在 WAL Writer 线程每 500 块让出事件循环），绝不阻塞冷启动，也不重调任何 Embedding API |
| **并发嵌入触发服务商 429 限流** | 低额度 Key 开 4 并发可能导致频繁限流 | 内置 Provider 画像（如 DashScope 限 10 条/批）+ **AIMD 自适应降速**（遇 429 立刻并发减半并遵守 `Retry-After`）+ 失败断点保留 |
| **Rerank API 未配置或增加延迟** | 多数用户仅配置了 Chat + Embedding Key，或对简单查询敏感 | 默认采用**强 BM25 短路跳过 + 轻量级异步触发**；未配 `/rerank` 时默认保持极速 RRF，仅在用户开启“深度重排”或长文档复杂问句时降级走 LLM Listwise 重排，并设严格超时回退 |
| **长文档 Map-Reduce / 章节总览消耗超预期 Token** | 对 500 页教材误点全书总览可能产生显著 API 费用 | **严禁入库自动生成**；执行前先做确定性 Token 估算并展示明确费用/章数确认弹窗；优先允许用户指定便宜高速模型（如 Flash 类模型）跑 Map/摘要，支持逐章暂停与续跑 |
| **PDF 原生目录质量参差不齐** | 部分扫描 PDF 原生目录错页、缺失或全平级 | `longDocOutline.cjs` 实施页码单调性/覆盖率置信度校验，低置信度自动回退至“去噪 MinerU 标题树”或“12–15 页合成节”，并把 `structure_confidence` 透传给 Agent 提示谨慎依赖 |
| **新派生表导致数据库体积膨胀或备份异常** | `rag_nodes` / `rag_chunk_xrefs` 随删库残留孤儿行 | 全部挂载在 `paperquay-rag.sqlite` 且在 `removeDocumentIndex` / `pruneOrphanRagIndexes` 中原子级联清理；全部标为可重建派生数据，纳入 `storageGovernanceCommands.cjs` 可视化统计 |
| **循环内预算放大导致慢/费或 Context Rot** | 长文档放宽至 6 轮 + 32K 证据后简单查询变慢 | 仅对 `is_long_document = 1` 生效；维持 **32K 硬天花板**（遵循 NoLiMa / Context Rot 实证边界）；简单查事实依赖 1–2 轮早停，只有需要跨章钻取时才动用高轮次预算 |
| **破坏现有普通短论文回归体验** | 改动 `ragSearch.cjs` 或 `qaAgenticLoop.cjs` 误伤 10 页论文的检索排序 | 严格执行长文档阈值门控 + 保留现有 60+ 回归测试套件 + 阶段合入前跑齐全量门禁（含 MCP 与 UI 审计） |

### 8.3 已拍板决策（2026-12-27 锁定）

以下 5 项关键产品与工程取舍已全部按方案建议拍板锁定，作为后续分版本实施的权威基准：

1. **FTS5 升级策略（Phase 2 / `v0.10.0` 落地）**：**已拍板**——将 `rag_chunks_fts` 从单列 `trigram` 升级为**双列 `unicode61 + app_bigram_edge`（正文权重 `1.0` + 章节路径权重 `0.35`）**，通过 `fts_norm_version` 在本地后台一次性无损重建 FTS（零 API 费用）。
2. **默认嵌入并发与批大小（Phase 1 / `v0.9.0` 落地）**：**已拍板**——采用**默认并发 `3`（可配上限 `6`，遇 HTTP 429 自动 AIMD 降速退避至 `1`）+ 按 Provider 自动适配批大小与 Token 上限**（支持用户覆盖）。
3. **重排器（Reranker）支持范围（Phase 2 / `v0.10.0` 落地）**：**已拍板**——同时提供 **① 原生 `/rerank` API 配置项（兼容 SiliconFlow / DashScope / Cohere / Jina）** 与 **② 未配 Rerank API 时的可选零依赖 LLM Listwise 重排降级开关**（异常/超时无缝回退 RRF）。
4. **长文档自动识别阈值（跨版本元数据对齐，Phase 1 起对齐字段、Phase 3 启用门控）**：**已拍板**——默认设定为 **`page_count >= 50` 或 `total_chunk_count >= 180`（大纲树优先引导阈值 `>= 25` 页）**，并支持单篇文档手动开关。
5. **章节总览产物落点（Phase 3 / `v0.11.0` 落地）**：**已拍板**——按需生成的两层章节摘要**默认持久化在 `paperquay-rag.sqlite` 的 `rag_nodes` 中供检索与侧边栏复用 + 提供一键导出/同步为带 `paperquay://anchor` 的 PaperQuay 笔记**（严格保持不自动改动 Obsidian Vault 的既有原则）。

### 8.4 分版本发布路线图（`v0.8.2` → `v0.11.0`）

| 批次 / 版本 | 标签 | 对应阶段 | 核心交付范围 | 独立门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **Pre-Batch** | 无标签 | 计划定稿 | 锁定第 8.3 节 5 项决策并归档本路线图至 `main` | `git diff --check` |
| **Release 1：`v0.8.2`** | `app-v0.8.2` | **Phase 0**（止血修复与零成本提质） | `reportFailure` 断点保留不删库、嵌入重试/退避上限提升、`rag_chunks` 复合索引、`searchVectorChunks` 补齐 `section_id`/`section_path` 与多篇配额预保护、公式编号正则修复、MCP `section_path` JSON 解析修复、纯 `pdf-text` 引用点击跳页回退、`PreparedRagDocument` 缓存与摘要缓存键补齐 `model_key` | 全量 `lint` / `typecheck` / `build` / `test` / `mcp:bundle` / `mcp-doctor --ci` / `version:check` |
| **Release 2：`v0.9.0`** | `app-v0.9.0` | **Phase 1**（索引提速、大文件解限与两阶段渐进就绪） | `lexical_ready_at` + `content_hash` 两阶段渐进索引（FTS/读页秒级就绪、当前页所在章优先后台并发回填）、Provider 感知动态打包 + 默认并发 `3`（上限 `6`）AIMD 429 降速 + 跨 IPC `AbortController` 真取消、主进程 `loadPdfJs()` 流式提取突破 64 MiB 上限、MinerU 分片 `split_manifest.json` 续传与路径交付、`commitStagedRebuild` 分批提交、聊天区与文库逐批进度 UI | 上述全量门禁 + UI 令牌/对比度/窄屏与 `axeAudit` 0 违规 |
| **Release 3：`v0.10.0`** | `app-v0.10.0` | **Phase 2**（CJK FTS5 + 结构范围检索 + 分层重排 + 交叉引用） | `cjkFtsTokenizer.cjs`（`app_bigram_edge`）与双列 `rag_chunks_fts(body, section_path)` 后台无损重建、检索范围过滤（`pageStart..pageEnd` / `sectionIds`）、强 BM25 短路、原生 `/rerank` API + LLM Listwise 降级重排、`rag_chunk_xrefs` 1-hop 公式/图表补全与重排后有界 Auto-Merge | 全量门禁 + 长文档检索评估集回归 |
| **Release 4：`v0.11.0`** | `app-v0.11.0` | **Phase 3 & Phase 4**（节点树 + Agentic 升级 + 章节总览 + UX/MCP 闭环） | `longDocOutline.cjs` 与 `rag_documents`/`rag_nodes`/`rag_nodes_fts` 确定性节点树、Agentic 工具箱分页大纲/`read_section`/`list_paper_figures_and_tables` 与动态预算（32K 上限）、单篇按章 Map-Reduce、按需两层章节总览引擎与锚点笔记导出、章节范围选择器/`@chapter` 指令、MCP 与 `skills/` 契约对齐及长文档合成基准固化 | 全量门禁 + `skills:check` + UI/a11y 审计 |
