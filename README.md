<h1 align="center">PaperQuay</h1>

<p align="center">
  中文 | <a href="./README_EN.md">English</a>
</p>

<p align="center">
  <strong>本地优先的开源 AI 论文工作台。</strong><br>
  PDF 阅读、全文与表格翻译、结构化概览、笔记、知识图谱、本地 RAG 与外部 Agent 接入，集中在一个桌面应用里。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.18.3-2563eb?style=flat-square" alt="Version v0.18.3">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-4b5563?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/built%20with-Electron-47848f?style=flat-square" alt="Electron">
  <img src="https://img.shields.io/badge/frontend-React%20%2B%20TypeScript-0f766e?style=flat-square" alt="React TypeScript">
  <img src="https://img.shields.io/badge/storage-local%20SQLite-111827?style=flat-square" alt="本地 SQLite 存储">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--only-b91c1c?style=flat-square" alt="AGPL-3.0-only">
</p>

<p align="center">
  <a href="./docs/USER_MANUAL.zh-CN.md">用户手册</a> |
  <a href="#功能概览">功能概览</a> |
  <a href="#近期更新">近期更新</a> |
  <a href="#下载与安装">下载与安装</a> |
  <a href="#mcp-与外部-agent">MCP 与 CLI</a> |
  <a href="#本地开发">本地开发</a> |
  <a href="./CHANGELOG.md">更新日志</a>
</p>

