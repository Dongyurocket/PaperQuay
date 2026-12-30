---
name: paperquay-library-manage
description: PaperQuay 本地文库管理：导入 PDF、批量建立 RAG 索引与触发 MinerU 解析、管理异步任务、修改文献元数据与保存视图、管理分类与 RAG 净度、存储审计回收、查重合并、参考文献提取、非密钥设置与加密备份、译版与多版本附件管理、PDF 文件名规范化及删除文献。Zotero 导入用 paperquay-zotero-sync，只读检索用 paperquay-knowledge-search，笔记维护用 paperquay-notes。
---

# PaperQuay 文库管理

默认分工：**Zotero 负责全量学科归档，PaperQuay 负责工作台质量分层、解析索引与 RAG 净度**。`aiSummary` 仅作导航。

## 调用入口优先级（`pq` CLI vs MCP）

- **有终端时优先使用 `pq` CLI**（如 `pq paper search --json`、`pq index run --all --jsonl`、`pq storage audit --json`）：与 MCP 共享同一 Operation Catalog，零工具 Schema 上下文开销、无 MCP 超时限制、支持 `--jsonl` 流式进度与 `SIGINT` 优雅取消；需桌面端运行中并行写时传 `--allow-parallel`。
- **无终端或客户端仅挂载 MCP 时**通过已连接的 `paperquay` MCP 操作；缺少工具时直接说明接入缺失，不以临时脚本直连 SQLite 绕过护栏。

标准闭环：**先读现状与版本 → 预览影响（破坏性/附件/改名/删文必经）并确认 → 最小批次写入 → 写后回读核验**。

## 核心能力与按需参考

- **盘点、元数据与视图**：只读 `get_library_overview`、`list_categories`、`search_papers`（支持 `ragIndexStatus`/`mineruStatus`/`includeProcessingStatus`）、`get_paper_details`、`list_saved_views`、`inspect_runtime_diagnostics`；写入 `update_paper`、`batch_update_papers`、`manage_saved_views`。改标签优先用 `addTags`/`removeTags` 增量修改。
- **导入与分类**：写入 `import_pdfs`（仅入库 PDF 与元数据，不自动触发解析或索引；`ragEnabled` 未传时继承目标分类 `defaultRagEnabled`）、`set_paper_categories`、`manage_category`（含 `defaultRagEnabled` 策略，仅影响后续新导入；仅 `delete` 具破坏性，级联解绑分类不删文献）、`set_category_rag_enabled`（单事务无损切换分类及后代文献 RAG 开关）。
- **RAG 净度治理**：`set_papers_rag_enabled`、`set_category_rag_enabled` 与 `batch_update_papers` 中的 `ragEnabled` 均为**无损开关**（保留向量索引、PDF、MinerU 缓存与笔记）。批量分档与去噪先读 `references/tiering-and-rag-hygiene.md`。
- **批量建索引、MinerU 解析与作业管理**：涵盖 `list_rag_index_statuses`、`preview_batch_index_papers`、`index_papers`、`clear_paper_rag_indexes`、`trigger_mineru_parse`、`calibrate_mineru_status`、`get_index_job_status`、`cancel_index_job` 及 `import_pdfs`/`ragEnabled`/`rebuild` 边界，操作前先读 `references/indexing-and-parsing.md`。
- **存储回收、查重合并、引文、设置与安全备份**：涵盖 `audit_storage`、`reclaim_storage`、`find_duplicate_papers`、`merge_duplicate_papers`、`extract_paper_references`、`list_missing_cited_papers`、`get_app_settings`、`update_app_settings`、`estimate_backup`、`export_backup` 及零密钥/加密备份底线，操作前先读 `references/governance-and-matrix.md`。
- **原文、版本、补充材料与身份**：只读 `inspect_pdf_identity`、`preview_attachment_change`、`list_attachment_history`、`find_pdf_candidates`。按确认结果执行 `attach_original_pdf`、`replace_original_pdf`、`remove_original_pdf`、`relocate_attachment`、`swap_pdf_roles`、`demote_original_pdf`、`set_primary_pdf`、`attach_version_pdf`、`update_version_pdf`、`remove_version_pdf`、`attach_supplementary_pdf`、`remove_supplementary_pdf`。互换时 `attachmentId` 指译版，无原文时 `originalAttachmentId` 传 `null`。
- **附件写入契约**：先 `get_paper_details` 核对主附件与 `updatedAt`，再调用 `preview_attachment_change` 核对 `blockedReasons`、受影响文件/定位/任务；无阻断且确认后在 10 分钟内携原参数与 `previewVersion`、`expectedUpdatedAt`、`requestId` 提交，写后回读 `get_paper_details` 核验 `primaryAttachmentId`/`sourceRevision`/`sourcePaused`/`rebuild`。默认复制、解除关联保留文件，单附件操作禁止调用 `delete_papers`。
- **译版附件与 RetainPDF 联动**：写入 `attach_translated_pdf`、`update_translated_pdf`、`replace_translated_pdf`、`remove_translated_pdf` 均须先预览。需版面保留翻译时，取原文 `storedPath` 交由 `retainpdf` MCP 完成翻译与重渲染，再用 `attach_translated_pdf` 挂回（按需传 `language` 如 `zh-CN`，双栏对照传 `variant: "sbs"`）。
- **PDF 文件名规范化**：先只读 `preview_pdf_filename_normalization` 取得 `planHash`，确认后调 `normalize_pdf_filenames` 执行或按 `rollbackOperationId` 撤销；外部非受管与共享路径默认跳过。
- **作者别名消歧**：先只读 `list_author_aliases` 审查规则与变体簇，确认后调 `manage_author_alias` 持久化或删除。
- **删除文献**：先只读 `preview_delete_papers` 展示影响并确认，再用有效 `previewVersion` 调 `delete_papers`。

## 写入红线与完成判据

1. **双写档位**：默认严格档下桌面应用运行时拒写，仅在用户明确要求时传 `allowWhileAppRunning: true` 并带齐版本令牌；仅当用户显式开启自主并行写（`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite` / `pq --allow-parallel`）时，Class A 幂等派生/追加可直跑、Class B 白名单 Patch 事务内合并、Class C 破坏性/全量替换须锁内重算前置条件。
2. **不可绕过底线**：`PAPERQUAY_MCP_WRITE=off`、`BACKUP_RESTORE_PENDING`、零明文密钥隔离（绝不读写密钥或带凭证端点 URL）与 SQLite/文件系统物理安全永不可绕过。
3. **完成判据**：写入后回读核验，逐项报告成功、跳过、冲突与失败数量。
