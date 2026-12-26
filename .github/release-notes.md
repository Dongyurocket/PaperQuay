# PaperQuay v{{VERSION}}

## 核心安全、存储治理与全端体验跃迁

- **5.0 GB 级存储治理中心（零 API 费用）**：默认单源 `mineru-preferred` 自动淘汰冗余 `pdf-text`、检索 Top-K 跨页去重、`vec0` 稀疏空洞压实与可选离线 `int8` 标量量化、`.mineru-cache` 调试/冗余产物清理与 `paper_processing_status` SQL 激活，严格保护 ADR-0003 暂停文献。在 258 篇 / 5.0 GB 真实库隔离副本上实测释放 **2.40 GiB（49.2%，float32）**，叠加可选 `int8` 量化释放 **2.95 GiB（60.5%，RAG 2,149.75 MB → 407.94 MB）**。
- **安全边界与 Windows 稳定性**：补齐路径设置 `pathPolicy` 准入与可写根隔离；修复 Windows 小写盘符 IPC 拦截；`openAlexApiKey` 迁入 `enc:v2:` 密文区；单文件授权隔离与系统截图可取消；228 个 IPC 命令实现声明式 0 未校验、MCP 48 工具自动写护栏；`app_update_install` 先刷盘退出并修复 `installer.nsh` 单引号路径问题。
- **阅读器流畅度、护眼四件套与全端无障碍**：修复 `BlockViewer` 工具栏折行与侧栏 QA `/xray` 菜单回弹，分栏拖拽改为纯 GPU 细线预览与分帧提交；新增 PDF 四档护眼滤镜、`Ctrl+F` 页内搜索、自由拖框区域截图、未解析一键解析与双 PDF 独立缩放/多译版切换；修复暗色 `HtmlAnswerFrame` / `<mark>` 对比度、`960px` 窄屏抽屉详情与全端 `axe-core`（30/30 亮暗视图 0 违规）。

## 文献库、笔记与知识图谱全面升级

- **文献库、RetainPDF v5.2.0 与 Zotero**：修复 Crossref 模糊污染与 PDF 首页 DOI 提取；闭环 RetainPDF 连续重渲染与 `sbs` 双栏槽位分离；桌面 Zotero 收敛为单快照并完整水合书目与标签；`pdf_assets` 全生命周期对账守恒；新增一键 Tier、前置 Smart Views、键盘 `1–5/0` 快速分拣、全局阅读分析看板、Desktop/MCP 字节一致的 7 格式引文引擎及 BibTeX/RIS/DOI 导入。
- **笔记全生命周期与独立导出**：上线回收站（恢复 / 彻底清理）与 20 版本历史抽屉、1.5s 防抖自动保存、TipTap 公式点击实时编辑、Obsidian 多行 YAML/`taskList`/锚点摘录往返、工作区混合向量搜索、单篇/文件夹导出（MD/HTML/PDF 含参考文献与图片抽离）、`[[Note|Alias]]`/`[[Note#Heading]]` 跳转与「未链接提及」。
- **知识图谱与作者消歧**：优化 258 篇图谱中心标签防重叠与孤立节点聚类、消除切回缓存穿透、放宽教材改版引文匹配；新增东亚连写变体检测、「作者变体与别名」工作台及 MCP `list_author_aliases` / `manage_author_alias`。

## v0.8.0 深度学术研究能力与多 GB 备份升级

- **非破坏性 SQLite PDF 批注与书签**：支持多色高亮、便签与书签侧栏（零修改原 PDF SHA-256，与 MCP `list_annotations` 互通），并将压平导出转为显式分享动作。
- **缺失核心文献发现与重复安全合并**：新增 arXiv 元数据解析、OpenAlex 前向引用、离线 MinerU 参考文献提取、「高频被引用缺失文献」发现面板与事务级重复论文安全合并。
- **多文献结构化对比矩阵**：支持自定义列与记入 `agent_runs` 的有界并发抽取/取消/单格重试、手工修订、单元格直跳 PDF/Block，以及 CSV / Markdown / LaTeX `booktabs` / ADR-0002 锚点综合笔记导出。
- **多 GB 备份与已授权文件夹管理**：补打包 `parse-edits/` 与 `.screenshots/`，启用压缩采样与目录级原子恢复、启动恢复进度窗、细粒度范围与选择性恢复，以及设置内「已授权文件夹」单条撤销。

## 自动化验证与待复核项

- 已通过 5.0 GB 真实库隔离瘦身与实机 Electron 冒烟、`npm run verify:desktop`（8/8 离线旅程）、`npm run lint`、`npm run typecheck`（7 套 tsconfig）、`npm run build`、`npm audit --omit=dev --audit-level=high`、`npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（48 工具）、`npm run skills:sync` + `npm run skills:check`、`npm run version:check`、实机 Electron `axe-core`（30/30 视图 0 违规）、`mineruReaderLayout` 与全量 `npm test`。
- 完整 Windows NSIS 安装包覆盖升级与线上云端 API 实扣费场景留待安装新版本后人工复核。

下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。发布工作流会校验版本、构建 Windows x64 安装包、`.exe.blockmap` 与 `stable.yml`。
