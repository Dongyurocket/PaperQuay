# PaperQuay 全仓 UI 字体、字号与按钮一致性修复计划

> 日期：2026-12-17  
> 范围：前端渲染层（`src/ui/`、`src/app/`、`src/features/`、`tailwind.config.ts`）+ 守卫测试（`tests/`）+ 设计文档（`docs/`）  
> 触发来源：用户反馈「文档解析」设置页出现字体大小/粗细异常与按钮挤压换行，要求排查是否属于全仓共性问题并统一解决。

## 一、根因诊断（确认为全仓共性问题）

经全仓静态审计，截图中「文档解析」设置页的异常（`复用现有`、`清空` 折行成两行且字号偏大加粗、`扫描并清理冗余缓存` 字号偏大无内边距且与同排按钮风格割裂）**不是单页偶发问题，而是底层原语与样式基线缺陷引发的系统性共性问题**，同时在审计中暴露出 5 类同源或关联的 UI 排版缺陷：

1. **共性根因 A：`Button` 原语与 `.pq-button*` 缺少字号、内边距、不换行与防挤压默认值**
   - `src/ui/button.tsx` 的 `Button` 仅设置高度（`--pq-control-sm` 28px / `--pq-control-md` 32px）与颜色类名，未提供默认 `font-size`、`px-*`、`gap-*`、`whitespace-nowrap`、`shrink-0`。
   - `src/app/index.css` 未给 `body` 设定基础字号且声明了 `button, input, textarea, select { font: inherit; }`，导致未手写 `text-xs` / `px-*` 的 `<Button>` 直接继承根元素 `16px` 粗体、左右 0 内边距。
   - `Button` 的 `ghost` 与 `danger` 变体缺失 `inline-flex items-center justify-center`，在 Tailwind Preflight `svg { display: block; }` 下会导致带图标的 `ghost` 按钮图文上下折行。
   - **受影响范围（全仓 30 处 `<Button>`）**：
     - `src/features/reader/readerPreferencesContent.tsx`（3 处：截图中 `复用现有`、`清空`、`扫描并清理冗余缓存`）
     - `src/features/blocks/BlockViewer.tsx`（4 处 AI 修复弹窗按钮 16px 无内边距 + 3 处诊断条按钮 0 内边距 + 2 处 `ghost` 按钮缺 flex）
     - `src/features/literature/components/RetainPdfTranslationPanel.tsx`（8 处 `Button size="sm"` 0 内边距）
     - `src/features/blocks/MultiBlockSelectionBar.tsx`（5 处 `ghost` 按钮缺 flex 导致图标换行 + 缺 `nowrap`/`shrink-0`）
     - `src/features/notes/editor/extensions.tsx`、`src/ui/taskCenter.tsx`、`src/app/settings/settingsPrimitives.tsx`
   - 另 `IconButton` 缺默认 `shrink-0`（5/8 调用点易在窄栏被压缩）；`.pq-button*` 位于 `@tailwind utilities` 之后且未归入 `@layer components`，其 `gap: 0.5rem` 会静默压过调用方手写的 Tailwind `gap-*` / `font-*`。

2. **共性根因 B：`.pq-button-danger` 类未定义（3 处破坏性按钮丢失全部外观）**
   - `src/app/settings/BackupTransferSection.tsx:856, 931`（「暂存并替换本机数据」「删除」）与 `src/app/settings/BackupProgressPanel.tsx:94`（「取消任务」）引用了 `pq-button-danger`，但 `src/app/index.css` 从未声明该类，渲染为无底色、无边框、无圆角的裸文本按钮。

3. **共性根因 C：`.pq-input` 缺默认内边距/字号 & 局部按钮零内边距/圆角不一致**
   - `TranslatedPdfLanguageDialog.tsx`、`TranslatedPdfLanguageConfirmDialog.tsx`、`TranslatedPdfLanguageBatchDialog.tsx` 中共 6 处 `<select className="pq-input">` / `<input className="pq-input">` 未传 `px-*` / `py-*` / `text-*`，继承 16px 且零内边距。
   - `src/features/literature/components/LiteratureFilterPopover.tsx:237` 的 `pq-button` 缺少 `px-*`/`py-*`/`h-*`。
   - `src/ui/dialog.tsx:319` 的 `ConfirmDialog` 危险确认按钮使用 `rounded-2xl`（16px），与相邻取消按钮（`--pq-radius-sm` 8px）圆角不一致。

