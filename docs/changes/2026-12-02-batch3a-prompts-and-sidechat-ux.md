# 2026-12-02 - Batch 3A（3.1 + 3.2）：内置 Prompt 体系升级与侧边会话高频能力改造

- 分支：`feat/prompts-and-sidechat-ux`（基于 `main` `9e37d31`）
- 关联计划：[docs/plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md](../plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md)（Batch 3.1 + 3.2；3.3 SQLite 会话迁移留待 Batch 3B）

## 现象

1. **内置 Prompt 分散且契约偏弱**：`electron/backend/aiCommands.cjs` 硬编码分散的 QA / 摘要 / 翻译 / 笔记提炼 / 元数据 / 块重解析 Prompt，缺少统一版本注册与防幻觉边界；RAG 使用 `[1]` 易与正文参考文献序号混淆；HTML 视觉模式缺少同等反幻觉与安全公式/引用点击支持；摘要 Prompt 含前端未用的 `abstract` 冗余字段、超长论文无上下文预算裁剪且对 JSON 内单反斜杠 LaTeX 容错不足；翻译缺少独立标题模式、术语表与单段限速；笔记提炼 Markdown 转换仅支持纯段落且 JSON 解析失败存在写入脏内容风险；元数据缺少 `bookSection` 与中文双语/CNKI 首页抗干扰规则；块重解析把用户 `customPrompt` 直接拼入系统提示词，且前后端 sanitizer 重复、未处理未闭合 `<think>`。
2. **侧边会话高频能力与多模态体验不足**：缺少流式思考过程折叠（Batch 1 已预留 `thinking_delta`）；缺少重试/编辑重发/删除单轮、代码块一键复制、会话重命名/时间与消息数/删除二次确认/草稿保留/导出 Markdown 与整段存笔记；紧凑模式下 `ReasoningEffortPicker` 重复渲染；输入框不支持 `Ctrl+V` 贴图与拖拽附件，MinerU 图/表/公式块与 PDF 框选无法一键带图提问；划词「加入问答」不自动展开聚焦；缺少 `@page N`/`@refs`/`@notes`/`@annotations` 确定性指令与 `/methods` 等快捷模板；选定文献范围弹窗缺少搜索、分类筛选与索引状态徽章；存为笔记无法把 `[S1]` 转为可点击 `noteAnchorLink` 或追加到当前笔记；脱离浮窗会卸载整个右侧边栏（连带阻断 `notePaperCandidates` 加载）、无位置尺寸记忆且会遮挡 `RagChunkContextPreview`。

## 根因

见上述计划文档 §3.1–§3.2 逐文件定位分析。

## 修改

1. **统一 Prompt 注册表与全面升级（决策 D2 / D5）**
   - `src/shared/promptVersions.cjs`（含 `.d.ts`）& `src/shared/blockReparseSanitizer.cjs`（含 `.d.ts`）：收口 7 类 Prompt 版本（升级 `SUMMARY_PROMPT_VERSION = 'summary-prompt-v5'`，供 `src/services/summarySource.ts` 复用），并统一前后端块重解析输出清洗器（处理未闭合 `<think>`/`<thought>`、代码围栏与中英文客套前缀）。
   - `electron/backend/prompts/`（`index.cjs`、`jsonHelpers.cjs`、`qaPrompt.cjs`、`summaryPrompt.cjs`、`translationPrompt.cjs`、`noteDistillPrompt.cjs`、`metadataPrompt.cjs`、`blockReparsePrompt.cjs`、`queryRewritePrompt.cjs`）及 `electron/backend/aiCommands.cjs`：
     - **QA Prompt（Markdown / HTML）**：强化科研证据边界（上下文未提及明确声明、禁编造、区分作者主张与定量实证），上下文与回答统一采用 `[S1]`（`src/features/reader/readerRag.ts` 同步输出 `# Source [S1]`），HTML 模式补齐同等约束；`additionalInstructions` 仅追加在受保护核心契约之后。
     - **摘要 Prompt**：移除 Prompt 中未用的 `abstract` 冗余字段、分离 `originalTitle` 与本地化 `title`、规范 `Simplified Chinese` 与 `limitations` 显式缺失声明；新增 `trimSummaryDocumentForContextWindow` 按模型 `contextWindow` 优先保留标题/摘要/引言/方法/实验/结论并先裁参考文献与附录；增强 `repairJsonLatexBackslashes`（使用 `(?![a-zA-Z])` 修复 `\tau_{ij}` 等下标场景）与字段归一化。
     - **翻译 / 笔记提炼 / 元数据 / 块重解析**：统一单段与批量翻译规范、独立标题翻译 Prompt、注入论文标题语境、支持术语表与领域风格规则、批量 JSON 传 `response_format` 并提示转义 LaTeX 反斜杠、`translate_text_openai_compatible` 补齐 `requestsPerMinute` 限速；笔记提炼支持输出语言偏好、畸形 JSON 抛出 `NOTE_DISTILL_INVALID_JSON` 友好报错而不写入笔记，前端 `src/features/notes/notePolish.ts` 改用 `src/shared/markdownToTiptap.cjs` 保留富文本与公式/引用/表格；元数据补 `'bookSection'`、双语首页与 CNKI 页眉抗干扰规则及 `temperature: 0.1`；块重解析透传 `blockType` 并将 `customPrompt` 隔离至 `user` 消息分隔区。
   - **3 个安全扩展口持久化**：`src/shared/appSettingsContract.cjs`、`src/types/reader.ts`、`src/features/reader/readerShared.ts`、`src/features/reader/readerPreferencesContent.tsx` 新增并持久化 ① 翻译术语表与风格规则、② QA/摘要补充指令及笔记提炼语言偏好、③ 侧边会话快捷模板（内置 `/methods`、`/limitations`、`/derive`、`/compare`、`/critique`，支持增删改与恢复默认）。
   - 所有新增 `.cjs` 文件均已纳入 `tsconfig.checkjs.json` allowlist 并通过严格 `checkJs` 检查。

