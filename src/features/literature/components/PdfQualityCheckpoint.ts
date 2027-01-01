import type { LiteraturePaper } from '../../../types/library';
import type { PdfCandidate, PdfIdentity, PdfQualitySource } from '../../../services/pdfQuality';

type Version = Pick<LiteraturePaper, 'id' | 'updatedAt' | 'primaryAttachmentId' | 'sourceRevision'>;
export type InspectionSummary = Pick<PdfIdentity, 'status' | 'reason' | 'pageCount'> & {
  paperId?: string;
};

export const MAX_PERSISTED_OUTCOMES = 500;

export type BatchOutcomeStatus = 'success' | 'conflict' | 'skipped' | 'failed';
export interface BatchOutcomeEntry {
  paperId: string;
  status: BatchOutcomeStatus;
  code?: string | null;
  updatedAt: number;
}

export interface BatchOutcomeSummary {
  success: number;
  conflict: number;
  skipped: number;
  failed: number;
  total: number;
}

export interface InspectionPlan {
  kind: 'inspection';
  deep: boolean;
  papers: Version[];
  completed: InspectionSummary[];
  completedPaperIds?: string[];
  outcomes?: Record<string, BatchOutcomeEntry>;
  outcomeSummary?: BatchOutcomeSummary;
}
export interface SearchPlan {
  kind: 'search';
  paper: Version;
  source: PdfQualitySource;
  directoryHash: string;
  directoryFingerprint?: string;
  pages: string[];
  total: number;
  cursor: number;
  outcomes?: Record<string, BatchOutcomeEntry>;
}
export type QualityPlan = InspectionPlan | SearchPlan;

export function paperVersion({ id, updatedAt, primaryAttachmentId, sourceRevision }: Version): Version {
  return { id, updatedAt, primaryAttachmentId, sourceRevision };
}

const safeId = (id: unknown) => typeof id === 'string' && /^[^/\\:\p{Cc}]{1,256}$/u.test(id) && !!id.trim();
const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
const digest = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const safeCode = (value: unknown) => value == null || (typeof value === 'string' && /^[a-z0-9_-]{1,64}$/i.test(value));

function validVersion(value: Version) {
  return value && safeId(value.id) && count(value.updatedAt)
    && (value.primaryAttachmentId == null || safeId(value.primaryAttachmentId))
    && (value.sourceRevision === undefined || count(value.sourceRevision));
}

function validSummary(value: InspectionSummary) {
  return value
    && (value.paperId === undefined || safeId(value.paperId))
    && ['consistent', 'translation', 'mismatch', 'page-anomaly', 'duplicate', 'insufficient'].includes(value.status)
    && (value.reason == null || ['missing', 'unknown-paper', 'denied', 'unreadable', 'no-text', 'too-large', 'ambiguous', 'changed', 'collection'].includes(value.reason))
    && (value.pageCount === null || count(value.pageCount));
}

export function createEmptyOutcomeSummary(): BatchOutcomeSummary {
  return { success: 0, conflict: 0, skipped: 0, failed: 0, total: 0 };
}

export function summarizeOutcomes(outcomes: Record<string, BatchOutcomeEntry> | undefined): BatchOutcomeSummary {
  const summary = createEmptyOutcomeSummary();
  if (!outcomes) return summary;
  for (const entry of Object.values(outcomes)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.status === 'success' || entry.status === 'conflict' || entry.status === 'skipped' || entry.status === 'failed') {
      summary[entry.status] += 1;
      summary.total += 1;
    }
  }
  return summary;
}

export function applyOutcomeSummaryUpdate(
  summary: BatchOutcomeSummary,
  previousStatus: BatchOutcomeStatus | undefined,
  nextStatus: BatchOutcomeStatus,
): BatchOutcomeSummary {
  const next: BatchOutcomeSummary = {
    success: summary.success,
    conflict: summary.conflict,
    skipped: summary.skipped,
    failed: summary.failed,
    total: summary.total,
  };
  if (previousStatus && next[previousStatus] > 0) {
    next[previousStatus] -= 1;
  }
  next[nextStatus] += 1;
  next.total = next.success + next.conflict + next.skipped + next.failed;
  return next;
}

