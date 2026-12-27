# PaperQuay v{{VERSION}}

## 本版本更新（v0.8.2 — 长文档 RAG 优化 Phase 0）

- **索引失败断点保留与重试加固**：长文档 Embedding 遇限流或瞬时失败时不再清空已入库分块、FTS 与向量，重试按已索引块差集续传实现零重复计费；暂存孤儿清理窗口放宽至 24 小时并延长保护带 `rebuild_error` 的任务；Embedding 重试上限提升至 5 次（指数退避至 16s，`Retry-After` 上限 30s）；`rag_chunks` 补建页码与章节复合索引。
- **结构元数据回表、多篇向量配额与公式/MCP 修复**：向量检索回表补齐 `sectionId` / `sectionPath`，多篇与全库检索加入单篇向量配额预保护以防单本长书挤占全部候选槽位；公式编号抽取支持 `(3.2.1)`、`(12.104)`、`(A.12)`、`式(B-4)` 并避免误匹配年份；修复 MCP `get_paper_outline` RAG 回退对 JSON 数组 `section_path` 的解析。
- **阅读器纯 `pdf-text` 跳页、分块缓存与摘要模型隔离**：未做 MinerU 解析的纯 `pdf-text` 文献点击引用 `[Sn]` 时自动切回阅读视图并跳转至对应 PDF 页；按 `(documentKey, sourceSignature, extractorVersion)` 缓存 `PreparedRagDocument` 消除每次 QA 提问时的主线程重复分块；全文摘要缓存键补齐 `modelKey` 避免切换模型命中旧摘要。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
