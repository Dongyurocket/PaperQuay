# 侧边栏问答：检索与回答流程

> 核对基线：`0.6.1`，2026-12-10。对象是阅读器右侧 `AssistantSidebar` 的“问答 / Chat”面板（含脱离浮动窗口），以及底层 SQLite 会话存储 `qa_sessions` / `qa_messages` / `qa_search_fts`。
>
> 主要入口：`src/features/reader/AssistantSidebar.tsx` → `assistantSidebarChat.tsx` → `src/features/reader/hooks/useReaderQa.ts`（会话持久化经 `src/services/qaSessions.ts` → `electron/backend/qaSessionStore.cjs`）。检索与上下文装配在 `src/services/localRag.ts`、`src/features/reader/readerRag.ts`、`src/services/qaQueryRewrite.ts`、`electron/backend/rag/retrieval.cjs`；回答在主进程 `electron/backend/aiCommands.cjs` 与统一 Prompt 注册表 `electron/backend/prompts/`。

## 图 1：一次提问的完整流程

```mermaid
flowchart TD
  ASK["用户在右侧边栏 / 浮窗输入问题<br/>支持 / 模板、@page/@refs/@notes/@annotations、贴图与图表块"] --> CHECK{"前置检查<br/>当前文献、问题非空、<br/>问答模型已配置、会话未在回复"}
  CHECK -->|不通过| STOP["提示并停止"]
  CHECK -->|通过| MSG["写入 user 消息 + 空 assistant 占位<br/>会话标题取首条用户消息前 36 字"]
  MSG --> BUDGET{"模型预设填写了 contextWindow？"}
  BUDGET -->|是| TB["tokenBudget = contextWindow - maxOutputTokens<br/>- 估算最近 12 条消息 - 估算问题 - 800<br/>≤ 0 则直接报错"]
  BUDGET -->|否| TB0["tokenBudget 未定义<br/>后续不按上下文预算裁剪"]
  TB --> LOAD
  TB0 --> LOAD
  LOAD["按设置加载源文本<br/>PDF 文本 和 / 或 MinerU 有效编辑块"] --> LOADERR{"加载失败？"}
  LOADERR -->|是| STOPERR["报错：先加载 PDF 或 MinerU"]
  LOADERR -->|否| RAGGATE{"RAG 门控<br/>qaRagEnabled 且 localRagEnabled<br/>且 ragSourceMode ≠ off"}
  RAGGATE -->|否| SCOPEGATE{"qaScopeMode"}
  RAGGATE -->|是| EMBCFG{"Embedding baseUrl / model<br/>是否完整？"}
  EMBCFG -->|否| SCOPEGATE
  SCOPEGATE -->|current| FALLBACK{"按 qaSourceMode 回退"}
  SCOPEGATE -->|selected / library| NEEDRAG["报错：范围问答需要<br/>开启 RAG 与 Embedding 配置"]
  EMBCFG -->|是| SCOPE{"qaScopeMode"}
  SCOPE -->|current| EXCL{"当前文献 ragEnabled === false？"}
  EXCL -->|是| FALLBACK
  EXCL -->|否| REWRITE{"多轮短问/指代 & 开启改写？"}
  REWRITE -->|是| REW["rewriteQaQueryIfNeeded()<br/>temperature=0 / 4s 超时 / 失败回退"]
  REWRITE -->|否| RESOLVE["resolveLocalRag()<br/>当前文献完整路径"]
  REW --> RESOLVE
  SCOPE -->|selected| LOADDOC["逐篇加载选中文献<br/>结构块 / PDF 文本<br/>按 workspaceId + updatedAt 缓存"]
  SCOPE -->|library| LIBIDX["构建全库文献身份<br/>只读已就绪索引，不建索引"]
  LOADDOC --> SCOPED["resolveScopedLocalRag()<br/>selected：单次嵌入复用 + 逐篇检索 + offset 编号"]
  LIBIDX --> SCOPED2["resolveScopedLocalRag()<br/>library：全局 topK + 文献映射 + 单篇配额"]
  SCOPED --> SCOPEDOK{"retrieved？"}
  SCOPED2 --> SCOPEDOK
  SCOPEDOK -->|是| MERGEOUT["合并多篇 Source [S1] / 引用<br/>记录跳过文献"]
  SCOPEDOK -->|否| SCOPEERR["报错：列出未就绪 / 被排除 /<br/>无正文 / 缺 PDF 的文献"]
  MERGEOUT --> PROMPT["主进程组装 prompt（prompts/qaPrompt.cjs）<br/>system：Markdown 或 HTML 视觉规则<br/>user：Paper + Selected Excerpt + Context + 最近 12 条（合并同角色）"]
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
  EMBED --> RET["逐来源检索<br/>topK = localRagTopK，默认 6"]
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
  HASCTX -->|是| PROMPT
  HASCTX -->|否| EMPTY["empty"]
  NOSRC --> FALLBACK
  IDXFAIL --> FALLBACK
  EMPTY --> FALLBACK
  FALLBACK -->|pdf-text| PDF["PDF 全文按 tokenBudget 截断"]
  FALLBACK -->|mineru-markdown| MD["MinerU Markdown 按 tokenBudget 截断"]
  PDF --> PROMPT
  MD --> PROMPT
  PROMPT --> STREAM["流式请求 OpenAI 兼容接口（readOpenAiStreamResponse）<br/>透传 maxOutputTokens / UTF-16 清洗 / 超时与退避重试"]
  STREAM --> DELTA["IPC 事件 paperquay://qa-stream<br/>delta / thinking_delta / done / error"]
  DELTA --> FINISH{"结束状态"}
  FINISH -->|成功| COMMIT["一次性提交回答并落盘 SQLite<br/>保留 qaContext、citations 与 thinking"]
  FINISH -->|手动停止| PARTIAL["有部分文本则保留并落盘<br/>否则删除占位"]
  FINISH -->|错误| ERROR["有部分文本则提交并落盘<br/>否则删占位并提示"]
  COMMIT --> UI["渲染回答<br/>[S1] 徽章悬停/点击/跨文献跳转 · 思考折叠<br/>HTML KaTeX 沙盒 · 重试/编辑 · 存为/追加笔记"]
  PARTIAL --> UI
  ERROR --> UI
```

