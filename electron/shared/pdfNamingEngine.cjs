'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_PLACEHOLDERS = Object.freeze([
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
const ALLOWED_PLACEHOLDER_SET = new Set(ALLOWED_PLACEHOLDERS);

const ALLOWED_REGEX_SCOPES = Object.freeze(['title', 'titleZh', 'author', 'publication', 'stem']);
const ALLOWED_REGEX_SCOPE_SET = new Set(ALLOWED_REGEX_SCOPES);

const ALLOWED_REGEX_APPLY_TO = Object.freeze(['both', 'original', 'translated']);
const ALLOWED_REGEX_APPLY_TO_SET = new Set(ALLOWED_REGEX_APPLY_TO);

const ALLOWED_PRESETS = new Set(['clean-academic', 'legacy-stable-hash', 'citation-key', 'custom']);
const ALLOWED_SEPARATORS = new Set(['_', '-', ' ']);
const ALLOWED_SUFFIX_POLICIES = new Set(['on-conflict', 'always']);
const ALLOWED_TITLE_CASES = new Set(['preserve', 'lower', 'title']);
const ALLOWED_AUTHOR_STYLES = new Set(['first-surname', 'first-full', 'first-et-al']);
const ALLOWED_SYNC_POLICIES = new Set(['off', 'prompt', 'auto']);

const MAX_REGEX_RULES = 30;
const MAX_REGEX_PATTERN_LENGTH = 200;
const MAX_REGEX_REPLACEMENT_LENGTH = 100;
const MAX_REGEX_INPUT_LENGTH = 512;
const MIN_FILENAME_LENGTH = 48;
const MAX_FILENAME_LENGTH = 180;
const DEFAULT_MAX_FILENAME_LENGTH = 120;
const WINDOWS_SAFE_PATH_BUDGET = 240;

const LEGACY_DEFAULT_RULE = '{author}_{year}_{title}';
const DEFAULT_ORIGINAL_TEMPLATE = '{year}_{authorLast}_{title}';
const DEFAULT_TRANSLATED_TEMPLATE = '{originalStem}_{language}';
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const CJK_CHAR_PATTERN = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const AUTHOR_GENERATIONAL_SUFFIX = /^(?:jr|sr|ii|iii|iv|phd|md)\.?$/i;

const PDF_NAMING_PRESETS = Object.freeze({
  'clean-academic': Object.freeze({
    preset: 'clean-academic',
    originalTemplate: DEFAULT_ORIGINAL_TEMPLATE,
    translatedTemplate: DEFAULT_TRANSLATED_TEMPLATE,
    preferChineseTitleForTranslated: false,
    stableIdSuffixPolicy: 'on-conflict',
    maxLength: DEFAULT_MAX_FILENAME_LENGTH,
    separator: '_',
    titleCase: 'preserve',
    authorStyle: 'first-surname',
    builtinNoiseCleanup: true,
  }),
  'legacy-stable-hash': Object.freeze({
    preset: 'legacy-stable-hash',
    originalTemplate: LEGACY_DEFAULT_RULE,
    translatedTemplate: LEGACY_DEFAULT_RULE,
    preferChineseTitleForTranslated: false,
    stableIdSuffixPolicy: 'always',
    maxLength: 100,
    separator: '_',
    titleCase: 'preserve',
    authorStyle: 'first-full',
    builtinNoiseCleanup: false,
  }),
  'citation-key': Object.freeze({
    preset: 'citation-key',
    originalTemplate: '{citationKey}',
    translatedTemplate: DEFAULT_TRANSLATED_TEMPLATE,
    preferChineseTitleForTranslated: false,
    stableIdSuffixPolicy: 'on-conflict',
    maxLength: 100,
    separator: '_',
    titleCase: 'preserve',
    authorStyle: 'first-surname',
    builtinNoiseCleanup: true,
  }),
});

/**
 * @typedef {'clean-academic' | 'legacy-stable-hash' | 'citation-key' | 'custom'} PdfNamingPreset
 * @typedef {'title' | 'titleZh' | 'author' | 'publication' | 'stem'} PdfRegexScope
 * @typedef {'both' | 'original' | 'translated'} PdfRegexApplyTo
 * @typedef {{
 *   id: string;
 *   name: string;
 *   enabled: boolean;
 *   scope: PdfRegexScope;
 *   applyTo: PdfRegexApplyTo;
 *   pattern: string;
 *   flags: string;
 *   replacement: string;
 * }} PdfFilenameRegexRule
 * @typedef {{
 *   version: 1;
 *   preset: PdfNamingPreset;
 *   originalTemplate: string;
 *   translatedTemplate: string;
 *   preferChineseTitleForTranslated: boolean;
 *   stableIdSuffixPolicy: 'on-conflict' | 'always';
 *   maxLength: number;
 *   separator: '_' | '-' | ' ';
 *   titleCase: 'preserve' | 'lower' | 'title';
 *   authorStyle: 'first-surname' | 'first-full' | 'first-et-al';
 *   builtinNoiseCleanup: boolean;
 *   regexRules: PdfFilenameRegexRule[];
 *   syncOnMetadataUpdate: 'off' | 'prompt' | 'auto';
 *   syncOnTranslatedLanguageUpdate: 'off' | 'prompt' | 'auto';
 * }} PdfNamingConfig
 */

/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @returns {PdfNamingConfig} */
function createDefaultPdfNamingConfig() {
  return {
    version: 1,
    preset: 'clean-academic',
    originalTemplate: DEFAULT_ORIGINAL_TEMPLATE,
    translatedTemplate: DEFAULT_TRANSLATED_TEMPLATE,
    preferChineseTitleForTranslated: false,
    stableIdSuffixPolicy: 'on-conflict',
    maxLength: DEFAULT_MAX_FILENAME_LENGTH,
    separator: '_',
    titleCase: 'preserve',
    authorStyle: 'first-surname',
    builtinNoiseCleanup: true,
    regexRules: [],
    syncOnMetadataUpdate: 'prompt',
    syncOnTranslatedLanguageUpdate: 'prompt',
  };
}

/**
 * @param {string} [fileNamingRule]
 * @returns {PdfNamingConfig}
 */
