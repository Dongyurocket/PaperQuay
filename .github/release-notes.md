# PaperQuay v{{VERSION}}

本版本完成 **v0.6.10 全面审查 6 批次 / 30 项整改（安全与备份恢复、MCP 与存储并发、笔记与 Obsidian Vault、AI/RAG/KaTeX、前端生命周期与渲染性能、Electron Fuses / 依赖漏洞治理 / CI 发布加固）**。

## 核心更新

- **P0 关键阻断与安全漏洞清零**：
  - **Zotero 与 `pathPolicy` 边界加固**：将 `PaperQuay-secrets.key` 纳入受保护文件，Zotero 仅授予单文件只读 PDF 权限并校验已授权目录、拦截 UNC/ADS 及渲染层可写目录伪造 `zotero.sqlite`；`qaAgenticLoop` 严格隔离 `trustedContext` 防止渲染入参覆盖主进程受信对象。
  - **安装版 MCP 零污染与 `enc:v1:` 兼容**：打包排除 `electron` CLI 包装器并增加 `ELECTRON_RUN_AS_NODE` 守卫，消除读取旧版 `enc:v1:` 密文时的 `stdout` 污染与子进程拉起；`vite.sharedCjs.ts` 升级为 TypeScript AST 转换并 fail-fast，恢复 `npm run dev` / `electron:dev` 正常启动。
  - **笔记草稿恢复与多篇综合问答修复**：拆分 `NoteEditor` 草稿恢复状态机（`draftRestore.ts`）根除恢复后正文与摘录锚点静默丢失；修复 `/synthesize` 多篇 Map-Reduce 引文 ID 归一化（`cite:N` → `SN`）、消除 2× 提示词重复并拦截空证据幻觉。
- **备份恢复、外部服务与 Vault 完整性**：
  - 备份恢复后立即将 API 密钥重加密为 `enc:v2:` 并提供读取侧兜底迁移；重启前等待 `shutdownBackend` 与释放单实例锁，修复跨盘 `EXDEV` 原子替换与 `.paperquay-pre-import.json` 一致性回滚。
  - RetainPDF 加固 `jobId` 校验、哈希文件令牌、唯一 `.part` 与大小上限；MinerU 移除 `169.254.0.0/16` 私网放行并校验上传/下载跳转；删文改为先提交 DB 删除再清理受管文件，密钥文件采用 `wx` 互斥创建且损坏时 fail-closed。
  - Obsidian Vault 缺失 manifest 基线时保护较新 DB 并于 `NOTE_CONFLICT` 生成冲突副本；补齐 GFM 表格序列化、`noteAnchorBlock` 往返还原、Stage 1 / MCP 结构化锚点守卫与 `id:` 立即回写；新增顶层外部笔记同步桥接与正文变更重建链接/内联标签。
- **AI/RAG、并发存储与高频交互性能**：
  - AI 块批量修复解耦 `storageScope` 与按 `parsePath` 串行落盘、支持切文自动取消；SSE 增量/终态去重与思考流仅消费 `.delta`；`katexConfig` 改为 $O(N)$ 括号映射消除 ReDoS；RAG 修复显式空 `documentKeys: []` 泄露并补齐窗关 `destroyed` 中止与移出重建清理。
  - 知识图谱自定义关系迁入 SQLite `graph_custom_relations`（`LIBRARY_SCHEMA_VERSION = 2` + `BEGIN IMMEDIATE` + 乐观锁）；互近邻引入跨连接缓存、上三角有界计算、桥接矩阵复用、`paper_references` SQL 预筛与桌面侧栏 QA Worker 卸载（`N=1000 × D=1536` 由 `2,097 ms` 降至 ~`366 ms`）；Zotero 升级 500 条分批水合与多集合单快照。
  - 返回文献库无概览模型不再误弹设置页；全文翻译提升至模块级管理器，支持在 `TaskCenter` 跨页取消与 `beforeunload` 全部中止；阅读器 QA Bridge Store 解耦、知识图谱 rAF 悬停/memo 优化及阅读器代次守卫与防僵尸分片复活。
- **Electron Fuses、依赖漏洞与发布链加固**：
  - 启用 6 项受控 Electron Fuses（禁用 `NODE_OPTIONS` 与 `--inspect`、启用 Cookie 加密与 ASAR 完整性校验，保持 `runAsNode: true` 兼容安装版 MCP）并在 `afterPack` 强制断言；为全部高危边界 IPC 补齐运行时 Schema 与覆盖率棘轮（≥70 条）。
  - 完成两阶段依赖安全升级（`electron@42.11.18`、`adm-zip@0.6.1`、`@tiptap/*@3.35.2`、`prosemirror-view@1.44.4`、`electron-updater@6.8.12`、`builder-util-runtime@9.7.0`、`vite@8.4.4`、`postcss@8.5.35`、`electron-builder@26.18.1`），`npm audit --omit=dev --audit-level=high` 清零并接入 CI 门禁。
  - 修复 `updateCommands` 在 `isUpdateAvailable: false` 时误判可下载的问题；CI 跳过默认 `npmmirror`、`release.yml` 调整为 `verify → create-release → build-electron → publish-release` 并新增版本一致性校验、防静默覆盖与 Electron 42 串行预装；新增 `tsconfig.scripts.json` 与 `.tmp-audit/` 默认审计输出；同步修复 Windows 8.3 短路径、MinerU 单元测试外网 DNS 竞态、纯 Node 环境下 `require('electron')` 守卫及窄视口工具栏全选 SVG 图标无障碍（`app-v0.6.11`/`app-v0.6.12` 在 `verify` 门禁被拦截后按发布规范递增至 `0.6.13` 正式发布）。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证与待完成桌面验收项

- **已完成自动化与打包隔离验证**：
  - `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
  - `npm run build`（`preload:bundle` + 7 套 tsconfig 含 `electron/`+`bin/`+`src/shared/` 100% `checkJs` 与 `tsconfig.scripts.json` + `vite@8.4.4`）：通过。
  - `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v{{VERSION}}` 一致）与 `npm audit --omit=dev --audit-level=high`（0 高危/严重漏洞）：通过。
  - `npm test`：2,466 项回归（2,454 通过、0 失败、12 项 opt-in 跳过）。
  - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（Electron `42.11.18`）：16 个明暗视图全部 0 违规通过。
  - Windows `win-unpacked` 打包与隔离目录实测：`afterPack` 6 项 Fuse 与 `ELECTRONASAR` 断言通过，实机确认 `NODE_OPTIONS=--require` 被忽略，且 `PaperQuay.exe`（`ELECTRON_RUN_AS_NODE=1`）与 `paperquay-mcp.cmd` 均可兼容旧 `enc:v1:` 配置零污染返回 44 工具。
- **待安装新版后人工复核的桌面端交互项**（下载安装 `PaperQuay-{{VERSION}}-win-x64.exe` 后验收）：
  - 在隔离数据目录复测备份导出 → 导入 → 重启 → 回滚全链路，确认磁盘配置自动重加密为 `enc:v2:` 且无文件锁报错。
  - 在测试 Obsidian Vault 复测含 GFM 表格与摘录卡的双向同步及删除 `.paperquay-vault.json` 后的冲突保护。
  - 验证未配概览模型切回文库不弹窗、阅读器关闭标签后从 `TaskCenter` 取消全文翻译、以及 200+ 节点知识图谱悬停流畅度。
