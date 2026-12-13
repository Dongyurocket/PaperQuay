# PaperQuay v{{VERSION}}

本版本将 **「移出知识库」改为无损暂停检索并保留已有 RAG 索引，重新「加入知识库」即刻恢复检索，同时在文献详情页提供带二次确认的手动「清除索引」入口**。

## 核心更新

- **移出知识库保留 RAG 索引，重新加入即刻恢复**：
  - 桌面端 `library_set_rag_membership` 与 MCP `update_paper({ ragEnabled: false })` 均改为仅更新 `papers.rag_enabled = 0` 并保留已有 `rag_chunks` / `rag_indexes` / `rag_document_vectors`，不再物理删除索引，并停用启动时自动清理已排除索引的对账任务；重新加入知识库后已有索引即刻恢复可检索（若期间更换模型或抽取器，将自然识别为「待更新」）。
  - 继续保留按 `paperId` 串行的锁与写命令拦截（移出期间仍拒绝后台自动索引写入）；删除文献记录时仍正常清理该文献的 RAG 索引。
- **单篇与批量直接切换，无多余确认弹窗**：
  - 移除文献列表行菜单、批量工具栏、详情页状态条与更多菜单中「移出知识库」的破坏性确认框与危险色调，改为点击直接切换，状态栏提示已保留或已恢复索引。
- **详情页保留手动「清除索引」入口**：
  - 新增 `library_clear_paper_rag_index` IPC 与详情页「本地知识库」面板「清除索引」按钮（有已存索引记录时显示，含已移出态），点击弹出危险确认对话框，手动释放磁盘空间而不影响 PDF、MinerU 解析缓存、笔记及成员开关状态。
- **全链路排除文献过滤收口**：
  - 补齐桌面知识图谱 `related_by_embedding` 语义边过滤、图谱与侧边栏问答工具箱 `rag_document_vectors` 活跃模型选择隔离、MCP `get_library_overview` 统计与 `pickVectorDimension` 排除过滤、`get_paper_brief` 排除态与保留索引元数据、以及 `get_paper_outline` RAG 回退和 `getChunkContext` 排除校验。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证与待完成桌面验收项

- **已完成自动化验证**：
  - `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
  - `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
  - `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；39 工具与 `v{{VERSION}}` 文档/打包一致）与 `npm run skills:check`：通过。
  - `npm test`：2,298 项回归（2,286 通过、0 失败、12 项 opt-in 跳过）。
  - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。
- **待安装新版后人工复核的桌面端交互项**（使用隔离 `--user-data-dir` 或升级覆盖安装后验收）：
  - 对已索引文献点击单篇/批量「移出知识库」确认无确认框、立即切换为「已排除」，且在全库问答、知识图谱语义边及 MCP 检索中不出现；再点「加入知识库」确认无需重建即恢复「已索引」并重新可检。
  - 在详情页「本地知识库」面板查看保留的索引来源表，点击「清除索引」确认弹出危险确认框，确认后仅清除该篇索引且保留 PDF、MinerU 缓存、笔记与成员开关状态。
