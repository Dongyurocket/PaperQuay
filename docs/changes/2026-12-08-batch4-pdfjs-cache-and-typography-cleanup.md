# 识别质量提升、`U+FFFD`（）恢复与规则清洗/正则化二期优化落地（Batch 1–4）

- 日期：2026-12-08
- 对应计划：[2026-12-08 识别质量提升、`U+FFFD`（）恢复与规则清洗/正则化二期优化计划](../plans/2026-12-08-fffd-recovery-inline-spacing-and-cleaning-v2.md)
- 代码基线：`main` `e560467`（`v0.5.7`；RAG 抽取器版本保持 `mineru-chunks-v6`，原因见下方说明）
- 执行方式：主代理监督调度 Codex（经 `antigravity-codex-monitor` 分 4 批顺序实施 + 2 轮定向返工审查），主代理逐行审查 diff 并独立执行全量门禁与 209 篇真实缓存只读重放。
- 设计决策：**D1–D6 全部采纳计划推荐方案**；未新增 npm 依赖，未改写任何原始 `content_list_v2.json`，未修改真实 `.mineru-cache` 与 SQLite 数据库。
- 变更规模：工作区 `54` 个已跟踪文件修改（含 2 个既有 `src/shared/*.cjs` 的零 `require()` 调用侧注入重构）、`10` 个新增源码/测试文件与本变更记录（另存在外部未跟踪文档 `docs/plans/2026-12-08-sidebar-qa-adaptive-multi-round-retrieval.md`，保持未动）。

## 分批次改动摘要

