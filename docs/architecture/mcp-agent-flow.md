# MCP、Skills 与外部 Agent 调用流程

> 核对基线：`0.6.4`，2026-12-12。对象是 PaperQuay 随安装包发布的 `paperquay-knowledge-mcp` 服务、仓库 `skills/` 下的五个作业规范，以及 Antigravity / Claude Code / Codex / Cursor / Proma / Pi 等外部 Agent 的接入方式。
>
> 主要入口：`bin/paperquay-mcp.cjs`（stdio 传输）→ `electron/mcp/mcpTools.cjs`（工具注册与 JSON-RPC）→ `electron/mcp/knowledgeMcpService.cjs`（数据与业务）。客户端配置由 `electron/backend/mcpClientConfig.cjs` 生成，设置页在 `src/app/settings/McpSettingsSection.tsx`。

## 图 2：MCP 服务、Skills 与外部 Agent

```mermaid
flowchart TD
  subgraph CFG["应用内配置"]
    S1["设置 → MCP 服务"] --> S2["mcp_get_client_config"]
    S2 --> S3{"安装版？"}
    PKG["发布打包<br/>npm run mcp:bundle → packaging/mcp<br/>electron-builder → resources/paperquay-mcp"] --> S3
    S3 -->|是| S4["标准模式：应用可执行文件 + server.cjs<br/>env ELECTRON_RUN_AS_NODE=1<br/>免 env 模式：paperquay-mcp.cmd（经 cmd.exe /d /c）/ .sh<br/>AppImage 复制到 dataDir/mcp-runtime（仅标准模式）"]
    S3 -->|否| S5["entry = bin/paperquay-mcp.cjs<br/>command = 自动探测的系统 node 绝对路径（≥ 22.13）"]
    S4 --> S6["生成 Proma / Claude / Codex 片段<br/>附带 --data-dir"]
    S5 --> S6
    S6 --> S7["用户复制片段到 Agent 配置"]
  end
  S7 --> A1["外部 Agent<br/>Proma / Claude Code / Codex / Pi"]
  A1 --> A2["按配置启动 stdio 子进程"]
  A2 --> B1["服务入口<br/>Node ≥ 22.13 检查<br/>process.title = paperquay-mcp<br/>解析 --data-dir"]
  B1 --> B2["stdio 逐行 JSON-RPC<br/>initialize / ping / tools/list / tools/call"]
  B2 --> B3["initialize 协商协议 2025-03-26 / 2024-11-05<br/>serverInfo paperquay-knowledge-mcp"]
  B2 --> B4["tools/list 返回 35 个工具（含 annotations）<br/>21 只读 + 14 写入"]
  B2 --> B5["tools/call<br/>按名字查 handler + 补 schema 默认值"]
  A1 --> SK{"按任务选择 Skill"}
  SK --> K1["paperquay-knowledge-search<br/>17 个只读工具"]
  SK --> K2["paperquay-library-manage<br/>4 读 + 7 写"]
  SK --> K3["paperquay-notes<br/>4 读 + 6 写"]
  SK --> K4["paperquay-zotero-sync<br/>4 读 + 1 写"]
  SK --> K5["paperquay-research-workflow<br/>任务编排：13 读 + 2 写"]
  K1 --> B5
  K2 --> B5
  K3 --> B5
  K4 --> B5
  K5 --> B5
  B5 --> R1["只读工具<br/>每次调用打开只读 SQLite"]
  B5 --> W1["写入工具<br/>进程级可写 library store / noteStore"]
  R1 --> R2["search_knowledge_base<br/>FTS5 + exact 短词/精确信号 + 向量 KNN + RRF<br/>空结果再 LIKE"]
  R1 --> R3["search_notes<br/>BM25 + exact/LIKE + 单次批量笔记向量 KNN RRF"]
  R1 --> R4["search_papers / get_paper_details / get_paper_graph_neighbors<br/>read_paper_content / read_paper_figure<br/>list_categories / get_note / tags / folders"]
  R1 --> R5["Zotero 只读<br/>分类 / 条目 / 同步预检"]
  W1 --> G1{"assertWritable()"}
  G1 -->|"PAPERQUAY_MCP_WRITE=off"| G2["拒绝"]
  G1 -->|"备份恢复 pending"| G3["BACKUP_RESTORE_PENDING"]
  G1 -->|"应用运行或状态未知<br/>且未允许并行写"| G4["拒绝：先关闭应用"]
  G1 -->|"allowWhileAppRunning=true"| G5{"携带版本？"}
  G5 -->|否| G6["PAPER / CATEGORY / NOTE_CONFLICT<br/>reason = missing-version"]
  G5 -->|是| G7["校验版本并执行目标记录写"]
  G1 -->|"确认应用未运行"| G7
  G7 --> G8["写 external-writes 标记<br/>revision + 1"]
  R2 --> OUT["返回 JSON 结果<br/>paperId / title / page / blockId<br/>snippet / score / channels / warning"]
  R3 --> OUT
  R4 --> OUT
  R5 --> OUT
  G7 --> OUT
  OUT --> A3["Agent 基于证据回答<br/>标注 (Paper Title, P.x) 或 [n]"]
  G8 --> WATCH["桌面应用 fs.watch 数据目录"]
  WATCH --> REFRESH["广播 paperquay://external-write<br/>文献库 / 笔记刷新<br/>冲突横幅"]
```

