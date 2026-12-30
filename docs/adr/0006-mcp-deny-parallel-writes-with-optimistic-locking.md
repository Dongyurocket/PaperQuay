---
status: accepted
---

# Enforce deny-parallel MCP writes by default with opt-in optimistic locking

External MCP write tools run serially in the MCP process and are blocked by default whenever the desktop app is running or its run state is unknown (`APP_RUNNING_WRITE_BLOCKED`), overridden only when the caller explicitly passes `allowWhileAppRunning: true` together with optimistic version tokens (`expectedUpdatedAt`, version maps, or `previewVersion`)—while `PAPERQUAY_MCP_WRITE=off` and `BACKUP_RESTORE_PENDING` cannot be bypassed at all. SQLite WAL mode alone prevents database corruption but cannot prevent last-write-wins clobbering of unsaved desktop editor state, and proxying MCP exclusively through the desktop app would break offline agent queries when PaperQuay is closed.

## Considered Options

- **Proxy all MCP calls through the desktop app's IPC**: Rejected because external agents must be able to read and organize the local library even when the desktop window is not open.
- **Allow unrestricted concurrent SQLite writes under WAL mode**: Rejected because concurrent writes from an external agent would silently overwrite open desktop drafts and bypass backup-restore swap safety.

## Consequences

- Every new MCP write tool must declare `allowWhileAppRunning`, enforce optimistic version checks when the desktop app may be active, and emit an external-write revision marker so the desktop UI refreshes or warns on conflict.
- The desktop run-state marker (`.paperquay-desktop-running.json`) is advisory only; when absent or unreadable, the guard falls back conservatively to process inspection and refuses unchecked parallel writes.

## Amendment (2026-12-30): Opt-in Autonomous Parallel Write Mode & Class A/B/C Semantics

As PaperQuay expands to a unified transport-neutral Operation Catalog serving both the full MCP server and the `pq` CLI (including long-running batch RAG indexing, MinerU parsing, overview generation, and library/note governance), requiring manual shutdown of the desktop app or redundant per-record version tokens for idempotent derivations creates unnecessary friction for autonomous external agents. This amendment retains the existing deny-parallel default verbatim for backward compatibility and introduces an explicit opt-in **Autonomous Parallel Write Mode** governed by tiered Class A/B/C write semantics.

### Operating Modes

1. **Default Compatibility Mode (default, unchanged)**:
   - Active whenever autonomous parallel mode is not explicitly enabled.
   - Preserves the original ADR-0006 contract 100%: writes while the desktop app is running or its run state is unknown are blocked with `APP_RUNNING_WRITE_BLOCKED` unless the caller passes `allowWhileAppRunning: true` together with optimistic version tokens (`expectedUpdatedAt`, version maps, or `previewVersion`).
   - All MCP write tool schemas continue to declare `allowWhileAppRunning` for compatibility with existing clients and ratchet contracts.

2. **Opt-in Autonomous Parallel Mode (`PAPERQUAY_MCP_ALLOW_PARALLEL=1` / `mcpAllowParallelWrite: true` / CLI `--allow-parallel`)**:
   - Enabled only via explicit user opt-in (environment variable, desktop MCP & CLI settings toggle, or explicit CLI flag).
   - Replaces coarse-grained global rejection with operation-specific Class A/B/C coordination rather than promising unsafe global last-write-wins merges.

### Tiered Class A / B / C Write Semantics (Autonomous Parallel Mode)

- **Class A — Idempotent Derivations & Append-Only Creates** (e.g., batch/single RAG indexing, MinerU parsing, document overview generation, status calibration, reference extraction, note index rebuild, PDF import, creating new notes/annotations/bookmarks/matrices/views):
  - Coordinated by the shared cross-process SQLite job lease, monotonic `fencing_token`, and idempotency keys rather than caller-supplied record version tokens.
  - May execute directly while the desktop app is running without mandatory preview gates or `expectedUpdatedAt` tokens.

