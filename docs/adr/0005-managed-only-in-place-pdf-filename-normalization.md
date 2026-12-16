---
status: accepted
---

# Restrict PDF filename normalization to in-place atomic renames inside Managed Storage

PDF filename normalization operates exclusively on regular files whose resolved real paths stay inside Managed Storage (`storageDir` and `translatedPdfDir`), performing two-phase in-place renames backed by a persistent operation ledger and path-alias table, while strictly skipping External Links (`keep` mode), symlinks, shared multi-attachment files, and active translation jobs. Touching user-owned external directories or Zotero storage risks breaking external links, cloud sync, and cross-volume atomicity; keeping renames in-place preserves same-volume atomicity and file `size:mtimeMs` fingerprints used by PDF.js repair patches.

## Considered Options

- **Normalize external (`keep`) files or reorganize PDFs into subdirectories by category/year**: Rejected because external folders belong to the user or Zotero, and directory moves break flat-storage assumptions and multi-category papers.
- **Run single-pass direct `fs.rename` without an operation ledger**: Rejected because Windows NTFS case-only renames and swap cycles (`A ↔ B`) collide, and mid-batch `EBUSY` file locks would leave no deterministic rollback or reader-tab hot-sync map.

## Consequences

- Normalization requires both planning-time and execution-time realpath ownership checks, connected-component two-phase temp renames on Windows, and rollback support through `pdf_asset_operations`.
- External Links remain permanently read-only for naming operations and are clearly reported as `skipped-external` in previews.
