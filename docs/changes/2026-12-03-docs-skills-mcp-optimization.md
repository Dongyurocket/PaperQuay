# 2026-12-03 - 文档全景对齐、Skills 与 MCP 审阅优化（v0.5.1）

- 分支：`main`（在 Batch 1–3 `0fec5ac` 之上收口发布 `v0.5.1`）
- 关联文档：
  - [Batch 1 变更记录](2026-12-03-batch1-p0-mineru-api-regex-outline.md)
  - [Batch 2 变更记录](2026-12-03-batch2-mineru-math-table-fidelity.md)
  - [Batch 3 变更记录](2026-12-03-batch3-reader-typography-and-mineru-controls.md)

## 现象与根因

1. **项目文档滞后于 Batch 1–3 与最新设计令牌**：`README.md`、`README_EN.md`、`docs/USER_MANUAL.zh-CN.md`、`docs/architecture/sidebar-qa-flow.md` 仍停留在 `v0.5.0` / `mineru-chunks-v4`，尚未记录 MinerU API v4 契约修复、表格 KaTeX 与学术三线表、统一 KaTeX 宏与优雅降级、无衬线/衬线字体切换、零位移悬浮胶囊、全局/单篇 MinerU 参数控制、`pdfBlockCrop` 局部高倍直渲与跨页逻辑续段（`mineru-chunks-v5`）；`docs/ui-design-system.md` 仍停留在 `v0.4.30` 且未登记 `--pq-reader-body`、`--pq-font-reader-serif`、`--pq-table-rule-strong`/`-mid`。
2. **MCP 协议面与多处细节存在已知漂移**：
   - `electron/mcp/mcpTools.cjs` 固定返回协议 `2024-11-05` 且缺少标准工具 `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`），外部 Agent 无法在协议层区分只读、修改与破坏性工具。
   - `src/app/settings/McpSettingsSection.tsx` 仍把 `node:sqlite` 最低 Node 版本写成 `22.5`，与后端 `22.13` 口径冲突；客户端下拉项仅显示 `Claude`，未提示同时适用于 Cursor / Antigravity 等 `mcpServers` 客户端。
   - `electron/mcp/knowledgeMcpService.cjs` 的 `searchNotes()` 使用严格 `process.env.PAPERQUAY_MCP_EMBEDDING === 'off'`，与 `searchKnowledgeBase()` 的 trim + 小写逻辑不一致。
3. **Skills 同步与自检脚本存在真实缺陷与路径耦合**：
   - `scripts/sync-skills.cjs` 的 `compareSkills()` 错误地检查 `source.meta && target.meta && source.meta.version !== VERSION`——源目录从不含 `paperquay-skill.json`，导致版本滞后永远不被检出；且默认仅同步 `../skills`，本机 `~/.agent-skills-canonical` 仍滞留在 0.4.46 之前的旧版（缺少 7 个新工具）。
   - `scripts/mcp-doctor.cjs` 默认只探测 `../mcp.json`（Proma 传统单文件格式），在已配置 Antigravity / Claude Code / Codex 的开发机上反而误报 `WARN MCP config: not found`。
   - 仓库 5 个 `skills/paperquay-*/SKILL.md` 存在细节缺漏：`paperquay-knowledge-search` 步骤中漏写 `get_paper_graph_neighbors`、检索模式漏写 `exact` 通道、frontmatter 漏列 `list_categories`；`paperquay-notes` 漏写 `update_note` 的 `contentJson` / `paperId`、`get_note` 的 `contentJson` 与 `BACKUP_RESTORE_PENDING` 护栏；`paperquay-library-manage` 漏标注翻译版 PDF 写入的 `expectedUpdatedAt`。

## 修改

