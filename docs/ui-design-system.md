# PaperQuay UI 设计系统

> 适用版本：v0.17.0（2027-01-02）。本文是 UI 视觉与交互约定的判定依据。新增界面按此执行；存量代码在改动时顺带对齐。

## 一、设计令牌

颜色、圆角、阴影、动效全部定义为 `--pq-*` CSS 变量，位于 `src/app/index.css` 的 `:root`（浅色）与 `.dark`（深色）。**界面代码只引用 `var(--pq-*)`，不直接写颜色值。**

### 1.1 表面与背景

| 令牌 | 用途 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--pq-bg-primary` / `--pq-bg` | 应用底色 | `#f8f9fb` | `#0c0f14` |
| `--pq-bg-secondary` | 控件默认底、次级背景 | `#f2f4f7` | `#1b202a` |
| `--pq-bg-tertiary` | 悬停态、深一级分隔 | `#e5e9f0` | `#242a37` |
| `--pq-surface-1` / `--pq-surface` | 卡片、面板、输入框底 | `#ffffff` | `#131720` |
| `--pq-surface-2` | 次级面板、工具栏、悬停底 | `#f2f4f7` | `#191e28` |
| `--pq-surface-3` | 再深一级的分隔块 | `#e5e9f0` | `#212734` |
| `--pq-sidebar` | 左侧导航栏底 | `#ffffff` | `#10141c` |
| `--pq-bg-elevated` | 浮层、玻璃拟态底 | `rgba(255,255,255,.88)` | `rgba(19,23,32,.90)` |
| `--pq-hover` / `--pq-active` | 悬停 / 按下叠加层 | 深石板 4% / 8% | 冰灰白 6% / 10% |

### 1.2 文字

| 令牌 | 用途 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--pq-text` | 正文与标题 | `#0f172a` | `rgba(241,245,249,.93)` |
| `--pq-reader-body` | 阅读器学术正文（WCAG AAA ≥ 7:1） | `#161b22` | `rgba(241,245,249,.91)` |
| `--pq-text-muted` | 次要说明、元信息 | `#475569` | `rgba(203,213,225,.72)` |
| `--pq-text-faint` | 占位符、弱提示、图标 | `#525f72` | `rgba(192,204,222,.66)` |
| `--pq-font-reader-serif` | 阅读器学术衬线字体栈（`.pq-reader-serif`） | Georgia / Cambria / Noto Serif SC / Source Han Serif SC 等 | 同浅色 |

> 未引用的令牌（`surface-elevated`、`text-quaternary`、`accent-light`、`accent-text`、`teal`、`success-button-*`、`motion`、`motion-slow`、`bg-solid`、`bg-subtle`）已删除；`tests/uiDesignTokens.test.ts` 会拒绝任何零引用令牌。
>
> `tailwind.config.ts` 的 `paper.elevated` / `paper.text-quaternary` / `paper.accent-text` 是历史别名，现分别映射到 `--pq-bg-elevated` / `--pq-text-faint` / `--pq-accent`（不恢复已删令牌）。守卫会解析 Tailwind 配置里的全部 `var(--pq-*)` 引用：必须已在 `index.css` 声明，随主题变化的令牌必须在 `:root` 与 `.dark` 双声明；删除最后一个引用所在声明会让负向用例失败。

### 1.3 边框

| 令牌 | 用途 |
| --- | --- |
| `--pq-border` | 默认边框、分隔线 |
| `--pq-border-strong` | 强调边框、悬停态 |
| `--pq-border-soft` / `--pq-border-subtle` | 极浅分隔（分组之间） |

### 1.4 品牌色与语义色

品牌基色采用**方案 A（牛津典藏蓝 / Oxford Archival Navy）**，以浅色主题的 `#1e3a6e`（219.0° 牛津蓝）为准；深色主题沿同色相族提亮至 `#8ec2ff`（212.4°），跨主题保持品牌连续性。浅色与深色的 accent 及全部语义色在四级表面及其对应浅底（`--pq-*-bg`）上均达到 WCAG AA ≥4.5:1，且全部 5 组语义色两两色相差均 ≥30°。

