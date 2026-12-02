# 2026-12-03 - Batch 4：知识图谱 Bug 清零、语义/引用重构、Louvain 社区发现与 MCP 图谱工具

- 分支：`feat/knowledge-graph-v2`（基于含 Batch 3B 的 `main` `551ac51`）
- 关联计划：[docs/plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md](../plans/2026-12-02-rag-graph-sidechat-prompts-optimization.md)（§4 Batch 4）

## 现象

1. **前后端 8 处明确 Bug**：Paper 节点缺失 `doi`；历史超长自定义关系导致列表接口抛错崩图；笔记读取仍带 `limit: 5000` 截断；`paper.tags` 仅部分兼容与 `includePapers: false` 产生孤儿标签；`note_link` 未防卫自环；聚合超节点双击展开失效且聚合边硬编码为 `related_by_embedding`；图例按钮关闭后因过滤计数为 0 自锁；切回图谱工作区刷新逻辑取反、`useEffect` 依赖过多引发 Spotlight 盲重拉与 `cy.fit()` 重置视口、增量边丢失弯曲/方向样式、`note_paper` 缺方向箭头、新建自定义关系不自动开启可见性、小图仍开启 `hideEdgesOnViewport`；局部径向布局未按到中心节点的跳数分层、兜底力导向缺按类型力学映射、legacy v1 位置缓存污染与局部深度上限错写为 5。
2. **文档向量、ABTT 几何与互引匹配退化**：`rebuildDocumentVectors` 混入已淘汰 `pdf-text` 且各章节等权平均；`paper.id` 与 `native-library:<id>` 双键自连与模型计数不严格；ABTT 固定去除 2 主成分在小样本（$N \le 4$）发生秩塌缩并放大极小残差，互近邻未设最低余弦门槛且桥接权重为 0，1,200 篇存在字典序截断；本地互引匹配被截断在 48 条且主线程做 $O(P^2 R)$ 线性 `.includes()` 扫描。
3. **社区发现、科研联动与 MCP 图谱能力缺失**：图谱「按聚类着色」未接真实社区发现；Inspector 邻接点不能一键跳转；缺少多维分面筛选与笔记体检联动；图谱选区/社区不能直接发起 Batch 3B 跨文献问答或生成阅读清单笔记；MCP 缺少只读图谱邻域工具。

## 根因

见上述计划文档 §4 分析：早期图谱实现在数据类型演进与大规模优化过程中引入了计数口径不一致、硬截断、React effect 依赖耦合及数学几何在小样本下的退化，且桌面科研工作流尚未打通全局 SQLite 问答会话与 MCP 图谱查询。

## 修改

1. **8 处明确 Bug 清零**
   - `electron/backend/knowledgeGraphCommands.cjs`：Paper 节点补写 `doi` 并将 `doi` 纳入搜索；`listCustomRelations` 以 `{ strict: false }` 截断超长历史标签/说明并打告警（写接口保持严格校验）；改用 `noteStore.listAllNotes()` 全量加载笔记；`extractTagName` 兼容字符串与对象标签并在 `includePapers: false` 时隔离孤儿 paper 标签；补齐 `note_link` 自环防卫。
   - `src/features/graph/graphPresentation.ts` & `src/features/graph/KnowledgeGraphWorkspace.tsx` & `src/features/graph/graphStyles.ts` & `src/features/graph/GraphToolbar.tsx`：统一通过 `resolveAggregatedClusterKey` 兼容 `category:<id>` 与 `cluster:__uncategorized__` 并并入 `onNodeDoubleTap` 区分普通聚焦；`aggregateGraphByCategory` 保留真实聚合边类型；图例禁用状态改用未过滤基础计数 `baseNodeTypeCounts` / `baseEdgeTypeCounts`；修正切回工作区刷新判定（`shouldRefreshOnWorkspaceActivate`）；增量更新走 `buildGraphElements` 完整边数据保留 `curve` / `multiEdge` / `directional` / `annotation` / `isBridge`；`note_paper` 加入方向性与箭头着色；新建自定义关系自动启用可见性；拆离 Spotlight `serverSearchQuery`、`applySearchHighlightRef`、`syncLodRef` 与 `layoutPrefsRef` 消除无效 IPC 重拉及 `cy.fit()` 复位；`< 200` 节点关闭 `hideEdgesOnViewport`。
   - `src/features/graph/graphLayout.ts` & `src/features/graph/graphLayoutFallback.ts` & `src/features/graph/GraphSidebar.tsx`：新增 `computeBfsRadialLevels` 让局部径向布局按距 `localNodeId` 的 BFS 跳数同心成环；`graphLayoutFallback.ts` 补齐黄金角螺旋初值与按类型力学配置；新增并导出的 `cleanupLegacyGraphPositions()` 清理 `paperquay-graph-positions-v1`；局部深度滑块上限修正为 `4`，并统一全组件节点类型与统计项中英文本地化。

