# 存储治理、查重合并、引文、设置与加密备份参考

覆盖文库治理工具、只读运行诊断、公开非密钥设置、安全无密钥加密备份，以及附件历史/书签/矩阵速查。有终端时优先使用 `storage`、`paper`、`view`、`settings`、`backup`、`doctor` 命令组 CLI（`--json` 输出，详情见 `paperquay-cli`）。

## 1. 两大不可逾越底线

1. **零明文密钥与防间接外泄**：
   - `inspect_runtime_diagnostics` 与 `get_app_settings` 通过独立公开投影读取，绝不读取、解密或返回任何 API Key、Token、掩码前缀或敏感本地路径，仅返回无敏三布尔 `configured`、`supported`、`migrationRequired`。
   - `update_app_settings` 仅允许修改白名单非敏感设置（带 `expectedRevision` 乐观锁），严禁写入任何 `SECRET_KEYS`、携带凭证的外部服务端点 URL（`*BaseUrl`/`*ApiUrl`/`*Endpoint`）、`qaModelPresets` 或敏感目录路径，违者拒绝并返回 `SECRET_FIELD_FORBIDDEN`。
2. **安全无密钥加密备份（绝不降级明文包）**：
   - `export_backup` 强制启用无密钥导出分支，彻底剔除所有应用密钥与旧版渲染层本地存储，仅允许输出至受管 `<dataDir>/exports/` 目录。
   - 严禁通过明文参数或命令行明文传密码，也绝不降级为无密码明文归档：
     - **CLI**：使用 `pq backup export --preset daily --password-stdin --json` 或交互终端隐藏输入密码；
     - **MCP**：必须传入受控 `credentialRef`（如 `env:PAPERQUAY_BACKUP_PASSWORD`）；缺少安全凭证引用时返回 `SECURE_CREDENTIAL_REQUIRED`，引导改用 CLI `--password-stdin` 或桌面端执行。

## 2. 治理工具清单与安全步骤

### 运行诊断与非密钥设置

- `inspect_runtime_diagnostics`（只读 · `pq doctor runtime --json`；汇总 PATH/垫片环境时用 `pq doctor --json` 或 `pq doctor env --json`）：检查 Node、SQLite、`sqlite-vec`、PDF.js（CMap/字体/解码器）、Embedding、MinerU、Rerank 与密钥存储的三布尔就绪状态。
- `get_app_settings`（只读 · `pq settings get --json`）：读取白名单非敏感配置、当前 `revision` 与三布尔 `secretStatus`（可选 `keys` 过滤）。
- `update_app_settings`（写入 Class B · `pq settings set --input-json @patch.json --json`）：传入 `patch` 与 `expectedRevision` 局部更新白名单非敏感设置，并通知桌面端热同步。

### 存储审计与安全回收

- `audit_storage`（只读 · `pq storage audit --json`）：汇总 RAG SQLite 体积、孤儿索引、单列的 `lexicalOnlyCount`（绝不误标为可回收向量）、已被 MinerU 替代的 `pdf-text` 索引、MinerU 冗余缓存、向量碎片及 `planHash`。
- `reclaim_storage`（写入 Class C · 预览 `pq storage reclaim --dry-run --all-safe --json`，确认后 `pq storage reclaim --all-safe --jsonl`）：先传 `dryRun: true` 预览受影响项并取得用户确认，再执行清理。服务端在跨进程租约内实时重算计划，拒绝活跃作业、符号链接、硬链接与越界路径；默认跳过 `ragEnabled: false` 文献（除非显式传 `includeDisabled: true`），始终保留纯词法索引。

### 重复文献查重与合并

- `find_duplicate_papers`（只读 · `pq paper duplicates --json`）：按 PDF SHA-256、归一化 DOI 或标题模糊相似度（`titleThreshold` 默认 `0.9`）分页识别重复文献簇。
- `merge_duplicate_papers`（写入 Class C · 预览 `pq paper merge --target-paper-id <targetPaperId> --source-paper-ids <sourcePaperId> --dry-run --json`）：将 `sourcePaperIds` 合并至 `targetPaperId`。写前必须先 `dryRun: true` 预览并取得确认；执行时在跨进程锁内重新校验版本、附件指纹与受管文件归属，迁移附件、笔记、QA 与图谱关系，并保证合并后仅保留唯一主原文。`deleteMergedFiles` 默认 `false`。

### 参考文献提取与缺失高引发现

- `extract_paper_references`（写入 Class A · `pq paper extract-refs --paper-id <paperId> --jsonl`）：为单篇或多篇文献提取并入库参考文献（`source` 可选 `"auto"` / `"mineru"` / `"crossref"`，支持 `force` 重提）。
- `list_missing_cited_papers`（只读 · `pq paper missing-cited --json`）：统计本地库内高频被引用但尚未导入的候选文献（可配 `minCitations`、`limit`、`offset`）。

### 保存视图与备份

- `list_saved_views`（只读 · `pq view list --json`）：列出已保存的文献筛选视图。
- `manage_saved_views`（写入 Class B · `pq view create --name "<name>" --json`）：创建、更新或删除保存视图（更新/删除携带 `expectedUpdatedAt`）。
- `estimate_backup`（只读 · `pq backup estimate --preset daily --json`）：按预设（`migration` / `daily` / `custom`）及包含开关估算备份体积与条目数。
- `export_backup`（写入 Class C · `pq backup export --preset daily --password-stdin --json`）：导出无密钥加密 `.pqbackup` 归档，默认 `verifyAfterExport: true` 落盘后验真。

### 附件历史、书签与对比矩阵速查

- **附件排查（只读）**：`list_attachment_history`（`pq attachment history <paperId> --json`）查看解绑/变更历史与哈希核验；`find_pdf_candidates`（`pq attachment candidates <paperId> --json`）只读扫描已授权本地或 Zotero 目录匹配缺失 PDF（拒路径逃逸、零触盘写入）。
- **PDF 书签与对比矩阵**：书签读写主归 `paperquay-notes`（`list_pdf_bookmarks` / `manage_pdf_bookmarks`）；文献对比矩阵维护主归 `paperquay-research-workflow`（`list_comparison_matrices` / `manage_comparison_matrix`），均受统一写护栏与外部写热刷新保护。
