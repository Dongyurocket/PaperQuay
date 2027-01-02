# PaperQuay 知识库 MCP 接入指南

> 适用版本：v0.18.1。更新日期：2027-01-02。

PaperQuay 基于**单核心 Operation Catalog**（`electron/core/operations/*` 纯静态 105 项定义 + `electron/core/schemaValidator.cjs` + `electron/core/operationCatalog.cjs` + `electron/core/buildUnifiedCatalog.cjs`）同时提供两套全量外部接口：

- **MCP stdio 服务（`paperquay-knowledge-mcp`）**：支持 `2025-06-18`、`2025-03-26` 与 `2024-11-05` 协议协商、标准工具 `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）与 `PAPERQUAY_MCP_PROFILE=full|core` 档位切换。协商到 `2025-03-26` 或 `2025-06-18` 时，工具成功响应（普通 JSON 对象；`read_paper_figure` 附带图片时为其元数据对象）和失败响应（结构化错误信封）都会额外提供 `structuredContent`；旧客户端继续使用 `content[0].text` 中的 JSON 文本。
- **`pq` 独立 CLI（`bin/paperquay-cli.cjs` / 打包产物 `resources/paperquay-mcp/cli.cjs`）**：投影全部 105 项统一操作，零 MCP 工具 Schema 上下文开销、无 MCP 调用超时限制，支持 `--json` / `--jsonl` 流式进度、`--input-json @file`、`--allow-parallel`、`--password-stdin` 与 `SIGINT` 优雅取消（见[单核心 `pq` CLI 使用说明](#单核心-pq-cli-使用说明)）。

Antigravity、Claude Code、Codex、Cursor、Proma、Pi 等外部 Agent 可检索文献库、知识库正文、图表、侧边栏问答记录和笔记，也可执行批量 RAG 建索引、MinerU 解析、长文档导览生成、对比矩阵维护、存储审计回收、查重合并、非密钥公开设置读写与无密钥加密备份。写入操作受双档位安全护栏、跨进程租约与进程内写串行队列约束。

服务版本与应用版本一致。客户端以 `initialize` 返回的 `serverInfo.version`、`paperquay://server/capabilities` 和 `tools/list` 为准，不要把本文参数当作固定接口。

## 特性

- **直连本地数据**：服务直接读写 `<数据目录>` 下的 SQLite，查询不需要桌面应用运行。
- **单核心双入口与双 Profile**：MCP 与 `pq` CLI 共用同一 Operation Catalog 与底层服务；MCP 默认 `PAPERQUAY_MCP_PROFILE=full`（全部 105 工具），上下文紧张的客户端可设为 `PAPERQUAY_MCP_PROFILE=core`（21 个高频核心工具：14 只读 + 7 写入，其余操作随时可用 `pq` CLI 调用）。
- **可定位的证据**：`search_knowledge_base`、`read_paper_content` 与 `list_paper_figures_and_tables` 返回文献 ID、页码、结构块 ID 与程序化 `locatorState`（`page-grounded` / `structure-grounded` / `source-limited`），可用于生成 `(Paper Title, P.x)` 引用并显式标注定位强度。
- **混合检索与可选重排**：配置 Embedding 后，知识库和笔记检索使用向量 + FTS5 + `exact` + RRF；`search_knowledge_base` 支持 `rerank: true`（使用桌面端 Rerank 端点或 LLM listwise 回退，不可用时无敏降级为原 RRF 排序）。未配置 Embedding 或调用失败时降级为关键词检索并返回 `warning`。
- **双写档位与两大不可逾越底线**：默认严格档在桌面应用运行时拒绝写入，也支持显式开启**自主并行写模式**（`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / 设置页 `mcpAllowParallelWrite` / CLI `--allow-parallel`）按 Class A/B/C 分级协调；无论何种档位均严守**零明文密钥隔离**与**数据库/文件物理安全**，见[写入安全护栏](#写入安全护栏)。

## 工具一览

共 105 个工具：52 个只读，53 个写入。所有写入工具都接受 `allowWhileAppRunning`，默认 `false`（CLI 中该参数不作为子命令 flag 暴露，统一改由全局 `--allow-parallel` 授权）。服务同时提供 5 个 MCP Resources/模板（见[MCP Resources](#mcp-resources)）与 7 个内置 MCP Prompts（见[MCP Prompts](#mcp-prompts)）。图表目录中的 `kind: "chart"` 与普通 `kind: "image"` 分开统计；传 `kinds: ["image"]` 时不会把图表混入普通图片结果。

### `PAPERQUAY_MCP_PROFILE` 档位切换（`full` / `core`）

| Profile | 环境变量 | 暴露工具数 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `full`（默认） | `PAPERQUAY_MCP_PROFILE=full`（或省略） | 105 工具（52 只读 + 53 写入） | 默认完整能力面，适合无终端或全量 MCP 客户端 |
| `core` | `PAPERQUAY_MCP_PROFILE=core` | 21 工具（14 只读 + 7 写入） | 上下文窗口紧张或已配合 `pq` CLI 使用的客户端；`initialize` 的 `instructions` 与 `paperquay://server/capabilities` 自动对齐裁剪后的工具集，绝不引用未暴露工具 |

`core` 档暴露的 21 个高频工具：`search_papers`、`get_paper_details`、`get_paper_brief`、`get_paper_outline`、`read_paper_content`、`import_pdfs`、`update_paper`、`get_library_overview`、`list_categories`、`search_knowledge_base`、`list_rag_index_statuses`、`index_papers`、`trigger_mineru_parse`、`get_index_job_status`、`cancel_index_job`、`search_notes`、`get_note`、`create_note`、`update_note`、`inspect_runtime_diagnostics`、`get_app_settings`。

### 只读：文献、知识库与笔记检索

