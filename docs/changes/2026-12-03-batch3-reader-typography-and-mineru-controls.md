# Batch 3 变更记录：学术阅读排版精修、零抖动交互与 MinerU 解析可控性

- 日期：2026-12-03
- 分支：`feat/reader-typography-and-mineru-controls`
- 计划来源：[2026-12-02-mineru-parse-normalization-and-typography-optimization.md](../plans/2026-12-02-mineru-parse-normalization-and-typography-optimization.md)（§3 Batch 3，D2 / D3 / D5）

## 1. 本批核心改动

### 1.1 学术级正文排版与表格 / 公式视觉精修（§3.1，D5）
- **阅读主色与行距 / 行宽 / 字体切换**：
  - `src/app/index.css` 新增浅/深主题 `--pq-reader-body`（浅色 `#1f2328`、深色 `rgba(255, 255, 255, 0.90)`，对比度均达 WCAG AAA ≥ 7:1）、`--pq-font-reader-serif` 及 `.pq-reader-serif` 学术衬线规则（代码与 KaTeX 数学字体不受影响）。
  - `src/features/blocks/blockViewerContent.tsx` 正文 `<p>` / `<ul>` / `<ol>` / `<li>` 改用 `--pq-reader-body`，默认行高收紧至 `1.75`（`26.25 * scale` px，紧凑模式 `24.75 * scale` px）；正文/标题/列表/图注/公式块居中限宽 `max-w-[76ch]`，而表格、图片、代码块、算法块及原 PDF 切片可展开至全宽。
  - `src/features/blocks/BlockViewer.tsx` 工具栏新增「无衬线 / 衬线」一键切换按钮，并与阅读偏好设置 `readerFontFamily` 持久化联动。
- **三线表精修与表注公式**：
  - `src/app/index.css` 新增 `--pq-table-rule-strong` / `--pq-table-rule-mid`，将 `.mineru-table` 升级为学术三线表风格（顶/底 2px 粗线、表头及 `rowspan` 跨行表头 1.5px 中线、轻量行底分隔线 + hover 高亮、`font-variant-numeric: tabular-nums`），取消无 `<thead>` 首行的失效 `sticky` 与会破坏 `rowspan` 的奇偶行斑马纹，仅对 `.mineru-table-scroll`（`max-height: 70vh`）内的 `thead th` 启用 `sticky`。
  - `TableContentComponent` 表注改走 `MarkdownContent`，修复表注含 `$p < 0.01$` 等行内公式时显示源码的问题。
- **独立公式卡片增强**：
  - `EquationContentComponent` 右下角新增悬停「复制 LaTeX」按钮（带「已复制」反馈）与超宽横向滚动右侧渐变提示（`.pq-equation-overflow-fade`）。
  - `src/utils/katexConfig.ts` 扩展 `convertEqnarrayToAligned` 支持 `& + &` / `& - &` 等多行续行算子对齐收拢。

### 1.2 消除 Hover 抖动、删块回顶与虚拟列表跳动（§3.2）
- **零位移悬浮操作胶囊**：
  - `src/features/blocks/blockViewerContent.tsx` 将块操作栏改为顶部边缘绝对定位悬浮胶囊（`absolute -top-3 right-2.5 z-20`，通过 `opacity` / `pointer-events` 显隐），完整保留 0.5.0「问 AI 此图/表/式」与「编辑 / AI 重析 / 原 PDF 切片」按钮（紧凑模式自动收为图标）；`showBlockMeta` /「已编辑」徽章改为左上角 `absolute -top-2.5 left-3` 轻浮标，彻底消除 hover/激活时的文档流位移（实测 `0px`）。
- **同文档滚动位置稳定**：
  - `src/features/blocks/blockViewerWindow.ts` 新增 `resolveBlockListScrollTransition`：`BlockViewer.tsx` 仅在 `mineruPath` 文档身份变化时清空 `heightMapRef` 并回顶；同文档内隐藏/删除单块、切换隐藏页眉页脚或分段追加时保留已测高度并按视口顶部锚点块偏移维持位置。
  - 修复 `BlockViewer.tsx` 中 `activeBlockId` 跳转 `useLayoutEffect` 因监听 `visibleBlocks.length` 在隐藏页眉/删块后把读者拽回旧 `activeBlockId` 的问题（引入 `lastScrolledRequestRef` 对同一跳转请求去重）。
- **文本长度感知高度估算**：
  - `estimateBlockHeight` 新增可选 `plainText` / `textLength` 参数（兼容既有无文本调用基线），按中英文字符宽度与显式换行估算段落、列表、标题、代码与算法块高度。

