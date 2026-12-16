# 2026-12-17：全仓 UI 字体、字号与按钮一致性修复

- **对应计划**：`docs/plans/2026-12-17-ui-typography-button-consistency-plan.md`
- **背景**：用户反馈「文档解析」设置页出现按钮字号/粗细异常与挤压折行（`复用现有`、`清空` 折为两行且字号偏大，`扫描并清理冗余缓存` 无内边距且与同排按钮割裂）。经全仓审计，确认为底层 `Button` 原语与全局样式基线引起的共性问题，并同步发现 `.pq-button-danger` 缺失、裸 `.pq-input` 缺内边距与字号、以及 47 处低于 11px 规范的 `text-[10px]`。

## 主要变更

1. **按钮原语与全局样式基线**
   - `src/ui/button.tsx`：为 `Button` 补充默认基础类 `inline-flex shrink-0 items-center justify-center whitespace-nowrap font-semibold transition-colors disabled:opacity-55 disabled:shadow-none` 及 `sm`（`px-2.5 text-xs gap-1.5`）/ `md`（`px-3 text-xs gap-1.5`）标尺；`danger` 变体统一复用 `.pq-button-danger`；`IconButton` 默认补 `shrink-0`。
   - `src/app/index.css`：将 `.pq-icon-button`、`.pq-button`、`.pq-button-secondary`、`.pq-button-primary`、`.pq-button-danger` 归入 `@layer components`，统一补 `white-space: nowrap`、`flex-shrink: 0` 与 `gap: 0.375rem`；新增缺失的 `.pq-button-danger` 规则（绑定 `--pq-danger-button-bg/-hover/-text`）；将 3 处非标准 `font-weight: 650` 归一化为 `600`；在 `:root` 无衬线字体栈补齐 `'Microsoft YaHei UI'`。
   - `src/ui/dialog.tsx`：`ConfirmDialog` 危险确认按钮改为 `.pq-button-danger`，与相邻取消按钮圆角（`--pq-radius-sm` 8px）对齐。
   - `tailwind.config.ts`、`src/features/graph/graphStyles.ts`、`src/features/reader/chat/HtmlAnswerFrame.tsx`：统一中文字体回退链，移除未内置的 `Inter` 依赖，并归一化 `HtmlAnswerFrame` 中 `font-weight: 650` → `600`。

2. **设置页、弹窗与按钮布局修复**
   - `src/features/reader/readerPreferencesContent.tsx`：「RetainPDF 凭证覆盖」输入框补 `min-w-0 flex-1` 防挤压；「MinerU 缓存目录」同行 4 个按钮统一收敛为 `<Button size="sm" variant="secondary">`；清理测试按钮多余 `mr-1.5`。
   - `src/app/settings/BackupTransferSection.tsx`、`src/features/notes/NoteEditorToolbar.tsx`：输入框与同行按钮补 `min-w-0 flex-1` / `shrink-0` / `whitespace-nowrap`。
   - `src/features/literature/components/TranslatedPdfLanguage{,Confirm,Batch}Dialog.tsx`：为 6 处裸 `.pq-input` 控件补齐 `px-3 py-2 text-[13px]`。
   - `src/features/literature/components/LiteratureFilterPopover.tsx`：为底部保存智能视图按钮补 `px-3 py-1.5`。
   - `src/features/blocks/BlockViewer.tsx`、`src/features/blocks/MultiBlockSelectionBar.tsx`、`src/features/graph/GraphSidebar.tsx`、`src/features/literature/components/ImportConfirmationDialog.tsx`、`src/features/literature/details/PaperEditForm.tsx`、`src/features/reader/TranslatedPdfPane.tsx`：清理按钮内与 `gap` 叠加的多余图标 `mr-*` / `ml-*`。

3. **全仓最小字号规范收口（`text-[10px]` → `text-[11px]`）**
   - 统一升级 10 个文件共 47 处 `text-[10px]` 至 `text-[11px]`（`GraphSidebar` 11、`GraphTooltip` 11、`QaResearchModeBar` 9、`GraphInspector` 8、`blockViewerContent` 2、`LiteratureCategorySidebar` 2、`LiteraturePaperRow` 1 [同步 `h-4` → `h-[18px]`]、`ChatHistoryPopover` 1、`ChatMessagePrimitives` 1、`SelectedPapersScopePopover` 1）。

4. **守卫测试与文档**
   - `tests/uiPrimitives.test.ts`：新增 `Button`/`IconButton` 默认排版/不换行/防挤压断言，及全仓 `pq-button-*` 类名存在性守卫。
   - `tests/uiDesignTokens.test.ts`：新增全仓最小 11px 守卫（禁止 `text-[8px]`/`text-[9px]`/`text-[10px]`）。
   - `tests/uiA11yI18n.test.ts`：同步 `E4` 断言，校验 `ConfirmDialog` 走 `.pq-button-danger` 且 `index.css` 绑定按钮级语义令牌。
   - `docs/ui-design-system.md`：登记 `.pq-button-danger` 与 `Button` 默认排版契约。

## 验证记录

- `node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/uiPrimitives.test.ts tests/windowMinWidth.test.mjs tests/graphStyles.test.ts tests/retainPdfUi.test.ts`：62/62 通过
- `npm run lint`：通过（0 warnings）
- `npm run build`（preload + 7 套 `tsc --noEmit` + `vite build`）：通过
- `npm test`：2,526 项（2,514 通过、0 失败、12 项 opt-in 跳过）
- `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：浅色与深色主工作区及设置页全部 0 违规通过
- `npm run version:check`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`npm run mcp:doctor`、`npm audit --omit=dev --audit-level=high`：全部通过
- `git diff --check`：通过
