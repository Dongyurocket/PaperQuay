# 侧边栏科研模式易用性引导与问答公式渲染报红修复计划

- 日期：2026-12-15
- 状态：**已实施并通过全量自动化门禁验证（v0.6.10）**
- 代码基线：`main` `e070fde`（`v0.6.9`）
- 触发背景：
  1. 实机使用中发现 6 个内置科研模式（`/xray`、`/card`、`/audit`、`/synthesize`、`/idea`、`/polish`）入口分散、激活后缺少清晰引导、每个模式需要用户输入什么不够明确，且本可一键直跑的模式仍被前端空输入门控阻断；
  2. 实机问答回复中，嵌套列表内含 `\tag{1}` 的公式（如 `\mathrm{SPL}_{1/3}=\frac{f_1\Delta^{0.6}}{(\Delta+f_2)^{f_3}+(C_T\Delta)^{f_4}}\tag{1}`）整段渲染为红色原始 LaTeX 报错文本。
- 关联代码：
  - **科研模式元数据与校验**：`src/shared/qaResearchSkills.cjs`、`src/shared/qaResearchSkills.cjs.d.ts`、`src/types/reader.ts`
  - **科研模式提交链路与默认检索词**：`src/features/reader/hooks/useQaStreaming.ts`
  - **输入栏、斜杠菜单与模式状态条**：`src/features/reader/chat/QaComposerBar.tsx`、`src/features/reader/chat/QaResearchModeBar.tsx`、`src/features/reader/chat/chatHelpers.ts`
  - **空会话引导与宽栏入口**：`src/features/reader/assistantSidebarChat.tsx`
  - **自定义技能设置页（可选扩展）**：`src/features/reader/readerPreferencesContent.tsx`
  - **Markdown / KaTeX 渲染管线（补充 Bug）**：`src/utils/katexConfig.ts`、`src/utils/markdown.ts`（波及 `src/features/reader/assistantSidebarPrimitives.tsx`、`src/features/blocks/blockViewerContent.tsx`、`src/features/blocks/BlockReparseModal.tsx`）
  - **既有测试与文档**：`tests/qaResearchSkills.test.ts`、`tests/qaComposerBarResearch.test.ts`、`tests/support/qaResearchUiFixture.tsx`、`tests/katexConfig.test.ts`、`tests/markdownGluedLatex.test.ts`、`tests/cleaningRegexAudit.test.ts`、`docs/architecture/sidebar-qa-flow.md`、`docs/USER_MANUAL.zh-CN.md`

---

## 0. 执行摘要与问题诊断

当前科研模式底层能力（`L1 > L2 > L3` 证据契约、9 工具自适应多轮检索、程序化 `locatorState`、`<5ms` 确定性审计、多篇 `/synthesize` Map-Reduce、笔记 `pageKind` 映射）已较为完整，但前端交互层没有把**“这个模式干什么、需不需要用户写内容、该怎么写”**清楚传达出来。

经逐行核查代码基线（`e070fde`）并结合真实依赖管线复现，共定位出 **6 处科研模式交互断点（P1–P6）** 与 **1 处高危公式渲染缺陷（B1，双重根因且波及全仓 Markdown+KaTeX 渲染链路）**：

