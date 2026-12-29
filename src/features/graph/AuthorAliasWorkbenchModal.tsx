import { confirmAction } from '../../ui/confirmHost';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  GitBranch,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useLocaleText } from '../../i18n/uiLanguage';
import {
  deleteAuthorAlias,
  findAuthorVariantCandidates,
  listAuthorAliases,
  upsertAuthorAlias,
} from '../../services/library';
import type { AuthorAlias, AuthorVariantCandidateGroup } from '../../types/library';
import { Button, IconButton } from '../../ui/button';
import { Dialog } from '../../ui/dialog';
import { toast } from '../../ui/toast';
import { cn } from '../../utils/cn';
import { NATIVE_PAPER_UPDATED_EVENT } from '../literature/libraryEvents';

export const OPEN_AUTHOR_ALIAS_WORKBENCH_EVENT = 'paperquay:open-author-alias-workbench';

export interface AuthorAliasWorkbenchModalProps {
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
}

type WorkbenchTab = 'candidates' | 'rules';

function confidenceBadgeClass(confidence: AuthorVariantCandidateGroup['confidence']): string {
  if (confidence === 'high') {
    return 'bg-[var(--pq-success-bg)] text-[var(--pq-success)]';
  }
  if (confidence === 'medium') {
    return 'bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]';
  }
  return 'bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]';
}

