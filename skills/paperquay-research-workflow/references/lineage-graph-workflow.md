# 课题组与学术谱系建图流程（`lineage-graph`）

适用场景：梳理本地文献库中的核心课题组、机构合作网络、方法继承链条与奠基引文枢纽，并将已确认的谱系结构沉淀到标签、自定义图谱边和 `index` 笔记页。

对应 MCP Prompt：`paperquay_lineage_graph`。

## 必需工具

- 全局分析：`get_library_graph_summary`、`get_paper_graph_neighbors`
- 自定义图谱边：`list_graph_relations`、`manage_graph_relation`
- 元数据批量补齐：`search_papers`、`batch_update_papers`
- 谱系索引笔记：`search_notes`、`get_note`、`create_note`、`update_note`

## 四步标准流程

### 1. 枢纽、机构与社区挖掘

1. 调用 `get_library_graph_summary(topN, includeCitationHubs, includeAuthorVariants, includeInstitutions, includeIsolated)` 获取全库概览：
   - 记录内部高被引奠基文献（`citationHubs.topCited`）与综述/桥接文献（`citationHubs.topCiting`）；
   - 查看机构覆盖率与跨校合著对（`institutions`）；若绝大多数文献缺少机构字段，提示用户在桌面端知识图谱「机构 / 课题组视角」点击「通过 OpenAlex 回填作者机构」后再重扫；
   - 按需开启 `includeCommunities: true` 获取社区轮廓，并结合 `get_paper_graph_neighbors(paperId)` 深挖核心论文的引文与合著邻域。
2. 若需补齐某主题范围，配合 `search_papers(query, categoryId, tags)` 确认目标文献清单。

### 2. 疑似作者变体审计（确认门禁）

1. 审阅 `get_library_graph_summary` 返回的 `authorVariants` 分组：
   - 优先核查高置信度（共享合作者或共享机构/ROR）与中间名变体；
   - **严禁未确认合并常见姓氏缩写**（例如 `highAmbiguitySurname: true` 的 `J. Wang` / `Y. Li` 类条目必须列出合作者与机构证据交由用户人工确认）。
2. 向用户输出「作者变体审计表」与「拟建谱系标签/图谱边预览清单」，等用户确认后再进入写入阶段。

### 3. 谱系标签与自定义边结构化落库

1. **批量补齐谱系标签**：使用 `batch_update_papers(items, allowWhileAppRunning)` 以 `addTags` 增量写入 `组:<课题组名>` 与 `题:<子方向>` 标签，避免覆盖已有标签。
2. **自定义图谱边查重与写入**：
   - 先调用 `list_graph_relations(nodeId, label)` 检查既有边与 `updatedAt` 版本号，防止重复建边或覆盖手工说明；
   - 使用 `manage_graph_relation(action, relations, allowWhileAppRunning)`（`action: "batch_create"` 单次最多 100 条，或 `action: "create"`）写入带证据依据的语义边：
     - 推荐标签：`方法继承`、`实验验证`、`同课题组`、`对比基线`、`理论奠基`；
     - 每条边的 `description` 写明依据（例如具体引用关系、共享方法名或对应页码/章节）。
   - 修改或删除已有边时使用 `action: "update"` / `action: "delete"` 并携带 `expectedUpdatedAt`。

### 4. 谱系索引页与总览回链

1. 先调用 `search_notes(query)` 查重是否已有同主题 `index` 笔记与 `overview` 总览页。
2. 新建或增量更新 `pageKind: "index"` 的学术谱系索引页：
   - 用 `[[双链]]` 组织课题组、时间线与方法演进脉络，明确区分库内实证关系与待补文献缺口；
   - 若要更新已有 `overview` 或 `index` 笔记，必须先调用 `get_note(noteId)` 读取完整正文与 `updatedAt`，严守 Notes Charter 锚点保真原则（完整保留每一条 `paperquay://anchor/<id>`），再调用 `update_note`。
3. 写入完成后回读核验并向用户汇报新增标签数、新增图谱边数及谱系索引页链接。
