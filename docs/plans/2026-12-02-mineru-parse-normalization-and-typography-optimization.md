# MinerU 识别链路、后处理正则化与排版美观度综合优化计划

- 日期：2026-12-02（2026-12-03 基于 0.5.0 复核更新）
- 状态：**已全部完成并合并至 `main`（Batch 1–3，D1–D5 均采用推荐方案）**
  - Batch 1（P0）：`fix/p0-mineru-api-regex-outline` → 已合并（`5c883af`），见 [Batch 1 变更记录](../changes/2026-12-03-batch1-p0-mineru-api-regex-outline.md)
  - Batch 2（P1）：`feat/mineru-math-table-fidelity` → 已合并（`14420db`），见 [Batch 2 变更记录](../changes/2026-12-03-batch2-mineru-math-table-fidelity.md)
  - Batch 3（P2）：`feat/reader-typography-and-mineru-controls` → 已合并（`0fec5ac`），见 [Batch 3 变更记录](../changes/2026-12-03-batch3-reader-typography-and-mineru-controls.md)
- 代码基线：`main` `3161656`（0.5.0；原规划基线为 `b8e6172` / 0.4.46）
- 关联：
  - [2026-12-02 知识库检索、知识图谱、侧边会话与内置 Prompt 综合优化计划](2026-12-02-rag-graph-sidechat-prompts-optimization.md)（已于 0.5.0 完成 Batch 1–4 合并，与本计划存在 `htmlTableToMarkdown`、KaTeX 沙盒渲染、块悬停「问 AI」按钮及 `pdfBlockCrop` 复用四处衔接点）
  - [2026-11-27 统一有效块文本（C 方案）](2026-11-27-unified-effective-block-text.md)
  - [2026-09-23 阅读器字节预算与 MinerU 分段](../changes/2026-09-23-reader-byte-budget-and-mineru-segmentation.md)
  - [2026-09-16 MinerU 合并图片修复与评估](../changes/2026-09-16-mineru-merge-image-fix-and-paddleocr-vl.md)
  - [2026-09-09 MinerU 跨页表格空壳修复](../changes/2026-09-09-mineru-crosspage-table-stub-fix.md)
  - [2026-09-08 首字下沉、术语表与 AI 区块重析](../changes/2026-09-08-dropcap-nomenclature-and-ai-block-reparse.md)
  - [2026-09-08 MinerU 连字与数学排版](../changes/2026-09-08-mineru-ligatures-math-layout.md)

---

## 0. 结论（先看这一页）

当前 PaperQuay 已构建起从「MinerU 云端/本地解析 → 自动拆合与缓存自愈 → Worker 分段与块结构化 → 正则化清洗 → 阅读器 / AI 视觉重析 / 翻译 / RAG 消费」的完整链路。但逐文件核查后，发现线上存在**四类显著影响识别可用性、内容准确率与阅读观感的系统性问题**：

1. **MinerU 识别调用与分卷合并层存在协议错误与可靠性缺口**：`electron/backend/mineruCommands.cjs` 把 `enable_formula` / `enable_table` / `language` 放在 POST URL query string、把 `is_ocr` 放在 body 顶层而非 `files[]` 项内，偏离 MinerU API v4 `/api/v4/file-urls/batch` 规范，导致 OCR 降级重试与参数控制可能失效；轮询请求无单次超时和瞬态重试；分卷失败残留 `extracted_part_*` 临时目录；合并 `middle.json` 未改写图片路径；本地自建服务也被硬按 200 页拆分，且缺少 200 MB 文件大小校验；前端写死了 `language: 'ch'` / `modelVersion: 'vlm'` / `isOcr: false`。
2. **后处理正则化（`src/utils/markdown.ts` 与 `src/services/mineru.ts`）存在多处破坏正常内容与公式的真实 Bug**：Drop Cap 正则允许匹配 `\$` 前缀，直接吞掉 `$A^{T}$` / `$W^{Q}$` / `$X^{train}$` 等合法公式上标；`normalizeRawLatexExpression` 把合法控制空格 `\ ` 替换成换行 ` \\ `；`normalizeTranslatedInlineLatex` 删掉 `\ Delta` 的反斜杠，且 `.replace(/\${3,}/g, '$$')` 误踩 JS 替换串转义陷阱变成单个 `$`；温度正则存在编码损坏的 `[?,?.?;:]`；公式保护正则无法处理含 `)` / `]` 的 `\(...\)` / `\[...\]` 且不保护行内代码；相邻行内公式被插入 `\n\n` 劈成两段；代码中还残留多处针对单篇航空/路径优化论文的硬编码规则与死代码。
3. **块结构保真与渲染能力存在明显断层**：`mineruSegments.ts` 与 `readerRag.ts` 提取标题和层级时只读 v1 的 `text` / `text_level`，忽略 `content_list_v2.json` 的 `title_content[]` / `level`，导致默认 vlm 产物目录丢失、RAG 章节路径退化；HTML 表格直接 `dangerouslySetInnerHTML` 绕过 KaTeX，单元格公式全部裸露源码；独立公式 `throwOnError: true` 且全仓库 6 处 KaTeX 渲染点均未配置常用学术 `macros`（`\bm`、`\label`、`\nonumber`、`\mbox`、`\degree`、`\mathbbm` 等），导致大量合法公式崩溃红框；`htmlTableToMarkdown` 在 0.5.0 之后分化为两套实现（`src/services/mineru.ts` 新增版支持 `colspan`/`rowspan` 网格展开但仍剥离 `<sup>`/`<sub>`，`src/utils/markdown.ts` 旧版仍被编辑器/重析调用且忽略 `colspan`/`rowspan`）；所有标题硬编码 `##`，`code` / `algorithm` / 有序列表均被降级或压平；跨 25 页分段边界会破坏跨页表格空壳隐藏。
4. **阅读器排版美观度与交互存在直观瑕疵**：正文全篇使用 `--pq-text-muted`（发灰）而行内公式用 `--pq-text`（发黑），色彩对比割裂；行高 `31px / 15px ≈ 2.07` 过松、缺少最大阅读行宽与 H1–H4 阶梯；表格上方默认无条件堆叠整张原始截图占双倍篇幅，且 CSS 存在多行表头 `sticky` 错位与 `rowspan` 斑马纹断层；图注前硬编码中文 `**图片说明**`；悬停块顶部操作条（含 0.5.0 新增的「问 AI 此图/表/式」按钮）插入文档流造成全页上下抖动（Layout Shift）；隐藏/删除单个块或切换页眉显示会把滚动条直接重置回第 1 页顶部。

