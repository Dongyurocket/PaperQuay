# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

- **修复重加入知识库后立即建索误报问题**：修复文献移出本地知识库再重新加入后，立即执行单篇或批量建索仍误报“已移出本地知识库”的缺陷；通过事件总线广播、`Reader` 全集合原地同步与索引入口优先读取 SQLite 权威源彻底消除状态滞后。
- **全栈 25 项状态同步、陈旧缓存与并发一致性修复**：
  - **前端（13 项）**：修复已打开阅读页热同步、QA 作用域缓存失效、`pageKind` 笔记防误关、7 处跨视图广播补全、智能视图与知识图谱刷新，以及删除文献触发的 `PAPER_NOT_FOUND` 竞态问题。
  - **后端与 MCP（12 项）**：QA 工具箱以 SQLite 权威源为准、`removeDocumentIndex` 按 `sourceType` 精准清理、`ragStatusCache`/`graphSnapshotCache`/附件可用性缓存失效、查重合并清索引与重排笔记、`setPapersRagEnabled` 推进 `updated_at` 补齐 ADR-0006 乐观锁、`search_papers` 对齐 `sourceBarrier`，以及移出知识库同步清理 staged rebuild。
- **回归测试与隔离实机验收**：补充 4 个回归测试文件，完成真实隔离 Electron 桌面端 4/4 实机验收（含单篇/批量重加入即建索与删文主进程 0 报错复验）。

> 验证说明：源码与打包门禁（`version:check`、`mcp:bundle`、`mcp-doctor --ci`、`release:preflight`、隔离 Electron 桌面端实机回归，以及 GitHub Actions 构建、安装/升级检查）均已纳入本次发布验证；安装版交互式真机验收可由用户安装后核对。

## English

This release applies to Windows x64.

- **Fixed Stale "Excluded from Knowledge Base" Indexing Error**: Resolved the issue where removing a paper from the local knowledge base, re-adding it, and immediately running single or batch indexing still failed with a stale exclusion error—fixed via event-bus broadcasts, in-place `Reader` collection synchronization, and reading authoritative state from SQLite at indexing entry points.
- **25 Full-Stack State Sync, Stale Cache & Concurrency Fixes**:
  - **Frontend (13 fixes)**: Hot-sync for already-open reader tabs, QA scope cache invalidation, `pageKind` note tab close protection, 7 cross-view event broadcasts, smart-view and knowledge-graph auto-refresh, and the `PAPER_NOT_FOUND` race when deleting papers.
  - **Backend & MCP (12 fixes)**: Authoritative SQLite lookup in the QA retrieval toolbox, `sourceType`-scoped cleanup in `removeDocumentIndex`, invalidation of `ragStatusCache`/`graphSnapshotCache`/attachment availability caches, index cleanup and note re-ordering during duplicate merges, `updated_at` advancement in `setPapersRagEnabled` for ADR-0006 optimistic locking, `sourceBarrier` alignment in `search_papers`, and staged-rebuild cleanup when excluding papers from the knowledge base.
- **Regression Tests & Isolated Desktop Verification**: Added 4 regression test suites and verified 4/4 real isolated Electron desktop scenarios (including immediate single/batch re-indexing after re-inclusion and zero main-process errors on paper deletion).
