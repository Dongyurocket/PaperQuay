import type {
  LibrarySettings,
  PdfAssetNameOperation,
  PdfAssetNamePlan,
  PdfAssetNamePlanRequest,
  PdfAssetOperationSummary,
  PdfAssetRenameApplyResult,
  PdfAssetRollbackResult,
  PdfFilenameRegexRule,
  PdfNamingConfig,
  PdfNamingPreset,
  PdfNamingSyncPolicy,
  PdfRegexApplyTo,
  PdfRegexScope,
  UpdatePaperRequest,
} from '../../types/library';

export const PDF_NAMING_MAX_LENGTH_MIN = 48;
export const PDF_NAMING_MAX_LENGTH_MAX = 180;
export const PDF_NAMING_MAX_REGEX_RULES = 30;
export const PDF_NAMING_MAX_REGEX_PATTERN_LENGTH = 200;
export const PDF_NAMING_MAX_REGEX_REPLACEMENT_LENGTH = 100;

export const PDF_NAMING_PRESET_VALUES: readonly PdfNamingPreset[] = [
  'clean-academic',
  'legacy-stable-hash',
  'citation-key',
  'custom',
];

export type PdfNamingPresetDefaults = Pick<
  PdfNamingConfig,
  | 'originalTemplate'
  | 'translatedTemplate'
  | 'stableIdSuffixPolicy'
  | 'authorStyle'
  | 'separator'
  | 'maxLength'
  | 'builtinNoiseCleanup'
>;

export const PDF_NAMING_PRESETS: Readonly<
  Record<Exclude<PdfNamingPreset, 'custom'>, PdfNamingPresetDefaults>
> = {
  'clean-academic': {
    originalTemplate: '{year}_{authorLast}_{title}',
    translatedTemplate: '{originalStem}_{language}',
    stableIdSuffixPolicy: 'on-conflict',
    authorStyle: 'first-surname',
    separator: '_',
    maxLength: 120,
    builtinNoiseCleanup: true,
  },
  'legacy-stable-hash': {
    originalTemplate: '{author}_{year}_{title}',
    translatedTemplate: '{author}_{year}_{title}',
    stableIdSuffixPolicy: 'always',
    authorStyle: 'first-full',
    separator: '_',
    maxLength: 100,
    builtinNoiseCleanup: false,
  },
  'citation-key': {
    originalTemplate: '{citationKey}',
    translatedTemplate: '{originalStem}_{language}',
    stableIdSuffixPolicy: 'on-conflict',
    authorStyle: 'first-surname',
    separator: '_',
    maxLength: 100,
    builtinNoiseCleanup: true,
  },
};

export const ORIGINAL_TEMPLATE_PLACEHOLDERS = [
  'year',
  'authorLast',
  'author',
  'authors',
  'title',
  'titleZh',
  'publication',
  'institution',
  'citationKey',
  'doi',
  'shortId',
] as const;

export const TRANSLATED_TEMPLATE_PLACEHOLDERS = [
  'originalStem',
  'language',
  'variant',
  'year',
  'authorLast',
  'title',
  'titleZh',
  'shortId',
] as const;

export const ALL_TEMPLATE_PLACEHOLDERS = new Set<string>([
  'author',
  'authorLast',
  'authors',
  'institution',
  'year',
  'title',
  'titleZh',
  'publication',
  'citationKey',
  'doi',
  'role',
  'language',
  'originalStem',
  'variant',
  'shortId',
]);

export const REGEX_SCOPE_VALUES: readonly PdfRegexScope[] = [
  'title',
  'titleZh',
  'author',
  'publication',
  'stem',
];

export const REGEX_APPLY_TO_VALUES: readonly PdfRegexApplyTo[] = [
  'both',
  'original',
  'translated',
];

export const PDF_SYNC_POLICY_VALUES: readonly PdfNamingSyncPolicy[] = [
  'off',
  'prompt',
  'auto',
];

const LEGACY_DEFAULT_RULE = '{author}_{year}_{title}';
const DEFAULT_ORIGINAL_TEMPLATE = '{year}_{authorLast}_{title}';
const DEFAULT_TRANSLATED_TEMPLATE = '{originalStem}_{language}';

export interface PdfNamingLocalError {
  field: string;
  ruleId?: string;
  messageZh: string;
  messageEn: string;
}

export type PdfPlanFilterTab =
  | 'all'
  | 'renameable'
  | 'original'
  | 'translated'
  | 'skipped';

export const PDF_PLAN_FILTER_TABS: readonly PdfPlanFilterTab[] = [
  'all',
  'renameable',
  'original',
  'translated',
  'skipped',
];

export type SelectAllState = 'none' | 'partial' | 'all';

