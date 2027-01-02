# 侧边栏问答：检索与回答流程

> 核对基线：`0.18.2`，2027-01-02。对象是阅读器右侧 `AssistantSidebar` 的“问答 / Chat”面板（含脱离浮动窗口）、9–11 工具自适应多轮检索、单篇/多篇保溯源 Map-Reduce、侧边栏科研技能层（Research Skills），以及底层 SQLite 会话存储 `qa_sessions` / `qa_messages` / `qa_search_fts`。
>
> 主要入口：`src/features/reader/AssistantSidebar.tsx` → `src/features/reader/assistantSidebarChat.tsx`（拆分至 `src/features/reader/chat/*.tsx`）→ `src/features/reader/hooks/useReaderQa.ts`（拆分至 `useQaSessions.ts`、`useQaCitations.ts`、`useQaStreaming.ts`、`qaHookHelpers.ts`；会话持久化经 `src/services/qaSessions.ts` → `electron/backend/qaSessionStore.cjs`）。检索与上下文装配在 `src/services/localRag.ts`、`src/features/reader/readerRag.ts`、`src/services/qaQueryRewrite.ts`、`electron/backend/rag/retrieval.cjs`；回答、多轮循环与多篇 Map-Reduce 在主进程 `electron/backend/aiCommands.cjs`、`electron/backend/qaAgenticLoop.cjs`、`electron/backend/qaRetrievalToolbox.cjs`、`electron/backend/prompts/qaPrompt.cjs` 与 `electron/backend/openAiTransport.cjs` / `sseStreamParser.cjs`。

## 图 1：一次提问的完整流程

```mermaid
flowchart TD
  ASK["用户在右侧边栏 / 浮窗输入问题<br/>支持 / 科研模式与快捷模板、@page/@refs/@notes/@annotations、贴图与图表块"] --> CHECK{"前置检查<br/>当前文献、问题非空、科研模式范围兼容、<br/>问答模型已配置、视觉附件匹配、会话未在回复"}
  CHECK -->|不通过| STOP["提示并停止"]
  CHECK -->|通过| MSG["写入 user 消息 + 空 assistant 占位（记录 researchSkill）<br/>会话标题取首条用户消息前 36 字，立即落盘 SQLite"]
  MSG --> BUDGET{"模型预设填写了 contextWindow？"}
  BUDGET -->|是| TB["computeQaTokenBudget()<br/>contextWindow - outputTokens - 最近12条历史 - 完整系统提示(含L2/L3)<br/>- 选中摘录 - @指令 - 工具schema(多轮) - 封装余量；≤ 0 报错"]
  BUDGET -->|否| TB0["tokenBudget 未定义<br/>后续不按上下文预算裁剪"]
  TB --> LOAD
  TB0 --> LOAD
  LOAD["按设置加载源文本<br/>PDF 文本 和 / 或 MinerU 有效编辑块"] --> LOADERR{"加载失败？"}
  LOADERR -->|是| STOPERR["报错：先加载 PDF 或 MinerU"]
  LOADERR -->|否| RAGGATE{"RAG 门控<br/>qaRagEnabled 且 localRagEnabled<br/>且 ragSourceMode ≠ off"}
  RAGGATE -->|否| SCOPEGATE{"qaScopeMode"}
  RAGGATE -->|是| EMBCFG{"Embedding baseUrl / model / apiKey<br/>是否完整？"}
  EMBCFG -->|否| SCOPEGATE
  SCOPEGATE -->|current| FALLBACK{"按 qaSourceMode 回退"}
  SCOPEGATE -->|selected / library| NEEDRAG["报错：范围问答需要<br/>开启 RAG 与 Embedding 配置"]
  EMBCFG -->|是| SCOPE{"qaScopeMode"}
  SCOPE -->|current| EXCL{"当前文献 ragEnabled === false？"}
  EXCL -->|是| FALLBACK
  EXCL -->|否| REWRITE{"单轮模式 & 多轮短问/指代 & 开启改写？"}
  REWRITE -->|是| REW["rewriteQaQueryIfNeeded()<br/>temperature=0 / 4s 超时 / 失败回退"]
  REWRITE -->|否| RESOLVE["resolveLocalRag()<br/>当前文献完整路径（多轮取 40% 预算作种子）"]
  REW --> RESOLVE
  SCOPE -->|selected| LOADDOC["逐篇加载选中文献<br/>结构块 / PDF 文本<br/>按 workspaceId + updatedAt 缓存"]
  SCOPE -->|library| LIBIDX["构建全库文献身份<br/>只读已就绪索引，不建索引"]
  LOADDOC --> SCOPED["resolveScopedLocalRag()<br/>selected：单次嵌入复用 + 逐篇检索 + offset 编号"]
  LIBIDX --> SCOPED2["resolveScopedLocalRag()<br/>library：全局 topK + 文献映射 + 单篇配额"]
  SCOPED --> SCOPEDOK{"retrieved？"}
  SCOPED2 --> SCOPEDOK
  SCOPEDOK -->|是| MERGEOUT["合并多篇 Source [S1] / 引用<br/>记录跳过文献"]
  SCOPEDOK -->|否| SCOPEERR["报错：列出未就绪 / 被排除 /<br/>无正文 / 缺 PDF 的文献"]
  MERGEOUT --> ROUTE{"主进程执行路径"}
  RESOLVE --> PREP["prepareReaderRagDocument()<br/>mineru-chunks-v6（420-token + 表格保结构 + 跨页续段合并）"]
  PREP --> SRC{"有可用来源？"}
  SRC -->|否| NOSRC["no-sources"]
  SRC -->|是| IDX{"每个来源的索引<br/>status=ready 且模型键一致？"}
  IDX -->|否| LAZY["ensurePreparedSourceIndexed()<br/>快速路径或批量 embedding 建索引"]
  LAZY --> IDXOK{"索引就绪？"}
  IDXOK -->|否| IDXFAIL["indexing / failed / excluded"]
  IDXOK -->|是| QUERY["构造检索文本<br/>有摘录：Question + Selected excerpt<br/>无摘录：问题 / 改写检索词"]
  IDX -->|是| STALE{"sourceSignature 变化？"}
  STALE -->|是| BG["后台 staging 重建（受 ragMembership 锁保护）<br/>本轮继续用旧索引回答"]
  STALE -->|否| QUERY
  BG --> QUERY
  QUERY --> EMBED["向量化查询<br/>OpenAI 兼容 /embeddings"]
  EMBED --> RET["逐来源检索<br/>单轮 topK = localRagTopK（默认 6）<br/>多轮种子：current≤4 / selected=2/篇 / library=6"]
  RET --> VEC["向量通道<br/>sqlite-vec KNN（余弦距离，limit ≤ 256）"]
  RET --> FTS["关键词通道<br/>FTS5 trigram + 停用词过滤"]
  RET --> EXACT["精确通道 exact<br/>短词 / 公式 / 文献编号"]
  VEC --> FUSE{"FTS 或 exact 有命中？"}
  FTS --> FUSE
  EXACT --> FUSE
  FUSE -->|是| RRF["RRF k=60 融合<br/>score = 1 - Σ 1/(60+rank+1)"]
  FUSE -->|否| VECONLY["仅向量结果<br/>保留原始 distance"]
  RRF --> MERGE["多来源时合并<br/>相关性过滤 + 同页 MinerU 优先去重"]
  VECONLY --> MERGE
  MERGE --> CTX["buildRagContextText()<br/>取 topK 作为种子"]
  CTX --> EXPAND["读入上下文<br/>标题扩章 / 邻接扩展<br/>公式与文献编号确定性补全"]
  EXPAND --> BUDGET2["预算裁剪<br/>单目标 1500 / 整问 6000 token<br/>再按 tokenBudget 丢尾段或硬截断"]
  BUDGET2 --> RENDER["渲染 Source [S1] 段落（含 citationIndexOffset）<br/>生成带 documentKey 的引用对象"]
  RENDER --> HASCTX{"生成出可用上下文？"}
  HASCTX -->|是| ROUTE
  HASCTX -->|否| EMPTY["empty"]
  NOSRC --> FALLBACK
  IDXFAIL --> FALLBACK
  EMPTY --> FALLBACK
  FALLBACK -->|pdf-text| PDF["PDF 全文按 tokenBudget 截断"]
  FALLBACK -->|mineru-markdown| MD["MinerU Markdown 按 tokenBudget 截断"]
  PDF --> ROUTE
  MD --> ROUTE
  ROUTE -->|"/synthesize 多篇且上下文 > 24k"| MR["runSynthesisMapReduce()<br/>按论文分批 Map + 跨篇 [Sn] 过滤 → Reduce 回填"]
  ROUTE -->|"多轮模式且 RAG 命中"| ADAPT["runAdaptiveQaLoop()<br/>9 个只读工具 · 160ms/80字缓冲 · 收尾 plainText 轮"]
  ROUTE -->|"普通单轮"| PROMPT["prompts/qaPrompt.cjs（qa-prompt-v3）<br/>L1 核心证据 > L2 科研模式 > L3 用户偏好"]
  PROMPT --> STREAM["流式请求 OpenAI 兼容接口（openAiTransport / sseStreamParser）<br/>透传 maxOutputTokens / UTF-16 清洗 / 超时与退避重试"]
  MR --> DELTA["IPC 事件 paperquay://qa-stream<br/>delta / thinking_delta / round_start / tool_step / citations_snapshot / done / error"]
  ADAPT --> DELTA
  STREAM --> DELTA
  DELTA --> FINISH{"结束状态"}
  FINISH -->|成功| COMMIT["normalizeQaResearchCard(/card) + auditQaAssistantResponse(<5ms)<br/>提交回答并落盘 SQLite（含 skill_meta_json / retrieval_trace_json）"]
  FINISH -->|手动停止| PARTIAL["有部分文本则审计并落盘<br/>否则删除占位"]
  FINISH -->|错误| ERROR["有部分文本则审计并落盘<br/>否则删占位并提示"]
  COMMIT --> UI["渲染回答<br/>定位强度与证据审计条 · 检索轨迹 · [S1] 徽章/跨文献跳转<br/>HTML KaTeX 沙盒 · 重试/编辑 · 按模式 pageKind 存为/追加笔记"]
  PARTIAL --> UI
  ERROR --> UI
```

