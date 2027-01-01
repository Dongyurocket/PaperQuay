# PaperQuay 开发说明

本仓库由 `Dongyurocket/PaperQuay` 独立维护与发布。开发遵守以下原则：

- 修复与新功能优先在独立分支验证后合入 `main`。
- 本地安装版的自动更新源指向本仓库的 GitHub Releases。
- 每个修复记录现象、根因、修改和验证，不只留在聊天记录里。

## 基本信息

- 仓库：`https://github.com/Dongyurocket/PaperQuay.git`
- 技术栈：Electron + React + TypeScript + Vite
- Node.js：22.18 或更高；CI 使用 Node.js 24
- 平台：自 0.4.24 起只维护和测试 Windows x64
- 默认安装目录：`%LOCALAPPDATA%\Programs\PaperQuay`
- 许可证：`AGPL-3.0-only`

`package.json` 的 `build.publish` 和 `electron/backend/updateCommands.cjs` 的 `UPDATE_REPOSITORY` 必须指向同一仓库。

## 日常工作流

### 拉取最新主线与建分支

```powershell
git switch main
git pull --ff-only origin main
git switch -c fix/简短问题名
```

分支前缀：

- `fix/`：Bug。
- `feat/`：功能。
- `docs/`：文档。
- `refactor/`：不改变行为的重构。
- `chore/`：构建、依赖和工具。

### 开发与检查

```powershell
npm ci
npm run dev                # 桌面开发模式
npm run pq -- --help       # 从源码运行 Agent-Native pq CLI v2（105 命令 / 21 组）
npm run lint               # ESLint 检查（--max-warnings 0，0 error / 0 warning）
npm run typecheck          # 七套 tsconfig 类型检查（含 electron/bin/src/shared 100% checkJs 与 scripts/*.cjs）
npm run build              # preload 打包 + typecheck + vite build
npm run test:quick         # 日常修改运行核心后端、文库、阅读器和备份回归
npm run release:preflight  # 在一次性目录运行候选版本预检，输出专项结果及待验项
npm test                   # 运行 tests/*.test.ts 与 tests/*.test.mjs 的完整套件（含 4 层 pq CLI 契约/真后端/打包子进程测试）
npm run check              # 依次运行 build 与 test
npm run skills:sync        # 把仓库 6 套 skills/ 同步到自动探测到的本机目标目录（可加 -- --init 首次安装、-- --all 同步全部目标，或 -- --target=<dir> 指定目录）
npm run skills:check       # 校验仓库 skills/ 与本机目标目录内容（含递归引用文件）及版本元数据一致
npm run mcp:bundle         # 打包安装版 MCP server.cjs、pq CLI cli.cjs、ragWorker.cjs、免 env/CLI 启动器（.cmd/.sh/pq）与 schemaVersion 2 清单到 packaging/mcp/
npm run mcp:doctor         # 本机自检：版本、工具数、文档版本头与计数、bundle 源码图、Windows PATH 遮蔽状态、数据目录、只读 notes_fts 健康、6 套 Skills 同步与外部客户端配置
node scripts/mcp-doctor.cjs --ci  # CI 严格门禁：校验版本、工具 schema、文档版本头/计数、packaging/mcp（含 cli.cjs）完整性与启动器、6 套仓库 skills/ 存在性
npm run icons:build        # 从矢量源 public/icon.svg 生成 512×512 PNG 与 7 帧 16–256px Windows ICO 图标
npm run version:check      # 校验 package.json、MCP/CLI 入口、Skills 与活文档版本号一致
npm run mcp:sync-config    # 同步 Proma mcp.json 描述（--proma-all 批量更新；--init-proma=<dir> [--env-free] 初始化并自动 .bak 备份）
.\scripts\Run-Checks.ps1   # 本地全量检查，含生产依赖审计、桌面旅程和目录打包
```

每次准备发版运行一次 `npm run release:preflight`。脚本取最近可作为基线的正式发布标签，合并至当前提交的差异、暂存区和工作区变更，再从快测以外选取专项。改名同时计入旧路径和新路径。基线不可用时，预检输出原因并扩大检查范围。可用 `.\scripts\Run-Checks.ps1 -Preflight -ListOnly` 预览实际命令。

