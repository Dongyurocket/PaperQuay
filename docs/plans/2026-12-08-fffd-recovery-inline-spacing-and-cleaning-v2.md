# 识别质量提升、`U+FFFD`（�）恢复与规则清洗/正则化二期优化计划

- 日期：2026-12-08
- 状态：**Batch 1–4 已全部实施并通过工程门禁与 209 篇只读重放（D1–D6 均按推荐方案采纳；本地工作区未提交，待桌面端手工目视抽检）**
- 代码基线：`main` `e560467`（`v0.5.7`；当前 RAG 抽取器版本保持 `mineru-chunks-v6`）
- 调研方式：用户实机截图逐句溯源 + 核心源码逐文件核验 + 本地真实 MinerU 缓存只读全量扫描与 `pdfjs-dist` 恢复原型验证（**未修改任何源码、缓存、SQLite 数据库或 Git 状态**）
  - 真实语料范围：`.mineru-cache` 共 **209 篇** `content_list_v2.json` / **24,597 页** / **310,669 个块** / **126,838 条公式**（`29,170` 独立 + `97,668` 行内）/ **206 份** `paper_reader_manifest.json`
  - 后端分布（来自 `layout.json` 尾部元数据）：`hybrid | ocr=false | v=3.4.4` **113 篇**、`hybrid | ocr=true | v=3.4.4` **11 篇**（共 **598 页**）、`hybrid | ocr=false | v=3.4.0` **2 篇**、无 `layout.json` 的历史/分卷合并缓存 **83 篇**
- 关联文档：
  - [2026-12-08 识别质量提升、U+FFFD 恢复与规则清洗二期优化落地（Batch 1–4）](../changes/2026-12-08-batch4-pdfjs-cache-and-typography-cleanup.md)
  - [2026-12-07 识别结果规则清洗与正则化深度审计及优化计划](2026-12-07-recognition-cleaning-and-normalization-optimization.md)（已在 `4caddff` / `v0.5.6` 落地）
  - [2026-12-07 识别结果规则清洗与正则化优化落地](../changes/2026-12-07-recognition-cleaning-and-normalization-optimization.md)
  - [2026-12-02 MinerU 识别链路、后处理正则化与排版美观度综合优化计划](2026-12-02-mineru-parse-normalization-and-typography-optimization.md)（`v0.5.0` 完成）
  - [2026-11-27 统一有效块文本（C 方案）](2026-11-27-unified-effective-block-text.md)

---

## 0. 执行摘要与截图溯源（先看这一页）

在 `v0.5.6` 完成首轮清洗止血（消除 40 条公式自伤、表格 `<`/`>` 截断、非幂等块、Unicode 连字与控制字符等）后，用户实机阅读截图（对应本地缓存 `document-74178286` 第 5 页 `block 11–14`，由 MinerU `3.4.4` `hybrid` 后端在 `_ocr_enable: false` 下生成）仍暴露出 **4 类典型缺陷**；随后对全库 **209 篇**缓存的只读重放证实，这些问题均具有系统性、可量化且根因明确：

### 0.1 截图逐项归因对照（`document-74178286`，Aerospace Science and Technology, 2024）

| 位置 | 截图显示 | MinerU `content_list_v2.json` 原值 | 本机 `pdfjs-dist` 原 PDF 文本层 | 精确根因 | 治理层 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| p.5 b11 | `chord � and`、`distribution (�)` | `chord � and`、`distribution (�)`（`U+FFFD`） | `chord 𝑐 and`（`U+1D450`）、`distribution (𝛽)`（`U+1D6FD`） | MinerU `3.4.4 hybrid`（`ocr=false`）对 `text` 块直接走 PDF 文本层提取（`score = 1`，`_model.json` 中 `content: null`），将非 BMP 数学字母（`U+1D400–U+1D7FF`）损坏为 `U+FFFD` | **Batch 2（R1 本地 `PDF.js` 恢复）** |
| p.5 b13 | `propeller radius � as` | `propeller radius � as` | `propeller radius 𝑅 as`（`U+1D445`） | 同上（单字母数学斜体未触发 `inline_equation` 视觉识别，落入 PDF 文本层提取） | **Batch 2（R1）** |
| p.5 b11 | `we in tentionally set` | `"we in tentionally set"`（`layout.json` 行尾 `"we in"` + 下行 `"tentionally"`） | `we in-tentionally`（含 `U+002D` 连字符） | MinerU 文本层提取丢弃行尾连字符，合行时补为空格；同文另有 `cor roborated` | **Batch 2（R1 连带修复）** |
| p.5 b12–14 | `t/cranging`、`n_bor`、`Δβ(for` | `equation_inline` 后 `text` span 开头无空格（`"ranging..."` / `"or..."` / `"(for..."`）；但同目录 `full.md` 有空格 | `𝑡∕𝑐 ranging`、`𝑛𝑏 or` | `renderInlineMarkdownContent`（`src/services/mineru.ts:331-348`）仅在相邻 `$` 与 `$` 之间插空格，**未在公式与正文词/左括号之间补空格** | **Batch 1（C1）** |
| 同文 p.13 | `afected` / `eficiency` / `diference` / `suficiently` / `takeof` | 同左（全篇 **53 处**掉 `f`） | `affected` / `efficiency` / `difference` / `sufficiently` / `takeoff` | MinerU `hybrid`（`ocr=false`）对部分 PDF `ff`/`ffi` 连字提取丢 1 个 `f` | **Batch 2（R1）+ Batch 4（C7）** |

### 0.2 四项核心实证结论

1. **`�`（`U+FFFD`）并非 PaperQuay 解包乱码，而是 MinerU `hybrid`（`ocr=false`）提取非 BMP 数学字母的源头缺陷，且绝大多数可零成本本地还原**：
   - 全库 **37 / 209 篇（`17.7%`）**、**1,138 个块**、**2,530 处** `U+FFFD`（其中正文/图表/标题/列表/表格块 **2,001 处**，页眉/页脚/页码/页脚注等装饰块 **529 处**；`equation` 独立公式块 **`0` 处**）。
   - `hybrid | ocr=false | v=3.4.4`：**31 / 113 篇（`27.4%`）**含 `1,258` 处 `U+FFFD`；历史/分卷缓存 `unknown`：**6 / 83 篇**含 `1,272` 处；而 **`hybrid | ocr=true | v=3.4.4` 全部 11 篇（598 页）为 `0` `U+FFFD`、`0` 掉 `f`、`0` PUA**。
   - `layout.json` 中 **`2,493 / 2,493`（`100.0%`）**含 `U+FFFD` 的 span 置信度均为 `score = 1`（含 `preproc_blocks` 与 `para_blocks`），`31 / 31` 篇对应 `_model.json` 均含 **`0`** 个 `U+FFFD`（因 `hybrid` 跳过了 `text` 块的 VLM 识别）。
   - **全部 37 篇含 `U+FFFD` 文献的原 PDF 均在本地存在**（31 篇有 `*_origin.pdf`，6 篇历史缓存经 `manifest.pdfPath` 核验 `6/6` 存在）。
   - **极简验证结论**：对 31 篇含 `*_origin.pdf` 文献的 **845 个**正文 `U+FFFD` 槽位（`1,235` 字符）做全页双侧锚点探测，仅 **3 篇 / 31 槽位（`3.7%`）**连 `PDF.js` 自身也含 `U+FFFD`；已还原的 **`342 / 342`（`100.0%`）全部为 `U+1D400–U+1D7FF` 非 BMP 数学字母符号**。升级为 **bbox 范围对齐原型**后，6 篇代表文献恢复率达 **`244 / 300 = 81.3%`**（截图文献 `document-74178286` 达 **`28 / 30 = 93.3%`**、`document-c1f1ea6c` **`84 / 90 = 93.3%`**、`document-a1a61ad8` **`23 / 25 = 92.0%`**、`document-0893bd54` **`18 / 20 = 90.0%`**），**零云端额度、零 LLM token、单页耗时毫秒级**。
2. **两项高覆盖率前端提取缺陷正在影响过半文献**：
   - `renderInlineMarkdownContent` 漏补行内公式与正文边界空格：影响 **128 / 209 篇（`61.2%`）**、共 **20,624 处**（`afterEqAlpha` `19,869` + `afterEqOpenParen` `741` + `beforeEqAlpha` `11` + `beforeEqCloseParen` `3`）。
   - 图注/表注/脚注提取丢失 `equation_inline` 的 `$...$` 定界符：`extractCaptionFromMineruBlock`、`extractTableFootnoteFromMineruBlock` 与 `toMarkdownFragment`（`case 'image'`）经由 `extractTypedContentText` → `collectTextParts`（返回裸 LaTeX），导致 **3,250 个**字段（图注 `2,888`、图脚注 `80`、表注 `220`、表脚注 `62`）丢失 `$...$`，退化为依赖启发式正则二次猜包。
