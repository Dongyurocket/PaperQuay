'use strict';

/**
 * Shared Transport-Neutral Error Recovery Hints, Retryability & Typo Suggestions.
 *
 * Centralizes all 40+ PaperQuay MCP/CLI error codes so MCP (`electron/mcp/mcpTools.cjs`)
 * and `pq` CLI (`electron/cli/formatters.cjs`, `electron/cli/cliAdapter.cjs`) share one
 * source of truth for:
 * - Levenshtein `editDistance` & `suggestClosest` (unknown args, groups, commands, flags)
 * - `errorRetryable(code)`
 * - `errorRecoveryHint(code, { transport: 'mcp' | 'cli', details })`
 * - `suggestedCommandFor(code, details)`
 *
 * ZERO config reads, ZERO secret reads, ZERO service instantiation.
 */

/**
 * @typedef {{
 *   retryable?: boolean;
 *   mcp: string;
 *   cli: string;
 * }} ErrorHintEntry
 */

/**
 * Canonical retryable error code set (shared by MCP and CLI).
 * @type {ReadonlySet<string>}
 */
const RETRYABLE_ERROR_CODES = Object.freeze(new Set([
  'NOTE_CONFLICT',
  'PAPER_CONFLICT',
  'GRAPH_RELATION_CONFLICT',
  'SETTINGS_CONFLICT',
  'LEASE_HELD',
  'PAPER_JOB_ACTIVE',
  'PREVIEW_EXPIRED',
  'PREVIEW_CONFLICT',
  'PREVIEW_REQUIRED',
  'BACKUP_RESTORE_PENDING',
  'APP_RUNNING_WRITE_BLOCKED',
]));

const DEFAULT_RECOVERY_HINT =
  'Inspect the message and details, then retry when the underlying condition is resolved.';

/**
 * Dual-transport recovery hints for all MCP and CLI error codes.
 * CLI hints strictly use `pq <group> <action>` and `--allow-parallel` (zero MCP tool name leakage).
 *
 * @type {Readonly<Record<string, Readonly<ErrorHintEntry>>>}
 */
