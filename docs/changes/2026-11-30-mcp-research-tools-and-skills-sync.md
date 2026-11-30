# 2026-11-30 - MCP 研究工具补齐与 Skills 单一源同步

## 现象

- 外部 Agent 通过 MCP 只能做「检索片段」和「读写文库」，缺少先摸底、先看目录、导出书目、读批注的能力；回答长文问题时只能按页盲翻，写综述时要手工整理参考文献。
- `search_papers` 只有 `query`、`tag`、`categoryId`、`limit`，无法按作者、年份、是否已索引过滤，也不能分页；结果多时只能加大 `limit`。
- 仓库 `skills/` 是英文简版，Agent 工作区里是另一份中文详版，两边内容已经漂移；工具改名后没有任何测试能发现 Skill 里引用了不存在的工具。
- 版本更新后要手工改 `mcp.json` 的 description（版本、工具数），经常滞后；MCP 数据目录、索引状态、Skill 同步情况只能逐个排查。

## 根因

- 工具注册表 `electron/mcp/mcpTools.cjs` 只有 28 个工具，只读能力集中在检索与正文读取，没有聚合入口；大纲、参考文献、批注、引用导出都缺少只读接口。
- Skill 没有唯一事实源，也没有同步/校验机制；`tests/paperquaySkills.test.ts` 只校验仓库那份，不覆盖 Agent 工作区。
- 没有自检脚本，版本、工具数、文档计数、配置描述之间靠人工对齐。

## 修改

### MCP 工具（28 → 34）

新增 6 个只读工具，均走只读 SQLite 或 MinerU 缓存：

- `get_library_overview`：文献 / 收藏 / 未分类 / 附件、分类分布、最近入库、RAG 就绪与失败数、笔记统计，可选热门标签。
- `get_paper_brief`：单篇聚合元数据、附件与翻译版、索引状态、大纲前 30 节、最近批注、笔记统计、参考文献。
- `get_paper_outline`：优先 MinerU 标题（v2 `content.title_content[]` + `content.level`，v1 `type:text` + `text_level`），相邻重复标题去重；没有标题时回退 RAG `rag_chunks.section_path`；`blockId` 与 `read_paper_figure` 共用 `page-<n>-block-<m>` 规则。
- `list_paper_references`：按 `seq` 输出 `paper_references`，用 DOI / 标题匹配文库并返回 `inLibrary` / `paperId`，支持分页。
- `export_citations`：BibTeX / RIS / CSL-JSON，单次最多 50 篇；字段与 citation key 规则对齐桌面端 `src/utils/bibtex.ts`，实现放在 `electron/mcp/citationFormat.cjs`。
- `list_annotations`：按页读取 `highlight` / `area` 批注，返回原文、批注、颜色、bbox、页码与笔记 ID。

`search_papers` 增加 `author`、`yearFrom`、`yearTo`、`ragEnabled`、`sort`（default/recent/year/title）、`offset`，响应增加 `matchedTotal`、`offset`、`hasMore`；默认排序与返回字段保持兼容。

### Skills 与版本维护

- 仓库 `skills/` 统一为中文详细版，作为唯一事实源；新增 `paperquay-research-workflow`（摸底 → 选读 → 卡片 → 引用链 → 输出），共 5 个 Skill。
- `scripts/sync-skills.cjs`：只同步 `paperquay-*` 目录到 Agent 工作区，写 `paperquay-skill.json`（版本、来源、同步时间），清理源中已删除的孤立 Skill；`--check` 用于发布前校验。
- `scripts/mcp-doctor.cjs`：检查 Node 版本、服务版本、工具数、文档计数、数据目录与索引、Skill 同步、MCP 配置描述。
- `scripts/sync-mcp-config.cjs`：只更新 `mcp.json` 中 `servers.paperquay.description`，写前在同目录备份。
- `package.json` 增加 `mcp:doctor`、`mcp:sync-config`、`skills:sync`、`skills:check`；版本提升到 0.4.46。

### 测试与文档

- `tests/mcpResearchTools.test.ts` 覆盖 6 个新工具与 `search_papers` 过滤/分页。
- `tests/paperquaySkills.test.ts` 扩展为 5 个 Skill，并要求每个声明的工具已注册且出现在 Skill 正文与 MCP 指南中。
- `mcpContract`、`mcpBundleConfig`、`mcpBundleManifest` 的工具数改为从 `TOOLS.length` 读取，避免再次硬编码。
- 更新 `CHANGELOG.md`、`README.md`、`docs/USER_MANUAL.zh-CN.md`、`docs/MCP_AGENT_INTEGRATION.md`、`docs/architecture/mcp-agent-flow.md`、`AGENTS.md`。

## 验证

- `npm run build`：通过。
- `npm run typecheck` 与 `tsc --noEmit -p tsconfig.checkjs.json`：通过，`electron/mcp/citationFormat.cjs` 已纳入 checkjs。
- `npm test`：1,606 项，1,596 通过、10 跳过、0 失败。
- `npm run mcp:doctor`：7 PASS / 0 WARN / 0 FAIL（0.4.46、34 工具、文档计数 34、Skill 5 个同步、配置描述一致）。
- stdio 握手：`serverInfo.version = 0.4.46`，`tools/list` 返回 34 个，6 个新工具均在。
- 本机真实数据只读冒烟：196 篇文献、170 篇就绪索引；`get_paper_brief`、`get_paper_outline`（MinerU 21/91/98 节与 RAG 回退）与 `export_citations` 正常。
- `mcp.json` 描述已更新，备份为 `mcp.json.bak-2026-11-30T12-57-17-669Z`。
