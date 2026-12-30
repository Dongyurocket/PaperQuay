---
name: paperquay-zotero-sync
description: PaperQuay Zotero 同步：从本机 Zotero 查找分类、条目与关联笔记、预览差量并选择性导入 PaperQuay，导入后衔接建立全文索引。仅处理 Zotero 来源与同步；本地文库管理用 paperquay-library-manage，正文检索用 paperquay-knowledge-search。
---

# PaperQuay Zotero 同步

同步前先检查本地 Zotero 可用状态，不得默认全库导入；缺少工具时直接说明接入缺失。

## 调用入口优先级（`pq` CLI vs MCP）

- **有终端时优先使用 `pq` CLI**（如 `pq zotero collections --json`、`pq zotero search --json`、`pq zotero notes <itemKey> --json`、`pq zotero preview-sync --json`、`pq zotero sync --json`）：零 MCP Schema 开销，批量同步更稳定。
- **无终端时**通过已连接的 `paperquay` MCP 操作。

## 同步流程

1. **只读摸底**：调用 `zotero_list_collections` 浏览分类，或 `zotero_search_items` 按关键词、作者与 `collectionKey` 查找候选条目；需要核对条目在 Zotero 里的阅读摘录或背景备注时，调用只读 `zotero_list_related_notes`（按 `itemKey` 读取子笔记与关联 Markdown/文本附件笔记）。
2. **写前必检**：调用 `zotero_preview_sync`，清晰呈现 `ready`、`alreadyExists`、`missingPdf`。
3. **目标确认**：用 `list_categories` 获取目标分类 ID，向用户展示待导入清单与分类去向，取得明确确认。
4. **执行同步与回读**：确认后调用 `paperquay_sync_from_zotero`，再用 `search_papers` 或 `get_paper_details` 回读核对落地结果。

## 同步后索引衔接与完成判据

- **衔接全文索引**：`paperquay_sync_from_zotero` 仅带入 PDF 与书目元数据，不会自动构建 RAG 索引或触发 MinerU 解析。若用户希望立即对新导入文献做正文检索，明确提示并按需衔接 `paperquay-library-manage` 调用 `index_papers`（或终端执行 `pq index run --paper-ids <ids> --json`），或在桌面端完成 MinerU 解析与建索引。
- **写入护栏**：默认严格档下桌面应用运行时拒写（或按用户显式开启的自主并行写配置执行）；`PAPERQUAY_MCP_WRITE=off` 与 `BACKUP_RESTORE_PENDING` 永不可绕过。
- **完成判据**：回读核验后，按实际结果报告成功、重复（`alreadyExists`）、缺 PDF（`missingPdf`）、失败数量以及是否已触发后续索引构建。
