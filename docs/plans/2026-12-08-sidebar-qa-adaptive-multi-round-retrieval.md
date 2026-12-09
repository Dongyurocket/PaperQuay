# 侧边栏问答自适应多轮检索（Adaptive Multi-Round Retrieval）可行性评估与实施计划

- 日期：2026-12-08（已同步至 `v0.6.0` 基线与源码复核）
- 状态：**拟实施（待确认关键设计决策 D1–D6）**
- 代码基线：`main` `283becc`（`v0.6.0`；当前问答 Prompt `qa-prompt-v2`，RAG 抽取器 `mineru-chunks-v6`）
- 工作区说明：另案 [2026-12-08-fffd-recovery-inline-spacing-and-cleaning-v2.md](2026-12-08-fffd-recovery-inline-spacing-and-cleaning-v2.md) 已于 `9a6ec41` 合入并随 `v0.6.0`（`283becc`）发布；当前工作区除本计划文档外保持干净，可直接基于 `main`（`283becc`）切出或分批实施。
- 关联文档：
  - [侧边栏问答：检索与回答流程](../architecture/sidebar-qa-flow.md)
  - [MCP、Skills 与外部 Agent 调用流程](../architecture/mcp-agent-flow.md)
  - [外部 Agent 优先工作流实施计划（2026-11-19）](2026-11-19-external-agent-first-workflow.md)
  - [UI 设计系统](../ui-design-system.md)

---

## 0. 执行摘要与可行性结论

### 0.1 结论：**完全可行，且工程复用度高（约 70% 底层能力已就绪）**

将 PaperQuay 阅读器侧边问答（`AssistantSidebar` 及脱离浮动窗口）从现行的**“单轮前置检索 → 一次性拼装上下文 → 单次流式生成”**升级为**“大模型思考判断 → 按需多轮调用只读工具检索 → 统一证据池 `[Sn]` 编号 → 流式作答”**，在当前代码基线上**无需重写底层检索、无需引入第三方 Agent 框架、无需破坏性 SQLite 迁移**，可平滑增量落地。

| 能力层 | 现状复用基础 | 精确代码位置 | 缺口规模 |
| :--- | :--- | :--- | :--- |
| **LLM 双协议 Tool-Calling** | Chat Completions 与 Responses API 的 `tools`、`tool_choice`、`role: 'tool'`、`function_call` 流式归并、`pickToolCalls()`、`readOpenAiStreamResponse()`（含 `onEvent` / `usage` / `reasoning_content` 归并）**已全部存在** | `electron/backend/utils.cjs:244-329, 380-544, 651-681, 721-782, 809-882, 910-958, 1212-1279, 1441-1597` | **小**（需补 `reasoning_content` 回传、分片函数名拼接、`id` 兜底、Responses `reasoning` 原始项归并修复与 400 自动降级） |
| **混合检索与多篇过滤** | `ragStore`（独立 worker 线程）已支持 `documentKeys[]`、`excludedDocumentKeys`、向量 KNN + FTS5 trigram + `exact` + RRF（`k=60`）、邻接切片 `getChunkContext()`；`electron/shared/ragSearch.cjs` 与 `src/shared/ragQueryUtils.cjs`（含 `v0.6.0` C7 连字符/断词/PUA 清洗）已就绪 | `electron/backend/rag/retrieval.cjs:922-1015, 1017`；`electron/shared/ragSearch.cjs:240, 327`；`src/shared/ragQueryUtils.cjs`；`electron/backend.cjs:128-130`；`electron/backend/aiCommands.cjs:299-321` | **小**（需补纯 `keyword` 无嵌入直查分支与 `AbortSignal` 穿透） |
| **结构化只读学术工具** | 大纲、按页读正文、参考文献、批注、图表、元数据检索、笔记检索、图谱邻域已在 `PaperQuayKnowledgeService` 实现（`v0.6.0` 已在 `collectMineruOutline` 与 `locateMineruFigureBlock` 自动叠加 `pdfjs-repair-patch.json` 修复补丁） | `electron/mcp/knowledgeMcpService.cjs:295, 585, 768, 878, 1243, 1325, 1407, 1843, 2169, 2413, 2543, 3329` | **中**（需封装统一只读适配器、强制范围白名单、补非入库文献回退） |
| **流式状态与会话持久化** | `readerQaStreamStore` 已按 `(sessionId, messageId)` 局部订阅；`qa_messages` 已有 `qa_context_json`、`citations_json`、`thinking` 列 | `src/features/reader/readerAssistantSidebarProps.ts:502`；`electron/backend/qaSessionStore.cjs:112-128` | **小**（增量扩展 JSON 字段与 SSE 事件种类，零表结构破坏） |
| **引用徽章与存为笔记** | `[S1]` 注入（跳过代码与 LaTeX）、悬停预览、跨文献跳转、HTML 沙盒 `postMessage`、转 `noteAnchorLink` 均已完备 | `src/features/reader/readerQaCitations.ts`；`src/features/reader/assistantSidebarChat.tsx:1048-1200`；`src/features/reader/readerQaNote.ts:18-43` | **小**（主进程维护单调递增 `[Sn]` 证据池并实时推送即可无缝兼容） |

### 0.2 与“外部 Agent 优先”架构定位的边界对照

2026-11-19 的 [外部 Agent 优先工作流实施计划](2026-11-19-external-agent-first-workflow.md) 明确退役了独立重型 `AgentWorkspace`，原则是**“不再在应用内建立第二套重型 Agent 运行时”**。本方案严格遵守该产品边界，定位为**侧边问答内的有界只读检索增强（Agentic RAG）**：

| 维度 | 已退役的独立 Agent 工作区（不恢复） | 本方案：侧边问答自适应多轮检索 |
| :--- | :--- | :--- |
| **UI 入口** | 独立顶层 `AgentWorkspace` 标签页与任务中心条目 | 仅保留在现有 `AssistantSidebar`（及脱离浮窗）内，无新顶层页面 |
| **工具权限** | 读写混合（可改文献、写笔记、建 AI 图谱关系） | **100% 只读**；所有写操作仍严格归属外部 Agent（via MCP）或用户手工操作 |
| **模型与配置** | 独立 `agentModelPresetId` 与 `agent` 角色参数 | 复用现有 QA 模型预设与标签页选择器，不恢复独立 Agent 角色 |
| **记忆与运行库** | `agent-memory` 目录、`agent_runs` / `agent_run_events` 断点续跑 | 无长期记忆、无断点续跑；仅在 `qa_messages.qa_context_json` 记录轻态检索轨迹 |
| **默认与回退** | 独立运行时不可回退 | 与现行单轮检索共存，一键切换；模型不支持 `tools` 时自动回退单轮 |

---

## 1. 现状诊断：为什么现有单轮 RAG 不够用

当前侧边问答（`src/features/reader/hooks/useReaderQa.ts:470-633, 1553-1682`）是**线性单轮流水线**：

1. 解析 `@page` / `@refs` / `@notes` / `@annotations` 确定性指令（`src/features/reader/readerQaCommands.ts`）；
2. 多轮短问/指代时，条件触发一次轻量 Query 改写（`src/services/qaQueryRewrite.ts:53-78`，4s 超时、120 output tokens）；
3. 执行**唯一一次** `resolveLocalRag()` 或 `resolveScopedLocalRag()`（默认 `localRagTopK = 6`），用 `buildRagContextText()` 做固定规则邻接扩展与公式/文献编号补全；
4. 拼装单条 `user` 上下文消息，调用 `ask_document_openai_compatible_stream`（`electron/backend/aiCommands.cjs:665-730`），模型**在看到证据之后没有任何补查手段**。

这在以下 **4 类高频学术阅读场景**中存在结构性天花板：

| 场景 | 典型提问 | 现行单轮 RAG 失败原因 | 多轮检索如何解决 |
| :--- | :--- | :--- | :--- |
| **多跳推导与跨节核对** | “式 (12) 中的边界条件与表 3 的风洞实验工况是否一致？” | 一次 top-6 往往只命中式 (12) 或表 3 之一；公式补全只查前 4 条种子中的显式公式编号，无法追查变量定义章节或实验设置表 | 模型先看目录/首轮种子 → 发现缺表 3 与变量定义 → 并行调用 `search_evidence` + `read_paper_pages` 补全后再比对 |
| **中英术语/别名错配** | 用中文俗称问英文论文缩写，或原文采用作者自定义符号 | 单次向量+FTS 若首词偏离，直接返回低相关片段，模型只能回答“当前检索片段未提及” | 模型发现首轮命中弱或术语不同 → 读取相关片段中的原文术语 → 换用精确英文/符号词二次检索 |
| **长文定位与结构浏览** | “附录里怎么证明定理 2？局限性小节提到哪些失效条件？” | 缺少全篇章节地图，纯语义检索容易把正文“引言概述”误当“附录证明” | 先调用 `get_paper_outline` 拿到精确页码 → 再调用 `read_paper_pages` 顺序精读关键 1–3 页 |
| **多篇/全库交叉对比** | “对比这 5 篇倾转旋翼论文在悬停下载载荷估算上的假设差异” | `library` 模式只用**一个全局 top-6** 且不做邻接扩展（`sidebar-qa-flow.md:182`），证据严重不足且易漏篇 | 先 `list_scope_papers` 锁定候选篇 → 逐篇定向 `search_evidence` 提取假设与数值 → 缺细节时 `expand_chunk_context` |

