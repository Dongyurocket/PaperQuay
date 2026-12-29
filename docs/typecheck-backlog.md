# checkJs 类型检查待清理清单

- 日期：2026-12-29
- 扫描命令（临时 tsconfig，扫描后已删除）：
  - `npx tsc --noEmit -p tsconfig.checkjs.full.tmp.json --pretty false`（`extends ./tsconfig.electron.json`，`checkJs: true`，`include: ["electron/**/*.cjs", "bin/**/*.cjs"]`）
  - `npx tsc --noEmit -p tsconfig.testsmjs.full.tmp.json --pretty false`（`extends ./tsconfig.tests.mjs.json`，`checkJs: true`，`include: ["tests/**/*.mjs"]`）
- `tsconfig.checkjs.json` 检查 191 个文件，其中 `electron/` 和 `bin/` 有 160 个源码文件，`src/shared/` 有 31 个。`tsconfig.scripts.json` 检查 10 个仓库构建与发布脚本。`tsconfig.tests.mjs.json` 覆盖全部 95 个测试及其支持文件。
- 扫描范围包括 `electron/**/*.cjs`、`bin/*.cjs`、`src/shared/*.cjs`、仓库的 `scripts/*.cjs` 和 `tests/**/*.mjs`。
- 判定口径：文件自身 0 诊断且其静态 `require` 依赖链也全部 0 诊断，才可加入 `include`；`tests/checkjsAllowlist.test.mjs` 通过单向棘轮阻止任何新 `.cjs` 或 `tests/**/*.mjs` 绕过 `checkJs` 或回退。
- 复扫时请用同样的临时 tsconfig，完成后删除，避免把临时配置带进提交。

## electron/bin、src/shared 与 scripts（.cjs）

- 扫描范围共 161 个 `electron/` + `bin/` `.cjs` 文件（含生成的 `electron/preload.bundle.cjs`，该产物不纳入 allowlist；不含产物为 **160 个，已 160/160 = 100% 纳入 `tsconfig.checkjs.json`**），以及 **31/31 = 100%** `src/shared/*.cjs` 文件。
- `tsconfig.scripts.json` 检查版本、打包、MCP doctor、同步和发布脚本，其中发布脚本为 `release-preflight.cjs`、`release-build-gate.cjs` 和 `release-run-metrics.cjs`。
- 剩余未纳入文件数：**0**；诊断总数：**0**。

## tests（.mjs）

- 扫描范围共 **95** 个 `tests/**/*.mjs` 文件，已 **95/95 = 100%** 纳入 `tsconfig.tests.mjs.json`。
- 剩余未纳入文件数：**0**；诊断总数：**0**。

## 后续建议

1. `electron/`、`bin/`、`src/shared/`、受跟踪 `scripts/*.cjs` 与 `tests/**/*.mjs` 均已实现 **100% `checkJs` 覆盖且 0 诊断**，由 `tests/checkjsAllowlist.test.mjs` 的单向棘轮锁定。
2. 后续新增任何 `.cjs` 或 `tests/**/*.mjs` 文件时，必须先确保 0 诊断并登记到对应 tsconfig（禁止重新向 `LEGACY_UNCHECKED_*` 存量名单添加条目）。
