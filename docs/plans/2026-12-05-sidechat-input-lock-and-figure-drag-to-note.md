# PaperQuay 侧边问答偶发无法删除编辑与文献图片拖拽插入笔记修复计划

- 日期：2026-12-05
- 状态：**已实施并随 `v0.5.5`（`43463dd`）发布；构建与自动化回归通过，Windows 桌面实机验收待执行**
- 代码基线：`main` `e54c404`（`v0.5.4`；关键依赖 `pdfjs-dist@4.8.69`、`@tiptap/*@3.23.6`、`electron@42.2.0`）
- 问题来源：用户实机反馈两项高频阅读写作痛点
  1. 侧边问答偶发无法删除编辑的内容，要提问的内容无法删除修改；
  2. 将文献的图片拖拽插入笔记的过程中存在问题。
- 关联文档：
  - [2026-12-02 知识库检索、知识图谱、侧边会话与内置 Prompt 综合优化计划](2026-12-02-rag-graph-sidechat-prompts-optimization.md)
  - [2026-11-05 阅读器聊天失败消息与复制修复计划](2026-11-05-reader-chat-failed-message-and-copy.md)

---

## 0. 结论与源码核验台账（先看这一页）

经对渲染层、PDF.js 依赖源码、Tiptap/ProseMirror 拖放引擎、Electron preload 与笔记持久化链路的逐行核验，两个表面看似独立的问题**实际存在一条隐蔽的跨模块级联链路**（向笔记或侧边问答拖入图片文件时，`drop` 事件未阻断冒泡，会被 PDF.js 全局 `document` 监听截获并悄悄将 PDF 批注器切入 `STAMP` 编辑态，随后直接引爆侧边问答无法删除编辑），同时各自还叠加了组件级与数据闭环级缺陷。

### 0.1 问题根因总览台账