const ERROR_HINT_ENTRIES = Object.freeze({
  // Argument, routing & validation errors
  INVALID_ARGUMENTS: Object.freeze({
    mcp: 'Check tools/list for the declared schema, correct the highlighted fields, and retry.',
    cli: 'Run "pq describe <group> <action> --json" or "pq <group> <action> --help" to inspect the schema, correct the highlighted fields, and retry.',
  }),
  INVALID_ARGS: Object.freeze({
    mcp: 'Check tools/list for the declared schema, correct the highlighted fields, and retry.',
    cli: 'Run "pq <group> <action> --help" or "pq describe <group> <action> --json" to inspect valid flags and positionals, then retry.',
  }),
  UNKNOWN_TOOL: Object.freeze({
    mcp: 'Call tools/list and use a registered tool name.',
    cli: 'Run "pq list-commands" to inspect available commands.',
  }),
  UNKNOWN_GROUP: Object.freeze({
    mcp: 'Call tools/list and use a registered tool name.',
    cli: 'Run "pq --help" or "pq list-commands" to list available command groups.',
  }),
  UNKNOWN_COMMAND: Object.freeze({
    mcp: 'Call tools/list and use a registered tool name.',
    cli: 'Run "pq <group> --help" or "pq list-commands" to list available actions.',
  }),
  INVALID_DESTINATION: Object.freeze({
    mcp: 'Provide an absolute destinationPath ending with .pqbackup inside an allowed export directory.',
    cli: 'Provide an absolute --destination-path ending with .pqbackup inside an allowed export directory.',
  }),

  // Session, preview & media CLI-specific codes
  SESSION_CONTEXT_EMPTY: Object.freeze({
    mcp: 'Provide an explicit entity ID before retrying.',
    cli: 'Bind an active entity first (e.g. "pq session use paper <paperId>") or pass an explicit ID instead of @paper/@note/@cat/@matrix.',
  }),
  PREVIEW_NOT_FOUND: Object.freeze({
    mcp: 'Run preview_attachment_change again to obtain a fresh preview token.',
    cli: 'Run "pq attachment preview", "pq paper preview-delete", or "pq attachment preview-normalize" first, then re-run with --from-preview last.',
  }),
  FIGURE_IMAGE_UNAVAILABLE: Object.freeze({
    mcp: 'Call list_paper_figures_and_tables to inspect available figure blocks or run trigger_mineru_parse.',
    cli: 'Run "pq mineru figures <paperId>" to inspect available figure/table blocks, or re-parse the paper with "pq mineru parse <paperId>".',
  }),
  INTERRUPTED: Object.freeze({
    mcp: 'The operation was interrupted; inspect current state and retry if needed.',
    cli: 'The operation was interrupted by a signal; inspect current state and re-run the command if needed.',
  }),

  // Optimistic concurrency & locking conflicts
  NOTE_CONFLICT: Object.freeze({
    retryable: true,
    mcp: 'Re-read the note, refresh expectedUpdatedAt, and retry the intended change.',
    cli: 'Re-read the note with "pq note get <noteId>", refresh --expected-updated-at, and retry the intended change.',
  }),
  PAPER_CONFLICT: Object.freeze({
    retryable: true,
    mcp: 'Re-read the paper or preview, refresh expectedUpdatedAt, and retry the intended change.',
    cli: 'Re-read the paper with "pq paper get <paperId>" or refresh the preview, update --expected-updated-at, and retry.',
  }),
  GRAPH_RELATION_CONFLICT: Object.freeze({
    retryable: true,
    mcp: 'Call list_graph_relations to refresh expectedUpdatedAt or inspect existing edges, then retry.',
    cli: 'Run "pq graph relations" to refresh --expected-updated-at or inspect existing edges, then retry.',
  }),
  NODE_NOT_FOUND: Object.freeze({
    mcp: 'Verify that every paper:<id> or note:<id> exists using search_papers/search_notes before retrying.',
    cli: 'Verify that every paper:<id> or note:<id> exists using "pq paper search" or "pq note search" before retrying.',
  }),
  INVALID_ANCHOR_BLOCK: Object.freeze({
    mcp: 'Inspect real blockId values with read_paper_content or list_paper_figures_and_tables before attaching anchors.',
    cli: 'Inspect real blockId values with "pq paper read <paperId>" or "pq mineru figures <paperId>" before attaching anchors.',
  }),
  BACKUP_RESTORE_PENDING: Object.freeze({
    retryable: true,
    mcp: 'Wait for PaperQuay startup recovery to finish, then retry the write.',
    cli: 'Wait for PaperQuay startup recovery to finish, then retry the write.',
  }),
  APP_RUNNING_WRITE_BLOCKED: Object.freeze({
    retryable: true,
    mcp: 'Close PaperQuay and retry, or explicitly allow a checked parallel write with its version token.',
    cli: 'Close PaperQuay and retry, or re-run with --allow-parallel (and the required version token for Class B/C writes).',
  }),
  MCP_WRITE_DISABLED: Object.freeze({
    mcp: 'Unset PAPERQUAY_MCP_WRITE=off or enable MCP writes before retrying.',
    cli: 'Unset PAPERQUAY_MCP_WRITE=off or enable writes before retrying.',
  }),
  NOTE_ANCHOR_MISSING: Object.freeze({
    mcp: 'Read the note contentJson and preserve every anchor before retrying the content update.',
    cli: 'Read the note contentJson with "pq note get <noteId>" and preserve every anchor before retrying "pq note update".',
  }),

  // Attachment preview & file lifecycle errors
  PREVIEW_EXPIRED: Object.freeze({
    retryable: true,
    mcp: 'Run preview_attachment_change again and confirm the new preview.',
    cli: 'Run "pq attachment preview" again and confirm the new preview (or commit with --from-preview last).',
  }),
  PREVIEW_CONFLICT: Object.freeze({
    retryable: true,
    mcp: 'Recheck the PDF and options and run preview_attachment_change again.',
    cli: 'Recheck the PDF and options, then run "pq attachment preview" again.',
  }),
  FILE_CHANGED: Object.freeze({
    mcp: 'Verify the PDF identity and request a new preview.',
    cli: 'Verify the PDF identity with "pq attachment inspect" and request a new preview with "pq attachment preview".',
  }),
  SHARED_FILE_CANNOT_BE_DELETED: Object.freeze({
    mcp: 'Detach the attachment with deleteFile false to keep shared bytes.',
    cli: 'Detach the attachment with --no-delete-file (or --delete-file false) to keep shared bytes.',
  }),
  TRANSLATION_CONFLICT: Object.freeze({
    mcp: 'Choose another language or variant, or preview the specific translation replacement.',
    cli: 'Choose another language or variant, or preview the specific translation replacement with "pq attachment preview".',
  }),
  PATH_NOT_AUTHORIZED: Object.freeze({
    mcp: 'Choose the PDF in PaperQuay and retry with an authorized path.',
    cli: 'Choose the PDF in PaperQuay and retry with an authorized path.',
  }),
  ATTACHMENT_ROLE_CONFLICT: Object.freeze({
    mcp: 'Read get_paper_details and preview the current attachment again.',
    cli: 'Run "pq paper get <paperId>" and preview the current attachment again with "pq attachment preview".',
  }),
  SOURCE_PAUSED: Object.freeze({
    mcp: 'Check the primary attachment and resume processing in PaperQuay.',
    cli: 'Check the primary attachment and resume processing in PaperQuay.',
  }),
  PREVIEW_REQUIRED: Object.freeze({
    retryable: true,
    mcp: 'Call preview_attachment_change with the suggested action, then repeat the same parameters with previewVersion, expectedUpdatedAt and requestId.',
    cli: 'Run "pq attachment preview" with the suggested action, then re-run with --from-preview last (or pass --preview-version, --expected-updated-at, and --request-id).',
  }),
  MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW: Object.freeze({
    mcp: 'Review all original PDF attachments in get_paper_details and resolve the primary PDF before retrying.',
    cli: 'Review all original PDF attachments with "pq paper get <paperId>" and resolve the primary PDF before retrying.',
  }),
  REBUILD_NOT_STARTED: Object.freeze({
    mcp: 'Check rebuild.reason, then retry when a rebuild runner is available.',
    cli: 'Check rebuild.reason, then retry when a rebuild runner is available.',
  }),
  FILE_PERMISSION_DENIED: Object.freeze({
    mcp: 'Check file permissions and choose a readable, writable PDF location before retrying.',
    cli: 'Check file permissions and choose a readable, writable PDF location before retrying.',
  }),
  FILE_LOCKED: Object.freeze({
    mcp: 'Close applications holding the PDF and retry the preview and commit.',
    cli: 'Close applications holding the PDF and retry the preview and commit.',
  }),
  LAYOUT_CONFLICT: Object.freeze({
    mcp: 'Review the affected layout and locator details, then preview the change again.',
    cli: 'Review the affected layout and locator details, then preview the change again with "pq attachment preview".',
  }),
  NO_PRIMARY_PDF: Object.freeze({
    mcp: 'Select or attach a primary original PDF before requesting rebuild.',
    cli: 'Select or attach a primary original PDF (via "pq attachment set-primary" or "pq attachment attach-original") before requesting rebuild.',
  }),
  STALE_SOURCE: Object.freeze({
    mcp: 'Read the latest paper details and preview the change against the current source revision.',
    cli: 'Read the latest paper details with "pq paper get <paperId>" and preview the change against the current source revision.',
  }),
  VERSION_CONFLICT: Object.freeze({
    mcp: 'Read the current paper version and preview the intended change again.',
    cli: 'Read the current paper version with "pq paper get <paperId>" and preview the intended change again.',
  }),

  // Resources, secrets, settings & background jobs
  RESOURCE_NOT_FOUND: Object.freeze({
    mcp: 'Call resources/list or resources/templates/list and use a valid URI.',
    cli: 'Verify the target entity ID or resource identifier and retry.',
  }),
  SECRET_FIELD_FORBIDDEN: Object.freeze({
    mcp: 'Remove secret keys, tokens, or custom endpoint URLs; configure credentials only in PaperQuay Settings.',
    cli: 'Remove secret keys, tokens, or custom endpoint URLs; configure credentials only in PaperQuay Settings.',
  }),
  SECURE_CREDENTIAL_REQUIRED: Object.freeze({
    mcp: 'Provide an opaque credentialRef (e.g. env:PAPERQUAY_BACKUP_PASSWORD) or run via pq backup export --password-stdin.',
    cli: 'Pass --password-stdin, run in an interactive terminal, or provide an opaque --credential-ref (e.g. env:PAPERQUAY_BACKUP_PASSWORD).',
  }),
  SETTINGS_CONFLICT: Object.freeze({
    retryable: true,
    mcp: 'Re-read get_app_settings to refresh expectedRevision, then retry update_app_settings.',
    cli: 'Re-read "pq settings get --json" to refresh --expected-revision, then retry "pq settings set".',
  }),
  SETTINGS_INVALID_PATCH: Object.freeze({
    mcp: 'Pass a valid JSON object patch of allowlisted public settings from get_app_settings.',
    cli: 'Inspect allowlisted public settings with "pq settings get --json", then pass a valid patch to "pq settings set".',
  }),
  SETTINGS_UNKNOWN_KEY: Object.freeze({
    mcp: 'Check allowlisted setting keys returned by get_app_settings and retry.',
    cli: 'Check allowlisted setting keys returned by "pq settings get --json" and retry.',
  }),
  JOB_NOT_FOUND: Object.freeze({
    mcp: 'Call get_index_job_status without jobId to inspect active and recent background jobs.',
    cli: 'Run "pq job status --json" without jobId to inspect active and recent background jobs.',
  }),
  PAPER_JOB_ACTIVE: Object.freeze({
    retryable: true,
    mcp: 'Wait for the active background job on this paper to finish or cancel it via cancel_index_job.',
    cli: 'Wait for the active background job on this paper to finish or cancel it via "pq job cancel <jobId>".',
  }),
  LEASE_HELD: Object.freeze({
    retryable: true,
    mcp: 'Wait for the concurrent PaperQuay job to release its lease, then retry.',
    cli: 'Wait for the concurrent PaperQuay job to release its lease, then retry.',
  }),
  MINERU_TOKEN_MISSING: Object.freeze({
    mcp: 'Configure the MinerU API token in PaperQuay Settings, then retry.',
    cli: 'Configure the MinerU API token in PaperQuay Settings, then retry.',
  }),
  SECRET_MIGRATION_REQUIRED: Object.freeze({
    mcp: 'Open PaperQuay desktop once to migrate legacy enc:v1: secrets to enc:v2:.',
    cli: 'Open PaperQuay desktop once to migrate legacy enc:v1: secrets to enc:v2:.',
  }),
  SECRET_KEY_UNAVAILABLE: Object.freeze({
    mcp: 'Verify PaperQuay-secrets.key is accessible in the data directory or re-save credentials in PaperQuay Settings.',
    cli: 'Verify PaperQuay-secrets.key is accessible in the data directory or re-save credentials in PaperQuay Settings.',
  }),
  LLM_NOT_CONFIGURED: Object.freeze({
    mcp: 'Configure a Summary or QA model preset in PaperQuay Settings, then retry.',
    cli: 'Configure a Summary or QA model preset in PaperQuay Settings, then retry.',
  }),
  TOOL_NOT_IN_PROFILE: Object.freeze({
    mcp: 'Switch PAPERQUAY_MCP_PROFILE=full to invoke tools outside the core profile.',
    cli: 'Switch PAPERQUAY_MCP_PROFILE=full to invoke tools outside the core profile.',
  }),
  TOOL_EXECUTION_ERROR: Object.freeze({
    mcp: 'Inspect the message and details, then correct the source data or retry if the failure is transient.',
    cli: 'Inspect the message and details, then correct the source data or retry if the failure is transient.',
  }),
});

