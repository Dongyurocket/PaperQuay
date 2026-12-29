# PaperQuay 全界面 UI 深度审查与优化改善方案

> **文档状态**：五阶段已实施，集成门禁通过 · 验收记录见[变更说明](../changes/2026-12-29-ui-comprehensive-audit.md)
>
> **创建日期**：2026-12-29
>
> **适用基线**：PaperQuay v0.12.1（设计规范依据 [`docs/ui-design-system.md`](../ui-design-system.md)）
>
> **审查范围**：全仓前端 UI（110+ 个组件/样式/状态文件），重点深挖「文献详情右侧栏（Inspector 面板）」，同时完整覆盖应用外壳与通用 UI 原语、文库主视图与弹窗、阅读器/PDF/块视图、AI 侧边栏与 6 大科研模式、统一设置中心、笔记工作区及知识图谱。
>
> **优化目标**：① 减少用户的心智负担；② 提高各种描述的准确性；③ 让交互更优雅、更方便使用；④ 提升界面美观度与视觉层次；⑤ 彻底消除 UI 相关 Bug 并提升 960px 窄窗 / 320px 侧栏 / 双主题 / 高 DPI 适配性。

---

## 一、执行摘要与系统性根因诊断

本次审查采用 **Swarm 多代理分域并行精读源码 + Codex 代码级静态与状态流专项复核（派单 `ui-audit-codex-01`）+ 截图对照复核 + 桌面端 UI 设计模式对标**（参考 `Inspector` 检查器渐进披露、`Disclosure` 手风琴、`Badge / Chip / Pill / Tag` 语义区分、`Segmented Control` 分段切换与极简桌面工作区规范）的方法，共定位到经源码行号验证的 **P0 严重缺陷 19 项、P1 高优体验与一致性问题 52 项、P2 细节打磨 16 项**。

> **只读基线核验（Codex 实跑）**：现有静态守卫测试 `uiDesignTokens.test.ts` / `uiContrast.test.ts` / `windowMinWidth.test.mjs`（25 项）与 `uiA11yI18n.test.ts`（16 项）及 `git diff --check` 均通过；同时也暴露出**守卫盲区**——现有测试未校验 960px / 320px 几何溢出、页面缩放矩阵、以及运行时动态枚举/内部错误码直出。

跨模块归纳后，PaperQuay 当前 UI 体验的核心痛点源于 **五大系统性根因**：

| # | 系统性根因 | 典型表现 | 主要影响目标 |
|---|---|---|---|
| **R1** | **低频运维与调试面板侵入高频主视图** | 文献详情右侧栏中，`PdfQualityPanel`（校验/外部候选/多篇批量）与 `PdfLocatorPanel` 无折叠常驻占半屏以上，把「信息 / 摘要 / AI 概览 / 笔记 / 阅读统计」压到 2 屏之外；知识图谱侧栏塞满 11 组面板与算法遥测（`Hubness (S10)` / `p95 ms`）；设置页混入单文档会话按钮。 | ① 减少心智负担<br>④ 界面美观度 |
| **R2** | **同一能力多入口并存、概念边界与术语分裂** | 详情栏顶部的胶囊栏（已索引 / MinerU / 全文翻译 / AI 概览 / 译版 PDF）与下方展开的「附件」「本地知识库」「RetainPDF 译版」「AI 概览」大面积重复；「全文翻译 / 普通译版 / RetainPDF 译版 / 译版 PDF」让用户难以分辨；笔记侧栏叠放两排互斥筛选芯片；图谱「视图模式」与「视角」冲突。 | ① 减少心智负担<br>② 描述准确性 |
| **R3** | **内部工程黑话直出与文案失真/覆写** | 界面暴露 `? 页`、`归属未知`、`可用`、`凭证复用能力`、`https://api.sili...g-8B::4096`、`mineru-chunks-v7`、`ADR-0003`、`rag_enabled=0`、`vec0`、`bbox`、`parse-edits`、`INTERLINE_EQUATION`；AI 聊天 `useReaderChatLocaleText` 反向词典静默覆写中文按钮文案（把「存为笔记」改成「保存」）。 | ② 描述准确性<br>① 减少心智负担 |
| **R4** | **视觉层级冲突与按钮/令牌原语失守** | 同一屏内出现双实心主按钮（如详情栏 `打开阅读` 与 RetainPDF `开始翻译`）；全仓超 35 处裸写 `className="pq-button"` 漏内边距导致文字贴边塌陷；深色模式下多处把 `--pq-accent` 当实心按钮底叠浅字（对比度 ~1.8:1）；多处卡片套卡片及 Tailwind v3 无效透明度语法（`bg-[var(--pq-surface)]/70`）。 | ④ 界面美观度<br>⑤ Bug 与适配 |
| **R5** | **高频交互断点与窄屏/窄栏适配 Bug** | 详情栏摘要展开后仍被 `line-clamp-3` 死截断、附件 `? 页` 与下方 `16 页` 数据断层、阅读时长显示 `996m 9s`；PDF 划词一次弹出两套互相遮挡的浮层；文库删除静默删除本地 PDF；设置页数值框逐键钳制导致无法输数字、「自定义语言」点击无响应；320px 侧栏误用视口 `sm:` 断点、危险确认默认焦点落右上角 `X` 而非「取消」。 | ③ 交互优雅度<br>⑤ Bug 与适配 |

### 问题严重度分布总览

| 模块 | P0（严重缺陷 / 明显 Bug） | P1（高优体验 / 架构 / 文案） | P2（细节打磨 / 规范对齐） | 合计 |
|---|---:|---:|---:|---:|
| **重点：文献详情右侧栏（截图区域）** | 10 | 17 | 6 | **33** |
| 应用外壳与通用 UI 原语 | 2 | 4 | 1 | **7** |
| 文库主工作区与弹窗（12 弹窗） | 2 | 5 | 1 | **8** |
| 阅读器、PDF 与块视图 | 1 | 5 | 1 | **7** |
| AI 侧边栏与 6 大科研模式 | 2 | 4 | 0 | **6** |
| 统一设置中心（Preferences） | 2 | 6 | 1 | **9** |
| 笔记系统（工作区与侧栏） | 0 | 6 | 3 | **9** |
| 知识图谱（Knowledge Graph） | 0 | 5 | 1 | **6** |
| 跨模块测试与验收守卫盲区 | 0 | 0 | 2 | **2** |
| **总计（按问题组计）** | **19** | **52** | **16** | **87** |

---

## 二、重点审查专题：文献详情右侧栏（截图区域深度重构方案）

> **容器宽度约束**：`DETAILS_PANEL_MIN_WIDTH = 320px`、`DEFAULT = 420px`（`src/features/literature/literatureLibraryUtils.ts:37-39`）。右侧栏本质是窄幅 `Inspector` 检查器，必须遵循「**阅读与理解优先，运维与诊断后置；一屏一主按钮，单一真相来源**」原则。

### 2.1 截图逐区问题诊断（附精确源码定位）

#### A. 头部摘要与操作区（`LiteraturePaperDetails.tsx:177-199, 655-725`）
1. **[P0] 标题单行截断且作者逗号排版错位**（`LiteraturePaperDetails.tsx:196, 669, 673-678`）
   - 主标题套在 `InlineEditor` 的 `<span className="truncate">` 中，320–420px 窄栏仅显示半截，而下方英文副标题却完整折行。
   - 作者列表外层 `flex flex-wrap gap-x-1.5`，内层每个作者项 `inline-flex gap-1` 且把 `,` 写在**后一位**作者前，造成 `Name1  , Name2`（截图可见逗号前大空格），换行时逗号更会掉到下一行行首。
2. **[P1] 年份后出现孤立 `·` 分隔符**（`LiteraturePaperDetails.tsx:680-683`）
   - `paper.publication` 为空白字符串或 `year/publication/doi` 部分缺失时分隔符未按非空数组 `join`，产生截图中的 `2026 ·` 尾随孤点。
3. **[P0] 空 DOI 时点击「添加 DOI」彻底打不开输入框**（`LiteraturePaperDetails.tsx:456-459, 636`）
   - `paper.doi` 为空时点击「添加 DOI」仅设置 `inlineField='doi'`，但 `InlineEditor` 位于 `{paper.doi ? ... : <button>添加 DOI</button>}` 的真分支中，导致状态改变后输入框永不挂载。修复：渲染条件改为 `paper.doi || inlineField === 'doi'`。
4. **[P0] 行内保存绕过乐观并发锁、覆盖外部新分类，且直接暴露内部错误码**（`LiteraturePaperDetails.tsx:186-190, 462-473`、`paperDetailsDraft.ts:137-140, 181-185`、`useMetadataJobs.ts:358-367`）
   - `commitInlineEdit` 提交 `{ paperId, [inlineField]: value }` 时既未携带 `expectedUpdatedAt` 乐观锁，又附带了闭包里的旧 `paper.categoryIds`，一次年份修改即可静默覆盖 MCP 或其他窗口更新后的分类；且校验失败时直接将 `invalid-year` / `invalid-doi` 原始错误码渲染到界面（未复用 `translatedError()`）。
5. **[P0] 编辑表单异步回写静默覆盖用户在等待期间继续输入的草稿**（`PaperEditForm.tsx:112-115, 175-185, 310-312`、`LiteraturePaperDetails.tsx:372-382`）
   - 点击中文标题「AI 翻译」返回前若继续修改其他字段，回调闭包里的 `patch()` 用旧 `draft` 整份覆写草稿；点击「保存修改」期间仅禁按钮未禁输入框，请求完成后父组件直接用服务端返回值重置草稿并关闭编辑态，静默丢弃后续输入。修复：AI 翻译按最新草稿仅合并 `titleZh` 并校验草稿版本；保存期间统一禁用表单或对比草稿版本。
6. **[P1] `InlineEditor` 失焦僵死 + 双语模式编辑字段错位**（`LiteraturePaperDetails.tsx:177-199, 619-622`、`titleDisplay.ts:60-65`）
   - 行内编辑仅绑定 `Enter/Esc`，无 `onBlur`、无可见 `✓/×` 按钮，鼠标点击外部后输入框卡在编辑态；双语模式下主标题展示中文译名 `titleDisplay.primary`，点击编辑却跳成英文原题 `paper.title`。