> 图里把 `qaScopeMode` 画成了三条路径：`current` 走当前文献的完整检索与全文回退；`selected` 逐篇加载选中文献的块 / PDF 文本后调用 `resolveScopedLocalRag()`，允许懒建索引；`library` 只读已就绪索引，不触发整库建索引。多文献范围没有“当前文献全文”可退，失败时直接列出未就绪 / 被排除 / 无正文的文献，避免拿当前文献冒充范围答案。
>
> **v0.8.2–v0.9.0 长文档增量演进**：`resolveLocalRag()` 按 `(documentKey, sourceSignature, extractorVersion)` 缓存 `PreparedRagDocument`（24 条 LRU）避免每次提问同步重分块；`ensurePreparedSourceIndexed()` 升级为两阶段状态机（Phase 1 `rag_index_document_lexical` 落盘即置 `lexical_ready_at` 开放 FTS/精确/读页检索 → Phase 2 按当前阅读页所在章优先、Provider 动态分批 + 默认并发 `3` AIMD 429 降速回填 `rag_attach_chunk_vectors`，并按 `content_hash` 复用既有向量）；聊天区 `QaComposerBar` 内嵌 `RagIndexProgressBanner` 实时展示逐批进度并支持 `ai_cancel_embedding` 跨 IPC 立即中止在途请求；大 PDF 的 `pdf-text` 路径经主进程 `pdf_extract_text_pages` 分片流式提取，纯 `pdf-text` 引用点击 `[Sn]` 自动回退切回阅读态跳页。
>
> **v0.10.0 长文档 Phase 2 演进**：`rag_chunks_fts` 迁至双列 `unicode61 + app_bigram_edge`（`body` 1.0 + `section_path` 0.35，500 块/批后台无损重建）并按分层 `AND → OR` 检索；向量/FTS/精确三路统一支持 `pageStart`/`pageEnd`/`sectionIds`/`sectionPathPrefix` 范围过滤；单篇 RRF 池扩至 Top-35..40 后接入 `electron/backend/rag/rerank.cjs` 分层精排（原生 `/rerank` HTTP API + 独立 `enc:v2:` 密钥 + 可选 LLM Listwise 列表重排降级，异常无缝回退 RRF），重排后执行 1-hop `rag_chunk_xrefs` 补全（≤4 条 / 1,200 tok）与同子节有界 Auto-Merge（≤1,200 tok）；强 BM25 或明确公式/图表信号短路跳过多余 `rewriteQaQueryIfNeeded`。
>
> **v0.11.0–v0.17.0 长文档章节切分与渐进导览演进**：`electron/backend/pdfStructureExtractor.cjs`（锁外流式 PDF.js，零静态内联）+ `electron/backend/rag/printedTocParser.cjs` + 零-`require` 的 `src/shared/longDocOutline.cjs` 组成五层混合级联章节切分引擎（Stage 0 去噪、Tier 1 垃圾书签门禁 `FULL/SKELETON/IGNORE`、Tier 2 印刷目录偏移校准与质量分仲裁、Tier 3 MinerU `bbox` 单行高聚类/退化熔断/目录与表格区排除、可选 Tier 4 显式触发滑窗 AI 校准与 `verify_toc` 回验、Tier 5 确定性 `classifySectionSubRole`），配合 `persistStructureTree` 的 `doc_type` 自愈落盘 `rag_documents`/`rag_nodes`/`rag_nodes_fts` 与 `rag_chunks.node_id`；`qaRetrievalToolbox.cjs` 提供长文档 11 工具，`qaAgenticLoop.cjs` 与 `qaSynthesisMapReduce.cjs` 支持长文档动态轮数/证据缩放与按章流式 Map-Reduce；`electron/backend/rag/overview.cjs`、`overviewPlanner.cjs` 与独立缓存表 `rag_node_summary_cache`（`summaryCache.cjs`，支持跨粒度压缩归并、pre-v0.11 只读表存在性守卫与 3 条删除清理路径）落地推理模型输出预算感知 + `openAiTransport.cjs` HTTP 400 `reasoning_effort` 自动降级 + `finish_reason === 'length'` 截断重试与严格对象解析（拒写脏 `'ready'`）、抗前言劫持四槽预算与按页/Token 加权 Group-and-Reduce、`synthesisMode` 四态（`full` / `executive_only` / `selected_chapters` / `repair_corrupted`）、瘦身 `overview_json` + 三端统一水合与章下内联 `noteAnchorBlock` 防重复导出；前端经 `src/stores/useLongDocOverviewStore.ts` 按 `documentKey` 托管全局进度监听与暂停状态，支持冷启动自动加载、跨侧栏与跨文献保活暂停、损坏摘要防御清洗与一键外科修复。

## 流程分解

### 1. 提问与前置检查

| 步骤 | 实际行为 | 代码位置 |
| :--- | :--- | :--- |
| 入口 | `AssistantSidebar` 的 Chat 面板；`activePanel === 'chat'` 时才挂载 `ChatWorkspacePanel`。脱离浮动窗口复用同一面板且不卸载右侧其余面板（`readerDetachedSidebar.ts`）。聊天 UI 按职责拆分为 `QaComposerBar`、`QaResearchModeBar`、`ChatMessageRow`、`HtmlAnswerFrame`、`RetrievalTraceBlock`、`ChatHistoryPopover`、`SelectedPapersScopePopover`。PDF.js 全局键盘/剪贴板/拖放监听由 `pdfJsAnnotationGuard.ts` 限定在活动 PDF 容器内，输入法组合态由 `useImeSafeTextareaValue.ts` 保护。 | `src/features/reader/AssistantSidebar.tsx`；`src/features/reader/assistantSidebarChat.tsx`；`src/features/reader/chat/*.tsx` |
| 前置检查 | 必须有当前文献、非空问题（或展开后的 `/` 科研模式 / 快捷模板 / `@` 指令）、科研模式与当前有效范围兼容、已选问答模型预设、模型已配置、若含图片/截图附件则模型须 `supportsVision === true`；同一会话正在回复时拒绝再次发送。草稿仅在发送被接受后清空。 | `src/features/reader/hooks/useQaStreaming.ts`；`src/features/reader/hooks/qaHookHelpers.ts` (`validateQaTurnPreconditions`) |
| 消息落盘 | 先写 user 消息和空的 assistant 占位（若启用科研模式则记录 `researchSkill`）；会话标题取首条用户消息前 36 字；问答会话持久化至 SQLite `qa_sessions` / `qa_messages`（支持单篇与跨文献全局会话，`selected`/`library` 新会话自动归属 `global`，启动/打开时从 `localStorage` 无损迁移）。 | `src/features/reader/hooks/useQaStreaming.ts`；`src/features/reader/hooks/useQaSessions.ts`；`electron/backend/qaSessionStore.cjs` |
| 真实上下文预算 | 仅当预设 `contextWindow > 0` 时由 `computeQaTokenBudget()` 核算：`contextWindow - outputTokens - historyTokens（最近 12 条） - questionTokens - systemTokens（实际构建的 Markdown/HTML system prompt，含多轮规则、L2 科研模式与 L3 用户偏好） - 选中摘录 - @指令上下文 - toolSchemaAllowance（多轮模式序列化工具定义） - envelopeAllowance（128 + 消息数×8）`；`≤ 0` 直接报错。`outputTokens` 未填时按 `min(4096, floor(contextWindow * 0.25))` 预留；`contextWindow` 未填时 `tokenBudget` 为 `undefined`，不做预算裁剪。多轮模式下，Round-0 种子检索拿 `floor(tokenBudget * 0.4)`，工具箱证据预算拿 `min(16000, floor(tokenBudget * 0.6))`。 | `src/features/reader/hooks/qaHookHelpers.ts` (`computeQaTokenBudget`)；`src/shared/qaTokenEstimate.cjs`；`src/features/reader/adaptiveQaPayload.ts` |
| 中止 | 每个会话一个 `AbortController`；切换文献、关闭标签页、点“停止”都会触发。`signal` 传进 `resolveLocalRag()` / `resolveScopedLocalRag()`、主进程流式问答、多轮循环工具箱与多篇 `/synthesize` Map-Reduce；`library` 分支的外层单次检索查询向量化仍只中止外层等待。 | `src/features/reader/hooks/useQaStreaming.ts`；`src/features/reader/readerQaAbort.ts`；`electron/backend/aiCommands.cjs` |

