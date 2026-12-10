# 阅读器选块、划选复制与摘录提炼内容长度限制根因分析与修复计划

- 日期：2026-12-10
- 状态：**已实施（v0.6.2，已采用默认决策 D1–D5，Batch 1–4 全部完成并通过全量校验）**
- 代码基线：`main` `aecf2f5`（`v0.6.1`；继承并演进 `docs/plans/2026-12-08-reader-selection-formula-copy-and-excerpt-distill-plan.md`）
- 关联代码：
  - 选块真源提取与多选动作条：`src/features/blocks/blockSourceExtractor.ts`、`src/features/blocks/MultiBlockSelectionBar.tsx`、`src/features/blocks/BlockViewer.tsx`、`src/features/blocks/blockViewerWindow.ts`、`src/utils/virtualWindow.ts`
  - 划选捕获、复制序列化与标准化：`src/features/blocks/blockSelectionSerializer.ts`、`src/features/reader/documentReaderShared.ts`、`src/utils/text.ts`、`src/features/reader/hooks/useReaderAnnotations.ts`、`src/features/reader/hooks/useReaderDocument.ts`、`src/features/reader/readerSelectionQuickActions.tsx`、`src/features/pdf/pdfPageDomUtils.ts`
  - 提炼预览、后端提炼接口与 Prompt：`src/features/notes/NoteDistillPreviewPanel.tsx`、`src/features/notes/noteDistillPreview.ts`、`src/features/reader/hooks/useReaderNotes.ts`、`src/services/noteDistill.ts`、`electron/backend/aiCommands.cjs`、`electron/backend/prompts/noteDistillPrompt.cjs`、`electron/backend/prompts/summaryPrompt.cjs`、`electron/backend/utils.cjs`
  - 摘录卡落盘与长原文渲染：`electron/backend/noteStore.cjs`、`electron/backend/noteVault.cjs`、`src/features/notes/editor/extensions.tsx`

---

## 0. 问题现象与执行摘要

用户在阅读器中选择较长内容进行**提炼笔记（摘录卡）**、**选块操作**或**划选复制**时，无论走哪条入口都会遇到“内容不全 / 被截断”的问题。

经逐行核查全链路源码，该现象并非单一阈值过小，而是**前端硬编码截断 + 虚拟滚动 DOM 卸载 + 后端双倍载荷冗余与缺少动态上下文分批归约**四层问题叠加所致：

| 入口场景 | 当前实际表现 | 根因（精确位置） |
| :--- | :--- | :--- |
| **1. 正文「多选块」提炼 / 复制 / 加笔记** | 超过 **15 块**或 **12,000 字符**直接丢弃后续块；连纯本地的「复制 Markdown」「合并加入笔记」也一并截断；单块超过 12,000 字符时甚至整批为空、按钮全灰 | `src/features/blocks/blockSourceExtractor.ts:91-92, 110-125`；`src/features/blocks/BlockViewer.tsx:390-392`；`src/features/blocks/MultiBlockSelectionBar.tsx:40, 105-109` |
| **2. 左侧 PDF 划词提炼 / 加笔记** | 超过 **2,000 字符**（英文约 300 词 / 半页）在捕获瞬间被**静默截断**，界面无任何提示 | `src/features/reader/documentReaderShared.ts:124-126`；`src/features/reader/hooks/useReaderAnnotations.ts:33-35` |
| **3. 纯 PDF 模式点击段落提炼 / 加笔记** | 单块超过 **4,000 字符**（如大型表格或长段）被**静默截断** | `src/features/reader/hooks/useReaderDocument.ts:1371` |
| **4. 右侧正文划选提炼 / 整块加入笔记** | 超过 **12,000 字符**被**静默截断**，无任何提示 | `src/features/reader/documentReaderShared.ts:128-130`；`src/utils/text.ts:83-93`；`src/features/reader/hooks/useReaderNotes.ts:607` |
| **5. 正文长距离拖选 + `Ctrl+C` 复制 / 划选提炼** | 跨 1–2 屏向下拖选时，前段内容莫名消失、复制或提炼只有最后几段 | `src/features/blocks/BlockViewer.tsx:423-459, 1636-1693` 与 `blockViewerWindow.ts:2`（`BLOCK_WINDOW_OVERSCAN = 8`）虚拟滚动卸载起始块 DOM，导致浏览器原生 `Selection` 断裂 |
| **6. 后端 AI 提炼调用** | 多块输入把 `blocks` 和 `excerpt` **重复发了两遍**（Token 消耗直接翻倍）；未读取模型 `contextWindow` 做预算，更无超长自动分段归约；输出因 `max_tokens` 被截断时仅报“非有效 JSON” | `electron/backend/aiCommands.cjs:682-708`；`electron/backend/prompts/noteDistillPrompt.cjs:49, 74-76` |
| **7. 多块锚点持久化（附带隐患）** | 落盘重载后 `anchors[].blockIds` 与 `pageEndIndex` 被标准化函数剥离 | `electron/backend/noteStore.cjs:347-396` |

### 总体解决思路

确立核心架构原则：**「采选 / 复制 / 原文快照」与「模型提炼单次上下文预算」彻底解耦**。