> 图里把 `qaScopeMode` 画成了三条路径：`current` 走当前文献的完整检索与全文回退；`selected` 逐篇加载选中文献的块 / PDF 文本后调用 `resolveScopedLocalRag()`，允许懒建索引；`library` 只读已就绪索引，不触发整库建索引。多文献范围没有“当前文献全文”可退，失败时直接列出未就绪 / 被排除 / 无正文的文献，避免拿当前文献冒充范围答案。

## 流程分解

### 1. 提问与前置检查

| 步骤 | 实际行为 | 代码位置 |
| :--- | :--- | :--- |
| 入口 | `AssistantSidebar` 的 Chat 面板；`activePanel === 'chat'` 时才挂载 `ChatWorkspacePanel`。脱离浮动窗口复用同一面板且不卸载右侧其余面板（`readerDetachedSidebar.ts`）。PDF.js 全局键盘/剪贴板/拖放监听由 `pdfJsAnnotationGuard.ts` 限定在活动 PDF 容器内，输入法组合态由 `useImeSafeTextareaValue.ts` 保护。 | `src/features/reader/AssistantSidebar.tsx`；`src/features/reader/readerFloatingAssistantPanel.tsx`；`src/features/pdf/pdfJsAnnotationGuard.ts` |
| 前置检查 | 必须有当前文献、非空问题（或展开后的 `/` 模板 / `@` 指令）、已选问答模型预设、模型已配置；同一会话正在回复时拒绝再次发送。草稿仅在发送被接受后清空。 | `src/features/reader/hooks/useReaderQa.ts` |
| 消息落盘 | 先写 user 消息和空的 assistant 占位；会话标题取首条用户消息前 36 字；问答会话持久化至 SQLite `qa_sessions` / `qa_messages`（支持单篇与跨文献全局会话，启动/打开时从 `localStorage` 无损迁移）。 | `src/features/reader/hooks/useReaderQa.ts`；`electron/backend/qaSessionStore.cjs` |
| 上下文预算 | 仅当预设 `contextWindow > 0` 时计算：`contextWindow - maxOutputTokens - 估算最近 12 条消息 - (估算问题 + 估算 @ 指令注入上下文 + 800)`；`≤ 0` 直接报错。未填 `contextWindow` 时 `tokenBudget` 为 `undefined`，后续不裁剪。 | `src/features/reader/hooks/useReaderQa.ts:1570-1586`；`src/features/reader/readerRag.ts:70-80` |
| 中止 | 每个会话一个 `AbortController`；切换文献、关闭标签页、点“停止”都会触发。`signal` 会传进 `resolveLocalRag()` / `resolveScopedLocalRag()`，因此当前文献与 `selected` 的索引、embedding、逐篇检索可以中止；`library` 分支的查询向量化和检索调用本身不接收 signal，只能中止外层等待。 | `src/features/reader/hooks/useReaderQa.ts:499-555, 1519-1524`；`src/services/localRag.ts:440, 950`；`src/features/reader/readerQaAbort.ts` |

