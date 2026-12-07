# MCP 检索准确度、文本规范化与零摩擦接入修复落地（Batch 1–3 + F11）

- 日期：2026-12-07
- 对应计划：[2026-12-04 PaperQuay MCP 检索准确度、文本质量与零摩擦接入修复计划](../plans/2026-12-04-mcp-retrieval-fidelity-and-integration-remediation.md)
- 起始基线：`main` `4caddff`（`v0.5.5` + 识别清洗优化 Batch 1–4；`origin/main` `43463dd`）
- 设计决策：全部按计划采纳 **D1–D5**；F5 复用并扩展 `4caddff` 新增的零 `require` 共享模块 `src/shared/typographyNormalize.cjs`（未重复新建 `academicTextNormalize.cjs`），并并入 `4caddff` 遗留项 **F11**（MCP 大纲 `parse-edits` FNV-1a-64 指纹校验）与单次 `mineru-chunks-v5 → v6` 递增。
- 执行方式：主代理监督调度，按 **Batch 1 → Batch 2 → Batch 3** 串行在独立分支上通过互不重叠文件域的 OpenAI Codex 子代理（`hualong/gpt-6.2-astra`）并行实施，每批经全量验证后 FF 合并回本地 `main`。

## 分批次交付清单

### Batch 1（P0，`fix/mcp-notes-brief-read-chunking`，`96aa90a`）
- **单篇笔记统计与 D1 三路关联口径统一**（`electron/backend/noteSearch.cjs`、`electron/mcp/knowledgeMcpService.cjs`）：新增 `buildPaperNotesPredicate` 与 `noteConditions` 原生 `tableAlias` 支持，移除脆弱的正则表别名重写；`getNotesStats({ paperId })`、`get_paper_brief`、`search_notes({ paperId })` 与 `get_paper_graph_neighbors` 统一按 `paper_id` / `linked_paper_id` / `note_paper_links` 去重并集统计，排除软删除笔记。主代理修复了 `noteIds: []` 空数组退化为不过滤的问题（恢复返回空结果）。
- **消除 `search_notes` 双路径与只读 FTS 健康探测**（`noteSearch.cjs`、`knowledgeMcpService.cjs`）：移除关键词模式丢弃 `keywordNotes` 的旧路径；新增严格只读 `checkNotesFtsHealth(db)`（含总行数相等时的反连缺行检查），索引滞后时强制补跑有界 LIKE 去重合并并拼接 `warning`；`get_library_overview` 在 FTS 滞后时暴露健康字段。
- **`read_paper_content` 单源去重**（`mcpTools.cjs`、`knowledgeMcpService.cjs`）：新增可选参数 `sourceType`（`'auto' | 'mineru-markdown' | 'pdf-text' | 'all'`，默认 `'auto'`），按页优先 `mineru-markdown`、缺页自动回退 `pdf-text` 并返回 `availableSources` / `effectiveSource` / `fallbackUsed` / `fallbackPages`；`'all'` 按 `source_type, chunk_index` 排序避免交错。
- **两处分块重叠词边界对齐**（`src/features/reader/readerRag.ts`、`electron/backend/noteSearch.cjs`）：`findNextChunkStart` 与 `splitLongSection` 优先对齐句边界（保留 `>= 24` 字符重叠），否则跳过被截断的 ASCII 词/数字并重检受保护公式区间，保证严格前向推进。
- **验证**：`npm run lint`（0 error / 187 warning）、`npm run build`（exit 0）、`npm test`（`1,792` 项：`1,782` 通过 / `0` 失败 / `10` 跳过）、`npm run mcp:doctor`（8 pass / 2 warn / 0 fail）。

