# PaperQuay v{{VERSION}}

本版本聚焦 **工程严谨度、机械防回归门禁、Windows/纯 Node 鲁棒性与可复跑桌面端实机验收体系**，同时完成全仓 `tests/**/*.mjs` 100% `checkJs` 清零并补齐领域词汇表与核心架构决策记录（ADR）。

## 核心更新

- **领域词汇表与 6 份不可逆 ADR（`GLOSSARY.md`、`docs/adr/0001`–`0006`）**：
  - 统一文库/PDF 资产、组织与知识图谱、解析检索与定位强度（`locatorState`）、笔记摘录锚点与 Obsidian Vault、Agent 并发护栏及备份恢复 32 项核心术语；
  - 沉淀 6 份高承重 ADR（SQLite `UPSERT` 防级联删除、Tiptap JSON 事实源与锚点保真、`ragEnabled: false` 无损暂停、Electron `runAsNode` Fuse 权衡、受管目录原地原子改名、MCP 默认拒绝并行写与乐观锁）。
- **机械门禁与 Windows / 纯 Node 鲁棒性加固**：
  - 新增幂等版本同步脚本 `scripts/bump-version.cjs`（`npm run version:check`），并将全部 11 份活文档版本头与 MCP 46 工具读写表（28 只读 / 18 写入）、Resources(4)/Prompts(7) 同步纳入 `scripts/mcp-doctor.cjs --ci` 与 CI `build.yml`；
  - 抽取 `electron/shared/electronRuntime.cjs`（`getElectronModule()`）统一 8 处 `require('electron')` 守卫，补齐 `updateCommands.cjs` 纯 Node 安全回退，并新增纯 Node / `ELECTRON_RUN_AS_NODE=1` 全量导入守卫测试；
  - 在 `electron/shared/pathUtils.cjs` 收口 `safeRealpathSync`（`.native` 优先）与 `isWithinRealRoot` 消除 Windows 8.3 短路径与大小写风险，为 `backupImport.cjs` 旧数据目录删除补齐 Windows `maxRetries`/`retryDelay`；
  - 将只读 MCP 工具 `preview_pdf_filename_normalization` 切换为严格只读 SQLite 连接（`getLibraryDb()`）；补齐 197 命令 IPC 双向一致性棘轮与 MCP 三表对齐棘轮。
- **全仓 `tests/**/*.mjs` 100% `checkJs` 零诊断清零**：
  - 清零剩余 22 个测试文件（57 处诊断），全仓 `electron/bin`（138/138）、`src/shared`（27/27）、受跟踪 `scripts/*.cjs`（7/7）与 `tests/**/*.mjs`（76/76）均达成 100% `checkJs` 零诊断覆盖并由单向棘轮锁定。
- **可复跑 Electron 桌面实机验收套件（`docs/verification/verify-paperquay/`、`npm run verify:desktop`）**：
  - 新增零外部依赖纯 Node 24 CDP 验收驱动与 Top 5 核心用户链路 Feature Map，严格隔离临时 `--user-data-dir`、按 PID 树精准清理并留存操作日志与截图证据。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证清单

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 全量 100% `checkJs` 零诊断 + `vite@8.4.4`）：通过。
- `npm run mcp:bundle`、`npm run version:check`、`node scripts/mcp-doctor.cjs --ci`、`npm audit --omit=dev --audit-level=high`：全部通过（46 工具、4 Resources、7 Prompts、5 Skills 与 11 份活文档 `v{{VERSION}}` 一致，0 高危/严重生产漏洞）。
- `npm test`：2,508 项回归（2,496 通过、0 失败、12 项 opt-in 跳过），含 4 组新增门禁测试与 `tests/**/*.mjs` 76/76 清零后的全部回归。
- `npm run verify:desktop`（隔离 `--user-data-dir` 实机 Electron `smoke-all`）：4 条核心用户链路（文库导入与 PDF 文件名规范化/撤销、原/译版 PDF 双栏对照、侧栏 `/` 科研模式空输入直跑检查、笔记持久化与 Vault 状态）全绿通过，0 渲染异常。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。
- **安装版待复验说明**：本版本已在源码 `dist/` 隔离桌面态完成 `smoke-all` 实机验收与 `axe` 扫描；加密 `.pqbackup` 导出/恢复路径与打包后新安装包 `PaperQuay-{{VERSION}}-win-x64.exe` 待 Release 构建完成后由用户安装按需复验。