function createLegacyPdfNamingConfig(fileNamingRule) {
  const template = cleanString(fileNamingRule) || LEGACY_DEFAULT_RULE;
  return {
    version: 1,
    preset: 'legacy-stable-hash',
    originalTemplate: template,
    translatedTemplate: template,
    preferChineseTitleForTranslated: false,
    stableIdSuffixPolicy: 'always',
    maxLength: 100,
    separator: '_',
    titleCase: 'preserve',
    authorStyle: 'first-full',
    builtinNoiseCleanup: false,
    regexRules: [],
    syncOnMetadataUpdate: 'prompt',
    syncOnTranslatedLanguageUpdate: 'prompt',
  };
}

/** @param {string} value */
function escapeRegExpLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {unknown} value */
function shortStableId(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 8);
}

/**
 * @param {string} value
 * @param {number} maxCodePoints
 */
function sliceCodePoints(value, maxCodePoints) {
  if (maxCodePoints <= 0) return '';
  const chars = Array.from(String(value ?? ''));
  return chars.length <= maxCodePoints ? String(value ?? '') : chars.slice(0, maxCodePoints).join('');
}

/**
 * @param {unknown} value
 * @param {string} fallback
 * @param {'_' | '-' | ' '} [separator]
 * @param {{ preserveReservedPrefix?: boolean }} [options]
 */
function sanitizeFileSegment(value, fallback, separator = '_', options = {}) {
  const sep = ALLOWED_SEPARATORS.has(separator) ? separator : '_';
  const escapedSep = escapeRegExpLiteral(sep);
  const repeatedSep = new RegExp(`${escapedSep}+`, 'g');
  const trailingSep = new RegExp(`${escapedSep}+$`, 'g');
  const leadingSep = new RegExp(`^${escapedSep}+`, 'g');
  let result = String(value ?? '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex -- 匹配并剔除不可见控制字符与零宽字符
    .replace(/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/[<>:"/\\|?*]/g, sep)
    .replace(/\s+/g, sep)
    .replace(repeatedSep, sep)
    .replace(/^[. ]+|[. ]+$/g, '')
    .replace(trailingSep, '');

  const keepLeadingReserved = Boolean(
    options.preserveReservedPrefix
    && result.startsWith('_')
    && WINDOWS_RESERVED_NAME.test(result.slice(1).split(sep)[0] || ''),
  );
  if (!keepLeadingReserved) {
    result = result.replace(leadingSep, '');
  }
  result = result.replace(/[. ]+$/g, '');
  if (!result || result === '.' || result === '..') result = fallback;
  if (result && WINDOWS_RESERVED_NAME.test(result)) result = `_${result}`;
  return result;
}

/**
 * @param {unknown} rawName
 * @param {{ builtinNoiseCleanup?: boolean }} [options]
 */
function cleanFallbackTitleFromFileName(rawName, options = {}) {
  const base = cleanString(rawName).replace(/\.pdf$/i, '').trim();
  if (!base) return '';
  if (options.builtinNoiseCleanup === false) return base;

  if (/^retainpdf-[a-f0-9]{16,32}(?:-side-by-side)?$/i.test(base)) {
    return '';
  }

  let cleaned = base
    .replace(/__(?:original|translated-[A-Za-z0-9-]+)__[a-f0-9]{8}$/i, '')
    .replace(/\s*\(\d+\)\s*$/g, '')
    .replace(/\s*[-_ ]+copy(?:\s*\d+)?\s*$/i, '')
    .replace(/^(?:\[(?:downloaded|pdf|preprint|arxiv|www\.[^\]]+)\]\s*)+/i, '')
    .replace(/(?:\s*\[(?:downloaded|pdf|preprint|www\.[^\]]+)\])+$/i, '')
    .trim();

  if (/^1-s2\.0-[A-Z0-9]+-main$/i.test(cleaned)) {
    cleaned = cleaned.replace(/-main$/i, '');
  }
  return cleaned;
}

/**
 * Static ReDoS safety check for user-supplied regex patterns.
 * Rejects nested quantifiers (e.g. `(a+)+`, `(.*a){2,}`), quantified alternations
 * with overlapping tokens, and backreferences inside quantified groups.
 *
 * @param {string} pattern
 * @returns {{ unsafe: boolean; reason?: string }}
 */
function isUnsafeRegexPattern(pattern) {
  const source = String(pattern ?? '');
  if (!source) return { unsafe: true, reason: '正则表达式不能为空' };
  if (source.length > MAX_REGEX_PATTERN_LENGTH) {
    return { unsafe: true, reason: `正则表达式长度不能超过 ${MAX_REGEX_PATTERN_LENGTH} 字符` };
  }

  /** @type {Array<{ hasQuantifier: boolean; hasAlternation: boolean; hasBackref: boolean }>} */
  const stack = [];
  let inCharClass = false;

  const isQuantifierAt = (index) => {
    const ch = source[index];
    if (ch === '*' || ch === '+') return true;
    if (ch === '{') {
      const rest = source.slice(index);
      const match = rest.match(/^\{(\d+)(?:,(\d*))?\}/);
      if (match) {
        const min = Number(match[1]);
        const max = match[2] === undefined ? min : (match[2] === '' ? Infinity : Number(match[2]));
        return max > 1;
      }
    }
    return false;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1] ?? '';
      if (!inCharClass && /^[1-9]$/.test(next)) {
        for (const frame of stack) frame.hasBackref = true;
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false, hasBackref: false });
      continue;
    }
    if (ch === '|') {
      if (stack.length > 0) stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      if (!frame) continue;
      const repeated = isQuantifierAt(i + 1);
      if (repeated && frame.hasQuantifier) {
        return { unsafe: true, reason: '存在嵌套量词（如 (a+)+），可能引发正则回溯卡顿' };
      }
      if (repeated && frame.hasBackref) {
        return { unsafe: true, reason: '重复分组中不允许包含反向引用' };
      }
      if (repeated && frame.hasAlternation && source[i + 1] !== '?') {
        const groupQuantifier = source.slice(i + 1).match(/^(?:\*|\+|\{\d+,\d*\})/);
        if (groupQuantifier) {
          return { unsafe: true, reason: '包含分支选择的分组不允许使用无界重复量词' };
        }
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (repeated || frame.hasQuantifier) parent.hasQuantifier = true;
        if (frame.hasBackref) parent.hasBackref = true;
      }
      continue;
    }
    if ((ch === '*' || ch === '+') && stack.length > 0) {
      stack[stack.length - 1].hasQuantifier = true;
    } else if (ch === '{' && stack.length > 0 && isQuantifierAt(i)) {
      stack[stack.length - 1].hasQuantifier = true;
    }
  }

  if (/(?:\.\*|\.\+){2,}/.test(source)) {
    return { unsafe: true, reason: '避免连续多个通配量词（.*.*）' };
  }

  return { unsafe: false };
}