| 工具 | 说明 | 主要参数 | 返回 |
| :--- | :--- | :--- | :--- |
| `search_papers` | 检索文献元数据与解析/索引状态 | `query`、`tag`、`tags`、`tagMatchMode`（`all`/`any`）、`excludeTags`、`tier`/`tiers`（`T1`/`T2`/`T3`/`ref`/`archive`/`unassigned`）、`itemType`、`missingFields`、`missingMode`、`categoryId`（非系统分类含后代）、`author`、`yearFrom`/`yearTo`、`ragEnabled`、`ragIndexStatus`（含 `lexical-only`）、`mineruStatus`（`parsed`/`missing`/`unknown`）、`includeProcessingStatus`、`sort`、`limit`（默认 10，上限 200）、`offset` | 文献列表，含 `tier`、`categoryIds`、`affiliations`、`referenceCount`、`hasTranslatedPdf`、`ragEnabled`（启用 `includeProcessingStatus` 时另含 `ragIndexStatus`/`mineruStatus`/`sourceStatus`）；另含 `matchedTotal`、`offset`、`hasMore`、`nextOffset` |
| `get_library_overview` | 文库家底汇总 | `includeTags`、`recentLimit`、`topCategories` | 文献/收藏/未分类/附件数量、分类分布、最近入库、RAG 就绪与失败数、笔记统计、可选热门标签 |
| `get_paper_brief` | 单篇精读上下文 | `paperId`、`includeOutline`、`outlineLimit`（1–200，默认 30）、`outlineMaxDepth`（1–6，默认 2）、`includeAiSummary`（默认 true）、`includeAnnotations`、`annotationLimit`、`referenceLimit` | 元数据、附件、索引、关联笔记、大纲及 `outline.returned`、`outline.truncated`、`aiSummaryMeta` |
| `get_document_overview` | 读取已持久化的长文档导览与章节卡片（零 LLM 调用） | `paperId`（必填）、`includeNodeSummaries`（默认 true）、`maxDepth`（1–4，默认 2）、`offset`（默认 0）、`limit`（1–100，默认 50） | `overviewStatus`、`overview`、`staleOverview`（结构刷新后保留历史可查看导览）、`docType`、`granularity`、`planFingerprint`、`structureFingerprint`、`pageCount`、`isLongDocument`、`chapters`（与桌面端/导出一致的规划章节卡片）、分页 `nodes`、`completedNodeCount`、`locatorState`；旧库无结构表降级返回 `overviewStatus: "none"`；`ragEnabled: false` 返回 `ragPaused: true` 且不泄露 RAG 内容 |
| `estimate_document_overview` | 预估长文档两层导览 Token 与 LLM 调用次数（零 LLM 调用，缺树旧索引纯只读派生估算） | `paperId`（必填）、`sourceType`（`mineru-markdown`/`pdf-text`）、`docType`、`granularity`（`compact`/`standard`/`detailed`）、`includeCompleted`（默认 false）、`excludeRoles` | 确定性 Token 预算、预计调用次数、`plannedChapters`、`planFingerprint`、`structureFingerprint`、`outlineOrigin`、`documentGroupCount` 与 ADR-0003/双来源快照状态 |
| `get_paper_outline` | 分层分页章节大纲 | `paperId`、`maxDepth`（1–6；`rag_nodes` 长文档缺省 2，其余缺省 3）、`parentNodeId`、`offset`（默认 0）、`limit`（1–200，默认 80）、`query` | 优先读取 `rag_nodes`（含 `rag_documents`：`structureSource`/`structureConfidence`/`isLongDocument`/`outlinePreferred`/`pageCount`/`docType`）返回带 `nodeId`/`parentNodeId`/`depth`/`role`/`sectionPath`/`pageStart`/`pageEnd`/`pageNumber`/`chunkCount`/`tokenEstimate`/`hasSummary`/`summaryPreview`/`locatorState` 的分页 `sections`/`nodes`；缺失或被排除时回退 MinerU 标题块（叠加 PDF.js 修复补丁与 `parse-edits`）及 `rag_chunks` |
| `list_paper_references` | 某篇的参考文献 | `paperId`、`limit`（上限 200）、`offset`、`resolveInLibrary` | 序号、DOI、标题、作者、年份、期刊；`inLibrary`/`paperId` 标记库内匹配 |
| `list_missing_cited_papers` | 统计本地库高频被引用但尚未导入的候选文献 | `minCitations`（默认 2）、`limit`（默认 50）、`offset` | 候选文献按被引用次数排序，含 DOI、标题、年份与引用来源篇数 |
| `export_citations` | 导出多格式引用（与桌面端统一引擎字节一致） | `paperIds`（1–50）、`format`（`bibtex`/`ris`/`csl-json`/`gbt7714`/`apa7`/`ieee`/`latex-cite`）、`includeAbstract` | 格式化文本、条数与 `missingPaperIds` |
| `list_annotations` | PDF 高亮与区域批注 | `paperId`、`type`、`pageNumber`、`limit`、`offset` | `pageIndex`、`pageNumber`、原文、批注、颜色、bbox、笔记 ID |
| `list_pdf_bookmarks` | 列出单篇文献保存的 PDF 书签 | `paperId`（必填） | 页码、标题、颜色、备注与时间戳列表 |
| `list_comparison_matrices` | 列出文献对比矩阵或读取单个矩阵全部列与单元格 | `matrixId`（可选）、`limit`（默认 50）、`offset` | 矩阵摘要列表；传 `matrixId` 返回完整列定义与全部单元格 |
| `get_paper_details` | 读取单篇详情 | `paperId`（必填） | 完整元数据（含 `tier` 与 `authorDetails[].rorId`）、摘要、笔记、AI 概览、分类 ID、`ragEnabled`、`attachments`（含 `language` BCP 47 标签；`kind: "pdf"` 为原版，`"translated-pdf"` 支持多语种/多版本翻译版） |
| `get_paper_graph_neighbors` | 单篇知识图谱邻域（引用、语义、关系、合作者、笔记） | `paperId`（必填）、`includeCitations`/`includeSemantic`/`includeCustomRelations`/`includeCoAuthors`/`includeNotes`、`semanticNeighbors`（默认 8）、`minCenteredCosine`（默认 0.15）、`bridge`（默认 `true`）、`limit`（默认 20） | `citations.cites`/`citedBy`、`semanticNeighbors`（含 `similarity`/`isBridge`）、`customRelations`、`coAuthors`（遵循确定性归一与已确认 `author_aliases`）、`linkedNotes`、`meta`；缺 RAG/笔记库时降级附带 `warnings` |
| `get_library_graph_summary` | 全局知识图谱分析（引文枢纽、作者变体、机构与社区） | `topN`（1–50，默认 15）、`includeCitationHubs`、`includeAuthorVariants`、`includeTagCooccurrence`、`includeInstitutions`、`includeCommunities`（默认 false）、`includeIsolated` | `overview`（含仅统计 `rag_enabled != 0` 的语义覆盖率）、`citationHubs`（`topCited`/`topCiting`）、`authorVariants`（带常见姓氏防误合并守卫）、`tagCooccurrence`、`institutions`（覆盖率/热门机构/跨校合著对）、`isolatedPapers`、可选 `communities` |
| `list_graph_relations` | 列出自定义知识图谱关系边 | `nodeId`（`paper:<id>`、`note:<id>` 或裸 `paperId`）、`label`、`limit`（1–200，默认 50）、`offset` | 自定义边列表（含 `id`、`source`、`target`、`label`、`description`、`weight`、`updatedAt`）及分页信息 |
| `list_author_aliases` | 列出已确认的作者别名规则与疑似作者变体簇（含东亚连写/连字符变体） | `includeVariantCandidates`（默认 `true`）、`limit`（1–100，默认 30） | `aliases`（已存规则及 `updatedAt`）、`totalAliases`、`variantCandidates`（含论文数、机构、ORCID 与置信度）、`totalVariantCandidates` |
| `list_categories` | 读取文库分类树（只读 SQLite 连接） | 无 | 系统与用户分类、`parentId`、`sortOrder`、`defaultRagEnabled`、`paperCount`（含后代）、`updatedAt` |
| `list_saved_views` | 列出已保存的文献筛选视图 | 无 | 保存视图列表（ID、名称、筛选条件、排序与置顶状态） |
| `search_knowledge_base` | 检索知识库证据（支持页码/章节/节点范围过滤与可选重排） | `query`（必填）、`paperId` 或 `paperIds`（二选一，最多 30 篇）、`limit`（默认 8，上限 30）、`mode`、`maxChunksPerPaper`、`pageStart`/`pageEnd`（1-based）、`sectionIds`、`sectionPathPrefix`、`nodeId`、`rerank`（默认 `false`） | 证据切片：`paperId`、`paperTitle`、`pageNumber`、`blockId`、`sectionId`、`sectionPath`、`nodeId`、`snippet`、`score`、`channels`、`locatorState`；多篇检索另含 `scopePaperIds`、`retrievalMode`、`warning` |
| `read_paper_content` | 读取文献正文分块（支持按页、锚点邻域或章节/节点读取） | `paperId`、`sourceType`（默认 `auto`）、`pageIndex`、`pageNumber`、`pageStart`/`pageEnd`、`limit`、`offset`，或 `blockId`/`chunkId` + `around`（默认 2）锚定邻域，或 `nodeId`/`sectionId` 章节读取；`maxChars`（500–80000，默认 24000） | 正文、来源及回退信息、章节元信息（`nodeId`/`sectionId`/`sectionTitle`/`pageStart`/`pageEnd`/`pageRange`）、每块和顶层 `locatorState`、`matchedTotal`、`hasMore`、`nextOffset`、`truncated`、`returnedChars`、`maxChars` |
| `read_paper_figure` | 读取单个图表块 | `paperId`、`blockId`、`pageIndex` 或 `pageNumber` 回退定位 | 图注、双标页码、块 ID、块类型、图片或结构化表格文本 |
| `list_paper_figures_and_tables` | 列出 MinerU 图、表、公式与图表块 | `paperId`（必填）、`kinds`（`image`/`table`/`equation`/`chart`）、`pageStart`/`pageEnd`、`limit`（默认 50，上限 200）、`offset` | `{ blockId, pageIndex, pageNumber, type, kind, caption, hasImageAsset, previewText, locatorState }`；图表使用 `kind: "chart"`，传 `kinds: ["image"]` 会排除图表 |
| `get_papers_brief` | 批量获取文献精读上下文 | `paperIds`（1–20，去重保序）、`includeOutline`、`outlineLimit`（默认 15，上限 50）、`outlineMaxDepth`、`includeAiSummary`、`includeAnnotations`、`annotationLimit`、`referenceLimit` | `{ papers, count, missingPaperIds }`；每项含元数据、附件/译版状态、索引状态、裁剪后的大纲、批注与笔记数、引用数 |
| `list_qa_sessions` | 只读列出 QA 会话与蒸馏状态 | `paperId`、`scopeType`（`all`/`paper`/`global`）、`query`、`minMessageCount`（默认 0）、`undistilledOnly`（默认 false）、`limit`（默认 20，上限 50）、`offset` | 分页会话摘要：范围、RAG 模式、目标文献、消息数、`distilledNoteIds`、`paperHasCardNote`、时间与最后消息预览；缺少 QA 表时返回空页 |
| `get_qa_session` | 只读读取 QA 会话及消息 | `sessionId`（必填）、`includeRetrievalTrace`（默认 true）、`includeThinking`（默认 false）、`maxChars`（1000–120000，默认 40000） | 完整会话与按 `seq` 排序的消息，解析 `citations`、`retrievalTrace`、`qaContext`、`attachmentsMeta`，以及来自 `skill_meta_json` 的 `researchSkill` / `locatorState` / `evidenceAudit`，并返回 `truncated`/`returnedChars` |
| `search_notes` | 检索笔记 | `query`、`paperId`、`linkedPaperId`、`pageKind`、`tag`、`type`、`noteIds`、`limit`（默认 10，上限 50）、`mode` | 笔记、`retrievalMode`、每条 `channels`（`vector`/`fts`/`exact`/`like`）、降级 `warning` |
| `get_note` | 只读获取笔记正文及来源元数据 | `noteId`、`offset`、`limit`（默认 12000，最多 20000 字符） | 结构化 `contentJson`（`contentFormat: "tiptap-json"`，超 2 MB 时省略并置 `contentJsonTruncated`）、分页 `contentText`、标签、文件夹、双链、锚点、`updatedAt` 和 `nextOffset`；锚点最多 100 条 |
| `list_note_tags` | 列出笔记标签与使用次数 | `paperId`（可选） | `tag`、`count` |
| `list_note_folders` | 读取笔记文件夹树与版本 | 无 | `id`、`name`、`parentId`、`sortOrder`、`updatedAt`（写入前传给 `expectedUpdatedAt` / `expectedFolderVersions`） |
| `get_notes_index_status` | 盘点笔记 FTS5 全文与向量索引覆盖与滞后状态 | 无 | 覆盖率、滞后/未索引计数、孤儿向量条目与无敏 Embedding 就绪状态 |
| `list_note_trash` | 列出回收站中的软删除笔记 | `paperId`（可选）、`limit`（默认 50）、`offset` | 可经 `restore_note` 恢复的软删笔记列表与删除时间 |
| `list_note_revisions` | 查询笔记修订历史或读取指定修订快照 | `noteId`（必填）、`revisionId`、`includeContent`（默认 false）、`limit`（默认 20） | 修订列表或单个修订的完整 `contentText` 与 `contentJson` |
| `get_note_backlinks` | 查询指向目标笔记的入向 `[[双链]]` 反链与未链接提及 | `noteId`（必填）、`includeUnlinkedMentions`（默认 false）、`limit`（默认 50） | 反链来源笔记列表与可选未链接标题提及 |
| `list_rag_index_statuses` | 全库 RAG 索引与 MinerU 解析状态盘点 | `paperIds`、`categoryId`、`status`（含 `lexical-only`/`ready`/`stale`/`pending`/`failed`/`none`/`excluded`/`paused`/`ambiguous`）、`mineruStatus`、`ragEnabled`、`cursor`、`limit`（默认 100） | 分页状态明细、按状态计数与无敏三布尔就绪态（`configured`/`supported`/`migrationRequired`） |
| `preview_batch_index_papers` | 批量建索引前可选只读预估（非强制门禁） | `paperIds`、`categoryId`、`selectionMode`、`indexMode`（默认 `auto`）、`sourcePreference`、`force`、`enableBeforeIndex`、`resumePaused`、`cursor`、`limit`（默认 200） | 候选文献数、跳过原因、预估分块数与 `resolvedIndexMode` |
| `get_index_job_status` | 查询异步索引/MinerU/概览作业实时进度或列出近期作业 | `jobId`、`kind`、`phase`（`queued`/`running`/`cancelling`/`completed`/`cancelled`/`failed`）、`limit`（默认 20） | 守恒计数（`total`/`queued`/`running`/`succeeded`/`skipped`/`failed`/`cancelled`）与 `perPaperResults[]` |
| `inspect_runtime_diagnostics` | 运行时只读诊断（零明文密钥、零敏感路径） | 无 | Node、SQLite、`sqlite-vec`、PDF.js（CMap/字体/解码器）、Embedding、MinerU、Rerank 与密钥存储的三布尔就绪态 |
| `get_app_settings` | 读取白名单非敏感公开设置与版本（独立公开投影，不触碰密钥） | `keys`（可选） | 白名单公开设置、`revision` 与无敏三布尔 `secretStatus` |
| `audit_storage` | 存储占用与可回收项只读诊断 | `topN`（默认 10）、`includeTopPapers`（默认 true） | RAG SQLite 体积、孤儿索引、单列 `lexicalOnlyCount`（绝不误标为可回收向量）、冗余缓存、向量碎片与 `planHash` |
| `find_duplicate_papers` | 检测重复文献簇（SHA-256 / DOI / 标题模糊相似度） | `titleThreshold`（默认 `0.9`）、`limit`（默认 50）、`offset` | 分页重复簇与匹配依据 |
| `estimate_backup` | 估算无密钥加密备份的体积与条目数 | `preset`（`migration`/`daily`/`custom`，默认 `migration`）、`includeRag`、`includeMineruText`、`includeMineruImages`、`includeDerived`、`includeVault`、`includePdfs` | 预估归档体积、条目数与包含明细 |
| `preview_delete_papers` | 删除前预览（只读） | `paperIds`（必填）、`deleteFiles`、`deleteFilePaperIds` | 每篇 `updatedAt`、附件状态、将删除文件、共享文件、非受管路径；返回 `previewVersion` 供 `delete_papers` 使用 |
| `preview_attachment_change` | 只读预览附件变更 | `paperId`、`action` 及下表同一操作参数 | `before`、`after`、`affectedFiles`、`affectedLocators`、`affectedJobs`、`warnings`、`blockedReasons`、`previewVersion`、`expectedUpdatedAt` |
| `list_attachment_history` | 列出文献历史与解绑 PDF 变更记录 | `paperId`（必填）、`detachedOnly`（默认 false）、`limit`（默认 50）、`offset` | 历史附件记录、SHA-256 核验状态与待复核定位数 |
| `find_pdf_candidates` | 只读扫描授权本地目录或 Zotero 目录匹配缺失 PDF | `paperId`（必填）、`directory`、`source`（`local`/`zotero`，默认 `local`）、`cursor`、`limit`（默认 10） | 候选 PDF 路径、匹配分数与字段证据；严格拒路径逃逸、零磁盘写入 |
| `inspect_pdf_identity` | 本地只读检查 PDF 身份（与桌面端 B9 等价，流式按范围采样，零写入/零下载/零外网） | `paperId` 或 `paperIds`（二选一，1–500 篇）、`depth`（`quick` 抽读前 2 页 / `deep` 增读中末页，默认 `quick`）、`cursor`、`limit`（1–50） | `items`（含 `status`: `consistent`/`translation`/`mismatch`/`page-anomaly`/`duplicate`/`insufficient`、`reason`、`pageCount`、`contentHash` 与逐字段 `evidence`：`doi`/`title`/`author`/`year`/`volume`/`issue`/`article-number`/`pages`）、`total`、`nextCursor` |
| `preview_pdf_filename_normalization` | 预览 PDF（含译版）文件名规范化与正则清洗计划（只读） | `paperIds`、`attachmentIds`、`roles`（`original`/`translated`）、`overrideConfig`、`detectSiblingJson`、`limit`（1–500，默认 100） | `planHash`、当前配置、分类汇总与逐条预览（自动标记外链/缺失/共享等跳过原因） |

