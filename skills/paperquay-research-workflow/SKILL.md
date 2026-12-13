---
name: paperquay-research-workflow
description: 当用户需要围绕 PaperQuay 本地文献库完成多阶段科研工作时使用：精读、跨文献综合、批判审计、假设检验、引文核验或证据交接。单条书目、笔记编辑、导入和纯写作分别交给专用 Skill。
---

# PaperQuay 科研路由器

PaperQuay 提供本地证据发现、锚定、验证、沉淀与 Evidence Packet 上游供给。先按用户阶段读取 `manifest.yaml` 中对应的 `references/*.md`，仅加载当前任务所需方法包；工具以 `tools/list` 和 `resources/list` 为准。

| 阶段 | 路由 |
|---|---|
| 单篇深读或论文卡 | `deep-reading` |
| 多篇文献综合 | `mece-synthesis` |
| 论文或论证审计 | `critical-audit` |
| 新想法压力测试 | `idea-stress-test` |
| 书目交叉核验 | `ref-verification` |
| 证据整理与交接 | `evidence-handoff` |
| 课题组与学术谱系建图 | `lineage-graph` |

尊重各参考包列出的必需工具和 MCP Prompt。总流程可用 `get_library_overview`、`list_categories`、`search_papers`、`get_paper_brief`、`get_paper_outline`、`search_knowledge_base`、`read_paper_content`、`read_paper_figure`、`list_annotations`、`list_paper_references`、`get_paper_graph_neighbors`、`get_library_graph_summary`、`list_graph_relations`、`manage_graph_relation`、`batch_update_papers`、`export_citations`、`search_notes`、`create_note`、`update_note`。无对应工具时披露能力缺口，不伪造结果。定位强度用 `page-grounded`、`structure-grounded`、`source-limited` 原样表达；`aiSummary` 仅作导航。

此技能不代写论文、不制作科研图、不声称穷尽外部文献。成稿交给 `nature-writing`、`scientific-writing` 等下游技能；图形交给 `nature-figure`。多代理盲审只有在隔离的真实子代理可用且各自独立时才能称为盲审；否则明确降级为单代理审阅。
