# 识别结果规则清洗与正则化深度审计及优化计划

- 日期：2026-12-07
- 状态：**已实施（`4caddff`，Batch 1–4 与 D1–D5 全部落地）并随 `v0.5.6`（`af4b687`）发布；`lint` / `build` / `test` / 197 篇全库只读重放已通过；待桌面端手工抽检**
- 变更记录：[2026-12-07 识别结果规则清洗与正则化优化落地](../changes/2026-12-07-recognition-cleaning-and-normalization-optimization.md)
- 代码基线：`main` `43463dd`（`v0.5.5`；当前 RAG 抽取器版本 `mineru-chunks-v5`）
- 审计方式：主代理逐文件核验 + 3 个只读 OpenAI Codex 子代理（`hualong/gpt-6.2-astra`）并行分域审计 + 本地真实 MinerU 缓存只读全量重放（**未修改任何源码、缓存或数据库**）
  - 真实语料重放范围：`content_list_v2.json` 共 **197 篇** / **23,699 页**（`21,462` 数组页 + `2,237` 字典页）/ **301,643 个块** / **118,391 条公式**（`28,363` 独立 + `90,028` 行内）/ **3,475 个表格块**（`3,185` 含 `html`、`146` 含 `table_body`，共 **217,059 个单元格**）/ **14,516 个列表块**
- 关联文档：
  - [2026-12-02 MinerU 识别链路、后处理正则化与排版美观度综合优化计划](2026-12-02-mineru-parse-normalization-and-typography-optimization.md)（v0.5.0 已完成 Batch 1–3）
  - [2026-12-04 文本清洗规则与全仓正则边界收敛（v0.5.3）](../changes/2026-12-04-text-cleaning-and-regex-hardening.md)
  - [2026-12-04 结构化 HTML 表格保排版全文翻译与三线表渲染（v0.5.4）](../changes/2026-12-04-structured-table-layout-translation.md)
  - [2026-11-27 统一有效块文本（C 方案）](2026-11-27-unified-effective-block-text.md)

---

## 0. 结论与源码/语料核验台账（先看这一页）

经过 v0.5.0–v0.5.4 四轮治理后，PaperQuay 既有核心清洗（如 `sanitizeFakeSuperscripts` 将全库 `<sub>` 从 `25,091` 压降至 `882`、`normalizeGluedLatex` 命中 `10/10` 全为真阳性）已显著改善阅读可用性；但在 **`v0.5.5` 全链路复核与 301,643 块真实语料重放**后，仍检出 **34 项去重后的实质问题**（过度清洗 **13** 项、清洗不足 **12** 项、链路割裂/非幂等 **9** 项），其中 **4 项 P0 正在对真实文献造成可复现的公式崩溃或表格内容截断**：

1. **公式清洗“越洗越坏”（P0，O1–O3）**：在 118,391 条真实公式的 KaTeX 严格模式（`throwOnError: true` + `ACADEMIC_KATEX_MACROS`）重放中：
   - **独立公式（`28,363` 条）**：原始失败 `147` → 经 `normalizeRawLatexExpression` 降至 `138`（净修 `9`）→ 经 `preprocessLatexForKatex` 保持 `138`（其中 **`89/138 = 64.5%`** 为 `Multiple \tag`）。
   - **行内公式（`90,028` 条）**：原始失败 **`55`** → 经 `normalizeRawLatexExpression` **恶化至 `84`（`+29`）** → 经 `preprocessLatexForKatex` **进一步恶化至 `93`（累计 `+38`，增幅 `+69.1%`）**。
   - **逐条唯一公式精确归因（算术完全闭环）**：
     - `normalizeRawLatexExpression` 共修复 `10` 条，但**亲手打坏 `30` 条**（净 `+20`）：`mergeSpacedLatexControlWords` 误合并合法控制空格 `\ ` + 单字母变量（**`24` 条**）与 `\ ref`（**`2` 条**，如 `x_{MAC\ ref}` → `x_{MAC\ref}`）；`.replace(/\s+\}/g, '}')` 把尾随 `\ }` 压成 `\}`（**`4` 条**）。
     - `preprocessLatexForKatex` 共修复 `1` 条，但**亲手打坏 `10` 条**（净 `+9`）：`normalizeLegacyTexFonts` 把 `{\bf f}` 替换为无外层花括号的 `\mathbf{f}`，导致 `\bar{\bf f}` → `\bar\mathbf{f}`、`\dot{\bf \Phi}` → `\dot\mathbf{\Phi}` 等重音公式全部崩溃（**`10/10` 条**）。
2. **HTML 表格公式内未转义 `<`/`>` 导致静默截断（P0，U1）**：217,059 个真实单元格中 `100` 个（`46` 张表）在 `$...$` 内含原始 `<`/`>`；`tableTranslation.ts` 扫描器与 `extractTranslatableCellText` 截断导致 **`27` 个槽位出现奇数 `$`（`26` 个丢失 `<`/`>` 及后续正文**，如 `$V_{flutter} < 1.15 * V_D$ based on FAR § 25.629[4]` → `$V_{flutter}`）；`htmlTableToMarkdown` 截断 **`2` 个**单元格中段（`$C_d < C_{d0}$ $C_1 > C_{l0}$` → `$C_d C_{l0}$`）。
3. **排版噪声与跨端检索缺口依然巨大（P1，U2–U9、D1–D6）**：
   - 全库仍残留 Unicode 连字 **`8,910` 处**（22 篇）、数学字母 `U+1D400–1D7FF` **`12,063` 字符**（22 篇 / 3,016 块）、控制字符 **`2,686` 处**（32 篇）、软连字符 **`385` 处**（5 篇）、零宽字符 **`185` 处**（4 篇，直接破坏 DOI/URL）、块内跨行断词 `-\n` **`4,189` 处**（45 篇，其中 **`745` 处 / `17.8%`** 为复合词前缀，**不可盲删**）；FTS 索引与查询缺少对称字符归一。
   - 独立公式 **`89` 条**因 `Multiple \tag` 失败；`\text{...}`/`\mathrm{...}` 含嵌套花括号 **`1,097` 条**漏保护；同行货币对 **`57` 处**与转义 `\$` **`3` 处**误触发数学保护；`wrapInlineLatexSegments` 产生 **`175` 处**未加花括号多字符上下标、**`11` 处**中文区间 `~` 变空格、**`8` 处** 3+ 段 `snake_case` 代码误包。
   - **`869` 个 `page_aside_text`** 边栏下载戳/水印未被 4 处页面装饰集过滤；**`250` 个图片/图表块**因图注优先返回而丢失 `image_footnote`；MCP `get_paper_outline`/`get_paper_brief` 绕过 `parse-edits` 与标题清洗（暴露 **`10` 个**可洗伪上下标标题、**`59` 个**连字标题）；`normalizeMarkdownMath` 存在 **`8` 处**真实非幂等块。
4. **次级清洗模块存在局部过激与漏洗（P1–P2）**：`aiCommands.cjs` 译文截断与 `<thought>` 正文泄漏、`NoteMathText` 丢后文、`mineruMerge.cjs` 误改正文与漏 `images/` 前缀、`parseMineruPages` 空页字典退化、`middle.json` `raw_type` 泄漏、`pdfMetadata.ts` 标题/作者过激规则、`readerQaCitations.ts` 数组误链等。

### 0.1 识别清洗全链路与问题热区总图

```mermaid
flowchart LR
  A["MinerU 产物<br/>v2 / v1 / middle / full.md"] -->|"U7 空页字典 / U8 raw_type<br/>D4 flat适配 / O10,D5 分卷改写"| B["mineru.ts<br/>parse / flatten / extract"]
  A -.->|"D6 选源短路 / U9 空块漏OCR"| OCR["mineruOcrFallback.ts"]
  B -->|"O8 列表误删 / U6 aside漏滤<br/>D3 图脚注丢失 / U3 连字断词"| C["markdown.ts<br/>清洗与正则化"]
  C -->|"O1-O3 公式自伤(40条)<br/>O4-O7 误包与围栏<br/>U4 货币/转义 / U5 嵌套保护<br/>D1 非幂等(8块)"| D["渲染层<br/>BlockViewer / katexConfig / safeHtml"]
  D -->|"U2 Multiple \\tag(89条)<br/>U10 MathML / O11 NoteMathText<br/>O12 手改被二次启发式清洗"| UI["阅读器 / 笔记摘录"]
  B -->|"U1 表内公式 < > 截断(27槽)"| TR["tableTranslation.ts<br/>+ aiCommands.cjs (O9,U11)"]
  B -->|"U3 FTS缺对称归一<br/>O13 复合词连字符"| RAG["readerRag / indexing / ragQueryUtils"]
  A -.->|"D2 绕过 parse-edits 与标题清洗"| MCP["MCP outline / brief"]
  PDF["PDF.js 文本层"] -->|"O13 标题/作者/选区<br/>U12 文本项硬加空格"| META["pdfMetadata / text / summarySource"]
```

### 0.2 过度清洗台账（O1–O13，Over-Cleaning）

