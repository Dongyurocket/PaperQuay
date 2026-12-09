# 阅读器跨块划词净化、公式高保真复制与摘录卡多选块提炼优化计划

- 日期：2026-12-08
- 状态：**拟实施（待确认关键设计决策 D1–D6）**
- 代码基线：`main` `283becc`（`v0.6.0`；当前摘录提炼 Prompt `note-distill-prompt-v2`）
- 关联代码：
  - 块阅读器与选区捕获：`src/features/blocks/BlockViewer.tsx`、`src/features/blocks/blockViewerContent.tsx`
  - 划词浮层与标准化：`src/features/reader/readerSelectionQuickActions.tsx`、`src/features/reader/hooks/useReaderAnnotations.ts`、`src/features/reader/documentReaderShared.ts`、`src/utils/text.ts`
  - KaTeX 渲染与笔记公式解析：`src/utils/katexConfig.ts`、`src/shared/markdownToTiptap.cjs`、`src/features/notes/NoteMathText.tsx`
  - 摘录卡提炼与预览：`src/features/reader/hooks/useReaderNotes.ts`、`src/features/notes/noteDistill.ts`、`src/features/notes/noteDistillPreview.ts`、`src/features/notes/NoteDistillPreviewPanel.tsx`、`src/services/noteDistill.ts`
  - 后端提炼 Prompt 与容错解析：`electron/backend/prompts/noteDistillPrompt.cjs`、`electron/backend/prompts/jsonHelpers.cjs`、`electron/backend/aiCommands.cjs`、`src/shared/promptVersions.cjs`

---

## 0. 执行摘要与总体思路

针对当前阅读器中**“跨块划词混入操作按钮文字、公式无法正常复制、提炼摘录卡选内容不顺手、提炼质量仍有提升空间”**这一组耦合痛点，本方案采取**“底层根治 + 交互升维 + Prompt 与预览增强”三轨并行**的设计：

| 轨道 | 解决的核心痛点 | 核心方案 | 收益外溢 |
| :--- | :--- | :--- | :--- |
| **轨道 1：划词净化与公式高保真复制** | 跨块拖选吸进 `编辑 / AI 重析 / 原 PDF 切片 / 译文 / 复制 LaTeX` 等控件文字；行内/块级公式划词或 `Ctrl+C` 变双重乱码；跨块丢 `blockId` 与换行 | 1) 全量非正文控件加 `select-none` + `data-pq-selection-ignore="true"` 双保险；<br>2) 新建 KaTeX 感知选区序列化器，还原 `$...$` / `$$...$$` 与 GFM 表格；<br>3) 拦截 `copy` 事件实现原生 `Ctrl+C` 复制标准 LaTeX/Markdown；<br>4) 跨块保留 `blockIds[]` 与页码范围 | 同时改善**划词翻译、划词加入问答、划词加入笔记、外部粘贴到 Obsidian/Word/LaTeX** |
| **轨道 2：多选块（Multi-Block）提炼工作流** | 学术摘录常跨越“文字 + 公式 + 符号说明 + 表格”多个块甚至跨页，鼠标划词易断且繁琐 | 在 `BlockViewer` 新增**块级多选模式**（工具栏开关 + `Ctrl/Cmd` 单击 + `Shift` 连续区间选 + 右键菜单快捷入口）与底部悬浮动作条；**直接从内部 MinerU/覆盖真源提取 Markdown + LaTeX + 表格**，支持一键提炼/追加/加笔记/加问答/复制 Markdown | 跨页/虚拟滚动不断选、0% 控件污染、100% 原始 LaTeX/表格保真、支持单块右键直接提炼 |
| **轨道 3：提炼 Prompt v3 与预览体验升级** | 现有 `note-distill-prompt-v2` 对不同内容类型一刀切、缺章节/多块/追加上下文、公式保真与篇幅约束不足；预览弹窗操作冗余且看不到公式渲染效果 | 升级至 `note-distill-prompt-v3`（结构化块输入、类型自适应骨架、长度校准、Tiptap 语法硬对齐、推荐标签）；补齐 `jsonHelpers.cjs` 对 `\t`/`\r` 误吞 LaTeX 的修复；升级 `NoteDistillPreviewPanel` 支持默认自动生成、提炼模式芯片、实时 KaTeX 预览与多块单块重识别 | 摘录卡公式不断裂、信息密度更高、确认前所见即所得、减少无意义二次点击 |

> **两条产品红线继续严格坚守**：
> 1. **证据保真红线**：摘录卡中“原文快照（`noteAnchorBlock` + `anchors[]`）”与“AI 提炼正文”仍严格分离，快照默认来自真源或用户确认的选区，不因提炼而篡改。
> 2. **向后兼容红线**：所有新增字段（`blockIds`、`pageEndIndex`、`suggestedTags`、`distillMode` 等）均为可选扩展，不破坏既有 SQLite 笔记表结构、旧摘录卡渲染及外部 MCP 读取协议。

---

## 1. 现状根因诊断（基于精确源码核查）

### 1.1 痛点 A：跨块划词混入“编辑、AI 重析、原 PDF 切片”等控件文字

经逐行核查 `src/features/blocks/blockViewerContent.tsx` 与 `src/features/blocks/BlockViewer.tsx`，问题由 **3 层叠加缺陷**造成：