7. **[P2] 分档按钮 `T1 / T2 / T3 / ref / archive` 缺语义且占 5 格**（`LiteraturePaperDetails.tsx:655-680`）
   - 裸代号中英大小写混杂，语义藏在 `title` 里；且与主操作按钮挤在同一视觉块，增加首屏噪音。

#### B. 顶部状态胶囊栏（`PaperDetailsStatusBar.tsx:145-265`）
5. **[P0] 胶囊功能类型混杂，且与下方三大展开区大面积重复**（`PaperDetailsStatusBar.tsx:249-255`）
   - 5 枚胶囊混装了知识库索引菜单（`已索引 v`）、底层引擎品牌名（`MinerU v`）、瞬时翻译任务（`全文翻译`）、AI 摘要（`AI 概览 v`）、译版文件管理（`译版 PDF v`）。同屏下方又默认展开「附件」「本地知识库」「RetainPDF 译版」「AI 概览」，右上 `⋯` 菜单再重复一遍，同一功能出现 2–4 个入口。
6. **[P1] 概念打架与状态交互割裂**（`PaperDetailsStatusBar.tsx:154-171, 252-254`）
   - 「全文翻译」（段落块译文）与「译版 PDF」（排版 PDF 译版）并排无区分；译版有语言码时第 254 行直接把胶囊文案替换成裸 `zh-CN`；未完成态单击直接触发昂贵 API 调用，完成后点才出菜单；`AI 概览 → 查看` 实际执行 `onOpenPaper` 打开整个阅读器而非定位到下方「AI 概览」区块；`translationDone` 仅存内存状态，切换文献即丢。

#### C. 附件卡片（`PaperAttachments.tsx:250-345`、`AttachmentImpact.tsx:9-13`）
7. **[P0] 附件显示 `? 页` 但下方 PDF 校验显示 `一致 · 16 页`（跨层数据断层）**（`PaperAttachments.tsx:316`、`electron/backend/libraryDatabaseStore.cjs:644-667`、`electron/backend/pdfQuality.cjs:457, 538`）
   - 附件行读取 `item.pageCount`，但普通导入与 `inspectPdfIdentity` 均未把解析出的页数回写到 `attachments.page_count`，且 `paper.pageCount` 未回填到主原文附件，导致长期显示刺眼的 `? 页`。
8. **[P0] 「移除主原文并提升替代版本」存在部分成功状态，第二阶段抛错后恢复不完整**（`AttachmentChangeDialog.tsx:105-124, 163-198, 232-233`）
   - 先提交移除，再单独预览并提交 `set-primary`；当第二阶段请求抛错时落入通用错误处理，未发布第一阶段成功结果也未刷新文献，导致主原文实际已被移除但界面停在旧状态。修复：优先后端原子化，或第一阶段成功后立即记录不可回退结果、第二阶段失败时强制刷新并提示「已移除，提升失败（仅重试提升）」。
9. **[P1] 工程术语直出 + 超长文件名折 3 行 + 裸露路径与 3 处重复复制 + 布局称谓不统一**（`PaperAttachments.tsx:287-339`、`RetainPdfTranslationPanel.tsx:485-491`）
   - 每行把 9 项字段拼成一串，包含内部术语 `归属未知`、`可用`、`普通译版`；同一产物在附件区写「并排对照」而在 RetainPDF 写「双栏对照」；文件名用 `break-all` 无省略号，被右侧 70px 宽的 `更多操作` 文字按钮压成 3–4 行；下方再裸露截断绝对路径与独立 `复制完整路径` 按钮（行菜单和顶栏菜单已有）；标题栏常驻低频 `解绑历史`；点击文件名不能直接打开阅读。

#### D. PDF 校验与候选查找区（`PdfQualityPanel.tsx:455-609`、`PdfLocatorPanel.tsx:16-26`）
9. **[P0] 低频运维/调试控制台未折叠、无卡片边界且占半屏以上**
   - 直接裸铺在附件区下方，即使 PDF 已完好匹配仍常驻展示：`检查 PDF 与题录`、`抽查正文和末页`、`1 / 1`、`查找候选 · {完整长标题}`、`本地目录`、`Zotero 存储目录`、`外部候选来源: DOI / Crossref / CORE`、`查询结构化候选`、免责说明、`用公开 DOI 在浏览器中查询`、`一致 · 16 页`、`查看依据`、`... · 成功`、`复核摘录定位`。
   - 直接后果：把科研用户真正关心的「信息」「摘要」「AI 概览」「关键词与标签」「笔记与引用」「阅读时间」全部挤到需要大幅滚动的最底部。
10. **[P0] 单篇详情栏塞入全库批量操作（`选择多篇`）且同一篇汇报两遍**（`PdfQualityPanel.tsx:519-532, 599-605`）
    - 在 320–420px 单篇检查器里拉出全库勾选列表与 `ledgerEntries` 流水账，破坏「右侧栏 = 当前选中单篇上下文」的心智模型；单篇检查同时输出 `items` 与 `ledgerEntries` 造成重复播报。
11. **[P1] 共享 `target` 导致候选归属串台 + 候选按钮嵌完整长文件名撑破窄栏 + 动态枚举直出**（`PdfQualityPanel.tsx:89-97, 304-396, 403, 519-589`、`index.css:506-513`）
    - 本地候选、外部候选和替换预览共用单一 `target`，先为 A 查本地候选再为 B 查外部候选时 `target` 变为 B 却不清除 A 的本地候选，回到本地候选点击「预览」会将 A 的文件误绑到 B；
    - 「预览 + 完整长文件名」整体放进 `white-space: nowrap; flex-shrink: 0` 的 `.pq-button`，超长下划线文件名直接突破 320–380px 窄栏；
    - 直接输出运行时内部枚举 `result.indexStatus`（如 `waiting-attachment`）与 `file.version`，躲过静态 i18n 检查。修复：移出批量后每组候选绑定不可变 `paperId`，文件名独立放置于 `min-w-0` 文本区，按钮仅写「预览」，枚举全部接入本地化映射。

#### E. 本地知识库与 RetainPDF 译版卡片（`PaperRagPanel.tsx:160-380`、`RetainPdfTranslationPanel.tsx:420-555`、`retainPdfUiState.ts:212-291`）
11. **[P0] 已有译版 PDF 却显示「尚未生成 RetainPDF 译版」+ 绿色主按钮抢视觉焦点**
    - 已有手动/外部译版时 `deriveRetainPdfUiState` 回落 `idle`，界面显示 `尚未生成 RetainPDF 译版。` 并放置实心主按钮 `开始翻译`（`variant="primary"`），与顶栏唯一主按钮 `打开阅读` 争夺视觉焦点，且与上方绿色 `译版 PDF` 胶囊及附件列表自相矛盾。
12. **[P1] 暴露内部技术字段与黑话，且控件布局分裂**
    - `PaperRagPanel` 默认 `<details open>` 展开且无折叠箭头；顶部右侧 `参与检索` 文字与下一行 `role="switch"` 分裂，用户点文字反把面板折叠；暴露 `https://api.sili...g-8B::4096` 与等宽 `mineru-chunks-v7`；底部常驻 3 行 90+ 字机制说明。
    - `RetainPdfTranslationPanel` 常驻展示 `启动 RetainPDF 后将自动检查凭证复用能力。`，以及 `原地重渲染`、`部分组件暂时降级` 等内部术语。

#### F. 折叠内容区、编辑表单与阅读时间（`LiteraturePaperDetails.tsx:788-830`、`PaperEditForm.tsx`、`LiteratureReadingTimeChart.tsx`、`pdfReadingHeatmap.ts:302-312`、`MetadataChipInput.tsx:37-44`）
13. **[P0] 摘要展开后仍被 `line-clamp-3` 强制截断且无展开全文按钮**（`LiteraturePaperDetails.tsx:799`）
    - 默认折叠的「摘要」点开后永远只看得到前 3 行，成为典型功能性 UI Bug。
14. **[P1] 320px 窄栏误用视口断点 `sm:grid-cols-2/3`、阅读时长未进位小时、图表零值柱失真**
    - 桌面窗口宽 ≥ 960px 必然触发 `sm:`，导致 320px 右侧栏内被强行挤出 2–3 列；「最后阅读」时间戳在硬编码 `grid-cols-2` 中被截断无 `title`。
    - `formatReadingDuration` 未计算小时，输出 `996m 9s`（应为 `16h 36m`）；`ReadingAnalyticsModal` 显示 `996 分钟`。
    - `LiteratureReadingTimeChart` 外套折叠区「阅读时间」+ 内套 `.pq-card`「阅读时间图」（12px 宽字距易误读成「阅读时间圈」）；未读 0ms 柱子被 `Math.max(6, ...)` 强画 6px 高度；无 X/Y 轴刻度；且阅读热力图颜色（`pdfReadingHeatmap.ts:14-16, 46-66`）使用固定 RGB 数组直写内联样式，绕过主题令牌，深色主题下深紫色辨识度偏低。
15. **[P1] 「笔记与引用」名实不符、编辑表单沉底且无折叠箭头、标签输入未拦截 IME**
    - 仅有引文时仍标题「笔记与引用」且缺一键复制；点「编辑」后表单沉在 5 个运维卡最下方，`EditGroup` 与作者展开项隐藏了原生三角却无 `ChevronDown`；`MetadataChipInput` 漏 `isImeComposing(event)` 导致中文选词按 Enter 误截断标签；另有 12 处裸 `className="pq-button"` 漏内边距（`PaperAttachments:410-416`、`AttachmentChangeDialog:221-329`、`AttachmentImpact:78`、`AttachmentPreview:21-23`、`ReadingAnalyticsModal:66`）。

---

### 2.2 文献详情右侧栏：目标信息架构（Before → After）

