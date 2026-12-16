---
status: accepted
---

# Keep Tiptap JSON as the source of truth for Notes and enforce Excerpt Anchor preservation

Notes store structured Tiptap `content_json` as the single source of truth, with Markdown (for MCP and Obsidian Vault sync) serving strictly as an exchange format, and every write path must preserve all existing Excerpt Anchors (`noteAnchorBlock` and `noteAnchorLink` references). Academic notes depend on unbreakable provenance back to exact paper passages alongside structured blocks (anchor cards, math, tables, ID-decoupled wikilinks) that plain Markdown cannot round-trip losslessly.

## Considered Options

- **Use Markdown files in the Obsidian Vault as the primary store**: Rejected because plain Markdown loses structured anchor metadata, verbatim snapshot immutability, and rich block attributes across edits.
- **Allow external or agent writes to silently drop unreferenced anchors**: Rejected because an LLM rewrite or external edit could silently sever evidence links between synthesized claims and source passages.

## Consequences

- MCP `update_note` and Vault two-way import validate that every existing anchor ID remains referenced in the resulting document, rejecting writes (`NOTE_ANCHOR_MISSING`) or writing a `--conflict-*.md` copy instead of overwriting the primary Note.
- Markdown import can restore `noteAnchorBlock` and `noteAnchorLink` nodes only when the referenced anchor ID already exists in the Note's anchor registry or frontmatter; it cannot synthesize missing verbatim evidence metadata from raw Markdown alone.
