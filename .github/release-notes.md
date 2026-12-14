# PaperQuay v{{VERSION}}

本版本大幅加速并加固阅读器 **「逐块 AI 视觉重析」全链路（受控并发 + 批量安全落盘 + 模型选择 + 请求级真取消 + WebP 分级同页批切）**，并同步修复运行中目标块数漂移与已译文档批量修复静默漏重译两项缺陷。

## 核心更新

- **受控并发调度与智能流控（提速 3–5×）**：
  - 新增纯调度引擎 `aiRepairBatchRunner.ts`，将原单并发串行循环升级为按页升序的受控并发池（默认并发 `3`，弹窗内支持 `1–4` 调节并记住偏好）。
  - 遇 HTTP `429` 限流自动降为单并发冷却并重试一次；遇 `401`/`403`、模型不支持视觉或存储异常立即快速熔断，避免消耗剩余额度，同时保持「视觉失败绝不静默降级纯文本」契约。
- **批量安全落盘与弹窗升级**：
  - `useBlockReparseOverrides` 引入串行写锁队列与 `saveOverridesBatch` 单次原子批量写盘，并发期间每 3 块 / 1.5s 增量提交，消除并发丢写并减少全文档诊断重算。
  - 「逐块 AI 视觉重析」弹窗新增**视觉模型选择器**（打开即刷新可用视觉预设并记住选择）、**并发数选择**、实时进度（进行中 / 已落盘 / 失败）与**仅重试失败块**按钮；运行中锁定批次快照总数，修复提示块数与进度总数矛盾的计数漂移问题。
- **已译文档批后统一重译**：
  - 新增 `handleRetranslateBlocks`，批量修复前快照已有译文块集合，待整批结束后统一重译修复成功的已译块，修复原逐块触发撞上 `translating` 锁导致后续块静默漏重译与争抢限流的问题。
- **请求级真取消与可选低思考提速**：
  - 主进程新增 `reparse_block_cancel` IPC（按 `senderId:requestId` 隔离，同步登记白名单与 schema），点击「停止修复」立刻中止在途 HTTP 请求，不再卡等 120s 超时。
  - 弹窗提供可选「低思考提速」勾选（默认关闭，兼容所有第三方中转网关；勾选后发送 `reasoning_effort=low`，适用于 Gemini 2.5 / GPT-5 等默认深度思考的视觉模型）。
- **WebP 切片压缩与同页单次解码批切**：
  - `pdfBlockCrop.ts` 新增 `getPdfPageBlockCropDataUrls`，同页多个残缺块共享一次 `pdfDoc.getPage` 解码与统一清理；批量重析采用 `WebP (0.90)`（自动回退 JPEG/PNG）编码并按块类型分级倍率（公式/表格维持 `2.75x`，普通段落降为 `2.0x`），大幅降低上传体积与视觉 token 耗时。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证与待完成桌面验收项

- **已完成自动化验证**：
  - `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
  - `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
  - `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v{{VERSION}}` 文档/打包一致）与 `node --test tests/skillsContract.test.mjs`（4/4 通过）：通过。
  - `npm test`：2,353 项回归（2,341 通过、0 失败、12 项 opt-in 跳过），含 36 项视觉重析并发、写锁队列、请求级取消、WebP 批切与批后重译专项回归。
  - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。
- **待安装新版后人工复核的桌面端交互项**（下载安装 `PaperQuay-{{VERSION}}-win-x64.exe` 后验收）：
  - 在含残余 `` / 异常 CMap 块的文献中打开「逐块 AI 视觉重析」，验证模型下拉切换、并发数 `3` 执行速度、进度总数锁定无漂移，以及中途点「停止修复」能立即中止在途请求并保留已落盘块。
  - 在已全文翻译过的文献上执行批量视觉重析，确认整批结束后自动对原本已译且本次修复成功的块统一触发重译且无漏块。
  - 执行基础安装版冒烟：启动、打开已有论文、导入 PDF、打开笔记、打开设置页与正常退出。