> Skills 是仓库里的 Markdown 作业规范，不是应用安装的插件，也不会被 MCP 服务执行或校验。外部 Agent 需要自己加载 / 复制这些 Skill；图里的 `SK` 是 Agent 侧的决策，不是服务端的分支。

## 1. 两条调用路径

MCP 有两条互相独立的路径，容易混淆：

| 路径 | 发起方 | 做什么 |
| :--- | :--- | :--- |
| 应用内“生成配置” | PaperQuay 设置页 | 调用 `mcp_get_client_config`，读取安装路径、数据目录、Node 版本，生成 Proma / Claude / Codex 三种配置片段，供用户复制。应用**不会**替外部 Agent 启动服务，也不会写客户端配置文件。 |
| 外部 Agent 调用 | Proma / Claude Code / Codex / Pi | Agent 按自己的配置启动 `server.cjs` / `paperquay-mcp.cjs` 子进程，通过 stdin/stdout 发 JSON-RPC。 |

### 1.1 安装版 vs 开发版

| | 安装版（标准 / 免 `env` 兼容） | 开发版 |
| :--- | :--- | :--- |
| 服务入口 | `resources/paperquay-mcp/server.cjs`（免 `env`：`paperquay-mcp.cmd` / `paperquay-mcp.sh`） | `bin/paperquay-mcp.cjs` |
| 启动命令 | 标准：应用可执行文件（如 `PaperQuay.exe`）；免 `env`：Windows 为 `cmd.exe`，macOS/Linux 为 `paperquay-mcp.sh` | 自动探测的系统 Node 绝对路径（未检测到时回退 `node`） |
| 参数 | 标准：`[entry, '--data-dir', <数据目录>]`；Windows 免 `env`：`['/d', '/c', '<cmd>', '--data-dir', <数据目录>]` | `[<仓库>/bin/paperquay-mcp.cjs, '--data-dir', <数据目录>]` |
| 环境变量 | 标准：`ELECTRON_RUN_AS_NODE=1`；免 `env`：无（由包装脚本设置） | 无 |
| Node 要求 | 用应用内嵌 Electron 作为 Node，不需要另装（也可直连系统 Node ≥ 22.13） | 系统 Node ≥ 22.13（`package.json` engines 要求 ≥ 22.18） |

AppImage 特例：`mcp_get_client_config` 会把 `resources/paperquay-mcp` 复制到 `<数据目录>/mcp-runtime`，让配置指向稳定路径；如果准备失败，会回退到挂载目录并在设置页显示 `stable` / `appdir` / `mount` 状态提示。

### 1.2 生成的片段

| 客户端 | 格式 |
| :--- | :--- |
| Proma | `{"servers":{"paperquay":{"type":"stdio","command":...,"args":[...],"env":{...},"enabled":true}}}` |
| Claude / Cursor / Antigravity (`mcpServers`) | `{"mcpServers":{"paperquay":{"command":...,"args":[...],"env":{...}}}}`（亦适用于 Claude Desktop / Pi） |
| Codex (TOML) | `[mcp_servers.paperquay]` TOML，`command`、`args`、`env = { ... }` |

设置页同时显示：安装版 / 开发版、入口路径、入口是否存在、内嵌 Node 版本、系统 Node 版本、启动模式切换（`SettingsOptionGroup`：标准模式 / 免环境变量兼容模式）、`--data-dir` 说明、客户端下拉框、复制按钮和只读文本框。

## 2. 启动与协议

