# PaperQuay v{{VERSION}}

本版本全面优化 **5 个配套 Agent Skills（`skills/paperquay-*`）的触发准确度、渐进披露结构与 46 项 MCP 工具全覆盖契约**，并同步校准 MCP 架构文档统计。

## 核心更新

- **补齐顶层 Skill 触发分支并前置触发词**：
  - `paperquay-research-workflow` 顶层描述补齐 **`lineage-graph`（课题组与学术谱系建图）** 分支；
  - `paperquay-library-manage` 顶层描述补齐 **PDF 文件名规范化/批量重命名** 分支；
  - `paperquay-notes` 顶层描述补齐 **侧边栏 QA 蒸馏与 `overview`/`log` 刷新** 分支，消除与只读检索 Skill 的误路由风险；
  - 5 个 Skill 统一前置领域与动作关键词，缩短常驻描述并提升自动命中率。
- **消除重复工具堆砌、两跳路由与参考包漂移**：
  - 删除 `paperquay-knowledge-search/SKILL.md` 中的三重重复工具名索引，将必守证据输出判据（`paperId`、页码/`blockId`、原样保留 `locatorState` 与缺口披露）提回顶层；
  - `paperquay-research-workflow/SKILL.md` 路由表改为直指 `references/*.md` 与 MCP Prompt（消除每次必经 `manifest.yaml` 的两跳开销），补齐 `manifest.yaml` 缺失工具，移除对个人外部技能名的硬编码，并统一 7 份方法参考包的「步骤 + 完成判据」结构；
  - 清理 `library-manage`、`notes`、`zotero-sync` 与参考包中重复的规则及参数缓存。
- **升级 Skills 契约测试棘轮与文档计数校准**：
  - `tests/paperquaySkills.test.ts` 改为扫描每个 Skill 目录全部 `*.md` / `*.yaml`（兼容渐进披露与 `tool(...)` 写法），并新增全集棘轮锁定 5 个 Skill 100% 覆盖全部 **46 个 MCP 工具**；
  - 校准 `docs/architecture/mcp-agent-flow.md` 流程图中只读/写入工具数（28 只读 / 18 写入，`paperquay-library-manage` 6 读 + 10 写）。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证清单

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 含 `electron/`+`bin/`+`src/shared/` 100% `checkJs` 与 `tsconfig.scripts.json` + `vite@8.4.4`）：通过。
- `npm test`：2,495 项回归（2,483 通过、0 失败、12 项 opt-in 跳过），含 `tests/skillsContract.test.mjs` 与升级后的 `tests/paperquaySkills.test.ts`。
- `npm run skills:sync`、`npm run skills:check`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run mcp:doctor` 与 `npm audit --omit=dev --audit-level=high`：全部通过（46 工具、4 Resources、7 Prompts、5 Skills 与 `v{{VERSION}}` 一致，0 高危/严重生产漏洞）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（Electron `42.11.18`）：全部明暗视图 0 违规通过。
- **桌面端实机验收说明**：本版本未改动 Electron 主进程、渲染进程 UI 与打包逻辑（仅变更 `skills/`、`tests/paperquaySkills.test.ts` 与版本/文档），故未单独执行新安装包人工桌面回归，待安装 `PaperQuay-{{VERSION}}-win-x64.exe` 后由用户按需复验。
