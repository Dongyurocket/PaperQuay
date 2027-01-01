# 质量分档与 RAG 净度治理 SOP

当用户要求对 PaperQuay 文库执行批量分档、标签体系梳理、缺字段体检或 RAG 知识库去噪时，按以下四步执行。有终端时优先使用 `pq paper search --include-processing-status --json`、`pq category rag --category-id <categoryId> --rag-enabled false --json`、`pq paper batch-update --input-json @plan.json --json` 降低上下文开销。

## 第一步：全库盘点（只读）

1. 执行 `pq library overview --json`（`get_library_overview`）与 `pq category list --json`（`list_categories`），掌握总篇数、未分类篇数、`ragDisabledPapers`、各分类 `defaultRagEnabled` 策略与高频标签。
2. 分页执行 `pq paper search --include-processing-status --limit 100 --json`（`search_papers`，按 `nextOffset` 翻完，可按 `ragIndexStatus`、`mineruStatus` 筛选）完成结构化摸底：
   - 按 `itemType` 区分教材/专著（`book`）、章节（`bookSection`）、报告/标准（`report`）、学位论文（`thesis`）与期刊/会议论文；
   - 按 `missingFields` 筛出缺字段条目，并记录每篇的 `updatedAt`、`tags`、`categoryIds`、`referenceCount`、`ragEnabled` 与索引/解析状态。
3. 如需按索引状态统计，补充执行 `pq index status --json`（`list_rag_index_statuses`）。

## 第二步：半自动分档启发式与豁免规则

1. **体裁默认规则**：
   - 教材、大部头专著、手册标准、样刊或纯历史背景资料，默认建议移出 RAG（`ragEnabled: false`）防长文本稀释排序，并建议将其存档分类设为 `defaultRagEnabled: false`；
   - 核心期刊/顶级会议及直接支撑当前研究的学位论文与技术报告，默认保留在 RAG（`ragEnabled: true`）。
2. **库内引文枢纽豁免**：
   - 对非顶刊或早期报告，若经 `pq graph neighbors <paperId> --json`（`get_paper_graph_neighbors`）或 `pq paper references <paperId> --json`（`list_paper_references`）发现其被库内多篇核心论文共同引用，必须**豁免降档与移出 RAG**，并在建议表中标注理由。
3. **增量标签口径**：
   - 使用前缀标签（如 `题:<主题>`、`组:<课题组>`、`法:<方法>`）；通过 `addTags`/`removeTags` 增量修改，避免覆盖用户已有标签。

## 第三步：预览与用户拍板门禁（写前必经）

写前必须输出结构化建议清单并等待明确确认：

- 分档汇总表（各档篇数、拟移出/恢复 RAG 篇数）；
- 拟移出 RAG 的完整清单及原因（注明为无损暂停，保留已有向量索引与笔记）；
- 枢纽豁免条目与待用户拍板的边界条目；
- 拟按分类整体切换 RAG 状态的范围（注明 `set_category_rag_enabled` 会递归作用于后代分类并报告多分类共享篇数 `sharedPaperCount`）；
- 拟调整 `defaultRagEnabled` 的目标分类（注明仅影响后续新导入，不自动切换存量文献）。

## 第四步：批量写入与完成判据

取得确认后执行最小批次写入并回读核验：

1. 元数据与标签变更：执行 `pq paper batch-update --input-json @plan.json --jsonl`（`batch_update_papers`，单批 1–200 篇原子事务；严格档并行写时每项带 `expectedUpdatedAt`）。遇到 `PAPER_CONFLICT` 时重读冲突项版本并确认后重试。
2. RAG 成员批量切换：按文献列表执行 `pq paper set-rag --paper-ids <paperId> --rag-enabled false --json`（`set_papers_rag_enabled`，或合并在 `batch_update_papers` 中）；按分类整棵子树切换时执行 `pq category rag --category-id <categoryId> --rag-enabled false --json`（`set_category_rag_enabled`）。
3. 分类默认策略：按需执行 `pq category update --category-id <categoryId> --default-rag-enabled false --json`（`manage_category`）更新 `defaultRagEnabled`。
4. 索引补建衔接：若本次重新启用了尚未建立索引的文献，按 `references/indexing-and-parsing.md` 执行 `pq index run --all --index-mode auto --jsonl`（`index_papers`）补建全文索引。
5. **完成判据**：重跑 `pq library overview --json`（`get_library_overview`）与 `pq index status --json`（`list_rag_index_statuses`）或 `search_papers` 核对前后 RAG 启用/暂停篇数变化，逐项汇报成功、跳过与冲突/失败项。