2. **侧边会话高频交互、多模态与浮窗修复**
   - **引用解析、悬停预览、HTML 沙盒与跨文献跳转**：新增 `src/features/reader/readerQaCitations.ts`，解析 `[S1]`/`[S1, S2]` 并兼容老 `[1]`，严格跳过代码块/行内代码/`$...$`/`$$...$$`；`assistantSidebarChat.tsx` 内联徽章支持悬停预览卡与跨文献「新标签页打开并跳转」；`HtmlAnswerFrame` 通过 KaTeX MathML 在严格 CSP 沙盒内安全渲染公式，并经 `postMessage` 支持 iframe 内 `[S1]` 点击定位。
   - **思考过程流式折叠**：打通 `thinking_delta` → `ReaderQaStreamStore`（`updateThinking` / 耗时记录）→ `useReaderQa` → `ThinkingProcessBlock`（思考期实时展开并计时，正文输出后可自动折起，结束后落盘保存）。
   - **消息级与会话级控制**：补齐重试/重新生成、编辑并重发、删除单轮、代码块一键复制；补齐会话重命名、更新时间与消息数展示、非空会话删除二次确认、切会话保留草稿（`useReaderQaStore.qaDraftsBySessionId`）、整段对话导出为 Markdown 或存为笔记；修复紧凑模式 `ReasoningEffortPicker` 重复渲染。
   - **富上下文与图表块一键进对话**：输入框支持 `Ctrl+V` 贴图与拖拽文件并校验 `supportsVision` 与 8 MB 体积上限；MinerU 图/表/公式块悬停栏与右键菜单（`BlockViewer.tsx` / `blockViewerContent.tsx`）、PDF 块右键菜单（`PdfViewer.tsx` / `usePdfBlockOverlay.tsx`）及 PDF 块选浮条（`readerSelectionQuickActions.tsx`）新增「向 AI 提问此图/表/公式」，复用 `getPdfBlockCropDataUrl` 注入裁剪图与块文本并自动展开聚焦侧栏；划词「加入问答」自动展开 Chat 并保留页码/`blockId`；新增 `src/features/reader/readerQaCommands.ts` 支持 `@page N` / `@page N-M` / `@refs` / `@notes` / `@annotations` 确定性上下文注入与 `/` 快捷模板自动补全；选定文献范围弹窗升级为支持搜索、分类筛选、RAG 索引状态徽章及全选/清空的可控 Popover。
   - **存为笔记与浮窗脱离修复**：`src/features/reader/readerQaNote.ts` 将 `[S1]`/`[1]` 转为可点击 `noteAnchorLink` 并新增 `buildQaNoteAppendPatch` 支持「追加到当前笔记」，流式期保存同步保留最新 citations；新增 `src/features/reader/readerDetachedSidebar.ts`，修复 `Reader.tsx` 与 `AssistantSidebar.tsx` 脱离浮窗卸载整条右侧栏的问题（保留 Notes/Translate/Info 不卸载且解绑 `notePaperCandidates` 门控）；`readerFloatingAssistantPanel.tsx` 缩小默认尺寸为 `760×680` 并持久化位置与尺寸；`RagChunkContextPreview.tsx` 提升至 `fixed z-[70]` 修复浮窗遮挡。

## 验证

- **构建与类型检查**：`npm run build`（`bundle-preload.cjs` + 6 套 `tsconfig` `tsc --noEmit`（含全部新增 `.cjs` 的 `checkJs`）+ `vite build`）通过（0 errors）。
- **新增与重点单测**：新增 `tests/batch3PromptsAndSidechat.test.ts`（17 项，覆盖 Prompt 注册表与版本同步、摘要裁剪与 LaTeX/JSON 容错、笔记提炼报错与 Markdown→Tiptap 富文本保真、`[S1]`/老 `[1]`/代码/公式隔离与 HTML 沙盒增强、`thinking_delta` 状态流转、浮窗脱离侧栏保活、`/` 快捷模板与 `@page`/`@refs`/`@notes`/`@annotations` 解析与会话导出），全部 **17/17 通过**。
- **全量单测**：`npm test` 共 1,647 项，**1,636 通过、10 跳过、1 项环境受限失败**（`tests/mcpClientLaunch.test.mjs` 在 Agent 沙盒内拉起 `electron.exe` 退出码 `2147483651`，属 `memory/paperquay-local-env.md` 已知沙盒限制，与本次改动无关）。
