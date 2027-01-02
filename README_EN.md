<h1 align="center">PaperQuay</h1>

<p align="center">
  English | <a href="./README.md">中文</a>
</p>

<p align="center">
  <strong>A local-first, open-source AI paper workspace.</strong><br>
  Read PDFs, translate full papers and tables, build structured overviews, write notes, explore knowledge graphs, search a local RAG index, and connect external agents in one desktop app.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.17.0-2563eb?style=flat-square" alt="Version v0.17.0">
  <img src="https://img.shields.io/badge/platform-Windows%20x64-4b5563?style=flat-square" alt="Windows x64">
  <img src="https://img.shields.io/badge/built%20with-Electron-47848f?style=flat-square" alt="Electron">
  <img src="https://img.shields.io/badge/frontend-React%20%2B%20TypeScript-0f766e?style=flat-square" alt="React TypeScript">
  <img src="https://img.shields.io/badge/storage-local%20SQLite-111827?style=flat-square" alt="Local SQLite storage">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--only-b91c1c?style=flat-square" alt="AGPL-3.0-only">
</p>

<p align="center">
  <a href="./docs/USER_MANUAL.zh-CN.md">User Manual (Chinese)</a> |
  <a href="#features">Features</a> |
  <a href="#recent-updates">Recent Updates</a> |
  <a href="#download-and-install">Download</a> |
  <a href="#mcp-and-external-agents">MCP &amp; CLI</a> |
  <a href="#local-development">Development</a> |
  <a href="./CHANGELOG.md">Changelog</a>
</p>

