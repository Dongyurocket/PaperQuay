# PaperQuay v{{VERSION}}

本版本整合**识别结果规则清洗与正则化深度优化**与 **MCP 检索准确度、文本规范化及零摩擦接入修复**，大幅降低复杂公式与表格的解析/翻译失真，同时修复外部 Agent 检索中的笔记计数、双源重复、页码分裂与禁用 `env` 客户端接入问题。

## 核心更新

### 1. 识别清洗与公式/表格保真
- **公式清洗止伤与 KaTeX 预处理升级**：收窄控制词合并白名单并保护尾随 `\ }` 与旧字体外层 `{}`，扩充 `\mathbfit`/`\textdegree`/`\textmu`/`\framebox`/`\eqref`/`\ref` 宏，多 `\tag` 独立公式转为行内编号，并用递归嵌套环境栈重写 `\left`/`\right` 配平。197 篇真实论文（118,391 条公式）只读重放严格失败从 `231` 降至 `85`（−63.2%），自伤回归 `40 → 0`。
- **HTML 表格 `<`/`>` 防截断与安全渲染**：修复表格公式内未转义 `<`/`>` 造成的翻译槽位与 Markdown 转换截断（`27 → 0` / `2 → 0`），支持嵌套表格外层正文回写与 MathML `<mfrac>` 降级；补齐 `safeHtml` / `NoteMathText` 奇偶反斜杠、货币识别与尾随正文保留。
- **双层排版归一与手改保护**：新增共享模块 `src/shared/typographyNormalize.cjs`，展示层展开连字并剥离软连字符/零宽/控制符（保留数学字母外观），检索层 `rag_chunks_fts` 自动迁移并对称折叠数学字母；保守断词保留 `aero-structural` 等复合词前缀并正确闭合 `aerodynamics` 与跨行 `eV-\nTOL`；人工编辑/AI 重析覆盖块跳过 OCR 启发式清洗；统一过滤 `page_aside_text` 边栏水印并同时保留图片图注与图脚注；修复 `normalizeMarkdownMath` 全部非幂等块（`8 → 0`）。

### 2. MCP 检索准确度、契约与零摩擦接入
- **笔记统计、FTS 健康探测与单源去重**：`get_paper_brief`、`search_notes({ paperId })` 与 `get_paper_graph_neighbors` 统一按 `paper_id` / `linked_paper_id` / `note_paper_links` 三路并集去重；移除 `search_notes` 旧路径并新增严格只读 `notes_fts` 滞后探测（自动 LIKE 补全并返回 `warning`）；`read_paper_content` 新增 `sourceType`（默认 `auto` 按页优先 `mineru-markdown`、缺页回退 `pdf-text`）；修复 `readerRag` 与笔记分块重叠腰斩英文词尾问题。
- **跨工具页码双标与长文分页**：大纲、概览、批注与图表工具全线双标 `pageIndex`（0-based）与 `pageNumber`（1-based）；`read_paper_content` 支持 `pageNumber`、`pageStart`/`pageEnd`（闭区间 ≤20 页）、`offset` 分页与仅标题页 `pageNotice`；`get_paper_brief` 支持 `outlineLimit` / `outlineMaxDepth` / `includeAiSummary`；未声明参数返回 `ignoredParameters` 软告警（`update_paper` 保持严格拒绝，工具总数维持 35）；MCP 大纲接入 `parse-edits` FNV-1a-64 指纹校验跳过过期编辑；摘要提示词升至 `summary-prompt-v6` 并要求保留原文内部数值矛盾。
- **Manifest v2 与免 `env` 启动器**：`bundle-manifest.json` 升至 `schemaVersion: 2`（含全源码依赖图 `sourceGraphSha256` 与安装态 `verifyInstalledMcpBundle`）；随包生成 `paperquay-mcp.cmd`（Windows 片段经 `cmd.exe /d /c` 规避 Node 22/24 `shell: false` `EINVAL`）与 `paperquay-mcp.sh`，设置页提供标准/免环境变量模式切换与开发态系统 Node 绝对路径探测；增强 `mcp-doctor` 与 `sync-mcp-config --init-proma`。

## 升级提示

- **RAG 索引版本升级至 `mineru-chunks-v6`**：既有已索引文献会显示「RAG 待更新」角标，供按需/手动重建，不会静默消耗远程 Embedding；`rag_chunks_fts` 会在打开数据库时自动迁移回填。
- **翻译缓存指纹**：含 Unicode 连字的文献展开连字与零宽字符后，对应块指纹会更新并触发修正性重译。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证

- 构建（preload + 6 套 tsconfig 含 `checkJs` + Vite）、ESLint（0 error / 187 warning）、全量单测（1,816 项：1,806 通过 / 10 跳过 / 0 失败）、`mcp:bundle` / `mcp:doctor` 及 197 篇真实语料只读重放结果详载于仓库 `CHANGELOG.md`。

## 验收边界（待安装后逐项抽检）

- 尚未在打包后的 Windows 安装版窗口逐页手工抽检以下场景：密集公式（多 `\tag` / 重音旧字体 / 控制空格）、含 `<`/`>` 的 HTML 表格翻译、边栏水印过滤与图脚注显示、中文区间 `~` 渲染、手改 `<sub>`/`<sup>` 块保真。
- 尚未在脱离源码目录的 Windows 安装环境手工验证 `cmd.exe /d /c paperquay-mcp.cmd`（无 `env`、`shell: false`）的窗口闪烁、进程退出收敛及写护栏行为。
- 仓库外 Agent Skill 镜像（如需同步）需在本地按需运行 `npm run skills:sync`。
- Windows 安装包未代码签名。
