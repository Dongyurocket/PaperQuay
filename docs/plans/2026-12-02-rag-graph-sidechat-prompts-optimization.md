# 知识库检索、知识图谱、侧边会话与内置 Prompt 综合优化计划

- 日期：2026-12-02
- 状态：**已完成主体批次实施（Batch 1 已通过 `fix/p0-rag-llm-sidechat-bugs` 合并入 `main`；Batch 2 已通过 `feat/rag-retrieval-quality-v2` 合并入 `main`；Batch 3A（3.1 + 3.2）已通过 `feat/prompts-and-sidechat-ux` 合并入 `main`；Batch 3B（3.3 SQLite 会话迁移）已通过 `feat/qa-sessions-sqlite-storage` 合并入 `main`；Batch 4（知识图谱修复、语义/引用重构、Louvain 社区与 MCP 工具）已通过 `feat/knowledge-graph-v2` 合并入 `main`）**
- 变更记录：
  - Batch 1：[2026-12-02 Batch 1（P0）止血修复](../changes/2026-12-02-batch1-p0-rag-llm-sidechat-fixes.md)
  - Batch 2：[2026-12-02 Batch 2（P0/P1）知识库检索与笔记混合检索提质](../changes/2026-12-02-batch2-rag-retrieval-quality-v2.md)
  - Batch 3A（3.1 + 3.2）：[2026-12-02 Batch 3A 内置 Prompt 体系升级与侧边会话高频能力改造](../changes/2026-12-02-batch3a-prompts-and-sidechat-ux.md)
  - Batch 3B（3.3）：[2026-12-03 Batch 3B 侧边会话持久化迁入 SQLite、无损迁移与跨文献检索](../changes/2026-12-03-batch3b-qa-sessions-sqlite-storage.md)
  - Batch 4：[2026-12-03 Batch 4 知识图谱 Bug 清零、语义/引用重构、Louvain 社区发现与 MCP 图谱工具](../changes/2026-12-03-batch4-knowledge-graph-v2.md)
- 代码基线：`main` `b8e6172`（0.4.46）
- 关联：
  - [2026-11-25 文献级 RAG 索引管理与知识图谱显示优化计划](2026-11-25-library-rag-status-and-graph-visualization.md)
  - [2026-11-25 RAG 角标、过期索引重建与侧栏问答](2026-11-25-rag-badge-stale-rebuild-and-qa-silent-drop.md)
  - [2026-11-25 长文档 RAG 与概览](2026-11-25-long-document-rag-and-overview.md)
  - [2026-11-22 阅读器 RAG 公式检索修复](2026-11-22-reader-rag-formula-retrieval-fix.md)
  - [2026-11-27 统一有效块文本（C 方案）](2026-11-27-unified-effective-block-text.md)

---

## 0. 结论（先看这一页）

当前 PaperQuay 在 0.4.46 已形成完整的桌面阅读器、SQLite+`sqlite-vec` 检索、Cytoscape 图谱、Tiptap 笔记与 34 个 MCP 工具骨架，但针对核心科研体验（**知识库检索与问答、知识图谱、侧边会话、内置 Prompt 与 LLM 调用层**）逐文件审查后，发现当前效果瓶颈并非缺少重型架构，而是由四类高影响问题叠加造成：

1. **P0 级功能硬伤正在直接拉低真实问答和翻译准确率**：多文献检索时上下文 `# Source [n]` 缺少论文标题且 `usedChunkIds` 仅按 `chunkId` 去重（会静默丢弃其他论文的同位置块）；分阶段重建 6 个 IPC 命令绕过了 `ragMembership` 锁；`extra.temperature` 与 `maxOutputTokens` 在大部分调用路径未透传；QA 手写 SSE 解析器吞错误、无超时且丢弃思考增量；`qaOutput.ts` 误删以 `"Analysis..."` / `"Considering..."` 开头的英文回答；`cleanTranslationText` 误截断含 `"Result:"` / `"结果："` 的段落；原生态文库论文的「上下文（Context）」预览因 `documentKey` 前缀不匹配 100% 失效；后台标签页流式回答完成后不落盘。
2. **RAG 中文与长表检索短板明显**：中文断句正则要求 `。！？；` 后带空格导致粗暴硬切；FTS5 `trigram` 无 `< 3` 字符回退导致双字中文术语与双字英文缩写全灭，英文停用词 `OR` 污染直接绕过相关性过滤；向量检索每次拉取 `k = 4096` 全量文本且排除条件后置过滤；表格 HTML 被 `stripHtml` 压成单行无结构字符串；多轮追问不做 Query 改写；笔记混合检索存在 N+1 次 KNN 查询与按时间排序进 RRF。
3. **内置 Prompt 与侧边会话能力上限受限**：Prompt 散落硬编码、缺少强引用防幻觉与学术深度规范、HTML 视觉模式与 KaTeX/CSP 矛盾、笔记提炼 Markdown 解析器不支持行内格式；侧边栏缺少思考过程流式折叠、重试/编辑重发、粘贴图片与图表块一键进对话；脱离浮窗会卸载整个右侧边栏；`localStorage` 会话满额时静默淘汰 50% 旧论文记录。
4. **知识图谱存在 8 处明确交互/数据 Bug 与语义建模退化**：`doi` 未写入节点、超节点双击展开失效、图例关闭后自锁、切回工作区刷新取反、增量边丢样式、局部径向布局不以聚焦节点为中心、Spotlight/力学滑块触发全量重拉与 `cy.fit()`；后端参考文献在匹配前被截断为 48 条且主线程做 $O(P^2 R)$ 线性扫描；ABTT 去前 2 主成分在小样本（$N \le 4$）秩塌缩且桥接边权重为 0；「按聚类着色」目前直接复用分类着色，尚无真实社区发现。

