# 译版 PDF 已设语言仍显示“语言待确认”修复计划

核查版本为 PaperQuay 0.13.3，仓库基线为 `ef9b66f`。在 Windows 本地打包版 `release/win-unpacked` 上，用独立用户目录、测试数据库和两份合成 PDF 复现。本轮交付为调查与实施计划。

## 1. 截图对应的故障

**在阅读器里编辑原文 PDF 表单，再去文库把译版语言设为 `zh-CN`，回到同一标签页仍会看到“译版 · 语言待确认”。** 这条路径保留了正确的数据库记录。旧通知晚到、旧接口覆盖语言也能产生相同文字。截图只包含阅读器下拉项，具体是哪一条路径仍需结合该附件的保存方式和读回值判断。

| 在隔离文库中执行的操作 | 同一译版附件的读回值 | 阅读器或文件的实际结果 |
| --- | --- | --- |
| 打开原文，通过文库译版行的“更改语言或版式”把 `und` 改成 `zh-CN`，预览并确认 | 事务回执、附件表和已有绑定都为 `zh-CN` | 普通标签页显示“译版 · zh-CN · Sample_und.pdf” |
| 先在原文 PDF 的表单里输入文字，再执行同一次语言修改，返回阅读器 | 数据库为 `zh-CN`，文库附件行显示“中文（中国）” | 表单文字仍在，下拉项却是“译版 · 语言待确认 · Sample_und.pdf”。用同一隔离文库重新启动，显示恢复为 `zh-CN` |
| 正常保存后，在打包版渲染进程重放保存前的文献更新通知，模拟异步旧结果晚到 | 数据库仍为 `zh-CN`，新旧快照的 `sourceRevision` 都为 0 | 标签从 `zh-CN` 退回“语言待确认”。再送入新快照即恢复 |
| 对已有 `zh-CN` 的译版调用兼容接口 `library_add_attachment`，以相同文件和同一 `replaceAttachmentId` 替换，省略 `language` | 返回值变为 `und`，关闭并重开数据库后，附件表和绑定表均为 `und` | 此时“待确认”反映的是已被覆盖的持久化值 |

