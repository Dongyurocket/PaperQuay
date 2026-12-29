import type { LiteraturePaper } from '../../../types/library';
import type { PdfCandidate, PdfIdentity, PdfQualitySource } from '../../../services/pdfQuality';

type Version = Pick<LiteraturePaper, 'id' | 'updatedAt' | 'primaryAttachmentId' | 'sourceRevision'>;
type Summary = Pick<PdfIdentity, 'status' | 'reason' | 'pageCount'>;

export type BatchOutcomeStatus = 'success' | 'conflict' | 'skipped' | 'failed';
export interface BatchOutcomeEntry {
  paperId: string;
  status: BatchOutcomeStatus;
  code?: string | null;
  updatedAt: number;
}

export interface InspectionPlan {
  kind: 'inspection';
  deep: boolean;
  papers: Version[];
  completed: Summary[];
  outcomes?: Record<string, BatchOutcomeEntry>;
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

function validSummary(value: Summary) {
  return value && ['consistent', 'translation', 'mismatch', 'page-anomaly', 'duplicate', 'insufficient'].includes(value.status)
    && (value.reason == null || ['missing', 'unknown-paper', 'denied', 'unreadable', 'no-text', 'too-large', 'ambiguous', 'changed', 'collection'].includes(value.reason))
    && (value.pageCount === null || count(value.pageCount));
}

function validOutcomes(value: Record<string, BatchOutcomeEntry> | undefined) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 500) return false;
  return entries.every(([key, entry]) =>
    safeId(key)
    && entry
    && typeof entry === 'object'
    && entry.paperId === key
    && ['success', 'conflict', 'skipped', 'failed'].includes(entry.status)
    && safeCode(entry.code)
    && count(entry.updatedAt),
  );
}

function snapshotOutcomes(outcomes: Record<string, BatchOutcomeEntry> | undefined): Record<string, BatchOutcomeEntry> | undefined {
  if (!outcomes) return undefined;
  const copy: Record<string, BatchOutcomeEntry> = {};
  for (const [key, entry] of Object.entries(outcomes)) {
    copy[key] = {
      paperId: entry.paperId,
      status: entry.status,
      ...(entry.code !== undefined ? { code: entry.code } : {}),
      updatedAt: entry.updatedAt,
    };
  }
  return Object.keys(copy).length > 0 ? copy : undefined;
}

function validPlan(plan: QualityPlan) {
  if (!plan || !validOutcomes(plan.outcomes)) return false;
  if (plan.kind === 'inspection') {
    return typeof plan.deep === 'boolean' && Array.isArray(plan.papers) && plan.papers.every(validVersion)
      && new Set(plan.papers.map(p => p.id)).size === plan.papers.length
      && Array.isArray(plan.completed) && plan.completed.length < plan.papers.length && plan.completed.every(validSummary);
  }
  return plan.kind === 'search' && validVersion(plan.paper) && ['local', 'zotero'].includes(plan.source)
    && digest(plan.directoryHash)
    && (plan.directoryFingerprint === undefined || digest(plan.directoryFingerprint))
    && Array.isArray(plan.pages) && plan.pages.every(digest)
    && count(plan.total) && plan.total <= 10000 && count(plan.cursor) && plan.cursor === plan.pages.length * 10
    && (plan.cursor === 0 || plan.cursor < plan.total);
}

function snapshot(plan: QualityPlan): QualityPlan {
  const outcomes = snapshotOutcomes(plan.outcomes);
  if (plan.kind === 'inspection') {
    return {
      kind: plan.kind,
      deep: plan.deep,
      papers: plan.papers.map(paperVersion),
      completed: plan.completed.map(({ status, reason, pageCount }) => ({ status, reason, pageCount })),
      ...(outcomes ? { outcomes } : {}),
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
        if (!safeId(owner) || (plan && !validPlan(plan)) || window.localStorage.getItem(key) !== raw) return false;
        const next = plan && JSON.stringify({ version: 1, owner: recordOwner, plan: snapshot(plan) });
        if (next) window.localStorage.setItem(key, next);
        else window.localStorage.removeItem(key);
        raw = next;
        return true;
      } catch {
        return false;
      }
    },
  };
}
