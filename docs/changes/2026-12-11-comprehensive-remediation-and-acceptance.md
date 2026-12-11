# PaperQuay v0.6.2 综合缺陷修复、架构提升与 Windows 打包版实机验收报告

- 日期：2026-12-11
- 对应计划：[2026-12-11-comprehensive-remediation-and-elevation-plan.md](../plans/2026-12-11-comprehensive-remediation-and-elevation-plan.md)
- 代码基线：`main` `fab765a`（`package.json` 版本 `0.6.2`）
- 治理完成度：**6 个批次、44 / 44 项全部收口**（含 8 项关键设计决策 `D1–D8`）
- 实机验收证据：[acceptance-results.json](../assets/audit-2026-12-11/acceptance-results.json) 与同目录脱敏截图

---

## 1. 六批次治理总览（44 / 44）

| 批次 | 覆盖编号 | 核心交付与根因治理 | 独立只读复核 |
| --- | --- | --- | --- |
| **Batch 1**（P0 止血） | `A1, A2, B1, C1, C2, C3`（6 项） | 收窄 `pathPolicy` 移除通用 `dataDir` 写根并封堵 `restore-summary.json` 删目录链路；Notes Vault 接入 `pathPolicy`、防路径穿越、修 `2^N` 冲突风暴并加互斥锁；补传 `allowedPaperIds` 修复自适应 QA `selected` 模式；新增 `paperIdentity.cjs` 双兼容 `native-library:` 前缀；统一 MCP `parse-edits` 哈希键为 `cacheDir`；`paperquay-mcp` 优雅等待在途请求/Worker 退出并禁用误删桌面活跃 RAG staging | 已通过 |
| **Batch 2**（v0.6.x 核心回归） | `B2, B3, B4, B5`（4 项） | 修复 `draft_text_to_step` 缓冲与 Tab 检索态按会话/消息隔离；修复 `qaAgenticLoop` 收尾轮越界/空 tool call 吞回答与双协议 `tool_calls` 合并；为 500k 选区建立 Embedding/QA/翻译/预览/`localStorage` 独立护栏（D3）；Map-Reduce 补取消 IPC、消除并发僵尸请求与双击重存 | 已通过 |
| **Batch 3**（阅读器性能 · 解析/RAG · 主进程加固） | `A3, A4, A5, A6, D1, D2, D3, D4, D5`（9 项） | `zoteroCommands` `await` 后授权；ZIP 解压真实字节上限 + 远程下载防 SSRF；RetainPDF `spawn` `error` 监听与并发锁；统一路径校验；`BlockViewer` `WeakMap` 缓存恢复 `memo`、修拖拽选区卡死与 `parseQuality` 分配；Local RAG 中止不再误写 60s 冷却、`ragWorker` 串行队列、`ragSearch` 排除短路；修 `tableTranslation` MathML `<msup>`/`<msub>` 损坏公式；修 PDF.js 计数条刷新、`page.cleanup()`/Canvas 释放与旋转几何；云端解析补 `documentOpenGenerationRef` 守卫与 MinerU 重解析回滚备份 | 已通过 |
| **Batch 4**（MCP 契约 · 并发 · CI 门禁） | `C4, C5, C6, C7, C8, C9, F4`（7 项） | 共享 `mineruBlockAdapter.cjs` 修复 v1/v2/`middle.json` 与 `chart`/表格解析；消除 `list_categories`/`get_paper_graph_neighbors` 伪只读写盘并使写路径遵守 `PAPERQUAY_MCP_EMBEDDING=off`；对齐多译版 `language`/`attachmentId`/`deletedFile`；修复 Zotero/导入/删分类/译版 TOCTOU 与桌面 `externalWriteWatcher` 缓存失效；对齐图谱/参考文献归一化与 JSON-RPC 2.0/Schema 校验；修复 `sync-mcp-config --env-free` 死路径与 `mcp-doctor` 存在性校验；治本 `noteVaultPerf` 抖动、移除 `mcpContract` skip 并在 CI 接入 `mcp:doctor --ci` 与无头冒烟 | 已通过 |
| **Batch 5**（四工作区 UX · 对比度 · A11y/i18n） | `E1, E2, E3, E4, E5, E6, E7, E8`（8 项） | 修复 `appSettingsCache` 密钥保存后缓存回退旧值并收敛为单设置窗口（D4）；修复 `noteStore.updateNote` 冻结 `wordCount` 与 `notes_fts` 失同步；修复笔记工具栏漏 `anchors`、中文斜杠检索、删笔记确认与 `[[` 截断；修复图谱 `pending`/`excluded` 筛选与无改动保存锁死；修复文库状态栏与排除 RAG 确认；浅色语义字色令牌全量升至 WCAG AA `>= 4.5:1` 并清零 `bg-white/*` 逃逸（D5）；补齐双译版弹窗/图谱/QA ARIA 与双语、全局 IME 守卫与 `Dialog` 焦点陷阱 | 已通过 |
| **Batch 6**（架构拆分 · 清债 · 终验收口） | `A7, B6, C10, D6, D7, F1, F2, F3, F5, F6`（10 项） | `localPdfProtocol` 416/`URIError` + `HtmlAnswerFrame` 净化与清理；`qaSessionStore` 边界修复（含桌面与 MCP 原子级联清理 QA 会话）与自适应 QA Batch 4（透传 `supportsVision`、图块视觉/笔记批注检索/图谱邻居只读工具 + 18-query 离线评测）；`citationFormat` 与 `bibtex.ts` 显式键碰撞/CSL/`search_notes(auto)`/`yearTo`/`sync-skills` 递归哈希；统一 SQLite `busy_timeout: 5000`、事务内 `compactVectorTable`、保留快照 `user_version`；消除轻量命令全库 `store.load()`、异步化探测、补外网超时/并发上限与清批量删共享 PDF；4 个超大 God Modules 拆解（全部 `<= 800` 行）并收敛 6 组重复工具；`electron+bin`（123/123）与 `src/shared`（19/19）100% 纳入 `checkJs`；184 条 `react-hooks/exhaustive-deps` 归零并收紧 `--max-warnings 0`；移除 `sql.js`/`sql-wasm.wasm` 与 4 个死模块、`afterPack` 缺失/损坏 `app.asar` 硬失败；落地 D7 显式「检查受解析更新影响的索引」入口并完成 Windows 打包版实机综合验收 | 已通过（独立复核发现已全修并复验） |