| 编号 | 现象 / 体验痛点 | 精确代码定位 | 根因说明 | 目标解决策略 |
| :--- | :--- | :--- | :--- | :--- |
| **P1** | 本可一键直跑整篇的模式（`/card`、`/xray`、`/audit`、`/synthesize`）激活后不让空发，被迫手编一句废话 | `QaComposerBar.tsx:155-157, 219, 528, 690`；`useQaStreaming.ts:313-317` | 选择斜杠项后 `composerInput.setValue('')` 清空输入框；后端 `useQaStreaming.ts:314` 已有空输入兜底，但前端 `canSubmit` 写死为 `composerInput.value.trim().length > 0 && !selectedSessionRunning`，未放行可空跑的 `activeSkill` | 引入 `inputPolicy: 'optional' \| 'required'`；`optional` 模式在范围合法且非运行中时直接放行空输入发送（按 `Enter` 或点「直接运行」按钮即可开跑） |
| **P2** | 激活模式后输入框仍是通用占位符，界面“静音”，用户不知道该填什么 | `QaResearchModeBar.tsx:24-35`；`QaComposerBar.tsx:535-545` | 状态条仅展示模式名胶囊与 `×`；内置 6 技能未填 `summary`；`textarea` 的 `placeholder` 固定写死，不随激活模式切换 | 每个模式补齐 `summary`、动态 `inputPlaceholder` 与 2 个可点选 `starterPrompts`（`required` 模式采用填空骨架并引导用户补充素材） |
| **P3** | 无需素材的“全文分析模式”与必须给素材的“创作/压测模式”在 UI 上毫无区分 | `qaResearchSkills.cjs:6-45`；`QaComposerBar.tsx:432-446` | 6 个模式共享同一套扁平展示：`/xray`、`/card`、`/audit`、`/synthesize` 可直接跑原文，`/idea` 需要用户的选题/假设，`/polish` 需要用户的草稿/写作目标，但菜单与状态条未标注差异 | 在元数据中显式区分 `inputPolicy`；斜杠菜单项补齐一句话用途与输入提示徽标（`可直接发` / `需贴素材`） |
| **P4** | 空输入兜底句「`请执行白板深度精读。`」直接送进 Round-0 RAG 检索，拉低初始召回质量 | `useQaStreaming.ts:314` → `resolveLocalRag()` | 当前空输入兜底为模板拼接句 `请执行${turnSkill.label}。`，与论文正文（摘要、方法、公式、实验、局限）缺少语义/关键词重合，导致 Round-0 向量 + FTS 种子召回噪声大 | 为每个 `optional` 模式编写面向论文结构且与学科无关的 `defaultPrompt` / `defaultPromptEn`，既提升用户消息历史可读性，又显著改善 Round-0 召回锚点 |
| **P5** | 入口倒挂：空会话欢迎页只展示旧 5 个快捷模板，宽栏（`>540px`）连模式按钮都没有 | `assistantSidebarChat.tsx:579-614`；`QaComposerBar.tsx:270-296, 573-606` | 空会话区仍沿用 `qaQuickTemplates` 与 3 条通用问句，未提科研模式；宽栏下 `compactComposer === false` 导致 `secondaryComposerActions` 为空、`+` 菜单不渲染，只能盲打 `/` 触发 | 空会话页提供科研模式一键卡片/胶囊入口；宽栏（`>540px`）提供不破坏窄栏 `.flex-nowrap` 契约的可见模式切换入口 |
| **P6** | 范围与推荐检索模式摩擦：选了推荐多轮的模式却停在单轮，直到跑完才报“单轮受限检索”；选了 `selected` 但未勾文献需点发送后才报错 | `QaResearchModeBar.tsx:26-34`；`useQaStreaming.ts:153-158` | 状态条目前仅在 `allowedScopes` 不匹配时给一键切范围，未对“推荐多轮但当前单轮”或“`selected` 模式下 0 篇文献”做前置轻提示 | 在状态条按需补充轻量的「切至多轮」一键按钮；当 `selected` 范围已勾选 0 篇时在发送前明确引导先勾选文献 |
| **B1** | 问答回答中嵌套列表内含 `\tag{1}` 的公式整段渲染成左对齐红色原始 LaTeX 文本（KaTeX 报错） | `src/utils/katexConfig.ts:697-716`；`src/utils/markdown.ts:1488-1506, 1696, 1736-1757` | **双重根因**：① `remark-math` 在解析阶段已写入 `node.data.hChildren`，`mdast-util-to-hast` 读取 `hChildren` 而忽略 `node.value`；`remarkPreprocessKatex` 与 `remarkFixGluedLatex` 只改了 `node.value` 未同步 `data.hChildren`，导致全部 remark 级 KaTeX 预处理（含行内 `\tag` 降级）在 `rehype-katex` 中静默失效；② `normalizeMarkdownMath` 第 1696 行一刀切跳过 `/^(?: {4}\|\t)/`，导致嵌套列表（4–6 空格缩进）内的单行 `$$...$$` 未展开为块级围栏，被 `remark-math` 解析为 `inlineMath`（且 2–3 空格展开时丢弃前导缩进还会打断列表） | ① `remarkPreprocessKatex` 与 `remarkFixGluedLatex` 统一同步更新 `node.data.hChildren` 文本叶子节点，彻底恢复全仓 3 处 `ReactMarkdown` 预处理管线；② `normalizeMarkdownMath` 跟踪列表内容缩进列，放行列表内 4+ 空格的独立 `$$...$$` 并保留前导缩进展开为块级公式（同时保持顶层缩进代码块不变）；③ 补齐真实 `ReactMarkdown + remarkMath + rehypeKatex` 端到端单测 |

---

## 1. 科研模式输入模型与元数据扩展设计

### 1.1 两类输入策略（`inputPolicy`）

将所有科研模式（含内置 6 个与用户自定义技能）按用户提问成本明确划分为两类：

1. **`optional`（可直接运行，输入为可选聚焦）**
   - 适用模式：`/card`、`/xray`、`/audit`、`/synthesize`（以及未显式声明该字段的自定义技能默认回落为 `'optional'`，保证零破坏兼容）。
   - 交互语义：用户激活模式后，**什么都不打直接按 `Enter` 或点击发送即可运行**；若想限定焦点（如“重点看公式(3)-(5)”、“只比较表 2 指标”），在输入框补充一句话即可覆盖默认任务句。
2. **`required`（需用户提供素材/对象）**
   - 适用模式：`/idea`、`/polish`。
   - 交互语义：模型需要针对用户自己的**想法/假设**或**待润色草稿/拟写段落**工作，不适合空跑。保持非空提交门控，但通过清晰的动态 `placeholder` 和带填空骨架的一键示例芯片，把“不知道该怎么写”降到最低。

### 1.2 六个内置模式的完整引导文案规格

所有新增字段均声明在 `src/shared/qaResearchSkills.cjs` 的 `QA_RESEARCH_SKILLS` 中（纯数据、无函数、不拼进 `promptDelta`，对普通问答和既有 L1/L2/L3 系统提示词 **0 Token 增量**）：