| 编号 | 级别 | 问题摘要 | 源码位置与函数 | 核验方式 | 语料/最小复现证据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **O1** | **P0** | `mergeSpacedLatexControlWords` 误合并合法控制空格 `\ ` | `src/utils/markdown.ts:171-175, 1261-1313` | 源码 + 全库重放 | 15 个单字母宏（`u`:73、`v`:16、`S`:12、`P`:10、`R`:9、`d`:8、`c`:7、`j`:6、`N`:4、`o/i/t/H/O`:各3、`Z`:1，共 161 token）直接打坏 **24 条**唯一行内公式（如 `V_c=0.7\ v_h` → `\v_h`、`ds = V \ dt` → `\d t`）；普通下标词 `\ ref` 打坏 **2 条**（`x_{MAC\ ref}` → `x_{MAC\ref}`） |
| **O2** | **P0** | `normalizeLegacyTexFonts` 剥掉外层花括号致重音公式崩溃 | `src/utils/katexConfig.ts:98-106` | 源码 + 全库重放 | 命中 `23` 处、直接打坏 **10 条**唯一行内公式（`\bar{\bf f}` → `\bar\mathbf{f}`、`\dot{\bf \Phi}` → `\dot\mathbf{\Phi}`、`\tilde{\bf A}`、`\hat{\bf n}`、`\vec{\cal T}`、`\widehat{\sf E}`） |
| **O3** | **P0** | `.replace(/\s+\}/g, '}')` 把尾随控制空格 `\ }` 压成 `\}` | `src/utils/markdown.ts:372` | 源码 + 全库重放 | 命中 `6` 处、直接打坏 **4 条**唯一公式（`x_{w, \ }` → `x_{w, \}`、`{\cos \ }` → `{\cos \}`、`\left( I_B, \ }` → `\}`） |
| **O4** | **P1** | `wrapInlineLatexSegments` 漏拦 3+ 段 `snake_case` 且包裹未加花括号多字符上下标 | `src/utils/markdown.ts:521, 565-566, 641-643` | 源码 + 全库重放 | `\b` 在 `_` 处不成立，漏拦 **8 处**代码（`$derivative_init_guess=np.zeros(N)$`、`$F, with_respect_to=eta$`）；新包裹公式含 **175 处**未加花括号多字符上下标（`$k < k_max$`、`$C_Lmax = 1.6$`、`$T_R2$`、`$W = W_fuselage + W_wing$`） |
| **O5** | **P1** | `wrapInlineLatexSegments` 把中文数值区间 `~` 包成 LaTeX 不可见空格 | `src/utils/markdown.ts:570, 580` | 源码 + 全库重放 | 实测 **11 处**（`$M=0.7~0.8$`、`$M=2~3$`、`$L=2.1R~3R$`），KaTeX 将 `~` 渲染为不换行空格，区间符号静默消失 |
| **O6** | **P1** | `compactOcrMathSpaces` 跨空白/换行吞并小数后独立数字 | `src/utils/markdown.ts:347, 352` | 源码 + 全库重放 | 实测 **1 处真误杀**（`document-6303452f` p.136）：`{u}^{*} = - 0.00276 1 / s}` → `- 0.002761 / s`，把单位 `1/s` 分子焊进数值 |
| **O7** | **P1** | `normalizeMarkdownMath` 多行 `$$` 尾随正文吞并、列表闭合符丢失与缩进代码改写 | `src/utils/markdown.ts:1556-1616` | 源码 + Codex W2 实测 | `$$\nx\n$$ tail\nnext` 吞并 `tail`/`next`；`- $$\n  x\n  $$` 丢闭合 `$$`；4 空格缩进代码 `    $$x$$` 被改写为 `$$\nx\n$$`；4 反引号围栏遇内部 3 反引号提前闭合 |
| **O8** | **P1** | `isMineruListMetadataNoise` 删非英文字母后误删合法列表项 | `src/services/mineru.ts:390-398` | 源码 + Codex W1 实测 | `list_items=[{item_content:"text"},{item_content:"Keep"}]` → 仅剩 `"- Keep"`；`"1. Keep\n2. text 中文"` → `"1. Keep"` |
| **O9** | **P1** | 译文清洗 `findLastFinalTranslationMarker` 在正文任意位置截断 | `electron/backend/aiCommands.cjs:193-206, 262-272` | 源码 + Codex W3 实测 | `<think>analysis</think>第一段。译文：第二段。` → `第二段。`（`Result:` / `Translation:` 同理；`<think>` 闭合后仍置 `hasThinkOrPrefix=true`） |
| **O10** | **P1** | 分卷资源改写递归污染正文文本与远程 URL | `electron/backend/mineruContentList.cjs:91-110`、`mineruMerge.cjs:131-139` | 源码 + Codex W1 实测 | `{text:"fig.jpg"}` → `{text:"part_1_fig.jpg"}`；`{img_path:"https://host/fig.jpg"}` → `{img_path:"images/part_1_fig.jpg"}` |
| **O11** | **P1** | `NoteMathText` 残缺公式修复将游标置为全文末尾丢失后文 | `src/features/notes/NoteMathText.tsx:43-58` | 源码 + Codex W2 实测 | `值为 $\alpha，后续说明` → 仅渲染 `α`，`，后续说明` 整段丢失 |
| **O12** | **P2** | `sanitizeDropCapArtifacts` / `sanitizeFakeSuperscripts` 边界误杀与手改覆写 | `src/utils/markdown.ts:756, 785, 870, 941, 1144-1158`、`blockViewerContent.tsx:382` | 源码 + 全库重放 + W2 | Drop Cap `4` 命中中 **1 误杀**（`J ESDU` → `Jesdu`，`25%`）；低密度词尾 `<sub>` `27` 命中中 **2 误杀**（`mint<sub>f</sub>`、`thrust<sub>fraction</sub>`）；`V<sub>mean value</sub>` 在显示层连用户手改 `textOverride` 也误洗；跨学科静态边界：`A<sup>T</sup>B`、`Fe<sub>x</sub>O<sub>y</sub>`、`lb<sub>m</sub>`、`C<sub>L, max</sub>`、`argmax<sub>x</sub>` |
| **O13** | **P2** | 次级模块过激规则集合（表格/货币/列表/空壳/元数据/选区/重析/引用/限页） | 见 §3.2 / §3.4 明细 | 源码 + 全库重放 + W1/W2/W3 | ① `markdown.ts:1746` 删表格真空行；② `safeHtml.ts:185` 要求尾随空格致 `<td>$5-$10</td>` 误渲染；③ `mineru.ts:410,469` 列表续行变 `- `、`"1. See Eq. 2. for proof"` 误拆；④ `mineru.ts:1566,1615` 空壳关联跨章跨多页；⑤ `mineru.ts:1492` 跨页续段缺几何反证；⑥ `readerRag.ts:555`/`pdfMetadata.ts:276` 误删复合词连字符（跨页 `9` 处中 `2` 处 `aero-structural`/`medium-size`）；⑦ `pdfMetadata.ts:50`/`importMetadata.ts:42` `pdf` 子串拒合法标题；⑧ `pdfMetadata.ts:119` `Abstract Algebra` 删首词；⑨ `pdfMetadata.ts:142,185` `Smith, John` 拆两人、`>8` 作者整组清空；⑩ `text.ts:35` `A B C` → `ABC`；⑪ `blockReparseSanitizer.cjs:52` 误删 `识别结果：`；⑫ `readerQaCitations.ts:163` `向量为 [1, 2]` 误改引用；⑬ `mineruCommands.cjs:376` 任意 `"200"` 误判超 200 页并禁 OCR 重试 |

### 0.3 清洗不足台账（U1–U12，Under-Cleaning）

| 编号 | 级别 | 问题摘要 | 源码位置与函数 | 核验方式 | 语料/最小复现证据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **U1** | **P0** | HTML 表格翻译与 Markdown 转换未在扫描/剥标签前保护公式内 `<`/`>` | `src/utils/tableTranslation.ts:216-246, 447-462`、`src/utils/markdown.ts:1665` | 源码 + 全库重放 + W2 | 217,059 单元格中 **`100` 个（`46` 张表）**含 `<`/`>` 公式：`tableTranslation.ts` 截断 **`27` 个槽位呈奇数 `$`（`26` 个丢 `<`/`>` 及后文**，如 `Streamlined strut ( $1/6 < t/c < 1/3$ )` → `Streamlined strut ( $1/6`）；`htmlTableToMarkdown` 丢弃 **`2` 个**单元格中段（`$C_d < C_{d0}$ $C_1 > C_{l0}$` → `$C_d C_{l0}$`） |
| **U2** | **P1** | 独立公式 `Multiple \tag`（占失败 64.5%）、缺失宏、双上下标与环境外配平 | `src/utils/katexConfig.ts:14-43, 108-167` | 源码 + 全库重放 + W2 | **`89 / 138`（`64.5%`）**独立公式失败为 `Multiple \tag`（`86` 条在 `array`、`3` 条无环境）；`Double superscript/subscript` **`14` 条**；缺失宏 `\mathbfit`(5)、`\textdegree`(3)、`\textmu`(2)、`\framebox`(2)、`\eqref`/`\ref`(2)；`balanceLeftRightDelimiters` 在 `\end{aligned}` 外补 `\right.` |
| **U3** | **P1** | 正文与 RAG/FTS 缺少对称排版字符归一（连字/软连字符/零宽/控制符/数学字母） | `src/services/mineru.ts:1692`、`electron/backend/rag/indexing.cjs:143`、`ragQueryUtils.cjs:249` | 源码 + 全库重放 + W1/W3 | 实测：连字 **`8,910` 处**（22 篇：`ﬁ` 4,939 / `ﬂ` 2,467 / `ﬃ` 811 / `ﬀ` 693）、数学字母 **`12,063` 字符**（22 篇 / `3,016` 块）、控制字符 **`2,686` 处**（32 篇）、软连字符 **`385` 处**（5 篇）、零宽字符 **`185` 处**（4 篇，截断 DOI/URL）、块内 `-\n` **`4,189` 处**（45 篇，其中 `745` 处 / `17.8%` 为复合词前缀） |
| **U4** | **P1** | `PROTECTED_*` 保护正则漏判转义 `\$` 与同行货币对 `$...$` | `src/utils/markdown.ts:6-11, 1171-1246` | 源码 + 全库重放 | 实测同行货币对 **`57` 处**（`$9.5 billion and $10.2`）、转义 `\$` **`7` 处**（**`3` 处**被错误配对为保护数学区，掩盖其间正文并干扰 `remark-math`） |
| **U5** | **P1** | `protectLatexTextCommands` 不支持嵌套花括号 | `src/utils/markdown.ts:320-321` | 源码 + 全库重放 | `{[^{}]*}` 无法匹配 `\mathrm{10 m s^{-1}}`、`\text{for Re < 5\times 10^{5}}`、`\mathrm{MATLAB^{\textregistered}}`，实测 **`1,097` 条**公式漏保护 |
| **U6** | **P1** | `page_aside_text` 侧栏下载戳/水印未纳入页面装饰块 | `mineru.ts:1443`、`BlockViewer.tsx:280`、`readerRag.ts:127`、`bbox.ts:20` | 源码 + 全库重放 | 实测 **`869` 个**块（如 `"Downloaded by <institution> on <date> \| https://..."`），无法隐藏、污染 RAG/翻译，且 **`11` 处**打断段落连续性 |
| **U7** | **P1** | `parseMineruPages` 单个空页字典 `{}` 致整篇退化为 `flat` | `src/services/mineru.ts:1128` | 源码 + Codex W1 实测 | `[{}, {"0": {type:"paragraph", content:{text:"hello"}}}]` → `hello` 整篇丢失 |
| **U8** | **P1** | `middle.json` 回退泄漏 `raw_type` 到正文且丢失嵌套 `blocks` | `src/services/mineru.ts:1017-1074` | 源码 + Codex W1 实测 | `para_blocks=[{type:"text",...}]` 输出 `"Hello text"` / `"Hellotext"`；表块嵌套 `blocks` 丢失；`code`/`algorithm` 退化为 `paragraph` |
| **U9** | **P1** | OCR 降级仅计块数，空识别块漏触发 OCR 重试 | `src/features/reader/mineruOcrFallback.ts:69, 103` | 源码 + Codex W1 实测 | `[[{type:"paragraph", content:{text:""}}]]` 得 `blockCount=1`，不切 OCR |
| **U10** | **P1** | 无 TeX annotation 的 MathML 丢结构 | `src/utils/safeHtml.ts:62-87`、`markdown.ts:1644-1652` | 源码 + Codex W2 实测 | `<math><mfrac><mn>1</mn><mn>2</mn></mfrac></math>` → `12` |
| **U11** | **P2** | `aiCommands.cjs` 译文清洗漏剥 `<thought>` 正文 | `electron/backend/aiCommands.cjs:155-158, 274` | 源码 + Codex W3 实测 | `<thought>reasoning</thought>译文` → `reasoning译文` |
| **U12** | **P2** | 次级不足项（实体表、角度/华氏温度、残余假上下标、`remarkSuperscriptPlugin`、`normalizeExplicitMathSyntax`、奇偶反斜杠、多字母符号变体、语言检测、括号图片路径、PDF.js 拼词） | 见 §3.4 明细 | 源码 + 全库重放 + W1/W2/W3 | `HTML_NAMED_ENTITIES` 缺 `&rho;/&eta;/&psi;/&Gamma;` 等常见物理实体；`22` 处裸 `∘` 角度、`27` 处 `°F`、`31` 处 `°C`；`<sub>、 、</sub>` 与 `lift+<sup>cruise</sup>` 漏洗；`remarkSuperscriptPlugin:1429` 单 html 节点 `<sup>1</sup>` 误跨标签；`normalizeExplicitMathSyntax:114` 未保护 `$$...$$`；`safeHtml.ts:182` 未判连续反斜杠奇偶；`ragQueryUtils.cjs:151` `Re_c` 缺 `Re_{c}` 变体；`detectMineruLanguageFromText:39` 1000 英文+8 中文判 `'ch'`；`mineruMerge.cjs:40` `fig(1).jpg` 漏改；`summarySource.ts:64` `["aero","dynamic"]` → `aero dynamic` |

