# PaperQuay v{{VERSION}}

本版本在 `v0.5.2` 基础上聚焦 **MinerU 文本清洗、假上下标还原与全仓正则边界收敛**，彻底解决 PDF 文本层基线抖动造成的正文/术语表碎下标畸变，并清除首字下沉、粘连 LaTeX、行内公式自动包裹、列表拆行与次级清洗模块中的过激误伤。

## 核心更新

### 1. MinerU 假 `<sub>` / `<sup>` 两层精准清洗
- **消除正文与术语表碎下标畸变**：重构 `src/utils/markdown.ts` 中的 `sanitizeFakeSuperscripts`（仅作用于代码块与数学区之外），以“形态精准还原 + 块级基线抖动兜底”两层策略清理 MinerU 在 `is_ocr: false` 下产出的假 `<sub>` / `<sup>`（如词中/词首/词尾碎下标、连续词串、跨引用后缀、所有格 `’<sub>s</sub>`、Unicode 数学斜体如 `𝐴<sub>𝑜</sub>𝐴` 等），同时完整保留化学式、物理量、翼型型号、引用上标、单位、作者脚注与商标符号（如 `H<sub>2</sub>O`、`C<sub>L</sub>`、`NACA 64<sub>2</sub>𝐴015`、`y<sup>+</sup>`、`<sup>[1]</sup>`、`MATLAB<sup>®</sup>`）。
- **全链路同步清洗**：将假上下标清洗接入 `src/services/mineru.ts` 的正文、图注、脚注、列表与 RAG 分块抽取路径，并修复 `remarkSuperscriptPlugin` 对大写标签 `<SUP>`/`<SUB>` 漏匹配与嵌套标签提前闭合问题。

### 2. 收敛高误伤核心正则（基于 197 篇真实论文缓存重放验证）
- **首字下沉修复（`sanitizeDropCapArtifacts`）**：限定水平空格且要求紧接小写正文，增加数学上标黑名单并对 `A`/`I` 开头施加截断词干门槛，消除跨换行误合并及 `A VTOL` → `Avtol`、`W SR =` → `Wsr =`、`A<sup>T</sup>` → `At` 等误杀（真实语料命中从 60+ 降至 4）。
- **粘连 LaTeX 拆分（`normalizeGluedLatex`）**：补全 KaTeX 内置命令与学术宏白名单，仅允许独立无参数学符号/算子作为拆分前缀，并改用零宽负向回顾 `(?<!\\)((?:\\\\)*)` 修复相邻命令漏拆（如 `\nabla\cdotu`），消除 `\textregistered`、`\textdegree`、`\mathbfit`、`\mathbbm`、`\argmax`、`\coloneqq` 等合法命令误拆（误拆率从 10/14 降至 0/4）。
- **行内裸公式包裹（`wrapInlineLatexSegments`）**：扫描前保护 URL/DOI/邮箱，拦截 `snake_case` 标识符、悬空运算符、错序括号与目录点线，拆分左右边界并修剪前导英文词与句末标点（全库包裹数从 7,104 收敛至 2,756）。
- **列表项拆分（`splitListItems`）**：移除盲目行中数字/括号编号/度数 `◦`/替换符 `\ufffd` 切分，仅在原始列表被打包为单条且存在严格递增序号时拆行，消除参考文献年份、编号与度数被拦腰斩断的问题（误拆从 3,281 降至 16）。
- **原始 LaTeX、分隔 `$` 与温度/百分比边界**：保护 `\text{...}` 内部合法空格、LaTeX 换行后的 `\\r`/`\\\end{array}`/`\\ \tag{1}` 及 `\ .` 控制空格；温度包裹仅在受保护数学区外执行（不再重复套壳 `$0.1^{\circ}\mathrm{C}.$`）；禁止百分比跨行吞并小数或 `Table 1 5%`；保护中文紧贴块公式（`根据$$E=mc^2$$可知`）、代码围栏内文本、单行 `$$...$$` 尾随文本与独立图片行。

### 3. 次级清洗与渲染模块边界加固
- `src/utils/katexConfig.ts`：`balanceLeftRightDelimiters` 改用零宽回顾并补全 `<`/`>`、`\lbrace`/`\rbrace`、`\lbrack`/`\rbrack` 与箭头类伸缩定界符。
- `src/utils/safeHtml.ts` 与 `src/features/reader/readerQaCitations.ts`：拦截多词货币区间（如 `$5.00 in Q1 and $10.00`、`$5 million to $10 million`），防止误渲染为 KaTeX 公式。
- `src/utils/text.ts`、`src/services/pdfMetadata.ts`、`electron/backend/aiCommands.cjs`、`src/shared/blockReparseSanitizer.cjs`：分别收敛划词空格合并、标题连字符去断词、译文前缀剥离与中文 AI 重析引导语剥离，避免误伤数字序列、标题破折号与正常学术句开头。

## 安装与升级

- **安装包**：下载 `PaperQuay-{{VERSION}}-win-x64.exe` 直接覆盖安装（仅维护 Windows x64）。
- **缓存与索引说明**：本版本不改动数据库结构、设置键名或本地 `.mineru-cache` 文件；打开已缓存论文即实时生效清洗结果，已建 RAG 索引的论文可在重建索引后同步清洗文本。若个别 PDF 原文文本层本身缺字，建议在阅读器内点击「重新识别」并开启 `强制 OCR` 或 `pipeline` 模式。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 类型检查与 `vite build`）：通过。
- `npm test`：1,718 项，1,708 通过、10 跳过、0 失败（含新增 `tests/cleaningRegexAudit.test.ts` 14 项回归测试）。
- 197 篇本地真实论文 MinerU 缓存（302,146 块）只读重放：SUAVE 论文假 `<sub>` 5,441 → 0，全库 `<sub>` 12,181 → 634，列表行中误拆 3,281 → 16，`\text{...}` 空格误删 25+ → 0，`normalizeGluedLatex` 合法命令误拆 10/14 → 0/4。

## 已知限制与待验收项

- 只发布和维护 Windows x64 安装包；Windows 安装包未代码签名。
- 本轮未在最终打包后的 Windows 安装版窗口执行手工逐页目视验收，安装后建议重点打开此前出现碎下标的论文（如 SUAVE）及含公式、参考文献列表的论文抽检阅读渲染效果。
