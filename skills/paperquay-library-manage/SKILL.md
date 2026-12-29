---
name: paperquay-library-manage
description: PaperQuay 本地文库管理：导入 PDF、修改文献元数据与标签、管理分类与默认入库策略、批量分档与治理 RAG 净度、管理译版附件、规范化/批量重命名 PDF 文件名或删除文献。Zotero 导入使用 paperquay-zotero-sync，只读正文检索使用 paperquay-knowledge-search。
---

# PaperQuay 文库管理

通过已连接的 `paperquay` MCP 操作；缺少工具时说明接入缺失，不以脚本绕过客户端权限。默认分工：**Zotero 负责全量学科归档，PaperQuay 负责工作台质量分层与 RAG 净度**。`aiSummary` 仅作导航。

标准闭环：**先读现状与版本 → 预览影响并取得确认 → 最小批次写入 → 写后回读核验**。

## 核心能力与安全边界

- **盘点与元数据**：`get_library_overview`、`list_categories`、`search_papers`、`get_paper_details`、`update_paper`、`batch_update_papers`。改标签优先用 `addTags`/`removeTags` 增量修改，避免整数组覆盖已有标签。
- **导入与分类**：`import_pdfs`、`set_paper_categories`、`manage_category`（含 `defaultRagEnabled` 策略，仅影响后续新导入）。`manage_category` 仅 `delete` 具破坏性——只解除文献分类、不删文献；删除前展示级联影响并取得二次确认，应用运行时须带齐目标 `expectedUpdatedAt` 与所有后代 `expectedCategoryVersions`。
- **RAG 净度治理**：`set_papers_rag_enabled` 与 `batch_update_papers` 中的 `ragEnabled` 均为**无损开关**（保留向量索引、PDF、MinerU 缓存与笔记），切勿误述为删除索引。批量分档与去噪先读 `references/tiering-and-rag-hygiene.md`。
- **原文与身份**：`inspect_pdf_identity` 仅提供本地证据。按用户选择执行 `attach_original_pdf`、`replace_original_pdf`、`remove_original_pdf`、`relocate_attachment`、`swap_pdf_roles` 或 `demote_original_pdf`。互换时 attachmentId 指译版，无原文时明确传 originalAttachmentId 为 null。
- **版本与补充材料**：`attach_version_pdf`、`update_version_pdf`、`remove_version_pdf`、`set_primary_pdf`、`attach_supplementary_pdf`、`remove_supplementary_pdf`。设置主版本会改变默认来源。
- **附件写入示例**：先用 `get_paper_details` 核对主附件。调用 `preview_attachment_change`，传入 `{paperId, action: "replace", attachmentId, sourcePath, oldDisposition: "detach", rebuild: false}`，展示受影响文件、定位与任务。遇到 blockedReasons 先解决并重新预览。确认后调用 `replace_original_pdf`，传入 `{paperId, attachmentId, sourcePath, oldDisposition: "detach", rebuild: false, previewVersion, expectedUpdatedAt, requestId}`，10 分钟内使用原预览版本，完全相同的重试沿用请求键。回读 `get_paper_details` 核对 primaryAttachmentId、sourceRevision、sourcePaused 与角色，报告清理警告。默认复制、解除关联保留文件，物理删除需明确指定并确认。单附件操作禁止调用 `delete_papers`。
- **译版附件**：`attach_translated_pdf`、`update_translated_pdf`、`replace_translated_pdf`、`remove_translated_pdf`，均先预览，移除明确传 attachmentId 和 deleteFile。需要版面保留全文翻译时，先用 `get_paper_details` 获取原文 `storedPath`，再交由 `retainpdf` MCP 服务（RetainPDF v5.2.0+）执行翻译、页级预览、原地重渲染与下载（PaperQuay MCP 不重复封装 PDF 翻译工具）；完成后用 `attach_translated_pdf` 挂回文库（按需传 `language` 如 `zh-CN`、双栏对照版传 `variant: "sbs"`，应用运行时带齐 `expectedUpdatedAt`）。
- **PDF 文件名规范化**：先只读调用 `preview_pdf_filename_normalization` 预览原/译版目标名与跳过/阻塞项并取得 `planHash`，经确认后再用 `normalize_pdf_filenames` 执行或按 `rollbackOperationId` 撤销。外部非受管路径与共享物理路径默认跳过。
- **作者别名消歧**：先用 `list_author_aliases` 审查已存规则与疑似同名变体簇（含东亚连写/连字符变体、论文数、机构与 ORCID），经人工确认后再用 `manage_author_alias`（`upsert`/`delete`）持久化或移除归并规则。
- **删除文献**：先 `preview_delete_papers` 呈现影响并取得确认，再用有效 `previewVersion` 调用 `delete_papers`。

## 写入红线与完成判据

1. 应用运行中默认拒绝写入；受检并行写仅在用户明确要求时开启并带齐版本令牌，不得为省步骤自行开启。`PAPERQUAY_MCP_WRITE=off` 与待恢复备份状态不可绕过。
2. 写入完成后回读核验，逐项报告成功、跳过和冲突/失败数量。
