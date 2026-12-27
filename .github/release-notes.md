# PaperQuay v{{VERSION}}

## 本版本更新（v0.10.0 — 长文档 RAG 优化 Phase 2）

- **双列 `app_bigram_edge` FTS5 与后台无损迁移**：新增纯 JS `cjkFtsTokenizer.cjs`，将 `rag_chunks_fts` 升级为双列 `fts5(body, section_path)`（正文权重 `1.0` + 章节路径权重 `0.35`）并按分层 `AND → OR` 检索，100% 覆盖中文 2 字术语与长书后半部章节，淘汰无序 `LIKE LIMIT 120` 截断；旧库通过 `fts_norm_version` 在 WAL Writer 线程按 500 块/批异步无损重建（零 Embedding API 费用、不阻塞冷启动）。
- **分层检索重排器（Reranker）与加密配置**：新增 `electron/backend/rag/rerank.cjs` 及设置页「检索重排（Reranker）」分组，同时支持原生 `/rerank` HTTP API（SiliconFlow `Qwen3-Reranker` / DashScope `qwen3-rerank` / Cohere v2 / Jina / 自定义兼容端点，独立 `rerankApiKey` 存 `enc:v2:` 密文区）与可选零依赖 LLM Listwise 列表重排降级（仅传 `[id] 章节路径 + 前 220 字预览`，严格校验 ID 防幻觉，超时或异常无缝回退 RRF）。
- **范围检索、强 BM25 短路与重排后 1-hop 交叉引用 / Auto-Merge**：向量、FTS 与精确通道统一支持 `pageStart` / `pageEnd` / `sectionIds` / `sectionPathPrefix` 范围过滤（向量路消除长书末章稀释空窗）；单篇 RRF 融合池扩至 Top-35..40 经精排后，自动执行 1-hop `rag_chunk_xrefs` 公式/表格/图示补全（`≤4` 条 / `1,200` tok）与同子节有界 Auto-Merge（`≤1,200` tok）；强 BM25 / 精确公式信号短路跳过多余 LLM 查询改写；前端 `rag.ts` 暴露 `boundary: 'section' | 'document'` 与完整重排/补全核验元数据。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