| 模式 | `inputPolicy` | 一句话说明（`summary`） | 激活后输入框占位符（`inputPlaceholder`） | 留空直跑默认任务句（`defaultPrompt`） | 2 个快捷示例芯片（`starterPrompts`） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `/card`<br>结构化论文卡 | `optional` | 生成 8 节结构化论文精读卡 · 可直接发 | 可直接按 Enter 生成整篇 8 节论文卡，或补充重点关注部分… | 请梳理本文的研究问题、核心方法与假设、关键图表与定量结果、基线与消融验证、作者自述局限及独立审视局限，生成 8 节结构化论文卡。 | 1. `生成全篇 8 节结构化论文卡`（直跑/填入）<br>2. `重点提炼方法假设、消融结果与可复用点` |
| `/xray`<br>白板深度精读 | `optional` | 拆核心押注、关键公式与图表张力 · 可直接发 | 可直接按 Enter 精读全篇，或指定要深挖的公式、图表或章节… | 请对本文做深度精读：拆解核心问题与关键设计押注、核心公式的符号与物理/数学含义、关键图表证据、消融控制及文图一致性。 | 1. `拆解核心创新押注与关键公式（含符号定义）` <br>2. `对照正文、图表与附录检查关键设计依据` |
| `/audit`<br>法医级批判体检 | `optional` | 逐项核查证据、数值与论证缺口 · 可直接发 | 可直接按 Enter 体检全篇，或指定重点核查的结论/图表/实验… | 请对本文进行批判性证据体检：核查核心主张与实验证据匹配度、数值与单位、样本量与消融完整性、图表与正文一致性，并按阻断级/重要/次要分级列出问题。 | 1. `核查全文数据、单位与正文-图表一致性` <br>2. `专查基线公平性、缺失消融与替代解释` |
| `/synthesize`<br>多篇 MECE 综述 | `optional` | 跨文献证据矩阵与不重叠综合 · 需多篇范围 | 可直接按 Enter 做全维度综述，或写明要重点对比的主题/指标… | 请围绕所选多篇文献，先构建「文献 × 维度」证据矩阵（问题、方法、数据/工况、主要结果、局限），再做不重叠的主题综合与分歧解释。 | 1. `按方法路线、适用工况与定量结果做对比综述` <br>2. `梳理各篇核心分歧与未解决的研究空白` |
| `/idea`<br>选题与假设压测 | `required` | 查本地重叠与反例并设计判别实验 · 需输入想法 | 写下你的研究想法、假设或拟改进方案，将结合本地文献排查重叠与漏洞… | *(空，不使用直跑)* | 1. **填空骨架**：`我的研究想法/假设是：【在此填写思路】\n目标问题：【解决什么痛点】\n请对比本地最相近文献，先指出重叠/反例，再给出判别实验设计。`<br>2. **结合当前论文延伸**：`基于当前这篇论文的局限，我计划【填写改进方向】，请压测这个延伸选题的新颖性风险与验证方案。` |
| `/polish`<br>证据写作与润色 | `required` | 基于证据起草或保守学术润色 · 需贴草稿/目标 | 粘贴待润色段落，或说明要基于文献起草的小节内容（可配合选中摘录）… | *(空，不使用直跑)* | 1. **保守润色骨架**：`请对下面这段草稿做保守学术润色（去除套话与夸大词，单列可能改变语义的改动表）：\n【在此粘贴草稿】`<br>2. **证据起草骨架**：`请严格基于当前范围文献的已检证据，起草一段【Related Work / 方法对比 / 实验分析】，每条事实标注 [Sn]。` |

> 注：以上均配齐对应英文字段（`summaryEn`、`inputPlaceholderEn`、`defaultPromptEn`、`starterPrompts` 的 `{ label, labelEn, prompt, promptEn }`），遵循项目既有双语回退规则（`useReaderChatLocaleText`）。

### 1.3 类型与自定义技能 Schema 兼容策略

1. **类型扩展（`src/types/reader.ts`）**：
   ```ts
   export interface QaResearchSkillStarterPrompt {
     label: string;
     labelEn?: string;
     prompt: string;
     promptEn?: string;
   }

   export interface QaResearchSkill {
     // ...保留全部现有字段
     summaryEn?: string;
     inputPolicy?: 'optional' | 'required';
     inputPlaceholder?: string;
     inputPlaceholderEn?: string;
     defaultPrompt?: string;
     defaultPromptEn?: string;
     starterPrompts?: QaResearchSkillStarterPrompt[];
   }
   ```
2. **校验与向后兼容（`src/shared/qaResearchSkills.cjs`）**：
   - 所有新增字段均为**可选**，老版本导入的自定义技能 JSON/YAML 无需修改即可 100% 通过校验：
     - `inputPolicy` 省略时默认 `'optional'`，仅允许 `'optional' | 'required'`；
     - `inputPlaceholder` / `defaultPrompt` 上限各 ≤ 240 字符；
     - `starterPrompts` 最多 4 条，每条 `label` ≤ 40 字符、`prompt` ≤ 300 字符；
     - 所有新增文本字段继续统一经过现有 `collectUnsafeValues()` 安全扫描（拒绝 `<script`、`javascript:`、路径穿越等）。
   - **硬不变量保护**：
     - `promptDelta` 仍严格 ≤ 450 tokens 且不混入 UI 文案；
     - `QA_RESEARCH_SKILLS` 仍保持 `version: '1.0.0'`、纯数据无函数；
     - `tests/qaResearchSkills.test.ts` 中 16 组默认提示词 SHA-256 基线保持字节级完全一致。

---

## 2. 交互与界面改造方案

### 2.1 空输入直跑门控与发送反馈（`QaComposerBar.tsx` + `useQaStreaming.ts`）

1. **精准计算本轮是否允许提交（`QaComposerBar.tsx`）**：
   - 计算当前有效范围：`const effectiveScope = qaRagEnabled ? qaScopeMode : 'current';`
   - 判定范围与前置条件是否就绪：
     - `scopeCompatible = !activeSkill || activeSkill.allowedScopes.includes(effectiveScope)`
     - `selectedScopeEmpty = effectiveScope === 'selected' && qaScopePaperIds.length === 0`
   - 判定空输入直跑资格：
     - `canQuickRunActiveSkill = Boolean(activeSkill && (activeSkill.inputPolicy ?? 'optional') === 'optional' && scopeCompatible && !selectedScopeEmpty)`
   - 更新 `canSubmit`：
     - `const hasText = composerInput.value.trim().length > 0;`
     - `const canSubmit = !selectedSessionRunning && (hasText || canQuickRunActiveSkill);`
2. **发送按钮清晰区分「发送」与「运行」**：
   - 当 `!hasText && canQuickRunActiveSkill` 时：
     - 按钮可点击（非禁用态），`title` / `aria-label` 显示 `直接运行 ${l(activeSkill.label, activeSkill.labelEn)}`；
     - 宽栏文字可显示 `运行` / `Run`（窄栏保持图标按钮，确保 `360 / 408 / 540px` 按钮尺寸和布局不动）。
   - 保留 `useQaStreaming.ts` 中的范围与空选定文献硬校验兜底，保证即使通过代码路径或手打 `/synthesize ` 触发也能给出清晰中文报错。
