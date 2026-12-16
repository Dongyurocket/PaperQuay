# PaperQuay v{{VERSION}}

本版本聚焦**全仓 UI 字体、字号与按钮原语一致性修复**，从底层根治设置页与功能面板中的按钮字号突变、无内边距、挤压折行及危险按钮缺样式问题，并统一全仓中文字体栈、标准字重与最小 11px 排版规范，同时补齐自动化回归守卫测试。

## 核心更新

- **统一 `Button` 原语与 `.pq-button*` 样式基线**：
  - `Button` 内置 `inline-flex shrink-0 items-center justify-center whitespace-nowrap` 与 `sm`/`md` 默认字号/内边距/图文间距（`text-xs`、`px-2.5`/`px-3`、`gap-1.5`），`IconButton` 默认 `shrink-0`，彻底消除裸调用继承 16px 粗体与 `ghost` 图标换行问题；
  - 将 `.pq-icon-button` / `.pq-button*` 归入 `@layer components` 并统一防换行与防挤压，补齐此前缺失的 `.pq-button-danger`（修复备份迁移与进度面板 3 处高危按钮裸奔），同步对齐 `ConfirmDialog` 按钮圆角。
- **修复设置页、弹窗与同行排版问题**：
  - 修复 **设置 → 文档解析** 中 RetainPDF 凭证行按钮折行（`复用现有`、`清空`）与 MinerU 缓存目录同行按钮风格不统一（`扫描并清理冗余缓存` 等 4 按钮收敛为统一原语）；
  - 修复备份恢复目录行「跳过」按钮与笔记工具栏浮层按钮的挤压问题，补齐 3 个译版语言对话框 6 处裸 `.pq-input` 内边距与字号，补齐筛选浮层按钮内边距并清理 7 处按钮图标双倍间距。
- **统一中文字体栈、标准字重与最小 11px 规范**：
  - 同步 `:root`、`tailwind.config.ts`、知识图谱样式与 HTML 回答沙箱的无衬线字体栈（补齐 `'Microsoft YaHei UI'`，移除未内置 `Inter`），将 4 处 `font-weight: 650` 归一化为 `600`；
  - 将 10 个文件共 47 处低于规范的 `text-[10px]` 统一升级为 `text-[11px]`，并新增 `uiPrimitives` / `uiDesignTokens` 自动化守卫防止回潮。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证清单

- `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
- `npm run build`（`preload:bundle` + 7 套 tsconfig 全量 `checkJs` 零诊断 + `vite@8.4.4`）：通过。
- `npm run mcp:bundle`、`npm run version:check`、`node scripts/mcp-doctor.cjs --ci`、`npm run mcp:doctor`、`npm audit --omit=dev --audit-level=high`：全部通过（46 工具、4 Resources、7 Prompts、5 Skills 与 11 份活文档 `v{{VERSION}}` 一致，0 高危/严重生产漏洞）。
- `npm test`：2,526 项回归（2,514 通过、0 失败、12 项 opt-in 跳过），含新增的 `Button`/`pq-button-*`/最小 11px UI 回归守卫。
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：浅色与深色主工作区及设置页全部 0 违规通过。
- **安装版待复验说明**：本版本已完成全量自动化回归与无头 `axe` 扫描；打包后的新安装包 `PaperQuay-{{VERSION}}-win-x64.exe` 及实机视觉验收（含设置页、多选块栏、译版语言弹窗与图谱界面）待 Release 构建完成后由用户安装按需复验。
