# PaperQuay 阅读器三栏拖动与交互性能治理计划

- 日期：2026-12-19（Asia/Shanghai）
- 代码基线：`main` / `4d5a237`（v0.6.21 后续），包含 `f416120` 对块列表拖动重测的修补
- 范围：阅读器三栏布局、相关拖动与高频渲染交互；附带审计文库、浮动问答、PDF/聊天流式渲染等卡顿候选
- 状态：已实施并验证（2026-12-19，v0.6.22）；隔离 Electron 自动化与基准通过，真实 GPU 桌面体感待安装后人工复核

## 1. 结论摘要

阅读器三栏拖动仍卡，不是单一分隔条或单个 `ResizeObserver` 的问题，而是三层成本叠加：

1. **输入直接驱动 React 状态**：两条分隔条的 `pointermove` 都按原始事件频率调用 `setState`，没有按动画帧合并；阅读分栏的宽度还放在阅读器文档状态中，导致 `DocumentReaderTab` 及其 5 组 hook 跟着每个指针事件重渲染。
2. **宽度变化驱动昂贵内容重排**：PDF 窗格在每个尺寸观察帧重新应用 `page-width` 并调用 `pdfViewer.update()`；结构块和问答消息则让浏览器逐帧重排已挂载的 Markdown、KaTeX、表格与内嵌 iframe。实测问答栏中 20 个 iframe 使一次拖动产生 722 次布局。
3. **重型宽变过渡会重复放大同一成本**：侧栏开合与分栏仍有 300ms 宽度过渡；动画期间每一帧都会继续触发 PDF 适配与内容重排，因此开合侧栏和拖分隔条走的是同一条昂贵路径。

**实测结论（隔离 Electron，当前构建）**：在 1.4 秒、约 125 Hz 的合成指针流下，空闲帧间隔 P50 为 6.2ms；拖阅读分栏时 P50 升到 12.5ms、P95 18.8ms，主线程任务累计 952ms；拖问答侧栏时 P50 恶化到 43.8ms、P95 62.5ms，出现 33 个超过 25ms 的帧，布局 190ms、布局次数 722。问答栏拖动已经低于 30fps 的典型帧预算，阅读栏拖动则消耗了约三分之二的主线程时间。

**推荐方向**：把“拖动预览”和“最终提交”拆开。拖动期间由单一控制器用 `requestAnimationFrame` 合并输入，只直写 CSS 变量移动布局，不触发内容组件的 React 渲染；PDF 在释放后做一次最终适配，块测量和问答内容在释放后各做一次收口。再移除重型窗格的宽度位移动画。第一阶段先解决阅读器，第二阶段用同一控制器治理文库栏宽与浮动问答，第三阶段按实测结果处理聊天流式、PDF 滚动叠加层等次热点。

## 2. 实测基线

### 2.1 测量方法

- 启动现有生产构建，使用独立 `--user-data-dir`，未接触真实 `%APPDATA%\PaperQuay`。
- 视口为 1440×922 CSS px；Electron 42.11.18，v0.6.21 之后的工作树，审计环境强制 `--disable-gpu`。
- 夹具为 30 页密集文本 PDF、480 个 MinerU 结构块（当前虚拟窗口挂载 11 个、已挂载 KaTeX 元素 22 个）、48 条问答消息（其中 5 条 HTML 回答在 DOM 中形成 20 个同源 iframe）。阅读分栏初始 50%，问答栏宽 520px。
- 每次连续拖动 1.4 秒，间隔 8ms 派发一次 `pointermove`，指针在分隔条中心左右按正弦轨迹移动 ±125px；每个场景重复 3 次取中位数。若主线程不阻塞，应派发约 175 次移动。
- 同时采集：`requestAnimationFrame` 帧间隔、`longtask`、Chromium `Performance.getMetrics` 的 `TaskDuration`、`ScriptDuration`、`LayoutDuration`、`RecalcStyleDuration`、`LayoutCount`、`RecalcStyleCount`。
- 这是 CPU/离屏环境的相对对比，不等同于用户可见 GPU 窗口的绝对 FPS；目标机器还要在 60/120/144Hz 和高 DPI 下补一轮真机验收。

### 2.2 三轮中位数

| 场景 | 实际派发移动 | 帧间隔 P50 | P95 | 最大 | >25ms 帧 | Task | Script | Layout | Style | LayoutCount |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 空闲基线（不拖动） | 0 | 6.2ms | 6.3ms | 43.7ms | 1 | 58ms | 7ms | 0ms | 0ms | 0 |
| 三栏状态拖阅读分栏 | 163–169 | 12.5ms | 18.8ms | 50.0ms | 5 | 952ms | 190ms | 94ms | 59ms | 123 |
| 三栏状态拖问答侧栏 | 101–108 | 43.8ms | 62.5ms | 100.1ms | 33 | 1041ms | 137ms | 190ms | 53ms | 722 |

### 2.3 读法

- **问答侧栏是当前最严重的一处**。1.4 秒内只有 101–108 次移动真正进入派发循环，说明主线程连 8ms 定时器都无法及时处理；帧间隔 P50 43.8ms，相当于约 23fps，且 33 帧超过 25ms。布局次数 722 远超同期帧数，说明每帧发生了多层嵌套重排，而不只是外层 flex 变宽。
- **阅读分栏虽没有 100ms 级长帧，但主线程持续高占用**。952ms / 1400ms 的任务时间说明拖动期间约 68% 的时间在主线程工作；Script 190ms、Layout 94ms、Style 59ms 都比空闲基线显著增加。用户感受到的是滑块落后于鼠标、内容闪动和释放后的停顿。
- **块列表重测已经不是唯一成本**。`f416120` 在 `body.pq-resizing` 期间跳过了块高重测，因此剩余布局耗时不能全部归因于块高观察器；仍需同时处理 React 状态提交和 PDF 适配。
- PDF 对照模式在单轮探索中出现过更高的 Style/Layout 波动，但第三轮测量被离屏窗口暂停 rAF 污染，不列入上表。源码确认它同时运行两个 PDF 窗格，两个窗格都要处理比例更新，纳入同一套提交机制和验收矩阵。