> **About this repository**: maintained by [@Dongyurocket](https://github.com/Dongyurocket) under `AGPL-3.0-only`. It focuses on structured parsing & typography cleanup, full-text/table translation & RetainPDF integration, adaptive multi-round Q&A & research modes, local RAG, knowledge graphs, PDF filename normalization, a unified MCP server & Agent-Native `pq` CLI (105 operations + 6 companion skills), and selective Zotero sync.

<p align="center">
  <img src="./docs/assets/readme-hero.svg" alt="PaperQuay Bilingual Feature Overview" width="980">
</p>

---

## What It Is

PaperQuay is built for graduate students, researchers, and anyone who reads many papers. Import, reading, translation, overviews, annotations, notes, organization, and knowledge-base search all run locally. Zotero works as an optional import source.

| Common problem | How PaperQuay helps |
| --- | --- |
| Translation interrupts reading | Full-text and table translations are cached per block; click source text to view the matching translation |
| Side-by-side reading is distracting | Keep the original PDF and jump to structured blocks or a translated PDF view only when needed |
| Notes lose their source context | Notes, tags, wiki links, and excerpt anchors stay local and jump right back to PDF locations |
| Screening many papers is slow | Generate cached structured overviews and run cross-paper Q&A or built-in research modes |
| Model choice is limited | Connect any OpenAI-compatible endpoint, model, and parameters |
| Library upkeep is manual | External agents batch-index, parse, fill metadata, tag, categorize, and clean filenames via `pq` CLI or MCP with previews and read-back |

<p align="center">
  <img src="./docs/assets/main.png" alt="PaperQuay library and details panel" width="1200">
</p>

---

## Features

| Module | Capabilities |
| --- | --- |
| Library & Asset Governance | Local SQLite storage; drag-and-drop import (copy / move / external `keep`), nested categories & tags, quality tiers (`T1`/`T2`/`T3`/`ref`/`archive`), and Smart Views; 3-worker resumable (>500 papers) local PDF identity checks, managed PDF (and translated PDF) filename normalization, and one-click undo |
| Metadata & Citations | OpenAlex / arXiv lookup by DOI, arXiv ID, or title (Crossref fallback) plus AI first-page extraction for unmatched Chinese papers; author affiliations, ORCID, citation keys, and BibTeX / RIS / CSL-JSON export |
| Parsing & Repair | MinerU API v4 support (automatic 200-page / 200 MB cloud splitting and self-hosted endpoints); pre-parse scan/encoding health probe, local garbled-text recovery, and per-block or batched concurrent (`1–16` workers, 24 MiB crop budget, 429 AIMD backoff) AI visual re-parsing |
| Reader & Translation | Linked original PDF, structured blocks, and translated PDF views; annotations, reading heatmap, clean cross-block LaTeX/table copy, and multi-block selection; block-cached full-text translation, layout-preserving HTML table translation, selection translation, and Windows RetainPDF integration |
| Overviews & Reader Q&A | Cached structured overviews (batch concurrency up to 6); SQLite-backed cross-paper chats with single-round RAG and Adaptive Multi-Round Retrieval, plus 6 built-in sidebar research modes (`/xray`, `/card`, `/audit`, `/synthesize`, `/idea`, `/polish`) and custom skills |
| Notes & Knowledge Graph | Tiptap rich-text editor (8 page kinds, 11 templates, wiki links, excerpt cards, drag-in paper figures, Obsidian-compatible conflict-safe vault); knowledge graph across papers, notes, tags, categories, institutions, and citations with semantic edges and topic communities |
| Local RAG & Zotero | Hybrid cosine vector KNN + FTS5 + exact fallback with RRF ranking (configurable embedding concurrency), plus lossless per-paper/category index pause & resume; read-only copy import or selective sync from Zotero without modifying the original database |
| Backup & UX | Password-protected single-file `.pqbackup` for full migration or daily backup (cross-machine path remapping, fail-closed restore verification, and rollback); **Oxford Archival Navy** light/dark academic themes (WCAG AA/AAA contrast), unified settings window, command palette (`Ctrl+K`), and in-app updates |

See the [User Manual (Chinese)](./docs/USER_MANUAL.zh-CN.md) for step-by-step guides.

### Reading and Q&A

<p align="center">
  <img src="./docs/assets/reader.png" alt="PaperQuay reader with PDF, structured blocks, and document Q&A" width="1200"><br>
  <sub>PDF, structured blocks, and document Q&A stay linked on one page.</sub>
</p>

### Notes and Relations

<table>
  <tr>
    <td width="50%"><img src="./docs/assets/notes.png" alt="PaperQuay notes workspace"></td>
    <td width="50%"><img src="./docs/assets/graph.png" alt="PaperQuay note graph"></td>
  </tr>
  <tr>
    <td align="center"><sub>Rich-text notes, excerpt anchors, outline, and backlinks</sub></td>
    <td align="center"><sub>Mixed knowledge graph (papers, notes, tags, and categories)</sub></td>
  </tr>
</table>

---

## Recent Updates

- **v0.17.0**: Overhauled the **Long-Document Overview & Chapter Card Engine**—added shared 3-tier anti-shadowing physical source resolution, pure read-only in-memory outline derivation for legacy indices, `barrier.writeDerived` + in-transaction CAS materialization and background cursor backfill, and `runningPersisted` zero-dirty-write guards; expanded overview concurrency to **1–32** (slow-start, 429/503 AIMD shared cooldown, commit-gated 5-state DAG, transactional batched summary persistence, `overviewLowReasoning`, and 64-chunk pagination truncation fix); shipped `overviewPlanner` (`compact`/`standard`/`detailed` granularities, fingerprint reuse, multi-level Group-and-Reduce checkpoints), IEEE/Chinese outline grammar fixes, pre-flight chapter plan preview, and explicit zero-embedding structure refresh (`rag_refresh_document_structure`) with consistent Desktop/MCP/note-export reads.
- **v0.16.0–v0.16.1**: Shipped the **Oxford Archival Navy** light/dark academic theme and new vector brand icon (`public/icon.svg`); redesigned **Settings → Agent Integration** (layered live health probe, diff preview with generation/fingerprint lock, custom Skills directories, and Codex TOML / `env-free` policy preservation); upgraded batched AI visual re-parsing (`1–16` concurrency, strict 24 MiB crop budget, 429 AIMD shared cooldown); hardened `.pqbackup` restore state machines, SQLite snapshot replacement, Obsidian Vault Stage 2/3, and citation source identity; completed Phase 5 architecture cleanup (zero-breaking split of 4 oversized frontend modules, 105-tool `electron/core/operations/*` SSOT, bundle dead-link removal, and lazy domain loading), plus fixes for RetainPDF cancel race and Windows attribute-probe timeouts.
- **v0.15.1**: Three-phase performance and memory overhaul for 1,000+ page monographs (~20,000 blocks)—Fenwick-tree `O(log N)` virtual scrolling, bounded LRU caches for KaTeX/Markdown/tables/image Blob URLs, streaming first-window Worker hydration, incremental translation cache flushing, and batched RAG Phase 1 commits.
- **v0.15.0**: Upgraded `pq` CLI to **Agent-Native CLI v2**—lazy cold start, 12/12 real streaming `--jsonl`, cross-process detached `--async` jobs (`pq job status/logs/cancel`), 100% static `pq describe --json`, output/pipeline controls (`--format`, `--fields`, `--ids-only`, `--input-json -`, `--stdin-ids`), stateful `pq session` and warm `pq repl`, `--from-preview last`, Windows PATH shadowing diagnostics & paired-shim repair (`pq doctor env`, `pq setup shim --fix`, and Settings UI controls), 6 CLI-First companion skills (including the new `paperquay-cli` entrypoint), and a 4-layer real-backend CLI test gate.
- **v0.14.3**: Added automatic `RetainPDF Lite` discovery and launch alongside 5 integration reliability fixes (re-translation conflict resolution, response-body timeouts, atomic PDF header verification, cancel guards, and stage-action binding).
- **v0.14.0–v0.14.2**: Unified external agents onto a **single-core dual full-surface catalog (105 MCP tools + `pq` CLI)**, extracted a shared pure-Node two-stage RAG indexing engine (`lexical-only` + cross-process leases), fixed library-wide automatic/batch MinerU parsing, and resolved 25 full-stack state-sync consistency issues.

See [CHANGELOG.md](./CHANGELOG.md) for the full history and [Releases](https://github.com/Dongyurocket/PaperQuay/releases) for installers.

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

Optional external services: OpenAI-compatible API (translation, overviews, Q&A, visual re-parsing), MinerU (structured parsing), Embedding API (local RAG & semantic note search), and OpenAlex / Crossref (online metadata lookup).

---

## MCP and External Agents

PaperQuay exposes two full-coverage external interfaces from a **single-core Operation Catalog**: **Agent-Native `pq` CLI v2** and an **MCP stdio server** (`2025-06-18` / `2025-03-26` / `2024-11-05` negotiation, `structuredContent`, and standard tool `annotations`), letting external agents work directly with local SQLite data. It currently exposes **105 operations (52 read-only, 53 write)**, **5 MCP Resources**, and **7 MCP Prompts**, with `PAPERQUAY_MCP_PROFILE=full|core` (`core` trims MCP to 21 high-frequency tools).

| Category | Scope | Capabilities |
| --- | --- | --- |
| Read-only search, figures & diagnostics | 52 read-only ops | Library overview, paper/note/annotation/bookmark/Q&A search, hybrid search (optional `rerank`), content & figure reads, long-document overviews & estimates, comparison matrices, graph analysis, Zotero previews, storage/duplicate/runtime diagnostics, and delete/attachment/rename/index previews |
| Indexing, parsing & asset writes | 38 write ops | Batch PDF import, two-stage RAG indexing/clearing, MinerU parsing & calibration, async job cancellation, long-document overview generation/export, full attachment lifecycle (original/translated/version/supplementary), PDF filename normalization, storage reclaim, duplicate merge, reference extraction, non-secret settings, and zero-secret encrypted backup export |
| Notes, graph, annotations & Zotero writes | 15 write ops | Note/folder CRUD, trash restore, note index rebuild, `noteStore` anchor-safe annotations & bookmarks, Q&A session management, comparison matrices, custom graph relations & author aliases, selective Zotero sync |
| Resources / Prompts | 5 resources + 7 prompts | Library overview, bundled offline notes charter, `server/capabilities` snapshot, paper briefs & outlines; built-in prompts for X-ray reading, paper cards, synthesis, audits, stress-testing, evidence packets, and lineage graphs |

### Agent-Native `pq` CLI v2 (Preferred When a Terminal Is Available)

Terminal-capable agents (Claude Code, Codex, Antigravity, etc.) should prefer `pq` CLI for zero MCP schema context overhead, no RPC call timeouts, static introspection, shell pipelines, stateful sessions, warm REPL batching, and detached cross-process background jobs. Use MCP when no terminal is available or when inline image blocks, MCP Resources, or MCP Prompts are needed.

```bash
pq doctor env --json                                 # Inspect runtime & Windows PATH / shim shadowing
pq describe paper search --json                      # 100% static command schema (no SQLite/network cost)
pq paper search --query "attention" --ids-only       # Compact/ID-only output ready for pipelines
pq session use --paper <paperId>                     # Persist session context for @paper / @note / @cat aliases
pq mineru figure @paper --out ./fig1.png             # Export figure image to file (strips raw Base64 by default)
pq index run --all --async --json                    # Launch detached background worker + pq job status/logs/cancel
pq repl --json                                       # Warm-process REPL (interactive TTY or piped NDJSON)
pq setup shim --fix                                  # Repair ~/.local/bin/pq POSIX shims shadowing pq.cmd
```

**Write guardrails and non-negotiable boundaries**:

- In default strict mode, write operations refuse writes while the desktop app is running unless `allowWhileAppRunning: true` and the observed optimistic-lock version are passed (stale versions return `*_CONFLICT`). You can also opt into autonomous parallel writes under **Settings → Agent Integration** (`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / CLI `--allow-parallel`) with Class A/B/C coordination.
- Set `PAPERQUAY_MCP_WRITE=off` for a read-only mode, or `PAPERQUAY_MCP_EMBEDDING=off` to disable network embedding calls. In `env-free` mode, PaperQuay manages only `ELECTRON_RUN_AS_NODE` and `PAPERQUAY_MCP_ALLOW_PARALLEL`, preserving user policy keys (`PAPERQUAY_MCP_WRITE=off`, Codex TOML `enabled`, etc.).
- Across all modes, external agents can never read or write plaintext secrets or credentialed endpoints, backup exports always strip secrets into encrypted `.pqbackup` archives, and writes strictly enforce `UPSERT` and excerpt-anchor preservation.

**Setup**:

- **Installed app (recommended)**: bundles `server.cjs`, `cli.cjs` (`pq` CLI), `ragWorker.cjs`, env-free launchers, and all 6 skills with no separate Node.js install. Open **Settings → Agent Integration** to run the layered live health probe (Node / MCP handshake / SQLite), switch Standard vs. Env-free mode, add/remove `pq` on user PATH or repair shadowed PATH shims in one click, and diff-preview + fingerprint-checked sync configs and built-in/custom Skills for Antigravity, Claude Code, Claude Desktop, Codex, Cursor, or Proma (creating `.bak` backups before writing).
- **From source** (Node.js ≥ 22.13): run CLI via `npm run pq -- <group> <action>`, or add the MCP config below (omit `--data-dir` to auto-detect the local data directory):

```json
{"servers":{"paperquay":{"type":"stdio","command":"node","args":["<repo>/bin/paperquay-mcp.cjs","--data-dir","<data-dir>"],"enabled":true}}}
```

<p align="center">
  <img src="./docs/assets/agent-settings.png" alt="PaperQuay Settings: Agent Integration" width="1100"><br>
  <sub>Settings → Agent Integration centralizes health probes, external MCP client sync, pq CLI PATH tools, and Skills directories.</sub>
</p>

### Companion Agent Skills

The [`skills/`](./skills) directory (also bundled under `resources/paperquay-skills/`) is the single source of truth for **six self-contained skills**:

- `paperquay-cli`: CLI-first entrypoint & environment self-healing (`pq describe`, `pq session`/`pq repl`, `--async`, `pq doctor env`/`pq setup shim`, and CLI vs. MCP routing)
- `paperquay-knowledge-search`: read-only evidence, outline, figure, comparison-matrix, bookmark, diagnostics, and graph-neighbor retrieval
- `paperquay-notes`: note/folder/trash/revision/backlink maintenance, `noteStore` annotations & bookmarks, and sidebar Q&A distillation
- `paperquay-zotero-sync`: preview-then-sync Zotero collections, items, and related notes
- `paperquay-library-manage`: batch indexing, MinerU parsing, storage reclaim, duplicate merge, full attachment lifecycle, non-secret settings, zero-secret backup, and filename normalization
- `paperquay-research-workflow`: workflow router for deep single-paper reading, paper cards, long-document overview generation/export, comparison matrices, multi-paper synthesis, audits, and lineage graphs

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --init --target "<agent-skills-dir>"
node PaperQuay/scripts/sync-skills.cjs --check --target "<agent-skills-dir>"
```

Use `npm run skills:sync` when updating repository skills and `npm run mcp:doctor` to verify tool counts, bundle integrity, PATH shadowing, skill sync, and client configs. See the [MCP Integration Guide](./docs/MCP_AGENT_INTEGRATION.md) for full tool schemas, `pq` CLI reference, Resources/Prompts, and client setup details.

---

## Architecture and Local Development

The Electron main process handles the filesystem, IPC, SQLite (`node:sqlite` + `sqlite-vec`), Zotero import, and packaging. The React + TypeScript renderer handles the UI, using PDF.js for PDF rendering and Tiptap for notes.

| Path | Responsibility |
| --- | --- |
| `src/features/` | Library (`literature`), reader & Q&A (`reader`), PDF rendering & annotations (`pdf`), parsed blocks (`blocks`), notes (`notes`) |
| `src/shared/` | Cross-process shared modules (typography cleanup, PDF.js repair core, research skills, prompt registry) |
| `electron/` | Main process, preload, and backend commands |
| `electron/core/` | Transport-agnostic Operation Catalog (`operations/*` pure-static 105-operation SSOT, `schemaValidator.cjs`) and shared error-hint engine |
| `bin/paperquay-cli.cjs`, `electron/cli/` | Agent-Native `pq` CLI v2 (static introspection, formatters, session store, warm REPL, detached async worker, PATH/shim setup) |
| `bin/paperquay-mcp.cjs`, `electron/mcp/` | MCP server (modular domain handlers, 105 tools, 5 Resources, and 7 Prompts) |
| `skills/`, `tests/` | 6 companion Agent Skills and automated tests |

### Local Development

Requirements: Node.js 22.18 or newer (CI uses Node.js 24).

```bash
npm ci                   # install dependencies
npm run dev              # start the desktop app in development
npm run pq -- --help     # run pq CLI from source
npm run mcp:bundle       # bundle MCP / CLI / ragWorker and launchers to packaging/mcp/
npm run mcp:doctor       # check tool counts, bundle, PATH shadowing, and skill sync
npm run icons:build      # build PNG & multi-frame ICO icons from public/icon.svg
npm run lint             # run ESLint (zero warnings)
npm run build            # bundle preload, type-check, and build the frontend
npm test                 # run automated tests
npm run electron:build   # build the Windows installer
```

### Documentation

- **Usage & Integration**: [User Manual (Chinese)](./docs/USER_MANUAL.zh-CN.md) · [MCP & CLI Integration Guide](./docs/MCP_AGENT_INTEGRATION.md) · [Notes Charter](./docs/notes-charter.md)
- **Architecture & Design**: [Architecture Diagrams](./docs/architecture/README.md) · [UI Design System](./docs/ui-design-system.md) · [Glossary](./GLOSSARY.md) · [Architecture Decision Records (ADRs)](./docs/adr/)
- **Development & Maintenance**: [Development Manual](./docs/DEVELOPMENT.zh-CN.md) · [CLI Test Matrix](./docs/verification/cli-test-matrix.md) · [Release Guide](./docs/RELEASE.md) · [Contributing](./CONTRIBUTING.md)

---

## Data and Privacy

- **Local-first**: the library, notes, and RAG index live in local SQLite databases, and PDFs stay in your chosen folder. AI and embedding requests go only to the endpoints you configure.
- **Encrypted backups**: `.pqbackup` supports **Full Migration** (settings & keys, databases, PDFs, graph relations, notes vault, and parsing/translation/overview caches) and **Daily Backup** (omits the RAG database and MinerU caches). Forgotten passwords cannot be recovered.
- **Repository hygiene**: never commit local data, API keys, PDFs, databases, or backups. Report security issues via [SECURITY.md](./SECURITY.md).

---

## Roadmap

- **Expanded metadata & preprint upgrades**: build on existing OpenAlex, Crossref, and arXiv ID lookup with Semantic Scholar and CNKI enrichment, plus automatic merge/upgrade prompts when an arXiv preprint is published in a journal or conference.
- **Scanned cover recognition**: add OCR / vision metadata extraction for image-only PDF covers and display per-field evidence when candidates conflict.
- **Reverse annotation-to-note navigation**: complement existing note backlinks and excerpt-to-PDF jumps by listing all notes that cite an annotation directly inside the PDF annotation popover.
- **Folder-watch auto-import**: monitor a local directory to auto-import new PDFs and route failed items into a retryable queue with clear reasons.
- **Writing hand-off packages**: build on existing BibTeX / RIS / CSL-JSON export and Obsidian Vault sync to export outline-driven LaTeX / Word draft packages with resolved citations and figure bundles.
- **Optional incremental cloud sync**: evaluate opt-in end-to-end encrypted incremental sync (e.g., WebDAV / S3) on top of the hardened `.pqbackup` local-first model.
- **Community cross-platform build templates**: keep Windows x64 as the primary maintained release target while documenting reproducible macOS / Linux source-build checks.

---

## Acknowledgements and License

- **Acknowledgements**: thanks to the original open-source project [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay), feedback from the [LinuxDo](https://linux.do/) community, and [Tiptap](https://github.com/ueberdosis/tiptap).
- **License**: PaperQuay Community Edition is licensed under `AGPL-3.0-only`. If you distribute modified versions or provide them over a network, keep the license and copyright notices, mark your changes, and provide the corresponding source code. Closed-source commercial licensing, commercial support, and brand permission require a separate agreement with the maintainer. See [TRADEMARKS.md](./TRADEMARKS.md).
