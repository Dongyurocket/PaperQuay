# 设置窗口分组排版与表单层次重构（v0.5.2）

- 日期：2026-12-04
- 范围：`AppSettingsWindow`、`ReaderPreferencesWindow`、公共设置原语 `settingsPrimitives.tsx` 及全部设置子分区

## 背景与评估发现

对照桌面端设置页最佳实践（分组源列表、表单字段语义、开关/单选可访问性、细分隔线层次）与 `docs/ui-design-system.md`，原设置窗口存在五类典型问题：

1. **左侧导航无分组且容易裁切**：`ReaderPreferencesWindow` 的 10 个分区扁平排列且每项携带 1–2 行重复副标题，总高超出弹窗可视区；「备份与迁移」夹在「文档解析」和「翻译」之间，且 `<Sparkles>`、`<Database>` 图标各重复 2 次。
2. **两处设置窗顶栏主次不统一**：`ReaderPreferencesWindow` 顶栏把分区标题缩成 `text-xs uppercase`，反而将描述放大成 `text-lg`；`AppSettingsWindow` 则使用 `text-sm` 标题与手写 `h-8` 关闭按钮。
3. **卡片套阴影导致视觉噪点**：`SettingsField` 与 `ToggleRow` 各自携带 `rounded-2xl` 与硬编码大投影，嵌套时出现三层盒体；`reading`、`library`、`summaryQa` 内部缺少清晰子分组（「文库显示阅读热力」还插在 Zotero 本地与 Zotero Web 之间）。
4. **控件语义与焦点反馈偏离规范**：`ToggleRow` 缺少 `role="switch"` / `aria-checked`；3 处单选模式缺少 `role="radiogroup"` / `role="radio"` 与单选指示器；`SettingsInput/Select/Textarea` 使用 `outline-none` 与低对比度透明边框覆盖了 `.pq-input` 焦点环；多处次级按钮存在 `hover:bg-[var(--pq-surface-2)]` 悬停无变化样式。
5. **局部排版与双语缺口**：`general` 存在重复说明；`library` 文件命名规则缺少标签；`mineru` 并发数左卡片与右输入框高度错位；`readerPreferencesModelsSection.tsx` 存在多处双份英文 `l(zh, en)` 漏翻。

## 关键改动

- **公共原语重构（`src/app/settings/settingsPrimitives.tsx`）**：
  - 新增 `SettingsSidebarNav`、`SettingsSectionHeader`、`SettingsGroup`、`SettingsRow`（支持 `inline` / `stacked`）、`SettingsOptionGroup`（`role="radiogroup"` / `role="radio"` + 双主题高对比度指示点）。
  - 统一 `SettingsGroup` / `SettingsField` 为“画布标题说明 + `--pq-surface-1` 分组卡片（`--pq-radius-md` + `--pq-shadow-soft`）+ `divide-y` 细线行”，移除手写 `bg-white` 与 `dark:border-white/10`。
  - `ToggleRow` 补充 `role="switch"` / `aria-checked` 与 `embedded` 嵌入行模式；`SettingsInput` / `SettingsSelect` / `SettingsTextarea` 统一复用 `.pq-input`。
- **双窗口壳层统一（`AppSettingsWindow.tsx`、`ReaderPreferencesWindow.tsx`）**：
  - 统一 `w-56` 分组单行侧栏、主标题优先的 `SettingsSectionHeader` 与 `src/ui/button.tsx` 的 `<Button size="md" variant="secondary">` 关闭按钮。
  - 将 `ReaderPreferencesWindow` 的 10 个分区按「常规与文库」「解析与 AI」「数据与系统」三组重排并分配独立图标。
- **业务分区重组与双语修补**：
  - `readerPreferencesContent.tsx` 重组通用、文库与 Zotero、阅读显示、文档解析、Embedding、翻译、概览与问答分组层次，修复并发数错位与死悬停按钮，迁移 3 处模式选择至 `SettingsOptionGroup`。
  - `readerPreferencesModelsSection.tsx` 补全全部中文文案，拆分模型预设「基础连接 / 上下文与能力」子区，角色绑定改为细线分组行。
  - `McpSettingsSection.tsx`、`UpdateSettingsSection.tsx`、`BackupTransferSection.tsx` 统一令牌表面、圆角与按钮交互。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 `tsconfig` 类型检查与 `vite build`）：通过。
- `npm test`：1,704 项，1,694 通过、10 跳过、0 失败（含 `uiDesignTokens`、`uiContrast`、`uiPrimitives`、`uiA11yI18n`、`appSettingsModuleStructure`、`readerPreferencesAuthorization` 等 UI 守卫）。
- 桌面端实机目视验收（浅/深双主题下逐页点检）未在打包前执行，由发布后安装验证。