| 令牌 | 用途 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--pq-accent` | 选中态、图标、强调文字 | `#1e3a6e` | `#8ec2ff` |
| `--pq-accent-hover` | 悬停 | `#162c56` | `#b3d6ff` |
| `--pq-accent-strong` | 更深/更亮强调变体 | `#122346` | `#d4e8ff` |
| `--pq-accent-soft` / `--pq-accent-bg` | 浅强调底（胶囊、选中行） | 8% 透明 | 13% 透明 |
| `--pq-accent-border` | 强调边框 | 22% 透明 | 28% 透明 |
| `--pq-accent-button-bg` / `-bg-hover` | 主按钮底 / 悬停 | `#1e3a6e` / `#162c56` | `#1e427c` / `#265299` |
| `--pq-accent-button-text` | 主按钮文字 | `#ffffff` | `#f0f6ff` |
| `--pq-danger-button-bg` / `-bg-hover` / `-text` | 危险实心按钮 | `#dc2626` / `#b91c1c` / `#ffffff` | `#7f1d1d` / `#991b1b` / `#fee2e2` |
| `--pq-warning-button-bg` / `-bg-hover` / `-text` | 警告实心按钮 | `#b45309` / `#92400e` / `#ffffff` | `#78350f` / `#92400e` / `#fef3c7` |

实心按钮只用按钮级令牌：浅色是「亮底 + 白字」，深色是「深底 + 浅字」。不要把 `--pq-{semantic}` 当按钮底（深色下它是亮色，叠浅字失去对比度），也不要用 `--pq-{semantic}-bg`（8%–13% 透明，按钮会消失）。主按钮与危险/警告两组文字对底均 ≥4.5:1（浅色 accent 11.15:1、深色 accent 9.04:1，最低为浅色 danger 4.83:1）；success 没有实心按钮场景，对应令牌已删除。

语义色必须能靠色相与品牌色区分（全对语义色最小色相差：浅色 30.6° / 深色 30.2°）：

| 语义 | 令牌 | 浅色 | 深色 | 色相（浅 / 深） |
| --- | --- | --- | --- | --- |
| 成功 | `--pq-success` | `#15603a` | `#56d388` | 149.6° / 144.0° |
| 警告 | `--pq-warning` | `#854d0e` | `#f5bd4f` | 31.8° / 39.8° |
| 危险 | `--pq-danger` | `#9f1d22` | `#f87c7c` | 357.7° / 0.0° |
| 信息 | `--pq-info` | `#0c6270` | `#5ce1e6` | 188.4° / 182.2° |

> **勿回退**：5 组语义色（`accent` / `success` / `info` / `warning` / `danger`）两两色相差必须保持 ≥30°（避免相邻语义徽标混色），且在四级表面与浅底上全部 ≥4.5:1 WCAG AA；以上均由 `tests/uiContrast.test.ts`（E6）守卫。

### 1.5 圆角、阴影、动效

| 令牌 | 值 |
| --- | --- |
| `--pq-radius-sm` / `md` / `lg` | 6px / 10px / 12px |
| `--pq-control-sm` / `--pq-control-md` | 28px / 32px，`Button` / `IconButton` 的 `size` 唯一高度来源 |
| `--pq-shadow-soft` / `float` / `dialog` | 三级阴影，深色下加重 |
| `--pq-motion-fast` | 120ms `ease-out`，所有交互过渡的唯一时长 |

### 1.6 表格与滚动条

MinerU 解析表格与全局滚动条也走语义令牌，浅/深各一组，不在 CSS 规则里写裸 hex/rgba：