| 编号 | 归属问题 | 级别 | 核验结论 | 源码位置与实锤机制 |
| :--- | :--- | :--- | :--- | :--- |
| **F1** | 问题 1（主因） | **P0** | **源码 + 运行时实锤** | `pdfjs-dist@4.8.69` 的 `AnnotationEditorUIManager` 在 `window` 注册全局 `keydown`（`node_modules/pdfjs-dist/build/pdf.mjs:1951, 2312`），其 `textInputChecker`（`L1870-1880`）**只排除了 `<input type="text/number">`，漏排 `<textarea>` 与 `contenteditable`**。只要任一已挂载 PDF 实例（含后台隐藏标签页）的批注模式 `mode !== NONE`，侧边问答提问框与消息编辑框内的 `Backspace`、`Delete`、`Ctrl+A`、`Ctrl+Z`、`Ctrl+Y` 全部会被 `KeyboardManager.exec`（`L1763-1787`）拦截并 `preventDefault()`；同时 `setEditingState(true)`（`L2513-2523`）在 `document` 上注册的无条件 `copy`/`cut`/`paste` 监听（`L2329-2337, 2384-2410`）会一并阻断 `Ctrl+C`/`Ctrl+X`/`Ctrl+V`。 |
| **F2** | 问题 1 & 2（跨问题级联因） | **P0** | **源码实锤** | `AnnotationEditorUIManager` 构造时**即使在 `NONE` 模式**也无条件向 `document` 注册 `dragover`/`drop`（`pdf.mjs:1950, 2343-2383`），且首页渲染即通过 `AnnotationEditorLayer` 注册了处理所有 `image/*` MIME 的 `StampEditor`（`pdf_viewer.mjs:6141-6154`、`pdf.mjs:19027-19041, 19699`）。但笔记编辑器（`src/features/notes/editor/images.ts:34`）与侧边问答（`src/features/reader/assistantSidebarChat.tsx:2114`）在 `handleDrop` 中仅调 `preventDefault()` **未调 `stopPropagation()`**。向笔记或侧边问答拖入图片文件后，事件冒泡到 `document`，触发 `StampEditor.paste` → `pasteEditor(STAMP)`（`pdf.mjs:20079-20081`）→ **静默将 PDF.js 内部切入 `STAMP (13)` 模式并往 PDF 页面盖章**；而 React 工具栏状态仍显示「选择联动」，`pdfViewer.#annotationEditorMode` 仍是 `NONE`（`pdf_viewer.mjs:8294` 甚至导致再切回 `NONE` 直接短路失效），直接触发 **F1** 导致问答输入框再也删不了字。 |
| **F3** | 问题 1（触发放大器） | **P0** | **源码实锤** | ① **后台标签页污染**：`DocumentReaderTab.tsx:186` 通过 `hidden={!isActive}` 保活全部已开文献标签页，而 `usePdfAnnotations.ts:242-262` 未在 `active === false` 时退出 PDF 批注模式，任一后台标签页停在「文本/手写」工具就会全局劫持当前前景标签页的问答输入；② **高亮异常滞留**：`usePdfAnnotations.ts:176-223`（`handleCreatePdfHighlight`）临时切 `HIGHLIGHT` 后缺少 `try ... finally` 复位 `NONE`，中途异常会让 PDF.js 永久卡在 `HIGHLIGHT` 态。 |
| **F4** | 问题 1（叠加次因） | **P1** | **源码实锤** | `src/hooks/useImeSafeTextareaValue.ts:20-85` 与 `assistantSidebarChat.tsx` 存在 4 处 IME/受控态失步：① `isComposingRef` 仅在 `compositionend`/`blur` 复位，`handleChange` 未核对 `event.nativeEvent.isComposing`，在 Windows 输入法异常中断或点击带 `onMouseDown={e => e.preventDefault()}` 的 `/`、`@` 弹层（`assistantSidebarChat.tsx:2768, 2791`）后容易卡死 `true`，吞掉外部赋值、阻止非删减修改回写并锁死 `Enter`；② Zustand store `setTabField`（`useReaderQaStore.ts:98`）对同值 `Object.is('', '')` 短路，导致未同步到 store 的草稿在 `submitQaTurn` 调 `setQaInput('')` 后无法清空残留；③ 模板/建议词直接调 `onInputChange` 绕过本地草稿同步；④ `assistantSidebarChat.tsx:2378-2390` 每次按键强制 `textarea.style.height = '0px'`，易在 Windows IME 组合期抖动候选框与滚动位置。 |
| **F5** | 问题 2（拖拽起点缺陷） | **P0** | **源码实锤** | ① `src/features/blocks/blockViewerContent.tsx:578-592`（`AssetFigure`）将 `<img src={dataUrl}>` 包在 `<button type="button" onClick={() => setPreviewOpen(true)}>` 内：落在 `object-contain` 留白区无法起拖且松手误弹放大弹窗，落在图片像素上也无自定义 `onDragStart` 结构化载荷（丢失论文/页码/块/图注信息）且原生 `dataTransfer.files` 为空；② `BlockPdfCropViewer`（`L1090-1098`）同样缺少结构化拖拽载荷；③ 左侧 PDF 视图为 `<canvas>` 无法原生拖图，且右键「整块加入笔记」（`usePdfBlockOverlay.tsx:547-566`、`BlockViewer.tsx:799-821`）对无图注纯图块直接 `disabled`，有图注也只插文字锚点不插图。 |
| **F6** | 问题 2（笔记落点高度塌陷） | **P0** | **源码实锤** | `NoteEditor.tsx:1051-1059` 与 `src/app/index.css:943-958` 中，`.pq-note-editor-body` 非 Flex 容器，`.pq-tiptap-editor` 仅设 `min-height: 100%`（`height: auto`），导致子元素 `.ProseMirror` 的 `min-height: 100%` 按 CSS 规范退化为内容高度（空笔记/短笔记仅顶部 ~60–100px）。用户将图片拖到空白笔记中部或下方时根本不在 `.ProseMirror` 命中区内，光标显示禁止且松手无任何反应。 |
| **F7** | 问题 2（拖放解析与插入缺陷） | **P0** | **源码 + Node 实测实锤** | ① `src/features/notes/editor/images.ts:28-37` 的 `handleDrop` 只认 `dataTransfer.files`，对文献 DOM 图片（仅有 `text/html` / `text/uri-list`）直接 `return false`，回退 ProseMirror 默认 `parseFromClipboard`（`prosemirror-view:3769, 2819-2891, 3675-3681`）；当缺少 `text/html` 或落点在代码块内时，会把几十万字符的 `data:image/...;base64,...` 原始文本直接贴进笔记，且 HTML 片段容易夹带 `AssetFigure` 按钮内「放大 / Zoom」杂讯；② `noteEditorUtils.ts:1250-1285`（`insertImageFilesIntoView`）把 `posAtCoords` 得到的行内坐标直接传给 `state.tr.insert(pos, imageNode)`，未用 `dropPoint` 对齐块边界（实测直接将单词 `"hello world"` 劈成 `"hel"` + 图 + `"lo world"`，代码块同样被拦腰劈断），且异步读取后未校验 `view.isDestroyed`、失败仅 `console.error` 无 toast；③ `electron/preload.cjs:41-112` 在 `window` 层监听所有 `'Files'` 拖放，未 `stopPropagation` 时也会触发隐藏文库页的拖拽态闪烁。 |
| **F8** | 问题 2（存储与同步闭环缺口） | **P1** | **源码实锤** | ① `electron/backend/noteVault.cjs:471-474` 将图片节点导出为 `![image](${src})`，但 `src/shared/markdownToTiptap.cjs:23-209` **完全未实现 Markdown 图片语法解析**（`L88` 仅匹配 `[text](url)`），导致从 Vault 回读或 `contentText` 回退重建时所有图片退化为 `!` + 链接文本；② 超大图以原始 Base64 写入易触发 `NOTE_EDITOR_DRAFT_MAX_BYTES`（4 MiB，`noteEditorUtils.ts:76-77, 229-232`）静默丢草稿，且在文末插图后未保证存在可编辑后置段落。 |

```mermaid
flowchart TD
  subgraph Trigger["隐藏级联链路（连接问题 1 与问题 2）"]
    D1["拖入图片到笔记 / 侧边问答"] --> D2["images.ts / assistantSidebarChat.tsx<br/>只调 preventDefault 未调 stopPropagation"]
    D2 --> D3["drop 冒泡到 document<br/>pdfjs AnnotationEditorUIManager.drop"]
    D3 --> D4["StampEditor.paste -> updateMode(STAMP)<br/>静默切入 13 号编辑态（工具栏仍显示选择联动）"]
  end

  subgraph OtherTriggers["其他触发进入 PDF 批注态的路径"]
    T1["前景/后台 PDF 标签启用 文本/手写 工具"] --> M1["AnnotationEditorUIManager.#mode !== NONE"]
    T2["handleCreatePdfHighlight 抛错缺少 finally"] --> M1
    D4 --> M1
  end

  M1 --> K1["window keydown: textInputChecker 漏排 textarea/contenteditable<br/>Backspace / Delete / Ctrl+A / Ctrl+Z 被 preventDefault"]
  M1 --> K2["document copy/cut/paste 无条件 preventDefault<br/>Ctrl+C / Ctrl+X / Ctrl+V 全部失效"]
  K1 --> S1["现象 1：侧边问答偶发无法删除与修改提问内容"]
  K2 --> S1
```

---

## 1. 关键设计决策（D1–D4，待确认）