---

## 2. 量化指标前后对比

| 指标 | 基线（`fab765a`） | 治理后实测 |
| --- | --- | --- |
| **ESLint 门禁** | `0` error / `184` warning（`--max-warnings 206`） | **`0` error / `0` warning**（`--max-warnings 0`，无新增 `eslint-disable` 掩盖） |
| **`checkJs` 覆盖率（`electron/` + `bin/`）** | 44 / 106（41.5%），回潮 43 文件 / 344 诊断 | **123 / 123（100.0%）**，0 诊断（不含生成产物 `electron/preload.bundle.cjs`），单向棘轮锁死 |
| **`checkJs` 覆盖率（`src/shared/*.cjs`）** | 11 / 19（57.9%） | **19 / 19（100.0%）**，0 诊断 |
| **`checkJs` 覆盖率（`tests/**/*.mjs`）** | 24 / 66（36.4%） | **45 / 67（67.2%）**，0 诊断（含全部 v0.6.1 QA 测试） |
| **四大 God Modules 最大单文件行数** | `knowledgeMcpService.cjs` 4,388L、`assistantSidebarChat.tsx` 3,541L、`useReaderQa.ts` 2,651L、`utils.cjs` 1,991L | `knowledgeMcpService.cjs` 332L（11 模块，最大 738L）、`assistantSidebarChat.tsx` 737L（9 模块，最大 737L）、`useReaderQa.ts` 548L（5 模块，最大 789L）、`utils.cjs` 538L（5 模块，最大 721L），按 `wc -l` 口径**全部 `<= 800` 行** |
| **打包依赖与死代码（F5 / D8）** | 双端打包死依赖 `sql.js` + `sql-wasm.wasm`；4 个死 `src/services/*` 模块 | `sql.js` 与 `sql-wasm.wasm` 已彻底移除（打包 `mcp/node_modules` 仅含 `sqlite-vec`、`sqlite-vec-windows-x64`）；4 个死模块已删并扩展 `rendererDeadModules.test.mjs` 守卫 `src/services/` |
| **MCP 与 Skills 同步卫生** | `mcp:doctor` 10 pass / 3 warn；`skills:check` 两处失步 | `npm run mcp:doctor`：**14 pass / 0 warn / 0 fail**；`--ci`：**8 pass / 0 warn / 0 fail**；`npm run skills:check`：**5/5 双端同步** |
| **全量自动化测试** | 295 个测试文件 | `npm test` **2,176 项中 2,164 通过、0 失败、12 项 opt-in 跳过** |

