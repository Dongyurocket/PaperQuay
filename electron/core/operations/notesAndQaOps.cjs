'use strict';

const { ANNOTATIONS_READ_LOCAL, ANNOTATIONS_READ_EMBEDDING, ANNOTATIONS_WRITE_CREATE, ANNOTATIONS_WRITE_UPDATE, ANNOTATIONS_WRITE_DESTRUCTIVE, ALLOW_WHILE_APP_RUNNING_SCHEMA } = require('./schemaHelpers.cjs');

/** Static operation specifications, shared by MCP and CLI. */
module.exports = [
  {
    name: "search_notes",
    domain: "notes",
    method: "searchNotes",
    annotations: ANNOTATIONS_READ_EMBEDDING,
    description: "Search PaperQuay notes using batched vector KNN + FTS5 BM25 + RRF when the reader Embedding API is configured; otherwise use keyword retrieval. Supports filtering by paperId, linkedPaperId, pageKind, tag, type, and noteIds. Returns retrievalMode, channels, and degradation warning.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural-language question or keywords to search in note titles and editable contents."
        },
        mode: {
          type: "string",
          enum: ["auto","hybrid","keyword"],
          default: "auto",
          description: "Retrieval mode; keyword never calls the Embedding API."
        },
        pageKind: {
          type: "string",
          enum: ["","paper-card","concept","synthesis","qa","excerpt","index","log","overview"],
          description: "Filter notes by page kind in both retrieval channels; an empty string clears the filter."
        },
        paperId: {
          type: "string",
          description: "Filter notes linked to a specific paper ID."
        },
        linkedPaperId: {
          type: "string",
          description: "Filter notes whose linkedPaperId equals this paper ID (reference chip)."
        },
        tag: {
          type: "string",
          description: "Filter notes carrying this tag (leading # is stripped, case-insensitive)."
        },
        type: {
          type: "string",
          enum: ["standalone","highlight","area","ai-chat"],
          description: "Filter notes by note type."
        },
        noteIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Restrict results to these note IDs."
        },
        limit: {
          type: "integer",
          description: "Maximum notes to return (default 10).",
          default: 10
        }
      }
    },
    order: 10,
    canonical: {
      operationId: "note.search",
      path: ["note","search"],
      writeClass: "read",
      profiles: ["full","core"],
      positionals: [
        {
          name: "query",
          description: "Optional search query"
        }
      ]
    },
    coreOrder: 15,
    toolHasWriteClass: false
  },
  {
    name: "get_note",
    domain: "notes",
    method: "getNote",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read a note and its source metadata. Returns the structured Tiptap contentJson (contentFormat \"tiptap-json\") for lossless update_note round trips, plus paginated contentText; use nextOffset until null. Very large documents omit contentJson and set contentJsonTruncated.",
    inputSchema: {
      type: "object",
      properties: {
        noteId: {
          type: "string",
          description: "Note ID returned by search_notes."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20000,
          default: 12000
        }
      },
      required: ["noteId"]
    },
    order: 11,
    canonical: {
      operationId: "note.get",
      path: ["note","get"],
      writeClass: "read",
      profiles: ["full","core"],
      positionals: [
        {
          name: "noteId",
          description: "Note ID",
          required: true
        }
      ]
    },
    coreOrder: 16,
    toolHasWriteClass: false
  },
  {
    name: "create_note",
    domain: "notes",
    method: "createNote",
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Create a new PaperQuay note. Tags and [[wiki-links]] inside the content are extracted automatically, the full-text index is updated, and the note is linked to a paper when paperId is given (otherwise it becomes a global note). Supports optional verified source anchors[] (up to 50; MinerU blockId is validated against parsed blocks/chunks and fake blockIds are rejected with INVALID_ANCHOR_BLOCK; non-MinerU papers support pageNumber/pageIndex + excerpt fallback) and fromQaSessionId (+ optional qaMessageIds) to distill a sidebar QA session with aiChatId provenance and clickable noteAnchorBlock cards. Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Note title. Empty when omitted; a content-only note is allowed."
        },
        content: {
          type: "string",
          description: "Note body as Markdown/plain text. #tags, [[note titles]], and [label](paperquay://anchor/<id>) links inside are parsed into structured Tiptap nodes."
        },
        tags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Explicit tags (leading # is stripped). Merged with #tags found in the content."
        },
        paperId: {
          type: "string",
          description: "Paper ID to attach the note to. Omit for a global note (or auto-inherited from fromQaSessionId when available)."
        },
        type: {
          type: "string",
          enum: ["standalone","highlight","area","ai-chat"],
          description: "Note type; defaults to standalone."
        },
        pageKind: {
          type: "string",
          enum: ["paper-card","concept","synthesis","qa","excerpt","index","log","overview"],
          description: "Structural page kind (defaults to qa when fromQaSessionId is given and pageKind is omitted)."
        },
        folderId: {
          type: "string",
          description: "Note folder ID (see list_note_folders). Omit for uncategorized."
        },
        anchors: {
          type: "array",
          items: {
            type: "object"
          },
          description: "Optional verified source anchors (max 50): { id?, paperId?, blockId?, pageNumber?, pageIndex?, excerpt?, label? }. MinerU blockIds are validated (invalid blockId -> INVALID_ANCHOR_BLOCK); non-MinerU anchors require pageNumber >= 1 (or pageIndex >= 0) and non-empty excerpt."
        },
        fromQaSessionId: {
          type: "string",
          description: "Optional QA session ID (from list_qa_sessions) to record aiChatId/aiChatMessageIds provenance and auto-import located citations as noteAnchorBlock cards when anchors is omitted."
        },
        qaMessageIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional subset of message IDs within fromQaSessionId to link and extract citations from."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 12,
    canonical: {
      operationId: "note.create",
      path: ["note","create"],
      writeClass: "A",
      profiles: ["full","core"]
    },
    coreOrder: 17,
    toolHasWriteClass: false
  },
  {
    name: "update_note",
    domain: "notes",
    method: "updateNote",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Update an existing note by noteId. Only the provided fields change: title, content (Markdown/plain text; the shared Markdown parser rebuilds the stored rich-text JSON and clears the HTML cache), contentJson (structured Tiptap doc; written as-is and takes precedence over content — do not pass both), tags (full replacement, leading # stripped), pageKind (pass an empty string to clear it), folderId (pass an empty string to move the note to uncategorized), and/or paperId (move the note to another paper; unknown papers return PAPER_NOT_FOUND). If the note already has anchors, a content/contentJson update MUST keep every paperquay://anchor/<id> link or noteAnchorBlock; otherwise the write is rejected with NOTE_ANCHOR_MISSING and only metadata fields may change. Pass expectedUpdatedAt from get_note while PaperQuay is running; a mismatch returns NOTE_CONFLICT. At least one field is required.",
    inputSchema: {
      type: "object",
      properties: {
        noteId: {
          type: "string",
          description: "The unique ID of the note (see search_notes)."
        },
        title: {
          type: "string"
        },
        content: {
          type: "string",
          description: "New note body as Markdown/plain text; rebuilt into rich-text JSON at write time."
        },
        contentJson: {
          type: "object",
          description: "Structured Tiptap doc ({type:\"doc\", content:[...]}) copied from get_note.contentJson. Preserves formatting and anchors exactly; do not combine with content."
        },
        tags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Full tag list, replacing the existing one."
        },
        pageKind: {
          type: "string",
          enum: ["","paper-card","concept","synthesis","qa","excerpt","index","log","overview"],
          description: "Structural page kind; pass an empty string to clear it."
        },
        folderId: {
          type: "string",
          description: "Move the note into this folder (see list_note_folders); empty string moves it to uncategorized."
        },
        paperId: {
          type: "string",
          description: "Move the note to this paper ID; empty string makes it a global note. Unknown papers return PAPER_NOT_FOUND."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Note updatedAt from get_note. Required while PaperQuay is running; a mismatch returns NOTE_CONFLICT with the current updatedAt."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["noteId"]
    },
    order: 13,
    canonical: {
      operationId: "note.update",
      path: ["note","update"],
      writeClass: "C",
      profiles: ["full","core"],
      positionals: [
        {
          name: "noteId",
          description: "Note ID",
          required: true
        }
      ]
    },
    coreOrder: 18,
    toolHasWriteClass: false
  },
  {
    name: "delete_note",
    domain: "notes",
    method: "deleteNote",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Soft-delete a note by noteId (the note is marked deleted and removed from the full-text index). Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true.",
    inputSchema: {
      type: "object",
      properties: {
        noteId: {
          type: "string",
          description: "The unique ID of the note (see search_notes)."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Note updatedAt from get_note. Required while PaperQuay is running."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["noteId"]
    },
    order: 14,
    canonical: {
      operationId: "note.delete",
      path: ["note","delete"],
      writeClass: "B",
      profiles: ["full"],
      positionals: [
        {
          name: "noteId",
          description: "Note ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_note_tags",
    domain: "notes",
    method: "listNoteTags",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List all note tags with usage counts, optionally filtered to notes of one paper. Read-only. Use it to discover existing tags before create_note/update_note.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "Optional paper ID to only count tags on that paper's notes."
        }
      }
    },
    order: 15,
    canonical: {
      operationId: "note.tags",
      path: ["note","tags"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_note_folders",
    domain: "notes",
    method: "listNoteFolders",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List the note folder tree (id, name, parentId, sortOrder, updatedAt). Read-only. Use it to discover folderId values and version snapshots before create_note/update_note/create_note_folder/rename_note_folder/delete_note_folder.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    order: 16,
    canonical: {
      operationId: "note.folders",
      path: ["note","folders"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "create_note_folder",
    domain: "notes",
    method: "createNoteFolder",
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Create a note folder, optionally nested under parentId. Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Folder name."
        },
        parentId: {
          type: "string",
          description: "Optional parent folder ID (see list_note_folders)."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["name"]
    },
    order: 17,
    canonical: {
      operationId: "note.create_folder",
      path: ["note","create-folder"],
      writeClass: "A",
      profiles: ["full"],
      positionals: [
        {
          name: "name",
          description: "Folder name",
          required: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "rename_note_folder",
    domain: "notes",
    method: "renameNoteFolder",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Rename a note folder by folderId. Pass expectedUpdatedAt from list_note_folders; required while PaperQuay is running and a mismatch returns NOTE_CONFLICT.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: {
          type: "string",
          description: "The unique ID of the folder (see list_note_folders)."
        },
        name: {
          type: "string",
          description: "New folder name."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Folder updatedAt from list_note_folders. Required while PaperQuay is running."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["folderId","name"]
    },
    order: 18,
    canonical: {
      operationId: "note.rename_folder",
      path: ["note","rename-folder"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "delete_note_folder",
    domain: "notes",
    method: "deleteNoteFolder",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Delete a note folder and all its subfolders; notes inside are moved to uncategorized (not deleted). Returns deleted folder IDs, affected note IDs and their new updatedAt. While PaperQuay is running, pass expectedUpdatedAt and expectedFolderVersions; any changed version rejects the whole delete.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: {
          type: "string",
          description: "The unique ID of the folder (see list_note_folders)."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Target folder updatedAt from list_note_folders. Required while PaperQuay is running."
        },
        expectedFolderVersions: {
          type: "object",
          description: "Version snapshot { folderId: updatedAt } covering the target folder and every descendant. Any changed version rejects the whole delete."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["folderId"]
    },
    order: 19,
    canonical: {
      operationId: "note.delete_folder",
      path: ["note","delete-folder"],
      writeClass: "B",
      profiles: ["full"],
      positionals: [
        {
          name: "folderId",
          description: "Folder ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "list_qa_sessions",
    domain: "qaSessions",
    method: "listQaSessions",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only list of saved PaperQuay QA sessions with distillation tracking (distilledNoteIds and paperHasCardNote). Supports filtering by minMessageCount and undistilledOnly to locate high-value sessions ready for note distillation. Gracefully returns an empty page when optional QA tables do not exist.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "Match a paper workspace_id or a selected scope paper ID."
        },
        scopeType: {
          type: "string",
          enum: ["all","paper","global"],
          default: "all"
        },
        query: {
          type: "string",
          description: "Case-insensitive substring filter over session titles and message content."
        },
        minMessageCount: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Only return sessions with at least this many messages (default 0)."
        },
        undistilledOnly: {
          type: "boolean",
          default: false,
          description: "When true, return only sessions not yet linked to any active note via ai_chat_id (default false)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 20
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0
        }
      }
    },
    order: 30,
    canonical: {
      operationId: "qa.list",
      path: ["qa","list"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "get_qa_session",
    domain: "qaSessions",
    method: "getQaSession",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read one saved QA session with messages ordered by seq, parsed citations/retrievalTrace/qaContext/attachments metadata, and a bounded character budget.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string"
        },
        includeRetrievalTrace: {
          type: "boolean",
          default: true
        },
        includeThinking: {
          type: "boolean",
          default: false
        },
        maxChars: {
          type: "integer",
          minimum: 1000,
          maximum: 120000,
          default: 40000
        }
      },
      required: ["sessionId"]
    },
    order: 31,
    canonical: {
      operationId: "qa.get",
      path: ["qa","get"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "sessionId",
          description: "QA session ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: false
  },
  {
    name: "get_notes_index_status",
    domain: "notesGovernance",
    method: "getNotesIndexStatus",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only inspection of PaperQuay notes FTS5 full-text and vector index coverage, stale/unindexed lag counts, orphan vector entries, and sanitized embedding readiness.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    order: 82,
    canonical: {
      operationId: "note.index_status",
      path: ["note","index-status"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Inspect notes FTS5 and vector index coverage and lag"
      }
    }
  },
  {
    name: "rebuild_notes_index",
    asyncHandler: true,
    domain: "notesGovernance",
    method: "rebuildNotesIndex",
    conditional: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    description: "Rebuild the notes FTS5 full-text index and optionally note vector embeddings (mode: auto | fts | hybrid). Records an external notes write upon completion.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["auto","fts","hybrid"],
          default: "auto",
          description: "Rebuild mode: 'auto' (default: rebuild FTS5 and vectors when Embedding is configured, or FTS5-only with diagnostic), 'fts' (FTS5 full-text only, zero network calls), or 'hybrid' (require Embedding and rebuild both FTS5 and vectors)."
        },
        force: {
          type: "boolean",
          default: true,
          description: "Force vector re-embedding even when note content signature matches (default true)."
        },
        noteIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional subset of note IDs for vector re-indexing (FTS5 is always synchronized for all live notes)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 83,
    canonical: {
      operationId: "note.rebuild_index",
      path: ["note","rebuild-index"],
      writeClass: "A",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Rebuild notes FTS5 index and optional vector embeddings"
      }
    }
  },
  {
    name: "list_note_trash",
    domain: "notesGovernance",
    method: "listNoteTrash",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only listing of soft-deleted notes currently in the PaperQuay trash that can be recovered via restore_note.",
    inputSchema: {
      type: "object",
      properties: {
        paperId: {
          type: "string",
          description: "Optional paper ID filter for trashed notes."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 50,
          description: "Maximum trashed notes returned per page (1-500, default 50)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset (default 0)."
        }
      }
    },
    order: 84,
    canonical: {
      operationId: "note.trash",
      path: ["note","trash"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List recoverable soft-deleted notes in the trash"
      }
    }
  },
  {
    name: "restore_note",
    domain: "notesGovernance",
    method: "restoreNote",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Restore a soft-deleted note from the trash, preserving all excerpt anchors, Tiptap contentJson, tags, and folder assignment (when the folder still exists), and syncing the notes FTS index.",
    inputSchema: {
      type: "object",
      required: ["noteId"],
      properties: {
        noteId: {
          type: "string",
          description: "The ID of the trashed note to restore (from list_note_trash)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 85,
    canonical: {
      operationId: "note.restore",
      path: ["note","restore"],
      writeClass: "A",
      profiles: ["full"],
      positionals: [
        {
          name: "noteId",
          description: "Note ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Restore a soft-deleted note from the trash",
        positionals: []
      }
    }
  },
  {
    name: "list_note_revisions",
    domain: "notesGovernance",
    method: "listNoteRevisions",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only query of a note revision history list, or read a specific revision snapshot body (contentText and contentJson) by revisionId.",
    inputSchema: {
      type: "object",
      required: ["noteId"],
      properties: {
        noteId: {
          type: "string",
          description: "Note ID whose revision snapshots should be queried."
        },
        revisionId: {
          type: "string",
          description: "Optional revision ID to fetch the full snapshot contentText and contentJson."
        },
        includeContent: {
          type: "boolean",
          default: false,
          description: "When listing revisions without revisionId, set true to include full contentText and contentJson on each item."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 20,
          description: "Maximum revision snapshots to return (1-100, default 20)."
        }
      }
    },
    order: 86,
    canonical: {
      operationId: "note.revisions",
      path: ["note","revisions"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "noteId",
          description: "Note ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List revision snapshots or inspect a specific revision of a note",
        positionals: []
      }
    }
  },
  {
    name: "get_note_backlinks",
    domain: "notesGovernance",
    method: "getNoteBacklinks",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only query of incoming [[wiki-link]] backlinks pointing to a note, with optional unlinked title mention detection (includeUnlinkedMentions).",
    inputSchema: {
      type: "object",
      required: ["noteId"],
      properties: {
        noteId: {
          type: "string",
          description: "Target note ID whose incoming backlinks should be queried."
        },
        includeUnlinkedMentions: {
          type: "boolean",
          default: false,
          description: "Set true to also detect live notes mentioning this note title without an explicit [[wiki-link]]."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum backlinks (and unlinked mentions) to return (1-200, default 50)."
        }
      }
    },
    order: 87,
    canonical: {
      operationId: "note.backlinks",
      path: ["note","backlinks"],
      writeClass: "read",
      profiles: ["full"],
      positionals: [
        {
          name: "noteId",
          description: "Note ID",
          required: true
        }
      ]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List incoming wiki-link backlinks and optional unlinked mentions for a note",
        positionals: []
      }
    }
  },
  {
    name: "list_comparison_matrices",
    domain: "comparisonMatrix",
    method: "listComparisonMatrices",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only listing of PaperQuay literature comparison matrices. Pass matrixId to return the full column definitions and every populated or idle cell.",
    inputSchema: {
      type: "object",
      properties: {
        matrixId: {
          type: "string",
          description: "Optional matrix ID. When provided, returns full column definitions and all cell entries for that matrix."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum matrices returned when listing (1-200, default 50)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset when listing (default 0)."
        }
      }
    },
    order: 88,
    canonical: {
      operationId: "matrix.list",
      path: ["matrix","list"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "List literature comparison matrices or inspect one matrix with cells"
      }
    }
  },
  {
    name: "manage_comparison_matrix",
    domain: "comparisonMatrix",
    method: "manageComparisonMatrix",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Create, update a cell, delete, or export (Markdown/CSV/LaTeX) a literature comparison matrix via comparisonMatrixStore. Records an external library write on mutations.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["create","update_cell","delete","export"],
          description: "Action to perform: create, update_cell, delete, or export (Markdown/CSV/LaTeX text)."
        },
        matrixId: {
          type: "string",
          description: "Target matrix ID (required for update_cell, delete, export)."
        },
        title: {
          type: "string",
          description: "For create: title of the comparison matrix."
        },
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "For create: distinct library paper IDs to include as rows."
        },
        columns: {
          type: "array",
          items: {
            type: "object"
          },
          description: "For create: distinct column specs [{ id, label, prompt? }]."
        },
        paperId: {
          type: "string",
          description: "For update_cell: row paper ID."
        },
        columnId: {
          type: "string",
          description: "For update_cell: target column ID."
        },
        value: {
          type: "string",
          description: "For update_cell: cell text value."
        },
        quote: {
          type: ["string","null"],
          description: "For update_cell: optional supporting quote excerpt."
        },
        pageIndex: {
          type: ["integer","null"],
          minimum: 0,
          description: "For update_cell: optional 0-based page index for provenance."
        },
        blockId: {
          type: ["string","null"],
          description: "For update_cell: optional MinerU block ID for provenance."
        },
        editedByUser: {
          type: "boolean",
          default: true,
          description: "For update_cell: mark cell as user/agent-curated (default true)."
        },
        format: {
          type: "string",
          enum: ["markdown","csv","latex-booktabs"],
          default: "markdown",
          description: "For export: text output format (markdown, csv, or latex-booktabs)."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Optimistic lock timestamp read from list_comparison_matrices (required for update_cell/delete in strict parallel mode while app is running)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 89,
    canonical: {
      operationId: "matrix.manage",
      path: ["matrix","manage"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Create, update cells, delete, or export a comparison matrix"
      }
    }
  },
  {
    name: "list_pdf_bookmarks",
    domain: "pdfBookmarks",
    method: "listPdfBookmarks",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only listing of saved PDF bookmarks (page number, title, color, note, timestamps) for a PaperQuay paper.",
    inputSchema: {
      type: "object",
      required: ["paperId"],
      properties: {
        paperId: {
          type: "string",
          description: "Paper ID whose PDF bookmarks should be listed."
        }
      }
    },
    order: 90,
    canonical: {
      operationId: "bookmark.list",
      path: ["bookmark","list"],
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
        summary: "List PDF bookmarks for a paper",
        positionals: []
      }
    }
  },
  {
    name: "manage_pdf_bookmarks",
    domain: "pdfBookmarks",
    method: "managePdfBookmarks",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Create/update (upsert) or delete PDF bookmarks for a paper via pdfBookmarkStore, enforcing write guards and recording an external library write.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["upsert","delete"],
          description: "Action to perform: upsert (create or update) or delete."
        },
        bookmarkId: {
          type: "string",
          description: "Bookmark ID (optional for upsert to update an existing bookmark; required for delete)."
        },
        paperId: {
          type: "string",
          description: "Paper ID (required for upsert)."
        },
        pageNumber: {
          type: "integer",
          minimum: 1,
          description: "1-based PDF page number (required for upsert)."
        },
        title: {
          type: "string",
          description: "Bookmark label/title (required for upsert)."
        },
        color: {
          type: ["string","null"],
          description: "Optional bookmark color tag (pass null to clear)."
        },
        note: {
          type: ["string","null"],
          description: "Optional bookmark note text (pass null to clear)."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Optimistic lock timestamp read from list_pdf_bookmarks (required when updating/deleting in strict parallel mode while app is running)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 91,
    canonical: {
      operationId: "bookmark.manage",
      path: ["bookmark","manage"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Create, update, or delete PDF bookmarks for a paper"
      }
    }
  },
  {
    name: "manage_annotations",
    domain: "annotationsAndQaWrite",
    method: "manageAnnotations",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Create, update, or soft-delete PDF highlight/area annotations in notes.sqlite exclusively via noteStore. Preserves Tiptap content_json, ADR-0002 noteAnchorBlock/noteAnchorLink invariants, optimistic version checks, soft-delete trash recovery, and notes FTS/vector sync.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["create","update","delete"],
          description: "Annotation mutation action: create, update, or delete (soft-delete to trash)."
        },
        annotationId: {
          type: "string",
          description: "Annotation note ID (required for update and delete)."
        },
        paperId: {
          type: "string",
          description: "Target paper ID (required for create)."
        },
        annotationType: {
          type: "string",
          enum: ["highlight","area"],
          default: "highlight",
          description: "For create: annotation type (\"highlight\" or \"area\", stored in notes.sqlite via noteStore)."
        },
        title: {
          type: "string",
          description: "Optional annotation title."
        },
        content: {
          type: "string",
          description: "Annotation comment/body in Markdown or plain text (do not combine with contentJson)."
        },
        contentJson: {
          type: "object",
          description: "Structured Tiptap doc ({ type: \"doc\", content: [...] }) preserving rich blocks and anchors."
        },
        excerpt: {
          type: "string",
          description: "Highlighted quote or region excerpt text."
        },
        pageNumber: {
          type: "integer",
          minimum: 1,
          description: "1-based PDF page number shortcut (merged into pdfLocation)."
        },
        pdfLocation: {
          type: "object",
          description: "PDF coordinates object: { pageNumber, boundingRect?, bbox?, bboxCoordinateSystem?, bboxPageSize?, highlightColor?, attachmentId?, contentHash?, sourceRevision? }."
        },
        highlightColor: {
          type: "string",
          description: "Highlight color string (e.g. \"#fef08a\", \"yellow\")."
        },
        color: {
          type: "string",
          description: "Card accent color string."
        },
        tags: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Tags list (leading # stripped)."
        },
        folderId: {
          type: "string",
          description: "Note folder ID (empty string clears folder assignment on update)."
        },
        anchors: {
          type: "array",
          items: {
            type: "object"
          },
          description: "For create: optional verified source anchors[] (ADR-0002)."
        },
        isFavorite: {
          type: "boolean",
          description: "For update: favorite flag."
        },
        isPinned: {
          type: "boolean",
          description: "For update: pinned flag."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Optimistic lock updatedAt from get_note/search_notes (required in strict parallel mode while app is running)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 92,
    canonical: {
      operationId: "annotation.manage",
      path: ["annotation","manage"],
      writeClass: "C",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Create, update, or soft-delete PDF highlight/area annotations"
      }
    }
  },
  {
    name: "manage_qa_sessions",
    domain: "annotationsAndQaWrite",
    method: "manageQaSessions",
    conditional: true,
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Create, rename, update_scope, upsert (strictly distinguishing creation vs version-checked overwrite), or delete sidebar QA sessions via qaSessionStore (strict UPSERT, zero INSERT OR REPLACE). Delete counts linked qa_messages inside the transaction and returns deletedMessageCount. Syncs FTS and records an external library write.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["rename","update_scope","create","upsert","delete"],
          description: "QA session mutation action: rename, update_scope, create, upsert (create vs checked overwrite), or delete."
        },
        sessionId: {
          type: "string",
          description: "QA session ID (required for rename, update_scope, delete; optional for create/upsert)."
        },
        title: {
          type: "string",
          description: "Session title (required for rename; optional for create/upsert)."
        },
        scopeType: {
          type: "string",
          enum: ["paper","global"],
          description: "Session scope type (\"paper\" or \"global\")."
        },
        paperId: {
          type: "string",
          description: "Paper ID for paper-scoped sessions (alias of workspaceId)."
        },
        workspaceId: {
          type: "string",
          description: "Workspace ID for paper-scoped sessions (supports paperId or standalone:<path>)."
        },
        ragScopeMode: {
          type: "string",
          enum: ["current","selected","library"],
          description: "RAG retrieval scope mode for the QA session."
        },
        scopePaperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Selected paper IDs for multi-paper QA scope."
        },
        presetId: {
          type: ["string","null"],
          description: "Optional QA model preset ID (pass null to clear)."
        },
        messages: {
          type: "array",
          items: {
            type: "object"
          },
          description: "For create/upsert: ordered QA messages [{ id?, role: \"user\"|\"assistant\", content, createdAt?, citations?, ... }]."
        },
        pruneRemovedMessages: {
          type: "boolean",
          default: true,
          description: "For upsert when messages is provided: true replaces the message list; false merges/appends without removing existing messages."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Optimistic lock updatedAt from list_qa_sessions/get_qa_session (ALWAYS required when action=\"upsert\" overwrites an existing session; required for rename/update_scope/delete in strict parallel mode)."
        },
        allowWhileAppRunning: {
          type: "boolean",
          description: "Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.",
          default: false
        }
      }
    },
    order: 93,
    canonical: {
      operationId: "qa.manage",
      path: ["qa","manage"],
      writeClass: "C",
      profiles: ["full"]
    },
    toolHasWriteClass: true,
    domainOperation: {
      cliMeta: {
        summary: "Create, rename, update scope, upsert, or delete QA sessions"
      }
    }
  }
];
