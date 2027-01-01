'use strict';

const { ANNOTATIONS_READ_LOCAL, ANNOTATIONS_WRITE_CREATE, ANNOTATIONS_WRITE_UPDATE, ANNOTATIONS_WRITE_DESTRUCTIVE, ALLOW_WHILE_APP_RUNNING_SCHEMA } = require('./schemaHelpers.cjs');

/** Static operation specifications, shared by MCP and CLI. */
module.exports = [
  {
    name: "attach_translated_pdf",
    asyncHandler: true,
    conditional: true,
    domain: "translatedPdfs",
    method: "attachTranslatedPdf",
    annotations: ANNOTATIONS_WRITE_CREATE,
    description: "Call preview_attachment_change with action attach-translation, then submit the same options with previewVersion, expectedUpdatedAt and requestId. Calls without previewVersion return PREVIEW_REQUIRED with the preview parameters to use.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        rebuild: {
          type: "boolean"
        },
        importMode: {
          type: "string",
          enum: ["copy","keep"]
        },
        paperId: {
          type: "string",
          description: "The unique ID of the paper in PaperQuay."
        },
        sourcePath: {
          type: "string",
          description: "Absolute path of the translated PDF to attach."
        },
        language: {
          type: ["string","null"],
          description: "BCP 47 language tag. Defaults to zh-CN when omitted; pass null for an unspecified language."
        },
        variant: {
          type: "string",
          enum: ["default","standard","sbs"],
          description: "Optional translated PDF edition variant ('standard' or legacy 'default' for standard translated PDF, 'sbs' for bilingual side-by-side PDF)."
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Paper updatedAt from get_paper_details. Required while PaperQuay is running."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["paperId","sourcePath"]
    },
    order: 45,
    canonical: {
      operationId: "attachment.attach_translated",
      path: ["attachment","attach-translated"],
      writeClass: "A",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "remove_translated_pdf",
    asyncHandler: true,
    domain: "translatedPdfs",
    method: "removeTranslatedPdf",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "Call preview_attachment_change with action remove and a specific translated attachmentId, then submit the same fields with previewVersion, expectedUpdatedAt and requestId. deleteFile defaults to false. Calls without previewVersion return PREVIEW_REQUIRED.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        rebuild: {
          type: "boolean"
        },
        paperId: {
          type: "string",
          description: "The unique ID of the paper in PaperQuay."
        },
        attachmentId: {
          type: "string",
          description: "Optional translated-pdf attachment ID from get_paper_details. Defaults to the latest translated-pdf attachment."
        },
        deleteFile: {
          type: "boolean",
          description: "Delete only a managed, exclusive file when that exact attachment is bound by the preview.",
          default: false
        },
        expectedUpdatedAt: {
          type: "number",
          description: "Paper updatedAt from get_paper_details. Required while PaperQuay is running."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      },
      required: ["paperId"]
    },
    order: 46,
    canonical: {
      operationId: "attachment.remove_translated",
      path: ["attachment","remove-translated"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "preview_attachment_change",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "previewAttachmentChange",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Preview one PDF change without writing. Use the matching write tool fields, omitting confirmation tokens. Check blockedReasons, affected files, locators and jobs before confirming.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","action"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        originalAttachmentId: {
          type: ["string","null"],
          description: "Current original attachment ID, or explicit null when absent."
        },
        sourcePath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the candidate PDF."
        },
        newPath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the same PDF."
        },
        importMode: {
          type: "string",
          enum: ["copy","keep"]
        },
        oldDisposition: {
          type: "string",
          enum: ["detach","translated","delete","version"]
        },
        language: {
          type: ["string","null"],
          minLength: 1
        },
        variant: {
          type: "string",
          enum: ["default","standard","sbs"]
        },
        deleteFile: {
          type: "boolean"
        },
        rebuild: {
          type: "boolean"
        },
        label: {
          type: "string"
        },
        versionDate: {
          type: "string"
        },
        source: {
          type: "string"
        },
        action: {
          type: "string",
          enum: ["attach-original","replace","remove","relocate","swap","demote","set-primary","attach-version","update-version","attach-supplementary","update-translation","replace-translation","attach-translation"]
        }
      }
    },
    order: 47,
    canonical: {
      operationId: "attachment.preview",
      path: ["attachment","preview"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "inspect_pdf_identity",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "inspectPdfIdentity",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Compare local PDF evidence with metadata for paperId or 1–500 paperIds. No downloads or changes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      oneOf: [
        {
          required: ["paperId"]
        },
        {
          required: ["paperIds"]
        }
      ],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        paperIds: {
          type: "array",
          items: {
            type: "string",
            minLength: 1
          },
          minItems: 1,
          maxItems: 500
        },
        depth: {
          type: "string",
          enum: ["quick","deep"],
          default: "quick"
        },
        cursor: {
          type: "integer",
          minimum: 0
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50
        }
      }
    },
    order: 48,
    canonical: {
      operationId: "attachment.inspect",
      path: ["attachment","inspect"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "attach_original_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "attachOriginalPdf",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "attach original pdf on the same paper. First call preview_attachment_change with action \"attach-original\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","sourcePath","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        sourcePath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the candidate PDF."
        },
        importMode: {
          type: "string",
          enum: ["copy","keep"],
          default: "copy"
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 49,
    canonical: {
      operationId: "attachment.attach_original",
      path: ["attachment","attach-original"],
      writeClass: "A",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "replace_original_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "replaceOriginalPdf",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "replace original pdf on the same paper. First call preview_attachment_change with action \"replace\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","sourcePath","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        sourcePath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the candidate PDF."
        },
        importMode: {
          type: "string",
          enum: ["copy","keep"],
          default: "copy"
        },
        oldDisposition: {
          type: "string",
          enum: ["detach","translated","delete","version"],
          default: "detach"
        },
        language: {
          type: ["string","null"],
          minLength: 1
        },
        variant: {
          type: "string",
          enum: ["default","standard","sbs"]
        },
        label: {
          type: "string"
        },
        versionDate: {
          type: "string"
        },
        source: {
          type: "string"
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 50,
    canonical: {
      operationId: "attachment.replace_original",
      path: ["attachment","replace-original"],
      writeClass: "C",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "remove_original_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "removeOriginalPdf",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "remove original pdf on the same paper. First call preview_attachment_change with action \"remove\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        deleteFile: {
          type: "boolean",
          default: false
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 51,
    canonical: {
      operationId: "attachment.remove_original",
      path: ["attachment","remove-original"],
      writeClass: "C",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "relocate_attachment",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "relocateAttachment",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "relocate attachment on the same paper. First call preview_attachment_change with action \"relocate\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","newPath","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        newPath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the same PDF."
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 52,
    canonical: {
      operationId: "attachment.relocate",
      path: ["attachment","relocate"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "swap_pdf_roles",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "swapPdfRoles",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "swap pdf roles on the same paper. First call preview_attachment_change with action \"swap\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","originalAttachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        originalAttachmentId: {
          type: ["string","null"],
          description: "Current original attachment ID, or explicit null when absent."
        },
        language: {
          type: ["string","null"],
          minLength: 1
        },
        variant: {
          type: "string",
          enum: ["default","standard","sbs"]
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 53,
    canonical: {
      operationId: "attachment.swap_roles",
      path: ["attachment","swap-roles"],
      writeClass: "C",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "demote_original_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "demoteOriginalPdf",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "demote original pdf on the same paper. First call preview_attachment_change with action \"demote\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        language: {
          type: ["string","null"],
          minLength: 1
        },
        variant: {
          type: "string",
          enum: ["default","standard","sbs"]
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 54,
    canonical: {
      operationId: "attachment.demote_original",
      path: ["attachment","demote-original"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "set_primary_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "setPrimaryPdf",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "set primary pdf on the same paper. First call preview_attachment_change with action \"set-primary\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","originalAttachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        originalAttachmentId: {
          type: ["string","null"],
          description: "Current original attachment ID, or explicit null when absent."
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 55,
    canonical: {
      operationId: "attachment.set_primary",
      path: ["attachment","set-primary"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "attach_version_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "attachVersionPdf",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "attach version pdf on the same paper. First call preview_attachment_change with action \"attach-version\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","sourcePath","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        sourcePath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the candidate PDF."
        },
        importMode: {
          type: "string",
          enum: ["copy","keep"],
          default: "copy"
        },
        label: {
          type: "string"
        },
        versionDate: {
          type: "string"
        },
        source: {
          type: "string"
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 56,
    canonical: {
      operationId: "attachment.attach_version",
      path: ["attachment","attach-version"],
      writeClass: "A",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "update_version_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "updateVersionPdf",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "update version pdf on the same paper. First call preview_attachment_change with action \"update-version\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        label: {
          type: "string"
        },
        versionDate: {
          type: "string"
        },
        source: {
          type: "string"
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 57,
    canonical: {
      operationId: "attachment.update_version",
      path: ["attachment","update-version"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "remove_version_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "removeVersionPdf",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "remove version pdf on the same paper. First call preview_attachment_change with action \"remove\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        deleteFile: {
          type: "boolean",
          default: false
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 58,
    canonical: {
      operationId: "attachment.remove_version",
      path: ["attachment","remove-version"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "attach_supplementary_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "attachSupplementaryPdf",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "attach supplementary pdf on the same paper. First call preview_attachment_change with action \"attach-supplementary\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","sourcePath","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        sourcePath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the candidate PDF."
        },
        importMode: {
          type: "string",
          enum: ["copy","keep"],
          default: "copy"
        },
        label: {
          type: "string"
        },
        versionDate: {
          type: "string"
        },
        source: {
          type: "string"
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 59,
    canonical: {
      operationId: "attachment.attach_supplementary",
      path: ["attachment","attach-supplementary"],
      writeClass: "A",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "remove_supplementary_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "removeSupplementaryPdf",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "remove supplementary pdf on the same paper. First call preview_attachment_change with action \"remove\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        deleteFile: {
          type: "boolean",
          default: false
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 60,
    canonical: {
      operationId: "attachment.remove_supplementary",
      path: ["attachment","remove-supplementary"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "update_translated_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "updateTranslatedPdf",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "update translated pdf on the same paper. First call preview_attachment_change with action \"update-translation\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        language: {
          type: ["string","null"],
          minLength: 1
        },
        variant: {
          type: "string",
          enum: ["default","standard","sbs"]
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 61,
    canonical: {
      operationId: "attachment.update_translated",
      path: ["attachment","update-translated"],
      writeClass: "B",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "replace_translated_pdf",
    asyncHandler: true,
    domain: "pdfAttachments",
    conditional: false,
    method: "replaceTranslatedPdf",
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description: "replace translated pdf on the same paper. First call preview_attachment_change with action \"replace-translation\" and identical options. Confirm the specific attachments, then read back get_paper_details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["paperId","attachmentId","sourcePath","previewVersion","expectedUpdatedAt","requestId"],
      properties: {
        paperId: {
          type: "string",
          minLength: 1
        },
        attachmentId: {
          type: "string",
          minLength: 1
        },
        sourcePath: {
          type: "string",
          minLength: 1,
          description: "Absolute authorized path to the candidate PDF."
        },
        importMode: {
          type: "string",
          enum: ["copy","keep"],
          default: "copy"
        },
        language: {
          type: ["string","null"],
          minLength: 1
        },
        variant: {
          type: "string",
          enum: ["default","standard","sbs"]
        },
        rebuild: {
          type: "boolean",
          default: false
        },
        previewVersion: {
          type: "string",
          minLength: 1,
          description: "Unmodified timestamp.digest from preview_attachment_change (10 minutes)."
        },
        expectedUpdatedAt: {
          type: "number",
          minimum: 0
        },
        requestId: {
          type: "string",
          minLength: 1,
          description: "Unique idempotency key. Reuse only for an identical retry."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 62,
    canonical: {
      operationId: "attachment.replace_translated",
      path: ["attachment","replace-translated"],
      writeClass: "C",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "preview_pdf_filename_normalization",
    domain: "pdfNaming",
    method: "previewPdfFilenameNormalization",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only preview of PDF filename normalization for original and translated PDFs using the library naming/regex config (or an optional overrideConfig). Classifies each attachment (rename, unchanged, skipped-external, skipped-missing, skipped-shared, etc.) and returns planHash required by normalize_pdf_filenames.",
    inputSchema: {
      type: "object",
      properties: {
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional list of paper IDs to scope the preview (omit to preview the entire library)."
        },
        attachmentIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional list of attachment IDs to scope the preview."
        },
        roles: {
          type: "array",
          items: {
            type: "string",
            enum: ["original","translated"]
          },
          description: "Optional attachment role filter (original and/or translated)."
        },
        overrideConfig: {
          type: "object",
          description: "Optional temporary PdfNamingConfig override (templates, separator, regexRules, etc.) without modifying saved library settings."
        },
        detectSiblingJson: {
          type: "boolean",
          description: "Check whether sibling MinerU JSON/Markdown files exist next to original PDFs (default false).",
          default: false
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 100,
          description: "Maximum number of operation rows to return (default 100, max 500); summary and planHash always cover the full matching scope."
        }
      }
    },
    order: 63,
    canonical: {
      operationId: "attachment.preview_normalize",
      path: ["attachment","preview-normalize"],
      writeClass: "read",
      profiles: ["full"]
    },
    toolHasWriteClass: false
  },
  {
    name: "normalize_pdf_filenames",
    asyncHandler: true,
    conditional: true,
    domain: "pdfNaming",
    method: "normalizePdfFilenames",
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description: "Apply a previewed PDF filename normalization plan (using planHash from preview_pdf_filename_normalization) or roll back a previous operation (using rollbackOperationId). Operates strictly on managed original and translated PDFs with two-stage cycle/case-only safety, per-item SQLite transactions, path aliases, and lock isolation. Refused while PaperQuay desktop is running unless allowWhileAppRunning is true with expectedPaperVersions.",
    inputSchema: {
      type: "object",
      properties: {
        planHash: {
          type: "string",
          description: "SHA-256 planHash from preview_pdf_filename_normalization. Required when applying renames."
        },
        attachmentIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Optional subset of attachment IDs from the preview to rename (omit to apply all renameable items in the preview)."
        },
        paperIds: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Must match the paperIds scope passed to preview_pdf_filename_normalization when applying."
        },
        roles: {
          type: "array",
          items: {
            type: "string",
            enum: ["original","translated"]
          },
          description: "Must match the roles filter passed to preview_pdf_filename_normalization when applying."
        },
        overrideConfig: {
          type: "object",
          description: "Must match the overrideConfig passed to preview_pdf_filename_normalization when applying."
        },
        rollbackOperationId: {
          type: "string",
          description: "Operation ID returned by a previous normalize_pdf_filenames call to roll back (mutually exclusive with applying a plan)."
        },
        expectedPaperVersions: {
          type: "object",
          description: "Map of { [paperId]: updatedAt } required when allowWhileAppRunning is true."
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA
      }
    },
    order: 64,
    canonical: {
      operationId: "attachment.normalize",
      path: ["attachment","normalize"],
      writeClass: "C",
      profiles: ["full"],
      supportsJsonl: true
    },
    toolHasWriteClass: false
  },
  {
    name: "list_attachment_history",
    asyncHandler: true,
    domain: "attachmentExtras",
    method: "listAttachmentHistory",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "List historical and detached PDF attachment change records for a paper (aligned with pdf_attachment_history), including hash verification status and locator review counts (read-only).",
    inputSchema: {
      type: "object",
      required: ["paperId"],
      properties: {
        paperId: {
          type: "string",
          description: "Paper ID whose historical / detached PDF attachment records should be listed."
        },
        detachedOnly: {
          type: "boolean",
          default: false,
          description: "Return only detached (no longer active) historical attachment entries (default false)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Maximum entries to return (1-200, default 50)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset (default 0)."
        }
      }
    },
    order: 102,
    canonical: {
      operationId: "attachment.history",
      path: ["attachment","history"],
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
        summary: "List historical and detached PDF attachment records for a paper",
        positionals: []
      }
    }
  },
  {
    name: "find_pdf_candidates",
    asyncHandler: true,
    domain: "attachmentExtras",
    method: "findPdfCandidates",
    annotations: ANNOTATIONS_READ_LOCAL,
    description: "Read-only scan of a configured or authorized local directory for PDF files matching a paper by title, DOI, authors, and page count. Strictly rejects path escapes and never modifies disk.",
    inputSchema: {
      type: "object",
      required: ["paperId"],
      properties: {
        paperId: {
          type: "string",
          description: "Paper ID to match local candidate PDFs against."
        },
        directory: {
          type: "string",
          description: "Optional absolute path to an authorized local directory to scan (defaults to configured storageDir)."
        },
        source: {
          type: "string",
          enum: ["local","zotero"],
          default: "local",
          description: "Scan source mode: 'local' (recursive) or 'zotero' (shallow subdirectories). Default 'local'."
        },
        cursor: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination cursor for scanning large directories (default 0)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 10,
          description: "Maximum PDF files to inspect per page (1-50, default 10)."
        }
      }
    },
    order: 103,
    canonical: {
      operationId: "attachment.candidates",
      path: ["attachment","candidates"],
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
        summary: "Search authorized local directories for candidate PDFs matching a paper",
        positionals: []
      }
    }
  }
];