| 步骤 | 实际行为 | 代码位置 |
| :--- | :--- | :--- |
| Node 检查 | 低于 22.13 直接退出，并提示用应用内嵌 Electron 或升级 Node。 | `bin/paperquay-mcp.cjs:20-32` |
| 进程标题 | 改为 `paperquay-mcp`，避免 `pgrep -x PaperQuay` 把 MCP 自身误判为桌面应用。 | `bin/paperquay-mcp.cjs:57-64` |
| 参数 | 只解析 `--data-dir <path>` 和 `--data-dir=<path>`。 | `bin/paperquay-mcp.cjs:35-49` |
| 数据目录 | 优先级：`--data-dir` → `PAPERQUAY_DATA_DIR` → 平台候选目录中第一个含 `paperquay-library.sqlite` 或 `paperquay-rag.sqlite` 的目录。 | `electron/mcp/knowledgeMcpService.cjs:410-462` |
| 传输 | readline 逐行读 stdin；每行一个 JSON-RPC 对象；stdout 每行一个响应；stderr 打日志；没有 `Content-Length` 帧。 | `bin/paperquay-mcp.cjs:86-135` |
| 生命周期 | 一个进程一个 `PaperQuayKnowledgeService`；stdin 关闭、`exit`、`SIGINT`、`SIGTERM` 时关闭服务。 | `bin/paperquay-mcp.cjs:51-84, 129-133` |
| 协议方法 | 只实现 `initialize`、`ping`、`tools/list`、`tools/call`；通知只处理 `notifications/initialized`。 | `electron/mcp/mcpTools.cjs:1211-1320` |
| `initialize` | 支持协议协商（客户端请求 `2025-03-26` 或 `2024-11-05` 时按请求返回，其余回退 `2024-11-05`）；返回 `capabilities.tools.listChanged = false`，`serverInfo.name = 'paperquay-knowledge-mcp'`，版本取 `package.json`。 | `electron/mcp/mcpTools.cjs:15-26, 1234-1248` |
| `tools/list` | 返回完整 35 个工具描述，包含 `name` / `description` / `inputSchema` 与标准 `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）；没有 `outputSchema` 和分页。 | `electron/mcp/mcpTools.cjs:1253-1257` |
| `tools/call` | 必须有 `params.name`；按名字查 handler 并补 schema 顶层默认值；未知工具报 `Unknown tool`；除 `update_paper` 严格拒参外，检测未声明参数并返回 `ignoredParameters` 与软 `warning`。 | `electron/mcp/mcpTools.cjs:1108-1209, 1259-1315` |
| 成功结果 | `content: [{type:'text', text: JSON.stringify(data, null, 2)}]`，`isError:false`；`read_paper_figure` 的图片在 8 MiB 内额外返回一个 `image` content block。 | `electron/mcp/mcpTools.cjs:1268-1297` |
| 错误结果 | `isError:true`，文本为 `Error executing <tool>: [CODE: ]<message>`，可附 JSON `details`。 | `electron/mcp/mcpTools.cjs:1299-1315` |
| 并发 | `handleMessage` 对每行是 fire-and-forget，多个 `tools/call` 可能并行；服务内部没有全局串行锁。 | `bin/paperquay-mcp.cjs:116-127` |

## 3. 工具目录（35 个：21 只读 + 14 写入）

### 3.1 只读工具

| 工具 | 数据 / 能力 | 关键默认值与上限 | 覆盖 Skill |
| :--- | :--- | :--- | :--- |
| `search_papers` | 文献元数据：标题、中文标题、作者、期刊、DOI、标签、关键词 | `limit` 默认 10，最大 50；可按 `tag`、`categoryId`、`author`、`yearFrom`/`yearTo`、`ragEnabled` 过滤，`sort` = default/recent/year/title，`offset` 分页；返回 `matchedTotal`、`hasMore` | knowledge-search、library-manage |
| `get_library_overview` | 文库汇总：文献 / 收藏 / 未分类 / 附件、分类分布、最近入库、RAG 就绪与失败、笔记统计 | `recentLimit` 默认 5；`topCategories` 默认 10；`includeTags` 默认 false | knowledge-search |
| `get_paper_brief` | 单篇聚合：元数据、附件与翻译版、索引状态、大纲前 30 节、最近批注、笔记统计、参考文献 | `outlineLimit` 默认 30、最大 200；`outlineMaxDepth` 默认 2、最大 6；支持 `includeAiSummary`，返回大纲截断状态与关联笔记统计 | knowledge-search |
| `get_paper_outline` | 章节大纲：MinerU 标题（v2 `title_content`/`level`、v1 `text_level`），经 FNV-1a-64 指纹校验应用 `parse-edits` 并清洗标题连字/伪上下标，缺失时回退 RAG `section_path` | `maxDepth` 默认 3，最大 6；双标 `pageIndex` / `pageNumber` | knowledge-search、research-workflow |
| `list_paper_references` | 参考文献列表，按 DOI / 标题标记库内匹配 | `limit` 默认 50，最大 200；`resolveInLibrary` 默认 true | knowledge-search、research-workflow |
| `export_citations` | BibTeX / RIS / CSL-JSON 导出 | `paperIds` 1–50；`format` 默认 bibtex | knowledge-search、research-workflow |
| `list_annotations` | PDF 高亮 / 区域批注，按页码排序 | `type` 默认 all；`limit` 默认 50，最大 100 | knowledge-search、research-workflow |
| `get_paper_details` | 单篇完整元数据、摘要、笔记、引用、附件、`updatedAt`、`ragEnabled` | `paperId` 必填 | knowledge-search、library-manage |
| `get_paper_graph_neighbors` | 单篇知识图谱邻域：本地互引、语义近邻（自适应 ABTT + 桥接）、自定义关系、共同作者、关联笔记 | `paperId` 必填；`semanticNeighbors` 默认 8、`minCenteredCosine` 默认 0.15、`bridge` 默认 true、`limit` 默认 20 | knowledge-search、research-workflow |
| `search_knowledge_base` | RAG 证据：文献、页码、块 ID、片段、分数、通道 | `limit` 默认 8，最大 30；`mode` = auto / hybrid / keyword | knowledge-search |
| `read_paper_content` | 文献正文分块，可按页读取 | `sourceType: auto` 按页回退；支持 1-based `pageNumber`、闭区间页范围和 `offset` | knowledge-search |
| `read_paper_figure` | MinerU 图表块；表格返回结构化文本，图片在 8 MiB 内返回 image block | `paperId` 必填；以 `blockId` 或 `pageIndex` / `pageNumber` 定位 | knowledge-search |
| `search_notes` | 笔记检索：关键词 / 混合 | `limit` 默认 10，最大 50；可按 `paperId`、`pageKind` 过滤 | knowledge-search、notes |
| `get_note` | 笔记正文、标签、文件夹、双链、锚点、`contentJson` / `contentFormat`、`updatedAt` | `offset` 默认 0；`limit` 默认 12000，最大 20000；锚点最多 100 条；`contentJson` 超过 2,000,000 字符时省略并置 `contentJsonTruncated` | knowledge-search、notes |
| `list_note_tags` | 标签与使用次数 | 可按 `paperId` 过滤 | knowledge-search、notes |
| `list_note_folders` | 笔记文件夹树与 `updatedAt` | 无参数 | knowledge-search、notes |
| `zotero_list_collections` | 本地 Zotero 分类树与条目数 | `dataDir` 可覆盖自动探测 | zotero-sync |
| `zotero_search_items` | 本地 Zotero 条目检索 | `limit` 默认 50，最大 200 | zotero-sync |
| `zotero_preview_sync` | 同步预检：`ready` / `alreadyExists` / `missingPdf` | `itemKeys` 或 `collectionKey` | zotero-sync |
| `list_categories` | 文库分类树、父级、排序、文献数 | 无参数；注意它打开的是可写 library store，不是只读连接 | knowledge-search、library-manage、zotero-sync |
| `preview_delete_papers` | 删除预览：`updatedAt`、附件、将删文件、共享 / 非受管文件、`previewVersion` | `paperIds` 必填；`deleteFiles` 默认 false；read-only | library-manage |

### 3.2 写入工具

| 工具 | 数据 / 能力 | 关键默认值与版本要求 | 覆盖 Skill |
| :--- | :--- | :--- | :--- |
| `paperquay_sync_from_zotero` | 从 Zotero 导入选定条目或分类，复制 PDF、建分类 | 需先预览；`createCollectionCategory` 默认 true；**不校验 `expectedUpdatedAt`** | zotero-sync |
| `import_pdfs` | 批量导入本地 PDF，按内容哈希 / DOI / 标题查重 | `paths` 必填；`importMode` 取显式值 → 文库设置 → `copy` | library-manage |
| `manage_category` | 建、改名、移动、删除分类 | 改名 / 移动 / 级联删除需 `expectedUpdatedAt` 或 `expectedCategoryVersions`；系统分类不可改 | library-manage |
| `set_paper_categories` | 批量加 / 减 / 替换分类 | 整批事务；任一版本冲突整批不写 | library-manage |
| `update_paper` | 白名单元数据更新 | `expectedUpdatedAt`；未知字段报错；冲突 `PAPER_CONFLICT` | library-manage |
| `delete_papers` | 批量删除文献；可选删文件 | 应用运行 / 状态未知时需 `previewVersion`；先提交数据库再删受管且未共享文件 | library-manage |
| `attach_translated_pdf` | 附加翻译版 PDF，替换旧翻译版 | `paperId` + `sourcePath`；页数不一致返回 `pageCountMismatch`，但不拒绝 | library-manage |
| `remove_translated_pdf` | 移除翻译版 PDF | 默认 `deleteFile: true`；先提交数据库再删文件 | library-manage |
| `create_note` | 新建笔记，自动解析 `[[双链]]` 与 `#标签` | `title` / `content` 至少一个非空；`tags` 最多 30；`type` 默认 `standalone` | notes |
| `update_note` | 局部更新标题、正文（`content` 或结构化 `contentJson`）、标签、`pageKind`、`folderId`、`paperId` | 需 `expectedUpdatedAt`；`content` 与 `contentJson` 不能同时传；含锚点笔记必须保留全部 `paperquay://anchor/<id>`，否则 `NOTE_ANCHOR_MISSING` | notes |
| `delete_note` | 软删除并移出全文索引 | 需 `expectedUpdatedAt` | notes |
| `create_note_folder` | 新建文件夹，可嵌套 | `name` 必填 | notes |
| `rename_note_folder` | 重命名文件夹 | 需 `expectedUpdatedAt` | notes |
| `delete_note_folder` | 删除文件夹及子文件夹，笔记移到未分类 | 目标版本 + `expectedFolderVersions`；任一变化整批拒绝 `NOTE_CONFLICT` | notes |

