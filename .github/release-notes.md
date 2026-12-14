# PaperQuay v{{VERSION}}

本版本修复 **问答 Markdown 嵌套列表公式渲染报红（`remark-math` 节点 `data.hChildren` 未同步 + 列表内缩进 `$$...$$` 降级）**，并全面优化 **侧边栏科研模式易用性与提问引导（零输入一键直跑、动态占位符与示例骨架、检索友好默认任务句及全宽度入口）**。

## 核心更新

- **修复问答 Markdown 公式报红（全局 `ReactMarkdown + rehype-katex` 修复）**：
  - 新增 `syncRemarkMathNodeValue`，在 `remarkPreprocessKatex` 与 `remarkFixGluedLatex` 更新 `node.value` 时同步更新 `node.data.hChildren`，根除 `mdast-util-to-hast` 忽略 `node.value` 导致全仓 3 处 `ReactMarkdown` 渲染管线（侧边栏问答/概览/划词翻译、结构块视图、块重析弹窗）中行内 `\tag{...}` 安全降级、`eqnarray` 转 `aligned`、旧字体与粘连命令清洗静默失效的问题。
  - `normalizeMarkdownMath` 增加活动列表内容缩进栈追踪与前导缩进保留，使二级嵌套列表（4–6 空格缩进）中的独立 `$$...\tag{1}$$` 正确展开为居中块级公式并保留编号与原列表层级，同时保护顶层 4 空格代码块与列表内围栏代码块不被误转。
- **科研模式一键直跑与清晰输入引导**：
  - 6 个内置科研模式按 `inputPolicy` 明确分层：`/card`、`/xray`、`/audit`、`/synthesize` 激活后支持**留空直接按 Enter / 点击「运行」一键执行**，自动使用面向论文结构的 `defaultPrompt` 提升 Round-0 RAG 召回；`/idea`、`/polish` 保持素材输入门控，提供专属占位提示与带 `【...】` 填空骨架的快捷示例芯片（点击填入并自动选中首个占位段）。
  - 模式状态条补齐一句话说明、`selected` 范围 0 篇文献提示与「当前为单轮 · 切至多轮」一键按钮，避免单轮模式下跑完才提示覆盖受限。
- **全宽度发现入口与自定义技能扩展**：
  - 空会话欢迎页主区上线科研模式卡片网格（旧 5 个快捷模板收拢至次级轻量胶囊行）；`/` 菜单与窄栏 `+` 菜单补齐用途说明、输入类型徽标及 `summary` 关键词搜索；宽栏 / 独立浮窗（`>540px`）新增「科研模式」弹出按钮，严守 `360 / 408 / 540px` 窄栏布局密度不变。
  - 设置页「自定义科研模式」新增可折叠「交互与引导设置（可选）」区，支持配置 `inputPolicy`、`inputPlaceholder` 与 `defaultPrompt`（兼容旧版 JSON / YAML 导入导出）。

## 安装与升级

- 下载 `PaperQuay-{{VERSION}}-win-x64.exe` 覆盖安装。本项目当前发布 Windows x64 安装包。

## 验证与待完成桌面验收项

- **已完成自动化验证**：
  - `npm run lint`（`--max-warnings 0`）：0 错误 / 0 警告。
  - `npm run build`（`preload:bundle` + 6 套 tsconfig 含 100% `checkJs` + Vite 构建）：通过。
  - `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`（8 pass / 0 warn / 0 fail；44 工具、4 Resources、7 Prompts 与 `v{{VERSION}}` 文档/打包一致）与 `node --test tests/skillsContract.test.mjs`（4/4 通过）：通过。
  - `npm test`：2,361 项回归（2,349 通过、0 失败、12 项 opt-in 跳过），含真实 `ReactMarkdown + remark-math + rehype-katex` 嵌套列表公式端到端测试及科研模式直跑/引导/宽窄栏回归测试。
  - `PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs`：通过（全工作区明暗主题 0 违规）。
- **待安装新版后人工复核的桌面端交互项**（下载安装 `PaperQuay-{{VERSION}}-win-x64.exe` 后验收）：
  - 在侧边栏问答中复查含二级嵌套列表与 `\tag{1}` 公式的回复，确认公式居中正常排版、无红色 KaTeX 报错且未打断列表缩进。
  - 在空会话页与宽/窄侧边栏中分别试用 `/card`、`/xray`（留空回车一键直跑）、`/synthesize`（范围与多轮切换提示）与 `/idea`、`/polish`（点击示例芯片自动选中 `【...】` 填空）。
  - 执行基础安装版冒烟：启动、打开已有论文、导入 PDF、打开笔记、打开设置页与正常退出。