### Batch 2（P1，`feat/mcp-contract-text-norm-and-manifest`，`2297a5b`）
- **跨工具页码双标与 `read_paper_content` 长文分页**（`knowledgeMcpService.cjs`、`mcpTools.cjs`）：`get_paper_outline`、`get_paper_brief.outline.sections`、`list_annotations`、`read_paper_figure`（含 `found: true/false` 与输入别名）全线双标 `pageIndex`（0-based）与 `pageNumber`（1-based）；`read_paper_content` 新增 `pageNumber`、`pageStart`/`pageEnd`（闭区间，单次上限 20 页，互斥校验）、`offset`（返回 `matchedTotal` / `hasMore` / `nextOffset`）以及单页仅含标题块时的 `pageNotice`。
- **`get_paper_brief` 参数控制与 D2 未知参数软告警**（`knowledgeMcpService.cjs`、`mcpTools.cjs`）：新增 `outlineLimit`（1–200，默认 30）、`outlineMaxDepth`（1–6，默认 2）、`includeAiSummary`（默认 true，返回 `aiSummaryMeta`），`outline` 增加 `truncated` / `returned`；`mcpTools.cjs` 保持 35 个工具与 `update_paper` 严格拒参不变，其余工具收到未声明参数时在响应附带 `ignoredParameters` 与拼接 `warning`。
- **F5 文本规范化复用、D3 单次升 `v6` 与摘要矛盾保真**（`src/shared/typographyNormalize.cjs`、`src/services/summarySource.ts`、`src/features/reader/readerRag.ts`、`src/shared/ragIndexVersions.cjs`、`src/shared/promptVersions.cjs`、`electron/backend/prompts/summaryPrompt.cjs`）：
  - `transformProse` 补齐 `\begin{env}...\end{env}` 数学环境保护；`dehyphenateLineBreaks` 补充受控跨行缩写断词（`eV-\nTOL → eVTOL`），保留同行复合词与 `multi-GPU` / `aero-structural` 等前缀连字符。
  - `summarySource.ts` 的 `normalizePdfPageText` 接入 `dehyphenateLineBreaks`（并导出供单测调用）；`readerRag.ts` 的 `normalizeChunkText` 接入 `normalizeDisplayTypography`。
  - `MINERU_RAG_EXTRACTOR_VERSION` 一次性递增为 `'mineru-chunks-v6'`；`SUMMARY_PROMPT_VERSION` 递增为 `'summary-prompt-v6'`，提示词新增不静默抹平原文内部数值矛盾的硬约束；同步 `docs/USER_MANUAL.zh-CN.md`、`docs/architecture/sidebar-qa-flow.md` 及测试断言（含主代理补齐的 `tests/readerRagContext.test.ts:383` 与 `tests/pdfMetadataPreview.test.ts` stub 白名单）。
- **F11 MCP 大纲 `parse-edits` 指纹校验**（新增零 `require` 共享模块 `src/shared/parseEditFingerprint.cjs` + `.cjs.d.ts`，登记 `tsconfig.checkjs.json`）：`src/services/parseEdits.ts` 与 `collectMineruOutline` 共同复用 `computeBlockFingerprintFromParts`（FNV-1a-64）；16 位十六进制指纹核对原始/清洗/行内公式 `$...$` 候选，不匹配则跳过过期编辑。
- **D4 `bundle-manifest.json` 升级 `schemaVersion: 2`**（`scripts/bundleMcpConfig.cjs`、`scripts/bundle-mcp.cjs`、`electron/mcpBundleManifest.cjs`）：启用 `metafile: true`，计算覆盖主/worker 全部仓库源码的 `sourceGraphSha256`、`sourceFiles`、`inputFileCount`（`50` 个输入文件），明确拆出 `runtimeEntry` / `workerFile` / `sourceEntry` / `sourceWorkerEntry`，新增不依赖源码目录的 `verifyInstalledMcpBundle`。
- **验证**：`npm run lint`（0 error / 187 warning）、`npm run build`（exit 0）、`npm run mcp:bundle`（exit 0，`auditMcpBundle` 与 `verifyInstalledMcpBundle` 均返回 `[]`）、`npm test`（`1,807` 项：`1,797` 通过 / `0` 失败 / `10` 跳过）、`npm run mcp:doctor`（8 pass / 2 warn / 0 fail）。

