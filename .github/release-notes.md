# PaperQuay v{{VERSION}}

本版本在 `v0.5.3` 基础上重点解决 **MinerU 识别表格在全文翻译中无法完整译出与排版丢失** 的问题，引入结构化 HTML 表格槽位级原位翻译与三线表保真渲染，让包含合并单元格、多级表头、数学公式和超长行数的学术表格在纯译文与双语模式下均可完整、原样排版呈现。

## 核心更新

### 1. 结构化 HTML 表格保排版翻译（保留 `rowspan` / `colspan` 与多级表头）
- **原位槽位翻译，不再拍扁表格**：新增 `src/utils/tableTranslation.ts`，直接扫描 MinerU 表格 HTML 的叶子单元格（`<caption>`/`<th>`/`<td>`，兼容嵌套表与偶发未闭合 `<td>`），仅抽取表标题、去重后的自然语言单元格与表注送入翻译模型，译后按原 HTML DOM 骨架原位回填，100% 保留 `rowspan`、`colspan`、`<thead>`/`<tbody>`/`<tfoot>`、外层粗斜体与 `<br>` 换行。
- **保护数值与公式零误改**：自动跳过纯数字、纯符号、纯单位量值（如 `1,013 kg`、`12.5 m/s`、`30 min`）、纯公式及 `C<sub>L</sub>`/`10<sup>-3</sup>`/`H<sub>2</sub>O` 等变量/化学式单元格，降低 token 消耗且杜绝模型误改实验数据；对公式内 `<`/`>` 符号做安全转义并自动配平白名单内联标签、拦截 XSS。

### 2. 取消 32 行大表截断，支持超长表格完整分批翻译
- **大表完整译出**：移除 `src/services/mineru.ts` 中超过 32 行或 3,500 字符即砍掉表体的硬截断逻辑。
- **隔离调度 + 表上下文消歧**：`src/features/reader/readerTranslation.ts` 将表格块与正文段落隔离分批，大表槽位按 `≤ 20 条 / ≤ 4,000 字符` 拆分子批次并向 `electron/backend/prompts/translationPrompt.cjs` 透传表标题与列头摘要（`tableContext`），保证短单元格术语准确一致；纯数值表 0 请求原位保留，任一子批次失败时保留失败状态便于一键续译，中途取消立即止损。
- **统一阅读器与文库页链路**：文库页全文翻译（`useReaderLibraryActions.ts`）统一复用 `buildBlockTranslationInputs` 与 `reconcileTranslations`；PDF 单栏点击表格翻译气泡自动转换为清晰 Markdown 表格展示。

### 3. 纯译文、双语与 Markdown 表格三线表排版升级
- **译文表格同样拥有学术三线表与截图对照**：`src/features/blocks/blockViewerContent.tsx` 的 `TableContentComponent` 在纯译文与双语模式下均经 `sanitizeAndRenderMineruTableHtml`（白名单清洗 + 单元格 KaTeX 渲染）输出 `.mineru-table-scroll` / `.mineru-table` 容器，完整呈现译文标题、三线表体、表注，并在纯译文模式下保留「渲染表格 / 原表截图 / 上下对照」一键切换。
- **补齐 GFM Markdown 表格样式**：为 `MarkdownContentComponent` 补充 `table` 三线表与横向滚动容器，修复手动编辑/AI 重析表格及旧版 Markdown 表格译文呈现为无边框裸表的问题；表格字号改为 `0.93em` 随阅读器缩放联动。

## 安装与升级

- **安装包**：下载 `PaperQuay-{{VERSION}}-win-x64.exe` 直接覆盖安装（仅维护 Windows x64）。
- **旧译文缓存说明**：本版本升级了结构化表格源指纹。对于升级前已翻译过的论文，再次打开时仅旧版拍扁/截断的表格译文会自动标记失效，点击一次「翻译全文」或右键表格「重新翻译此块」即可仅重译表格，原有正文段落译文直接复用不重复消耗额度。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 含 `checkJs` 类型检查与 `vite build`）：通过。
- `npm test`：1,728 项，1,718 通过、10 跳过、0 失败（含新增 `tests/tableTranslation.test.ts` 10 项回归测试）。

## 已知限制与待验收项

- 只发布和维护 Windows x64 安装包；Windows 安装包未代码签名。
- 本轮未在最终打包后的 Windows 安装版窗口执行实机联网翻译与手工逐页目视验收，安装后建议挑选含多级合并表头、单元格公式及超长表格（>35 行）的论文执行一次全文翻译，抽检纯译文与双语模式下的表格渲染效果。