3. **两段式零阻力键盘流**：
   - 用户输入 `/card` → 按 `Enter` 选中模式（激活状态条、输入框清空、发送按钮直接亮起、占位符提示“可直接按 Enter 生成整篇 8 节论文卡”）→ **再按一次 `Enter` 立即开始运行**。
   - 用户直接输入 `/xray 重点看公式(3)` → 敲空格后斜杠菜单自动收起 → 一次 `Enter` 带聚焦问题直接提交。
   - 底部提示行在激活可空跑模式且输入框为空时，动态显示：`Enter 直接运行 · 或输入聚焦问题`（`required` 模式则显示 `输入素材后 Enter 发送 · Shift+Enter 换行`）。
4. **默认问题句升级（`useQaStreaming.ts`）**：
   - 将第 314 行的回退逻辑从：
     ```ts
     parsedSkill.question || (turnSkill ? lRef.current(`请执行${turnSkill.label}。`, `Run ${turnSkill.labelEn}.`) : '')
     ```
     升级为优先读取 `turnSkill.defaultPrompt` / `turnSkill.defaultPromptEn`，仅当自定义技能未填 `defaultPrompt` 时才回退到 `请执行${turnSkill.label}。`；同时若 `turnSkill.inputPolicy === 'required'` 且用户手打 `/idea ` 后没有任何正文（且无选中摘录），给出友好提示而不是空跑浪费一次模型调用。

### 2.2 科研模式引导条与快捷示例芯片（`QaResearchModeBar.tsx`）

保持**未激活时完全隐藏（0 高度占用）**的既有契约，激活后升级为清晰但不臃肿的 2 行紧凑引导区（`flex-wrap`，360px / 408px / 540px 自动换行不截断）：

1. **第一行（状态与一键操作）**：
   - 模式胶囊（如 `白板深度精读`）+ 一句话轻量说明（仅在空间允许或换至次行折行展示，使用 `text-[11px] text-[var(--pq-text-muted)]`）；
   - 若 `scopeCompatible === false`：保留现有黄色一键切换按钮（`当前范围不适用，切换至选定文献 / 当前文献`）；
   - 若 `effectiveScope === 'selected' && qaScopePaperIds.length === 0`：显示轻量提示（`请先在下方选择至少 1 篇文献`）；
   - 若 `skill.recommendedRetrievalMode === 'adaptive' && qaRagEnabled && qaRetrievalMode === 'single'`：显示一个柔和的一键切换芯片（`推荐多轮检索 · 点击切换`），不强行篡改用户偏好，同时避免跑完才吃“单轮受限检索”警告；
   - 退出按钮 `×`（`aria-label="退出科研模式"`，保持既有测试选择器兼容）。
2. **第二行（快捷示例芯片，仅当输入框为空时显示，开始打字即自动收起释放空间）**：
   - 渲染该模式的 2 个 `starterPrompts` 紧凑胶囊芯片（`rounded-lg border px-2 py-1 text-[11px]`）：
     - 点击芯片后将其 `prompt` 填入输入框并聚焦 `textarea`（若包含 `【...】` 填空占位符，自动选中首个 `【...】` 便于直接打字覆盖；详见第 7 节待确认项，决定 `optional` 模式芯片是「先填入微调」还是「点选即发」）。
   - 一旦用户输入了文字，第二行示例芯片自动折叠隐藏，避免在 360px 窄栏或长输入时挤占聊天消息区高度。

### 2.3 `/` 斜杠菜单信息补全（`QaComposerBar.tsx`）

- 将斜杠菜单中每条科研模式项（`QaComposerBar.tsx:432-446`）从单行 `/xray 白板深度精读` 升级为结构清晰的紧凑项：
  - 首行：`/xray`（等宽强调色）+ `白板深度精读` + 右侧小标签（`可直接发` 或 `需填素材`；多篇专属模式附加 `多文献`）；
  - 次行：`text-[11px] text-[var(--pq-text-faint)]` 展示 `summary` 一句话用途。
- 同步扩展过滤匹配（`filterQaResearchSkills`）：除命令与中英文名称外，也支持按 `summary` 关键词搜索（例如输入 `/公式` 或 `/润色` 也能命中）。

### 2.4 空会话欢迎页与宽栏入口补齐（`assistantSidebarChat.tsx` + `QaComposerBar.tsx`）

1. **空会话欢迎页（`assistantSidebarChat.tsx:563-616`）**：
   - 更新引导副文案，明确介绍科研模式与普通提问的配合（如「可直接提问，或点选下方科研模式一键精读、体检、综述；输入 `/` 切换模式，输入 `@page N` / `@refs` / `@notes` 注入定向上下文」）。
   - 在欢迎页主体区域优先展示 **科研模式快捷卡片/胶囊网格**（6 个内置模式，附带简短说明与范围/输入小提示）：
     - 点击任意模式即激活对应 `activeResearchSkillId` 并聚焦输入框；
     - 若点击 `/synthesize` 时当前不在多文献范围，一并展开或高亮范围切换提示（或按用户确认项决定是否自动切到 `selected`）。
   - 旧的 5 个快捷模板（`/methods` 等）与 3 条推荐提问保留可用，避免破坏老用户习惯，但视觉层级退居次位（例如收拢为「快捷提问」轻量标签行，具体主次见第 7 节待确认项）。