### 2. 源文本与 RAG 门控

| 条件 | `current` 范围 | `selected` / `library` 范围 |
| :--- | :--- | :--- |
| `ragSourceMode` 为 `pdf-text` / `hybrid`，或 `qaSourceMode = 'pdf-text'` | 加载当前 PDF；`qaSourceMode = 'pdf-text'` 时没有 PDF 或没有可用文本直接报错。 | 当前文献的 PDF 文本按尽力加载，失败不阻塞；选中文献的 PDF 文本在 `selected` 分支逐篇加载。 |
| `ragSourceMode` 为 `mineru-markdown` / `hybrid`，或 `qaSourceMode = 'mineru-markdown'` | 加载当前 MinerU Markdown；有手动块编辑时用 `buildMineruMarkdownDocument(effectiveBlocks)` 重建；`qaSourceMode = 'mineru-markdown'` 且 Markdown 与结构块都为空时直接报错。 | 当前文献按尽力加载；Markdown 缓存缺失时用 `buildMineruMarkdownDocument(effectiveBlocks)` 重建；选中文献用其结构块重建。 |
| RAG 开关关闭、`settings.localRagEnabled = false`、`ragSourceMode = 'off'` | `disabled`，回退到当前文献全文。 | 生效范围自动回退为 `current`（若科研模式要求多文献范围则前置拦截并提示切换）。 |
| 当前文献 `ragEnabled === false` | `excluded`，回退到当前文献全文。 | 当前文献的排除状态不短路；由 `resolveScopedLocalRag()` 逐篇过滤。 |
| Embedding 的 `baseUrl` / `model` / `apiKey` 不完整 | `missing-embedding-config`，回退到当前文献全文。 | 报错：多文献范围需要 Embedding 配置。 |
| `selected` 且没有勾选任何文献 | — | 报错：至少选择一篇文献。 |
| 以上都通过 | 调用 `resolveLocalRag()`。 | 调用 `resolveScopedLocalRag()`。 |

默认值：`localRagEnabled = true`、`localRagTopK = 6`、`ragSourceMode = 'hybrid'`、`qaSourceMode = 'mineru-markdown'`（`src/features/reader/readerShared.ts`）。

### 3. 索引准备与多文献范围

`current` 范围由 `resolveLocalRag()` 先按 `ragSourceMode` 组装来源：

- MinerU：采用 `mineru-chunks-v6` 按块切分（受 `parse-edits/` 编辑与隐藏状态统一影响）。`page_header`、`page_footer`、`page_number`、`page_footnote`、`page_aside_text` 被丢弃；标题统一复用 `extractMineruHeadingLevel` / `extractMineruHeadingText` 兼容 `content_list_v2` 的 `content.level` / `content.title_content[]` 维护 `sectionId` / `sectionPath`；跨页/跨栏逻辑续段（`continuationOfBlockId`）自动合并并处理英文连字符断词与中文无缝拼接；HTML 表格经统一 `htmlTableToMarkdown` 转为结构化 Markdown（保留 `<sup>`/`<sub>` 与公式），超长表格切片自动重复表注与表头；引入 `DEFAULT_CHUNK_MAX_TOKENS = 420` 保护中文嵌入模型上限，避开 `$$...$$` / `\begin{...}` 公式块内部切分；分块正文附带 `[Paper: <Title> | Section: <SectionPath>]` 检索头；`uniqueChunks` 去重后连续重编号 `chunkIndex`。
- 两种来源均经 `src/shared/typographyNormalize.cjs` 规范化公式与代码之外的连字、软连字符、零宽字符和控制字符（保留展示层数学字母外观），分块重叠起点对齐单词边界；`rag_chunks_fts` 作为独立内容表在打开数据库时自动迁移回填，并通过 `normalizeTextForSearch` 对称折叠数学字母（`rag_chunks.text` 展示文本不变）。PDF.js 按 `hasEOL` 保留换行，在空白折叠前修复断行连字符。
- PDF：按 `# Page N` 分页，每页再按同样的长度与 token 上限切分；`chunkId` 形如 `pdf:<pageSection>:<index>`，邻接扩展放宽跨 1 页边界。
- 一个来源只有在“规范化文本非空且至少产出 1 个 chunk”时才会加入检索；MinerU Markdown 有文本但结构块为空时不会产生 MinerU RAG 来源。

索引状态：

| 状态 | 行为 |
| :--- | :--- |
| `status = 'ready'` 且 `embeddingModelKey` 一致 | 视为可用索引。 |
| 可用索引但 `sourceSignature` 变化（内容或 MinerU 抽取器版本变化） | 本轮继续用旧索引回答；同时后台 `rebuildSourceStaged` 暂存重建，不阻塞提问。 |
| 没有可用索引 | `ensurePreparedSourceIndexed()`：签名 / 模型 / 块数快速路径；否则批量 embedding 后写入并 finalize。失败会记录 `failed`，并进入 60 秒失败冷却。 |
| 最终没有 ready 来源 | 返回 `indexing`、`failed` 或 `excluded`。 |

多文献范围由 `resolveScopedLocalRag()` 处理：

| 范围 | 文档来源 | 索引策略 | 上下文 / 引用 |
| :--- | :--- | :--- | :--- |
| `selected` | 逐篇加载选中文献的结构块与 PDF 文本；当前已打开的文献直接复用；按 `workspaceId + updatedAt + PDF 路径` 缓存。没有文献记录或没有 PDF 的条目记为 `missing`。 | 逐篇调用 `resolveLocalRag()`，未就绪索引先懒建；每篇最多 `localRagTopK` 条证据（多轮种子为 2 条/篇）；单篇预算 `max(300, floor(tokenBudget / 文献数))`。 | 合并各篇 `documentText`，把 `# Source [n]` 和引用 label 按篇整体后移，避免编号冲突；任一篇被跳过时 `partialSources = true`。 |
| `library` | 不读每篇正文；用 `notePaperCandidates` 构造全库 `WorkspaceItem`（没有 PDF 也保留身份与 `ragEnabled`）。 | 只读 `rag_list_index_statuses` 里 `status='ready'`、模型键匹配、属于当前文库且未被排除的索引；不触发整库建索引。 | 用一个全局 `localRagTopK` 检索；按文献交错排序，先保证每篇至少一条证据；用文献身份映射补 `paperId` / `paperTitle`。 |

### 4. 用什么词检索

一次提问会同时产生四类“检索词”，用途不同：

| 通道 | 输入文本 | 词项如何构造 | 数量 / 长度上限 | 排序 |
| :--- | :--- | :--- | :--- | :--- |
| 向量通道 | 完整查询文本：有选中摘录时为 `Question:\n<问题>\n\nSelected excerpt:\n<摘录>`，否则为问题或（单轮模式下）条件改写后的检索词 | 整段文本送 OpenAI 兼容 `/embeddings` 端点（支持无 `apiKey` 本地端点及 429/5xx 重试），在 `sqlite-vec`（新库 `cosine`，兼容 L2）做 KNN | `topK = localRagTopK`（默认 6）；`candidateLimit = min(100, max(topK, topK*2))`；`knnLimit = min(256, max(candidateLimit * 8, 48))`；预过滤合法 `(document_key, source_type)` 与排除项 | `distance` 升序（越小越相关） |
| 关键词通道 | 同一查询文本，先去掉 `Question:/Selected excerpt:` 模板 | `buildFtsMatchQuery()` 剔除中英文停用词、为 4–6 字中文追加 3 字重叠切分，构造公式/文献/短符号/混合语言词项；问题词项不足 6 个时补摘录前 400 字符词项 | 去重后最多 32 个词项，空格转义后用 ` OR ` 连接；查询文本最多 2000 字符 | FTS5 `bm25`（越小越相关）；trigram 分词，初始化失败时退 `unicode61` |
| 精确通道 (`exact`) | 原始查询文本 | 扫描范围内 chunk 的公式/文献/短符号精确信号，并对 `<3` 字符中文双字词与双字英文缩写走有界 SQL `LIKE` + 词边界兜底 | 命中通道明确标记为 `'exact'`，并计入 `computeQueryTermCoverage` | 分数越低越靠前，进入 RRF 融合 |
| 上下文补全词 | 原始问题 + 前 4 条种子文本 | 抽取公式编号（问题允许独立括号，种子不允许）、文献编号；用于后文“确定性补全” | 公式最多 6 个；文献最多 3 个 | 直接查找对应公式块 / 文献条目，不参与向量或 FTS 排序 |

要点：

