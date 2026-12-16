---
name: paperquay-zotero-sync
description: PaperQuay Zotero 同步：从本机 Zotero 查找分类与条目、预览差量并选择性导入 PaperQuay。仅处理 Zotero 来源与同步；本地文库管理使用 paperquay-library-manage，正文检索使用 paperquay-knowledge-search。
---

# PaperQuay Zotero 同步

通过已连接的 `paperquay` MCP 操作；缺少工具时直接说明接入缺失。同步前检查 Zotero 可用状态，不得默认全库导入。

## 同步流程

1. 调用 `zotero_list_collections` 浏览分类，或 `zotero_search_items` 按词、作者和 `collectionKey` 查找候选条目。
2. 写前必调 `zotero_preview_sync`，分别呈现 `ready`、`alreadyExists`、`missingPdf`。
3. 展示待导入条目与目标分类（通过 `list_categories` 取目标 ID），取得明确确认。
4. 确认后调用 `paperquay_sync_from_zotero`，再用 `search_papers` 或 `get_paper_details` 回读核对。

## 边界与完成判据

- 同步只带入 PDF 与元数据；若后续需要正文检索，明确提示由 PaperQuay 桌面端完成解析与索引。
- 应用运行时默认拒绝写入；`PAPERQUAY_MCP_WRITE=off` 与待恢复备份护栏不可绕过。
- **完成判据**：回读核验后，按实际结果报告成功、重复（`alreadyExists`）、缺 PDF（`missingPdf`）与失败数量。
