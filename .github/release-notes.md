# PaperQuay v{{VERSION}}

本版本在 `v0.5.1` 基础上聚焦 **设置窗口分组排版、表单层次与无障碍交互重构**，统一两处设置入口的视觉语言并补齐多处双语与控件交互细节。

## 核心更新

### 1. 左侧分组导航与双设置窗口壳层统一
- **三组紧凑导航、一屏完整可见**：将设置窗口的 10 个分区按 **常规与文库**（通用 / 文库与 Zotero / 阅读显示）、**解析与 AI**（AI 模型 / 文档解析 / 翻译 / 概览与问答）、**数据与系统**（备份与迁移 / MCP 服务 / 软件更新）三组重排，去掉侧栏重复副标题并为每项配备独立图标，避免底部入口被裁切。
- **统一壳层与顶栏层级**：抽出共享 `SettingsSidebarNav` 与 `SettingsSectionHeader`，对齐 `ReaderPreferencesWindow` 与 `AppSettingsWindow` 的侧栏宽度、主标题优先顶栏与标准 `Button` 关闭按钮。

### 2. 三层表单层次体系（消除嵌套盒体与大投影）
- **新增共享表单原语**：在 `src/app/settings/settingsPrimitives.tsx` 新增 `SettingsGroup`、`SettingsRow`（支持左右对照 `inline` 与上下堆叠 `stacked`）和 `SettingsOptionGroup`；重构 `SettingsField` 与 `ToggleRow`（支持 `embedded` 嵌入行模式）。
- **清晰的表面与细线分隔**：统一采用「`--pq-bg-primary` 画布上分组标题 + `--pq-surface-1` 卡片（`--pq-radius-md` / `--pq-shadow-soft`）+ `divide-y` 极细分隔行」，彻底消除原有的“卡片套卡片套阴影”和硬编码 `bg-white` / `dark:border-white/10`。
- **业务分区逻辑重组**：
  - **文库与 Zotero**：归拢为「存储目录」「导入规则与文库显示」「元数据源（OpenAlex）」「Zotero 集成」4 组，修复「文库显示阅读热力」拆分 Zotero 分区的问题并补齐文件命名规则标签。
  - **阅读显示 / 文档解析 / 翻译 / 概览与问答 / AI 模型 / MCP / 软件更新**：全部按主题细分小组、理顺 3 列参数网格与按钮层级，修复 MinerU 并发数高度错位与多处次级按钮悬停无反馈样式。

### 3. 无障碍语义、焦点环与双语完善
- **控件语义齐备**：`ToggleRow` 补齐 `role="switch"` 与 `aria-checked`；概览/问答/RAG 三处模式选择器迁至 `SettingsOptionGroup`（`role="radiogroup"` / `role="radio"` + 双主题高对比度单选圆点）。
- **焦点环与输入控件统一**：`SettingsInput` / `SettingsSelect` / `SettingsTextarea` 统一复用 `.pq-input`，对齐 `8px` 圆角与 WCAG 高对比度焦点环。
- **双语补齐**：修复 AI 模型分区十余处中文界面露出英文的 `l(zh, en)` 漏翻文案，清理通用设置 Vault 重复描述。

## 安装与升级

- **安装包**：下载 `PaperQuay-{{VERSION}}-win-x64.exe` 直接覆盖安装（仅维护 Windows x64）。
- **配置兼容**：本版本为纯 UI 布局与交互重构，不改动数据库结构、设置键名或备份格式，升级零迁移成本。

## 验证

- `npm run lint`：0 error / 187 warning（阈值 206）。
- `npm run build`（含 `bundle-preload.cjs`、6 套 tsconfig 类型检查与 `vite build`）：通过。
- `npm test`：1,704 项，1,694 通过、10 跳过、0 失败（含 `uiDesignTokens`、`uiContrast`、`uiPrimitives`、`uiA11yI18n`、`appSettingsModuleStructure`、`readerPreferencesAuthorization` 等 UI 守卫）。

## 已知限制与待验收项

- 只发布和维护 Windows x64 安装包；Windows 安装包未代码签名。
- 本轮未在最终打包后的 Windows 安装版窗口逐页执行浅/深双主题人工目视验收，安装后建议重点抽检设置窗口（应用设置 + 阅读器设置）在浅色与深色主题下的分组导航、表单焦点环与各分区按钮状态。
