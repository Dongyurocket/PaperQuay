# PaperQuay v{{VERSION}}

本版本对**文库文献卡片**完成减噪与信息层级重构，将零散浮卡收敛为统一的堆叠列表（Stacked List），按 `badge-chip-pill` 语义区分只读状态胶囊、可交互 RAG 碎片、分类标签与溢出计数，并同步清零文库工作区的两项 `axe` 无障碍告警。

## 核心更新

- **统一堆叠列表与响应式列宽**：以单一边框容器 + `1px` 细分隔线替代逐行浮卡阴影（虚拟行高 `92px` / 紧凑 `56px`），合并右侧 `年份 / 导入日期` 为单一右对齐 `tabular-nums` 堆叠列；按 `@container paperlist` 级联降级并在 `<480px` 窄屏将年份内联到作者行；选中行使用左侧 `3px` 品牌色指示条与内缩焦点环（`outline-offset: -2px`）。
- **三层卡片层级与 `badge-chip-pill` 分层**：
  - 主标题为唯一视觉锚点，第 2 层补入期刊/出版物（`作者 · 出版物`），第 3 层合并状态与标签为单行并在无内容时折叠。
  - 移除默认负态噪音胶囊（`MinerU 未解析` 橙色警示、`概览未生成` 灰框）与每行底部的原始磁盘 PDF 路径。
  - 正态 `已解析` / `概览` 与 `检测中` 用全圆角细框 **Pill** + 6px 语义色点；缺 PDF 附件提升为异常 **Pill**（`缺少 PDF`）；RAG 状态改为带 `ChevronDown` 的 `6px` 圆角矩形可交互 **Chip**（补 `aria-expanded` 与键盘/双击防冒泡）；分类标签改为平涂中性微圆角 **Tag**（最多 3 个 + `+N` 溢出 **Badge**），消除与 `概览` 的青色冲突。
- **去死控件、真紧凑模式与热力列减噪**：自动排序下隐藏无效拖拽手柄释放标题宽度；紧凑模式收束为严格 2 行并用无框 `色点 + 短词` 替代孤立圆点；未读文献移除重复 `阅读热力` 标题、厚边框空盒与亮蓝横线，仅保留右对齐静默 `未读` / `—` 与首行基线对齐。
- **文库无障碍清零**：右侧详情 `StatusChip`（`done` / `error` / `running`）改用语义色图标 + `--pq-text` 高对比文字，修复浅色主题对比度不足；文献行 `[data-paper-row-id]` 改为同级拉伸触发器并升级多选复选框为独立 `<button role="checkbox">`，彻底消除 `nested-interactive`。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证

- `npm run lint`：0 错误、187 条警告（阈值 206）。
- `npm run build`（preload + 6 套 tsconfig 含 `checkJs` + Vite）：通过。
- `npm test`：1,817 项（1,807 通过 / 10 跳过 / 0 失败）。
- `npm run mcp:bundle` / `npm run mcp:doctor`：通过（8 pass / 5 warn / 0 fail，文档版本头与仓库 MCP bundle 均为 `v{{VERSION}}`）。
- Electron 隔离实机 `axe` 扫描与双主题截图（含舒适/紧凑、自动/手动排序、多选态与已排除 RAG 按钮）：浅色 `0 violations`、浅色多选 `0 violations`、深色 `0 violations`。

## 验收边界（待安装后抽检）

- 尚未在打包后的 Windows 安装版窗口对真实大文库执行滚动、拖拽排序与多选批量操作手工抽检。
- 非文库模块（设置页、阅读器侧栏等）存量 `--pq-success` 浅底标签未在本轮修改。
- Windows 安装包未代码签名。