4. **共性根因 D：输入框与按钮同行时缺少 `min-w-0 flex-1` 与 `shrink-0`，按钮图标重复 `mr-*` 造成双倍间距**
   - `readerPreferencesContent.tsx:1382–1399`、`BackupTransferSection.tsx:833–850`、`NoteEditorToolbar.tsx:710–730` 在非换行 `flex` 行内由 `w-full` 输入框挤压相邻按钮。
   - `readerPreferencesContent.tsx:2013`、`GraphSidebar.tsx:571,580`、`ImportConfirmationDialog.tsx:260`、`PaperEditForm.tsx:180,220`、`TranslatedPdfPane.tsx:108,118` 在已有 `gap` 的 `.pq-button*` 内额外写 `mr-*`，导致图文间距偏大。

5. **共性根因 E：47 处 `text-[10px]` 违反设计规范（最小 11px）+ 字体栈与字重不统一**
   - `docs/ui-design-system.md` §3 明确规定「元信息、徽标不小于 11px，不用 `text-[10px]`」，但 10 个文件仍存在 47 处 `text-[10px]`（集中于图谱侧栏/悬浮提示/检查器、问答科研模式栏、文库分类栏/行徽标、块标牌）。
   - `graphStyles.ts:78` 与 `HtmlAnswerFrame.tsx:273` 引用了未内置的 `Inter` 且缺少中文字体回退（`'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei'`）；`tailwind.config.ts` 未同步 `fontFamily.sans`；`index.css`（3 处）与 `HtmlAnswerFrame.tsx`（1 处）存在非标准字重 `font-weight: 650`。

---

## 二、分批执行方案

### 批次 1：底层原语、全局样式与字体栈统一（核心根治）
- **`src/ui/button.tsx`**
  - 为 `Button` 添加统一基础类：`inline-flex shrink-0 items-center justify-center whitespace-nowrap font-semibold transition-colors disabled:opacity-55 disabled:shadow-none`。
  - 为 `Button` 的 `size` 补充完整字号、内边距与图文间距标尺：
    - `sm`：`h-[var(--pq-control-sm)] gap-1.5 px-2.5 text-xs`
    - `md`：`h-[var(--pq-control-md)] gap-1.5 px-3 text-xs`
  - 为 `IconButton` 补充默认 `shrink-0`（保持 28/32px 等宽高令牌与 `type="button"`）。
  - 保留 `cn()`（`twMerge(clsx(...))`）使调用方传入的 `px-0`、`px-2`、`text-[11px]`、`font-medium` 等覆写稳定生效。
- **`src/app/index.css`**
  - 统一 `:root` 无衬线字体栈，补充 `'Microsoft YaHei UI'` 以优化 Windows 高 DPI 中文清晰度。
  - 将 `.pq-icon-button`、`.pq-button`、`.pq-button-secondary`、`.pq-button-primary` 迁入 `@layer components`，并统一补充 `white-space: nowrap; flex-shrink: 0;`（`.pq-icon-button` 补 `flex-shrink: 0;`）以及合理的 `gap: 0.375rem`，确保 Tailwind 工具类覆写按预期生效且不破坏 `cursor: default` 全局规则。
  - 新增 `.pq-button-danger`（复用 `--pq-danger-button-bg` / `--pq-danger-button-bg-hover` / `--pq-danger-button-text`，含 `:hover` / `:disabled` 态，支持深浅双主题）。
  - 将 3 处 `font-weight: 650`（`.mineru-table th`、`.pq-note-anchor-card-provenance`、`.pq-tiptap-suggestion-label`）归一化为 `600`。
- **`tailwind.config.ts`、`src/features/graph/graphStyles.ts`、`src/features/reader/chat/HtmlAnswerFrame.tsx`**
  - 统一 `fontFamily.sans` 及图谱/HTML 回答沙箱字体栈，移除未内置的 `Inter` 依赖并补齐中文字体回退链；`HtmlAnswerFrame.tsx` 的 `font-weight: 650` 归一化为 `600`。
- **`src/ui/dialog.tsx`**
  - 修正 `ConfirmDialog` 危险按钮圆角（`rounded-2xl` → `pq-button-danger` / `rounded-[var(--pq-radius-sm)]`），与相邻取消按钮保持一致。