/**
 * @param {string} template
 * @param {{ allowOriginalStem?: boolean; fieldName: string }} options
 */
function validateTemplate(template, { allowOriginalStem = false, fieldName }) {
  /** @type {Array<{ field: string; message: string }>} */
  const errors = [];
  const trimmed = cleanString(template);
  if (!trimmed) {
    errors.push({ field: fieldName, message: '命名模板不能为空' });
    return errors;
  }
  if (/[\\/]/.test(trimmed)) {
    errors.push({ field: fieldName, message: '命名模板不能包含路径分隔符 / 或 \\' });
  }
  // 检查未闭合花括号或孤立花括号
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '{') {
      depth += 1;
      if (depth > 1) {
        errors.push({ field: fieldName, message: '命名模板不允许嵌套花括号' });
        break;
      }
    } else if (ch === '}') {
      depth -= 1;
      if (depth < 0) {
        errors.push({ field: fieldName, message: '命名模板包含多余的右花括号 }' });
        break;
      }
    }
  }
  if (depth > 0) {
    errors.push({ field: fieldName, message: '命名模板包含未闭合的左花括号 {' });
  }

  const placeholderRegex = /\{([^}]*)\}/g;
  let match;
  while ((match = placeholderRegex.exec(trimmed)) !== null) {
    const token = match[1];
    if (!ALLOWED_PLACEHOLDER_SET.has(token)) {
      errors.push({ field: fieldName, message: `Unsupported PDF naming placeholder: {${token}}` });
    } else if (token === 'originalStem' && !allowOriginalStem) {
      errors.push({ field: fieldName, message: '{originalStem} 仅可用于译版 PDF 命名模板' });
    }
  }

  return errors;
}

/**
 * @param {unknown} rawFlags
 * @returns {{ normalized: string; error?: string }}
 */
function normalizeRegexFlags(rawFlags) {
  const text = cleanString(rawFlags);
  if (!text) return { normalized: 'g' };
  const allowed = new Set(['g', 'i', 'u']);
  const seen = new Set();
  for (const ch of text) {
    if (!allowed.has(ch)) {
      return { normalized: '', error: `不支持的正则标志 "${ch}"，仅允许 g、i、u` };
    }
    seen.add(ch);
  }
  return { normalized: ['g', 'i', 'u'].filter((ch) => seen.has(ch)).join('') };
}

/**
 * Normalize raw settings into a complete `PdfNamingConfig` without throwing.
 * Backward compatible with older libraries that only persisted `fileNamingRule`.
 *
 * @param {Record<string, any>} [settings]
 * @param {Record<string, any> | null} [overrideConfig]
 * @returns {PdfNamingConfig}
 */
function resolvePdfNamingConfig(settings = {}, overrideConfig = null) {
  const defaults = createDefaultPdfNamingConfig();
  const rawSettings = settings && typeof settings === 'object' ? settings : {};
  const stored = rawSettings.pdfNamingConfig && typeof rawSettings.pdfNamingConfig === 'object'
    ? rawSettings.pdfNamingConfig
    : null;
  const legacyRule = cleanString(rawSettings.fileNamingRule);

  /** @type {Record<string, any>} */
  let base;
  if (stored) {
    base = { ...defaults, ...stored };
    if (!cleanString(stored.originalTemplate) && legacyRule) {
      base.originalTemplate = legacyRule;
    }
  } else if (legacyRule && legacyRule !== LEGACY_DEFAULT_RULE && legacyRule !== DEFAULT_ORIGINAL_TEMPLATE) {
    base = {
      ...defaults,
      preset: 'custom',
      originalTemplate: legacyRule,
    };
  } else {
    base = { ...defaults };
  }

  const merged = overrideConfig && typeof overrideConfig === 'object'
    ? { ...base, ...overrideConfig }
    : base;

  /** @type {PdfNamingPreset} */
  const preset = ALLOWED_PRESETS.has(merged.preset) ? merged.preset : 'custom';
  const maxLengthNum = Number(merged.maxLength);
  const maxLength = Number.isFinite(maxLengthNum)
    ? Math.max(MIN_FILENAME_LENGTH, Math.min(MAX_FILENAME_LENGTH, Math.round(maxLengthNum)))
    : DEFAULT_MAX_FILENAME_LENGTH;

  /** @type {PdfFilenameRegexRule[]} */
  const regexRules = Array.isArray(merged.regexRules)
    ? merged.regexRules.slice(0, MAX_REGEX_RULES).map((raw, index) => {
        const item = raw && typeof raw === 'object' ? raw : {};
        const flagInfo = normalizeRegexFlags(item.flags);
        return {
          id: cleanString(item.id) || `rule_${index + 1}`,
          name: cleanString(item.name) || `规则 ${index + 1}`,
          enabled: item.enabled !== false,
          scope: ALLOWED_REGEX_SCOPE_SET.has(item.scope) ? item.scope : 'title',
          applyTo: ALLOWED_REGEX_APPLY_TO_SET.has(item.applyTo) ? item.applyTo : 'both',
          pattern: typeof item.pattern === 'string' ? item.pattern : '',
          flags: flagInfo.error ? cleanString(item.flags) : flagInfo.normalized,
          replacement: typeof item.replacement === 'string' ? item.replacement : '',
        };
      })
    : [];

  return {
    version: 1,
    preset,
    originalTemplate: cleanString(merged.originalTemplate) || DEFAULT_ORIGINAL_TEMPLATE,
    translatedTemplate: cleanString(merged.translatedTemplate) || DEFAULT_TRANSLATED_TEMPLATE,
    preferChineseTitleForTranslated: Boolean(merged.preferChineseTitleForTranslated),
    stableIdSuffixPolicy: ALLOWED_SUFFIX_POLICIES.has(merged.stableIdSuffixPolicy)
      ? merged.stableIdSuffixPolicy
      : 'on-conflict',
    maxLength,
    separator: ALLOWED_SEPARATORS.has(merged.separator) ? merged.separator : '_',
    titleCase: ALLOWED_TITLE_CASES.has(merged.titleCase) ? merged.titleCase : 'preserve',
    authorStyle: ALLOWED_AUTHOR_STYLES.has(merged.authorStyle) ? merged.authorStyle : 'first-surname',
    builtinNoiseCleanup: merged.builtinNoiseCleanup !== false,
    regexRules,
    syncOnMetadataUpdate: ALLOWED_SYNC_POLICIES.has(merged.syncOnMetadataUpdate)
      ? merged.syncOnMetadataUpdate
      : 'prompt',
    syncOnTranslatedLanguageUpdate: ALLOWED_SYNC_POLICIES.has(merged.syncOnTranslatedLanguageUpdate)
      ? merged.syncOnTranslatedLanguageUpdate
      : 'prompt',
  };
}