```text
【现状（Before）：运维主导，2.5+ 屏超长堆叠】          【目标（After）：阅读与理解优先，首屏即核心】
┌───────────────────────────────────┐                ┌───────────────────────────────────┐
│ 标题（单行截断）           ☆  ··· │                │ 标题（最多3行完整折行，支持行内编辑）☆ ···│
│ 英文副标题                         │                │ 英文副标题（双语模式下显示）         │
│ Author1  , Author2 · 2026 ·       │                │ Author1, Author2 · 2026 · Journal │
│ [打开阅读] [编辑] [引用]           │                │ ───────────────────────────────── │
│ [T1][T2][T3][ref][archive]        │                │ [■ 打开阅读]  [编辑] [引用] [T1 精读▾]│
│ ───────────────────────────────── │                │ ───────────────────────────────── │
│ [已索引v][MinerUv][全文翻译][AI概览v]│               │ 状态摘要条（4枚统一语义胶囊，无重复）│
│ [译版 PDF v]                       │                │ [解析✓▾][概览✓▾][译版✓▾][知识库✓▾]  │
│ ───────────────────────────────── │                │ ═════════════════════════════════ │
│ [附件卡：3行文件名+?页+归属未知+   │                │ ▼ 摘要（有内容默认展开，完整阅读）   │
│  截断路径+复制完整路径+更多操作]    │                │ ▼ AI 概览（有内容默认展开，无则1行入口）│
│ ───────────────────────────────── │                │ ▼ 题录信息（@container 自适应1/2列） │
│ [裸露 PdfQualityPanel：占半屏！]   │                │ ▼ 关键词与标签（去冗余间距，整洁排布）│
│  检查PDF/选择多篇/1/1/查找候选/    │                │ ▸ 备注与引文（独立子标题 + 一键复制）│
│  本地目录/Zotero/DOI/Crossref/     │                │ ▸ 阅读统计（16h 36m + 清晰刻度单卡） │
│  CORE/浏览器查询/一致·16页/成功    │                │ ═════════════════════════════════ │
│ [裸露复核摘录定位]                 │                │ ▼ 附件（紧凑2行/文件）  [+添加][工具▾]│
│ ───────────────────────────────── │                │   主原文 · 2026_Critchfield...pdf ···│
│ [默认展开 本地知识库：暴露URL/v7   │                │   16 页 · 1.7 MB（仅异常时标红）     │
│  + 3行长说明书]                    │                │   译版 · 2026_Critchfield...pdf  ···│
│ ───────────────────────────────── │                │   中文 · 16 页 · 1.3 MB             │
│ [RetainPDF 译版：凭证复用+绿主按钮] │                │   (异常/待复核时才浮现1行轻量告警条)  │
│ ───────────────────────────────── │                │ ───────────────────────────────── │
│ ▸ 信息 / ▸ 摘要(3行截断!) /        │                │ ▸ 本地知识库  [已索引]  [参与检索开关]│
│ ▸ AI概览 / ▸ 关键词 / ▸ 笔记与引用 │                │ ▸ RetainPDF 排版译版  [已有译版]     │
│ ▸ 阅读时间（996m 9s）              │                │   (以上两项默认折叠，任务中/异常自动展开)│
└───────────────────────────────────┘                └───────────────────────────────────┘
```

### 2.3 低频运维能力收纳映射表

| 原常驻占用主屏的能力 | 重构后收纳入口 | 异常 / 需介入时的主动兜底 |
|---|---|---|
| `PdfQualityPanel`（单篇题录校验 / 本地目录 / Zotero 目录 / DOI·Crossref·CORE 候选查询） | 附件卡片标题栏 **`工具 ▾ → 检查与补齐 PDF…`**（弹窗或抽屉） | 主原文缺失或校验异常时，在「附件」卡顶部展示 1 行轻量告警条 + `去修复` 按钮 |
| `PdfQualityPanel` 的 **`选择多篇`**（全库批量校验 + 流水账） | **彻底移出单篇详情栏**，并入文库顶栏「工具 → PDF 批量校验 / 资产体检」 | — |
| `PdfLocatorPanel`（`复核摘录定位`） | 附件标题栏 **`工具 ▾ → 复核摘录定位`** | 仅当 `pendingReviewCount > 0` 时在附件卡内展示带计数的提示条 `有 N 处摘录待复核` |
| `PaperAttachments` 的 **`解绑历史`** | 附件标题栏 **`工具 ▾ → 解绑历史 (N)`** | 仅存在历史记录时显示计数 |
| 每行裸路径 + 独立 **`复制完整路径`** 按钮 | 保留在附件行 **`···` 菜单**内（悬浮文件名可看完整路径） | — |
| `PaperRagPanel` 的 **`embeddingModelKey` / `extractorVersion` / 3 行机制说明** | 折叠进「技术详情」子项与 `?` 帮助提示；模型展示可读短名 | 索引失败或过期时自动展开错误原因与一键修复按钮 |

### 2.4 详情栏核心文案与视觉层级重写对照表

- **按钮层级铁律**：整栏仅 **`打开阅读`**（编辑态切换为底部 `保存修改`）使用实心主按钮 `variant="primary"`；`编辑`、`引用`、`添加`、`重建索引`、RetainPDF `开始翻译 / 重新生成` 统一使用 `Button size="sm" variant="secondary"`；行尾操作统一用 `IconButton size="sm"`；不可逆操作（`删除文献`、`清除索引`）用 `danger`。

| 组件 | 现状文案 / 展示 | 缺陷诊断 | 目标重写文案 / 展示 |
|---|---|---|---|
| `LiteraturePaperDetails` | `T1` / `T2` / `T3` / `ref` / `archive` | 缺语义、大小写混杂、占 5 格 | 紧凑下拉：`T1 核心精读` / `T2 重点参考` / `T3 一般了解` / `工具参考` / `仅存档`（收起态显示 `T1 精读 ▾`） |
| `PaperDetailsStatusBar` | `MinerU v` / `全文翻译` / `zh-CN v` | 引擎名混业务名、两翻译打架、裸语言码 | `PDF 解析` / `段落译文` / `译版 PDF · 中文` / `知识库 · 已索引` |
| `PaperAttachments` | `? 页 · 归属未知 · 可用` | 缺失值直出、内部词、正常态冗余 | 已知页数才显示 `16 页`；移除 `可用` 与 `归属未知`；异常时标红 `文件缺失` / `无权限` / `已损坏` |
| `PaperAttachments` | 行尾 `更多操作` + 行内 `复制完整路径` | 挤占窄栏、菜单重复 | 行尾 `···` 图标按钮；单击文件名直接打开阅读；路径复制仅留菜单内 |
| `PaperRagPanel` | `https://api.sili…g-8B::4096` / `mineru-chunks-v7` | 泄露 API 域名与内部版本 | 展示纯模型短名（如 `Qwen3-Embedding-8B`）；抽取器移入「诊断详情」 |
| `PaperRagPanel` | 顶部右侧 `参与检索` + 下行 Switch | 文字与控件分离导致误折叠 | 同行展示 `[切换开关] 参与检索`（阻止事件冒泡）+ 统一 `ChevronDown` 箭头 |
| `RetainPdfTranslationPanel` | `启动 RetainPDF 后将自动检查凭证复用能力。` | 内部跨进程架构术语 | **隐藏**；仅在启动失败需用户配置时提示「请在设置中填写 RetainPDF 服务密钥」 |
| `RetainPdfTranslationPanel` | 已有译版时：`尚未生成 RetainPDF 译版。` + 绿主按钮 `开始翻译` | 与附件区自相矛盾、抢主焦点 | `已有译版 PDF（非 RetainPDF 生成）` + 次级按钮 `用 RetainPDF 重新生成` |
| `RetainPdfTranslationPanel` | `原地重渲染` / `部分组件暂时降级` | 工程黑话 | `仅重新排版渲染` / `服务运行受限，仍可提交翻译` |
| `LiteraturePaperDetails` | `笔记与引用`（仅有一条引文） | 名实不符、缺快捷复制 | 按实际内容分节：`文献备注` 与 `引用格式`（右上角提供一键复制按钮） |
| `LiteratureReadingTimeChart` | 外层 `阅读时间` + 内层 `阅读时间图` + `996m 9s` | 双标题、易误读“阅读时间圈”、未进位小时 | 外层统一 `阅读统计`，去除嵌套 `.pq-card`；主指标 `16h 36m`（<1h 用 `36m 12s`）；零值柱 2px 底线并补 `首页 / 50% / 末页` 刻度 |

---

## 三、全界面分模块审查结果与优化方案

### 3.1 应用外壳与通用 UI 原语（`src/app/App.tsx`, `src/ui/*`, `src/components/*`）