### 0.4 链路割裂与重复/非幂等清洗台账（D1–D9，Pipeline Drift）

| 编号 | 级别 | 问题摘要 | 源码位置与函数 | 核验方式 | 语料/最小复现证据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **D1** | **P1** | `normalizeMarkdownMath` 非幂等与清洗顺序倒置 | `src/utils/markdown.ts:799-804, 1520-1522` | 源码 + 全库重放 | 实测 **`8` 个真实块** `norm(norm(x)) !== norm(x)`：① `separateCollidingDollarMath` 晚于 `sanitizeFakeSuperscripts`；② `CROSS_REF_SUB_SUFFIX_PATTERN` 早于 `IN_WORD_SUB_SUP_PATTERN`（`Fig<sub>u</sub>re 2<sub>a,</sub>` 需两遍） |
| **D2** | **P1** | MCP `get_paper_outline` / `get_paper_brief` 绕过 `parse-edits` 与标题清洗 | `electron/mcp/knowledgeMcpService.cjs:523-585` | 源码 + 全库重放 + W3 | 忽略 `textOverride`；直接读取原始 MinerU JSON，实测 **`52` 个**原标题含 `<sub>`/`<sup>`（**`10` 个**可洗伪标签如 `<sub>p</sub>hase–shiftin<sub>g</sub>`）、**`59` 个**含连字直接暴露 |
| **D3** | **P1** | `image`/`chart` 有图注时静默丢弃图脚注 | `src/services/mineru.ts:336-364, 828-833` | 源码 + 全库重放 + W1 | 实测 **`250` 个真实块**同时有非空图注与非空图脚注，`renderInlineMarkdownContent` 首命中返回导致 `image_footnote` 从渲染与翻译中丢失 |
| **D4** | **P1** | `flat` 与二维容器块适配割裂，嵌套 `content` 被包裹或丢弃 | `src/services/mineru.ts:905-989` | 源码 + Codex W1 实测 | `flat` 含 `text_level:0` 时丢弃嵌套 `content`；无白名单命中时包入 `{value}` 致表格 HTML 为空 |
| **D5** | **P1** | `mineruMerge.cjs` JSON 裸文件名改写缺失 `images/` 前缀 | `electron/backend/mineruMerge.cjs:120, 134` | 源码 + Codex W1 实测 | `{img_path:"fig.jpg"}` → `"part_1_fig.jpg"`（Markdown 分支为 `"images/part_1_fig.jpg"`） |
| **D6** | **P1** | `mineruOcrFallback.ts` 无效 `content_list` 遮蔽可用 `middle.json` / `full.md` | `src/features/reader/mineruOcrFallback.ts:65-67, 97` | 源码 + Codex W1 实测 | `contentJsonText="[]"` 不继续尝试 `middleJsonText` / `markdownText`，两次尝试均失败 |
| **D7** | **P1** | 嵌套 `<table>` 在 `htmlTableToMarkdown` 与 `tableTranslation.ts` 均丢外层内容 | `markdown.ts:1691`、`tableTranslation.ts:196, 617` | 源码 + Codex W2 实测 | 非贪婪正则截断于内层 `</table>`；翻译扫描跳过含内表的外层单元格前后文本（当前 197 篇实测 `0` 嵌套表，属高风险结构缺口） |
| **D8** | **P2** | 行内嵌/同行多条 `$$...$$` 跳过 `normalizeRawLatexExpression` | `src/utils/markdown.ts:1595-1616` | 源码 + 全库重放 | 实测同行内嵌 `$$...$$` **`63` 处**、单行多条 `$$...$$` **`13` 处**未逐式归一 |
| **D9** | **P2** | span 拼接、标题别名、空首选字段、装饰块集、连字符规则多处重复分歧 | `mineru.ts:153, 293, 585, 596, 1443, 1692`、`BlockViewer.tsx:280`、`readerRag.ts:127, 555`、`bbox.ts:16`、`pdfMetadata.ts:276` | 源码 + W1/W2/W3 | `join('')` vs `join(' ')`（`["你","好"]` → `"你好"` vs `"你 好"`）；标题 `flatMap` 拼出 `"Intro Intro"`；`html:""` 遮蔽 `table_body`；4 份装饰块集合重复；HTML 表与 Markdown 表对 `<sub>` 策略不一 |

### 0.5 已确认合理 / 无需回退的既有规则（防误改基线）

| 规则 / 模块 | 位置 | 实测与源码结论 |
| :--- | :--- | :--- |
| `normalizeGluedLatex` | `src/utils/markdown.ts:1356` | 全库 `10/10` 命中全为真阳性（`\DeltaX`→`\Delta X`、`\DeltaZ`→`\Delta Z`、`\cdotu`→`\cdot u`、`\cdotK`→`\cdot K`），保持现状 |
| `sanitizeFakeSuperscripts` 整体与 Layer 2 大写多字母下标 | `src/utils/markdown.ts:793-1026` | 全库 `<sub>` `25,091 → 882`、`<sup>` `7,552 → 3,779`；Layer 2 大写+多字母小写 `<sub>` `39/39` 全为真阳性（`A<sub>erospace</sub>`、`F<sub>rom</sub>` 等）；`inWordSupSub` 疑似数学/化学 `7/7` 在航空语料中全为真阳性（`US D<sub>o</sub>D` 等）——**不可回退，仅按 O12 做精准边界保护** |
| 拆位百分比合并 | `src/utils/markdown.ts:219-222` | v0.5.3 收敛后在 197 篇全库 `0` 命中，暂未见误杀（可保留现有防御性前瞻或进一步要求非编号上下文） |
| `safeHtml.ts` 对带空格 `< 10^{-9}` 的 DOMParser 清洗 | `src/utils/safeHtml.ts:167-180` | 197 篇实测 `DOMParser` 对 `< `（后跟空格）未吞字（需额外补紧贴字母 `$a<b$` 的数学区保护测试） |
| `table_caption` 严格提取与空视觉块过滤 | `src/services/mineru.ts:642, 828` | 未发生 HTML 源码或 `images/` 路径泄漏至图注/翻译 |
| 跨 25 页分段 carry state | `src/features/reader/mineruSegments.ts:128` | 第 25→26 页续段与空壳表状态正确延续 |
| 有效块读取链路（`read_paper_content` / `search_knowledge_base` / `list_paper_references` / 翻译 / 摘要） | `knowledgeMcpService.cjs:2318`、`translationSource.ts:67`、`summarySource.ts:24` | 均已消费有效块/RAG 索引或 `textOverride`，仅 `collectMineruOutline`（`get_paper_outline`/`get_paper_brief`）存在 D2 绕过 |
| `C_L` 与 `NACA 0012` RAG 查询构造 | `src/shared/ragQueryUtils.cjs:379` | 单字母下标变体与双词查询均正常 |

---

## 1. 关键设计决策（D1–D5，待确认）