3. **三类非 `U+FFFD` 字体编码/连字污染仍大量残留**：
   - **私用区 PUA（`U+E000–U+F8FF`）**：**19 篇 / 2,537 字符**，其中 **`2,513` 字符（`99.1%`）**属于 Microsoft/Adobe Symbol 与 Wingdings 编码（`U+F020–U+F0FF` `1,620`、`U+F8EB–U+F8FE` 垂直括号扩展件 `893`）；实样抽检证实 **`U+F06C` 与 `U+F0E0` 在 Symbol 与 Wingdings 中存在语义歧义**（行首 `U+F06C` 为项目符号 `•` 而非 `λ`，`shaft U+F0E0 thrust` 为 `→` 而非 `◊`），必须按上下文分流。
   - **UCS-2 16 位截断数学字母（`U+D400–U+D7FF` = `(0x1D400–0x1D7FF) & 0xFFFF`）**：**2 篇 / 130 字符**（如 `휂` `U+D702` → `𝜂` `U+1D702`、`휎` → `𝜎`、`휏` → `𝜏`、`휙` → `𝜙`、`휌` → `𝜌`、`휃` → `𝜃`）；全库唯一真韩文仅 1 篇 3 字（`U+AC00–U+D3FF`），可设邻域护栏实现 100% 精确还原。
   - **连字 `ff` 掉字与异常空白/脚本**：**47 篇 / 6,773 处**掉 `f`（`diferent` `1,050`、`coeficient` `958`、`eficiency` `613`、`diference` `552`、`efects` `494`、`efect` `422`、`takeof` `308` 等）；**7 篇 / 148 处** Indic/Sinhala + **2 处** Ethiopic（Cambria Math 坏 CMap）；**6,355 处** `NBSP`（`\u00A0`）+ **134 处**特殊空格（`\u2000–\u200A`/`\u202F`/`\u205F`）+ **24 处**游离组合重音。
4. **KaTeX 残余失败与解析链路/缓存卫生仍有明确收口空间**：
   - 全库 **126,838 条**公式严格模式通过率已达 **`99.93%`**，仅剩 **91 次 / 85 条唯一失败**（独立 `51`、行内 `34`），其中 **34 条（`40.0%`）**是 `\text{...}`/`\textit{...}` 内嵌裸数学 token（`_`、`^`、`\leq`、`\geq`、`\Delta`、`\sqrt`、`\frac` 等）；另发现 `preprocessLatexForKatex` 行 419 `latex.trim()` 会把尾随控制空格 `\ ` 剪成非法孤立 `\`。
   - 文献库单篇与批量解析入口漏传 `detectSampleText`（`language: 'auto'` 静默退回 `'ch'`）；`manifest` 未记录解析参数与质量摘要（`0/206`）；`readZipWithAdm` 未识别 `layout.json` 且对二进制 PDF/图片执行 `data.toString('utf8')`；`prepareMineruCacheForReparse` 漏清历史 UUID 文件，造成 **46 个目录残留 48 份重复 `*_origin.pdf`（`309.7 MB`）与 144 份重复 JSON（`47.7 MB`），合计 `357.4 MB` 冗余**（全部 `*_origin.pdf` 占顶层缓存 `1,024.2 / 1,783.1 MB = 57.4%`）。

### 0.3 全链路问题热区与三层治理架构

```mermaid
flowchart LR
  PDF["本地原 PDF"] -->|"R2 前置 PDF.js 多页健康探针"| GATE["参数决策: language 与 ocrMode"]
  GATE -->|"PDF.js 本身坏 CMap / 扫描件 -> is_ocr=true"| CLOUD["MinerU 云端/本地解析"]
  GATE -->|"PDF.js 正常 -> 常规解析"| CLOUD
  CLOUD -->|"P1 ZIP 仅文本转 UTF-8 + 识别 layout.json"| CACHE["MinerU 原始缓存 (只读不变)"]
  CACHE -->|"P2 重解析清理旧 UUID 冗余"| CACHE
  CACHE -->|"R1 bbox + 上下文锚点对齐 PDF.js"| PATCH["派生补丁 pdfjs_repair_patch.json"]
  PDF -->|"按需局部提取 textContent"| PATCH
  PATCH -->|"R3 质量诊断写入 manifest"| META["qualitySummary (残余 FFFD/PUA/f-drop/KaTeX)"]
  CACHE --> PARSE["mineru.ts 提取 (C1 补空格 / C2 保留图注 $)"]
  PATCH --> PARSE
  PARSE --> CLEAN["typographyNormalize + markdown + katexConfig (C3-C7)"]
  CLEAN --> VIEW["阅读器 / 翻译 / RAG / MCP 统一有效块"]
  META -->|"R5 轻量提示条 + 一键定位残余 FFFD"| AI["单块/受控局部 AI 视觉重析 (parse-edits)"]
  AI --> VIEW