1. **采集与复制层无低门槛硬截断**：取消选区、多选块复制 Markdown、合并加入笔记、单块提取的低字符/低块数硬切，修复单块超限变空 Bug；将“划词自动翻译防烧 Token”从选区捕获剥离为独立的自动翻译阈值。
2. **修复跨屏划选 DOM 卸载断选**：在 `BlockViewer` 拖选与活跃选区期间引入**选区锚点虚拟窗口包络（Selection-Anchored Window Pinning）**，防止起始块被虚拟列表卸载；同时为超长跨页选材补齐“按章节全选 / 按页全选”多选快捷入口。
3. **后端提炼去冗余 + 动态窗口感知 + 自动分段归约（Map-Reduce）**：消除 `blocks` 与 `excerpt` 双份重复发送（立省 50% 输入 Token）；基于模型真实 `contextWindow` / `maxOutputTokens` 动态计算预算；超单次预算时按块/段落完整边界自动执行 **Map-Reduce 分段提炼再整合**，并识别 `finish_reason === 'length'` 给出明确提示。
4. **长原文快照存储与渲染稳态化**：补齐 `noteStore.cjs` 对 `blockIds`/`pageEndIndex` 的持久化保留，优化超长原文在预览弹窗和 Tiptap 锚点卡片展开态下的滚动与性能表现。

---

## 1. 现状根因逐项诊断（基于源码核查）

### 1.1 选块路径截断（15 块 / 12,000 字符一刀切 + 单块超限置灰 Bug）

- **代码证据**：`src/features/blocks/blockSourceExtractor.ts:91-92, 110-125`
  ```ts
  const maxChars = Math.max(0, Math.floor(options.maxChars ?? 12_000));
  const maxBlocks = Math.max(0, Math.floor(options.maxBlocks ?? 15));
  ...
  for (const block of selected.slice(0, maxBlocks)) {
    ...
    if (chars + separator + text.length > maxChars) {
      charsExceeded = true;
      break;
    }
    chars += separator + text.length;
    structuredBlocks.push(...);
  }
  ```
- **问题分析**：
  1. `BlockViewer.tsx:390-392` 直接使用默认值调用 `extractStructuredBlocksPayload`，导致任意多选场景被锁死在 **15 块 / 12,000 字符**。
  2. `MultiBlockSelectionBar.tsx` 将**所有动作**全部绑定在同一份已截断的 `payload` 上：
     - `copyMarkdown()`（第 40 行）写入 `payload.text`——本地剪贴板复制完全不经 AI，却同样只复制前 15 块 / 12,000 字符；
     - `onAddToNote`（第 107 行）与 `onAddToQa`（第 108 行）同样丢失后续块，破坏“原文快照保真”红线。
  3. **零结果边界 Bug**：如果用户选中的第一个块自身超过 `12,000` 字符（例如长附录表格或长多行推导块），循环第 1 次就满足 `0 + 0 + text.length > 12_000` 并直接 `break`，结果 `structuredBlocks = []`、`payload.text = ''`，`MultiBlockSelectionBar.tsx:35` 的 `disabled = !payload.text.trim()` 把包括「复制 Markdown」在内的全部按钮禁用。
  4. **纯 PDF 视图点击单块截断**：`src/features/reader/hooks/useReaderDocument.ts:1371` 中 `handlePdfBlockSelect` 使用 `extractTranslatableMarkdownFromMineruBlock(contentBlock).trim().slice(0, 4_000)`，在纯 PDF 视图下点选长块也会丢失 4,000 字符之后的全部内容。

### 1.2 划选路径静默硬截断（2,000 / 12,000 字符无提示丢尾）

- **代码证据**：
  - `src/features/reader/documentReaderShared.ts:124-130`
    ```ts
    export function normalizeSelectedText(text: string): string {
      return normalizeTextSelection(text).slice(0, 2_000);
    }

    export function normalizeStructuredSelectedText(text: string, maxLength = 12_000): string {
      return normalizeStructuredSelectionText(text, { maxLength });
    }
    ```
  - `src/features/reader/hooks/useReaderAnnotations.ts:33-35`：
    - `source === 'pdf'` 走 `normalizeSelectedText` → **硬截断 2,000 字符**；
    - `source === 'blocks'` 走 `normalizeStructuredSelectedText` → **硬截断 12,000 字符**。
  - `src/features/reader/hooks/useReaderNotes.ts:607`：右键「整块加入笔记」同样走 `normalizeStructuredSelectedText`（默认 12,000 字符）。
- **问题分析**：
  - 论文双栏半页英文文本轻松超过 2,000 字符；用户左侧划词后，`SelectionQuickActions`（`readerSelectionQuickActions.tsx:382`）原文预览区又被 `max-h-20 overflow-hidden` 裁切到约 3 行，**用户完全察觉不到尾部已被静默砍掉**，直到打开提炼预览或写入笔记后才发现内容残缺。
  - `normalizeSelectedText` 当初设置 2,000 字符主要是为了限制划词自动翻译的请求体，却错误地把限制写在了“选区捕获源头”，连带伤害了提炼笔记、加入笔记、加入问答。

### 1.3 虚拟滚动卸载导致跨屏划选与 `Ctrl+C` 复制天然不全

- **代码证据**：
  - `src/features/blocks/BlockViewer.tsx:423-459` 与 `src/features/blocks/blockViewerWindow.ts:2`（`BLOCK_WINDOW_OVERSCAN = 8`）：正文阅读器采用虚拟列表，DOM 中仅挂载 `visibleBlocks.slice(blockWindow.startIndex, blockWindow.endIndex)`。
  - `src/features/blocks/BlockViewer.tsx:1645`（`onCopy={handleMathAwareCopy}`）与 `164-225`（`getScopedSelectionPayload`）均读取浏览器当前的 `window.getSelection().getRangeAt(0)`。