export function trimRecentOutcomes(
  outcomes: Record<string, BatchOutcomeEntry> | undefined,
  limit = MAX_PERSISTED_OUTCOMES,
): Record<string, BatchOutcomeEntry> | undefined {
  if (!outcomes) return undefined;
  const entries = Object.entries(outcomes);
  if (entries.length === 0) return undefined;
  const maxEntries = Number.isSafeInteger(limit) && limit >= 0 ? limit : MAX_PERSISTED_OUTCOMES;
  if (maxEntries === 0) return undefined;
  const selected = entries.length <= maxEntries
    ? entries
    : entries
      .map(([key, entry], index) => ({ key, entry, index }))
      .sort((a, b) => {
        const timeDiff = b.entry.updatedAt - a.entry.updatedAt;
        if (timeDiff !== 0) return timeDiff;
        if (a.entry.paperId !== b.entry.paperId) {
          return a.entry.paperId < b.entry.paperId ? 1 : -1;
        }
        return a.index - b.index;
      })
      .slice(0, maxEntries)
      .map(({ key, entry }) => [key, entry] as [string, BatchOutcomeEntry]);
  const copy: Record<string, BatchOutcomeEntry> = {};
  for (const [key, entry] of selected) {
    copy[key] = {
      paperId: entry.paperId,
      status: entry.status,
      ...(entry.code !== undefined ? { code: entry.code } : {}),
      updatedAt: entry.updatedAt,
    };
  }
  return Object.keys(copy).length > 0 ? copy : undefined;
}

function validOutcomeEntry(key: string, entry: BatchOutcomeEntry) {
  return safeId(key)
    && Boolean(entry)
    && typeof entry === 'object'
    && entry.paperId === key
    && ['success', 'conflict', 'skipped', 'failed'].includes(entry.status)
    && safeCode(entry.code)
    && count(entry.updatedAt);
}

function validOutcomes(value: Record<string, BatchOutcomeEntry> | undefined, maxEntries = MAX_PERSISTED_OUTCOMES) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > maxEntries) return false;
  return entries.every(([key, entry]) => validOutcomeEntry(key, entry));
}

function validOutcomeSummary(value: BatchOutcomeSummary | undefined) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return count(value.success)
    && count(value.conflict)
    && count(value.skipped)
    && count(value.failed)
    && count(value.total)
    && value.total === value.success + value.conflict + value.skipped + value.failed;
}

function snapshotOutcomeSummary(summary: BatchOutcomeSummary | undefined): BatchOutcomeSummary | undefined {
  if (!summary) return undefined;
  return {
    success: summary.success,
    conflict: summary.conflict,
    skipped: summary.skipped,
    failed: summary.failed,
    total: summary.total,
  };
}

function validPlan(plan: QualityPlan, options?: { allowUntrimmedOutcomes?: boolean }) {
  const maxOutcomes = options?.allowUntrimmedOutcomes ? Number.POSITIVE_INFINITY : MAX_PERSISTED_OUTCOMES;
  if (!plan || !validOutcomes(plan.outcomes, maxOutcomes)) return false;
  if (plan.kind === 'inspection') {
    if (
      typeof plan.deep !== 'boolean'
      || !Array.isArray(plan.papers)
      || plan.papers.length === 0
      || !plan.papers.every(validVersion)
      || !validOutcomeSummary(plan.outcomeSummary)
    ) {
      return false;
    }
    const paperIds = new Set(plan.papers.map(p => p.id));
    if (paperIds.size !== plan.papers.length) return false;
    if (!Array.isArray(plan.completed) || plan.completed.length > plan.papers.length || !plan.completed.every(validSummary)) {
      return false;
    }
    const summaryIds = new Set<string>();
    for (let index = 0; index < plan.completed.length; index += 1) {
      const item = plan.completed[index];
      const resolvedId = item.paperId ?? plan.papers[index]?.id;
      if (!resolvedId || !paperIds.has(resolvedId) || summaryIds.has(resolvedId)) return false;
      summaryIds.add(resolvedId);
    }
    let completedIdSet: Set<string> | null = null;
    if (plan.completedPaperIds !== undefined) {
      if (!Array.isArray(plan.completedPaperIds) || plan.completedPaperIds.length > plan.papers.length) {
        return false;
      }
      completedIdSet = new Set<string>();
      for (const id of plan.completedPaperIds) {
        if (!safeId(id) || !paperIds.has(id) || completedIdSet.has(id)) return false;
        completedIdSet.add(id);
      }
      if (plan.completed.length > completedIdSet.size) return false;
      for (const id of summaryIds) {
        if (!completedIdSet.has(id)) return false;
      }
    }
    if (plan.outcomes) {
      for (const key of Object.keys(plan.outcomes)) {
        if (!paperIds.has(key)) return false;
      }
    }
    if (plan.outcomeSummary) {
      const completedSet = completedIdSet ?? summaryIds;
      const completedCount = completedSet.size;
      if (plan.outcomeSummary.total !== completedCount) {
        return false;
      }
      if (plan.outcomes) {
        for (const key of Object.keys(plan.outcomes)) {
          if (!completedSet.has(key)) return false;
        }
        const recent = summarizeOutcomes(plan.outcomes);
        if (
          plan.outcomeSummary.total < recent.total
          || plan.outcomeSummary.success < recent.success
          || plan.outcomeSummary.conflict < recent.conflict
          || plan.outcomeSummary.skipped < recent.skipped
          || plan.outcomeSummary.failed < recent.failed
        ) {
          return false;
        }
      }
    }
    return true;
  }
  return plan.kind === 'search' && validVersion(plan.paper) && ['local', 'zotero'].includes(plan.source)
    && digest(plan.directoryHash)
    && (plan.directoryFingerprint === undefined || digest(plan.directoryFingerprint))
    && Array.isArray(plan.pages) && plan.pages.every(digest)
    && count(plan.total) && plan.total <= 10000 && count(plan.cursor) && plan.cursor === plan.pages.length * 10
    && (plan.cursor === 0 || plan.cursor < plan.total);
}