**实施策略**：拆为 **4 个高内聚批次**（外加可选前置的图谱 Bug 速修小批），每批独立开 `fix/*` 或 `feat/*` 分支推进，合入前必须跑通 `npm run build && npm test` 并补齐对应单测与黄金样例；不重建内置重型 Agent，不更换 Cytoscape 渲染栈。

| 批次 | 主题 | 建议分支 | 预估工作量 | 核心交付 |
| --- | --- | --- | --- | --- |
| **Batch 1（P0）** | 止血修复：多文献归属、LLM 传输、后处理误杀与侧边硬伤 | `fix/p0-rag-llm-sidechat-bugs` | 2–3 人日 | 消除答错来源、丢记录、截断输出、上下文失效、权限绕过 |
| **Batch 2（P0/P1）** | 知识库检索（RAG）与笔记混合检索提质 | `feat/rag-retrieval-quality-v2` | 4–5 人日 | 中文分块/短词/停用词、表格保结构、Chunk 上下文头、向量预过滤、多轮 Query 改写、笔记 N+1 修复 |
| **Batch 3（P1/P2）** | 内置 Prompt 体系化升级 + 侧边会话高频能力与 SQLite 迁移 | `feat/prompts-and-sidechat-upgrade` | 4–6 人日 | 统一 Prompt 注册表、`[S1]` 引用隔离、思考流折叠、重试/编辑、图表进对话、浮窗不卸载侧栏、会话迁 SQLite |
| **Batch 4（P0/P1/P2）** | 知识图谱 Bug 清零、语义/引用重构与社区发现 | `feat/knowledge-graph-v2` | 4–6 人日 | 清零 8 处图谱 Bug、引用索引匹配、ABTT/桥接/加权池化修复、Louvain 社区发现、图谱→多文献问答与 MCP 暴露 |

### 0.1 待确认决定（D1–D5）

| # | 决定项 | 推荐方案 | 备选方案 |
| --- | --- | --- | --- |
| **D1** | 批次推进顺序 | **Batch 1 → Batch 2 → Batch 3 → Batch 4**（优先把阅读与问答体感拉满，再打透图谱） | 把 Batch 4 中 8 处图谱纯 Bug 拆出提前到 Batch 1 之后 |
| **D2** | RAG 证据引用标记 | 底层 Prompt 与上下文改用 **`[S1]`**，前端渲染为紧凑数字徽章，兼容老 `[1]` 并隔离代码/公式 | 继续沿用 `[1]`，仅在前端做代码/公式隔离（无法解决与正文参考文献 `[1]` 冲突） |
| **D3** | 多轮追问 Query 改写 | **条件触发 + 默认开启（设置可关）**：仅第 2 轮起且命中短问句/指代特征时轻量改写（4s 超时，失败静默回退原问句） | 每轮固定改写，或完全关闭 |
| **D4** | 侧边会话持久化 | **迁入 SQLite**（Batch 3 后半段实施，附带一次性 `localStorage → SQLite` 自动无损迁移，支持全局/跨文献会话与 `.pqbackup`） | 维持 `localStorage`，仅增加单会话消息上限 |
| **D5** | 内置 Prompt 定制粒度 | **强默认内置 + 3 个安全扩展口**：统一注册表重写默认 Prompt，开放①翻译术语表/规则、②侧边自定义快捷模板、③QA/摘要“补充要求” | 开放整段系统 Prompt 自由编辑（易破坏引用/JSON 解析契约） |

---

## 1. Batch 1（P0）：止血修复包

**目标**：在不改变外部交互结构的前提下，优先清除所有已确认会导致“归因错误、内容被静默删除、索引权限绕过、后台数据丢失、功能 100% 不可用”的 P0 缺陷。

### 1.1 多文献上下文归属与去重冲突
- **现状与根因**：
  - `src/features/reader/readerRag.ts:915-939`（`buildContextSection`）仅输出 `# Source [n]\nPage X · Section\n<body>`，无 `paperTitle` / `authors` / `year`。
  - `electron/backend/aiCommands.cjs:610` 无条件拼接 `Paper: ${options.title}`（始终为当前打开文献），在 `selected` / `library` 模式误导模型。
  - `src/features/reader/readerRag.ts:1190-1201` 的 `usedChunkIds` 仅按 `seed.chunkId` 去重，不含 `documentKey`，全库检索中不同论文的 `pdf:0:0` 或 `mineru:page-1-block-2:0` 会互相覆盖丢弃。
  - `src/features/reader/readerQaContext.ts:252` 硬编码提示 `检索范围：当前文献`。
- **改动方案**：
  1. `usedChunkIds` 键统一为 `${documentKey}::${sourceType}::${chunkId}`。
  2. `buildContextSection` 接收并渲染来源论文信息：多文献范围（`selected`/`library`）在源头输出 `Paper: <Title> (<FirstAuthor>, <Year>) | Page X · Section`。
  3. `qaMessages` 区分单篇与多文献范围：仅 `current` 范围输出单篇 `Paper: ${title}`；存在 `options.excerptText` 时以明确分隔块注入用户划词内容；消除连续两条 `role: 'user'` 消息（将 `Context` 合入首轮或独立格式化进系统/上下文边界，兼容 Anthropic/DeepSeek/Gemini 网关严格交替要求）。
  4. `readerRag.ts:938` 遵循 `citationIndexOffset`，移除 `localRag.ts:1026-1029` 对正文的脆弱正则重编号；修正 `readerQaContext.ts:252` 按真实 `qaScopeMode` 展示范围提示。

