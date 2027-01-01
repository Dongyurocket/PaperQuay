# 超长书籍（1,000+ 页）解析后阅读卡顿根因分析与性能优化方案

- **状态**：**Batch 1–3 已实施交付待验收**（Batch 4 按页分片持久化保持可选待评估；未执行 `git commit` / `git push`）
- **日期**：2027-01-01
- **典型场景**：*Fundamentals of Aerodynamics*（John D. Anderson Jr.）等超长教材/专著，MinerU 解析后进入阅读、滚动、双向高亮、目录跳转、单块编辑、全文翻译、侧边栏 QA 与多标签切换
- **基准负载画像（方案估值基准）**：~1,100 页、~15,000–25,000 个 MinerU 结构块（下文统一按 **20,000 blocks** 估算）、~1,500–2,500 个 LaTeX 公式、~500–700 张图表、`content_list_v2.json` 体积 ~35–50 MB

---

## 1. 核心结论：为什么“解析前读 PDF 尚可，解析后骤然卡顿”？

解析前，阅读器中 `flatBlocks = []`、`blocksByPage` 为空、无大纲合成、无块叠加层命中、无编辑指纹与概览签名计算；PDF.js 仅渲染视口附近少量页面（`PDFPageViewBuffer` 限制常驻 canvas 数量），因此阅读体验相对平顺。

**一旦解析完成（或打开已有 MinerU 缓存的超长书），`flatBlocks` 从 `0` 跳变为 `~20,000` 条，立即同时引爆 4 类超线性/全量同步链路：**

1. **打开/水合瞬间的“6–7 遍全量同步扫描风暴”（主线程冻结约 4.5–9.5s，方案估值）**：
   - 即使书籍 **0 条手动编辑**，仍对全部 20,000 块做两遍逐字符 `BigInt` FNV-1a 哈希；
   - 即使 `localStorage` 无旧迁移键，仍同步 `JSON.stringify(20,000 blocks)`（35–55 MB）+ SHA-256；
   - 即使用户从未点开概览，仍同步再提两遍全书文本并做全量签名，再加一遍全块 `JSON.stringify` 探测 `\uFFFD` 乱码；
   - Worker 解析完后主动丢弃 `seg.blocks`，主线程被迫把 20,000 块再展平一遍；`BlockViewer` 首帧又跑 3 遍全量提取。
2. **鼠标移动、滚动、点击的“热路径放大器”（帧率跌至 <15 fps，方案估值）**：
   - `BlockViewer` 虚拟滚动窗口每次 `onScroll` / `ResizeObserver` / 跳转都重建全长数组并对 ~19,000 个未测块**重复执行正则高度估算**（单帧 20–80 ms，长跳转 200–500 ms）；
   - 解析后鼠标在 PDF 上滑过段落会以 10–60 Hz 改写顶层 `hoveredBlockId`，击穿 `PdfViewer` 内部 4 处 `memo`（若开着 2,000 条未虚拟化目录，每次 hover 都会 diff ~20,000 个 DOM 节点）；
   - 每点击一个块都会经 `statusMessage` 穿透顶层 `Reader` / `AssistantSidebar` / 全局事件广播，并无防抖同步写 `localStorage`（含 300 条索引 `JSON.parse` + 排序 + `JSON.stringify`）。
3. **无界缓存泄漏与预算击穿（堆常驻 300–900+ MB，翻图越久越卡）**：
   - `mineruAssetUrlCache` 永不驱逐，且对每张图片做「base64 → `Uint8Array` → 逐字节拼接 → `btoa`」无效往返；
   - `pdfBlockCrop` 的 96 MB 预算被 1,100 页书籍（估算 141.5 MB）直接击穿，导致 **0% 缓存命中，每次切片都重开并立即销毁整本 1,100 页 PDF**；
   - `Reader.tsx` 忘记传入 `tabByteEstimates` 且 `estimateMineruParseBytes` 读错数据结构字段，256 MB 跨标签内存预算形同虚设。
4. **后台任务与渲染主线程争抢（解析刚完成 / 翻译 / 提问 / 回文库持续卡顿）**：
   - 解析完成后自动触发 RAG 建索引，仍在**渲染主线程**同步分块 20,000 块（冻结 1.5–3.5s），Phase 2 触发 150+ 次全库状态 IPC 刷新；
   - 全文翻译每批全量读盘 `JSON.parse` + 缩进 `JSON.stringify` 覆盖写，2,000 批累计写放大 **10–25 GB**；
   - 文库中探测是否存在 MinerU 输出时，直接整包读取 40 MB JSON 只为返回 `boolean`。

---

## 2. 既有性能优化基线与不可回退边界

为避免重复造轮子并守住已有工程资产，先盘点当前代码库中已落地的性能优化基础设施：

| 既有优化领域 | 当前落地状态 | 核心代码资产 | 在 1,100 页 / 20,000 blocks 下的缺口 |
| --- | --- | --- | --- |
| **三栏拖动与流式 QA 隔离**（2026-12-19 计划） | 已落地且稳固 | `src/ui/paneResizeSession.ts`、`useReaderQaBridgeStore.ts`、`ReaderQaStreamStore`、`BlockContentResizeCoordinator` | 拖动本身已归零 React 提交；后续改造严守此边界，不得回退。 |
| **长文档 RAG Phase 0–4**（2026-12-27 计划） | 后端/检索闭环已落地 | `src/shared/longDocOutline.cjs`、`electron/backend/ragWorkerHost.cjs`（WAL 读写双线程）、`electron/backend/rag/indexPipeline.cjs`、章节 Map-Reduce | 桌面端渲染触发的自动建索引仍走主线程同步分块，未复用纯 Node `indexPipeline.cjs`；QA 提问仍向后端跨 IPC 克隆 20,000 块。 |
| **结构块虚拟窗口**（2026-09-23 计划） | 稳态 DOM 有效（~20–40 块），算法退化 | `src/utils/virtualWindow.ts`、`src/features/blocks/blockViewerWindow.ts` | 无前缀和索引，每帧 O(N) 3 遍扫描 + 20,000 次未缓存正则高度估算。 |
| **跨标签内存预算与 LRU**（2026-09-23 计划） | 基础设施齐备，接线缺失/有 Bug | `src/features/reader/readerResourceBudget.ts`、`pdfBlockCrop.ts` | `Reader.tsx:969-980` 未传 `tabByteEstimates`；`estimateMineruParseBytes` 把数组 `MineruPage` 误判为 `{ blocks }`；96 MB 预算对 >736 页 PDF 引发 0% 命中抖动。 |
| **MinerU Worker 分段解析**（2026-09-23 计划） | 半通（热路径绕过） | `src/features/reader/mineruParse.worker.ts`、`mineruSegments.ts` | Worker 算完扔掉 `seg.blocks`；`documentReaderCache.ts` 恢复缓存时未传 `onSegment`/`onOutlineIndex`；渲染主线程被迫再展平一遍。 |
| **性能埋点框架**（2026-09-23 计划） | 已落地可复用 | `src/utils/perfTrace.ts`（`pq.perf=1`） | 仅覆盖源解析与工作区懒加载，缺 blocks 水合、滚动帧耗时、切 Tab、翻译落盘埋点。 |

**必须严守的架构约束与门禁**：
- **ADR-0001 ~ ADR-0006**：SQLite 核心实体仅用 `UPSERT`；保持 TipTap JSON 与 `paperquay://anchor/<id>` 完整；RAG 暂停无损；`src/shared/*.cjs` 零 `require()` 并配套 `.cjs.d.ts`；仅托管 PDF 原地改名；MCP 写护栏与乐观锁。
- **性能与结构回归门禁**：保留 `PaneResizeSession`、`useReaderQaBridgeStore`、`ReaderQaStreamStore` 与聊天行 `content-visibility: auto`，通过 `tests/readerPaneResizePerf.test.mjs`、`tests/documentReaderHooks.test.ts`、`tests/initialChunks.test.mjs` 及单文件 ≤ 800 行结构约束。
- **深模块原则**：不机械拆碎 `readerRag.ts`、`blockViewerContent.tsx` 等深模块，围绕“单一解析索引 + 局部订阅 + 惰性派生”做接口深化。