> `preview_delete_papers` 没有 `allowWhileAppRunning`、使用只读连接，且 `annotations.readOnlyHint = true`；在 `docs/MCP_AGENT_INTEGRATION.md` 中也已归入只读表，与 21 只读 / 14 写入的划分一致。

## 4. 检索流程

### 4.1 `search_knowledge_base`

```text
归一化 mode → 读 Embedding 开关 → 打开只读 RAG 库
→ FTS5 关键词召回（停用词过滤 + 中文重叠切词）＋ 有界 exact 短词/精确信号预扫
→ 解析 Embedding 配置、选维度 / 模型键（过滤 source_type != 'note'）、向量化查询
→ 预过滤 eligibleDocumentKeys（排除 ragEnabled: false 与 native-library: 前缀兼容）→ sqlite-vec KNN（余弦距离，knnLimit 受控过采样 ≤ 256）
→ 异步等待后重新校验排除项、chunk 文本、ready 状态
→ 双通道 RRF（保留 vectorDistance / ftsRank / termCoverage）→ 相关性截断 → 同页 MinerU 优先去重 & 单篇多样性配额
→ 融合结果为空才走 LIKE
→ 邻接片段扩展（含 section_id 分组）
→ 返回 paperId / paperTitle / pageNumber / blockId / snippet / score / channels
```