| 编号 | 决策项 | 推荐方案 | 未采用备选 |
| :--- | :--- | :--- | :--- |
| **D1** | PDF.js 全局键盘/剪贴板/拖放事件的隔离方案 | **双层防护**：① 在 `src/features/pdf/pdfJsAnnotationGuard.ts` 对 `AnnotationEditorUIManager.prototype` 的 `keydown`/`keyup`/`copy`/`cut`/`paste`/`dragOver`/`drop` 安装幂等作用域守卫（通过 `WeakMap` 绑定 `{ container, isActive }`，不碰私有字段）：隐藏标签直接跳过、PDF 容器外任意可编辑控件直接跳过、默认屏蔽 PDF.js 的全局图片 `drop` 自动切 `STAMP` 模式；② 同步加固 `usePdfAnnotations.ts`（`finally` 复位、失活标签退出批注态、同步 `annotationeditormodechanged`）并在笔记与侧边问答消费 `drop` 时补齐 `stopPropagation()`。 | 仅在侧边问答 `<textarea>` 自己 `stopPropagation()`（无法保护 `NoteEditor`、搜索框、重命名框、消息编辑框，也不能阻止 PDF.js 截获笔记拖图并向 PDF 盖章）。 |
| **D2** | 文献图片拖拽插入笔记的载荷协议与交互覆盖 | **结构化 MIME + 多路兜底 + 右键/按钮补齐**：① 文献图块（`AssetFigure`、`BlockPdfCropViewer`、大图预览）使用独立非 `<button>` 拖拽容器，显式 `draggable={true}`，在 `onDragStart` 写入自定义 `application/x-paperquay-figure`（含 `src`/`alt`/`caption`/`paperId`/`pageIndex`/`blockId`/`bbox`）并保留干净 `text/html` 兼容；② `NoteEditor` 撑满整个编辑体高度并接管容器级 `dragover`/`drop`，按「自定义文献图载荷 → `Files` → 干净 `text/html` `<img>` → `data:image/` URI」顺序解析，统一经 `dropPoint` 安全插入块级 `image` 节点并在文末补空段；③ 为 PDF 视图与结构块补齐「将此图插入笔记」右键/按钮入口（对 `image` 块不再 `disabled` 或仅插文字）。 | 仅修补 `images.ts` 解析原生 `text/html`（仍存在 `<button>` 留白起拖失败与误弹放大弹窗、PDF `<canvas>` 无法插图、丢失图注/来源信息等痛点）。 |
| **D3** | 插入笔记图片的存储形态与大小策略 | **向后兼容的 `data:` URL + 客户端有界优化 + Markdown 往返解析**：本次保持 `contentJson` 中的 `image.attrs.src` 为 `data:image/...`（不改 SQLite 表结构，零 `.pqbackup` 与旧数据兼容风险），对超大拖入图片做尺寸/质量有界压缩（如长边超 `2400px` 或原始字节超 `1.5 MB` 时转高质量 PNG/WebP，超过 `8 MB` 硬上限时给出明确双语 toast），并补齐 `src/shared/markdownToTiptap.cjs` 的 `![alt](src)` 双向解析。本地独立 `note-assets/` 资源存储留作后续独立演进。 | 本次同步引入全新 `note-assets/` 目录与自定义协议 + 改造备份打包器（改动面大，风险高，会拉长核心止血周期）。 |
| **D4** | `useImeSafeTextareaValue` 与侧边问答编辑框加固方式 | **保留 hook、重构为原生 `isComposing` 自愈 + 命令式同步**：在 `handleChange` 依据 `nativeEvent.isComposing` 自动解除卡死的 `isComposingRef`，暴露 `setValue`/`clear` 给模板/`@` 指令/发送清空使用（打破 Zustand `Object.is('', '')` 同值短路残留），`ChatMessageRow` 的「编辑并重发」框同步接入该 hook 与标准快捷键，自动增高改为不破坏 IME 光标与滚动的 `useLayoutEffect`。 | 直接移除 `useImeSafeTextareaValue` 退回裸受控 `<textarea>`（在 Windows Electron 中文输入法下容易重现早年 `0.1.23` 修复过的拼写期重渲染吞字问题）。 |

---

## 2. 分批次实施路线

不新增任何外部 npm 依赖，不改动 SQLite 表结构与 `.pqbackup` 格式，拆为 **3 个高内聚批次**，每批合入前均跑通 `npm run build && npm test`（涉及前端交互改动同步跑 `npm run lint`）并完成桌面实机验收：

| 批次 | 主题 | 建议分支 | 预估工作量 | 核心交付 |
| :--- | :--- | :--- | :--- | :--- |
| **Batch 1（P0）** | 止血：PDF.js 全局事件隔离与侧边问答输入彻底解锁 | `fix/pdfjs-event-isolation-and-sidechat-input` | 1–1.5 人日 | 新增 `pdfJsAnnotationGuard.ts` 隔离 `AnnotationEditorUIManager` 全局键盘/剪贴板/拖放事件；加固 `usePdfAnnotations.ts` 生命周期；在 `assistantSidebarChat.tsx` 与 `images.ts` 补齐 `stopPropagation()`；重构 `useImeSafeTextareaValue.ts` 解决 IME 卡死与同值不清空；补齐单元测试与 DOM 集成测试。 |
| **Batch 2（P0）** | 体验闭环：文献图片拖拽插入笔记全链路修复 | `fix/figure-drag-drop-to-note-editor` | 1.5–2 人日 | 重构 `AssetFigure` 与 `BlockPdfCropViewer` 摆脱 `<button>` 拖拽冲突并输出 `application/x-paperquay-figure` 载荷；修复 `NoteEditor` / `index.css` 短笔记区高度塌陷与容器级拖放区；升级 `editor/images.ts` 与 `noteEditorUtils.ts` 支持多载荷解析、`dropPoint` 块边界安全插入、防劈裂、自动补空段、拖拽视觉指示与超限提示；补齐图片块「插入图片到笔记」入口。 |
| **Batch 3（P1）** | 持久化一致性：Markdown 图片往返、大图收敛与全量回归 | `fix/note-image-roundtrip-and-regression` | 1 人日 | 在 `src/shared/markdownToTiptap.cjs` 实现 `![alt](src)` 块级/行内解析（打通 `noteVault.cjs` 双向同步）；增加超大拖入图片的客户端尺寸/字节有界收敛；补齐端到端集成测试与 Windows 桌面实机验收清单。 |