export interface PdfPlanOperationSummary {
  total: number;
  renameable: number;
  renameableOriginal: number;
  renameableTranslated: number;
  unchanged: number;
  external: number;
  unauthorized: number;
  missing: number;
  blocked: number;
  shared: number;
}

export interface OperationStatusDisplay {
  code: string;
  labelZh: string;
  labelEn: string;
  tone: 'accent' | 'muted' | 'warning' | 'danger';
  detailZh: string;
  detailEn: string;
}

export type PdfNamingSyncEventKind = 'metadata' | 'translatedLanguage';

export interface PdfNamingSyncPrompt {
  paperIds: string[];
  roles?: Array<'original' | 'translated'>;
  renameCount: number;
  kind: PdfNamingSyncEventKind;
}

export function createDefaultPdfNamingConfig(): PdfNamingConfig {
  return {
    version: 1,
    preset: 'clean-academic',
    originalTemplate: DEFAULT_ORIGINAL_TEMPLATE,
    translatedTemplate: DEFAULT_TRANSLATED_TEMPLATE,
    preferChineseTitleForTranslated: false,
    stableIdSuffixPolicy: 'on-conflict',
    maxLength: 120,
    separator: '_',
    titleCase: 'preserve',
    authorStyle: 'first-surname',
    builtinNoiseCleanup: true,
    regexRules: [],
    syncOnMetadataUpdate: 'prompt',
    syncOnTranslatedLanguageUpdate: 'prompt',
  };
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeRegexFlagsInput(rawFlags: unknown): { normalized: string; valid: boolean } {
  const text = cleanText(rawFlags);
  if (!text) return { normalized: 'g', valid: true };
  const allowed = new Set(['g', 'i', 'u']);
  const seen = new Set<string>();
  for (const ch of text) {
    if (!allowed.has(ch)) {
      return { normalized: text, valid: false };
    }
    seen.add(ch);
  }
  return {
    normalized: ['g', 'i', 'u'].filter((ch) => seen.has(ch)).join(''),
    valid: true,
  };
}

function normalizeRule(raw: unknown, index: number): PdfFilenameRegexRule {
  const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const flagInfo = normalizeRegexFlagsInput(item.flags);
  const id = cleanText(item.id) || `rule_${index + 1}`;
  const name = cleanText(item.name) || `规则 ${index + 1}`;
  const scope = REGEX_SCOPE_VALUES.includes(item.scope as PdfRegexScope)
    ? (item.scope as PdfRegexScope)
    : 'title';
  const applyTo = REGEX_APPLY_TO_VALUES.includes(item.applyTo as PdfRegexApplyTo)
    ? (item.applyTo as PdfRegexApplyTo)
    : 'both';
  return {
    id,
    name,
    enabled: item.enabled !== false,
    scope,
    applyTo,
    pattern: typeof item.pattern === 'string' ? item.pattern : '',
    flags: flagInfo.valid ? flagInfo.normalized : cleanText(item.flags),
    replacement: typeof item.replacement === 'string' ? item.replacement : '',
  };
}

/**
 * Mirror the backend `resolvePdfNamingConfig` fallback rules so the settings UI
 * always renders a complete, editable config for both new and legacy libraries.
 */
export function resolveEffectivePdfNamingConfig(
  librarySettings?: Partial<Pick<LibrarySettings, 'fileNamingRule' | 'pdfNamingConfig'>> | null,
): PdfNamingConfig {
  const defaults = createDefaultPdfNamingConfig();
  const legacyRule = cleanText(librarySettings?.fileNamingRule);
  const stored = librarySettings?.pdfNamingConfig && typeof librarySettings.pdfNamingConfig === 'object'
    ? librarySettings.pdfNamingConfig
    : null;

  let base: PdfNamingConfig;
  if (stored) {
    base = { ...defaults, ...stored };
    if (!cleanText(stored.originalTemplate) && legacyRule) {
      base.originalTemplate = legacyRule;
    }
  } else if (legacyRule && legacyRule !== LEGACY_DEFAULT_RULE && legacyRule !== DEFAULT_ORIGINAL_TEMPLATE) {
    base = {
      ...defaults,
      preset: 'custom',
      originalTemplate: legacyRule,
    };
  } else {
    base = defaults;
  }

  const preset = PDF_NAMING_PRESET_VALUES.includes(base.preset) ? base.preset : 'custom';
  const maxLengthNumber = Number(base.maxLength);
  const maxLength = Number.isFinite(maxLengthNumber)
    ? Math.max(
        PDF_NAMING_MAX_LENGTH_MIN,
        Math.min(PDF_NAMING_MAX_LENGTH_MAX, Math.round(maxLengthNumber)),
      )
    : defaults.maxLength;
  const syncOnMetadataUpdate = PDF_SYNC_POLICY_VALUES.includes(base.syncOnMetadataUpdate)
    ? base.syncOnMetadataUpdate
    : 'prompt';
  const syncOnTranslatedLanguageUpdate = PDF_SYNC_POLICY_VALUES.includes(base.syncOnTranslatedLanguageUpdate)
    ? base.syncOnTranslatedLanguageUpdate
    : 'prompt';
  const rawRules = Array.isArray(base.regexRules) ? base.regexRules : [];

  return {
    version: 1,
    preset,
    originalTemplate: cleanText(base.originalTemplate) || DEFAULT_ORIGINAL_TEMPLATE,
    translatedTemplate: cleanText(base.translatedTemplate) || DEFAULT_TRANSLATED_TEMPLATE,
    preferChineseTitleForTranslated: Boolean(base.preferChineseTitleForTranslated),
    stableIdSuffixPolicy: base.stableIdSuffixPolicy === 'always' ? 'always' : 'on-conflict',
    maxLength,
    separator: base.separator === '-' || base.separator === ' ' ? base.separator : '_',
    titleCase: base.titleCase === 'lower' || base.titleCase === 'title' ? base.titleCase : 'preserve',
    authorStyle: base.authorStyle === 'first-full' || base.authorStyle === 'first-et-al'
      ? base.authorStyle
      : 'first-surname',
    builtinNoiseCleanup: base.builtinNoiseCleanup !== false,
    regexRules: rawRules
      .slice(0, PDF_NAMING_MAX_REGEX_RULES)
      .map((rule, index) => normalizeRule(rule, index)),
    syncOnMetadataUpdate,
    syncOnTranslatedLanguageUpdate,
  };
}

export function pdfNamingConfigSignature(config: PdfNamingConfig): string {
  return JSON.stringify({
    preset: config.preset,
    originalTemplate: config.originalTemplate,
    translatedTemplate: config.translatedTemplate,
    preferChineseTitleForTranslated: Boolean(config.preferChineseTitleForTranslated),
    stableIdSuffixPolicy: config.stableIdSuffixPolicy,
    maxLength: Number(config.maxLength),
    separator: config.separator,
    titleCase: config.titleCase,
    authorStyle: config.authorStyle,
    builtinNoiseCleanup: Boolean(config.builtinNoiseCleanup),
    regexRules: (config.regexRules ?? []).map((rule) => [
      rule.id,
      rule.name,
      Boolean(rule.enabled),
      rule.scope,
      rule.applyTo,
      rule.pattern,
      rule.flags,
      rule.replacement,
    ]),
    syncOnMetadataUpdate: config.syncOnMetadataUpdate,
    syncOnTranslatedLanguageUpdate: config.syncOnTranslatedLanguageUpdate,
  });
}

const PRESET_OWNED_KEYS = new Set<keyof PdfNamingConfig>([
  'originalTemplate',
  'translatedTemplate',
  'stableIdSuffixPolicy',
  'authorStyle',
  'separator',
  'maxLength',
  'builtinNoiseCleanup',
]);

/** Apply one of the built-in presets while preserving regex rules and sync policies. */
export function applyPdfNamingPreset(
  current: PdfNamingConfig,
  preset: PdfNamingPreset,
): PdfNamingConfig {
  if (preset === 'custom') {
    return { ...current, preset: 'custom' };
  }
  const defaults = PDF_NAMING_PRESETS[preset];
  return {
    ...current,
    preset,
    originalTemplate: defaults.originalTemplate,
    translatedTemplate: defaults.translatedTemplate,
    stableIdSuffixPolicy: defaults.stableIdSuffixPolicy,
    authorStyle: defaults.authorStyle,
    separator: defaults.separator,
    maxLength: defaults.maxLength,
    builtinNoiseCleanup: defaults.builtinNoiseCleanup,
  };
}

/** Patch a config; manual edits of preset-owned fields switch the preset to custom. */
export function updatePdfNamingConfig(
  current: PdfNamingConfig,
  patch: Partial<PdfNamingConfig>,
): PdfNamingConfig {
  const touchesPresetFields = (Object.keys(patch) as Array<keyof PdfNamingConfig>).some((key) =>
    PRESET_OWNED_KEYS.has(key),
  );
  const preset = patch.preset ?? (touchesPresetFields ? 'custom' : current.preset);
  return {
    ...current,
    ...patch,
    version: 1,
    preset,
    regexRules: patch.regexRules ?? current.regexRules,
  };
}

export function buildPdfNamingSettingsPatch(
  config: PdfNamingConfig,
): Pick<LibrarySettings, 'fileNamingRule' | 'pdfNamingConfig'> {
  return {
    fileNamingRule: config.originalTemplate,
    pdfNamingConfig: config,
  };
}

export function insertPlaceholderAtSelection(
  value: string,
  token: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { value: string; selectionStart: number; selectionEnd: number } {
  const raw = token.trim();
  const placeholder = raw.startsWith('{') && raw.endsWith('}')
    ? raw
    : `{${raw.replace(/^\{+|\}+$/g, '')}}`;
  const length = value.length;
  const rawStart = typeof selectionStart === 'number' && Number.isFinite(selectionStart)
    ? Math.trunc(selectionStart)
    : length;
  const rawEnd = typeof selectionEnd === 'number' && Number.isFinite(selectionEnd)
    ? Math.trunc(selectionEnd)
    : rawStart;
  const start = Math.max(0, Math.min(length, rawStart));
  const end = Math.max(start, Math.min(length, rawEnd));
  const nextValue = `${value.slice(0, start)}${placeholder}${value.slice(end)}`;
  const cursor = start + placeholder.length;
  return { value: nextValue, selectionStart: cursor, selectionEnd: cursor };
}

function validateTemplateLocally(
  template: string,
  field: 'originalTemplate' | 'translatedTemplate',
  allowOriginalStem: boolean,
): PdfNamingLocalError[] {
  const errors: PdfNamingLocalError[] = [];
  const trimmed = typeof template === 'string' ? template.trim() : '';
  if (!trimmed) {
    errors.push({
      field,
      messageZh: '命名模板不能为空',
      messageEn: 'Naming template cannot be empty',
    });
    return errors;
  }
  if (/[\\/]/.test(trimmed)) {
    errors.push({
      field,
      messageZh: '命名模板不能包含路径分隔符 / 或 \\',
      messageEn: 'Naming template cannot contain path separators / or \\',
    });
  }

  let depth = 0;
  let braceError = false;
  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index];
    if (ch === '{') {
      depth += 1;
      if (depth > 1) {
        errors.push({
          field,
          messageZh: '命名模板不允许嵌套花括号',
          messageEn: 'Nesting braces in the naming template is not allowed',
        });
        braceError = true;
        break;
      }
    } else if (ch === '}') {
      depth -= 1;
      if (depth < 0) {
        errors.push({
          field,
          messageZh: '命名模板包含多余的右花括号 }',
          messageEn: 'Naming template contains an unmatched closing brace }',
        });
        braceError = true;
        break;
      }
    }
  }
  if (!braceError && depth > 0) {
    errors.push({
      field,
      messageZh: '命名模板包含未闭合的左花括号 {',
      messageEn: 'Naming template contains an unclosed opening brace {',
    });
  }

  const placeholderRegex = /\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((match = placeholderRegex.exec(trimmed)) !== null) {
    const token = match[1];
    if (seen.has(token)) continue;
    seen.add(token);
    if (!ALL_TEMPLATE_PLACEHOLDERS.has(token)) {
      errors.push({
        field,
        messageZh: `不支持的占位符 {${token}}`,
        messageEn: `Unsupported PDF naming placeholder: {${token}}`,
      });
    } else if (token === 'originalStem' && !allowOriginalStem) {
      errors.push({
        field,
        messageZh: '{originalStem} 仅可用于译版 PDF 命名模板',
        messageEn: '{originalStem} can only be used in the translated PDF template',
      });
    }
  }

  return errors;
}