| 编号 | 决策项 | 推荐方案 | 未采用备选 |
| :--- | :--- | :--- | :--- |
| **D1** | 公式清洗“安全不降级”与 `mergeSpacedLatexControlWords` 策略 | ① 将 `mergeSpacedLatexControlWords` 收窄为**仅合并无歧义多字母数学命令集合**（剔除全部 15 个单字母 TeX 文本重音/宏，及 `ref/in/to/top/bot/bar/hat/dot/set/sub/sup/mid/end/tag/url/text/red/blue/gray/small/large/and/or/left/right` 等常见英文下标词）；② `normalizeLegacyTexFonts` 保留外层花括号（`{\\mathbf{$1}}`）；③ 修复 `\\ }` 误压；④ 对结构化公式提供可选的“不降级守卫”单测/回归校验，确保新规则绝不把原本 KaTeX 可通过的公式洗坏。 | 在每次渲染时对全部 118k 公式跑双次 `katex.renderToString` 试错回退（增加渲染开销且掩盖正则自身缺陷）。 |
| **D2** | 排版字符归一（连字/软连字符/零宽/控制符/数学字母）的分层边界 | **双层分离（展示保真 vs 检索对称归一）**：① 展示与文本提取层在代码/数学区外无损展开 Unicode 连字（`ﬁﬂﬀﬃﬄﬅﬆ`）、剥离 `\u00AD`、零宽字符 `\u200B-\u200D\uFEFF\u2060` 与非空白控制字符 `\x00-\x08\x0B\x0C\x0E-\x1F`，**保留** `U+1D400–1D7FF` 数学字母字形；② 新增前后端共享 `src/shared/textSearchNormalization.cjs`，在 FTS 索引侧与查询侧对称折叠连字、格式字符与 `U+1D400–1D7FF` 数学字母（不改写 chunk 展示原文），Batch 4 合入时评估将 `MINERU_RAG_EXTRACTOR_VERSION` 从 `mineru-chunks-v5` 升至 `v6`。 | 直接在展示层把 `𝐶𝐿`/`ℝ`/`𝑥` 全部 NFKC 拍平为普通 ASCII（破坏数学斜体与黑板粗体语义，且可能触发全库翻译缓存指纹大规模失效）。 |
| **D3** | 块内与跨页断词连字符（`-\n`）的去连字符策略 | **保守保留 + 消除多余空格**：实测 `4,189` 处 `-\n` 中 **`745` 处（`17.8%`）** 为复合词前缀（跨页 `9` 处含 `aero-structural`、`medium-size`）。统一共享 `dehyphenateLineBreaks`：仅对含软连字符 `\u00AD` 或非复合词前缀的纯小写断词去连字符；其余情况保留连字符但去除 `joinReadableText` 引入的 `aero- dynamics` 空格（保留为 `propeller-mounted`、`Multi-fidelity`）。检索侧可按需补去连字符 FTS 别名。 | 沿用当前 `([A-Za-z])-\s+([a-z]) → $1$2` 盲删（会误伤 ~18% 复合词，产生 `propellermounted`、`Multifidelity`、`aerostructural`）。 |
| **D4** | 人工编辑 / AI 重析 `textOverride` 与自动 OCR 清洗的边界 | `MarkdownContentComponent` 新增 `skipOcrHeuristics?: boolean`，对已存在 `textOverride` 的块跳过 `sanitizeFakeSuperscripts` 与 `sanitizeDropCapArtifacts`（仅保留显式数学渲染、KaTeX 预处理与安全清洗），确保用户手写 `V<sub>mean value</sub>`、`A<sup>T</sup>B` 等不被显示层抹掉；`BlockReparseModal` 预览区与正文保持同一开关口径。 | 继续对 `textOverride` 无条件执行全部 OCR 启发式正则（导致用户手动修正后仍被阅读器改回错误显示）。 |
| **D5** | `Multiple \tag`（89 条独立公式失败）的渲染降级策略 | 在 `preprocessLatexForKatex`（仅 `displayMode: true`）检测到 `>= 2` 个 `\tag` 时：若位于 `\begin{array}...\end{array}` 或顶层多行公式，优先将每行内嵌的 `\tag{k}` 转换为同行右间距编号（如 `\quad \text{(k)}`）或受控转为 `\begin{align}...\end{align}`（要求 `throwOnError: true` 验证通过），避免 89 条合法多行方程组触发红字降级且完整保留所有公式号。 | 直接删去多余 `\tag`（丢失公式编号，破坏正文交叉引用）或保持现状继续报错降级。 |

---

## 2. 分批次实施路线

不引入任何外部 npm 依赖，不改写本地已落盘的 `content_list_v2.json` 原始缓存，不改动 SQLite 表结构（若 Batch 4 启用 FTS 归一化字段/重建，复用既有 `MINERU_RAG_EXTRACTOR_VERSION` 分阶段重建机制）。拆分为 **4 个高内聚批次**：

| 批次 | 主题 | 建议分支 | 预估工作量 | 覆盖编号 | 核心交付与预期收益 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Batch 1（P0）** | 止血：消除公式自伤与表格公式 `<`/`>` 截断、修复非幂等 | `fix/p0-latex-table-cleaning-regressions` | 1.5–2 人日 | O1, O2, O3, U1, D1 | 消除全部 **40 条**由清洗器/预处理器自身引入的 KaTeX 崩溃（`inline` 失败预计 `93 → ~53`）；修复 **27 处**表格翻译槽位截断与 **2 处** `htmlTableToMarkdown` 中段丢失；消除 **8 处**非幂等块 |
| **Batch 2（P1）** | 数学、Markdown 围栏、表格与笔记摘录保真 | `fix/p1-math-markdown-table-fidelity` | 2–3 人日 | O4, O5, O6, O7, O11, O13(①②), U2, U4, U5, U10, D7, D8 | 攻克 **89 条** `Multiple \tag` 与常用宏缺口（全库严格失败预计 `231 → ~90` 量级，以实跑去重为准）；修复 3+ 段 `snake_case`/未加花括号上下标/中文 `~`/小数吞单位；补齐 `PROTECTED_*` 货币与转义 `\$`、嵌套花括号 `\text{...}`（1,097 条）、多行 `$$` 与缩进上下文、MathML 降级、嵌套表与 `NoteMathText` 丢后文 |
| **Batch 3（P1）** | MinerU 结构解析、分卷合并、OCR 选源与跨端一致 | `fix/p1-mineru-structure-and-mcp-parity` | 2–2.5 人日 | O8, O9, O10, U6, U7, U8, U9, U11, D2, D3, D4, D5, D6 | 修复列表项误删、译文正文截断与 `<thought>` 泄漏、分卷改写污染正文与缺 `images/` 前缀；统一 `PAGE_DECORATION_BLOCK_TYPES` 纳入 **869 块** `page_aside_text`；修复空页字典、`middle.json` `raw_type`、OCR 有效块计数与逐源回退；MCP 大纲接入 `parse-edits` 与标题清洗；挽回 **250 块**图片脚注 |
| **Batch 4（P1/P2）** | 排版字符对称归一与次级模块边界收敛 | `feat/p2-typography-search-normalization` | 2–2.5 人日 | U3, O12, O13(③–⑬), U12, D9 | 无损清洗 **8,910** 连字 / **2,686** 控制符 / **385** 软连字符 / **185** 零宽字符；RAG/FTS 对称折叠 **12,063** 数学字母；共享保守断词与 span 拼接；`skipOcrHeuristics` 保护 `textOverride`；收敛 Drop Cap / `<sub>` 边界、元数据/选区/重析/引用/限页/语言检测等次级规则 |

> **预期收益口径说明**：Batch 1/2 中 KaTeX 失败数下降为按错误类别逐条归因的估算（197 篇样本：`40` 条自伤 + `89` 条 `Multiple \tag` + `~12` 条缺失宏），合入后须以同一份只读重放脚本复跑去重后的真实实测值为准。

---

## 3. 详细技术方案

### 3.1 Batch 1（P0）：止血修复包

#### 3.1.1 修复 `mergeSpacedLatexControlWords` 误合并控制空格（O1）
- **位置**：`src/utils/markdown.ts:171-175`、`1261-1313`
- **根因**：`LATEX_CONTROL_WORD_SET` 同时服务于 `normalizeGluedLatex`（需要全量识别合法命令防止错拆）与 `mergeSpacedLatexControlWords`（把 OCR 断开的 `\ alpha` 合并为 `\alpha`）。其中包含 15 个单字母 TeX 文本重音/宏（`i j H c d u v t o O S P N R Z`）以及大量与英文下标缩写撞名的词（`ref`, `in`, `to`, `top`, `bot`, `bar`, `hat`, `dot`, `set`, `sub`, `sup`, `mid`, `end`, `tag`, `url`, `text`, `color`, `red`, `blue`, `gray`, `small`, `large`, `left`, `right`, `label`, `box`, `line`, `rule`, `space`, `char`）。在 MinerU 合法的 LaTeX 控制空格 `\ ` 后紧跟这些 token 时（如 `V_c = 0.7\ v_h`、`x_{MAC\ ref}`），会将其错误粘连为非法或语义完全错误的控制序列。
- **改动**：
  1. 拆分独立常量 `SPACED_MERGEABLE_LATEX_WORD_SET`（不再直接复用全量 `LATEX_CONTROL_WORD_SET`）：
     - 强制 `word.length >= 2`（彻底排除全部单字母宏）；
     - 仅收录 OCR 常见断开且在 `\ <word>` 中几乎不可能作为普通英文下标词的高置信数学命令（希腊字母如 `alpha..Omega` / `var*`、大型算子 `sum/prod/int/oint/bigcup/bigcap`、结构命令 `frac/dfrac/tfrac/sqrt/binom`、关系/箭头 `leq/geq/neq/approx/equiv/simeq/propto/subset/supset/subseteq/supseteq/notin/leftarrow/rightarrow/leftrightarrow/Rightarrow/Leftarrow/mapsto`、二元/杂项符号 `times/cdot/pm/mp/infty/partial/nabla/forall/exists/emptyset/cdots/ldots/vdots/ddots/circ/degree`、字体/格式 `mathrm/mathbf/mathit/mathsf/mathtt/mathcal/mathbb/boldsymbol/pmb/bm/operatorname/quad/qquad`）；
     - 明确排除 `ref` / `eqref` / `label` / `url` / `href` 及易与自然语言碰撞的短词（`in`、`to`、`or`、`and`、`top`、`bot`、`bar`、`hat`、`dot`、`set`、`sub`、`sup`、`mid`、`end`、`tag`、`min`、`max`、`log`、`exp`、`sin`、`cos`、`tan`、`mod`、`dim`、`deg`、`red`、`blue`、`gray` 等——其中 `in`/`to`/`min`/`max` 如确需修复，仅在前后均为数学关系/非 `_{...}` 文本下标上下文时单独评估）。
  2. 保留 `LATEX_CONTROL_WORD_SET` 全量定义专供 `normalizeGluedLatex` 防错拆使用。

#### 3.1.2 修复 `normalizeLegacyTexFonts` 剥掉外层花括号（O2）
- **位置**：`src/utils/katexConfig.ts:98-106`
- **根因**：`.replace(/\{\\bf\s+([^{}]+)\}/g, '\\mathbf{$1}')` 移除外层 `{...}` 后，`\bar{\bf f}` 变成 `\bar\mathbf{f}`，KaTeX 将 `\mathbf` 视作 `\bar` 的无参 token 而抛 `Unexpected end of input in a macro argument`。
- **改动**：
  - 将 6 条替换统一改为保留外层花括号：`{\\mathrm{$1}}`、`{\\mathbf{$1}}`、`{\\mathit{$1}}`、`{\\mathcal{$1}}`、`{\\mathsf{$1}}`、`{\\mathtt{$1}}`（或在仅确认前驱不是 `\\[A-Za-z]+`、`_`、`^` 时省略；直接保留 `{...}` 语义 100% 等价且适用于 `\bar{}`、`\dot{}`、`\frac{}{}`、`x_{}`、`x^{}` 全部场景）。
  - 核对已有 `tests/katexConfig.test.ts` 中若存在精确字符串断言（如期望 `\mathbf{x}` 而非 `{\mathbf{x}}`），可在前驱为 `/(?:\\[A-Za-z]+|[_^])\s*$/` 时保留外层 `{...}`，兼顾可读性与零崩溃。

