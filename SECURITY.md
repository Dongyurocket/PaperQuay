# Security Policy

## Supported Versions

Security fixes go to the latest `main` branch and the latest published release (currently the 0.6.x line).

Since 0.4.24, official releases cover Windows x64 only. Builds for macOS, Linux or other platforms are self-built from source and are not maintained or tested by the maintainer.

## Reporting a Vulnerability

Please do not open a public issue for security-sensitive reports.

If you find a vulnerability, contact the maintainer privately through GitHub or the contact channel listed on the maintainer profile. Include:

- A clear description of the issue.
- Steps to reproduce the problem.
- PaperQuay version and Windows version (or your self-built platform).
- Whether local files, API keys, PDF contents, model requests, or database records can be exposed or modified.
- Any suggested mitigation if you already investigated the root cause.

## Security Scope

The most important areas for PaperQuay are:

- Local file access and PDF import handling.
- API key storage, model endpoint configuration, and encrypted `.pqbackup` archive handling.
- HTML / Markdown sanitization (MinerU table rendering, sandboxed Q&A HTML preview, and note image URI validation).
- Zotero database import and local SQLite data handling.
- Release artifacts and installer integrity.
- Local companion integrations (RetainPDF): loopback-only endpoint validation, encrypted `safe:v1:` credential blocking (`encrypted_credential_rejected`), and zero-plaintext `credential_ref` handoff when supported.
- Declarative custom research skills: strict schema validation that blocks system/evidence-policy overrides, executable script patterns, and absolute or traversal paths.
- Agent tool calls (MCP) that can modify paper metadata, tags, collections, notes, or files.

## Local Data Notice

PaperQuay is local-first. Users should still avoid sharing API keys, local databases, private PDFs, MinerU output, backups, and application data directories in issues or pull requests.