### 1.2 分阶段重建权限护栏补齐
- **现状与根因**：`electron/backend/ragMembership.cjs:7-11` 的 `RAG_INDEX_WRITE_COMMANDS` 遗漏 `rag_prepare_staged_rebuild`、`rag_stage_reused_chunks`、`rag_stage_embedded_chunks`、`rag_commit_staged_rebuild`、`rag_fail_staged_rebuild`、`rag_stamp_extractor_version` 6 个命令，后台重建期间用户排除文献后仍会被 `commit` 复活。`electron/backend/rag/indexing.cjs:1222-1226` 未校验 staged 行集合与预期 `chunkIds` 精确一致，`cleanupOrphanStaging`（`1334-1345`）未按 `(document_key, source_type)` 联合清理，`failStagedRebuild` 未清 `staleTextIndexCache`。
- **改动方案**：
  1. 将上述 6 个命令全部纳入 `RAG_INDEX_WRITE_COMMANDS` 与 `withPaperRagLock` + `assertPaperAllowsRagIndex`。
  2. `commitStagedRebuild` 校验 `staged` 记录数量及 `chunk_id` 集合与本次重建元数据一致；修复 `cleanupOrphanStaging` 的双列匹配与 `failStagedRebuild` 缓存清理。

### 1.3 LLM 参数透传、UTF-16 清洗与 SSE 流重构
- **现状与根因**：
  - `electron/backend/utils.cjs:584-601` 忽略 `extra.temperature`，导致 `reparse_block_openai_compatible`（`0.1`）和 `notes_distill_excerpt_openai_compatible`（`0.2`）温度失效。
  - `useReaderQa.ts`、`useReaderSummary.ts`、`useReaderLibraryPreview.ts`、`useDocumentTranslation.ts`、`useMetadataJobs.ts` 均未透传用户配置的 `preset.maxOutputTokens`。
  - `toWellFormedText()`（`utils.cjs:1314-1347`）仅用于 `embedTexts`，`openAiChat()` 未清洗 MinerU 孤立 UTF-16 代理项。
  - `ask_document_openai_compatible_stream`（`aiCommands.cjs:893-944`）手写 SSE 解析器吞上游错误、未 flush 尾部缓冲、无 `timeoutMs`、未判 `sender.isDestroyed()`，而 `utils.cjs:1221-1294` 的 `readOpenAiStreamResponse` 成了死代码。
  - `utils.cjs:888` 在 `apiKey` 为空时仍发 `Authorization: Bearer `；`utils.cjs:823-830` 的 JSON 提示注入为死代码；Chat Completions 对 OpenAI 推理模型仍发 `max_tokens` 且与 `temperature` 并传。
- **改动方案**：
  1. `applyCommonGenerationOptions` 合并 `extra.temperature ?? options.temperature`；对全部 AI 调用入口补齐 `maxOutputTokens` 透传。
  2. 在 `openAiChat()` 序列化消息前统一执行 `toWellFormedText()`；空 `apiKey` 时省略 `Authorization` 头；为 QA/Summary/NoteDistill 增设合理默认 `timeoutMs`（如流式首包/空闲超时 90s，非流式 120s）及对 `429`/`5xx`/网络瞬断的轻量指数退避重试，以及 `response_format: json_object` 400 自动降级重试。
  3. 重构 `ask_document_openai_compatible_stream` 直接复用 `eventsource-parser` 驱动的 `readOpenAiStreamResponse`，正确透传上游 SSE `error` 事件、flush 尾帧、校验 `sender.isDestroyed()`，并预留 `thinkingDelta` 回调供 Batch 3 接入。
  4. 适配推理模型参数：对 `o1`/`o3`/`o4`/`gpt-5` 等模型使用 `max_completion_tokens`，在 `reasoning_effort` 生效且目标模型不兼容 `temperature` 时省略 `temperature`，对非标准 `xhigh`/`max` 做供应商兼容映射。

### 1.4 输出后处理误杀与侧边会话 P0 硬伤
- **现状与根因**：
  - `src/utils/qaOutput.ts:9-13, 38-55` 将 `analysis`/`considering`/`reasoning`/`likely`/`it seems` 当成思维链泄漏，静默删掉合法英文回答开头段落。
  - `electron/backend/aiCommands.cjs:242-255, 292-303`（`cleanTranslationText`）在无 `<think>` 标签时也会从 `Result:` / `结果：` 处截断整段前文，并剥除合法段首尾引号；`parseTranslationBatchOutput`（`167-172`）只要命中 1 条就放行，遗漏块静默变空。
  - `src/features/reader/DocumentReaderTab.tsx:356` 向 `RagChunkContextPreview` 传 `workspaceId`（`native-library:<id>`）而非索引键 `<id>`，导致原生态文库「上下文」预览 100% 返回 `not-ready`。
  - `src/features/reader/hooks/useReaderDocument.ts:336-343, 1637-1666` 的持久化受 `isActive` 门控，后台 Tab 流式完成后关闭即丢数据。
  - `src/features/reader/assistantSidebarChat.tsx:83-85` 的多引用正则存在乱码 `?`（损坏自 `，`），且 L431 中文文案有乱码 `路`；关 RAG 时隐藏范围选择器导致 `selected`/`library` 锁死（`useReaderQa.ts:186-199`）；`useReaderQa.ts:1056-1121` 的 `useMemo` 缺 4 个 scope 依赖。
