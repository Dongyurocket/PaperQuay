import { useEffect, useId, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  FileText,
  FolderOpen,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { LiteratureCategory, LiteraturePaper } from '../../../types/library';
import { copyTextToClipboard } from '../../../utils/clipboard';
import {
  formatBibtex,
  formatCitations,
  type BibDialect,
  type CitationFormat,
} from '../../../shared/citationFormat.cjs';
import { selectSaveFilePath, writeLocalTextFile } from '../../../services/desktop';
import { Button, IconButton } from '../../../ui/button';
import { Dialog } from '../../../ui/dialog';
import { toast } from '../../../ui/toast';

export const CATEGORY_BIB_SYNC_STORAGE_KEY = 'paperquay-category-bib-sync-v1';

export interface CategoryBibSyncRecord {
  path: string;
  lastSyncedAt: number;
  paperCount: number;
}

export interface CitationExportModalProps {
  open: boolean;
  papers: LiteraturePaper[];
  title?: string;
  category?: LiteratureCategory | null;
  initialFormat?: CitationFormat;
  onClose: () => void;
}

export async function resolveCategoryPapersForExport(
  category: LiteratureCategory,
  demoPapers: LiteraturePaper[] | null | undefined,
  loadCategoryPapers: (categoryId: string) => Promise<LiteraturePaper[]>,
): Promise<LiteraturePaper[]> {
  if (demoPapers) {
    if (category.systemKey === 'all') return demoPapers;
    if (category.systemKey === 'favorites') return demoPapers.filter((paper) => paper.isFavorite);
    return demoPapers.filter((paper) => paper.categoryIds.includes(category.id));
  }
  return loadCategoryPapers(category.id);
}

type LocaleText = (zh: string, en: string) => string;

interface CitationFormatOption {
  id: CitationFormat;
  label: string;
  extension: string;
  filterName: string;
}

export function getCitationFormatOptions(l: LocaleText): CitationFormatOption[] {
  return [
    { id: 'gbt7714', label: 'GB/T 7714', extension: 'txt', filterName: l('参考文献文本', 'Bibliography Text') },
    { id: 'apa7', label: 'APA 7', extension: 'txt', filterName: l('参考文献文本', 'Bibliography Text') },
    { id: 'ieee', label: 'IEEE', extension: 'txt', filterName: l('参考文献文本', 'Bibliography Text') },
    { id: 'bibtex', label: 'BibTeX', extension: 'bib', filterName: 'BibTeX' },
    { id: 'ris', label: 'RIS', extension: 'ris', filterName: 'RIS' },
    { id: 'csl-json', label: 'CSL-JSON', extension: 'json', filterName: 'CSL-JSON' },
    { id: 'latex-cite', label: 'LaTeX \\cite{}', extension: 'tex', filterName: 'LaTeX' },
  ];
}

export function loadCategoryBibSyncMap(): Record<string, CategoryBibSyncRecord> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(CATEGORY_BIB_SYNC_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const output: Record<string, CategoryBibSyncRecord> = {};
    for (const [categoryId, record] of Object.entries(parsed as Record<string, unknown>)) {
      if (!record || typeof record !== 'object') continue;
      const candidate = record as Partial<CategoryBibSyncRecord>;
      if (typeof candidate.path === 'string' && candidate.path.trim()) {
        output[categoryId] = {
          path: candidate.path.trim(),
          lastSyncedAt: typeof candidate.lastSyncedAt === 'number' ? candidate.lastSyncedAt : 0,
          paperCount: typeof candidate.paperCount === 'number' ? candidate.paperCount : 0,
        };
      }
    }
    return output;
  } catch {
    return {};
  }
}

export function getCategoryBibSyncRecord(categoryId: string): CategoryBibSyncRecord | null {
  if (!categoryId) return null;
  const map = loadCategoryBibSyncMap();
  return map[categoryId] ?? null;
}

