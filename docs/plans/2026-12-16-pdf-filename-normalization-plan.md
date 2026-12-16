# PaperQuay PDF（含译版 PDF）文件名正则化与规范化实施计划

**Version 1.0.0**

- 日期：2026-12-16（Asia/Shanghai）
- 源码基线：`9667654`（PaperQuay `0.6.13`）
- 状态：已全部完成（Batch 1–5 已合入主工作区，全仓自动化门禁与 Windows 桌面端 6 项实机隔离验收均已通过）
- 目标平台：Windows x64（兼顾 NTFS 大小写不敏感、文件占用锁与路径长度限制）

---

## 1. 目标、能力边界与术语定义

### 1.1 解决什么问题

在 PaperQuay 实际使用中，原版 PDF 与翻译版 PDF（含 RetainPDF 自动生成译版、双栏对照版、手工附加译版、MCP 附加译版及备份恢复后的附件）经常出现命名混乱或长期滞后：

1. **导入瞬间缺元数据**：刚拖入 `1-s2.0-S0376042124000123-main.pdf`、`2403.12345v2.pdf` 等文件时元数据为空，落盘后变成 `Unknown_nodate_1-s2.0-...__original__a1b2c3d4.pdf`，后续解析出准确标题/作者/年份后磁盘文件名仍不会更新。
2. **译版命名脱节与语言滞后**：译版 PDF 附加时若语言未知会落盘为 `__translated-und__xxxx.pdf`，补录为 `zh-CN` 后文件名不变；RetainPDF 自动回挂的附件在 UI 中 `attachment.fileName` 仍显示临时下载名 `retainpdf-<24hex>.pdf`；多译版（不同语言或双栏对照版）缺乏与原版成对对齐的简洁可读命名。
3. **备份恢复后文件名退化**：加密备份恢复时会把受管 PDF 落地为 `<paperId>-<attachmentId>.pdf`（见 `electron/backend/backupImport.cjs:656-661`），恢复后缺乏一键重新规范化能力。
4. **现有治理仅有只读预览**：仓库虽已具备 `pdfAssetGovernance.cjs`、`PdfAssetAuditDialog.tsx` 与五张 SQLite 资产治理表，但改名执行、回滚、正则清洗与全链路同步仍处于未开放状态。

### 1.2 「文件名正则化」的双层能力定义

本方案将「PDF 文件名正则化」拆为互相配合的两层能力，同时覆盖**原版 PDF（`kind === 'pdf'`）**与**翻译版 PDF（`kind === 'translated-pdf'`）**：

| 层次 | 能力定位 | 核心功能 |
|---|---|---|
| **L1：模板驱动规范化（Canonical Naming）** | 按文献结构化元数据生成统一、可读、成对的文件名 | 原版/译版独立模板（译版支持 `{originalStem}` 跟随原版基名）、丰富占位符、作者/标题格式、最大长度与 Windows 路径预算控制、可选稳定短 ID 后缀策略与确定性冲突消解 |
| **L2：正则清洗与自定义正则管线（Regex Normalization）** | 对字段或基名做正则清洗与定向重写 | 内置常见下载噪声剥离（arXiv/Elsevier 编号、`(1)` 副本尾缀等）+ Windows/Unicode 安全清洗 + 高级用户可配置有序正则替换规则（`pattern` / `replacement` / `flags` / `scope`），含 ReDoS 安全防线与实时试算预览 |

### 1.3 核心场景与非目标边界

**纳入范围：**
1. **存量整理**：全库（存储体检弹窗）、多选文献（批量工具栏）、单篇文献（详情菜单/译版胶囊菜单）三类入口，均采用「预览 → 勾选确认 → 执行 → 可一键撤销」闭环。
2. **新建同步**：本地导入、Zotero 同步、MCP 导入、手工附加译版、RetainPDF 普通译版/双栏对照回挂全部接入同一命名引擎。
3. **变更联动**：元数据编辑/DOI 解析、译版语言补录后，按设置策略选择「关闭 / 轻量提示 / 自动同步」。
4. **全链路无损同步**：改名后实时更新 SQLite、已打开阅读器标签页（不重置页码）、渲染层阅读历史缓存（滚动位置、热力图、AI 摘要键），并保持 MinerU 缓存、RAG 索引、笔记锚点、知识图谱完好无损。
5. **MCP 协同**：提供只读预览与受控执行/回滚工具，复用同一后端引擎并遵守写保护与乐观版本护栏。

**明确非目标（本期不做）：**
- **不移动/改名非受管外部文件**：`importMode === 'keep'` 指向的外部目录、Zotero 原始存储目录中的文件默认一律跳过并在预览中标明“外部文件不改名”。
- **不改写 PDF 二进制内容或内嵌 Metadata**：仅做文件系统改名与数据库/缓存元信息同步，绝不触碰文件字节与 `contentHash`。
- **不耦合目录层级重排（`createCategoryFolders`）**：文件仍在原受管目录（`storageDir` 或 `translatedPdfDir`）内原地改名，保证同卷原子性、零拷贝开销与时间戳保留。
- **不自动删重/GC**：精确重复文件仍仅报告与规避共享路径风险，不混入本功能的删除逻辑。

---

## 2. 现状源码核查与缺口清单

经核查当前基线（`9667654`），项目已具备良好骨架，但也存在 8 项必须在本方案中一并修复的缺口与隐患：

