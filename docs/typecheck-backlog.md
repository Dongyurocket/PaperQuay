# checkJs 类型检查待清理清单

- 日期：2026-12-16
- 扫描命令（临时 tsconfig，扫描后已删除）：
  - `npx tsc --noEmit -p tsconfig.checkjs.full.tmp.json --pretty false`（`extends ./tsconfig.electron.json`，`checkJs: true`，`include: ["electron/**/*.cjs", "bin/**/*.cjs"]`）
  - `npx tsc --noEmit -p tsconfig.testsmjs.full.tmp.json --pretty false`（`extends ./tsconfig.tests.mjs.json`，`checkJs: true`，`include: ["tests/**/*.mjs"]`）
- 当前纳入检查：`tsconfig.checkjs.json` **161 个文件**（`electron/` 与 `bin/` 共 **134/134 = 100%**，不含生成产物 `electron/preload.bundle.cjs`；`src/shared/` 共 **27/27 = 100%**）；`tsconfig.scripts.json` 显式覆盖全部 **6/6** 个受跟踪仓库 `scripts/*.cjs` 脚本（0 诊断）；`tsconfig.tests.mjs.json` **52/74 个文件（70.3%）**。
- 扫描范围：`electron/**/*.cjs`、`bin/*.cjs`、`src/shared/*.cjs`、`scripts/*.cjs`（受跟踪 6 项）与 `tests/**/*.mjs`。
- 判定口径：文件自身 0 诊断且其静态 `require` 依赖链也全部 0 诊断，才可加入 `include`；`tests/checkjsAllowlist.test.mjs` 通过单向棘轮阻止任何新 `.cjs` 绕过 `checkJs` 或回退。
- 复扫时请用同样的临时 tsconfig，完成后删除，避免把临时配置带进提交。

## electron/bin、src/shared 与 scripts（.cjs）

- 扫描范围共 135 个 `electron/` + `bin/` `.cjs` 文件（含生成的 `electron/preload.bundle.cjs`，该产物不纳入 allowlist；不含产物为 **134 个，已 134/134 = 100% 纳入 `tsconfig.checkjs.json`**），以及 **27/27 = 100%** `src/shared/*.cjs` 文件。
- 6 个受跟踪仓库构建/运维脚本（`scripts/bundle-mcp.cjs`、`scripts/bundle-preload.cjs`、`scripts/bundleMcpConfig.cjs`、`scripts/mcp-doctor.cjs`、`scripts/sync-mcp-config.cjs`、`scripts/sync-skills.cjs`）已全部纳入 `tsconfig.scripts.json`，诊断总数：**0**。
- 剩余未纳入文件数：**0**；诊断总数：**0**。

## tests（.mjs）

扫描范围共 74 个 `tests/**/*.mjs` 文件（allowlist **52** + 下表有诊断 **22** + 自身 0 诊断暂缓 **0**），其中 22 个文件有诊断，共 **61** 个错误（均为测试文件自身诊断，依赖链中 electron/shared 模块已全部 0 诊断）。

| 文件 | 错误数 |
| --- | --- |
| `tests/afterPackIntegrity.test.mjs` | 2 |
| `tests/appLifecycle.test.mjs` | 1 |
| `tests/appSecurity.test.mjs` | 6 |
| `tests/attachmentAvailabilityCache.test.mjs` | 1 |
| `tests/electronPreloadIntegration.test.mjs` | 1 |
| `tests/graphSimilarityScale.test.mjs` | 1 |
| `tests/graphSnapshotCache.test.mjs` | 6 |
| `tests/knowledgeGraphCommands.test.mjs` | 3 |
| `tests/libraryBatchCommands.test.mjs` | 2 |
| `tests/libraryPaperPaging.test.mjs` | 2 |
| `tests/librarySettingsUpsert.test.mjs` | 1 |
| `tests/noteEditorConflict.test.mjs` | 2 |
| `tests/noteRetrievalBenchmark.test.mjs` | 2 |
| `tests/noteStoreSelection.test.mjs` | 1 |
| `tests/notesSidebarSearch.test.mjs` | 1 |
| `tests/pathPolicyAuthorization.test.mjs` | 1 |
| `tests/pdfAssetGovernance.test.mjs` | 5 |
| `tests/readerQaBridge.test.mjs` | 5 |
| `tests/retainPdfIntegrationFlow.test.mjs` | 14 |
| `tests/retainPdfRecovery.test.mjs` | 1 |
| `tests/translationBatch.test.mjs` | 1 |
| `tests/vaultAutosyncReactivity.test.mjs` | 2 |

## 后续建议

1. `electron/`、`bin/`、`src/shared/` 与受跟踪 `scripts/*.cjs` 已实现 100% `checkJs` 覆盖，核心模块由单向棘轮锁定，新增文件会自动强制检查。
2. 剩余 22 个 `tests/**/*.mjs` 仅 61 个测试侧 JSDoc/mock 诊断，可在后续迭代中逐批清零并迁入 `tsconfig.tests.mjs.json`。
