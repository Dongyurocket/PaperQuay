# 识别结果规则清洗与正则化优化落地（Batch 1–4）

- 日期：2026-12-07
- 对应计划：[2026-12-07 识别结果规则清洗与正则化深度审计及优化计划](../plans/2026-12-07-recognition-cleaning-and-normalization-optimization.md)
- 基线版本：`main` `43463dd`（`v0.5.5`；RAG 抽取器版本保持 `mineru-chunks-v5`，详见下方已知边界）
- 执行方式：主代理监督调度、拆分 8 个互不重叠文件域的 OpenAI Codex 子代理（`hualong/gpt-6.2-astra`）并行实施，主代理负责冲突消解、回归修复、全库只读重放与最终验收（其中 `W1A` 在写完 `src/utils/markdown.ts` 后因 1800s 超时退出，对应回归测试与 3 处收口微调由主代理补齐）。
- 设计决策：全部采纳计划推荐方案 **D1–D5**。
- 变更规模：**46 个**已跟踪文件修改、**4 个**新增源码/测试文件（`src/shared/typographyNormalize.cjs`、`src/shared/typographyNormalize.cjs.d.ts`、`tests/typographyNormalize.test.ts`、`tests/knowledgeMcpOutline.test.ts`），未新增 npm 依赖。

## 关键改动摘要

### 1. 共享排版归一与后端产物清洗（D2 / D3 / O9 / O10 / O13 / U3 / U11 / U12 / D5）
- **`src/shared/typographyNormalize.cjs`（及 `.cjs.d.ts`、`tsconfig.checkjs.json`）**：新增零 `require`（兼容 Vite `vite.sharedCjs.ts` 浏览器直转）共享模块，导出 `PAGE_DECORATION_BLOCK_TYPES`、`isPageDecorationBlockType`、`normalizeDisplayTypography`、`foldMathAlphanumerics`、`normalizeTextForSearch`、`isCompoundHyphenPrefix`、`joinHyphenatedBreak`、`dehyphenateLineBreaks`、`sanitizeHeadingTextLite`。
  - 展示层无损展开 Unicode 连字、剥离软连字符 `\u00AD`、零宽字符与非空白 ASCII 控制字符，保留 `U+1D400–1D7FF` 数学字母外观；检索层通过 `normalizeTextForSearch` 对称折叠数学字母。
  - 保守断词拼接 `joinHyphenatedBreak` 保留复合词前缀连字符（如 `aero-structural`、`medium-size`、`Multi-fidelity`），同时通过 `CLOSED_COMPOUND_STEM_PATTERNS` 正确闭合闭合复合词（如 `aerodynamics`、`slipstream`、`thermoplastic`）。
  - `sanitizeHeadingTextLite` 同步处理标题连字与连续伪 `<sub>`/`<sup>` 片段（含 `[A-Za-z0-9]` 与 `+` 连续跑道）。
- **`electron/backend/aiCommands.cjs` & `src/shared/blockReparseSanitizer.cjs`**：支持 `<think|thought|scratchpad>` 及未闭合思考块剥离；收敛译文最终标记仅在行首/受控状态下触发，避免截断正文内 `译文：` / `Result:`；`识别结果：` 仅在独占首行时剥离。
- **`electron/backend/mineruContentList.cjs` & `electron/backend/mineruMerge.cjs`**：新增 `remapAssetPathValuesDeep` 仅改写资产路径、排除远程 URL scheme、统一 `images/` 前缀；Markdown 图片路径改写改用平衡括号扫描（支持 `images/fig(1).jpg`）。
- **`electron/backend/mineruCommands.cjs`**：移除裸 `includes('200')` 限页误判，改用明确页数上限正则。