1. **外层开启 `select-text`，内部 10 类非正文 UI 均未做选区隔离**
   - `BlockItemComponent`（`blockViewerContent.tsx:1336`）外层显式设置了 `select-text`，而内部悬浮操作栏、元信息标签、告警条全部位于同一 DOM 子树内，且**无一处使用 `select-none` 或忽略标记**。
   - **关键细节**：操作栏 `[data-block-action-bar]`（`blockViewerContent.tsx:1380-1474`）未悬停时仅通过 `opacity-0 pointer-events-none` 隐藏，**并未从 DOM / 文本选区流中移除**；跨块拖选时 Chromium 的 `Selection` 会把沿途每一个隐形操作栏中的文字全部吸进去。

   | 序号 | 非正文 UI 元素 | 精确位置 | 跨块划词时会混入的脏文字示例 |
   | :--- | :--- | :--- | :--- |
   | 1 | 块顶悬浮操作栏 `[data-block-action-bar]` | `blockViewerContent.tsx:1380-1474` | `问 AI 此图/表/式`、`编辑`、`AI 重析`、`原 PDF 切片` / `显示排版` |
   | 2 | 块顶元信息徽章 `[data-block-meta-badge]` | `blockViewerContent.tsx:1355-1376` | `paragraph P3 · #5 已编辑` |
   | 3 | 公式块悬浮复制按钮 | `blockViewerContent.tsx:294-317` | `复制 LaTeX` / `已复制` |
   | 4 | 公式解析失败 / 降级提示条 | `blockViewerContent.tsx:228-262, 320-355` | `公式解析失败`、`部分符号未能完整渲染`、`查看原 PDF 切片`、`AI 重析` |
   | 5 | 表格视图切换栏与占位标题 | `blockViewerContent.tsx:741-790` | `表格`、`渲染表格`、`原表截图`、`上下对照` |
   | 6 | 双语模式下译文区标题栏 | `blockViewerContent.tsx:886-889, 1033-1036, 1533-1535, 1620-1623` | `译文`、`译文（基于原始识别）` |
   | 7 | 块内残余 `` 警告条 | `blockViewerContent.tsx:1478-1512` | `含未还原符号 `、`查看 PDF 切片`、`AI 重析` |
   | 8 | 图片悬停放大按钮与加载占位 | `blockViewerContent.tsx:607-627` | `放大`、`正在加载资源…` |
   | 9 | 原版 PDF 切片顶栏 | `blockViewerContent.tsx:1071-1107` | `原版 PDF 切片 (第 X 页)`、`放大`、`返回排版` |
   | 10 | 阅读器顶部诊断条/工具栏 & 底部联动页脚 | `BlockViewer.tsx:1315-1474, 1519-1527` | `识别结果 N`、`原文 MinerU`、`左侧 PDF 与右侧结构块保持几何联动`（全在 `containerRef` 内） |

2. **选区提取裸用 `selection.toString()`，无 DOM 过滤层**
   - `getScopedSelectionPayload()`（`BlockViewer.tsx:152-200`）第 159 行直接调用 `normalizeSelectionText(selection.toString())`。
   - 仅靠 CSS `user-select: none` 在部分 Chromium 版本的跨兄弟元素 `Range` 拖选场景中仍有漏网风险，必须配合 DOM 序列化层显式跳过忽略节点，形成**视觉 + 数据双保险**。

3. **跨块划词同时丢弃 `blockId`、页码定位与视觉重识别能力**
   - `BlockViewer.tsx:175-178` 使用 `range.commonAncestorContainer.closest('[data-block-id]')` 定位块。**只要划词跨越 2 个及以上块，`commonAncestorContainer` 上浮到列表容器 `div.space-y-1`，`blockId` 直接变成 `undefined`**。
   - 连锁后果：
     - 摘录卡锚点无 `blockId`、无 `pdfLocation`，**无法回跳定位到原 PDF/正文块**；
     - `useReaderNotes.ts:387-397` 中 `canReidentifyDistillPreview` 依赖单一 `distillPreviewBlock?.bbox`，跨块时视觉重识别入口直接置灰失效；
     - 叠加虚拟列表（`resolveVirtualWindow`，`BlockViewer.tsx:328-364`），跨多屏滚动拖选时起始块 DOM 被卸载，浏览器选区直接断裂。

---

### 1.2 痛点 B：公式无法正常复制、选区公式变乱码

1. **KaTeX 默认 `htmlAndMathml` 双层输出导致文本重复与定界符丢失**
   - `src/utils/katexConfig.ts:64-81` 未修改 `output`，KaTeX 默认同时渲染 `.katex-mathml`（含 `<math>` 及 `<annotation encoding="application/x-tex">LaTeX源码</annotation>`）与 `.katex-html`（视觉排版拆分后的 `<span>` 树）。
   - 当用户划词或 `Ctrl+C` 复制含公式文本时，浏览器将 MathML 节点文本、`<annotation>` 与 `.katex-html` 视觉字符拼接在一起，既产生**重复乱码**，又丢失 `$` / `$$` 定界符，粘贴进笔记/问答/外部编辑器后无法再次渲染。
2. **缺少自定义 `copy` 事件拦截**
   - `BlockViewer` 未注册 `onCopy` 处理器。独立公式块虽有悬浮 `复制 LaTeX` 按钮（`blockViewerContent.tsx:294-317`），但：
     - 行内公式完全无复制源码途径；
     - “正文 + 公式”混合复制时该按钮派不上用场；
     - 该按钮目前仅复制裸 LaTeX（无 `$` / `$$` 包装），直接粘进 Markdown 笔记还需手动补定界符。
3. **选区标准化函数破坏多行结构与 LaTeX 语法，且硬截断 2,000 字符**
   - `normalizeSelectionText()`（`src/utils/text.ts:35-62`）中的 `.replace(/\s+/g, ' ')` 会把块级公式 `$$\n...\n$$`、矩阵换行 `\\`、Markdown 表格和多段落全部压成单行；后续标点空格正则（`:40-41`）还会误伤公式内的括号空格。
   - `normalizeSelectedText()`（`src/features/reader/documentReaderShared.ts:124-126`）硬截断 `.slice(0, 2_000)`，多块或带长公式/表格的摘录会被静默砍掉尾部。

---

### 1.3 痛点 C：摘录卡提炼 Prompt 与预览流程短板

核查 `electron/backend/prompts/noteDistillPrompt.cjs`（`note-distill-prompt-v2`）、`electron/backend/prompts/jsonHelpers.cjs`、`electron/backend/aiCommands.cjs:642-663` 与 `src/features/notes/NoteDistillPreviewPanel.tsx`，识别出 **6 项明确短板**：

| 编号 | 现状问题 | 精确位置 | 实际影响 |
| :--- | :--- | :--- | :--- |
| **P1** | **内容类型一刀切**：Step 1 虽要求识别类型（definition / method / result / equation 等），Step 2 却未给出分类型结构骨架 | `noteDistillPrompt.cjs:25-38` | 公式块常被泛化概括、丢掉变量含义与适用假设；实验结果漏掉对照基线/工况；多块输入变流水账 |
| **P2** | **上下文与意图通道缺失**：后端 payload 仅 `{ paperTitle, pageLabel, excerpt }` | `aiCommands.cjs:651-655` | 模型看不到当前章节标题（`sectionPath`）、块类型边界、用户临时侧重，也看不到“追加到已有卡片”时的已有标题/内容，导致重复开场或语境断裂 |
| **P3** | **Tiptap 数学语法对齐不严 + JSON 解析 `\t`/`\r` 漏查**：`markdownToTiptap.cjs:131-158` 要求块级公式独占行；`jsonHelpers.cjs:86-99` 的 `hasControlCharLatexCorruption` 仅检查 `\x08(\b)` 与 `\x0c(\f)`，未检查 `\x09(\t)` 与 `\x0d(\r)` | `markdownToTiptap.cjs:131-158`；`jsonHelpers.cjs:86-99` | 模型输出 `\theta`/`\times`/`\text`/`\rho`/`\right` 若漏双转义，`JSON.parse` 不会报错但会静默把公式损坏为 `<TAB>heta` / `<CR>ho`；列表中混写 `$$` 则无法解析为 `blockMath` |
| **P4** | **缺少篇幅校准与去套话规则** | `noteDistillPrompt.cjs:30-35` | 2 句短摘录被扩写成冗长段落，或保留“本文提出了一种新颖的…”等低密度论文腔 |
| **P5** | **标签体系未打通**：输出仅 `{ title, text }`，标签硬编码为 `['摘录卡']` | `noteDistill.ts:97`；`noteDistillPrompt.cjs:37` | 摘录卡缺少领域关键词标签，后续在笔记库按标签聚类检索价值受限 |
| **P6** | **预览弹窗摩擦与 UI 冗余**：<br>① 打开弹窗后右侧为空，必须再点一次“生成提炼稿”；<br>② 右侧只有纯 `<textarea>`，确认前看不到 KaTeX 公式渲染是否正常；<br>③ 底部“直接保存”与“确认并写入”两个按钮逻辑完全相同（`direct ? confirmDistillPreview(current) : confirmDistillPreview(current)`） | `NoteDistillPreviewPanel.tsx:115-169`；`useReaderNotes.ts:512-533` | 多一次无意义点击、公式语法错漏需写入后才能发现、界面存在冗余按钮 |

