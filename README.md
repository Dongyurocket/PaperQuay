<h1 align="center">PaperQuay</h1>

<p align="center">
  中文 | <a href="./README_EN.md">English</a>
</p>

<p align="center">
  <strong>本地优先的开源 AI 论文工作台。</strong><br>
  PDF 阅读、全文翻译、结构化概览、笔记、本地 RAG 与外部 Agent 接入，集中在一个桌面应用里。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.6.16-2563eb?style=flat-square" alt="Version v0.6.16">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-4b5563?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/built%20with-Electron-47848f?style=flat-square" alt="Electron">
  <img src="https://img.shields.io/badge/frontend-React%20%2B%20TypeScript-0f766e?style=flat-square" alt="React TypeScript">
  <img src="https://img.shields.io/badge/storage-local%20SQLite-111827?style=flat-square" alt="本地 SQLite 存储">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--only-b91c1c?style=flat-square" alt="AGPL-3.0-only">
</p>

<p align="center">
  <a href="./docs/USER_MANUAL.zh-CN.md">用户手册</a> |
  <a href="#近期更新">近期更新</a> |
  <a href="#功能概览">功能概览</a> |
  <a href="#下载与安装">下载与安装</a> |
  <a href="#mcp-与外部-agent">MCP</a> |
  <a href="#本地开发">本地开发</a> |
  <a href="./CHANGELOG.md">更新日志</a>
</p>