### 2. 公式、Markdown 清洗与 KaTeX 预处理（D1 / D5 / O1–O7 / O12 / U2 / U4 / U5 / U12 / D1）
- **`src/utils/markdown.ts`**：
  - 将 `mergeSpacedLatexControlWords` 收窄至无歧义多字母命令集 `SPACED_MERGEABLE_LATEX_WORD_SET`，消除对合法控制空格 `\ ` + 单字母变量及 `\ ref` 的误合并；保护尾随控制空格 `\ }` 不被压成 `\}`。
  - 新增花括号深度扫描器 `scanLatexTextCommands` 保护含嵌套花括号的 `\text{...}` / `\mathrm{...}`；导出 `isLikelyCurrencySpan` 并统一奇偶反斜杠 `\$` 与同行货币对保护。
  - `wrapInlineLatexSegments` 拦截 3+ 段 `snake_case` 代码标识符、为自动包裹的多字符上下标补齐花括号、避免误包中文数值区间 `~`；`compactOcrMathSpaces` 改为仅水平空白且不吞并小数后独立单位数字（如 `-0.00276 1 / s`）。
  - `normalizeMarkdownMath` 新增 `skipOcrHeuristics` 选项；修复多行 `$$ tail` 吞并、列表内 `- $$` 闭合、4 空格缩进代码块与多反引号代码围栏边界；`htmlTableToMarkdown` 改用栈式 HTML 扫描避免 `<`/`>` 截断；补全 `HTML_NAMED_ENTITIES`、温度/角度、`remarkSuperscriptPlugin` 与 `normalizeExplicitMathSyntax` 边界。
  - `sanitizeFakeSuperscripts` 将交叉引用后处理移至 Layer 2 之后，修复全部 `normalizeMarkdownMath` 非幂等块；保留 `thrust<sub>fraction</sub>`、`mint<sub>f</sub>`、`A<sup>T</sup>B` 等低密度合法上下标；`sanitizeDropCapArtifacts` 增加模块级 `DROP_CAP_ACRONYM_BLOCKLIST` 与 `TRUNCATED_AI_DROP_CAP_PREFIX_PATTERN`（保留 `J ESDU`、`A ALGORITHM`）。
- **`src/utils/katexConfig.ts`**：
  - `normalizeLegacyTexFonts` 在前导宏/上下标场景下保留外层 `{}`（修复 `\bar{\bf f}` 等 10 条重音公式崩溃）。
  - 扩充 `ACADEMIC_KATEX_MACROS`（`\mathbfit`、`\textdegree`、`\textmu`、`\framebox`、`\eqref`、`\ref`）；按 D5 将 `displayMode` 中含 `>= 2` 个 `\tag` 的公式转为行内编号标签（`\quad (k)` / `\quad k`）；补齐重复上下标分组。
  - 用递归嵌套环境栈扫描器（`balanceLeftRightUnit` / `balanceLeftRightEnvBody` / `findMatchingEnvEnd`）重写 `balanceLeftRightDelimiters`，消除早期正则切分嵌套 `array` 环境导致的 156 条回归。

### 3. 表格翻译、安全 HTML 与阅读器/笔记渲染（D4 / O11 / O12 / U1 / U10 / D7）
- **`src/utils/tableTranslation.ts`**：`scanTableLeafCells` 与 `extractTranslatableCellText` 增加 HTML5 标签开端守卫与单元格公式保护，支持嵌套 `<table>` 外层前后正文（`Outer` / `After`）抽取与回写，补齐 MathML `<mfrac>` 降级文本。
- **`src/utils/safeHtml.ts`**：保持安全转义顺序不变，DOMParser 之前仅对数学区内紧贴字母的 `<` 转义；复用 `isLikelyCurrencySpan` 与奇偶反斜杠判定；增加 MathML 递归降级提取。
- **`src/features/notes/NoteMathText.tsx`**：推进扫描游标保留尾随正文，补齐奇偶 `$` 与 `isLikelyCurrencySpan` 保护。
- **`src/features/blocks/blockViewerContent.tsx`、`BlockReparseModal.tsx`、`BlockViewer.tsx`、`blockViewerWindow.ts`、`src/types/reader.ts`**：对人工编辑/AI 重析覆盖块透传 `skipOcrHeuristics: true`；统一通过 `isPageDecorationBlockType` 识别 `page_aside_text`（默认高度 `40`）。