---

## 2. 架构方案对比与选型

参考开源学术问答与 Agentic RAG 主流实践（CRAG / Self-RAG 判别改写环 vs 原生 Function-Calling ReAct 环 vs 混合首轮种子+按需钻取），对比如下：

| 方案 | 核心机制 | 优点 | 缺点 | 适用性判断 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A：固定 CRAG 改写环** | Retrieve → LLM 判别充分性/改写 → Retrieve → Answer | 不依赖模型原生 `tools` 能力 | 只能“换词再搜”，无法看目录/按页精读/查文献/看图；简单问题也固定多付 1 次 LLM RTT | 不推荐作为主架构 |
| **方案 B：纯按需 Tool Loop** | 提问时不预检索，完全由模型通过 `tool_calls` 发起 1–N 轮检索 | 架构最纯粹；对无需检索的纯对话/纯摘录问题零检索开销 | 几乎所有文献问题**至少需要 2 次 LLM 往返**，简单问题的首字延迟（TTFT）明显上升 | 可作为高级选项（`pure-on-demand`） |
| **方案 C（推荐）：轻量引导 + 可选首轮种子 + 主进程有界只读 Tool Loop + 自动降级** | 首轮注入紧凑元信息（单篇附二级目录）+ 选中摘录 + `@` 指令 + 可选轻量首轮种子证据；模型思考后**够用直接答（1 次 LLM）**，不够用自主发起并行只读 `tool_calls`（最多 `maxRounds` 轮）；端点不支持 `tools` 时自动降级单轮 | 简单问题 **1 次 LLM 往返**（延迟接近现行）；复杂问题具备完整多跳规划与多粒度精读能力；全网关安全降级 | 需要设计 `EvidenceRegistry` 去重编号、中间文本隔离与首轮种子比例控制 | **推荐作为主方案** |

### 2.1 目标架构总览（方案 C）

```mermaid
flowchart TD
  U["用户在侧边栏 / 浮窗提问"] --> PRE["前端 useReaderQa 前置检查与指令解析"]
  PRE --> MODE{"检索模式判定"}
  MODE -->|"RAG 关闭 / 文献被排除 / 无索引回退"| FULL["现行全文直答路径 (无工具)"]
  MODE -->|"single (快速单轮)"| SINGLE["现行单轮 RAG (含条件 query 改写)"]
  MODE -->|"adaptive (智能多轮)"| PREP["准备范围索引与上下文快照\ncurrent/selected 复用现有懒建索引\nlibrary 只读已就绪索引"]
  PREP --> SEED["Round-0 轻量引导包\n元信息 + 二级大纲 + 摘录 + @指令\n+ 可选浅检索种子 (S1..Sk)"]
  SEED --> IPC["IPC: ask_document_openai_compatible_stream\n(携带 adaptiveRetrieval 配置与范围白名单)"]

  subgraph MAIN["Electron 主进程: qaAgenticLoop.cjs"]
    REG["EvidenceRegistry\n单调递增分配 S1..Sn 与跨轮去重"]
    LLM["流式调用 openAiChat (含只读 tools)\nChat Completions / Responses 双协议"]
    CHK{"响应解析结果"}
    ERR400{"是否 tools 不支持 400?"}
    FALL["自动降级: 去掉 tools 单轮回答\n标记 fallbackReason"]
    TOOL["qaRetrievalToolbox.cjs\n严格校验 scope 白名单与 ragEnabled"]
    GUARD{"护栏检查\n轮次 / 调用数 / 证据预算 / 超时 / 零新增"}
    FORCE["强制收口轮: tool_choice = none\n基于已有 S1..Sn 输出最终回答"]
    DONE["输出最终回答 + retrievalTrace + citations"]

    SEED -.-> REG
    REG --> LLM
    LLM -->|"HTTP 400/422"| ERR400
    ERR400 -->|"是"| FALL
    ERR400 -->|"否"| FAIL["抛出错误并通知渲染层"]
    LLM --> CHK
    CHK -->|"含 tool_calls"| GUARD
    GUARD -->|"允许继续"| TOOL
    TOOL -->|"新片段登记 S(k+1)..Sm"| REG
    GUARD -->|"触发上限 / 连续零新增"| FORCE
    FORCE --> DONE
    CHK -->|"无 tool_calls (终答)"| DONE
    FALL --> DONE
  end

  IPC --> MAIN
  MAIN -->|"paperquay://qa-stream\nthinking_delta / tool_step / citations_snapshot / delta / done"| STREAM["readerQaStreamStore\n局部刷新当前气泡"]
  STREAM --> UI["RetrievalTraceBlock (可折叠检索轨迹)\n+ ThinkingProcessBlock\n+ Markdown / HTML 沙盒 [Sn] 徽章"]
  DONE --> DB["SQLite qa_messages 落盘\n复用 qa_context_json + citations_json"]
```

### 2.2 典型多轮问答时序图

```mermaid
sequenceDiagram
  participant User as 用户 / Chat UI
  participant Hook as useReaderQa (Renderer)
  participant Loop as qaAgenticLoop (Main)
  participant Box as qaRetrievalToolbox + ragWorker
  participant Model as OpenAI 兼容 LLM

  User->>Hook: 提问 "式(12)边界条件与表3工况是否一致?"
  Hook->>Hook: 确保当前文献索引就绪 + 计算预算 + 拉取 Round-0 种子 [S1..S4]
  Hook->>Loop: invoke ask_document_openai_compatible_stream (adaptive)
  Loop-->>Hook: citations_snapshot ([S1..S4])

  Note over Loop,Model: Round 1 (思考 + 判断)
  Loop->>Model: stream(system, history, outline + [S1..S4], tools)
  Model-->>Loop: thinking_delta ("S2 有式(12)，但缺少表3工况...")
  Loop-->>Hook: thinking_delta (round=1)
  Model-->>Loop: tool_calls: search_evidence("Table 3 wind tunnel"), expand_chunk_context("S2")
  Loop-->>Hook: step_start (round=1, 2 tools)

  par 并行只读检索
    Loop->>Box: search_evidence("Table 3 wind tunnel")
    Loop->>Box: expand_chunk_context("S2", before=1, after=2)
  end
  Box-->>Loop: 返回新证据，登记为 [S5..S7] (已去重)
  Loop-->>Hook: step_done (round=1, +3 citations)
  Loop-->>Hook: citations_snapshot ([S1..S7])

  Note over Loop,Model: Round 2 (充分 -> 流式终答)
  Loop->>Model: stream(messages + assistant(tool_calls, reasoning_content) + tool([S5..S7]))
  Model-->>Loop: thinking_delta ("证据已齐，开始逐项对比")
  Loop-->>Hook: thinking_delta (round=2)
  Model-->>Loop: text delta ("结论：不完全一致 [S2, S5]...")
  Loop-->>Hook: delta ("结论：不完全一致 [S2, S5]...")
  Loop-->>Hook: done (retrievalTrace, finalCitations, usage)
  Hook->>User: 折叠检索轨迹条 + 渲染可点击 [S2] [S5] + 落盘 SQLite
```

---

## 3. 核心设计详解

### 3.1 检索模式与触发策略

保留现有三档范围 `qaScopeMode`（`current` / `selected` / `library`）正交不变，新增**检索策略 `qaRetrievalMode`**：