2. **解决宽栏（`>540px`）缺少按钮入口的问题**：
   - **严格守住窄栏回归契约**：`tests/qaComposerBarResearch.test.ts:51-65` 断言 `360 / 408 / 540px` 三个宽度下，激活模式前后 `.flex-nowrap` 主操作行按钮列表完全一致且不含 `<select>`。
   - 因此，方案采用**双策略保证零回归**：
     - `<= 540px`（紧凑/超紧凑栏）：继续复用现有 `+` 更多操作菜单中的「科研模式」入口（但把里面每一项也补上简短 `summary` 说明，不再只有命令和名字）；
     - `> 540px`（宽栏 / 独立浮动窗口）：在底部输入框下方状态行或宽栏工具条中提供一个独立的「科研模式」弹出选择按钮（点击弹出与 `/` 菜单同源的模式选择列表），不再依赖隐蔽的盲打 `/`。

### 2.5 自定义科研模式设置页同步（轻量增量）

在 `src/features/reader/readerPreferencesContent.tsx:2610-2658` 的自定义科研模式编辑器中：
- 保留现有 `id`、`command`、`label`、`summary`、`promptDelta` 主字段；
- 在每个自定义技能卡片下方提供可折叠的「交互与引导设置（可选）」：
  - `inputPolicy` 下拉（`可直接运行（输入可选）` / `需输入素材`）；
  - `inputPlaceholder`（输入框提示语）；
  - `defaultPrompt`（留空运行时的默认问题句）。
- JSON / YAML 导入导出自动透传并校验新增可选字段，老文件导入无任何破坏。

---

## 3. 补充缺陷（B1）：问答 Markdown 公式渲染报红（`\tag{1}` 报错与列表内块级公式退化）

### 3.1 现象与现网管线精确复现

在侧边栏问答回复中，当二级嵌套列表里出现带 `\tag{1}` 的公式（如截图中的 `1. 单旋翼的噪声分量` → `• 宽频噪声：用 Gill–Lee 半经验模型，其 1/3 倍频程声压级为 [8]` 下一行的 `\mathrm{SPL}_{1/3}=\frac{f_1\Delta^{0.6}}{(\Delta+f_2)^{f_3}+(C_T\Delta)^{f_4}}\tag{1}`）时，公式未按块级居中排版，而是**左对齐并整段渲染为红色原始 LaTeX 源码**（KaTeX `katex-error` 回退样式）。

使用仓库当前真实依赖（`ReactMarkdown` + `remarkGfm` + `remarkMath` + `remarkFixGluedLatex` + `remarkPreprocessKatex` + `rehypeKatex` + `normalizeMarkdownMath`）执行最小复现，得到精确报错与 AST 现场：

- **实际 KaTeX 错误**：`ParseError: KaTeX parse error: \tag works only in display equations`；
- **实际 AST 状态（复现关键证据）**：
  ```text
  node.type      = "inlineMath"
  node.value     = "\mathrm{SPL}_{1/3}=... \quad (1)"        // remarkPreprocessKatex 已改写
  data.hChildren = [{ type: "text", value: "...\tag{1}" }]   // 仍是未修改的原始文本！
  ```
- **复现矩阵结论**：
  - 嵌套列表下缩进 4–5 空格的单行 `$$...\tag{1}$$` → **必现红色报错**（`inlineMath` + `hChildren` 未同步）；
  - 正文同行 `$$...\tag{1}$$` 或行内 `$...\tag{1}$` → **必现红色报错**（`inlineMath` + `hChildren` 未同步）；
  - 缩进 2–3 空格的单行 `$$...\tag{1}$$` → 虽不报红，但 `normalizeMarkdownMath` 丢掉了前导缩进，直接把 `<span class="katex-display">` 踢出 `<ul>/<ol>` 列表之外，打断原列表层级；
  - 另已核查 `src/features/reader/readerQaCitations.ts`（`transformOutsideCodeAndMath`），引用链接注入正确跳过了 `$$...$$` 与 `$...$`，不是诱因。

### 3.2 双重根因与全仓波及范围

1. **根因 A（核心全局 Bug — 波及全仓 3 处 Markdown+KaTeX 渲染链路）**
   - `remark-math`（底层 `mdast-util-math`）在 **parse 阶段** 就已经把原始公式文本写入了 `node.data.hChildren`：
     - `inlineMath`：`node.data.hChildren = [{ type: 'text', value: raw }]`
     - `math`：`node.data.hChildren = [{ type: 'element', tagName: 'code', properties: { className: ['language-math', 'math-display'] }, children: [{ type: 'text', value: raw }] }]`
   - 当 `react-markdown` 内部的 `remark-rehype`（`mdast-util-to-hast`）将 MDAST 转为 HAST 交给 `rehype-katex` 时，**只要 `node.data.hChildren` 存在，就会直接使用 `hChildren` 而完全忽略 `node.value`**。
   - 然而 `remarkPreprocessKatex`（`src/utils/katexConfig.ts:697-716`）与 `remarkFixGluedLatex`（`src/utils/markdown.ts:1488-1506`）**只改写了 `node.value`，未同步更新 `node.data.hChildren`**。
   - **直接后果**：
     - 尽管 `katexConfig.ts:355-357` 早已写好了行内模式 `\tag{...}` 安全降级逻辑（`normalizeTagPlacement` 将行内 `\tag{1}` 转为 `\quad (1)`），但在生产管线里被 `rehype-katex` **完全无视**；
     - 同样失效的还有 `remarkPreprocessKatex` 中的 `\begin{eqnarray}` 转 `aligned`、旧字体 `\rm/\bf/\it`、重复上下标、`\left/\right` 补全、`repairSuspiciousLatex`，以及 `remarkFixGluedLatex` 对已有 `$...$` / `$$...$$` 的粘连控制序列修复；
     - **波及全部 3 处生产渲染组件**：`src/features/reader/assistantSidebarPrimitives.tsx:239-240`（侧边栏问答 / AI 概览 / 划词翻译）、`src/features/blocks/blockViewerContent.tsx:404-405`（阅读器结构块渲染）、`src/features/blocks/BlockReparseModal.tsx:274-275, 326-327`（块重析对比弹窗）。
   - **为何既有测试未捕获**：`tests/katexConfig.test.ts:202-217` 与 `tests/markdownGluedLatex.test.ts:99-119` 均手工构造了**不含 `data.hChildren`** 的极简 mock AST 节点，仅断言了 `node.value`，未走真实的 `remark-math` + `rehype-katex` 渲染闭环。