---

## 3. 全链路瓶颈架构图与分场景耗时拆解

### 3.1 解析后超长书数据流与红灯瓶颈全景

```mermaid
flowchart TD
    Disk["磁盘: content_list_v2.json (35-50 MB)"] --> CacheHeal["主进程 repairMineruCacheImages<br/>同步 JSON.parse + 1500x existsSync [P2-1]"]
    Disk --> ExistProbe["文库探测 hasExistingMineruOutput<br/>整包读 40 MB 只为判 true [P0-5]"]
    CacheHeal --> IPC["Electron IPC 整包克隆 40 MB 文本"]
    IPC --> Fallback["mineruOcrFallback 解析后回读<br/>主线程同步解析第 1 遍 [P0-5]"]
    IPC --> Worker["mineruParse.worker.ts<br/>算完丢弃 seg.blocks [P0-4]"]
    Worker --> MainFlat["主线程 applyMineruPages<br/>重跑 flatten + 3x 重复排版正则 [P0-4]"]

    MainFlat --> Storm["flatBlocks=20,000 到位同步风暴"]
    Storm --> Edits["resolveMineruBlockEdits<br/>0 编辑仍算 2 遍 20k BigInt 哈希 [P0-1]"]
    Storm --> LegacyKey["createBlockReparseStorageKey<br/>40 MB JSON.stringify + SHA-256 [P0-2]"]
    Storm --> EagerSum["summaryBlockInputs + signature + FFFD 扫描<br/>主线程再提 2 遍全书 + 20k stringify [P0-3]"]
    Storm --> BVInit["BlockViewer 首帧 3 遍提取 + residual O(N*M) [P0-4/P0-10]"]

    Storm --> HotLoop["高频交互热路径"]
    HotLoop --> Scroll["virtualWindow 每帧 O(N) 20k-150k 正则估算 [P0-6]"]
    HotLoop --> Hover["hoveredBlockId 顶层状态 + PdfViewer 4 处 memo 击穿<br/>+ 2000 项未虚拟化目录 diff [P0-7/P1-1]"]
    HotLoop --> Click["activateBlock 穿透 Reader/Sidebar<br/>+ 同步 localStorage 写入 + 6 处 O(N) find [P0-8]"]
    HotLoop --> Render["KaTeX/Markdown/Table 无缓存 + 缩放重建 AST [P0-9]"]

    Storm --> MemBg["内存与后台争抢"]
    MemBg --> AssetLeak["mineruAssetUrlCache 永不驱逐 + base64 往返 [P0-11]"]
    MemBg --> CropThrash["pdfBlockCrop 96 MB 预算 < 141.5 MB -> 0% 命中反复重开 [P1-2]"]
    MemBg --> TabBudget["Reader 未传 tabByteEstimates + 隐藏 Tab 常驻 [P1-3]"]
    MemBg --> TransIO["全文翻译每批全量读+写 10-25 GB 写放大 [P0-12]"]
    MemBg --> RagQa["RAG 主线程同步分块 + 150 批刷新 / QA 传 20k blocks [P1-4/P1-5]"]
```

### 3.2 七大高频场景耗时与内存分解（方案估值，20,000 blocks 基准）

| 场景 | 主线程阻塞（估值） | 总耗时 / 帧率 / 内存影响（估值） | 主导根因编号 |
| --- | --- | --- | --- |
| **1. 打开已解析书籍（冷启动）** | **4.5–9.5 s** | 总耗时 6–12 s；单 Tab 堆常驻 **+180–350 MB** | `P0-1`, `P0-2`, `P0-3`, `P0-4`, `P0-5`, `P2-1` |
| **2. 滚动 BlockViewer / PDF 双向同步** | **20–80 ms / 帧**（长跳转 200–500 ms） | 帧率跌至 **8–18 fps**；回看公式/表格每屏 +50–150 ms | `P0-6`, `P0-9`, `P1-1` |
| **3. 鼠标在 PDF 文本上移动（hover）** | **15–60 ms / 次** | 10–60 Hz 整树重渲染；开目录时 diff ~20,000 DOM | `P0-7`, `P1-1` |
| **4. 点击段落/块（双向激活）** | **30–120 ms / 次** | 穿透顶层 `Reader` + 全局事件 + 同步 `localStorage` | `P0-8`, `P0-6` |
| **5. 编辑或隐藏单个解析块** | **2.5–5.0 s / 次** | 重算 20k BigInt 指纹 + 2 遍概览提取 + 全书质量重算 | `P0-1`, `P0-3`, `P0-10`, `P0-12` |
| **6. 解析刚完成瞬间** | **8–15 s 连续卡顿** | 双遍全量解析 + 自动 RAG 主线程分块 + 2–5 分钟状态风暴 | `P0-5`, `P0-1`~`P0-4`, `P1-4` |
| **7. 全文翻译 / 翻图浏览 / 切 Tab 回文库** | 翻译后期 **100–300 ms / 批**；文库选中 **1–3 s** | 翻译写放大 **10–25 GB**；翻图永久泄漏 **250–600 MB**；切回被卸载 Tab 重走 6–11 s | `P0-11`, `P0-12`, `P1-2`, `P1-3`, `P1-5` |

---

## 4. 根因明细清单（精确到文件与行号）

### A. 打开与水合阶段（同步阻塞风暴）

- **`[P0-1]` 零编辑文档仍对 20,000 块做两遍逐字符 `BigInt` FNV-1a 哈希**
  - **位置**：`src/services/parseEdits.ts:138-162`（`resolveMineruBlockEdits`）、`:169-215`（`applyMineruBlockEdits`）；`src/shared/parseEditFingerprint.cjs:9-21`；`src/features/blocks/useBlockReparseOverrides.ts:185-211, 439-464`。
  - **机制**：`resolveMineruBlockEdits` 先无条件遍历全部 `blocks` 计算 `computeMineruBlockFingerprint`（每块提取文本 + 对 ~250–400 万字符逐字符分配 `BigInt` 算 64-bit 哈希），才去读 `Object.entries(edits)`；打开时先用空 `{}` 算 1 遍，`readMineruParseEdits` 异步返回新 `{}` 后立即再算第 2 遍；`applyMineruBlockEdits` 即使 `edits` 为空也重新拷贝 20,000 元素数组并破坏引用相等。每次单块编辑也整书重算。
- **`[P0-2]` 无条件 `JSON.stringify(20,000 blocks)` + SHA-256 计算废弃的 `localStorage` 迁移键**
  - **位置**：`src/services/blockReparseOverrides.ts:47-55`（`createBlockReparseStorageKey`）；`src/features/blocks/useBlockReparseOverrides.ts:166-177, 260-290`。
  - **机制**：为兼容历史一次性迁移，未先扫描 `localStorage` 是否存在 `paperquay:block-reparse:v1:` 前缀键，直接执行 `JSON.stringify([documentSource, parsePath, blocks])`（35–55 MB 串）+ `TextEncoder.encode`（+35–55 MB `Uint8Array`）+ `crypto.subtle.digest('SHA-256')`，单次阻塞主线程 150–450 ms 并引发 Major GC。