- **`single`（快速单轮）**：完全沿用 `v0.6.0` 逻辑（含 `qaQueryRewrite` 条件改写）。
- **`adaptive`（智能多轮）**：
  - **禁用前置独立 Query 改写**（`qa_rewrite_query_openai_compatible`），避免多花 1 次 4s 超时的弱改写请求——多轮模式下模型直接结合最近 12 条对话历史构造精准检索词。
  - **RAG 关闭 / 文献 `ragEnabled === false` / 全文回退**时，不启用工具循环，直接走现行全文回答（避免把已移出知识库的文献重新检索回来）。
  - **无 Embedding 配置时的惊喜收益**：
    - `single` 模式下无 Embedding 只能退全文（多文献直接报错）；
    - `adaptive` 模式下若存在已建 FTS 块或有效 MinerU 结构块，**可支持纯 `keyword` + `outline` + `read_paper_pages` 降级检索**（明确标记 `retrievalMode: 'keyword'` 与提示），作为可选增强。首版仍默认与现有 Embedding 门控保持一致，降低理解成本。

**Round-0 轻量引导包构成**：

| 范围 | Round-0 注入内容 | 估计 Token 占用 | 目的 |
| :--- | :--- | :--- | :--- |
| `current` | 标题/作者/年份/总页数 + 二级章节大纲（最多 30 节，含页码）+ 选中摘录 + `@` 显式指令 + **浅检索种子 `topK = min(4, localRagTopK)`** | ~1,200–2,600 | 简单问题直接 1 轮作答；复杂问题立即可见全篇地图，少走 1 轮 `get_paper_outline` |
| `selected` | 选中文献清单（短编号 `P1..Pm` + `paperId` + 标题 + 年份 + 就绪状态）+ 跳过文献清单 + 每篇 `topK = 2`（总计 ≤ 8 条）种子 | ~1,500–3,200 | 模型一眼看清有哪些论文可查，避免盲搜 |
| `library` | 文库已就绪篇数/总篇数 + 全局 `topK = min(6, localRagTopK)` 种子（附 `paperId`/标题/页码） | ~1,500–2,800 | 宽问题先有锚点，再由 `list_scope_papers` + `search_evidence` 逐篇深挖 |

> 若用户问题附带了长选中摘录或 `@page` 显式指令，或问题极短（如“把上面翻译成英文”），模型可在 Round 1 直接基于已有内容输出终答，**不触发任何额外检索**。

### 3.2 只读工具集契约（克制、正交、短句柄）

**不直接暴露 MCP 全部 21 个只读工具**——过多工具既挤占系统提示词，又会显著降低中等模型的工具选择准确率。按两期划分，共 **6 个核心工具 + 3 个可选扩展工具**，全部具备严格只读语义：

#### 核心工具集（MVP / Batch 1–2）

| 工具名 | 适用范围 | 核心参数 | 返回上限 / 截断 | 底层复用 |
| :--- | :--- | :--- | :--- | :--- |
| `search_evidence` | `current` / `selected` / `library` | `query: string`、`mode?: 'hybrid' \| 'keyword'`、`paperRefs?: string[]`、`limit?: 1..10`（默认 `5`） | 最多 `10` 条；总文本 `≤ 2,500 tokens`；每条带 `[Sn]`、页码、章节、通道与 `alreadySeen` | `ragStore.retrieveDocumentChunks()`（worker 线程）+ 复用 `electron/shared/ragSearch.cjs`（`searchFtsChunks` / `searchExactSignalChunks`）与 `src/shared/ragQueryUtils.cjs`（含 `v0.6.0` C7 查询规范化）实现纯 `keyword` 直查 |
| `get_paper_outline` | `current` / `selected` / `library` | `paperRef?: string`（`current` 可省略）、`maxDepth?: 1..4`（默认 `3`） | 最多 `80` 节；返回 `title`、`level`、`pageNumber` | `knowledgeMcpService.getPaperOutline()`（已自动叠加 `v0.6.0` `pdfjs-repair-patch.json` 与 `parseEdits`）+ 非入库文献 `effectiveBlocks` 兜底 |
| `read_paper_pages` | `current` / `selected` / `library` | `paperRef?: string`、`pageStart: int>=1`、`pageEnd?: int>=1`、`sourceType?: 'auto' \| 'mineru-markdown' \| 'pdf-text'` | **单次最多 3 页**（防模型一次吞 20 页爆窗）；总文本 `≤ 2,800 tokens`；分配/复用 `[Sn]` | `readPaperContent()` 逻辑 / `rag_chunks` 按 `page_index` 顺序读 |
| `expand_chunk_context` | `current` / `selected` / `library` | **`citationId: string`（如 `"S2"`）**、`before?: 0..4`（默认 `2`）、`after?: 0..4`（默认 `2`） | `≤ 1,800 tokens`；返回前后邻接切片并登记/复用 `[Sn]` | `ragStore.getChunkContext()`（`aiCommands.cjs:316-321`） |
| `lookup_references` | `current` / `selected` / `library` | `paperRef?: string`、`query?: string`（编号 `[18]` / 作者 / 关键词）、`limit?: 1..15`（默认 `8`） | 最多 `15` 条；标出 `inLibrary` 及是否在当前 scope 内（`inScopePaperRef`） | `knowledgeMcpService.listPaperReferences()` + 内存块兜底 |
| `list_scope_papers` | 仅 `selected` / `library` | `query?: string`、`author?: string`、`yearFrom?: int`、`yearTo?: int`、`categoryId?: string`、`limit?: 1..15`（默认 `8`） | 最多 `15` 篇；返回 `paperRef`、`title`、`year`、`firstAuthor`、`ragReady` | `selected` 在内存白名单过滤；`library` 复用 `searchPapers()` 并过滤 `ragEnabled !== false` |

> **关键防幻觉设计 — 短句柄映射**：
> - `expand_chunk_context` 接受 `"S2"` 而不是冗长的 `(documentKey, sourceType, chunkId)`，由主进程 `EvidenceRegistry` 反查真实键；
> - `paperRef` 在工具输入中同时接受短编号 `"P1"`（由主进程映射表分配）或真实 `paperId`，**大幅降低模型拼错 UUID 导致工具报错的概率**。

#### 扩展工具集（Batch 4 按需开启）

| 工具名 | 适用范围 | 开关 / 约束 | 底层复用 |
| :--- | :--- | :--- | :--- |
| `read_paper_figure` | 全范围 | 默认仅返回**图注 + 表格 Markdown + 元数据**；仅当 `preset.supportsVision === true` 且显式允许看图时，附带压缩图片（单问最多 **2 张**，单张 ≤ 8 MiB，以紧随 `role: 'tool'` 的合成 `user` 消息注入 `image_url`/`input_image`，兼容不支持 `tool` 内嵌图片的网关） | `knowledgeMcpService.readPaperFigure()` |
| `search_notes_and_annotations` | 全范围 | **默认关闭**（由设置项或 `@notes`/`@annotations` 触发），防止模型将用户个人草稿误当作论文原始实验结论；返回明确标注 `[NOTE]` / `[ANN]` 区分于论文证据 `[Sn]` | `searchNotes()` + `listAnnotations()` |
| `get_paper_graph_neighbors` | 仅 `library` | 顺着本地互引、语义近邻（ABTT）、人工 `custom_relation` 发现关联文献，严格过滤 `ragEnabled === false` | `knowledgeMcpService.getPaperGraphNeighbors()` |

#### 范围权限强校验（防越权 / 防 Prompt 注入）

工具参数由模型生成，属于**不可信输入**。`qaRetrievalToolbox` 必须在主进程强制执行：

- `current`：`allowedDocumentKeys = { currentDocumentKey }`；任何指向其他文献的 `paperRef` 直接返回 `{ error: 'SCOPE_DENIED', message: '当前会话仅允许检索当前文献。' }`；
- `selected`：`allowedDocumentKeys` 严格等于 `qaScopePaperIds` 中**未排除**的文献集合（兼容裸 ID 与 `native-library:` 前缀）；
- `library`：排除所有 `store.listRagDisabledPaperIds()`，并在每次检索前后沿用 `aiCommands.cjs:299-314` 的 **3 次 `excludedRagKeys()` 重检**，防止检索中途用户移出文献造成越权泄露。

### 3.3 统一证据池 `EvidenceRegistry` 与 `[Sn]` 单调编号协议

为保证与现有 `readerQaCitations.ts`、`assistantSidebarChat.tsx`、`HtmlAnswerPreview`（iframe `postMessage`）和 `readerQaNote.ts`（`paperquay://anchor/<id>`）**100% 兼容**：

1. **去重键**：
   - 正文/表格/公式切片：`${canonicalDocKey}::${sourceType}::${chunkId}`（与 `sidebar-qa-flow.md:160` 一致）；
   - 图表块（Batch 4）：`figure::${canonicalDocKey}::${blockId}`；
