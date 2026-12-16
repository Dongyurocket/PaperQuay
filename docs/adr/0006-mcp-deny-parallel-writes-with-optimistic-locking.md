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