export function saveCategoryBibSyncRecord(categoryId: string, record: CategoryBibSyncRecord): void {
  if (!categoryId || typeof window === 'undefined') return;
  try {
    const map = loadCategoryBibSyncMap();
    map[categoryId] = {
      path: record.path.trim(),
      lastSyncedAt: record.lastSyncedAt,
      paperCount: record.paperCount,
    };
    window.localStorage.setItem(CATEGORY_BIB_SYNC_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function clearCategoryBibSyncRecord(categoryId: string): void {
  if (!categoryId || typeof window === 'undefined') return;
  try {
    const map = loadCategoryBibSyncMap();
    if (!Object.prototype.hasOwnProperty.call(map, categoryId)) return;
    delete map[categoryId];
    window.localStorage.setItem(CATEGORY_BIB_SYNC_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors.
  }
}

function buildSuggestedFileName(
  papers: LiteraturePaper[],
  category: LiteratureCategory | null | undefined,
  extension: string,
): string {
  const rawStem = category?.name?.trim()
    || (papers.length === 1 ? papers[0]?.citationKey || papers[0]?.title : `paperquay-citations-${papers.length}`);
  const withoutControlChars = Array.from(rawStem || 'citations')
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join('');
  const safeStem = withoutControlChars
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 64)
    .replace(/^_+|_+$/g, '') || 'citations';
  return `${safeStem}.${extension}`;
}

function downloadTextInBrowser(fileName: string, content: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return;
  }
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

export default function CitationExportModal({
  open,
  papers,
  title,
  category = null,
  initialFormat = 'gbt7714',
  onClose,
}: CitationExportModalProps) {
  const l = useLocaleText();
  const titleId = useId();
  const descId = useId();
  const previewId = useId();
  const dialectId = useId();
  const abstractId = useId();
  const keywordsId = useId();
  const numberedId = useId();

  const [format, setFormat] = useState<CitationFormat>(initialFormat);
  const [dialect, setDialect] = useState<BibDialect>('bibtex');
  const [includeAbstract, setIncludeAbstract] = useState(true);
  const [includeKeywords, setIncludeKeywords] = useState(true);
  const [numbered, setNumbered] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState('');
  const [syncRecord, setSyncRecord] = useState<CategoryBibSyncRecord | null>(null);

  const formatOptions = useMemo(() => getCitationFormatOptions(l), [l]);
  const activeOption = useMemo(
    () => formatOptions.find((option) => option.id === format) ?? formatOptions[0],
    [format, formatOptions],
  );

  useEffect(() => {
    if (!open) return;
    setFormat(initialFormat);
    setCopied(false);
    setSyncError('');
    setSyncRecord(category ? getCategoryBibSyncRecord(category.id) : null);
  }, [category, initialFormat, open]);

  const formatted = useMemo(
    () =>
      formatCitations(papers, format, {
        dialect,
        includeAbstract,
        includeKeywords,
        numbered,
      }),
    [dialect, format, includeAbstract, includeKeywords, numbered, papers],
  );

  const categoryBibOutput = useMemo(
    () => formatBibtex(papers, { dialect, includeAbstract, includeKeywords }),
    [dialect, includeAbstract, includeKeywords, papers],
  );

  const handleCopy = async () => {
    if (!formatted.text) return;
    const ok = await copyTextToClipboard(formatted.text);
    if (ok) {
      setCopied(true);
      toast.success(
        l(`已复制 ${activeOption.label} 引文`, `Copied ${activeOption.label} citations`),
      );
      if (typeof window !== 'undefined') {
        window.setTimeout(() => setCopied(false), 1800);
      }
    } else {
      toast.error(l('复制引文失败', 'Failed to copy citations'));
    }
  };

  const handleSaveToFile = async () => {
    if (!formatted.text || saving) return;
    setSaving(true);
    const suggestedFileName = buildSuggestedFileName(papers, category, activeOption.extension);
    try {
      const targetPath = await selectSaveFilePath({
        suggestedFileName,
        filterName: activeOption.filterName,
        extensions: [activeOption.extension],
      });
      if (!targetPath) return;
      await writeLocalTextFile(targetPath, formatted.text);
      toast.success(
        l(`已保存 ${formatted.count} 条引文到文件`, `Saved ${formatted.count} citations to file`),
      );
    } catch (error) {
      if (typeof window !== 'undefined' && !('__PAPERQUAY_ELECTRON__' in window)) {
        downloadTextInBrowser(suggestedFileName, formatted.text);
        toast.success(l('已下载引文文件', 'Downloaded citation file'));
      } else {
        const message = error instanceof Error ? error.message : l('保存引文文件失败', 'Failed to save citation file');
        toast.error(message);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleChooseCategoryBibSync = async () => {
    if (!category || syncing) return;
    setSyncing(true);
    setSyncError('');
    try {
      const suggestedFileName = buildSuggestedFileName(papers, category, 'bib');
      const targetPath = await selectSaveFilePath({
        suggestedFileName,
        filterName: 'BibTeX',
        extensions: ['bib'],
      });
      if (!targetPath) return;
      await writeLocalTextFile(targetPath, categoryBibOutput);
      const nextRecord: CategoryBibSyncRecord = {
        path: targetPath,
        lastSyncedAt: Date.now(),
        paperCount: papers.length,
      };
      saveCategoryBibSyncRecord(category.id, nextRecord);
      setSyncRecord(nextRecord);
      toast.success(
        l(
          `已将分类“${category.name}”的 ${papers.length} 篇文献同步到 .bib 文件`,
          `Synced ${papers.length} papers from "${category.name}" to the .bib file`,
        ),
      );
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : l('同步分类 .bib 文件失败', 'Failed to sync category .bib file');
      setSyncError(message);
      toast.error(message);
    } finally {
      setSyncing(false);
    }
  };

  const handleSyncCategoryBibNow = async () => {
    if (!category || !syncRecord?.path || syncing) return;
    setSyncing(true);
    setSyncError('');
    try {
      await writeLocalTextFile(syncRecord.path, categoryBibOutput);
      const nextRecord: CategoryBibSyncRecord = {
        path: syncRecord.path,
        lastSyncedAt: Date.now(),
        paperCount: papers.length,
      };
      saveCategoryBibSyncRecord(category.id, nextRecord);
      setSyncRecord(nextRecord);
      toast.success(
        l(
          `已更新 ${papers.length} 篇文献到已绑定的 .bib 文件`,
          `Updated ${papers.length} papers in the linked .bib file`,
        ),
      );
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : l('写入已绑定 .bib 路径失败，请重新选择同步目标文件。', 'Failed to write to the linked .bib path. Please re-select the target file.');
      setSyncError(message);
      toast.error(message);
    } finally {
      setSyncing(false);
    }
  };

  const handleUnbindCategoryBibSync = () => {
    if (!category) return;
    clearCategoryBibSyncRecord(category.id);
    setSyncRecord(null);
    setSyncError('');
    toast.info(l('已解除该分类的 .bib 同步绑定', 'Unlinked .bib sync path for this category'));
  };

  const showBibOptions = format === 'bibtex';
  const showStructuredOptions = format === 'bibtex' || format === 'ris' || format === 'csl-json';
  const showNumberedOption = format === 'gbt7714' || format === 'apa7' || format === 'ieee';
  const modalTitle = title
    || (category
      ? l(`导出分类引文：${category.name}`, `Export Category Citations: ${category.name}`)
      : papers.length === 1
        ? l('导出 / 复制引文', 'Export / Copy Citation')
        : l(`批量导出引文（${papers.length} 篇）`, `Export Citations (${papers.length} papers)`));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      labelledBy={titleId}
      describedBy={descId}
    >
      <div className="flex max-h-[85vh] flex-col">
        <header className="flex items-start justify-between gap-3 border-b border-[var(--pq-border)] px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-base font-semibold text-[var(--pq-text)]">
              {modalTitle}
            </h2>
            <p id={descId} className="mt-1 text-xs text-[var(--pq-text-muted)]">
              {l(
                `共 ${formatted.count} 篇文献 · 与 MCP 导出引擎共用同一套格式化输出。`,
                `${formatted.count} papers · Powered by the unified Desktop & MCP citation engine.`,
              )}
            </p>
          </div>
          <IconButton
            onClick={onClose}
            aria-label={l('关闭引文导出窗口', 'Close citation export dialog')}
          >
            <X className="h-4 w-4" strokeWidth={1.9} />
          </IconButton>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div
            role="group"
            aria-label={l('选择引文格式', 'Select citation format')}
            data-citation-format-group
            className="flex flex-wrap items-center gap-1.5"
          >
            {formatOptions.map((option) => {
              const active = option.id === format;
              return (
                <button
                  key={option.id}
                  type="button"
                  data-citation-format-option={option.id}
                  aria-pressed={active}
                  onClick={() => {
                    setFormat(option.id);
                    setCopied(false);
                  }}
                  className={[
                    'inline-flex h-[var(--pq-control-sm)] items-center rounded-[var(--pq-radius-sm)] border px-2.5 text-xs font-medium transition',
                    active
                      ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                      : 'border-[var(--pq-border)] bg-[var(--pq-surface-1)] text-[var(--pq-text-muted)] hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                  ].join(' ')}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          {(showStructuredOptions || showNumberedOption) ? (
            <div className="flex flex-wrap items-center gap-4 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-subtle)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs text-[var(--pq-text-muted)]">
              {showBibOptions ? (
                <div className="flex items-center gap-2">
                  <label htmlFor={dialectId} className="font-medium text-[var(--pq-text)]">
                    {l('方言', 'Dialect')}
                  </label>
                  <select
                    id={dialectId}
                    value={dialect}
                    onChange={(event) => setDialect(event.target.value === 'biblatex' ? 'biblatex' : 'bibtex')}
                    className="pq-input h-[var(--pq-control-sm)] px-2 text-xs"
                  >
                    <option value="bibtex">BibTeX</option>
                    <option value="biblatex">BibLaTeX</option>
                  </select>
                </div>
              ) : null}

              {showStructuredOptions ? (
                <>
                  <label htmlFor={abstractId} className="inline-flex items-center gap-1.5 text-[var(--pq-text)]">
                    <input
                      id={abstractId}
                      type="checkbox"
                      checked={includeAbstract}
                      onChange={(event) => setIncludeAbstract(event.target.checked)}
                    />
                    <span>{l('包含摘要', 'Include abstract')}</span>
                  </label>
                  <label htmlFor={keywordsId} className="inline-flex items-center gap-1.5 text-[var(--pq-text)]">
                    <input
                      id={keywordsId}
                      type="checkbox"
                      checked={includeKeywords}
                      onChange={(event) => setIncludeKeywords(event.target.checked)}
                    />
                    <span>{l('包含关键词', 'Include keywords')}</span>
                  </label>
                </>
              ) : null}

              {showNumberedOption ? (
                <label htmlFor={numberedId} className="inline-flex items-center gap-1.5 text-[var(--pq-text)]">
                  <input
                    id={numberedId}
                    type="checkbox"
                    checked={numbered}
                    onChange={(event) => setNumbered(event.target.checked)}
                  />
                  <span>{l('带序号 [1]', 'Numbered [1]')}</span>
                </label>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor={previewId} className="font-medium text-[var(--pq-text)]">
                {l('实时预览', 'Live preview')}
              </label>
              <span className="text-[var(--pq-text-faint)]">
                {l(`${formatted.text.length} 字符`, `${formatted.text.length} chars`)}
              </span>
            </div>
            <textarea
              id={previewId}
              data-citation-export-preview
              readOnly
              value={formatted.text}
              rows={11}
              placeholder={l('当前没有可导出的文献。', 'No papers available to export.')}
              className="pq-input w-full resize-y p-3 font-mono text-xs leading-5 text-[var(--pq-text)]"
            />
          </div>

          {category ? (
            <section
              aria-label={l('分类 .bib 实时同步', 'Category .bib live sync')}
              data-category-bib-sync-panel
              className="space-y-2 rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--pq-text)]">
                    <FileText className="h-3.5 w-3.5 text-[var(--pq-accent)]" aria-hidden="true" />
                    <span>{l('分类 .bib 文件同步', 'Category .bib File Sync')}</span>
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--pq-text-muted)]">
                    {l(
                      '为该分类绑定本地 .bib 目标路径，后续可一键覆盖更新，供 LaTeX / Overleaf 实时引用。',
                      'Bind a local .bib target path for this category to refresh it in one click for LaTeX / Overleaf.',
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={syncing || papers.length === 0}
                    onClick={() => void handleChooseCategoryBibSync()}
                  >
                    <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{syncRecord ? l('更改目标…', 'Change Target…') : l('选择 .bib 同步路径…', 'Choose .bib Path…')}</span>
                  </Button>
                  {syncRecord ? (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={syncing || papers.length === 0}
                        onClick={() => void handleSyncCategoryBibNow()}
                      >
                        {syncing
                          ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                        <span>{l('立即同步', 'Sync Now')}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={syncing}
                        onClick={handleUnbindCategoryBibSync}
                      >
                        {l('解除绑定', 'Unbind')}
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>

              {syncRecord ? (
                <div className="rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-2)] px-2.5 py-2 text-xs text-[var(--pq-text-muted)]">
                  <div className="truncate font-mono text-[var(--pq-text)]" title={syncRecord.path}>
                    {syncRecord.path}
                  </div>
                  {syncRecord.lastSyncedAt > 0 ? (
                    <div className="mt-0.5 text-[11px] text-[var(--pq-text-faint)]">
                      {l(
                        `上次同步：${new Date(syncRecord.lastSyncedAt).toLocaleString()}（${syncRecord.paperCount} 篇）`,
                        `Last synced: ${new Date(syncRecord.lastSyncedAt).toLocaleString()} (${syncRecord.paperCount} papers)`,
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {syncError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-danger)] bg-[var(--pq-error-bg)] px-2.5 py-2 text-xs text-[var(--pq-danger)]"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{syncError}</span>
                </div>
              ) : null}
            </section>
          ) : null}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pq-border)] px-5 py-3">
          <div className="text-xs text-[var(--pq-text-muted)]">
            {formatted.keys.length > 0
              ? l(
                `引用键预览：${formatted.keys.slice(0, 3).join(', ')}${formatted.keys.length > 3 ? '…' : ''}`,
                `Keys: ${formatted.keys.slice(0, 3).join(', ')}${formatted.keys.length > 3 ? '…' : ''}`,
              )
              : null}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              {l('关闭', 'Close')}
            </Button>
            <Button
              variant="secondary"
              disabled={!formatted.text || saving}
              onClick={() => void handleSaveToFile()}
            >
              {saving
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                : <FileText className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{l(`保存为 .${activeOption.extension}`, `Save .${activeOption.extension}`)}</span>
            </Button>
            <Button
              variant="primary"
              disabled={!formatted.text}
              onClick={() => void handleCopy()}
            >
              {copied
                ? <Check className="h-3.5 w-3.5" aria-hidden="true" />
                : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{copied ? l('已复制', 'Copied') : l('一键复制', 'Copy')}</span>
            </Button>
          </div>
        </footer>
      </div>
    </Dialog>
  );
}