/**
 * Strictly validate a `PdfNamingConfig` (or a `LibrarySettings` patch containing `fileNamingRule` / `pdfNamingConfig`).
 *
 * @param {Record<string, any>} rawConfig
 * @returns {{
 *   valid: boolean;
 *   errors: Array<{ field: string; ruleId?: string; message: string }>;
 *   warnings: string[];
 *   normalized: PdfNamingConfig;
 * }}
 */
function validatePdfNamingConfig(rawConfig) {
  const input = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  /** @type {Array<{ field: string; ruleId?: string; message: string }>} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  const hasExplicitOriginal = Object.prototype.hasOwnProperty.call(input, 'originalTemplate');
  const hasExplicitTranslated = Object.prototype.hasOwnProperty.call(input, 'translatedTemplate');
  const rawOriginal = hasExplicitOriginal
    ? (typeof input.originalTemplate === 'string' ? input.originalTemplate : '')
    : (typeof input.fileNamingRule === 'string' ? input.fileNamingRule : DEFAULT_ORIGINAL_TEMPLATE);
  const rawTranslated = hasExplicitTranslated
    ? (typeof input.translatedTemplate === 'string' ? input.translatedTemplate : '')
    : DEFAULT_TRANSLATED_TEMPLATE;

  errors.push(...validateTemplate(rawOriginal, { allowOriginalStem: false, fieldName: 'originalTemplate' }));
  errors.push(...validateTemplate(rawTranslated, { allowOriginalStem: true, fieldName: 'translatedTemplate' }));

  if (input.maxLength !== undefined) {
    const n = Number(input.maxLength);
    if (!Number.isInteger(n) || n < MIN_FILENAME_LENGTH || n > MAX_FILENAME_LENGTH) {
      errors.push({
        field: 'maxLength',
        message: `最大文件名长度必须为 ${MIN_FILENAME_LENGTH}–${MAX_FILENAME_LENGTH} 之间的整数`,
      });
    }
  }

  if (input.separator !== undefined && !ALLOWED_SEPARATORS.has(input.separator)) {
    errors.push({ field: 'separator', message: '连接符仅支持 _、- 或空格' });
  }
  if (input.stableIdSuffixPolicy !== undefined && !ALLOWED_SUFFIX_POLICIES.has(input.stableIdSuffixPolicy)) {
    errors.push({ field: 'stableIdSuffixPolicy', message: '后缀策略仅支持 on-conflict 或 always' });
  }
  if (input.titleCase !== undefined && !ALLOWED_TITLE_CASES.has(input.titleCase)) {
    errors.push({ field: 'titleCase', message: '标题大小写策略无效' });
  }
  if (input.authorStyle !== undefined && !ALLOWED_AUTHOR_STYLES.has(input.authorStyle)) {
    errors.push({ field: 'authorStyle', message: '作者格式策略无效' });
  }
  if (input.syncOnMetadataUpdate !== undefined && !ALLOWED_SYNC_POLICIES.has(input.syncOnMetadataUpdate)) {
    errors.push({ field: 'syncOnMetadataUpdate', message: '元数据更新同步策略无效' });
  }
  if (
    input.syncOnTranslatedLanguageUpdate !== undefined
    && !ALLOWED_SYNC_POLICIES.has(input.syncOnTranslatedLanguageUpdate)
  ) {
    errors.push({ field: 'syncOnTranslatedLanguageUpdate', message: '译版语言更新同步策略无效' });
  }

  if (input.regexRules !== undefined) {
    if (!Array.isArray(input.regexRules)) {
      errors.push({ field: 'regexRules', message: '正则规则必须是数组' });
    } else {
      if (input.regexRules.length > MAX_REGEX_RULES) {
        errors.push({ field: 'regexRules', message: `自定义正则规则最多支持 ${MAX_REGEX_RULES} 条` });
      }
      input.regexRules.slice(0, MAX_REGEX_RULES).forEach((rawRule, index) => {
        const rule = rawRule && typeof rawRule === 'object' ? rawRule : {};
        const ruleId = cleanString(rule.id) || `rule_${index + 1}`;
        if (!ALLOWED_REGEX_SCOPE_SET.has(rule.scope)) {
          errors.push({ field: 'regexRules', ruleId, message: `规则 #${index + 1} 作用范围无效` });
        }
        if (rule.applyTo !== undefined && !ALLOWED_REGEX_APPLY_TO_SET.has(rule.applyTo)) {
          errors.push({ field: 'regexRules', ruleId, message: `规则 #${index + 1} 适用对象无效` });
        }
        const pattern = typeof rule.pattern === 'string' ? rule.pattern : '';
        const replacement = typeof rule.replacement === 'string' ? rule.replacement : '';
        if (replacement.length > MAX_REGEX_REPLACEMENT_LENGTH) {
          errors.push({
            field: 'regexRules',
            ruleId,
            message: `规则 #${index + 1} 替换内容不能超过 ${MAX_REGEX_REPLACEMENT_LENGTH} 字符`,
          });
        }
        const flagCheck = normalizeRegexFlags(rule.flags);
        if (flagCheck.error) {
          errors.push({ field: 'regexRules', ruleId, message: `规则 #${index + 1} ${flagCheck.error}` });
        }
        const safety = isUnsafeRegexPattern(pattern);
        if (safety.unsafe) {
          errors.push({ field: 'regexRules', ruleId, message: `规则 #${index + 1}：${safety.reason}` });
        } else if (!flagCheck.error) {
          try {
            new RegExp(pattern, flagCheck.normalized);
          } catch (error) {
            errors.push({
              field: 'regexRules',
              ruleId,
              message: `规则 #${index + 1} 正则语法无效：${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }
      });
    }
  }

  const normalized = resolvePdfNamingConfig(
    { fileNamingRule: rawOriginal, pdfNamingConfig: input },
    null,
  );
  if (
    normalized.stableIdSuffixPolicy === 'on-conflict'
    && !normalized.translatedTemplate.includes('{language}')
    && !normalized.translatedTemplate.includes('{role}')
  ) {
    warnings.push('译版命名模板未包含 {language} 或 {role}，同名译版将在冲突时自动附加短 ID 后缀');
  }

  return { valid: errors.length === 0, errors, warnings, normalized };
}

/**
 * Validate a settings payload (`fileNamingRule` / `pdfNamingConfig`) and throw on error.
 * @param {Record<string, any>} settings
 */
function assertValidLibraryNamingSettings(settings) {
  if (!settings || typeof settings !== 'object') return;
  const hasRule = Object.prototype.hasOwnProperty.call(settings, 'fileNamingRule')
    && typeof settings.fileNamingRule === 'string'
    && settings.fileNamingRule.trim() !== '';
  const hasConfig = Object.prototype.hasOwnProperty.call(settings, 'pdfNamingConfig')
    && settings.pdfNamingConfig !== undefined
    && settings.pdfNamingConfig !== null;
  if (!hasRule && !hasConfig) return;

  const candidate = hasConfig
    ? {
        ...settings.pdfNamingConfig,
        ...(hasRule && !Object.prototype.hasOwnProperty.call(settings.pdfNamingConfig, 'originalTemplate')
          ? { originalTemplate: settings.fileNamingRule }
          : {}),
      }
    : { originalTemplate: settings.fileNamingRule, translatedTemplate: DEFAULT_TRANSLATED_TEMPLATE };

  const validation = validatePdfNamingConfig(candidate);
  if (!validation.valid) {
    throw new Error(validation.errors[0]?.message || 'Invalid PDF naming configuration');
  }
}

/**
 * Validate incoming settings patch and keep `fileNamingRule` <-> `pdfNamingConfig.originalTemplate` synchronized.
 * @param {Record<string, any>} currentSettings
 * @param {Record<string, any>} incomingSettings
 * @returns {Record<string, any>}
 */
function mergeAndValidateLibraryNamingSettings(currentSettings, incomingSettings) {
  const current = currentSettings && typeof currentSettings === 'object' ? currentSettings : {};
  const incoming = incomingSettings && typeof incomingSettings === 'object' ? incomingSettings : {};
  assertValidLibraryNamingSettings(incoming);

  const hasIncomingRule = Object.prototype.hasOwnProperty.call(incoming, 'fileNamingRule')
    && typeof incoming.fileNamingRule === 'string'
    && incoming.fileNamingRule.trim() !== '';
  const hasIncomingConfig = Object.prototype.hasOwnProperty.call(incoming, 'pdfNamingConfig')
    && incoming.pdfNamingConfig !== undefined
    && incoming.pdfNamingConfig !== null;

  if (!hasIncomingRule && !hasIncomingConfig) {
    const resolved = resolvePdfNamingConfig(current);
    return {
      ...current,
      ...incoming,
      fileNamingRule: resolved.originalTemplate,
      pdfNamingConfig: resolved,
    };
  }

  const baseConfig = resolvePdfNamingConfig(current);
  const nextConfig = hasIncomingConfig
    ? resolvePdfNamingConfig(
        {
          ...current,
          pdfNamingConfig: {
            ...baseConfig,
            ...incoming.pdfNamingConfig,
            ...(hasIncomingRule && !Object.prototype.hasOwnProperty.call(incoming.pdfNamingConfig, 'originalTemplate')
              ? { originalTemplate: incoming.fileNamingRule.trim() }
              : {}),
          },
        },
        null,
      )
    : resolvePdfNamingConfig(
        {
          ...current,
          fileNamingRule: incoming.fileNamingRule.trim(),
          pdfNamingConfig: {
            ...baseConfig,
            preset: 'custom',
            originalTemplate: incoming.fileNamingRule.trim(),
          },
        },
        null,
      );

  const fullValidation = validatePdfNamingConfig(nextConfig);
  if (!fullValidation.valid) {
    throw new Error(fullValidation.errors[0]?.message || 'Invalid PDF naming configuration');
  }

  return {
    ...current,
    ...incoming,
    fileNamingRule: fullValidation.normalized.originalTemplate,
    pdfNamingConfig: fullValidation.normalized,
  };
}

/**
 * Sort authors stably by `sortOrder`.
 * @param {unknown} authors
 * @returns {Array<{ name: string; givenName?: string | null; familyName?: string | null; sortOrder?: number }>}
 */
function getSortedAuthors(authors) {
  if (!Array.isArray(authors)) return [];
  return authors
    .map((entry, index) => {
      if (typeof entry === 'string') return { name: cleanString(entry), sortOrder: index };
      if (!entry || typeof entry !== 'object') return null;
      return {
        name: cleanString(entry.name),
        givenName: cleanString(entry.givenName) || null,
        familyName: cleanString(entry.familyName) || null,
        sortOrder: Number.isFinite(Number(entry.sortOrder)) ? Number(entry.sortOrder) : index,
      };
    })
    .filter((entry) => Boolean(entry && entry.name))
    .sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0));
}