已移出本地知识库（`ragEnabled: false`）的文献不会出现在 `search_knowledge_base` 结果中，`get_document_overview` 返回 `ragPaused: true` 且不泄露持久化导览/节点摘要，`get_paper_outline` 跳过 `rag_nodes`/`rag_chunks` 仅保留本地 MinerU 缓存大纲，`read_paper_content` 不泄露 RAG 分块（传 `nodeId`/`sectionId` 且存在本地 MinerU 缓存时仅回退文件块）；其已有索引会被保留，重新启用 `ragEnabled: true` 后立即恢复检索。

### 只读：Zotero 本地库

| 工具 | 说明 | 主要参数 | 返回 |
| :--- | :--- | :--- | :--- |
| `zotero_list_collections` | 列出 Zotero 分类树与条目数 | `dataDir`（可选，默认自动探测） | 分类 key、名称、父分类、条目数 |
| `zotero_search_items` | 检索 Zotero 条目 | `query`、`collectionKey`、`limit`（默认 50，上限 200）、`dataDir` | 条目列表，含 DOI 与是否有本地 PDF |
| `zotero_list_related_notes` | 列出 Zotero 条目的子笔记与关联 Markdown/文本附件笔记 | `itemKey`（必填）、`dataDir`、`includeContent`（默认 true）、`maxContentChars`（默认 20000） | 关联笔记正文/摘要、类型与字符截断状态 |
| `zotero_preview_sync` | 同步前预检 | `itemKeys`、`collectionKey`、`dataDir` | `ready`、`alreadyExists`、`missingPdf` |

### 写入：文库管理

| 工具 | 说明 | 主要参数 | 返回与语义 |
| :--- | :--- | :--- | :--- |
| `paperquay_sync_from_zotero` | 从 Zotero 导入选定条目或分类 | `itemKeys`、`collectionKey`、`targetCategoryId`、`createCollectionCategory`（默认 `true`）、`ragEnabled`（可选覆盖）、`dataDir` | 导入、重复与新建分类统计；未显式传 `ragEnabled` 时继承目标分类 `defaultRagEnabled` |
| `import_pdfs` | 批量导入本地 PDF | `paths`（必填，绝对路径）、`metadata`（按源路径键控）、`targetCategoryId` 或 `categoryName`（二选一，名称不存在时创建根分类）、`importMode`（`copy`/`move`/`keep`，默认取文库设置）、`ragEnabled`（可选覆盖） | `imported`/`duplicates`/`errors`。按内容哈希查重，提供元数据时也按 DOI/标题查重；未传 `ragEnabled` 时继承目标分类 `defaultRagEnabled`；不抓取 Crossref 参考文献 |
| `manage_category` | 创建、更新、重命名、移动、删除分类 | `action`（`create`/`update`/`rename`/`move`/`delete`，必填）、`categoryId`、`name`、`parentId`、`sortOrder`、`defaultRagEnabled`、`expectedUpdatedAt`、`expectedCategoryVersions` | 更新/重命名/移动/级联删除校验版本；支持设置 `defaultRagEnabled`；`delete` 级联删除子分类，只解绑文献；系统分类不可修改 |
| `set_paper_categories` | 调整文献分类 | `paperIds`（必填）、`add`/`remove`，或 `replace`（与前两者互斥）、`expectedUpdatedAt`（数字或 `{paperId: updatedAt}`） | 每篇的 `categoryIds` 与 `updatedAt`；任一版本冲突则整批不写入 |
| `set_papers_rag_enabled` | 批量无损切换文献 RAG 知识库参与状态 | `paperIds`（1–200，必填）、`ragEnabled`（布尔，必填）、`expectedUpdatedAt`（数字或 `{paperId: updatedAt}`） | 单事务原子更新 `papers.rag_enabled`（保留已有索引与 PDF/MinerU/笔记，无损暂停/恢复）；任一版本冲突整批回滚返回 `PAPER_CONFLICT` |
| `set_category_rag_enabled` | 按分类（含后代）无损批量切换 RAG 成员状态 | `categoryId`、`ragEnabled`（均必填）、`expectedUpdatedAt` | 单事务递归更新非系统分类及全部后代文献的 `rag_enabled`，保留已有索引并返回 `sharedPaperCount` |
| `index_papers` | 批量或全库建立/刷新 RAG 全文与向量索引（无 50 篇上限） | `paperIds`、`categoryId`、`all`、`selectionMode`（`missing`/`missing-or-stale`/`lexical-only`/`failed`/`all`）、`indexMode`（`auto`/`lexical`/`hybrid`，默认 `auto`）、`sourcePreference`、`force`、`enableBeforeIndex`、`resumePaused`、`cursor`、`timeBudgetMs`（默认 45000）、`async` | Class A；默认 `auto` 执行两阶段词法 FTS5 + 向量嵌入（未配 Embedding 时返回明确诊断，不静默降级）；受跨进程租约与 fencing 校验保护，支持 `nextCursor` 续跑与后台异步执行 |
| `clear_paper_rag_indexes` | 清除指定文献的 RAG 分块与向量索引 | `paperIds`（必填）、`sourceType`（`all`/`mineru-markdown`/`pdf-text`，默认 `all`） | Class A；仅删 RAG 分块与向量，保留 `ragEnabled` 标记、PDF、MinerU 缓存与笔记索引 |
| `trigger_mineru_parse` | 触发单篇、多篇、分类或全库 MinerU 解析 | `paperId`、`paperIds`、`categoryId`、`all`、`force`、`async`、`autoIndex`（`none`/`auto`/`lexical`/`hybrid`，默认 `none`）、`isOcr`、`enableFormula`、`enableTable`、`language`、`modelVersion` | Class A；仅使用桌面端受信任端点与凭证，拒绝自定义端点/Token，全链路脱敏不返回 `usedToken`，受跨进程租约保护 |
| `calibrate_mineru_status` | 纯本地扫描 MinerU 缓存校准处理状态（零网络） | `paperIds`、`force`、`limit`（默认 500） | Class A；幂等校准 `library.sqlite` 中的 `paper_processing_status` |
| `cancel_index_job` | 中止运行中的异步索引/MinerU/概览作业 | `jobId`（必填） | Class A；经 `AbortController` 即时中止在途请求、保留已完成结果并释放跨进程租约 |
| `generate_document_overview` | 生成或续跑两层长文档章节与全文导览 | `paperId`、`paperIds`、`sourceType`、`docType`、`granularity`（`compact`/`standard`/`detailed`）、`responseLanguage`、`concurrency`（1–32，默认 3）、`overviewLowReasoning`、`forceRegenerate`、`excludeRoles`、`async` | Class A；使用桌面端已配置 LLM，支持慢启动/AIMD/DAG 并发与多层分组归并、跨文献严格串行、`async: true` 与断点续跑（不重复计费） |
| `export_overview_to_note` | 将持久化长文档导览导出为内部带锚点笔记 | `paperId`（必填）、`sourceType`、`locale`、`folderId`、`tags` | Class A；经 `noteStore.cjs` 写入有效 Tiptap JSON、`paperquay://anchor/<id>` 与 `noteAnchorBlock`（不改写 Obsidian Vault） |
| `manage_comparison_matrix` | 创建、更新单元格、删除或导出文献对比矩阵 | `action`（`create`/`update_cell`/`delete`/`export`，必填）、`matrixId`、`title`、`paperIds`、`columns`、`paperId`、`columnId`、`value`、`quote`、`pageIndex`、`blockId`、`editedByUser`、`format`（`markdown`/`csv`/`latex-booktabs`）、`expectedUpdatedAt` | Class B；经 `comparisonMatrixStore` 写入并记录 `library` 外部写标记 |
| `manage_saved_views` | 创建、更新或删除保存视图 | `action`（`create`/`update`/`delete`，必填）、`viewId`、`name`、`filters`、`filterJson`、`sortBy`、`sortDirection`、`pinned`、`sortOrder`、`expectedUpdatedAt` | Class B；维护文献库保存视图并记录 `library` 外部写标记 |
| `extract_paper_references` | 提取并入库单篇或多篇文献的参考文献 | `paperId`、`paperIds`、`source`（`auto`/`mineru`/`crossref`，默认 `auto`）、`force` | Class A；优先从本地 MinerU 缓存或 Crossref 提取并入库 `paper_references` |
| `reclaim_storage` | 预览或执行存储安全回收 | `dryRun`（默认 false）、`allSafe`、`actions`、`planHash`、`includeDisabled`（默认 false） | Class C；跨进程租约内实时重算计划，拒绝活跃作业/软链/硬链/越界路径，默认跳过 `ragEnabled: false` 且保留纯词法索引，逐文件汇报结果 |
| `merge_duplicate_papers` | 预览或合并重复文献至目标记录 | `targetPaperId`、`sourcePaperIds`（均必填）、`dryRun`、`deleteMergedFiles`（默认 false）、`planHash`、`expectedUpdatedAt` | Class C；跨进程锁内复核版本、附件指纹与受管文件归属，迁移附件/笔记/QA/图谱边并保证唯一主原文 |
| `update_app_settings` | 更新白名单非敏感应用设置 | `patch`（必填）、`expectedRevision` | Class B；严格拒绝全部 `SECRET_KEYS`、带凭证端点 URL、`qaModelPresets` 与敏感路径（返回 `SECRET_FIELD_FORBIDDEN`），提交后发 `settings` 外部写通知 |
| `export_backup` | 导出无密钥加密 `.pqbackup` 备份归档 | `credentialRef`、`fileName`、`destinationPath`、`preset`（`migration`/`daily`/`custom`）、`includeRag`/`includeMineruText`/`includeMineruImages`/`includeDerived`/`includeVault`/`includePdfs`、`compressionLevel`、`verifyAfterExport`（默认 true） | Class C；强制 `excludeSecretsForAgent: true` 剔除全部密钥与 `renderer/local-storage.json`，仅写入受管 `<dataDir>/exports/`；MCP 须传 `credentialRef`（CLI 支持 `--password-stdin` 或隐藏输入），严禁明文密码参数且绝不降级明文包 |
| `update_paper` | 更新元数据（白名单） | `paperId`（必填）、`expectedUpdatedAt`、`addTags`/`removeTags`（增量标签，与 `tags` 互斥）＋可更新字段，见下文 | 更新后的文献摘要与 `updatedAt`；未知字段报错；版本冲突返回 `PAPER_CONFLICT` |
| `batch_update_papers` | 批量原子增量更新多篇文献元数据与标签 | `items`（1–200 条，含 `paperId`、`expectedUpdatedAt`、`addTags`/`removeTags`、`patch`） | 单 SQLite 事务原子提交；`addTags`/`removeTags` 大小写不敏感去重且与 `patch.tags` 互斥；任一校验失败或 `PAPER_CONFLICT` 整批回滚 |
| `manage_graph_relation` | 创建、批量创建、更新或删除自定义图谱边 | `action`（`create`/`batch_create`/`update`/`delete`，必填）、`source`/`target`/`label`/`description`/`weight`、`relations`（1–100）、`relationId`、`expectedUpdatedAt` | 校验两端 `paper:<id>`/`note:<id>` 真实存在（否则 `NODE_NOT_FOUND`）；`update`/`delete` 校验乐观锁（`GRAPH_RELATION_CONFLICT`）；原子写入 `paperquay-library.sqlite` 的 `graph_custom_relations` 表并触发桌面端 `graph` 外部写热刷新 |
| `manage_author_alias` | 创建/更新（`upsert`）或删除（`delete`）作者别名归并规则 | `action`（`upsert`/`delete`，必填）、`aliasKey`（必填）、`canonicalKey`、`canonicalName`、`canonicalOrcid`、`expectedUpdatedAt` | 受 ADR-0006 写护栏约束，更新/删除已有规则时在并行写场景校验 `expectedUpdatedAt`（冲突返回 `PAPER_CONFLICT`）；写入 `author_aliases` 并触发桌面端 `library` 外部写热刷新，同时统一合著与机构视角 |
| `delete_papers` | 批量删除文献（需先调用只读 `preview_delete_papers`） | `paperIds`（必填）、`deleteFiles`（默认 `false`）、`deleteFilePaperIds`、`previewVersion`（应用运行时必填） | `deleted`、`deletedFileCount`、`fileErrors`、`partialFailure`；同事务级联清理目标文献的单篇 QA 会话（`qa_sessions` / `qa_messages` / `qa_search_fts`），提交后清理 RAG 索引并删除受管且未被共用的文件 |
| `attach_translated_pdf` | 追加翻译版 PDF（`attach-translation`，强制预览确认） | `paperId`、`sourcePath`（均必填）、`previewVersion`、`expectedUpdatedAt`、`requestId`（提交必填，缺 `previewVersion` 返回 `PREVIEW_REQUIRED`）、`importMode`（默认 `copy`）、`language`（BCP 47）、`variant`（`standard` 兼容 `default` / `sbs`）、`rebuild`（默认 `false`） | 走统一附件生命周期事务并追加 `translated-pdf`（支持多语种/多版本共存）；返回净化后的附件变更回执（含 `operationId`、`sourceRevision`、`indexStatus`、`rebuild`、`attachments`） |
| `attach_original_pdf` | 添加原文（`attach-original`） | `paperId`、`sourcePath`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`importMode`、`rebuild` | 附件变更回执 |
| `replace_original_pdf` | 更换原文（`replace`） | `paperId`、`attachmentId`、`sourcePath`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`importMode`、`oldDisposition`（`detach`/`translated`/`delete`/`version`，默认 `detach`）、`language`、`variant`、`label`、`versionDate`、`source`、`rebuild` | 附件变更回执 |
| `remove_original_pdf` | 移除原文（`remove`） | `paperId`、`attachmentId`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`deleteFile`（默认 `false`）、`rebuild` | 附件变更回执 |
| `relocate_attachment` | 重新定位同内容文件（`relocate`） | `paperId`、`attachmentId`、`newPath`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`rebuild` | 附件变更回执 |
| `swap_pdf_roles` | 提升译版并将已有原文转为译版（`swap`） | `paperId`、`attachmentId`（译版）、`originalAttachmentId`（无主原文传 `null`）、`previewVersion`、`expectedUpdatedAt`、`requestId`、`language`、`variant`、`rebuild` | 附件变更回执 |
| `demote_original_pdf` | 将主原文转为译版（`demote`） | `paperId`、`attachmentId`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`language`、`variant`、`rebuild` | 附件变更回执 |
| `set_primary_pdf` | 设为主原文并保留旧版 / 核定多原文歧义（`set-primary`） | `paperId`、`attachmentId`、`originalAttachmentId`（无主原文或歧义核定传 `null`）、`previewVersion`、`expectedUpdatedAt`、`requestId`、`rebuild` | 附件变更回执；歧义态下将其余 `pdf` 无损降级为 `version-pdf` 并使 `sourceRevision + 1` |
| `attach_version_pdf` | 添加其他版本（`attach-version`） | `paperId`、`sourcePath`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`importMode`、`label`、`source`、`versionDate`、`rebuild` | 附件变更回执 |
| `update_version_pdf` | 编辑版本或补充材料信息（`update-version`） | `paperId`、`attachmentId`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`label`、`source`、`versionDate`、`rebuild` | 附件变更回执 |
| `remove_version_pdf` | 移除其他版本（`remove`） | `paperId`、`attachmentId`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`deleteFile`（默认 `false`）、`rebuild` | 附件变更回执 |
| `attach_supplementary_pdf` | 添加补充材料（`attach-supplementary`） | `paperId`、`sourcePath`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`importMode`、`label`、`source`、`versionDate`、`rebuild` | 附件变更回执 |
| `remove_supplementary_pdf` | 移除补充材料（`remove`） | `paperId`、`attachmentId`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`deleteFile`（默认 `false`）、`rebuild` | 附件变更回执 |
| `update_translated_pdf` | 修改译版信息（`update-translation`） | `paperId`、`attachmentId`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`language`、`variant`、`rebuild` | 附件变更回执 |
| `replace_translated_pdf` | 更换译版（`replace-translation`） | `paperId`、`attachmentId`、`sourcePath`、`previewVersion`、`expectedUpdatedAt`、`requestId`、`importMode`、`language`、`variant`、`rebuild` | 附件变更回执 |
| `remove_translated_pdf` | 移除指定翻译版 PDF（`remove`，强制预览确认） | `paperId`、`attachmentId`、`previewVersion`、`expectedUpdatedAt`、`requestId`（提交必填，缺 `previewVersion` 返回 `PREVIEW_REQUIRED`）、`deleteFile`（默认 `false`）、`rebuild`（默认 `false`） | 先提交数据库再按预览绑定的独占受管副本决定是否删文件，返回净化后的附件变更回执与真实 `deletedFile` |
| `normalize_pdf_filenames` | 执行或撤销 PDF（含译版）文件名规范化 | `planHash`（执行必填）或 `rollbackOperationId`（撤销必填）、`attachmentIds`、`paperIds`、`roles`、`overrideConfig`、`expectedPaperVersions`（应用运行时必填） | 仅改名受管路径文件，支持两阶段防环与 Windows 大小写改名、单条原子写库、记录路径别名并返回 `operationId`/`pathMap`/`items` |

