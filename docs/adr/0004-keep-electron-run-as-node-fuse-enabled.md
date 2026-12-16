---
status: accepted
---

# Keep Electron RunAsNode fuse enabled to power the bundled MCP runtime

Packaged builds lock down ASAR integrity (`enableEmbeddedAsarIntegrityValidation: true`, `onlyLoadAppFromAsar: true`), cookie encryption, and Node debug/env injection (`enableNodeOptionsEnvironmentVariable: false`, `enableNodeCliInspectArguments: false`), while deliberately keeping `runAsNode: true` (enforced by `electron/afterPack.cjs`). Installed MCP clients execute the bundled `resources/paperquay-mcp/server.cjs` via `PaperQuay.exe` with `ELECTRON_RUN_AS_NODE=1` so non-developer users get a guaranteed Node ≥ 22.13 runtime (`node:sqlite` + ABI-matched `sqlite-vec`) with zero external Node installation.

## Considered Options

- **Disable `runAsNode` per generic Electron hardening checklists and require system Node.js**: Rejected because fragmented user Node versions break `node:sqlite` and native `sqlite-vec` loading and raise setup friction for academic users.
- **Ship a second standalone `node.exe` alongside Electron**: Rejected because it adds roughly 80 MB to the Windows installer for functionality Electron already embeds.

## Consequences

- Security hardening relies on disabling `NODE_OPTIONS` and `--inspect`, enforcing ASAR integrity, and keeping MCP strictly on local stdio within authorized data directories.
- Any main-process or backend module reachable from pure Node or `ELECTRON_RUN_AS_NODE=1` must guard `require('electron')` and never assume Electron GUI APIs are available.
