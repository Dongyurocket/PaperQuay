<h1 align="center">PaperQuay</h1>

<p align="center">
  中文 | <a href="./README_EN.md">English</a>
</p>

<p align="center">
  <strong>本地优先的开源 AI 论文工作台。</strong><br>
  PDF 阅读、全文与表格翻译、结构化概览、笔记、知识图谱、本地 RAG 与外部 Agent 接入，集中在一个桌面应用里。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.13.7-2563eb?style=flat-square" alt="Version v0.13.7">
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
  <a href="#mcp-与外部-agent">MCP</a> |
  <a href="#本地开发">本地开发</a> |
  <a href="./CHANGELOG.md">更新日志</a>
</p>

> **仓库说明**：本项目基于 [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay)，由 [@Dongyurocket](https://github.com/Dongyurocket) 维护，许可证为 `AGPL-3.0-only`。Fork 版持续增强了文档解析与排版清洗、全文/表格翻译与 RetainPDF 集成、自适应多轮问答与科研模式、本地 RAG、知识图谱、PDF 文件名规范化、MCP 服务与配套 Skills，以及 Zotero 选择性同步。

<p align="center">
  <img src="./docs/assets/readme-hero.svg" alt="PaperQuay 功能概览" width="920">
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
| 文献整理繁琐 | 外部 Agent 可经 MCP 批量补全元数据、打标签、分类和规范文件名，写入可预览、可回读 |

<p align="center">
  <img src="./docs/assets/main.png" alt="PaperQuay 文献库与详情面板" width="1200">
</p>

---

## 功能概览

| 模块 | 核心能力 |
| --- | --- |
| 文献库与资产治理 | 本地 SQLite 存储；拖拽导入（复制 / 移动 / 外链 `keep`）、多级分类与标签、质量分档（`T1`/`T2`/`T3`/`ref`/`archive`）与智能视图；受管 PDF（含译版）文件名规范化、正则清洗与一键撤销 |
| 元数据与引用 | 按 DOI 或标题查询 OpenAlex（Crossref 兜底），中文文献支持 AI 首页提取；维护作者单位、ORCID、引用键，支持 BibTeX / RIS / CSL-JSON 导出 |
| 文档解析与修复 | 支持 MinerU API v4（云端 200 页 / 200 MB 自动分卷与自建端点）；解析前自动探查扫描件与坏编码，内置本地乱码修复及单块 / 批量并发 AI 视觉重析 |
| 沉浸阅读与翻译 | 原版 PDF、结构块与对照译版联动；支持批注、阅读热力、跨块高保真公式/表格复制与多块选区；块级缓存全文翻译、HTML 表格保排版翻译、划词翻译及 Windows RetainPDF 集成 |
| 概览与侧栏问答 | 按背景、方法、实验与局限生成可缓存概览；SQLite 持久化跨文献会话，支持单轮 RAG 与自适应多轮检索，内置 6 个侧栏科研模式（`/xray` `/card` `/audit` `/synthesize` `/idea` `/polish`）及自定义技能 |
| 笔记与知识图谱 | Tiptap 富文本编辑器（8 种页面类型、11 个模板、双链、摘录卡、图表拖入、Obsidian 兼容 Vault）；知识图谱涵盖文献、笔记、标签、分类、机构与引文，支持语义边与社区发现 |
| 本地 RAG 与 Zotero | 向量 KNN + FTS5 + 精确兜底 RRF 混合检索，支持按文献/分类无损暂停或恢复知识库索引；以只读副本从 Zotero 全量导入或筛选同步，不改动原库 |
| 备份与体验 | 密码保护的 `.pqbackup` 单文件完整迁移与日常备份（跨机路径自动重映射、导入可回滚）；浅色 / 深色主题（WCAG AA 对比度）、单设置窗口、命令面板（`Ctrl+K`）与应用内更新 |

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
    <td align="center"><sub>富文本笔记、模板与大纲</sub></td>
    <td align="center"><sub>双链与文献关系图</sub></td>
  </tr>
</table>

---

## 近期更新

- **v0.13.4** 修复译版 PDF 改语言后仍显示“语言待确认”的问题。已打开的阅读器和对照栏会更新所选附件的标签，并保留未保存的表单输入。

- **v0.13.3** 修复 Windows 自动更新器的 `semver` 依赖安全告警。

- **v0.13.2** 重排文献详情，统一 PDF 划词操作，并为科研模式标明素材与范围要求。删除记录默认保留文件，题录与分类一并保存。

- **v0.6.22**：阅读器三栏、文库栏宽和浮动问答拖动改为按帧合并的裁剪/合成层预览，释放后单次提交；同步优化 PDF/结构块适配、聊天流式与离屏渲染、图谱偏好持久化。
- **v0.6.16**：补齐领域词汇表（`GLOSSARY.md`）与 6 份架构决策记录（ADR），新增版本同步脚本、机械门禁测试、全仓 `checkJs` 100% 覆盖与可复跑桌面实机验收套件。
- **v0.6.15**：优化 5 个配套 Agent Skills 的触发路由与渐进披露参考包，锁定全部 46 个 MCP 工具的契约测试覆盖。
- **v0.6.14**：上线 PDF（含翻译版）文件名规范化与安全正则清洗，支持预览、原子改名、一键撤销、阅读器双栏热同步及配套 MCP 工具。
- **v0.6.11–v0.6.13**：完成 30 项全面审查整改，加固路径/Zotero/备份安全边界与 Electron Fuses，升级核心依赖至生产高危 0 漏洞并修复 CI 与无障碍细节。
- **v0.6.7–v0.6.10**：新增文献质量分档与智能视图、机构视角知识图谱与布局防退化、并发批量 AI 视觉重析、侧栏科研模式零输入引导及嵌套列表公式渲染修复。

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

PaperQuay 内置 MCP stdio 服务（兼容 `2025-06-18` / `2025-03-26` / `2024-11-05` 协议协商与标准工具 `annotations`），外部 Agent 可直连本地 SQLite。当前提供 **46 个工具（28 只读 / 18 写入）**、**4 个 MCP Resources** 与 **7 个 MCP Prompts**。

| 类别 | 规模 | 主要能力 |
| --- | --- | --- |
| 只读检索 | 25 工具 | 文库概览、文献/笔记/批注/问答检索、正文分页与定位读取、图表查看、引文导出、图谱分析、删改与改名预览 |
| Zotero 同步 | 3 读 + 1 写 | 浏览分类与条目、同步预检、选择性导入 |
| 文库与图谱写入 | 11 工具 | 导入 PDF、分类/标签/分档/RAG 开关批量维护、自定义图谱关系、译版绑定、PDF 文件名规范化 |
| 笔记维护 | 6 工具 | 笔记与文件夹增删改、侧栏问答会话直转带锚点笔记 |
| Resources / Prompts | 4 资源 + 7 提示词 | 文库概览、笔记宪章、单篇上下文与大纲资源；单篇精读、论文卡、多篇综合、审计、谱系图谱等提示词 |

**写入护栏**：桌面应用运行时，写工具默认拒绝写入；需并行写入时传 `allowWhileAppRunning: true` 并附带读取到的版本号（版本冲突返回对应 `*_CONFLICT` 错误）。设置 `PAPERQUAY_MCP_WRITE=off` 可强制全局只读，`PAPERQUAY_MCP_EMBEDDING=off` 可禁用向量检索网络请求。

**接入方式**：

- **安装版（推荐）**：已内置完整 MCP 服务与免 `env` 启动器，无需单独装 Node.js。打开「设置 → MCP 服务」，选择标准模式或免环境变量兼容模式，一键复制 Antigravity / Claude Code / Codex / Cursor / Proma 配置。
- **源码运行**（Node.js ≥ 22.13）：克隆仓库后加入以下配置（省略 `--data-dir` 时自动探测本机数据目录）：

```json
{"servers":{"paperquay":{"type":"stdio","command":"node","args":["<仓库>/bin/paperquay-mcp.cjs","--data-dir","<数据目录>"],"enabled":true}}}
```

### 配套 Agent Skills

仓库 [`skills/`](./skills) 提供 5 个自包含配套 Skill，为唯一事实源：

- `paperquay-knowledge-search`：只读证据、大纲、图表、批注与图谱邻域检索
- `paperquay-notes`：笔记/文件夹维护与侧栏 QA 蒸馏
- `paperquay-zotero-sync`：Zotero 预检与选择性同步
- `paperquay-library-manage`：文库写入、质量分档、RAG 治理与文件名规范化
- `paperquay-research-workflow`：单篇精读、论文卡、多篇综合、批判审计与学术谱系建图等流程路由

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<Agent skills 目录>"
node PaperQuay/scripts/sync-skills.cjs --check --target "<Agent skills 目录>"
```

维护仓库时可用 `npm run skills:sync` 同步本机技能目录，用 `npm run mcp:doctor` 校验工具计数、bundle 完整性与客户端配置。完整工具参数、Resources/Prompts 与各客户端接入细节见 [MCP 接入指南](./docs/MCP_AGENT_INTEGRATION.md)。

---

## 技术架构与本地开发

Electron 主进程负责文件系统、IPC、SQLite（`node:sqlite` + `sqlite-vec`）、Zotero 导入与打包；React + TypeScript 渲染进程负责界面，PDF 渲染采用 PDF.js，笔记编辑器采用 Tiptap。

| 路径 | 职责 |
| --- | --- |
| `src/features/` | 文献库（`literature`）、阅读器与问答（`reader`）、PDF 渲染与批注（`pdf`）、结构块（`blocks`）、笔记（`notes`） |
| `src/shared/` | 主进程与渲染进程共享模块（排版清洗、PDF.js 修复核心、科研技能与提示词注册） |
| `electron/` | 主进程、preload 与后端命令 |
| `bin/paperquay-mcp.cjs`、`electron/mcp/` | MCP 服务（模块化领域工具、Resources 与 Prompts） |
| `skills/`、`tests/` | 配套 Agent Skills 与自动化测试 |

### 本地开发

环境要求：Node.js 22.18 或更高（CI 使用 Node.js 24）。

```bash
npm ci                   # 安装依赖
npm run dev              # 启动桌面开发模式
npm run lint             # ESLint 检查（零警告）
npm run build            # preload 打包、类型检查并构建前端
npm test                 # 运行自动化测试
npm run electron:build   # 构建 Windows 安装包
```

### 文档导航

- **使用与集成**：[用户手册](./docs/USER_MANUAL.zh-CN.md) · [MCP 接入指南](./docs/MCP_AGENT_INTEGRATION.md) · [笔记宪章](./docs/notes-charter.md)
- **架构与设计**：[架构流程图](./docs/architecture/README.md) · [领域词汇表](./GLOSSARY.md) · [架构决策记录（ADR）](./docs/adr/)
- **开发与维护**：[开发手册](./docs/DEVELOPMENT.zh-CN.md) · [上游同步](./docs/UPSTREAM.md) · [发布指南](./docs/RELEASE.md) · [贡献指南](./CONTRIBUTING.md)

---

## 数据与隐私

- **本地优先**：文献库、笔记与 RAG 索引存于本地 SQLite，PDF 存于指定目录；AI 与 Embedding 请求仅发往你配置的接口。
- **加密备份**：`.pqbackup` 支持「完整迁移」（含配置与密钥、数据库、PDF、图谱、笔记 Vault 与解析/翻译/摘要缓存）与「日常备份」（不含 RAG 库与 MinerU 缓存），密码无法找回。
- **仓库安全**：切勿提交本地数据、API Key、PDF、数据库或备份包；安全问题请按 [SECURITY.md](./SECURITY.md) 报告。

---

## 待做计划

- **元数据补全**：接入 arXiv 与 Semantic Scholar，支持 arXiv ID 查询和预印本合并提示。
- **无文字层封面识别**：为扫描封面增加 OCR，并在候选冲突时显示依据。
- **批注与笔记双向定位**：让 PDF 批注列出引用该批注的笔记，也让摘录卡定位到具体批注。
- **导入自动化**：监听文件夹，新 PDF 自动入库；失败项进入可重试队列。
- **写作衔接**：导出 Markdown / LaTeX 草稿、引用键和 BibTeX，成稿交给外部 Agent 或本地 LaTeX 流程。
- **可选云同步**：本地优先模型稳定后，再评估端到端加密同步。

---

## 致谢与许可证

- **致谢**：上游项目 [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay)、[LinuxDo](https://linux.do/) 社区反馈，以及 [Tiptap](https://github.com/ueberdosis/tiptap)。
- **许可证**：PaperQuay Community Edition 采用 `AGPL-3.0-only`。分发修改版或通过网络提供服务时，请保留许可证和版权声明、说明修改内容，并提供对应源代码。闭源商业授权、商业支持或品牌许可需与维护者另行协商，品牌说明见 [TRADEMARKS.md](./TRADEMARKS.md)。
