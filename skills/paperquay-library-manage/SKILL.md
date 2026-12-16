---
name: paperquay-library-manage
description: 当用户要将 PDF 导入 PaperQuay、修改文献元数据或分类、批量分档与治理 RAG 净度、管理译版附件或删除文献时使用。仅负责本地文库；Zotero 导入交给 paperquay-zotero-sync，正文检索交给 paperquay-knowledge-search。
---

# PaperQuay 文库管理

通过已配置 MCP 操作，参数以 `tools/list` 为准。当前会话没有 `paperquay` 工具时说明接入缺失；不得用临时脚本绕过权限。先读取目标、分类及版本，再预览变更，最后回读核验。`aiSummary` 仅用于导航，不是精确证据。

默认分工边界：**Zotero 负责全量学科归档，PaperQuay 负责工作台质量分层与 RAG 净度**。

## 能力与流程

- 查询盘点：`get_library_overview`、`list_categories`、`search_papers`（支持 `itemType`、`tags`/`tagMatchMode`/`excludeTags`、`missingFields`、`ragEnabled` 与 `limit` 最高 200）、`get_paper_details`。
- 导入与归类：`import_pdfs`、`set_paper_categories`、`manage_category`（含 `defaultRagEnabled` 分类默认入库策略）。
- 元数据与批量治理：`update_paper`（支持 `addTags`/`removeTags` 增量改标签）、`batch_update_papers`（单批最多 200 篇原子事务）、`set_papers_rag_enabled`（批量无损移出/恢复知识库参与，保留已有索引）。
- 译版管理：`attach_translated_pdf`、`remove_translated_pdf`。
- PDF 文件名正则化与规范化：先调用只读 `preview_pdf_filename_normalization` 预览原版与译版 PDF 的目标文件名、跳过/阻塞项并取得 `planHash`，经确认后再用 `normalize_pdf_filenames` 执行或按 `rollbackOperationId` 撤销。外部非受管路径与共享物理路径默认跳过不改名。
- 删除文献：先 `preview_delete_papers` 呈现影响并取得明确确认，再用有效 `previewVersion` 调用 `delete_papers`。
- 质量分档与 RAG 净度治理：按需读取 `references/tiering-and-rag-hygiene.md` 执行四步标准流程。
- 写后回读，逐项报告成功、跳过和失败。

## 安全边界

- `manage_category` 的 `create`、`rename`、`move`、`update` 用于分类维护；只有 `delete` 具破坏性。删除前展示级联影响并取得二次明确确认；应用运行时须携带目标 `expectedUpdatedAt` 与所有后代的 `expectedCategoryVersions`。分类删除只解除文献分类，不删除文献。
- `set_papers_rag_enabled` 与 `batch_update_papers` 中的 `ragEnabled` 均为**无损开关**（保留已有向量索引、PDF、MinerU 缓存与笔记），切勿将其误述为删除索引。
- 应用运行中默认拒绝写入。受检并行写须满足工具要求的版本令牌；`PAPERQUAY_MCP_WRITE=off` 和待恢复备份状态不可覆盖。不要为减少步骤开启并行写。