| 严重度 | 源码位置 | 发现的问题与根因 | 优化方向与落地措施 | 对应目标 |
|---|---|---|---|---|
| **P0** | `src/components/ModelPresetPicker.tsx:146-149` | 选中模型图标块使用 `bg-[var(--pq-accent)] text-[var(--pq-accent-button-text)]`，深色主题下亮青 `#2dd4bf` 叠 `#ecfeff` 对比度仅 ~1.8:1，图标几乎不可见（违反规范 §1.4）。 | 改用实心按钮级令牌 `bg-[var(--pq-accent-button-bg)] text-[var(--pq-accent-button-text)]`。 | ④ ⑤ |
| **P0** | `src/ui/dialog.tsx:199-237, 298-334` | ① `Dialog` 打开后自动聚焦首个可聚焦元素，导致 `ConfirmDialog` 危险确认时焦点落在右上角 `X` 而非「取消」按钮（违反 §7.3）；② 面板无默认 `max-h-[calc(100vh-2rem)]` 与滚动兜底，720px 高屏下长弹窗上下截断；③ `ConfirmDialog` 按钮使用裸 `pq-button px-4 py-2.5`（~40px）未用 `Button`。 | 为 `Dialog` 增加 `initialFocusRef`（`ConfirmDialog` 在 `danger` 时默认聚焦「取消」）；面板默认加 `max-h-[calc(100vh-2rem)] overflow-y-auto`；确认框按钮迁至 `Button size="md"`。 | ③ ④ ⑤ |
| **P1** | `src/ui/commands.ts:183-195` & `commandPalette.tsx:42, 53, 152, 174` | `CommandPalette` 打开后被 `hasActiveModalDialog()` 提前拦截，导致二次按 `Ctrl/Cmd+K` **无法关闭命令面板**；`command.subtitle` 参与搜索但从未渲染；分组按字母乱序且全复用 `<Command />` 图标。 | 将 `mod+k` 开关判断移至 `dialogOpen` 早退前（仅顶层即命令面板时关闭）；渲染 `subtitle`、固定业务分组顺序并区分分组图标。 | ① ③ ⑤ |
| **P1** | `ModelPresetPicker.tsx:86-112, 178-198` & `ReasoningEffortPicker.tsx:148-208` | `ModelPresetPicker` 缺 `Esc`/方向键/焦点归还，`title` 不显示当前已选模型；`ReasoningEffortPicker` 仅靠大脑图标看不出当前档位、英文直出 `XHigh`/`Max`、按 `Tab` 不关 Portal；两组件硬编码 `shadow-[0_18px_48px_rgba(...)]` 与 `h-9/h-10`。 | 补全键盘导航与 `Tab/Esc` 关闭；`title` 显示 `${label}: ${current}`；推理档位补短标与英文 `Extra High`；统一 `var(--pq-shadow-float)` 与 `32px` 高度。 | ② ③ ④ ⑤ |
| **P1** | `src/ui/taskCenter.tsx:107-124` & `src/ui/toast.tsx:122-196` | `TaskCenter` 固定 `bottom-4 left-4` 压住 52px 左侧栏与分类底栏；`Toaster` 固定 `bottom-4 right-4` 直接盖住 AI 侧栏发送按钮；同时有运行中与失败任务时标题掩盖失败；失败项 60s 内不可手动清除；Toast 边框误用 10% 透明底色令牌且悬停不暂停自动消失。 | `TaskCenter` 左偏避让 Rail（`left-[64px]`）、标题显示「N 运行 · M 失败」并补失败清除钮；`Toaster` 迁至顶部右上安全区（或避让底栏）、支持悬停暂停、边框改 `color-mix(..., 28%)`。 | ③ ④ ⑤ |
| **P1** | `src/app/App.tsx:46, 173-177, 310-345, 424-449` & `TabItem.tsx:37-130` & `TabBar.tsx:249` | 阅读论文标签时顶栏徽章仍显示「文库」，左侧 Rail「文库」高亮却点击会跳回首页且缺 `aria-current`；「图谱」vs「知识图谱」命名分裂；主题三态循环 tooltip 未写下次切换目标；`TabItem` 缺截断 `title` 与中键关闭，`home` 固定 `w-[164px]` 在 960px 浪费宽度，`TabBar` 激活新标签不自动滚入视口。 | 区分阅读态顶栏提示；全仓统一「知识图谱」命名与三态主题提示；补 `TabItem` `title`、中键关闭与自适应首页宽；激活标签自动 `scrollIntoView`。 | ① ② ③ ⑤ |
| **P2** | `src/ui/menu.tsx:47-61, 147-153` | `estimateMenuHeight` 未按 `min(420px, 100vh-32px)` 封顶导致长菜单贴底多跳空隙；`checked` 项未内置默认勾选图标。 | `clampPosition` 封顶估算高度；为 `checked` 内置 `<Check />` 视觉。 | ③ ⑤ |

---

### 3.2 文库主工作区与弹窗（`src/features/literature/*`，不含详情栏）

| 严重度 | 源码位置 | 发现的问题与根因 | 优化方向与落地措施 | 对应目标 |
|---|---|---|---|---|
| **P0** | `LiteratureLibraryView.tsx` & `hooks/useBatchOperations.ts:302, 344` | **高危数据安全缺陷**：右键菜单写「删除文献记录」，但在「所有文献」视图删除（含批量）静默置 `deleteFiles = true` 一并物理删除本地 PDF，且确认框无复选框可取消删文件；在自定义分类中删除也直接删全库记录而非移出分类。 | 删除确认框默认 `deleteFiles = false` 并提供显式「同时删除本地 PDF 文件」复选框；在自定义分类视图中区分「从当前分类移出」与「永久删除文献」。 | ② ③ |
| **P0** | `ComparisonMatrixModal.tsx:79, 135, 147-243` | ① 16+ 处裸 `pq-button`/`pq-input`/`pq-chip` 零内边距压扁，「删除矩阵」无危险色；② 左上角 `<th>` 未设 `sticky left-0`、首列无 `z-index` 导致滚动错位遮挡；③ 单元格编辑态按 `Esc` 无法退出并锁死关窗，空单元格用正文色写「编辑」与内容混杂，溯源暴露内部 `blockId`；④ 未预先多选 ≥2 篇打开即成死胡同。 | 统一迁至 `Button`/`.pq-input`；补齐冻结行列 `sticky` 与 `z-index`；补 `Esc` 退编辑、弱化空态、隐藏 `blockId`、支持弹窗内选论文。 | ① ② ③ ④ ⑤ |
| **P1** | `LiteraturePaperRow.tsx:216-225, 377, 447-596, 644` | **深色对比度 Bug**：多选框选中态写 `bg-[var(--pq-accent)] text-[var(--pq-accent-button-text)]`（深色 ~1.7:1）；紧凑态 `ragStatus==='ready'` 变静态不可点且隐藏 `none/pending`；缺 PDF 存在 3 套叫法，缺年份硬编码 `'n.d.'`；状态胶囊混用 3 种高度圆角。 | 复选框改 `--pq-accent-button-bg`；统一紧凑/舒适态 RAG 入口、缺失文案与胶囊规格；`'n.d.'` 改 `l('年份未知', 'n.d.')`。 | ② ③ ④ ⑤ |
| **P1** | `LiteratureLibraryView.tsx`（三栏拖拽 / 批量栏 / 960px 抽屉） | 右侧详情分隔条 `right: calc(...)` 配 `-translate-x-1/2` 导致热区左偏 16px；960px 抽屉态左分隔条 `z-40` 高于抽屉 `z-30` 且抽屉无焦点管理，单击行即弹半屏抽屉遮挡列表；批量栏「对比矩阵」裸按钮塌陷、「移动到分类…」实为追加且缺层级缩进、1040px 下「删除/取消」滚出视口。 | 分隔条改 `translate-x-1/2`；抬高抽屉 z-index 并加焦点管理，窄屏改显式按钮打开详情；批量栏迁至 `Button size="sm"`、文案准确化并锁定取消/删除常驻。 | ① ② ③ ④ ⑤ |
| **P1** | `LiteratureToolbar.tsx:67-194` & `LiteratureFilterPopover.tsx:91-298` | Toolbar 重复监听发双份 Toast、`rapid` 分拣双 state 不同步、引文导入重复；FilterPopover 即时生效却放「应用」按钮、`z-[10001]` 盖过 `Dialog(z-120)`、按 `0–5` 穿透误改背后分档、`<legend>` 被 `<div>` 包裹破坏无障碍、「知识库已排除」与「RAG 已索引」可互斥同选。 | 去重 Toast 与 `rapid` state；Popover 降为 `z-[110]` 并隔离快捷键、底栏改「完成」、补非法年份提示与互斥筛选项联动。 | ① ② ③ ④ ⑤ |
| **P1** | `LiteratureCategorySidebar.tsx:266-579` | 混用「知识库 / RAG / 不入库」，「设为仅存档」与文献分档 `archive 仅存档` 重名；分类与智能视图管理全藏右键无 `⋯` 按钮；深层级缩进 `10 + depth*18px` 在 180px 窄栏压扁名称；`role="treeitem"` 挂在不可聚焦 `<div>`。 | 统一术语「本地知识库 / 默认不入知识库」；补 hover/focus-within `⋯` 按钮；封顶最大缩进并修正树形 ARIA 焦点结构。 | ① ② ③ ⑤ |
| **P1** | 7 个导入/语言/治理弹窗（`ImportConfirmationDialog`, `CitationImportModal`, `DuplicateMergeModal`, `MissingCitedPapersModal`, `TranslatedPdfLanguage*Dialog`, `MetadataParseDialog`, `PdfAssetAuditDialog`, `PdfFilenameNormalizeDialog`） | 批量导入缺统一分类与折叠、英文 `1 PDFs` 错；引文导入解析 DOI 重置用户勾选、0 条成功弹 success Toast、关闭不清空草稿；重复合并暴露内部 `paper.id`、裸 `pq-button` 塌陷；译版语言弹窗暴露 `BCP 47` 且覆写旧译版只写「附加」；`MetadataParseDialog` 写无效类 `h-4.5 w-4.5` 图标放大至 24px；资产体检 `border-[var(--pq-danger)]/30` 透明失效且破坏 `thead sticky`；改名弹窗表头全选跨 Tab 静默勾原版、单篇范围暴露「回滚全库上次批量操作」、暴露 `operationId / hash 不符 / 旁挂 JSON`。 | 逐弹窗修复状态重置、Tab 作用域全选、单篇回滚隔离、表单校验禁用态、删除 `BCP 47`/`operationId`/`旁挂 JSON` 等黑话，全部迁至 `Button`/`IconButton` 与单滚动容器。 | ① ② ③ ④ ⑤ |
| **P2** | `LiteraturePaperList.tsx`, `CitationExportModal.tsx` | 空库卡无直达导入按钮、空分类显示「显示全部 0 篇」；引文导出暴露「MCP 导出引擎」且「立即同步」与「一键复制」双主按钮冲突。 | 补空库导入按钮与准确空态文案；去技术词并保留单一主按钮。 | ② ③ ④ |

---

### 3.3 阅读器、PDF 与块视图（`src/features/reader/*`, `src/features/pdf/*`, `src/features/blocks/*`）