- **`[P0-3]` 阅读态饥渴执行两遍全书概览提取 + 全块 `JSON.stringify` 乱码探测**
  - **位置**：`src/features/reader/hooks/useReaderDocument.ts:726-733` → `src/services/summarySource.ts:57-66` & `src/features/reader/documentReaderSummarySource.ts:34-44`；`src/features/reader/hooks/useReaderDocument.ts:190-192`（`triggerBackgroundPdfjsRepair`）。
  - **机制**：每次 `effectiveBlocks` 变化，无论是否打开概览，同步执行 `buildSummaryBlockInputs` 与 `computeMineruBlocksContentSignature`（两遍全量 `extractTextFromMineruBlock` + 拼接数 MB 字符串逐字符 hash）；紧接着 `triggerBackgroundPdfjsRepair` 对全量块执行 `JSON.stringify(block.content).includes('\uFFFD')`（正常无坏字书籍会 100% 序列化 20,000 块；若命中坏字，每修 10 页又触发一次全量 `setMineruPages` + `flattenMineruPages` 重跑整条链路）。
- **`[P0-4]` Worker 丢弃已展平块 + 主线程 3× 重复排版正则 + `BlockViewer` 首帧 3 遍全量提取**
  - **位置**：`src/features/reader/mineruParse.worker.ts:14-41`；`src/features/reader/documentReaderCache.ts:117-145`；`src/features/reader/hooks/useReaderDocument.ts:816-817, 1044-1055`；`src/shared/typographyNormalize.cjs:164-168, 268-281`；`src/services/mineru.ts:1682-1824`；`src/features/blocks/BlockViewer.tsx:544-567, 630-658`。
  - **机制**：Worker 已调用 `splitMineruPagesIntoParts` 算完 `seg.blocks`，却只 `postMessage` 了 `seg.pages`；缓存加载路径未传 `onSegment`/`onOutlineIndex`，主线程收齐 44 段后再重跑全量 `flattenMineruPages` + `extractMineruOutlineIndex`。单次 `extractTextFromMineruBlock` 内层 `dehyphenateLineBreaks` 与外层 `normalizeDisplayTypography` 重复执行 3 遍 `transformProse` 正则链。进入 `BlockViewer` 首帧又先后执行初始窗口高度估算、`buildRenderableBlocks`（20,000 次提取 + 20,000 个子 `Map`）、`diagnosticBlocks`/`assessMineruParseQuality` 3 遍全量提取；同一 Tab 内还各自维护 4 份重复的 `blockById` Map。
- **`[P0-5]` `hasExistingMineruOutput` 读 40 MB JSON 只判存在性 + 解析后 `deliveredByPath` 被击穿致双遍解析**
  - **位置**：`src/features/reader/readerLibraryPreview.ts:122-141`；`src/features/reader/useReaderLibraryPreview.ts:294-322, 436-474`；`src/features/reader/mineruOcrFallback.ts:207-229, 303-399`。
  - **机制**：`hasExistingMineruOutput` 调 `readLocalTextFileIfExists` 整包拉回 40 MB JSON 仅检查 `text?.trim()` 后丢弃，且对 `allKnownItems` `Promise.all` 并发执行（3–5 本长书瞬时 150–250 MB 无效读取）；解析完成时后端虽用 `deliveredByPath: true` 避开大载荷，但渲染侧 `resolveDeliveredArtifactsFromDisk` 立刻整包读回并在主线程 `selectValidMineruSource` 同步解析第 1 遍，随后又把 40 MB 字符串拷贝给 Worker 解析第 2 遍。

### B. 滚动、悬停、点击与渲染交互热路径

- **`[P0-6]` `BlockViewer` 虚拟滚动无前缀和索引，每帧/跳转触发 20,000–150,000 次正则高度估算**
  - **位置**：`src/utils/virtualWindow.ts:28-95`；`src/features/blocks/blockViewerWindow.ts:199-256`；`src/features/blocks/BlockViewer.tsx:1152-1231, 1597-1623, 2225-2299`。
  - **机制**：`resolveVirtualWindow` 每次 `new Array(N)` 并跑 3 遍 O(N) 扫描，对全部未测块（>19,000 块）调用 `estimateBlockHeight` → 对 `plainText` 跑 `.trim()` + 两次全局正则（`WIDE_CHAR_PATTERN` 与 `/\n/g`）；滚至 900 页时单次 `ResizeObserver` 触发 ~56,000 次估算（60–200 ms），点击同步跳转触发 ~150,000 次估算（200–500 ms）；分栏拖拽结束直接清空离屏 `heightMapRef`，全书退回正则估算。
- **`[P0-7]` `hoveredBlockId` 顶层状态广播 + `PdfViewer` 4 处 `memo` 击穿 + 指针热路径未节流**
  - **位置**：`src/features/pdf/hooks/usePdfBlockOverlay.tsx:238-241, 1251-1526`；`src/features/reader/DocumentReaderTab.tsx:128, 307-534`；`src/features/reader/ReaderWorkspace.tsx:621-764`；`src/features/pdf/PdfViewer.tsx:838-975`；`PdfViewerToolbar.tsx:124`；`PdfReadingHeatmapBar.tsx:59`；`PdfAnnotationLayer.tsx:86`。
  - **机制**：`hoveredBlockId` 挂在 `DocumentReaderTab` 顶层，解析后鼠标移动 10–60 Hz 触发全树重渲染；`PdfViewer` 内 `PdfThumbnailSidebar`（内联 `stripExtra`/`contentOverride`/`onToggleCollapsed`）、`PdfPageOverlay`（内联 `renderedPage={{ width, height }}` + 全局 `hoveredBlockId`）100% 击穿 `memo`，`PdfViewerToolbar`/`PdfReadingHeatmapBar`/`PdfAnnotationLayer` 未 `memo`。此外 `usePdfBlockOverlay` 的 `handlePointerMove` 未把 hit-test 放入 rAF（120Hz 同步 `getBoundingClientRect()` + `extractTextFromMineruBlock`），且 `useEffect` 依赖 `pageHosts` 导致跨页滚动即销毁重绑 6 个监听并强制 `onBlockHover(null)`。
- **`[P0-8]` 点击激活块触发顶层 `Reader` 重渲染风暴 + 同步 `localStorage` 落盘 + 6 处线性扫描**
  - **位置**：`src/features/reader/hooks/useReaderDocument.ts:497-549, 942-975, 2370-2396`；`src/features/reader/hooks/useReaderSummary.ts:118-160`；`src/features/reader/useReaderLibraryPreview.ts:280-335`；`src/features/reader/hooks/useReaderQa.ts:212-389, 430`；`src/utils/paperHistory.ts:703-736`；线性扫描分布：`useReaderDocument.ts:497-513`、`ReaderWorkspace.tsx:741-757`、`useReaderAnnotations.ts:327`、`useQaCitations.ts:99-105, 213-223`、`readerQaCommands.ts:206, 215`、`usePdfOutline.ts:404`。
  - **机制**：点击块写 `statusMessage` → 触发 `onLibraryPreviewSync`（无浅比较即派发全局事件 + 顶层 `Reader` `setState`）并触发 `AssistantSidebar` 重渲染；`saveCurrentPaperHistory` 依赖 `activeBlockId` 且无防抖，每次点击立即同步 `JSON.stringify` + 读/排/写 300 条历史索引。
- **`[P0-9]` Markdown / KaTeX / HTML 表格零跨挂载缓存 + 缩放/字体切换重建全屏 AST**
  - **位置**：`src/features/blocks/blockViewerContent.tsx:271-278, 520-637, 845-859`；`src/utils/markdown.ts:1656-1840`；`src/utils/katexConfig.ts:656-670, 744-785`；`src/utils/safeHtml.ts:198-209, 318-419`。
  - **机制**：`BlockItem` 滚出虚拟窗口即 unmount，所有 `useMemo` 销毁；滚回时重新执行 `normalizeMarkdownMath` + `ReactMarkdown` + `katex.renderToString`（单屏 50–150 ms）；HTML 表格每表建 2 个 `DOMParser`，且每个含公式单元格再调一次 `DOMParser.parseFromString` + `importNode`（复杂附表 30–100 ms/个）；`MarkdownContentComponent` 将 `scale`/`compactMode`/`readerFontFamily` 揉入内联 `components`，缩放 +/-5% 触发整屏 AST 重建。