### 4. MinerU 解析、OCR 回退、MCP 大纲与 FTS/RAG 检索（O8 / O13 / U3 / U6–U9 / U12 / D2–D4 / D6 / D8 / D9）
- **`src/services/mineru.ts`、`src/features/reader/mineruOcrFallback.ts`、`src/utils/bbox.ts`**：收敛 `isMineruListMetadataNoise` 不误删合法列表项；保留图片/图表块同时存在的 `image_caption` 与 `image_footnote`；过滤 `page_aside_text`（边栏下载戳/水印如 `<institution>` 下载记录）；修复空页字典、`middle.json` `raw_type`、flat 适配、span 拼接、标题别名择一、空首选字段与 OCR 语种/空块回退。
- **`electron/mcp/knowledgeMcpService.cjs`**：`collectMineruOutline` 接入 `parse-edits`（支持 `textOverride` / `deleted`）并对未覆写标题应用 `sanitizeHeadingTextLite`。
- **`electron/backend/rag/schema.cjs`、`indexing.cjs`、`src/shared/ragQueryUtils.cjs`**：将 `rag_chunks_fts` 升级为独立内容表，通过 `rag_store_meta` 在打开数据库时自动迁移并从 `rag_chunks` 回填经 `normalizeTextForSearch` 折叠的检索文本，同时保持 `rag_chunks.text` 原始展示文本不变；`ragQueryUtils.cjs` 内联零 `require` 对称归一函数并补齐多字母下标符号变体（如 `Re_c`、`SPL_max`）。
- **`src/features/reader/readerRag.ts`、`src/services/pdfMetadata.ts`、`src/features/literature/importMetadata.ts`、`src/utils/text.ts`、`src/services/summarySource.ts`、`src/features/reader/readerQaCitations.ts`**：接入 `isPageDecorationBlockType` 与 `joinHyphenatedBreak`；收敛通用标题占位词、`Abstract:` 剥离、`"Last, First"` 姓名拆分与 8 人作者清空阈值；收紧单字母划词空格合并（`>= 4` 字符，保留 `A B C`）；`summarySource.ts` 改为 PDF.js 几何间距拼接；`readerQaCitations.ts` 要求裸 `[1, 2]` 全部命中已知引用且排除向量/数组上下文。

### 5. 回归测试
- 新增 `tests/typographyNormalize.test.ts` 与 `tests/knowledgeMcpOutline.test.ts`（采用仓库既有 MCP `.test.ts` 约定，避免 `tsconfig.tests.mjs.json` 级联拉入未纳入 checkJs 白名单的 `electron/backend/*.cjs`）。
- 扩展 `tests/cleaningRegexAudit.test.ts`、`tests/katexConfig.test.ts`、`tests/tableTranslation.test.ts`、`tests/safeHtml.test.ts`、`tests/readerMarkdownComponents.test.ts`、`tests/mineruVisualBlocks.test.ts`、`tests/mineruContinuations.test.ts`、`tests/mineruSegments.test.ts`、`tests/mineruSplitMerge.test.ts`、`tests/mineruCommands.test.ts`、`tests/blockReparse.test.ts`、`tests/translationSource.test.ts`、`tests/ragStore.test.ts`、`tests/ragRetrievalQuality.test.mjs`、`tests/pdfMetadataPreview.test.ts`、`tests/importMetadata.test.ts`、`tests/readerRagContext.test.ts`。

## 197 篇真实语料只读重放对比

重放范围：本地只读 `.mineru-cache` 共 **197 篇** `content_list_v2.json` / **23,699 页**（`21,462` 数组页 + `2,237` 字典页）/ **301,643 个块** / **118,391 条公式**（`28,363` 独立 + `90,028` 行内）/ **3,475 个表格块（217,059 个单元格）** / **14,516 个列表块**。