### 2. 源文本与 RAG 门控

| 条件 | `current` 范围 | `selected` / `library` 范围 |
| :--- | :--- | :--- |
| `ragSourceMode` 为 `pdf-text` / `hybrid`，或 `qaSourceMode = 'pdf-text'` | 加载当前 PDF；`qaSourceMode = 'pdf-text'` 时没有 PDF 或没有可用文本直接报错。 | 当前文献的 PDF 文本按尽力加载，失败不阻塞；选中文献的 PDF 文本在 `selected` 分支逐篇加载。 |
| `ragSourceMode` 为 `mineru-markdown` / `hybrid`，或 `qaSourceMode = 'mineru-markdown'` | 加载当前 MinerU Markdown；`qaSourceMode = 'mineru-markdown'` 且 Markdown 与结构块都为空时直接报错。 | 当前文献按尽力加载；Markdown 缓存缺失时用 `buildMineruMarkdownDocument(flatBlocks)` 重建；选中文献用其结构块重建。 |
| RAG 开关关闭、`settings.localRagEnabled = false`、`ragSourceMode = 'off'` | `disabled`，回退到当前文献全文。 | 报错：多文献范围需要本地 RAG；不拿当前文献冒充范围答案。 |
| 当前文献 `ragEnabled === false` | `excluded`，回退到当前文献全文。 | 当前文献的排除状态不短路；由 `resolveScopedLocalRag()` 逐篇过滤。 |
| Embedding 的 baseUrl / model / apiKey 不完整 | `missing-embedding-config`，回退到当前文献全文。 | 报错：多文献范围需要 Embedding 配置。 |
| `selected` 且没有勾选任何文献 | — | 报错：至少选择一篇文献。 |
| 以上都通过 | 调用 `resolveLocalRag()`。 | 调用 `resolveScopedLocalRag()`。 |

