'use strict';

const { ANNOTATIONS_READ_LOCAL, ANNOTATIONS_READ_EMBEDDING, ANNOTATIONS_WRITE_CREATE, ANNOTATIONS_WRITE_UPDATE } = require('./schemaHelpers.cjs');

/** Static operation specifications, shared by MCP and CLI. */
module.exports = [
  {
    name: "search_knowledge_base",
    asyncHandler: true,
    domain: "rag",
    method: "searchKnowledgeBase",
    annotations: ANNOTATIONS_READ_EMBEDDING,
    description: "Hybrid semantic + full-text + exact short-term/equation search across the PaperQuay RAG knowledge base, with optional range filters (pageStart/pageEnd, sectionIds, sectionPathPrefix, nodeId) for targeted long-document retrieval and optional rerank: true support (using the desktop-configured Rerank endpoint or LLM listwise fallback, degrading cleanly when unavailable). Papers excluded from the local RAG index (ragEnabled: false) do not appear. When an embedding API is configured in PaperQuay reader settings, the query is vectorized and fused with FTS5 keyword and exact short-term/formula signals via reciprocal rank fusion (with per-paper diversity quota); otherwise it falls back to keyword-only search. Returns grounded text snippets with paper title, page number, block ID, sectionId/sectionPath/nodeId metadata, relevance score, locatorState, and the retrieval channels (vector/fts/exact/like) that matched each snippet.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search query or concept to look up in the parsed paper text."
        },
        paperId: {
          type: "string",
          description: "Optional paper ID to narrow down search to a single document."
        },
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional 1-30 paper IDs to search together. Mutually exclusive with paperId; duplicates are removed while preserving order."
        },
        limit: {
          type: "integer",
          description: "Maximum number of evidence snippets to return (default 8, max 30).",
          default: 8
        },
        mode: {
          type: "string",
          enum: ["auto","hybrid","keyword"],
          description: "Retrieval mode. 'auto' (default) uses vector hybrid retrieval when an embedding API is configured, otherwise keyword-only. 'hybrid' requires vector retrieval and reports a warning when unavailable. 'keyword' forces FTS5 keyword-only search.",
          default: "auto"
        },
        maxChunksPerPaper: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Optional per-paper diversity cap when searching across multiple papers."
        },
        pageStart: {
          type: "integer",
          minimum: 1,
          description: "Optional inclusive 1-based start page filter (translated to 0-based page_index)."
        },
        pageEnd: {
          type: "integer",
          minimum: 1,
          description: "Optional inclusive 1-based end page filter (translated to 0-based page_index)."
        },
        sectionIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional section IDs to restrict retrieval to."
        },
        sectionPathPrefix: {
          type: "string",
          description: "Optional section path prefix (e.g. \"Chapter 3 > 3.2\") to restrict retrieval to."
        },
        nodeId: {
          type: "string",
          description: "Optional outline nodeId (from get_paper_outline) to restrict retrieval to that node and its descendant sections."
        },
        rerank: {
          type: "boolean",
          default: false,
          description: "Optionally rerank retrieved candidates using the configured Rerank HTTP endpoint or LLM listwise fallback. Gracefully degrades to original RRF order with a secret-free warning if Rerank is not configured or unavailable."
        }
      },
      required: ["query"]
    },
    order: 8,
    canonical: {
      operationId: "rag.search",
      path: ["rag","search"],
      writeClass: "read",
      profiles: ["full","core"],
      positionals: [
        {
          name: "query",
          description: "Search query",
          required: true
        }
      ]
    },
    coreOrder: 9,
    toolHasWriteClass: false,
    domainOperation: {
      cliMeta: {
        summary: "Search the local RAG knowledge base with optional reranking",
        positionals: []
      }
    }
  },
  {
    name: "read_paper_content",
    domain: "rag",
    method: "readPaperContent",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read structured content chunks from a paper in the knowledge base, optionally filtered by page index/range, block/chunk anchor neighborhood, or section/outline node (nodeId/sectionId). Papers excluded from the local RAG index never leak RAG chunks (falling back cleanly to MinerU file blocks by heading only when nodeId/sectionId is provided and cached MinerU headings exist).",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The unique ID of the paper."
        },
        pageIndex: {
          type: "integer",
          minimum: 0,
          description: "0-based page index to read chunks from a specific page."
        },
        pageNumber: {
          type: "integer",
          minimum: 1,
          description: "1-based page number, mutually exclusive with pageIndex and page ranges."
        },
        pageStart: {
          type: "integer",
          minimum: 1,
          description: "Inclusive 1-based range start, defaults to pageEnd. Maximum span 20 pages."
        },
        pageEnd: {
          type: "integer",
          minimum: 1,
          description: "Inclusive 1-based range end, defaults to pageStart."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Matched chunk offset for pagination."
        },
        sourceType: {
          type: "string",
          enum: ["auto","mineru-markdown","pdf-text","all"],
          default: "auto",
          description: "Auto prefers mineru-markdown on each page and falls back to pdf-text on pages without MinerU content."
        },
        limit: {
          type: "integer",
          description: "Maximum chunks to return (default 20, max 100).",
          default: 20
        },
        blockId: {
          type: "string",
          description: "Return a chunk neighborhood around this MinerU block ID; mutually exclusive with page filters, chunkId, sectionId, and nodeId."
        },
        chunkId: {
          type: "string",
          description: "Return a chunk neighborhood around this RAG chunk ID; mutually exclusive with page filters, blockId, sectionId, and nodeId."
        },
        sectionId: {
          type: "string",
          description: "Read ordered chunks belonging to this section ID (or MinerU heading blockId); mutually exclusive with page filters, blockId, chunkId, and nodeId."
        },
        nodeId: {
          type: "string",
          description: "Read ordered chunks belonging to this outline nodeId (from get_paper_outline) and its descendant sections; mutually exclusive with page filters, blockId, chunkId, and sectionId."
        },
        around: {
          type: "integer",
          minimum: 0,
          maximum: 10,
          default: 2,
          description: "Number of same-source neighboring chunks on each side of the anchor (0-10)."
        },
        maxChars: {
          type: "integer",
          minimum: 500,
          maximum: 80000,
          default: 24000,
          description: "Character budget for returned chunk text (500-80000)."
        }
      },
      required: ["paperId"]
    },
    order: 9,
    canonical: {
      operationId: "paper.read",
      path: ["paper","read"],
      writeClass: "read",
      profiles: ["full","core"],
      positionals: [
        {
          name: "paperId",
          description: "Paper ID",
          required: true
        }
      ]
    },
    coreOrder: 4,
    toolHasWriteClass: false
  },
  {
    name: "read_paper_figure",
    domain: "mineru",
    method: "readPaperFigure",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read one MinerU figure or table block by paperId + blockId (blockId like page-3-block-2 from read_paper_content / search_knowledge_base; pageIndex is a fallback). Returns caption, page, blockId, block type and, for image blocks within the size limit, one MCP image content block with base64 data. Tables return structured table text; oversized or missing images return metadata plus a limitation note.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The paper ID in PaperQuay."
        },
        blockId: {
          type: "string",
          description: "MinerU block ID, e.g. page-3-block-2."
        },
        pageNumber: {
          type: "integer",
          minimum: 1,
          description: "1-based alias for pageIndex. Both must identify the same page when supplied together."
        },
        pageIndex: {
          type: "integer",
          minimum: 0,
          description: "0-based page fallback: return the first figure/table on this page when blockId is omitted."
        }
      },
      required: ["paperId"]
    },
    order: 25,
    canonical: {
      operationId: "mineru.figure",
      path: ["mineru","figure"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "paperId",
          description: "Paper ID",
          required: true
        },
        {
          name: "blockId",
          description: "Optional MinerU figure/table block ID"
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_paper_figures_and_tables",
    domain: "mineru",
    method: "listPaperFiguresAndTables",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List normalized MinerU image, chart, table, and equation blocks for one paper after PDF.js repair patches and parse edits are applied. image includes ordinary image blocks; chart is a separate kind and is included only when requested explicitly.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The paper ID in PaperQuay."
        },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: ["image","table","equation","chart"]
          },
          description: "Kinds to include. Omit for image, table, equation, and chart; kinds:[\"image\"] excludes chart blocks."
        },
        pageStart: {
          type: "integer",
          minimum: 1,
          description: "Inclusive 1-based page filter."
        },
        pageEnd: {
          type: "integer",
          minimum: 1,
          description: "Inclusive 1-based page filter."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum returned items."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Result offset."
        }
      },
      required: ["paperId"]
    },
    order: 26,
    canonical: {
      operationId: "mineru.figures",
      path: ["mineru","figures"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "paperId",
          description: "Paper ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "get_paper_outline",
    domain: "mineru",
    method: "getPaperOutline",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read a paginated, filterable hierarchical paper outline with nodeId, parentNodeId, depth, role, page ranges, chunk/token estimates, summary previews, and document structure metadata (structureSource, isLongDocument, outlinePreferred, pageCount, docType). Prefers persisted rag_nodes (+ rag_documents) when available and not RAG-excluded; falls back cleanly to MinerU heading blocks (with PDF.js repair patches and parse-edits) and legacy rag_chunks section_path aggregation. Use it to drill down into chapters before calling read_paper_content(nodeId) or search_knowledge_base(nodeId/pageStart/pageEnd).",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The paper ID in PaperQuay."
        },
        maxDepth: {
          type: "integer",
          minimum: 1,
          maximum: 6,
          description: "Maximum heading depth to return (1-6; defaults to 2 for long documents in rag_nodes when omitted, otherwise 3)."
        },
        parentNodeId: {
          type: "string",
          description: "Optional parent nodeId to list direct child sections under that outline node."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Offset for paginating outline nodes/sections (default 0)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 80,
          description: "Maximum outline nodes/sections to return per page (1-200, default 80)."
        },
        query: {
          type: "string",
          description: "Optional keyword query matching outline node titles, section paths, or persisted summaries."
        }
      },
      required: ["paperId"]
    },
    order: 33,
    canonical: {
      operationId: "paper.outline",
      path: ["paper","outline"],
      writeClass: "read",
      profiles: ["full","core"],
      positionals: [
        {
          name: "paperId",
          description: "Paper ID",
          required: true
        }
      ]
    },
    coreOrder: 3,
    toolHasWriteClass: false
  },
  {
    name: "list_rag_index_statuses",
    domain: "ragIndexWrite",
    method: "listRagIndexStatuses",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only inventory of paper RAG index statuses (including lexical-only, ready, stale, pending, failed, none, excluded, paused, ambiguous), MinerU parse statuses, and sanitized 3-boolean runtime readiness (configured, supported, migrationRequired).",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional paper IDs to inspect."
        },
        categoryId: {
          type: "string",
          description: "Optional category ID (user categories include descendants; system categories follow app semantics)."
        },
        status: {
          type: ["string","array"],
          items: {
            type: "string",
            enum: ["none","lexical-only","pending","ready","stale","failed","excluded","paused","ambiguous"]
          },
          description: "Optional RAG index status filter (single value or array; includes lexical-only)."
        },
        mineruStatus: {
          type: ["string","array"],
          items: {
            type: "string",
            enum: ["parsed","missing","unknown"]
          },
          description: "Optional MinerU parse status filter."
        },
        ragEnabled: {
          type: "boolean",
          description: "Optional filter by paper RAG membership flag."
        },
        cursor: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination cursor (offset into matched papers)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 100,
          description: "Maximum rows returned per page (1-500, default 100)."
        }
      }
    },
    order: 65,
    canonical: {
      operationId: "rag.list_index_statuses",
      path: ["index","status"],
      writeClass: "read",
      profiles: ["full","core"]
    },
    coreOrder: 10,
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List RAG index and MinerU statuses across the library"
      }
    }
  },
  {
    name: "preview_batch_index_papers",
    domain: "ragIndexWrite",
    method: "previewBatchIndexPapers",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Optional read-only dry-run preview estimating candidate papers, skip reasons, chunk counts, and resolvedIndexMode before running index_papers. Not a required gate.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional explicit list of paper IDs to evaluate."
        },
        categoryId: {
          type: "string",
          description: "Optional category ID scope (user categories include descendants)."
        },
        selectionMode: {
          type: "string",
          enum: ["missing","missing-or-stale","lexical-only","failed","all"],
          description: "Which papers to include (default 'missing-or-stale' for scans, 'all' when paperIds is given)."
        },
        indexMode: {
          type: "string",
          enum: ["auto","lexical","hybrid"],
          default: "auto",
          description: "Indexing mode to evaluate: 'auto' (default), 'lexical' (FTS5 only), or 'hybrid' (FTS5 + vectors)."
        },
        sourcePreference: {
          type: "string",
          enum: ["mineru-preferred","mineru-markdown","pdf-text","hybrid"],
          description: "Preferred text source strategy (defaults to configured ragSourceMode)."
        },
        force: {
          type: "boolean",
          default: false,
          description: "Evaluate as a forced re-index even for already-ready papers."
        },
        enableBeforeIndex: {
          type: "boolean",
          default: false,
          description: "Include papers with ragEnabled=false by planning to enable them first."
        },
        resumePaused: {
          type: "boolean",
          default: false,
          description: "Include verifiable paused papers by planning to resume them."
        },
        cursor: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination cursor."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          default: 200,
          description: "Maximum candidate rows to return (1-1000, default 200)."
        }
      }
    },
    order: 66,
    canonical: {
      operationId: "rag.preview_batch_index",
      path: ["index","preview"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Preview candidate papers and estimated chunks for batch RAG indexing"
      }
    }
  },
  {
    name: "index_papers",
    asyncHandler: true,
    domain: "ragIndexWrite",
    method: "indexPapers",
    conditional: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    description: "Build or refresh full-text (FTS5 + outline) and vector RAG indexes for one, many, or all papers with no 50-paper cap. Defaults to indexMode \"auto\" (full lexical + vector when Embedding is configured; clear diagnostic otherwise) and supports \"lexical\" (zero-cost FTS5) or \"hybrid\". Uses cross-process leases, fencing checks, adaptive timeBudgetMs pagination (nextCursor), enableBeforeIndex, and resumePaused.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Paper IDs to index (no 50-paper cap; adapts via timeBudgetMs pagination)."
        },
        categoryId: {
          type: "string",
          description: "Category ID to index (user categories include descendants)."
        },
        all: {
          type: "boolean",
          default: false,
          description: "Set true to scan the whole library with selectionMode when paperIds and categoryId are omitted."
        },
        selectionMode: {
          type: "string",
          enum: ["missing","missing-or-stale","lexical-only","failed","all"],
          description: "Candidate selection mode (default 'missing-or-stale' for scans, 'all' when paperIds is passed)."
        },
        indexMode: {
          type: "string",
          enum: ["auto","lexical","hybrid"],
          default: "auto",
          description: "Indexing mode: 'auto' (default: full FTS5 + vector embedding when Embedding is configured, clear diagnostic otherwise), 'lexical' (zero-cost FTS5 + document outline), or 'hybrid' (require vector completion)."
        },
        sourcePreference: {
          type: "string",
          enum: ["mineru-preferred","mineru-markdown","pdf-text","hybrid"],
          description: "Preferred source strategy (defaults to configured ragSourceMode)."
        },
        force: {
          type: "boolean",
          default: false,
          description: "Force re-indexing even when sourceSignature already matches (never unpauses paused papers)."
        },
        enableBeforeIndex: {
          type: "boolean",
          default: false,
          description: "Enable ragEnabled=true before indexing excluded papers (explicitly reported per paper)."
        },
        resumePaused: {
          type: "boolean",
          default: false,
          description: "Verify live primary PDF and resume paused papers during indexing."
        },
        cursor: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Resume cursor returned as nextCursor from a previous time-budgeted batch call."
        },
        timeBudgetMs: {
          type: "integer",
          minimum: 5000,
          maximum: 120000,
          default: 45000,
          description: "Synchronous adaptive pagination time budget in milliseconds (5000-120000, default 45000)."
        },
        async: {
          type: "boolean",
          default: false,
          description: "Run indexing asynchronously in the background and return a jobId immediately. Poll via get_index_job_status and cancel via cancel_index_job."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 67,
    canonical: {
      operationId: "rag.index_papers",
      path: ["index","run"],
      writeClass: "A",
      profiles: ["full","core"],
      supportsJsonl: true,
      positionals: [
        {
          name: "paperIds",
          description: "Paper IDs to index",
          variadic: true
        }
      ]
    },
    coreOrder: 11,
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Build or update full-text and vector RAG indexes for papers",
        positionals: []
      }
    }
  },
  {
    name: "clear_paper_rag_indexes",
    domain: "ragIndexWrite",
    method: "clearPaperRagIndexes",
    conditional: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "Clear stored RAG chunks and vectors for specified papers while preserving ragEnabled membership flags, PDF attachments, MinerU caches, and note indexes. Guarded by cross-process leases and records an external rag write.",
    inputSchema: {
      type: "object",
      required: ["paperIds"],
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Paper IDs whose RAG chunks and vectors should be cleared (ragEnabled is preserved)."
        },
        sourceType: {
          type: "string",
          enum: ["all","mineru-markdown","pdf-text"],
          default: "all",
          description: "Which source index to clear: 'all' (default), 'mineru-markdown', or 'pdf-text'."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 68,
    canonical: {
      operationId: "rag.clear_paper_indexes",
      path: ["index","clear"],
      writeClass: "A",
      profiles: ["full"],
      positionals: [
        {
          name: "paperIds",
          description: "Paper IDs to clear",
          variadic: true
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Clear RAG indexes for specified papers without changing ragEnabled",
        positionals: []
      }
    }
  },
  {
    name: "get_index_job_status",
    domain: "indexJobs",
    method: "getIndexJobStatus",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Inspect real-time progress and per-paper results (total/queued/running/succeeded/skipped/failed/cancelled, perPaperResults[]) of an asynchronous background indexing, MinerU parse, or overview generation job, or list recent jobs.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "Specific background job ID returned by an async tool call. Omit to list recent jobs."
        },
        kind: {
          type: "string",
          description: "Optional job kind filter when listing jobs (e.g. rag-index, mineru-parse, overview-generate)."
        },
        phase: {
          type: "string",
          enum: ["queued","running","cancelling","completed","cancelled","failed"],
          description: "Optional job phase filter when listing jobs."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 20,
          description: "Maximum recent jobs to list when jobId is omitted (1-100, default 20)."
        }
      }
    },
    order: 70,
    canonical: {
      operationId: "job.status",
      path: ["job","status"],
      writeClass: "read",
      profiles: ["full","core"],
      positionals: [
        {
          name: "jobId",
          description: "Job ID"
        }
      ]
    },
    coreOrder: 13,
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Inspect background job status and per-paper progress",
        positionals: []
      }
    }
  },
  {
    name: "cancel_index_job",
    domain: "indexJobs",
    method: "cancelIndexJob",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Cancel an active asynchronous background job via AbortController, immediately aborting in-flight HTTP requests, preserving completed per-paper results, and releasing cross-process leases.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: {
          type: "string",
          description: "Background job ID to cancel."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 71,
    canonical: {
      operationId: "job.cancel",
      path: ["job","cancel"],
      writeClass: "A",
      profiles: ["full","core"],
      positionals: [
        {
          name: "jobId",
          description: "Job ID",
          required: true
        }
      ]
    },
    coreOrder: 14,
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Cancel an active background job cleanly",
        positionals: []
      }
    }
  },
  {
    name: "trigger_mineru_parse",
    asyncHandler: true,
    domain: "mineruWrite",
    method: "triggerMineruParse",
    conditional: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    description: "Trigger single-paper or batch MinerU PDF parsing using only the desktop-trusted endpoint and credentials (custom endpoints/tokens are rejected). Supports async: true background jobs and optional autoIndex (none/auto/lexical/hybrid). Strips usedToken and credential metadata from all responses and errors.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "Single paper ID to parse with MinerU."
        },
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Multiple paper IDs to parse with MinerU (no 3-paper cap)."
        },
        categoryId: {
          type: "string",
          description: "Optional category ID scope (user categories include descendants)."
        },
        all: {
          type: "boolean",
          default: false,
          description: "Set true to parse unparsed papers across the entire library."
        },
        force: {
          type: "boolean",
          default: false,
          description: "Re-parse papers even if paper_processing_status is already marked parsed."
        },
        async: {
          type: "boolean",
          default: false,
          description: "Run MinerU parsing in the background and return a jobId immediately."
        },
        autoIndex: {
          type: "string",
          enum: ["none","auto","lexical","hybrid"],
          default: "none",
          description: "Optional automatic RAG indexing after each paper finishes parsing: 'none' (default), 'auto', 'lexical', or 'hybrid'."
        },
        isOcr: {
          type: "boolean",
          description: "Override OCR mode for MinerU parsing."
        },
        enableFormula: {
          type: "boolean",
          default: true,
          description: "Enable formula recognition (default true)."
        },
        enableTable: {
          type: "boolean",
          default: true,
          description: "Enable table recognition (default true)."
        },
        language: {
          type: "string",
          description: "Document language hint (defaults to configured mineruLanguage, e.g. ch or en)."
        },
        modelVersion: {
          type: "string",
          description: "MinerU model version override (defaults to configured mineruModelVersion)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 72,
    canonical: {
      operationId: "mineru.parse",
      path: ["mineru","parse"],
      writeClass: "A",
      profiles: ["full","core"],
      supportsJsonl: true,
      positionals: [
        {
          name: "paperIds",
          description: "Paper IDs to parse",
          variadic: true
        }
      ]
    },
    coreOrder: 12,
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Trigger MinerU PDF parsing for one, many, or all papers",
        positionals: []
      }
    }
  },
  {
    name: "calibrate_mineru_status",
    asyncHandler: true,
    domain: "mineruWrite",
    method: "calibrateMineruStatus",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Pure local disk scan of MinerU cache directories to calibrate paper_processing_status in library.sqlite (idempotent, zero network requests).",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional subset of paper IDs to scan on disk."
        },
        force: {
          type: "boolean",
          default: false,
          description: "Re-scan already calibrated papers in addition to unknown ones."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50000,
          default: 500,
          description: "Maximum papers to inspect per calibration pass (default 500)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 73,
    canonical: {
      operationId: "mineru.calibrate",
      path: ["mineru","calibrate"],
      writeClass: "A",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Calibrate paper_processing_status from local MinerU cache directories"
      }
    }
  },
  {
    name: "estimate_document_overview",
    asyncHandler: true,
    domain: "overviewWrite",
    method: "estimateDocumentOverview",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only deterministic pre-flight token and LLM call estimator for generating a two-layer long-document chapter overview (zero network/LLM calls, ADR-0003 compliant).",
    inputSchema: {
      type: "object",
      required: ["paperId"],
      properties: {
        paperId: {
          type: "string",
          description: "Paper ID to estimate long-document overview cost for."
        },
        sourceType: {
          type: "string",
          enum: ["mineru-markdown","pdf-text"],
          description: "Optional RAG source type override."
        },
        docType: {
          type: "string",
          description: "Optional document type hint (e.g. paper, book, thesis, textbook, report)."
        },
        granularity: {
          type: "string",
          enum: ["compact","standard","detailed"],
          description: "Optional chapter card planning granularity (compact, standard, or detailed; default standard)."
        },
        includeCompleted: {
          type: "boolean",
          default: false,
          description: "Include already-summarized nodes in the token/call estimate (as if forceRegenerate: true)."
        },
        excludeRoles: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional outline node roles to exclude (defaults to [\"references\", \"index\"])."
        }
      }
    },
    order: 74,
    canonical: {
      operationId: "overview.estimate",
      path: ["overview","estimate"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "paperId",
          description: "Paper ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Estimate token and call cost for generating a document overview",
        positionals: []
      }
    }
  },
  {
    name: "generate_document_overview",
    asyncHandler: true,
    domain: "overviewWrite",
    method: "generateDocumentOverview",
    conditional: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    description: "Generate or resume a two-layer chapter and document overview for one or more indexed papers using desktop-configured LLM settings. Supports async: true background execution and cancellation without duplicate billing.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "Single paper ID to generate (or resume) a long-document chapter overview for."
        },
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional batch list of paper IDs to generate overviews for."
        },
        sourceType: {
          type: "string",
          enum: ["mineru-markdown","pdf-text"],
          description: "Optional RAG source type override."
        },
        docType: {
          type: "string",
          description: "Optional document type hint (e.g. paper, book, thesis, textbook, report)."
        },
        responseLanguage: {
          type: "string",
          description: "Target language for generated summaries (default \"Simplified Chinese\")."
        },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 32,
          default: 3,
          description: "Per-paper node summary concurrency (1-32, default 3)."
        },
        granularity: {
          type: "string",
          enum: ["compact","standard","detailed"],
          description: "Optional chapter card planning granularity (compact, standard, or detailed; default standard)."
        },
        overviewLowReasoning: {
          type: "boolean",
          default: false,
          description: "Reduce thinking latency on supported reasoning models without affecting non-reasoning gateways (default false)."
        },
        forceRegenerate: {
          type: "boolean",
          default: false,
          description: "Ignore cached node summaries and regenerate from scratch."
        },
        excludeRoles: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional outline node roles to exclude (defaults to [\"references\", \"index\"])."
        },
        async: {
          type: "boolean",
          default: false,
          description: "Run overview generation asynchronously in the background and return a jobId immediately."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 75,
    canonical: {
      operationId: "overview.generate",
      path: ["overview","generate"],
      writeClass: "A",
      profiles: ["full"],
      supportsJsonl: true,
      positionals: [
        {
          name: "paperId",
          description: "Optional single paper ID"
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Generate or resume a long-document chapter overview",
        positionals: []
      }
    }
  },
  {
    name: "export_overview_to_note",
    asyncHandler: true,
    domain: "overviewWrite",
    method: "exportOverviewToNote",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Export a persisted long-document overview into PaperQuay internal SQLite notes via noteStore.cjs with valid Tiptap JSON, paperquay://anchor/<id> links, and noteAnchorBlock cards (ADR-0002 compliant; never mutates Obsidian Vault).",
    inputSchema: {
      type: "object",
      required: ["paperId"],
      properties: {
        paperId: {
          type: "string",
          description: "Paper ID whose persisted overview should be exported to a PaperQuay note."
        },
        sourceType: {
          type: "string",
          enum: ["mineru-markdown","pdf-text"],
          description: "Optional RAG source type override."
        },
        locale: {
          type: "string",
          description: "Note heading language locale (e.g. \"zh-CN\" or \"en\")."
        },
        folderId: {
          type: "string",
          description: "Optional target note folder ID."
        },
        tags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional additional tags to attach to the exported overview note."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 76,
    canonical: {
      operationId: "overview.export_note",
      path: ["overview","export-note"],
      writeClass: "A",
      profiles: ["full"],
      positionals: [
        {
          name: "paperId",
          description: "Paper ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Export a persisted document overview to an anchored PaperQuay note",
        positionals: []
      }
    }
  }
];
