# 2026-12-02 - Batch 1（P0）：多文献上下文归属、RAG 重建权限、LLM 传输与侧边会话止血修复

- 分支：`fix/p0-rag-llm-sidechat-bugs`（基于 `main` `b8e6172`）
- 关联计划：[docs/plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md](../plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md)（Batch 1）

## 现象

1. **多文献问答归属混乱与静默丢块**：`selected` / `library` 跨文献检索时 `# Source [n]` 不带论文标题/作者/年份，后端无条件注入当前打开文献的 `Paper: ${title}`；不同论文相同 `chunkId`（如 `pdf:0:0`）互相覆盖；问答上下文诊断文案硬编码「当前文献」。
2. **分阶段重建权限绕过与暂存校验缺口**：后台分阶段重建的 6 个 IPC 命令不在 `RAG_INDEX_WRITE_COMMANDS` 内，用户将文献移出知识库后仍可能被 `commit` 复活；`commitStagedRebuild` 仅校验 `rows.length < totalChunkCount`，`cleanupOrphanStaging` 未按 `(document_key, source_type)` 联合清理，`failStagedRebuild` 未清 `staleTextIndexCache`。
3. **LLM 参数丢失、孤立 UTF-16 代理与 SSE 流脆弱**：`extra.temperature` 被忽略导致重析/笔记提炼温度失效；主要前端调用链未透传 `maxOutputTokens`；`openAiChat()` 未清洗孤立 UTF-16 代理项、空 `apiKey` 仍发空 `Authorization`、无默认超时/退避重试/JSON 模式 400 降级；`o1`/`o3`/`o4`/`gpt-5` 仍发 `max_tokens` 且与 `temperature` 冲突；`buildResponsesRequestBody` JSON 提示注入为死代码；QA 手写 SSE 循环吞错误、丢 EOF 尾帧、无超时、未判 `sender.isDestroyed()`。
4. **输出后处理误杀与侧边会话硬伤**：`qaOutput.ts` 按 `analysis`/`considering`/`reasoning`/`likely` 等学术词截断英文回答；`cleanTranslationText` 无思考块时误从 `Result:`/`最终结果：` 截断并剥除合法引号；批量翻译漏块静默留空；原生态文库及跨文献「查看上下文」预览因 `documentKey` 含 `native-library:` 前缀返回 `not-ready`；后台标签页 QA 完成后受 `isActive` 门控未落盘；`assistantSidebarChat.tsx` 多引用正则与快捷键文案存在乱码；关闭 RAG 后范围锁死；`useReaderQa.ts` `useMemo` 缺 4 个 scope 依赖。

## 根因

见上述计划文档 §1.1–§1.4 逐文件定位分析。

## 修改

1. **多文献上下文归属与去重冲突**
   - `src/features/reader/readerRag.ts`：`usedChunkIds` 改为 `${documentKey}::${sourceType}::${chunkId}`；`buildContextSection` 在多文献模式渲染 `Paper: <Title> (<FirstAuthor>, <Year>) | Page X · Section` 并直接遵循 `citationIndexOffset`；`buildCitation` 写入 `documentKey`；新增 `resolveChunkContextDocumentKey`。
   - `src/services/localRag.ts`：`resolveLocalRag` 透传 `documentKey`/`paperAuthors`/`paperYear`/`citationIndexOffset`/`includePaperHeader`；移除 `selected` 模式脆弱的正则重编号；`library` 模式 `paperLookup` 补齐作者/年份/索引键。
   - `electron/backend/aiCommands.cjs`：重构 `qaMessages`，仅单篇 `current` 输出 `Paper: ${title}`，显式注入 `Selected Excerpt` 分隔块，并将上下文合入末轮 `user` 消息同时合并相邻同角色消息，消除连续 `role: 'user'`。
   - `src/features/reader/readerQaContext.ts` 与 `src/types/reader.ts`：`DocumentChatQaContext` 补 `scopeMode`，`formatQaContextHint` 按真实范围显示「当前文献 / 选定文献 / 整个文献库」。

2. **分阶段重建 RAG 权限护栏**
   - `electron/backend/ragMembership.cjs`：将 `rag_prepare_staged_rebuild`、`rag_stage_reused_chunks`、`rag_stage_embedded_chunks`、`rag_commit_staged_rebuild`、`rag_fail_staged_rebuild`、`rag_stamp_extractor_version` 全部加入 `RAG_INDEX_WRITE_COMMANDS`，统一经 `withPaperRagLock` 与 `assertPaperAllowsRagIndex`。
   - `electron/backend/rag/indexing.cjs`、`src/features/reader/ragStagedRebuild.ts`、`src/types/reader.ts`：`commitStagedRebuild` 校验 `rows.length === totalChunkCount` 与 `expectedChunkIds` 精确一致；`cleanupOrphanStaging` 改按 `(document_key, source_type)` 联合清理；`failStagedRebuild` 清理 `staleTextIndexCache`；`removeDocumentIndex` 同步清理对应暂存行。