> **0.5.0 基线复核说明（2026-12-03）**：在 0.4.46 → 0.5.0 期间，另一份综合计划已合并入 `main`，给本计划带来四处前置变化——① `src/services/mineru.ts` 已新增带 `colspan`/`rowspan` 展开的 `htmlTableToMarkdown`（但仍剥离 `<sup>`/`<sub>`）并已为 Markdown 块补写 `text_level`、`extractTextFromMineruBlock` 已支持 `title_content`；② `src/utils/markdown.ts` 已改为复用 `src/shared/blockReparseSanitizer.cjs`；③ `src/features/blocks/blockViewerContent.tsx` 悬停栏新增了 `onAskBlockInQa` 按钮，`assistantSidebarChat.tsx` 新增了 `renderSandboxKatex`；④ `getPdfBlockCropDataUrl` 已同步服务于「向 AI 提问此图/表/公式」与笔记提炼。下文全部行号、现状与方案均已按 `3161656`（0.5.0）校准。

**实施策略**：拆分为 **3 个高内聚批次**，按「先止血修复错误 → 再补齐结构/公式/表格准确率 → 最后精修排版交互与高阶配置」推进；每批独立开 `fix/*` 或 `feat/*` 分支，合入前跑通 `npm run build && npm test` 并补齐回归单测与实机抽检。

| 批次 | 主题 | 建议分支 | 预估工作量 | 核心交付 |
| :--- | :--- | :--- | :--- | :--- |
| **Batch 1（P0）** | 止血修复：API v4 契约、正则误杀清零、v2 目录/层级与分段边界 | `fix/p0-mineru-api-regex-outline` | 2–3 人日 | 修正 API 参数与轮询健壮性、清除 8 处公式/文本破坏性正则、修复 v2 目录与 RAG 章节层级、修复相邻行内公式断段与跨 25 页空壳表格 |
| **Batch 2（P1）** | 准确率与结构保真：表格公式渲染、KaTeX 学术宏、表格转换收口与块类型还原 | `feat/mineru-math-table-fidelity` | 3–4 人日 | HTML 表格单元格 KaTeX 渲染、全仓库 6 处统一 KaTeX 宏与容错预处理、收口统一 `htmlTableToMarkdown`（保留 `<sup>`/`<sub>` 与公式）、表格翻译口径统一、H1–H4/`code`/`algorithm`/有序列表保真 |
| **Batch 3（P2）** | 排版美观度、零抖动交互与解析可控性升级 | `feat/reader-typography-and-mineru-controls` | 3–4 人日 | 正文主色/行高/行宽与三线表精排、悬浮块操作栏（保留「问 AI」按钮）、消除删块回顶与精准高度估算、开放 MinerU 解析参数与 `pdfBlockCrop` 局部高倍裁切、跨页逻辑续段 |

### 0.1 已确认决定（D1–D5，2026-12-02 均按推荐方案定案）

| # | 决定项 | 最终采用方案（推荐） | 备选方案（未采用） |
| :--- | :--- | :--- | :--- |
| **D1** | HTML 表格与原表截图的默认展示策略 | **有可用 HTML 表格时默认只展示渲染表格**，在表格右上角提供一键切换「原表截图 / 上下对照」按钮；解析失败或无 HTML 时自动回退截图 | 保持现状（默认同时堆叠原表截图 + HTML 表格） |
| **D2** | MinerU 解析参数配置粒度 | **全局设置提供默认值 + 单篇“重新识别”弹窗可覆盖**：开放 `modelVersion`（`vlm` / `pipeline`）、`language`（`auto` / `ch` / `en` 等）、`isOcr`（自动兜底 / 强制 OCR） | 仅在全局设置中开放，单篇不提供覆盖项 |
| **D3** | 跨页/跨栏非空自然段断段处理 | **逻辑续段标记（不破坏原始 blockId 与 bbox）**：给跨页续段加元数据标记，阅读视图可平滑衔接、翻译与 RAG 分块时合并上下文，单块点击仍精确回跳各自 PDF 页 | 不合并任何非空段落，保持严格单块独立翻译与分块 |
| **D4** | KaTeX 独立公式容错策略 | **注册学术常用宏 + 轻量语法预修复 + 失败先降级 `throwOnError: false` 附提示条**，仅在彻底无法解析或包含未定义命令红字时突出「查看原 PDF 切片 / AI 重析」 | 保持 `throwOnError: true`，只要有少量不兼容宏即整块崩溃为源码报错框 |
| **D5** | 阅读器字体与行宽默认排版 | **默认无衬线 + 可切换学术衬线字体**，阅读列居中限制 `max-w-[76ch]`（宽屏下不铺满拉成超长行），行高默认 `1.75`（可随紧凑/舒适模式微调） | 保持铺满右侧分栏宽度，不限最大行宽 |

---

## 1. Batch 1（P0）：止血修复包

**目标**：在不改变外部 UI 布局的前提下，清零所有已确认会直接导致「参数失效、合法公式被毁、目录丢失、正文断段、临时文件泄漏、分卷损坏」的 P0 缺陷。