默认值：`localRagEnabled = true`、`localRagTopK = 6`、`ragSourceMode = 'hybrid'`、`qaSourceMode = 'mineru-markdown'`（`src/features/reader/readerShared.ts:280-283, 327`）。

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
| `selected` | 逐篇加载选中文献的结构块与 PDF 文本；当前已打开的文献直接复用；按 `workspaceId + updatedAt + PDF 路径` 缓存。没有文献记录或没有 PDF 的条目记为 `missing`。 | 逐篇调用 `resolveLocalRag()`，未就绪索引先懒建；每篇最多 `localRagTopK` 条证据；单篇预算 `max(300, floor(tokenBudget / 文献数))`。 | 合并各篇 `documentText`，把 `# Source [n]` 和引用 label 按篇整体后移，避免编号冲突；任一篇被跳过时 `partialSources = true`。 |
| `library` | 不读每篇正文；用 `notePaperCandidates` 构造全库 `WorkspaceItem`（没有 PDF 也保留身份与 `ragEnabled`）。 | 只读 `rag_list_index_statuses` 里 `status='ready'`、模型键匹配、属于当前文库且未被排除的索引；不触发整库建索引。 | 用一个全局 `localRagTopK` 检索；按文献交错排序，先保证每篇至少一条证据；用文献身份映射补 `paperId` / `paperTitle`。 |

### 4. 用什么词检索

一次提问会同时产生四类“检索词”，用途不同：

| 通道 | 输入文本 | 词项如何构造 | 数量 / 长度上限 | 排序 |
| :--- | :--- | :--- | :--- | :--- |
| 向量通道 | 完整查询文本：有选中摘录时为 `Question:\n<问题>\n\nSelected excerpt:\n<摘录>`，否则为问题或条件改写后的检索词 | 整段文本送 OpenAI 兼容 `/embeddings` 端点（支持无 `apiKey` 本地端点及 429/5xx 重试），在 `sqlite-vec`（新库 `cosine`，兼容 L2）做 KNN | `topK = localRagTopK`（默认 6）；`candidateLimit = min(100, max(topK, topK*2))`；`knnLimit = min(256, max(candidateLimit * 8, 48))`；预过滤合法 `(document_key, source_type)` 与排除项 | `distance` 升序（越小越相关） |
| 关键词通道 | 同一查询文本，先去掉 `Question:/Selected excerpt:` 模板 | `buildFtsMatchQuery()` 剔除中英文停用词、为 4–6 字中文追加 3 字重叠切分，构造公式/文献/短符号/混合语言词项；问题词项不足 6 个时补摘录前 400 字符词项 | 去重后最多 32 个词项，空格转义后用 ` OR ` 连接；查询文本最多 2000 字符 | FTS5 `bm25`（越小越相关）；trigram 分词，初始化失败时退 `unicode61` |
| 精确通道 (`exact`) | 原始查询文本 | 扫描范围内 chunk 的公式/文献/短符号精确信号，并对 `<3` 字符中文双字词与双字英文缩写走有界 SQL `LIKE` + 词边界兜底 | 命中通道明确标记为 `'exact'`，并计入 `computeQueryTermCoverage` | 分数越低越靠前，进入 RRF 融合 |
| 上下文补全词 | 原始问题 + 前 4 条种子文本 | 抽取公式编号（问题允许独立括号，种子不允许）、文献编号；用于后文“确定性补全” | 公式最多 6 个；文献最多 3 个 | 直接查找对应公式块 / 文献条目，不参与向量或 FTS 排序 |

要点：