2. **单调递增编号**：
   - Round-0 种子依次登记为 `S1..Sk`；
   - Round 1..N 工具返回的**新**切片依次追加为 `S(k+1)..Sm`，永不重排、永不复用旧号；
   - 重复命中同一去重键时，复用已有编号（如 `S2`），在工具返回 JSON 中仅回传 `{ citationId: "S2", alreadySeen: true, pageNumber, snippetPreview }` 而不重复粘贴全文，显著节省 token。
3. **非正文辅助证据隔离**：
   - 现有 `DocumentChatCitation.sourceType` 类型为 `'mineru-markdown' | 'pdf-text'`（`src/types/reader.ts:566`），且 `readerQaNote.ts:35` 按 `pdf-text ? 'pdf' : 'blocks'` 生成锚点。
   - **MVP 阶段**：只有真实定位到文献分块的证据才分配 `[Sn]` 并写入 `citations`；`get_paper_outline` / `list_scope_papers` / `lookup_references` 返回结构化元数据（如 `Ref [18]`），不污染 `citations` 数组，避免点击徽章定位异常或生成无效笔记锚点。
   - **Batch 4**：若开放 `search_notes_and_annotations`，使用独立标记 `[N1]` 或先扩展 `DocumentChatCitation` 与 `readerQaNote.ts` 的分支处理后再上线。
4. **引用裁剪规则（可选优化，见决策 D5）**：
   - 保留完整 `citations` 列表供 `[Sn]` 映射；消息底部胶囊区若证据超过 12 条，默认优先展示**正文中实际被引用到的 `[Sn]`**，其余折叠在“+ N 条已检索未直接引用”展开按钮内，避免窄侧栏被几十个徽章撑爆。

### 3.4 主进程编排循环与流式协议扩展

新建主进程模块 `electron/backend/qaAgenticLoop.cjs`，由 `aiCommands.cjs` 的 `ask_document_openai_compatible_stream` 在 `options.adaptiveRetrieval?.enabled === true` 时路由进入（保持**单一 IPC 命令名与单一取消命令 `ask_document_openai_compatible_stream_cancel`**，无需扩张 IPC 允许列表）。

#### `paperquay://qa-stream` 增量事件协议（向后兼容）

现有 `QaStreamEventPayload`（`src/services/qa.ts:10-15`）包含 `delta | thinking_delta | done | error`。新增 4 个可选事件 `kind`：

| `kind` | 载荷字段 | 触发时机与 UI 行为 |
| :--- | :--- | :--- |
| `round_start` | `round`, `maxRounds` | 新一轮 LLM 推理开始；若存在上一轮 `thinking`，追加轮次分隔标记 |
| `tool_step` | `step: QaRetrievalStep`（`id`, `round`, `tool`, `status: 'running' \| 'done' \| 'error' \| 'duplicate'`, `summary`, `hitCount`, `newCitationIds`, `durationMs`, `error?`） | 工具开始执行 / 完成时推送；实时驱动 `RetrievalTraceBlock` 胶囊更新 |
| `citations_snapshot` | `citations: DocumentChatCitation[]`, `qaContextPatch` | 每轮新增证据登记后推送；更新 `readerQaStreamStore.meta.citations`，确保终答中的 `[S7]` 流式出现即能点击 |
| `draft_text_to_step` | `round`, `text` | 若模型在发出 `tool_calls` 前吐出了过渡语（如“让我先查看第 5 页…”），通知前端把本轮已流出的临时文本清空并折叠进该轮轨迹 `note`，**不混入最终回答正文或 HTML 沙盒** |
| `done`（扩展） | 现有字段 + `finalCitations?`, `retrievalTrace?`, `usage?`, `fallbackReason?` | 循环结束；前端一次性提交终答、最终引用数组与检索轨迹并落盘 SQLite |

#### 中间文本与最终回答隔离机制

- 流式读取某轮响应时：
  - 若模型尚未发出任何 `tool_calls` delta，**对于前 `120` 字符或 HTML 模式首帧做轻量判定**：
    - 当 `round < maxRounds` 且 `tools` 已启用时，若上游推送了 `tool_calls` delta，立即标记 `roundHasToolCalls = true`，停止向 `delta` 转发正文，并发送 `draft_text_to_step` 将此前已发出的少量过渡文本归入轨迹；
    - 更稳妥的替代策略（避免用户看到正文“闪一下又收回”）：在 `tool_choice !== 'none'` 的轮次里，仅流式透传 `thinking_delta`，对 `text_delta` 缓冲前 `160` ms / `80` 字符（若期间无 `tool_calls` 则立即放行流式输出；一旦后续仍出现 `tool_calls` 再发 `draft_text_to_step` 兜底回收）。
  - 在强制收口轮（`tool_choice: 'none'`），直接无缓冲流式透传 `delta`。

### 3.5 双协议适配层加固（基于 `utils.cjs` 源码实查的 4 项必改缺口）

本次源码核对发现 `electron/backend/utils.cjs` 虽然保留了大部分 `tool_calls` 代码，但存在 **4 处会在真实多轮推理模型下触发失败的缺陷**，必须在 Batch 0 修复：

1. **Reasoning 模型 `reasoning_content` 丢失（高危）**：
   - 位置：`electron/backend/utils.cjs:761-763`
   - 现状：`if (role === 'assistant' && toolCalls.length > 0) return { role, content: text || null, tool_calls: toolCalls };`
   - 影响：DeepSeek Reasoner、Kimi K2 等思考模型在同一提问的多轮 tool-calling 中，若 `assistant` 工具调用消息缺失 `reasoning_content`，服务端直接返回 HTTP 400。
   - 修复：在 `assistant` 内部消息结构保留 `reasoningContent`（及可选透传 `extraContent` 如 Gemini OpenAI 兼容端的 `thought_signature`），当非空时在 `messagesToChatCompletionsMessages` 中原样带回 `reasoning_content`（注意：**仅在同一用户提问的多轮工具循环内回传，不跨用户历史回合污染**）。
2. **流式 `tool_calls` 函数名分片与缺失 `id`（中危）**：
   - 位置：`electron/backend/utils.cjs:296, 302, 746`
   - 现状：`name: currentFunction.name || cleanString(toolCallDelta.function?.name)` 只取首个非空 chunk，若网关分片发送函数名会截断；部分兼容端点不返回 `toolCall.id`，`utils.cjs:746` 的 `if (!id || !name) return null` 会静默丢弃该调用。
   - 修复：改为识别增量拼接（若新片等于已有全名不重复，否则拼接）；`pickToolCalls()` 对缺失 `id` 的调用生成稳定合成 ID（`call_synth_${index}`）。
3. **Responses API 推理项延续与流式 `output_item` 归并缺陷（中危）**：
   - 位置：`electron/backend/utils.cjs:426-449, 496-537, 809-882`
   - 现状：`mergeResponsesChunks()` 在 `426` 行对任意 `response.output_item.added` / `response.output_item.done` 事件都会构造 `type: 'function_call'` 条目（把 `item.type === 'reasoning'` / `'message'` 误塞入 `functionCallsById` 后又因空 `name` 过滤丢弃），仅依赖终态 `response.completed.response.output` 才可能保留；同时 `messagesToResponseInput()` 仅映射了 `message`、`function_call`、`function_call_output`，未保留上游 `output` 中 `type === 'reasoning'` 的原始项（含 `encrypted_content` / `id`）。
   - 修复：`mergeResponsesChunks()` 严格按 `item.type === 'function_call'` 与 `item.type === 'reasoning'` 分流收集，独立保留原始 `reasoning` 项；允许 `assistant` 消息携带 `rawReasoningItems`，在 Responses API 下一轮请求中原样回填（或保留 `rawOutputItems` 透传开关）。同时复用 `readOpenAiStreamResponse()`（`utils.cjs:1441-1597`）已有的 `handlers.onEvent`（或增补 `onToolCallDelta` 回调）即可在不重复解析 SSE 的前提下及时感知工具调用并读取归并后的 `reasoning_content` 与 `usage`。
4. **不支持 `tools` 端点的精准 400/422 降级判定（高危）**：
   - 位置：`electron/backend/utils.cjs:990-996, 1088-1097`
   - 现状：目前仅有 `shouldDowngradeJsonObjectFormat()`，且流式分支在 `!response.ok` 时未检查工具能力错误。
   - 修复：新增 `shouldDowngradeToolCalling(status, errorText)`：
     - 仅在 `status` 为 `400 | 404 | 422 | 501` 且**排除** `context length / max tokens / quota / balance / api key / unauthorized / model not found / rate limit` 后，命中 `tool|function.?call|tool_choice|not support|unsupported` 特征时判定为不支持；
     - 触发后在 `qaAgenticLoop` 内**仅降级一次**：去除 `tools` / `tool_choice`，回退到标准单轮 Prompt（确保已有完整 `localRagTopK` 证据）流式作答，并写入 `qaContext.fallbackReason = 'tools-unsupported'`；同时在内存缓存该 `(baseUrl, model, apiMode)` 探测结果（会话期内避免每次白发一次失败请求）。