| # | 现状事实与缺口 | 源码依据 | 对本方案的影响 |
|---|---|---|---|
| 1 | 已有 `buildPdfAssetFileName` 与 `planPdfAssetNames`，但 `libraryAttachments.cjs` 仅暴露只读 `library_plan_pdf_asset_names`，无执行/回滚命令；`PdfAssetAuditDialog` 硬编码“预览；未执行”。 | `electron/backend/pdfAssetGovernance.cjs:25-50, 141-165`；`electron/backend/libraryAttachments.cjs:32-42`；`src/features/literature/dialogs/PdfAssetAuditDialog.tsx:43, 105` | 可直接在其上演进为「规划 → 执行 → 回滚」完整闭环，无需另起一套治理入口。 |
| 2 | SQLite 已预置 `pdf_assets`、`pdf_asset_locations`、`pdf_attachment_bindings`、`pdf_path_aliases`、`pdf_asset_operations` 五张表及 `savePdfAssetOperation` / `upsertPdfAsset` 方法，但尚未接入实际改名流水。 | `electron/backend/libraryDatabaseStore.cjs:173-256, 2342-2415`；`docs/changes/2026-11-11-pdf-asset-governance-preview.md:18` | 零新表即可支持操作持久化、路径别名追溯、崩溃恢复与一键回滚。 |
| 3 | 命名规则仅支持 6 个占位符（`author`/`institution`/`year`/`title`/`role`/`language`），强制附加 `__original__<hash8>` / `__translated-<lang>__<hash8>`，无原版/译版分离模板，无正则清洗规则。 | `electron/backend/pdfAssetGovernance.cjs:25-50` | 需新建统一 `pdfNamingEngine.cjs` 扩展占位符、译版模板、可选后缀策略与正则管线，并向后兼容旧 `fileNamingRule`。 |
| 4 | `translatedPdfAttachments.cjs` 附加译版时：① `paper.authors?.[0]?.name` 未按 `sortOrder` 排序（与 `planPdfAssetNames` 不一致）；② 忽略 `settings.autoRenameFiles`；③ `attachment.fileName` 写入源文件名（如 RetainPDF 临时名 `retainpdf-<24hex>.pdf`），与 `storedPath` 脱节。 | `electron/backend/translatedPdfAttachments.cjs:151-163, 186`；`electron/backend/retainPdfIntegration.cjs:306, 1135, 1193` | 须统一所有导入/附加路径的取数口径，并明确 `fileName`（当前规范展示名）与 `originalPath`（来源追溯路径）分工。 |
| 5 | `library_update_settings` 保存 `fileNamingRule` 时无任何校验；用户误填非法占位符（如 `{doi}`）会保存成功，导致后续导入 PDF、附加译版或打开存储体检时直接抛异常。 | `electron/backend/libraryCommands.cjs:333-406`；`electron/backend/pdfAssetGovernance.cjs:45-46` | 后端保存设置前须强制校验模板与正则语法，前端提供实时校验与试算预览。 |
| 6 | `isManagedPath` / `isRealManagedFilePath` 仅检查 `settings.storageDir` 与 `settings.translatedPdfDir`；当 `storageDir` 为空回落默认路径 `appPaths.dataDir/paperquay-data` 或 `translatedPdfDir` 留空使用默认 `<storageDir>/translated-pdfs` 时，存在漏判风险。 | `electron/backend/pdfAssetGovernance.cjs:109-139`；`electron/backend/translatedPdfAttachments.cjs:25-37` | 须统一通过 `resolveManagedPdfRoots(settings, appPaths)` 解析受管根目录，并结合 `pathPolicy.isWriteAllowed` 双重校验。 |
| 7 | 阅读器 `useReaderDocument.ts` 仅同步了 `document.translatedPdfPath`，**未同步 `document.localPdfPath`、`pdfPath`、`pdfSource`**；且 `TranslatedPdfPane.tsx` 在 `translatedPdfPath` 变化时会把页码状态重置为第 1 页；`paperHistory` 中 `pdfScrollPositions` / `pdfReadingHeatmaps` / `paperSummarySourceKey` 以绝对路径为键。 | `src/features/reader/hooks/useReaderDocument.ts:239-246`；`src/features/reader/TranslatedPdfPane.tsx:61-71`；`src/shared/rendererStorageRemap.cjs:168-214` | 改名后必须向前端返回 `pathMap`，原地重映射 `paperHistory` 并热更新已打开阅读器标签页，做到改名不断读、不丢进度。 |
| 8 | 备份恢复会将原版与译版文件命名为 `<paperId>-<attachmentId>.pdf`；RetainPDF 运行中可能正读取源 PDF 或回挂译版；Windows NTFS 大小写仅变更改名与外部程序文件锁（`EBUSY`）缺乏保护。 | `electron/backend/backupImport.cjs:656-661`；`electron/backend/retainPdfIntegration.cjs:1099-1207` | 执行引擎须支持两阶段中转改名、活跃任务拦截、共享路径拦截与单条失败隔离。 |

**已确认天然免疫（无需额外迁移）的子系统：**
- **MinerU 缓存**：文库文献以 `workspaceId = native-library:<paperId>` 哈希命名目录（`src/shared/mineruCachePaths.cjs:61-67`），与 PDF 文件名无关；局部编辑与批注目录亦基于该缓存目录。
- **MinerU PDF.js 字符修复补丁**：以 `${size}:${mtimeMs}` 作指纹（`electron/backend/mineruCacheCommands.cjs:827`），同目录原子 `fs.rename` 不改变 `size` 与 `mtimeMs`。
- **本地 RAG 索引 / 笔记锚点 / 知识图谱**：均绑定 `paperId`（与 `blockId`），与物理文件名完全解耦。
- **PaperQuay 自身 PDF 渲染器**：通过 `fsp.readFile` 一次性读取（`electron/backend/fileCommands.cjs:706-710`），不长持 Windows 文件句柄。

---

## 3. 核心架构设计：命名与正则化引擎

### 3.1 单一真相源模块

新建 **`electron/shared/pdfNamingEngine.cjs`**（纳入 `tests/checkjsAllowlist.test.mjs` 100% `checkJs` 覆盖范围），统一承接：
- 配置归一化与向后兼容解析
- 模板占位符校验与正则规则安全校验
- 字段提取、正则清洗管线、模板渲染、安全字符净化、路径长度预算截断
- 单附件命名生成与批量全局冲突消解

所有写入与预览入口统一调用该模块：
- `electron/backend/pdfAssetGovernance.cjs`（`buildPdfAssetFileName` 保留向后兼容签名，内部委托新引擎）
- `electron/shared/libraryDomain.cjs`（桌面与 MCP 导入）
- `electron/backend/translatedPdfAttachments.cjs`（手动附加、RetainPDF、MCP 附加译版）
- `electron/backend/pdfAssetRenameExecutor.cjs`（新增，负责磁盘执行与回滚）
- `electron/mcp/domains/pdfNaming.cjs`（新增，MCP 预览与执行）

### 3.2 配置数据模型（向后兼容 `library_settings`）

继续复用 SQLite `library_settings` KV 表（零 Schema 破坏），在 `LibrarySettings` 中保留 `autoRenameFiles` 与 `fileNamingRule`，新增可选对象 `pdfNamingConfig`：