2. **根因 B（触发列表内块级公式降级为 `inlineMath` + 附带列表打断瑕疵）**
   - 嵌套列表项内的公式行前导缩进通常为 4–6 空格（如 `1. ` 占 3 格 + `- ` 占 2 格 = 5 格）。
   - `normalizeMarkdownMath`（`src/utils/markdown.ts:1696`）存在一刀切早退：
     ```ts
     if (/^(?: {4}|\t)/.test(line)) { output.push(line); continue; }
     ```
     原本意在跳过顶层 4 空格缩进代码块，但未区分列表项内部的缩进续行，导致嵌套列表中的独立单行 `$$...$$` 直接跳过块级展开，原样送给 `remark-math`；而在 `remark-math` 中，紧贴段落文本下一行的单行 `$$...$$` 会被解析为 **`inlineMath`**（而非 `math` 块级公式），从而把本该居中显示的公式强行压进 `displayMode: false`。
   - 此外，`src/utils/markdown.ts:1744-1746` 在把 2–3 空格缩进的单行 `$$...$$` 拆成三行块级围栏时，**丢弃了原行前导缩进**（直接 `output.push('$$')` 顶格输出），导致公式脱离当前 `<li>` 并提前闭合外层列表。

### 3.3 修复方案（三层加固）

1. **修复 1：同步更新 `remark-math` AST 节点的 `data.hChildren`（根治全仓失效）**
   - 抽取统一辅助函数 `syncRemarkMathNodeValue(node, nextValue)`（可在 `src/utils/katexConfig.ts` 与 `src/utils/markdown.ts` 复用或由共享 helper 导出）：
     - 设置 `node.value = nextValue`；
     - 若 `node.data?.hChildren` 为数组，递归/定向更新其中的文本叶子节点：
       - `inlineMath`：将 `hChildren` 同步为 `[{ type: 'text', value: nextValue }]`；
       - `math`：保留外层 `code.language-math.math-display` element 结构，将其 `children` 同步为 `[{ type: 'text', value: nextValue }]`（若无外层 element 则直接更新文本节点）。
   - 同时接入 `remarkFixGluedLatex`（`src/utils/markdown.ts:1494-1496`）与 `remarkPreprocessKatex`（`src/utils/katexConfig.ts:703-707`）。
   - **效果**：即使 LLM 输出行内 `$...\tag{1}$` 或正文同行 `$$...\tag{1}$$`，`normalizeTagPlacement(latex, false)` 也会真正生效并安全渲染为 `\quad (1)`，彻底消除红色 KaTeX 报错；同时全仓 3 处 `ReactMarkdown` 的全部 KaTeX 预处理与粘连命令修复恢复生效。

2. **修复 2：`normalizeMarkdownMath` 感知列表缩进并在展开 `$$` 时保留前导缩进（`src/utils/markdown.ts`）**
   - 在 `normalizeMarkdownMath` 逐行扫描中维护轻量级活动列表内容缩进栈（记录每个嵌套列表项的标记后正文起始列宽，例如 `1. ` → `3`、`   - ` → `5`；遇到更浅缩进的非空行时弹栈，遇到顶层非列表非空行时清栈，空行本身不立即清栈、待下一非空行缩进决定是否仍在列表内）。
   - 将第 1696 行的缩进代码块跳过判定从无条件 `/^(?: {4}|\t)/` 细化为：
     - 仅当「行缩进宽度 - 当前活动列表正文缩进 `>= 4`」且「非紧随无空行段落续行」时，才按缩进代码块原样放行；
     - 顶层空行后的 4 空格代码块（如 `普通段落。\n\n    $$x = 1$$`）依然保持 `<pre><code>`，满足 CommonMark 与既有测试契约。
   - 在展开独立行单行 `$$...$$`（`1736-1752`）及多行 `$$` 围栏（`1754-1756`、`1652-1654`）时，提取并保留原行前导空白 `leadingIndent`（对列表内 `     $$...$$` 输出 `     $$\n     <expr>\n     $$`），确保：
     - `remark-math` 将其正确解析为 `math`（`displayMode: true`），居中渲染并保留原生右对齐 `\tag{1}`；
     - 公式与后续 `其中 ...` 仍完整留在原嵌套 `<li>` 内部，不打断 `<ol>/<ul>` 层级。

3. **修复 3：补齐真实 `ReactMarkdown + remark-math + rehype-katex` 端到端回归测试**
   - 在 `tests/katexConfig.test.ts` 与 `tests/markdownGluedLatex.test.ts` 新增**经过真实 `ReactMarkdown` + `remarkMath` + `remarkFixGluedLatex` + `remarkPreprocessKatex` + `rehypeKatex`** 的端到端断言（不再仅测手写 mock 树）：
     - 嵌套列表（`1.` + `   -` + 5 空格缩进）单行 `$$...\tag{1}$$`：无 `katex-error`、存在 `katex-display`、公式仍位于嵌套 `<li>` 内且 `<li>` 结构未被拆裂；
     - 2–3 空格缩进列表内单行 `$$...\tag{1}$$`：无 `katex-error`、存在 `katex-display`、不提前闭合列表；
     - 正文同行 `$$...\tag{1}$$` 与行内 `$...\tag{1}$`：无 `katex-error`，`\tag{1}` 被安全降级渲染；
     - 行内/块级粘连命令（如 `$\pir^2$`）经真实 `ReactMarkdown` 管线输出正确的 `\pi r^2` 而非 `\pir` 报错；
     - 顶层空行后 4 空格缩进代码块 `    $$x = 1$$` 仍渲染为 `<pre><code>`，不被误转为公式。

