<h1 align="center">PaperQuay</h1>

<p align="center">
  English | <a href="./README.md">中文</a>
</p>

<p align="center">
  <strong>A local-first, open-source AI paper workspace.</strong><br>
  Read PDFs, translate full papers and tables, build structured overviews, write notes, explore knowledge graphs, search a local RAG index, and connect external agents in one desktop app.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.14.2-2563eb?style=flat-square" alt="Version v0.14.2">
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
  <a href="#mcp-and-external-agents">MCP</a> |
  <a href="#local-development">Development</a> |
  <a href="./CHANGELOG.md">Changelog</a>
</p>

> **About this repository**: a fork of [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay), maintained by [@Dongyurocket](https://github.com/Dongyurocket) under `AGPL-3.0-only`. The fork extends PaperQuay with structured parsing & typography cleanup, full-text/table translation & RetainPDF integration, adaptive multi-round Q&A & research modes, local RAG, knowledge graphs, PDF filename normalization, an MCP server with companion skills, and selective Zotero sync.

<p align="center">
  <img src="./docs/assets/readme-hero.svg" alt="PaperQuay feature overview" width="920">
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
| Library upkeep is manual | External agents batch-fill metadata, tags, categories, and clean filenames via MCP with previews and read-back |

<p align="center">
  <img src="./docs/assets/main.png" alt="PaperQuay library and details panel" width="1200">
</p>

---

## Features

| Module | Capabilities |
| --- | --- |
| Library & Asset Governance | Local SQLite storage; drag-and-drop import (copy / move / external `keep`), nested categories & tags, quality tiers (`T1`/`T2`/`T3`/`ref`/`archive`), and Smart Views; managed PDF (and translated PDF) filename normalization, regex cleanup, and one-click undo |
| Metadata & Citations | OpenAlex lookup by DOI or title (Crossref fallback) plus AI first-page extraction for unmatched Chinese papers; author affiliations, ORCID, citation keys, and BibTeX / RIS / CSL-JSON export |
| Parsing & Repair | MinerU API v4 support (automatic 200-page / 200 MB cloud splitting and self-hosted endpoints); pre-parse scan/encoding health probe, local garbled-text recovery, and per-block or batched concurrent AI visual re-parsing |
| Reader & Translation | Linked original PDF, structured blocks, and translated PDF views; annotations, reading heatmap, clean cross-block LaTeX/table copy, and multi-block selection; block-cached full-text translation, layout-preserving HTML table translation, selection translation, and Windows RetainPDF integration |
| Overviews & Reader Q&A | Cached structured overviews (background, method, experiments, limitations); SQLite-backed cross-paper chats with single-round RAG and Adaptive Multi-Round Retrieval, plus 6 built-in sidebar research modes (`/xray`, `/card`, `/audit`, `/synthesize`, `/idea`, `/polish`) and custom skills |
| Notes & Knowledge Graph | Tiptap rich-text editor (8 page kinds, 11 templates, wiki links, excerpt cards, drag-in paper figures, Obsidian-compatible vault); knowledge graph across papers, notes, tags, categories, institutions, and citations with semantic edges and topic communities |
| Local RAG & Zotero | Hybrid cosine vector KNN + FTS5 + exact fallback with RRF ranking, plus lossless per-paper/category index pause & resume; read-only copy import or selective sync from Zotero without modifying the original database |
| Backup & UX | Password-protected single-file `.pqbackup` for full migration or daily backup (cross-machine path remapping and restore rollback); light/dark themes (WCAG AA contrast), unified settings window, command palette (`Ctrl+K`), and in-app updates |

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
    <td align="center"><sub>Rich-text notes, templates, and outline</sub></td>
    <td align="center"><sub>Wiki links and paper relations</sub></td>
  </tr>
</table>

---

## Recent Updates

- **v0.13.4** fixes translated PDFs still showing “Language pending” after you set their language. The open reader and comparison pane update the selected attachment’s label and preserve unsaved form input.

- **v0.13.3** updates the Windows updater's `semver` dependency to fix a denial-of-service vulnerability.

- **v0.13.2** brings abstracts and summaries to the top of the paper inspector, combines PDF selection actions, and shows the input and scope for each research mode. Deleting a record keeps its files by default. Metadata and category edits are saved together.

- **v0.6.22**: Reader pane, library column, and floating Q&A drags now use frame-coalesced clip/transform previews with a single release commit; PDF/block fitting, streaming and offscreen chat rendering, and graph preference persistence were optimized alongside.
- **v0.6.16**: Added the domain glossary (`GLOSSARY.md`), 6 architecture decision records (ADRs), version-sync & contract ratchet tests, 100% `checkJs` coverage across JS/MJS targets, and a repeatable desktop verification suite.
- **v0.6.15**: Refined trigger routing and progressive-disclosure reference packs across all 5 companion Agent Skills and locked 100% contract-test coverage for all 46 MCP tools.
- **v0.6.14**: Shipped PDF (including translated PDF) filename normalization and safe regex cleanup with live preview, atomic rename, one-click undo, reader dual-pane hot-sync, and companion MCP tools.
- **v0.6.11–v0.6.13**: Completed a 30-item comprehensive audit hardening path/Zotero/backup boundaries and Electron Fuses, upgraded core dependencies to 0 high/critical production vulnerabilities, and resolved CI and accessibility issues.
- **v0.6.7–v0.6.10**: Added library quality tiering and Smart Views, institution-perspective Knowledge Graph & layout degeneracy recovery, concurrent batch AI visual block repair, one-click sidebar research-mode guidance, and nested-list math rendering fixes.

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

PaperQuay ships an MCP stdio server (`2025-06-18` / `2025-03-26` / `2024-11-05` negotiation with standard tool `annotations`), letting external agents work directly with local SQLite data. It currently exposes **46 tools (28 read-only, 18 write)**, **4 MCP Resources**, and **7 MCP Prompts**.

| Category | Scope | Capabilities |
| --- | --- | --- |
| Read-only search | 25 tools | Library overview, paper/note/annotation/Q&A search, paginated & anchored content reads, figure inspection, citation export, graph analysis, delete/rename previews |
| Zotero sync | 3 read + 1 write | Browse collections & items, preview sync deltas, selective import |
| Library & graph writes | 11 tools | Import PDFs, batch-update metadata/tags/tiers/categories/RAG state, custom graph relations, translated PDFs, filename normalization |
| Note maintenance | 6 tools | Create/update/delete notes & folders, distill Q&A sessions directly into anchored notes |
| Resources / Prompts | 4 resources + 7 prompts | Library overview, notes charter, paper briefs & outlines; built-in prompts for X-ray reading, paper cards, synthesis, audits, and lineage graphs |

**Write guardrails**: write tools refuse writes while the desktop app is running unless `allowWhileAppRunning: true` and the observed optimistic-lock version are passed (stale versions return `*_CONFLICT`). Set `PAPERQUAY_MCP_WRITE=off` for a read-only server, or `PAPERQUAY_MCP_EMBEDDING=off` to disable network embedding calls.

**Setup**:

- **Installed app (recommended)**: bundles the full MCP server and env-free launchers with no separate Node.js install. Open **Settings → MCP Service**, choose Standard or Env-free compatible mode, and copy the snippet for Antigravity, Claude Code, Codex, Cursor, or Proma.
- **From source** (Node.js ≥ 22.13): clone the repository and add the config below (omit `--data-dir` to auto-detect the local data directory):

```json
{"servers":{"paperquay":{"type":"stdio","command":"node","args":["<repo>/bin/paperquay-mcp.cjs","--data-dir","<data-dir>"],"enabled":true}}}
```

### Companion Agent Skills

The [`skills/`](./skills) directory is the single source of truth for five self-contained skills:

- `paperquay-knowledge-search`: read-only evidence, outline, figure, annotation, and graph-neighbor retrieval
- `paperquay-notes`: note/folder maintenance and sidebar Q&A distillation
- `paperquay-zotero-sync`: preview-then-sync Zotero import
- `paperquay-library-manage`: library writes, quality tiering, RAG hygiene, and filename normalization
- `paperquay-research-workflow`: workflow router for deep single-paper reading, paper cards, multi-paper synthesis, audits, and lineage graphs

```bash
git clone --depth 1 https://github.com/Dongyurocket/PaperQuay.git
node PaperQuay/scripts/sync-skills.cjs --target "<agent-skills-dir>"
node PaperQuay/scripts/sync-skills.cjs --check --target "<agent-skills-dir>"
```

Use `npm run skills:sync` when updating repository skills and `npm run mcp:doctor` to verify tool counts, bundle integrity, and client configs. See the [MCP Integration Guide](./docs/MCP_AGENT_INTEGRATION.md) for full tool schemas, Resources/Prompts, and client setup details.

---

## Architecture and Local Development

The Electron main process handles the filesystem, IPC, SQLite (`node:sqlite` + `sqlite-vec`), Zotero import, and packaging. The React + TypeScript renderer handles the UI, using PDF.js for PDF rendering and Tiptap for notes.

| Path | Responsibility |
| --- | --- |
| `src/features/` | Library (`literature`), reader & Q&A (`reader`), PDF rendering & annotations (`pdf`), parsed blocks (`blocks`), notes (`notes`) |
| `src/shared/` | Cross-process shared modules (typography cleanup, PDF.js repair core, research skills, prompt registry) |
| `electron/` | Main process, preload, and backend commands |
| `bin/paperquay-mcp.cjs`, `electron/mcp/` | MCP server (modular domain handlers, Resources, and Prompts) |
| `skills/`, `tests/` | Companion Agent Skills and automated tests |

### Local Development

Requirements: Node.js 22.18 or newer (CI uses Node.js 24).

```bash
npm ci                   # install dependencies
npm run dev              # start the desktop app in development
npm run lint             # run ESLint (zero warnings)
npm run build            # bundle preload, type-check, and build the frontend
npm test                 # run automated tests
npm run electron:build   # build the Windows installer
```

### Documentation

- **Usage & Integration**: [User Manual (Chinese)](./docs/USER_MANUAL.zh-CN.md) · [MCP Integration Guide](./docs/MCP_AGENT_INTEGRATION.md) · [Notes Charter](./docs/notes-charter.md)
- **Architecture & Design**: [Architecture Diagrams](./docs/architecture/README.md) · [Glossary](./GLOSSARY.md) · [Architecture Decision Records (ADRs)](./docs/adr/)
- **Development & Maintenance**: [Development Manual](./docs/DEVELOPMENT.zh-CN.md) · [Upstream Sync](./docs/UPSTREAM.md) · [Release Guide](./docs/RELEASE.md) · [Contributing](./CONTRIBUTING.md)

---

## Data and Privacy

- **Local-first**: the library, notes, and RAG index live in local SQLite databases, and PDFs stay in your chosen folder. AI and embedding requests go only to the endpoints you configure.
- **Encrypted backups**: `.pqbackup` supports **Full Migration** (settings & keys, databases, PDFs, graph relations, notes vault, and parsing/translation/overview caches) and **Daily Backup** (omits the RAG database and MinerU caches). Forgotten passwords cannot be recovered.
- **Repository hygiene**: never commit local data, API keys, PDFs, databases, or backups. Report security issues via [SECURITY.md](./SECURITY.md).

---

## Roadmap

- **Metadata enrichment**: add arXiv and Semantic Scholar, including arXiv ID lookup and a merge prompt for preprints.
- **Scanned cover recognition**: add OCR for cover pages without a text layer and show the evidence when candidates conflict.
- **Two-way annotation and note navigation**: list the notes that cite a PDF annotation and let excerpt cards target a specific annotation.
- **Import automation**: watch a folder and queue failed imports with retryable reasons.
- **Writing hand-off**: export Markdown / LaTeX drafts, citation keys, and BibTeX for an external agent or local LaTeX workflow.
- **Optional cloud sync**: revisit opt-in end-to-end encrypted sync after the local-first model is stable.

---

## Acknowledgements and License

- **Acknowledgements**: upstream [WangQrkkk/PaperQuay](https://github.com/WangQrkkk/PaperQuay), feedback from the [LinuxDo](https://linux.do/) community, and [Tiptap](https://github.com/ueberdosis/tiptap).
- **License**: PaperQuay Community Edition is licensed under `AGPL-3.0-only`. If you distribute modified versions or provide them over a network, keep the license and copyright notices, mark your changes, and provide the corresponding source code. Closed-source commercial licensing, commercial support, and brand permission require a separate agreement with the maintainer. See [TRADEMARKS.md](./TRADEMARKS.md).
