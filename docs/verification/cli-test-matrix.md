# PaperQuay `pq` CLI 4-Layer Test Matrix & Verification Record

> Living verification document modeled after `HKUDS/CLI-Anything` `TEST.md` discipline.
> Part 1 defines the 4-layer test architecture and invariants; Part 2 records verbatim passing verification runs (never overwrite Part 2 on a failed run).

---

## Part 1: 4-Layer Verification Architecture & Coverage Matrix

| Layer | Suite File(s) | Execution Mode | Real SQLite / Backend? | Real Subprocess? | Key Invariants Verified |
|---|---|---|---|---|---|
| **Layer 1: Unit & Parser Contract** | `tests/paperquayCli.test.ts` (19 tests) | In-process `runCli` + `buildUnifiedCatalog` + `setupShim` + `inspectCliEnvironment` | Mixed (in-process) | Wrapper probe + `capabilities` | 105-op uniqueness; 0 positional mismatches; 0 drift across all 16 domain `*_OPERATION_DEFINITIONS`; comma-path preservation (`Smith, 2024.pdf`); nullable `null`/`--clear-*`; static `describe`/`schema` with 0 MCP tool name leaks; shorthand `--help` (`category create`, `graph relation-create`, `graph alias-upsert`); `--format`/`PQ_DEFAULT_FORMAT`/`--fields`/`--ids-only`/`--raw`/`--input-json -`/`--stdin-ids`/`--max-output-bytes`; `retryable`/`hint`/`suggestedCommand`/Levenshtein `suggestions`; `session` atomic persistence & `@paper`/`@note`/`@cat`; PATH shadowing & managed shim ownership guards |
| **Layer 2: Skills & Manifest Contract** | `tests/skillsContract.test.mjs` (9 tests)<br>`tests/paperquaySkills.test.ts` (7 tests) | Static catalog + live parser validation across all 6 skills & 13 references | No | `sync-skills.cjs` CLI | All 6 official skills (`paperquay-cli` + 5 domain skills) cover 105/105 MCP tools; every `SKILL.md` <= 120 lines; zero `docs/*.md` leaks; read/write classification parity; **every `pq ...` command across all `skills/**/*.md` parses cleanly with valid flags, positionals, and required params**; `manifest.yaml` `cliCommands` 1:1 parity; `sync-skills --init` |
| **Layer 3: Zero-Mock Real Backend E2E** | `tests/paperquayCliE2E.test.ts` (8 scenarios) | Real `PaperQuayKnowledgeService` + real SQLite/FTS/NoteStore/Attachments/MinerU/Backup/Detached Async/REPL against isolated `.tmp-work/` `--data-dir` | **Yes (100% real, zero mocks)** | Yes (detached async worker + `job status`/`logs`) | 1. Comma-filename real PDF import -> search `--fields` -> update -> lexical `index run --jsonl` (`started`/`progress`/`result`) -> `rag search`<br>2. `note create --content @file` -> `note get` -> ADR-0002 `NOTE_ANCHOR_MISSING` -> `delete`/`trash`/`restore`<br>3. `attachment preview` (`attach-translated` alias + `lastPreview` save) -> `attach-translated --from-preview last` -> `history`<br>4. `mineru figure` default `assetPath` (zero raw base64 dump) + `--out` PNG magic bytes `89 50 4E 47` + `--include-base64`<br>5. `.paperquay-desktop-running.json` write guard exit `3` (`APP_RUNNING_WRITE_BLOCKED` + `--allow-parallel` hint) -> `--allow-parallel` exit `0`<br>6. `backup export --password-stdin` real encrypted secret-free `.pqbackup` verified via `extractBackupPackage`<br>7. D-CLI-1 cross-process `index run --async` -> `job status` -> `job logs`<br>8. `pq repl --json` warm-service piped batch script (`use paper`, `@paper`, error survival, NDJSON output) |
| **Layer 4: Bundled Subprocess & Cross-CWD** | `tests/paperquayCliBundledSubprocess.test.ts` (5 tests) | Real bundled `packaging/mcp/cli.cjs` + Windows `packaging/wrappers/pq.cmd` executed from external `cwd` outside repository root | **Yes** | **Yes (bundled `cli.cjs` & `pq.cmd`)** | External `cwd` independence (`--version`, `--help`, `describe`, `list-commands`, `capabilities`, `paper import` + `paper search`); Windows `pq.cmd` -> bundled `cli.cjs`; cold-start guard verifying `pdf-lib` is NOT loaded on `--version` or `require('mineruCommands.cjs')`; live OS `SIGINT` -> exit `130` + staging cleanup; bundled `doctor env --json` detecting `SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM` -> `setup shim --dir --fix --json` paired shim repair & verification |