- **Class B — Allowlisted Field-Level Patches** (e.g., paper metadata field patches, note title/tag updates, QA session rename/scope updates, non-secret allowlisted settings updates):
  - When a caller explicitly supplies an optimistic version token (`expectedUpdatedAt` / `expectedRevision`), strict version validation is still enforced and stale writes fail with `*_CONFLICT`.
  - When a version token is omitted in autonomous parallel mode, the write handler re-reads the latest row inside a short `BEGIN IMMEDIATE` transaction and applies only the allowlisted field patch, emitting an `externalWriteMarker` across the affected scope (`library`, `notes`, `graph`, `rag`, `settings`).

- **Class C — Whole-Document / Structural Replacements & Destructive Merges** (e.g., full note Tiptap body replacement, full QA session overwrite, `merge_duplicate_papers`, `reclaim_storage`, `export_backup`):
  - Must recompute the live execution plan and preconditions inside the write lock/transaction; an optional `planHash` is advisory and never the sole safety control.
  - Filesystem-destructive operations must validate `lstat`/`realpath` (rejecting symlinks, junctions, path escapes, and unmanaged targets) and active job leases before mutating disk state.
  - Full-body note/QA overwrites honor version validation or explicit revision/append semantics so open editor content is never silently clobbered.

### Cross-Process Lease, Fencing Token & Intent State Machine

- Desktop, MCP, and `pq` CLI share persistent `cross_process_job_leases` and `rag_index_intents` tables in `library.sqlite` (`electron/shared/crossProcessLease.cjs`).
- Lease ownership uses collision-resistant `owner_id = ${pid}:${uuid}:${bootMarker}` with heartbeat renewal and TTL expiration; `fencing_token` increases strictly monotonically per `lease_key` across release, expiration, and restarts.
- All state writes run in short `BEGIN IMMEDIATE` transactions with safe `UPSERT` (`ON CONFLICT ... DO UPDATE`)—never `INSERT OR REPLACE` (preserving ADR-0001 foreign-key integrity).
- Cross-database writes follow a fixed lock order (`library.sqlite` → `rag.sqlite`), keep PDF.js extraction and HTTP embedding calls outside transactions, and verify `assertFencingToken` inside `rag.sqlite` write transactions to reject late commits from expired holders.
- Multi-phase indexing intents follow `reserved -> prepared -> rag_committed -> completed` (plus terminal `failed | cancelled | expired | needs_attention`), forbidding illegal state jumps and supporting idempotent crash recovery via `reconcileStaleIntents`.

### Desktop Dirty-Draft Protection Fallback

- Every external write records an `externalWriteMarker` update (including expanded `rag` and `settings` scopes).
- When an external modification or deletion targets a note or paper with unsaved local edits in the desktop UI (`useExternalNoteSyncBridge`, `NoteEditor`, `LiteraturePaperDetails`, plus focus reconciliation), the desktop app must preserve the dirty tab and unsaved draft and present an explicit conflict action (save as new / export draft / discard), never silently invoking `closeTab()` or discarding unsaved user edits.

### Non-Bypassable Red Lines

Neither default compatibility mode nor opt-in autonomous parallel mode may ever bypass:

1. **`PAPERQUAY_MCP_WRITE=off`**: read-only mode unconditionally rejects all write operations.
2. **`BACKUP_RESTORE_PENDING`**: cold backup restore swap windows unconditionally block all MCP/CLI writes until restore completes.
3. **Zero-Plaintext Secret Isolation**: external agents can never read, write, or exfiltrate secrets or credential-bearing endpoint URLs (`electron/shared/mcpSecretGuard.cjs`), and MinerU/error outputs never leak `usedToken`, URL credentials, or auth headers.
4. **Data Integrity Invariants**: ADR-0001 (`UPSERT` only, no `INSERT OR REPLACE`) and ADR-0002 (preserve all `paperquay://anchor/<id>`, `noteAnchorBlock`, and `noteAnchorLink` via `noteStore.cjs`) remain mandatory for all writes.
