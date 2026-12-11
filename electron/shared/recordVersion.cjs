'use strict';

/** @param {string} kind */
function versionKindLabel(kind) {
  if (kind === 'category') return 'Category';
  if (kind === 'note') return 'Note';
  if (kind === 'folder') return 'Folder';
  return 'Paper';
}

/** @param {string} kind */
function versionConflictCode(kind) {
  if (kind === 'category') return 'CATEGORY_CONFLICT';
  if (kind === 'note' || kind === 'folder') return 'NOTE_CONFLICT';
  return 'PAPER_CONFLICT';
}

/**
 * @param {string} kind
 * @param {string} idValue
 * @param {number | null | undefined} expectedUpdatedAt
 * @param {number | null | undefined} currentUpdatedAt
 */
function versionConflictError(kind, idValue, expectedUpdatedAt, currentUpdatedAt) {
  const label = versionKindLabel(kind);
  const code = versionConflictCode(kind);
  /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
  const error = new Error(
    `${code}: ${label} ${idValue} was modified outside this call `
    + `(expected updatedAt ${expectedUpdatedAt ?? 'none'}, current ${currentUpdatedAt ?? 'none'}). `
    + 'Re-read the record and retry.',
  );
  error.code = code;
  error.details = {
    kind,
    id: idValue,
    expectedUpdatedAt: expectedUpdatedAt ?? null,
    currentUpdatedAt: currentUpdatedAt ?? null,
    retry: 're-read',
  };
  return error;
}

/**
 * @param {string} kind
 * @param {string} idValue
 * @param {number | null | undefined} [currentUpdatedAt]
 */
function versionRequiredError(kind, idValue, currentUpdatedAt) {
  const label = versionKindLabel(kind);
  const code = versionConflictCode(kind);
  /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
  const error = new Error(
    `${code}: ${label} ${idValue} requires expectedUpdatedAt while PaperQuay is running. `
    + 'Read the current version first, then retry the write.',
  );
  error.code = code;
  error.details = {
    kind,
    id: idValue,
    reason: 'missing-version',
    ...(currentUpdatedAt !== undefined ? { currentUpdatedAt: currentUpdatedAt ?? null } : {}),
    retry: 're-read',
  };
  return error;
}

/**
 * @param {string} kind
 * @param {string} idValue
 * @param {number | null | undefined} expectedUpdatedAt
 * @param {number | null | undefined} currentUpdatedAt
 * @param {boolean} [requireVersion]
 */
function assertRecordVersion(kind, idValue, expectedUpdatedAt, currentUpdatedAt, requireVersion = false) {
  const hasExpected = expectedUpdatedAt !== undefined && expectedUpdatedAt !== null;
  if (!hasExpected) {
    if (requireVersion) {
      throw versionRequiredError(kind, idValue, currentUpdatedAt);
    }
    return;
  }
  if (Number(expectedUpdatedAt) !== Number(currentUpdatedAt ?? 0)) {
    throw versionConflictError(kind, idValue, Number(expectedUpdatedAt), Number(currentUpdatedAt ?? 0));
  }
}

module.exports = {
  assertRecordVersion,
  versionConflictCode,
  versionConflictError,
  versionKindLabel,
  versionRequiredError,
};
