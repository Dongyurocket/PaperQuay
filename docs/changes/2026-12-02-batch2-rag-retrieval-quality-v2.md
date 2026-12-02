# 2026-12-02 - Batch 2（P0/P1）：知识库检索（RAG）与笔记混合检索提质

- 分支：`feat/rag-retrieval-quality-v2`（基于 `main` `e60ec00`）
- 关联计划：[docs/plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md](../plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md)（Batch 2）

## 现象

1. **中文与复杂表格分块失真**：`readerRag.ts` / `noteSearch.cjs` 中文断句正则要求 `[。！？；]` 后随 `\s+` 且无 token 感知上限（中文 900 字超出常见 512-token 嵌入模型上限），超长公式块可能被截断在 `$$...$$` 或 `\begin{...}` 内部；表格 HTML 被 `stripHtml` 压成单行无结构字符串且超长表格切分不重复表注与表头；Markdown 解析标题漏写 `text_level` 导致 `headingStack` 拍平；`uniqueChunks` 去重后不重排连续 `chunkIndex`；`pdf-text` 因 `sectionId = page:N` 无法跨页邻接扩展；入库分块正文缺少论文标题与章节路径上下文头。
2. **词法盲区、向量过取与相关性过滤失效**：FTS5 `trigram` 无法召回 `< 3` 字符词条（双字中文术语、双字英文缩写），4–6 字中文连续词不切分，英文停用词 `OR` 污染导致几乎所有英文问句 `ftsHitCount > 0` 并触发 `filterRelevantRetrievals` 跳过相关性截断；`searchVectorChunks` 每次 `knnLimit = Math.min(4096, count)` 并回表拉取全部 `text`，排除条件后置过滤、`(document_key, source_type)` 笛卡尔积串模、`vec0` 默认 L2 距离且异常静默吞错；`library` 与 MCP 缺少单篇多样性配额和跨源同页去重；`assembleNeighborSnippets` 分组漏掉 `section_id`；`getChunkContext` 误判 `stoppedAtSectionBoundary`；`indexDocument` 每批都重建 `rag_document_vectors`；`embedTexts` 无 429/5xx 重试且空 `apiKey` 仍发空 `Authorization`；MCP `excludedKeys` 未兼容 `native-library:` 前缀且 `pickVectorDimension` 未过滤 `source_type != 'note'`。
3. **多文献重复嵌入与多轮追问缺上下文**：`selected` 范围对 N 篇论文重复发起 N 次相同 `embedRagText`；多轮追问直接以指代/省略短句检索，难以召回核心实体。
4. **笔记混合检索 N+1 与按时间排序**：`noteVectors.cjs` 逐篇循环执行 N 次 `vec0 MATCH`；`noteHybridSearch.cjs` 每次搜索全库重复计算 2–3 次 SHA-256；`noteSearch.cjs` 词法通道按 `updated_at` 排序并仅按空格 `AND` 切词。

## 根因

见上述计划文档 §2.1–§2.4 逐文件定位分析。

## 修改

1. **分块质量、表格保结构与元数据上下文头**
   - `src/features/reader/readerRag.ts` & `electron/backend/noteSearch.cjs`：修复中文断句正则（`[。！？；]` 不再要求后随 `\s+`）；引入语言感知 token 上限（`DEFAULT_CHUNK_MAX_TOKENS = 420` 保护 512-token 中文嵌入模型），并在切分与 overlap 起点计算中避开 `$$...$$` / `\[...\]` / `\begin{...}...\end{...}` 内部。
   - `src/services/mineru.ts` & `src/features/reader/readerRag.ts`：新增 `htmlTableToMarkdown`（解码 HTML 实体、保留 `th/td` 与 `colspan`/`rowspan` 列对齐结构）；新增 `splitTableTextIntoChunks`，超长 Markdown 表格切分时每片自动重复表注、表头行与分隔行；修复 `createMarkdownMineruBlock` 写入标题 `text_level` 与 `extractTextFromMineruBlock` 标题去重；`uniqueChunks` 去重后连续重编号 `chunkIndex`；放宽 `pdf-text` 跨 1 页邻接扩展。
   - `src/features/reader/readerRag.ts` & `src/shared/ragIndexVersions.cjs`：入库分块附加 `[Paper: <Title> | Section: <SectionPath>]` 结构化检索头，递增 `MINERU_RAG_EXTRACTOR_VERSION` 为 `mineru-chunks-v4` 以触发既有暂存重建平滑升级。

