type Localize = (zh: string, en: string) => string;

export function isUnknownTranslatedLanguage(language?: string | null) {
  return ['', 'und', 'unknown', 'undefined'].includes((language ?? '').trim().toLowerCase());
}

export function translatedLanguageLabel(language: string | null | undefined, l: Localize) {
  const tag = language?.trim() ?? '';
  return isUnknownTranslatedLanguage(tag) ? l('语言待确认', 'Language pending') : tag;
}

export function translatedLayoutLabel(variant: string | null | undefined, l: Localize) {
  return variant === 'sbs' ? l('双栏对照', 'Side by side') : l('单栏译文', 'Single column');
}
