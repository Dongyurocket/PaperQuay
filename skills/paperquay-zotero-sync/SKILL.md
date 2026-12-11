---
name: paperquay-zotero-sync
description: 当用户要从本机 Zotero 查找条目、比较差量并选择性导入 PaperQuay 时使用。该 Skill 只管 Zotero 来源与同步；本地文献元数据和分类管理交给 paperquay-library-manage，正文检索交给 paperquay-knowledge-search。
---

# PaperQuay Zotero 同步

通过已配置的 `paperquay` MCP 操作，参数以 `tools/list` 为准。同步前检查 Zotero 可用状态；不得默认全库导入。

## 顺序

1. 用 `zotero_list_collections` 浏览分类，或 `zotero_search_items` 按词、作者和 `collectionKey` 查找。
2. 每次写入前调用 `zotero_preview_sync`，分别列出 `ready`、`alreadyExists`、`missingPdf`。
3. 展示用户选择的条目与目标分类并取得明确确认；通过 `list_categories` 取得目标 ID。
4. 确认后调用 `paperquay_sync_from_zotero`，再用 `search_papers` 或 `get_paper_details` 核对。

同步只带入 PDF 与元数据。需要正文检索时，说明须由桌面端完成解析和索引。应用运行时默认拒绝写入；全局写入关闭和待恢复备份护栏不可覆盖。按实际结果报告成功、重复、缺 PDF 与失败数量。
