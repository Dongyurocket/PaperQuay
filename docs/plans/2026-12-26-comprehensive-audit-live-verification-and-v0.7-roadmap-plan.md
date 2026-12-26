# PaperQuay v0.6.23 全栈深度审阅、实机交互验证与 v0.6.24–v0.8.0 演进计划方案

- **日期**：2026-12-26（Asia/Shanghai）
- **状态**：✅ **全部 Batch 0–7 已于 2026-12-26 完工并通过全仓 12 项门禁、8 条 `verify:desktop` 离线 E2E 旅程及 5.0 GB 真实库隔离实测（发布基线 `v0.8.0`）**
- **审计基线**：`PaperQuay` `main` @ `97f8e29`（`v0.6.23`，工作树干净；已核对 `GLOSSARY.md`、`docs/adr/0001..0006`、`docs/ui-design-system.md`、`docs/notes-charter.md` 及 `docs/plans/2026-12-17-hotspot-architecture-deepening-backlog.md`）
- **审阅方法（双轨实证）**：
  1. **8 路并行全栈源码深度审计**：覆盖 Electron 主进程/IPC/安全/备份/更新器、RAG 存储膨胀/SQLite/MinerU 缓存/QA、阅读器/PDF.js/双对照/BlockViewer/AI 视觉重析、文献库/Zotero/RetainPDF v5.2.0/PDF 命名规范化、笔记/TipTap/Excerpt Anchor/Obsidian Vault、知识图谱/引文/作者别名、MCP 46 工具/5 套 Skills/设置 10 分区/UI 设计系统与无障碍、工程门禁/CI/E2E 与产品演进战略。
  2. **基于真实本地数据隔离副本的三轮实机 Electron 测试（190+ 张操作前/中/后三阶段截图 + `axe-core` WCAG 2.1 AA 实测 + DOM 溢出与双语漏译扫描）**：从 `%APPDATA%\PaperQuay` 完整复制 258 篇论文、29 条笔记、2.15 GB RAG 索引与 16 篇代表论文 MinerU 缓存至隔离临时目录（已重定向 Vault/译版写路径并脱敏清空全部 API 密钥，零触碰用户真实目录与云端额度），覆盖全部一级工作区、10 个设置二级分页、核心二级弹窗、浅/深双主题、中/英双语以及 `1440×900` 与真 `980×720` 窄屏视口。
- **工程红线与合规约束**：
  - 全程遵守 `ADR-0001`（核心表 UPSERT 禁 `INSERT OR REPLACE`）、`ADR-0002`（TipTap JSON 唯一真源与 Excerpt Anchor 不可变）、`ADR-0003`（无损暂停 Knowledge Base Membership 与显式 Index Clearing 分离）、`ADR-0004`（保留 `ELECTRON_RUN_AS_NODE`）、`ADR-0005`（仅受管目录原地 PDF 文件名规范化）、`ADR-0006`（MCP 默认 Deny-Parallel Write Guard 与 Checked Concurrent Write 乐观锁）。
  - 所有实机测试数据均已脱敏，本文档不含任何 API 密钥或个人凭证明文。

---

## 0. 执行摘要、真实数据体检与待拍板决策

### 0.1 基线工程门禁与真实本地库实证体检

#### 基线自动化门禁（`v0.6.23 @ 97f8e29` 实测）

| 门禁项 | 实测结果 | 备注 |
| --- | :---: | --- |
| `npm run lint` | ✅ PASS | 0 errors, 0 warnings |
| `npm run typecheck`（7 套 tsconfig，含 100% `checkJs`） | ✅ PASS | 0 diagnostics |
| `npm run version:check` | ✅ PASS | `v0.6.23` 跨 11 文件一致 |
| `node scripts/mcp-doctor.cjs --ci` | ✅ PASS | 46 工具（28 只读 / 18 写），9 pass / 0 fail |
| `npm test`（2,600 项） | ⚠️ **1 FAIL** | 2,585 pass / 14 skipped / **1 fail**（`tests/batch6BackendPerfD7.test.ts:567` `capture_system_screenshot` 异步 `mkdir` 竞态）；另 `tests/useBlockReparseOverrides.test.ts:456` 报 React `act(...)` 警告 → **Batch 0 修复归绿** |
| `npm run skills:check` | ⚠️ **FAIL** | 本机 `C:\Users\yusen\.agent-skills-canonical` 缺 `paperquay-skill.json` 或版本号滞后，触发 `stale version` 误报 → **Batch 0 前移修复归绿** |
| 实机 `axe-core` WCAG 2.1 AA（10 屏亮/暗） | ⚠️ **2 屏违规** | ① 文献库（亮/暗）：`nested-interactive`（serious × 5，`LiteratureCategorySidebar.tsx:330`）→ **Batch 2 修复**；② 笔记（亮/带标签笔记）：`label-content-name-mismatch`（serious × 1，`src/features/notes/editor/toolbar.tsx:369-388` 标签数角标未纳入 `aria-label`）→ **Batch 2 修复**；阅读器/图谱/设置：0 违规（注：设置页另有 6 项未纳入 `tests/axeAudit.test.mjs` 的表单控件缺 `<label>`，同步于 Batch 2 补齐） |

#### 真实本地库量化体检（只读采集自用户 258 篇论文生产库）

| 维度 | 真实库观测值 | 源码根因定位（已实证闭环） | 对应整改项 |
| --- | --- | --- | --- |
| `paperquay-rag.sqlite` | **2,149.75 MB（2.15 GB）**（仅 47.31 MB 纯文本，45× 膨胀） | **183/189** 篇论文因默认 `ragSourceMode:'hybrid'` 同时保留 `mineru-markdown` 与 `pdf-text` 双索引（~1 GB）；4096 维 `float32` + `vec0` 按单文档分区 2 MB 最小 Slab（390 分区）；单篇最高 3,274 块含 9 字符 `"4426 1.18"` 噪声；`compactVectorTable` 写死一次性跳过标记 | `RAG-01` ~ `RAG-06` |
| 孤儿 RAG 索引 | **20 条 `rag_indexes`** 不在 `papers` 表中 | 删文未加 `withPaperRagLock` 且 `assertPaperAllowsRagIndex` 放行 `!paper`；孤儿记录还泄漏进 MCP `search_knowledge_base` 与 `get_library_overview` | `RAG-04`、`MCP-01` |
| `.mineru-cache` | **2,846.38 MB（2.85 GB / 56,709 文件）** | `.jpg` 1,350 MB（55,061 张）、`.json` 723 MB、调试/原版 `.pdf` **714 MB**（125 份）、`.md` 60 MB；`zipExtractor` 仅跳 `*_origin.pdf` 保留 `*_layout.pdf`/`*_spans.pdf`/`*_model.json`；`pruneMineruCacheOrphans` 恒留 1 份副本且删论文从不删缓存目录 | `RAG-07` |
| `paper_processing_status` | **258 / 258 全部为 `mineru_status = 'unknown'`** | 历史遗留废弃表，当前代码完全不读写该表，改由渲染层冷启动对 258 篇做约 3,100 次 `paths_exist` 磁盘探测 | `RAG-08` |
| `attachments` vs `pdf_assets` | **334 附件**（258 PDF + 76 译版）vs **251 `pdf_assets`** | `pdf_assets`/`pdf_attachment_bindings` 仅在执行文件名规范化改名时写入（实机弹窗恰好显示「撤销上次整理 251 个文件」），导入/附加译版/重定位/删除均未维护 | `CORE-08` |
| `notes` vs `notes_fts` | **29 条笔记**（11 条软删僵尸 = **38%**，18 条有效在 FTS） | 后端已有 `deleted_at` 软删除但零回收站/恢复/彻底清理 UI，阅读器侧栏删笔记无二次确认，已删目标还泄漏进 `note_links` 与 MCP `get_note` | `NOTE-02`、`FEAT-02` |
| `paper_citations` vs `paper_references` | **`0` 条 `paper_citations`** vs **5,024 条 `paper_references`** | `paper_citations` 为已移除的旧 Office 插件遗留表；图谱实时匹配 `paper_references` 产出 238 条互引，但刚性 `\|year\|>1` 门槛丢弃 100%（15/15）教材改版与带访问日期的本地互引 | `KG-04`、`FEAT-08` |
| `tier` / `saved_views` / `author_aliases` / `graph_custom_relations` | **全部为 `0`**（尽管真实库含 7–12 组明显同名变体作者） | ① Tier 无单篇快捷入口且无法按分档排序；② Smart Views 埋在 25 个分类下方 `y=1266px` 屏外；③ `author_aliases` 后端已建成但桌面 UI 与 MCP 写侧 0 调用方；④ 自定义关系在全部默认图谱视角下默认隐藏 | `LIB-07`、`KG-03`、`KG-05`、`FEAT-03` |
| `.settings/renderer-local-storage.json` | **787 KB**（含 50 KB/篇 `paper-reader-paper-history-v2:*` 与 47.7 KB `paperquay-graph-positions-v2`） | 迁移 SQLite 后未清理未打开分片的旧 QA 数据；`removePaperHistory` 为死代码；图谱坐标缓存泄漏进备份；备份恢复后未删除该中转文件 | `RAG-10`、`KG-06` |
| `library_settings.openAlexApiKey` | **明文存储于 SQLite** | 绕过 `secretStorage.cjs`（`PaperQuay-secrets.key` `enc:v2:` 加密），直接落盘明文 | `CORE-03` |

### 0.2 三轮实机全页面截图验收发现总览（已实机目视确认的 Top 缺陷）

> 三轮实机测试合计执行 **65 个交互步骤、采集 190+ 张操作前/中/后三阶段截图**，0 未捕获渲染异常、0 控制台 `console.error`，但**视觉与交互审阅直接揪出 18 项单元测试全部漏网的真缺陷**：

1. **【P0 · Windows 启动阻断】`electron/ipcSecurity.cjs:16-27` 大小写敏感拦截整站 IPC**：以小写盘符路径（`c:\...`）启动 Electron 时，Chromium 规范化的 `file:///C:/...` 与 `pathToFileURL(__dirname)` 失配，全部 IPC 报 `Blocked IPC from an untrusted document` 直接瘫痪（而同文件第 55 行导航校验已做 `toLowerCase()`）。
2. **【P0 · 阅读器排版崩坏】MinerU `BlockViewer` 工具栏折行压盖论文第一行正文**（实机 `036-B3`/`039-B4`/`042-B5`）：`原文 MinerU / 译文·中文 / 原文+译文` 在固定 `h-9` 无 `overflow-hidden` 工具栏内折成 2–3 行直接压正文。
3. **【P0 · 侧栏 QA 交互崩坏】选中 `/xray` 后斜杠菜单回弹滞留并遮盖「对话历史」**（实机 `048-B7`）：`useImeSafeTextareaValue` 失焦读回旧 DOM `'/'` + `#qa-slash-menu` 缺 Esc/失焦关闭 + 与 `ChatHistoryPopover` 共用 `z-40`。
4. **【P1 · 笔记浮层穿透】TipTap `[[` 双链联想浮层直接悬浮在全局设置弹窗正上方**（实机 `024-R3-08`）：`suggestionMenu.ts:155` 硬编码 `zIndex: 2147483647`（远高于 `Dialog` 的 `z-[120]`）且切页/弹窗打开时不销毁。
5. **【P1 · 设置表单重复 Bug】设置 → AI 模型连续渲染两个完全相同的「工具调用能力」下拉框**（实机 `080-E-sec-04`，`readerPreferencesModelsSection.tsx:531 & 563`）。
6. **【P1 · 拖拽性能与裁切】阅读器分栏拖拽中右侧文本硬裁切且松手后触发 31.5s 阻塞**（实机 `038-B4` + `B4` 耗时 31,507 ms）：冻结宽度 `overflow: clip` 裁切 + 松手同时触发 24 内联闭包重渲染、`flushSync`、5.24M px PDF 全量重绘与 N× 块级测量。
7. **【P1 · 真 980×720 窄屏双崩溃】**：① 文献库右栏详情（「参与检索」开关、`先运行 MinerU 解析`、收藏/`...` 按钮）被硬裁切出可视区（实机 `018-R3-06`）；② 双 PDF 对照右侧栏顶栏 `Page 1/8` 直接重叠压在 `Sync scroll` 胶囊上成乱码（实机 `038-R2-14`）。
8. **【P1 · 知识图谱 258 篇可读性崩溃】**：中心密集区 80+ 篇长英文标题叠加成不可读黑/白文字团；35+ 孤立节点被排成上下两条横贯画布的生硬直线；切换图例边类型时「视角」下拉状态失步跳为「自定义关系」（实机 `060-D1`/`063-D2`/`108-F3`）。
9. **【P1 · 文献库右栏 RAG 6 列宽表挤压】**：`PaperRagPanel.tsx:146` `min-w-[520px]` 强塞入 ~372px 右栏，导致「已索引」折成两行、右侧两列截断（实机 `018-A6`）。
10. **【P1 · 术语错译与多行膨胀】**：批量操作栏中文「加入/移出知识库」在英文中被误译为 **`Include in Library / Exclude from Library`**（违背 `GLOSSARY.md` 并误导为移出文献库），且在 1440px 下折成 2 行（中文）甚至 3 行（英文）（实机 `015-A5`/`015-R2-05`）。
11. **【P1 · 侧栏 QA 窄屏排版崩坏】**：空态顶部图标与提示被 `items-center` 裁切于 `scrollTop=0` 之上；2 列快捷卡片在 ~260px 侧栏内中文每行仅 3–4 字、英文单词 `contribution` 右沿硬裁切（实机 `030-B1`/`018-R2-06`）。
12. **【P1 · 暗色模式局部可读性与眩光】**：源码复算 `HtmlAnswerFrame` 对比度 **1.03:1**、TipTap `<mark>` 高亮 **1.01–1.09:1**；实机暗色阅读器双 PDF 为刺眼纯白无护眼滤镜（实机 `105-F2`）。
13. **【P1 · 文献库无障碍与细节缺陷】**：分类树父行 `<button>` 嵌套子按钮触发 5 处 `axe-core` `nested-interactive`（serious）；详情页直接裸露 `journalArticle`/`thesis` 原始枚举（实机 `003-A1`/`121-F7a`）；Ctrl+点击多选丢掉先选首篇（实机 `015-A5`）；点「编辑」未自动滚入视口（实机 `012-R3-04`）；标签芯片字母 `g` 下沿被裁切（实机 `018-A6`）；筛选弹窗底部标签被视口腰斩（实机 `003-R3-01`）。
14. **【P1/P2 · 笔记与设置细节】**：摘录卡片裸露 `"##` 原始 Markdown 且「展开原文」压断公式（实机 `051-C1`）；双链副标题泄露内部 ID `@paper_*`（实机 `057-C3`）；文档解析页将仅兼容旧版 RetainPDF 的凭证覆盖倒压在 MinerU 主配置之上（实机 `083-E-sec-05`）；备份页暴露「UTF-16 code unit」技术黑话（实机 `092-E-sec-08`）；设置侧栏永久滞留「翻译缓存 0 块」（实机 `069/098`）。