function isUnsafeRegexPatternLocally(pattern: string): { unsafe: boolean; messageZh?: string; messageEn?: string } {
  if (!pattern) {
    return {
      unsafe: true,
      messageZh: '正则表达式不能为空',
      messageEn: 'Regex pattern cannot be empty',
    };
  }
  if (pattern.length > PDF_NAMING_MAX_REGEX_PATTERN_LENGTH) {
    return {
      unsafe: true,
      messageZh: `正则表达式长度不能超过 ${PDF_NAMING_MAX_REGEX_PATTERN_LENGTH} 字符`,
      messageEn: `Regex pattern cannot exceed ${PDF_NAMING_MAX_REGEX_PATTERN_LENGTH} characters`,
    };
  }
  if (/\((?:[^()]|\([^()]*\))*[+*][^()]*\)[+*{]/.test(pattern)) {
    return {
      unsafe: true,
      messageZh: '存在嵌套量词（如 (a+)+），可能引发正则回溯卡顿',
      messageEn: 'Nested quantifiers (like (a+)+) can cause catastrophic backtracking',
    };
  }
  if (/\((?:[^()]|\([^()]*\))*\|[^()]*\)[+*{]/.test(pattern)) {
    return {
      unsafe: true,
      messageZh: '包含分支选择的分组不允许使用无界重复量词',
      messageEn: 'Alternation groups cannot use unbounded repetition',
    };
  }
  if (/(?:\.\*|\.\+){2,}/.test(pattern)) {
    return {
      unsafe: true,
      messageZh: '避免连续多个通配量词（.*.*）',
      messageEn: 'Avoid consecutive wildcard quantifiers (.*.*)',
    };
  }
  return { unsafe: false };
}

function validateRegexRulesLocally(rules: unknown): PdfNamingLocalError[] {
  const errors: PdfNamingLocalError[] = [];
  if (!Array.isArray(rules)) {
    errors.push({
      field: 'regexRules',
      messageZh: '正则规则必须是数组',
      messageEn: 'Regex rules must be an array',
    });
    return errors;
  }
  if (rules.length > PDF_NAMING_MAX_REGEX_RULES) {
    errors.push({
      field: 'regexRules',
      messageZh: `自定义正则规则最多支持 ${PDF_NAMING_MAX_REGEX_RULES} 条`,
      messageEn: `At most ${PDF_NAMING_MAX_REGEX_RULES} custom regex rules are supported`,
    });
  }
  rules.slice(0, PDF_NAMING_MAX_REGEX_RULES).forEach((rawRule, index) => {
    const rule = rawRule && typeof rawRule === 'object'
      ? (rawRule as Partial<PdfFilenameRegexRule>)
      : {};
    const ruleId = cleanText(rule.id) || `rule_${index + 1}`;
    const push = (messageZh: string, messageEn: string) => {
      errors.push({ field: 'regexRules', ruleId, messageZh, messageEn });
    };
    if (!REGEX_SCOPE_VALUES.includes(rule.scope as PdfRegexScope)) {
      push(`规则 #${index + 1} 作用范围无效`, `Rule #${index + 1} has an invalid scope`);
    }
    if (rule.applyTo !== undefined && !REGEX_APPLY_TO_VALUES.includes(rule.applyTo as PdfRegexApplyTo)) {
      push(`规则 #${index + 1} 适用对象无效`, `Rule #${index + 1} has an invalid apply target`);
    }
    const pattern = typeof rule.pattern === 'string' ? rule.pattern : '';
    const replacement = typeof rule.replacement === 'string' ? rule.replacement : '';
    if (replacement.length > PDF_NAMING_MAX_REGEX_REPLACEMENT_LENGTH) {
      push(
        `规则 #${index + 1} 替换内容不能超过 ${PDF_NAMING_MAX_REGEX_REPLACEMENT_LENGTH} 字符`,
        `Rule #${index + 1} replacement cannot exceed ${PDF_NAMING_MAX_REGEX_REPLACEMENT_LENGTH} characters`,
      );
    }
    const flagInfo = normalizeRegexFlagsInput(rule.flags);
    if (!flagInfo.valid) {
      push(
        `规则 #${index + 1} 仅支持 g、i、u 正则标志`,
        `Rule #${index + 1} only supports the g, i, and u regex flags`,
      );
    }
    const safety = isUnsafeRegexPatternLocally(pattern);
    if (safety.unsafe) {
      push(
        `规则 #${index + 1}：${safety.messageZh ?? '正则表达式不安全'}`,
        `Rule #${index + 1}: ${safety.messageEn ?? 'Unsafe regular expression'}`,
      );
    } else if (flagInfo.valid) {
      try {
        new RegExp(pattern, flagInfo.normalized);
      } catch (error) {
        push(
          `规则 #${index + 1} 正则语法无效：${error instanceof Error ? error.message : String(error)}`,
          `Rule #${index + 1} has invalid regex syntax: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  });
  return errors;
}

export function validatePdfNamingConfigLocally(config: PdfNamingConfig): PdfNamingLocalError[] {
  const errors: PdfNamingLocalError[] = [];
  errors.push(...validateTemplateLocally(config.originalTemplate, 'originalTemplate', false));
  errors.push(...validateTemplateLocally(config.translatedTemplate, 'translatedTemplate', true));

  const maxLength = Number(config.maxLength);
  if (
    !Number.isInteger(maxLength)
    || maxLength < PDF_NAMING_MAX_LENGTH_MIN
    || maxLength > PDF_NAMING_MAX_LENGTH_MAX
  ) {
    errors.push({
      field: 'maxLength',
      messageZh: `最大文件名长度必须为 ${PDF_NAMING_MAX_LENGTH_MIN}–${PDF_NAMING_MAX_LENGTH_MAX} 之间的整数`,
      messageEn: `Max filename length must be an integer between ${PDF_NAMING_MAX_LENGTH_MIN} and ${PDF_NAMING_MAX_LENGTH_MAX}`,
    });
  }
  if (config.separator !== '_' && config.separator !== '-' && config.separator !== ' ') {
    errors.push({
      field: 'separator',
      messageZh: '连接符仅支持 _、- 或空格',
      messageEn: 'Separator must be _, -, or a space',
    });
  }
  if (config.stableIdSuffixPolicy !== 'on-conflict' && config.stableIdSuffixPolicy !== 'always') {
    errors.push({
      field: 'stableIdSuffixPolicy',
      messageZh: '后缀策略仅支持 on-conflict 或 always',
      messageEn: 'Suffix policy must be on-conflict or always',
    });
  }
  if (config.titleCase !== 'preserve' && config.titleCase !== 'lower' && config.titleCase !== 'title') {
    errors.push({
      field: 'titleCase',
      messageZh: '标题大小写策略无效',
      messageEn: 'Invalid title-case policy',
    });
  }
  if (
    config.authorStyle !== 'first-surname'
    && config.authorStyle !== 'first-full'
    && config.authorStyle !== 'first-et-al'
  ) {
    errors.push({
      field: 'authorStyle',
      messageZh: '作者格式策略无效',
      messageEn: 'Invalid author-format style',
    });
  }
  if (!PDF_SYNC_POLICY_VALUES.includes(config.syncOnMetadataUpdate)) {
    errors.push({
      field: 'syncOnMetadataUpdate',
      messageZh: '元数据更新同步策略无效',
      messageEn: 'Invalid metadata sync policy',
    });
  }
  if (!PDF_SYNC_POLICY_VALUES.includes(config.syncOnTranslatedLanguageUpdate)) {
    errors.push({
      field: 'syncOnTranslatedLanguageUpdate',
      messageZh: '译版语言更新同步策略无效',
      messageEn: 'Invalid translated-language sync policy',
    });
  }
  errors.push(...validateRegexRulesLocally(config.regexRules));
  return errors;
}

export function createRegexRule(
  overrides: Partial<PdfFilenameRegexRule> = {},
): PdfFilenameRegexRule {
  const rawId = cleanText(overrides.id);
  const id = rawId || `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    name: overrides.name !== undefined ? overrides.name : 'Custom rule',
    enabled: overrides.enabled ?? true,
    scope: overrides.scope ?? 'title',
    applyTo: overrides.applyTo ?? 'both',
    pattern: overrides.pattern ?? '',
    flags: overrides.flags ?? 'g',
    replacement: overrides.replacement ?? '',
  };
}

export function addRegexRule(
  config: PdfNamingConfig,
  rule?: PdfFilenameRegexRule,
): PdfNamingConfig {
  if (config.regexRules.length >= PDF_NAMING_MAX_REGEX_RULES) {
    return config;
  }
  const nextRule = rule ?? createRegexRule();
  return {
    ...config,
    regexRules: [...config.regexRules, nextRule],
  };
}

export function updateRegexRule(
  config: PdfNamingConfig,
  ruleId: string,
  patch: Partial<PdfFilenameRegexRule>,
): PdfNamingConfig {
  let changed = false;
  const regexRules = config.regexRules.map((rule) => {
    if (rule.id !== ruleId) return rule;
    changed = true;
    return { ...rule, ...patch, id: rule.id };
  });
  if (!changed) return config;
  return { ...config, regexRules };
}

export function removeRegexRule(config: PdfNamingConfig, ruleId: string): PdfNamingConfig {
  const regexRules = config.regexRules.filter((rule) => rule.id !== ruleId);
  if (regexRules.length === config.regexRules.length) return config;
  return { ...config, regexRules };
}

export function moveRegexRule(
  config: PdfNamingConfig,
  ruleId: string,
  direction: -1 | 1,
): PdfNamingConfig {
  const index = config.regexRules.findIndex((rule) => rule.id === ruleId);
  const targetIndex = index + direction;
  if (index < 0 || targetIndex < 0 || targetIndex >= config.regexRules.length) {
    return config;
  }
  const regexRules = [...config.regexRules];
  const [moved] = regexRules.splice(index, 1);
  regexRules.splice(targetIndex, 0, moved);
  return { ...config, regexRules };
}

export function normalizeRegexFlagsText(rawFlags: string): string {
  const allowed = new Set(['g', 'i', 'u']);
  const seen = new Set<string>();
  for (const ch of rawFlags) {
    if (allowed.has(ch)) seen.add(ch);
  }
  return ['g', 'i', 'u'].filter((ch) => seen.has(ch)).join('');
}

export function isRenameableOperation(operation: PdfAssetNameOperation): boolean {
  if (operation.executionStatus) {
    return operation.executionStatus === 'rename';
  }
  return operation.action === 'rename-preview';
}

export function filterPlanOperations(
  operations: readonly PdfAssetNameOperation[],
  tab: PdfPlanFilterTab,
): PdfAssetNameOperation[] {
  switch (tab) {
    case 'renameable':
      return operations.filter(isRenameableOperation);
    case 'original':
      return operations.filter((operation) => isRenameableOperation(operation) && operation.role !== 'translated');
    case 'translated':
      return operations.filter((operation) => isRenameableOperation(operation) && operation.role === 'translated');
    case 'skipped':
      return operations.filter((operation) => (
        !isRenameableOperation(operation) && operation.executionStatus !== 'unchanged'
      ));
    case 'all':
    default:
      return [...operations];
  }
}

export function getDefaultSelectedAttachmentIds(
  operations: readonly PdfAssetNameOperation[],
): string[] {
  return operations
    .filter(isRenameableOperation)
    .map((operation) => operation.attachmentId);
}

export function getRenameableAttachmentIds(
  plan: PdfAssetNamePlan | null | undefined,
): string[] {
  if (!plan || !Array.isArray(plan.operations)) return [];
  return getDefaultSelectedAttachmentIds(plan.operations);
}

export function computeSelectAllState(
  operations: readonly PdfAssetNameOperation[],
  selectedIds: ReadonlySet<string>,
): SelectAllState {
  const renameable = operations.filter(isRenameableOperation);
  if (renameable.length === 0) return 'none';
  let selectedCount = 0;
  for (const operation of renameable) {
    if (selectedIds.has(operation.attachmentId)) selectedCount += 1;
  }
  if (selectedCount === 0) return 'none';
  if (selectedCount === renameable.length) return 'all';
  return 'partial';
}

export function summarizePlanOperations(
  operations: readonly PdfAssetNameOperation[],
): PdfPlanOperationSummary {
  const summary: PdfPlanOperationSummary = {
    total: operations.length,
    renameable: 0,
    renameableOriginal: 0,
    renameableTranslated: 0,
    unchanged: 0,
    external: 0,
    unauthorized: 0,
    missing: 0,
    blocked: 0,
    shared: 0,
  };
  for (const operation of operations) {
    if (isRenameableOperation(operation)) {
      summary.renameable += 1;
      if (operation.role === 'translated') summary.renameableTranslated += 1;
      else summary.renameableOriginal += 1;
      continue;
    }
    switch (operation.executionStatus) {
      case 'skipped-external':
        summary.external += 1;
        break;
      case 'skipped-unauthorized':
        summary.unauthorized += 1;
        break;
      case 'skipped-missing':
        summary.missing += 1;
        break;
      case 'blocked-active-job':
        summary.blocked += 1;
        break;
      case 'skipped-shared':
        summary.shared += 1;
        break;
      case 'unchanged':
      default:
        if (operation.action === 'unchanged') summary.unchanged += 1;
        break;
    }
  }
  return summary;
}

export function getOperationStatusDisplay(
  operation: PdfAssetNameOperation,
): OperationStatusDisplay {
  switch (operation.executionStatus) {
    case 'rename':
      return {
        code: 'rename',
        labelZh: '可改名',
        labelEn: 'Renameable',
        tone: 'accent',
        detailZh: operation.isCaseOnlyRename ? '仅大小写规范化（两阶段改名）' : '将按当前规则规范化文件名',
        detailEn: operation.isCaseOnlyRename ? 'Case-only normalization (two-stage rename)' : 'Filename will be normalized to the rule',
      };
    case 'unchanged':
      return {
        code: 'unchanged',
        labelZh: '已合规',
        labelEn: 'Already compliant',
        tone: 'muted',
        detailZh: '已符合当前命名规则',
        detailEn: 'Already matches the current naming rule',
      };
    case 'skipped-external':
      return {
        code: 'skipped-external',
        labelZh: '外部文件不改名',
        labelEn: 'External file unchanged',
        tone: 'muted',
        detailZh: '文件不在受管目录内，不会改名',
        detailEn: 'File is outside the managed folders and will not be renamed',
      };
    case 'skipped-unauthorized':
      return {
        code: 'skipped-unauthorized',
        labelZh: '目录未授权',
        labelEn: 'Directory not authorized',
        tone: 'warning',
        detailZh: '目录未获得写入授权，请在设置中重新选择目录',
        detailEn: 'Folder write access is not authorized; re-select the folder in settings',
      };
    case 'skipped-missing':
      return {
        code: 'skipped-missing',
        labelZh: '文件缺失',
        labelEn: 'File missing',
        tone: 'warning',
        detailZh: '磁盘文件缺失，请先重新定位附件',
        detailEn: 'The file is missing on disk; relocate the attachment first',
      };
    case 'blocked-active-job':
      return {
        code: 'blocked-active-job',
        labelZh: '翻译任务进行中',
        labelEn: 'Translation in progress',
        tone: 'warning',
        detailZh: '该文献正在执行 RetainPDF 翻译任务，已暂时跳过',
        detailEn: 'A RetainPDF translation job is running for this paper; skipped for now',
      };
    case 'skipped-shared':
      return {
        code: 'skipped-shared',
        labelZh: '共享文件',
        labelEn: 'Shared file',
        tone: 'warning',
        detailZh: '多条附件共享同一物理文件，已跳过以避免悬空引用',
        detailEn: 'Multiple attachments share this file; skipped to avoid dangling references',
      };
    default:
      return {
        code: operation.action === 'unchanged' ? 'unchanged' : 'skipped',
        labelZh: operation.action === 'unchanged' ? '已合规' : '跳过',
        labelEn: operation.action === 'unchanged' ? 'Already compliant' : 'Skipped',
        tone: operation.action === 'unchanged' ? 'muted' : 'warning',
        detailZh: operation.action === 'unchanged' ? '已符合当前命名规则' : '已跳过',
        detailEn: operation.action === 'unchanged' ? 'Already matches the current naming rule' : 'Skipped',
      };
  }
}

export function findInterruptedOperation(
  operations: readonly PdfAssetOperationSummary[],
): PdfAssetOperationSummary | null {
  if (!Array.isArray(operations)) return null;
  return operations.find((operation) => (
    operation.status === 'running' || operation.hasPendingTempFiles
  )) ?? null;
}

export function findLatestUndoableOperation(
  operations: readonly PdfAssetOperationSummary[],
): PdfAssetOperationSummary | null {
  if (!Array.isArray(operations)) return null;
  return [...operations]
    .sort((left, right) => (
      (right.updatedAt || right.createdAt) - (left.updatedAt || left.createdAt)
    ))
    .find((operation) => (
      (operation.status === 'completed' || operation.status === 'partial')
      && operation.renamedCount > 0
      && !operation.hasPendingTempFiles
    )) ?? null;
}

export function resolvePdfNamingSyncPolicy(
  config: PdfNamingConfig | null | undefined,
  kind: PdfNamingSyncEventKind,
): PdfNamingSyncPolicy {
  if (!config || typeof config !== 'object') return 'prompt';
  const value = kind === 'metadata'
    ? config.syncOnMetadataUpdate
    : config.syncOnTranslatedLanguageUpdate;
  return PDF_SYNC_POLICY_VALUES.includes(value) ? value : 'prompt';
}

export function shouldRunPdfNamingSync(
  policy: PdfNamingSyncPolicy,
  demoMode: boolean,
): boolean {
  return !demoMode && policy !== 'off';
}

export function buildPdfNamingSyncScope(
  paperIds: readonly string[],
  kind: PdfNamingSyncEventKind,
): PdfAssetNamePlanRequest {
  const uniqueIds = [...new Set(paperIds.map((id) => String(id ?? '').trim()).filter(Boolean))];
  const scope: PdfAssetNamePlanRequest = { paperIds: uniqueIds };
  if (kind === 'translatedLanguage') {
    scope.roles = ['translated'];
  }
  return scope;
}

const METADATA_NAMING_FIELDS: ReadonlyArray<keyof UpdatePaperRequest> = [
  'title',
  'titleZh',
  'year',
  'publication',
  'doi',
  'institution',
  'publisher',
  'authors',
  'authorDetails',
  'citationKey',
  'language',
];

export function shouldTriggerPdfNamingSyncForMetadataRequest(
  request: UpdatePaperRequest | null | undefined,
): boolean {
  if (!request || typeof request !== 'object') return false;
  return METADATA_NAMING_FIELDS.some((key) => (
    Object.prototype.hasOwnProperty.call(request, key) && request[key] !== undefined
  ));
}

export function isRollbackResult(
  result: PdfAssetRenameApplyResult | PdfAssetRollbackResult,
): result is PdfAssetRollbackResult {
  return Object.prototype.hasOwnProperty.call(result, 'rolledBackCount');
}

export function getRenameItemStateDisplay(state: string): {
  labelZh: string;
  labelEn: string;
  tone: 'accent' | 'muted' | 'success' | 'warning' | 'danger';
} {
  switch (state) {
    case 'renamed':
      return { labelZh: '已改名', labelEn: 'Renamed', tone: 'success' };
    case 'rolled-back':
      return { labelZh: '已撤销', labelEn: 'Rolled back', tone: 'success' };
    case 'unchanged':
      return { labelZh: '未变化', labelEn: 'Unchanged', tone: 'muted' };
    case 'skipped':
      return { labelZh: '已跳过', labelEn: 'Skipped', tone: 'warning' };
    case 'failed-locked':
      return { labelZh: '文件被占用', labelEn: 'File locked', tone: 'danger' };
    case 'rollback-conflict':
      return { labelZh: '回滚冲突', labelEn: 'Rollback conflict', tone: 'danger' };
    case 'failed':
    default:
      return { labelZh: '失败', labelEn: 'Failed', tone: 'danger' };
  }
}