- **`[P0-10]` `residualTargetBlocks` O(N×M) 二次扫描 + 单块编辑引发全书质量重算**
  - **位置**：`src/features/blocks/BlockViewer.tsx:544-567, 859-864`。
  - **机制**：`visibleBlocks.filter(b => residualBlockIds.includes(b.blockId) ...)` 对数组线性 `.includes`（20,000 × 3,000 = 6,000 万次比较），而下游仅取前 20 条；单块编辑改变 `blockOverrides` 引用后，全链重跑 `diagnosticBlocks` → `assessMineruParseQuality` → `diagnosticTextById` → `residualTargetBlocks`（额外阻塞 300–900 ms）。
- **`[P1-1]` `PdfOutlinePanel` 无虚拟化 + `readingProgressRatio` 60fps 状态更新 + Ctrl+Wheel O(P) 回流**
  - **位置**：`src/features/pdf/PdfOutlinePanel.tsx:167-416`；`src/features/pdf/hooks/usePdfScrollRestore.ts:154-202, 843-851`；`src/features/pdf/hooks/usePdfDocumentLifecycle.ts:690-696`。
  - **机制**：MinerU 合成最多 2,000 条大纲全量挂载（~16,000–24,000 DOM 节点），被 `PdfViewer` 内联 props 击穿后随 hover/滚动反复 diff；1,100 页滚动 1px 即变更 `readingProgressRatio` 引发 60fps `PdfViewer` 重渲染；Ctrl+Wheel 缩放对全部 1,100 个 `.page` 逐个 `getBoundingClientRect()`。

### C. 内存泄漏、缓存击穿与多 Tab 预算失控

- **`[P0-11]` 图片 Base64 无效往返编解码 + `mineruAssetUrlCache` 永久内存泄漏**
  - **位置**：`src/services/assets.ts:4-35, 69-77`；`src/services/desktop.ts:355-363`；`src/utils/files.ts:99-111`。
  - **机制**：IPC 已返回 base64，前端却先解码为 `Uint8Array`，再用 `for` 循环逐字节 `binary += String.fromCharCode(bytes[i])` + `btoa` 重新编成相同 base64（500 KB 图跑 50 万次字符拼接）；`mineruAssetUrlCache` 无上限、无驱逐、无清理入口，翻阅 600 张图表后永久常驻 250–600 MB。
- **`[P1-2]` `pdfBlockCrop` 96 MB 预算被 1,100 页文档直接击穿（0% 缓存命中）**
  - **位置**：`src/features/pdf/pdfBlockCrop.ts:190-198, 248-341`；`src/features/reader/readerResourceBudget.ts:10-27`。
  - **机制**：`estimatePdfDocumentBytes({ numPages: 1100 }) = 4 MB + 1100 × 128 KB = 141.5 MB > 96 MB`。每次切片 `withBorrowedPdfPage` 打开第二份独立 1,100 页 `PDFDocumentProxy`，结束 `releaseBorrow()` 时立即被 `evictExcess()` 销毁，下一个图表块又从头解析 1,100 页 xref。
- **`[P1-3]` 多标签字节预算未接线 + 估算函数读错字段 + 文库单击即全量加载长书**
  - **位置**：`src/features/reader/Reader.tsx:969-980, 2125`；`src/features/reader/readerResourceBudget.ts:45-78`；`src/app/App.tsx:678-714`；`src/features/reader/useReaderLibraryPreview.ts:743-760, 1022-1028`；`src/services/localRag.ts:95`。
  - **机制**：`Reader.tsx` 未传 `tabByteEstimates`，且 `estimateMineruParseBytes` 把数组类型的 `MineruPage` 按 `{ blocks }` 对象读取导致估算失真；隐藏工作区/隐藏 Tab 用 `hidden` 保活整棵子树且持续响应事件；文库单击选中长书即触发 `generateLibraryPreview(..., { allowGenerate: false })` 全量加载 20,000 块；`preparedRagDocumentCache`（最多 24 篇）关 Tab 不释放。

### D. 翻译、RAG、QA 与后端缓存 I/O 争抢

- **`[P0-12]` 全文翻译每批 O(N²/B) 拷贝与全量读/缩进写盘放大（10–25 GB）+ 结束/编辑全量重哈希对账**
  - **位置**：`src/features/reader/readerTranslation.ts:71-92, 355-373`；`src/features/reader/useDocumentTranslation.ts:169-172, 198-290, 817-863`；`src/features/reader/readerTranslationCache.ts:485-564`；`src/features/blocks/BlockViewer.tsx:1691-1694`。
  - **机制**：每完成 1 批（10 块）就全量 `Object.fromEntries` + 两遍哈希 + 锁内整文件读盘 `JSON.parse` + `JSON.stringify(payload, null, 2)` 整包覆盖写；翻译结束或单块编辑时同步重算全部 20,000 块翻译源哈希（300–900 ms）。
- **`[P1-4]` 解析后自动 RAG 建索引：渲染主线程同步分块 + Phase 1 大事务 + Phase 2 150+ 批全库刷新**
  - **位置**：`src/features/reader/libraryRagIndexing.ts:323-415`；`src/features/reader/readerRag.ts:640-953`；`src/services/localRag.ts:914-929, 1066-1075`；`electron/backend/rag/indexing.cjs:906-1000, 1985-2189`；`src/features/reader/useReaderRagIndexActions.ts:242-254`。
  - **机制**：解析后默认自动触发 RAG 建索引，在渲染主线程同步分块 20,000 块（阻塞 1.5–3.5s）；Phase 1 一次性送 3,000–5,000 chunks 进单 SQLite 大事务（锁写 1.5–4s）；Phase 2 每 24 chunk 派发全局事件触发全库 `ragListIndexStatuses()` IPC 刷新。
- **`[P1-5]` 侧边栏 QA 在 SQLite RAG 已就绪时仍读/重建全书 `full.md` 并跨 IPC 克隆 20,000 块**
  - **位置**：`src/features/reader/hooks/useQaStreaming.ts:122-132, 241, 288, 557`；`src/features/reader/hooks/qaHookHelpers.ts:436-508`；`src/services/qa.ts:154-170`；`electron/backend/aiCommands.cjs:573`。
  - **机制**：未先判 SQLite RAG 就绪状态就强读数十 MB `full.md`（有 edits 时同步 `buildMineruMarkdownDocument(20,000 blocks)`），且每次提问都把 20,000 条 `summaryBlockInputs` 通过 IPC 传给主进程（RAG 路径完全不使用）。
- **`[P2-1]` 其余结构性次级项**
  - `electron/backend/mineruCacheCommands.cjs:125-139, 219-256`：冷启动同步 `JSON.parse` + 1,500 次 `fs.existsSync`；修复时 2-space pretty stringify。
  - `src/features/blocks/BlockViewer.tsx:1653`、`blockViewerContent.tsx:327-330, 1485-1505`：每块/每公式独立 `ResizeObserver`。
  - `src/features/blocks/BlockViewer.tsx:485-492, 536-542`：`selectedBlockIds.size === 0` 时未短路；`ReaderWorkspace.tsx:823-832` 每次 `blocks` 引用变化重复触发 `readMineruRepairPatch` IPC；`MultiBlockSelectionBar.tsx:33-34` 等处 `Math.min(...pages)` 存在超大选区栈溢出风险。

---

## 5. 分阶段优化实施方案（4 个可独立验收的 Batch）

遵循「**低风险、高 ROI 先行，实测验证后再决定重架构进阶**」原则，拆分为 4 个独立 Batch：

### Batch 1：零架构风险 Quick Wins（目标：消除 70–85% 打开冻结、滚动掉帧与点击/悬停卡顿）