- **物理机理**：
  - 当用户在右侧正文视图按住鼠标从第 10 块拖选并向下滚动到第 30 块时，`onScroll` 触发 `updateListWindow()`，将第 10–15 块从 DOM 中卸载；
  - 浏览器检测到 `Selection` 的 `anchorNode` 脱离文档树，选区起点被迫跳变或折叠到当前窗口顶部存活节点；
  - 结果无论是按 **`Ctrl+C` 复制**还是松手点**提炼笔记**，实际拿到的只是最后挂载的那一小段，前面滚出屏幕的内容彻底丢失。
  - 同理，左侧 PDF.js 视图在跨多页连续拖选时，非缓冲页的 `textLayer` 若尚未构建或已被回收，也会发生跨页断选。

### 1.4 后端提炼链路双倍冗余、缺少上下文预算与分段归约

- **代码证据**：
  - `electron/backend/aiCommands.cjs:682-707`：
    ```js
    const excerpt = text || blocks.map((block) => block.text).join('\n\n');
    ...
    content: JSON.stringify({
      paperTitle: ...,
      pageLabel: ...,
      sectionPath,
      distillMode,
      userFocus,
      appendContext,
      blocks,
      excerpt, // <--- 与 blocks 完全重复！
    }),
    ```
  - `electron/backend/prompts/noteDistillPrompt.cjs:74-76`：`notePolishText` 硬切 `60_000` 字符；`aiCommands.cjs:678` 将 `appendContext.existingSummary` 截断为 `6_000` 字符。
  - `electron/backend/prompts/noteDistillPrompt.cjs:49`：只约束了短文本（`<150 words`）保持 2–4 行，缺少对长多块/整节输入的完整覆盖约束。
- **问题分析**：
  1. **输入载荷翻倍**：当多选块传入 `blocks[]` 时，`aiCommands.cjs` 同时发送 `blocks` 和拼接后的 `excerpt`，实际消耗 **2× Input Tokens**。
  2. **缺乏动态预算与自动分段（Map-Reduce）**：对比同仓库 `summaryPrompt.cjs:116-230` 已经读取 `options.contextWindow` 与 `options.maxOutputTokens` 并使用 `estimateTextTokens()` 计算预算，`notes_distill_excerpt_openai_compatible` 未接入任何上下文预算管理。面对整节/跨多页长选区，单次调用要么被前端硬切，要么超出小窗口模型上限报错，要么模型在长上下文中遗漏后半段细节。
  3. **输出截断错误不透明**：调用 `openAiChat` 时未检查返回的 `finish_reason === 'length'`（Responses API 为 `incomplete_details.reason === 'max_output_tokens'`）。当输入较长、输出较丰富而触发模型 `max_tokens` 截断时，JSON 半截断开，`parseNoteDistillResponse` 只会抛出笼统的 `NOTE_DISTILL_INVALID_JSON`，无法告知用户是“输出长度超限”。

### 1.5 附带核查：持久化层的隐性字段丢失

- `electron/backend/noteStore.cjs:347-396`：`normalizeAnchors()` 不会截断 `anchor.excerpt`（SQLite `TEXT` 列可安全存放大文本），但当前返回的标准化锚点对象**遗漏了 `blockIds` 和 `pageEndIndex` 字段**。多块摘录卡保存并重新加载后，`note.anchors[]` 会丢掉多块 ID 列表与结束页索引，仅剩首块 `blockId` 与 `contentJson` 中的副本。应在本次计划中顺带修复。

---

## 2. 总体架构与四层解决方案

```mermaid
flowchart TD
  subgraph CAPTURE["层 1 & 层 2：无低门槛截断采集 + 不断选跨屏划选"]
    A1["左侧 PDF 划词 / 点击段落\n去除 2k / 4k 静默截断\n自动翻译独立设 3k 自动阈值"]
    A2["右侧正文跨屏划选 / Ctrl+C\nSelection-Anchored 虚拟窗口包络\n起始锚点块在拖选/选区存活期不卸载"]
    A3["右侧多选块（含章节/单页一键全选）\n默认无块数与字符硬上限\n单块超大绝不置空"]
  end

  subgraph LOCAL["本地直通路径（零截断）"]
    L1["复制 Markdown / Ctrl+C\n100% 完整真源"]
    L2["合并加入笔记 / 原文锚点快照\n100% 完整原文 + 保留 blockIds[]"]
    L3["加入侧边问答\n完整带入（问答层自管上下文）"]
  end

  subgraph DISTILL["层 3：后端动态预算与 Map-Reduce 提炼"]
    D0["去冗余序列化\n有 blocks 时不再重复发 excerpt（省 50% Token）"]
    D1{"estimateTextTokens(payload)\n≤ inputTokenBudget ?"}
    D2["路径 A：单次直出提炼\n(note-distill-prompt-v3 增强长文覆盖规则)"]
    D3["路径 B：自动分段归约 (Map-Reduce)\n1) 按块/段落/公式完整边界切 K 批\n2) Map 逐批提炼保真要点与公式\n3) Reduce 融合去重生成最终摘录卡 JSON"]
    D4["检测 finish_reason === length\n输出截断显式返回 NOTE_DISTILL_OUTPUT_TRUNCATED"]
  end

  subgraph STORE["层 4：存储与渲染稳态化"]
    S1["noteStore.cjs 保留 blockIds / pageEndIndex"]
    S2["NoteDistillPreviewPanel 展示块数/字数与分段提炼状态"]
    S3["NoteAnchorBlockView 长原文折叠 + 展开限高滚动"]
  end

  A1 --> L2
  A1 --> D0
  A2 --> L1
  A2 --> L2
  A2 --> D0
  A3 --> L1
  A3 --> L2
  A3 --> L3
  A3 --> D0

  D0 --> D1
  D1 -->|"是"| D2
  D1 -->|"否"| D3
  D2 --> D4
  D3 --> D4
  D4 --> S2
  S2 -->|"确认写入"| S1
  S1 --> S3
```