### 3.6 预算、超时、去重与防死循环护栏

| 护栏维度 | 默认值 | 可配置范围 | 触发后的确定性行为 |
| :--- | :--- | :--- | :--- |
| **最大检索轮数 `maxRounds`** | `4` | `2–6`（设置页） | 达到上限后进入 1 次强制收口轮（`tool_choice: 'none'`），明确告知模型不得再检索、须如实说明缺口 |
| **单轮最大并行工具数** | `4` | 硬编码上限 | 超出部分截断并在 `tool` 返回中提示 `BATCH_LIMIT_EXCEEDED` |
| **整问总工具调用上限** | `10` | `maxRounds * 3` 封顶 `16` | 达到后直接进入强制收口轮 |
| **单次工具返回预算** | `2,500 tokens` | `read_paper_pages` `2,800` | 按片段边界裁剪并附 `truncated: true` 与分页建议 |
| **整问累计证据预算** | 填了 `contextWindow`：取剩余可用窗口的 `60%`；**未填 `contextWindow`：默认安全上限 `16,000 tokens`** | 硬护栏 | **补齐 `sidebar-qa-flow.md:224` 未填 `contextWindow` 不裁剪的隐患**；超预算后拒绝追加新大段全文，提示模型进入综合回答或调用强制收口 |
| **单轮 LLM 流空闲超时** | `90s`（沿用 `QA_STREAM_TIMEOUT_MS`） | 沿用 `options.timeoutMs` | 报错；若已输出部分终答正文则按现有语义保留 |
| **整问总墙钟超时** | `180s` | `60–300s` | 超时前若处于检索轮，取消后续工具并尝试用已收集证据收口（或直接中止报错） |
| **重复调用去重** | 规范化 `(tool, sortedArgs)` 哈希 | 始终开启 | 不重复查库/嵌入，返回 `duplicate_call` 引导模型换词、换工具或作答 |
| **连续零新增早停** | 连续 **2 轮** `newEvidenceCount === 0`（且全为检索/读页类工具） | 始终开启 | 自动跳出循环并进入强制收口轮，杜绝空转烧 Token |
| **工具执行异常隔离** | 单次工具失败不炸整问 | 始终开启 | 返回结构化 `{ error: CODE, message }` 给模型，由其换策略或诚实说明缺失 |
| **全链路中止 (`AbortSignal`)** | 统一 `AbortController` | 始终开启 | 透传至 `openAiChat` SSE、`embedTexts(texts, { ...embedding, signal })`（`utils.cjs:1652, 1680`）、循环体与 `ragStore` 等待；补齐 `library` 分支无法中止向量化的现状缺口 |

### 3.7 Prompt 升级（`qa-prompt-v2` → `qa-prompt-v3`）

在 `electron/backend/prompts/qaPrompt.cjs` 与 `src/shared/promptVersions.cjs` 新增 `buildAdaptiveQaRules()`（仅在 `adaptiveRetrieval.enabled` 时追加，**`single` 模式提示词零改动**）：

- **充分性判断**：先评估 Round-0 摘录、大纲与种子证据是否已足以回答；若已充分，**直接作答，不要为了调工具而调工具**。
- **高效检索策略**（内化自 `skills/paperquay-knowledge-search/SKILL.md` 的成熟方法论）：
  - 优先在**单轮内并行**发出独立子查询（如同时查式 (12) 与表 3）；
  - 跨语言论文可交替使用中文概念与英文原文术语/符号，必要时切换 `mode: "keyword"` 查精确缩写/公式/编号；
  - 定位章节先看大纲，精读连续推导用 `read_paper_pages`（每次 1–3 页）或 `expand_chunk_context("Sn")`；
  - 禁止重复完全相同的查询；连续未命中时换角度或停止检索并明确告知 `当前检索片段未提及`。
- **引用纪律**：仅使用本次对话工具与种子上下文实际返回的 `[S1]`, `[S2]` 编号；绝不编造编号，绝不混淆论文自身参考文献 `[1]`。
- **输出纯净**：工具调用轮尽量不输出冗余开场白；HTML 视觉模式只在**最终回答轮**输出可渲染 HTML 片段。

### 3.8 索引准备与非入库文献（`standalone` / `zotero-local`）边界

- **`native-library` 文献**：完整支持全部 6 个核心工具 + 3 个扩展工具。`v0.6.0` 起 `knowledgeMcpService` 的 `collectMineruOutline` / `locateMineruFigureBlock` 与 `libraryRagIndexing.ts` 均已叠加 `pdfjs-repair-patch.json` 补丁，多轮检索的索引片段、大纲与图表文本天然保持一致。
- **`standalone` / `zotero-local` 文献**（`src/types/reader.ts:780-783`）：
  - 不在 `paperquay-library.sqlite` 的 `papers` 表中，`PaperQuayKnowledgeService` 按 `paperId` 查询会返回空/报错；
  - 解决：前端在 `current` 范围发起请求时，额外传 `currentDocumentKey`、以及轻量派生结构（`outlineSnapshot`、必要时支持从 `rag_chunks` 按 `document_key` 查正文与按 `page_index` 读页；渲染层 `effectiveBlocks` 已含 `pdfjs-repair-patch.json` 与用户手工编辑）；`lookup_references` 若主进程无 `papers` 行，可读取随请求附带的参考文献区文本索引或直接明确返回 `{ available: false, reason: 'non-library-document' }`，绝不崩溃。
- **跨端共享模块约束（`v0.6.0` 已确立）**：
  - 凡放入 `src/shared/*.cjs` 的模块（如 `promptVersions.cjs`、`appSettingsContract.cjs` 或任何新增共享常量）必须保持**零 `require()`**（依赖由调用方注入），并在被 TypeScript 引用时配齐 `.cjs.d.ts` 声明，以满足 Vite 渲染层打包与 `tsconfig.checkjs.json` 门禁。
- **主进程并发与性能**：
  - `search_evidence` 与 `expand_chunk_context` 优先走 `ragStore`（`ragWorkerHost` 线程），**不阻塞 Electron 主进程 UI 事件循环**；
  - 其余只读元数据/大纲/参考查询短连接只读 SQLite（与 MCP 相同），单次耗时 < 10 ms。
  - **多轮嵌入缓存**：同一提问回合内，对相同 `cleanQuery` 缓存其 `queryEmbedding` 向量，避免重复请求远程 `/embeddings`。

### 3.9 数据结构与持久化（零破坏性 SQLite 迁移）

`electron/backend/qaSessionStore.cjs:112-128` 的 `qa_messages` 表已将 `qa_context_json` 与 `citations_json` 存为 JSON 文本。本方案**不新增表、不改 `user_version`、不破坏现有 `.pqbackup` 加密备份导入导出**：

```ts
export type QaRetrievalMode = 'single' | 'adaptive';

export interface QaRetrievalStep {
  id: string;
  round: number;
  tool:
    | 'search_evidence'
    | 'get_paper_outline'
    | 'read_paper_pages'
    | 'expand_chunk_context'
    | 'lookup_references'
    | 'list_scope_papers'
    | 'read_paper_figure'
    | 'search_notes_and_annotations'
    | 'get_paper_graph_neighbors';
  status: 'running' | 'done' | 'error' | 'duplicate';
  /** 面向用户的简短中文/英文摘要，如：检索 “boundary condition” (hybrid) */
  summary: string;
  /** 裁剪后的参数对象，供展开审计（限制总长度防 JSON 膨胀） */
  argsPreview?: Record<string, unknown>;
  hitCount?: number;
  newCitationIds?: string[];
  durationMs?: number;
  error?: string;
}

export interface QaRetrievalTrace {
  mode: QaRetrievalMode;
  roundsUsed: number;
  maxRounds: number;
  toolCallCount: number;
  totalEvidenceCount: number;
  totalDurationMs: number;
  stopReason:
    | 'sufficient'
    | 'max-rounds'
    | 'max-tool-calls'
    | 'evidence-budget'
    | 'no-new-evidence'
    | 'timeout'
    | 'aborted'
    | 'fallback-single';
  fallbackReason?: 'tools-unsupported' | 'no-index' | 'rag-disabled' | 'excluded';
  steps: QaRetrievalStep[];
  /** 模型在工具调用轮吐出的过渡说明（按轮记录，单条截断 ≤ 400 字） */
  roundNotes?: Array<{ round: number; text: string }>;
  /** 可选累计 token 用量（上游返回 usage 时汇总） */
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}
```