| 令牌 | 用途 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--pq-table-text` | 表格正文 | `#1e293b` | `#d6dde6` |
| `--pq-table-head-text` | 表头文字 | `#0f172a` | `#f1f5f9` |
| `--pq-table-head-bg` | 表头底 | `rgba(248,249,251,.96)` | `rgba(19,23,32,.96)` |
| `--pq-table-border` | 单元格边框 | `#e2e8f0` | `#2a3140` |
| `--pq-table-rule-strong` | 学术三线表顶/底 2px 粗线 | `#334155` | `#94a3b8` |
| `--pq-table-rule-mid` | 学术三线表表头 1.5px 中线 | `#94a3b8` | `#475569` |
| `--pq-table-row-alt-bg` | 隔行底（保留令牌） | `#f8fafc` | `#141923` |
| `--pq-table-row-hover-bg` | 行悬停底 | `#f2f5fa` | `#1c2433` |
| `--pq-scrollbar-thumb` / `-hover` | 滚动条滑块 | 蓝灰 34% / 44% | 冰灰 15% / 25% |

> `.mineru-table-scroll` 与 `.mineru-table` 同时服务于 MinerU 原始 HTML 表格、纯译文/双语结构化译文表以及 `MarkdownContentComponent` 中的 GFM Markdown 表格；`.mineru-table table` 字号为 `0.93em`，随阅读器缩放联动。

#### MinerU 正文与公式

- 以阅读窗格扣除边距后的可用宽度为基准。正文、标题和列表居中，宽度为 100%，上限为 `clamp(76ch, 85%, 1120px)`。图片、表格、代码、算法和 PDF 切片的块外框上限为 960px。
- 独立公式使用整个可用宽度，Markdown 显示公式使用所在正文列。KaTeX 顶层编号通过 `--pq-equation-tag-width` 传递实测宽度，左右各预留编号宽度加 12px，短式保持居中。长公式保持阅读字号，独立公式由外层滚动，Markdown 显示公式由 `.katex-display` 滚动。
- 正文内长链接可换行。行内公式整式换行，单式超出行宽时可聚焦并横向滚动。调整窗格宽度时保留首个可见块及其块内偏移。

### 1.7 焦点环、kicker 与全表面对比度

- `.pq-input` 的 3px 实心 accent 焦点环与全局 `:focus-visible` 的 2px outline 对相邻表面均 ≥3:1：浅色 `#1e3a6e` 对 `--pq-bg-secondary` 为 **10.11:1**（对 `--pq-bg-primary` 10.61:1、对白底 `--pq-surface-1` 11.15:1），深色 `#8ec2ff` 对 `--pq-bg-secondary` 为 **8.79:1**（对 `--pq-surface-1` 9.66:1）。
- 笔记组件 kicker（`--pq-text-primary` on `--pq-accent-bg` 合成到 `--pq-bg-secondary`）≥4.5:1：浅色 **14.14:1**、深色 **10.01:1**。
- 全表面 WCAG AA 守卫（`tests/uiContrast.test.ts` E6）：全部三级文字令牌（`--pq-text` / `--pq-text-muted` / `--pq-text-faint`）与全部语义色（`--pq-accent` / `--pq-success` / `--pq-warning` / `--pq-danger` / `--pq-info`）在浅/深双主题的四级表面（`--pq-bg-primary`、`--pq-surface-1`–`3`）及其对应浅底（`--pq-*-bg`）上均 ≥4.5:1（浅色最低 **4.96:1**，深色最低 **4.82:1**）；`--pq-reader-body` 在阅读表面均达 WCAG AAA ≥7:1（浅色 **17.30:1**、深色 **13.65:1**）。
- 数值由 `tests/uiContrast.test.ts` 解析真实令牌后计算；改令牌必须同步跑该用例。

## 二、组件约定

### 2.1 全局样式类

`src/app/index.css` 中已有的类优先复用，不要重写：