- **改动方案**：
  1. 收窄 `qaOutput.ts` 的推理泄漏规则：仅清理显式 `<think>`/`<thought>` 标签与高度确定的英文元提示首句，绝不按普通学术词截断 `##` 之前的内容。
  2. 修复 `cleanTranslationText`：仅当存在 `<think>` 块或明确思考前缀时才启用终译标记裁切；取消激进的首尾引号全剥离；`parseTranslationBatchOutput` 仅将缺失块交由单块回退补翻，不再静默留空。
  3. `DocumentReaderTab.tsx` 传入真实的 `buildReaderRagDocumentKey`（同时兼容跨文献 citation 自带的 `documentKey`），`RagChunkContextPreview` 使用引用项自身的 `documentKey`。
  4. `useReaderDocument.ts` 在任意挂载 Tab 的 QA 流完成 commit 时无条件触发该 Tab 对应 `workspaceId` 的历史持久化（不再依赖 `isActive`）。
  5. 关闭 `qaRagEnabled` 时自动将生效查询范围回退为 `current`（或保留提示与一键切回按钮）；修复 `assistantSidebarChat.tsx` 乱码正则与文案，补全 `useReaderQa.ts` `useMemo` 依赖。

### 1.5 Batch 1 验收清单
- 自动化单测：
  - 多文献 `buildRagContextText` 不同论文相同 `chunkId` 不互相覆盖，且 `# Source` 包含论文标题与作者年份。
  - `ragMembership` 单测覆盖全部 6 个 `rag_*_staged_rebuild` / `rag_stamp_extractor_version` 在排除文献后被拒。
  - `utils.cjs` 单测验证 `extra.temperature`、`maxOutputTokens`、孤立 UTF-16 代理清洗、SSE 尾帧与错误事件透传。
  - `qaOutput.ts` 与 `cleanTranslationText` 回归测试：英文 `"Analysis of Table 2..."`、中文 `"最终结果：..."`、`Result: 92.3%` 均完整保留。
  - `RagChunkContextPreview` 使用裸 `<id>` 成功加载原生态文库上下文；后台 Tab 完成后 `paperHistory` 成功写入。
- 实机验证：选 2 篇论文对比提问，确认来源归属准确、点击「上下文」正常展开、切 Tab 等流结束后重启应用记录仍在。

---

## 2. Batch 2（P0/P1）：知识库检索（RAG）与笔记混合检索提质

**目标**：系统性提升中英文学术检索的召回率、排序精度、表格/长文保真度与大库查询性能，并拉齐应用内全库检索与 MCP `search_knowledge_base` 的行为一致性。

### 2.1 分块质量、表格保结构与元数据上下文头
- **现状与根因**：
  - `readerRag.ts:143-148` 与 `noteSearch.cjs:133-138` 中文断句正则要求 `。！？；` 后带 `\s+`。
  - `mineru.ts:87-89, 1160-1167` 用 `stripHtml` 将表格 HTML 压平为无结构空格串，超长表格切分不重复表头与表注。
  - `readerRag.ts:352-492`：非合并块间零 overlap；`uniqueChunks` 去重后不重排 `chunkIndex`；`pdf-text` 按 `page:N` 设 `sectionId` 导致邻接扩展永不跨页；Markdown 解析标题未设 `text_level` 导致 `headingStack` 拍平；正文/表格/图注 chunk 缺少论文标题与章节路径；公式块超 900 字符硬切可能截断 `$$...$$`。
- **改动方案**：
  1. 修复中英文断句正则：中文 `[。！？；]` 不要求后随空白；引入按语言估算的 token 感知分块上限（保护 512-token 中文嵌入模型不被静默截断，公式块切分避开 `$$...$$` / `\begin{...}...\end{...}` 内部）。
  2. 新增 HTML 表格 → 规范 Markdown 表格转换器（解码 HTML 实体、保留 `th/td` 列对齐、支持跨列降级），超长表格切分时每片自动重复 `[Table Caption]` 与表头行。
  3. 为入库 chunk 生成结构化检索头（如 `[Paper: <Title> | Section: <SectionPath>]`）或同步写入 FTS 索引；修复 Markdown 标题 `text_level` 解析；`uniqueChunks` 去重后重新连续编号 `chunkIndex`；为 `pdf-text` 跨页边界提供可控的跨页邻接窗口。
  4. 递增 `MINERU_RAG_EXTRACTOR_VERSION`（`src/shared/ragIndexVersions.cjs`），使旧索引在文库页自动标为「待更新」并走现有暂存重建平滑升级。

### 2.2 FTS5 词法通道、向量搜索性能与相关性过滤重构
- **现状与根因**：
  - `rag_chunks_fts`（`trigram`）对 `< 3` 字符词条（双字中文术语、双字英文缩写）全返回 0，4–6 字中文短语不切分；英文停用词 `OR` 污染导致几乎所有英文查询 `ftsHitCount > 0`，进而令 `filterRelevantRetrievals` 跳过过滤。
  - `ragSearch.cjs:371-490` 每次查询设 `knnLimit = Math.min(4096, count)` 并回表拉取全部 `text`，且 `excludedDocumentKeys` 后置过滤、`(documentKey, sourceType)` 笛卡尔积串模；`vec0` 默认 L2 距离。
  - `library` 范围与 MCP 缺少跨源（`mineru-markdown` vs `pdf-text`）同段去重、缺少单篇多样性配额 `maxChunksPerPaper`；`library` 范围未做 SQLite 邻接扩展；`assembleNeighborSnippets`（`ragSearch.cjs:725-736`）分组漏掉 `section_id`；`getChunkContext` 的 `stoppedAtSectionBoundary`（`retrieval.cjs:812-819`）误判；精确通道 `'exact'` 从未写入 `row.channels`。