### 0.3 已拍板锁定的 6 项关键设计决策（D1–D6，2026-12-26 全部按推荐方案确认）

1. **D1（✅ 已定：方案 A — RAG 默认智能单源 + 零费用存量压实 + 可选降维/量化）**：
   - 将默认 `ragSourceMode` 升级为 **`mineru-preferred`（智能优先）**：有 MinerU 解析结果时仅保留 `mineru-markdown` 索引，就绪后自动回收被取代的 `pdf-text`；未解析论文以 `pdf-text` 兜底（原 `hybrid` 保留为高级可选开关）。
   - **存量零费用瘦身**：不强制重嵌现有 4096 维向量，先通过离线清理 20 条孤儿 + 淘汰 183 篇冗余 `pdf-text` + 降 `vec0` `chunk_size` 至 `32`（短文/笔记合并分区）+ 噪声切片治理，零 API 费用把 2.15 GB 压至 ~0.6–0.8 GB。
   - **可选降维与量化**：新配置 Embedding 测出 `>= 2048` 维时在设置页提供可选 `1024`/`2048` 维推荐引导（绝不强切）；`int8` 离线量化作为第二阶独立开关，先经 20 篇本地召回基准验证无损后开放一键迁移（可进一步压至 ~0.2–0.35 GB）。
2. **D2（✅ 已定：方案 A — `.mineru-cache` 精准跳过与校验后不落盘冗余）**：
   - 新解析解压跳过 `*_origin.pdf`、`*_layout.pdf`、`*_spans.pdf`、`*_model.json`；`layout.json` 内存抽完页码元数据后不落盘；仅当 `content_list_v2.json` 与 `content_list.json` 均缺失/损坏时才将 `middle.json` 落盘兜底。
   - 存量治理提供干跑预览一键清理调试/冗余 PDF、`*_model.json`、可删 `layout.json`/`middle.json`、未引用图片与已删论文缓存目录（严格保留在用图表、`full.md`、`content_list_v2.json`、译文与概览）。
3. **D3（✅ 已定：方案 A — 激活 `paper_processing_status` 为后端 SQL 规范状态表）**：
   - 由 `libraryDatabaseStore.cjs` 接管 `paper_processing_status`，解析/重析/删缓存/删文时实时更新，启动后台低优先级对存量做增量校准，使文献库冷启动徽标与筛选直走 SQL 索引（省去冷启动 ~3,100 次 `fs.access`）。
4. **D4（✅ 已定：方案 A — 移除两个未接线假开关）**：
   - 从设置 UI 移除 `createCategoryFolders`（违背 ADR-0005）与 `folderWatchEnabled`（后端 0 消费），数据层向后兼容读取；未来如确需文件夹监听再单独走 `pathPolicy` 安全立项。
5. **D5（✅ 已定：方案 A — 笔记编辑器启用 1.5s 空闲防抖自动保存）**：
   - 停止输入 1.5s 后静默落库（IME 组合输入与外部冲突期间暂停），保留 `Ctrl+S` 立即保存与 Batch 4 的 `note_revisions` 版本历史；删除锚点卡仍需二次确认；草稿超 4 MiB 弹显式提示。
6. **D6（✅ 已定：方案 A + 两处基线微调 — 严格按 Batch 0 → Batch 1 → … → Batch 7 串行推进）**：
   - **微调 ①**：将 `npm run skills:check` 修复（`scripts/sync-skills.cjs` 区分缺失元数据与内容漂移、`bump-version.cjs` 提醒、`paperquay-knowledge-search` 补 2 个只读图谱工具）**前移至 Batch 0**，确保 Batch 0 完工时全部基线 CLI 门禁 100% 归绿；
   - **微调 ②**：将实机笔记页 `axe-core` `label-content-name-mismatch`（`src/features/notes/editor/toolbar.tsx:369-388` 标签角标按钮）**补入 Batch 2（`UI-01`）**，与文献库 `nested-interactive` × 5 及全 10 设置分区同批实现实机 `axe-core` 0 违规。

---

## 1. 全量审阅发现清单（按领域去重归档，覆盖修复 / 优化 / 架构）

> **优先级定义**：`P0` = 安全边界绕过 / 数据污染或丢失 / 主流程阻断或严重视觉崩坏；`P1` = 高频真实缺陷 / 显著存储或性能退化 / 无障碍与多屏硬伤；`P2` = 边界缺陷 / 次级优化 / 架构深化债务。

### 1.1 安全边界、主进程 IPC、备份恢复、PDF 资产与自动更新（`CORE-01` ~ `CORE-10`）

| 编号 | 类型 | 级别 | 问题标题与核心证据（`file:line`） | 根因与影响 | 修复 / 演进方案 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **CORE-01** | `BUG` | **P0** | **`app_settings_patch` / `library_update_settings` 未校验路径导致 `pathPolicy` 沙箱逃逸**<br>`electron/backend/appSettingsCommands.cjs:40-83`、`libraryCommands.cjs:339-354`、`zoteroCommands.cjs:30-48,83-122`、`zoteroLocal.cjs:324-352,537-580`、`backupSources.cjs:100,479-500` | `zoteroLocalDataDir`、`mineruCacheDir`、`remotePdfDownloadDir` 写入时不走 `pathPolicy` 准入校验；恶意渲染层可在任意可写目录（如 `notesVaultDir`/`translatedPdfDir`）伪造 `zotero.sqlite + prefs.js` 指向用户目录读取任意 `.pdf`/`.md`/`.txt`，或把 `mineruCacheDir` 指向敏感目录令备份打包外泄。 | ① 在 `appSettingsCommands.cjs` 与 `libraryCommands.cjs` 强校验上述 3 个路径字段必须位于默认候选目录或已授权根内，禁止落入任何 `pathPolicy.writeRoots()`；② 扩展 `forbiddenAppWritableRoots()` 覆盖全部可写根并拒绝从非官方 Zotero Profile 读取 `prefs.js`；③ `backupSources.cjs` 遍历自定义 `mineruCacheDir` 前校验 `isReadAllowed`。 |
| **CORE-02** | `BUG` | **P0** | **Windows 盘符大小写导致 `isTrustedRendererUrl` 拦截 100% IPC（实机首轮实锤）**<br>`electron/ipcSecurity.cjs:16-27`（对比 `:55`） | `isTrustedRendererNavigation` 对 win32 `file://` URL 做了小写归一化，但拦截所有 IPC 的 `isTrustedRendererUrl` 做大小写敏感比较；以 `c:\...` 启动 Electron 时 Chromium 规范化为 `file:///C:/...` 导致整站 IPC 报 `Blocked IPC from an untrusted document` 瘫痪。 | 将 `isTrustedRendererUrl` 对 win32 `file://` URL 统一解析并做大小写不敏感比较（复用 `isTrustedRendererNavigation` 的路径归一化逻辑），补充 Windows 大小写盘符单测。 |
| **CORE-03** | `BUG` | **P1** | **`openAlexApiKey` 以明文存储于 `paperquay-library.sqlite`（真实库实锤）**<br>`electron/backend/libraryStore.cjs:53`、`libraryMetadata.cjs:527`、`src/features/reader/readerPreferencesContent.tsx:1087` | 其余 API 密钥已通过 `secretStorage.cjs` 加密（`enc:v2:` + `PaperQuay-secrets.key`），唯独 `openAlexApiKey` 仍明文存在 `library_settings` 表中并进入未加密迁移/诊断风险面。 | 将 `openAlexApiKey` 迁入 `appSettings` 密文区（`secrets` / `enc:v2:`），启动/迁移时自动把 `library_settings.openAlexApiKey` 移入密文并清空 SQLite 明文键，同时在 UI 使用密码框脱敏。 |
| **CORE-04** | `BUG` | **P1** | **单文件授权过度放大至父目录 + 200 槽 FIFO 静默驱逐自定义根 + 残留 `reader_secret_decrypt` IPC**<br>`electron/backend/pathPolicy.cjs:135-138,470-489,562-569`、`fileCommands.cjs:283-291`、`preload.cjs:119-128`、`ipcAllowlist.cjs:176-178`、`secretStorage.cjs:227-239` | 选/拖单个 PDF 永久授权整个 `Downloads`/`Desktop` 递归读权限；且单文件授权与固定目录共用 200 项 FIFO 数组，打开 ~100 次文件后会把 `mineruCacheDir`/`notesVaultDir` 授权静默顶出；另残留 0 调用方的 `reader_secret_decrypt` 解密预言机 IPC。 | ① 单文件选择与拖拽（`preload.cjs` 补 `event.isTrusted`）改用 `approveReadFilesOnly`；② `.paperquay-approved-roots.json` 隔离持久化目录根与有界临时文件授权；③ 从 `ipcAllowlist.cjs`/`secretStorage.cjs`/`desktop.ts` 删除废弃 `reader_secret_*` IPC。 |
| **CORE-05** | `BUG` | **P1** | **`capture_system_screenshot` 异步 `mkdir` 竞态（D7-5 失败根因）与 Esc 后 120s 不可取消锁死**<br>`electron/backend/fileCommands.cjs:191,333-396`、`tests/batch6BackendPerfD7.test.ts:567-652`、`src/features/reader/hooks/useQaCitations.ts:363-404` | `await fsp.mkdir` 跑在抓取剪贴板基线与 `spawn` 之前，高并发下引发 D7-5 测试失败；同时 `AbortSignal` 无法跨 IPC 传递，Windows 按 Esc 取消系统截图后锁死 `activeScreenshotCapture` 达 120 秒无法重试。 | ① 同步先采样基线剪贴板指纹再 `mkdir`/检查变更；② 新增 `capture_system_screenshot_cancel` IPC 并在截图等待态提供「取消」按钮；③ D7-5 单测改用确定性屏障替代 20ms/45ms 硬编码睡眠。 |
| **CORE-06** | `BUG` | **P1** | **备份/恢复跨盘符 MinerU 空间误算、静默丢弃 `parse-edits/` 与 `.screenshots/`、自定义盘符孤儿残留**<br>`electron/backend/backupImport.cjs:1022-1042,1061,1357-1380`、`backupSources.cjs:315-545`、`backupExport.cjs:123-137` | `assertImportDiskSpace` 将 2.85 GB MinerU 缓存错计入文献库盘符而非 `%APPDATA%` 盘符（C: 空间不足时交换后才 `ENOSPC`）；完整迁移漏打包 `parse-edits/*.json` 与 `.screenshots/*.png`；导出快照预估用 `Math.max` 而非求和；非系统盘中断恢复永久遗留 `.pq-import-*`。 | ① 修正分卷空间核算（MinerU 归入 `dataDir` 卷、Vault 独立核算、快照大小求和）；② 备份容器增补 `parse-edits` 与 `screenshots` 类型并在恢复时重映射路径哈希；③ 记录跨卷暂存根以便 `cleanupOrphanBackupImports` 回收。 |
| **CORE-07** | `OPTIMIZE` | **P1** | **多 GB 备份/恢复性能与报错瓶颈（120s 超时、吞错码、JSON/MD 未压缩、56k 次 `fsync`、无窗启动恢复）**<br>`electron/backend/backupDatabaseSnapshot.cjs:8`、`backupCommands.cjs:8-36`、`backupSources.cjs:330,498`、`backupExport.cjs:207,237`、`backupContainer.cjs:560-585,968`、`electron/main.cjs:543,588` | 2.15 GB RAG `VACUUM INTO` 写死 120s 超时且 `DB_SNAPSHOT_TIMEOUT`/`FAT32_LIMIT` 被吞成通用磁盘报错；783 MB `.json`/`.md` 强设 `compression:'none'` 浪费 ~600 MB；连续两次遍历 56,709 文件；恢复时对 56,709 个缓存文件逐个 `fsync` 并于 `createWindow()` 前同步拷贝 + 全量重算 334 PDF SHA-256，导致数分钟黑窗无响应。 | ① 按 DB 体积动态放大快照超时（上限 15 min）并补全全部错误码中英文引导；② `.json`/`.md`/`.txt`/`.sqlite` 启用 `deflate-raw` 压缩采样（媒体类保持 `none`）；③ 消除导出双遍遍历；④ 缓存文件改用目录级原子重命名免除 56k 次 `fsync`、同卷目录 `O(1)` 移动、跳过已校验 PDF 重复哈希，并在 `main.cjs` 启动恢复期弹出轻量进度窗。 |
| **CORE-08** | `BUG` | **P1** | **`pdf_assets` 治理表与附件生命周期脱节（解释 334 vs 251）+ 改名缺并发锁/环回滚补偿 + 删受管文件漏 `appPaths`**<br>`electron/backend/libraryDatabaseStore.cjs:175-219,793-982,2607`、`pdfAssetRenameExecutor.cjs:265-750,1130-1285`、`libraryCommands.cjs:515,767`、`mcp/domains/papersWrite.cjs:507`、`pdfAssetGovernance.cjs:125` | `upsertPdfAsset` 有 0 个生产调用方，仅改名执行器写入治理表；导入/附加译版/重定位/目录迁移/删文均不同步且无 `ON DELETE CASCADE`；回滚 `A<->B` 交换环未持久化暂存临时路径且单点失败不补偿同连通块；空 `storageDir` 下删受管文件因漏传 `appPaths` 静默失效；`inspectPdfAssets` 未防符号链接。 | ① 在统一附件写入/迁移/删除缝内事务同步 `pdf_assets`/`pdf_asset_locations`/`pdf_attachment_bindings`，补幂等存量对账回填；② 改名与回滚加单飞互斥锁并复用环补偿与暂存账本；③ 补齐 3 处 `appPaths` 透传并切至 `isRealManagedFilePath`；④ `updateTranslatedPdfLanguages` 改用单调 `MAX(updated_at+1, ?)`。 |
| **CORE-09** | `BUG` | **P1** | **自动更新 `quitAndInstall` 竞态 NSIS 强杀与 `installer.nsh` 引号漏洞**<br>`electron/backend/updateCommands.cjs:300-380`、`electron/main.cjs:642-694`、`installer.nsh:27,45` | `app_update_install` 未先 `await shutdownBackend()` 即拉起 NSIS，`Stop-Process -Force` 可能在 SQLite WAL / RAG 刷盘中途强杀进程；安装路径含单引号（如 `O'Brien`）会令 `installer.nsh` PowerShell 报错；缺少检查/下载单飞锁、重查清零已下载态、外链未校协议。 | ① `app_update_install` 改为先 `await shutdownBackend({ timeoutMs: 5000 })` 再 `quitAndInstall`；② 补并发锁、同版本重查保留 `downloaded` 状态、外链强校验 `^https?://`；③ `installer.nsh` 通过环境变量传递 `$INSTDIR`。 |
| **CORE-10** | `ARCH` | **P2** | **114/199 个已放行 IPC（57.3%）仍跳过 Schema 校验 + 主进程同步设置 I/O 与非原子写**<br>`electron/ipcAllowlist.cjs:18-216`、`ipcCommandRegistry.cjs:234-1487`、`appSettingsCommands.cjs:17-27`、`appSettings.cjs:90-103`、`fileCommands.cjs:485-507,649-715` | Backlog #2 截至 v0.6.23 仍遗留 114 个无 Schema IPC（含 45+ 文件/RAG/文库写命令）；`mirrorZoteroDir` 调 `store.load()` 水合全库并触发双次非原子落盘；`getPublic()` 每次同步读盘无 mtime 缓存；`write_binary_file_base64` 非原子且读写无字节上限；`prepare_mineru_cache_dir` 同步拷贝 2.85 GB 无进度与空间校验。 | ① 优先为剩余 45+ 写/文件/更新 IPC 补齐 Schema 并加单向棘轮测试，逐步收口至声明式 `ipcCommandManifest`（Backlog #2）；② `mirrorZoteroDir` 改用 `store.loadSettings()` 并合并为单次原子写；③ `appSettings` 加 mtime 缓存、`write_binary_file_base64` 改原子写+大小上限、`prepare_mineru_cache_dir` 加空间校验与进度。 |

