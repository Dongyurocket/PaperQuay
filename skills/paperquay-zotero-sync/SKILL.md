---
name: paperquay-zotero-sync
description: PaperQuay 与本地 Zotero 的选择性同步。当用户要求查看 Zotero 分类、按关键词或作者检索、预览差量后导入部分论文时使用。只读工具为 zotero_list_collections、zotero_search_items、zotero_preview_sync、list_categories；写入为 paperquay_sync_from_zotero。必须先预览并确认，不默认全库导入。
---

# PaperQuay Zotero 同步

使用已配置的 `paperquay` MCP；入口由用户配置决定，不要擅自改。写入护栏与参数以 `tools/list` 和 `docs/MCP_AGENT_INTEGRATION.md` 为准。

## 必须遵守的顺序

1. 用 `zotero_list_collections` 查看分类，或用 `zotero_search_items` 定位条目（可按 `collectionKey` 限定，`limit` 上限 200）。
2. 每次写入前调用 `zotero_preview_sync`。
3. 把 `ready`、`alreadyExists`、`missingPdf` 三组分开呈现给用户。
4. 取得用户对所选 ready 条目或分类的明确确认，同时确认目标分类：用 `list_categories` 取 `targetCategoryId`；导入整个 Zotero 分类时说明会按分类名新建或复用同名分类（`createCollectionCategory` 默认 `true`）。
5. 然后才调用 `paperquay_sync_from_zotero`，导入后用 `search_papers` 或 `get_paper_details` 核对结果。

## 护栏

- 用户没有明确要求时，不做全库导入。
- 应用运行中或运行状态无法确认时写入被拒，请用户先关闭 PaperQuay；不要默认设置 `allowWhileAppRunning`。
- `PAPERQUAY_MCP_WRITE=off` 禁用全部写入，优先级高于 `allowWhileAppRunning`；存在待应用的 `.pqbackup` 恢复时返回 `BACKUP_RESTORE_PENDING`，需先启动应用完成恢复。
- 按返回结果原样报告导入、重复、缺 PDF 和失败的数量。
- 同步只完成 PDF 与元数据入库；如用户要检索新文献正文，提醒先在桌面端打开完成解析与 RAG 索引。