> 本批改动均局限在既有模块内部或轻量接口收敛，不改磁盘格式、不改数据库 Schema、不破坏任何既有交互语义。

| 编号 | 改造项 | 涉及文件 | 具体技术方案 | 对应根因 |
| --- | --- | --- | --- | --- |
| **B1-1** | **解析编辑 O(K) 短路与零拷贝** | `src/services/parseEdits.ts`、`src/features/blocks/useBlockReparseOverrides.ts` | `resolveMineruBlockEdits` 与 `applyMineruBlockEdits` 开头若 `Object.keys(edits).length === 0` 直接 O(1) 返回原 `blocks` 引用；`edits` 非空时仅对 `Object.keys(edits)` 查共享 `blockById` 计算指纹（O(K) 替代 O(N)）；`readMineruParseEdits` 返回空表时保持稳定 `EMPTY_EDITS` 常量避免打开跑第 2 遍。 | `P0-1` |
| **B1-2** | **旧迁移键前置前缀探测** | `src/features/blocks/useBlockReparseOverrides.ts`、`src/services/blockReparseOverrides.ts` | 调用 `createBlockReparseStorageKey` 前先 O(localStorage.length) 检查是否存在 `paperquay:block-reparse:v1:` 前缀 key（<0.05 ms），无匹配直接跳过并写入一次性全局完成标记，消灭 35–55 MB `JSON.stringify` + SHA-256。 | `P0-2` |
| **B1-3** | **概览输入/签名惰性化与乱码检测去 `stringify`** | `src/features/reader/hooks/useReaderDocument.ts`、`src/features/reader/hooks/useReaderSummary.ts` | 移除 `useReaderDocument` 顶层 `summaryBlockInputs` 与 `mineruContentSignature` 的同步 `useMemo`，改为仅在进入概览 / 生成或校验概览缓存时按需计算并缓存（按 `effectiveBlocks` 引用 WeakMap 记忆化）；`triggerBackgroundPdfjsRepair` 改用递归扫描字符串字段检测 `\uFFFD`（或复用 Worker 标记），禁止 `JSON.stringify(block.content)`。 | `P0-3` |
| **B1-4** | **`virtualWindow` 前缀和树 + 高度估算标量缓存** | `src/utils/virtualWindow.ts`、`src/features/blocks/blockViewerWindow.ts`、`src/features/blocks/BlockViewer.tsx` | ① 引入 `VirtualSizeIndex`（Fenwick Tree 或 chunk=64 分段前缀和树），`updateSize` O(log N)、`getOffset` / `findIndexAtOffset` O(log N)；② `estimateTextBaseHeight` 改为单趟 `charCodeAt` 计数并在每块上缓存标量 `(effectiveChars, explicitLineBreaks)`，配合 `Float64Array` 缓存估算高度；③ 跳转统一用 `visibleBlockIndexById.get(id)`（O(1)）；④ 分栏宽度变化时按宽比近似缩放旧高度表，避免全表清空。 | `P0-6` |
| **B1-5** | **`hoveredBlockId` 外置局部订阅 + 修复 `PdfViewer` 4 处 `memo` 击穿** | 新建 `src/stores/useReaderHoverStore.ts`（或并入轻量 per-tab store）、`DocumentReaderTab.tsx`、`ReaderWorkspace.tsx`、`PdfViewer.tsx`、`PdfViewerToolbar.tsx`、`PdfReadingHeatmapBar.tsx`、`PdfAnnotationLayer.tsx`、`PdfPageOverlay.tsx`、`BlockViewer.tsx` | ① 将 `hoveredBlockId` 移出 React 顶层 state，仅由当前页 `PdfPageOverlay` 与对应单条 `BlockItem` 按 `(tabId, blockId)` 精确订阅；② `PdfViewer` 稳定 `PdfThumbnailSidebar` 的 `stripExtra`/`contentOverride`/`onToggleCollapsed` 引用，`PdfPageOverlay` 复用稳定 `host` 尺寸并只下发该页相关的 `pageActiveBlockId`，预分组 `notesByPage` 并对 `PdfViewerToolbar`/`PdfReadingHeatmapBar`/`PdfAnnotationLayer` 加 `memo`。 | `P0-7` |
| **B1-6** | **切断 `activateBlock` 顶层穿透 + `savePaperHistory` 尾随合并 + 消除全仓 O(N) 扫描** | `useReaderDocument.ts`、`useReaderSummary.ts`、`useReaderLibraryPreview.ts`、`useReaderQa.ts`、`Reader.tsx`、`ReaderWorkspace.tsx`、`BlockViewer.tsx`、`useReaderAnnotations.ts`、`useQaCitations.ts`、`readerQaCommands.ts`、`usePdfOutline.ts` | ① `useReaderSummary` 同步文库预览移除瞬态 `statusMessage` 依赖，`handleLibraryPreviewSync` 加浅比较短路；② `saveCurrentPaperHistory` 复用 `libraryReadingProgress.ts` 尾随合并模式（800 ms 防抖 + `beforeunload`/切换 flush）；③ `BlockViewer` 的 `residualTargetBlocks` 改用 `Set` + `selectedBlockIds.size === 0` 短路 + 去除 `Math.min(...pages)` 展开；④ 全仓 6 处 `flatBlocks.find/filter` 统一复用共享 `blockById` / `blocksByPage`；⑤ `DocumentReaderTab`、`LiteratureLibraryView` 加 `memo`。 | `P0-8`, `P0-10`, `P2-1` |
| **B1-7** | **`hasExistingMineruOutput` 改批量存在性 stat** | `src/features/reader/readerLibraryPreview.ts`、`electron/backend/fileCommands.cjs`（复用已有 `localPathsExist` 或轻量 `stat` IPC） | 将 `readLocalTextFileIfExists` 替换为仅检查文件存在且 `size > 0` 的轻量批量 stat IPC，彻底消除 150–250 MB 无效整包 JSON 读取。 | `P0-5` |

---

### Batch 2：渲染缓存、内存止漏与 1,100 页 PDF 专项治理（目标：消除滚动回看掉帧、图片泄漏与大纲/切片卡顿）