下拉项的前半段来自附件元数据。工作区把 `attachments.language` 拼入角色字符串，阅读器把空值、`und`、`unknown`、`undefined` 显示为“语言待确认”。后半段来自文件名。默认译版模板是 `{originalStem}_{language}`，命名时语言为空会使用 `und`。**同一份 `Sample_und.pdf` 实测能显示已知语言或待确认，两者应独立核对。** 核对一条用户记录时，以同一 `paperId + attachmentId` 的文库详情、读回值和当前下拉项为准。题录的“论文语言”和全局“翻译目标语言”各有独立用途。[工作区映射](../../src/features/reader/readerShared.ts#L1387) · [标签生成](../../src/features/reader/documentReaderPdfOptions.ts#L23) · [下拉项渲染](../../src/features/reader/readerWorkspaceHeader.tsx#L185) · [文件命名](../../electron/shared/pdfNamingEngine.cjs#L915)

## 2. 根因与优先修复项

| 优先级 | 根因 | 拟修改行为 |
| --- | --- | --- |
| P0 · 防止已确认值丢失 | 兼容替换入口把省略的 `language` 默认成 `und`，随后用 `language !== undefined` 判断调用方是否指定了语言。同内容替换因此进入覆盖分支。[默认参数与字段处理](../../electron/backend/translatedPdfAttachments.cjs#L158) · [同内容替换](../../electron/backend/translatedPdfAttachments.cjs#L225) | 在应用新增附件的默认值前区分“省略字段、显式清除、指定标签”。同一附件原样替换且省略语言时保留已有值。对已丢失的历史值仅提供按附件确认的入口，恢复语言需要独立依据。 |
| P1 · 已编辑标签页读旧值 | PDF 编辑保护首次检测到修改就保存整个 `WorkspaceItem`。之后 `pinnedEditor ?? requested` 把旧对象交给阅读会话，连其他附件的 `pdfVariants` 也被冻结。本次实测编辑的是原文表单，过期的是译版标签。[编辑保护](../../src/features/reader/hooks/useReaderAnnotationGuard.ts#L18) · [会话选取](../../src/features/reader/DocumentReaderTab.tsx#L89) | 保持当前编辑器及其附件身份，按附件 ID 合入最新展示元数据。仅语言或版式改变时更新标签并保留页面、缩放、对照状态及未保存输入。遇到实际换件、解绑或来源代次变化时沿用既有切换确认。 |
| P1 · 迟到的快照覆盖新值 | 阅读器只拦截较旧的 `sourceRevision`。改语言会推进文献 `updatedAt`，主原文代次可以不变。外部写入后的异步回读也可发出同类通知。文库事件处理按到达次序记录版本。[阅读器事件与异步回读](../../src/features/reader/Reader.tsx#L1386) · [文库事件](../../src/features/literature/hooks/useLibraryCatalog.ts#L1156) | 文库、阅读器和按 ID 打开的缓存共用新旧判断。在同一来源代次内比较已接受的 `paper.updatedAt`，在实际合并时读取最新状态。旧格式缺少版本时按 ID 回读并校验请求次序。改名通知中的路径映射仍须按操作处理。 |

## 3. 同类问题排查

| 问题 | 证据与影响 | 修复要点 |
| --- | --- | --- |
| 当前版本误标为“批注版 PDF” | 打包版选中 `zh-CN` 译版时，下拉项正确，文档信息却显示“PDF 版本: 批注版 PDF”。调用方漏传解析函数已经支持的角色或登记附件列表，其他原文版本和补充材料也会进入同一回退分支。[调用](../../src/features/reader/hooks/useReaderDocument.ts#L626) · [回退条件](../../src/features/reader/documentReaderPdfOptions.ts#L127) | 当前标签、下拉项和文档信息使用同一已选附件。保留独立 PDF、远程来源和未登记批注副本自己的回退规则。 |
| 多个附件共用路径时显示第一条的语言 | 纯函数样本里，两个译版 ID 指向同一路径，第一条为 `und`、第二条为 `zh-CN`，下拉仅剩“语言待确认”。构建选项按路径去重，选择时也按路径取第一个 ID。[选项去重](../../src/features/reader/documentReaderPdfOptions.ts#L195) · [选择附件](../../src/features/reader/hooks/useReaderAttachment.ts#L27) | 原生文库按附件 ID 生成选项、选中和切换。缺少 ID 的旧记录和独立文件继续按规范化路径匹配。 |
| 不同入口对语言和版式的展示不一致 | 对照栏优先使用文件名，右栏标题也只显示角色和文件名。概览和定位菜单可直接显示 `und`，批量弹窗判断历史未知值时未去首尾空格。详情快捷入口在多译版文献中默认指向首选译版，附件行入口才绑定具体行。[对照栏](../../src/features/reader/ReaderWorkspace.tsx#L363) · [概览](../../src/features/reader/overview/OverviewFilesCard.tsx#L29) · [定位菜单](../../src/features/literature/usePaperFileLocationMenu.tsx#L174) · [批量弹窗](../../src/features/literature/components/TranslatedPdfLanguageBatchDialog.tsx#L23) · [快捷入口](../../src/features/literature/components/LiteraturePaperDetails.tsx#L595) | 统一中英文标签的已知、待确认及版式规则，保留完整文件名提示。多译版时在编辑前显示目标文件名和版式，允许选择目标附件。 |
| 单篇修改漏掉文件名同步 | 打包版开启 `auto` 后，单篇改为 `zh-CN`，磁盘名仍为 `Sample_und.pdf`，命名预览显示 1 项可改。对同一附件批量改为 `fr`，文件名随即变成 `…_fr.pdf`，阅读器也跟随了新路径。现用单篇入口只刷新文献，批量入口还调用命名同步。[单篇保存](../../src/features/literature/components/PaperAttachments.tsx#L210) · [批量保存](../../src/features/literature/hooks/useBatchOperations.ts#L474) · [已有同步策略](../../src/features/literature/dialogs/PdfFilenameNormalizeDialog.tsx#L853) | 单篇和批量在实际改动语言并成功提交后调用同一同步入口，每篇只触发一次。分别遵守 `off / prompt / auto` 及受管文件的现有条件，标签在元数据提交后即可刷新。 |
| 单篇与批量接受不同的冲突结果 | 隔离库内两份标准译版分别为 `fr`、`ja`。把前者改为 `ja`，单篇预览返回 `TRANSLATION_CONFLICT`，批量接口却成功写成两个 `ja + standard`。另外，单篇清空输入会提交 `und`，批量“清除语言”提交 `null`。[单篇冲突规则](../../electron/backend/originalPdfAttachments.cjs#L168) · [批量事务](../../electron/backend/libraryDatabaseStore.cjs#L3665) · [单篇空值](../../src/features/literature/components/AttachmentChangeDialog.tsx#L151) | 共用语言、版式和冲突比较规则。批量按每篇文献的最终组合校验，发生冲突时整批回滚。保留原始 `expectedLanguage` 的并发检查，包括空串与 `null` 的差别。 |
| 重复附加反馈容易误判 | 普通附加同内容、同版式 PDF 时，确认框选 `zh-CN` 后，旧附件仍为 `und`，符合去重约定。另一个样本添加了内容不同的第二份译版，后端已新增 ID，阅读器因为返回集合中还有旧 ID，仍然判为“已存在”。[后端去重结果](../../electron/backend/translatedPdfAttachments.cjs#L219) · [阅读器判重](../../src/features/reader/Reader.tsx#L1363) | 将本次操作的新增或重复结果及目标 ID 传给界面，保持已有调用方的数据契约。真正重复时提供“设置这份译版的语言”，由用户确认修改。 |

## 4. 实施顺序

1. **补上三个失败用例。** 用现有阅读器和附件测试覆盖“原文有表单编辑 → 修改译版语言 → 返回原标签页”、新通知先于旧通知、同文件替换省略语言。端到端用例按同一附件 ID 对照数据库读回值与实际渲染的选项。
2. **修正写入和预览。** 修复兼容替换的默认参数。显式清除存 `null`，编辑时省略字段保留原值，新附加沿用其接口的兼容默认值。生命周期解析器目前用 `request.language ?? item.language` 回退，需能区分省略与清除，冲突比较也须支持空值。单篇、批量和兼容接口共用语言及版式比较规则，将 `default` 版式按 `standard` 比较。读取历史未知值时统一展示。只有用户明确保存才改写所选记录，并同步已有 `pdf_attachment_bindings.language`。预览中列出所选文件及语言、版式的修改前后值。[生命周期语言解析](../../electron/backend/originalPdfAttachments.cjs#L52) · [单篇预览](../../src/features/literature/components/AttachmentImpact.tsx#L68) · [绑定同步](../../electron/backend/libraryDatabaseStore.cjs#L3674)
3. **修正阅读器数据流。** 给原生附件投影保留结构化的 `attachmentId`、角色、语言、版式和文件名。下拉项、当前版本、单栏、对照右栏与概览从同一投影生成文案。兼容历史记录中的 `Translated · xx` 字符串。热更新比较纳入新字段，只有文件身份或路径确实变化时才切换 PDF 源；语言编辑期间保持编辑器实例。[类型定义](../../src/types/reader.ts#L1345) · [热更新比较](../../src/features/reader/readerPdfPathSync.ts#L128) · [当前源更新](../../src/features/reader/hooks/useReaderDocument.ts#L264)
4. **接通各入口并收尾。** 在当前使用的附件行和状态栏动作接入命名同步，统一文件定位和批量预览文案，修正重复附加的反馈。现有预览、确认、改名路径映射和撤销继续作为文件操作入口。[既有语言方案](2026-11-12-translated-pdf-language-metadata-plan.md) · [既有命名方案](2026-12-16-pdf-filename-normalization-plan.md)

## 5. 验收

| 场景 | 通过条件 |
| --- | --- |
| 单篇与批量分别执行“设置 → 修改 → 清除”，切换前后台标签并重启 | 同一附件的详情、下拉、文档信息、对照和概览一致。分别用 `zh-CN`、`pt-BR`、`null` 验证。历史空白和大小写不同的未知占位均显示待确认，文件名中的语言字样不参与判定。 |
| 编辑中的原文，或正在阅读第 N 页的译版 | 语言即时刷新，未保存文字、活动附件 ID、页码、缩放、滚动位置及对照开关保持。只改语言时 PDF 加载次数不增加。实际换件仍触发编辑保护。 |
| 保存后收到旧事件、异步回读乱序，或先清除再收到旧的已知值 | 新的设置和显式清除都不会被旧值覆盖。冷启动从数据库重建后结果一致。 |
| 两种语言、标准与双栏译版共存，或两条旧记录共用同一路径 | 能按 ID 打开、编辑和定位目标，精确显示角色及语言。普通附加相同内容返回重复，添加新内容返回成功。 |
| 同文件兼容替换、批量组合冲突、预览后另一次修改 | 省略语言保留旧值，显式清除能读回 `null`。同语言不同版式可共存。校验同版式冲突与并发修改时整批回滚，并比对文件内容、附件 ID 和主原文代次。 |
| 受管文件分别使用 `off / prompt / auto`，另测外链 | 关闭时仅标签更新，提示模式确认后改名，自动模式按预览改名。单篇和批量行为一致，改名后仍指向原附件，外链遵守既有跳过规则。 |

本轮基线运行了 `documentReaderPdfOptions`、`readerAttachmentLifecycle`、`pdfRenameReaderSync`、`libraryTranslatedPdfAttachments`、`pdfAttachmentDialog`、`pdfAttachmentDetails`、`pdfNamingEngine` 七组现有测试，**38 通过，0 失败，0 跳过**。现有标签用例直接传入准备好的角色，新增回归需覆盖实际保存入口、通知和已挂载的阅读器。[现有标签用例](../../tests/documentReaderPdfOptions.test.ts#L152) · [现有事务用例](../../tests/libraryTranslatedPdfAttachments.test.ts#L317)

实施后运行 `npm run lint`、`npm run build`、`npm test`、`git diff --check` 及仓库针对 UI 的对比度、布局和无障碍检查。在带独立 `--user-data-dir` 的 Windows 打包版重复上表操作，并记录同一附件的保存结果、重启读回值与中英文界面文案。

## 6. 实施与验收记录（2026-12-29）

Windows x64 验证包位于 `release/translated-pdf-language-consistency/win-unpacked/`，版本为 0.13.3。其 `resources/app.asar` 的 SHA-256 为 `b28b300a323f6325dca9ff20adff845fc1da31239e32a62669e23f76bf2ad21f`。打包检查通过，包内 294 个前端构建、Electron 和共享运行时文件与工作区逐字节一致。

下表以隔离文库中的 `paper_my8nah6q_b0247cb2` 和译版附件 `att_my8nah8y_14a2d7d6` 为读回样本。单篇、批量、阅读器和重复附加反馈均通过实际界面操作。兼容替换、冲突和并发夹具通过打包应用的 IPC 执行。测试使用合成 PDF、独立 SQLite 和独立 Electron 用户目录。

| 场景 | 实测结果 |
| --- | --- |
| 编辑原文表单，在文库确认译版语言 | 原输入节点与文字保留，阅读器显示 `译版 · zh-CN · 单栏译文 · nodate_Unknown_Original_zh-CN.pdf`。切换英文并重启，同一 ID 读回 `zh-CN`，显示 `Translated · zh-CN · Single column · nodate_Unknown_Original_zh-CN.pdf`。 |
| 当前译版阅读到第 2 页 | 在后台改语言后点击原标签返回。活动 ID、第 2 页、150% 缩放、滚动偏移 1793.333374 和对照开关保持。PDF.js 的 `GetDocRequest` 计数为 1 → 1。挂载测试还核对了对照开启时两栏各自的加载计数。 |
| 单篇与批量设置、修改和清除 | 验证了 `zh-CN`、`pt-BR` 和 SQL `NULL`。清除后重启，附件表和绑定表均为 `NULL`，旧的已知语言通知未覆盖清除结果。随后保存 `fr` 并重启，两表均读回 `fr`。文档信息、对照栏和概览按选中的附件显示语言。 |
| 按 ID 区分译版 | 合成两条共用磁盘路径和文件名的历史记录，重启后能分别选中。原始值 ` UnKnOwN ` 显示为 `Language pending`。相同文件大小、相同语言的标准版和双栏版可共存。 |
| 附加、替换和冲突 | 同文件替换省略语言保留 `zh-CN`，显式清除读回 `NULL`。新增内容得到新 ID。普通重复附加保留原语言，确认“设置这份译版的语言”后原 ID 从 `de` 更新为 `pt-BR`。批量同版式冲突与预览过期均整批回滚，主原文代次保持 0。 |
| 文件命名 | 单篇和批量均验证了 `off / prompt / auto`。关闭同步时，清除后文件名仍含 `zh-CN`，标签已显示 `Language pending`。提示模式确认后改名，自动模式随语言更新文件名。外链改语言后仍保留原路径和文件内容。 |

最终打包版端到端复跑共 **96 项记录比对，全部通过**。在文献 `paper_my8neesw_b6494299`、附件 `att_my8neet6_45d8be4e` 上，两次真实 IPC 回读依次取得 `pt-BR` 和 `null`。测试控制通知按 `null → pt-BR` 投递，已挂载阅读器仍显示 `Translated · Language pending · Single column · nodate_Unknown_Original_zh-CN.pdf`，两张表均读回 `NULL`。另用 IPC 将语言写成 `it` 后，仅发送带 `paperId` 的通知，原标签页按 ID 回读并显示 `it`。同一路径恢复空值并通过冷启动复核。挂载测试另行控制了同一 ID 的两个回读请求逆序返回。

在仓库根目录使用 Node 24 运行以下命令，可复跑打包版验收。

```powershell
node scripts/translated-pdf-language-packaged-e2e.mjs release/translated-pdf-language-consistency/win-unpacked
```

| 仓库检查 | 结果 |
| --- | --- |
| `npm run lint`、`npm run build`、`git diff --check` | 均退出 0。构建包含全部 TypeScript 和 checkJs 项目。 |
| `npm test` | 最终全量 3,070 通过，0 失败，15 项条件性跳过。一次复跑中，备份恢复用例重命名隔离目录时遇到 Windows `EPERM`。随后该测试文件 5 项全部通过，再次全量运行也通过。 |
| 对比度、设计令牌、最小窗口宽度 | 26 通过。单独启用 `PAPERQUAY_AXE=1` 的真实 Electron 扫描覆盖 48 个视图，0 项违规。7 项颜色对比度检查标为自动判断不完整。 |
| MCP 打包与自检 | `npm run mcp:bundle` 成功。CI doctor 为 9 通过、0 警告。隔离本地 doctor 为 10 通过、2 警告、0 失败，提示外部技能目标有 5 项版本标记待同步，以及隔离配置中没有外部客户端条目。 |

旧版本已经写入 `und` 的附件，可从对应附件行重新确认实际语言。

## 7. v0.13.4 发布包复验（2026-12-29）

Windows x64 本地候选包位于 `release/v0.13.4/`。核对包内版本和更新清单后，逐字节比对了 `app.asar` 中 294 个前端、Electron 和共享运行时文件。该候选包的 `app.asar` SHA-256 为 `689db84df971d7c464baa97b338342f1459c28b4958a527bb0f6bd7028b9f509`。

| 核验内容 | 结果 |
| --- | --- |
| 打包版语言设置、读回与文件操作 | 合成文献 `paper_my8oi0up_c964795e` 的译版 `att_my8oi0uy_1b6512d0` 在中文界面保存后显示“译版 · zh-CN · 单栏译文”，英文冷启动显示“Translated · zh-CN · Single column”。清除后两表读回 `NULL`，迟到的旧通知未覆盖。98 项比对均通过。 |
| 编辑和定位 | 未保存的原文表单文字保留。修改第 2 页译版的语言前后，同一附件的缩放保持 150%，滚动偏移均为 1793.333374，PDF 加载计数均为 1。一篇文献附有四份译版时，概览中四个定位按钮均可用。 |
| 补充回归 | 覆盖历史附件哈希大写或缺失、替换已提交后清理旧文件失败、仅有旧译版路径的记录、两个命名提示连续到达，以及文库分页与全库查询返回不同版本。 |
| 仓库检查 | 依赖安装、生产依赖审计、lint、构建、七个 TypeScript 项目和暂存差异检查通过。全量测试 3,075 通过、0 失败、15 项条件性跳过。Windows 备份测试一次因目录重命名多重试了一次而失败，该文件单跑 6 项及整套复跑均通过。 |
| MCP 与界面 | MCP 打包通过，CI doctor 为 9 通过、0 警告。隔离本地 doctor 的 4 项提示来自空文库、空笔记索引、外部技能版本和客户端配置。对比度、设计令牌与最小窗口宽度 26 项通过。 |
| 桌面冒烟与无障碍 | 在候选包中验证启动、导入和渲染 PDF、笔记、设置、备份恢复与退出，15 项通过。Electron axe 扫描 48 个视图，0 项违规，7 组颜色对比度未能自动判定。 |

复验使用 Node 24 和独立的 Electron 用户目录。可在仓库根目录执行以下命令重跑语言验收。

```powershell
node scripts/translated-pdf-language-packaged-e2e.mjs release/v0.13.4/win-unpacked
```
