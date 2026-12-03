# 文本清洗规则与全仓正则边界收敛（v0.5.3）

- 日期：2026-12-04
- 范围：`src/utils/markdown.ts`、`src/services/mineru.ts`、`src/utils/katexConfig.ts`、`src/utils/safeHtml.ts`、`src/features/reader/readerQaCitations.ts`、`src/utils/text.ts`、`src/services/pdfMetadata.ts`、`electron/backend/aiCommands.cjs`、`src/shared/blockReparseSanitizer.cjs`、`tests/cleaningRegexAudit.test.ts`

## 背景与根因核实

针对阅读器中出现的正文与术语表碎下标/碎上标畸变（如 `Aerodynamic Verification and Validation of SUAVE` 论文渲染），逐层回溯本地 MinerU 缓存（`document-b15405d7/content_list_v2.json`）并对本地 197 篇真实论文缓存（302,146 个块）执行只读重放审计后，确认两类根因：

1. **假 `<sub>` / `<sup>` 清洗缺口**：MinerU 在 `is_ocr: false` 模式下提取部分 PDF 文本层时会因基线抖动直接输出成千上万处假 `<sub>`/`<sup>`（SUAVE 单篇含 5,441 处假 `<sub>`）；原 `sanitizeFakeSuperscripts` 对 `<sub>` 完全未清洗，且 `mineru.ts` 的图注、脚注、列表与 RAG 文本抽取未接入清洗。注：原 PDF 文本层本身缺失的字形需通过单篇「重新识别」切换 `强制 OCR` 或 `pipeline` 解决。
2. **全仓多处清洗正则过于激进**：真实语料重放暴露出首字下沉合并（94% 误伤）、粘连 LaTeX 拆分（10/14 误拆合法命令 + 消耗前置字符导致相邻命令漏拆）、行内裸公式自动包裹（误包 URL/DOI、`snake_case`、悬空运算符、错序括号与目录点线）、列表拆行（3,281 处误切参考文献年份/编号与度数 `◦`）、`\text{...}` 空格误删、温度重复套壳与次级模块过激正则。

## 关键改动

- **假 `<sub>` / `<sup>` 两层清洗与全链路接入（`src/utils/markdown.ts`、`src/services/mineru.ts`）**：
  - `sanitizeFakeSuperscripts` 移入 `transformOutsideCodeAndMath`，按“形态精准还原（跨引用后缀、连续词串、含空格/标点碎块、所有格、词中/词首/词尾含 Unicode 数学斜体）+ 块级基线抖动兜底”清理假 `<sub>`/`<sup>`，完整保留化学式、物理量、翼型型号、引用上标、单位、作者脚注与商标符号。
  - 在 `mineru.ts` 的 `extractTypedContentText`、`renderListMarkdownContent`、`toMarkdownFragment` 与 `extractTextFromMineruBlock` 中统一接入清洗；修复 `remarkSuperscriptPlugin` 大写标签与嵌套标签闭合逻辑。
- **核心数学与排版正则边界收敛（`src/utils/markdown.ts`、`src/services/mineru.ts`）**：
  - `sanitizeDropCapArtifacts`：仅水平空格、要求后续小写英文正文、数学上标黑名单、`A`/`I` 截断词干门槛。
  - `normalizeGluedLatex`：扩充 KaTeX 与学术宏白名单，限定独立无参数学符号/算子前缀，改用零宽负向回顾 `(?<!\\)((?:\\\\)*)` 避免消耗前置字符。
  - `wrapInlineLatexSegments`：保护 URL/DOI/邮箱，拦截 `snake_case`、悬空运算符、错序括号与目录点线，拆分左右边界并修剪前导词与句末标点。
  - `splitListItems`：取消盲目行中数字/编号/度数 `◦`/`\ufffd` 切分，仅在打包单条列表中按严格 `+1` 递增序号拆分。
  - `normalizeRawLatexExpression`、`normalizeMineruFragmentedMathText`、`normalizeSeparatedDollarLine`、`separateCollidingDollarMath`、`normalizeMarkdownMath`：保护 `\text{...}` 内部空格、`\\r`/`\\\end{array}`/`\\ \tag{1}`/`\ .`、已有温度公式、小数与编号后的百分比、中文紧贴块公式、代码围栏、单行 `$$...$$` 尾随文本与独立图片行。
- **次级模块过激正则收敛**：
  - `src/utils/katexConfig.ts`：`balanceLeftRightDelimiters` 改用零宽回顾并补全 `<`/`>`、`\lbrace`/`\rbrace`、`\lbrack`/`\rbrack` 与箭头伸缩定界符。
  - `src/utils/safeHtml.ts`、`src/features/reader/readerQaCitations.ts`：增强多词货币区间识别，避免误渲染为 KaTeX 公式。
  - `src/utils/text.ts`、`src/services/pdfMetadata.ts`、`electron/backend/aiCommands.cjs`、`src/shared/blockReparseSanitizer.cjs`：分别收敛划词空格合并、标题连字符拼接、译文前缀剥离与中文重析引导语剥离。
- **回归测试**：新增 `tests/cleaningRegexAudit.test.ts`（14 项测试覆盖全部修复点与真实样本）。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 类型检查与 `vite build`）：通过。
- `npm test`：1,718 项，1,708 通过、10 跳过、0 失败。
- 197 篇真实论文缓存（302,146 块）只读重放对比：SUAVE 假 `<sub>` 5,441 → 0，全库 `<sub>` 12,181 → 634，`sanitizeDropCapArtifacts` 60+ → 4，`normalizeGluedLatex` 误拆 10/14 → 0/4，`\text{...}` 空格误删 25+ → 0，`splitListItems` 行中误拆 3,281 → 16，`wrapInlineLatexSegments` 7,104 → 2,756。
- 验证边界：未修改用户本地 `.mineru-cache`，未在最终打包后的 Windows 安装版窗口逐页手工目视验收，由发布后安装抽检。
