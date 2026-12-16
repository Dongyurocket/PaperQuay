<h1 align="center">PaperQuay</h1>

<p align="center">
  English | <a href="./README.md">中文</a>
</p>

<p align="center">
  <strong>A local-first, open-source AI paper workspace.</strong><br>
  Read PDFs, translate full papers, build structured overviews, write notes, search a local RAG index, and connect external agents in one desktop app.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.6.15-2563eb?style=flat-square" alt="Version v0.6.15">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-4b5563?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/built%20with-Electron-47848f?style=flat-square" alt="Electron">
  <img src="https://img.shields.io/badge/frontend-React%20%2B%20TypeScript-0f766e?style=flat-square" alt="React TypeScript">
  <img src="https://img.shields.io/badge/storage-local%20SQLite-111827?style=flat-square" alt="Local SQLite storage">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--only-b91c1c?style=flat-square" alt="AGPL-3.0-only">
</p>

<p align="center">
  <a href="./docs/USER_MANUAL.zh-CN.md">User Manual (Chinese)</a> |
  <a href="#recent-updates">Recent Updates</a> |
  <a href="#features">Features</a> |
  <a href="#download-and-install">Download</a> |
  <a href="#mcp-and-external-agents">MCP</a> |
  <a href="#local-development">Development</a> |
  <a href="./CHANGELOG.md">Changelog</a>
</p>