---

## 3. 核心模块详细设计

### 3.1 层 1：解耦全量采集与提炼限制（全面消除静默截断）

1. **`src/features/blocks/blockSourceExtractor.ts`**：
   - 将 `extractStructuredBlocksPayload()` 默认值改为无硬截断：
     - `maxBlocks` 默认 `Infinity`（仍支持显式传参，供测试或特殊调用方使用）；
     - `maxChars` 默认 `Infinity`（为防极端异常内存占用，可在调用约定中设防御上限如 `500_000`，正常单篇论文全文通常在 30k–150k 字符以内，均可完整提取）。
   - 修复“首块即超 `maxChars` 导致 `structuredBlocks` 为空”的边界缺陷：当显式传入 `maxChars` 且 `structuredBlocks.length === 0` 时，保留首个块的安全切片（保护 `$$...$$` / `$...$` 不被拦腰截断，复用 `normalizeStructuredSelectionText` 的公式边界保护逻辑）并标记 `truncated: true`。
   - 新增统计字段 `totalChars: number`（实际选中完整文本字符数），供底部动作条与预览弹窗直接显示规模。

2. **`src/features/blocks/MultiBlockSelectionBar.tsx`**：
   - 摘要区显示精确规模：`已选 N 块 · P3–P6 · 18.4k 字符`（小于 1,000 显示精确字符数）。
   - 移除原先的硬阻断告警（`超过 15 块或 12,000 字符上限，本次仅使用前 N 个完整块`）。
   - 改为分级温和提示（仅信息提示，**绝不截断复制/加笔记/提炼**）：
     - 仅当 `payload.truncated === true`（极端防 OOM 边界或显式限流）时才显示截断提示；
     - 当选中文本较长（例如 `> 20_000` 字符）时，展示中性提示：`内容较长，AI 提炼将自动分段整合；复制与加入笔记均保留完整内容。`

3. **`src/features/reader/documentReaderShared.ts`、`useReaderAnnotations.ts`、`useReaderDocument.ts`**：
   - `normalizeSelectedText(text: string, options?: { maxLength?: number })`：去掉硬编码 `.slice(0, 2_000)`，默认不截断（仅清理控制字符和 PDF 粘连空格）。
   - `normalizeStructuredSelectedText(text: string, maxLength?: number)`：将默认值从 `12_000` 改为 `undefined`（默认不截断）。
   - `useReaderDocument.ts:1371`：`handlePdfBlockSelect` 去掉 `.slice(0, 4_000)`，保留整块完整 Markdown。
   - **独立的划词自动翻译保护**（`useReaderAnnotations.ts:303-328` & `readerSelectionQuickActions.tsx`）：
     - 新增常量 `AUTO_TRANSLATE_SELECTION_MAX_CHARS = 3_000`；
     - 当 `selectedExcerpt.text.length > AUTO_TRANSLATE_SELECTION_MAX_CHARS` 时，`effect_269` 不再自动触发划词翻译，而是在 `SelectionQuickActions` 译文区提示：`选中内容较长（已选 X 字符），已跳过自动翻译；可点击“立即翻译”手动翻译，或直接提炼/加入笔记。`
     - 在 `SelectionQuickActions` 头部徽标旁显示 `X 字符`（跨块时显示 `N 块 · X 字符`），让用户所见即所得确认选区完整性。

### 3.2 层 2：根治虚拟滚动与跨屏划选复制不全

1. **`BlockViewer.tsx` 选区锚点虚拟窗口包络（Selection-Anchored Window Pinning）**：
   - 新增状态/Ref：
     - `selectionAnchorBlockIndexRef: RefObject<number | null>`：在 `contentRef` 的 `pointerdown` / `mousedown` 命中 `[data-block-id]` 时记录当前块的 `visibleBlocks` 索引；
     - `isPointerSelectingRef: RefObject<boolean>`：从正文内按下到 `mouseup` 期间为 `true`；
     - `activeSelectionBlockRangeRef: RefObject<{ minIndex: number; maxIndex: number } | null>`：在 `selectionchange` 时若活跃非折叠选区属于 `contentRef`，持续追踪已覆盖的最小/最大块索引；当选区折叠或离开 `contentRef` 时清空。
   - 在 `resolveVirtualWindow` 计算完成后、调用 `setBlockWindow` 前，引入纯函数 `expandVirtualWindowForSelection(window, anchorRange, totalCount, maxPinnedSpan = 120)`（可放在 `src/features/blocks/blockViewerWindow.ts` 独立单测）：
     - 若存在活跃拖选锚点或活跃选区范围，将窗口单向包络扩展至包含 `[anchorIndex - 2, anchorIndex + 2]` 与当前视口范围的并集；
     - 同步重算 `paddingStart` 与 `paddingEnd`，保持滚动条总高度与滚动位置**零跳动**；
     - 设置安全上限 `maxPinnedSpan = 120` 块（约 15–25 页，足够覆盖绝大多数连续划选复制需求，同时避免在 500 页长书里误拖整本造成卡顿）；若用户拖选超过上限，不崩溃，并弹出轻量提示引导改用「多选块 + Shift 连选」获取全文无损选材。
   - 选区清空后（`mouseup` 后若选区折叠，或点击空白清除选区），下一帧自动收回正常虚拟窗口，常态渲染性能零退化。

