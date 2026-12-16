---
status: accepted
---

# Treat removing a Paper from the Knowledge Base as a lossless pause separate from index clearing

Setting `papers.rag_enabled = 0` pauses a Paper's Knowledge Base Membership without deleting its stored retrieval chunks or vector embeddings; reclaiming index storage is a separate explicit action (`clearPaperRagIndex`) that leaves `rag_enabled` untouched. An earlier implementation (`a08a7f1`) deleted embeddings on opt-out, which made corpus curation expensive and discouraged users from temporarily excluding noisy or off-topic papers because re-enabling required paying embedding API cost and latency again (`981b1fa`).

## Considered Options

- **Delete chunks and embeddings immediately when `rag_enabled` becomes `false`**: Rejected because toggling membership for corpus denoising became destructive and costly to reverse.
- **Keep vectors in the database and filter only in the UI**: Rejected because MCP retrieval, reader Q&A, and knowledge-graph semantic statistics would drift unless exclusion is enforced consistently at the query and index-write guard layer.

## Consequences

- Excluded papers still consume disk space in `paperquay-rag.sqlite` until the user explicitly runs index clearing.
- Every retrieval, semantic-graph, and index-write entry point must honor the excluded paper set and per-paper serialization lock so paused papers neither leak into results nor re-index in the background.