/**
 * Normalize an error code string to trimmed uppercase.
 * @param {unknown} code
 * @returns {string}
 */
function normalizeErrorCode(code) {
  return typeof code === 'string' ? code.trim().toUpperCase() : '';
}

/**
 * Safely extract a clean non-empty string field from details (without leaking secrets).
 * @param {Record<string, unknown> | undefined} details
 * @param {string} key
 * @returns {string}
 */
function readSafeDetailString(details, key) {
  if (!details || typeof details !== 'object') return '';
  const val = details[key];
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 120 || /[\r\n]/.test(trimmed)) return '';
  return trimmed;
}

/**
 * Compute case-insensitive Levenshtein edit distance between two strings.
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function editDistance(left, right) {
  const a = String(left ?? '').toLowerCase();
  const b = String(right ?? '').toLowerCase();
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j];
      row[j] = a[i - 1] === b[j - 1]
        ? diagonal
        : Math.min(diagonal + 1, row[j] + 1, row[j - 1] + 1);
      diagonal = above;
    }
  }
  return row[b.length];
}

/**
 * Suggest the closest matching candidates for a mistyped command, group, flag, or argument key.
 *
 * @param {string} needle
 * @param {Iterable<string>} candidates
 * @param {{ maxResults?: number; maxDistance?: number }} [options]
 * @returns {string[]}
 */