```

### 0.4 问题与改进台账总表

#### A. 识别质量与 `�` 恢复（`R1–R5`）

| 编号 | 级别 | 主题 | 涉及源码 | 语料实证规模 |
| :--- | :--- | :--- | :--- | :--- |
| **R1** | **P0** | 本地 `PDF.js` bbox + 上下文锚点无损恢复 `U+FFFD`（连带修复 `in tentionally` 断词与 `afected` 掉 `f`） | 新增 `src/features/reader/pdfjsBlockRepair.ts`；接入阅读器/缓存加载与可选 CLI/批量任务 | **37 篇 / 1,138 块 / 2,530 处** `U+FFFD`（正文等非装饰 `2,001` 处）；原型实测 6 篇代表文恢复 **`244 / 300 = 81.3%`**（截图文 `93.3%`），仅 `3/31` 篇（`31/845 = 3.7%`）连 `PDF.js` 自身含 `U+FFFD` |
| **R2** | **P1** | 解析前 `PDF.js` 多页文本层健康探针（语言 + CMap 损坏 + 扫描件密度） | `src/features/reader/mineruOcrFallback.ts`、新增 `src/features/reader/pdfHealthProbe.ts` | 提前识别 `document-dceee8ab`（22）、`document-21822fd0`（543）、`document-348df500`（13）、`document-5ac5d4db`（前 15 页 5）等 `PDF.js` 自身坏 CMap PDF，首次解析直切 `is_ocr: true` |
| **R3** | **P1** | 解析后质量诊断器 `assessMineruParseQuality` 与 `MineruCacheManifest` 扩展 | `src/features/reader/readerShared.ts:744`、`readerLibraryPreview.ts:175-229`、`documentReaderManifest.ts` | 当前 `0 / 206` 份 manifest 记录 `modelVersion`/`language`/`usedOcr`/后端版本与质量指标 |
| **R4** | **P1** | 补齐文献库单篇/批量解析 `detectSampleText` 与阅读器 `onRetry` 回调；实测核验 API `is_ocr` | `useReaderLibraryActions.ts:419-448`、`useReaderLibraryBatchActions.ts:246-257`、`useReaderDocument.ts:1372-1393`、`electron/backend/mineruCommands.cjs:256-270` | 文献库单篇与批量入口缺 `detectSampleText`，`language: 'auto'` 静默退回 `'ch'`；阅读器重试无进度提示 |
| **R5** | **P1** | 阅读器残余 `�` 轻量诊断提示条、快速定位跳转与 `blockReparsePrompt` 强化 | `src/features/blocks/BlockViewer.tsx`、`blockViewerContent.tsx`、`MineruReparseDialog.tsx`、`electron/backend/prompts/blockReparsePrompt.cjs:39-63` | 兜底 `PDF.js` 也无法恢复的 `~3.7%` 真坏 CMap 槽位及 `7 篇 / 150 处` Cambria Math Indic/Ethiopic 乱码 |

#### B. 规则清洗与正则化（`C1–C7`）

| 编号 | 级别 | 主题 | 涉及源码 | 语料实证规模 |
| :--- | :--- | :--- | :--- | :--- |
| **C1** | **P0** | `renderInlineMarkdownContent` 补齐行内公式与正文边界空格 | `src/services/mineru.ts:320-348` | **128 / 209 篇（`61.2%`）**、**20,624 处**（`afterEqAlpha` `19,869`、`afterEqOpenParen` `741`、`beforeEqAlpha` `11`、`beforeEqCloseParen` `3`） |
| **C2** | **P0** | 图注/表注/脚注保留 `equation_inline` 的 `$...$` 定界符 | `src/services/mineru.ts:168-197, 702-726, 835-842, 890-896, 1742-1785` | **3,250 个字段**（图注 `2,888`、图脚注 `80`、表注 `220`、表脚注 `62`）当前丢失 `$...$` |
| **C3** | **P1** | 攻克残余 KaTeX 严格失败（`\text{...}` 内嵌数学、尾随 `\ ` 误裁、嵌套双下标、`&` 转义、缺失宏、`\2.50` 货币） | `src/utils/katexConfig.ts:14-49, 363-371, 410-426`、`src/utils/markdown.ts:407-460` | 209 篇 `126,838` 条公式残余 **91 次 / 85 条唯一失败**；其中 `\text{...}` 裸数学占 **34 条（`40.0%`）**、缺失宏 `6`、`\2.50` `7`、`&` `3`、尾随 `\` `2`、嵌套双下标 `2`、悬空 `_` `2` |
| **C4** | **P1** | 上下文感知 Symbol / Wingdings PUA 映射与 Adobe 垂直括号件转换 | `src/shared/typographyNormalize.cjs:90-117` | **19 篇 / 2,537 字符**（可安全覆盖 `U+F020–U+F0FF` `1,620` + `U+F8EB–U+F8FE` `893` = **`2,513` 字符 / `99.1%`**） |
| **C5** | **P1** | UCS-2 16 位截断数学字母恢复（`U+D400–U+D7FF` → `+0x10000`） | `src/shared/typographyNormalize.cjs:90-117` | **2 篇 / 130 字符**（`document-246909ba`: `35`、`document-b15405d7`: `95`）；真韩文 `0` 误伤 |
| **C6** | **P2** | 非常规空白、非字符、变体选择符与游离组合重音归一 | `src/shared/typographyNormalize.cjs:90-117` | `NBSP` **`6,355`**、特殊空格 **`134`**、游离组合重音 **`24`**、非字符 **`4`**、变体选择符 **`3`** |
| **C7** | **P2** | 零歧义闭合词表 `ff` 掉字修复与受控行内复合词空格连字符收敛 | `src/shared/typographyNormalize.cjs:119-168`、`src/shared/ragQueryUtils.cjs` | `ff` 掉字 **47 篇 / 6,773 处**；行内 `word- word` **136 处**（须保护 `69` 处德语 `Luft- und` 及破折号/边栏交错） |

#### C. 链路一致性与缓存治理（`P1–P4`）

| 编号 | 级别 | 主题 | 涉及源码 | 语料实证规模 |
| :--- | :--- | :--- | :--- | :--- |
| **P1** | **P1** | `readZipWithAdm` 识别 `layout.json` 且跳过二进制文件 UTF-8 解码 | `electron/backend/utils.cjs:1763-1836`、`electron/backend/mineruMerge.cjs` | MinerU `3.4.4` 产出 `layout.json` 而非 `middle.json`；当前对 `.pdf`/图片无条件 `data.toString('utf8')` |
| **P2** | **P2** | 重解析清理旧 `layout.json` 与 UUID 冗余产物 + 手动清理工具 | `electron/backend/mineruCacheCommands.cjs:26, 209-243` | **46 个目录**残留 **48 份重复 `*_origin.pdf`（`309.7 MB`）** + **144 份重复 JSON（`47.7 MB`）** = **`357.4 MB`** |
| **P3** | **P1** | 补丁与新清洗跨端同步（阅读器 / 翻译 / 摘要 / RAG / MCP）与单次索引版本递增评估 | `src/features/reader/readerRag.ts`、`translationSource.ts`、`electron/mcp/knowledgeMcpService.cjs`、`src/shared/ragIndexVersions.cjs` | 避免阅读器已修复 `U+FFFD` 而 RAG / MCP / 翻译仍读到 `�` |
| **P4** | **P2** | `MineruReparseDialog` 展示基于 `qualitySummary` 的推荐参数提示 | `src/features/reader/MineruReparseDialog.tsx` | 减少用户重解析时沿用 `auto` 导致重复产出完全相同的 `U+FFFD` 结果（如 `document-74178286` 两次等长 `264,479` 字节产物） |

---

## 1. 关键设计决策（D1–D6，待确认）

| 编号 | 决策项 | 推荐方案 | 未采用备选 |
| :--- | :--- | :--- | :--- |
| **D1** | `PDF.js` 恢复的 `U+1D400–U+1D7FF` 数学字母展示形式 | **在非数学区转为标准行内 LaTeX**（如 `𝑐` → `$c$`、`𝛽` → `$\beta$`、`𝑅` → `$R$`、`𝛿𝑟` → `$\delta r$`，并复用 `C1` 空格规则），使其与同段 KaTeX 公式（`$t/c$`、`$n_b$`、`$\Delta\beta$`）字体、斜体与基线完全一致；在 FTS 检索侧自动经 `normalizeTextForSearch` 折叠为 ASCII/希腊字母。 | 直接保留裸 Unicode `𝑐` / `𝛽` / `𝑅`（Windows 默认无衬线字体下 Plane-1 数学字母字宽/字重与 KaTeX 割裂，且翻译模型偶发丢弃或改写 Plane-1 字符）。 |
| **D2** | `PDF.js` 恢复补丁的持久化方式 | **独立派生 sidecar 文件**（`<cacheDir>/pdfjs_repair_patch.json`，记录 `schemaVersion`、`sourceSignature`、`pdfFingerprint` 与 `blocks: Record<blockId, { origHash, patches }>`），**零改写**原始 `content_list_v2.json`，且优先级**低于**用户手改 / AI 重析 `parse-edits`；重解析时随缓存自动失效清理。 | 原地修改 `content_list_v2.json`（破坏“原始 MinerU 产物只读”红线，难以回滚或区分原始识别与本地修补）。 |
| **D3** | `ocrMode: 'auto'` 下的 OCR 升级触发策略 | **分层零浪费策略**：① 解析前 `PDF.js` 探针仅当 **PDF.js 本身也含严重 `U+FFFD`/PUA/无文本层**（扫描件或真坏 CMap）时，首次即直传 `is_ocr: true`；② 若 `PDF.js` 正常，常规解析后立即运行本地 **R1 `PDF.js` 恢复**；③ 若恢复后**仍残留**高密度 `U+FFFD`/Indic 坏 CMap（如 `>= 10` 处且占非装饰块 `>= 5%`），**不静默扣双倍云端额度**，而是在阅读器弹出轻量提示条推荐一键「强制 OCR 重析」或「仅 AI 视觉修复残余块」。 | 只要 MinerU 产出含任意 `U+FFFD` 就静默整篇重跑 `is_ocr: true`（对 `28/31` 篇 `PDF.js` 本身干净的文献纯属浪费双倍云端解析额度与等待时间，尤其 100+ 页学位论文）。 |
| **D4** | 行内公式与正文边界补空格的语种边界（`C1`） | **英文/数字/`(`/`[`（内含拉丁或数字）补单空格**；**CJK 汉字侧不强行插入 ASCII 空格**（全库 `eqAfterCjk: 2,963`、`eqBeforeCjk: 160` 保持既有中文行文习惯与单测兼容，阅读器视觉呼吸感通过 `.katex` CSS 轻量水平微距实现）；绝不在 `, . ; : ! ? ) ] } ， 。 、 ； ： ）`、`'s`/`’s`、`-`/`–`/`—`、`/`、`%`、`°` 及标点后上标脚注 `$^{a}$` 处插空格。 | 中英文一刀切在所有 `$` 两侧硬插空格（破坏中文学术排版紧凑感并扰动大量中文翻译缓存指纹）。 |
| **D5** | `ff` 掉字（`6,773` 处）与无连字符断词（`in tentionally`）的修复策略 | **双轨精准修复**：① 存在本地 PDF 时，优先由 **R1** 在含 `U+FFFD` 块（及可选扫描命中块）中用 `PDF.js` 原文精确回填 `affected` / `in-tentionally`（零误改）；② 规则层（**C7**）仅维护**零歧义闭合词表**（单 `f` 拼写绝非合法英文词的高频学术词，如 `coeficient`/`diferent`/`eficiency`/`eficient`/`efect`/`suficient`/`afect`/`takeof`/`tradeof`/`ofset`/`stifness`/`difusion`/`of-design` 等及其形态变化），默认同时服务检索归一与展示清洗（仅在代码/数学/URL/专有名词外触发）；**禁止**对通用英文后缀（如 `ability`）做无词典盲拼。 | 引入大型 NLP/拼写检查库（如 `hunspell`）或通用后缀正则拼接（增加包体且误伤 `its ability`、作者姓氏、代码标识符）。 |
| **D6** | `*_origin.pdf` 与重解析历史 UUID 冗余文件治理 | ① `prepareMineruCacheForReparse` 在重解析前清理旧 `layout.json` 与 UUID 前缀产物（阻断增量膨胀）；② 新解析解包时，若主文库已有可读原始 PDF 附件，默认**不重复落盘** `*_origin.pdf`（按需恢复时直接读 `manifest.pdfPath` / 文库附件；无外部 PDF 时才保留）；③ 历史已积累的 `357.4 MB` 冗余仅提供**设置页手动清理按钮**（先预览可释放字节数，不静默删除）。 | 永远全量保留所有历史 `*_origin.pdf` 与 UUID JSON（每重解析一次缓存翻倍），或启动时静默删文件。 |

**实施决策：D5、D6 均采用推荐方案。** 对全库语料扫描后，规则表排除了可能是引用标题、合法外语拼写或短语边界的 `bufet`、`trafic`、`oficial` 与 `afixed`；其余闭合候选在 209 份当前缓存中没有已知误改。

---

## 2. 分批次实施路线

不引入任何外部 npm 依赖，不改写已落盘的 `content_list_v2.json` 原始文件，不改动 SQLite 表结构。按「**先零风险立竿见影止血 → 再攻克 `�` 根因与字体编码 → 再补源头探针与交互闭环 → 最后精修规则与缓存卫生**」拆分为 **4 个高内聚批次**：

| 批次 | 主题 | 建议分支 | 预估工作量 | 覆盖编号 | 核心交付与预期收益 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Batch 1（P0）** | 立即止血：行内公式空格、图注公式定界符与残余 KaTeX 失败 | `fix/p0-inline-eq-spacing-caption-katex` | 1.5–2 人日 | C1, C2, C3 | 消除 **20,624 处**（128 篇）行内公式粘连正文（`t/cranging` → `$t/c$ ranging`）；恢复 **3,250 个**图注/表注/脚注的 `$...$`；严格模式 KaTeX 唯一失败预计 **`85 → ~30` 以下**（自伤继续保持 **`0`**） |
| **Batch 2（P0/P1）** | 核心攻坚：本地 `PDF.js` 无损恢复 `�` 与 PUA / UCS-2 / 空白归一 | `feat/p0-pdfjs-fffd-recovery-and-encoding` | 2.5–3.5 人日 | R1, C4, C5, C6 | 零云端成本恢复 **~80–95%** 可定位正文/图注 `U+FFFD`（截图文 `document-74178286` `30` 处正文预计恢复 `28–30` 处）并连带修复 `in tentionally`；清洗 **`2,513 / 2,537`** PUA 字符、**`130 / 130`** UCS-2 截断希腊字母、**`6,489`** 非常规空白 |
| **Batch 3（P1）** | 源头提质与闭环：前置探针、质量摘要、入口对齐与残余 `�` 引导 | `feat/p1-parse-health-probe-and-reparse-ux` | 2–2.5 人日 | R2, R3, R4, R5, P4 | 真坏 CMap/扫描件首次解析自动切 `is_ocr: true`；修复文献库 `language: 'auto'` 静默回退 `'ch'`；`manifest` 持久化参数与 `qualitySummary`；阅读器提供残余 `�` 提示条、块级跳转与强化视觉重析 Prompt |
| **Batch 4（P1/P2）** | 规则精修、跨端一致与缓存卫生 | `feat/p2-ligature-dict-mcp-parity-cache` | 1.5–2 人日 | C7, P1, P2, P3 | 零误报修复 **`6,773` 处** `ff` 掉字与受控行内复合词空格；`readZipWithAdm` 识别 `layout.json` 且免二进制 UTF-8 解码；重解析清理冗余并支持手动释放 **`~357.4 MB`**；RAG / MCP / 翻译统一消费补丁并单次评估升级 `mineru-chunks-v7` |