---

### 1.2 RAG 索引、5.0 GB 存储膨胀、SQLite 性能与 MinerU 缓存治理（`RAG-01` ~ `RAG-10`）

```mermaid
flowchart LR
  subgraph Current["当前生产库膨胀结构 (~5.0 GB / 258 篇)"]
    R1["paperquay-rag.sqlite<br/>2.15 GB (78,848 块)"]
    M1[".mineru-cache<br/>2.85 GB (56,709 文件)"]
    R1 --> R1A["183 篇双源并存 (pdf-text 冗余 ~1.0 GB)"]
    R1 --> R1B["4096 维 float32 + 390 分区 2MB Slab (~1.7 GB)"]
    R1 --> R1C["单篇 3,274 块含 9 字符噪声 + 20 条孤儿索引"]
    M1 --> M1A["125 份调试/原版 PDF (714 MB)"]
    M1 --> M1B["1,305 份冗余 JSON (723 MB)"]
    M1 --> M1C["55,061 张图片含未引用/已删缓存 (1,350 MB)"]
  end
  subgraph Target["治理后预期 (~0.9–1.3 GB，释放 75%–82%)"]
    R2["paperquay-rag.sqlite<br/>~0.20–0.35 GB (-85%~90%)"]
    M2[".mineru-cache<br/>~0.70–0.95 GB (-65%~75%)"]
  end
  Current -- "RAG-01~07 + 存储治理中心" --> Target
```

| 编号 | 类型 | 级别 | 问题标题与核心证据（`file:line`） | 根因与量化影响 | 修复 / 演进方案 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **RAG-01** | `BUG` | **P0** | **默认 `ragSourceMode:'hybrid'` 强制双源并存且从不淘汰已取代的 `pdf-text`**<br>`src/features/reader/readerShared.ts:288`、`readerRag.ts:888-922`、`libraryRagIndexing.ts:39-44,463-481`、`electron/backend/rag/indexing.cjs:900-909,1030-1039,1480-1510` | `hybrid` 对同一篇论文同时写入并维护 `mineru-markdown` 与 `pdf-text`；当 `mineru-markdown` 就绪后不删除旧 `pdf-text` 的分块、FTS5 与 `vec0` 行。**实测 183/189 篇双份存储，白占 ~0.9–1.05 GB 磁盘与双倍 Embedding 费用。** | 将默认策略改为 `mineru-preferred`（有 MinerU 时仅索引 `mineru-markdown`，无则回落 `pdf-text`）；`mineru-markdown` 提交 `ready` 后事务清除同文 `pdf-text` 索引；为存量 183 篇提供一键安全回收（严守 ADR-0003 不误清暂停文献）。 |
| **RAG-02** | `BUG` | **P0** | **`retrieveDocumentChunks` 与自适应 `search_evidence` 缺失跨源去重**<br>`electron/backend/rag/retrieval.cjs:1265-1335`、`electron/shared/ragSearch.cjs:543-649`、`electron/backend/qaRetrievalToolbox.cjs:252-271,330-346`、`src/services/localRag.ts:1271-1285` | 双源并存下，向量搜索与 RRF 融合在 Top-K 截断前未过滤同页孪生 `pdf-text`，导致 **至多 50% 的 Top-K 证据名额与 LLM Token 被重复内容吞噬**，并在自适应问答中为同一页分配双引用 `[S1]/[S2]`。 | 在 `searchVectorChunks` 的 `eligiblePairs` 中，当同文 `mineru-markdown` 已 `ready` 时直接排除 `pdf-text`；并在 `retrieveDocumentChunks` 截断 `.slice(0, topK)` 之前执行 `dedupeCrossSourceByPage`。 |
| **RAG-03** | `OPTIMIZE` | **P0** | **4096 维 `float32` 向量 + `vec0` 按单文档分区 2 MB 最小 Slab 填充**<br>`src/features/reader/readerShared.ts:325`、`electron/backend/rag/schema.cjs:387-397` | 4096 维 `float32` 单块 16 KB，且 `vec0` 以 `(document_key, source_type)` 为分区键、每分区最小 `chunk_size=128` 分配 **2.0 MB Slab**（即使只有 2 块的笔记分区也占 2 MB！）。47.31 MB 文本被放大至 **2.15 GB（45×）**。 | ① `VECTOR_TABLE_CHUNK_SIZE` 降至 `32`（对笔记/短文改为仅按 `source_type` 分区或 metadata 过滤，将 390 分区压至 2 个）；② 支持 `int8` 标量量化选项（4× 瘦身）；③ `rag_test_embedding` 测到 `>=2048` 维时在设置页提示并推荐 `dimensions=1024`。综合可减容 **85%–93%**。 |
| **RAG-04** | `BUG` | **P1** | **删文竞态产生 20 条孤儿 `rag_indexes`，且泄漏进 MCP 检索与概览统计**<br>`electron/backend/libraryCommands.cjs:541-552,783-789`、`ragMembership.cjs:50-58`、`electron/mcp/domains/rag.cjs:48-77,224-235,403-436` | 删文未加 `withPaperRagLock`，且 `assertPaperAllowsRagIndex` 在 `!paper` 时直接放行，令在途索引在删文后复活成孤儿；MCP 仅过滤 `rag_enabled=0`，导致已删论文以裸 `paper_*` ID 混入 `search_knowledge_base` 结果并虚增 `get_library_overview`。 | ① 删文与 `removeDocumentIndex` 纳入 `withPaperRagLock`；② `assertPaperAllowsRagIndex` 拒绝已不存在的 `paper_*` 写入；③ 新增 `pruneOrphanRagIndexes` 跨库对账；④ MCP `searchKnowledgeBase` 与 `getKnowledgeBaseStats` 基于现存 `papers.id` 白名单过滤并单独报告 `orphanIndexes`。 |
| **RAG-05** | `BUG` | **P1** | **`compactVectorTable()` 一次性标记导致二次压缩永久跳过 + `storageStats()` 隐瞒真实空间**<br>`electron/backend/rag/schema.cjs:410-539`、`ragStore.cjs:131-150` | 首次写入 `rag_vec_chunk_size_<dim>` 后所有后续 `compactStorage()` 均直接返回 `skipped: true`；`storageStats()` 仅计 SQLite freelist 忽略 WAL、`vec0` 稀疏块、双源与孤儿；同库拷贝压实峰值占用 **2–3× 磁盘（4.3–6.5 GB）** 易触发 600s Worker 超时。 | 改为按实时 `vec0` 槽位利用率（稀疏空洞 >20% 或 `force:true`）触发重排；升级 `storageStats()` 细分活跃/暂停/双源/孤儿/空洞/WAL 字节；压实前加磁盘余量检查并支持分批/临时侧库流式压实。 |
| **RAG-06** | `BUG` | **P1** | **切片无最小长度/合并阈值（单篇 3,274 块含 9 字符噪声）+ `[Paper: ...]` 头部污染 FTS5 与 `termCoverage`**<br>`src/features/reader/readerRag.ts:310-355,413-453,624-844`、`rag/indexing.cjs:881`、`src/shared/ragQueryUtils.cjs:358-371` | 单个误识标题、坐标轴刻度 `"4426 1.18"` 单独占 1 个 16 KB 向量；每块正文前缀重复拼入 `[Paper: 标题 \| Section: ...]`，令 FTS5 trigram 暴涨 ~9.5 MB 且查询词只要命中论文标题就令全篇所有噪声块获得高 `termCoverage`。 | ① 在 `buildMineruRagChunks` / `buildPdfRagChunks` 加后处理：丢弃 `<24` 字符纯数字/标点非公式碎片、合并 `<120` 字符短块至相邻同节块、将孤立 `title` 并入后续正文首块；② 写 FTS5 与计算 `termCoverage` 前剥离 `[Paper:...]` 头部（标题走独立列）；③ 升级 `MINERU_RAG_EXTRACTOR_VERSION`。 |
| **RAG-07** | `BUG` | **P1** | **`.mineru-cache`（2.85 GB）滞留 714 MB 调试 PDF、723 MB 冗余 JSON、未引用图片与已删论文缓存**<br>`electron/backend/zipExtractor.cjs:152-182`、`mineruCacheCommands.cjs:29-34,667-764`、`libraryCommands.cjs:500-555`、`readerPreferencesContent.tsx:684-696,1603` | 解压仍落盘 `*_layout.pdf`/`*_spans.pdf`/`*_model.json`/`layout.json`/`middle.json`；现有清理器恒保留 1 份副本且删论文不删缓存；另清空自定义缓存路径文本框后会误禁用清理按钮（即使默认 `.mineru-cache` 存在）。 | ① 按 **D2** 优化解压白名单跳过调试产物；② 升级清理器支持干跑预览回收：冗余原版/调试 PDF、`*_model.json`、可删 `layout.json`/`middle.json`、`images/` 未引用图片及已删论文缓存目录；③ 删论文接入缓存回收；④ 清理按钮改为基于实际解析后的默认缓存目录启用。 |
| **RAG-08** | `BUG` | **P1** | **废弃 `paper_processing_status` 表全员 `258/258 unknown` + 冷启动 3,100 次 `fs.access` 磁盘探测**<br>`electron/backend/libraryDatabaseStore.cjs:35-320`、`src/features/literature/hooks/useLibraryCatalog.ts:424-467`、`fileCommands.cjs:595-611` | `paper_processing_status` 在历史库遗留且零写入方，导致 258 篇全部 `unknown`；文献库改由渲染层每次冷启动对每篇拼 12 条候选路径发 IPC 探测磁盘。 | 按 **D3（推荐方案 A）** 由后端接管 `paper_processing_status` 并在解析/重析/删文时同步更新、后台低优校准存量，使 `libraryQuery.cjs` 直接 SQL 过滤 MinerU 状态并消除冷启动数千次 `fs.access`。 |
| **RAG-09** | `OPTIMIZE` | **P1** | **缺失 SQLite 性能 PRAGMA + `qaRetrievalToolbox` 主线程同步 I/O + 严格 FIFO `ragWorker` 写饿死读**<br>`electron/backend/rag/schema.cjs:23-26`、`libraryDatabaseStore.cjs:29-32`、`qaRetrievalToolbox.cjs:123-180,384,535,660-880`、`rag/retrieval.cjs:1138-1155`、`ragWorker.cjs:41-44` | 2.15 GB SQLite 仅用默认 2 MB 页缓存；多轮 QA 工具在 Electron 主线程反复开闭 `DatabaseSync` 并同步 `JSON.parse` 多 MB MinerU JSON；`retrieveKeywordChunks` 存在 N+1 查询；单 FIFO 队列下后台建索引/快照可令前端 QA 读请求 30s 超时。 | ① 启用 `PRAGMA synchronous=NORMAL; temp_store=MEMORY; cache_size=-32768;`；② `qaRetrievalToolbox` 复用共享 Store 连接、本轮缓存排除集、MinerU 读改异步 `fsp.readFile`；③ `searchFtsChunks` 投影 `chunk_index`/`section_path` 消 N+1；④ 利用 WAL 并发读特性为交互式 QA 分配独立只读连接或读优先调度。 |
| **RAG-10** | `BUG` | **P2** | **遗留 `paper-reader-paper-history-v2:*` QA 碎片占 787 KB + 死代码 `removePaperHistory` + `upsertQaSession` 并发 prune 竞态**<br>`src/services/qaSessions.ts:183,214-240`、`src/utils/paperHistory.ts:473-491,709`、`backupImport.cjs:393,1541-1610`、`useQaSessions.ts:84-99`、`useQaStreaming.ts:442,492` | 迁移 SQLite 后未批量剥离未重开分片的旧 `qaSessions`；删论文未调 `removePaperHistory`；备份恢复后遗留 `.settings/renderer-local-storage.json`；快速问答时 `pending` 与 `committed` 两次不串行的 `pruneRemovedMessages:true` 写入竞态可能误删刚落库的助手回复。 | ① 一次性迁移清理 `v2` 剥离全部历史分片的 `qaSessions` 并回收已删论文分片；② 删论文广播触发 `removePaperHistory`；③ 备份恢复确认后删除 `.settings/renderer-local-storage.json`；④ `persistSessionToSqlite` 按 `sessionId` 串行排队，且初始 pending 写改用 `pruneRemovedMessages:false`。 |

