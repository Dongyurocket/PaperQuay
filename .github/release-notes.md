# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

本版本聚焦千页级超长书籍/教材（如 *Fundamentals of Aerodynamics*，约 1,000+ 页 / 20,000 个 MinerU 结构块）解析后的阅读卡顿治理，全链路消除同步主线程风暴、交互掉帧、内存泄漏与后台争抢：

- **打开水合与编辑短路提速**：
  - `parseEdits` 对空编辑表 O(1) 短路保持原数组引用，有编辑时按 `blockById` O(K) 计算指纹；`fnv1a64Hex` 改写为双 32 位零 `BigInt` 比特等价实现；旧 `localStorage` 迁移键增加前缀探测跳过 40 MB `JSON.stringify` + SHA-256；概览输入与签名改为 `WeakMap` 惰性计算；文库 MinerU 存在性探测改用单次批量 `localPathsExist`，不再整包读取数十 MB JSON。
  - `mineruParse.worker.ts` 支持 Transferable `Uint8Array` 并直接回传已展平 `seg.blocks` 与无 `JSON.stringify` 的 `\uFFFD` 标记，接入首段 25 页流式出屏并消除 `deliveredByPath` 双解析；合并排版单趟 `dehyphenateAndNormalizeTypography`；后端图片缓存自愈预建目录 `Set` 替代千次 `fs.existsSync` 并写紧凑 JSON。
- **O(log N) 虚拟滚动、悬停局部订阅与 `memo` 修复**：
  - 新增 Fenwick Tree `VirtualSizeIndex` 与单趟 `charCodeAt` 高度估算 `WeakMap` 缓存（19,800 块单帧滚动耗时由 ~15.75 ms 降至 ~0.008 ms）；`BlockViewer` 改为活跃窗口懒构建 `buildRenderableBlocks`、异步分片质量评估、`residualTargetBlocks` `Set`、空选区短路与 O(1) 跳转。
  - 新增 `useReaderHoverStore` 将 `hoveredBlockId` 移出顶层 React state，仅悬停涉及的 1–2 块与对应页局部更新；修复 `PdfViewer` 内 4 处 `memo` 击穿；切断点击块 `statusMessage` 对顶层与侧边栏的穿透；阅读历史保存接入 800 ms 尾随防抖合并；分栏拖动期间延后 `useSavedLibraryViews` 刷新。
- **渲染缓存、内存止漏与千页 PDF 专项治理**：
  - 为 KaTeX（1,500 条 + 宏隔离）、Markdown 数学规范化（1,000 条）与 MinerU HTML 表格（200 条 + 复用 `<template>` 替代每公式 `DOMParser`）新增有界 LRU 缓存；`MarkdownContent` 改用 CSS 变量缩放实现零 AST 重解析；公式与标签共享单个 `ResizeObserver`。
  - `assets.ts` 消除图片 Base64 往返编解码，改用 Blob URL + 64 MB/80 条有界 LRU 自动 `URL.revokeObjectURL`；`pdfBlockCrop` 复用主阅读器活跃 `PDFDocumentProxy` 并对回退缓存启用 `keepAtLeastOne` + `pinKey`，根治 >736 页 PDF 切片 0% 缓存命中抖动；`PdfOutlinePanel` 接入虚拟滚动与二分查找、`usePdfBlockOverlay` rAF 合并 hit-test、Ctrl+Wheel 锚点 O(1) 化，并修复 `estimateMineruParseBytes` 在 `Reader.tsx` 正式接通 256 MB 跨标签字节预算。
- **翻译、RAG 与侧边栏 QA 后台降压**：
  - 全文翻译改为增量 `deltaTranslations` + 内存基线复用 + 节流合并紧凑落盘与差量对账，显著降低磁盘写放大；RAG Phase 1 按 500 chunk 分批提交事务、Phase 2 局部增量 patch 进度、主线程分块每 500 块让出事件循环；侧边栏 QA 在 SQLite RAG 就绪时跳过整书 `full.md` 加载与 20,000 块 IPC 克隆。