| 类名 | 用途 |
| --- | --- |
| `.pq-panel` / `.pq-panel-muted` / `.pq-acrylic` | 面板容器（实底 / 次级 / 玻璃拟态） |
| `.pq-card` | 可悬停卡片 |
| `.pq-button` / `.pq-button-primary` / `.pq-button-danger` / `.pq-icon-button` | 次级按钮 / 主按钮 / 危险实心按钮 / 图标按钮（归入 `@layer components`，自带 `white-space: nowrap` 与 `flex-shrink: 0`） |
| `.pq-input` | 输入框（含焦点态） |
| `.pq-chip` | 胶囊标签 |
| `.pq-toolbar` / `.pq-workspace-surface` | 工具栏 / 工作区表面 |
| `.pq-chat-composer` / `.pq-chat-bubble-*` | 对话输入区与气泡 |
| `.pq-nav-item` | 导航项、分段切换项 |
| `.pq-paper-list` / `.pq-paper-row` / `.pq-paper-row-card` / `.pq-paper-row-trigger` | 文库堆叠列表容器查询（`<480` / `≥480` / `≥560` / `≥720px` 列宽级联）、`content-visibility: auto` 窗口化与内缩焦点环（外层容器配合语义类 `.pq-paper-list-stack`） |
| `.pq-reader-serif` / `.pq-equation-overflow-fade` / `.pq-outline-row` | 阅读器学术衬线字体栈、宽公式右端淡出与目录行窗口化 |
| `.pq-preferences-section-list` / `.pq-graph-canvas` | 设置窗口侧栏可见细滚动条 / 知识图谱画布令牌挂载类 |

新增全局变体（如 `.pq-icon-button-accent`）必须同时适配浅色与深色令牌，并登记在本表。

### 2.2 界面文字

所有可见文字、`title`、`aria-label` 都用 `useLocaleText()`（`src/i18n/uiLanguage.tsx`）返回的 `l('中文', 'English')` 双语写法，不写单语硬编码文本。非组件代码（如命令定义）接收同签名的 `localize(zh, en)` 参数。

### 2.3 浮层、菜单与反馈（`src/ui/`）

浮层与反馈统一使用下列实现，不各写一套：

| 模块 | 用途 |
| --- | --- |
| `menu.tsx` 的 `Menu` | **唯一菜单实现**：右键菜单与 `⋯` 溢出/下拉菜单。支持分隔符、`danger`/`accent` 色调、点击外部关闭；document 级键盘处理（Esc / Tab / ↑↓ / Home / End）始终可用，指针菜单首次方向键即可从触发前焦点进入菜单项，关闭时把焦点归还给触发元素。坐标为视口坐标，经 `clampPosition` 贴边钳制，边距 8px。 |
| `dialog.tsx` 的 `Dialog` / `ConfirmDialog` | 模态：Portal、焦点陷阱、Esc、滚动锁、焦点归还。`overlay` 选遮罩强度，`align="top"` 供搜索型浮层靠上；嵌套对话框按栈只让栈顶响应 Esc / Tab。 |
| `textInputDialog.tsx` 的 `TextInputDialog` | 单行文本输入模态（重命名、批量加标签），替代 `window.prompt`。 |
| `confirmHost.tsx` 的 `confirmAction()` | 命令式确认，返回 `Promise<boolean>`；**不用 `window.confirm`**。 |
| `toast.tsx` 的 `toast` | 一次性反馈，见 §2.4。 |
| `taskCenter.tsx` | 长任务全局进度。 |
| `commandPalette.tsx` + `commands.ts` | 命令面板与快捷键注册表，见 §2.5。 |

`src/components/ContextMenu.tsx` 与 `src/features/notes/NotesContextMenu.tsx` 只是对 `Menu` 的 re-export 兼容层，不要在其中另写定位逻辑；新代码直接从 `src/ui/menu.tsx` 导入。

**登记例外**（确需新例外时，先写进本表并说明坐标空间与理由）：