---

### 1.3 阅读器（Reader）、PDF.js、双对照、MinerU 结构块与侧栏 QA UI（`RDR-01` ~ `RDR-10`）

| 编号 | 类型 | 级别 | 问题标题与核心证据（`file:line` + 实机截图） | 根因与影响 | 修复 / 演进方案 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **RDR-01** | `BUG` | **P0** | **MinerU `BlockViewer` 工具栏折行溢出压盖正文第一行（实机 `036/039/042` 实锤）**<br>`src/features/blocks/BlockViewer.tsx:2268-2374`、`src/app/index.css:471-494` | 吸顶工具栏定高 `h-9` 且无 `overflow-hidden`，仅分段按钮组 `[原文 MinerU \| 译文·中文 \| 原文+译文]` 为 `min-w-0` 且 `.pq-nav-item` 缺 `whitespace-nowrap`；中栏变窄时文字折成 2–3 行直接压正文。 | 分段按钮补 `whitespace-nowrap shrink-0`；工具栏加 `overflow-hidden` 与 `@container` 窄宽短标签（`原文/译文/双语`），参照 `PdfViewerToolbar` 优先级溢出机制把次级控件收入 `⋯` 菜单。 |
| **RDR-02** | `BUG` | **P0** | **侧栏 QA `/xray` 选中后斜杠菜单回弹不关并与「对话历史」`z-40` 叠压（实机 `048-B7` 实锤）**<br>`src/features/reader/chat/QaComposerBar.tsx:157-170,417-424,464-478`、`QaResearchModeBar.tsx:196`、`useImeSafeTextareaValue.ts:27-47,81-89`、`ChatHistoryPopover.tsx:203`、`assistantSidebarChat.tsx:403-413,504-525` | `handleBlur` 在 React 刷新 `''` 到 DOM 前回读旧 DOM `'/'` 令菜单复活；`#qa-slash-menu` 缺 `Escape`/外部点击/历史展开互斥关闭机制，且与 `ChatHistoryPopover` 同在 `z-40` 直接压盖历史列表。 | ① `useImeSafeTextareaValue` 加代次 ref，程序化 `setValue('')` 后 `handleBlur` 不再回写旧 DOM 值；② 为 `QaComposerBar` 增加 `slashMenuDismissed`（支持 `Escape`、外部点击、选定项及打开历史时关闭）；③ 统一浮层层级（`ChatHistoryPopover` 升 `z-50` 并与斜杠菜单互斥）；④ 快捷模板胶囊注入末尾补空格防误弹菜单。 |
| **RDR-03** | `BUG` | **P1** | **侧栏 QA 空态顶部裁切 + `sm:grid-cols-2` 窄栏挤压成 3–4 字/行与英文裁切（实机 `030-B1`/`018-R2` 实锤）**<br>`src/features/reader/assistantSidebarChat.tsx:480-490,534`、`QaResearchModeBar.tsx:314` | `overflow-y-auto` 容器内用 `flex min-h-full items-center` 导致超高内容向上溢出负坐标永久不可滚见；Tailwind `sm:grid-cols-2` 判断的是整个窗口宽度（恒 `>=640px`）而非 ~260px 侧栏宽度。 | 改用 `flex min-h-full flex-col` + 内层 `mx-auto my-auto` 安全居中；给 `chatScrollRef` 加 `container-type: inline-size`，改为 `@container (min-width: 440px)` 才切 2 列，窄侧栏保持清晰单列卡片。 |
| **RDR-04** | `BUG` | **P1** | **阅读器分栏拖拽中右侧文本硬裁切 + 松手后 5 路同步风暴致 31.5s 阻塞（实机 `038-B4` + `B4` 实锤）**<br>`src/app/index.css:1926-1953`、`useReaderDocument.ts:996-1012,2168-2214`、`BlockViewer.tsx:1374-1455`、`usePdfBlockOverlay.tsx:786-808`、`DocumentReaderTab.tsx:185-290`、`blockViewerContent.tsx:188,1369` | 拖拽中冻结右栏宽度叠加 `overflow: clip` 直接硬切正文；松手同帧并发触发 24 个内联闭包重渲、`flushSync` 清高重排、PDF.js 5.24M px 全分辨率重绘、以及 N× 块级 `RESIZE_END_EVENT` 测量。 | ① 拖拽期改为纯 GPU `translate3d` 细分隔线预览（零布局变更、零文本裁切）；② 松手分帧调度：首帧交 CSS 比例与 PDF 缩放预览 → 次帧异步更新 `BlockViewer` 高度（去 `flushSync`）→ 120ms 防抖触发 PDF 全分辨率重绘；③ `DocumentReaderTab` 稳定 24 个回调闭包、`BlockViewer` 收敛单协调器替代 N× 块级监听器。 |
| **RDR-05** | `BUG` | **P1** | **双 PDF 对照窄屏顶栏 `Page 1/8` 叠压 `Sync scroll` 胶囊（实机 `038-R2-14` 实锤）**<br>`src/features/reader/TranslatedPdfPane.tsx:135-188` | 左侧 `min-w-0` 容器缺少 `overflow-hidden`，窄屏下 `shrink-0` 标题与页码冲破左容器压在右侧 `Sync scroll` 胶囊上；同时右栏 `hideToolbar` 写死 `true`，完全缺失独立缩放与多译版切换入口。 | 左容器补 `overflow-hidden`，窄宽自动隐藏长文件名保留短标签与页码；右侧对照顶栏补紧凑缩放控件与多译版变体 `<select>`（当论文含 `>1` 份译版如标准译版 + 双栏对照版时显示）。 |
| **RDR-06** | `BUG` | **P1** | **暗色模式 `HtmlAnswerFrame`（1.03:1）与 TipTap `<mark>`（1.01–1.09:1）对比度塌陷**<br>`src/features/reader/chat/HtmlAnswerFrame.tsx:257-380,558-571`、`src/app/index.css:1311-1314`、`src/features/notes/noteUtils.ts:115-122` | `HtmlAnswerFrame` 硬编码 `color-scheme: light` 与 `#0f172a` 黑色文字叠透明背景落在暗色 `#1a1a1a` 上（1.03:1）；TipTap 浅粉/浅黄内联高亮在暗色下配浅白字（1.08:1）完全不可读。 | ① `HtmlAnswerFrame` 订阅 `useThemeStore` 注入暗色令牌与 `color-scheme: dark`；② 在 `index.css` 为 `.dark .ProseMirror mark` 增加暗色高对比前景色（`#1c1917`）或深色语义半透明底映射；③ 将两项纳入 `tests/uiContrast.test.ts` 守卫。 |
| **RDR-07** | `BUG` | **P1** | **停靠侧栏漏传自定义科研模式 `qaCustomResearchSkills`**<br>`src/features/reader/hooks/useReaderQa.ts:264-272,393`（对比 `ReaderWorkspace.tsx:881`） | 停靠侧栏经 `useReaderQaBridgeStore` 独立组装 Props 时遗漏 `qaCustomResearchSkills`，导致用户自定义科研模式仅在悬浮窗可见、在默认停靠侧栏完全消失。 | 在 `useReaderQa.ts` 补传并纳入依赖，后续按 Backlog #4 / 统一 `AssistantSidebarCoreProps` 消除两份重复 Props 组装逻辑。 |
| **RDR-08** | `BUG` | **P1** | **早切 PDF 变体取消延迟 MinerU 加载并令 `restoringDocumentBlocks` 永久卡死**<br>`src/features/reader/hooks/useReaderDocument.ts:1066-1071,1268-1270,1878-1925` | 打开论文后 280ms 延迟空闲回调未执行前若触发 `switchCurrentPdfFile`，`cancelPendingDeferredStartupWork()` 取消回调导致 `finally` 永不执行，`restoringDocumentBlocks` 恒为 `true` 且中栏结构块永不加载，并丢失新变体滚动位置恢复。 | `cancelPendingDeferredStartupWork()` 复位 `restoringDocumentBlocks=false`；同 `workspaceId` 内切 PDF 变体不取消 MinerU 块恢复，并调用 `restorePdfScrollPositionsForSource`。 |
| **RDR-09** | `OPTIMIZE` | **P1** | **单块 AI 视觉重析不可取消 + 散落 `localStorage` 绕过 `appSettingsCache` + 无界大纲折叠键**<br>`src/features/blocks/BlockReparseModal.tsx:78-123,182,198`、`BlockViewer.tsx:167-169`、`usePdfOutline.ts:12,65`、`usePdfThumbnails.ts:68`、`usePdfScrollRestore.ts:923` | `BlockReparseModal` 未接 `AbortController`、请求期间锁死取消/关闭且默认发大体积 PNG；AI 修复偏好与阅读器 UI 状态分散写入裸 `localStorage`（其中 2 处无 `try/catch`、`pdf-outline-collapsed-v1:*` 每篇建新键永不淘汰）。 | ① `BlockReparseModal` 接 `AbortController`、加「停止识别」按钮并切 WebP 裁图；② 合并 AI 修复偏好入 `appSettingsCache`（Backlog #7），大纲折叠态收敛为单键 LRU（上限 100 篇），全部 `localStorage` 写入包 `try/catch`。 |
| **RDR-10** | `BUG` | **P2** | **PDF 缩放控件 `<530px` 静默隐藏 + 未解析中栏无一键解析按钮 + 暗色无 PDF 护眼滤镜 + 无 `Ctrl+F` 页内搜索**<br>`src/features/pdf/PdfViewerToolbar.tsx:78-84,417`、`BlockViewer.tsx:2184-2191`、`src/app/index.css:927-956`、`usePdfDocumentLifecycle.ts:379-391` | 分栏常态下 PDF 工具栏宽度 `<530px` 即把缩放收入无提示的 `⋯`；中栏空态仅显示纯静态文案；暗色下 PDF 保持刺眼纯白；PDF.js 未接 `PDFFindController`。 | ① 调高缩放优先级至 380px 可见并给 `⋯` 加溢出红点；② 空态 `EmptyState` 增 `actions` 插槽直挂「运行 MinerU 解析 / 加载本地 JSON」；③ 详见 Section 2 `FEAT-04` 补齐护眼滤镜与 `Ctrl+F`。 |

---

### 1.4 文献库（Library）、元数据、Zotero 与 RetainPDF v5.2.0（`LIB-01` ~ `LIB-08`）

