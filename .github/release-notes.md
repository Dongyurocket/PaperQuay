# PaperQuay v{{VERSION}}

本版本在 `v0.5.0` 基础上合入 **MinerU 解析链路、后处理正则化、数学/表格保真与学术级阅读排版（Batch 1–3）**，并完成全仓库项目文档、Skills 与 MCP 协议/配置工具的审阅优化。

## 核心更新

### 1. MinerU API v4 契约修复、可控参数与解析健壮性（Batch 1 & 3）
- **API v4 请求体修正与退避重试**：将 `enable_formula`、`enable_table`、`language`、`model_version` 与 `files[0].is_ocr` 规范放入 JSON body；为申请/轮询（30s）与上传/下载（180s）增加超时，轮询对网络错误/`429`/`5xx` 指数退避重试、`401`/`403` 快速失败；分卷异常自动清理临时目录，`middle.json` 与 `full.md` 图片路径精确重写。
- **全局默认 + 单篇覆盖识别参数**：设置页「文档解析」开放默认模型版本（`vlm`/`pipeline`）、识别语言（`auto`/`ch`/`en` 等，自动模式按 PDF 首页快速探测）与 OCR 模式（自动/强制）；单篇「重新识别…」弹窗支持本次任务临时覆盖三项参数。
- **云端/本地分卷策略与多 Key 并发**：本地/局域网自建端点不再强行拆分；官方云端超过 200 页或 200 MB 自动分卷，多 API Key 启用受控并发并有序合并。

### 2. 正则误杀清零、表格 KaTeX 与全仓库统一学术宏（Batch 1 & 2）
- **清零 8 类公式/文本正则破坏**：修复 Drop Cap 误杀 `$A^{T}$`/`$W^{Q}$`、`\ ` 误转 ` \\ `、`\ Omega` 删反斜杠、`$$$` 误替为单 `$`、损坏温度正则、内嵌括号与行内代码未保护、多行数学围栏串台及相邻行内公式被插 `\n\n`；统一 `content_list_v2` 标题层级提取并修复跨 25 页分段断链。
- **统一 KaTeX 学术宏与优雅降级**：新增 `src/utils/katexConfig.ts` 接入全仓库 6+ 处渲染点，支持 `\bm`、`\label`、`\nonumber`、`\mbox`、`\degree`、`\celsius`、`\mathbbm` 等宏与 `eqnarray` → `aligned` 预处理；遇不兼容语法时先优雅降级并附「查看原 PDF 切片 / AI 重析」提示条，公式右下角新增悬停「复制 LaTeX」。
- **HTML 表格公式渲染与视图切换**：清洗后的表格单元格与表注支持 KaTeX 与 `<math>` TeX 注解渲染；有可用 HTML 表格时默认仅展示渲染表格，顶部一键切换「渲染表格 / 原表截图 / 上下对照」，下方独立展示表注。
- **结构保真与表格翻译**：映射 H1–H4 标题层级，显式保真 `code`、伪代码 `algorithm` 卡片与有序列表；收口统一 `htmlTableToMarkdown`（保留 `colspan`/`rowspan`、`<sup>`/`<sub>` 与公式），表格翻译统一覆盖表题、表体与表注。

### 3. 学术阅读排版、零抖动交互、高倍直渲与跨页续段（Batch 3）
- **学术排版精修**：浅/深主题正文升级 WCAG AAA 阅读主色（`--pq-reader-body`），支持工具栏与设置页一键切换无衬线 / 学术衬线字体（`.pq-reader-serif`），默认 `1.75` 行高与 `max-w-[76ch]` 居中阅读列，表格升级学术三线表（`tabular-nums`）。
- **零位移交互与滚动稳定**：块操作栏改为顶部边缘绝对定位悬浮胶囊（悬停/点击位移 `0px`，保留「问 AI 此图/表/式」与编辑/重析/切片）；隐藏或删除单块、切换隐藏页眉页脚不再回顶，并引入文本长度感知高度估算。
- **局部高倍直渲与跨页逻辑续段（`mineru-chunks-v5`）**：`pdfBlockCrop` 改用 PDF.js `transform` 矩阵直渲裁切区（预览 `2.0x`、AI 视觉 `2.75x`）；识别跨页/跨栏逻辑续段（保留原始 `blockId`/`bbox`），阅读收紧段距、翻译不断批、RAG 自动合并续段并将抽取器升级至 `mineru-chunks-v5`。

### 4. MCP 协议增强、Skills 与文档全面对齐
- **MCP 协议与工具注解（35 工具：21 只读 / 14 写入）**：支持 `2025-03-26` / `2024-11-05` 协议协商，为全部 35 个工具声明标准 `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）；统一设置页 Node `22.13` 口径与 `PAPERQUAY_MCP_EMBEDDING=off` 大小写处理。
- **Skills 与配置运维**：修复 `scripts/sync-skills.cjs` 版本元信息漏检并支持多目标目录同步（保护跨客户端软链）；升级 `scripts/mcp-doctor.cjs` 自动诊断 Antigravity / Claude Code / Claude Desktop / Codex / Cursor / Proma 客户端配置；更新全部 5 个仓库 Skill 与项目文档。

外部用户从 GitHub 安装或更新 Skills：

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<你的 Agent skills 目录>"
```

## 安装与升级

- **安装包**：下载 `PaperQuay-{{VERSION}}-win-x64.exe` 安装（仅维护 Windows x64）。
- **平滑升级**：`mineru-chunks-v5` 会在打开或提问时按需后台暂存重建，重建完成前旧索引继续可用；升级前建议在「设置 → 备份与迁移」导出 `.pqbackup`。
- **MCP**：安装包内置 35 工具 MCP 服务，无需单独安装 Node.js；打开「设置 → MCP 服务」复制对应客户端配置即可。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run typecheck`：六套 tsconfig（含 `checkJs`）全部通过。
- `npm run build`：通过（`bundle-preload.cjs` + `typecheck` + `vite build`）。
- `npm test`：1,704 项，1,694 通过、10 跳过、0 失败。
- `npm run skills:check` / `npm run mcp:bundle` / `npm run mcp:doctor`：5 个 Skills（v{{VERSION}}）同步通过；`mcp:doctor` 10 pass / 0 warn / 0 fail。
- 实机抽检：Batch 3 已在隔离数据目录完成 Electron 浅/深双主题 CDP 验证（零位移悬浮栏、隐藏页眉不回顶、三线表与表格/表注 KaTeX、无衬线/衬线切换、MinerU 参数控件）。

## 已知限制

- 只发布和维护 Windows x64 安装包；Windows 安装包未代码签名。
- 本轮未在最终打包后的 NSIS 安装版窗口重跑全量手工点选回归，安装后建议抽测一次阅读器三线表/公式排版、单篇 MinerU 参数重析与外部 Agent MCP 握手。