- **向量通道和关键词通道用的是同一段查询文本，但处理方式不同**：向量保留 `Question:/Selected excerpt:` 模板（单轮多轮次短问触发改写时使用改写 query）；FTS 会把模板剥掉并过滤停用词。
- **`exact` 是真实独立通道**：`retrieval.cjs` 与 MCP 均会把精确命中写入 `row.channels` 的 `'exact'`，`readerRag.ts` 对 `exact` 的加成逻辑在生产路径生效。
- **多文献 `usedChunkIds` 隔离与单次嵌入**：`usedChunkIds` 键为 `${documentKey}::${sourceType}::${chunkId}`，消除跨文献同 `chunkId` 覆盖；`selected` 模式在循环外复用单次 `queryEmbedding`，不再发起 N 次重复远程嵌入。

### 5. 哪些检索结果会被读进上下文

`buildRagContextText()` 不是“把 topK 直接拼起来”，而是按下面的顺序装配：

| 阶段 | 读什么 | 规则 / 上限 | 是否占预算 |
| :--- | :--- | :--- | :--- |
| 种子 | 合并后的前 `topK` 条检索结果 | 默认 6 条，最多 12 条（UI 设置）；PDF 的 `pdf:0:0` 若文本以 `# Page N` 开头且与预处理 chunk 前缀兼容，会回填 `pageIndex` | 种子文本本身不占邻接预算 |
| 标题扩章 | 命中块是 MinerU 标题（`type='title'` 或文本像章节标题）时，按文档顺序读取后续块 | 直到下一个标题；最多 3 个块或 2400 字符；不检查 token 预算 | 不占 1500 / 6000 预算 |
| 邻接扩展 | 普通正文 / 公式命中块的前后邻接 chunk | 每个方向最多 6 步；遇到标题、跨 section、已使用块（第一步）停止；可穿透短图注和连续公式组；PDF 种子要求检索文本与预处理 chunk 完全一致 | 单目标 1500 token；整问 6000 token；两者取剩余较小值 |
| 公式补全 | 问题中提到的公式编号；以及前 4 条种子文本中出现的公式编号 | 最多 6 个编号；优先找公式块；找到后附带邻接上下文 | 邻接预算 `min(800, max(250, 剩余整问预算))` |
| 文献补全 | 问题中的文献编号；仅在“问来源”或问题里出现公式编号时，补种子文本中的文献编号 | 最多 3 个编号；在文末 / 参考文献区找条目；不再扩展邻接 | 不额外占邻接预算 |
| 去重 | 所有阶段按 `chunkId` 去重 | 已读过的块不会重复加入 | — |
| 预算裁剪 | 已装配的 `Source` 段落 | 若提供了 `tokenBudget`：从尾部丢弃“非补全”段落，至少保留第一段；只剩一段仍超预算时二分硬截断并加 `[truncated]` | 使用第 1 节的 `tokenBudget` |
| 渲染 | 每个保留段落 | 固定格式：`# Source [S1]`（多文献模式附 `Paper: <Title> (<FirstAuthor>, <Year>) \| Page X · Section`）+ 正文；按 `citationIndexOffset` 偏移；公式块自动补 `$$` 包裹 | — |
| 引用对象 | 每个保留段落一个引用 | `id = cite:n`、`label = n`、`documentKey`、来源类型、页码、`blockId`、`chunkId`、480 字符预览、`evidenceKind`（text / image / table / equation）、相关度分数、文献 ID / 标题 | — |

三个容易混淆的点：

1. **1500 / 6000 是检索上下文预算，不是模型上下文预算**。前者只约束邻接扩展和公式补全；后者是第 1 节由 `contextWindow` 算出的 `tokenBudget`，用于丢段落或截断全文。
2. **被预算丢掉的段落不会出现在 `documentText` 里，但仍会出现在 `retrievals` 返回值中**；UI 的“证据组数”按保留的 `Source` 段计数。
3. **多文献范围的装配方式不同**：`selected` 逐篇走同一装配链路，再把 `# Source [n]` 和引用 label 按篇整体偏移；`library` 调用 `buildRagContextText()` 时没有 `preparedSources` / `mineruBlocks`，因此不做标题扩章、邻接扩展和公式补全，只对检索到的 chunk 做 `Source` 渲染与文献身份映射。

### 6. 回答与渲染

| 步骤 | 实际行为 | 代码位置 |
| :--- | :--- | :--- |
| system prompt（Markdown 模式） | 统一注册表 `qa-prompt-v3`（`src/shared/promptVersions.cjs` → `electron/backend/prompts/qaPrompt.cjs` + `src/shared/qaPromptSystem.cjs`）：按 **L1 > L2 > L3** 不可覆盖分层装配——L1 核心科研证据与 `[S1]` 引用契约（启用多轮时追加自适应检索规则；启用科研模式时增加笔记与原文隔离、示意算例标注规则） > L2 当前科研模式 `promptDelta` 与检索偏好（默认普通问答 0 注入） > L3 用户追加偏好 `qaAdditionalInstructions`（上限 2000 字符）。 | `electron/backend/prompts/qaPrompt.cjs`；`src/shared/qaPromptSystem.cjs`；`src/shared/promptVersions.cjs` |
| system prompt（HTML 模式） | 同源 L1 > L2 > L3 证据契约下的 HTML 视觉片段模式：支持安全内联样式、SVG 图解、KaTeX MathML 公式渲染与 `postMessage` `[S1]` 点击定位；禁止 `<style>` / `<script>` / 外部资源。 | `src/shared/qaPromptSystem.cjs`；`src/features/reader/chat/HtmlAnswerFrame.tsx` |
| user 消息与摘录预算 | 仅单篇 `current` 输出 `Paper: <title>`；存在 `excerptText` 时经 `budgetQaExcerptText`（默认 `DEFAULT_QA_EXCERPT_MAX_TOKENS = 4000`，65% 头部 + 35% 尾部配截断提示）裁剪后注入 `Selected Excerpt`；存在 `@` 指令时注入 `Pinned Direct Context`；上下文合入末轮 `user` 消息并合并相邻同角色消息，消除连续 `role: 'user'`。 | `electron/backend/prompts/qaPrompt.cjs`；`electron/backend/prompts/tokenBudget.cjs` |
| 历史消息与传输 | 渲染进程发送最近 12 条；`openAiChat()`（位于 `openAiTransport.cjs`，由 `utils.cjs` 聚合导出）递归清洗孤立 UTF-16 代理项、空 `apiKey` 不发空 `Authorization`、透传 `maxOutputTokens`、兼容 `chat_completions` / `responses` 双协议与 `o1`/`o3`/`o4`/`gpt-5` 推理模型参数，并提供流式 90s / 非流式 120s 超时与退避重试。 | `src/features/reader/hooks/useQaStreaming.ts`；`electron/backend/openAiTransport.cjs`；`electron/backend/openAiRequestBuilder.cjs` |
| 流式协议 | 渲染进程生成 `requestId`，调用 `ask_document_openai_compatible_stream`；主进程复用 `readOpenAiStreamResponse`（`sseStreamParser.cjs`）解析 SSE（flush EOF 尾帧、透传上游 error、检查 `sender.isDestroyed()`），通过 `paperquay://qa-stream` 发送 `delta` / `thinking_delta` / `round_start` / `tool_step` / `citations_snapshot` / `draft_text_to_step` / `done` / `error`。 | `src/services/qa.ts`；`electron/backend/aiCommands.cjs`；`electron/backend/sseStreamParser.cjs` |
| 流式状态 | `delta`、`thinking_delta`（及耗时）与多轮瞬态元数据写入 `readerQaStreamStore`；历史 `ChatMessageRow` 经 `memo` 隔离，只有当前流式气泡重绘；`finish()` 删除条目。 | `src/features/reader/readerAssistantSidebarProps.ts`；`src/features/reader/chat/ChatMessageRow.tsx` |
| 提交、审计与持久化 | 提交前对 `outputMode === 'structured-card'`（如 `/card`）执行 `normalizeQaResearchCard` 将 8 节 JSON 转为 Markdown 二级标题，随后运行同步确定性审计 `auditQaAssistantResponse()` 计算 `locatorState` 与 `evidenceAudit`，再一次性写入 `qa_messages`（含 `qa_context_json`、`retrieval_trace_json`、`skill_meta_json`、`citations_json`、`attachments_meta_json`），不受后台 Tab `!isActive` 门控丢失；错误或手动停止时，有部分文本就提交并落盘，否则删除空占位并提示。 | `src/features/reader/hooks/useQaStreaming.ts`；`src/features/reader/readerQaEvidenceAudit.ts`；`electron/backend/qaSessionStore.cjs` |
| 引用渲染 | `readerQaCitations.ts` 解析 `[S1]`/`[S1, S2]`（兼容老 `[1]`）并严格跳过代码块与 `$...$`/`$$...$$`；渲染紧凑徽章支持悬停预览、当前文献定位、跨文献新标签跳转，及 `RagChunkContextPreview`（`fixed z-[70]`）。 | `src/features/reader/readerQaCitations.ts`；`src/features/reader/chat/ChatMessageRow.tsx`；`src/features/reader/chat/ChatMessagePrimitives.tsx`；`src/features/reader/RagChunkContextPreview.tsx` |
| 角标 / 提示 | `retrieved` 显示真实范围（当前文献 / 选定文献 / 整个文献库）+ 组数（含 query 改写提示）；`excluded` 显示“该文献已移出本地知识库”；其他状态显示“回退 · 来源”。启用科研模式时另在气泡顶部显示模式胶囊、定位强度胶囊与折叠式证据审计提醒。 | `src/features/reader/readerQaContext.ts`；`src/features/reader/chat/ChatMessageRow.tsx` |
| HTML 预览 | 只有消息 `renderMode = 'html'` 且包含可渲染 HTML 片段 / `html` 代码块时才走 iframe；iframe `sandbox="allow-same-origin"`，CSP `default-src 'none'`，内嵌 KaTeX MathML 与点击事件回传。 | `src/features/reader/chat/HtmlAnswerFrame.tsx` |
| 保存 / 追加笔记 | `readerQaNote.ts` 将 `[S1]`/`[1]` 转为可点击 `noteAnchorLink`，支持「存为新笔记」（科研模式按 `noteExportPageKind` 写入 `pageKind`）或「追加到当前笔记」（含全局跨文献会话与流式期最新 citations）。 | `src/features/reader/readerQaNote.ts`；`src/features/reader/hooks/useReaderNotes.ts` |