关键规则：

| 步骤 | 规则 |
| :--- | :--- |
| `mode` | `auto`：有可用配置走混合，否则关键词；`hybrid`：强制尝试向量，失败降级并给 `warning`；`keyword`：只走关键词，不发网络请求。 |
| 向量开关 | `PAPERQUAY_MCP_EMBEDDING=off` 时关闭向量通道。 |
| 排除文献 | `ragEnabled: false` 的文献不参与检索（`excludedKeys` 兼容 `native-library:` 前缀）；异步等待后会再次读取排除集合并过滤。 |
| FTS 与 `exact` | 复用 `buildFtsMatchQuery()`，剔除中英文停用词、为 4–6 字中文词追加 3 字重叠切分；另走有界 SQL `LIKE` + 词边界精确通道支持 `<3` 字符中文双字词、双字英文缩写与公式/文献编号，命中通道标为 `'exact'`。`limit` 默认 8，最大 30；候选数为 `min(100, 2×limit)`。 |
| 向量 | `resolveEmbeddingConfig()` 要求 baseUrl / model，apiKey 可为空（本地端点不发空 Authorization）；模型键为 `<baseUrl>::<model>::<dimensions 或 default>`；维度从 `source_type != 'note'` 记录选取并匹配模型键。 |
| KNN | `knnLimit = min(256, max(candidateLimit * 8, 48))`；先在向量层裁剪 `rowid` 再回表读 `text`；新库/整理后 `vec0` 使用 `distance_metric=cosine`（兼容探测旧 L2 表）。 |
| 融合与过滤 | 双通道都有结果时 `rrfFuse(k=60)`，`score = 1 - rrfScore`；`filterRelevantRetrievals` 结合原始距离与词法覆盖率截断无关噪声，再做同页跨源去重与单篇多样性配额。 |
| LIKE 降级 | 只有融合结果为 0 时才执行；部分命中不会触发 LIKE。 |
| 邻接片段 | `assembleNeighborSnippets()`：按 `(document_key, source_type, section_id)` 分组，半径 3 个 chunk，最多 1600 字符，只在短片段 / LaTeX 片段处桥接。 |
| 返回 | `query`、`retrievalMode`（hybrid / keyword）、`embeddingModel`（实际用了向量时）、`warning`、`results`、`total`；每条含 `documentKey` / `paperId`、`paperTitle`、`chunkId`、`text`、`snippet`、`score`、`pageIndex`、`pageNumber`、`sourceType`、`blockId`、`channels`。 |

### 4.2 `search_notes`

| 步骤 | 规则 |
| :--- | :--- |
| 关键词 | 先算关键词结果；`notes_fts` 按 `bm25(notes_fts, 0.0, 4.0, 1.0, 1.5)` 相关性排序并复用 `ragQueryUtils` 中英切词与短词兜底，通道标记 `fts` / `like`。 |
| 混合条件 | `mode ≠ keyword`、`PAPERQUAY_MCP_EMBEDDING ≠ off`，且 `resolveNoteEmbedding()` 成功（笔记向量要求 API key）。 |
| 笔记向量 | 通过 `noteVectors.cjs` 单次分区 `vec0 MATCH` 批量检索并按笔记聚合并回表 `chunk_id`（`knnLimit = min(MAX_NOTE_KNN_LIMIT, max(limit*4, MIN_NOTE_KNN_LIMIT))`）；只覆盖标题和可编辑正文，不含锚点证据与原文快照。 |
| 融合 | 笔记向量与关键词结果 RRF；检索后再次确认笔记未删除、正文签名未变（复用已存签名与快照缓存）。 |
| 空查询 | 按置顶 / 更新时间列出笔记。 |
| 降级 | 未配置 Embedding、没有匹配向量、向量调用失败都会返回 `keyword` + 中文 `warning`。 |

### 4.3 其他只读工具

