# 质量分档与 RAG 净度治理 SOP

当用户要求对 PaperQuay 文库执行批量分档、标签体系梳理、缺字段体检或 RAG 知识库去噪时，严格按以下四步执行。

## 第一步：全库盘点（只读）

1. 调用 `get_library_overview` 与 `list_categories`，掌握总篇数、未分类篇数、已排除 RAG 篇数（`ragDisabledPapers`）、各分类 `defaultRagEnabled` 策略与高频标签。
2. 调用 `search_papers`（设 `limit: 200` 并按 `nextOffset` 翻页）完成结构化摸底：
   - 按 `itemType` 识别教材/专著（`book`）、章节（`bookSection`）、报告/标准（`report`）、学位论文（`thesis`）与期刊/会议论文；
   - 按 `missingFields`（如 `doi`、`year`、`publication`、`affiliation`、`category`）筛出需要补全元数据的存量条目；
   - 记录每篇的 `updatedAt`、`tags`、`categoryIds`、`referenceCount` 与 `ragEnabled`。

## 第二步：半自动分档启发式与豁免规则

基于盘点结果生成候选分档与 RAG 成员建议，遵守以下原则：

1. **体裁默认规则**：
   - 教材、大部头专著、手册标准、样刊或纯历史背景资料，默认建议移出 RAG（`ragEnabled: false`）以防长文本稀释检索排序，并建议将其所在存档分类通过 `manage_category` 设为 `defaultRagEnabled: false`；
   - 核心期刊/顶级会议/直接支撑当前研究的学位论文与技术报告，默认保留在 RAG（`ragEnabled: true`）。
2. **库内引文枢纽豁免**：
   - 对非顶刊或早期报告，若经 `get_paper_graph_neighbors` 或 `list_paper_references` 发现其被库内多篇核心论文共同引用，必须**豁免降档与移出 RAG**，并在建议表中明确标注豁免理由。
3. **增量标签口径**：
   - 使用前缀化标签（如 `题:<主题>`、`组:<课题组>`、`法:<方法>`）组织多维筛选；修改标签优先用 `addTags` / `removeTags`，禁止整数组覆盖误删用户已有标签。

## 第三步：预览与用户拍板门禁（写前必经）

写入前必须先向用户呈现结构化建议清单，等待明确确认：

- 分档汇总表（各档篇数、拟移出/恢复 RAG 篇数）；
- 拟移出 RAG 的完整清单及原因（注明该操作为无损暂停、保留已有向量索引与笔记，可随时恢复）；
- 枢纽豁免条目与待用户人工拍板的边界条目；
- 若需调整分类 `defaultRagEnabled` 策略，单独列出目标分类（说明仅影响后续新导入，不自动切换已有文献）。

未经用户确认，不得执行任何写入工具。

## 第四步：批量闭环与回读核验

取得确认后执行最小批次写入并回读核验：

1. 元数据与标签变更：使用 `batch_update_papers`（每批最多 200 篇，单事务原子提交；并行写时每项携带 `expectedUpdatedAt`）。若某批返回 `PAPER_CONFLICT`，重新读取冲突条目版本并确认后再重试。
2. RAG 成员批量切换：使用 `set_papers_rag_enabled`（或合并在 `batch_update_papers` 的 `patch` 中），每批最多 200 篇。
3. 分类默认策略：按需调用 `manage_category`（`action: "update"`, `defaultRagEnabled`）。
4. 写后回读：再次调用 `get_library_overview` 与 `search_papers` 核对前后 RAG 启用/暂停篇数变化，逐项汇报成功篇数、跳过项与冲突/失败项。