2. **多选块快捷选区增强（面向超长/整章选材的一等公民交互）**：
   - 在 `BlockViewer.tsx` 右键菜单中，当右键目标块为 `title`（标题块）时，新增 **`选中本节全部块`**（自动向下选中直到下一个同级或更高级标题块之前的所有块，进入多选模式）；
   - 在 `BlockViewer.tsx` 顶部多选工具区或右键菜单补充 **`选中当前页全部块`**；
   - 结合既有 `Ctrl/Cmd + 单击` 与 `Shift + 连选`，用户选 1 节、选 5 页、选 50 块只需 1–2 次点击，且 100% 免疫虚拟滚动与 PDF 文本层回收。

3. **PDF 侧跨页长划选提示兜底**：
   - 在 `src/features/pdf/pdfPageDomUtils.ts` 的 `getScopedSelectionPayload()` 中，额外检查 `range.startContainer` 与 `range.endContainer` 所在的 `.page[data-page-number]`；
   - 若跨越多页且中间存在尚未挂载 `.textLayer > span` 的页面，在返回的 `TextSelectionPayload` 上标注 `incompleteCrossPageTextLayer?: boolean`，在 `SelectionQuickActions` 中提示：`跨多页划选可能受未渲染页面影响，建议在右侧使用「多选块（Shift 连选）」获取完整无损内容。`

### 3.3 层 3：后端提炼去冗余、动态上下文预算与自动分段归约（Map-Reduce）

1. **消除 2× 载荷重复（`electron/backend/aiCommands.cjs:682-706`）**：
   - 构建 `user` JSON payload 时：
     - 若 `blocks.length > 0`：仅发送 `blocks`（**不再同时发送重复的 `excerpt` 字段**）；
     - 若 `blocks.length === 0`：发送 `excerpt`（不发空 `blocks: []`）。
   - 同步更新 `noteDistillPrompt.cjs` 说明输入可能为 `blocks` 或 `excerpt` 其一，并保留对旧调用格式的兼容。

2. **抽离共享 Token 预算工具（`electron/backend/prompts/tokenBudget.cjs`）**：
   - 将 `summaryPrompt.cjs:19-30` 的 `estimateTextTokens()` 抽离为公共模块，供 `summaryPrompt.cjs` 与 `noteDistillPrompt.cjs` / `aiCommands.cjs` 复用。
   - 新增 `resolveDistillTokenBudget(options)`：
     - `contextWindow`：优先读 `options.contextWindow`（>0），默认兜底 `32_000`；
     - `maxOutputTokens`：优先读 `options.maxOutputTokens`（>0），未配置时默认预留 `Math.min(4_096, Math.floor(contextWindow * 0.25))`；
     - `inputTokenBudget = Math.max(2_500, Math.floor((contextWindow - reservedOutputTokens - DISTILL_SYSTEM_OVERHEAD_TOKENS) * 0.82))`；
     - 对 `appendContext.existingSummary` 也按剩余预算自适应裁剪（如不超过 `Math.min(2_500 tokens, inputTokenBudget * 0.2)`），避免追加上下文挤压新选区空间。

3. **去除固定 60,000 字符硬切，实现智能切块 + Map-Reduce 分段提炼**：
   - 将 `noteDistillPrompt.cjs:75` 的 `notePolishText()` 上限改为防御级上限（如 `500_000` 字符，不再在 60,000 字符静默切断输入）。
   - 新建纯逻辑切分模块 **`electron/backend/prompts/noteDistillChunking.cjs`**：
     - **结构化多块切分**：严格按 `block` 原子边界贪心装箱，每批总估算 tokens ≤ `chunkTokenBudget`（如 `inputTokenBudget * 0.72`）；若单个巨型块超过 `chunkTokenBudget`，按段落双换行 / 句子边界切分，并保护 `$$...$$` 公式与 GFM 表格行不被切碎。
     - **纯文本划选切分**：同样按 `\n\n` → `\n` → 句末标点分级切分，保护 `$$...$$` / `$...$` 完整边界。
   - **执行策略（`electron/backend/aiCommands.cjs`）**：
     - **单批（`chunks.length === 1`）**：走现有单次 `openAiChat` 直出路径，响应最快、零多余开销。
     - **多批（`chunks.length > 1`，自动 Map-Reduce）**：
       1. **Map 阶段**：串行或低并发（并发度 2，兼顾速度与限流安全）调用 `buildNoteDistillMapPrompt()`，将每批（带 `batchIndex / totalBatches`、`sectionPath`、`distillMode`、`userFocus`）提炼为高保真中间要点 Markdown（要求保留所有核心公式 LaTeX、关键定量数值、变量定义与结论）；
       2. **Reduce 阶段**：将全部 Map 中间稿拼接，连同 `paperTitle`、`pageLabel`、`sectionPath`、`distillMode`、`userFocus`、`appendContext`，调用 `buildNoteDistillReducePrompt()` 输出最终标准 JSON（`{ title, kind, text, suggestedTags }`）；若极端情况下中间稿总和仍超过单次预算，递归执行一轮归约（最多 2 层，防止无限循环）。
       3. **超时与取消**：每轮请求独立 `120_000ms` 超时（避免整次 Map-Reduce 共享同一个 120s 定时器导致中途超时），并支持后续扩展取消信号。
     - 返回结构向后兼容扩展：
       ```ts
       export interface NoteDistillResult {
         title: string;
         text: string;
         kind?: string;
         suggestedTags?: string[];
         meta?: {
           chunked: boolean;
           chunkCount: number;
           inputChars: number;
           estimatedInputTokens: number;
         };
       }
       ```