### 1.3 开放 MinerU 识别参数配置与本地服务 / 大文件策略（§3.3，D2）
- 沿用 0.5.0 设置契约（`src/shared/appSettingsContract.cjs`、`src/types/reader.ts`、`src/features/reader/readerShared.ts`）新增并持久化 `readerFontFamily`、`mineruModelVersion`（`'vlm' | 'pipeline'`）、`mineruLanguage`（`'auto' | 'ch' | 'en' | ...`）与 `mineruOcrMode`（`'auto' | 'force'`）。
- `src/features/reader/readerPreferencesContent.tsx` 在「阅读显示」与「文档解析」提供全局默认配置；新增 `src/features/reader/MineruReparseDialog.tsx`，在单篇「重新识别…」入口支持本次任务临时覆盖三项参数。
- `src/features/reader/mineruOcrFallback.ts` 新增 `detectMineruLanguageFromText`（配合 `extractPdfTextByPdfJs(..., { maxPages: 1 })` 快速判断中英文）并透传 `modelVersion` / `language` / `ocrMode`。
- `electron/backend/mineruCommands.cjs` 区分官方云端与本地/局域网自建端点（`isOfficialMineruCloudEndpoint` + `planMineruCloudSplits`）：本地服务不强行拆分；官方云端在超过 200 页或 200 MB 时按安全体积自动分卷；多 API Key 分卷解析启用受控并发 `min(tokens.length, 2)` 并保持有序合并。

### 1.4 `pdfBlockCrop` 局部高倍直渲与跨页逻辑续段（§3.4，D3）
- `src/features/pdf/pdfBlockCrop.ts` 改用 PDF.js `transform` 矩阵直渲裁切区域（不再创建整页离屏大 canvas），新增 `computeDirectCropCanvasPlan`：预览默认倍率 `2.0`，AI 视觉重析与带图提问（`BlockReparseModal.tsx`、`useReaderQa.ts`）使用 `mode: 'ai'` 默认倍率 `2.75`，并按 400 万像素面积上限自适应封顶。
- `src/services/mineru.ts` 新增 `isLikelyParagraphContinuation` 与 `continuationOfBlockId` 轻量元数据（不改动既有 `blockId` 与 `bbox`），跨越 `page_header`/`page_footer`/`page_number`/`page_footnote` 与 25 页分段边界（`mineruSegments.ts`）识别高置信度跨页/跨栏续段；阅读视图收紧续段顶距、翻译分批（`translationSource.ts` / `readerTranslation.ts`）避免在续段中间切批、RAG 分块（`readerRag.ts`）自动合并并处理英文连字符断词与中文无缝拼接。
- 随 Batch 1.3（v2 标题层级）与 Batch 3.4（D3 跨页续段 RAG 合并）一并收尾，将 `src/shared/ragIndexVersions.cjs` 的 `MINERU_RAG_EXTRACTOR_VERSION` 从 `'mineru-chunks-v4'` 递增为 `'mineru-chunks-v5'`，新解析/打开文献按既有懒重建机制平滑升级。

## 2. 既有测试更新说明（按计划 §4.1）
- `tests/ragRetrievalQuality.test.mjs:243` 与 `tests/readerRagContext.test.ts:278`：随 `MINERU_RAG_EXTRACTOR_VERSION` 由 `mineru-chunks-v4` 正式升级至 `mineru-chunks-v5` 同步更新版本断言。
- `tests/pdfViewerPageCountLifecycle.test.ts:214`：在 `reading-stage-fixtures` 虚拟桩补齐 `ReaderWorkspace.tsx` 新引入的 `MineruReparseDialog` 占位导出。

## 3. 验证结果
- 新增/扩展回归单测：`tests/blockViewerWindow.test.ts`、`tests/readerSettings.test.ts`、`tests/mineruMultiKey.test.ts`、`tests/mineruCommands.test.ts`、`tests/mineruContinuations.test.ts`、`tests/pdfBlockCrop.test.ts`、`tests/uiContrast.test.ts`。
- 实机 Electron（隔离 `.tmp-audit/` 用户目录，不触碰真实文库）浅色 + 深色双主题 CDP 实测：
  - 悬停/点击块垂直位移 `0px`；
  - 滚至 `scrollTop = 500` 后切换「隐藏页眉、页脚与页码」，滚动条平滑锚定至 `389.33px`（未回顶）；
  - H1–H4 字号严格递减（`26 / 21 / 17.5 / 15.5 px`）、表注与表格单元格 KaTeX 渲染、三线表 2px 顶底边框与 `tabular-nums`、D1 视图切换、`\bm`/`\label`/`eqnarray` 对齐无泄漏、D4 降级提示条、复制 LaTeX 按钮、`code`/`algorithm` 卡片、无衬线/衬线即时切换及设置页 MinerU 默认参数控件均逐项截图目视复核通过。
- `npm run build`、`npm test`、`npm run lint` 全部通过（见合并后最终验收数字）。