- **向量通道和关键词通道用的是同一段查询文本，但处理方式不同**：向量保留 `Question:/Selected excerpt:` 模板（多轮短问触发改写时使用改写 query）；FTS 会把模板剥掉并过滤停用词。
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
| system prompt（Markdown 模式） | 统一注册表 `electron/backend/prompts/qaPrompt.cjs`（`qa-prompt-v2`）：强化科研证据边界（缺失显式声明、区分作者主张与定量实证），要求引用 `[S1]`（禁用与参考文献混淆），追加扩展口 `qaAdditionalInstructions` 置于核心契约之后。 | `electron/backend/prompts/qaPrompt.cjs`；`electron/backend/aiCommands.cjs` |
| system prompt（HTML 模式） | 同源证据契约下的 HTML 视觉片段模式：支持安全内联样式、SVG 图解、KaTeX MathML 公式渲染与 `postMessage` `[S1]` 点击定位；禁止 `script` / 外部资源。 | `electron/backend/prompts/qaPrompt.cjs`；`src/features/reader/assistantSidebarChat.tsx` |
| user 消息 | 仅单篇 `current` 输出 `Paper: <title>`；存在 `excerptText` 时显式注入 `Selected Excerpt` 分隔块；上下文合入末轮 `user` 消息并合并相邻同角色消息，消除连续 `role: 'user'`。 | `electron/backend/aiCommands.cjs` |
| 历史消息与传输 | 渲染进程发送最近 12 条；`openAiChat()` 递归清洗孤立 UTF-16 代理项、空 `apiKey` 不发空 `Authorization`、透传 `maxOutputTokens`、支持 `o1`/`o3`/`o4`/`gpt-5` 参数兼容及流式 90s / 非流式 120s 超时与退避重试。 | `src/features/reader/hooks/useReaderQa.ts`；`electron/backend/utils.cjs` |
| 流式协议 | 渲染进程生成 `requestId`，调用 `ask_document_openai_compatible_stream`；主进程复用 `readOpenAiStreamResponse` 解析 SSE（flush EOF 尾帧、透传上游 error、检查 `sender.isDestroyed()`），把 `delta` / `thinking_delta` 通过 `paperquay://qa-stream` 发回。 | `src/services/qa.ts`；`electron/backend/aiCommands.cjs`；`electron/backend/utils.cjs` |
| 流式状态 | `delta` 与 `thinking_delta`（及耗时）写入 `readerQaStreamStore`；只有当前气泡重绘；`finish()` 删除条目。 | `src/stores/useReaderQaStore.ts`；`assistantSidebarChat.tsx` |
| 提交与持久化 | 成功后提交回答并立即调用 `upsertQaSession` 落盘 SQLite（不受后台 Tab `!isActive` 门控丢失）；错误或手动停止时，有部分文本就提交部分文本，否则删除空占位并提示。 | `src/features/reader/hooks/useReaderQa.ts` |
| 引用渲染 | `readerQaCitations.ts` 解析 `[S1]`/`[S1, S2]`（兼容老 `[1]`）并严格跳过代码块与 `$...$`/`$$...$$`；渲染紧凑徽章支持悬停预览、当前文献定位、跨文献新标签跳转，及 `RagChunkContextPreview`（`fixed z-[70]`）。 | `src/features/reader/readerQaCitations.ts`；`assistantSidebarChat.tsx`；`RagChunkContextPreview.tsx` |
| 角标 / 提示 | `retrieved` 显示真实范围（当前文献 / 选定文献 / 整个文献库）+ 组数（含 query 改写提示）；`excluded` 显示“该文献已移出本地知识库”；其他状态显示“回退 · 来源”。 | `src/features/reader/readerQaContext.ts` |
| HTML 预览 | 只有消息 `renderMode = 'html'` 且包含可渲染 HTML 片段 / `html` 代码块时才走 iframe；iframe `sandbox="allow-same-origin"`，CSP `default-src 'none'`，内嵌 KaTeX MathML 与点击事件回传。 | `assistantSidebarChat.tsx` |
| 保存 / 追加笔记 | `readerQaNote.ts` 将 `[S1]`/`[1]` 转为可点击 `noteAnchorLink`，支持「存为新笔记」或「追加到当前笔记」（含全局跨文献会话与流式期最新 citations）。 | `src/features/reader/readerQaNote.ts`；`src/features/reader/hooks/useReaderNotes.ts` |

### 7. 分支与回退矩阵