> **仓库说明**：本项目基于 [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay)，由 [@Dongyurocket](https://github.com/Dongyurocket) 维护，许可证为 `AGPL-3.0-only`。Fork 版增强了排版清洗、BBox 原始切片、AI 区块重析、长文档分卷、本地 RAG、MCP 混合检索和 Zotero 选择性同步。

<p align="center">
  <img src="./docs/assets/readme-hero.svg" alt="PaperQuay 功能概览" width="920">
</p>

---

## 这是什么

PaperQuay 面向研究生、科研人员和需要持续阅读论文的用户。文献导入、阅读、翻译、概览、批注、笔记、整理和知识库检索都在本地完成。Zotero 可作为导入来源，但不是必需依赖。

| 常见问题 | PaperQuay 的做法 |
| --- | --- |
| 翻译打断阅读 | 全文翻译按结构块缓存，点击原文即可查看对应译文 |
| 中英文对照分散注意力 | 保留原始 PDF，需要时再跳到对应译文 |
| 笔记脱离原文 | 笔记、标签、双链和文献引用保存在本地，可跳回 PDF 位置 |
| 逐篇速读耗时 | 在文献库中生成并保存结构化概览 |
| 模型选择受限 | 支持任意 OpenAI 兼容接口、模型和参数 |
| 文献整理繁琐 | 外部 Agent 经 MCP 批量补全元数据、打标签和分类，写入可预览、可回读 |

<p align="center">
  <img src="./docs/assets/main.png" alt="PaperQuay 文献库与详情面板" width="1200">
</p>

---

## 近期更新

- **v0.6.15**：全面优化 **5 个配套 Agent Skills（`skills/paperquay-*`）与全量 MCP 工具契约覆盖**。补齐 3 个顶层 Skill 触发描述漏列的新分支（`paperquay-research-workflow` 补齐 `lineage-graph` 课题组与学术谱系建图、`paperquay-library-manage` 补齐 PDF 文件名规范化/批量重命名、`paperquay-notes` 补齐侧边栏 QA 蒸馏与 `overview`/`log` 刷新并前置关键词）；重构 `paperquay-knowledge-search` 删除三重重复工具名墙并将证据输出完成判据提回顶层；将 `paperquay-research-workflow` 路由表改为直指 `references/*.md` 消除两跳读取开销，同步 `manifest.yaml` 缺失工具并移除个人外部 Skill 名硬编码，统一全部 7 份方法参考包的步骤与完成判据；升级 `tests/paperquaySkills.test.ts` 支持渐进披露整目录校验并锁定 5 个 Skill 对全部 **46 个 MCP 工具** 的 100% 覆盖棘轮，同时校准 `docs/architecture/mcp-agent-flow.md` 工具计数。
- **v0.6.14**：上线 **PDF（含翻译版 PDF）文件名规范化与正则清洗全链路（Batch 1–5）**。新增统一命名与正则引擎 `pdfNamingEngine.cjs`（原版默认 `{year}_{authorLast}_{title}`、译版默认 `{originalStem}_{language}`、15 个占位符、3 套命名预设、内置下载噪声剥离、最多 30 条有序自定义正则与静态 ReDoS 防线、Windows 240 字符完整路径预算保后缀截断及 `on-conflict` `__<shortId8>` 确定性冲突消解）；新增原子改名执行与一键撤销引擎 `pdfAssetRenameExecutor.cjs`（五重安全守卫严禁触碰外链/`keep`/符号链接逃逸/RetainPDF 活跃任务/共享路径，支持两阶段 `.pq-rename-*.tmp.pdf` 防环与 Windows 仅大小写改名、单条 SQLite 事务与磁盘补偿回滚、`EBUSY` 外部文件锁隔离、崩溃残留恢复及一键撤销）；补齐已打开阅读器标签页（含后台隐藏标签与 PDF 对照双栏）改名/撤销无缝热同步，保持当前页码、滚动位置、热力图与 `pdfVariants` 变体列表零丢失；设置页「文库与 Zotero」升级命名模板、可折叠正则清洗与实时试算面板，在「PDF 存储体检」、多选批量工具栏、单篇详情/译版胶囊菜单提供预览-勾选-执行-撤销闭环与元数据/译版语言更新后的可配联动提示（`off`/`prompt`/`auto`）；MCP 扩充至 **46 工具（28 只读 / 18 写入）**，新增 `preview_pdf_filename_normalization` 与 `normalize_pdf_filenames` 并同步更新 `paperquay-library-manage` Skill。
- **v0.6.13**：正式发布 **v0.6.10 全面审查 6 批次 / 30 项整改（安全边界与备份恢复、MCP 与存储并发、笔记与 Vault 完整性、AI/RAG/KaTeX、前端生命周期与渲染性能、Electron Fuses / 依赖安全升级 / CI 发布链加固）**。加固 `pathPolicy` / Zotero 单文件只读 PDF 授权与 UNC 拦截、隔离 `qaAgenticLoop` 主进程 `trustedContext`、修复备份恢复明文密钥立即重加密与 `shutdownBackend` 一致性回滚、加固 RetainPDF/MinerU 路径与 SSRF 边界；排除 MCP bundle 内 `electron` 包装器兼容旧 `enc:v1:` 密文，升级 `vite.sharedCjs.ts` 为 AST 转译恢复开发态启动；修复 `NoteEditor` 草稿恢复卡死、`/synthesize` 多篇 Map-Reduce 引文 ID 归一化、Vault 缺基线保护与表格/锚点双向保真、SSE 重复与 KaTeX 线性防 ReDoS、RAG 空白名单与窗关中止；知识图谱自定义关系迁入 SQLite（`v2` + 乐观锁），互近邻与 Zotero 分批水合大幅提速并补齐桌面侧栏 QA Worker 卸载；全文翻译托管至模块级管理器支持 `TaskCenter` 跨页取消与 `beforeunload` 中止，阅读器 QA Bridge Store 与图谱 rAF 悬停显著改善高频交互流畅度；启用 6 项 Electron Fuses（禁用 `NODE_OPTIONS`/`--inspect` 并保持 `runAsNode: true` 兼容 MCP）、补齐全部高危 IPC Schema 棘轮，升级 `electron@42.11.18` / `adm-zip@0.6.1` / `@tiptap/*@3.35.2` / `vite@8.4.4` / `electron-builder@26.18.1` 实现生产高危 0 漏洞，修复自动更新 `isUpdateAvailable` 误判并加固 `build.yml` / `release.yml` 顺序与防覆盖。
- **v0.6.10**：修复 **问答 Markdown 嵌套列表公式报红（`remark-math` 节点 `data.hChildren` 未同步 + 列表内缩进 `$$...$$` 降级）**，并全面优化 **侧边栏科研模式易用性与提问引导（零输入一键直跑 + 动态占位/示例骨架 + 全宽度入口）**。新增 `syncRemarkMathNodeValue` 同步更新 `node.value` 与 `node.data.hChildren`，恢复全仓 3 处 `ReactMarkdown + rehype-katex` 管线的全部 KaTeX 预处理（行内 `\tag{...}` 安全降级、`eqnarray` 转 `aligned`、旧字体与粘连命令清洗）；升级 `normalizeMarkdownMath` 跟踪活动列表内容缩进列，放行二级嵌套列表 4–6 空格缩进的独立 `$$...$$` 并保留前导缩进展开为块级公式（保留右侧编号且不拆裂列表，顶层缩进代码块维持 `<pre><code>`）；6 个内置科研模式按 `inputPolicy` 分为直跑型（`/xray` `/card` `/audit` `/synthesize`，放开空发并使用面向论文结构的 `defaultPrompt` 提升 Round-0 RAG 召回）与素材型（`/idea` `/polish`，提供带 `【...】` 填空骨架的示例芯片），状态条补充用途说明、`selected` 0 篇提示与「当前为单轮 · 切至多轮」一键切换，补齐 `/` 菜单用途与 `summary` 关键词搜索、空会话科研模式卡片入口、宽栏（`>540px`）模式弹出按钮及设置页自定义技能引导选项。
- **v0.6.9**：大幅加速并加固阅读器 **「逐块 AI 视觉重析」全链路（受控并发 + 批量安全落盘 + 模型选择 + 请求级真取消 + WebP 分级同页批切）**，并修复两项批处理缺陷。新增纯调度引擎 `aiRepairBatchRunner.ts`（默认并发 `3`、弹窗支持 `1–4` 可调且记忆偏好，按页升序调度，遇 HTTP `429` 自动降并发冷却重试一次，遇 `401`/`403`/视觉不支持/存储异常快速熔断）；`useBlockReparseOverrides` 新增串行写锁队列与 `saveOverridesBatch` 单次原子批量落盘，消除并发写覆盖风险；`BlockViewer` 弹窗新增可用视觉模型选择器、可选「低思考提速（`reasoning_effort=low`）」勾选、实时进度汇总与「仅重试失败块」，并锁定批次快照修复运行中提示块数与进度总数漂移问题；新增 `handleRetranslateBlocks` 在整批修复完成后统一重译原本已译的修复块，修复逐块触发撞上 `translating` 锁静默漏译的问题；主进程新增 `reparse_block_cancel` IPC（按 `senderId:requestId` 隔离，同步登记白名单与 schema），停止修复时秒级中止所有在途请求；`pdfBlockCrop.ts` 新增 `getPdfPageBlockCropDataUrls` 同页单次解码批切、WebP 0.90（回退 JPEG/PNG）压缩编码及块类型分级倍率（公式/表格维持 `2.75x`，普通段落降为 `2.0x`）。
- **v0.6.8**：根治 **全新打开全局/多连通分量知识图谱时的 45° 斜线塌缩、历史 `v2` 缓存污染、增量重合坐标共线与切换视角时的陈旧快照冻结问题**。新增按连通分量（`>= 4` 节点）+ 全局联合判定的 `isDegenerateGraphTopologyLayout` 与确定性 2D 螺旋兜底 `buildDeterministic2DFallbackPositions`，消除孤立节点排布拉高全局纵横比导致主分量 45° 退化漏检的盲区；无头布局（`graphLayoutHeadless.ts`）在 `packDisconnectedComponents` 之前做退化拦截与去坐标随机重试，并对重合/退化非零输入做黄金角防重叠抖动；位置缓存升级至 `paperquay-graph-positions-v3` 并自动清理 `v1`/`v2` 历史投毒缓存，全量与增量布局统一触发退化自愈；`KnowledgeGraphWorkspace` 补齐 `loadRequestKey` 陈旧快照守卫、将边类型与语义阈值纳入 `graphScopeKey` 并在视角/边类型/阈值变化时触发重排，补齐增量新节点占格防碰撞与 `ResizeObserver` 挂起布局排空。
- **v0.6.7**：完成 **文库质量分档与智能视图、MCP 44 工具批量治理与谱系图谱、机构视角知识图谱、Markdown 表格稳健粘贴及 QA 验真锚点直转笔记**。文献新增 `tier`（`T1`/`T2`/`T3`/`ref`/`archive`）、多标签 `AND`/`OR`/`NOT` 组合筛选与 SQLite 持久化「智能视图」（`saved_views`），阅读器可将任意智能视图选作动态 RAG 范围；分类新增 `default_rag_enabled` 默认策略与递归后代的无损批量知识库开关；完成 `normalizePaperYear`、中文主标题镜像去重及 `noteStore` 规范化 `paperId` 自动迁移；笔记编辑器升级多行 Markdown 表格解析与粘贴拦截（`markdownPaste.ts`）；补齐 `authors.ror_id` / `author_aliases`、OpenAlex 逐作者单位合并与共享 `authorIdentity.cjs`，知识图谱上线「机构视角」与 `graph` 外部写热刷新；MCP 扩充至 **44 工具（27 只读 / 17 写入）** 与 **7 个内置 Prompts**，新增 `set_papers_rag_enabled`、`batch_update_papers`、`get_library_graph_summary`、`list_graph_relations`、`manage_graph_relation`、`paperquay_lineage_graph`，增强 `search_papers`（上限 200 / 多标签 / `tier` / `missingFields`）与 `create_note`（验真 `anchors[]`、`fromQaSessionId` 直转）/`list_qa_sessions`（`undistilledOnly`），同步升级 3 个配套 Skills 与 3 份参考包。
- **v0.6.6**：将 **「移出知识库」改为无损暂停并保留已有 RAG 索引，重新「加入知识库」即恢复检索，同时新增详情页手动「清除索引」入口**。桌面端 `library_set_rag_membership` 与 MCP `update_paper(ragEnabled: false)` 均不再物理删除 `rag_chunks`/`rag_indexes`/`rag_document_vectors`（同时停用启动清索引对账，保留 `paperId` 写锁拦截与删文时的索引清理）；全链路补齐排除文献过滤（桌面知识图谱语义边、图谱与侧栏工具箱向量模型选择、MCP `get_library_overview` 统计与 `pickVectorDimension`、`get_paper_brief` 排除态与保留索引元数据、`get_paper_outline` 的 RAG 回退及 `getChunkContext`）；前端单篇/批量移出与加入知识库改为直接切换无确认弹窗，详情页「本地知识库」面板在存在已存索引时提供带危险确认弹窗的「清除索引」按钮（接入 `library_clear_paper_rag_index`）。
- **v0.6.5**：修复 **MCP `update_paper` 缺少 `ragEnabled`、笔记摘录块标签污染与块头选区边界、知识图谱切换主题社区退化为 45° 斜线，以及 v0.6.4 笔记 Vault 同步 `pathPolicy` 升级授权死锁**。MCP `update_paper` 开放布尔字段 `ragEnabled`（事务原子持久化、保留 `savePaper` 防覆盖不变式、`false` 时清理文献 RAG 索引并保留笔记与原件）；`noteStore` 改为基于 `contentJson` 的结构化标签提取并跳过 `noteAnchorBlock`/`codeBlock`/行内 `code`，解除历史快照标签（如 `#4`）删后复活锁死；加固 `[data-pq-selection-ignore="true"] *` 选区隔离、消除擦碰相邻块浮动块头误计 `blockId` 并补齐摘录/预览卡元信息头 `select-none`；无头 Cytoscape 显式传 `layout: { name: 'preset' }` 根除初始坐标归零与 45° 共线塌缩，为社区/分面/视角切换补全全量重排 + `fit` 与退化缓存自愈；统一 `NOTE_VAULT_UNAUTHORIZED` 稳定错误码、将 `notesVaultDir` 按 `.paperquay-vault.json` 纳入 `path_authorization_status`，并在笔记页自动拉起目录授权续跑、设置页「通用 → 笔记与 Vault」补齐目录展示、更换、解绑与授权告警条。
- **v0.6.4**：完成 **RetainPDF v5.0.7+ 全链路兼容与阶段重试升级、MCP 协议加固（39 工具 / 4 Resources / 6 Prompts）、Skills 渐进披露路由器与侧边栏科研技能层**。修复 RetainPDF `safe:v1:` 加密凭证阻断（支持 `capabilities` + 白名单 `credential_ref` 无明文复用与 PaperQuay 加密覆盖兜底）、`workers=0`/`compile_workers=0`、`RenderInput` 15+ 项映射、`ocr/translation.options`、`health degraded`、创建期取消竞态与 5 次指数退避轮询，并上线 `stage-actions` / `retry-stage`（原地重渲染 / 仅重试翻译 / 彻底重跑 / `allow_partial_export`）、`409 derived_job_active` 后台接管、`Idempotency-Key` 与双栏对照 PDF 下载；MCP 支持 `2025-06-18` 协商与 `structuredContent`、调用前严格参数校验（含拼写建议）与结构化错误信封，新增 4 只读工具（`list_paper_figures_and_tables`、`get_papers_brief`、`list_qa_sessions`、`get_qa_session`）、4 个 Resources 与 6 个 Prompts，增强 `search_knowledge_base(paperIds)` 与 `read_paper_content(blockId/chunkId, around, maxChars)`；5 个 Agent Skills 清除裸仓库相对路径并升级 `paperquay-research-workflow` 路由器（`manifest.yaml` + 6 份 `references/` + `skillsContract.test.mjs` 契约门禁）；侧边栏问答新增首批 6 个洁净室科研模式（`/xray` `/card` `/audit` `/synthesize` `/idea` `/polish`，普通问答 0 额外 Token）、L1>L2>L3 提示词优先级链与真实 Token 预算核算、程序化 `locatorState` 与 `<5ms` 确定性审计器、多篇 `/synthesize` 保溯源 Map-Reduce 及支持 JSON/YAML 导入导出的自定义声明式科研技能。
- **v0.6.3**：完成 **6 批次 / 44 项全链路综合缺陷修复、性能优化、架构拆解与门禁清零**。收窄 `pathPolicy` 与 Notes Vault 安全边界并根治双向冲突风暴；修复自适应多轮 QA 选定范围、流式/协议及 500k 选区下游护栏与 Map-Reduce 取消，落地自适应 QA Batch 4 只读工具（含图块视觉 `supportsVision` 透传、笔记批注与图谱邻居检索）及桌面/MCP 删文同事务级联清理 QA 会话；打通 Desktop ↔ MCP 的 `native-library:` 前缀、MinerU v1/v2/`middle.json` 与 `parse-edits` 哈希键，消除伪只读写盘并补齐多译版、并发 TOCTOU、`sync-mcp-config`/`mcp-doctor` 与 CI 门禁；优化 `BlockViewer` 缓存、Local RAG 中止/并发队列、MathML 表格公式、PDF.js 内存释放、SQLite 并发/事务压缩与主线程轻量查询，并在设置与文库新增纯本地比对的「检查受解析更新影响的索引」入口；修复密钥缓存回退与收敛单设置窗口、笔记字数/FTS/斜杠、图谱/文库状态与全套浅色 WCAG AA 对比度；拆分 4 大 God Modules（全部 `<= 800` 行）并收敛 6 组重复工具，实现 `electron+bin`（123/123）与 `src/shared`（19/19）100% `checkJs` 覆盖、`--max-warnings 0` 零警告、移除 `sql.js` 死依赖并完成 Windows 打包版隔离实机验收（`axe` 0 违规）。
- **v0.6.2**：彻底解除**阅读器选块、跨屏划选复制与摘录提炼笔记的内容长度截断限制**（Batch 1–4）。取消多选块默认 15 块 / 12,000 字符、PDF 划词 2,000 字符、纯 PDF 单块 4,000 字符及正文划选 12,000 字符的静默硬截断（改用 `500,000` 字符防 OOM 上限并将自动划词翻译保护独立为 `3,000` 字符阈值），修复首块超限变空缺陷；`BlockViewer` 新增选区锚点虚拟窗口包络（`DEFAULT_MAX_PINNED_SELECTION_SPAN = 120` 块）根治跨屏拖选 / `Ctrl+C` 丢前段，并补齐右键「选中本节/当前页全部块」与 PDF 跨页未渲染文本层提示；后端消除多块提炼 `blocks`/`excerpt` 2× 载荷重复，新增共享 `tokenBudget.cjs` 与公式/表格安全切分器 `noteDistillChunking.cjs`，升级 `note-distill-prompt-v4` 支持超上下文窗口自动 Map-Reduce 分段整合与 `NOTE_DISTILL_OUTPUT_TRUNCATED` 精准诊断；修复 `noteStore.cjs` 持久化保留 `blockIds`/`pageEndIndex`，优化预览弹窗与长原文锚点限高滚动。
- **v0.6.1**：阅读器**跨块划词净化、公式高保真复制与多选块提炼 v3** + **侧边栏问答自适应多轮检索（Adaptive Multi-Round Retrieval）**。为阅读器全部 10 类非正文控件标注 `data-pq-selection-ignore="true"` 与 `select-none`，新增 KaTeX 感知选区序列化器 `blockSelectionSerializer.ts` 与 `Ctrl+C` 复制拦截器（还原 `$...$` / `$$...$$` 与 GFM 表格并保留跨块 `blockIds[]` / `pageRange`）；新增块级多选模式（`Ctrl/Cmd+单击`、`Shift+连选`、工具栏开关与右键快捷入口）、底部悬浮动作条与真源提取器 `blockSourceExtractor.ts`；摘录提炼升级至 `note-distill-prompt-v3`（5 档 `distillMode`、结构化块与章节上下文、强化 `jsonHelpers.cjs` 防 `\t`/`\r` 吞公式），重构 `NoteDistillPreviewPanel` 支持打开自动生成、多块管理、单块视觉重识别、“编辑源码 / KaTeX 渲染预览”双视图与可勾选 `suggestedTags`；侧边栏问答新增主进程有界只读工具循环 `qaAgenticLoop.cjs`（`EvidenceRegistry` 单调 `[Sn]` 编号与 6 个核心只读工具、`qa-prompt-v3`、推理模型 `reasoning_content` / Responses API 与 400 自动降级单轮、默认 `single` 可切 `adaptive`、`maxRounds = 4`、16k tokens 证据预算）、前端 `RetrievalTraceBlock` 实时轨迹与超 12 条引用折叠。
- **v0.6.0**：识别质量提升、本地 `PDF.js` 无损恢复 `U+FFFD` 与规则清洗/正则化二期治理里程碑（Batch 1–4，209 篇真实缓存只读重放验证）。新增零 `require` 共享核心 `pdfjsBlockRepairCore.cjs` 与独立派生 sidecar `pdfjs_repair_patch.json`（零改写原始 `content_list_v2.json`，通过 `WeakMap` 保持 `parse-edits` 原始指纹与最高优先级），按 L1–L4 四级 bbox/上下文锚点将缺失数学字母恢复为标准行内 LaTeX 并连带修复无连字符断词与同块掉 `f`（6 篇代表文恢复率 `93.8%`，截图原文献 `30/30` 全部还原，产出公式 `569/569` 严格 KaTeX 通过）；补齐行内公式与正文边界空格（`20,602 → 0`，按 D4 保留 CJK 紧排）与图注/表注/脚注 `$...$` 定界符（`0 / 3,254` 缺失）；KaTeX 严格失败进一步降至 `37` 次 / `31` 条唯一（`0` 自伤，`1,369 ms`）；完成上下文感知 Symbol/Wingdings/Adobe PUA 映射（`2,513 → 0`）、UCS-2 16 位截断假韩文恢复（`130 → 0`，真韩文 `3/3` 保留）、非常规空白与非字符归一（`6,493 → 0`）及零歧义闭合词表 `ff` 掉字修复（`8,115 → 0`，48 篇）+ 受控行内复合词空格收敛；新增解析前多页 `PDF.js` 健康探针（仅扫描件/坏 CMap 首次直切 `is_ocr: true`）、解析后质量摘要与 `layout.json` 尾部元数据持久化、文献库单篇/批量入口语言与探针对齐、阅读器残余 `U+FFFD` 诊断提示条/跳转/受控视觉重析与 `block-reparse-v3`；优化 ZIP 解包跳过二进制 UTF-8 解码与重复 `*_origin.pdf`，新增重解析旧 UUID 备份清理与设置页「扫描并清理冗余缓存」（先 `dryRun` 预览、后确认，本机 209 篇样本可释放 `357.4 MiB`），预览/摘要/RAG 与 MCP 大纲/图块统一叠合 sidecar 补丁。
- **v0.5.7**：文库文献卡片减噪、堆叠列表重构与无障碍清零。将分散的浮卡改为统一外框 + 1px 细分隔线的堆叠列表（虚拟行高 `92px` / 紧凑 `56px`），按三层结构重排卡片（主标题 / `作者 · 出版物` / 状态与标签单行）并合并右侧 `年份 / 导入日期` 等宽堆叠列；按 `badge-chip-pill` 语义分层（移除默认负态噪音胶囊与每行原始磁盘路径，正态 `已解析` / `概览` 采用全圆角细框 Pill + 语义色点，`缺少 PDF` 提升为异常 Pill，RAG 改为带下拉箭头的圆角矩形交互 Chip，分类标签改为平涂中性微圆角 Tag 最多 3 个 + `+N` 溢出 Badge）；自动排序下隐藏无效拖拽手柄；重构紧凑模式为严格 2 行并移除未读热力列的亮蓝横线；同步修复右侧 `PaperDetailsStatusBar` `StatusChip` 浅色对比度并采用同级拉伸触发器消除文献行 `nested-interactive`（浅色、浅色多选、深色三组实机 `axe` 均 0 违规）。
- **v0.5.6**：整合两轮深度治理——**识别结果规则清洗与正则化优化**与 **MCP 检索准确度、文本规范化及零摩擦接入修复**。公式清洗收窄控制词白名单并保护尾随 `\ }` 与旧字体外层 `{}`，扩充 `\mathbfit`/`\textdegree`/`\textmu`/`\framebox`/`\eqref`/`\ref` 宏，多 `\tag` 独立公式转为行内编号，用递归嵌套环境栈重写 `\left`/`\right` 配平（197 篇真实论文 118,391 条公式严格失败 `231 → 85`，自伤回归 `40 → 0`）；修复表格公式内 `<`/`>` 截断（`27 → 0`）与非幂等块（`8 → 0`）；新增零 `require` 共享模块 `src/shared/typographyNormalize.cjs` 做双层排版归一（`rag_chunks_fts` 独立内容表对称折叠数学字母）、手改/AI 重析块跳过 OCR 启发式清洗、过滤 `page_aside_text` 边栏水印并同时保留图片图注与图脚注；MCP 统一三路关联笔记统计并新增严格只读 `notes_fts` 健康检查、`read_paper_content` 默认 `sourceType: "auto"` 单源去重与长文分页、跨工具双标 `pageIndex`/`pageNumber`、未声明参数软告警（`ignoredParameters`）、大纲 FNV-1a-64 指纹校验、`mineru-chunks-v6` / `summary-prompt-v6`（保留原文内部数值矛盾）、`bundle-manifest.json` `schemaVersion: 2`（含全源码图哈希）与免 `env` 启动器（`paperquay-mcp.cmd` / `paperquay-mcp.sh`）。
- **v0.5.5**：修复阅读器侧边问答输入偶发锁死并完善文献图片入笔记流程。为 PDF.js 批注管理器全局键盘/剪贴板/拖放监听加装作用域守卫（后台标签复位批注模式、防拖图误入印章模式），加固 IME 输入法组合态与草稿同步；支持从结构块与原 PDF 切片携带图注和来源信息拖拽或经菜单快捷插入笔记（含尺寸体积优化与 Vault Markdown 图片 `src`/`alt`/`title` 安全往返）。
- **v0.5.4**：实现结构化 HTML 表格槽位级保排版全文翻译。直接抽取叶子单元格并跳过纯数字/纯单位/纯公式与符号，完整保留 `rowspan`/`colspan`、多级表头、粗斜体、`<br>` 与公式；取消 32 行大表截断并按子批次独立调度；纯译文、双语及手改/历史 Markdown 表格均以学术三线表与横向滚动容器渲染。
- **v0.5.3**：重构 MinerU 假 `<sub>`/`<sup>` 两层清洗并系统收敛全仓正则边界，清除 PDF 基线抖动碎上下标及首字下沉、粘连 LaTeX、行内裸公式包裹与列表拆行中的过激误伤。
- **v0.5.2**：重构应用级与阅读器设置窗口的分组排版、三层表单层次与无障碍语义（统一 `w-56` 分组侧栏、10 个分区按「常规与文库 / 解析与 AI / 数据与系统」三组重排，补齐 `role="switch"` 与 `radiogroup` 原语，消除三层嵌套阴影并补全 AI 模型分区中文文案）。
- **v0.5.1**：MinerU API v4 契约与分卷健壮性升级、全仓库统一 KaTeX 学术宏与优雅降级、HTML 表格单元格/表注 KaTeX 与视图切换、学术级排版（WCAG AAA 主色、无衬线/衬线切换、`76ch` 行宽、三线表、零位移悬浮操作胶囊）、局部高倍 `pdfBlockCrop`、跨页逻辑续段，以及 35 个 MCP 工具标准 `annotations` 与 `2025-03-26` 协议协商。
- **v0.5.0**：RAG v2（中文与长表保结构分块、余弦 `vec0`、短词 `exact` 通道、多轮条件 Query 改写）、统一 Prompt 注册表与侧边会话 UX 升级、SQLite 问答会话持久化与跨文献全局会话、知识图谱 v2（章节加权文档向量、自适应 ABTT 互近邻、全量互引、Louvain 主题社区）及第 35 个 MCP 工具 `get_paper_graph_neighbors`。

完整记录见 [CHANGELOG.md](./CHANGELOG.md)，安装包见 [Releases](https://github.com/Dongyurocket/PaperQuay/releases)。

---

## 功能概览

| 模块 | 能力 |
| --- | --- |
| 文献库 | SQLite 保存论文、作者、分类、标签、附件、笔记、批注和设置；拖拽导入 PDF，入库前确认元数据；支持复制、移动、保留原路径，统一堆叠列表减噪展示（WCAG AA 无障碍）、多选批量、组合筛选与显式「检查受解析更新影响的索引」 |
| 元数据 | 按 DOI 或标题查询 OpenAlex，Crossref 兜底；中文论文未命中时由模型提取首页信息；支持作者单位、ORCID、论文语言、引用键和 BibTeX 导出 |
| 分类与标签 | 多级分类、拖拽排序、标签、收藏 |
| 文档解析 | MinerU API v4 解析与自建本地端点支持；解析前多页 `PDF.js` 健康探针（仅扫描件/坏 CMap 首次直切强制 OCR）、本地 `PDF.js` 无损恢复 `U+FFFD` 派生 sidecar（`pdfjs_repair_patch.json`，不改写原始 JSON）、解析质量摘要、残余 `U+FFFD` 诊断条与 `block-reparse-v3`；全局与单篇可配模型版本（`vlm`/`pipeline`）、语言与强制 OCR；多 Key 受控并发与轮询退避重试、官方云端 200 页/200 MB 自动分卷合并、解析缓存自愈与设置页预览式冗余缓存清理 |
| 阅读器 | PDF 与结构块联动、批注、阅读热力、长文档窗口化与零位移悬浮操作胶囊；无衬线/衬线学术排版、76ch 行宽、三线表与单元格 KaTeX（支持渲染/截图/对照切换）、全仓库统一 KaTeX 学术宏与复制 LaTeX；假 `<sub>`/`<sup>`、行内公式边界空格、图/表注 `$...$`、PUA/UCS-2/`ff` 掉字与双层排版归一、过滤 `page_aside_text` 并保留图注与图脚注；跨块划词净化（隔离 10 类非正文控件）与 `Ctrl+C` 高保真还原 `$...$`/`$$...$$`/GFM 表格；块级多选（`Ctrl/Cmd+单击`、`Shift+连选`、选中本节/当前页全部块）与 120 块虚拟窗口固定（解除低长度硬截断，500k 防 OOM 上限）；局部高倍 PDF 切片、跨页逻辑续段、单块 AI 重析与手改保护、结构块/PDF 切片拖入笔记 |
| 翻译 | 全文翻译与块级指纹缓存（跨页续段不断批）；结构化 HTML 表格槽位级保排版翻译（保留 `rowspan`/`colspan`/多级表头/公式，取消 32 行大表截断按子批次隔离调度，纯数值表 0 请求保留，纯译文/双语三线表渲染与 `<`/`>` 防截断）；划词翻译（自动划词独立 3,000 字符保护阈值）、批量/独立标题翻译、术语表、领域风格规则、RPM 限速与中文文献跳过；支持多语种/多版本译版 PDF 附件及 Windows RetainPDF v5.0.7+ 全链路集成（`capabilities`/`credential_ref` 无明文凭证复用与加密覆盖、`stage-actions`/`retry-stage` 仅重试翻译/原地重渲染/彻底重跑/部分导出、后台接管与双栏对照 PDF 下载） |
| 论文概览 | 按背景、问题、方法、实验、发现、结论和局限分节保存，上下文预算自适应裁剪，保留原文内部数值矛盾（`summary-prompt-v6`），打开即读缓存 |
| 阅读器问答 | SQLite 持久化与跨文献全局会话、跨会话搜索；PDF.js 批注全局事件隔离与 IME 安全输入；支持默认**单轮 RAG**与**自适应多轮检索**（2–6 轮上限、最多 9 个有界只读工具，含 `read_paper_figure` 视觉附件、`search_notes_and_annotations` `[N*]`/`[ANN*]` 与 `get_paper_graph_neighbors`、可折叠检索轨迹与超 12 条引用折叠）；内置 6 个洁净室**侧栏科研技能模式**（`/xray` `/card` `/audit` `/synthesize` `/idea` `/polish`，普通问答 0 额外 Token、L1>L2>L3 提示词优先级链、程序化 `locatorState` 与 `<5ms` 确定性证据审计、多篇 `/synthesize` 保溯源 Map-Reduce 及支持 JSON/YAML 导入导出的自定义声明式技能）；`[S1]` 引用悬停预览与跨文献新标签跳转、流式思考折叠、重试/编辑/删除、`Ctrl+V` 贴图、图表公式块一键提问、`@page/@refs/@notes/@annotations`、HTML 沙盒公式定位及按模式映射 `pageKind` 存为/追加笔记 |
| 笔记 | Tiptap 富文本；8 种页面类型和 11 个模板；双链、标签、文献引用、摘录卡（`note-distill-prompt-v4`：5 档提炼模式、多块真源管理、KaTeX 渲染预览、超上下文预算自动分段 Map-Reduce、多块 `blockIds`/`pageEndIndex` 持久化与长原文限高滚动）、引用样式、笔记图谱、支持从文献拖拽/菜单插入带图注图片、Obsidian 兼容 vault（含图片安全往返与路径边界防护）及 BM25 + 批量 KNN 混合检索 |
| 本地 RAG | 向量 KNN（余弦距离）+ FTS5 独立内容表（数学字母对称折叠）+ 短词精确兜底 + RRF 混合检索；`mineru-chunks-v6` 中文/长表保结构、过滤 `page_aside_text`、叠合 `pdfjs_repair_patch.json`、跨页逻辑续段合并与词边界重叠分块、单篇多样性配额；文献级状态筛选、选中批量建立/更新/重试、自动重试与显式本地比对「检查受解析更新影响的索引」 |
| 知识图谱 | 文献、笔记、标签、分类和引用节点；章节加权文档向量与自适应 ABTT 互近邻语义边（带桥接保护与可解释性）；全量本地互引、Louvain 主题社区发现、多维分面筛选、笔记体检联动、BFS 同心局部径向布局、LOD 与社区一键跨文献问答/生成阅读清单 |
| Zotero | 读取 `zotero.sqlite` 临时副本，不改原库；支持全量导入或按分类、条件检索后选择性同步 |
| 备份 | 密码保护的 `.pqbackup` 单文件导出与导入（完整迁移 / 日常备份 / 自定义）；完整包含 SQLite 问答会话、解析编辑层、缓存与跨机路径自动重映射，导入后重启替换并保留回滚点 |
| 其他 | 浅色 / 深色主题（浅色语义字色全量 WCAG AA ≥ 4.5:1）、统一单设置窗口（常规与文库 / 解析与 AI / 数据与系统）、命令面板（`Ctrl+K`）、应用内更新检查 |

操作步骤见[用户手册](./docs/USER_MANUAL.zh-CN.md)。

### 阅读与问答

<p align="center">
  <img src="./docs/assets/reader.png" alt="PaperQuay 阅读器：PDF、结构块与文档问答" width="1200"><br>
  <sub>PDF、结构块和文档问答在同一页联动。</sub>
</p>

### 笔记与关系

<table>
  <tr>
    <td width="50%"><img src="./docs/assets/notes.png" alt="PaperQuay 笔记工作区"></td>
    <td width="50%"><img src="./docs/assets/graph.png" alt="PaperQuay 笔记关系图"></td>
  </tr>
  <tr>
    <td align="center"><sub>富文本笔记、模板与大纲</sub></td>
    <td align="center"><sub>双链与文献关系图</sub></td>
  </tr>
</table>

---

## 下载与安装

从 [GitHub Releases](https://github.com/Dongyurocket/PaperQuay/releases) 下载 Windows x64 `.exe`。

自 0.4.24 起只发布、维护和测试 Windows x64。macOS 和 Linux 可从源码自行打包；历史平台安装包仍保留在 Releases 中。

### 快速开始

1. 打开“设置 → AI 模型”，填写 OpenAI 兼容接口的 Base URL、API Key 和模型。
2. 在“文库与 Zotero”设置文献存储目录和导入模式。
3. 在“文档解析”填写 MinerU API Token。需要本地 RAG 时，再配置 Embedding。
4. 拖入 PDF，确认元数据后入库。
5. 建立分类、添加标签，打开论文开始阅读。

可选外部服务：

- OpenAI 兼容 API：翻译、概览、问答和区块重析。
- MinerU：结构化解析。
- Embedding API：RAG 与笔记语义检索。
- OpenAlex / Crossref：元数据查询，需要联网。

---

## MCP 与外部 Agent

PaperQuay 内置 MCP stdio 服务，支持 `2025-06-18` / `2025-03-26` / `2024-11-05` 协议协商、会话级 `structuredContent`（`>= 2025-03-26`）与标准工具 `annotations`（`readOnlyHint`/`destructiveHint` 等），外部 Agent 可直接读取本地 SQLite。当前提供 **46 个工具（只读 28、写入 18）**、**4 个 MCP Resources** 与 **7 个 MCP Prompts**。

- **只读检索（25）**：`get_library_overview`、`search_papers`、`get_paper_details`、`get_paper_brief`、`get_papers_brief`、`get_paper_outline`、`get_paper_graph_neighbors`、`get_library_graph_summary`、`list_graph_relations`、`search_knowledge_base`、`read_paper_content`、`read_paper_figure`、`list_paper_figures_and_tables`、`list_paper_references`、`export_citations`、`list_annotations`、`list_qa_sessions`、`get_qa_session`、`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`、`list_categories`、`preview_delete_papers`、`preview_pdf_filename_normalization`
- **Zotero（3 读 + 1 写）**：`zotero_list_collections`、`zotero_search_items`、`zotero_preview_sync`、`paperquay_sync_from_zotero`
- **文库与图谱写入（11）**：`import_pdfs`、`manage_category`、`set_paper_categories`、`set_papers_rag_enabled`、`update_paper`、`batch_update_papers`、`manage_graph_relation`、`delete_papers`、`attach_translated_pdf`、`remove_translated_pdf`、`normalize_pdf_filenames`
- **笔记维护（6）**：`create_note`、`update_note`、`delete_note`、`create_note_folder`、`rename_note_folder`、`delete_note_folder`
- **MCP Resources（4）**：静态资源 `paperquay://library/overview`、`paperquay://notes/charter`（随包离线可用），以及动态模板 `paperquay://paper/{paperId}/brief`、`paperquay://paper/{paperId}/outline`
- **MCP Prompts（7）**：`paperquay_xray_paper`、`paperquay_build_paper_card`、`paperquay_mece_synthesis`、`paperquay_forensic_audit`、`paperquay_idea_stress_test`、`paperquay_prepare_evidence_packet`、`paperquay_lineage_graph`

桌面应用运行时，写工具默认拒绝写入。需要并行写入时传 `allowWhileAppRunning: true`，并携带读取到的版本；版本冲突会返回 `PAPER_CONFLICT`、`CATEGORY_CONFLICT` 或 `NOTE_CONFLICT`。

`PAPERQUAY_MCP_WRITE=off` 可全局只读，`PAPERQUAY_MCP_EMBEDDING=off` 可禁用向量检索的网络请求。所有工具在执行前均进行严格参数校验，传入未知参数、缺失必填项或类型/枚举/边界越界时返回结构化错误信封（`INVALID_ARGUMENTS`，附拼写建议、`retryable` 与 `recoveryHint`）。大纲、概览、批注与图表全线双标 `pageIndex`（0-based）与 `pageNumber`（1-based）；`search_knowledge_base` 支持 `paperId` 或多篇 `paperIds`（最多 30 篇）；`read_paper_content` 默认 `sourceType: "auto"` 按页优先 `mineru-markdown`、缺页回退 `pdf-text`，支持页范围（闭区间 ≤ 20 页）、`offset` 分页、`blockId`/`chunkId` + `around` 邻域定位与 `maxChars` 预算控制，并统一返回 `locatorState`。

**接入方式**：安装包已内置 46 工具 MCP 服务（含 `schemaVersion: 2` 源码图清单与免 `env` 启动器 `paperquay-mcp.cmd` / `paperquay-mcp.sh`），无需单独安装。安装版打开“设置 → MCP 服务”，可切换**标准模式**（`PaperQuay.exe` + `ELECTRON_RUN_AS_NODE=1` 启动 `resources/paperquay-mcp/server.cjs`）或**免环境变量兼容模式**（Windows 经 `cmd.exe /d /c` 启动 `paperquay-mcp.cmd`，适用于禁用 `env` 的客户端），复制 Proma、Claude / Cursor / Antigravity 或 Codex 配置，无需另装 Node.js。开发模式下自动探测系统 Node.js（≥ 22.13）绝对路径运行 `bin/paperquay-mcp.cjs`。

**源码运行 MCP**（Node.js ≥ 22.13）：克隆仓库后，把下面的片段放进 Agent 配置，`--data-dir` 指向本机 PaperQuay 数据目录（未指定时服务会自动探测）：

```json
{"servers":{"paperquay":{"type":"stdio","command":"node","args":["<仓库>/bin/paperquay-mcp.cjs","--data-dir","<数据目录>"],"enabled":true}}}
```

仓库 [`skills/`](./skills) 提供五个自包含配套 Skill，是唯一事实源（无裸仓库相对路径，由 `tests/skillsContract.test.mjs` 契约门禁校验）：

- `paperquay-knowledge-search`：证据检索（附 `references/evidence-and-locator.md`）。
- `paperquay-notes`：笔记维护与 QA 蒸馏（附 `references/notes-charter-summary.md`、`references/qa-distill-and-overview-refresh.md`）。
- `paperquay-zotero-sync`：预检后同步。
- `paperquay-library-manage`：文库写入、分档与 RAG 治理（附 `references/tiering-and-rag-hygiene.md`）。
- `paperquay-research-workflow`：科研流程路由器（含 `manifest.yaml` 与 7 份渐进披露 `references/*.md` 及 `Evidence Packet` 交接契约）。

### 从 GitHub 安装 Skills

Skills 不随 MCP 自动安装，需要复制到所用 Agent 的 skills 目录。仓库是唯一事实源：

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<Agent skills 目录>"
node PaperQuay/scripts/sync-skills.cjs --check --target "<Agent skills 目录>"
```

常见目录：Proma 为工作区的 `skills/`；Claude Code 为 `~/.claude/skills`；Codex 为 `~/.codex/skills`；统一规范目录为 `~/.agent-skills-canonical`；其他 Agent 以其文档为准。安装器会递归复制 `paperquay-*` 目录（含 `manifest.yaml` 与 `references/`）并写入 `paperquay-skill.json` 版本与递归内容哈希元数据（遇到软链自动写入真实目标），不会改动目标里的其他 Skill。

维护仓库内的 Skill 时运行 `npm run skills:sync`（自动同步已探测到的本机目标目录，也可用 `--target` 或 `--all` 指定）；`npm run mcp:sync-config -- --init-proma=<工作区目录>`（可加 `--env-free`）可初始化 Proma 配置并自动生成 `.bak` 备份；`npm run mcp:doctor` 检查版本、工具数、文档版本头与工具计数、仓库 bundle 源码图、数据目录、只读 `notes_fts` 健康、Skills 同步状态以及 Antigravity / Claude Code / Codex / Cursor / Proma 客户端配置（含免 `env` 启动器与安装态哈希校验）。

参数、Resources/Prompts、客户端配置和检索模式见 [MCP 接入指南](./docs/MCP_AGENT_INTEGRATION.md)。

---

## 技术架构

Electron 主进程负责文件系统、IPC、SQLite 持久化、Zotero 导入、更新和打包；React 渲染进程负责界面。PDF 使用 PDF.js，笔记使用 Tiptap / ProseMirror，数据存于 SQLite（Node.js 内置 `node:sqlite`）和 `sqlite-vec`。

| 路径 | 职责 |
| --- | --- |
| `src/features/literature/` | 文献库、导入、分类树、文献详情与 RetainPDF 集成 |
| `src/features/reader/` | 阅读器、联动阅读、概览、自适应问答与科研技能层 |
| `src/features/pdf/` | PDF 渲染、覆盖层与批注 |
| `src/features/blocks/` | MinerU 结构块渲染、净化划词与块级多选 |
| `src/features/notes/` | Tiptap 笔记工作区与扩展 |
| `src/shared/` | 主进程与渲染进程共享模块（排版归一、PDF.js 修复核心、科研技能、提示词版本等） |
| `src/services/`、`src/platform/electron/` | 渲染进程的 IPC 封装 |
| `electron/` | 主进程、preload 与后端命令 |
| `bin/paperquay-mcp.cjs`、`electron/mcp/` | MCP 服务（含模块化 `domains/`、Resources 与 Prompts） |
| `skills/` | 配套 Agent Skills（含 `manifest.yaml` 与 `references/`） |
| `tests/` | 自动化测试 |

---

## 本地开发

环境：Node.js 22.18 或更高（CI 使用 Node.js 24）。

```bash
npm ci                   # 安装依赖
npm run dev              # 启动桌面开发模式
npm run lint             # ESLint 检查
npm run build            # preload 打包、类型检查并构建前端
npm test                 # 运行测试
npm run electron:build   # 构建桌面安装包
```

上游同步、发布和文档约定见[开发手册](./docs/DEVELOPMENT.zh-CN.md)、[UPSTREAM.md](./docs/UPSTREAM.md) 和 [RELEASE.md](./docs/RELEASE.md)。贡献方式见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 数据与隐私

PaperQuay 本地优先。文献库、笔记和 RAG 索引存于本地 SQLite，PDF 存于指定目录。AI 与 Embedding 请求只发往你配置的接口。

完整迁移包包含配置与 API Key、三个数据库和文献库引用的 PDF。完整迁移包还包含知识图谱关系、阅读状态、批注、笔记 vault，以及 MinerU / 翻译 / 摘要缓存。日常备份不含 RAG 数据库和 MinerU 缓存。密码无法找回。

新版不读取旧 WebDAV 备份。需要旧数据时，先用 0.4.18 或更早版本恢复到本机，再升级并导出 `.pqbackup`。

不要提交本地数据、API Key、PDF、解析结果、数据库或备份包。安全问题按 [SECURITY.md](./SECURITY.md) 报告。

---

## 待做计划

- **元数据补全**：接入 arXiv 与 Semantic Scholar，支持 arXiv ID 查询和预印本合并提示。
- **无文字层封面识别**：为扫描封面增加 OCR，并在候选冲突时显示依据。
- **批注与笔记双向定位**：让 PDF 批注列出引用该批注的笔记，也让摘录卡定位到具体批注。
- **导入自动化**：监听文件夹，新 PDF 自动入库；失败项进入可重试队列。
- **写作衔接**：导出 Markdown / LaTeX 草稿、引用键和 BibTeX，成稿交给外部 Agent 或本地 LaTeX 流程。
- **可选云同步**：本地优先模型稳定后，再评估端到端加密同步。

---

## 致谢

- 上游项目：[WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay)。
- 社区：[LinuxDo](https://linux.do/) 的讨论和反馈。
- 编辑器：[Tiptap](https://github.com/ueberdosis/tiptap)。

## 许可证

PaperQuay Community Edition 使用 `AGPL-3.0-only`。分发修改版或通过网络提供服务时，请保留许可证和版权声明、说明修改内容，并提供对应源代码。闭源商业授权、商业支持或品牌许可需与维护者另行协商。品牌说明见 [TRADEMARKS.md](./TRADEMARKS.md)。