| 编号 | 改造项 | 涉及文件 | 具体技术方案 | 对应根因 |
| --- | --- | --- | --- | --- |
| **B2-1** | **KaTeX / Markdown / Table 模块级 LRU 缓存 + CSS 变量解耦缩放** | `src/utils/katexConfig.ts`、`src/utils/markdown.ts`、`src/utils/safeHtml.ts`、`src/features/blocks/blockViewerContent.tsx` | ① 为 `renderAcademicKatex`（1,500 条）、`normalizeMarkdownMath`（1,000 条）、`sanitizeAndRenderMineruTableHtml`（200 条）增加有界 LRU 缓存（总内存上限 ~20–30 MB）；② `safeHtml.ts:346-350` 用复用 `<template>` 替代每公式一次 `DOMParser.parseFromString` + `importNode`；③ `MarkdownContentComponent` 将 `scale`/`compactMode`/`readerFontFamily` 改为外层 CSS 变量，模块级固化 `remarkPlugins`/`components`，缩放与切字体从整屏 AST 重建降为 <2 ms 纯 CSS 重排。 | `P0-9` |
| **B2-2** | **图片零 Base64 往返 + `mineruAssetUrlCache` 有界 LRU 驱逐** | `src/services/assets.ts`、`src/services/desktop.ts`、`src/features/blocks/blockViewerContent.tsx` | ① 废弃「base64 → `Uint8Array` → 逐字节拼接 → `btoa`」往返：主进程直接返回二进制或渲染侧用 `Blob` + `URL.createObjectURL`（零 base64 字符串膨胀，堆外存储）；② `mineruAssetUrlCache` 接入 `ByteBudgetLruCache`（上限 64 MB 或 80 张），驱逐与关 Tab 时 `URL.revokeObjectURL`；③ 拖拽插图到笔记仅在 `onDragStart`/落盘瞬间按需转 data URL。 | `P0-11` |
| **B2-3** | **`pdfBlockCrop` 复用活跃 `PDFDocumentProxy` / 活跃文档豁免驱逐** | `src/features/pdf/pdfBlockCrop.ts`、`src/features/pdf/hooks/usePdfDocumentLifecycle.ts`、`src/features/reader/readerResourceBudget.ts` | 优先向 `pdfBlockCrop` 注册并借用当前 `PdfViewer` 已打开的 `PDFDocumentProxy`（仅调 `getPage` + 渲染后 `page.cleanup()`），不再重开第二份 1,100 页 PDF；回退路径下 `ByteBudgetLruCache` 支持 `keepAtLeastOne` / 活跃源 `pin`，避免单文档 >96 MB 时 0% 命中反复重开销毁。 | `P1-2` |
| **B2-4** | **`PdfOutlinePanel` 虚拟化 + `usePdfBlockOverlay` rAF 节流 + 1,100 页滚动/缩放细节** | `src/features/pdf/PdfOutlinePanel.tsx`、`src/features/pdf/hooks/usePdfOutline.ts`、`src/features/pdf/hooks/usePdfBlockOverlay.tsx`、`src/features/pdf/hooks/usePdfScrollRestore.ts`、`src/features/pdf/hooks/usePdfDocumentLifecycle.ts`、`src/features/pdf/PdfThumbnailSidebar.tsx` | ① `PdfOutlinePanel` 复用 `resolveVirtualWindow`（固定行高 30px）+ `findActiveOutlineId` 二分查找（O(log M)）；② `usePdfBlockOverlay` 移除 `pageHosts` 依赖、将 `handlePointerMove` hit-test 整体放入 rAF、建 `blocksByPage` 时预缓存 `hasText: boolean`；③ `readingProgressRatio` 改为 0.2% 步长节流或 DOM ref 直写；④ Ctrl+Wheel 锚点页改用 `elementFromPoint(x, y)?.closest('.page')`（O(1)）；⑤ `PdfThumbnailSidebar` 将可见页窗同步给 `usePdfThumbnails` 渲染队列。 | `P0-7`, `P1-1` |
| **B2-5** | **接通跨 Tab 字节预算 + 修复 `estimateMineruParseBytes` + 文库预览止损** | `src/features/reader/readerResourceBudget.ts`、`src/features/reader/Reader.tsx`、`src/features/reader/useReaderLibraryPreview.ts`、`src/services/localRag.ts`、`src/features/blocks/BlockViewer.tsx` | ① 修复 `estimateMineruParseBytes` 正确识别 `Array.isArray(page)` 的 `MineruPage` 结构；② 在 `Reader.tsx:969-980` 传入各 Tab 实测 `tabByteEstimates`，超长书自动收紧非活跃 Tab 挂载（仅保留活跃 Tab + 轻态位置快照）；③ 关闭 Tab 时从 `preparedRagDocumentCache` 清理该文档条目；④ 文库单击选中长书时优先读 SQLite/缓存元数据与已缓存概览，禁止同步加载全部 20,000 blocks；⑤ 将 `BlockViewer`/`EquationContent` 细粒度 `ResizeObserver` 收敛为模块级共享实例。 | `P1-3`, `P2-1` |

---

### Batch 3：Worker 流水线贯通与翻译 / QA / RAG 后台降压（目标：首屏 <150ms、消除翻译写放大与后台争抢）

| 编号 | 改造项 | 涉及文件 | 具体技术方案 | 对应根因 |
| --- | --- | --- | --- | --- |
| **B3-1** | **Worker 一步产出预处理块 + 首段流式出屏 + 消除双解析** | `src/features/reader/mineruParse.worker.ts`、`src/features/reader/mineruParseWorker.ts`、`src/features/reader/mineruSegments.ts`、`src/features/reader/documentReaderCache.ts`、`src/features/reader/mineruOcrFallback.ts`、`src/shared/typographyNormalize.cjs`、`src/shared/parseEditFingerprint.cjs` | ① Worker 直接 `postMessage` `seg.blocks`（附带预计算 `plainText`、`approxChars`、`hasReplacementChar`、`outlineIndex`），JSON 传输改用 `Uint8Array` Transferable；② `documentReaderCache.ts` 接入 `onOutlineIndex` + `onSegment` 回调，首段 25 页 <150 ms 先行可交互，其余分批合入；③ `mineruOcrFallback.ts` 校验改走主进程/Worker 轻量摘要，守住 `deliveredByPath` 不再主线程解析 2 遍；④ 合并 `typographyNormalize.cjs` 重复 3 次的 `transformProse` 扫描；⑤ `fnv1a64Hex` 改为双 32 位无符号整数 `Math.imul` 比特等价实现（零 `BigInt` 分配，速度 15–30×）。 | `P0-4`, `P0-5`, `P0-1` |
| **B3-2** | **`buildRenderableBlocks` 窗口懒构建 + `assessMineruParseQuality` 异步/增量化** | `src/features/blocks/BlockViewer.tsx`、`src/services/mineru.ts`、`src/features/reader/parseQuality.ts`、`src/features/reader/hooks/useReaderDocument.ts` | ① `BlockViewer` 仅对当前虚拟窗口 `visibleBlocks.slice(startIndex, endIndex)` 懒构建 `RenderableMineruBlock`，缓存改为单层 `WeakMap`（消灭 20,000 个子 `Map`）；② `assessMineruParseQuality` 移入 Worker 或 `requestIdleCallback` 500 块/片异步计算，单块编辑走差量更新；③ `pdfjsBlockRepair` 改为优先修当前视口附近页或修完合并一次局部 patch，不再每 10 页触发全量 `flattenMineruPages`。 | `P0-4`, `P0-10`, `P0-3` |
| **B3-3** | **全文翻译增量状态 + 节流合并 / WAL 落盘** | `src/features/reader/readerTranslation.ts`、`src/features/reader/useDocumentTranslation.ts`、`src/features/reader/readerTranslationCache.ts` | ① `emitProgress` 改为传递本批增量 `deltaTranslations` + `translatedCount`，UI 250–500 ms 节流合并；② 落盘改为每 5–10 秒或每 100 块批量 flush + 紧凑 JSON（零缩进），**推荐方案**：主进程对译文缓存支持增量追加 NDJSON WAL（单批 <1 ms，崩溃零丢失），翻译结束/空闲时压缩归并为主 JSON；③ 翻译完成直接标记已对账版本，打开时仅对有编辑的块及可见窗口块做懒校验。 | `P0-12` |
| **B3-4** | **RAG 建索引迁出渲染主线程 + 分批事务 + 增量进度事件；QA 提问瘦身** | `src/features/reader/libraryRagIndexing.ts`、`src/services/localRag.ts`、`electron/backend/rag/indexing.cjs`、`electron/backend/rag/indexPipeline.cjs`、`src/features/reader/useReaderRagIndexActions.ts`、`src/features/reader/hooks/useQaStreaming.ts`、`src/features/reader/hooks/qaHookHelpers.ts`、`electron/backend/mineruCacheCommands.cjs` | ① 桌面端自动 RAG 建索引直接复用主进程/Worker 侧纯 Node `indexPipeline.cjs`（渲染主线程 0 同步分块）；② Phase 1 按 500 chunk 分批提交事务（避免写通道长锁 4s）；③ Phase 2 进度事件携带单篇增量状态，前端局部 patch 单篇进度条，不再每 400 ms 全库 `ragListIndexStatuses()`；④ QA 提问在 SQLite RAG `ready` 时跳过整书 `full.md` 读取且不通过 IPC 发送 `options.blocks`（20,000 条）；⑤ `mineruCacheCommands.cjs` 缓存图片自愈改为一次性 `fs.readdir` 建 `Set` 替代 1,500 次同步 `existsSync`，修复写盘用紧凑 JSON。 | `P1-4`, `P1-5`, `P2-1` |