仅需在 `DocumentChatQaContext`（`src/types/reader.ts:539-559`）追加两个可选字段：

```ts
retrievalMode?: QaRetrievalMode;
retrievalTrace?: QaRetrievalTrace;
```

- 旧消息缺少这两个字段时，自动按 `single` 渲染，零迁移风险；
- `QaRetrievalTrace` 仅存步骤摘要与引用编号，**不存工具返回的原始大段文本**，单条消息 JSON 增量控制在 **1–3 KB** 内，不影响 `qa_sessions` 读取与备份体积。

### 3.10 侧边栏 UI / UX 与设置项设计

遵循 [UI 设计系统](../ui-design-system.md) 的克制与低噪原则，不增加额外工具栏行高：

1. **输入框工具栏（`assistantSidebarChat.tsx:2265-2296, 3016-3058`）**：
   - 将现有 RAG 开关保留紧凑宽度，升级为轻量选择器或紧邻小胶囊：`全文` / `单轮` / `多轮`（开启 RAG 时在 `单轮` 与 `多轮` 间切换；或复用现有 `SettingsOptionGroup` / 菜单原语，遵守仓库浮层与菜单纪律）。
   - 若用户切换为 `selected` / `library` 范围且当前开启 `adaptive`，文案明确提示支持跨篇多轮检索。
2. **检索轨迹折叠块（`RetrievalTraceBlock`）**：
   - 位于 `ThinkingProcessBlock`（`assistantSidebarChat.tsx:1108`）上方或与之合并为统一可折叠时间线：
   - **流式运行中**：单行动态状态（如 `正在多轮检索 · 第 2/4 轮 · read_paper_pages (p.5-6) · 已收集 7 条证据`），默认紧凑展开当前进行中步骤，完成后自动折叠；
   - **历史 / 完成后**：单行低调胶囊（如 `智能检索 · 2 轮 · 3 次调用 · 7 条证据 · 2.4s`；降级时显示温和提示 `已自动回退单轮检索：当前模型不支持工具调用`）；
   - **展开内容**：按 Round 分组的步骤列表，每步显示工具标签、检索词/页码、新增 `[S5][S6]` 可点击徽章、耗时及状态（命中/重复/异常）。
3. **设置页与设置契约（`ReaderPreferencesWindow.tsx` / `readerPreferencesContent.tsx` / `readerPreferencesModelsSection.tsx` / `src/shared/appSettingsContract.cjs`）**：
   - 在 **本地 RAG / 问答设置** 区块新增：
     - 默认问答检索模式：`single`（快速单轮） / `adaptive`（智能多轮）；
     - 多轮检索最大轮数：默认 `4`（范围 `2–6`）；
     - （Batch 4）允许侧边问答按需检索笔记与批注：默认 `false`；
   - **设置契约同步**：新增的 `ReaderSettings` 顶层键必须同步登记到 `src/shared/appSettingsContract.cjs` 的 `SETTING_KEYS`（与 `DEFAULT_SETTINGS` 由 `tests/appSettingsStore.test.ts` 强绑定校验），否则 `app_settings_patch` 会拦截或丢弃；
   - **状态与浮窗透传**：标签页级 `qaRetrievalMode` 沿 `useReaderQaStore.ts` → `readerTabContext.ts` → `DocumentReaderTab.tsx` → `ReaderWorkspace.tsx` → `AssistantSidebar.tsx` → `readerAssistantSidebarProps.ts` 透传，天然覆盖停靠侧栏与脱离浮动窗口（`readerDetachedSidebar.ts` 仅管挂载布局，无需新增字段）；
   - 在 **模型预设** 高级项新增可选字段：
     - `supportsTools?: 'auto' | 'on' | 'off'`（默认 `'auto'`，按首次 400 自动探测降级）。
4. **已知差异提示**：
   - `sidebar-qa-flow.md:225` 指出设置页的 QA `reasoningEffort` 当前不生效、实际发送的是标签页选择器 `qaReasoningEffort`。本方案保持与标签页选择器一致；实施时可顺带确认是否将设置页默认值作为新标签页初始值。

---

## 4. 需要确认的关键设计决策（D1–D6）

建议在启动编码前确认以下 6 项决策（均已给出推荐默认值）：

| 编号 | 决策点 | 推荐默认选项 | 备选方案 | 影响面 |
| :--- | :--- | :--- | :--- | :--- |
| **D1** | **默认检索模式** | **上线初期默认 `single`，侧边栏一键切 `adaptive`（并支持设置页设为默认）**；灰度稳定后升级为默认 `adaptive` | 立即全量默认 `adaptive` | 避免升级后对不支持 `tools` 或低额度用户产生意外 token 增长 |
| **D2** | **Round-0 是否预检索种子** | **是（`seed + on-demand`）**：`current` 注入二级大纲 + `topK=4` 种子，`selected` 每篇 `2` 条，`library` 全局 `6` 条 | 纯按需（Round-0 只给元信息与大纲，零预检索） | 决定简单问题是 **1 次**还是 **2 次** LLM 往返（TTFT 与费用差异显著） |
| **D3** | **最大轮数与未填 `contextWindow` 兜底预算** | 默认 `maxRounds = 4`（可选 `2–6`），总调用 `≤ 10`，未填 `contextWindow` 时默认证据池上限 `16,000 tokens` | 更保守（`maxRounds = 3` / `10,000 tokens`）或更激进（`6` / `24,000`） | 平衡深度与 token 账单 |
| **D4** | **笔记/批注与图表视觉纳入时机** | **MVP 仅含 6 个纯文献文本只读工具**；`read_paper_figure`（含视觉看图）、`search_notes_and_annotations`、`get_paper_graph_neighbors` 放 Batch 4 | 首版一次性全部开放 | 控制首版工具数量、引用锚点兼容面与 Prompt 复杂度 |
| **D5** | **消息底部引用胶囊展示策略** | 正文实际引用的 `[Sn]` 始终展示；超过 `12` 条时，未在正文出现的候选证据折叠为“+N 条已检索” | 全部平铺展示 | 多轮检索常收集 10–20 条证据，避免窄侧栏视觉拥挤 |
| **D6** | **模式持久化粒度** | 全局默认在 `ReaderSettings`；当前会话覆盖值可选存入 `qa_sessions`（或先存 tab store，与 `qaRagEnabled` 一致） | 为 `qa_sessions` 新增 `retrieval_mode` 列 | 是否给 `qa_sessions` 加可选 `ensureColumn`（已有幂等 `ensureColumn` 工具，无破坏性） |

---

## 5. 分阶段实施路线图与验收标准

每阶段保持**独立提交、定向测试先行、可单独回退**。

### Batch 0：LLM 双协议 Tool-Calling 与推理模型加固

- **目标**：消除 `electron/backend/utils.cjs` 中 4 处真实的多轮工具调用隐患，为上层循环提供可靠基座。
- **涉及文件**：
  - `electron/backend/utils.cjs`
  - 新增 `tests/openAiToolCallingCompat.test.mjs`
- **核心改动**：
  1. `messagesToChatCompletionsMessages` 保留 `assistant.reasoningContent`（及可选 `extraContent`）于同回合 tool-call 消息；
  2. `mergeChatCompletionChunks` 修复流式 `function.name` 分片拼接，并对缺失 `toolCall.id` 生成稳定合成 ID；
  3. `mergeResponsesChunks` 修复 `426` 行非 `function_call` 事件误入工具映射的问题并独立保留原始 `reasoning` 项，`messagesToResponseInput` 支持透传 `rawReasoningItems`；`readOpenAiStreamResponse` 补可选 `onToolCallDelta` 回调（或由调用方经 `onEvent` 识别）；
  4. 新增并导出 `shouldDowngradeToolCalling(status, errorText)`，严格区分能力不支持与配额/鉴权/超长错误。
- **验收标准**：
  - 单测覆盖 DeepSeek Reasoner 风格 `reasoning_content` 回传、Chat Completions 流式分片 `name`/`arguments`、缺失 `id` 兜底、Responses API `function_call` + `reasoning` 项、以及 400 降级白/黑名单（`context_length_exceeded` / `401` / `429` 绝不误降级）。

### Batch 1：只读工具箱 `qaRetrievalToolbox` 与 `EvidenceRegistry`

