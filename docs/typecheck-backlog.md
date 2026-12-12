# checkJs 类型检查待清理清单

- 日期：2026-12-13
- 扫描命令（临时 tsconfig，扫描后已删除）：
  - `npx tsc --noEmit -p tsconfig.checkjs.full.tmp.json --pretty false`（`extends ./tsconfig.electron.json`，`checkJs: true`，`include: ["electron/**/*.cjs", "bin/**/*.cjs"]`）
  - `npx tsc --noEmit -p tsconfig.testsmjs.full.tmp.json --pretty false`（`extends ./tsconfig.tests.mjs.json`，`checkJs: true`，`include: ["tests/**/*.mjs"]`）
- 当前纳入检查：`tsconfig.checkjs.json` **152 个文件**（`electron/` 与 `bin/` 共 **127/127 = 100%**，不含生成产物 `electron/preload.bundle.cjs`；`src/shared/` 共 **25/25 = 100%**）；`tsconfig.tests.mjs.json` **49/71 个文件（69.0%）**。
- 扫描范围：仅 `electron/**/*.cjs`、`bin/*.cjs`、`src/shared/*.cjs` 与 `tests/**/*.mjs`；`scripts/**/*.cjs` 为构建/运维脚本，其中被 `electron/build.cjs` 连带引用的 `scripts/bundle-mcp.cjs` 与 `scripts/bundleMcpConfig.cjs` 也已 0 诊断。
- 判定口径：文件自身 0 诊断且其静态 `require` 依赖链也全部 0 诊断，才可加入 `include`；`tests/checkjsAllowlist.test.mjs` 通过单向棘轮阻止任何新 `.cjs` 绕过 `checkJs` 或回退。
- 复扫时请用同样的临时 tsconfig，完成后删除，避免把临时配置带进提交。

## electron/bin 与 src/shared（.cjs）

- 扫描范围共 128 个 `electron/` + `bin/` `.cjs` 文件（含生成的 `electron/preload.bundle.cjs`，该产物不纳入 allowlist；不含产物为 **127 个，已 127/127 = 100% 纳入 `tsconfig.checkjs.json`**），以及 **25/25 = 100%** `src/shared/*.cjs` 文件。
- 剩余未纳入文件数：**0**；诊断总数：**0**。

## tests（.mjs）

扫描范围共 71 个 `tests/**/*.mjs` 文件（allowlist **49** + 下表有诊断 **22** + 自身 0 诊断暂缓 **0**），其中 22 个文件有诊断，共 **64** 个错误（均为测试文件自身诊断，依赖链中 electron/shared 模块已全部 0 诊断）。

| 文件 | 错误数 |
| --- | --- |
| `tests/afterPackIntegrity.test.mjs` | 5 |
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

1. `electron/`、`bin/`、`src/shared/` 已实现 100% `checkJs` 覆盖且由单向棘轮锁定，新增文件会自动强制检查。
2. 剩余 22 个 `tests/**/*.mjs` 仅 64 个测试侧 JSDoc/mock 诊断，可在后续迭代中逐批清零并迁入 `tsconfig.tests.mjs.json`。
