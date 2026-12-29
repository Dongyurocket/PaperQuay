# PaperQuay v{{VERSION}}

## 本版本更新（v{{VERSION}} — PDF 附件全生命周期治理、版本管理与 MCP 65 工具）

- **PDF 附件全生命周期与原子安全恢复（B1–B3）**：保持 `paperId` 及分类、标签、收藏、引用、笔记锚点（ADR-0002）与 QA 会话不变，支持原文/译版/历史版本/补充件四角色共存、只读预览确认更换、角色互换与安全移除（默认仅解除关联不删盘）；旧库多原文持久化为 `ambiguous` 待核状态并支持单事务 `set-primary` 合法核定；`result_json`、`recovery_json` v2 与 `.pqbackup` 归档彻底脱敏零本机绝对路径；新增 `fsp.open('wx')` 原子暂存、无硬链接与 Windows 文件占用降级恢复及 SQLite `BEGIN IMMEDIATE` 跨进程租约锁。
- **全通道 RAG/异步写回隔离与 MCP 65 工具（B4–B6）**：RAG 检索、post-rerank 上下文扩展、相似文档、大纲、图谱及 MCP 正文读取全面实施双快照来源屏障与歧义拦截，为 `aiSummary`/MinerU/RetainPDF 补齐 `sourceRevision` 写回围栏；MCP 升级至 **65 工具（32 只读 / 33 写入）**，封堵旧译版无预览写旁路（默认 `deleteFile=false`）并统一 `pdfRebuildDispatcher.cjs` 重建状态机；桌面端补齐 6 态文件可用性检测、阅读器单选项角色徽章与全量双语/45 视图 0 违规无障碍审计。
- **多版本历史回看、几何感知定位迁移与质量检查/缺件补齐（B7–B10）**：新增版本预置标签、真实文件系统导出与基于 `pdf_attachment_history.asset_id` 的解绑历史安全回看；定位迁移新增页面尺寸/旋转/裁剪框/页标签检测、全候选匹配与 8 列证据持久化且确保原锚点只读无损；本地 PDF 身份检查升级范围流式读取与 14 样本固定矩阵（作者/年/卷/期/电子文章号全校验），并新增用户显式勾选的 `DOI`/`Crossref`/`CORE` 结构化候选查询适配器与可恢复批处理台账。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