---

## 2. 总体架构与双入口互补模型

不替代原有划词，而是将阅读器选材升级为**“精准划词（句内/局部）” + “多选块（跨块/含公式表格/跨页）”双轨互补架构**：

| 使用场景 | 推荐入口 | 数据来源 | 典型操作 |
| :--- | :--- | :--- | :--- |
| 摘取段落内 1–2 句、局部短语查词翻译 | **净化后的划词** | DOM 选区 → `serializeBlockSelectionRange`（跳过控件 + 还原 LaTeX/表格） | 拖选文本 → 划词浮层（翻译 / 加问答 / 加笔记 / 提炼摘录卡）或 `Ctrl+C` |
| 摘取“概念段 + 核心公式 + 符号解释 + 实验表”等逻辑单元，或跨页收集 | **多选块（Multi-Block）** | 直接读取 `BlockViewer` 内部真源（`overrideMarkdown` / `mathText` / GFM 表格 / `captionText` / `translatedText`） | 工具栏开多选 / `Ctrl+单击` / `Shift+连选` / 右键菜单 → 底部动作条一键提炼 |
| 快速复制单个公式 | **公式块按钮 / 行内公式复制 / `Ctrl+C`** | `data-pq-latex` 真源属性 + `copy` 拦截器 | 直接 `Ctrl+C` 或点击公式复制按钮 |

### 端到端数据流总览

```mermaid
flowchart TD
  subgraph READER["BlockViewer (src/features/blocks/)"]
    S1["路径 A：鼠标划词 / Ctrl+C\n(正文容器 data-block-viewer-content)"]
    S2["路径 B：块级多选 / 单块右键\n(Ctrl+点 / Shift+连选 / 工具栏开关)"]

    SER["blockSelectionSerializer.ts\n1. 剔除 [data-pq-selection-ignore]\n2. 还原 .katex/.katex-display -> $...$/$$...$$\n3. 还原 table -> GFM Markdown\n4. 收集命中 blockIds[] 与页码范围"]
    SRC["blockSourceExtractor.ts\n按文档顺序读取选中块真源:\noverrideMarkdown > mathText / GFM table / markdown\n(双语模式可选原文/译文)"]

    S1 --> SER
    S2 --> SRC
  end

  SER -->|"Ctrl+C"| CLIP["剪贴板\n干净 Markdown + 标准 LaTeX"]
  SER -->|"划词提交"| EXCERPT["SelectedExcerpt (扩展)\ntext + blockId + blockIds[]\n+ structuredBlocks[] + pageRange"]
  SRC -->|"多选动作条"| DOCK["MultiBlockActionBar\n提炼摘录卡 / 追加到当前卡\n合并加笔记 / 加入问答 / 复制 Markdown"]
  DOCK -->|"复制 Markdown"| CLIP
  DOCK -->|"加入问答 / 合并加笔记"| QA_NOTE["侧边栏问答 / 笔记编辑器"]
  DOCK -->|"提炼 / 追加"| EXCERPT

  EXCERPT --> PREVIEW["NoteDistillPreviewPanel (升级)\n• 左侧：多块清单 / 源文本微调 / 单块视觉重识别\n• 顶部：提炼模式芯片 + 侧重输入框\n• 右侧：编辑 / KaTeX 渲染预览切换 + 建议标签"]
  PREVIEW --> IPC["IPC: notes_distill_excerpt_openai_compatible\n(结构化 blocks + sectionPath + distillMode + userFocus + appendContext)"]
  IPC --> PROMPT["noteDistillPrompt.cjs (v3)\n类型自适应骨架 + 长度校准 + Tiptap 公式契约\n+ jsonHelpers 强化防 \\t/\\r 吞公式"]
  PROMPT --> PREVIEW
  PREVIEW -->|"确认写入"| CARD["摘录卡落盘\n• 头部：聚合 noteAnchorBlock (携带 blockIds[]/页码范围)\n• 中部：Tiptap 富文本/公式/表格正文 + 采纳标签\n• 尾部：💭 我的想法："]
```

---

## 3. 核心模块详细设计

### 3.1 轨道 1：划词净化、公式高保真复制与跨块定位

#### 3.1.1 统一非正文选区隔离契约
- 在全局 CSS（`src/index.css`）新增规则：
  ```css
  [data-pq-selection-ignore="true"] {
    user-select: none;
    -webkit-user-select: none;
  }
  ```
- 对第 1.1 节列出的全部 10 类非正文 UI 统一标注 `data-pq-selection-ignore="true"` 与 `select-none`。
- `BlockViewer` 中选区边界容器从外层 `containerRef` 收窄为正文 `<article ref={contentRef} data-block-viewer-content>`，确保顶部工具栏、残余诊断条、底部页脚绝对不触发正文划词浮层。

#### 3.1.2 公式真源挂载与 KaTeX 感知选区序列化器
新建纯逻辑模块 **`src/features/blocks/blockSelectionSerializer.ts`**（无 React 依赖，便于全覆盖单测）：

1. **公式真源标注**：
   - 独立公式块 `EquationContentComponent`（`blockViewerContent.tsx:285-290`）容器上挂载 `data-pq-math="display"` 与 `data-pq-latex={normalizedLatex}`（保证即便 KaTeX 渲染失败或降级，也能 100% 拿到真源 LaTeX）。
   - 行内公式由 `rehype-katex` 渲染，内部自带 `math annotation[encoding="application/x-tex"]`；若 `annotation` 缺失再兜底取 `.katex-mathml` 文本。