需要对照不同测试文件的并发行为时，可在隔离环境中执行串行测试。

```powershell
node --test --test-concurrency=1 "tests/*.test.ts" "tests/*.test.mjs"
```

涉及备份恢复时，运行恢复路径与失败回滚专项，并在安装包上导出、导入含 PDF 和 MinerU 缓存的备份，重新打开两者。涉及 skills 时，运行两份契约测试和 `npm run skills:check`。涉及 `pq` CLI 或 `electron/core/`（`operations/*` 105 工具单一事实源与 `schemaValidator.cjs`）时，运行 `npm run mcp:bundle` 并执行 4 层 CLI 测试（`tests/paperquayCli.test.ts`、`tests/paperquayCliE2E.test.ts`、`tests/paperquayCliBundledSubprocess.test.ts`，覆盖矩阵见 [CLI 测试矩阵](./verification/cli-test-matrix.md)）。涉及 UI 配色或布局时，运行 `node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs` 与 `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`。同步本机 skills 需要单独授权。

`src/shared/*.cjs` 同时供 Electron 主进程（CommonJS）与渲染层（ESM）复用，末尾必须保持 `module.exports = { ... };` 扁平导出；开发态由 `vite.sharedCjs.ts` 基于 TypeScript AST 自动把顶层静态 `require()`（含解构、重命名与默认值）转为标准 ESM `import`，并把末尾 `module.exports` 转为 `export { ... };`，若转译后仍残留非注释裸 `require(` 则在开发构建期直接报错（fail fast）。生产构建由 Rolldown 处理 CJS 互操作，新增模块原则上仍优先保持纯逻辑与最小依赖、避免动态/条件 `require()`。

新增的产品 CommonJS 模块、仓库构建与发布脚本、`tests/**/*.mjs` 文件都需登记到对应 tsconfig 并通过 checkJs。当前覆盖清单和复扫方法见[类型检查记录](./typecheck-backlog.md)。

### 测试进程长时间未退出

Build 和 Release 的验证作业限时 25 分钟，其中 `npm test` 限时 15 分钟。CI 在测试步骤启用 `PAPERQUAY_TEST_DIAGNOSTICS=1`。本地复现可设置同一环境变量，执行 `npm test` 或 `node --import ./tests/support/testDiagnostics.mjs --test tests/reparseTranslationSync.test.ts`。

每个文件的进程在 `.tmp-work/test-diagnostics/` 写入独立 JSONL，记录启动、每 60 秒的活动资源类型和数量、准备退出与退出码。失败或取消时，后续上传步骤会尝试保留 7 天的 `test-diagnostics-<运行尝试次数>` 产物。优先检查有 start 但缺少 exit 的文件，对照最后一次资源统计和作业时间。若整个作业被强制终止，上传步骤可能无法执行。

图谱并发用例让两个 writer 向同一关系文件各写入 150 次。诊断记录区分读取、解析、writer 和清理错误，并记录进程关闭情况。复现时，在仓库内的空目录隔离 `APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP`，设置 `PAPERQUAY_TEST_DIAGNOSTICS=1`。可用 `PAPERQUAY_TEST_DIAGNOSTICS_DIR` 为本轮指定独立日志目录。

```powershell
node --import ./tests/support/testDiagnostics.mjs --test --test-concurrency=2 tests/knowledgeGraphCommands.test.mjs tests/graphRelationsConcurrency.test.mjs
```

20 轮压力测试用于修复验收和专项排障。默认全套继续运行真实并发场景。单独设置 `PAPERQUAY_PERF=1` 后运行 `node --test tests/noteVaultPerf.test.ts`，可以实测 1,000 文件后台同步与模拟 I/O 的事件循环停顿。

默认并行全套使用 2,000 个 768 维候选验证相似边结果和截断范围。无参数 `Run-Checks.ps1` 还会在全套结束后单独运行 `tests/graphSimilarityScale.test.mjs`，用原有的 2,000 ms 墙钟预算检查这一规模。5,000 个 32 维候选的截断与 2,000 ms 预算在普通模式下也会执行。

### Windows 构建报 `Access is denied`

