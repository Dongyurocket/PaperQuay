---
status: accepted
---

# Use UPSERT instead of INSERT OR REPLACE for core SQLite entities

All core SQLite entities (`papers`, `categories`, `saved_views`, `pdf_assets`, `notes`, `qa_sessions`, `graph_custom_relations`) must be written with `INSERT ... ON CONFLICT (id) DO UPDATE`, never `INSERT OR REPLACE`. Because `PRAGMA foreign_keys = ON` and child tables (`paper_references`, `attachments`, `tags`, `note_tags`, `note_links`, `qa_messages`) declare `ON DELETE CASCADE`, SQLite's `INSERT OR REPLACE` executes a delete-then-insert that silently wipes cascaded child rows and prevents column-level preservation (such as keeping `papers.rag_enabled` out of metadata saves or monotonic `MAX()` guards on reading progress).

## Considered Options

- **Use `INSERT OR REPLACE`**: Rejected after an early regression (`5669585`) silently dropped `paper_references` on metadata updates.
- **Disable foreign keys or remove `ON DELETE CASCADE`**: Rejected because deleting a Paper or Note would risk leaving orphaned child records across tables.

## Consequences

- Every new column added to a core entity must be explicitly classified as either updated on metadata save or protected from accidental overwrite (like `papers.rag_enabled`).
- Future migrations and write helpers must preserve `ON CONFLICT ... DO UPDATE` semantics and test that child rows survive parent updates.
