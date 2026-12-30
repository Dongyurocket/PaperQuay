import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FilePlus2,
  FileText,
  FolderOpen,
  Loader2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import {
  OPEN_CITATION_IMPORT_MODAL_EVENT,
  applyCitationImportBatch,
  loadPendingCitationImports,
  matchImportedCitationsWithLibrary,
  mergeResolvedMetadataIntoCitationEntry,
  parseCitationImportText,
  savePendingCitationImports,
  type CitationImportPreferredFormat,
  type ParsedCitationEntry,
} from '../../../shared/citationImport.cjs';
export { OPEN_CITATION_IMPORT_MODAL_EVENT };
import type { LiteratureCategory, LiteraturePaper } from '../../../types/library';
import * as libraryService from '../../../services/library';
import { emitLibraryPapersImported, emitNativePaperUpdated } from '../libraryEvents';
import { lookupLiteratureMetadata } from '../../../services/metadata';
import { getFileNameFromPath } from '../../../utils/text';
import { Button, IconButton } from '../../../ui/button';
import { Dialog } from '../../../ui/dialog';
import { toast } from '../../../ui/toast';

export interface CitationImportModalProps {
  open: boolean;
  categories: LiteratureCategory[];
  defaultCategoryId?: string | null;
  demoMode?: boolean;
  existingPapersOverride?: LiteraturePaper[] | null;
  onClose: () => void;
  onImported: () => Promise<void> | void;
}

export default function CitationImportModal(props: CitationImportModalProps) {
  return props.open ? <CitationImportDraft {...props} /> : null;
}

