# PaperQuay Windows 并行测试与发版验证优化计划

适用基线为 Windows x64、PaperQuay `v0.13.6`、提交 `70a54f1`。本文是实施计划，表中的实测数据来自该提交。

**建议采用一条发版路径：本地一次快速预检，GitHub 对发布提交做一次完整源码验证，Release 对实际安装包做升级验收。** 图谱的双写单读用例继续并发执行。先修复测试失败时的子进程收尾，再根据首个文件系统错误决定是否调整产品代码。

## 1. 哪些开销和故障已经得到验证

| 检查 | 实际结果 | 对计划的影响 |
| --- | --- | --- |
| 本地 `npm run test:quick` | 10 个文件，79 项通过，0 跳过，Node 测试耗时 6.72 秒 | 已有可用的日常入口，覆盖附件、文库、阅读器、备份等。涉及图谱时需要补跑对应文件。 |
| 本地 `knowledgeGraphCommands.test.mjs` | 单文件 14/14 通过，6.39 秒 | 单文件内部已经启动两个并发写进程。 |
| 上述文件与 `graphRelationsConcurrency.test.mjs` 同跑 | 文件并发度 2，连续三轮各 19/19 通过，0 跳过，耗时 6.30、7.34、6.09 秒 | 此次有限复测未重现历史 `EPERM`。原始失败的系统调用、路径和堆栈仍待取证。 |
| GitHub Build / Release 的 `Run tests` | 同一提交各执行 3,091 项，均为 3,074 通过、17 跳过、0 失败。Build 用时 6 分 13 秒，Release 用时 8 分 22 秒 | 若 Release 复用该次 Build，仅全套测试一项即可少执行 8 分 22 秒的 Windows runner 工作。两条流水线可能重叠，实际发版等待时间需另计。 |