### 7. 分支与回退矩阵

| 场景 | `current` 范围 | `selected` / `library` 范围 |
| :--- | :--- | :--- |
| 前置检查失败（无文献 / 空问题 / 科研模式与范围不兼容 / 无模型 / 非视觉模型带图 / 会话回复中） | 提示并停止，不创建请求。 | 同左。 |
| `qaSourceMode = 'pdf-text'`，当前 PDF 缺失或无文本 | 报错，不调用模型。 | 当前文献按尽力加载；选中文献缺 PDF 记 `missing`，不阻塞其他文献。 |
| `qaSourceMode = 'mineru-markdown'`，Markdown 与结构块都为空 | 报错，不调用模型。 | 当前文献按尽力加载；选中文献用结构块重建 Markdown，仍为空则跳过。 |
| RAG 关闭 / `localRagEnabled = false` / `ragSourceMode = 'off'` | `disabled`，回退到当前文献全文。 | 生效范围自动回退 `current`；多文献专属模式（如 `/synthesize`）前置拒绝并提示切换范围。 |
| Embedding 配置不完整 | `missing-embedding-config`，回退到当前文献全文。 | 报错：多文献范围需要 Embedding 配置。 |
| 当前文献 `ragEnabled === false` | `excluded`，回退到当前文献全文。 | 不短路；由 `resolveScopedLocalRag()` 逐篇过滤。 |
| `selected` 没有勾选文献 | — | 报错：至少选择一篇文献。 |
| `resolveLocalRag` 返回 `no-sources` / `indexing` / `failed` / `empty` / 后端 `excluded` | 回退到当前文献全文。 | — |
| `resolveScopedLocalRag` 返回非 `retrieved` | — | 报错，并列出未就绪 / 被排除 / 无正文 / 缺 PDF 的文献；不调用模型。 |
| `resolveScopedLocalRag` 返回 `retrieved` | — | 用多篇证据回答；被跳过的文献写入 `qaContext.skippedPaperTitles`，`partialSources = true`。 |
| `library` 没有已就绪索引 | — | 返回 `indexing`，报错提示先完成索引。 |
| `tokenBudget ≤ 0` | 在检索前报错。 | 同左。 |
| 模型流式错误 / 手动停止 | 有部分文本则审计并提交；否则删除空占位。 | 同左。 |
| 请求期间文献 / 会话代际变化 | 丢弃本次回答；流式开始前的丢弃会给出提示，流式开始后的成功分支静默丢弃。 | 同左。 |

### 8. 实现现状与已知差异

> 2026-12-13（v0.6.4）：v0.5.0 起已修复 `channels: ['exact']` 死分支、选中摘录不进 prompt、`maxOutputTokens` 未透传及 `localStorage` 会话配额淘汰问题；v0.6.3–v0.6.4 已完成 `useReaderQa` / `assistantSidebarChat` / `utils.cjs` 模块拆分、真实系统提示与工具定义 Token 预算核算、9 工具自适应检索闭环与侧边栏科研技能层。下面保留仍然存在的现状边界。

1. **RAG 开关是“每个阅读标签页”的，不是“每个会话”的。** 状态在 `useReaderQaStore` 里，文献签名变化时会重置为 `true`（`useReaderQa.ts`）；`DocumentChatSession` 只持久化 `ragScopeMode` / `ragScopePaperIds`（关闭 RAG 后生效范围自动回退为 `current`）。
2. **`contextWindow` 为空时不做任何预算裁剪。** 类型注释和设置占位符提到 128k 回退，但 `computeQaTokenBudget()` 只在 `contextWindow > 0` 时装箱；空值会让 `tokenBudget` 保持 `undefined`，`trimDocumentTextToTokenBudget()` 原样返回。
3. **设置页的“QA reasoning effort”不生效。** 请求发送的是标签页选择器里的 `qaReasoningEffort`（默认 `auto`），只有 `temperature` 来自 `getModelRuntimeConfig(settings, 'qa')`。
4. **`library` 范围只报告“部分来源未就绪”，不逐篇列出跳过文献。** `resolveScopedLocalRag()` 的 `library` 分支返回空 `skippedDocuments`，UI 依据 `partialSources` 给出 warning；`selected` 范围才会把跳过标题写入 `skippedPaperTitles`。
5. **`selected` 首次提问需要逐篇读盘。** 结构块和 PDF 文本按 `workspaceId + updatedAt + PDF 路径` 缓存；第一次选择多篇文献时可能比后续提问慢，缓存会随文献更新产生新键。
6. **`resolveLibraryPaperRagContext()` 仍没有生产调用点；`qaRequest.documentText === '__never__'` 仍没有生产者。** 这两处是遗留接口 / 防御分支。
7. **单来源时不会做混合重排。** `mergeHybridSourceRetrievals()` 在只有一个来源时直接返回该来源过滤后的列表；`1/(60+rank+1) + 0.002 + 0.025` 的统一定序只在 MinerU + PDF 双来源时生效。
8. **自定义科研技能在预算估算与存笔记映射上的局部边界**：主进程 `qaPrompt.cjs` 与前端提交链路完整校验并注入 `qaCustomResearchSkills`，但 `computeQaTokenBudget()`（`qaHookHelpers.ts`）与 `buildQaNoteContent()`（`readerQaNote.ts`）查技能元数据时目前仅查内置列表 `getQaResearchSkill(id)`，因此自定义技能的提示词 token 预算按基础提示估算、助手回复存为笔记时默认落 `qa` 类型。

### 9. 关键常量

| 常量 | 值 | 位置 |
| :--- | :--- | :--- |
| chunk 目标长度 / 重叠 / token 上限 | 900 / 120 字符 / 420 tokens | `src/features/reader/readerRag.ts` |
| MinerU 抽取器版本 | `mineru-chunks-v6` | `src/shared/ragIndexVersions.cjs` |
| `localRagTopK` 默认 / UI 范围 | 6 / 1–12 | `src/features/reader/readerShared.ts` |
| 后端 topK 范围 / 候选数 | 1–100，默认 6 / `min(100, 2×topK)` | `electron/backend/rag/retrieval.cjs` |
| 向量 KNN 过采样上限 / 下限 | `min(256, max(candidateLimit*8, 48))`（`cosine`） | `electron/shared/ragSearch.cjs` |
| RRF k | 60 | `electron/shared/ragSearch.cjs` |
| 单目标 / 整问邻接预算 | 1500 / 6000 token | `src/features/reader/readerRag.ts` |
| `selected` 单篇证据预算 | `max(300, floor(tokenBudget / 文献数))` | `src/services/localRag.ts` |
| 选中摘录预算 | `DEFAULT_QA_EXCERPT_MAX_TOKENS = 4000`（65% 头 + 35% 尾） | `electron/backend/prompts/qaPrompt.cjs` |
| 标题扩章 / 邻接步数 | 3 块（2400 字符）/ 每方向 6 步 | `src/features/reader/readerRag.ts` |
| 公式 / 文献补全上限 | 6 / 3 个编号 | `src/features/reader/readerRag.ts` |
| FTS 词项 / 查询文本上限 | 32 个 / 2000 字符 | `src/shared/ragQueryUtils.cjs`；`retrieval.cjs` |
| 多轮循环轮数 / 工具次数 / 证据预算 / 总超时 | 2–6 轮（默认 4）/ ≤ 10 次（每轮 ≤ 4）/ 默认 16,000（或 `tokenBudget×0.6`）/ 默认 180s（60–300s） | `electron/backend/qaAgenticLoop.cjs`；`qaEvidenceRegistry.cjs`；`adaptiveQaPayload.ts` |
| 图表视觉附件上限 / 工具不支持缓存 TTL | 每问最多 2 张（`MAX_FIGURE_IMAGES_PER_TURN`）/ 30 分钟 | `electron/backend/qaRetrievalToolbox.cjs`；`qaAgenticLoop.cjs` |
| 科研技能单模式 `promptDelta` 上限 / 自定义技能上限 | 450 tokens / 最多 20 个 | `src/shared/qaResearchSkills.cjs` |
| `/synthesize` Map-Reduce 触发阈值 / 批预算 | 上下文 `> 24,000` 字符且 ≥ 2 篇 / 默认 `3,200` tokens | `src/features/reader/hooks/useQaStreaming.ts`；`src/shared/qaSynthesisMapReduce.cjs` |
| Embedding 批量 | 默认 24，范围 1–100 | `src/features/reader/readerShared.ts`；`embeddingConfig.cjs` |

