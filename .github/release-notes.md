# PaperQuay v{{VERSION}}

本版本把 MCP 从「能查能写」补齐到「能先摸底、再精读、能导出引用」，并把配套 Skills 收敛为仓库单一事实源，更新后不再需要手工同步两份。

## MCP：34 个工具（20 只读 + 14 写入）

新增 6 个只读工具：

- **`get_library_overview`**：一次拿到文献 / 收藏 / 未分类 / 附件数量、分类分布、最近入库、RAG 就绪与失败数、笔记统计。
- **`get_paper_brief`**：单篇精读上下文，聚合元数据、附件与翻译版、索引状态、大纲前 30 节、最近批注、笔记统计与参考文献。
- **`get_paper_outline`**：章节大纲，优先 MinerU 标题（兼容 `content_list_v2` 与 v1），缺失时回退 RAG `section_path`。
- **`list_paper_references`**：某篇的参考文献，按 DOI / 标题标记是否已在本地文库。
- **`export_citations`**：BibTeX / RIS / CSL-JSON，单次最多 50 篇，字段与桌面端导出一致。
- **`list_annotations`**：PDF 高亮与区域批注，含页码、原文、批注、颜色与 bbox。

`search_papers` 增加 `author`、`yearFrom` / `yearTo`、`ragEnabled`、`sort`、`offset`，响应增加 `matchedTotal` 与 `hasMore`。

## Skills：五个，仓库单一事实源

- `paperquay-knowledge-search`：文献、证据、大纲、批注与引用检索。
- `paperquay-library-manage`：导入、分类、元数据与删除。
- `paperquay-notes`：笔记与文件夹维护。
- `paperquay-zotero-sync`：预检后选择性同步。
- `paperquay-research-workflow`：从方向摸底到综述 / 写作素材的任务编排。

外部用户从 GitHub 安装：

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<你的 Agent skills 目录>"
```

## 安装与接入

- **应用**：从本 Release 下载 `PaperQuay-0.4.46-win-x64.exe` 安装。仅维护 Windows x64。
- **MCP**：安装包已内置 34 工具服务，无需单独安装。打开「设置 → MCP 服务」，复制 Proma / Claude / Codex 配置即可；源码用户运行 `node bin/paperquay-mcp.cjs`。
- **Skills**：按上面的 GitHub 命令复制到 Agent 的 skills 目录；`node PaperQuay/scripts/sync-skills.cjs --check --target ...` 可校验。

## 验证

- `npm run build`、`npm run typecheck`、`tsc -p tsconfig.checkjs.json`：通过。
- `npm test`：1,606 项，1,596 通过、10 跳过、0 失败。
- `npm run mcp:doctor`：7 PASS / 0 WARN / 0 FAIL（0.4.46、34 工具、文档计数一致、Skills 同步、配置描述一致）。
- stdio 握手：`serverInfo.version = 0.4.46`，`tools/list` 返回 34 个工具。
- 本机真实数据只读冒烟：196 篇文献、170 篇就绪索引；大纲在 MinerU 与 RAG 两种来源下均可用。

## 已知限制

- 只发布和维护 Windows x64 安装包。
- 已建立的 RAG 索引需要重新索引后才会包含最新的识别编辑文本。
- `get_paper_outline` 的完整性取决于 MinerU 标题层级；没有标题时回退到 RAG 章节路径，可能只有一级章节。