`update_paper` / `batch_update_papers.items[].patch` 可更新字段：`title`、`titleZh`、`authors`、`authorDetails`、`year`、`publication`、`doi`、`url`、`abstractText`、`itemType`、`publisher`、`institution`、`reportNumber`、`volume`、`issue`、`pages`、`isbn`、`issn`、`language`、`citationKey`、`tier`（`T1`/`T2`/`T3`/`ref`/`archive` 或 `null`）、`keywords`、`tags`、`userNote`、`aiSummary`、`citation`、`isFavorite`、`ragEnabled`。`import_pdfs` 的 `metadata` 支持其中的书目字段（不含 `userNote`、`aiSummary`、`citation`、`isFavorite`、`ragEnabled`）。

- `authors` 是字符串数组；`authorDetails` 是对象数组，每项可含 `name`、`givenName`、`familyName`、`affiliation`、`orcid`。两者同时提供时以 `authorDetails` 为准。
- `orcid` 须符合 `0000-0000-0000-000X` 格式并通过 MOD 11-2 校验位，否则报错。
- `language` 为 BCP 47 标签（如 `en`、`zh-Hans`），无效时报错；传空串清除。`language` 表示文献语言，与翻译版 PDF 无关。
- `citationKey` 须匹配 `^[A-Za-z0-9_:\-.]+$`；传空串清除。允许重复。
- `authors`、`authorDetails`、`keywords`、`tags` 都是整体替换。
- `ragEnabled` 为布尔值，控制文献是否参与 RAG 知识库检索；设为 `false` 仅暂停参与检索并保留该文献已有的正文 RAG 分块与索引（同时保留 PDF、MinerU 缓存及笔记索引），重新设为 `true` 立即恢复已有索引的检索（若尚未建立索引则不会自动触发向量化）。

### 写入：笔记维护

| 工具 | 说明 | 主要参数 |
| :--- | :--- | :--- |
| `create_note` | 新建笔记（支持结构化锚点与 QA 会话直转） | `title`、`content`（至少一个非空；正文为 Markdown/纯文本）、`tags`（去掉 `#`，最多 30 个）、`paperId`（缺省为全局笔记或继承自 `fromQaSessionId`）、`type`（`standalone`/`highlight`/`area`/`ai-chat`，默认 `standalone`）、`pageKind`、`folderId`、`anchors`（最多 50 条；MinerU `blockId` 强制验真，不存在返回 `INVALID_ANCHOR_BLOCK`；纯 PDF 支持 `pageNumber`+`excerpt` 页级降级）、`fromQaSessionId`、`qaMessageIds`（自动落库 `aiChatId`/`aiChatMessageIds` 并带入 `noteAnchorBlock`） |
| `update_note` | 局部更新（需版本） | `noteId`（必填）、`expectedUpdatedAt`＋ `title`/`content`/`contentJson`/`tags`/`pageKind`/`folderId`/`paperId` 至少一项；`content` 与 `contentJson` 互斥（`contentJson` 按结构化 Tiptap 文档原样写入，优先用于保真修改）；`tags` 整体替换；`pageKind`/`folderId`/`paperId` 传空串分别表示清除页面类型、移到未分类、解除文献绑定 |
| `delete_note` | 软删除，并移出全文索引 | `noteId`（必填）、`expectedUpdatedAt` |
| `restore_note` | 从回收站无损恢复软删除笔记（保留锚点、`contentJson`、标签与文件夹并同步 FTS） | `noteId`（必填） |
| `rebuild_notes_index` | 重建笔记 FTS5 全文与可选向量索引 | `mode`（`auto`/`fts`/`hybrid`，默认 `auto`）、`force`（默认 true）、`noteIds` |
| `create_note_folder` | 新建文件夹（可嵌套） | `name`（必填）、`parentId` |
| `rename_note_folder` | 重命名文件夹 | `folderId`、`name`（均必填）、`expectedUpdatedAt` |
| `delete_note_folder` | 删除文件夹及子文件夹，其中笔记移到未分类；返回受影响笔记 ID 与新版本 | `folderId`（必填）、`expectedUpdatedAt`、`expectedFolderVersions` |
| `manage_annotations` | 经 `noteStore` 创建、更新或软删除 PDF 高亮/区域批注（强制保真 Tiptap `contentJson` 与 ADR-0002 锚点） | `action`（`create`/`update`/`delete`，必填）、`annotationId`、`paperId`、`annotationType`（`highlight`/`area`）、`title`、`content`/`contentJson`、`excerpt`、`pageNumber`、`pdfLocation`、`highlightColor`/`color`、`tags`、`folderId`、`anchors`、`isFavorite`/`isPinned`、`expectedUpdatedAt` |
| `manage_pdf_bookmarks` | 新增/更新（`upsert`）或删除 PDF 书签 | `action`（`upsert`/`delete`，必填）、`bookmarkId`、`paperId`、`pageNumber`、`title`、`color`、`note`、`expectedUpdatedAt` |
| `manage_qa_sessions` | 经 `qaSessionStore`（严守 `UPSERT` 禁 `INSERT OR REPLACE`）创建、重命名、调范围、版本校验覆盖或事务级删除侧边栏 QA 会话 | `action`（`create`/`rename`/`update_scope`/`upsert`/`delete`，必填）、`sessionId`、`title`、`scopeType`（`paper`/`global`）、`paperId`、`workspaceId`、`ragScopeMode`（`current`/`selected`/`library`）、`scopePaperIds`、`presetId`、`messages`、`pruneRemovedMessages`、`expectedUpdatedAt` |