### Batch 3（P2，`feat/mcp-zero-env-launcher-and-skills`）
- **免 `env` 启动包装器与设置页切换（D5）**（`scripts/bundle-mcp.cjs`、`electron/afterPack.cjs`、`electron/backend/mcpClientConfig.cjs`、`src/app/settings/McpSettingsSection.tsx`）：随包生成 `paperquay-mcp.cmd`（CRLF）与 `paperquay-mcp.sh`（LF，`0755`），`afterPack.cjs` 校验对应平台启动器存在；Windows 免 `env` 片段输出 `cmd.exe /d /c <paperquay-mcp.cmd> --data-dir <dir>` 规避 Node 22/24 `shell: false` `EINVAL`；AppImage 保持 `APPIMAGE` + `ELECTRON_RUN_AS_NODE=1` 并标 `envFreeLauncher.supported: false`；开发态新增 `probeSystemNodePath()`（门槛 `>= 22.13`）输出绝对路径；设置页复用 `SettingsOptionGroup` 原语与 `--pq-*` 语义令牌提供双语切换与系统 Node 直连提示。
- **`mcp-doctor.cjs` 与 `sync-mcp-config.cjs` 增强**（`scripts/mcp-doctor.cjs`、`scripts/sync-mcp-config.cjs`、`tests/mcpDoctorAndSync.test.ts`、`tests/paperquaySkills.test.ts`）：识别免 `env` 启动器、`schemaVersion: 2` 安装态哈希校验（区分损坏与版本滞后）、仓库 `packaging/mcp` 源码图一致性检查、文档版本头检查、严格只读 `Notes FTS index` 检查与裸 `node` 路径漂移提示；`sync-mcp-config.cjs` 保留默认仅更新 `description` 行为，新增 `--init-proma=<workspace-dir>` 与 `--env-free`（自动创建带时间戳 `.bak` 备份并保留兄弟 server）。
- **仓库 `skills/`、文档同步与长文档回归套件**（`skills/paperquay-{knowledge-search,research-workflow,notes}/SKILL.md`、`docs/MCP_AGENT_INTEGRATION.md`、`docs/architecture/mcp-agent-flow.md`、`docs/USER_MANUAL.zh-CN.md`、`docs/architecture/sidebar-qa-flow.md`、`tests/mcpLongDocumentRegression.test.ts`、`tests/mcpClientLaunch.test.mjs`）：同步 `v0.5.5` 版本头、参数表、`aiSummary` 地图边界、FTS 告警与无 MCP 止步红线；新增 120 页/52 节大纲、双源缺页回退、多论文+软删+`note_paper_links`+FTS 滞后、未知参数防御与 Windows `.cmd` 冒烟测试。
- **验证**：`npm run lint`（0 error / 187 warning）、`npm run build`（exit 0，`2,695` modules）、`npm run mcp:bundle`（exit 0）、`npm test`（**`1,816` 项：`1,806` 通过 / `0` 失败 / `10` 跳过**，耗时 `30.49 s`）、`npm run mcp:doctor`（**11 pass / 2 warn / 0 fail**，本机真实库 `Notes FTS index: healthy (indexed 7 / live 7 / missing 0)`）。

## 待人工确认 / 实机验收边界

1. **外部 Skill 镜像未自动覆盖**：因 `npm run skills:sync` 会写入仓库外目录（`C:\dev\skills` 与 `C:\Users\yusen\.agent-skills-canonical`），本次未自动执行（`mcp:doctor` 当前报 2 条预期 `WARN`），待确认后运行。
2. **Windows 安装包实机验收待执行**：本次未运行 `npm run electron:build` 完整安装包构建与安装态手测（验证 `afterPack`、脱离源码目录 `verifyInstalledMcpBundle`、免 `env` `cmd.exe /d /c` 无黑框/无孤儿进程与桌面窗口目视抽检）。
3. **版本号与远端推送**：`package.json` 仍保持 `0.5.5`；所有提交仅保留在本地 `main`，未执行 `git push`。