| 编号 | 类型 | 级别 | 问题标题与核心证据（`file:line` + 实机截图） | 根因与影响 | 修复 / 演进方案 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **LIB-01** | `BUG` | **P0** | **Crossref 标题检索盲取 `rows=1` 无相似度校验，污染中文/无 DOI 元数据并短路 LLM 兜底**<br>`electron/backend/libraryMetadata.cjs:300,551-562,759-772`、`useImportFlow.ts:529`、`useMetadataJobs.ts:225,330` | 不同于 OpenAlex（取 10 条且 `>=0.78` 相似度门槛），`lookupCrossrefMetadata` 盲取第 1 条任意模糊命中且保留原始 `<jats:p>` XML，直接覆盖中文/学位论文元数据并令 `if (!metadata)` 短路跳过中文 LLM 抽取。 | 改为 `rows=5` 并复用 `>=0.78` 标题相似度门槛；剥离 `<jats:*>`/HTML 标签；无 DOI 时仅在同 DOI 或高相似度时合并 OpenAlex 与 Crossref 结果。 |
| **LIB-02** | `BUG` | **P1** | **本地 PDF 首页预览提前剔除 `DOI:` / `https://doi.org/` 行导致无法抽 DOI**<br>`electron/backend/pdfMetadataCommands.cjs:175-196,253,355`、`src/services/pdfMetadata.ts:534-570` | `isLowSignalLine` 在主进程过滤掉以 `DOI:`/`https://` 开头的整行，导致 Elsevier/IEEE/Springer/AIAA/CNKI 首页独立 DOI 行在 `pickDoiFromLines` 运行前已被删光，继而触发 `LIB-01`。 | 在过滤标题噪声前先从首页原始文本提取 `detectedDoi` 返回，仅将 `isLowSignalLine` 限定于标题候选打分。 |
| **LIB-03** | `BUG` | **P1** | **RetainPDF v5.2.0 三项落地回归（第 3 次重渲染硬失败 / 双栏 `sbs` 劫持主槽位变 `idle` / `status.running` 不刷新）**<br>`electron/backend/retainPdfIntegration.cjs:77,1371-1464,1833-1925`、`RetainPdfTranslationPanel.tsx:140-217,426,498`、`LiteraturePaperDetails.tsx:632-637`、`libraryPaper.ts:81-101`、`retainPdfUiState.ts:227-232`、`useMetadataJobs.ts:597-600` | ① `attachAttempts` 跨成功附加与 `retryStage` 永不归零，第 3 次原地重渲染直接硬失败；② 下载 `sbs` 双栏版未广播更新且因最新 `createdAt` 劫持主译版槽位，致 `translatedAttachmentId !== job.attachmentId` 把面板打回 `idle`；③ 初始未启动 RetainPDF 时发起翻译后 `status.running` 不刷新，隐藏全部 v0.6.23 重渲染/重试按钮；④ 手动「替换译版」因追加模式误报「已存在」。 | ① `attachDownloadedPdf` 成功与 `retryStage` 启动时重置 `attachAttempts=0`；② 记录 `sideBySideAttachmentId`、广播更新、向面板传 `onChanged`、区分 `standard` 与 `sbs` 主槽位并支持替换语义；③ 任务事件转入运行/完成/失败时刷新 `getRetainPdfStatus()` 并放宽已安装态按钮显示条件。 |
| **LIB-04** | `BUG` | **P1** | **`PaperEditForm` 与 `metadataUpdateForPaper` 每次保存静默擦除 `author.rorId`**<br>`src/features/literature/details/paperDetailsDraft.ts:86-93,162-169`、`literatureLibraryUtils.ts:440-467`、`libraryDatabaseStore.cjs:1405-1431` | 作者表采用删后重写，但草稿构造与元数据合并未携带 `rorId`，任意保存元数据即永久抹除 OpenAlex 机构 ROR 关联；另 `metadata.authorDetails?.[index]` 盲按下标对齐可能串位 ORCID。 | 在草稿与合并全链路透传 `rorId`，并复用 `libraryMetadata.cjs:337-363` 的姓氏/ORCID 对齐算法。 |
| **LIB-05** | `BUG` | **P1** | **桌面 Zotero 本地同步丢弃 DOI/刊名/卷期页码/摘要/全部标签，且触发 `O(Collections+2)` 次 `VACUUM INTO`**<br>`src/shared/zoteroItemMetadata.cjs:119-125`、`electron/backend/zoteroLocal.cjs:52-61,156-163,966,1017`、`src/features/literature/hooks/useImportFlow.ts:183,218-346` | 桌面循环按每个分类调独立 IPC，25 分类库复制 27 遍完整 `zotero.sqlite`；`zoteroItemMetadata.cjs` 硬编码置空 `doi`/`publication` 且未水合卷期页码/摘要/`itemTags`；忽略 `importMode:'keep'`；缺防重入锁与 SQL LIKE 通配符转义。 | 暴露 `zotero_load_local_sync_snapshot` IPC 将桌面同步降为 1 次快照；补齐全部书目字段与 `itemTags` 水合映射；加防重入锁、遵循 `importMode` 并转义 LIKE 通配符。 |
| **LIB-06** | `BUG` | **P1** | **文献库实机 UI/无障碍/窄屏缺陷集（实机 `003/015/018/121/015-R2/018-R3/003-R3/012-R3` + `axe-core` 实锤）**<br>`PaperRagPanel.tsx:146-168`、`LiteratureLibraryView.tsx:914,1055,1063`、`LiteraturePaperDetails.tsx:658`、`LiteratureCategorySidebar.tsx:330`、`LiteratureFilterPopover.tsx` | ① 详情页 RAG 6 列 `min-w-[520px]` 表在 ~372px 栏内严重折行裁切；② 批量栏英文把「知识库」错译为 `Include/Exclude in Library`（违背 `GLOSSARY.md`）且 1440px 下折成 2–3 行；③ 详情页裸露 `journalArticle`/`thesis` 原始枚举；④ 分类树父按钮嵌套子按钮致 5 处 `axe-core` `nested-interactive`；⑤ `960–1091px` 窄屏右栏硬裁切（固定 1028px 最小宽）；⑥ Ctrl+点击多选丢首篇、点「编辑」不滚入视口、标签芯片 `g` 下沿裁切、筛选弹窗底部被视口截断。 | ① `PaperRagPanel` 改为紧凑垂直卡片布局；② 修正英文为 `Include in KB / Exclude from KB` 并把低频批量动作收拢到「更多批量操作」保持单行；③ 详情页调 `itemTypeLabel(paper.itemType, l)`；④ 分类树改兄弟 `<div role="treeitem">` + 独立折叠/选中按钮消 `nested-interactive`；⑤ `LiteratureLibraryView` 按 `ResizeObserver` 动态钳制列宽并在 `<1040px` 切抽屉详情；⑥ 修复 Ctrl+点击保留当前焦点篇、点「编辑」自动 `scrollIntoView`、加大标签芯片行高、筛选弹窗加最大高度与底部固定操作栏。 |
| **LIB-07** | `OPTIMIZE` | **P1** | **Tier（258 篇全空）与 Saved Views（0 个，被埋于 `y=1266px`）高摩擦导致 0% 采纳**<br>`LiteraturePaperDetails.tsx:560-710`、`LiteratureLibraryView.tsx:377-455,807-895`、`LiteratureCategorySidebar.tsx:476-532`、`libraryQuery.cjs:205-225` | 单篇设 Tier 需 4 次点击且无法按 Tier 排序；Smart Views 位于全部 25 个展开分类最底端、保存时丢 `categoryId`/`searchQuery`、激活后切换分类高亮不清除；分类栏顶部拖拽提示常驻占用 52px。 | ① 详情页头与右键菜单增 1 键 Tier 选择器、支持 `sortBy:'tier'`；② Smart Views 移至系统分类正下方可折叠区并带计数与默认预设，保存/恢复完整状态含 `categoryId`/`searchQuery` 并在偏移时清高亮；③ 拖拽提示仅在 `isDragging` 时浮现，并补全分类树一键折叠/展开。 |
| **LIB-08** | `BUG` | **P2** | **手动排序跨分类碰撞、`move` 模式误删源 PDF 风险、中文 BibTeX 键塌陷与书目补全缺字段**<br>`libraryCommands.cjs:572-579,641-697`、`libraryMetadata.cjs:228-302`、`src/utils/bibtex.ts:70-75`、`libraryQuery.cjs:16,209-211`、`useMetadataJobs.ts:451-505` | 子集拖拽重写全局 `0..N-1` 破坏他分类排序；`move` 模式在 `stat`/落库前即压入待删队列；OpenAlex/Crossref 映射丢卷期页码/ISSN/类型；中文 BibTeX 键全变 `paper2025untitled`；检索缺 `citation_key`/`user_note` 且升序空值排最前；右键加标签漏 `expectedUpdatedAt` 与广播。 | 排序改为复用子集原有 `sort_order` 槽位集合；`move` 模式仅在落库成功后入删队列；补全书目字段映射、中文拼音/安全键生成、检索列扩充与空值置后；右键加标签补乐观锁与 `emitNativePaperUpdated`。 |

---

### 1.5 笔记工作区（Notes）、TipTap、Excerpt Anchor 与 Obsidian Vault（`NOTE-01` ~ `NOTE-08`）

| 编号 | 类型 | 级别 | 问题标题与核心证据（`file:line` + 实机截图） | 根因与影响 | 修复 / 演进方案 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **NOTE-01** | `BUG` | **P1** | **TipTap 联想浮层 `zIndex:2147483647` 穿透设置弹窗 + 摘录卡裸露 `"##` 与遮罩压公式 + 双链泄露内部 ID（实机 `024-R3`/`051-C1`/`057-C3` 实锤）**<br>`src/features/notes/extensions/suggestionMenu.ts:155`、`src/features/notes/editor/extensions.tsx:137-231`、`src/features/notes/extensions/WikiLink.ts` | 联想菜单 `zIndex` 设成最大整型压在全局 `Dialog` (`z-[120]`) 之上且失焦/切工作区/弹窗打开不关闭；摘录卡渲染原始 Markdown 标题且展开按钮遮罩压断公式；双链候选副标题直接暴露 `@paper_muazt87m_b...`。 | ① 将 `suggestionMenu` 降为 `z-index: 90`（低于 `Dialog` `120`）并在编辑器 `blur`/窗口切页/`Dialog` 打开时销毁关闭；② 摘录卡清洗首行 Markdown 符号并给展开遮罩加独立底栏避免压正文；③ 双链副标题将 `@paper_*` 替换为论文短标题或剥离原始 ID。 |
| **NOTE-02** | `BUG` | **P1** | **软删除生命周期断尾：38% 僵尸笔记、阅读器无确认删笔记、已删目标泄漏进 `note_links` / MCP**<br>`electron/backend/noteStore.cjs:1053-1068,1522-1583,1671-1676`、`electron/mcp/domains/notes.cjs:111`、`NotesSidebar.tsx:277,547`、`useReaderNotes.ts:779-785` | 真实库 11/29 笔记永久滞留无恢复/清理入口；阅读器侧栏点悬停垃圾桶零确认直接删除；`linkRowsBySourceId` 与 MCP `get_note` 未滤 `target.deleted_at IS NULL`；删文件夹误改已删笔记。 | ① 阅读器删笔记补 `confirmAction`；② 过滤已删目标并禁止 `updateNote`/`deleteFolder` 触碰已删记录；③ 完整交付 `FEAT-02` 回收站（列出/恢复/彻底删除与自动清理）。 |
| **NOTE-03** | `BUG` | **P1** | **Obsidian Vault 同步截断/破坏长标题、丢多行 YAML `tags`、回滚或重复生成仅移目录/改 frontmatter 的笔记**<br>`electron/backend/noteVault.cjs:72-97,991-1005,1166-1215,1397-1404` | 未在 frontmatter 存规范 `title`，仅以 80 字净化文件名回推标题；`mtimeMs` 漂移可覆盖哈希相等检查；变更检测忽略目录与标签；仅解析单行 YAML 不兼容 Obsidian Properties 多行列表；同名冲突检查不兼容 CRLF 且每次同步反复重写。 | ① frontmatter 显式写 `title` 并优先读取；② 哈希未变且路径未移不重导入；③ 变更检测纳入目录/`tags`/`pageKind`；④ 升级 frontmatter 解析支持多行 YAML 列表与单引号；⑤ 冲突后缀文件比对内容并兼容 `\r?\n`。 |
| **NOTE-04** | `BUG` | **P1** | **Markdown/TipTap 往返破坏 `taskList` 清单、Vault 隐藏 `noteAnchorBlock` 摘录、打开笔记把 `$50 to $100` 误变公式**<br>`electron/backend/noteVault.cjs:597,681-745`、`src/shared/markdownToTiptap.cjs:252,498-514`、`src/features/notes/notesTiptap.ts:14-37,183` | `serializeBlock` 漏 `taskList`/`taskItem` 令 6 套内置模板同步后变乱码；`noteAnchorBlock` 为 atom 导致 Vault `.md` 正文丢失摘录原文；每次打开重跑宽松 `$` 正则把货币误转 `inlineMath`。 | 补齐 `taskList`/`taskItem` 双向转换；Vault 导出在 `paperquay://anchor/` 下附只读引用摘录并在回导时保持 `anchors[]` 权威（ADR-0002）；对齐非货币 `$` 守卫并停止对结构化文档重跑全量正则升级。 |
| **NOTE-05** | `BUG` | **P1** | **4 处 Excerpt Anchor（ADR-0002）完整性破口**<br>`NoteEditor.tsx:266,902-925`、`NotesSidebar.tsx:113-119,246-256`、`electron/mcp/domains/notes.cjs:523-555`、`editor/extensions.tsx:137,228` | 编辑旧高亮笔记标题/标签保存时静默抹除 `anchors`/`pdfLocation`；侧栏「移除位置」留死卡；MCP `update_note(contentJson)` 可篡改卡片显示的原文快照；无 `bbox` 的页级锚点被禁用回跳。 | ① 卡片以规范 `anchors[]` 水合展示并在 MCP 写 `contentJson` 时校验/规范化原文快照不可篡改；② 保存不静默删除初始不在正文的旧锚点，删锚点卡需确认；③ 统一使用 `resolveNoteAnchorLocation` 支持页级回跳。 |
| **NOTE-06** | `BUG` | **P1** | **笔记工作区搜索绕过 FTS5/混合向量检索退化为 `LIKE`，且笔记向量漏抽双链/标签/公式**<br>`NotesWorkspace.tsx:1739-1785`、`useNotesStore.ts:126-135`、`NotesSidebar.tsx:169`、`NotesList.tsx:31`、`electron/backend/noteSearch.cjs:297-318` | 工具栏旁挂「重建笔记语义索引」，但搜索框实际只调 `notes_list` SQLite `LIKE`；阅读器侧栏虽调 `notes_search` 却按 `updatedAt` 重排丢弃相关性；`noteProse()` 跳过 atom 节点漏掉双链/标签/公式。 | 工作区搜索接入 `notes_search` 并展示召回通道与相关性排序；侧栏检索态默认按相关性排；`noteProse()` 纳入 `wikiLink`/`hashTag`/`inlineMath`/`blockMath`。 |
| **NOTE-07** | `BUG` | **P1** | **TipTap 公式渲染后不可编辑且无 `BlockMath` 入口 + `WikiLink` 超过 12 篇笔记即断实时改名**<br>`src/features/notes/editor/extensions.tsx:56,469-486,533`、`NoteEditorToolbar.tsx:413`、`slashMenu.ts:95`、`WikiLink.ts:88-107`、`NotesWorkspace.tsx:1064`、`NotesSidebar.tsx:565`、`noteStore.cjs:512-540` | `@tiptap/extension-mathematics` 未配 `onClick` 导致已插公式完全不可编辑；`WikiLink` 复用限 12 条的下拉列表解析标题（真实库已有 18 篇）；筛选态/侧栏点双链无响应；代码块内 `@param`/`[[foo]]` 污染 `note_paper_links`/`note_links`。 | ① 为 `InlineMath`/`BlockMath` 配 `onClick` 实时预览编辑浮层并补工具栏/斜杠 `BlockMath` 入口；② 分离无上限 `resolveTitleById` 与 12 条下拉；③ `openNote` 兜底 `getNote(id)` 并在 `NotesSidebar` 透传 `onOpenNote`/`onTagClick`；④ 改用 AST 遍历抽链接排除代码块与锚点，MCP 切 `listAllNotes`。 |
| **NOTE-08** | `BUG` | **P2** | **Vault 冲突/静默告警缺 UI + 表格禁拖选合并 + `pageKind` 与工作区断链 + 981–1103px 右栏裁切 + `>4 MiB` 草稿静默丢弃**<br>`NotesWorkspace.tsx:821,1715,2112`、`NoteEditor.tsx:161,766`、`tableCell.tsx:136-163`、`NoteEditorToolbar.tsx:363,400`、`PaperReference.ts:32-58`、`index.css:1788-1799` | 后台自动同步吞冲突与错误；表格 `mousedown` 强占选区致「合并单元格」不可达；工具栏链接/图片缺协议校验（放行 `javascript:`）；`pageKind` 在工作区不可见也未进脏检；APA 7 异步文献加载后不刷引文；981–1103px 右栏裁切且 `<=980px` CSS 隐藏与按钮状态脱节；侧栏缺标签浏览与平铺列表。 | 依次修补后台同步通知与冲突抽屉、表格拖选判定、工具栏安全 URI 校验、`pageKind` 工作区筛选/编辑、APA 7 文献到达刷新、响应式断点对齐 `1120px`（React 抽屉态）、侧栏标签浏览与平铺开关，并按 **D5** 落盘防抖自动保存与超限提示。 |