`pageKind` 取值：`paper-card`、`concept`、`synthesis`、`qa`、`excerpt`、`index`、`log`、`overview`。

笔记版本：`get_note` 返回 `updatedAt`；`update_note`、`delete_note`、`rename_note_folder` 传 `expectedUpdatedAt`。`delete_note_folder` 需目标版本与 `expectedFolderVersions`（所有受影响父子文件夹的 `updatedAt` 快照），任一变化整批拒绝并返回 `NOTE_CONFLICT`。含锚点的笔记更新正文时，新 Markdown 必须保留每个 `paperquay://anchor/<id>` 链接，否则返回 `NOTE_ANCHOR_MISSING`。

笔记写入约定：

- 正文中的 `[[笔记标题]]` 在目标笔记已存在时解析为双链；`#标签` 合并进标签。
- 写入 `content` 时，共享 Markdown → Tiptap 解析器重建富文本 JSON，并清除 HTML 缓存。标题、列表、内联格式、代码块、引用块、表格、公式、双链和标签可以重建；只有已知锚点 ID 和唯一匹配本地文献的 `[n]` 引用恢复为专用节点，其余保留为普通文本。
- 如需无损保留复杂富文本或摘录锚点块，优先基于 `get_note` 返回的 `contentJson` 精确修改并传给 `update_note` 的 `contentJson`（不要同时传 `content`）。
- **谨慎用纯 Markdown `content` 覆盖含摘录卡锚点的笔记正文**：虽然已知的 `paperquay://anchor/<id>`（及 `> 📎 [label](paperquay://anchor/<id>)`）会结合既有 `anchors` 表还原为锚点节点，但纯 Markdown 无法凭空重建未登记的原文快照元数据或复杂富文本属性；若正文丢失任一已有锚点引用，写入会被 `NOTE_ANCHOR_MISSING` 拒绝。含摘录卡、文献引用或复杂表格的笔记，优先改用 `contentJson`、在应用内编辑，或只用 MCP 改标题、标签、文件夹。
- 批量删除前先列出待删清单，由用户确认。

## 单核心 `pq` CLI 使用说明

`pq` CLI（源码入口 `bin/paperquay-cli.cjs`，安装包内置产物 `resources/paperquay-mcp/cli.cjs`，桌面安装后配套 `pq.cmd` + POSIX `pq` 双垫片）与 MCP 服务端由同一个传输无关的 **Operation Catalog**（`electron/core/buildUnifiedCatalog.cjs`）驱动，提供全部 **105 条统一命令**（21 个命令组）及静态自检、有状态会话、热进程 REPL 与环境排障能力。**在拥有终端执行能力的 Agent（如 Claude Code、Codex、Antigravity）中推荐优先调用 `pq`**（总控规范见 [`skills/paperquay-cli/SKILL.md`](../skills/paperquay-cli/SKILL.md)），仅在无终端、需回传图片块（`read_paper_figure`）或使用 MCP Resources/Prompts 时回退 MCP。

### 基本用法与全局选项

```bash
# 静态自检与发现（零配置/零密钥读取；无参 pq 输出帮助，不卡死在交互输入流）
pq --help
pq list-commands --read-only --json
pq list-commands --search "index" --json
pq describe paper search --json
pq capabilities --json

# 高频只读、省 Token 投影与管道编排（源码开发可用 node bin/paperquay-cli.cjs ...）
pq paper search "transformer" --fields id,title,year --include-processing-status --json
pq paper search --rag-index-status none --ids-only | pq index run --stdin-ids --jsonl
pq index status --json
pq index run --all --index-mode auto --allow-parallel --jsonl
pq mineru parse --category-id <id> --auto-index auto --jsonl
pq mineru figure <paperId> --out <filePath> --json
pq overview estimate <paperId> --json
pq storage audit --json

# 持久化跨进程后台作业（--async 落盘 SQLite 并以 detached 子进程运行）
pq index run --all --index-mode lexical --async --json
pq job status <jobId> --json
pq job logs <jobId> --tail 50 --json
pq job cancel <jobId> --json

# 有状态会话、热进程 REPL 与 Preview 续接
pq session use paper <paperId> --json
pq paper brief @paper --json
pq repl --json
pq attachment preview --paper-id <paperId> --action attach-translation --source-path <pdfPath> --json
pq attachment attach-translated --from-preview last --json

# 运行诊断、Windows PATH 遮蔽检测与双垫片一键修复
pq doctor --json
pq doctor env --json
pq setup path --status --json
pq setup shim --fix --json

# 无密钥加密备份（严禁明文 --password 参数；支持 --password-stdin 或交互终端隐藏输入）
echo "$PAPERQUAY_BACKUP_PASSWORD" | pq backup export --preset daily --password-stdin --json
```

- **全局选项与环境变量**：
  - 数据与输入：`--data-dir <dir>`、`--input-json <json|@file|->`（支持 stdin / 文件载荷）、`--stdin-ids`（按行注入 ID 列表）、`--from-preview <last|id>`（续接最近预览令牌与 `requestId`）、`--session <name>` / `PQ_SESSION`（多 Agent 会话隔离）；
  - 输出与瘦身：`--json`（stdout 输出单条无 BOM UTF-8 JSON 信封，诊断一律走 stderr）、`--jsonl`（流式输出 `started`/`progress`/`result`/`error` NDJSON 事件）、`--raw`（解包 `data`）、`--format <auto|table|compact|json|jsonl|raw>`（或全局 `PQ_DEFAULT_FORMAT=json|compact|table|raw`）、`--fields <f1,f2,...>`、`--ids-only` / `-Q, --quiet`、`--max-output-bytes <n>`；
  - 安全与并行写：`--allow-parallel`（启用自主并行写授权，替代纯 MCP 参数 `allowWhileAppRunning`）、`--password-stdin`（仅 `backup export`）、`--fail-fast`（非 TTY `pq repl` 管道遇错即停）。
- **媒体与错误自愈**：`pq mineru figure` 默认剥离 Base64 返回 `assetPath` 并支持 `--out <filePath>` 导出图像（仅显式 `--include-base64` 返回内联 Base64）；错误信封附带 `retryable`、`hint`、`suggestedCommand` 与 Levenshtein 拼写 `suggestions`。
- **确定性退出码**：`0=OK`、`1=ERROR`、`2=INVALID_ARGS`（含拒绝明文 `--password` 或纯 MCP 参数 `--allow-while-app-running`）、`3=CONFLICT_OR_LOCK`、`4=AUTH_OR_SECRET`、`130=INTERRUPTED`（收到 `SIGINT`/`SIGTERM` 时安全中止在途请求、等待短事务落盘、清理临时暂存、释放跨进程租约后退出）。

## 写入安全护栏

桌面应用、MCP 与 `pq` CLI 可能同时访问同一份本地数据。所有写入操作遵循 **ADR-0006 双写档位**，并在进程内由 `writeChain` 串行执行、跨进程由共享 SQLite 租约表（`cross_process_job_leases` + `rag_index_intents` + 单调递增 `fencing_token`）协调：

### 1. 默认严格档（默认，向后兼容）

1. 写入前先读桌面应用运行标记（开发模式同样写入）；标记不存在时再检测进程（Windows 用 `tasklist` 查 `PaperQuay.exe`，其他平台用 `pgrep -x PaperQuay`，自动排除 `paperquay-mcp` / `paperquay-cli` 自身进程）。
2. 默认检测到应用运行时拒绝写入（`APP_RUNNING_WRITE_BLOCKED`）；运行标记损坏、不可读或进程检测失败时保守拒绝。
3. 传 `allowWhileAppRunning: true` 进入**受检并行写**：应用在运行或状态未知时必须携带读取到的版本令牌（`expectedUpdatedAt`、`expectedCategoryVersions`、`expectedRevision` 或 `previewVersion`）；版本缺失或过期返回 `PAPER_CONFLICT` / `CATEGORY_CONFLICT` / `NOTE_CONFLICT` / `GRAPH_RELATION_CONFLICT`，绝不静默覆盖。

### 2. 自主并行写模式（显式开启：`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite` / `pq --allow-parallel`）

可在设置页「MCP 服务」打开**允许外部 Agent 在桌面端运行时直接写入**（自动写入 `mcpAllowParallelWrite: true` 并在生成/一键同步配置中带上 `PAPERQUAY_MCP_ALLOW_PARALLEL=1`），或由客户端注入环境变量 `PAPERQUAY_MCP_ALLOW_PARALLEL=1`（`0`/`false` 强制回退严格档），或 CLI 传入 `--allow-parallel`。开启后按 **Class A / B / C** 三类写语义精细协调：

| 类别 | 语义范围 | 典型工具 | 并行协调机制 |
| :--- | :--- | :--- | :--- |
| **Class A** | 幂等衍生与追加创建 | `index_papers`、`clear_paper_rag_indexes`、`trigger_mineru_parse`、`calibrate_mineru_status`、`cancel_index_job`、`generate_document_overview`、`export_overview_to_note`、`extract_paper_references`、`rebuild_notes_index`、`restore_note`、`import_pdfs`、`paperquay_sync_from_zotero`、`create_note`、`create_note_folder`、`attach_*` | 由共享跨进程租约、单调 `fencing_token` 与幂等键协调；应用运行时免 `allowWhileAppRunning`、免记录版本令牌直跑 |
| **Class B** | 白名单字段级 Patch | `update_paper`、`batch_update_papers`、`manage_category`、`set_paper_categories`、`set_papers_rag_enabled`、`set_category_rag_enabled`、`manage_graph_relation`、`manage_author_alias`、`manage_comparison_matrix`、`manage_pdf_bookmarks`、`manage_saved_views`、`update_app_settings`、`delete_note`、`rename_note_folder`、`delete_note_folder`、`relocate_attachment` 等 | 显式传版本令牌时仍严校验；省略版本时在短 `BEGIN IMMEDIATE` 事务内重读最新行并仅更新白名单字段，写后发外部写标记 |
| **Class C** | 全文/结构替换与破坏性操作 | `update_note`、`manage_annotations`、`manage_qa_sessions`、`delete_papers`、`replace_original_pdf`、`remove_original_pdf`、`swap_pdf_roles`、`replace_translated_pdf`、`normalize_pdf_filenames`、`reclaim_storage`、`merge_duplicate_papers`、`export_backup` | 锁/事务内重算实时执行计划与前置条件（`planHash` 仅为辅助而非唯一安全控制）；触盘删除前强校验 `lstat`/`realpath`（拒软链、junction、越界、外链与活跃任务）；全文覆盖保留版本校验与桌面脏草稿保护 |

