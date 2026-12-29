# 发布与本地更新流程

自 0.4.24 起，正式发布只构建、维护和测试 Windows x64。macOS、Linux 等平台由用户自行从源码打包；历史发布资产和源码中的其他平台构建配置保留。

## 发布前检查

- `package.json` 和 `package-lock.json` 的版本号已同步递增，且高于已发布版本和上游版本。
- `CHANGELOG.md` 已新增本版本条目。
- `.github/release-notes.md` 已改为本次实际变更（`{{VERSION}}` 为版本占位符），否则 Release 会沿用上一版说明。
- 活文档版本头与关键变更已同步（如 `docs/MCP_AGENT_INTEGRATION.md`、`docs/USER_MANUAL.zh-CN.md`、`docs/architecture/*.md`、`README.md`、`README_EN.md`）。
- 在 Windows 检出目录安装依赖后，运行一次 `npm run release:preflight`。脚本检查锁文件的两个版本字段和发布说明，运行快测，按正式版至候选的差异与本地改动追加专项，并打印待 CI、待安装版验证的项目。只预览清单可运行 `npm run release:preflight -- -ListOnly`。日常使用 `npm run test:quick`，需要本地全量验证时使用 `.\scripts\Run-Checks.ps1`。
- 涉及 MCP 时校验 bundle 和严格 doctor。涉及 skills 时校验两份契约测试和 `skills:check`，同步本机目标需单独授权。
- 在 Windows 安装包上完成核心回归：启动、打开已有论文、导入 PDF、打开笔记、设置页和退出。验证使用 `--user-data-dir=<空目录>` 或一次性数据副本，不写入真实文库。
- 涉及备份或恢复的改动：额外做一次导出与导入 smoke，包内含 MinerU 缓存和源机上打开过的 PDF，确认恢复后两者都能打开。
- 没有提交 API key、数据库、PDF、解析结果或构建产物。

## 发布版本

提交并推送版本变更后，推送标准 SemVer `vX.Y.Z` 标签（避免同日多版本在 GitHub Releases 按字符串字典序错排；工作流仍向后兼容历史 `app-v*` 标签）：

```powershell
git switch main
git pull --ff-only origin main
git tag vX.Y.Z
git push origin vX.Y.Z
```

`.github/workflows/release.yml` 由 `v*`、历史 `app-v*` 标签或手动运行触发。手动从分支运行时，使用检出提交和 `v<package.json version>`。已有同名标签必须指向该提交。

1. `select-build` 在只读作业中解析标签及实际提交，查本仓库的 `build.yml`。只有 `push` 到 `main`、完整 SHA 一致、最新适用尝试成功且每个必需步骤成功，才进入复用分支。摘要给出 SHA、原因、Build 链接、尝试次数。
2. `verify` 每次都核对标签、包与锁文件版本、发布说明和活文档，并按锁文件执行当次生产依赖 audit。有较早正式版时，还会对照该版发布说明正文。只有全量分支需要安装开发依赖并执行 lint、类型、构建、MCP bundle 与严格 doctor、默认并行套件、axe、MinerU 排版和离线桌面旅程。
3. `create-release` 在验证成功后创建或复用草稿。正式 Release 的覆盖仍须手动指定 `allow_overwrite=true`。
4. `build-electron` 针对已验证提交生成 Windows x64 安装包，执行 `afterPack`、适用的升级检查，再上传安装器、blockmap 和 `stable.yml`。
5. `publish-release` 在验证与安装包作业成功后发布。只读的 `release-metrics` 汇总本次运行的测量结果。

| 判定时的 Build 状态 | Release 行为 |
| --- | --- |
| 最新可信尝试及必需步骤全部通过 | 复用这次源码门禁。手动输入 `force_full_verify=true` 可改走全量。 |
| 暂未发现，或已排队、运行中 | 首次未发现时重查最多 60 秒。已发现的运行最多等待 25 分钟，到期执行全量。 |
| SHA、仓库、分支或事件不匹配，关键步骤跳过，作业取消或 Actions 查询失败 | 执行完整 `verify`，新验证成功后才打包。 |
| 可信 Build 已失败，或现有标签与提交不符 | 阻断发布。摘要提供失败步骤或对应的运行尝试。修复后重新验证。 |

标签发布会按发布时间查找低于候选版本、具有 Windows x64 安装器和可核对摘要的正式版。首次正式发布会在摘要中标明升级检查不适用。已有旧正式版却无法取得可验证的安装器时，流程会报错。手动发布可用 `upgrade_from` 指定旧版本，留空时摘要会记录升级未执行。Windows runner 校验并安装旧版，运行候选安装包，核对原安装目录内的应用版本，再上传候选资产。

候选安装包摘要记录文件名、打包及 `afterPack` 结果和实际升级状态。安装版启动、导入 PDF、打开笔记和设置页需使用该安装版的 `PaperQuay.exe --user-data-dir=<空目录>` 验证，并将结果与版本、提交、安装包文件名一起记入本次发布记录。源码桌面旅程的证据见 `verify:desktop` 作业日志。

发布后发现说明有误，可直接在 GitHub 页面编辑 Release。若先发布、再由用户安装后验收，应在发布说明中逐项列出未完成的桌面验证；旧版本或诊断包截图不能作为新安装版通过的证据。

## 首五次发布复盘

上线后对照前五次 Release 的 `Release measurements` 摘要。目标是普通发版一次本地预检、同一提交一次远端全套，每份候选安装包有独立验收记录。摘要统计同提交的 `main` Build 和本次 Release 的各次尝试，列出实际启动的全套测试次数、判定原因、已完成 Windows 作业耗时之和、从工作流触发到正式发布的墙钟时长，以及首个失败或取消的步骤。手动触发另行标明。观察时仍运行的 Build 会附链接，待其完成后补录。

若发现错误复用或关键步骤缺失，手动发版时指定 `force_full_verify=true`，并修复判定和对应契约测试。

## 更新源

以下两处必须指向同一个 Fork 仓库：

- `package.json` 中 `build.publish` 的 GitHub publisher
- `electron/backend/updateCommands.cjs` 中的 `UPDATE_REPOSITORY`

`scripts/Configure-Fork.ps1` 会同时更新这两处。同步上游后若它们被改回上游仓库，重新运行该脚本。

## 回滚

1. 在 GitHub 上撤下有问题的 Release（例如改回 Draft），避免更多用户更新到该版本。
2. 保留问题版本的日志和复现步骤。
3. 修复后递增版本号重新发布，不要复用已公开的版本号或标签。
4. 需要让用户回到旧版本时，提供旧版本 Release 页面和数据备份恢复说明。