### Batch 1（P0：C1 / C2 / C3）
- **C1（行内公式与正文边界空格）**：`src/services/mineru.ts` 引入单遍 O(n) `renderInlineMarkdownPart` 与 `joinInlineMarkdownParts`，跟踪 `display_math` / `inline_math` / `text` 边界类型（含嵌套数组与对象回退 `.filter((part) => part.text)`）；按 **D4** 为英文/数字/拉丁括号/比较算子补单空格，不强插 CJK 侧 ASCII 空格，保护标点、`'s`、`-axis`、上标脚注 `$^{a}$` 与货币 `$5`。
- **C2（图注/表注/脚注保留 `$...$`）**：`src/services/mineru.ts` 新增 `extractTypedInlineMarkdown`、`extractPlainCaptionFromMineruBlock` 与货币/转义安全的 `stripMathDelimitersForPlainText`，用于图/表/代码/算法题注与脚注保留 `$...$`，同时在 `BlockViewer.tsx` 与 `blockViewerContent.tsx`（`AssetFigure`）的 `alt`/`title` 保持去 `$` 纯文本。
- **C3（残余 KaTeX 严格失败与零自伤）**：`src/utils/katexConfig.ts` 与 `src/utils/markdown.ts` 修复尾随奇数 `\` / `\ ` 误裁、`\text|\textit|\textbf{...}` 内嵌裸数学紧致包裹（含小数原子 `1.5` 与前导变量，不吞并尾部英文句子）、`(?<!\\)&` 全量转义、缺失学术宏（`\cosine`、`\Breve`、`\astrosun`、`\itOmega`、`\dprime`、`\sp`）、嵌套花括号双上下标与连续撇号、尾随悬空 `_`/`^` 及 `(\2.50/\text{gal})` 货币数字；快路径跳过常规合法公式的重复 KaTeX 校验，预处理总耗时从 `12,882 ms` 降至 `1,369 ms`。

### Batch 2（P0/P1：R1 / C4 / C5 / C6）
- **R1（本地 `PDF.js` 无损恢复 `U+FFFD`）**：
  - 新增零 `require()` 共享核心 `src/shared/pdfjsBlockRepairCore.cjs`（+ `.cjs.d.ts`、`tsconfig.checkjs.json`）与渲染层驱动 `src/features/reader/pdfjsBlockRepair.ts`。
  - 实现完整 `U+1D400–U+1D7FF` + `U+210E` + 组合重音 **D1** 行内 LaTeX 映射（含 `\delta r` 命令间距与 `<sub>`/`<sup>`/`$...$` 防双包）、UTF-16 码元对齐 `normalizeWithRawRanges`（兼容代理对与 `ff`/连字/HTML 标签）、跨 span 块级上下文锚点、L1–L4 四级恢复（双侧唯一锚点、单侧强锚点+码点类守卫、组合重音协同、`in tentionally` 断词与同块 `ff` 掉字）、表格 HTML 文本节点安全修补与放宽 bbox 重试。
  - 按 **D2** 经 `electron/backend/mineruCacheCommands.cjs`、`electron/ipcAllowlist.cjs`、`src/services/desktop.ts` 原子读写 `<cacheDir>/pdfjs_repair_patch.json`（外部绝对 `pdfPath` 经 `pathPolicy` 校验计算 `pdfFingerprint`），并在 `useReaderDocument.ts` 接入缓存打开与新解析后的后台异步修补（带 `AbortController` 切文取消、`fallbackOriginPdfPath` 回退，且不递增 `blockScrollSignal`）。
  - `src/services/parseEdits.ts` 通过 `WeakMap`（`getUnpatchedMineruBlockContent`）始终对原始未修补块计算指纹，保证既有 `parse-edits` 不失效且优先级严格高于 sidecar。
  - 审查热修：移除未恢复表格 HTML 单元格提前写 `spans.html` 导致覆盖 `<table>` 的缺陷；`repairCoRepairText` 对 `edits` 与统计计数同步过滤重叠项；`repairTextSequence` 二轮恢复基于更新后偏移精确映射。
- **C4（PUA 上下文映射）**：`src/shared/typographyNormalize.cjs` 优先分流行首 Wingdings/Symbol 项目符号（`•`）与文本流程箭头（`→`），按官方 Unicode `SYMBOL.TXT` 映射 `U+F020–U+F0FF`（修正 `\uF0D8–\uF0E4` 与 `\uF0BE`/`\uF0BF`，移除 `\uF0F0 → U+F8FF` PUA 目标），按 Unicode 3.2 非连续精确表映射 Adobe `U+F8EB–U+F8FE` 括号件；保留 `U+E000–U+EFFF` 防撞内部占位符。
- **C5（UCS-2 截断数学字母）**：新增 `restoreTruncatedMathAlphanumerics`（`U+D400–U+D7A3 → +0x10000`，`\P{Cn}` 排除空洞，多行及 ±3 邻域 `[\uAC00-\uD3FF]` 真韩文防误伤护栏）。
- **C6（非常规空白与噪声）**：归一 `NBSP` 与 `[\u2000-\u200A\u202F\u205F]` 为 ASCII 空格（保留 `\u3000`），剥离非字符 `[\uFDD0-\uFDEF\uFFFE\uFFFF]` 与 `\uFE00`（保留 `\uFE0F`），交换游离前置组合重音。

### Batch 3（P1：R2 / R3 / R4 / R5 / P4）
- **R2（前置健康探针）**：新增 `src/features/reader/pdfHealthProbe.ts`（最多抽样 5 页，评估文本密度、`U+FFFD`、Cambria Math 异常脚本、PUA 与 Plane-1 数学字母），按 **D3** 接入 `src/features/reader/mineruOcrFallback.ts`（扫描件/坏 CMap 首次直切 `is_ocr: true`，正常 PDF 保持 `is_ocr: false` 零双倍额度浪费）。
- **R3（质量诊断与 manifest 持久化）**：新增 `src/features/reader/parseQuality.ts`（`assessMineruParseQuality`，兼容 `math_content`）；扩展 `MineruCacheManifest` 可选向后兼容字段（`modelVersion` / `language` / `usedOcr` / `mineruBackend` / `mineruOcrEnable` / `mineruVersion` / `qualitySummary`）；`electron/backend/utils.cjs` 仅读取 `layout.json` 尾部 512 字节提取后端元数据。
- **R4（多入口对齐）**：`useReaderLibraryActions.ts` 与 `useReaderLibraryBatchActions.ts` 补齐 `detectHealthProbe`（修复 `language: 'auto'` 静默回退 `'ch'`）；`useReaderDocument.ts` 补齐 `onRetry`；`tests/mineruCommands.test.ts` 锁定 `files[0].is_ocr` 载荷。
- **R5 & P4（残余 `` 闭环）**：`BlockViewer.tsx` 新增可按文档关闭的轻量诊断提示条（「下一处 ``」循环跳转、仅在有视觉模型时启用的受控 `Dialog` 逐块 AI 视觉重析与中途取消、「强制 OCR 重新识别」）；`blockViewerContent.tsx` 增加单块警示微标；`MineruReparseDialog.tsx` 基于 `qualitySummary` 与上次 `ocr=false` 状态推荐强制 OCR；`electron/backend/prompts/blockReparsePrompt.cjs` 强化 `U+FFFD` / PUA / 掉 `f` / 断词修复条款并将 `PROMPT_VERSIONS.blockReparse` 升至 `block-reparse-v3`。

### Batch 4（P1/P2：C7 / P1 / P2 / P3）
- **C7（闭合 `ff` 掉字词表与受控行内复合词空格）**：`src/shared/typographyNormalize.cjs` 与 `src/shared/ragQueryUtils.cjs` 新增经 209 篇语料审计的零歧义闭合词表 `repairClosedLigatureFDrop`（保留大小写，跳过代码/数学/URL/DOI/Email 与 `$数字/单位` 货币；剔除 `bufet`/`trafic`/`oficial`/`afixed` 等潜在冲突项）与 `tightenInlineCompoundHyphens`（保护德语 `Luft- und`、悬空复合词 `X- and Y-`、边栏 `optimiza- cited` 与破折号 `example- battery`）。
- **P1（ZIP 解包优化与 `layout.json` 回退）**：`electron/backend/utils.cjs` `readZipWithAdm` 跳过 `.pdf`/图片等二进制文件的 UTF-8 解码，返回 `layoutJsonPath` 并在 `middle.json` 缺失且 `content_list_v2.json` 缺失/损坏时作为次级回退；按 **D6** 支持 `skipOriginPdf`（`mineruCommands.cjs` 检测到外部可读原 PDF 时不重复落盘 `*_origin.pdf`）。
- **P2（重解析清理与手动缓存清理）**：`prepareMineruCacheForReparse` 将旧 `layout.json`、`pdfjs_repair_patch.json` 与 UUID 冗余文件重命名备份（成功清理、失败保留回退）；新增 `prune_mineru_cache_orphans`（按后缀分组仅清理较旧重复 UUID 副本，绝不触碰规范文件与 `images/`/`translations/`/`summaries/`/`parse-edits/`），并在 `readerPreferencesContent.tsx` 提供先 `dryRun` 预览、后确认清理按钮。
- **P3（跨端 sidecar 叠合与 `src/shared` 零 `require()`）**：新增 `src/features/reader/pdfjsRepairPatch.ts`，预览、摘要/翻译、RAG 索引与 `electron/mcp/knowledgeMcpService.cjs`（大纲与图块定位）统一叠合 `sourceSignature` 匹配的 `pdfjs_repair_patch.json`（保持 `parse-edits` 最高优先级与原始块指纹）。同时移除 `src/shared/ragIndexStatus.cjs` 与 `src/shared/rendererStorageRestore.cjs` 内既有 `require()` 并由调用侧注入（`src/shared/*.cjs` 现为 0 `require()`）。

## 209 篇真实缓存只读重放对照

| 指标 | 基线（`e560467` / `v0.5.7`） | 改动后实测 | 说明 |
| :--- | :--- | :--- | :--- |
| 行内公式与正文边界缺空格（`128` 篇） | `20,624` | `0`（Batch 1 直接兄弟边界扫描修 `20,602`，保留 CJK 括号 `38` 处） | 按 D4 策略 |
| 图注/表注/脚注丢 `equation_inline` `$...$` | `3,250` | **`0`**（终轮复算 `3,254` 字段全含 `$`） | 100% 覆盖 |
| KaTeX 严格失败（唯一条数 / 自伤） | `91` 次 / `85` 唯一 | **`37` 次 / `31` 唯一**，自伤 **`0`** | 预处理耗时 `1,369 ms`（终轮 `126,989` 条） |
| `U+FFFD` 恢复（`document-74178286` / 6 篇代表文 / 31 篇全量） | `30` / `210` / `845` 槽 | **`30/30`（100%）** / **`197/210`（93.8%）** / **`589/845`（69.7%）** | 另修断词 `149`、掉 `f` `990`；产出公式 `569/569` 严格 KaTeX 通过 |
| PUA 残留（`U+F020–F0FF` + `U+F8EB–F8FE`） | `2,513` | **`0`** | `U+E000–U+EFFF` 保留 |
| UCS-2 截断假韩文（`U+D400–U+D7A3`） | `130`（真韩文 `3`） | **`0`**（真韩文 **`3/3`** 保留） | 零误伤 |
| `NBSP` / 特殊空格 / 非字符 | `6,355` / `134` / `4` | **`0` / `0` / `0`** | 代码/数学外；幂等违例 **`0`** |
| 闭合词表 `ff` 掉字（`48` 篇） | `8,115`（含扩充词干；计划基线 `6,773`） | **`0`**（残余可改 `0`，`cofer` 误命中 `0`） | 保留 `of`/`if`/`aerofoil` 及 URL/DOI/Email |
| 行内 `word- word` 受控收敛 | `737` 候选 | 收敛 **`14`**，保留 `Luft- und`（`58`）、`optimiza- cited`（`2`）、`example- battery`（`1`） | 零误并 |
| 冗余缓存 `prune_mineru_cache_orphans`（`dryRun: true`） | `46` 目录 / `192` 文件（`357.4 MB`） | 检出 **`46` 目录 / `192` 孤儿 / `374,718,042 bytes`（`357.4 MiB`）** | 仅只读预览，删除 `0` 字节 |

## 工程门禁验证

- `npm run lint`：**通过**（`0 error / 187 warning`，持平 `v0.5.6` 基线，阈值 `206`）。
- `npm run build`：**通过**（`bundle-preload.cjs` + 6 套 `tsconfig` 含 `tsconfig.checkjs.json`、`tsconfig.tests.mjs.json` + `vite build`）。
- 全量测试：
  - 完整串行 `node --test --test-concurrency=1 "tests/*.test.ts" "tests/*.test.mjs"`：**通过**（`1,867` 项：`1,857` 通过、`0` 失败、`10` 跳过，耗时 `117.8 s`）。
  - 注：默认并发 `npm test` 在高负载下偶发命中 `tests/noteVaultPerf.test.ts` 的 `< 16 ms` 事件循环停顿断言，单独运行 `node --test tests/noteVaultPerf.test.ts` 稳定 `2/2` 通过（`maxEventLoopDelay ≈ 4.0–4.1 ms`）。
- `git diff --check`：**通过**（无空白字符问题；仅既有 LF/CRLF 提示）。

## 影响提示与待办边界

1. **`MINERU_RAG_EXTRACTOR_VERSION` 保持 `mineru-chunks-v6`**：递增至 `v7` 会改变 `readerRag.ts:903` 的 source signature，而 `localRag.ts:506/544` 检测到签名不一致后会对已有 `ready` 索引自动启动后台分阶段重建并可能调用远程 Embedding（`libraryRagIndexing.ts:282` 亦会触发）。为遵守「绝不在未获确认前静默触发全量远程 Embedding 重算」约束，暂保持 `v6`；如需统一重算历史索引可再确认升级 `v7`。
2. **翻译缓存指纹预期变化**：`C1`（128 篇公式空格）、`C2`（3,254 处题注/脚注 `$`）、`R1`（`U+FFFD` 恢复块）、`C4`/`C5`（19 篇 PUA / 2 篇 UCS-2）与 `C7`（48 篇 `ff` 掉字）会改变对应受损块的源指纹，属修正性重译预期。
3. **桌面端手工目视抽检待执行**：请按计划 §5.3 启动桌面端抽检 `document-74178286`（p.5 / p.13）、PUA/UCS-2 样本（`document-a0fc3fb6`、`document-1598dc3d`、`document-1c6ada71`、`document-246909ba`）、残余真坏 CMap 样本（`document-dceee8ab`）与中文混排/图注公式。
4. **未执行 Git 提交/推送**：全部改动保留在本地 `c:\dev\PaperQuay` 工作区待审阅。