function suggestClosest(needle, candidates, options = {}) {
  const rawNeedle = String(needle ?? '').trim();
  if (!rawNeedle || !candidates || typeof candidates[Symbol.iterator] !== 'function') {
    return [];
  }

  const maxResults = typeof options.maxResults === 'number' && options.maxResults > 0
    ? Math.floor(options.maxResults)
    : 3;
  const maxDistance = typeof options.maxDistance === 'number' && options.maxDistance >= 0
    ? Math.floor(options.maxDistance)
    : 3;

  const normalized = rawNeedle.toLowerCase();
  const needleSorted = normalized.split('').sort().join('');
  /** @type {Set<string>} */
  const seen = new Set();
  /**
   * @type {Array<{
   *   candidate: string;
   *   distance: number;
   *   prefixMatch: boolean;
   *   substring: boolean;
   *   caseMatch: boolean;
   *   sameLetters: boolean;
   * }>}
   */
  const ranked = [];

  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== 'string') continue;
    const candidate = rawCandidate.trim();
    if (!candidate) continue;
    const candidateLower = candidate.toLowerCase();
    if (seen.has(candidateLower)) continue;
    seen.add(candidateLower);

    const distance = editDistance(normalized, candidateLower);
    const caseMatch = candidateLower === normalized;
    const prefixMatch = normalized.length >= 2 && (
      candidateLower.startsWith(normalized) || normalized.startsWith(candidateLower)
    );
    const substring = normalized.length >= 2 && (
      candidateLower.includes(normalized) || normalized.includes(candidateLower)
    );
    const sameLetters = candidateLower.length === normalized.length &&
      candidateLower.split('').sort().join('') === needleSorted;

    // Guard against noisy matches on very short tokens (e.g. "xyz" vs "abc" has distance 3).
    const maxLen = Math.max(normalized.length, candidateLower.length);
    const lengthBound = maxLen <= 3
      ? Math.max(1, maxLen - 1)
      : Math.max(2, Math.floor(maxLen * 0.6));
    const effectiveDistanceLimit = Math.min(maxDistance, lengthBound);

    if (caseMatch || prefixMatch || substring || sameLetters || distance <= effectiveDistanceLimit) {
      ranked.push({
        candidate,
        distance,
        prefixMatch,
        substring,
        caseMatch,
        sameLetters,
      });
    }
  }

  return ranked
    .sort((a, b) => (
      Number(b.caseMatch) - Number(a.caseMatch)
      || Number(b.prefixMatch) - Number(a.prefixMatch)
      || Number(b.substring) - Number(a.substring)
      || Number(b.sameLetters) - Number(a.sameLetters)
      || a.distance - b.distance
      || a.candidate.localeCompare(b.candidate)
    ))
    .slice(0, maxResults)
    .map((item) => item.candidate);
}