/**
 * Extract surname for Western names or full name for CJK authors.
 * @param {{ name?: string; familyName?: string | null } | string | null | undefined} author
 */
function extractFirstAuthorSurname(author) {
  if (!author) return '';
  if (typeof author === 'object' && cleanString(author.familyName)) {
    return cleanString(author.familyName);
  }
  const full = typeof author === 'string' ? cleanString(author) : cleanString(author.name);
  if (!full) return '';
  if (full.includes(',')) {
    return cleanString(full.split(',')[0]) || full;
  }
  if (CJK_CHAR_PATTERN.test(full) && !/\s/.test(full)) {
    return full;
  }
  const tokens = full.split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return tokens[0] || full;
  let lastIndex = tokens.length - 1;
  while (lastIndex > 0 && AUTHOR_GENERATIONAL_SUFFIX.test(tokens[lastIndex])) {
    lastIndex -= 1;
  }
  return tokens[lastIndex];
}

/**
 * @param {string} text
 * @param {'preserve' | 'lower' | 'title'} titleCase
 */
function applyTitleCase(text, titleCase) {
  if (!text || titleCase === 'preserve') return text;
  if (titleCase === 'lower') return text.toLowerCase();
  if (titleCase === 'title') {
    return text.replace(/[A-Za-z][A-Za-z0-9'-]*/g, (word) => (
      word.length <= 1 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1).toLowerCase()
    ));
  }
  return text;
}

/**
 * @param {string} value
 * @param {PdfFilenameRegexRule[]} rules
 * @param {PdfRegexScope} scope
 * @param {'original' | 'translated'} role
 */