| 严重度 | 源码位置 | 发现的问题与根因 | 优化方向与落地措施 | 对应目标 |
|---|---|---|---|---|
| **P0** | `PdfViewer.tsx:308-311, 971-974` & `readerSelectionQuickActions.tsx:314-368, 439-520` | **划词双浮层冲突**：在文库论文 PDF 内划词同时触发 `PdfSelectionActions`（`z-[10001]`）与 `SelectionQuickActions`（`z-[10000]`），一次划词弹出两套功能重叠且互相遮挡的浮层；`SelectionQuickActions` 堆 6 个大按钮（4 个同 accent 色打架），普通段落也写死「向 AI 提问此图/表/公式」，圆角 `rounded-[20px]` 偏离规范。 | 合并为单一划词浮层（高亮色点/便签内联）；精简为 3–4 个主动作并迁至 `Button size="sm"`；按 `blockType` 精准措辞（段落 vs 图/表/公式）。 | ① ③ ④ ⑤ |
| **P1** | `Reader.tsx:1544-1556`、`ReaderWorkspace.tsx:1007-1020`、`BlockViewer.tsx:773-783` | 三处私自 `window.addEventListener('keydown')` 监听 `Escape`（违反 §2.5）：设置窗开子弹窗按 `Esc` 穿透关闭整个设置窗；沉浸模式按 `Esc` 关 `PdfFindBar`/划词浮层连带误退沉浸。 | 删除 `Reader.tsx` 自建监听交由 `Dialog` 栈管理；沉浸与块选退场统一检测 `defaultPrevented` 及活跃浮层 `[role="dialog"],[role="menu"],[data-testid="pdf-find-bar"]`。 | ⑤ |
| **P1** | `readerWorkspaceHeader.tsx:110-189` & `TranslatedPdfPane.tsx:77-245` | 不可对照时把长说明 `PDF 对照（本地文献可附加翻译版 PDF）` 直接塞进 `mode.label` 撑爆 40px 顶栏；版本 `<select>` 写 `outline-none` 丢失焦点环；译版窗格工具行全用 `h-6`（24px）与左栏 32px 不齐，960px 双栏下「滚动同步」被裁切；`zoomLabel` 冻结在 `useState` 切语言不更新；`retainpdf` 大小写不统一。 | 分离短 `label` 与 `title`；补焦点环；译版工具行迁至 `Button`/`IconButton`（32px）+ 窄栏溢出菜单；改派生 `zoomLabel`。 | ② ④ ⑤ |
| **P1** | `PdfThumbnailSidebar.tsx:62-214`、`PdfViewer.tsx:733-902`、`PdfAnnotationsBookmarksSidebar.tsx:41-75` | `PdfThumbnailSidebar` 4 处漏译中文（`l('Outline','Outline')` 等）且含 `bg-white`、`dark:border-white/10` 与硬编码紫阴影；左侧 3 按钮风格割裂且 `aria-pressed` 未判 `!collapsed`；批注/书签栏裸 `.pq-button` 0px 内边距塌陷、切换页签无选中态、删书签无确认、无空态。 | 补全中文与 `--pq-*` 令牌；统一 `IconButton` / `Button size="sm"`；补书签空态与确认保护。 | ② ③ ④ ⑤ |
| **P1** | `PdfViewerToolbar.tsx:357-675`、`PdfOutlinePanel.tsx:179-369`、`PdfReadingHeatmapBar.tsx:96-107` | 工具栏硬编码 `Ctrl+F`、窄栏批注进 `⋯` 后颜色圆点仍孤立占宽、导出写底层词「压平标注 PDF」、页码 blur 不跳页；目录搜索框 `outline-none` 无焦点环且 208px 窄栏下 3 按钮把标题压剩 ~30px；热力条含硬编码 `rgba`、`outline-none`，且同时绑 `onClick`+`onPointerDown` 触发双次跳转、键盘 Enter 误跳 0%。 | 颜色随工具折叠；搜索框迁至 `.pq-input`、目录操作改 hover/单菜单；热力条改 `role="slider"` + 方向键并清除硬编码色。 | ① ② ③ ④ ⑤ |
| **P1** | `BlockViewer.tsx`、`BlockReparseModal.tsx`、`ParseEditsDialog.tsx`、`LongDocOverviewPanel.tsx` | 暴露内部黑话：`下一处 `（替换符）、`parse-edits 覆盖`、`reasoning_effort=low`、`已落盘`、`有效 bbox`、`rag_enabled = 0`、原始 `INTERLINE_EQUATION`；`BlockViewer` 40px 悬浮胶囊工具行与左栏 36px 通栏错位，右键 12 项无分组且重复图标+`✨`；`BlockReparseModal` AI 重析完成不切回编辑页签；`ParseEditsDialog` 含 `bg-white` 且条目不可点击定位；`LongDocOverviewPanel` 存在死代码分支。 | 统一 36px 通栏、`Button`/`.pq-input`/`--pq-*`；全面清洗内部术语与本地化块类型；右键分 3 组去重；AI 重析完成自动引导/切入编辑。 | ① ② ③ ④ ⑤ |
| **P2** | `readerWorkspaceHeader.tsx:320`、`OverviewFilesCard.tsx:31-45`、`ReaderWorkspace.tsx:1098`、`readerFloatingAssistantPanel.tsx:249`、`PdfFindBar.tsx:216`、`MultiBlockSelectionBar.tsx:119` | `ⓘ` tooltip 误植文库文案；概览文件卡多译版不标语言且未附加写「未找到」；沉浸退出钮遮挡底部；浮动助手在 960px 默宽 760px 遮屏；查找栏无「无匹配/已回绕」反馈；多块选择列表仅显示 `#1 · P2 · text` 缺摘要预览。 | 修正 tooltip 与文件卡文案；浮动助手按视口动态钳制宽度；补查找状态与多块首行摘要。 | ② ③ ④ ⑤ |

---

### 3.4 AI 侧边栏与 6 大科研模式（`AssistantSidebar*`, `src/features/reader/chat/*`）

> 结合历史反馈：用户明确期望 6 个内置科研模式（`/xray`、`/card`、`/audit`、`/synthesize`、`/idea`、`/polish`）能清晰区分「**可直接一键运行（留空即可发送）**」与「**必须提供素材（需输入想法/草稿）**」，并给出明确占位符与示例问法。当前虽已引入 `inputPolicy`，但仍存在以下 6 处关键断点：

| 严重度 | 源码位置 | 发现的问题与根因 | 优化方向与落地措施 | 对应目标 |
|---|---|---|---|---|
| **P0** | `src/features/reader/chat/chatHelpers.ts:171-184`（波及 `ChatMessageRow:419`、`assistantSidebarChat:435`、`ChatHistoryPopover:467`） | **中文文案静默覆写 Bug**：`useReaderChatLocaleText()` 在中文态下优先查旧词典 `translateReaderChatEnglish(en) ?? zh`，静默覆盖调用方显式中文！把 `l('存为笔记', 'Save')` 改成歧义的「保存」，`l('新建会话', 'New Chat')` 改成「新对话」，`l('删除会话', 'Delete chat')` 改成「删除对话」。 | 移除 `READER_CHAT_ZH_COPY` 反向覆写，直接复用全局 `useLocaleText()`。 | ② |
| **P0** | `ChatMessagePrimitives.tsx:125-178` & `SelectedPapersScopePopover.tsx:168` | ① 行内引用卡片 `[Sn]` 用 `absolute bottom-full` 置于 `overflow-y-auto` 容器内，贴边时直接被裁切，且 `role="tooltip"` 内嵌 3 按钮仅支持 hover、键盘完全不可达；② 选定文献弹窗 `w-[340px]` 挂在换行胶囊上，408px 窄栏右侧直接溢出视口，`<select>` 无焦点环。 | 两处均改用 Portal + `placeAnchoredMenu` 视口钳制；引用卡片改支持点击/聚焦的 Popover 并补齐焦点环与 `aria-label`。 | ③ ⑤ |
| **P1** | `QaResearchModeBar.tsx:26-37, 139-213`、`QaComposerBar.tsx:222-246, 608`、`qaResearchSkills.cjs` | **6 大科研模式体验断点（5 项）**：① 空态卡片对 `/synthesize` 只标「多文献」覆盖了「可直接发」，下拉菜单反过来只标「可直接发」漏标「多文献」；② 单篇点 `/synthesize` 后切「选定文献」立刻撞二道报错「请先选择至少 1 篇」，既不自动展开选文框也不给一键「切至全库」；③ 408px 默认窄栏落入 `compactComposer(≤540px)`，隐藏了「运行/发送」文字且 `required` 禁用态 `title` 仍写「发送」不解释缺素材；④ `/idea` `/polish` 填入 `【在此填写思路】` 骨架后发送钮立刻可点，误按 Enter 直接把未填占位符发给模型；⑤ 留空运行 `optional` 模式看不到默认指令，斜杠标题英文态输出中文全角括号 `Research modes（6）`。 | ① 拆分为**双徽标**（`可直接运行` / `需提供素材` + `多文献`）；<br>② `/synthesize` 范围不适用时并列提供「选择文献（自动展开选文框）」与「切至全库」；<br>③ `optional` 模式在条内提供醒目 **`直接运行`** 按钮与默认提示折叠预览；<br>④ `required` 模式检测到未替换 `【...】` 占位符时温和提示补全后再发，禁用 `title` 明确提示“请先输入你的想法或草稿”；<br>⑤ 修复全角括号。 | ① ② ③ |
| **P1** | `QaComposerBar.tsx:311-595` & `QaResearchModeBar.tsx:446-678` & `chatHelpers.ts:24` | `CHAT_COMPOSER_COMPACT_WIDTH=540` 导致默认 408px 侧栏把科研模式、RAG、HTML 预览、截图全藏进 `+` 且无任何激活红点/计数；`+` 内无「退出模式」与选中高亮；≤360px 思考强度退化为盲循环 `Bot` 钮（切一次需点多次且每次关菜单）；`@` 指令菜单（`@chapter/@page/@refs/@notes`）**完全无键盘导航**，按 Enter 直接误发未完 `@`；按钮写死 `h-10/h-11` 且暗色聚焦边框极弱。 | 外露核心「科研模式」入口或在 `+` 上加激活角标；`+` 内补退出模式与高亮、思考强度改子列表；为 `@` 菜单补齐 `↑↓ / Enter / Esc`；按钮对齐 32px 并给 `.pq-chat-composer:focus-within` 加 `--pq-accent` 焦点环。 | ① ③ ④ ⑤ |
| **P1** | `AssistantSidebar.tsx:422-529`、`assistantSidebarChat.tsx:354-545`、`assistantSidebarPrimitives.tsx:41-687` | 右侧 Rail 全部图标误用无效类 `h-4.5 w-4.5` 回退为 24px 且缺 `aria-label/aria-pressed`；Chat 顶栏塞 7 图标+模型选择器在 320–408px 挤压无 `⋯` 且隐藏当前会话标题；空态同时堆叠模式+快捷模板+3 条双列建议卡（留孤儿卡）；`SectionCard` 用 `xl:flex-row` 致 960–1279px 折叠钮掉行；`MetadataPanel` 暴露 `JSON/块数量` 且双层滚动；`SelectionPanel`「立即翻译」在未配置 AI 或翻译中未禁用。 | 修 `h-[18px] w-[18px]` 与无障碍属性；低频导出/存笔记/弹出收入顶栏 `⋯` 并显示当前会话短标题；空态精简为单列+点击聚焦；`SectionCard` 常驻单行；通俗化信息面板并补「立即翻译」禁用态。 | ① ② ③ ④ ⑤ |
| **P1** | `ChatMessageRow.tsx:266-464`、`ChatHistoryPopover.tsx:203-378`、`RetrievalTraceBlock.tsx:55, 102`、`RagIndexProgressBanner.tsx:108-123` | 回答操作栏依赖 `group-hover` 导致长回答滚到底部操作栏隐形，删除单轮消息无确认直删；`+{n} 条已检索` 不可点击展开；历史重命名按 `Esc` 穿透关掉整个弹窗；检索轨迹直出原始工具名 `activeStep.tool` 与 `JSON.stringify(argsPreview)`；RAG 进度条未传 `documentKey` 与左下任务中心重复播报。 | 最新回答操作栏常显、删除接 `confirmAction()`、支持展开隐藏引用；重命名 `Esc` 加 `stopPropagation`；将检索工具与参数映射为人话；按文档去重进度播报。 | ① ② ③ ⑤ |

