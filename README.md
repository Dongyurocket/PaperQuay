<h1 align="center">PaperQuay</h1>

<p align="center">
  中文 | <a href="./README_EN.md">English</a>
</p>

<p align="center">
  <strong>本地优先的开源 AI 论文工作台。</strong><br>
  PDF 阅读、全文翻译、结构化概览、笔记、本地 RAG 与外部 Agent 接入，集中在一个桌面应用里。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.5.1-2563eb?style=flat-square" alt="Version v0.5.1">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-4b5563?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/built%20with-Electron-47848f?style=flat-square" alt="Electron">
  <img src="https://img.shields.io/badge/frontend-React%20%2B%20TypeScript-0f766e?style=flat-square" alt="React TypeScript">
  <img src="https://img.shields.io/badge/storage-local%20SQLite-111827?style=flat-square" alt="本地 SQLite 存储">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--only-b91c1c?style=flat-square" alt="AGPL-3.0-only">
</p>

<p align="center">
  <a href="./docs/USER_MANUAL.zh-CN.md">用户手册</a> |
  <a href="#近期更新">近期更新</a> |
  <a href="#功能概览">功能概览</a> |
  <a href="#下载与安装">下载与安装</a> |
  <a href="#mcp-与外部-agent">MCP</a> |
  <a href="#本地开发">本地开发</a> |
  <a href="./CHANGELOG.md">更新日志</a>
</p>