### 10. 关键文件

| 文件 | 作用 |
| :--- | :--- |
| `src/features/reader/hooks/useReaderQa.ts` | 阅读器问答组合钩子，聚合会话、引用、流式三大子钩子与侧边栏 props 桥接。 |
| `src/features/reader/hooks/useQaStreaming.ts` / `useQaSessions.ts` / `useQaCitations.ts` / `qaHookHelpers.ts` | v0.6.3 拆分后的问答核心逻辑：提问前置校验、真实 Token 预算、RAG/多轮/Map-Reduce 调度、SQLite 会话同步、引用定位与审计提交。 |
| `src/features/reader/assistantSidebarChat.tsx` + `src/features/reader/chat/*.tsx` | v0.6.3 拆分后的聊天 UI：`QaComposerBar.tsx`、`QaResearchModeBar.tsx`、`ChatMessageRow.tsx`、`ChatMessagePrimitives.tsx`、`HtmlAnswerFrame.tsx`、`RetrievalTraceBlock.tsx`、`ChatHistoryPopover.tsx`、`SelectedPapersScopePopover.tsx`、`chatHelpers.ts`。 |
| `electron/backend/qaSessionStore.cjs` | `qa_sessions` / `qa_messages`（含 `skill_meta_json` / `retrieval_trace_json`） / `qa_search_fts` 主库存储、单篇级联删除与路径重映射。 |
| `src/features/reader/adaptiveQaPayload.ts` | 构造多轮检索载荷：规范化 `selected` 范围 `allowedPaperIds`、过滤 `scopePapers`、透传 `supportsVision` 与动态证据预算。 |
| `electron/backend/qaAgenticLoop.cjs` / `qaRetrievalToolbox.cjs` / `qaEvidenceRegistry.cjs` | 多轮检索主循环、9 个只读检索工具执行、视觉图片入队、`[S*]` / `[N*]` / `[ANN*]` 证据注册与预算管理。 |
| `src/shared/qaToolDefinitions.cjs` | 9 个自适应检索工具的前后端共享 JSON Schema 定义与按范围裁剪函数。 |
| `src/shared/qaResearchSkills.cjs` / `src/shared/qaPromptSystem.cjs` / `src/shared/qaSynthesisMapReduce.cjs` / `src/shared/locatorState.cjs` / `src/shared/qaTokenEstimate.cjs` | 6 个内置与自定义科研技能声明及安全校验、L1 > L2 > L3 系统提示词拼装、多篇保溯源 Map-Reduce、程序化 `locatorState` 与保守 Token 估算。 |
| `src/features/reader/readerQaEvidenceAudit.ts` / `readerQaResearchUi.ts` | `<5ms` 确定性证据审计器、`paper-card-v1` 卡片规范化与云端端点识别。 |
| `src/features/reader/readerPreferencesContent.tsx` | 设置页自定义声明式科研技能的表单编辑、实时校验与 JSON/YAML 导入导出入口。 |
| `src/features/reader/readerQaScope.ts` / `readerQaCommands.ts` / `readerQaContext.ts` / `readerQaCitations.ts` / `readerQaNote.ts` | 多文献范围加载缓存、`/` 命令与 `@` 指令解析、上下文角标、`[S1]` 解析与按模式 `pageKind` 存笔记。 |
| `src/services/localRag.ts` / `src/services/qaQueryRewrite.ts` / `src/features/reader/readerRag.ts` | 本地索引准备、暂存重建、单轮多轮次改写、`mineru-chunks-v6` 切块与 `[S1]` 上下文装配。 |
| `electron/backend/rag/retrieval.cjs` / `electron/shared/ragSearch.cjs` / `src/shared/ragQueryUtils.cjs` | 向量 KNN + FTS5 + `exact` + RRF + 邻接扩展检索内核。 |
| `electron/backend/prompts/` + `src/shared/promptVersions.cjs` | 7 类统一版本化内置 Prompt 注册表（含 `qa-prompt-v3`、`summary-prompt-v6` 等）与 `tokenBudget.cjs`。 |
| `electron/backend/aiCommands.cjs` + `openAiTransport.cjs` / `openAiRequestBuilder.cjs` / `sseStreamParser.cjs` / `zipExtractor.cjs` | v0.6.3 拆分后的主进程 AI 命令、OpenAI 双协议传输与 SSE 流解析（由 `utils.cjs` 统一重导出）。 |

### 11. 自适应多轮检索（Batch 3–4 与 v0.6.3–v0.6.4 加固）

`ReaderSettings.qaRetrievalMode` 保存全局默认值（默认 `single`），`useReaderQaStore` 为每个阅读标签页保存可清除的覆盖值。侧边栏 RAG 控件提供“单轮 / 多轮”切换；设置页可配置默认模式及 2–6 轮上限（默认 4）。

多轮模式仅在 RAG 已开启、Embedding 配置完整、模型未设 `supportsTools: 'off'` 且本轮种子检索成功（`retrievalState === 'retrieved'`）时进入后端 Agent 循环。前端跳过独立 Query 改写，以 `tokenBudget × 0.4` 完成 Round-0 种子检索（种子 topK：`current = min(4, localRagTopK)`、`selected = 2/篇`、`library = 6`），再由 `buildAdaptiveRetrievalOptions()`（`adaptiveQaPayload.ts`）规范化 `selected` 范围的 `allowedPaperIds`、过滤 `scopePapers`、透传模型 `supportsVision` 并设定证据预算 `min(16_000, floor(tokenBudget × 0.6))`（未填 `contextWindow` 时默认 `16,000` tokens）。

**9 个只读检索工具**（定义于 `src/shared/qaToolDefinitions.cjs`，执行于 `electron/backend/qaRetrievalToolbox.cjs`）：

| 工具 | 可用范围 | 能力与安全边界 |
| :--- | :--- | :--- |
| `search_evidence` | 全范围 | 混合（向量 + FTS + exact）或 `keyword` 检索（`limit` 1–10，默认 5，单次 2,400 tokens），支持 `paperRefs` 限定范围子集，返回 `[Sn]` |
| `get_paper_outline` | 全范围 | 读取章节目录与页码（`maxDepth` 1–4，默认 3，最多 80 节 / 2,500 tokens） |
| `read_paper_pages` | 全范围 | 顺序读取 1–3 页正文（`auto` 优先 MinerU、缺页回退 PDF，单次 2,700 tokens） |
| `expand_chunk_context` | 全范围 | 按已有 `S<n>` 读取前后各 0–4 个相邻切片（默认 2，单次 1,700 tokens） |
| `lookup_references` | 全范围 | 查阅文献参考条目及在库/当前范围状态（`limit` 1–15，默认 8） |
| `list_scope_papers` | `selected` / `library` | 列出当前允许范围内的文献短编号 `P1..Pn`、年份与索引就绪态（`current` 范围隐藏并拒绝） |
| `read_paper_figure` | 全范围（`includeFigure !== false`） | 读取 MinerU 图表/表格图注、结构化表格与元信息（2,000 tokens）；仅当 `includeImage: true` 且 `supportsVision === true` 时将图片推入 `pendingImages` 队列（单问最多 `MAX_FIGURE_IMAGES_PER_TURN = 2` 张），由循环在工具响应后追加一条带图片附件的 `user` 消息进入视觉推理；非视觉模型或超限降级仅返文本 |
| `search_notes_and_annotations` | 全范围（`includeNotes !== false`） | 只读检索允许范围内的用户笔记与 PDF 批注/高亮（单次 2,200 tokens），通过 `registerNoteEvidence` 分配独立标识 **`[N*]` / `[ANN*]`** 并附带 `sourceNotice`，严禁混同论文原文证据 `[S*]` |
| `get_paper_graph_neighbors` | 仅 `library`（`includeGraph !== false`） | 纯只读查询本地引用、ABTT mutual-kNN 语义近邻、自定义关系、合著者及可选关联笔记（默认 `includeNotes: false`，响应裁剪至 2,500 tokens） |