---

## 4. 涉及文件清单与改动边界

| 文件 | 变更类型 | 核心内容 |
| :--- | :--- | :--- |
| `src/utils/katexConfig.ts` | 修改（B1） | `remarkPreprocessKatex` 修改 `node.value` 时同步更新 `node.data.hChildren` |
| `src/utils/markdown.ts` | 修改（B1） | `remarkFixGluedLatex` 同步更新 `node.data.hChildren`；`normalizeMarkdownMath` 增加列表内容缩进感知并在展开 `$$` 时保留前导缩进 |
| `src/shared/qaResearchSkills.cjs`、`src/shared/qaResearchSkills.cjs.d.ts` | 修改（P1–P4） | 6 个内置模式补全 `summary`/`summaryEn`/`inputPolicy`/`inputPlaceholder`/`defaultPrompt`/`starterPrompts`；校验器支持并清洗新增可选字段；同步 `.cjs.d.ts` 类型声明 |
| `src/types/reader.ts` | 修改（P1–P4） | 扩展 `QaResearchSkill` 与新增 `QaResearchSkillStarterPrompt` 接口 |
| `src/features/reader/readerQaCommands.ts` | 修改（P3） | `filterQaResearchSkills` 增加 `summary`/`summaryEn` 关键词检索 |
| `src/features/reader/hooks/useQaStreaming.ts` | 修改（P1, P4） | 空输入回退改用 `turnSkill.defaultPrompt`（按语言）并校验 `required` 模式无输入时的友好提示 |
| `src/features/reader/chat/QaComposerBar.tsx` | 修改（P1–P3, P5） | 放开 `optional` 模式空输入提交；动态 `placeholder` 与发送/运行按钮文案；斜杠菜单与 `+` 菜单补用途与输入徽标；宽栏模式选择入口 |
| `src/features/reader/chat/QaResearchModeBar.tsx` | 修改（P2, P6） | 补一句话说明、推荐多轮一键切换芯片、`selected` 0 篇提示、输入框为空时展示 2 个可点选示例芯片 |
| `src/features/reader/assistantSidebarChat.tsx` | 修改（P5） | 空会话欢迎页接入科研模式可视化入口与明确引导文案 |
| `src/features/reader/readerPreferencesContent.tsx` | 修改（Phase 2） | 自定义科研模式表单可选折叠区透出 `inputPolicy` / `inputPlaceholder` / `defaultPrompt` |
| `tests/katexConfig.test.ts`、`tests/markdownGluedLatex.test.ts`、`tests/cleaningRegexAudit.test.ts` | 修改（B1） | 新增真实 `ReactMarkdown + remark-math + rehype-katex` 端到端测试与嵌套列表公式缩进回归测试 |
| `tests/qaResearchSkills.test.ts` | 修改（P1–P4） | 校验 6 个模式新元数据完整性、自定义技能新字段安全校验与老 JSON/YAML 向后兼容 |
| `tests/qaComposerBarResearch.test.ts`、`tests/support/qaResearchUiFixture.tsx` | 修改（P1–P6） | 补充空发门控、动态占位符、示例芯片填充、宽栏入口、推荐多轮提示及窄栏布局回归测试 |
| `docs/architecture/sidebar-qa-flow.md`、`docs/USER_MANUAL.zh-CN.md` | 修改（Phase 3） | 同步更新科研模式输入分层、空发直跑与默认检索词说明 |

### 明确不改动（守住边界）

- **不修改** `src/shared/qaPromptSystem.cjs` 与 `electron/backend/prompts/qaPrompt.cjs` 的 L1 > L2 > L3 规则内容与 16 组普通问答 SHA-256 基线；
- **不修改** SQLite `qa_sessions` / `qa_messages` 表结构与 MCP `get_qa_session` 返回契约；
- **不修改** 6 个内置模式的 `id`、`command`、`version`（保持 `'1.0.0'`）、`allowedScopes`、`noteExportPageKind`；
- **不删除** 现有 5 个用户可编辑的快捷模板（`/methods`、`/limitations`、`/derive`、`/compare`、`/critique`）。

---

## 5. 分阶段实施路线（Task Board）

