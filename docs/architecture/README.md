# 架构流程图

本目录记录 PaperQuay 两条关键链路的流程图，作为读代码、验收和交接时的地图。图下的文字按代码实际行为编写，并标注了当前实现与 UI 文案或文档假设不一致的地方。

- [侧边栏问答：检索与回答](sidebar-qa-flow.md)（含单轮 RAG、9–11 工具自适应多轮检索、单篇长文档按章 Map-Reduce 与科研技能层）
- [MCP、Skills 与外部 Agent](mcp-agent-flow.md)（含单核心 105 项操作、MCP 105 工具 + Agent-Native `pq` CLI v2、5 Resources / 7 Prompts、6 套仓库 Skills 路由与打包校验）

> 核对基线：`0.18.0`，2027-01-02。代码变化后请同步更新图中的常量、分支和“已知差异”。