/**
 * Determine whether an error code represents a transient or refresh-and-retryable condition.
 * @param {string} code
 * @returns {boolean}
 */
function errorRetryable(code) {
  return RETRYABLE_ERROR_CODES.has(normalizeErrorCode(code));
}

/**
 * Return a transport-tailored recovery hint for a canonical error code.
 *
 * @param {string} code
 * @param {{ transport?: 'mcp' | 'cli'; details?: Record<string, unknown> }} [options]
 * @returns {string}
 */
function errorRecoveryHint(code, options = {}) {
  const normalizedCode = normalizeErrorCode(code);
  const transport = options && options.transport === 'cli' ? 'cli' : 'mcp';
  const details = options && options.details && typeof options.details === 'object'
    ? options.details
    : undefined;

  if (transport === 'cli') {
    const command = readSafeDetailString(details, 'command');
    const group = readSafeDetailString(details, 'group');
    const paperId = readSafeDetailString(details, 'paperId');
    const noteId = readSafeDetailString(details, 'noteId');

    if ((normalizedCode === 'INVALID_ARGS' || normalizedCode === 'INVALID_ARGUMENTS') && command) {
      return `Run "pq ${command} --help" or "pq describe ${command} --json" to inspect valid flags and positionals, then retry.`;
    }
    if (normalizedCode === 'UNKNOWN_COMMAND' && group) {
      return `Run "pq ${group} --help" or "pq list-commands --group ${group}" to inspect available actions.`;
    }
    if (normalizedCode === 'NOTE_CONFLICT' && noteId) {
      return `Re-read the note with "pq note get ${noteId} --json", refresh --expected-updated-at, and retry.`;
    }
    if (normalizedCode === 'NOTE_ANCHOR_MISSING' && noteId) {
      return `Read the note contentJson with "pq note get ${noteId} --json" and preserve every anchor before retrying "pq note update".`;
    }
    if (normalizedCode === 'PAPER_CONFLICT' && paperId) {
      return `Re-read the paper with "pq paper get ${paperId} --json" or refresh the preview, update --expected-updated-at, and retry.`;
    }
    if (normalizedCode === 'FIGURE_IMAGE_UNAVAILABLE' && paperId) {
      return `Run "pq mineru figures ${paperId} --json" to inspect available figure/table blocks, or re-parse with "pq mineru parse ${paperId}".`;
    }
  }

  const entry = ERROR_HINT_ENTRIES[normalizedCode];
  if (!entry) return DEFAULT_RECOVERY_HINT;
  return transport === 'cli' ? entry.cli : entry.mcp;
}