- **目标**：在主进程构建范围受控、零写入、带单调 `[Sn]` 编号的只读检索层。
- **涉及文件**：
  - 新增 `electron/backend/qaEvidenceRegistry.cjs`
  - 新增 `electron/backend/qaRetrievalToolbox.cjs`
  - `electron/backend/rag/retrieval.cjs`（补纯 `keyword` 无 `queryEmbedding` 直查入口，复用 `electron/shared/ragSearch.cjs` 与 `src/shared/ragQueryUtils.cjs` 的 `v0.6.0` C7 查询规范化）
  - `electron/backend/ragWorker.cjs` / `electron/backend/ragWorkerHost.cjs`（若新增 worker 消息方法）
  - 新增 `tests/qaRetrievalToolbox.test.mjs`
- **核心改动**：
  1. 实现 `EvidenceRegistry`：Seed 注册、`${canonicalDocKey}::${sourceType}::${chunkId}` 去重、单调递增 `S1..Sn`、`citationId -> chunkKey` 反查、`paperRef (P1..Pm) <-> paperId` 映射、累计 token 预算统计；
  2. 实现 6 个核心只读工具（`search_evidence`、`get_paper_outline`、`read_paper_pages`、`expand_chunk_context`、`lookup_references`、`list_scope_papers`），统一参数校验、结果截断（单次 ≤ 2,500/2,800 tokens）与中文/英文摘要生成；
  3. 强制 `current` / `selected` / `library` 范围白名单与 `excludedRagKeys()` 3 次重检；
  4. 实现同回合 `queryEmbedding` 内存缓存，且 `embedTexts(texts, { ...embedding, signal })`（`utils.cjs:1652, 1680`）透传 `AbortSignal`；
  5. 兼容 `standalone` / `zotero-local` 非入库文献的 `current` 范围调用，并确保入库与非入库路径均与 `v0.6.0` `pdfjs-repair-patch.json` 修复结果一致。
- **验收标准**：
  - 隔离 SQLite 测试覆盖：跨范围越权调用返回 `SCOPE_DENIED`；检索中途将文献设为 `ragEnabled=false` 后下一轮立即可见且不泄露；重复命中复用原 `S` 编号；`read_paper_pages` 超过 3 页自动拒绝或截断；纯 `keyword` 模式零远程 embedding 请求；`AbortSignal` 可立即中止检索与 embedding。

### Batch 2：主进程多轮编排循环 `qaAgenticLoop` 与流式 IPC 接入

- **目标**：跑通“思考 → 并行工具调用 → 证据登记 → 护栏判定 → 终答流式输出”的完整后端闭环。
- **涉及文件**：
  - 新增 `electron/backend/qaAgenticLoop.cjs`
  - `electron/backend/aiCommands.cjs`
  - `electron/backend/prompts/qaPrompt.cjs`、`src/shared/promptVersions.cjs`（保持零 `require()`）
  - `electron/ipcCommandRegistry.cjs`（`ask_document_openai_compatible_stream` 当前仅在 `electron/ipcAllowlist.cjs` 放行而未建强 Schema；若 D6 为会话新增 `retrievalMode`，同步在 `qa_sessions_upsert` 补显式枚举校验）
  - 新增 `tests/qaAgenticLoop.test.mjs`
- **核心改动**：
  1. 实现 `runAdaptiveQaLoop()`：状态机驱动、单轮并行执行工具（≤ 4）、重复调用去重、连续 2 轮零新增早停、达到轮数/调用数/预算上限时走 `tool_choice: 'none'` 强制收口轮、总超时 `180s` 保护；
  2. 中间文本与终答隔离（`draft_text_to_step` + 首帧短缓冲）；
  3. 推送增量 SSE 事件（`round_start` / `tool_step` / `citations_snapshot` / `draft_text_to_step` / `done`）；
  4. 首次 400/422 命中 `shouldDowngradeToolCalling` 时自动降级单轮并缓存端点探测结果；
  5. 更新 `qaPrompt.cjs`（`adaptive` 追加指导规则，不改动 `single` 契约），`PROMPT_VERSIONS.qa` 升级策略同步测试。
- **验收标准**：
  - Mock SSE 服务器集成测试覆盖：
    - 1 轮直答（零工具调用）；
    - 2 轮多跳并行检索 + 动态 `[S1..S8]` 编号；
    - 重复调用拦截与连续 2 轮零新增早停；
    - 达到 `maxRounds` 触发强制收口；
    - 模型在 `tool_calls` 前输出过渡语被正确回收，不混入终答；
    - HTTP 400 `tools not supported` 自动无感回退单轮且不报错；
    - HTML 视觉模式终答不被中间轮破坏；
    - 中途 `cancel` 立即中止 HTTP 与 tool 执行，不泄漏 `activeQaControllers`。

### Batch 3：前端接入、检索轨迹 UI 与设置项

- **目标**：在不破坏侧边栏简洁感的前提下，提供直观、可审计、可中止的多轮检索体验。
- **涉及文件**：
  - `src/types/reader.ts`
  - `src/shared/appSettingsContract.cjs`（同步 `SETTING_KEYS`，并保持零 `require()`）
  - `src/services/qa.ts`
  - `src/stores/useReaderQaStore.ts`
  - `src/features/reader/hooks/readerTabContext.ts`、`src/features/reader/DocumentReaderTab.tsx`、`src/features/reader/ReaderWorkspace.tsx`、`src/features/reader/AssistantSidebar.tsx`、`src/features/reader/readerAssistantSidebarProps.ts`
  - `src/features/reader/hooks/useReaderQa.ts`
  - `src/features/reader/readerQaContext.ts`
  - `src/features/reader/assistantSidebarChat.tsx`（及新增轻量 `RetrievalTraceBlock`）
  - `src/features/reader/readerShared.ts`、`src/features/reader/readerPreferencesContent.tsx`、`src/features/reader/readerPreferencesModelsSection.tsx`
  - `src/features/reader/readerQaNote.ts`（复核动态 `citations` 保存锚点）
  - 相关前端、设置契约（`tests/appSettingsStore.test.ts`）与会话持久化测试
- **核心改动**：
  1. 扩展 `DocumentChatQaContext`、`OpenAICompatibleQaOptions`、`ReaderSettings`（含 `src/shared/appSettingsContract.cjs` `SETTING_KEYS` 同步）与 `QaModelPreset.supportsTools`；
  2. `src/services/qa.ts` 消费新 SSE 事件并透传回调；
  3. `readerQaStreamStore` 支持增量更新 `steps`、`citations` 与 `resetText`（仅重绘当前流式气泡）；
  4. `useReaderQa.ts` 在 `adaptive` 模式下跳过 `rewriteQaQueryIfNeeded()`，组装 Round-0 轻量引导包（含二级大纲与浅种子），接收终态 `finalCitations` 与 `retrievalTrace` 并一次性落盘 SQLite；
  5. 实现 `RetrievalTraceBlock` 折叠轨迹组件、输入框模式切换、超过 12 条引用时的未引用折叠、以及重新生成/编辑重发/存为笔记的完整兼容；
  6. 同步更新 [sidebar-qa-flow.md](../architecture/sidebar-qa-flow.md) 与用户手册。
- **验收标准**：
  - `npm run check`（`npm run build && npm test`，含全部 6 个 `tsconfig` 类型检查）全通过；
  - 隔离 `--user-data-dir` 实机验收覆盖：`current` / `selected` / `library` 三范围、Markdown 与 HTML 视觉模式、脱离浮动窗口、深浅色主题对比度、切换 Tab 后台完成落盘、点击停止中止、旧历史会话兼容加载、保存为笔记锚点跳转正常。

### Batch 4（可选二期增强）：多模态图表、笔记/批注与图谱扩展

- **涉及工具**：
  - `read_paper_figure`（先表格/图注文本，视觉模型按需追加合成 `user` 图像消息，单问 ≤ 2 张）；
  - `search_notes_and_annotations`（默认关闭，返回 `[N1]` / `[ANN]` 独立标识并兼容引用展示与锚点保存）；
  - `get_paper_graph_neighbors`（仅 `library` 范围）。
- **准入门槛**：Batch 0–3 实机稳定运行且评测指标达标后再启动。

---

## 6. 风险、遗漏缺口与缓解矩阵

