# 批量建索引、MinerU 解析与后台作业参考

覆盖 RAG 索引诊断、全库/批量建索引、清理索引、分类 RAG 开关、MinerU 解析触发与状态校准，以及异步作业跟踪取消。有终端时优先用 `index`、`mineru`、`job` 命令组 CLI（配合 `--json` / `--jsonl` 流式进度、`--async` 跨进程持久化作业与 `SIGINT` 优雅取消）。

## 1. 精确边界（严禁混淆）

- **`import_pdfs`（导入边界）**：仅负责拷贝/登记 PDF 与写入元数据（`pq paper import <pdfPath> --json`），**不会**自动触发 MinerU 解析或 RAG 建索引。未传 `ragEnabled` 时继承目标分类的 `defaultRagEnabled`；导入后如需正文检索，须另行调用 `index_papers`（或 `trigger_mineru_parse` 并设 `autoIndex`）。
- **`ragEnabled`（无损成员开关边界）**：`update_paper`、`set_papers_rag_enabled`、`batch_update_papers` 与 `set_category_rag_enabled` 仅无损切换文献是否参与 RAG 检索。关闭时保留已有分块、向量、PDF、MinerU 缓存与笔记；重新打开时立即恢复已有索引，但对从未建过索引的文献不会自动触发向量化。
- **附件写工具 `rebuild` 边界**：附件变更工具默认 `rebuild: false`。无头 MCP / CLI 已注入 `pdfRebuildRunner`，传 `rebuild: true` 且文献启用 RAG 时会在提交后受跨进程租约保护执行重建；若执行器不可用则返回 `rebuild.status: "not-started"`（`REBUILD_RUNNER_UNAVAILABLE`）并保持 `sourcePaused: true`，绝不虚报成功。

## 2. 工具分工与参数语义

### 只读工具（盘点与作业查询）

- `list_rag_index_statuses`（CLI：`pq index status --json`）：按 `paperIds`、`categoryId`、`status`（`none` / `lexical-only` / `pending` / `ready` / `stale` / `failed` / `excluded` / `paused` / `ambiguous`）、`mineruStatus`（`parsed` / `missing` / `unknown`）、`ragEnabled` 与 `cursor`/`limit` 分页盘点全库索引状态，并返回无敏三布尔运行就绪态（`configured`、`supported`、`migrationRequired`）。
- `preview_batch_index_papers`（CLI：`pq index preview --selection-mode missing --json`）：**可选只读预估**（非强制门禁），在执行前估算候选文献数、跳过原因、预估分块数与解析后的 `resolvedIndexMode`（对应 `index_papers`）。
- `get_index_job_status`（CLI：`pq job status <jobId> --json` / `pq job status --json`；脱敏日志尾部：`pq job logs <jobId> --tail 50 --json`）：按 `jobId` 查看跨进程持久化异步索引/MinerU 解析/长文档概览作业的实时进度（`total`/`queued`/`running`/`succeeded`/`skipped`/`failed`/`cancelled` 与 `perPaperResults`），或省略 `jobId` 按 `kind`/`phase`/`limit` 列出近期作业。

### 写入工具（Class A / Class B）

- `index_papers`（Class A · CLI：`pq index run --all --index-mode auto --jsonl` 或后台分离 `pq index run --all --index-mode auto --async --json`）：为单篇、多篇、指定分类或全库（`all: true`，无 50 篇上限）建立或刷新 RAG 全文索引。
  - `indexMode`（默认 `"auto"`）：`"auto"` 对齐桌面端两阶段流水线——已配可用 Embedding 时完整执行 Phase 1 FTS5 词法落盘 + Phase 2 向量嵌入；未配或密钥需迁移时返回明确诊断而不静默降级。显式传 `"lexical"` 零费用仅建 FTS5 词法索引；传 `"hybrid"` 强约束必须完成向量嵌入。
  - `selectionMode`：`missing` / `missing-or-stale` / `lexical-only` / `failed` / `all`；`sourcePreference`：`mineru-preferred` / `mineru-markdown` / `pdf-text` / `hybrid`。
  - `enableBeforeIndex: true`：自动为目标文献打开 `ragEnabled` 后建索引；`resumePaused: true`：解除暂停来源后建索引（多原文 `ambiguous` 仍跳过，须先用 `set_primary_pdf` 核定）。
  - 长批次分页与异步：同步调用受 `timeBudgetMs`（默认 45000 ms）控制并返回 `nextCursor` 续跑；大批量建议传 `--async`（落盘 SQLite + detached 子进程，父进程返回 `jobId` 后即退出）或直跑 `--jsonl` 流式输出。
- `clear_paper_rag_indexes`（Class A · CLI：`pq index clear <paperId> --json`）：仅清除指定 `paperIds` 的 RAG 分块与向量（可选 `sourceType`: `all`/`mineru-markdown`/`pdf-text`），保留 `ragEnabled` 标记、PDF 附件、MinerU 缓存与笔记索引。
- `set_category_rag_enabled`（Class B · CLI：`pq category rag --category-id <categoryId> --rag-enabled true --json`）：在单事务内无损切换非系统分类及其全部后代分类文献的 `ragEnabled` 状态，保留已有索引并返回 `sharedPaperCount`。
- `trigger_mineru_parse`（Class A · CLI：`pq mineru parse --all --auto-index auto --jsonl` 或 `pq mineru parse <paperId> --async --json`）：触发单篇、多篇、分类或全库（`all: true`）MinerU 解析。仅使用桌面端受信任端点与凭证，严禁自定义端点或 Token，且全链路脱敏不返回 `usedToken`。支持 `async: true`、`force`、`isOcr`、`enableFormula`、`enableTable`、`language`、`modelVersion`，以及解析后可选联动 `autoIndex`（`"none"` / `"auto"` / `"lexical"` / `"hybrid"`）。
- `calibrate_mineru_status`（Class A · CLI：`pq mineru calibrate --json`）：纯本地磁盘扫描 MinerU 缓存目录，幂等校准 `library.sqlite` 中的 `paper_processing_status`（零网络请求）。
- `cancel_index_job`（Class A · CLI：`pq job cancel <jobId> --json`）：通过跨进程取消标志与 `AbortController` 中止运行中的异步作业，保留已完成文献结果并释放跨进程租约。

## 3. 推荐执行流程

1. 先执行 `pq doctor runtime --json`（`inspect_runtime_diagnostics`）或 `pq index status --json`（`list_rag_index_statuses`）核对 Embedding / MinerU 就绪状态与缺失索引范围。
2. 若本地已有 MinerU 缓存但状态陈旧，先执行 `pq mineru calibrate --json`（`calibrate_mineru_status`）纯本地校准；确需云端/自建解析再执行 `pq mineru parse <paperId> --auto-index auto --jsonl`（`trigger_mineru_parse`）。
3. 批量建索引直接执行 `pq index run --all --index-mode auto --jsonl`（或 `--async` 后台运行；MCP 调 `index_papers`）；如需先看预估再调 `pq index preview --selection-mode missing --json`（`preview_batch_index_papers`）。
4. 异步任务用 `pq job status <jobId> --json`（`get_index_job_status`）与 `pq job logs <jobId> --tail 50 --json` 跟踪，必要时用 `pq job cancel <jobId> --json`（`cancel_index_job`）安全中止；完成后回读 `pq index status --json` 核验终态计数。
