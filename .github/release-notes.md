# PaperQuay v{{VERSION}}

## 中文

此版本适用于 Windows x64。

本版本为 `v0.18.2` 后的定向缺陷修复版，解决两项在长文档 1-call 快速全书导览中实测发现的问题：

- **修复长文档导览完成后进度条永久转圈与阻塞后续「生成本章」**：
  - `src/stores/useLongDocOverviewStore.ts` 新增有界 `settledRequestIds`（上限 200），并在生成结算、暂停收敛与对账结束时清空残留 `progress`；`applyProgressEvent` 拒绝让已结算 `requestId` 或闲置文档上的迟到 IPC 尾帧（如 `1/1` 文档汇总事件）重新把 `running` 置为 `true`，彻底消除全文导览已渲染却一直转圈且卡死后续章节生成的竞态。
- **修复 `executive_only` 抽样漏读带二级子节父章正文**：
  - `electron/backend/rag/overview.cjs` 在 1-call 快速全书导览抽样正文与前言时显式传递 `readMode: 'subtree'`，使包含子节的父章节（如 `II. Methods`、`III. Results and Discussion`）能够抽取真实子节正文而非退化为裸标题。

> 验证说明：本次发布已完成定向回归（含新增迟到 IPC 进度事件与 `executive_only` 子树抽样测试共 93/93 pass）、`eslint --max-warnings 0`、`build`（7 套 tsconfig + Vite）、`mcp:bundle`、`mcp-doctor --ci`（12/12）、`version:check` 与 `git diff --check`。**待用户安装后核验项**：Windows 安装版 `PaperQuay.exe --user-data-dir=<空目录>` 启动、打开论文、1-call 全书导览结束即刻停转与正文含方法/结果细节、导入 PDF、笔记、设置页与退出。

## English

This release applies to Windows x64.

This is a targeted bug-fix release on top of `v0.18.2`, fixing two issues observed during 1-call executive long-document overview generation:

- **Fixed eternal spinner after overview completion & blocked follow-up chapter generation**:
  - Added bounded `settledRequestIds` tracking in `src/stores/useLongDocOverviewStore.ts`, cleared `progress` on settle/pause/reconcile, and guarded `applyProgressEvent` so late-arriving trailing IPC progress events (e.g., `1/1` document synthesis events arriving after the `invoke` promise resolves) can never resurrect `running: true` on an idle document or block subsequent per-chapter synthesis.
- **Fixed `executive_only` sampling omitting subsection body text for parent chapters**:
  - Updated `electron/backend/rag/overview.cjs` to sample chapter and preface text with explicit `readMode: 'subtree'` during `executive_only` mode so parent chapters with subsections (e.g., `II. Methods`, `III. Results and Discussion`) feed real subsection prose into the 1-call executive prompt instead of falling back to bare chapter headings.