本地使用 Node `v24.22.3`，将 `APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP` 指向仓库内一次性目录。远端数据取自两次 Windows 作业的 Node 测试摘要。本地与远端的秒数按各自环境解读。[Build 作业日志](https://github.com/Dongyurocket/PaperQuay/actions/runs/52546456620/job/162577323578) · [Release 验证日志](https://github.com/Dongyurocket/PaperQuay/actions/runs/52546465091/job/162577351315)

当前 `npm test` 匹配 430 个文件（346 个 `.test.ts`、84 个 `.test.mjs`）。本地 `Run-Checks.ps1` 还会运行 lint、构建、MCP doctor、桌面冒烟及目录打包。推送 `main` 和发布标签时，两个远端工作流又分别执行完整测试、axe、MinerU 排版与桌面旅程。优先消除这组已证实的重复。[npm 入口](../../package.json#L25) · [本地完整检查](../../scripts/Run-Checks.ps1) · [Build](../../.github/workflows/build.yml) · [Release](../../.github/workflows/release.yml)

## 2. 定位并修复图谱的 Windows 文件竞争

`concurrent relation writes stay atomic and readable` 每次用 `mkdtemp` 创建独立目录。目录内有意共享一个关系 JSON：两个子进程各执行 150 次原子写入，父进程持续读取并解析。若为两个写进程分配不同文件，就失去了这项回归保护。SQLite 迁移与 Desktop/MCP 并发更新由另一组测试验证。[原子写入用例](../../tests/knowledgeGraphCommands.test.mjs#L404) · [数据库并发用例](../../tests/graphRelationsConcurrency.test.mjs#L261)

**先修夹具中可以从代码确认的问题。** 当前 `Promise.all` 会在第一个 writer 失败时结束，随后 `finally` 可能在另一个 writer 仍写文件时删除目录。父进程依据 `exit` 完成等待，子进程的标准错误管道此时还可能未关闭。读循环也会把 `ENOENT` 以外的读文件错误和 JSON 解析错误都记为“部分写入”。这三点影响故障报告；原事件还无法据此归因。[进程等待与读循环](../../tests/knowledgeGraphCommands.test.mjs#L419)

1. **保留首错。** 在读、解析、writer 失败及清理四处分别记录测试名、PID、writer 标识、`code`、`syscall`、`path/dest`、退出码或信号和首个堆栈。复现时启用 `PAPERQUAY_TEST_DIAGNOSTICS=1`。复用 `.tmp-work/test-diagnostics/` 和 CI 现有失败上传步骤。现有 JSONL 提供进程生命周期和资源数量，需要用本用例的错误信息补足文件操作。若清理也失败，同时报告两个错误，并保留先后顺序。[现有诊断预加载](../../tests/support/testDiagnostics.mjs)
2. **先结束读写，再删除目录。** 同时启动两个 writer，立即注册错误和 `close` 监听，持续消费 stderr。用 `Promise.allSettled` 收齐两个结果并逐个检查。异常或超时时仅终止本用例仍在运行的子进程，等待它们关闭并结束读循环，再清理本轮目录。覆盖启动失败、非零退出和超时路径。
3. **按失败位置处理。** 目录清理可沿用相邻图谱套件的有界重试（`maxRetries: 5`、`retryDelay: 50`），仅用于已释放句柄的夹具目录，耗尽后报告失败。成功读取后的 JSON 解析错误应立即失败；首次发布前允许文件尚不存在，首次成功读取后再消失则单独报告。[相邻套件的清理方式](../../tests/graphRelationsConcurrency.test.mjs#L30)

| 捕获到的首个错误 | 下一步 |
| --- | --- |
| `unlink` / `rmdir` 出现在 teardown | 用子进程 `close` 和读循环结束时间核对是否清理过早，再验证目录清理的重试上限。 |
| `open` / `read` 失败 | 保留路径和占用阶段，区分短时共享冲突、持续权限错误与数据解析失败。只有复现了对应读取契约，才在相应读取层处理短时占用。 |
| writer 的 `rename` 失败 | 查清源、目标、持有者及重试是否耗尽。`writeJsonSync` 已采用同目录独占临时文件、`fsync`、关闭句柄和原子替换；对 `EPERM/EBUSY/EACCES` 已最多尝试 60 次，间隔 25 ms。只有产品路径复现后才调整该共享函数，并验证失败保留旧文件。 |
| JSON 截断、读到混合内容或数据库丢更新 | 作为数据完整性错误阻断，保留可复现夹具，分别检查原子替换或数据库事务。 |

产品写入依据见 [`renameSyncWithRetry` 与 `writeJsonSync`](../../electron/backend/utils.cjs#L132)。保持双写并发和旧文件保护，避免用先删目标再改名、全套串行或整例自动重跑掩盖问题。

**修复验收**分两步。先注入“一方提前失败，另一方仍在写”的确定性场景，验证首错可见、两个 writer 都已关闭、没有遗留临时文件；正常场景仍须在写进程活动期间读到完整数据。再在 Windows 隔离环境中连续跑 20 轮双文件并行测试，要求 0 次无解释的文件错误、0 个遗留子进程，并通过一次默认并行的全套 CI。20 轮用于这次修复验收和以后按需排障，无需加入每次发版。

复测命令在已隔离的测试进程内执行。`--test-concurrency=1` 只限制不同测试文件的并发，可用于对照；用例内部的两个 writer 仍会同时写。

```powershell
node --import ./tests/support/testDiagnostics.mjs --test --test-concurrency=2 tests/knowledgeGraphCommands.test.mjs tests/graphRelationsConcurrency.test.mjs
```

## 3. 让发布者只执行一次本地预检

| 时机 | 由谁执行 | 实施后的检查 |
| --- | --- | --- |
| 日常修改 | 开发者 | 使用已有 `npm run test:quick` 或直接运行受影响的测试文件。 |
| 准备发版 | 本地，拟新增 `npm run release:preflight` | 复用 `Run-Checks.ps1` 的环境隔离，检查版本和发布说明、运行快测、补上本次改动涉及的专项。一次输出结果和待 CI 验证项。现有脚本无参数调用继续提供完整检查。 |
| PR、推送 `main` | GitHub Build | 继续运行完整源码门禁，包含 lint、类型、构建、MCP bundle/doctor、`version:check`、`npm test`、axe、MinerU 排版、离线桌面旅程及目录打包。发布可复用来自 `main` 的结果。 |
| 推送标签或手动发版 | GitHub Release | 核对发布提交，复用或补做源码验证，然后构建本次 Windows 安装包、执行 `afterPack` 与适用的旧版升级检查，成功后发布。 |
| 专项排障 | 开发者或手动 CI | 串行对照、重复并发压力及详细诊断按需运行。完整回归保留一次真实并发场景。 |

本地选择专项时，用最近正式版到候选提交的差异，叠加尚未提交的变更。对文件重命名同时考虑新旧路径，多个领域取并集，已由快测覆盖的文件只执行一次。首版只维护下列有明确归属的规则。

| 改动 | 快测以外的重点 |
| --- | --- |
| 图谱 JSON、关系迁移、图谱命令 | 运行上述两个图谱测试文件。若涉及共享 `utils.cjs`，标记需要完整源码门禁。 |
| 备份恢复、附件移动、数据库迁移 | 回归旧数据、注入失败、回滚与恢复后打开文件。涉及备份时保留含 PDF 和 MinerU 缓存的导出导入验收。 |
| MCP 或 skills | MCP 变更验证 bundle 与严格 doctor；skills 变更执行 `tests/skillsContract.test.mjs`、`tests/paperquaySkills.test.ts` 与 `skills:check`。本机 skills 同步按单独授权执行。 |
| UI、阅读器、布局 | 选相应组件、对比度、设计 token 和最小窗宽用例。需启动 Electron 的 axe 与桌面旅程由已构建的隔离环境执行。 |
| 安装器、preload、依赖锁、工作流或归属不明的文件 | 明确要求候选提交取得完整 Build 或 Release 回退全量结果；安装器改动另验实际安装及升级。 |

同步修订 `AGENTS.md`、开发和发布文档，说明哪些门禁可以由同一提交的 CI 完成，以及哪些验收必须针对安装包。现行交付条款仍要求代码改动经过完整门禁；新入口及文档一起上线后，才切换日常交付口径。[项目约定](../../AGENTS.md) · [开发流程](../DEVELOPMENT.zh-CN.md) · [发布流程](../RELEASE.md)

## 4. Release 怎么复用 Build，失败时怎么办

在现有 `verify` 之前增加只读判定。将标签解析为实际 commit；手动发布使用本次检出的 commit，并核对已有同名标签。只接受**本仓库、指定 Build 工作流、`push` 到 `main`、完整 40 位提交号一致**的结果。检查最新适用尝试的结论，以及完整测试、MCP doctor、启用的 UI 冒烟和桌面旅程等必需步骤均执行成功。只读权限限定为 `contents: read` 和 `actions: read`；结果写入 Release 作业摘要，包括提交号、Build 链接、尝试次数和执行分支。

| Build 状态 | Release 行为 |
| --- | --- |
| 匹配且完整通过 | 复用源码检查结果。Release 仍核对标签、`package.json`、锁文件双版本字段及发布说明，对生产依赖执行当次 audit。 |
| 同一提交的 Build 正在排队或运行 | 在轻量作业内轮询，建议以现有 Build 的 25 分钟超时为等待上限，到期回退全量 `verify`。同时推送 `main` 与标签时，首次未查到作业可短暂重查（建议 60 秒），由流水线处理先后顺序。 |
| 只有其他提交、PR、快测或跳过关键步骤的结果；查询不可用，或 Build 已取消 | 自动执行原有完整 `verify`。缺少结果时必须取得新的成功验证。 |
| 同一提交的可信 Build 已失败 | 阻断发布并链接首个失败步骤。修复或明确处置后重新验证。 |
| 标签与版本不符、打包失败或升级检查失败 | 阻断后续发布。即使源码检查通过，也要以本次安装包的结果为准。 |

保留 `verify → create-release → build-electron → publish-release` 的成功依赖、`v*` 和历史 `app-v*` 标签，以及手动发布的覆盖保护。目录打包与正式安装包承担不同验证职责。`verify:desktop` 从仓库启动 Electron；发布摘要单列候选安装版的启动、导入 PDF、笔记与设置等验收结果。后续如自动化这些操作，应启动实际安装的 `PaperQuay.exe` 并使用空的 `--user-data-dir`。[发布工作流](../../.github/workflows/release.yml) · [桌面验证驱动](../verification/verify-paperquay/scripts/verify-paperquay.mjs#L425)

## 5. 实施顺序与完成条件

| 批次 | 修改位置 | 完成条件 |
| --- | --- | --- |
| 1．图谱测试稳定性 | `tests/knowledgeGraphCommands.test.mjs`，必要时扩展 `tests/support/testDiagnostics.mjs` | 首错能定位到系统调用；故障注入、20 轮并行验收和一次默认并行 CI 达标。只有生产路径得到复现时才改 `electron/backend/utils.cjs`。 |
| 2．本地发版预检 | `package.json`、`scripts/Run-Checks.ps1`、`AGENTS.md`、`docs/DEVELOPMENT.zh-CN.md`、`docs/RELEASE.md` | 发布者输入一条预检命令，看到选中的专项、结果与待验项；快速与完整入口都保持可用。 |
| 3．远端验证去重 | `.github/workflows/release.yml`、工作流契约测试 | 覆盖同提交通过、仍在运行、错误提交、失败、取消、查询失败、手动触发和标签不符。用历史作业先验证选择结果，再启用复用；保留强制完整验证的回退入口。 |
| 4．精简慢用例 | 以每文件耗时和行为覆盖清单确定具体测试 | 先找最慢的 10 个文件，检查重复启动 Electron、反复造同样数据、相同断言跨层重复。只有输入、行为及失败保护均有等价覆盖时才合并或删除。额外的重复压力轮次按需运行。 |

**第 4 批优先处理两处有耗时记录的用例。** 下列是并行 CI 中的单用例耗时，不能直接相加推算流水线提速。[Build 日志](https://github.com/Dongyurocket/PaperQuay/actions/runs/52546456620/job/162577323578) · [Release 日志](https://github.com/Dongyurocket/PaperQuay/actions/runs/52546465091/job/162577351315)

- **Zotero 默认返回全部 PDF 的回归**在 Build / Release 中分别用时 64.97 / 132.39 秒。夹具建 405 份附件，每份执行 6 条独立 SQL 插入。先分段测建库、查询和清理，再把夹具插入合到一个显式事务，复用预编译语句。保留 405 份附件和 404 / 10 / 404 / 404 四个结果断言，用相同数据验证收益。[夹具与查询断言](../../tests/zoteroLocal.test.ts#L120)
- **1,000 个真实文件的笔记同步**分别用时 27.12 / 32.09 秒，验证后台同步期间事件循环能持续让出。相邻的 501+ 文件用例保护分页误删，两个场景各自保留。复用已有 `PAPERQUAY_PERF=1` 入口执行严格计时，将额外重复轮次放到专项排障。[后台同步测试](../../tests/noteVaultPerf.test.ts#L255) · [分页误删回归](../../tests/noteVault.test.ts#L197)

实施第 3 批时，`tests/updateCommands.test.ts` 目前直接断言两个工作流内都有 `npm test`、15 分钟测试超时、诊断上传和特定 `needs`；`tests/lintConfig.test.mjs` 检查 lint 与类型检查的顺序。改为分别验证“可信 Build 已通过”和“回退完整执行”两条分支，并保留对权限、超时、失败诊断、版本和发布顺序的断言。可用模拟的 Actions 返回值验证分支，无需创建公开 Release。[发布契约测试](../../tests/updateCommands.test.ts#L399) · [lint 契约测试](../../tests/lintConfig.test.mjs)

**上线后的衡量标准**为普通发版手工预检 1 次，同一发布提交正常路径的远端全套源码测试 1 次，每个候选安装包保有自己的验收记录。记录接下来 5 次发布的全套执行次数、回退原因、Windows runner 用时、从标签到发布的实际时长及首次失败阶段。若发现错误复用或关键步骤缺失，立即切回原有全量 `verify`，再修复判定。