---

### Batch 4（可选中长期进阶，Batch 1–3 实测后再定）：持久化按页分片索引（Page-Windowed Storage）

若 Batch 1–3 落地并实测后，在**同时打开多本 1,000+ 页教材**或**超低配设备（8 GB 内存）**上仍有打开延迟或内存压力，再启动本阶段架构升级：

- **核心思路**：首次 MinerU 解析或分卷合并完成时，在主进程后台 Worker 一次性物化一份版本化预处理产物（如缓存目录下的 `pq-blocks-v1/`：`manifest-outline.json` + 按 50 页切分的 `chunk-000.json`..`chunk-021.json`，或直接落入 SQLite `mineru_page_chunks` 表）。
- **收益**：
  - 打开或冷切回被卸载的 1,100 页书籍时，仅通过 IPC 读取当前页所在分片（~1.5 MB 而非 40 MB）与轻量目录索引，打开耗时从 **6–12 s 压至 <150 ms**；
  - 渲染进程只常驻当前页前后 ±2 个分片（~250 页 / ~4,000 blocks），远页自动卸载，单 Tab 堆内存从 **180–350 MB 压至 <80 MB**。
- **不立项前置条件**：Batch 1–3 已足以将 95% 场景的交互延迟压入流畅区间，因此 Batch 4 **不提前承诺工期**，待 Batch 1–3 实测指标出炉后再评审收益/复杂度比。

---

## 6. 优化前后关键指标预期对比（方案估值）

> 注：下表为基于当前代码复杂度与 1,100 页 / 20,000 blocks 负载的**方案估值**；Batch 1 动手前将先运行合成长书基准脚本，用 `perfTrace` 采集本机真实基线（Before）并留存对比证据。

| 指标项（1,100 页 / 20,000 blocks 教材） | 优化前现状（方案估值） | Batch 1 后（估值） | Batch 1–3 全量后（估值） |
| --- | --- | --- | --- |
| 打开已解析书籍主线程阻塞 | 4,500–9,500 ms | 800–1,800 ms | **<150 ms（首段可交互）** |
| BlockViewer 滚动每帧计算耗时 | 20–80 ms（掉帧） | **<0.2 ms** | **<0.2 ms** |
| 点击 PDF 双向跳转至第 950 页 | 200–500 ms | **<15 ms** | **<15 ms** |
| 鼠标在 PDF 段落间移动（hover） | 15–60 ms / 次（全树重渲染） | **<2 ms（仅 2 块局部更新）** | **<1 ms** |
| 点击选中单块（`activateBlock`） | 30–120 ms（穿透顶层 + 落盘） | **<5 ms** | **<3 ms** |
| 编辑/隐藏单个块 | 2,500–5,000 ms | **<50 ms** | **<20 ms** |
| 翻阅 600 张图表后渲染堆增量 | +250–600 MB（永不回收） | +250–600 MB | **≤64 MB（LRU 有界）** |
| 1,100 页 PDF 切片缓存命中率 | **0%**（每次重开整本 PDF） | 0% | **>95%（复用主文档代理）** |
| 全文翻译 20,000 块磁盘写放大 | 10–25 GB | 10–25 GB | **~20–50 MB（降幅 >300×）** |
| 解析后自动 RAG 建索引主线程卡顿 | 1,500–3,500 ms + 150 批全库刷新 | 1,500–3,500 ms | **0 ms（纯 Node 后台 + 局部进度）** |

---

## 7. 实施前需确认的关键决策点

在启动 Batch 1 编码前，请确认以下 4 项取舍（括号内为默认推荐）：

1. **实施范围与推进节奏**：是否按 **Batch 1 → 实测验收 → Batch 2 → 实测验收 → Batch 3 → 实测验收** 顺序推进，Batch 4（按页分片持久化）待 Batch 1–3 实测后再决定是否立项？（**默认推荐：是**）
2. **全文翻译缓存落盘格式（B3-3）**：
   - 选项 A（**默认推荐**）：保留现有 JSON 缓存文件格式，主进程在翻译进行中采用增量 NDJSON WAL 追加，翻译结束/暂停/空闲时压缩归并回主 JSON（零破坏兼容外部工具与备份导入）；
   - 选项 B：直接迁入 SQLite 译文块表（实现更简洁，但需同步更新备份导出/导入路径）。
3. **超长书多 Tab 内存策略（B2-5）**：当打开 1 本估算占用 >150 MB 的超长书并切换到第 2 本书或返回文库时，是否允许跨标签字节预算自动休眠非活跃超长书 Tab（保留页码/块位置/滚动条，无运行中翻译或 QA 时卸载重内存状态）？（**默认推荐：是，非 busy 标签按 256 MB 总预算自动休眠**）
4. **旧版 `localStorage` 块修复迁移（B1-2）**：保留前缀存在性检测（若检测到 `paperquay:block-reparse:v1:*` 键仍自动迁移，零破坏老用户数据），无旧键时零开销跳过并写完成标记。（**默认推荐：保留前置探测，零风险**）

---

## 8. 压测验证与工程门禁计划

实施每批变更时，按以下门禁独立验证并留存证据（均在隔离 `--user-data-dir` 与 `.tmp-work/` 中执行，不触碰 `%APPDATA%\PaperQuay`）：

1. **可复现合成超长书基准（先测后改）**：
   - 在 `tests/` 或 `.tmp-work/` 构建 **1,100 页 / 20,000 blocks（含 2,000 LaTeX 公式、600 图片、100 HTML 表格、2,000 条大纲）** 的合成 MinerU `content_list_v2.json` 压测夹具；
   - 复用 `src/utils/perfTrace.ts`（`pq.perf=1`）补齐 6 个核心指标埋点：`mineru.hydrate.total`、`virtualWindow.resolve.p95`、`hover.commit.count`、`activateBlock.commit.ms`、`parseEdits.resolve.ms`、`translationCache.flush.bytes`。
2. **每批必跑自动化验证**：
   - 新增/更新针对性单测：`virtualWindow` 前缀和树正确性与 20,000 项耗时断言、`parseEdits` 零编辑 O(1) 引用保持与增量指纹等价性、`fnv1a64Hex` 与旧 `BigInt` 版本比特一致性、`estimateMineruParseBytes` 数组页格式与 `pdfBlockCrop` 大文档缓存命中率、`assets.ts` LRU 驱逐与 `revokeObjectURL`；
   - 回归门禁：`npm run test:quick`、`tests/readerPaneResizePerf.test.mjs`、`tests/documentReaderHooks.test.ts`、`tests/initialChunks.test.mjs`、`git diff --check`；
 ---

## 9. 实施交付与实测验证记录（2027-01-01）

### 9.1 已落地清单（Batch 1–3 全量）

- **Batch 1（B1-1 ~ B1-7）**：
  - `src/services/parseEdits.ts`、`src/features/blocks/useBlockReparseOverrides.ts`、`src/services/blockReparseOverrides.ts`：空编辑 O(1) 短路与引用保持、O(K) 按 `blockById` 指纹化、旧 `localStorage` 迁移前缀探测与完成标记。
  - `src/utils/virtualWindow.ts`、`src/features/blocks/blockViewerWindow.ts`、`src/features/blocks/BlockViewer.tsx`：`VirtualSizeIndex`（Fenwick Tree O(log N)）、单趟 `charCodeAt` 文本度量 `WeakMap` 缓存、选区扩展 O(log N)、`residualTargetBlocks` `Set`、空选区短路、O(1) `visibleBlockIndexById` 跳转、宽比近似缩放离屏高度、修复 `transition.reset` 清空已挂载 `blockRefs` 缺陷。
  - `src/stores/useReaderHoverStore.ts`、`DocumentReaderTab.tsx`、`ReaderWorkspace.tsx`、`PdfViewer.tsx`、`PdfPageOverlay.tsx`、`PdfViewerToolbar.tsx`、`PdfReadingHeatmapBar.tsx`、`PdfAnnotationLayer.tsx`、`blockViewerContent.tsx`：悬停态外置按 `(tabId, blockId)` 局部订阅 + 修复 4 处 `memo` 击穿。
  - `useReaderDocument.ts`、`documentReaderSummarySource.ts`、`useReaderSummary.ts`、`useReaderLibraryPreview.ts`、`useReaderQa.ts`、`useQaCitations.ts`、`readerQaCommands.ts`、`useReaderAnnotations.ts`、`useSavedLibraryViews.ts`：概览输入/签名 `WeakMap` 惰性化、历史保存 800 ms 尾随防抖合并、切断瞬态 `statusMessage` 穿透、全仓 O(1) `blockById`/`blocksByPage`、`hasExistingMineruOutput` 改批量 `localPathsExist`、`useSavedLibraryViews` 拖动期间延后刷新。