### 3. 永远不可绕过的硬底线（严格档与自主并行档均强制生效）

1. **`PAPERQUAY_MCP_WRITE=off`**：全局禁用全部写入工具（`MCP_WRITE_DISABLED`），优先级最高。
2. **`BACKUP_RESTORE_PENDING`**：存在待应用的冷备份恢复（`<数据目录的上级目录>/PaperQuay-restore/pending.json`）时，无条件拦截全部 MCP/CLI 写入直到启动恢复完成。
3. **零明文密钥隔离与防间接外泄（`electron/shared/mcpSecretGuard.cjs`）**：绝不读取、写入、回显或通过报错/备份泄露任何 API Key、Token、掩码前缀（`usedToken` 已彻底移除）或带凭证外部端点 URL；`export_backup` 强制无密钥加密导出且绝不降级明文包。
4. **数据库与资产物理安全（ADR-0001 / ADR-0002 / 脏草稿保护）**：核心实体一律 `UPSERT`（严禁 `INSERT OR REPLACE`）；笔记与批注全部经 `noteStore.cjs` 保真全部 `paperquay://anchor/<id>`、`noteAnchorBlock` 与 `noteAnchorLink`；写入提交后更新 `.paperquay-external-writes.sqlite`（支持 `library`/`notes`/`graph`/`rag`/`settings` 作用域），桌面端收到外部修改或删除时若目标编辑器存在未保存脏草稿，必须保留草稿并弹窗由用户决定（另存/导出/丢弃），绝不静默丢稿。

写入冲突的处理顺序：读取最新版本 → 合并本地改动 → 用最新版本重试；删除整篇文献必须先 `preview_delete_papers`、经用户确认，再按预览版本删除。

### 附件变更与重建契约（预览 → 提交 → 回读）

所有附件写工具（含旧入口 `attach_translated_pdf` 与 `remove_translated_pdf`）均严格执行**先预览、再确认提交、后回读验证**契约，不允许绕过预览直接写库或删文件：

- **默认安全边界**：导入默认 `importMode: "copy"`（外链需显式传 `"keep"`）；更换默认 `oldDisposition: "detach"`；移除（含 `remove_translated_pdf`）默认 `deleteFile: false`；重建默认 `rebuild: false`。物理删除仅适用于预览中绑定到具体附件的受管、独占、经内容哈希核验的文件。
- **旧译版入口强预览约束**：直接调用 `attach_translated_pdf` 或 `remove_translated_pdf` 且缺少 `previewVersion` 时，一律返回可重试错误 `PREVIEW_REQUIRED`（`details` 附带 `previewTool: "preview_attachment_change"`、`action: "attach-translation" | "remove"` 与 `requiredParameters: ["previewVersion", "expectedUpdatedAt", "requestId"]`）。
- **统一 `rebuild` 与 `indexStatus` 语义**：回执统一返回结构化 `rebuild: { requested, status, taskId, reason }`（`status` 为 `not-requested` / `queued` / `running` / `succeeded` / `failed` / `not-started`）与 `indexStatus`（`unchanged` / `excluded` / `paused` / `waiting-attachment` / `rebuild-queued` / `rebuild-running` / `rebuild-succeeded` / `rebuild-failed` / `rebuild-not-started`）。无头 MCP 与 `pq` CLI 已默认注入 `createPdfRebuildRunner` 打通 `rebuild: true`（受跨进程租约保护）；若运行环境未挂接重建执行器且调用方传入 `rebuild: true`，服务绝不虚报成功，而是确定返回 `rebuild: { requested: true, status: "not-started", taskId: null, reason: "REBUILD_RUNNER_UNAVAILABLE" }`、`indexStatus: "rebuild-not-started"`，并保持 `paper_pdf_sources.source_paused = 1`。
- **回读增强字段**：`get_paper_details`、`get_paper_brief` 与 `get_papers_brief` 同步返回 `sourceStatus`（`single` / `missing` / `ambiguous`）、`primaryAttachmentId`、`sourceRevision`、`sourcePaused`，以及每个附件的 `role`、`available`、页数、所有权与版本字段；`sourcePaused` 为 `true` 或 `sourceStatus === "ambiguous"` 时保留原 `ragEnabled` 但阻断当前检索、大纲与正文读取。

#### 示例 1：更换主原文并将旧文件保留为译版（预览 → 提交 → 回读）

```jsonc
// 1) 读取当前文献状态，确认 primaryAttachmentId 与 updatedAt
get_paper_details({ "paperId": "p1" })

// 2) 只读预览（action = "replace"，省略确认令牌），核对 blockedReasons / affectedFiles / affectedLocators / affectedJobs
preview_attachment_change({
  "paperId": "p1",
  "action": "replace",
  "attachmentId": "att_old_29p",
  "sourcePath": "C:/approved/adkins-1994-7p.pdf",
  "oldDisposition": "translated",
  "language": "zh-CN",
  "variant": "standard",
  "rebuild": false
})

// 3) 仅当 blockedReasons 为空且用户确认后提交；previewVersion 有效期 10 分钟（timestamp.digest）
replace_original_pdf({
  "paperId": "p1",
  "attachmentId": "att_old_29p",
  "sourcePath": "C:/approved/adkins-1994-7p.pdf",
  "oldDisposition": "translated",
  "language": "zh-CN",
  "variant": "standard",
  "rebuild": false,
  "previewVersion": "<preview.previewVersion>",
  "expectedUpdatedAt": 1735000000000,
  "requestId": "replace-p1-001"
})

// 4) 回读核验 operationId、sourceRevision、primaryAttachmentId、indexStatus 与 rebuild 状态
get_paper_details({ "paperId": "p1" })
```

#### 示例 2：附加/移除译版与核定多原文歧义

- **附加或移除译版**：先调 `preview_attachment_change({ paperId, action: "attach-translation", sourcePath, language: "zh-CN", variant: "sbs" })`（或 `action: "remove", attachmentId, deleteFile: false`），确认后携带原参数与 `previewVersion`、`expectedUpdatedAt`、`requestId` 调用 `attach_translated_pdf` / `remove_translated_pdf`。
- **核定多原文旧库歧义（`MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW`）**：先调 `get_paper_details` 查看全部 `kind: "pdf"` 候选，再调 `preview_attachment_change({ paperId, action: "set-primary", attachmentId: "<chosenId>", originalAttachmentId: null })` → `set_primary_pdf` 提交，同级多余原文自动无损降级为 `version-pdf`。
- **本地 PDF 身份只读排查**：调用 `inspect_pdf_identity({ paperIds: ["p1", "p2"], depth: "deep", limit: 20 })` 获取与桌面端等价的 6 态分类及逐字段冲突依据（`doi`/`title`/`author`/`year`/`volume`/`issue`/`article-number`/`pages`），全程零写入、零外部网络调用。

> 选项或源文件变化、文献版本变化或 10 分钟令牌过期均须重新预览；相同请求的幂等重试沿用原 `requestId`，新操作必须使用新的 `requestId`。

### 附件生命周期规范化错误码

| 错误码 | 触发场景与归一化来源 | `retryable` | 推荐处理 |
| :--- | :--- | :--- | :--- |
| `PREVIEW_REQUIRED` | 缺失 `previewVersion`（含旧译版入口）或 `relocate` 检测到文件内容已变 | `true` | 按 `details.action` 调用 `preview_attachment_change` 后携带确认参数重试 |
| `PREVIEW_EXPIRED` / `PREVIEW_CONFLICT` | 预览令牌超时（>10 分钟）或预览后参数/文献状态发生变化 | `true` | 重新预览并请用户再次确认 |
| `MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW` | 存在多份 `kind="pdf"` 原文或持久化 `source_status="ambiguous"` | `false` | 读取 `get_paper_details`，通过 `set_primary_pdf`（`originalAttachmentId: null`）核定主原文 |
| `REBUILD_NOT_STARTED` | 请求 `rebuild: true` 但重建执行器不可用或拒绝受理 | `false` | 检查 `rebuild.reason`（如 `REBUILD_RUNNER_UNAVAILABLE`），在桌面端触发重建 |
| `BACKUP_RESTORE_PENDING` | 存在待应用的 `.pqbackup` 启动恢复（`allowWhileAppRunning` 不可绕过） | `true` | 等待桌面应用完成恢复后再重试 |
| `PAPER_CONFLICT` / `VERSION_CONFLICT` | `expectedUpdatedAt` 缺失或过期（含 `STALE_VERSION` 归一化） | `true` | 重读 `get_paper_details` 刷新版本后重新预览 |
| `STALE_SOURCE` / `SOURCE_PAUSED` | `sourceRevision` 过期（含 `SOURCE_REVISION_CONFLICT`）或来源处于暂停态 | `false` | 重读当前主附件与代次，必要时在桌面端恢复处理 |
| `NO_PRIMARY_PDF` | 无主原文（含 `NO_PRIMARY_ATTACHMENT`/`PRIMARY_PDF_MISSING` 归一化） | `false` | 先附加或设为主原文后再执行依赖主原文的操作 |
| `FILE_CHANGED` / `FILE_LOCKED` | 预览后目标文件变更，或被其他进程占用（含 `EBUSY`/`ETXTBSY` 归一化） | `false` | 核对文件或关闭占用程序后重新预览 |
| `FILE_PERMISSION_DENIED` | 路径未授权或无读写权限（由 `PATH_NOT_AUTHORIZED`/`EACCES`/`EPERM` 归一化） | `false` | 在桌面端重新选择并授权目录或修复权限 |
| `SHARED_FILE_CANNOT_BE_DELETED` | 尝试物理删除被共享/外链/硬链接引用的文件 | `false` | 改传 `deleteFile: false` 仅解除关联 |
| `LAYOUT_CONFLICT` / `TRANSLATION_CONFLICT` / `ATTACHMENT_ROLE_CONFLICT` | 版式/定位冲突、译版语言/版式冲突或附件角色已变化 | `false` | 回读 `get_paper_details` 调整参数后重新预览 |

## 仓库 Skills 与桌面端一键同步

仓库 `skills/` 提供与 MCP / `pq` CLI 同步维护的 6 份官方作业规范（1 份总控 CLI Skill + 5 份 CLI-First 双轨领域 Skill，并随安装包打包至 `resources/paperquay-skills`）：

- [`paperquay-cli`](../skills/paperquay-cli/SKILL.md)：`pq` CLI 总控入口、21 命令组速查、`pq describe` 静态发现、省 Token 管道、`pq session` / `pq repl` / `--from-preview` / `--async` 作业、退出码与 Windows PATH 遮蔽/双垫片排障
- [`paperquay-knowledge-search`](../skills/paperquay-knowledge-search/SKILL.md)：只读证据、图表、长文档导览、对比矩阵、PDF 书签、附件排查、索引与运行诊断及 5 项 Resources 检索（含 `references/evidence-and-locator.md`）
- [`paperquay-library-manage`](../skills/paperquay-library-manage/SKILL.md)：文库写入、批量建索引与 MinerU 解析、质量分档与 RAG 净度治理、存储回收、查重合并、非密钥公开设置、无密钥加密备份、译版与多版本附件管理（含 `references/tiering-and-rag-hygiene.md`、`references/indexing-and-parsing.md`、`references/governance-and-matrix.md`）
- [`paperquay-notes`](../skills/paperquay-notes/SKILL.md)：笔记、文件夹、回收站/修订/反链/笔记索引、`noteStore` 批注与书签、QA 会话维护与定期蒸馏保鲜（含 `references/notes-charter-summary.md`、`references/qa-distill-and-overview-refresh.md`）
- [`paperquay-zotero-sync`](../skills/paperquay-zotero-sync/SKILL.md)：预检 Zotero 分类/条目/关联笔记、选择性导入并衔接全文索引
- [`paperquay-research-workflow`](../skills/paperquay-research-workflow/SKILL.md)：科研路由器（通过 `manifest.yaml` 按阶段路由至 7 份 `references/*.md` 方法包，并覆盖长文档导览生成/导出与对比矩阵工作流）