/**
 * Return a concrete suggested CLI command or action template for recoverable errors.
 *
 * @param {string} code
 * @param {Record<string, unknown>} [details]
 * @returns {string | undefined}
 */
function suggestedCommandFor(code, details = {}) {
  const normalizedCode = normalizeErrorCode(code);
  const safeDetails = details && typeof details === 'object' ? details : {};
  const paperId = readSafeDetailString(safeDetails, 'paperId');
  const noteId = readSafeDetailString(safeDetails, 'noteId');
  const jobId = readSafeDetailString(safeDetails, 'jobId');
  const group = readSafeDetailString(safeDetails, 'group');
  const command = readSafeDetailString(safeDetails, 'command');
  const suggestedAction = readSafeDetailString(safeDetails, 'suggestedAction')
    || readSafeDetailString(safeDetails, 'action');
  const alias = readSafeDetailString(safeDetails, 'alias').toLowerCase();
  const entityType = readSafeDetailString(safeDetails, 'entityType').toLowerCase();

  switch (normalizedCode) {
    case 'APP_RUNNING_WRITE_BLOCKED':
      return 'Re-run with --allow-parallel';

    case 'PREVIEW_REQUIRED':
    case 'PREVIEW_EXPIRED':
    case 'PREVIEW_CONFLICT':
    case 'PREVIEW_NOT_FOUND': {
      const parts = ['pq attachment preview'];
      if (paperId) parts.push(`--paper-id ${paperId}`);
      else parts.push('--paper-id <paperId>');
      if (suggestedAction) parts.push(`--action ${suggestedAction}`);
      else parts.push('--action <action>');
      parts.push('--json');
      return parts.join(' ');
    }

    case 'SESSION_CONTEXT_EMPTY': {
      if (alias === '@note' || entityType === 'note') return 'pq session use note <noteId>';
      if (alias === '@cat' || alias === '@category' || entityType === 'category') {
        return 'pq session use category <categoryId>';
      }
      if (alias === '@matrix' || entityType === 'matrix') return 'pq session use matrix <matrixId>';
      return 'pq session use paper <paperId>';
    }

    case 'JOB_NOT_FOUND':
      return 'pq job status --json';

    case 'PAPER_JOB_ACTIVE':
      return jobId ? `pq job status ${jobId} --json` : 'pq job status --json';

    case 'SETTINGS_CONFLICT':
    case 'SETTINGS_INVALID_PATCH':
    case 'SETTINGS_UNKNOWN_KEY':
      return 'pq settings get --json';

    case 'NOTE_CONFLICT':
    case 'NOTE_ANCHOR_MISSING':
      return noteId ? `pq note get ${noteId} --json` : 'pq note get <noteId> --json';

    case 'PAPER_CONFLICT':
    case 'VERSION_CONFLICT':
    case 'STALE_SOURCE':
    case 'ATTACHMENT_ROLE_CONFLICT':
    case 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW':
      return paperId ? `pq paper get ${paperId} --json` : 'pq paper get <paperId> --json';

    case 'GRAPH_RELATION_CONFLICT':
      return 'pq graph relations --json';

    case 'FIGURE_IMAGE_UNAVAILABLE':
      return paperId ? `pq mineru figures ${paperId} --json` : 'pq mineru figures <paperId> --json';

    case 'SECURE_CREDENTIAL_REQUIRED':
      return 'pq backup export --password-stdin --json';

    case 'FILE_CHANGED':
      return 'pq attachment inspect --json';

    case 'NO_PRIMARY_PDF':
      return paperId ? `pq attachment history ${paperId} --json` : 'pq attachment attach-original --help';

    case 'UNKNOWN_GROUP':
      return 'pq --help';

    case 'UNKNOWN_COMMAND':
      return group ? `pq ${group} --help` : 'pq list-commands';

    case 'INVALID_ARGS':
    case 'INVALID_ARGUMENTS':
      return command ? `pq describe ${command} --json` : undefined;

    default:
      return undefined;
  }
}

module.exports = {
  ERROR_HINT_ENTRIES,
  RETRYABLE_ERROR_CODES,
  editDistance,
  errorRecoveryHint,
  errorRetryable,
  suggestClosest,
  suggestedCommandFor,
};