---

### 3.5 统一设置中心（`ReaderPreferencesWindow`, `src/app/settings/*`）

| 严重度 | 源码位置 | 发现的问题与根因 | 优化方向与落地措施 | 对应目标 |
|---|---|---|---|---|
| **P0** | `readerPreferencesContent.tsx:1856-1863, 2070-2106, 2270-2276, 2625-2658, 2993-3002, 1076-1089` | **数值框逐键钳制 Bug**：`onChange` 立即 `Math.max/min`，清空即回弹默认值（如想改超时 `30` 输 `3` 瞬间变 `10` 再拼成 `100`）；反观 Vault 同步间隔完全无校验可写 `0`。与同页 `PresetNumberField`（失焦提交）行为割裂。 | 全量数值框统一复用失焦/回车提交的 `PresetNumberField`，并补齐范围轻提示。 | ③ ⑤ |
| **P0** | `readerPreferencesContent.tsx:2878-2913` | **「自定义语言」下拉选项彻底失效**：`<SettingsSelect>` 选 `custom` 时 `onChange` 写死 `if (value === 'custom') return;`，下拉框弹回原值且右侧输入框不聚焦。 | 选中 `custom` 显式进入自定义态并自动聚焦自定义语言输入框（非 custom 态可隐藏输入框降噪）。 | ③ ⑤ |
| **P1** | `readerPreferencesContent.tsx:207-305, 2002-2006`、`ReaderPreferencesWindow.tsx:106`、`docs/ui-design-system.md:208` | 侧栏实为 3 组 11 项（文档写 10 项），窗口副标题漏列备份/存储/MCP/更新；「已授权文件夹」藏在「存储治理」顶部但标题与副标题只字未提，用户找不到撤销目录权限入口。 | 更新窗口副标题与分区说明（显式标明「存储与目录权限」或独立导航项），同步更新设计文档。 | ① ② |
| **P1** | `readerPreferencesContent.tsx:1129-1137, 1192-1219`、`PdfNamingSettingsSection.tsx` | 「默认文献存储文件夹」行内硬塞主色调「解析全部元数据」按钮；庞大的 PDF 命名规则区排在「自动重命名 PDF」开关**上方**且关闭时不折叠；未说明全局即时生效规则。 | 「解析全部元数据」迁至 OpenAlex 元数据源分组；「自动重命名 PDF」开关置顶，关闭时收起规则区，高级正则默认折叠；顶栏补「修改自动保存」微提示。 | ① ③ ④ |
| **P1** | `StorageGovernanceSection.tsx`（多处）、`readerPreferencesContent.tsx:1487, 1683, 2959, 3260`、`McpSettingsSection.tsx:108-158` | 重度工程黑话直出：`ADR-0003`、`rag_enabled=0`、`D1`、`L1 证据规则`、`vec0 稀疏空洞`、`SQLite freelist / WAL`、`pdf_assets`、`干跑预览`、`孤儿 RAG 索引`、`content_list_v2.json`、`ELECTRON_RUN_AS_NODE`、`node:sqlite OK`；`hidePageDecorationsInBlockView` 中英条目数不一致。 | 全面改写为面向研究者的自然中文（如「预演可回收空间」「已删文献残留索引」「页眉页脚与页码」），技术指标收进折叠的「高级技术详情」。 | ① ② |
| **P1** | `readerPreferencesModelsSection.tsx:314`、`readerPreferencesContent.tsx:3284-3455`、`BackupTransferSection.tsx:911, 1011`、`BackupPasswordDialog.tsx:66` | 删除含 API Key 的模型预设、删除/重置自定义科研模式均无 `confirmAction()`；备份恢复「暂存并替换本机数据」按钮用红色危险色，确认框却 `danger={kind !== 'stage'}` 变温和色自相矛盾；恢复需输两次密码无预先告知，输错前已清空输入框。 | 补齐删除/重置二次确认；`stage` 确认框设 `danger={true}`；恢复流程提前说明密码复核并在失败时保留/定位输入。 | ② ③ |
| **P1** | `readerPreferencesContent.tsx:1071, 2193-2400, 2503-2538, 2940-3000` | 主开关（Rerank / 本地 RAG / Vault 同步 / 多轮追问）关闭后大段子配置仍展开占屏；文库态打开「翻译」页暴露单文档「开始整篇翻译 / 清空缓存」灰置死按钮；缓存清理分散在 3 处重复入口。 | 子配置随主开关折叠；单文档操作在无打开文档时隐藏或明示原因；零散清理入口统一收敛/跳转至「存储治理」。 | ① ③ |
| **P1** | `UpdateSettingsSection.tsx:194-200, 313-321` | 点击具体安装包资产实际打开总 Release 页忽略 `asset.url`；保留过时的个人口吻免责说明（「自 0.4.24 起……作者精力有限」）。 | 按实际行为明确标注或直连资产下载；改为中性专业的多平台支持说明。 | ② ③ ⑤ |
| **P2** | `readerPreferencesContent.tsx:1006, 1940-1988`、`UpdateSettingsSection.tsx:203-250`、`readerPreferencesModelsSection.tsx:419`、`PdfNamingSettingsSection.tsx:761-789`、`files.ts` vs `BackupTransferSection.tsx` | 三层嵌套卡片边框；主题 3 选项配 `columns={2}` 留残缺行；模型预设 API Key 缺显隐切换；命名规则用 `h-7 w-7` + 纯字符 `↑↓×`；文件大小单位分裂（`MB` 无 `GB` vs `MiB/GiB`）。 | 消除多余嵌套框；主题改 3 列；补 API Key 显隐切换；统一 `IconButton` 与支持 `GB` 的单一 `formatFileSize`。 | ② ④ |

---

### 3.6 笔记系统（`src/features/notes/*`）

| 严重度 | 源码位置 | 发现的问题与根因 | 优化方向与落地措施 | 对应目标 |
|---|---|---|---|---|
| **P1** | `NoteBlockControls.tsx:221-345` & `index.css:1620-1640, 1925-1926` | ① **CSS 级联覆盖导致块菜单滚动失效**：元素同时挂 `.pq-note-block-menu`（`overflow-y: auto`）和后声明的 `.pq-note-toolbar-menu`（`overflow: hidden`），同优先级后者直接覆盖纵向滚动，低高窗口下底部「移动/复制/删除」无法滚出；② 未接入统一 `Menu` 原语，缺少外部点击、`Esc` 关闭、方向键选择与焦点归还，拖拽把手写死 `cursor: default`。 | 拆离菜单外壳与滚动列表修复 `overflow-y: auto` 级联覆盖；迁移至统一 `Menu`（保留选区恢复）或补齐完整菜单键盘语义与外部点击/`Esc`；把手改为 `cursor: grab / grabbing`。 | ③ ⑤ |
| **P1** | `NoteDrawers.tsx:18-168`、`MathEditor.tsx:42-46`、`NotesWorkspace.tsx:1844` | 多处裸 `.pq-button` 零内边距塌陷；抽屉用居中 `Dialog` 拼 `ml-auto` 产生四周 16px 缝隙；回收站为空无提示；版本历史无纯文本时直接把原始 Tiptap JSON 倾倒到界面；同步冲突抽屉缺少「打开目录」按钮。 | 迁至 `Button`；改为贴边抽屉样式；补回收站空态、版本历史安全占位与冲突目录直达按钮。 | ③ ④ ⑤ |
| **P1** | `NotesSidebar.tsx:366-500`、`PageKindSelect.tsx:4-24`、`editor/toolbar.tsx:332` | 入口按钮恒写「摘录 N」却是切换全部笔记的唯一入口（名实不符）；笔记页签上下叠放两排互斥筛选芯片（上排来源 + 下排 8 种 `page_kind`）语义重叠且静默互清；空 `page_kind` 译作「未分类」与文件夹「未分类」撞名；紧凑侧栏隐藏了类型选择器导致“能筛不能改”。 | 改为清晰的「摘录 / 笔记」分段切换或笔记下拉；合并两排筛选为正交分组下拉；空类型改「普通笔记 / 未设类型」并补简短说明与侧栏编辑入口。 | ① ② ③ |
| **P1** | `NotesWorkspace.tsx:1770-2179` & `index.css:2020-2026` | ≤1120px（含 960px）右侧大纲/反链面板靠脆弱选择器 `> aside:last-child` 转为浮层，无遮罩、不可点外部或按 `Esc` 关闭。 | 改显式语义类名，窄屏覆层补轻遮罩与外部点击/`Esc` 退场。 | ③ ⑤ |
| **P1** | `NotesList.tsx:31, 69-105` & `NoteCard.tsx:58-68` | 筛选/搜索/删除变化后 `selectedIds` 不清理，残留不可见选中项导致批量栏误改隐藏笔记；卡片删除钮仅 `group-hover:opacity-100`，键盘 Tab 聚焦不可见。 | `notes` 变化时按现存 ID 交集裁剪 `selectedIds`；卡片补 `group-focus-within:opacity-100`。 | ③ ⑤ |
| **P1** | `NoteDistillPreviewPanel.tsx:214-488` | 提交中未禁用顶部 `X` 与 `Dialog.onClose` 可被 `Esc` 强关中断反馈；表单手写 `outline-none` 缺 `.pq-input` 焦点环；底部文案「锚点与原文快照在确认前不会写入」生硬。 | `committing || confirmPending` 期间禁用 `X`/`Esc`；迁至 `.pq-input` 与 `Button`；通俗化确认说明。 | ① ② ④ ⑤ |
| **P2** | `NoteEditorToolbar.tsx:477-730`、`extensions.tsx:73`、`slashMenu.ts:86` | 22+ 按钮 `flex-wrap` 折 2–3 行；「组件块」概念不透明、与「模板」撞图标且默认标题硬编码英文 `'Component'`；浮层关闭钮渲染纯字母 `x`。 | 改名「分区卡片 / 折叠块」换图标并双语默认标题；`x` 换 `<X />`；紧凑态收拢低频项进 `⋯`。 | ① ② ④ |
| **P2** | `NotesGraphView.tsx:8-13, 214-224` | 4 色节点与红框写死 hex、无图例、`fontSize={10}` 低于规范、固定 `900×560` 无缩放。 | 改令牌色、补图例、字号 ≥11px 加省略号，支持基础缩放或引导进主知识图谱。 | ② ④ ⑤ |
| **P2** | `UnlinkedMentionsPanel.tsx`、`NoteExportDialog.tsx`、`MathEditor.tsx` | 无结果一片空白、失败只显示孤立「重试」钮；报错与公式状态缺语义样式；公式弹窗缺 `Ctrl+Enter` 快捷应用。 | 补齐空态、语义错误提示与 `Ctrl+Enter`。 | ③ ④ |

