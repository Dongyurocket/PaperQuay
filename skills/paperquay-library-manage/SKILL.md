---
name: paperquay-library-manage
description: 当用户要将 PDF 导入 PaperQuay、修改文献元数据或分类、管理译版附件或删除文献时使用。仅负责本地文库；Zotero 导入交给 paperquay-zotero-sync，正文检索交给 paperquay-knowledge-search。
---

# PaperQuay 文库管理

通过已配置 MCP 操作，参数以 `tools/list` 为准。当前会话没有 `paperquay` 工具时说明接入缺失；不得用临时脚本绕过权限。先读取目标、分类及版本，再预览变更，最后回读核验。`aiSummary` 仅用于导航，不是精确证据。

## 能力与流程

- 查询：`search_papers`、`get_paper_details`、`list_categories`、`get_library_overview`。
- 导入与归类：`import_pdfs`、`set_paper_categories`。
- 元数据与译版：`update_paper`、`attach_translated_pdf`、`remove_translated_pdf`。
- 删除文献：先 `preview_delete_papers` 呈现影响并取得明确确认，再用有效 `previewVersion` 调用 `delete_papers`。
- 写后回读，逐项报告成功、跳过和失败。

## 安全边界

`manage_category` 的 `create`、`rename`、`move` 用于分类管理；只有 `delete` 具破坏性。删除前展示级联影响并取得二次明确确认；应用运行时须携带目标 `expectedUpdatedAt` 与所有后代的 `expectedCategoryVersions`。分类删除只解除文献分类，不删除文献。

应用运行中默认拒绝写入。受检并行写须满足工具要求的版本令牌；`PAPERQUAY_MCP_WRITE=off` 和待恢复备份状态不可覆盖。不要为减少步骤开启并行写。
