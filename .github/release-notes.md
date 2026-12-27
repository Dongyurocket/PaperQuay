# PaperQuay v{{VERSION}}

## 本版本更新（v0.9.0 — 长文档 RAG 优化 Phase 1）

- **两阶段渐进式索引（秒级可搜 + 当前章优先回填）**：导入或索引长文档时，Phase 1 先将分块与 FTS5 词法索引落盘（`lexical_ready_at`），1–3 秒内即可进行关键词检索、读页与上下文定位；Phase 2 按当前阅读页所在章节优先、其余章节后台并发回填全精度 `float32` 向量，并通过 `content_hash` 自动复用未变更分块的既有向量；暂存重建切换改为 200 块分批提交以降低 WAL 锁阻塞。
- **Provider 感知并发嵌入、AIMD 429 自适应降速与跨 IPC 真取消**：按端点/模型自动适配批大小与 Token 上限（OpenAI / SiliconFlow / DashScope / 通用端点），默认并发 `3`（可配上限 `6`），遇 HTTP 429 自动 AIMD 降速退避至 `1` 并渐进恢复；取消索引时经 `ai_cancel_embedding` 立即中止主进程在途 HTTP 请求与重试定时器。
- **主进程流式大 PDF 解析（突破 64 MiB 上限）**：复用内置 `loadPdfJs()` 与 `PDFDataRangeTransport` 分片读取，新增 `pdf_extract_text_pages`、`pdf_extract_outline` 与 `pdf_health_probe` 三个严格校验 IPC 命令，支持最高 512 MiB PDF 的健康探测与 `pdf-text` 流式索引。
- **MinerU 分片级断点续传与离线程解析**：Cloud 长 PDF 拆片持久化 `split_manifest.json` 断点清单，单片失败重跑跳过已完成分片；超 2 MiB 合并结果改按落盘路径与轻量摘要交付；单篇与文库索引统一复用 `mineruParseWorker.ts` 离线程解析。
- **聊天区与文库实时逐批进度 UI**：新增 `RagIndexProgressBanner` 并贯通 `QaComposerBar` 与 `PaperRagPanel`，实时展示逐批进度条、Phase 1「关键词已就绪」提示及即时取消按钮，全端 30 视图 `axe-core` 0 违规。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