| 位置 | 原因 |
| --- | --- |
| `src/features/graph/KnowledgeGraphWorkspace.tsx` 图谱节点菜单 | 在画布容器内 `absolute` 定位，坐标属于容器并随平移、缩放变化；`Menu` 使用 Portal 和视口坐标，迁移会错位。 |
| `src/app/App.tsx` 标题栏关闭按钮 | 悬停色沿用 Windows 原生标题栏的关闭色，已收敛为 `--pq-window-close-bg` / `--pq-window-close-text` 令牌，两套主题一致。 |

锚点弹出层不是菜单，不要改成 `Menu`，也不要当作漏迁的菜单：如 PDF 工具行的颜色面板、笔记编辑器的插入表格网格、模型预设选择器。

### 2.4 Toast

- 用 `toast.success / error / info / progress(message, { description?, key?, duration? })`。
- 默认时长：success、info 3.2s，error 5s，progress 不自动关闭。`duration: 0` 表示不自动关闭。
- 通知位于标题栏下方右侧，指针悬停时暂停自动关闭。任务中心位于左侧导航栏右方。
- 同一 `key` 的 toast 会被替换而不堆叠，适合更新同一件事的状态；需要持续展示的长任务进度放进任务中心（`taskCenter.tsx`）。
- toast 只做一次性反馈；需要用户决定的操作用 `confirmAction()` 或 `Dialog`。

### 2.5 快捷键与命令

- 快捷键只在 `src/ui/commands.ts` 的注册表中声明：模块调用 `registerCommands()` 登记 `AppCommand`，`shortcut` 写成 `mod+w`、`mod+shift+f` 这类形式，`mod` 在 Windows 为 Ctrl、macOS 为 Cmd。
- App 层的 `useGlobalShortcuts()` 统一监听并分派；组件不要自行 `window.addEventListener('keydown')` 注册全局快捷键。
- `useGlobalShortcuts()`（通过 `dispatchGlobalShortcutEvent()`）在输入法合成期外动态分派已注册命令中所有带 `mod` 或 `alt` 修饰键的组合快捷键（`mod+k` 固定开关命令面板）；默认在输入框/可编辑区域内不拦截，仅 `allowInEditable: true` 的命令或 `mod+f` 例外。
- 当前不可用的命令让 `isAvailable` 返回 `false`，它不会出现在命令面板中，快捷键也不触发。

### 2.6 顶栏、工具行与按钮尺寸

- 阅读器顶栏高 **40px**；阅读器中每个 PDF、译版 PDF 或结构化阅读窗格各有一条 **36px** 工具行，对照模式下两个窗格各保留一条。
- 工具行内的图标按钮和紧凑控件统一 **32px**，圆角 `--pq-radius-sm`（6px），文字不小于 11px。按钮高度只用 `src/ui/button.tsx` 的 `Button` / `IconButton`（`size='sm'|'md'` 对应 28px / 32px），不要再写 `h-7` / `h-8`。`Button` 默认内置 `inline-flex shrink-0 items-center justify-center whitespace-nowrap` 与字号/内边距/间距（`sm` 为 `px-2.5 text-xs gap-1.5`，`md` 为 `px-3 text-xs gap-1.5`），避免裸调用继承 16px 字号或被同行输入框挤压折行。
- 桌面窗口最小宽度为 **960px**（`electron/main.cjs` 的 `minWidth`），因此 `index.css` 的 `@media (max-width: 980px)` 在桌面可达；Web 预览不受该限制。
- 工具栏**不换行**：按容器宽度分配可见项，放不下的低频操作进入 `⋯` 溢出菜单（`Menu`）。
- 文档信息、统计和状态提示放进 `ⓘ` 的 `title` / `aria-label`，不额外占一行。
- 阅读器沉浸模式由命令 `reader.toggle-immersive`（`Ctrl/Cmd+Shift+F`）切换，隐藏顶栏与工具行，`Esc` 退出。

### 2.7 设置窗口公共原语（`src/app/settings/settingsPrimitives.tsx`）

