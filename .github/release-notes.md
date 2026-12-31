# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

- **支持 `RetainPDF Lite` 独立纯翻译版自动发现与拉起**：自动探测本机安装的 `RetainPDF Lite`（`retain-pdf-lite-desktop` / `RetainPDF Lite.exe`）与老版 `RetainPDF`（Classic `v5.2.x`），优先连接正在运行的服务实例，无需额外配置。
- **修复 RetainPDF 桌面集成 5 项可靠性缺陷**：
  - **修复桌面重译 `TRANSLATION_CONFLICT` 回归**：在已有 `zh-CN` 标准或双栏译版时重新发起 RetainPDF 翻译，回写自动匹配同语言/同变体附件替换，不再因任务记录重置报错。
  - **补齐响应体超时与下载原子保护**：超时控制覆盖 JSON/PDF 响应流读取并清理 `.part`；落盘前校验 `%PDF-` 文件头与完整性，失败保留旧版 PDF。
  - **加固取消竞态与阶段状态校验**：取消后拦截下载/附加回写；拒绝非对象 `/api/v1/capabilities` 误判；面板按 `(paperId, jobId)` 绑定阶段动作并正确处理显式空 `stages: []`。
- **文档与 MCP Schema 同步**：更新 `attach_translated_pdf.language` 默认 `zh-CN` 描述，并同步 `RetainPDF Lite`、附件预览及 `pq` CLI 说明。

> 验证说明：本次发布已完成 `version:check`、`lint`、`build`、`mcp:bundle`、`mcp-doctor --ci`、`release:preflight` 与 RetainPDF/附件/状态同步专项回归（132/132 通过），以及 GitHub Actions 构建与 Windows 升级校验；安装版交互式真机验收可由用户安装后核对。

## English

This release applies to Windows x64.

- **Auto-Discovery & Launch for Standalone `RetainPDF Lite`**: Automatically discovers `RetainPDF Lite` (`retain-pdf-lite-desktop` / `RetainPDF Lite.exe`) alongside Classic `RetainPDF` (`v5.2.x`), preferring whichever full API instance is currently running.
- **5 RetainPDF Desktop Integration Reliability Fixes**:
  - **Resolved `TRANSLATION_CONFLICT` on Regeneration**: Re-running RetainPDF translation on a paper with an existing `zh-CN` standard or side-by-side translation now matches and replaces the same-language/same-variant edition cleanly.
  - **Full Body/Stream Timeout & Atomic PDF Validation**: Timeouts now cover JSON and PDF body streams with `.part` cleanup; downloaded files are validated for `%PDF-` header integrity before swapping, preserving existing PDFs on failure.
  - **Cancel Race & Capabilities/Stage-Action Hardening**: Mid-download cancellation now blocks late attachment writes; invalid non-object `/api/v1/capabilities` payloads are rejected; `RetainPdfTranslationPanel` binds stage actions by `(paperId, jobId)` and honors explicit empty `stages: []`.
- **Docs & MCP Schema Alignment**: Updated `attach_translated_pdf.language` schema description to reflect the `zh-CN` default and synced `RetainPDF Lite`, attachment preview, and `pq` CLI guidance.