### 1.1 修复 MinerU 云端 API v4 请求契约与网络/分卷健壮性
- **现状与根因**：
  - `electron/backend/mineruCommands.cjs:111-136` 将 `enable_formula`、`enable_table`、`language` 放进 URL query string，`is_ocr` 放进 body 顶层；MinerU API v4 `POST /api/v4/file-urls/batch` 要求这些配置落在 JSON 请求体（含 `files[0].is_ocr`）。
  - `mineruCommands.cjs:125,170,179,217` 所有 `fetch` 均无单次超时；轮询循环中遇到一次网络抖动、502/503/504 或网关瞬断即直接 `throw`，终止已提交的云端解析任务。
  - `mineruCommands.cjs:342-360` 在分卷解析异常时仅删除了临时切片 PDF，`splitWorkDir` 下的 `extracted_part_*` 目录残留。
  - `electron/backend/mineruMerge.cjs:129-157` 合并 `middle.json` 时未重写图片引用路径；合并 `full.md` 时直接用 `md.split(oldRel).join(newRel)`，存在文件名子串碰撞与无 `images/` 前缀漏替风险；合并产物无视源格式一律命名为 `content_list_v2.json`。
- **改动方案**：
  1. 修正 `POST ${apiBaseUrl}/file-urls/batch` 请求体：去掉 URL query 拼接，按 MinerU v4 规范将 `model_version`、`enable_formula`、`enable_table`、`language` 与 `files: [{ name, data_id, is_ocr }]` 全部放入 JSON body（兼容同时在顶层与单文件项传 `is_ocr` 或以官方最新 schema 为准，并补充单测断言真实请求体）。
  2. 为 `fetch` 增加单次 `AbortSignal.timeout`（如申请/轮询 30s、上传/下载 180s）；在轮询 `GET /extract-results/batch/${batchId}` 时对网络错误、`429`、`5xx` 做有限次指数退避重试（如连续失败超过 5 次才中止），同时在 `401`/`403` 鉴权错误时快速失败。
  3. 将 `fsp.rm(splitWorkDir, { recursive: true, force: true })` 移入 `try ... finally` 确保分卷成功或失败后均无残留目录。
  4. `mineruMerge.cjs` 中对 `middle.json` 的每个 page 对象同样执行受控的 `remapStringValuesDeep(..., remapImagePath)`；`full.md` 图片路径改用正则匹配 Markdown 图片语法 `!\[[^\]]*\]\(([^)]+)\)` 及 HTML `<img src="...">` 精确替换，避免子串碰撞。