> **RAG 索引版本号说明**：Batch 1–3 开发期间暂保持 `MINERU_RAG_EXTRACTOR_VERSION = 'mineru-chunks-v6'`；待 Batch 4 合入 P3（跨端接入 `pdfjs_repair_patch.json` + C1/C2/C4/C5/C7 全部稳定）后，统一评估是否一次性递增至 `mineru-chunks-v7`，避免连续触发多轮全库重建。

---

## 3. 详细技术方案

### 3.1 Batch 1（P0）：行内公式空格、图注定界符与 KaTeX 残余修复

#### 3.1.1 修复 `renderInlineMarkdownContent` 行内公式与正文边界粘连（C1）
- **位置**：`src/services/mineru.ts:320-348`
- **根因**：MinerU `content_list_v2.json` 将 `paragraph_content` 等拆为 `{ type: 'text' }` 与 `{ type: 'equation_inline' }` 数组，且常剥除 `equation_inline` 后紧邻 `text` span 的前导空格（如 `"ranging from 8.76%"`、`"or the propeller radius"`、`"(for variable pitch"`）；`full.md` 在 MinerU 导出时自动补了空格，但 `renderInlineMarkdownContent` 仅在 `prevTrimmed.endsWith('$') && nextTrimmed.startsWith('$')` 时插空格，导致 **128 篇 / 20,624 处**粘连。
- **改动**：抽出纯函数 `joinInlineMarkdownParts(parts)`，在追加每个非空 `rendered`（并记录节点 `kind: 'display_math' | 'inline_math' | 'text'`，避免把货币 `$5` 误当公式）时按 **D4** 判定边界：
  1. **相邻公式**：任一方为 `display_math` 插 `'\n\n'`；双方均为 `inline_math` 插 `' '`（沿用既有行为，防合成 `$$`）。
  2. **`inline_math` → `text`**（且 `prev` 末尾无空白、`next` 开头无空白）：
     - 若 `next` 首字符为 ASCII 字母或数字（`[A-Za-z0-9]`，或拉丁扩展/希腊字母/数学字母 `[\u00C0-\u024F\u0370-\u03FF]`）：插 `' '`（修复 **`19,869` 处**），**例外**：若前式是极短纯数/符号且 `next` 为 `/`, `%`, `°` 则不插（它们本就非字母数字）；核查单 `s` 复数（语料实测仅 1 处 `$t = 0 :$|s`，插空格 `$t = 0:$ s` 反而更正确）。
     - 若 `next` 以 `(` 或 `[` 开头：当第 2 字符为 `[A-Za-z0-9\\$]` 时插 `' '`（修复 **`694 / 741` 处**，如 `$\Delta\beta$ (for...`、`$R^2=0.88$ [26].`）；当第 2 字符为汉字时按 **D4** 不强插（保留 `$L/D$(越大越好)`）。
     - 若 `next` 首字符为 `, . ; : ! ? ) ] } ' ’ - – — / % ° ， 。 、 ； ： ） 】 ”` 或汉字 `[\u4e00-\u9fff]`：**不插空格**。
     - 若 `next` 首字符为 `= < > + ± × ≤ ≥ ≈`（语料实测 `=` `152`、`<` `152`）：插 `' '`。
  3. **`text` → `inline_math`**（且双方无空白）：
     - 若 `prev` 末字符为 `[A-Za-z0-9,:;)]` 或 `]`：**除非** `next` 去掉 `$` 后以 `^` 开头（如标点后上标脚注 `$^{a}$`、`$^{\circ}$`，语料实测 `21` 处），否则插 `' '`（修复 `11 + 3 = 14` 处）。
     - 若 `prev` 末字符为 `( [ { ' ‘ " “ - – — /` 或汉字：**不插空格**。
  4. **中文阅读视觉微距（不改字符串）**：在 `src/app/index.css` 中对段落内非首尾 `.katex`（排除 `.katex-display`）补充极轻水平呼吸感（如 `margin-inline: 0.08em` 并在紧贴标点时收紧或仅作用于中英混排），实机确认不破坏英文词距。

#### 3.1.2 恢复图注、表注与脚注的 `$...$` 行内公式定界符（C2）
- **位置**：`src/services/mineru.ts:168-197, 702-726, 835-842, 890-896, 1742-1785`
- **根因**：`extractTypedContentText` 调用 `collectTextParts`，后者对 `equation_inline` 返回裸 `[normalizeRawLatexExpression(mathRaw)]`（无 `$...$`），被 `extractCaptionFromMineruBlock`、`extractTableFootnoteFromMineruBlock` 和 `toMarkdownFragment` `case 'image'` 直接送入 `<MarkdownContent>` 与翻译管线，导致 **3,250 个**字段丢定界符（复现：`image_caption` 中 `C_{L}` / `\alpha` / `R` 输出为 `"Variation of C_{L} with angle \\alpha for R = 0.75 m."`）。
- **改动**：
  1. 在 `src/services/mineru.ts` 新增 `extractTypedInlineMarkdown(block, preferredKeys, options)`，内部复用 `renderInlineMarkdownContent`（自动享有 **C1** 空格修复与 `$...$` 保留），并执行 `sanitizeFakeSuperscripts` + `normalizeDisplayTypography` + 轻量空白归一（仅压水平多空格，不破换行）。
  2. `toMarkdownFragment`（`case 'image'`）、`formatTableMarkdownParts`、`buildRenderableBlocks`（`captionText` / `tableFootnote`）与 `translationSource.ts` 改为消费保留 `$...$` 的 Markdown 版 caption/footnote。
  3. 需要纯文本 `alt` / 右键菜单标题（`BlockViewer.tsx:829`、`AssetFigure label`）处保留 `extractPlainCaption` 或剥离 `$` 展示，防止 `alt` 文本出现裸 `$`。
  4. 同步核验 `tests/mineruVisualBlocks.test.ts` 与 `tests/ragRetrievalQuality.test.mjs` 断言。