- **改动方案**：
  1. **词法通道升级（`ragQueryUtils.cjs` + `ragSearch.cjs`）**：
     - 构建中英文停用词表，剔除高频功能词后再组 FTS 查询；
     - 对 4–6 字中文连续片段追加 2–3 字重叠子串切分；
     - 对 `< 3` 字符核心词（如 `模型`、`误差`、`RL`、`KL`、`3D`）在有界作用域下触发受控 `LIKE` / 精确匹配通道，并将 `'exact'` 正确写入 `row.channels`。
  2. **向量通道性能与精度修复（`ragSearch.cjs` + `schema.cjs`）**：
     - 预过滤阶段直接从 `eligibleDocumentKeys` 中剔除 `excludedDocumentKeys`，按精确 `(document_key, source_type)` 校验可用分区；
     - 将 `knnLimit` 从 `min(4096, count)` 改为受控过采样（如 `Math.min(256, Math.max(safeLimit * 8, 48))`），先按 `rowid` 排序裁剪后再回表读 `text`；
     - 新建 `vec0` 表显式声明 `distance_metric=cosine`（兼容已有 L2 表的平滑探测），向量搜索异常时输出结构化诊断日志而非静默吞错。
  3. **融合、多样性与统一检索核**：
     - 在 RRF 融合项上保留原始通道分数（`vectorDistance` / `ftsRank` / `termCoverage`），重构 `filterRelevantRetrievals`：结合原始向量阈值与词法覆盖率剔除无关噪声块，不再因为 `isRrfScored` 放弃过滤；
     - 在 `library` 与 MCP `search_knowledge_base` 统一加入：① 单篇多样性配额（例如默认每篇最多占 `ceil(topK / 2)` 或可配 `maxPerPaper = 3`）；② `mineru-markdown` 优先的同页/同段跨源去重；③ 复用修复 `section_id` 分组后的 `assembleNeighborSnippets` 为 `library` 范围补齐邻接上下文；
     - 修复 `getChunkContext` 的 `stoppedAtSectionBoundary` 判断逻辑，仅当请求窗口真实触碰边界时置 `true`；`indexDocument` 仅在整篇 `finalize` 时重建一次 `rag_document_vectors` 而非每 batch 删建；`embedTexts` 增加 429/5xx 退避重试，支持无 `apiKey` 的本地 Ollama/vLLM 端点；修复 MCP `excludedKeys` 兼容 `native-library:` 前缀与 `pickVectorDimension` 过滤 `source_type != 'note'`。

### 2.3 多轮追问 Query 改写与 `selected` 单次嵌入复用
- **现状与根因**：`localRag.ts:992-1010` 在 `selected` 模式对 N 篇论文重复请求 N 次完全相同的 `embedRagText(queryText)`；`useReaderQa.ts:730-733` 直接拿原始追问检索，导致多轮追问失去上下文。
- **改动方案**：
  1. `resolveScopedLocalRag` 在循环外一次性计算 `queryEmbedding` 并透传复用。
  2. 按决策 **D3** 实现条件触发式 Query 改写器（`src/services/qaQueryRewrite.ts` + 后端轻量命令）：
     - 触发条件：历史消息 ≥ 2 条，且当前问题较短（如 `< 24` 字符）或命中中英文指代/省略/比较词模式；
     - 执行约束：携带最近 2 轮问答摘要 + 当前问题，低温度（`0`）、禁思考、`maxOutputTokens: 120`、4 秒超时，失败自动静默回退原问句；
     - 可观测性：在侧边栏检索状态/上下文折叠区展示「已按上文改写检索词：…」，并在设置页提供开关（默认开启）。

### 2.4 笔记混合检索性能与排序修复
- **现状与根因**：`noteVectors.cjs:17-20` 对每篇笔记执行 1 次 KNN（N+1 问题）；`noteHybridSearch.cjs:18-39` 每次查询对全库笔记重复计算 2–3 次 SHA-256；`noteSearch.cjs:49-60` 按时间而非 `bm25` 排序并仅按空格 `AND` 切词。
- **改动方案**：
  1. `noteVectors.cjs` 改为单次分区 `vec0 MATCH` 批量检索。
  2. `noteHybridSearch.cjs` 直接比对已存 `content_hash` / `updated_at`，消除搜索期全量 SHA-256 重算。
  3. `noteSearch.cjs` 词法通道改按 `bm25(notes_fts)` 排序并复用 `ragQueryUtils.cjs` 的中英混合切词与短词 `LIKE` 兜底。

### 2.5 Batch 2 验收清单
- 新增一套**检索黄金回归测试集**（`tests/ragRetrievalQuality.test.mjs`）：覆盖双字中文词（`模型`/`收敛`/`误差`）、双字英文缩写（`RL`/`KL`/`3D`）、英文含停用词长问句、复杂多列表格查询、多篇跨文献检索去重与多样性配额、多轮指代追问改写。
- 性能基准：在 500 篇 / 10,000+ chunks 模拟库上，单次向量检索回表行数从 4,096 降至 `<= 256`，笔记 1,000 篇混合检索从 1,000 次 KNN 降至 1 次。

---

## 3. Batch 3（P1/P2）：内置 Prompt 体系化升级 + 侧边会话能力跃升

**目标**：重塑所有内置 Prompt 的学术深度与输出稳健性，补齐侧边会话日常最高频的交互能力，并完成会话存储从 `localStorage` 到 SQLite 的平稳迁移。

### 3.1 统一 Prompt 注册表与全面升级（决策 D2 / D5）
新建 `electron/backend/prompts/` 目录（如 `index.cjs`、`qaPrompt.cjs`、`summaryPrompt.cjs`、`translationPrompt.cjs`、`noteDistillPrompt.cjs`、`metadataPrompt.cjs`、`blockReparsePrompt.cjs`），收口目前散落在 `aiCommands.cjs` 和前端的硬编码 Prompt：

