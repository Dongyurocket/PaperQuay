# PaperQuay v{{VERSION}}

本版本修复 MinerU 阅读器在宽屏、长公式和公式编号场景下的显示问题。

## 核心更新

- 阅读区自适应宽度。正文根据实际阅读窗格宽度调整，宽屏正文上限为 1120px。独立公式使用完整阅读窗格宽度。
- 长公式排版。为 KaTeX 顶层编号动态预留空间，修复公式主体与 (2.1) 等编号重叠的问题。超长公式支持局部横向滚动。
- 正文换行。长链接和连续英文内容支持合理换行。超长行内公式可局部滚动，避免内容显示不完整。
- 长文阅读位置。改变窗格宽度时重新测量虚拟列表高度，保持当前可见块和块内阅读位置。
- 回归覆盖。新增 Electron 布局测试，覆盖宽窄窗口、公式编号、Markdown 公式、多行公式、错误回退、复制、PDF 切片切换和多选。

## 安装与升级

- 下载 PaperQuay-{{VERSION}}-win-x64.exe 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证清单

- npm run lint、npm run build、npm test 和 git diff --check 已通过。
- Electron 布局专项测试已通过。
- 全量测试 2527 项通过 2516 项，失败 0 项，跳过 11 项可选性能或模型基准。
- PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs 的浅色和深色主题场景均为 0 项违规。
- npm audit --omit=dev --audit-level=high 仍报告 2 个既有 moderate 级 electron-updater 传递依赖告警。强制修复会引入破坏性升级，本版本未改变该依赖。
- 打包后的新安装包仍建议由用户安装后进行实际桌面复验。