## 3. 根因链

### 3.1 输入层：每个 `pointermove` 都走一次 React 状态提交

- 阅读分栏入口在 [`useReaderDocument.ts`](../../src/features/reader/hooks/useReaderDocument.ts#L2145)：每次移动计算比例后直接 `setLeftPaneWidthRatio(nextRatio)`。该状态属于 `readerTabContext`，会驱动 [`DocumentReaderTab.tsx`](../../src/features/reader/DocumentReaderTab.tsx#L73) 重新执行 `useReaderDocument`、`useReaderSummary`、`useReaderNotes`、`useReaderAnnotations`、`useReaderQa` 五组 hook，再渲染整棵 `ReaderWorkspace`。
- 问答侧栏入口在 [`Reader.tsx`](../../src/features/reader/Reader.tsx#L174)：每次移动直接调用 Zustand 的 `setReaderAssistantPanelWidth(nextWidth)`。`ActiveAssistantSidebar` 因此重新渲染，并把 `panelWidth`、`resizing` 继续传入 [`AssistantSidebar.tsx`](../../src/features/reader/AssistantSidebar.tsx#L330) 及完整聊天子树。
- 统一拖动钩子 [`usePointerDragResize.ts`](../../src/features/reader/usePointerDragResize.ts#L35) 已解决 Pointer Capture、`pointercancel`、`blur` 和 `buttons === 0` 收尾，但 `handlePointerMove` 仍对每个事件同步调用 `onMove`，没有按帧合并。高频鼠标、触控板和高回报率指针会把一次渲染预算内的事件全部放大成状态提交。
- 两侧宽度都直接表现成布局尺寸：[`ReaderWorkspace.tsx`](../../src/features/reader/ReaderWorkspace.tsx#L545) 的左右 section 和 [`AssistantSidebar.tsx`](../../src/features/reader/AssistantSidebar.tsx#L330) 的宽度容器。每次状态提交都会使整条布局链重新计算。

### 3.2 PDF 层：拖动期间持续重算适配比例并重绘页面

- [`usePdfBlockOverlay.tsx`](../../src/features/pdf/hooks/usePdfBlockOverlay.tsx#L299) 的 `refreshPdfViewerLayout` 在容器尺寸变化时执行两步：对 `page-width` / `page-fit` / `auto` 预设重新赋值 `pdfViewer.currentScaleValue = preset`，随后调用 `pdfViewer.update()`。
- 该函数由容器 `ResizeObserver` 经 rAF 调用（[`usePdfBlockOverlay.tsx`](../../src/features/pdf/hooks/usePdfBlockOverlay.tsx#L381)）。因此只要拖动改变了 PDF 容器宽度，PDF.js 就会按新比例重新排页、重新调度可见页渲染；PDF 对照模式还会让两个窗格各走一遍。
- 此外还有 `MutationObserver` 对 viewer childList 的监听和 `syncPageHosts()`。最终比例稳定本身需要一次重算，但当前实现把“拖动中的临时宽度”和“已确认的最终宽度”当成同一种失效，导致每一帧都承担最终渲染成本。

### 3.3 结构块层：测量已延后，浏览器排版与局部观察器仍在每帧发生

- [`BlockViewer.tsx`](../../src/features/blocks/BlockViewer.tsx#L1194) 在 `ResizeObserver` 中检测 `RESIZING_BODY_CLASS` 并置 `pendingResize`，拖动中不写高度表、不重算虚拟锚点；释放时通过 [`RESIZE_END_EVENT`](../../src/features/blocks/BlockViewer.tsx#L1263) 统一重测。这一方向是正确的，应保留。
- 但浏览器仍会为已挂载段落、表格和 KaTeX 内容重新排版；多选范围还会通过 `expandVirtualWindowForSelection` 扩大挂载窗口，拖长选区时成本明显高于本次 11 个块的夹具。
- [`blockViewerContent.tsx`](../../src/features/blocks/blockViewerContent.tsx#L165) 的公式横向溢出观察器、[`blockViewerContent.tsx`](../../src/features/blocks/blockViewerContent.tsx#L1307) 的编号宽度观察器没有接入拖动暂停协议。溢出状态改变时仍会 `setState`，在拖动中造成个别块二次渲染与读写交替。

### 3.4 问答层：整段历史与 iframe 文档跟着侧栏宽度逐帧重排

- [`assistantSidebarChat.tsx`](../../src/features/reader/assistantSidebarChat.tsx#L637) 始终用 `messages.map` 挂载整段历史；虽然 [`ChatMessageRow`](../../src/features/reader/chat/ChatMessageRow.tsx#L90) 已做 `memo`，父面板仍会随宽度状态重渲染并遍历全部消息，浏览器则要重排所有非跳过内容。
- HTML 回答在 [`HtmlAnswerFrame.tsx`](../../src/features/reader/chat/HtmlAnswerFrame.tsx#L382) 中每个分段都是一个 `srcDoc` iframe。宽度改变时，iframe 内部文档按新宽度重排；本次夹具只有 48 条消息就产生了 20 个 iframe，布局计数达到 722。真实会话中长表格、公式和多轮 HTML 回答会进一步放大。
- [`HtmlAnswerFrame.tsx`](../../src/features/reader/chat/HtmlAnswerFrame.tsx#L395) 对流式 HTML 每 80ms 更新一次 `srcDoc`，每次都会重载 iframe；这是另一个独立的流式卡顿源，见第 7 节。

### 3.5 过渡层：开合侧栏与模式切换同样逐帧触发重排

- [`ReaderWorkspace.tsx`](../../src/features/reader/ReaderWorkspace.tsx#L550) 的两个 section 默认带 `transition-all duration-300`；[`AssistantSidebar.tsx`](../../src/features/reader/AssistantSidebar.tsx#L335) 的外层宽度容器也带 `transition-[width] duration-300`。
- 拖动时会切到 `transition-none`，但侧栏开合、模式切换时仍会连续 300ms 改变内容宽度。每一帧都会触发上述 PDF 适配与聊天/块重排，因此用户也会把“点开侧栏卡一下”感知成同一类问题。

### 3.6 为什么此前修补没有解决体感

- 2026-11-01 的修复解决了 Pointer Capture、iframe 吃事件、拖动粘住，并把宽度持久化移出拖动过程；这些是正确性修复，不改变每帧布局成本。
- `f416120` 把块高重测延后，削掉了最显眼的一层，但拖动仍逐事件改 React 状态，PDF 仍逐帧重算，问答整段历史仍逐帧重排，所以体感仍卡。
- 旧方案中“可选：用 rAF 合并”的建议尚未实现；本次需要把它和“内容不重渲染 / PDF 不逐帧重光栅化”一起做成可验证的边界，而不是只补一个 rAF。

## 4. 目标、原则与非目标

### 4.1 目标

1. 连续拖动两条分隔条时，布局边缘跟手，指针事件不因主线程忙碌而明显降频。
2. 拖动预览阶段只做几何更新，不触发 PDF 页面重新渲染、问答消息 React 渲染、结构块高度重测。
3. 释放后一次完成最终尺寸提交、PDF 适配、块锚点恢复与设置持久化，内容不跳动、不丢滚动位置。
4. 用同一套共享能力收口文库栏宽、浮动问答拖动画等同源交互，避免再复制出第三份逐事件 `setState` 实现。
5. 给聊天流式、PDF 滚动叠加层等候选建立基线，有证据再立项，不把架构重构和体感优化混成一批。

### 4.2 设计原则

- **Transient preview 不等于 committed layout**：预览只负责屏幕上的几何位置，最终布局状态和持久化只在结束时提交一次。
- **一个拖动会话，一个调度器**：所有移动先写最新候选值，每个动画帧最多应用一次；不积压中间布局。
- **React 不参与每帧几何**：拖动中的宽度/位置通过根元素上的 CSS 变量与 `data-*` 状态传递，子内容组件不因预览重渲染。
- **内容组件显式声明拖动降级**：PDF 跳过适配更新，块列表跳过测量，问答跳过非可见内容排版；释放后统一 `finalize`。
- **先保留现有正确语义**：Pointer Capture、取消兜底、最小/最大宽度、双击复位、隐藏 tab 不测量、阅读滚动锚点保持一致。

### 4.3 非目标

- 不改笔记、批注、PDF 文件、SQLite、MCP、RAG 或翻译数据格式。
- 不借性能治理重写阅读器状态架构或拆分所有 186/243 个字段；只把高频繁拖动几何从内容状态中拿出来。
- 不为了“看起来更流畅”增加全局淡入动画、GPU 模糊层或截图替代真实内容。
- 不把没有测量依据的所有组件都改成 `memo` 或 `requestAnimationFrame`。

## 5. 方案设计

### 5.1 共享 `PaneResizeSession`：把输入、预览、提交分层

把现有 [`usePointerDragResize.ts`](../../src/features/reader/usePointerDragResize.ts#L35) 的捕获与兜底能力继续保留，在其上深化成可复用的“窗格尺寸会话”，而不是继续在调用方写 `setState`：

```ts
interface PaneResizeSession {
  begin(pointer: PointerEvent, config: {
    min: number;
    max: number;
    initial: number;
    clamp: (raw: number) => number;
    preview: (value: number) => void; // 每帧最多一次，只写 CSS 变量/transform
    commit: (value: number) => void;  // 释放时一次，更新 store、持久化、通知内容 finalize
    cancel?: (initial: number) => void;
  }): void;
}
```

行为契约：

1. `pointerdown` 建立 Pointer Capture，沿用 `pointercancel`、`lostpointercapture`、`window.blur`、`buttons === 0` 的结束兜底。
2. `pointermove` 只更新 `latestValueRef` 并调度一个 rAF；同一帧内 10 次移动只写一次预览。位移小于 1 CSS px 且没有跨过约束时不写样式。
3. 预览阶段只在布局根节点写 CSS 自定义属性，并加上 `data-pane-resizing="reading|assistant|library|floating"`；不调用任何业务 `setState`，不写 `localStorage`。
4. 正常释放 / 系统取消时，先用最后一帧预览值完成一次 `commit`；随后移除 `data-pane-resizing` 并清除 rAF。
5. 新增 Escape 取消语义：拖动中按 Escape 恢复拖动前尺寸，不写入持久化。鼠标/触控板正常释放的原有语义不变。
6. 所有监听、rAF、Pointer Capture 和临时 body 类在卸载与多指针竞争时清理，重复 `begin` 先结束旧会话。

它放在 `src/ui/` 作为共享 UI 原语，阅读器现有 `usePointerDragResize` 变成薄适配或由调用方迁走后删除，避免保留两套捕获实现。文库栏宽当前另有一份 [`LiteratureLibraryView.tsx`](../../src/features/literature/LiteratureLibraryView.tsx#L500) 监听，后续也迁到这里。

### 5.2 阅读器三栏：网格预览，不重渲染内容

#### 5.2.1 阅读分栏

- `ReaderWorkspace` 用外层网格或 flex 基架承载两栏，分隔条宽度不参与业务比例计算。根节点保留已提交值作为 fallback，例如：

```css
[data-reader-layout] {
  --reader-left-size: calc(var(--pq-left-ratio, 0.5) * 100%);
}
[data-reader-layout][data-pane-resizing="reading"] .reader-left-pane {
  width: var(--reader-left-preview);
  transition: none;
}
```

- 拖动开始时记录布局宽度、初始比例与最小/最大比例；每个 rAF 只写 `--reader-left-preview`。`handleSplitResizeStart` 不再调用 `setLeftPaneWidthRatio`。
- 释放时调用一次 `setLeftPaneWidthRatio(finalRatio)` 并持久化一次；现有 `localStorage` 写入继续只在 commit 执行。
- 不把预览值放回 `readerTabContext`。这能从根上消除每个指针事件触发的 `DocumentReaderTab` 五组 hook 渲染。
- 保持 `layoutRef` 只用于读取容器边界；分栏两侧通过 CSS 变量共享同一个预览比例，避免两栏各自计算产生 1px 缝隙。

#### 5.2.2 问答侧栏

- `ActiveAssistantSidebar` 的外层仍承担宽度容器，但预览阶段由 `readerMainRef` 上的 CSS 变量控制宽容器；`panelWidth` prop 不再每帧变化。
- 只让侧栏外壳依赖预览变量；`ChatWorkspacePanel`、消息行、输入区不订阅预览状态，因此拖动期间不产生聊天子树的 React 提交。
- `resizing` 不再作为穿透整棵聊天树的 prop。改为根节点 `data-pane-resizing="assistant"` 驱动 CSS：关闭宽度过渡、屏蔽 iframe 指针事件、暂停 hover/展开动画。
- 释放时一次提交到 `useReaderLayoutStore` 并调用现有 `persistAssistantPanelWidth()`；取消时保留原值。

### 5.3 PDF：拖动预览与最终适配分离

这是解决阅读分栏和 PDF 对照的关键。

#### 5.3.1 拖动期间不调用 PDF.js 最终适配

- `refreshPdfViewerLayout` 区分两种失效：
  - **preview resize**：仅几何容器变宽，更新预览变换；不设置 `currentScaleValue`，不调用 `pdfViewer.update()`。
  - **committed resize**：释放后一次执行最终适配、页面更新与 overlay host 同步。
- 对数字缩放（100% 等）保持当前比例，宽度变化只改变可视裁剪，不需要缩放预览。
- 对 `page-width` / `page-fit` / `page-height` / `auto`：记录拖动开始时已经渲染的比例，根据新窗格宽度计算预览系数；拖动时只对 PDF 页面/覆盖层的外层 surface 做 CSS `transform: scale(...)`（origin 左上，配合尺寸占位保持滚动范围），不重绘 canvas。释放后移除预览 transform，再让 PDF.js 按最终宽度渲染一次。
- 如果 CSS 变换导致文本层、批注覆盖层或滚动条在验收中难以保持一致，降级方案是拖动期间冻结旧比例并裁剪显示，释放后一次性适配。**优先实现 transform 预览；冻结裁剪作为可随时退回的保底，不恢复逐帧重设比例。**
- 最终适配合并在下一次 rAF；一次拖动只允许触发一次 `currentScaleValue = preset` 与一次 `pdfViewer.update()`。
- `ResizeObserver` 继续存在，但只作为失效信号，不再直接绑定最终渲染；同一个 PDF 实例同一帧最多处理一次最终提交。

#### 5.3.2 PDF 对照与叠加层

- PDF 对照左右两个窗格共用一个阅读分栏提交事件：拖动中都不更新 scale，释放后各自只做一次最终 fit。
- `syncPageHosts()` 与 `MutationObserver` 在拖动中只标记 dirty，不在每帧 `setPageHosts`；释放后再对齐页面 host 和批注/块覆盖层位置。
- 用户数字缩放不受分栏拖动影响；双击复位后恢复默认适配并只渲染一次。

### 5.4 结构块：继续延后测量，并暂停局部观察器

- 保留 `BlockViewer` 现有的 `RESIZING_BODY_CLASS` 分支和释放后锚点补偿，不重复实现第二套高度缓存。
- 将“正在调整窗格宽度”统一为布局根上的 `data-pane-resizing`（body 类可保留兼容）：块列表在预览中不重测，释放后通过一次 finalize 测量当前挂载块、清掉屏外旧高度并按首个可见块与块内偏移修复滚动位置。
- [`EquationContentComponent`](../../src/features/blocks/blockViewerContent.tsx#L165) 的横向溢出状态和 [`BlockItem`](../../src/features/blocks/blockViewerContent.tsx#L1307) 的公式编号宽度在拖动中暂停 rAF/setState，释放后再测一次。编号自身宽度不随窗格变宽而变，不必每帧观察；溢出提示只影响视觉状态。
- 多选范围当前会按锚点到活动块扩大虚拟窗口。拖动预览期间限制为视口加现有小 overscan 的挂载集，保留选择数据和选区范围；释放后恢复原有扩展规则并重测。这样长选区拖动不会一次重排几十个 KaTeX/表格块。
- 不在第一步给所有块强加 `contain` 或隐藏内容；先用“无 React 重渲染 + 无拖动内测量 + 不扩大挂载窗口”验证预算，若仍有超宽表格/公式长帧，再针对复杂块做 containment 试验。

### 5.5 问答历史：让离屏消息不参与每次宽度重排

- 第一步给已完成消息外壳加 Chromium 支持的离屏跳过能力，借鉴项目已用于文库行和目录行的做法：

```css
.pq-chat-message-row {
  content-visibility: auto;
  contain-intrinsic-size: auto 220px;
}
```

- 正在流式的最后一条消息不使用跳过规则；展开的检索轨迹、代码块和 iframe 保持正常。
- 该规则不影响 DOM 存在、文本选择、复制、查找和导出；浏览器会记住已渲染行的高度。需要验证自动滚到底、历史跳转、长表格和 iframe 高度在释放后正确更新。
- 拖动开始后，离屏消息（包括其中的 iframe）不参与宽度排版；可见消息通常只有数条，成本从“整段历史”降到“当前视口”。
- 若真实会话达到数百/上千条、`content-visibility` 仍无法满足预算，再另立“聊天列表真正窗口化”子项；第一阶段不引入新的列表抽象，避免牵连复制、引用回跳和滚动锚点。

### 5.6 取消重型窗格的宽度位移动画

- 侧栏显示/隐藏、阅读模式切换和分栏开合不再对内容宽度做 300ms CSS transition；宽度直接到最终位置，只在空壳或轻量图标上保留淡入/边框动画。
- 若视觉上必须有过渡，只能对非内容外壳做 opacity/短 transform，不能对 `width`、`grid-template-columns` 或承载 iframe/PDF 的容器做逐帧动画。
- 这是普通点击路径也能消除一整串 PDF 重排/重绘的关键修改。

## 6. 其他已确认的同源卡顿

### 6.1 文库三栏栏宽拖动（代码确认）

[`LiteratureLibraryView.tsx`](../../src/features/literature/LiteratureLibraryView.tsx#L500) 的详情栏和分类栏各自监听 `window.pointermove`，每次移动都 `setDetailsPanelWidth` / `setCategorySidebarWidth`，没有 rAF 合并。更重的是宽度变化后两个 `useEffect`（[分类栏](../../src/features/literature/LiteratureLibraryView.tsx#L486)、[详情栏](../../src/features/literature/LiteratureLibraryView.tsx#L493)）都会同步执行 `localStorage.setItem`；因此每次拖动事件既重渲染文库视图，又做一次同步持久化。大库下列表虽已虚拟化、行组件已 `memo`，但筛选/详情/列表外层仍跟着重算。现有实现还缺少 `pointercancel`、`blur` 与 `buttons === 0` 兜底。

**处置**：迁入共享 `PaneResizeSession`，文库根节点用 CSS 变量预览左分类栏、主列表和右详情栏，拖动中不重渲染列表、不写存储；释放时一次更新两个宽度状态并各写一次 `localStorage`。保持最小/最大宽度与现有默认值。

### 6.2 浮动问答面板拖动（代码确认）

[`readerFloatingAssistantPanel.tsx`](../../src/features/reader/readerFloatingAssistantPanel.tsx#L199) 在标题栏拖动时每次 `pointermove` 调用 `setPanelRectState`，而这个状态所在的组件直接渲染完整 `ChatWorkspacePanel`。即使位置尺寸没变，整个聊天子树也每帧走一遍 React；同时修改 `left` / `top` 会触发布局和绘制，而不是只做合成层位移。

**处置**：拖动阶段只更新 `transform: translate3d(var(--x), var(--y), 0)` 的 CSS 变量，固定内部内容尺寸，不重渲染聊天体；释放时一次写回 `panelRectState` 并持久化。面板自身的 CSS resize 回调仍保留 150ms 合并，但只在真正改尺寸时持久化。Pointer Capture 继续复用共享会话。

### 6.3 聊天流式回答与 HTML iframe（代码确认，需补性能基线）

- 项目已把流式增量放到按消息粒度的外部 store，历史 `ChatMessageRow` 不会随每个 token 重渲染，这个成果应保留。
- 但正在流式的单条消息仍随每个增量重算 Markdown/KaTeX；[`ChatMessageRow.tsx`](../../src/features/reader/chat/ChatMessageRow.tsx#L142) 对完整 `effectiveContent` 重新解析，长表格、多公式回答的前缀越长，单次提交越贵。
- [`HtmlAnswerFrame.tsx`](../../src/features/reader/chat/HtmlAnswerFrame.tsx#L395) 每 80ms 更新一次 `srcDoc`，这会重新加载 iframe，触发 `onLoad`、重新计算高度并重建引用桥。

**处置（独立批次）**：

1. 流式文本先按时间/帧合并 UI 提交（建议 33–50ms 一次，而不是每个网络 delta 一次），并保留完整文本立即写入流式 store，不丢内容。
2. Markdown 按完成段落/块建立稳定分段，只重渲染最后一个增长段；已完成段落缓存解析结果。
3. HTML 流式阶段默认使用轻量代码/文本预览或只更新一个受控占位，收流后再装载一次 iframe；若必须保留实时渲染，至少把 iframe 更新降到 250ms 且避免整文档重载。
4. 增加基准：长表格 + 公式流式 10 秒，统计单条最大帧间隔、KaTeX 重算次数、iframe reload 次数。目标为收流前 iframe reload 为 0，或最多每 250ms 一次。

### 6.4 力参数滑杆与图谱偏好持久化（代码确认写入，体感待测）

[`KnowledgeGraphWorkspace.tsx`](../../src/features/graph/KnowledgeGraphWorkspace.tsx#L414) 的 `updatePreferences` 在每次状态更新回调里直接 `saveGraphPreferences(next)`，即每个 range input 事件都同步 `JSON.stringify` 并写 `localStorage`。图谱重排本身已延迟 250ms 且走 worker，这一点是好的；但滑杆仍会每 tick 重渲染工作区并同步写存储，规模大或配置多时可能造成滑块不跟手。

**处置（低风险，可在第三阶段顺手做）**：把偏好持久化改成 250–300ms 尾随保存并在滑杆释放/组件卸载时 flush；滑杆本地值可用轻量组件状态，避免带动整个图谱工作区每 tick 渲染。先测 5k 节点页面的滑杆帧间隔，再决定是否纳入本批。

### 6.5 待基线确认的候选（本轮不先下结论）

| 候选 | 现有证据 | 需要观察的信号 | 若超预算的优先动作 |
| --- | --- | --- | --- |
| PDF 连续滚动 + 密集批注/块覆盖层 | 滚动位置已 rAF 合并并尾随上报；`MutationObserver` + `ResizeObserver` 都会触发 `syncPageHosts` 与 host state 更新 | 500 页 PDF、每页多批注/热力图，滚动时 Layout/Style 与 `setPageHosts` 次数 | 合并成单一 layout invalidation 调度；按页 `memo` 覆盖层；拖动/滚动中只保留可见页 host 切换 |
| 结构块长选区/超长公式 | 虚拟窗口已做，但多选/Shift 连选会扩大挂载范围；每个公式有独立溢出观察器 | 100 块连选后拖动分栏、快速滚动，挂载数与 KaTeX 重排耗时 | 预览期冻结挂载窗口，释放后恢复；复杂块按需 containment |
| PDF 对照双窗格同步 | 两套 viewer、两套观察器与同步信号；共享分栏比例 | 拖动、滚动同步同时开启时两 pane 的 render/update 次数 | 共用几何提交、去重页面 host 同步，滚动同步只领先一次 RAF |
| 笔记编辑器超大文档 | 已有快照节流与元数据快路径，未发现本轮同等级问题 | 5000 段/多图笔记输入、粘贴、滚动帧间隔 | 若超预算再做块级渲染隔离；不先改 Tiptap 数据流 |

### 6.6 已有保护，不重复立项

| 区域 | 已有机制 | 本轮处理 |
| --- | --- | --- |
| 结构块列表 | 虚拟窗口、`BlockItem` memo、拖动期间延后高度重测 | 保留并接统一预览协议 |
| 聊天历史流式 | 按消息外部 store、历史行 memo | 保留；只治理流式尾行和宽度重排 |
| 文库列表 | 行虚拟化、`content-visibility`、行组件 memo | 保留；只治理栏宽拖动与存储写入 |
| 图谱布局 | fcose worker、过期请求取消、hover rAF、力参数 250ms 重排防抖 | 保留；只治理偏好持久化频率 |
| PDF 滚动位置 | 滚动读位置 rAF 合并、位置上报尾随合并、隐藏 tab 不测量 | 保留；只治理尺寸失效与叠加层 |

## 7. 分批实施顺序

### 批次 0：把体感变成可回归的门禁（0.5–1 天）

- 将本次隔离测量固化为可选 Electron 性能用例（例如 `tests/readerPaneResizePerf.test.mjs`，默认 `PAPERQUAY_PERF=1` 才跑重场景），夹具最少包含：30 页 PDF、180+ 结构块及 KaTeX、长聊天记录与 HTML iframe。
- 测试通过公开可观察行为计数，不穿透组件内部：拖动中 PDF `render` 调用数、iframe reload 次数、结构块高度重测次数、帧间隔、Chromium Task/Layout/Style。
- 在测试构建中用轻量计数器确认：拖动期间 `ChatMessageRow` 渲染次数为 0、`DocumentReaderTab` 渲染次数为 0（或仅外层 shell 一次）、最终释放后各一次 finalize。
- 先记录当前基线，作为后续每批对照；硬门禁阈值给离屏 CI 留余量，真机体感另做桌面验收。

### 批次 1：共享控制器 + 阅读器三栏（核心修复，2–3 天）

1. 完成 `PaneResizeSession`：rAF 合并、预览/提交/取消、Pointer Capture 兜底、body `pq-resizing` 与根 `data-pane-resizing`。
2. 阅读分栏改 CSS 变量预览，释放时一次提交比例与存储；移除 `useReaderDocument` 中每移动一次 `setLeftPaneWidthRatio` 的路径。
3. 问答侧栏改 CSS 变量预览，聊天子树不接收逐帧宽度；释放时一次更新 `useReaderLayoutStore` 并持久化。
4. PDF `refreshPdfViewerLayout` 拆 preview / commit；预览期只做 CSS transform 或冻结裁剪，释放后单次 final fit；PDF 对照共用提交。
5. 结构块接统一拖动标记，暂停公式溢出/编号观察器与选区长挂载扩张；保留现有延后高度重测和锚点补偿。
6. 移除重型窗格的宽度 transition；拖动与开合都不做逐帧宽度动画。
7. 完成本批的单元、布局和隔离 Electron 性能用例。

**交付判据**：阅读分栏拖动时 `DocumentReaderTab` 不再按 pointermove 重渲染；拖动期间 PDF.js `update()`/页面 render 为 0；问答侧栏拖动时聊天消息行渲染为 0；释放后各只执行一次最终适配/重测。

### 批次 2：问答离屏跳过与其余同源拖动（1–2 天）

1. 对已完成聊天行启用 `content-visibility: auto` + `contain-intrinsic-size`，流式行和展开区域排除；修复滚动到底、跳转与 iframe 高度。
2. 文库分类栏/详情栏迁入共享控制器，预览用 CSS 变量，释放一次提交并写存储。
3. 浮动问答拖动改 transform 预览，不渲染聊天体；释放一次提交 rect。
4. 在相同夹具下复跑性能表，确认问答拖动从 722 次布局降到与可见消息数同阶。

**交付判据**：同一 48 条消息 / 20 iframe 夹具，问答栏拖动 P95 不高于目标预算；文库拖动无逐事件 localStorage 写入；浮动面板拖动无 ChatWorkspacePanel 重渲染。

### 批次 3：按基线处理次级热点（1–2 天，可按结果裁剪）

1. 聊天流式合并提交、稳定分段与 HTML iframe 收流后再装载/至少 250ms 节流。
2. PDF 滚动 + 密集覆盖层基准；仅当超预算时做单一 invalidation 调度和按页 memo。
3. 图谱偏好持久化尾随合并；5k 节点滑杆基准后再决定是否进入本批。
4. 长选区/超长公式压力基准；仅当卸载测量后仍超预算，才加复杂块 containment 或更强的拖冻结策略。

## 8. 验收标准

### 8.1 交互正确性

- 两条分隔条均可用鼠标和触控板拖动；经过 PDF、iframe 或移出窗口后释放不粘手；Alt+Tab、`pointercancel`、`lostpointercapture`、`buttons === 0` 都能结束。
- 最小/最大宽度、窗口缩放后的边界、双击复位、刷新后恢复宽度与现有契约一致；Escape 取消能回到拖动前布局。
- 拖动到最后释放，PDF 页面适配最终宽度，批注/结构块/热力图覆盖层与文本层对齐；数字缩放模式不被分栏改写。
- 结构块首个可见块和块内偏移在释放后保持稳定，公式编号不重叠，长公式仍可滚到末端，文本选择/复制/多选不丢。
- 问答栏释放后消息重新排版完整，HTML iframe 高度正确、引用可点、自动滚动不跳；拖到一半取消不破坏草稿。
- 隐藏 tab 不因其他 tab 拖动而重测或重渲染；侧栏开合无逐帧宽度动画。

### 8.2 性能预算（参考夹具，体感目标）

| 指标 | 目标 |
| --- | --- |
| 拖动期内容 React 渲染 | 阅读分栏：`DocumentReaderTab` 0 次；问答：`ChatMessageRow` 0 次；仅分隔条/外壳 CSS 更新 |
| 拖动期 PDF.js 最终适配 | `currentScaleValue` / `update()` / 页面重渲染 0 次；释放后每窗格最多 1 次 |
| 拖动期块测量 | 高度重测与公式溢出 `setState` 0 次；释放后 1 次统一收口 |
| 帧间隔 | 参考夹具 P95 ≤ 25ms，无 >50ms 长帧；120/144Hz 体感机 P95 不超过空载基线的 2 倍 |
| 主线程任务 | 1.4 秒拖动总 Task 从当前约 950–1040ms 降到 ≤ 35%（目标 ≤ 490ms，优化理想值 < 300ms）；Script 与 Layout 相比基线下降 ≥ 60% |
| 问答布局次数 | 48 条 / 20 iframe 夹具从 722 降到可见消息数量级，不随历史总条数线性增长 |
| 释放后收口 | 最终 fit、块锚点恢复和 iframe 高度更新在一次调度内完成；目标 P95 ≤ 300ms，且不产生二次回弹 |

数值是工程目标，不是宣称已取得的结果；专用 perf test 记录原始中位数与每轮数据，真机 GPU 环境另填结果表。

### 8.3 自动化与命令

- 新增/扩展：共享控制器单元测试（同一帧多次移动只预览一次、取消/卸载清理、边界与多指针）、指针拖拽行为测试、块虚拟列表/公式布局、PDF 适配生命周期、问答滚动与 HTML 引用桥。
- 必跑定向测试：
  - `node --test tests/pointerDragResize.test.ts tests/pdfViewerPageCountLifecycle.test.ts tests/mineruReaderLayout.test.mjs tests/readerAndGraphRenderPerf.test.ts`
  - 布局/聊天专项新增的 perf 用例用 `PAPERQUAY_PERF=1` 执行；真实布局用 `PAPERQUAY_READER_LAYOUT=1` 执行。
  - 涉及布局/间距时补 `node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs`。
- 全量门禁：`npm run lint`、`npm run build`、`npm test`、`git diff --check`；验收后清理 `.tmp-*`、临时日志和隔离 profile。

## 9. 风险与需要确认的选择

1. **PDF 预览方式**：推荐 fit 预设使用 CSS transform 比例预览、数字缩放只裁剪；若 text layer/批注对齐成本过高，退回“拖动期冻结裁剪、释放后适配”。两者都保证拖动中不重绘，差别只在拖动中是否实时看到页面缩放。建议先按 transform 方案做原型，验收不通过就切换，不继续叠加第三套逻辑。
2. **取消语义**：正常释放/系统取消提交最后宽度，Escape 恢复拖动前宽度。若产品希望系统取消也回滚，只需改控制器 `pointercancel` 分支，不影响布局方案。
3. **宽度过渡**：建议彻底取消承载 PDF/iframe 的重型宽度动画。若设计不接受瞬时开合，只能把动画限制在空壳/透明层，不能让内容宽度连续 300ms 变化。
4. **聊天离屏跳过**：先用 `content-visibility: auto`，不立即重写完整虚拟列表。需要接受“浏览器记住首次高度”的实现边界，并用自动滚动与跳转用例兜底；若未来超长会话仍不达标，再独立立项真正窗口化。
5. **共享控制器落点**：应沉到通用 UI 层，供阅读器、文库和浮动面板共用；不要为了少改 import 继续复制 `reader/usePointerDragResize.ts`。这是局部接口整理，不触发 ADR 重开。

## 10. 复现记录

本次研究使用仓库内 `.tmp-work/` 的临时隔离夹具与脚本生成测量，未写入用户真实数据，也未把测量脚本或截图纳入提交。临时脚本在实验结束后清理；后续按批次 0 将必要夹具固化进可选性能测试。

复现要点：

1. 用独立 user-data-dir 启动当前构建，导入 30 页 PDF，并注入 480 个含段落/表格/KaTeX 公式的 MinerU 块和 48 条问答记录（含 HTML 回答）。
2. 设置阅读分栏 50%、问答栏 520px，等待 PDF 和块渲染稳定。
3. 对两条分隔条分别派发 `pointerdown`、1.4 秒 8ms 间隔的 `pointermove`、`pointerup`；同时记录 rAF、longtask 与 Chromium Performance 指标。
4. 重复 3 次并对比空闲基线；任何方案修改后用同一夹具、同一 Electron 版本重跑。

## 11. 实施与验证结果（2026-12-19，v0.6.22）

### 11.1 实际落地方式

- **共享控制器**：`src/ui/paneResizeSession.ts` 统一 rAF 合并、1px 抖动过滤、Pointer Capture、`pointercancel` / `blur` / `lostpointercapture` / `buttons === 0` 收尾、Escape 取消与卸载清理；`usePointerDragResize` 保留为薄适配，阅读器、问答侧栏、文库栏宽和浮动问答均接入共享会话。
- **阅读分栏**：采用计划允许的“冻结裁剪预览”落地——拖动开始时记录左右窗格内容宽度，拖动中只改变外层比例并由 `overflow: clip`/`contain` 裁剪，避免逐帧重排 PDF、结构块和问答内容；释放后一次提交比例与存储。未在预览期压缩内部内容宽度。
- **问答侧栏与浮窗**：问答侧栏使用不透明原生窗格背景（取消 `backdrop-filter`）、固定内容宽度，以及轻量填充层和分隔条 `translate3d` 位移预览；不再对聊天子树批量写拖动样式，拖动期间不触发聊天子树提交。主区域宽度变化及拖动释放/取消都会按 `max(280, min(9999, mainWidth - 120))` 重新夹取，非拖动 `resize` 仅在宽度变化时持久化一次。浮动面板提交与取消都按当前视口重新夹取，标题拖动中窗口缩放不写存储。
- **PDF 与结构块**：fit 预设使用 PDF viewer 顶层 CSS `transform: scale()` 预览（原点 `50% 0`，保留原布局盒与滚动范围）；数字缩放与几何信息不可用时回退冻结裁剪。`ResizeObserver` / `MutationObserver` 拖动期只标脏，释放后每窗格单次 final fit/update 与 host 同步；`pagesinit` 与释放时缩放请求合并为一次最终操作，保留用户缩放优先。结构块冻结高度表、长选区虚拟窗口扩张、公式溢出与编号宽度观察器，释放后恢复选区、锚点并统一重测。
- **文库与其他热点**：文库分类/详情栏宽使用未注册的 CSS 变量预览，未拖动轴继续引用已提交宽度；分类/查询刷新、阅读进度、摘要、MinerU 状态、原生文献更新、热力图与文件位置探针延迟到释放后合并提交，首屏与全库快照请求也会合并查询期间到达的原生论文/摘要 revision。图谱力参数滑杆拖动只改本地草稿，偏好持久化 280ms 尾随合并并在卸载/页面离开时刷新。
- **问答流式与离屏**：Markdown 按稳定块/尾段拆分并隔离流式前缀缓存；HTML 流式期只显示有界源码预览，收流后一次挂载 iframe；已完成聊天行启用 `content-visibility: auto`，排除流式、悬停、焦点和展开区域。自动贴底逻辑提取为 `useReaderChatAutoScroll.ts`，拖动期流式增量只标记待贴底，释放后合并校正。

### 11.2 自动化门禁

- `npm run lint`、`npm run typecheck`、`npm run build`、`npm run version:check`、`git diff --check`：通过。
- `npm test`：2,587 项，2,573 项通过、0 项失败、14 项可选 opt-in 跳过；新增/更新的定向用例覆盖共享控制器、阅读分栏、助手栏窗口缩放夹取、文库栏宽与初始化/全库 revision 竞态、浮动面板拖动中缩放、图谱偏好、PDF/块收口与合并操作、流式 Markdown/HTML 和文件位置探针。
- `PAPERQUAY_PERF=1 node --test tests/readerPaneResizePerf.test.mjs`：连续三轮通过。
- `PAPERQUAY_READER_LAYOUT=1 node --test tests/mineruReaderLayout.test.mjs`、UI 对比度/设计令牌/最小宽度检查、浅深主题 axe 扫描、MCP bundle 与 `mcp-doctor --ci` 9/9 通过。

### 11.3 实测结果（三轮轮内中位数）

| 场景 | 帧间隔 P95 | 主线程 Task | Script | Layout | LayoutCount | 拖动期内容提交 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 阅读分栏拖动 | `18.8ms`（轮内 `12.6–18.8ms`） | `301.2ms`（`228.2–332.3ms`） | `19ms`（`18.5–22.1ms`） | `20.1ms`（`15.3–21.8ms`） | `92`（`55–92`） | React commit / PDF draw / iframe load / block measure / 宽度存储写入均为 0 |
| 问答侧栏拖动 | `25ms`（轮内 `25–25ms`） | `234.6ms`（`218.7–249.4ms`） | `20.4ms`（`19–21.7ms`） | `1.7ms`（`1.5–2.0ms`） | `6`（三轮均为 `6`） | React commit / PDF draw / iframe load / block measure / 宽度存储写入均为 0 |

对比计划基线：阅读分栏 Task 从 `952ms` 降至 `301.2ms`、布局从 `94ms / 123` 次降至 `20.1ms / 92` 次，P95 三轮中位数为 `18.8ms`（与基线持平，轮内最低 `12.6ms`，所有轮次均 `≤ 25ms`）；问答侧栏 P95 从 `62.5ms` 降至 `25ms`、Task 从 `1041ms` 降至 `234.6ms`、布局从 `190ms / 722` 次降至 `1.7ms / 6` 次。三轮最大帧在阅读为 `18.8–25ms`、问答为 `25.1ms`，无 `> 50ms` 长帧，Task 最高 `332.3ms`，均低于 `490ms` 目标预算。

### 11.4 验证边界

- 基准运行于 `1440×922`、`--disable-gpu` 的隔离 Electron，并显式禁用后台/遮挡节流，确保离屏测试窗口从头至尾持续渲染；不属于真实 GPU 帧率测量。
- 尚未执行真实 GPU 桌面在 60/120/144Hz、不同缩放比例、长选区/超宽表格及真实安装版上的体感验收；发布后需由作者在实际桌面环境复核。
- 本地环境检查中 `npm run mcp:doctor` 为 0 fail、5 warn（本机已安装配置的 bundle 仍为 v0.6.21），`npm run skills:check` 仅报告外部技能目标的 5 个版本元数据滞后；仓库技能契约测试 9/9 通过，按边界未覆盖本机全局安装与外部技能目标。
