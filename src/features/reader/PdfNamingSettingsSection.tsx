import { ArrowUp, ArrowDown, Trash2 } from 'lucide-react';
import { Button, IconButton } from '../../ui/button';
import { useEffect, useMemo, useRef, useState } from 'react';
import { SettingsInput, SettingsSelect } from '../../app/settings/settingsPrimitives';
import { validateLibraryPdfNamingConfig } from '../../services/library';
import type {
  LibrarySettings,
  PdfFilenameRegexRule,
  PdfNamingConfig,
  PdfNamingPreset,
  PdfNamingSyncPolicy,
  PdfNamingValidationResult,
  PdfRegexApplyTo,
  PdfRegexScope,
} from '../../types/library';
import PdfFilenameNormalizeDialog from '../literature/dialogs/PdfFilenameNormalizeDialog';
import {
  PDF_NAMING_MAX_LENGTH_MAX,
  PDF_NAMING_MAX_LENGTH_MIN,
  PDF_NAMING_MAX_REGEX_RULES,
  PDF_NAMING_PRESET_VALUES,
  ORIGINAL_TEMPLATE_PLACEHOLDERS,
  REGEX_APPLY_TO_VALUES,
  REGEX_SCOPE_VALUES,
  TRANSLATED_TEMPLATE_PLACEHOLDERS,
  addRegexRule,
  applyPdfNamingPreset,
  buildPdfNamingSettingsPatch,
  createRegexRule,
  insertPlaceholderAtSelection,
  moveRegexRule,
  pdfNamingConfigSignature,
  removeRegexRule,
  resolveEffectivePdfNamingConfig,
  updatePdfNamingConfig,
  updateRegexRule,
  validatePdfNamingConfigLocally,
} from '../literature/pdfFilenameNormalizeUi';
import type { ReaderPreferencesLocalizer } from './readerPreferencesTypes';

interface PdfNamingSettingsSectionProps {
  librarySettings: LibrarySettings;
  disabled?: boolean;
  l: ReaderPreferencesLocalizer;
  onChange: (patch: Partial<LibrarySettings>) => void;
}

interface RegexRulePreset {
  key: string;
  nameZh: string;
  nameEn: string;
  scope: PdfRegexScope;
  applyTo: PdfRegexApplyTo;
  pattern: string;
  flags: string;
  replacement: string;
}

const REGEX_RULE_PRESETS: readonly RegexRulePreset[] = [
  {
    key: 'strip-subtitle',
    nameZh: '去除冒号后副标题',
    nameEn: 'Strip subtitle after colon',
    scope: 'title',
    applyTo: 'both',
    pattern: ':\\s*.*$',
    flags: 'g',
    replacement: '',
  },
  {
    key: 'collapse-spaces',
    nameZh: '空白统一替换',
    nameEn: 'Collapse whitespace',
    scope: 'title',
    applyTo: 'both',
    pattern: '\\s+',
    flags: 'g',
    replacement: ' ',
  },
  {
    key: 'strip-copy-number',
    nameZh: '去除副本序号 (1)',
    nameEn: 'Strip copy number (1)',
    scope: 'stem',
    applyTo: 'both',
    pattern: '\\s*\\(\\d+\\)$',
    flags: 'g',
    replacement: '',
  },
];

const PLACEHOLDER_HINTS: Record<string, { zh: string; en: string }> = {
  year: { zh: '4 位出版年份', en: '4-digit publication year' },
  authorLast: { zh: '第一作者姓氏', en: 'First author surname' },
  author: { zh: '第一作者完整姓名', en: 'First author full name' },
  authors: { zh: '前两位作者（超过自动 et al）', en: 'First two authors (et al beyond)' },
  title: { zh: '文献标题（回退清洗后的原文件名）', en: 'Paper title (fallback: cleaned original stem)' },
  titleZh: { zh: '文献中文标题（缺省回退标题）', en: 'Chinese title (falls back to title)' },
  publication: { zh: '期刊 / 会议名称', en: 'Journal / conference name' },
  institution: { zh: '机构或出版商', en: 'Institution or publisher' },
  citationKey: { zh: '引用键（缺省回退作者+年份）', en: 'Citation key (fallback: author + year)' },
  doi: { zh: '规范化 DOI', en: 'Normalized DOI' },
  shortId: { zh: '附件 8 位稳定短哈希', en: '8-char stable attachment hash' },
  originalStem: { zh: '同文献主原版 PDF 的规范基名（译版专用）', en: 'Normalized stem of the paper\'s primary original PDF (translated only)' },
  language: { zh: '译版 BCP 47 语言标签', en: 'Translated PDF BCP 47 language tag' },
  variant: { zh: '译版变体（如双栏对照 sbs）', en: 'Translated variant (e.g. side-by-side sbs)' },
};