2. **选区范围自动护栏（防截断半个公式）**：
   - 当 `range.startContainer` 或 `range.endContainer` 落在 `.katex` / `.katex-display` 内部时，序列化器克隆一份 `Range` 并将起止边界分别 `setStartBefore` / `setEndAfter` 扩展到完整公式容器（不改动用户屏幕光标，只在提取时自动补全完整公式）。
3. **DOM 树清洗与结构化序列化算法**：
   - `const fragment = normalizedRange.cloneContents();`
   - **步骤 1（去噪）**：`fragment.querySelectorAll('[data-pq-selection-ignore="true"], button, [role="toolbar"]').forEach(el => el.remove())`。
   - **步骤 2（公式还原）**：
     - 先处理 `[data-pq-math="display"], .katex-display`：读取 `data-pq-latex` 或内部 `annotation[encoding="application/x-tex"]`，替换为文本节点 `\n\n$$\n${latex.trim()}\n$$\n\n`；
     - 再处理剩余 `.katex`（行内公式）：读取 `annotation[encoding="application/x-tex"]`，替换为文本节点 `$${latex.trim()}$`。
   - **步骤 3（表格还原）**：
     - 对 fragment 内残留的 `<table>`，调用已有 `htmlTableToMarkdown(table.outerHTML)`（`src/utils/markdown.ts`）替换为 GFM Markdown 表格文本节点。
   - **步骤 4（块边界换行还原）**：
     - 递归遍历子节点输出文本，在 `[data-block-id]`、`p`、`li`、`h1-h6`、`blockquote`、`pre`、`tr` 等块级边界输出 `\n` 或 `\n\n`，合并超过 2 个的连续空行，**绝不调用会压平换行的 `normalizeSelectionText`**。
4. **结构保真标准化函数**（`src/utils/text.ts` 新增 `normalizeStructuredSelectionText`）：
   - 仅去除不可见控制字符（`\u0000` 等）、统一 `\r\n` 为 `\n`、收敛 3 个以上连续换行为 `\n\n`；
   - **保护 `$...$` 与 `$$...$$` 内部字符原样不动**；
   - 划词翻译与轻量预览场景仍保留合理截断（如 2,000–4,000 字符），摘录卡提炼与多块提取使用独立上限 **`12_000` 字符**（超出时在预览面板明确提示已超长及截断位置，绝不静默丢尾）。
5. **原生 `Ctrl+C` 复制拦截**：
   - 在 `BlockViewer` 正文容器 `<article>` 上注册 `onCopy`：
     - 仅当选区位于正文容器内且满足以下任一条件时接管：`包含 .katex / [data-pq-math]`、`包含 [data-pq-selection-ignore]`、`跨越多个 [data-block-id]` 或 `包含 table`；
     - 调用 `serializeBlockSelectionRange()` 写入 `event.clipboardData.setData('text/plain', serializedText)` 并 `event.preventDefault()`；
     - 同样可把该轻量化 `onCopy` Hook 复用到阅读器侧边栏回答（`MarkdownPreview`）与笔记锚点卡片（`NoteMathText`），实现全应用一致的公式复制体验。
   - **独立公式块悬浮按钮增强**：
     - `EquationContent` 的 `复制 LaTeX` 按钮（`blockViewerContent.tsx:294-317`）默认复制带定界符的 `$$\n...\n$$`（或按决策 D2 提供“复制 `$$` / 仅源码”），并标注 `data-pq-selection-ignore="true"`。

#### 3.1.3 跨块划词 `blockIds[]` 与定位恢复
- 在 `getScopedSelectionPayload()` 中，遍历当前挂载的 `blockRefs`（按 `visibleBlocks` 顺序），用 `range.intersectsNode(el)` 收集所有相交的 `blockId`：
  - `blockIds`: 按文档阅读顺序排列的非空数组；
  - `blockId`: 取 `blockIds[0]`（单块时与旧逻辑完全一致，跨块时不再丢失！）；
  - `pdfLocation`: 若命中首块有有效 `bbox`，填充首块定位；多块时同时附带 `pageRange: { startPage, endPage }`。

---

### 3.2 轨道 2：多选块（Multi-Block Selection）与块级提炼工作流

#### 3.2.1 入口与交互状态机（克制、不打断常规阅读）
- **状态归属**：在 `BlockViewer` 内维护轻量多选状态（与 `activeBlockId` 正交，切换文献 `mineruPath` 时自动清空）：
  - `multiSelectMode: boolean`（默认 `false`）
  - `selectedBlockIds: Set<string>`（存 `blockId`，天然不受虚拟滚动卸载影响）
  - `lastSelectedAnchorId: string | null`（供 `Shift + 单击` 连续区间选择使用）
- **4 种进入与操作方式**：
  1. **工具栏切换按钮**：在 `BlockViewer` 顶部浮动工具栏（`BlockViewer.tsx:1376-1472`）新增紧凑图标按钮 `多选块`（`CheckSquare` 图标，激活时高亮）；
  2. **快捷键直达（零模式切换成本）**：
     - 常规阅读模式下按住 **`Ctrl/Cmd + 单击`** 任意块 → 自动开启多选模式并勾选该块；
     - 已勾选任意锚点块时按住 **`Shift + 单击`** 另一块 → 按 `visibleBlocks` 顺序批量勾选两块之间所有连续块（跨页同样生效）；
     - 选中状态下点击已选块取消勾选；按 **`Esc`** 清空并退出多选模式；
  3. **右键菜单补齐（`BlockViewer.tsx:923-1064`）**：
     - 新增 **`AI 提炼此块为摘录卡`**（单块一键进入提炼预览，无需划词）；
     - 若右侧存在当前激活摘录卡，新增 **`AI 提炼并追加到当前摘录卡`**；
     - 新增 **`从此块开始多选提炼`**（勾选当前块并进入多选模式）；
  4. **视觉反馈**：
     - 多选模式激活时，每个 `BlockItem` 左侧渲染轻巧复选框（标注 `data-pq-selection-ignore="true"`），已选块叠加清晰且克制的 `--pq-accent-bg` / `--pq-accent-border` 选中边框与序号角标（如 `#1`、`#2`，按文档顺序）；
     - 为不破坏 `BlockItem` 的 `React.memo` 性能（`areBlockItemPropsEqual`），向 `BlockItemProps` 仅传递标量 `multiSelectMode: boolean` 与 `selectedOrder: number | null`（避免把 `Set` 引用传给所有项导致全量重渲染）。