---

## 3. 详细技术方案

### 3.1 Batch 1（P0）：PDF.js 全局事件隔离与侧边问答输入解锁

#### 3.1.1 新建 `src/features/pdf/pdfJsAnnotationGuard.ts`
- **目标**：在不 fork `pdfjs-dist`、不触碰 `#private` 字段的前提下，彻底阻止 `AnnotationEditorUIManager` 越权劫持 PDF 容器之外（及后台隐藏标签页）的键盘、剪贴板与拖放事件。
- **核心设计**：
  1. 维护实例注册表：
     ```ts
     export interface PdfAnnotationUiManagerScope {
       container: HTMLElement;
       isActive: () => boolean;
       allowImageDropStamp?: boolean; // 默认 false：PaperQuay 工具栏未提供 Stamp 工具
     }
     const uiManagerScopes = new WeakMap<object, PdfAnnotationUiManagerScope>();
     ```
  2. 提供幂等安装函数 `installPdfJsAnnotationGuard()`（在 `usePdfDocumentLifecycle.ts` 创建 `new PdfJsViewer(...)` 之前调用一次）：
     - 包装 `AnnotationEditorUIManager.prototype` 的以下 7 个公开可写方法（已在 `pdfjs-dist@4.8.69` 运行时核验全部 `writable: true`）：
       - **`keydown(event)` / `keyup(event)`**：
         - 若已注册 `scope` 且 `!scope.isActive()`（隐藏/非当前标签页）：直接 `return`。
         - 若 `isEditableTarget(event.target)`（覆盖 `textarea`、`input`、`select`、`[contenteditable="true"]`、`.ProseMirror`、`[role="textbox"]`）且 `!(scope?.container.contains(event.target as Node))`：直接 `return`（保留 PDF 自身 FreeText 批注框内输入正常，彻底放行侧边问答、笔记编辑器、搜索框、弹窗输入）。
         - 即使 `event.target` 不是可编辑元素，若 `document.activeElement` 位于 `scope.container` 外部且属于可编辑控件，同样直接 `return`。
       - **`copy(event)` / `cut(event)` / `paste(event)`**：
         - 若 `!scope?.isActive()`：直接 `return`。
         - 若 `event.target` 与 `document.activeElement` 均不在 `scope.container` 内（或任一为容器外部可编辑元素）：直接 `return`（彻底解决打开 PDF 批注后侧边问答/笔记无法 `Ctrl+C`/`Ctrl+X`/`Ctrl+V`）。
       - **`dragOver(event)` / `drop(event)`**：
         - 若 `!scope?.isActive()` 或 `!scope.container.contains(event.target as Node)`：直接 `return`。
         - 当 `scope.allowImageDropStamp !== true` 时直接 `return`，防止意外把图片文件拖过 PDF 区域时悄悄切入无工具栏入口的 `AnnotationEditorType.STAMP (13)` 模式。
  3. 在 `usePdfDocumentLifecycle.ts` 的 `handleAnnotationEditorUiManager`（`L364-373`）中调用 `registerPdfAnnotationUiManager(event.uiManager, { container, isActive: () => activeRef.current })`，并在 cleanup 时解除注册。

#### 3.1.2 加固 `src/features/pdf/hooks/usePdfAnnotations.ts` 与 `usePdfDocumentLifecycle.ts`
- **修复高亮创建异常滞留（`usePdfAnnotations.ts:197-223`）**：
  - 将 `pdfViewer.annotationEditorMode = { mode: HIGHLIGHT }` 到切回 `NONE` 包进 `try { ... } finally { ... }`，确保无论 `highlightSelection` 是否抛错，退出时一律恢复 `AnnotationEditorType.NONE`（且同步校验 `uiManager` 状态）。
- **修复后台标签页遗留编辑态（`usePdfAnnotations.ts:242-262`）**：
  - 当 `active` 从 `true` 变为 `false`（切换文献标签页或切到文库/笔记/图谱工作区）时，自动调用 `uiManager?.commitOrRemove?.()`、`uiManager?.unselectAll?.()`；并将 `pdfViewer.annotationEditorMode` 暂切回 `NONE`（同时同步 `editorTool` 或在重新激活 `active === true` 时按需恢复，推荐直接复位 `editorTool` 为 `'none'`，避免切回标签页时误触涂抹）。
- **监听 `annotationeditormodechanged` 防止状态漂移**：
  - 在 `usePdfDocumentLifecycle.ts` 或 `usePdfAnnotations.ts` 同步监听 PDF.js 实际模式变化，若出现非工具栏支持的模式（如 `STAMP`）及时纠正回 `NONE`。

#### 3.1.3 阻断消费端 `drop` 冒泡
- `src/features/reader/assistantSidebarChat.tsx:2108-2121`（`handleDrop`）与 `handleDragOver`（`L2093-2102`）：在确认处理拖放后同时调用 `event.preventDefault()` 与 **`event.stopPropagation()`**。
- `src/features/notes/editor/images.ts:28-37`（`handleDrop`）：确认接管后同时调用 `event.preventDefault()` 与 **`event.stopPropagation()`**。
- `electron/preload.cjs:56-107`（`createDropSubscription`）：若事件已 `event.defaultPrevented`（已被笔记编辑器或侧边问答显式接管消费），不再重复向隐藏文库页广播 `enter`/`over`/`drop` 与 `approve-read-paths`。

