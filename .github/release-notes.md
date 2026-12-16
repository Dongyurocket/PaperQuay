# PaperQuay v{{VERSION}}

本版本正式上线 **PDF（含翻译版 PDF）文件名规范化与正则清洗全链路（Batch 1–5）**，涵盖统一双模板与安全正则引擎、受管目录原子改名与一键撤销、阅读器对照双栏无缝热同步、多入口桌面交互及 MCP 46 工具扩展。

## 核心更新

- **原版与译版 PDF 双模板规范化 + 安全正则清洗**：
  - 新增统一引擎 `pdfNamingEngine.cjs`：默认「简洁学术」预设采用原版 `{year}_{authorLast}_{title}.pdf`、译版 `{originalStem}_{language}.pdf`，支持 15 个占位符、`clean-academic` / `legacy-stable-hash` / `citation-key` 三套预设及「中文译版优先使用中文标题」，仅在同目录冲突时追加 `__<shortId8>` 后缀。
  - 内置下载噪声剥离（`1-s2.0-...`、arXiv 编号、`(1)` 副本尾缀及旧版稳定后缀残留），并开放最多 30 条有序自定义正则规则（支持指定作用范围与适用对象、静态 ReDoS 嵌套量词拦截、512 字符切片上限与目录/扩展名隔离）。
  - 结合父目录实际长度执行 Windows 240 字符路径预算裁剪（优先裁标题、严格保留年份/作者/译版语言与冲突后缀），并将规范化后的文件名同步写入 `attachment.fileName`（告别 UI 中显示 `retainpdf-<24hex>.pdf`）。
- **受管目录原子改名、文件锁隔离与一键撤销**：
  - 新增 `pdfAssetRenameExecutor.cjs`：执行前强制通过五重安全守卫，绝不触碰外链（`keep` 模式）、符号链接/Junction 逃逸、未授权目录、进行中的 RetainPDF 翻译任务以及多附件共享物理文件。
  - 采用两阶段 `.pq-rename-*.tmp.pdf` 中转安全处理 Windows NTFS 仅大小写变更与链/环状依赖；每条文件落盘后在同一 SQLite 事务中原子更新 `attachments`、`papers.updated_at`、资产治理表与 `pdf_path_aliases`（DB 异常自动磁盘补偿回滚）。
  - 遇到外部程序占用 PDF（`EBUSY`/`EPERM`/`EACCES`）时单条隔离跳过、其余文件正常完成并清晰上报失败项；支持在「PDF 存储体检」或规范化弹窗中一键撤销上次批次与崩溃残留恢复。
- **已打开阅读器与 PDF 对照双栏无缝热同步**：
  - 改名与撤销后自动按 `pathMap` 重映射 `paperHistory`（滚动位置、阅读热力图、AI 摘要键与 `pdfVariants` 变体列表），并原地热更新已打开（含后台隐藏）的阅读器标签页与 PDF 对照双栏，原版与译版保持原阅读页码零回退、零报错。
- **设置页与多入口整理闭环**：
  - 设置中心「文库与 Zotero」升级为完整命名规则面板（预设切换、占位符芯片、可折叠自定义正则、行内校验拦截与实时三样本试算）及元数据/译版语言更新后的联动策略（`off` / `prompt` / `auto`，默认非阻塞提示整理）。
  - 升级「PDF 存储体检」弹窗支持勾选执行与一键撤销，并在文库多选批量工具栏、单篇详情更多菜单及译版胶囊菜单新增「规范化文件名…」复用弹窗。
- **MCP 扩展至 46 工具（28 只读 / 18 写入）**：
  - 新增 `preview_pdf_filename_normalization`（只读预览）与 `normalize_pdf_filenames`（受控改名/回滚，支持 `planHash`、`overrideConfig`、`rollbackOperationId` 及 `allowWhileAppRunning` + `expectedPaperVersions` 乐观锁），同步更新 `paperquay-library-manage` Skill 与用户/架构文档。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证清单

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 含 `electron/`+`bin/`+`src/shared/` 100% `checkJs` 与 `tsconfig.scripts.json` + `vite@8.4.4`）：通过。
- `npm test`：2,495 项回归（2,483 通过、0 失败、12 项 opt-in 跳过）。
- `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run mcp:doctor`、`npm run skills:check` 与 `npm audit --omit=dev --audit-level=high`：全部通过（46 工具、4 Resources、7 Prompts、5 Skills 与 `v{{VERSION}}` 一致，0 高危/严重生产漏洞）。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（Electron `42.11.18`）：16 个明暗视图全部 0 违规通过。
- **Windows 桌面端实机隔离验收（独立临时 `--user-data-dir`，未触碰真实文库）**：已逐项完成全部 6 项核心场景及笔记核心回归并逐帧截图核验——乱名原版 + 3 份多语言/冲突译版规范化、ReDoS 正则拦截与合法正则落库、6 页对照双栏第 3/6 页热同步保活、Windows 外部进程文件锁（`EBUSY`）隔离、一键撤销磁盘/DB/阅读器完整回退、外链 `keep` 只读保护均通过且 0 运行时异常。
