---
name: paperquay-library-manage
description: PaperQuay 文库写入与分类管理。用于导入本地 PDF、建立或调整分类、修改元数据、附加或移除翻译版 PDF、删除文献。只读探测为 search_papers、get_paper_details、list_categories、preview_delete_papers；写入为 import_pdfs、manage_category、set_paper_categories、update_paper、delete_papers、attach_translated_pdf、remove_translated_pdf。写前确认；删除文献或移除翻译版需要再次确认。Zotero 导入用 paperquay-zotero-sync；检索用 paperquay-knowledge-search。
---

# PaperQuay 文库管理

使用已配置的 `paperquay` MCP；入口由用户配置决定，不要擅自改。参数以 `tools/list` 和 `docs/MCP_AGENT_INTEGRATION.md` 为准。导出书目用 `export_citations`，不要手写。

## 步骤

1. 用 `search_papers`、`get_paper_details`、`list_categories` 确认目标论文与分类，并记下 `updatedAt` 作为后续版本。
2. 破坏性或批量操作前，向用户列出论文 ID、元数据或分类变更，以及文件后果，并取得确认。
3. 确认后再调用 `import_pdfs`、`manage_category`、`set_paper_categories`、`update_paper` 或 `attach_translated_pdf`。
4. 删除必须走完整流程：先 `preview_delete_papers`，把待删文献、附件、共享文件和非受管路径呈现给用户，取得第二次明确确认，再带预览返回的 `previewVersion` 调用 `delete_papers`。预览过期会整批拒绝，此时重新预览，不要强行删除。
5. `remove_translated_pdf` 同样需要单独确认，它默认删除库内翻译版副本，不删除用户的源文件。
6. 写完用 `get_paper_details` 或 `search_papers` 回读，按返回结果原样报告成功、因重复跳过和失败。

## 导入

- `import_pdfs` 的 `metadata` 按源路径精确键控；分类可用 `targetCategoryId` 或 `categoryName`（二选一，后者不存在时自动创建根分类）；`importMode` 为 `copy`（默认取文库设置）、`move` 或 `keep`，`move` 在数据库提交后才移除源文件。
- 重复导入返回 `existingPaperId`，并且不会追加目标分类；需要加分类时另外调用 `set_paper_categories`。
- 按内容哈希查重，提供元数据时也按 DOI/标题查重。导入不抓取 Crossref 参考文献。
- 报告部分失败：`errors` 里可能包含导入成功但源文件删除失败的条目，不要笼统说全部成功。

## 元数据更新

- `update_paper` 只接受白名单字段（含书目字段及 `userNote`、`aiSummary`、`citation`、`isFavorite`），未知字段报错；`authors`、`authorDetails`、`keywords`、`tags` 都是整体替换。收藏状态通过 `isFavorite` 修改，不能分配系统分类。
- `authors` 是字符串数组；`authorDetails` 每项可含 `name`、`givenName`、`familyName`、`affiliation`、`orcid`，两者同时给出时以 `authorDetails` 为准。
- `orcid` 必须匹配 `0000-0000-0000-000X` 并通过 MOD 11-2 校验位。
- `language` 是文献自身的 BCP 47 标签（如 `zh-Hans`），与翻译版 PDF 无关；空串清除。
- `citationKey` 须匹配 `^[A-Za-z0-9_:\-.]+$`，空串清除，允许重复。
- 每次更新传 `expectedUpdatedAt`（取自 `get_paper_details`）。版本过期返回 `PAPER_CONFLICT` 与当前版本，按「重新读取 → 合并意图 → 用新版本重试」处理，不要覆盖。

## 分类

- `manage_category` 的 `rename`、`move`、`delete` 在应用运行时需要 `expectedUpdatedAt`（取自 `list_categories`）；级联删除还要传覆盖全部后代分类的 `expectedCategoryVersions`，任一版本变化整批拒绝并返回 `CATEGORY_CONFLICT`。
- 删除分类只解绑文献，绝不删除文献，结果返回 `affectedCategoryCount` 与 `affectedPaperCount`。
- 系统分类（all/recent/uncategorized/favorites）不能修改、移动、删除，也不能作为父分类。
- `set_paper_categories` 全批全或无：用 `add`/`remove` 调整，或用 `replace` 整体替换（两者互斥，`replace` 不能与 `add`/`remove` 同用）；`expectedUpdatedAt` 可传单个数字或 `{paperId: updatedAt}`。

## 删除文件

- `deleteFiles` 默认 `false`。只想删部分论文的文件时用 `deleteFilePaperIds`，它必须是 `paperIds` 的子集。
- 只删除 PaperQuay 存储目录内、且未被其他记录共用的受管文件；共享或非受管文件保留并在预览中列出。
- 数据库提交成功但文件删除失败时返回 `partialFailure` 与 `fileErrors`，不要声称完全成功。

## 翻译版 PDF

- 附加或移除前先读 `get_paper_details` 拿到 `updatedAt`；`attachments` 中 `kind: "translated-pdf"` 支持多语种/多版本共存，每条附带 `id` 与 `language`（BCP 47 标签）。
- `attach_translated_pdf` 追加一条译版附件（支持可选 `language` 参数；重复内容哈希会返回 `duplicate: true` 且不重复拷贝，`replaced` 恒为 `false`）；应用运行时需传 `expectedUpdatedAt`；页数与原版不同时返回 `pageCountMismatch`，只警告、不拒绝附加，要告知用户。
- `remove_translated_pdf` 支持可选 `attachmentId` 指定要移除的译版（省略时默认移除最新一条）；应用运行时同样需传 `expectedUpdatedAt`；默认 `deleteFile: true` 删除库内受管且未被共用的副本并如实返回 `deletedFile`。

## 护栏

- 应用运行中或运行状态无法确认时，写入默认被拒。用户没有明确接受丢失更新的风险时，不要设置 `allowWhileAppRunning`。
- 传 `allowWhileAppRunning: true` 属于受检并行写：必须携带读取到的版本（`expectedUpdatedAt`、`expectedCategoryVersions` 或 `previewVersion`），版本缺失或变化会被拒绝。
- `PAPERQUAY_MCP_WRITE=off` 禁用全部写入，优先级高于 `allowWhileAppRunning`。
- 存在待应用的备份恢复（数据目录上级的 `PaperQuay-restore/pending.json`）时返回 `BACKUP_RESTORE_PENDING`，`allowWhileAppRunning` 无法覆盖，需先启动应用完成恢复。
- 先给出元数据和分类预览，再做批量修改。