---

### 1.6 知识图谱（Knowledge Graph）、引文匹配与作者别名（`KG-01` ~ `KG-07`）

| 编号 | 类型 | 级别 | 问题标题与核心证据（`file:line` + 实机截图） | 根因与影响 | 修复 / 演进方案 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **KG-01** | `BUG` | **P1** | **258 篇真实图谱中心标签重叠成黑/白团 + 35+ 孤立节点排成生硬直线 + 图例切换视角失步（实机 `060-D1`/`063-D2`/`108-F3` 实锤）**<br>`src/features/graph/KnowledgeGraphWorkspace.tsx:181-225,686-692,1477-1522`、`graphPresentation.ts`、`graphLayout.ts` | 全览缩放级别下 LOD 同时放出 80+ 篇长多行英文标题互相叠压完全不可读；孤立连通分量按单行直线平铺横贯画布；点击图例开关边时自动切换 `viewMode`/`perspective` 却与画布保留的边集失步。 | ① 收紧全览 LOD 标签预算（仅显示 Top-K 高中心度枢纽节点或做屏幕空间 2D 碰撞避让，标签截断至单/双行 28 字符，悬浮/选中展开完整标题）；② 孤立节点改紧凑网格/外环聚类或可折叠「未关联文献 (N)」聚合节点；③ 解耦图例临时显隐与 `perspective` 状态，修 `Custom` 无法退出 `Focus` 及切换视角遗留不兼容 `localNodeId` 缺陷。 |
| **KG-02** | `BUG` | **P1** | **切回知识图谱双倍请求 `knowledge_graph_get` 并无条件清空后端 `graphSnapshotCache`**<br>`src/features/graph/KnowledgeGraphWorkspace.tsx:739-821,1437-1441,1877-1910` | `workspaceActive` `false→true` 同时触发 `loadGraph` 与 `shouldRefreshOnWorkspaceActivate → refreshGraph()`，后者硬清缓存再自增 `refreshToken`，导致 **100% 缓存穿透 + 每次切回主线程双倍重建**（实测 6.37s 才稳定）。 | 用 `dirtyWhileHiddenRef` 仅在隐藏期间收到变更事件时才刷新；删除切回无条件 `invalidateKnowledgeGraphCache()` 以及关系 CRUD 后的冗余前端清缓存调用。 |
| **KG-03** | `BUG` | **P1** | **作者别名子系统桌面与 MCP 写侧 0 入口、漏检东亚连写/连字符姓名且被机构视角忽略**<br>`electron/backend/libraryMetadata.cjs:895-922`、`src/services/library.ts:645-673`、`src/shared/authorIdentity.cjs:217-263`、`knowledgeGraphCommands.cjs:712`、`electron/mcp/prompts.cjs:23` | 4 个 IPC 封装在 `src/` 0 调用方，MCP `paperquay_lineage_graph` 引导用户确认作者合并后却无写工具可落盘；真实库 `Chi-Hyun Ahn`/`Chihyun Ahn`、`Sang Joon Shin`/`SangJoon Shin` 等 3 组连写东亚姓名漏检；`extractPaperInstitutions` 绕过 `resolveAuthorIdentity`。 | 扩展 `classifyVariantTokens` 识别去空格/连字符同名拼合；机构视角接入 `resolveAuthorIdentity(author, aliasMap)`；配套落地 `FEAT-03` 作者别名工作台与 MCP `list_author_aliases`/`manage_author_alias`。 |
| **KG-04** | `BUG` | **P1** | **引文匹配刚性 `\|year\|>1` 丢弃 100%（15/15）教材改版/访问日期互引 + Crossref 空引文缺负缓存**<br>`electron/backend/knowledgeGraphCommands.cjs:260-263,480-570`、`libraryMetadata.cjs:663-745`、`libraryCommands.cjs:705-714` | `extractYearNumber` 仅取首年份（错抓网页访问年份），且 `\|yearDiff\|>1` 砍掉 Raymer/Leishman/Gudmundsson/Uber 等经典核心互引；73 篇 Crossref 无引文的 DOI 论文每次同步均被重复请求；导入后后台抓完引文不广播刷新事件。 | ① 提取全部 4 位年份任一匹配即过，并对长精确标题（`>=28` 字）+ 姓氏一致放宽年份差；② 为空引文论文落负缓存时间戳 `references_fetched_at`；③ 后台引文保存后发刷新事件；④ 明确/迁移废弃 `paper_citations` 遗留表。 |
| **KG-05** | `BUG` | **P1** | **自定义关系在默认视角不可见、删文/删笔记后变孤儿、桌面改删缺乐观锁且新建重置布局**<br>`KnowledgeGraphWorkspace.tsx:181-225,1550-1565,1673,1717`、`graphRelationStore.cjs:147-159`、`libraryDatabaseStore.cjs:715,2009`、`knowledgeGraphCommands.cjs:1928-1934` | 除孤立 `custom` 视角外全默认 `custom_relation:false`（计数恒显 0）；无删除清理钩子致孤儿行污染 MCP；桌面改删漏 `expectedUpdatedAt` 弱化 ADR-0006；首次创建触发全画布重载与重置缩放。 | 默认在 `paper`/`mixed`/`note` 视角启用或独立叠加轻量自定义关系边（增量添加不重排）；删文/清笔记同步清关联行；桌面改删补传 `expectedUpdatedAt` 与节点校验。 |
| **KG-06** | `BUG` | **P1** | **位置缓存签名漏 `layoutMode`/`localLayout`/`localNodeId` 跳径向布局 + 47.7 KB `positions-v2` 泄漏进备份**<br>`src/features/graph/graphPresentation.ts:499-513`、`KnowledgeGraphWorkspace.tsx:1029-1042`、`graphLayout.ts:28-67,134-152`、`src/services/backupPackage.ts:34-47` | 同拓扑下切局部径向布局命中全局 fcose 缓存直接返回跳过径向重排与居中；坐标缓存以 16 位原始浮点写入 `localStorage` 并被完整打包进 `.pqbackup`，v2 清理又挂在懒加载图谱页后永不执行。 | 签名纳入 `layoutMode`/`localLayout`/`localNodeId` 且局部径向跳过坐标缓存；备份导出排除 `paperquay-graph-positions-*`、恢复时清理旧键、启动即清理 v1/v2，坐标量化取整（体积降 >60%）或迁入 IndexedDB。 |
| **KG-07** | `OPTIMIZE` | **P1** | **快照构建过水合/多余解密/未查缓存即解码 4096 维 BLOB + 滑块缺 `commitOnRelease` + 局部多跳 QA 漏论文**<br>`knowledgeGraphCommands.cjs:79-89,402,1419`、`rag/retrieval.cjs:203-295,444-475`、`GraphSidebar.tsx:669,862`、`graphLayoutRunner.ts:245-261`、`graphResearchActions.ts:22-53` | 每次缓存未命中均水合全文摘要/附件、调 `safeStorage` 解密无用密钥、先解码 3.4–32 MB 向量 BLOB 再查缓存；`Min similarity`/`Local depth` 拖动连杀 16 次 Worker；Worker 异常触发双回退；局部 QA/阅读清单写死 1 跳且在机构视角必败。 | 新增轻量 `loadGraphProjection()`、从内存取模型键免解密、向量几何缓存改先查元数据指纹再读 BLOB、缓存互引边；两个滑块补 `commitOnRelease`、修 `graphLayoutRunner` `pending.delete` 时机；局部邻域收集改 BFS 按 `localDepth` 展开并兼容机构节点 `paperIds`。 |

---

### 1.7 MCP Server、Agent Skills、设置窗口与工程测试门禁（`MCP` / `SET` / `ENG`）

| 编号 | 类型 | 级别 | 问题标题与核心证据（`file:line` + 实机截图） | 根因与影响 | 修复 / 演进方案 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **SET-01** | `BUG` | **P1** | **AI 模型重复「工具调用能力」下拉框 + 自定义科研模式逐字丢焦点 + 滑块错位（实机 `080-E-sec-04` 实锤）**<br>`src/features/reader/readerPreferencesModelsSection.tsx:523-539,555-569`、`readerPreferencesContent.tsx:581-610,2475-2489,2714-2717` | 粘贴残留导致每个模型预设卡片并排出现两个相同的「工具调用能力」下拉框；自定义科研模式 `key={\`${skill.id}-${index}\`}` 在编辑 `id` 时每打一字卸载重挂丢失焦点且外部刷新清空草稿；`qaMaxRounds` 滑块缺 flex 容器换行错位。 | 删除 `555-569` 重复块；自定义模式卡片改稳定客户端 UUID key 并保护未保存脏草稿；滑块与数值读数包 `flex items-center gap-2.5`。 |
| **SET-02** | `BUG` | **P1** | **两个未接线假开关（含违背 ADR-0005）+ 设置页信息层级/文案/主题入口/并发回跳问题（实机 `069/083/092/098` 实锤）**<br>`readerPreferencesContent.tsx:730-770,1038-1050,1550-1620`、`BackupTransferSection.tsx`、`ReaderPreferencesWindow.tsx:86`、`appSettingsCache.ts:47,352-397`、`App.tsx:483-496` | `createCategoryFolders`（违背 ADR-0005）与 `folderWatchEnabled` 后端 0 消费；文档解析页把仅兼容旧版 RetainPDF 的凭证覆盖放主流程 MinerU 之上；备份页暴露「UTF-16 code unit」技术黑话；侧栏左下角永久钉死「翻译缓存 0 块」；通用页缺主题选择、顶栏 `system` 模式恒显太阳图标；`pendingZoteroDir` 单标量并发回跳。 | 按 **D4** 移除两空转开关；将 RetainPDF 旧版凭证覆盖折叠并下移至文档解析底部；文案去技术黑话；「翻译缓存」迁入翻译分区；通用页增亮/暗/跟随系统选择器、顶栏补系统图标；`pendingZoteroDir` 改条目 ID 队列防回跳。 |
| **UI-01** | `BUG` | **P1** | **全局快捷键穿透模态 `Dialog` + 笔记标签按钮 `label-content-name-mismatch`（实机 `axe-core` 第 2 屏违规）+ 设置页无障碍/键盘缺口 + 按钮与暗色细节漂移**<br>`src/ui/commands.ts:154-201`、`src/ui/dialog.tsx:83-102`、`src/features/notes/editor/toolbar.tsx:369-388`、`settingsPrimitives.tsx:249-297`、`McpSettingsSection.tsx:160-184`、`readerPreferencesModelsSection.tsx:441-569`、`TabItem.tsx:89` | 打开确认/密码/设置模态框时 `Ctrl+W`/`Ctrl+K` 仍穿透关闭背后标签或叠开命令面板；带标签笔记的标签角标按钮（`toolbar.tsx:369-388`）内渲染可见数字 `<span>{count}</span>` 但 `aria-label={text.tagsPlaceholder}` 不含数字且未设 `aria-hidden="true"`，触发 `axe-core` `label-content-name-mismatch`（serious × 1）；`SettingsOptionGroup` 缺方向键漫游；6 个未进 `axeAudit` 的设置分区存在无 `htmlFor`/`aria-label` 控件；5 处交互控件裸 `outline-none`；设置页含 58 处裸 `.pq-button` 与 7 处 `h-7/h-8` 覆盖；暗色激活标签顶部留白边高光。 | ① `dialog.tsx` 导出 `hasOpenDialog()` 并在 `dispatchGlobalShortcutEvent` 拦截；② `notes/editor/toolbar.tsx:369-388` 将标签数量纳入 `aria-label`（如 `管理标签（N 个）` / `Manage tags (N)`）并给视觉角标 `<span>` 加 `aria-hidden="true"`，同时在 `tests/axeAudit.test.mjs` 增补带标签笔记用例；③ `SettingsOptionGroup` 补 WAI-ARIA 方向键与 `disabled` 支持；④ 补全 `<label htmlFor>` 与 `:focus-visible` 焦点环、扩展 `axeAudit.test.mjs` 扫全 10 个设置分区；⑤ 令牌化 `TabItem` 暗色阴影并随 Backlog #3 收敛设置按钮至 `<Button>`/`<IconButton>`。 |
| **MCP-01** | `BUG` | **P1** | **`paperquay_sync_from_zotero` 绕过 ADR-0006 乐观锁 + 零导入漏发写通知 + `set_paper_categories` 缺上限去重 + 孤儿 RAG 泄漏**<br>`electron/mcp/domains/zotero.cjs:410-467,516-532,590`、`papersWrite.cjs:160-174,277`、`papersBatchWrite.cjs:195-235`、`rag.cjs:48-77,224-436` | 应用运行期带 `allowWhileAppRunning:true` 同步重复 Zotero 论文直接 `requireVersion:false` 覆盖分类；零导入新建分类后不调 `markExternalWrite`；`set_paper_categories` 重复 ID 在同事务内自冲突；孤儿 RAG 泄漏见 `RAG-04`。 | 重复论文同步在 `guard.requireVersion` 下校验版本或跳过覆写；延迟建分类至有效导入或跟踪 `categoriesCreated>0` 发写通知；`set_paper_categories` 补去重与 200 上限。 |
| **ENG-01** | `BUG` | **P1** | **CI/发布/本地门禁漂移 + `skills:check` 补丁号误报 + E2E 与静态测试盲区 + 热点架构积压重排**<br>`.github/workflows/build.yml`、`release.yml:226-349`、`tests/mineruReaderLayout.test.mjs:47`、`tests/useBlockReparseOverrides.test.ts:456`、`scripts/Run-Checks.ps1`、`scripts/sync-skills.cjs:168-184`、`skills/paperquay-knowledge-search/SKILL.md:15`、`docs/verification/verify-paperquay/scripts/verify-paperquay.mjs` | CI/Release 未跑 `mineruReaderLayout.test.mjs`（缺 Windows 沙箱参数）与 `verify:desktop`；`release.yml` `build-electron` 缺 `timeout-minutes`；`Run-Checks.ps1` 漏 5 项门禁；`skills:check` 把相同内容的 `dirHash` 强绑补丁号误报失败；`paperquay-knowledge-search` 漏 2 个只读图谱工具；`verify-paperquay` 仅覆 4 条路径，66/362 测试为脆弱 `readFileSync` 正则；热点文件继续膨胀（`BlockViewer.tsx` 2,682L、`readerPreferencesContent.tsx` 2,935L）。 | ① 补齐 `mineruReaderLayout` 标志并将之与 `verify:desktop` 纳入 CI、`release.yml` 补 30min 超时与 `version:check`、`Run-Checks.ps1` 补全量门禁；② 修 `useBlockReparseOverrides` `act(...)` 警告；③ `sync-skills.cjs` 区分缺失元数据与内容变更并在 `bump-version.cjs` 加提醒、补齐 2 个只读图谱工具；④ 扩展 `verify-paperquay` 新增图谱/BlockViewer/RetainPDF Stub/笔记锚点/MCP stdio 4 条离线 E2E 旅程；⑤ 热点架构按功能成对深化（先 #3 → #2/#1 → #5/#7，严守 §4 不误拆 `backupImport.cjs`/`readerRag.ts`/`blockViewerContent.tsx`）。 |

