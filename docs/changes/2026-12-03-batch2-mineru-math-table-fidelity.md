# 2026-12-03 - Batch 2（P1）：表格公式渲染、全仓库统一 KaTeX 学术宏、表格转换收口与文档结构保真

- 分支：`feat/mineru-math-table-fidelity`（基于含 Batch 1 的 `main` `5c883af`）
- 关联计划：[docs/plans/2026-12-02-mineru-parse-normalization-and-typography-optimization.md](../plans/2026-12-02-mineru-parse-normalization-and-typography-optimization.md)（§2 Batch 2）

## 现象与根因

1. **HTML 表格公式裸露与截图堆叠**：`TableContentComponent` 仅做白名单清洗后直接注入 HTML，单元格内 `$...$` / `\(...\)` 未经 KaTeX 渲染；`safeHtml.ts` 将 `<math>` 连子树丢弃；表格上方无条件堆叠原表截图且未独立呈现 `table_footnote`。
2. **KaTeX 宏与预处理缺失且分散**：全仓库 6 处 KaTeX 渲染点均未配置常用学术宏（`\bm`、`\label`、`\nonumber`、`\mbox`、`\degree`、`\celsius`、`\mathbbm` 等），独立公式 `throwOnError: true` 遇少量未支持宏即整块崩溃红框；`BlockReparseModal` 漏传 `remarkSuperscriptPlugin`。
3. **表格转换两套实现与表格翻译缺失**：`mineru.ts` 与 `markdown.ts` 各自维护一套 `htmlTableToMarkdown`，旧版忽略 `colspan`/`rowspan` 且两套均剥离 `<sup>`/`<sub>`；`markdown.ts` 残留未使用的单篇论文特化死代码 `reconstructNomenclature` 与硬编码路径优化变量规则；表格翻译在存在 `table_caption` 时漏翻表体与表注。
4. **结构语义降级**：所有标题硬编码 `##`，缺少 H3/H4；`code` 与 `algorithm` 未显式归类、缩进丢失且 `algorithm` 被 `\n\n` 拆散；有序列表编号被剥除且 `\btext\s+(?=[\u4e00-\u9fff])` 误伤正文；手动编辑后的列表仍被二次调用 `renderListMarkdownContent`；图注/表注硬拼中文前缀 `**图片说明** ` / `**表格说明** `。

## 修改

1. **全仓库统一 KaTeX 学术宏与 D4 优雅降级**
   - 新增 `src/utils/katexConfig.ts`：导出 `ACADEMIC_KATEX_MACROS`（`\bm`、带单参吞噬的 `\label`、`\nonumber`、`\notag`、`\mbox`、`\degree`、`\celsius`、`\mathbbm`、`\RR`/`\NN`/`\ZZ`/`\EE` 等）、`createAcademicKatexMacros`（浅拷贝防 `\def` 跨公式污染）、`preprocessLatexForKatex`（`eqnarray` → `aligned`、`{\rm}`/`{\bf}` 字体规范、不配平 `\left`/`\right` 自动补 `.`、`\tag` 位置归一化）、`renderAcademicKatex`（D4：先 `throwOnError: true`，失败回退 `throwOnError: false` 保留可读渲染并标记 `degraded`）及 `remarkPreprocessKatex`。
   - 统一接入全部 6+ 处渲染点：`EquationContentComponent`、`MarkdownContentComponent`、`BlockReparseModal`（补齐 `remarkSuperscriptPlugin`）、`assistantSidebarPrimitives`、`assistantSidebarChat`（`renderSandboxKatex`）、`NoteMathText` 及 Tiptap `BlockMath`/`InlineMath`。`EquationContentComponent` 在 `degraded` 时于公式下方展示紧凑提示条与「查看原 PDF 切片 / AI 重析」按钮。