#### 3.1.3 攻克残余 KaTeX 严格模式失败（C3）
- **位置**：`src/utils/katexConfig.ts:14-49, 363-371, 410-426`、`src/utils/markdown.ts:407-460`
- **基于 209 篇 `126,838` 条公式实测（`85` 条唯一失败）的精准修复**：
  1. **修复 `preprocessLatexForKatex` 尾随 `\ ` 误裁（2 条唯一失败）**：`katexConfig.ts:419` `latex.trim()` 会把 `\kappa = 1.15 \ ` 的末尾空格剥掉留下孤立 `\`；改为先剥离奇数个反斜杠结尾的 `\\[ \t]*$`（`\kappa = 1.15 \ ` → `\kappa = 1.15`、`L=C_{L}q\` → `L=C_{L}q`），保留 `\\` 行分隔符。
  2. **修复 `\text{...}` / `\textit{...}` / `\textbf{...}` 内嵌裸数学 token（34 条唯一失败 = `40.0%`）**：
     - 新增括号深度扫描函数 `repairMathInsideTextCommands(latex)`（**仅在严格 `katex.renderToString` 失败或检测到非法文本模式 token 时按需执行，确保零自伤！**）：
       - 检测 `\text{...}` 体内（且不在已有 `$...$` 内）是否出现裸 `_` / `^`、关系/运算/希腊命令（`\leq`、`\geq`、`\leqslant`、`\geqslant`、`\neq`、`\approx`、`\times`、`\cdot`、`\pm`、`\Delta`、`\theta`、`\psi`、`\pi`、`\alpha..\omega`、`\varepsilon`）、`\sqrt`、`\frac`、`\left`；
       - 对简单内嵌片段（如 `ft^{2}`、`k_{x} = 0`、`0\leq\psi_{w}\leq 2\pi / N_{b}`、`5\times 10^{5}`、`NPASS\geq 151`、`\Delta t = v\Delta t`、`\sqrt{\frac{...}{...}}`）将其精确包裹为 `$...$`（KaTeX 原生支持 `\text{for $0 \leq \psi_w \leq 2\pi$}`！），保留周围英文词间距；
       - 仅当修复后的整条公式通过 KaTeX 校验时才采用，绝不降级原本合法的公式。
  3. **修复 `\text{...}` / `\mathrm{...}` 内未转义 `&`（3 条唯一失败）**：在非表格对齐上下文的 `\text{...}` / `\mathrm{...}` / `\textbf{...}` 内部，将未转义 `(?<!\\)&`（以及 `\ &`）转为 `\&`（如 `C_{D_{\mathrm{L&P}}}` → `C_{D_{\mathrm{L\&P}}}`、`E_{\mathrm{A\ & P}}` → `E_{\mathrm{A\ \& P}}`）。
  4. **补齐缺失学术宏（6 条唯一失败）**：在 `ACADEMIC_KATEX_MACROS` 新增 `\cosine: '\\cos'`、`\Breve: '\\breve{#1}'`、`\astrosun: '\\odot'`、`\itOmega: '\\mathit{\\Omega}'`、`\dprime: '\\prime\\prime'`（当不在上标内时由预处理补 `^{\prime\prime}`）；`\sp` 仅在作为独立控制词 `(?<!\\)\\sp(?![A-Za-z])` 时转为 `^`（避免误伤 `\space` 等）。同步补入 `LATEX_CONTROL_WORD_SET`。
  5. **扩展 `normalizeRepeatedScripts` 支持嵌套花括号与连续撇号（5 条唯一失败）**：`katexConfig.ts:365` 允许第二个下标/上标含 1 层嵌套花括号（修复 `W_0_{\text{calculated}}` → `{W_0}_{\text{calculated}}`），并处理 `^{\prime\prime}^{\prime\prime}` 与孤立 `'_j'` 双上标。
  6. **清理尾随悬空 `_` / `^`（2 条唯一失败）**：表达式末尾（`(?<!\\)[_^]\s*$`）无操作数时剥除悬空 `_`/`^`（如 `(u_{i})_` → `(u_{i})`）。
  7. **容错修复 MinerU 丢失 `$` 的转义货币数字（7 条唯一失败）**：如 `(\2.50/\text{gal})`、`(\36.00/\text{MWh})`、`(\277/kg)`——当 `(?<!\\)\\(\d+(?:\.\d{2})?)(?=\s*\/)` 出现在单位成本比值上下文时规范为 `\$2.50`（仅在严格模式报错 `Undefined control sequence: \<digit>` 时触发）。
  8. **保留 KaTeX “零自伤守卫”**：新增单测/全库重放断言，确保 `normalizeRawLatexExpression` 与 `preprocessLatexForKatex` **对原本可通过的 126,747 条公式自伤数严格为 `0`**。

---

### 3.2 Batch 2（P0/P1）：本地 `PDF.js` 无损恢复 `�` 与字体编码归一

#### 3.2.1 本地 `PDF.js` bbox + 上下文锚点恢复引擎（R1）
- **新增模块**：`src/features/reader/pdfjsBlockRepair.ts`（纯算法部分可抽至 `src/shared/pdfjsBlockRepairCore.cjs` 供单元测试与后端/MCP 共用，纳入 `tsconfig.checkjs.json`）。
- **输入**：MinerU `pages`（`content_list_v2.json`）+ 本地可读 PDF 路径（按优先级：`manifest.pdfPath` / 文库附件 → 缓存内 `*_origin.pdf`）。
- **核心算法（分四级置信度，宁缺毋滥、绝不臆测）**：
  1. **按需加载页**：仅扫描含 `\uFFFD`（或可选扫描含 `ff` 掉字 / 已知行尾断词模式）的页码，跳过全部干净页面；使用 `pdfjs-dist` `page.getTextContent()` 并将每个 `item.transform` 经 `Util.transform(viewport.transform, item.transform)` 映射到 MinerU v2 归一化 `[0..1000]` 坐标系（自顶向下）。
  2. **按块构建紧凑索引映射（UTF-16 码元对齐）**：
     - 筛取落入 `block.bbox` 适度外扩（`dx = ±22, dy = ±20`，若首轮未命中再放宽至 `±45` / 整栏）的 `textContent.items`，按行（`y` 聚类）再按 `x` 排序；
     - **关键实现细节**：维护**逐 UTF-16 码元**的 `rawRangeByNormIndex` 映射（兼容 `U+1D400–U+1D7FF` 代理对 `.length === 2`），在锚点匹配字符串 `nBox` 中折叠：空白、连字（`ﬁ→fi` 等）、软连字符/零宽字符、连字符 `[-–—]`、HTML `<sup>`/`<sub>` 标签、组合重音符（`\u0300-\u036F`，解决原型中 `document-74178286` p.5 唯一 2 处 `̄` 未命中问题）、以及 `ff → f` 容错（避免邻近词掉 `f` 干扰锚点）。
  3. **四级槽位匹配（覆盖 `paragraph_content`、`title_content`、`chart_caption`、`chart_footnote`、`image_caption`、`image_footnote`、`table_caption`、`table_footnote`、`table` HTML 单元格纯文本、`list_items[].item_content`）**：
     - **L1 双侧唯一锚点（bbox 内）**：以 `\uFFFD+` 为槽位（槽长 `k`），在同块拼接串中取左右邻域（遇其他 `\uFFFD` 或 `equation_inline` 占位符截断），按 `[10,10] → [8,8] → [6,6] → [5,5] → [8,3] → [3,8] → [4,3] → [3,4] → [3,2] → [2,3] → [2,2]` 递减查找；仅当候选切片**唯一**、非空、长度 `<= max(8, k * 3)` 且自身不含 `\uFFFD` / PUA 时接受。
     - **L2 单侧强锚点 + 码点类约束（bbox 内）**：当槽位位于 span 开头/结尾或紧贴 `<sub>`/`<sup>`/`equation_inline`（如 `document-71ff160c` 的 `�<sub>`、`document-d5e31dd1` 的 `�� Lift Sectional Force`）时，若单侧锚点长度 `>= 5` 且在 bbox 内唯一命中，取紧邻的 `k` 个 Unicode 码点，**强制校验**每个码点均属于 `U+1D400–U+1D7FF`（数学字母）或已知 Greek/Math 符号（`U+0370–U+03FF` / `U+2100–U+22FF`），否则拒绝。
     - **L3 组合重音协同恢复**：当原串为 `�\u0304` / `\u0304�`（如 `�̄`、`�̃`、`̇�`、`̂�`）时，识别 PDF.js 对应的 `𝑥̄` / `̄𝑥`，按 **D1** 规范输出 `$\bar{x}$` / `$\tilde{x}$` / `$\dot{x}$` / `$\hat{x}$`。
     - **L4 同块连带无损修复（可选开关，默认开启）**：在已加载 `PDF.js` 文本层的页面上，对同块内出现的：
       - **无连字符词内断词**（如 `we in tentionally set`）：若 `PDF.js` 在相同左右锚点间明确为 `in-tentionally`（含 `U+002D`/`U+00AD` 且经 `joinHyphenatedBreak` 合并为 `intentionally`），则精确替换；
       - **连字 `ff` 掉字**（如 `afected`、`eficiency`）：若 `PDF.js` 在相同左右锚点间明确为双 `f`（`affected`、`efficiency`），则精确替换。
  4. **输出格式映射（按 D1）**：
     - 编写 `mathAlphanumericToLatex(cluster)` 完整映射 `U+1D400–U+1D7FF`（含斜体、粗体、粗斜体、无衬线、黑板粗体、花体、拉丁/希腊字母与数字，如 `𝑐 → $c$`、`𝛽 → $\beta$`、`𝑅 → $R$`、`𝒙 → $\boldsymbol{x}$`、`ℝ → $\mathbb{R}$`、`𝛿𝑟 → $\delta r$`），并处理 `U+210E`（`ℎ → $h$`）。
     - 若原 `\uFFFD` 已位于 `<sub>`/`<sup>` 内或公式内，则不重复套 `$`。
     - 若 `U+FFFD` 替换后两侧紧邻 ASCII 词/数字，自动补齐合理空格（避免 `chord$c$and`）。
  5. **持久化与失效（按 D2）**：
     - 写入 `<cacheDir>/pdfjs_repair_patch.json`（原子写 tmp + rename），结构示例：
       ```json
       {
         "schemaVersion": 1,
         "sourceSignature": "content_list_v2.json:<mtimeMs>:<size>",
         "pdfFingerprint": "<size>:<mtimeMs>",
         "generatedAt": "2026-12-08T04:00:00.000Z",
         "stats": { "totalSlots": 30, "recoveredSlots": 29, "unrecoveredSlots": 1, "splitWordsFixed": 2, "fDropFixed": 53 },
         "blocks": {
           "page-5-block-11": {
             "origHash": "<sha256-16>",
             "spans": { "paragraph_content.0": "...chord $c$ and the pitch angle distribution ($\\beta$)...we intentionally set..." }
           }
         }
       }
       ```
     - **触发时机**：① 新解析完成落盘前/后自动执行（仅当 `content_list_v2.json` 含 `\uFFFD` 或命中 `f-drop` 阈值时启动，干净文献 0 开销）；② 打开历史缓存文献时，若检测到 `U+FFFD` 且尚无匹配 `sourceSignature` 的 sidecar 补丁，**后台异步执行**并在完成后无缝刷新受影响块（不阻塞首屏打开、不重置滚动条）。
     - **性能护栏**：单次后台修复并发度 1、单页超时保护、按 `pageIndex` 批处理（长篇 1,000+ 页书籍如 `document-c77dfdad` 优先修复当前可视页 ±5 页，其余后台分批跑完并增量落盘）。

#### 3.2.2 上下文感知 Symbol / Wingdings PUA 映射（C4）
- **位置**：`src/shared/typographyNormalize.cjs`
- **语料覆盖**：**19 篇 / 2,537 字符**，其中 `U+F020–U+F0FF`（`1,620`）+ `U+F8EB–U+F8FE`（`893`）= **`2,513` 字符（`99.1%`）**。
- **规则与防误伤分流（顺序不可颠倒）**：
  1. **Wingdings / Symbol 行首项目符号优先**：在行首/段首 `/(?:^|\n)([ \t]*)[\uF06C\uF075\uF076\uF0A7\uF0A8\uF0B7\uF0D8\uF0FC][ \t]+(?=\S)/g` → `$1• `（防止把 `document-1598dc3d` 的 `" 起飞重量"` 误译成 `"λ 起飞重量"`；同步解决 `document-8175664d` 69 处 `` 项目符号）。
  2. **Wingdings 流程箭头分流**：对 `U+F0E0` / `U+F0DE` / `U+F0DF` / `U+F0E8`：若出现在流程/文本连接上下文（如 `word <sup>\uF0E0</sup> word` 或 `word \uF0E0 word`，且前后非纯 Symbol 数学串），映射为 `→`（修复 `document-1c6ada71` `"shaft  thrust"`）。
  3. **标准 Microsoft Symbol 码点表（`U+F020–U+F0FF`）**：
     - 运算与标点：`F020→' '`、`F025→'%'`、`F026→'&'`、`F028→'('`、`F029→')'`、`F02A→'*'`、`F02B→'+'`、`F02D→'−'`、`F03C→'<'`、`F03D→'='`、`F03E→'>'`、`F05B→'['`、`F05D→']'`、`F0A2→'′'`、`F0A3→'≤'`、`F0A5→'∞'`、`F0B1→'±'`、`F0B3→'≥'`、`F0B4→'×'`、`F0B6→'∂'`、`F0B7→'•'`、`F0BB→'≈'`、`F0D1→'∇'`、`F0D7→'×'`、`F0D8→'¬'`（行首已先转 `•`）、`F0E5→'∑'`、`F0F2→'∫'`；
     - 希腊字母：`F044→Δ`、`F046→Φ`、`F047→Γ`、`F04C→Λ`、`F057→Ω`、`F061→α`、`F062→β`、`F063→χ`、`F064→δ`、`F065→ε`、`F066→φ`、`F067→γ`、`F068→η`、`F06B→κ`、`F06C→λ`（非行首）、`F06D→μ`、`F06E→ν`、`F070→π`、`F071→θ`、`F072→ρ`、`F073→σ`、`F074→τ`、`F075→υ`、`F077→ω`（修复 `K- SST` → `K-ω SST`）、`F078→ξ`、`F079→ψ`、`F07A→ζ` 等（按 Unicode Consortium `SYMBOL.TXT` 完整收录）；
     - 括号拼接件 `F0E6–F0FB` 与 Adobe 垂直括号拼接件 `U+F8EB–U+F8FE`（**`893` 处**）：按 Unicode 3.2 官方映射转至 `U+239B–U+23AE`（或折叠纯竖向拼接噪声行并标记低质量以便提示截图/重析）。
  4. **STIX/CM 花体 PUA（`U+E000–U+EFFF`，仅 `22` 处）**：不做无依据全局硬映射（不同字体私有分配冲突），纳入 **R3** `qualitySummary.puaResidualCount` 计入提示。
  5. **注意避免碰撞 PaperQuay 内部占位符**：`src/utils/markdown.ts:204` 使用 `\uE102`/`\uE103`，`C4` 仅处理 `U+F020–U+F0FF` 与 `U+F8EB–U+F8FE`，且在 `normalizeDisplayTypography` 阶段运行，零冲突。

#### 3.2.3 UCS-2 16 位截断数学字母恢复（C5）
- **位置**：`src/shared/typographyNormalize.cjs`
- **根因**：部分 PDF 工具将 Plane-1 码点 `U+1D400–U+1D7FF` 截断为 16 位无符号整数（`cp & 0xFFFF` → `U+D400–U+D7FF`），落入罕见韩文音节区末尾（如 `휂` `U+D702` 实为 `𝜂` `U+1D702`、`휎` 实为 `𝜎`、`휏` 实为 `𝜏`、`휙` 实为 `𝜙`）。
- **改动**：新增 `restoreTruncatedMathAlphanumerics(text)`：
  - 仅匹配 `cp ∈ [0xD400, 0xD7A3]` 且 `cp + 0x10000` 为 Unicode 已分配的 Mathematical Alphanumeric Symbol（排除 Unicode 保留空洞码点）；
  - **真韩文防误伤护栏**：若该字符左右 3 字符内存在任意常见韩文字符（`[\uAC00-\uD3FF]`），或整段文本中 `[\uAC00-\uD3FF]` 数量 `>= 2`，则**跳过不改**（全库实测唯一真韩文 `이융교` 在 `U+AC00–U+D3FF`，零误伤）；
  - 通过护栏时还原为 `String.fromCodePoint(cp + 0x10000)`（或在展示层同步遵循 **D1** 规则；在 `normalizeTextForSearch` 中进一步折叠为标准希腊/ASCII 字母，使搜索 `eta` / `η` / `sigma` / `σ` 均可命中）。

#### 3.2.4 非常规空白、非字符、变体选择符与游离组合重音归一（C6）
- **位置**：`src/shared/typographyNormalize.cjs:94-98`（代码围栏与行内代码外）
- **改动**：
  - 将 `NBSP`（`\u00A0`，**`6,355` 处**）与排版细空格（`[\u2000-\u200A\u202F\u205F]`，**`134` 处**）归一为普通 ASCII 空格 `' '`（保留中文全角空格 `\u3000` 仅在缩进场景或统一不破中文）；
  - 剥离 Unicode 非字符 `[\uFDD0-\uFDEF\uFFFE\uFFFF]`（**`4` 处**，如修复 `document-e2418399` 的 DOI 前缀乱码 `�10.4050/JAHS...`）；
  - 剥离孤立数学字体变体选择符 `\uFE00`（数学符号后若造成乱码时，保留 Emoji `\uFE0F`）；
  - 游离前置组合重音（`\s([\u0300-\u0308\u030A\u030C])([A-Za-z\u0370-\u03FF\u{1D400}-\u{1D7FF}])` 共 **24 处**，如 `" ̃f(xi)"`、`" ̂𝒓"`）：仅当组合重音紧跟空白且后接单字母时交换为 `base + combining`（`f̃`）以恢复正确字形叠合（不影响正常后置组合符与 `�` 槽位，后者由 **R1-L3** 处理）。

---

### 3.3 Batch 3（P1）：源头解析质量、质量摘要与残余 `�` 闭环

#### 3.3.1 解析前 `PDF.js` 多页文本层健康探针（R2）
- **新增模块**：`src/features/reader/pdfHealthProbe.ts`（复用阅读器既有 `pdfjs-dist` 加载链路）
- **采样策略**：对 PDF 抽样 **最多 5 页**（如 `pages <= 5` 全采；否则采 `[1, 2, Math.floor(n*0.35), Math.floor(n*0.65), n-1]`），单篇耗时 `< 150 ms`：
  - 返回 `PdfTextHealthReport`：
    - `sampleText`：供 `detectMineruLanguageFromText` 使用（提升语言判断代表性，避免仅看英文封面页误判中文学位论文）；
    - `avgCharsPerPage`：判定扫描件/纯图 PDF（如 `< 40`）；
    - `fffdCount` / `fffdRate`：`PDF.js` 自身提取到的 `\uFFFD`；
    - `puaCount` / `puaRate`：私用区码点密度；
    - `exoticCmapCount`：英文/中文为主文档中混入的孤立 Sinhala/Indic/Ethiopic 数学坏 CMap 码点；
    - `mathAlphaCount`：记录 `U+1D400–U+1D7FF` 数量（预示 MinerU `hybrid ocr=false` 解析后大概率需要运行 **R1** 恢复）；
    - `recommendedOcr: boolean` 与 `reasons: string[]`：当 `avgCharsPerPage < 40`、`fffdCount >= 3`（或 `fffdRate >= 0.0005`）、`exoticCmapCount >= 3`、`puaRate >= 0.003` 时置 `recommendedOcr = true`。
- **接入 `runDocumentParseWithFallback`**（按 **D3**）：
  - `ocrMode === 'force'`：始终传 `is_ocr: true`；
  - `ocrMode === 'auto'`：若探针返回 `recommendedOcr === true`，首次直接传 `is_ocr: true` 并向任务中心提示原因（如“检测到 PDF 字体编码损坏，已自动启用 OCR 模式”）；否则先 `is_ocr: false`，空块继续触发 OCR 兜底，非空则交给 **R1** 本地恢复。

#### 3.3.2 解析后质量诊断器与 `MineruCacheManifest` 持久化（R3）
- **位置**：`src/features/reader/readerShared.ts:744`、`readerLibraryPreview.ts:175-229`、`useReaderDocument.ts:1421-1445`、`useReaderLibraryActions.ts`、`useReaderLibraryBatchActions.ts`
- **新增 `MineruCacheManifest` 可选向后兼容字段**（`version` 保持 `1` 兼容旧版或平滑升级读取校验）：
  - `modelVersion?: 'vlm' | 'pipeline'`
  - `language?: string`
  - `usedOcr?: boolean`
  - `mineruBackend?: string`（从 `layout.json` 尾部读取 `_backend`，如 `'hybrid'`）
  - `mineruOcrEnable?: boolean`（从 `layout.json` 读取 `_ocr_enable`，**可实证验证云端 API 是否真正执行了 OCR**！）
  - `mineruVersion?: string`（从 `layout.json` 读取 `_version_name`，如 `'3.4.4'`）
  - `qualitySummary?: { fffdRaw: number; fffdRemaining: number; fffdBlocks: number; puaRaw: number; puaRemaining: number; ucs2TruncFixed: number; exoticCmapCount: number; fDropCount: number; katexDegradedCount: number; pdfjsRecoveredSlots: number; assessedAt: string }`

#### 3.3.3 补齐多入口参数一致性与 API `is_ocr` 核验（R4）
- **`useReaderLibraryActions.ts:419-431` & `useReaderLibraryBatchActions.ts:246-257`**：抽出共享 `probePdfForMineruParse(pdfPath)`，补齐 `detectSampleText` / `healthProbe`，彻底消除从文献库单篇或批量解析时 `language: 'auto'` 静默退回 `'ch'` 的问题。
- **`useReaderDocument.ts:1372-1393`**：补传 `onRetry` 回调更新阅读器状态栏与任务中心进度文案。
- **`electron/backend/mineruCommands.cjs:256-270`**：核查 MinerU 云端 API v4 `/api/v4/file-urls/batch` 在 `model_version: 'vlm'` 下传 `files[0].is_ocr: true` 时返回的 `layout.json._ocr_enable` 是否确实为 `true`（如官方云端仅认顶层 `is_ocr` 或需同时携带，则按实测补齐并锁定单测，避免“选了强制 OCR 却仍跑 `ocr=false`”的静默失效）。

#### 3.3.4 残余 `�` 诊断提示条、快速定位与视觉重析增强（R5, P4）
- **阅读器轻量提示条**（`src/features/blocks/BlockViewer.tsx`）：仅当 **R1 本地恢复后** 当前文档非装饰块仍存在 `fffdRemaining > 0` 或 `exoticCmapCount >= 3` 时，在文档顶部展示可折叠/可关闭的紧凑提示条：
  - 显示「已自动还原 X 处缺失符号，仍余 Y 处（涉及 Z 个块）」；
  - 提供三个明确操作：**「下一处 `�`」**（循环滚动定位并高亮块）、**「逐块 AI 视觉重析」**（仅在配置了视觉模型时启用，弹窗确认块数上限后逐块裁切重析写入 `parse-edits`，支持中途取消）、**「强制 OCR 重新识别」**（打开 `MineruReparseDialog` 并预选 `ocrMode: 'force'`）。
- **单块残余 `�` 微标**（`src/features/blocks/blockViewerContent.tsx`）：对含残余 `\uFFFD` 的正文/图注块，复用独立公式 `degraded` 同款紧凑警示胶囊（“含未还原符号 `�` · 查看 PDF 切片 / AI 重析”）。
- **`MineruReparseDialog.tsx`（P4）**：接收可选 `qualitySummary` 与 `lastParseMeta`（上次使用的 `modelVersion` / `usedOcr` / `mineruOcrEnable`），当检测到上次为 `ocr=false` 且存在残余乱码时给出明确提示并建议勾选 `强制 OCR`，防止重复跑出完全一致的损坏结果。
- **`electron/backend/prompts/blockReparsePrompt.cjs:51-54`**：在 `5. DEFECT CORRECTIONS` 新增条款：
  - 明确要求对照 PDF 切片恢复所有 `�`（`U+FFFD`）、私用区乱码/方框及错映射符号（如 Cambria Math 异常字符），按原数学字体输出标准 `$...$` LaTeX；
  - 明确要求修复因 PDF 连字损坏导致的缺 `f` 词（如 `coeficient → coefficient`、`eficiency → efficiency`）与行尾断词空格（如 `in tentionally → intentionally`）。

---

### 3.4 Batch 4（P1/P2）：规则精修、跨端一致与缓存卫生

#### 3.4.1 零歧义 `ff` 掉字闭合词表与受控行内复合词空格（C7）
- **位置**：`src/shared/typographyNormalize.cjs`、`src/shared/ragQueryUtils.cjs`
- **双 `f` 掉字闭合词表（按 D5，零误报原则）**：
  - 仅收录**单 `f` 形式在英语中绝对不是合法单词**且在学术语料高频出现的词干/变体（先在 209 篇全库抽样验证 100% 真阳性）：
    - `diferen(t|tly|ce|ces|tial|tials|tiate|tiated|tiating|tiation)` → `differen...`（`2,004+` 处）
    - `coeficient(s)?` → `coefficient(s)`（`1,324` 处）
    - `eficien(t|tly|cy|cies)` → `efficien...`（`1,065` 处）
    - `efect(s|ive|ively|iveness|ed|ing)?` → `effect...`（`1,335` 处）
    - `afect(s|ed|ing)?` → `affect...`（`189` 处）
    - `suficien(t|tly|cy)` → `sufficien...`（`214` 处）
    - `takeof(s)?` / `tradeof(s)?` / `ofset(s)?` / `cutof(s)?` / `liftof(s)?` / `runof(s)?` / `payof(s)?` / `dropof(s)?` / `fallof(s)?` / `rollof(s)?` / `of-design` / `ofline` / `ofshore`（`550+` 处）
    - `stifness` / `stifener(s)?` / `difus(e|ed|es|ing|ion|ivity|er|ers)` / `bufet(s|ed|ing)?` / `bafl(e|es|ed)` / `sufix(es)?` / `afix(ed|es)?` / `cofer`（剔除歧义项）
    - **显式排除**所有与真实词/缩写/专有名词冲突的短词（如 `of` vs `off`、`if` vs `iff`、`def`、`ref`、`aerofoil`、`profit`、`fight`、`inflight`）。
  - 保留原始首字母大小写（`Diferent → Different`、`COEFICIENT → COEFFICIENT`）；仅在代码、数学公式、URL、DOI、Email 外触发。
  - 在 `normalizeTextForSearch` 中对称执行，确保历史未重跑文献也能通过搜 `coefficient` / `efficiency` / `difference` / `takeoff` 准确召回。
- **受控行内空格连字符收敛**：
  - 仅对 `left` 命中 `COMPOUND_PREFIXES`（如 `non- dimensionalization`、`time- history`、`propulsion- airframe`、`all- electric`、`systems- integration`、`Space- time`）**且** `right` 不在英语并列/介词/功能词表（`and/or/to/of/in/vs/whether/prefix/suffix/cited/...`）与德语功能词表（`und/oder/bis/bzw/sowie/...`，保护 `69` 处 `Luft- und`）且 `left` 不在破折号替代词表（`example`/`aircraft`）时，收敛为 `${left}-${right}`。
  - 针对 `document-5f6356f6` 类 `"optimiza- cited"`（PDF 边栏 `cited on p. X` 交错），明确拒绝合并，避免造出 `optimiza-cited`。

#### 3.4.2 `readZipWithAdm` 内存优化与 `layout.json` 识别（P1）
- **位置**：`electron/backend/utils.cjs:1763-1836`、`electron/backend/mineruMerge.cjs`
- **改动**：
  1. 仅当 ZIP 条目扩展名为 `.json` 或 `.md` 时才调用 `data.toString('utf8')`（跳过 `.pdf` / `.jpg` / `.png` / `.webp`，消除对数十 MB PDF 的无意义 UTF-8 解码与 GC 压力）；
  2. 新增 `layoutJsonPath` 与尾部元数据提取（只读最后 512 字节解析 `_backend` / `_ocr_enable` / `_version_name`，不把数 MB `layout.json` 整串传回渲染进程）；当 `middle.json` 缺失且 `content_list_v2.json` 损坏时，允许以 `layout.json`（与 `middle.json` 同构的 `pdf_info` 结构）作为次级回退源；
  3. 按 **D6**：当调用方传入 `skipOriginPdf: true`（主文库已有可读原始 PDF）时，跳过将 `*_origin.pdf` 写入缓存目录（仍在 `zipEntries` 中留痕）。

#### 3.4.3 重解析冗余清理与设置页手动清理入口（P2）
- **位置**：`electron/backend/mineruCacheCommands.cjs:26, 209-243`
- **改动**：
  1. `prepareMineruCacheForReparse` 扩展清理规则：除 `PARSE_OUTPUT_FILE_NAMES` 外，同步删除 `layout.json`、`pdfjs_repair_patch.json` 及正则匹配 `/^[0-9a-f-]{36}_(?:content_list(?:_v2)?\.json|model\.json|origin\.pdf)$/i` 的上一代 MinerU UUID 产物（若重解析失败，可考虑同样纳入 `.bak-<stamp>` 或仅在 `finishMineruCacheReparse({ success: true })` 后清除旧代，保障失败可回退）。
  2. 新增只读预览 + 手动执行的 IPC 命令 `prune_mineru_cache_orphans`（每种 UUID 后缀单独分组，保留最新文件；跳过符号链接，不碰规范解析文件与子目录），在设置页缓存区提供「扫描并清理冗余缓存」按钮。本机只读预览扫描 **`209`** 个目录、发现 **`192`** 个冗余文件，估算可回收 **`374,718,042` bytes（`357.4 MiB`）**；测试环境中的删除仅使用 `os.tmpdir()`。

#### 3.4.4 跨端一致消费与 RAG 版本号收口（P3）
- **位置**：`src/features/reader/readerRag.ts`、`src/features/reader/translationSource.ts`、`src/services/summarySource.ts`、`electron/mcp/knowledgeMcpService.cjs`、`src/shared/ragIndexVersions.cjs`
- **改动**：
  1. 阅读器预览、翻译/摘要输入、RAG 索引和 MCP 大纲/图块读取，在 sidecar 签名匹配时应用 `pdfjs_repair_patch.json`；`parse-edits` 覆盖与删除继续优先于 sidecar，块指纹仍基于未修补内容。
  2. `MINERU_RAG_EXTRACTOR_VERSION` 保持 `mineru-chunks-v6`。提升到 v7 会改变 `readerRag.ts` 的 MinerU source signature；`localRag.ts` 对已有 ready 索引在阅读问答时自动启动暂存重建并调用远程 Embedding，且解析后自动索引入口也会重建。因此不做版本升级，避免用户未确认的远程重算。

---

## 4. 风险、边界与非目标

### 4.1 关键风险与护栏
- **原始缓存与 `blockId` 零破坏**：所有修复均发生在 sidecar 补丁或读取/清洗/渲染阶段，不就地改写 `content_list_v2.json`，保证 `page-N-block-M` 稳定与历史 `parse-edits` / 批注 / 书签零漂移。
- **宁缺毋滥，绝不伪造符号**：**R1** 仅在唯一锚点命中或单侧唯一锚点 + 严格码点类校验通过时替换 `\uFFFD`；任何歧义、多命中或 `PDF.js` 自身也含 `\uFFFD` 的槽位一律保留原样，交由 **R5** 提示用户查看 PDF 切片、AI 视觉重析或强制 OCR。
- **翻译缓存指纹扰动可控且可预期**：
  - Batch 1（`C1` 补空格、`C2` 恢复图注 `$`）会影响含行内公式粘连的英文段落（128 篇）及含公式图注（3,250 处）的源指纹，重译后译文质量同步受益；
  - Batch 2（`R1` 还原 `U+FFFD`、`C4` PUA、`C5` UCS-2）仅影响原本已含乱码的少数块（`1,138` 块 `U+FFFD` + `19` 篇 PUA + `2` 篇 UCS-2），属预期修正性重译；
  - Batch 4（`C7` `ff` 掉字）仅影响含掉字词的块（47 篇）。变更记录须逐项注明。
- **XSS 安全顺序不变**：`table` HTML 单元格经 **R1** 还原后，仍严格走 `safeHtml.ts`「受控数学区 `<` 转义 → DOM 白名单清洗 → 纯文本节点 KaTeX（`trust: false`）」顺序，禁止绕过清洗注入 HTML。
- **`checkJs` 与跨环境约束**：`src/shared/` 新增 `.cjs` 文件须零 `require`（兼容 `vite.sharedCjs.ts` 浏览器直转）、配套 `.cjs.d.ts` 并纳入 `tsconfig.checkjs.json` allowlist。
- **数据与仓库安全**：严禁提交测试 PDF、本地 `.mineru-cache` 片段或未脱敏路径/水印文本；单测统一使用构造的最小合成夹具。

### 4.2 非目标（本期不做）
- 不替换 MinerU 文档解析引擎，不新增本地重型 OCR 引擎（如 PaddleOCR/PyTorch）或外部拼写词典依赖（如 `hunspell`）。
- 不对 **PDF.js 自身无文本/坏 CMap** 的 `\uFFFD`（如 `document-dceee8ab`、`document-21822fd0`、`document-348df500`）用正则或语言模型纯文本瞎猜补字（仅通过 **R2** 强制 OCR 或 **R5** 带 PDF 切片的视觉重析解决）。
- 不做未获用户确认的全库自动后台 AI 视觉批量重析或全量云端 MinerU 重解析（避免不可控 API 费用）。
- 不对 `U+E000–U+EFFF` 私有花体码点（全库仅 22 处）做跨字体无依据硬编码映射。
- 不对 Cambria Math → Indic/Sinhala/Ethiopic 错映射（7 篇 / 150 处）编写脆弱的字体逆向表（不同 Word/PDF 导出版本映射不唯一，统一由 **R2** `is_ocr: true` 与 **R5** 视觉重析根治）。

---

## 5. 统一验证、量化验收指标与交付标准

每个 Batch 合入 `main` 前均须满足：

### 5.1 工程门禁
1. `npm run lint`：`0 error`，warning 不高于既有基线（`v0.5.6` 为 `187`，阈值 `206`）。
2. `npm run build`：`bundle-preload.cjs` + 6 套 `tsconfig`（含 `tsconfig.checkjs.json`、`tsconfig.tests.mjs.json`）+ `vite build` 零报错。
3. `npm test`：既有全量测试（`v0.5.6` 基线 `1,780` 项）+ 本批新增回归单测 100% 通过：
   - **Batch 1**：行内公式边界补空格矩阵（英文/数字/`(`/ `[` / 汉字 / 标点 / `'s` / `-axis` / 脚注 `$^{a}$` / 货币 `$5`）、图注/表注/脚注 `$...$` 保留与 `alt` 纯文本、KaTeX 尾随 `\ ` / `\text{if k_{x}=0}` / `\text{for 0\leq\psi_w}` / `\mathrm{L&P}` / `W_0_{\text{calculated}}` / `\cosine` / `(\2.50/\text{gal})` 及零自伤断言；
   - **Batch 2**：`pdfjsBlockRepair` 合成夹具（UTF-16 代理对码元索引、bbox 过滤、组合重音 `̄`、`ff` 容错、歧义多命中拒绝、`PDF.js` 自身 `\uFFFD` 拒绝、`in-tentionally` 断词回填、`parse-edits` 优先级高于 sidecar）、Symbol vs Wingdings 上下文分流（` 起飞重量` → `• 起飞重量`、`K- SST` → `K-ω SST`、`shaft  thrust` → `shaft → thrust`）、Adobe `U+F8EB–U+F8FE` 映射、UCS-2 `휂→𝜂` 与真韩文 `이융교` 防误伤、`NBSP`/非字符/游离重音归一；
   - **Batch 3**：`pdfHealthProbe` 扫描件/坏 CMap/正常 PDF 分流、`assessMineruParseQuality` 统计口径、`manifest` 读写向后兼容、文献库单篇/批量 `detectSampleText` 透传、阅读器 `onRetry`、`blockReparsePrompt` 版本与条款测试；
   - **Batch 4**：`ff` 掉字闭合词表正反例（`coeficient→coefficient`、`Diferent→Different`、保护 `of`/`if`/`aerofoil`/代码/公式/URL）、行内 `word- word` 正反例（`non- dimensionalization` 合并、保护 `Luft- und`/`X- and Y-`/`optimiza- cited`/`example- battery`）、`readZipWithAdm` 跳过二进制 UTF-8 与 `layout.json` 识别、`prepareMineruCacheForReparse` / `prune_mineru_cache_orphans` 幂等与失败回退、MCP 叠合 sidecar 补丁测试。

> 本机默认并行 `npm test` 两次触发了既有 `tests/noteVaultPerf.test.ts` `<16 ms` 事件循环停顿门槛；隔离测试 `2/2` 通过，完整串行 Node test run `1,857 passed / 10 skipped / 0 failed`。

### 5.2 209 篇真实缓存只读重放对照指标

| 指标 | 基线（`e560467` / `v0.5.7` 实测） | 目标（以实跑为准） | 对应批次 |
| :--- | :--- | :--- | :--- |
| 行内公式与正文边界缺空格（`128` 篇） | **`20,624`**（`19,869 + 741 + 11 + 3`） | **`0`**（保留 CJK 括号内 `38` 处按 D4 策略单列） | Batch 1 |
| 图注/表注/脚注丢 `equation_inline` `$...$` | **`3,250`**（`2,888 + 80 + 220 + 62`） | **`0`** | Batch 1 |
| KaTeX 严格失败（`126,838` 条，唯一条数） | **`91` 次 / `85` 唯一**（独立 `51` / 行内 `34`） | 唯一失败 **`≤ 35`**，清洗/预处理自伤 **`0`** | Batch 1 |
| 正文/图注 `U+FFFD` 槽位（31 篇有 origin PDF） | **`845` 槽位 / `1,235` 字符**（6 篇代表文 `300` 槽） | 6 篇代表文恢复 **`≥ 85%`**；截图文 `document-74178286` **`≥ 29/30`**；误替换 **`0`** | Batch 2 |
| PUA 残留（`U+F020–F0FF` + `U+F8EB–U+F8FE`） | **`2,513`**（全 PUA `2,537`） | **`0`**（`U+E000–U+EFFF` `22` + 其他 `2` 留报提示） | Batch 2 |
| UCS-2 16 位截断假韩文（`U+D400–U+D7FF`） | **`130`**（真韩文 `3`） | **`0`**（真韩文 `3/3` 完整保留） | Batch 2 |
| `NBSP` / 特殊空格 / 非字符 | **`6,355` / `134` / `4`** | **`0` / `0` / `0`**（代码区外） | Batch 2 |
| `manifest` 含解析参数与 `qualitySummary` | **`0 / 206`** | 新解析/重解析 **`100%`** 写入 | Batch 3 |
| 零歧义闭合词表 `ff` 掉字残留 | **`8,116`**（本次纳入闭合词表；`48` 篇） | 词表命中项 **`0`**；歧义/引用/外语词形不纳入 | Batch 4 |
| 行内 `word- word` 间隔候选 | **`750`**（高于原估 `~136`） | **`14`** 个白名单复合词收敛；**`736`** 个保留，包括全部抽检 `Luft- und`、`optimiza- cited`、`example- battery` 与 `low- versus` | Batch 4 |
| 重解析冗余 UUID 文件（`46` 目录） | **`192` 个文件；`374,718,042` bytes** | 新重解析零新增；手动清理预览可回收约 **`357.4 MiB`** | Batch 4 |

### 5.3 桌面端手工目视抽检清单
1. **截图原文献（`document-74178286` 第 5 页 & 第 13 页）**：核对 `chord $c$`、`($\beta$)`、`radius $R$`、`intentionally`、`$t/c$ ranging`、`$n_b$ or`、`$\Delta\beta$ (for`、`affected`/`efficiency`/`difference`/`sufficiently`/`takeoff` 全部正常渲染，且浅色/深色主题下 KaTeX 基线与字色一致。
2. **PUA 与 UCS-2 文献**：抽检 `document-a0fc3fb6`（`K-ω SST`）、`document-1598dc3d`（行首 `• 起飞重量` 不变 `λ`、真韩文作者名保留）、`document-1c6ada71`（`shaft → thrust`）、`document-246909ba`（`η`/`σ`/`τ`/`φ`）。
3. **残余真坏 CMap 文献**：抽检 `document-dceee8ab` 或 `document-314441cb`，验证顶部诊断提示条、「下一处 `�`」跳转、单块切片预览与 `MineruReparseDialog` 推荐 `强制 OCR` 提示。
4. **中文混排与图注公式文献**：验证中文段落 `$...$` 两侧未硬插违和空格，图注/表注内 `$C_L$`、`$\alpha$`、`$R$` 正常斜体渲染且全文翻译保留公式。
5. **变更记录**：每个 Batch 合入后在 `docs/changes/` 新增简明变更记录并回写本文档头部状态。