> **About this repository**: a fork of [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay), maintained by [@Dongyurocket](https://github.com/Dongyurocket) under `AGPL-3.0-only`. The fork adds typography cleanup, raw BBox slices, AI block re-parsing, long-document splitting, local RAG, hybrid MCP search, and selective Zotero sync.

<p align="center">
  <img src="./docs/assets/readme-hero.svg" alt="PaperQuay feature overview" width="920">
</p>

---

## What It Is

PaperQuay is built for graduate students, researchers, and anyone who reads many papers. Import, reading, translation, overviews, annotations, notes, organization, and knowledge-base search all run locally. Zotero can be an import source but is not required.

| Common problem | How PaperQuay helps |
| --- | --- |
| Translation interrupts reading | Full-text translation is cached by block; click the source text to view the matching translation |
| Side-by-side reading is distracting | Keep the original PDF and jump to the translation only when needed |
| Notes lose their source context | Notes, tags, wiki links, and paper references stay local and link back to PDF positions |
| Screening many papers is slow | Generate and save structured overviews inside the library |
| Model choice is limited | Use any OpenAI-compatible endpoint, model, and parameters |
| Library upkeep is manual | External agents batch-fill metadata, tags, and categories through MCP with previews and read-back |

<p align="center">
  <img src="./docs/assets/main.png" alt="PaperQuay library and details panel" width="1200">
</p>

---

## Recent Updates

- **v0.6.15**: Refined all **5 companion Agent Skills (`skills/paperquay-*`) and locked 100% MCP tool coverage in contract tests**. Filled 3 missing top-level trigger branches (`lineage-graph` academic lineage mapping in `paperquay-research-workflow`, PDF filename normalization in `paperquay-library-manage`, and sidebar QA distillation / `overview`+`log` refresh in `paperquay-notes`) with front-loaded trigger wording; removed triple-duplicated tool dumps from `paperquay-knowledge-search` and promoted its evidence-citation completion criteria to the entrypoint; updated `paperquay-research-workflow` routing table to point directly to `references/*.md` (eliminating mandatory two-hop reads through `manifest.yaml`), synced missing tools in `manifest.yaml`, removed hardcoded personal external skill names, and standardized steps + completion criteria across all 7 reference packs; upgraded `tests/paperquaySkills.test.ts` to validate across full skill bundles (supporting progressive disclosure) with a ratchet enforcing 100% coverage of all **46 MCP tools**, and aligned tool counts in `docs/architecture/mcp-agent-flow.md`.
- **v0.6.14**: Shipped **end-to-end PDF (including translated PDF) filename normalization and regex cleanup (Batches 1–5)**. Added the unified `pdfNamingEngine.cjs` naming & regex engine (default `{year}_{authorLast}_{title}` for originals and `{originalStem}_{language}` for translations, 15 placeholders, 3 presets, built-in download-noise stripping, up to 30 ordered custom regex rules with static ReDoS protection, Windows 240-char full-path length budgeting preserving suffixes, and deterministic `on-conflict` `__<shortId8>` collision resolution); added `pdfAssetRenameExecutor.cjs` atomic rename & one-click rollback with 5 safety guards (protecting external/`keep` links, symlink/junction escapes, active RetainPDF jobs, and shared paths), two-stage `.pq-rename-*.tmp.pdf` cycle & Windows case-only rename handling, per-item SQLite transactions with compensating disk rollback, `EBUSY` file-lock isolation, and crash recovery; implemented seamless Reader hot-sync across hidden tabs and side-by-side PDF Compare panes preserving active page, scroll offset, heatmaps, and `pdfVariants`; upgraded Settings → Library & Zotero with template editors, collapsible custom regex rules, live preview, and configurable post-update sync (`off`/`prompt`/`auto`), plus preview-select-apply-undo flows in PDF Storage Audit, batch toolbar, and paper/translated-PDF menus; expanded MCP to **46 tools (28 read-only, 18 write)** with `preview_pdf_filename_normalization` and `normalize_pdf_filenames` alongside updated `paperquay-library-manage` Skill.
- **v0.6.13**: **6-batch / 30-item comprehensive audit remediation across security, backup resilience, MCP/SQLite concurrency, Notes/Vault integrity, AI/RAG/KaTeX, UI lifecycle & render performance, Electron Fuses, dependency upgrades, and CI/Release hardening**. Hardened `pathPolicy` / Zotero single-file read-only PDF approval & UNC blocking, isolated `qaAgenticLoop` `trustedContext`, enforced immediate `enc:v2:` secret re-encryption and `shutdownBackend`-coordinated backup rollbacks, and locked down RetainPDF/MinerU path & SSRF checks; externalized `electron` from MCP bundles (clean legacy `enc:v1:` compatibility) and upgraded `vite.sharedCjs.ts` to AST-based ESM transforms; fixed `NoteEditor` draft-restore lockout, `/synthesize` Map-Reduce citation normalization, Vault missing-manifest protection & table/anchor round-trips, SSE duplication, linear-time KaTeX parsing, empty-whitelist RAG scoping, and window-close AI aborts; migrated custom graph relations to SQLite (`v2` + optimistic locking), accelerated mutual-kNN & Zotero batch hydration with worker-thread offloading in desktop Sidebar QA; moved full-document translation to a cross-tab manager with `TaskCenter` cancel & `beforeunload` abort, and decoupled Reader/Graph hot paths; enforced 6 Electron Fuses (`NODE_OPTIONS`/`--inspect` disabled, `runAsNode: true` preserved for MCP), added a high-risk IPC schema coverage ratchet, upgraded `electron@42.11.18` / `adm-zip@0.6.1` / `@tiptap/*@3.35.2` / `vite@8.4.4` / `electron-builder@26.18.1` to 0 high/critical prod vulnerabilities, fixed `updateCommands` `isUpdateAvailable` handling, and hardened `build.yml` / `release.yml` ordering & overwrite protection.
- **v0.6.10**: Fixed **red KaTeX parse errors on formulas inside nested lists (`remark-math` `data.hChildren` desync + indented `$$...$$` downgrade)** and upgraded **sidebar research-mode usability and prompt guidance (one-click empty run, dynamic placeholders/starter skeletons, and full-width discovery entries)**. Added `syncRemarkMathNodeValue` so both `remarkPreprocessKatex` and `remarkFixGluedLatex` synchronize `node.data.hChildren` alongside `node.value`, restoring inline `\tag{...}` fallback, `eqnarray` conversion, legacy font normalization, and glued-command cleanup across all three `ReactMarkdown + rehype-katex` renderers; upgraded `normalizeMarkdownMath` with active list-indent tracking so 4–6 space indented `$$...$$` blocks inside nested lists expand as display math while preserving list hierarchy and top-level indented code blocks; categorized the 6 built-in research modes via `inputPolicy` (`optional` one-click run with retrieval-friendly `defaultPrompt` for `/xray`, `/card`, `/audit`, `/synthesize`; `required` with fill-in-the-blank starter templates for `/idea`, `/polish`), added single-to-adaptive quick toggle and `selected` 0-paper reminders to `QaResearchModeBar`, enriched `/` menu descriptions & `summary` search, added empty-state research-mode cards, a wide-bar (`>540px`) research-mode selector popover, and optional guidance fields in custom skill settings.
- **v0.6.9**: Accelerated and hardened the reader's **AI visual block repair pipeline (controlled concurrency, serialized batch writes, vision preset picker, true in-flight cancellation, and page-batched WebP cropping)** while fixing two batch-repair defects. Added `aiRepairBatchRunner.ts` (default concurrency `3`, selectable `1–4` with persisted preference, page-ordered dispatch, HTTP `429` single-concurrency backoff retry, and fast circuit-breaking on `401`/`403`/vision-unsupported/storage failures); added a serialized write queue and atomic `saveOverridesBatch` in `useBlockReparseOverrides` to prevent concurrent write loss; upgraded the `BlockViewer` repair dialog with a vision-model selector, optional `reasoning_effort=low` fast mode (off by default for third-party gateway compatibility), live in-flight/saved/failed telemetry, retry-failed-only action, and a frozen initial-batch snapshot that eliminates target-count drift during repair; added `handleRetranslateBlocks` to retranslate all previously translated repaired blocks once after the batch finishes instead of silently skipping behind the single-block `translating` lock; added sender-scoped `reparse_block_cancel` IPC (allowlisted and schema-registered) to abort in-flight HTTP requests immediately on stop; and added `getPdfPageBlockCropDataUrls` in `pdfBlockCrop.ts` with single `getPage` reuse per page, `WebP 0.90` (JPEG/PNG fallback) encoding, and block-type scale tiering (`2.75x` for equations/tables/figures, `2.0x` for prose paragraphs).
- **v0.6.8**: Fixed **45° diagonal layout collapse on fresh/multi-component Knowledge Graphs, stale `v2` position-cache poisoning, coincident non-zero incremental coordinates, and stale-snapshot perspective switches**. Added component-aware degeneracy detection (`isDegenerateGraphTopologyLayout`, checking every connected component with `>= 4` nodes in addition to the full graph) and deterministic 2D spiral fallback (`buildDeterministic2DFallbackPositions`) so isolated nodes tiled around a collapsed main component can no longer mask 45° diagonal degeneracy; updated `graphLayoutHeadless.ts` to discard degenerate non-zero inputs, jitter coincident non-zero coordinate buckets, and validate/retry *before* `packDisconnectedComponents`; upgraded position storage to `paperquay-graph-positions-v3` with automatic `v1`/`v2` legacy cache cleanup and universal post-layout degeneracy recovery; hardened `KnowledgeGraphWorkspace` with a `loadRequestKey` stale-snapshot guard, expanded `graphScopeKey` (including active edge types and semantic thresholds) to trigger relayout on scope/edge changes, added occupied-bucket collision avoidance for incremental nodes, and drained `pendingLayoutRef` inside `ResizeObserver`.
- **v0.6.7**: **Library quality tiering & Smart Views, 44-tool MCP batch governance & lineage graph, institution-perspective Knowledge Graph, robust Markdown table pasting, and verified QA-to-note anchor distillation**. Added paper `tier` (`T1`/`T2`/`T3`/`ref`/`archive`), multi-tag `AND`/`OR`/`NOT` filtering, SQLite-backed Smart Views (`saved_views`), and dynamic Smart View selection in the reader RAG scope popover; added per-category `default_rag_enabled` defaults and recursive lossless category RAG membership toggles; shipped `normalizePaperYear`, `titleZh` mirror dedup fixes, and canonical `noteStore` `paperId` migration; upgraded multi-line Markdown table parsing and desktop paste interception (`markdownPaste.ts`); added `authors.ror_id`, `author_aliases`, per-author OpenAlex affiliation backfill, shared `authorIdentity.cjs`, the `institution` Knowledge Graph perspective, and live `graph` external-write refresh; expanded MCP to **44 tools (27 read-only, 17 write)** and **7 Prompts** (`set_papers_rag_enabled`, `batch_update_papers`, `get_library_graph_summary`, `list_graph_relations`, `manage_graph_relation`, `paperquay_lineage_graph`, enhanced `search_papers` up to `limit: 200`, `create_note` verified `anchors[]` & `fromQaSessionId`, and `list_qa_sessions` `undistilledOnly`), with 3 updated companion Skills and 3 new reference guides.
- **v0.6.6**: Made **knowledge-base exclusion lossless—preserving existing RAG indexes and restoring them immediately on re-include—and added a manual "Clear index" action in the paper details panel**. Both desktop `library_set_rag_membership` and MCP `update_paper({ ragEnabled: false })` now keep `rag_chunks`, `rag_indexes`, and `rag_document_vectors` intact (retiring startup excluded-index deletion while preserving per-paper write locks and index cleanup on paper deletion); closed every downstream exclusion filter (desktop knowledge-graph `related_by_embedding` edges, graph/toolbox `rag_document_vectors` model selection, MCP `get_library_overview` stats & `pickVectorDimension`, `get_paper_brief` excluded state with preserved-index metadata, `get_paper_outline` RAG fallback, and direct `getChunkContext`); removed confirmation dialogs for single and batch exclude/include toggles; added a confirmed "Clear index" button (`library_clear_paper_rag_index`) in `PaperRagPanel` whenever stored index entries exist.
- **v0.6.5**: Fixed **MCP `update_paper` `ragEnabled` support, note tag pollution from `noteAnchorBlock` snapshots & block-header selection edges, knowledge-graph 45° diagonal collapse on topic community switches, and the v0.6.4 Notes Vault `pathPolicy` upgrade authorization deadlock**. Exposed `ragEnabled` (boolean) on MCP `update_paper` with atomic transactional writes (preserving `savePaper` overwrite guards and clearing paper RAG chunks/indexes when disabled while keeping PDFs, MinerU cache, and notes); switched note tag extraction to structured `contentJson` traversal skipping `noteAnchorBlock`, reference nodes, `codeBlock`, and inline `code` marks so legacy polluted tags like `#4` stay deleted; hardened `[data-pq-selection-ignore="true"] *`, fixed neighboring floating-header `blockId` over-collection, and added `select-none` to excerpt/preview card headers; fixed headless Cytoscape `layout: { name: 'preset' }` initialization, added scope-aware full relayout + `fit` for community/facet switches, and added collinear degeneracy guards & cache self-healing; added stable `NOTE_VAULT_UNAUTHORIZED` error codes, included `notesVaultDir` in `path_authorization_status` (strict `.paperquay-vault.json` write probe), auto-reprompted directory authorization on Notes Vault sync, and added Vault directory management & authorization warnings under Settings → General → Notes & Vault.
- **v0.6.4**: **RetainPDF v5.0.7+ compatibility & stage retries, MCP protocol hardening (39 tools / 4 Resources / 6 Prompts), self-contained Agent Skills router, and sidebar QA research skills**. Fixed `safe:v1:` encrypted credential failures with `capabilities` + whitelisted `credential_ref` reuse and encrypted PaperQuay overrides, preserved `workers=0`/`compile_workers=0`, mapped full `RenderInput` + `ocr/translation.options`, distinguished `degraded` health vs simple service, fixed create/cancel races & 5-step polling backoff, and shipped `stage-actions`, `retry-stage` (in-place rerender / translation retry / full reprocess / `allow_partial_export`), `409 derived_job_active` background takeover, `Idempotency-Key`, and side-by-side PDF download; hardened MCP with `2025-06-18` negotiation, `structuredContent`, pre-dispatch strict argument validation with spelling suggestions, structured error envelopes, 4 new read-only tools (`list_paper_figures_and_tables`, `get_papers_brief`, `list_qa_sessions`, `get_qa_session`), 4 Resources, 6 Prompts, `search_knowledge_base(paperIds)`, and `read_paper_content(blockId/chunkId, around, maxChars)`; upgraded the 5 self-contained Agent Skills with a `paperquay-research-workflow` router (`manifest.yaml` + 6 `references/` + `skillsContract.test.mjs`); added 6 built-in clean-room sidebar research modes (`/xray`, `/card`, `/audit`, `/synthesize`, `/idea`, `/polish`, 0 extra tokens for default QA), L1>L2>L3 prompt layering with real token budgeting, programmatic `locatorState` + `<5ms` deterministic evidence audit, provenance-preserving multi-paper `/synthesize` Map-Reduce, and validated custom declarative research skills with JSON/YAML import/export.
- **v0.6.3**: **6-batch / 44-item comprehensive remediation, performance, architecture & quality-gate milestone**. Hardened `pathPolicy` and Notes Vault boundaries (eliminating `dataDir` write escapes and `2^N` conflict storms); fixed adaptive multi-round QA `selected` scope, streaming/protocol races, 500k selection downstream guards, and Map-Reduce cancellation, and shipped Adaptive QA Batch 4 read-only tools (figure vision with `supportsVision` forwarding, notes/annotations, graph neighbors) plus atomic QA session cascade deletion across desktop and MCP; unified Desktop ↔ MCP `native-library:` identities, MinerU v1/v2/`middle.json`, and `parse-edits` hash keys, eliminated pseudo-read-only writes, aligned multi-language translated PDFs, concurrency TOCTOU, `sync-mcp-config`/`mcp-doctor`, and CI gates; optimized `BlockViewer` memo caching, Local RAG abort/worker serialization, MathML table formulas, PDF.js cleanup, SQLite `busy_timeout`/transactional vector compaction, lightweight main-process queries, and added explicit local-check "Check Parse-Updated Indexes" entries (keeping `mineru-chunks-v6`); fixed secret-cache rollback, unified single Settings window, note wordCount/FTS/slash search, graph/library state bugs, and full WCAG AA contrast; split 4 God Modules (`<= 800` lines each), consolidated 6 duplicate utility groups, reached 100% `checkJs` across `electron+bin` (123/123) and `src/shared` (19/19), cleared all 184 ESLint warnings (`--max-warnings 0`), removed dead `sql.js`/`sql-wasm.wasm`, and completed isolated Windows packaged-app acceptance (0 `axe` violations).
- **v0.6.2**: removed **reader multi-block, cross-viewport drag-copy, and excerpt distillation length caps** (Batches 1–4). Removed silent low caps across multi-block extraction (15 blocks / 12k chars), PDF text selection (2k chars), PDF single-block click (4k chars), and structured selection (12k chars) in favor of a `500,000`-char anti-OOM ceiling, fixed the oversized single-block empty-payload bug, and separated auto-translation protection (`AUTO_TRANSLATE_SELECTION_MAX_CHARS = 3,000`); added selection-anchored virtual window pinning (`DEFAULT_MAX_PINNED_SELECTION_SPAN = 120` blocks) in `BlockViewer` so long drag selections and `Ctrl+C` never drop scrolled-off anchor blocks, plus context-menu "Select all blocks in section/page" and cross-page PDF text-layer gap detection; eliminated 2× duplicate `blocks`/`excerpt` payloads in `aiCommands.cjs`, added shared `tokenBudget.cjs` and math/table-safe `noteDistillChunking.cjs`, upgraded to `note-distill-prompt-v4` with automatic Map-Reduce chunked distillation and explicit `NOTE_DISTILL_OUTPUT_TRUNCATED` diagnostics; preserved `blockIds` and `pageEndIndex` in `noteStore.cjs` and added scale badges plus scrollable long-source snapshots in `NoteDistillPreviewPanel` and `NoteAnchorBlockView`.
- **v0.6.1**: reader **clean cross-block selection, high-fidelity formula copy & multi-block excerpt distill v3**, plus **sidebar QA adaptive multi-round retrieval**. Isolated all 10 non-prose UI element groups (`data-pq-selection-ignore="true"` + `select-none`), added KaTeX-aware selection serializer `blockSelectionSerializer.ts` and `Ctrl+C` copy interceptor (restoring `$...$` / `$$...$$`, GFM tables, and multi-block `blockIds[]` / `pageRange`); added multi-block selection mode (`Ctrl/Cmd+click`, `Shift+range`, toolbar toggle, context menu), floating action dock, and canonical `blockSourceExtractor.ts`; upgraded excerpt distill to `note-distill-prompt-v3` (5 `distillMode` presets, structured block/section context, `\t`/`\r` LaTeX JSON guard), refactored `NoteDistillPreviewPanel` with auto-generate on open, block toggling, per-block vision re-identification, Markdown/KaTeX rendered preview, and selectable `suggestedTags`; added bounded read-only `qaAgenticLoop.cjs` (`EvidenceRegistry` monotonic `[Sn]`, 6 core read-only tools, `qa-prompt-v3`, reasoning/Responses tool-calling hardening & 400 fallback to single-round, default `single` toggleable to `adaptive`, `maxRounds = 4`, 16k-token budget), sidebar `RetrievalTraceBlock`, and citation folding beyond 12 items.
- **v0.6.0**: recognition quality milestone—local `PDF.js` lossless `U+FFFD` recovery, encoding/ligature normalization, pre-parse health probing, and MinerU cache hygiene (Batches 1–4, validated on a 209-paper read-only corpus replay). Added zero-`require` `pdfjsBlockRepairCore.cjs` and derived sidecar `pdfjs_repair_patch.json` (original `content_list_v2.json` stays read-only; `parse-edits` keep raw-block fingerprints and top precedence) using 4-tier bbox/anchor recovery to restore missing Plane-1 math letters as inline LaTeX alongside split-word and same-block `ff`-drop co-repair (`93.8%` across 6 representative papers, `30/30` on the target reference paper, `569/569` strict KaTeX valid). Fixed inline math/prose boundary spacing (`20,602 → 0`, keeping CJK tight per D4) and preserved `$...$` in figure/table captions and footnotes (`0 / 3,254` missing). Reduced strict KaTeX failures to `37` (`31` unique, `0` self-harm, `1,369 ms`). Added context-aware Symbol/Wingdings/Adobe PUA mapping (`2,513 → 0`), UCS-2 truncated math restoration (`130 → 0`, preserving `3/3` real Hangul), unusual whitespace/noncharacter normalization (`6,493 → 0`), corpus-audited closed `ff`-drop wordlist repair (`8,115 → 0` across 48 papers), and conservative inline compound-hyphen tightening. Added multi-page `PDF.js` pre-parse health probe (auto-OCR upfront only on scans/broken CMaps), post-parse quality summary & `layout.json` tail metadata in manifests, library single/batch probe parity, reader residual-`U+FFFD` diagnostic banner with jump & controlled vision AI re-parse (`block-reparse-v3`), ZIP binary UTF-8 skip & optional `skipOriginPdf`, reparse UUID backup/cleanup, preview-then-confirm Settings cache orphan pruning (`357.4 MiB` reclaimable in dry run), and unified sidecar overlay across preview, summary, RAG indexing, and MCP outline/figure lookups.
- **v0.5.7**: denoised library paper cards into a unified stacked list with zero accessibility violations. Replaced floating shadowed per-row cards with a single bordered stacked list and `1px` hairline dividers (virtual row height `92px` / compact `56px`), restructured each row into 3 clean tiers (title / `authors · publication` / unified status & tag strip), and stacked trailing `year / date added` with `tabular-nums`. Applied clear `badge-chip-pill` morphology: suppressed default negative pills (`MinerU Not Parsed`, `No Overview`) and raw disk PDF paths, kept positive `Parsed` / `Overview` as hairline dot-pills, elevated missing PDFs to an exception pill, differentiated interactive RAG triggers as rounded-rect dropdown chips (`ChevronDown` + `aria-expanded`), and rendered user tags as flat neutral micro-rounded tags (capped at 3 + `+N` badge). Hid disabled drag handles outside manual sort, tightened compact density to 2 crisp lines, removed the bright-blue unread heatmap bar, fixed `PaperDetailsStatusBar` `StatusChip` contrast (`--pq-text` + tinted semantic icons), and moved `[data-paper-row-id]` to a sibling stretched overlay trigger to eliminate `nested-interactive` (`0` axe violations across light, light multi-select, and dark themes).
- **v0.5.6**: two deep quality & integration sweeps—**recognition cleaning & normalization** plus **MCP retrieval fidelity & zero-friction setup**. Narrowed LaTeX control-word merging, preserved trailing `\ }` and legacy font outer braces, added `\mathbfit`/`\textdegree`/`\textmu`/`\framebox`/`\eqref`/`\ref` macros, converted multi-`\tag` display equations to inline labels, and rewrote `\left`/`\right` balancing with a recursive nested-environment stack (strict KaTeX failures across 118,391 real formulas dropped `231 → 85`, self-inflicted regressions `40 → 0`). Fixed `<`/`>` table truncation (`27 → 0`) and non-idempotent math blocks (`8 → 0`). Added zero-`require` `src/shared/typographyNormalize.cjs` for dual-layer normalization (standalone `rag_chunks_fts` with symmetric math-alphanumeric folding), skipped OCR heuristics on manual/AI-reparsed blocks, filtered `page_aside_text`, and retained both figure captions and footnotes. Unified MCP 3-way note-link stats with read-only `notes_fts` health checks, `read_paper_content` `sourceType: "auto"` per-page dedup & range/offset pagination, dual `pageIndex`/`pageNumber` fields, soft `ignoredParameters` warnings, FNV-1a-64 outline `parse-edits` fingerprint verification, `mineru-chunks-v6` / `summary-prompt-v6` (preserving numerical contradictions), `bundle-manifest.json` `schemaVersion: 2`, and env-free launchers (`paperquay-mcp.cmd` / `paperquay-mcp.sh`).
- **v0.5.5**: fixed intermittent reader side-chat input lockouts and completed paper-figure insertion into notes. Scoped PDF.js annotation global keyboard/clipboard/drop listeners (resetting hidden tabs and blocking accidental image-stamp activation), hardened IME composition & draft clearing, added structured drag-and-drop & menu insertion of structure-block and raw PDF figure crops with captions/provenance, bounded image optimization, and safe Vault Markdown image round-tripping (`src`/`alt`/`title`).
- **v0.5.4**: added slot-level layout-preserving HTML table translation. Extracts leaf table cells while skipping pure numbers, unit values, formulas, and variable symbols; preserves `rowspan`/`colspan`, multi-row headers, inline emphasis, `<br>`, and cell formulas; removed the 32-row table truncation with isolated sub-batching; renders translated, bilingual, and Markdown tables with three-line academic styling and horizontal scroll wrappers.
- **v0.5.3**: rebuilt two-layer fake `<sub>`/`<sup>` sanitization for MinerU baseline jitter and tightened regex boundaries across drop-caps, glued LaTeX, inline math wrapping, list splitting, and secondary sanitizers.
- **v0.5.2**: refactored app and reader settings with grouped navigation (`Workspace` / `Parsing & AI` / `Data & System`), flat 3-layer card hierarchy (removing nested shadows), accessible `role="switch"` and `SettingsOptionGroup` (`radiogroup`) primitives, and completed missing Chinese strings in AI model settings.
- **v0.5.1**: MinerU API v4 contract & split/merge hardening, unified KaTeX academic macros with graceful degradation, HTML table cell/caption KaTeX & Rendered/Screenshot/Compare switching, academic typography (AAA body contrast, Sans/Serif toggle, `76ch` measure, three-line tables, zero-shift floating capsule), high-DPI `pdfBlockCrop`, cross-page continuations, and MCP `2025-03-26` negotiation & tool `annotations` across all 35 tools.
- **v0.5.0**: RAG v2 (Chinese & table-preserving chunking, cosine `vec0`, short-term `exact` fallback, conditional query rewriting), unified prompt registry & side-chat UX upgrades, SQLite QA session storage with cross-paper global chats, Knowledge Graph v2 (section-weighted document vectors, adaptive ABTT mutual-kNN, full local citations, Louvain topic communities), and the 35th MCP tool (`get_paper_graph_neighbors`).

See [CHANGELOG.md](./CHANGELOG.md) for the full history and [Releases](https://github.com/Dongyurocket/PaperQuay/releases) for installers.

---

## Features

| Module | Capabilities |
| --- | --- |
| Library | SQLite stores papers, authors, categories, tags, attachments, notes, annotations, and settings; import PDFs by drag and drop and confirm metadata; copy, move, or keep files in place; denoised stacked-list paper cards (WCAG AA & zero `nested-interactive`), multi-select actions, composable filters, and explicit local-diff "Check Parse-Updated Indexes" |
| Metadata | OpenAlex lookup by DOI or title with Crossref fallback; LLM extraction from the first page for unmatched Chinese papers; author affiliations, ORCID, paper language, citation keys, and BibTeX export |
| Categories and tags | Nested categories, drag-and-drop ordering, tags, favorites |
| Parsing | MinerU API v4 cloud & self-hosted endpoint support; multi-page `PDF.js` pre-parse health probe (auto-OCR upfront only on scans/broken CMaps), local `PDF.js` lossless `U+FFFD` recovery sidecar (`pdfjs_repair_patch.json`, original JSON untouched), post-parse quality summaries, residual-`U+FFFD` diagnostic banner & `block-reparse-v3`; global and per-paper model (`vlm`/`pipeline`), language, and forced-OCR overrides; controlled multi-key concurrency, polling backoff retries, cloud 200-page/200 MB splitting, self-healing image references, and preview-then-confirm Settings cache orphan pruning |
| Reader | Linked PDF and block views, annotations, reading heatmap, windowed rendering, immersive mode, zero-shift floating block capsule, Sans/Serif toggle, `76ch` measure, three-line tables with cell/caption KaTeX & Rendered/Screenshot/Compare switcher, unified KaTeX academic macros & LaTeX copy; fake `<sub>`/`<sup>`, inline math spacing, caption/footnote `$...$`, PUA/UCS-2/`ff`-drop & dual-layer typography cleanup, `page_aside_text` filtering & figure caption+footnote retention; clean cross-block selection (10 non-prose UI groups excluded) & `Ctrl+C` LaTeX/GFM copy; multi-block selection (`Ctrl/Cmd+click`, `Shift+range`, select all blocks in section/page) with 120-block virtual window pinning (low caps removed, 500k anti-OOM ceiling); direct high-DPI `pdfBlockCrop`, cross-page continuations, per-block AI re-parsing & manual edits, and drag/menu figure insertion into notes |
| Translation | Full-text translation with v2 hash-verified block cache (continuation-aware batching); slot-level layout-preserving HTML table translation (keeps `rowspan`/`colspan`, multi-row headers & formulas, no 32-row truncation, isolated sub-batches, zero requests for numeric-only tables, `<`/`>` safety, and three-line rendering in translated/bilingual modes); selection translation (independent 3,000-char auto-translate guard), batch & standalone title translation, glossary and domain style rules, RPM throttling; multi-language translated-PDF attachments and Windows RetainPDF v5.0.7+ integration (`capabilities`/`credential_ref` plaintext-free reuse & encrypted overrides, `stage-actions`/`retry-stage` translation retry / in-place rerender / full reprocess / partial export, `409 derived_job_active` background takeover, and side-by-side PDF download) |
| Overviews | Background, problem, method, experiments, findings, conclusions, and limitations saved by section with context-window-aware trimming and source contradiction preservation (`summary-prompt-v6`); cached overviews open instantly |
| Reader Q&A | SQLite-backed sessions with cross-paper global chats and cross-session search; scoped PDF.js annotation listener guard & IME-safe input; supports default **single-round RAG** and **Adaptive Multi-Round Retrieval** (2–6 max rounds, up to 9 bounded read-only tools incl. `read_paper_figure` with `supportsVision`, `search_notes_and_annotations` `[N*]`/`[ANN*]`, `get_paper_graph_neighbors`, collapsible `RetrievalTraceBlock`, citation folding beyond 12); 6 built-in clean-room **sidebar research skills** (`/xray`, `/card`, `/audit`, `/synthesize`, `/idea`, `/polish`, 0 extra tokens for default QA, L1>L2>L3 prompt layering + real token budgeting, programmatic `locatorState` + `<5ms` deterministic evidence audit, provenance-preserving multi-paper `/synthesize` Map-Reduce, and custom declarative skills with JSON/YAML import/export); `[S1]` citation badges with hover previews & cross-paper jumps, streaming thinking collapse, retry/edit/delete turns, image paste & one-click figure/table/equation prompts, `@page/@refs/@notes/@annotations`, sandboxed HTML math/citation rendering, and mode-mapped `pageKind` save/append to notes |
| Notes | Tiptap rich text, 8 page kinds and 11 templates, wiki links, tags, paper references, excerpt cards (`note-distill-prompt-v4`: 5 distill modes, multi-block management, KaTeX rendered preview, automatic chunked Map-Reduce when exceeding context budget, multi-block `blockIds`/`pageEndIndex` persistence, scrollable long-source anchors), citation styles, note graph, drag/menu paper-figure insertion with captions & size optimization, Obsidian-compatible vault (with safe image round-trip and path boundary hardening), and BM25 + batched KNN hybrid search |
| Local RAG | Cosine vector KNN + standalone `rag_chunks_fts` (symmetric math-alphanumeric folding) + short-term exact fallback + RRF hybrid search; `mineru-chunks-v6` Chinese, table-preserving, `page_aside_text`-filtered, `pdfjs_repair_patch.json`-overlaid, cross-page continuation-merging chunking with word-boundary overlaps and per-paper diversity quota; paper-level status filter, batch build/update/retry, auto-retry, and explicit local-diff "Check Parse-Updated Indexes" |
| Knowledge graph | Paper, note, tag, category, and citation nodes; section-weighted document vectors and adaptive ABTT mutual-kNN semantic edges with bridge preservation and explanations; full local citations, Louvain topic communities, faceted filtering, note health integration, BFS radial layout, LOD, and one-click community cross-paper Q&A or reading-list note generation |
| Zotero | Reads a temporary copy of `zotero.sqlite`; full import or selective sync after browsing and filtering |
| Backup | Password-protected single-file `.pqbackup` export and import (`Full Migration`, `Daily Backup`, or `Custom`) including SQLite QA sessions, parse edits, caches, and cross-machine path remapping, with a rollback point after restore |
| Other | Light and dark themes (full light-theme WCAG AA semantic contrast ≥ 4.5:1), unified single settings window (`Workspace` / `Parsing & AI` / `Data & System`), command palette (`Ctrl+K`), and in-app update checks |

See the [User Manual](./docs/USER_MANUAL.zh-CN.md) for operating instructions.

### Reading and Q&A

<p align="center">
  <img src="./docs/assets/reader.png" alt="PaperQuay reader with PDF, structured blocks, and document Q&A" width="1200"><br>
  <sub>PDF, structured blocks, and document Q&A stay linked on one page.</sub>
</p>

### Notes and relations

<table>
  <tr>
    <td width="50%"><img src="./docs/assets/notes.png" alt="PaperQuay notes workspace"></td>
    <td width="50%"><img src="./docs/assets/graph.png" alt="PaperQuay note graph"></td>
  </tr>
  <tr>
    <td align="center"><sub>Rich-text notes, templates, and outline</sub></td>
    <td align="center"><sub>Wiki links and paper relations</sub></td>
  </tr>
</table>

---

## Download and Install

Download the Windows x64 `.exe` from [GitHub Releases](https://github.com/Dongyurocket/PaperQuay/releases).

Since 0.4.24, only Windows x64 is released, maintained, and tested. macOS and Linux can be built from source; older platform installers remain in Releases.

### Quick Start

1. Open **Settings → AI Models** and enter an OpenAI-compatible base URL, API key, and model.
2. Set the paper storage folder and import mode under **Library & Zotero**.
3. Enter a MinerU API token under **Document Parsing**. Configure an embedding endpoint if you want local RAG.
4. Drop in PDFs and confirm their metadata.
5. Create categories, add tags, and start reading.

Optional external services:

- OpenAI-compatible API: translation, overviews, Q&A, and block re-parsing.
- MinerU: structured parsing.
- Embedding API: RAG and semantic note search.
- OpenAlex / Crossref: metadata lookup with network access.

---

## MCP and External Agents

PaperQuay ships an MCP stdio server with `2025-06-18` / `2025-03-26` / `2024-11-05` protocol negotiation, session-level `structuredContent` (for `>= 2025-03-26`), and standard tool `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), letting external agents read local SQLite data directly. It exposes **46 tools (28 read-only, 18 write)**, **4 MCP Resources**, and **7 MCP Prompts**.

- **Read-only search (25)**: `get_library_overview`, `search_papers`, `get_paper_details`, `get_paper_brief`, `get_papers_brief`, `get_paper_outline`, `get_paper_graph_neighbors`, `get_library_graph_summary`, `list_graph_relations`, `search_knowledge_base`, `read_paper_content`, `read_paper_figure`, `list_paper_figures_and_tables`, `list_paper_references`, `export_citations`, `list_annotations`, `list_qa_sessions`, `get_qa_session`, `search_notes`, `get_note`, `list_note_tags`, `list_note_folders`, `list_categories`, `preview_delete_papers`, `preview_pdf_filename_normalization`
- **Zotero (3 read + 1 write)**: `zotero_list_collections`, `zotero_search_items`, `zotero_preview_sync`, `paperquay_sync_from_zotero`
- **Library & graph writes (11)**: `import_pdfs`, `manage_category`, `set_paper_categories`, `set_papers_rag_enabled`, `update_paper`, `batch_update_papers`, `manage_graph_relation`, `delete_papers`, `attach_translated_pdf`, `remove_translated_pdf`, `normalize_pdf_filenames`
- **Note maintenance (6)**: `create_note`, `update_note`, `delete_note`, `create_note_folder`, `rename_note_folder`, `delete_note_folder`
- **MCP Resources (4)**: static resources `paperquay://library/overview` and `paperquay://notes/charter` (bundled offline), plus dynamic templates `paperquay://paper/{paperId}/brief` and `paperquay://paper/{paperId}/outline`
- **MCP Prompts (7)**: `paperquay_xray_paper`, `paperquay_build_paper_card`, `paperquay_mece_synthesis`, `paperquay_forensic_audit`, `paperquay_idea_stress_test`, `paperquay_prepare_evidence_packet`, `paperquay_lineage_graph`

When the desktop app is running, write tools refuse to write by default. Pass `allowWhileAppRunning: true` and the version you read for checked parallel writes. Stale versions return `PAPER_CONFLICT`, `CATEGORY_CONFLICT`, or `NOTE_CONFLICT`.

Set `PAPERQUAY_MCP_WRITE=off` for a read-only server. Set `PAPERQUAY_MCP_EMBEDDING=off` to disable network requests for vector search. All tools enforce pre-dispatch strict argument validation—unknown keys, missing required fields, or type/enum/range errors return structured error envelopes (`INVALID_ARGUMENTS` with spelling suggestions, `retryable`, and `recoveryHint`). Outline, brief, annotation, and figure tools expose both 0-based `pageIndex` and 1-based `pageNumber`; `search_knowledge_base` supports either `paperId` or multi-paper `paperIds` (up to 30); `read_paper_content` defaults to `sourceType: "auto"` (per-page `mineru-markdown` with `pdf-text` fallback) and supports closed page ranges (up to 20 pages), `offset` pagination, `blockId`/`chunkId` + `around` neighborhood reads, and `maxChars` budgeting, with unified `locatorState`.

**Setup**: the installer bundles the 46-tool MCP server (with `schemaVersion: 2` source-graph manifest and env-free launchers `paperquay-mcp.cmd` / `paperquay-mcp.sh`) with no separate install required. In the installed app, open **Settings → MCP Service**, choose **Standard** (`PaperQuay.exe` + `ELECTRON_RUN_AS_NODE=1` running `resources/paperquay-mcp/server.cjs`) or **Env-free compatible** (`cmd.exe /d /c paperquay-mcp.cmd` on Windows, for clients that disallow `env`), and copy the Proma, Claude / Cursor / Antigravity, or Codex snippet without installing Node.js. In development, Settings auto-detects the absolute path of system Node.js (≥ 22.13) to run `bin/paperquay-mcp.cjs`.

**Running MCP from source** (Node.js ≥ 22.13): clone the repository and add the snippet below to your agent config, pointing `--data-dir` to your local PaperQuay data directory (auto-detected if omitted):

```json
{"servers":{"paperquay":{"type":"stdio","command":"node","args":["<repo>/bin/paperquay-mcp.cjs","--data-dir","<data-dir>"],"enabled":true}}}
```

The [`skills/`](./skills) folder contains five self-contained companion skills (single source of truth, free of bare repo-relative paths and verified by `tests/skillsContract.test.mjs`):

- `paperquay-knowledge-search`: evidence, outline, annotation, citation, and graph-neighbor search (with `references/evidence-and-locator.md`).
- `paperquay-notes`: note/folder maintenance and QA distillation (with `references/notes-charter-summary.md` and `references/qa-distill-and-overview-refresh.md`).
- `paperquay-zotero-sync`: preview, then sync.
- `paperquay-library-manage`: library writes, tiering, and RAG hygiene (with `references/tiering-and-rag-hygiene.md`).
- `paperquay-research-workflow`: self-contained research workflow router (`manifest.yaml` + 7 progressive-disclosure `references/*.md` including `lineage-graph` and the `Evidence Packet` handoff contract).

### Installing Skills from GitHub

Skills are not installed automatically with MCP and should be synced to your agent's skills directory:

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<agent-skills-dir>"
node PaperQuay/scripts/sync-skills.cjs --check --target "<agent-skills-dir>"
```

Run `npm run skills:sync` when editing repository skills (recursively copies `manifest.yaml` and `references/` with content-hash metadata to auto-detected local skill targets, or accepts `--target` / `--all`), `npm run mcp:sync-config -- --init-proma=<workspace-dir>` (optionally with `--env-free`) to initialize a Proma config with automatic `.bak` backup, and `npm run mcp:doctor` to verify version, tool count, documentation version/count parity, repo bundle source graph, read-only `notes_fts` health, skills sync status, and external client configs (Antigravity, Claude Code, Codex, Cursor, Proma, including env-free launchers and installed bundle hashes).

See the [MCP Integration Guide](./docs/MCP_AGENT_INTEGRATION.md) for parameters, Resources/Prompts, client configuration, and retrieval modes.

---

## Architecture

The Electron main process handles the filesystem, IPC, SQLite persistence, Zotero import, updates, and packaging. The React renderer handles the UI. PDFs use PDF.js, notes use Tiptap / ProseMirror, and data lives in SQLite (Node.js built-in `node:sqlite`) with `sqlite-vec`.

| Path | Responsibility |
| --- | --- |
| `src/features/literature/` | Library, import, category tree, paper details, and RetainPDF integration |
| `src/features/reader/` | Reader, linked reading, overview, adaptive Q&A, and research skills |
| `src/features/pdf/` | PDF rendering, overlays, and annotations |
| `src/features/blocks/` | MinerU block rendering, clean selection, and multi-block selection |
| `src/features/notes/` | Tiptap notes workspace and extensions |
| `src/shared/` | Shared cross-process modules (typography normalization, PDF.js repair core, research skills, prompt versions) |
| `src/services/`, `src/platform/electron/` | Renderer IPC wrappers |
| `electron/` | Main process, preload, and backend commands |
| `bin/paperquay-mcp.cjs`, `electron/mcp/` | MCP service (modular `domains/`, Resources, and Prompts) |
| `skills/` | Companion Agent Skills (`manifest.yaml` and `references/`) |
| `tests/` | Automated tests |

---

## Local Development

Requirements: Node.js 22.18 or newer (CI uses Node.js 24).

```bash
npm ci                   # install dependencies
npm run dev              # start the desktop app in development
npm run lint             # run ESLint
npm run build            # bundle preload, type-check, and build the frontend
npm test                 # run tests
npm run electron:build   # build the desktop installer
```

See the [Development Manual](./docs/DEVELOPMENT.zh-CN.md), [UPSTREAM.md](./docs/UPSTREAM.md), and [RELEASE.md](./docs/RELEASE.md) for upstream sync and release steps. See [CONTRIBUTING.md](./CONTRIBUTING.md) to contribute.

---

## Data and Privacy

PaperQuay is local-first. The library, notes, and RAG index are stored in local SQLite databases, and PDFs stay in the folder you choose. AI and embedding requests go only to the endpoints you configure.

The full `.pqbackup` archive contains configuration and API keys, the three databases, referenced PDFs, knowledge-graph relations, reading state and annotations, the notes vault, and MinerU / translation / summary caches. The smaller daily backup leaves out the RAG database and MinerU caches. A forgotten password cannot be recovered.

New versions cannot read old WebDAV backups. To keep that data, restore it locally with 0.4.18 or earlier, then upgrade and export a `.pqbackup`.

Do not commit local data, API keys, PDFs, parser output, databases, or backups. Report security issues as described in [SECURITY.md](./SECURITY.md).

---

## Roadmap

- **Metadata enrichment**: add arXiv and Semantic Scholar, including arXiv ID lookup and a merge prompt for preprints.
- **Scanned cover recognition**: add OCR for cover pages without a text layer and show the evidence when candidates conflict.
- **Two-way annotation and note navigation**: list the notes that cite a PDF annotation and let excerpt cards target a specific annotation.
- **Import automation**: watch a folder and queue failed imports with retryable reasons.
- **Writing hand-off**: export Markdown / LaTeX drafts, citation keys, and BibTeX for an external agent or local LaTeX workflow.
- **Optional cloud sync**: revisit opt-in end-to-end encrypted sync after the local-first model is stable.

---

## Acknowledgements

- Upstream: [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay).
- Community: discussions and feedback from [LinuxDo](https://linux.do/).
- Editor: [Tiptap](https://github.com/ueberdosis/tiptap).

## License

PaperQuay Community Edition is licensed under `AGPL-3.0-only`. If you distribute modified versions or provide them over a network, keep the license and copyright notices, mark your changes, and provide the corresponding source code. Closed-source commercial licensing, commercial support, and brand permission require a separate agreement with the maintainer. See [TRADEMARKS.md](./TRADEMARKS.md).