### Hard Invariants Covered
- **D7 Single-Core Dual-Frontend**: 105 tools (52 RO / 53 W) + `core` profile (21 tools: 14 RO / 7 W) verified via `tests/ipcMcpRatchet.test.ts`.
- **ADR-0001..0006**: `UPSERT` only (`cli_async_jobs` included), Tiptap anchor preservation (`NOTE_ANCHOR_MISSING`), lossless RAG pause, `RunAsNode=ENABLE` + no `pdfjs-dist` inlined into `cli.cjs`, managed-only PDF normalization, strict/autonomous write guards.
- **Data Isolation**: Zero tests touch `%APPDATA%\PaperQuay`; all temp profiles live in `.tmp-work/` or isolated `os.tmpdir()` and are cleaned up on teardown.

---

## Part 2: Verbatim Passing Verification Log

### Run: `2027-01-01` (Baseline `v0.14.3` + Agent-Native `pq` CLI Wave 1–4 Complete)

#### 1. Cold-Start & Bundle Measurements (Windows x64, Node.js `v24.22.3`)
- `node bin/paperquay-cli.cjs --version`: **34.6 ms** (down from ~300 ms; `pdf-lib` not loaded)
- `node packaging/mcp/cli.cjs --version`: **76.2 ms**
- `node packaging/mcp/cli.cjs describe paper search --json`: **104.0 ms**

#### 2. Build, Typecheck, Lint, Bundle & Doctor Gates
- `npm run build` (`bundle-preload.cjs` + 7 `tsconfig*.json` `tsc --noEmit` + `vite build`): **PASS (exit 0)**
- `npm run mcp:bundle`: **PASS (exit 0)** (`packaging/mcp/server.cjs`, `packaging/mcp/cli.cjs`, `packaging/mcp/ragWorker.cjs`, `sqlite-vec`)
- `git diff --check`: **PASS (exit 0)**
- `npm run lint` (`eslint . --max-warnings 0`): **PASS (0 errors, 0 warnings)**
- `node scripts/mcp-doctor.cjs --ci`:
  ```text
  PASS Node.js: 24.22.3 (requires >= 22.13 for node:sqlite)
  PASS MCP server version: 0.14.3 (package.json 0.14.3)
  PASS MCP tools: 105 tools
  PASS Source MCP runtime: C:\dev\PaperQuay\bin\paperquay-mcp.cjs
  PASS Source CLI runtime & wrappers: C:\dev\PaperQuay\bin\paperquay-cli.cjs + packaging/wrappers/{pq.cmd,pq}
  PASS Docs tool count: docs says 105 (52 read-only / 53 write), registry has 105
  PASS Repo MCP bundle: C:\dev\PaperQuay\packaging\mcp is consistent (105 tools, hash c190fb99e585)
  INFO CLI PATH environment: [SHADOWED_BY_OTHER_PQ] "C:\Users\yusen\.local\bin\pq.cmd" shadows PaperQuay CLI on PATH (non-PaperQuay binary takes precedence). (non-failing on CI runner)
  PASS PDF.js runtime assets: C:\dev\PaperQuay\node_modules\pdfjs-dist (dev-node-modules; cmaps, standard_fonts, image_decoders ok)
  PASS Docs version header: v0.14.3
  PASS Living docs version sync: v0.14.3 consistent across 11 files
  PASS Repo skills: 6 skills present (paperquay-cli, paperquay-knowledge-search, paperquay-library-manage, paperquay-notes, paperquay-research-workflow, paperquay-zotero-sync)

  11 pass, 0 warn, 0 fail, 1 info
  ```

#### 3. 4-Layer CLI & Skills Focused Suite
Command: `node --import ./tests/support/testDiagnostics.mjs --test tests/paperquayCli.test.ts tests/paperquayCliE2E.test.ts tests/paperquayCliBundledSubprocess.test.ts tests/skillsContract.test.mjs tests/paperquaySkills.test.ts`
- `tests 48 | pass 48 | fail 0 | cancelled 0 | skipped 0` (`4241.7 ms`)

#### 4. Full Default-Parallel Repository Test Suite
Command: `npm test`
- `tests 3292 | suites 2 | pass 3278 | fail 0 | cancelled 0 | skipped 14` (`27760.9 ms`)

#### 5. Known Boundaries / Untested Items in This Local Run
- Full NSIS Windows `.exe` installer build (`npm run electron:build`) and live installed-app smoke check were not run in this session (left for release packaging gate per `docs/RELEASE.md`).
- Local user skill targets (`~/.agent-skills-canonical` etc.) were intentionally not mutated via `npm run skills:sync` per workspace policy ("sync local targets via `npm run skills:sync` only when asked").