- `search_papers`：按标题、中文标题、作者、期刊、DOI、标签、关键词检索元数据；`limit` 默认 10，最大 50；可按分类（含后代）过滤。
- `get_paper_details`：完整元数据、摘要、笔记、引用、附件、`updatedAt`、`ragEnabled`；附件区分原版 PDF 与翻译版 PDF。
- `read_paper_content`：按页、页范围或顺序读结构化正文；默认 `sourceType: "auto"` 按页优先 `mineru-markdown`、缺页回退 `pdf-text`；支持 0-based `pageIndex`、1-based `pageNumber`、闭区间 `pageStart`/`pageEnd`（最多 20 页）、`offset` 分页与仅标题页 `pageNotice`，`limit` 默认 20，最大 100。
- `read_paper_figure`：读 MinerU 图表块；支持 `content_list` 等缓存变体；图片超过 8 MiB 或缺失时只返回元数据与图注；表格返回结构化文本。
- `get_note`：分页读正文（`offset` / `limit`），返回标签、文件夹、双链、锚点、`contentJson`、`contentFormat`、`updatedAt`、`nextOffset`；`contentJson` 超过 2 MB 时省略。
- `list_categories`：分类树与文献数；代码里打开的是可写 library store，不是只读连接。

## 5. 写入与护栏

所有写入工具（包括 Zotero 同步、笔记、文件夹）都先走 `assertWritable()`，顺序固定：

```text
1. PAPERQUAY_MCP_WRITE=off                      → 直接拒绝
2. <数据目录上级>/PaperQuay-restore/pending.json → BACKUP_RESTORE_PENDING
3. 判断桌面应用是否运行
   ├─ 运行标记：缺失 = 未运行；损坏 / 不可读 = 未知；PID 存活 = 运行
   └─ 进程检测：Windows 用 tasklist + PowerShell 排除 paperquay-mcp 命令行；
      其他平台用 pgrep -x PaperQuay；排除自身 PID
4. 默认 allowWhileAppRunning = false
   ├─ 运行 = true  → 拒绝
   ├─ 运行 = null  → 保守拒绝
   └─ 运行 = false → 允许
5. allowWhileAppRunning = true
   ├─ 运行或未知 → requireVersion = true
   └─ 确认未运行 → requireVersion = false（兼容旧客户端）
6. 执行写入 → 更新 external-writes 标记
```

版本与冲突：

| 场景 | 返回 |
| :--- | :--- |
| 文献版本缺失 / 过期 | `PAPER_CONFLICT`，`details.reason = missing-version` 或当前 `updatedAt` |
| 分类版本缺失 / 过期 | `CATEGORY_CONFLICT` |
| 笔记 / 文件夹版本缺失 / 过期 | `NOTE_CONFLICT` |
| 删除文献需要预览版本但未带 | `PAPER_CONFLICT` / 预览版本错误 |
| 删除文件夹需要 `expectedFolderVersions` 但缺失 / 过期 | `NOTE_CONFLICT` |
| 更新含锚点笔记但新正文丢了锚点 | `NOTE_ANCHOR_MISSING` |
| 备份恢复待应用 | `BACKUP_RESTORE_PENDING`（`allowWhileAppRunning` 不能覆盖） |

写入提交后：

1. `markExternalWrite('library' | 'notes')` 在 `.paperquay-external-writes.sqlite` 中原子递增 revision；失败只记日志，不回滚写入。
2. 桌面应用 `fs.watch` 数据目录，发现标记变化后广播 `paperquay://external-write`。
3. 文献库刷新列表 / 分类 / 快照；正在编辑的详情表单显示“外部更新”提示，保存冲突时显示冲突横幅。
4. 笔记工作区刷新列表；打开中的编辑器显示外部更新横幅，用户可刷新。

## 6. Skills

仓库 `skills/` 下有五个 Skill，都是 Markdown 作业规范，只有 `name` / `description` frontmatter 和正文；没有 `allowed-tools` 或权限声明，也没有应用侧安装 / 注册逻辑。0.4.46 起仓库是唯一事实源：`npm run skills:sync` 把 `paperquay-*` 目录复制到 Agent 工作区，并写 `paperquay-skill.json`（版本、来源、同步时间）；`npm run mcp:doctor` 校验两侧内容一致。

