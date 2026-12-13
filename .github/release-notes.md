# PaperQuay v{{VERSION}}

本版本完成 **文库质量分档与智能视图、MCP 44 工具批量治理与谱系图谱、机构视角知识图谱、Markdown 表格稳健粘贴，以及 QA 验真锚点直转笔记**。

## 核心更新

- **文库质量分档、智能视图与分类 RAG 策略（Phase 1 & 2）**：
  - 文献新增 `tier` 质量分档（`T1`/`T2`/`T3`/`ref`/`archive`），支持多标签 `AND`/`OR` 与排除标签（`NOT`）组合筛选；新增 SQLite 持久化的「智能视图」（`saved_views`），并可在阅读器中将任意智能视图直接选作动态 RAG 问答范围。
  - 分类新增默认 RAG 策略（`default_rag_enabled`），新导入/Zotero 同步文献自动继承；分类树右键支持递归后代的一键无损批量暂停/恢复知识库成员资格（保留已有索引）。
  - 元数据与关联卫生修复：`normalizePaperYear` 清洗异常年份、`titleZh` 中文主标题镜像与 3 处重复展示去重、`noteStore` 统一规范化 `paperId` 并启动自动迁移，修复跨库笔记关联统计漂移。
- **Markdown 表格稳健粘贴（Phase 2）**：
  - 升级共享 Markdown → Tiptap 解析器容错多行续行表格，并在笔记编辑器接入桌面粘贴拦截器（`markdownPaste.ts`），直接粘贴复杂学术 Markdown 表格不再碎裂为纯文本。
- **作者单位/ROR、机构视角知识图谱与热刷新（Phase 3）**：
  - 补齐 `authors.ror_id` 与 `author_aliases` 存储、OpenAlex/元数据逐作者合并及批量补全命令；抽出共享 `authorIdentity.cjs` 统一确定性姓名归一与常见姓氏防误合并守卫。
  - 知识图谱新增「机构视角」（`perspective: 'institution'`），支持聚合展示课题组/机构节点与跨机构合作关系，并接入 `graph` 外部写热刷新。
- **MCP 44 工具升级、QA 验真锚点与配套 Skills 进化（Phase 1, 3 & 4）**：
  - MCP 服务扩充至 **44 个工具（27 只读 / 17 写入）**、**4 个 Resources** 与 **7 个内置 Prompts**：新增 `set_papers_rag_enabled`、`batch_update_papers`、`get_library_graph_summary`、`list_graph_relations`、`manage_graph_relation` 及第 7 个 Prompt `paperquay_lineage_graph`；增强 `search_papers`（上限 200、多标签 AND/OR/NOT、`tier`、`itemType`、`missingFields`）与 `update_paper`（增量 `addTags`/`removeTags`、`tier`）。
  - `create_note` 支持带真源校验的 `anchors[]`（MinerU `blockId` 强制验真，伪造 ID 返回 `INVALID_ANCHOR_BLOCK`；纯 PDF 支持页级降级）与 `fromQaSessionId`/`qaMessageIds` 一键蒸馏；`list_qa_sessions` 支持 `minMessageCount` / `undistilledOnly` 与蒸馏状态追踪。
  - 同步升级 `paperquay-library-manage`、`paperquay-notes` 与 `paperquay-research-workflow`（新增 3 份参考包与第 7 条 `lineage-graph` 路由）。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证与待完成桌面验收项

- **已完成自动化验证**：
  - `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
  - `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
  - `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v{{VERSION}}` 文档/打包一致）、本机 `npm run mcp:doctor` 与 `npm run skills:check`：通过。
  - `npm test`：2,324 项回归（2,312 通过、0 失败、12 项 opt-in 跳过）。
  - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。
- **待安装新版后人工复核的桌面端交互项**（使用隔离 `--user-data-dir` 或升级覆盖安装后验收）：
  - 在文献库中创建包含 `tier` + 多标签 AND/NOT 条件的智能视图，切换视图并打开阅读器问答范围弹窗确认可按智能视图动态选定 RAG 范围；右键分类测试「将本分类及子分类移出/加入知识库」与默认 RAG 开关。
  - 在笔记编辑器直接粘贴含多行单元格与公式的学术 Markdown 表格，确认一次渲染为 Tiptap 表格并可正常编辑保存。
  - 在知识图谱切换至「机构视角」，验证机构节点聚合、侧栏详情与通过 MCP `manage_graph_relation` 写入自定义关系边后的桌面热刷新。
  - 通过外部 Agent 调用 `list_qa_sessions(undistilledOnly: true)` → `create_note(fromQaSessionId, anchors)`，回到笔记工作区确认生成的摘录锚点卡可点击跳回原 PDF / 结构块位置。