#### 3.1.4 重构 `src/hooks/useImeSafeTextareaValue.ts` 与侧边问答输入框
- **`useImeSafeTextareaValue.ts` 改造点**：
  1. **原生 `isComposing` 自愈**：在 `handleChange` 中读取 `const nativeComposing = Boolean((event.nativeEvent as InputEvent | undefined)?.isComposing)`；若 `isComposingRef.current && !nativeComposing`，自动将 `isComposingRef.current = false`，立即恢复同步，防止 Windows IME 漏发 `compositionend` 造成永久锁死。
  2. **增加命令式同步 API**：返回 `setValue(nextValue: string)` 与 `clear()`，原子执行 `isComposingRef.current = false; draftValueRef.current = nextValue; setDraftValue(nextValue); onValueChange(nextValue);`。
  3. **解决同值清空失效**：增加可选 `resetSignal?: number`（或在 `ChatWorkspacePanel` 发送成功回调后显式调用 `composerInput.clear()`），不再单纯依赖 `useEffect([value])` 监听 `value` 变化，根除 Zustand `Object.is('', '')` 跳过渲染导致的已发送文本残留。
  4. **窗口失焦兜底**：监听 `window` 的 `blur` 事件，若 `isComposingRef.current` 仍为 `true` 则复位并把当前 DOM `value` 刷回父层。
- **`src/features/reader/assistantSidebarChat.tsx` 改造点**：
  1. 快捷模板按钮（`L2620, L2770`）、推荐问题按钮（`L2638`）、`@` 定向指令按钮（`L2794`）、`Tab` 自动补全（`L2821`）全部改用 `composerInput.setValue(...)` 替代直接调 `onInputChange(...)`。
  2. `onSubmit` 触发前确保同步当前最新文本，若 `onSubmit` 接受发送后（或点击发送按钮后）同步重置组合态；保持 `readerChatInputOverride.test.mjs` 契约完全兼容。
  3. 自动增高逻辑（`L2378-2390`）改为 `useLayoutEffect`，记录并恢复 `scrollTop`，在文本仅在单行内且内容未换行或正在 IME 组合时避免无谓的 `height = '0px'` 闪烁重排。
  4. `ChatMessageRow` 中的「编辑并重发」`<textarea>`（`L1366-1372`）同样接入 `useImeSafeTextareaValue`，补齐 `Escape` 取消与 `Ctrl/Cmd+Enter` 保存重发支持。

---

### 3.2 Batch 2（P0）：文献图片拖拽插入笔记全链路修复

#### 3.2.1 定义统一的文献图片拖拽协议 `src/features/notes/editor/figureDrag.ts`
- 新建共享辅助模块 `figureDrag.ts`（同时供 `BlockViewer`、`BlockPdfCropViewer`、`NoteEditor` 复用）：
  - 自定义 MIME 常量：`export const PAPERQUAY_FIGURE_DRAG_MIME = 'application/x-paperquay-figure';`
  - 结构化载荷接口 `DraggedPaperFigurePayload`：
    ```ts
    export interface DraggedPaperFigurePayload {
      src: string;              // data:image/...（校验仅允许安全图片协议 data:image/ 或 http(s):）
      alt: string;              // 清理后的图注/标题
      title?: string;
      paperId?: string;
      workspaceId?: string;
      pageIndex?: number;
      blockId?: string;
      caption?: string;
    }
    ```
  - 提供 `writeFigureDragPayload(dataTransfer, payload, dragElement?)`：
    - 写入 `PAPERQUAY_FIGURE_DRAG_MIME` JSON；
    - 写入干净的 `text/html`（仅 `<img src="..." alt="...">`，不含 `<button>` 或「放大」按钮文本）；
    - 不向 `text/plain` 塞入几百 KB 的原始 Base64，仅写入简短可读描述（如图注或 `[Figure]`），避免误拖入纯文本框时刷屏卡死；
    - 设置 `dataTransfer.effectAllowed = 'copy'`，并按需设置合理尺寸的 `setDragImage`。
  - 提供 `extractDroppedImages(dataTransfer)`，按严格优先级解析，返回标准化图片输入列表（`File[]` 或 `{ src, alt, title, caption? }[]`）：
    1. **`PAPERQUAY_FIGURE_DRAG_MIME`**：直接还原完整文献图载荷；
    2. **`Files`（`getImageFilesFromDataTransfer`）**：本地拖入的图片文件；
    3. **`text/html`**：通过 `DOMParser` 解析提取 `<img src="...">`（仅放行 `data:image/`、`blob:`、`https?://`，严禁 `javascript:`/`file:`，自动剔除多余包裹节点）；
    4. **`text/uri-list`**：仅当条目严格匹配 `^data:image\/[a-zA-Z0-9.+-]+;base64,` 或常见图片 URL 后缀时转为图片节点，**阻止把原始 Base64 文本按纯文本插入正文**。

#### 3.2.2 重构文献图片源组件（`src/features/blocks/blockViewerContent.tsx`）
- **改造 `AssetFigure`（`L572-638`）**：
  1. **移除包裹 `<img>` 的 `<button>`**：改用语义容器 `<div className="group relative ...">` + `<img src={dataUrl} alt={label} draggable onDragStart={...} onDragEnd={...} onClick={...} />`，并将右上角「放大 / Zoom」改为真实可点击小按钮（同时保留点击图片非拖拽时放大预览）。
  2. **拖拽防误触保护**：用 `draggingRef` / `dragEndedAtRef` 记录拖拽生命周期，`onDragStart` 标记拖拽开始并调用 `writeFigureDragPayload`，`onDragEnd` 延迟 120ms 清除标志，彻底杜绝拖完图片松手误弹放大预览 `Dialog`。
  3. **拖拽提示与辅助按钮**：悬停在图片上时，右上角提供清晰的「拖拽可插入笔记」轻提示或一键「插入笔记」快捷图标（与「放大」并列），降低用户发现成本。