---

## 3. Windows 打包产物与完整性校验（SHA-256）

构建命令：`npm run electron:build`（Electron `42.2.0` / `electron-builder 26.8.1` / `win32 x64`）

`afterPack` 校验结果：
- Electron Fuses：`EnableEmbeddedAsarIntegrityValidation` + `OnlyLoadAppFromAsar` 全部开启并核验
- `ELECTRONASAR` 完整性资源校验通过
- MCP `sqlite-vec-windows-x64/vec0.dll` 与 `bundle-manifest.json`（入口哈希、35 工具数、worker）校验通过
- PDF.js 资产：`cmaps=169`、`standard_fonts=16`、`image_decoders=3`、legacy runtime 完备
- `app.asar` 运行时依赖包：27 个（不含 `sql.js`）

| 产物 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `release/PaperQuay-0.6.2-win-x64.exe` | 112,871,864 | `da2cf03d760ad7e3879924b96f7c324258517776a04f9cea85d5cb6a877972e5` |
| `release/win-unpacked/PaperQuay.exe` | 226,572,800 | `a592fe31d6e0970dd755dc305572a5adaa75293f92d34e8300721c037cd5743b` |
| `release/win-unpacked/resources/app.asar` | 33,619,591 | `c966d210ab65c7f13a9b6bf0e22c6249de5ebcd030844f15808f19a7fdc39445` |
| `release/win-unpacked/resources/paperquay-mcp/server.cjs` | 2,529,516 | `d704a07d0ddbb00594e8912d55973db7aabf11376a59e9cdea4c1452c2737e95` |

---

## 4. 隔离目录实机验收记录（`--user-data-dir`）

- **数据隔离承诺**：全程使用仓库内 `.tmp-audit/pq-f6-accept-*` 独立临时 `--user-data-dir`，`finally` 自动清理，**零读写** `%APPDATA%\PaperQuay` 及个人同步目录。
- **环境说明**：本机受限/管理员会话下 CDP 自动化进程附加了 `--no-sandbox`（否则 Chromium OS 沙箱在 `app ready` 前触发 `0x80000003`）；渲染层 `webPreferences.sandbox: true` 与 `contextIsolation: true` 仍完整生效（实测 `window.require === undefined`、`window.process === undefined`）。

### 4.1 七大端到端实机验证项（7 / 7 PASS）

| # | 验收项 | 结果 | 关键实测证据 |
| :---: | --- | :---: | --- |
| 1 | 打包版启动与 Preload 安全桥 | **PASS** | `PaperQuay.exe` 正常启动加载 `paperquay/0.6.2 Electron/42.2.0`，`window.paperquay` 就绪，`require`/`process` 均不可见 |
| 2 | A1 安全边界与 E1 密钥即时生效 + D4 冗余缓存预检 | **PASS** | `write_text_file` 直写 `dataDir` 被 `pathPolicy` 拒绝；`app_settings_patch_secrets` 写入后 `app_settings_get_secrets` 立即读回新值无需重启；`prune_mineru_cache_orphans(dryRun)` 正常返回 |
| 3 | 中英 PDF 夹具导入与 MinerU / `parse-edits` 种子 | **PASS** | 成功导入英文与中文 CID 合成 PDF 并挂载 `content_list.json` 与 `write_parse_edits` 桌面块编辑 |
| 4 | 笔记字数动态重算（E2）与 Vault 3 连同步（A2） | **PASS** | `notes_update` 仅改 `content` 后 `wordCount` 从 `5` 自动重算为 `32` 且 `contentText` 同步更新；授权 Vault 目录连续执行 3 次 `notes_vault_sync_now` 仅生成 `1` 个 `.md` 文件（0 冲突风暴） |
| 5 | 桌面运行态 MCP 并发互通（C1–C5, C7） | **PASS** | 打包版 `resources/paperquay-mcp/server.cjs` 与运行中桌面并行启动：`tools/list` 返回 `35` 工具（`0.6.2`）；`list_categories` 零落盘通过；`get_paper_outline` 实时反映桌面 `parse-edits`；`read_paper_figure` 返回图块；无 `allowWhileAppRunning` 的并发 `create_note` 被桌面运行保护正确拒绝，显式传入 `allowWhileAppRunning: true` 且 `PAPERQUAY_MCP_EMBEDDING=off` 时零外部 Embedding 成功落库；短连接管道输入关闭后优雅回完 `2` 条响应并 `exit 0` |
| 6 | 单设置窗口（D4）与 F6/D7 解析更新刷新入口 | **PASS** | 笔记工作区按 `Ctrl+,` 直接唤起唯一设置窗口，切入「概览与问答」可见并可交互「检查受解析更新影响的索引」按钮（纯本地签名/版本比对，确认后才对受影响文献调用 Embedding；`MINERU_RAG_EXTRACTOR_VERSION` 保持 `mineru-chunks-v6`） |
| 7 | 浅/深双主题 + 中/英双语 `axe-core` WCAG 2.1 AA 扫描与目视抽检 | **PASS** | 覆盖 11 个实机视图（浅/深 × 文库/笔记/图谱/设置-RAG/阅读器 + 英文浅色文库），**0 violations / 0 serious / 0 critical / 0 未捕获渲染异常** |