| 指标 | 基线（`43463dd` / v0.5.5） | 改动后 | 变化 |
| :--- | :--- | :--- | :--- |
| 独立公式 KaTeX 严格失败（`28,363` 条） | `147` 原始 → `138` norm → `138` 最终 | `144` 原始 → `135` norm → **`46` 最终** | −92（−66.7%） |
| 行内公式 KaTeX 严格失败（`90,028` 条） | `55` 原始 → `84` norm → `93` 最终 | `45` 原始 → `44` norm → **`39` 最终** | −54（−58.1%） |
| 公式严格失败总计（`118,391` 条） | **`231`**（通过率 `99.80%`） | **`85`**（通过率 **`99.93%`**） | −146（−63.2%） |
| 清洗/预处理自伤回归条数 | **`40`**（norm 30 + pre 10） | **`0`**（norm 修 10 坏 0；pre 修 94 坏 0） | 归零 |
| `tableTranslation` `<`/`>` 奇数 `$` / 截断槽位 | **`27` / `26`** | **`0` / `0`** | 归零 |
| `htmlTableToMarkdown` `<`/`>` 丢单元格 | **`2`** | **`0`** | 归零 |
| `normalizeMarkdownMath` 非幂等块 | **`8`** | **`0`** | 归零 |
| 行内包裹未加花括号多字符上下标 | **`175`** | **`0`** | 归零 |
| 3+ 段 `snake_case` 误包 | **`8`** | **`0`** | 归零 |
| 中文数值区间 `~` 误包 | **`11`** | **`1`**（仅合法单位连接 `$l = 1.115 ~m$`，中文区间 `0`） | 误包归零 |
| 小数后单位数字吞并（`-0.00276 1 / s`） | `- 0.002761 / s` | `- 0.00276 1 / s` | 已保留 |
| 正文/标题残留（连字 / `\u00AD` / 零宽 / 控制符） | `8,910` / `385` / `185` / `2,686` | **`0` / `0` / `0` / `0`** | 归零 |
| 数学字母 `U+1D400–1D7FF`（展示保留 / 检索残留） | `12,063` 原始 | 展示保留 `11,973` / 检索残留 **`0`** | 对称折叠 |
| 数学区外 `<sub>` / `<sup>` 残留 | `25,091 → 882` / `7,552 → 3,779` | `25,091 → 690` / `7,552 → 3,773` | 合法项保留 |
| Drop Cap 改动（真阳性 / 误杀） | `4`（含 `J ESDU → Jesdu` 误杀） | **`3`**（`3/3` 全真阳性，`J ESDU` 保留） | 误杀归零 |
| `page_aside_text` 过滤命中 | `0 / 869` | **`869 / 869`** | 100% |
| 图片块同时保留图注与图脚注 | `0 / 250` | **`250 / 250`** | 100% |
| MCP 标题残留（连字 / 伪上下标） | `59` / `10` | **`0` / `0`** | 归零 |

> 注：改动后 `rawFail` 相对基线减少 `13` 条（独立 `147 → 144`、行内 `55 → 45`），原因是 `ACADEMIC_KATEX_MACROS` 新增了 `\mathbfit` 等 6 个宏定义，在归一化前即已消除该部分未定义控制序列报错。

## 验证结果

- `npm run lint`：**通过**（`0 error` / `187 warning`，基线阈值 `206`）。
- `npm run build`（`bundle-preload.cjs` + 6 套 `tsconfig` 含 `tsconfig.checkjs.json` 与 `tsconfig.tests.mjs.json` + `vite build` 2,694 modules）：**通过**（exit 0）。
- `npm test`：**通过**（`1,780` 项：`1,770` 通过、`0` 失败、`10` 跳过、`0` 取消、`0` todo，耗时 `30.50 s`）。
- 197 篇真实语料只读回放（`audit_exact.mjs` 与 `audit_postfix.mjs`）：**均通过**（exit 0，未改动 `.mineru-cache`）。

## 影响提示与已知边界

1. **翻译缓存指纹预期变化**：含 Unicode 连字的文献（`22 / 197` 篇）在展示层展开连字与剥离零宽字符后，对应块的源文本指纹会变化并触发修正性重译，属计划 §4.1 预期行为。
2. **RAG 索引版本暂未递增**：`src/shared/ragIndexVersions.cjs` 仍保持 `mineru-chunks-v5`。FTS5 独立内容表会在打开数据库时通过 `rag_store_meta` 自动迁移并按 `normalizeTextForSearch` 回填；但历史已写入 `rag_chunks` 的旧 `page_aside_text` 边栏块需手动重建索引或后续将版本升至 `mineru-chunks-v6` 后才会清除。
3. **MCP 大纲 `parse-edits` 哈希校验边界**：后端暂未复用渲染进程的原始块内容哈希辅助函数，因此 `electron/mcp/knowledgeMcpService.cjs` 的 `collectMineruOutline` 当前对格式合法的 `parse-edits` 条目（`textOverride` / `deleted`）直接生效，未做原始块内容哈希比对。
4. **本地未跟踪 `packaging/mcp` 产物**：本地既有未跟踪的 `packaging/mcp` bundle 版本为 `0.5.1`（与 `package.json` `0.5.5` 不一致），属改动前既有状态，本次未运行 `npm run mcp:bundle`。
5. **桌面端手工目视抽检待完成**：本次未启动打包后的 Windows 桌面窗口逐页手工抽检，建议安装或 `dev` 启动后抽检含密集公式、含 `<`/`>` 表格、边栏水印、中文区间 `~` 与手改 `<sub>` 的真实文献各 1 篇。
6. **未执行 Git 提交/推送**：工作区改动保留在本地待审阅；既有未跟踪文档 `docs/plans/2026-12-04-mcp-retrieval-fidelity-and-integration-remediation.md` 保持原样未触碰。
