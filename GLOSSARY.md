# PaperQuay

PaperQuay is a local-first desktop workspace for collecting academic papers, reading original and translated PDFs alongside parsed structure, building evidence-grounded notes and knowledge graphs, and collaborating with external AI agents.

## Language

### Library & PDF Assets

**Paper**:
A logical bibliographic record in the library, carrying metadata, reading state, classification, and references independently of any physical file name.
_Avoid_: PDF, document file, article file

**Attachment**:
A role-specific binding between a Paper and a file—such as an original PDF, a translated PDF for a specific language, or an annotated PDF. Multiple attachments can point to the same underlying file.
_Avoid_: PDF asset, file entity, variant

**PDF Asset**:
A tracked physical PDF file governed by identity, storage location, ownership status, path history, and rename operation records.
_Avoid_: Attachment, paper file

**PDF Variant**:
A reader-side view option derived from a Paper's attachments that lets the reader switch between original, translated, or annotated views of that Paper.
_Avoid_: Attachment, PDF asset

**Managed Storage**:
The library-owned directories where PaperQuay controls file lifecycle, including atomic in-place filename normalization and safe deletion.
_Avoid_: Local folder, workspace folder

**External Link (`keep` mode)**:
An attachment pointing to a PDF outside Managed Storage (such as a user folder or external reference manager directory) that PaperQuay reads without renaming, moving, or deleting.
_Avoid_: Unmanaged copy, linked asset

### Organization & Knowledge Graph

**Category**:
A hierarchical, many-to-many library classification for Papers; user categories also define whether newly imported Papers default to participating in semantic retrieval.
_Avoid_: Folder, tag, view

**Paper Tag**:
A freeform label attached to a Paper, belonging to a separate namespace from Note Tags.
_Avoid_: Tag (when note vs paper scope is ambiguous), category

**Tier**:
A reading-priority and corpus-curation rank assigned to a Paper (such as core reading, reference, or archive), independent of Categories and Paper Tags.
_Avoid_: Priority tag, category, RAG toggle

**Saved View**:
A persisted filter and sort preset over the library that dynamically lists matching Papers without assigning membership.
_Avoid_: Category, smart folder

**Note Folder**:
A single-parent hierarchical container for Notes; every Note belongs to at most one Note Folder.
_Avoid_: Category, page kind

**Note Tag**:
A freeform label attached to a Note, independent of Paper Tags.
_Avoid_: Paper tag, keyword

**Graph Relation**:
A typed edge connecting Papers or Notes in the knowledge graph—arising either from local citation matching, semantic similarity, or explicit user-authored custom relations.
_Avoid_: Link (when referring to graph edges rather than wikilinks)

**Author Alias**:
A canonical identity mapping that merges distinct spellings or name variants of the same researcher across the library and knowledge graph.
_Avoid_: Duplicate author, author tag

### Parsing, Retrieval & Grounding

**Block**:
A deterministic structural unit produced from parsing a Paper's page layout (such as a paragraph, heading, equation, figure, or table), anchored to its page and reading order.
_Avoid_: Chunk, paragraph snippet, segment

**Chunk**:
A retrieval-sized text slice derived from one or more Blocks or PDF pages for lexical and vector search; a single Block may split into multiple Chunks, or adjacent Blocks may merge into one Chunk.
_Avoid_: Block, excerpt

**Parse Edit Overlay**:
User corrections or visibility overrides layered on top of a Paper's original parsed structure without mutating the underlying parse cache.
_Avoid_: Raw parse cache, OCR output

**Locator State**:
A three-level indicator of how strongly a piece of evidence is anchored to a source location: **Page-Grounded** (verified paper and page), **Structure-Grounded** (anchored to a structural unit or section without verified page), or **Source-Limited** (missing or fallback-only provenance). It measures locatability, not scientific truth or claim validity.
_Avoid_: Confidence score, evidence grade, truthfulness

**Knowledge Base Membership**:
Whether a Paper is currently included in semantic and hybrid retrieval. Removing a Paper from the Knowledge Base is a lossless pause that preserves its existing index for instant re-enabling.
_Avoid_: Index deletion, vector purge

**Index Clearing**:
An explicit storage-reclamation action that deletes a Paper's retrieval index without changing its Knowledge Base Membership or touching its PDF, parse cache, or notes.
_Avoid_: Excluding from knowledge base, disabling RAG

**Staged Rebuild**:
A background index reconstruction that builds a replacement index off to the side so the previous index remains searchable until the new version commits atomically.
_Avoid_: Re-index in place, clear and rebuild

### Notes, Anchors & Vault Sync

**Note Type**:
The creation origin of a Note—whether it started from a PDF highlight, an area capture, a standalone note, or a saved Q&A session.
_Avoid_: Page kind, note category

**Page Kind**:
The knowledge-structure role of a Note (such as paper card, concept, synthesis, Q&A, excerpt, index, log, or overview), orthogonal to Note Type and Note Folder.
_Avoid_: Note type, folder

**Excerpt Anchor**:
An immutable evidence record on a Note that preserves a verbatim source quote together with its Paper, page, and structural location.
_Avoid_: Summary card, footnote, bookmark

**Anchor Block**:
A structured block element inside a Note body that renders an Excerpt Anchor's verbatim quote card alongside user distillation; must be preserved across edits.
_Avoid_: Blockquote, anchor link

**Anchor Link**:
An inline citation chip inside a Note body that references an Excerpt Anchor and jumps back to the source passage.
_Avoid_: Wikilink, external URL

**Anchor URI**:
The portable Markdown exchange notation referencing an Excerpt Anchor during export and external editing; it cannot reconstruct missing anchor metadata on its own without the Note's anchor registry.
_Avoid_: File link, deep link

**Obsidian Vault**:
An external user-authorized Markdown directory kept in two-way sync with PaperQuay Notes as an editable mirror, never as the primary source of truth. Conflicting or anchor-dropping external edits produce conflict copies rather than overwriting the primary Note.
_Avoid_: Notes database, primary store

### Agent Collaboration & Backup

**Read-Only Lockdown**:
An environment-level kill switch that disables all external agent write operations regardless of per-call flags.
_Avoid_: Deny-parallel, soft lock

**Deny-Parallel Write Guard**:
The default concurrency rule that rejects external agent writes while the desktop application is running (or its run state cannot be verified) unless the caller explicitly opts into checked concurrent writes.
_Avoid_: File lock, exclusive lock

**Checked Concurrent Write**:
An opt-in external write performed while the desktop application may be running, permitted only when the caller supplies valid optimistic version tokens proving it read the latest state.
_Avoid_: Force write, overwrite mode

**Pending Restore Lock**:
A top-priority write barrier active after a backup package has been staged for replacement and before the next restart completes the swap; no external write can bypass it.
_Avoid_: Maintenance mode, backup lock

**Backup Package**:
An encrypted archive capturing PaperQuay's user data for full migration or routine recovery, applied via staged verification and swap-on-restart with rollback protection.
_Avoid_: Export folder, raw database copy