function applyRegexRules(value, rules, scope, role) {
  if (!Array.isArray(rules) || rules.length === 0) return value;
  let current = sliceCodePoints(String(value ?? ''), MAX_REGEX_INPUT_LENGTH);
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    if (rule.scope !== scope) continue;
    if (rule.applyTo !== 'both' && rule.applyTo !== role) continue;
    const safety = isUnsafeRegexPattern(rule.pattern);
    if (safety.unsafe) continue;
    const flagInfo = normalizeRegexFlags(rule.flags);
    if (flagInfo.error) continue;
    try {
      const regex = new RegExp(rule.pattern, flagInfo.normalized);
      current = current.replace(regex, rule.replacement);
      if (current.length > MAX_REGEX_INPUT_LENGTH) {
        current = sliceCodePoints(current, MAX_REGEX_INPUT_LENGTH);
      }
    } catch {
      // 无效正则已在校验阶段拦截；运行期兜底忽略，绝不崩溃。
    }
  }
  return current;
}

/**
 * @param {string} template
 * @param {Record<string, string>} parts
 * @param {'_' | '-' | ' '} separator
 */
function renderTemplate(template, parts, separator) {
  const rendered = template.replace(/\{([^}]+)\}/g, (_match, key) => {
    if (!ALLOWED_PLACEHOLDER_SET.has(key)) {
      throw new Error(`Unsupported PDF naming placeholder: {${key}}`);
    }
    return parts[key] ?? '';
  });
  const leftover = rendered.match(/\{[^}]*\}/);
  if (leftover) {
    throw new Error(`Unsupported PDF naming placeholder: ${leftover[0]}`);
  }
  return sanitizeFileSegment(rendered, '', separator, { preserveReservedPrefix: true });
}

/**
 * Build a deterministic, Windows-safe PDF filename for an original or translated attachment.
 *
 * @param {{
 *   paper?: Record<string, any> | null;
 *   author?: string;
 *   authors?: unknown;
 *   institution?: string;
 *   year?: string | number | null;
 *   title?: string;
 *   titleZh?: string | null;
 *   publication?: string | null;
 *   citationKey?: string | null;
 *   doi?: string | null;
 *   fallbackFileName?: string | null;
 *   role?: 'original' | 'translated' | string;
 *   language?: string | null;
 *   variant?: string | null;
 *   originalStem?: string | null;
 *   stableId?: string;
 *   fileNamingRule?: string;
 *   pdfNamingConfig?: PdfNamingConfig | Record<string, any> | null;
 *   directoryPath?: string | null;
 *   occupiedNames?: Set<string> | null;
 *   forceConflictSuffix?: boolean;
 * }} options
 * @returns {{ fileName: string; stem: string; usedConflictSuffix: boolean }}
 */