- **Batch 2（B2-1 ~ B2-5）**：
  - `katexConfig.ts`（1,500 条 LRU + 宏隔离）、`markdown.ts`（1,000 条 LRU）、`safeHtml.ts`（200 条 LRU + 复用 `<template>` 替代每公式 `DOMParser`）、`blockViewerContent.tsx`（`--reader-block-scale` / `--reader-line-height-base` CSS 变量零 AST 重建缩放 + `SharedResizeObserverHub`）。
  - `assets.ts`（Blob URL + 64 MB/80 条 `ByteBudgetLruCache` + `URL.revokeObjectURL` + `resolveAssetUrlToDataUrl`）、`pdfBlockCrop.ts` & `usePdfDocumentLifecycle.ts`（复用活跃 `PDFDocumentProxy` + `keepAtLeastOne`/`pinKey` + Ctrl+Wheel O(1) 锚点页）。
  - `PdfOutlinePanel.tsx` & `usePdfOutline.ts`（`resolveVirtualWindow` 虚拟化 + 二分定位 + O(1) 跳转）、`usePdfBlockOverlay.tsx`（移除 `pageHosts` 依赖 + rAF hit-test + `hasText` 预缓存）、`usePdfScrollRestore.ts`（1/500 步长量化 + 快速锚点）、`PdfThumbnailSidebar.tsx` & `usePdfThumbnails.ts`（视口优先渲染队列）。
  - `readerResourceBudget.ts`（修复 `estimateMineruParseBytes` 支持数组型 `MineruPage`）+ `Reader.tsx`（接通 `tabByteEstimates` 256 MB 预算 + 关 Tab 释放 `evictPreparedRagDocumentCache` / `clearTabHover`）+ 文库被动预览跳过全量块加载。
- **Batch 3（B3-1 ~ B3-4）**：
  - `mineruSegments.ts`、`mineruParse.worker.ts`、`mineruParseWorker.ts`、`documentReaderCache.ts`、`mineruOcrFallback.ts`、`parseEditFingerprint.cjs`、`typographyNormalize.cjs`、`mineru.ts`、`parseQuality.ts`、`pdfjsBlockRepair.ts`、`mineruCacheCommands.cjs`：Worker 输出 `seg.blocks` + Transferable `Uint8Array` + 零 `JSON.stringify` `\uFFFD` 标记、首段 25 页流式出屏、无 `BigInt` 双 32 位比特等价 FNV-1a、单趟 `dehyphenateAndNormalizeTypography`、`buildRenderableBlocks` 窗口懒构建 + 单层 `WeakMap`、`assessMineruParseQualityChunked` 异步分片 + O(1) 增量更新、`pdfjsBlockRepair` 50 页合批、`repairMineruCacheImages` 预建 `Set` + 紧凑 JSON。
  - `readerTranslation.ts`、`readerTranslationCache.ts`、`useDocumentTranslation.ts`：增量 `deltaTranslations` + O(1) `translatedCount`、紧凑 JSON + 内存基线复用 + `createThrottledTranslationCacheWriter` 节流合并、差量源哈希对账。
  - `electron/backend/rag/indexing.cjs`、`src/services/localRag.ts`、`useReaderRagIndexActions.ts`、`libraryRagIndexing.ts`、`useQaStreaming.ts`、`qaHookHelpers.ts`、`src/services/qa.ts`：Phase 1 500-chunk 分批事务 + 原子收口、Phase 2 局部增量状态 patch、500 块分片让出主线程分块、SQLite RAG 就绪时 QA 跳过 `full.md` 与 20k `options.blocks` IPC 克隆。

### 9.2 1,100 页 / 19,800 Blocks 合成基准实测结果（`tests/longBookBenchmark.test.ts`）

| 基准项（本机实测，19,800 blocks） | 优化后实测值 | 对照 / 说明 |
| --- | --- | --- |
| `VirtualSizeIndex` 滚动 60 帧总耗时 | **0.459 ms**（**0.0077 ms / 帧**） | 旧 O(N) `resolveVirtualWindow` 单帧 **15.75 ms**（提速 **~2,045×**） |
| 跳转至第 18,000 块 + `setSize` + `resolveWindow` | **0.103 ms** | 稳定 <1 ms |
| 0 编辑 `resolveMineruBlockEdits` + `applyMineruBlockEdits` | **0.246 ms** | 原数组引用零拷贝保持 |
| 5 条编辑 `resolveMineruBlockEdits`（含 `blockById`） | **0.290 ms** | O(K_edits) |
| 全量 19,800 块双 32 位 `fnv1a64Hex` | **16.98 ms** | 零 `BigInt` 分配，与 BigInt 参考 100% 比特等价 |
| 旧 `localStorage` 迁移前缀检测 | **0.139 ms** | 无旧键跳过 40 MB `JSON.stringify` + SHA-256 |
| 120 条独立公式 KaTeX LRU 命中 | **0.136 ms**（冷态 36.55 ms） | 回看提速 **~269×** |
| 120 条含公式段落 Markdown LRU 命中 | **0.102 ms**（冷态 8.04 ms） | 回看提速 **~79×** |
| 1,100 页内存估算 & 256 MB 多 Tab 预算 | `MineruPage[]` **19.4 MB** + PDF **141.5 MB** | 2 本超长书自动只挂载活跃 Tab；141.5 MB PDF `keepAtLeastOne+pinKey` 保持命中 |
| 500 批（5,000 块）翻译节流落盘 | **50 次写盘**（零重复读盘，紧凑 JSON） | 写次数降 **10×**（20,000 块场景降幅更高） |

### 9.3 工程门禁验证结果

- `npm run lint`（`eslint . --max-warnings 0`）：**通过（0 error / 0 warning）**
- `npm run build`（`preload.bundle.cjs` + 全部 7 个 `tsconfig*.json` + `vite build` 3,048 modules）：**通过**
- `npm run mcp:bundle` + `node scripts/mcp-doctor.cjs --ci`：**通过**
- `npm test`（全量测试套，含新增 8 个长书测试/基准文件）：**3,337 pass / 0 fail / 14 skipped**
- `PAPERQUAY_PERF=1 node --test tests/readerPaneResizePerf.test.mjs`：**通过**（reading p95=12.5 ms、blockMeasures=15/15、拖动期 0 React 提交）
- `PAPERQUAY_READER_LAYOUT=1 node --test tests/mineruReaderLayout.test.mjs`：**通过**
- `npm run verify:desktop`（隔离 profile `smoke-all` 8 条真实桌面端 E2E 路径）：**全部通过，0 渲染异常**
- `git diff --check`：**通过**
- **未验证项**：尚未在真实 1,100 页 *Fundamentals of Aerodynamics* PDF 文件上做实机人工体感验收与内存快照采集，建议用户直接用该书打开验证，再决定是否启动可选 Batch 4（按页分片持久化）。

