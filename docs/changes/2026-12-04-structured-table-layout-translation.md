# 结构化 HTML 表格保排版全文翻译与三线表渲染（v0.5.4）

- 日期：2026-12-04
- 范围：`src/utils/tableTranslation.ts`、`src/types/reader.ts`、`src/services/mineru.ts`、`src/features/reader/translationSource.ts`、`src/features/reader/readerTranslation.ts`、`src/features/reader/useDocumentTranslation.ts`、`src/features/reader/useReaderLibraryActions.ts`、`src/features/reader/hooks/useReaderDocument.ts`、`electron/backend/prompts/translationPrompt.cjs`、`src/features/blocks/blockViewerContent.tsx`、`src/app/index.css`、`tests/tableTranslation.test.ts`

## 背景与根因

MinerU 识别出表格后执行「翻译全文」时，表格往往无法完整译出或排版严重失真，根因位于链路四处断层：

1. **翻译前强制拍扁为 GFM Markdown**：`formatTableMarkdownParts` 通过 `htmlTableToMarkdown(tableHtml)` 转换输入，直接丢失 `rowspan`/`colspan`、多级 `<thead>`/`<tfoot>`、单元格 `<br>` 换行及加粗/斜体语义。
2. **超长表格硬截断表体**：`formatTableMarkdownParts(..., { forTranslation: true })` 对超过 32 行或 3,500 字符的表格直接 `tableLines.slice(0, 2)`，整张表体未参与翻译。
3. **整表混入常规批量 JSON**：长 GFM 管道表与正文混批极易发生列错位、漏分隔行、转义损坏、输出截断或误改纯数值/公式单元格。
4. **译文渲染层缺少三线表样式与容器**：`TableContentComponent` 在纯译文和双语模式下退回 `<MarkdownContent />`，丢失 `.mineru-table-scroll` / `.mineru-table` 排版与「渲染表格 / 原表截图 / 上下对照」切换；同时项目未安装 `@tailwindcss/typography` 且 `MarkdownContentComponent` 未自定义 `table` 组件，导致 GFM Markdown 表格渲染为无边框无滚动裸表。另查出 `useReaderLibraryActions.ts` 文库页翻译入口未复用 `buildBlockTranslationInputs` 与 `reconcileTranslations`。

## 关键改动

- **结构化 HTML 表格槽位抽取与原位回填（`src/utils/tableTranslation.ts`）**：
  - 实现栈式 HTML 表格叶子单元格扫描器（支持 `<caption>`/`<th>`/`<td>`、嵌套 `<table>` 与未闭合 `<td>` 容错），完整保留原 DOM 结构与合并单元格属性。
  - 智能跳过纯数字、纯符号、纯单位量值（`1,013 kg`、`12.5 m/s`、`30 min`）、纯数学公式及 `C<sub>L</sub>`/`H<sub>2</sub>O` 等变量符号，减少 token 消耗并防止误改实验数据；保留 `Min`/`Max`/`Yes`/`No` 及中英文自然语言单元格。
  - 对表内重复单元格去重、剥离并回套外层 `<strong>`/`<em>`/`<b>`/`<i>` 标签、保护公式区内 `<`/`>` 转义（如 `$a<b>c$`）、自动配平白名单内联标签并阻断 XSS。
  - 译文以版本化结构载荷存入 `TranslationMap[blockId]`，并提供 `formatTranslationForMarkdownDisplay` 供 PDF 单栏点击翻译气泡展示。
- **取消大表截断与统一源指纹（`src/services/mineru.ts`、`src/features/reader/translationSource.ts`、`src/types/reader.ts`）**：
  - 移除 32 行 / 3,500 字符截断；抽出单一事实源 `computeBlockTranslationSourceHash`（供阅读器 `useDocumentTranslation.ts` 与文库页 `useReaderLibraryActions.ts` 共用），使旧版拍扁/截断的表格缓存自动失效重译，同时保留已翻译的正文段落缓存。
- **隔离分批调度与表格上下文提示词（`src/features/reader/readerTranslation.ts`、`electron/backend/prompts/translationPrompt.cjs`）**：
  - `chunkTranslationBlocks` 隔离结构化表格与 GFM Markdown 表格块；大表槽位按 `≤ 20 条 / ≤ 4,000 字符` 拆分子批次并透传 `tableContext`（表标题 + 列头摘要）；纯数值表格 0 请求原位保留；子批次失败时标记整块失败供重试、取消时立即止损。
  - 统一文库页 `useReaderLibraryActions.ts` 复用 `buildBlockTranslationInputs` 与 `reconcileTranslations`，过滤跨页空壳表格并执行指纹校验。
- **纯译文/双语三线表保真渲染（`src/features/blocks/blockViewerContent.tsx`、`src/app/index.css`）**：
  - `TableContentComponent` 在纯译文与双语模式下解析结构化表格译文，经 `sanitizeAndRenderMineruTableHtml`（白名单清洗 + 单元格 KaTeX 渲染）输出至 `.mineru-table-scroll` + `.mineru-table`，保留合并单元格、表标题、表注与「渲染表格 / 原表截图 / 上下对照」切换。
  - `MarkdownContentComponent` 新增 `table` 组件包装 `.mineru-table-scroll` + `.mineru-table`，修复手改/AI 重析及历史 GFM 表格裸表渲染；`.mineru-table table` 字号调整为 `0.93em` 以响应阅读器缩放。
- **回归测试**：新增 `tests/tableTranslation.test.ts`（10 项单测覆盖抽取、回填、大表分批、缓存指纹、提示词与 React 渲染）。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 含 `checkJs` 类型检查与 `vite build`）：通过。
- `npm test`：1,728 项，1,718 通过、10 跳过、0 失败（含新增 `tests/tableTranslation.test.ts` 10 项测试）。
- **验证边界**：未在最终打包后的 Windows 安装版窗口执行实机联网翻译与手工逐页目视验收，发布后由用户安装抽检。