const PRESET_LABELS: Record<PdfNamingPreset, { zh: string; en: string }> = {
  'clean-academic': { zh: '简洁学术（推荐）', en: 'Clean Academic (Recommended)' },
  'legacy-stable-hash': { zh: '兼容旧版稳定哈希', en: 'Legacy Stable Hash' },
  'citation-key': { zh: '引用键优先', en: 'Citation Key First' },
  custom: { zh: '自定义', en: 'Custom' },
};

const PRESET_DESCRIPTIONS: Record<PdfNamingPreset, { zh: string; en: string }> = {
  'clean-academic': {
    zh: '原版 {year}_{authorLast}_{title}，译版 {originalStem}_{language}；仅冲突时补短 ID。',
    en: 'Original {year}_{authorLast}_{title}; translated {originalStem}_{language}; short ID only on conflict.',
  },
  'legacy-stable-hash': {
    zh: '沿用旧版模板与始终附加的稳定短 ID 后缀，兼顾旧库兼容。',
    en: 'Legacy templates with a stable short ID suffix always appended for compatibility.',
  },
  'citation-key': {
    zh: '原版以引用键命名，译版沿用原版基名加语言标签。',
    en: 'Original PDFs use the citation key; translated PDFs follow the original stem + language.',
  },
  custom: {
    zh: '自由编辑模板、格式选项与正则清洗规则。',
    en: 'Freely edit templates, formatting options, and regex cleanup rules.',
  },
};

const SCOPE_LABELS: Record<PdfRegexScope, { zh: string; en: string }> = {
  title: { zh: '标题', en: 'Title' },
  titleZh: { zh: '中文标题', en: 'Chinese title' },
  author: { zh: '作者', en: 'Author' },
  publication: { zh: '出版物', en: 'Publication' },
  stem: { zh: '完整基名', en: 'Full stem' },
};

const APPLY_TO_LABELS: Record<PdfRegexApplyTo, { zh: string; en: string }> = {
  both: { zh: '原版与译版', en: 'Original & translated' },
  original: { zh: '仅原版', en: 'Original only' },
  translated: { zh: '仅译版', en: 'Translated only' },
};

const SYNC_POLICY_LABELS: Record<PdfNamingSyncPolicy, { zh: string; en: string }> = {
  off: { zh: '关闭', en: 'Off' },
  prompt: { zh: '提示整理（推荐）', en: 'Prompt (Recommended)' },
  auto: { zh: '自动整理', en: 'Auto' },
};