### 4.2 实机验收捕获并现场闭环的真实 UI 缺陷

- 首轮打包实机 `axe-core` 扫描在浅色模式阅读器侧边问答空态捕获 5 处 `serious color-contrast` 违规（`assistantSidebarChat.tsx:588` 的快捷模板标签 `<span className="ml-1 opacity-80">` 在 `--pq-accent-soft` 上实测对比度仅 `3.98:1`，低于 AA `4.5:1`）。
- 已立即移除 `opacity-80` 恢复 `--pq-accent` 全不透明色值，重新执行 `npm run electron:build` 并复跑实机验收，11/11 视图全部归零（0 violations）。

### 4.3 脱敏实机截图归档

所有截图均已脱敏本地路径，存档于 [docs/assets/audit-2026-12-11/](../assets/audit-2026-12-11/)：
- 浅色主题：`library-light.png`、`notes-light.png`、`graph-light.png`、`settings-rag-light.png`、`reader-light.png`
- 深色主题：`library-dark.png`、`notes-dark.png`、`graph-dark.png`、`settings-rag-dark.png`、`reader-dark.png`
- 英文界面：`library-en-light.png`

---

## 5. 待用户确认的仓库卫生清理清单（F5，只读盘点、未执行删除）

严格遵守 git 操作纪律，以下 8 个历史残留 detached worktree 与 7 个已合并至 `main` 的本地分支**尚未删除**；如确认不再需要，可在授权后一键清理：

### 5.1 孤儿 detached worktree（8 个，路径已按 `~` 脱敏）
- `~/.gemini/antigravity/scratch/worktrees/118f8172aca84f647319a9ac`（`e560467`）
- `~/.gemini/antigravity/scratch/worktrees/48fa7471c504b3e464c1f96e`（`283becc`）
- `~/.gemini/antigravity/scratch/worktrees/65cf027ee4039abec90756e1`（`e560467`）
- `~/.gemini/antigravity/scratch/worktrees/a467cd033f18758b0f2e2ebf`（`aecf2f5`）
- `~/.gemini/antigravity/scratch/worktrees/a9e89d7786a926372a4192c2`（`283becc`）
- `~/.gemini/antigravity/scratch/worktrees/ccccc13bf3419ceb1892ea3c`（`283becc`）
- `~/.gemini/antigravity/scratch/worktrees/dceb77ad4c0f53bd11ef1e9c`（`283becc`）
- `~/.gemini/antigravity/scratch/worktrees/f6c15bffa4f317e5ec5a8028`（`e560467`）

### 5.2 已合并至 `main` 的本地分支（7 个）
- `feat/knowledge-graph-v2`
- `feat/mcp-contract-text-norm-and-manifest`
- `feat/mcp-zero-env-launcher-and-skills`
- `feat/mineru-math-table-fidelity`
- `feat/reader-typography-and-mineru-controls`
- `fix/mcp-notes-brief-read-chunking`
- `fix/p0-mineru-api-regex-outline`