| 风险 / 缺口 | 严重度 | 表现 | 缓解措施 |
| :--- | :--- | :--- | :--- |
| **Token 成本与延迟上升** | 高 | 复杂问题 3–4 轮多轮输入重复计费，响应变慢 | Round-0 浅种子让简单问题 1 轮直答；同回合重复 chunk 仅返回 `alreadySeen`；单次工具截断 + 整问证据池预算；支持 Prompt Caching 友好前缀（`system` 与历史消息固定不变，工具结果仅追加在尾部）；初期默认 `single` |
| **小模型 / 第三方网关工具调用不稳定** | 高 | 返回 HTTP 400、忽略 `tools`、参数非合法 JSON、编造 `paperId` | `shouldDowngradeToolCalling` 自动降级并缓存；`parseToolArguments` 容错；短句柄 `S2` / `P1` 降低参数幻觉；`supportsTools: 'off'` 手动开关 |
| **推理模型多轮思考字段报错** | 高 | DeepSeek Reasoner / Kimi K2 报缺少 `reasoning_content` | Batch 0 在 `utils.cjs` 显式保留并同回合回传 `reasoning_content`；跨用户历史回合剥离 |
| **HTML 视觉模式渲染破损** | 中 | 中间过渡语污染 HTML 片段导致 iframe 判定失败 | 中间轮 `draft_text_to_step` 回收；Prompt 明确仅终答轮输出 HTML |
| **多 Tab / 切换文献并发中止** | 中 | 切换文献后旧请求仍在后台连续调工具烧钱 | `AbortController` 全链路贯穿 LLM SSE、embedding 与工具调用；沿用 `qaHistoryGenerationRef` 代际校验 |
| **单篇全文很短时多轮冗余** | 低 | 3–4 页短论文全文仅 3,000 tokens，多轮检索反而不如直接读 | 若当前文献总估算 token ≤ `min(6000, tokenBudget * 0.4)`，可直接跳过多轮检索或提示“已载入完整正文”（可选优化） |
| **用户笔记污染论文事实** | 中 | 模型把用户猜测性笔记当成论文实验结论引用 | Batch 4 默认关闭笔记工具；开启后使用独立标签 `[N1]` 并在 Prompt 强制区分“论文原文证据”与“用户笔记” |
| **旧版备份与跨版本兼容** | 低 | 旧备份恢复或代码回退后无法读取 `qa_messages` | 仅在 `qa_context_json` 追加可选属性，不改 SQLite 表结构，旧版本代码直接忽略未知 JSON 键 |
| **无 `contextWindow` 时爆窗** | 中 | 预设未填 `contextWindow` 导致证据无限累积 | `adaptive` 模式强制启用 `16,000 tokens` 默认证据池上限 |

---

## 7. 测试与离线质量评测方案

### 7.1 自动化测试分层

1. **单元测试**：
   - `tests/openAiToolCallingCompat.test.mjs`：双协议请求构造、流式归并、`reasoning_content` 回传、400 降级判定。
   - `tests/qaEvidenceRegistry.test.mjs` / `tests/qaRetrievalToolbox.test.mjs`：去重编号、短句柄映射、范围越权拒绝、中途排除文献重检、非入库文献兜底、页范围上限、`keyword` 模式。
   - `tests/qaAgenticLoop.test.mjs`：Mock SSE 驱动全部终止状态（`sufficient` / `max-rounds` / `max-tool-calls` / `evidence-budget` / `no-new-evidence` / `timeout` / `aborted` / `fallback-single`）。
   - 前端与存储测试：`readerQaStreamStore` 增量事件、`RetrievalTraceBlock` 渲染、`qaSessionStore` 含 `retrievalTrace` 的读写往返与 FTS 不受污染。
2. **全量门禁**：`npm run check`（`bundle-preload` + 6 个 `tsconfig` typecheck + `vite build` + `node --test`）。
3. **隔离实机冒烟**：使用独立 `--user-data-dir` 与合成/副本测试库（**不修改真实用户文库**），实测真实模型（建议覆盖 1 个推理模型如 DeepSeek Reasoner/Flash + 1 个常规 OpenAI 兼容模型 + 1 个 Responses API 端点）。

### 7.2 离线对照评测集（建议 16–20 题）

在上线默认切换 `adaptive` 前，用同一批代表性论文构建 4 类评测题，对比 `single` vs `adaptive`：

| 题型 | 题数 | 核心观测指标 |
| :--- | :--- | :--- |
| 单点事实 / 摘要类（简单题） | 4–5 题 | **1 轮直答率 ≥ 80%**，TTFT 退化 ≤ 15% |
| 跨节多跳 / 公式与实验核对 | 4–5 题 | 关键证据召回率（Recall）、结论准确率 |
| 术语错配 / 附录与参考文献溯源 | 4–5 题 | 幻觉/误判“未提及”下降幅度 |
| 多篇 `selected` / 全库 `library` 对比 | 4–5 题 | 文献覆盖完整度、`[Sn]` 引用精确度（无错指/无越权编号） |

辅助成本指标：平均检索轮数、平均工具调用次数、平均 `prompt_tokens` / `completion_tokens`、端到端耗时 P50/P90。

---

## 8. 回退与灰度策略

1. **运行期零成本回退**：用户或开发者在侧边栏 / 设置页将 `qaRetrievalMode` 切回 `single`，100% 走原有 `v0.6.0` 单轮路径，零副作用。
2. **单端点自动降级**：任意模型端点不支持 `tools` 时自动退回 `single`，无需人工干预。
3. **代码级分批回退**：Batch 0 → Batch 1 → Batch 2 → Batch 3 各自独立提交；回退 Batch 3 仅隐藏 UI，回退 Batch 2 仅移除循环路由，**SQLite 历史会话与备份文件完全不受影响**。

---

## 9. 改动文件清单与工作量估算

> 估算口径：按熟练工程师（或配合 Codex 异步分批实现 + 独立验证）计，**仅含核心编码与自动化测试，不含外部 LLM 服务商不稳定排查与大规模真实语料人工打分**。

| 阶段 | 新建文件 | 修改文件 | 预估工作量 | 可交付里程碑 |
| :--- | :--- | :--- | :--- | :--- |
| **Batch 0** | `tests/openAiToolCallingCompat.test.mjs` | `electron/backend/utils.cjs` | ~0.5–1 人日 | 双协议 tool-calling 与推理模型兼容加固 |
| **Batch 1** | `electron/backend/qaEvidenceRegistry.cjs`、`electron/backend/qaRetrievalToolbox.cjs`、`tests/qaRetrievalToolbox.test.mjs` | `electron/backend/rag/retrieval.cjs`（复用 `electron/shared/ragSearch.cjs` / `src/shared/ragQueryUtils.cjs`）、`ragWorker.cjs`、`ragWorkerHost.cjs` | ~1.5–2 人日 | 6 个核心只读工具 + 统一证据池单测通过 |
| **Batch 2** | `electron/backend/qaAgenticLoop.cjs`、`tests/qaAgenticLoop.test.mjs` | `electron/backend/aiCommands.cjs`、`prompts/qaPrompt.cjs`、`src/shared/promptVersions.cjs`（可选 `electron/ipcCommandRegistry.cjs`） | ~1.5–2 人日 | 主进程多轮循环、护栏与自动降级全过 |
| **Batch 3** | `RetrievalTraceBlock`（可独立组件或合入 `assistantSidebarPrimitives.tsx`）+ 前端测试 | `src/types/reader.ts`、`src/shared/appSettingsContract.cjs`、`src/services/qa.ts`、`useReaderQaStore.ts`、`readerTabContext.ts`、`DocumentReaderTab.tsx`、`ReaderWorkspace.tsx`、`AssistantSidebar.tsx`、`readerAssistantSidebarProps.ts`、`useReaderQa.ts`、`readerQaContext.ts`、`assistantSidebarChat.tsx`、设置页 2–3 文件、`tests/appSettingsStore.test.ts`、架构/用户文档 | ~1.5–2 人日 | **MVP 完整可用**（侧边栏 + 浮窗 + 持久化 + 实机验收） |
| **MVP 合计** | — | — | **~5–7 人日** | 可发布 `adaptive`（默认 `single` 灰度） |
| **Batch 4（可选）** | 扩展工具测试 + 评测脚本 | `qaRetrievalToolbox.cjs`、`qaAgenticLoop.cjs`、`readerQaCitations.ts`、`readerQaNote.ts`、`appSettingsContract.cjs`、设置项 | ~2–3 人日 | 图表视觉 + 笔记/批注 + 图谱邻域 |

---

## 10. 建议的下一步

1. 确认第 4 节中的 **D1–D6**（如无异议可直接采用推荐默认值）；
2. 基于当前干净的 `main`（`283becc` / `v0.6.0`），按 **Batch 0 → Batch 1 → Batch 2 → Batch 3** 顺序分批实施与验收，每批完成后跑对应定向测试与 `npm run check`；
3. MVP 全量通过并完成隔离 `--user-data-dir` 实机验收与 16–20 题离线对照评测后，再决定是否启动 Batch 4 与默认模式切换。