---

### 3.7 知识图谱（`src/features/graph/*`）

| 严重度 | 源码位置 | 发现的问题与根因 | 优化方向与落地措施 | 对应目标 |
|---|---|---|---|---|
| **P1** | `KnowledgeGraphWorkspace.tsx:161-162, 1135-1160` & `GraphSidebar.tsx:348, 444-545` | **逻辑 Bug + 概念冲突**：顶部叠放「视图模式 + 视角 + 范围」三套非正交控制；选视图模式「自定义」（提示“保留当前组合”）却在 `handleViewModeChange` 中强制执行 `setPerspective('custom')` 切到「自定义关系」清空全图！`reference` 视角中英描述自相矛盾。 | 合并「视图模式」与「视角」为单一主视图选择器（+ 全局/局部范围）；修复 `custom` 不再覆写 `perspective`；统一 `reference` 中英说明。 | ① ② ③ ⑤ |
| **P1** | `GraphSidebar.tsx:369`、`GraphInspector.tsx:100`、`GraphToolbar.tsx:32, 44` | **960px 窄窗重叠 Bug**：固定 `292px` 不可收起的左侧栏 + `340px` 图例 + `344px` 详情卡超出画布可用宽，选中节点后详情面板直接压住图例并遮挡超半画布。 | 为 `GraphSidebar` 增加一键收起/展开开关（窄窗默认收起）；窄画布打开详情时自动将图例折叠为芯片按钮。 | ④ ⑤ |
| **P1** | `GraphSidebar.tsx:388-1360` & `KnowledgeGraphWorkspace.tsx:266-274` | 292px 窄栏塞 11 组面板，直接暴露 `Hubness (S10)`、`2×K`、`低缩放 LOD`、`总边预算`、`快照/首帧/p95 ms` 等算法遥测；刷新/适配/类型勾选多处重复；底栏 7 格纯图标无文字且 `<Link2>`/`<GitBranch>` 语义复用冲突；同页 `ragStatus` 出现两套不同文案（「已就绪/需更新」vs「已索引/待更新」）。 | 将力参数/性能规模/遥测/语义邻居收拢进单一「高级与实验室」折叠区；去重重复按钮；底栏改为文字按钮或 `⋯` 菜单；复用共享 `ragStatusLabel()`。 | ① ② ③ ④ |
| **P1** | `KnowledgeGraphWorkspace.tsx:1945` & `GraphTooltip.tsx:26-34` | Tailwind v3 下 `bg-[var(--pq-surface)]/70` 透明修饰对 hex 变量失效导致加载蒙层不透明；`GraphTooltip` 写死高度 `120px` 且无上下边界翻转钳制，悬停上下边缘节点时盖住节点或被裁切。 | 改 `bg-[color-mix(in_srgb,var(--pq-surface)_72%,transparent)]`；`GraphTooltip` 按实测/容器高度动态翻转钳制。 | ④ ⑤ |
| **P1** | `GraphInspector.tsx:287, 591` & `AuthorAliasWorkbenchModal.tsx:144-625` | 删除自定义关系与删除作者别名均无二次确认；别名规则列表直出内部规范键 `ahn_chihyun`；高歧义中文姓氏候选簇仅支持“全簇一键合并”，无法勾选剔除同名他人变体。 | 删除动作接入 `confirmAction()`；规则列表显示人类可读姓名（规范键降级 tooltip）；候选簇支持逐变体勾选部分合并与忽略误报。 | ① ② ③ |
| **P2** | `graphPresentation.ts:26-49`、`graphStyles.ts:75-288`、`GraphInspector.tsx:118-145` | 画布节点/边仅有一套浅色向配色，深色底低透明度边与深蓝紫节点辨识度低，小节点字号 `10px` 违规；详情页签缺 `ArrowLeft/Right` 键盘切换。 | `resolveGraphTheme` 增加浅/深双套图谱调色板；节点字号下限提至 `11px`；补全页签方向键导航。 | ④ ⑤ |

---

## 四、跨模块设计准则与目标效果对照

### 4.1 全仓统一 UI 术语表（消除概念打架与工程黑话）

| 领域 | 禁止再出现在普通界面的词 | 统一规范中文 | 统一规范英文 |
|---|---|---|---|
| 知识库状态 | RAG 已索引 / 已就绪 / 需更新 / 未建立 / `rag_enabled=0` | 本地知识库：`已索引` / `待更新` / `未索引` / `索引失败` / `已暂停检索` | Local Knowledge Base: `Indexed` / `Needs update` / `Not indexed` / `Index failed` / `Paused` |
| 译文区分 | 全文翻译（歧义） / 普通译版 / 尚未生成 RetainPDF 译版 | `段落译文`（结构化块译文） vs `译版 PDF`（排版译版文件；RetainPDF 作为生成方式而非对立概念） | `Block Translation` vs `Translated PDF` |
| 附件状态 | `? 页` / `归属未知` / `可用` / `旁挂 JSON` | 已知才显页数；正常态不显「可用/归属」；异常显 `文件缺失` / `无权限` / `云端未下载` / `已加密` / `文件损坏` | Omit unknown pages & normal tags; show `Missing` / `Access denied` / `Cloud only` / `Encrypted` / `Corrupt` |
| 解析与修复 | `有效 bbox` / `parse-edits 覆盖` / `已落盘` / `INTERLINE_EQUATION` | `位置坐标` / `局部修正记录` / `已保存` / `独立公式`（全量块类型本地化） | `Bounding box` / `Local parse edits` / `Saved` / `Display equation` |
| 治理与备份 | `干跑预览` / `孤儿 RAG 索引` / `vec0 稀疏空洞` / `ADR-0003` / `BCP 47` | `预演可回收空间` / `已删文献残留索引` / `向量索引碎片整理` / `已暂停文献保护` / `语言代码` | `Preview reclaimable space` / `Orphaned index entries` / `Compact vector index` / `Paused-paper guard` / `Language code` |
| 导航模块 | 图谱 / 知识图谱混用；文献「笔记」vs 笔记工作区 | 顶层统一：`文库` / `阅读` / `笔记` / `知识图谱`；文献内单行字段称 `文献备注` | `Library` / `Reader` / `Notes` / `Knowledge Graph`; paper field: `Paper Note` |

### 4.2 五大优化目标的可衡量目标效果

| 优化目标 | 优化前现状痛点 | 优化后目标效果（验收标准） |
|---|---|---|
| **1. 减少心智负担** | 详情栏首屏被校验日志与重复入口淹没；设置/图谱暴露底层技术参数；AI 科研模式不知何时留空、何时填素材。 | 详情栏首屏 100% 聚焦「标题/元信息/打开阅读/核心状态/摘要与概览」；运维诊断收纳至二级入口；图谱与设置页技术项折叠进「高级」；6 大科研模式一眼区分「可直接运行」与「需提供素材」。 |
| **2. 提高描述准确性** | `? 页`、黑话、自相矛盾的 RetainPDF 提示、AI 中文词典静默覆写、删除文献静默删文件。 | 全仓消除工程黑话与名实不符文案；译版状态与附件单一真相联动；删除操作精准区分「移出分类 / 删除记录 / 同时删除本地 PDF」；全仓双语文案与设计术语表 100% 对齐。 |
| **3. 交互优雅便捷** | 划词弹双浮层、数值框无法正常输入、摘要展开仍 3 行、自定义语言无响应、多处缺 `Esc`/确认焦点错位。 | 划词单一流畅浮层；失焦提交数值框；所有危险确认默认焦点落在「取消」；高频操作一步直达（单击附件打开、一键复制引文、一键运行 `optional` 科研模式、`Ctrl+K` 正确开合）。 |
| **4. 提升界面美观度** | 双主按钮争焦点、35+ 裸 `.pq-button` 零内边距、深色模式多处低对比失效、卡片嵌套、工具行高度参差。 | 每屏严格单一实心主按钮；标准操作按钮使用 `Button`/`IconButton`（28/32px），标签、树节点、菜单选项和窗口控制保留各自的键盘语义与尺寸；彻底清零深色低对比与三层嵌套卡片；消除裸 HTML 标签与重复标题，视觉节奏清爽统一。 |
| **5. 减少 Bug 与提升适配** | 960px 窄窗遮挡（图谱详情压图例、TaskCenter/Toast 压底栏与发送钮、抽屉 z-index 错位）、320px 侧栏用 `sm:` 断点崩坏、跨层数据断层。 | 960×720 最小窗、320px 侧栏与 1.5× DPI 缩放下无裁切、无重叠、无误触发；全量浮层走 Portal 钳制；`axeAudit`、`uiContrast`、`uiDesignTokens`、`windowMinWidth` 全部 0 违例绿灯。 |