### 1.2 清零 `markdown.ts` 中破坏性正则与编码损坏 Bug
- **现状与根因**：
  - `src/utils/markdown.ts:541-547`：`sanitizeDropCapArtifacts` 正则包含 `\$` 前缀，将 `$A^{T}$`、`$W^{Q}$`、`$R^{MAX}$`、`$X^{train}$` 等误判为 Drop Cap 并改写成 `$At$`、`$Wq$`。
  - `src/utils/markdown.ts:270`：`normalizeRawLatexExpression` 的 `.replace(/\\\s+(?=[A-Za-z])/g, ' \\\\ ')` 将合法 LaTeX 控制空格 `\ ` 替换为换行符 ` \\ `。
  - `src/utils/markdown.ts:106`：`normalizeTranslatedInlineLatex` 的 `.replace(/\\\s+(?=[A-Z])/g, '')` 误删 `\ Delta`、`\ Omega`、`\ Sigma` 的反斜杠。
  - `src/utils/markdown.ts:117`：`.replace(/\${3,}/g, '$$')` 在 JS 中实际替换为单个 `$`。
  - `src/utils/markdown.ts:135,142`：温度正则字符类 `[?,?.?;:]` 编码损坏，且未匹配中文标点 `，。；：`。
  - `src/utils/markdown.ts:5-6`：`PROTECTED_MATH_PATTERN` 用 `\\\([^)]*\\\)` 和 `\\\[[^\]]*\\\]`，遇到内含普通括号/方括号的公式即截断；且未保护反引号行内代码 `` `...` ``。
  - `src/utils/markdown.ts:953`：`normalizeMarkdownMath` 的多行数学围栏终止条件混用 `$$` 与 ```` ``` ````，在代码块和公式块交界处可能串台。
- **改动方案**：
  1. 从 `sanitizeDropCapArtifacts` 中**彻底移除 `\$` 前缀匹配**，并仅在段落开头或换行开头、且上标内容长度 ≥ 2 且呈现首字下沉词干特征（如全大写词干后跟正文词，如 `U^{RBAN air...}`）时才触发，绝不碰独立单符号数学表达式（如 `A^{T}`、`W^{Q}`）。
  2. 移除 `normalizeRawLatexExpression` L270 的全局 `\ ` → ` \\ ` 替换；仅在明确识别出 OCR 断开的已知 LaTeX 控制字（如 `\ alpha`、`\ Delta`、`\ sum`，基于已有的 `LATEX_CONTROL_WORD_SET` 精确校验）时才合并反斜杠与空格，保留合法的 `\ ` 控制空格。
  3. 同步修正 `normalizeTranslatedInlineLatex` L106：不再无条件删除 `\` + 空格 + 大写字母，而是走已知控制字校验（如 `\ Omega` → `\Omega`）；修复 L117 为 `.replace(/\${3,}/g, '$$$$')`（或回调函数 `() => '$$'` 避免转义陷阱）。
  4. 修正 L135/L142 温度正则字符类为 `[，。；：,.;:]`。
  5. 升级 `PROTECTED_MATH_PATTERN` 为非贪婪匹配（如 `\\\([\s\S]*?\\\)`、`\\\[[\s\S]*?\\\]`）并将行内代码 `` `[^`\n]+` `` 加入保护区，防止代码中的下划线变量（如 `` `block_id` ``）被自动包裹成 `$...$`。
  6. 在 `normalizeMarkdownMath` 中记录当前 `mathFenceCloser`（`'$$'` 或 `'```'`），要求成对闭合不串台。

### 1.3 统一 `content_list_v2.json` 标题与层级提取（修复目录与 RAG 章节路径）
- **现状与根因**：
  - `src/features/reader/mineruSegments.ts:42-65` 中 `extractMineruBlockText` 仅查 `raw.text` / `raw.title`，`extractMineruHeadingLevel` 仅查 `content.text_level`。
  - `src/features/reader/readerRag.ts:496-510` 中 `headingLevel` 同样仅查 `content.text_level`（0.5.0 已在 `src/services/mineru.ts:1071-1081,1347-1351` 为 Markdown 块补写 `text_level` 并为 `extractTextFromMineruBlock` 补齐 `title_content`，但原始 `content_list_v2.json` 的 `content.level` 与 `mineruSegments` 仍未适配）。
  - 而 MinerU v2 / vlm 产物把标题文本存在 `content.title_content[]`、把层级存在 `content.level`（后端 `electron/mcp/knowledgeMcpService.cjs:515-535` 已适配，但前端未同步）。
- **改动方案**：
  1. 在 `src/services/mineru.ts` 抽出单一事实源辅助函数 `extractMineruHeadingLevel(block)` 与 `extractMineruHeadingText(block)`：
     - 层级按顺序检查 `content.text_level`、`content.level`、`block.text_level`、`block.level`；
     - 标题文本优先走 `extractTypedContentText(block, ['title_content', 'text', 'title'])`（自动兼容 `title_content` 数组及内嵌行内公式），再做轻量空白归一。
  2. `mineruSegments.ts` 与 `readerRag.ts` 统一复用这两个辅助函数，彻底消除前后端/Worker/RAG 三处口径漂移。
  3. **RAG 版本号协同**：当前 `src/shared/ragIndexVersions.cjs` 为 `mineru-chunks-v4`；为避免 Batch 1 与 Batch 3（D3 跨页续段）连续两次触发全库暂存重建，Batch 1 修复 `headingLevel` 后可暂不单独递增版本号（新解析/重建文献自动生效），待整套 MinerU 优化收尾时再统一评估是否升级至 `mineru-chunks-v5`。

### 1.4 修复相邻行内公式被插 `\n\n` 与跨 25 页分段边界空壳表格 Bug
- **现状与根因**：
  - `src/services/mineru.ts:399-405`：数组内相邻两个公式节点（如两个 `equation_inline`）拼接时插入 `'\n\n'`，把一句完整的话硬生生拆成两个段落。
  - `src/features/reader/mineruSegments.ts:131-143`：每 25 页独立调用 `flattenMineruPages(pageSlice)`，`lastContentfulTable` 和 `lastTextParagraph` 在第 25→26 页边界被重置，导致跨 25 页边界的跨页表格空壳块无法隐藏。
- **改动方案**：
  1. `renderInlineMarkdownContent` 拼接数组节点时：若前项结尾是 `$$` 或当前项开头是 `$$`（块级公式），插入 `'\n\n'`；若双方均为单 `$` 行内公式边界（避免合成 `$$`），仅插入单个空格 `' '`。
  2. 扩展 `flattenMineruPages(pages, initialState?)` 使其支持传入并传出跨分段延续状态 `{ lastTextParagraph, lastContentfulTable }`（带全局 `blockId`），在 `splitMineruPagesIntoParts` 循环各 segment 时顺延状态，消除 25 页分段边界断链。

### 1.5 Batch 1 验收清单
- 新增/扩展单元测试：
  - `tests/mineruCommands.test.ts`（或扩展 `tests/mineruMultiKey.test.ts`）：断言 `POST /file-urls/batch` 不带参数 query string，JSON body 正确携带 `files[0].is_ocr`、`enable_formula`、`enable_table`、`language`、`model_version`；验证轮询瞬态 502 自动重试后成功；验证分卷异常清理 `splitWorkDir`。
  - `tests/mineruSplitMerge.test.ts`：覆盖 `middle.json` 图片路径重写与 `full.md` 同前缀图片名不误替。
  - `tests/markdownProsePreservation.test.ts` / `tests/markdownGluedLatex.test.ts`：覆盖 `$A^{T}$`、`$W^{Q}$`、`$X^{train}$`、`10\ kg`、`\ Omega`、`$$$x$$$`、中文温度 `20\n∘\nC，`、`\(f(x)=1\)`、`` `foo_bar = 1` `` 全部无损通过。
  - `tests/mineruSegments.test.ts`：覆盖 `content_list_v2.json`（`content.title_content[]` + `content.level`）提取完整目录，以及第 25→26 页跨页空壳表格正确挂钩到第 25 页表格。
  - `tests/mineruVisualBlocks.test.ts`：覆盖相邻两个 `equation_inline` 节点拼接后仍为同一段落（用单空格分隔，不含 `\n\n`）。
- 运行 `npm run build && npm test` 全绿。

---

## 2. Batch 2（P1）：识别准确率与结构保真升级

**目标**：解决学术论文中错误率最高、用户体感最痛的三大内容区——**表格（含公式、合并单元格、翻译）**、**复杂数学公式（KaTeX 宏与容错）**、**文档结构保真（H1–H4 标题、代码块、算法伪代码、有序列表）**。

### 2.1 HTML 表格单元格支持 KaTeX 公式渲染 + 表格截图策略优化
- **现状与根因**：
  - `src/features/blocks/blockViewerContent.tsx:498-505` 对 MinerU 表格 `html` 只做 `sanitizeMineruTableHtml` 后直接 `dangerouslySetInnerHTML`，单元格内的 `$...$` / `\(...\)` / `\[...\]` 完全没有渲染。
  - `src/utils/safeHtml.ts:43` 将 `<math>` 直接连子树丢弃。
  - `TableContentComponent`（`blockViewerContent.tsx:441-523`）即使已有高质量 `sanitizedTableHtml`，仍无条件在上方展示整张 `AssetFigure` 表格截图，占双倍空间；且未独立展示 `table_footnote`。
- **改动方案**：
  1. 在 `safeHtml.ts` 中新增/配套「表格 HTML 数学渲染后处理」函数（如 `renderMathInSanitizedTableHtml(sanitizedHtml)`）：在完成 DOM 白名单清洗之后，遍历 DOM 文本节点，识别 `$...$` / `$$...$$` / `\(...\)` / `\[...\]`，对表达式执行统一 LaTeX 清洗与 `katex.renderToString(..., { throwOnError: false, macros: ACADEMIC_KATEX_MACROS })`，将生成的可信 KaTeX span 替换回对应文本节点（严格保持先清洗后注入 KaTeX，不引入 XSS 风险）。
  2. 对 `<math>` 标签，如不含危险属性，优先提取其 `<annotation encoding="application/x-tex">` 转为 KaTeX 渲染，无 annotation 时降级保留纯文本，不再静默清空公式文字。
  3. 按 **D1** 优化 `TableContentComponent`：当存在有效 `sanitizedTableHtml` 时，默认呈现渲染表格与独立样式的 `table_footnote`，在表格卡片头部提供「原表截图」切换/对比按钮；若无 `sanitizedTableHtml` 则自动展示原表截图。

### 2.2 统一学术 KaTeX 宏配置与公式容错预处理
- **现状与根因**：
  - 全仓库 6 处 KaTeX 渲染点均未配置 `macros`；`EquationContentComponent`（`blockViewerContent.tsx:143-148`）开启 `throwOnError: true`，导致含 `\bm`、`\label{...}`、`\nonumber`、`\mbox`、`\degree`、`\mathbbm`、`\begin{eqnarray}` 的合法论文公式直接崩溃为红框报错。
  - `BlockReparseModal.tsx:268,309` 漏传了 `remarkSuperscriptPlugin`，且编辑预览与正文的 KaTeX 选项不统一；0.5.0 新增的 `assistantSidebarChat.tsx:420-432`（`renderSandboxKatex`，用于 HTML 回答沙盒）同样未接入学术宏。
- **改动方案**：
  1. 新建共享配置模块（如 `src/utils/katexConfig.ts`），集中维护 `ACADEMIC_KATEX_MACROS`（覆盖 `\bm`、`\label`、`\nonumber`、`\notag`、`\mbox`、`\degree`、`\celsius`、`\mathbbm`、`\RR`/`\NN`/`\ZZ`/`\EE` 等常用论文宏）与 `preprocessLatexForKatex(latex)`：
     - 将 `\begin{eqnarray*}...\end{eqnarray*}` / `\begin{eqnarray}` 规范转换为 `\begin{aligned}`；
     - 处理 `{\rm ...}` / `{\bf ...}` 等老式 TeX 语法边界与不配平的 `\left` / `\right`（必要时自动补 `\right.`）；
     - 统一提取尾部的 `\tag{...}` 供 KaTeX 正常排版。
  2. `EquationContentComponent`、`MarkdownContentComponent`、`BlockReparseModal`、`assistantSidebarPrimitives`、`assistantSidebarChat.tsx`（`renderSandboxKatex`）与 `NoteMathText` 全部 6 处渲染点复用同一套 `ACADEMIC_KATEX_MACROS` 与预处理/remark/rehype 插件栈（补齐 `BlockReparseModal` 的 `remarkSuperscriptPlugin`）。
  3. 按 **D4**：`EquationContentComponent` 首次使用 `throwOnError: true` 检测是否存在不可恢复语法错误；若报错，记录错误摘要并回退尝试 `throwOnError: false` 渲染，若仍渲染失败或产物含 `.katex-error` 节点，则在公式下方给出紧凑的「部分符号未能完整渲染 · 查看原 PDF 切片 / AI 重析」操作条，而非直接把整条公式替换成红框源码（彻底无法渲染时才展示源码 + 切片）。

### 2.3 收口统一 `htmlTableToMarkdown` 与表格翻译输入
- **现状与根因**：
  - 0.5.0 之后仓库存在**两份割裂的 `htmlTableToMarkdown` 实现**：`src/services/mineru.ts:178-252`（0.5.0 Batch 2 为 RAG 新增）已实现 `colspan`/`rowspan` 占用网格与 HTML 实体解码，但内部调用 `stripHtml` 仍剥离了 `<sup>`/`<sub>`；而 `src/utils/markdown.ts:1034-1072` 旧版仍被 `BlockViewer.tsx:309`（编辑/AI 重析/复制）调用，既忽略 `colspan`/`rowspan` 也剥离 `<sup>`/`<sub>`，导致多级表头进入编辑/AI 重析时列错位、`10<sup>-3</sup>` 变成 `10 -3`。
  - `src/services/mineru.ts:673-676` 与 `1329-1335` / `1360-1365`：对 `table` 块，当存在 `table_caption` 时 `toMarkdownFragment` 因 `renderInlineMarkdownContent` 提前命中 `table_caption` 而只返回图注不翻表体；无 `table_caption` 时虽已回退到 `htmlTableToMarkdown(tableHtml)`，但仍会被硬拼 `**表格说明** ` 前缀且与 `table_footnote` 脱节。
- **改动方案**：
  1. **合并为单一事实源**：将 `htmlTableToMarkdown` 统一收口至 `src/utils/markdown.ts`（`src/services/mineru.ts` 直接复用并 re-export 保持既有导入兼容），在保留 0.5.0 已有二维 `occupied[r][c]` 网格展开（`rowspan` / `colspan`）与完整 HTML 实体解码的基础上，增强单元格处理：保留 `<sup>`/`<sub>`（规范为 `$^{...}$` / `$_{...}$` 或安全保留标签）、`<br>` 转空格或 `; `、完整保留已有 `$...$` 公式，同时保持 `tests/ragRetrievalQuality.test.mjs` 与 `tests/htmlTableToMarkdown.test.ts` 全绿。
  2. 清理 `markdown.ts` 中过拟合单篇论文的死代码与规则：删除未使用的 `reconstructNomenclature`（`L572`，或确有需求时迁出测试文件）及 `normalizeTranslatedInlineLatex`（`L110-116`）中针对 `I \cup C S \cup C E`、`[xst]_{ijkr}` 的硬编码规则；收窄 `compactOcrMathSpaces` / `compactLatexSpaces`，保护 `\text{}` / `\mathrm{}` 与正常变量乘积空格（注：`sanitizeClientReparsedText` 已在 0.5.0 复用了 `src/shared/blockReparseSanitizer.cjs`，保持不变）。
  3. 明确表格块在翻译与摘要中的文本来源：对于 `table` 块，`extractTranslatableMarkdownFromMineruBlock` 按 `[table_caption, htmlTableToMarkdown(tableHtml), table_footnote]` 结构化输出（不拼硬编码前缀；当表格规模超过单块翻译阈值时提示或仅翻表头/图注，避免超长表拖垮翻译批次，并与 0.5.0 独立的 `electron/backend/prompts/translationPrompt.cjs` 保持表格结构保留约定），在 `TableContentComponent` 的译文/双语模式正确呈现 Markdown 表格译文。

### 2.4 恢复完整文档语义结构（H1–H4、`code`、`algorithm`、有序列表、图注）
- **现状与根因**：
  - `src/services/mineru.ts:645-646` 所有标题硬编码为 `##`；`blockViewerContent.tsx:274-295` 只定义了 `h1`/`h2`。
  - `code` 块未在 `normalizeRawBlockType`（`mineru.ts:333`）和 `toMarkdownFragment` 中处理，换行缩进丢失；`algorithm` 块（`mineru.ts:657-666`）被每行 `\n\n` 强行拆成散文段。
  - `list` 块在 `splitBulletListItems`（`mineru.ts:498-517`）被剥除数字编号并全部转为 `- `；L508 的 `\btext\s+(?=[\u4e00-\u9fff])` 会误伤正文含 `"text"` 的句子；`blockViewerContent.tsx:747-760` 对已手动编辑/AI 重析的 `list` 块仍二次调用 `renderListMarkdownContent` 破坏用户格式。
  - `mineru.ts:671,675` 给所有图片/表格说明硬拼中文前缀 `**图片说明** ` / `**表格说明** `。
- **改动方案**：
  1. **标题分级**：`toMarkdownFragment` 根据 `extractMineruHeadingLevel(block)`（缺省时辅以 `1.` / `1.1` / `1.1.1` / `Appendix` 等编号启发式推断，兜底为 2）生成 `#`～`####`。
  2. **代码块与算法块**：`normalizeRawBlockType` 显式保留 `'code'` 与 `'algorithm'`；`toMarkdownFragment` 对 `code` 输出带语言推断（或空语言）的 fenced code block（保留缩进与 `code_caption`），对 `algorithm` 保留原始行缩进渲染为带标题头的伪代码容器卡片，不再用 `\n\n` 拆散。
  3. **列表保真**：区分有序列表（`1.` / `(1)` / `a)` / 参考文献 `[1]`）与无序列表，保留原始编号；仅在检测到 MinerU 特定伪 token 噪声（如连续控制字符/已知泄漏模式）时清洗，不再无条件切分 `"text 中文"`；当 `customOverrideMarkdown` 存在时直接渲染用户确认的 Markdown，不再二次调用 `renderListMarkdownContent`。
  4. **图片说明去硬编码前缀**：移除 `toMarkdownFragment` 中 `**图片说明** ` / `**表格说明** ` 的硬编码中文前缀（如确实需要标签，由前端按当前 UI 语言渲染语义化 `<figcaption>` 样式）。

### 2.5 Batch 2 验收清单
- 自动化单测：
  - `tests/safeHtml.test.ts`：覆盖表格 HTML 含 `$...$` / `\(...\)` / `<math>` 渲染出 KaTeX HTML，且 `<script>`/`<img onerror>` 等 XSS 载荷仍 100% 被剥离。
  - `tests/katexConfig.test.ts`（新增）：覆盖 `\bm{x}`、`\label{eq:1}`、`\nonumber`、`\degree`、`\mbox{and}`、`\begin{eqnarray}` 均能正常渲染不抛错。
  - `tests/htmlTableToMarkdown.test.ts`：覆盖 `colspan` + `rowspan` 复合多级表头、单元格含 `<sup>`/`<sub>` 与 `$...$` 公式的展开准确性。
  - `tests/mineruVisualBlocks.test.ts`：覆盖 H1–H4 标题映射、`code` 缩进保真、`algorithm` 行结构保真、有序列表编号保留、自定义编辑列表不被二次改写、英文图注不再出现中文前缀。
- 运行 `npm run build && npm test` 全绿。

---

## 3. Batch 3（P2）：排版美观度、零抖动交互与解析可控性升级

**目标**：让阅读器从“能看解析结果”进化到“接近精排学术期刊/论文阅读器”的观感，同时补齐 MinerU 识别参数可控性与 AI 视觉重析清晰度。

### 3.1 学术级正文排版与表格/公式视觉精修
- **现状与根因**：
  - `src/features/blocks/blockViewerContent.tsx:223-294`：正文 `<p>` 和列表用 `--pq-text-muted` 导致通篇发灰，而行内公式用 `--pq-text` 导致突兀发黑；行高 `31/15 ≈ 2.07` 过松；无 `h3`/`h4` 样式；无最大阅读行宽限制。
  - `src/app/index.css:836-883`：`.mineru-table` 对无 `<thead>` 的首行强设 `position: sticky`（多行表头错位、且外层无 `max-height` 导致行为异常）；`tr:nth-child(2n+3)` 斑马纹在 `rowspan` 表格下颜色断层；数值列无 `tabular-nums`。
- **改动方案**：
  1. **阅读主色与排版节奏**：正文 `<p>` / `<ul>` / `<ol>` / `<li>` 改用主阅读色 `--pq-text`（或新增专用阅读主色令牌 `--pq-reader-body`，深浅主题分别核对 WCAG 对比度）；行高调整为 `1.75`（`26.25 * scale` px），增加块间自然段距；为正文列表容器增加居中的舒适最大行宽（如 `max-w-[76ch]`，表格与宽图允许突破至容器全宽），并在阅读偏好中提供「无衬线 / 学术衬线」字体切换。
  2. **完整标题阶梯**：在 `MarkdownContentComponent` 补齐 `h1`（文档主标题）、`h2`（一级章，带柔和底分隔或更大段前距）、`h3`（二级节）、`h4`（三级小节）的清晰字号/字重/间距体系。
  3. **三线表与表格可读性**：优化 `.mineru-table` 样式——启用 `font-variant-numeric: tabular-nums` 让小数点和指标列整齐对齐；仅对真正的 `thead th` 启用 `sticky`（配合合理 `max-height` 或取消无效 sticky）；改用轻量行底边线 + `hover` 高亮替代会与 `rowspan` 冲突的奇偶行斑马纹；提供柔和的学术三线表顶/底加粗边框质感。
  4. **独立公式卡片增强**：在独立公式右上角增加悬停「复制 LaTeX」按钮（带已复制反馈），横向超宽公式增加边缘滚动渐变提示。

### 3.2 消除 Hover 抖动、删块回顶与虚拟列表跳动
- **现状与根因**：
  - `src/features/blocks/blockViewerContent.tsx:833-930`：hover 块时在正常文档流顶部插入操作栏（`mb-3`，含 0.5.0 新增的「问 AI 此图/表/式」`onAskBlockInQa`、编辑、AI 重析与原 PDF 切片按钮），引起下方所有内容瞬间下移抖动（Layout Shift）。
  - `src/features/blocks/BlockViewer.tsx:478-490`：`visibleBlocks` 数组引用变化（隐藏单个块、切换“隐藏页眉页脚”、保存编辑）即执行 `listRef.current.scrollTop = 0` 把用户送回首页。
  - `src/features/blocks/blockViewerWindow.ts:22-36`：`estimateBlockHeight` 无视文本长度一律按固定 80px 估算，长段落滚动时偏差大。
- **改动方案**：
  1. 将块操作栏改为 **右上角绝对定位浮动胶囊**（`absolute right-3 top-2 z-10`，通过 `opacity` 过渡显隐，不占用流内高度），完整保留 0.5.0 新增的「问 AI 此图/表/式」以及「编辑 / AI 重析 / 原 PDF 切片」按钮，并在窄宽/紧凑模式下使用图标或紧凑间距避免遮挡块首行正文；仅当用户开启 `showBlockMeta` 且块处于 `active` 时在固定占位/轻量角标中显示元信息，彻底消除 hover Layout Shift。
  2. `BlockViewer.tsx` 仅在文档身份变化（如 `mineruPath` 变化）时清空 `heightMapRef` 并重置 `scrollTop = 0`；在同文档内增删/隐藏/过滤块时保留已有 `heightMapRef` 条目和当前滚动位置（并按视口锚点块维持稳定）。
  3. `estimateBlockHeight` 根据块类型 + `plainText.length`（按约每行 55–70 字符粗算行数）估算高度，使虚拟列表初始总高和快速拖动滚动条时的位置显著更稳。

### 3.3 开放 MinerU 识别参数配置与本地服务/大文件策略优化
- **现状与根因**：
  - `src/features/reader/mineruOcrFallback.ts:118-122` 写死 `language: 'ch'`、`modelVersion: 'vlm'`、`isOcr: false`。
  - `electron/backend/mineruCommands.cjs:270-289` 对本地自建 MinerU 也强按 200 页拆分，且未检查云端 200 MB 单文件大小限制；多 Key 分卷仍纯串行。
- **改动方案**：
  1. 按 **D2** 沿用 0.5.0 设置契约链路（`src/shared/appSettingsContract.cjs`、`src/types/reader.ts`、`src/features/reader/readerShared.ts`、`src/features/reader/readerPreferencesContent.tsx`）新增并持久化 MinerU 识别配置项：`mineruModelVersion`（`'vlm' | 'pipeline'`，默认 `'vlm'`）、`mineruLanguage`（`'auto' | 'ch' | 'en' | ...`，`'auto'` 时结合 PDF 首页文本快速检测中英文）、`mineruOcrMode`（`'auto' | 'force'`，默认 `'auto'` 即先常规失败再切 OCR，扫描件可直选 `'force'`）；在单篇「重新识别」入口支持本次覆盖。
  2. 区分官方云端与本地自建端点：仅官方云端触发 >200 页或 >200 MB 自动拆分（体积超限时按估算每页体积计算安全切片页数）；当配置了多个有效 API Key 且存在多卷时，支持受控并发（如并发度 `min(tokens.length, 2)`）并保留单卷重试。

### 3.4 优化 `pdfBlockCrop` 局部高倍裁切与跨页逻辑续段（可选子项）
- **现状与根因**：
  - `src/features/pdf/pdfBlockCrop.ts:55-180` 每次先按 `scale = 2.0` 渲染整页 PDF 到离屏大 canvas 再 `drawImage` 裁切，内存峰值高且密集双栏公式上下标清晰度一般；0.5.0 之后 `getPdfBlockCropDataUrl` 已同时服务于 AI 视觉重析、块切片预览、笔记提炼附带图与「向 AI 提问此图/表/公式」（`useReaderQa.ts:1293`）四条链路。
  - 跨栏/跨页非空断段在翻译和 RAG 分块时会被硬切断。
- **改动方案**：
  1. 改用 PDF.js `page.render({ viewport, transform: [1, 0, 0, 1, -cropLeft * scale, -cropTop * scale] })` 直接在目标大小的 canvas 上只渲染裁切区域；AI 视觉重析与带图提问模式将默认裁切倍率提升至 `2.5`–`3.0`（按最大像素面积上限如 400 万像素自适应封顶，确保远低于 8 MB 上限且下标清晰锐利）。
  2. 按 **D3** 在 `flattenMineruPages` 中识别高置信度跨页/跨栏续段（前段为 `paragraph` 且非句末标点结尾、后段为跨页/跨栏相邻 `paragraph` 且以小写字母或非项目符号中文承接），打上轻量 `continuationOfBlockId` 标记（区别于空壳块的 `contentSourceBlockId`），优先供翻译上下文拼接与 RAG 分块合并使用，不改动既有 `blockId` 稳定契约；若接入 RAG 分块合并，则与 Batch 1.3 一并评估升级 `MINERU_RAG_EXTRACTOR_VERSION`（`mineru-chunks-v4` → `v5`）。

### 3.5 Batch 3 验收清单
- 自动化单测：
  - `tests/blockViewerWindow.test.ts`：验证长段落与短段落估算高度随文本长度拉开合理差异；验证隐藏块/切换页眉不触发 `scrollTop = 0`。
  - `tests/readerSettings.test.ts` / `tests/mineruMultiKey.test.ts`：覆盖新增 MinerU 识别参数序列化、默认值、本地端点不强拆及 200 MB 体积拆分计划。
  - `tests/mineruContinuations.test.ts`：覆盖高置信度跨页续段识别与负例（以句号结尾、标题后、列表项等不误合并）。
- 实机视觉抽检（浅色 + 深色主题）：
  - 分别抽检 1 篇双栏英文顶会论文（含密集公式、三线表、多级表头、算法伪代码）、1 篇中文期刊论文、1 篇含扫描页/跨页大表 PDF：
    - 核对 hover 任意块时下方文字 0px 位移；
    - 核对隐藏页眉/删除块时阅读位置保持不动；
    - 核对表格单元格公式、独立公式 `\bm`/`\label`、H1–H4 目录与正文层级、深浅主题文字对比度。

---

## 4. 风险、边界与非目标

### 4.1 关键风险与护栏
- **不破坏既有历史缓存与 `parse-edits/`**：所有结构化和正则化改进均发生在读取/渲染/新解析管线中，不就地改写已落盘的 `content_list_v2.json` 原文，确保 `blockId`（`page-N-block-M`）稳定、已保存的用户编辑与翻译缓存不发生漂移。
- **不引入 XSS 风险**：HTML 表格的 KaTeX 渲染严格遵循「先过 `sanitizeMineruTableHtml` 白名单 DOM 清洗 → 再仅对纯文本节点跑 KaTeX（`trust: false`）→ 插入结果节点」顺序，绝不在清洗前做字符串级 HTML 拼接。
- **严格兼容既有正则与表格测试集**：改动 `src/utils/markdown.ts` 与 `src/services/mineru.ts` 时以现有 `tests/markdownGluedLatex.test.ts`、`tests/markdownProsePreservation.test.ts`、`tests/markdownTableMath.test.ts`、`tests/htmlTableToMarkdown.test.ts` 与 `tests/ragRetrievalQuality.test.mjs` 为基线，任何旧测试断言若本身是在锁死错误行为，须在变更记录中逐条说明原因后再更新。
- **严格遵守 `checkJs` 与项目全局红线**：若在 `electron/backend/` 或 `src/shared/` 新增 `.cjs` 文件，须纳入 `tsconfig.checkjs.json` allowlist 并通过严格 `checkJs` 检查；不提交任何测试 PDF、解析缓存、API Token；`scripts/` 下未跟踪本机资产不动、不删、不提交。

### 4.2 非目标（本期不做）
- 不替换底层 OCR 引擎（仍以 MinerU 为唯一文档解析引擎，不重新引入已下线的其他解析器）。
- 不做重解析后的自动跨修订 `blockId` 模糊对齐迁移。
- 不做全自动后台批量 AI 重析（AI 视觉重析保持由用户按块手动触发，避免不可控 token 消耗）。
- 不改造 Tiptap 笔记编辑器内核、知识图谱布局或 SQLite 会话存储（关联的检索/图谱/侧边会话/Prompt 综合优化计划已于 0.5.0 完成主体交付）。

---

## 5. 统一验证与交付标准

每个 Batch 合并前均需满足：
1. `npm run build`（`bundle-preload.cjs` + 6 套 `tsconfig` 含 `checkJs` 类型检查 + `vite build`）零报错。
2. `npm test` 全部既有测试（0.5.0 基线 1,665 项：1,655 pass、10 skipped；如在受限沙盒内运行，`tests/mcpClientLaunch.test.mjs` 的已知环境限制见 `memory/paperquay-local-env.md`）与本批新增回归测试 100% 通过。
3. 针对每批改动在 `docs/changes/` 下补充简明变更记录，并回写本计划文档头部状态与进度。
4. Batch 2 与 Batch 3 完成后需启动应用实机核对浅色/深色主题下的公式、表格、目录、滚动与悬停交互表现。