| 场景 | `current` 范围 | `selected` / `library` 范围 |
| :--- | :--- | :--- |
| 前置检查失败（无文献 / 空问题 / 无模型 / 会话回复中） | 提示并停止，不创建请求。 | 同左。 |
| `qaSourceMode = 'pdf-text'`，当前 PDF 缺失或无文本 | 报错，不调用模型。 | 当前文献按尽力加载；选中文献缺 PDF 记 `missing`，不阻塞其他文献。 |
| `qaSourceMode = 'mineru-markdown'`，Markdown 与结构块都为空 | 报错，不调用模型。 | 当前文献按尽力加载；选中文献用结构块重建 Markdown，仍为空则跳过。 |
| RAG 关闭 / `localRagEnabled = false` / `ragSourceMode = 'off'` | `disabled`，回退到当前文献全文。 | 报错：多文献范围需要本地 RAG。 |
| Embedding 配置不完整 | `missing-embedding-config`，回退到当前文献全文。 | 报错：多文献范围需要 Embedding 配置。 |
| 当前文献 `ragEnabled === false` | `excluded`，回退到当前文献全文。 | 不短路；由 `resolveScopedLocalRag()` 逐篇过滤。 |
| `selected` 没有勾选文献 | — | 报错：至少选择一篇文献。 |
| `resolveLocalRag` 返回 `no-sources` / `indexing` / `failed` / `empty` / 后端 `excluded` | 回退到当前文献全文。 | — |
| `resolveScopedLocalRag` 返回非 `retrieved` | — | 报错，并列出未就绪 / 被排除 / 无正文 / 缺 PDF 的文献；不调用模型。 |
| `resolveScopedLocalRag` 返回 `retrieved` | — | 用多篇证据回答；被跳过的文献写入 `qaContext.skippedPaperTitles`，`partialSources = true`。 |
| `library` 没有已就绪索引 | — | 返回 `indexing`，报错提示先完成索引。 |
| `tokenBudget ≤ 0` | 在检索前报错。 | 同左。 |
| 模型流式错误 / 手动停止 | 有部分文本则保留并提交；否则删除空占位。 | 同左。 |
| 请求期间文献 / 会话代际变化 | 丢弃本次回答；流式开始前的丢弃会给出提示，流式开始后的成功分支可能静默丢弃。 | 同左。 |

### 8. 实现现状与已知差异

> 2026-12-03（v0.5.0）：此前记录的「`channels: ['exact']` 死分支」「选中摘录不进 prompt」「`maxOutputTokens` 未透传模型」三项差异已全部修复；`localStorage` 会话配额淘汰问题已通过迁移至 SQLite 主库解决。下面保留仍然存在的现状边界。

1. **RAG 开关是“每个阅读标签页”的，不是“每个会话”的。** 状态在 `useReaderQaStore` 里，文献签名变化时会重置为 `true`；`DocumentChatSession` 只持久化 `ragScopeMode` / `ragScopePaperIds`（关闭 RAG 后生效范围自动回退为 `current`）。
2. **`contextWindow` 为空时不做任何预算裁剪。** 类型注释和设置占位符提到 128k 回退，但 hook 只在 `contextWindow > 0` 时装箱；空值会让 `tokenBudget` 保持 `undefined`，`trimDocumentTextToTokenBudget()` 原样返回。
3. **设置页的“QA reasoning effort”不生效。** 请求发送的是标签页选择器里的 `qaReasoningEffort`（默认 `auto`），只有 temperature 来自 `getModelRuntimeConfig(settings, 'qa')`。
4. **`library` 范围只报告“部分来源未就绪”，不逐篇列出跳过文献。** `resolveScopedLocalRag()` 的 library 分支返回空 `skippedDocuments`，UI 依据 `partialSources` 给出 warning；`selected` 范围才会把跳过标题写入 `skippedPaperTitles`。
5. **`selected` 首次提问需要逐篇读盘。** 结构块和 PDF 文本按 `workspaceId + updatedAt + PDF 路径` 缓存；第一次选择多篇文献时可能比后续提问慢，缓存会随文献更新产生新键。
6. **`resolveLibraryPaperRagContext()` 仍没有生产调用点；`qaRequest.documentText === '__never__'` 仍没有生产者。** 这两处是遗留接口 / 防御分支。
7. **单来源时不会做混合重排。** `mergeHybridSourceRetrievals()` 在只有一个来源时直接返回该来源过滤后的列表；`1/(60+rank+1) + 0.002 + 0.025` 的统一定序只在 MinerU + PDF 双来源时生效。