- **改造 `BlockPdfCropViewer`（`L1089-1100`）与放大预览图（`L631, L1124`）**：
  - 为原版 PDF 切片 `<img>` 同样挂载 `draggable` 与 `onDragStart`（写入 `PAPERQUAY_FIGURE_DRAG_MIME`，带当前 `block.pageIndex`、`block.blockId`、`caption`），支持将高清矢量切片直接拖入笔记。
- **贯通来源上下文**：
  - 将 `block`（`pageIndex`、`blockId`）与可选 `captionText` 从 `BlockItem` → `ImageContent`/`TableContent` → `AssetFigure` 透传，供 `writeFigureDragPayload` 写入准确 `alt`/`title`。

#### 3.2.3 补齐 PDF 视图与结构块的「插入图片到笔记」辅助入口
- 针对左侧 PDF 视图（`<canvas>` 无法原生拖图）以及用户单栏阅读未展开右侧笔记时的场景：
  - `src/features/blocks/BlockViewer.tsx:799-821` 与 `src/features/pdf/hooks/usePdfBlockOverlay.tsx:547-566`：
    - 当 `block.type === 'image'`（或表格截图）时，「整块加入笔记」不再因无文本 caption 而 `disabled`；
    - 新增或扩展 `pendingImageInsert` / `handleInsertFigureToNote(block)` 链路：优先读取 MinerU 图片资源 `loadMineruAssetDataUrl`，无资源时回退 `getPdfBlockCropDataUrl(pdfSource, block)`，自动打开右侧笔记面板并将图片（可选附带图注与来源锚点）插入当前笔记光标处。

#### 3.2.4 修复笔记编辑器高度塌陷、容器级拖放与块级安全插入
- **修复短笔记/空笔记高度塌陷（`src/app/index.css:943-958` & `src/features/notes/NoteEditor.tsx:1051-1059`）**：
  - `.pq-note-editor-body` 改为 `display: flex; flex-direction: column;`；
  - `.pq-tiptap-editor` 设为 `flex: 1 1 auto; display: flex; flex-direction: column; min-height: 100%;`；
  - `.pq-tiptap-editor .ProseMirror` 设为 `flex: 1 1 auto; min-height: 100%;`；
  - 这样即使新建空笔记只有 1 行占位符，整个可见笔记编辑区域都会完整命中 `.ProseMirror`（同时点击下方空白处也能自然聚焦输入，拖放落点覆盖 100% 编辑区）。
- **容器级拖放高亮与兜底（`src/features/notes/NoteEditor.tsx`）**：
  - 在 `editorBodyRef` 上增加 `onDragEnter` / `onDragOver` / `onDragLeave` / `onDrop`：
    - 识别有效图片拖放（`PAPERQUAY_FIGURE_DRAG_MIME`、`Files`、含 `text/html`/`text/uri-list` 的跨面板图片拖放，排除编辑器内部块拖拽 `view.dragging` / `DragHandle`）时显示清晰边框高亮提示（如「松手将图片插入笔记」）；
    - 若 `drop` 落在 `.ProseMirror` 外部的编辑器留白/底部边距上，自动解析为文档末尾插入，并调用 `event.preventDefault(); event.stopPropagation();`。
- **升级 `src/features/notes/editor/images.ts` 与 `src/features/notes/noteEditorUtils.ts`**：
  1. `handleDrop(view, event, _slice, moved)`：
     - 保留 `if (moved) return false;`（确保笔记内部拖拽调整图片块顺序继续走 ProseMirror 原生移动逻辑）；
     - 调用 `extractDroppedImages(event.dataTransfer)`；命中任意图片源时，立即 `event.preventDefault(); event.stopPropagation();`，不再泄漏给 ProseMirror 文本回退或 PDF.js；
     - 同步处理 `handlePaste`：若剪贴板含图片文件或干净 `<img src="data:image/...">` 一并走统一安全插入管线。
  2. **修复 `insertImageFilesIntoView` / 新增 `insertImagesIntoView` 的块级插入算法**：
     - 使用 `@tiptap/pm/transform` 的 **`dropPoint(state.doc, rawPos, new Slice(Fragment.from(imageNode), 0, 0))`** 计算合法块级插入点：
       - 若落点位于段落、标题或代码块内部，`dropPoint` 自动吸附到该块之前或之后（按落点在块内上半/下半位置或直接块边界对齐），**彻底杜绝把文字单词或代码块拦腰劈断**；
       - 若 `dropPoint` 返回 `null`（如不可插块的隔离节点），自动回退到最接近的顶层块之后（`after(1)`）或文档末尾；
     - 插入图片后若图片已是文档最后一个子节点，自动在其后追加一个空 `paragraph` 节点并将光标定位到该空段落（或选中图片但保证按 `Enter`/`ArrowDown` 可顺畅继续输入）；
     - 异步读取 `FileReader` 返回后，必须校验 `!view.isDestroyed && view.dom.isConnected` 且仍为同一篇笔记（传入 `isCurrentSession()` 校验），避免快速切换笔记导致图片串写到另一篇笔记；
     - 读图或插入失败时通过 `emitToast({ tone: 'error', ... })` 明确告知用户，不再静默吞错。

---

### 3.3 Batch 3（P1）：Markdown 图片往返、大图有界收敛与全量回归