> 验证说明：本次发布已完成 `version:check`、`npm audit --omit=dev`、`lint`、`build`（7 套 tsconfig + Vite）、`mcp:bundle`、`mcp-doctor --ci`、`release:preflight`、全仓默认并发 `npm test`（3337 项通过 / 0 失败，含 1,100 页 / 19,800 块合成压测基准与 7 组长书专项单测）、`readerPaneResizePerf`、`mineruReaderLayout`、`verify:desktop` 离线桌面 E2E 旅程，以及 GitHub Actions 构建与 Windows 升级校验；真实千页书籍交互体感与安装版真机验收由用户安装后核对。

## English

This release applies to Windows x64.

This release eliminates post-parse lag and memory leaks when reading ultra-long books and textbooks (1,000+ pages / ~20,000 MinerU blocks, such as *Fundamentals of Aerodynamics*):

- **Fast Hydration & Edit Short-Circuiting**:
  - Short-circuited empty `parseEdits` in O(1) while preserving array identity and reduced non-empty edit validation to O(K) via `blockById`; replaced `BigInt` FNV-1a with a bit-identical dual-32bit `Math.imul` implementation; added a legacy `localStorage` prefix probe to skip 40 MB `JSON.stringify` + SHA-256 on open; made summary inputs/signatures lazy via `WeakMap`; switched `hasExistingMineruOutput` to a single batched `localPathsExist` stat call.
  - Upgraded `mineruParse.worker.ts` to accept Transferable `Uint8Array`, emit pre-flattened `seg.blocks` and non-`JSON.stringify` `\uFFFD` flags, stream the first 25-page segment immediately, and avoid double-parsing `deliveredByPath` payloads; merged single-pass `dehyphenateAndNormalizeTypography`; replaced per-image `fs.existsSync` loops in `repairMineruCacheImages` with a prebuilt directory `Set` and compact JSON writes.
- **O(log N) Virtual Scrolling, Scoped Hover & Memo Fixes**:
  - Added a Fenwick-tree `VirtualSizeIndex` and single-pass `charCodeAt` height metrics cache (reducing 19,800-block scroll resolution from ~15.75 ms to ~0.008 ms/frame); switched `BlockViewer` to lazy window-only `buildRenderableBlocks`, chunked async parse quality checks, `Set`-based `residualTargetBlocks`, empty-selection short-circuits, and O(1) jumps.
  - Moved `hoveredBlockId` into `useReaderHoverStore` for per-block/per-page granular subscriptions; fixed 4 `React.memo` breaks inside `PdfViewer`; decoupled transient `statusMessage` from top-level and sidebar re-renders; added 800 ms trailing debounce to reading history persistence; deferred `useSavedLibraryViews` refreshes during pane drags.
- **Render Caches, Memory Leak Fixes & 1,000-Page PDF Governance**:
  - Added bounded LRU caches for KaTeX (1,500 entries with macro isolation), Markdown math normalization (1,000 entries), and MinerU HTML tables (200 entries + reusable `<template>` instead of per-formula `DOMParser`); decoupled `MarkdownContent` zoom/line-height via CSS custom properties for zero-AST-reparse scaling; consolidated equation/tag `ResizeObserver` instances into a shared hub.
  - Replaced base64 round-trips in `assets.ts` with Blob URLs under a 64 MB / 80-item LRU with `URL.revokeObjectURL`; enabled `pdfBlockCrop` to borrow the active `PDFDocumentProxy` and pinned fallback docs with `keepAtLeastOne` to stop 0%-hit thrashing on >736-page PDFs; virtualized `PdfOutlinePanel` with binary search, coalesced `usePdfBlockOverlay` pointermove hit-tests in rAF, made Ctrl+Wheel zoom anchor O(1), fixed `estimateMineruParseBytes` for array-based `MineruPage`, and wired the 256 MB cross-tab memory budget in `Reader.tsx`.
- **Translation, RAG & Sidebar QA De-Congestion**:
  - Switched full-document translation to incremental `deltaTranslations`, in-memory baseline reuse, throttled compact JSON flushes, and delta source-hash reconciliation; batched RAG Phase 1 into 500-chunk transactions, patched Phase 2 progress incrementally without full-library refreshes, yielded every 500 blocks during chunking, and skipped full-book `full.md` loading and 20k-block IPC cloning in sidebar QA when SQLite RAG is ready.
