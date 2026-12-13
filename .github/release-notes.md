# PaperQuay v{{VERSION}}

本版本聚焦修复 **MCP `update_paper` 成员开关缺失、笔记摘录块标签污染与块头选区边界、知识图谱切换主题社区退化为 45° 斜线，以及 v0.6.4 笔记 Vault 同步授权死锁**（完整根因与方案见 `docs/plans/2026-12-13-mcp-rag-enabled-note-tag-block-header-and-graph-layout-plan.md`）。

## 核心更新

- **MCP `update_paper` 支持 `ragEnabled`（Batch 1）**：
  - Schema 与白名单开放布尔字段 `ragEnabled`，在 SQLite 事务内显式持久化 `papers.rag_enabled`，保持 `savePaper`/`store.save` 防覆盖不变式与 `expectedUpdatedAt` 乐观并发校验。
  - 置 `ragEnabled: false` 时同步清理该文献的 RAG 分块与索引（保留 PDF、MinerU 缓存与笔记索引）；置 `true` 仅重新启用成员资格而不自动向量化；返回摘要补齐 `ragEnabled` 并重建 `packaging/mcp/`。
- **笔记标签提取跳过 `noteAnchorBlock` 与代码节点（Batch 2）**：
  - `noteStore.cjs` 改为基于 Tiptap `contentJson` 的结构化标签提取，整块跳过 `noteAnchorBlock`（含 `attrs` 与嵌套子节点）、`noteAnchorLink`、`paperReference`、`codeBlock` 与行内 `code` mark；解除旧快照污染标签（如 `#4`）删后复活锁死，同时保留 `contentText` 供全文检索与摘要。
- **块头工具栏选区加固（Batch 3）**：
  - CSS 显式覆盖 `[data-pq-selection-ignore="true"] *` 的 `user-select: none`；修复跨块拖选端点擦碰相邻块浮动块头误计 `blockId` 的边界问题；统一指针忽略选择器并为 `NoteAnchorBlockView`、`NoteDistillPreviewPanel`、`RagChunkContextPreview` 元信息头补齐 `select-none` 与 `data-pq-selection-ignore="true"`。
- **知识图谱社区切换 45° 斜线修复与缓存自愈（Batch 4）**：
  - 抽出共享无头构建器 `graphLayoutHeadless.ts` 并显式传入 `layout: { name: 'preset' }`，彻底修复无头 `NullLayout` 清零初始坐标导致增量 CoSE 锁死在 `y === x` 斜线的缺陷。
  - 引入 `graphScopeKey` 与布局策略决策器：切换主题社区、分面筛选、视图模式、视角或低重合子图时自动查合法缓存或全量重排并 `fit` 适配视口；新增 `isDegenerateGraphLayout` 拒绝写入退化缓存、自动清除本机既有投毒斜线缓存并在增量结果异常时兜底回退全量布局。
- **笔记 Vault 升级授权死锁修复（Batch 5）**：
  - 后端统一透传 `NOTE_VAULT_UNAUTHORIZED` / `NOTE_VAULT_DIR_UNSAFE` / `NOTE_VAULT_DIR_NOT_CONFIGURED` 稳定错误码及双语文案；`path_authorization_status` 按 `.paperquay-vault.json` 写权限严格同口径纳入 `notesVaultDir`。
  - 笔记页点击「同步笔记 vault」遇未授权自动弹目录选择框重新授权并续跑同步（保留删除熔断确认），后台定时同步遇未授权暂停同版本无效重试；设置页「通用 → 笔记与 Vault」新增当前路径展示、选择/更换目录、解绑目录及未授权告警条。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证与待完成桌面验收项

- **已完成自动化验证**：
  - `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
  - `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
  - `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；39 工具与版本一致）、本机 `npm run mcp:doctor` 与 `npm run skills:check`：通过。
  - `npm test`：2,287 项回归（2,275 通过、0 失败、12 项 opt-in 跳过）。
  - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` 与 `uiContrast` / `uiDesignTokens` / `windowMinWidth` / `skillsContract`：通过。
- **待安装新版后人工复核的桌面端交互项**（使用隔离 `--user-data-dir` 或升级覆盖安装后验收）：
  - MCP `update_paper({ paperId, ragEnabled: false/true })` 联动桌面文献库角标与知识库检索。
  - 阅读器跨块拖选经过激活块头复制/加入笔记无块头残留，且含 `#4` 摘录不污染标签栏。
  - 知识图谱「主题群落」点击多个主题社区与分面筛选后直接二维展开并居中适配（无需点击「重新布局」）。
  - 升级场景下打开「设置 → 通用 → 笔记与 Vault」查看未授权提示，并在「笔记」页点击「同步笔记 vault」验证自动弹框重新授权并续跑同步。
