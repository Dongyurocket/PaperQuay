# PaperQuay v{{VERSION}}

本版本是继 `v0.4.46` 之后的里程碑迭代，合入 Batch 1–4 五个批次的核心升级与底层修复，重点提升**多文献/中文 RAG 检索质量、侧边问答交互与 SQLite 持久化、知识图谱社区发现与研究联动、内置 Prompt 契约与 LLM 传输稳定性**，并将 MCP 扩展至 **35 个工具**。

## 核心更新

### 1. 知识库检索（RAG v2）与笔记混合检索
- **中文与长表分块升级（`mineru-chunks-v4`）**：修复中文断句要求空格的问题，引入 `420` token 上限保护并避开公式块内部切分；HTML 表格转为结构化 Markdown，超长表格切片自动重复表注与表头；分块附带 `[Paper: <Title> | Section: <SectionPath>]` 检索头。
- **混合检索提质**：新增中英文停用词过滤、中文重叠切分与面向双字中文/双字英文缩写/公式文献编号的 `'exact'` 有界精确通道；`vec0` 向量表改用 `cosine` 距离并采用受控过采样（`knnLimit <= 256`）与合法对预过滤；`library` 与 MCP 统一启用同页 `mineru-markdown` 优先去重与单篇多样性配额。
- **多轮追问改写与性能**：新增条件触发式轻量 Query 改写（默认开启，可在设置关闭）；`selected` 范围复用单次查询嵌入；笔记混合检索改为单次批量 KNN + `bm25` 相关性排序。

### 2. SQLite 问答会话与侧边栏交互升级
- **SQLite 主库持久化与无损迁移**：问答会话迁入主库 `qa_sessions` / `qa_messages` / `qa_search_fts`，首次打开自动从 `localStorage` 无损迁移，不再受 40 条消息与配额淘汰限制；支持跨已打开文献续聊的「跨文献全局会话」与跨会话关键词搜索；`.pqbackup` 完整备份并重映射路径与文献 ID。
- **统一 Prompt 与 `[S1]` 证据徽章**：7 类内置 Prompt 收口至 `electron/backend/prompts/`（开放翻译术语表/领域规则、QA/摘要补充指令、笔记提炼语言偏好与 `/` 快捷模板）；问答证据统一为 `[S1]`，支持悬停预览原文、跨文献新标签页跳转与 HTML 沙盒内 KaTeX MathML 点击定位。
- **高频科研体验**：支持流式思考过程折叠与计时、单轮重试/编辑/删除、代码块复制、整段导出 Markdown、存为或追加到当前笔记、`Ctrl+V` 贴图、MinerU/PDF 图表公式块「向 AI 提问此图/表/公式」、`@page/@refs/@notes/@annotations` 指令、独立浮窗位置尺寸记忆（不再卸载右侧其余面板）。

### 3. 知识图谱 v2：社区发现、语义/引用重构与研究联动
- **Louvain 主题社区与科研工作流**：接入多层次加权 Louvain 社区发现与自动命名；侧栏新增「主题社区」、多维「分面筛选」与「笔记体检」联动过滤；Inspector 邻接点/关系/共同引文一键跳转；选中社区或局部邻域可一键发起「跨文献问答」或「生成主题阅读清单笔记」。
- **向量与互引重构**：文档向量迁至 `rag_document_vectors_v2`（仅主来源按章节加权池化）；ABTT 升级自适应主成分与桥接保护，附带语义边可解释性；本地互引取消 48 条截断并修复含括号 DOI 识别，写入自动失效图谱缓存。
- **8 项图谱 Bug 清零**：修复节点 `doi`、超长自定义关系容错、超节点双击展开、图例自锁、切回刷新、Spotlight/滑块误触发 `cy.fit()`、局部 BFS 同心径向布局（深度 `1–4`）与 legacy v1 位置缓存污染。

### 4. P0 底层与传输加固
- 修复多文献问答 `usedChunkIds` 冲突覆盖与归属混乱；6 个分阶段重建 IPC 命令纳入 `ragMembership` 权限锁与严格校验；全链路透传 `maxOutputTokens` 与 `extra.temperature`；清洗孤立 UTF-16 代理项、适配推理模型参数、重构 SSE 流式读取与后台标签落盘；收窄输出后处理避免误截断学术正文。

### 5. MCP（35 工具）与 Skills
- 新增只读工具 **`get_paper_graph_neighbors`**（21 只读 + 14 写入）；仓库 `skills/` 五个配套 Skill（`paperquay-knowledge-search`、`paperquay-library-manage`、`paperquay-notes`、`paperquay-zotero-sync`、`paperquay-research-workflow`）同步覆盖全部 35 工具。

外部用户从 GitHub 安装 Skills：

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<你的 Agent skills 目录>"
```

## 安装与接入

- **应用**：从本 Release 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 安装。仅维护 Windows x64。
- **升级迁移**：首次启动或打开阅读器时自动将旧 `localStorage` 问答会话迁移到 SQLite；`mineru-chunks-v4` 与 `rag_document_vectors_v2` 按需后台升级，旧索引期间保持可用。升级前仍建议先在「设置 → 备份与迁移」导出 `.pqbackup`。
- **MCP**：安装包已内置 35 工具服务，无需单独安装 Node.js。打开「设置 → MCP 服务」，复制 Proma / Claude / Codex 配置即可；源码用户运行 `node bin/paperquay-mcp.cjs`。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run typecheck`：六套 tsconfig（含 `checkJs`）全部通过。
- `npm run build`：通过（`bundle-preload.cjs` + `typecheck` + `vite build`）。
- `npm test`：1,665 项，1,655 通过、10 跳过、0 失败。
- `npm run skills:check` / `npm run mcp:doctor`：5 个 Skills 同步通过；`mcp:doctor` 6 pass / 1 warn / 0 fail（版本 `0.5.0`、35 工具、文档计数一致；仅开发机未创建全局 `mcp.json`）。

## 已知限制

- 只发布和维护 Windows x64 安装包；Windows 安装包未代码签名。
- 本轮发布前未在打包后的桌面安装版窗口上执行逐项手工点选验收（仅完成自动化构建、类型检查、Lint、单元测试及 MCP/Skills 自检），安装后建议抽测一次阅读器问答、图谱社区联动与备份导入导出。