2. **HTML 表格单元格 KaTeX 渲染与 D1 默认切换**
   - `src/utils/safeHtml.ts`：`<math>` 优先提取 `<annotation encoding="application/x-tex">` 为安全文本节点（无 annotation 降级保留纯文本，剔除嵌套危险标签）；新增 `renderMathInSanitizedTableHtml` 与 `sanitizeAndRenderMineruTableHtml`，严格遵循「先白名单 DOM 清洗 → 再仅对纯文本节点注入可信 KaTeX（`trust: false`）」。
   - `src/features/blocks/blockViewerContent.tsx`（`TableContentComponent`）：按 D1 有可用渲染 HTML 时默认仅展示渲染表格，顶部提供「渲染表格 / 原表截图 / 上下对照」一键切换，下方独立呈现 `tableFootnote`；无 HTML 时自动回退原表截图。
3. **收口统一 `htmlTableToMarkdown`、清理过拟合死代码与统一表格翻译**
   - `src/utils/markdown.ts` & `src/services/mineru.ts` & `src/features/blocks/BlockViewer.tsx`：将 `htmlTableToMarkdown` 统一收口至 `src/utils/markdown.ts`（`mineru.ts` 直接 re-export），保留二维 `occupied` 网格展开 `colspan`/`rowspan` 与完整 HTML 实体解码，新增保留 `<sup>`/`<sub>`、`$...$` 公式与 `<math>` TeX 注解。
   - 删除 `src/utils/markdown.ts` 中无生产调用者的 `reconstructNomenclature`、死函数 `compactLatexSpaces` 及 `normalizeTranslatedInlineLatex` 中针对单篇路径优化论文的硬编码规则；收窄 `compactOcrMathSpaces` 保护 `\text{}` / `\mathrm{}` / `\mbox{}` / `\operatorname{}`。
   - 表格翻译 `extractTranslatableMarkdownFromMineruBlock` 按 `[table_caption, htmlTableToMarkdown(tableHtml), table_footnote]` 结构化输出（超长表格自动保留标题 + 表头 + 表注，避免拖垮翻译批次），并在 `electron/backend/prompts/translationPrompt.cjs` 明确保留 GFM 表格结构约定。
4. **文档语义结构保真**
   - `src/services/mineru.ts`、`src/types/reader.ts`、`src/features/blocks/blockViewerContent.tsx`：标题按 `extractMineruHeadingLevel` + 编号启发式映射 H1–H4（补齐 `h3`/`h4` 样式）；`normalizeRawBlockType`/`mapFlatContentType` 显式保留 `code` 与 `algorithm`，`code` 输出保留缩进与语言的 fenced code block，`algorithm` 保留原始行缩进并通过专用 `AlgorithmContentComponent` 伪代码卡片渲染；列表区分有序编号（`1.`、`1)`）、前置标记（`(1)`、`[1]`、`a)`）与无序项目，移除 `\btext\s+(?=[\u4e00-\u9fff])` 误切并在 `customOverrideMarkdown` 存在时不再二次调用 `renderListMarkdownContent`；移除 `**图片说明** ` / `**表格说明** ` 硬编码中文前缀，图片说明改用语义 `<figcaption>`。

## 旧测试调整说明（符合计划 §4.1）

- 删除 `tests/superscript.test.ts` 中 `reconstructNomenclature parses collapsed nomenclature paragraph into markdown table` 及 `tests/markdownProsePreservation.test.ts` 中对 `reconstructNomenclature` 的直接断言：原因是计划 §2.3 明确清理无任何生产代码调用的单篇论文特化死代码 `reconstructNomenclature`；`markdownProsePreservation.test.ts` 对 `normalizeMarkdownMath` 的正文/术语表不误转表格保护断言全部保留并新增 `\text{}`/`\mathrm{}` 保护测试。

## 验证

- **新增与更新单测**：新增 `tests/katexConfig.test.ts`（5 项），扩展 `tests/safeHtml.test.ts`、`tests/htmlTableToMarkdown.test.ts`、`tests/mineruVisualBlocks.test.ts`、`tests/markdownProsePreservation.test.ts`。
- **构建与类型检查**：`npm run build`（`bundle-preload.cjs` + 6 套 `tsconfig` 含 `checkJs` + `vite build`）全部通过（0 errors）。
- **代码检查**：`npm run lint` 通过（0 errors，187 warnings ≤ 206 基线）。
- **全量单测**：`npm test` 通过 — **1,685 项用例（1,675 pass，0 fail，10 skipped）**。