### 9. 关键常量

| 常量 | 值 | 位置 |
| :--- | :--- | :--- |
| chunk 目标长度 / 重叠 / token 上限 | 900 / 120 字符 / 420 tokens | `src/features/reader/readerRag.ts` |
| MinerU 抽取器版本 | `mineru-chunks-v6` | `src/shared/ragIndexVersions.cjs` |
| `localRagTopK` 默认 / UI 范围 | 6 / 1-12 | `src/features/reader/readerShared.ts` |
| 后端 topK 范围 / 候选数 | 1-100，默认 6 / `min(100, 2×topK)` | `electron/backend/rag/retrieval.cjs` |
| 向量 KNN 过采样上限 / 下限 | `min(256, max(candidateLimit*8, 48))`（`cosine`） | `electron/shared/ragSearch.cjs` |
| RRF k | 60 | `electron/shared/ragSearch.cjs` |
| 向量相关性过滤 | `filterRelevantRetrievals`（结合距离与词法覆盖率） | `src/features/reader/readerRag.ts` |
| 单目标 / 整问邻接预算 | 1500 / 6000 token | `src/features/reader/readerRag.ts` |
| `selected` 单篇证据预算 | `max(300, floor(tokenBudget / 文献数))` | `src/services/localRag.ts` |
| 标题扩章 / 邻接步数 | 3 块（2400 字符）/ 每方向 6 步 | `src/features/reader/readerRag.ts` |
| 公式 / 文献补全上限 | 6 / 3 个编号 | `src/features/reader/readerRag.ts` |
| FTS 词项 / 查询文本上限 | 32 个 / 2000 字符 | `src/shared/ragQueryUtils.cjs`；`retrieval.cjs` |
| Embedding 批量 | 默认 24，范围 1-100 | `src/features/reader/readerShared.ts`；`embeddingConfig.cjs` |

### 10. 关键文件

| 文件 | 作用 |
| :--- | :--- |
| `src/features/reader/hooks/useReaderQa.ts` | 提问、SQLite 会话加载/同步、预算、范围分支、检索调用、流式提交、中止。 |
| `electron/backend/qaSessionStore.cjs` | `qa_sessions` / `qa_messages` / `qa_search_fts` 主库存储与路径重映射。 |
| `src/features/reader/readerQaScope.ts` | 选中文献的块 / PDF 文本加载与缓存、全库文献身份、范围失败文案。 |
| `src/services/qaQueryRewrite.ts` | 多轮追问条件触发式轻量 Query 改写。 |
| `src/services/localRag.ts` | 索引状态、懒建、暂存重建（含 `ragMembership` 锁）、逐来源检索、多文献范围与单次嵌入复用。 |
| `src/features/reader/readerRag.ts` | `mineru-chunks-v6` 切块、跨页逻辑续段合并、表格保结构、`[S1]` 上下文装配、预算与引用对象。 |
| `src/shared/ragQueryUtils.cjs` | 停用词过滤、中文切分、FTS 词项、公式 / 文献编号、短词 exact 与词法覆盖率。 |
| `electron/backend/rag/retrieval.cjs` | 桌面端检索入口：向量 + FTS + exact + RRF。 |
| `electron/shared/ragSearch.cjs` | 桌面端与 MCP 共用的 KNN / FTS / RRF / exact / LIKE / 邻接片段。 |
| `electron/backend/prompts/` | 7 类统一版本化内置 Prompt 注册表与安全扩展口（含 `qa-prompt-v2`、`summary-prompt-v6` 等）。 |
| `src/shared/typographyNormalize.cjs` | 零 `require` 双层排版归一与 `page_aside_text` 等页边装饰块判定。 |
| `electron/backend/aiCommands.cjs` | prompt 组装、流式模型调用（复用 `readOpenAiStreamResponse`）、取消。 |
| `src/features/reader/readerQaCitations.ts` | `[S1]`/`[1]` 引用解析、代码与公式块隔离。 |
| `src/features/reader/readerQaCommands.ts` | `@page/@refs/@notes/@annotations` 确定性指令与 `/` 快捷模板展开。 |
| `src/features/reader/readerQaContext.ts` | 角标、真实范围提示、状态文案。 |
| `src/features/reader/assistantSidebarChat.tsx` | 聊天 UI、思考折叠、HTML KaTeX 沙盒、悬停预览、跨文献跳转、消息与会话操作。 |