---

## 2. 高杠杆新增功能方案矩阵（v0.7–v0.8 产品能力跃迁）

> 严格立足 PaperQuay 现有本地优先 + SQLite + MinerU + RetainPDF + MCP 架构底座，分为 **Tier A（收口已有 70%–90% 底座的高 ROI 能力）** 与 **Tier B（面向学术研究核心痛点的跃迁能力）**。

| 编号 | 级别 | 新增功能 | 痛点与现有底座复用 | 核心交付形态 |
| --- | :---: | :--- | :--- | :--- |
| **FEAT-01** | **P0** | **统一存储、RAG 索引与缓存治理中心** | 真实库 258 篇已膨胀至 **5.0 GB**（RAG 2.15 GB + MinerU 2.85 GB + 787 KB 历史），现有工具分散且不跨库对账。 | 独立 `{ active, l }` 设置分区 + `storage_audit_summary` / `storage_reclaim` IPC + MCP 只读健康指标：磁盘分项仪表盘、大体积 Top 论文榜、干跑预览与一键安全瘦身（孤儿 RAG、被取代 `pdf-text`、调试/原版 MinerU PDF、未引用图片、已删缓存、`pdf_assets` 对账补齐、历史 localStorage 清理），严格隔离 ADR-0003 暂停文献。 |
| **FEAT-02** | **P1** | **笔记回收站（Trash/Restore/Purge）与有界版本历史（`note_revisions`）** | `notes.deleted_at` 已存在但 38% 真实笔记成不可达僵尸；ADR-0002 重度锚点笔记误改或 Agent/Vault 覆盖缺跨会话回滚。 | 笔记侧栏底部增「回收站 (N)」支持预览/还原（重同步 FTS 与外链）/彻底删除/清空及 30 天保留策略；新增 `note_revisions`（每篇留最近 20 份自动快照，于 MCP 写、Vault 冲突及编辑检查点触发）与只读版本对比恢复抽屉。 |
| **FEAT-03** | **P1** | **作者消歧与别名工作台（Desktop UI + MCP `manage_author_alias`）** | 后端表/CRUD/IPC/模糊候选检测已 100% 建成，却 0 UI 调用方、0 MCP 写工具，真实库 12 组变体未合并且 `lineage-graph` 流程断链。 | 图谱侧栏与文献库更多菜单直达「作者变体与别名」弹窗：自动展示高置信变体簇（含论文数/机构/ORCID/支持东亚连写），1 键确认合并或管理已有规则；同步补 MCP `list_author_aliases` + ADR-0006 护栏 `manage_author_alias`。 |
| **FEAT-04** | **P1** | **阅读器护眼体验四件套：暗色/护眼 PDF 滤镜 + 页内搜索（`Ctrl+F`）+ 区域自由截图 + 对照多译版选择器** | 暗色 PDF 刺眼纯白；PDF.js 未接 `PDFFindController` 无法页内搜词；未解析 PDF 无法拖框截图表进笔记/QA；双译版论文在对照页无法切译版。 | ① 持久化 `pdfReadingAppearance: original \| dim \| sepia \| dark-invert`（仅作用于 `.canvasWrapper` 不反色高亮）；② 接 `PDFFindController` 配悬浮 `Ctrl+F` 搜索栏（上下跳转/计数/区分大小写）；③ 拖框区域截图复用 `pdfBlockCrop` 直发笔记/QA；④ 对照顶栏多译版 `<select>` 与未解析中栏一键「运行 MinerU 解析」按钮。 |
| **FEAT-05** | **P1** | **统一 Desktop & MCP 多格式引文引擎 + BibTeX/RIS/DOI 导入** | MCP 已有 `formatRis`/`formatCslJson`，笔记已有 GB/T 7714/APA7/IEEE，但桌面文献库仅能导 `.bib`（且重复实现、单篇缺 IEEE、无批量格式化复制与 `.bib`/`.ris` 导入）。 | 统一抽离 `src/shared/citationFormat.cjs`；在单篇详情、批量栏与分类菜单提供统一导出/复制弹窗（GB/T 7714 / APA 7 / IEEE / BibTeX / RIS / CSL-JSON / LaTeX `\cite{}` + 分类实时 `.bib` 同步）；补齐中文安全 `citationKey` 生成与 `.bib`/`.ris`/DOI 列表导入元数据关联。 |
| **FEAT-06** | **P2** | **细粒度备份范围 + 选择性恢复 + 启动恢复进度窗 + 已授权文件夹管理** | 全量迁移强绑 2.06 GB 调试图片/原版副本与 2.15 GB 向量库，启动恢复无窗盲等数分钟；已授权目录只进不出无法撤销。 | 拆分「MinerU 文本/译文/概览/手工编辑（默认开、压缩）」与「MinerU 页面图片/原版副本（默认关）」；导入预览支持勾选跳过 RAG/图片；`main.cjs` 启动恢复期展示进度窗；设置页增「已授权文件夹」查看与单条撤销。 |
| **FEAT-07** | **P2** | **非破坏性 SQLite PDF 高亮、便签批注与书签侧栏** | 当前 PDF.js 标注保存即复制多 MB 副本 PDF，无法被检索、笔记反链或 MCP `list_annotations` 感知；缺页内书签导航。 | 基于现有 `notes` 几何列（`pdf_page_number`/`pdf_bbox`/`highlight_color`）+ 轻量 `pdf_bookmarks` 建非破坏性叠加层：划词 1 键多色高亮/便签/转锚点卡（ADR-0002）；PDF 侧栏增「批注与书签」页签支持按色筛选与回跳；「导出压平标注 PDF」退为显式分享动作（复用已有 `pdf-lib`）。 |
| **FEAT-08** | **P2** | **arXiv 元数据解析 + OpenAlex 前向引用 + 本地 MinerU 参考文献提取 +「高频缺失核心文献」发现 + 重复文献安全合并** | 60.1%（155/258）论文因非 DOI 或 Crossref 空引文缺引用边；图谱 `reference` 视角文案承诺「未入库参考文献」却全丢弃 4,785 条外部引文；`PdfAssetAudit` 仅计数重复无法合并。 | ① 增 `export.arxiv.org` 元数据解析、OpenAlex `referenced_works` 兜底与前向 `cited_by_count`；② 新增离线 MinerU `References` 节解析补齐中文/会议/Elsevier 互引；③ 图谱/库内增「高频被引用缺失文献」发现面板（≥N 篇本地论文共同引用，1 键查 DOI/入库）；④ 基于 SHA-256 + DOI + 标题相似度提供事务级重复论文安全合并（保留全部笔记/锚点/译版/分类/标签）。 |
| **FEAT-09** | **P2** | **多文献结构化对比矩阵与证据抽取表（Comparison Matrix）** | `/synthesize` 综述锁在聊天流 Markdown 中，难做 10–30 篇论文的方法/数据集/指标横向核对与论文表格输出。 | 从多选文献/分类/智能视图发起对比矩阵：预设或自定义列 → 有界并发调用本地 RAG/MinerU 抽取（费用记入已有 `agent_runs`）→ 每单元格附原文引用与 `(pageIndex, blockId)` 一键回跳 PDF → 支持人工修订、SQLite 持久化，并导出 CSV / Markdown / LaTeX `booktabs` / 带锚点综合笔记（ADR-0002）。 |
| **FEAT-10** | **P2/P3** | **独立笔记导出（MD/HTML/PDF）+ Obsidian 别名/标题双链 + 键盘分拣队列与阅读分析看板** | 单篇笔记无法脱离 Obsidian 导出带引文/图片的分享稿；`[[Note\|Alias]]`/`[[Note#Heading]]` 不识别；258 篇文献 `tier=null` 缺快速分拣与全局阅读进度总览。 | ① 单篇/文件夹导出 MD（可选 GB/T 7714/APA7/IEEE 与抽离本地图片）/ HTML / `printToPDF`，补 `[[Note\|Alias]]`、`[[Note#Heading]]` 与右栏「未链接提及」；② 文献库首开内置默认 Smart Views、支持键盘 `1–5/0` 快速分拣 Tier 与全局阅读时长/完成率看板（复用已有 `pdfReadingHeatmaps`）。 |

---

## 3. 分阶段实施路线图（Batch 0 ~ Batch 7）

```mermaid
flowchart TD
  B0["Batch 0 (v0.6.24)<br/>安全/阻断/崩坏止血 + 基线门禁全绿<br/>CORE-01~05 · LIB-01~02 · RDR-01~02 · SET-01 · ENG-01(D7-5 + skills:check)"]
  B1["Batch 1 (v0.6.25)<br/>5 GB 存储治理与 RAG 提纯<br/>RAG-01~10 · MCP-01 · FEAT-01(存储治理中心)"]
  B2["Batch 2 (v0.6.26)<br/>阅读器性能/暗色对比度/960px 窄屏/全端 axe 0 违规<br/>RDR-03~09 · UI-01(含笔记标签角标) · LIB-06(含分类树 nested)"]
  B3["Batch 3 (v0.6.27)<br/>RetainPDF v5.2 收口 · Zotero · PDF 资产闭环<br/>LIB-03~05,07~08 · CORE-08~09 · SET-02"]
  B4["Batch 4 (v0.7.0)<br/>笔记全生命周期 + 知识图谱可读性与作者消歧<br/>NOTE-01~08 · KG-01~07 · FEAT-02 · FEAT-03"]
  B5["Batch 5 (v0.7.1)<br/>阅读器生产力四件套 + 多格式引文与导入导出<br/>FEAT-04 · FEAT-05 · FEAT-10(笔记导出/别名双链)"]
  B6["Batch 6 (v0.7.2)<br/>多 GB 备份升级 + 热点架构成对深化 + E2E 扩面<br/>CORE-06~07,10 · FEAT-06 · Backlog #1/#2/#3/#5/#7 · E2E"]
  B7["Batch 7 (v0.8.0)<br/>研究跃迁：非破坏 PDF 批注 · 对比矩阵 · 缺失引文与分拣<br/>FEAT-07 · FEAT-08 · FEAT-09 · FEAT-10(分拣/看板)"]

  B0 --> B1 --> B2 --> B3 --> B4 --> B5 --> B6 --> B7
```

### Batch 0（`v0.6.24` 紧急止血：P0 安全/阻断/崩坏与全部基线 CLI 门禁归绿）
- **涵盖编号**：`CORE-01`、`CORE-02`、`CORE-03`、`CORE-04`、`CORE-05`、`LIB-01`、`LIB-02`、`RDR-01`、`RDR-02`、`SET-01`、`NOTE-01`（浮层 `zIndex`）、`ENG-01`（D7-5 + `act` 警告 + **`skills:check` 解耦修复与 2 个只读图谱工具补齐**）。
- **核心改动白名单**：
  - `electron/ipcSecurity.cjs`、`electron/backend/{appSettingsCommands,libraryCommands,zoteroCommands,zoteroLocal,backupSources,pathPolicy,fileCommands,secretStorage,libraryMetadata,pdfMetadataCommands}.cjs`、`electron/ipcAllowlist.cjs`、`electron/preload.cjs`
  - `src/features/blocks/BlockViewer.tsx`、`src/app/index.css`、`src/features/reader/chat/{QaComposerBar,QaResearchModeBar,ChatHistoryPopover}.tsx`、`src/features/reader/assistantSidebarChat.tsx`、`src/hooks/useImeSafeTextareaValue.ts`、`src/features/reader/{readerPreferencesModelsSection,readerPreferencesContent}.tsx`、`src/features/notes/extensions/suggestionMenu.ts`
  - `scripts/sync-skills.cjs`、`scripts/bump-version.cjs`、`skills/paperquay-knowledge-search/SKILL.md`、`tests/skillsContract.test.mjs`、`tests/paperquaySkills.test.ts`
  - `tests/batch6BackendPerfD7.test.ts`、`tests/useBlockReparseOverrides.test.ts` + 对应新增安全与回归单测
- **验收门禁**：`npm run lint && npm run build && npm test && npm run version:check && npm run skills:check && node scripts/mcp-doctor.cjs --ci` **全部 100% 绿灯（0 FAIL、0 `act(...)` 警告）**；小写盘符 `c:\dev\PaperQuay` 实机启动 IPC 正常；实机截图复验 `BlockViewer` 工具栏、`QaComposerBar` `/xray`+历史、AI 模型单「工具调用能力」框与笔记双链不穿透设置弹窗。