1. **QA Prompt（Markdown & HTML 视觉模式）**：
   - 明确科研阅读助手角色、严格证据边界（“仅依据提供上下文作答；若上下文未提及或数据缺失，必须明确说明‘当前检索片段未提及’，严禁凭记忆编造数值、基线或公式”）；
   - 要求区分“作者主张”与“实验/定量证据”，优先引用具体指标、数据集、消融条件与公式变量定义；
   - 统一采用 **`[S1]`**（对应上下文 `# Source [S1]`）作为证据标记，避免与论文参考文献 `[1]` 撞车；
   - HTML 视觉模式补齐同等反幻觉与 `[S1]` 约束；若保留 HTML 视觉模式，在 `buildSandboxHtml` 中安全内联本地 KaTeX 样式/预渲染（或在含复杂公式场景下自动约束走 Markdown 数学输出），并支持通过 `postMessage` 让 iframe 内 `[S1]` 徽章可点击跳转。
2. **论文摘要 / 概览 Prompt**：
   - 移除前端不用的冗余 `abstract` 字段（节省输出 token），明确定义剩余字段的边界与深度要求（`overview` 讲核心问题与贡献、`methodology` 讲关键技术路线与假设、`experimentSetup` 列出数据集/基线/指标、`keyFindings` 必须带具体定量结果、`limitations` 无明确说明时写“原文未显式讨论”而非空泛套话）；
   - 保留 `originalTitle` 与本地化标题分离，中文统一规范为 `Simplified Chinese`；
   - 请求前按模型 `contextWindow` 执行智能预算裁剪（优先保留标题、摘要、引言、方法、实验主表与结论，裁掉冗长参考文献与附录），杜绝长论文 HTTP 400；
   - 强化 JSON 解析容错（字段类型归一化 + LaTeX 单反斜杠容错修复），同步更新 `SUMMARY_PROMPT_VERSION` 并与注册表绑定。
3. **翻译 Prompt（单段 / 批量 / 标题）**：
   - 统一单段与批量翻译的系统规范，拆出专门的**标题翻译 Prompt**；
   - 批量 JSON 翻译显式提示转义 LaTeX 反斜杠并按供应商支持传递 `response_format`；
   - 注入当前论文标题作为领域语境，并开放**用户翻译术语表（Glossary）与领域风格规则**（决策 D5），同步修补 `translate_text_openai_compatible` 对 `requestsPerMinute` 的限速支持。
4. **笔记提炼（Note Distill）与元数据抽取 / 块重解析 Prompt**：
   - 笔记提炼输出改为接入 `src/shared/markdownToTiptap.cjs` 完整解析（支持粗体、斜体、公式、引用、表格），替换掉仅支持标题/列表的 `notePolishTextToNodes`；JSON 解析失败时友好报错而非将原始 JSON 写入笔记；支持按用户语言偏好输出（允许“英文摘录 → 中文笔记”）；
   - 元数据抽取补齐 `'bookSection'`、补充中文双语论文首页与 CNKI 页眉（收稿日期/基金/中图分类号）抗干扰规则、显式设低 `temperature: 0.1`；
   - 块重解析透传 `blockType`，将 `customPrompt` 放回受分隔的 `user` 消息区，去重前后端 sanitizer 并补全未闭合 `<think>` 清洗。
5. **安全扩展口（决策 D5）**：
   - 设置页新增：① 翻译术语表与风格规则；② QA / 摘要「补充指令（Additional Instructions）」（拼在核心系统契约之后）；③ 侧边会话自定义快捷模板（内置 `/methods`、`/limitations`、`/derive`、`/compare`、`/critique`，支持增删改）。

### 3.2 侧边会话高频交互与多模态补齐
1. **思考过程（`reasoning_content`）流式折叠展示**：
   - 打通 `utils.cjs:pickStreamThinkingDelta` → `aiCommands.cjs` SSE 事件 → `useReaderQaStore` → `ChatMessageRow` 可折叠「思考过程」组件（默认流式期间展开/实时更新耗时，正文开始输出后可自动折起）。
2. **对话控制补齐**：
   - 每条消息补齐：**重试 / 重新生成（Regenerate）**、**编辑并重发（Edit & Resend）**、**删除单轮**、**代码块一键复制**；
   - 会话管理补齐：**重命名**、**时间与消息数展示**、**删除二次确认**、**按会话保留草稿**、**整段对话导出为 Markdown / 笔记**；
   - 修复紧凑模式下 `ReasoningEffortPicker` 在工具栏与 `+` 菜单重复显示的问题。
3. **富上下文注入与“问图表/问公式”链路**：
   - 聊天输入框支持 **`Ctrl+V` 粘贴图片** 与 **拖拽文件**；补齐 `supportsVision` 检查与图片体积上限提示；
   - 在 MinerU 图片/表格/公式块工具栏与 PDF 框选浮条增加「向 AI 提问此图/表/公式」，复用 `getPdfBlockCropDataUrl` 将高清切片 + 块文本直接注入聊天附件并自动展开侧栏聚焦输入框；
   - 划词菜单「加入问答」自动展开/切换至 Chat 面板、聚焦输入框，并保留来源 `blockId` 与页码元信息；
   - 补齐轻量确定性快捷指令（`@page N`、`@refs`、`@notes`、`@annotations`），直接读取对应页文本、参考文献或当前论文关联笔记/批注注入上下文；
   - 选定文献弹窗升级为带搜索框、分类筛选、索引状态徽章与全选/清空的可控 Popover（替换原生 `<details>`）。
