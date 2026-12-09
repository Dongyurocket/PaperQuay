# PaperQuay v{{VERSION}}

本版本完成**阅读器跨块划词净化、公式高保真复制与多选块提炼（`note-distill-prompt-v3`）**以及**侧边栏问答自适应多轮检索（Adaptive Multi-Round Retrieval）**两项核心能力升级。

## 核心更新

- **阅读器划词净化、公式高保真复制与跨块溯源**：
  - 为全部 10 类非正文 UI 控件标注 `data-pq-selection-ignore="true"` 与 `select-none`，划词边界收窄至正文容器 `<article data-block-viewer-content>`。
  - 新增 KaTeX 感知选区序列化器 `blockSelectionSerializer.ts` 与 `Ctrl+C` 复制拦截器：自动扩展截断的 `.katex` / `.katex-display` 边界，还原标准 `$...$` / `$$...$$` 与 GFM Markdown 表格，跨块保留有序 `blockIds[]` 与 `pageRange`（上限 12,000 字符）。
- **多选块（Multi-Block）与 `NoteDistillPreviewPanel` 预览重构**：
  - 支持工具栏开关、`Ctrl/Cmd+单击`、`Shift+区间连选`、`Esc` 退出与右键快捷入口，底部悬浮动作条支持一键提炼/追加摘录卡、合并加笔记、加入问答与复制真源 Markdown。
  - 提炼升级至 `note-distill-prompt-v3`（补齐 `jsonHelpers.cjs` 防 `\t`/`\r` 吞 LaTeX 命令），预览弹窗支持打开自动生成、5 档提炼模式芯片（`auto` / `concise` / `equation` / `method` / `result`）、可选侧重输入、多块独立勾选与单块视觉重识别、“编辑源码 / KaTeX 渲染预览”双视图及可勾选推荐标签。
- **侧边栏问答自适应多轮检索（默认 `single`，一键切 `adaptive`）**：
  - 主进程新增 `qaEvidenceRegistry.cjs`（单调 `[Sn]` 编号与 16,000 tokens 证据上限）、`qaRetrievalToolbox.cjs`（6 个核心只读工具与严格范围白名单）、`qaAgenticLoop.cjs`（`maxRounds = 4`、`maxToolCalls = 10`、连续零新增早停、`qa-prompt-v3`、`AbortSignal` 全链路穿透）与 `utils.cjs` 双协议 `tool_calls` 加固（含不支持 `tools` 端点自动降级单轮）。
  - 侧边栏与脱离浮窗新增可折叠 `RetrievalTraceBlock` 实时轨迹、单轮/多轮选择器与超 12 条引用折叠（`+N 条已检索`）；偏好设置新增默认检索模式、最大轮数（2–6）与模型 `supportsTools` 选项。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证

- `npm run check`（`bundle-preload` + 6 套 tsconfig 含 `checkJs` + Vite + `npm test`）：2,005 项（1,995 通过 / 10 跳过 / 0 失败）。
- `npm run lint`：0 错误、184 条警告（阈值 206）。
- `npm run mcp:bundle` / `npm run mcp:doctor`：通过。
- `git diff --check`：通过。
- Windows 安装包未代码签名，待安装后执行桌面端手动冒烟抽检。