4. **Prompt 长内容覆盖增强 & 输出截断显式诊断**：
   - 更新 `electron/backend/prompts/noteDistillPrompt.cjs`（可升级版本标识或在 v3 内增量完善，详见决策 D4）：
     - 保留短输入（`<150 words / <250 字`）简明规则；
     - 新增中长输入规则（如多块或 `>2,000` 字符）：按逻辑子主题使用 `###` 小节或分组要点展开，**必须完整覆盖选区前、中、后全部核心观点、公式与量化结果，严禁只概括前几段而遗漏后半部分**。
   - 在 `electron/backend/aiCommands.cjs` 中封装 `extractChatFinishReason(data)`（兼容 Chat Completions `choices[0].finish_reason === 'length'` 与 Responses API `incomplete_details.reason === 'max_output_tokens'`）：
     - 若检测到输出截断且 `parseNoteDistillResponse()` 失败，抛出带稳定码的错误 `NOTE_DISTILL_OUTPUT_TRUNCATED`，前端 `noteErrorMessage()`（`src/features/notes/notesText.ts`）映射为清晰双语提示，指导用户调大模型 `maxOutputTokens`、改用「精炼要点」模式或缩小单次选区。

### 3.4 层 4：原文快照落盘完整性与长内容 UI 体验保护

1. **修复 `electron/backend/noteStore.cjs:347-396` `normalizeAnchors()`**：
   - 保留 `blockIds`（过滤非空字符串并去重）与 `pageEndIndex`（非负安全整数），使多块摘录卡持久化与重载后 100% 保持多块定位与溯源数据一致。
   - 核查 `noteVault.cjs`：frontmatter 中 `anchors` 以 JSON 序列化，长文本不会截断；补充超长 `excerpt`（如 30,000 字符含多行公式）的 round-trip 单测确保写入和重新解析不丢字节。

2. **预览弹窗与笔记锚点卡片长内容渲染优化**：
   - `NoteDistillPreviewPanel.tsx`：
     - 左侧标题栏展示实时统计：`共 N 块 · X 字符`（单段划词显示 `X 字符`）；
     - 若返回 `result.meta?.chunked`，在提炼稿头部展示轻量信息徽章（如 `已分 3 段自动整合提炼`）；
     - 左侧多块清单超过 10 块时，单块内容默认限制预览高度（如 `max-h-40 overflow-y-auto`）并保留完整数据，避免弹窗左侧拉得过长难以勾选/重识别。
   - `src/features/notes/editor/extensions.tsx`（`NoteAnchorBlockView`）：
     - 折叠按钮文案补充规模信息：如 `展开原文（18 块 · 14.2k 字符）` / `收起原文`；
     - 展开态的 `<blockquote>` 增加 `max-h-[480px] overflow-y-auto`（避免 30,000 字符原文一展开把整篇笔记顶出几屏外），同时保持可选中复制与完整 KaTeX 渲染。

---

## 4. 关键设计决策清单（待确认 D1–D5）

在正式动工前，请确认以下 5 项设计选择（每项均给出推荐默认值）：