function PlaceholderChips({
  tokens,
  label,
  disabled,
  l,
  onInsert,
}: {
  tokens: readonly string[];
  label: string;
  disabled?: boolean;
  l: ReaderPreferencesLocalizer;
  onInsert: (token: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={label}>
      <span className="text-[11px] text-[var(--pq-text-muted)]">{label}</span>
      {tokens.map((token) => {
        const hint = PLACEHOLDER_HINTS[token];
        const title = hint ? l(hint.zh, hint.en) : `{${token}}`;
        return (
          <button
            key={token}
            type="button"
            disabled={disabled}
            onClick={() => onInsert(token)}
            title={title}
            aria-label={l(`插入占位符 {${token}}：${title}`, `Insert placeholder {${token}}: ${title}`)}
            className="pq-chip px-2 py-0.5 font-mono text-[11px] transition hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)] disabled:opacity-50"
          >
            {`{${token}}`}
          </button>
        );
      })}
    </div>
  );
}

export default function PdfNamingSettingsSection({
  librarySettings,
  disabled = false,
  l,
  onChange,
}: PdfNamingSettingsSectionProps) {
  const savedConfig = useMemo(
    () => resolveEffectivePdfNamingConfig(librarySettings),
    [librarySettings],
  );
  const initialSavedSignature = useMemo(
    () => pdfNamingConfigSignature(savedConfig),
    [savedConfig],
  );
  const [config, setConfig] = useState<PdfNamingConfig>(() => savedConfig);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [previewDialogOpen, setPreviewDialogOpen] = useState(false);
  const [remoteValidation, setRemoteValidation] = useState<PdfNamingValidationResult | null>(null);
  const [remoteError, setRemoteError] = useState('');
  const [validationPending, setValidationPending] = useState(false);
  const [savedSignature, setSavedSignature] = useState(initialSavedSignature);

  const sectionRef = useRef<HTMLDivElement | null>(null);
  const configRef = useRef(config);
  const onChangeRef = useRef(onChange);
  const savedSignatureRef = useRef(initialSavedSignature);
  configRef.current = config;
  onChangeRef.current = onChange;

  // Sync from parent when settings are hydrated or changed externally, but never
  // clobber the draft while the user is editing inside this section.
  useEffect(() => {
    const nextSignature = pdfNamingConfigSignature(savedConfig);
    if (nextSignature === savedSignatureRef.current) {
      setSavedSignature(nextSignature);
      return;
    }
    const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
    const editingInside = Boolean(activeElement && sectionRef.current?.contains(activeElement));
    savedSignatureRef.current = nextSignature;
    setSavedSignature(nextSignature);
    if (!editingInside) {
      configRef.current = savedConfig;
      setConfig(savedConfig);
    }
  }, [savedConfig]);

  const localErrors = useMemo(() => validatePdfNamingConfigLocally(config), [config]);
  const configKey = useMemo(() => pdfNamingConfigSignature(config), [config]);

  useEffect(() => {
    let cancelled = false;
    const requestConfig = configRef.current;
    setValidationPending(true);
    setRemoteError('');
    const timer = window.setTimeout(() => {
      void validateLibraryPdfNamingConfig({ config: requestConfig })
        .then((result) => {
          if (cancelled) return;
          setRemoteValidation(result);
          setRemoteError('');
          if (result.valid) {
            const normalized = result.normalized;
            const normalizedSignature = pdfNamingConfigSignature(normalized);
            if (normalizedSignature !== savedSignatureRef.current) {
              savedSignatureRef.current = normalizedSignature;
              setSavedSignature(normalizedSignature);
              onChangeRef.current(buildPdfNamingSettingsPatch(normalized));
            }
          }
        })
        .catch((nextError) => {
          if (cancelled) return;
          setRemoteValidation(null);
          setRemoteError(nextError instanceof Error ? nextError.message : String(nextError));
        })
        .finally(() => {
          if (!cancelled) setValidationPending(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [configKey]);

  const applyPatch = (patch: Partial<PdfNamingConfig>) => {
    const next = updatePdfNamingConfig(configRef.current, patch);
    configRef.current = next;
    setConfig(next);
  };

  const handlePresetChange = (preset: PdfNamingPreset) => {
    const next = applyPdfNamingPreset(configRef.current, preset);
    configRef.current = next;
    setConfig(next);
  };

  const insertPlaceholder = (
    field: 'originalTemplate' | 'translatedTemplate',
    inputId: string,
    token: string,
  ) => {
    if (disabled) return;
    const input = typeof document !== 'undefined'
      ? (document.getElementById(inputId) as HTMLInputElement | null)
      : null;
    const currentValue = field === 'originalTemplate'
      ? configRef.current.originalTemplate
      : configRef.current.translatedTemplate;
    const inserted = insertPlaceholderAtSelection(
      currentValue,
      token,
      input?.selectionStart ?? currentValue.length,
      input?.selectionEnd ?? currentValue.length,
    );
    applyPatch({ [field]: inserted.value } as Partial<PdfNamingConfig>);
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        const nextInput = document.getElementById(inputId) as HTMLInputElement | null;
        nextInput?.focus();
        nextInput?.setSelectionRange(inserted.selectionStart, inserted.selectionEnd);
      });
    }
  };

  const handleAddRule = (preset?: RegexRulePreset) => {
    if (disabled) return;
    const current = configRef.current;
    if (current.regexRules.length >= PDF_NAMING_MAX_REGEX_RULES) return;
    const name = preset
      ? l(preset.nameZh, preset.nameEn)
      : l('自定义规则', 'Custom rule');
    const rule = createRegexRule({
      name,
      ...(preset
        ? {
            scope: preset.scope,
            applyTo: preset.applyTo,
            pattern: preset.pattern,
            flags: preset.flags,
            replacement: preset.replacement,
          }
        : {}),
    });
    const next = addRegexRule(current, rule);
    configRef.current = next;
    setConfig(next);
  };

  const applyRulePatch = (ruleId: string, patch: Partial<PdfFilenameRegexRule>) => {
    const next = updateRegexRule(configRef.current, ruleId, patch);
    configRef.current = next;
    setConfig(next);
  };

  const handleRemoveRule = (ruleId: string) => {
    const next = removeRegexRule(configRef.current, ruleId);
    configRef.current = next;
    setConfig(next);
  };

  const handleMoveRule = (ruleId: string, direction: -1 | 1) => {
    const next = moveRegexRule(configRef.current, ruleId, direction);
    configRef.current = next;
    setConfig(next);
  };

  const validationMessages = useMemo(() => {
    const messages: Array<{ key: string; field: string; ruleId?: string; message: string }> = [];
    const seen = new Set<string>();
    for (const error of localErrors) {
      const rendered = l(error.messageZh, error.messageEn);
      const dedupKey = `${error.field}::${error.ruleId ?? ''}::${rendered.trim()}`;
      seen.add(dedupKey);
      seen.add(`${error.field}::${error.ruleId ?? ''}::${error.messageZh.trim()}`);
      seen.add(`${error.field}::${error.ruleId ?? ''}::${error.messageEn.trim()}`);
      messages.push({
        key: dedupKey,
        field: error.field,
        ruleId: error.ruleId,
        message: rendered,
      });
    }
    for (const remote of remoteValidation?.errors ?? []) {
      const dedupKey = `${remote.field}::${remote.ruleId ?? ''}::${remote.message.trim()}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      messages.push({
        key: dedupKey,
        field: remote.field,
        ruleId: remote.ruleId,
        message: remote.message,
      });
    }
    return messages;
  }, [l, localErrors, remoteValidation]);

  const fieldErrors = useMemo(() => {
    const byRule = new Map<string, string[]>();
    for (const entry of validationMessages) {
      if (entry.field === 'regexRules' && entry.ruleId) {
        const list = byRule.get(entry.ruleId) ?? [];
        list.push(entry.message);
        byRule.set(entry.ruleId, list);
      }
    }
    return { byRule };
  }, [validationMessages]);

  const hasErrors = validationMessages.length > 0 || localErrors.length > 0;
  const hasUnsavedChanges = configKey !== savedSignature;
  const templateErrorsFor = (field: string) => validationMessages.some(
    (entry) => entry.field === field,
  );
  const canPreview = !disabled && localErrors.length === 0;

  return (
    <div ref={sectionRef} className="space-y-4 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h5 className="text-[13px] font-medium text-[var(--pq-text)]">
            {l('PDF 文件名规范化与正则清洗', 'PDF filename normalization & regex cleanup')}
          </h5>
          <p className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
            {l(
              '统一管理原版与译版 PDF 的命名模板、格式预算、内置噪声清洗与自定义正则规则。修改在校验通过后自动保存。',
              'Manage original and translated PDF templates, formatting budgets, built-in noise cleanup, and custom regex rules. Valid changes are saved automatically.',
            )}
          </p>
        </div>
        <span
          className={[
            'shrink-0 rounded-[var(--pq-radius-sm)] border px-2 py-0.5 text-[11px] font-medium',
            hasErrors
              ? 'border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]'
              : validationPending
                ? 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]'
                : hasUnsavedChanges
                  ? 'border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]'
                  : 'border-[color-mix(in_srgb,var(--pq-success)_32%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]',
          ].join(' ')}
        >
          {hasErrors
            ? l('配置有误', 'Invalid configuration')
            : validationPending
              ? l('校验中…', 'Validating…')
              : hasUnsavedChanges
                ? l('等待保存', 'Pending save')
                : l('已自动保存', 'Saved automatically')}
        </span>
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="pq-pref-pdf-naming-preset"
          className="block text-[13px] font-medium text-[var(--pq-text)]"
        >
          {l('命名预设', 'Naming preset')}
        </label>
        <div className="grid gap-2 sm:grid-cols-[minmax(0,240px)_minmax(0,1fr)] sm:items-center">
          <SettingsSelect
            id="pq-pref-pdf-naming-preset"
            value={config.preset}
            disabled={disabled}
            onChange={(event) => handlePresetChange(event.target.value as PdfNamingPreset)}
            className="px-2.5 py-1.5 text-xs"
          >
            {PDF_NAMING_PRESET_VALUES.map((preset) => (
              <option key={preset} value={preset}>
                {l(PRESET_LABELS[preset].zh, PRESET_LABELS[preset].en)}
              </option>
            ))}
          </SettingsSelect>
          <p className="text-xs leading-5 text-[var(--pq-text-muted)]">
            {l(PRESET_DESCRIPTIONS[config.preset].zh, PRESET_DESCRIPTIONS[config.preset].en)}
          </p>
        </div>
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="pq-pref-file-naming-rule"
          className="block text-[13px] font-medium text-[var(--pq-text)]"
        >
          {l('原版 PDF 命名模板', 'Original PDF naming template')}
        </label>
        <SettingsInput
          id="pq-pref-file-naming-rule"
          value={config.originalTemplate}
          disabled={disabled}
          aria-invalid={templateErrorsFor('originalTemplate')}
          onChange={(event) => applyPatch({ originalTemplate: event.target.value })}
          placeholder="{year}_{authorLast}_{title}"
          className="px-2.5 py-1.5 font-mono text-xs"
        />
        <PlaceholderChips
          tokens={ORIGINAL_TEMPLATE_PLACEHOLDERS}
          label={l('插入占位符', 'Insert placeholder')}
          disabled={disabled}
          l={l}
          onInsert={(token) => insertPlaceholder('originalTemplate', 'pq-pref-file-naming-rule', token)}
        />
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="pq-pref-translated-naming-rule"
          className="block text-[13px] font-medium text-[var(--pq-text)]"
        >
          {l('译版 PDF 命名模板', 'Translated PDF naming template')}
        </label>
        <SettingsInput
          id="pq-pref-translated-naming-rule"
          value={config.translatedTemplate}
          disabled={disabled}
          aria-invalid={templateErrorsFor('translatedTemplate')}
          onChange={(event) => applyPatch({ translatedTemplate: event.target.value })}
          placeholder="{originalStem}_{language}"
          className="px-2.5 py-1.5 font-mono text-xs"
        />
        <PlaceholderChips
          tokens={TRANSLATED_TEMPLATE_PLACEHOLDERS}
          label={l('插入占位符', 'Insert placeholder')}
          disabled={disabled}
          l={l}
          onInsert={(token) => insertPlaceholder('translatedTemplate', 'pq-pref-translated-naming-rule', token)}
        />
        <label className="inline-flex cursor-pointer items-start gap-2 text-xs text-[var(--pq-text)]">
          <input
            type="checkbox"
            checked={config.preferChineseTitleForTranslated}
            disabled={disabled}
            onChange={(event) => applyPatch({ preferChineseTitleForTranslated: event.target.checked })}
            className="mt-0.5 shrink-0 accent-[var(--pq-accent)]"
          />
          <span>
            <span className="block font-medium">{l('中文译版优先使用中文标题', 'Prefer Chinese title for Chinese translated PDFs')}</span>
            <span className="mt-0.5 block text-[11px] leading-4 text-[var(--pq-text-muted)]">
              {l('中文译版存在中文标题时，模板中的 {title} 优先取中文标题。', 'When a Chinese translated PDF has a Chinese title, {title} uses it first.')}
            </span>
          </span>
        </label>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-[var(--pq-text-muted)]">
            {l('冲突后缀策略', 'Conflict suffix policy')}
          </span>
          <SettingsSelect
            id="pq-pref-pdf-suffix-policy"
            value={config.stableIdSuffixPolicy}
            disabled={disabled}
            onChange={(event) => applyPatch({
              stableIdSuffixPolicy: event.target.value as PdfNamingConfig['stableIdSuffixPolicy'],
            })}
            className="px-2.5 py-1.5 text-xs"
          >
            <option value="on-conflict">{l('仅冲突时补短 ID', 'Short ID on conflict')}</option>
            <option value="always">{l('始终附加稳定短 ID', 'Always append stable short ID')}</option>
          </SettingsSelect>
        </label>
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-[var(--pq-text-muted)]">
            {l('连接符', 'Separator')}
          </span>
          <SettingsSelect
            id="pq-pref-pdf-separator"
            value={config.separator}
            disabled={disabled}
            onChange={(event) => applyPatch({
              separator: event.target.value as PdfNamingConfig['separator'],
            })}
            className="px-2.5 py-1.5 text-xs"
          >
            <option value="_">{l('下划线 _', 'Underscore _')}</option>
            <option value="-">{l('连字符 -', 'Hyphen -')}</option>
            <option value=" ">{l('空格', 'Space')}</option>
          </SettingsSelect>
        </label>
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-[var(--pq-text-muted)]">
            {l('作者格式', 'Author style')}
          </span>
          <SettingsSelect
            id="pq-pref-pdf-author-style"
            value={config.authorStyle}
            disabled={disabled}
            onChange={(event) => applyPatch({
              authorStyle: event.target.value as PdfNamingConfig['authorStyle'],
            })}
            className="px-2.5 py-1.5 text-xs"
          >
            <option value="first-surname">{l('第一作者姓氏', 'First author surname')}</option>
            <option value="first-full">{l('第一作者完整姓名', 'First author full name')}</option>
            <option value="first-et-al">{l('第一作者 et al.', 'First author et al.')}</option>
          </SettingsSelect>
        </label>
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-[var(--pq-text-muted)]">
            {l('标题大小写', 'Title case')}
          </span>
          <SettingsSelect
            id="pq-pref-pdf-title-case"
            value={config.titleCase}
            disabled={disabled}
            onChange={(event) => applyPatch({
              titleCase: event.target.value as PdfNamingConfig['titleCase'],
            })}
            className="px-2.5 py-1.5 text-xs"
          >
            <option value="preserve">{l('保留原样', 'Preserve')}</option>
            <option value="lower">{l('小写', 'lowercase')}</option>
            <option value="title">{l('词首大写', 'Title Case')}</option>
          </SettingsSelect>
        </label>
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-[var(--pq-text-muted)]">
            {l(`最大文件名长度（${PDF_NAMING_MAX_LENGTH_MIN}–${PDF_NAMING_MAX_LENGTH_MAX}）`, `Max filename length (${PDF_NAMING_MAX_LENGTH_MIN}–${PDF_NAMING_MAX_LENGTH_MAX})`)}
          </span>
          <SettingsInput
            id="pq-pref-pdf-max-length"
            type="number"
            min={PDF_NAMING_MAX_LENGTH_MIN}
            max={PDF_NAMING_MAX_LENGTH_MAX}
            step={1}
            value={String(config.maxLength)}
            disabled={disabled}
            onChange={(event) => {
              const raw = event.target.value.trim();
              const parsed = raw === '' ? 0 : Number(raw);
              applyPatch({ maxLength: Number.isFinite(parsed) ? Math.trunc(parsed) : 0 });
            }}
            className="px-2.5 py-1.5 text-xs"
          />
        </label>
      </div>

      {validationMessages.length > 0 ? (
        <div
          role="alert"
          className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-danger)]"
        >
          <div className="font-medium">
            {l('命名配置存在校验错误', 'Naming configuration has validation errors')}
          </div>
          <ul className="mt-1 space-y-0.5">
            {validationMessages.map((entry) => (
              <li key={entry.key}>· {entry.message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)]">
        <button
          type="button"
          aria-expanded={rulesOpen}
          aria-controls="pq-pref-pdf-regex-rules"
          onClick={() => setRulesOpen((current) => !current)}
          className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-[var(--pq-text)]"
        >
          <span>
            {l('正则清洗规则', 'Regex Cleanup Rules')}
            <span className="ml-1.5 font-normal text-[var(--pq-text-muted)]">
              ({config.regexRules.length})
            </span>
          </span>
          <span aria-hidden="true" className="text-[var(--pq-text-faint)]">
            {rulesOpen ? '▾' : '▸'}
          </span>
        </button>
        {rulesOpen ? (
          <div
            id="pq-pref-pdf-regex-rules"
            className="space-y-3 border-t border-[var(--pq-border-subtle)] px-3 py-3"
          >
            <label className="flex cursor-pointer items-start gap-2 text-xs text-[var(--pq-text)]">
              <input
                type="checkbox"
                checked={config.builtinNoiseCleanup}
                disabled={disabled}
                onChange={(event) => applyPatch({ builtinNoiseCleanup: event.target.checked })}
                className="mt-0.5 shrink-0 accent-[var(--pq-accent)]"
              />
              <span>
                <span className="block font-medium">{l('内置下载噪声清洗', 'Built-in download noise cleanup')}</span>
                <span className="mt-0.5 block text-[11px] leading-4 text-[var(--pq-text-muted)]">
                  {l(
                    '自动去除 1-s2.0-…、arXiv 编号、(1) 副本尾缀与旧版稳定后缀残留；仅在标题缺失回退原文件名时清洗。',
                    'Automatically strips 1-s2.0-…, arXiv IDs, (1) copy suffixes, and legacy stable suffix remnants when falling back to the source filename.',
                  )}
                </span>
              </span>
            </label>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                disabled={disabled || config.regexRules.length >= PDF_NAMING_MAX_REGEX_RULES}
                onClick={() => handleAddRule()}
                size="sm" className="disabled:opacity-50"
              >
                ＋ {l('添加规则', 'Add rule')}
              </Button>
              <span className="text-[11px] text-[var(--pq-text-muted)]">
                {l('常用预设：', 'Quick presets:')}
              </span>
              {REGEX_RULE_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  disabled={disabled || config.regexRules.length >= PDF_NAMING_MAX_REGEX_RULES}
                  onClick={() => handleAddRule(preset)}
                  title={l(
                    `正则 ${preset.pattern} → ${preset.replacement || '（空）'}`,
                    `Regex ${preset.pattern} → ${preset.replacement || '(empty)'}`,
                  )}
                  className="pq-chip px-2 py-0.5 text-[11px] transition hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)] disabled:opacity-50"
                >
                  ＋ {l(preset.nameZh, preset.nameEn)}
                </button>
              ))}
              {config.regexRules.length >= PDF_NAMING_MAX_REGEX_RULES ? (
                <span role="alert" className="text-[11px] text-[var(--pq-warning)]">
                  {l(`最多支持 ${PDF_NAMING_MAX_REGEX_RULES} 条规则`, `Up to ${PDF_NAMING_MAX_REGEX_RULES} rules`)}
                </span>
              ) : null}
            </div>

            {config.regexRules.length === 0 ? (
              <p className="rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border)] px-3 py-3 text-xs text-[var(--pq-text-muted)]">
                {l('尚未添加自定义正则规则。规则按顺序作用于指定字段或最终基名。', 'No custom regex rules yet. Rules run in order against the selected field or the final stem.')}
              </p>
            ) : (
              <ol className="space-y-2">
                {config.regexRules.map((rule, index) => {
                  const ruleErrors = fieldErrors.byRule.get(rule.id) ?? [];
                  const ruleErrorId = `pq-pref-pdf-regex-rule-error-${rule.id}`;
                  return (
                    <li
                      key={rule.id}
                      className={[
                        'space-y-2 rounded-[var(--pq-radius-sm)] border bg-[var(--pq-surface-2)] p-2.5',
                        ruleErrors.length > 0
                          ? 'border-[color-mix(in_srgb,var(--pq-danger)_45%,transparent)]'
                          : 'border-[var(--pq-border)]',
                      ].join(' ')}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="shrink-0 font-mono text-[11px] text-[var(--pq-text-faint)]">
                          #{index + 1}
                        </span>
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--pq-text)]">
                          <input
                            type="checkbox"
                            checked={rule.enabled}
                            disabled={disabled}
                            onChange={(event) => applyRulePatch(rule.id, { enabled: event.target.checked })}
                            className="accent-[var(--pq-accent)]"
                          />
                          {l('启用', 'Enabled')}
                        </label>
                        <div className="min-w-[130px] flex-1">
                          <input
                            type="text"
                            value={rule.name}
                            disabled={disabled}
                            aria-label={l('规则名称', 'Rule name')}
                            placeholder={l('规则名称', 'Rule name')}
                            onChange={(event) => applyRulePatch(rule.id, { name: event.target.value })}
                            className="pq-input w-full px-2.5 py-1.5 text-xs"
                          />
                        </div>
                        <IconButton
                          size="sm"
                          disabled={disabled || index === 0}
                          onClick={() => handleMoveRule(rule.id, -1)}
                          aria-label={l(`上移规则 ${rule.name || index + 1}`, `Move rule ${rule.name || index + 1} up`)}
                          title={l('上移', 'Move up')}
                          className="disabled:opacity-40"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </IconButton>
                        <IconButton
                          size="sm"
                          disabled={disabled || index === config.regexRules.length - 1}
                          onClick={() => handleMoveRule(rule.id, 1)}
                          aria-label={l(`下移规则 ${rule.name || index + 1}`, `Move rule ${rule.name || index + 1} down`)}
                          title={l('下移', 'Move down')}
                          className="disabled:opacity-40"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </IconButton>
                        <IconButton
                          size="sm"
                          disabled={disabled}
                          onClick={() => handleRemoveRule(rule.id)}
                          aria-label={l(`删除规则 ${rule.name || index + 1}`, `Delete rule ${rule.name || index + 1}`)}
                          title={l('删除规则', 'Delete rule')}
                          className="text-[var(--pq-danger)] disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </IconButton>
                      </div>
                      <div className="flex flex-wrap items-start gap-2">
                        <label className="w-[112px] shrink-0 space-y-1">
                          <span className="block text-[11px] text-[var(--pq-text-muted)]">
                            {l('作用范围', 'Scope')}
                          </span>
                          <SettingsSelect
                            value={rule.scope}
                            disabled={disabled}
                            aria-label={l('作用范围', 'Scope')}
                            onChange={(event) => applyRulePatch(rule.id, { scope: event.target.value as PdfRegexScope })}
                            className="px-2 py-1.5 text-xs"
                          >
                            {REGEX_SCOPE_VALUES.map((scope) => (
                              <option key={scope} value={scope}>
                                {l(SCOPE_LABELS[scope].zh, SCOPE_LABELS[scope].en)}
                              </option>
                            ))}
                          </SettingsSelect>
                        </label>
                        <label className="w-[128px] shrink-0 space-y-1">
                          <span className="block text-[11px] text-[var(--pq-text-muted)]">
                            {l('适用对象', 'Apply to')}
                          </span>
                          <SettingsSelect
                            value={rule.applyTo}
                            disabled={disabled}
                            aria-label={l('适用对象', 'Apply to')}
                            onChange={(event) => applyRulePatch(rule.id, { applyTo: event.target.value as PdfRegexApplyTo })}
                            className="px-2 py-1.5 text-xs"
                          >
                            {REGEX_APPLY_TO_VALUES.map((applyTo) => (
                              <option key={applyTo} value={applyTo}>
                                {l(APPLY_TO_LABELS[applyTo].zh, APPLY_TO_LABELS[applyTo].en)}
                              </option>
                            ))}
                          </SettingsSelect>
                        </label>
                        <label className="min-w-[170px] flex-1 space-y-1">
                          <span className="block text-[11px] text-[var(--pq-text-muted)]">
                            {l('匹配正则', 'Pattern')}
                          </span>
                          <input
                            type="text"
                            value={rule.pattern}
                            disabled={disabled}
                            spellCheck={false}
                            aria-label={l('匹配正则表达式', 'Regex pattern')}
                            aria-invalid={ruleErrors.length > 0}
                            aria-describedby={ruleErrors.length > 0 ? ruleErrorId : undefined}
                            placeholder={l('例如 :\\s*.*$', 'e.g. :\\s*.*$')}
                            onChange={(event) => applyRulePatch(rule.id, { pattern: event.target.value })}
                            className="pq-input w-full px-2.5 py-1.5 font-mono text-xs"
                          />
                        </label>
                        <label className="w-[68px] shrink-0 space-y-1">
                          <span className="block text-[11px] text-[var(--pq-text-muted)]">
                            {l('标志', 'Flags')}
                          </span>
                          <input
                            type="text"
                            value={rule.flags}
                            disabled={disabled}
                            spellCheck={false}
                            aria-label={l('正则标志（仅允许 g、i、u）', 'Regex flags (g, i, u only)')}
                            title={l('仅允许 g、i、u 标志', 'Only the g, i, and u flags are allowed')}
                            placeholder="g"
                            onChange={(event) => applyRulePatch(rule.id, { flags: event.target.value })}
                            className="pq-input w-full px-2 py-1.5 font-mono text-xs"
                          />
                        </label>
                        <label className="min-w-[140px] flex-1 space-y-1">
                          <span className="block text-[11px] text-[var(--pq-text-muted)]">
                            {l('替换为', 'Replace with')}
                          </span>
                          <input
                            type="text"
                            value={rule.replacement}
                            disabled={disabled}
                            spellCheck={false}
                            aria-label={l('替换内容', 'Replacement')}
                            placeholder={l('留空表示删除匹配', 'Empty removes matches')}
                            onChange={(event) => applyRulePatch(rule.id, { replacement: event.target.value })}
                            className="pq-input w-full px-2.5 py-1.5 font-mono text-xs"
                          />
                        </label>
                      </div>
                      {ruleErrors.length > 0 ? (
                        <ul
                          id={ruleErrorId}
                          role="alert"
                          className="space-y-0.5 text-[11px] leading-4 text-[var(--pq-danger)]"
                        >
                          {ruleErrors.map((message) => (
                            <li key={message}>· {message}</li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        ) : null}
      </div>

      <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-[var(--pq-text)]">
            {l('实时试算预览', 'Live sample preview')}
          </span>
          <span className="text-[11px] text-[var(--pq-text-faint)]">
            {validationPending
              ? l('正在校验…', 'Validating…')
              : remoteValidation?.valid
                ? l('已校验通过', 'Validated')
                : l('等待校验', 'Waiting for validation')}
          </span>
        </div>
        {remoteValidation?.samples ? (
          <dl className="mt-2 grid gap-2 sm:grid-cols-3">
            <div className="min-w-0">
              <dt className="text-[11px] text-[var(--pq-text-muted)]">{l('原版 PDF', 'Original PDF')}</dt>
              <dd className="mt-0.5 break-all font-mono text-xs text-[var(--pq-text)]">
                {remoteValidation.samples.original}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-[11px] text-[var(--pq-text-muted)]">{l('中文译版 PDF', 'Chinese translated PDF')}</dt>
              <dd className="mt-0.5 break-all font-mono text-xs text-[var(--pq-text)]">
                {remoteValidation.samples.translated}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-[11px] text-[var(--pq-text-muted)]">
                {l('同语言对照译版 / 冲突示例', 'Same-language side-by-side / conflict sample')}
              </dt>
              <dd className="mt-0.5 break-all font-mono text-xs text-[var(--pq-text)]">
                {remoteValidation.samples.translatedSideBySide}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="mt-2 text-xs leading-5 text-[var(--pq-text-muted)]">
            {validationPending
              ? l('正在生成示例文件名…', 'Generating sample filenames…')
              : remoteError
                ? l(
                    '无法连接主进程生成实时预览；修正本地校验错误后可在保存时继续校验。',
                    'Cannot reach the main process for a live preview; fix local validation errors and the config is still validated on save.',
                  )
                : l('修正校验错误后将显示示例文件名。', 'Sample filenames appear once validation errors are fixed.')}
          </p>
        )}
        {remoteValidation?.warnings?.length ? (
          <ul className="mt-2 space-y-0.5 text-[11px] leading-4 text-[var(--pq-warning)]">
            {remoteValidation.warnings.map((warning, index) => (
              <li key={`${index}:${warning}`}>· {warning}</li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-[var(--pq-text-muted)]">
            {l('元数据更新后', 'After metadata update')}
          </span>
          <SettingsSelect
            id="pq-pref-pdf-sync-metadata"
            value={config.syncOnMetadataUpdate}
            disabled={disabled}
            onChange={(event) => applyPatch({
              syncOnMetadataUpdate: event.target.value as PdfNamingSyncPolicy,
            })}
            className="px-2.5 py-1.5 text-xs"
          >
            {(['off', 'prompt', 'auto'] as const).map((policy) => (
              <option key={policy} value={policy}>
                {l(SYNC_POLICY_LABELS[policy].zh, SYNC_POLICY_LABELS[policy].en)}
              </option>
            ))}
          </SettingsSelect>
        </label>
        <label className="block space-y-1">
          <span className="block text-[11px] font-medium text-[var(--pq-text-muted)]">
            {l('译版语言更新后', 'After translated-PDF language update')}
          </span>
          <SettingsSelect
            id="pq-pref-pdf-sync-translated"
            value={config.syncOnTranslatedLanguageUpdate}
            disabled={disabled}
            onChange={(event) => applyPatch({
              syncOnTranslatedLanguageUpdate: event.target.value as PdfNamingSyncPolicy,
            })}
            className="px-2.5 py-1.5 text-xs"
          >
            {(['off', 'prompt', 'auto'] as const).map((policy) => (
              <option key={policy} value={policy}>
                {l(SYNC_POLICY_LABELS[policy].zh, SYNC_POLICY_LABELS[policy].en)}
              </option>
            ))}
          </SettingsSelect>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={!canPreview}
          onClick={() => setPreviewDialogOpen(true)}
          variant="primary" className="disabled:opacity-50"
        >
          {l('预览并整理现有 PDF 文件名…', 'Preview & Normalize Existing PDF Filenames…')}
        </Button>
        <span className="text-[11px] leading-4 text-[var(--pq-text-muted)]">
          {l(
            '使用当前草稿规则预览全库受管 PDF，可勾选、执行并一键撤销。',
            'Preview managed PDFs across the library with the current draft rules, then apply or undo in one click.',
          )}
        </span>
      </div>

      <PdfFilenameNormalizeDialog
        open={previewDialogOpen}
        overrideConfig={canPreview ? config : undefined}
        onClose={() => setPreviewDialogOpen(false)}
      />
    </div>
  );
}
