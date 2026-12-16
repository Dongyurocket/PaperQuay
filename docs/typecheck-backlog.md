# checkJs 类型检查待清理清单

- 日期：2026-12-17
- 扫描命令（临时 tsconfig，扫描后已删除）：
  - `npx tsc --noEmit -p tsconfig.checkjs.full.tmp.json --pretty false`（`extends ./tsconfig.electron.json`，`checkJs: true`，`include: ["electron/**/*.cjs", "bin/**/*.cjs"]`）
  - `npx tsc --noEmit -p tsconfig.testsmjs.full.tmp.json --pretty false`（`extends ./tsconfig.tests.mjs.json`，`checkJs: true`，`include: ["tests/**/*.mjs"]`）
- 当前纳入检查：`tsconfig.checkjs.json` **165 个文件**（`electron/` 与 `bin/` 共 **138/138 = 100%**，不含生成产物 `electron/preload.bundle.cjs`；`src/shared/` 共 **27/27 = 100%**）；`tsconfig.scripts.json` 显式覆盖全部 **7/7** 个受跟踪仓库 `scripts/*.cjs` 脚本（0 诊断）；`tsconfig.tests.mjs.json` 覆盖全部 **76/76 个文件（100%）**（0 诊断）。
- 扫描范围：`electron/**/*.cjs`、`bin/*.cjs`、`src/shared/*.cjs`、`scripts/*.cjs`（受跟踪 7 项）与 `tests/**/*.mjs`。
- 判定口径：文件自身 0 诊断且其静态 `require` 依赖链也全部 0 诊断，才可加入 `include`；`tests/checkjsAllowlist.test.mjs` 通过单向棘轮阻止任何新 `.cjs` 或 `tests/**/*.mjs` 绕过 `checkJs` 或回退。
- 复扫时请用同样的临时 tsconfig，完成后删除，避免把临时配置带进提交。

## electron/bin、src/shared 与 scripts（.cjs）

- 扫描范围共 139 个 `electron/` + `bin/` `.cjs` 文件（含生成的 `electron/preload.bundle.cjs`，该产物不纳入 allowlist；不含产物为 **138 个，已 138/138 = 100% 纳入 `tsconfig.checkjs.json`**），以及 **27/27 = 100%** `src/shared/*.cjs` 文件。
- 7 个受跟踪仓库构建/运维脚本（`scripts/bump-version.cjs`、`scripts/bundle-mcp.cjs`、`scripts/bundle-preload.cjs`、`scripts/bundleMcpConfig.cjs`、`scripts/mcp-doctor.cjs`、`scripts/sync-mcp-config.cjs`、`scripts/sync-skills.cjs`）已全部纳入 `tsconfig.scripts.json`，诊断总数：**0**。
- 剩余未纳入文件数：**0**；诊断总数：**0**。

## tests（.mjs）

- 扫描范围共 **76** 个 `tests/**/*.mjs` 文件，已 **76/76 = 100%** 纳入 `tsconfig.tests.mjs.json`。
- 剩余未纳入文件数：**0**；诊断总数：**0**。

## 后续建议

1. `electron/`、`bin/`、`src/shared/`、受跟踪 `scripts/*.cjs` 与 `tests/**/*.mjs` 均已实现 **100% `checkJs` 覆盖且 0 诊断**，由 `tests/checkjsAllowlist.test.mjs` 的单向棘轮锁定。
2. 后续新增任何 `.cjs` 或 `tests/**/*.mjs` 文件时，必须先确保 0 诊断并登记到对应 tsconfig（禁止重新向 `LEGACY_UNCHECKED_*` 存量名单添加条目）。
