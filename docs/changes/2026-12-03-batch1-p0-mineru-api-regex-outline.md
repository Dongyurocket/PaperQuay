# 2026-12-03 - Batch 1（P0）：MinerU API v4 契约、正则误杀清零、v2 目录/层级与分段边界修复

- 分支：`fix/p0-mineru-api-regex-outline`（基于 `main` `3161656` / 0.5.0）
- 关联计划：[docs/plans/2026-12-02-mineru-parse-normalization-and-typography-optimization.md](../plans/2026-12-02-mineru-parse-normalization-and-typography-optimization.md)（§1 Batch 1）

## 现象与根因

1. **MinerU 云端 API v4 请求契约偏离与健壮性缺口**：`electron/backend/mineruCommands.cjs` 将 `enable_formula` / `enable_table` / `language` 拼接在 POST query string，把 `is_ocr` 放在 body 顶层而非 `files[0]`；所有 `fetch` 无单次超时，轮询无瞬态退避重试；分卷解析异常残留 `splitWorkDir` 与 `extracted_part_*`；`mineruMerge.cjs` 合并 `middle.json` 未改写图片路径，合并 `full.md` 用全局子串替换存在同前缀碰撞及无 `images/` 前缀漏替。
2. **`src/utils/markdown.ts` 破坏性正则与编码损坏**：Drop Cap 正则带 `\$` 前缀误杀 `$A^{T}$` / `$W^{Q}$` / `$X^{train}$` / `$R^{MAX}$`；`normalizeRawLatexExpression` 把合法控制空格 `\ ` 替换为换行 ` \\ `；`normalizeTranslatedInlineLatex` 删除 `\ Omega` / `\ Delta` 的反斜杠且 `.replace(/\${3,}/g, '$$')` 误踩替换串转义变成单个 `$`；温度正则字符类 `[?,?.?;:]` 损坏且不含中文标点，合并后的单行中文标点温度还被 `looksLikeStandaloneFormulaLine` 误套 `$$`；`PROTECTED_MATH_PATTERN` 遇内嵌 `)` / `]` 截断且未保护反引号行内代码；多行数学围栏混用 `$$` 与 ```` ``` ```` 闭合符。
3. **v2 标题层级与跨分段边界断链**：`mineruSegments.ts`、`pdfOutline.ts` 与 `readerRag.ts` 提取标题层级和文本时仅查 v1 `text_level` / `text`，忽略 `content_list_v2.json` 的 `content.level` / `content.title_content[]`；相邻行内公式被插入 `\n\n` 断段；`splitMineruPagesIntoParts` 按 25 页独立调用 `flattenMineruPages`，导致跨第 25→26 页的跨页空壳表格无法挂钩（且分段 1+ 内部 `contentSourceBlockId` 错用局部页号）。

## 修改

1. **MinerU API v4 契约与分卷/合并健壮性**
   - `electron/backend/mineruCommands.cjs`：去除 `/file-urls/batch` query string，按 MinerU v4 规范将 `enable_formula`、`enable_table`、`language`、`model_version` 与 `files: [{ name, data_id, is_ocr }]` 写入 JSON body；为申请/轮询（30s）与上传/下载（180s）增加 `AbortSignal.timeout`；轮询对网络错误、`429`、`5xx` 增加最多 5 次指数退避重试，对 `401`/`403` 快速失败；将 `fsp.rm(splitWorkDir, { recursive: true, force: true })` 移入 `try ... finally` 并覆盖分卷切分失败分支。
   - `electron/backend/mineruMerge.cjs`：`middle.json` 合并对每个 page 执行 `remapStringValuesDeep(..., remapImagePath)`；`full.md` 图片路径改为正则精确匹配 Markdown `!\[...\]\((...)\)` 与 HTML `<img src="...">`，兼容无 `images/` 前缀并避免同前缀碰撞和远程 URL 误改。
2. **后处理正则化修复**
   - `src/utils/markdown.ts`：彻底移除 `sanitizeDropCapArtifacts` 的 `\$` 前缀并在受保护数学区外要求全大写词干长度 ≥ 2 且存在正文承接才触发；移除全局 `\ ` → ` \\ `，改用 `LATEX_CONTROL_WORD_SET` 精确校验的 `mergeSpacedLatexControlWords` 合并断开控制字并保留合法 `\ ` 与 `\\`；修复 `.replace(/\${3,}/g, () => '$$')`；修正温度正则为 `[，。；：,.;:]` 并在 `looksLikeStandaloneFormulaLine` 排除含成对 `$...$`、反引号或全角标点的行；升级 `PROTECTED_MATH_PATTERN` 支持非贪婪 `\(...\)` / `\[...\]`、严格双/单 `$` 边界与反引号行内代码；`normalizeMarkdownMath` 记录 `mathFenceCloser` 成对闭合。
3. **v2 标题单一事实源、行内公式拼接与跨 25 页分段状态延续**
   - `src/services/mineru.ts`：抽出并导出 `extractMineruHeadingLevel` 与 `extractMineruHeadingText`；`renderInlineMarkdownContent` 在相邻行内单 `$` 公式间插单空格、仅在块级 `$$` 边界插 `\n\n`；扩展 `flattenMineruPages(pages, { pageIndexOffset, state })` 支持全局页号偏移与跨分段延续 `lastTextParagraph` / `lastContentfulTable`。
   - `src/features/reader/mineruSegments.ts`、`src/features/reader/readerRag.ts`、`src/features/pdf/pdfOutline.ts`：统一复用 `extractMineruHeadingLevel` / `extractMineruHeadingText`；`splitMineruPagesIntoParts` 透传 `pageIndexOffset` 与 `carryState`。

## 验证

- **新增与更新单测**：新增 `tests/mineruCommands.test.ts`（3 项），扩展 `tests/mineruSplitMerge.test.ts`、`tests/markdownProsePreservation.test.ts`、`tests/markdownGluedLatex.test.ts`、`tests/mineruSegments.test.ts`、`tests/mineruVisualBlocks.test.ts`，同步更新 `tests/pdfViewerPageCountLifecycle.test.ts` 的 `mineru` 测试桩导出。
- **构建与类型检查**：`npm run build`（`bundle-preload.cjs` + 6 套 `tsconfig` 含 `checkJs` + `vite build`）全部通过（0 errors）。
- **代码检查**：`npm run lint` 通过（0 errors，187 warnings ≤ 206 基线）。
- **全量单测**：`npm test` 通过 — **1,674 项用例（1,664 pass，0 fail，10 skipped）**。