#### 3.2.2 底部悬浮多选动作条（`MultiBlockSelectionBar`）
- 当 `selectedBlockIds.size > 0` 时，在 `BlockViewer` 滚动区底部居中显示悬浮胶囊动作条（参考 `ui-design-system.md` 的浮层令牌，层级高于正文、不遮挡侧边栏）：
  - **左侧摘要**：`已选 N 块 · P3–P4`（含公式/表格计数提示，如 `含 1 公式 · 1 表格`），点击可弹出紧凑列表查看/移除单块；双语模式下提供一个微型分段开关 `原文 | 译文`（默认 `原文`）。
  - **核心动作按钮**：
    1. **`AI 提炼为摘录卡`**（主按钮，直接带着结构化多块包进入 `NoteDistillPreviewPanel`）；
    2. **`追加到当前卡`**（仅当 `activeExcerptCardTitle` 存在时显示，tooltip 标明目标卡片标题）；
    3. **`合并加入笔记`**（直接写入原文聚合锚点块到当前笔记，不经 AI 改写）；
    4. **`加入问答`**（将所有选中块的精准 Markdown + LaTeX 合并附页码填入侧边问答输入框）；
    5. **`复制 Markdown`**（一键复制所有选中块的真源 Markdown + LaTeX 到剪贴板，带成功 toast）；
    6. **`清空 / 退出`**（图标按钮 + `Esc`）。

#### 3.2.3 块真源提取器（`src/features/blocks/blockSourceExtractor.ts`）
复合并统一现有的 `resolveOriginalText()`（`BlockViewer.tsx:415-449`）逻辑，建立单一可信真源提取函数 `extractStructuredBlocksPayload(selectedBlocks, options)`：
- **排序**：严格按 `visibleBlocks` 阅读顺序排列，而非用户点击顺序（保证段落 → 公式 → 变量说明逻辑顺畅）。
- **每块提取优先级**：
  1. 若用户显式选择“译文”且该块存在 `translatedText` → 取译文（表格译文走 `formatTranslatedTableContentAsMarkdown`）；
  2. 否则若有用户手动编辑/AI 重析覆盖（`blockOverrides[blockId] || block.textOverride`）→ 优先取覆盖 Markdown；
  3. 否则按块类型取真源：
     - `equation` → `$$\n${normalizeRawLatexExpression(mathText)}\n$$`
     - `table` → `[caption, htmlTableToMarkdown(tableHtml), footnote]`
     - `list` → `renderListMarkdownContent(block.content)`
     - `title` → `#..#### title`
     - `image` → 图注（`captionText`）+ 可选标记图片资产元信息（供“合并加笔记”或未来视觉提炼使用）
     - `algorithm` → 算法标题 + 缩进伪代码行
     - `paragraph` / 其他 → `markdown || extractTextFromMineruBlock(block)`
- **章节上下文自动推导**：向上回溯 `visibleBlocks` 中紧邻当前选区之前的 `title` 块，自动拼出 `sectionPath`（如 `["3. Methodology", "3.2 Hover Aerodynamics"]`），免费喂给提炼 Prompt，大幅提升术语与语境准确度！

#### 3.2.4 多块摘录卡的锚点保真模型
对 `NoteAnchor`（`src/types/notes.ts:42-55`）与 `SelectedExcerpt`（`src/types/reader.ts:685-697`）做向后兼容扩展：

```ts
// src/types/reader.ts (增量可选字段)
export interface StructuredExcerptBlock {
  blockId: string;
  blockType: MineruKnownBlockType;
  pageIndex: number;
  text: string;
  hasBBox?: boolean;
}

export interface SelectedExcerpt {
  // ...现有字段保持不变
  blockIds?: string[];
  structuredBlocks?: StructuredExcerptBlock[];
  sectionPath?: string[];
  pageRange?: { startPage: number; endPage: number };
}

// src/types/notes.ts (增量可选字段)
export interface NoteAnchor {
  // ...现有字段保持不变
  blockIds?: string[];
  pageEndIndex?: number | null;
}
```

- **锚点生成策略**：
  - `anchor.blockId` = 首块 `blockId`（100% 兼容现有跳回定位、PDF 高亮、MCP 查询）；
  - `anchor.blockIds` = 全部选中块 `blockId[]`；
  - `anchor.label` = 单页多块显示 `P3 · 3块`，跨页显示 `P3–P4 · 4块`，单块仍为 `P3`；
  - `noteAnchorBlock`（`src/features/notes/editor/extensions.tsx:122-177`）渲染增强：
    - 当原文快照超过 6 行或 360 字符时默认**折叠展示并带“展开原文 (N 块)”按钮**，避免多块原文把摘录卡撑得过长、淹没提炼正文和“我的想法”区；
    - 内部继续使用 `NoteMathText`（并兼容块级 `$$...$$` 换行展示），公式快照同样清晰可读。

---

### 3.3 轨道 3：提炼 Prompt 升级（`note-distill-prompt-v3`）与预览体验重构

#### 3.3.1 Prompt 升级（`note-distill-prompt-v2` → `note-distill-prompt-v3`）

更新 `src/shared/promptVersions.cjs`（`noteDistill: 'note-distill-prompt-v3'`）与 `electron/backend/prompts/noteDistillPrompt.cjs`：

1. **结构化用户输入（向后兼容纯 `excerpt`）**：
   ```json
   {
     "paperTitle": "Aerodynamic Optimization of Tiltrotor...",
     "pageLabel": "P5–P6",
     "sectionPath": ["3. Aerodynamic Model", "3.2 Wake Interaction"],
     "distillMode": "auto",
     "userFocus": "",
     "appendContext": null,
     "blocks": [
       { "index": 1, "type": "paragraph", "page": 5, "text": "..." },
       { "index": 2, "type": "equation", "page": 5, "text": "$$C_T = \\frac{T}{\\rho A (\\Omega R)^2}$$" },
       { "index": 3, "type": "paragraph", "page": 5, "text": "where $\\rho$ is air density..." }
     ]
   }
   ```
2. **新增 5 档可控提炼模式（`distillMode`）**：
   - `auto`（默认）：由模型按块类型与内容自动匹配最佳骨架；
   - `concise`（极简要点）：1 句核心结论 + ≤ 4 条高密度短要点；
   - `equation`（公式与推导解析）：**原样保留所有核心公式**（独占行 `$$...$$`）+ 符号表（参数/物理意义/单位）+ 假设前提与推导逻辑；
   - `method`（方法与步骤）：核心机制 + 编号流程步骤 + 关键输入输出/边界条件；
   - `result`（实验与结论）：核心发现 + 量化指标（保留精确数值、对比基线、提升幅度与实验工况）+ 局限性。