2. **文档向量加权池化、ABTT 几何、引用匹配与缓存闭环**
   - `electron/backend/rag/indexing.cjs` & `electron/backend/rag/schema.cjs`：新增并导出 `selectPrimaryDocumentSourceType`（有 `mineru-markdown` 不混入 `pdf-text`）与 `computeChunkSectionWeight`（Title/Abstract `2.5`、Conclusion/Discussion `1.8`、Intro/Methods `1.5`、Results `1.25`、Appendix `0.35`、Acknowledgments `0.1`、References/Bibliography `0` 并对纯参考文献文档安全回退）；迁移至 `rag_document_vectors_v2` 回填键；统一使用 `INSERT ... ON CONFLICT DO UPDATE` UPSERT（同步将 `schema.cjs` `rebuildFtsIndex` 旧 `INSERT OR REPLACE` 改为严格 UPSERT）。
   - `electron/backend/rag/retrieval.cjs`：`normalizeVector` 加入 `1e-9` epsilon 防卫与投影零残差保护；升级至 `abtt-adaptive-mutual-knn-v2`（$N \le 2$ 不减均值，$N<12 \to 0$、$12 \le N<30 \to 1$、$N \ge 30 \to 2$）；移除 `MAX_GEOMETRY_DOCUMENTS = 1200` 截断并补齐 $d < N$ 协方差分支与大样本无矩阵幂迭代 `topPrincipalComponentsMatrixFree`；去重 `native-library:` 与裸 ID；互近邻默认要求 `minCenteredCosine >= 0.15` 且边权重取调和均值；Prim 跨分量桥接边标记 `isBridge: true` 与 `rankWeight >= 0.25`（前端 LOD 与边预算予以保护）；`documentGeometryCache` 键补齐 DB 标识与文档集 64 位 FNV-1a 指纹。
   - `electron/backend/knowledgeGraphCommands.cjs` & `electron/backend/graphSnapshotCache.cjs` & `electron/backend.cjs`：移除 48 条参考文献截断；修复 DOI 提取（支持末尾/内部成对括号如 `10.1000/abc(05)123` 且非 DOI URL 不阻断正文提取）；建立 `buildLocalPaperReferenceIndex` 倒排索引并加入年份（±1 年）、作者姓氏与 Survey/Corrigendum 派生标题校验，涵盖精确匹配与倒排候选两条路径；文库/笔记/RAG/图谱写入命令经 `wrapGraphInvalidatingCommands` 与 `noteStore` 变更监听主动触发 `graphSnapshotCache.invalidate()`。

3. **真实社区发现、科研联动与 MCP 暴露**
   - `src/shared/graphCommunities.cjs`（新增，已纳入 `tsconfig.checkjs.json`）：零重依赖实现确定性多层次加权 Louvain 社区发现，隔离节点不建簇，按簇内高频标签与 TF-IDF 关键词（回退截断代表作标题）自动命名并分配调色板；快照附带 `metadata.communities`、`metadata.noteHealth` 与语义边可解释性 `explanation`（共享标签/分类/共同引文/关键词）。
   - `src/features/graph/GraphInspector.tsx` & `src/features/graph/GraphSidebar.tsx` & `src/features/graph/GraphTooltip.tsx`：Inspector 接线 `onSelectNode` 实现邻接点、自定义关系、边起止点及共同引文一键跳转，并展示 `explanation` / `isBridge` / 社区 / 笔记健康标签；Sidebar 新增**主题社区**面板、**分面筛选**面板（年份区间、分类、标签、阅读进度、RAG 状态、语义门槛与更新版 `YEAR_BANDS`）与**笔记体检**交互过滤条。
   - `src/features/graph/graphResearchActions.ts`（新增）、`src/app/appEvents.ts`、`src/app/App.tsx`、`src/features/reader/Reader.tsx`、`src/features/reader/hooks/useReaderQa.ts`：支持选中主题社区或局部邻域一键发起「基于这 N 篇文献的跨文献问答」（写入 Batch 3B SQLite 全局会话并通过 `OPEN_GLOBAL_QA_SESSION_EVENT` 唤醒阅读器侧栏）与「生成主题阅读清单笔记」（写入 Tiptap 索引笔记并打开标签页）。
   - `electron/mcp/mcpTools.cjs` & `electron/mcp/knowledgeMcpService.cjs` & `docs/MCP_AGENT_INTEGRATION.md` & `skills/paperquay-knowledge-search/SKILL.md` & `skills/paperquay-research-workflow/SKILL.md`：新增只读工具 `get_paper_graph_neighbors`（复用 `buildLocalPaperReferenceIndex` / `listDocumentSimilarities` / `listCustomRelations` / 共同作者 / 关联笔记，支持缺 RAG/笔记库平滑降级告警），MCP 工具总数更新为 35 个（21 只读 / 14 写入）。

## 验证

- **预同步与基线核验**：
  - `main` 快进至 `551ac513e454710c0e9596cf1ef6684c7c00575c`（`main == origin/main`），独立执行 `node --test tests/mcpClientLaunch.test.mjs` 通过（1 pass, 0 fail）。
- **构建与类型检查**：
  - `npm run build`（`bundle-preload.cjs` + 全部 6 套 `tsconfig` `tsc --noEmit`（含 `src/shared/graphCommunities.cjs`）+ `vite build`）全部通过（0 errors）。
  - `npm run mcp:bundle` 成功输出 `packaging/mcp/server.cjs`。
- **全量与新增单测**：
  - 更新 `tests/mcpContract.test.ts`（35 工具）、`tests/paperquaySkills.test.ts`、`tests/graphGeometry.test.mjs`、`tests/graphSimilarityScale.test.mjs`、`tests/graphPresentation.test.ts`、`tests/graphStyles.test.ts`、`tests/graphLayout.test.ts`、`tests/knowledgeGraphCommands.test.mjs`；新增 `tests/graphVectorPooling.test.ts` 与 `tests/mcpGraphTool.test.ts`。
  - `npm test`（全量测试）：**1665 项用例（1655 pass，0 fail，10 skipped（其中 `PAPERQUAY_AXE=1` 等环境条件跳过为预期行为），含 `tests/mcpClientLaunch.test.mjs` 通过）**。
- **技能同步与 MCP 自检**：
  - `npm run skills:sync` 成功同步 5 个技能到 `C:\dev\skills`。
  - `npm run mcp:doctor`：**6 pass, 1 warn, 0 fail**（仅提示开发机未创建 `C:\dev\mcp.json` 全局配置）。
