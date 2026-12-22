# PaperQuay v{{VERSION}}

## RetainPDF v5.0.8–v5.2.0 对齐与修复

- **探针与冷启动稳定性**：拆分 `/health`（`1500ms`）与 `/api/v1/capabilities`（`8000ms` + 30 秒缓存）超时，区分 404/405 简易服务与冷启动慢响应，消除误判未运行与重复拉起进程的问题。
- **默认参数与严格校验对齐**：默认 `batch_size` 切换为 `1`；空或官方 `paddleApiUrl` 不再强填默认地址以保留本地自动分片与 `>100MB` 豁免；修复 `translationOptions` 与 `developerConfig.translationOptions` 双 schema 优先级；收紧 `reasoning_effort` 与 `rpr_font_weight`（`300|400`）白名单并清理已淘汰选项。
- **阶段重试与长文档超时**：翻译阶段重试默认透传 `bypass_cache: true`，彻底重跑支持 `mode: "current_settings"`（旧版自动回退 `from_stage`）；支持 `credential_ref` 时默认 `runtime.timeout_seconds` 对齐 `1800s` 以启用 RetainPDF v5.0.9+ 长文档自适应放宽（最长 4 小时）。
- **零配置兜底与元信息**：读取 `runtime-ports.json` 的 `app_version`/`mcp_compatible` 与 `capabilities.render_engines.rpr_fit`，缺 `desktop-config.json` 时可按 `capabilities.defaults` 与 `credential_ref` 兜底就绪。

## 详情面板重渲染闭环

- 修复 `RetainPdfTranslationPanel` 对真实 RetainPDF `stage-actions` 响应结构的判定缺陷，恢复「原地重渲染」按钮正常显示。
- 译版完成（`ready`）态新增紧凑「原地重渲染」与「按当前设置重跑」入口，失败/取消态「彻底重跑」同步复用当前配置。

## MCP 与 Skills 双工具协同

- PaperQuay MCP `attach_translated_pdf` 新增向后兼容可选参数 `variant`（`'default' | 'sbs'`），对齐双栏对照 PDF 命名变体。
- 更新 `paperquay-library-manage` Skill、MCP 接入文档与用户手册，补齐与 RetainPDF v5.2.0 原生 MCP v2 的标准联动流程。

## 自动化验证与待复核项

- 已通过本机 RetainPDF v5.2.0 只读探针与 `retainpdf_get_status` 干跑验证，以及全套 `lint`、`typecheck`、`build`、`version:check`、`npm audit`、MCP bundle/doctor、Skills 契约同步、UI 对比度/令牌/最小宽度、浅深主题 axe 扫描与全量 `npm test`。
- 完整 Windows 安装包端到端真实 PDF 翻译、原地重渲染与重跑交互留待安装新版本后人工复核。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