3. **核心提示词规则增强（对比 v2 的具体增量）**：
   - **类型自适应骨架**：在 `auto` 模式下明确指示：
     - 含 `equation` 或关键数学表达式 → 必须保留原始 LaTeX 公式并汇总文中给出的符号定义与适用条件，不得用口语把公式删掉；
     - 含 `table` 或量化实验对比 → 保留精确数值、基线名称与工况，必要时用紧凑 GFM 表格呈现；
     - 多块输入 → 跨块综合成一个连贯知识单元（把公式与前后文说明自然合并），禁止机械按“第 1 段…第 2 段…”逐块复述。
   - **篇幅自适应与去水红线**：
     - 短输入（< 150 词 / 250 字）→ 简短直白（2–4 行），严禁无意义扩写；
     - 禁用空洞学术套话（如“该段指出”“作者创新性地提出”“具有重要的理论意义”），直接陈述对象、机制、条件与结论；
     - 仍坚守事实红线：严禁补充原文未提及的变量含义、外部公式或额外结论；若原文某符号未定义，注明“文中未说明”或直接保留符号而不猜测。
   - **Tiptap 语法硬契约**：
     - 行内数学仅用 `$...$`；独立公式一律单独成段、前后空行包裹 `$$\n...\n$$`；禁止在列表同一行内写 `$$...$$`；
     - 表格使用标准 GFM 语法，列数一致；
     - 不输出顶层 `#` 一级标题（卡片已有独立 `title` 字段），内部小节最多使用 `###` 或加粗导语。
   - **追加语境防重复**：
     - 当 `appendContext` 传入 `{ cardTitle, existingSummary }` 时，指示模型聚焦**新增选区的增量观点/推导/数据**，避免重复卡片已记录的背景，并保持术语口径一致。
   - **结构化 JSON 返回（向后兼容）**：
     ```json
     {
       "title": "≤30字精准标题（体现核心对象+机制/结论）",
       "kind": "definition | method | equation | result | background | synthesis",
       "text": "提炼后的 Markdown 正文",
       "suggestedTags": ["气动优化", "倾转旋翼"]
     }
     ```
     - 解析层对 `kind` 和 `suggestedTags`（限制最多 3 个、去重、单标签 ≤ 20 字符）做容错兜底，旧格式 `{ title, text }` 同样 100% 通过。
4. **顺手修复 `jsonHelpers.cjs` 的隐性 LaTeX 吞字符隐患**：
   - 核查 `electron/backend/prompts/jsonHelpers.cjs:86-99`：当前 `hasControlCharLatexCorruption` 仅检测 `\x08`（`\b`）与 `\x0c`（`\f`），若模型返回 `{"text": "由 $\theta$ 和 $\rho$ 决定"}`（单反斜杠），`JSON.parse` 会合法解析成功但静默把 `\t` 变 `<TAB>`、`\r` 变 `<CR>`，导致公式变成 `$	heta$` 和 `$ho$`！
   - 改进：在 `hasControlCharLatexCorruption` 中增加精确检测——当 `\t` 后紧跟 `LATEX_ESCAPE_COMMANDS.t`（去首字母 `t`，如 `heta`/`au`/`imes`/`ext`/`ilde`/`frac` 等）或 `\r` 后紧跟 `LATEX_ESCAPE_COMMANDS.r`（如 `ho`/`ightarrow`/`ight`）且处于公式或上下文疑似位置时，同样触发 `repairJsonLatexBackslashes(candidate)` 重新解析。

#### 3.3.2 提炼预览面板（`NoteDistillPreviewPanel`）体验升级
1. **默认自动生成**：进入弹窗后，若当前为普通文本/多块提取（无需先等待视觉重识别），直接自动触发 `onGenerate()`，省去一次机械点击；保留“重新生成”按钮供切换模式或修改侧重后再次生成。
2. **顶部轻量控制栏**：
   - 模式切换芯片：`自动` / `精炼要点` / `公式解析` / `方法步骤` / `实验结论`；
   - 可选单行输入框：`补充提炼侧重（可选，如：重点解释公式符号与假设）`。
3. **左侧源区升级**：
   - 单选/划词时允许点击“微调源文本”去除误划的多余前后词；
   - 多选块时展示结构化块标签列表（`#1 P5 段落`、`#2 P5 公式`、`#3 P5 段落`），支持：
     - 取消勾选某个多余块后重新提炼；
     - 对含 `bbox` 的具体公式/表格块单独点击 `AI 视觉重识别`（解决原先跨块后视觉重识别不可用的问题！）。
4. **右侧“编辑 / 预览”双视图 + 推荐标签**：
   - 默认或一键切换 `编辑源码` / `渲染预览`（复用现有 `MarkdownPreview` 渲染 KaTeX 公式与表格），确保写入摘录卡前公式 100% 可视化验真；
   - 标题下方展示模型给出的 `suggestedTags` 芯片（默认可一键勾选/取消，最终与 `摘录卡` 标签合并写入 `tags`）。
5. **清理按钮冗余**：
   - 删除与 `确认并写入` 逻辑完全重复的 `直接保存` 按钮（`NoteDistillPreviewPanel.tsx:160-162` & `useReaderNotes.ts:530`），底部收敛为清晰的 `取消` / `重新生成` / `确认写入摘录卡`。

---

## 4. 关键设计决策清单（待确认 D1–D6）

在动工前，请确认以下 6 项设计偏好（每项均给出推荐默认值）：