function CitationImportDraft({
  open,
  categories,
  defaultCategoryId = null,
  demoMode = false,
  existingPapersOverride = null,
  onClose,
  onImported,
}: CitationImportModalProps) {
  const l = useLocaleText();
  const titleId = useId();
  const descId = useId();
  const formatSelectId = useId();
  const inputAreaId = useId();
  const enrichModeId = useId();
  const categorySelectId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [rawText, setRawText] = useState('');
  const [preferredFormat, setPreferredFormat] = useState<CitationImportPreferredFormat>('auto');
  const [enrichMode, setEnrichMode] = useState<'fill-missing' | 'overwrite'>('fill-missing');
  const [categoryChoice, setTargetCategoryId] = useState<string | null>(null);
  const [existingPapers, setExistingPapers] = useState<LiteraturePaper[]>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(!existingPapersOverride);
  const [libraryLoadFailed, setLibraryLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [resolvingDois, setResolvingDois] = useState(false);
  const [applying, setApplying] = useState(false);
  const [resolvedEntriesById, setResolvedEntriesById] = useState<Record<string, ParsedCitationEntry>>({});
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());
  const [attachedPdfPaths, setAttachedPdfPaths] = useState<Record<string, string>>({});
  const [pendingQueue, setPendingQueue] = useState<ParsedCitationEntry[]>([]);

  const userCategories = useMemo(
    () => categories.filter((category) => !category.isSystem),
    [categories],
  );

  const requestedCategory = categoryChoice ?? defaultCategoryId;
  const targetCategoryId = userCategories.some(category => category.id === requestedCategory)
    ? requestedCategory ?? '' : '';

  useEffect(() => {
    if (!open) return;
    setPendingQueue(loadPendingCitationImports());
    setLibraryLoadFailed(false);
    if (existingPapersOverride) {
      setLoadingLibrary(false);
      setExistingPapers(existingPapersOverride);
      return;
    }

    let cancelled = false;
    setLoadingLibrary(true);
    void libraryService.listAllLibraryPapers()
      .then((papers) => {
        if (!cancelled) setExistingPapers(papers);
      })
      .catch(() => {
        if (!cancelled) setLibraryLoadFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoadingLibrary(false);
      });
    return () => {
      cancelled = true;
    };
  }, [existingPapersOverride, open, loadAttempt]);

  const parsed = useMemo(
    () => parseCitationImportText(rawText, preferredFormat),
    [preferredFormat, rawText],
  );

  const hydratedEntries = useMemo(
    () => parsed.entries.map((entry) => resolvedEntriesById[entry.id] ?? entry),
    [parsed.entries, resolvedEntriesById],
  );

  const matches = useMemo(
    () => matchImportedCitationsWithLibrary(hydratedEntries, existingPapers),
    [existingPapers, hydratedEntries],
  );

  const selectedIds = useMemo(() => new Set(matches
    .filter(item => item.status !== 'duplicate-in-batch' && !excludedIds.has(item.entry.id))
    .map(item => item.entry.id)), [matches, excludedIds]);

  const stats = useMemo(() => {
    let matched = 0;
    let unmatched = 0;
    let duplicate = 0;
    let resolvableDois = 0;
    for (const item of matches) {
      if (item.status === 'matched') matched += 1;
      else if (item.status === 'duplicate-in-batch') duplicate += 1;
      else unmatched += 1;
      if (item.entry.doi && (item.entry.needsMetadataLookup || !item.entry.title || item.entry.authors.length === 0)) {
        resolvableDois += 1;
      }
    }
    return { matched, unmatched, duplicate, resolvableDois };
  }, [matches]);

  const revision = useRef(0);
  useEffect(() => () => { revision.current += 1; }, []);

  function resetEntries() {
    revision.current += 1;
    setExcludedIds(new Set());
    setResolvedEntriesById({});
    setAttachedPdfPaths({});
    setResolvingDois(false);
  }

  const handlePickFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const ticket = ++revision.current;
    setResolvingDois(false);
    try {
      const content = await file.text();
      if (ticket !== revision.current) return;
      setRawText(content);
      resetEntries();
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.bib')) setPreferredFormat('bibtex');
      else if (lower.endsWith('.ris')) setPreferredFormat('ris');
      else setPreferredFormat('auto');
      toast.info(l(`已载入文件：${file.name}`, `Loaded file: ${file.name}`));
    } catch {
      if (ticket === revision.current) toast.error(l('读取引文文件失败', 'Failed to read citation file'));
    }
  };

  const handleResolveDois = async () => {
    if (resolvingDois || applying) return;
    const targets = hydratedEntries.filter(
      (entry) => Boolean(entry.doi) && (entry.needsMetadataLookup || !entry.title || entry.authors.length === 0),
    );
    if (targets.length === 0) return;

    const ticket = revision.current;
    setResolvingDois(true);
    let resolvedCount = 0;
    try {
      const nextMap: Record<string, ParsedCitationEntry> = { ...resolvedEntriesById };
      for (const entry of targets) {
        const result = await lookupLiteratureMetadata({ doi: entry.doi }).catch(() => null);
        if (ticket !== revision.current) return;
        if (result) {
          nextMap[entry.id] = mergeResolvedMetadataIntoCitationEntry(entry, result);
          resolvedCount += 1;
        }
      }
      setResolvedEntriesById(nextMap);
      const message = l(`已解析 ${resolvedCount}/${targets.length} 条 DOI 元数据`,
        `Resolved metadata for ${resolvedCount}/${targets.length} DOIs`);
      if (resolvedCount > 0) toast.success(message);
      else toast.error(message);
    } finally {
      if (ticket === revision.current) setResolvingDois(false);
    }
  };

  const handleAttachPdfForEntry = async (entryId: string) => {
    if (demoMode) {
      toast.info(l('演示模式下不可导入本地 PDF。', 'Importing local PDFs is disabled in demo mode.'));
      return;
    }
    const ticket = revision.current;
    try {
      const paths = await libraryService.selectLibraryPdfFiles();
      const first = paths[0];
      if (!first || ticket !== revision.current) return;
      setAttachedPdfPaths((current) => ({ ...current, [entryId]: first }));
      setExcludedIds(current => {
        const next = new Set(current);
        next.delete(entryId);
        return next;
      });
    } catch (error) {
      if (ticket === revision.current) toast.error(error instanceof Error ? error.message : l('选择 PDF 失败', 'Failed to pick PDF'));
    }
  };

  const toggleSelectEntry = (entryId: string) => {
    setExcludedIds((current) => {
      const next = new Set(current);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  };

  const handleApplySelected = async () => {
    if (applying || loadingLibrary || libraryLoadFailed || resolvingDois || selectedIds.size === 0) return;
    if (demoMode) {
      toast.info(l('演示模式下不修改真实文献库。', 'Demo mode does not modify the library.'));
      return;
    }

    setApplying(true);
    try {
      const updatedPapersById = new Map<string, LiteraturePaper>();
      const importedPaperIds: string[] = [];

      const summary = await applyCitationImportBatch({
        matches,
        selectedEntryIds: selectedIds,
        enrichMode,
        targetCategoryId: targetCategoryId || null,
        attachedPdfPathsByEntryId: attachedPdfPaths,
        updatePaper: async (request: Parameters<typeof libraryService.updateLibraryPaper>[0]) => {
          const updated = await libraryService.updateLibraryPaper(request);
          if (updated?.id) {
            updatedPapersById.set(updated.id, updated);
          }
          return updated;
        },
        assignPaperToCategory: async (
          request: Parameters<typeof libraryService.assignPaperToLibraryCategory>[0],
        ) => {
          const updated = await libraryService.assignPaperToLibraryCategory(request);
          if (updated?.id) {
            updatedPapersById.set(updated.id, updated);
          }
          return updated;
        },
        importPdfs: async (request: Parameters<typeof libraryService.importPdfsToLibrary>[0]) => {
          const results = await libraryService.importPdfsToLibrary(request);
          for (const item of results) {
            if (item.status === 'imported' && item.paper?.id) {
              importedPaperIds.push(item.paper.id);
            }
          }
          return results;
        },
      });

      for (const updatedPaper of updatedPapersById.values()) {
        emitNativePaperUpdated(updatedPaper);
      }
      if (importedPaperIds.length > 0) {
        emitLibraryPapersImported({
          paperIds: importedPaperIds,
          source: 'local',
        });
      }

      let queuedCount = 0;
      if (summary.queuedEntries.length > 0) {
        const existingDois = new Set(
          pendingQueue.map((item) => item.doi?.toLowerCase()).filter(Boolean),
        );
        const existingTitles = new Set(
          pendingQueue.map((item) => item.title.trim().toLowerCase()).filter(Boolean),
        );
        const merged = [
          ...pendingQueue,
          ...summary.queuedEntries.filter((entry) => {
            const doiKey = entry.doi?.toLowerCase();
            const titleKey = entry.title.trim().toLowerCase();
            if (doiKey && existingDois.has(doiKey)) return false;
            if (titleKey && existingTitles.has(titleKey)) return false;
            if (doiKey) existingDois.add(doiKey);
            if (titleKey) existingTitles.add(titleKey);
            return true;
          }),
        ];
        queuedCount = merged.length - pendingQueue.length;
        if (queuedCount > 0) {
          savePendingCitationImports(merged);
          setPendingQueue(merged);
        }
      }

      if (summary.enrichedCount > 0 || summary.importedWithPdfCount > 0) {
        await onImported();
      }

      const parts: string[] = [];
      if (summary.enrichedCount > 0) {
        parts.push(l(`补全 ${summary.enrichedCount} 篇已有文献`, `enriched ${summary.enrichedCount} matched`));
      }
      if (summary.importedWithPdfCount > 0) {
        parts.push(l(`关联 PDF 导入 ${summary.importedWithPdfCount} 篇`, `imported ${summary.importedWithPdfCount} with PDF`));
      }
      if (queuedCount > 0) {
        parts.push(l(`暂存 ${queuedCount} 条未收录元数据`, `saved ${queuedCount} unmatched metadata records`));
      }
      if (summary.unchangedCount > 0 && parts.length === 0) {
        parts.push(l(`${summary.unchangedCount} 篇已是最新，无需更新`, `${summary.unchangedCount} already up to date`));
      }
      if (summary.failures.length > 0) {
        parts.push(l(`失败 ${summary.failures.length} 条`, `${summary.failures.length} failed`));
      }

      const message = parts.length > 0
        ? parts.join(l('，', ', '))
        : l('未执行任何更改', 'No changes applied');
      if (summary.failures.length > 0) {
        toast.error(message);
      } else if (summary.enrichedCount > 0 || summary.importedWithPdfCount > 0 || queuedCount > 0) {
        toast.success(message);
      } else {
        toast.info(message);
      }

      if (summary.failures.length === 0 && (summary.enrichedCount > 0 || summary.importedWithPdfCount > 0)) {
        onClose();
      }
    } finally {
      setApplying(false);
    }
  };

  const handleClearPendingQueue = () => {
    savePendingCitationImports([]);
    setPendingQueue([]);
    toast.info(l('已清空暂存的未收录元数据列表', 'Cleared saved unmatched metadata records'));
  };

  const formatLabel = parsed.format === 'bibtex'
    ? 'BibTeX'
    : parsed.format === 'ris'
      ? 'RIS'
      : parsed.format === 'doi-list'
        ? l('DOI 列表', 'DOI List')
        : l('未识别', 'Unrecognized');

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!applying) onClose();
      }}
      dismissOnBackdrop={!applying}
      size="xl"
      labelledBy={titleId}
      describedBy={descId}
    >
      <div className="flex max-h-[88vh] flex-col">
        <header className="flex items-start justify-between gap-3 border-b border-[var(--pq-border)] px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-[var(--pq-text)]">
              {l('导入 BibTeX / RIS / DOI 列表', 'Import BibTeX / RIS / DOI List')}
            </h2>
            <p id={descId} className="mt-1 text-xs text-[var(--pq-text-muted)]">
              {l(
                '粘贴或载入 .bib / .ris / DOI 列表，自动按规范化 DOI 与标题匹配现有文献以补全元数据，或为未收录条目关联本地 PDF 导入。',
                'Paste or load .bib / .ris / DOI lists to match existing library papers by normalized DOI or title, enrich metadata, or attach PDFs to import new entries.',
              )}
            </p>
          </div>
          <IconButton
            onClick={onClose}
            disabled={applying}
            aria-label={l('关闭引文导入窗口', 'Close citation import dialog')}
          >
            <X className="h-4 w-4" strokeWidth={1.9} />
          </IconButton>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={formatSelectId} className="text-xs font-medium text-[var(--pq-text)]">
              {l('输入格式', 'Input format')}
            </label>
            <select
              id={formatSelectId}
              value={preferredFormat}
              onChange={(event) => {
                setPreferredFormat(event.target.value as CitationImportPreferredFormat);
                resetEntries();
              }}
              className="pq-input h-[var(--pq-control-sm)] px-2 text-xs"
            >
              <option value="auto">{l('自动识别', 'Auto-detect')}</option>
              <option value="bibtex">BibTeX (.bib)</option>
              <option value="ris">RIS (.ris)</option>
              <option value="doi-list">{l('DOI 列表', 'DOI List')}</option>
            </select>

            <input
              ref={fileInputRef}
              type="file"
              accept=".bib,.ris,.txt,text/plain"
              aria-label={l('选择引文文件', 'Choose citation file')}
              className="sr-only"
              onChange={(event) => void handlePickFile(event)}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={applying}
              onClick={() => fileInputRef.current?.click()}
            >
              <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{l('选择 .bib / .ris / .txt 文件…', 'Open .bib / .ris / .txt…')}</span>
            </Button>

            {rawText ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={applying}
                onClick={() => {
                  setRawText('');
                  resetEntries();
                }}
              >
                {l('清空输入', 'Clear')}
              </Button>
            ) : null}

            {stats.resolvableDois > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={resolvingDois || applying}
                onClick={() => void handleResolveDois()}
              >
                {resolvingDois
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  : <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                <span>
                  {l(
                    `联网解析 DOI 元数据 (${stats.resolvableDois})`,
                    `Resolve DOI Metadata (${stats.resolvableDois})`,
                  )}
                </span>
              </Button>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <label htmlFor={inputAreaId} className="block text-xs font-medium text-[var(--pq-text)]">
              {l('粘贴 BibTeX、RIS 或每行/逗号分隔的 DOI', 'Paste BibTeX, RIS, or newline/comma-separated DOIs')}
            </label>
            <textarea
              id={inputAreaId}
              data-citation-import-input
              rows={6}
              value={rawText}
              onChange={(event) => {
                setRawText(event.target.value);
                resetEntries();
              }}
              placeholder={l(
                '示例：\n@article{chen2026electric, title={...}, author={Chen, Xue}, year={2026}, doi={10.1234/vtol}}\n或每行一个 DOI：10.1000/xyz123',
                'Example:\n@article{chen2026electric, title={...}, author={Chen, Xue}, year={2026}, doi={10.1234/vtol}}\nor DOIs: 10.1000/xyz123, https://doi.org/10.1000/abc',
              )}
              className="pq-input w-full resize-y p-3 font-mono text-xs leading-5 text-[var(--pq-text)]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-subtle)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-3 text-[var(--pq-text-muted)]">
              <span>
                {l(`识别格式：${formatLabel}`, `Detected: ${formatLabel}`)}
              </span>
              <span>
                {l(`解析 ${matches.length} 条`, `Parsed ${matches.length}`)}
              </span>
              <span className="text-[var(--pq-accent)]">
                {l(`已匹配文库 ${stats.matched}`, `Matched ${stats.matched}`)}
              </span>
              <span>
                {l(`未收录 ${stats.unmatched}`, `New ${stats.unmatched}`)}
              </span>
              {stats.duplicate > 0 ? (
                <span className="text-[var(--pq-warning)]">
                  {l(`批次重复 ${stats.duplicate}`, `Duplicates ${stats.duplicate}`)}
                </span>
              ) : null}
              {loadingLibrary ? (
                <span className="inline-flex items-center gap-1">
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                  {l('比对文库中…', 'Matching library…')}
                </span>
              ) : null}
              {libraryLoadFailed && <>
                <span role="alert">{l('无法载入文库进行比对。', 'Could not load the library to match citations.')}</span>
                <Button size="sm" onClick={() => setLoadAttempt(attempt => attempt + 1)}>{l('重试', 'Retry')}</Button>
              </>}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={enrichModeId} className="text-[var(--pq-text)]">
                {l('已匹配策略', 'Match strategy')}
              </label>
              <select
                id={enrichModeId}
                value={enrichMode}
                onChange={(event) => setEnrichMode(event.target.value === 'overwrite' ? 'overwrite' : 'fill-missing')}
                className="pq-input h-[var(--pq-control-sm)] px-2 text-xs"
              >
                <option value="fill-missing">{l('仅补全缺失字段', 'Fill missing fields only')}</option>
                <option value="overwrite">{l('覆盖已有元数据', 'Overwrite existing fields')}</option>
              </select>

              <label htmlFor={categorySelectId} className="text-[var(--pq-text)]">
                {l('目标分类', 'Category')}
              </label>
              <select
                id={categorySelectId}
                value={targetCategoryId}
                onChange={(event) => setTargetCategoryId(event.target.value)}
                className="pq-input h-[var(--pq-control-sm)] max-w-[160px] px-2 text-xs"
              >
                <option value="">{l('不指定分类', 'No category')}</option>
                {userCategories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {parsed.errors.length > 0 ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-warning)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs text-[var(--pq-warning)]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <div className="space-y-0.5">
                {parsed.errors.slice(0, 4).map((item) => (
                  <div key={item}>{item}</div>
                ))}
              </div>
            </div>
          ) : null}

          {matches.length > 0 ? (
            <div
              data-citation-import-preview-list
              className="divide-y divide-[var(--pq-border-subtle)] rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)]"
            >
              {matches.map((item) => {
                const checked = selectedIds.has(item.entry.id);
                const disabled = item.status === 'duplicate-in-batch';
                const attachedPdf = attachedPdfPaths[item.entry.id];
                const authorSummary = item.entry.authors.slice(0, 3).map((a) => a.name).join(', ');
                const metaParts = [
                  authorSummary,
                  item.entry.year,
                  item.entry.publication,
                  item.entry.doi ? `DOI: ${item.entry.doi}` : '',
                ].filter(Boolean);

                return (
                  <div
                    key={item.entry.id}
                    data-citation-import-row={item.entry.id}
                    data-citation-match-status={item.status}
                    className="flex items-start gap-3 px-3 py-2.5 text-xs"
                  >
                    <input
                      type="checkbox"
                      aria-label={l(
                        `选择条目：${item.entry.title || item.entry.doi || item.entry.id}`,
                        `Select entry: ${item.entry.title || item.entry.doi || item.entry.id}`,
                      )}
                      checked={checked}
                      disabled={disabled}
                      onChange={() => toggleSelectEntry(item.entry.id)}
                      className="mt-1 shrink-0"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--pq-text)]">
                          {item.entry.title || item.entry.doi || l('无标题条目', 'Untitled entry')}
                        </span>
                        {item.status === 'matched' ? (
                          <span className="inline-flex items-center gap-1 rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-accent)]">
                            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                            {item.matchReason === 'doi'
                              ? l('已匹配 · DOI', 'Matched · DOI')
                              : l('已匹配 · 标题', 'Matched · Title')}
                          </span>
                        ) : item.status === 'duplicate-in-batch' ? (
                          <span className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-warning)] bg-[var(--pq-warning-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]">
                            {l('批次重复', 'Batch duplicate')}
                          </span>
                        ) : (
                          <span className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)]">
                            {l('文库未收录', 'Not in library')}
                          </span>
                        )}
                      </div>

                      {metaParts.length > 0 ? (
                        <div className="truncate text-[var(--pq-text-muted)]">
                          {metaParts.join(' · ')}
                        </div>
                      ) : null}

                      {item.status === 'matched' && item.matchedPaper ? (
                        <div className="text-[11px] text-[var(--pq-text-faint)]">
                          {l(
                            `匹配文献：${item.matchedPaper.title}（可补全 ${item.fillableFields.length} 项空字段）`,
                            `Matched paper: ${item.matchedPaper.title} (${item.fillableFields.length} empty fields fillable)`,
                          )}
                        </div>
                      ) : null}

                      {item.status === 'new' ? (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={applying || demoMode}
                            onClick={() => void handleAttachPdfForEntry(item.entry.id)}
                          >
                            <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {attachedPdf
                                ? l(`已关联：${getFileNameFromPath(attachedPdf)}`, `PDF: ${getFileNameFromPath(attachedPdf)}`)
                                : l('关联本地 PDF…', 'Attach Local PDF…')}
                            </span>
                          </Button>
                          {!attachedPdf ? (
                            <span className="text-[11px] text-[var(--pq-text-faint)]">
                              {l(
                                '不关联 PDF 时将保存为待关联元数据记录',
                                'Without a PDF, saved to the pending metadata list',
                              )}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          {pendingQueue.length > 0 ? (
            <section
              aria-label={l('暂存的未收录元数据', 'Saved unmatched metadata records')}
              className="rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold text-[var(--pq-text)]">
                  <FileText className="h-3.5 w-3.5 text-[var(--pq-accent)]" aria-hidden="true" />
                  <span>
                    {l(
                      `待关联 PDF 的元数据清单（${pendingQueue.length} 条）`,
                      `Pending Metadata Queue (${pendingQueue.length})`,
                    )}
                  </span>
                </div>
                <Button size="sm" variant="ghost" onClick={handleClearPendingQueue}>
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{l('清空清单', 'Clear Queue')}</span>
                </Button>
              </div>
              <ul className="mt-2 max-h-28 space-y-1 overflow-y-auto text-[var(--pq-text-muted)]">
                {pendingQueue.slice(0, 8).map((entry) => (
                  <li key={`${entry.id}-${entry.doi ?? entry.title}`} className="truncate">
                    · {entry.title || entry.doi}{entry.year ? ` (${entry.year})` : ''}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pq-border)] px-5 py-3">
          <div className="text-xs text-[var(--pq-text-muted)]">
            {l(`已勾选 ${selectedIds.size} 条`, `${selectedIds.size} selected`)}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" disabled={applying} onClick={onClose}>
              {l('取消', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={applying || loadingLibrary || libraryLoadFailed || resolvingDois || selectedIds.size === 0 || demoMode}
              onClick={() => void handleApplySelected()}
            >
              {applying ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
              <span>{l(`应用所选（${selectedIds.size}）`, `Apply Selected (${selectedIds.size})`)}</span>
            </Button>
          </div>
        </footer>
      </div>
    </Dialog>
  );
}