| 阶段 | 任务 | 目标产出 | 状态 |
| :--- | :--- | :--- | :--- |
| **Phase 0：高危公式渲染缺陷修复（B1）** | T0. 修复 `remarkPreprocessKatex` 与 `remarkFixGluedLatex` 未同步 `node.data.hChildren` 的全局 bug，改造 `normalizeMarkdownMath` 支持嵌套列表内缩进 `$$...$$` 展开与缩进保留，补齐真实管线端到端单测 | 截图中 `\tag{1}` 红色报错彻底消除、嵌套列表块级公式居中渲染且不破坏列表、全仓 3 处 `ReactMarkdown` 预处理恢复生效 | 已完成 |
| **Phase 1：科研模式元数据与直跑核心** | T1. 扩展 `qaResearchSkills.cjs`（含 `.cjs.d.ts`）与 `src/types/reader.ts`，补齐 6 模式引导元数据与可选字段校验 | 数据契约完备、16 组基线与安全单测全绿 | 已完成 |
| | T2. 改造 `useQaStreaming.ts` 空输入回退为 `defaultPrompt`，补充 `required` 模式空提交保护 | 留空直跑具备高质量 Round-0 检索锚点 | 已完成 |
| | T3. 改造 `QaComposerBar.tsx` 与 `QaResearchModeBar.tsx`：空发门控、动态 placeholder、模式说明、2 个快捷示例芯片、推荐多轮一键切换、斜杠菜单双行说明 | 激活模式后“怎么用、能不能直接发”一眼明了，同时满足 800 行拆分门禁 | 已完成 |
| **Phase 2：入口整合与设置透出** | T4. 升级 `assistantSidebarChat.tsx` 空会话页入口，并补齐宽栏（`>540px`）科研模式选择入口（严守窄栏契约） | 首次打开与宽屏/浮窗都能直观找到并用起科研模式 | 已完成 |
| | T5. 在 `readerPreferencesContent.tsx` 自定义科研模式表单补充可选引导字段折叠区 | 自定义技能与内置模式获得一致的引导能力 | 已完成 |
| **Phase 3：验证与文档收口** | T6. 扩展单元测试并执行全量门禁（含 UI 对比度/Token/窄栏回归） | 自动化全量门禁全绿（桌面实机视觉待最终抽检） | 已完成 |
| | T7. 同步 `docs/architecture/sidebar-qa-flow.md` 与 `docs/USER_MANUAL.zh-CN.md` | 架构文档与用户手册口径一致 | 已完成 |

---

## 6. 验收标准与验证门禁

### 6.1 功能与交互验收标准

1. **公式渲染零报红（B1）**：侧边栏问答中，二级嵌套列表（缩进 2–6 空格）里的单行/多行 `$$...\tag{1}$$` 正确居中渲染为块级公式并保留 `(1)` 编号且不拆裂列表；同行 `$$...\tag{1}$$` 与行内 `$...\tag{1}$` 安全降级无 `katex-error`；顶层空行后 4 空格代码块仍保持 `<pre><code>`。
2. **零输入一键直跑**：激活 `/card`、`/xray`、`/audit` 后，输入框留空状态下发送按钮立即亮起，直接按 `Enter` 或点击发送即可发起请求；用户消息展示该模式对应的自然语言 `defaultPrompt`，不再发送 `请执行白板深度精读。`。
3. **素材型模式防呆**：激活 `/idea` 或 `/polish` 后，输入框为空时发送按钮保持禁用，输入框占位符明确说明需要输入想法或草稿；点击示例芯片能自动填入带 `【...】` 填空骨架的提示词并聚焦到输入框。
4. **单步与两步操作均流畅**：输入 `/card` 按 `Enter` 选中模式 → 再按 `Enter` 直接开跑；输入 `/xray 重点分析公式(3)` 按 `Enter` 一次性带聚焦点发出。
5. **范围与检索模式无死角**：在 `current` 范围选 `/synthesize` 时，空发被安全拦截并高亮「切换至选定文献」按钮；在 `selected` 且未勾文献时有明确提示；在单轮模式下选推荐多轮的模式时可见一键「切至多轮」提示。
6. **全宽度适配无回归**：`360px`、`408px`、`540px` 窄栏下主操作行不新增按钮、状态条与示例芯片自动换行无水平溢出；`>540px` 宽栏及独立浮动窗口无需盲打 `/` 即可点击切换科研模式；明/暗主题下对比度符合 WCAG AA。
7. **中英文与向后兼容**：切换中/英文界面语言，所有模式说明、占位符、示例芯片与默认任务句均正确本地化；旧版不含新增字段的自定义技能 JSON/YAML 可正常导入、运行与导出。

### 6.2 自动化门禁清单

实施完成后按仓库规范执行：
- `npm run lint`（`--max-warnings 0`）
- `npm run build`
- `node --test tests/katexConfig.test.ts tests/markdownGluedLatex.test.ts tests/cleaningRegexAudit.test.ts tests/markdownProsePreservation.test.ts tests/markdownTableMath.test.ts`
- `node --test tests/qaResearchSkills.test.ts tests/qaComposerBarResearch.test.ts tests/readerQaBridge.test.mjs tests/qaResearchPersistence.test.mjs`
- `node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs`
- `npm test`
- `git diff --check`
- 若需桌面实机复验，使用独立临时 `--user-data-dir`，不触碰 `%APPDATA%\PaperQuay`。

---

## 7. 已确认的 3 个体验决策点与实际验收记录

经用户确认，全部采用推荐方案（**A / A / A**）实施落地：
1. 示例芯片点击统一先填入输入框并自动聚焦（含 `【...】` 或英文 `[...]` 占位段时自动选中首个占位段方便直接改写）；
2. 空会话欢迎页主区展示科研模式卡片网格，旧快捷模板收拢到次级胶囊行并完整保留 `/` 菜单与设置项；
3. 激活推荐 `adaptive` 多轮模式但当前为单轮时，在状态条展示「当前为单轮 · 切至多轮」一键按钮，不静默修改开关。

### 实际验证记录（2026-12-15）
- `npm run lint`（`--max-warnings 0`）：**通过（0 错误，0 警告）**
- `npm run build`（`preload:bundle` + 6 个 `tsconfig` 全量 `typecheck` + `vite build`）：**通过**
- `npm test`（`node --test "tests/*.test.ts" "tests/*.test.mjs"`）：**2,349 通过，0 失败，12 跳过**（含新增的真实 `ReactMarkdown + remark-math + rehype-katex` 公式端到端测试、科研模式直跑/引导/宽窄栏单测、`batch6AssistantChatSplitF1` 800 行模块上限检查、`uiContrast` / `uiDesignTokens` / `windowMinWidth` 检查）
- `git diff --check`：**通过（无空白/冲突标记）**
- 桌面端实机 UI 视觉抽检：待需要时在隔离 `--user-data-dir` 下执行。