function snapshot(plan: QualityPlan): QualityPlan {
  const outcomes = trimRecentOutcomes(plan.outcomes, MAX_PERSISTED_OUTCOMES);
  if (plan.kind === 'inspection') {
    const outcomeSummary = snapshotOutcomeSummary(plan.outcomeSummary);
    return {
      kind: plan.kind,
      deep: plan.deep,
      papers: plan.papers.map(paperVersion),
      completed: plan.completed.map(({ paperId, status, reason, pageCount }) => ({
        ...(paperId ? { paperId } : {}),
        status,
        reason,
        pageCount,
      })),
      ...(plan.completedPaperIds?.length ? { completedPaperIds: [...plan.completedPaperIds] } : {}),
      ...(outcomes ? { outcomes } : {}),
      ...(outcomeSummary ? { outcomeSummary } : {}),
    };
  }
  const { kind, paper, source, directoryHash, directoryFingerprint, pages, total, cursor } = plan;
  return {
    kind,
    paper: paperVersion(paper),
    source,
    directoryHash,
    ...(directoryFingerprint ? { directoryFingerprint } : {}),
    pages: [...pages],
    total,
    cursor,
    ...(outcomes ? { outcomes } : {}),
  };
}

export async function fingerprint(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function pageFingerprint(page: { total: number; nextCursor: number | null; candidates: PdfCandidate[]; warnings: string[] }) {
  return fingerprint(JSON.stringify([page.total, page.nextCursor, page.warnings,
    page.candidates.map(file => [file.sourcePath, file.contentHash])]));
}

// Keep the last serialized value to avoid overwriting a newer checkpoint from another window.
export function openCheckpoint(owner: string, scope?: 'single' | 'bulk', papers?: readonly LiteraturePaper[]) {
  const prefix = 'paperquay-pdf-quality-v1:';
  let recordOwner = scope === 'bulk' ? 'library' : owner;
  let key = scope ? `paperquay-pdf-quality-${scope}-v1:${recordOwner}` : prefix + owner;
  let raw: string | null = null;
  let initial: QualityPlan | null = null;
  function read(record: string | null, id: string): QualityPlan | null {
    if (!record || !safeId(id)) return null;
    try {
      const value = JSON.parse(record);
      return value.version === 1 && value.owner === id && validPlan(value.plan) ? snapshot(value.plan) : null;
    } catch {
      return null;
    }
  }
  try {
    if (safeId(owner)) {
      const storage = window.localStorage;
      raw = storage.getItem(key);
      initial = read(raw, recordOwner);
      if (!initial && scope) {
        const allowed = new Set(papers?.map(paper => paper.id) ?? [owner]);
        const legacyKeys = scope === 'bulk'
          ? Object.keys(storage).filter(k => k.startsWith(prefix) && allowed.has(k.slice(prefix.length)))
          : [prefix + owner];
        for (const legacyKey of legacyKeys) {
          const id = legacyKey.slice(prefix.length);
          const saved = storage.getItem(legacyKey);
          const plan = read(saved, id);
          if (!plan) continue;
          const multiple = plan.kind === 'inspection' ? plan.papers.some(p => p.id !== id) : plan.paper.id !== id;
          if ((scope === 'bulk') !== multiple) continue;
          key = legacyKey;
          recordOwner = id;
          raw = saved;
          initial = plan;
          break;
        }
      }
    }
  } catch {
    // Disabled storage must not prevent inspection.
  }
  return {
    initial,
    save(plan: QualityPlan | null) {
      try {
        if (!safeId(owner) || window.localStorage.getItem(key) !== raw) return false;
        if (plan) {
          if (!validPlan(plan, { allowUntrimmedOutcomes: true })) return false;
          const prepared = snapshot(plan);
          if (!validPlan(prepared)) return false;
          const next = JSON.stringify({ version: 1, owner: recordOwner, plan: prepared });
          window.localStorage.setItem(key, next);
          raw = next;
          return true;
        }
        window.localStorage.removeItem(key);
        raw = null;
        return true;
      } catch {
        return false;
      }
    },
  };
}