#### 3.3.1 补齐 `src/shared/markdownToTiptap.cjs` 的 Markdown 图片解析
- **现状**：`noteVault.cjs:471-474` 导出 `![image](${src})`，但 `src/shared/markdownToTiptap.cjs` 完全未解析 `![alt](src)`，导致 Vault 双向同步或 `contentText` 恢复时图片全部损毁。
- **改动方案**：
  1. 在 `blocks()` 中识别独占一行的 Markdown 图片语法：`^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$`：
     - 仅放行安全 `src`（`data:image/`、`https?://`、合法相对资源路径，拒绝 `javascript:` 等危险协议）；
     - 生成标准 Tiptap 块级节点 `{ type: 'image', attrs: { src, alt: alt || null, title: title || null } }`；
     - 将 `^!\[` 加入 `isSpecial(line)`，防止与前后普通段落粘连。
  2. 同步优化 `electron/backend/noteVault.cjs:471-474` 的序列化：
     - 保留真实 `alt` 与 `title`（如 `![${escapedAlt}](${src})` 而非硬编码 `![image]`），让图注在 Markdown 中可读且往返保真。

#### 3.3.2 客户端拖入大图有界收敛（`src/features/notes/editor/imageOptimize.ts`）
- **目标**：避免直接把 5–15 MB 未压缩 PNG 论文大图以 Base64 塞进 SQLite 与 `localStorage` 草稿（击穿 `NOTE_EDITOR_DRAFT_MAX_BYTES = 4 MiB` 并拖慢 `NoteEditor` 签名/渲染）。
- **策略**：
  - 设定软阈值（例如解码后像素长边 `> 2400px` 或原始字节 `> 1.5 MB`）与硬上限（`8 MB`）：
    - 超过硬上限且压缩后仍超限时，拒绝写入并弹双语 `toast` 提示原因；
    - 处于软阈值区间时，通过离屏 `<canvas>` 等比缩放到长边 `≤ 2400px` 并按透明度选择 `image/webp`（quality `0.88`）或 `image/png`，在不损失公式/坐标轴清晰度的前提下将体积降低 60%–85%；
    - 小于软阈值的图片原样直通（零重编码开销）。

---

## 4. 涉及改动文件清单

| 批次 | 文件路径 | 改动类型 | 说明 |
| :--- | :--- | :--- | :--- |
| Batch 1 | `src/features/pdf/pdfJsAnnotationGuard.ts` | 新增 | `AnnotationEditorUIManager.prototype` 作用域守卫与 `WeakMap` 注册表 |
| Batch 1 | `src/features/pdf/hooks/usePdfDocumentLifecycle.ts` | 修改 | 加载 PDF 前安装 guard，注册/注销 `uiManager` 与 `container`/`activeRef` |
| Batch 1 | `src/features/pdf/hooks/usePdfAnnotations.ts` | 修改 | `handleCreatePdfHighlight` 加 `finally`；失活标签复位批注态；防模式漂移 |
| Batch 1 | `src/hooks/useImeSafeTextareaValue.ts` | 修改 | `nativeEvent.isComposing` 自愈、命令式 `setValue`/`clear`、`window.blur` 兜底 |
| Batch 1 | `src/features/reader/assistantSidebarChat.tsx` | 修改 | 统一经 `composerInput` 同步输入；`handleDrop` 补 `stopPropagation()`；优化自动增高；消息编辑框接入 IME hook |
| Batch 1 | `electron/preload.cjs` | 修改 | 已 `defaultPrevented` 的 `drop`/`dragover` 不再向隐藏文库页重复广播 |
| Batch 2 | `src/features/notes/editor/figureDrag.ts` | 新增 | 文献图片自定义 MIME 载荷读写与多路 `DataTransfer` 安全提取 |
| Batch 2 | `src/features/blocks/blockViewerContent.tsx` | 修改 | 重构 `AssetFigure` 移除外层 `<button>` 冲突；为 `AssetFigure`/`BlockPdfCropViewer` 挂载结构化 `onDragStart` 与防误触放大 |
| Batch 2 | `src/features/blocks/BlockViewer.tsx` | 修改 | 图片块右键/快捷动作支持「插入图片到笔记」 |
| Batch 2 | `src/features/pdf/hooks/usePdfBlockOverlay.tsx` | 修改 | PDF 视图图片块右键支持插入图片到笔记（不再仅限纯文本） |
| Batch 2 | `src/features/reader/hooks/useReaderNotes.ts` | 修改 | 新增/扩展图片块入笔记桥接（支持 `pendingImageInsert` 或锚点+图片组合） |
| Batch 2 | `src/features/notes/NoteEditor.tsx` | 修改 | 容器级拖拽高亮与空白区兜底、处理 `pendingImageInsert` |
| Batch 2 | `src/features/notes/editor/images.ts` | 修改 | 接管多路图片拖放/粘贴，补 `stopPropagation()` |
| Batch 2 | `src/features/notes/noteEditorUtils.ts` | 修改 | 用 `dropPoint` 替代裸 `tr.insert`，补 `view.isDestroyed` 校验、后置空段与失败 toast |
| Batch 2 | `src/app/index.css` | 修改 | 修复 `.pq-note-editor-body` / `.pq-tiptap-editor` / `.ProseMirror` 高度塌陷及拖拽高亮样式 |
| Batch 3 | `src/shared/markdownToTiptap.cjs` | 修改 | 新增块级 Markdown 图片 `![alt](src)` 安全解析 |
| Batch 3 | `electron/backend/noteVault.cjs` | 修改 | 保留 `image` 的 `alt`/`title` 导出 |
| Batch 3 | `src/features/notes/editor/imageOptimize.ts` | 新增 | 超大拖入图片客户端有界压缩与超限拦截 |

---