> **仓库说明**：本项目基于 [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay)，由 [@Dongyurocket](https://github.com/Dongyurocket) 维护，许可证为 `AGPL-3.0-only`。Fork 版增强了排版清洗、BBox 原始切片、AI 区块重析、长文档分卷、本地 RAG、MCP 混合检索和 Zotero 选择性同步。

<p align="center">
  <img src="./docs/assets/readme-hero.svg" alt="PaperQuay 功能概览" width="920">
</p>

---

## 这是什么

PaperQuay 面向研究生、科研人员和需要持续阅读论文的用户。文献导入、阅读、翻译、概览、批注、笔记、整理和知识库检索都在本地完成。Zotero 可作为导入来源，但不是必需依赖。

| 常见问题 | PaperQuay 的做法 |
| --- | --- |
| 翻译打断阅读 | 全文翻译按结构块缓存，点击原文即可查看对应译文 |
| 中英文对照分散注意力 | 保留原始 PDF，需要时再跳到对应译文 |
| 笔记脱离原文 | 笔记、标签、双链和文献引用保存在本地，可跳回 PDF 位置 |
| 逐篇速读耗时 | 在文献库中生成并保存结构化概览 |
| 模型选择受限 | 支持任意 OpenAI 兼容接口、模型和参数 |
| 文献整理繁琐 | 外部 Agent 经 MCP 批量补全元数据、打标签和分类，写入可预览、可回读 |

<p align="center">
  <img src="./docs/assets/main.png" alt="PaperQuay 文献库与详情面板" width="1200">
</p>

---

## 近期更新

- **v0.5.1**：MinerU 解析链路、数学/表格保真、学术级排版与 MCP/Skills 全面升级。修正 MinerU API v4 请求体契约、轮询退避重试与分卷合并路径重写，清零 Drop Cap、控制空格与温度等多处公式/正文正则误杀，统一 `content_list_v2` 标题层级并修复跨 25 页分段断链；全仓库 6+ 处统一接入 KaTeX 学术宏与优雅降级（带原 PDF 切片/AI 重析与复制 LaTeX），HTML 表格支持单元格/表注 KaTeX 渲染与「渲染表格 / 原表截图 / 上下对照」一键切换，收口 `htmlTableToMarkdown` 并保真 H1–H4、`code`、`algorithm` 与有序列表；阅读器升级 AAA 正文主色、无衬线/衬线字体一键切换、76ch 行宽、学术三线表、零位移悬浮操作胶囊、删块/隐藏页眉不回顶、`pdfBlockCrop` 局部高倍直渲与跨页逻辑续段（RAG 升级 `mineru-chunks-v5`），开放全局与单篇 MinerU 模型/语言/OCR 参数及官方云端 200 页/200 MB 分卷；为 35 个 MCP 工具补齐标准 `annotations` 与 `2025-03-26` 协议协商，修复 `skills:check` 版本漏检并升级 `mcp:doctor` 多客户端配置自检。
- **v0.5.0**：里程碑版本，涵盖五批核心升级与底层加固。RAG 升级中文与长表保结构分块、停用词与短词精确兜底、余弦 `vec0` 与单篇多样性配额、多轮追问条件 Query 改写及笔记批量 KNN + BM25；引入统一 Prompt 注册表、`[S1]` 引用徽章与悬停预览、流式思考过程折叠、消息重试/编辑/删除、贴图与图表公式块一键提问、`@page/@refs/@notes/@annotations` 指令与 `/` 快捷模板；侧边问答迁入 SQLite 主库支持跨文献全局会话、跨会话搜索与 `.pqbackup` 备份重映射；知识图谱清零 8 项交互与数据 Bug，重构章节加权文档向量、自适应 ABTT 互近邻与全量本地互引，新增 Louvain 主题社区发现、多维分面筛选、社区一键跨文献问答/生成阅读清单，以及第 35 个 MCP 工具 `get_paper_graph_neighbors`；同步修复多文献归属混乱、分阶段重建权限绕过、LLM 参数丢失、SSE 断帧及后台标签页回答丢失等 P0 缺陷。
- **v0.4.46**：MCP 工具扩展至 34 个（新增文库总览、单篇精读上下文、大纲、参考文献、引用导出与 PDF 批注读取），并将 5 个配套 Skills 收敛为仓库单一事实源。
- **v0.4.45**：新增 MinerU 识别结果手动编辑与多余块隐藏，解析编辑层持久化保存并统一生效至正文、目录、翻译、摘要、问答与 RAG 索引。
- **v0.4.44**：修复 AI 重解析区块后译文不同步的问题，译文缓存升级 v2 按块校验源文本指纹。
- **v0.4.43**：修复知识图谱全量布局退化为 45° 共线的问题（全量启用 `fcose` 谱初始化，增量保持就近落位）。

完整记录见 [CHANGELOG.md](./CHANGELOG.md)，安装包见 [Releases](https://github.com/Dongyurocket/PaperQuay/releases)。

---

## 功能概览

| 模块 | 能力 |
| --- | --- |
| 文献库 | SQLite 保存论文、作者、分类、标签、附件、笔记、批注和设置；拖拽导入 PDF，入库前确认元数据；支持复制、移动、保留原路径，多选批量和组合筛选 |
| 元数据 | 按 DOI 或标题查询 OpenAlex，Crossref 兜底；中文论文未命中时由模型提取首页信息；支持作者单位、ORCID、论文语言、引用键和 BibTeX 导出 |
| 分类与标签 | 多级分类、拖拽排序、标签、收藏 |
| 文档解析 | MinerU API v4 解析与自建本地端点支持；全局与单篇可配模型版本（`vlm`/`pipeline`）、语言与强制 OCR；多 Key 受控并发与轮询退避重试；官方云端 200 页/200 MB 自动分卷合并、解析缓存自愈 |
| 阅读器 | PDF 与结构块联动、批注、阅读热力、长文档窗口化与零位移悬浮操作胶囊；无衬线/衬线学术排版、76ch 行宽、三线表与单元格 KaTeX（支持渲染/截图/对照切换）、全仓库统一 KaTeX 学术宏与复制 LaTeX、`code`/`algorithm`/H1–H4 保真、局部高倍 PDF 切片、跨页逻辑续段、单块 AI 重析与识别结果手动编辑/隐藏 |
| 翻译 | 全文翻译与块级指纹缓存（跨页续段不断批、结构化表格翻译）、划词翻译、批量翻译标题、独立标题翻译；支持术语表、领域风格规则、RPM 限速、中文文献跳过及附加译版 PDF |
| 论文概览 | 按背景、问题、方法、实验、发现、结论和局限分节保存，上下文预算自适应裁剪，打开即读缓存 |
| 阅读器问答 | SQLite 持久化与跨文献全局会话、跨会话搜索；基于本地 RAG（当前文献/选定文献/全库）与多轮条件 Query 改写；`[S1]` 引用悬停预览与跨文献新标签跳转、流式思考折叠、重试/编辑/删除、`Ctrl+V` 贴图与图表公式块一键提问、`@page/@refs/@notes/@annotations` 与 `/` 快捷模板、HTML 沙盒公式定位及存为/追加笔记 |
| 笔记 | Tiptap 富文本；8 种页面类型和 11 个模板；双链、标签、文献引用、摘录卡、引用样式、笔记图谱、Obsidian 兼容 vault 及 BM25 + 批量 KNN 混合检索 |
| 本地 RAG | 向量 KNN（余弦距离）+ FTS5 + 短词精确兜底 + RRF 混合检索；`mineru-chunks-v5` 中文/长表保结构与跨页逻辑续段合并分块、单篇多样性配额；文献级状态筛选、选中批量建立/更新/重试与自动重试 |
| 知识图谱 | 文献、笔记、标签、分类和引用节点；章节加权文档向量与自适应 ABTT 互近邻语义边（带桥接保护与可解释性）；全量本地互引、Louvain 主题社区发现、多维分面筛选、笔记体检联动、BFS 同心局部径向布局、LOD 与社区一键跨文献问答/生成阅读清单 |
| Zotero | 读取 `zotero.sqlite` 临时副本，不改原库；支持全量导入或按分类、条件检索后选择性同步 |
| 备份 | 密码保护的 `.pqbackup` 单文件导出与导入；完整包含 SQLite 问答会话、解析编辑层、缓存与跨机路径自动重映射，导入后重启替换并保留回滚点 |
| 其他 | 浅色 / 深色主题、命令面板（`Ctrl+K`）、应用内更新检查 |

操作步骤见[用户手册](./docs/USER_MANUAL.zh-CN.md)。

### 阅读与问答

<p align="center">
  <img src="./docs/assets/reader.png" alt="PaperQuay 阅读器：PDF、结构块与文档问答" width="1200"><br>
  <sub>PDF、结构块和文档问答在同一页联动。</sub>
</p>

### 笔记与关系

<table>
  <tr>
    <td width="50%"><img src="./docs/assets/notes.png" alt="PaperQuay 笔记工作区"></td>
    <td width="50%"><img src="./docs/assets/graph.png" alt="PaperQuay 笔记关系图"></td>
  </tr>
  <tr>
    <td align="center"><sub>富文本笔记、模板与大纲</sub></td>
    <td align="center"><sub>双链与文献关系图</sub></td>
  </tr>
</table>

---

## 下载与安装

从 [GitHub Releases](https://github.com/Dongyurocket/PaperQuay/releases) 下载 Windows x64 `.exe`。

自 0.4.24 起只发布、维护和测试 Windows x64。macOS 和 Linux 可从源码自行打包；历史平台安装包仍保留在 Releases 中。

### 快速开始

1. 打开“设置 → AI 模型”，填写 OpenAI 兼容接口的 Base URL、API Key 和模型。
2. 在“文库与 Zotero”设置文献存储目录和导入模式。
3. 在“文档解析”填写 MinerU API Token。需要本地 RAG 时，再配置 Embedding。
4. 拖入 PDF，确认元数据后入库。
5. 建立分类、添加标签，打开论文开始阅读。

可选外部服务：

- OpenAI 兼容 API：翻译、概览、问答和区块重析。
- MinerU：结构化解析。
- Embedding API：RAG 与笔记语义检索。
- OpenAlex / Crossref：元数据查询，需要联网。

---

## MCP 与外部 Agent

PaperQuay 内置 MCP stdio 服务，支持 `2025-03-26` / `2024-11-05` 协议协商与标准工具 `annotations`（`readOnlyHint`/`destructiveHint` 等），外部 Agent 可直接读取本地 SQLite。当前提供 35 个工具（只读 21、写入 14）。

- **只读检索**：`get_library_overview`、`search_papers`、`get_paper_details`、`get_paper_brief`、`get_paper_outline`、`get_paper_graph_neighbors`、`search_knowledge_base`、`read_paper_content`、`read_paper_figure`、`list_paper_references`、`export_citations`、`list_annotations`、`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`、`list_categories`、`preview_delete_papers`
- **Zotero**：`zotero_list_collections`、`zotero_search_items`、`zotero_preview_sync`、`paperquay_sync_from_zotero`
- **文库写入**：`import_pdfs`、`manage_category`、`set_paper_categories`、`update_paper`、`delete_papers`、`attach_translated_pdf`、`remove_translated_pdf`
- **笔记维护**：`create_note`、`update_note`、`delete_note`、`create_note_folder`、`rename_note_folder`、`delete_note_folder`

桌面应用运行时，写工具默认拒绝写入。需要并行写入时传 `allowWhileAppRunning: true`，并携带读取到的版本；版本冲突会返回 `PAPER_CONFLICT`、`CATEGORY_CONFLICT` 或 `NOTE_CONFLICT`。

`PAPERQUAY_MCP_WRITE=off` 可全局只读，`PAPERQUAY_MCP_EMBEDDING=off` 可禁用向量检索的网络请求。

**接入方式**：安装包已内置 35 工具 MCP 服务，无需单独安装。安装版打开“设置 → MCP 服务”，复制 Proma、Claude 或 Codex 配置；它使用 `PaperQuay.exe` 和 `ELECTRON_RUN_AS_NODE=1` 启动 `resources/paperquay-mcp/server.cjs`，无需另装 Node.js。源码用户使用 `node bin/paperquay-mcp.cjs`。

**源码运行 MCP**（Node.js ≥ 22.13）：克隆仓库后，把下面的片段放进 Agent 配置，`--data-dir` 指向本机 PaperQuay 数据目录（未指定时服务会自动探测）：

```json
{"servers":{"paperquay":{"type":"stdio","command":"node","args":["<仓库>/bin/paperquay-mcp.cjs","--data-dir","<数据目录>"],"enabled":true}}}
```

仓库 [`skills/`](./skills) 提供五个配套 Skill，是唯一事实源：

- `paperquay-knowledge-search`：证据检索。
- `paperquay-notes`：笔记维护。
- `paperquay-zotero-sync`：预检后同步。
- `paperquay-library-manage`：文库写入。
- `paperquay-research-workflow`：任务级科研流程。

### 从 GitHub 安装 Skills

Skills 不随 MCP 自动安装，需要复制到所用 Agent 的 skills 目录。仓库是唯一事实源：

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<Agent skills 目录>"
node PaperQuay/scripts/sync-skills.cjs --check --target "<Agent skills 目录>"
```

常见目录：Proma 为工作区的 `skills/`；Claude Code 为 `~/.claude/skills`；Codex 为 `~/.codex/skills`；统一规范目录为 `~/.agent-skills-canonical`；其他 Agent 以其文档为准。安装器只复制 `paperquay-*` 目录并写入 `paperquay-skill.json` 版本元数据（遇到软链自动写入真实目标），不会改动目标里的其他 Skill。

维护仓库内的 Skill 时运行 `npm run skills:sync`（自动同步已探测到的本机目标目录，也可用 `--target` 指定）；`npm run mcp:doctor` 检查版本、工具数、文档计数、数据目录、Skills 同步状态以及 Antigravity / Claude Code / Codex / Cursor / Proma 客户端配置。

参数、客户端配置和检索模式见 [MCP 接入指南](./docs/MCP_AGENT_INTEGRATION.md)。

---

## 技术架构

Electron 主进程负责文件系统、IPC、SQLite 持久化、Zotero 导入、更新和打包；React 渲染进程负责界面。PDF 使用 PDF.js，笔记使用 Tiptap / ProseMirror，数据存于 SQLite（sql.js）和 sqlite-vec。

| 路径 | 职责 |
| --- | --- |
| `src/features/literature/` | 文献库、导入、分类树、文献详情 |
| `src/features/reader/` | 阅读器、联动阅读、概览与阅读问答 |
| `src/features/pdf/` | PDF 渲染、覆盖层与批注 |
| `src/features/blocks/` | MinerU 结构块渲染 |
| `src/features/notes/` | Tiptap 笔记工作区与扩展 |
| `src/services/`、`src/platform/electron/` | 渲染进程的 IPC 封装 |
| `electron/` | 主进程、preload 与后端命令 |
| `bin/paperquay-mcp.cjs`、`electron/mcp/` | MCP 服务 |
| `skills/` | 配套 Agent Skills |
| `tests/` | 自动化测试 |

---

## 本地开发

环境：Node.js 22.18 或更高（CI 使用 Node.js 24）。

```bash
npm ci                   # 安装依赖
npm run dev              # 启动桌面开发模式
npm run build            # 类型检查并构建前端
npm test                 # 运行测试
npm run electron:build   # 构建桌面安装包
```

上游同步、发布和文档约定见[开发手册](./docs/DEVELOPMENT.zh-CN.md)、[UPSTREAM.md](./docs/UPSTREAM.md) 和 [RELEASE.md](./docs/RELEASE.md)。贡献方式见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 数据与隐私

PaperQuay 本地优先。文献库、笔记和 RAG 索引存于本地 SQLite，PDF 存于指定目录。AI 与 Embedding 请求只发往你配置的接口。

完整迁移包包含配置与 API Key、三个数据库和文献库引用的 PDF。完整迁移包还包含知识图谱关系、阅读状态、批注、笔记 vault，以及 MinerU / 翻译 / 摘要缓存。日常备份不含 RAG 数据库和 MinerU 缓存。密码无法找回。

新版不读取旧 WebDAV 备份。需要旧数据时，先用 0.4.18 或更早版本恢复到本机，再升级并导出 `.pqbackup`。

不要提交本地数据、API Key、PDF、解析结果、数据库或备份包。安全问题按 [SECURITY.md](./SECURITY.md) 报告。

---

## 待做计划

- **元数据补全**：接入 arXiv 与 Semantic Scholar，支持 arXiv ID 查询和预印本合并提示。
- **无文字层封面识别**：为扫描封面增加 OCR，并在候选冲突时显示依据。
- **批注与笔记双向定位**：让 PDF 批注列出引用该批注的笔记，也让摘录卡定位到具体批注。
- **导入自动化**：监听文件夹，新 PDF 自动入库；失败项进入可重试队列。
- **写作衔接**：导出 Markdown / LaTeX 草稿、引用键和 BibTeX，成稿交给外部 Agent 或本地 LaTeX 流程。
- **可选云同步**：本地优先模型稳定后，再评估端到端加密同步。

---

## 致谢

- 上游项目：[WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay)。
- 社区：[LinuxDo](https://linux.do/) 的讨论和反馈。
- 编辑器：[Tiptap](https://github.com/ueberdosis/tiptap)。

## 许可证

PaperQuay Community Edition 使用 `AGPL-3.0-only`。分发修改版或通过网络提供服务时，请保留许可证和版权声明、说明修改内容，并提供对应源代码。闭源商业授权、商业支持或品牌许可需与维护者另行协商。品牌说明见 [TRADEMARKS.md](./TRADEMARKS.md)。
