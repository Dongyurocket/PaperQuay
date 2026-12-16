# PaperQuay v{{VERSION}}

本版本完成对上游 `v0.1.26` 近期更新的定向评估与 **8 项高价值改动借鉴**，涵盖 PDF 缩放锚定防闪烁、阅读器防跳动、Qwen-MT 与自建本地/局域网 MinerU 兼容、免 API Key 微软免费翻译引擎，以及文库分类防重名、未读排序置后与拖拽悬浮预览卡片，同时完整保留本项目既有的 `--pq-*` UI 体系、安全边界与测试契约。

## 核心更新

- **PDF 滚轮缩放锚定与重绘防闪烁**：
  - 将 `.pdf-annotation-scroll` 切换为 `scroll-behavior: auto` 以配合 PDF.js 同步保持缩放锚点，`Ctrl+滚轮` 传入光标 `origin` 与 `drawingDelay: 60` 并补偿页盒几何偏移；
  - 通过 `pagerender` / `pagerendered` 配合 `.pq-pdf-render-pending` 在新画布绘制期间保留旧缩放层，消除缩放闪烁。
- **阅读器划词译文高亮防跳动**：
  - `activateBlock` 新增 `scrollPdfHighlight?: boolean`，PDF 与结构块划词译文出现并高亮原文时不再强行滚动视口。
- **内置微软免费翻译引擎（免 API Key）与 Qwen-MT 兼容**：
  - 新增 `electron/backend/microsoftTranslate.cjs`，接入微软 Edge 免费批量翻译接口，自动保护 LaTeX 公式与行内/代码块，支持 `AbortSignal` 取消，并接入全文块翻译、单块重译、划词翻译、文献库批量翻译及单篇/批量标题翻译（复用本地 `titleZh`）；默认引擎保持 `openai` 无感兼容已有配置，可在 **设置 → 翻译** 独立切换全文/标题与划词引擎并一键测试连通性；
  - 兼容 `qwen-mt*` 翻译模型：自动强制 `chat_completions`、剥离 `system` 消息与 `temperature`/`reasoning_effort`、附带 `translation_options`，同时保留本地取消控制、限流与超时机制。
- **自建本地/局域网 MinerU `/file_parse` 免 Token 兼容**：
  - 在严格保持 `isAllowedMineruEndpoint` SSRF 边界（仅放行官方云端 HTTPS 与回环/RFC1918/`.local` 自建服务）与 `pathPolicy` 白名单的前提下，非官方云端端点支持留空 Token 直连 `POST /file_parse` multipart 上传并限额解包 ZIP；前端同步在阅读器、文献库批量解析与设置页放行免 Token 状态。
- **文库分类防重名、未读置后排序与拖拽预览卡片**：
  - 前后端同步拦截同级忽略大小写重名分类，`TextInputDialog` 支持实时行内报错提示；
  - 按「最近阅读（`lastReadAt`）」升降序排序时始终保持未读文献置后；
  - 文献拖拽排序/归类时通过 Portal 显示跟随光标的 `--pq-*` 悬浮预览卡片。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证清单

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 全量 `checkJs` 零诊断 + `vite@8.4.4`）：通过。
- `npm run mcp:bundle`、`npm run version:check`、`node scripts/mcp-doctor.cjs --ci`、`npm audit --omit=dev --audit-level=high`：全部通过（46 工具、4 Resources、7 Prompts、5 Skills 与 11 份活文档 `v{{VERSION}}` 一致，0 高危/严重生产漏洞）。
- `npm test`：2,523 项回归（2,511 通过、0 失败、12 项 opt-in 跳过），含 4 组新增专项测试与 21 项 UI 令牌/对比度/最小宽度门禁。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。
- **安装版待复验说明**：本版本已完成全量自动化回归与无头 `axe` 扫描；打包后的新安装包 `PaperQuay-{{VERSION}}-win-x64.exe` 及实机桌面交互验收（含 PDF 缩放、微软免费翻译与自建 MinerU 解析）待 Release 构建完成后由用户安装按需复验。