#### 3.1.3 修复 `normalizeRawLatexExpression` 尾随 `\ }` 误压成 `\}`（O3）
- **位置**：`src/utils/markdown.ts:372`
- **根因**：`.replace(/\s+\}/g, '}')` 未检查空白前是否存在奇数个反斜杠，把合法控制空格 `\ ` + 闭合 `}` 变成转义右花括号 `\}`。
- **改动**：
  - 改为 `(?<!\\)((?:\\\\)*)` 感知替换：若 `\s+` 紧跟在奇数个反斜杠之后（如 `x_{w, \ }`），保留单个空格 `\ }`（或转为 `\,}`），绝不粘连成 `\}`；同样复核 `L371` `\{\s+` 确认无反斜杠副作用。

#### 3.1.4 修复 HTML 表格公式内 `<`/`>` 扫描与剥标签截断（U1）
- **位置**：`src/utils/tableTranslation.ts:216-246, 447-462`、`src/utils/markdown.ts:1665`
- **根因**：
  1. `scanTableLeafCells`（`tableTranslation.ts:217-231`）用 `html.indexOf('<', index)` + `findTagEnd(html, ltIndex)` 扫描标签，遇到单元格内 `$V_{flutter} < 1.15 * V_D$ ... </td>` 时把 `<` 当作 HTML 标签起点一直扫到 `</td>` 的 `>`，吞掉闭合标签；
  2. `extractTranslatableCellText`（`tableTranslation.ts:461`）与 `normalizeTableCell`（`markdown.ts:1665`）在 `.replace(/<[^>]+>/g, ' ')` 之前未保护 `$...$` / `$$...$$` / `\(...\)` / `\[...\]` 数学区，导致 `<` 到后续 `>`（或 `</td>`）之间的公式与正文全部被抹除。
- **改动**：
  1. 在 `scanTableLeafCells` 中：
     - 仅当 `<` 后紧跟 `/` + ASCII 字母、ASCII 字母（合法 HTML 标签起始 `[A-Za-z]`）、`!`（注释/DOCTYPE）或 `?` 时才进入 `findTagEnd`（符合 HTML5 Tokenizer §13.2.5.6 Tag open state 规范，`< 10^{-9}`、`<1/3`、`<=` 自动按纯文本跳过）；
     - 同时在单元格内部跟踪数学定界符（`$...$`、`$$...$$`、`\(...\)`、`\[...\]`，计奇偶反斜杠与货币守卫），跳过数学区内部的 `<`（保护紧贴字母的 `$a<b$`）；遇到真正的块闭合标签 `</td>` / `</th>` / `</tr>` / `</table>` 时作为容错硬边界避免未闭合 `$` 跨格污染。
  2. 在 `extractTranslatableCellText`（`tableTranslation.ts:448`）与 `normalizeTableCell`（`markdown.ts:1655`）中，**先用私用区占位符暂存数学区**（`$...$` / `$$...$$` / `\(...\)` / `\[...\]`），再执行 HTML 标签剥离与 `<sup>`/`<sub>` 处理，最后还原数学区（并在 `safeHtml.ts` 进入 `DOMParser` 前对紧贴字母的单元格公式内 `<` 如 `$a<b$` 仅转义为 `&lt;`，与 `tableTranslation.ts:719` 回填端保持对称）。
  3. 同步核验 `tableTranslation.ts` 源指纹计算，确认修复后仅受影响表格（46 张）缓存失效重译，其余正常表格缓存保持命中。

#### 3.1.5 修复 `normalizeMarkdownMath` 与 `sanitizeFakeSuperscripts` 非幂等（D1）
- **位置**：`src/utils/markdown.ts:799-826, 1520-1522`
- **根因**：① `L1520-1522` 先跑 `sanitizeFakeSuperscripts` 再跑 `separateCollidingDollarMath`，导致 `$A$$B$` 碰撞期间错误配对保护了中间正文，第二遍才洗出；② `sanitizeFakeSubSuperscriptsOutsideMath` 把 `CROSS_REF_SUB_SUFFIX_PATTERN` / `CROSS_REF_SUPERSCRIPT_PATTERN`（L799-819）放在 `for (pass)` 词中伪上下标清洗（L866-987）之前，`Fig<sub>u</sub>re 2<sub>a,</sub>` 第一遍仅还原 `Figure`，第二遍才还原 `2a,`。
- **改动**：
  1. `L1520-1522` 调整为：`separateCollidingDollarMath` → `sanitizeFakeSuperscripts` → `sanitizeDropCapArtifacts`；
  2. 在 `sanitizeFakeSubSuperscriptsOutsideMath` 的 Layer 1 循环结束后（若 `fakeSubCount > 0 || fakeSupCount > 0`）补跑一轮 `CROSS_REF_*`（Step 1–4），并给 `sanitizeFakeSuperscripts` 与 `normalizeMarkdownMath` 增加全库幂等断言（`f(f(x)) === f(x)`）。

---

### 3.2 Batch 2（P1）：数学、Markdown 围栏、表格与笔记摘录保真

#### 3.2.1 收敛 `wrapInlineLatexSegments` 与 `compactOcrMathSpaces`（O4, O5, O6）
- **位置**：`src/utils/markdown.ts:340-356, 521, 565-582, 641-643`
- **改动**：
  1. **修复 `SNAKE_CASE_IDENTIFIER_PATTERN`（O4a）**：将 `/\b[A-Za-z]{2,}_[A-Za-z0-9]{2,}\b/` 改为 `/(?<![A-Za-z0-9_])[A-Za-z]{2,}(?:_[A-Za-z0-9]+)+(?:(?![A-Za-z0-9_]))/`（同时拦截 `with_respect_to`、`derivative_init_guess`、`x_opt` 等 2 段及以上代码标识符；对单字母+`_`+`>=3` 纯小写英文词且出现在赋值/代码特征行如 `= sol.value`、`np.zeros`、`#` 注释前也拦截）。
  2. **多字符裸上下标自动补花括号或拒绝误包（O4b）**：
     - 对确实通过数学判定且含裸多字符脚本的候选串（如 `10^-3`、`10^12`、`m^-2`、`v_max`、`C_Lmax`、`T_R2`），在 `wrapInlineLatexSegmentsInText` 包裹前将 `^` 后 `-?[A-Za-z0-9]{2,}` 规范为 `^{...}`、`_` 后 `[A-Za-z0-9]{2,}` 规范为 `_{...}`（避免渲染为 $10^{-}3$、$v_m ax$）；
     - 同时收紧 `hasSimpleSub`：像 `A06000 m_200`（前置编号/后跟单位 `kts`）、`W_fuselage`（单字母+长英文词）且无 LaTeX 命令时拒绝裸包。
  3. **中文数值区间 `~` 保护（O5）**：移除 `looksLikeInlineFormulaSegment` 中仅凭 `~` 触发包裹的 `hasMathSpacing`；当表达式因 `=` 被包裹且内部出现 `(\d|[A-Za-z])~(\d)`（如 `M=0.7~0.8`、`L=2.1R~3R`）时，将区间 `~` 转为 `\sim`（或保持不包裹原文），绝不让 `~` 在 KaTeX 中变成不可见空格。
  4. **收紧 `compactOcrMathSpaces` 小数合并（O6）**：
     - `L347` `(\d)\.\s+(\d)` 与 `L352` `(\d\.\d+)\s+(?=\d\b)` 改为仅匹配**水平单空格** `[ \t]`（禁跨 `\n`）；
     - 仅在小数点后已有**单数字逐位拆分模式**（即小数点后连续出现 `0. 6 7` / `0 . 1 2` 单个数字间空格）时才合并，且遇到 `(?=\d\s*\/)`（如 `- 0.00276 1 / s`）或前面已是完整多位数小数（`\d\.\d{2,}`）时**严禁**吞并后续独立数字。

#### 3.2.2 加固 `PROTECTED_*` 数学保护与嵌套花括号 `\text{...}` 保护（U4, U5）
- **位置**：`src/utils/markdown.ts:6-11, 320-335, 1171-1246`
- **改动**：
  1. **奇偶反斜杠与货币对排除（U4）**：抽出公共扫描函数 `scanProtectedCodeAndMath(text)`（替代容易踩坑的超长单正则 `PROTECTED_CODE_AND_MATH_PATTERN` / `PROTECTED_MATH_PATTERN`）：
     - 统计 `$` 前连续反斜杠奇偶性，奇数（`\$`）一律按普通字符跳过；
     - 复用统一的 `isLikelyCurrencySpan`（覆盖英文 `$9.5 billion and $10.2`、紧凑区间 `$5-$10`/`$5–$10`/`$5/$10`/`$5, $10`、括号 `$2.42/km ($3.87`、中文 `$5至$10`/`$5到$10`/`$5或$10` 以及单位分母 `nm/$ or km/$`），货币 `$` 不开启也不闭合数学区；
     - 同步在 `separateCollidingDollarMath` 中复用货币跳过判定，避免孤立 `$5` 污染同行中文紧贴块公式 `$$E=mc^2$$`。
  2. **括号深度扫描保护 `\text{...}`（U5）**：将 `protectLatexTextCommands`（`L323-335`）改为基于**花括号配平栈**的扫描器，支持任意深度嵌套花括号（如 `\mathrm{10 m s^{-1}}`、`\mathrm{MATLAB^{\textregistered}}`、`\text{for Re < 5\times 10^{5}}`），并补齐 `\hbox`、`\operatorname*`、`\intertext`、`\tag`、`\label`、`\href`、`\url` 命令。