| 决策点 | 问题 | 推荐默认方案 | 备选方案 |
| :--- | :--- | :--- | :--- |
| **D1：多选块与划选的防 OOM 上限** | 取消 15 块 / 2,000 / 12,000 字符硬截断后，是否仍保留一个极高的防 OOM 兜底线？ | **采集/复制/加入笔记设防御上限 `500,000` 字符（不限块数）**，几乎覆盖整本长学位论文且防止意外粘贴/全选撑爆内存；超限时显式提示绝不静默截断 | 完全不设任何上限（`Infinity`），仅由系统内存兜底 |
| **D2：超长选区 AI 提炼的触发方式** | 当选中内容超过模型单次上下文窗口（需要 Map-Reduce 分段提炼）时，是否自动执行还是先弹窗二次确认？ | **默认自动分段提炼并在弹窗状态栏显示“自动分 K 段整合中”**（流畅无打断，仅当估算批次 `> 8` 批时提示耗时/Token 消耗并让用户确认） | 只要超过单次窗口就先阻断，要求用户点一次“确认分段提炼” |
| **D3：正文跨屏划选虚拟窗口最大挂载跨度** | 拖选期间为了不卸载起始块 DOM，允许虚拟窗口临时扩展的最大块数（`maxPinnedSpan`）定多少合适？ | **`120` 块**（约 15–25 页，兼顾长距离划选不断选与 Electron 渲染流畅度；超出时引导使用「多选块 + Shift 连选」） | 拖选期间完全解除虚拟化挂载区间内所有块（极端长文档下可能掉帧） |
| **D4：Prompt 版本号策略** | 本次补齐长文覆盖规则、去重 `excerpt`、新增 Map/Reduce 提示词后，是否升级 `PROMPT_VERSIONS.noteDistill`？ | **升级至 `note-distill-prompt-v4`**，便于回归测试、日志追踪与清晰区分旧版单次 Prompt 行为 | 保持 `note-distill-prompt-v3` 原地演进 |
| **D5：划词自动翻译独立阈值** | 解除 PDF 划词 2,000 字符硬截断后，自动触发浮层翻译的上限阈值设为多少合适？ | **`3,000` 字符**（常规段落仍自动秒译；超长划选跳过自动翻译以省 Token，保留“立即翻译”手动按钮，且 `selectedExcerpt.text` 100% 完整） | 保持全部长度均自动翻译（划选整页时容易浪费翻译额度且拖慢浮层响应） |

---

## 5. 分批实施路线图与文件改动清单

按“先立即止血采集与复制 → 再解决虚拟滚动断选 → 再升级后端动态预算与 Map-Reduce → 最后完善预览/存储稳态”的顺序拆分为 **4 个独立可验收 Batch**：

### Batch 1：解除选块与划选硬截断（采集/复制/加笔记全链路立即恢复完整）
- **改动文件**：
  1. `src/features/blocks/blockSourceExtractor.ts`：默认取消 `15 块 / 12,000 字符` 限制；修复首块超限变空 Bug；新增 `totalChars` 统计。
  2. `src/features/blocks/MultiBlockSelectionBar.tsx`：展示已选块数 + 页码 + 字符数；移除旧 15 块/12k 截断告警；长选区展示分段提炼温和提示。
  3. `src/features/reader/documentReaderShared.ts` & `src/utils/text.ts`：`normalizeSelectedText` 移除 `.slice(0, 2_000)`；`normalizeStructuredSelectedText` 默认不截断。
  4. `src/features/reader/hooks/useReaderDocument.ts`：移除 `handlePdfBlockSelect` 的 `.slice(0, 4_000)`。
  5. `src/features/reader/hooks/useReaderAnnotations.ts` & `src/features/reader/readerSelectionQuickActions.tsx`：拆分独立自动翻译阈值 `AUTO_TRANSLATE_SELECTION_MAX_CHARS = 3_000`；划词浮层展示字符数与长文本手动翻译提示。
  6. 同步更新既有单测：`tests/blockSourceExtractor.test.ts`、`tests/blockSelectionSerializer.test.ts`。
- **验收标准**：
  - 多选 30 块 / 25,000 字符点击「复制 Markdown」与「合并加入笔记」，结果 100% 完整无丢尾；
  - 单个 15,000 字符超长表格块选中后动作条正常可用且内容完整；
  - 左侧 PDF 划选 5,000 字符段落，「加入笔记」与「提炼预览左侧源文本」均完整保留 5,000 字符，且未误触发超长自动翻译。

### Batch 2：修复虚拟滚动跨屏划选断选 + 补齐章节/整页快捷选块
- **改动文件**：
  1. `src/features/blocks/blockViewerWindow.ts`：新增纯函数 `expandVirtualWindowForSelection()`（按拖选锚点与活跃选区范围包络扩展窗口、重算 `paddingStart`/`paddingEnd`、受 `maxPinnedSpan` 保护）。
  2. `src/features/blocks/BlockViewer.tsx`：
     - 追踪正文内拖选锚点块与活跃选区块区间，接入 `expandVirtualWindowForSelection()`；
     - 右键标题块新增「选中本节全部块」，多选模式/右键补充「选中当前页全部块」。
  3. `src/features/pdf/pdfPageDomUtils.ts` & `src/features/reader/readerSelectionQuickActions.tsx`：检测 PDF 跨多页未渲染文本层缺口并给出右侧多选块引导提示。
  4. 新增单测：`tests/blockViewerSelectionWindow.test.ts`。
- **验收标准**：
  - 在含 100+ 块的文档中，从第 5 块按住鼠标向下滚动拖选至第 35 块，按 `Ctrl+C` 复制或点「AI 提炼为摘录卡」，首尾及中间全部块内容完整无缺失；
  - 清除选区后虚拟窗口恢复常态大小；
  - 右键章节标题点击「选中本节全部块」可一键选中整节全部块并准确统计字数。