3. **LLM 参数透传、UTF-16 清洗与 SSE 流重构**
   - `electron/backend/utils.cjs`：`applyCommonGenerationOptions` 合并 `extra.temperature ?? options.temperature`；`openAiChat()` 发送前递归执行 `toWellFormedText()` 清洗孤立代理项，空 `apiKey` 省略 `Authorization` 头，增加默认超时（流式 90s / 非流式 120s）、429/5xx/网络瞬断退避重试与 `response_format: json_object` HTTP 400 自动降级重试；适配 `o1`/`o3`/`o4`/`gpt-5`（`max_completion_tokens`、省略冲突 `temperature`、兼容映射 `xhigh`/`max`）；修复 `buildResponsesRequestBody` 在结构化数组输入下 JSON 提示不生效的死代码；修复 `readOpenAiStreamResponse` 透传上游 SSE `error`、EOF 补 `\n\n` flush 尾缓冲及空闲超时保护。
   - 全链路补齐 `maxOutputTokens` 透传：`src/types/reader.ts`、`src/services/metadata.ts`、`src/features/reader/readerTranslation.ts`、`src/features/reader/hooks/useReaderQa.ts`、`src/features/reader/hooks/useReaderSummary.ts`、`src/features/reader/useReaderLibraryPreview.ts`、`src/features/reader/useDocumentTranslation.ts`、`src/features/reader/useReaderLibraryActions.ts`、`src/features/literature/hooks/useMetadataJobs.ts`。
   - `electron/backend/aiCommands.cjs` 与 `src/services/qa.ts`：`ask_document_openai_compatible_stream` 改复用 `readOpenAiStreamResponse`，透传上游错误、flush 尾帧、检查 `sender.isDestroyed()`、加超时保护，并预留 `thinking_delta` / `onThinkingDelta` 回调接口。

4. **输出后处理误杀与侧边会话 P0 硬伤**
   - `src/utils/qaOutput.ts`：收窄推理泄漏清洗，仅清理 `<think>`/`<thought>`/`<scratchpad>` 标签与明确英文元提示首句，保留正常学术正文。
   - `electron/backend/aiCommands.cjs`：`cleanTranslationText` 仅在存在思考块或明确思考前缀时才做终译标记裁切并去掉激进首尾引号剥离；`translate_blocks_openai_compatible` 对批量 JSON 缺失块自动走单块补翻。
   - `src/features/reader/DocumentReaderTab.tsx` 与 `src/features/reader/RagChunkContextPreview.tsx`：改为传入 `buildReaderRagDocumentKey(currentDocument)` 并优先采用引用自带 `documentKey`，修复原生态文库与跨文献「上下文」预览报 `not-ready`。
   - `src/features/reader/hooks/useReaderDocument.ts` 与 `src/features/reader/hooks/useReaderQa.ts`：移除 `effect_254` / `effect_255` 的 `!isActive` 门控，并在 QA 流 `commitStreamedAnswer` 时同步落盘，确保后台 Tab 回答不丢失。
   - `src/features/reader/assistantSidebarChat.tsx` 与 `src/features/reader/hooks/useReaderQa.ts`：修复多引用正则乱码 `?` 为 `[,，、]` 与文案乱码 `路` 为 `·`；关闭 RAG 时生效范围自动回退 `current`；补齐 `assistantSidebarProps` `useMemo` 遗漏的 4 个 scope 依赖。

## 验证

- **构建与类型检查**：`npm run build`（含 `bundle-preload.cjs` + 全部 6 个 `tsconfig` `tsc --noEmit` + `vite build`）通过（0 errors）。
- **新增与相关单测**：新增 `tests/batch1P0Fixes.test.ts`（13 个用例），连同 `readerScopedRag`、`readerRagContext`、`readerQaBridge`、`ragMembership`、`ragStagedRebuild`、`modelMaxOutputTokens`、`translationBatch`、`documentReaderHooks`、`documentReaderHistory`、`readerQaContextDiagnostics` 共 **69/69 通过**。
- **全量单测**：`npm test` 共 1619 项，**1608 通过、10 跳过、1 项环境受限失败**——`tests/mcpClientLaunch.test.mjs` 在 Agent 会话内从工作区启动 `node_modules/electron/dist/electron.exe` 报 `0x80000003`（`2147483651`），属 `memory/paperquay-local-env.md` 已记录的本机环境限制，与本次改动无关；`npm run mcp:doctor` 6 pass / 0 fail。