### 11. 自适应多轮检索（Batch 3）

`ReaderSettings.qaRetrievalMode` 保存全局默认值（默认 `single`），`useReaderQaStore` 为每个阅读标签页保存可清除的覆盖值。侧边栏 RAG 控件提供“单轮 / 多轮”切换；设置页另可设置默认模式及 2–6 轮上限（默认 4）。

多轮模式仅在 RAG 已开启、Embedding 配置完整且本轮种子检索成功时进入后端 Agent 循环。前端不再先做独立 Query 改写，直接把原问题、种子证据、范围论文身份及 Embedding 配置交给循环。种子 topK 为 `current = min(4, localRagTopK)`、`selected = 2/篇`、`library = 6`。循环最多 10 次工具调用，证据预算默认 16,000 tokens；MVP 只开放 `search_evidence`、`get_paper_outline`、`read_paper_pages`、`expand_chunk_context`、`lookup_references`、`list_scope_papers` 六个只读工具。

```mermaid
sequenceDiagram
  participant UI as Sidebar / useReaderQa
  participant QA as ask_document_openai_compatible_stream
  participant Loop as qaAgenticLoop
  participant Tools as qaRetrievalToolbox + EvidenceRegistry
  UI->>UI: 按 scope 执行种子 RAG 检索
  UI->>QA: 原问题 + seed citations + adaptiveRetrieval
  QA->>Loop: 创建本轮 registry 与只读工具箱
  loop 最多配置轮数（2–6，默认 4）/ 10 次工具调用
    Loop-->>UI: round_start(round, maxRounds)
    Loop-->>UI: tool_step(step: running / done)
    Loop->>Tools: 执行允许的 academic read-only tool
    Tools-->>Loop: 证据、命中数与新 citation IDs
    Loop-->>UI: citations_snapshot(citations, qaContextPatch)
    Loop-->>UI: draft_text_to_step(round, text)（工具调用前的临时草稿）
  end
  Loop-->>UI: delta（最终回答）
  Loop-->>UI: done(finalCitations, retrievalTrace, usage, fallbackReason)
  UI->>UI: 更新可点击引用、审计轨迹并提交回答与引用
```

前端桥接器消费 `round_start`、`tool_step`、`citations_snapshot`、`draft_text_to_step` 与 `done`。引用快照会立即更新流式消息，因此回答中的 `[S<n>]` 可在生成中点击；转入工具执行的临时草稿被清空，并作为最多 400 字的 round note 保存在轨迹中。最终轨迹随 assistant 消息写入 SQLite `retrieval_trace_json`，包括轮数、工具调用数、证据数、耗时、停止 / 回退原因、每步参数摘要和新增引用。

模型预设的 `supportsTools` 可为 `auto`、`on` 或 `off`；`off` 禁用 Agent 路径。若服务端拒绝工具调用，循环自动退回普通单轮回答，并在完成轨迹中写明回退原因。侧栏轨迹块运行时显示轮次与当前工具，完成后可展开查看每步命中、耗时、参数和新增引用。引用总数超过 12 时优先显示答案中实际引用的项目，其余项目折叠为 `+N 条已检索 / +N retrieved`。

新增的 `tests/readerAdaptiveQa.test.ts` 由 `tsconfig.tests.json` 的 `tests/**/*.ts` glob 自动纳入类型检查；无需扩展 backlog allowlist。
