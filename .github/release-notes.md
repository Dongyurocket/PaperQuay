# PaperQuay v{{VERSION}}

本版本根治 **全新打开全局 / 多连通分量知识图谱时仍出现 45° 斜线塌缩、历史 `v2` 缓存投毒、增量重合非零坐标共线，以及切换视角/边类型时的陈旧快照冻结问题**。

## 核心修复

- **多连通分量 45° 退化检测与确定性 2D 兜底**：
  - 新增 `isDegenerateGraphTopologyLayout(positions, edges)`，除全局坐标外对每个 `>= 4` 节点的连通分量独立做协方差共线检测，彻底消除「孤立节点环绕排布拉高全局纵横比，导致主连通分量 45° 斜线漏检」的盲区。
  - 无头布局（`graphLayoutHeadless.ts`）在 `packDisconnectedComponents` 之前执行退化校验，命中时剥离初始坐标并以 `randomize: true` 全量重试一次，仍退化则自动回退到确定性 2D 螺旋兜底 `buildDeterministic2DFallbackPositions`；全量与增量布局统一启用退化自愈。
- **重合/退化非零输入防共线抖动**：
  - `buildHeadlessGraphElements` 同步丢弃退化/共线的有限非零输入并对重合非零坐标桶做黄金角偏移，`KnowledgeGraphWorkspace` 为增量新节点增加占格防碰撞分散，防止 `fcose` 触发 `layout-base` 精确 `y === x` 斜线锁死。
- **缓存升级至 `v3` 并自动清除历史 `v2` 投毒**：
  - 位置缓存键升级为 `paperquay-graph-positions-v3`，启动时自动清理历史 `v1` 与 `v2` 缓存，升级后打开知识图谱即可自动恢复正常 2D 布局，无需手动清缓存。
- **视角/边类型切换陈旧快照守卫与挂起布局排空**：
  - 引入 `loadRequestKey` 快照绑定守卫，消除切换视角（如 `note → reference`、`paper → semantic`、`global ↔ local`）时用旧快照渲染 0 边网格并吞掉后续重排的问题；将边类型与语义阈值纳入 `graphScopeKey` 使切换「共同作者」或相似度阈值后立即重排；并在 `ResizeObserver` 中排空初始 `0×0` 容器挂起的布局请求。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证与待完成桌面验收项

- **已完成自动化与隔离副本验证**：
  - `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
  - `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
  - `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v{{VERSION}}` 文档/打包一致）与 `node --test tests/skillsContract.test.mjs`（4/4 通过）：通过。
  - `npm test`：2,329 项回归（2,317 通过、0 失败、12 项 opt-in 跳过），含 50 项知识图谱布局与退化自愈专项回归。
  - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过。
  - 已在隔离 `--user-data-dir` 副本（215 篇文献 + 注入历史 `v2` 45° 缓存）上基于最新 `dist/` 实测验证自动清理 `v2` 缓存、2D 展开及多视角/边类型连续切换无异常。
- **待安装新版后人工复核的桌面端交互项**（下载安装 `PaperQuay-{{VERSION}}-win-x64.exe` 后验收）：
  - 升级后首次打开全局知识图谱，确认原有 45° 斜线已自动展开为正常 2D 网络，且无需手动清缓存。
  - 连续切换「论文 / 机构 / 笔记 / 引文 / 语义」视角、切换「共同作者」等边类型开关以及筛选主题社区，确认均能正常重排并自适应缩放，无卡死或斜线塌缩。
  - 执行基础安装版冒烟：启动、打开已有论文、导入 PDF、打开笔记、打开设置页与正常退出。