4. **证据预览、保存笔记与浮窗体验修复**：
   - 内联 `[S1]` / `[1]` 增加悬停预览浮卡；跨文献引用支持「在新标签页打开并跳转」；
   - 「存为笔记」兼容 `[S1]` 转为可点击 `noteAnchorLink`、支持「追加到当前笔记」、流式期间保存正确读取最新 citations；
   - **修复浮窗脱离卸载右侧边栏**：`Reader.tsx` 脱离聊天后仅隐藏侧栏内的 Chat 面板，保留活动栏与 Notes/Translate/Info 抽屉不卸载，同时解绑 `notePaperCandidates` 对 `!readerAssistantDetached` 的门控，记住浮窗尺寸位置并缩小合理默认尺寸（如 `760×680`），修复 `RagChunkContextPreview` 层级遮挡。

### 3.3 会话持久化迁入 SQLite（决策 D4）
- **现状与根因**：`paperHistory.ts` 将所有论文 QA 会话存入 5–10 MB 配额的 `localStorage`，满额触发 `evictOldestHistoryEntries` 静默删除 50% 旧论文记录；且跨文献会话被迫挂在单篇 `workspaceId` 下。
- **改动方案**：
  1. 在主进程 SQLite 新增 `qa_sessions` 与 `qa_messages` 表（遵循 `AGENTS.md` 红线：UPSERT 写入、避免 `INSERT OR REPLACE` 误删关联数据），支持 `scope_type`（`paper` / `global`）与全文搜索，并纳入 `.pqbackup` 数据库快照备份。
  2. 应用启动/首次访问时执行幂等的一次性 `localStorage → SQLite` 静默迁移，保留一个版本的只读兜底。
  3. 仅留轻量阅读位置等瞬态 UI 状态在 `localStorage`（或一并规范限额），彻底消除配额溢出误删风险。

### 3.4 Batch 3 验收清单
- 自动化单测：Prompt 注册表契约测试（各角色输出格式与解析器闭环）、`[S1]`/老 `[1]`/代码块/公式混合解析单测、思考流事件单测、`localStorage → SQLite` 迁移幂等测试、浮窗脱离时 Notes 抽屉存活测试。
- 实机验证：DeepSeek-R1/推理模型可见实时折叠思考流；MinerU 图表块一键发送到多模态对话；重试/编辑重发正常；脱离浮窗同时编辑笔记不丢失；关闭重开应用后 SQLite 会话完整保留且可搜。

---

## 4. Batch 4（P0/P1/P2）：知识图谱修复、语义重构与科研增强

**目标**：清零图谱前端/后端已知 Bug，修正语义网络数学退化与引用匹配性能瓶颈，并将图谱从静态“关系毛球”升级为可分析、可联动问答的科研导航视图。

### 4.1 8 处明确 Bug 清零（可独立先行合并）
1. **Paper 节点补写 `doi`**（`knowledgeGraphCommands.cjs:880-901`），恢复 Inspector 展示与 DOI 搜索。
2. **修复超节点双击展开**（`KnowledgeGraphWorkspace.tsx:1424-1437`）：识别聚合态的 `category:<id>` 与 `cluster:__uncategorized__`，区分于普通 `dbltap` 聚焦，修正监听器依赖以支持 `canvas`↔`webgl` 切换；修复 `aggregateGraphByCategory` 聚合边类型不再全部硬编码为 `related_by_embedding`。
3. **修复图例按钮自锁**（`GraphToolbar.tsx:49, 68`）：按钮禁用判定改为读取过滤前的基础快照计数，关掉后可随时重新打开。
4. **修复切回工作区刷新取反**（`KnowledgeGraphWorkspace.tsx:1360-1366`）：改为 `!wasWorkspaceActiveRef.current && workspaceActive` 时触发刷新。
5. **修复增量边更新丢失样式字段**（`KnowledgeGraphWorkspace.tsx:756-765`）：增量更新走统一 `buildGraphElements` 边映射，保留 `curve`/`multiEdge`/`directional`/`annotation`；修复 `note_paper` 方向性与箭头着色。
6. **新建自定义关系自动开启可见性**（`KnowledgeGraphWorkspace.tsx:1087-1095`）：在 `custom_relation` 关闭的视图中新建关系时自动勾选显示；`listCustomRelations` 对历史超长字段改为截断告警而非抛错炸毁整图。
7. **修复局部径向布局中心**（`graphLayout.ts:165-178`）：按到 `localNodeId` 的 BFS 跳数分层（聚焦节点固定在中心环），而非按 `node.degree()`。
8. **消除无效重拉与视角重置**（`KnowledgeGraphWorkspace.tsx:563, 788, 797, 859`）：将 `debouncedSearch`（Spotlight 模式）、`applySearchHighlight`、`syncLod`、`preferences.forces` 移出全量 IPC / 元素重建 / `cy.fit()` 依赖数组；小图（如 `< 200` 节点）关闭 `hideEdgesOnViewport` 消除拖拽闪烁；修复 `graphLayoutFallback.ts` 缺失初始坐标与按类型力学配置；修正局部深度滑块上限（4）与中英文硬编码文案。

### 4.2 文档向量池化、ABTT 几何、引用匹配与缓存失效重构
1. **章节加权文档向量池化 & 去双键污染（`indexing.cjs` + `knowledgeGraphCommands.cjs`）**：
   - `rebuildDocumentVectors` 仅从主优先级来源（有 `mineru-markdown` 时不混入 `pdf-text`）池化，且按章节加权：Title/Abstract/Introduction/Methods/Conclusion 高权重，References/Acknowledgments/Appendix 降权或排除；
   - `knowledgeGraphCommands.cjs:1095-1098` 归一化每篇论文唯一文档键，杜绝 `paper.id` 与 `native-library:${paper.id}` 同时入图自连；
   - `semanticCoverage.indexed` 严格按当前生效的 `embeddingModelKey` 统计，避免换模型后覆盖率虚报。
