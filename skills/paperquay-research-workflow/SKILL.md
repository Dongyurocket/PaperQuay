---
name: paperquay-research-workflow
description: PaperQuay 多阶段科研工作流路由：单篇深读与论文卡、长文档概览生成与导出、文献对比矩阵维护、多篇 MECE 文献综合、批判审计、研究想法压力测试、书目交叉核验、Evidence Packet 交接，以及课题组与学术谱系建图。单条检索、笔记维护、文库管理与 Zotero 同步分别使用对应 Skill。
---

# PaperQuay 科研工作流路由

按当前任务阶段**直接读取下表对应的单个方法包**，只加载所需参考；路由对应的工具清单与 MCP Prompt 同时由 `manifest.yaml` 约束。缺少所需工具时直接披露能力缺口，不伪造结果。

## 调用入口优先级（`pq` CLI vs MCP）

- **有终端时优先使用 `pq` CLI 执行批量工作流**（如 `pq overview estimate/generate/export-note --json`、`pq matrix list/manage --json`、`pq paper briefs --json`、`pq rag search --json`）：零 MCP Schema 开销、支持 `--jsonl` 流式进度与 `SIGINT` 优雅取消，适合多篇文献综合与长文档批处理。
- **无终端或需要 `read_paper_figure` 回传图片块及调用 MCP Prompts 时**使用已连接的 `paperquay` MCP。

## 阶段路由表

| 阶段 | 路由键 | 方法包（直接读取） | MCP Prompt |
|---|---|---|---|
| 单篇深读或论文卡 | `deep-reading` | `references/deep-reading-xray-card.md` | `paperquay_xray_paper` |
| 多篇文献综合 | `mece-synthesis` | `references/mece-literature-synthesis.md` | `paperquay_mece_synthesis` |
| 论文或论证审计 | `critical-audit` | `references/critical-audit-and-review.md` | `paperquay_forensic_audit` |
| 新想法压力测试 | `idea-stress-test` | `references/idea-and-hypothesis-test.md` | `paperquay_idea_stress_test` |
| 书目交叉核验 | `ref-verification` | `references/ref-cross-verification.md` | `paperquay_prepare_evidence_packet` |
| 证据整理与交接 | `evidence-handoff` | `references/evidence-handoff-contract.md` | `paperquay_prepare_evidence_packet` |
| 课题组与学术谱系建图 | `lineage-graph` | `references/lineage-graph-workflow.md` | `paperquay_lineage_graph` |

## 长文档概览与对比矩阵工作流

- **长文档两层导览生成与导出**：先只读调用 `get_document_overview` 检查已有缓存；若未生成，先调只读 `estimate_document_overview` 预估 Token 与 LLM 调用次数，确认后再调写入 `generate_document_overview`（支持 `async: true` 后台运行，配合 `get_index_job_status` / `cancel_index_job` 跟踪或中止，重跑不重复计费）；完成后可调写入 `export_overview_to_note` 导出为带 `paperquay://anchor/<id>` 与 `noteAnchorBlock` 的内部笔记（不改写 Obsidian Vault）。
- **文献对比矩阵维护**：先只读调用 `list_comparison_matrices` 查阅已有矩阵与列定义，再调用写入 `manage_comparison_matrix` 创建矩阵、更新单元格、删除矩阵或导出 Markdown / CSV / LaTeX 表格（修改/删除携 `expectedUpdatedAt`）。

## 通用边界

- **长文档渐进路由**：面对专著、学位论文或长报告，先用 `get_document_overview` 与分页 `get_paper_outline`（`maxDepth`/`parentNodeId`/`offset`/`limit`/`query`）锁定章节 `nodeId`/页码，再用范围限定的 `search_knowledge_base`（`pageStart`/`pageEnd`/`sectionIds`/`sectionPathPrefix`/`nodeId`，按需 `rerank: true`）与按节读取 `read_paper_content`（`nodeId`/`sectionId`）核验原文。
- **证据口径**：`aiSummary` 仅作导航；定位强度原样保留 `page-grounded`、`structure-grounded`、`source-limited`，不升级定位等级。
- **职责范围**：本技能负责本地证据发现、锚定、验证、对比矩阵、笔记/图谱沉淀与 Evidence Packet 上游供给，不代写论文、不制作科研图，也不声称穷尽外部文献；成稿与制图交由下游专用写作/绘图技能承接。
- **盲审诚实性**：仅在具备隔离且互不可见的真实子代理时称作盲审；否则明确标明“单代理审阅，未进行盲审”。