### 批次 2：设置页、弹窗、按钮同行排版与双倍图标间距修复
- **`src/features/reader/readerPreferencesContent.tsx`**
  - 「RetainPDF 凭证覆盖」输入行：给 `<SettingsInput>` 补 `min-w-0 flex-1`，配合已修复的 `<Button size="sm" variant="secondary">` 彻底消除折行与字号突变。
  - 「MinerU 缓存目录」操作行：统一将同行 4 个按钮（`扫描并清理冗余缓存`、`选择目录`、`清空路径`、`修复图片引用`）收敛为一致的 `<Button size="sm" variant="secondary">`，彻底消除同排视觉割裂。
  - 移除第 2013 行 `.pq-button` 内图标多余的 `mr-1.5`。
- **`src/app/settings/BackupTransferSection.tsx`、`src/features/notes/NoteEditorToolbar.tsx`**
  - 备份恢复目录行补 `min-w-0 flex-1` 与 `shrink-0 whitespace-nowrap`（修复「跳过」按钮被挤压）。
  - `NoteEditorToolbar` 320px 浮层表单内按钮补 `shrink-0`。
- **`src/features/blocks/BlockViewer.tsx`、`src/features/blocks/MultiBlockSelectionBar.tsx`**
  - 清理 `Button` 升级默认 `gap-1.5` 后多余的图标 `mr-1` / `ml-1`（`BlockViewer.tsx:2084`、`MultiBlockSelectionBar.tsx:75,77,135`），保持 `BlockViewer.tsx` 的 3 个 `<IconButton>` 数量不变以满足 `tests/uiPrimitives.test.ts` 守卫。
- **`src/features/literature/components/TranslatedPdfLanguage{,Confirm,Batch}Dialog.tsx` & `LiteratureFilterPopover.tsx`**
  - 为 6 处裸 `.pq-input` 控件补齐 `px-3 py-2 text-[13px]`。
  - 为 `LiteratureFilterPopover.tsx:237` 的保存按钮补齐 `px-3 py-1.5`（或统一高度）。
- **清理 `.pq-button*` 内多余 `mr-*`**：
  - `GraphSidebar.tsx:571,580`、`ImportConfirmationDialog.tsx:260`、`PaperEditForm.tsx:180,220`、`TranslatedPdfPane.tsx:108,118`。

### 批次 3：全仓 `text-[10px]` 升档至 `text-[11px]`（对齐设计规范 §3）
统一升级全部 10 个文件共 47 处 `text-[10px]` → `text-[11px]`（其中 `LiteraturePaperRow.tsx:464` 同步将徽标高 `h-4` 微调为 `h-[18px]` 避免贴边）：
- `src/features/graph/GraphSidebar.tsx`（11 处）
- `src/features/graph/GraphTooltip.tsx`（11 处）
- `src/features/reader/chat/QaResearchModeBar.tsx`（9 处）
- `src/features/graph/GraphInspector.tsx`（8 处）
- `src/features/blocks/blockViewerContent.tsx`（2 处）
- `src/features/literature/components/LiteratureCategorySidebar.tsx`（2 处）
- `src/features/literature/components/LiteraturePaperRow.tsx`（1 处）
- `src/features/reader/chat/ChatHistoryPopover.tsx`（1 处）
- `src/features/reader/chat/ChatMessagePrimitives.tsx`（1 处）
- `src/features/reader/chat/SelectedPapersScopePopover.tsx`（1 处）

### 批次 4：自动化回归守卫与文档同步
- **`tests/uiPrimitives.test.ts`**：新增断言锁死 `Button` 的默认布局/字号/内边距/不换行契约、`IconButton` 的 `shrink-0`、以及 `index.css` 中 `.pq-button-danger` 的存在性与全仓零未定义 `pq-button-*` 类名。
- **`tests/uiDesignTokens.test.ts`**：新增守卫禁止在 `src/` 中引入小于 11px 的 `text-[8px]` / `text-[9px]` / `text-[10px]`。
- **`docs/ui-design-system.md`**：在 §2.1 登记 `.pq-button-danger`，并在 §2.6 补充 `Button` 默认排版契约说明。
- **`docs/changes/2026-12-17-ui-typography-button-consistency.md`**：记录改动范围、根因与验证证据。

---

## 三、验收与验证门禁

1. `node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/uiPrimitives.test.ts tests/windowMinWidth.test.mjs tests/graphStyles.test.ts tests/retainPdfUi.test.ts`
2. `npm run lint`
3. `npm run build`
4. `npm test`
5. `git diff --check`
6. 如本机环境可用，补充独立隔离数据目录或渲染快照检查，并确保任务结束后清理所有 `.tmp-*` 临时目录。