| Skill | 触发 | 声明的工具 | 规定顺序 / 确认门槛 |
| :--- | :--- | :--- | :--- |
| `paperquay-knowledge-search` | 问已入库论文、图谱或笔记 | 17 个只读：`get_library_overview`、`search_papers`、`get_paper_details`、`get_paper_graph_neighbors`、`get_paper_brief`、`get_paper_outline`、`list_categories`、`search_knowledge_base`、`read_paper_content`、`read_paper_figure`、`list_paper_references`、`export_citations`、`list_annotations`、`search_notes`、`get_note`、`list_note_tags`、`list_note_folders` | 范围不清先 `get_library_overview` → `search_papers` 找 ID → `get_paper_brief` 取上下文 → 长文用 `get_paper_outline` 定章节 → `search_knowledge_base` 取证据 → 需要时 `read_paper_content` / `read_paper_figure` → 局部关联用 `get_paper_graph_neighbors` → 引用用 `list_paper_references` / `export_citations` → 批注用 `list_annotations`。要求保留 `paperId`、页码、块 ID，不得编造来源。 |
| `paperquay-library-manage` | 导入、分类、改元数据、删文献 | 4 个只读 + 7 个写入：`search_papers`、`get_paper_details`、`list_categories`、`preview_delete_papers`；`import_pdfs`、`manage_category`、`set_paper_categories`、`update_paper`、`delete_papers`、`attach_translated_pdf`、`remove_translated_pdf` | 先读 `updatedAt` → 展示变更并确认 → 写入 → 回读。删除必须先 `preview_delete_papers`，展示附件 / 共享文件，再二次确认，带 `previewVersion` 删除。 |
| `paperquay-notes` | 整理论文卡、概念笔记、综述、摘录、文件夹 | 4 个只读 + 6 个写入：`search_notes`、`get_note`、`list_note_tags`、`list_note_folders`；`create_note`、`update_note`、`delete_note`、`create_note_folder`、`rename_note_folder`、`delete_note_folder` | 先读后写；`update_note` 带 `expectedUpdatedAt`；锚点不可丢；冲突时重新读取合并重试；写入后回读。 |
| `paperquay-research-workflow` | 从方向摸底到综述 / 写作素材的任务编排 | 13 读 + 2 写：`get_library_overview`、`list_categories`、`search_papers`、`get_paper_brief`、`get_paper_outline`、`search_knowledge_base`、`read_paper_content`、`read_paper_figure`、`list_annotations`、`list_paper_references`、`get_paper_graph_neighbors`、`export_citations`、`search_notes`；`create_note`、`update_note` | 摸底 → 选读（brief / outline）→ 卡片查重后写入 → 顺着引用与图谱邻域扩展 → 导出书目 → 交给写作技能；每步保留 `paperId` / 页码 / 块 ID。 |
| `paperquay-zotero-sync` | 从本地 Zotero 选择性导入 | 4 个只读 + 1 个写入：`zotero_list_collections`、`zotero_search_items`、`zotero_preview_sync`、`list_categories`；`paperquay_sync_from_zotero`；流程里还会用 `search_papers` / `get_paper_details` 回读 | 先列分类 / 检索条目 → 每次导入前 `zotero_preview_sync` → 展示 `ready` / `alreadyExists` / `missingPdf` → 用户确认条目与目标分类 → 导入 → 回读。 |

覆盖关系：五个 Skill 声明的工具并集覆盖全部 35 个工具。`tests/paperquaySkills.test.ts` 强制每个声明的工具必须已在 MCP 注册并在 Skill 正文中出现，`docs/MCP_AGENT_INTEGRATION.md` 也必须列出全部工具；仍然没有应用侧的 Skill 安装 / 注册机制，实际加载哪一份取决于 Agent 的 Skill 目录。

## 7. 打包与发布

```text
npm run mcp:bundle
  → scripts/bundle-mcp.cjs
  → packaging/mcp/server.cjs（esbuild 打包 bin/paperquay-mcp.cjs）
  → packaging/mcp/ragWorker.cjs
  → packaging/mcp/sql-wasm.wasm
  → packaging/mcp/paperquay-mcp.cmd（Windows CRLF 免 env 包装器）
  → packaging/mcp/paperquay-mcp.sh（macOS/Linux LF 免 env 包装器，0755）
  → packaging/mcp/node_modules/sqlite-vec*
  → packaging/mcp/bundle-manifest.json（schemaVersion: 2，含 sourceGraphSha256 / inputFileCount / sourceFiles）

electron-builder
  → extraResources: packaging/mcp → resources/paperquay-mcp

afterPack
  → 断言 server.cjs / ragWorker.cjs / sql-wasm.wasm / 平台免 env 启动器 / sqlite-vec 平台二进制存在
  → 审计 bundle-manifest.json 的 schemaVersion、版本、运行文件 hash、源码图 hash、工具数
```

注意：

- `electron/build.cjs` 会先调用 `bundlePreload()` 与 `bundleMcp()`，所以 `npm run electron:build` 和 CI 打包都会刷新 MCP bundle；只跑 `npm run build` 不会，改过 `bin/` 或 `electron/mcp/` 后需要单独 `npm run mcp:bundle`。
- 当前工作区的 `packaging/mcp/bundle-manifest.json` 可能落后于 `package.json`；下次 `npm run electron:build` 会自动刷新，若只做 `npm run build` 后直接审计 bundle，会因版本或工具数不一致失败。
- 安装版启动用应用可执行文件 + `ELECTRON_RUN_AS_NODE=1`；开发版用系统 `node`。`node:sqlite` 的运行时门槛是 22.13，`package.json` engines 是 ≥ 22.18。

## 8. 已知差异与注意事项

> 2026-12-03（v0.5.1）：此前记录的「设置页 Node 22.5 口径漂移」「`preview_delete_papers` 文档归类」「`PAPERQUAY_MCP_EMBEDDING=off` 大小写不一致」「缺少 MCP `annotations` 与协议版本协商」「`sync-skills.cjs` 版本元信息漏检」均已修复。下面保留仍然存在的现状边界。