1. **MCP 协议与实现加固**
   - `electron/mcp/mcpTools.cjs`：新增 `SUPPORTED_PROTOCOL_VERSIONS`（`['2025-03-26', '2024-11-05']`）与 `resolveProtocolVersion()` 支持协议协商；为全部 35 个工具补充标准 `annotations`（21 只读 / 14 写入，并与 `allowWhileAppRunning` 护栏严格对齐）；补齐 `search_knowledge_base` 与 `search_notes` 工具描述。
   - `electron/mcp/knowledgeMcpService.cjs`：`searchNotes()` 统一采用 `cleanString(process.env.PAPERQUAY_MCP_EMBEDDING).toLowerCase() === 'off'`。
   - `src/app/settings/McpSettingsSection.tsx`：统一中英文 Node 最低版本提示为 `22.13`，并将下拉项文案细化为 `Claude / Cursor / Antigravity (mcpServers)` 与 `Codex (TOML)`。
2. **Skills 同步与自检工具升级**
   - `scripts/sync-skills.cjs`：修复 `compareSkills()` 的版本元信息检测（改为 `!target.meta || target.meta.version !== version`），新增 `detectSkillTargets()` 自动发现本机真实 Skills 目录（跳过指向他处的软链，同步软链时写向真实目录），支持多 `--target` 与 `--all`。
   - `scripts/mcp-doctor.cjs`：接入 `detectSkillTargets()` 检查全部本机 Skills 目标；支持自动探测并校验 Workspace `mcp.json`、Antigravity（`~/.gemini/config/mcp_config.json`）、Claude Code（`~/.claude.json`）、Claude Desktop、Codex（`~/.codex/config.toml`）与 Cursor（`~/.cursor/mcp.json`）中的 `paperquay` 条目（入口存在性、`ELECTRON_RUN_AS_NODE=1`、安装版 `bundle-manifest.json` 版本/工具数及 Proma `description`）。
   - `scripts/sync-mcp-config.cjs`：描述文案补齐「图谱邻域」并新增 `--proma-all` 批量带备份更新 Proma 工作区配置描述。
   - 同步更新全部 5 个仓库 `skills/paperquay-*/SKILL.md`，并执行 `npm run skills:sync` 将 `v0.5.1` 同步至 `C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical`（保留 `~/.claude/skills` 与 `~/.codex/skills` 软链）。
3. **项目文档全景同步**
   - 更新 `README.md`、`README_EN.md`、`docs/USER_MANUAL.zh-CN.md`、`docs/MCP_AGENT_INTEGRATION.md`（将 `preview_delete_papers` 归入只读表，补全 `contentJson`/`paperId`/`linkedPaperId` 等参数与多客户端配置）、`docs/architecture/README.md`、`docs/architecture/mcp-agent-flow.md`、`docs/architecture/sidebar-qa-flow.md`、`docs/ui-design-system.md`、`docs/DEVELOPMENT.zh-CN.md`、`docs/plans/2026-12-02-mineru-parse-normalization-and-typography-optimization.md`、`CHANGELOG.md` 与 `.github/release-notes.md`。
4. **回归测试**
   - `tests/mcpContract.test.ts`：新增 35 工具 `annotations` 与读写护栏一致性断言、`initialize` 协议版本协商测试、`search_notes` 对 `PAPERQUAY_MCP_EMBEDDING=' OFF '` 的回归测试。
   - `tests/paperquaySkills.test.ts`：新增 `sync-skills` 版本滞后检测、`mcp-doctor` 多格式配置解析与缺失 `ELECTRON_RUN_AS_NODE` 告警、`McpSettingsSection` `22.13` 文案守卫测试。

## 验证

- `npm run skills:sync` & `npm run skills:check`：5 个 Skills（v0.5.1）在 `C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical` 均同步通过。
- `npm run mcp:bundle`：成功生成 `packaging/mcp/server.cjs`（v0.5.1，35 工具）与 `sqlite-vec-windows-x64`。
- `npm run mcp:doctor`：**10 pass, 0 warn, 0 fail**（Node 24.19.0、服务 0.5.1、35 工具、文档 35 工具、数据目录可读、双 Skills 目录同步、Antigravity / Claude Code / Codex MCP 配置均 PASS）。
- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`：`bundle-preload.cjs` + 6 套 `tsconfig`（含 `checkJs`）+ `vite build` 全部 0 error 通过。
- `npm test`：**1,704 项用例（1,694 pass，0 fail，10 skipped）**。