```mermaid
sequenceDiagram
  participant UI as Sidebar / useQaStreaming
  participant QA as ask_document_openai_compatible_stream
  participant Loop as qaAgenticLoop
  participant Tools as qaRetrievalToolbox + EvidenceRegistry
  UI->>UI: Round-0 种子 RAG（tokenBudget×0.4）+ adaptiveQaPayload 规范化 selected/supportsVision
  UI->>QA: 原问题 + seed citations + adaptiveRetrieval
  QA->>Loop: 创建本轮 registry 与 9 工具只读工具箱
  loop 最多 2–6 轮（默认 4）/ 10 次调用 / 每轮 ≤ 4 次 / 总超时 180s
    Loop-->>UI: round_start(round, maxRounds)
    Loop->>Loop: 流式增量先缓 160ms 或 80 字符；见 tool_call 立即扣留防闪烁
    Loop-->>UI: tool_step(step: running / done / duplicate / error)
    Loop->>Tools: 执行允许的只读工具（3 次排除集重检）
    Tools-->>Loop: 证据、[S*]/[N*]/[ANN*]、可选视觉 pendingImages
    Loop-->>UI: citations_snapshot(citations, noteCitations)
    Loop-->>UI: draft_text_to_step(round, text)（若工具前已吐出草稿）
  end
  Loop-->>UI: round_start(phase: synthesizing) → plainText 收尾轮（不附 tools）
  Loop-->>UI: delta（最终回答）
  Loop-->>UI: done(finalCitations, noteCitations, retrievalTrace, usage, fallbackReason)
  UI->>UI: 证据审计 + 落盘 SQLite（retrieval_trace_json / skill_meta_json）
```

v0.6.3–v0.6.4 关键运行机制：

- **流式防闪烁缓冲与草稿折叠**：非收尾轮对文本增量最多缓冲 `160ms` 或 `80` 字符；一旦收到 `onToolCallDelta` 立即取消刷出并保留文本，若之前已刷出则发 `draft_text_to_step` 清空答案气泡并把前 400 字记入 `roundNotes`。
- **确定性收尾轮**：触达证据预算（`evidence-budget`）、总工具上限（`max-tool-calls`，最多 10 次）、连续两轮无新增证据/进展（`no-new-evidence`）或倒数第二轮（`max-rounds`）时，注入停调工具指令、发出 `round_start(phase: 'synthesizing')`，下一轮以 `plainText: true`（请求不附 `tools`）直接汇总作答。
- **能力降级与故障隔离**：第 1 轮收到工具不支持错误（HTTP 400/404/422/501 且匹配 `shouldDowngradeToolCalling`）时，对该 `(baseUrl, model, apiMode)` 端点写入 30 分钟缓存（`TOOL_CAPABILITY_CACHE_TTL_MS`）并自动退回普通单轮回答（轨迹标记 `stopReason: 'fallback-single'`、`fallbackReason: 'tools-unsupported'`）。总循环超时默认 180s（60–300s，`QA_TOTAL_TIMEOUT`）。
- **引用折叠与轨迹展示**：侧栏 `RetrievalTraceBlock` 实时展示轮次与当前工具，完成后可展开每步命中数、耗时、参数摘要、新增 `[S*]`/`[N*]`/`[ANN*]` 引用与草稿备注；引用总数超过 12 时优先展示正文实际引用的胶囊，其余折叠为 `+N 条已检索`。

### 12. 侧边栏科研技能层（Research Skills）

科研技能层在不增加普通问答默认负担的前提下，把高频学术阅读与审校任务封装为可声明、可审计的只读工作模式。

#### 12.1 六个内置模式与零开销原则

定义于 `src/shared/qaResearchSkills.cjs`（`QA_RESEARCH_SKILLS`），每个模式的 `promptDelta` 严格 `≤ 450 tokens`；未激活科研模式时，默认普通问答不拼接 L2 区块（**0 额外 Token**）。

| `id` | 命令 | 名称 | 允许范围 | 推荐检索 | 最低定位要求 | 存笔记 `pageKind` | 特殊行为 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `xray` | `/xray` | 白板深度精读 / Deep X-Ray | `current` | `adaptive` | `page-grounded` | `paper-card` | 偏好先看大纲、图表与批注；要求明确标注虚构数值算例 |
| `paper-card` | `/card` | 结构化论文卡 / Paper Card | `current` | `adaptive` | `page-grounded` | `paper-card` | `outputMode: 'structured-card'`、`cardSchemaId: 'paper-card-v1'`；输出 8 节固定结构 JSON，前端 `normalizeQaResearchCard` 自动转为 8 个 `##` 二级标题 |
| `forensic-audit` | `/audit` | 法医级批判体检 / Forensic Audit | `current` | `adaptive` | `page-grounded` | `qa` | 按「阻断级 / 重要 / 次要」分组；云端端点触发 `cloudPrivacyNotice` |
| `mece-synthesis` | `/synthesize` | 多篇 MECE 综述 / MECE Synthesis | `selected`, `library` | `adaptive` | `page-grounded` | `synthesis` | 先建「文献 × 维度」矩阵再做不重叠综合；多篇超 24k 字符触发保溯源 Map-Reduce |
| `idea-stress` | `/idea` | 选题与假设压测 / Idea Stress Test | `current`, `selected`, `library` | `adaptive` | `structure-grounded` | `concept` | 对比本地最相近 3–5 篇文献，明确声明仅查本地库而非全球首创 |
| `evidence-polish` | `/polish` | 证据写作与润色 / Evidence Polish | `current`, `selected`, `library` | `single` | `structure-grounded` | `qa` | 区分纯语言润色与可能改变学术含义的改写表；云端端点触发 `cloudPrivacyNotice` |

#### 12.2 L1 > L2 > L3 不可覆盖提示词链与真实预算核算

- **分层装配**（`src/shared/qaPromptSystem.cjs` → `appendQaPolicyLayers`）：
  - **L1（最高优先级）**：核心科研证据边界与 `[S1]` 引用规范；激活科研模式时追加两条硬红线——不得把用户笔记/批注当作论文原文发现，示意性数值计算必须显式标注为算例而非实测结果。
  - **L2（从属 L1）**：当前技能的 `promptDelta` 与 `retrievalHints`（`preferOutlineFirst` / `preferFiguresAndTables` / `preferAnnotations`）。
  - **L3（从属 L1 与 L2）**：用户设置中的 `qaAdditionalInstructions`（截断至 2000 字符），任何证据规则冲突一律服从 L1/L2。
- **真实预算核算**（`qaHookHelpers.ts` → `computeQaTokenBudget`）：在发往检索前按实际拼接的 system prompt（含 L2/L3 与多轮规则）、最近 12 条消息、选中摘录、`@` 指令注入文本与多轮工具 schema 体积核算可用 `tokenBudget`，避免科研模式叠加工具定义挤爆上下文窗口。

#### 12.3 程序化 `locatorState` 与 `<5ms` 确定性证据审计

提交回答前同步执行 `auditQaAssistantResponse()`（`src/features/reader/readerQaEvidenceAudit.ts`，纯内存正则与集合扫描，无 LLM 调用、耗时 `<5ms`）：

- **程序化 `locatorState`**（复用 `src/shared/locatorState.cjs`）：逐条评估引用定位强度，但**按最弱一类归集**（防止单条未定位来源借用其他引用的页级状态）；一旦无引用、处于全文回退（`fallbackOnly`）、仅摘要（`summaryOnly`）、选中摘录缺页码（`selectionWithoutPage`）或非 `local-rag` 来源，整体降为 `source-limited`。消息顶部胶囊展示「定位已验证（可跳原文）」/「结构定位（可跳原文）」/「证据受限」，并固定附注「已登记的 `[Sn]` 可跳原文；语义支持需人工核对」。
- **四项确定性审计信号**（写入 `evidenceAudit`）：
  1. `danglingCitations`：跳过代码块后，正文出现但未在 `citations` 注册的悬空 `[S*]`。
  2. `noteAsPaperWarnings`：`[N*]` / `[ANN*]` 周边 ±160 字符（同句/同行内）出现「论文实验 / 原文表明 / authors measured」等将其误作论文发现的表述。
  3. `unanchoredQuantCount`：在严格模式（`paper-card` / `forensic-audit` / `mece-synthesis`）下，含数值/强断言词汇却没有任何已注册 `[S*]` 锚点的非标题段落数。
  4. `singleRoundFallback`：模式推荐 `adaptive` 但实际以 `single` 执行（或降级回退单轮）的覆盖受限提醒。

#### 12.4 窄栏 / 宽栏 UI 引导、一键直跑与持久化 / MCP 互通

- **输入分层与空输入直跑**（`qaResearchSkills.cjs`、`QaComposerBar.tsx`、`useQaStreaming.ts`）：
  - 所有内置及自定义技能通过可选声明字段 `inputPolicy`（`'optional' | 'required'`，默认 `'optional'`）、`summary` / `summaryEn`、`inputPlaceholder` / `inputPlaceholderEn`、`defaultPrompt` / `defaultPromptEn` 与 `starterPrompts`（最多 4 条）提供引导，不占用 `promptDelta` 预算，也不影响普通问答提示词。
  - `/xray`、`/card`、`/audit`、`/synthesize` 属于 `optional` 模式：激活且范围/选定文献就绪时放行空输入直接发送，后端以各模式面向论文结构的 `defaultPrompt` 作为用户消息与 Round-0 检索锚点（避免无语义模板句拖累初检质量）；`/idea`、`/polish` 属于 `required` 模式，保持非空门控并在空发时给出清晰提示。
