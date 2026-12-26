# PaperQuay v{{VERSION}}

## 本版本修复（v0.8.1）

- **修复「MinerU 已解析」智能视图默认计数为 `0` 的根因**：将智能视图计数（`buildSavedViewCountQuery`）与文库目录/分页/全选筛选（`useLibraryCatalog` / `usePaperSelection`）统一接入 SQLite 原生 `paper_processing_status`（`mineruParsed: true`），不再依赖仅覆盖当前页或未勾选时短路为空的渲染层 `mineruPaperIds` 数组；同时在 `useSavedLibraryViews` 中监听 `mineruDiscoveryVersion`，解析状态更新后自动刷新侧边栏计数。
- **补齐回归测试**：在 `tests/libraryFilters.test.ts`、`tests/batch3LibraryFeatures.test.ts` 与 `tests/libraryQueryPolicy.test.ts` 中覆盖 SQL 原生 `mineruParsed` 过滤与空 `mineruPaperIds` 计数契约。

## 延续 v0.8.0 核心能力

- **5.0 GB 级存储治理中心（零 API 费用）**：默认单源 `mineru-preferred` 自动淘汰冗余 `pdf-text`、检索 Top-K 跨页去重、`vec0` 稀疏空洞压实与可选离线 `int8` 标量量化、`.mineru-cache` 调试/冗余产物清理与 `paper_processing_status` SQL 激活，严格保护 ADR-0003 暂停文献。
- **阅读器、文献库、笔记与图谱全栈能力**：非破坏性 SQLite PDF 批注与书签、缺失核心文献发现与安全合并、多文献对比矩阵、笔记回收站与 20 版本历史、7 格式统一引文引擎、MCP 48 工具（29 只读 / 19 写）与全端 `axe-core` 0 违规。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