export function AuthorAliasWorkbenchModal({
  open,
  onClose,
  onChanged,
}: AuthorAliasWorkbenchModalProps) {
  const l = useLocaleText();
  const titleId = useId();
  const descId = useId();
  const searchInputId = useId();
  const manualAliasInputId = useId();
  const manualCanonicalInputId = useId();
  const manualOrcidInputId = useId();

  const [tab, setTab] = useState<WorkbenchTab>('candidates');
  const [loading, setLoading] = useState(false);
  const [workingKey, setWorkingKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [candidates, setCandidates] = useState<AuthorVariantCandidateGroup[]>([]);
  const [aliases, setAliases] = useState<AuthorAlias[]>([]);
  const [canonicalDraftByGroup, setCanonicalDraftByGroup] = useState<Record<string, string>>({});

  const [excluded, setExcluded] = useState<Record<string, string[]>>({});
  const [ignored, setIgnored] = useState<string[]>([]);

  const [manualAliasName, setManualAliasName] = useState('');
  const [manualCanonicalName, setManualCanonicalName] = useState('');
  const [manualCanonicalOrcid, setManualCanonicalOrcid] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [nextCandidates, nextAliases] = await Promise.all([
        findAuthorVariantCandidates(50),
        listAuthorAliases(),
      ]);
      const safeCandidates = Array.isArray(nextCandidates) ? nextCandidates : [];
      const safeAliases = Array.isArray(nextAliases) ? nextAliases : [];
      setCandidates(safeCandidates);
      setAliases(safeAliases);
      setCanonicalDraftByGroup((current) => {
        const next: Record<string, string> = {};
        for (const group of safeCandidates) {
          const groupKey = `${group.surname}:${group.canonicalSuggestion.canonicalKey}`;
          next[groupKey] = current[groupKey] || group.canonicalSuggestion.canonicalName;
        }
        return next;
      });
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setIgnored([]);
      setExcluded({});
      return;
    }
    void loadData();
  }, [open, loadData]);

  const notifyMutated = useCallback(() => {
    onChanged?.();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(NATIVE_PAPER_UPDATED_EVENT));
    }
  }, [onChanged]);

  const filteredCandidates = useMemo(() => {
    const query = search.trim().toLowerCase();
    const visible = candidates.filter((group) => !ignored.includes(`${group.surname}:${group.canonicalSuggestion.canonicalKey}`));
    if (!query) return visible;
    return visible.filter((group) => (
      group.surname.toLowerCase().includes(query)
      || group.canonicalSuggestion.canonicalName.toLowerCase().includes(query)
      || group.variants.some((variant) => (
        variant.name.toLowerCase().includes(query)
        || (variant.orcid ?? '').toLowerCase().includes(query)
        || variant.affiliations.some((aff) => aff.toLowerCase().includes(query))
      ))
    ));
  }, [candidates, ignored, search]);

  const filteredAliases = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return aliases;
    return aliases.filter((rule) => (
      rule.aliasKey.toLowerCase().includes(query)
      || rule.canonicalKey.toLowerCase().includes(query)
      || rule.canonicalName.toLowerCase().includes(query)
      || (rule.canonicalOrcid ?? '').toLowerCase().includes(query)
    ));
  }, [aliases, search]);

  const handleMergeGroup = useCallback(async (group: AuthorVariantCandidateGroup) => {
    const groupKey = `${group.surname}:${group.canonicalSuggestion.canonicalKey}`;
    const canonicalName = (canonicalDraftByGroup[groupKey] ?? group.canonicalSuggestion.canonicalName).trim();
    if (!canonicalName) {
      setError(l('请输入规范作者名后再合并。', 'Enter a canonical author name before merging.'));
      return;
    }

    const matchedCanonicalVariant = group.variants.find(
      (variant) => variant.name.trim().toLowerCase() === canonicalName.toLowerCase(),
    );
    const canonicalKey = matchedCanonicalVariant?.key || group.canonicalSuggestion.canonicalKey;
    const canonicalOrcid = (matchedCanonicalVariant ? matchedCanonicalVariant.orcid : group.canonicalSuggestion.canonicalOrcid) ?? null;

    const toMerge = group.variants.filter(
      (variant) => !excluded[groupKey]?.includes(variant.key) && variant.key !== canonicalKey && variant.name.trim().toLowerCase() !== canonicalName.toLowerCase(),
    );
    if (toMerge.length === 0) {
      setError(l('没有需要合并的其余作者变体。', 'No other variants to merge in this cluster.'));
      return;
    }

    setWorkingKey(groupKey);
    setError('');
    let merged = 0;
    try {
      for (const variant of toMerge) {
        await upsertAuthorAlias({
          aliasKey: variant.key,
          aliasName: variant.name,
          canonicalKey,
          canonicalName,
          canonicalOrcid,
        });
        merged += 1;
      }
      toast.success(l(
        `已合并 ${toMerge.length} 个变体至「${canonicalName}」`,
        `Merged ${toMerge.length} variant(s) into "${canonicalName}"`,
      ));
      await loadData();
      notifyMutated();
    } catch (mergeError) {
      if (merged > 0) {
        await loadData();
        notifyMutated();
        toast.info(l(`已保存 ${merged} 条别名规则。`, `Saved ${merged} alias rules.`));
      }
      setError(mergeError instanceof Error ? mergeError.message : String(mergeError));
    } finally {
      setWorkingKey(null);
    }
  }, [canonicalDraftByGroup, excluded, l, loadData, notifyMutated]);

  const handleAddManualRule = useCallback(async () => {
    const aliasName = manualAliasName.trim();
    const canonicalName = manualCanonicalName.trim();
    const canonicalOrcid = manualCanonicalOrcid.trim() || null;
    if (!aliasName || !canonicalName) {
      setError(l('请填写作者变体名和规范作者名。', 'Enter both the variant name and canonical author name.'));
      return;
    }
    if (aliasName.toLowerCase() === canonicalName.toLowerCase()) {
      setError(l('变体名与规范作者名不能相同。', 'Variant name and canonical name must differ.'));
      return;
    }

    setWorkingKey('manual-add');
    setError('');
    try {
      await upsertAuthorAlias({
        aliasName,
        canonicalName,
        canonicalOrcid,
      });
      setManualAliasName('');
      setManualCanonicalName('');
      setManualCanonicalOrcid('');
      toast.success(l(
        `已添加作者别名规则：${aliasName} → ${canonicalName}`,
        `Added author alias rule: ${aliasName} -> ${canonicalName}`,
      ));
      await loadData();
      notifyMutated();
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : String(addError));
    } finally {
      setWorkingKey(null);
    }
  }, [l, loadData, manualAliasName, manualCanonicalName, manualCanonicalOrcid, notifyMutated]);

  const handleDeleteAlias = useCallback(async (aliasKey: string) => {
    if (!await confirmAction({
      title: l('删除这条别名规则？', 'Delete this alias rule?'),
      description: aliasKey.replace(/_/g, ' '),
      danger: true,
    })) return;
    setWorkingKey(`delete:${aliasKey}`);
    setError('');
    try {
      await deleteAuthorAlias(aliasKey);
      toast.info(l('已删除作者别名规则', 'Deleted author alias rule'));
      await loadData();
      notifyMutated();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    } finally {
      setWorkingKey(null);
    }
  }, [l, loadData, notifyMutated]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="xl"
      overlay="strong"
      labelledBy={titleId}
      describedBy={descId}
      className="flex max-h-[85vh] flex-col overflow-hidden"
    >
      <div className="flex items-start gap-3 border-b border-[var(--pq-border)] px-5 py-4">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--pq-radius-sm)] bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]">
          <GitBranch className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="text-base font-semibold text-[var(--pq-text)]">
            {l('作者变体与别名工作台', 'Author Variants & Aliases')}
          </h2>
          <p id={descId} className="mt-0.5 text-xs text-[var(--pq-text-muted)]">
            {l(
              '自动检测同名缩写、连字符与东亚姓名连写变体，确认合并后即时同步至知识图谱与作者检索。',
              'Review detected name variants (initials, hyphenated, and East Asian joined spellings). Confirmed merges immediately unify graph and library author identities.',
            )}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <IconButton
            size="sm"
            variant="secondary"
            disabled={loading}
            onClick={() => void loadData()}
            title={l('重新扫描', 'Rescan variants')}
            aria-label={l('重新扫描', 'Rescan variants')}
          >
            {loading
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
          </IconButton>
          <IconButton
            size="sm"
            variant="ghost"
            onClick={onClose}
            title={l('关闭', 'Close')}
            aria-label={l('关闭', 'Close')}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 border-b border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-5 py-2.5">
        <div role="tablist" aria-label={l('作者别名视图', 'Author alias views')} className="flex items-center gap-1 rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-3)] p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'candidates'}
            onClick={() => setTab('candidates')}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-[var(--pq-radius-sm)] px-3 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]',
              tab === 'candidates'
                ? 'bg-[var(--pq-surface-1)] text-[var(--pq-text)] shadow-[var(--pq-shadow-soft)]'
                : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
            )}
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{l(`疑似变体簇 (${candidates.length})`, `Detected clusters (${candidates.length})`)}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'rules'}
            onClick={() => setTab('rules')}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-[var(--pq-radius-sm)] px-3 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]',
              tab === 'rules'
                ? 'bg-[var(--pq-surface-1)] text-[var(--pq-text)] shadow-[var(--pq-shadow-soft)]'
                : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
            )}
          >
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{l(`已有规则 (${aliases.length})`, `Alias rules (${aliases.length})`)}</span>
          </button>
        </div>

        <div className="relative min-w-[220px] flex-1">
          <label htmlFor={searchInputId} className="sr-only">
            {l('筛选作者名、机构或 ORCID', 'Filter by author name, institution, or ORCID')}
          </label>
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--pq-text-faint)]" aria-hidden="true" />
          <input
            id={searchInputId}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={l('筛选作者名、机构或 ORCID…', 'Filter by author name, institution, or ORCID…')}
            className="pq-input w-full py-1.5 pl-8 pr-7 text-xs"
          />
          {search ? (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label={l('清除筛选', 'Clear filter')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--pq-text-faint)] hover:text-[var(--pq-text)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mx-5 mt-3 flex items-center gap-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_30%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs text-[var(--pq-danger)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            onClick={() => setError('')}
            aria-label={l('关闭错误', 'Dismiss error')}
            className="rounded p-0.5 text-[var(--pq-danger)] hover:bg-[var(--pq-hover)]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {loading && candidates.length === 0 && aliases.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--pq-text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>{l('正在扫描文库中的作者名称变体…', 'Scanning library for author name variants…')}</span>
          </div>
        ) : tab === 'candidates' ? (
          filteredCandidates.length === 0 ? (
            <div className="rounded-[var(--pq-radius-md)] border border-dashed border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-6 py-10 text-center">
              <p className="text-sm font-medium text-[var(--pq-text)]">
                {search
                  ? l('没有匹配当前筛选条件的作者变体簇', 'No variant clusters match your filter')
                  : l('未发现待合并的作者名称变体', 'No pending author name variants detected')}
              </p>
              <p className="mt-1 text-xs text-[var(--pq-text-muted)]">
                {l(
                  '你仍可在「已有规则」页签中手动添加任意作者别名映射。',
                  'You can still add custom author alias mappings manually in the Alias rules tab.',
                )}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredCandidates.map((group) => {
                const groupKey = `${group.surname}:${group.canonicalSuggestion.canonicalKey}`;
                const canonicalValue = canonicalDraftByGroup[groupKey] ?? group.canonicalSuggestion.canonicalName;
                const busy = workingKey === groupKey;
                const canonicalInputId = `author-canonical-${groupKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                return (
                  <article
                    key={groupKey}
                    data-author-variant-group={groupKey}
                    className="rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-3.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold',
                          confidenceBadgeClass(group.confidence),
                        )}
                      >
                        {group.confidence === 'high'
                          ? l('高置信度', 'High confidence')
                          : group.confidence === 'medium'
                            ? l('中置信度', 'Medium confidence')
                            : l('低置信度', 'Low confidence')}
                      </span>
                      <span className="text-xs font-semibold text-[var(--pq-text)]">
                        {group.canonicalSuggestion.canonicalName}
                      </span>
                      <span className="text-[11px] text-[var(--pq-text-muted)]">
                        {l(
                          `共 ${group.totalPaperCount} 篇 · ${group.variants.length} 种写法`,
                          `${group.totalPaperCount} papers · ${group.variants.length} variants`,
                        )}
                      </span>
                      {group.sharedCoAuthorCount > 0 ? (
                        <span className="rounded bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">
                          {l(`共同合作者 ${group.sharedCoAuthorCount}`, `${group.sharedCoAuthorCount} shared co-authors`)}
                        </span>
                      ) : null}
                      {group.sharedInstitutionCount > 0 ? (
                        <span className="rounded bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">
                          {l(`共同机构 ${group.sharedInstitutionCount}`, `${group.sharedInstitutionCount} shared institutions`)}
                        </span>
                      ) : null}
                      {group.canonicalSuggestion.canonicalOrcid ? (
                        <span className="rounded bg-[var(--pq-info-bg)] px-1.5 py-0.5 text-[11px] text-[var(--pq-info)]">
                          ORCID: {group.canonicalSuggestion.canonicalOrcid}
                        </span>
                      ) : null}
                    </div>

                    {group.highAmbiguitySurname || group.warning ? (
                      <div className="mt-2 flex items-start gap-1.5 rounded-[var(--pq-radius-sm)] bg-[var(--pq-warning-bg)] px-2.5 py-1.5 text-[11px] text-[var(--pq-warning)]">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          {group.warning || l(
                            '常见高歧义姓氏：请结合机构与论文数确认属于同一位学者后再合并。',
                            'Common high-ambiguity surname: verify institutions and paper counts before merging.',
                          )}
                        </span>
                      </div>
                    ) : null}

                    <ul className="mt-2.5 grid gap-1.5 sm:grid-cols-2">
                      {group.variants.map((variant) => {
                        const isSelectedCanonical = variant.name.trim().toLowerCase() === canonicalValue.trim().toLowerCase();
                        return (
                          <li
                            key={variant.key}
                            className={cn(
                              'flex items-start justify-between gap-2 rounded-[var(--pq-radius-sm)] border px-2.5 py-2 text-xs',
                              isSelectedCanonical
                                ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)]'
                                : 'border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)]',
                            )}
                          >
                            <input type="checkbox" className="mt-1" aria-label={l(`合并 ${variant.name}`, `Merge ${variant.name}`)}
                              checked={isSelectedCanonical || !excluded[groupKey]?.includes(variant.key)}
                              disabled={Boolean(workingKey) || isSelectedCanonical}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked;
                                setExcluded((current) => ({ ...current, [groupKey]: checked
                                  ? (current[groupKey] ?? []).filter((key) => key !== variant.key)
                                  : [...(current[groupKey] ?? []), variant.key] }));
                              }} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setCanonicalDraftByGroup((current) => ({ ...current, [groupKey]: variant.name }))}
                                  title={l('设为规范作者名', 'Use as canonical name')}
                                  className="truncate text-left font-medium text-[var(--pq-text)] hover:text-[var(--pq-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)]"
                                >
                                  {variant.name}
                                </button>
                                <span className="shrink-0 rounded bg-[var(--pq-surface-1)] px-1.5 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                                  {l(`${variant.paperCount} 篇`, `${variant.paperCount} paper${variant.paperCount === 1 ? '' : 's'}`)}
                                </span>
                                {isSelectedCanonical ? (
                                  <span className="shrink-0 text-[11px] font-medium text-[var(--pq-accent)]">
                                    {l('规范名', 'Canonical')}
                                  </span>
                                ) : null}
                              </div>
                              {variant.affiliations.length > 0 ? (
                                <div className="mt-0.5 truncate text-[11px] text-[var(--pq-text-muted)]" title={variant.affiliations.join(' · ')}>
                                  {variant.affiliations.slice(0, 2).join(' · ')}
                                </div>
                              ) : null}
                              {variant.orcid ? (
                                <div className="mt-0.5 truncate text-[11px] text-[var(--pq-info)]">
                                  ORCID: {variant.orcid}
                                </div>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>

                    <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-[var(--pq-border-soft)] pt-2.5">
                      <div className="min-w-[200px] flex-1">
                        <label
                          htmlFor={canonicalInputId}
                          className="mb-1 block text-[11px] font-medium text-[var(--pq-text-muted)]"
                        >
                          {l('合并后的规范作者名', 'Canonical author name')}
                        </label>
                        <input
                          id={canonicalInputId}
                          value={canonicalValue}
                          onChange={(event) => setCanonicalDraftByGroup((current) => ({
                            ...current,
                            [groupKey]: event.target.value,
                          }))}
                          className="pq-input w-full px-2.5 py-1 text-xs"
                        />
                      </div>
                      <Button size="sm" disabled={Boolean(workingKey)} onClick={() => setIgnored((current) => [...current, groupKey])}>
                        {l('本次忽略', 'Ignore for now')}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={Boolean(workingKey) || !canonicalValue.trim() || !group.variants.some((variant) =>
                          !excluded[groupKey]?.includes(variant.key) && variant.name.trim().toLowerCase() !== canonicalValue.trim().toLowerCase())}
                        onClick={() => void handleMergeGroup(group)}
                      >
                        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                        <span>{l('确认合并', 'Merge')}</span>
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
          )
        ) : (
          <div className="space-y-4">
            <section className="rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3.5">
              <div className="mb-2 text-xs font-semibold text-[var(--pq-text)]">
                {l('手动添加作者别名规则', 'Add Custom Author Alias Rule')}
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                <div>
                  <label htmlFor={manualAliasInputId} className="mb-1 block text-[11px] text-[var(--pq-text-muted)]">
                    {l('作者变体名', 'Variant name')}
                  </label>
                  <input
                    id={manualAliasInputId}
                    value={manualAliasName}
                    onChange={(event) => setManualAliasName(event.target.value)}
                    placeholder={l('例如：Chihyun Ahn', 'e.g. Chihyun Ahn')}
                    className="pq-input w-full px-2.5 py-1 text-xs"
                  />
                </div>
                <div>
                  <label htmlFor={manualCanonicalInputId} className="mb-1 block text-[11px] text-[var(--pq-text-muted)]">
                    {l('规范作者名', 'Canonical name')}
                  </label>
                  <input
                    id={manualCanonicalInputId}
                    value={manualCanonicalName}
                    onChange={(event) => setManualCanonicalName(event.target.value)}
                    placeholder={l('例如：Chi-Hyun Ahn', 'e.g. Chi-Hyun Ahn')}
                    className="pq-input w-full px-2.5 py-1 text-xs"
                  />
                </div>
                <div>
                  <label htmlFor={manualOrcidInputId} className="mb-1 block text-[11px] text-[var(--pq-text-muted)]">
                    {l('规范 ORCID（可选）', 'Canonical ORCID (optional)')}
                  </label>
                  <input
                    id={manualOrcidInputId}
                    value={manualCanonicalOrcid}
                    onChange={(event) => setManualCanonicalOrcid(event.target.value)}
                    placeholder="0000-0000-0000-0000"
                    className="pq-input w-full px-2.5 py-1 text-xs"
                  />
                </div>
              </div>
              <div className="mt-2.5 flex justify-end">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={Boolean(workingKey) || !manualAliasName.trim() || !manualCanonicalName.trim()}
                  onClick={() => void handleAddManualRule()}
                >
                  {workingKey === 'manual-add'
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    : <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                  <span>{l('保存别名规则', 'Save rule')}</span>
                </Button>
              </div>
            </section>

            {filteredAliases.length === 0 ? (
              <div className="rounded-[var(--pq-radius-md)] border border-dashed border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-6 py-8 text-center text-xs text-[var(--pq-text-muted)]">
                {search
                  ? l('没有匹配当前筛选条件的已有别名规则。', 'No existing alias rules match your filter.')
                  : l('尚未保存任何作者别名规则。', 'No author alias rules saved yet.')}
              </div>
            ) : (
              <ul className="divide-y divide-[var(--pq-border-soft)] rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)]">
                {filteredAliases.map((rule) => {
                  const deleting = workingKey === `delete:${rule.aliasKey}`;
                  return (
                    <li
                      key={rule.aliasKey}
                      data-author-alias-rule={rule.aliasKey}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span title={rule.aliasKey}>{rule.aliasKey.replace(/_/g, ' ')}</span>
                          <span className="text-[var(--pq-text-faint)]" aria-hidden="true">→</span>
                          <span title={rule.canonicalKey} className="font-medium text-[var(--pq-text)]">{rule.canonicalName}</span>
                          {rule.canonicalOrcid ? (
                            <span className="rounded bg-[var(--pq-info-bg)] px-1.5 py-0.5 text-[11px] text-[var(--pq-info)]">
                              {rule.canonicalOrcid}
                            </span>
                          ) : null}
                        </div>

                      </div>
                      <IconButton
                        size="sm"
                        variant="ghost"
                        disabled={Boolean(workingKey)}
                        onClick={() => void handleDeleteAlias(rule.aliasKey)}
                        title={l(`删除别名规则 ${rule.aliasKey.replace(/_/g, ' ')}`, `Delete alias rule ${rule.aliasKey.replace(/_/g, ' ')}`)}
                        aria-label={l(`删除别名规则 ${rule.aliasKey.replace(/_/g, ' ')}`, `Delete alias rule ${rule.aliasKey.replace(/_/g, ' ')}`)}
                      >
                        {deleting
                          ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          : <Trash2 className="h-3.5 w-3.5 text-[var(--pq-danger)]" aria-hidden="true" />}
                      </IconButton>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-5 py-3">
        <span className="text-[11px] text-[var(--pq-text-muted)]">
          {l(
            `共检测到 ${candidates.length} 组变体簇，已生效 ${aliases.length} 条别名规则。`,
            `${candidates.length} candidate cluster(s) detected, ${aliases.length} active alias rule(s).`,
          )}
        </span>
        <Button size="sm" variant="secondary" onClick={onClose}>
          {l('完成', 'Done')}
        </Button>
      </div>
    </Dialog>
  );
}

export default AuthorAliasWorkbenchModal;
