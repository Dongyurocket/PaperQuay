# PaperQuay v{{VERSION}}

本版本为**识别质量提升、本地 `PDF.js` 无损恢复 `U+FFFD` 与规则清洗/正则化二期治理里程碑（Batch 1–4）**，覆盖行内公式边界空格、图/表注公式定界符、残余 KaTeX 失败、零云端成本本地符号恢复、字体编码/连字掉字归一、解析前健康探针、残余缺陷诊断闭环、ZIP 解包瘦身、冗余缓存手动清理与跨端 MCP/RAG sidecar 一致性。

## 核心更新

- **本地 `PDF.js` 无损恢复 `U+FFFD`（零云端额度）**：
  - 新增零 `require()` 共享核心 `pdfjsBlockRepairCore.cjs` 与独立派生 sidecar `pdfjs_repair_patch.json`（不改写原始 `content_list_v2.json`；`parse-edits` 通过 `WeakMap` 保持原始块指纹与最高优先级）。
  - L1–L4 四级 bbox/上下文锚点恢复，将非 BMP 数学字母（`U+1D400–U+1D7FF` / `U+210E` / 组合重音）转为标准行内 LaTeX（`$c$`、`$\beta$`、`$R$`、`$\bar{x}$`），连带修复无连字符断词（`in tentionally → intentionally`）与同块 `ff` 掉字，并支持表格 HTML 文本节点安全修补；209 篇只读样本中 6 篇代表文恢复率 **`93.8%`**（`197/210`），目标原文献 **`30/30`（100%）**，产出公式 **`569/569`** 严格 KaTeX 通过。
  - 预览、摘要/翻译、RAG 索引与 MCP（大纲/图块定位）统一叠合 `sourceSignature` 匹配的 sidecar。
- **行内公式空格、题注 `$...$` 与 KaTeX 严格模式收敛**：
  - 单遍 O(n) `renderInlineMarkdownPart` 补齐英文/数字/拉丁括号/比较算子边界空格（`20,602 → 0`），保留 CJK 紧排、标点、`'s`、`-axis`、上标脚注与货币 `$5`。
  - 图/表/代码/算法题注与脚注保留 `$...$` 定界符（`0 / 3,254` 缺失），同时保持图片 `alt`/`title` 为货币/转义安全的纯文本。
  - 修复尾随奇数 `\` / `\ `、`\text{...}` 内嵌裸数学紧致包裹（含前导变量与小数 `1.5`，不吞并尾部英文句子）、未转义 `&`、缺失学术宏（`\cosine`/`\Breve`/`\astrosun`/`\itOmega`/`\dprime`/`\sp`）、嵌套双上下标、悬空 `_`/`^` 与 `(\2.50/\text{gal})` 货币；全库 KaTeX 严格失败降至 **`37` 次 / `31` 条唯一**（`0` 自伤），预处理耗时 **`1,369 ms`**。
- **字体编码、非常规空白与闭合词表 `ff` 掉字归一**：
  - 上下文感知 Symbol / Wingdings / Adobe PUA 映射（行首 `•` 与流程箭头 `→` 优先分流，`2,513 → 0`；保留 `U+E000–U+EFFF`）；UCS-2 16 位截断假韩文恢复（`130 → 0`，真韩文 **`3/3`** 保留）；`NBSP`/特殊空格/非字符清零（`6,493 → 0`，幂等违例 `0`）。
  - 经 209 篇语料审计的零歧义闭合 `ff` 掉字词表（`8,115 → 0`，48 篇；跳过代码/数学/URL/DOI/Email 与 `$数字/单位` 货币，同步 `ragQueryUtils.cjs`）及受控行内 `word- word` 复合词空格收敛（`14 / 737`，保护 `Luft- und`/`X- and Y-`/`optimiza- cited`/`example- battery`）。
- **前置健康探针、质量摘要与残余 `U+FFFD` 交互闭环**：
  - 新增解析前最多 5 页 `PDF.js` 健康探针（仅扫描件/坏 CMap 首次直切 `is_ocr: true`），补齐文献库单篇/批量 `detectHealthProbe` 与阅读器 `onRetry`。
  - 扩展 `MineruCacheManifest` 可选字段并读取 `layout.json` 尾部 512B 元数据（`_backend` / `_ocr_enable` / `_version_name`）与 `qualitySummary`。
  - 阅读器新增可关闭的残余 `U+FFFD` 诊断提示条（循环跳转、受控 `Dialog` 逐块 AI 视觉重析与中途取消、「强制 OCR 重新识别」）、单块警示微标与 `MineruReparseDialog` 推荐强制 OCR 提示；重析 Prompt 升至 `block-reparse-v3`。
- **ZIP 解包瘦身与冗余缓存清理**：
  - `readZipWithAdm` 跳过 `.pdf`/图片二进制 UTF-8 解码，支持 `layout.json` 次级回退及外部原 PDF 可读时跳过重复写入 `*_origin.pdf`。
  - 重解析时备份旧 `layout.json` / `pdfjs_repair_patch.json` / 历史 UUID 产物（成功清理、失败保留回退）；设置页新增「扫描并清理冗余缓存」（先 `dryRun` 预览、后确认，本机 209 篇样本可释放 **`357.4 MiB`**）。

## 升级提示

- **RAG 索引**：`MINERU_RAG_EXTRACTOR_VERSION` 保持 `mineru-chunks-v6`，不静默触发全量远程 Embedding 重算。
- **翻译缓存**：受损块经空格、`$...$`、`U+FFFD`、PUA/UCS-2 或 `ff` 掉字修正后源指纹会更新，触发修正性重译属预期行为。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证

- `npm run lint`：0 错误、187 条警告（阈值 206）。
- `npm run build`（preload + 6 套 tsconfig 含 `checkJs` + Vite）：通过。
- 全量串行测试 `node --test --test-concurrency=1 "tests/*.test.ts" "tests/*.test.mjs"`：1,867 项（1,857 通过 / 10 跳过 / 0 失败；并发负载下偶发抖动的 `tests/noteVaultPerf.test.ts` 隔离复跑 2/2 通过）。
- `npm run mcp:bundle` / `npm run mcp:doctor`：通过（8 pass / 5 warn / 0 fail，文档版本头与仓库 MCP bundle 均为 `v{{VERSION}}` / 35 tools）。
- 209 篇真实 `.mineru-cache` 只读重放：通过（写入/删除 `0` 字节）。

## 验收边界（待安装后抽检）

- 尚未在打包后的 Windows 安装版窗口对代表文献（`U+FFFD` 恢复与双主题 KaTeX 基线、PUA/UCS-2 样本、残余真坏 CMap 提示条与跳转、中文混排图注公式）执行手工目视抽检。
- 尚未在安装版设置页实机点击执行「扫描并清理冗余缓存」的真实删除确认流程（自动化删除测试已在临时目录通过，真实缓存仅运行 `dryRun: true`）。
- 尚未在安装版对备份/恢复做导出与导入 smoke（本版本已将 `rendererStorageRestore.cjs` 的 `remapRendererStorage` 调整为由 `electron/preload.cjs` 显式注入并通过单测）。
- Windows 安装包未代码签名。