### Batch 1（`v0.6.25` 5.0 GB 存储膨胀专项治理与 RAG 检索提纯）
- **涵盖编号**：`RAG-01` ~ `RAG-10`、`MCP-01`（孤儿 RAG 过滤）、`FEAT-01`（统一存储与缓存治理中心）。
- **核心改动白名单**：
  - `electron/backend/rag/{schema,indexing,retrieval}.cjs`、`electron/shared/ragSearch.cjs`、`electron/backend/{ragStore,ragMembership,ragWorker,ragWorkerHost,qaRetrievalToolbox,zipExtractor,mineruCacheCommands,libraryCommands,libraryDatabaseStore,libraryQuery,backupImport}.cjs`、`electron/mcp/domains/{rag,papers}.cjs`
  - `src/features/reader/{readerShared,readerRag,libraryRagIndexing}.ts`、`src/services/{localRag,qaSessions}.ts`、`src/utils/paperHistory.ts`、`src/shared/{ragQueryUtils,ragIndexVersions}.cjs`、`src/app/settings/StorageGovernanceSection.tsx`（新增 `{ active, l }` 自治分区）
- **验收门禁**：隔离复制用户 258 篇 / 5.0 GB 真实库，实跑「存储治理中心」干跑预览与一键瘦身，验证：① `paperquay-rag.sqlite` 与 `.mineru-cache` 合计释放 **≥ 3.0 GB（≥ 60%）**；② `rag_enabled=0` 的 29 篇暂停论文遵循 ADR-0003 完好保留；③ 检索 Top-K 0 孪生重复命中、MCP `search_knowledge_base` 0 孤儿命中；④ `npm run mcp:bundle && node scripts/mcp-doctor.cjs --ci && npm test`。

### Batch 2（`v0.6.26` 阅读器性能流畅度、暗色对比度、全端 `960–1104px` 窄屏与全端 `axe-core` 0 违规修复）
- **涵盖编号**：`RDR-03` ~ `RDR-09`、`UI-01`（含实机第 2 屏笔记页带标签按钮 `label-content-name-mismatch` × 1）、`LIB-06`（`PaperRagPanel` 卡片化、英文批量栏术语与单行收口、`journalArticle` 本地化、实机第 1 屏文献库分类树 `nested-interactive` × 5、`960px` 窄屏、Ctrl+多选与编辑滚动）。
- **核心改动白名单**：
  - `src/features/reader/{assistantSidebarChat,DocumentReaderTab,TranslatedPdfPane}.tsx`、`src/features/reader/chat/{QaResearchModeBar,HtmlAnswerFrame}.tsx`、`src/features/reader/hooks/{useReaderDocument,useReaderQa}.ts`、`src/features/blocks/{BlockViewer,blockViewerContent,BlockReparseModal,ParseEditsDialog}.tsx`、`src/features/pdf/{PdfViewerToolbar.tsx,hooks/usePdfBlockOverlay.tsx,hooks/usePdfOutline.ts,hooks/usePdfThumbnails.ts,hooks/usePdfScrollRestore.ts}`
  - `src/features/literature/{LiteratureLibraryView.tsx,details/PaperRagPanel.tsx,components/LiteraturePaperDetails.tsx,components/LiteratureCategorySidebar.tsx,components/LiteratureFilterPopover.tsx}`、`src/features/notes/editor/toolbar.tsx`、`src/ui/{commands.ts,dialog.tsx}`、`src/components/tabs/TabItem.tsx`、`src/app/index.css`、`tests/axeAudit.test.mjs`
- **验收门禁**：`node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs` + `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`（扩至文献库分类树、带标签笔记、全 10 设置分区 + 暗色 `HtmlAnswerFrame`/`<mark>` **全部 0 违规**）+ `PAPERQUAY_READER_LAYOUT=1 node --test tests/mineruReaderLayout.test.mjs`；实机复测分栏拖拽 `< 300ms` 零裁切、`980×720` 全工作区零硬裁切。

### Batch 3（`v0.6.27` RetainPDF v5.2.0 闭环、Zotero/元数据加固、PDF 资产对账与更新器安全）
- **涵盖编号**：`LIB-03`、`LIB-04`、`LIB-05`、`LIB-07`、`LIB-08`、`CORE-08`、`CORE-09`、`SET-02`、`MCP-01`（Zotero 乐观锁/批改去重）。
- **核心改动白名单**：
  - `electron/backend/{retainPdfIntegration,translatedPdfAttachments,libraryDatabaseStore,libraryCommands,libraryAttachments,pdfAssetRenameExecutor,pdfAssetGovernance,zoteroLocal,updateCommands}.cjs`、`installer.nsh`、`src/shared/zoteroItemMetadata.cjs`、`electron/mcp/domains/{zotero,papersWrite,papersBatchWrite}.cjs`
  - `src/features/literature/{components/RetainPdfTranslationPanel.tsx,components/LiteraturePaperDetails.tsx,components/LiteratureCategorySidebar.tsx,details/paperDetailsDraft.ts,hooks/useImportFlow.ts,hooks/useMetadataJobs.ts,hooks/useBatchOperations.ts,retainPdfUiState.ts,literatureLibraryUtils.ts}`、`src/app/settings/appSettingsCache.ts`、`src/features/reader/{readerPreferencesContent,ReaderPreferencesWindow}.tsx`、`src/app/App.tsx`
- **验收门禁**：RetainPDF 连续 4 次原地重渲染 + `sbs` 下载全绿单测；Zotero 10 分类库 `snapshotsCreated === 1` 且保留 DOI/卷期页码/标签；`COUNT(attachments) === COUNT(pdf_attachment_bindings)` 全生命周期守恒；`app_update_install` 确认先完成 `shutdownBackend()`。

### Batch 4（`v0.7.0` 笔记全生命周期治理 + 知识图谱可读性重构与作者消歧工作台）
- **涵盖编号**：`NOTE-01`（剩余摘录/副标题）~ `NOTE-08`、`FEAT-02`（回收站与版本历史）、`KG-01` ~ `KG-07`、`FEAT-03`（作者别名工作台 + MCP 写工具）。
- **核心改动白名单**：
  - `electron/backend/{noteStore,noteCommands,noteVault,noteSearch}.cjs`、`src/shared/markdownToTiptap.cjs`、`src/features/notes/{NotesWorkspace,NoteEditor,NoteEditorToolbar,NotesSidebar,notesTiptap,noteHealth}.*`、`src/features/notes/editor/*`、`src/features/notes/extensions/*`、`src/stores/useNotesStore.ts`
  - `electron/backend/{knowledgeGraphCommands,graphRelationStore,graphSnapshotCache,libraryMetadata}.cjs`、`src/shared/authorIdentity.cjs`、`src/features/graph/{KnowledgeGraphWorkspace,GraphSidebar,graphPresentation,graphLayout,graphLayoutRunner,graphResearchActions}.*`
  - `electron/mcp/{mcpTools,prompts}.cjs`、`electron/mcp/domains/{notes,graphSummary,graphRelations}.cjs`、`skills/`
- **验收门禁**：258 篇真实库图谱实机截图验证中心区零文字团、孤立节点整齐聚合、切回图谱 `graphSnapshotCache.hits > 0`；作者别名工作台一键合并真实库 7+ 组变体；笔记回收站还原/清空、TipTap 公式点击编辑、`$50 to $100` 无误转、Obsidian 多行 YAML 同步与 `NotesWorkspace` 混合向量搜索全通过；`npm run mcp:bundle && node scripts/mcp-doctor.cjs --ci && npm run skills:check`。

### Batch 5（`v0.7.1` 阅读器生产力四件套 + 统一多格式引文与笔记独立导出）
- **涵盖编号**：`RDR-10`、`FEAT-04`（PDF 护眼滤镜/`Ctrl+F`/区域截图/多译版选择/空态一键解析）、`FEAT-05`（统一引文引擎 + BibTeX/RIS/DOI 导入导出）、`FEAT-10`（单篇/文件夹笔记导出 + Obsidian `[[Note|Alias]]`/`[[Note#Heading]]` + 未链接提及）。
- **验收门禁**：暗色四档 PDF 滤镜实机对比截图；`Ctrl+F` 多页检索高亮与跳转；多译版对照切换；Desktop 与 MCP `export_citations` 产出字节一致的 BibTeX/RIS/CSL-JSON；单篇笔记导出含图片与自选 GB/T 7714/APA7/IEEE 参考文献。

### Batch 6（`v0.7.2` 多 GB 备份扩展性、热点架构成对深化与 CI/E2E 全覆盖）
- **涵盖编号**：`CORE-06`、`CORE-07`、`CORE-10`、`FEAT-06`（细粒度备份与启动恢复进度窗 + 已授权目录撤销）、`ENG-01`（CI/Release 门禁与 `Run-Checks.ps1` 统一 + 扩展 `verify-paperquay` 4 条新 E2E 旅程，注：`D7-5`/`act`/`skills:check` 已于 Batch 0 完成）、热点架构深化 Backlog `#1`（MCP 描述符与自动写护栏）、`#2`（声明式 IPC 命令平面清零剩余未校验命令）、`#3`（设置窗口 `<10` Props 收口）、`#5`（`GraphCanvasController` headless 可测化）、`#7`（`BlockVisualRepairSession`）。
- **验收门禁**：500 MB SQLite + 10,000 文件合成库导出/恢复压测验证体积降 >65% 与进度窗可见；`MAX_UNTYPED_IPC_COMMANDS` 降至 0（写/I/O 命令全覆 Schema）；`verify-paperquay e2e --journey smoke-all`（含图谱/BlockViewer/RetainPDF Stub/笔记锚点/MCP stdio）全绿；`.github/workflows/build.yml` 与 `release.yml` 门禁完全对齐。

### Batch 7（`v0.8.0` 深度学术研究能力跃迁）
- **涵盖编号**：`FEAT-07`（非破坏性 SQLite PDF 高亮/便签/书签侧栏）、`FEAT-08`（arXiv 解析 + OpenAlex 前向引用 + MinerU 本地引文提取 + 高频缺失核心文献发现 + 重复文献安全合并）、`FEAT-09`（多文献结构化对比矩阵与单元格级 PDF 溯源）、`FEAT-10`（键盘分拣队列、内置 Smart Views 与个人阅读分析看板）。
- **验收门禁**：PDF 非破坏性标注不改原 PDF SHA-256（兼容 ADR-0005）且同步出现在笔记与 MCP `list_annotations`；10 篇论文对比矩阵并发抽取可取消/重试、单元格点击精准跳转 PDF/Block 并导出有效 LaTeX `booktabs`；重复论文合并事务零丢失附件/笔记/锚点/问答。

---

## 4. 实机测试覆盖范围与安全隔离边界声明

- **已实机验证（基于 `%APPDATA%\PaperQuay` 完整隔离副本，零修改用户真实库）**：
  - Round 1（40 步 / 123 张前中后截图）：冷启动加载 258 篇论文、分类筛选、关键词搜索、排序/视图、多选批量栏、右侧详情与 RetainPDF、命令面板 `Ctrl+K`、打开双译版与公式论文、双 PDF 对照、分栏拖拽、PDF 缩放、侧栏 QA `/` 研究模式菜单与历史、笔记工作区与锚点与 `[[` 双链、258 篇知识图谱加载与视角切换、设置窗口全部 10 个二级分页、浅/暗双主题、中/英双语，以及 10 屏 `axe-core` WCAG 2.1 AA 实测。
  - Round 2（17 步 / 47 张截图）：英文模式下批量栏/阅读器 QA/右侧摘录面板、真 `980×720` 双 PDF 对照、以及 `axe-core` 违规精确 DOM 节点抓取。
  - Round 3（8 步 / 24 张截图）：中文筛选弹窗、PDF 存储体检弹窗、元数据编辑展开态、PDF 文件名规范化预览弹窗（仅预览未点应用）、真 `980×720` 文献库/笔记/设置窗口。
- **刻意未触发的写边界（待对应批次实施后在隔离合成夹具中验证）**：
  - 未向外部云 API（MinerU / OpenAlex / LLM / Embedding）发起真实扣费调用（隔离副本已清空全部 API 密钥）。
  - 未对用户真实 `paperquay_pdf2` 或 `paperquay_note2` 目录执行任何文件改名、删除或 Vault 写入（隔离副本已将 Vault 与译版写目录重定向至临时目录，并仅停留在预览/取消态）。
  - 未执行真实 Windows NSIS 安装覆盖重启（依赖打包构建与 `installer.nsh` 专项测试验证）。

---

## 5. 执行闭环与实机验证记录（2026-12-26，`v0.8.0`）

- **全量实施**：Batch 0 → Batch 7（含决策 D1–D6 与热点深化 Backlog `#1/#2/#3/#5/#7`）全部落地并通过分批门禁。
- **5.0 GB 真实库隔离实测（258 篇真实论文，零修改 `%APPDATA%\PaperQuay`，零 API 费用）**：
  - **纯 float32 清理 + 压实（31.7s，0 错误）**：`paperquay-rag.sqlite` `2,149.75 MB → 970.92 MB`（-54.8%），`.mineru-cache` `2,846.38 MB → 1,566.12 MB`（-45.0%），合计释放 **2,459.10 MB（2.40 GiB / 49.2%）**。
  - **叠加可选离线 `int8` 量化压实（零重嵌费用）**：`paperquay-rag.sqlite` 进一步压至 **407.94 MB**（-81.0%），合计释放 **3,022.07 MB（2.95 GiB / 60.5%）**。
  - **红线与数据一致性核验**：29/29 篇 `rag_enabled=0` 暂停文献分块 0 漂移（ADR-0003）；`pdf_assets` 对账补齐至 `334 === 334`（CORE-08）；同步修复真实存量库旧版 `paper_processing_status` `CHECK` 约束与 4 个废弃触发器并完成 258 篇校准（`217 parsed + 41 missing`）；实机小写盘符 `c:\dev\PaperQuay` 启动 Electron 0 渲染异常，加载 258 篇论文、413 图谱节点 / 1,961 边、11 条可恢复回收站笔记、14 组作者变体簇与 Top-10 高频缺失引文。
- **离线 E2E 与全仓门禁**：`npm run verify:desktop` 8/8 旅程通过；`npm run lint`、`npm run typecheck`（7 套 tsconfig）、`npm run build`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（48 工具）、`npm run skills:sync -- --all` + `npm run skills:check`、`npm run version:check`（`v0.8.0`）、`npm audit --omit=dev --audit-level=high`、实机 Electron `axe-core`（30/30 视图 0 违规）、`mineruReaderLayout` 及全量 `npm test` 全部通过。