1. **混合检索的 warning 不覆盖所有降级**：`PAPERQUAY_MCP_EMBEDDING=off` 或 RAG 库缺失时，`search_knowledge_base` 直接返回 keyword，不一定给 `warning`；只有缺配置、无索引、模型键不匹配、维度不一致、向量异常才给。
2. **LIKE 降级条件**：文档说分词失败 / 短词 / 特殊字符会 LIKE；`search_knowledge_base` 实际只在融合结果为空时才 LIKE，部分命中不会触发；`search_notes` 在短 token、FTS 失败或索引滞后时使用 LIKE 补全。
3. **`list_categories` 不是只读连接**：它打开可写 library store，可能触发旧库迁移；其他只读工具用 `openReadOnlyDb`。
4. **Zotero 同步不校验版本**：`paperquay_sync_from_zotero` 不读取 `guard.requireVersion`，重复文献路径也不带 `expectedUpdatedAt`；受检并行写的版本保护在这条路径上不完整。
5. **协议扩展面仍聚焦工具调用**：当前实现了 `initialize`（`2025-03-26` / `2024-11-05` 协商）、`ping`、`tools/list`（含标准 `annotations`）与 `tools/call`，暂不提供 `resources` / `prompts` / `outputSchema`。
6. **Skills 需要通过脚本同步**：`npm run skills:sync` 会自动同步已探测到的本机 Skills 目标目录（并校验 `paperquay-skill.json` 版本），不会由桌面应用自动安装；外部 Agent 实际加载哪一份取决于它的 Skill 目录配置。
7. **外部写入通知是 best-effort**：`markExternalWrite` 失败只记日志，写入仍返回成功；`fs.watch` 失败会每 2 秒重试，没有强一致保证。

## 9. 关键文件

| 文件 | 作用 |
| :--- | :--- |
| `bin/paperquay-mcp.cjs` | stdio 传输、参数解析、Node 检查、进程生命周期。 |
| `electron/mcp/mcpTools.cjs` | 35 个工具 schema、handler 映射、JSON-RPC 分发。 |
| `electron/mcp/knowledgeMcpService.cjs` | 数据目录、只读 / 可写连接、检索、大纲 / 统计 / 批注、写入、护栏。 |
| `electron/mcp/citationFormat.cjs` | BibTeX / RIS / CSL-JSON 格式化，与桌面端导出口径一致。 |
| `electron/shared/ragSearch.cjs` | 桌面端与 MCP 共用的 FTS / KNN / RRF / LIKE / 邻接片段。 |
| `electron/backend/mcpClientConfig.cjs` | 安装版 / 开发版布局、启动命令、Proma / Claude / Codex 片段、AppImage 运行时。 |
| `src/app/settings/McpSettingsSection.tsx` | 设置页“MCP 服务”区块、复制与诊断。 |
| `skills/paperquay-*/SKILL.md` | 五个外部 Agent 作业规范（仓库唯一源）。 |
| `scripts/sync-skills.cjs` / `scripts/mcp-doctor.cjs` / `scripts/sync-mcp-config.cjs` | Skill 同步、MCP 全量自检（含源码图、文档版本头、免 `env` 入口、只读 `notes_fts` 健康）与 Proma 配置同步/初始化。 |
| `src/shared/typographyNormalize.cjs` / `src/shared/parseEditFingerprint.cjs` | 零 `require` 共享排版归一（含 `sanitizeHeadingTextLite`）与 FNV-1a-64 大纲编辑指纹校验。 |
| `docs/MCP_AGENT_INTEGRATION.md` | 用户向接入指南与工具说明。 |
| `electron/mcpBundleManifest.cjs` | `schemaVersion: 2` bundle manifest 生成、构建期源码图审计与安装态 `verifyInstalledMcpBundle`。 |
| `electron/afterPack.cjs` | 打包后 sqlite-vec 资产断言与 manifest 审计。 |

## 接入与契约补充

Windows 免环境变量入口经 `cmd.exe /d /c` 启动 `paperquay-mcp.cmd`，macOS/Linux 普通安装使用 `paperquay-mcp.sh`，AppImage 保持 `APPIMAGE` 与 `ELECTRON_RUN_AS_NODE=1`。系统 Node >= 22.13 的绝对路径也可直连 `server.cjs`。

`bundle-manifest.json` 的 `schemaVersion: 2` 记录源码图与运行文件。构建审计重算 `sourceGraphSha256`，`verifyInstalledMcpBundle` 校验安装文件及依赖。工具调用发现未知参数时，除 `update_paper` 严格拒绝外，继续执行并返回 `ignoredParameters` 和 `warning`。

`read_paper_content` 默认按页优先 MinerU、缺页回退 PDF，支持 `pageNumber`、最多 20 页的闭区间和 `offset`。大纲、图表与批注返回 0-based `pageIndex` 和 1-based `pageNumber`。笔记 FTS 滞后时自动 LIKE 补全并告警，打开桌面端可自动重建。