2. **ABTT 几何与互近邻 kNN 数学修复（`retrieval.cjs:37-452`）**：
   - `normalizeVector` 增加 `1e-9` 范数 epsilon 保护；
   - 按文档数 $N$ 自适应主成分个数：$N < 12$ 时 `components = 0`，$12 \le N < 30$ 时最多 `1`，$N \ge 30$ 时 `2`，杜绝小样本秩塌缩；
   - 互近邻引入可配置最低中心化余弦门槛（默认 `>= 0.15`），双向权重取均值或调和均值而非 `Math.max`；
   - 分量桥接改为寻找跨分量真实最高相似度节点对，赋予 `isBridge: true` 与保底权重，防止被 LOD 和 `edgeBudget` 优先裁掉；
   - 突破 1,200 篇硬截断并优化算力：当 $d < N$ 时改为计算 $d \times d$ 协方差矩阵或随机化特征分解，避免 $O(N^2 d)$ 阻塞 Worker。
3. **引用匹配移除 48 条前截断 + 倒排索引提速（`knowledgeGraphCommands.cjs:319-453`）**：
   - 移除匹配本地论文前的 `MAX_REFERENCE_NODES_PER_PAPER = 48` 硬截断，全量扫描引用列表以恢复综述论文完整互引网络；
   - 修复 DOI 提取优先级（非 DOI URL 不阻断正文正则提取，兼容末尾含 `)` 的 DOI）；
   - 将 $O(P^2 R)$ 主线程线性 `.includes()` 替换为**规范化标题 token 倒排索引 + 候选集精确/长度比/年份校验**，同时消除误匹配（原论文 vs Survey/Corrigendum）与主线程卡顿。
4. **缓存失效闭环**：
   - 在文库、笔记、RAG 写入主进程命令中主动调用 `graphSnapshotCache.invalidate()`（不再单靠 Windows NTFS `-wal` `mtime`）；
   - `documentGeometryCache` 键补入文档集合指纹与 DB 标识，杜绝不同子集撞缓存；`noteStore.listAllNotes()` 替换 `limit: 5000` 静默截断；清理 legacy v1 布局坐标缓存污染。

### 4.3 真实社区发现与科研联动能力
1. **真实社区发现 + 自动簇命名**：引入轻量图聚类（Louvain 算法，可零重依赖手写或引入 `graphology-communities-louvain`），让「按聚类着色」真正反映语义/引文社区，并为每个簇自动提取高频关键词/代表论文作为簇标签。
2. **Inspector 导航与语义边可解释性**：接线 `GraphInspector` 的 `onSelectNode` 支持一键跳邻节点；语义边面板展示**共享标签/共同引文/最相似主题词或代表段**，不再只有一个裸数字；补全多维分面筛选（年份滑块、分类、标签、阅读进度、RAG 状态、相似度门槛）并更新过时的 `YEAR_BANDS`。
3. **打通图谱 → AI 问答 / 笔记 / MCP**：
   - 支持框选或点击某个社区簇/局部邻域，一键触发「基于这 N 篇文献发起侧边问答」或「生成主题阅读清单笔记」；
   - 规划统一 `NotesGraphView` 笔记健康度（孤立/断链/无标签/陈旧）进主图谱的笔记视角；
   - 在 MCP 新增只读图谱工具（如 `get_paper_graph_neighbors`），让外部 Agent 也能直接利用本地互引、语义近邻与用户自定义关系。

### 4.4 Batch 4 验收清单
- 自动化单测：ABTT 在 $N=2, 3, 4, 10, 50$ 无 NaN/噪声放大；引用匹配支持 150 条参考文献综述与复杂 DOI、不误连 Survey；倒排索引在 1,500 篇规模下耗时 `< 100ms`；Louvain 聚类稳定输出社区 ID；8 处前端 Bug 全部具备回归用例。
- 实机验证：按 DOI 搜索命中；双击聚合分类可展开；图例关闭再打开正常；切到文库改分类后切回图谱自动更新；聚焦论文处于径向中心；选中一个社区簇一键带入多文献问答。

---

## 5. 工程红线与回归护栏

执行上述全部批次时，严格遵守项目 `AGENTS.md` 与架构红线：
1. **数据库写入**：所有元数据、会话表、RAG 表写入一律使用 `ON CONFLICT (...) DO UPDATE`（UPSERT），严禁 `INSERT OR REPLACE` 触发 `ON DELETE CASCADE` 误删关联表。
2. **备份与安全**：新增 SQLite 表（如 `qa_sessions` / `qa_messages`）必须兼容 `.pqbackup` 快照导出/导入与路径重映射；绝不提交 API Key、PDF、解析产物、本地 SQLite 或未跟踪的 `scripts/` 资产。
3. **MCP 兼容与并行写护栏**：新增或调整 MCP 检索/图谱工具后同步执行 `npm run skills:sync` 与 `npm run mcp:doctor` 校验工具数与文档一致性；保持 `PAPERQUAY_MCP_WRITE=off` 与并发写版本检查不被破坏。
4. **每批验收门禁**：每批改动结束必须通过 `npm run build`（含全套 `tsc --noEmit`）与 `npm test`，并在 `docs/changes/` 留存可追踪的变更记录，同时回写本计划头部状态。

---

## 6. 建议的启动方式

确认决策项 **D1–D5** 后，立即按以下节奏启动：
1. 基于 `main` 新建分支 `fix/p0-rag-llm-sidechat-bugs`，先落地 **Batch 1（P0 止血包）**；
2. 跑通 `npm run check` 并完成实机复核后合并；
3. 随后依次推进 **Batch 2 → Batch 3 → Batch 4**，每批结束更新本计划文档头部状态与对应 `docs/changes/` 记录。