自 v0.6.3 起，原双设置窗口已收敛为**单一设置窗口 `ReaderPreferencesWindow`**（原 `AppSettingsWindow` 已移除，由 `tests/appSettingsModuleStructure.test.mjs` 守卫）。应用侧栏、文库与阅读器均通过 `emitOpenPreferences()` 打开同一窗口，并在 `ReaderPreferencesContent` 中复用 `src/app/settings/` 下的 `BackupTransferSection`、`McpSettingsSection`、`UpdateSettingsSection` 与三层表单层次（画布分组标题 + `--pq-surface-1` 卡片 + `divide-y` 细分隔线，禁止三层卡片嵌套阴影）：

| 原语 | 用途 |
| --- | --- |
| `SettingsSidebarNav` | `w-56` 分组单行侧栏导航，共 3 组 11 项（`buildReaderPreferencesSections()`）：**常规与文库**（通用 / 文库与 Zotero / 阅读显示）、**解析与 AI**（AI 模型 / 文档解析 / 翻译 / 概览与问答，兼容旧入口 `embedding` 重定向至 `models`）、**数据与系统**（存储与目录权限 / 备份与迁移 / Agent 集成（内部键 `'mcp'`） / 软件更新） |
| `SettingsSectionHeader` | 主标题优先顶栏 + `Button` 关闭控件 |
| `SettingsGroup` / `SettingsField` | 分组卡片容器（`--pq-radius-md` + `--pq-shadow-soft`）与字段包装 |
| `SettingsRow` | 支持 `inline` 左右对照与 `stacked` 堆叠布局 |
| `SettingsOptionGroup` | 单选模式切换（`role="radiogroup"` / `role="radio"` + 双主题高对比度指示点，复用于概览/问答/RAG 与 MCP 启动模式） |
| `ToggleRow` | 开关行（`role="switch"` / `aria-checked`，支持 `embedded` 嵌入行模式） |
| `SettingsInput` / `SettingsSelect` / `SettingsTextarea` | 统一复用 `.pq-input`、`6px` 圆角与高对比度焦点环 |
| `BatchProgressCard` | 批量任务进度展示卡 |

## 三、字号与间距

- 正文 13–14px；标题 15–16px；元信息、徽标**不小于 11px**，不用 `text-[10px]`。
- 圆角：控件 6px，卡片与面板 10px，对话框 12px。
- 间距以 4px 为步进（Tailwind 1/2/3/4/6/8 即 4/8/12/16/24/32px）。

## 四、禁止项

1. **不在 JSX 里写死调色板类名**（`text-slate-500`、`bg-emerald-50`、`border-slate-200` 等），一律用 `var(--pq-*)`。存量少数实心按钮的 `dark:` 成对写法改动时顺带处理。硬编码调色板与任意 hex 颜色由 `tests/uiDesignTokens.test.ts` 守卫。
2. **不用 `window.confirm` / `window.alert` / `window.prompt`**，改用 `confirmAction()`、`Dialog` 或 `TextInputDialog`；由 `tests/uiDesignTokens.test.ts` 守卫。
3. **不新增 `fixed inset-0` 自建遮罩**，用 `Dialog`（`src/ui` 内除外）；由 `tests/uiDesignTokens.test.ts` 守卫。
4. **不省略键盘焦点样式**：全局 `:focus-visible` 已生效，没有替代焦点样式时不要用 `outline-none` 覆盖；抑制 outline 只允许作用于自带焦点视觉的包装控件（`.pq-input` / `.pq-chat-composer` 内部）。
5. **不用 CSS 属性选择器「补丁」修正硬编码色**（已删除的 `.pq-saas-scope [class*="text-slate-900"]` 就是反例），直接改源码用令牌。
6. **不在未验证深色主题的情况下提交配色改动**。
7. **实心强调 / 危险 / 警告按钮只用按钮级令牌**（`--pq-*-button-bg/-text`），不写裸 `text-white`；由 `tests/uiDesignTokens.test.ts` 守卫。
8. **不使用半透明白底逃逸**（`bg-white/*`、`dark:bg-white/*`）或未配对的浅色 `bg-white` / `bg-slate-50`，一律改用 `var(--pq-surface-*)`；由 `tests/uiDesignTokens.test.ts`（E1 / E6）守卫。