```ts
export type PdfNamingPreset =
  | 'clean-academic'     // 推荐：2026_Zhang_Tiltrotor_Aeroacoustics.pdf / ..._zh-CN.pdf
  | 'legacy-stable-hash' // 兼容既有：Zhang_2026_Tiltrotor__original__a1b2c3d4.pdf
  | 'citation-key'       // 引用键优先：zhang2026tiltrotor.pdf / ..._zh-CN.pdf
  | 'custom';

export type PdfRegexScope = 'title' | 'titleZh' | 'author' | 'publication' | 'stem';
export type PdfRegexApplyTo = 'both' | 'original' | 'translated';

export interface PdfFilenameRegexRule {
  id: string;
  name: string;
  enabled: boolean;
  /** 作用于指定字段，或模板渲染后的完整去扩展名基名（stem） */
  scope: PdfRegexScope;
  /** 仅原版 / 仅译版 / 两者均生效 */
  applyTo: PdfRegexApplyTo;
  /** JavaScript 正则表达式源码（不含首尾斜杠） */
  pattern: string;
  /** 允许的标志子集：仅限 g / i / u */
  flags: string;
  /** 替换串（支持 $1、$& 等标准捕获组引用） */
  replacement: string;
}

export interface PdfNamingConfig {
  version: 1;
  preset: PdfNamingPreset;
  /** 原版 PDF 模板（与顶层 settings.fileNamingRule 双向同步） */
  originalTemplate: string;
  /** 译版 PDF 模板；默认 "{originalStem}_{language}"，与原版严格配对 */
  translatedTemplate: string;
  /** 译版若为中文且存在 titleZh，是否在 {title} 解析时优先取中文标题 */
  preferChineseTitleForTranslated: boolean;
  /** 稳定 8 位短 ID 后缀策略：on-conflict（仅冲突追加）| always（兼容既有强后缀） */
  stableIdSuffixPolicy: 'on-conflict' | 'always';
  /** 文件名最大字符数（含扩展名，范围 48~180，默认 120） */
  maxLength: number;
  /** 空白与非法字符折叠后的默认连接符 */
  separator: '_' | '-' | ' ';
  /** 英文标题大小写规范化策略 */
  titleCase: 'preserve' | 'lower' | 'title';
  /** 作者占位符格式 */
  authorStyle: 'first-surname' | 'first-full' | 'first-et-al';
  /** 标题为空回退原文件名时，自动剥离常见出版商/下载器杂乱编号 */
  builtinNoiseCleanup: boolean;
  /** 有序自定义正则替换规则（上限 30 条） */
  regexRules: PdfFilenameRegexRule[];
  /** 元数据更新后是否同步重命名受管 PDF */
  syncOnMetadataUpdate: 'off' | 'prompt' | 'auto';
  /** 译版语言更新后是否同步重命名受管译版 PDF */
  syncOnTranslatedLanguageUpdate: 'off' | 'prompt' | 'auto';
}
```

**向后兼容规则：**
- 老用户库中无 `pdfNamingConfig` 时，自动从现有 `settings.fileNamingRule` 推导默认配置，绝不静默篡改用户既有模板。
- 修改 `pdfNamingConfig.originalTemplate` 时同步镜像写回 `settings.fileNamingRule`，确保旧读取方与旧备份包兼容。

### 3.3 支持的占位符全集

| 占位符 | 含义与取值口径 | 缺失回退 |
|---|---|---|
| `{author}` | 第一作者（严格按 `authors.sortOrder ASC` 排序）完整名 | `institution` → `publisher` → `Unknown` |
| `{authorLast}` | 第一作者姓氏（英文取 `familyName` 或末词；中文/CJK 取全名） | 同 `{author}` |
| `{authors}` | 最多前 2 位作者，超过 2 位追加 `et_al` | 同 `{author}` |
| `{institution}` | 机构或出版商（`paper.institution \|\| paper.publisher`） | `Unknown` |
| `{year}` | 4 位出版年份（正则提取 `\d{4}`） | `nodate` |
| `{title}` | 文献标题；若为空则回退清洗后的原文件名去扩展名 | `Document` |
| `{titleZh}` | 文献中文标题 | 回退 `{title}` |
| `{publication}` | 期刊/会议名称（`paper.publication`） | 空段（自动折叠相邻分隔符） |
| `{citationKey}` | 文献引用键（`paper.citationKey`） | 回退 `{authorLast}{year}` |
| `{doi}` | 规范化 DOI（`/` 转为 `_`） | 空段（自动折叠相邻分隔符） |
| `{role}` | `original` 或 `translated`（兼容旧模板 `translated-<lang>`） | `other` |
| `{language}` | 译版取附件规范 BCP 47 标签（如 `zh-CN`）；原版取 `paper.language` | 译版 `und`，原版 `orig` |
| `{originalStem}` | **译版专用**：同文献主原版 PDF 经本引擎生成的 basename（不含 `.pdf`），确保原版与译版在资源管理器中紧邻成对排列 | 回退按 `originalTemplate` 计算结果 |
| `{variant}` | 译版变体标识（如双栏对照标记 `sbs`，普通译版为空自动折叠） | 空段 |
| `{shortId}` | 基于 `attachment.id` 的 8 位 SHA-256 十六进制短哈希 | 始终非空 |

> **空占位符折叠规则**：若 `{publication}`、`{doi}`、`{variant}` 等可选字段为空，渲染后自动折叠相邻重复分隔符（如 `2026__Zhang_.pdf` → `2026_Zhang.pdf`），不留丑陋的双下划线或尾部悬空连接符。

### 3.4 确定性 6 步正则化管线与 ReDoS 防护

```mermaid
flowchart LR
  A["1. 元数据与角色提取<br/>(按 sortOrder 排作者)"] --> B["2. 内置噪声清洗<br/>(Elsevier/arXiv/副本尾缀)"]
  B --> C["3. 字段级自定义正则<br/>(scope = title/author/...)"]
  C --> D["4. 模板渲染<br/>(原版先算 -> 译版可引用 originalStem)"]
  D --> E["5. 基名级自定义正则<br/>(scope = stem，不含 .pdf)"]
  E --> F["6. 安全净化 + 路径预算截断 + 冲突消解"]
```