2. **FTS5 词法通道、向量检索性能与统一检索核**
   - `src/shared/ragQueryUtils.cjs`（含 `.d.ts`）& `electron/shared/ragSearch.cjs`：新增中英文停用词表并在 `buildFtsMatchQuery` 剔除停用词；4–6 字中文连续片段追加 3 字重叠切分；新增 `extractShortCoreTerms` 与有界 SQL `LIKE` + 词边界精确兜底通道（支持双字中文与双字英文缩写），并在 `retrieval.cjs` 与 MCP 中将 `'exact'` 正确写入 `row.channels`；新增 `computeQueryTermCoverage`、`dedupeCrossSourceByPage` 与 `applyPerPaperDiversityQuota`。
   - `electron/shared/ragSearch.cjs` & `electron/backend/rag/schema.cjs`：预过滤阶段直接从 `eligibleDocumentKeys` 剔除 `excludedDocumentKeys`（兼容 `native-library:` 前缀）并精确校验 `(document_key, source_type)` 合法对；`knnLimit` 改为受控过采样 `Math.min(256, Math.max(safeLimit * 8, 48))` 且先裁剪 `rowid` 再回表读 `text`；新建/整理 `vec0` 表声明 `distance_metric=cosine`（兼容探测旧 L2 表）；向量异常输出结构化诊断警告而非静默吞错。
   - `electron/shared/ragSearch.cjs`、`electron/backend/rag/retrieval.cjs`、`src/features/reader/readerRag.ts`、`src/services/localRag.ts`、`electron/mcp/knowledgeMcpService.cjs`：`rrfFuse` 保留 `vectorDistance`/`ftsRank`/`termCoverage`/`distanceMetric`；重构 `filterRelevantRetrievals` 结合原始距离与词法覆盖率截断无关噪声；`library` 范围与 MCP `search_knowledge_base` 统一启用 `mineru-markdown` 优先同页跨源去重、单篇多样性配额以及修复 `section_id` 分组与 `pdf-text` 跨页窗口后的 `assembleNeighborSnippets`。
   - 顺带修复：`retrieval.cjs` 修正 `getChunkContext` 的 `stoppedAtSectionBoundary`（仅在请求窗口真实触碰章节边界时置 `true`）；`indexing.cjs` 仅在整篇 `finalize`（或非延迟的 `ready` 写入）重建一次 `rag_document_vectors`；`utils.cjs` 中 `embedTexts` 支持无 `apiKey` 本地端点及 429/5xx 退避重试；MCP `getExcludedPaperIds` 兼容 `native-library:` 前缀且 `pickVectorDimension` 过滤 `source_type != 'note'`。

3. **多轮追问 Query 改写与 `selected` 单次嵌入复用**
   - `src/services/localRag.ts`：`resolveScopedLocalRag` 的 `selected` 模式在循环外懒缓存并复用单次 `queryEmbedding`，消除 N 篇重复远程嵌入。
   - `src/services/qaQueryRewrite.ts`、`electron/backend/aiCommands.cjs`、`electron/ipcAllowlist.cjs`、`src/types/reader.ts`、`src/shared/appSettingsContract.cjs`、`src/features/reader/readerShared.ts`、`src/features/reader/readerPreferencesContent.tsx`、`src/features/reader/readerQaContext.ts`、`src/features/reader/hooks/useReaderQa.ts`：实现决策 D3 条件触发式 Query 改写（历史消息 ≥ 2 条且问句较短 `< 24` 字符或命中中英文指代/省略词；携带最近 2 轮摘要、`temperature: 0`、无思考、`maxOutputTokens: 120`、4 秒超时、失败静默回退原问句）；设置页新增开关（默认开启），检索状态提示展示改写后的检索词。

4. **笔记混合检索 N+1 与排序修复**
   - `electron/backend/noteVectors.cjs`：改为单次分区 `vec0 MATCH` 批量检索并按笔记聚合并回表 `chunk_id`，消除逐篇 N+1 KNN。
   - `electron/backend/noteHybridSearch.cjs`：复用已存签名/时间戳与原文快照缓存，消除每次搜索全库重复 SHA-256。
   - `electron/backend/noteSearch.cjs`：词法通道改按 `bm25(notes_fts, 0.0, 4.0, 1.0, 1.5)` 相关性排序，并复用 `ragQueryUtils.cjs` 的中英混合切词与短词词边界兜底。

## 验证

- **构建与类型检查**：`npm run build`（`bundle-preload.cjs` + 6 套 `tsconfig` `tsc --noEmit` + `vite build`）通过（0 errors）。
- **新增与相关单测**：新增 `tests/ragRetrievalQuality.test.mjs`（10 个综合回归用例，已登记于 `docs/typecheck-backlog.md` 依赖链暂缓清单），全部 **10/10 通过**；同步更新受版本/表格/停用词契约变化影响的 5 处既有断言，相关 15 组测试套件 **146/146 通过（1 跳过）**。
- **全量单测与 MCP 自检**：`npm test` 共 1,629 项，**1,618 通过、10 跳过、1 项环境受限失败**（`tests/mcpClientLaunch.test.mjs` 在 Agent 会话内启动 `electron.exe` 报 `2147483651`，属 `memory/paperquay-local-env.md` 已知环境限制，与本次改动无关）；`npm run mcp:doctor` 6 pass / 0 fail。