| 决策点 | 问题 | 推荐默认方案 | 备选方案 |
| :--- | :--- | :--- | :--- |
| **D1：多选块默认交互** | 多选模式的触发方式是否同时提供“工具栏按钮 + `Ctrl/Cmd` 单击 + `Shift` 连选 + 右键菜单”？ | **全部提供**（常规单击仍保持 PDF 联动定位，零破坏现有阅读手感） | 仅保留工具栏显式开关 + 右键菜单，避免误触 `Ctrl+单击` |
| **D2：公式块“复制 LaTeX”格式** | 独立公式块右下角的 `复制 LaTeX` 按钮及 `Ctrl+C` 复制块级公式时，是否带 `$$` 定界符？ | **`Ctrl+C` 始终带 `$...$` / `$$...$$`**（方便直接粘进 Markdown/笔记/问答）；独立公式按钮点击默认复制 `$$\n...\n$$`，按钮旁/右键或按住 `Alt` 复制裸 LaTeX（无 `$$`） | 独立公式按钮保持复制裸 LaTeX，仅 `Ctrl+C` 划词复制带定界符 |
| **D3：双语模式下多选块默认取值** | 当阅读器处于“原文 + 译文”双语模式时，多选块提炼/复制默认提取原文还是译文？ | **默认提取原文真源**（术语和公式最忠实，且输出语言由提炼语言设置控制），动作条提供一键切换 `原文 / 译文` | 跟随双语同时拼入原文+译文（token 翻倍，不推荐默认） |
| **D4：多块摘录卡的锚点形态** | 一次多选 3 个块提炼为 1 张摘录卡时，卡片头部如何展示原文快照？ | **1 个聚合 `noteAnchorBlock`**（显示 `P3–P4 · 3块`，默认折叠超过 6 行的长原文，内部保留 `blockIds[]` 完整溯源） | 为每个选中块分别生成 1 个独立 `noteAnchorBlock`（3 块叠 3 个框） |
| **D5：打开提炼弹窗是否自动开始生成** | 点击“AI 提炼为摘录卡”后，是否立即自动调用模型生成初稿？ | **自动开始生成**（免去二次点击；若需换模式/加侧重/重识别，可在弹窗内切换后点“重新生成”） | 保持现行手动点“生成提炼稿”（方便先勾重识别或选模式，但多一次点击） |
| **D6：推荐标签默认选中态** | Prompt v3 返回 `suggestedTags`（最多 3 个）时，在预览弹窗中默认勾选还是默认不选？ | **默认展示但不强制全选（或仅自动勾选，一键点击即可取消）**——推荐默认勾选、写入前可见可控 | 默认不勾选，需用户手动点选才加入 `tags` |

---

## 5. 分批实施路线图与文件改动清单

按风险最低、收益最快的顺序拆分为 **4 个独立可验收 Batch**，每批完成后独立跑单测 + 类型检查 + 验收：

### Batch 1：划词净化、公式高保真复制与跨块 `blockIds` 恢复（基础止血，全链路受益）
- **核心改动**：
  1. `src/index.css`：新增 `[data-pq-selection-ignore="true"]` 样式规则。
  2. `src/features/blocks/blockViewerContent.tsx`：
     - 为全部 10 类非正文控件标注 `data-pq-selection-ignore="true"` 与 `select-none`；
     - 为 `EquationContent` 挂载 `data-pq-math="display"` 与 `data-pq-latex={normalizedLatex}`，按决策 D2 优化复制按钮。
  3. `src/features/blocks/blockSelectionSerializer.ts`（新建）：
     - 实现 `serializeBlockSelectionRange()`（忽略控件、完整扩展 `.katex` 边界、提取 LaTeX 源码还原 `$...$` / `$$...$$`、表格还原 GFM Markdown、块边界保留换行）与 `collectSelectedBlockIds()`。
  4. `src/utils/text.ts` & `src/features/reader/documentReaderShared.ts`：
     - 新增 `normalizeStructuredSelectionText()`（保真换行与公式，支持独立 `maxLength`），保留原 `normalizeSelectionText()` 供 PDF.js 纯文本层使用。
  5. `src/features/blocks/BlockViewer.tsx` & `src/types/reader.ts` & `src/features/reader/hooks/useReaderAnnotations.ts`：
     - 选区检测收窄至正文 `<article data-block-viewer-content>`；
     - 用 `serializeBlockSelectionRange` 替代裸 `selection.toString()`；
     - 在正文容器绑定 `onCopy` 拦截器；
     - 透传 `blockIds[]` 与 `pageRange` 到 `SelectedExcerpt`。
- **验收目标**：
  - 跨 3 个块（含正文 + 行内公式 + 独立公式 + 表格）划词，摘录内容**零控件文字**、公式为合法 `$...$` / `$$...$$`、`blockId` 与 `blockIds[]` 非空；
  - `Ctrl+C` 复制含公式段落粘贴到任意文本编辑器，无双重乱码且保留标准 LaTeX。

### Batch 2：多选块（Multi-Block Selection）与块级提炼/动作条工作流
- **核心改动**：
  1. `src/features/blocks/blockSourceExtractor.ts`（新建）：
     - 统一块真源提取（复用/整合 `resolveOriginalText`、`htmlTableToMarkdown`、`renderListMarkdownContent`、`formatTranslatedTableContentAsMarkdown`），输出 `StructuredExcerptBlock[]`、`sectionPath[]`、`pageRange` 与合并 Markdown。
  2. `src/features/blocks/MultiBlockSelectionBar.tsx`（新建）：
     - 底部悬浮多选动作条（已选块计数/展开清单/双语来源切换 + 提炼/追加/加笔记/加问答/复制 Markdown/退出）。
  3. `src/features/blocks/BlockViewer.tsx` & `src/features/blocks/blockViewerContent.tsx`：
     - 顶部工具栏新增“多选块”切换按钮；支持 `Ctrl/Cmd+单击`、`Shift+区间连选`、`Esc` 退出；
     - 右键菜单新增 `AI 提炼此块为摘录卡`、`AI 提炼并追加到当前摘录卡`、`从此块开始多选提炼`；
     - `BlockItem` 渲染左侧勾选框与序号徽标，并保持 `areBlockItemPropsEqual` 标量比较不劣化滚动性能。
  4. `src/features/reader/ReaderWorkspace.tsx`、`src/features/reader/DocumentReaderTab.tsx`、`src/features/reader/hooks/useReaderNotes.ts`、`src/features/reader/hooks/useReaderAnnotations.ts`：
     - 接线多选块动作到“提炼摘录卡 / 追加 / 合并加笔记 / 加入问答”。
  5. `src/types/notes.ts`、`src/features/notes/noteUtils.ts`、`src/features/notes/noteDistill.ts`、`src/features/notes/editor/extensions.tsx`：
     - 扩展 `NoteAnchor`（`blockIds?`、`pageEndIndex?`）；
     - 增强 `NoteAnchorBlockView` 支持多块标签（`P3–P4 · 3块`）与长原文折叠/展开。
- **验收目标**：
  - 可跨页（越过虚拟滚动窗口）连续或离散多选 5 个块，一键提炼成 1 张摘录卡、合并加入笔记、加入问答或复制干净 Markdown；
  - 点击卡片锚点可正常跳回原文献首块并高亮。

### Batch 3：提炼 Prompt v3 与后端容错解析强化
- **核心改动**：
  1. `src/shared/promptVersions.cjs`：`noteDistill` 升级为 `note-distill-prompt-v3`。
  2. `electron/backend/prompts/jsonHelpers.cjs`：扩展 `hasControlCharLatexCorruption` 覆盖 `\t` / `\r` 误吞 LaTeX 命令的场景，并补单测。
  3. `electron/backend/prompts/noteDistillPrompt.cjs`：
     - 重写 `buildNoteDistillPrompt()` 支持 `distillMode`、`hasSectionPath`、`isMultiBlock`、`isAppend`、类型自适应骨架、长度校准、Tiptap 数学语法契约；
     - 扩展 `parseNoteDistillResponse()` 容错解析 `kind` 与 `suggestedTags`（上限 3 个，清洗去重）。
  4. `electron/backend/aiCommands.cjs` & `src/services/noteDistill.ts`：
     - 扩展 `notes_distill_excerpt_openai_compatible` 入参支持 `blocks[]`、`sectionPath`、`distillMode`、`userFocus`、`appendContext`（旧仅传 `text` 时自动平滑兼容），保持 `120_000ms` 超时与 `responseFormat: { type: 'json_object' }`。