### Batch 3：后端提炼去冗余 + 动态上下文预算 + 自动分段归约（Map-Reduce）+ 截断诊断
- **改动文件**：
  1. `electron/backend/prompts/tokenBudget.cjs`（新建）：抽离 `estimateTextTokens()`、`resolveDistillTokenBudget()`；`summaryPrompt.cjs` 改为复用该公共模块。
  2. `electron/backend/prompts/noteDistillChunking.cjs`（新建）：实现块级/段落级安全切分（保护 `$$...$$`、`$...$` 与 GFM 表格完整边界）。
  3. `electron/backend/prompts/noteDistillPrompt.cjs` & `src/shared/promptVersions.cjs`：
     - 提高 `notePolishText()` 防御上限；
     - 增强主提炼 Prompt 的长文全覆盖指令；
     - 新增 `buildNoteDistillMapPrompt()` 与 `buildNoteDistillReducePrompt()`。
  4. `electron/backend/aiCommands.cjs` & `src/services/noteDistill.ts` & `src/features/notes/notesText.ts`：
     - 有 `blocks` 时不再重复发送 `excerpt`；
     - 基于 `options.contextWindow` / `options.maxOutputTokens` 自动选择单次直出或 Map-Reduce 分段归约；
     - 检测 `finish_reason === 'length'` / `max_output_tokens` 并映射稳定错误码 `NOTE_DISTILL_OUTPUT_TRUNCATED`；
     - 返回 `meta: { chunked, chunkCount, inputChars, estimatedInputTokens }`。
  5. 扩展单测：`tests/noteDistillCommand.test.ts`、`tests/noteDistillChunking.test.ts`（新建）、`tests/notesErrorCodes.test.ts`。
- **验收标准**：
  - 多块请求发往模型的 user payload 不再包含重复 `excerpt`，token 体积下降 ~50%；
  - 模拟小上下文窗口（如 `contextWindow: 8_000`）传入 30,000 字符多块内容时，自动切分并执行 Map → Reduce，完整覆盖首尾公式与数据，成功返回合法摘录卡 JSON 与 `meta.chunked === true`；
  - 模拟模型返回 `finish_reason: 'length'` 截断 JSON 时，前端准确显示“输出长度超限”双语提示而非笼统的格式错误。

### Batch 4：持久化字段补齐、预览弹窗与长原文锚点渲染稳态化
- **改动文件**：
  1. `electron/backend/noteStore.cjs`：`normalizeAnchors()` 完整保留 `blockIds` 与 `pageEndIndex`。
  2. `src/features/notes/noteDistillPreview.ts` & `src/features/notes/NoteDistillPreviewPanel.tsx`：显示选区块数/总字符数、分段提炼状态徽章、长多块列表单块限高滚动。
  3. `src/features/notes/editor/extensions.tsx`：`NoteAnchorBlockView` 折叠按钮显示块数与字符数，展开态限高滚动（`max-h-[480px] overflow-y-auto`）。
  4. 新增/补充单测：`tests/noteAnchorPersistence.test.ts`（验证长原文 + `blockIds` + `pageEndIndex` 经 `noteStore` 与 `noteVault` 读写往返无损）。
- **验收标准**：
  - 提炼 30 块 / 30,000 字符生成摘录卡后，关闭重启应用，原文快照完整保留、`anchors[0].blockIds`（30 项）与 `pageEndIndex` 不丢失、点击锚点仍可精准回跳原文，展开原文滚动流畅不撑爆界面。

---

## 6. 验证与回归测试矩阵

| 层级 | 测试对象 | 重点验证场景与通过标准 |
| :--- | :--- | :--- |
| **单元测试** | `tests/blockSourceExtractor.test.ts` | ① 默认选中 30 块 / 25,000 字符完整输出、`truncated === false`；<br>② 显式 `maxChars` 小于首块长度时不返回空结果；<br>③ `totalChars` 统计精确 |
| **单元测试** | `tests/blockSelectionSerializer.test.ts` | ① PDF 划词 5,000 字符不再被截断到 2,000；<br>② 正文划选 20,000 字符不再被截断到 12,000；<br>③ 跨块长选区 `Ctrl+C` 完整保留公式与表格 |
| **单元测试** | `tests/blockViewerSelectionWindow.test.ts` | ① 拖选锚点在第 5 块、视口滚到第 35 块时，窗口包络包含 `[3, end]` 且 `paddingStart`/`paddingEnd` 与总高度守恒；<br>② 超过 `maxPinnedSpan` 时安全封顶不失控；<br>③ 选区清除后恢复常规窗口 |
| **单元测试** | `tests/noteDistillChunking.test.ts` & `tests/noteDistillCommand.test.ts` | ① 有 `blocks` 时 user message 不再重复拼入 `excerpt`；<br>② 超上下文预算自动触发 Map-Reduce，切分点不劈断 `$$...$$` 与表格；<br>③ `finish_reason === 'length'` 抛出 `NOTE_DISTILL_OUTPUT_TRUNCATED` |
| **单元测试** | `tests/noteAnchorPersistence.test.ts` | ① 30,000 字符 `excerpt` + 25 个 `blockIds` + `pageEndIndex` 写入 SQLite 与 `noteVault` Markdown 后重载 100% 一致 |
| **静态与构建检查** | `npm run typecheck` & `npm test` | 零 TypeScript 报错，全量测试通过无回归 |
| **桌面实机验收** | 真实长论文 PDF（含密集公式、大表格与跨多页章节） | ① 右侧多选 25 块（含公式与表格）→ 复制 Markdown 粘贴校验全文完整；<br>② 鼠标从第 1 页拖选跨屏至第 3 页 → `Ctrl+C` 与「提炼为摘录卡」均无前段丢失；<br>③ 左侧 PDF 划选 >3,000 字符 → 跳过自动翻译但保留完整原文进入提炼；<br>④ 整节超长内容提炼 → 成功生成覆盖首尾的摘录卡并无损落盘 |