## 五、已知约束

- 浅色与深色两套主题下，全部语义色（`--pq-accent`、`--pq-success`、`--pq-warning`、`--pq-danger`、`--pq-info`）与三级文字色（`--pq-text`、`--pq-text-muted`、`--pq-text-faint`）在四级表面及对应浅底（`--pq-*-bg`）上均已升至 WCAG AA ≥4.5:1（浅色 `--pq-accent` `#1e3a6e` 对白底 11.15:1、对 `--pq-bg-secondary` 10.11:1；浅色最低为 4.96:1，深色最低为 4.82:1），可直接用于正文级状态文字与徽标。
- 主按钮浅色 `#ffffff` on `#1e3a6e` 为 11.15:1，深色 `#f0f6ff` on `#1e427c` 为 9.04:1；深色 `--pq-accent`、`--pq-success` 对 `--pq-surface-1` 分别为 9.66:1 与 9.21:1（对全部深底均 ≥8:1）。
- 全仓已清零 `bg-white/*` / `dark:bg-white/*`、硬编码调色板与裸 `text-white`，仅在 `tests/uiDesignTokens.test.ts` 白名单中保留两处刻意白底：`ToggleRow` 白色滑块圆点（`src/app/settings/settingsPrimitives.tsx`）与 PDF 切片预览衬底（`BlockReparseModal.tsx`）。
- 极少数依赖深浅反转的表面若保留 `dark:` 成对覆盖，必须同步验证深浅主题对比度并通过 `tests/uiDesignTokens.test.ts` 与 `tests/uiContrast.test.ts`。

## 六、修改令牌的流程

1. 只改 `:root` 与 `.dark` 两处，不在别处定义颜色。
2. 检查引用该令牌的组件在浅色与深色下的表现，两套主题都截图。
3. 改语义色前先算色相与对比度：语义色之间色相差 ≥30°，正文文字对底 ≥4.5:1。
4. 在 `docs/changes/` 记录改了什么、为什么、验证了什么。

## 七、PDF 附件、定位复核与质量检查交互规范

### 7.1 六态附件可用性枚举

除健康态 `available`（可用）外，后端探测（`electron/backend/libraryAttachmentAvailability.cjs`）与前端详情区（`src/features/literature/components/PaperAttachments.tsx`）统一采用 6 种不可用/进行中状态枚举（文案须走双语 `l(...)`）：

| 状态枚举 | 中文标签 | 英文标签 | 探测与保护约束 |
| --- | --- | --- | --- |
| `missing` | 文件缺失 | Missing | 路径为空、文件不存在或非普通文件 |
| `denied` | 无权限 | Access denied | 文件/目录访问抛出 `EACCES` / `EPERM` |
| `cloud-only` | 云端未下载 | Cloud only | 通过 Windows 离线/重解析属性或 `.icloud` 等元标记先判定，**严禁在判定前读取文件内容以免触发云端回拉** |
| `encrypted` | 已加密 | Encrypted | 有界首尾采样检测到 PDF `/Encrypt` 标记 |
| `corrupt` | 文件损坏 | Corrupt | 空文件、缺失 `%PDF-` 文件头或大文件截断缺 `%%EOF` |
| `checking` | 检查中 | Checking | 探测进行中的过渡态 |

### 7.2 阅读器顶栏版本角色徽章

