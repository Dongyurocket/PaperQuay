'use strict';

const { ANNOTATIONS_READ_LOCAL, ANNOTATIONS_WRITE_CREATE, ANNOTATIONS_WRITE_UPDATE, ANNOTATIONS_WRITE_DESTRUCTIVE, ALLOW_WHILE_APP_RUNNING_SCHEMA } = require('./schemaHelpers.cjs');

/** Static operation specifications, shared by MCP and CLI. */
module.exports = [
  {
    name: "get_paper_graph_neighbors",
    domain: "graph",
    method: "getPaperGraphNeighbors",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Inspect a paper's local knowledge-graph neighborhood (read-only): local library citations (both outgoing cites and incoming cited-by matched via inverted index), ABTT-centered semantic similarity neighbors (mutual-kNN), user custom relations, shared co-authors, and linked notes. Gracefully degrades with warnings if the RAG vector database or notes database is unavailable.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The unique ID of the paper in PaperQuay."
        },
        includeCitations: {
          type: "boolean",
          description: "Include local library citations (cites & citedBy). Default true.",
          default: true
        },
        includeSemantic: {
          type: "boolean",
          description: "Include ABTT mutual-kNN semantic neighbor papers from paperquay-rag.sqlite. Default true.",
          default: true
        },
        includeCustomRelations: {
          type: "boolean",
          description: "Include manually authored custom relations touching this paper. Default true.",
          default: true
        },
        includeCoAuthors: {
          type: "boolean",
          description: "Include local papers sharing normalized author names. Default true.",
          default: true
        },
        includeNotes: {
          type: "boolean",
          description: "Include notes attached or linked to this paper. Default true.",
          default: true
        },
        semanticNeighbors: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          default: 8,
          description: "Mutual-kNN k value (1-20, default 8)."
        },
        minCenteredCosine: {
          type: "number",
          minimum: 0,
          maximum: 0.95,
          default: 0.15,
          description: "Minimum ABTT-centered cosine threshold for semantic edges (default 0.15)."
        },
        bridge: {
          type: "boolean",
          default: true,
          description: "Include cross-component semantic bridge edges (isBridge). Default true."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 20,
          description: "Maximum items returned per neighbor list (1-50, default 20)."
        }
      },
      required: ["paperId"]
    },
    order: 2,
    canonical: {
      operationId: "graph.neighbors",
      path: ["graph","neighbors"],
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
    name: "get_library_graph_summary",
    domain: "graph",
    method: "getLibraryGraphSummary",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Analyze the whole PaperQuay knowledge graph (read-only): Top-N local citation hubs (cited-by / citing), suspected author name variants (guarded against common-surname false merges), tag co-occurrence pairs, institution/research-group coverage and cross-institution co-authorships, isolated papers, custom relation breakdown, optional Louvain communities, and RAG-enabled semantic coverage.",
    inputSchema: {
      type: "object",
      properties: {
        topN: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 15,
          description: "Maximum items returned per ranked section (1-50, default 15)."
        },
        includeCitationHubs: {
          type: "boolean",
          default: true,
          description: "Include Top-N local citation hubs (topCited & topCiting). Default true."
        },
        includeAuthorVariants: {
          type: "boolean",
          default: true,
          description: "Include suspected author name variant groups for human confirmation. Default true."
        },
        includeTagCooccurrence: {
          type: "boolean",
          default: true,
          description: "Include Top-N co-occurring tag pairs across papers. Default true."
        },
        includeInstitutions: {
          type: "boolean",
          default: true,
          description: "Include institution/research-group coverage, top institutions, and cross-institution co-authorships. Default true."
        },
        includeCommunities: {
          type: "boolean",
          default: false,
          description: "Compute Louvain communities across citations, co-authors, and custom relations. Default false."
        },
        includeIsolated: {
          type: "boolean",
          default: true,
          description: "Include isolated papers without local citation, co-author, or custom edges. Default true."
        }
      }
    },
    order: 3,
    canonical: {
      operationId: "graph.summary",
      path: ["graph","summary"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_graph_relations",
    domain: "graph",
    method: "listGraphRelations",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List manually authored custom knowledge-graph relations (read-only) with their id, source, target, label, description, weight, and updatedAt version token. Supports filtering by nodeId or label.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Optional node ID filter (paper:<id>, note:<id>, or bare paperId)."
        },
        label: {
          type: "string",
          description: "Optional case-insensitive label filter."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum relations returned per page (1-200, default 50)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Offset for pagination (default 0)."
        }
      }
    },
    order: 4,
    canonical: {
      operationId: "graph.relations",
      path: ["graph","relations"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "manage_graph_relation",
    asyncHandler: true,
    domain: "graph",
    method: "manageGraphRelation",
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Create, batch-create (up to 100), update, or delete custom knowledge-graph relations between verified local paper or note nodes. Accepts paper:<id>, note:<id>, or bare paperId. Enforces write guards, node existence checks, optimistic locking (expectedUpdatedAt -> GRAPH_RELATION_CONFLICT), atomic JSON writes, and desktop graph hot-refresh.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create","batch_create","update","delete"],
          description: "Mutation action: create, batch_create, update, or delete."
        },
        source: {
          type: "string",
          description: "For create: source node ID (paper:<id>, note:<id>, or bare paperId)."
        },
        target: {
          type: "string",
          description: "For create: target node ID (paper:<id>, note:<id>, or bare paperId)."
        },
        label: {
          type: "string",
          description: "For create/update: concise relation label (max 80 chars, e.g. 方法继承, 实验验证, 同课题组)."
        },
        description: {
          type: "string",
          description: "For create/update: optional evidence note or rationale (max 2000 chars)."
        },
        weight: {
          type: "number",
          minimum: 0.1,
          maximum: 1,
          description: "For create/update: optional edge weight between 0.1 and 1 (default 0.58)."
        },
        relations: {
          type: "array",
          items: {
            type: "object"
          },
          description: "For batch_create: 1-100 objects with { source, target, label, description?, weight? }."
        },
        relationId: {
          type: "string",
          description: "For update/delete: custom relation ID from list_graph_relations."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "For update/delete: updatedAt read from list_graph_relations. Required while PaperQuay is running."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["action"]
    },
    order: 5,
    canonical: {
      operationId: "graph.manage_relation",
      path: ["graph","manage-relation"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_author_aliases",
    domain: "graph",
    method: "listAuthorAliases",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List persisted author alias merge rules (author_aliases) and optionally detect suspected author name variant clusters (including middle-name, initial, and East Asian hyphenated/concatenated variants with paper counts, affiliations, and ORCID) for human confirmation. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        includeVariantCandidates: {
          type: "boolean",
          default: true,
          description: "Include detected suspected author variant clusters alongside persisted alias rules. Default true."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 30,
          description: "Maximum variant candidate clusters to return (1-100, default 30)."
        }
      }
    },
    order: 6,
    canonical: {
      operationId: "graph.author_aliases",
      path: ["graph","author-aliases"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "manage_author_alias",
    conditional: true,
    domain: "graph",
    method: "manageAuthorAlias",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Create/update (upsert) or remove (delete) a persisted author alias merge rule in author_aliases so knowledge-graph co-author and institution perspectives unify confirmed author name variants. Guarded by ADR-0006 write protection (allowWhileAppRunning + expectedUpdatedAt optimistic locking when updating/deleting existing rules) and triggers desktop library/graph hot-refresh.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["upsert","delete"],
          description: "Mutation action: upsert (confirm/update merge rule) or delete (remove alias rule)."
        },
        aliasKey: {
          type: "string",
          description: "Variant author name, normalized name key, or orcid:<id> to map or remove."
        },
        canonicalKey: {
          type: "string",
          description: "For upsert: optional canonical identity key (defaults to orcid:<canonicalOrcid> or normalized canonicalName)."
        },
        canonicalName: {
          type: "string",
          description: "For upsert: preferred canonical author display name."
        },
        canonicalOrcid: {
          type: "string",
          description: "For upsert: optional validated ORCID (0000-0000-0000-000X)."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "updatedAt from list_author_aliases; required while PaperQuay is running when updating or deleting an existing alias rule."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["action","aliasKey"]
    },
    order: 7,
    canonical: {
      operationId: "graph.manage_author_alias",
      path: ["graph","manage-author-alias"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "zotero_list_collections",
    asyncHandler: true,
    domain: "zotero",
    method: "zoteroListCollections",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List collections/folders from the local Zotero library, including item counts and hierarchical keys.",
    inputSchema: {
      type: "object",
      properties: {
        dataDir: {
          type: "string",
          description: "Optional custom Zotero data directory. Omit to auto-detect."
        }
      }
    },
    order: 20,
    canonical: {
      operationId: "zotero.collections",
      path: ["zotero","collections"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "zotero_search_items",
    asyncHandler: true,
    domain: "zotero",
    method: "zoteroSearchItems",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Search items in the local Zotero library by title, author, year, DOI, or within a specific collection.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords to search in title, creators, year, or DOI."
        },
        collectionKey: {
          type: "string",
          description: "Optional Zotero collection key to narrow down search to a specific collection."
        },
        limit: {
          type: "integer",
          description: "Maximum items to return (default 50, max 200).",
          default: 50
        },
        dataDir: {
          type: "string",
          description: "Optional custom Zotero data directory. Omit to auto-detect."
        }
      }
    },
    order: 21,
    canonical: {
      operationId: "zotero.search",
      path: ["zotero","search"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "zotero_preview_sync",
    asyncHandler: true,
    domain: "zotero",
    method: "zoteroPreviewSync",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Preview diff before syncing items or a collection from Zotero to PaperQuay. Checks which items are ready, already exist, or lack local PDFs.",
    inputSchema: {
      type: "object",
      properties: {
        itemKeys: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Specific Zotero item keys to check for syncing."
        },
        collectionKey: {
          type: "string",
          description: "Zotero collection key to check for syncing."
        },
        dataDir: {
          type: "string",
          description: "Optional custom Zotero data directory. Omit to auto-detect."
        }
      }
    },
    order: 22,
    canonical: {
      operationId: "zotero.preview_sync",
      path: ["zotero","preview-sync"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "paperquay_sync_from_zotero",
    asyncHandler: true,
    conditional: true,
    domain: "zotero",
    method: "paperquaySyncFromZotero",
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Import selected items or a collection from the local Zotero library into PaperQuay, copying local PDFs and preserving metadata and collections. Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is explicitly set.",
    inputSchema: {
      type: "object",
      properties: {
        itemKeys: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Specific Zotero item keys to import into PaperQuay."
        },
        collectionKey: {
          type: "string",
          description: "Zotero collection key to import into PaperQuay."
        },
        targetCategoryId: {
          type: "string",
          description: "Optional target PaperQuay category ID to assign imported papers to."
        },
        createCollectionCategory: {
          type: "boolean",
          description: "Whether to create/use a category matching the Zotero collection name when targetCategoryId is omitted (default true).",
          default: true
        },
        ragEnabled: {
          type: "boolean",
          description: "Optional override for initial RAG membership of newly imported papers; when omitted, respects target category defaultRagEnabled."
        },
        dataDir: {
          type: "string",
          description: "Optional custom Zotero data directory. Omit to auto-detect."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 23,
    canonical: {
      operationId: "zotero.sync",
      path: ["zotero","sync"],
      writeClass: "A",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: false
  },
  {
    name: "list_paper_references",
    domain: "graph",
    method: "listPaperReferences",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List the references of one paper from PaperQuay paper_references, ordered by sequence, and mark which entries already exist in the local library by DOI or title. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "The paper ID in PaperQuay."
        },
        limit: {
          type: "integer",
          description: "Maximum references to return (default 50, max 200).",
          default: 50
        },
        offset: {
          type: "integer",
          description: "Offset for paging through long reference lists.",
          default: 0
        },
        resolveInLibrary: {
          type: "boolean",
          description: "Match each reference against the local library by DOI or title and return inLibrary/paperId.",
          default: true
        }
      },
      required: ["paperId"]
    },
    order: 34,
    canonical: {
      operationId: "paper.references",
      path: ["paper","references"],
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
    name: "inspect_runtime_diagnostics",
    domain: "diagnostics",
    method: "inspectRuntimeDiagnostics",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Inspect local PaperQuay runtime readiness across Node, SQLite, sqlite-vec, PDF.js/CMap/fonts, Embedding, MinerU, Rerank, and secret storage using sanitized 3-boolean flags (configured, supported, migrationRequired). Never returns secrets, masks, or sensitive paths.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    order: 77,
    canonical: {
      operationId: "doctor.runtime",
      path: ["doctor","runtime"],
      writeClass: "read",
      profiles: ["full","core"]
    },
    coreOrder: 19,
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Inspect runtime diagnostics for Node, SQLite, sqlite-vec, PDF.js, and AI services"
      }
    }
  },
  {
    name: "get_app_settings",
    domain: "settingsAndBackup",
    method: "getAppSettings",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read allowlisted non-sensitive PaperQuay settings, revision, and sanitized 3-boolean secretStatus (configured, supported, migrationRequired) via standalone public projection. Never reads or decrypts secrets.",
    inputSchema: {
      type: "object",
      properties: {
        keys: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional allowlisted setting keys to retrieve. Requesting secret or endpoint keys is rejected with SECRET_FIELD_FORBIDDEN."
        }
      }
    },
    order: 78,
    canonical: {
      operationId: "settings.get",
      path: ["settings","get"],
      writeClass: "read",
      profiles: ["full","core"]
    },
    coreOrder: 20,
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Read non-sensitive PaperQuay application settings and revision"
      },
      mcpMeta: {
        profiles: ["full"]
      }
    }
  },
  {
    name: "update_app_settings",
    domain: "settingsAndBackup",
    method: "updateAppSettings",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Patch allowlisted non-sensitive PaperQuay settings with expectedRevision optimistic locking and external settings notification. Strictly rejects all SECRET_KEYS, credential-bearing endpoint URLs, qaModelPresets, and sensitive paths with SECRET_FIELD_FORBIDDEN.",
    inputSchema: {
      type: "object",
      required: ["patch"],
      properties: {
        patch: {
          type: "object",
          description: "Non-sensitive allowlisted settings key/value pairs to update. All SECRET_KEYS, credential-bearing endpoint URLs (*BaseUrl/*ApiUrl/*Endpoint), qaModelPresets, and sensitive local paths are rejected with SECRET_FIELD_FORBIDDEN."
        },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description: "Optimistic lock revision read from get_app_settings (rejects stale updates with SETTINGS_CONFLICT)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 79,
    canonical: {
      operationId: "settings.set",
      path: ["settings","set"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Update allowlisted non-sensitive PaperQuay settings"
      }
    }
  },
  {
    name: "estimate_backup",
    asyncHandler: true,
    domain: "settingsAndBackup",
    method: "estimateBackup",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only size and entry count estimate for creating a secret-free encrypted PaperQuay backup archive.",
    inputSchema: {
      type: "object",
      properties: {
        preset: {
          type: "string",
          enum: ["migration","daily","custom"],
          default: "migration",
          description: "Backup scope preset (default \"migration\")."
        },
        includeRag: {
          type: "boolean",
          description: "Include rag.sqlite vector/FTS database."
        },
        includeMineruText: {
          type: "boolean",
          description: "Include MinerU JSON/Markdown text caches."
        },
        includeMineruImages: {
          type: "boolean",
          description: "Include MinerU extracted page/figure images."
        },
        includeDerived: {
          type: "boolean",
          description: "Include derived caches."
        },
        includeVault: {
          type: "boolean",
          default: true,
          description: "Include configured notes vault files."
        },
        includePdfs: {
          type: "boolean",
          default: true,
          description: "Include stored PDF attachments."
        }
      }
    },
    order: 80,
    canonical: {
      operationId: "backup.estimate",
      path: ["backup","estimate"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Estimate backup entry counts and archive size"
      }
    }
  },
  {
    name: "export_backup",
    asyncHandler: true,
    domain: "settingsAndBackup",
    method: "exportBackup",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Create a secret-free (excludeSecretsForAgent: true, stripping all secrets and renderer-local-storage.json) encrypted .pqbackup archive in the managed <dataDir>/exports/ directory. Requires a controlled credentialRef (e.g. env:PAPERQUAY_BACKUP_PASSWORD) or CLI --password-stdin; rejects plaintext password args and never downgrades to an unencrypted archive.",
    inputSchema: {
      type: "object",
      properties: {
        credentialRef: {
          type: "string",
          description: "Opaque encryption credential reference (e.g. \"env:PAPERQUAY_BACKUP_PASSWORD\"). Plaintext password arguments are forbidden; missing credentials return SECURE_CREDENTIAL_REQUIRED."
        },
        fileName: {
          type: "string",
          description: "Optional .pqbackup filename created inside the managed <dataDir>/exports/ directory (never overwrites existing files)."
        },
        destinationPath: {
          type: "string",
          description: "Optional absolute destination path strictly within <dataDir>/exports/ or a preconfigured export directory."
        },
        preset: {
          type: "string",
          enum: ["migration","daily","custom"],
          default: "migration",
          description: "Backup scope preset (default \"migration\")."
        },
        includeRag: {
          type: "boolean",
          description: "Include rag.sqlite snapshot."
        },
        includeMineruText: {
          type: "boolean",
          description: "Include MinerU text caches."
        },
        includeMineruImages: {
          type: "boolean",
          description: "Include MinerU image assets."
        },
        includeDerived: {
          type: "boolean",
          description: "Include derived caches."
        },
        includeVault: {
          type: "boolean",
          default: true,
          description: "Include configured notes vault."
        },
        includePdfs: {
          type: "boolean",
          default: true,
          description: "Include stored PDF attachments."
        },
        compressionLevel: {
          type: "string",
          enum: ["fast","standard","none"],
          default: "standard",
          description: "Archive compression level."
        },
        verifyAfterExport: {
          type: "boolean",
          default: true,
          description: "Run encrypted container integrity self-verification after writing (default true)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 81,
    canonical: {
      operationId: "backup.export",
      path: ["backup","export"],
      writeClass: "C",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Export a secret-free encrypted .pqbackup archive"
      }
    }
  },
  {
    name: "audit_storage",
    asyncHandler: true,
    domain: "storageGovernance",
    method: "auditStorage",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only storage diagnostic summarizing RAG SQLite size, orphan RAG indexes, separate lexicalOnlyCount (never misclassified as reclaimable vectors), superseded pdf-text indexes, MinerU cache redundancies, vector fragmentation, reclaimable items, and a planHash.",
    inputSchema: {
      type: "object",
      properties: {
        topN: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 10,
          description: "Maximum number of top storage-consuming papers to include (1-50, default 10)."
        },
        includeTopPapers: {
          type: "boolean",
          default: true,
          description: "Whether to include the per-paper top storage breakdown (default true)."
        }
      }
    },
    order: 94,
    canonical: {
      operationId: "storage.audit",
      path: ["storage","audit"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Audit library, RAG, and MinerU cache storage usage and reclaimable space"
      }
    }
  },
  {
    name: "reclaim_storage",
    asyncHandler: true,
    domain: "storageGovernance",
    method: "reclaimStorage",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Preview (dryRun: true) or execute storage reclamation across orphan RAG indexes, superseded pdf-text, MinerU cache redundancies, and RAG vector compaction. Recomputes the live plan under a cross-process lease, rejects active jobs, symlinks, hardlinks, and out-of-root paths, skips rag_enabled=0 papers by default (unless includeDisabled: true), preserves lexical-only indexes, reports per-file outcomes, and marks an external rag write.",
    inputSchema: {
      type: "object",
      properties: {
        dryRun: {
          type: "boolean",
          default: false,
          description: "Set true to preview reclaimable bytes and per-file checks without deleting anything (default false)."
        },
        allSafe: {
          type: "boolean",
          default: false,
          description: "Convenience shortcut enabling orphanRag, supersededPdfText, and all four MinerU cache cleanup actions."
        },
        actions: {
          type: "object",
          description: "Explicit reclaim action flags.",
          properties: {
            orphanRag: {
              type: "boolean",
              default: false,
              description: "Prune RAG indexes for deleted papers."
            },
            supersededPdfText: {
              type: "boolean",
              default: false,
              description: "Reclaim legacy pdf-text indexes superseded by ready MinerU markdown indexes."
            },
            mineruDebugPdfs: {
              type: "boolean",
              default: false,
              description: "Remove MinerU *_origin.pdf, *_layout.pdf, and *_spans.pdf debug artifacts."
            },
            mineruRedundantJson: {
              type: "boolean",
              default: false,
              description: "Remove redundant MinerU *_model.json, layout.json, and superseded v1 content_list.json files."
            },
            mineruUnreferencedImages: {
              type: "boolean",
              default: false,
              description: "Remove images inside MinerU caches not referenced by full.md or content_list*.json."
            },
            mineruDeletedPaperCaches: {
              type: "boolean",
              default: false,
              description: "Remove MinerU cache directories belonging to deleted papers."
            },
            compactRag: {
              type: "boolean",
              default: false,
              description: "Compact sparse vector tables and VACUUM paperquay-rag.sqlite."
            },
            forceCompact: {
              type: "boolean",
              default: false,
              description: "Force RAG compaction even when below sparsity threshold."
            },
            quantizeInt8: {
              type: "boolean",
              default: false,
              description: "Offline float32-to-int8 vector quantization (zero API cost)."
            }
          }
        },
        planHash: {
          type: "string",
          description: "Optional planHash returned by audit_storage or a prior dryRun; verified against live state inside lock."
        },
        includeDisabled: {
          type: "boolean",
          default: false,
          description: "Include rag_enabled=0 papers when reclaiming superseded pdf-text indexes (default false, preserving paused papers)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          default: false,
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled."
        }
      }
    },
    order: 95,
    canonical: {
      operationId: "storage.reclaim",
      path: ["storage","reclaim"],
      writeClass: "C",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Preview or execute safe RAG and MinerU cache storage reclamation"
      }
    }
  },
  {
    name: "zotero_list_related_notes",
    asyncHandler: true,
    domain: "zotero",
    method: "zoteroListRelatedNotes",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List Zotero child notes and linked Markdown/text attachment notes associated with a local Zotero item key (read-only).",
    inputSchema: {
      type: "object",
      required: ["itemKey"],
      properties: {
        itemKey: {
          type: "string",
          description: "Zotero item key whose related notes and Markdown/text attachment notes should be retrieved."
        },
        dataDir: {
          type: "string",
          description: "Optional custom local Zotero data directory. Omit to auto-detect."
        },
        includeContent: {
          type: "boolean",
          default: true,
          description: "Include note body content in the response (default true)."
        },
        maxContentChars: {
          type: "integer",
          minimum: 100,
          maximum: 100000,
          default: 20000,
          description: "Maximum characters per note body before truncation (default 20000)."
        }
      }
    },
    order: 104,
    canonical: {
      operationId: "zotero.notes",
      path: ["zotero","notes"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "itemKey",
          description: "Zotero item key",
          required: true
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List local Zotero notes associated with an item key"
      }
    }
  }
];