默认 `TEMP` 下，esbuild 可能因临时目录权限失败。这是环境问题，不要改产品代码。把 `TEMP` 和 `TMP` 指到仓库内目录后重试：

```powershell
New-Item -ItemType Directory -Force .tmp-build | Out-Null
$env:TEMP = "$PWD\.tmp-build"
$env:TMP = $env:TEMP
npm run build
```

### 构建并安装 Windows 版本

```powershell
.\scripts\Build-Local.ps1            # 输出到 release/
.\scripts\Build-Local.ps1 -Install   # 构建后启动安装程序
```

安装前关闭 PaperQuay。个人构建与正式版使用同一应用标识和用户数据目录。首次切换前先导出 `.pqbackup`，步骤见[用户手册 5.6 节](./USER_MANUAL.zh-CN.md#56-加密备份与迁移)。

### 提交与提 PR

```powershell
git add <文件>
git commit -m "fix: 简短描述问题"
git push -u origin fix/简短问题名
```

推送到 `main`、`master` 和 PR 会触发 Windows Build。Node.js 24 依次验证生产依赖、lint、七套类型检查、preload、前端、MCP bundle 与严格 doctor、活文档版本、默认并行全套测试、axe、MinerU 排版、离线桌面旅程及目录打包。Release 可复用本仓库 `main` 推送产生的、提交号完全一致且必需步骤均通过的 Build。发布路径及候选安装包验收见[发布流程](./RELEASE.md)。

PR 应聚焦一个问题，并附：

- 复现步骤。
- 根因。
- 修复方式。
- 验证结果。
- 必要的截图。

## 数据位置与隔离验证

运行时数据位于 `<userData>/PaperQuay/`，由 `electron/backend/libraryStore.cjs` 的 `createAppPaths` 生成：

- `paperquay-library.sqlite`：文库、文库设置、知识图谱自定义关系（`graph_custom_relations`；旧版 `paperquay-knowledge-graph-relations.json` 首次迁移后自动重命名为 `.migrated.bak`）与侧边问答会话（`qa_sessions` / `qa_messages` / `qa_search_fts`）。
- `paperquay-notes.sqlite`：笔记。
- `paperquay-rag.sqlite`：RAG 索引。
- `.settings/paperquay.config.json`：应用设置。
- `.mineru-cache/`、`parse-edits/`：MinerU 解析/翻译缓存与识别结果手动编辑层。

验证时不要写入真实文库。用 `--user-data-dir=<空目录>` 启动，或复制一份一次性数据目录。不要修改 RAG schema 或 `user_version`。

安装版启动时不要加 `--version` 等探测参数。打包版会忽略这些参数，并使用真实数据目录。

### 文档截图

截图必须来自当前版本，并使用临时数据目录。截图前删除或替换个人信息、真实文献标题、本机路径和 API Key。不要用旧版截图证明新版本行为。

## 发布

Windows 自动更新依赖本仓库的 GitHub Release。完整流程和回滚见 [RELEASE.md](./RELEASE.md)。

1. 同步递增 `package.json` 和 `package-lock.json` 的版本号，且高于已发布版本。
2. 更新 `CHANGELOG.md` 和 `.github/release-notes.md`。
3. 运行 `npm run release:preflight`，核对输出的专项及安装版待验项。
4. 提交、推送，再推送标准 SemVer `vX.Y.Z` 标签触发 Release（工作流同时向后兼容历史 `app-v*` 标签）。

## 文档约定

- Bug 模板：`.github/ISSUE_TEMPLATE/bug_report.md`。
- 发布流程：[RELEASE.md](./RELEASE.md)。
- 版本变更：`CHANGELOG.md`。
- 单项变更与验收：`docs/changes/`。

每个修复至少记录：现象、复现步骤、预期与实际行为、影响范围、根因、修复方案和验证结果。

## 数据与安全边界

不要提交：

- API Key、Token、密码或证书。
- PDF、解析结果和个人笔记。
- SQLite 数据库、`.pqbackup` 和运行时目录。
- `release/`、`dist/` 等构建产物。

本仓库使用 `AGPL-3.0-only` 协议。修改后再分发或通过网络提供服务时，遵守 AGPL 和 [TRADEMARKS.md](../TRADEMARKS.md)。