> **仓库说明**：本项目由 [@Dongyurocket](https://github.com/Dongyurocket) 独立维护，许可证为 `AGPL-3.0-only`。核心能力覆盖文档解析与排版清洗、全文/表格翻译与 RetainPDF 集成、自适应多轮问答与科研模式、本地 RAG、知识图谱、PDF 文件名规范化、单核心 MCP 服务与 Agent-Native `pq` CLI（105 项操作 + 6 套配套 Skills），以及 Zotero 选择性同步。

<p align="center">
  <img src="./docs/assets/readme-hero.svg" alt="PaperQuay 中英双语功能概览 / Bilingual Feature Overview" width="980">
</p>

---

## 这是什么

PaperQuay 面向研究生、科研人员和需要持续阅读论文的用户。文献导入、阅读、翻译、概览、批注、笔记、整理和知识库检索均在本地完成；Zotero 可作为导入来源，但不是必需依赖。

| 常见问题 | PaperQuay 的做法 |
| --- | --- |
| 翻译打断阅读 | 全文与表格翻译按结构块缓存，点击原文即可查看对应译文 |
| 中英文对照分散注意力 | 保留原始 PDF，需要时再联动结构块或切换对照译版 |
| 笔记脱离原文 | 笔记、标签、双链和摘录锚点保存在本地，可一键跳回 PDF 位置 |
| 逐篇速读耗时 | 在文献库中生成并缓存结构化概览，支持跨文献问答与科研模式 |
| 模型选择受限 | 支持任意 OpenAI 兼容接口、模型与参数 |
| 文献整理繁琐 | 外部 Agent 可经 `pq` CLI 或 MCP 批量建索引、解析、补全元数据、打标签、分类与规范文件名，写入可预览、可回读 |

<p align="center">
  <img src="./docs/assets/main.png" alt="PaperQuay 文献库与详情面板" width="1200">
</p>

---

## 功能概览

| 模块 | 核心能力 |
| --- | --- |
| 文献库与资产治理 | 本地 SQLite 存储；拖拽导入（复制 / 移动 / 外链 `keep`）、多级分类与标签、质量分档（`T1`/`T2`/`T3`/`ref`/`archive`）与智能视图；3-worker 可断点续传（>500 篇）本地 PDF 身份体检、受管 PDF（含译版）文件名规范化与一键撤销 |
| 元数据与引用 | 按 DOI、arXiv ID 或标题查询 OpenAlex / arXiv（Crossref 兜底），中文文献支持 AI 首页提取；维护作者单位、ORCID、引用键，支持 BibTeX / RIS / CSL-JSON 导出 |
| 文档解析与修复 | 支持 MinerU API v4（云端 200 页 / 200 MB 自动分卷与自建端点）；解析前自动探查扫描件与坏编码，内置本地乱码修复及单块 / 批量并发（`1–16` 并发、24 MiB 页裁剪预算、429 AIMD 退避）AI 视觉重析 |
| 沉浸阅读与翻译 | 原版 PDF、结构块与对照译版联动；支持批注、阅读热力、跨块高保真公式/表格复制与多块选区；块级缓存全文翻译、HTML 表格保排版翻译、划词翻译及 Windows RetainPDF 集成 |
| 概览与侧栏问答 | 按背景、方法、实验与局限生成可缓存概览（批量并发最高 6）；SQLite 持久化跨文献会话，支持单轮 RAG 与自适应多轮检索，内置 6 个侧栏科研模式（`/xray` `/card` `/audit` `/synthesize` `/idea` `/polish`）及自定义技能 |
| 笔记与知识图谱 | Tiptap 富文本编辑器（8 种页面类型、11 个模板、双链、摘录卡、图表拖入、Obsidian 兼容防冲突 Vault）；知识图谱涵盖文献、笔记、标签、分类、机构与引文，支持语义边与社区发现 |
| 本地 RAG 与 Zotero | 向量 KNN + FTS5 + 精确兜底 RRF 混合检索（嵌入并发可配），支持按文献/分类无损暂停或恢复知识库索引；以只读副本从 Zotero 全量导入或筛选同步，不改动原库 |
| 备份与体验 | 密码保护的 `.pqbackup` 单文件完整迁移与日常备份（跨机路径自动重映射、fail-closed 恢复校验与回滚）；**牛津典藏蓝（Oxford Archival Navy）**浅/深学术双主题（WCAG AA/AAA 对比度）、单设置窗口、命令面板（`Ctrl+K`）与应用内更新 |

详细操作步骤见[用户手册](./docs/USER_MANUAL.zh-CN.md)。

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
    <td align="center"><sub>富文本笔记、摘录锚点、大纲与反向链接</sub></td>
    <td align="center"><sub>混合知识图谱（文献、笔记、标签与分类联动）</sub></td>
  </tr>
</table>

---

## 近期更新

- **v0.17.0**：全面升级**长文档导览与章节卡片引擎**——新增共享三级物理来源防遮蔽解析、历史旧索引纯只读内存估算与 `barrier.writeDerived` + 事务 CAS 按需物化/后台游标回填，彻底消除旧索引无大纲报错与前置脏写入；将长文档导览并发放开至 **1–32**（慢启动 + 429/503 AIMD 共享冷却 + 提交解锁五态 DAG + 同事务批量摘要落盘 + 低推理强度开关 + 修复 64 分块截断）；上线 `overviewPlanner` 三档粒度（精简/标准/详尽）卡片规划器、IEEE/中文大纲编号语法修复、多层分组归并断点检查点、生成前章节清单预览与零 Embedding 一键刷新章节结构（`rag_refresh_document_structure`），桌面端、MCP 与笔记导出全端读一致。
- **v0.16.0–v0.16.1**：全面上线**牛津典藏蓝（Oxford Archival Navy）学术双主题**与全新「典藏泊岸」矢量品牌图标；设置中心重构为**「Agent 集成」**（新增分层实时自检、配置 diff 预览与指纹代次锁、自定义 Skills 目录与 Codex TOML / `env-free` 策略保护）；逐块 AI 视觉重析升级为 `1–16` 并发、24 MiB 严格页裁剪预算与 429 AIMD 共享冷却；加固 `.pqbackup` 恢复状态机、SQLite 快照替换、Obsidian Vault Stage 2/3 与引用来源闭环；完成 Phase 5 架构去债（4 个超大前端文件零破坏拆解、105 工具 `electron/core/operations/*` 单一事实源、Bundle 死链切断与按 domain 懒加载），并修复 RetainPDF 取消竞态与 Windows 附件探测超时。
- **v0.15.1**：千页长文档（~20,000 结构块）性能与内存三阶段治理——Fenwick Tree `O(log N)` 虚拟滚动、KaTeX/Markdown/表格与图片 Blob URL 有界 LRU、Worker 首段流式出屏、翻译增量落盘与 RAG 分批事务提交。
- **v0.15.0**：将 `pq` CLI 全面升级为 **Agent-Native CLI v2**——补齐冷启动懒加载、12/12 真流式 `--jsonl`、跨进程 `--async` 后台作业（`pq job status/logs/cancel`）、100% 静态 `pq describe --json`、输出字段/管道控制（`--format`/`--fields`/`--ids-only`/`--input-json -`/`--stdin-ids`）、有状态 `pq session` 与热进程 `pq repl`、`--from-preview last`、Windows PATH 遮蔽诊断与双垫片一键修复（`pq doctor env` / `pq setup shim --fix` 及设置页按钮），并上线总控 `paperquay-cli` 等 6 套 CLI-First Skills 与 4 层真后端测试门禁。
- **v0.14.3**：新增 `RetainPDF Lite` 自动发现与拉起，并修复重译冲突、响应体超时、原子下载校验、取消守卫与阶段动作绑定等 5 项集成可靠性问题。
- **v0.14.0–v0.14.2**：将外部 Agent 升级为**单核心、双全量入口（105 项 MCP 工具 + `pq` CLI）**，抽离共享纯 Node 双阶段全文索引引擎（含 `lexical-only` 与跨进程租约），修复全库自动/批量 MinerU 解析与 25 项全栈状态同步一致性问题。

完整版本记录见 [CHANGELOG.md](./CHANGELOG.md)，安装包见 [Releases](https://github.com/Dongyurocket/PaperQuay/releases)。

---

## 下载与安装

从 [GitHub Releases](https://github.com/Dongyurocket/PaperQuay/releases) 下载 Windows x64 `.exe`。

自 0.4.24 起只发布、维护和测试 Windows x64。macOS 和 Linux 可从源码自行打包；历史平台安装包仍保留在 Releases 中。

### 快速开始

1. 打开「设置 → AI 模型」，填写 OpenAI 兼容接口的 Base URL、API Key 和模型。
2. 在「文库与 Zotero」设置文献存储目录和导入模式。
3. 在「文档解析」填写 MinerU API Token；需要本地 RAG 时，再配置 Embedding。
4. 拖入 PDF，确认元数据后入库。
5. 建立分类、添加标签，打开论文开始阅读。

可选外部服务：OpenAI 兼容 API（翻译 / 概览 / 问答 / 视觉重析）、MinerU（结构化解析）、Embedding API（本地 RAG 与笔记语义检索）、OpenAlex / Crossref（联网元数据查询）。

---

## MCP 与外部 Agent

PaperQuay 基于**单核心 Operation Catalog** 同时提供两套全量外部接口：**Agent-Native `pq` CLI v2** 与 **MCP stdio 服务**（兼容 `2025-06-18` / `2025-03-26` / `2024-11-05` 协议协商、`structuredContent` 与标准工具 `annotations`），外部 Agent 可直连本地 SQLite。当前统一覆盖 **105 项操作（52 只读 / 53 写入）**、**5 个 MCP Resources** 与 **7 个 MCP Prompts**，MCP 支持 `PAPERQUAY_MCP_PROFILE=full|core` 档位切换（`core` 精简为 21 个高频工具）。

| 类别 | 规模 | 主要能力 |
| --- | --- | --- |
| 只读检索、图表与诊断 | 52 只读操作 | 文库概览、文献/笔记/批注/书签/QA 检索、混合检索（可选 `rerank`）、正文与图表读取、长文档导览与预估、对比矩阵、图谱分析、Zotero 浏览预检、存储/重复/运行诊断，以及删文/附件/改名/建索引预览 |
| 索引、解析与资产治理写入 | 38 写入操作 | 批量导入 PDF、全库两阶段 RAG 建索引/清索引、MinerU 解析与状态校准、异步作业取消、长文档导览生成/导出、附件全生命周期（原版/译版/版本/补充件）、PDF 文件名规范化、存储回收、查重合并、参考文献提取、非密钥公开设置与无密钥加密备份 |
| 笔记、图谱、批注与 Zotero 写入 | 15 写入操作 | 笔记与文件夹增删改/回收站恢复/索引重建、经 `noteStore` 保真锚点的批注与书签、QA 会话维护、对比矩阵、自定义图谱边与作者别名、Zotero 选择性同步 |
| Resources / Prompts | 5 资源 + 7 提示词 | 文库概览、离线打包笔记宪章、`server/capabilities` 能力快照、单篇上下文与大纲资源；单篇精读、论文卡、多篇综合、审计、压测、Evidence Packet 与谱系图谱提示词 |

### Agent-Native `pq` CLI v2（有终端环境优先）

有终端权限的 Agent（Claude Code、Codex、Antigravity 等）推荐优先调用 `pq` CLI：零 MCP Schema 上下文开销、无单次调用超时限制，并原生支持静态自描述、管道批处理、有状态会话、热进程 REPL 与跨进程后台作业。无终端或需回传图片块 / 使用 MCP Resources 与 Prompts 时使用 MCP。

```bash
pq doctor env --json                                 # 诊断运行时与 Windows PATH / 垫片遮蔽
pq describe paper search --json                      # 100% 静态命令自描述（零 SQLite/网络开销）
pq paper search --query "attention" --ids-only       # 紧凑/仅 ID 输出，直接接管道
pq session use --paper <paperId>                     # 持久化会话上下文，后续可用 @paper / @note / @cat
pq mineru figure @paper --out ./fig1.png             # 导出图片文件，默认剥离巨型 Base64
pq index run --all --async --json                    # 启动跨进程 detached 后台作业，配 pq job status/logs/cancel
pq repl --json                                       # 常驻热进程 REPL（支持 TTY 交互与 NDJSON 管道批处理）
pq setup shim --fix                                  # 修复前置 ~/.local/bin/pq POSIX 垫片遮蔽 pq.cmd 的问题
```

**写入护栏与两大底线**：

- 默认严格档在桌面应用运行时拒绝写入；传 `allowWhileAppRunning: true` 并附带读取到的版本号可受检并行写入（冲突返回 `*_CONFLICT`）。也可在「设置 → Agent 集成」显式开启自主并行写模式（`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / CLI `--allow-parallel`）按 Class A/B/C 协调。
- 设置 `PAPERQUAY_MCP_WRITE=off` 强制全局只读，`PAPERQUAY_MCP_EMBEDDING=off` 禁用向量检索网络请求；`env-free` 模式仅改写托管键（`ELECTRON_RUN_AS_NODE` / `PAPERQUAY_MCP_ALLOW_PARALLEL`），完整保留用户自定义的 `PAPERQUAY_MCP_WRITE=off`、Codex TOML `enabled` 等策略字段。
- 无论何种模式，外部 Agent 永远无法读取/写入明文密钥或带凭证端点，导出备份强制零密钥加密 `.pqbackup`，写入严格遵循 `UPSERT` 与笔记摘录锚点保真。

**接入方式**：

- **安装版（推荐）**：内置完整 `server.cjs`、`cli.cjs`（`pq` CLI）、`ragWorker.cjs`、免 `env` 启动器与 6 套 Skills，无需单独装 Node.js。打开「设置 → Agent 集成」，可执行分层实时健康自检（Node / MCP 握手 / SQLite 可达性），切换标准/免环境变量模式，一键加入/移出 `pq` 到当前用户 PATH 或修复 PATH 遮蔽双垫片，并经差异预览与内容指纹校验一键同步 Antigravity / Claude Code / Claude Desktop / Codex / Cursor / Proma 配置、内置 Skills 及自定义 Skills 目录（写前自动留 `.bak` 备份）。
- **源码运行**（Node.js ≥ 22.13）：克隆仓库后可通过 `npm run pq -- <group> <action>` 运行 CLI，或在客户端加入以下 MCP 配置（省略 `--data-dir` 时自动探测本机数据目录）：

```json
{"servers":{"paperquay":{"type":"stdio","command":"node","args":["<仓库>/bin/paperquay-mcp.cjs","--data-dir","<数据目录>"],"enabled":true}}}
```

<p align="center">
  <img src="./docs/assets/agent-settings.png" alt="PaperQuay 设置中心：Agent 集成页" width="1100"><br>
  <sub>「设置 → Agent 集成」集中管理健康自检、外部 MCP 客户端同步、pq CLI 与 Skills 目录。</sub>
</p>

### 配套 Agent Skills

仓库 [`skills/`](./skills)（并随安装包分发至 `resources/paperquay-skills/`）提供 **6 个自包含配套 Skill**，为唯一事实源：

- `paperquay-cli`：CLI-First 总入口与环境自愈（`pq describe`、`pq session`/`pq repl`、`--async`、`pq doctor env` / `pq setup shim` 及 CLI/MCP 路由）
- `paperquay-knowledge-search`：只读证据、大纲、图表、对比矩阵、书签、诊断与图谱邻域检索
- `paperquay-notes`：笔记/文件夹/回收站/修订/反链维护、`noteStore` 批注与书签、侧栏 QA 蒸馏
- `paperquay-zotero-sync`：Zotero 分类、条目与关联笔记预检及选择性同步
- `paperquay-library-manage`：批量建索引、MinerU 解析、存储回收、查重合并、附件全生命周期、非密钥设置、无密钥备份与文件名规范化
- `paperquay-research-workflow`：单篇精读、论文卡、长文档导览生成/导出、对比矩阵、多篇综合、批判审计与学术谱系建图等流程路由

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --init --target "<Agent skills 目录>"
node PaperQuay/scripts/sync-skills.cjs --check --target "<Agent skills 目录>"
```

维护仓库时可用 `npm run skills:sync` 同步本机技能目录，用 `npm run mcp:doctor` 校验工具计数、bundle 完整性、PATH 遮蔽状态、Skills 同步与客户端配置。完整工具参数、`pq` CLI 用法、Resources/Prompts 与各客户端接入细节见 [MCP 接入指南](./docs/MCP_AGENT_INTEGRATION.md)。

---

## 技术架构与本地开发

Electron 主进程负责文件系统、IPC、SQLite（`node:sqlite` + `sqlite-vec`）、Zotero 导入与打包；React + TypeScript 渲染进程负责界面，PDF 渲染采用 PDF.js，笔记编辑器采用 Tiptap。

| 路径 | 职责 |
| --- | --- |
| `src/features/` | 文献库（`literature`）、阅读器与问答（`reader`）、PDF 渲染与批注（`pdf`）、结构块（`blocks`）、笔记（`notes`） |
| `src/shared/` | 主进程与渲染进程共享模块（排版清洗、PDF.js 修复核心、科研技能与提示词注册） |
| `electron/` | 主进程、preload 与后端命令 |
| `electron/core/` | 传输无关的单核心 Operation Catalog（`operations/*` 105 项纯静态单一事实源、`schemaValidator.cjs`）与共享错误提示引擎 |
| `bin/paperquay-cli.cjs`、`electron/cli/` | Agent-Native `pq` CLI v2（自描述、格式化器、有状态会话、热进程 REPL、detached 异步作业、PATH/垫片修复） |
| `bin/paperquay-mcp.cjs`、`electron/mcp/` | MCP 服务（模块化领域服务、105 工具、5 Resources 与 7 Prompts） |
| `skills/`、`tests/` | 6 套配套 Agent Skills 与自动化测试 |

### 本地开发

环境要求：Node.js 22.18 或更高（CI 使用 Node.js 24）。

```bash
npm ci                   # 安装依赖
npm run dev              # 启动桌面开发模式
npm run pq -- --help     # 从源码运行 pq CLI
npm run mcp:bundle       # 打包 MCP / CLI / ragWorker 与启动器到 packaging/mcp/
npm run mcp:doctor       # 自检工具数、bundle、PATH 遮蔽与 Skills 同步
npm run icons:build      # 从 public/icon.svg 生成 PNG 与多尺寸 ICO 图标
npm run lint             # ESLint 检查（零警告）
npm run build            # preload 打包、类型检查并构建前端
npm test                 # 运行自动化测试
npm run electron:build   # 构建 Windows 安装包
```

### 文档导航

- **使用与集成**：[用户手册](./docs/USER_MANUAL.zh-CN.md) · [MCP 与 CLI 接入指南](./docs/MCP_AGENT_INTEGRATION.md) · [笔记宪章](./docs/notes-charter.md)
- **架构与设计**：[架构流程图](./docs/architecture/README.md) · [UI 设计系统](./docs/ui-design-system.md) · [领域词汇表](./GLOSSARY.md) · [架构决策记录（ADR）](./docs/adr/)
- **开发与维护**：[开发手册](./docs/DEVELOPMENT.zh-CN.md) · [CLI 测试矩阵](./docs/verification/cli-test-matrix.md) · [发布指南](./docs/RELEASE.md) · [贡献指南](./CONTRIBUTING.md)

---

## 数据与隐私

- **本地优先**：文献库、笔记与 RAG 索引存于本地 SQLite，PDF 存于指定目录；AI 与 Embedding 请求仅发往你配置的接口。
- **加密备份**：`.pqbackup` 支持「完整迁移」（含配置与密钥、数据库、PDF、图谱、笔记 Vault 与解析/翻译/摘要缓存）与「日常备份」（不含 RAG 库与 MinerU 缓存），密码无法找回。
- **仓库安全**：切勿提交本地数据、API Key、PDF、数据库或备份包；安全问题请按 [SECURITY.md](./SECURITY.md) 报告。

---

## 待做计划

- **多源元数据补全与预印本升级**：在现有 OpenAlex / Crossref / arXiv ID 查询基础上，接入 Semantic Scholar 与 CNKI 等扩展来源，并在 arXiv 预印本正式发表后提供合并与期刊版本升级提示。
- **无文字层扫描封面识别**：为纯图片扫描 PDF 增加封面 OCR / 视觉题录提取，在多候选元数据冲突时展示逐字段证据。
- **PDF 批注反向引用视图**：在现有笔记双链与摘录卡回跳原文基础上，支持在 PDF 批注气泡中直接反查列出引用该批注的全部笔记。
- **目录监听自动导入**：实现本地文件夹监听，新放入的 PDF 自动入库；解析、查重或权限失败项进入可重试导入队列。
- **论文写作交付衔接**：在现有 BibTeX / RIS / CSL-JSON 导出与 Obsidian Vault 基础上，支持按笔记大纲一键导出带已解析引文与图件包的 LaTeX / Word 手稿草稿。
- **可选增量云同步**：在单文件加密 `.pqbackup` 与 fail-closed 恢复机制稳定后，评估按需开启的端到端加密增量同步（如 WebDAV / S3）。
- **跨平台社区构建模板**：维持 Windows x64 作为主维护测试目标，补充 macOS / Linux 从源码构建的打包文档与自检脚本。

---

## 致谢与许可证

- **致谢**：感谢原始开源项目 [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay)、[LinuxDo](https://linux.do/) 社区反馈，以及 [Tiptap](https://github.com/ueberdosis/tiptap)。
- **许可证**：PaperQuay Community Edition 采用 `AGPL-3.0-only`。分发修改版或通过网络提供服务时，请保留许可证和版权声明、说明修改内容，并提供对应源代码。闭源商业授权、商业支持或品牌许可需与维护者另行协商，品牌说明见 [TRADEMARKS.md](./TRADEMARKS.md)。