**桌面端一键同步（外置有界备份 + 硬链接无损原地写入）**：在 PaperQuay 桌面端「设置 → Agent 集成」（内部路由键 `'mcp'`）中，可先执行顶部**分层实时健康自检**（`mcp_run_health_probe`：环境/Node、MCP 握手、SQLite/`sqlite-vec` 可达性），并自动巡检已配置的外部 MCP 客户端（Antigravity、Claude Code、Claude Desktop、Codex、Cursor、Proma、Trae CN、T3 Code）的路径/版本/并行写环境变量漂移（同类多实例宿主支持分组折叠与快捷批量勾选，语义等价路径不触发无意义重写；仅描述版本号滞后归为 `info` 信息级提示），以及本机内置与自定义 Skills 目录（`mcpCustomSkillDirs`，支持手动增删，移除仅解除登记、不删磁盘文件）同步状态。已安装但尚未接入的客户端，以及检出 NTFS 硬链接或 CLI 符号链接/Junction 引用的外部共享主仓（如 `~/.agent-skills-canonical`），均默认**不勾选**并展示拓扑徽标。写入前支持差异预览、全量可写性预检、IPC 白名单与逐级祖先符号链接校验、代次锁与内容指纹强校验保护（`CONFIG_CONFLICT`）；仅在用户主动触发后执行**先写后截断的硬链接无损原地更新**（不打断 NTFS 硬链接 `nlink`，原地回滚同样保硬链接），并将全部 Skills / MCP 备份外置存放于 `<数据目录>/backups/{skills-sync,mcp-config-sync}`（纯 CLI 缺省为 `~/.paperquay/backups/skills-sync`，每目标自动保留最近 5 份），绝不向 Skills 目录或外部工作区撒落 `.bak`/暂存目录，也绝不静默改写外部配置。

![Agent 集成设置页](./assets/agent-settings.png)

`skills/` 是唯一事实源。`compareSkillsDirs` 将技能内容一致性（`contentInSync`）与元数据版本号滞后（`metadataOnlyDrift`）解耦：`paperquay-skill.json` 记录整目录 `contentHash`，纯版本号刷新走元数据原地快路径且不触碰 `SKILL.md` / `references/*`。命令行同步可运行 `npm run skills:sync`（`scripts/sync-skills.cjs` 直接复用 `electron/shared/mcpClientDiagnostics.cjs` 引擎，原地保硬链接同步 `SKILL.md`、`manifest.yaml`、`references/` 与 `paperquay-skill.json`，支持 `--target=<DIR>`、`--backup-dir=<DIR>`、`--init` 与 `--check --strict-version`），运行 `npm run mcp:doctor` 校验版本、工具数、文档计数、数据目录、Skills 同步状态以及包括 Proma、Trae CN、T3 Code 在内的外部客户端 MCP 配置。仓库还通过 `tests/paperquaySkills.test.ts` 与 `tests/skillsContract.test.mjs` 强制校验：所有 Skill 及 `references/*.md`、`manifest.yaml` 中引用的工具、参数、读写分类、Resource URI、Prompt、`cliCommands` 以及全部 `pq` 命令示例均已注册且与 `TOOL_ANNOTATIONS` 和 `OperationCatalog` 严格一致，不泄露仓库相对路径（`docs/*.md`），入口 `SKILL.md` 保持在行数上限内（`<= 120` 行），且递归同步能检测子文件单字节漂移。需要批量更新 Proma 工作区 `description` 时可运行 `node scripts/sync-mcp-config.cjs --proma-all`。

Skills 只规定操作顺序和安全边界，参数以 `tools/list` 和本文为准。

### 编写自定义 Skill

新建 `skills/<skill-name>/SKILL.md`，建议包含：

1. **frontmatter**：`name` 与 `description`。`description` 写清何时触发（典型提问、关键词）和何时不触发，并指向应改用的其他 Skill。
2. **工具与权限**：列出依赖的 MCP 工具，区分只读与写入；写入前先预检，并要求用户确认。
3. **作业步骤**：按步骤写清每一步调用哪个工具、关键参数和继续或停止的判断条件。
4. **输出约束**：引用须含标题、作者、年份和页码；检索为空、Embedding 降级或文件缺失时如何回答。

## 与 RetainPDF（Lite / v5.2.0）MCP 联动

PaperQuay MCP 与 RetainPDF 原生 MCP（`retainpdf`，支持独立纯翻译版 `RetainPDF Lite` 与 Classic `v5.2.0`）职责正交：**PaperQuay MCP 专注本地文献库路径、元数据、知识库/笔记/图谱与译版回挂，不重复封装 PDF 翻译工具**；版面保留翻译、术语表管理、页级预览、原地重渲染与译版导出由 `retainpdf` MCP 承接。外部 Agent 同时挂载两个服务时按以下闭环协作：

1. **定位原 PDF**：调用 PaperQuay `get_paper_details` 获取原文附件 `storedPath`（应用运行时一并记录文献 `updatedAt`）。
2. **执行翻译与重渲染**：调用 `retainpdf` MCP 完成术语表准备、全文翻译、页级预览、原地重渲染与 PDF / 双栏对照 PDF 下载。
3. **挂回 PaperQuay 文库**：先调用 PaperQuay `preview_attachment_change({ paperId, action: "attach-translation", sourcePath, language: "zh-CN", variant })`（省略 `language` 默认记为 `zh-CN`，非中文译版务必显式传 BCP 47 标签；双栏对照 PDF 传 `variant: "sbs"`），核对预览无阻断后再携带 `previewVersion`、`expectedUpdatedAt`、`requestId` 调用 `attach_translated_pdf` 提交。严格模式下桌面运行中需用户授权传 `allowWhileAppRunning: true`；开启 `PAPERQUAY_MCP_ALLOW_PARALLEL=1`（ADR-0006 自主并行写）后 Class A 写入无需 `allowWhileAppRunning`，但仍强制执行 `preview_attachment_change` 确认流；若使用 `PAPERQUAY_MCP_PROFILE=core`，可切换 `full` 或直接调用 `pq attachment preview` + `pq attachment attach-translated`。

## 客户端配置

### 安装版（推荐）

安装包把服务放在 asar 之外：`resources/paperquay-mcp/server.cjs`（同目录还包含 `ragWorker.cjs`、免环境变量启动器 `paperquay-mcp.cmd` / `paperquay-mcp.sh`、`bundle-manifest.json` `schemaVersion: 2`，以及 `node_modules/` 下的 `sqlite-vec` 和当前平台 `sqlite-vec-<os>-<arch>` 原生扩展；服务已全面使用 Node 内置 `node:sqlite`，无 WASM SQLite 依赖）。缺少 `sqlite-vec` 时启动会报 `Cannot find module 'sqlite-vec'`。不要执行 asar 内的文件。