1. **内置噪声清洗（`builtinNoiseCleanup`）**：
   - 当文献标题缺失需回退源文件名，或针对明显下载器文件名清洗时，内置一组无害、线性时间的正则规则：
     - 去除尾部重复下载编号：`\s*\(\d+\)$`、`\s*-\s*copy(\s*\d+)?$`
     - 去除 RetainPDF 历史临时前缀：`^retainpdf-[a-f0-9]{16,32}(?:-side-by-side)?$`（直接回退元数据标题）
     - 去除旧版治理稳定后缀残留：`__(?:original|translated-[A-Za-z0-9-]+)__[a-f0-9]{8}$`（防止二次叠缀）
     - 可选识别并清理开头/结尾方括号标签或连续空白。
2. **自定义正则安全校验（ReDoS & 路径越界防线）**：
   - 规则总数上限 **30 条**，单条 `pattern` 长度 ≤ **200**，`replacement` 长度 ≤ **100**。
   - `flags` 白名单仅允许 `g`、`i`、`u`（自动去重排序，禁止无意义或跨版本不兼容标志）。
   - **静态高危模式拦截**：拒绝嵌套量词（如 `(a+)+`、`(.*a){2,}`、`(a|aa)+`）与超长反向引用，避免灾难性回溯阻塞主进程。
   - **输入切片上限**：进入正则匹配的字段/基名先截断至 ≤ 512 字符。
   - **扩展名与目录隔离**：正则永远不接触目录路径与 `.pdf` 扩展名；替换结果若含 `/`、`\`、`..` 或非法字符，在第 6 步统一强制净化，**绝不可能引发路径穿越**。
3. **Windows 完整路径预算截断（优先级收缩）**：
   - 计算当前目录路径长度 `dirLen = path.dirname(currentPath).length + 1`。
   - 有效最大文件名长度 `effectiveMax = Math.max(36, Math.min(config.maxLength, 240 - dirLen))`（为 Windows `MAX_PATH = 260` 留足余量）。
   - 超长时**优先裁剪 `{title}` / `{titleZh}` / `{originalStem}` 中的标题主体**，严格保留 `{year}`、`{authorLast}`、译版 `_{language}` 与冲突 `__<shortId8>` 后缀，杜绝译版语言标记被截断。
4. **译版多版本与同目录全局冲突消解**：
   - 同一文献允许挂载多份译版 PDF（如 `zh-CN`、`ja`，或同语言的普通译版 + RetainPDF 双栏对照版）。
   - 规划阶段按目录分组，以 `comparablePath`（Windows 下小写标准化）建立占用表：
     - 预填充该目录磁盘上所有**非本批待迁出**的现有文件名；
     - 按稳定顺序（先原版、后译版，按 `createdAt ASC, id ASC`）分配目标名；
     - 若 `stableIdSuffixPolicy === 'always'`，直接带 `__<role>__<shortId8>.pdf`；
     - 若 `stableIdSuffixPolicy === 'on-conflict'` 且发生碰撞，为冲突项追加 `__<shortId8>`（并在必要时截断前缀以保持长度预算），仍碰撞则追加 `_2`、`_3`，保证**100% 确定性且零覆盖**。

---

## 4. 物理改名执行引擎、安全边界与回滚机制

新建 **`electron/backend/pdfAssetRenameExecutor.cjs`**，采用「只读规划（Hash 锁定）→ 两阶段原子执行 → 崩溃恢复 → 一键回滚」架构。

### 4.1 五重前置安全守卫

规划阶段为每条附件标注明确状态，执行前再次复核：

| 状态枚举 (`action` / `status`) | 判定条件 | 处理方式 |
|---|---|---|
| `rename` | 位于受管目录、文件存在、未被拦截、新旧文件名不同（含 Windows 大小写差异） | 允许勾选执行 |
| `unchanged` | 已符合当前命名规则（精确字节一致） | 无需处理 |
| `skipped-external` | `isRealManagedFilePath(path, settings, appPaths) === false`（外链/Zotero 原路径/符号链接逃逸） | 默认锁定跳过，绝不改名 |
| `skipped-unauthorized` | `pathPolicy.isWriteAllowed(src)` 或 `isWriteAllowed(dst)` 为 `false`（如自定义译版目录未重新授权） | 拦截并提示在设置页重新授权目录 |
| `skipped-missing` | 源文件不存在或非普通文件（`missing` / `ENOENT`） | 跳过，提示先重新定位附件 |
| `blocked-active-job` | 所属文献存在进行中的 RetainPDF 翻译任务（正在读取源 PDF 或准备下载回挂） | 阻塞跳过，等待翻译结束后再整理 |
| `skipped-shared` | `store.findAttachmentsByStoredPath(src)` 返回 > 1 条不同附件共享同一物理路径 | 跳过并标注“共享文件”，避免改名致另一附件悬空 |

> **修复 `isRealManagedFilePath` 漏判**：升级 `pdfAssetGovernance.cjs:109-139`，接受可选 `appPaths`，将有效受管根统一解析为 `[settings.storageDir || path.join(appPaths.dataDir, 'paperquay-data'), resolveTranslatedPdfStorageDir(settings, appPaths)]`，并用 `fsp.realpath` 校验真实归属，防止目录 Junction 越界。

### 4.2 两阶段防环与 Windows 大小写改名算法

当批量改名出现以下两种场景时，直接逐条 `fs.rename(src, dst)` 会报错或覆盖：
1. **Windows NTFS 仅大小写变化**：例如 `zhang_2026_rotor.pdf` → `Zhang_2026_Rotor.pdf`，`comparablePath` 相同但显示名不同。
2. **链式或环状依赖**：例如 `A.pdf → B.pdf` 且同批存在 `B.pdf → A.pdf`（或 `B.pdf → C.pdf`）。

**执行策略（分步落盘 + 持久化日志）：**

1. **校验 `planHash` 与乐观快照**：
   - 前端/MCP 提交 `selectedAttachmentIds` 与规划时返回的 `planHash`。
   - 后端复验每条选中项当前的 `storedPath`、`fileSize`（及可选 `contentHash`）与规划一致；若已漂移则拒绝该条（或整批拒绝提示刷新预览）。
2. **创建操作台账**：
   - 写入 `pdf_asset_operations`：`operation_id = op_<timestamp>_<rand>`，`status = 'running'`，`plan_hash`，`plan_json`（完整选中项清单），`progress_json = { items: [] }`。
3. **Stage A — 中转腾挪（仅针对大小写变化与依赖环/链中的节点）**：
   - 将相关节点先 `fsp.rename(src, tempPath)`，其中 `tempPath = path.join(dir, `.pq-rename-${opShort}-${index}.tmp.pdf`)`。
   - 立即把 `tempPath` 写入 `progress_json`（供崩溃恢复识别）。
   - 若某文件被外部程序锁定（`EBUSY` / `EPERM` / `EACCES`），记录 `failed-locked`，若它参与环状依赖则将同环其余已中转节点立即移回原位，**不污染其他无关文件**。
4. **Stage B — 落位与单条数据库原子事务**：
   - 执行 `fsp.rename(effectiveSrc, dst)`（落位前再次用 `lstat` 确认 `dst` 不存在）。
   - 磁盘改名成功后，立即在同一 SQLite 事务中原子完成：
     - `UPDATE attachments SET stored_path = ?, relative_path = ?, file_name = ?, missing = 0 WHERE id = ? AND paper_id = ?`（保留 `original_path` 不变；`relative_path` 仅当 `isSubPath(storageDir, dst)` 时写入 POSIX 相对路径，否则 `null`）。
     - `UPDATE papers SET updated_at = ? WHERE id = ?`（递增时间戳确保并发检测感知）。
     - 若存在 `pdf_asset_locations` / `pdf_attachment_bindings` 则同步 `absolute_path` / `relative_path` / `display_name`；否则基于附件已有 `contentHash` / `fileSize` 轻量补建资产记录，并向 `pdf_path_aliases` 插入 `(old_locator -> new_location_id, operation_id)`。
     - 更新 `pdf_asset_operations.progress_json` 标记该条 `state = 'renamed'`。
   - **异常补偿**：若 SQLite 事务失败，立即尝试 `fsp.rename(dst, src)` 回滚磁盘文件并记入失败明细。
5. **收尾与事件广播**：
   - 更新 `pdf_asset_operations.status` 为 `'completed'`（全成功）、`'partial'`（部分成功/部分锁失败）或 `'failed'`（零成功）。
   - 调用 `invalidateAttachmentAvailability(affectedPaths)`。
   - 返回 `{ operationId, status, summary, pathMap, updatedPapers, items }`。

### 4.3 一键撤销（Rollback）与崩溃恢复

- **一键撤销（`library_rollback_pdf_asset_operation`）**：
  - 读取指定 `operationId`（支持撤销最近一次已完成或部分完成的批次）。
  - 取出所有 `state === 'renamed'` 条目，构造逆向计划 `newPath → oldPath`（同时恢复旧 `fileName` 与 `relativePath`），同样走两阶段防环、防覆盖检查与单条 SQLite 事务。
  - 若目标旧路径已被新文件占用，或当前文件已被用户移动/删除，标记为 `rollback-conflict` 并跳过（绝不强制覆盖），不破坏现存数据。
  - 全部逆转后将原记录更新为 `status = 'rolled-back'`，并返回逆向 `pathMap` 与 `updatedPapers` 同步前端。
- **启动崩溃恢复**：
  - 应用启动或打开「PDF 存储体检」时检查 `store.listPdfAssetOperations({ activeOnly: true })`。
  - 若发现上次异常退出残留的 `status = 'running'` 及 `.pq-rename-*.tmp.pdf` 文件，在审计弹窗顶部展示醒目恢复横幅，提供「恢复未完成改名 / 安全撤回临时文件」操作。

---

## 5. 全链路同步与既有链路修复

### 5.1 阅读器无缝热更新与历史缓存保活（重点）

改名完成后，后端返回 `pathMap: Record<string, string>`（`oldStoredPath -> newStoredPath`）和受影响的完整 `updatedPapers: LiteraturePaper[]`。前端按如下顺序执行无感同步：

1. **重映射 `localStorage` 阅读历史**：
   - 在 `src/utils/paperHistory.ts` 中新增 `remapPaperHistoryPaths(pathMap)`，直接复用 `src/shared/rendererStorageRemap.cjs` 的 `createPathMapper` 与 `remapPaperHistory` 逻辑，仅扫描受影响文献的 `paper-reader-paper-history-v2:<workspaceId>` 分片，同步更新：
     - `document.localPdfPath`、`document.translatedPdfPath`、`lastPdfPath`
     - `pdfScrollPositions['local:<oldPath>']` → `pdfScrollPositions['local:<newPath>']`
     - `pdfReadingHeatmaps['local:<oldPath>']` → `pdfReadingHeatmaps['local:<newPath>']`
     - `paperSummarySourceKey` 中的 `::pdf-text::local:<oldPath>`
2. **广播文献更新事件**：
   - 对每篇受影响文献发送增强的 `emitNativePaperUpdated(paper, { pathMap })`（保持单参数完全向后兼容）。
3. **补齐已打开阅读器标签页的热更新（修复缺口 #7）**：
   - 在 `src/features/reader/hooks/useReaderDocument.ts:239-246` 中扩展路径同步 `useEffect`：
     - 当 `document.localPdfPath` 变化且属于当前打开的同一 `workspaceId` 时，同步更新 `currentDocument.localPdfPath`；若当前 `pdfPath` / `pdfSource.path` 等于旧原版路径，将其原地切换为新路径，并把内存中的 `pdfScrollPositionsRef.current` / `pdfReadingHeatmapsRef.current` 键名同步迁移，**不清空已渲染 PDF 画布、不触发页码归零**。
   - 在 `src/features/reader/TranslatedPdfPane.tsx:61-71` 中优化 `pageSnapshot` / `pageCountSnapshot`：当 `translatedPdfPath` 更新且来自同文献改名事件时，保留当前页码与同步状态。
4. **旁挂 MinerU JSON 提示**：
   - 规划阶段检查开启了 `autoLoadSiblingJson` 的目录是否存在与旧 PDF 同基名的 `.json` / `.md` 旁挂文件；若存在，在预览行显示提示徽标（“检测到同目录旁挂 JSON，改名后将优先使用 MinerU 缓存”），默认不擅自改名非 PDF 文件。
5. **SQLite QA 会话附件路径**：
   - 若 `qaSessionStore` 存在附件路径命中 `pathMap`，顺带调用单条更新（复用 `qaSessionStore.cjs` 既有路径重写能力）。

### 5.2 修复既有导入、译版与设置链路不一致

1. **统一 `translatedPdfAttachments.cjs:151-163`**：
   - 作者排序改为与 `planPdfAssetNames` 一致：`[...(paper.authors ?? [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))`。
   - 调用 `pdfNamingEngine.cjs` 生成译版存储名（含 RetainPDF 普通译版与双栏对照 `variant: 'sbs'` 标记），并尊重 `settings.autoRenameFiles` 开关。
   - 将 `attachment.fileName` 设为规范化后的 `storedName`（原始路径与原始名保留在 `originalPath`），彻底消除 UI 中展示 `retainpdf-<24hex>.pdf` 的问题。
2. **统一原版导入（`libraryCommands.cjs:627-664`、`electron/mcp/domains/papersWrite.cjs`、`electron/mcp/domains/zotero.cjs`）**：
   - `importMode !== 'keep'` 且启用 `autoRenameFiles` 时，落盘文件名与 `attachment.fileName` 一致设为规范化后的 `storedName`（`originalPath` 保留最初导入源路径）。
3. **加固设置保存校验（`libraryCommands.cjs:333-406`）**：
   - `library_update_settings` 在落库前调用 `validatePdfNamingConfig(nextSettings)`；若模板含非法占位符或正则语法/安全校验不通过，直接抛出明确中文/英文错误并拒绝写入。

---

## 6. IPC、UI 与 MCP 接口设计

### 6.1 IPC 命令与类型契约

同步注册到 `electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs`、`electron/preload.bundle.cjs`、`src/services/library.ts`、`src/types/library.ts`：

| IPC 命令 | 方向 / 权限 | 请求参数 | 返回值核心字段 |
|---|---|---|---|
| `library_validate_pdf_naming_config` | 只读 | `{ config, samplePaperId? }` | `{ valid, errors, warnings, samples: { original, translated, translatedSideBySide } }` |
| `library_plan_pdf_asset_names` | 只读（兼容旧无参调用） | `{ request?: { paperIds?, attachmentIds?, roles?, overrideConfig? } }` | `{ createdAt, namingVersion, planHash, operations, summary: { total, renameCount, unchangedCount, externalCount, blockedCount, missingCount, sharedCount, unauthorizedCount } }` |
| `library_apply_pdf_asset_names` | 写入（主进程原子执行） | `{ request: { planHash, attachmentIds, overrideConfig? } }` | `{ operationId, status, summary, pathMap, updatedPapers, items }` |
| `library_rollback_pdf_asset_operation` | 写入（撤销指定批次） | `{ request: { operationId } }` | `{ operationId, status, rolledBackCount, conflictCount, pathMap, updatedPapers, items }` |
| `library_list_pdf_asset_operations` | 只读 | `{ request?: { limit?, activeOnly? } }` | `PdfAssetOperationSummary[]` |

### 6.2 UI 交互设计（遵循 `docs/ui-design-system.md` 单设置窗与 `--pq-*` 令牌）

#### 入口 1：设置中心「文库与 Zotero」命名规则与正则配置面板
位置：`src/features/reader/readerPreferencesContent.tsx`（替换现有单行 `fileNamingRule` 文本框，保持紧凑与清晰层次）
- **命名预设下拉**：简洁学术（推荐）/ 经典稳定哈希 / 引用键优先 / 自定义。
- **原版 PDF 命名模板**：等宽输入框 + 可点击插入的占位符芯片（`{year}`、`{authorLast}`、`{author}`、`{title}`、`{titleZh}`、`{publication}`、`{citationKey}`、`{doi}`、`{shortId}`）。
- **译版 PDF 命名模板**：等宽输入框（默认 `{originalStem}_{language}`）+ 快捷芯片（含 `{originalStem}`、`{language}`、`{variant}`）+ 开关「中文译版优先使用中文标题」。
- **格式选项行**：冲突后缀策略（仅冲突时补短 ID / 始终附稳定短 ID）、连接符（`_` / `-` / 空格）、最大长度滑块/数字框。
- **可折叠「正则清洗规则」区**：
  - 开关「内置下载噪声清洗（自动去除 `1-s2.0-...`、`(1)` 等）」。
  - 自定义规则列表：每行含「启用勾选、作用范围（标题/作者/基名等）、适用对象（原版/译版/全部）、正则匹配 `pattern`、标志 `flags`、替换为 `replacement`、上移/下移/删除」；语法或安全错误即时行内标红，且阻止保存无效配置。
- **实时试算预览卡片**：用示例文献（可一键切换为当前文库中某篇含译版的真实文献）实时显示「原版文件名」「中文译版文件名」「同语言第二译版（冲突消解示例）」。
- **联动策略**：元数据更新后 / 译版语言更新后（关闭 / 提示整理 / 自动整理）。
- **快捷入口按钮**：「预览并整理现有 PDF 文件名…」（直达全库整理弹窗）。

#### 入口 2：全库整理与撤销（升级 `PdfAssetAuditDialog.tsx`）
- 保留顶部 4 项完整性统计卡片（附件总数、已核验/唯一内容、重复组、缺失/不可读/hash 不符）。
- 若存在历史已完成批次，在操作栏展示「撤销上次整理（时间 · N 个文件）」按钮（带二次确认）。
- 若存在崩溃残留活跃批次，顶部显示恢复横幅。
- 新增筛选标签（全部 / 需改名 / 仅原版 / 仅译版 / 跳过与阻塞）+ 全选/反选复选框（默认仅勾选 `action === 'rename'` 项）。
- 表格清晰展示：`勾选 | 文献与角色（原版 / 译版·zh-CN） | 当前文件名（tooltip 完整路径） | 规范化后文件名（高亮变化） | 状态与说明`。
- 底部明确操作栏：「执行规范化（N 项）」，执行期间禁用关闭与重复提交，完成后展示成功/跳过/失败汇总与即时生效提示。

#### 入口 3：文献库批量操作栏与单篇详情菜单
- **多选批量工具栏**（`LiteratureLibraryView.tsx`）：新增「规范化文件名…」按钮，支持跨页全选，按选中文献集合打开复用的 **`PdfFilenameNormalizeDialog.tsx`**（同一预览-勾选-执行组件，支持临时微调本次规则或直接采用全局配置）。
- **单篇文献详情**（`LiteraturePaperDetails.tsx` 更多菜单 + `PaperDetailsStatusBar.tsx` 译版胶囊菜单）：增加「规范化 PDF 文件名…」，一键预览并整理该文献的原版与译版 PDF。
- **元数据/译版语言更新后提示**：当对应同步策略为 `prompt` 且检测到受管附件待规范化时，弹出非阻塞 Toast（“元数据已更新，2 个受管 PDF 文件名可规范化 [立即整理]”）；若策略为 `auto`，则在后台静默执行该单篇改名并即时热更新阅读器。

### 6.3 MCP 工具扩展（与桌面端同源）

在 `electron/mcp/mcpTools.cjs` 与新建 `electron/mcp/domains/pdfNaming.cjs` 中增加 2 个工具（并同步更新 `skills/paperquay-library-manage`）：

1. **`preview_pdf_filename_normalization`**（`ANNOTATIONS_READ_LOCAL`，只读）
   - 参数：`paperIds?`、`roles?`（`['original', 'translated']`）、`overrideConfig?`（支持传入临时模板或正则规则试算）、`limit?`。
   - 返回：`planHash`、分类统计汇总、每条附件的 `currentPath` / `proposedPath` / `action` / `reason`。
2. **`normalize_pdf_filenames`**（`ANNOTATIONS_WRITE_UPDATE`，受控写入）
   - 遵循既有 MCP 写入护栏：`assertWritable(allowWhileAppRunning)`；`allowWhileAppRunning: true` 时强制校验对应文献 `expectedUpdatedAt` / `planHash`。
   - 参数：`planHash`（必填，防止盲改）、`attachmentIds?`（省略时应用计划中全部可改名项）、`overrideConfig?`、`rollbackOperationId?`（二选一，用于撤销指定批次）、`allowWhileAppRunning?`。
   - 写入后调用 `service.markExternalWrite('library')`，并返回 `operationId`、`summary`、`pathMap`、`items`。

---

## 7. 分批实施路线图与验证门禁

遵循仓库分层与验证纪律，拆为 5 个可独立验收的交付批次：

| 批次 | 交付内容 | 主要涉及文件 | 必跑验证门禁 |
|---|---|---|---|
| **Batch 1：命名与正则引擎** | 实现 `pdfNamingEngine.cjs`（占位符、原版/译版双模板、内置清洗、自定义正则 + ReDoS 校验、路径预算截断、冲突消解）；重构 `pdfAssetGovernance.cjs`；修复 `translatedPdfAttachments.cjs` / `libraryDomain.cjs` / `library_update_settings` 缺口。 | `electron/shared/pdfNamingEngine.cjs`、`electron/backend/pdfAssetGovernance.cjs`、`electron/backend/translatedPdfAttachments.cjs`、`electron/shared/libraryDomain.cjs`、`electron/backend/libraryCommands.cjs`、`electron/backend/libraryStore.cjs`、`src/types/library.ts` | 新增 `tests/pdfNamingEngine.test.mjs`；更新 `tests/pdfAssetGovernance.test.mjs`、`tests/libraryTranslatedPdfAttachments.test.ts`；运行 `npm run lint`、`npm test`、`node --test tests/checkjsAllowlist.test.mjs` |
| **Batch 2：原子改名执行与回滚** | 实现 `pdfAssetRenameExecutor.cjs`（五重安全守卫、两阶段中转防环与 Windows 大小写改名、SQLite 事务更新、`pdf_path_aliases` / `pdf_asset_operations` 持久化、撤销与崩溃恢复）；接入 `libraryAttachments.cjs`、IPC 白名单/校验注册表与 `src/services/library.ts`。 | `electron/backend/pdfAssetRenameExecutor.cjs`、`electron/backend/libraryAttachments.cjs`、`electron/backend/libraryDatabaseStore.cjs`、`electron/backend/retainPdfIntegration.cjs`、`electron/ipcAllowlist.cjs`、`electron/ipcCommandRegistry.cjs`、`electron/preload.bundle.cjs`、`src/services/library.ts` | 新增 `tests/pdfAssetRenameExecutor.test.mjs`（覆盖 Windows 大小写改名、A↔B 环状改名、`EBUSY` 锁隔离、外链/Junction 逃逸拦截、RetainPDF 活跃任务阻塞、共享路径拦截、一键回滚与崩溃残留恢复）；运行 `npm run build`、`npm test`、`npm run lint` |
| **Batch 3：阅读器热同步与缓存保活** | `paperHistory.ts` 接入 `pathMap` 重映射；`libraryEvents.ts` 透传可选 `pathMap`；修复 `useReaderDocument.ts` 原版路径热更新与 `TranslatedPdfPane.tsx` 改名保页码；QA 会话附件路径同步。 | `src/utils/paperHistory.ts`、`src/features/literature/libraryEvents.ts`、`src/features/reader/Reader.tsx`、`src/features/reader/hooks/useReaderDocument.ts`、`src/features/reader/TranslatedPdfPane.tsx`、`electron/backend/qaSessionStore.cjs` | 新增 `tests/pdfRenameReaderSync.test.ts`；验证阅读进度/热力图/滚动位置/AI 摘要键零丢失；运行 `npm run build`、`npm test` |
| **Batch 4：设置页与多入口 UI** | 设置页「文库与 Zotero」升级命名规则 + 可折叠正则面板 + 实时试算；新建复用组件 `PdfFilenameNormalizeDialog.tsx`；升级 `PdfAssetAuditDialog.tsx` 支持勾选执行与撤销；接入批量工具栏、单篇详情菜单、译版胶囊菜单与元数据/译版语言更新后的轻量提示。 | `src/features/reader/readerPreferencesContent.tsx`、`src/features/literature/dialogs/PdfAssetAuditDialog.tsx`、`src/features/literature/dialogs/PdfFilenameNormalizeDialog.tsx`（新建）、`src/features/literature/hooks/usePdfAssetAudit.ts`、`src/features/literature/LiteratureLibraryView.tsx`、`src/features/literature/components/LiteraturePaperDetails.tsx`、`src/features/literature/details/PaperDetailsStatusBar.tsx` | `npm run lint`、`npm run build`、`npm test`、`node --test tests/uiContrast.test.ts tests/uiDesignTokens.test.ts tests/windowMinWidth.test.mjs`、`PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs` |
| **Batch 5：MCP、Skill 与文档** | 新增 `preview_pdf_filename_normalization` 与 `normalize_pdf_filenames` MCP 工具；同步更新 `skills/paperquay-library-manage`、`docs/MCP_AGENT_INTEGRATION.md` 与 `docs/USER_MANUAL.zh-CN.md`。 | `electron/mcp/domains/pdfNaming.cjs`（新建）、`electron/mcp/mcpTools.cjs`、`electron/mcp/knowledgeMcpService.cjs`、`skills/paperquay-library-manage/`、`docs/MCP_AGENT_INTEGRATION.md`、`docs/USER_MANUAL.zh-CN.md` | 新增 `tests/pdfNamingMcp.test.ts`；运行 `npm run mcp:bundle`、`node scripts/mcp-doctor.cjs --ci`、`node --test tests/skillsContract.test.mjs`、`npm run skills:check`、`git diff --check` |

### Windows 实机隔离验收清单（绝不触碰 `%APPDATA%\PaperQuay`）

已于 2026-12-16 使用独立 `--user-data-dir=<仓库内 .tmp-work 临时空目录>` 启动真实 Electron 桌面端完成全部 6 项实机交互与截图核验（全程 0 运行时异常，未触碰 `%APPDATA%\PaperQuay`）：
1. **已通过**：导入杂乱原版 PDF（`1-s2.0-S0376042124000123-main (1).pdf`）+ 附加 3 份译版 PDF（`zh-CN`、`en` 及同语言第二份 `zh-CN`），确认模板规范化为 `2026_Zhang_Tiltrotor_Aeroacoustics.pdf`、`_zh-CN.pdf`、`_en.pdf` 及冲突消解后缀 `_zh-CN__<shortId8>.pdf`。
2. **已通过**：在设置页「文库与 Zotero」展开正则清洗规则，输入高危 ReDoS 模式 `(a+)+` 确认行内红框报错（且去重仅显示单条）并拦截保存；改为合法规则 `:\s*.*$` → `""` 后确认实时试算生效且自动落库。
3. **已通过**：在阅读器「PDF 对照」模式下同时打开 6 页原版与译版并翻至第 3/6 页，切回文库执行批量规范化后切回阅读器，确认原版与译版双栏均保持第 3/6 页、热力进度点零回退、译版顶栏热切为规范新文件名且 `paperHistory`（含 `pdfVariants` 与滚动键）完整重映射。
4. **已通过**：外部 Windows 进程以只读非共享删除句柄锁定 1 份受管 PDF，执行全库规范化后确认锁定文件报 `EBUSY` 跳过并维持磁盘/DB 原路径，同批其余 4 份受管 PDF 正常落位且无漂移。
5. **已通过**：在「PDF 存储体检」弹窗点击「撤销上次整理」并二次确认，验证 4 份文件在磁盘、SQLite、`paperHistory` 与打开的对照阅读器（保持第 3/6 页）中全部无损回退。
6. **已通过**：导入外链模式（`keep`）PDF，验证预览行明确标注「外部文件不改名」、复选框禁用且磁盘原文件未被移动；同步完成新建笔记核心回归。

---

## 8. 风险矩阵与缓解措施

| 风险 | 严重度 | 缓解设计 |
|---|---|---|
| 恶意或错误自定义正则引发主进程卡死（ReDoS） | 高 | 限制规则数/模式长度、仅放行 `g/i/u` 标志、静态拒绝嵌套量词与高危结构、输入截断 ≤ 512 字符、严格隔离扩展名与目录 |
| Windows 外部程序占用 PDF 导致改名半途失败（`EBUSY`/`EPERM`） | 高 | 单条原子提交（先磁盘后 DB，DB 异常则补偿回滚）、环状依赖失败整环还原、其余条目继续执行并清晰上报失败清单 |
| 改名后已打开的阅读器标签页路径悬空、进度丢失 | 高 | 返回 `pathMap` 重映射 `paperHistory` 分片，并在 `useReaderDocument` / `TranslatedPdfPane` 原地热更新路径且保持当前页码 |
| 符号链接 / Windows Junction 借改名越权操作受管目录外文件 | 高 | `fsp.realpath` 校验受管根归属 + `pathPolicy.isWriteAllowed` 双重门禁，外部文件硬性拒绝 |
| 多附件共享同一物理 PDF 时改名致另一附件变 missing | 中 | 规划与执行前调用 `findAttachmentsByStoredPath` 识别共享路径并标记 `skipped-shared` |
| 与进行中的 RetainPDF 任务竞态 | 中 | 执行前查询 `retainPdfIntegration` 活跃任务集合，命中则标记 `blocked-active-job` 跳过 |
| Windows 260 字符路径上限导致深目录改名失败（`ENAMETOOLONG`） | 中 | 结合父目录实际长度动态计算 `effectiveMax`，优先裁剪标题段并保住年份/作者/译版语言后缀 |

---

## 9. 已确认的 4 项产品决策

已于 2026-12-16 确认全部采用推荐选项 A：

1. **默认命名风格（已选 A）**：新配置默认采用简洁可读预设——原版 `{year}_{authorLast}_{title}.pdf`，译版 `{originalStem}_{language}.pdf`，后缀策略 `on-conflict`（无冲突时不附 `__original__<hash8>`，冲突时自动追加）；同时提供「兼容旧版稳定哈希」预设一键切换。
2. **自定义正则规则（已选 A）**：在 Batch 1 & Batch 4 一并交付「内置噪声清洗 + 可折叠自定义正则规则列表 + 实时试算」。
3. **元数据 / 译版语言更新联动（已选 A）**：默认 `prompt`（更新元数据或译版语言后弹出非阻塞 Toast 提示一键规范化），用户可在设置中自行切换为 `auto` 或 `off`。
4. **MCP 工具交付范围（已选 A）**：完整执行 Batch 1–5，同步开放 `preview_pdf_filename_normalization` 与 `normalize_pdf_filenames` 供外部 Agent 协同整理。
