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

1. 调用 `get_library_graph_summary`（开启枢纽、作者变体与机构分析，按需开启社区轮廓）获取全库概览：
   - 记录内部高被引奠基文献（`citationHubs.topCited`）与综述/桥接文献（`citationHubs.topCiting`）；
   - 查看机构覆盖率与跨校合著对（`institutions`）；若大多数文献缺少机构字段，提示用户在桌面端知识图谱「机构 / 课题组视角」点击「通过 OpenAlex 回填作者机构」后再重扫；
   - 结合 `get_paper_graph_neighbors` 深挖核心论文的引文与合著邻域，必要时用 `search_papers` 补齐主题范围清单。

### 2. 疑似作者变体审计（写前确认门禁）

1. 审阅 `authorVariants` 分组：优先核查共享合作者/机构（ROR）或中间名变体；对 `highAmbiguitySurname: true` 的常见姓氏缩写（如 `J. Wang`/`Y. Li`）**必须列出合作者与机构证据交由用户人工确认，严禁自动合并**。
2. 输出「作者变体审计表」与「拟建谱系标签/图谱边预览清单」，等用户确认后再写入。

### 3. 谱系标签与自定义边落库

1. **谱系标签**：调用 `batch_update_papers` 以 `addTags` 增量写入 `组:<课题组名>` 与 `题:<子方向>` 标签，避免覆盖已有标签。
2. **自定义图谱边**：
   - 先调 `list_graph_relations` 查重并获取已有边的 `updatedAt`；
   - 调用 `manage_graph_relation`（新增用 `create` / `batch_create`，改删用 `update` / `delete` 并带 `expectedUpdatedAt`）写入带证据的语义边：推荐标签 `方法继承`、`实验验证`、`同课题组`、`对比基线`、`理论奠基`，每条边的 `description` 写明具体引用、共享方法名或页码/章节依据。

### 4. 谱系索引页回链与完成判据

1. 先调 `search_notes` 查重同主题 `index` 笔记与 `overview` 总览页。
2. 新建或增量更新 `pageKind: "index"` 的谱系索引页，用 `[[双链]]` 组织课题组、时间线与方法演进，区分库内实证关系与待补缺口；更新已有笔记前先 `get_note` 并遵守 `paperquay://notes/charter` 的 `contentJson` 锚点保真与 `expectedUpdatedAt` 护栏，再调 `update_note`。
3. **完成判据**：回读核验后，汇报新增标签数、新增/更新图谱边数及谱系索引页链接。