默认**标准模式**用应用自带的 `PaperQuay.exe` 并设置 `ELECTRON_RUN_AS_NODE=1` 启动，不需要另装 Node.js。设置页“Agent 集成”支持切换**标准模式**与**免环境变量兼容模式**（见下文[免环境变量启动](#免环境变量启动兼容禁用-env-的客户端)），并按当前安装路径生成 `Proma`、`Claude / Cursor / Antigravity (mcpServers)`、`Codex (TOML)` 的配置片段且带上 `--data-dir`，优先复制该片段。Proma 标准模式示例：

```json
{
  "servers": {
    "paperquay": {
      "type": "stdio",
      "command": "C:/Program Files/PaperQuay/PaperQuay.exe",
      "args": [
        "C:/Program Files/PaperQuay/resources/paperquay-mcp/server.cjs",
        "--data-dir",
        "C:/Users/<you>/AppData/Roaming/PaperQuay/PaperQuay"
      ],
      "env": { "ELECTRON_RUN_AS_NODE": "1" },
      "enabled": true
    }
  }
}
```

路径以设置页或实际安装目录为准。也可以用 Node.js 22.13 或更高版本直接执行同一个 `server.cjs`（服务依赖 `node:sqlite`）。

其他客户端的格式：

- **Antigravity**（`~/.gemini/config/mcp_config.json`）、**Claude Code**（`~/.claude.json`）、**Claude Desktop**（`claude_desktop_config.json`）、**Cursor**（`~/.cursor/mcp.json`）、**Pi**（`~/.pi/agent/mcp.json` 或项目 `.mcp.json`）：`{"mcpServers": {"paperquay": {"command": ..., "args": [...], "env": {...}}}}`
- **Codex**（`~/.codex/config.toml` 或项目 `.codex/config.toml`）：

```toml
[mcp_servers.paperquay]
command = "C:/Program Files/PaperQuay/PaperQuay.exe"
args = [
  "C:/Program Files/PaperQuay/resources/paperquay-mcp/server.cjs",
  "--data-dir",
  "C:/Users/<you>/AppData/Roaming/PaperQuay/PaperQuay",
]
env = { ELECTRON_RUN_AS_NODE = "1" }
```

### 开发模式

从源码运行时入口是 `bin/paperquay-mcp.cjs`，用系统 Node.js（22.13 或更高）启动，也可以执行 `npm run mcp`。开发模式下设置页会自动探测满足 `>= 22.13` 的系统 Node.js 绝对路径（未检测到时回退为 `node`），`args` 第一项为 `<仓库路径>/bin/paperquay-mcp.cjs` 且无需 `env`。

## 数据目录

未指定时，服务按顺序探测下列目录，选第一个含 `paperquay-library.sqlite` 或 `paperquay-rag.sqlite` 的：

- Windows：`%APPDATA%/PaperQuay/PaperQuay`、`%APPDATA%/paperquay/PaperQuay`、`%APPDATA%/PaperQuay`、`%APPDATA%/paperquay`
- 源码在 macOS / Linux 运行时：`~/Library/Application Support/PaperQuay[/PaperQuay]`、`~/.config/PaperQuay[/PaperQuay]`

指定其他目录（如测试用的一次性目录）：

```bash
node bin/paperquay-mcp.cjs --data-dir="D:/MyPaperQuayData"
# 或
export PAPERQUAY_DATA_DIR="D:/MyPaperQuayData"
```

## 检索模式

`search_knowledge_base` 和 `search_notes` 都支持 `mode`：

| 模式 | 行为 |
| :--- | :--- |
| `auto`（默认） | 有可用 Embedding 配置时走混合检索，否则静默使用关键词检索 |
| `hybrid` | 强制尝试混合检索；不可用时降级为关键词检索，并返回 `warning` |
| `keyword` | 只用关键词检索，不发起网络请求 |

- 混合检索把查询向量化，在 `sqlite-vec` 索引上做 KNN 召回（传 `paperId` 时限定单篇，已排除文献与合法 `(document_key, source_type)` 在预过滤阶段剔除），再与 FTS5 结果和短词精确兜底通道（`exact`，覆盖双字中文术语、双字英文缩写、公式与文献编号）经 RRF 融合，并执行同页 `mineru-markdown` 优先去重与单篇多样性配额。`retrievalMode` 标明实际生效的方式（`hybrid`/`keyword`），每条结果的 `channels` 标明命中通道（`vector`/`fts`/`exact`/`like`）。
- 关键词检索在停用词过滤后命中为空、分词失败、短词或特殊字符时回退到精确或 LIKE 模糊匹配。
- 笔记向量只覆盖标题和可编辑正文，不含锚点证据和原文快照。向量由应用在保存、导入、vault 回导后生成；已有笔记可在笔记工具栏手动重建。`search_notes` 使用单次批量向量 KNN 与 `bm25` 相关性排序，空查询按笔记排序返回。

**配置与隐私**：服务读取 `<数据目录>/.settings/paperquay.config.json` 中的 `settings.embeddingBaseUrl`、`embeddingModel`、`embeddingDimensions` 和 `secrets.embeddingApiKey`，应用内改配置后下一次调用即生效。混合检索会把查询文本发送到该 Embedding 端点。设 `PAPERQUAY_MCP_EMBEDDING=off`（不区分大小写）可禁用这类请求，强制关键词检索。

## 使用示例

> “在 PaperQuay 知识库里查 Transformer 多头注意力的解释，给出文献和页码。”

Agent 调用 `search_knowledge_base({ query: "multi-head attention" })`，根据返回的 `paperTitle`、`pageNumber`、`snippet` 作答，并给出如“根据《Attention Is All You Need》第 2 页……”的引用。

## 检索、参数校验与错误边界

- **严格参数校验**：全部 105 个工具在进入 handler 前都经 `validateToolArguments` 严格校验：拒绝非对象参数、未声明参数、缺失必填字段，以及类型、`enum`、`minimum`/`maximum` 和数组元素校验失败。调用失败返回 `INVALID_ARGUMENTS`，`details` 包含 `tool`、`unknownKeys`、`allowedKeys`、`suggestions`（基于大小写/子串/字母重排/编辑距离为每个未知参数提供最多 3 个拼写建议）与 `issues`。服务不再静默忽略未声明参数。
- **结构化错误信封与 `structuredContent`**：所有工具执行错误（含 `INVALID_ARGUMENTS`、`UNKNOWN_TOOL`、`PAPER_CONFLICT`、`NOTE_CONFLICT`、`GRAPH_RELATION_CONFLICT`、`NODE_NOT_FOUND`、`INVALID_ANCHOR_BLOCK`、`BACKUP_RESTORE_PENDING`、`APP_RUNNING_WRITE_BLOCKED`、`MCP_WRITE_DISABLED`、`NOTE_ANCHOR_MISSING`、`PREVIEW_REQUIRED`、`PREVIEW_EXPIRED`、`PREVIEW_CONFLICT`、`MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW`、`REBUILD_NOT_STARTED`、`FILE_PERMISSION_DENIED`、`FILE_LOCKED`、`SHARED_FILE_CANNOT_BE_DELETED`、`LAYOUT_CONFLICT`、`NO_PRIMARY_PDF`、`STALE_SOURCE`、`TOOL_EXECUTION_ERROR`）均返回统一结构化信封 `{ ok: false, errorCode, tool, message, retryable, details, recoveryHint }`；其中 `NOTE_CONFLICT`、`PAPER_CONFLICT`、`GRAPH_RELATION_CONFLICT`、`PREVIEW_REQUIRED`、`PREVIEW_EXPIRED`、`PREVIEW_CONFLICT`、`BACKUP_RESTORE_PENDING`、`APP_RUNNING_WRITE_BLOCKED` 的 `retryable` 为 `true`。该信封同时附于 `content[0].text` 末尾，并在协商协议为 `2025-03-26` 或 `2025-06-18` 时作为 `structuredContent` 返回。
- **`locatorState` 定位强度语义**：由共享模块 `src/shared/locatorState.cjs` 确定性计算，共三级——`page-grounded`（具备合法 `paperId` 与页码且非回退文本）、`structure-grounded`（缺少可靠页码，但具备 `blockId`/`chunkId`/`sectionTitle` 结构锚点）、`source-limited`（来源或解析信息不足以定位原文）。`locatorState` 仅描述位置锚定强度，不代表原文在语义上证实某项主张，引用时须逐条保留、不得升级。
- **`search_knowledge_base` 范围过滤与 `paperIds` 边界**：`paperId` 与 `paperIds` 互斥；`paperIds` 接受 1–30 篇有效文献 ID，内部规范化去重并保序，多篇检索响应附带 `scopePaperIds`，并支持 `maxChunksPerPaper`（1–20）控制单篇多样性上限。可选范围参数 `pageStart`/`pageEnd`（1-based，自动转换为 0-based `page_index`）、`sectionIds`、`sectionPathPrefix` 与 `nodeId`（自动沿 `rag_nodes` 展开后代节点）透传至向量、FTS5、精确信号与 LIKE 四通道，并兼容缺少新列的旧版 SQLite 库。
- **`read_paper_content` 边界**：`auto` 按页优先 `mineru-markdown`，缺页回退 `pdf-text`。页范围 `pageStart`/`pageEnd` 为闭区间且单次最多 20 页；`blockId`/`chunkId`、`nodeId`/`sectionId` 与页过滤参数三组之间互斥，锚点模式读取同源前后各 `around`（0–10，默认 2）个邻接切片并标记 `isAnchor: true`，章节模式沿 `rag_nodes` 后代或 `section_id`/MinerU 标题跨度按序返回 `nodeId`/`sectionTitle`/`pageRange`。`maxChars`（500–80000，默认 24000）限制返回总字符数，响应同时给出每块与顶层的 `locatorState` 以及 `truncated`、`returnedChars`、`maxChars`。单页仅含标题时查看 `pageNotice`，用 `offset` 和 `nextOffset` 续读。
- **其他边界**：`get_paper_brief.notes` 按 `paper_id`、`linked_paper_id`、`note_paper_links` 三路并集去重。大纲、批注和图表返回 0-based `pageIndex` 与 1-based `pageNumber`，对外引用使用后者。`aiSummary` 仅用于阅读导航，关键数值、表格与原文内部矛盾须回查原文页码或图表。`search_notes` 的 FTS 滞后 `warning` 表示已自动 LIKE 补全，打开桌面端可自动重建索引。

## 免环境变量启动（兼容禁用 `env` 的客户端）

Windows 使用 `cmd.exe /d /c "<resources>\paperquay-mcp\paperquay-mcp.cmd" --data-dir <dir>`，避免 Node 22/24 的 `shell: false` 直接启动 cmd 文件时报 `EINVAL`。macOS/Linux 普通安装使用 `paperquay-mcp.sh`。AppImage 保持 `APPIMAGE` 与 `ELECTRON_RUN_AS_NODE=1`。也可用系统 Node >= 22.13 的绝对路径直连 `server.cjs --data-dir <dir>`。同步切至 `env-free` 模式时仅管理 `ELECTRON_RUN_AS_NODE` 与 `PAPERQUAY_MCP_ALLOW_PARALLEL` 两个托管键，完整保留用户自定义的 `PAPERQUAY_MCP_WRITE=off`、`PAPERQUAY_MCP_PROFILE`、`PAPERQUAY_DATA_DIR` 及 Codex TOML `enabled`/点号键/子表字段；若目标模式会移除不可丢弃的用户策略键或遇到无法安全解析的 TOML，返回 `ENV_POLICY_CONFLICT` / `TOML_PARSE_UNSUPPORTED` 拒绝静默覆盖。新 Proma 工作区可使用 `npm run mcp:sync-config -- --init-proma=<workspace-dir>`（可附加 `--env-free` 写入免环境变量配置，若目标文件已存在会自动生成带时间戳的 `.bak` 备份并保留其他 server）；默认不带 `--init-proma` 时（如 `--proma-all`）仍仅同步已有 `servers.paperquay.description`。

`bundle-manifest.json` 的 `schemaVersion: 2` 记录 `runtimeEntry`、`workerFile`、`sourceEntry`、`sourceWorkerEntry`、`entrySha256`、`serverSha256`、`workerSha256`、`sourceGraphSha256`、`inputFileCount`、`sourceFiles` 和 `toolCount`。构建审计重算源码图哈希，`verifyInstalledMcpBundle` 在安装目录校验运行文件哈希和依赖。

## MCP Resources

服务声明 `capabilities.resources: { subscribe: false, listChanged: false }`，支持 `resources/list`、`resources/templates/list` 与 `resources/read`：

| URI / 模板 | 名称 | MIME | 说明 |
| :--- | :--- | :--- | :--- |
| `paperquay://library/overview` | `library-overview` | `application/json` | 静态资源：当前文库、附件、笔记、分类与 RAG 索引家底汇总 |
| `paperquay://notes/charter` | `notes-charter` | `text/markdown` | 静态资源：PaperQuay 笔记宪章（页面类型、命名双链、摘录卡红线与写入边界）；由 `electron/mcp/notesCharter.cjs` 静态内嵌进 `server.cjs`，打包后离线可用 |
| `paperquay://server/capabilities` | `PaperQuay Server Capabilities` | `application/json` | 静态资源：运行时能力快照，含 `version`、当前 MCP `profile`（`full`/`core`）、`toolCount`、`toolNamesHash`、`parallelWriteMode`、`supportsBatchIndex`、`rebuildRunnerAvailable` 与 `pdfjsAvailable`（零密钥、零敏感路径） |
| `paperquay://paper/{paperId}/brief` | `paper-brief` | `application/json` | 动态模板：单篇文献精读上下文（等价默认参数的 `get_paper_brief`） |
| `paperquay://paper/{paperId}/outline` | `paper-outline` | `application/json` | 动态模板：单篇文献 MinerU/RAG 结构大纲（等价默认参数的 `get_paper_outline`） |

未知 URI 或不存在的 `paperId` 返回 JSON-RPC `-32002`（`RESOURCE_NOT_FOUND`）；空 URI 返回 `-32602`。

## MCP Prompts

服务声明 `capabilities.prompts: { listChanged: false }`，支持 `prompts/list` 与 `prompts/get`：

| Prompt 名称 | 用途 | 必填参数 | 可选参数 |
| :--- | :--- | :--- | :--- |
| `paperquay_xray_paper` | 对本地论文做带锚点的结构化精读 | `paperId` | `focus` |
| `paperquay_build_paper_card` | 基于原文证据构建 `paper-card` 并可选写入笔记 | `paperId` | `saveToNote` |
| `paperquay_mece_synthesis` | 围绕主题对比综合本地多篇文献并建证据矩阵 | `topic` | `paperIds`、`categoryId` |
| `paperquay_forensic_audit` | 对论文主张、数值与图表进行一致性审计 | `paperId` | `focusClaims` |
| `paperquay_idea_stress_test` | 用本地库反例与竞争解释压力测试研究想法 | `ideaSummary` | `categoryId` |
| `paperquay_prepare_evidence_packet` | 整理带定位、证据等级（L1/L2/L3）与缺口的 Evidence Packet（可承接侧边栏 QA） | `researchQuestion` | `paperIds`、`citationStyle` |
| `paperquay_lineage_graph` | 围绕课题组、引文枢纽、作者变体与方法继承构建学术谱系图谱 | `topic` | `categoryId`、`focusAuthors` |

先通过 `prompts/list` 获取参数定义，再以 `prompts/get` 传入参数对象；未知 Prompt 名称、未知参数、必填项缺失或任意参数为空均返回 JSON-RPC `-32602`。所有内置提示都强制使用真实工具核对正文位置，并保留 `locatorState` 与证据等级边界。