- `HeaderPdfVersionControl`（`src/features/reader/readerWorkspaceHeader.tsx`）**即使仅存在单一 PDF 选项（`availablePdfOptions.length <= 1`）也必须展示当前版本角色徽章**（`data-testid="reader-pdf-role-badge"`，高度 `32px` / `h-8`，圆角 `--pq-radius-sm`，字号 `11px`，表面与边框令牌 `--pq-surface-1` / `--pq-border` / `--pq-text-muted`），完整覆盖 `Original` / `Translated` / `Version` / `Supplementary` 四类角色。
- 存在多个可用 PDF 时切换为同尺寸 `<select>` 下拉控件；阅读器的临时版本切换仅作用于当前标签页，更改主原文始终从文献详情区发起。

### 7.3 确认焦点、键盘导航与防重复提交

- **预览与输入保持**：原文及译版变更须先展示影响预览（未知项明确显示未知而非 `0`）；任一选项变更立即失效旧预览并要求重新预览；校验失败保留用户输入，提交期间通过互斥锁禁用重复操作。
- **危险确认默认焦点在「取消」**：在 `AttachmentChangeDialog` 中执行移除（`action === 'remove'`）或物理删除（`deleteFile` / `oldDisposition === 'delete'`）时，显式列出对象与数量并默认将焦点落在「取消」按钮（`requestAnimationFrame(() => cancel.current?.focus())`），移除附件默认 `deleteFile = false`。
- **键盘导航与焦点归还**：详情附件行操作菜单以角色与文件名命名，统一复用 `src/ui/menu.tsx` 的 `Menu`（支持 `Enter` / `ArrowDown` / `ArrowUp` / `Home` / `End` / `Esc`，关闭时将焦点归还给触发按钮 `keyboardAnchor`）；对话框复用 `Dialog` 的焦点陷阱与焦点归还机制。

### 7.4 内联双语 i18n 静态守卫覆盖

以下 6 个附件、定位与质量检查组件已全部纳入 `tests/uiA11yI18n.test.ts` 的 `NOTES_I18N_GUARDED_FILES`，所有用户可见文案、`title` 与 `aria-label` 均须通过内联 `l('中文', 'English')` / `pickLocaleText(...)` 包裹：

- `src/features/literature/components/PaperAttachments.tsx`
- `src/features/literature/components/AttachmentChangeDialog.tsx`
- `src/features/literature/components/AttachmentImpact.tsx`
- `src/features/literature/components/AttachmentPreview.tsx`
- `src/features/literature/components/PdfLocatorPanel.tsx`
- `src/features/literature/components/PdfQualityPanel.tsx`

### 7.5 打开态浮层 axe、窄屏与高 DPI 验收覆盖

`tests/axeAudit.test.mjs`（`PAPERQUAY_AXE=1`）对附件生命周期界面实施打开态自动化无障碍与视觉矩阵校验（每次扫描前等待 ≥700ms 过渡稳定，要求 0 serious/critical `violation`、0 未解决 `label-content-name-mismatch` 与 0 意外 serious/critical `incomplete`）：

- **深浅双主题打开态**：覆盖 `attachment-menu`、`attachment-change-dialog`、`pdf-locator-panel`、`pdf-quality-panel`；
- **英文界面（`en-US`）**：覆盖 `library-attachments`、`attachment-change-dialog`、`pdf-locator-panel`；
- **窄屏基线（`960×720`）**：通过 CDP `Emulation.setDeviceMetricsOverride` 覆盖 `library-attachments`、`attachment-change-dialog`；
- **高 DPI 缩放（`1.5x`）**：通过 `deviceScaleFactor: 1.5` 覆盖 `library-attachments`、`pdf-quality-panel`。


### 7.6 文献详情与缩放验收

详情检查器按实际栏宽排版。摘要和 AI 概览位于附件之前，段落译文与译版 PDF 使用不同名称。单篇 PDF 检查和定位复核从附件工具菜单进入，批量检查从文库批量工具进入。

在隔离 Electron 配置中运行 `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`。测试在 320、350、380 和 420 px 栏宽测量内容宽度，保存 320 和 420 px 的中英文、浅深主题截图。960 × 720 工作区、1.5 倍设备像素比和 Electron 原生页面缩放分别验收。