function buildNormalizedPdfFileName(options = {}) {
  const paper = options.paper && typeof options.paper === 'object' ? options.paper : null;
  const isTranslated = options.role === 'translated' || options.role === 'translated-pdf';
  const normalizedRole = isTranslated ? 'translated' : 'original';

  /** @type {PdfNamingConfig} */
  const config = options.pdfNamingConfig
    ? resolvePdfNamingConfig({ pdfNamingConfig: options.pdfNamingConfig, fileNamingRule: options.fileNamingRule })
    : createLegacyPdfNamingConfig(options.fileNamingRule);

  const sep = config.separator;
  const sortedAuthors = getSortedAuthors(
    options.authors !== undefined
      ? options.authors
      : (paper?.authors ?? (options.author ? [{ name: options.author, sortOrder: 0 }] : [])),
  );
  const firstAuthor = sortedAuthors[0] ?? null;
  const rawInstitution = cleanString(options.institution ?? paper?.institution ?? paper?.publisher);

  const rawAuthorFull = cleanString(firstAuthor?.name) || rawInstitution || 'Unknown';
  const rawAuthorSurname = extractFirstAuthorSurname(firstAuthor) || rawInstitution || 'Unknown';
  const rawAuthorField = config.authorStyle === 'first-surname'
    ? rawAuthorSurname
    : config.authorStyle === 'first-et-al'
      ? (sortedAuthors.length >= 2 ? `${rawAuthorSurname}${sep}et${sep}al` : rawAuthorSurname)
      : rawAuthorFull;

  const rawAuthorsList = sortedAuthors.length === 0
    ? (rawInstitution || 'Unknown')
    : sortedAuthors.length === 1
      ? extractFirstAuthorSurname(sortedAuthors[0])
      : sortedAuthors.length === 2
        ? `${extractFirstAuthorSurname(sortedAuthors[0])}${sep}${extractFirstAuthorSurname(sortedAuthors[1])}`
        : `${extractFirstAuthorSurname(sortedAuthors[0])}${sep}${extractFirstAuthorSurname(sortedAuthors[1])}${sep}et${sep}al`;

  const yearMatch = String(options.year ?? paper?.year ?? '').match(/\d{4}/);
  const yearSegment = sanitizeFileSegment(yearMatch?.[0], 'nodate', sep);

  const fallbackTitle = cleanFallbackTitleFromFileName(options.fallbackFileName, {
    builtinNoiseCleanup: config.builtinNoiseCleanup,
  });
  const baseTitle = cleanString(options.title ?? paper?.title) || fallbackTitle || 'Document';
  const baseTitleZh = cleanString(options.titleZh ?? paper?.titleZh);
  const langRaw = cleanString(options.language ?? (isTranslated ? '' : paper?.language));
  const languageSegment = sanitizeFileSegment(langRaw, isTranslated ? 'und' : 'orig', sep);
  const isChineseTranslation = isTranslated && /^zh(?:[-_]|$)/i.test(langRaw);

  const effectiveRawTitle = isChineseTranslation && config.preferChineseTitleForTranslated && baseTitleZh
    ? baseTitleZh
    : baseTitle;

  const transformedAuthor = applyRegexRules(rawAuthorField, config.regexRules, 'author', normalizedRole);
  const transformedAuthorLast = applyRegexRules(rawAuthorSurname, config.regexRules, 'author', normalizedRole);
  const transformedTitle = applyTitleCase(
    applyRegexRules(effectiveRawTitle, config.regexRules, 'title', normalizedRole),
    config.titleCase,
  );
  const transformedTitleZh = applyRegexRules(
    baseTitleZh || transformedTitle,
    config.regexRules,
    'titleZh',
    normalizedRole,
  );
  const transformedPublication = applyRegexRules(
    cleanString(options.publication ?? paper?.publication),
    config.regexRules,
    'publication',
    normalizedRole,
  );

  const rawDoi = cleanString(options.doi ?? paper?.doi)
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:/i, '');
  const rawCitationKey = cleanString(options.citationKey ?? paper?.citationKey)
    || `${sanitizeFileSegment(transformedAuthorLast, 'Unknown', sep)}${yearSegment}`;
  const variantSegment = cleanString(options.variant)
    ? sanitizeFileSegment(options.variant, '', sep)
    : '';

  const legacyKind = isTranslated
    ? `translated-${sanitizeFileSegment(langRaw || 'und', 'und', '_')}`
    : sanitizeFileSegment(options.role || 'original', 'other', '_');
  const shortId = shortStableId(
    options.stableId || `${rawAuthorFull}:${yearSegment}:${baseTitle}:${legacyKind}`,
  );

  const template = isTranslated ? config.translatedTemplate : config.originalTemplate;
  const dirLen = cleanString(options.directoryPath) ? cleanString(options.directoryPath).length + 1 : 0;
  const effectiveMaxLength = Math.max(
    36,
    Math.min(
      config.maxLength,
      dirLen > 0 ? Math.max(36, WINDOWS_SAFE_PATH_BUDGET - dirLen) : config.maxLength,
    ),
  );

  const buildParts = (titleBudget) => {
    const clippedTitle = sliceCodePoints(sanitizeFileSegment(transformedTitle, 'Document', sep), titleBudget);
    const clippedTitleZh = sliceCodePoints(sanitizeFileSegment(transformedTitleZh, clippedTitle || 'Document', sep), titleBudget);
    const rawOriginalStem = cleanString(options.originalStem);
    const clippedOriginalStem = rawOriginalStem
      ? sliceCodePoints(sanitizeFileSegment(rawOriginalStem, 'Document', sep), titleBudget)
      : clippedTitle;

    return {
      author: sliceCodePoints(sanitizeFileSegment(transformedAuthor, 'Unknown', sep), 28),
      authorLast: sliceCodePoints(sanitizeFileSegment(transformedAuthorLast, 'Unknown', sep), 28),
      authors: sliceCodePoints(sanitizeFileSegment(rawAuthorsList, 'Unknown', sep), 40),
      institution: sliceCodePoints(sanitizeFileSegment(rawInstitution || transformedAuthor, 'Unknown', sep), 28),
      year: yearSegment,
      title: clippedTitle || 'Document',
      titleZh: clippedTitleZh || clippedTitle || 'Document',
      publication: sliceCodePoints(sanitizeFileSegment(transformedPublication, '', sep), 32),
      citationKey: sliceCodePoints(sanitizeFileSegment(rawCitationKey, 'ref', sep), 48),
      doi: sliceCodePoints(sanitizeFileSegment(rawDoi, '', sep), 48),
      role: sliceCodePoints(legacyKind, 24),
      language: sliceCodePoints(languageSegment, 16),
      originalStem: clippedOriginalStem || 'Document',
      variant: sliceCodePoints(variantSegment, 16),
      shortId,
    };
  };

  const renderWithTail = (tail) => {
    const maxStemLength = Math.max(1, effectiveMaxLength - Array.from(tail).length);
    let titleBudget = maxStemLength;

    const compileStem = (budget) => {
      const rendered = renderTemplate(template, buildParts(budget), sep);
      const afterStemRegex = applyRegexRules(rendered, config.regexRules, 'stem', normalizedRole);
      return sanitizeFileSegment(afterStemRegex, 'Document', sep, { preserveReservedPrefix: true });
    };

    let stem = compileStem(titleBudget);
    let stemLen = Array.from(stem).length;
    if (stemLen > maxStemLength) {
      const overflow = stemLen - maxStemLength;
      const shrinksTitle = /\{(title|titleZh|originalStem)\}/.test(template);
      if (shrinksTitle) {
        const reducedBudget = Math.max(8, titleBudget - overflow);
        stem = compileStem(reducedBudget);
        stemLen = Array.from(stem).length;
        // 仍有极轻微超长时二分微调一次，尽量保住译版后缀与前导字段
        if (stemLen > maxStemLength && reducedBudget > 8) {
          stem = compileStem(Math.max(8, reducedBudget - (stemLen - maxStemLength)));
          stemLen = Array.from(stem).length;
        }
      }
      if (stemLen > maxStemLength) {
        stem = sanitizeFileSegment(sliceCodePoints(stem, maxStemLength), 'Document', sep);
      }
    }

    if (WINDOWS_RESERVED_NAME.test(stem)) {
      stem = `_${stem}`;
      if (Array.from(stem).length > maxStemLength) {
        stem = sliceCodePoints(stem, maxStemLength);
      }
    }
    return { stem, fileName: `${stem}${tail}` };
  };

  const alwaysSuffix = config.stableIdSuffixPolicy === 'always' && !template.includes('{shortId}');
  const primaryTail = alwaysSuffix ? `__${sliceCodePoints(legacyKind, 24)}__${shortId}.pdf` : '.pdf';
  const primary = renderWithTail(primaryTail);

  const occupied = options.occupiedNames instanceof Set ? options.occupiedNames : null;
  const isOccupied = (candidateName) => (occupied ? occupied.has(candidateName.toLowerCase()) : false);

  if (!options.forceConflictSuffix && !isOccupied(primary.fileName)) {
    return { fileName: primary.fileName, stem: primary.stem, usedConflictSuffix: alwaysSuffix };
  }

  // 译版带 variant 且模板未含 {variant} 时优先用 _<variant> 区分（例如双栏对照 _sbs）
  if (variantSegment && !template.includes('{variant}')) {
    const variantTail = alwaysSuffix
      ? `${sep}${variantSegment}__${sliceCodePoints(legacyKind, 24)}__${shortId}.pdf`
      : `${sep}${variantSegment}.pdf`;
    const variantCandidate = renderWithTail(variantTail);
    if (!options.forceConflictSuffix && !isOccupied(variantCandidate.fileName)) {
      return {
        fileName: variantCandidate.fileName,
        stem: variantCandidate.stem,
        usedConflictSuffix: true,
      };
    }
  }

  // 冲突消解：确定性追加 __<shortId8>
  const conflictBaseTail = alwaysSuffix
    ? `__${sliceCodePoints(legacyKind, 24)}__${shortId}`
    : `__${shortId}`;
  const conflictCandidate = renderWithTail(`${conflictBaseTail}.pdf`);
  if (!isOccupied(conflictCandidate.fileName)) {
    return {
      fileName: conflictCandidate.fileName,
      stem: conflictCandidate.stem,
      usedConflictSuffix: true,
    };
  }

  for (let counter = 2; counter <= 999; counter += 1) {
    const numbered = renderWithTail(`${conflictBaseTail}_${counter}.pdf`);
    if (!isOccupied(numbered.fileName)) {
      return {
        fileName: numbered.fileName,
        stem: numbered.stem,
        usedConflictSuffix: true,
      };
    }
  }

  const fallbackName = renderWithTail(`__${shortStableId(`${shortId}:${Date.now()}`)}.pdf`);
  return { fileName: fallbackName.fileName, stem: fallbackName.stem, usedConflictSuffix: true };
}

