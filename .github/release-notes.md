# PaperQuay v{{VERSION}}

本版本彻底解除**阅读器选块、跨屏划选复制与摘录提炼笔记的内容长度截断限制**（Batch 1–4），将「全量无损采集/复制」与「模型单次上下文预算」解耦，并支持超长选区自动分段归约提炼（Map-Reduce，`note-distill-prompt-v4`）。

## 核心更新

- **解除选块与划选低门槛硬截断（复制 / 加笔记 / 提炼全链路保真）**：
  - `blockSourceExtractor.ts` 取消默认 15 块 / 12,000 字符硬上限（不限块数，设 `500,000` 字符防 OOM 防御线并新增 `totalChars`），修复单块超限时整批变空导致按钮全灰的边界缺陷；多选动作条实时展示已选块数、页码与字数规模。
  - 移除 PDF 划词 `2,000` 字符、纯 PDF 点击单块 `4,000` 字符与正文划选 `12,000` 字符静默丢尾截断；将划词自动翻译保护独立为 `3,000` 字符阈值（超长仅跳过自动翻译，保留完整选区用于手动翻译、复制、加入笔记与 AI 提炼）。
- **根治虚拟滚动跨屏划选断选 + 快捷范围选块**：
  - `BlockViewer` 新增选区锚点虚拟窗口包络 `expandVirtualWindowForSelection`（`DEFAULT_MAX_PINNED_SELECTION_SPAN = 120` 块，重算上下 padding 零跳动），跨屏拖选与 `Ctrl+C` 不再因起始块 DOM 被卸载而丢前段。
  - 右键菜单新增「选中本节全部块」（标题块）与「选中当前页全部块」；PDF 跨页划选检测未渲染 `.textLayer` 缺口并提示右侧多选块。
- **后端提炼去冗余 + 动态上下文预算 + 自动分段归约（`note-distill-prompt-v4`）**：
  - 消除多块提炼同时发送 `blocks` 与重复 `excerpt` 的 2× Token 浪费（输入体积直降约 50%）。
  - 新增共享 `tokenBudget.cjs` 与公式/表格边界安全切分器 `noteDistillChunking.cjs`，按模型 `contextWindow` / `maxOutputTokens` 动态预算；超单次预算自动执行 2 并发 Map-Reduce 分段提炼并剥离推理 `<think>` 块，不截断选区、不断裂 `$$...$$` 与 GFM 表格。
  - 精准识别 Chat Completions `finish_reason: "length"` 与 Responses API `max_output_tokens` 截断，映射为双语稳定错误码 `NOTE_DISTILL_OUTPUT_TRUNCATED`。
- **多块锚点持久化与长原文展示稳态化**：
  - `noteStore.cjs` 的 `normalizeAnchors()` 完整保留去重 `blockIds` 与 `pageEndIndex`（SQLite 与 Vault Markdown 往返零截断）。
  - `NoteDistillPreviewPanel` 新增源文本规模徽标、>10 块单块 `max-h-40` 限高滚动与「已自动分 N 段整合」徽章；`NoteAnchorBlockView` 展开按钮标明块数/字数，展开态限高 `max-h-[480px]` 独立滚动。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证

- `npm run build`（`bundle-preload` + 6 套 tsconfig 含 `checkJs` + Vite 构建）：通过（0 错误）。
- `npm run lint`：0 错误、184 条警告（阈值 206，零新增）。
- `npm test`：2,035 项全量回归（专项新增与改动测试 48/48 + 35/35 + 19/19 全部通过；`noteVaultPerf.test.ts` 单跑 2/2 通过，最大停顿 4.48ms < 16ms）。
- `git diff --check`：通过。
- Windows 安装包未代码签名，待安装后执行桌面端手动冒烟抽检。