## 5. 验证与回归测试计划

### 5.1 自动化测试（`tests/` 新增与扩充）

| 测试文件 | 覆盖目标 |
| :--- | :--- |
| `tests/pdfJsAnnotationGuard.test.ts`（新增） | ① 模拟 `AnnotationEditorUIManager` 处于 `FREETEXT`/`INK`/`HIGHLIGHT`/`STAMP` 模式时，侧边问答 `<textarea>` 与 `NoteEditor` `[contenteditable="true"]` 触发 `Backspace`/`Delete`/`Ctrl+A`/`Ctrl+Z`/`copy`/`cut`/`paste` 均**不被 `preventDefault()`**；② 后台隐藏标签页（`isActive() === false`）绝不拦截任何全局事件；③ PDF 自身容器内 FreeText 批注编辑与 Delete 删除批注功能不受破坏；④ 拖入图片文件至 PDF 容器外（或默认禁用 Stamp）不会触发 `updateMode(STAMP)`。 |
| `tests/imeSafeTextareaValue.test.mjs`（新增） | ① 正常中文 IME 组合、选词、退格、Enter 发送；② 漏发 `compositionend` 后收到 `nativeEvent.isComposing === false` 自动自愈并允许删除/编辑/发送；③ 点击模板/`@` 指令与发送清空（含 store 已为 `''` 场景）后无文本残留。 |
| `tests/readerChatInputOverride.test.mjs`（扩充） | 验证 `ChatWorkspacePanel` 组合态点击快捷模板、发送后清空以及 `ChatMessageRow` 编辑并重发框的退格/修改/提交行为。 |
| `tests/noteFigureDragDrop.test.ts`（新增） | ① `writeFigureDragPayload` / `extractDroppedImages` 四级优先级解析（自定义 MIME → `Files` → `text/html` → `data:image/` URI）与危险协议拦截；② `insertImagesIntoView` 落点在段落文字中间、代码块中间、文档末尾时通过 `dropPoint` 对齐块边界，**绝不劈裂单词或代码块**，且文末自动保留可编辑空段；③ `drop` 事件确认调用 `stopPropagation()`。 |
| `tests/markdownToTiptap.test.ts` & `tests/noteVault.test.ts`（扩充） | 验证含 `data:image/...` 与普通图片 URL 的笔记经 `noteVault` 导出为 `.md` 再由 `parseMarkdownToTiptap` 回读后，`image` 节点 `src`/`alt` 无损往返。 |

### 5.2 工程质量门禁
每批次合并前执行：
```powershell
npm run build
npm test
npm run lint
```

### 5.3 Windows 桌面端实机验收矩阵（关键人工/自动化复测场景）
1. **问题 1 — 批注模式跨区编辑**：在当前 PDF 切换到「文本」或「手写」工具并画一条批注后，直接点进右侧问答框输入文字，验证 `Backspace`、`Delete`、`Ctrl+A`、`Ctrl+Z`、`Ctrl+X/C/V`、中文输入法选词与删除全部正常；再切回 PDF 选中批注按 `Delete` 仍可正常删除批注。
2. **问题 1 — 后台标签页隔离**：打开文献 A 与文献 B 两个标签页，在文献 A 开启 PDF「手写」工具不关闭，切到文献 B 打开侧边问答输入并删除/修改文字，验证完全不受文献 A 影响。
3. **问题 1 — 拖图后不再触发隐形锁死**：往右侧笔记和侧边问答分别拖入本地 `.png` 图片后，立刻在侧边问答框中打字、退格、删除、全选、粘贴，并核对左侧 PDF 上没有被意外盖章。
4. **问题 1 — Windows 中文 IME 压力测试**：在侧边问答框使用微软拼音/搜狗输入法连续输入、按 `Esc` 取消候选、输入 `/` 后鼠标点击模板项、再连续删除修改与发送，确认不卡死、不残留已发文字。
5. **问题 2 — 文献图片直接拖拽插入笔记**：
   - 从右侧 MinerU 结构块视图直接拖动论文图片（包括图片边缘区域）以及「原 PDF 切片」图片到侧边笔记栏的**顶部、正文段落之间、空白笔记下半区**；
   - 验证起拖顺畅、不误弹放大弹窗、编辑器出现拖放提示、松手准确插入清晰图片且不劈裂已有段落/代码块、图片下方可继续回车打字。
6. **问题 2 — PDF 视图图片快捷入笔记 & 持久化回显**：
   - 在左侧 PDF 视图右键图片块点击「插入图片到笔记」，确认图片写入当前笔记；
   - 保存笔记、切换笔记再切回、重启应用并检查 Markdown Vault 导出与回读，图片均正常显示无丢失。

---

## 6. 风险与回滚边界

- **PDF.js 版本升级风险**：`pdfJsAnnotationGuard.ts` 依赖 `pdfjs-dist@4.8.69` 中 `AnnotationEditorUIManager.prototype` 的公开方法名；实现时需对方法存在性做防御性判断并写入单测断言，未来升级 `pdfjs-dist`（如 5.x）若官方已修复 `textInputChecker` 与全局 `drop`，单测会第一时间感知并可平滑退役兼容层。
- **拖拽兼容边界**：若用户从外部浏览器或受限沙箱应用拖入仅含受防盗链保护的远程 HTTP 图片 URL，浏览器可能仅提供外链而无二进制流；本方案按 `img[src]` 直接插入并受 `electron/appSecurity.cjs` 既有 `img-src https: http:` CSP 放行，不做额外主进程代理抓取以维持安全基线。
- **回滚策略**：Batch 1 / Batch 2 / Batch 3 相互解耦且不涉及数据库迁移，任一批次均可独立 `git revert` 而不影响用户现有数据库与 `.pqbackup` 备份包。