/**
 * Read lowercase filenames currently existing inside a directory (best-effort).
 * @param {string} dirPath
 * @returns {Set<string>}
 */
function readDirectoryOccupiedNamesSync(dirPath) {
  const occupied = new Set();
  const cleanDir = cleanString(dirPath);
  if (!cleanDir) return occupied;
  try {
    for (const entry of fs.readdirSync(cleanDir)) {
      occupied.add(entry.toLowerCase());
    }
  } catch {
    // 目录尚未创建或不可读时返回空集合
  }
  return occupied;
}

/**
 * Resolve the canonical managed PDF root directories (`storageDir` + `translatedPdfDir`).
 * Fixes the case where `storageDir` or `translatedPdfDir` is blank and falls back to defaults.
 *
 * @param {Record<string, any>} [settings]
 * @param {{ dataDir?: string } | null} [appPaths]
 * @returns {{ storageDir: string; translatedPdfDir: string; roots: string[] }}
 */
function resolveManagedPdfRoots(settings = {}, appPaths = null) {
  const raw = settings && typeof settings === 'object' ? settings : {};
  const dataDir = cleanString(appPaths?.dataDir);
  const storageDir = cleanString(raw.storageDir)
    || (dataDir ? path.join(dataDir, 'paperquay-data') : '');
  const customTranslated = cleanString(raw.translatedPdfDir);
  const translatedPdfDir = customTranslated
    ? path.resolve(customTranslated)
    : (storageDir ? path.join(path.resolve(storageDir), 'translated-pdfs') : '');

  const roots = [];
  const seen = new Set();
  for (const candidate of [storageDir, translatedPdfDir]) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(resolved);
    }
  }
  return {
    storageDir: storageDir ? path.resolve(storageDir) : '',
    translatedPdfDir,
    roots,
  };
}

/**
 * Compute live sample outputs for Settings UI and validation IPC.
 *
 * @param {Record<string, any>} rawConfig
 * @param {Record<string, any> | null} [samplePaper]
 */
function previewPdfNamingSamples(rawConfig, samplePaper = null) {
  const validation = validatePdfNamingConfig(rawConfig);
  const paper = samplePaper && typeof samplePaper === 'object'
    ? samplePaper
    : {
        id: 'sample-paper-1',
        title: 'Aeroacoustic Optimization of Tiltrotor Blades: Hover and Cruise Trade-offs',
        titleZh: '倾转旋翼桨叶气动与噪声多目标优化研究',
        year: '2026',
        publication: 'Aerospace Science and Technology',
        institution: 'Aerodynamics Research Institute',
        citationKey: 'zhang2026aeroacoustic',
        doi: '10.1016/j.ast.2026.109001',
        language: 'en',
        authors: [
          { name: 'Wei Zhang', givenName: 'Wei', familyName: 'Zhang', sortOrder: 0 },
          { name: 'Lin Chen', givenName: 'Lin', familyName: 'Chen', sortOrder: 1 },
        ],
      };

  if (!validation.valid) {
    return {
      valid: false,
      errors: validation.errors,
      warnings: validation.warnings,
      normalized: validation.normalized,
      samples: null,
    };
  }

  const config = validation.normalized;
  const original = buildNormalizedPdfFileName({
    paper,
    role: 'original',
    stableId: 'sample-att-original',
    pdfNamingConfig: config,
  });
  const translated = buildNormalizedPdfFileName({
    paper,
    role: 'translated',
    language: 'zh-CN',
    originalStem: original.stem,
    stableId: 'sample-att-zh',
    pdfNamingConfig: config,
  });
  const occupied = new Set([original.fileName.toLowerCase(), translated.fileName.toLowerCase()]);
  const translatedSecond = buildNormalizedPdfFileName({
    paper,
    role: 'translated',
    language: 'zh-CN',
    variant: 'sbs',
    originalStem: original.stem,
    stableId: 'sample-att-zh-sbs',
    pdfNamingConfig: config,
    occupiedNames: occupied,
  });

  return {
    valid: true,
    errors: [],
    warnings: validation.warnings,
    normalized: config,
    samples: {
      original: original.fileName,
      translated: translated.fileName,
      translatedSideBySide: translatedSecond.fileName,
    },
  };
}

module.exports = {
  ALLOWED_PLACEHOLDERS,
  ALLOWED_REGEX_APPLY_TO,
  ALLOWED_REGEX_SCOPES,
  DEFAULT_MAX_FILENAME_LENGTH,
  DEFAULT_ORIGINAL_TEMPLATE,
  DEFAULT_TRANSLATED_TEMPLATE,
  LEGACY_DEFAULT_RULE,
  MAX_FILENAME_LENGTH,
  MAX_REGEX_PATTERN_LENGTH,
  MAX_REGEX_REPLACEMENT_LENGTH,
  MAX_REGEX_RULES,
  MIN_FILENAME_LENGTH,
  PDF_NAMING_PRESETS,
  WINDOWS_RESERVED_NAME,
  assertValidLibraryNamingSettings,
  buildNormalizedPdfFileName,
  cleanFallbackTitleFromFileName,
  createDefaultPdfNamingConfig,
  createLegacyPdfNamingConfig,
  extractFirstAuthorSurname,
  getSortedAuthors,
  isUnsafeRegexPattern,
  mergeAndValidateLibraryNamingSettings,
  previewPdfNamingSamples,
  readDirectoryOccupiedNamesSync,
  resolveManagedPdfRoots,
  resolvePdfNamingConfig,
  sanitizeFileSegment,
  shortStableId,
  validatePdfNamingConfig,
};