---

## 五、分阶段实施范围与验证计划

为控制变更风险并便于后续分批并行交付（可拆分子代理与 Codex 按模块并行实现），建议按 **5 个独立可验收阶段** 推进：

### Phase 1：全仓高危 P0 Bug、安全护栏与基础 UI 原语修复（最高优先，风险最低、收益最大）
- **实施范围**：
  - `src/components/ModelPresetPicker.tsx`、`src/features/literature/components/LiteraturePaperRow.tsx`（深色模式 `--pq-accent-button-bg` 对比度修复）
  - `src/ui/dialog.tsx`、`src/ui/commands.ts`、`src/ui/commandPalette.tsx`、`src/ui/taskCenter.tsx`、`src/ui/toast.tsx`、`src/ui/menu.tsx`（危险确认默认聚焦「取消」、弹窗限高、`mod+k` 关闭、TaskCenter/Toast 防遮挡）
  - `src/features/literature/components/LiteraturePaperDetails.tsx`、`src/features/literature/details/PaperEditForm.tsx`、`src/features/literature/components/AttachmentChangeDialog.tsx`（修复空 DOI 无法编辑、行内校验裸错误码与并发锁/旧分类覆盖、表单异步回写覆写草稿、移除主原文+提升版本两阶段部分失败恢复）
  - `src/features/literature/LiteratureLibraryView.tsx` & `hooks/useBatchOperations.ts`（删除文献默认不静默删本地 PDF + 显式勾选 + 分类内移出区分）
  - `src/features/reader/chat/chatHelpers.ts`（移除中文词典静默覆写）
  - `src/features/reader/readerPreferencesContent.tsx`（数值框迁至 `PresetNumberField` + 修复「自定义语言」下拉无响应）
  - `src/features/pdf/PdfViewer.tsx` & `src/features/reader/readerSelectionQuickActions.tsx`（合并划词双浮层）
  - `src/features/reader/Reader.tsx`、`ReaderWorkspace.tsx`、`BlockViewer.tsx`（清理三处私自 `Escape` 穿透监听）
- **预期效果**：立刻消除数据误删风险、深色不可见、划词双弹窗、中文误改写和设置页输入坏死等所有 P0 级阻断缺陷。

### Phase 2：文献详情右侧栏（截图重点区域）全面信息架构重构
- **实施范围**：
  - `src/features/literature/components/LiteraturePaperDetails.tsx`
  - `src/features/literature/details/{PaperDetailsStatusBar,PaperRagPanel,PaperEditForm,MetadataChipInput,MetadataRecognitionDialog,paperDetailsSections}.tsx/.ts`
  - `src/features/literature/components/{PaperAttachments,PdfQualityPanel,PdfLocatorPanel,RetainPdfTranslationPanel,AttachmentChangeDialog,AttachmentImpact,AttachmentPreview,LiteratureReadingTimeChart,ReadingAnalyticsModal}.tsx`
  - `src/features/literature/retainPdfUiState.ts`、`src/features/pdf/pdfReadingHeatmap.ts`
  - 后端轻配合：`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/pdfQuality.cjs`（页数回写至 `attachments.page_count` 彻底消灭 `? 页`）
- **核心改动**：
  1. 落实 §2.2 目标信息架构（内容核心区前置、默认展开摘要且移除 `line-clamp-3`、知识库与 RetainPDF 默认折叠）。
  2. 将 `PdfQualityPanel` 与 `PdfLocatorPanel` 收纳至「附件 → 工具 ▾」弹窗/抽屉，将 `选择多篇` 彻底移出单篇详情栏并入文库批量工具。
  3. 附件行瘦身（单击打开、图标菜单、去路径行/去 `可用`/去 `归属未知`）、统一 `Button`/`IconButton`、消除双主按钮与所有黑话。
  4. 修复标题 3 行折行、作者逗号、孤立 `·`、`InlineEditor` 确认态、IME 拦截、`996m 9s → 16h 36m`、阅读图表刻度与 0 值底线、`@container` 320px 窄栏自适应。

### Phase 3：AI 侧边栏与 6 大科研模式 + 阅读器/PDF/块视图精修
- **实施范围**：
  - `src/features/reader/{AssistantSidebar,assistantSidebarChat,assistantSidebarDrawers,assistantSidebarPrimitives}.tsx`
  - `src/features/reader/chat/{QaComposerBar,QaResearchModeBar,ChatMessageRow,ChatMessagePrimitives,ChatHistoryPopover,SelectedPapersScopePopover,RetrievalTraceBlock,RagIndexProgressBanner}.tsx`
  - `src/features/reader/{readerWorkspaceHeader,TranslatedPdfPane,LongDocOverviewPanel,OverviewFilesCard,readerFloatingAssistantPanel}.tsx`
  - `src/features/pdf/{PdfViewerToolbar,PdfThumbnailSidebar,PdfAnnotationsBookmarksSidebar,PdfOutlinePanel,PdfReadingHeatmapBar,PdfFindBar}.tsx`
  - `src/features/blocks/{BlockViewer,BlockReparseModal,ParseEditsDialog,MultiBlockSelectionBar}.tsx`
- **核心改动**：
  1. 6 大科研模式双徽标（输入要求 + 范围）、`/synthesize` 选文/全库闭环、`optional` 一键直跑与默认提示预览、`required` 占位符防误发、外露科研模式入口、补 `@` 键盘导航、引用与选文弹窗 Portal 化。
  2. 统一阅读器 40px 顶栏 + 36px 对齐工具行（含 `TranslatedPdfPane` 与 `BlockViewer`）、修复 `PdfThumbnailSidebar`/`ParseEditsDialog` 令牌与漏译、清洗 `BlockViewer`/`RetrievalTraceBlock` 工程术语。

### Phase 4：文库主视图、批量弹窗与统一设置中心整理
- **实施范围**：
  - `src/features/literature/components/{LiteratureCategorySidebar,LiteratureToolbar,LiteratureFilterPopover,LiteraturePaperList,ComparisonMatrixModal,ImportConfirmationDialog,CitationImportModal,CitationExportModal,DuplicateMergeModal,MissingCitedPapersModal,TranslatedPdfLanguage*Dialog}.tsx`
  - `src/features/literature/dialogs/{MetadataParseDialog,PdfAssetAuditDialog,PdfFilenameNormalizeDialog}.tsx`
  - `src/app/App.tsx`、`src/components/tabs/{TabBar,TabItem}.tsx`、`src/components/ReasoningEffortPicker.tsx`
  - `src/features/reader/{ReaderPreferencesWindow,readerPreferencesContent,readerPreferencesModelsSection,PdfNamingSettingsSection}.tsx`
  - `src/app/settings/{StorageGovernanceSection,BackupTransferSection,BackupPasswordDialog,McpSettingsSection,UpdateSettingsSection}.tsx`
- **核心改动**：修复对比矩阵与 7 个文库弹窗缺陷、960px 抽屉与分隔条偏移、Toolbar/FilterPopover 去重与防穿透；设置页主开关联动折叠、授权目录入口显性化、删除/恢复确认完善、全面清洗存储治理与 MCP 黑话、统一文件大小格式化。

### Phase 5：笔记系统与知识图谱交互及窄屏重构
- **实施范围**：
  - `src/features/notes/{NoteBlockControls,NoteDrawers,NotesSidebar,NotesWorkspace,NotesList,NoteCard,NoteDistillPreviewPanel,NoteEditorToolbar,NotesGraphView,PageKindSelect,UnlinkedMentionsPanel,NoteExportDialog}.tsx` & `editor/{MathEditor,extensions,slashMenu}.tsx/.ts`
  - `src/features/graph/{KnowledgeGraphWorkspace,GraphSidebar,GraphInspector,GraphToolbar,GraphTooltip,AuthorAliasWorkbenchModal}.tsx` & `{graphPresentation,graphStyles}.ts`
- **核心改动**：修复块菜单/抽屉/多选残留/窄屏大纲覆层、重构阅读器笔记侧栏筛选架构；修复图谱 `custom` 视图逻辑 Bug、960px 侧栏折叠防遮挡、11 面板收拢去重、别名工作台部分勾选与双主题图谱配色。

---

### 统一验收门禁（每阶段完成后必跑）

1. **静态与单元门禁**：
   - `npm run lint`
   - `npm run build`
   - `npm test`
   - `git diff --check`
2. **UI 设计系统与无障碍守卫**：
   - `node --test tests/uiDesignTokens.test.ts tests/uiContrast.test.ts tests/uiA11yI18n.test.ts tests/windowMinWidth.test.mjs`
   - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（确认 0 serious/critical violation）
3. **隔离实机视觉与几何矩阵验收**（使用临时 `--user-data-dir` 隔离副本，严禁触碰 `%APPDATA%\PaperQuay`）：
   - 补齐现有守卫测试盲区（`windowMinWidth.test.mjs` / `axeAudit.test.mjs` / `uiA11yI18n.test.ts`）：新增 **960×720 窄窗、320/350/380px 详情栏、超长下划线文件名/长 DOI/长引用键、真实页面缩放矩阵** 的几何防溢出断言，以及针对本方案所有 P0 交互状态流（空 DOI 添加、异步草稿并发、两阶段附件提升、PDF 划词单浮层、删除不静默删文件、设置数值框失焦提交）的回归测试用例。
   - 重点截图核验：**文献详情右侧栏（320px 最小宽 & 420px 默认宽，浅色 & 深色主题，中文 & 英文）**、960×720 窄窗（文库 / 阅读器对照 / 笔记 / 知识图谱）、1.5× DPI 高缩放。
   - 如同步调整设置项数量或新通用样式类，须同步更新 `docs/ui-design-system.md` 并在 `docs/changes/` 登记变更与验证记录。
