import { Dialog } from '../../../ui/dialog';
import { Button } from '../../../ui/button';
import { useEffect, useRef, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { openExternalUrl } from '../../../services/desktop';
import { normalizeDoi } from '../details/paperDetailsDraft';
import { emitNativePaperUpdated } from '../libraryEvents';
import { confirmedChange, primaryPdf } from '../attachmentChange';
import { recordPdfReview } from '../pdfQualityReview';
import { indexStatusLabel } from '../attachmentChange';
import AttachmentImpact from './AttachmentImpact';
import {
  MAX_PERSISTED_OUTCOMES,
  applyOutcomeSummaryUpdate,
  createEmptyOutcomeSummary,
  fingerprint,
  openCheckpoint,
  pageFingerprint,
  paperVersion,
  trimRecentOutcomes,
  type BatchOutcomeEntry,
  type BatchOutcomeStatus,
  type BatchOutcomeSummary,
  type InspectionPlan,
  type InspectionSummary,
  type QualityPlan,
  type SearchPlan,
} from './PdfQualityCheckpoint';
import {
  commitLibraryAttachmentChange, getLibraryPaper, listAllLibraryPapers, previewLibraryAttachmentChange,
} from '../../../services/library';
import {
  candidateChange, normalizePdfVersion, findPdfCandidates, inspectPdfIdentity, queryExternalPdfCandidates, selectPdfSearchDirectory,
  type ExternalPdfCandidate, type ExternalPdfSourceId, type ExternalSourceError,
  type PdfCandidate, type PdfIdentity, type PdfQualitySource,
} from '../../../services/pdfQuality';
import type { AttachmentChangeCommitRequest, AttachmentChangePreview, LiteraturePaper } from '../../../types/library';

const row = 'flex flex-wrap items-center gap-2';
const ALL_EXTERNAL_SOURCES: readonly ExternalPdfSourceId[] = ['doi', 'crossref', 'core'];
export const PDF_QUALITY_BATCH_CONCURRENCY = 3;

function versionLabel(version: string, l: (zh: string, en: string) => string) {
  const labels: Record<string, string> = {
    preprint: l('预印本', 'Preprint'), arxiv: 'arXiv',
    'accepted manuscript': l('录用稿', 'Accepted manuscript'),
    'version of record': l('出版版', 'Published version'), 'revised manuscript': l('修订稿', 'Revised manuscript'),
  };
  return labels[normalizePdfVersion(version)] ?? l('其他版本', 'Other version');
}

function outcomeStatusForInspectionStatus(status: PdfIdentity['status']): BatchOutcomeStatus {
  if (status === 'consistent') return 'success';
  if (status === 'insufficient') return 'failed';
  return 'conflict';
}

function outcomeStatusForIdentity(item: PdfIdentity): BatchOutcomeStatus {
  return outcomeStatusForInspectionStatus(item.status);
}

function Evidence({ item }: { item: PdfIdentity }) {
  const l = useLocaleText();
  const statuses = {
    consistent: l('一致', 'Consistent'),
    translation: l('疑似译版，核对语言与版式', 'Possible translation. Check language and layout.'),
    mismatch: l('疑似错配，核对原文', 'Possible mismatch. Verify the original.'),
    'page-anomaly': l('疑似页数异常，核对首尾页', 'Check the first and last pages.'),
    duplicate: l('重复候选，核对已有附件', 'Possible duplicate. Check existing files.'),
    insufficient: l('证据不足，请人工检查', 'Insufficient evidence. Review manually.'),
  };
  const reasons = {
    missing: l('缺全文', 'Missing PDF'), denied: l('请重新授权', 'Reauthorize access'),
    unreadable: l('无法读取 PDF', 'Unreadable PDF'), 'no-text': l('无可提取文字', 'No extractable text'),
    'too-large': l('超过 96 MiB', 'Over 96 MiB'), changed: l('文件已变化', 'File changed'),
    ambiguous: l('请先指定主原文', 'Choose a primary PDF'), 'unknown-paper': l('文献已失效', 'Paper unavailable'),
    collection: l('刊物合订本', 'Collected issue'),
  };
  const fields: Record<string, string> = {
    pages: l('页码与页数', 'Pages'), title: l('题名', 'Title'), version: l('版本', 'Version'),
    author: l('作者', 'Author'), year: l('年份', 'Year'), volume: l('卷', 'Volume'), issue: l('期', 'Issue'),
    producer: l('生成工具', 'Producer'), header: l('页眉', 'Header'), 'other-doi': l('其他 DOI', 'Other DOI'),
    duplicate: l('重复哈希', 'Duplicate hash'), 'Han/Latin': l('汉字/拉丁字母', 'Han/Latin'),
    cover: l('封面', 'Cover'), supplement: l('补充页', 'Supplement'), collection: l('合订本', 'Collected issue'),
    'article-number': l('文章号', 'Article number'), text: l('文本层', 'Text layer'),
  };
  return <div className="space-y-1">
    <strong>{statuses[item.status]}</strong> {item.reason && reasons[item.reason]}
    {item.pageCount && <span> · {item.pageCount} {l('页', 'pages')}</span>}
    {!!item.evidence.length && <details>
      <summary>{l('查看依据', 'Evidence')}</summary>
      <ul>{item.evidence.map((e, index) => <li key={index}>
        {e.conflict && <strong>{l('冲突', 'Conflict')} · </strong>}
        {e.page && 'p. ' + e.page + ' · '}{fields[e.field] ?? e.field} · {e.expected && e.expected !== e.actual && e.expected + ' → '}{e.actual}
      </li>)}</ul>
      {item.contentHash && <p>SHA-256 · {item.contentHash}</p>}
    </details>}
  </div>;
}

interface Props {
  paper: LiteraturePaper;
  bulkPapers?: LiteraturePaper[];
  selectedPaperIds?: readonly string[];
  onInspected?: (result: PdfIdentity) => void;
}

export function PdfBatchQualityDialog({ onClose, selectedPaperIds }: {
  onClose: () => void;
  selectedPaperIds?: readonly string[];
}) {
  const l = useLocaleText();
  const [papers, setPapers] = useState<LiteraturePaper[]>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    listAllLibraryPapers().then(items => { if (active) setPapers(items); })
      .catch(reason => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, [attempt]);
  return <Dialog open size="lg" labelledBy="batch-pdf-quality" onClose={onClose}>
    <div className="max-h-[80vh] space-y-3 overflow-auto p-4">
      <header className="flex items-center justify-between gap-2">
        <h2 id="batch-pdf-quality">{l('PDF 批量校验', 'Batch PDF check')}</h2>
        <Button size="sm" onClick={onClose}>{l('关闭', 'Close')}</Button>
      </header>
      {error ? <div role="alert">{error} <Button size="sm" onClick={() => setAttempt(n => n + 1)}>{l('重试', 'Retry')}</Button></div>
        : papers?.length ? <PdfQualityPanel paper={papers[0]} bulkPapers={papers} selectedPaperIds={selectedPaperIds} />
        : <p role="status">{papers ? l('文库中没有文献', 'The library is empty') : l('正在读取文库…', 'Loading library…')}</p>}
    </div>
  </Dialog>;
}
interface Selection { paper: LiteraturePaper; request: AttachmentChangeCommitRequest | null; preview: AttachmentChangePreview; sourcePath: string }
type Task = { run: (active: () => boolean) => Promise<void>; paused: boolean };

export function PdfQualityPanel(props: Props) {
  return <QualitySession key={props.bulkPapers ? 'bulk' : props.paper.id} {...props} />;
}

function QualitySession({ paper, bulkPapers, selectedPaperIds, onInspected }: Props) {
  const l = useLocaleText();
  const [checkpoint] = useState(() => openCheckpoint(paper.id, bulkPapers ? 'bulk' : 'single', bulkPapers));
  const [saved, setSaved] = useState(checkpoint.initial);
  const [storageIssue, setStorageIssue] = useState(false);
  const [library, setLibrary] = useState<LiteraturePaper[]>(bulkPapers ?? []);
  const [selected, setSelected] = useState(() => new Set(selectedPaperIds ?? []));
  const [missing, setMissing] = useState(false);
  const [deep, setDeep] = useState(saved?.kind === 'inspection' ? saved.deep : true);
  const [items, setItems] = useState<PdfIdentity[]>([]);
  const [localOwner, setLocalOwner] = useState(paper);
  const [externalOwner, setExternalOwner] = useState(paper);
  const [candidates, setCandidates] = useState<PdfCandidate[]>([]);
  const [shown, setShown] = useState(20);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [externalSources, setExternalSources] = useState<Set<ExternalPdfSourceId>>(() => new Set(ALL_EXTERNAL_SOURCES));
  const [externalCandidates, setExternalCandidates] = useState<ExternalPdfCandidate[]>([]);
  const [externalErrors, setExternalErrors] = useState<ExternalSourceError[]>([]);
  const [externalQueried, setExternalQueried] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [ledger, setLedger] = useState<Record<string, BatchOutcomeEntry>>(() => saved?.outcomes ?? {});
  const [outcomeSummary, setOutcomeSummary] = useState<BatchOutcomeSummary | null>(() => (
    saved?.kind === 'inspection' && saved.outcomeSummary ? { ...saved.outcomeSummary } : null
  ));
  const [outcomes, setOutcomes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'running' | 'paused' | 'cancelled'>('idle');
  const task = useRef<Task | null>(null);
  const generation = useRef(0);
  useEffect(() => () => {
    generation.current++;
    task.current = null;
  }, []);
  const locked = busy || phase === 'running';
  function persist(plan: QualityPlan | null) {
    setStorageIssue(!checkpoint.save(plan));
    setSaved(plan ? { ...plan } : null);
  }

  function recordOutcome(paperId: string, status: BatchOutcomeStatus, code: string | null, detail?: string) {
    const entry: BatchOutcomeEntry = { paperId, status, code, updatedAt: Date.now() };
    setLedger(previous => trimRecentOutcomes({ ...previous, [paperId]: entry }, MAX_PERSISTED_OUTCOMES) ?? {});
    if (detail !== undefined) {
      setOutcomes(previous => ({ ...previous, [paperId]: detail }));
    }
    return entry;
  }

  function discard() {
    generation.current++;
    task.current = null;
    persist(null);
    setLedger({});
    setOutcomeSummary(null);
    setOutcomes({});
    setPhase('idle');
    setProgress('');
    setError('');
  }
  const visible = library.filter(p => {
    const primary = primaryPdf(p);
    return !missing || !primary?.storedPath || primary.missing;
  });
  const batch = visible.filter(p => selected.has(p.id));
  const notices: Record<string, string> = {
    unreadable: l('已跳过无法读取的文件', 'Skipped unreadable files'),
    denied: l('请重新授权目录', 'Select the folder again to grant access'),
    missing: l('文件已移动', 'Files moved'),
    changed: l('文件已变化', 'Files changed'),
    duplicate: l('已合并内容相同的候选', 'Identical candidates grouped'),
    'too-large': l('已跳过超过 96 MiB 的文件', 'Skipped files over 96 MiB'),
    truncated: l('已检查 10000 个目录项，请选择更小的目录', 'Reached 10,000 entries. Choose a smaller folder.'),
  };
  const sourceLabels: Record<ExternalPdfSourceId, string> = {
    doi: 'DOI',
    crossref: 'Crossref',
    core: 'CORE',
  };
  const externalErrorLabels: Record<ExternalSourceError['code'], string> = {
    'permission-denied': l('权限不足或需认证', 'Permission denied or authentication required'),
    'not-found': l('未找到匹配记录', 'No matching record found'),
    'service-error': l('外部服务暂时不可用或超时', 'External service unavailable or timed out'),
  };
  const ledgerStatusLabels: Record<BatchOutcomeStatus, string> = {
    success: l('成功', 'Success'),
    conflict: l('冲突', 'Conflict'),
    skipped: l('已跳过', 'Skipped'),
    failed: l('失败', 'Failed'),
  };
  const evidenceFields: Record<string, string> = {
    doi: 'DOI',
    title: l('题名', 'Title'),
    author: l('作者', 'Author'),
    year: l('年份', 'Year'),
    pages: l('页数', 'Pages'),
  };

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function resume(job: Task) {
    const run = ++generation.current;
    const active = () => task.current === job && generation.current === run;
    task.current = job;
    job.paused = false;
    setPhase('running');
    setError('');
    try {
      await job.run(active);
      if (!active()) return;
      if (job.paused) setPhase('paused');
      else {
        task.current = null;
        setPhase('idle');
      }
    } catch (err) {
      if (!active()) return;
      setError(String(err));
      setPhase('paused');
    }
  }

  async function verifyPlan(current: ReturnType<typeof paperVersion>) {
    const latest = await getLibraryPaper(current.id);
    if (!latest || latest.updatedAt !== current.updatedAt || latest.sourceRevision !== current.sourceRevision ||
      latest.primaryAttachmentId !== current.primaryAttachmentId) {
      throw Error(l('文献已变化，请重新选择并检查', 'Paper changed. Select it again and restart.'));
    }
    return latest;
  }

  function check(papers: LiteraturePaper[], plan: InspectionPlan = {
    kind: 'inspection',
    deep,
    papers: papers.map(paperVersion),
    completed: [],
    completedPaperIds: [],
    outcomes: {},
    outcomeSummary: createEmptyOutcomeSummary(),
  }) {
    let activeOutcomes: Record<string, BatchOutcomeEntry> = trimRecentOutcomes(plan.outcomes, MAX_PERSISTED_OUTCOMES) ?? {};
    plan.outcomes = Object.keys(activeOutcomes).length > 0 ? activeOutcomes : undefined;
    setSelection(null);
    setCandidates([]);
    setWarnings([]);
    setExternalCandidates([]);
    setExternalErrors([]);
    setExternalQueried(false);
    const indexByPaperId = new Map(papers.map((item, idx) => [item.id, idx]));
    const completedSummaryByPaperId = new Map<string, InspectionSummary>();
    const completedByPaperId = new Map<string, PdfIdentity>();
    const completedIdsSet = new Set<string>();
    const previousStatusByPaperId = new Map<string, BatchOutcomeStatus>();
    plan.completed.forEach((summary, index) => {
      const targetId = summary.paperId ?? papers[index]?.id;
      if (!targetId || !indexByPaperId.has(targetId) || completedByPaperId.has(targetId)) {
        return;
      }
      const targetPaper = papers[indexByPaperId.get(targetId)!];
      completedIdsSet.add(targetId);
      previousStatusByPaperId.set(targetId, outcomeStatusForInspectionStatus(summary.status));
      completedSummaryByPaperId.set(targetId, { ...summary, paperId: targetId });
      completedByPaperId.set(targetId, {
        status: summary.status,
        reason: summary.reason ?? null,
        pageCount: summary.pageCount,
        paperId: targetId,
        attachmentId: null,
        fileName: primaryPdf(targetPaper)?.fileName ?? '',
        evidence: [],
        title: null,
        doi: null,
        contentHash: null,
      });
    });
    for (const id of plan.completedPaperIds ?? []) {
      if (indexByPaperId.has(id)) {
        completedIdsSet.add(id);
      }
    }
    for (const [id, entry] of Object.entries(activeOutcomes)) {
      if (indexByPaperId.has(id)) {
        previousStatusByPaperId.set(id, entry.status);
      }
    }

    let runningOutcomeSummary: BatchOutcomeSummary = plan.outcomeSummary
      ? { ...plan.outcomeSummary }
      : createEmptyOutcomeSummary();
    if (!plan.outcomeSummary) {
      for (const status of previousStatusByPaperId.values()) {
        runningOutcomeSummary = applyOutcomeSummaryUpdate(runningOutcomeSummary, undefined, status);
      }
    }
    plan.outcomeSummary = { ...runningOutcomeSummary };

    const buildOrderedItems = (): PdfIdentity[] => {
      const ordered: PdfIdentity[] = [];
      for (const item of papers) {
        const identity = completedByPaperId.get(item.id);
        if (identity) ordered.push(identity);
      }
      return ordered;
    };

    const syncPlanCompleted = (): number => {
      const orderedSummaries: InspectionSummary[] = [];
      const orderedIds: string[] = [];
      for (const item of papers) {
        const summary = completedSummaryByPaperId.get(item.id);
        if (summary) {
          orderedSummaries.push(summary);
          orderedIds.push(item.id);
        } else if (completedIdsSet.has(item.id)) {
          orderedIds.push(item.id);
        }
      }
      plan.completed = orderedSummaries;
      plan.completedPaperIds = orderedIds;
      return orderedIds.length;
    };

    const initialCompletedCount = syncPlanCompleted();
    setProgress(initialCompletedCount + ' / ' + papers.length);
    setDeep(plan.deep);
    setSelected(new Set(papers.map(item => item.id)));
    setLedger({ ...activeOutcomes });
    setOutcomeSummary({ ...runningOutcomeSummary });
    if (initialCompletedCount === 0) persist(plan);
    setItems(buildOrderedItems());

    const job: Task = { paused: false, async run(active) {
      const pending = papers.filter((item) => !completedIdsSet.has(item.id));
      if (pending.length === 0) {
        persist(null);
        job.paused = false;
        return;
      }

      let nextIndex = 0;
      let firstError: unknown = null;
      const workerCount = Math.min(PDF_QUALITY_BATCH_CONCURRENCY, pending.length);

      const runWorker = async () => {
        while (!job.paused && active() && firstError === null) {
          const current = pending[nextIndex];
          if (!current) break;
          nextIndex += 1;

          try {
            await verifyPlan(current);
            if (!active()) return;
            const result = await inspectPdfIdentity({ paperIds: [current.id], depth: plan.deep ? 'deep' : 'quick' });
            if (!active()) return;
            const item = result.items[0];
            if (item?.paperId !== current.id) throw Error(l('检查结果与文献不符', 'Unexpected paper in inspection result'));

            completedIdsSet.add(current.id);
            completedSummaryByPaperId.set(current.id, {
              paperId: current.id,
              status: item.status,
              reason: item.reason ?? null,
              pageCount: item.pageCount,
            });
            completedByPaperId.set(current.id, item);

            const status = outcomeStatusForIdentity(item);
            const previousStatus = previousStatusByPaperId.get(current.id);
            runningOutcomeSummary = applyOutcomeSummaryUpdate(runningOutcomeSummary, previousStatus, status);
            previousStatusByPaperId.set(current.id, status);

            const entry: BatchOutcomeEntry = {
              paperId: current.id,
              status,
              code: item.reason ?? item.status,
              updatedAt: Date.now(),
            };
            activeOutcomes[current.id] = entry;
            const trimmedOutcomes = trimRecentOutcomes(activeOutcomes, MAX_PERSISTED_OUTCOMES);
            activeOutcomes = trimmedOutcomes ? { ...trimmedOutcomes } : {};
            plan.outcomes = trimmedOutcomes;
            plan.outcomeSummary = { ...runningOutcomeSummary };
            setLedger({ ...activeOutcomes });
            setOutcomeSummary({ ...runningOutcomeSummary });
            setItems(buildOrderedItems());
            recordPdfReview(current, item);
            onInspected?.(item);
            if (bulkPapers && item.pageCount && item.pageCount !== primaryPdf(current)?.pageCount) {
              const refreshed = await getLibraryPaper(current.id);
              if (!active()) return;
              if (refreshed) emitNativePaperUpdated(refreshed);
            }
            const completedCount = syncPlanCompleted();
            setProgress(completedCount + ' / ' + papers.length);
            persist(completedCount === papers.length ? null : plan);
            if (completedCount === papers.length) job.paused = false;
          } catch (err) {
            if (firstError === null) {
              firstError = err;
            }
            return;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      if (!active()) return;
      if (firstError !== null) {
        throw firstError;
      }
    } };
    void resume(job);
  }

  async function restore(plan: QualityPlan) {
    const run = ++generation.current;
    if (plan.outcomes) {
      setLedger({ ...plan.outcomes });
    }
    if (plan.kind === 'inspection') {
      setOutcomeSummary(plan.outcomeSummary ? { ...plan.outcomeSummary } : null);
    }
    if (plan.kind === 'search') {
      const current = await verifyPlan(plan.paper);
      if (run === generation.current) await search(plan.source, current, plan);
      return;
    }
    const papers: LiteraturePaper[] = [];
    for (const version of plan.papers) {
      papers.push(await verifyPlan(version));
      if (run !== generation.current) return;
    }
    setLibrary(bulkPapers ?? papers);
    setMissing(false);
    check(papers, plan);
  }

  async function search(source: PdfQualitySource, current: LiteraturePaper, savedSearch?: SearchPlan) {
    const run = generation.current;
    const directory = await selectPdfSearchDirectory(source === 'zotero' ? l('选择 Zotero storage 目录', 'Choose Zotero storage') : l('选择 PDF 目录', 'Choose PDF folder'));
    if (!directory) return;
    const directoryHash = await fingerprint(directory);
    if (run !== generation.current) return;
    if (savedSearch && savedSearch.directoryHash !== directoryHash) {
      throw Error(l('请选择原搜索目录', 'Choose the original search folder.'));
    }
    const plan: SearchPlan = savedSearch ?? {
      kind: 'search',
      paper: paperVersion(current),
      source,
      directoryHash,
      pages: [],
      cursor: 0,
      total: 0,
      outcomes: Object.keys(ledger).length > 0 ? { ...ledger } : undefined,
    };
    if (!savedSearch) persist(plan);
    setLocalOwner(current);
    setSelection(null);
    setCandidates([]);
    setShown(20);
    setWarnings([]);
    setProgress(savedSearch ? l('正在核对已搜索的文件…', 'Verifying previous files…') : l('搜索中…', 'Searching…'));
    const found = new Map<string, PdfCandidate>();
    const issues = new Set<string>();
    let cursor = 0;
    const job: Task = { paused: false, async run(active) {
      await verifyPlan(current);
      if (!active()) return;
      while (!job.paused && cursor >= 0) {
        const result = await findPdfCandidates({ paperId: current.id, directory, source, cursor, limit: 10 });
        const hash = await pageFingerprint(result);
        if (!active()) return;
        if (cursor === 0 && result.directoryFingerprint) {
          if (plan.directoryFingerprint && plan.directoryFingerprint !== result.directoryFingerprint) {
            throw Error(l('目录内容已变化，请重新搜索', 'Folder contents changed. Start a new search.'));
          }
          plan.directoryFingerprint = result.directoryFingerprint;
        }
        if (cursor < plan.cursor && plan.pages[cursor / 10] !== hash) {
          throw Error(l('目录内容已变化，请重新搜索', 'Folder contents changed. Start a new search.'));
        }
        if (cursor === plan.cursor && result.nextCursor !== null) {
          plan.pages.push(hash);
          plan.cursor = result.nextCursor;
          plan.total = result.total;
          persist(plan);
        }
        for (const warning of result.warnings) issues.add(warning);
        for (const file of result.candidates) {
          const key = file.contentHash || file.sourcePath;
          if (found.has(key)) issues.add('duplicate');
          else found.set(key, file);
        }
        setCandidates([...found.values()].sort((a, b) => Number(b.status === 'consistent') - Number(a.status === 'consistent')));
        setWarnings([...issues]);
        setProgress((result.nextCursor ?? result.total) + ' / ' + result.total);
        cursor = result.nextCursor ?? -1;
        if (cursor < 0) {
          persist(null);
          job.paused = false;
        }
      }
    } };
    void resume(job);
  }

  async function queryExternal(current: LiteraturePaper) {
    const selectedSources = ALL_EXTERNAL_SOURCES.filter(source => externalSources.has(source));
    if (!selectedSources.length) {
      throw Error(l('请至少勾选一个外部来源', 'Select at least one external source.'));
    }
    const doi = normalizeDoi(current.doi ?? '');
    const title = current.title?.trim() || null;
    if (!doi && !title) {
      throw Error(l('缺少公开 DOI 或题名，无法查询外部候选', 'A public DOI or title is required to query external sources.'));
    }
    setExternalOwner(current);
    setExternalQueried(false);
    setExternalCandidates([]);
    setExternalErrors([]);
    const result = await queryExternalPdfCandidates({
      paperId: current.id,
      doi: doi || null,
      title,
      sources: selectedSources,
    });
    setExternalCandidates(result.candidates);
    setExternalErrors(result.errors);
    setExternalQueried(true);
  }

  async function previewCandidate(file: PdfCandidate) {
    setSelection(null);
    task.current = null;
    setPhase('idle');
    if (file.paperId !== localOwner.id) throw Error(l('候选与文献不符，请重新搜索。', 'Candidate belongs to another paper. Search again.'));
    const latest = await verifyPlan(localOwner);
    const change = candidateChange(latest, file);
    const preview = await previewLibraryAttachmentChange(change);
    const request = confirmedChange(change, preview, latest.updatedAt);
    if (!preview.blockedReasons.length && (!request || !file.contentHash ||
      !preview.affectedFiles.some(f => f.contentHash === file.contentHash && f.storedPath === file.sourcePath))) {
      recordOutcome(latest.id, 'conflict', 'changed');
      throw Error(l('文件或文献已变化，请重新搜索', 'File or paper changed. Search again.'));
    }
    if (preview.blockedReasons.length > 0) {
      recordOutcome(latest.id, 'conflict', 'blocked');
    }
    setSelection({ paper: latest, preview, request, sourcePath: file.sourcePath });
  }

  async function confirm(choice: Selection) {
    if (!choice.request) return;
    try {
      const result = await commitLibraryAttachmentChange(choice.request);
      const message = [l('已完成', 'Completed'), indexStatusLabel(result.indexStatus, l), l('待复核', 'Review') + ' ' + (result.reviewCount ?? '—'), ...result.warnings].join(' · ');
      recordOutcome(choice.paper.id, 'success', 'committed', message);
      setSelection(null);
      setCandidates([]);
      setItems(previous => previous.filter(item => item.paperId !== choice.paper.id));
    } catch (err) {
      recordOutcome(choice.paper.id, 'failed', 'commit-failed', String(err));
      throw err;
    }
    const updated = await getLibraryPaper(choice.paper.id);
    if (updated) {
      setLibrary(previous => previous.map(p => p.id === updated.id ? updated : p));
      emitNativePaperUpdated(updated);
    }
  }

  function sources(current: LiteraturePaper) {
    const doi = normalizeDoi(current.doi ?? '');
    const links = doi && !/[?#\\]/.test(doi) ? [
      [l('DOI / 出版社', 'DOI / publisher'), 'https://doi.org/' + doi.split('/').map(encodeURIComponent).join('/')],
      ['Crossref', 'https://search.crossref.org/?q=' + encodeURIComponent(doi)],
      [l('CORE 开放仓储', 'CORE repositories'), 'https://core.ac.uk/search?q=' + encodeURIComponent(doi)],
    ] : [];
    const hasPublicId = Boolean(doi || current.title?.trim());
    return <div className={row} role="group" aria-label={l('查找候选', 'Find candidates') + ' · ' + current.title}>
      <Button size="sm" type="button" disabled={locked} onClick={() => void perform(() => search('local', current))}>{l('本地目录', 'Local folder')}</Button>
      <Button size="sm" type="button" disabled={locked} onClick={() => void perform(() => search('zotero', current))}>{l('Zotero 存储目录', 'Zotero storage')}</Button>
      <div className="w-full space-y-1 rounded bg-[var(--pq-surface-1)] p-2">
        <div className={row}>
          <span>{l('外部候选来源', 'External sources')}:</span>
          {ALL_EXTERNAL_SOURCES.map(sourceId => (
            <label key={sourceId} className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                disabled={locked}
                checked={externalSources.has(sourceId)}
                onChange={e => {
                  const next = new Set(externalSources);
                  if (e.target.checked) next.add(sourceId);
                  else next.delete(sourceId);
                  setExternalSources(next);
                }}
              />
              {sourceLabels[sourceId]}
            </label>
          ))}
          <Button size="sm"
            type="button"
            disabled={locked || externalSources.size === 0 || !hasPublicId}
            onClick={() => void perform(() => queryExternal(current))}
          >
            {l('查询结构化候选', 'Query structured candidates')}
          </Button>
        </div>
        <p className="text-[var(--pq-text-muted)]">
          {l('仅向所选公开来源发送 DOI 或题名，不自动下载或替换。', 'Sends only public DOI or title to selected sources. Never auto-downloads or auto-replaces.')}
        </p>
      </div>
      {links.length > 0 && <details className="w-full">
        <summary>{l('用公开 DOI 在浏览器中查询', 'Look up public DOI in browser')} · {doi}</summary>
        {links.map(([label, url]) => <div key={url} className="my-1">
          <Button size="sm" type="button" disabled={busy} onClick={() => void perform(() => openExternalUrl(url))}>{label} ↗</Button>
          <p className="text-[var(--pq-text-muted)]">{url}</p>
        </div>)}
        <p>{l('取得授权 PDF 后，选择本地目录预览。', 'After saving an authorized PDF, choose its local folder to preview it.')}</p>
      </details>}
    </div>;
  }

  const paperById = new Map(library.map(p => [p.id, p]));
  const ledgerEntries = Object.values(ledger);
  const unledgeredOutcomes = Object.entries(outcomes).filter(([id]) => !ledger[id]);

  return <section className="space-y-2 break-words text-xs text-[var(--pq-text)] [overflow-wrap:anywhere]" aria-label={l('PDF 检查与补齐', 'PDF quality')}>
    {storageIssue && <p role="status">{l('断点保存失败，进度仅在当前面板可用。', 'Could not save progress. Resume in this panel only.')}</p>}
    {saved && phase !== 'running' && <div className={row}>
      {phase === 'idle' && <>
        <span>{saved.kind === 'inspection'
          ? l('上次检查', 'Previous check') + ' · ' + Math.max(saved.completedPaperIds?.length ?? 0, saved.completed.length) + ' / ' + saved.papers.length
          : l('上次搜索，请重新选择原目录', 'Previous search. Reselect the original folder') + ' · ' + saved.cursor + ' / ' + saved.total}</span>
        <Button size="sm" type="button" disabled={busy} onClick={() => void perform(() => restore(saved))}>{l('继续上次任务', 'Resume saved task')}</Button>
      </>}
      <Button size="sm" type="button" disabled={busy} onClick={discard}>{l('清除断点', 'Discard checkpoint')}</Button>
    </div>}
    <div className={row}>
      {!bulkPapers && <Button size="sm" disabled={locked} onClick={() => check([paper])}>{l('检查 PDF 与题录', 'Check PDF against metadata')}</Button>}
      <label><input type="checkbox" disabled={locked} checked={deep} onChange={e => setDeep(e.target.checked)} /> {l('抽查正文和末页', 'Sample body and last page')}</label>

    </div>
    {bulkPapers && <fieldset disabled={locked} className="space-y-2">
      <label><input type="checkbox" checked={missing} onChange={e => setMissing(e.target.checked)} /> {l('仅缺全文', 'Missing full text only')}</label>
      <div className="max-h-40 overflow-auto">{visible.map(p => <label key={p.id} className="block">
        <input type="checkbox" checked={selected.has(p.id)} onChange={e => {
          const next = new Set(selected);
          if (e.target.checked) next.add(p.id);
          else next.delete(p.id);
          setSelected(next);
        }} /> {p.title || p.id}
      </label>)}</div>
      <Button size="sm" type="button" onClick={() => setSelected(new Set(visible.map(p => p.id)))}>{l('全选', 'Select all')}</Button>
      <Button size="sm" type="button" disabled={!batch.length} onClick={() => check(batch)}>{l('检查所选', 'Check selected')} ({batch.length})</Button>
    </fieldset>}
    <div className={row}>
      <span role="status">{(bulkPapers || phase !== 'idle') && progress} {phase === 'cancelled' && l('已取消', 'Cancelled')}</span>
      {phase === 'running' && <Button size="sm" type="button" onClick={() => {
        if (task.current) task.current.paused = true;
      }}>{l('暂停', 'Pause')}</Button>}
      {(phase === 'paused' || phase === 'cancelled') && <Button size="sm" type="button" disabled={busy} onClick={() => task.current && void resume(task.current)}>{l('继续或重试', 'Resume or retry')}</Button>}
      {(phase === 'paused' || phase === 'running') && <Button size="sm" type="button" onClick={() => {
        generation.current++;
        setPhase('cancelled');
      }}>{l('取消', 'Cancel')}</Button>}
    </div>
    {error && <p role="alert" className="text-[var(--pq-danger)]">{error}</p>}
    {!bulkPapers && sources(paper)}
    <div className="max-h-64 space-y-3 overflow-auto">{items.map(item => {
      const current = paperById.get(item.paperId) ?? paper;
      return <article key={item.paperId}>
        <p>{current.title} · {item.fileName}</p>
        <Evidence item={item} />
        {bulkPapers && <details><summary>{l('查找候选', 'Find candidates')}</summary>{sources(current)}</details>}
      </article>;
    })}</div>
    {externalErrors.length > 0 && <div className="space-y-1" role="status">
      {externalErrors.map((errItem, index) => (
        <p key={`${errItem.source}-${index}`} className="text-[var(--pq-danger)]">
          {sourceLabels[errItem.source]} · {externalErrorLabels[errItem.code]}
          {errItem.statusCode ? ` (HTTP ${errItem.statusCode})` : ''}
        </p>
      ))}
    </div>}
    {externalQueried && externalCandidates.length === 0 && externalErrors.length === 0 && (
      <p role="status">{l('所选外部来源未返回候选记录。', 'Selected external sources returned no candidates.')}</p>
    )}
    {externalCandidates.length > 0 && <div className="max-h-72 space-y-2 overflow-auto rounded bg-[var(--pq-surface-1)] p-2">
      <strong>{l('结构化外部候选', 'Structured external candidates')} · {externalOwner.title}</strong>
      {externalCandidates.map((cand, index) => (
        <article key={`${cand.source}-${cand.publicUrl}-${index}`} className="space-y-1 border-b border-[var(--pq-border)] pb-2 last:border-b-0">
          <p>
            <strong>{sourceLabels[cand.source]}</strong> · {cand.versionDescription}
            {' · '}{cand.fileSize ? `${Math.ceil(cand.fileSize / 1024)} KiB` : l('大小未知', 'Size unknown')}
            {' · '}{cand.pageCount ? `${cand.pageCount} ${l('页', 'pages')}` : l('页数未知', 'Pages unknown')}
          </p>
          <p className="text-[var(--pq-text-muted)]">{cand.publicUrl}</p>
          {cand.conflicts.length > 0 && (
            <p className="text-[var(--pq-danger)]">
              <strong>{l('存在冲突', 'Conflicts')}:</strong> {cand.conflicts.map(f => evidenceFields[f] ?? f).join(' · ')}
            </p>
          )}
          {cand.evidence.length > 0 && (
            <ul>
              {cand.evidence.map((e, eIndex) => (
                <li key={eIndex}>
                  {e.conflict && <strong>{l('冲突', 'Conflict')} · </strong>}
                  {evidenceFields[e.field] ?? e.field} · {e.expected && e.expected !== e.actual ? `${e.expected} → ` : ''}{e.actual}
                </li>
              ))}
            </ul>
          )}
          <div className={row}>
            <Button size="sm" type="button" disabled={busy} onClick={() => void perform(() => openExternalUrl(cand.publicUrl))}>
              {l('打开公开链接', 'Open public link')} ↗
            </Button>
            <Button size="sm" type="button" disabled={locked} onClick={() => void perform(() => search('local', externalOwner))}>
              {l('选择本地已下载 PDF 预览', 'Choose saved local PDF to preview')}
            </Button>
          </div>
        </article>
      ))}
    </div>}
    {warnings.length > 0 && <p role="status">{warnings.map(w => notices[w] ?? w).join(' · ')}</p>}
    {candidates.length > 0 && <div className="max-h-72 space-y-3 overflow-auto">
      <strong>{localOwner.title} · {localOwner.doi}</strong>
      {candidates.slice(0, shown).map(file => <article key={file.sourcePath}>
        <p className="min-w-0 truncate" title={file.sourcePath}>{file.fileName}</p>
        <p>{file.source === 'zotero' ? 'Zotero' : l('本地', 'Local')} · {Math.ceil(file.fileSize / 1024)} KiB {file.version && versionLabel(file.version, l)}</p>
        <Evidence item={file} />
        <Button size="sm" type="button" disabled={locked} onClick={() => void perform(() => previewCandidate(file))}>
          {l('预览', 'Preview')}
        </Button>
      </article>)}
      {candidates.length > shown && <Button size="sm" type="button" onClick={() => setShown(shown + 20)}>{l('显示更多候选', 'Show more candidates')}</Button>}
    </div>}
    {selection && <div className="space-y-2 rounded bg-[var(--pq-surface-1)] p-2">
      <strong>{selection.paper.title} · {selection.preview.action === 'replace' ? l('替换并保留旧版本', 'Replace and keep previous version') : l('复制并添加原文', 'Copy and attach original')}</strong>
      <AttachmentImpact preview={selection.preview} current={primaryPdf(selection.paper)} candidate={selection.sourcePath} />
      <div className={row}>
        <Button size="sm" type="button" disabled={busy} onClick={() => {
          setSelection(null);
          recordOutcome(selection.paper.id, 'skipped', 'skipped', l('已跳过此候选', 'Candidate skipped'));
        }}>{l('跳过此候选', 'Skip candidate')}</Button>
        <Button size="sm" type="button" disabled={locked || !selection.request} onClick={() => void perform(() => confirm(selection))}>
          {l('确认', 'Confirm')} {selection.preview.action === 'replace' ? l('替换原文', 'replacement') : l('添加原文', 'attachment')}
        </Button>
      </div>
    </div>}
    {bulkPapers && outcomeSummary && outcomeSummary.total > ledgerEntries.length && (
      <p role="status">
        {l('累计统计', 'Total summary')} · {outcomeSummary.total}
        {outcomeSummary.success > 0 ? ` · ${ledgerStatusLabels.success} ${outcomeSummary.success}` : ''}
        {outcomeSummary.conflict > 0 ? ` · ${ledgerStatusLabels.conflict} ${outcomeSummary.conflict}` : ''}
        {outcomeSummary.skipped > 0 ? ` · ${ledgerStatusLabels.skipped} ${outcomeSummary.skipped}` : ''}
        {outcomeSummary.failed > 0 ? ` · ${ledgerStatusLabels.failed} ${outcomeSummary.failed}` : ''}
      </p>
    )}
    {bulkPapers && ledgerEntries.map(entry => {
      const title = paperById.get(entry.paperId)?.title ?? (entry.paperId === paper.id ? paper.title : entry.paperId);
      const detail = outcomes[entry.paperId];
      return <p role="status" key={entry.paperId}>
        {title} · {ledgerStatusLabels[entry.status]}{detail ? ` · ${detail}` : ''}
      </p>;
    })}
    {(bulkPapers ? unledgeredOutcomes : Object.entries(outcomes)).map(([id, message]) => <p role="status" key={id}>{paperById.get(id)?.title ?? paper.title} · {message}</p>)}
  </section>;
}