- **验收目标**：
  - 单测覆盖：公式块、表格块、多块联合、短文本防扩写、追加模式、含 `\theta`/`\rho`/`\frac` 单反斜杠 JSON 容错、旧版 `{ title, text }` 返回兼容。

### Batch 4：提炼预览面板（`NoteDistillPreviewPanel`）体验重构与闭环收尾
- **核心改动**：
  1. `src/features/notes/noteDistillPreview.ts`：扩展状态字段（`distillMode`、`userFocus`、`suggestedTags`、`selectedTags`、`kind`、多块中单块视觉重识别覆盖映射）。
  2. `src/features/notes/NoteDistillPreviewPanel.tsx`：
     - 按决策 D5 实现打开后自动生成；
     - 新增模式选择芯片 + 侧重输入框；
     - 左侧支持多块清单浏览、取消单块与针对具体公式/表格块触发视觉重识别；
     - 右侧新增“编辑源码 / 渲染预览”切换（实时渲染 KaTeX 公式与表格）；
     - 展示可勾选的 `suggestedTags`；
     - 移除重复的“直接保存”按钮，收敛底部操作区。
  3. `src/features/reader/hooks/useReaderNotes.ts`：
     - 传入 `sectionPath`、`blocks`、`distillMode`、`userFocus`、`appendContext`；
     - 将用户确认勾选的 `selectedTags` 合并写入摘录卡 `tags`。
- **验收目标**：
  - 从“多选块 → 自动生成提炼稿 → 切换公式解析模式重生成 → 渲染预览核对公式 → 勾选标签 → 确认写入笔记”端到端流畅闭环；
  - 写入 Tiptap 笔记编辑器后，行内公式、块级公式、表格、加粗要点与头部可折叠原文快照全部正确渲染且可持久化重开不失真。

---

## 6. 验证与回归测试矩阵

| 层级 | 测试项 | 覆盖重点与通过标准 |
| :--- | :--- | :--- |
| **单元测试（Vitest / Node）** | `blockSelectionSerializer.test.ts` | ① 跨块包含 `data-block-action-bar`、`data-block-meta-badge`、`复制 LaTeX`、双语 `译文` 标签时输出 **0 脏词**；<br>② 行内 `.katex` 还原为 `$...$`、独立 `.katex-display` 还原为 `$$\n...\n$$`、无双重文本；<br>③ 选区起止点落在公式内部时自动补全完整公式；<br>④ 含 `<table>` 还原为 GFM Markdown；<br>⑤ 跨 3 块正确返回有序 `blockIds[]` |
| **单元测试** | `blockSourceExtractor.test.ts` | ① 乱序点击多块后仍按文档阅读顺序输出；<br>② 覆盖编辑 `blockOverrides` 优先于原始 MinerU；<br>③ 公式/表格/列表/标题/图片/算法 6 类块真源格式正确；<br>④ 自动推导最近上级 `sectionPath`；<br>⑤ 双语模式下原文/译文切换正确 |
| **单元测试** | `noteDistillPrompt.test.cjs` & `jsonHelpers.test.cjs` | ① `note-distill-prompt-v3` 各模式提示词生成与向后兼容旧 `excerpt` 入参；<br>② `parseNoteDistillResponse` 容错解析 `kind`、`suggestedTags` 及缺失字段降级；<br>③ `repairJsonLatexBackslashes` 修复单反斜杠 `\theta`、`\times`、`\rho`、`\right`、`\frac`、`\beta` 而不破坏正文 `\n` 换行；<br>④ 提炼输出经 `parseMarkdownToTiptap()` 转换后 `inlineMath`/`blockMath`/`table` 节点数与预期一致 |
| **类型与构建检查** | `npm run typecheck` / `npm test` | 零 TypeScript 错误、既有全量测试零回归 |
| **Electron 桌面实机验收** | 选一篇含密集公式 + 表格 + 跨页段落的真实英文论文 PDF | ① 鼠标跨 3 个块（含公式）拖选 → 划词浮层原文无按钮字样、公式正常渲染、点击“加入笔记”锚点可回跳；<br>② 拖选含公式段落按 `Ctrl+C` → 粘贴到外部文本框验证为标准 Markdown + LaTeX；<br>③ 开启多选块，跨 2 页选中“段落 + 公式 + 符号说明 + 表格”（含滚出虚拟窗口的块）→ 底部动作条点击“AI 提炼为摘录卡” → 预览面板核对 KaTeX 渲染 → 写入笔记 → 关闭重开验证公式与锚点跳转正常；<br>④ 同一张摘录卡再多选 2 块点击“追加到当前卡” → 确认新增内容无重复开场白且位于 `💭 我的想法：` 之前 |

---

## 7. 边界风险与约束核查

1. **虚拟滚动与多选一致性**：
   - 跨多页多选块时，状态只存 `blockId` 集合，真源提取直接查完整 `visibleBlocks`（而非局部窗口 `windowedVisibleBlocks`），彻底规避虚拟滚动卸载导致选区丢失。
2. **选区拦截副作用控制**：
   - `onCopy` 拦截器**仅在 `BlockViewer` 正文容器内且确实命中公式/多块/忽略控件时**调用 `preventDefault()`，绝不干扰弹窗 `<input>`、`<textarea>`、侧边栏编辑器或系统快捷键的正常复制行为。
3. **长上下文 Token 与超长保护**：
   - 多选块真源提取设置明确上限（默认 `12_000` 字符或最多 15 块，可在预览页提示超出部分），避免用户误全选整篇论文导致提炼请求超时或超上下文窗口。
4. **模型兼容与回退**：
   - `notes_distill_excerpt_openai_compatible` 仍沿用现有 `openAiChat` 路径与 `parseNoteDistillResponse` 容错回退，对不支持 `json_object` 或偶尔吐出裸 Markdown 的第三方网关保持平滑降级，绝不把损坏 JSON 写入用户笔记。
5. **代码修改范围控制**：
   - 所有改动限定在阅读器块视图、选区序列化、笔记摘录提炼与对应单测范围内，不触碰 PDF 渲染主循环、RAG 索引管线和无关组件。
