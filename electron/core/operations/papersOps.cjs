'use strict';

const { ANNOTATIONS_READ_LOCAL, ANNOTATIONS_WRITE_CREATE, ANNOTATIONS_WRITE_UPDATE, ANNOTATIONS_WRITE_DESTRUCTIVE, ALLOW_WHILE_APP_RUNNING_SCHEMA, EXPECTED_UPDATED_AT_SCHEMA } = require('./schemaHelpers.cjs');

/** Static operation specifications, shared by MCP and CLI. */
module.exports = [
  {
    name: "search_papers",
    domain: "papers",
    method: "searchPapers",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Search papers in the PaperQuay literature library by title, Chinese title, authors, publication, DOI, itemType, tags (AND/OR/exclude), missingFields, or keywords. Returns categoryIds, affiliations, referenceCount, hasTranslatedPdf, ragEnabled, matchedTotal, hasMore, and nextOffset.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords to search in title, author, venue, abstract, or keywords."
        },
        tag: {
          type: "string",
          description: "Filter by a specific tag name."
        },
        tags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Filter by multiple tag names (combined according to tagMatchMode)."
        },
        tagMatchMode: {
          type: "string",
          enum: ["any","all"],
          default: "all",
          description: "How to combine multiple entries in tags: 'all' (AND, default) or 'any' (OR)."
        },
        excludeTags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Exclude papers carrying any of these tag names (case-insensitive)."
        },
        tier: {
          type: "string",
          enum: ["T1","T2","T3","ref","archive","unassigned"],
          description: "Filter by a single quality tier (or unassigned for untiered papers)."
        },
        tiers: {
          type: "array",
          items: {
            type: "string",
            enum: ["T1","T2","T3","ref","archive","unassigned"]
          },
          description: "Filter by multiple quality tiers (OR match, supports unassigned)."
        },
        itemType: {
          type: ["string","array"],
          items: {
            type: "string"
          },
          description: "Filter by one or more item types (e.g. journalArticle, conferencePaper, book, thesis, report)."
        },
        missingFields: {
          type: "array",
          items: {
            type: "string",
            enum: ["doi","abstract","year","publication","authors","affiliation","titleZh","category","references","pdf"]
          },
          description: "Filter papers missing specific metadata/relations for batch audits."
        },
        missingMode: {
          type: "string",
          enum: ["any","all"],
          default: "any",
          description: "How to combine missingFields: 'any' (default) matches papers missing at least one listed field; 'all' requires all listed fields to be missing."
        },
        categoryId: {
          type: "string",
          description: "Filter by a category ID (see list_categories). Non-system categories include their descendants; system categories all/recent/uncategorized/favorites follow the app semantics."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of papers to return (default 10, max 200).",
          default: 10
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Offset for paging through matches (default 0). Response includes matchedTotal, hasMore, and nextOffset.",
          default: 0
        },
        author: {
          type: "string",
          description: "Filter by author name (case-insensitive substring)."
        },
        yearFrom: {
          type: "integer",
          description: "Only papers published in this year or later."
        },
        yearTo: {
          type: "integer",
          description: "Only papers published in this year or earlier."
        },
        ragEnabled: {
          type: "boolean",
          description: "true only papers in the local RAG index; false only papers excluded from it."
        },
        ragIndexStatus: {
          type: ["string","array"],
          items: {
            type: "string",
            enum: ["none","lexical-only","pending","ready","stale","failed"]
          },
          description: "Filter by RAG index status (single value or array, including 'lexical-only')."
        },
        mineruStatus: {
          type: ["string","array"],
          items: {
            type: "string",
            enum: ["parsed","missing","unknown"]
          },
          description: "Filter by MinerU parse status (single value or array: 'parsed', 'missing', or 'unknown')."
        },
        includeProcessingStatus: {
          type: "boolean",
          default: false,
          description: "Include ragIndexStatus, mineruStatus, and sourceStatus fields on each returned paper."
        },
        sort: {
          type: "string",
          enum: ["default","recent","year","title"],
          description: "Sort order: default (library order), recent (import time), year (newest first), title (A-Z)."
        }
      }
    },
    order: 0,
    canonical: {
      operationId: "paper.search",
      path: ["paper","search"],
      writeClass: "read",
      profiles: ["full","core"],
      positionals: [
        {
          name: "query",
          description: "Optional search query"
        }
      ]
    },
    coreOrder: 0,
    toolHasWriteClass: false
  },
  {
    name: "get_paper_details",
    domain: "papers",
    method: "getPaperDetails",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Get complete bibliographic metadata, abstract, notes, citations, and attachments for a specific paper by its paperId. Includes ragEnabled (false means excluded from the local RAG index). attachments include id, kind, language (BCP 47 tag or null), storedPath, relativePath, fileName, fileSize, and missing. kind \"translated-pdf\" entries are translated PDFs attached for side-by-side reading (multiple languages/editions supported); kind \"pdf\" is the original file.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The unique ID of the paper in PaperQuay."
        }
      },
      required: ["paperId"]
    },
    order: 1,
    canonical: {
      operationId: "paper.get",
      path: ["paper","get"],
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
    coreOrder: 1,
    toolHasWriteClass: false
  },
  {
    name: "import_pdfs",
    conditional: true,
    domain: "papersWrite",
    method: "importPdfs",
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Import local PDF files into the PaperQuay library. Copies each file into the library storage directory (per importMode), deduplicates by content hash and by metadata DOI/title when provided, and optionally assigns papers to a category (existing targetCategoryId, or categoryName which is created when missing). Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true. Does not fetch Crossref references (unlike the desktop import).",
    inputSchema: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Absolute paths of the local PDF files to import."
        },
        metadata: {
          type: "object",
          description: "Optional per-file metadata overrides, keyed by the exact source path. Supported keys: title, titleZh, authors (string[]), authorDetails (object[]), year, publication, doi, url, abstractText, itemType, publisher, institution, reportNumber, volume, issue, pages, isbn, issn, language (BCP 47), citationKey, keywords (string[]), tags (string[]). authorDetails takes precedence over authors.",
          additionalProperties: {
            type: "object"
          }
        },
        targetCategoryId: {
          type: "string",
          description: "Existing non-system category ID to assign all imported papers to (mutually exclusive with categoryName). Use list_categories to discover IDs."
        },
        categoryName: {
          type: "string",
          description: "Root category name to assign imported papers to; created when no non-system root category with that name (case-insensitive) exists."
        },
        importMode: {
          type: "string",
          enum: ["copy","move","keep"],
          description: "File handling mode; defaults to the library's importMode setting ('copy'). 'copy' copies into the storage dir, 'move' moves the original file, 'keep' references the original path without copying."
        },
        ragEnabled: {
          type: "boolean",
          description: "Optional override for initial RAG membership of newly imported papers; when omitted, respects target category defaultRagEnabled."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["paths"]
    },
    order: 24,
    canonical: {
      operationId: "paper.import",
      path: ["paper","import"],
      writeClass: "A",
      profiles: ["full","core"],
      supportsJsonl: true,
      positionals: [
        {
          name: "paths",
          description: "PDF file paths",
          variadic: true
        }
      ]
    },
    coreOrder: 5,
    toolHasWriteClass: false
  },
  {
    name: "get_library_overview",
    domain: "papers",
    method: "getLibraryOverview",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Summarize the whole PaperQuay library in one call: paper counts, favorites, uncategorized records, attachments, top categories, recent imports, RAG index health, and note counts. Use it before broad searches to see what exists.",
    inputSchema: {
      type: "object",
      properties: {
        includeTags: {
          type: "boolean",
          description: "Include the top 20 tags by usage.",
          default: false
        },
        recentLimit: {
          type: "integer",
          description: "Number of recently imported papers to return (default 5, max 20).",
          default: 5
        },
        topCategories: {
          type: "integer",
          description: "Number of categories to return, ordered by paper count (default 10, max 50).",
          default: 10
        }
      }
    },
    order: 27,
    canonical: {
      operationId: "library.overview",
      path: ["library","overview"],
      writeClass: "read",
      profiles: ["full","core"]
    },
    coreOrder: 7,
    toolHasWriteClass: false
  },
  {
    name: "get_paper_brief",
    domain: "papers",
    method: "getPaperBrief",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "One-call deep-reading context for one paper: metadata, attachments and translated PDF state, RAG index state, outline (first 30 sections), recent annotations, note counts, and references. Use it instead of separate get_paper_details / get_paper_outline / list_annotations calls before reading or writing.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The paper ID in PaperQuay."
        },
        outlineLimit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 30,
          description: "Maximum outline sections to include."
        },
        outlineMaxDepth: {
          type: "integer",
          minimum: 1,
          maximum: 6,
          default: 2,
          description: "Maximum outline heading depth."
        },
        includeAiSummary: {
          type: "boolean",
          default: true,
          description: "Include the AI-derived navigation summary."
        },
        includeOutline: {
          type: "boolean",
          description: "Include the section outline (MinerU headings, RAG section paths as fallback).",
          default: true
        },
        includeAnnotations: {
          type: "boolean",
          description: "Include recent PDF highlights and area annotations.",
          default: true
        },
        annotationLimit: {
          type: "integer",
          description: "Maximum annotations to include (default 5, max 20).",
          default: 5
        },
        referenceLimit: {
          type: "integer",
          description: "Maximum references to include (default 10, max 50).",
          default: 10
        }
      },
      required: ["paperId"]
    },
    order: 28,
    canonical: {
      operationId: "paper.brief",
      path: ["paper","brief"],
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
    coreOrder: 2,
    toolHasWriteClass: false
  },
  {
    name: "get_papers_brief",
    domain: "paperBriefs",
    method: "getPapersBrief",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Get lightweight deep-reading briefs for 1-20 papers in one call, preserving input order and returning missingPaperIds. Includes metadata, attachment/index state, a bounded outline, note/annotation counts, and reference counts.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "1-20 paper IDs; duplicates are removed while preserving order."
        },
        includeOutline: {
          type: "boolean",
          default: true
        },
        outlineLimit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 15
        },
        outlineMaxDepth: {
          type: "integer",
          minimum: 1,
          maximum: 6,
          default: 2
        },
        includeAiSummary: {
          type: "boolean",
          default: false
        },
        includeAnnotations: {
          type: "boolean",
          default: false
        },
        annotationLimit: {
          type: "integer",
          minimum: 0,
          maximum: 20,
          default: 5
        },
        referenceLimit: {
          type: "integer",
          minimum: 0,
          maximum: 50,
          default: 5
        }
      },
      required: ["paperIds"]
    },
    order: 29,
    canonical: {
      operationId: "paper.briefs",
      path: ["paper","briefs"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "paperIds",
          description: "Paper IDs",
          variadic: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "get_document_overview",
    domain: "paperBriefs",
    method: "getDocumentOverview",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read persisted long-document overview and chapter/section summary cards from rag_documents and rag_nodes (read-only, zero LLM calls). Respects ADR-0003 ragEnabled=false exclusion (withholding RAG summaries with ragPaused: true), degrades cleanly on legacy pre-v0.11 databases without rag_documents/rag_nodes (overviewStatus: \"none\"), and returns deterministic locatorState.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The paper ID in PaperQuay."
        },
        includeNodeSummaries: {
          type: "boolean",
          default: true,
          description: "Include persisted per-chapter/section summary text and previews on returned nodes (default true)."
        },
        maxDepth: {
          type: "integer",
          minimum: 1,
          maximum: 4,
          default: 2,
          description: "Maximum outline node depth to return (1-4, default 2)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Offset for paginating returned outline nodes (default 0)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 50,
          description: "Maximum outline nodes to return per page (1-100, default 50)."
        }
      },
      required: ["paperId"]
    },
    order: 32,
    canonical: {
      operationId: "overview.get",
      path: ["overview","get"],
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
    name: "export_citations",
    domain: "papers",
    method: "exportCitations",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Export citations for up to 50 papers as BibTeX, RIS, CSL-JSON, GB/T 7714, APA 7, IEEE, or LaTeX \\cite{}. Powered by the unified citation engine shared with Desktop for byte-identical output. Read-only; returns the formatted text plus missing paper IDs.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Paper IDs to export (1-50)."
        },
        format: {
          type: "string",
          enum: ["bibtex","ris","csl-json","gbt7714","apa7","ieee","latex-cite"],
          description: "Output format (default bibtex).",
          default: "bibtex"
        },
        includeAbstract: {
          type: "boolean",
          description: "Include abstracts in BibTeX, RIS, or CSL-JSON output.",
          default: true
        }
      },
      required: ["paperIds"]
    },
    order: 35,
    canonical: {
      operationId: "paper.export_citations",
      path: ["paper","export-citations"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "paperIds",
          description: "Paper IDs to export",
          variadic: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_annotations",
    domain: "papers",
    method: "listAnnotations",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List PDF highlights and area annotations of one paper, ordered by page, with excerpt, comment, color, bbox, page number and note ID. Read-only; use it when the answer depends on what the user marked while reading.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The paper ID in PaperQuay."
        },
        type: {
          type: "string",
          enum: ["all","highlight","area"],
          description: "Annotation type filter (default all).",
          default: "all"
        },
        pageNumber: {
          type: "integer",
          description: "Optional 1-based PDF page number."
        },
        limit: {
          type: "integer",
          description: "Maximum annotations to return (default 50, max 100).",
          default: 50
        },
        offset: {
          type: "integer",
          description: "Offset for paging through annotations.",
          default: 0
        }
      },
      required: ["paperId"]
    },
    order: 36,
    canonical: {
      operationId: "annotation.list",
      path: ["annotation","list"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "paperId",
          description: "Optional Paper ID"
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_categories",
    domain: "papers",
    method: "listCategories",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List all PaperQuay library categories (system and user) with parent/child structure and paper counts. Read-only. Use it to discover categoryId values for import_pdfs, manage_category, set_paper_categories, and the search_papers categoryId filter.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    order: 37,
    canonical: {
      operationId: "category.list",
      path: ["category","list"],
      writeClass: "read",
      profiles: ["full","core"]
    },
    coreOrder: 8,
    toolHasWriteClass: false
  },
  {
    name: "manage_category",
    domain: "papersWrite",
    method: "manageCategory",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Create, rename, move, update (e.g. defaultRagEnabled policy), or delete a PaperQuay library category. delete cascades to all descendant categories, unlinks papers (never deletes papers), and returns affected category/paper counts. System categories (all/recent/uncategorized/favorites) cannot be modified, moved, deleted, or used as a parent. rename/move/update/delete require expectedUpdatedAt while the app is running; cascading delete also accepts expectedCategoryVersions for every affected descendant.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create","rename","move","update","delete"],
          description: "The operation to perform."
        },
        categoryId: {
          type: "string",
          description: "Target category ID (required for rename/move/update/delete)."
        },
        name: {
          type: "string",
          description: "Category name (required for create/rename; optional for update)."
        },
        parentId: {
          type: "string",
          description: "Parent category ID for create/move; omit or empty for root level. Moving a category under itself or its own descendant is rejected."
        },
        sortOrder: {
          type: "integer",
          description: "Optional explicit sort order applied by move or update."
        },
        defaultRagEnabled: {
          type: "boolean",
          description: "Default initial RAG membership for papers newly imported into this category (default true; child categories inherit parent on create when omitted). Does not retroactively change existing papers."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Target category updatedAt from list_categories. Required for rename/move/delete while PaperQuay is running."
        },
        expectedCategoryVersions: {
          type: "object",
          description: "Version snapshot { categoryId: updatedAt } for every affected descendant on a cascading delete. Any changed version rejects the whole delete."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["action"]
    },
    order: 38,
    canonical: {
      operationId: "category.manage",
      path: ["category","manage"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "set_paper_categories",
    domain: "papersWrite",
    method: "setPaperCategories",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Assign or remove non-system categories on one or more papers. Use replace to set the exact category list, or add/remove to adjust it (replace cannot be combined with add/remove). Every paper is version-checked; any stale expectedUpdatedAt rejects the whole batch (all-or-nothing). System categories are computed by the app and cannot be assigned; use update_paper isFavorite for favorites.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Paper IDs to update. Every ID must exist, otherwise nothing is changed."
        },
        add: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Category IDs to add to each paper."
        },
        remove: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Category IDs to remove from each paper."
        },
        replace: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Exact category list to set on each paper (mutually exclusive with add/remove)."
        },
        expectedUpdatedAt: EXPECTED_UPDATED_AT_SCHEMA,
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["paperIds"]
    },
    order: 39,
    canonical: {
      operationId: "paper.set_categories",
      path: ["paper","set-categories"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "set_papers_rag_enabled",
    domain: "papersWrite",
    method: "setPapersRagEnabled",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Batch toggle local RAG knowledge-base membership for 1-200 papers in one atomic transaction. Strictly preserves existing RAG indexes, PDFs, MinerU cache, and notes (setting ragEnabled=false pauses participation and excludes the papers from RAG search and semantic similarity; setting ragEnabled=true immediately restores preserved indexes). Any stale expectedUpdatedAt rejects the whole batch with PAPER_CONFLICT.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "1-200 paper IDs to update. Every ID must exist, otherwise nothing is changed."
        },
        ragEnabled: {
          type: "boolean",
          description: "true to include in the local RAG knowledge base; false to pause/exclude while preserving existing indexes."
        },
        expectedUpdatedAt: EXPECTED_UPDATED_AT_SCHEMA,
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["paperIds","ragEnabled"]
    },
    order: 40,
    canonical: {
      operationId: "paper.set_rag",
      path: ["paper","set-rag"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "update_paper",
    domain: "papersWrite",
    method: "updatePaper",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Update bibliographic metadata, incremental tags (addTags/removeTags), or RAG membership of an existing paper. Only whitelisted fields are accepted: title, titleZh, authors (string[]), authorDetails (object[]), year, publication, doi, url, abstractText, itemType, publisher, institution, reportNumber, volume, issue, pages, isbn, issn, language (BCP 47), citationKey, tier (T1|T2|T3|ref|archive|null), keywords (string[]), tags (string[]), addTags (string[]), removeTags (string[]), userNote, aiSummary, citation, isFavorite, ragEnabled (boolean). tags cannot be combined with addTags/removeTags. authorDetails takes precedence over authors when both are provided. Setting ragEnabled=false excludes the paper from RAG search and semantic similarity while preserving its existing RAG index (as well as PDFs, MinerU cache, and notes); setting ragEnabled=true re-enables membership and immediately restores any preserved index without rebuilding. Unknown fields are rejected. Pass expectedUpdatedAt for checked parallel writes; stale versions return PAPER_CONFLICT.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The unique ID of the paper in PaperQuay."
        },
        title: {
          type: "string"
        },
        titleZh: {
          type: "string",
          description: "Chinese title."
        },
        authors: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Full author list, replacing the existing one."
        },
        authorDetails: {
          type: "array",
          description: "Detailed authors, replacing the existing list; takes precedence over authors. Each item accepts name, givenName, familyName, affiliation, and ORCID.",
          items: {
            type: "object"
          }
        },
        year: {
          type: ["string","integer","null"],
          description: "Publication year."
        },
        publication: {
          type: "string"
        },
        doi: {
          type: "string"
        },
        url: {
          type: "string"
        },
        abstractText: {
          type: "string"
        },
        itemType: {
          type: "string",
          description: "e.g. journalArticle, conferencePaper, book, thesis, report."
        },
        publisher: {
          type: "string"
        },
        institution: {
          type: "string"
        },
        reportNumber: {
          type: "string"
        },
        volume: {
          type: "string"
        },
        issue: {
          type: "string"
        },
        pages: {
          type: "string"
        },
        isbn: {
          type: "string"
        },
        issn: {
          type: "string"
        },
        language: {
          type: "string",
          description: "Paper language as a BCP 47 tag, for example en or zh-Hans."
        },
        citationKey: {
          type: "string",
          description: "Optional citation key matching ^[A-Za-z0-9_:\\-.]+$. Empty clears it; duplicate keys are allowed."
        },
        tier: {
          type: ["string","null"],
          enum: ["T1","T2","T3","ref","archive","",null],
          description: "First-class quality/role tier (T1, T2, T3, ref, archive). Empty string or null clears it."
        },
        keywords: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Full keyword list, replacing the existing one."
        },
        tags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Full tag list, replacing the existing one (mutually exclusive with addTags/removeTags)."
        },
        addTags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Tags to add incrementally (case-insensitive deduplication; preserves existing tag casing)."
        },
        removeTags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Tags to remove incrementally (case-insensitive match)."
        },
        userNote: {
          type: "string"
        },
        aiSummary: {
          type: "string"
        },
        citation: {
          type: "string"
        },
        isFavorite: {
          type: "boolean"
        },
        ragEnabled: {
          type: "boolean",
          description: "Whether the paper participates in the RAG knowledge base. Setting false excludes the paper from RAG search and semantic similarity while preserving its existing RAG index (as well as PDFs, MinerU cache, and notes); setting true re-enables membership and immediately restores any preserved index without rebuilding."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Paper updatedAt from get_paper_details. Required while PaperQuay is running; a mismatch returns PAPER_CONFLICT with the current updatedAt."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["paperId"]
    },
    order: 41,
    canonical: {
      operationId: "paper.update",
      path: ["paper","update"],
      writeClass: "B",
      profiles: ["full","core"],
      positionals: [
        {
          name: "paperId",
          description: "Paper ID",
          required: true
        }
      ]
    },
    coreOrder: 6,
    toolHasWriteClass: false
  },
  {
    name: "batch_update_papers",
    domain: "papersWrite",
    method: "batchUpdatePapers",
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Atomically update metadata, incremental tags (addTags/removeTags), and lossless ragEnabled flags for 1-200 papers in a single SQLite transaction. Each item targets a unique paperId and may provide addTags, removeTags, and/or patch (using the same whitelisted fields as update_paper). patch.tags is mutually exclusive with addTags/removeTags. Any validation error, unknown paperId, or stale expectedUpdatedAt rolls back the entire batch.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "1-200 update entries, each with unique paperId, optional expectedUpdatedAt, addTags, removeTags, and/or patch.",
          items: {
            type: "object"
          }
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["items"]
    },
    order: 42,
    canonical: {
      operationId: "paper.batch_update",
      path: ["paper","batch-update"],
      writeClass: "B",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: false
  },
  {
    name: "preview_delete_papers",
    domain: "papersWrite",
    method: "previewDeletePapers",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only delete preview. Lists each target paper with updatedAt, every attachment and its status, files that will be deleted, shared files referenced by other papers/attachments, and files outside the managed library paths. Pass the returned previewVersion to delete_papers. Always preview and confirm with the user before deleting.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Paper IDs to preview."
        },
        deleteFiles: {
          type: "boolean",
          description: "Preview removing every attachment file of the selected papers (default false).",
          default: false
        },
        deleteFilePaperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Paper IDs whose attachment files should be removed (must be a subset of paperIds)."
        }
      },
      required: ["paperIds"]
    },
    order: 43,
    canonical: {
      operationId: "paper.preview_delete",
      path: ["paper","preview-delete"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "paperIds",
          description: "Paper IDs to preview deletion",
          variadic: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "delete_papers",
    domain: "papersWrite",
    method: "deletePapers",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Delete one or more papers from the PaperQuay library. By default only database records are removed; deleteFiles: true removes every managed attachment file, deleteFilePaperIds removes files only for the listed papers. Only managed files not shared with another record are deleted; shared/unmanaged files are kept and reported. The database commits before files are touched, and file failures return partialFailure with fileErrors. While PaperQuay is running you must pass the previewVersion from preview_delete_papers; a stale preview rejects the whole delete.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Paper IDs to delete. Every ID must exist, otherwise nothing is changed."
        },
        deleteFiles: {
          type: "boolean",
          description: "Also delete managed attachment files from the library storage directory (default false).",
          default: false
        },
        deleteFilePaperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Only delete files for these paper IDs (must be a subset of paperIds)."
        },
        previewVersion: {
          type: "string",
          description: "previewVersion returned by preview_delete_papers. Required while PaperQuay is running; a mismatch returns PAPER_CONFLICT and requires a new preview."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["paperIds"]
    },
    order: 44,
    canonical: {
      operationId: "paper.delete",
      path: ["paper","delete"],
      writeClass: "C",
      profiles: ["full"],
      positionals: [
        {
          name: "paperIds",
          description: "Paper IDs to delete",
          variadic: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "set_category_rag_enabled",
    domain: "papersWrite",
    method: "setCategoryRagEnabled",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Losslessly toggle RAG membership (ragEnabled) for every paper in a non-system category and all its descendant categories in a single transaction, preserving existing RAG indexes and returning sharedPaperCount.",
    inputSchema: {
      type: "object",
      required: ["categoryId","ragEnabled"],
      properties: {
        categoryId: {
          type: "string",
          description: "Non-system category ID (includes all descendant categories)."
        },
        ragEnabled: {
          type: "boolean",
          description: "true to include all papers in the category subtree in RAG; false to exclude them losslessly."
        },
        expectedUpdatedAt: {
          type: ["number","object"],
          description: "Optional version snapshot (single number or { [paperId]: updatedAt }) required in strict parallel mode."
        },
        allowWhileAppRunning: {
          type: "boolean",
          default: false,
          description: "Allow a checked parallel write while PaperQuay desktop is running (default false)."
        }
      }
    },
    order: 69,
    canonical: {
      operationId: "category.rag",
      path: ["category","rag"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      operationId: "category.set_rag_enabled",
      cliMeta: {
        summary: "Toggle RAG membership for a category subtree in one transaction"
      }
    }
  },
  {
    name: "find_duplicate_papers",
    domain: "libraryGovernance",
    method: "findDuplicatePapers",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Detect duplicate paper clusters in the library by PDF SHA-256 hash, normalized DOI, or fuzzy title similarity (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        titleThreshold: {
          type: "number",
          minimum: 0.5,
          maximum: 1,
          default: 0.9,
          description: "Title similarity threshold for fuzzy duplicate clustering (0.5-1.0, default 0.90)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 50,
          description: "Maximum duplicate clusters to return per page (1-500, default 50)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset into detected clusters (default 0)."
        }
      }
    },
    order: 96,
    canonical: {
      operationId: "paper.duplicates",
      path: ["paper","duplicates"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Find duplicate paper groups by SHA-256, DOI, or title similarity"
      }
    }
  },
  {
    name: "merge_duplicate_papers",
    asyncHandler: true,
    domain: "libraryGovernance",
    method: "mergeDuplicatePapers",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Preview (dryRun: true) or merge duplicate papers into targetPaperId under cross-process leases. Re-verifies revisions, attachment fingerprints, and managed file ownership inside the lock, migrates attachments/notes/QA/graph relations, guarantees a single primary original PDF, and marks external writes.",
    inputSchema: {
      type: "object",
      required: ["targetPaperId","sourcePaperIds"],
      properties: {
        targetPaperId: {
          type: "string",
          description: "Primary paper ID to retain after merging."
        },
        sourcePaperIds: {
          type: "array",
          items: {
            type: "string"
          },
          minItems: 1,
          description: "Duplicate paper IDs to merge into targetPaperId."
        },
        dryRun: {
          type: "boolean",
          default: false,
          description: "Preview merge plan, planHash, and file verification without mutating the library (default false)."
        },
        deleteMergedFiles: {
          type: "boolean",
          default: false,
          description: "Consolidate and delete byte-identical managed PDF copies after merging (default false)."
        },
        planHash: {
          type: "string",
          description: "Optional planHash from a prior dryRun; verified inside the lock before merging."
        },
        expectedUpdatedAt: {
          type: ["number","object"],
          description: "Optional optimistic version snapshot (single number or { [paperId]: updatedAt }) required in strict parallel mode."
        },
        allowWhileAppRunning: {
          type: "boolean",
          default: false,
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled."
        }
      }
    },
    order: 97,
    canonical: {
      operationId: "paper.merge",
      path: ["paper","merge"],
      writeClass: "C",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Merge duplicate papers into a single primary paper record"
      }
    }
  },
  {
    name: "extract_paper_references",
    asyncHandler: true,
    domain: "libraryGovernance",
    method: "extractPaperReferences",
    conditional: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    description: "Extract and store bibliographic references for one or multiple papers using local MinerU parse cache and/or Crossref API (source: auto | mineru | crossref), then record an external library write.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "Single paper ID to extract references for."
        },
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Batch of paper IDs to extract references for."
        },
        source: {
          type: "string",
          enum: ["auto","mineru","crossref"],
          default: "auto",
          description: "Extraction source: 'auto' (MinerU first, fallback to Crossref), 'mineru', or 'crossref'."
        },
        force: {
          type: "boolean",
          default: false,
          description: "Re-extract and overwrite previously extracted references for the selected source (default false)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          default: false,
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled."
        }
      }
    },
    order: 98,
    canonical: {
      operationId: "paper.extract_refs",
      path: ["paper","extract-refs"],
      writeClass: "A",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Extract paper references from MinerU cache and/or Crossref"
      }
    }
  },
  {
    name: "list_missing_cited_papers",
    domain: "libraryGovernance",
    method: "listMissingCitedPapers",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Rank frequently cited candidate papers referenced by papers in the local library that are not yet imported (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        minCitations: {
          type: "integer",
          minimum: 1,
          default: 2,
          description: "Minimum number of local papers citing a missing work (default 2)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 50,
          description: "Maximum ranked candidates to return (1-500, default 50)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset (default 0)."
        }
      }
    },
    order: 99,
    canonical: {
      operationId: "paper.missing_cited",
      path: ["paper","missing-cited"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List frequently cited papers missing from the local library"
      }
    }
  },
  {
    name: "list_saved_views",
    domain: "libraryGovernance",
    method: "listSavedViews",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List saved literature library filter views (read-only).",
    inputSchema: {
      type: "object",
      properties: {}
    },
    order: 100,
    canonical: {
      operationId: "view.list",
      path: ["view","list"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List saved filter views in the literature library"
      }
    }
  },
  {
    name: "manage_saved_views",
    domain: "libraryGovernance",
    method: "manageSavedViews",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Create, update, or delete saved literature library filter views (action: create | update | delete) and record an external library write.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["create","update","delete"],
          description: "Saved view operation: 'create', 'update', or 'delete'."
        },
        viewId: {
          type: "string",
          description: "Saved view ID (required for update/delete; optional custom ID for create)."
        },
        name: {
          type: "string",
          description: "Display name of the saved view (required for create)."
        },
        filters: {
          type: "object",
          description: "Filter criteria object (serialized to filterJson when filterJson is omitted)."
        },
        filterJson: {
          type: "string",
          description: "Raw JSON string for the view filter definition."
        },
        sortBy: {
          type: ["string","null"],
          description: "Optional sort field name."
        },
        sortDirection: {
          type: ["string","null"],
          enum: ["asc","desc",null],
          description: "Sort direction: 'asc', 'desc', or null."
        },
        pinned: {
          type: "boolean",
          description: "Whether the saved view is pinned."
        },
        sortOrder: {
          type: "integer",
          description: "Optional integer sort order."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Optional optimistic version check for update/delete."
        },
        allowWhileAppRunning: {
          type: "boolean",
          default: false,
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled."
        }
      }
    },
    order: 101,
    canonical: {
      operationId: "view.manage",
      path: ["view","manage"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Create, update, or delete a saved library filter view"
      }
    }
  }
];