#### 3.2.3 修复 `normalizeMarkdownMath` 围栏与多式行（O7, D8）
- **位置**：`src/utils/markdown.ts:1553-1630`
- **改动**：
  1. **记录围栏长度与字符**：支持 3+ 反引号（`` ``` `` / ```` ```` ````）与波浪线（`~~~`），仅当闭合围栏同字符且长度 `>=` 开启长度时退出 `insideOtherFence`。
  2. **尊重 4 空格缩进代码与列表/引用容器前缀**：非围栏内遇到 4 空格或 `\t` 缩进（且不在列表续行内）时原样透传；识别列表项（`- $$`）与引用块（`> $$`）前缀并成对保留闭合 `$$`。
  3. **多行 `$$` 闭合行尾随正文**：在 `mathFenceCloser === '$$'` 时识别 `^([\s\S]*?)(?<!\\)(?:\\\\)*\$\$(.*)$`，将 `$$` 前半段写入公式缓冲区后 `flushMathFence()`，将 `$$` 后非空尾随正文送回 `wrapInlineLatexSegments` 保留为正文。
  4. **同行内嵌与多条 `$$...$$`（D8）**：对单行出现 `$$a=b$$ text $$c=d$$` 或 `前缀 $$a=b$$ 后缀` 的行，循环切分并逐式调用 `normalizeRawLatexExpression`，不再遗漏第 2 条或内嵌公式。

#### 3.2.4 增强 `katexConfig.ts` 学术宏与 `Multiple \tag` / 定界符配平（U2）
- **位置**：`src/utils/katexConfig.ts:14-43, 108-167`
- **改动**：
  1. **`Multiple \tag` 兼容（89 条独立公式）**：按 **D5**，在 `normalizeTagPlacement`（`displayMode === true`）检测到 `>= 2` 个 `\tag\*?\{` 时，将位于 `\begin{array}...\end{array}` 或多行公式内的逐行 `\tag{k}` 降级渲染为同行右对齐编号（如 `\\quad \\text{(k)}`），或对合法两列 `array` 转为 `\begin{align}...\end{align}`（仅当严格校验通过时采用）。
  2. **补齐高频学术宏**：在 `ACADEMIC_KATEX_MACROS` 新增 `\mathbfit: '\\boldsymbol{#1}'`（5 处）、`\textdegree: '^{\\circ}'`（3 处）、`\textmu: '\\mu'`（2 处）、`\framebox: '\\boxed{#1}'`（2 处）、`\eqref: '\\text{(#1)}'`、`\ref: '\\text{#1}'`（2 处），同时同步补入 `LATEX_CONTROL_WORD_SET`。
  3. **按环境与数学行配平 `\left` / `\right`**：`balanceLeftRightDelimiters` 识别 `\begin{env}...\end{env}` 与行分隔 `\\`，在环境 `\end{...}` 之前（而非整条公式末尾）补齐 `\right.`，在 `\begin{...}` 之后补齐 `\left.`。
  4. **双上下标轻量修复（14 条）**：仅对无歧义的 MinerU 常见模式 `([A-Za-z}\]])_(\{[^{}]+\}|[A-Za-z0-9])_(\{[^{}]+\})` 规范为 `{$1_$2}_$3`（如 `W_{0}_{calc.}` → `{W_{0}}_{calc.}`、`C_L_{\alpha_h}` → `{C_L}_{\alpha_h}`），并同步检查双撇号/上标边界。

#### 3.2.5 修复 `safeHtml.ts`、`htmlTableToMarkdown`、嵌套表与 `NoteMathText`（O11, O13①②, U10, D7）
- **`src/features/notes/NoteMathText.tsx:43-58`（O11）**：未闭合公式匹配到中文标点后，将游标推进 `dollarIndex + malformed[0].length` 并追加剩余文本（`tail.slice(...)`）；复用统一数学/货币/转义 `\$` 扫描规则。
- **`src/utils/safeHtml.ts:62-87, 182-194`（U10, O13②）**：
  - `extractSafeMathReplacementText` 对无 TeX annotation 的 MathML 递归做结构化降级：`<mfrac><a><b>` → `(a)/(b)`（单 token 时 `a/b`）、`<msup>` → `a^{b}`、`<msub>` → `a_{b}`、`<msqrt>` → `√(a)`、`<mroot><a><b>` → `root(b, a)`、`<sup>`/`<sub>` 安全保留；
  - `TABLE_TEXT_MATH_PATTERN` 改为连续反斜杠奇偶判定（修复 `\\$x$`）；
  - `isLikelyCurrencySpan` 与 `markdown.ts` 共用，覆盖无尾随空格的紧凑区间 `$5-$10`、`$5–$10`、`$5/$10`、`$5, $10`、`$5至$10`。
- **`src/utils/markdown.ts:1685-1765`（O13①, D7）**：
  - `htmlTableToMarkdown` 改用栈式标签扫描（复用 `tableTranslation.ts` 思路，兼容无 DOM 的 Node/Worker 环境），只遍历顶层 `<tr>`/`<th>`/`<td>`，遇到嵌套 `<table>` 时递归转为紧凑文本/子表表示，保留外层 `Outer` 与 `After`；多张并列 `<table>` 依次转换并用空行分隔；
  - 保留 HTML 原始 `<tr>` 对应的真实空行（仅裁剪超出最后一行 `<tr>` 的多余 `rowspan` 尾行）。
- **`src/utils/tableTranslation.ts:196, 617`（D7）**：对含嵌套 `<table>` 的外层单元格，额外切出内表前/后的独立文本区间作为可回填槽位，避免遗漏 `Outer`/`After`。

---

### 3.3 Batch 3（P1）：MinerU 结构解析、分卷合并、OCR 选源与跨端一致

#### 3.3.1 修复列表噪声误删与图脚注丢失（O8, D3）
- **`src/services/mineru.ts:390-398`（O8）**：废弃“先 `replace(/[^a-z]/gi, '')` 再匹配 `text/list/textlist`”的做法；仅当整项在去除零宽字符与控制字符后**严格等于**已知 MinerU 泄漏组合 token（如 `text_list`、`textlist text` 或紧贴 `\x00` 的独立 `text`）且不含任何 CJK/数字/其他单词时才过滤，绝不误删 `"- text"` 或 `"2. text 中文"`。
- **`src/services/mineru.ts:828-833`（D3）**：`toMarkdownFragment` 的 `case 'image'` 参照 `formatTableMarkdownParts` 显式拼装 `[caption, footnote]`（分别走严格 `allowFallback: false` 提取 `image_caption/chart_caption/caption` 与 `image_footnote/chart_footnote/footnote`），挽回 **250 个**真实图片/图表块的脚注渲染与全文翻译。

#### 3.3.2 统一块容器适配、空页字典与 `middle.json` 回退（U7, U8, D4）
- **`src/services/mineru.ts:1121-1135`（U7）**：`parseMineruPages` 判定页字典时允许空对象 `{}`（只要不是含 `type` 字段的 flat 块，且整组至少存在 1 个数组/页字典或全部为空对象），避免单页空白使整篇退入 `parseFlatContentList` 丢全文。
- **`src/services/mineru.ts:905-989`（D4）**：统一 `flat` 与二维容器的块适配器：先保留已有的对象型 `rawBlock.content`，再将缺失的顶层 v1 别名字段（`text`、`text_level`、`table_body`、`img_path` 等）合并补齐，不再因命中 `text_level: 0` 而丢弃嵌套 `content`，也不再包进 `{ value }`；共享同一 `normalizeRawBlockType`（支持 `text` + `text_level > 0` → `title`、`text` → `paragraph`）。
- **`src/services/mineru.ts:1017-1074`（U8）**：`STRUCTURAL_CONTENT_KEYS` 补入 `'raw_type'`（或从 `extractMiddleContent` 移除 `raw_type`）；`extractMiddleContent` 递归遍历 `rawBlock.blocks` 子块并按 span `type`（`inline_equation`/`interline_equation`/`image`/`table`）保真提取；`mapMiddleBlockType` 补齐 `code`/`algorithm`/`chart`/`figure` 映射。

#### 3.3.3 统一 `PAGE_DECORATION_BLOCK_TYPES` 纳入 `page_aside_text`（U6）
- **位置**：新建/复用单一常量导出（如 `src/services/mineru.ts` 或 `src/types/reader.ts` / `src/shared/`），包含：`page_header`、`page_footer`、`page_number`、`page_footnote`、`page_aside_text`；
- 在以下 4 处全部改为引用该单一常量，彻底消除漂移：
  1. `src/services/mineru.ts:1443`（`FLATTEN_PAGE_DECORATION_TYPES`，修复 11 处段落连续性被打断）；
  2. `src/features/blocks/BlockViewer.tsx:280`（`hidePageDecorations` 过滤 869 个边栏下载戳/水印）；
  3. `src/features/reader/readerRag.ts:127`（`PAGE_DECORATION_BLOCK_TYPES`，阻止水印进入 RAG 分块）；
  4. `src/utils/bbox.ts:16`（`HOTSPOT_EXCLUDED_TYPES`）及 `src/features/blocks/blockViewerWindow.ts:18` 估算高度。
- 同步在 `src/features/reader/translationSource.ts` 核实全文翻译是否跳过已隐藏/装饰块（避免白耗翻译 token 翻译 `"Downloaded by ..."` 水印）。

#### 3.3.4 修复分卷合并资源改写与 OCR 选源降级（O10, D5, U9, D6）
- **`electron/backend/mineruContentList.cjs:91-110` & `electron/backend/mineruMerge.cjs:119-139`（O10, D5）**：
  - 新增 `remapAssetPathValuesDeep(value, remap)`（或为 `remapStringValuesDeep` 传入 `key`），**仅对 `ASSET_PATH_KEYS`（`img_path`/`image_path`/`path`/`image_source`）内的字符串值改写**，绝不碰 `text`/`content` 正文字段；
  - `remapImagePath` 统一排除 `^(?:https?:|data:|blob:|file:|mailto:)` 远程/内联 scheme；
  - `imageMap.set(imgName, 'images/' + newImgName)` 统一存储含 `images/` 的规范相对路径，消除 JSON 与 Markdown 分支不一致。
- **`src/features/reader/mineruOcrFallback.ts:65-115`（U9, D6）**：
  - 抽出 `selectFirstValidMineruSource(result)`：按 `contentJsonText` → `middleJsonText` → `markdownText`（经 `parseMineruMarkdownPages`）顺序尝试解析；
  - 将 `countParsedBlocks` 升级为 `countContentfulBlocks`：过滤空容器与页面装饰块，仅当块拥有非空有效文本、非空表格 HTML 或有效视觉资产路径时计入，否则判定为空识别并触发 OCR 降级重试。

#### 3.3.5 修复译文思考块清洗与 MCP 大纲跨端一致性（O9, U11, D2）
- **`electron/backend/aiCommands.cjs:155-276`（O9, U11）**：
  - `stripThinkBlocks` 复用 `src/shared/blockReparseSanitizer.cjs` 的 `stripUnclosedThinkTags`（覆盖 `<think>`、`<thought>`、`<scratchpad>` 闭合与未闭合标签），消除 `<thought>` 正文泄漏；
  - 仅在存在**未闭合**思考标签或开头确实为推理元前缀（而非 `<think>...</think>` 已干净闭合剥离后）时才执行 `findLastFinalTranslationMarker`；且将标记限定在**输出开头或独占行**（`(?:^|[\r\n])\s*(?:最终译文|最终翻译|翻译结果|final translation)\s*[:：]\s*(?=[\r\n]|$|\S)`），移出泛化词 `result:` / 行中 `译文：`。
- **`electron/mcp/knowledgeMcpService.cjs:523-585`（D2）**：
  - `collectMineruOutline` 加载该文献对应的 `parse-edits` 覆盖记录（复用后端既有 `parseEditCommands.cjs` 存储读取），优先使用 `textOverride` 并跳过已删除/隐藏块；
  - 将轻量标题清洗（`sanitizeFakeSuperscripts` + 排版连字/零宽字符清洗）抽至 `src/shared/` 供前端 `extractMineruHeadingText` 与后端 `blockHeadingText` 共用，彻底消除 10 个伪上下标标题与 59 个连字标题向 MCP Agent 裸露。

---

### 3.4 Batch 4（P1/P2）：排版字符对称归一与次级模块边界收敛

#### 3.4.1 双层排版字符归一与 RAG/FTS 对称折叠（U3）
- **展示与文本提取层（安全无损，按 D2）**：新增 `src/shared/typographyNormalize.cjs`（纳入 `tsconfig.checkjs.json`）：
  - 在代码与数学区外展开 Unicode 印刷连字：`ﬁ→fi`、`ﬂ→fl`、`ﬀ→ff`、`ﬃ→ffi`、`ﬄ→ffl`、`ﬅ→st`、`ﬆ→st`（覆盖 **8,910** 处）；
  - 剥离软连字符 `\u00AD`（**385** 处）、零宽字符 `\u200B-\u200D\uFEFF\u2060`（**185** 处，恢复被截断的 DOI/URL）与非空白 ASCII 控制字符 `\x00-\x08\x0B\x0C\x0E-\x1F`（**2,686** 处，`\r\n\t` 保留）；
  - 接入 `mineru.ts` 普通正文/标题/图注/列表文本节点提取（先于 `joinReadableText` 压空白执行），**保留** `U+1D400–1D7FF` 数学字母视觉字形。
- **RAG / FTS 检索层（对称折叠，按 D2）**：在 `src/shared/typographyNormalize.cjs` 提供 `normalizeTextForSearch(text)`：
  - 执行上述连字/格式字符清洗；
  - 将 `U+1D400–1D7FF` 数学斜体/粗体/无衬线/黑板粗体字母数字折叠为对应 ASCII/希腊字母（覆盖 **12,063** 字符 / `3,016` 块，如 `𝐶𝐿→CL`、`𝑅𝑒𝑐→Rec`、`𝜌→ρ`、`𝛼→α`）；
  - 在 `electron/backend/rag/indexing.cjs`（写入 FTS 虚表时，保留 `rag_chunks.text` 原文用于展示与引用摘录）与 `src/shared/ragQueryUtils.cjs`（`tokenizeMixedLanguageText`、`buildFtsMatchQuery`）对称调用；
  - 在 `ragQueryUtils.cjs:151-190` 扩展 `extractShortSymbolTokens` 与 `buildSymbolLatexVariants`，支持 2–4 字母无量纲/气动符号基底（如 `Re_c` ↔ `Re_{c}`、`Ma_inf`、`St_d`、`Nu_x`、`Pr_t`、`Kn_d`、`Cd_0`、`SPL_max`）。
  - 视 FTS 变更范围评估将 `src/shared/ragIndexVersions.cjs` 从 `mineru-chunks-v5` 升至 `mineru-chunks-v6`（或在单次发版中与 Batch 3 `page_aside_text` 过滤合并递增一次，避免连续两次全库重建）。

#### 3.4.2 人工编辑保护与 `sanitizeFakeSuperscripts` / `sanitizeDropCapArtifacts` 精准收敛（O12）
- **`src/features/blocks/blockViewerContent.tsx:371-383` & `BlockReparseModal.tsx`**：按 **D4** 增加 `skipOcrHeuristics?: boolean`，`hasCustomOverride === true` 时跳过 `sanitizeFakeSuperscripts` 与 `sanitizeDropCapArtifacts`。
- **`src/utils/markdown.ts:1144-1158`（Drop Cap）**：
  - 排除术语表/符号定义行模式（如行内或相邻行呈 `单字母 + 说明` 结构，以及常见技术缩写/机构词表 `ESDU/NASA/AIAA/VTOL/CFD/RANS/LES/DNS/RAY/AXIS/SPLINE/TEST/MEANS/NET/SCORE/VALUE/RING/STEP/BODY/CODE/CURVE/FORCE/BFGS`），修复 `J ESDU` → `Jesdu`；
  - 对 `A`/`I` 规则（L1151）不再仅凭 `length >= 6` 触发（防止 `A ALGORITHM` → `Aalgorithm`），统一要求命中 `TRUNCATED_DROP_CAP_STEM_PATTERN` 或常见 Drop Cap 首词表（`INTRODUCTION`/`INCREASING`/`ABSTRACT`/`ALTHOUGH`/`ANALYSIS`/`AIRCRAFT`/`AERODYNAMIC` 等截断词根）。
- **`src/utils/markdown.ts:711-1025`（Fake Sub/Sup）**：
  - `MATH_SUBSCRIPT_OPERATOR_STEMS` 补入 `argmin`/`argmax`/`rms`/`Mach`/`rpm`/`ppm`/`mol`/`pH`/`dB`，单位保留补入 `lb<sub>m</sub>`/`kg<sub>f</sub>`/`kg<sub>m</sub>`/`mm<sub>Hg</sub>`/`in<sub>Hg</sub>`；
  - Rule 7f（低密度段落 `fakeSubCount === 0` 且仅 1 处词尾 `<sub>`）：对 `inner` 为完整常见英文技术下标词（如 `fraction`/`max`/`min`/`ref`/`tot`/`eff`/`crit`/`tip`/`root`/`val`/`opt`/`avg`/`req`/`init`/`inf`/`cruise`/`hover`/`sub`/`sup`）或 `stem` 紧接 `variable`/`parameter`/`coefficient` 时予以保留，修复 `thrust<sub>fraction</sub>`；对 `mint<sub>f</sub>` 放宽 `min` 前缀单字母下标保护；
  - Rule 7a（`L785`）：逗号下标允许 1–4 字符（保护 `C<sub>L, max</sub>`、`C<sub>D, 0</sub>`、`V<sub>∞, 0</sub>`）；
  - Rule 7c（`IN_WORD_SUB_SUP_PATTERN`）：当处于**非抖动段**（整段仅 1–2 处标签）且满足“大写单字母 + `<sup>[THQKV*+nmkij]</sup>` + 大写字母”（如 `A<sup>T</sup>B`、`X<sup>T</sup>X`、`W<sup>Q</sup>K`）或“化学元素 + `<sub>[xyznm]</sub>` + 大写化学元素”（如 `Fe<sub>x</sub>O`、`C<sub>n</sub>H`）时保留，兼顾跨学科保真与航空抖动段 100% 召回；
  - **补齐漏洗（U12）**：Rule 7b 补入中文标点 `、，。；：`（修复 `<sub>、 、</sub>`）；Rule 7h 前导边界补入 `+`（修复 `lift+<sup>cruise</sup>`）。

#### 3.4.3 次级模块收敛与链路统一（O13③–⑬, U12, D9）
- **列表续行与行内编号（`src/services/mineru.ts:410-524`）**：保留缩进续行并入前项；`splitPackedSequentialMarkersInLine` 要求编号前为句末标点/分号/逗号或行首（不拆 `"1. See Eq. 2. for proof"`，同时保护 `Eq.`/`Fig.`/`Tab.`/`Sec.`/`Ref.`/`No.` 后数字）。
- **跨页空壳与续段几何护栏（`src/services/mineru.ts:1492-1625`）**：`lastTextParagraph` / `lastContentfulTable` 在 `title` 块或页距 `> 2` 时重置；`isLikelyParagraphContinuation` 对跨页（`pageIndex + 1`）增加温和几何反证检查（若前块底边 `y1 < 0.35` 且后块非首块、或前块极短 `< 15` 字符标签形态且无连字符时拒绝误连）。
- **保守断词共享函数（`src/services/pdfMetadata.ts:276`、`src/features/reader/readerRag.ts:555`、`src/services/mineru.ts`）**：按 **D3** 抽出共享 `joinHyphenatedBreak(left, right)`，保留常见复合词前缀连字符（修复 `Multi-fidelity`、`aero-structural`、`medium-size`），同时在块内 `-\n` 压空白前处理，避免产生 `aero- dynamics`。
- **span 拼接、标题别名与空首选字段（D9，`src/services/mineru.ts:153, 293, 585, 596, 1692`）**：
  - `extractTypedContentText` 增加 `mode?: 'first' | 'concat'`，标题别名（`['title_content', 'text', 'title']`）改为 `'first'` 择一（消除 `"Intro Intro"`）；
  - `extractTextFromMineruBlock` 对 `paragraph_content` 等 inline span 数组复用保留原始空白的拼接逻辑（消除 `["你","好"]` → `"你 好"`）；
  - `extractTableHtmlFromMineruBlock` 与 `extractMineruAssetPathFromBlock` 改用循环选取**首个通过有效性校验**的候选字段（修复 `html: ""` 遮蔽 `table_body`、`image_source.path: "images/"` 遮蔽 `img_path`）。
- **元数据、选区、重析、问答引用与限页错误（O13⑦–⑬）**：
  - `pdfMetadata.ts:50` & `importMetadata.ts:42`：将通用标题词改为**完整占位标题或明确导出模板模式**（如 `/^(?:untitled(?:\s+document)?|microsoft\s+word\s*-\s*.*|.*\.(?:pdf|docx?)|wps\s*文档|adobe\s+acrobat)$/i`），不再用 `includes('pdf')` 拒绝 `"PDF-based..."` 或 `"Joint PDF Modeling..."`；
  - `pdfMetadata.ts:119`：仅剥离带冒号或方括号/独占标签的 `Abstract:` / `【摘要】`，不误删 `"Abstract Algebra and Applications"`；
  - `pdfMetadata.ts:142, 185`：识别 `"Last, First"`（逗号两侧均为单个姓名词且无分号/`and`）不拆成两人；移除 `authors.length <= 8 ? authors : []` 整组清空（改为合理截断上限如 50 或仅过滤超长非人名噪声）；
  - `src/utils/text.ts:35`：`normalizeSelectionText` 移除无条件 `\b(?:[A-Za-z]\s+){2,}[A-Za-z]\b` 合并（或提高门槛并排除全大写短序列 `A B C` / 数学枚举，修复 `A B C` → `ABC`）；
  - `src/shared/blockReparseSanitizer.cjs:52`：`识别结果：` 仅在独占首行后接换行或紧跟明确客套语时剥离，不误删 `"识别结果：准确率为90%"`；
  - `src/features/reader/readerQaCitations.ts:163`：对无 `S` 前缀的裸数字分组 `[1, 2]`，要求**全部**数字均命中已知引用标签且不紧跟在 `向量为`/`数组`/`vector`/`interval`/`range`/`=` 之后才展开链接；
  - `electron/backend/mineruCommands.cjs:376`：移除裸 `rawErrMsg.includes('200')`，改用明确限页模式 `/\b200\s*pages?\b|200\s*页|page\s*(?:count|limit|num).{0,20}200|exceeds?\s*(?:page|max)/i`。
- **次级不足项补齐（U12）**：
  - `src/utils/markdown.ts:29-67`：`HTML_NAMED_ENTITIES` 补齐常用希腊字母（`rho/eta/zeta/iota/kappa/nu/xi/upsilon/chi/psi/Gamma/Theta/Lambda/Xi/Pi/Upsilon/Phi/Psi`）与科研符号（`infin/part/nabla/sum/prod/int/radic/prop/equiv/sim/cong/isin/notin/cap/cup/larr/rarr/harr/rArr/hArr/forall/exist/empty/perp/ang/prime/Prime/hellip/bull/middot/copy/reg/trade/lsquo/rsquo/ldquo/rdquo/permil/dagger/Dagger/sect/para`）；
  - `src/utils/markdown.ts:192-216`：温度与角度补支持 `°F` / `∘F` 及裸 `U+2218` 角度（如 `7.6∘` → `7.6°` 或 `$7.6^{\circ}$`，仅数字紧邻 `∘` 时触发）；
  - `src/utils/markdown.ts:1401-1505`：`remarkSuperscriptPlugin` 跳过单 node 内已自闭合的 `<sup>x</sup>`（改按行内标签拆节点）并在 `findMatchingCloseTagIndex` 中按单节点内开闭净差更新 `depth`；
  - `src/utils/markdown.ts:105-125`：`normalizeExplicitMathSyntax` 同时保护 `$$...$$` / `$...$` 并检查 `\[` / `\(` 前反斜杠奇偶性（防止 `\\[6pt]` 与后续 `\]` 跨行误配）；
  - `src/features/reader/mineruOcrFallback.ts:28-46`：`detectMineruLanguageFromText` 在 `totalAlpha >= 20` 时统一按 `cjkCount / totalAlpha >= 0.08` 判定 `'ch'`，消除 8–11 个汉字的回退断层；
  - `electron/backend/mineruMerge.cjs:40`：`remapMarkdownImagePaths` 改用平衡括号扫描支持 `images/fig(1).jpg`；
  - `src/services/summarySource.ts:64`：PDF.js 文本项拼接依据 `hasEOL` 与 `transform[4]`/`width` 间距决定是否插空格（消除 `["aero","dynamic"]` → `aero dynamic`）。

---

## 4. 风险、边界与非目标

### 4.1 关键风险与护栏
- **原始缓存与 `blockId` 零破坏**：所有清洗改进均在读取/提取/渲染/翻译/检索层执行，不修改本地 `.mineru-cache` 内原始 JSON 文件，保持 `page-N-block-M` 稳定与历史 `parse-edits` 兼容。
- **翻译缓存指纹最小扰动**：Batch 1 仅影响原本存在公式崩溃或表格 `<`/`>` 截断的少数块；Batch 4 在展示层展开连字/剥离零宽字符会影响含连字文献（22/197 篇）的源指纹，属预期内的修正性重译，须在变更记录中明确提示。
- **XSS 安全顺序不变**：`safeHtml.ts` 严格保持「仅对紧贴字母的公式内 `<` 做安全转义 → DOM 白名单清洗 → 仅对纯文本节点注入 `trust: false` KaTeX HTML」顺序。
- **`checkJs` 与既有测试基线**：`src/shared/` 新增 `.cjs` 文件须同步加入 `tsconfig.checkjs.json` allowlist 并提供 `.cjs.d.ts`；全仓保持 `tests/cleaningRegexAudit.test.ts`、`tests/markdownGluedLatex.test.ts`、`tests/markdownProsePreservation.test.ts`、`tests/markdownTableMath.test.ts`、`tests/htmlTableToMarkdown.test.ts`、`tests/tableTranslation.test.ts`、`tests/katexConfig.test.ts`、`tests/safeHtml.test.ts`、`tests/mineruVisualBlocks.test.ts`、`tests/mineruSplitMerge.test.ts`、`tests/ragRetrievalQuality.test.mjs` 全绿；若旧测试锁死已确认缺陷，须在变更记录逐条说明。
- **数据与仓库安全**：不提交任何测试 PDF、本地 `.mineru-cache` 片段或未脱敏水印文本；不触碰工作区既有未跟踪文件 `docs/plans/2026-12-04-mcp-retrieval-fidelity-and-integration-remediation.md`。

### 4.2 非目标（本期不做）
- 不替换 MinerU 解析引擎，也不新增外部 AST/NLP 分词或词典依赖（如 `hunspell`）。
- 不对 OCR 原生缺字（PDF 文本层缺字形如 `coeficient` / `eficient`）做自动英文拼写纠错（仍由单篇「重新识别 → 强制 OCR」或 AI 视觉重析处理）。
- 不重做阅读器 UI 视觉排版、虚拟列表内核或 Tiptap 编辑器内核。
- 不在未获确认前对所有历史已索引文献自动触发静默全量远程 Embedding 重算（沿用既有「RAG 待更新」角标与按需/手动重建流）。

---

## 5. 统一验证与交付标准

每个 Batch 合入 `main` 前均须满足：
1. **构建与类型检查**：`npm run build`（含 `bundle-preload.cjs`、6 套 `tsconfig` 含 `checkJs`、`vite build`）零报错；涉及前端文件改动同步执行 `npm run lint`（0 error，warning 不超过阈值 `206`）。
2. **自动化单测**：`npm test` 全部既有测试通过，并按批次补齐以下新增回归测试：
   - **Batch 1**：扩展 `tests/cleaningRegexAudit.test.ts`、`tests/katexConfig.test.ts`、`tests/tableTranslation.test.ts`、`tests/htmlTableToMarkdown.test.ts`，覆盖 `\ v_h` / `\ d t` / `x_{MAC\ ref}` / `\bar{\bf f}` / `\dot{\bf \Phi}` / `x_{w, \ }`、表格 `$V_{flutter} < 1.15 * V_D$ based on FAR`、`$C_d < C_{d0}$ $C_1 > C_{l0}$`、以及 `normalizeMarkdownMath` 幂等性。
   - **Batch 2**：覆盖 3+ 段 `snake_case`、未加花括号上下标、中文 `M=0.7~0.8`、`-0.00276 1 / s`、`Multiple \tag`、`\mathbfit`/`\textdegree`/`\eqref`、环境内 `\left`/`\right` 配平、嵌套花括号 `\text{...}`、同行货币与 `\$`、多行 `$$ tail` / 列表 `- $$` / 4 空格缩进代码、MathML `<mfrac>`、嵌套 `<table>`、真空行、`NoteMathText` 尾随正文。
   - **Batch 3**：覆盖 `isMineruListMetadataNoise` 保留 `"- text"`/`"2. text 中文"`、图注+图脚注、`page_aside_text` 4 处统一排除、空页字典 `{}`、`middle.json` 子块与无 `raw_type`、`flat` 嵌套 `content`、`mineruMerge.cjs` 不改正文/远程 URL 与 `images/` 前缀、`mineruOcrFallback.ts` 空块切 OCR 与逐源回退、`aiCommands.cjs` 译文不截断与 `<thought>` 剥离、MCP `get_paper_outline` 应用 `parse-edits` 与标题清洗。
   - **Batch 4**：覆盖连字/软连字符/零宽/控制符清洗、FTS 数学字母对称折叠、`Re_c` 变体、`skipOcrHeuristics` 保护 `textOverride`、`J ESDU`/`mint<sub>f</sub>`/`thrust<sub>fraction</sub>`/`A<sup>T</sup>B`/`Fe<sub>x</sub>O`、`Multi-fidelity`/`aero-structural` 保守断词、`pdfMetadata.ts`/`importMetadata.ts`/`text.ts`/`blockReparseSanitizer.cjs`/`readerQaCitations.ts`/`mineruCommands.cjs` 边界。
3. **197 篇真实缓存只读重放对照（Batch 1、2、4 必跑）**：记录改动前后对比指标：
   - 独立/行内公式严格模式 KaTeX 失败数（Batch 1 目标：自伤 `40 → 0`，`inlineFail` `≤ rawFail`；Batch 2 目标：`Multiple \tag` `89 → 0`）；
   - `tableTranslation.ts` 奇数 `$` 截断槽位（`27 → 0`）与 `htmlTableToMarkdown` `<`/`>` 丢失（`2 → 0`）；
   - `normalizeMarkdownMath` 非幂等块（`8 → 0`）；
   - 连字（`8,910 → 0`）、软连字符（`385 → 0`）、零宽字符（`185 → 0`）、控制字符（`2,686 → 0`）；
   - `page_aside_text` 过滤（`869`）、图片脚注保留（`250`）、MCP 标题伪上下标（`10 → 0`）与连字（`59 → 0`）。
4. **变更记录与桌面抽检**：每批在 `docs/changes/` 补写变更记录并回写本计划文档头部状态；Batch 1–3 完成后在 Windows 桌面端抽检含密集公式、含 `<`/`>` 表格、AIAA 边栏水印、中文区间 `~` 与手改 `<sub>` 的真实文献各 1 篇。