- **全宽度发现入口与引导条**（`assistantSidebarChat.tsx`、`QaComposerBar.tsx`、`QaResearchModeBar.tsx`）：
  - 空会话欢迎页主区直接提供科研模式卡片入口（带用途说明与输入类型徽标），旧快捷模板保留在次级轻量胶囊行。
  - 输入 `/` 弹出两区补全菜单：**科研模式**（展示命令、名称、输入类型徽标与一句话说明，支持按 `summary` 关键词过滤、上下键与 Enter/Tab 激活）与**快捷模板**。
  - 窄栏/超窄栏（`≤ 540px`）复用 `+` 更多操作溢出菜单内的 `<details>`「科研模式」入口；宽栏/独立浮窗（`> 540px`）在工具条提供独立的「科研模式」弹出按钮，同时保持 `360 / 408 / 540px` 主操作行控件密度不变。
  - 激活模式后输入框上方渲染 `QaResearchModeBar` 状态条：展示模式胶囊、输入提示与一句话说明、范围不兼容一键切换、`selected` 0 篇提示、推荐多轮但当前单轮时的「当前为单轮 · 切至多轮」一键按钮、退出按钮、输入框为空时显示的 2 个可点选示例/骨架芯片（点选填入输入框并自动选中首个 `【...】` 占位文本），以及 `/audit` 与 `/polish` 在云端端点（`isCloudQaEndpoint` 排除 `localhost` / `127.x` / `::1`）下的一次性可关闭保密提醒。
- **SQLite / MCP 双向持久化与笔记映射**：
  - `qa_messages.skill_meta_json` 存储 `{ researchSkill, locatorState, evidenceAudit }`（`electron/backend/qaSessionStore.cjs`），重启或跨标签页打开完整保留审计胶囊与模式标签。
  - 外部 Agent 调用 MCP `get_qa_session`（`electron/mcp/domains/qaSessions.cjs`）时同步解析返回 `researchSkill`、`locatorState` 与 `evidenceAudit`，可直接承接侧边栏科研产出。
  - 点击「存为笔记」经 `buildQaNoteContent()`（`src/features/reader/readerQaNote.ts`）把 `[Sn]` 转为可点击 `noteAnchorLink` 并按模式映射 `pageKind`（`paper-card` / `synthesis` / `concept` / `qa`）。

#### 12.5 多篇 `/synthesize` 保溯源 Map-Reduce

当 `turnSkill.id === 'mece-synthesis'`、处于多文献范围（`selected` / `library`）、检索上下文 `> 24,000` 字符且来源覆盖 `≥ 2` 篇不同 `paperId` 时，`ask_document_openai_compatible_stream` 优先进入 `runSynthesisMapReduce()`（`electron/backend/aiCommands.cjs` + `src/shared/qaSynthesisMapReduce.cjs`）：

1. **按论文分批 Map**：`groupSynthesisSourcesByPaper` 按 `paperId` 分组并在批预算（默认 `3,200` tokens）内打包；每批前检查 `AbortSignal` 支持随时中断；以 `responseFormat: { type: 'json_object' }` 抽取 `{ papers: [{ paperId, paperTitle, claims: [{ dimension, statement, sourceIds, condition, limit }] }] }`。
2. **跨篇非法 `[Sn]` 过滤**：`parseAndValidateSynthesisMapOutput` 按 `allowedByPaper` 校验每条主张的 `sourceIds`，直接剔除跨论文借用或捏造的编号，并丢弃剩余合法编号为空的主张。
3. **Reduce 综合与遗漏回填**：`buildSynthesisReducePrompt` 仅基于已校验 Map 记录生成综合正文；`verifyAndBackfillSynthesisReduce` 扫描 Reduce 正文中的 `[Sn]`——若有已校验来源未被引用，自动追加 `### Provenance coverage appendix` 逐条回填；若出现未在 Map 注册的编号，追加 `### Provenance audit warning` 警示。最终产出 `provenanceSummary` 写入 `retrievalTrace`（`stopReason: 'synthesis-map-reduce'`）与 `evidenceAudit`（前端胶囊展示多篇溯源保真率）。

#### 12.6 自定义声明式科研技能

用户可在阅读器设置（`src/features/reader/readerPreferencesContent.tsx`）管理 `settings.qaCustomResearchSkills`（纯声明式对象数组，最多 `MAX_CUSTOM_SKILLS = 20` 个），支持表单编辑与 JSON / YAML 双向导入导出（`parseCustomResearchSkillsImport` / `serializeCustomResearchSkillsExport`）。所有配置在前端编辑保存和主进程 `qaPrompt.cjs` 消费前均经 `validateCustomResearchSkill` / `validateCustomResearchSkillsList`（`src/shared/qaResearchSkills.cjs`）双重拦截：

- **字段与体积防线**：`id` 须匹配 `/^[a-z][a-z0-9-]{1,31}$/`，`command` 须匹配 `/^\/[a-z][a-z0-9-]{1,23}$/`，`label` 1–24 字符，`summary` / `summaryEn` ≤ 160 字符，`promptDelta` 非空且 `≤ 450 tokens`，`allowedScopes` 至少含一个合法范围；`noteExportPageKind` 限于 `paper-card` / `synthesis` / `concept` / `qa`；可选交互引导字段 `inputPolicy` 限于 `optional` / `required`、`inputPlaceholder` ≤ 240 字符、`defaultPrompt` ≤ 300 字符、`starterPrompts` 最多 4 条。
- **命令与 ID 冲突防线**：禁止覆盖 6 个内置科研命令（`BUILTIN_RESEARCH_COMMANDS`），禁止与现有自定义技能 ID/命令或 `qaQuickTemplates` 快捷模板命令冲突。
- **脚本与路径安全防线**：拒绝越权键名（`FORBIDDEN_CUSTOM_KEYS`：`system`、`systemPrompt`、`l1`、`l1Rules`、`evidencePolicy`、`citationPolicy`、`override`/`overrides`、`priority`、`role`、`tools`、`allowUncited`、`disableEvidence`/`disableCitations`、`bypassEvidence`/`bypassL1`、`rawJavascript`、`script`、`exec`、`executable` 等），拒绝含 `<script`、`javascript:`、`eval(`、`new Function`、`require(`、`import(`、`child_process`、`file://` 的文本，并拒绝 Windows 盘符绝对路径、Unix 系统绝对路径（`/etc`、`/Users`、`/home`、`/var`、`/tmp`、`//`）与 `..` 路径穿越。

### 13. 侧栏拖动与流式渲染性能（v0.6.22）

- **拖动预览与提交分层**：阅读分栏、问答侧栏、文库栏宽与浮动问答共用 `src/ui/paneResizeSession.ts`。拖动中仅按帧写 CSS 变量、裁剪或 `translate3d`，不更新聊天/文库 React 状态；问答侧栏释放时一次写入 `useReaderLayoutStore` 并持久化，`Esc` 取消。`QaComposerBar` 的宽度观察、消息列表贴底跟随、`HtmlAnswerFrame` 高度测量和文库后台刷新均通过 `active` 状态与 `RESIZE_END_EVENT` 延迟到释放后收口。
- **流式 Markdown 分段**：`src/features/reader/chat/streamingMarkdownSplit.ts` 将已完成块与增长尾段分开，稳定块由 `MarkdownContent` 缓存解析结果，尾段关闭归一化缓存，避免流式前缀污染全局 LRU；引用块、列表和缩进内的链接引用定义保持在完整文档上下文。`ChatMessageRow` 使用 `useSyncExternalStore` 读取流式文本，历史行 memo 隔离。
- **流式 HTML**：`HtmlAnswerPreview` 在 `streaming === true` 时只渲染有界源码预览，不创建 iframe；完成后一次性挂载沙盒 iframe。`HtmlAnswerFrame` 只观察外层容器与 iframe `body` 高度，并使用 `IntersectionObserver` 跳过不可见帧；拖动期间待处理测量延后，释放后一次收口。`content-visibility: auto` 仅用于已完成且未悬停/聚焦/展开的聊天行。
- **性能验证**：`tests/readerPaneResizePerf.test.mjs` 使用隔离 Electron、30 页 PDF、480 个结构块、48 条消息与 20 个 HTML iframe。三轮中位数：阅读分栏拖动帧间隔 P95 `18.8ms`（轮内 `12.6–18.8ms`）、主线程任务 `228.2–332.3ms`（中位数 `301.2ms`）、布局 `20.1ms / 92` 次（轮内 `15.3–21.8ms / 55–92` 次）；问答侧栏拖动 P95 `25ms`、任务 `218.7–249.4ms`（中位数 `234.6ms`）、布局 `1.7ms / 6` 次（轮内 `1.5–2.0ms`）。拖动期 React commit、PDF canvas draw、iframe load、块高度测量与栏宽存储写入均为 0，无 `> 50ms` 长帧。该数据为 `--disable-gpu` 隔离环境并禁用后台/遮挡节流，真实 GPU 桌面体感仍待安装后人工复核。
