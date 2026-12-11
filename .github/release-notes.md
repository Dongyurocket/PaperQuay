# PaperQuay v{{VERSION}}

本版本完成 **6 批次 / 44 项全链路综合缺陷修复、性能优化、架构拆解与工程门禁清零**（含安全边界收口、自适应多轮 QA Batch 4、Desktop ↔ MCP 一致性对齐、阅读器/RAG/四工作区 UX 与 WCAG AA 对比度治理、四大 God Modules 拆分、`checkJs` 100% 核心覆盖及 `--max-warnings 0` 收紧），并完成隔离目录 Windows 打包版综合实机验收。

## 核心更新

- **安全边界与主进程韧性（Batch 1 & 3）**：
  - 收窄 `pathPolicy` 移除通用 `dataDir` 写根并封堵 `restore-summary.json` 删目录链路；Notes Vault 接入 `pathPolicy`、防 `.paperquay-vault.json` 路径穿越、根治双向冲突 `2^N` 文件风暴并加互斥锁。
  - 修复 `zoteroCommands` 漏 `await`、`readZipWithAdm` 真实解压字节校验与远程下载 SSRF 防护、RetainPDF `spawn` `error` 监听与并发锁、`localPdfProtocol` 416/`URIError` 及 `HtmlAnswerFrame` 净化清理。
- **自适应多轮 QA Batch 4、500k 选区分流与 Map-Reduce 加固（Batch 1, 2 & 6）**：
  - 修复自适应多轮 QA「选定文献」范围失效、`draft_text_to_step` 缓冲串台、收尾轮越界与双协议 `tool_calls` 合并；为 500k 选区的 Embedding / QA / 翻译 / 预览 / `localStorage` 下游建立独立护栏；Map-Reduce 补取消 IPC 并消除僵尸请求与双击重存。
  - 落地自适应 QA Batch 4 只读工具（`read_paper_figure` 含视觉图像附件与 `supportsVision` 透传、`search_notes_and_annotations` 独立 `[N*]`/`[ANN*]` 标注、`get_paper_graph_neighbors`）；修复 `qaSessionStore` 边界问题并实现桌面与 MCP 删文同事务级联清理 QA 会话。
- **Desktop ↔ MCP 一致性、多进程并发与工具链（Batch 1, 4 & 6）**：
  - 新增共享 [paperIdentity.cjs](src/shared/paperIdentity.cjs) 与 [mineruBlockAdapter.cjs](src/shared/mineruBlockAdapter.cjs) 打通 `native-library:` 前缀、MinerU v1/v2/`middle.json` 与 `parse-edits` 哈希键；MCP 进程退出优雅等待在途请求/Worker 并禁止误删桌面活跃 RAG staging。
  - 消除 `list_categories`/`get_paper_graph_neighbors` 伪只读写盘并落实 `PAPERQUAY_MCP_EMBEDDING=off`；对齐多译版 `language`/`attachmentId`/`deletedFile`、图谱/参考文献归一化与 JSON-RPC 2.0/Schema 校验；修复 `sync-mcp-config --env-free` 与 `mcp-doctor` 存在性校验、`citationFormat`/`bibtex.ts` 显式键碰撞与 `sync-skills` 递归哈希。
- **阅读器、RAG 与后端存储性能（Batch 3 & 6）**：
  - 缓存 `BlockViewer` `renderableBlocks` 恢复 `memo`、修拖拽选区卡死；修复 Local RAG 中止误写 60s 冷却、`ragWorker` 串行队列与 `ragSearch` 排除短路；修复 MathML `<msup>`/`<msub>` 公式损坏、PDF.js 计数条刷新与 `page.cleanup()`/Canvas 释放、云端解析 `documentOpenGenerationRef` 守卫与 MinerU 重解析回滚备份。
  - 统一 SQLite `busy_timeout: 5000`、事务内 `compactVectorTable` 与快照 `user_version` 保留；消除轻量命令整库 `store.load()`、异步化 Node 探测、补外网超时/Crossref 并发上限与批量删共享 PDF 清理。
  - 保持 `MINERU_RAG_EXTRACTOR_VERSION` 为 `mineru-chunks-v6`（不静默重算），在设置页与文库批量栏新增显式「检查受解析更新影响的索引」入口（纯本地比对、二次确认后仅刷新受影响文献）。
- **四工作区 UX、WCAG AA 对比度与架构/门禁清债（Batch 5 & 6）**：
  - 修复 `appSettingsCache` 密钥保存缓存回退并收敛单设置窗口（`Ctrl+,` 统一唤起）；修复 `noteStore.updateNote` 冻结 `wordCount` 与 `notes_fts` 失同步、中文斜杠检索、删笔记确认、图谱 `pending`/`excluded` 筛选与保存锁死、文库状态栏与排除确认；浅色语义字色全量升至 WCAG AA `>= 4.5:1`（含修复阅读器快捷模板标签对比度）并清零 `bg-white/*` 逃逸，补齐全局 IME 守卫与 `Dialog` 焦点陷阱。
  - 拆分 `knowledgeMcpService.cjs`、`assistantSidebarChat.tsx`、`useReaderQa.ts`、`utils.cjs` 四大 God Modules（拆后全部 `<= 800` 行）并收敛 6 组重复工具；`electron+bin`（123/123）与 `src/shared`（19/19）100% 纳入 `checkJs`；184 条 `react-hooks/exhaustive-deps` 归零并锁死 `--max-warnings 0`；移除零调用死依赖 `sql.js`/`sql-wasm.wasm` 与 4 个死模块，`afterPack` 在 `app.asar` 缺失或损坏时硬失败。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `electron+bin` 与 `src/shared` `checkJs` + Vite 构建）：通过。
- `npm test`：2,176 项回归（2,164 通过、0 失败、12 项 opt-in 跳过）。
- `npm run mcp:doctor`（14 pass / 0 warn / 0 fail）、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail）与 `npm run skills:check`（5/5 同步）：通过。
- 隔离 `--user-data-dir` Windows 打包版实机验收：7/7 通过；浅/深双主题与中/英双语全工作区 `axe-core` WCAG 2.1 AA 扫描 0 violations、0 渲染异常（完整报告见 `docs/changes/2026-12-11-comprehensive-remediation-and-acceptance.md`）。
